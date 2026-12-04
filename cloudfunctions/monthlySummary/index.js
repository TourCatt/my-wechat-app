const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

// exceljs 体积大（MB 级），只在导出 Excel 时才加载；
// 顶部直接 require 会拖慢云函数冷启动，导致"首次打开报表 Tab 必卡"。
let _ExcelJS = null;
function getExcelJS() {
  if (!_ExcelJS) _ExcelJS = require('exceljs');
  return _ExcelJS;
}

// ====== 精确金额计算（避免浮点精度丢失，如 81 × 2.3 = 186.3 而非 186.29999999999998）======
function accMul(a, b) {
  a = Number(a || 0); b = Number(b || 0);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  const m = (a.toString().split('.')[1] || '').length;
  const n = (b.toString().split('.')[1] || '').length;
  return (Number(a.toString().replace('.', '')) * Number(b.toString().replace('.', ''))) / Math.pow(10, m + n);
}
function accAdd(a, b) {
  a = Number(a || 0); b = Number(b || 0);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Number(a || 0) + Number(b || 0);
  const m = Math.pow(10, Math.max((a.toString().split('.')[1] || '').length, (b.toString().split('.')[1] || '').length));
  return (a * m + b * m) / m;
}
// 保留两位小数的金额（去浮点尾差）
function money(n) { return Math.round(Number(n || 0) * 100) / 100; }

// ====== 撤销日志（revoke_logs）公共工具 ======
// 状态锁超时：抢锁后若云函数崩溃，超过该时长的锁视为失效，允许重新抢锁（防死锁）
const LOG_LOCK_TIMEOUT_MS = 60 * 1000;

// 剥离系统字段，得到可用于重建的纯业务字段（快照里保留原始 doc，重建时再剥离）
function stripDoc(doc) {
  const out = {};
  Object.keys(doc || {}).forEach(k => {
    if (k === '_id' || k === '_openid' || k === '_version' || k === 'isRevoked' || k === 'revokeRecordId' || k === 'createdAt' || k === 'updatedAt') return;
    out[k] = doc[k];
  });
  return out;
}

// 生成日志摘要（写入时落库，列表直接显示，避免读取端拼接逻辑散落）
function buildLogSummary(kind, d) {
  try {
    if (kind === 'piece') {
      const qty = Number(d.completedQuantity || 0);
      const price = Number(d.unitPrice || 0);
      const sub = Number(d.subtotal || 0);
      return `${d.workerName || '未知工人'} · ${d.processName || ''} · ${d.garment || ''}${d.color ? ' ' + d.color : ''} · ${qty}件 × ¥${price} = ¥${sub}`;
    }
    if (kind === 'time') {
      const hours = Number(d.hours || 0);
      const rate = Number(d.hourlyRate || 0);
      const amount = Number(d.amount || 0);
      return `${d.workerName || '未知工人'} · ${d.processName || '计时'} · ${hours}小时 × ¥${rate} = ¥${amount}`;
    }
    if (kind === 'fee') {
      return `杂费：${d.name || ''} · ¥${Number(d.totalAmount || 0)}`;
    }
    if (kind === 'order') {
      return `生产单 ${d.styleNumber || ''} · ${Number(d.totalQuantity || 0)}件`;
    }
  } catch (e) { /* 快照字段异常时降级为空摘要 */ }
  return '';
}

// 管理员白名单：为空时不拦截（避免未配置时锁死业务）。
// 上线后请在云开发控制台查询各管理员的 openid 填入，即可拒绝非管理员操作工资/对账数据。
const ADMIN_OPENIDS = [];

function isAdmin() {
  if (!ADMIN_OPENIDS.length) return true;
  const { OPENID } = cloud.getWXContext();
  return ADMIN_OPENIDS.includes(OPENID);
}

