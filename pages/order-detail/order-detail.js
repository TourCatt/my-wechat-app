const app = getApp();
const dbUtils = require('../../数据库工具类');
const { formatMoney } = require('../../utils/calc');

Page({
  data: {
    order: null, processes: [], companyName: '未填写公司', loadNotice: '', itemRows: [], itemTotal: 0,
    workDetailsByColor: {},  // 按颜色分组的工票记录，用于删除前检查
    // 尺码编辑弹窗
    showSizeEditModal: false,
    modalClosing: false,
    editingItemIndex: -1,
    editingSizeKey: '',
    sizeEditValue: '',
    // 实际数量调整弹窗
    showActualQtyModal: false,
    actualQtyForm: { total: '', colorData: {} },
    // 键盘高度（用于弹窗输入框防遮挡）
    keyboardHeight: 0
  },
  onLoad(options) {
    this.id = options.id;
    this.load();
    // 监听键盘高度变化，弹窗输入框防遮挡
    if (wx.onKeyboardHeightChange) {
      this._keyboardListener = wx.onKeyboardHeightChange(res => {
        this.setData({ keyboardHeight: res.height || 0 });
      });
    }
  },
  onShow() {
    // 从工序分配页返回时自动刷新；首次进入跳过（onLoad 已调用 load）
    if (this._hasLoaded) this.load();
    this._hasLoaded = true;
  },
  onUnload() {
    // 取消键盘监听
    if (this._keyboardListener && this._keyboardListener.stop) {
      this._keyboardListener.stop();
    }
  },
  onPullDownRefresh() {
    this.load().finally(() => wx.stopPullDownRefresh());
  },
  async load() {
    try {
      const db = app.globalData.db || wx.cloud.database();
      dbUtils.clearCache(`order_${this.id}`);
      dbUtils.clearCache(`details_${this.id}`);
      const [orderResult, companiesResult, detailsResult] = await Promise.all([
        db.collection('production_orders').doc(this.id).get(),
        dbUtils.safeGet(() => dbUtils.getAll(db.collection('companies'))),
        dbUtils.safeGet(() => dbUtils.getAll(db.collection('work_details').where({ orderId: this.id, isRevoked: false })))
      ]);

      const order = orderResult?.data || orderResult;
      const companies = companiesResult?.data || companiesResult || [];
      const details = detailsResult?.data || detailsResult || [];

      const totals = {}, sizeBreakdowns = {}, workDetailsByColor = {};
      details.forEach(x => {
        totals[x.processName] = (totals[x.processName] || 0) + Number(x.completedQuantity || 0);
        // 按颜色分组工票记录
        const color = (x.color || '').trim();
        if (color) {
          if (!workDetailsByColor[color]) workDetailsByColor[color] = [];
          workDetailsByColor[color].push(x);
        }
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

      if (companiesResult?.error) notices.push(`公司资料读取失败：${dbUtils.errorMessage(companiesResult.error)}`);
      if (detailsResult?.error) notices.push(`工票明细读取失败：${dbUtils.errorMessage(detailsResult.error)}。请确认已创建 work_details 集合。`);

      // 实际完成数量：如果未设置，默认等于额定数量
      const actualCompletedQuantity = order.actualCompletedQuantity != null ? Number(order.actualCompletedQuantity) : (itemTotal || Number(order.totalQuantity || 0));
      const actualColorData = order.actualColorData || {};

      this.setData({
        order: { ...order, totalQuantity: itemTotal || Number(order.totalQuantity || 0), actualCompletedQuantity, actualColorData, createDateText: dbUtils.formatDate(order.createDate), companyUnitPriceText: formatMoney(order.companyUnitPrice) },
        companyName: (companies.find(x => x._id === order.companyId) || {}).name || '未填写公司',
        processes: (order.templateSnapshot || []).map(name => ({ name, assigned: totals[name] || 0, percent: itemTotal || order.totalQuantity ? Math.min(100, Math.round((totals[name] || 0) / (itemTotal || order.totalQuantity) * 100)) : 0, sizeBreakdown: sizeBreakdowns[name] || null })),
        itemRows, itemTotal, workDetailsByColor, loadNotice: notices.join('\n')
      });

      // 记录加载时的版本信息，供写入时做乐观锁校验
      this.loadedVersion = Number(order._version || 0);
      this.loadedUpdatedAt = order.updatedAt || null;

    } catch (e) {
      console.error('生产单详情加载失败', e);
      wx.showModal({ title: '生产单详情加载失败', content: dbUtils.errorMessage(e), showCancel: false });
    }
  },
  // 乐观锁条件更新：若他人已先修改，返回 null 提示冲突
  async _guardedUpdate(change) {
    try {
      const result = await dbUtils.updateWithVersion('production_orders', this.id, this.loadedVersion, change);
      this.loadedVersion = result._version;
      dbUtils.clearCache(`order_${this.id}`);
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
    const status = this.data.order.status === '进行中' ? '已完成' : '进行中';
    try {
      const ok = await this._guardedUpdate({ status });
      if (!ok) return this._conflict();
      this.loadedUpdatedAt = new Date(); // serverDate 值本地拿不到，刷新拉最新
      this.setData({ 'order.status': status });
      wx.showToast({ title: '状态已更新' });
      this.load(); // 静默刷新同步最新 updatedAt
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
  async confirmSizeEdit() {
    const { editingItemIndex, editingSizeKey, sizeEditValue, itemRows, order } = this.data;
    if (editingItemIndex < 0 || !editingSizeKey) return;
    const newQty = Number(sizeEditValue);
    if (!Number.isFinite(newQty) || newQty < 0) {
      wx.showToast({ title: '请输入有效的数量', icon: 'none' });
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
      let syncCount = 0;
      if (itemColor && Object.keys(oldSizeConfig).length > 0) {
        const newItemForSync = newItems[editingItemIndex];
        const newSizeConfig = newItemForSync && newItemForSync.sizeConfig && newItemForSync.sizeConfig.sizeQty ? { ...newItemForSync.sizeConfig.sizeQty } : {};
        try {
          syncCount = await dbUtils.syncWorkerSizeDetailsByOrderConfig(this.id, itemColor, newSizeConfig, oldSizeConfig);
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
      if (syncCount > 0) {
        wx.showToast({ title: `已保存并同步 ${syncCount} 位工人`, icon: 'none', duration: 2500 });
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

    const color = (item.color || '').trim();
    const workRecords = this.data.workDetailsByColor[color] || [];

    // 检查该款式下是否已有工票记录
    if (workRecords.length > 0) {
      const processNames = [...new Set(workRecords.map(r => r.processName))].join('、');
      wx.showModal({
        title: '无法删除',
        content: `该款式（${item.garment} ${color}）已有 ${workRecords.length} 条工票记录（工序：${processNames}），无法删除。\n\n请先到对应工序删除工票记录后，再删除该款式。`,
        showCancel: false
      });
      return;
    }

    // 弹窗确认
    wx.showModal({
      title: '确认删除',
      content: `确定删除「${item.garment} ${color} ${item.quantity}件」吗？\n\n删除后不可恢复，订单总件数将重新计算。`,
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

          // 清除缓存
          dbUtils.clearCache(`order_${this.id}`);

          wx.showToast({ title: '已删除' });
          setTimeout(() => {
            wx.navigateBack();
          }, 500);
        } catch (e) {
          if (e.message.includes('已被修改')) {
            this._conflict();
          } else {
            wx.showModal({ title: '删除失败', content: dbUtils.errorMessage(e), showCancel: false });
          }
        } finally {
          wx.hideLoading();
        }
      }
    });
  },

  // ========== 实际完成数量调整 ==========
  // 阻止事件冒泡（弹窗内容区使用）
  stopPropagation() {},
  openActualQtyEdit() {
    const order = this.data.order;
    const itemRows = this.data.itemRows;
    // 初始化表单：实际总数 + 各颜色/码数的实际数量
    const colorData = {};
    itemRows.forEach(item => {
      const color = item.color || '—';
      const sizes = item.sizeConfig && item.sizeConfig.sizes ? item.sizeConfig.sizes : [];
      const sizeQty = {};
      if (sizes.length > 0) {
        sizes.forEach(s => {
          // 优先取 actualColorData 中的值，否则取额定值
          const actualVal = order.actualColorData && order.actualColorData[color] && order.actualColorData[color][s];
          sizeQty[s] = actualVal != null ? String(actualVal) : String(item.sizeConfig.sizeQty[s] || 0);
        });
      }
      const actualTotal = order.actualColorData && order.actualColorData[color] && order.actualColorData[color].total;
      colorData[color] = {
        total: actualTotal != null ? String(actualTotal) : String(item.quantity || 0),
        sizes: sizeQty,
        hasSizes: sizes.length > 0,
        sizeList: sizes
      };
    });
    this.setData({
      showActualQtyModal: true,
      modalClosing: false,
      actualQtyForm: {
        total: String(order.actualCompletedQuantity || this.data.itemTotal || 0),
        colorData
      }
    });
  },
  inputActualTotal(e) {
    this.setData({ 'actualQtyForm.total': e.detail.value });
  },
  inputActualColorTotal(e) {
    const { color } = e.currentTarget.dataset;
    this.setData({ [`actualQtyForm.colorData.${color}.total`]: e.detail.value });
  },
  inputActualSize(e) {
    const { color, size } = e.currentTarget.dataset;
    this.setData({ [`actualQtyForm.colorData.${color}.sizes.${size}`]: e.detail.value });
    // 自动计算该颜色的总数
    const colorData = this.data.actualQtyForm.colorData[color];
    if (colorData && colorData.hasSizes) {
      let sum = 0;
      Object.keys(colorData.sizes).forEach(s => { sum += Number(colorData.sizes[s]) || 0; });
      this.setData({ [`actualQtyForm.colorData.${color}.total`]: String(sum) });
    }
  },
  closeActualQtyModal() {
    this.setData({ modalClosing: true });
    setTimeout(() => {
      this.setData({ showActualQtyModal: false, modalClosing: false });
    }, 220);
  },
  async saveActualQty() {
    const form = this.data.actualQtyForm;
    const total = Number(form.total) || 0;
    if (total <= 0) {
      return wx.showToast({ title: '请输入有效数量', icon: 'none' });
    }
    // 构建 actualColorData
    const actualColorData = {};
    Object.keys(form.colorData).forEach(color => {
      const cd = form.colorData[color];
      const entry = { total: Number(cd.total) || 0 };
      if (cd.hasSizes) {
        Object.keys(cd.sizes).forEach(s => {
          entry[s] = Number(cd.sizes[s]) || 0;
        });
      }
      actualColorData[color] = entry;
    });
    try {
      wx.showLoading({ title: '保存中', mask: true });
      const ok = await this._guardedUpdate({
        actualCompletedQuantity: total,
        actualColorData
      });
      wx.hideLoading();
      if (!ok) return this._conflict();
      wx.showToast({ title: '已保存', icon: 'success' });
      this.closeActualQtyModal();
      this.load();
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '保存失败', content: dbUtils.errorMessage(e), showCancel: false });
    }
  }
});

function normalizeItems(items, legacyTotal) {
  const source = Array.isArray(items) && items.length ? items : [{ garment: '上衣', color: '', quantity: legacyTotal || 0 }];
  return source.map(item => ({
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
