// P0 #2 离线回归测试：复用已作废的工票槽位时，createdAt 必须冻结（不能改成"现在"）。
// 做法：桩掉 wx-server-sdk（index.js 顶层 require 它），用内存假库模拟 cloud database，
// 然后调用真实的 workDetailService.main()，逐条断言库里最终状态与 update 载荷。
// 运行：node scripts/test-p0-2.js
const path = require('path');
const Module = require('module');

// ---------- 内存假库 ----------
// 三个集合各自一个 Map：_id -> doc
const stores = {
  work_details: new Map(),
  production_orders: new Map(),
  revoke_logs: new Map()
};
let sdCounter = 0;          // db.serverDate() 每次返回递增标记，用来判断"有没有被重写"
let addCalls = [];          // 记录每次 add 的载荷
let updateCalls = [];       // 记录每次 update 的载荷
let logCounter = 0;

function clone(v) { return JSON.parse(JSON.stringify(v)); }

// where 条件匹配：支持 __neq / 普通等值
function matches(doc, cond) {
  return Object.keys(cond).every((k) => {
    const v = cond[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && '__neq' in v) return doc[k] !== v.__neq;
    if (v && typeof v === 'object' && !Array.isArray(v) && '__inc' in v) return true;
    if (v && typeof v === 'object' && !Array.isArray(v) && '__in' in v) return v.__in.indexOf(doc[k]) >= 0;
    return doc[k] === v;
  });
}

function applyData(doc, data) {
  Object.keys(data).forEach((k) => {
    const v = data[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && '__inc' in v) {
      doc[k] = (Number(doc[k]) || 0) + v.__inc;
    } else {
      doc[k] = v;
    }
  });
}

function makeDocApi(name, id) {
  return {
    get: async () => {
      const store = stores[name];
      if (!store.has(id)) {
        const err = new Error('document.get:fail document does not exist');
        err.errMsg = 'document.get:fail document does not exist';
        throw err;
      }
      return { data: clone(store.get(id)) };
    },
    update: async ({ data }) => {
      const store = stores[name];
      updateCalls.push({ collection: name, by: 'doc', id: id, data: clone(data) });
      if (!store.has(id)) return { stats: { updated: 0 } };
      applyData(store.get(id), data);
      return { stats: { updated: 1 } };
    },
    set: async ({ data }) => {
      stores[name].set(id, clone(data));
      return { stats: { created: 1 } };
    },
    remove: async () => {
      stores[name].delete(id);
      return { stats: { removed: 1 } };
    }
  };
}

function makeQueryApi(name, cond, limitN) {
  return {
    where: (c) => makeQueryApi(name, Object.assign({}, cond, c), limitN),
    orderBy: () => makeQueryApi(name, cond, limitN),
    limit: (n) => makeQueryApi(name, cond, n),
    get: async () => {
      const store = stores[name];
      const out = [];
      for (const doc of store.values()) {
        if (matches(doc, cond)) {
          out.push(clone(doc));
          if (limitN && out.length >= limitN) break;
        }
      }
      return { data: out };
    },
    count: async () => {
      let n = 0;
      for (const doc of stores[name].values()) if (matches(doc, cond)) n++;
      return { total: n };
    },
    update: async ({ data }) => {
      updateCalls.push({ collection: name, by: 'where', where: clone(cond), data: clone(data) });
      let n = 0;
      for (const doc of stores[name].values()) {
        if (matches(doc, cond)) { applyData(doc, data); n++; }
      }
      return { stats: { updated: n } };
    }
  };
}