exports.main = async (event) => {
  if (!isAdmin()) return { success: false, code: 'FORBIDDEN', message: '无权限操作' };

  // 预热探活：客户端启动时调用一次，让云函数容器提前完成冷启动，不执行任何查询
  if (event.action === 'ping') return { success: true };

  // 默认月份按东八区计算：toISOString 是 UTC，每月 1 日 0:00-7:59（北京时间）会取到上月
  const month = event.month || new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 7);

  // 1. 保存备注 (工人备注/公司对账备注)
  if (event.action === 'saveNote') {
    const { type, targetId, targetName, content } = event;
    const noteText = String(content || '').trim();
    try {
      let existing = { data: [] };
      try {
        existing = await db.collection('monthly_notes').where({ month, type, targetId }).get();
      } catch (err) {
        if (String(err?.message || err?.errMsg || '').includes('not exist') || err?.errCode === -502005) {
          try { await db.createCollection('monthly_notes'); } catch (e) {}
        }
      }

      if (existing.data && existing.data.length > 0) {
        if (!noteText) {
          await db.collection('monthly_notes').doc(existing.data[0]._id).remove();
        } else {
          await db.collection('monthly_notes').doc(existing.data[0]._id).update({
            data: { content: noteText, updateTime: new Date() }
          });
        }
      } else if (noteText) {
        try {
          await db.collection('monthly_notes').add({
            data: { month, type, targetId, targetName: targetName || '', content: noteText, createTime: new Date(), updateTime: new Date() }
          });
        } catch (addErr) {
          if (String(addErr?.message || addErr?.errMsg || '').includes('not exist') || addErr?.errCode === -502005) {
            try { await db.createCollection('monthly_notes'); } catch (e) {}
            await db.collection('monthly_notes').add({
              data: { month, type, targetId, targetName: targetName || '', content: noteText, createTime: new Date(), updateTime: new Date() }
            });
          } else {
            throw addErr;
          }
        }
      }
      return { success: true };
    } catch (e) {
      console.error('保存备注失败', e);
      throw e;
    }
  }

  // 2. 修改工票明细 (修改件数/单价)
  if (event.action === 'updateDetail') {
    const { detailId, completedQuantity, unitPrice, expectedVersion } = event;
    if (!detailId) throw new Error('缺少 detailId');
    const qty = Number(completedQuantity);
    const price = Number(unitPrice);
    if (!Number.isFinite(qty) || qty <= 0) throw new Error('件数必须大于0');
    if (!Number.isFinite(price) || price <= 0) throw new Error('单价必须大于0');
    const snap = await db.collection('work_details').doc(detailId).get();
    const current = snap.data || {};
    if (!current._id) throw new Error('更新工票失败：记录不存在');
    const currentVersion = Number(current._version || 0);
    if (expectedVersion != null && Number(expectedVersion) !== currentVersion) {
      return { success: false, conflict: true, message: '数据已被其他管理员修改，请刷新后重试' };
    }
    const patch = {
      completedQuantity: qty,
      unitPrice: price,
      subtotal: accMul(qty, price),
      _version: currentVersion + 1,
      updatedAt: new Date()
    };
    // 原子条件更新（写法同 dataService）：把版本比对放进更新条件，读与写之间的并发修改
    // 会命中 0 条而返回冲突，而不是被后写者静默覆盖
    const updRes = await db.collection('work_details').where({ _id: detailId, _version: currentVersion }).update({ data: patch });
    if ((!updRes.stats || updRes.stats.updated === 0) && (current._version === undefined || current._version === null)) {
      // 极老数据缺 _version 字段：where 条件匹配不到，退化为直更（inc 会把缺失的 _version 补上）
      await db.collection('work_details').doc(detailId).update({ data: patch });
    } else if (!updRes.stats || updRes.stats.updated === 0) {
      return { success: false, conflict: true, message: '数据已被其他管理员修改，请刷新后重试' };
    }
    return { success: true, _version: currentVersion + 1 };
  }

  // 2.5 修改计时记录（小时/时薪/备注，均可选传），并同步 misc_fees 主记录。
  // 计时明细的 detailId 是 time_records 的 _id（聚合时生成），不能走上面的 updateDetail（固定写 work_details）。
  if (event.action === 'updateTimeRecord') {
    const { detailId, hours, hourlyRate, remark, expectedVersion } = event;
    if (!detailId) throw new Error('缺少 detailId');
    const snap = await db.collection('time_records').doc(detailId).get();
    const tr = snap.data || {};
    const currentVersion = Number(tr._version || 0);
    if (expectedVersion != null && Number(expectedVersion) !== currentVersion) {
      return { success: false, conflict: true, message: '数据已被其他管理员修改，请刷新后重试' };
    }
    const patch = {};
    let newHours = Number(tr.hours || 0);
    let newRate = Number(tr.hourlyRate || 0);
    if (hours != null) {
      const h = Number(hours);
      if (!Number.isFinite(h) || h <= 0) throw new Error('小时数必须大于0');
      newHours = h;
      patch.hours = h;
    }
    if (hourlyRate != null) {
      const r = Number(hourlyRate);
      if (!Number.isFinite(r) || r <= 0) throw new Error('时薪必须大于0');
      newRate = r;
      patch.hourlyRate = r;
    }
    if (remark != null) patch.remark = String(remark).trim();
    if (!Object.keys(patch).length) return { success: true, _version: currentVersion };
    if (patch.hours != null || patch.hourlyRate != null) {
      patch.amount = Math.round(newHours * newRate * 100) / 100;
    }
    patch._version = currentVersion + 1;
    patch.updatedAt = new Date();
    // 原子条件更新（写法同 dataService），防止并发编辑互相覆盖
    const updRes = await db.collection('time_records').where({ _id: detailId, _version: currentVersion }).update({ data: patch });
    if ((!updRes.stats || updRes.stats.updated === 0) && (tr._version === undefined || tr._version === null)) {
      // 极老数据缺 _version 字段：退化为直更
      await db.collection('time_records').doc(detailId).update({ data: patch });
    } else if (!updRes.stats || updRes.stats.updated === 0) {
      return { success: false, conflict: true, message: '数据已被其他管理员修改，请刷新后重试' };
    }
    // 同步 misc_fees 主记录（两表字段同名；misc_fees 无 _version 字段，不写入）。
    // 同步失败不阻断主流程（报表读的是 time_records）。
    if (tr.miscFeeId) {
      try {
        const miscPatch = { ...patch };
        delete miscPatch._version;
        await db.collection('misc_fees').doc(tr.miscFeeId).update({ data: miscPatch });
      } catch (e) {
        console.warn('同步 misc_fees 主记录失败:', e && (e.message || e.errMsg));
      }
    }
    return { success: true, _version: currentVersion + 1 };
  }

  // 3. 删除工票明细（两分支均先写快照日志再删除；删除失败补偿删日志，保证日志与数据一致）
  if (event.action === 'deleteDetail') {
    const { detailId, type } = event;
    if (!detailId) throw new Error('缺少 detailId');
    if (type === 'time') {
      // 计时记录：物理删除（misc_fees 主记录 + time_records），必须先写完整快照日志才能恢复
      let timeDoc = null;
      try { timeDoc = (await db.collection('time_records').doc(detailId).get()).data; } catch (e) {}
      if (!timeDoc) throw new Error('删除计时记录失败：记录不存在（可能已被删除），请刷新列表');
      let feeDoc = null;
      if (timeDoc.miscFeeId) {
        try { feeDoc = (await db.collection('misc_fees').doc(timeDoc.miscFeeId).get()).data; } catch (e) {}
      }
      const log = await db.collection('revoke_logs').add({ data: {
        originalDetailId: detailId, modifyType: '删除计时',
        snapshot: { kind: 'time', time: { record: timeDoc, fee: feeDoc } },
        summary: buildLogSummary('time', timeDoc),
        oldValue: timeDoc.amount, newValue: 0,
        operator: '管理员', operateTime: db.serverDate(),
        status: 'active', createdAt: db.serverDate(), updatedAt: db.serverDate()
      } });
      let feeRemoved = false;
      try {
        if (timeDoc.miscFeeId && feeDoc) {
          const fr = await db.collection('misc_fees').doc(timeDoc.miscFeeId).remove();
          feeRemoved = !!(fr && fr.stats && fr.stats.removed);
        }
        const delRes = await db.collection('time_records').doc(detailId).remove();
        if (!delRes.stats || delRes.stats.removed === 0) {
          throw new Error('删除计时记录失败：数据库未删除任何记录（可能记录不存在或权限不足）');
        }
      } catch (e) {
        // 补偿：主记录已删而子记录未删成时，从快照重建主记录，保持两表一致；日志一并回滚
        if (feeRemoved && feeDoc) {
          await db.collection('misc_fees').add({ data: { ...stripDoc(feeDoc), createdAt: new Date(), updatedAt: new Date() } }).catch(() => {});
        }
        await db.collection('revoke_logs').doc(log._id).remove().catch(() => {});
        throw e;
      }
    } else {
      // 计件工票：读快照 → 写撤销日志 → 软删除并挂 revokeRecordId（供恢复时校验归属）
      let pieceDoc = null;
      try { pieceDoc = (await db.collection('work_details').doc(detailId).get()).data; } catch (e) {}
      if (!pieceDoc) throw new Error('删除工票失败：工票不存在（可能已被删除），请刷新列表');
      if (pieceDoc.isRevoked === true) throw new Error('删除工票失败：该工票已被删除，请刷新列表');
      const log = await db.collection('revoke_logs').add({ data: {
        originalDetailId: detailId, modifyType: '删除工票',
        snapshot: { kind: 'piece', piece: pieceDoc },
        summary: buildLogSummary('piece', pieceDoc),
        oldValue: pieceDoc.completedQuantity, newValue: 0,
        operator: '管理员', operateTime: db.serverDate(),
        status: 'active', createdAt: db.serverDate(), updatedAt: db.serverDate()
      } });
      try {
        const v = Number(pieceDoc._version || 0);
        let updRes = await db.collection('work_details').where({ _id: detailId, _version: v }).update({
          data: { isRevoked: true, revokeRecordId: log._id, _version: v + 1, updatedAt: new Date() }
        });
        if ((!updRes.stats || updRes.stats.updated === 0) && pieceDoc._version === undefined) {
          // 极老数据缺 _version 字段：where 条件匹配不到，退化为直更（刚读过快照，竞态窗口极小）
          updRes = await db.collection('work_details').doc(detailId).update({
            data: { isRevoked: true, revokeRecordId: log._id, _version: 1, updatedAt: new Date() }
          });
        }
        if (!updRes.stats || updRes.stats.updated === 0) {
          // 并发被改：补偿删日志，返回冲突（客户端会提示刷新）
          await db.collection('revoke_logs').doc(log._id).remove().catch(() => {});
          return { success: false, conflict: true, message: '该工票刚被其他管理员修改，请刷新后重试' };
        }
      } catch (e) {
        await db.collection('revoke_logs').doc(log._id).remove().catch(() => {});
        throw e;
      }
    }
    return { success: true };
  }

  // 3.5 撤销记录：列表（近 20 条，服务端逐条算好状态与摘要，前端纯渲染）
  if (event.action === 'revokeLogList') {
    const logsRes = await db.collection('revoke_logs').orderBy('operateTime', 'desc').limit(20).get();
    const logs = logsRes.data || [];
    const items = await Promise.all(logs.map(async (log) => {
      const it = {
        logId: log._id,
        modifyType: log.modifyType || '未知操作',
        kind: 'unknown',
        summary: '',
        operateTimeText: '',
        status: 'view-only',
        statusText: '仅记录',
        canRestore: false
      };
      const t = log.operateTime || log.createdAt;
      if (t) {
        const d = new Date(t);
        if (!Number.isNaN(d.getTime())) {
          it.operateTimeText = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        }
      }
      // 历史"修改工票"审计日志：仅展示，不支持恢复
      if (log.modifyType === '修改工票') { it.kind = 'edit'; it.summary = '工票被修改前的审计记录'; return it; }
      if (log.modifyType === '删除工票') it.kind = 'piece';
      else if (log.modifyType === '删除计时') it.kind = 'time';
      else if (log.modifyType === '删除杂费') it.kind = 'fee';
      else if (log.modifyType === '删除生产单') it.kind = 'order';
      else if (log.modifyType === '删除补贴') {
        // 补贴删除不支持恢复：仅展示记录
        it.kind = 'allowance';
        it.summary = log.summary || '';
        it.statusText = '仅记录';
        return it;
      }
      else { it.summary = log.summary || ''; it.statusText = '未知类型'; return it; }

      if (log.status === 'restored') { it.status = 'restored'; it.statusText = '已恢复'; it.summary = log.summary || ''; return it; }
      if (log.status === 'restoring') {
        const lockAge = log.lockTime ? (Date.now() - new Date(log.lockTime).getTime()) : 0;
        if (lockAge < LOG_LOCK_TIMEOUT_MS) { it.status = 'processing'; it.statusText = '处理中'; it.summary = log.summary || ''; return it; }
        // 锁已超时：按可处理状态继续往下校验（restore 端会清掉过期锁）
      }

      let summary = log.summary || '';
      if (it.kind === 'piece') {
        let doc = null;
        try { doc = (await db.collection('work_details').doc(log.originalDetailId).get()).data; } catch (e) {}
        if (!doc) { it.status = 'invalid'; it.statusText = '已失效·数据不存在'; it.summary = summary || '详情已不可考'; return it; }
        if (doc.revokeRecordId !== log._id || doc.isRevoked !== true) {
          // 槽位已被新工票复用/数据已恢复：不能用当前 doc 内容拼摘要（会显示成别人的数据）
          it.status = 'invalid'; it.statusText = '已失效·位置被占用'; it.summary = summary || '详情已不可考'; return it;
        }
        if (!summary) summary = buildLogSummary('piece', doc);
        let order = null; try { order = (await db.collection('production_orders').doc(doc.orderId).get()).data; } catch (e) {}
        if (!order) { it.status = 'invalid'; it.statusText = '已失效·生产单已删除'; it.summary = summary; return it; }
        it.status = 'restorable'; it.statusText = '可恢复'; it.summary = summary; it.canRestore = true; return it;
      }
      if (it.kind === 'time') {
        const rec = (log.snapshot && log.snapshot.time && log.snapshot.time.record) || null;
        if (!rec) { it.status = 'invalid'; it.statusText = '已失效·无快照'; it.summary = summary || '详情已不可考'; return it; }
        if (!summary) summary = buildLogSummary('time', rec);
        let order = null; try { order = (await db.collection('production_orders').doc(rec.orderId).get()).data; } catch (e) {}
        if (!order) { it.status = 'invalid'; it.statusText = '已失效·生产单已删除'; it.summary = summary; return it; }
        let worker = null; try { worker = (await db.collection('workers').doc(rec.workerId).get()).data; } catch (e) {}
        if (!worker) { it.status = 'invalid'; it.statusText = '已失效·工人已删除'; it.summary = summary; return it; }
        it.status = 'restorable'; it.statusText = '可恢复'; it.summary = summary; it.canRestore = true; return it;
      }
      if (it.kind === 'fee') {
        const fee = (log.snapshot && (log.snapshot.fee || log.snapshot)) || null;
        if (!fee || !Object.keys(fee).length) { it.status = 'invalid'; it.statusText = '已失效·无快照'; it.summary = summary || '详情已不可考'; return it; }
        if (!summary) summary = buildLogSummary('fee', fee);
        if (fee.companyId) {
          let comp = null; try { comp = (await db.collection('companies').doc(fee.companyId).get()).data; } catch (e) {}
          if (!comp) { it.status = 'invalid'; it.statusText = '已失效·公司已删除'; it.summary = summary; return it; }
        }
        it.status = 'restorable'; it.statusText = '可恢复'; it.summary = summary; it.canRestore = true; return it;
      }
      if (it.kind === 'order') {
        // 整单删除：摘要删除时已落库；订单是否存在交给 restore 幂等续接（支持"删一半/恢复一半"残局），列表不再逐单校验
        if (!summary) summary = (log.snapshot && log.snapshot.order && log.snapshot.order.styleNumber) ? `生产单 ${log.snapshot.order.styleNumber}` : '生产单';
        it.status = 'restorable'; it.statusText = '可恢复'; it.summary = summary; it.canRestore = true; return it;
      }
      return it;
    }));
    return { success: true, items };
  }

  // 3.6 撤销记录：恢复（状态锁防双击/并发；前置校验防"假恢复"；失败自动回滚）
  if (event.action === 'revokeRestore') {
    const { logId } = event;
    if (!logId) throw new Error('缺少 logId');
    const logsCol = db.collection('revoke_logs');
    const tryLock = () => logsCol.where({ _id: logId, status: 'active' }).update({ data: { status: 'restoring', lockTime: db.serverDate() } });
    let lockRes = await tryLock();
    if (!lockRes.stats || lockRes.stats.updated === 0) {
      let log0 = null;
      try { log0 = (await logsCol.doc(logId).get()).data; } catch (e) {}
      if (!log0) return { success: false, code: 'GONE', message: '该撤销记录已不存在，请刷新列表' };
      if (log0.status === 'restored') return { success: true, code: 'ALREADY_DONE', message: '该记录已恢复过' };
      if (log0.status === undefined) {
        // 旧日志缺 status 字段：补齐后重新抢锁
        await logsCol.doc(logId).update({ data: { status: 'active' } }).catch(() => {});
        lockRes = await tryLock();
      } else if (log0.status === 'restoring') {
        const lockAge = log0.lockTime ? (Date.now() - new Date(log0.lockTime).getTime()) : Infinity;
        if (lockAge >= LOG_LOCK_TIMEOUT_MS) {
          // 过期锁：条件清锁（并发下只有一方能清掉）后重抢
          await logsCol.where({ _id: logId, status: 'restoring' }).update({ data: { status: 'active', lockTime: null } }).catch(() => {});
          lockRes = await tryLock();
        }
      }
      if (!lockRes.stats || lockRes.stats.updated === 0) {
        return { success: false, code: 'BUSY', message: '该记录正在被其他管理员处理，请稍后刷新列表' };
      }
    }
    const log = (await logsCol.doc(logId).get()).data || {};
    const releaseLock = () => logsCol.where({ _id: logId, status: 'restoring' }).update({ data: { status: 'active', lockTime: null } }).catch(() => {});
    let restoreMsg = '';
    try {
      if (log.modifyType === '删除工票') {
        const detailId = log.originalDetailId;
        let doc = null;
        try { doc = (await db.collection('work_details').doc(detailId).get()).data; } catch (e) {}
        if (!doc) { await releaseLock(); return { success: false, code: 'GONE', message: '该工票数据已不存在，无法恢复' }; }
        if (doc.revokeRecordId !== logId || doc.isRevoked !== true) {
          await releaseLock();
          return { success: false, code: 'SLOT_REUSED', message: '该工票的位置已被新工票使用，无法恢复' };
        }
        let order = null; try { order = (await db.collection('production_orders').doc(doc.orderId).get()).data; } catch (e) {}
        if (!order) { await releaseLock(); return { success: false, code: 'ORDER_GONE', message: '该工票所属的生产单已被删除，无法恢复' }; }
        const v = Number(doc._version || 0);
        let upd = await db.collection('work_details').where({ _id: detailId, _version: v }).update({
          data: { isRevoked: false, revokeRecordId: '', _version: v + 1, updatedAt: new Date() }
        });
        if ((!upd.stats || upd.stats.updated === 0) && doc._version === undefined) {
          // 极老数据缺 _version 字段：退化为直更
          upd = await db.collection('work_details').doc(detailId).update({
            data: { isRevoked: false, revokeRecordId: '', _version: 1, updatedAt: new Date() }
          });
        }
        if (!upd.stats || upd.stats.updated === 0) {
          await releaseLock();
          return { success: false, code: 'CONFLICT', message: '数据刚被其他管理员修改，请刷新列表后重试' };
        }
      } else if (log.modifyType === '删除计时') {
        const rec = log.snapshot && log.snapshot.time && log.snapshot.time.record;
        const fee = log.snapshot && log.snapshot.time && log.snapshot.time.fee;
        if (!rec) { await releaseLock(); return { success: false, code: 'NO_SNAPSHOT', message: '该记录无完整快照，无法恢复' }; }
        let order = null; try { order = (await db.collection('production_orders').doc(rec.orderId).get()).data; } catch (e) {}
        if (!order) { await releaseLock(); return { success: false, code: 'ORDER_GONE', message: '该计时记录所属的生产单已被删除，无法恢复' }; }
        let worker = null; try { worker = (await db.collection('workers').doc(rec.workerId).get()).data; } catch (e) {}
        if (!worker) { await releaseLock(); return { success: false, code: 'WORKER_GONE', message: '该计时记录的工人已被删除，无法恢复' }; }
        // 重建：先 misc_fees 主记录拿新 id，再 time_records；第二步失败自动删除第一步（不留半条数据）
        let feeData;
        if (fee && Object.keys(fee).length) {
          feeData = { ...stripDoc(fee) };
        } else {
          // 快照缺主记录（历史不一致的孤儿数据）：从计时记录合成，保证恢复后两表完整
          feeData = {
            workerId: rec.workerId, workerName: rec.workerName, orderId: rec.orderId,
            processName: rec.processName, hours: rec.hours, hourlyRate: rec.hourlyRate,
            amount: rec.amount, date: rec.date, remark: rec.remark || '',
            type: 'time', month: String(rec.date || '').slice(0, 7)
          };
        }
        feeData.createdAt = new Date();
        feeData.updatedAt = new Date();
        const newFee = await db.collection('misc_fees').add({ data: feeData });
        if (!newFee || !newFee._id) throw new Error('重建杂费主记录失败');
        try {
          const recData = { ...stripDoc(rec), miscFeeId: newFee._id, createdAt: new Date(), updatedAt: new Date() };
          const newRec = await db.collection('time_records').add({ data: recData });
          if (!newRec || !newRec._id) throw new Error('重建计时记录失败');
        } catch (e) {
          await db.collection('misc_fees').doc(newFee._id).remove().catch(() => {});
          throw new Error('恢复计时记录失败，已自动回滚，请重试');
        }
      } else if (log.modifyType === '删除杂费') {
        const fee = (log.snapshot && (log.snapshot.fee || log.snapshot)) || null;
        if (!fee || !Object.keys(fee).length) { await releaseLock(); return { success: false, code: 'NO_SNAPSHOT', message: '该记录无快照，无法恢复' }; }
        if (fee.companyId) {
          let comp = null; try { comp = (await db.collection('companies').doc(fee.companyId).get()).data; } catch (e) {}
          if (!comp) { await releaseLock(); return { success: false, code: 'COMPANY_GONE', message: '该公司已被删除，无法恢复此杂费' }; }
        }
        const addRes = await db.collection('misc_fees').add({ data: { ...stripDoc(fee), createdAt: new Date(), updatedAt: new Date() } });
        if (!addRes || !addRes._id) throw new Error('恢复杂费失败');
      } else if (log.modifyType === '删除生产单') {
        // 恢复整单删除：以原 _id 重建生产单/计时/备注（已存在则跳过，天然幂等，可续接"删一半"或"恢复一半"的残局），
        // 工票按归属原位激活。任何一步失败直接抛错 → 释放锁 → 日志保持 active，重试自动续接。
        const _ = db.command;
        const order = log.snapshot && log.snapshot.order;
        if (!order || !order._id) { await releaseLock(); return { success: false, code: 'NO_SNAPSHOT', message: '该记录无完整快照，无法恢复' }; }
        const orderId = order._id;
        // 1) 重建生产单（同 _id：工票/备注的 orderId 引用与款式备注键因此全部继续有效）
        let orderExists = false;
        try { orderExists = !!((await db.collection('production_orders').doc(orderId).get()).data); } catch (e) {}
        if (!orderExists) {
          await db.collection('production_orders').add({ data: {
            _id: orderId,
            ...stripDoc(order),
            _version: Number(order._version || 0),
            createdAt: order.createdAt || new Date(),
            updatedAt: new Date()
          } });
        }
        // 2) 激活被"整单删除"软删的工票（无 revokeRecordId 归属）；单条冲正过的工票有各自日志，不在此恢复
        const revokedRes = await safeGetAll(() => db.collection('work_details').where({ orderId, isRevoked: true }));
        const ownIds = revokedRes.filter(d => !d.revokeRecordId).map(d => d._id);
        let restoredPieces = 0;
        if (ownIds.length) {
          const unRev = await db.collection('work_details')
            .where({ _id: _.in(ownIds), isRevoked: true })
            .update({ data: { isRevoked: false, revokeRecordId: '', _version: _.inc(1), updatedAt: new Date() } });
          restoredPieces = (unRev && unRev.stats && unRev.stats.updated) || 0;
        }
        // 3) 恢复计时记录及其杂费主记录
        const timeSnapshots = (log.snapshot && log.snapshot.timeRecords) || [];
        let restoredTime = 0, missingWorkers = 0;
        for (const item of timeSnapshots) {
          const rec = item && item.record;
          if (!rec || !rec._id) continue;
          let workerGone = false;
          try { workerGone = !((await db.collection('workers').doc(rec.workerId).get()).data); } catch (e) { workerGone = true; }
          if (workerGone) missingWorkers++; // 照常恢复数据，但汇总时已删工人的计时不会计入工资，结尾提示
          // 杂费主记录：优先按原 _id 重建；快照缺失（历史不一致）时按记录 _id 确定性合成，保证重试不产生孤儿
          let feeId = null;
          if (item.fee && item.fee._id) {
            feeId = item.fee._id;
          } else {
            feeId = 'fee_' + rec._id;
          }
          let feeExists = false;
          try { feeExists = !!((await db.collection('misc_fees').doc(feeId).get()).data); } catch (e) {}
          if (!feeExists) {
            const feeData = (item.fee && item.fee._id)
              ? { ...stripDoc(item.fee) }
              : {
                  workerId: rec.workerId, workerName: rec.workerName, orderId: rec.orderId,
                  processName: rec.processName, hours: rec.hours, hourlyRate: rec.hourlyRate,
                  amount: rec.amount, date: rec.date, remark: rec.remark || '',
                  type: 'time', month: String(rec.date || '').slice(0, 7)
                };
            await db.collection('misc_fees').add({ data: { ...feeData, _id: feeId, createdAt: new Date(), updatedAt: new Date() } });
          }
          // 计时记录：按原 _id 重建，已存在（上次恢复了一半）则跳过
          let recExists = false;
          try { recExists = !!((await db.collection('time_records').doc(rec._id).get()).data); } catch (e) {}
          if (!recExists) {
            await db.collection('time_records').add({ data: {
              ...stripDoc(rec),
              _id: rec._id,
              miscFeeId: feeId,
              _version: Number(rec._version || 0),
              createdAt: rec.createdAt || new Date(),
              updatedAt: new Date()
            } });
          }
          restoredTime++;
        }
        // 4) 恢复该款式对账备注（按原 _id 回插，已存在跳过）
        const notes = (log.snapshot && log.snapshot.notes) || [];
        for (const note of notes) {
          if (!note || !note._id) continue;
          let noteExists = false;
          try { noteExists = !!((await db.collection('monthly_notes').doc(note._id).get()).data); } catch (e) {}
          if (!noteExists) {
            await db.collection('monthly_notes').add({ data: { ...stripDoc(note), _id: note._id, createdAt: note.createdAt || new Date(), updatedAt: new Date() } });
          }
        }
        restoreMsg = `已恢复生产单及 ${restoredPieces} 条工票、${restoredTime} 条计时记录`;
        if (missingWorkers) restoreMsg += `；${missingWorkers} 条计时记录的工人已被删除，恢复后不计入工资`;
      } else {
        await releaseLock();
        return { success: false, code: 'UNSUPPORTED', message: '该类型记录不支持恢复' };
      }
      await logsCol.doc(logId).update({ data: { status: 'restored', lockTime: null } });
      return { success: true, message: restoreMsg || '已恢复' };
    } catch (e) {
      await releaseLock();
      throw e;
    }
  }

  // 3.7 撤销记录：彻底删除（幂等；已恢复的只清日志，绝不碰已恢复的数据）
  if (event.action === 'revokePurge') {
    const { logId } = event;
    if (!logId) throw new Error('缺少 logId');
    const logsCol = db.collection('revoke_logs');
    let log = null;
    try { log = (await logsCol.doc(logId).get()).data; } catch (e) {}
    if (!log) return { success: true, message: '该记录已删除' };
    if (log.status === 'restoring') {
      const lockAge = log.lockTime ? (Date.now() - new Date(log.lockTime).getTime()) : 0;
      if (lockAge < LOG_LOCK_TIMEOUT_MS) return { success: false, code: 'BUSY', message: '该记录正在被其他管理员处理，请稍后重试' };
    }
    const isActiveLike = !log.status || log.status === 'active';
    if (isActiveLike && log.modifyType === '删除工票') {
      // 只清理"确实由本日志产生"的软删工票（归属校验，防止误删复用/恢复后的新数据）
      let doc = null;
      try { doc = (await db.collection('work_details').doc(log.originalDetailId).get()).data; } catch (e) {}
      if (doc && doc.isRevoked === true && doc.revokeRecordId === logId) {
        const rm = await db.collection('work_details').doc(log.originalDetailId).remove();
        if (!rm.stats || rm.stats.removed === 0) throw new Error('清理工票数据失败，请重试');
      }
    }
    if (isActiveLike && log.modifyType === '删除生产单') {
      // 生产单还在说明上次删除未完成：此时清掉日志会让残局彻底失去恢复凭据，拒绝并引导先完成删除或恢复
      const _ = db.command;
      const orderId = (log.snapshot && log.snapshot.order && log.snapshot.order._id) || log.orderId;
      let orderExists = false;
      if (orderId) {
        try { orderExists = !!((await db.collection('production_orders').doc(orderId).get()).data); } catch (e) {}
      }
      if (orderExists) {
        return { success: false, code: 'ORDER_EXISTS', message: '该生产单仍存在（上次删除未完成），请先删除该生产单或恢复后再彻底删除' };
      }
      // 物理清理"被整单删除"软删的工票（无 revokeRecordId 归属校验，不碰单条冲正/槽位复用的数据）。
      // 计时记录/杂费镜像/订单/备注在删除时已物理清理，这里只剩工票。
      if (orderId) {
        const revokedRes = await safeGetAll(() => db.collection('work_details').where({ orderId, isRevoked: true }));
        const ownIds = revokedRes.filter(d => !d.revokeRecordId).map(d => d._id);
        if (ownIds.length) {
          const rm = await db.collection('work_details').where({ _id: _.in(ownIds) }).remove();
          if (!rm.stats || rm.stats.removed === 0) throw new Error('清理工票数据失败，请重试');
        }
      }
    }
    await logsCol.doc(logId).remove().catch(() => {});
    return { success: true, message: '已彻底删除' };
  }

  // 4. 修改公司对账单价
  if (event.action === 'updateCompanyPrice') {
    const { orderId, companyUnitPrice, expectedVersion } = event;
    const price = Number(companyUnitPrice);
    if (!Number.isFinite(price) || price < 0) throw new Error('单价不合法');
    if (orderId) {
      const snap = await db.collection('production_orders').doc(orderId).get();
      const current = snap.data || {};
      if (!current._id) throw new Error('更新公司单价失败：生产单不存在');
      const currentVersion = Number(current._version || 0);
      if (expectedVersion != null && Number(expectedVersion) !== currentVersion) {
        return { success: false, conflict: true, message: '生产单已被其他管理员修改，请刷新后重试' };
      }
      const pricePatch = { companyUnitPrice: price, _version: currentVersion + 1, updatedAt: new Date() };
      // 原子条件更新（写法同 dataService），防止并发编辑互相覆盖
      const updRes = await db.collection('production_orders').where({ _id: orderId, _version: currentVersion }).update({ data: pricePatch });
      if ((!updRes.stats || updRes.stats.updated === 0) && (current._version === undefined || current._version === null)) {
        // 极老数据缺 _version 字段：退化为直更
        await db.collection('production_orders').doc(orderId).update({ data: pricePatch });
      } else if (!updRes.stats || updRes.stats.updated === 0) {
        return { success: false, conflict: true, message: '生产单已被其他管理员修改，请刷新后重试' };
      }
    }
    return { success: true };
  }

  // 5. 删除对账款式生产单（日志先行：先写"删除生产单"撤销日志再级联删除，
  //    误删可在撤销记录页整体恢复；级联各步保持幂等，中途失败可安全重试）
  if (event.action === 'deleteOrder') {
    const { orderId } = event;
    if (!orderId) throw new Error('缺少 orderId');
    // 先取订单信息：删除后需同步清理该款式的对账备注，
    // 否则同公司日后重建同款号时旧备注会”复活”
    let orderInfo = null;
    try {
      const snap = await db.collection('production_orders').doc(orderId).get();
      orderInfo = snap && snap.data;
    } catch (e) { /* 订单可能已被并发删除：不建日志，直接走幂等清理收尾残局 */ }
    if (orderInfo) {
      // 复用检查：上次删除中途失败会留下 active 日志（计时记录可能已删，快照最全），重试直接复用，不产生重复日志
      const dupRes = await db.collection('revoke_logs')
        .where({ modifyType: '删除生产单', orderId, status: 'active' }).limit(1).get().catch(() => null);
      let orderLog = (dupRes && dupRes.data && dupRes.data[0]) || null;
      if (!orderLog) {
        // 快照计时记录及其杂费主记录（这两者物理删除后凭快照才能恢复）
        const timeRecs = await safeGetAll(() => db.collection('time_records').where({ orderId }));
        const timeSnapshots = [];
        for (const rec of timeRecs) {
          let fee = null;
          if (rec.miscFeeId) {
            try { fee = (await db.collection('misc_fees').doc(rec.miscFeeId).get()).data || null; } catch (e) { fee = null; }
          }
          timeSnapshots.push({ record: rec, fee });
        }
        // 快照该款式的对账备注；工票只留条数进摘要（工票本身软删保留在集合里，恢复时原位激活）
        const pieceCnt = await db.collection('work_details').where({ orderId, isRevoked: false }).count().catch(() => ({ total: 0 }));
        const styleKey = `${orderInfo.companyId || ''}__${orderInfo.styleNumber || ''}`;
        const notes = (await db.collection('monthly_notes').where({ targetId: styleKey }).get().catch(() => ({ data: [] }))).data || [];
        let companyName = '';
        if (orderInfo.companyId) {
          try { companyName = ((await db.collection('companies').doc(orderInfo.companyId).get()).data || {}).name || ''; } catch (e) {}
        }
        orderLog = await db.collection('revoke_logs').add({ data: {
          orderId,
          originalDetailId: orderId,
          modifyType: '删除生产单',
          snapshot: { kind: 'order', order: orderInfo, timeRecords: timeSnapshots, notes },
          summary: `生产单 ${orderInfo.styleNumber || ''}${companyName ? '（' + companyName + '）' : ''} · ${Number(orderInfo.totalQuantity || 0)}件 · 工票 ${pieceCnt.total || 0} 条 · 计时 ${timeSnapshots.length} 条`,
          oldValue: orderInfo.totalQuantity || 0, newValue: 0,
          operator: '管理员', operateTime: db.serverDate(),
          status: 'active', createdAt: db.serverDate(), updatedAt: db.serverDate()
        } });
      }
    }
    // 级联清理必须先于删单执行：任何一步失败直接抛错中止（订单未删，可安全重试），
    // 避免"订单已删而计时记录残留"造成幽灵工资。各步均幂等，重试无副作用。
    await db.collection('work_details').where({ orderId }).update({
      data: { isRevoked: true }
    });
    // 批量删除计时记录及其 misc_fees 镜像（where().remove() 为服务端批量操作，无 100 条上限）
    await db.collection('time_records').where({ orderId }).remove();
    await db.collection('misc_fees').where({ orderId, type: 'time' }).remove();
    const delRes = await db.collection('production_orders').doc(orderId).remove();
    if (delRes && delRes.stats && delRes.stats.removed === 0) {
      throw new Error('删除生产单失败：数据库未删除任何记录（可能记录不存在或权限不足）');
    }
    if (orderInfo) {
      const styleKey = `${orderInfo.companyId || ''}__${orderInfo.styleNumber || ''}`;
      try {
        await db.collection('monthly_notes').where({ targetId: styleKey }).remove();
      } catch (e) { console.warn('清理款式备注失败:', e && (e.message || e.errMsg)); }
    }
    return { success: true };
  }

  // 5.5 全局搜索：所有历史月份按工人汇总工资（前端本地按关键词过滤）
  if (event.action === 'searchGlobal') {
    return await searchWorkerGlobal();
  }

  // 自定义时间范围导出（在 buildSummary 之前拦截，使用 buildRangeSummary）
  if (event.action === 'exportRange') {
    if (!event.startDate || !event.endDate) throw new Error('缺少 startDate 或 endDate');
    const summary = await buildRangeSummary(event.startDate, event.endDate);
    const fileID = event.format === 'pdf'
      ? await exportRangePDF(summary, event.startDate, event.endDate)
      : await exportRangeWorkbook(summary, event.startDate, event.endDate);
    return { ...summary, fileID };
  }

  const summary = await buildSummary(month);

  if (event.action === 'export') {
    const fileID = event.format === 'pdf' ? await exportPDF(summary) : await exportWorkbook(summary);
    return { ...summary, fileID };
  }
  if (event.action === 'exportWorker') {
    const fileID = event.format === 'pdf'
      ? await exportWorkerPDF(summary, event.workerId, event.workerName)
      : await exportWorkerWorkbook(summary, event.workerId, event.workerName);
    return { ...summary, fileID };
  }
  if (event.action === 'exportCompany') {
    const fileID = event.format === 'pdf'
      ? await exportCompanyPDF(summary, event.companyId, event.companyName)
      : await exportCompanyWorkbook(summary, event.companyId, event.companyName);
    return { ...summary, fileID };
  }
  return summary;
};

