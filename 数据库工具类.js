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

/**
 * 标准化款号：去除空格（半角+全角）、保留字母数字中文、转小写
 * @param {string} str - 原始款号
 * @returns {string} 标准化后的款号
 */
function normalizeStyleNo(str) {
  return String(str || '')
    .replace(/[\s\u3000]/g, '')           // 去空格（半角+全角）
    .replace(/[^\w\u4e00-\u9fa5]/g, '')   // 只保留字母、数字、下划线、中文
    .replace(/_/g, '')                     // 再去掉下划线（\w 包含下划线）
    .toLowerCase();
}

/**
 * 计算两个字符串的编辑距离（Levenshtein distance）
 * @param {string} a
 * @param {string} b
 * @returns {number} 编辑距离
 */
function levenshteinDistance(a, b) {
  const s1 = String(a || ''), s2 = String(b || '');
  const m = s1.length, n = s2.length;
  if (m === 0) return n;
  if (n === 0) return m;
  // 使用两行优化，空间复杂度 O(min(m,n))
  if (m < n) return levenshteinDistance(s2, s1);
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,        // 删除
        curr[j - 1] + 1,    // 插入
        prev[j - 1] + cost  // 替换
      );
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

// 小程序端 get() 单次上限为 20 条（100 是云函数端的限额）：
// limit(100) 会被钳制为 20，若按 100 判断翻页结束会永远提前退出、静默丢数据。
const CLIENT_PAGE_SIZE = 20;

// 全量分页拉取。推荐传入"查询工厂"（每次调用返回全新 Query），可安全并发翻页：
//   getAll(() => db.collection('x').where({...}).orderBy(...))
// 并发策略：count 与首页同时发出 → 剩余页按 5 页/批并发，把 N 次串行往返压缩为
// 约 1 + ceil((页数-1)/5) 次往返。串行翻页会导致数据量增长后首次加载线性变慢。
// 兼容旧签名（直接传 Query）：退回串行翻页，仅保证正确性。
async function getAll(makeQuery) {
  if (typeof makeQuery !== 'function') {
    const all = [];
    let skip = 0;
    while (true) {
      const page = await makeQuery.skip(skip).limit(CLIENT_PAGE_SIZE).get();
      all.push(...page.data);
      if (page.data.length < CLIENT_PAGE_SIZE) break;
      skip += page.data.length;
    }
    return { data: all };
  }
  const [cnt, first] = await Promise.all([
    makeQuery().count(),
    makeQuery().skip(0).limit(CLIENT_PAGE_SIZE).get()
  ]);
  const total = Number(cnt.total || 0);
  const all = [...(first.data || [])];
  if (total > CLIENT_PAGE_SIZE) {
    const skips = [];
    for (let s = CLIENT_PAGE_SIZE; s < total; s += CLIENT_PAGE_SIZE) skips.push(s);
    for (let i = 0; i < skips.length; i += 5) {
      const batch = skips.slice(i, i + 5);
      const pages = await Promise.all(batch.map(skip => makeQuery().skip(skip).limit(CLIENT_PAGE_SIZE).get()));
      pages.forEach(p => all.push(...(p.data || [])));
    }
  }
  return { data: all, total };
}

// ===== Tab 数据内存缓存（进程级，重启即失效）=====
// 目的：消除"每个 Tab 首次点击必卡"——app 启动时预取各 Tab 数据，组件激活时
// 命中新鲜缓存直接渲染（0 网络），保存/强制刷新路径绕过缓存并回写。
const _memCache = {};
function setMemCache(key, data) {
  _memCache[key] = { ts: Date.now(), data };
}
// maxAgeMs 内视为新鲜；过期返回 null（调用方走网络）
function getMemCache(key, maxAgeMs = 60 * 1000) {
  const c = _memCache[key];
  return c && Date.now() - c.ts <= maxAgeMs ? c.data : null;
}
function clearMemCache(key) {
  delete _memCache[key];
}
// 按前缀批量清除内存缓存（汇总/杂项缓存键带月份，如 tab_summary_2026-09）
function clearMemCacheByPrefix(prefix) {
  Object.keys(_memCache).forEach(k => { if (k.indexOf(prefix) === 0) delete _memCache[k]; });
}

