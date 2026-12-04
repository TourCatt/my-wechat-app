// OCR 尺码配对单测：node vm 装载 pages/ocr-extract/ocr-extract.js（stub Page/wx），
// 直接驱动 detectSizes / dedupSplitNumberBlocks / 颜色识别等内部函数。
// 运行：node scripts/test-ocr-detect.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'pages', 'ocr-extract', 'ocr-extract.js'), 'utf8');
// 页面顶部 require 校验模块：vm 沙箱需要提供 require（仅放行 utils/ 下的纯模块）
const validateModule = require('../utils/validate.js');
const imageProcessModule = require('../utils/image-process.js');
const ocrAiModule = require('../utils/ocr-ai.js');
const sandbox = {
  Page: obj => { sandbox.__page = obj; },
  wx: {},
  require: m => {
    if (m.indexOf('validate') >= 0) return validateModule;
    if (m.indexOf('image-process') >= 0) return imageProcessModule;
    if (m.indexOf('ocr-ai') >= 0) return ocrAiModule;
    throw new Error('test sandbox: 未预期的 require ' + m);
  },
  console: { log: () => {}, warn: (...a) => console.warn(...a), error: (...a) => console.error(...a) }
};
vm.createContext(sandbox);
vm.runInContext(src + '\n;__exports = { detectSizes, dedupSplitNumberBlocks, parseLineSizes, sizeTokenName, manualSizeTokenName, detectColorToken, assignLineColors, buildLines };', sandbox);
const api = sandbox.__exports;

