const app = getApp();
const dbUtils = require('../../数据库工具类');
const GARMENTS = ['上衣', '裤子', '裙子', '外套', '其他'];

Page({
  data: {
    isEdit: false, orderId: '', companies: [], templates: [], allTemplates: [],
    companyIndex: -1, templateIndex: -1, companyName: '', templateName: '',
    templateKeyword: '', imageList: [], imageUrlList: [], garmentOptions: GARMENTS, totalQuantity: 0,
    form: { items: [createItem()] },
    // 尺码配置弹窗状态
    showSizeModal: false,
    sizeModalClosing: false,
    sizeModalIndex: -1,
    sizeModalMode: 'alpha',
    sizeModalSizes: [],
    // 数量对齐
    quantityManuallyEdited: {}
  },
  onLoad(options) {
    this.setData({ isEdit: !!options.id, orderId: options.id || '' });
    this.loadOptions().then(() => options.id ? this.loadOrder(options.id) : this.recalculateTotal());
  },
  onShow() { if (this.data.orderId || this.data.companies.length) this.loadOptions(); },
  onPullDownRefresh() {
    // 仅刷新下拉数据，避免覆盖表单中未保存的输入
    this.loadOptions().finally(() => wx.stopPullDownRefresh());
  },
  async loadOptions() {
    try {
      const db = app.globalData.db || wx.cloud.database();
      const [companies, templates] = await Promise.all([dbUtils.getAll(db.collection('companies')), dbUtils.getAll(db.collection('template_library'))]);
      this.setData({ companies: companies.data || [], templates: templates.data || [], allTemplates: templates.data || [] });
    } catch (e) { this.showSaveError('基础资料加载失败', e); }
  },
  async loadOrder(id) {
    try {
      const db = app.globalData.db || wx.cloud.database();
      const order = (await db.collection('production_orders').doc(id).get()).data;
      this.loadedVersion = Number(order._version || 0);
      const companyIndex = this.data.companies.findIndex(x => x._id === order.companyId);
      const items = normalizeItems(order.items, order.totalQuantity);
      this.setData({
        form: { companyId: order.companyId || '', templateId: order.templateId || '', styleNumber: order.styleNumber || '', companyUnitPrice: order.companyUnitPrice || '', items },
        imageList: order.imageList || [], companyIndex,
        companyName: companyIndex >= 0 ? this.data.companies[companyIndex].name : '', templateName: '已保存模板快照',
        quantityManuallyEdited: {}
      }, async () => {
        this.recalculateTotal();
        // 加载后对有尺码配置的行自动汇总
        items.forEach((item, idx) => {
          if (item.sizeConfig && item.sizeConfig.sizes && item.sizeConfig.sizes.length) {
            this.recalcItemSizeTotal(idx);
          }
        });
        // 将已有图片的 cloud:// fileID 转换为临时链接
        if (order.imageList && order.imageList.length) {
          const urls = await this.resolveImageUrls(order.imageList);
          this.setData({ imageUrlList: urls });
        }
      });
    } catch (e) { this.showSaveError('生产单加载失败', e); }
  },

  // 将 cloud:// fileID 转换为临时 HTTP 链接（解决非创建者无法查看图片的问题）
  async resolveImageUrls(fileIDs) {
    if (!fileIDs || !fileIDs.length) return [];
    try {
      const res = await wx.cloud.callFunction({
        name: 'getFileURL',
        data: { fileList: fileIDs }
      });
      if (res.result && res.result.success && res.result.fileList) {
        return res.result.fileList.map(item => item.tempFileURL || item.fileID);
      }
      return fileIDs;
    } catch (e) {
      console.warn('[resolveImageUrls] 获取临时链接失败，使用原 fileID:', e);
      return fileIDs;
    }
  },
  pickCompany(e) {
    const companyIndex = Number(e.detail.value), company = this.data.companies[companyIndex];
    if (company) this.setData({ companyIndex, companyName: company.name, 'form.companyId': company._id });
  },
  pickTemplate(e) {
    const templateIndex = Number(e.detail.value), template = this.data.templates[templateIndex];
    if (template) this.setData({ templateIndex, templateName: template.templateName, 'form.templateId': template._id });
  },
  searchTemplate(e) {
    const keyword = e.detail.value.trim();
    this.setData({ templateKeyword: keyword, templates: this.data.allTemplates.filter(x => x.templateName.includes(keyword)), templateIndex: -1, templateName: '', 'form.templateId': '' });
  },
  createTemplate() { wx.setStorageSync('masterDataRequest', { tab: 2, create: true }); wx.switchTab({ url: '/pages/home2/home2' }); },
  inputForm(e) { this.setData({ [`form.${e.currentTarget.dataset.key}`]: e.detail.value }); },
  pickGarment(e) {
    const index = Number(e.currentTarget.dataset.index), garmentIndex = Number(e.detail.value);
    const items = this.cloneItems();
    items[index] = { ...items[index], garment: GARMENTS[garmentIndex], garmentIndex, customGarment: garmentIndex === 4 ? items[index].customGarment : '' };
    this.setData({ 'form.items': items });
  },
  inputItem(e) {
    const index = Number(e.currentTarget.dataset.index), key = e.currentTarget.dataset.key;
    if (key === 'quantity') this.setData({ [`quantityManuallyEdited.${index}`]: true });
    const items = this.cloneItems();
    items[index] = { ...items[index], [key]: e.detail.value };
    if (key === 'quantity') this.calcSizeStatus(items, index);
    this.setData({ 'form.items': items }, () => { if (key === 'quantity') this.recalculateTotal(); });
  },
  addItem() {
    const newItems = this.cloneItems().concat(createItem());
    const newEdited = { ...this.data.quantityManuallyEdited };
    newEdited[newItems.length - 1] = false;
    this.setData({ 'form.items': newItems, quantityManuallyEdited: newEdited });
  },
  removeItem(e) {
    const index = Number(e.currentTarget.dataset.index);
    const filtered = this.cloneItems().filter((_, i) => i !== index);
    const finalItems = filtered.length ? filtered : [createItem()];
    const newEdited = {};
    finalItems.forEach((_, i) => {
      const origIdx = i >= index ? i + 1 : i;
      newEdited[i] = this.data.quantityManuallyEdited?.[origIdx] || false;
    });
    this.setData({ 'form.items': finalItems, quantityManuallyEdited: newEdited }, () => this.recalculateTotal());
  },
  recalculateTotal() {
    const totalQuantity = this.data.form.items.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
    this.setData({ totalQuantity });
  },

  // 深拷贝 items（确保 sizeConfig 嵌套对象也被拷贝）
  cloneItems() {
    return this.data.form.items.map(item => ({
      ...item,
      sizeConfig: item.sizeConfig ? {
        mode: item.sizeConfig.mode,
        sizes: [...item.sizeConfig.sizes],
        sizeQty: { ...item.sizeConfig.sizeQty }
      } : null
    }));
  },

  // ================= 尺码配置 =================
  openSizeConfig(e) {
    const index = Number(e.currentTarget.dataset.index);
    const item = this.data.form.items[index];
    const cfg = item.sizeConfig || { mode: null, sizes: [], sizeQty: {} };
    this.setData({
      showSizeModal: true,
      sizeModalIndex: index,
      sizeModalMode: cfg.mode || 'alpha',
      sizeModalSizes: Array.isArray(cfg.sizes) ? [...cfg.sizes] : []
    });
  },
  closeSizeModal() { this.setData({ showSizeModal: false, sizeModalIndex: -1 }); },
  switchModalSizeMode(e) {
    const mode = e.currentTarget.dataset.mode;
    this.setData({ sizeModalMode: mode, sizeModalSizes: [] });
  },
  onModalSizeChange(e) { this.setData({ sizeModalSizes: e.detail.selected || [] }); },

  // 确认保存该行的尺码配置
  confirmSizeConfig() {
    const index = this.data.sizeModalIndex;
    if (index < 0) return;
    const mode = this.data.sizeModalMode;
    const sizes = this.data.sizeModalSizes;
    if (!sizes.length) {
      wx.showToast({ title: '请至少选择一个尺码', icon: 'none' });
      return;
    }
    // 保留已有的 sizeQty
    const oldCfg = this.data.form.items[index].sizeConfig || { sizeQty: {} };
    const sizeQty = {};
    sizes.forEach(s => { sizeQty[s] = oldCfg.sizeQty?.[s] || ''; });

    // 一次性构建新的 items，避免嵌套 setData
    const items = this.cloneItems();
    items[index].sizeConfig = { mode, sizes, sizeQty };
    this.calcSizeStatus(items, index);

    this.setData({
      'form.items': items,
      showSizeModal: false,
      sizeModalIndex: -1
    }, () => this.recalculateTotal());
  },

  removeSizeConfig(e) {
    const index = Number(e.currentTarget.dataset.index);
    wx.showModal({
      title: '确认删除尺码配置',
      content: '删除后该颜色行将不再按尺码录入，确定删除？',
      success: res => {
        if (res.confirm) {
          const items = this.cloneItems();
          items[index] = { ...items[index], sizeConfig: null, sizeWarning: '', sizeMatched: false, sizeHint: '', sizeSum: 0 };
          this.setData({ 'form.items': items });
        }
      }
    });
  },

  // 尺码数量输入：只更新当前格数值，不触发计算（避免输入途中视图刷新干扰光标/打断多位数录入）
  inputSizeQty(e) {
    const index = Number(e.currentTarget.dataset.index);
    const size = e.currentTarget.dataset.size;
    const items = this.cloneItems();
    const item = items[index];
    if (!item.sizeConfig) return;
    item.sizeConfig.sizeQty[size] = e.detail.value;
    this.setData({ 'form.items': items });
  },
  // 输入框失去焦点后再统一计算码数合计与提示状态，并同步总件数
  blurSizeQty(e) {
    const index = Number(e.currentTarget.dataset.index);
    const items = this.cloneItems();
    this.calcSizeStatus(items, index);
    this.setData({ 'form.items': items }, () => this.recalculateTotal());
  },

  // 计算某行的码数合计与提示状态（空值视为 0）
  // - 总数已填且一致 → 绿色“码数合计一致”
  // - 总数已填但不一致 → 红色警告
  // - 总数未填 → 自动回填数量，并显示灰色合计提示
  calcSizeStatus(items, index) {
    const item = items[index];
    if (!item) return;
    if (!item.sizeConfig || !Array.isArray(item.sizeConfig.sizes) || !item.sizeConfig.sizes.length) {
      item.sizeSum = 0;
      item.sizeWarning = '';
      item.sizeMatched = false;
      item.sizeHint = '';
      return;
    }
    let sum = 0;
    item.sizeConfig.sizes.forEach(s => { sum += Number(item.sizeConfig.sizeQty?.[s]) || 0; });
    item.sizeSum = sum;
    let total = Number(item.quantity) || 0;
    if (sum > 0 && !this.data.quantityManuallyEdited?.[index] && total <= 0) {
      item.quantity = String(sum);
      total = sum;
    }
    if (sum > 0 && total > 0) {
      if (sum === total) {
        item.sizeWarning = '';
        item.sizeMatched = true;
        item.sizeHint = '';
      } else {
        item.sizeWarning = `⚠️ 码数合计 ${sum} 件，与总数 ${total} 件不符`;
        item.sizeMatched = false;
        item.sizeHint = '';
      }
    } else if (sum > 0) {
      item.sizeWarning = '';
      item.sizeMatched = false;
      item.sizeHint = `💡 当前码数合计为 ${sum} 件`;
    } else {
      item.sizeWarning = '';
      item.sizeMatched = false;
      item.sizeHint = '';
    }
  },

  // 加载订单后对有尺码配置的行汇总并同步提示状态
  recalcItemSizeTotal(index) {
    const items = this.cloneItems();
    this.calcSizeStatus(items, index);
    this.setData({ 'form.items': items }, () => this.recalculateTotal());
  },

  async chooseImages() {
    try {
      const r = await wx.chooseImage({ count: 9, sizeType: ['compressed'], sourceType: ['album', 'camera'] });
      wx.showLoading({ title: '上传中' });
      const files = await Promise.all(r.tempFilePaths.map(filePath => wx.cloud.uploadFile({ cloudPath: `orders/${Date.now()}-${Math.random().toString(16).slice(2)}.jpg`, filePath })));
      const newFileIDs = files.map(x => x.fileID);
      this.setData({ imageList: this.data.imageList.concat(newFileIDs) });
      // 新上传的图片也获取临时链接
      const newUrls = await this.resolveImageUrls(newFileIDs);
      this.setData({ imageUrlList: this.data.imageUrlList.concat(newUrls) });
    } catch (e) { if (e.errMsg && !e.errMsg.includes('cancel')) this.showSaveError('图片上传失败', e); } finally { wx.hideLoading(); }
  },
  // 删除已上传的照片
  deleteImage(e) {
    const index = Number(e.currentTarget.dataset.index);
    if (index < 0 || index >= this.data.imageList.length) return;
    wx.showModal({
      title: '确认删除',
      content: '确定删除这张照片吗？',
      confirmText: '删除',
      confirmColor: '#FF4D4F',
      success: res => {
        if (!res.confirm) return;
        const list = [...this.data.imageList];
        const urlList = [...this.data.imageUrlList];
        list.splice(index, 1);
        urlList.splice(index, 1);
        this.setData({ imageList: list, imageUrlList: urlList });
        wx.showToast({ title: '已删除', icon: 'none' });
      }
    });
  },
  async startOcr() {
    let isLoading = false;
    try {
      const imageList = this.data.imageList || [];
      let fileID = imageList[0], localPath = '';
      if (!fileID) {
        const r = await wx.chooseImage({ count: 1, sizeType: ['compressed'], sourceType: ['album', 'camera'] });
        localPath = r.tempFilePaths[0]; wx.showLoading({ title: '上传图片中' }); isLoading = true;
        const upload = await wx.cloud.uploadFile({ cloudPath: `orders/${Date.now()}-ocr.jpg`, filePath: localPath });
        fileID = upload.fileID; this.setData({ imageList: this.data.imageList.concat(fileID) });
      }
      wx.navigateTo({ url: `/pages/ocr-extract/ocr-extract?fileID=${encodeURIComponent(fileID)}&localPath=${encodeURIComponent(localPath)}`, success: res => res.eventChannel.on('ocrResult', data => this.applyOcrResult(data)) });
    } catch (e) { if (e.errMsg && !e.errMsg.includes('cancel')) this.showSaveError('识图图片准备失败', e); } finally { if (isLoading) wx.hideLoading(); }
  },
  applyOcrResult(result) {
    const patch = {};
    if (result.styleNumber) patch['form.styleNumber'] = result.styleNumber;
    if (result.companyUnitPrice !== undefined && result.companyUnitPrice !== '') patch['form.companyUnitPrice'] = result.companyUnitPrice;
    if (result.fileID && !this.data.imageList.includes(result.fileID)) patch.imageList = this.data.imageList.concat(result.fileID);
    if (result.totalQuantity !== undefined && result.totalQuantity !== '') {
      const items = this.cloneItems();
      if (items[0]) {
        items[0].quantity = result.totalQuantity;
        this.calcSizeStatus(items, 0);
      }
      patch['form.items'] = items;
    }
    const company = this.data.companies.find(x => x.name === result.companyName);
    if (company) { patch.companyIndex = this.data.companies.findIndex(x => x._id === company._id); patch.companyName = company.name; patch['form.companyId'] = company._id; }
    this.setData(patch, () => this.recalculateTotal());
    if (result.companyName && !company) wx.showModal({ title: '公司未匹配', content: `识别到公司"${result.companyName}"，请在"合作公司"中手动选择或先到基础资料创建。`, showCancel: false });
    wx.showToast({ title: '识别内容已回填', icon: 'none' });
  },
  saveOrder() {
    const f = this.data.form;
    if (!f.styleNumber || !String(f.styleNumber).trim()) return toast('请填写款号');
    if (!this.data.totalQuantity) return toast('请至少填写一行产品明细数量');
    if (f.items.some(item => !Number(item.quantity) || Number(item.quantity) < 0)) return toast('请检查产品明细数量');
    if (f.items.some(item => item.garment === '其他' && !(item.customGarment || '').trim())) return toast('请填写自定义产品类型');
    if (!this.data.isEdit && !f.templateId) return toast('请选择工序模板');
    const missing = [];
    if (!f.companyId) missing.push('合作公司');
    if (!f.companyUnitPrice && f.companyUnitPrice !== 0) missing.push('公司单价');
    if (!this.data.imageList.length) missing.push('款式图片');
    if (missing.length) return wx.showModal({ title: '还有内容未填写', content: `尚未填写：${missing.join('、')}。是否继续保存？`, cancelText: '继续填写', confirmText: '继续保存', success: r => r.confirm && this.persistOrder() });
    this.persistOrder();
  },
  async persistOrder() {
    const f = this.data.form;
    const db = app.globalData.db || wx.cloud.database();
    const orderId = this.data.orderId;
    const isEdit = this.data.isEdit;

    // ====== 严格校验 orderId ======
    if (isEdit && (!orderId || typeof orderId !== 'string' || orderId.trim() === '')) {
      wx.showModal({
        title: '保存失败',
        content: '订单ID无效，无法保存修改。请返回订单列表重新进入编辑页。\n\norderId=' + JSON.stringify(orderId),
        showCancel: false
      });
      return;
    }

    // 编辑模式下，先验证文档是否存在
    if (isEdit) {
      try {
        const docCheck = await db.collection('production_orders').doc(orderId).get();
        if (!docCheck.data || !docCheck.data._id) {
          throw new Error('文档不存在或已被删除');
        }
      } catch (docErr) {
        wx.showModal({
          title: '保存失败',
          content: '订单文档不存在或无权限访问。\n\n错误信息：' + (docErr?.errMsg || docErr?.message || JSON.stringify(docErr)) + '\n\n建议：1. 检查云数据库权限设置；2. 确认当前微信号是订单创建者；3. 临时将集合权限改为"所有用户可读写"测试。',
          showCancel: false
        });
        return;
      }
    }

    // 构造 items（确保所有字段类型正确）
    const items = f.items.map((item, idx) => {
      const base = {
        garment: String(item.garment === '其他' ? (item.customGarment || '').trim() : (item.garment || '其他')),
        color: String((item.color || '').trim()),
        quantity: Number(item.quantity) || 0
      };
      // 保存尺码配置
      if (item.sizeConfig && item.sizeConfig.mode && Array.isArray(item.sizeConfig.sizes) && item.sizeConfig.sizes.length) {
        const sizeQty = {};
        item.sizeConfig.sizes.forEach(s => {
          const v = Number(item.sizeConfig.sizeQty?.[s]);
          if (Number.isFinite(v) && v > 0) sizeQty[String(s)] = v;
        });
        base.sizeConfig = {
          mode: String(item.sizeConfig.mode),
          sizes: item.sizeConfig.sizes.map(s => String(s)),
          sizeQty
        };
      }
      return base;
    });

    const totalQuantity = Number(items.reduce((sum, item) => sum + item.quantity, 0)) || 0;

    // 构建实际完成颜色/码数数据（初始值=额定数量）
    const actualColorData = {};
    items.forEach(item => {
      const color = item.color || '—';
      const entry = { total: Number(item.quantity) || 0 };
      if (item.sizeConfig && item.sizeConfig.sizes && item.sizeConfig.sizes.length) {
        item.sizeConfig.sizes.forEach(s => {
          entry[s] = Number(item.sizeConfig.sizeQty?.[s]) || 0;
        });
      }
      actualColorData[color] = entry;
    });

    // 构造提交数据（所有字段确保类型正确）
    const common = {
      companyId: String(f.companyId || ''),
      styleNumber: String(f.styleNumber || '').trim(),
      items: items,
      totalQuantity: totalQuantity,
      actualCompletedQuantity: totalQuantity,
      actualColorData: actualColorData,
      companyUnitPrice: Number(f.companyUnitPrice || 0) || 0,
      imageList: Array.isArray(this.data.imageList) ? this.data.imageList : []
    };

    try {
      wx.showLoading({ title: '保存中', mask: true });

      if (isEdit) {
        await dbUtils.updateWithVersion('production_orders', orderId, this.loadedVersion || 0, common);
        wx.hideLoading();
        wx.showToast({ title: '修改成功' });
        setTimeout(() => {
          wx.redirectTo({ url: `/pages/order-detail/order-detail?id=${orderId}` });
        }, 500);
      } else {
        // 新建模式：add
        const template = this.data.allTemplates.find(x => x._id === f.templateId);
        if (!template) {
          wx.hideLoading();
          return toast('模板不存在，请重新选择');
        }
        const now = new Date();
        const addData = {
          ...common,
          templateId: String(f.templateId),
          templateSnapshot: JSON.parse(JSON.stringify(template.processes || [])),
          status: '进行中',
          createDate: now,
          month: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`,
          _version: 0
        };
        const addRes = await db.collection('production_orders').add({ data: addData });

        wx.hideLoading();

        wx.showToast({ title: '保存成功' });
        setTimeout(() => {
          wx.redirectTo({ url: `/pages/order-detail/order-detail?id=${addRes._id}` });
        }, 500);
      }
    } catch (e) {
      try { wx.hideLoading(); } catch (hideErr) {}

      this.showSaveError('生产单保存失败', e);
    }
  },
  showSaveError(title, error) { console.error(title, error); wx.showModal({ title, content: String(error?.errMsg || error?.message || '未知错误，请检查云数据库集合和权限设置。').slice(0, 300), showCancel: false }); }
});

function createItem() {
  return { rid: uid(), garment: '上衣', garmentIndex: 0, customGarment: '', color: '', quantity: '', sizeConfig: null, sizeWarning: '', sizeMatched: false, sizeHint: '', sizeSum: 0 };
}
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
function normalizeItems(items, legacyTotal) {
  const source = Array.isArray(items) && items.length ? items : [{ garment: '上衣', color: '', quantity: legacyTotal || 0 }];
  return source.map(item => {
    const garment = item.garment || '上衣';
    const knownIndex = GARMENTS.indexOf(garment);
    let sizeConfig = null;
    if (item.sizeConfig && item.sizeConfig.mode && Array.isArray(item.sizeConfig.sizes) && item.sizeConfig.sizes.length) {
      sizeConfig = {
        mode: item.sizeConfig.mode,
        sizes: [...item.sizeConfig.sizes],
        sizeQty: item.sizeConfig.sizeQty ? { ...item.sizeConfig.sizeQty } : {}
      };
    }
    return {
      rid: uid(),
      garment: knownIndex >= 0 ? garment : '其他',
      garmentIndex: knownIndex >= 0 ? knownIndex : 4,
      customGarment: knownIndex >= 0 ? '' : garment,
      color: item.color || '',
      quantity: item.quantity !== undefined && item.quantity !== null ? String(item.quantity) : '',
      sizeConfig,
      sizeWarning: '',
      sizeMatched: false,
      sizeHint: '',
      sizeSum: 0
    };
  });
}
function toast(title) { wx.showToast({ title, icon: 'none' }); }
