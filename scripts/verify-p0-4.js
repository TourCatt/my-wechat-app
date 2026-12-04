// P0 #4 只读核对脚本：找出「工人已报工数 > 订单该尺码配置数」的脏数据。
// —— 本脚本严格只读：仅使用 get() / skip() / limit() / field() / where()，
//    不含 add / update / set / remove / createCollection，不产生任何写操作。
//
// 执行方式与 scripts/init-db.js 相同（在 scripts/ 目录已 npm i wx-server-sdk 的前提下）：
//   CLOUD_ENV_ID=你的环境ID node scripts/verify-p0-4.js
//
// 背景（为什么要查这个）：
//   订单详情页改尺码数量时，下游 dbUtils.syncWorkerSizeDetailsByOrderConfig
//   （数据库工具类.js:411-423）会按 工人旧量 / 订单旧量 × 订单新量 等比压缩工人已报量，
//   订单该尺码改成 0 时直接把工人该尺码清 0。修复前 confirmSizeEdit 只挡了负数，
//   所以「订单数量被改到低于已报工数」这件事发生过的话，会留下两类痕迹：
//     · 正常压缩过 → 工人量被压小 → 表面看不出来（钱被无声扣掉，无法用本脚本检出）
//     · 压缩被跳过 → 工人量仍大于订单配置 → 就是本脚本要抓的脏数据
//   压缩被跳过的已知路径：pages/order-detail/order-detail.js:258 的 itemColor 为空时，
//   :249 的 if (itemColor && ...) 直接跳过整个同步 —— 即「空色产品行改尺码」。
//
// 判定口径：
//   A 按尺码超报：同一 (orderId, garment, color) 下，同一尺码跨工序取「单工序最大值」
//     （口径与 pages/order-edit/order-edit.js:714-727、#4 修复后的 _reportedQtyOfSize 一致，
//      不跨工序求和，否则 4 道工序各报 100 件会被误判成超报 400），
//     该最大值 > 订单 items[].sizeConfig.sizeQty[尺码] → 记为超报。
//   B 整行超报：同一 (orderId, garment, color) 下，跨工序取 completedQuantity 的最大值，
//     > 订单 items[].quantity → 记为超报。用于兜住不分码/未配尺码的行。
//   两类都会打印订单款号、月份、颜色（空色会特别标注 ← 同步被跳过的直接原因）、
//   涉及工人与工序明细，便于人工核账。
//
// 注意：本脚本只能发现「没被压缩」的那批；已经被等比压小的工人工资损失无法从当前数据反推，
//       需要结合 revoke_logs / 历史快照人工核对。

