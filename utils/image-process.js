// ================= OCR 图片方向矫正 + 受控压缩（独立工具模块） =================
// 解决"横屏拍照识别不了"的根因：手机横拍的照片是"竖向像素 + EXIF 旋转标记"，
// 微信 OCR 只读原始像素，看到的是横倒文字 → 识别为空。
//
// 设计原则（本模块任何异常都不能让拍照识图流程挂掉，最坏情况 = 退回原图 = 旧行为）：
//   1. 逐层降级：canvas 转正失败 → wx.compressImage 压缩 → 原样返回
//   2. 机型自适配探针：不同机型 canvas 解码图片时对 EXIF 的处理不同（有的自动转正、
//      有的保留原始像素）。用"解码位图尺寸 vs JPEG 头声明尺寸"判断解码器行为，
//      位图已转正 → 直接导出（避免双重旋转）；位图未转正 → 才手动旋转
//   3. JPEG 头自行解析（EXIF 方向 + SOF 像素尺寸），不依赖平台对 getImageInfo 的
//      宽高/方向解释——解析器与变换矩阵都是纯函数，node 单测覆盖（scripts/test-image-orient.js）
//   4. 导出后再自检（方向应转正、尺寸应与画布一致），自检不过 → 退回原图
//
// 止血开关：refreshRotateConfig() 从 ocrRecognize 云函数读取 rotateEnabled；
// 线上出问题时云端改一个常量重新部署云函数即可关闭矫正，无需发小程序版本。
// （开关关闭 = 完全跳过本模块 = 与旧版行为一致）

// 矫正后最长边上限：微信 OCR 限制最长边 ≤4096px、文件 ≤1MB；2560 对 A4 单据绰绰有余
// 且能显著减小文件体积、加快上传
const MAX_EDGE = 2560;

// EXIF orientation 值 ↔ 微信 getImageInfo.orientation 字符串
// （对应关系与主流 EXIF/iOS 生态一致：6=需顺时针转90°转正，8=需逆时针转90°转正）
const ORIENTATION_NAMES = { 1: 'up', 2: 'up-mirrored', 3: 'down', 4: 'down-mirrored', 5: 'left-mirrored', 6: 'right', 7: 'right-mirrored', 8: 'left' };
const ORIENTATION_IDS = { up: 1, 'up-mirrored': 2, down: 3, 'down-mirrored': 4, 'left-mirrored': 5, right: 6, 'right-mirrored': 7, left: 8 };

// 计算"把相机原始像素(w×h)绘制成转正图片"的画布仿射矩阵与目标尺寸（纯函数，node 可测）
// m 为 canvas transform 参数 [a,b,c,d,e,f]：x' = a·x + c·y + e；y' = b·x + d·y + f
function exifTransform(orientation, w, h) {
  switch (Number(orientation) || 1) {
    case 2: return { m: [-1, 0, 0, 1, w, 0], tw: w, th: h };   // 水平镜像
    case 3: return { m: [-1, 0, 0, -1, w, h], tw: w, th: h };  // 旋转180°
    case 4: return { m: [1, 0, 0, -1, 0, h], tw: w, th: h };   // 垂直镜像
    case 5: return { m: [0, 1, 1, 0, 0, 0], tw: h, th: w };    // 转置
    case 6: return { m: [0, 1, -1, 0, h, 0], tw: h, th: w };   // 顺时针旋转90°
    case 7: return { m: [0, -1, -1, 0, h, w], tw: h, th: w };  // 反转置
    case 8: return { m: [0, -1, 1, 0, 0, w], tw: h, th: w };   // 逆时针旋转90°
    case 1: default: return { m: [1, 0, 0, 1, 0, 0], tw: w, th: h };
  }
}

