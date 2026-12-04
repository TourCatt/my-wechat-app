// 工单补录 离线回归测试：归属月（month）与录入时间（createDate）必须严格分离。
// 纯 node 运行，桩 wx / Page / Component / getApp 后加载真实页面文件，测的是线上同一份代码。
// 运行：node scripts/test-backfill.js
const path = require('path');

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ok ' + name); }
  else { failed++; console.log('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}
function group(name) { console.log(name); }

// ---------- 桩环境 ----------
const storage = {};
const toasts = [];
const modals = [];
global.wx = {
  cloud: { database: () => { throw new Error('未设置假库'); } },
  getStorageSync: (k) => (k in storage ? storage[k] : null),
  setStorageSync: (k, v) => { storage[k] = v; },
  removeStorageSync: (k) => { delete storage[k]; },
  showToast: (opt) => { toasts.push(opt && opt.title); },
  showModal: (opt) => { modals.push(opt); },
  showLoading: () => {},
  hideLoading: () => {},
  navigateTo: () => {},
  redirectTo: () => {},
  switchTab: () => {},
  getSystemInfoSync: () => ({ statusBarHeight: 20, windowWidth: 375 }),
  getMenuButtonBoundingClientRect: () => ({ top: 24, height: 32, right: 368, left: 290, width: 78 })
};
const appStub = { globalData: { db: null, envId: 'test-env' } };
global.getApp = () => appStub;

let pageCfg = null;
global.Page = (cfg) => { pageCfg = cfg; };
let compCfg = null;
global.Component = (cfg) => { compCfg = cfg; };

require(path.join(__dirname, '..', 'pages', 'order-edit', 'order-edit.js'));
const dbUtils = require(path.join(__dirname, '..', '数据库工具类.js'));

// ---------- 假库：只实现补录相关的最小面 ----------
let addedDocs = [];
let countResult = 0;
// 编辑模式会先 doc(id).get() 探活，这里给 production_orders 固定返回一条已存在单据
let docOverride = null;
function makeDb() {
  return {
    command: {
      inc: (n) => ({ __inc: n }),
      neq: (v) => ({ __neq: v }),
      in: (v) => ({ __in: v }),
      gte: (v) => ({ __gte: v }),
      lte: (v) => ({ __lte: v }),
      or: (v) => ({ __or: v })
    },
    collection(name) {
      const api = {
        where() { return api; },
        orderBy() { return api; },
        skip() { return api; },
        limit() { return api; },
        field() { return api; },
        async count() { return { total: countResult }; },
        async get() { return { data: [] }; },
        doc(id) {
          return {
            async get() { return { data: (name === 'production_orders' ? docOverride : null) }; },
            async update() { return { stats: { updated: 0 } }; },
            async remove() { return { stats: { removed: 0 } }; }
          };
        },
        async add({ data }) {
          addedDocs.push({ collection: name, data });
          return { _id: 'fake_id_' + addedDocs.length };
        }
      };
      return api;
    }
  };
}
appStub.globalData.db = makeDb();

// 构造可调用的页面实例
function makePage(dataPatch) {
  const inst = Object.assign({}, pageCfg);
  inst.data = Object.assign({}, JSON.parse(JSON.stringify(pageCfg.data)), dataPatch || {});
  inst.setData = function (patch, cb) {
    Object.keys(patch || {}).forEach(k => {
      // 支持 'form.xxx' 这类路径键
      if (k.indexOf('.') > 0) {
        const parts = k.split('.');
        let cur = this.data;
        for (let i = 0; i < parts.length - 1; i++) { if (!cur[parts[i]]) cur[parts[i]] = {}; cur = cur[parts[i]]; }
        cur[parts[parts.length - 1]] = patch[k];
      } else {
        this.data[k] = patch[k];
      }
    });
    if (typeof cb === 'function') cb();
  };
  // 与线上无关的重活替换为空实现
  inst.loadOptions = async function () {};
  inst.loadOrder = async function () {};
  inst._initNavBar = function () {};
  inst.recalculateTotal = function () {};
  inst._persistDraft = function () {};
  inst._clearDraft = function () { delete storage['order_edit_draft']; };
  return inst;
}

// 用固定"今天"跑，避免跨月运行导致断言漂移
const RealDate = Date;
function freezeToday(y, m) {
  const fixed = new RealDate(y, m - 1, 15, 10, 0, 0).getTime();
  global.Date = class extends RealDate {
    constructor(...args) { if (args.length === 0) { super(fixed); } else { super(...args); } }
    static now() { return fixed; }
    static parse(v) { return RealDate.parse(v); }
    static UTC(...a) { return RealDate.UTC(...a); }
  };
}
function unfreezeToday() { global.Date = RealDate; }

// ============ T1 onLoad 归属月默认值 ============
group('T1 onLoad 归属月默认值');
{
  freezeToday(2026, 3); // 今天是 2026-03-15
  // 1) 无参数 → 本月
  let p = makePage({});
  p.onLoad({});
  check('T1.1 无参数时归属月=本月 2026-03', p.data.targetMonth === '2026-03', p.data.targetMonth);
  check('T1.2 无参数时 isBackfill=false', p.data.isBackfill === false);

  // 2) 列表页传上月 → 继承该月
  p = makePage({});
  p.onLoad({ month: '2026-02' });
  check('T1.3 传入 2026-02 时归属月继承', p.data.targetMonth === '2026-02', p.data.targetMonth);
  check('T1.4 继承上月时 isBackfill=true', p.data.isBackfill === true);

  // 3) 传未来月 → 必须拒绝，回退本月
  p = makePage({});
  p.onLoad({ month: '2026-05' });
  check('T1.5 未来月被拒绝并回退本月', p.data.targetMonth === '2026-03', p.data.targetMonth);

  // 4) 超出 12 个月回溯上限 → 回退本月
  p = makePage({});
  p.onLoad({ month: '2024-01' });
  check('T1.6 超出 12 个月上限被拒绝', p.data.targetMonth === '2026-03', p.data.targetMonth);

  // 5) 恰好 12 个月前 → 允许
  p = makePage({});
  p.onLoad({ month: '2025-03' });
  check('T1.7 恰好 12 个月前允许', p.data.targetMonth === '2025-03', p.data.targetMonth);

  // 6) 非法格式 → 回退本月
  p = makePage({});
  p.onLoad({ month: '2026-3' });
  check('T1.8 未补零的非法格式被拒绝', p.data.targetMonth === '2026-03', p.data.targetMonth);

  // 7) 编辑模式带 id → 不继承 query 月，稍后由 loadOrder 用订单自己 month 覆盖
  p = makePage({});
  p.onLoad({ id: 'order1', month: '2026-02' });
  check('T1.9 编辑模式仍先按 query 初始化（随后被订单 month 覆盖）', p.data.targetMonth === '2026-02', p.data.targetMonth);
  check('T1.10 编辑模式 isEdit=true', p.data.isEdit === true);
  unfreezeToday();
}

// ============ T2 pickTargetMonth 范围校验 ============
group('T2 pickTargetMonth 范围校验');
{
  freezeToday(2026, 3);
  const p = makePage({ targetMonth: '2026-03', todayMonth: '2026-03', minMonth: '2025-03', isBackfill: false });
  let before = toasts.length;
  p.pickTargetMonth({ detail: { value: '2026-04' } });
  check('T2.1 未来月被拦截且不改值', p.data.targetMonth === '2026-03', p.data.targetMonth);
  check('T2.2 未来月有提示', toasts.length > before && /未来/.test(toasts[toasts.length - 1]), toasts[toasts.length - 1]);

  before = toasts.length;
  p.pickTargetMonth({ detail: { value: '2025-02' } });
  check('T2.3 超 12 个月被拦截', p.data.targetMonth === '2026-03', p.data.targetMonth);
  check('T2.4 超范围有提示', toasts.length > before && /12/.test(toasts[toasts.length - 1]), toasts[toasts.length - 1]);

  p.pickTargetMonth({ detail: { value: '2026-01' } });
  check('T2.5 合法补录月被接受', p.data.targetMonth === '2026-01', p.data.targetMonth);
  check('T2.6 接受后 isBackfill=true', p.data.isBackfill === true);

  p.pickTargetMonth({ detail: { value: '2026-03' } });
  check('T2.7 选回本月 isBackfill=false', p.data.isBackfill === false);

  // 非法输入必须原样忽略
  const keep = p.data.targetMonth;
  p.pickTargetMonth({ detail: { value: '' } });
  check('T2.8 空值被忽略', p.data.targetMonth === keep);
  p.pickTargetMonth({});
  check('T2.9 缺参数不崩且不改值', p.data.targetMonth === keep);
  unfreezeToday();
}

// ============ T3 目标月已有单据 → 提示但不拦 ============
async function runMonthOccupiedTests() {
  group('T3 已核算提示');
  freezeToday(2026, 3);
  countResult = 7;
  const p = makePage({ targetMonth: '2026-02', todayMonth: '2026-03', minMonth: '2025-03' });
  await p._checkMonthOccupied('2026-02');
  check('T3.1 该月有单据时给出提示', /已有 7 张/.test(p.data.monthSettledHint || ''), p.data.monthSettledHint);
  check('T3.2 提示不影响 isBackfill 等状态', p.data.targetMonth === '2026-02');

  countResult = 0;
  const p2 = makePage({ targetMonth: '2026-02', todayMonth: '2026-03', minMonth: '2025-03' });
  await p2._checkMonthOccupied('2026-02');
  check('T3.3 该月无单据时不提示', !p2.data.monthSettledHint, p2.data.monthSettledHint);

  // 查询失败必须静默放行（expected 的 console.warn 属正常路径，这里临时静音避免噪声）
  const p3 = makePage({ targetMonth: '2026-02', todayMonth: '2026-03', minMonth: '2025-03' });
  const badDb = appStub.globalData.db;
  appStub.globalData.db = { collection() { return { where() { return { async count() { throw new Error('network'); } }; } }; } };
  const realWarn = console.warn;
  console.warn = () => {};
  await p3._checkMonthOccupied('2026-02');
  console.warn = realWarn;
  check('T3.4 查询失败时不抛错、不设提示', !p3.data.monthSettledHint);
  appStub.globalData.db = badDb;
  unfreezeToday();
}

// ============ T4 保存：month 与 createDate 分离 ============
function baseForm() {
  return {
    companyId: 'c1',
    templateId: 'tpl1',
    styleNumber: 'FRT0769',
    companyUnitPrice: 12,
    items: [{ garment: '上衣', color: '红', quantity: 100 }]
  };
}

async function runSaveTests() {
  await runMonthOccupiedTests();

  group('T4 保存写库：归属月 vs 录入时间');
  {
    freezeToday(2026, 3);
    addedDocs = [];
    const p = makePage({
      isEdit: false,
      orderId: '',
      form: baseForm(),
      totalQuantity: 100,
      imageList: [],
      allTemplates: [{ _id: 'tpl1', processes: [{ name: '裁剪' }] }],
      targetMonth: '2026-01',
      todayMonth: '2026-03',
      minMonth: '2025-03',
      isBackfill: true
    });
    const nowBefore = Date.now();
    const ok = await p.persistOrder();
    check('T4.1 保存成功', ok === true, ok);
    const doc = addedDocs.find(d => d.collection === 'production_orders');
    check('T4.2 写入 production_orders', !!doc);
    check('T4.3 month = 用户选的补录月 2026-01', doc && doc.data.month === '2026-01', doc && doc.data.month);
    check('T4.4 isBackfill = true', doc && doc.data.isBackfill === true, doc && doc.data.isBackfill);
    check('T4.5 createDate 是当前时刻（不与 month 联动）',
      !!doc && doc.data.createDate instanceof RealDate && Math.abs(doc.data.createDate.getTime() - nowBefore) < 5000,
      doc && doc.data.createDate);
    check('T4.6 createDate 的月份是本月而非补录月',
      !!doc && doc.data.createDate.getMonth() === 2, doc && doc.data.createDate && doc.data.createDate.getMonth());

    // 本月录入 → isBackfill 必须为 false
    addedDocs = [];
    const p2 = makePage({
      isEdit: false, orderId: '', form: baseForm(), totalQuantity: 100, imageList: [],
      allTemplates: [{ _id: 'tpl1', processes: [] }],
      targetMonth: '2026-03', todayMonth: '2026-03', minMonth: '2025-03', isBackfill: false
    });
    await p2.persistOrder();
    const doc2 = addedDocs.find(d => d.collection === 'production_orders');
    check('T4.7 本月录入 month=2026-03', doc2 && doc2.data.month === '2026-03', doc2 && doc2.data.month);
    check('T4.8 本月录入 isBackfill=false', doc2 && doc2.data.isBackfill === false, doc2 && doc2.data.isBackfill);

    // targetMonth 非法时回退当前月（不让脏值写进库）
    addedDocs = [];
    const p3 = makePage({
      isEdit: false, orderId: '', form: baseForm(), totalQuantity: 100, imageList: [],
      allTemplates: [{ _id: 'tpl1', processes: [] }],
      targetMonth: 'bad-value', todayMonth: '2026-03', minMonth: '2025-03'
    });
    await p3.persistOrder();
    const doc3 = addedDocs.find(d => d.collection === 'production_orders');
    check('T4.9 非法 targetMonth 回退当前月', doc3 && doc3.data.month === '2026-03', doc3 && doc3.data.month);
    unfreezeToday();
  }

  // ============ T5 saveOrder 归属月校验 ============
  group('T5 saveOrder 前置校验');
  {
    freezeToday(2026, 3);
    let called = 0;
    const mk = (extra) => {
      const p = makePage(Object.assign({
        isEdit: false, orderId: '', form: baseForm(), totalQuantity: 100, imageList: ['cloud://fake.png'],
        todayMonth: '2026-03', minMonth: '2025-03', targetMonth: '2026-03',
        duplicateRange: 'month', companies: [], styleNoHint: ''
      }, extra));
      p._finalizeSave = async () => { called++; return true; };
      return p;
    };

    let before = toasts.length;
    let p = mk({ targetMonth: '2026-04' });
    await p.saveOrder();
    check('T5.1 未来归属月被拦在保存前', called === 0);
    check('T5.2 未来月提示正确', toasts.length > before && /未来/.test(toasts[toasts.length - 1]), toasts[toasts.length - 1]);

    before = toasts.length;
    p = mk({ targetMonth: '2025-02' });
    await p.saveOrder();
    check('T5.3 超 12 个月被拦在保存前', called === 0);

    p = mk({ targetMonth: '' });
    await p.saveOrder();
    check('T5.4 空归属月被拦在保存前', called === 0);

    p = mk({ targetMonth: '2026-02' });
    await p.saveOrder();
    check('T5.5 合法补录月放行到 _finalizeSave', called === 1, called);

    // 编辑模式不校验归属月（不允许移动已有工单的月份）
    p = mk({ isEdit: true, orderId: 'o1', targetMonth: 'bad' });
    await p.saveOrder();
    check('T5.6 编辑模式跳过归属月校验', called === 2, called);
    unfreezeToday();
  }

  // ============ T6 查重跟随归属月 ============
  group('T6 查重跟随归属月');
  {
    freezeToday(2026, 3);
    const seen = [];
    const origin = dbUtils.checkDuplicateStyleNo;
    dbUtils.checkDuplicateStyleNo = async (styleNo, range, companies, exclude, targetMonth) => {
      seen.push({ styleNo, range, exclude, targetMonth });
      return [];
    };
    const p = makePage({
      isEdit: false, orderId: '', form: baseForm(), totalQuantity: 100,
      duplicateRange: 'month', companies: [], targetMonth: '2026-01', todayMonth: '2026-03'
    });
    await p.checkDuplicate('FRT0769', false, null);
    check('T6.1 查重透传归属月', seen.length === 1 && seen[0].targetMonth === '2026-01', seen[0] && seen[0].targetMonth);
    check('T6.2 查重范围仍是 month', seen[0] && seen[0].range === 'month');
    dbUtils.checkDuplicateStyleNo = origin;
    unfreezeToday();
  }

  // ============ T7 草稿往返保留归属月 ============
  group('T7 草稿往返');
  {
    freezeToday(2026, 3);
    const draft = {
      form: baseForm(), companyIndex: -1, companyName: '', templateIndex: -1, templateName: '',
      templateKeyword: '', imageList: [], totalQuantity: 100, targetMonth: '2026-01'
    };
    const p = makePage({ targetMonth: '2026-03', todayMonth: '2026-03', minMonth: '2025-03', isBackfill: false, companies: [], allTemplates: [] });
    await p._restoreDraft(draft);
    check('T7.1 恢复草稿时带回归属月', p.data.targetMonth === '2026-01', p.data.targetMonth);
    check('T7.2 恢复补录月后 isBackfill=true', p.data.isBackfill === true);

    // 草稿月份越界（存档后过了一个月）→ 回退本次默认月
    const p2 = makePage({ targetMonth: '2026-03', todayMonth: '2026-03', minMonth: '2025-03', companies: [], allTemplates: [] });
    await p2._restoreDraft(Object.assign({}, draft, { targetMonth: '2024-01' }));
    check('T7.3 越界草稿月份回退本次默认月', p2.data.targetMonth === '2026-03', p2.data.targetMonth);

    // 旧草稿没有 targetMonth 字段 → 保留本次默认值，不写成空
    const p3 = makePage({ targetMonth: '2026-02', todayMonth: '2026-03', minMonth: '2025-03', companies: [], allTemplates: [] });
    await p3._restoreDraft(Object.assign({}, draft, { targetMonth: undefined }));
    check('T7.4 旧草稿缺字段时保留默认月', p3.data.targetMonth === '2026-02', p3.data.targetMonth);
    unfreezeToday();
  }

  // ============ T8 列表页 monthKey 优先取 month 字段 ============
  group('T8 列表页归属月口径');
  {
    require(path.join(__dirname, '..', 'components', 'index-page', 'index-page.js'));
    const comp = Object.assign({}, compCfg.methods);
    comp.data = { activeMonth: '2026-01' };
    comp.setData = function (patch) { Object.keys(patch || {}).forEach(k => { this.data[k] = patch[k]; }); };
    comp._refreshGrouped = function () {};
    comp._allOrders = [];

    // 补录单：month 是上月，createDate 是今天 → 必须落在上月
    comp._applyHomeData([
      { _id: 'a', styleNumber: 'S1', createDate: new Date(2026, 2, 15), month: '2026-01', totalQuantity: 10, isBackfill: true }
    ], []);
    check('T8.1 补录单按 month 归到上月', comp._allOrders[0].monthKey === '2026-01', comp._allOrders[0].monthKey);
    check('T8.2 补录标记透出到视图', comp._allOrders[0].isBackfill === true);

    // 老数据没有 month 字段 → 回退 createDate 派生，行为不变
    comp._applyHomeData([
      { _id: 'b', styleNumber: 'S2', createDate: new Date(2026, 2, 20), totalQuantity: 10 }
    ], []);
    check('T8.3 缺 month 老单回退 createDate', comp._allOrders[0].monthKey === '2026-03', comp._allOrders[0].monthKey);
    check('T8.4 缺 isBackfill 视为非补录', comp._allOrders[0].isBackfill === false);

    // month 格式非法 → 同样回退 createDate
    comp._applyHomeData([
      { _id: 'c', styleNumber: 'S3', createDate: new Date(2026, 1, 5), month: '2026-2' }
    ], []);
    check('T8.5 非法 month 回退 createDate', comp._allOrders[0].monthKey === '2026-02', comp._allOrders[0].monthKey);

    // createDate 缺失且 month 缺失 → 空串，不会渲染出 NaN 分组
    comp._applyHomeData([{ _id: 'd', styleNumber: 'S4' }], []);
    check('T8.6 两者都缺时 monthKey 为空', comp._allOrders[0].monthKey === '');

    // 公司名映射仍然生效
    comp._applyHomeData([{ _id: 'e', styleNumber: 'S5', companyId: 'c9', createDate: new Date(2026, 2, 1), month: '2026-03' }], [{ _id: 'c9', name: '甲公司' }]);
    check('T8.7 公司名映射未受影响', comp._allOrders[0].companyName === '甲公司', comp._allOrders[0].companyName);

    // createOrder 带上当前筛选月
    const nav = [];
    global.wx.navigateTo = (opt) => { nav.push(opt.url); };
    comp.data.activeMonth = '2026-01';
    comp.createOrder();
    check('T8.8 新建入口携带筛选月', nav[0] === '/pages/order-edit/order-edit?month=2026-01', nav[0]);

    comp.data.activeMonth = '';
    comp.createOrder();
    check('T8.9 筛选月为空时不带参数', nav[1] === '/pages/order-edit/order-edit', nav[1]);
  }

  // ============ T9 编辑模式：归属月只读、不写回 ============
  group('T9 编辑模式不改归属月');
  {
    freezeToday(2026, 3);
    addedDocs = [];
    let patched = null;
    docOverride = { _id: 'o1', _version: 3, styleNumber: 'FRT0769', items: [], totalQuantity: 100 };
    const originUpdate = dbUtils.updateWithVersion;
    dbUtils.updateWithVersion = async (coll, id, ver, patch) => { patched = { coll, id, ver, patch }; return {}; };
    const p = makePage({
      isEdit: true, orderId: 'o1', form: baseForm(), totalQuantity: 100, imageList: [],
      loadedVersion: 3, allTemplates: [],
      targetMonth: '2026-01', todayMonth: '2026-03', minMonth: '2025-03'
    });
    // 编辑模式下 local 假库返回 null 会让工票一致性检查通过，直接看提交载荷
    const ok = await p.persistOrder();
    check('T9.1 编辑保存成功', ok === true, ok);
    check('T9.2 走 update 而不是 add', !!patched && addedDocs.length === 0);
    check('T9.3 提交载荷不含 month（不会移动归属月）', !!patched && !('month' in patched.patch), patched && Object.keys(patched.patch).join(','));
    check('T9.4 提交载荷不含 isBackfill', !!patched && !('isBackfill' in patched.patch));
    check('T9.5 提交载荷不含 createDate', !!patched && !('createDate' in patched.patch));
    dbUtils.updateWithVersion = originUpdate;
    docOverride = null;
    unfreezeToday();
  }

  // ============ 汇总 ============
  console.log('');
  console.log(`合计 ${passed} 通过 ${failed} 失败`);
  process.exit(failed ? 1 : 0);
}

runSaveTests().catch(e => {
  console.log('  FAIL 未捕获异常 — ' + (e && e.stack || e));
  failed++;
  console.log('');
  console.log(`合计 ${passed} 通过 ${failed} 失败`);
  process.exit(1);
});