async function buildSummary(month) {
  // 先取本月订单，再按订单 id 反查工票：避免每次汇总全表扫描 work_details
  // （随历史数据线性增长，是报表首次加载慢的主因之一）
  const orders = await safeGetAll(() => db.collection('production_orders').where({ month }));
  const _ = db.command;
  const [details, workers, companies, notes, timeRecords, allowances] = await Promise.all([
    detailsForOrders(orders),
    safeGetAll(() => db.collection('workers')),
    safeGetAll(() => db.collection('companies')),
    safeGetAll(() => db.collection('monthly_notes').where({ month })),
    // 计时记录服务端按 date 字符串范围过滤（date 为 YYYY-MM-DD，字符串比较即月份匹配），
    // 替代原"全量拉取 + 客户端按月过滤"——计时记录按月累积且从不清除，全量拉取
    // 会随历史线性变慢。下方客户端二次过滤保留：防御个别 date 格式异常的记录
    safeGetAll(() => db.collection('time_records').where({ date: _.gte(`${month}-01`).and(_.lte(`${month}-31`)) })),
    // 工人补贴/扣款按归属月份过滤
    safeGetAll(() => db.collection('worker_allowances').where({ month }))
  ]);
  // 客户端过滤：只取 date 字段属于当月的记录
  const monthTimeRecords = (timeRecords || []).filter(r => {
    const d = String(r.date || '');
    return d.slice(0, 7) === month;
  });
  const monthAllowances = (allowances || []).filter(x => !x.isRevoked);
  return doAggregation(orders, details, workers, companies, notes, month, monthTimeRecords, monthAllowances);
}

