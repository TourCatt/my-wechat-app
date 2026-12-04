/**
 * 临时云函数：批量为缺失 _version 字段的老数据补上 _version: 0
 *
 * 使用方法：
 *   wx.cloud.callFunction({ name: 'fixVersion', data: { collection: 'work_details' } })
 *   wx.cloud.callFunction({ name: 'fixVersion', data: { collection: 'production_orders' } })
 *
 * 跑完后可以删除这个临时云函数。
 */
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const ALLOWED_COLLECTIONS = ['work_details', 'production_orders'];
const BATCH_SIZE = 100;

exports.main = async (event) => {
  const { collection } = event || {};

  if (!collection) {
    return { success: false, message: '缺少 collection 参数，可选值：work_details / production_orders' };
  }
  if (!ALLOWED_COLLECTIONS.includes(collection)) {
    return { success: false, message: `不支持的集合：${collection}，只支持：${ALLOWED_COLLECTIONS.join(', ')}` };
  }

  console.log(`[fixVersion] 开始处理集合：${collection}`);

  try {
    // 第一步：查出所有记录（分页拉全量）
    const allRecords = [];
    let skip = 0;
    while (true) {
      const page = await db.collection(collection).skip(skip).limit(BATCH_SIZE).get();
      allRecords.push(...page.data);
      if (page.data.length < BATCH_SIZE) break;
      skip += BATCH_SIZE;
    }
    console.log(`[fixVersion] 集合 ${collection} 总记录数：${allRecords.length}`);

    // 第二步：过滤出 _version 缺失或不是有效数字的记录
    const needFix = allRecords.filter(r => {
      const v = r._version;
      return v === undefined || v === null || typeof v !== 'number' || Number.isNaN(v);
    });
    console.log(`[fixVersion] 需要补 _version 的记录数：${needFix.length}`);

    if (needFix.length === 0) {
      return {
        success: true,
        collection,
        total: allRecords.length,
        fixed: 0,
        skipped: allRecords.length,
        message: `集合 ${collection} 所有记录都已有 _version 字段，无需处理`
      };
    }

    // 第三步：批量更新，每条记录单独更新（云数据库不支持批量 update）
    let fixed = 0;
    let failed = 0;
    const failedIds = [];

    for (const record of needFix) {
      try {
        const res = await db.collection(collection).doc(record._id).update({
          data: { _version: 0 }
        });
        if (res && res.stats && res.stats.updated > 0) {
          fixed++;
        } else {
          failed++;
          failedIds.push(record._id);
        }
      } catch (e) {
        failed++;
        failedIds.push(record._id);
        console.error(`[fixVersion] 更新失败 _id=${record._id}:`, e && (e.errMsg || e.message));
      }
    }

    console.log(`[fixVersion] 处理完成：成功 ${fixed} 条，失败 ${failed} 条`);

    return {
      success: failed === 0,
      collection,
      total: allRecords.length,
      needFix: needFix.length,
      fixed,
      failed,
      failedIds: failedIds.slice(0, 20), // 只返回前20个失败ID，避免返回体过大
      message: failed === 0
        ? `集合 ${collection} 处理完成：共 ${allRecords.length} 条，其中 ${fixed} 条已补上 _version: 0`
        : `集合 ${collection} 处理完成：成功 ${fixed} 条，失败 ${failed} 条，请查看日志`
    };
  } catch (e) {
    console.error('[fixVersion] 执行失败：', e);
    return {
      success: false,
      collection,
      message: `执行失败：${e && (e.errMsg || e.message) || '未知错误'}`
    };
  }
};
