// P0 #2 只读核对脚本：找出「_id 被复用复活」与「createdAt 与业务时间明显不符」的工票。
// —— 本脚本严格只读：仅使用 get() / skip() / limit() / field() / where() / count()，
//    不含 add / update / set / remove / createCollection，不产生任何写操作。
//
// 执行方式与 scripts/init-db.js 相同（在 scripts/ 目录已 npm i wx-server-sdk 的前提下）：
//   CLOUD_ENV_ID=你的环境ID node scripts/verify-p0-2.js
//
// 背景（为什么要查这个）：
//   cloudfunctions/workDetailService/index.js:18-20 的 baseIdOf() 用
//     [orderId, processName, workerId, garment, color].join('_')
//   生成确定性主键 _id；:110 add() 撞主键时，:112-123 的 catch 分支会把已软删
//   （isRevoked:true）的旧记录「重新激活」，而 :107 的 docData 带了
//     createdAt: db.serverDate()
//   → 复活时 createdAt 被就地改写成「现在」，历史时间丢失。
//
// 判定口径（三组，互不重叠）：
//   A 复活痕迹（最可靠）：同一条 _id 在 revoke_logs 里有多条 status='active' 的「删除工票」日志。
//     依据：删除时 cloudfunctions/monthlySummary/index.js:267-274 写一条 active 日志；
//           若之后同槽位被复活并再次删除，会再写一条，而旧日志永远不会被置为非 active
//           （列表页只是「显示」为已失效·位置被占用，见 :346-351，不落库改状态）。
//     所以 count(active 删除工票日志, originalDetailId = 该 _id) >= 2 ⇒ 该槽位被复用至少一次。
//   B 时间错位：当前未作废工票的 createdAt 晚于其「订单创建时间 + 阈值」，
//     或晚于同订单其他工票的最新 updatedAt 过多 ⇒ 疑似被改写成建单很久之后的时刻。
//     阈值 SHIFT_DAYS 默认 30 天，可用环境变量 SHIFT_DAYS 覆盖。
//   C 订单级概览：每个订单的工票 createdAt 最早/最晚、以及是否存在「工票 createdAt 晚于订单 createDate」
//     的反常（正常报工必晚于建单，此项仅用于识别"晚得离谱"的，故用 A/B 交叉印证）。
//
// 输出：A/B/C 三组的统计数字与最多 SHOW_LIMIT 条明细，附人工核账所需字段。
// 注意：C 组本身不代表脏数据（报工晚于建单是正常的），只作为交叉印证材料。

