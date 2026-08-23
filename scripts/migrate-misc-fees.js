// 一次性迁移：为存量 misc_fees 记录补写 companyId（原以公司名称字符串关联，公司改名后即脱钩）。
// 执行方式与 init-db.js 相同：npm i wx-server-sdk 后
//   CLOUD_ENV_ID=你的环境ID node scripts/migrate-misc-fees.js
// 迁移后新数据由小程序端自动写入 companyId；本脚本可重复执行（已有 companyId 的记录跳过）。
const cloud = require('wx-server-sdk');
cloud.init({ env: process.env.CLOUD_ENV_ID || cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

async function main() {
  const companies = await db.collection('companies').limit(1000).get();
  const nameToId = {};
  (companies.data || []).forEach(c => {
    nameToId[String(c.name || '').trim()] = c._id;
  });

  let skip = 0, updated = 0, skipped = 0;
  const unmatched = new Set();
  while (true) {
    const page = await db.collection('misc_fees').skip(skip).limit(100).get();
    const rows = page.data || [];
    if (!rows.length) break;
    for (const row of rows) {
      if (row.companyId) { skipped++; continue; }
      const name = String(row.company || '').trim();
      const companyId = nameToId[name];
      if (!companyId) { unmatched.add(name || '(空公司名)'); continue; }
      await db.collection('misc_fees').doc(row._id).update({ data: { companyId } });
      updated++;
    }
    if (rows.length < 100) break;
    skip += 100;
  }

  console.log(`迁移完成：补写 companyId ${updated} 条，已有 companyId 跳过 ${skipped} 条`);
  if (unmatched.size) {
    console.warn('以下公司名未能匹配到 companyId（公司可能已改名/删除，请手工处理这些费用记录）：');
    unmatched.forEach(n => console.warn('  - ' + n));
  }
}
main().catch(e => { console.error(e); process.exit(1); });
