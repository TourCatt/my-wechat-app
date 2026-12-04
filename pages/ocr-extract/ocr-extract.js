// 构建标记：每次改代码更新，页面"配对日志"区可见，用于确认手机上跑的是不是最新构建
const BUILD_TAG = 'B1024-01';

// 尺寸规格表关键词：行内出现这些词时整行跳过尺码配对（规格表也有 S M L X 列+数值，极易误配）
const SPEC_TABLE_WORDS = ['尺寸表', '测量', '胸围', '夹下', '腰围', '袖长', '袖口', '袖肥', '衣长', '领宽', '肩宽', '裤长', '臀围', '腿围', '下摆', '前长', '后长', '领高', '脚口'];
// 订单行关键词：多行都产出配对结果时，优先保留含这些词的行
const ORDER_ROW_WORDS = ['订单', '主布色', '总数', '制单', '下单', '数量', '小计'];

function lineHasWord(line, words) {
  return line.tokens.some(t => words.some(w => String(t.text).includes(w)));
}

// OCR 结果智能校验模块（纯函数，规则与设计说明见 utils/validate.js 头部注释）
const validate = require('../../utils/validate.js');
// 图片方向矫正（横屏拍照识别不了的根因修复）+ 识别超时 + 远程止血开关
const { normalizeOcrImage, refreshRotateConfig, withTimeout } = require('../../utils/image-process.js');
// AI 解析（aiService 云函数）：开关拉取 + OCR 压缩上送 + 草稿→colorGroups 映射；AI 不可用时全部回退下方规则引擎
const ocrAi = require('../../utils/ocr-ai.js');