// 按订单 id 列表拉取工票（_.in 过滤），订单为空时直接返回空数组
async function detailsForOrders(orders) {
  const ids = (orders || []).map(o => o && o._id).filter(Boolean);
  if (!ids.length) return [];
  const _ = db.command;
  return safeGetAll(() => db.collection('work_details').where({ orderId: _.in(ids) }));
}

// 自定义时间范围汇总：按起止日期所在月份筛选生产单
async function buildRangeSummary(startDate, endDate) {
  const startMonth = String(startDate).slice(0, 7);
  const endMonth = String(endDate).slice(0, 7);
  const _ = db.command;
  const orders = await safeGetAll(() => db.collection('production_orders').where({ month: _.gte(startMonth).and(_.lte(endMonth)) }));
  const [details, workers, companies, notes, timeRecords, allowances] = await Promise.all([
    detailsForOrders(orders),
    safeGetAll(() => db.collection('workers')),
    safeGetAll(() => db.collection('companies')),
    safeGetAll(() => db.collection('monthly_notes').where({ month: _.gte(startMonth).and(_.lte(endMonth)) })),
    // 计时记录服务端按日期字符串范围过滤：注意口径与原客户端过滤一致（按月粒度，
    // 起止月的整月都算），不能用起止日的精确日期，否则月初记录会被误排除
    safeGetAll(() => db.collection('time_records').where({ date: _.gte(`${startMonth}-01`).and(_.lte(`${endMonth}-31`)) })),
    safeGetAll(() => db.collection('worker_allowances').where({ month: _.gte(startMonth).and(_.lte(endMonth)) }))
  ]);
  // 客户端过滤：date 字段在起止月份范围内
  const monthTimeRecords = (timeRecords || []).filter(r => {
    const d = String(r.date || '');
    return d.slice(0, 7) >= startMonth && d.slice(0, 7) <= endMonth;
  });
  const rangeAllowances = (allowances || []).filter(x => !x.isRevoked);
  return doAggregation(orders, details, workers, companies, notes, `${startMonth}至${endMonth}`, monthTimeRecords, rangeAllowances);
}