/**
 * 数据写操作成功后统一调用：使关联内存缓存失效，并设置刷新标志。
 * 组件 pageLifetimes.show（reports-page 已内置）与宿主 onShow（home0 已内置）
 * 读到标志后会强制（绕过缓存与节流）重新加载，保证"编辑/退出返回即看到最新数据"。
 * @param {'order'|'work'|'master'} scope - 变更范围：
 *   order 工单增删改 / work 报工·计时·杂费·撤销 / master 公司·工人·模板
 */
function notifyDataChanged(scope) {
  try {
    // 首页订单列表：工单变更、报工（进度/状态）、基础资料（公司名 join）都可能受影响
    clearMemCache('tab_home');
    // 汇总/杂项缓存按月份分键：按前缀清除所有月份，避免漏清
    clearMemCacheByPrefix('tab_summary_');
    clearMemCacheByPrefix('tab_misc_');
    // AI 工作台的问答上下文快照（ai_ctx_*）：报工/冲正/改单后必须失效，
    // 否则 60s TTL 内模型仍在用旧快照回答"刚录的工票查不到"
    clearMemCacheByPrefix('ai_ctx_');
    if (scope === 'master') clearMemCache('tab_master');

    wx.setStorageSync('needRefreshOrderList', true);
    wx.setStorageSync('needRefreshSummary', true);
    if (scope === 'master') wx.setStorageSync('needRefreshMaster', true);
  } catch (e) { /* 缓存/标志写入失败不影响已落库的数据 */ }
}

const _sleep = (ms) => new Promise(r => setTimeout(r, ms));
function _currentMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/**
 * 查重款号
 * @param {string} styleNo - 当前输入的款号
 * @param {string} range - 'month' 或 'year'
 * @param {Array} companies - 公司列表（用于解析 companyId 为公司名），需包含 _id 和 name
 * @param {string} [excludeOrderId] - 排除的生产单ID（编辑已有单据时排除自身）
 * @param {string} [targetMonth] - 归属月 'YYYY-MM'（补录时由表单指定）。不传则用当前自然月。
 *   补录上月工单时必须传目标月，否则查重查的是本月，上月同款号查不到、会被重复录入。
 * @returns {Promise<Array>} 相似款号列表 [{styleNo, company, createdAt, similarity}]
 */
async function checkDuplicateStyleNo(styleNo, range, companies = [], excludeOrderId, targetMonth) {
  const input = normalizeStyleNo(styleNo);
  if (!input) return [];
  const db = getDb();
  const currentMonth = _currentMonth();
  // 补录场景：查重跟着"归属月"走，而不是当前自然月。传了合法 YYYY-MM 才采信。
  const scopeMonth = /^\d{4}-\d{2}$/.test(String(targetMonth || '')) ? String(targetMonth) : currentMonth;

  // 构建查询条件
  const _ = db.command;
  const condition = {};
  if (range === 'month') {
    condition.month = scopeMonth;
  } else {
    // 全年范围：优先 RegExp，部分云环境不支持时回退客户端过滤
    // 年份同样跟随归属月（跨年补录时用目标月所属年，否则查的是今年、漏掉去年同款号）
    try {
      condition.month = new RegExp('^' + scopeMonth.slice(0, 4) + '-');
    } catch (e) {
      // 无过滤，客户端处理
    }
  }
  if (excludeOrderId) {
    condition._id = _.neq(excludeOrderId);
  }
  const query = db.collection('production_orders').where(condition);

  const result = await getAll(() => query);
  let orders = result.data || [];

  // 如果 RegExp 查询没生效（返回空或全部），客户端按年过滤
  if (range === 'year') {
    const yearPrefix = scopeMonth.slice(0, 4) + '-';
    orders = orders.filter(o => String(o.month || '').startsWith(yearPrefix));
  }

  // 构建公司名映射
  const companyMap = {};
  (companies || []).forEach(c => { if (c._id) companyMap[c._id] = c.name || '未知公司'; });

  // 逐个比对
  const matches = [];
  orders.forEach(o => {
    const dbNorm = normalizeStyleNo(o.styleNumber || '');
    if (!dbNorm) return;
    if (dbNorm === input) {
      const createdAt = formatDate(o.createDate || o.createdAt || '');
      matches.push({
        styleNo: o.styleNumber || '',
        company: companyMap[o.companyId] || '未知公司',
        createdAt,
        similarity: 1.0
      });
    } else {
      const dist = levenshteinDistance(input, dbNorm);
      const maxLen = Math.max(input.length, dbNorm.length);
      const similarity = maxLen === 0 ? 1.0 : 1 - dist / maxLen;
      if (similarity >= 0.9) {
        const createdAt = formatDate(o.createDate || o.createdAt || '');
        matches.push({
          styleNo: o.styleNumber || '',
          company: companyMap[o.companyId] || '未知公司',
          createdAt,
          similarity: Math.round(similarity * 100) / 100
        });
      }
    }
  });

  // 按相似度降序、创建日期降序排列
  matches.sort((a, b) => {
    if (b.similarity !== a.similarity) return b.similarity - a.similarity;
    return new Date(b.createdAt) - new Date(a.createdAt);
  });

  return matches;
}

