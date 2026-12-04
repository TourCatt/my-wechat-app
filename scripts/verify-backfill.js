// 工单补录 —— 上线前只读核对脚本
// 目的：摸清库里 production_orders 有多少单"归属月字段缺失/与创建日期不一致"，
//       以及补录标记的分布，用来判断回退分支（month 缺失时按 createDate 派生）的实际覆盖面。
//
// 严格只读：只调用 count() / get() / skip() / limit() / field()。
// 不会有 add / update / set / remove / createCollection —— 可放心对正式库执行。
//
// 运行：
//   $env:CLOUD_ENV_ID="cloud1-d0gpohnb2212bda46"; node scripts/verify-backfill.js
// 说明：本机运行需要 wx-server-sdk 与腾讯云凭据；若无凭据会报 -501007，
//       此时请把本文件临时放进任一云函数目录，在云函数控制台以 { "action": "..." } 方式执行，
//       或直接改用控制台的「数据库 → 高级查询」跑文件末尾列出的三条查询。
const cloud = require('wx-server-sdk');

const envId = process.env.CLOUD_ENV_ID;
if (envId) cloud.init({ env: envId });
else cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

const PAGE = 100;
const SHOW_LIMIT = 30;

// 与页面同一套口径（pages/order-edit/order-edit.js / components/index-page/index-page.js）
function padMonthKey(v) {
  const m = String(v || '').trim().match(/^(\d{4})-(\d{1,2})$/);
  if (!m) return '';
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) return '';
  return m[1] + '-' + String(mo).padStart(2, '0');
}
function monthFromDate(v) {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

// 只读分页拉取
async function readAll(makeQuery, label) {
  const all = [];
  let skip = 0;
  for (let round = 0; round < 200; round++) {
    let q = makeQuery();
    if (skip) q = q.skip(skip);
    const res = await q.limit(PAGE).field({
      _id: true, styleNumber: true, month: true, createDate: true,
      isBackfill: true, companyId: true, totalQuantity: true, status: true
    }).get();
    const rows = (res && res.data) || [];
    all.push(...rows);
    if (rows.length < PAGE) break;
    skip += rows.length;
  }
  console.log(`  读取 ${label}：${all.length} 条`);
  return all;
}

function head(label, n) {
  console.log(`\n${label}`);
  console.log('  数量：' + n);
}

async function main() {
  console.log('=== 工单补录 只读核对 ===');
  console.log('环境：' + (envId || '（当前云函数环境）'));

  const orders = await readAll(
    () => db.collection('production_orders').orderBy('createDate', 'asc'),
    'production_orders'
  );

  if (!orders.length) {
    console.log('\n库中没有生产单，无需核对。');
    return;
  }

  // A 组：month 字段缺失 / 格式非法 —— 这些单会走"按 createDate 派生"的回退分支
  const noMonth = orders.filter(o => !padMonthKey(o.month));
  head('A 组｜month 字段缺失或格式非法（走回退分支）', noMonth.length);
  noMonth.slice(0, SHOW_LIMIT).forEach(o => {
    console.log(`  · ${o._id}  款号=${o.styleNumber || '(空)'}  month=${JSON.stringify(o.month)}  createDate=${o.createDate || '(空)'}  → 派生=${monthFromDate(o.createDate) || '(不可解析)'}`);
  });
  if (noMonth.length > SHOW_LIMIT) console.log(`  … 其余 ${noMonth.length - SHOW_LIMIT} 条省略`);

  // A 组细分：连 createDate 都取不到 → 列表页 monthKey 为空，任何月份视图都看不到
  const deadBoth = noMonth.filter(o => !monthFromDate(o.createDate));
  head('A-1｜month 与 createDate 都不可用的单（任何月份都看不到）', deadBoth.length);
  deadBoth.slice(0, SHOW_LIMIT).forEach(o => {
    console.log(`  · ${o._id}  款号=${o.styleNumber || '(空)'}  请人工确认是否可直接删除`);
  });

  // B 组：month 与 createDate 派生月不一致 —— 补录单属正常，但若 isBackfill 不是 true 就要留意
  const mismatch = orders.filter(o => {
    const mk = padMonthKey(o.month);
    const ck = monthFromDate(o.createDate);
    return mk && ck && mk !== ck;
  });
  head('B 组｜month 与 createDate 派生月不一致', mismatch.length);
  const mismatchNoFlag = mismatch.filter(o => o.isBackfill !== true);
  head('B-1｜其中没有 isBackfill 标记的（可能是历史脏数据或手工改过）', mismatchNoFlag.length);
  mismatchNoFlag.slice(0, SHOW_LIMIT).forEach(o => {
    console.log(`  · ${o._id}  款号=${o.styleNumber || '(空)'}  month=${padMonthKey(o.month)}  创建于=${monthFromDate(o.createDate)}`);
  });

  // C 组：补录标记分布
  const flagged = orders.filter(o => o.isBackfill === true);
  head('C 组｜已标记为补录的单', flagged.length);
  const byMonth = {};
  flagged.forEach(o => { const k = padMonthKey(o.month) || '(无月份)'; byMonth[k] = (byMonth[k] || 0) + 1; });
  Object.keys(byMonth).sort().forEach(k => console.log(`  · ${k}：${byMonth[k]} 条`));

  // D 组：月份总量分布（确认补录落在哪几个月）
  console.log('\nD 组｜每月生产单数量（前 18 个月）');
  const perMonth = {};
  orders.forEach(o => { const k = padMonthKey(o.month) || monthFromDate(o.createDate) || '(无月份)'; perMonth[k] = (perMonth[k] || 0) + 1; });
  Object.keys(perMonth).sort().slice(-18).forEach(k => console.log(`  · ${k}：${perMonth[k]} 条`));

  // 结论
  console.log('\n=== 结论 ===');
  console.log(`总单数 ${orders.length}`);
  console.log(`A 组（month 缺失/非法）${noMonth.length} 条，占 ${(noMonth.length / orders.length * 100).toFixed(1)}%`);
  console.log(`  ├ 其中 A-1（month 与 createDate 都不可用）${deadBoth.length} 条 —— 这些单在任何月份视图都看不到，建议人工确认后清理`);
  console.log(`  └ 其余 ${noMonth.length - deadBoth.length} 条会按 createDate 正常归月，功能不受影响`);
  console.log(`B-1（月份不一致且无补录标记）${mismatchNoFlag.length} 条 —— 非补录却跨月，需确认是否手工改过`);
  if (noMonth.length === 0 && mismatchNoFlag.length === 0) {
    console.log('回退分支与补录标记均无存量影响，可安全上线。');
  } else if (noMonth.length === orders.length) {
    console.log('注意：全部订单都没有 month 字段 —— 说明 month 字段从未写入，请先确认写库链路，再上线。');
  } else {
    console.log('存在存量差异，上线后请保持回退分支（month 缺失按 createDate 派生）不要移除。');
  }

  console.log('\n若本机无凭据（报 -501007），可在「云开发控制台 → 数据库 → 高级查询」直接跑：');
  console.log('  1) 总数：        db.collection("production_orders").count()');
  console.log('  2) month 缺失：  db.collection("production_orders").where({ month: db.command.exists(false) }).count()');
  console.log('  3) 补录单数：    db.collection("production_orders").where({ isBackfill: true }).count()');
  console.log('  4) 样例：        db.collection("production_orders").where({ month: db.command.exists(false) }).limit(20).get()');
}

main().catch(e => {
  console.error('\n执行失败：' + (e && (e.errMsg || e.message) || e));
  console.error('若是 -501007（缺少 secretId/secretKey），说明本机没有腾讯云凭据，请改用文件末尾的控制台查询。');
  process.exit(1);
});
