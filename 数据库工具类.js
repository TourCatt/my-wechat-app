function getDb() {
  try {
    const app = getApp();
    if (app && app.globalData && app.globalData.db) return app.globalData.db;
  } catch (e) {}
  return wx.cloud.database();
}

function sanitizePatch(patch) {
  const out = {};
  Object.keys(patch || {}).forEach((key) => {
    if (key === '_id' || key === '_openid' || key === '_version' || key === '_updateTime') return;
    const value = patch[key];
    if (value === undefined) return;
    out[key] = value;
  });
  return out;
}

function errorMessage(error) {
  return String(error?.errMsg || error?.message || '未知错误').slice(0, 300);
}

function formatDate(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function getAll(query) {
  const all = [];
  let skip = 0;
  while (true) {
    const page = await query.skip(skip).limit(100).get();
    all.push(...page.data);
    if (page.data.length < 100) break;
    skip += 100;
  }
  return { data: all };
}

async function safeGet(getter) {
  try {
    return await getter();
  } catch (error) {
    return { data: [], error };
  }
}

function isConflict(err) {
  return err && (err.code === 'CONFLICT' || String(err.message || '').includes('已被其他'));
}

/**
 * 乐观锁更新：只写入传入字段，不把空值/未改字段整单覆盖。
 * 旧文档没有 _version 时按 0 处理。
 */
async function updateWithVersion(collectionName, docId, expectedVersion, patch) {
  const db = getDb();
  const snap = await db.collection(collectionName).doc(docId).get();
  const current = snap.data;
  if (!current) {
    const err = new Error('记录不存在');
    err.code = 'NOT_FOUND';
    throw err;
  }
  const currentVersion = Number(current._version || 0);
  const expected = Number(expectedVersion || 0);
  if (currentVersion !== expected) {
    const err = new Error('数据已被其他用户修改，请刷新后重试');
    err.code = 'CONFLICT';
    throw err;
  }
  const data = {
    ...sanitizePatch(patch),
    _version: currentVersion + 1,
    updatedAt: db.serverDate()
  };
  const result = await db.collection(collectionName).doc(docId).update({ data });
  if (typeof result?.stats?.updated === 'number' && result.stats.updated === 0) {
    throw new Error('保存失败：数据库未更新任何记录。请在云开发控制台将该集合权限改为“所有用户可读写”，确保每位管理员都能写入。');
  }
  return { result, _version: currentVersion + 1, data: { ...current, ...data, _version: currentVersion + 1 } };
}

async function addDocument(collectionName, data) {
  const db = getDb();
  return db.collection(collectionName).add({
    data: {
      ...sanitizePatch(data),
      _version: 0,
      createdAt: db.serverDate(),
      updatedAt: db.serverDate()
    }
  });
}

async function deleteDocumentWithLock(collectionName, docId, expectedVersion) {
  const db = getDb();
  const snap = await db.collection(collectionName).doc(docId).get();
  if (!snap.data) throw new Error('文档不存在');
  const currentVersion = Number(snap.data._version || 0);
  if (Number(expectedVersion || 0) !== currentVersion) {
    const err = new Error('数据已被其他用户修改，请刷新后重试');
    err.code = 'CONFLICT';
    throw err;
  }
  return db.collection(collectionName).doc(docId).remove();
}

function getCachedData(key, ttl = 5 * 60 * 1000) {
  try {
    const cachedData = wx.getStorageSync(`cached_${key}`);
    if (cachedData && Date.now() - cachedData.timestamp < ttl) return cachedData.data;
  } catch (err) {}
  return null;
}

function setCachedData(key, data) {
  try {
    wx.setStorageSync(`cached_${key}`, { data, timestamp: Date.now() });
  } catch (err) {}
}

function clearCache(key) {
  try {
    wx.removeStorageSync(`cached_${key}`);
  } catch (err) {}
}

async function updateDocumentWithLock(collectionName, docId, updateData) {
  const expected = updateData && (updateData._version != null ? updateData._version - 1 : updateData.expectedVersion);
  return updateWithVersion(collectionName, docId, expected, updateData);
}

/**
 * 当生产单的颜色尺码配置（sizeQty）发生变化时，按比例同步调整所有工人的 sizeDetails
 * @param {string} orderId - 生产单ID
 * @param {string} color - 颜色
 * @param {Object} newOrderSizeConfig - 新的订单尺码配置 { 尺码: 数量 }
 * @param {Object} oldOrderSizeConfig - 旧的订单尺码配置 { 尺码: 数量 }
 * @returns {number} 成功更新的工人记录数
 */
async function syncWorkerSizeDetailsByOrderConfig(orderId, color, newOrderSizeConfig, oldOrderSizeConfig) {
  if (!orderId || !color) return 0;
  const db = getDb();
  const allRecords = await getAll(
    db.collection('work_details').where({
      orderId,
      color: color.trim(),
      isRevoked: false
    })
  );
  if (!allRecords.data || allRecords.data.length === 0) return 0;

  // 遍历每条工人记录，构建 update 操作列表
  const updateTasks = allRecords.data.map(async r => {
    try {
      const oldSizeDetails = (r.sizeDetails && typeof r.sizeDetails === 'object') ? r.sizeDetails : {};
      const newSizeDetails = {};

      // 遍历新订单配置的每一个尺码（被删除的尺码自然不会出现在 newSizeDetails 中）
      Object.keys(newOrderSizeConfig).forEach(size => {
        const orderNewQty = Math.max(0, Number(newOrderSizeConfig[size]) || 0);
        const workerOldQty = Number(oldSizeDetails[size] || 0);
        const orderOldQty = Number(oldOrderSizeConfig?.[size] || 0);

        let newQty;
        if (orderNewQty === 0) {
          // 被删除的尺码，工人也变 0
          newQty = 0;
        } else if (orderOldQty > 0) {
          // 按比例缩放
          newQty = Math.round((workerOldQty / orderOldQty) * orderNewQty);
        } else {
          // 新加的尺码（orderOldQty === 0），工人初始分 0
          newQty = 0;
        }
        newSizeDetails[size] = newQty;
      });

      // 对比新旧 sizeDetails，有变化才更新（兼容 key 顺序不同和类型差异）
      const allKeys = new Set([...Object.keys(oldSizeDetails), ...Object.keys(newSizeDetails)]);
      const isSame = [...allKeys].every(k => Number(oldSizeDetails[k] || 0) === Number(newSizeDetails[k] || 0));
      if (isSame) { return null; }

      // 重新计算完成件数和小计金额
      const newCompletedQuantity = Object.values(newSizeDetails).reduce((s, v) => s + (Number(v) || 0), 0);
      const unitPrice = Number(r.unitPrice) || 0;
      const newSubtotal = Math.round(newCompletedQuantity * unitPrice * 100) / 100;

      await db.collection('work_details').doc(r._id).update({
        data: {
          sizeDetails: newSizeDetails,
          completedQuantity: newCompletedQuantity,
          subtotal: newSubtotal
        }
      });
      return r._id;
    } catch (err) {
      console.warn(`[syncWorkerSizeDetails] 工人记录 ${r._id} 更新失败:`, err);
      return null;
    }
  });

  // 使用 allSettled 确保单条失败不阻断整体
  const results = await Promise.allSettled(updateTasks);
  const successCount = results.filter(res => res.status === 'fulfilled' && res.value !== null).length;
  return successCount;
}

module.exports = {
  getDb,
  sanitizePatch,
  errorMessage,
  formatDate,
  getAll,
  safeGet,
  isConflict,
  updateWithVersion,
  updateDocumentWithLock,
  addDocument,
  deleteDocumentWithLock,
  getCachedData,
  setCachedData,
  clearCache,
  syncWorkerSizeDetailsByOrderConfig
};
