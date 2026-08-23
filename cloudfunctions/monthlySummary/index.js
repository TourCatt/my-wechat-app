const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

// exceljs 体积大（MB 级），只在导出 Excel 时才加载；
// 顶部直接 require 会拖慢云函数冷启动，导致"首次打开报表 Tab 必卡"。
let _ExcelJS = null;
function getExcelJS() {
  if (!_ExcelJS) _ExcelJS = require('exceljs');
  return _ExcelJS;
}

// ====== 精确金额计算（避免浮点精度丢失，如 81 × 2.3 = 186.3 而非 186.29999999999998）======
function accMul(a, b) {
  a = Number(a || 0); b = Number(b || 0);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  const m = (a.toString().split('.')[1] || '').length;
  const n = (b.toString().split('.')[1] || '').length;
  return (Number(a.toString().replace('.', '')) * Number(b.toString().replace('.', ''))) / Math.pow(10, m + n);
}
function accAdd(a, b) {
  a = Number(a || 0); b = Number(b || 0);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Number(a || 0) + Number(b || 0);
  const m = Math.pow(10, Math.max((a.toString().split('.')[1] || '').length, (b.toString().split('.')[1] || '').length));
  return (a * m + b * m) / m;
}
// 保留两位小数的金额（去浮点尾差）
function money(n) { return Math.round(Number(n || 0) * 100) / 100; }

// 管理员白名单：为空时不拦截（避免未配置时锁死业务）。
// 上线后请在云开发控制台查询各管理员的 openid 填入，即可拒绝非管理员操作工资/对账数据。
const ADMIN_OPENIDS = [];

function isAdmin() {
  if (!ADMIN_OPENIDS.length) return true;
  const { OPENID } = cloud.getWXContext();
  return ADMIN_OPENIDS.includes(OPENID);
}

