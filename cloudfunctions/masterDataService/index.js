const cloud = require('wx-server-sdk');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

// 管理员白名单：为空时不拦截（避免未配置时锁死业务）。
// 上线后请在云开发控制台查询各管理员的 openid 填入，即可拒绝非管理员删除数据。
const ADMIN_OPENIDS = [];

function isAdmin() {
  if (!ADMIN_OPENIDS.length) return true;
  const { OPENID } = cloud.getWXContext();
  return ADMIN_OPENIDS.includes(OPENID);
}

// 基础资料删除服务：先查引用依赖，有依赖则拒绝删除并返回提示，无依赖才执行删除
exports.main = async (event) => {
  if (!isAdmin()) return { success: false, code: 'FORBIDDEN', message: '无权限操作' };

  const { action, id } = event || {};
  if (!action) throw new Error('缺少操作类型 action');
  if (!id) throw new Error('缺少记录 ID');

  // 删除公司：该公司下还有生产单（订单）关联时禁止删除
  if (action === 'deleteCompany') {
    const refs = await db.collection('production_orders').where({ companyId: id }).count();
    if (refs.total > 0) return { success: false, message: '该公司下还有关联数据，无法删除' };
    await db.collection('companies').doc(id).remove();
    return { success: true };
  }

  // 删除工人：该工人还有未冲正的工票记录时禁止删除
  if (action === 'deleteWorker') {
    const refs = await db.collection('work_details').where({ workerId: id, isRevoked: false }).count();
    if (refs.total > 0) return { success: false, message: '该工人还有关联的工票记录，无法删除' };
    await db.collection('workers').doc(id).remove();
    return { success: true };
  }

  // 删除模板：该模板被生产单引用过时禁止删除
  if (action === 'deleteTemplate') {
    const refs = await db.collection('production_orders').where({ templateId: id }).count();
    if (refs.total > 0) return { success: false, message: '该模板已被使用，无法删除' };
    await db.collection('template_library').doc(id).remove();
    return { success: true };
  }

  throw new Error('未知操作: ' + action);
};