// 构造归一化 OCR 块（坐标为 0-100 百分比，与 normalizeBlocks 输出一致）
let seq = 0;
function blk(text, left, top, width, height) {
  return { id: 'block-' + (seq++), text, rawW: width, rawH: height, left, top, width, height, tag: 'ignore', tagLabel: '' };
}

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ok ' + name); }
  else { failed++; console.log('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}
function groupOf(detected, name) {
  return (detected.groups || []).find(g => (g.name || '') === (name || ''));
}
function names(arr) { return (arr || []).map(e => e.name + '=' + e.qty); }

// ============ T1 表头列配对（基本回归） ============
console.log('T1 表头列配对');
{
  const blocks = [
    blk('尺码', 5, 10, 4, 2), blk('S', 20, 10, 4, 2), blk('M', 30, 10, 4, 2), blk('L', 40, 10, 4, 2), blk('XL', 50, 10, 4, 2),
    blk('订单', 5, 14, 4, 2), blk('50', 20, 14, 4, 2), blk('30', 30, 14, 4, 2), blk('20', 40, 14, 4, 2), blk('10', 50, 14, 4, 2)
  ];
  const d = api.detectSizes(blocks);
  const g = groupOf(d, '') || { entries: [] };
  check('S=50 M=30 L=20 XL=10', names(g.entries).join(',') === 'S=50,M=30,L=20,XL=10', names(g.entries).join(','));
  check('单色订单只有未分色组', (d.groups || []).length === 1 && !d.groups[0].name, JSON.stringify((d.groups || []).map(x => x.name)));
}

// ============ T2 纵排交替（回归） ============
console.log('T2 纵排交替对');
{
  const blocks = [blk('S', 10, 20, 4, 2), blk('50', 16, 20, 4, 2), blk('M', 24, 20, 4, 2), blk('76', 30, 20, 4, 2)];
  const d = api.detectSizes(blocks);
  const g = groupOf(d, '') || { entries: [] };
  check('S=50 M=76', names(g.entries).join(',') === 'S=50,M=76', names(g.entries).join(','));
  check('配对日志标注纵排通道', (d.debug || []).some(s => s.includes('纵排交替→S=50 M=76')), JSON.stringify(d.debug));
}

// ============ T3 行内混排多行竞争（订单关键词优先） ============
console.log('T3 混排竞争');
{
  const blocks = [
    blk('订单', 4, 20, 4, 2), blk('S', 14, 20, 4, 2), blk('50', 20, 20, 4, 2), blk('M', 28, 20, 4, 2), blk('60', 34, 20, 4, 2), blk('L', 42, 20, 4, 2),
    blk('S', 14, 30, 4, 2), blk('70', 20, 30, 4, 2), blk('M', 28, 30, 4, 2), blk('80', 34, 30, 4, 2), blk('L', 42, 30, 4, 2)
  ];
  const d = api.detectSizes(blocks);
  const g = groupOf(d, '') || { entries: [], pendingSizes: [], looseNumbers: [] };
  check('关键词行胜出 S=50 M=60', names(g.entries).join(',') === 'S=50,M=60', names(g.entries).join(','));
  check('败者行数字 70/80 进数字池', g.looseNumbers.includes(70) && g.looseNumbers.includes(80), JSON.stringify(g.looseNumbers));
  check('未配数量 L 进待配对', g.pendingSizes.includes('L'), JSON.stringify(g.pendingSizes));
}

// ============ T4 均码表头（回归） ============
console.log('T4 均码');
{
  const blocks = [
    blk('均码', 10, 10, 5, 2), blk('S', 20, 10, 4, 2), blk('M', 30, 10, 4, 2),
    blk('50', 10, 14, 4, 2), blk('30', 20, 14, 4, 2)
  ];
  const d = api.detectSizes(blocks);
  const g = groupOf(d, '') || { entries: [] };
  check('均码=50 S=30', names(g.entries).sort().join(',') === 'S=30,均码=50'.split(',').sort().join(','), names(g.entries).join(','));
}

// ============ T5 纯数字栅格表头（回归） ============
console.log('T5 数字尺码栅格表头');
{
  const blocks = [
    blk('110', 10, 10, 4, 2), blk('115', 16, 10, 4, 2), blk('120', 22, 10, 4, 2), blk('125', 28, 10, 4, 2),
    blk('20', 10, 14, 4, 2), blk('25', 16, 14, 4, 2), blk('30', 22, 14, 4, 2), blk('35', 28, 14, 4, 2)
  ];
  const d = api.detectSizes(blocks);
  const g = groupOf(d, '') || { entries: [] };
  check('110=20 115=25 120=30 125=35', names(g.entries).join(',') === '110=20,115=25,120=30,125=35', names(g.entries).join(','));
}

// ============ T6 规格表行跳过（回归） ============
console.log('T6 规格行跳过');
{
  const blocks = [
    blk('胸围', 4, 30, 4, 2), blk('S', 20, 30, 4, 2), blk('48', 26, 30, 4, 2), blk('M', 34, 30, 4, 2), blk('50', 40, 30, 4, 2)
  ];
  const d = api.detectSizes(blocks);
  const all = (d.groups || []).reduce((s, g) => s.concat(g.entries.map(e => e.name + '=' + e.qty)), []);
  check('胸围行不产出 S=48/M=50', !all.includes('S=48') && !all.includes('M=50'), all.join(','));
}

// ============ T7 Bug1 重影去重：5 并入 50 ============
console.log('T7 Bug1 同位重影 5/50');
{
  const blocks = [
    blk('S', 20, 10, 4, 2), blk('M', 30, 10, 4, 2), blk('L', 40, 10, 4, 2), blk('XL', 50, 10, 4, 2),
    blk('50', 20, 14, 4, 2), blk('5', 20.4, 13.8, 2, 1), blk('30', 30, 14, 4, 2), blk('20', 40, 14, 4, 2), blk('10', 50, 14, 4, 2)
  ];
  const dd = api.dedupSplitNumberBlocks(blocks);
  check('重影块 5 被删除', !dd.blocks.some(b => b.text === '5') && dd.blocks.some(b => b.text === '50'), dd.blocks.map(b => b.text).join(','));
  check('删除原因记录', dd.notes.length === 1, JSON.stringify(dd.notes));
  const d = api.detectSizes(dd.blocks);
  const g = groupOf(d, '') || { entries: [], looseNumbers: [] };
  check('配对用 50 不用 5', names(g.entries).join(',') === 'S=50,M=30,L=20,XL=10', names(g.entries).join(','));
  check('数字池无残留 5', !g.looseNumbers.includes(5), JSON.stringify(g.looseNumbers));
}

// ============ T8 Bug1 护栏：表格上下行同 x 数字不误删 ============
console.log('T8 表格行同 x 不误删');
{
  const blocks = [blk('50', 20, 10, 4, 2), blk('5', 20, 12.5, 4, 2)];
  const dd = api.dedupSplitNumberBlocks(blocks);
  check('两行数字都保留', dd.blocks.length === 2 && dd.notes.length === 0, JSON.stringify(dd.blocks.map(b => b.text)));
}

// ============ T9 Bug2 纵排 221 拒绝 ============
console.log('T9 Bug2 221=2 拒绝');
{
  const blocks = [blk('221', 10, 20, 4, 2), blk('2', 16, 20, 4, 2), blk('S', 24, 20, 4, 2), blk('50', 30, 20, 4, 2)];
  const d = api.detectSizes(blocks);
  const all = (d.groups || []).reduce((s, g) => s.concat(g.entries.map(e => e.name)), []);
  const g = groupOf(d, '') || { pendingSizes: [], looseNumbers: [] };
  check('无 221 条目', !all.includes('221'), all.join(','));
  check('S 落待配对', g.pendingSizes.includes('S'), JSON.stringify(g.pendingSizes));
  check('50 进数字池', g.looseNumbers.includes(50), JSON.stringify(g.looseNumbers));
}

// ============ T10 Bug2 显式数字尺码：栅格保留 / 非栅格拒绝 ============
console.log('T10 显式 110:20 与 221:2');
{
  const e1 = api.parseLineSizes('110:20 115:30');
  check('110=20 115=30 仍识别', names(e1).join(',') === '110=20,115=30', names(e1).join(','));
  const e2 = api.parseLineSizes('221:2');
  check('221:2 不识别', e2.length === 0, names(e2).join(','));
  check('sizeTokenName 白名单', api.sizeTokenName('221') === '' && api.sizeTokenName('220') === '220' && api.sizeTokenName('S') === 'S' && api.sizeTokenName('均码') === '均码', '');
  check('手动宽口径保留 221', api.manualSizeTokenName('221') === '221', api.manualSizeTokenName('221'));
}

// ============ T11 多颜色竖表：表头 + 黑/白两行 ============
console.log('T11 多颜色竖表');
{
  const blocks = [
    blk('颜色', 4, 10, 4, 2), blk('S', 20, 10, 4, 2), blk('M', 30, 10, 4, 2), blk('L', 40, 10, 4, 2), blk('XL', 50, 10, 4, 2), blk('数量', 58, 10, 4, 2),
    blk('黑色', 4, 14, 4, 2), blk('10', 20, 14, 4, 2), blk('20', 30, 14, 4, 2), blk('30', 40, 14, 4, 2), blk('10', 50, 14, 4, 2),
    blk('白色', 4, 18, 4, 2), blk('5', 20, 18, 4, 2), blk('15', 30, 18, 4, 2), blk('25', 40, 18, 4, 2), blk('5', 50, 18, 4, 2),
    blk('合计', 4, 22, 4, 2), blk('15', 20, 22, 4, 2), blk('35', 30, 22, 4, 2), blk('55', 40, 22, 4, 2), blk('15', 50, 22, 4, 2)
  ];
  const d = api.detectSizes(blocks);
  const bk = groupOf(d, '黑色'), wh = groupOf(d, '白色');
  check('黑色组 S=10 M=20 L=30 XL=10', !!bk && names(bk.entries).join(',') === 'S=10,M=20,L=30,XL=10', bk ? names(bk.entries).join(',') : '无黑色组');
  check('白色组 S=5 M=15 L=25 XL=5', !!wh && names(wh.entries).join(',') === 'S=5,M=15,L=25,XL=5', wh ? names(wh.entries).join(',') : '无白色组');
  check('合计行未参与配对', !names(bk.entries).includes('S=15') && !names(wh.entries).includes('S=15'), '');
}

// ============ T12 多颜色横排：颜色行内纵排交替 ============
console.log('T12 多颜色横排');
{
  const blocks = [
    blk('黑色', 4, 14, 4, 2), blk('S', 20, 14, 4, 2), blk('50', 26, 14, 4, 2), blk('M', 34, 14, 4, 2), blk('30', 40, 14, 4, 2),
    blk('白色', 4, 20, 4, 2), blk('S', 20, 20, 4, 2), blk('10', 26, 20, 4, 2), blk('M', 34, 20, 4, 2), blk('6', 40, 20, 4, 2)
  ];
  const d = api.detectSizes(blocks);
  const bk = groupOf(d, '黑色'), wh = groupOf(d, '白色');
  check('黑色 S=50 M=30', !!bk && names(bk.entries).join(',') === 'S=50,M=30', bk ? names(bk.entries).join(',') : '无黑色组');
  check('白色 S=10 M=6', !!wh && names(wh.entries).join(',') === 'S=10,M=6', wh ? names(wh.entries).join(',') : '无白色组');
  check('数量不跨色入池', !(bk && bk.looseNumbers.includes(10)) && !(wh && wh.looseNumbers.includes(50)), JSON.stringify({ bk: bk && bk.looseNumbers, wh: wh && wh.looseNumbers }));
}

// ============ T13 继承规则：颜色行下方近距数量行 ============
console.log('T13 颜色继承');
{
  const blocks = [
    blk('黑色', 4, 14, 4, 2),
    blk('S', 20, 17, 4, 2), blk('50', 26, 17, 4, 2), blk('M', 34, 17, 4, 2), blk('30', 40, 17, 4, 2)
  ];
  const lines = api.buildLines(blocks);
  const colors = api.assignLineColors(lines);
  check('数量行继承黑色', colors[colors.length - 1] === '黑色', JSON.stringify(colors));
  const d = api.detectSizes(blocks);
  const bk = groupOf(d, '黑色');
  check('黑色 S=50 M=30', !!bk && names(bk.entries).join(',') === 'S=50,M=30', bk ? names(bk.entries).join(',') : '无黑色组');
}

// ============ T14 颜色组上限（B0823-20 起为 8） ============
console.log('T14 颜色组上限');
{
  const colors = ['红色', '蓝色', '绿色', '黄色', '紫色', '灰色', '棕色', '咖啡', '米色', '粉色'];
  const blocks = [];
  colors.forEach((c, i) => {
    blocks.push(blk(c, 4, 10 + i * 4, 4, 2));
    blocks.push(blk('S', 20, 10 + i * 4, 4, 2));
    blocks.push(blk('5', 26, 10 + i * 4, 4, 2));
  });
  const d = api.detectSizes(blocks);
  const named = (d.groups || []).filter(g => g.name);
  check('命名颜色组不超过 8', named.length === 8, JSON.stringify(named.map(g => g.name)));
  const un = groupOf(d, '');
  check('第 9/10 色归未分色', !!un && names(un.entries).includes('S=5'), un ? names(un.entries).join(',') : '无未分色组');
}

// ============ T15 颜色词判定边界 ============
console.log('T15 detectColorToken 边界');
{
  const cases = [
    ['黑色', '黑色'], ['黑', '黑色'], ['黑S', '黑色'], ['黑100', '黑色'], ['米色', '米色'], ['藏青', '藏青色'],
    ['navy', 'navy'], ['主布色', ''], ['颜色', ''], ['S', ''], ['XL', ''], ['50', ''], ['均码', ''],
    ['白底黑花', ''], ['红酒', ''], ['厘米', ''], ['卡其S', '卡其色']
  ];
  let bad = [];
  cases.forEach(([inp, want]) => {
    const got = api.detectColorToken(inp);
    if (got !== want) bad.push(inp + '→' + got + '(want ' + want + ')');
  });
  check('边界用例全部通过', bad.length === 0, bad.join('; '));
}

// ============ T16 B0823-10 回归：同行相邻两个同值 50 不被当重影删除 ============
console.log('T16 同行同值 50/50 不误删（用户场景）');
{
  // 白色行 S=50 M=50 L=70 XL=30：手写框漂移后两个 50 框中心距仅 1.0（纵向全交叠、横向挤在一起）
  const twin = [blk('50', 13.6, 14, 2, 2), blk('50', 14.6, 14, 2, 2)];
  const dd0 = api.dedupSplitNumberBlocks(twin);
  check('同行相邻两个 50 都保留', dd0.blocks.length === 2 && dd0.notes.length === 0, JSON.stringify(dd0.blocks.map(b => b.text)));
  const blocks = [
    blk('颜色', 4, 10, 4, 2), blk('S', 12, 10, 3, 2), blk('M', 16, 10, 3, 2), blk('L', 20, 10, 3, 2), blk('XL', 24, 10, 3, 2),
    blk('白色', 4, 14, 4, 2), blk('50', 13.6, 14, 2, 2), blk('50', 14.6, 14, 2, 2), blk('70', 20, 14, 3, 2), blk('30', 24, 14, 3, 2)
  ];
  const dd = api.dedupSplitNumberBlocks(blocks);
  check('全图去重不删这两个 50', dd.blocks.filter(b => b.text === '50').length === 2, '');
  const d = api.detectSizes(dd.blocks);
  const wh = groupOf(d, '白色');
  check('白色组四码全配 S=50 M=50 L=70 XL=30', !!wh && names(wh.entries).join(',') === 'S=50,M=50,L=70,XL=30', wh ? names(wh.entries).join(',') : '无白色组');
  check('两个 50 一对一分配（无多对一）', !!wh && wh.entries.filter(e => e.qty === 50).length === 2 && !wh.pendingSizes.includes('M'), wh ? JSON.stringify(wh.pendingSizes) : '');
}

// ============ T17 B0823-10：真双重识别框（几乎完全重叠）仍去重 ============
console.log('T17 双重识别框仍删');
{
  const twin = [blk('50', 20, 14, 4, 2), blk('50', 20.2, 14.1, 4, 2)];
  const dd = api.dedupSplitNumberBlocks(twin);
  check('几乎完全重叠的同值框删一个', dd.blocks.length === 1 && dd.notes.length === 1, JSON.stringify(dd.blocks.map(b => b.text)));
}

// ============ T18 B0823-11 回归：小计列数字不越界配给最右尺码（HC25） ============
console.log('T18 小计列 78 不配给 2XL（带小计文字）');
{
  // 2XL 列下的 5 被 OCR 漏识；78 是同行小计列（距 2XL 一列，旧逻辑会被就近抢配）
  const blocks = [
    blk('S', 10, 10, 3, 2), blk('M', 18, 10, 3, 2), blk('L', 26, 10, 3, 2), blk('XL', 34, 10, 3, 2), blk('2XL', 42, 10, 4, 2),
    blk('棕色', 2, 14, 4, 2), blk('50', 10, 14, 3, 2), blk('30', 18, 14, 3, 2), blk('20', 26, 14, 3, 2), blk('10', 34, 14, 3, 2), blk('小计', 45, 14, 4, 2), blk('78', 50, 14, 3, 2)
  ];
  const d = api.detectSizes(blocks);
  const br = groupOf(d, '棕色');
  check('棕色组 S=50 M=30 L=20 XL=10', !!br && names(br.entries).join(',') === 'S=50,M=30,L=20,XL=10', br ? names(br.entries).join(',') : '无棕色组');
  check('2XL 未被误配 78', !!br && !br.entries.some(e => e.name === '2XL'), br ? names(br.entries).join(',') : '');
  check('2XL 留待配对', !!br && br.pendingSizes.includes('2XL'), br ? JSON.stringify(br.pendingSizes) : '');
}
console.log('T18b 小计文字漏识时列边界兜底');
{
  const blocks = [
    blk('S', 10, 10, 3, 2), blk('M', 18, 10, 3, 2), blk('L', 26, 10, 3, 2), blk('XL', 34, 10, 3, 2), blk('2XL', 42, 10, 4, 2),
    blk('棕色', 2, 14, 4, 2), blk('50', 10, 14, 3, 2), blk('30', 18, 14, 3, 2), blk('20', 26, 14, 3, 2), blk('10', 34, 14, 3, 2), blk('78', 50, 14, 3, 2)
  ];
  const d = api.detectSizes(blocks);
  const br = groupOf(d, '棕色');
  check('四码正常配', !!br && names(br.entries).join(',') === 'S=50,M=30,L=20,XL=10', br ? names(br.entries).join(',') : '无棕色组');
  check('78 不越界配 2XL', !!br && !br.entries.some(e => e.qty === 78 && e.name === '2XL'), br ? names(br.entries).join(',') : '');
  check('2XL 留待配对', !!br && br.pendingSizes.includes('2XL'), br ? JSON.stringify(br.pendingSizes) : '');
  check('78 留在数字池供人工', !!br && br.looseNumbers.includes(78), br ? JSON.stringify(br.looseNumbers) : '');
}

// ============ T19 B0823-12：漏码数学推导（小计 - 已配之和） ============
function hc25Blocks(opts) {
  // HC25 棕色行布局：S M L XL 2XL 表头（step 8），2XL 的 5 漏识
  const b = [
    blk('S', 10, 10, 3, 2), blk('M', 18, 10, 3, 2), blk('L', 26, 10, 3, 2), blk('XL', 34, 10, 3, 2), blk('2XL', 42, 10, 4, 2),
    blk('棕色', 2, 14, 4, 2), blk('7', 10, 14, 3, 2), blk('23', 18, 14, 3, 2), blk('26', 26, 14, 3, 2)
  ];
  if (!opts.noXL) b.push(blk('17', 34, 14, 3, 2));
  if (opts.withLabel) b.push(blk('小计', 45, 14, 4, 2));
  if (opts.summary !== null) b.push(blk(String(opts.summary || 78), 48, 14, 3, 2));
  return b;
}
console.log('T19a 单码漏识 + 小计在 → 推导 2XL=5');
{
  const d = api.detectSizes(hc25Blocks({ withLabel: true, summary: 78 }));
  const br = groupOf(d, '棕色');
  check('S=7 M=23 L=26 XL=17 2XL=5', !!br && names(br.entries).join(',') === 'S=7,M=23,L=26,XL=17,2XL=5', br ? names(br.entries).join(',') : '无棕色组');
  check('推导项带 inferred 标注', !!br && (br.entries.find(e => e.name === '2XL') || {}).inferred === true, '');
  check('2XL 不再待配对', !!br && !br.pendingSizes.includes('2XL'), br ? JSON.stringify(br.pendingSizes) : '');
  check('汇总值 78 已从池中消耗', !!br && !br.looseNumbers.includes(78), br ? JSON.stringify(br.looseNumbers) : '');
  check('配对日志含推导记录', (d.debug || []).some(s => s.includes('漏码推导') && s.includes('2XL=5')), JSON.stringify(d.debug));
}
console.log('T19b 两个尺码漏识 → 不推导');
{
  const d = api.detectSizes(hc25Blocks({ withLabel: true, summary: 78, noXL: true }));
  const br = groupOf(d, '棕色');
  check('XL 与 2XL 都保持待配对', !!br && br.pendingSizes.includes('XL') && br.pendingSizes.includes('2XL'), br ? JSON.stringify(br.pendingSizes) : '');
  check('无推导条目', !!br && !br.entries.some(e => e.inferred), br ? names(br.entries).join(',') : '');
  check('配对日志写明未触发原因', (d.debug || []).some(s => s.includes('漏码推导未触发') && s.includes('待配尺码有2个')), JSON.stringify(d.debug));
  check('推导不成立时 78 回落数字池', !!br && br.looseNumbers.includes(78), br ? JSON.stringify(br.looseNumbers) : '');
}
console.log('T19c 小计也漏识 → 不触发');
{
  const d = api.detectSizes(hc25Blocks({ withLabel: false, summary: null }));
  const br = groupOf(d, '棕色');
  check('2XL 保持待配对', !!br && br.pendingSizes.includes('2XL') && !br.entries.some(e => e.inferred), br ? JSON.stringify(br.pendingSizes) : '');
  check('配对日志记录汇总候选为 0', (d.debug || []).some(s => s.includes('漏码推导未触发：汇总候选为 0')), JSON.stringify(d.debug));
}
console.log('T19d 推导结果为负 → 不推导');
{
  const d = api.detectSizes(hc25Blocks({ withLabel: true, summary: 70 }));
  const br = groupOf(d, '棕色');
  check('2XL 保持待配对且无推导', !!br && br.pendingSizes.includes('2XL') && !br.entries.some(e => e.name === '2XL'), br ? names(br.entries).join(',') : '');
}
console.log('T19e 小计文字漏识但 78 识别到（列界右缘路径）→ 仍推导');
{
  const d = api.detectSizes(hc25Blocks({ withLabel: false, summary: 78 }));
  const br = groupOf(d, '棕色');
  check('2XL=5 推导成功', !!br && names(br.entries).join(',') === 'S=7,M=23,L=26,XL=17,2XL=5', br ? names(br.entries).join(',') : '');
  check('推导项带 inferred 标注', !!br && (br.entries.find(e => e.name === '2XL') || {}).inferred === true, '');
}

// ============ T20 B0823-15：通道无关兜底收集（HC25 真实布局：混排通道 + 双78） ============
// 混排行（表头判定失败走混排）+ 小计标签在 78 正上方（垂直式）+ 合计行 78（水平式）
function hc25MixedBlocks(totalValue) {
  return [
    blk('棕色', 2, 20, 4, 2),
    blk('S', 12, 20, 3, 2), blk('7', 18, 20, 3, 2), blk('M', 26, 20, 3, 2), blk('23', 32, 20, 3, 2),
    blk('L', 40, 20, 3, 2), blk('26', 46, 20, 3, 2), blk('XL', 54, 20, 3, 2), blk('17', 60, 20, 3, 2),
    blk('2XL', 68, 20, 4, 2), blk('78', 80, 20, 3, 2),
    blk('小计', 79, 17.5, 4, 1.5),
    blk('合计', 72, 24, 4, 2), blk(String(totalValue || 78), 80, 24, 3, 2)
  ];
}
console.log('T20a 混排通道 + 双78兜底去重 → 推导 2XL=5');
{
  const d = api.detectSizes(hc25MixedBlocks(78));
  const br = groupOf(d, '棕色');
  check('混排四码 S=7 M=23 L=26 XL=17', !!br && names(br.entries).join(',').includes('S=7') && names(br.entries).join(',').includes('XL=17'), br ? names(br.entries).join(',') : '无棕色组');
  check('兜底收集后推导 2XL=5', !!br && names(br.entries).join(',') === 'S=7,M=23,L=26,XL=17,2XL=5', br ? names(br.entries).join(',') : '');
  check('推导项带 inferred 标注', !!br && (br.entries.find(e => e.name === '2XL') || {}).inferred === true, '');
  check('池中 78 全部清空', !!br && !br.looseNumbers.includes(78), br ? JSON.stringify(br.looseNumbers) : '');
  check('2XL 不再待配对', !!br && !br.pendingSizes.includes('2XL'), br ? JSON.stringify(br.pendingSizes) : '');
  check('配对日志含兜底命中与推导行', (d.debug || []).some(s => s.includes('兜底命中')) && (d.debug || []).some(s => s.includes('漏码推导→ 2XL=5')), JSON.stringify(d.debug));
}
console.log('T20c 不同值汇总候选（78+90）→ 歧义不推导');
{
  const d = api.detectSizes(hc25MixedBlocks(90));
  const br = groupOf(d, '棕色');
  check('无推导条目', !!br && !br.entries.some(e => e.inferred), br ? names(br.entries).join(',') : '');
  check('2XL 保持待配对', !!br && br.pendingSizes.includes('2XL'), br ? JSON.stringify(br.pendingSizes) : '');
  check('78/90 回落池供人工', !!br && br.looseNumbers.includes(78) && br.looseNumbers.includes(90), br ? JSON.stringify(br.looseNumbers) : '');
  check('配对日志写明候选歧义', (d.debug || []).some(s => s.includes('漏码推导未触发') && s.includes('汇总候选有2个')), JSON.stringify(d.debug));
}
console.log('T21 小计文字+合计行全漏识 → 右缘列界路径仍推导');
{
  const blocks = [
    blk('棕色', 2, 20, 4, 2),
    blk('S', 12, 20, 3, 2), blk('7', 18, 20, 3, 2), blk('M', 26, 20, 3, 2), blk('23', 32, 20, 3, 2),
    blk('L', 40, 20, 3, 2), blk('26', 46, 20, 3, 2), blk('XL', 54, 20, 3, 2), blk('17', 60, 20, 3, 2),
    blk('2XL', 68, 20, 4, 2), blk('78', 80, 20, 3, 2)
  ];
  const d = api.detectSizes(blocks);
  const br = groupOf(d, '棕色');
  check('右缘路径收集后推导 2XL=5', !!br && names(br.entries).join(',') === 'S=7,M=23,L=26,XL=17,2XL=5', br ? names(br.entries).join(',') : '');
  check('配对日志含右缘列界兜底命中', (d.debug || []).some(s => s.includes('兜底命中') && s.includes('右缘列界')), JSON.stringify(d.debug));
}

// ============ T22 B0823-20：颜色词表扩充（玫红/咖啡/金色/银色 等此前全部识别不出） ============
console.log('T22 颜色词表扩充');
{
  const cases = [
    ['玫红色', '玫红色'], ['咖啡', '咖啡色'], ['咖啡色', '咖啡色'], ['金色', '金色'], ['银色', '银色'],
    ['大红', '大红色'], ['大红色', '大红色'], ['粉红', '粉红色'], ['麻灰', '麻灰色'], ['青色', '青色'],
    ['青', '青色'], ['雾霾蓝', '雾霾蓝色'], ['藕粉', '藕粉色'], ['豆沙', '豆沙色'], ['香槟色', '香槟色'],
    ['红酒', ''], ['厘米', ''], ['青春', ''], ['金额', '']
  ];
  let bad = [];
  cases.forEach(([inp, want]) => {
    const got = api.detectColorToken(inp);
    if (got !== want) bad.push(inp + '→' + got + '(want ' + want + ')');
  });
  check('扩充词与负例全部通过', bad.length === 0, bad.join('; '));
}

// ============ T23 B0823-20：颜色词与数量单位粘连成一块（"黑色100件"） ============
console.log('T23 颜色+数量单位粘连');
{
  const cases = [['黑色100件', '黑色'], ['白色2双', '白色'], ['米色3条', '米色'], ['黑S', '黑色'], ['黑100', '黑色'], ['玫红50件', '玫红色']];
  let bad = [];
  cases.forEach(([inp, want]) => {
    const got = api.detectColorToken(inp);
    if (got !== want) bad.push(inp + '→' + got + '(want ' + want + ')');
  });
  check('粘连 token 全部识别', bad.length === 0, bad.join('; '));
}

// ============ T24 B0823-20：颜色继承窗口 6%→10%（拍照稍远行距拉大不再断组） ============
console.log('T24 颜色继承窗口放宽');
{
  // 颜色行 bottom=12，数量行 top=19（距 7%：旧 6% 断开、现继承）
  const blocks1 = [blk('黑色', 4, 10, 4, 2), blk('50', 26, 19, 3, 2)];
  const c1 = api.assignLineColors(api.buildLines(blocks1));
  check('距 7% 的数量行继承颜色', c1[c1.length - 1] === '黑色', JSON.stringify(c1));
  // 数量行 top=23（距 11%）→ 不继承
  const blocks2 = [blk('黑色', 4, 10, 4, 2), blk('50', 26, 23, 3, 2)];
  const c2 = api.assignLineColors(api.buildLines(blocks2));
  check('距 11% 的数量行不继承', c2[c2.length - 1] === '', JSON.stringify(c2));
}

// ============ T25 B0823-20：颜色诊断日志（远程排查"多颜色只识别一个"） ============
console.log('T25 颜色诊断日志');
{
  const blocks = [
    blk('黑色', 4, 10, 4, 2), blk('S', 12, 10, 3, 2), blk('50', 18, 10, 3, 2),
    blk('白色', 4, 14, 4, 2), blk('S', 12, 14, 3, 2), blk('30', 18, 14, 3, 2),
    blk('藕红色', 4, 18, 4, 2), blk('S', 12, 18, 3, 2), blk('20', 18, 18, 3, 2)
  ];
  const d = api.detectSizes(blocks);
  check('日志含颜色识别汇总', (d.debug || []).some(s => s.includes('颜色识别') && s.includes('黑色×') && s.includes('白色×')), JSON.stringify(d.debug));
  check('未入词表颜色词被记录', (d.debug || []).some(s => s.includes('疑似颜色词未入词表') && s.includes('藕红色')), JSON.stringify(d.debug));
  const bk = groupOf(d, '黑色'), wh = groupOf(d, '白色');
  check('黑色白色各自成组', !!bk && !!wh && names(bk.entries).join(',') === 'S=50' && names(wh.entries).join(',') === 'S=30',
    [bk && names(bk.entries), wh && names(wh.entries)].join(' | '));
}

// ============ T26 B0823-21：款号不被拆成"尺码=数量"（真机事故：L2197 → L=2197件） ============
console.log('T26 款号不拆成尺码数量');
{
  check('parseLineSizes("L2197") 为空', api.parseLineSizes('L2197').length === 0, names(api.parseLineSizes('L2197')).join(','));
  check('S100 仍拆出 S=100', names(api.parseLineSizes('S100')).join(',') === 'S=100', names(api.parseLineSizes('S100')).join(','));
  check('M码200 仍拆出 M=200', names(api.parseLineSizes('M码200')).join(',') === 'M=200', names(api.parseLineSizes('M码200')).join(','));
  const blocks = [
    blk('款号', 4, 8, 4, 2), blk('L2197', 12, 8, 6, 2),
    blk('S', 20, 12, 3, 2), blk('50', 26, 12, 3, 2), blk('M', 34, 12, 3, 2), blk('30', 40, 12, 3, 2)
  ];
  const d = api.detectSizes(blocks);
  const g = groupOf(d, '') || { entries: [] };
  check('块级 L2197 不产生 L=2197 条目', !g.entries.some(e => e.name === 'L' || e.qty === 2197), names(g.entries).join(','));
  check('同行 S=50 M=30 正常配对', names(g.entries).join(',') === 'S=50,M=30', names(g.entries).join(','));
}

// ============ T27 B0823-21：竖排整列大块不吞并/不并入行聚类（真机：左侧尺码竖列高41%） ============
console.log('T27 竖排大块行聚类隔离');
{
  const blocks = [
    blk('L|XL 2XL 3XL 4XL 5XL 6XL', 9.5, 20, 8, 41),
    blk('57', 2.5, 24, 3, 2), blk('63', 2.5, 40, 3, 2), blk('74', 2.5, 68, 3, 2)
  ];
  const lines = api.buildLines(blocks);
  check('4 个块各自成行（大块双向隔离）', lines.length === 4, JSON.stringify(lines.map(l => l.blocks.length)));
  check('竖排大块自成一行', lines.some(l => l.blocks.length === 1 && l.blocks[0].height === 41), JSON.stringify(lines.map(l => l.blocks.map(b => b.text))));
}

// ============ T28 B0823-21：图例多色行不作颜色归属（真机：棕色被绿色吞掉） ============
console.log('T28 图例多色行不归属');
{
  const blocks = [
    blk('颜色', 40, 6, 4, 2), blk('绿色', 50, 6, 4, 2), blk('棕色', 58, 6, 4, 2),
    blk('S', 12, 12, 3, 2), blk('50', 18, 12, 3, 2), blk('M', 26, 12, 3, 2), blk('30', 32, 12, 3, 2)
  ];
  const colors = api.assignLineColors(api.buildLines(blocks));
  check('图例行（绿+棕同行）不设颜色', colors[0] === '', JSON.stringify(colors));
  const d = api.detectSizes(blocks);
  check('不产生绿色/棕色误组', !groupOf(d, '绿色') && !groupOf(d, '棕色'), JSON.stringify((d.groups || []).map(g => g.name)));
  const g = groupOf(d, '') || { entries: [] };
  check('尺码正常配对 S=50 M=30', names(g.entries).join(',') === 'S=50,M=30', names(g.entries).join(','));
}

// ============ T29 B0823-22：竖排大块不冒充表头（真机：竖列被当表头扫出 329% 荒谬日志） ============
console.log('T29 竖排大块不作表头');
{
  const blocks = [
    blk('L|XL 2XL 3XL 4XL 5XL 6XL', 9.5, 20, 5.7, 41),
    blk('100', 12, 30, 4, 2)
  ];
  const d = api.detectSizes(blocks);
  const g = groupOf(d, '') || { entries: [] };
  check('竖列下的数字不被配成 L=100', !g.entries.some(e => e.name === 'L'), names(g.entries).join(','));
  check('竖列尺码进待配对而非明细', (g.pendingSizes || []).indexOf('L') >= 0, JSON.stringify(g.pendingSizes));
}

// ============ T30 B0823-22：图例多色行的颜色诊断提示 ============
console.log('T30 图例多色行诊断提示');
{
  const blocks = [
    blk('颜色', 40, 6, 5.7, 2), blk('绿色', 50, 6, 5.2, 2), blk('棕色', 58, 6, 5, 2),
    blk('S', 12, 12, 3, 2), blk('50', 18, 12, 3, 2), blk('M', 26, 12, 3, 2), blk('30', 32, 12, 3, 2)
  ];
  const d = api.detectSizes(blocks);
  check('日志提示图例多色行需手动建组', (d.debug || []).some(s => s.includes('图例') && s.includes('＋添加颜色')), JSON.stringify(d.debug));
}

console.log('');
console.log('结果: ' + passed + ' 通过, ' + failed + ' 失败');
process.exit(failed ? 1 : 0);