// ================= JPEG 头解析（纯函数，node 可测） =================
// 从 JPEG 前 256KB 解析：SOF 原始像素尺寸 + APP1 EXIF orientation。
// 返回 { orientation, width, height }（未找到为 0）；非 JPEG 返回 null
function parseJpegHeader(bytes) {
  if (!bytes || bytes.length < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) return null;
  let pos = 2;
  let orientation = 0, width = 0, height = 0;
  while (pos + 4 <= bytes.length) {
    if (bytes[pos] !== 0xFF) { pos++; continue; }
    const marker = bytes[pos + 1];
    // 无长度字段的段（SOI/填充/RST/TEM）
    if (marker === 0xFF || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { pos += 2; continue; }
    if (marker === 0xD8) { pos += 2; continue; }
    const len = (bytes[pos + 2] << 8) | bytes[pos + 3];
    if (len < 2) break;
    const segStart = pos + 4;
    if (segStart >= bytes.length) break;
    const segEnd = Math.min(pos + 2 + len, bytes.length);
    // SOF0~SOF15（跳过 DHT/JPG/DAC）：[长度2][精度1][高2][宽2]
    if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
      if (segStart + 5 <= bytes.length) {
        height = (bytes[segStart + 1] << 8) | bytes[segStart + 2];
        width = (bytes[segStart + 3] << 8) | bytes[segStart + 4];
      }
    } else if (marker === 0xE1 && !orientation) {
      orientation = parseExifOrientation(bytes, segStart, segEnd);
    }
    if (marker === 0xDA) break; // SOS 之后是压缩数据，不再有段
    pos += 2 + len;
  }
  return { orientation, width, height };
}

// 解析 APP1 段内 "Exif\0\0" + TIFF IFD0 的 orientation(0x0112) 标签
function parseExifOrientation(bytes, start, end) {
  if (end - start < 14) return 0;
  // "Exif\0\0" 签名（XMP 等 APP1 段直接跳过）
  if (bytes[start] !== 0x45 || bytes[start + 1] !== 0x78 || bytes[start + 2] !== 0x69 ||
      bytes[start + 3] !== 0x66 || bytes[start + 4] !== 0x00 || bytes[start + 5] !== 0x00) return 0;
  const tiff = start + 6;
  const bo = bytes[tiff];
  const le = bo === 0x49; // 'II' 小端；'MM' 大端
  if (!le && bo !== 0x4D) return 0;
  const rd16 = o => le ? (bytes[o] | (bytes[o + 1] << 8)) : ((bytes[o] << 8) | bytes[o + 1]);
  const rd32 = o => le
    ? ((bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24)) >>> 0)
    : (((bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0);
  if (rd16(tiff + 2) !== 42) return 0; // TIFF 魔数
  const ifd = tiff + rd32(tiff + 4);
  if (ifd + 2 > end) return 0;
  const count = rd16(ifd);
  for (let i = 0; i < count; i++) {
    const e = ifd + 2 + i * 12;
    if (e + 12 > end) return 0;
    if (rd16(e) === 0x0112) return rd16(e + 8); // SHORT count=1，值在 value 字段前 2 字节
  }
  return 0;
}

// ================= 止血开关（远程可关） =================
let _rotateEnabled = true;
let _lastNormFile = '';

function isRotateEnabled() { return _rotateEnabled; }

// 页面 onLoad 时调用：读 ocrRecognize 云函数内置开关（后台执行，不阻塞拍摄入口）
// 取不到（云函数未更新/网络失败）→ 维持默认开启，功能不受影响
function refreshRotateConfig() {
  try {
    wx.cloud.callFunction({ name: 'ocrRecognize', data: { getConfig: true } })
      .then(res => {
        const c = res && res.result && res.result.config;
        if (c && typeof c.rotateEnabled === 'boolean') _rotateEnabled = c.rotateEnabled;
      })
      .catch(() => {});
  } catch (e) { /* 云未初始化等异常：保持默认 */ }
}

// ================= 通用：Promise 超时包装 =================
function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error((label || '操作') + '超时（' + Math.round(ms / 1000) + '秒），请重试')), ms);
  });
  const race = Promise.race([promise, timeout]);
  const clear = () => { if (timer) { clearTimeout(timer); timer = null; } };
  race.then(clear, clear);
  return race;
}

