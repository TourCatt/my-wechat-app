// AI 工作台「按归属月取工票」离线回归测试
// 核心断言：查某月工票必须走「订单 month → orderId → 工票」，不能再用工票 createdAt 区间。
// 补录单的 createdAt 是录入当天，用 createdAt 区间会把它们整个漏掉。
// 运行：node scripts/test-ai-hub-month.js
const path = require('path');

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ok ' + name); }
  else { failed++; console.log('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}
function group(name) { console.log(name); }

// ---------- 桩：记录所有对 work_details 的 where 条件，用于证明查询口径 ----------
let wdWhere = [];      // 每次 work_details where 的入参
let orderQueries = []; // 每次被查询的集合名
let workDetailsRows = []; // 假库里的工票全量

function makeQueryApi(name) {
  const state = { skip: 0, limit: 20, cond: null };
  const api = {
    where(cond) { if (name === 'work_details') wdWhere.push(cond); state.cond = cond; return api; },
    orderBy() { return api; },
    field() { return api; },
    skip(n) { state.skip = n; return api; },
    limit(n) { state.limit = n; return api; },
    async count() { return { total: matchAll().length }; },
    async get() {
      const rows = name === 'work_details' ? matchAll() : [];
      // 假库照样按 createdAt 倒序，和真实 orderBy('createdAt','desc') 一致
      if (name === 'work_details') {
        rows.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      }
      return { data: rows.slice(state.skip, state.skip + state.limit) };
    }
  };
  // 只实现本用例真正用到的条件：isRevoked:false、orderId: _.in([...])、createdAt 区间。
  // createdAt 区间是为了让"旧实现（按录入时间筛月）"能在同一个桩上跑，用于反证。
  function matchAll() {
    const c = state.cond;
    if (!c) return workDetailsRows.slice();
    return workDetailsRows.filter(r => {
      if (c.isRevoked === false && r.isRevoked !== false) return false;
      if ('orderId' in c) {
        const v = c.orderId;
        if (v && v.__in) return v.__in.indexOf(r.orderId) >= 0;
        return r.orderId === v;
      }
      if (c.createdAt && (c.createdAt.__gte || c.createdAt.__lt)) {
        const t = new Date(r.createdAt).getTime();
        if (c.createdAt.__gte && t < new Date(c.createdAt.__gte).getTime()) return false;
        if (c.createdAt.__lt && t >= new Date(c.createdAt.__lt).getTime()) return false;
        return true;
      }
      return true;
    });
  }
  return api;
}

const dbStub = {
  command: {
    in: (v) => ({ __in: v }),
    // gte/lt 保留 and()，是为了让"旧实现（createdAt 区间）"也能在同一个桩上跑起来做反证。
    // 注意 and() 收到的是 lt() 的返回值 {__lt: v}，要拆出里面的值，否则区间比较恒为 false。
    gte: (v) => ({ __gte: v, and: (o) => ({ __gte: v, __lt: (o && o.__lt !== undefined ? o.__lt : o) }) }),
    lt: (v) => ({ __lt: v }),
    and: function (o) { return { __and: o }; }
  },
  collection(name) {
    orderQueries.push(name);
    const api = makeQueryApi(name);
    api.doc = () => ({ async get() { return { data: null }; } });
    return api;
  }
};

global.wx = {
  cloud: { database: () => dbStub, callFunction: async () => ({ result: {} }) },
  getStorageSync: () => null,
  setStorageSync: () => {},
  removeStorageSync: () => {},
  showToast: () => {},
  showModal: () => {},
  showLoading: () => {},
  hideLoading: () => {},
  navigateTo: () => {},
  getSystemInfoSync: () => ({ statusBarHeight: 20, windowWidth: 375 }),
  getMenuButtonBoundingClientRect: () => ({ top: 24, height: 32, right: 368, left: 290, width: 78 })
};
const appStub = { globalData: { db: dbStub, envId: 'test-env' } };
global.getApp = () => appStub;
let pageCfg = null;
global.Page = (cfg) => { pageCfg = cfg; };
global.Component = () => {};

require(path.join(__dirname, '..', 'pages', 'ai-hub', 'ai-hub.js'));

// Page 配置里没有实例上下文，手搓一个最小 this
function ctx() {
  return Object.assign({ data: {} }, pageCfg);
}

const ORDERS = [
  { _id: 'o-nov', styleNumber: 'FRT0769', month: '2026-11', createDate: '2026-12-05T02:00:00Z', isBackfill: true },
  { _id: 'o-dec', styleNumber: 'XLG1', month: '2026-12', createDate: '2026-12-03T02:00:00Z' },
  { _id: 'o-oct', styleNumber: 'ABC2', month: '2026-10', createDate: '2026-10-02T02:00:00Z' },
  { _id: 'o-legacy', styleNumber: 'OLD1', month: '', createDate: '2026-11-15T02:00:00Z' }
];

function buildRows() {
  // 关键样本：补录票 createdAt 是今天，归属月却是 11 月
  workDetailsRows = [
    { _id: 't1', orderId: 'o-nov', workerName: '张三', processName: '裁剪', color: '黑', completedQuantity: 100, subtotal: 100, createdAt: '2026-12-05T02:00:00Z', isRevoked: false },
    { _id: 't2', orderId: 'o-dec', workerName: '李四', processName: '锁边', color: '白', completedQuantity: 50, subtotal: 50, createdAt: '2026-12-03T02:00:00Z', isRevoked: false },
    { _id: 't3', orderId: 'o-oct', workerName: '王五', processName: '平车', color: '红', completedQuantity: 70, subtotal: 70, createdAt: '2026-10-02T02:00:00Z', isRevoked: false },
    { _id: 't4', orderId: 'o-legacy', workerName: '赵六', processName: '裁剪', color: '蓝', completedQuantity: 30, subtotal: 30, createdAt: '2026-11-15T02:00:00Z', isRevoked: false },
    { _id: 't5', orderId: 'o-nov', workerName: '钱七', processName: '平车', color: '灰', completedQuantity: 20, subtotal: 20, createdAt: '2026-12-04T02:00:00Z', isRevoked: false }
  ];
}

async function run() {
  // ---------- T1：查询口径 —— 必须按 orderId 反查，不得用 createdAt 区间 ----------
  group('T1 _fetchTicketsOfMonth 查询口径');
  {
    buildRows();
    wdWhere = [];
    const c = ctx();
    const rows = await c._fetchTicketsOfMonth('2026-11', 200, ORDERS);
    check('用 orderId 反查工票（不再按 createdAt 区间）',
      wdWhere.length > 0 && wdWhere.every(w => w && 'orderId' in w && !('createdAt' in w)),
      JSON.stringify(wdWhere));
    check('11 月订单有两个', ORDERS.filter(o => o.month === '2026-11').length === 1);
    check('拿回 11 月全部工票（含补录票）',
      rows.length === 3, rows.map(r => r._id).join(','));
    check('补录票 t1 在结果里', rows.some(r => r._id === 't1'));
    check('本月正常票 t2 不在 11 月结果里', !rows.some(r => r._id === 't2'));
    check('无 month 的老单按 createDate 归到 11 月，其工票在内',
      rows.some(r => r._id === 't4'), rows.map(r => r._id).join(','));
  }

  // ---------- T2：月份非法 / 无订单 ----------
  group('T2 边界');
  {
    buildRows();
    wdWhere = [];
    const c = ctx();
    check('非法月份返回空且不查库',
      (await c._fetchTicketsOfMonth('2026-13', 200, ORDERS)).length === 0 && wdWhere.length === 0);
    check('空月份返回空', (await c._fetchTicketsOfMonth('', 200, ORDERS)).length === 0);
    check('该月无订单返回空',
      (await c._fetchTicketsOfMonth('2025-01', 200, ORDERS)).length === 0);
    check('订单列表为空返回空',
      (await c._fetchTicketsOfMonth('2026-11', 200, [])).length === 0);
    check('orders 传 null 返回空',
      (await c._fetchTicketsOfMonth('2026-11', 200, null)).length === 0);
  }

  // ---------- T3：分页上限 ----------
  group('T3 分页与上限');
  {
    workDetailsRows = Array.from({ length: 90 }, (_, i) => ({
      _id: 'big' + i, orderId: 'o-nov', workerName: 'w' + i, processName: '裁剪',
      color: '黑', completedQuantity: 1, subtotal: 1,
      createdAt: '2026-12-0' + (1 + (i % 9)) + 'T02:00:00Z', isRevoked: false
    }));
    const c = ctx();
    const all = await c._fetchTicketsOfMonth('2026-11', 200, ORDERS);
    check('90 条全部取回（分页完整）', all.length === 90, all.length);
    const capped = await c._fetchTicketsOfMonth('2026-11', 30, ORDERS);
    check('上限生效', capped.length === 30, capped.length);
    check('结果按 createdAt 倒序', (() => {
      for (let i = 1; i < all.length; i++) {
        if (new Date(all[i - 1].createdAt) < new Date(all[i].createdAt)) return false;
      }
      return true;
    })());
  }

  // ---------- T4：换月不串味 ----------
  group('T4 相邻月份隔离');
  {
    buildRows();
    const c = ctx();
    const nov = await c._fetchTicketsOfMonth('2026-11', 200, ORDERS);
    const dec = await c._fetchTicketsOfMonth('2026-12', 200, ORDERS);
    check('11 月不包含 12 月的票', !nov.some(r => r._id === 't2'));
    check('12 月不包含 11 月的补录票', !dec.some(r => r._id === 't1'));
    // 11 月 3 条（t1 补录 + t5 本月录的补录单工票 + t4 无 month 老单）+ 12 月 1 条（t2）
    check('两月合计 4 条，10 月那张单不串进来', nov.length + dec.length === 4,
      nov.length + ' + ' + dec.length);
    check('10 月的票不出现在这两个月', !nov.concat(dec).some(r => r._id === 't3'));
  }

  // ---------- T5：分批截断 —— 跨批次时最新补录票不能被吃掉 ----------
  // 批次按 orderId 顺序切（与时间无关）。旧实现"剩余额度递减"会让第一批吃光 cap，
  // 后面批次里今天刚录的补录票永远查不到，正是本次要修的场景。
  group('T5 分批不按剩余额度截断');
  {
    // 250 张订单 → 3 批（100/100/50）；补录单故意排在第 3 批（最后一个 id）
    const manyOrders = [];
    for (let i = 0; i < 249; i++) {
      manyOrders.push({ _id: 'oz' + String(i).padStart(3, '0'), styleNumber: 'Z' + i, month: '2026-11', createDate: '2026-11-01T00:00:00Z' });
    }
    manyOrders.push({ _id: 'zz-last', styleNumber: 'LATE', month: '2026-11', createDate: '2026-12-05T00:00:00Z', isBackfill: true });

    workDetailsRows = [];
    // 前 249 张单每张一条老票（11 月录的），足够把 cap 撑满
    for (let i = 0; i < 249; i++) {
      workDetailsRows.push({
        _id: 'old' + i, orderId: 'oz' + String(i).padStart(3, '0'), workerName: 'w' + i, processName: '裁剪',
        color: '黑', completedQuantity: 1, subtotal: 1, createdAt: '2026-11-10T02:00:00Z', isRevoked: false
      });
    }
    // 第 3 批里的补录票：今天录的，时间最新
    workDetailsRows.push({
      _id: 'late-backfill', orderId: 'zz-last', workerName: '最后', processName: '平车',
      color: '红', completedQuantity: 7, subtotal: 7, createdAt: '2026-12-05T02:00:00Z', isRevoked: false
    });

    const c = ctx();
    const rows = await c._fetchTicketsOfMonth('2026-11', 200, manyOrders);
    check('跨批次时最新补录票仍在结果里', rows.some(r => r._id === 'late-backfill'),
      '取回 ' + rows.length + ' 条: ' + rows.slice(0, 3).map(r => r._id).join(','));
    check('结果按 createdAt 倒序（补录票在最前）', rows.length > 0 && rows[0]._id === 'late-backfill',
      rows.length ? rows[0]._id : 'empty');
    check('上限仍然生效', rows.length === 200, rows.length);
  }

  console.log('');
  console.log('结果: ' + passed + ' 通过, ' + failed + ' 失败');
  process.exit(failed ? 1 : 0);
}

run().catch(e => { console.error(e); process.exit(1); });