exports.main = async (event) => {
  if (!isAdmin()) return { success: false, code: 'FORBIDDEN', message: '无权限操作' };

  // 预热探活：客户端启动时调用一次，让云函数容器提前完成冷启动，不执行任何查询
  if (event.action === 'ping') return { success: true };

  // 默认月份按东八区计算：toISOString 是 UTC，每月 1 日 0:00-7:59（北京时间）会取到上月
  const month = event.month || new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 7);

  // 1. 保存备注 (工人备注/公司对账备注)
  if (event.action === 'saveNote') {
    const { type, targetId, targetName, content } = event;
    const noteText = String(content || '').trim();
    try {
      let existing = { data: [] };
      try {
        existing = await db.collection('monthly_notes').where({ month, type, targetId }).get();
      } catch (err) {
        if (String(err?.message || err?.errMsg || '').includes('not exist') || err?.errCode === -502005) {
          try { await db.createCollection('monthly_notes'); } catch (e) {}
        }
      }

      if (existing.data && existing.data.length > 0) {
        if (!noteText) {
          await db.collection('monthly_notes').doc(existing.data[0]._id).remove();
        } else {
          await db.collection('monthly_notes').doc(existing.data[0]._id).update({
            data: { content: noteText, updateTime: new Date() }
          });
        }
      } else if (noteText) {
        try {
          await db.collection('monthly_notes').add({
            data: { month, type, targetId, targetName: targetName || '', content: noteText, createTime: new Date(), updateTime: new Date() }
          });
        } catch (addErr) {
          if (String(addErr?.message || addErr?.errMsg || '').includes('not exist') || addErr?.errCode === -502005) {
            try { await db.createCollection('monthly_notes'); } catch (e) {}
            await db.collection('monthly_notes').add({
              data: { month, type, targetId, targetName: targetName || '', content: noteText, createTime: new Date(), updateTime: new Date() }
            });
          } else {
            throw addErr;
          }
        }
      }
      return { success: true };
    } catch (e) {
      console.error('保存备注失败', e);
      throw e;
    }
  }

  // 2. 修改工票明细 (修改件数/单价)
  if (event.action === 'updateDetail') {
    const { detailId, completedQuantity, unitPrice, expectedVersion } = event;
    if (!detailId) throw new Error('缺少 detailId');
    const qty = Number(completedQuantity);
    const price = Number(unitPrice);
    if (!Number.isFinite(qty) || qty <= 0) throw new Error('件数必须大于0');
    if (!Number.isFinite(price) || price <= 0) throw new Error('单价必须大于0');
    const snap = await db.collection('work_details').doc(detailId).get();
    const current = snap.data || {};
    const currentVersion = Number(current._version || 0);
    if (expectedVersion != null && Number(expectedVersion) !== currentVersion) {
      return { success: false, conflict: true, message: '数据已被其他管理员修改，请刷新后重试' };
    }
    await db.collection('work_details').doc(detailId).update({
      data: {
        completedQuantity: qty,
        unitPrice: price,
        subtotal: accMul(qty, price),
        _version: currentVersion + 1,
        updatedAt: new Date()
      }
    });
    return { success: true, _version: currentVersion + 1 };
  }

  // 3. 删除工票明细
  if (event.action === 'deleteDetail') {
    const { detailId } = event;
    if (!detailId) throw new Error('缺少 detailId');
    await db.collection('work_details').doc(detailId).update({
      data: { isRevoked: true }
    });
    return { success: true };
  }

  // 4. 修改公司对账单价
  if (event.action === 'updateCompanyPrice') {
    const { orderId, companyUnitPrice, expectedVersion } = event;
    const price = Number(companyUnitPrice);
    if (!Number.isFinite(price) || price < 0) throw new Error('单价不合法');
    if (orderId) {
      const snap = await db.collection('production_orders').doc(orderId).get();
      const current = snap.data || {};
      const currentVersion = Number(current._version || 0);
      if (expectedVersion != null && Number(expectedVersion) !== currentVersion) {
        return { success: false, conflict: true, message: '生产单已被其他管理员修改，请刷新后重试' };
      }
      await db.collection('production_orders').doc(orderId).update({
        data: { companyUnitPrice: price, _version: currentVersion + 1, updatedAt: new Date() }
      });
    }
    return { success: true };
  }

  // 5. 删除对账款式生产单
  if (event.action === 'deleteOrder') {
    const { orderId } = event;
    if (!orderId) throw new Error('缺少 orderId');
    // 先取订单信息：删除后需同步清理该款式的对账备注，
    // 否则同公司日后重建同款号时旧备注会“复活”
    let orderInfo = null;
    try {
      const snap = await db.collection('production_orders').doc(orderId).get();
      orderInfo = snap && snap.data;
    } catch (e) { /* 订单可能已被并发删除，继续执行主流程 */ }
    await db.collection('production_orders').doc(orderId).remove();
    await db.collection('work_details').where({ orderId }).update({
      data: { isRevoked: true }
    });
    if (orderInfo) {
      const styleKey = `${orderInfo.companyId || ''}__${orderInfo.styleNumber || ''}`;
      try {
        await db.collection('monthly_notes').where({ targetId: styleKey }).remove();
      } catch (e) { console.warn('清理款式备注失败:', e && (e.message || e.errMsg)); }
    }
    return { success: true };
  }

  // 5.5 全局搜索：所有历史月份按工人汇总工资（前端本地按关键词过滤）
  if (event.action === 'searchGlobal') {
    return await searchWorkerGlobal();
  }

  // 自定义时间范围导出（在 buildSummary 之前拦截，使用 buildRangeSummary）
  if (event.action === 'exportRange') {
    if (!event.startDate || !event.endDate) throw new Error('缺少 startDate 或 endDate');
    const summary = await buildRangeSummary(event.startDate, event.endDate);
    const fileID = await exportRangeWorkbook(summary, event.startDate, event.endDate);
    return { ...summary, fileID };
  }

  const summary = await buildSummary(month);

  if (event.action === 'export') {
    const fileID = await exportWorkbook(summary);
    return { ...summary, fileID };
  }
  if (event.action === 'exportWorker') {
    const fileID = await exportWorkerWorkbook(summary, event.workerId, event.workerName);
    return { ...summary, fileID };
  }
  if (event.action === 'exportCompany') {
    const fileID = await exportCompanyWorkbook(summary, event.companyId, event.companyName);
    return { ...summary, fileID };
  }
  return summary;
};

async function buildSummary(month) {
  // 先取本月订单，再按订单 id 反查工票：避免每次汇总全表扫描 work_details
  // （随历史数据线性增长，是报表首次加载慢的主因之一）
  const orders = await safeGetAll(() => db.collection('production_orders').where({ month }));
  const [details, workers, companies, notes] = await Promise.all([
    detailsForOrders(orders),
    safeGetAll(() => db.collection('workers')),
    safeGetAll(() => db.collection('companies')),
    safeGetAll(() => db.collection('monthly_notes').where({ month }))
  ]);
  return doAggregation(orders, details, workers, companies, notes, month);
}