const cloud = require('wx-server-sdk');
cloud.init({ env: process.env.CLOUD_ENV_ID || cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const PAGE = 100;        // work_details 分页大小（云函数端单页上限 1000，取 100 便于看进度）
const ID_CHUNK = 100;    // production_orders 按 _id 批量查询的分块大小
const SHOW_LIMIT = 50;   // 明细最多打印多少条

// 只读分页遍历
async function readAll(makeQuery) {
  const out = [];
  let skip = 0;
  for (;;) {
    const page = await makeQuery().skip(skip).limit(PAGE).get();
    const rows = (page && page.data) || [];
    if (!rows.length) break;
    out.push(...rows);
    if (rows.length < PAGE) break;
    skip += PAGE;
  }
  return out;
}

// 订单行的实际产品名：与 cloudfunctions/workDetailService/index.js:59 同款归一化
function garmentOf(item) {
  const raw = String(item && item.garment === '其他' ? (item.customGarment || '') : (item && item.garment) || '').trim();
  return raw;
}
function colorOf(item) {
  return String((item && item.color) || '').trim();
}
// 分组键：orderId + 产品 + 颜色（颜色为空串也保留，就是 #4 压缩被跳过的那批）
function rowKey(orderId, garment, color) {
  return orderId + '\u0001' + garment + '\u0001' + color;
}

async function main() {
  console.log('=== P0 #4 只读核对：工人已报工数 vs 订单尺码配置 ===\n');

  // ---------- 1. 全量工票（只读） ----------
  const allDetails = await readAll(() => db.collection('work_details')
    .field({
      orderId: true, garment: true, color: true, processName: true, workerName: true,
      sizeDetails: true, completedQuantity: true, isRevoked: true
    }));
  const active = allDetails.filter(d => !d.isRevoked);
  console.log(`work_details 全量 ${allDetails.length} 条，其中 isRevoked:false ${active.length} 条`);

  const orderIds = [...new Set(active.map(d => d.orderId).filter(Boolean))];
  console.log(`涉及生产单 ${orderIds.length} 张`);

  // ---------- 2. 按 _id 批量取订单（只读） ----------
  const orderMap = new Map();
  for (let i = 0; i < orderIds.length; i += ID_CHUNK) {
    const chunk = orderIds.slice(i, i + ID_CHUNK);
    const res = await db.collection('production_orders')
      .where({ _id: _.in(chunk) })
      .field({ _id: true, styleNumber: true, month: true, items: true })
      .limit(ID_CHUNK)
      .get();
    ((res && res.data) || []).forEach(o => orderMap.set(o._id, o));
  }
  console.log(`取到生产单 ${orderMap.size} 张，找不到对应订单的工票 ${orderIds.filter(id => !orderMap.has(id)).length} 张（孤儿，另行核对）\n`);

  // ---------- 3. 建立「订单行 → 工票」索引 ----------
  // 订单行：key = rowKey(orderId, garment, color) → { order, item, sizeQty }
  const rowIndex = new Map();
  orderMap.forEach(order => {
    (order.items || []).forEach(item => {
      const g = garmentOf(item);
      const c = colorOf(item);
      const k = rowKey(order._id, g, c);
      if (rowIndex.has(k)) return;                     // 同款同色重复行只取第一行，避免误判
      const sq = (item.sizeConfig && item.sizeConfig.sizeQty) || {};
      rowIndex.set(k, {
        order: order,
        item: item,
        garment: g,
        color: c,
        quantity: Number(item.quantity) || 0,
        sizeQty: sq
      });
    });
  });

  // 工票：key → { perProcessSize: {size: {process: n}}, perProcessTotal: {process: n}, tickets: [] }
  const bucket = new Map();
  let unmatched = 0;
  active.forEach(d => {
    const k = rowKey(d.orderId, String(d.garment || ''), String(d.color || '').trim());
    if (!rowIndex.has(k)) { unmatched++; return; }
    if (!bucket.has(k)) bucket.set(k, { perProcessSize: {}, perProcessTotal: {}, tickets: [] });
    const b = bucket.get(k);
    const proc = String(d.processName || '');
    // 按尺码累加（同工序内累加 = 同工序多张工票，如不同工人/不同天）
    const sd = d.sizeDetails;
    if (sd && typeof sd === 'object') {
      Object.keys(sd).forEach(size => {
        const n = Number(sd[size]) || 0;
        if (!n) return;
        if (!b.perProcessSize[size]) b.perProcessSize[size] = {};
        b.perProcessSize[size][proc] = (b.perProcessSize[size][proc] || 0) + n;
      });
    }
    // 整行总量（不分码工票只体现在这里）
    const total = Number(d.completedQuantity) || 0;
    if (total) b.perProcessTotal[proc] = (b.perProcessTotal[proc] || 0) + total;
    b.tickets.push(d);
  });
  console.log(`能对上订单行的工票 ${active.length - unmatched} 条，对不上 ${unmatched} 条（多为订单已删，见 verify-p0-3.js）\n`);

  // ---------- 4. A：按尺码超报 ----------
  const sizeOverflow = [];
  bucket.forEach((b, k) => {
    const row = rowIndex.get(k);
    Object.keys(b.perProcessSize).forEach(size => {
      const byProc = b.perProcessSize[size];
      const perProcMax = Math.max.apply(null, Object.values(byProc).map(v => Number(v) || 0));
      const limit = Number(row.sizeQty[size]) || 0;
      if (perProcMax > limit) {
        sizeOverflow.push({
          row: row, size: size, reported: perProcMax, limit: limit, over: perProcMax - limit,
          byProc: byProc, tickets: b.tickets
        });
      }
    });
  });
  sizeOverflow.sort((a, b) => b.over - a.over);

  console.log(`[A] 按尺码超报：${sizeOverflow.length} 处`);
  if (!sizeOverflow.length) {
    console.log('    未发现「工人已报尺码量 > 订单该尺码配置」的记录。');
  } else {
    const rowSet = new Set(sizeOverflow.map(x => x.row.order._id));
    console.log(`    涉及 ${rowSet.size} 张生产单、${sizeOverflow.length} 个尺码。按超出量倒序：`);
    sizeOverflow.slice(0, SHOW_LIMIT).forEach(x => {
      const o = x.row.order;
      const colorText = x.row.color ? x.row.color : '【空色 ← 同步会被直接跳过】';
      console.log(`    · 单号 ${o._id}  款号 ${o.styleNumber || '(无)'}  月份 ${o.month || '(无)'}`);
      console.log(`      产品 ${x.row.garment || '(空)'} / 颜色 ${colorText} / 尺码 ${x.size}`);
      console.log(`      订单配置 ${x.limit} 件，实报 ${x.reported} 件，超出 ${x.over} 件`);
      console.log(`      分工序实报：${Object.keys(x.byProc).map(p => p + '=' + x.byProc[p]).join('，')}`);
      const workers = [...new Set(x.tickets.map(t => t.workerName || '(无名)'))];
      console.log(`      涉及工人：${workers.join('、')}`);
    });
    if (sizeOverflow.length > SHOW_LIMIT) console.log(`    ...另有 ${sizeOverflow.length - SHOW_LIMIT} 处未列出`);
  }

  // ---------- 5. B：整行超报 ----------
  const rowOverflow = [];
  bucket.forEach((b, k) => {
    const row = rowIndex.get(k);
    const perProcMax = Math.max.apply(null, Object.values(b.perProcessTotal).map(v => Number(v) || 0));
    if (!perProcMax) return;
    if (perProcMax > row.quantity) {
      rowOverflow.push({
        row: row, reported: perProcMax, limit: row.quantity, over: perProcMax - row.quantity,
        tickets: b.tickets
      });
    }
  });
  rowOverflow.sort((a, b) => b.over - a.over);

  console.log(`\n[B] 整行超报（completedQuantity 最大值 > items[].quantity）：${rowOverflow.length} 处`);
  if (!rowOverflow.length) {
    console.log('    未发现整行超报。');
  } else {
    const rowSet = new Set(rowOverflow.map(x => x.row.order._id));
    console.log(`    涉及 ${rowSet.size} 张生产单。按超出量倒序：`);
    rowOverflow.slice(0, SHOW_LIMIT).forEach(x => {
      const o = x.row.order;
      const colorText = x.row.color ? x.row.color : '【空色 ← 同步会被直接跳过】';
      console.log(`    · 单号 ${o._id}  款号 ${o.styleNumber || '(无)'}  月份 ${o.month || '(无)'}`);
      console.log(`      产品 ${x.row.garment || '(空)'} / 颜色 ${colorText}`);
      console.log(`      订单行数量 ${x.limit} 件，实报 ${x.reported} 件，超出 ${x.over} 件`);
      const workers = [...new Set(x.tickets.map(t => t.workerName || '(无名)'))];
      console.log(`      涉及工人：${workers.join('、')}`);
    });
    if (rowOverflow.length > SHOW_LIMIT) console.log(`    ...另有 ${rowOverflow.length - SHOW_LIMIT} 处未列出`);
  }

  // ---------- 6. 结论 ----------
  const emptyColorOver = sizeOverflow.filter(x => !x.row.color).length + rowOverflow.filter(x => !x.row.color).length;
  console.log('\n=== 结论 ===');
  console.log(`按尺码超报 ${sizeOverflow.length} 处，整行超报 ${rowOverflow.length} 处。`);
  if (!sizeOverflow.length && !rowOverflow.length) {
    console.log('未发现「已报工数 > 订单配置」的脏数据：#4 缺陷只在代码层面，历史数据未被污染。');
  } else {
    console.log(`其中空色产品行占 ${emptyColorOver} 处 —— 与「空色跳过同步」的代码路径吻合，是 #4 最可能的遗留脏数据。`);
    console.log('处理建议（本脚本只读，不做任何变更）：');
    console.log('  1) 超出量来自「订单被改小但工人数据没跟上」→ 需人工确认这批工票是否真实发生，');
    console.log('     真实的不能删（工人确实做了这些活），应改订单配置或走冲正流程；');
    console.log('  2) 若确属误录，走统一的「删除工票」入口（会写 revoke_logs 便于追溯），不要直接改库。');
  }
  console.log('\n（本脚本未执行任何写操作）');
}

main().catch(e => { console.error('核对失败：', e); process.exit(1); });
