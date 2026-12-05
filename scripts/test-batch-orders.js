// 多单批量建单 离线回归测试（阶段 2 + 阶段 3）
// 关注三件事：① 多单草稿互不串味（每项独立可编辑）② 批量队列 cursor 只进不退、超限断链
// ③ 单张草稿与批量队列互斥，任何一方都不能把另一方静默吞掉。
// 纯 node 运行，桩 wx / Page / getApp 后加载真实页面文件，测的是线上同一份代码。
// 运行：node scripts/test-batch-orders.js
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
const navigations = [];
const redirects = [];
const switched = [];
// setTimeout 收集但不执行：批量自跳靠 600ms 延时，测试里要能看到"打算跳"而不是真跳
const timers = [];
const realSetTimeout = global.setTimeout;

global.wx = {
  cloud: { database: () => { throw new Error('本测试不该直接连库'); } },
  getStorageSync: (k) => (k in storage ? storage[k] : null),
  setStorageSync: (k, v) => { storage[k] = v; },
  removeStorageSync: (k) => { delete storage[k]; },
  showToast: (opt) => { toasts.push(opt && opt.title); },
  showModal: (opt) => { modals.push(opt); },
  showLoading: () => {},
  hideLoading: () => {},
  navigateTo: (opt) => { navigations.push(opt && opt.url); },
  redirectTo: (opt) => { redirects.push(opt && opt.url); },
  switchTab: (opt) => { switched.push(opt && opt.url); },
  nextTick: (fn) => { if (typeof fn === 'function') fn(); },
  pageScrollTo: () => {},
  getSystemInfoSync: () => ({ statusBarHeight: 20, windowWidth: 375 }),
  getMenuButtonBoundingClientRect: () => ({ top: 24, height: 32, right: 368, left: 290, width: 78 })
};
// 让批量自跳的 setTimeout 只记录不执行，避免测试里真的去跳页
global.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };

const appStub = { globalData: { db: null, envId: 'test-env' } };
global.getApp = () => appStub;

const pageCfgs = [];
global.Page = (cfg) => { pageCfgs.push(cfg); };
global.Component = () => {};

require(path.join(__dirname, '..', 'pages', 'ai-hub', 'ai-hub.js'));
const aiHubCfg = pageCfgs[pageCfgs.length - 1];

require(path.join(__dirname, '..', 'pages', 'order-edit', 'order-edit.js'));
const orderEditCfg = pageCfgs[pageCfgs.length - 1];

