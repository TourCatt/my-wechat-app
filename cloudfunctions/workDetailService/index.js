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

// 无尺码（整色总数）工票的服务端总和上限校验：
// 同一订单 + 同一工序 + 产品类型 + 颜色、不分码的工票，所有工人报工数量之和不得超过订单该颜色数量。
// 额度按工序各自独立（每道工序都要做完同样件数），跨工序互不占用。
// excludeId 用于编辑时排除被替换的旧记录（其额度在事务中释放）。
// 返回 null 表示通过；否则返回 { code, message }。
async function checkNoSizeLimit(d, qty, excludeId) {
  // 1) 取订单该颜色总数量
  let colorTotal = 0;
  try {
    const orderSnap = await db.collection('production_orders').doc(d.orderId).get();
    const items = (orderSnap.data && orderSnap.data.items) || [];
    const item = items.find((it) => {
      const g = String(it.garment === '其他' ? (it.customGarment || '').trim() : (it.garment || '')).trim();
      return g === String(d.garment || '').trim() &&
        String((it.color || '')).trim() === String(d.color || '').trim();
    });
    if (item) colorTotal = Number(item.quantity) || 0;
  } catch (e) { colorTotal = 0; }
  if (!colorTotal) return null; // 找不到订单颜色配置时不拦截，交由前端提示，避免误锁业务

  // 2) 汇总已分配（同订单+同工序+产品+颜色、无尺码、未作废；编辑排除自身）
  let assigned = 0;
  const snap = await db.collection('work_details')
    .where({ orderId: d.orderId, processName: d.processName, garment: d.garment, color: d.color, isRevoked: false })
    .limit(1000).get().catch(() => null);
  ((snap && snap.data) || []).forEach((r) => {
    if (excludeId && r._id === excludeId) return;
    if (r.sizeDetails) return; // 只统计不分码的工票
    assigned += Number(r.completedQuantity) || 0;
  });

  if (assigned + Number(qty) > colorTotal) {
    return {
      code: 'OVER_LIMIT',
      message: `该颜色订单共 ${colorTotal} 件，已分配 ${assigned} 件，本记录最多可填 ${Math.max(colorTotal - assigned, 0)} 件`
    };
  }
  return null;
}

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
    if (!d.sizeDetails) {
      const over = await checkNoSizeLimit(d, d.completedQuantity, null);
      if (over) return { success: false, code: over.code, message: over.message };
    }
    const _id = baseIdOf(d);
    // createdAt 不放进 docData：下面复用已作废槽位的 update 会把它一起写进去，
    // 等于把这条工票的"所属时间"改成今天（createdAt 冻结见 :118 的注释）。
    // 只有真正新建记录时才在 add 里补 createdAt。
    const docData = { ...d, isRevoked: false, revokeRecordId: '', _version: 0, updatedAt: db.serverDate() };

    try {
      await db.collection('work_details').add({ data: { _id, ...docData, createdAt: db.serverDate() } });
      return { success: true, _id };
    } catch (e) {
      // 主键冲突：同键记录已存在——未作废则拒绝；已作废（历史冲正）则复用槽位重新激活
      const snap = await db.collection('work_details').doc(_id).get().catch(() => null);
      const doc = snap && snap.data;
      if (!doc) throw e;
      if (!doc.isRevoked) return { success: false, duplicate: true, message: DUPLICATE_MSG };
      // 复用槽位时故意不写 createdAt（update 不传的字段保持原值）：
      // createdAt 是这条工票"属于哪个月/哪一天"的唯一依据（AI 近期工票窗口、
      // 按 createdAt 排序与月份过滤都靠它），重置成今天会让历史工票凭空跳到本月，
      // 并挤掉真正的新工票。报工时间如需展示请用 updatedAt。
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
    if (!d.sizeDetails) {
      const over = await checkNoSizeLimit(d, d.completedQuantity, oldId);
      if (over) return { success: false, code: over.code, message: over.message };
    }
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
          // 同上：复用已作废槽位不重写 createdAt，保留它首次创建的时间
          await t.collection('work_details').doc(newId).update({
            data: { ...d, isRevoked: false, revokeRecordId: '', _version: Number(target._version || 0) + 1, updatedAt: db.serverDate() }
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

  // ========== 新增计时记录：事务内同时写入 misc_fees 主记录与 time_records ==========
  // 背景：客户端分两步直写数据库，第二步失败会残留 misc_fees 主记录（计时工资丢失）。
  // 与计件 edit 同规格：任一步失败整体回滚，不留半条数据。金额由服务端计算，不信任客户端。
  if (action === 'addTimeRecord') {
    const d = data || {};
    const str = (v) => String(v == null ? '' : v).trim();
    const orderId = str(d.orderId);
    const processName = str(d.processName);
    const workerId = str(d.workerId);
    const workerName = str(d.workerName);
    const date = str(d.date);
    const remark = str(d.remark);
    const hours = Number(d.hours);
    const rate = Number(d.hourlyRate);
    if (!orderId) return { success: false, message: '缺少订单（orderId）' };
    if (!workerId) return { success: false, message: '缺少工人（workerId）' };
    if (!Number.isFinite(hours) || hours <= 0) return { success: false, message: '小时数必须为大于 0 的数字' };
    if (!Number.isFinite(rate) || rate <= 0) return { success: false, message: '时薪必须为大于 0 的数字' };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { success: false, message: '日期格式不合法' };

    // 订单与工人必须存在：指向不存在对象的引用只会造出永远不计入工资的孤儿数据
    const orderSnap = await db.collection('production_orders').doc(orderId).get().catch(() => null);
    if (!orderSnap || !orderSnap.data) return { success: false, message: '生产单不存在，请刷新后重试' };
    const workerSnap = await db.collection('workers').doc(workerId).get().catch(() => null);
    if (!workerSnap || !workerSnap.data) return { success: false, message: '工人不存在，请刷新后重试' };

    const amount = Math.round(hours * rate * 100) / 100;
    const now = db.serverDate();
    // 事务内 add 必须显式指定 _id（同 edit 分支）；时间戳+随机保证唯一
    const suffix = Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36).padStart(2, '0');
    const feeId = 'fee_' + suffix;
    const recId = 'time_' + suffix;

    await db.runTransaction(async (t) => {
      await t.collection('misc_fees').add({ data: {
        _id: feeId, workerId, workerName, orderId, processName,
        hours, hourlyRate: rate, amount, date, remark,
        type: 'time', month: date.slice(0, 7),
        createdAt: now, updatedAt: now
      } });
      await t.collection('time_records').add({ data: {
        _id: recId, miscFeeId: feeId, workerId, workerName, orderId, orderNo: '',
        processName, hourlyRate: rate, hours, amount, date, remark, createdBy: '',
        createdAt: now, updatedAt: now, _version: 0
      } });
    });
    return { success: true, timeRecordId: recId, miscFeeId: feeId };
  }

  throw new Error('未知操作类型: ' + action);
};