// 按订单 id 列表拉取工票（_.in 过滤），订单为空时直接返回空数组
async function detailsForOrders(orders) {
  const ids = (orders || []).map(o => o && o._id).filter(Boolean);
  if (!ids.length) return [];
  const _ = db.command;
  return safeGetAll(() => db.collection('work_details').where({ orderId: _.in(ids) }));
}

// 自定义时间范围汇总：按起止日期所在月份筛选生产单
async function buildRangeSummary(startDate, endDate) {
  const startMonth = String(startDate).slice(0, 7);
  const endMonth = String(endDate).slice(0, 7);
  const _ = db.command;
  const orders = await safeGetAll(() => db.collection('production_orders').where({ month: _.gte(startMonth).and(_.lte(endMonth)) }));
  const [details, workers, companies, notes] = await Promise.all([
    detailsForOrders(orders),
    safeGetAll(() => db.collection('workers')),
    safeGetAll(() => db.collection('companies')),
    safeGetAll(() => db.collection('monthly_notes').where({ month: _.gte(startMonth).and(_.lte(endMonth)) }))
  ]);
  return doAggregation(orders, details, workers, companies, notes, `${startMonth}至${endMonth}`);
}

// 共享聚合逻辑：buildSummary 和 buildRangeSummary 共用
function doAggregation(orders, details, workers, companies, notes, label) {
  const orderMap = Object.fromEntries(orders.map(x => [x._id, x]));
  const workerMap = Object.fromEntries(workers.map(x => [x._id, x]));
  const companyMap = Object.fromEntries(companies.map(x => [x._id, x]));
  const validDetails = details.filter(x => !x.isRevoked && orderMap[x.orderId]);

  const workerNotes = {};
  const companyNotes = {};
  (notes || []).forEach(n => {
    if (n.type === 'worker') workerNotes[n.targetId] = n.content;
    if (n.type === 'company') companyNotes[n.targetId] = n.content;
  });

  const workerGroups = {};
  validDetails.forEach(detail => {
    const order = orderMap[detail.orderId];
    const key = detail.workerId;
    if (!workerGroups[key]) {
      workerGroups[key] = {
        workerId: key,
        workerName: workerMap[key]?.name || '未知工人',
        note: workerNotes[key] || '',
        totalSalary: 0,
        details: []
      };
    }
    const subtotal = money(Number(detail.subtotal ?? accMul(Number(detail.completedQuantity || 0), Number(detail.unitPrice || 0))));
    workerGroups[key].totalSalary = accAdd(workerGroups[key].totalSalary, subtotal);
    workerGroups[key].details.push({
      detailId: detail._id,
      orderId: detail.orderId,
      styleNumber: order.styleNumber || '',
      garment: detail.garment || '上衣',
      color: detail.color || '—',
      processName: detail.processName || '',
      quantity: Number(detail.completedQuantity || 0),
      unitPrice: Number(detail.unitPrice || 0),
      subtotal,
      sizeDetails: detail.sizeDetails || null,
      remark: detail.remark || '',
      imageList: order.imageList || [],
      _version: Number(detail._version || 0)
    });
  });
  const workerSummary = Object.values(workerGroups).map(group => ({
    ...group,
    details: group.details.sort((a, b) => `${a.styleNumber}${a.garment}${a.color}${a.processName}`.localeCompare(`${b.styleNumber}${b.garment}${b.color}${b.processName}`, 'zh-CN'))
  })).sort((a, b) => a.workerName.localeCompare(b.workerName, 'zh-CN'));

  const companyGroups = {};
  orders.forEach(order => {
    const orderDetails = validDetails.filter(x => x.orderId === order._id);
    const itemRows = normalizeItems(order.items, order.totalQuantity);
    const compId = order.companyId || 'unassigned';
    const compName = companyMap[order.companyId]?.name || '未填写公司';

    if (!companyGroups[compId]) {
      companyGroups[compId] = {
        companyId: order.companyId || '',
        companyName: compName,
        note: companyNotes[compId] || companyNotes[compName] || '',
        totalReceivable: 0,
        totalCompletedQty: 0,
        styles: []
      };
    }

    const styleItemDetails = [];
    let styleCompletedQty = 0;
    let styleReceivable = 0;

    itemRows.forEach(item => {
      const matching = orderDetails.filter(x => (x.garment || '上衣') === item.garment && (x.color || '') === item.color);
      const processTotals = {};
      matching.forEach(x => {
        processTotals[x.processName] = (processTotals[x.processName] || 0) + Number(x.completedQuantity || 0);
      });
      let completedQuantity = Object.keys(processTotals).length ? Math.max(...Object.values(processTotals)) : 0;
      if (order.status === '已完成') {
        completedQuantity = Math.max(completedQuantity, Number(item.quantity || 0));
      }
      const amount = money(accMul(completedQuantity, Number(order.companyUnitPrice || 0)));
      styleItemDetails.push({
        key: `${item.garment}_${item.color || '—'}`, // 前端 wx:key 用（同款下 类型+颜色 唯一）
        garment: item.garment,
        color: item.color || '—',
        orderQuantity: item.quantity,
        completedQuantity,
        companyUnitPrice: Number(order.companyUnitPrice || 0),
        receivable: amount
      });
      styleCompletedQty += completedQuantity;
      styleReceivable = accAdd(styleReceivable, amount);
    });

    const styleKey = `${order.companyId || ''}__${order.styleNumber || ''}`;
    companyGroups[compId].styles.push({
      orderId: order._id,
      companyId: order.companyId || '',
      companyName: compName,
      styleNumber: order.styleNumber || '未命名款号',
      companyUnitPrice: Number(order.companyUnitPrice || 0),
      note: companyNotes[styleKey] || '',
      completedQuantity: styleCompletedQty,
      receivable: styleReceivable,
      itemDetails: styleItemDetails,
      imageList: order.imageList || [],
      _version: Number(order._version || 0)
    });

    companyGroups[compId].totalReceivable = accAdd(companyGroups[compId].totalReceivable, styleReceivable);
    companyGroups[compId].totalCompletedQty += styleCompletedQty;
  });

  const companyStatements = Object.values(companyGroups).map(c => ({
    ...c,
    styles: c.styles.sort((a, b) => a.styleNumber.localeCompare(b.styleNumber, 'zh-CN'))
  })).sort((a, b) => a.companyName.localeCompare(b.companyName, 'zh-CN'));

  return { month: label, workerSummary, companyStatements };
}