function makeCollectionApi(name) {
  return {
    add: async ({ data }) => {
      addCalls.push({ collection: name, data: clone(data) });
      const store = stores[name];
      let id = data && data._id;
      if (id) {
        if (store.has(id)) {
          // 模拟主键冲突（真实云开发同此语义）
          const err = new Error('collection.add:fail duplicate key');
          err.errCode = -501001;
          err.errMsg = 'collection.add:fail duplicate key';
          throw err;
        }
      } else {
        id = name + '_auto_' + (++logCounter);
      }
      const doc = clone(data);
      doc._id = id;
      store.set(id, doc);
      return { _id: id };
    },
    doc: (id) => makeDocApi(name, id),
    where: (cond) => makeQueryApi(name, cond, 0),
    orderBy: () => makeQueryApi(name, {}, 0),
    limit: (n) => makeQueryApi(name, {}, n),
    get: async () => makeQueryApi(name, {}, 0).get()
  };
}

const command = {
  inc: (n) => ({ __inc: n }),
  neq: (v) => ({ __neq: v }),
  in: (arr) => ({ __in: arr }),
  gte: (v) => ({ __gte: v }),
  lte: (v) => ({ __lte: v }),
  eq: (v) => v
};

const fakeDb = {
  collection: (name) => {
    if (!stores[name]) stores[name] = new Map();
    return makeCollectionApi(name);
  },
  serverDate: () => ({ __sd: ++sdCounter }),
  command: command,
  runTransaction: async (fn) => fn({ collection: (name) => {
    if (!stores[name]) stores[name] = new Map();
    return makeCollectionApi(name);
  } })
};

const fakeCloud = {
  DYNAMIC_CURRENT_ENV: 'fake-env',
  init: () => {},
  database: () => fakeDb,
  getWXContext: () => ({ OPENID: 'test-openid' })
};

// ---------- 拦截 require ----------
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'wx-server-sdk') return fakeCloud;
  return origLoad.call(this, request, parent, isMain);
};
const svc = require(path.join(__dirname, '..', 'cloudfunctions', 'workDetailService', 'index.js'));
Module._load = origLoad;

// ---------- 断言框架 ----------
let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('  ✓ ' + label); }
  else { fail++; console.log('  ✗ ' + label + (extra ? '  → ' + extra : '')); }
}
function reset() {
  Object.keys(stores).forEach((k) => stores[k].clear());
  sdCounter = 0; addCalls = []; updateCalls = []; logCounter = 0;
}

// 造一条工票文档
function seedTicket(id, over) {
  const doc = Object.assign({
    _id: id,
    orderId: 'ORD1',
    processName: '打边',
    workerId: 'W1',
    workerName: '张三',
    garment: '上衣',
    color: '红',
    completedQuantity: 10,
    unitPrice: 2,
    subtotal: 20,
    sizeDetails: { S: 10 },
    isRevoked: false,
    revokeRecordId: '',
    _version: 0,
    createdAt: { __sd: -100 },   // 一个"很久以前"的标记
    updatedAt: { __sd: -100 }
  }, over || {});
  stores.work_details.set(id, doc);
  return doc;
}

function payload(over) {
  return Object.assign({
    orderId: 'ORD1',
    processName: '打边',
    workerId: 'W1',
    workerName: '张三',
    garment: '上衣',
    color: '红',
    completedQuantity: 10,
    unitPrice: 2,
    sizeDetails: { S: 10 }
  }, over || {});
}

