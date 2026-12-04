// P0 #3 离线回归测试：空色工票必须纳入"删除款式 / 删除生产单"的拦截。
// 纯 node 运行，通过桩 wx / Page / getApp 直接加载真实页面文件，测的是线上同一份代码。
// 运行：node scripts/test-p0-3.js
const path = require('path');

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ok ' + name); }
  else { failed++; console.log('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}
function group(name) { console.log(name); }

// ---------- 桩环境 ----------
let modals = [];
global.wx = {
  showModal: (opt) => { modals.push(opt); },
  showToast: () => {},
  showLoading: () => {},
  hideLoading: () => {},
  cloud: { database: () => ({}) },
  removeStorageSync: () => {},
  getStorageSync: () => null,
  setStorageSync: () => {}
};
global.getApp = () => ({ globalData: {} });
let pageCfg = null;
global.Page = (cfg) => { pageCfg = cfg; };

require(path.join(__dirname, '..', 'pages', 'order-detail', 'order-detail.js'));

// 构造一个可调用的页面实例：把 pageCfg 的方法挂到带 data 的对象上
function makePage(data) {
  const inst = Object.assign({}, pageCfg);
  inst.data = data;
  inst.setData = function (patch) { Object.assign(this.data, patch); };
  return inst;
}

// 复刻 load() 里的分组逻辑调用前提：workDetailsByColor 由真实页面代码生成。
// 这里直接构造"分组结果"，键为空串代表空色工票（与修复后 :71-74 的产物一致）。
function groupOf(details) {
  const workDetailsByColor = {};
  details.forEach(x => {
    const color = (x.color || '').trim();
    if (!workDetailsByColor[color]) workDetailsByColor[color] = [];
    workDetailsByColor[color].push(x);
  });
  return workDetailsByColor;
}

// ============ T1 空色工票：删除款式必须被拦 ============
group('T1 deleteItem 空色工票拦截');
{
  modals = [];
  const tickets = [{ _id: 't1', orderId: 'o1', processName: '裁剪', color: '', completedQuantity: 10 }];
  const page = makePage({
    order: { items: [{ garment: '上衣', color: '', quantity: 100 }] },
    // normalizeItems 会把空色显示成 '—'，这里刻意还原这个展示值
    itemRows: [{ garment: '上衣', color: '—', quantity: 100 }],
    workDetailsByColor: groupOf(tickets)
  });
  page.deleteItem({ currentTarget: { dataset: { index: 0 } } });
  check('空色款式有工票时弹「无法删除」', modals.length === 1 && modals[0].title === '无法删除', JSON.stringify(modals[0] || null));
  check('提示文案带「未填颜色」而非空串', /未填颜色/.test((modals[0] || {}).content || ''));
  check('提示条数为 1', /已有 1 条工票记录/.test((modals[0] || {}).content || ''));
}

// ============ T2 空色工票：删除生产单必须被拦 ============
group('T2 deleteOrder 空色工票拦截');
{
  modals = [];
  const tickets = [{ _id: 't1', orderId: 'o1', processName: '裁剪', color: '', completedQuantity: 10 }];
  const page = makePage({
    workDetailsByColor: groupOf(tickets),
    timeRecords: [],
    order: { styleNumber: 'FRT001' }
  });
  page.deleteOrder();
  check('空色工票也计入 allWorkRecords', modals.length === 1 && modals[0].title === '无法删除', JSON.stringify(modals[0] || null));
  check('提示条数为 1', /已有 1 条工票记录/.test((modals[0] || {}).content || ''));
}

// ============ T3 有颜色的工票：行为不变（回归保护） ============
group('T3 有颜色工票不受影响');
{
  modals = [];
  const tickets = [
    { _id: 't1', orderId: 'o1', processName: '裁剪', color: '红', completedQuantity: 50 },
    { _id: 't2', orderId: 'o1', processName: '打边', color: '红', completedQuantity: 20 }
  ];
  const page = makePage({
    order: { items: [{ garment: '上衣', color: '红', quantity: 100 }] },
    itemRows: [{ garment: '上衣', color: '红', quantity: 100 }],
    workDetailsByColor: groupOf(tickets)
  });
  page.deleteItem({ currentTarget: { dataset: { index: 0 } } });
  check('红 有 2 条工票 → 拦截', modals.length === 1 && modals[0].title === '无法删除');
  check('工序去重后为「裁剪、打边」', /工序：裁剪、打边/.test((modals[0] || {}).content || ''));
}

// ============ T4 无工票：应放行到确认弹窗 ============
group('T4 无工票放行');
{
  modals = [];
  const page = makePage({
    order: { items: [{ garment: '上衣', color: '', quantity: 100 }] },
    itemRows: [{ garment: '上衣', color: '—', quantity: 100 }],
    workDetailsByColor: {}
  });
  page.deleteItem({ currentTarget: { dataset: { index: 0 } } });
  check('无工票时进入「确认删除」', modals.length === 1 && modals[0].title === '确认删除', JSON.stringify(modals[0] || null));
}

// ============ T5 多颜色混排：各颜色互不串味 ============
group('T5 多颜色混排');
{
  modals = [];
  const tickets = [
    { _id: 't1', orderId: 'o1', processName: '裁剪', color: '红', completedQuantity: 10 },
    { _id: 't2', orderId: 'o1', processName: '裁剪', color: '', completedQuantity: 5 },
    { _id: 't3', orderId: 'o1', processName: '裁剪', color: '蓝', completedQuantity: 3 }
  ];
  const grouped = groupOf(tickets);
  check('三个分组：红 / 空 / 蓝', Object.keys(grouped).length === 3, Object.keys(grouped).join(','));
  check('空色分组独立计数 1 条', grouped[''].length === 1);

  const page = makePage({
    order: { items: [{ garment: '上衣', color: '蓝', quantity: 100 }] },
    itemRows: [{ garment: '上衣', color: '蓝', quantity: 100 }],
    workDetailsByColor: grouped
  });
  page.deleteItem({ currentTarget: { dataset: { index: 0 } } });
  check('删「蓝」只报蓝的 1 条，不串到红/空', /已有 1 条工票记录/.test((modals[0] || {}).content || ''), (modals[0] || {}).content);
}

// ============ T6 删除生产单：多颜色 + 空色合并计数 ============
group('T6 deleteOrder 合并计数');
{
  modals = [];
  const tickets = [
    { _id: 't1', orderId: 'o1', processName: '裁剪', color: '红', completedQuantity: 10 },
    { _id: 't2', orderId: 'o1', processName: '裁剪', color: '', completedQuantity: 5 },
    { _id: 't3', orderId: 'o1', processName: '裁剪', color: '蓝', completedQuantity: 3 }
  ];
  const page = makePage({
    workDetailsByColor: groupOf(tickets),
    timeRecords: [],
    order: { styleNumber: 'FRT001' }
  });
  page.deleteOrder();
  check('3 条全部计入（含空色）', /已有 3 条工票记录/.test((modals[0] || {}).content || ''), (modals[0] || {}).content);
}

// ============ T7 历史单据（无 items）不受影响 ============
group('T7 历史单据保护');
{
  modals = [];
  const page = makePage({
    order: { totalQuantity: 100 },
    itemRows: [{ garment: '上衣', color: '—', quantity: 100 }],
    workDetailsByColor: {}
  });
  page.deleteItem({ currentTarget: { dataset: { index: 0 } } });
  check('无 items 时弹「历史单据」', modals.length === 1 && modals[0].title === '历史单据');
}

console.log(`\n===== ${passed} 通过 / ${failed} 失败 =====`);
process.exit(failed ? 1 : 0);
