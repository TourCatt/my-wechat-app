// OCR 智能校验单测：utils/validate.js 是标准 CommonJS 模块，直接 require（无需 vm 装载）。
// 用例覆盖需求文档验收标准 + 三条规则边界。运行：node scripts/test-validate.js
const validate = require('../utils/validate.js');
const run = validate.validateOcrResult;

let seq = 0;
// 构造颜色组（total 缺省取分项和，与 ocr-extract runOcr 的 map 行为一致；传脏 total 用于防御性用例）
function grp(name, pairs, total) {
  const entries = pairs.map(p => ({ name: p[0], qty: p[1] }));
  const sum = entries.reduce((s, e) => s + e.qty, 0);
  return { key: 'c' + (seq++), name: name, entries: entries, total: total === undefined ? sum : total, pendingSizes: [], looseNumbers: [] };
}
// 构造 OCR 文字块（tag='quantity' 为用户标记的"总件数"块）
function blk(text, tag) {
  return { id: 'block-' + (seq++), text: text, tag: tag || 'ignore', tagLabel: '' };
}

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ok ' + name); }
  else { failed++; console.log('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}
function hasErr(res, type, substr) {
  return res.errors.some(e => e.type === type && (!substr || e.message.indexOf(substr) >= 0));
}
function msgs(res) { return res.errors.map(e => e.message).join(' | '); }

// ============ T1 完美单（验收用例1） ============
console.log('T1 完美单：S=50 M=50 总数100');
{
  const res = run({ colorGroups: [grp('', [['S', 50], ['M', 50]])], blocks: [blk('100', 'quantity')] });
  check('ok 且零错误', res.ok === true && res.errorCount === 0, msgs(res));
  check('summary 为总数匹配', res.summary === '数据校验通过，总数匹配', res.summary);
  check('hasData 为 true', res.hasData === true);
}

// ============ T2 总数不平（验收用例2：分项和 90 ≠ 总数 100） ============
console.log('T2 总数不平：S=40 M=50 总数100');
{
  const res = run({ colorGroups: [grp('', [['S', 40], ['M', 50]])], blocks: [blk('100', 'quantity')] });
  check('报 balance 错误', hasErr(res, 'balance', '数量不平'), msgs(res));
  check('文案含 90 ≠ 100', hasErr(res, 'balance', '合计(90) ≠ 总数(100)'), msgs(res));
  check('summary 计数 1 处异常', res.summary === '检测到 1 处异常，请核对', res.summary);
}
{
  // 显式 totalQuantity 优先于 blocks 推导：blocks 标了 100，但显式给 200
  const res = run({ colorGroups: [grp('', [['S', 50], ['M', 50]])], blocks: [blk('100', 'quantity')], totalQuantity: '200' });
  check('显式总数优先：报 总数(200)', hasErr(res, 'balance', '总数(200)'), msgs(res));
}
{
  // 千分位与小数总数：'1,500' 应解析为 1500，与分项和一致
  const res = run({ colorGroups: [grp('', [['S', 500], ['M', 500], ['L', 500]])], totalQuantity: '1,500' });
  check('千分位总数解析通过', res.ok === true, msgs(res));
}

// ============ T3 尺码缺失（验收用例3：S、XL 断档） ============
console.log('T3 尺码缺失：S=50 XL=10');
{
  const res = run({ colorGroups: [grp('', [['S', 50], ['XL', 10]])] });
  check('报 continuity 警告', hasErr(res, 'continuity', '尺码缺失'), msgs(res));
  check('提示 M、L 缺失与 S~XL 区间', hasErr(res, 'continuity', 'S~XL') && hasErr(res, 'continuity', 'M、L'), msgs(res));
}
{
  // 连续序列与单码组不报
  const res1 = run({ colorGroups: [grp('', [['S', 50], ['M', 50], ['L', 50]])] });
  check('连续 S/M/L 不报', !hasErr(res1, 'continuity'), msgs(res1));
  const res2 = run({ colorGroups: [grp('', [['M', 50]])] });
  check('单码组不报', !hasErr(res2, 'continuity'), msgs(res2));
}

// ============ T4 多颜色：全局总数不平 ============
console.log('T4 多色全局不平：白100+黑20 总数100');
{
  const res = run({
    colorGroups: [grp('白色', [['S', 50], ['M', 50]]), grp('黑色', [['S', 20]])],
    blocks: [blk('100', 'quantity')]
  });
  check('报全局数量不平 120≠100', hasErr(res, 'balance', '合计(120) ≠ 总数(100)'), msgs(res));
  check('仅 1 条错误（组内 total 一致不报）', res.errorCount === 1, msgs(res));
}
{
  // 多色平衡通过：白100 + 黑50 = 总数150
  const res = run({
    colorGroups: [grp('白色', [['S', 50], ['M', 50]]), grp('黑色', [['M', 50]])],
    blocks: [blk('150', 'quantity')]
  });
  check('多色平衡通过', res.ok === true, msgs(res));
  check('带色名组的连续性正常（白色 S~M 连续）', !hasErr(res, 'continuity'), msgs(res));
}

// ============ T5 多颜色：全局平但组内 total 脏（防御性校验） ============
console.log('T5 组内不平衡：白(total=100)+黑(total=50) 总数120');
{
  const res = run({
    colorGroups: [grp('白色', [['S', 50], ['M', 50]], 100), grp('黑色', [['S', 20]], 50)],
    blocks: [blk('120', 'quantity')]
  });
  check('全局 120=120 不报数量不平', !hasErr(res, 'balance', '数量不平'), msgs(res));
  check('黑色组防御性报错 20≠50', hasErr(res, 'balance', '黑色组合计字段(50)与分项和(20)不符'), msgs(res));
  check('ok 为 false', res.ok === false, msgs(res));
}

// ============ T6 无总数：跳过平衡校验 ============
console.log('T6 未标记总数');
{
  const res = run({ colorGroups: [grp('', [['S', 50], ['M', 50]])], blocks: [blk('S', 'size'), blk('50')] });
  check('跳过平衡不报错', !hasErr(res, 'balance') && res.ok === true, msgs(res));
  check('summary 不含"总数匹配"', res.summary === '数据校验通过', res.summary);
}

// ============ T7 异常值占比 ============
console.log('T7 异常值：单码占比超阈值');
{
  const res = run({ colorGroups: [grp('', [['S', 90], ['M', 5], ['L', 5]])] });
  check('S 占 90% 报警', hasErr(res, 'outlier', 'S码(90) 占合计(100)的 90%'), msgs(res));
  const okRes = run({ colorGroups: [grp('', [['S', 50], ['M', 50]])] });
  check('各占 50% 不报', !hasErr(okRes, 'outlier'), msgs(okRes));
  const single = run({ colorGroups: [grp('', [['S', 100]])] });
  check('单码组（100%但不报）', !hasErr(single, 'outlier'), msgs(single));
  // 边界：恰好 60% 不报（严格大于才报），61% 报
  const edge60 = run({ colorGroups: [grp('', [['S', 60], ['M', 40]])] });
  check('恰好 60% 不报', !hasErr(edge60, 'outlier'), msgs(edge60));
  const edge61 = run({ colorGroups: [grp('', [['S', 61], ['M', 39]])] });
  check('61% 报警', hasErr(edge61, 'outlier'), msgs(edge61));
  // 阈值可配：0.8 时 70% 不报
  const cfg = run({ colorGroups: [grp('', [['S', 70], ['M', 30]])] }, { outlierRatio: 0.8 });
  check('阈值 0.8 时 70% 不报', !hasErr(cfg, 'outlier'), msgs(cfg));
  const cfgHit = run({ colorGroups: [grp('黑色', [['S', 90], ['M', 10]])] }, { outlierRatio: 0.8 });
  check('阈值 0.8 时 90% 报警且带色名前缀', hasErr(cfgHit, 'outlier', '黑色组S码(90)'), msgs(cfgHit));
}

// ============ T8 可疑文本误识 ============
console.log('T8 可疑文本："5O" 类误识');
{
  const res = run({ colorGroups: [grp('', [['S', 50], ['M', 50]])], blocks: [blk('5O')] });
  check('"5O" 报警', hasErr(res, 'text', '「5O」'), msgs(res));
  const res2 = run({ colorGroups: [], blocks: [blk('5O件')] });
  check('"5O件"（数字+单位）报警', hasErr(res2, 'text', '「5O件」'), msgs(res2));
  check('无分项时因错误 hasData 为 true', res2.hasData === true && res2.ok === false);
  const dup = run({ blocks: [blk('5O'), blk('5O')] });
  check('同文本只报一次', dup.errorCount === 1, msgs(dup));
  const fp = run({ blocks: [blk('S:100'), blk('黑100'), blk('2XL'), blk('S100'), blk('100'), blk('均码')] });
  check('S:100/黑100/2XL/S100/100/均码 均不误报', fp.errorCount === 0, msgs(fp));
}

// ============ T9 数字码与混排组：连续性跳过 ============
console.log('T9 数字码组跳过连续性');
{
  const res = run({ colorGroups: [grp('', [['110', 20], ['130', 30]])] });
  check('110→130 缺 120 不报（数字码跳过）', !hasErr(res, 'continuity'), msgs(res));
  const mixed = run({ colorGroups: [grp('', [['均码', 50], ['M', 30]])] });
  check('均码混排组跳过', !hasErr(mixed, 'continuity'), msgs(mixed));
}

// ============ T10 空数据与健壮性 ============
console.log('T10 空数据与健壮性');
{
  const res = run({});
  check('空 data：hasData=false 且不抛错', res.hasData === false && res.ok === true, JSON.stringify(res));
  const resNull = run(null);
  check('null 入参不抛错', resNull.hasData === false, JSON.stringify(resNull));
  const resEmpty = run({ colorGroups: [grp('', [])], blocks: [] });
  check('无配对无总数：hasData=false（卡片隐藏）', resEmpty.hasData === false, JSON.stringify(resEmpty));
  const noBlocks = run({ colorGroups: [grp('', [['S', 50], ['M', 50]])] });
  check('缺 blocks 字段不抛错', noBlocks.ok === true, msgs(noBlocks));
}

// ============ T11 推算值提示（B0823-19 新增规则） ============
console.log('T11 推算值(inferred)必须出现在校验卡片');
{
  // 汇总值误识场景：总数 1600（实际 1000），末码按推算=700 → 推算值必须报警，不能绿灯放行
  const g = grp('', [['S', 200], ['M', 180]]);
  g.entries.push({ name: 'L', qty: 700, inferred: true });
  g.total = g.entries.reduce((s, e) => s + e.qty, 0); // runOcr 会按分项和重算 total
  const res = run({ colorGroups: [g], blocks: [blk('1600', 'quantity')] });
  check('inferred 项触发 warn', hasErr(res, 'inferred', '推算值请核对'), msgs(res));
  check('文案带组名/码名/数量', hasErr(res, 'inferred', '「L=700」'), msgs(res));
  check('ok 为 false（红卡 + 二次确认兜底）', res.ok === false);
}
{
  const res = run({ colorGroups: [grp('', [['S', 50], ['M', 50]])], blocks: [blk('100', 'quantity')] });
  check('无推算值不报 inferred', !hasErr(res, 'inferred'), msgs(res));
}
{
  // 多色组：只报推算值所在组，且带组名前缀
  const g1 = grp('白色', [['S', 50], ['M', 50]]);
  const g2 = grp('黑色', [['S', 20]]);
  g2.entries.push({ name: 'M', qty: 30, inferred: true });
  g2.total = g2.entries.reduce((s, e) => s + e.qty, 0);
  const res = run({ colorGroups: [g1, g2] });
  check('多色组 inferred 报警带色名', hasErr(res, 'inferred', '黑色组'), msgs(res));
  check('白色组不误报', res.errors.filter(e => e.type === 'inferred').length === 1, msgs(res));
}

// ============ T12 单码超大数量（B0823-21：款号 L2197 被误配为 L=2197 的最后防线） ============
console.log('T12 单码超大数量疑似编号误配');
{
  const res = run({ colorGroups: [grp('', [['L', 2197]])] });
  check('单码 2197 报警', hasErr(res, 'outlier', '疑似款号'), msgs(res));
  const ok1 = run({ colorGroups: [grp('', [['M', 50]])] });
  check('单码 50 不报警', !hasErr(ok1, 'outlier'), msgs(ok1));
  const ok2 = run({ colorGroups: [grp('', [['S', 999]])] });
  check('单码 999（边界下）不报警', !hasErr(ok2, 'outlier'), msgs(ok2));
  const bad = run({ colorGroups: [grp('', [['S', 1000]])] });
  check('单码 1000（边界上）报警', hasErr(bad, 'outlier', '1000'), msgs(bad));
}

console.log('');
console.log('结果: ' + passed + ' 通过, ' + failed + ' 失败');
process.exit(failed ? 1 : 0);