Page({
  data: {
    buildTag: BUILD_TAG,
    debugOpen: false,
    debugText: '',
    fileID: '',
    imageUrl: '',
    localPath: '',
    rawPath: '',          // 方向矫正前的原图（仅矫正过时有值）：识别为空时自动回退原图重试用
    normalizeInfo: null,  // {rotated,width,height} 矫正图信息；rotated=true 时 dims 优先于 getImageInfo
    rawFallbackUsed: false,
    ocrError: '',         // 识别失败信息（页面内错误卡片展示，不再只弹窗卡死）
    blocks: [],
    // 多颜色分尺码：每组独立的 entries/pendingSizes/looseNumbers；cur 为当前激活组（wxml 直接绑定）
    colorGroups: [],
    activeColor: 0,
    cur: null,
    hasColors: false,   // 存在命名颜色组时显示颜色标签栏
    anySizes: false,    // 所有组都空时才显示"未识别到尺码"提示
    validation: null,   // OCR 结果智能校验（绿✅/红⚠️状态卡片数据）
    aiDraft: null,      // AI 解析草稿（确认提取时作为手动标签缺失字段的兜底；走规则引擎时为 null）
    showColorModal: false,
    newColorName: '',
    showAssign: false,
    assignSize: '',
    assignQty: '',
    showTagMenu: false,
    tagMenuBlockId: '',
    modalClosing: false,  // 弹窗反向退场动画进行中（200ms 后移除节点）
    tagCount: { company: 0, style: 0, quantity: 0, price: 0, size: 0, number: 0 }
  },

  onLoad(options) {
    const fileID = decodeURIComponent(options.fileID || '');
    const localPath = decodeURIComponent(options.localPath || '');
    const rawPath = decodeURIComponent(options.rawPath || '');
    const rotated = options.rotated === '1';
    const qw = Number(options.w) || 0;
    const qh = Number(options.h) || 0;
    const rw = Number(options.rawW) || 0;
    const rh = Number(options.rawH) || 0;
    this.setData({
      fileID,
      localPath,
      rawPath,
      // 矫正过：记录矫正图尺寸（重编码后 EXIF 已抹掉，该尺寸即 OCR 坐标系的基准）
      normalizeInfo: rotated && qw > 0 && qh > 0
        ? { rotated: true, width: qw, height: qh, rawWidth: rw, rawHeight: rh }
        : null
    });
    refreshRotateConfig(); // 供"重新拍照"路径读取止血开关（拍摄入口 order-edit 也预取过）
    ocrAi.refreshAiConfig(); // 拉取 AI 解析开关与可用模型（静默失败 = 保持关闭，走规则引擎）

    if (localPath) {
      this.setData({ imageUrl: localPath });
      this.runOcr();
    } else if (fileID) {
      this.prepareImage();
    }
  },

  onPullDownRefresh() {
    // 下拉 = 对当前图片重新识别（有本地图或云文件均可）
    const task = (this.data.localPath || this.data.fileID) ? this.runOcr() : Promise.resolve();
    task.finally(() => wx.stopPullDownRefresh());
  },

  async prepareImage() {
    try {
      wx.showLoading({ title: '准备图片...' });
      const temp = await wx.cloud.getTempFileURL({ fileList: [this.data.fileID] });
      const fileItem = temp && temp.fileList && temp.fileList[0];
      const cloudUrl = fileItem && fileItem.tempFileURL;
      if (!cloudUrl) throw new Error('获取云图片链接失败');

      // 识别本身走云函数 fileID，不依赖本地文件：先用临时链接直接展示，
      // downloadFile 失败不再卡死整个流程（此前第二次识别就死在这里）
      this.setData({ imageUrl: cloudUrl });
      try {
        const download = await wx.downloadFile({ url: cloudUrl });
        if (download && download.tempFilePath && download.statusCode === 200) {
          this.setData({ localPath: download.tempFilePath });
        }
      } catch (dlErr) {
        console.warn('下载本地副本失败(不影响识别):', dlErr);
      }
      await this.runOcr();
    } catch (e) {
      console.error('准备图片失败:', JSON.stringify(e));
      this.showError('图片准备失败', e);
    } finally {
      wx.hideLoading();
    }
  },

  async runOcr() {
    this.setData({ ocrError: '' });
    wx.showLoading({ title: 'AI 识别中...', mask: true });
    try {
      await this.ocrWithFallback();
    } catch (e) {
      console.error('OCR 异常:', JSON.stringify(e));
      // 失败改为页面内错误卡片 + 「重新识别」按钮：不再只弹窗卡死，且不清空上次已识别的数据
      this.setData({ ocrError: this.friendlyOcrError(e) });
    } finally {
      wx.hideLoading();
    }
  },

  // 识别一次；若"方向矫正后的图"识别为空、手里还有原图，自动回退原图再试一次（自愈兜底：
  // 个别机型 canvas 行为异常导致矫正不对时，结果也不会比旧版差）
  async ocrWithFallback() {
    let fileID = this.data.fileID;
    if (!fileID && this.data.localPath) {
      const upload = await wx.cloud.uploadFile({
        cloudPath: `orders/${Date.now()}-${Math.floor(Math.random() * 100000)}-ocr.jpg`,
        filePath: this.data.localPath
      });
      fileID = upload.fileID;
      this.setData({ fileID });
    }
    if (!fileID) throw new Error('无法获取图片 fileID');

    try {
      const res = await this.callOcr(fileID);
      const result = res.result || {};
      if (!result.success) throw new Error(result.error || '识别失败');
      await this.applyOcrData(result.data || {}, this.data.normalizeInfo);
    } catch (e) {
      const n = this.data.normalizeInfo;
      const canFallback = n && n.rotated && this.data.rawPath && !this.data.rawFallbackUsed && this.isEmptyTextError(e);
      if (!canFallback) throw e;
      // 原图超过 OCR 约1MB的接口上限时，回退识别必然失败还会白白上传大文件占云存储——直接放弃回退
      const rawSize = await this.fsFileSize(this.data.rawPath);
      if (rawSize > 1024 * 1024) {
        console.warn('原图' + Math.round(rawSize / 1024) + 'KB 超过1MB，跳过回退（避免上传大文件且OCR必拒）');
        throw e;
      }
      console.warn('矫正图识别为空，回退原图重试:', e);
      const upload2 = await wx.cloud.uploadFile({
        cloudPath: `orders/${Date.now()}-${Math.floor(Math.random() * 100000)}-ocr-raw.jpg`,
        filePath: this.data.rawPath
      });
      const res2 = await this.callOcr(upload2.fileID);
      const result2 = res2.result || {};
      if (!result2.success) throw new Error(result2.error || '识别失败（原图重试）');
      // 回退后 OCR 坐标系是"原始像素"——优先用 JPEG 头解析出的原图尺寸，防止百分比坐标算歪
      const n2 = this.data.normalizeInfo;
      const rawDims = n2 && n2.rawWidth > 0 && n2.rawHeight > 0
        ? { width: n2.rawWidth, height: n2.rawHeight } : null;
      await this.applyOcrData(result2.data || {}, rawDims, '方向矫正后识别为空，已自动回退原图重试');
    }
  },

  async callOcr(fileID) {
    // 45 秒超时：云函数正常 3-8 秒，超时基本=异常，宁可报错让用户重试也不无限转圈
    return withTimeout(
      wx.cloud.callFunction({ name: 'ocrRecognize', data: { fileID } }),
      45000,
      '识别'
    );
  },

  isEmptyTextError(e) {
    return /未识别到文字/.test(String((e && (e.message || e.errMsg)) || e));
  },

  // 本地文件大小（字节）；拿不到返回 0（此时按"可回退"处理，由 OCR 端兜底报错）
  fsFileSize(filePath) {
    return new Promise(resolve => {
      try {
        wx.getFileSystemManager().getFileInfo({
          filePath,
          success: r => resolve(r && r.size || 0),
          fail: () => resolve(0)
        });
      } catch (e) { resolve(0); }
    });
  },

  friendlyOcrError(e) {
    const msg = String((e && (e.message || e.errMsg)) || e || '识别失败');
    return msg.length > 220 ? msg.slice(0, 220) + '…' : msg;
  },

  retryOcr() { this.runOcr(); },

  // 解析 OCR 返回并渲染（正常识别 / 回退原图重试共用）
  // dimsPrefer：矫正图尺寸 {rotated,width,height}——矫正图是重编码文件，其尺寸即 OCR 坐标系基准
  async applyOcrData(data, dimsPrefer, extraLog) {
    let imageWidth = data.img_size && (data.img_size.w || data.img_size.W);
    let imageHeight = data.img_size && (data.img_size.h || data.img_size.H);
    if ((!imageWidth || !imageHeight) && dimsPrefer && dimsPrefer.width && dimsPrefer.height) {
      imageWidth = dimsPrefer.width;
      imageHeight = dimsPrefer.height;
    }
    if (!imageWidth || !imageHeight) {
      try {
        const info = await wx.getImageInfo({ src: this.data.localPath || this.data.imageUrl });
        imageWidth = info.width;
        imageHeight = info.height;
      } catch (e) {}
    }
    if (!imageWidth || !imageHeight) { imageWidth = 1; imageHeight = 1; }

    let blocks = normalizeBlocks(data, imageWidth, imageHeight);
    if (!blocks.length) throw new Error('未识别到文字。请让单据占满画面、光线充足、对焦清晰后重拍');
    blocks = this.sortReadingOrder(blocks);
    // 先去掉"5/50"这类同位重影块，配对与数字池共用这一份干净块
    const dedup = dedupSplitNumberBlocks(blocks);
    blocks = dedup.blocks;
    // 尺码自动识别：先自动配对，配不上的进"待配对尺码标签"供人工关联（按颜色分组）
    // 规则引擎始终先算一遍：taggedIds 供图片叠加标记，结果同时是 AI 不可用时的回退兜底
    const detected = detectSizes(blocks);
    detected.taggedIds.forEach(id => {
      const b = blocks.find(x => x.id === id);
      if (b) { b.tag = 'size'; b.tagLabel = '尺码'; }
    });

    // AI 解析优先：aiService 出结构化草稿；任何失败（开关关/超时/输出不合法）都返回 null 走规则引擎，
    // 行为与旧版完全一致（AI 是增强项，绝不拖垮原识别流程）
    const aiUsed = await this.tryAiDraft(data, imageWidth, imageHeight);
    const aiGroups = aiUsed ? ocrAi.aiDraftToColorGroups(aiUsed.draft) : null;

    let groups = aiGroups;
    if (!groups) {
      groups = (detected.groups && detected.groups.length ? detected.groups : [])
        .map((g, i) => ({
          key: 'c' + i,
          name: g.name || '',
          entries: g.entries || [],
          total: (g.entries || []).reduce((s, e) => s + (Number(e.qty) || 0), 0),
          pendingSizes: g.pendingSizes || [],
          looseNumbers: g.looseNumbers || []
        }));
    }
    if (!groups.length) groups.push({ key: 'c0', name: '', entries: [], total: 0, pendingSizes: [], looseNumbers: [] });
    const active = Math.min(this.data.activeColor, groups.length - 1);
    const pairedCount = groups.reduce((s, g) => s + g.entries.length, 0);
    const pendingCount = groups.reduce((s, g) => s + g.pendingSizes.length, 0);

    // 日志前缀：用户截图"配对日志"即可远程判断矫正/回退机制是否生效
    const logPrefix = extraLog || (dimsPrefer && dimsPrefer.rotated ? '已自动矫正拍摄方向' : '');

    // 识别结果 + 校验合并为一次推送（原为两次 setData）
    // AI 路径在配对日志首行标注模型与 prompt 版本，远程截图即可判断走了哪条解析链
    const patch = {
      blocks,
      colorGroups: groups,
      activeColor: active,
      cur: groups[active],
      hasColors: groups.some(g => g.name),
      anySizes: pairedCount > 0 || groups.some(g => g.pendingSizes.length || g.looseNumbers.length),
      debugText: (aiUsed ? '[AI 解析 v' + aiUsed.meta.promptVersion + ' · ' + aiUsed.meta.model + ']\n'
        : (this._aiTried ? '[AI 已尝试但失败/超时，本次自动回退规则引擎]\n' : '')) +
        (logPrefix ? logPrefix + '\n' : '') +
        (dedup.notes.length ? dedup.notes.join('\n') + '\n' : '') + buildDebugText(blocks, detected),
      aiDraft: aiUsed ? aiUsed.draft : null
    };
    patch.tagCount = { company: 0, style: 0, quantity: 0, price: 0, size: 0, number: 0 };
    blocks.forEach(block => { if (patch.tagCount[block.tag] !== undefined) patch.tagCount[block.tag]++; });
    patch.validation = validate.validateOcrResult({ ...this.data, ...patch });
    this.setData(patch);
    if (pairedCount) {
      wx.showToast({ title: `自动配对 ${pairedCount} 个尺码`, icon: 'none' });
    } else if (pendingCount) {
      wx.showToast({ title: `${pendingCount} 个尺码未配上数量，请点击标签关联`, icon: 'none' });
    }
  },

  // AI 解析尝试：返回 { draft, meta } 或 null。任何失败都返回 null（回退规则引擎），绝不向上抛错。
  // 两条路径：本机 Key 直连（wx.request 直连服务商，无需云函数）/ 云函数代理（aiService，推荐）
  async tryAiDraft(data, imageWidth, imageHeight) {
    const rt = ocrAi.getAiRuntime();
    this._aiTried = !!rt; // 供配对日志区分"未启用 AI"与"AI 尝试过但失败回退"
    if (!rt) return null;
    wx.showLoading({ title: 'AI 解析中...', mask: true });
    try {
      if (rt.direct) {
        let imageUrl = '';
        if (rt.vision) {
          const tmp = await wx.cloud.getTempFileURL({ fileList: [this.data.fileID] });
          imageUrl = tmp && tmp.fileList && tmp.fileList[0] && tmp.fileList[0].tempFileURL;
          if (!imageUrl) throw new Error('拿不到图片临时链接');
        }
        return await ocrAi.directExtract({
          apiKey: rt.apiKey,
          modelKey: rt.modelKey,
          provider: rt.modelProvider || '',
          vision: rt.vision,
          data: data,
          dims: { w: imageWidth, h: imageHeight },
          imageUrl: imageUrl
        });
      }
      const req = { action: 'extract', modelKey: rt.modelKey, provider: rt.modelProvider || '', vision: rt.vision, fileID: this.data.fileID || '' };
      if (rt.vision) {
        // 视觉模型：直接看图（临时链接）。文本模型：传压缩后的 OCR 块，省流量
        const tmp = await wx.cloud.getTempFileURL({ fileList: [this.data.fileID] });
        const url = tmp && tmp.fileList && tmp.fileList[0] && tmp.fileList[0].tempFileURL;
        if (!url) throw new Error('拿不到图片临时链接');
        req.imageUrl = url;
      } else {
        req.ocr = ocrAi.slimOcrPayload(data, { w: imageWidth, h: imageHeight });
      }
      const res = await withTimeout(
        wx.cloud.callFunction({ name: 'aiService', data: req }),
        45000,
        'AI 解析'
      );
      const result = (res && res.result) || {};
      if (!result.success) throw new Error(result.error || 'AI 解析失败');
      if (!result.data || !result.data.draft) throw new Error('AI 未返回草稿');
      return result.data;
    } catch (e) {
      console.warn('[ocr-extract] AI 解析不可用，回退规则引擎:', String((e && (e.errMsg || e.message)) || e).slice(0, 200));
      return null;
    }
  },

  // 按阅读顺序排序（从上到下，同行从左到右）
  sortReadingOrder(blocks) {
    return blocks.slice().sort((a, b) => {
      const aBottom = a.top + a.height;
      const bBottom = b.top + b.height;
      const overlapY = Math.min(aBottom, bBottom) - Math.max(a.top, b.top);
      const minHeight = Math.min(a.height, b.height);
      if (minHeight > 0 && overlapY > minHeight * 0.5) {
        return a.left - b.left;
      }
      return a.top - b.top;
    });
  },

  // 当前激活颜色组（页面所有手动操作都作用于此组）
  curGroup() {
    return this.data.colorGroups[this.data.activeColor] || null;
  },
  // 更新当前组并同步 cur（wxml 绑定的快照）
  patchCur(patch) {
    const groups = this.data.colorGroups.slice();
    const i = this.data.activeColor;
    if (i < 0 || i >= groups.length || !groups[i]) return;
    groups[i] = Object.assign({}, groups[i], patch);
    const update = {
      colorGroups: groups,
      cur: groups[i],
      anySizes: groups.some(g => g.entries.length || g.pendingSizes.length || g.looseNumbers.length)
    };
    update.validation = validate.validateOcrResult({ ...this.data, ...update });
    this.setData(update);
  },

  // ===== 颜色标签页 =====
  tapColorTab(e) {
    // 关联/添加颜色弹窗打开时不切换标签，避免把数量写进错误的颜色组
    if (this.data.showAssign || this.data.showColorModal) return;
    const i = Number(e.currentTarget.dataset.index);
    const groups = this.data.colorGroups;
    if (!(i >= 0 && i < groups.length)) return;
    const update = { activeColor: i, cur: groups[i] };
    update.validation = validate.validateOcrResult({ ...this.data, ...update });
    this.setData(update);
  },
  openColorModal() { this.setData({ showColorModal: true, newColorName: '', modalClosing: false }); },
  cancelColorModal() { this._animateClose('showColorModal', { newColorName: '' }); },
  inputColorName(e) { this.setData({ newColorName: e.detail.value }); },
  confirmColorModal() {
    const name = String(this.data.newColorName || '').trim();
    if (!name) { wx.showToast({ title: '请输入颜色名称', icon: 'none' }); return; }
    if (this.data.colorGroups.some(g => g.name === name)) { wx.showToast({ title: '该颜色已存在', icon: 'none' }); return; }
    const group = { key: 'c' + Date.now(), name, entries: [], total: 0, pendingSizes: [], looseNumbers: [] };
    const groups = this.data.colorGroups.concat(group);
    this.setData({
      colorGroups: groups,
      activeColor: groups.length - 1,
      cur: group,
      hasColors: true,
      anySizes: true,
      showColorModal: false,
      newColorName: ''
    });
    wx.showToast({ title: '已添加「' + name + '」，可点文字块标记尺码/数量', icon: 'none' });
  },

  tagBlock(e) {
    this.setData({ showTagMenu: true, tagMenuBlockId: e.currentTarget.dataset.id, modalClosing: false });
  },
  closeTagMenu() { this._animateClose('showTagMenu', { tagMenuBlockId: '' }); },
  // 自定义标记菜单（ActionSheet 上限 6 项，装不下"数量"选项）
  applyTagMenu(e) {
    const key = e.currentTarget.dataset.key;
    const id = this.data.tagMenuBlockId;
    this.setData({ showTagMenu: false });
    if (!id) return;
    if (key === 'size') return this.markBlockAsPendingSize(id);
    if (key === 'number') return this.markBlockAsNumberPool(id);
    const labels = { company: '公司名', style: '款号', quantity: '总件数', price: '公司单价', ignore: '' };
    const blocks = this.data.blocks.map(x => x.id === id ? { ...x, tag: key, tagLabel: labels[key] || '' } : x);
    // 合并原 3 次 setData（blocks → refreshCounts → validation）为 1 次
    const count = { company: 0, style: 0, quantity: 0, price: 0, size: 0, number: 0 };
    blocks.forEach(x => { if (count[x.tag] !== undefined) count[x.tag]++; });
    const update = { blocks, tagCount: count };
    update.validation = validate.validateOcrResult({ ...this.data, ...update });
    this.setData(update);
  },

  // 标记为尺码：块里的尺码字符进"当前颜色的待配对尺码列表"（数量不必在同一块，之后点标签关联）
  markBlockAsPendingSize(id) {
    const block = this.data.blocks.find(x => x.id === id);
    const cur = this.curGroup();
    if (!block || !cur) return;
    const names = [];
    expandTokens(tokenizeLine(block.text)).forEach(t => {
      const n = manualSizeTokenName(t);
      if (n && !names.includes(n)) names.push(n);
    });
    if (!names.length) {
      wx.showToast({ title: '该文字块没有识别到尺码字符（如 S/M/L/2XL/160）', icon: 'none' });
      return;
    }
    const blocks = this.data.blocks.map(x => x.id === id ? { ...x, tag: 'size', tagLabel: '尺码' } : x);
    const count = { company: 0, style: 0, quantity: 0, price: 0, size: 0, number: 0 };
    blocks.forEach(x => { if (count[x.tag] !== undefined) count[x.tag]++; });
    this.setData({ blocks, tagCount: count });
    this.patchCur({ pendingSizes: mergePendingSizes(cur.pendingSizes, names, cur.entries) });
  },

  // 标记为数量：块里的整数进"当前颜色的数字池"，供点尺码标签时关联
  markBlockAsNumberPool(id) {
    const block = this.data.blocks.find(x => x.id === id);
    const cur = this.curGroup();
    if (!block || !cur) return;
    const nums = [];
    expandTokens(tokenizeLine(block.text)).forEach(t => {
      const q = parseQtyToken(t);
      if (q > 0) nums.push(q);
    });
    if (!nums.length) {
      wx.showToast({ title: '该文字块没有可用的整数数量', icon: 'none' });
      return;
    }
    const blocks = this.data.blocks.map(x => x.id === id ? { ...x, tag: 'number', tagLabel: '数量' } : x);
    const count = { company: 0, style: 0, quantity: 0, price: 0, size: 0, number: 0 };
    blocks.forEach(x => { if (count[x.tag] !== undefined) count[x.tag]++; });
    this.setData({ blocks, tagCount: count });
    this.patchCur({ looseNumbers: cur.looseNumbers.concat(nums).slice(0, 30) });
  },

  // 撤销已配对的尺码：尺码回"当前颜色的待配对列表"、数量回"当前颜色的数字池"，方便重新关联
  undoSizeEntry(e) {
    const name = e.currentTarget.dataset.name;
    const cur = this.curGroup();
    if (!cur) return;
    const entry = cur.entries.find(x => x.name === name);
    if (!entry) return;
    const entries = cur.entries.filter(x => x.name !== name);
    const looseNumbers = cur.looseNumbers.concat([entry.qty]);
    if (looseNumbers.length > 30) looseNumbers.shift();
    this.patchCur({
      entries,
      total: entries.reduce((s, x) => s + (Number(x.qty) || 0), 0),
      pendingSizes: mergePendingSizes(cur.pendingSizes, [name], entries),
      looseNumbers
    });
  },

  // ===== 待配对尺码的手动关联（自动配对失败时的兜底交互，作用于当前颜色组） =====
  tapPendingSize(e) {
    const name = e.currentTarget.dataset.name;
    this.setData({ showAssign: true, assignSize: name, assignQty: '', modalClosing: false });
  },
  closeAssign() { this._animateClose('showAssign', { assignSize: '', assignQty: '' }); },
  // 弹窗反向退场动画：先播 anim-*-out，220ms 后再移除节点（与全局其他弹窗模式一致）
  _animateClose(showKey, extra) {
    if (this.data.modalClosing) return;
    this.setData({ modalClosing: true });
    setTimeout(() => {
      this.setData({ [showKey]: false, modalClosing: false, ...(extra || {}) });
    }, 220);
  },
  inputAssignQty(e) { this.setData({ assignQty: e.detail.value }); },
  noop() {},
  toggleDebug() { this.setData({ debugOpen: !this.data.debugOpen }); },
  // 点散装数字一步完成关联
  assignFromLoose(e) {
    const qty = Number(e.currentTarget.dataset.qty);
    if (!(qty > 0)) return;
    const cur = this.curGroup();
    if (!cur) return;
    const looseNumbers = cur.looseNumbers.slice();
    const idx = looseNumbers.indexOf(qty);
    if (idx >= 0) looseNumbers.splice(idx, 1);
    this.applySizeAssign(qty, looseNumbers);
  },
  // 手动输入数量后确认（校验失败时 toast 加长，避免一闪而过让用户以为已生效）
  assignManual() {
    const qty = Number(this.data.assignQty);
    if (!Number.isInteger(qty) || qty <= 0) { wx.showToast({ title: '请输入正整数数量（当前输入未生效）', icon: 'none', duration: 2500 }); return; }
    this.applySizeAssign(qty);
  },
  applySizeAssign(qty, looseNumbers) {
    const cur = this.curGroup();
    if (!cur) {
      // 组异常时也必须关弹窗：全屏遮罩不关会拦截后续一切点击（"点确认提取无反应"的根因）
      this.setData({ showAssign: false, assignSize: '', assignQty: '' });
      wx.showToast({ title: '颜色分组异常，请重新识别后再关联', icon: 'none', duration: 2500 });
      return;
    }
    const entries = mergeSizeEntries(cur.entries, [{ name: this.data.assignSize, qty }]);
    this.patchCur({
      entries,
      total: entries.reduce((s, x) => s + (Number(x.qty) || 0), 0),
      pendingSizes: cur.pendingSizes.filter(n => n !== this.data.assignSize),
      looseNumbers: looseNumbers || cur.looseNumbers
    });
    this.setData({ showAssign: false, assignSize: '', assignQty: '' });
  },
  ignorePendingSize() {
    const cur = this.curGroup();
    if (cur) this.patchCur({ pendingSizes: cur.pendingSizes.filter(n => n !== this.data.assignSize) });
    this.setData({ showAssign: false, assignSize: '', assignQty: '' });
  },

  refreshCounts() {
    const count = { company: 0, style: 0, quantity: 0, price: 0, size: 0, number: 0 };
    this.data.blocks.forEach(x => {
      if (count[x.tag] !== undefined) count[x.tag]++;
    });
    this.setData({ tagCount: count });
  },

  async retake() {
    let isLoading = false;
    try {
      // compressed 选图（免费版云存储只存矫正后的小图，原图不上传）；
      // 方向/尺寸矫正统一在 normalizeOcrImage 内完成（逐层降级，绝不抛错中断）
      const r = await wx.chooseImage({ count: 1, sizeType: ['compressed'], sourceType: ['camera', 'album'] });
      const rawPath = r.tempFilePaths[0];
      wx.showLoading({ title: '处理图片中', mask: true }); isLoading = true;
      const norm = await normalizeOcrImage(rawPath);
      const localPath = norm.filePath;
      this.setData({
        localPath,
        imageUrl: localPath,
        // 矫正过才带原图（识别为空时回退重试用）；重置回退与错误状态
        rawPath: norm.rotated ? rawPath : '',
        normalizeInfo: norm.rotated
          ? { rotated: true, width: norm.width, height: norm.height, rawWidth: norm.rawWidth || 0, rawHeight: norm.rawHeight || 0 }
          : null,
        rawFallbackUsed: false,
        ocrError: '',
        fileID: '',
        blocks: [],
        colorGroups: [],
        activeColor: 0,
        cur: null,
        hasColors: false,
        anySizes: false,
        showColorModal: false,
        newColorName: '',
        showAssign: false,
        assignSize: '',
        assignQty: '',
        showTagMenu: false,
        tagMenuBlockId: '',
        debugText: '',
        validation: null,
        tagCount: { company: 0, style: 0, quantity: 0, price: 0, size: 0, number: 0 }
      });

      try {
        const upload = await wx.cloud.uploadFile({
          cloudPath: `orders/${Date.now()}-${Math.floor(Math.random() * 100000)}-ocr.jpg`,
          filePath: localPath
        });
        this.setData({ fileID: upload.fileID });
      } catch (uploadErr) {
        console.warn('上传云存储失败(不影响识别):', uploadErr);
        this.setData({ fileID: '' });
      }

      isLoading = false;
      wx.hideLoading();
      await this.runOcr();
    } catch (e) {
      if (isLoading) wx.hideLoading();
      if (e.errMsg && !e.errMsg.includes('cancel')) this.showError('操作失败', e);
    }
  },

  confirmExtract() {
    try {
      return this.doConfirmExtract();
    } catch (e) {
      // 任何异常都不能静默：给用户可见反馈，否则表现为"点确认无反应"
      console.error('[确认提取] 异常:', e);
      wx.showModal({
        title: '提取失败',
        content: '确认提取时出错：' + String((e && e.message) || e).slice(0, 200) + '。请截图配对日志反馈。',
        showCancel: false
      });
    }
  },
  doConfirmExtract() {
    // 诊断日志：真机 vConsole 直接核对提交前的数据状态（手动输入是否已回写）
    try {
      const preview = (this.data.colorGroups || []).map(g => ({
        name: g.name, entries: g.entries, pendingSizes: g.pendingSizes, looseNumbers: g.looseNumbers
      }));
    } catch (logErr) { console.error('【调试】日志构造失败:', logErr); }
    // 还有待配对尺码时先确认（跨颜色组聚合），避免误触丢数据
    const pend = [];
    (this.data.colorGroups || []).forEach(g => {
      (g.pendingSizes || []).forEach(n => pend.push((g.name ? g.name + '/' : '') + n));
    });
    if (pend.length) {
      wx.showModal({
        title: '还有尺码未关联数量',
        content: `「${pend.join('、')}」尚未关联数量，确定忽略并返回吗？`,
        confirmText: '忽略并返回',
        cancelText: '继续关联',
        success: r => { if (r.confirm) this.emitWithValidation(); },
        fail: err => {
          console.error('[确认提取] 确认弹窗失败:', err);
          this.emitWithValidation();
        }
      });
      return;
    }
    this.emitWithValidation();
  },
  // 校验发现异常时二次确认才放行（红色卡片状态下拦截"确认提取"）
  emitWithValidation() {
    const v = this.data.validation;
    if (v && v.hasData && !v.ok) {
      wx.showModal({
        title: '数据存在异常',
        content: v.errors.map(e => e.message).join('\n') + '\n确定要继续吗？',
        confirmText: '继续提取',
        cancelText: '返回核对',
        success: r => { if (r.confirm) this.emitOcrResult(); },
        fail: err => {
          console.error('[确认提取] 异常确认弹窗失败:', err);
          this.emitOcrResult();
        }
      });
      return;
    }
    this.emitOcrResult();
  },
  emitOcrResult() {
    try {
      // AI 草稿作为手动标签缺失字段的兜底：人工标记过的字段优先（人工 > AI）；
      // 类型对齐 numberTag 的字符串形态，回填端 order-edit 按原逻辑 Number() 转换
      const ai = this.data.aiDraft || null;
      const aiNumStr = v => {
        const n = Number(v);
        return Number.isFinite(n) && n > 0 ? String(n) : '';
      };
      const values = {
        companyName: joinTag(this.data.blocks, 'company') || (ai && ai.companyName) || '',
        styleNumber: joinTag(this.data.blocks, 'style') || (ai && ai.styleNumber) || '',
        totalQuantity: numberTag(this.data.blocks, 'quantity') || aiNumStr(ai && ai.totalQuantity),
        companyUnitPrice: numberTag(this.data.blocks, 'price') || aiNumStr(ai && ai.companyUnitPrice),
        fileID: this.data.fileID
      };
      // 尺码明细：按颜色分组回传（有配对结果的组）；单一未分色组保留旧 sizes 字段，回填端行为不变
      const groups = (this.data.colorGroups || []).filter(g => g.entries && g.entries.length);
      if (groups.length) {
        values.colors = groups.map(g => ({
          name: g.name || '',
          sizes: g.entries.map(x => ({ name: x.name, qty: Number(x.qty) })),
          sizeMode: g.entries.some(x => !/^\d+$/.test(x.name)) ? 'alpha' : 'number'
        }));
        if (groups.length === 1 && !groups[0].name) {
          // 单色（未分色）组：group 上只有 entries（没有 sizes 字段），需映射为回填端期待的 [{name,qty}]，
          // 否则 values.sizes 为 undefined，order-edit 单色分支的尺码明细不会回填
          values.sizes = groups[0].entries.map(x => ({ name: x.name, qty: Number(x.qty) }));
          values.sizeMode = groups[0].entries.some(x => !/^\d+$/.test(x.name)) ? 'alpha' : 'number';
        }
      }
      try {
        const channel = this.getOpenerEventChannel();
        if (channel && channel.emit) channel.emit('ocrResult', values);
      } catch (e) {
        console.warn('回传数据失败:', e);
      }
      wx.navigateBack({
        fail: err => console.error('[确认提取] navigateBack 失败:', err)
      });
    } catch (e) {
      // 任何异常都不能静默：给用户可见反馈，否则表现为"点确认无反应"
      console.error('[确认提取] emitOcrResult 异常:', e);
      wx.showModal({
        title: '提取失败',
        content: '回传数据时出错：' + String((e && e.message) || e).slice(0, 200) + '。请截图配对日志反馈。',
        showCancel: false
      });
    }
  },

  showError(title, error) {
    console.error(title, JSON.stringify(error));
    wx.showModal({
      title,
      content: String((error && (error.errMsg || error.message)) || '未知错误').slice(0, 300),
      showCancel: false
    });
  }
});