async function exportWorkbook(summary, options = {}) {
  const { titlePrefix = '本月', label = summary.month, filename = `${summary.month}-工资与对账.xlsx` } = options;
  const ExcelJS = getExcelJS();
  const workbook = new ExcelJS.Workbook();
  workbook.creator = '生产管理小程序';
  workbook.created = new Date();
  const summarySheet = workbook.addWorksheet('工资汇总');
  summarySheet.columns = [
    { header: '工人', key: 'workerName', width: 18 },
    { header: `${titlePrefix}总工资`, key: 'totalSalary', width: 16 },
    { header: '备注', key: 'note', width: 26 }
  ];
  summary.workerSummary.forEach(x => summarySheet.addRow({ workerName: x.workerName, totalSalary: x.totalSalary, note: x.note || '' }));
  styleSheet(summarySheet, [`${titlePrefix}工资汇总`, `时间：${label}`], 3);
  summarySheet.getColumn('totalSalary').numFmt = '0.00';

  summary.workerSummary.forEach((worker, index) => {
    const sheet = workbook.addWorksheet(uniqueSheetName(workbook, worker.workerName || `工人${index + 1}`));
    // 动态收集该工人所有工票中出现的尺码
    const sizeSet = new Set();
    worker.details.forEach(d => { if (d.sizeDetails) Object.keys(d.sizeDetails).forEach(s => sizeSet.add(s)); });
    const sizeCols = sortSizes(Array.from(sizeSet));
    const baseCols = [
      { header: '款号', key: 'styleNumber', width: 18 }, { header: '产品类型', key: 'garment', width: 14 }, { header: '颜色', key: 'color', width: 12 },
      { header: '工序', key: 'processName', width: 14 }, { header: '完成件数', key: 'quantity', width: 12 }
    ];
    const sizeColDefs = sizeCols.map(s => ({ header: s, key: `size_${s}`, width: 8 }));
    const tailCols = [{ header: '单价', key: 'unitPrice', width: 12 }, { header: '备注', key: 'remark', width: 20 }, { header: '小计', key: 'subtotal', width: 14 }];
    sheet.columns = [...baseCols, ...sizeColDefs, ...tailCols];
    worker.details.forEach(x => {
      const row = { ...x };
      sizeCols.forEach(s => { row[`size_${s}`] = x.sizeDetails?.[s] || ''; });
      sheet.addRow(row);
    });
    sheet.addRow({ processName: '合计', subtotal: worker.totalSalary });
    if (worker.note) {
      sheet.addRow({ styleNumber: `备注：${worker.note}` });
    }
    styleSheet(sheet, [`${worker.workerName}工资单`, `时间：${label}${worker.note ? ' | 备注：' + worker.note : ''}`], 6 + sizeCols.length);
    sheet.getColumn('unitPrice').numFmt = '0.00'; sheet.getColumn('subtotal').numFmt = '0.00';
  });

  const companySheet = workbook.addWorksheet('公司对账汇总');
  companySheet.columns = [
    { header: '公司', key: 'companyName', width: 20 }, { header: '款号', key: 'styleNumber', width: 18 }, { header: '产品类型', key: 'garment', width: 14 },
    { header: '颜色', key: 'color', width: 12 }, { header: '订单件数', key: 'orderQuantity', width: 12 }, { header: '完成件数', key: 'completedQuantity', width: 12 },
    { header: '公司单价', key: 'companyUnitPrice', width: 12 }, { header: '应收金额', key: 'receivable', width: 14 }, { header: '备注', key: 'note', width: 24 }
  ];
  summary.companyStatements.forEach(comp => {
    comp.styles.forEach(statement => {
      statement.itemDetails.forEach((item, idx) => {
        companySheet.addRow({
          companyName: comp.companyName,
          styleNumber: statement.styleNumber,
          ...item,
          note: idx === 0 ? (statement.note || comp.note || '') : ''
        });
      });
    });
  });
  styleSheet(companySheet, ['公司对账汇总表', `时间：${label}`], 9);
  companySheet.getColumn('companyUnitPrice').numFmt = '0.00'; companySheet.getColumn('receivable').numFmt = '0.00';

  const buffer = await workbook.xlsx.writeBuffer();
  const upload = await cloud.uploadFile({ cloudPath: `exports/${filename}`, fileContent: Buffer.from(buffer) });
  return upload.fileID;
}