// ================= 主入口 =================
// 返回 { filePath, width, height, rotated, notes }
//   filePath 矫正后文件（失败/无需处理时 = 原图）；width/height 最终像素尺寸（拿不到为 0）
//   rotated 是否发生过转正（供调用方决定"识别为空时是否回退原图重试"）
//   notes 过程记录（写入页面配对日志，供远程排查）
async function normalizeOcrImage(filePath, options) {
  const result = { filePath: filePath || '', width: 0, height: 0, rotated: false, notes: [] };
  if (!filePath) return result;

  // 无论如何先拿一份尺寸信息（调用方兜底用）
  let hint = null;
  try { hint = await wx.getImageInfo({ src: filePath }); } catch (e) { result.notes.push('getImageInfo失败'); }
  if (hint) { result.width = hint.width; result.height = hint.height; }

  // 开关关闭：完全维持旧行为（只回尺寸，不做任何处理）
  if (!_rotateEnabled) { result.notes.push('方向矫正已远程关闭'); return result; }

  // 解析 JPEG 头：EXIF 方向 + 原始像素尺寸（不依赖平台对 getImageInfo 的解释）
  let header = null;
  try { header = await readJpegHeader(filePath); } catch (e) { result.notes.push('JPEG头解析失败'); }

  let orientationInt = 1;
  if (header && header.orientation >= 1 && header.orientation <= 8) {
    orientationInt = header.orientation;
  } else if (hint && hint.orientation && ORIENTATION_IDS[hint.orientation]) {
    orientationInt = ORIENTATION_IDS[hint.orientation];
  }

  const srcW = (header && header.width) || (hint && hint.width) || 0;
  const srcH = (header && header.height) || (hint && hint.height) || 0;
  // 原始像素尺寸（JPEG SOF 解析，即"未转正"坐标系）：回退原图重试时 OCR 坐标以它为基准
  result.rawWidth = srcW;
  result.rawHeight = srcH;
  const longEdge = Math.max(srcW, srcH);
  const needRotate = orientationInt !== 1;
  const needShrink = longEdge > MAX_EDGE;
  if (!needRotate && !needShrink) return result; // 最常见路径（竖屏小图）：完全不动

  // 优先 canvas：转正 + 缩边 + 重编码（顺带抹掉 EXIF，下游 OCR/预览/坐标永久一致）
  const canvasOut = await rotateViaCanvas(filePath, hint, header, orientationInt, srcW, srcH, result.notes);
  if (canvasOut) {
    canvasOut.rawWidth = srcW;
    canvasOut.rawHeight = srcH;
    return canvasOut;
  }

  // canvas 不可用 → compressImage 只能压缩不能转正（不劣于旧行为）
  if (needShrink) {
    const c = await shrinkViaCompress(filePath, result.notes);
    if (c) return c;
  }
  result.notes.push('矫正未执行，使用原图');
  return result;
}

// 读取文件头并解析（FileSystemManager 回调式 API 手动包 Promise，兼容所有基础库）
async function readJpegHeader(filePath) {
  const data = await new Promise((resolve, reject) => {
    wx.getFileSystemManager().readFile({
      filePath, position: 0, length: 262144,
      success: r => resolve(r.data), fail: reject
    });
  });
  return parseJpegHeader(new Uint8Array(data));
}