function joinTag(blocks, tag) {
  return blocks.filter(x => x.tag === tag).map(x => x.text).join('');
}

function numberTag(blocks, tag) {
  const text = joinTag(blocks, tag);
  const match = text.replace(/,/g, '').match(/\d+(?:\.\d+)?/);
  return match ? match[0] : '';
}

function normalizeBlocks(data, imageWidth, imageHeight) {
  let parsed = data;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch (e) { parsed = {}; }
  }
  parsed = parsed || {};

  const items = Array.isArray(parsed.items) ? parsed.items : findArray(parsed);

  const blocks = [];
  items.forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    const text = String(item.text || item.DetectedText || item.words || item.content || item.word || '').trim();
    if (!text) return;

    const box = getBox(item);
    const left = box ? box.left : 0;
    const top = box ? box.top : 0;
    const width = box ? box.width : 0;
    const height = box ? box.height : 0;

    blocks.push({
      id: 'block-' + index,
      text,
      rawW: width,
      rawH: height,
      left: clamp(left / imageWidth * 100),
      top: clamp(top / imageHeight * 100),
      // 只保留极小点击兜底（1.5%），不得撑大：真实框宽多在 2-4%，此前强制最小 8% 宽
      // 让所有列的框互相重叠，列配对（matchByX）全线失准（B0823-20 真机横板单据事故）
      width: Math.max(1.5, clamp(width / imageWidth * 100)),
      height: Math.max(1.5, clamp(height / imageHeight * 100)),
      tag: 'ignore',
      tagLabel: ''
    });
  });

  // 兜底：坐标实在读不到时排成两列，保证能点
  const hasGeometry = blocks.some(b => b.rawW > 2 || b.rawH > 2);
  if (!hasGeometry && blocks.length) {
    blocks.forEach((b, i) => {
      const col = i % 2;
      const row = Math.floor(i / 2);
      b.left = 2 + col * 50;
      b.top = Math.min(2 + row * 7, 90);
      b.width = 46;
      b.height = 6;
    });
  }
  return blocks;
}

// OCR 重影数字去重："50" 有时被拆成上下两块（上面小框认出"5"，下面大框认出"50"），
// 两个块都进管线时"5"更靠上会被优先抢配。判定为同一数字的重影时删掉数值小的块。
// 两种情形门槛不同：
// - 前缀拆分（"5"/"50"，值不等）：同 x（中心距≤1.2 且横向重合过半）+ 纵向交叠 ≥60% 小块高度
//   ——表格上下两行的同 x 数字互不交叠，靠纵向条件排除误杀
// - 值相等（"50"/"50"）：必须是几乎完全重叠的双重识别框（中心距≤0.6 且横纵重合各 ≥80%）
//   ——同一行相邻列的两个同值数量（S 列 50 和 M 列 50）纵向必然全交叠、手写框漂移后中心距
//   也可能很近，宽松条件会误删真数据（B0823-9 回归：M 的 50 被删导致漏配）
function dedupSplitNumberBlocks(blocks) {
  const notes = [];
  const removed = new Set();
  for (let i = 0; i < blocks.length; i++) {
    const a = blocks[i];
    if (removed.has(a.id)) continue;
    const va = parseQtyToken(a.text);
    if (va < 0) continue;
    for (let j = 0; j < blocks.length; j++) {
      if (i === j) continue;
      const b = blocks[j];
      if (removed.has(b.id)) continue;
      const vb = parseQtyToken(b.text);
      if (vb < 0) continue;
      const sa = String(va), sb = String(vb);
      if (!(sb.startsWith(sa) || sa.startsWith(sb))) continue;
      const acx = a.left + a.width / 2, bcx = b.left + b.width / 2;
      const xOverlap = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
      const yOverlap = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
      if (va === vb) {
        if (Math.abs(acx - bcx) > 0.6 || xOverlap < 0.8 * Math.min(a.width, b.width) || yOverlap < 0.8 * Math.min(a.height, b.height)) continue;
      } else {
        if (Math.abs(acx - bcx) > 1.2) continue;
        if (xOverlap < 0.5 * Math.min(a.width, b.width)) continue;
        if (yOverlap < 0.6 * Math.min(a.height, b.height)) continue;
      }
      // 保留数值大的（相等时保留面积大的），删另一个
      const drop = va !== vb ? (va < vb ? a : b) : (a.width * a.height <= b.width * b.height ? a : b);
      const keep = drop === a ? b : a;
      removed.add(drop.id);
      notes.push('重影去重: "' + drop.text + '"并入"' + keep.text + '"@(' + keep.left.toFixed(1) + ',' + keep.top.toFixed(1) + ')');
      break;
    }
  }
  return { blocks: removed.size ? blocks.filter(b => !removed.has(b.id)) : blocks, notes };
}

// 万能坐标解析：x/y/w/h、polygon、points、[[x,y],...]、xmin/ymax 等全兼容
function getBox(item) {
  const num = (...keys) => {
    for (const k of keys) {
      if (item[k] !== undefined && item[k] !== null && item[k] !== '') {
        const n = Number(item[k]);
        if (isFinite(n)) return n;
      }
    }
    return undefined;
  };

  const x = num('x', 'X', 'left', 'Left');
  const y = num('y', 'Y', 'top', 'Top');
  const w = num('w', 'W', 'width', 'Width');
  const h = num('h', 'H', 'height', 'Height');
  if (x !== undefined && y !== undefined && w !== undefined && h !== undefined && (w > 0 || h > 0)) {
    return { left: x, top: y, width: w, height: h };
  }

  const xmin = num('xmin', 'x_min');
  const ymin = num('ymin', 'y_min');
  const xmax = num('xmax', 'x_max');
  const ymax = num('y_max', 'ymax');
  if (xmin !== undefined && ymin !== undefined && xmax !== undefined && ymax !== undefined) {
    return { left: xmin, top: ymin, width: xmax - xmin, height: ymax - ymin };
  }

  const pts = collectPoints(item);
  if (pts.length >= 2) {
    const xs = pts.map(p => p.x);
    const ys = pts.map(p => p.y);
    const left = Math.min.apply(null, xs);
    const top = Math.min.apply(null, ys);
    return { left, top, width: Math.max.apply(null, xs) - left, height: Math.max.apply(null, ys) - top };
  }
  return null;
}