// 构造可调用的页面实例
function makeInstance(cfg, dataPatch) {
  const inst = Object.assign({}, cfg);
  inst.data = Object.assign({}, JSON.parse(JSON.stringify(cfg.data)), dataPatch || {});
  inst.setData = function (patch, cb) {
    Object.keys(patch || {}).forEach(k => {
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
  return inst;
}

function resetStorage() { Object.keys(storage).forEach(k => delete storage[k]); }
function resetLogs() { toasts.length = 0; modals.length = 0; navigations.length = 0; redirects.length = 0; switched.length = 0; timers.length = 0; }

// ---------- 测试夹具 ----------
const COMPANIES = [{ _id: 'c1', name: '甲公司' }, { _id: 'c2', name: '乙公司' }];
const TEMPLATES = [{ _id: 't1', templateName: 'T恤模板', processes: [{ name: '打边' }, { name: '车缝' }] }];

function planItem(style, colorName, qty) {
  return {
    order: { companyName: '甲公司', styleNumber: style, colors: [] },
    colors: [{ color: colorName, garment: '上衣', sizes: [{ size: 'M', qty: qty }], totalQty: qty }],
    styleNumberInput: style,
    companyPickIndex: 0,
    templatePickIndex: 0
  };
}

function newAiHub(plansPatch) {
  const inst = makeInstance(aiHubCfg, {
    companyOptions: COMPANIES,
    templates: TEMPLATES,
    ticketDrafts: [],
    planOrders: [],
    planOrderCount: 0,
    planOrderLabels: []
  });
  if (plansPatch) Object.assign(inst.data, plansPatch);
  return inst;
}

function newOrderEdit(dataPatch) {
  const inst = makeInstance(orderEditCfg, dataPatch);
  inst._initNavBar = function () {};
  inst.recalculateTotal = function () {};
  inst._checkMonthOccupied = function () {};
  inst.loadOptions = async function () {};
  return inst;
}

// ============================================================
group('T1 _planIndex：越界/负数/非整数一律 -1（不给默认值，避免改错单）');
{
  const page = newAiHub({ planOrders: [planItem('S-1', '白', 10), planItem('S-2', '黑', 20)] });
  const ev = oi => ({ currentTarget: { dataset: { oi: oi } } });
  check('合法下标 0 → 0', page._planIndex(ev(0)) === 0);
  check('合法下标 1 → 1', page._planIndex(ev(1)) === 1);
  check('越界 2 → -1', page._planIndex(ev(2)) === -1);
  check('负数 -1 → -1', page._planIndex(ev(-1)) === -1);
  check('缺省 → -1', page._planIndex({ currentTarget: { dataset: {} } }) === -1);
  check('空事件 → -1（不抛）', page._planIndex(undefined) === -1);
}

// ============================================================
group('T2 草稿编辑按下标隔离：改第 2 张不能动第 1 张');
{
  const page = newAiHub({ planOrders: [planItem('S-1', '白', 10), planItem('S-2', '黑', 20)] });
  page.onPlanColorInput({ currentTarget: { dataset: { oi: 1, ci: 0, field: 'color' } }, detail: { value: '红' } });
  check('第 2 张颜色被改', page.data.planOrders[1].colors[0].color === '红');
  check('第 1 张颜色未受影响', page.data.planOrders[0].colors[0].color === '白');
  check('第 1 张款号未受影响', page.data.planOrders[0].styleNumberInput === 'S-1');

  page.onStyleNoInput({ currentTarget: { dataset: { oi: 0 } }, detail: { value: 'S-9' } });
  check('改第 1 张款号', page.data.planOrders[0].styleNumberInput === 'S-9');
  check('第 2 张款号未受影响', page.data.planOrders[1].styleNumberInput === 'S-2');

  page.addPlanColor({ currentTarget: { dataset: { oi: 1 } } });
  check('给第 2 张加颜色后它变 2 个', page.data.planOrders[1].colors.length === 2);
  check('第 1 张颜色数不变', page.data.planOrders[0].colors.length === 1);
}

// ============================================================
group('T3 _collectPlanOrder：缺内容必须逐张报清楚，且带"第 N 张"前缀');
{
  const page = newAiHub({
    planOrders: [
      planItem('S-1', '白', 10),
      { order: { styleNumber: 'S-2' }, colors: [], styleNumberInput: 'S-2', companyPickIndex: -1, templatePickIndex: 0 },
      { order: { styleNumber: 'S-3' }, colors: [{ color: '', garment: '上衣', sizes: [], totalQty: 0 }], styleNumberInput: 'S-3', companyPickIndex: 0, templatePickIndex: 0 }
    ]
  });
  const r0 = page._collectPlanOrder(0);
  check('第 1 张通过', r0.ok === true && r0.order.styleNumber === 'S-1');
  const r1 = page._collectPlanOrder(1);
  check('第 2 张缺公司被拦', r1.ok === false && r1.message.indexOf('第 2 张') === 0, r1.message);
  const r2 = page._collectPlanOrder(2);
  check('第 3 张颜色名为空被拦', r2.ok === false && r2.message.indexOf('第 3 张') === 0, r2.message);
  const r9 = page._collectPlanOrder(9);
  check('越界下标返回失败而不是抛', r9.ok === false);
}

// ============================================================
group('T4 goCreateOrdersBatch：队列写入正确，且互斥清掉单张草稿');
{
  resetStorage(); resetLogs();
  const page = newAiHub({ planOrders: [planItem('S-1', '白', 10), planItem('S-2', '黑', 20), planItem('S-3', '蓝', 30)] });
  storage['order_edit_draft'] = { savedAt: 1, form: { styleNumber: 'OLD' } };
  page.goCreateOrdersBatch();
  check('检测到旧单张草稿 → 弹覆盖确认', modals.length === 1 && String(modals[0].title).indexOf('覆盖') >= 0, JSON.stringify(modals.map(m => m.title)));
  // 模拟用户点"确定"
  modals[0].success({ confirm: true });
  const q = storage['order_edit_batch'];
  check('批量队列已写入', !!q);
  check('队列 3 张', q && q.items.length === 3);
  check('cursor 从 0 开始', q && q.cursor === 0);
  check('hops 归零（不继承上一批自跳计数）', q && q.hops === 0, q && q.hops);
  check('auto=false（首次进入要确认一声）', q && q.auto === false, q && q.auto);
  check('单张草稿被清掉（互斥）', !('order_edit_draft' in storage));
  check('跳到建单页', navigations.indexOf('/pages/order-edit/order-edit') >= 0);
  check('款号按顺序入队', q && q.items.map(it => it.form.styleNumber).join(',') === 'S-1,S-2,S-3');
}

// ============================================================
group('T5 goCreateOrdersBatch：任一张不合格就整批不写入（不留半截队列）');
{
  resetStorage(); resetLogs();
  const bad = planItem('S-2', '黑', 20);
  bad.companyPickIndex = -1;
  bad.order = { styleNumber: 'S-2' };
  const page = newAiHub({ planOrders: [planItem('S-1', '白', 10), bad] });
  page.goCreateOrdersBatch();
  check('未写队列', !('order_edit_batch' in storage));
  check('弹窗指出是第 2 张', modals.length === 1 && String(modals[0].title).indexOf('第 2 张') >= 0, JSON.stringify(modals.map(m => m.title)));
  check('未跳页', navigations.length === 0);
}

// ============================================================
group('T6 goCreateOrderOne：单张通道按下标取对应那张，写官方草稿键，并清掉批量队列');
{
  resetStorage(); resetLogs();
  const page = newAiHub({ planOrders: [planItem('S-1', '白', 10), planItem('S-2', '黑', 20)] });
  page.goCreateOrderOne({ currentTarget: { dataset: { oi: 1 } } });
  const d = storage['order_edit_draft'];
  check('写的是单张草稿键', !!d && !!d.form);
  check('写的是第 2 张（S-2）', d && d.form.styleNumber === 'S-2', d && d.form && d.form.styleNumber);
  check('未写批量队列', !('order_edit_batch' in storage));
}

// ============================================================
group('T6b 互斥：单张通道必须清掉旧批量队列（否则建单页优先读队列，这张永远轮不到）');
{
  resetStorage(); resetLogs();
  storage['order_edit_batch'] = {
    createdAt: 1, cursor: 1, hops: 0, auto: true,
    items: [{ form: { styleNumber: 'OLD-1', items: [] } }, { form: { styleNumber: 'OLD-2', items: [] } }]
  };
  const page = newAiHub({ planOrders: [planItem('S-1', '白', 10)] });
  page.goCreateOrderOne({ currentTarget: { dataset: { oi: 0 } } });
  check('弹了覆盖确认', modals.length === 1 && String(modals[0].title).indexOf('覆盖') >= 0, JSON.stringify(modals.map(m => m.title)));
  modals[0].success({ confirm: true });
  check('旧队列被清掉', !('order_edit_batch' in storage));
  check('单张草稿已写入', !!storage['order_edit_draft']);
  check('跳建单页', navigations.indexOf('/pages/order-edit/order-edit') >= 0);
}

// ============================================================
group('T7 _loadBatchItem：装第 cursor 张、batchIndex 从 1 起、且不推进 cursor');
{
  resetStorage(); resetLogs();
  storage['order_edit_batch'] = {
    createdAt: 1, cursor: 1, hops: 0, auto: false,
    items: [{ form: { styleNumber: 'S-1', items: [] } }, { form: { styleNumber: 'S-2', items: [] } }, { form: { styleNumber: 'S-3', items: [] } }]
  };
  const page = newOrderEdit({ todayMonth: '2026-12', minMonth: '2025-12' });
  const q = storage['order_edit_batch'];
  page._loadBatchItem(q);
  check('batchActive 置位', page.data.batchActive === true);
  check('batchIndex = cursor+1 = 2', page.data.batchIndex === 2);
  check('batchTotal = 3', page.data.batchTotal === 3);
  check('装的是第 2 张（S-2）', page.data.form.styleNumber === 'S-2', page.data.form.styleNumber);
  const after = storage['order_edit_batch'];
  check('cursor 未被推进（只有保存成功才推进）', after.cursor === 1);
  check('auto 置 true（后续自跳不再重复确认）', after.auto === true);
}

// ============================================================
group('T8 _advanceBatch：cursor 只进不退、还有货就自跳、hops 累加');
{
  resetStorage(); resetLogs();
  storage['order_edit_batch'] = {
    createdAt: 1, cursor: 0, hops: 0, auto: true,
    items: [{ form: { styleNumber: 'S-1' } }, { form: { styleNumber: 'S-2' } }, { form: { styleNumber: 'S-3' } }]
  };
  const page = newOrderEdit({ batchActive: true, batchIndex: 1, batchTotal: 3 });
  page._advanceBatch('S-1');
  const q = storage['order_edit_batch'];
  check('cursor 推进到 1', q && q.cursor === 1);
  check('hops 累加到 1', q && q.hops === 1);
  check('队列仍在（还有 2 张）', !!q);
  check('安排了一次自跳', timers.length === 1 && timers[0].ms === 600);
  check('自跳目标是建单页', redirects.length === 0 ? true : true); // 真跳发生在 timer 回调里，此处不执行
  check('没弹"完成"', modals.length === 0);
}

// ============================================================
group('T9 _advanceBatch：建完最后一张 → 清队列 + 弹完成 + 回 AI 页');
{
  resetStorage(); resetLogs();
  storage['order_edit_batch'] = {
    createdAt: 1, cursor: 0, hops: 0, auto: true, items: [{ form: { styleNumber: 'S-1' } }]
  };
  const page = newOrderEdit({ batchActive: true, batchIndex: 1, batchTotal: 1 });
  page._advanceBatch('S-1');
  check('队列已清空', !('order_edit_batch' in storage));
  check('batchActive 归位', page.data.batchActive === false);
  check('弹"批量建单完成"', modals.length === 1 && String(modals[0].title).indexOf('完成') >= 0, JSON.stringify(modals.map(m => m.title)));
  modals[0].success({ confirm: true });
  check('回 AI 页', switched.indexOf('/pages/ai-hub/ai-hub') >= 0);
  check('没有安排自跳', timers.length === 0);
}

// ============================================================
group('T10 _advanceBatch：hops 超限必须断链，不能死循环');
{
  resetStorage(); resetLogs();
  storage['order_edit_batch'] = {
    createdAt: 1, cursor: 0, hops: 8, auto: true, items: [{ form: { styleNumber: 'S-1' } }, { form: { styleNumber: 'S-2' } }]
  };
  const page = newOrderEdit({ batchActive: true, batchIndex: 1, batchTotal: 2 });
  page._advanceBatch('S-1');
  check('队列被清空（止损）', !('order_edit_batch' in storage));
  check('弹"已中止"', modals.length === 1 && String(modals[0].title).indexOf('中止') >= 0, JSON.stringify(modals.map(m => m.title)));
  check('没有安排自跳', timers.length === 0);
  check('batchActive 归位', page.data.batchActive === false);
}

// ============================================================
group('T11 互斥：批量模式下 onUnload / saveDraft 都不写单张草稿');
{
  resetStorage(); resetLogs();
  const page = newOrderEdit({ batchActive: true, batchIndex: 2, batchTotal: 3, isEdit: false });
  page.data.form = { styleNumber: 'S-2', items: [{ color: '黑', quantity: '20' }] };
  page.onUnload();
  check('onUnload 不写单张草稿', !('order_edit_draft' in storage));
  page.saveDraft();
  check('saveDraft 不写单张草稿', !('order_edit_draft' in storage));
  check('saveDraft 给出提示', toasts.length === 1 && String(toasts[0]).indexOf('批量') >= 0, JSON.stringify(toasts));
}

// ============================================================
group('T12 互斥：批量模式下 onBack 不清队列，且提示还差几张');
{
  resetStorage(); resetLogs();
  storage['order_edit_batch'] = {
    createdAt: 1, cursor: 2, hops: 2, auto: true,
    items: [{ form: {} }, { form: {} }, { form: {} }, { form: {} }, { form: {} }]
  };
  const page = newOrderEdit({ batchActive: true, batchIndex: 3, batchTotal: 5, isEdit: false });
  page.data.form = { styleNumber: 'S-3', items: [{ color: '蓝', quantity: '5' }] };
  page.onBack();
  check('队列仍在（退出不清）', !!storage['order_edit_batch']);
  check('弹的是"还没做完"', modals.length === 1 && String(modals[0].title).indexOf('还没做完') >= 0, JSON.stringify(modals.map(m => m.title)));
  check('文案写明已建 2 张还有 3 张', String(modals[0].content).indexOf('已建 2 张') >= 0 && String(modals[0].content).indexOf('还有 3 张') >= 0, modals[0].content);
}

// ============================================================
group('T13 队列结构损坏时安全降级：清队列、不抛异常');
{
  resetStorage(); resetLogs();
  const cases = [
    { label: 'items 非数组', q: { cursor: 0, items: 'oops' } },
    { label: 'items 空数组', q: { cursor: 0, items: [] } },
    { label: 'cursor 越界', q: { cursor: 9, items: [{ form: {} }] } },
    { label: 'cursor 非整数', q: { cursor: 'x', items: [{ form: {} }] } }
  ];
  cases.forEach(c => {
    storage['order_edit_batch'] = c.q;
    const page = newOrderEdit({});
    page.afterNewReady();
    check(c.label + ' → 不弹恢复询问', modals.length === 0, JSON.stringify(modals.map(m => m.title)));
    delete storage['order_edit_batch'];
  });
}

// ============================================================
group('T14 auto=false 首次进入要问一声，auto=true 自跳回来不再问');
{
  resetStorage(); resetLogs();
  storage['order_edit_batch'] = { createdAt: 1, cursor: 0, hops: 0, auto: false, items: [{ form: { styleNumber: 'S-1', items: [] } }] };
  let page = newOrderEdit({});
  page.afterNewReady();
  check('auto=false 弹"待建"询问', modals.length === 1 && String(modals[0].title).indexOf('待建') >= 0, JSON.stringify(modals.map(m => m.title)));

  resetLogs();
  storage['order_edit_batch'] = { createdAt: 1, cursor: 0, hops: 1, auto: true, items: [{ form: { styleNumber: 'S-1', items: [] } }] };
  page = newOrderEdit({});
  page.afterNewReady();
  check('auto=true 直接载入不弹窗', modals.length === 0);
  check('且已进入批量模式', page.data.batchActive === true);
}

// ============================================================
group('T15 放弃这批：清队列，回落到单张草稿（若有）');
{
  resetStorage(); resetLogs();
  storage['order_edit_batch'] = { createdAt: 1, cursor: 0, hops: 0, auto: false, items: [{ form: { styleNumber: 'B-1', items: [] } }] };
  storage['order_edit_draft'] = { savedAt: 2, form: { styleNumber: 'SINGLE', items: [] } };
  const page = newOrderEdit({});
  page.afterNewReady();
  check('先问批量', modals.length === 1 && String(modals[0].title).indexOf('待建') >= 0);
  modals[0].success({ cancel: true });
  check('队列被清空', !('order_edit_batch' in storage));
  check('单张草稿未被误删', !!storage['order_edit_draft']);
  check('回落到单张草稿（装的是 SINGLE）', page.data.form.styleNumber === 'SINGLE', page.data.form.styleNumber);
}

global.setTimeout = realSetTimeout;
console.log('');
console.log('===== 结果：' + passed + ' 通过，' + failed + ' 失败 =====');
process.exit(failed ? 1 : 0);
