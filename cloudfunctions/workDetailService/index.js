const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

exports.main = async (event) => {
  const { action, data } = event || {};
  if (!action) throw new Error('缺少操作类型 action');

  // 新增工票：写入前做幂等性校验（同一工序 + 同一工人 + 同一款号 + 同一颜色 不可重复）
  if (action === 'add') {
    const { orderId, processName, workerId, garment, color } = data || {};
    if (!orderId || !processName || !workerId) {
      return { success: false, message: '缺少必要参数（orderId/processName/workerId）' };
    }

    // 后端查重：同工序 + 同工人 + 同款号 + 同颜色 且未作废
    const dup = await db.collection('work_details').where({
      orderId,
      processName,
      workerId,
      garment: garment || '',
      color: (color || '').trim(),
      isRevoked: false
    }).count();

    if (dup.total > 0) {
      return { success: false, duplicate: true, message: '该工人在此工序中已有相同款号/颜色的记录，禁止重复添加' };
    }

    // 通过校验，写入数据库
    const result = await db.collection('work_details').add({
      data: {
        ...data,
        isRevoked: false,
        revokeRecordId: '',
        _version: 0,
        createdAt: db.serverDate(),
        updatedAt: db.serverDate()
      }
    });

    return { success: true, _id: result._id };
  }

  throw new Error('未知操作类型: ' + action);
};
