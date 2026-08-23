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

// 工票唯一键：同订单 + 同工序 + 同工人 + 同款号 + 同颜色 只允许一条未作废记录。
// 用它生成确定性 _id，靠主键冲突实现原子防重（count 查重 + add 之间存在竞态窗口）。
function baseIdOf(d) {
  return [d.orderId, d.processName, d.workerId, d.garment, d.color].join('_');
}

// 字段白名单 + 类型/范围校验；subtotal 一律服务端计算，不信任客户端传值
function normalizeWorkDetail(data) {
  const d = data || {};
  const str = (v) => String(v == null ? '' : v).trim();
  const out = {
    workerId: str(d.workerId),
    workerName: str(d.workerName),
    garment: str(d.garment),
    color: str(d.color)
  };
  const qty = Number(d.completedQuantity);
  const price = Number(d.unitPrice);
  if (!out.workerId) return { err: '缺少工人（workerId）' };
  if (!out.garment) return { err: '缺少产品类型（garment）' };
  if (!Number.isFinite(qty) || qty <= 0) return { err: '完成件数必须为大于 0 的数字' };
  if (!Number.isFinite(price) || price <= 0) return { err: '单价必须为大于 0 的数字' };
  out.completedQuantity = qty;
  out.unitPrice = price;
  out.subtotal = Math.round(qty * price * 100) / 100;
  out.sizeDetails = (d.sizeDetails && typeof d.sizeDetails === 'object' && !Array.isArray(d.sizeDetails)) ? d.sizeDetails : null;
  return { data: out };
}

const DUPLICATE_MSG = '该工人在此工序中已有相同款号/颜色的记录，禁止重复添加';

exports.main = async (event) => {
  if (!isAdmin()) return { success: false, code: 'FORBIDDEN', message: '无权限操作' };

  const { action, data } = event || {};
  if (!action) throw new Error('缺少操作类型 action');

  // ========== 新增工票 ==========
  if (action === 'add') {
    const orderId = String((data || {}).orderId || '').trim();
    const processName = String((data || {}).processName || '').trim();
    if (!orderId || !processName) return { success: false, message: '缺少必要参数（orderId/processName）' };

    const n = normalizeWorkDetail(data);
    if (n.err) return { success: false, message: n.err };
    const d = { ...n.data, orderId, processName };
    const _id = baseIdOf(d);
    const docData = { ...d, isRevoked: false, revokeRecordId: '', _version: 0, createdAt: db.serverDate(), updatedAt: db.serverDate() };

    try {
      await db.collection('work_details').add({ data: { _id, ...docData } });
      return { success: true, _id };
    } catch (e) {
      // 主键冲突：同键记录已存在——未作废则拒绝；已作废（历史冲正）则复用槽位重新激活
      const snap = await db.collection('work_details').doc(_id).get().catch(() => null);
      const doc = snap && snap.data;
      if (!doc) throw e;
      if (!doc.isRevoked) return { success: false, duplicate: true, message: DUPLICATE_MSG };
      const upd = await db.collection('work_details').where({ _id, isRevoked: true }).update({
        data: { ...docData, _version: _.inc(1) }
      });
      if (!upd.stats || upd.stats.updated === 0) return { success: false, duplicate: true, message: DUPLICATE_MSG };
      return { success: true, _id };
    }
  }

  // ========== 编辑工票：事务内“作废旧记录 + 写入新记录”，任一步失败整体回滚 ==========
  if (action === 'edit') {
    const { oldId, expectedVersion } = event || {};
    if (!oldId) return { success: false, message: '缺少原工票 ID（oldId）' };

    const n = normalizeWorkDetail(data);
    if (n.err) return { success: false, message: n.err };

    const oldSnap = await db.collection('work_details').doc(oldId).get().catch(() => null);
    const old = oldSnap && oldSnap.data;
    if (!old) return { success: false, code: 'NOT_FOUND', message: '原工票不存在，请刷新后重试' };
    const oldVersion = Number(old._version || 0);
    if (Number(expectedVersion || 0) !== oldVersion) {
      return { success: false, code: 'CONFLICT', message: '这条工票已被其他管理员修改，请刷新后重试' };
    }

    // orderId/processName 以旧记录为准（编辑不允许跨订单/跨工序）
    const d = { ...n.data, orderId: old.orderId, processName: old.processName };
    const newId = baseIdOf(d);

    // 身份键未变：条件更新（带版本号）就地修改
    if (newId === oldId) {
      const upd = await db.collection('work_details').where({ _id: oldId, _version: oldVersion }).update({
        data: { ...d, _version: _.inc(1), updatedAt: db.serverDate() }
      });
      if (!upd.stats || upd.stats.updated === 0) {
        return { success: false, code: 'CONFLICT', message: '这条工票已被其他管理员修改，请刷新后重试' };
      }
      return { success: true, _id: oldId };
    }

    // 身份键变化：先检查目标槽位，目标已存在未作废记录时直接拒绝，旧记录保持原样
    let target = null;
    const tSnap = await db.collection('work_details').doc(newId).get().catch(() => null);
    if (tSnap && tSnap.data) target = tSnap.data;
    if (target && !target.isRevoked) {
      return { success: false, duplicate: true, message: '目标工人已存在相同款号/颜色的记录，无法修改为该组合' };
    }

    const log = await db.collection('revoke_logs').add({ data: {
      originalDetailId: oldId,
      modifyType: '修改工票',
      oldValue: JSON.stringify({ workerId: old.workerId, garment: old.garment, color: old.color, completedQuantity: old.completedQuantity, unitPrice: old.unitPrice, sizeDetails: old.sizeDetails }),
      newValue: JSON.stringify({ workerId: d.workerId, garment: d.garment, color: d.color, completedQuantity: d.completedQuantity, unitPrice: d.unitPrice, sizeDetails: d.sizeDetails }),
      operator: '管理员',
      operateTime: db.serverDate()
    } });

    try {
      await db.runTransaction(async (t) => {
        const reSnap = await t.collection('work_details').doc(oldId).get();
        const reOld = reSnap && reSnap.data;
        if (!reOld || reOld.isRevoked || Number(reOld._version || 0) !== oldVersion) {
          throw { code: 'CONFLICT', message: '这条工票已被其他管理员修改，请刷新后重试' };
        }
        await t.collection('work_details').doc(oldId).update({
          data: { isRevoked: true, revokeRecordId: log._id, _version: oldVersion + 1, updatedAt: db.serverDate() }
        });
        if (target && target.isRevoked) {
          await t.collection('work_details').doc(newId).update({
            data: { ...d, isRevoked: false, revokeRecordId: '', _version: Number(target._version || 0) + 1, createdAt: db.serverDate(), updatedAt: db.serverDate() }
          });
        } else {
          await t.collection('work_details').add({
            data: { _id: newId, ...d, isRevoked: false, revokeRecordId: '', _version: 0, createdAt: db.serverDate(), updatedAt: db.serverDate() }
          });
        }
      });
    } catch (e) {
      if (e && e.code === 'CONFLICT') return { success: false, code: 'CONFLICT', message: e.message };
      throw e;
    }
    return { success: true, _id: newId };
  }

  throw new Error('未知操作类型: ' + action);
};