async function rotateViaCanvas(filePath, hint, header, orientationInt, srcW, srcH, notes) {
  try {
    if (typeof wx.createOffscreenCanvas !== 'function') { notes.push('不支持 OffscreenCanvas'); return null; }
    let canvas = null;
    try { canvas = wx.createOffscreenCanvas({ type: '2d', width: 8, height: 8 }); } catch (e) { canvas = null; }
    if (!canvas || typeof canvas.createImage !== 'function' || !canvas.getContext) {
      notes.push('OffscreenCanvas 2d 不可用');
      return null;
    }

    const img = canvas.createImage();
    await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = filePath; });

    // 探针：解码位图尺寸 vs JPEG 头声明的原始像素尺寸
    const bw = img.width || 0, bh = img.height || 0;
    if (!bw || !bh) { notes.push('读取位图尺寸失败'); return null; }
    const sw = srcW || bw, sh = srcH || bh;

    let m = [1, 0, 0, 1, 0, 0];
    let tw = bw, th = bh;
    // 非正方形 + 位图宽高恰好互换 → 解码器已自动应用 EXIF（部分机型），直接导出避免双重旋转
    const decoderApplied = orientationInt !== 1 && sw !== sh && bw === sh && bh === sw;
    if (decoderApplied) {
      notes.push('解码器已自动转正，直接导出');
    } else {
      if (bw !== sw || bh !== sh) {
        notes.push('位图尺寸异常 ' + bw + 'x' + bh + ' ≠ ' + sw + 'x' + sh);
        return null;
      }
      const t = exifTransform(orientationInt, sw, sh);
      m = t.m; tw = t.tw; th = t.th;
    }

    const scale = Math.min(1, MAX_EDGE / Math.max(tw, th));
    const cw = Math.max(1, Math.round(tw * scale));
    const ch = Math.max(1, Math.round(th * scale));
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, cw, ch);
    // 组合矩阵 = 缩放(S) ∘ 仿射(M)：x' = s·(a·x + c·y + e)
    const s = scale;
    if (typeof ctx.setTransform === 'function') {
      ctx.setTransform(m[0] * s, m[1] * s, m[2] * s, m[3] * s, m[4] * s, m[5] * s);
    } else {
      ctx.transform(m[0] * s, m[1] * s, m[2] * s, m[3] * s, m[4] * s, m[5] * s);
    }
    ctx.drawImage(img, 0, 0);

    // 导出：优先 toDataURL（base64 落盘），失败再试 canvasToTempFilePath
    let outPath = null;
    try {
      const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
      if (dataUrl && dataUrl.indexOf('base64,') > 0) outPath = await writeBase64File(dataUrl.split(',')[1]);
    } catch (e1) { notes.push('toDataURL失败:' + briefErr(e1)); }
    if (!outPath) {
      try {
        const r = await wx.canvasToTempFilePath({ canvas: canvas, fileType: 'jpg', quality: 0.9 });
        if (r && r.tempFilePath) outPath = r.tempFilePath;
      } catch (e2) { notes.push('canvasToTempFilePath失败:' + briefErr(e2)); }
    }
    if (!outPath) { notes.push('矫正图导出失败'); return null; }

    // 自检：导出文件应方向转正、尺寸与画布一致（不过 → 放弃，退回原图）
    let info2 = null;
    try { info2 = await wx.getImageInfo({ src: outPath }); } catch (e) {}
    if (!info2 || !info2.width || !info2.height) { notes.push('导出自检失败'); return null; }
    if (info2.orientation && info2.orientation !== 'up') { notes.push('导出自检方向异常'); return null; }
    if (Math.abs(info2.width - cw) > 2 || Math.abs(info2.height - ch) > 2) { notes.push('导出自检尺寸异常'); return null; }

    cleanupLastNormFile();
    _lastNormFile = outPath;
    notes.push('已矫正方向(' + (ORIENTATION_NAMES[orientationInt] || orientationInt) + ') → ' + cw + 'x' + ch);
    return { filePath: outPath, width: info2.width, height: info2.height, rotated: true, notes: notes.slice() };
  } catch (e) {
    notes.push('矫正异常:' + briefErr(e));
    return null;
  }
}

async function shrinkViaCompress(filePath, notes) {
  try {
    if (typeof wx.compressImage !== 'function') return null;
    const r = await wx.compressImage({ src: filePath, quality: 80 });
    const p = r && r.tempFilePath;
    if (!p) return null;
    let w = 0, h = 0;
    try { const info = await wx.getImageInfo({ src: p }); w = info.width; h = info.height; } catch (e) {}
    notes.push('canvas不可用，已用 compressImage 压缩');
    return { filePath: p, width: w, height: h, rotated: false, notes: notes.slice() };
  } catch (e) {
    notes.push('compressImage失败:' + briefErr(e));
    return null;
  }
}

function writeBase64File(base64) {
  return new Promise((resolve, reject) => {
    const path = wx.env.USER_DATA_PATH + '/ocr_norm_' + Date.now() + '_' + Math.floor(Math.random() * 100000) + '.jpg';
    wx.getFileSystemManager().writeFile({
      filePath: path, data: base64, encoding: 'base64',
      success: () => resolve(path), fail: reject
    });
  });
}

// 清理上一次生成的矫正临时文件（矫正文件只在当次识图流程内使用）
function cleanupLastNormFile() {
  if (!_lastNormFile) return;
  const p = _lastNormFile;
  _lastNormFile = '';
  try { wx.getFileSystemManager().unlink({ filePath: p, fail: () => {} }); } catch (e) {}
}

function briefErr(e) {
  return String((e && (e.errMsg || e.message)) || e || '').slice(0, 80);
}

module.exports = {
  MAX_EDGE,
  ORIENTATION_NAMES,
  ORIENTATION_IDS,
  exifTransform,
  parseJpegHeader,
  normalizeOcrImage,
  refreshRotateConfig,
  isRotateEnabled,
  withTimeout
};