// 自定义时间范围导出：复用 exportWorkbook，替换标题和文件名
async function exportRangeWorkbook(summary, startDate, endDate) {
  const startMonth = String(startDate).slice(0, 7);
  const endMonth = String(endDate).slice(0, 7);
  return exportWorkbook(summary, {
    titlePrefix: '时间段',
    label: `${startMonth}至${endMonth}`,
    filename: `工资报表_${startMonth}至${endMonth}.xlsx`
  });
}

async function exportWorkerWorkbook(summary, workerId, workerName) {
  const worker = (summary.workerSummary || []).find(x => (workerId && x.workerId === workerId) || (workerName && x.workerName === workerName));
  if (!worker) throw new Error('未找到该工人的工资明细');
  const ExcelJS = getExcelJS();
  const workbook = new ExcelJS.Workbook();
  workbook.creator = '生产管理小程序';
  workbook.created = new Date();
  const sheet = workbook.addWorksheet(`${worker.workerName || '工人'}工资单`);
  // 动态收集尺码
  const sizeSet = new Set();
  worker.details.forEach(d => { if (d.sizeDetails) Object.keys(d.sizeDetails).forEach(s => sizeSet.add(s)); });
  const sizeCols = sortSizes(Array.from(sizeSet));
  const baseCols = [
    { header: '款号', key: 'styleNumber', width: 18 },
    { header: '产品类型', key: 'garment', width: 14 },
    { header: '颜色', key: 'color', width: 12 },
    { header: '工序', key: 'processName', width: 14 },
    { header: '完成件数', key: 'quantity', width: 12 }
  ];
  const sizeColDefs = sizeCols.map(s => ({ header: s, key: `size_${s}`, width: 8 }));
  const tailCols = [{ header: '单价', key: 'unitPrice', width: 12 }, { header: '备注', key: 'remark', width: 20 }, { header: '小计', key: 'subtotal', width: 14 }];
    sheet.columns = [...baseCols, ...sizeColDefs, ...tailCols];
    worker.details.forEach(x => {
      const row = { ...x };
      sizeCols.forEach(s => { row[`size_${s}`] = x.sizeDetails?.[s] || ''; });
      sheet.addRow(row);
    });
    sheet.addRow({ processName: '合计', subtotal: worker.totalSalary });
    if (worker.note) {
      sheet.addRow({ styleNumber: `备注：${worker.note}` });
    }
    styleSheet(sheet, [`${worker.workerName}工资单`, `月份：${summary.month}${worker.note ? ' | 备注：' + worker.note : ''}`], 6 + sizeCols.length);
    sheet.getColumn('unitPrice').numFmt = '0.00';
    sheet.getColumn('subtotal').numFmt = '0.00';

    const buffer = await workbook.xlsx.writeBuffer();
    const safeName = String(worker.workerName || '工人').replace(/[\\/?*\[\]:]/g, '');
    const upload = await cloud.uploadFile({ cloudPath: `exports/${summary.month}-${safeName}-工资单.xlsx`, fileContent: Buffer.from(buffer) });
    return upload.fileID;
  }