function collectPoints(value) {
  const pts = [];
  const isNum = v => typeof v === 'number' ? isFinite(v) : (typeof v === 'string' && v !== '' && isFinite(Number(v)));
  const walk = (v, depth) => {
    if (v == null || depth > 5) return;
    if (Array.isArray(v)) {
      if (v.length === 2 && v.every(isNum)) { pts.push({ x: Number(v[0]), y: Number(v[1]) }); return; }
      v.forEach(c => walk(c, depth + 1));
      return;
    }
    if (typeof v === 'object') {
      const px = v.x !== undefined ? v.x : v.X;
      const py = v.y !== undefined ? v.y : v.Y;
      if (px !== undefined && py !== undefined && isNum(px) && isNum(py)) { pts.push({ x: Number(px), y: Number(py) }); return; }
      Object.keys(v).forEach(k => walk(v[k], depth + 1));
    }
  };
  walk(value, 0);
  return pts;
}

function findArray(value) {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) {
    if (value.some(x => x && typeof x === 'object' && (x.text || x.words || x.content || x.word))) return value;
    for (const x of value) {
      const hit = findArray(x);
      if (hit.length) return hit;
    }
  } else {
    for (const key of Object.keys(value)) {
      const hit = findArray(value[key]);
      if (hit.length) return hit;
    }
  }
  return [];
}

function clamp(value) {
  return Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
}

// ================= 尺码识别（规则解析） =================
// 字母尺码序与 components/size-picker 的 ALPHA_SIZES 保持一致
const ALPHA_SIZES = ['5XS', '4XS', '3XS', '2XS', 'XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', '5XL'];
const SIZE_HEADER_WORDS = ['尺码', '码数', '规格', '尺寸', '颜色', 'SIZE'];
const QTY_HEADER_WORDS = ['数量', '件数', '合计', '总数', '小计', '订单数量', '定单数量', '下单数量', '订单数'];

// ================= 颜色识别（多颜色分尺码） =================
// 颜色词表：多字词优先，单字底色兼容"字+色"或与尺码/数字粘连（"黑S"），英文色名全词匹配。
// 按实际单据词汇直接往列表里追加即可。
const COLOR_MULTI_WORDS = ['大红', '粉红', '玫红', '洋红', '品红', '桃红', '枣红', '梅红', '绯红', '紫红', '豆沙', '香槟', '咖啡', '奶咖', '可可', '藕粉', '藕色', '裸色', '肤色', '金色', '银色', '青色', '青灰', '豆青', '军蓝', '靛蓝', '靛青', '烟灰', '雾蓝', '雾霾蓝', '草绿', '苹果绿', '橄榄绿', '芥末黄', '芥末绿', '铁灰', '麻灰', '蛋黄', '嫩黄', '鹅黄', '桔红', '橘红', '藏青', '藏蓝', '军绿', '酒红', '卡其', '天蓝', '湖蓝', '深灰', '浅灰', '花灰', '枚红', '豆绿', '果绿', '墨绿', '翠绿', '土黄', '姜黄', '米白', '奶白', '雪白', '纯白', '象牙', '炭黑', '深蓝', '浅蓝', '宝蓝', '黑灰', '蓝灰', '绿灰', '桔色', '橘色', '橙色', '棕色', '咖色', '驼色', '杏色', '米色', '粉色', '紫色', '灰色', '绿色', '蓝色', '黄色', '红色', '白色', '黑色', '彩色', '花色'];
const COLOR_SINGLE_CHARS = '黑白红蓝绿黄灰紫粉棕咖米杏驼青';
const COLOR_EN_WORDS = ['black', 'white', 'red', 'blue', 'green', 'yellow', 'gray', 'grey', 'pink', 'purple', 'brown', 'navy', 'khaki', 'beige', 'orange', 'wine'];
const COLOR_STRIP_RE = new RegExp('(?:' + COLOR_MULTI_WORDS.join('|') + '|[' + COLOR_SINGLE_CHARS + '])色?', 'g');
const COLOR_EN_STRIP_RE = new RegExp('\\b(?:' + COLOR_EN_WORDS.join('|') + ')\\b', 'gi');

// token 是否携带颜色词，返回规范色名（中文补"色"后缀、英文小写）；表头词/尺码/纯数字不参与。
// 前缀粘连只放行"色+少量字母数字(+单位)"（黑S/黑100/黑色100件），"白底黑花/红酒"这类长词不误判
const COLOR_STICK_RE = /^[A-Za-z0-9]{1,4}(件|双|条|个|张)?$/;
function detectColorToken(raw) {
  const t = String(raw || '').trim();
  if (!t) return '';
  if (SIZE_HEADER_WORDS.includes(t) || QTY_HEADER_WORDS.includes(t) || ORDER_ROW_WORDS.includes(t)) return '';
  if (normalizeSizeToken(t) || EXTRA_SIZE_TOKENS.includes(t.toUpperCase()) || parseQtyToken(t) >= 0) return '';
  const low = t.toLowerCase();
  if (/^[a-z]{2,10}$/.test(low) && COLOR_EN_WORDS.includes(low)) return low;
  const norm = w => /色$/.test(w) ? w : w + '色';
  for (const w of COLOR_MULTI_WORDS) {
    if (t === w || t === w + '色') return norm(w);
    if (t.length > w.length && t.startsWith(w) && COLOR_STICK_RE.test(t.slice(w.length))) return norm(w);
  }
  if (COLOR_SINGLE_CHARS.indexOf(t[0]) >= 0) {
    const rest = t.slice(1);
    if (rest === '' || rest === '色' || COLOR_STICK_RE.test(rest)) return t[0] + '色';
  }
  return '';
}

// 行内显式颜色词（无则 ''）。一行出现多种不同颜色（"绿色 棕色"并排的图例/表头行）
// 时返回 ''——取第一个会把整片区域误挂到单一颜色（B0823-20 真机：棕色被绿色吞掉）
function explicitColorOf(line) {
  let found = '';
  for (const t of line.tokens) {
    const c = detectColorToken(t.text);
    if (!c) continue;
    if (found && found !== c) return '';
    found = c;
  }
  return found;
}

// 颜色桶：每个颜色一组独立的各通道结果，未分色用 '' 键；list() 按首次出现顺序返回
function createColorBuckets() {
  const map = {};
  const order = [];
  return {
    get(name) {
      const key = name || '';
      if (!map[key]) {
        map[key] = { name: key, tableEntries: [], inlineMixedEntries: [], linePairEntries: [], inlineEntries: [], pending: new Set(), poolSeeds: [] };
        order.push(key);
      }
      return map[key];
    },
    list() { return order.map(k => map[k]); }
  };
}

// 行颜色归组：含颜色词的行开启/切换当前颜色；其后 10% 图高内的行继承该色（容纳
// "颜色行+数量行"分块、拍照稍远行距拉大的情况），更远的行归未分色。同名色合并；
// 显式颜色超过 8 个的多余色归未分色并断开继承（防 OCR 噪音刷出一堆空组，也防止
// 超限颜色行误挂到上一个颜色组）
function assignLineColors(lines) {
  const result = new Array(lines.length).fill('');
  const seen = [];
  let current = '';
  let lastColorBottom = -Infinity;
  lines.forEach((l, i) => {
    const name = explicitColorOf(l);
    if (name) {
      if (!seen.includes(name)) {
        if (seen.length >= 8) {
          current = '';
          lastColorBottom = -Infinity;
          return;
        }
        seen.push(name);
      }
      current = name;
      lastColorBottom = l.bottom;
      result[i] = name;
      return;
    }
    if (current && l.top - lastColorBottom <= 10) { result[i] = current; return; }
    current = '';
  });
  return result;
}

// 颜色识别诊断日志：识别到的颜色及行数 + "疑似颜色词但没进词表"的候选。
// 写入页面"配对日志"，用户截图即可远程判断漏了哪个色名、该往词表补什么词
function buildColorLog(lines, lineColors) {
  const counts = {};
  const candidates = [];
  const candSeen = {};
  lines.forEach((l, i) => {
    const c = lineColors[i] || '';
    if (c) counts[c] = (counts[c] || 0) + 1;
    l.tokens.forEach(t => {
      const s = String(t.text || '').trim();
      if (!/^[\u4e00-\u9fa5]{1,4}色$/.test(s)) return;
      if (SIZE_HEADER_WORDS.includes(s) || QTY_HEADER_WORDS.includes(s) || ORDER_ROW_WORDS.includes(s)) return;
      if (detectColorToken(s)) return;
      if (!candSeen[s]) { candSeen[s] = true; candidates.push(s); }
    });
  });
  const out = [];
  const names = Object.keys(counts);
  out.push('颜色识别: ' + (names.length ? names.map(n => n + '×' + counts[n] + '行').join(' ') : '无（全部归未分色）'));
  if (candidates.length) {
    out.push('疑似颜色词未入词表: ' + candidates.slice(0, 10).join('、') + '（若这是颜色，把它加进词表即可）');
  }
  // 图例多色行（"绿色 棕色"同排出现）：颜色词只存在于图例、表格行没有颜色文字时，
  // 自动分色天然不可用——明确告知走手动建组，不留"为什么没识别出颜色"的疑问
  const legendLines = [];
  lines.forEach(l => {
    const distinct = [];
    l.tokens.forEach(t => {
      const c = detectColorToken(t.text);
      if (c && distinct.indexOf(c) < 0) distinct.push(c);
    });
    if (distinct.length >= 2) legendLines.push(distinct.join('+'));
  });
  if (legendLines.length && !names.length) {
    out.push('颜色词只出现在图例行(' + legendLines.slice(0, 3).join('、') + ')，表格数据行没有颜色文字 → 自动分色不可用，请点"＋添加颜色"手动分组');
  }
  return out;
}

// 尺码 token 归一化：小写转大写、去"码/号"后缀、XXL→2XL 等重复X写法归一；不是尺码返回 ''
function normalizeSizeToken(raw) {
  const t = String(raw || '').trim().toUpperCase().replace(/(码|号)$/, '');
  if (t === 'M') return 'M';
  const m = t.match(/^([2-5])?(X{0,5})([SL])$/);
  if (!m) return '';
  const xs = m[1] ? Number(m[1]) : m[2].length;
  if (xs < 0 || xs > 5) return '';
  if (xs === 0) return m[3];
  if (xs === 1) return 'X' + m[3];
  return xs + 'X' + m[3];
}

// 数量 token：去千分位逗号和"件/双/条/个/张/PCS"等单位，返回非负整数；不是数字返回 -1
function parseQtyToken(raw) {
  const t = String(raw || '').replace(/,/g, '').replace(/(件|双|条|个|张|pcs|pc)$/i, '');
  if (!/^\d{1,6}$/.test(t)) return -1;
  return Number(t);
}