// 启动预热：错峰预取"汇总报表"和"基础资料"两个 Tab 的数据写入内存缓存。
// 首页（生产单）冷启动本来就会加载，由 index-page.load 自己回写缓存。
async function prefetchTabData() {
  // 预热 monthlySummary 云函数容器（冷启动通常 1-3s，预热后真实请求快很多）
  wx.cloud.callFunction({ name: 'monthlySummary', data: { action: 'ping' } }).catch(() => {});
  const db = getDb();
  await _sleep(1200); // 错峰：先让首页首屏数据落地，避免抢带宽
  try {
    const month = _currentMonth();
    const res = await wx.cloud.callFunction({ name: 'monthlySummary', data: { month } });
    if (res && res.result) setMemCache(`tab_summary_${month}`, res.result);
  } catch (e) { /* 预取失败静默，组件激活时会自行请求 */ }
  await _sleep(400);
  try {
    const [companies, workers, templates] = await Promise.all([
      getAll(() => db.collection('companies').orderBy('name', 'asc')),
      getAll(() => db.collection('workers').orderBy('name', 'asc')),
      getAll(() => db.collection('template_library').orderBy('templateName', 'asc'))
    ]);
    setMemCache('tab_master', {
      companies: companies.data || [],
      workers: workers.data || [],
      templates: templates.data || []
    });
  } catch (e) { /* 静默 */ }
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

function makeErr(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * 乐观锁更新：只写入传入字段，不把空值/未改字段整单覆盖。
 * 旧文档没有 _version 时按 0 处理。
 *
 * 优先走 dataService 云函数做原子条件更新（服务端支持 where({_id,_version}).update()，
 * 版本比对在更新条件内，真正防并发覆盖）；云函数未部署或网络失败时回退客户端直写
 * （旧三步逻辑，存在小概率并发覆盖窗口，部署 dataService 后即消除）。
 */
async function updateWithVersion(collectionName, docId, expectedVersion, patch) {
  try {
    const resp = await wx.cloud.callFunction({
      name: 'dataService',
      data: { action: 'updateWithVersion', collection: collectionName, docId, expectedVersion, patch }
    });
    const r = resp && resp.result;
    if (r && r.handled) {
      if (!r.success) throw makeErr(r.code || 'ERROR', r.message || '更新失败');
      return { result: { stats: { updated: r.updated != null ? r.updated : 1 } }, _version: r.version, data: r.data };
    }
    // 返回体无 handled 标志：云函数未部署，走客户端回退
  } catch (e) {
    if (e && e.code) throw e; // 云函数明确返回的业务错误（CONFLICT/NOT_FOUND 等）必须上抛
    console.warn('[updateWithVersion] dataService 云函数不可用，回退客户端直写:', errorMessage(e));
  }

  const db = getDb();
  const snap = await db.collection(collectionName).doc(docId).get();
  const current = snap.data;
  if (!current) {
    throw makeErr('NOT_FOUND', '记录不存在');
  }
  const currentVersion = Number(current._version || 0);
  const expected = Number(expectedVersion || 0);
  if (currentVersion !== expected) {
    throw makeErr('CONFLICT', '数据已被其他用户修改，请刷新后重试');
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
  // 优先走 dataService 云函数原子条件删除，未部署时回退客户端逻辑
  try {
    const resp = await wx.cloud.callFunction({
      name: 'dataService',
      data: { action: 'deleteWithVersion', collection: collectionName, docId, expectedVersion }
    });
    const r = resp && resp.result;
    if (r && r.handled) {
      if (!r.success) throw makeErr(r.code || 'ERROR', r.message || '删除失败');
      return { stats: { removed: r.removed != null ? r.removed : 1 } };
    }
  } catch (e) {
    if (e && e.code) throw e;
    console.warn('[deleteDocumentWithLock] dataService 云函数不可用，回退客户端直删:', errorMessage(e));
  }

  const db = getDb();
  const snap = await db.collection(collectionName).doc(docId).get();
  if (!snap.data) throw makeErr('NOT_FOUND', '文档不存在');
  const currentVersion = Number(snap.data._version || 0);
  if (Number(expectedVersion || 0) !== currentVersion) {
    throw makeErr('CONFLICT', '数据已被其他用户修改，请刷新后重试');
  }
  return db.collection(collectionName).doc(docId).remove();
}

function clearCache(key) {
  try {
    wx.removeStorageSync(`cached_${key}`);
  } catch (err) {}
}

/**
 * 当生产单的颜色尺码配置（sizeQty）发生变化时，按比例同步调整所有工人的 sizeDetails。
 * 两阶段缩放：先按比例算出每个工人的精确值并取整，再把每尺码的余数按小数部分
 * 大小补齐给相应工人——保证各工人新数量之和 == 订单新数量
 * （逐条独立 Math.round 会产生系统性偏差，多工人缩放后合计对不上订单数）。
 * @param {string} orderId - 生产单ID
 * @param {string} color - 颜色
 * @param {Object} newOrderSizeConfig - 新的订单尺码配置 { 尺码: 数量 }
 * @param {Object} oldOrderSizeConfig - 旧的订单尺码配置
 * @returns {{updated: number, failed: number}} 成功/失败的工人记录数（失败数供调用方提示）
 */
async function syncWorkerSizeDetailsByOrderConfig(orderId, color, newOrderSizeConfig, oldOrderSizeConfig) {
  if (!orderId || !color) return { updated: 0, failed: 0 };
  const db = getDb();
  const allRecords = await getAll(
    () => db.collection('work_details').where({
      orderId,
      color: color.trim(),
      isRevoked: false
    })
  );
  if (!allRecords.data || allRecords.data.length === 0) return { updated: 0, failed: 0 };

  // 阶段一：统一计算每个工人在每个尺码的配额（floor + 小数部分）
  const plans = allRecords.data.map(r => ({ r, sizes: {} }));
  Object.keys(newOrderSizeConfig).forEach(size => {
    const orderNewQty = Math.max(0, Number(newOrderSizeConfig[size]) || 0);
    const orderOldQty = Number(oldOrderSizeConfig?.[size] || 0);
    plans.forEach(p => {
      if (orderNewQty === 0 || orderOldQty <= 0) {
        // 尺码被删除（归零）或新加尺码（工人初始 0）
        p.sizes[size] = { floor: 0, frac: 0 };
        return;
      }
      const workerOldQty = Number(((p.r.sizeDetails && typeof p.r.sizeDetails === 'object') ? p.r.sizeDetails : {})[size] || 0);
      const exact = workerOldQty / orderOldQty * orderNewQty;
      p.sizes[size] = { floor: Math.floor(exact), frac: exact - Math.floor(exact) };
    });
    // 阶段二：余数分配给小数部分最大的工人（仅正向补齐；
    // 工人旧量之和超出订单旧量的超报场景不向下扣减，保持原有行为）
    let remain = orderNewQty - plans.reduce((s, p) => s + p.sizes[size].floor, 0);
    if (remain > 0) {
      const byFrac = [...plans].sort((a, b) => b.sizes[size].frac - a.sizes[size].frac);
      let i = 0;
      while (remain > 0) {
        byFrac[i % byFrac.length].sizes[size].floor += 1;
        remain--;
        i++;
      }
    }
  });

  const updateTasks = plans.map(async p => {
    try {
      const newSizeDetails = {};
      Object.keys(newOrderSizeConfig).forEach(size => { newSizeDetails[size] = p.sizes[size].floor; });

      // 对比新旧 sizeDetails，有变化才更新（兼容 key 顺序不同和类型差异）
      const oldSizeDetails = (p.r.sizeDetails && typeof p.r.sizeDetails === 'object') ? p.r.sizeDetails : {};
      const allKeys = new Set([...Object.keys(oldSizeDetails), ...Object.keys(newSizeDetails)]);
      const isSame = [...allKeys].every(k => Number(oldSizeDetails[k] || 0) === Number(newSizeDetails[k] || 0));
      if (isSame) { return null; }

      // 重新计算完成件数和小计金额
      const newCompletedQuantity = Object.values(newSizeDetails).reduce((s, v) => s + (Number(v) || 0), 0);
      const unitPrice = Number(p.r.unitPrice) || 0;
      const newSubtotal = Math.round(newCompletedQuantity * unitPrice * 100) / 100;

      await db.collection('work_details').doc(p.r._id).update({
        data: {
          sizeDetails: newSizeDetails,
          completedQuantity: newCompletedQuantity,
          subtotal: newSubtotal
        }
      });
      return p.r._id;
    } catch (err) {
      console.warn(`[syncWorkerSizeDetails] 工人记录 ${p.r._id} 更新失败:`, err);
      // 失败必须返回 false 与"无变化(null)"区分：任务内部已 catch、永不 reject，
      // 若也返回 null，下面的 failed 统计恒为 0，调用方的"部分未同步请重试"提示永不触发
      return false;
    }
  });

  // 使用 allSettled 确保单条失败不阻断整体。
  // 任务返回值约定：成功=_id（真值）、无变化=null、失败=false
  const results = await Promise.allSettled(updateTasks);
  const updated = results.filter(res => res.status === 'fulfilled' && res.value).length;
  const failed = results.filter(res => res.status === 'rejected' || res.value === false).length;
  return { updated, failed };
}

// 获取基础资料（公司/工人/模板）：60s 内存缓存复用，避免每次进入编辑页/详情页都全量重拉。
// 缓存键 tab_master 与 master-data-page 及启动预热共享，保存后 loadAll(true) 自动回写。
// 调用方如需强制回源，传 force=true。
async function getMasterData(force = false) {
  if (!force) {
    const cached = getMemCache('tab_master');
    if (cached) return cached;
  }
  const db = getDb();
  const [companies, workers, templates] = await Promise.all([
    getAll(() => db.collection('companies').orderBy('name', 'asc')),
    getAll(() => db.collection('workers').orderBy('name', 'asc')),
    getAll(() => db.collection('template_library').orderBy('templateName', 'asc'))
  ]);
  const result = {
    companies: companies.data || [],
    workers: workers.data || [],
    templates: templates.data || []
  };
  setMemCache('tab_master', result);
  return result;
}

module.exports = {
  getDb,
  sanitizePatch,
  errorMessage,
  formatDate,
  normalizeStyleNo,
  levenshteinDistance,
  checkDuplicateStyleNo,
  getAll,
  safeGet,
  isConflict,
  updateWithVersion,
  addDocument,
  deleteDocumentWithLock,
  clearCache,
  setMemCache,
  getMemCache,
  clearMemCache,
  clearMemCacheByPrefix,
  notifyDataChanged,
  prefetchTabData,
  getMasterData,
  syncWorkerSizeDetailsByOrderConfig
};