// 共享聚合逻辑：buildSummary 和 buildRangeSummary 共用
function doAggregation(orders, details, workers, companies, notes, label, timeRecords = [], allowances = []) {
  const orderMap = Object.fromEntries(orders.map(x => [x._id, x]));
  const workerMap = Object.fromEntries(workers.map(x => [x._id, x]));
  const companyMap = Object.fromEntries(companies.map(x => [x._id, x]));
  const validDetails = details.filter(x => !x.isRevoked && orderMap[x.orderId]);

  const workerNotes = {};
  const companyNotes = {};
  (notes || []).forEach(n => {
    if (n.type === 'worker') workerNotes[n.targetId] = n.content;
    if (n.type === 'company') companyNotes[n.targetId] = n.content;
  });

  const workerGroups = {};
  validDetails.forEach(detail => {
    const order = orderMap[detail.orderId];
    const key = detail.workerId;
    if (!workerGroups[key]) {
      workerGroups[key] = {
        workerId: key,
        workerName: workerMap[key]?.name || '未知工人',
        note: workerNotes[key] || '',
        totalSalary: 0,
        details: []
      };
    }
    const subtotal = money(Number(detail.subtotal ?? accMul(Number(detail.completedQuantity || 0), Number(detail.unitPrice || 0))));
    workerGroups[key].totalSalary = accAdd(workerGroups[key].totalSalary, subtotal);
    workerGroups[key].details.push({
      detailId: detail._id,
      orderId: detail.orderId,
      styleNumber: order.styleNumber || '',
      garment: detail.garment || '上衣',
      color: detail.color || '—',
      processName: detail.processName || '',
      quantity: Number(detail.completedQuantity || 0),
      unitPrice: Number(detail.unitPrice || 0),
      subtotal,
      sizeDetails: detail.sizeDetails || null,
      remark: detail.remark || '',
      imageList: order.imageList || [],
      _version: Number(detail._version || 0)
    });
  });
  const workerSummary = Object.values(workerGroups).map(group => ({
    ...group,
    details: group.details.sort((a, b) => `${a.styleNumber}${a.garment}${a.color}${a.processName}`.localeCompare(`${b.styleNumber}${b.garment}${b.color}${b.processName}`, 'zh-CN'))
  })).sort((a, b) => a.workerName.localeCompare(b.workerName, 'zh-CN'));

  // ====== 合并计时记录到工人工资 ======
  (timeRecords || []).forEach(tr => {
    const key = tr.workerId;
    if (!workerMap[key]) return; // 工人已删除，跳过
    const amount = money(Number(tr.amount || 0));
    if (amount <= 0) return;
    // 找到或创建该工人的分组
    let group = workerGroups[key];
    if (!group) {
      group = {
        workerId: key,
        workerName: workerMap[key]?.name || '未知工人',
        note: '',
        totalSalary: 0,
        details: []
      };
      workerGroups[key] = group;
    }
    group.totalSalary = accAdd(group.totalSalary, amount);
    group.details.push({
      detailId: tr._id || 'time_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
      orderId: tr.orderId || '',
      styleNumber: '⏱ 计时',
      garment: '—',
      color: '—',
      processName: tr.processName || '计时工序',
      quantity: Number(tr.hours || 0),
      unitPrice: Number(tr.hourlyRate || 0),
      subtotal: amount,
      sizeDetails: null,
      remark: tr.remark || '',
      imageList: [],
      // 必须回传真实版本号：硬编码 0 会让客户端把过期版本当 expectedVersion 提交，
      // 计时记录首次编辑成功（服务端版本+1）后即永远冲突
      _version: Number(tr._version || 0),
      // 标记为计时记录，前端渲染时区分展示
      type: 'time',
      hours: Number(tr.hours || 0),
      hourlyRate: Number(tr.hourlyRate || 0),
      timeAmount: amount,
      timeDate: tr.date || ''
    });
  });

  // ====== 合并工人补贴/扣款到工资（正数补贴、负数扣款）======
  (allowances || []).forEach(al => {
    const key = al.workerId;
    if (!workerMap[key]) return; // 工人已删除，跳过
    const amt = money(Number(al.amount || 0));
    if (!amt) return; // 金额为0跳过
    let group = workerGroups[key];
    if (!group) {
      group = {
        workerId: key,
        workerName: workerMap[key]?.name || '未知工人',
        note: '',
        totalSalary: 0,
        details: []
      };
      workerGroups[key] = group;
    }
    group.totalSalary = accAdd(group.totalSalary, amt);
    const isSubsidy = amt >= 0;
    group.details.push({
      workerId: key,
      workerName: workerMap[key]?.name || '未知工人',
      detailId: al._id,
      orderId: '',
      styleNumber: (isSubsidy ? '＋ ' : '－ ') + (al.name || (isSubsidy ? '补贴' : '扣款')),
      garment: '—',
      color: '—',
      processName: al.name || (isSubsidy ? '补贴' : '扣款'),
      quantity: 1,
      unitPrice: amt,
      subtotal: amt,
      sizeDetails: null,
      remark: al.remark || '',
      imageList: [],
      _version: Number(al._version || 0),
      // 标记为补贴/扣款，前端渲染与 PDF 区分展示
      type: 'allowance',
      allowanceName: al.name || '',
      allowanceAmount: amt,
      allowanceRemark: al.remark || ''
    });
  });

  // 重新排序 workerSummary（含计时记录后）
  const workerSummaryFinal = Object.values(workerGroups).map(group => ({
    ...group,
    details: group.details.sort((a, b) => `${a.styleNumber}${a.garment}${a.color}${a.processName}`.localeCompare(`${b.styleNumber}${b.garment}${b.color}${b.processName}`, 'zh-CN'))
  })).sort((a, b) => a.workerName.localeCompare(b.workerName, 'zh-CN'));

  const companyGroups = {};
  orders.forEach(order => {
    const orderDetails = validDetails.filter(x => x.orderId === order._id);
    const itemRows = normalizeItems(order.items, order.totalQuantity);
    const compId = order.companyId || 'unassigned';
    const compName = companyMap[order.companyId]?.name || '未填写公司';

    if (!companyGroups[compId]) {
      companyGroups[compId] = {
        companyId: order.companyId || '',
        companyName: compName,
        note: companyNotes[compId] || companyNotes[compName] || '',
        totalReceivable: 0,
        totalCompletedQty: 0,
        styles: []
      };
    }

    const styleItemDetails = [];
    let styleCompletedQty = 0;
    let styleReceivable = 0;

    itemRows.forEach(item => {
      const matching = orderDetails.filter(x => (x.garment || '上衣') === item.garment && (x.color || '') === item.color);
      const processTotals = {};
      matching.forEach(x => {
        processTotals[x.processName] = (processTotals[x.processName] || 0) + Number(x.completedQuantity || 0);
      });
      let completedQuantity = Object.keys(processTotals).length ? Math.max(...Object.values(processTotals)) : 0;
      if (order.status === '已完成') {
        completedQuantity = Math.max(completedQuantity, Number(item.quantity || 0));
      }
      const amount = money(accMul(completedQuantity, Number(order.companyUnitPrice || 0)));
      styleItemDetails.push({
        key: `${item.garment}_${item.color || '—'}`, // 前端 wx:key 用（同款下 类型+颜色 唯一）
        garment: item.garment,
        color: item.color || '—',
        orderQuantity: item.quantity,
        completedQuantity,
        companyUnitPrice: Number(order.companyUnitPrice || 0),
        receivable: amount
      });
      styleCompletedQty += completedQuantity;
      styleReceivable = accAdd(styleReceivable, amount);
    });

    const styleKey = `${order.companyId || ''}__${order.styleNumber || ''}`;
    companyGroups[compId].styles.push({
      orderId: order._id,
      companyId: order.companyId || '',
      companyName: compName,
      styleNumber: order.styleNumber || '未命名款号',
      companyUnitPrice: Number(order.companyUnitPrice || 0),
      note: companyNotes[styleKey] || '',
      completedQuantity: styleCompletedQty,
      receivable: styleReceivable,
      itemDetails: styleItemDetails,
      imageList: order.imageList || [],
      _version: Number(order._version || 0)
    });

    companyGroups[compId].totalReceivable = accAdd(companyGroups[compId].totalReceivable, styleReceivable);
    companyGroups[compId].totalCompletedQty += styleCompletedQty;
  });

  const companyStatements = Object.values(companyGroups).map(c => ({
    ...c,
    styles: c.styles.sort((a, b) => a.styleNumber.localeCompare(b.styleNumber, 'zh-CN'))
  })).sort((a, b) => a.companyName.localeCompare(b.companyName, 'zh-CN'));

  return { month: label, workerSummary: workerSummaryFinal, companyStatements };
}