// 切行内 token：空白/中英文标点为分隔；冒号、×、*、/、= 等配对分隔符也视为分隔
// 注意不能把字母 x/X 当分隔符切掉，否则 XL/XS 会被拆坏
function tokenizeLine(text) {
  // 先合并千分位逗号（1,000），再按分隔符切，避免把大数量拆碎
  return String(text || '')
    .replace(/(\d),(?=\d{3}(\D|$))/g, '$1')
    .replace(/[\s,，、;；|]+/g, ' ')
    .replace(/[:：×*\/=＝]/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

// 拆开粘连 token："S码100"、"M200" → ["S", "100"]。
// 数量部分最多 3 位（≤999）：款号"字母+4位数字"（L2197）不能拆成 L=2197 件——
// B0823-20 真机事故：款号被当尺码数量配对，直接得出 L=2197
function expandTokens(tokens) {
  const out = [];
  tokens.forEach(t => {
    const m = String(t).match(/^([2-5]?X{0,5}[SL]|M)码?(\d{1,6})$/i);
    if (m && m[2].length <= 3) { out.push(m[1], m[2]); return; }
    out.push(t);
  });
  return out;
}

// 解析一段文本中的尺码数量对，返回 [{ name, qty }]
// A) 相邻配对："S:100件 M 200"
// B) 表头+数量同行："S M L XL 100 200 150 50"
// C) 数字尺码（长度）显式配对："110:20 115:30"（原文必须带分隔符，避免把任意数字行误判为尺码）
function parseLineSizes(text) {
  // 颜色词先剥掉："黑色 S M L XL 100 200..." 才能走表头+数量分支
  const raw = String(text || '').replace(COLOR_STRIP_RE, ' ').replace(COLOR_EN_STRIP_RE, ' ');
  const tokens = expandTokens(tokenizeLine(raw).filter(t => !SIZE_HEADER_WORDS.includes(t) && !QTY_HEADER_WORDS.includes(t)));
  const entries = [];

  // B) 前缀连续尺码（>=2个）+ 紧跟等量数字 → 按序配对
  if (tokens.length >= 4) {
    let k = 0;
    while (k < tokens.length && normalizeSizeToken(tokens[k])) k++;
    if (k >= 2 && k * 2 <= tokens.length) {
      const tail = tokens.slice(k, k * 2);
      if (tail.every(t => parseQtyToken(t) >= 0)) {
        for (let idx = 0; idx < k; idx++) {
          const q = parseQtyToken(tail[idx]);
          if (q > 0) entries.push({ name: normalizeSizeToken(tokens[idx]), qty: q });
        }
        if (entries.length) return entries;
      }
    }
  }

  // A) 尺码后紧跟数量（中间可隔一个字母 x）
  for (let i = 0; i < tokens.length; i++) {
    const s = normalizeSizeToken(tokens[i]);
    if (!s) continue;
    // 前一个 token 也是尺码 → 本行更像尺码表头，后面的数字大概率是尺码本身（如 "S M L 160"），不配
    if (i > 0 && normalizeSizeToken(tokens[i - 1])) continue;
    let j = i + 1;
    if (j < tokens.length && /^[xX×]$/.test(tokens[j])) j++;
    const q = j < tokens.length ? parseQtyToken(tokens[j]) : -1;
    if (q > 0) { entries.push({ name: s, qty: q }); i = j; }
  }
  if (entries.length) return entries;

  // C) 数字尺码：100-250 栅格值（尾数0/5，非栅格值如 221 是"合计"等误读）+ 分隔符 + 数量
  const re = /(?:^|[\s,，、;；])(1\d[05]|2[0-4][05]|250)\s*[:：×*\/=＝]\s*(\d{1,6})(?=[\s,，、;；]|件|双|条|个|张|pcs|pc|$)/gi;
  let m;
  while ((m = re.exec(raw))) entries.push({ name: m[1], qty: Number(m[2]) });
  return entries;
}

// ================= 模糊行聚类与配对（兼容手写体漂移） =================

// 行聚类：放宽严格同行判定——手写体字符会上下漂移，
// 与当前行平均中心的距离小于 0.85×平均字高即归入同一逻辑行；保留行的 X 范围供配对用
function buildLines(blocks) {
  const sorted = blocks.slice().sort((a, b) => a.top - b.top);
  const lines = [];
  sorted.forEach(b => {
    const cur = lines[lines.length - 1];
    if (cur) {
      const avgH = cur.blocks.reduce((s, x) => s + x.height, 0) / cur.blocks.length;
      const meanCenter = cur.blocks.reduce((s, x) => s + x.top + x.height / 2, 0) / cur.blocks.length;
      // 竖排文字常被 OCR 合成"整列大块"（高 20-40%+）：既不并入行（会把相距很远的行黏成
      // 一行），也不让普通小块并进大块行，双向隔离（B0823-20 真机左侧尺码竖列事故）
      if (b.height > Math.max(avgH * 3, 8) || (avgH > 8 && b.height * 3 < avgH)) {
        lines.push({ blocks: [b] });
        return;
      }
      if (Math.abs(b.top + b.height / 2 - meanCenter) < avgH * 0.85) { cur.blocks.push(b); return; }
    }
    lines.push({ blocks: [b] });
  });
  lines.forEach(l => {
    l.blocks.sort((a, b) => a.left - b.left);
    // token 级 X 位置估算：单 token 块用块中心，多 token 块按 token 数均分（手写字块常是单字一块，位置精确）。
    // token 记录 blockId/ti 归属，供数字池去重和"已被配对消费"排除
    l.tokens = [];
    l.blocks.forEach(blk => {
      const toks = expandTokens(tokenizeLine(blk.text));
      toks.forEach((t, i) => l.tokens.push({ text: t, x: blk.left + blk.width * ((i + 0.5) / toks.length), blockId: blk.id, ti: i }));
    });
    l.left = Math.min.apply(null, l.blocks.map(b => b.left));
    l.right = Math.max.apply(null, l.blocks.map(b => b.left + b.width));
    l.top = Math.min.apply(null, l.blocks.map(b => b.top));
    l.bottom = Math.max.apply(null, l.blocks.map(b => b.top + b.height));
    l.height = l.bottom - l.top || 1;
  });
  return lines;
}

// 额外尺码 token：均码/混码/FREE/OS 等非 S-XL 体系的尺码写法
const EXTRA_SIZE_TOKENS = ['均码', '混码', 'FREE', 'OS'];

// 尺码 token（含数字尺码 100-250 与均码等），返回归一化名；不是尺码返回 ''
// 数字分支收紧到栅格（步进5）："合计"误读成 221 这类非栅格值不能再成为尺码标签
function sizeTokenName(tok) {
  const a = normalizeSizeToken(tok);
  if (a) return a;
  const t = String(tok || '').trim().toUpperCase();
  if (EXTRA_SIZE_TOKENS.includes(t)) return t;
  return isOnNumberSizeGrid(tok) ? String(Number(tok)) : '';
}

// 手动标记用的宽口径：用户显式标记的块不受自动通道白名单限制（如自定义非栅格数字码）
function manualSizeTokenName(tok) {
  const n = sizeTokenName(tok);
  if (n) return n;
  const v = Number(tok);
  return Number.isInteger(v) && v >= 100 && v <= 250 ? String(v) : '';
}

// 行内识别尺码表头列，容忍左侧标签列（袖子面/幅宽等）和右侧小计列：
// - 整行纯数字（数量行形态）：必须全部在长度模式栅格（100-250 步进5）上才算表头
// - 混排行：取最长"连续尺码段"（≥2 个）。数字 token 只有紧挨字母码（≤1.5 列距）才算尺码
//   （手写在 S M L 后面加的 160 算；规格表混进来的 215 等孤立数值不算），两侧非尺码 token 视为标签列
// 返回 token 数组（附加 allNumeric/hasSideLabels 属性），找不到返回 []
function classifySizeHeader(line) {
  if (lineHasWord(line, SPEC_TABLE_WORDS)) return [];
  const ts = line.tokens.filter(t => !SIZE_HEADER_WORDS.includes(t.text) && !QTY_HEADER_WORDS.includes(t.text) && !detectColorToken(t.text));
  if (ts.length < 2) return [];
  const alphaTs = ts.filter(t => normalizeSizeToken(t.text));
  const names = ts.map(t => t.text);
  let best;
  if (ts.every(t => parseQtyToken(t.text) >= 0)) {
    // 整行纯数字：全部落在长度栅格上才算数字尺码表头（"110 115 120"），
    // 否则"100 200 150 50"数量行 / 规格数值行不认
    if (!ts.every(t => isOnNumberSizeGrid(t.text))) return [];
    best = ts.map((t, i) => ({ text: t.text, x: t.x, name: String(Number(t.text)) }));
  } else {
    if (alphaTs.length < 2) return [];
    best = [];
    let cur = [];
    ts.forEach(t => {
      const name = normalizeSizeToken(t.text) || extraSizeTokenName(t.text) || numericTokenAsSize(t, alphaTs);
      if (name) {
        cur.push({ text: t.text, x: t.x, name });
        if (cur.length > best.length) best = cur;
      } else {
        cur = [];
      }
    });
    if (best.length < 2) return [];
  }
  best.allNumeric = best.every(h => /^\d+$/.test(h.name));
  best.hasSideLabels = best.length !== ts.length;
  return best;
}

// 额外尺码 token（均码/混码/FREE/OS）的独立判定，供配对路径谓词复用
function extraSizeTokenName(tok) {
  const t = String(tok || '').trim().toUpperCase();
  return EXTRA_SIZE_TOKENS.includes(t) ? t : '';
}

// 数字尺码栅格：长度模式生成 100-250 步进 5，非栅格值（209/213 等）不算尺码
function isOnNumberSizeGrid(tok) {
  const n = Number(tok);
  return Number.isInteger(n) && n >= 100 && n <= 250 && n % 5 === 0;
}

// 混排行里的数字 token 是否可当尺码：必须在栅格上，且紧挨某个字母码（≤1.5 列距）——
// 对应"手写在 S M L 后面加的 160"场景；规格表混入的孤立数值（如离尺码簇很远的 215）不算
function numericTokenAsSize(t, alphaTs) {
  if (!isOnNumberSizeGrid(t.text) || !alphaTs.length) return '';
  const xs = alphaTs.map(a => a.x);
  const step = xs.length > 1 ? (Math.max.apply(null, xs) - Math.min.apply(null, xs)) / (xs.length - 1) : 6;
  const near = alphaTs.some(a => Math.abs(a.x - t.x) <= Math.max(step * 1.5, 8));
  return near ? String(Number(t.text)) : '';
}

// 干扰数字判断：百分比、日期、金额、比例/时间等格式不进数字池（小数由 parseQtyToken 天然排除）
function isInterferenceNumberText(raw) {
  const t = String(raw || '');
  return /[%％]/.test(t) || /[年月日]/.test(t) || /[￥¥元]/.test(t) ||
    /\d{1,4}[-/.]\d{1,2}/.test(t) || /\d\s*[:：]\s*\d/.test(t);
}

// 汇总文字：小计/合计/总计/总数列的值是跨码汇总，不是某码数量
const SUMMARY_WORDS = ['小计', '合计', '总计', '总数'];
// 汇总列数字排除：行内"小计/合计"等文字右侧紧邻（≤8% 图宽，约一列）的数字是汇总值，
// 不参与尺码配对（可进数字池供人工）。汇总文字被 OCR 漏识时由 matchByX 列边界兜底
function nearSummaryToken(line, tok) {
  return line.tokens.some(t => SUMMARY_WORDS.includes(t.text) && tok.x > t.x && tok.x - t.x <= 8);
}

// X 就近配对：每个数字关联 X 位置最近的尺码，双边一对一；距离超阈值不强行配。
// 尺码多、数字少（或反之）时按位置匹配，配不上的留给兜底标签。
// 列边界约束：数字必须落在相邻尺码标签的中线之间（首列左界放 0.7 列、尾列右界仅 0.6 列容差）——
// 最右尺码（如 2XL）右侧的小计/合计列数字禁止越界抢配（HC25 的 2XL=78 误配根因）。
// 前置条件：headerTokens 按 x 升序（classifySizeHeader / pairInlineMixed 的调用方均保证）
function matchByX(headerTokens, numTokens) {
  const xs = headerTokens.map(h => h.x);
  const step = xs.length > 1 ? (Math.max.apply(null, xs) - Math.min.apply(null, xs)) / (xs.length - 1) : 8;
  const maxDist = Math.min(20, Math.max(4, step * 1.2));
  const bounds = headerTokens.map((h, i) => [
    i === 0 ? h.x - step * 0.7 : (headerTokens[i - 1].x + h.x) / 2,
    i === headerTokens.length - 1 ? h.x + step * 0.6 : (h.x + headerTokens[i + 1].x) / 2
  ]);
  const cand = [];
  numTokens.forEach((n, ni) => headerTokens.forEach((h, hi) => {
    if (n.x < bounds[hi][0] || n.x > bounds[hi][1]) return;
    cand.push({ d: Math.abs(n.x - h.x), ni, hi });
  }));
  cand.sort((a, b) => a.d - b.d);
  const usedN = new Set(), usedH = new Set(), pairs = [];
  cand.forEach(c => {
    if (usedN.has(c.ni) || usedH.has(c.hi) || c.d > maxDist) return;
    usedN.add(c.ni); usedH.add(c.hi);
    pairs.push({ hi: c.hi, ni: c.ni });
  });
  return { pairs, usedH };
}

// 配对策略：数字 token 各自在独立的单字块里（坐标真实，如分格 OCR/手写）
// → X 就近；数字整行一块或与标签混排（位置是均分估算）→ 按阅读顺序 zip 前 N 个，
// 避免标签 token 把均分位置推偏导致错列
function pairRows(headerTokens, numLine, nts) {
  const tokensPerBlock = {};
  numLine.tokens.forEach(t => { tokensPerBlock[t.blockId] = (tokensPerBlock[t.blockId] || 0) + 1; });
  const real = nts.every(n => n.blockId && tokensPerBlock[n.blockId] === 1);
  if (real) return matchByX(headerTokens, nts);
  const pairs = [], usedH = new Set();
  const k = Math.min(headerTokens.length, nts.length);
  for (let idx = 0; idx < k; idx++) { pairs.push({ hi: idx, ni: idx }); usedH.add(idx); }
  return { pairs, usedH };
}

// 纵排配对：整行恰好是 (尺码,数量) 交替对（如 "S 50 M 76"，尺码和数量分格的单据）。
// 必须全部成对且至少含一个字母码才认——纯数字行（如 "100 200 150 50" 数量行）不误配；
// 颜色 token（"黑色 S 50 M 30"）先剥掉再数对。逐对做列域校验：数量须落在该码的
// 列域内（±0.7/0.6 列）——混排交错行（S 7 M 23 … 2XL 78）滤色后恰好也是交替序列，
// 不校验位置会把最右码右侧的小计数字误配为最后一对（HC25 的 2XL=78 误配根因），
// 出界对直接丢弃、其余保留。返回 { entries, usedKeys }，配不成返回 null
function parseLinePairs(line) {
  const ts = line.tokens.filter(t => !detectColorToken(t.text));
  if (ts.length < 2 || ts.length % 2 !== 0) return null;
  const sizeXs = ts.filter((_, k) => k % 2 === 0).map(t => t.x);
  const single = sizeXs.length === 1; // 单码行无列距信息可估，跳过列域校验
  const sx = sizeXs.length > 1 ? (Math.max.apply(null, sizeXs) - Math.min.apply(null, sizeXs)) / (sizeXs.length - 1) : 8;
  let hasAlpha = false;
  const entries = [];
  const usedKeys = [];
  for (let i = 0; i < ts.length; i += 2) {
    const name = sizeTokenName(ts[i].text);
    const qty = parseQtyToken(ts[i + 1].text);
    if (!name || qty <= 0) return null;
    if (normalizeSizeToken(ts[i].text)) hasAlpha = true;
    const qx = ts[i + 1].x;
    if (!single && (qx < ts[i].x - sx * 0.7 || qx > ts[i].x + sx * 0.6)) continue; // 列域外 → 丢该对
    entries.push({ name, qty });
    usedKeys.push(ts[i + 1].blockId + '#' + ts[i + 1].ti);
  }
  if (!hasAlpha || !entries.length) return null;
  return { entries, usedKeys };
}

// 缺列推断（中段）：OCR 漏识别/误读单个字母（L 最常见）时，相邻两个字母码之间
// 出现"物理空档"。两个字母也触发（列距按 间距/应隔列数 估算）：
// 1) 误读修复：空档预期位置附近有数量为 1 的 token → 它就是被误读的字母本体（如 L→1），转为该码
// 2) 虚拟补列：空档内部有数字、或间距明显偏大（≥1.6 倍应隔列宽）→ 按等分位置补虚拟列
// 配不上数量的虚拟列直接丢弃（不进待配对），避免产生噪音
function withInferredColumns(sizes, nums) {
  const alpha = sizes.filter(s => ALPHA_SIZES.includes(s.name) && !s.phantom);
  if (alpha.length < 2) return { sizes, nums, inferred: [], glyphKeys: [] };
  const sorted = alpha.slice().sort((a, b) => a.x - b.x);
  const outSizes = sizes.slice();
  const outNums = nums.slice();
  const inferred = [];
  const glyphKeys = []; // 被转为字母的 token（如 1→L），不能再进数字池

  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1], b = sorted[i];
    const idxGap = ALPHA_SIZES.indexOf(b.name) - ALPHA_SIZES.indexOf(a.name);
    if (idxGap < 2) continue;
    const inner = ALPHA_SIZES.slice(ALPHA_SIZES.indexOf(a.name) + 1, ALPHA_SIZES.indexOf(b.name)).slice(0, 2);
    const gapWidth = b.x - a.x;
    const unit = gapWidth / idxGap;
    // 空档内部区间（离两侧字母至少 0.55 列）
    const interiorLo = a.x + unit * 0.55, interiorHi = b.x - unit * 0.55;
    const hasInteriorNum = outNums.some(n => n.x >= interiorLo && n.x <= interiorHi);
    if (!hasInteriorNum) continue;
    inner.forEach((name, k) => {
      const expectedX = a.x + gapWidth * ((k + 1) / (inner.length + 1));
      // 误读修复：预期位置附近的数量 1 → 字母本体（L→1 最常见）
      const glyphIdx = outNums.findIndex(n => n.qty === 1 && Math.abs(n.x - expectedX) <= Math.max(unit * 0.6, 2.5));
      if (glyphIdx >= 0) {
        const g = outNums.splice(glyphIdx, 1)[0];
        outSizes.push({ x: g.x, name, key: 'glyph-' + name });
        glyphKeys.push(g.key);
        inferred.push(name + '(误读修复)');
        return;
      }
      outSizes.push({ x: expectedX, name, key: 'phantom-' + name, phantom: true });
      inferred.push(name);
    });
  }
  outSizes.sort((p, q) => p.x - q.x);
  return { sizes: outSizes, nums: outNums, inferred, glyphKeys };
}