async function exportCompanyWorkbook(summary, companyId, companyName) {
  const comp = (summary.companyStatements || []).find(x => (companyId && x.companyId === companyId) || (companyName && x.companyName === companyName));
  if (!comp) throw new Error('未找到该公司对账数据');

  // 查询该公司当月的杂项费用：优先按 companyId 关联，兼容迁移前仅存公司名称的存量数据
  let miscFees = [];
  try {
    const _ = db.command;
    const miscRes = await db.collection('misc_fees').where(_.or([
      { companyId: comp.companyId, month: summary.month },
      { company: comp.companyName, month: summary.month }
    ])).get();
    miscFees = miscRes.data || [];
  } catch (e) {
    console.warn('查询杂项费用失败', e);
  }
  const miscTotal = miscFees.reduce((sum, f) => sum + Number(f.totalAmount || 0), 0);

  const ExcelJS = getExcelJS();
  const workbook = new ExcelJS.Workbook();
  workbook.creator = '生产管理小程序';
  workbook.created = new Date();
  const sheet = workbook.addWorksheet(`${comp.companyName || '公司'}对账单`);
  sheet.columns = [
    { header: '款号', key: 'styleNumber', width: 18 },
    { header: '产品类型', key: 'garment', width: 14 },
    { header: '颜色', key: 'color', width: 12 },
    { header: '订单件数', key: 'orderQuantity', width: 12 },
    { header: '完成件数', key: 'completedQuantity', width: 12 },
    { header: '公司单价', key: 'companyUnitPrice', width: 12 },
    { header: '应收金额', key: 'receivable', width: 14 },
    { header: '备注', key: 'note', width: 24 }
  ];
  comp.styles.forEach(statement => {
    statement.itemDetails.forEach((item, idx) => {
      sheet.addRow({
        styleNumber: statement.styleNumber,
        ...item,
        note: idx === 0 ? (statement.note || '') : ''
      });
    });
  });
  sheet.addRow({ styleNumber: '款式合计', completedQuantity: comp.totalCompletedQty, receivable: comp.totalReceivable });

  // 杂项费用区域
  if (miscFees.length > 0) {
    sheet.addRow({}); // 空一行
    sheet.addRow({ styleNumber: '其他费用' });
    miscFees.forEach((fee, idx) => {
      sheet.addRow({
        styleNumber: fee.name,
        completedQuantity: fee.quantity != null ? fee.quantity : '',
        companyUnitPrice: fee.unitPrice != null ? fee.unitPrice : '',
        receivable: fee.totalAmount,
        note: fee.remark || ''
      });
    });
    sheet.addRow({ styleNumber: '费用小计', receivable: miscTotal });
    sheet.addRow({ styleNumber: '公司总计', receivable: Number(comp.totalReceivable || 0) + miscTotal });
  }

  if (comp.note) {
    sheet.addRow({ styleNumber: `公司总备注：${comp.note}` });
  }
  styleSheet(sheet, [`${comp.companyName}本月对账单`, `月份：${summary.month}${comp.note ? ' | 备注：' + comp.note : ''}`], 8);
  sheet.getColumn('companyUnitPrice').numFmt = '0.00';
  sheet.getColumn('receivable').numFmt = '0.00';

  const buffer = await workbook.xlsx.writeBuffer();
  const safeComp = String(comp.companyName || '公司').replace(/[\\/?*\[\]:]/g, '');
  const upload = await cloud.uploadFile({ cloudPath: `exports/${summary.month}-${safeComp}-对账单.xlsx`, fileContent: Buffer.from(buffer) });
  return upload.fileID;
}

