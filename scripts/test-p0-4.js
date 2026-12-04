// P0 #4 离线回归测试：订单详情页改尺码数量时，必须拦截"改到低于该尺码已报工数"。
// 纯 node 运行，桩 wx / Page / getApp 后直接加载真实页面文件，测的是线上同一份代码。
// 运行：node scripts/test-p0-4.js
const path = require('path');

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ok ' + name); }
  else { failed++; console.log('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}
function group(name) { console.log(name); }

// ---------- 桩环境 ----------
let modals = [], toasts = [];
global.wx = {
  showModal: (opt) => { modals.push(opt); },
  showToast: (opt) => { toasts.push(opt); },
  showLoading: () => {},
  hideLoading: () => {},
  cloud: { database: () => ({}) },
  removeStorageSync: () => {},
  getStorageSync: () => null,
  setStorageSync: () => {},
  onKeyboardHeightChange: null,
  offKeyboardHeightChange: null
};
global.getApp = () => ({ globalData: {} });
let pageCfg = null;
global.Page = (cfg) => { pageCfg = cfg; };

require(path.join(__dirname, '..', 'pages', 'order-detail', 'order-detail.js'));

function makePage(data) {
  const inst = Object.assign({}, pageCfg);
  inst.data = JSON.parse(JSON.stringify(data));
  inst.setData = function (patch) {
    Object.keys(patch).forEach(k => {
      if (k.includes('.')) {
        const parts = k.split('.');
        let o = this.data;
        for (let i = 0; i < parts.length - 1; i++) o = o[parts[i]];
        o[parts[parts.length - 1]] = patch[k];
      } else {
        this.data[k] = patch[k];
      }
    });
  };
  // 拦截写库：返回成功版本号，并记录被提交的载荷供断言
  inst.writes = [];
  inst._guardedUpdate = async function (change) { this.writes.push(change); return { _version: 2 }; };
  inst.load = () => {};
  return inst;
}

// 构造一条带尺码的工票
function ticket(worker, process, garment, color, sizeDetails) {
  const completed = Object.values(sizeDetails).reduce((s, v) => s + v, 0);
  return { _id: worker + '_' + process + '_' + garment + '_' + color, workerName: worker, processName: process, garment, color, sizeDetails, completedQuantity: completed };
}

// 按颜色分组（与页面 load() 的产物同构）
function groupOf(details) {
  const g = {};
  details.forEach(x => {
    const c = String(x.color || '').trim();
    if (!g[c]) g[c] = [];
    g[c].push(x);
  });
  return g;
}

const ITEM = {
  garment: '上衣', color: '红', quantity: 100,
  sizeConfig: { mode: 'alpha', sizes: ['S', 'M', 'L'], sizeQty: { S: 20, M: 30, L: 50 } }
};

// ============ T1 低于已报工数：必须拦，且不写库 ============
group('T1 改到低于已报工数 → 拦截');
{
  modals = []; toasts = [];
  const tickets = [
    ticket('张三', '裁剪', '上衣', '红', { S: 8, M: 10 }),
    ticket('李四', '裁剪', '上衣', '红', { S: 6, M: 5 })
  ];
  const page = makePage({
    order: { items: [ITEM] },
    itemRows: [{ garment: '上衣', color: '红', quantity: 100 }],
    workDetailsByColor: groupOf(tickets),
    editingItemIndex: 0, editingSizeKey: 'S', sizeEditValue: '10'
  });
  page.confirmSizeEdit();
  check('弹「无法改小」', modals.length === 1 && modals[0].title === '无法改小', JSON.stringify(modals[0] || null));
  check('文案含已报工数 14', /已报工 14 件/.test((modals[0] || {}).content || ''), (modals[0] || {}).content);
  check('文案含下限 14', /不能小于 14 件/.test((modals[0] || {}).content || ''));
  check('未写库', page.writes.length === 0, JSON.stringify(page.writes));
}

// ============ T2 恰好等于已报工数：放行（边界） ============
group('T2 改到恰好等于已报工数 → 放行');
{
  modals = []; toasts = [];
  const page = makePage({
    order: { items: [ITEM] },
    itemRows: [{ garment: '上衣', color: '红', quantity: 100 }],
    workDetailsByColor: groupOf([
      ticket('张三', '裁剪', '上衣', '红', { S: 8, M: 10 }),
      ticket('李四', '裁剪', '上衣', '红', { S: 6, M: 5 })
    ]),
    editingItemIndex: 0, editingSizeKey: 'S', sizeEditValue: '14'
  });
  page.confirmSizeEdit();
  check('无拦截弹窗', modals.length === 0, JSON.stringify(modals));
  check('写了库', page.writes.length === 1);
  check('写入的 S 为 14', page.writes[0] && page.writes[0].items[0].sizeConfig.sizeQty.S === 14);
}

// ============ T3 改大：永远放行 ============
group('T3 改大数量 → 放行');
{
  modals = []; toasts = [];
  const page = makePage({
    order: { items: [ITEM] },
    itemRows: [{ garment: '上衣', color: '红', quantity: 100 }],
    workDetailsByColor: groupOf([ticket('张三', '裁剪', '上衣', '红', { S: 8, M: 10 })]),
    editingItemIndex: 0, editingSizeKey: 'S', sizeEditValue: '40'
  });
  page.confirmSizeEdit();
  check('无拦截弹窗', modals.length === 0, JSON.stringify(modals));
  check('写了库', page.writes.length === 1);
}

// ============ T4 该尺码无任何报工：改到 0 也放行 ============
group('T4 该尺码无报工 → 改 0 放行');
{
  modals = []; toasts = [];
  const page = makePage({
    order: { items: [ITEM] },
    itemRows: [{ garment: '上衣', color: '红', quantity: 100 }],
    workDetailsByColor: groupOf([ticket('张三', '裁剪', '上衣', '红', { M: 10 })]),
    editingItemIndex: 0, editingSizeKey: 'S', sizeEditValue: '0'
  });
  page.confirmSizeEdit();
  check('无拦截弹窗', modals.length === 0, JSON.stringify(modals));
  check('写了库且 S 为 0', page.writes.length === 1 && page.writes[0].items[0].sizeConfig.sizeQty.S === 0);
}

// ============ T5 多工序不跨工序求和（口径与 order-edit 一致） ============
group('T5 多工序只取单工序最大值，不跨工序求和');
{
  modals = []; toasts = [];
  // 三道工序各报 S=10：跨工序求和是 30，正确口径是 10
  const page = makePage({
    order: { items: [ITEM] },
    itemRows: [{ garment: '上衣', color: '红', quantity: 100 }],
    workDetailsByColor: groupOf([
      ticket('张三', '裁剪', '上衣', '红', { S: 10 }),
      ticket('张三', '车缝', '上衣', '红', { S: 10 }),
      ticket('张三', '包装', '上衣', '红', { S: 10 })
    ]),
    editingItemIndex: 0, editingSizeKey: 'S', sizeEditValue: '15'
  });
  page.confirmSizeEdit();
  check('15 > 10 放行（若误按 30 求和会被错拦）', modals.length === 0, JSON.stringify(modals));
  check('写了库', page.writes.length === 1);
}

// ============ T6 不分码工票不参与计算 ============
group('T6 不分码工票（sizeDetails 为空）不参与');
{
  modals = []; toasts = [];
  const nosize = { _id: 'n1', workerName: '王五', processName: '裁剪', garment: '上衣', color: '红', sizeDetails: null, completedQuantity: 50 };
  const page = makePage({
    order: { items: [ITEM] },
    itemRows: [{ garment: '上衣', color: '红', quantity: 100 }],
    workDetailsByColor: groupOf([nosize]),
    editingItemIndex: 0, editingSizeKey: 'S', sizeEditValue: '0'
  });
  page.confirmSizeEdit();
  check('不分码工票不计入尺码下限，改 0 放行', modals.length === 0, JSON.stringify(modals));
  check('写了库', page.writes.length === 1);
}

// ============ T7 不同颜色/产品不串味 ============
group('T7 颜色/产品隔离');
{
  modals = []; toasts = [];
  const page = makePage({
    order: { items: [ITEM] },
    itemRows: [{ garment: '上衣', color: '红', quantity: 100 }],
    workDetailsByColor: groupOf([
      ticket('张三', '裁剪', '上衣', '红', { S: 14 }),
      ticket('李四', '裁剪', '裤子', '红', { S: 99 }),   // 不同产品
      ticket('王五', '裁剪', '上衣', '蓝', { S: 99 })    // 不同颜色
    ]),
    editingItemIndex: 0, editingSizeKey: 'S', sizeEditValue: '14'
  });
  page.confirmSizeEdit();
  check('只算上衣/红 的 14，等于下限放行', modals.length === 0, JSON.stringify(modals));
  check('写了库', page.writes.length === 1);
}

// ============ T8 非法输入仍走原校验 ============
group('T8 非法输入');
{
  modals = []; toasts = [];
  const page = makePage({
    order: { items: [ITEM] },
    itemRows: [{ garment: '上衣', color: '红', quantity: 100 }],
    workDetailsByColor: {},
    editingItemIndex: 0, editingSizeKey: 'S', sizeEditValue: 'abc'
  });
  page.confirmSizeEdit();
  check('非数字被原校验拦住', toasts.length === 1 && toasts[0].title === '请输入有效的数量', JSON.stringify(toasts));
  check('未写库', page.writes.length === 0);
}

// ============ T9 负数仍被拦住 ============
group('T9 负数');
{
  modals = []; toasts = [];
  const page = makePage({
    order: { items: [ITEM] },
    itemRows: [{ garment: '上衣', color: '红', quantity: 100 }],
    workDetailsByColor: {},
    editingItemIndex: 0, editingSizeKey: 'S', sizeEditValue: '-5'
  });
  page.confirmSizeEdit();
  check('负数被拦住', toasts.length === 1 && toasts[0].title === '请输入有效的数量', JSON.stringify(toasts));
  check('未写库', page.writes.length === 0);
}

// ============ T10 _reportedQtyOfSize 直接单测 ============
group('T10 _reportedQtyOfSize 单元');
{
  const page = makePage({
    workDetailsByColor: groupOf([
      ticket('张三', '裁剪', '上衣', '红', { S: 8, M: 2 }),
      ticket('李四', '裁剪', '上衣', '红', { S: 6 }),
      ticket('张三', '车缝', '上衣', '红', { S: 20 })
    ])
  });
  check('S → 取车缝单工序最大值 20', page._reportedQtyOfSize({ garment: '上衣', color: '红' }, 'S') === 20);
  check('M → 2', page._reportedQtyOfSize({ garment: '上衣', color: '红' }, 'M') === 2);
  check('L → 无报工 0', page._reportedQtyOfSize({ garment: '上衣', color: '红' }, 'L') === 0);
  check('不存在的产品 → 0', page._reportedQtyOfSize({ garment: '裤子', color: '红' }, 'S') === 0);
  check('空 item → 0', page._reportedQtyOfSize(null, 'S') === 0);
  check('空尺码 → 0', page._reportedQtyOfSize({ garment: '上衣', color: '红' }, '') === 0);
}

console.log(`\n${passed} 通过 ${failed} 失败`);
process.exit(failed ? 1 : 0);