// 行内混排配对：OCR/行聚类把尺码表头行和数据行并成同一"行"（token 交错）时，
// 行内按 X 就近把数字归给尺码。校验：≥2 尺码、≥2 数字、数字交错夹在首尾尺码之间
// （数字聚在尺码一侧的多是规格行，不配）；尺寸规格表行（含胸围/袖长等词）直接跳过；
// 缺列推断含误读修复（L→1）；左缘缺列自动配（左侧无小计列，安全），右缘只进待配对（防误抢小计）
function pairInlineMixed(line, interferenceBlockIds) {
  if (lineHasWord(line, SPEC_TABLE_WORDS)) return null;
  const alphaTs = line.tokens.filter(t => !interferenceBlockIds.has(t.blockId) && normalizeSizeToken(t.text));
  if (alphaTs.length < 2) return null;
  const sizes = [], nums = [];
  line.tokens.forEach(t => {
    if (interferenceBlockIds.has(t.blockId)) return;
    const name = normalizeSizeToken(t.text) || extraSizeTokenName(t.text) || numericTokenAsSize(t, alphaTs);
    if (name) { sizes.push({ x: t.x, name, key: t.blockId + '#' + t.ti }); return; }
    const q = parseQtyToken(t.text);
    if (q >= 0) nums.push({ x: t.x, qty: q, key: t.blockId + '#' + t.ti });
  });
  if (sizes.length < 2 || nums.length < 2) return null;
  const xs = sizes.map(s => s.x);
  const minX = Math.min.apply(null, xs), maxX = Math.max.apply(null, xs);
  // 交错校验（带容差：数量常落在最外侧尺码的稍右/稍左），数字聚在尺码一侧的多是规格行
  if (nums.filter(n => n.x >= minX - 2.5 && n.x <= maxX + 2.5).length < 2) return null;
  if (sizes.every(s => /^\d+$/.test(s.name)) && nums.every(n => n.qty >= 100 && n.qty <= 250)) return null;

  // 中段缺列推断（误读修复 + 虚拟补列），两个字母也触发
  const inferredInfo = withInferredColumns(sizes, nums);
  const allSizes = inferredInfo.sizes.slice();
  const workNums = inferredInfo.nums.slice();
  const inferred = inferredInfo.inferred.slice();

  // 列距估算（用真实字母列 + 误读修复列，排除虚拟列）
  const realAlphas = allSizes.filter(s => ALPHA_SIZES.includes(s.name) && !s.phantom).sort((a, b) => a.x - b.x);
  let step = 0;
  if (realAlphas.length >= 2) {
    const unitSteps = [];
    for (let i = 1; i < realAlphas.length; i++) {
      const g = ALPHA_SIZES.indexOf(realAlphas[i].name) - ALPHA_SIZES.indexOf(realAlphas[i - 1].name);
      if (g >= 1) unitSteps.push((realAlphas[i].x - realAlphas[i - 1].x) / g);
    }
    if (unitSteps.length) {
      unitSteps.sort((a, b) => a - b);
      step = unitSteps[Math.floor(unitSteps.length / 2)];
    }
  }
  const nearSubtotal = n => step > 0 && line.tokens.some(t =>
    SUMMARY_WORDS.includes(t.text) && t.x < n.x && n.x - t.x <= step * 1.2);
  const nearestReal = n => Math.min.apply(null, realAlphas.map(a => Math.abs(a.x - n.x)));

  // 左缘缺列（如 S 漏识）：最左字母外侧约 1 列处有落单数字 → 补虚拟列自动配。
  // 左侧没有小计列，自动配安全；要求数字贴近预期列位且明显更靠近虚拟列
  const edgeAuto = [];
  if (step > 0 && realAlphas.length) {
    const li = ALPHA_SIZES.indexOf(realAlphas[0].name);
    if (li > 0) {
      const zx = realAlphas[0].x - step;
      const hit = workNums.find(n => n.qty > 0 && !nearSubtotal(n) &&
        Math.abs(n.x - zx) <= step * 0.6 && Math.abs(n.x - zx) < 0.6 * nearestReal(n));
      if (hit) {
        const name = ALPHA_SIZES[li - 1];
        allSizes.push({ x: zx, name, key: 'phantom-' + name, phantom: true });
        inferred.push(name + '(左缘)');
        edgeAuto.push(name);
      }
    }
  }
  allSizes.sort((p, q) => p.x - q.x);

  // 汇总数字（小计/合计列）不参与配对——最右尺码右侧的汇总值最容易被就近抢配；
  // 但仍留在 leftovers 进数字池，供人工关联
  const pairNums = workNums.filter(n => !nearSubtotal(n));
  const { pairs } = matchByX(allSizes, pairNums);
  if (!pairs.length) return null;
  const pairedKeys = new Set(pairs.map(p => pairNums[p.ni].key));
  const leftovers = workNums.filter(n => n.qty > 0 && !pairedKeys.has(n.key));

  // 右缘缺列（如 2XL 漏识）：只进待配对、不自动配——右侧紧邻小计/合计列，防止误抢
  const edgePending = [];
  if (step > 0 && realAlphas.length) {
    const ri = ALPHA_SIZES.indexOf(realAlphas[realAlphas.length - 1].name);
    if (ri < ALPHA_SIZES.length - 1) {
      const zx = realAlphas[realAlphas.length - 1].x + step;
      const hit = leftovers.find(n => !nearSubtotal(n) &&
        Math.abs(n.x - zx) <= step * 0.8 && Math.abs(n.x - zx) < 0.6 * nearestReal(n));
      if (hit) edgePending.push(ALPHA_SIZES[ri + 1]);
    }
  }

  return {
    entries: pairs.filter(p => workNums[p.ni].qty > 0).map(p => ({ name: allSizes[p.hi].name, qty: workNums[p.ni].qty })),
    consumedKeys: Array.from(pairedKeys).concat(inferredInfo.glyphKeys || []),
    leftoverNumbers: leftovers,
    allNumbers: workNums.filter(n => n.qty > 0).map(n => ({ key: n.key, qty: n.qty })),
    inferred,
    edgePending
  };
}

// 尺码排序值：字母码按 ALPHA_SIZES 序（0-12），数字码按数值（100-250），其他靠后
function sizeOrder(name) {
  const idx = ALPHA_SIZES.indexOf(name);
  if (idx >= 0) return idx;
  const n = Number(name);
  return Number.isInteger(n) && n >= 100 && n <= 250 ? n : 9999;
}

// 合并尺码条目：同名后者覆盖前者、数量<=0 丢弃、按规范顺序排序；
// 保留 inferred 标注（漏码推导出的数量在界面上带 * 区分，可点击撤销）
function mergeSizeEntries(existing, incoming) {
  const map = {};
  [].concat(existing || [], incoming || []).forEach(e => {
    if (e && e.name && Number(e.qty) > 0) map[e.name] = { name: e.name, qty: Number(e.qty), inferred: !!e.inferred };
  });
  return Object.keys(map)
    .map(name => map[name])
    .sort((a, b) => sizeOrder(a.name) - sizeOrder(b.name));
}

// 合并待配对尺码标签：去重、排除已有明细、按规范顺序排序
function mergePendingSizes(existing, names, entries) {
  const set = new Set([].concat(existing || [], names || []));
  return Array.from(set)
    .filter(n => !entries.some(e => e.name === n))
    .sort((a, b) => sizeOrder(a) - sizeOrder(b))
    .slice(0, 30);
}

