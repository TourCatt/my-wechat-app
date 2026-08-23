// 在已配置 CLOUD_ENV_ID 的云函数终端执行：node scripts/seed-demo.js
// 演示基础数据（幂等：按名称判重，重复执行不会产生重复数据）。
const cloud = require('wx-server-sdk');
cloud.init({ env: process.env.CLOUD_ENV_ID || cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

async function addIfAbsent(collection, where, data) {
  const exist = await db.collection(collection).where(where).count();
  if (exist.total > 0) {
    console.log(`跳过（已存在）：${collection}`, JSON.stringify(where));
    return null;
  }
  const res = await db.collection(collection).add({ data });
  console.log(`创建：${collection}`, JSON.stringify(where));
  return res;
}

async function main() {
  await addIfAbsent('companies', { name: '示例服装有限公司' }, { name: '示例服装有限公司', contact: '张主管', phone: '13800000000' });
  await addIfAbsent('workers', { name: '李师傅' }, { name: '李师傅', jobNumber: 'W001', hireDate: new Date('2024-01-10') });
  await addIfAbsent('workers', { name: '王师傅' }, { name: '王师傅', jobNumber: 'W002', hireDate: new Date('2024-03-15') });
  await addIfAbsent('template_library', { templateName: 'T恤基础工序' }, { templateName: 'T恤基础工序', processes: ['平车', '打边', '砍车', '剪线', '开钮门'] });
  console.log('演示基础数据检查完成。');
}
main().catch(console.error);
