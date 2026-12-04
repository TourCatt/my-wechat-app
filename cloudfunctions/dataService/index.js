// 通用数据服务：服务端原子乐观锁更新/删除。
// 背景：小程序端的“读版本-比对-写回”三步之间存在竞态窗口（客户端不支持带条件的
// where().update()），两个并发编辑都会通过版本校验并互相覆盖。服务端支持
// where({ _id, _version }).update()，把版本比对放进更新条件里才是真正的原子乐观锁。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

// 管理员白名单：为空时不拦截（避免未配置时锁死业务）。
// 上线后请在云开发控制台查询各管理员的 openid 填入，即可拒绝非管理员调用。
const ADMIN_OPENIDS = [];

function isAdmin() {
  if (!ADMIN_OPENIDS.length) return true;
  const { OPENID } = cloud.getWXContext();
  return ADMIN_OPENIDS.includes(OPENID);
}

// 允许操作的集合白名单，防止任意集合读写
const ALLOWED_COLLECTIONS = [
  'production_orders', 'work_details', 'companies', 'workers',
  'template_library', 'misc_fees', 'monthly_notes', 'revoke_logs',
  'time_records', 'worker_allowances', 'allowance_presets'
];

// 与客户端 sanitizePatch 一致：剔除系统字段
function sanitizePatch(patch) {
  const out = {};
  Object.keys(patch || {}).forEach((key) => {
    if (key === '_id' || key === '_openid' || key === '_version' || key === '_updateTime') return;
    const value = patch[key];
    if (value === undefined) return;
    out[key] = value;
  });
  return out;
}

function conflict(message) {
  return { handled: true, success: false, code: 'CONFLICT', message: message || '数据已被其他用户修改，请刷新后重试' };
}

exports.main = async (event) => {
  if (!isAdmin()) return { handled: true, success: false, code: 'FORBIDDEN', message: '无权限操作' };

  const { action, collection, docId, expectedVersion, patch } = event || {};
  if (!ALLOWED_COLLECTIONS.includes(collection)) {
    return { handled: true, success: false, code: 'BAD_COLLECTION', message: '集合不在允许列表内: ' + collection };
  }
  if (!docId) return { handled: true, success: false, code: 'BAD_PARAM', message: '缺少文档 ID' };

  const expected = Number(expectedVersion || 0);

  // ====== 原子条件更新：仅当 _version 仍等于期望值时才写入 ======
  if (action === 'updateWithVersion') {
    // 先读一次用于区分“不存在”与“版本冲突”，并返回合并后的文档给客户端
    let current = null;
    try {
      const snap = await db.collection(collection).doc(docId).get();
      current = snap && snap.data;
    } catch (e) { /* 文档不存在 */ }
    if (!current) return { handled: true, success: false, code: 'NOT_FOUND', message: '记录不存在' };
    if (Number(current._version || 0) !== expected) return conflict();

    const data = { ...sanitizePatch(patch), _version: _.inc(1), updatedAt: db.serverDate() };
    // 老记录可能没有 _version 字段：版本检查已在上面 doc().get 完成，此时按 _id 更新即可，
    // inc 会把缺失的 _version 补成 1；若仍带 _version:0 条件会匹配不到、永久冲突
    const versionMissing = current._version === undefined || current._version === null;
    const updateCond = (versionMissing && expected === 0) ? { _id: docId } : { _id: docId, _version: expected };
    const upd = await db.collection(collection).where(updateCond).update({ data });
    if (!upd.stats || upd.stats.updated === 0) return conflict();

    const newVersion = Number(current._version || 0) + 1;
    return {
      handled: true,
      success: true,
      updated: upd.stats.updated,
      version: newVersion,
      data: { ...current, ...data, _version: newVersion }
    };
  }

  // ====== 原子条件删除 ======
  if (action === 'deleteWithVersion') {
    let current = null;
    try {
      const snap = await db.collection(collection).doc(docId).get();
      current = snap && snap.data;
    } catch (e) { /* 文档不存在 */ }
    if (!current) return { handled: true, success: false, code: 'NOT_FOUND', message: '文档不存在' };
    if (Number(current._version || 0) !== expected) return conflict();

    const versionMissingDel = current._version === undefined || current._version === null;
    const delCond = (versionMissingDel && expected === 0) ? { _id: docId } : { _id: docId, _version: expected };
    const del = await db.collection(collection).where(delCond).remove();
    if (!del.stats || del.stats.removed === 0) return conflict();
    return { handled: true, success: true, removed: del.stats.removed };
  }

  return { handled: true, success: false, code: 'BAD_ACTION', message: '未知操作类型: ' + action };
};
