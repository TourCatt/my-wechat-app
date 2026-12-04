/**
 * 一次性迁移脚本：将 template_library 中旧格式的 processes 字段升级为对象格式。
 *
 * 旧格式：processes: ['平车', '打边', ...]
 * 新格式：processes: [{ name: '平车', type: 'piece', unitPrice: 0, hourlyRate: 0 }, ...]
 *
 * 执行方式：
 *   1. 在云开发控制台 → 云函数 → 新建 Node.js 云函数或使用 web 控制台数据库脚本执行
 *   2. 或本地 node 运行（需配置好云开发环境变量）
 *
 * 安全：幂等——已迁移的记录不会重复处理。
 */

const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

async function migrate() {
  console.log('[migrate-template-processes] 开始迁移...');

  // 分批拉取所有模板
  let total = 0, updated = 0, skipped = 0;
  let offset = 0;
  const BATCH = 100;

  while (true) {
    const snap = await db.collection('template_library').skip(offset).limit(BATCH).get();
    const records = snap.data || [];
    if (!records.length) break;

    for (const doc of records) {
      total++;
      const old = doc.processes || [];
      if (!Array.isArray(old)) {
        console.warn(`[跳过] 模板 ${doc._id} 的 processes 字段不是数组:`, typeof old);
        skipped++;
        continue;
      }

      // 判断是否已迁移：第一个元素是对象而非字符串
      if (old.length > 0 && typeof old[0] === 'object' && old[0] !== null) {
        skipped++;
        continue;
      }

      // 旧格式：字符串数组，转换为对象
      const newProcesses = old.map(name => {
        const str = String(name || '').trim();
        return {
          name: str,
          type: 'piece',
          unitPrice: 0,
          hourlyRate: 0
        };
      });

      await db.collection('template_library').doc(doc._id).update({
        data: { processes: newProcesses }
      });
      updated++;
      console.log(`[已迁移] 模板 ${doc._id} (${doc.templateName || '未命名'}): ${old.length} 道工序`);
    }

    offset += BATCH;
    // 节流，避免触发数据库限流
    await new Promise(r => setTimeout(r, 200));
  }

  console.log(`[完成] 总计 ${total} 条模板，已迁移 ${updated} 条，跳过 ${skipped} 条`);
  return { total, updated, skipped };
}

// 允许直接运行或作为云函数入口
exports.main = async (event) => {
  try {
    const result = await migrate();
    return { success: true, ...result };
  } catch (e) {
    console.error('[迁移失败]', e);
    return { success: false, error: e.message };
  }
};

// 本地直接执行时
if (require.main === module) {
  migrate().then(r => {
    console.log('迁移结果:', JSON.stringify(r, null, 2));
    process.exit(0);
  }).catch(e => {
    console.error('迁移异常:', e);
    process.exit(1);
  });
}