function normalizeItems(items, legacyTotal) {
  const source = Array.isArray(items) && items.length ? items : [{ garment: '上衣', color: '', quantity: legacyTotal || 0 }];
  return source.map(x => ({ garment: x.garment || '上衣', color: x.color || '', quantity: Number(x.quantity || 0) }));
}

function styleSheet(sheet, titleRows, columnCount) {
  sheet.spliceRows(1, 0, [titleRows[0]], [titleRows[1]]);
  sheet.mergeCells(1, 1, 1, columnCount); sheet.mergeCells(2, 1, 2, columnCount);
  sheet.getCell('A1').font = { bold: true, size: 16 }; sheet.getCell('A2').font = { color: { argb: 'FF667085' }, size: 11 };
  sheet.getRow(3).font = { bold: true, color: { argb: 'FFFFFFFF' } }; sheet.getRow(3).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1769FF' } };
  sheet.views = [{ state: 'frozen', ySplit: 3 }];
}

function uniqueSheetName(workbook, raw) {
  const base = String(raw).replace(/[\\/?*\[\]:]/g, '').slice(0, 28) || '工资单';
  let name = base, index = 2;
  while (workbook.getWorksheet(name)) name = `${base.slice(0, 27)}${index++}`;
  return name;
}

// 尺码排序：码数模式按 ALPHA_SIZES 顺序，长度模式按数字顺序
const ALPHA_SIZES = ['5XS', '4XS', '3XS', '2XS', 'XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', '5XL'];
function sortSizes(sizes) {
  return sizes.sort((a, b) => {
    const na = Number(a), nb = Number(b);
    if (!isNaN(na) && !isNaN(nb)) return na - nb;
    const ia = ALPHA_SIZES.indexOf(a), ib = ALPHA_SIZES.indexOf(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return String(a).localeCompare(String(b));
  });
}

// 全局搜索：拉取所有未冲正工票，按工人分组，列出每个工人的各月工资
async function searchWorkerGlobal() {
  const [orders, details, workers] = await Promise.all([
    safeGetAll(() => db.collection('production_orders')),
    safeGetAll(() => db.collection('work_details')),
    safeGetAll(() => db.collection('workers'))
  ]);
  const orderMap = Object.fromEntries(orders.map(x => [x._id, x]));
  const workerMap = Object.fromEntries(workers.map(x => [x._id, x]));
  const groups = {};
  details.forEach(detail => {
    if (detail.isRevoked) return;
    const order = orderMap[detail.orderId];
    if (!order) return;
    const workerId = detail.workerId;
    if (!workerId) return;
    if (!groups[workerId]) {
      groups[workerId] = { workerId, workerName: workerMap[workerId]?.name || '未知工人', monthMap: {}, totalSalary: 0 };
    }
    const month = order.month || '未知月份';
    const subtotal = money(Number(detail.subtotal ?? accMul(Number(detail.completedQuantity || 0), Number(detail.unitPrice || 0))));
    groups[workerId].monthMap[month] = accAdd(groups[workerId].monthMap[month] || 0, subtotal);
    groups[workerId].totalSalary = accAdd(groups[workerId].totalSalary, subtotal);
  });
  const results = Object.values(groups)
    .map(g => ({
      workerId: g.workerId,
      workerName: g.workerName,
      totalSalary: money(g.totalSalary),
      months: Object.entries(g.monthMap)
        .sort((a, b) => b[0].localeCompare(a[0]))
        .map(([month, amount]) => ({ month, amount: money(amount) }))
    }))
    .sort((a, b) => b.totalSalary - a.totalSalary);
  return { results };
}

async function safeGetAll(queryGetter) {
  try {
    const query = typeof queryGetter === 'function' ? queryGetter() : queryGetter;
    const result = [];
    let skip = 0;
    while (true) {
      const page = await query.skip(skip).limit(1000).get();
      result.push(...page.data);
      if (page.data.length < 1000) return result;
      skip += 1000;
    }
  } catch (error) {
    const msg = String(error?.message || error?.errMsg || '');
    // 集合尚未创建（首次使用）＝确实无数据，静默返回空
    if (msg.includes('not exist') || error?.errCode === -502005) return [];
    // 权限/超时等真实故障必须上抛，让前端弹错误提示，而不是把故障伪装成“本月无数据”
    console.error('safeGetAll 查询失败（上抛调用方）:', msg);
    throw error;
  }
}