async function exportWorkbook(summary, options = {}) {
  const { titlePrefix = '本月', label = summary.month, filename = `${summary.month}-工资与对账.xlsx` } = options;
  const ExcelJS = getExcelJS();
  const workbook = new ExcelJS.Workbook();
  workbook.creator = '生产管理小程序';
  workbook.created = new Date();
  const summarySheet = workbook.addWorksheet('工资汇总');
  summarySheet.columns = [
    { header: '工人', key: 'workerName', width: 18 },
    { header: `${titlePrefix}总工资`, key: 'totalSalary', width: 16 },
    { header: '备注', key: 'note', width: 26 }
  ];
  summary.workerSummary.forEach(x => summarySheet.addRow({ workerName: x.workerName, totalSalary: x.totalSalary, note: x.note || '' }));
  styleSheet(summarySheet, [`${titlePrefix}工资汇总`, `时间：${label}`], 3);
  summarySheet.getColumn('totalSalary').numFmt = '0.00';

  summary.workerSummary.forEach((worker, index) => {
    const sheet = workbook.addWorksheet(uniqueSheetName(workbook, worker.workerName || `工人${index + 1}`));
    const baseCols = [
      { header: '款号', key: 'styleNumber', width: 12 }, { header: '颜色', key: 'color', width: 8 },
      { header: '完成件数/小时数', key: 'quantity', width: 12 }
    ];
    const tailCols = [{ header: '单价/时薪', key: 'unitPrice', width: 10 }, { header: '小计', key: 'subtotal', width: 10 }, { header: '备注', key: 'remark', width: 8 }];
    sheet.columns = [...baseCols, ...tailCols];
    worker.details.forEach(x => {
      const isTime = x.type === 'time';
      const row = {
        ...x,
        quantity: isTime ? `${x.hours || 0} 小时` : Number(x.quantity || 0),
        unitPrice: isTime ? Number(x.hourlyRate || 0) : Number(x.unitPrice || 0),
        subtotal: Number(x.subtotal || 0)
      };
      sheet.addRow(row);
    });
    sheet.addRow({ styleNumber: '合计', subtotal: worker.totalSalary });
    if (worker.note) {
      sheet.addRow({ styleNumber: `备注：${worker.note}` });
    }
	styleSheet(sheet, [`${worker.workerName}工资单`, `时间：${label}${worker.note ? ' | 备注：' + worker.note : ''}`], 6);
	// 工人工资单打印布局：A4纵向（窄表）+ 整表缩放至1页（fitToPage+fitToWidth:1+fitToHeight:1，保证一张A4打印完全）
	sheet.pageSetup = {
	  paperSize: 9, orientation: 'portrait', printTitlesRow: '1:3',
	  margins: { left: 0.5, right: 0.5, top: 0.5, bottom: 0.5, header: 0.3, footer: 0.3 },
	  horizontalCentered: true,
	  fitToPage: true,
	  fitToWidth: 1,
	  fitToHeight: 1
	};
	sheet.getColumn('unitPrice').numFmt = '0.00'; sheet.getColumn('subtotal').numFmt = '0.00';
	  });

  const companySheet = workbook.addWorksheet('公司对账汇总');
  companySheet.columns = [
    { header: '公司', key: 'companyName', width: 20 }, { header: '款号', key: 'styleNumber', width: 18 }, { header: '产品类型', key: 'garment', width: 14 },
    { header: '颜色', key: 'color', width: 12 }, { header: '订单件数', key: 'orderQuantity', width: 12 }, { header: '完成件数', key: 'completedQuantity', width: 12 },
    { header: '公司单价', key: 'companyUnitPrice', width: 12 }, { header: '应收金额', key: 'receivable', width: 14 }, { header: '备注', key: 'note', width: 24 }
  ];
  summary.companyStatements.forEach(comp => {
    comp.styles.forEach(statement => {
      statement.itemDetails.forEach((item, idx) => {
        companySheet.addRow({
          companyName: comp.companyName,
          styleNumber: statement.styleNumber,
          ...item,
          note: idx === 0 ? (statement.note || comp.note || '') : ''
        });
      });
    });
  });
  styleSheet(companySheet, ['公司对账汇总表', `时间：${label}`], 9);
  companySheet.getColumn('companyUnitPrice').numFmt = '0.00'; companySheet.getColumn('receivable').numFmt = '0.00';

  const buffer = await workbook.xlsx.writeBuffer();
  const upload = await cloud.uploadFile({ cloudPath: `exports/${filename}`, fileContent: Buffer.from(buffer) });
  return upload.fileID;
}

// 自定义时间范围导出：复用 exportWorkbook，替换标题和文件名
async function exportRangeWorkbook(summary, startDate, endDate) {
  const startMonth = String(startDate).slice(0, 7);
  const endMonth = String(endDate).slice(0, 7);
  return exportWorkbook(summary, {
    titlePrefix: '时间段',
    label: `${startMonth}至${endMonth}`,
    filename: `工资报表_${startMonth}至${endMonth}.xlsx`
  });
}

async function exportWorkerWorkbook(summary, workerId, workerName) {
  const worker = (summary.workerSummary || []).find(x => (workerId && x.workerId === workerId) || (workerName && x.workerName === workerName));
  if (!worker) throw new Error('未找到该工人的工资明细');
  const ExcelJS = getExcelJS();
  const workbook = new ExcelJS.Workbook();
  workbook.creator = '生产管理小程序';
  workbook.created = new Date();
  const sheet = workbook.addWorksheet(`${worker.workerName || '工人'}工资单`);
  const baseCols = [
    { header: '款号', key: 'styleNumber', width: 12 },
    { header: '颜色', key: 'color', width: 8 },
    { header: '完成件数/小时数', key: 'quantity', width: 12 }
  ];
  const tailCols = [{ header: '单价/时薪', key: 'unitPrice', width: 10 }, { header: '小计', key: 'subtotal', width: 10 }, { header: '备注', key: 'remark', width: 8 }];
    sheet.columns = [...baseCols, ...tailCols];
    worker.details.forEach(x => {
      const isTime = x.type === 'time';
      const row = {
        ...x,
        quantity: isTime ? `${x.hours || 0} 小时` : Number(x.quantity || 0),
        unitPrice: isTime ? Number(x.hourlyRate || 0) : Number(x.unitPrice || 0),
        subtotal: Number(x.subtotal || 0)
      };
      sheet.addRow(row);
    });
    sheet.addRow({ styleNumber: '合计', subtotal: worker.totalSalary });
    if (worker.note) {
      sheet.addRow({ styleNumber: `备注：${worker.note}` });
    }
	styleSheet(sheet, [`${worker.workerName}工资单`, `月份：${summary.month}${worker.note ? ' | 备注：' + worker.note : ''}`], 6);
	// 工人工资单打印布局：A4纵向（窄表）+ 整表缩放至1页（fitToPage+fitToWidth:1+fitToHeight:1，保证一张A4打印完全）
	sheet.pageSetup = {
	  paperSize: 9, orientation: 'portrait', printTitlesRow: '1:3',
	  margins: { left: 0.5, right: 0.5, top: 0.5, bottom: 0.5, header: 0.3, footer: 0.3 },
	  horizontalCentered: true,
	  fitToPage: true,
	  fitToWidth: 1,
	  fitToHeight: 1
	};
	sheet.getColumn('unitPrice').numFmt = '0.00';
	sheet.getColumn('subtotal').numFmt = '0.00';

    const buffer = await workbook.xlsx.writeBuffer();
    const safeName = String(worker.workerName || '工人').replace(/[\\/?*\[\]:]/g, '');
    const upload = await cloud.uploadFile({ cloudPath: `exports/${summary.month}-${safeName}-工资单.xlsx`, fileContent: Buffer.from(buffer) });
    return upload.fileID;
  }

