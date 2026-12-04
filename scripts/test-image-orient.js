// 方向矫正模块单测：node 直跑（无需小程序环境）
//   node scripts/test-image-orient.js
// 覆盖：
//   1) exifTransform 8 种 EXIF 方向：仿射矩阵把源矩形四角双射进目标矩形 + 语义抽查
//   2) parseJpegHeader：JPEG 段结构 / EXIF 大小端 / 无 EXIF / 渐进式 SOF2 / XMP 前置 / 非 JPEG / 截断容错
//   3) 方向值 ↔ 微信 orientation 字符串 映射自洽
const assert = require('assert');
const ip = require('../utils/image-process.js');

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ok ' + name); }
  else { failed++; console.log('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}
function applyM(m, x, y) { return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]; }

// ============ T1 exifTransform：8 种方向全部自洽 ============
console.log('T1 exifTransform 全 8 方向');
for (let o = 1; o <= 8; o++) {
  const w = 40, h = 30;
  const t = ip.exifTransform(o, w, h);
  const corners = [[0, 0], [w, 0], [w, h], [0, h]];
  const mapped = corners.map(p => applyM(t.m, p[0], p[1]));
  const inside = mapped.every(p => p[0] >= 0 && p[0] <= t.tw && p[1] >= 0 && p[1] <= t.th);
  const bijection = new Set(mapped.map(p => p.join(','))).size === 4;
  const swap = o >= 5;
  check('方向' + o + ' 四角双射入目标矩形', inside && bijection, JSON.stringify({ t, mapped }));
  check('方向' + o + ' 目标尺寸' + (swap ? '宽高互换' : '不变'), t.tw === (swap ? h : w) && t.th === (swap ? w : h), JSON.stringify(t));
}
console.log('T1b exifTransform 语义抽查');
{
  check('up(1) 不动', JSON.stringify(applyM(ip.exifTransform(1, 40, 30).m, 0, 0)) === '[0,0]');
  check('up-mirrored(2) 左上→右上', JSON.stringify(applyM(ip.exifTransform(2, 40, 30).m, 0, 0)) === '[40,0]');
  check('down(3) 左上→右下', JSON.stringify(applyM(ip.exifTransform(3, 40, 30).m, 0, 0)) === '[40,30]');
  check('down-mirrored(4) 左上→左下', JSON.stringify(applyM(ip.exifTransform(4, 40, 30).m, 0, 0)) === '[0,30]');
  check('right(6,顺时针90°) 左上→右上', JSON.stringify(applyM(ip.exifTransform(6, 40, 30).m, 0, 0)) === '[30,0]');
  check('right(6) 右上→右下', JSON.stringify(applyM(ip.exifTransform(6, 40, 30).m, 40, 0)) === '[30,40]');
  check('left(8,逆时针90°) 左上→左下', JSON.stringify(applyM(ip.exifTransform(8, 40, 30).m, 0, 0)) === '[0,40]');
  check('left(8) 右上→左上', JSON.stringify(applyM(ip.exifTransform(8, 40, 30).m, 40, 0)) === '[0,0]');
}

// ============ T2 方向值 ↔ 微信字符串 映射自洽 ============
console.log('T2 方向映射自洽');
{
  let ok = true;
  for (let o = 1; o <= 8; o++) {
    const name = ip.ORIENTATION_NAMES[o];
    if (ip.ORIENTATION_IDS[name] !== o) ok = false;
  }
  check('1~8 全部可互逆映射', ok);
}

// ============ T3 parseJpegHeader：合成 JPEG 字节流 ============
function push16(arr, v, le) { if (le) { arr.push(v & 0xFF, (v >> 8) & 0xFF); } else { arr.push((v >> 8) & 0xFF, v & 0xFF); } }
function push32(arr, v, le) {
  if (le) { arr.push(v & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF, (v >> 24) & 0xFF); }
  else { arr.push((v >> 24) & 0xFF, (v >> 16) & 0xFF, (v >> 8) & 0xFF, v & 0xFF); }
}
function seg(marker, payload) {
  const len = payload.length + 2;
  return [0xFF, marker, (len >> 8) & 0xFF, len & 0xFF].concat(payload);
}
function exifApp1(orientation, le) {
  const tiff = [];
  tiff.push(le ? 0x49 : 0x4D, le ? 0x49 : 0x4D);
  push16(tiff, 42, le);
  push32(tiff, 8, le);
  push16(tiff, 1, le);            // IFD 条目数
  push16(tiff, 0x0112, le);       // Orientation tag
  push16(tiff, 3, le);            // SHORT
  push32(tiff, 1, le);            // count
  push16(tiff, orientation, le);  // value
  push16(tiff, 0, le);            // value 填充
  push32(tiff, 0, le);            // next IFD
  return seg(0xE1, [0x45, 0x78, 0x69, 0x66, 0x00, 0x00].concat(tiff)); // "Exif\0\0"
}
function sof(marker, width, height) {
  return seg(marker, [8, (height >> 8) & 0xFF, height & 0xFF, (width >> 8) & 0xFF, width & 0xFF, 3]);
}
function buildJpeg(opts) {
  const o = opts || {};
  const bytes = [0xFF, 0xD8];
  if (o.xmpFirst) bytes.push.apply(bytes, seg(0xE1, [0x68, 0x74, 0x74, 0x70, 0x00, 0x01, 0x02, 0x03]));
  if (o.withExif !== false) bytes.push.apply(bytes, exifApp1(o.orientation || 1, o.bigEndian !== true));
  bytes.push.apply(bytes, sof(o.sofMarker || 0xC0, o.width || 4032, o.height || 3024));
  bytes.push(0xFF, 0xDA, 0x00, 0x02); // SOS（解析器应在此停止）
  bytes.push(0x12, 0x34, 0xFF, 0x00, 0x56); // 熵编码数据（含填充字节）
  bytes.push(0xFF, 0xD9);
  return new Uint8Array(bytes);
}

console.log('T3 JPEG/EXIF 解析');
{
  const r = ip.parseJpegHeader(buildJpeg({ orientation: 6 }));
  check('小端 EXIF orientation=6', r && r.orientation === 6, JSON.stringify(r));
  check('SOF 尺寸 4032x3024', r && r.width === 4032 && r.height === 3024, JSON.stringify(r));
}
{
  const r = ip.parseJpegHeader(buildJpeg({ orientation: 8, bigEndian: true }));
  check('大端 EXIF orientation=8', r && r.orientation === 8, JSON.stringify(r));
}
{
  const r = ip.parseJpegHeader(buildJpeg({ withExif: false }));
  check('无 EXIF → orientation=0 且尺寸可解析', r && r.orientation === 0 && r.width === 4032, JSON.stringify(r));
}
{
  const r = ip.parseJpegHeader(buildJpeg({ sofMarker: 0xC2, orientation: 3 }));
  check('渐进式 SOF2 尺寸可解析 + orientation=3', r && r.orientation === 3 && r.width === 4032 && r.height === 3024, JSON.stringify(r));
}
{
  const r = ip.parseJpegHeader(buildJpeg({ xmpFirst: true, orientation: 6 }));
  check('XMP APP1 前置时仍找到 EXIF', r && r.orientation === 6, JSON.stringify(r));
}
{
  const r = ip.parseJpegHeader(buildJpeg({ orientation: 6, width: 100, height: 100 }));
  check('正方形照片尺寸解析正常', r && r.width === 100 && r.height === 100 && r.orientation === 6, JSON.stringify(r));
}
{
  check('非 JPEG（PNG 头）返回 null', ip.parseJpegHeader(new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])) === null);
  check('空入参返回 null', ip.parseJpegHeader(null) === null);
}
{
  // 截断/垃圾字节不抛错
  const full = buildJpeg({ orientation: 6 });
  const truncated = full.slice(0, 12);
  let r1 = null, r2 = null;
  try { r1 = ip.parseJpegHeader(truncated); } catch (e) { r1 = 'threw'; }
  try { r2 = ip.parseJpegHeader(new Uint8Array([0xFF, 0xD8, 0x01, 0x02, 0x03])); } catch (e) { r2 = 'threw'; }
  check('截断不抛错', r1 !== 'threw' && r2 !== 'threw', JSON.stringify([r1, r2]));
}

// ============ T4 withTimeout ============
console.log('T4 withTimeout');
{
  const t0 = Date.now();
  return new Promise(resolve => {
    ip.withTimeout(new Promise(() => {}), 60, '测试').then(() => {
      check('超时触发拒绝', false, '不应 resolve');
      resolve();
    }).catch(e => {
      check('超时触发拒绝', /超时/.test(e.message), e.message);
      check('超时按时触发(~60ms)', Date.now() - t0 >= 55, String(Date.now() - t0));
      resolve();
    });
  }).then(() => finish());
}
function finish() {
  console.log('');
  console.log('结果: ' + passed + ' 通过, ' + failed + ' 失败');
  process.exit(failed ? 1 : 0);
}
