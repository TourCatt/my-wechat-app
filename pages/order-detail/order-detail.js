const app = getApp();
const dbUtils = require('../../数据库工具类');
const { formatMoney } = require('../../utils/calc');

Page({
  data: {
    order: null, processes: [], companyName: '未填写公司', loadNotice: '', itemRows: [], itemTotal: 0,
    timeRecords: [],  // 计时记录列表
    loadError: false,  // 加载失败时展示重试入口，避免整页白屏
    workDetailsByColor: {},  // 按颜色分组的工票记录，用于删除前检查
    // 尺码编辑弹窗
    showSizeEditModal: false,
    modalClosing: false,
    editingItemIndex: -1,
    editingSizeKey: '',
    sizeEditValue: '',
    // 键盘高度（用于弹窗输入框防遮挡）
    keyboardHeight: 0
  },
  onLoad(options) {
    this.id = options.id;
    this.load();
    // 监听键盘高度变化，弹窗输入框防遮挡
    // 注意：wx.onKeyboardHeightChange 无返回值，必须保存回调引用用 off 接口注销
    if (wx.onKeyboardHeightChange) {
      this._kbCallback = res => {
        this.setData({ keyboardHeight: res.height || 0 });
      };
      wx.onKeyboardHeightChange(this._kbCallback);
    }
  },
  onShow() {
    // 从工序分配页返回时自动刷新；首次进入跳过（onLoad 已调用 load）
    if (this._hasLoaded) this.load();
    this._hasLoaded = true;
  },
  onUnload() {
    // 取消键盘监听
    if (this._kbCallback && wx.offKeyboardHeightChange) {
      wx.offKeyboardHeightChange(this._kbCallback);
      this._kbCallback = null;
    }
  },
  onPullDownRefresh() {
    this.load().finally(() => wx.stopPullDownRefresh());
  },
  retryLoad() {
    this.setData({ loadError: false });
    this.load();
  },
  async load() {
    try {
      const db = app.globalData.db || wx.cloud.database();
      dbUtils.clearCache(`order_${this.id}`);
      dbUtils.clearCache(`details_${this.id}`);
      const [orderResult, { companies, workers: workerList }, detailsResult, timeRecordsRes] = await Promise.all([
        db.collection('production_orders').doc(this.id).get(),
        dbUtils.getMasterData(),
        dbUtils.safeGet(() => dbUtils.getAll(() => db.collection('work_details').where({ orderId: this.id, isRevoked: false }))),
        dbUtils.safeGet(() => dbUtils.getAll(() => db.collection('time_records').where({ orderId: this.id })))
      ]);

      const order = orderResult?.data || orderResult;
      const details = detailsResult?.data || detailsResult || [];
      const workerMap = Object.fromEntries(workerList.map(x => [x._id, x.name]));

      const totals = {}, sizeBreakdowns = {}, workDetailsByColor = {};
      details.forEach(x => {
        totals[x.processName] = (totals[x.processName] || 0) + Number(x.completedQuantity || 0);
        // 按颜色分组工票记录（未填写颜色的归入 '' 分组）
        // 注意：这里不能丢弃空色记录。删除款式/删除生产单的拦截完全依赖本结构汇总工票，
        // 一旦丢弃空色记录，无颜色款式会被误判为"无工票"而放行删除，留下孤儿工票。
        const color = (x.color || '').trim();
        if (!workDetailsByColor[color]) workDetailsByColor[color] = [];
        workDetailsByColor[color].push(x);
        if (x.sizeDetails && typeof x.sizeDetails === 'object') {
          if (!sizeBreakdowns[x.processName]) sizeBreakdowns[x.processName] = {};
          Object.keys(x.sizeDetails).forEach(s => {
            sizeBreakdowns[x.processName][s] = (sizeBreakdowns[x.processName][s] || 0) + Number(x.sizeDetails[s] || 0);
          });
        }
      });

      const itemRows = normalizeItems(order.items, order.totalQuantity);
      const itemTotal = itemRows.reduce((sum, item) => sum + item.quantity, 0);
      const notices = [];

      // 处理计时记录
      const timeData = (timeRecordsRes && timeRecordsRes.data) || [];
      const timeRecords = timeData.map(x => ({
        ...x,
        workerName: workerMap[x.workerId] || '未知工人',
        amount: Number(x.amount || 0),
        formattedAmount: formatMoney(Number(x.amount || 0)),
        formattedHourlyRate: formatMoney(Number(x.hourlyRate || 0))
      }));

      if (detailsResult?.error) notices.push(`工票明细读取失败：${dbUtils.errorMessage(detailsResult.error)}。请确认已创建 work_details 集合。`);

      this.setData({
        order: {
          ...order,
          totalQuantity: itemTotal || Number(order.totalQuantity || 0),
          createDateText: dbUtils.formatDate(order.createDate),
          // 归属月与录入时间并列展示：补录单二者不同，只显示 createDate 会让人误以为记错了月份
          monthText: /^\d{4}-\d{2}$/.test(String(order.month || '')) ? String(order.month) : '',
          isBackfill: !!order.isBackfill,
          companyUnitPriceText: formatMoney(order.companyUnitPrice)
        },
        companyName: (companies.find(x => x._id === order.companyId) || {}).name || '未填写公司',
        processes: (order.templateSnapshot || []).map((proc, idx) => {
          const name = typeof proc === 'string' ? proc : (proc.name || proc.processName || '未知工序');
          return {
            key: name + '_' + idx,
            name,
            assigned: totals[name] || 0,
            percent: itemTotal || order.totalQuantity ? Math.min(100, Math.round((totals[name] || 0) / (itemTotal || order.totalQuantity) * 100)) : 0,
            sizeBreakdown: sizeBreakdowns[name] || null,
            sizeBreakdownList: Object.entries(sizeBreakdowns[name] || {}).map(([nm, q]) => ({ name: nm, qty: q }))
          };
        }),
        itemRows, itemTotal, workDetailsByColor, timeRecords, loadNotice: notices.join('\n'), loadError: false
      });

      // 记录加载时的版本号，供写入时做乐观锁校验
      this.loadedVersion = Number(order._version || 0);

    } catch (e) {
      console.error('生产单详情加载失败', e);
      this.setData({ loadError: true });
      wx.showModal({ title: '生产单详情加载失败', content: dbUtils.errorMessage(e), showCancel: false });
    }
  },
  // 乐观锁条件更新：若他人已先修改，返回 null 提示冲突
  async _guardedUpdate(change) {
    try {
      const result = await dbUtils.updateWithVersion('production_orders', this.id, this.loadedVersion, change);
      this.loadedVersion = result._version;
      dbUtils.clearCache(`order_${this.id}`);
      dbUtils.notifyDataChanged('order');
      return result;
    } catch (error) {
      console.error('更新失败:', error);
      if (dbUtils.isConflict(error)) return false;
      throw error;
    }
  },
  _conflict() {
    wx.showModal({
      title: '数据已被他人修改',
      content: '另一位管理员刚刚修改了这张生产单，为避免覆盖他的改动，请点击确定刷新最新数据后重试。',
      showCancel: false,
      success: () => this.load()
    });
  },
  editOrder() { wx.navigateTo({ url: `/pages/order-edit/order-edit?id=${this.id}` }); },
  async toggleStatus() {
    const target = this.data.order.status === '进行中' ? '已完成' : '进行中';
    // 软提醒：标记"已完成"时若存在未报满的工序，弹窗警示差异但允许继续（业务确认：警示不拦截）
    if (target === '已完成') {
      const total = this.data.itemTotal || Number(this.data.order.totalQuantity || 0);
      const incomplete = (this.data.processes || []).filter(p => total > 0 && (p.assigned || 0) < total);
      if (incomplete.length) {
        const detail = incomplete.map(p => `${p.name}（${p.assigned}/${total}）`).join('、');
        const confirmed = await new Promise(resolve => wx.showModal({
          title: '⚠️ 有工序尚未报满',
          content: `以下工序未达到订单总数：${detail}。\n确定仍要标记为已完成吗？`,
          confirmText: '仍要完成',
          cancelText: '再想想',
          success: r => resolve(!!r.confirm),
          fail: () => resolve(false)
        }));
        if (!confirmed) return;
      }
    }
    try {
      const ok = await this._guardedUpdate({ status: target });
      if (!ok) return this._conflict();
      this.setData({ 'order.status': target });
      wx.showToast({ title: '状态已更新' });
      this.load(); // 静默刷新同步最新数据
    }
      catch (e) { wx.showModal({ title: '更新失败', content: dbUtils.errorMessage(e), showCancel: false }); }
  },
  openProcess(e) { wx.navigateTo({ url: `/pages/process-detail/process-detail?orderId=${this.id}&processName=${encodeURIComponent(e.currentTarget.dataset.name)}` }); },

  // ========== 尺码数量直接编辑 ==========
  openSizeEdit(e) {
    // 嵌套循环中必须用行索引 + 尺码索引精确定位，避免内层 index 遮蔽外层导致串行
    const rowIndex = Number(e.currentTarget.dataset.rowIndex);
    const sizeIndex = Number(e.currentTarget.dataset.sizeIndex);
    const item = this.data.itemRows[rowIndex];
    if (!item || !item.sizeConfig || !Array.isArray(item.sizeConfig.sizes) || !item.sizeConfig.sizeQty) return;
    const sizeKey = item.sizeConfig.sizes[sizeIndex];
    if (sizeKey === undefined || sizeKey === null) return;
    this.setData({
      showSizeEditModal: true,
      modalClosing: false,
      editingItemIndex: rowIndex,
      editingSizeKey: sizeKey,
      sizeEditValue: String(item.sizeConfig.sizeQty[sizeKey] || '')
    });
  },
  inputSizeEdit(e) { this.setData({ sizeEditValue: e.detail.value }); },
  // 关闭弹窗：先播放反向动画（下滑+缩小），再移除节点
  closeSizeEdit() {
    if (this.data.modalClosing) return;
    this.setData({ modalClosing: true });
    setTimeout(() => {
      this.setData({ showSizeEditModal: false, modalClosing: false, editingItemIndex: -1, editingSizeKey: '' });
    }, 220);
  },
  // 某产品行某尺码的"已报工数"：同订单、同颜色、同产品、未作废的工票，
  // 按工序分别累加 sizeDetails[尺码]，再取各工序合计的最大值。
  // 取最大值而非跨工序求和，口径与 pages/order-edit/order-edit.js:714-727 一致：
  // 每道工序都要把同样的件数各做一遍，跨工序求和（4 道工序各报 216 件 = 864）
  // 会把合法数据误判为超报。
  // 不分码工票（sizeDetails 为空）不参与本计算：它们不按尺码分配，
  // 同步函数 syncWorkerSizeDetailsByOrderConfig 也不会改动它们（见 数据库工具类.js:440-447）。
  _reportedQtyOfSize(item, sizeKey) {
    if (!item || !sizeKey) return 0;
    const garment = String(item.garment || '');
    const color = String(item.color || '').trim();
    const records = (this.data.workDetailsByColor || {})[color] || [];
    const perProcess = {};
    records.forEach(r => {
      if (String(r.garment || '') !== garment) return;
      const sd = r.sizeDetails;
      if (!sd || typeof sd !== 'object') return;
      const n = Number(sd[sizeKey]) || 0;
      if (!n) return;
      const p = String(r.processName || '');
      perProcess[p] = (perProcess[p] || 0) + n;
    });
    const sums = Object.values(perProcess);
    return sums.length ? Math.max.apply(null, sums) : 0;
  },
  async confirmSizeEdit() {
    const { editingItemIndex, editingSizeKey, sizeEditValue, itemRows, order } = this.data;
    if (editingItemIndex < 0 || !editingSizeKey) return;
    const newQty = Number(sizeEditValue);
    if (!Number.isFinite(newQty) || newQty < 0) {
      wx.showToast({ title: '请输入有效的数量', icon: 'none' });
      return;
    }

    // 已报工下限：该尺码已分配给工人的数量不允许被改小。
    // 下游 dbUtils.syncWorkerSizeDetailsByOrderConfig 会按 工人旧量/订单旧量*订单新量 等比压缩，
    // 改小订单数量会直接把工人已报的量压小甚至清零（数据库工具类.js:411-423），
    // 等于无声扣掉工人工资。这里必须在写库之前拦下。
    const limitItem = (order.items || [])[editingItemIndex];
    const reportedQty = this._reportedQtyOfSize(limitItem, editingSizeKey);
    if (reportedQty > 0 && newQty < reportedQty) {
      wx.showModal({
        title: '无法改小',
        content: `该尺码已报工 ${reportedQty} 件，数量不能小于 ${reportedQty} 件。\n\n如需调整，请先到对应工序删除或修改工票记录。`,
        showCancel: false
      });
      return;
    }
    try {
      wx.showLoading({ title: '保存中' });
      // 快照旧的尺码配置，用于保存后按比例同步工人的 sizeDetails
      const oldItem = (order.items || [])[editingItemIndex];
      const oldSizeConfig = oldItem && oldItem.sizeConfig && oldItem.sizeConfig.sizeQty ? { ...oldItem.sizeConfig.sizeQty } : {};
      const itemColor = oldItem ? (oldItem.color || '').trim() : '';

      // 构建新的 items 数组
      const newItems = (order.items || []).map((item, idx) => {
        if (idx !== editingItemIndex) return item;
        const sizeConfig = item.sizeConfig ? { ...item.sizeConfig } : { mode: 'alpha', sizes: [editingSizeKey], sizeQty: {} };
        sizeConfig.sizeQty = { ...(sizeConfig.sizeQty || {}), [editingSizeKey]: newQty };
        // 重新计算该行总数
        const sizeTotal = Object.values(sizeConfig.sizeQty).reduce((s, v) => s + (Number(v) || 0), 0);
        return { ...item, sizeConfig, quantity: sizeTotal > 0 ? sizeTotal : item.quantity };
      });

      // 更新总数
      const newTotalQuantity = newItems.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);

      const ok = await this._guardedUpdate({
        items: newItems,
        totalQuantity: newTotalQuantity
      });

      if (!ok) {
        wx.hideLoading();
        this.closeSizeEdit();
        return this._conflict();
      }

      // 清除缓存
      dbUtils.clearCache(`order_${this.id}`);

      // 按订单尺码配置变化，同步更新所有工人的 sizeDetails
      let syncRes = null;
      if (itemColor && Object.keys(oldSizeConfig).length > 0) {
        const newItemForSync = newItems[editingItemIndex];
        const newSizeConfig = newItemForSync && newItemForSync.sizeConfig && newItemForSync.sizeConfig.sizeQty ? { ...newItemForSync.sizeConfig.sizeQty } : {};
        try {
          syncRes = await dbUtils.syncWorkerSizeDetailsByOrderConfig(this.id, itemColor, newSizeConfig, oldSizeConfig);
        } catch (syncErr) {
          console.warn('同步工人尺码失败', syncErr);
        }
      }

      // 本地更新
      const newItemRows = itemRows.map((item, idx) => {
        if (idx !== editingItemIndex) return item;
        const sizeConfig = item.sizeConfig ? { ...item.sizeConfig } : { mode: 'alpha', sizes: [editingSizeKey], sizeQty: {} };
        sizeConfig.sizeQty = { ...(sizeConfig.sizeQty || {}), [editingSizeKey]: newQty };
        const sizeTotal = Object.values(sizeConfig.sizeQty).reduce((s, v) => s + (Number(v) || 0), 0);
        return { ...item, sizeConfig, quantity: sizeTotal > 0 ? sizeTotal : item.quantity };
      });

      this.setData({
        itemRows: newItemRows,
        itemTotal: newTotalQuantity,
        'order.items': newItems,
        'order.totalQuantity': newTotalQuantity
      });

      this.closeSizeEdit();
      if (syncRes && syncRes.failed > 0) {
        wx.showModal({
          title: '部分工人记录未同步',
          content: `订单已保存，但有 ${syncRes.failed} 条工人工票的尺码同步失败（多为网络原因）。\n请重新保存一次该尺码以重试同步。`,
          showCancel: false
        });
      } else if (syncRes && syncRes.updated > 0) {
        wx.showToast({ title: `已保存并同步 ${syncRes.updated} 位工人`, icon: 'none', duration: 2500 });
      } else {
        wx.showToast({ title: '已保存' });
      }
      // 延迟刷新，让用户看到保存成功
      setTimeout(() => this.load(), 500);
    } catch (e) {
      wx.showModal({ title: '保存失败', content: dbUtils.errorMessage(e), showCancel: false });
    } finally {
      wx.hideLoading();
    }
  },

  // ========== 删除款式 ==========
  deleteItem(e) {
    const index = Number(e.currentTarget.dataset.index);
    const item = this.data.itemRows[index];
    if (!item) return;

    // 历史订单没有 items 字段：列表显示的是 normalizeItems 的兜底行，数据库并无此行可删
    if (!Array.isArray(this.data.order.items) || !(this.data.order.items || []).length) {
      wx.showModal({
        title: '历史单据',
        content: '该生产单是历史数据（无明细行），显示的行仅为汇总展示，无法逐行删除。',
        showCancel: false
      });
      return;
    }

    // 分组键取自 order.items 的原始颜色（未填时为空串），
    // 不能直接用 item.color：itemRows 里的 color 是展示值，未填时被 normalizeItems 换成了 '—'，
    // 用它去 workDetailsByColor 里查会永远查不到，空色款式照样被放行删除。
    const rawItem = (this.data.order.items || [])[index] || {};
    const color = String(rawItem.color || '').trim();
    const colorLabel = color || '未填颜色';
    const workRecords = this.data.workDetailsByColor[color] || [];

    // 检查该款式下是否已有工票记录
    if (workRecords.length > 0) {
      const processNames = [...new Set(workRecords.map(r => r.processName))].join('、');
      wx.showModal({
        title: '无法删除',
        content: `该款式（${item.garment} ${colorLabel}）已有 ${workRecords.length} 条工票记录（工序：${processNames}），无法删除。\n\n请先到对应工序删除工票记录后，再删除该款式。`,
        showCancel: false
      });
      return;
    }

    // 弹窗确认
    wx.showModal({
      title: '确认删除',
      content: `确定删除「${item.garment} ${colorLabel} ${item.quantity}件」吗？\n\n删除后不可恢复，订单总件数将重新计算。`,
      confirmText: '删除',
      confirmColor: '#FF4D4F',
      success: async res => {
        if (!res.confirm) return;
        try {
          wx.showLoading({ title: '删除中' });
          const db = app.globalData.db || wx.cloud.database();

          // 从 items 数组中移除该元素
          const newItems = (this.data.order.items || []).filter((_, i) => i !== index);
          // 重新计算 totalQuantity
          const newTotalQuantity = newItems.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0);

          const ok = await this._guardedUpdate({ items: newItems, totalQuantity: newTotalQuantity });
          if (!ok) {
            wx.hideLoading();
            return this._conflict();
          }

          // 本地更新
          const newItemRows = this.data.itemRows.filter((_, i) => i !== index);
          this.setData({
            itemRows: newItemRows,
            itemTotal: newTotalQuantity,
            'order.items': newItems,
            'order.totalQuantity': newTotalQuantity
          });

          wx.showToast({ title: '已删除' });
          this.load(); // 静默刷新，同步最新 updatedAt（乐观锁基准）
        } catch (e) {
          wx.showModal({ title: '删除失败', content: dbUtils.errorMessage(e), showCancel: false });
        } finally {
          wx.hideLoading();
        }
      }
    });
  },

  // ========== 删除整个生产单 ==========
  async deleteOrder() {
    // 统计该生产单下所有工票记录
    const allWorkRecords = Object.values(this.data.workDetailsByColor || {}).flat();
    if (allWorkRecords.length > 0) {
      const processNames = [...new Set(allWorkRecords.map(r => r.processName))].join('、');
      wx.showModal({
        title: '无法删除',
        content: `该生产单已有 ${allWorkRecords.length} 条工票记录（工序：${processNames}），无法删除。\n\n请先到各工序删除所有工票记录后，再删除生产单。`,
        showCancel: false
      });
      return;
    }

    // 计时记录检查：订单详情页删除是"只删订单文档"，不级联清理计时记录
    // （time_records / misc_fees 镜像会残留，且汇总时计时工资不校验订单存在，
    // 会变成已删订单的幽灵工资）。报表页的删除入口有级联清理，这里与其口径对齐：
    // 有计时记录时拦截，引导先删计时，与上方计件工票拦截同款交互。
    const timeRecords = this.data.timeRecords || [];
    if (timeRecords.length > 0) {
      const timeNames = [...new Set(timeRecords.map(r => r.workerName))].join('、');
      wx.showModal({
        title: '无法删除',
        content: `该生产单还有 ${timeRecords.length} 条计时记录（工人：${timeNames}），无法删除。\n\n请先到对应工序删除计时记录后，再删除生产单。`,
        showCancel: false
      });
      return;
    }

    wx.showModal({
      title: '确认删除生产单',
      content: `确定删除生产单「${this.data.order.styleNumber}」吗？\n\n删除后不可恢复，该生产单的所有数据将被清除。`,
      confirmText: '删除',
      confirmColor: '#FF4D4F',
      success: async res => {
        if (!res.confirm) return;
        try {
          wx.showLoading({ title: '删除中' });

          // 使用数据库工具类删除，带乐观锁
          await dbUtils.deleteDocumentWithLock('production_orders', this.id, this.loadedVersion);

          // 清除缓存并通知刷新（首页订单列表 + 汇总报表）
          dbUtils.clearCache(`order_${this.id}`);
          dbUtils.notifyDataChanged('order');

          wx.showToast({ title: '已删除' });
          setTimeout(() => {
            wx.navigateBack();
          }, 500);
        } catch (e) {
          // 用 isConflict 判断而非 e.message.includes：部分错误只有 errMsg，message 为 undefined 会在 catch 内再抛 TypeError
          if (dbUtils.isConflict(e)) {
            this._conflict();
          } else {
            wx.showModal({ title: '删除失败', content: dbUtils.errorMessage(e), showCancel: false });
          }
        } finally {
          wx.hideLoading();
        }
      }
    });
  }
});

function normalizeItems(items, legacyTotal) {
  const source = Array.isArray(items) && items.length ? items : [{ garment: '上衣', color: '', quantity: legacyTotal || 0 }];
  return source.map(item => ({
    rid: uid(),
    garment: item.garment || '上衣',
    color: item.color || '—',
    quantity: Number(item.quantity) || 0,
    sizeConfig: item.sizeConfig ? {
      mode: item.sizeConfig.mode || 'alpha',
      sizes: Array.isArray(item.sizeConfig.sizes) ? [...item.sizeConfig.sizes] : [],
      sizeQty: item.sizeConfig.sizeQty ? { ...item.sizeConfig.sizeQty } : {}
    } : null
  }));
}
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