async function exportCompanyWorkbook(summary, companyId, companyName) {
  const comp = (summary.companyStatements || []).find(x => (companyId && x.companyId === companyId) || (companyName && x.companyName === companyName));
  if (!comp) throw new Error('未找到该公司对账数据');

  // 查询该公司当月的杂项费用：优先按 companyId 关联，兼容迁移前仅存公司名称的存量数据
  let miscFees = [];
  try {
    const _ = db.command;
    const miscRes = await db.collection('misc_fees').where(_.or([
      { companyId: comp.companyId, month: summary.month },
      { company: comp.companyName, month: summary.month }
    ])).get();
    miscFees = miscRes.data || [];
  } catch (e) {
    console.warn('查询杂项费用失败', e);
  }
  const miscTotal = miscFees.reduce((sum, f) => sum + Number(f.totalAmount || 0), 0);

  const ExcelJS = getExcelJS();
  const workbook = new ExcelJS.Workbook();
  workbook.creator = '生产管理小程序';
  workbook.created = new Date();
  const sheet = workbook.addWorksheet(`${comp.companyName || '公司'}对账单`);
  sheet.columns = [
    { header: '款号', key: 'styleNumber', width: 18 },
    { header: '产品类型', key: 'garment', width: 14 },
    { header: '颜色', key: 'color', width: 12 },
    { header: '订单件数', key: 'orderQuantity', width: 12 },
    { header: '完成件数', key: 'completedQuantity', width: 12 },
    { header: '公司单价', key: 'companyUnitPrice', width: 12 },
    { header: '应收金额', key: 'receivable', width: 14 },
    { header: '备注', key: 'note', width: 24 }
  ];
  comp.styles.forEach(statement => {
    statement.itemDetails.forEach((item, idx) => {
      sheet.addRow({
        styleNumber: statement.styleNumber,
        ...item,
        note: idx === 0 ? (statement.note || '') : ''
      });
    });
  });
  sheet.addRow({ styleNumber: '款式合计', completedQuantity: comp.totalCompletedQty, receivable: comp.totalReceivable });

  // 杂项费用区域
  if (miscFees.length > 0) {
    sheet.addRow({}); // 空一行
    sheet.addRow({ styleNumber: '其他费用' });
    miscFees.forEach((fee, idx) => {
      sheet.addRow({
        styleNumber: fee.name,
        completedQuantity: fee.quantity != null ? fee.quantity : '',
        companyUnitPrice: fee.unitPrice != null ? fee.unitPrice : '',
        receivable: fee.totalAmount,
        note: fee.remark || ''
      });
    });
    sheet.addRow({ styleNumber: '费用小计', receivable: miscTotal });
    sheet.addRow({ styleNumber: '公司总计', receivable: Number(comp.totalReceivable || 0) + miscTotal });
  }

  if (comp.note) {
    sheet.addRow({ styleNumber: `公司总备注：${comp.note}` });
  }
  styleSheet(sheet, [`${comp.companyName}本月对账单`, `月份：${summary.month}${comp.note ? ' | 备注：' + comp.note : ''}`], 8);
  sheet.getColumn('companyUnitPrice').numFmt = '0.00';
  sheet.getColumn('receivable').numFmt = '0.00';

  const buffer = await workbook.xlsx.writeBuffer();
  const safeComp = String(comp.companyName || '公司').replace(/[\\/?*\[\]:]/g, '');
  const upload = await cloud.uploadFile({ cloudPath: `exports/${summary.month}-${safeComp}-对账单.xlsx`, fileContent: Buffer.from(buffer) });
  return upload.fileID;
}

// ================= PDF 导出（pdfmake，A4 横向黑白，直接生成，无需 Excel 转换） =================
// pdfmake 体积大，懒加载单例；黑体随云函数打包，normal/bold 共用（黑体本身粗，标题靠字号区分）
let _pdfPrinter = null;
function getPdfPrinter() {
  if (!_pdfPrinter) {
    const path = require('path');
    const PdfPrinter = require('pdfmake/src/printer');
    const fontPath = path.join(__dirname, 'fonts', 'SimHei.ttf');
    _pdfPrinter = new PdfPrinter({
      SimHei: { normal: fontPath, bold: fontPath, italics: fontPath, bolditalics: fontPath }
    });
  }
  return _pdfPrinter;
}

