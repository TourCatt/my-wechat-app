// P0 #3 只读核对脚本：空色工票是否已绕过删除拦截、是否已产生孤儿工票。
// —— 本脚本严格只读：仅使用 count() / get() / skip()，不含 add / update / set / remove / 任何写操作。
// 执行方式与 init-db.js 相同：在微信开发者工具云函数终端，npm i wx-server-sdk 后
//   CLOUD_ENV_ID=你的环境ID node scripts/verify-p0-3.js
//
// 判定口径：
//   A. 空色工票条数 > 0        → 修复前这些记录对删除拦截不可见，属已存在的隐患面
//   B. 孤儿工票条数 > 0        → 说明拦截真的被绕过过（订单已删、工票仍 isRevoked:false），需人工核账
//   C. 两者均为 0              → 缺陷只停留在代码层面，历史数据未被污染
const cloud = require('wx-server-sdk');
cloud.init({ env: process.env.CLOUD_ENV_ID || cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const PAGE = 100;

// 只读分页遍历：与项目 safeGetAll 同款写法，云函数端单页上限 1000，这里取 100 便于观察进度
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

async function main() {
  console.log('=== P0 #3 只读核对：空色工票 / 孤儿工票 ===\n');

  // ---------- 1. 全量工票（仅读） ----------
  const allDetails = await readAll(() => db.collection('work_details')
    .field({ orderId: true, color: true, isRevoked: true }));
  const active = allDetails.filter(d => !d.isRevoked);
  console.log(`work_details 全量 ${allDetails.length} 条，其中 isRevoked:false ${active.length} 条`);

  // ---------- 2. A：空色工票（修复前对拦截不可见的那批） ----------
  const emptyColor = active.filter(d => !String(d.color || '').trim());
  const emptyByOrder = new Map();
  emptyColor.forEach(d => {
    const k = d.orderId || '(无 orderId)';
    emptyByOrder.set(k, (emptyByOrder.get(k) || 0) + 1);
  });
  console.log(`\n[A] 空色在册工票：${emptyColor.length} 条，涉及 ${emptyByOrder.size} 张生产单`);
  if (emptyColor.length) {
    for (const [orderId, cnt] of [...emptyByOrder.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20)) {
      console.log(`    orderId=${orderId}  空色工票 ${cnt} 条`);
    }
    if (emptyByOrder.size > 20) console.log(`    ...另有 ${emptyByOrder.size - 20} 张单未列出`);
    console.log('    → 这些单在修复前即使存在工票，删除拦截也判为"无工票"而放行。');
  }

  // ---------- 3. B：孤儿工票（订单已不存在，工票仍 isRevoked:false） ----------
  const orderIds = [...new Set(active.map(d => d.orderId).filter(Boolean))];
  const aliveOrderIds = new Set();
  for (let i = 0; i < orderIds.length; i += 100) {
    const chunk = orderIds.slice(i, i + 100);
    const res = await db.collection('production_orders')
      .where({ _id: _.in(chunk) })
      .field({ _id: true })
      .limit(100)
      .get();
    ((res && res.data) || []).forEach(o => aliveOrderIds.add(o._id));
  }
  const orphans = active.filter(d => d.orderId && !aliveOrderIds.has(d.orderId));
  const orphanEmptyColor = orphans.filter(d => !String(d.color || '').trim());
  console.log(`\n[B] 孤儿工票（订单已删、工票在册）：${orphans.length} 条`);
  if (orphans.length) {
    console.log(`    其中空色 ${orphanEmptyColor.length} 条 ← 高度怀疑即 #3 漏放所致`);
    const orphanByOrder = new Map();
    orphans.forEach(d => orphanByOrder.set(d.orderId, (orphanByOrder.get(d.orderId) || 0) + 1));
    for (const [orderId, cnt] of [...orphanByOrder.entries()].slice(0, 20)) {
      console.log(`    已删除的 orderId=${orderId}  残留工票 ${cnt} 条`);
    }
    console.log('    → 这些工票不会进任何生产单页面的删除拦截，但若其月份在汇总范围内，仍可能被计入统计。');
  }

  // ---------- 4. 结论 ----------
  console.log('\n=== 结论 ===');
  if (!emptyColor.length && !orphans.length) {
    console.log('历史数据未被污染：缺陷仅存在于代码路径，修复后不会再有新的漏放。');
  } else {
    if (emptyColor.length) console.log(`存在 ${emptyColor.length} 条空色在册工票 —— 修复后它们已重新纳入拦截，无需数据订正。`);
    if (orphans.length) console.log(`存在 ${orphans.length} 条孤儿工票 —— 需人工决定：补删 / 标记 isRevoked。本脚本只读，不做任何变更。`);
  }
  console.log('\n（本脚本未执行任何写操作）');
}

main().catch(e => { console.error('核对失败：', e); process.exit(1); });
