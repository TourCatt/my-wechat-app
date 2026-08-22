// 在已配置 CLOUD_ENV_ID 的云函数终端执行：node scripts/seed-demo.js
// 用于首次演示，重复执行会产生重复基础数据，请只执行一次。
const cloud = require('wx-server-sdk');
cloud.init({ env: process.env.CLOUD_ENV_ID || cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

async function main() {
  const companies = await db.collection('companies').add({ data: { name: '示例服装有限公司', contact: '张主管', phone: '13800000000' } });
  await db.collection('workers').add({ data: { name: '李师傅', jobNumber: 'W001', hireDate: new Date('2024-01-10') } });
  await db.collection('workers').add({ data: { name: '王师傅', jobNumber: 'W002', hireDate: new Date('2024-03-15') } });
  await db.collection('template_library').add({ data: { templateName: 'T恤基础工序', processes: ['平车', '打边', '砍车', '剪线', '开钮门'] } });
  console.log('演示基础数据创建完成，公司ID:', companies._id);
}
main().catch(console.error);