// 自动检测入口：行内解析 + 模糊行配对 + 兜底标签/数字池收集。
// 配对失败的尺码绝不丢弃——渲染成"待配对尺码标签"；尺码附近的数字进"数字池"，供人工点击关联。
// 多颜色分尺码：各通道结果按行颜色分桶，返回 groups=[{name,entries,pendingSizes,looseNumbers}]；
// 未分色（''）组等价于原有单份结果，单色订单 groups 只有一组、行为与旧版完全一致
function detectSizes(blocks) {
  const taggedIds = [];
  const excludedTokens = new Set(); // 数字 token 已被自动配对消费，不进数字池
  // 干扰块（日期/百分比/比例/金额等）：配对和数字池都不取其中的数字
  const interferenceBlockIds = new Set();
  blocks.forEach(b => { if (isInterferenceNumberText(b.text)) interferenceBlockIds.add(b.id); });

  const lines = buildLines(blocks);
  const lineColors = assignLineColors(lines);
  const blockColor = {};
  lines.forEach((l, i) => l.blocks.forEach(b => { blockColor[b.id] = lineColors[i] || ''; }));
  const buckets = createColorBuckets();
  const bucketOf = blockId => buckets.get(blockColor[blockId]);

  // 1) 行内高置信解析（"S:100 M:200" 这类自带数量的写法）
  blocks.forEach(b => {
    const e = parseLineSizes(b.text);
    if (e.length) {
      const bkt = bucketOf(b.id);
      bkt.inlineEntries.push.apply(bkt.inlineEntries, e);
      taggedIds.push(b.id);
      expandTokens(tokenizeLine(b.text)).forEach((t, ti) => excludedTokens.add(b.id + '#' + ti));
    }
  });

  // 2) 同列垂直配对（横排表格）：检测到尺码表头行后，向下扫描投影内的数字 token，逐列就近归到尺码。
  //    多颜色竖表模式：下方出现颜色行时，每个颜色行对完整表头列集独立配对（列不收缩），
  //    扫描放宽到 12 行 / 12 倍行高（30% 兜底），容纳 3-4 个颜色行+合计行
  const consumed = new Set();
  const headerLog = []; // 页面"配对日志"调试信息
  const summarySeeds = {}; // color -> [汇总候选数字]：表头行被排除配对的小计/合计值，供漏码推导
  // 颜色识别诊断（识别到哪些色、哪些疑似色名没进词表）——多颜色识别问题的远程排查入口
  headerLog.push.apply(headerLog, buildColorLog(lines, lineColors));
  for (let i = 0; i < lines.length; i++) {
    if (consumed.has(i)) continue;
    // 竖排整列大块（高>15%图高）不是表头行：防止左侧尺码竖列被当表头扫描
    // （B0823-21 真机：竖列被当表头，待配对混入整列尺码名，日志出现"下方329%"荒谬值）
    if (lines[i].height > 15) continue;
    const headerTokens = classifySizeHeader(lines[i]);
    if (!headerTokens.length) continue;
    // 纯数字"尺码段"旁边还有标签（如"幅宽 150 160"规格行）→ 更可能是尺寸值而非尺码表头
    if (headerTokens.allNumeric && headerTokens.hasSideLabels) {
      headerLog.push('#' + i + '[' + headerTokens.map(h => h.name).join(' ') + '] 跳过(疑似规格行)');
      continue;
    }
    const header = lines[i];
    const xs = headerTokens.map(h => h.x);
    const step = xs.length > 1 ? (Math.max.apply(null, xs) - Math.min.apply(null, xs)) / (xs.length - 1) : 8;
    const margin = Math.max(step * 1.2, 8);
    const allNumericHeader = headerTokens.allNumeric;

    let colorMode = false;
    for (let j = i + 1; j < lines.length && j <= i + 12; j++) {
      if (lines[j].top - header.bottom > Math.max(header.height * 12, 30)) break;
      if (explicitColorOf(lines[j])) { colorMode = true; break; }
    }
    const maxGap = colorMode ? Math.max(header.height * 12, 30) : Math.max(header.height * 8, 14);
    const scanDepth = colorMode ? 12 : 5;

    const usedLines = new Set();      // 贡献过配对的行号
    // 只收表头水平投影内的数字 token（X 方向过滤，挡掉两侧尺寸表区域的干扰数字）；
    // 汇总候选（小计/合计文字右侧、或落在最右尺码列界右侧的数字）不进配对，单独返回供漏码推导
    const lastHeaderX = headerTokens.length ? headerTokens[headerTokens.length - 1].x : 0;
    const rightBound = lastHeaderX + step * 0.6;
    const collectNts = j => {
      const nts = [];
      const summaries = [];
      lines[j].tokens.forEach(t => {
        const q = parseQtyToken(t.text);
        if (q < 0) return;
        if (interferenceBlockIds.has(t.blockId)) return;
        if (t.x < header.left - margin || t.x > header.right + margin) return;
        if (nearSummaryToken(lines[j], t) || t.x > rightBound) { summaries.push(q); return; }
        nts.push({ x: t.x, qty: q, key: t.blockId + '#' + t.ti, blockId: t.blockId });
      });
      // 诊断日志：行内全部数字候选的汇总判定细节（含被投影过滤的，便于区分"没收集"和"被边界挡掉"）
      const dbgCands = lines[j].tokens
        .filter(t => parseQtyToken(t.text) >= 0 && !interferenceBlockIds.has(t.blockId))
        .map(t => ({
          text: t.text, x: t.x, y: lines[j].top,
          nearSummary: nearSummaryToken(lines[j], t),
          rightOfLastSize: t.x > rightBound,
          inProjection: t.x >= header.left - margin && t.x <= header.right + margin
        }));
      if (dbgCands.length) {
        // 判定过程同步进页面"配对日志"（真机截图即可诊断，无需 vConsole）
        headerLog.push('行#' + j + ' 汇总收集→[' + (summaries.length ? summaries.join(' ') : '无') + '] ' +
          dbgCands.map(c => c.text + (c.nearSummary ? '·邻小计' : '') + (c.rightOfLastSize ? '·右缘' : '') + (c.inProjection ? '' : '·投影外')).join(' '));
      }
      return { nts, summaries };
    };

    if (colorMode) {
      // ===== 多颜色竖表：每个颜色行对完整列集配一套 =====
      let lastColor = '';
      const colorTaken = {};      // color -> Set(已配表头下标)
      const colorMatched = {};   // color -> [{name,qty}]（仅日志用）
      for (let j = i + 1; j < lines.length && j <= i + scanDepth; j++) {
        if (consumed.has(j)) continue;
        if (lines[j].top - header.bottom > maxGap) break;
        // 下方又是一个尺码表头（双层表头）→ 跳过该行取数
        if (classifySizeHeader(lines[j]).length) continue;
        // 纵向汇总行（"合计 78"：汇总词左侧没有任何数字）整行跳过；
        // 数据行尾部的横向小计列（左侧有成列数字）不跳行——汇总数字由
        // nearSummaryToken/matchByX 列边界排除，正常列照常配
        const sumToks = lines[j].tokens.filter(t => SUMMARY_WORDS.includes(t.text));
        if (sumToks.length && !lines[j].tokens.some(t => parseQtyToken(t.text) >= 0 && t.x < sumToks[0].x)) continue;
        const rc = explicitColorOf(lines[j]) || lastColor;
        const ntsRes = collectNts(j);
        const nts = ntsRes.nts;
        ntsRes.summaries.forEach(v => (summarySeeds[rc] = summarySeeds[rc] || []).push(v));
        if (!nts.length) { if (explicitColorOf(lines[j])) lastColor = rc; continue; }
        nts.forEach(n => buckets.get(rc).poolSeeds.push(n));
        // 歧义防护：纯数字尺码表头 + 候选数字也全落在尺码区间 → 分不清尺码还是数量
        if (allNumericHeader && nts.every(n => n.qty >= 100 && n.qty <= 250)) continue;
        const { pairs } = pairRows(headerTokens, lines[j], nts);
        if (!pairs.length) { if (explicitColorOf(lines[j])) lastColor = rc; continue; }
        pairs.forEach(p => {
          if (nts[p.ni].qty > 0) {
            buckets.get(rc).tableEntries.push({ name: headerTokens[p.hi].name, qty: nts[p.ni].qty });
            (colorMatched[rc] = colorMatched[rc] || []).push({ name: headerTokens[p.hi].name, qty: nts[p.ni].qty });
          }
          excludedTokens.add(nts[p.ni].key);
          (colorTaken[rc] = colorTaken[rc] || new Set()).add(p.hi);
        });
        usedLines.add(j);
        if (explicitColorOf(lines[j])) lastColor = rc;
      }
      const pairedColors = Object.keys(colorTaken);
      if (pairedColors.length) {
        // 某颜色没配上的列 → 该颜色的待配对（该色数量行缺这一格时用户可手动补）
        headerTokens.forEach((h, hi) => {
          pairedColors.filter(c => !colorTaken[c].has(hi)).forEach(c => buckets.get(c).pending.add(h.name));
        });
        header.blocks.forEach(b => taggedIds.push(b.id));
        usedLines.forEach(j => { consumed.add(j); lines[j].blocks.forEach(b => taggedIds.push(b.id)); });
        headerLog.push('#' + i + ' 列[' + headerTokens.map(h => h.name).join(' ') + '] 多颜色模式→' +
          pairedColors.map(c => (c || '未分色') + '[' + colorMatched[c].map(m => m.name + '=' + m.qty).join(' ') + ']').join(' '));
      } else if (headerTokens.some(h => !/^\d+$/.test(h.name))) {
        // 一个颜色都没配上：含字母码的表头绝不丢弃，进未分色待配对（纯数字表头保守不进）
        headerTokens.forEach(h => buckets.get('').pending.add(h.name));
        headerLog.push('#' + i + ' 列[' + headerTokens.map(h => h.name).join(' ') + '] 多颜色模式未配上→表头进待配对');
      }
      continue;
    }

    // ===== 无颜色行：原逻辑（每列只取最靠上的数字，open 收缩） =====
    let open = headerTokens;          // 还没配上数量的表头
    const taken = new Set();          // 已配上的表头下标（相对 headerTokens）
    const matched = [];               // { name, qty, color }
    const leftovers = [];             // { key, qty, color } 候选中未配上的 → 数字池
    for (let j = i + 1; j < lines.length && j <= i + scanDepth && open.length > 0; j++) {
      if (consumed.has(j)) continue;
      if (lines[j].top - header.bottom > maxGap) break;
      // 下方又是一个尺码表头（双层表头）→ 跳过该行取数
      if (classifySizeHeader(lines[j]).length) continue;
      const ntsRes = collectNts(j);
      const nts = ntsRes.nts;
      const rowColor = lineColors[j] || '';
      ntsRes.summaries.forEach(v => (summarySeeds[rowColor] = summarySeeds[rowColor] || []).push(v));
      if (!nts.length) continue;
      nts.forEach(n => leftovers.push({ key: n.key, qty: n.qty, color: lineColors[j] || '' }));
      // 歧义防护：纯数字尺码表头 + 候选数字也全落在尺码区间 → 分不清尺码还是数量
      if (allNumericHeader && nts.every(n => n.qty >= 100 && n.qty <= 250)) continue;
      const { pairs, usedH } = pairRows(open, lines[j], nts);
      if (!pairs.length) continue;
      pairs.forEach(p => {
        if (nts[p.ni].qty > 0) matched.push({ name: open[p.hi].name, qty: nts[p.ni].qty, color: lineColors[j] || '' });
        excludedTokens.add(nts[p.ni].key);
        taken.add(headerTokens.indexOf(open[p.hi]));
      });
      usedLines.add(j);
      open = open.filter((_, idx) => !usedH.has(idx));
    }

    headerLog.push('#' + i + ' 列[' + headerTokens.map(h => h.name).join(' ') + '] ' +
      (matched.length ? '→ ' + matched.map(m => m.name + '=' + m.qty).join(' ')
        : '未配(下方' + maxGap.toFixed(0) + '%内无投影数字)'));
    if (matched.length) {
      const matchedColors = Array.from(new Set(matched.map(m => m.color)));
      matched.forEach(m => buckets.get(m.color).tableEntries.push({ name: m.name, qty: m.qty }));
      headerTokens.forEach((h, hi) => { if (!taken.has(hi)) matchedColors.forEach(c => buckets.get(c).pending.add(h.name)); });
      leftovers.forEach(l => buckets.get(l.color).poolSeeds.push(l));
      header.blocks.forEach(b => taggedIds.push(b.id));
      usedLines.forEach(j => {
        consumed.add(j);
        lines[j].blocks.forEach(b => taggedIds.push(b.id));
      });
    } else if (headerTokens.some(h => !/^\d+$/.test(h.name))) {
      // 没配上数量：含字母码的表头绝不丢弃，整体进兜底标签；
      // 纯数字行配不上时无法与数量行区分，保守不进标签（避免把数量误当代码）
      headerTokens.forEach(h => buckets.get('').pending.add(h.name));
    }
  }

  // 2.5) 纵排配对：整行是 (尺码,数量) 交替对（"S 50 M 76"，每行一格尺码一格数量）。
  //      尺寸规格表行同样跳过（规格表也可能恰好凑成偶数对的形态）
  lines.forEach((l, idx) => {
    if (consumed.has(idx)) return;
    if (lineHasWord(l, SPEC_TABLE_WORDS)) return;
    const r = parseLinePairs(l);
    if (!r) return;
    const bkt = buckets.get(lineColors[idx] || '');
    bkt.linePairEntries.push.apply(bkt.linePairEntries, r.entries);
    r.usedKeys.forEach(k => excludedTokens.add(k));
    l.blocks.forEach(b => taggedIds.push(b.id));
    headerLog.push((lineColors[idx] ? '[' + lineColors[idx] + '] ' : '') + '行#' + idx + ' 纵排交替→' +
      r.entries.map(e => e.name + '=' + e.qty).join(' '));
  });

  // 2.6) 行内混排配对：OCR/行聚类把表头行和数据行并成同一行（尺码与数字交错）时，
  //      行内按 X 就近把数字归给尺码。多行竞争按颜色分组进行：组内优先保留含订单关键词
  //      （订单/主布色/总数等）的行，其次取最靠上的行；非胜出行的数字全部转入该色数字池
  const mixedCandidates = [];
  lines.forEach((l, idx) => {
    if (consumed.has(idx)) return;
    if (classifySizeHeader(l).length) return;
    const mixed = pairInlineMixed(l, interferenceBlockIds);
    if (!mixed) return;
    l.blocks.forEach(b => taggedIds.push(b.id));
    mixedCandidates.push({ idx, y: l.top, color: lineColors[idx] || '', hasOrder: lineHasWord(l, ORDER_ROW_WORDS), mixed });
  });
  const mixedByColor = {};
  mixedCandidates.forEach(c => { (mixedByColor[c.color] = mixedByColor[c.color] || []).push(c); });
  Object.keys(mixedByColor).forEach(color => {
    const arr = mixedByColor[color];
    const winner = arr.slice().sort((a, b) => (b.hasOrder - a.hasOrder) || (a.y - b.y))[0];
    const m = winner.mixed;
    const bkt = buckets.get(color);
    bkt.inlineMixedEntries.push.apply(bkt.inlineMixedEntries, m.entries);
    m.consumedKeys.forEach(k => excludedTokens.add(k));
    m.leftoverNumbers.forEach(n => bkt.poolSeeds.push(n));
    (m.edgePending || []).forEach(n => bkt.pending.add(n));
    headerLog.push((color ? '[' + color + '] ' : '') + '行#' + winner.idx + ' 行内混排→' + m.entries.map(e => e.name + '=' + e.qty).join(' ') +
      (m.inferred && m.inferred.length ? '（推断:' + m.inferred.join('/') + '）' : '') +
      (m.edgePending && m.edgePending.length ? '（右缘缺列→待配对:' + m.edgePending.join('/') + '）' : ''));
    arr.forEach(c => {
      if (c === winner) return;
      // 竞争失败行（如尺寸规格表行）：配对结果丢弃，数字全部转数字池
      (c.mixed.allNumbers || []).forEach(n => bkt.poolSeeds.push(n));
      headerLog.push((color ? '[' + color + '] ' : '') + '行#' + c.idx + ' 混排结果已忽略(竞争失败)：' + c.mixed.entries.map(e => e.name + '=' + e.qty).join(' '));
    });
  });

  // 3) 散落在任意文字块中的字母尺码 token（含手写新增的 2XL/3XL）也进兜底标签
  blocks.forEach(b => {
    expandTokens(tokenizeLine(b.text)).forEach(t => {
      const a = normalizeSizeToken(t);
      if (a) bucketOf(b.id).pending.add(a);
    });
  });

  // 优先级（后者覆盖前者）：表头列配对 < 行内混排 < 纵排交替 < 行内显式"S:100"；每个颜色独立合并
  const groups = buckets.list().map(bkt => {
    const finalEntries = mergeSizeEntries([], bkt.tableEntries.concat(bkt.inlineMixedEntries, bkt.linePairEntries, bkt.inlineEntries));
    return { name: bkt.name, entries: finalEntries, pendingSizes: mergePendingSizes(Array.from(bkt.pending), [], finalEntries) };
  });

  // 4) 数字池（按颜色分组）：尺码锚点附近、且水平落在锚点行投影范围内的纯数字块。
  //    锚点 = 含字母码的行或尺码表头行（孤立数字不作为锚点，否则 100-250 的数量
  //    会给自己"发锚"绕过位置过滤）。垂直 ±14% + 水平投影双重过滤，
  //    挡掉尺寸表/日期区/两侧远处的干扰数字；格式过滤挡掉小数/百分比/日期/金额/比例；
  //    自身就是数字尺码表头的块（"110 115 120"）不进池；保留重复值（两个"50"各占一格）
  const sizeValueSet = new Set();
  groups.forEach(g => {
    g.pendingSizes.forEach(n => { if (/^\d+$/.test(n)) sizeValueSet.add(n); });
    g.entries.forEach(e => { if (/^\d+$/.test(e.name)) sizeValueSet.add(e.name); });
  });
  const anchorSpans = lines
    .filter(l => l.tokens.some(t => normalizeSizeToken(t.text)) || classifySizeHeader(l).length)
    .map(l => ({ cy: l.top + l.height / 2, left: l.left, right: l.right }));
  const pools = {};       // color -> number[]
  const poolKeySets = {}; // color -> Set(token key)
  const addPool = (color, key, qty) => {
    const set = poolKeySets[color] = poolKeySets[color] || new Set();
    if (!key || set.has(key) || qty <= 0 || excludedTokens.has(key)) return;
    if (sizeValueSet.has(String(qty))) return;
    set.add(key);
    (pools[color] = pools[color] || []).push(qty);
  };
  buckets.list().forEach(bkt => bkt.poolSeeds.forEach(s => addPool(bkt.name, s.key, s.qty)));
  blocks.forEach(b => {
    if (interferenceBlockIds.has(b.id)) return;
    const toks = expandTokens(tokenizeLine(b.text));
    if (!toks.length || !toks.every(t => parseQtyToken(t) >= 0)) return;
    // 整块都是数字尺码（"110 115 120"）→ 这是表头不是数量
    if (toks.length >= 2 && toks.every(t => sizeTokenName(t))) return;
    const cy = b.top + b.height / 2;
    const cx = b.left + b.width / 2;
    if (!anchorSpans.some(a => Math.abs(a.cy - cy) <= 14 && cx >= a.left - 4 && cx <= a.right + 4)) return;
    toks.forEach((t, ti) => addPool(blockColor[b.id] || '', b.id + '#' + ti, parseQtyToken(t)));
  });
  groups.forEach(g => { g.looseNumbers = (pools[g.name] || []).slice(0, 30); });

  // 5) 漏码推导（仅表头通道，有明确汇总值时）：某颜色组恰好一个尺码没配上数字、已配 ≥2 个、
  //    且该组汇总候选唯一 → missing = 汇总 - Σ已配，为正整数时自动补配并标注 inferred。
  //    多个待配尺码无法唯一确定、汇总漏识/歧义、结果非正整数都不推导（保持待配对，人工兜底），
  //    未被推导消耗的汇总数字回落数字池供人工关联
  // 4.5) 汇总候选兜底收集（通道无关）：真实单据常走混排/纵排通道（表头判定失败），
  //      通道内的收集覆盖不到（HC25 根因：collectNts 未执行、summarySeeds 空、推导不触发）。
  //      按块几何统一兜底：数字正上方紧贴"小计/合计"列头（垂直式）、或同聚类行内左侧
  //      紧邻汇总词（水平式，"合计 78"行）→ 该数字是汇总值，按行色归组；
  //      重复值由推导阶段去重（多个 78 = 同一汇总值的多次识别，不算歧义）
  const sumLabelBlocks = blocks.filter(b => SUMMARY_WORDS.includes(String(b.text).trim()));
  {
    // 各判定自依赖：垂直/水平需要标签块，右缘列界不需要（标签全漏识时仍可收集）
    const lineIndexOf = {};
    lines.forEach((l, li) => l.blocks.forEach(b => { lineIndexOf[b.id] = li; }));
    blocks.forEach(b => {
      if (parseQtyToken(b.text) < 0 || interferenceBlockIds.has(b.id)) return;
      const toks = expandTokens(tokenizeLine(b.text));
      if (toks.length !== 1 || parseQtyToken(toks[0]) < 0) return;
      if (excludedTokens.has(b.id + '#0')) return; // 已被配对消费的数量不是汇总
      const cx = b.left + b.width / 2, cy = b.top + b.height / 2;
      const li = lineIndexOf[b.id];
      const line = li !== undefined ? lines[li] : null;
      const vertical = sumLabelBlocks.some(s => {
        const scx = s.left + s.width / 2, scy = s.top + s.height / 2;
        return Math.abs(scx - cx) <= 2.5 && cy > scy && cy - scy <= 4.5;   // 标签在正上方紧邻
      });
      const horizontal = line && line.tokens.some(t =>
        SUMMARY_WORDS.includes(t.text) && t.x < cx && cx - t.x <= 8);       // 同行左侧紧邻
      // 无标签佐证时的补充路径：数字落在同行最右尺码列界右侧（"小计"文字和合计行都
      // 漏识、但数字在的场景）。误收由推导端的唯一性+差值校验兜底（差值非正即放弃，
      // 不会错配；漂出列界的正常数量被收集后差值为负，仍不推导并回落池）
      const lineAlphas = line ? line.tokens.filter(t => normalizeSizeToken(t.text)) : [];
      let rightOfLastSize = false;
      if (lineAlphas.length) {
        const axs = lineAlphas.map(t => t.x);
        const st = axs.length > 1 ? (Math.max.apply(null, axs) - Math.min.apply(null, axs)) / (axs.length - 1) : 8;
        rightOfLastSize = cx > Math.max.apply(null, axs) + st * 0.6;
      }
      if (!vertical && !horizontal && !rightOfLastSize) return;
      const color = li !== undefined ? (lineColors[li] || '') : '';
      (summarySeeds[color] = summarySeeds[color] || []).push(parseQtyToken(toks[0]));
      const note = '兜底命中 "' + b.text + '"@(' + cx.toFixed(1) + ',' + b.top.toFixed(1) + ') ' +
        (vertical ? '垂直标签' : horizontal ? '水平标签' : '右缘列界') + ' → ' + (color || '未分色');
      headerLog.push(note);
    });
  }
  const seedKeys = Object.keys(summarySeeds);
  if (seedKeys.length) headerLog.push('汇总候选分布 ' + seedKeys.map(k => (k || '未分色') + ':' + JSON.stringify(summarySeeds[k])).join(' '));
  const inferredLog = [];
  groups.forEach(g => {
    const raw = summarySeeds[g.name] || [];
    // 同值候选 = 同一汇总值的多次识别（袖子面小计 78 + 合计行 78），去重后判唯一性
    const cands = Array.from(new Set(raw));
    // 真实待配码 = 在原始块文本中实际出现的待配码，排除混排右缘/缺列推断出的虚拟码
    // （如 2XL 右侧的小计数字被误推断为"3XL 缺列"）——推导只补给真实存在但没配上数的码
    const realPending = g.pendingSizes.filter(n =>
      blocks.some(b => expandTokens(tokenizeLine(b.text)).some(t => manualSizeTokenName(t) === n)));
    const label = g.name || '未分色';
    if (!raw.length) {
      // 汇总值漏识（或未被收集到）：有望推导的组明确记录原因，不留静默
      if (realPending.length >= 1 && g.entries.length >= 2) {
        inferredLog.push(label + ' 漏码推导未触发：汇总候选为 0（汇总值漏识或未收集到）〔已配' +
          g.entries.length + '码 待配[' + g.pendingSizes.join(',') + ']〕');
      }
      return;
    }
    const sum = g.entries.reduce((s, e) => s + (Number(e.qty) || 0), 0);
    const missing = cands[0] - sum;
    if (cands.length === 1 && g.entries.length >= 2 && realPending.length === 1 &&
        Number.isInteger(missing) && missing > 0) {
      const name = realPending[0];
      g.entries = mergeSizeEntries(g.entries, [{ name, qty: missing, inferred: true }]);
      g.pendingSizes = []; // 真实码已补值，虚拟推断码的数字被证明是汇总，一并清掉
      // 汇总值已被推导消耗，池中该值全部移除（池里可能有 [78,78] 两个重复块）
      g.looseNumbers = (g.looseNumbers || []).filter(v => v !== cands[0]);
      inferredLog.push(label + ' 漏码推导→ ' + name + '=' + missing + '＊(' + cands[0] + '−' + sum + ')');
      return;
    }
    // 推导不触发的原因写进配对日志（真机截图即可判断卡在哪一条）
    let why;
    if (cands.length > 1) why = '汇总候选有' + cands.length + '个(' + cands.join('/') + ')，无法唯一确定';
    else if (g.entries.length < 2) why = '已配尺码仅' + g.entries.length + '个（不足2）';
    else if (realPending.length === 0) why = '没有真实待配尺码（待配均为推断码）';
    else if (realPending.length > 1) why = '待配尺码有' + realPending.length + '个(' + realPending.join('/') + ')，无法唯一确定';
    else why = '差值 ' + cands[0] + '−' + sum + '=' + missing + ' 不是正数';
    inferredLog.push(label + ' 漏码推导未触发：' + why + '〔汇总[' + cands.join(',') + '] 已配' + g.entries.length + '码合计' + sum + ' 待配[' + g.pendingSizes.join(',') + ']〕');
    // 推导不成立（多码漏识/汇总歧义/结果非正）：汇总数字回落数字池，人工仍可关联
    cands.forEach(v => { if (g.looseNumbers.length < 30 && !g.looseNumbers.includes(v)) g.looseNumbers.push(v); });
  });
  if (inferredLog.length) headerLog.push.apply(headerLog, inferredLog);

  // 顶层字段 = 未分色组内容（单色订单全部落 '' 桶，与旧版返回完全一致）
  const def = groups.find(g => !g.name) || { entries: [], pendingSizes: [], looseNumbers: [] };
  return {
    entries: def.entries,
    taggedIds,
    pendingSizes: def.pendingSizes,
    looseNumbers: def.looseNumbers,
    groups,
    lineColors,
    debug: headerLog
  };
}

