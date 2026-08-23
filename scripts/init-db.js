// 在微信开发者工具云函数终端执行：node scripts/init-db.js
// 先执行 npm i wx-server-sdk，再配置 CLOUD_ENV_ID 环境变量。
const cloud = require('wx-server-sdk');
cloud.init({ env: process.env.CLOUD_ENV_ID || cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const collections = ['companies', 'workers', 'template_library', 'production_orders', 'work_details', 'revoke_logs', 'misc_fees', 'monthly_notes'];

async function main() {
  for (const name of collections) {
    try { await db.createCollection(name); console.log(`created: ${name}`); }
    catch (e) { if (!/exists|存在/i.test(e.message || '')) console.warn(name, e.message); }
  }
  // 联合索引需在云开发控制台数据库索引页创建：orderId 升序 + processName 升序。
  console.log('请在控制台为 work_details 创建联合索引：orderId、processName。');
}
main().catch(console.error);
