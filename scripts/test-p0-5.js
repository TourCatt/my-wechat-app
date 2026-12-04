// P0 #5 离线回归测试：顶部横幅"本月公司应收合计"必须与各家"公司总计"同口径（工序应收 + 杂费）。
// 纯 node 运行，桩 Component / wx / getApp 后加载真实的 components/reports-page/reports-page.js，
// 测的是线上同一份代码。
// 运行：node scripts/test-p0-5.js
const path = require('path');

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ok ' + name); }
  else { failed++; console.log('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}
function group(name) { console.log(name); }

// ---------- 桩环境 ----------
global.wx = {
  cloud: { database: () => ({}) },
  getStorageSync: () => null,
  setStorageSync: () => {},
  removeStorageSync: () => {},
  showModal: () => {},
  showToast: () => {},
  showLoading: () => {},
  hideLoading: () => {}
};
global.getApp = () => ({ globalData: {} });
let compCfg = null;
global.Component = (cfg) => { compCfg = cfg; };

require(path.join(__dirname, '..', 'components', 'reports-page', 'reports-page.js'));

// 构造可调用的组件实例：methods 挂到带 data 的对象上，setData 同步合并并回调
function makeComp(dataPatch) {
  const inst = Object.assign({}, compCfg.methods);
  inst.data = Object.assign({}, JSON.parse(JSON.stringify(compCfg.data)), dataPatch || {});
  inst.setData = function (patch, cb) {
    Object.keys(patch || {}).forEach(k => { this.data[k] = patch[k]; });
    if (typeof cb === 'function') cb();
  };
  // 弹跳动画与本用例无关，替换为空实现避免 setTimeout 拖住进程
  inst._bounceStats = function () {};
  return inst;
}

// 服务端 summary 的最小形态（与 monthlySummary 返回结构一致：只有工序应收，无杂费字段）
function summaryOf(companies) {
  return {
    month: '2026-12',
    workerSummary: [],
    companyStatements: companies.map(c => ({
      companyId: c.companyId,
      companyName: c.companyName,
      totalReceivable: c.totalReceivable,
      totalCompletedQty: 0,
      styles: []
    }))
  };
}

// 横幅当前值（WXML 实际绑定的是 formattedReceivable；totalReceivable 是纯工序应收的比较基准）
function banner(inst) {
  return { total: inst.data.totalReceivable, text: inst.data.formattedReceivable };
}

// ============ T1 核心回归：杂费必须进顶部横幅 ============
group('T1 杂费计入顶部横幅（修复前会少算 200）');
{
  const inst = makeComp();
  inst._applySummaryResult(summaryOf([
    { companyId: 'c1', companyName: '甲公司', totalReceivable: 1000 },
    { companyId: 'c2', companyName: '乙公司', totalReceivable: 500 }
  ]));
  const before = banner(inst);
  check('杂费到达前横幅 = 纯工序应收 1500', before.text === '1,500.00', before.text);

  inst._applyMiscFees([
    { _id: 'f1', companyId: 'c1', company: '甲公司', name: '运费', totalAmount: 200 }
  ]);
  const after = banner(inst);
  check('杂费到达后横幅 = 1700（1500 + 200）', after.text === '1,700.00', after.text);
  check('totalReceivable 保持纯工序应收 1,500.00（弹跳比较基准不被污染）', after.total === '1,500.00', after.total);

  const comps = inst.data.companyStatements;
  check('甲公司公司总计 = 1200', comps[0].grandTotalText === '1,200.00', comps[0].grandTotalText);
  check('乙公司公司总计 = 500（无杂费）', comps[1].grandTotalText === '500.00', comps[1].grandTotalText);

  // 三家口径一致性硬断言：横幅 === 各家 grandTotal 之和（Excel 导出就是按 grandTotal 口径累加的）
  const sum = comps.reduce((s, c) => s + Number(String(c.grandTotalText).replace(/,/g, '')), 0);
  check('横幅 === 各家「公司总计」之和（三处口径一致）', Math.abs(sum - Number(after.text.replace(/,/g, ''))) < 1e-9, sum + ' vs ' + after.text);
}

// ============ T2 无杂费公司不得出现 NaN ============
group('T2 无杂费公司不出现 NaN');
{
  const inst = makeComp();
  inst._applySummaryResult(summaryOf([
    { companyId: 'c1', companyName: '甲公司', totalReceivable: 1000 },
    { companyId: 'c2', companyName: '乙公司', totalReceivable: 0 }
  ]));
  inst._applyMiscFees([]);
  const b = banner(inst);
  check('横幅为 1,000.00', b.text === '1,000.00', b.text);
  check('横幅不含 NaN', !/NaN/.test(b.text), b.text);
  check('零应收公司总计为 0.00', inst.data.companyStatements[1].grandTotalText === '0.00', inst.data.companyStatements[1].grandTotalText);
  check('零应收公司费用小计为 0.00', inst.data.companyStatements[1].miscFeesTotalText === '0.00', inst.data.companyStatements[1].miscFeesTotalText);
}

// ============ T3 杂费金额字段缺失/非法时不得 NaN ============
group('T3 杂费金额异常不污染横幅');
{
  const inst = makeComp();
  inst._applySummaryResult(summaryOf([{ companyId: 'c1', companyName: '甲公司', totalReceivable: 300 }]));
  inst._applyMiscFees([
    { _id: 'f1', companyId: 'c1', company: '甲公司', name: '无金额', totalAmount: null },
    { _id: 'f2', companyId: 'c1', company: '甲公司', name: '脏数据', totalAmount: 'abc' }
  ]);
  const b = banner(inst);
  check('横幅仍为 300.00', b.text === '300.00', b.text);
  check('横幅不含 NaN', !/NaN/.test(b.text), b.text);
}

// ============ T4 浮点精度（0.1 + 0.2 不能变 0.30000000000000004） ============
group('T4 金额精度');
{
  const inst = makeComp();
  inst._applySummaryResult(summaryOf([
    { companyId: 'c1', companyName: '甲', totalReceivable: 0.1 },
    { companyId: 'c2', companyName: '乙', totalReceivable: 0.2 }
  ]));
  inst._applyMiscFees([{ _id: 'f1', companyId: 'c1', company: '甲', name: 'x', totalAmount: 0.1 }]);
  const b = banner(inst);
  check('横幅 = 0.40（0.1 + 0.2 + 0.1 无浮点尾差）', b.text === '0.40', b.text);
}

// ============ T5 空公司列表 ============
group('T5 无公司时横幅归零');
{
  const inst = makeComp();
  inst._applySummaryResult(summaryOf([]));
  inst._applyMiscFees([{ _id: 'f1', companyId: 'cx', company: '不存在的公司', name: 'x', totalAmount: 99 }]);
  const b = banner(inst);
  check('横幅 = 0.00 且不含 NaN', b.text === '0.00', b.text);
}

// ============ T6 缓存路径与网络路径结果一致 ============
group('T6 缓存命中路径口径一致');
{
  const cachedFees = [{ _id: 'f1', companyId: 'c1', company: '甲公司', name: '运费', totalAmount: 200 }];
  const net = makeComp();
  net._applySummaryResult(summaryOf([{ companyId: 'c1', companyName: '甲公司', totalReceivable: 1000 }]));
  net._applyMiscFees(cachedFees);

  const fromCache = makeComp();
  fromCache._applySummaryResult(summaryOf([{ companyId: 'c1', companyName: '甲公司', totalReceivable: 1000 }]));
  fromCache._applyMiscFees(cachedFees);

  check('两条路径横幅一致 = 1,200.00', banner(net).text === '1,200.00' && banner(fromCache).text === banner(net).text, banner(fromCache).text);
}

// ============ T7 搜索只影响展示列表，不得改动横幅 ============
group('T7 搜索不改动横幅');
{
  const inst = makeComp();
  inst._applySummaryResult(summaryOf([
    { companyId: 'c1', companyName: '甲公司', totalReceivable: 1000 },
    { companyId: 'c2', companyName: '乙公司', totalReceivable: 500 }
  ]));
  inst._applyMiscFees([{ _id: 'f1', companyId: 'c1', company: '甲公司', name: '运费', totalAmount: 200 }]);
  const before = banner(inst).text;
  inst.data.searchOpen = true;
  inst.data.searchScope = 'month';
  inst.data.searchKeyword = '甲';
  inst._applySearch();
  check('搜索后横幅不变 = 1,700.00', banner(inst).text === before && before === '1,700.00', banner(inst).text);
  check('展示列表被过滤为 1 家', inst.data.displayCompanyStatements.length === 1, inst.data.displayCompanyStatements.length);
}

// ============ T8 公司改名（只有公司名、无 companyId）的存量数据也能合并 ============
group('T8 兼容仅有公司名的存量杂费');
{
  const inst = makeComp();
  inst._applySummaryResult(summaryOf([
    { companyId: 'c1', companyName: '甲公司', totalReceivable: 1000 },
    { companyId: '', companyName: '乙公司', totalReceivable: 200 }
  ]));
  inst._applyMiscFees([
    { _id: 'f1', company: '甲公司', name: '运费', totalAmount: 100 },   // 仅公司名
    { _id: 'f2', company: '乙公司', name: '打版费', totalAmount: 50 }   // 仅公司名 + 公司本身无 id
  ]);
  const comps = inst.data.companyStatements;
  check('甲公司总计 = 1,100.00', comps[0].grandTotalText === '1,100.00', comps[0].grandTotalText);
  check('乙公司总计 = 250.00', comps[1].grandTotalText === '250.00', comps[1].grandTotalText);
  check('横幅 = 1,350.00 与两家之和一致', banner(inst).text === '1,350.00', banner(inst).text);
}

// ============ T9 展开/收起公司卡片后横幅保持 ============
group('T9 展开收起不改动横幅');
{
  const inst = makeComp();
  inst._applySummaryResult(summaryOf([
    { companyId: 'c1', companyName: '甲公司', totalReceivable: 1000 },
    { companyId: 'c2', companyName: '乙公司', totalReceivable: 500 }
  ]));
  inst._applyMiscFees([{ _id: 'f1', companyId: 'c2', company: '乙公司', name: '运费', totalAmount: 300 }]);
  const before = banner(inst).text;
  inst.toggleCompany({ currentTarget: { dataset: { id: 'c1' } } });
  check('展开一家后横幅不变 = 1,800.00', banner(inst).text === before && before === '1,800.00', banner(inst).text);
  check('展开后该公司仍带 grandTotalText', inst.data.companyStatements[0].grandTotalText === '1,000.00', inst.data.companyStatements[0].grandTotalText);
}

// ============ T10 搜索态 + 杂费异步到达：展示列表必须同步刷新 ============
// 这是把 _applySearch() 从 _applyMiscFees 里去掉后唯一的风险点：
// _applySearch 只是 setData(_displayPatch(...))，而 _applyMiscFees 已把同一个
// _displayPatch 合并进本次 setData。本组用例锁定"搜索结果确实跟着刷新"。
group('T10 搜索态下杂费到达仍刷新展示列表');
{
  const inst = makeComp();
  inst.data.searchOpen = true;
  inst.data.searchKeyword = '甲';
  inst._applySummaryResult(summaryOf([
    { companyId: 'c1', companyName: '甲公司', totalReceivable: 1000 },
    { companyId: 'c2', companyName: '乙公司', totalReceivable: 500 }
  ]));
  check('杂费到达前：公司列表已被关键词过滤为 1 家', inst.data.displayCompanyStatements.length === 1, inst.data.displayCompanyStatements.length);
  check('杂费到达前：该家 grandTotalText 尚未生成（WXML 回退到 formattedReceivable = 1,000.00）',
    !inst.data.displayCompanyStatements[0].grandTotalText
      && inst.data.displayCompanyStatements[0].formattedReceivable === '1,000.00',
    inst.data.displayCompanyStatements[0].grandTotalText + ' / ' + inst.data.displayCompanyStatements[0].formattedReceivable);

  inst._applyMiscFees([{ _id: 'f1', companyId: 'c1', company: '甲公司', name: '运费', totalAmount: 200 }]);

  check('杂费到达后：过滤结果仍是 1 家（未被重置为全量）', inst.data.displayCompanyStatements.length === 1, inst.data.displayCompanyStatements.length);
  check('杂费到达后：该家仍是甲公司', inst.data.displayCompanyStatements[0].companyName === '甲公司', inst.data.displayCompanyStatements[0].companyName);
  check('杂费到达后：展示列表里的 grandTotal 也已更新为 1,200.00',
    inst.data.displayCompanyStatements[0].grandTotalText === '1,200.00', inst.data.displayCompanyStatements[0].grandTotalText);
  check('杂费到达后：横幅 = 全量口径 1,700.00（横幅不受搜索影响）', banner(inst).text === '1,700.00', banner(inst).text);
  check('杂费到达后：被搜索隐藏的乙公司仍保留在源数据里',
    inst.data.companyStatements.length === 2 && inst.data.companyStatements[1].grandTotalText === '500.00', inst.data.companyStatements.length);
}

// ============ T11 全局搜索态下杂费到达：activeGlobalSearch / globalSearchTotal 不被冲掉 ============
group('T11 全局搜索态下杂费到达不清空搜索结果');
{
  const inst = makeComp();
  inst.data.searchOpen = true;
  inst.data.searchScope = 'global';
  inst.data.tab = 0;
  inst.data.searchKeyword = '张';
  inst._globalCache = [
    { workerId: 'w1', workerName: '张三', totalSalary: 800 },
    { workerId: 'w2', workerName: '李四', totalSalary: 400 }
  ];
  inst._applySummaryResult(summaryOf([
    { companyId: 'c1', companyName: '甲公司', totalReceivable: 1000 }
  ]));

  check('杂费到达前：全局搜索激活', inst.data.activeGlobalSearch === true);
  check('杂费到达前：命中 1 人，合计 800.00', inst.data.displayGlobalResults.length === 1 && inst.data.globalSearchTotal === '800.00', inst.data.globalSearchTotal);

  inst._applyMiscFees([{ _id: 'f1', companyId: 'c1', company: '甲公司', name: '运费', totalAmount: 100 }]);

  check('杂费到达后：全局搜索仍激活', inst.data.activeGlobalSearch === true);
  check('杂费到达后：命中仍是 1 人', inst.data.displayGlobalResults.length === 1, inst.data.displayGlobalResults.length);
  check('杂费到达后：搜索合计仍为 800.00', inst.data.globalSearchTotal === '800.00', inst.data.globalSearchTotal);
  check('杂费到达后：横幅已含杂费 = 1,100.00', banner(inst).text === '1,100.00', banner(inst).text);
}

console.log('\n结果：' + passed + ' 通过 ' + failed + ' 失败');
if (failed) process.exitCode = 1;