function renderPdfBuffer(docDefinition) {
  return new Promise((resolve, reject) => {
    try {
      const doc = getPdfPrinter().createPdfKitDocument(docDefinition);
      const chunks = [];
      doc.on('data', c => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      doc.end();
    } catch (e) { reject(e); }
  });
}

// 黑白打印表格线（细黑线，无填充）
const PDF_GRID_LAYOUT = {
  hLineWidth: () => 0.5,
  vLineWidth: () => 0.5,
  hLineColor: () => '#000000',
  vLineColor: () => '#000000',
  paddingLeft: () => 4,
  paddingRight: () => 4,
  paddingTop: () => 3,
  paddingBottom: () => 3
};

function fmt(n) {
  return Number(n || 0).toFixed(2);
}
function hcell(text) {
  return { text, bold: true, alignment: 'center' };
}

// 单个工人工资单 PDF 内容（6 列：款号/颜色/完成件数·小时/单价·时薪/小计/备注）
function workerWageDoc(worker, label) {
  const body = [[hcell('款号'), hcell('颜色'), hcell('完成件数/小时'), hcell('单价/时薪'), hcell('小计'), hcell('备注')]];
  worker.details.forEach(x => {
    let qty, price;
    if (x.type === 'time') { qty = `${x.hours || 0} 小时`; price = fmt(x.hourlyRate); }
    else if (x.type === 'allowance') { qty = '—'; price = '—'; }
    else { qty = String(x.quantity || 0); price = fmt(x.unitPrice); }
    body.push([
      { text: x.styleNumber || '' },
      { text: x.color || '—', alignment: 'center' },
      { text: qty, alignment: 'center' },
      { text: price, alignment: 'right' },
      { text: fmt(x.subtotal), alignment: 'right' },
      { text: x.remark || '' }
    ]);
  });
  body.push([
    { text: '合计', bold: true }, { text: '' }, { text: '' }, { text: '' },
    { text: fmt(worker.totalSalary), bold: true, alignment: 'right' }, { text: '' }
  ]);
  const content = [
    { text: `${worker.workerName}工资单`, fontSize: 16, bold: true, alignment: 'center' },
    { text: label, fontSize: 10, alignment: 'center', margin: [0, 2, 0, 8] },
    // 纵向 A4 的窄表列宽（可用宽约 539pt）：工资单是竖版普通文档，按常规"纵向"打印即可铺满一张纸
    { table: { headerRows: 1, widths: [120, 60, 90, 70, 75, '*'], body }, layout: PDF_GRID_LAYOUT }
  ];
  if (worker.note) content.push({ text: `备注：${worker.note}`, fontSize: 10, margin: [0, 8, 0, 0] });
  return {
    // 仅单人工资单 PDF 用这个 docDefinition（exportPDF 全月汇总只用本函数的 content，仍是横向）
    pageSize: 'A4', pageOrientation: 'portrait', pageMargins: [28, 28, 28, 28],
    content, defaultStyle: { font: 'SimHei', fontSize: 10 }
  };
}

// 全月里的“公司对账汇总表”内容
function companySummaryDoc(summary, label) {
  const cols = ['公司', '款号', '类型', '颜色', '订单', '完成', '单价', '应收', '备注'];
  const body = [cols.map(hcell)];
  summary.companyStatements.forEach(comp => {
    comp.styles.forEach(st => {
      st.itemDetails.forEach((it, idx) => {
        body.push([
          { text: idx === 0 ? comp.companyName : '', fontSize: 9 },
          { text: idx === 0 ? st.styleNumber : '', fontSize: 9 },
          { text: it.garment, fontSize: 9, alignment: 'center' },
          { text: it.color, fontSize: 9, alignment: 'center' },
          { text: String(it.orderQuantity || 0), fontSize: 9, alignment: 'center' },
          { text: String(it.completedQuantity || 0), fontSize: 9, alignment: 'center' },
          { text: fmt(it.companyUnitPrice), fontSize: 9, alignment: 'right' },
          { text: fmt(it.receivable), fontSize: 9, alignment: 'right' },
          { text: idx === 0 ? (st.note || comp.note || '') : '', fontSize: 9 }
        ]);
      });
    });
  });
  return [
    { text: '公司对账汇总表', fontSize: 16, bold: true, alignment: 'center' },
    { text: `时间：${label}`, fontSize: 10, alignment: 'center', margin: [0, 2, 0, 8] },
    { table: { headerRows: 1, widths: [110, 120, 55, 55, 50, 50, 60, 70, '*'], body }, layout: PDF_GRID_LAYOUT }
  ];
}

// 全月 PDF：工资汇总 + 每个工人工资单（分页）+ 公司对账汇总（分页）
async function exportPDF(summary, options = {}) {
  const { titlePrefix = '本月', label = summary.month, filename = `${summary.month}-工资与对账.pdf` } = options;
  const sumBody = [[hcell('工人'), hcell(`${titlePrefix}总工资`), hcell('备注')]];
  summary.workerSummary.forEach(w => {
    sumBody.push([
      { text: w.workerName },
      { text: fmt(w.totalSalary), alignment: 'right' },
      { text: w.note || '' }
    ]);
  });
  const content = [
    { text: `${titlePrefix}工资汇总`, fontSize: 16, bold: true, alignment: 'center' },
    { text: `时间：${label}`, fontSize: 10, alignment: 'center', margin: [0, 2, 0, 8] },
    { table: { headerRows: 1, widths: [180, 160, '*'], body: sumBody }, layout: PDF_GRID_LAYOUT }
  ];
  summary.workerSummary.forEach(w => {
    const wc = workerWageDoc(w, `时间：${label}`);
    wc.content[0].pageBreak = 'before';
    content.push(...wc.content);
  });
  const cs = companySummaryDoc(summary, label);
  cs[0].pageBreak = 'before';
  content.push(...cs);

  const docDefinition = {
    pageSize: 'A4', pageOrientation: 'landscape', pageMargins: [28, 28, 28, 28],
    content, defaultStyle: { font: 'SimHei', fontSize: 10 }
  };
  const buffer = await renderPdfBuffer(docDefinition);
  const upload = await cloud.uploadFile({ cloudPath: `exports/${filename}`, fileContent: buffer });
  return upload.fileID;
}

function exportRangePDF(summary, startDate, endDate) {
  const startMonth = String(startDate).slice(0, 7);
  const endMonth = String(endDate).slice(0, 7);
  return exportPDF(summary, {
    titlePrefix: '时间段',
    label: `${startMonth}至${endMonth}`,
    filename: `工资报表_${startMonth}至${endMonth}.pdf`
  });
}

async function exportWorkerPDF(summary, workerId, workerName) {
  const worker = (summary.workerSummary || []).find(x => (workerId && x.workerId === workerId) || (workerName && x.workerName === workerName));
  if (!worker) throw new Error('未找到该工人的工资明细');
  const dd = workerWageDoc(worker, `月份：${summary.month}`);
  const buffer = await renderPdfBuffer(dd);
  const safeName = String(worker.workerName || '工人').replace(/[\\/?*\[\]:]/g, '');
  const upload = await cloud.uploadFile({ cloudPath: `exports/${summary.month}-${safeName}-工资单.pdf`, fileContent: buffer });
  return upload.fileID;
}

async function exportCompanyPDF(summary, companyId, companyName) {
  const comp = (summary.companyStatements || []).find(x => (companyId && x.companyId === companyId) || (companyName && x.companyName === companyName));
  if (!comp) throw new Error('未找到该公司对账数据');

  // 查询该公司当月杂项费用（与 Excel 版口径一致）
  let miscFees = [];
  try {
    const _ = db.command;
    const miscRes = await db.collection('misc_fees').where(_.or([
      { companyId: comp.companyId, month: summary.month },
      { company: comp.companyName, month: summary.month }
    ])).get();
    miscFees = miscRes.data || [];
  } catch (e) {
    console.warn('查询杂项费用失败', e);
  }
  const miscTotal = miscFees.reduce((s, f) => s + Number(f.totalAmount || 0), 0);

  const cols = ['款号', '类型', '颜色', '订单件数', '完成件数', '公司单价', '应收金额', '备注'];
  const body = [cols.map(hcell)];
  comp.styles.forEach(st => {
    st.itemDetails.forEach((it, idx) => {
      body.push([
        { text: idx === 0 ? st.styleNumber : '' },
        { text: it.garment, alignment: 'center' },
        { text: it.color, alignment: 'center' },
        { text: String(it.orderQuantity || 0), alignment: 'center' },
        { text: String(it.completedQuantity || 0), alignment: 'center' },
        { text: fmt(it.companyUnitPrice), alignment: 'right' },
        { text: fmt(it.receivable), alignment: 'right' },
        { text: idx === 0 ? (st.note || '') : '' }
      ]);
    });
  });
  body.push([
    { text: '款式合计', bold: true }, { text: '' }, { text: '' }, { text: '' },
    { text: String(comp.totalCompletedQty || 0), bold: true, alignment: 'center' },
    { text: '' },
    { text: fmt(comp.totalReceivable), bold: true, alignment: 'right' },
    { text: '' }
  ]);
  const content = [
    { text: `${comp.companyName}本月对账单`, fontSize: 16, bold: true, alignment: 'center' },
    { text: `月份：${summary.month}${comp.note ? ' | 备注：' + comp.note : ''}`, fontSize: 10, alignment: 'center', margin: [0, 2, 0, 8] },
    { table: { headerRows: 1, widths: [150, 70, 70, 70, 70, 80, 95, '*'], body }, layout: PDF_GRID_LAYOUT }
  ];

  if (miscFees.length > 0) {
    const feeBody = [[hcell('费用名称'), hcell('数量'), hcell('单价'), hcell('金额'), hcell('备注')]];
    miscFees.forEach(f => {
      feeBody.push([
        { text: f.name || '' },
        { text: f.quantity != null ? String(f.quantity) : '', alignment: 'center' },
        { text: f.unitPrice != null ? fmt(f.unitPrice) : '', alignment: 'right' },
        { text: fmt(f.totalAmount), alignment: 'right' },
        { text: f.remark || '' }
      ]);
    });
    feeBody.push([
      { text: '费用小计', bold: true }, { text: '' }, { text: '' },
      { text: fmt(miscTotal), bold: true, alignment: 'right' }, { text: '' }
    ]);
    content.push({ text: '其他费用', fontSize: 12, bold: true, margin: [0, 12, 0, 6] });
    content.push({ table: { headerRows: 1, widths: ['*', 70, 90, 100, 200], body: feeBody }, layout: PDF_GRID_LAYOUT });
    content.push({
      text: `公司总计（应收 + 费用）：¥${fmt(Number(comp.totalReceivable || 0) + miscTotal)}`,
      bold: true, fontSize: 12, alignment: 'right', margin: [0, 10, 0, 0]
    });
  }

  const docDefinition = {
    pageSize: 'A4', pageOrientation: 'landscape', pageMargins: [28, 28, 28, 28],
    content, defaultStyle: { font: 'SimHei', fontSize: 10 }
  };
  const buffer = await renderPdfBuffer(docDefinition);
  const safeComp = String(comp.companyName || '公司').replace(/[\\/?*\[\]:]/g, '');
  const upload = await cloud.uploadFile({ cloudPath: `exports/${summary.month}-${safeComp}-对账单.pdf`, fileContent: buffer });
  return upload.fileID;
}

function normalizeItems(items, legacyTotal) {
  const source = Array.isArray(items) && items.length ? items : [{ garment: '上衣', color: '', quantity: legacyTotal || 0 }];
  return source.map(x => ({ garment: x.garment || '上衣', color: x.color || '', quantity: Number(x.quantity || 0) }));
}

function styleSheet(sheet, titleRows, columnCount) {
  sheet.spliceRows(1, 0, [titleRows[0]], [titleRows[1]]);
  sheet.mergeCells(1, 1, 1, columnCount); sheet.mergeCells(2, 1, 2, columnCount);
  sheet.getCell('A1').font = { bold: true, size: 16 };
  sheet.getCell('A2').font = { size: 11 };
  // 表头：黑色加粗 + 自动换行（黑白打印，去掉蓝色填充）
  sheet.getRow(3).font = { bold: true };
  sheet.getRow(3).alignment = { vertical: 'middle', wrapText: true };
  // 黑白打印清晰边框：标题区（合并主格）外框 + 数据区网格线
  const b = { style: 'thin', color: { argb: 'FF000000' } };
  const border = { top: b, left: b, bottom: b, right: b };
  sheet.getCell('A1').border = border;
  sheet.getCell('A2').border = border;
  const lastRow = sheet.rowCount;
  for (let r = 3; r <= lastRow; r++) {
    for (let c = 1; c <= columnCount; c++) {
      sheet.getCell(r, c).border = border;
    }
  }
  sheet.views = [{ state: 'frozen', ySplit: 3 }];
}

function uniqueSheetName(workbook, raw) {
  const base = String(raw).replace(/[\\/?*\[\]:]/g, '').slice(0, 28) || '工资单';
  let name = base, index = 2;
  while (workbook.getWorksheet(name)) name = `${base.slice(0, 27)}${index++}`;
  return name;
}

// 尺码排序：码数模式按 ALPHA_SIZES 顺序，长度模式按数字顺序
const ALPHA_SIZES = ['5XS', '4XS', '3XS', '2XS', 'XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', '5XL'];
function sortSizes(sizes) {
  return sizes.sort((a, b) => {
    const na = Number(a), nb = Number(b);
    if (!isNaN(na) && !isNaN(nb)) return na - nb;
    const ia = ALPHA_SIZES.indexOf(a), ib = ALPHA_SIZES.indexOf(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return String(a).localeCompare(String(b));
  });
}

// 全局搜索：拉取所有未冲正工票，按工人分组，列出每个工人的各月工资
async function searchWorkerGlobal() {
  const [orders, details, workers, timeRecords, allowances] = await Promise.all([
    safeGetAll(() => db.collection('production_orders')),
    safeGetAll(() => db.collection('work_details')),
    safeGetAll(() => db.collection('workers')),
    safeGetAll(() => db.collection('time_records')),
    safeGetAll(() => db.collection('worker_allowances'))
  ]);
  const orderMap = Object.fromEntries(orders.map(x => [x._id, x]));
  const workerMap = Object.fromEntries(workers.map(x => [x._id, x]));
  const groups = {};
  details.forEach(detail => {
    if (detail.isRevoked) return;
    const order = orderMap[detail.orderId];
    if (!order) return;
    const workerId = detail.workerId;
    if (!workerId) return;
    if (!groups[workerId]) {
      groups[workerId] = { workerId, workerName: workerMap[workerId]?.name || '未知工人', monthMap: {}, totalSalary: 0 };
    }
    const month = order.month || '未知月份';
    const subtotal = money(Number(detail.subtotal ?? accMul(Number(detail.completedQuantity || 0), Number(detail.unitPrice || 0))));
    groups[workerId].monthMap[month] = accAdd(groups[workerId].monthMap[month] || 0, subtotal);
    groups[workerId].totalSalary = accAdd(groups[workerId].totalSalary, subtotal);
  });
  // 合并计时记录
  (timeRecords || []).forEach(tr => {
    const workerId = tr.workerId;
    if (!workerId) return;
    const amount = money(Number(tr.amount || 0));
    if (amount <= 0) return;
    const month = String(tr.date || '').slice(0, 7) || '未知月份';
    if (!groups[workerId]) {
      groups[workerId] = { workerId, workerName: workerMap[workerId]?.name || '未知工人', monthMap: {}, totalSalary: 0 };
    }
    groups[workerId].monthMap[month] = accAdd(groups[workerId].monthMap[month] || 0, amount);
    groups[workerId].totalSalary = accAdd(groups[workerId].totalSalary, amount);
  });
  // 合并工人补贴/扣款（与当月口径一致：正补贴、负扣款，按月归集）
  (allowances || []).forEach(al => {
    if (al.isRevoked) return;
    const workerId = al.workerId;
    if (!workerId) return;
    const amt = money(Number(al.amount || 0));
    if (!amt) return;
    const month = al.month || '未知月份';
    if (!groups[workerId]) {
      groups[workerId] = { workerId, workerName: (workerMap[workerId] && workerMap[workerId].name) || '未知工人', monthMap: {}, totalSalary: 0 };
    }
    groups[workerId].monthMap[month] = accAdd(groups[workerId].monthMap[month] || 0, amt);
    groups[workerId].totalSalary = accAdd(groups[workerId].totalSalary, amt);
  });
  const results = Object.values(groups)
    .map(g => ({
      workerId: g.workerId,
      workerName: g.workerName,
      totalSalary: money(g.totalSalary),
      months: Object.entries(g.monthMap)
        .sort((a, b) => b[0].localeCompare(a[0]))
        .map(([month, amount]) => ({ month, amount: money(amount) }))
    }))
    .sort((a, b) => b.totalSalary - a.totalSalary);
  return { results };
}

async function safeGetAll(queryGetter) {
  try {
    const query = typeof queryGetter === 'function' ? queryGetter() : queryGetter;
    const result = [];
    let skip = 0;
    while (true) {
      const page = await query.skip(skip).limit(1000).get();
      result.push(...page.data);
      if (page.data.length < 1000) return result;
      skip += 1000;
    }
  } catch (error) {
    const msg = String(error?.message || error?.errMsg || '');
    // 集合尚未创建（首次使用）＝确实无数据，静默返回空
    if (msg.includes('not exist') || error?.errCode === -502005) return [];
    // 权限/超时等真实故障必须上抛，让前端弹错误提示，而不是把故障伪装成“本月无数据”
    console.error('safeGetAll 查询失败（上抛调用方）:', msg);
    throw error;
  }
}