async function run() {
  console.log('=== P0 #2 createdAt 冻结回归 ===\n');

  // T1 新建：add 载荷必须带 createdAt
  console.log('T1 全新记录 → add 带 createdAt');
  reset();
  let r = await svc.main({ action: 'add', data: payload() });
  ok(r && r.success === true, '返回 success');
  ok(addCalls.length === 1, 'add 调用一次', 'addCalls=' + addCalls.length);
  ok(!!addCalls[0].data.createdAt, 'add 载荷含 createdAt', JSON.stringify(addCalls[0].data));
  ok(updateCalls.length === 0, '没有走 update 复用分支');
  let stored = stores.work_details.get(r._id);
  ok(stored && stored.isRevoked === false, '库里 isRevoked=false');
  ok(stored && !!stored.createdAt, '库里 createdAt 有值');

  // T2 冲突且未作废 → 拒绝，不写库
  console.log('\nT2 同键已存在且未作废 → 拒绝');
  reset();
  const idA = 'ORD1_打边_W1_上衣_红';
  seedTicket(idA, { isRevoked: false });
  updateCalls = [];
  r = await svc.main({ action: 'add', data: payload() });
  ok(r && r.success === false, '返回 success=false');
  ok(r && r.duplicate === true, 'duplicate=true');
  ok(updateCalls.length === 0, '未执行任何 update', JSON.stringify(updateCalls));
  ok(stores.work_details.get(idA).createdAt.__sd === -100, '原 createdAt 未变');

  // T3 ★核心★ 同键已作废 → 复用槽位，createdAt 必须冻结
  console.log('\nT3 同键已作废 → 复用槽位，createdAt 冻结（核心）');
  reset();
  seedTicket(idA, { isRevoked: true, revokeRecordId: 'log_old', _version: 3 });
  const before = clone(stores.work_details.get(idA));
  r = await svc.main({ action: 'add', data: payload() });
  ok(r && r.success === true, '返回 success');
  ok(r && r._id === idA, '复用同一个 _id', r && r._id);
  const after = stores.work_details.get(idA);
  ok(after.createdAt.__sd === before.createdAt.__sd,
    '★ createdAt 冻结未漂移', 'before=' + before.createdAt.__sd + ' after=' + after.createdAt.__sd);
  ok(JSON.stringify(after.createdAt) === JSON.stringify(before.createdAt), 'createdAt 值完全相同');
  ok(after.isRevoked === false, 'isRevoked 复位为 false');
  ok(after.revokeRecordId === '', 'revokeRecordId 已清空');
  ok(after._version === before._version + 1, '_version 递增', before._version + ' → ' + after._version);
  ok(JSON.stringify(after.updatedAt) !== JSON.stringify(before.updatedAt), 'updatedAt 已刷新');

  // T4 复用槽位的 update 载荷不含 createdAt
  console.log('\nT4 复用槽位的 update 载荷不得包含 createdAt');
  const reuseUpdates = updateCalls.filter((c) => c.collection === 'work_details');
  ok(reuseUpdates.length === 1, 'work_details 只 update 一次', 'got=' + reuseUpdates.length);
  ok(reuseUpdates.length === 1 && !('createdAt' in reuseUpdates[0].data),
    'update 载荷无 createdAt 键', JSON.stringify(reuseUpdates[0] && reuseUpdates[0].data));

  // T5 编辑：身份键未变 → 就地更新，不动 createdAt
  console.log('\nT5 编辑-身份键未变 → 就地更新');
  reset();
  seedTicket(idA, { isRevoked: false, _version: 2 });
  const before5 = clone(stores.work_details.get(idA));
  updateCalls = []; addCalls = [];
  r = await svc.main({ action: 'edit', oldId: idA, expectedVersion: 2, data: payload({ completedQuantity: 12, sizeDetails: { S: 12 } }) });
  ok(r && r.success === true, '返回 success', JSON.stringify(r));
  const after5 = stores.work_details.get(idA);
  ok(after5.createdAt.__sd === before5.createdAt.__sd, 'createdAt 未变');
  ok(updateCalls.length === 1 && !('createdAt' in updateCalls[0].data), 'update 载荷无 createdAt');
  ok(after5.completedQuantity === 12, '数量已更新');

  // T6 ★核心★ 编辑-身份键变化且目标槽位已作废 → 目标 createdAt 冻结
  console.log('\nT6 编辑-换工人且目标槽位已作废 → 目标 createdAt 冻结（核心）');
  reset();
  const idOld = 'ORD1_打边_W1_上衣_红';
  const idNew = 'ORD1_打边_W2_上衣_红';
  seedTicket(idOld, { isRevoked: false, _version: 0 });
  seedTicket(idNew, { isRevoked: true, revokeRecordId: 'log_x', _version: 5, workerId: 'W2', workerName: '李四' });
  const targetBefore = clone(stores.work_details.get(idNew));
  updateCalls = []; addCalls = [];
  r = await svc.main({ action: 'edit', oldId: idOld, expectedVersion: 0, data: payload({ workerId: 'W2', workerName: '李四' }) });
  ok(r && r.success === true, '返回 success', JSON.stringify(r));
  ok(r && r._id === idNew, '新身份 = 目标槽位 _id', r && r._id);
  const targetAfter = stores.work_details.get(idNew);
  ok(targetAfter.createdAt.__sd === targetBefore.createdAt.__sd,
    '★ 目标槽位 createdAt 冻结未漂移', 'before=' + targetBefore.createdAt.__sd + ' after=' + targetAfter.createdAt.__sd);
  ok(targetAfter.isRevoked === false, '目标槽位已激活');
  ok(targetAfter.workerName === '李四', '内容已写入');
  ok(stores.work_details.get(idOld).isRevoked === true, '旧槽位已作废');
  const t6Updates = updateCalls.filter((c) => c.collection === 'work_details');
  ok(t6Updates.every((c) => !('createdAt' in c.data)), '所有 work_details update 载荷均无 createdAt',
    JSON.stringify(t6Updates.map((c) => Object.keys(c.data))));

  // T7 编辑-身份键变化且目标槽位不存在 → add 必须带 createdAt
  console.log('\nT7 编辑-换工人且目标槽位不存在 → add 带 createdAt');
  reset();
  seedTicket(idOld, { isRevoked: false, _version: 0 });
  updateCalls = []; addCalls = [];
  r = await svc.main({ action: 'edit', oldId: idOld, expectedVersion: 0, data: payload({ workerId: 'W3', workerName: '王五' }) });
  ok(r && r.success === true, '返回 success', JSON.stringify(r));
  const addW = addCalls.filter((c) => c.collection === 'work_details');
  ok(addW.length === 1, 'work_details add 一次', 'got=' + addW.length);
  ok(addW.length === 1 && !!addW[0].data.createdAt, 'add 载荷含 createdAt', JSON.stringify(addW[0] && Object.keys(addW[0].data)));
  const created = stores.work_details.get(r._id);
  ok(created && !!created.createdAt, '新记录 createdAt 有值');

  // T8 无尺码工票走 checkNoSizeLimit：订单额度仍按原逻辑
  console.log('\nT8 无尺码工票：额度校验不受本次改动影响');
  reset();
  stores.production_orders.set('ORD1', {
    _id: 'ORD1',
    items: [{ garment: '上衣', color: '红', quantity: 100 }]
  });
  r = await svc.main({ action: 'add', data: payload({ sizeDetails: null, completedQuantity: 30 }) });
  ok(r && r.success === true, '30 件在额度内 → success', JSON.stringify(r));
  r = await svc.main({ action: 'add', data: payload({ sizeDetails: null, completedQuantity: 80, workerId: 'W9', workerName: '赵六' }) });
  ok(r && r.success === false && r.code === 'OVER_LIMIT', '超额度 → OVER_LIMIT', JSON.stringify(r));

  // T9 复用槽位后 createdAt 仍早于 updatedAt（语义自洽）
  console.log('\nT9 复用后 createdAt 早于 updatedAt');
  reset();
  seedTicket(idA, { isRevoked: true, revokeRecordId: 'log_old', _version: 1 });
  await svc.main({ action: 'add', data: payload() });
  const doc9 = stores.work_details.get(idA);
  ok(doc9.createdAt.__sd < doc9.updatedAt.__sd, 'createdAt.__sd < updatedAt.__sd',
    doc9.createdAt.__sd + ' vs ' + doc9.updatedAt.__sd);

  console.log('\n=== 结果：' + pass + ' 通过，' + fail + ' 失败 ===');
  process.exit(fail ? 1 : 0);
}

run().catch((e) => {
  console.error('测试崩了：', e);
  process.exit(1);
});