// 页面"配对日志"文本：构建标记、原始块坐标、行聚类、表头判定、最终结果，手机上直接可见
function buildDebugText(blocks, detected) {
  const lines = buildLines(blocks);
  const parts = [];
  parts.push('块数 ' + blocks.length + ' / 聚类成 ' + lines.length + ' 行');
  parts.push('--- 原始块 文本@(x,y) 宽x高 ---');
  blocks.slice(0, 60).forEach(b => {
    parts.push(b.text + ' @(' + b.left.toFixed(1) + ',' + b.top.toFixed(1) + ') ' + b.width.toFixed(1) + 'x' + b.height.toFixed(1));
  });
  parts.push('--- 行聚类 ---');
  lines.forEach((l, i) => {
    const c = detected.lineColors && detected.lineColors[i];
    parts.push('#' + i + (c ? '[' + c + ']' : '') + ' y' + l.top.toFixed(1) + ' [' + l.tokens.map(t => t.text).join(' ') + ']');
  });
  if (detected.debug && detected.debug.length) {
    parts.push('--- 表头判定 ---');
    detected.debug.forEach(s => parts.push(s));
  } else {
    parts.push('未识别到尺码表头行');
  }
  const groups = detected.groups && detected.groups.length ? detected.groups : [{ name: '', entries: detected.entries, pendingSizes: detected.pendingSizes, looseNumbers: detected.looseNumbers }];
  parts.push('--- 结果' + (groups.length > 1 ? '（按颜色分组）' : '') + ' ---');
  groups.forEach(g => {
    parts.push((g.name || '未分色') + ' 明细 ' + JSON.stringify(g.entries));
    parts.push((g.name || '未分色') + ' 待配 ' + JSON.stringify(g.pendingSizes));
    parts.push((g.name || '未分色') + ' 数字池 ' + JSON.stringify(g.looseNumbers));
  });
  return parts.join('\n').slice(0, 4500);
}