const cloud = require('wx-server-sdk');
cloud.init({ env: process.env.CLOUD_ENV_ID || cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

const PAGE = 100;                                  // 云函数端单页上限 1000，取 100 便于看进度
const SHOW_LIMIT = Number(process.env.SHOW_LIMIT) || 50;
const SHIFT_DAYS = Number(process.env.SHIFT_DAYS) || 30;
const DAY_MS = 24 * 60 * 60 * 1000;

// 只读分页遍历（服务端 get 单次上限 1000，这里固定 100 便于观察进度）
async function readAll(makeQuery, label) {
  const out = [];
  let skip = 0;
  for (;;) {
    const res = await makeQuery().skip(skip).limit(PAGE).get();
    const rows = (res && res.data) || [];
    out.push.apply(out, rows);
    if (rows.length < PAGE) break;
    skip += PAGE;
    if (skip % 2000 === 0) console.log('  · ' + label + ' 已读 ' + out.length + ' 条…');
  }
  return out;
}

function ts(v) {
  if (!v) return NaN;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : NaN;
}

function fmt(v) {
  const t = ts(v);
  if (!Number.isFinite(t)) return String(v === undefined ? '(无)' : v);
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

async function main() {
  console.log('=== P0 #2 只读核对：_id 复用 / createdAt 漂移 ===');
  console.log('阈值 SHIFT_DAYS = ' + SHIFT_DAYS + ' 天，明细上限 SHOW_LIMIT = ' + SHOW_LIMIT + '\n');

  // ---------- 读取基础数据 ----------
  console.log('[1/4] 读取 work_details（含已作废，用于统计槽位）…');
  const details = await readAll(
    () => db.collection('work_details').field({
      orderId: true, processName: true, workerId: true, workerName: true,
      garment: true, color: true, completedQuantity: true, subtotal: true,
      isRevoked: true, revokeRecordId: true, _version: true,
      createdAt: true, updatedAt: true
    }).orderBy('createdAt', 'asc'),
    'work_details'
  );
  console.log('  → work_details 共 ' + details.length + ' 条（其中已作废 ' +
    details.filter((x) => x.isRevoked === true).length + ' 条）\n');

  console.log('[2/4] 读取 revoke_logs 中「删除工票」日志…');
  const logs = await readAll(
    () => db.collection('revoke_logs').where({ modifyType: '删除工票' })
      .field({ _id: true, originalDetailId: true, status: true, operateTime: true, createdAt: true, oldValue: true })
      .orderBy('operateTime', 'asc'),
    'revoke_logs'
  );
  console.log('  → 删除工票日志共 ' + logs.length + ' 条\n');

  // ---------- A 组：同槽位多条 active 日志 = 复活痕迹 ----------
  const activeBySlot = new Map();
  logs.forEach((l) => {
    if (String(l.status || '') !== 'active') return;
    const id = String(l.originalDetailId || '');
    if (!id) return;
    if (!activeBySlot.has(id)) activeBySlot.set(id, []);
    activeBySlot.get(id).push(l);
  });
  const reusedSlots = [];
  activeBySlot.forEach((arr, id) => { if (arr.length >= 2) reusedSlots.push({ id: id, count: arr.length, logs: arr }); });
  reusedSlots.sort((a, b) => b.count - a.count);

  console.log('=== A 组：_id 被复用的槽位（同槽位 ≥2 条 active 删除日志）===');
  console.log('  命中槽位数：' + reusedSlots.length + ' 个');
  console.log('  涉及工票被删除总次数：' + reusedSlots.reduce((s, x) => s + x.count, 0) + ' 次\n');
  const detailById = new Map();
  details.forEach((d) => detailById.set(String(d._id || d.id || ''), d));
  reusedSlots.slice(0, SHOW_LIMIT).forEach((x, i) => {
    const cur = detailById.get(x.id);
    const times = x.logs.map((l) => fmt(l.operateTime || l.createdAt)).join(' | ');
    console.log('  ' + (i + 1) + '. _id=' + x.id);
    console.log('     删除 ' + x.count + ' 次，时间：' + times);
    if (cur) {
      console.log('     当前：isRevoked=' + (cur.isRevoked === true) + ' 版本=' + (cur._version === undefined ? '(无)' : cur._version) +
        ' createdAt=' + fmt(cur.createdAt) + ' updatedAt=' + fmt(cur.updatedAt));
      console.log('     内容：订单=' + cur.orderId + ' 工序=' + cur.processName + ' 工人=' + cur.workerName +
        ' 产品=' + cur.garment + ' 颜色=' + (String(cur.color || '').trim() || '(空)') + ' 件数=' + cur.completedQuantity);
    } else {
      console.log('     当前：该 _id 已不存在（可能已被彻底删除）');
    }
  });
  if (reusedSlots.length > SHOW_LIMIT) console.log('  …（仅显示前 ' + SHOW_LIMIT + ' 条）');
  console.log('');

  // ---------- B 组：createdAt 疑似漂移 ----------
  console.log('[3/4] 读取 production_orders（仅取判断所需字段）…');
  const orderIds = Array.from(new Set(details.map((d) => String(d.orderId || '')).filter(Boolean)));
  const orders = [];
  const CHUNK = 100;
  for (let i = 0; i < orderIds.length; i += CHUNK) {
    const chunk = orderIds.slice(i, i + CHUNK);
    const res = await db.collection('production_orders').where({ _id: db.command.in(chunk) })
      .field({ styleNumber: true, month: true, createDate: true, createdAt: true, status: true })
      .get();
    ((res && res.data) || []).forEach((o) => orders.push(o));
  }
  console.log('  → 涉及生产单 ' + orders.length + ' 条\n');
  const orderById = new Map();
  orders.forEach((o) => orderById.set(String(o._id || o.id || ''), o));

  // 同槽位最早的一条日志时间 = 该槽位「业务上第一次存在」的近似时刻
  const firstLogTime = new Map();
  logs.forEach((l) => {
    const id = String(l.originalDetailId || '');
    if (!id) return;
    const t = ts(l.operateTime || l.createdAt);
    if (!Number.isFinite(t)) return;
    if (!firstLogTime.has(id) || t < firstLogTime.get(id)) firstLogTime.set(id, t);
  });

  const suspicious = [];
  details.forEach((d) => {
    const id = String(d._id || d.id || '');
    const createdT = ts(d.createdAt);
    if (!Number.isFinite(createdT)) return;
    const order = orderById.get(String(d.orderId || ''));
    const orderT = order ? ts(order.createDate || order.createdAt) : NaN;
    const reasons = [];
    // B1：工票 createdAt 比订单建单时间晚 SHIFT_DAYS 以上，且该槽位历史上早就有日志
    if (Number.isFinite(orderT) && createdT - orderT > SHIFT_DAYS * DAY_MS) {
      reasons.push('晚于建单 ' + Math.round((createdT - orderT) / DAY_MS) + ' 天');
    }
    // B2：该槽位存在更早的删除日志，但当前记录的 createdAt 晚于那条日志
    //     → 记录"复活"后时间被推后，属复活漂移的强证据
    const firstT = firstLogTime.get(id);
    if (Number.isFinite(firstT) && createdT > firstT + DAY_MS &&
        String(d.revokeRecordId || '') === '' && d.isRevoked !== true) {
      reasons.push('createdAt 晚于本槽位首次删除日志 ' + Math.round((createdT - firstT) / DAY_MS) + ' 天');
    }
    if (reasons.length) suspicious.push({ d: d, order: order, reasons: reasons, orderT: orderT, createdT: createdT });
  });
  suspicious.sort((a, b) => (b.createdT - a.createdT));

  console.log('=== B 组：createdAt 与业务时间明显不符的工票 ===');
  console.log('  命中条数：' + suspicious.length + ' 条（阈值 ' + SHIFT_DAYS + ' 天）\n');
  suspicious.slice(0, SHOW_LIMIT).forEach((x, i) => {
    const d = x.d;
    const o = x.order;
    console.log('  ' + (i + 1) + '. _id=' + String(d._id || d.id || ''));
    console.log('     疑点：' + x.reasons.join('；'));
    console.log('     工票 createdAt=' + fmt(d.createdAt) + ' updatedAt=' + fmt(d.updatedAt));
    if (o) console.log('     订单：款号=' + o.styleNumber + ' 月=' + o.month + ' 建单=' + fmt(o.createDate || o.createdAt) + ' 状态=' + o.status);
    console.log('     工票：订单=' + d.orderId + ' 工序=' + d.processName + ' 工人=' + d.workerName +
      ' 产品=' + d.garment + ' 颜色=' + (String(d.color || '').trim() || '(空)') + ' 件数=' + d.completedQuantity);
  });
  if (suspicious.length > SHOW_LIMIT) console.log('  …（仅显示前 ' + SHOW_LIMIT + ' 条）');
  console.log('');

  // ---------- C 组：与 A 交叉印证 ----------
  const reusedIds = new Set(reusedSlots.map((x) => x.id));
  const both = suspicious.filter((x) => reusedIds.has(String(x.d._id || x.d.id || '')));
  console.log('=== C 组：A∩B 交叉印证（既是复用槽位、createdAt 又错位）===');
  console.log('  命中条数：' + both.length + ' 条');
  both.slice(0, SHOW_LIMIT).forEach((x, i) => {
    const d = x.d;
    console.log('  ' + (i + 1) + '. _id=' + String(d._id || d.id || '') +
      ' 款号=' + (x.order ? x.order.styleNumber : '(订单缺失)') +
      ' 工序=' + d.processName + ' 工人=' + d.workerName +
      ' 颜色=' + (String(d.color || '').trim() || '(空)') +
      ' createdAt=' + fmt(d.createdAt));
  });
  console.log('');

  // ---------- D 组：能否回填 createdAt ----------
  // 复活漂移的可还原性取决于 revoke_logs 快照：
  //   首次创建 T0 → 删除#1（快照记 T0）→ 复活（createdAt 改成 T1）→ 删除#2（快照记 T1）→ 复活（createdAt 改成 T2）
  // 所以「真正原值」只存在于该槽位**最早**那条日志的 snapshot.piece.createdAt 里。
  // 只有 A 组命中的槽位才需要逐条取快照（避免全量传输 snapshot 体积）。
  console.log('[4/4] 对 A 组命中槽位读取最早的删除快照，评估可否回填…');
  const restoreReport = [];
  for (const x of reusedSlots.slice(0, SHOW_LIMIT)) {
    let earliest = null;
    for (const l of x.logs) {
      const t = ts(l.operateTime || l.createdAt);
      if (!Number.isFinite(t)) continue;
      if (!earliest || t < ts(earliest.operateTime || earliest.createdAt)) earliest = l;
    }
    if (!earliest) { restoreReport.push({ id: x.id, ok: false, why: '日志时间不可解析' }); continue; }
    let doc = null;
    try {
      const full = await db.collection('revoke_logs').doc(String(earliest._id || earliest.id || '')).get();
      doc = full && full.data;
    } catch (e) { doc = null; }
    const snapCreated = doc && doc.snapshot && doc.snapshot.piece ? doc.snapshot.piece.createdAt : null;
    const snapQty = doc && doc.snapshot && doc.snapshot.piece ? doc.snapshot.piece.completedQuantity : null;
    const cur = detailById.get(x.id);
    if (!snapCreated) {
      restoreReport.push({ id: x.id, ok: false, why: '最早日志无 snapshot.piece.createdAt（日志可能已被彻底删除清理）' });
      continue;
    }
    const snapT = ts(snapCreated);
    const curT = cur ? ts(cur.createdAt) : NaN;
    restoreReport.push({
      id: x.id, ok: Number.isFinite(snapT),
      snapCreated: snapCreated, snapQty: snapQty,
      curCreated: cur ? cur.createdAt : null,
      diffDays: (Number.isFinite(snapT) && Number.isFinite(curT)) ? Math.round((curT - snapT) / DAY_MS) : null,
      why: Number.isFinite(snapT) ? '可用最早快照回填' : '快照时间不可解析'
    });
  }
  console.log('=== D 组：createdAt 回填可行性 ===');
  const fillable = restoreReport.filter((r) => r.ok);
  console.log('  可回填：' + fillable.length + ' / ' + restoreReport.length + ' 个槽位');
  restoreReport.slice(0, SHOW_LIMIT).forEach((r, i) => {
    console.log('  ' + (i + 1) + '. _id=' + r.id);
    if (r.ok) {
      console.log('     最早快照 createdAt=' + fmt(r.snapCreated) + '（件数 ' + r.snapQty + '）');
      console.log('     当前 createdAt=' + fmt(r.curCreated) + '，相差 ' + r.diffDays + ' 天' +
        (r.diffDays === 0 ? ' → 无需回填' : ''));
    } else {
      console.log('     ✗ ' + r.why);
    }
  });
  console.log('');

  // ---------- 结论 ----------
  console.log('=== 结论 ===');
  console.log('  工票总数：' + details.length + '（已作废 ' + details.filter((x) => x.isRevoked === true).length + '）');
  console.log('  A 复用槽位：' + reusedSlots.length + ' 个' +
    (reusedSlots.length ? ' → 这些槽位存在"删除后重建、createdAt 被改写"的历史' : ' → 未发现复用痕迹'));
  console.log('  B 时间错位：' + suspicious.length + ' 条');
  console.log('  C 交叉印证：' + both.length + ' 条（这是最确定的受损记录集合）');
  console.log('  D 可回填：' + fillable.length + ' / ' + restoreReport.length + ' 个槽位（依据最早一条删除日志的 snapshot.piece.createdAt）');
  console.log('');
  console.log('  说明：');
  console.log('   · A 组 ≥2 条 active 日志只证明"槽位被复用"，不代表当前内容有问题（可能已是对的工票）。');
  console.log('   · B2 是复活漂移的直接证据：该槽位历史上被删过，当前记录的 createdAt 却晚于那次删除。');
  console.log('   · 被复活的记录，其真实业务时间可从 revoke_logs 的 snapshot.piece.createdAt 还原。');
  console.log('   · 本脚本不做任何写入；如需回填，另行走方案评估。');
}

main().catch((e) => {
  console.error('执行失败：' + (e && e.message));
  console.error('请确认已设置 CLOUD_ENV_ID，且 scripts/ 目录已 npm i wx-server-sdk');
  process.exit(1);
});
