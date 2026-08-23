const dbUtils = require('../../数据库工具类');

function formatMoney(num) {
  const n = Number(num || 0);
  if (!Number.isFinite(n)) return '0.00';
  const parts = n.toFixed(2).split('.');
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return parts.join('.');
}

Page({
  data: {
    month: '',
    tab: 0,
    workerSummary: [],
    companyStatements: [],
    totalSalary: '0.00',
    totalReceivable: '0.00',
    formattedSalary: '0.00',
    formattedReceivable: '0.00',
    isLoading: true,
    isExporting: false,
    exportingKey: '',

    // 自定义时间范围导出弹窗
    showRangeModal: false,
    rangeStart: '',
    rangeEnd: '',
    today: '',

    // 备注弹窗状态
    showNoteModal: false,
    noteTargetType: '', // 'worker' | 'company'
    noteTargetId: '',
    noteTargetName: '',
    noteContent: '',

    // 编辑明细弹窗状态
    showDetailModal: false,
    editingDetail: null,
    editQty: '',
    editPrice: '',
    editSubtotalText: '0.00',

    // 编辑公司单价弹窗
    showPriceModal: false,
    editingCompanyRow: null,
    editCompanyPrice: '',

    // 工票单条备注弹窗
    showDetailNoteModal: false,
    editingDetailForNote: null,
    detailNoteContent: '',

    // 照片预览弹窗（左右滑动）
    showPhotoModal: false,
    photoModalClosing: false,
    photoList: [],
    currentPhotoIndex: 0,

    // Tab 底部指示条（宽度跟随文字自适应，平滑滑动）
    indicatorLeft: 0, indicatorWidth: 0, indicatorReady: false,
    // 弹窗关闭动画标志（同一时间只开一个弹窗，共用）
    modalClosing: false,
    // 统计数字弹跳动画开关
    statsBounce: false,
    // 键盘高度（用于弹窗输入框防遮挡）
    keyboardHeight: 0
  },

  preventMove() {},

  onLoad() {
    const d = new Date();
    const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    this.setData({ month, today });
    // 监听键盘高度变化，弹窗输入框防遮挡
    if (wx.onKeyboardHeightChange) {
      this._keyboardListener = wx.onKeyboardHeightChange(res => {
        this.setData({ keyboardHeight: res.height || 0 });
      });
    }
  },

  onUnload() {
    // 取消键盘监听
    if (this._keyboardListener && this._keyboardListener.stop) {
      this._keyboardListener.stop();
    }
  },

  onReady() {
    this.measureTabs();
  },

  onShow() {
    if (this.data.month) {
      this.load();
    }
  },

  onPullDownRefresh() {
    this.load(true).finally(() => wx.stopPullDownRefresh());
  },

  // 测量每个 tab 文字的宽度与位置，让指示条宽度跟随文字自适应
  measureTabs() {
    const query = this.createSelectorQuery();
    query.select('.tabs').boundingClientRect();
    query.selectAll('.tab-text').boundingClientRect();
    query.exec(res => {
      const tabsRect = res && res[0];
      const textRects = (res && res[1]) || [];
      if (!tabsRect || !textRects.length) return;
      this.tabMetrics = textRects.map(r => ({ left: r.left - tabsRect.left, width: r.width }));
      this._moveIndicator(this.data.tab, true);
    });
  },
  _moveIndicator(tab, instant) {
    const m = (this.tabMetrics || [])[tab];
    if (!m) return;
    const patch = { indicatorLeft: m.left, indicatorWidth: m.width };
    if (instant || !this.data.indicatorReady) patch.indicatorReady = true;
    this.setData(patch);
  },

  pickMonth(e) {
    this.setData({ month: e.detail.value, isLoading: true }, () => this.load());
  },

  switchTab(e) {
    const tab = Number(e.currentTarget.dataset.tab);
    if (tab !== this.data.tab) {
      this.setData({ tab }, () => {
        this._moveIndicator(tab);
        this._bounceStats();
      });
    }
  },

  toggleWorker(e) {
    const index = Number(e.currentTarget.dataset.index);
    const workerSummary = this.data.workerSummary.map((x, i) =>
      i === index ? { ...x, open: !x.open } : x
    );
    this.setData({ workerSummary });
  },

  toggleCompany(e) {
    const index = Number(e.currentTarget.dataset.index);
    const companyStatements = this.data.companyStatements.map((x, i) =>
      i === index ? { ...x, open: !x.open } : x
    );
    this.setData({ companyStatements });
  },

  async load(isSilent = false) {
    if (!this.data.month) return;
    if (!isSilent && !this.data.workerSummary.length && !this.data.companyStatements.length) {
      this.setData({ isLoading: true });
    }
    try {
      const response = await wx.cloud.callFunction({
        name: 'monthlySummary',
        data: { month: this.data.month }
      });
      const result = response.result || {};
      
      const workerSummary = (result.workerSummary || []).map(x => {
        const name = String(x.workerName || '工人').trim();
        const avatarText = name.length > 2 ? name.slice(-2) : name;
        const total = Number(x.totalSalary || 0);
        return {
          ...x,
          open: false,
          avatarText,
          note: x.note || '',
          salaryText: total.toFixed(2),
          formattedSalary: formatMoney(total),
          details: (x.details || []).map(d => {
            const subtotal = Number(d.subtotal || 0);
            const unitPrice = Number(d.unitPrice || 0);
            return {
              ...d,
              subtotalText: subtotal.toFixed(2),
              formattedSubtotal: formatMoney(subtotal),
              unitPriceText: unitPrice.toFixed(2)
            };
          })
        };
      });

      const companyStatements = (result.companyStatements || []).map(x => {
        const total = Number(x.totalReceivable || 0);
        const name = String(x.companyName || '公司').trim();
        const avatarText = name.length > 2 ? name.slice(0, 2) : name;
        return {
          ...x,
          open: false,
          avatarText,
          note: x.note || '',
          receivableText: total.toFixed(2),
          formattedReceivable: formatMoney(total),
          styles: (x.styles || []).map(s => {
            const styleRec = Number(s.receivable || 0);
            return {
              ...s,
              receivableText: styleRec.toFixed(2),
              formattedReceivable: formatMoney(styleRec),
              itemDetails: (s.itemDetails || []).map(d => ({
                ...d,
                receivableText: Number(d.receivable || 0).toFixed(2),
                formattedReceivable: formatMoney(d.receivable || 0),
                unitPriceText: Number(d.companyUnitPrice || 0).toFixed(2)
              }))
            };
          })
        };
      });

      const totalSalNum = workerSummary.reduce((sum, x) => sum + Number(x.totalSalary || 0), 0);
      const totalRecNum = companyStatements.reduce((sum, x) => sum + Number(x.totalReceivable || 0), 0);

      const newSalary = totalSalNum.toFixed(2);
      const newReceivable = totalRecNum.toFixed(2);
      const numbersChanged = newSalary !== this.data.totalSalary || newReceivable !== this.data.totalReceivable;

      this.setData({
        workerSummary,
        companyStatements,
        totalSalary: newSalary,
        totalReceivable: newReceivable,
        formattedSalary: formatMoney(totalSalNum),
        formattedReceivable: formatMoney(totalRecNum),
        isLoading: false
      }, () => {
        // 数字变化时触发弹跳动画
        if (numbersChanged) this._bounceStats();
      });
    } catch (e) {
      this.setData({ isLoading: false });
      this.showError('汇总刷新失败', e);
    }
  },

  // 统计数字弹跳：先移除类再加回，确保动画可以重复触发
  _bounceStats() {
    this.setData({ statsBounce: false }, () => {
      this.setData({ statsBounce: true });
      if (this._bounceTimer) clearTimeout(this._bounceTimer);
      this._bounceTimer = setTimeout(() => this.setData({ statsBounce: false }), 520);
    });
  },

  // ================= 弹窗通用关闭动画 =================
  // 先播放反向动画（下滑+缩小），再移除节点
  _animateModalClose(showKey) {
    if (this.data.modalClosing) return;
    this.setData({ modalClosing: true });
    setTimeout(() => {
      const patch = { [showKey]: false, modalClosing: false };
      if (showKey === 'showDetailModal') patch.editingDetail = null;
      if (showKey === 'showPriceModal') patch.editingCompanyRow = null;
      this.setData(patch);
    }, 220);
  },

  // ================= 1. 工票明细 编辑与删除 =================
  openEditDetail(e) {
    const detail = e.currentTarget.dataset.detail;
    const qty = String(detail.quantity || '');
    const price = String(detail.unitPrice || '');
    const subtotal = (Number(qty) * Number(price)).toFixed(2);
    this.setData({
      showDetailModal: true,
      modalClosing: false,
      editingDetail: detail,
      editQty: qty,
      editPrice: price,
      editSubtotalText: subtotal
    });
  },

  closeDetailModal() {
    this._animateModalClose('showDetailModal');
  },

  inputDetailQty(e) {
    const editQty = e.detail.value;
    const qty = Number(editQty);
    const price = Number(this.data.editPrice);
    const editSubtotalText = (qty && price) ? (qty * price).toFixed(2) : '0.00';
    this.setData({ editQty, editSubtotalText });
  },

  inputDetailPrice(e) {
    const editPrice = e.detail.value;
    const qty = Number(this.data.editQty);
    const price = Number(editPrice);
    const editSubtotalText = (qty && price) ? (qty * price).toFixed(2) : '0.00';
    this.setData({ editPrice, editSubtotalText });
  },

  async saveEditDetail() {
    const { editingDetail, editQty, editPrice } = this.data;
    const qty = Number(editQty);
    const price = Number(editPrice);
    if (!Number.isFinite(qty) || qty <= 0) {
      return wx.showToast({ title: '请输入有效的完成件数', icon: 'none' });
    }
    if (!Number.isFinite(price) || price <= 0) {
      return wx.showToast({ title: '请输入有效的工序单价', icon: 'none' });
    }
    wx.showLoading({ title: '保存修改中...' });
    try {
      const res = await wx.cloud.callFunction({
        name: 'monthlySummary',
        data: {
          action: 'updateDetail',
          detailId: editingDetail.detailId,
          completedQuantity: qty,
          unitPrice: price,
          expectedVersion: editingDetail._version
        }
      });
      if (res.result?.conflict) {
        wx.showModal({ title: '数据已被他人修改', content: res.result.message || '请刷新后重试', showCancel: false, success: () => this.load() });
        return;
      }
      this.closeDetailModal();
      wx.showToast({ title: '修改已生效' });
      this.load();
    } catch (e) {
      this.showError('修改工票失败', e);
    } finally {
      wx.hideLoading();
    }
  },

  deleteDetail(e) {
    const detail = e.currentTarget.dataset.detail;
    wx.showModal({
      title: '确认删除此工票？',
      content: `款号：${detail.styleNumber || '未填写'}\n工序：${detail.processName || '未填写'}\n件数：${detail.quantity} 件 (¥${detail.subtotalText})`,
      confirmColor: '#FF4D4F',
      confirmText: '删除',
      success: async (res) => {
        if (res.confirm) {
          wx.showLoading({ title: '正在删除...' });
          try {
            await wx.cloud.callFunction({
              name: 'monthlySummary',
              data: {
                action: 'deleteDetail',
                detailId: detail.detailId
              }
            });
            wx.showToast({ title: '工票已删除' });
            this.load();
          } catch (err) {
            this.showError('删除工票失败', err);
          } finally {
            wx.hideLoading();
          }
        }
      }
    });
  },

  // ================= 2. 备注系统 (工人/公司) =================
  openWorkerNote(e) {
    const { id, name, note } = e.currentTarget.dataset;
    this.setData({
      showNoteModal: true,
      modalClosing: false,
      noteTargetType: 'worker',
      noteTargetId: id,
      noteTargetName: name || '工人',
      noteContent: note || ''
    });
  },

  openCompanyNote(e) {
    const { style, company, note, id } = e.currentTarget.dataset;
    const targetKey = id ? `${id}__${style}` : `${company}__${style}`;
    this.setData({
      showNoteModal: true,
      modalClosing: false,
      noteTargetType: 'company',
      noteTargetId: targetKey,
      noteTargetName: `${company} (${style})`,
      noteContent: note || ''
    });
  },

  inputNoteContent(e) {
    this.setData({ noteContent: e.detail.value });
  },

  closeNoteModal() {
    this._animateModalClose('showNoteModal');
  },

  async saveNote() {
    const { noteTargetType, noteTargetId, noteTargetName, noteContent, month } = this.data;
    wx.showLoading({ title: '保存备注中...' });
    try {
      await wx.cloud.callFunction({
        name: 'monthlySummary',
        data: {
          action: 'saveNote',
          month,
          type: noteTargetType,
          targetId: noteTargetId,
          targetName: noteTargetName,
          content: noteContent
        }
      });
      this.closeNoteModal();
      wx.showToast({ title: '备注已保存' });
      // 立即更新本地数据，避免云函数重载延迟导致页面显示旧备注
      this.updateLocalNote(noteTargetType, noteTargetId, noteContent);
      // 后台静默重载以保证数据完全一致（不阻塞UI）
      this.load(true);
    } catch (e) {
      this.showError('保存备注失败', e);
    } finally {
      wx.hideLoading();
    }
  },

  // 本地即时更新备注，解决保存后页面/导出显示旧数据的问题
  updateLocalNote(type, targetId, content) {
    const noteText = String(content || '').trim();
    if (type === 'worker') {
      const workerSummary = this.data.workerSummary.map(x =>
        x.workerId === targetId ? { ...x, note: noteText } : x
      );
      this.setData({ workerSummary });
    } else if (type === 'company') {
      // targetId 格式："companyId__styleNumber"（款式备注）或 "companyId"/"companyName"（公司总备注）
      const parts = targetId.split('__');
      if (parts.length === 2) {
        const compKey = parts[0], styleNumber = parts[1];
        const companyStatements = this.data.companyStatements.map(comp => {
          if (comp.companyId === compKey || comp.companyName === compKey) {
            const styles = comp.styles.map(s =>
              s.styleNumber === styleNumber ? { ...s, note: noteText } : s
            );
            return { ...comp, styles };
          }
          return comp;
        });
        this.setData({ companyStatements });
      } else {
        const companyStatements = this.data.companyStatements.map(comp =>
          comp.companyId === targetId || comp.companyName === targetId ? { ...comp, note: noteText } : comp
        );
        this.setData({ companyStatements });
      }
    }
  },

  // ================= 3. 公司对账单编辑与删除 =================
  openEditCompanyPrice(e) {
    const row = e.currentTarget.dataset.row;
    this.setData({
      showPriceModal: true,
      modalClosing: false,
      editingCompanyRow: row,
      editCompanyPrice: String(row.companyUnitPrice || '')
    });
  },

  inputCompanyPrice(e) {
    this.setData({ editCompanyPrice: e.detail.value });
  },

  closePriceModal() {
    this._animateModalClose('showPriceModal');
  },

  async saveCompanyPrice() {
    const { editingCompanyRow, editCompanyPrice } = this.data;
    const price = Number(editCompanyPrice);
    if (!Number.isFinite(price) || price < 0) {
      return wx.showToast({ title: '请输入有效的单价', icon: 'none' });
    }
    wx.showLoading({ title: '更新单价中...' });
    try {
      const res = await wx.cloud.callFunction({
        name: 'monthlySummary',
        data: {
          action: 'updateCompanyPrice',
          orderId: editingCompanyRow.orderId,
          companyUnitPrice: price,
          expectedVersion: editingCompanyRow._version
        }
      });
      if (res.result?.conflict) {
        wx.showModal({ title: '数据已被他人修改', content: res.result.message || '请刷新后重试', showCancel: false, success: () => this.load() });
        return;
      }
      this.closePriceModal();
      wx.showToast({ title: '对账单价已更新' });
      this.load();
    } catch (e) {
      this.showError('更新单价失败', e);
    } finally {
      wx.hideLoading();
    }
  },

  deleteCompanyOrder(e) {
    const row = e.currentTarget.dataset.row;
    wx.showModal({
      title: '确认删除此对账款式？',
      content: `公司：${row.companyName}\n款号：${row.styleNumber}\n应收金额：¥${row.receivableText}\n\n注意：删除后将连带删除该款号下的生产单及工票记录！`,
      confirmColor: '#FF4D4F',
      confirmText: '确认删除',
      success: async (res) => {
        if (res.confirm) {
          wx.showLoading({ title: '正在删除...' });
          try {
            await wx.cloud.callFunction({
              name: 'monthlySummary',
              data: {
                action: 'deleteOrder',
                orderId: row.orderId
              }
            });
            wx.showToast({ title: '已删除对账单' });
            this.load();
          } catch (err) {
            this.showError('删除失败', err);
          } finally {
            wx.hideLoading();
          }
        }
      }
    });
  },

  // ================= 4. 导出 Excel =================
  async exportExcel() {
    if (this.data.isExporting) return;
    this.setData({ isExporting: true, exportingKey: 'all' });
    wx.showLoading({ title: '正在生成 Excel...', mask: true });
    try {
      const response = await wx.cloud.callFunction({
        name: 'monthlySummary',
        data: { month: this.data.month, action: 'export' }
      });
      const fileID = response.result?.fileID;
      if (!fileID) throw new Error('未生成导出文件');
      const download = await wx.cloud.downloadFile({ fileID });
      await wx.openDocument({
        filePath: download.tempFilePath,
        fileType: 'xlsx',
        showMenu: true
      });
    } catch (e) {
      this.showError('导出 Excel 失败', e);
    } finally {
      this.setData({ isExporting: false, exportingKey: '' });
      wx.hideLoading();
    }
  },

  async exportWorker(e) {
    if (this.data.isExporting) return;
    const { id, name } = e.currentTarget.dataset;
    const exportKey = `worker_${id || name}`;
    const displayName = name || '工人';
    this.setData({ isExporting: true, exportingKey: exportKey });
    wx.showLoading({ title: `导出 ${displayName}...`, mask: true });
    try {
      const response = await wx.cloud.callFunction({
        name: 'monthlySummary',
        data: {
          month: this.data.month,
          action: 'exportWorker',
          workerId: id,
          workerName: name
        }
      });
      const fileID = response.result?.fileID;
      if (!fileID) throw new Error('未生成导出文件');
      const download = await wx.cloud.downloadFile({ fileID });
      await wx.openDocument({
        filePath: download.tempFilePath,
        fileType: 'xlsx',
        showMenu: true
      });
    } catch (e) {
      this.showError('单人导出失败', e);
    } finally {
      this.setData({ isExporting: false, exportingKey: '' });
      wx.hideLoading();
    }
  },

  async exportCompany(e) {
    if (this.data.isExporting) return;
    const { id, name } = e.currentTarget.dataset;
    const exportKey = `company_${id || name}`;
    const displayName = name || '公司对账单';
    this.setData({ isExporting: true, exportingKey: exportKey });
    wx.showLoading({ title: `导出 ${displayName}...`, mask: true });
    try {
      const response = await wx.cloud.callFunction({
        name: 'monthlySummary',
        data: {
          month: this.data.month,
          action: 'exportCompany',
          companyId: id,
          companyName: name
        }
      });
      const fileID = response.result?.fileID;
      if (!fileID) throw new Error('未生成导出文件');
      const download = await wx.cloud.downloadFile({ fileID });
      await wx.openDocument({
        filePath: download.tempFilePath,
        fileType: 'xlsx',
        showMenu: true
      });
    } catch (e) {
      this.showError('对账单导出失败', e);
    } finally {
      this.setData({ isExporting: false, exportingKey: '' });
      wx.hideLoading();
    }
  },

  // ================= 4. 自定义时间范围导出 =================
  openRangeExport() {
    const now = new Date();
    const firstDay = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    this.setData({ showRangeModal: true, modalClosing: false, rangeStart: firstDay, rangeEnd: today });
  },
  pickRangeStart(e) { this.setData({ rangeStart: e.detail.value }); },
  pickRangeEnd(e) { this.setData({ rangeEnd: e.detail.value }); },
  closeRangeModal() { this._animateModalClose('showRangeModal'); },
  async confirmRangeExport() {
    const { rangeStart, rangeEnd, isExporting } = this.data;
    if (isExporting) return;
    if (!rangeStart || !rangeEnd) return wx.showToast({ title: '请选择起止日期', icon: 'none' });
    if (rangeStart > rangeEnd) return wx.showToast({ title: '开始日期不能晚于结束日期', icon: 'none' });
    this.setData({ showRangeModal: false, isExporting: true, exportingKey: 'range' });
    wx.showLoading({ title: '正在生成 Excel...', mask: true });
    try {
      const response = await wx.cloud.callFunction({
        name: 'monthlySummary',
        data: { action: 'exportRange', startDate: rangeStart, endDate: rangeEnd }
      });
      const fileID = response.result?.fileID;
      if (!fileID) throw new Error('未生成导出文件');
      const download = await wx.cloud.downloadFile({ fileID });
      await wx.openDocument({ filePath: download.tempFilePath, fileType: 'xlsx', showMenu: true });
    } catch (e) {
      this.showError('自定义时间导出失败', e);
    } finally {
      this.setData({ isExporting: false, exportingKey: '' });
      wx.hideLoading();
    }
  },

  // ================= 5. 工票单条备注 =================
  previewOrderImages(e) {
    const data = e.currentTarget.dataset;
    // 工人工资板块传 data-detail，公司对账板块传 data-row
    const source = data.detail || data.row;
    const imageList = source?.imageList || [];
    if (!imageList.length) {
      wx.showToast({ title: '该工单暂无图片', icon: 'none' });
      return;
    }
    // 兼容 imageList 可能是字符串数组或对象数组
    const urls = imageList.map(img => typeof img === 'string' ? img : (img.url || img.fileID || img.tempFilePath || '')).filter(Boolean);
    if (!urls.length) {
      wx.showToast({ title: '该工单暂无图片', icon: 'none' });
      return;
    }
    // 打开自定义照片预览弹窗（支持左右滑动）
    this.setData({
      showPhotoModal: true,
      photoModalClosing: false,
      photoList: urls,
      currentPhotoIndex: 0
    });
  },

  // 照片滑动切换
  onPhotoChange(e) {
    this.setData({ currentPhotoIndex: e.detail.current });
  },

  // 上一张照片
  prevPhoto() {
    const { currentPhotoIndex, photoList } = this.data;
    if (!photoList.length) return;
    const newIndex = currentPhotoIndex <= 0 ? photoList.length - 1 : currentPhotoIndex - 1;
    this.setData({ currentPhotoIndex: newIndex });
  },

  // 下一张照片
  nextPhoto() {
    const { currentPhotoIndex, photoList } = this.data;
    if (!photoList.length) return;
    const newIndex = currentPhotoIndex >= photoList.length - 1 ? 0 : currentPhotoIndex + 1;
    this.setData({ currentPhotoIndex: newIndex });
  },

  // 关闭照片预览弹窗（带反向动画）
  closePhotoModal() {
    if (this.data.photoModalClosing) return;
    this.setData({ photoModalClosing: true });
    setTimeout(() => {
      this.setData({ showPhotoModal: false, photoModalClosing: false, photoList: [], currentPhotoIndex: 0 });
    }, 220);
  },

  openDetailNote(e) {
    const { detail } = e.currentTarget.dataset;
    this.setData({
      showDetailNoteModal: true,
      modalClosing: false,
      editingDetailForNote: detail,
      detailNoteContent: detail.remark || ''
    });
  },

  closeDetailNoteModal() {
    this._animateModalClose('showDetailNoteModal');
  },

  inputDetailNoteContent(e) {
    this.setData({ detailNoteContent: e.detail.value });
  },

  async saveDetailNote() {
    const { editingDetailForNote, detailNoteContent } = this.data;
    if (!editingDetailForNote || !editingDetailForNote.detailId) {
      wx.showToast({ title: '工票数据异常', icon: 'none' });
      return;
    }
    const remarkText = String(detailNoteContent || '').trim();
    wx.showLoading({ title: '保存中...' });
    try {
      const db = wx.cloud.database();
      // 先查询当前工票版本号，实现乐观锁
      const detailId = editingDetailForNote.detailId;
      let currentVersion = 0;
      try {
        const snap = await db.collection('work_details').doc(detailId).get();
        currentVersion = Number(snap.data?._version || 0);
      } catch (e) {
        console.warn('查询工票版本失败，使用默认版本0', e);
      }
      // 使用乐观锁更新备注
      try {
        await dbUtils.updateWithVersion('work_details', detailId, currentVersion, { remark: remarkText });
      } catch (conflictErr) {
        if (dbUtils.isConflict(conflictErr)) {
          wx.hideLoading();
          wx.showModal({
            title: '数据已被他人修改',
            content: '这条工票刚刚被另一位管理员修改过，为避免覆盖，请刷新后重试。',
            showCancel: false,
            success: () => this.load(true)
          });
          return;
        }
        throw conflictErr;
      }
      this.closeDetailNoteModal();
      wx.showToast({ title: '备注已保存' });
      // 本地即时更新工票备注
      this.updateLocalDetailRemark(detailId, remarkText);
      // 后台静默重载保证数据一致
      this.load(true);
    } catch (e) {
      this.showError('保存工票备注失败', e);
    } finally {
      wx.hideLoading();
    }
  },

  // 本地即时更新单条工票的备注
  updateLocalDetailRemark(detailId, remark) {
    const workerSummary = this.data.workerSummary.map(worker => {
      const details = (worker.details || []).map(d =>
        d.detailId === detailId ? { ...d, remark } : d
      );
      return { ...worker, details };
    });
    this.setData({ workerSummary });
  },

  // 空状态引导：跳转生产单页
  goCreateOrder() {
    wx.switchTab({ url: '/pages/index/index' });
  },

  showError(title, error) {
    console.error(title, error);
    wx.showModal({
      title,
      content: String(error?.errMsg || error?.message || '未知错误').slice(0, 300),
      showCancel: false
    });
  }
});
