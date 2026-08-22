const app = getApp();
const dbUtils = require('../../数据库工具类');
const { accMul, accAdd, formatMoney } = require('../../utils/calc');
const GARMENTS = ['上衣', '裤子', '裙子', '外套', '其他'];

Page({
  data: {
    orderId: '', processName: '', records: [], workers: [], unitPrice: '', garmentOptions: GARMENTS,
    orderTotalQuantity: 0,  // 订单总件数（用于全局校验）
    // 弹窗状态（新增/编辑共用）
    showModal: false,
    modalClosing: false,
    isEditMode: false,
    editingRecordId: '',
    modalTitle: '新增工票',
    // 弹窗表单数据
    form: {
      workerId: '', workerName: '',
      unitPrice: '',
      completedQuantity: '',
      garment: '上衣', garmentIndex: 0, customGarment: '',
      color: ''
    },
    // 颜色与尺码配置
    colorList: [],
    colorSizeMap: {},
    currentColorConfig: null,
    sizeList: [],
    sizePresets: {},
    sizeQuantities: {},
    colorIndex: -1,
    // 已被其他工人占用的「颜色+尺码」组合 -> 所属工人姓名（key 格式 color|size）
    occupiedMap: {},
    // 键盘高度（用于弹窗输入框防遮挡）
    keyboardHeight: 0,
    // 弹窗滚动复位：弹出尺码选择区时滚回顶部，避免被顶上去
    modalScrollInto: '',
    // 保存防抖：避免快速连点重复创建同一条工票
    isSubmitting: false,
    // 工人选择面板
    showWorkerPicker: false
  },

  onLoad(options) {
    this.setData({ orderId: options.orderId, processName: decodeURIComponent(options.processName) });
    this.loadOrderConfig();
    this.load();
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
    // 退出时自动检验分配情况（仅提醒，不拦截）
    this.checkAssignments();
  },
  onShow() { if (this.data.orderId) this.load(); },
  onPullDownRefresh() {
    this.load().finally(() => wx.stopPullDownRefresh());
  },

  async load() {
    try {
      const db = app.globalData.db || wx.cloud.database();
      const [records, workers] = await Promise.all([
        dbUtils.getAll(db.collection('work_details').where({ orderId: this.data.orderId, processName: this.data.processName, isRevoked: false })),
        dbUtils.getAll(db.collection('workers'))
      ]);
      const workerMap = Object.fromEntries(workers.data.map(x => [x._id, x.name]));
      // 记录每条工票的版本号，用于编辑时乐观锁
      this.recordVersions = {};
      records.data.forEach(r => { this.recordVersions[r._id] = Number(r._version || 0); });
      const mapped = records.data.map(x => ({
        ...x,
        workerName: workerMap[x.workerId] || '未知工人',
        garmentText: x.garment || '未填写类型',
        colorText: x.color || '未填写颜色',
        formattedUnitPrice: formatMoney(x.unitPrice),
        formattedSubtotal: formatMoney(x.subtotal)
      }));
      // 重建已占用集合：编辑中的记录本身不占用（允许它继续持有或放弃自己的尺码）
      const occupiedMap = this.buildOccupiedMap(mapped, this.data.editingRecordId);
      const patch = { records: mapped, workers: workers.data, occupiedMap };
      // 若弹窗正开着且有当前颜色配置，同步刷新尺码标签状态（占用后立即置灰）
      if (this.data.showModal && this.data.currentColorConfig && this.data.currentColorConfig.sizes) {
        patch.sizeTags = this.buildSizeTags(this.data.currentColorConfig.sizes, this.data.currentColorConfig.mode, this.data.sizeList, occupiedMap, this.data.form.color);
      }
      this.setData(patch);
    } catch (e) { this.showError('工序数据加载失败', e); }
  },

  // 加载生产单的颜色列表、各颜色尺码配置、订单总件数
  async loadOrderConfig() {
    try {
      const db = app.globalData.db || wx.cloud.database();
      const order = (await db.collection('production_orders').doc(this.data.orderId).get()).data;
      const items = Array.isArray(order.items) ? order.items : [];
      const colorList = [];
      const colorSizeMap = {};
      items.forEach(item => {
        const color = (item.color || '').trim();
        if (!color) return;
        if (!colorList.includes(color)) colorList.push(color);
        if (item.sizeConfig && item.sizeConfig.mode && Array.isArray(item.sizeConfig.sizes) && item.sizeConfig.sizes.length) {
          colorSizeMap[color] = {
            mode: item.sizeConfig.mode,
            sizes: [...item.sizeConfig.sizes],
            sizeQty: item.sizeConfig.sizeQty || {},
            totalQuantity: Number(item.quantity) || 0
          };
        } else {
          // 无码数：只存储该颜色的总数量
          colorSizeMap[color] = {
            mode: 'none',
            sizes: [],
            sizeQty: {},
            totalQuantity: Number(item.quantity) || 0
          };
        }
      });

      this.setData({
        colorList,
        colorSizeMap,
        orderTotalQuantity: Number(order.totalQuantity) || items.reduce((s, i) => s + (Number(i.quantity) || 0), 0)
      });
    } catch (e) { console.warn('加载生产单配置失败', e); }
  },

  inputPrice(e) { this.setData({ unitPrice: e.detail.value }); },

  // 收集所有已分配给其他工人的「颜色+尺码」组合 -> 工人姓名；excludeId 为正在编辑的记录（其自身尺码不算占用）
  buildOccupiedMap(records, excludeId) {
    const map = {};
    records.forEach(r => {
      if (excludeId && r._id === excludeId) return;
      const color = (r.color || '').trim();
      if (!color || !r.sizeDetails || typeof r.sizeDetails !== 'object') return;
      Object.keys(r.sizeDetails).forEach(s => {
        if (Number(r.sizeDetails[s]) > 0) map[`${color}|${s}`] = r.workerName || '该工人';
      });
    });
    return map;
  },

  // 根据当前选中状态与占用集合，生成尺码标签渲染数据
  buildSizeTags(sizes, mode, sizeList, occupiedMap, color) {
    const selectedNames = sizeList.filter(s => s.selected).map(s => s.name);
    return sizes.map(sz => {
      const occ = occupiedMap[`${color}|${sz}`];
      const sel = selectedNames.includes(sz);
      return {
        name: sz,
        mode,
        selected: sel,
        occupied: !!occ,
        occName: occ || '',
        state: occ && !sel ? 'disabled' : (occ && sel ? 'conflict' : (sel ? 'selected' : 'free'))
      };
    });
  },

  // 从当前 sizeList 重建 sizeTags（toggleSize/编辑后调用）
  _refreshSizeTags() {
    const cfg = this.data.currentColorConfig;
    if (!cfg || !cfg.sizes) return;
    const sizeTags = this.buildSizeTags(cfg.sizes, cfg.mode || 'alpha', this.data.sizeList, this.data.occupiedMap, this.data.form.color);
    this.setData({ sizeTags });
  },

  openWorkerManager() {
    wx.showModal({ title: '新建工人', editable: true, placeholderText: '请输入工人姓名', confirmText: '创建', success: async r => {
      const name = (r.content || '').trim();
      if (!r.confirm || !name) return;
      try { await dbUtils.addDocument('workers', { name, jobNumber: '', hireDate: new Date() }); wx.showToast({ title: '工人已创建' }); this.load(); }
      catch (e) { this.showError('创建工人失败', e); }
    }});
  },

  // ========== 打开新增工票弹窗 ==========
  openAddModal() {
    if (!this.data.workers.length) {
      wx.showModal({ title: '还没有工人', content: '请先创建工人档案，再返回本工序添加。', confirmText: '去创建', success: r => r.confirm && this.openWorkerManager() });
      return;
    }
    this.setData({
      showModal: true,
      modalClosing: false,
      isEditMode: false,
      editingRecordId: '',
      modalTitle: `新增 ${this.data.processName} 工票`,
      form: {
        workerId: '', workerName: '',
        unitPrice: this.data.unitPrice || '',
        completedQuantity: '',
        garment: '上衣', garmentIndex: 0, customGarment: '',
        color: ''
      },
      colorIndex: -1,
      currentColorConfig: null,
      sizeList: [],
      sizePresets: {},
      sizeQuantities: {},
      modalScrollInto: 'form-content',
      // 新增模式：所有已分配记录都算占用
      occupiedMap: this.buildOccupiedMap(this.data.records, '')
    });
  },

  // ========== 打开编辑工票弹窗 ==========
  openEditModal(e) {
    const id = e.currentTarget.dataset.id;
    const record = this.data.records.find(x => x._id === id);
    if (!record) return;

    const cfg = this.data.colorSizeMap[record.color] || {};
    const cfgSizes = cfg.sizes || [];
    const cfgPresets = cfg.sizeQty || {};

    // 从订单配置构建 sizeList
    const sizeList = cfgSizes.map(s => ({
      name: s,
      selected: (record.sizeDetails && Number(record.sizeDetails[s]) > 0) || false
    }));

    // 从订单配置 + 工票记录构建 sizeQuantities 和 sizePresets
    const sizeQuantities = {};
    const sizePresets = {};
    cfgSizes.forEach(s => {
      sizePresets[s] = Number(cfgPresets[s]) || 0;
      // 打开编辑弹窗时，数量直接使用订单配置的最新预设值（而非工人记录中的旧值）
      // 勾选状态由 record.sizeDetails 决定，数量总是订单配置的最新值
      sizeQuantities[s] = sizePresets[s];
    });

    // 如果工票记录有额外尺码不在配置中，也加进来
    if (record.sizeDetails && typeof record.sizeDetails === 'object') {
      Object.keys(record.sizeDetails).forEach(s => {
        if (!sizeList.find(x => x.name === s)) {
          sizeList.push({ name: s, selected: Number(record.sizeDetails[s]) > 0 });
          sizeQuantities[s] = Number(record.sizeDetails[s]) || 0;
          sizePresets[s] = Number(cfgPresets[s]) || 0;
        }
      });
    }

    // 构建占用映射和尺码标签
    const occupiedMap = this.buildOccupiedMap(this.data.records, id);
    const sizeTags = this.buildSizeTags(
      cfgSizes.length ? cfgSizes : sizeList.map(x => x.name),
      cfg.mode || 'alpha',
      sizeList,
      occupiedMap,
      record.color || ''
    );

    // 计算总数
    let total = 0;
    if (cfgSizes.length > 0) {
      // 有码数：从选中尺码计算
      sizeList.forEach(item => {
        if (item.selected) total += Number(sizeQuantities[item.name]) || 0;
      });
    } else {
      // 无码数：直接用工票记录的完成件数
      total = Number(record.completedQuantity) || 0;
    }

    this.setData({
      showModal: true,
      modalClosing: false,
      isEditMode: true,
      editingRecordId: id,
      modalTitle: `编辑 ${this.data.processName} 工票`,
      form: {
        workerId: record.workerId,
        workerName: record.workerName,
        unitPrice: String(record.unitPrice),
        completedQuantity: total,
        garment: record.garment || '上衣',
        garmentIndex: GARMENTS.indexOf(record.garment) >= 0 ? GARMENTS.indexOf(record.garment) : 0,
        customGarment: record.customGarment || '',
        color: record.color || ''
      },
      colorIndex: this.data.colorList.indexOf(record.color),
      currentColorConfig: cfg.sizes ? cfg : null,
      sizeList,
      sizeQuantities,
      sizePresets,
      sizeTags,
      occupiedMap,
      modalScrollInto: 'form-content'
    });
  },

  // 关闭弹窗：先播放反向动画（下滑+缩小），再移除节点
  closeModal() {
    if (this.data.modalClosing) return;
    this.setData({ modalClosing: true, showWorkerPicker: false });
    setTimeout(() => {
      this.setData({ showModal: false, modalClosing: false, isEditMode: false, editingRecordId: '', modalScrollInto: '' });
    }, 220);
  },
  // 阻止事件冒泡（点击弹窗内部时不触发遮罩的关闭）
  stopPropagation() {},

  // 选择工人：打开自定义工人选择面板（wx.showActionSheet 最多 6 项，工人多时会被静默截断，故自绘面板）
  chooseWorker() {
    if (!this.data.workers.length) {
      toast('暂无工人，请先新建工人');
      return;
    }
    this.setData({ showWorkerPicker: true });
  },
  closeWorkerPicker() {
    this.setData({ showWorkerPicker: false });
  },
  pickWorker(e) {
    const { id, name } = e.currentTarget.dataset;
    this.setData({ 'form.workerId': id, 'form.workerName': name, showWorkerPicker: false });
  },

  // 表单输入
  inputForm(e) {
    const key = e.currentTarget.dataset.key;
    let value = e.detail.value;
    if (key === 'color') { value = value.trim(); }
    this.setData({ [`form.${key}`]: value });
  },

  // 选择产品类型（新增和编辑都可改）
  pickGarment(e) {
    const garmentIndex = Number(e.detail.value);
    this.setData({
      'form.garment': GARMENTS[garmentIndex],
      'form.garmentIndex': garmentIndex,
      'form.customGarment': garmentIndex === 4 ? this.data.form.customGarment : ''
    });
  },

  // 选择颜色（picker，新增和编辑都可改）
  pickColor(e) {
    const idx = Number(e.detail.value);
    const color = this.data.colorList[idx];
    if (!color) return;
    const config = this.data.colorSizeMap[color] || null;
    // 初始化尺码：所有未被占用的尺码都勾选，加载订单预设数量
    const sizeList = [];
    const sizeQuantities = {};
    const sizePresets = {};
    if (config && config.sizes) {
      config.sizes.forEach(s => {
        const preset = Number(config.sizeQty?.[s]) || 0;
        sizePresets[s] = preset;
        const occupied = !!this.data.occupiedMap[`${color}|${s}`];
        sizeList.push({ name: s, selected: !occupied });
        sizeQuantities[s] = occupied ? 0 : preset;
      });
    }
    const sizeTags = this.buildSizeTags(config && config.sizes ? config.sizes : [], config ? config.mode : 'alpha', sizeList, this.data.occupiedMap, color);
    // 如果完成件数还没填，自动计算合计值填入
    let total = 0;
    if (config && config.sizes && config.sizes.length > 0) {
      // 有码数：合计选中尺码的数量
      sizeList.forEach(item => { if (item.selected) total += Number(sizeQuantities[item.name]) || 0; });
    } else if (config) {
      // 无码数：直接取该颜色的总数量
      total = Number(config.totalQuantity) || 0;
    }
    const patch = {
      colorIndex: idx,
      'form.color': color,
      currentColorConfig: config,
      sizeList,
      sizeQuantities,
      sizePresets,
      sizeTags
    };
    if (!this.data.form.completedQuantity) {
      patch['form.completedQuantity'] = total > 0 ? total : '';
    }
    this.setData(patch, () => {
      // 弹出尺码选择区后，延迟等 DOM 更新再滚动回顶部，避免被顶上去看不到上部字段
      setTimeout(() => {
        wx.pageScrollTo({ scrollTop: 0, duration: 200 });
        this.scrollModalToTop();
      }, 100);
    });
  },

  // 将弹窗内容滚动回顶部（先清空再赋值，保证 scroll-into-view 能重复触发）
  scrollModalToTop() {
    this.setData({ modalScrollInto: '' }, () => {
      setTimeout(() => {
        this.setData({ modalScrollInto: 'form-content' });
      }, 30);
    });
  },

  // ========== 切换尺码勾选 ==========
  toggleSize(e) {
    const size = e.currentTarget.dataset.size;
    const key = `${this.data.form.color}|${size}`;
    const occName = this.data.occupiedMap[key];
    const sizeList = this.data.sizeList || [];
    const index = sizeList.findIndex(item => item.name === size);
    if (index === -1) return;

    if (sizeList[index].selected) {
      // 取消勾选：数量清零
      sizeList[index].selected = false;
      this.setData({ [`sizeQuantities.${size}`]: 0 });
    } else {
      // 未选中且已被他人占用 -> 阻止选中
      if (occName) {
        return toast(`「${this.data.form.color} ${size}码」已被 ${occName} 分配，无法重复选择`);
      }
      // 勾选：数量填入订单配置的预设值（不可手动修改）
      sizeList[index].selected = true;
      this.setData({ [`sizeQuantities.${size}`]: this.data.sizePresets[size] || 0 });
    }

    this.setData({ sizeList });
    this._refreshSizeTags();
    this.calculateTotal();
  },

  // ========== 重新计算总数（纯求和，绝不均分） ==========
  calculateTotal() {
    const sizeQuantities = this.data.sizeQuantities || {};
    const sizeList = this.data.sizeList || [];
    let total = 0;
    sizeList.forEach(item => {
      if (item.selected) {
        total += Number(sizeQuantities[item.name]) || 0;
      }
    });
    this.setData({ 'form.completedQuantity': total });
  },

  // ========== 保存工票（新增/编辑共用，含数量校验；防抖：isSubmitting 防连点） ==========
  async saveModal() {
    if (this.data.isSubmitting) return;
    const f = this.data.form;
    const unitPrice = Number(f.unitPrice);
    const completedQuantity = Number(f.completedQuantity);
    const garment = f.garment === '其他' ? (f.customGarment || '').trim() : f.garment;
    // 精确金额：避免 81 件 × ¥2.3 = 186.29999999999998 之类的浮点误差
    const subtotal = accMul(completedQuantity, unitPrice);

    if (!f.workerId) return toast('请选择工人');
    if (!Number.isFinite(unitPrice) || unitPrice <= 0) return toast('请填写正确的单价');
    if (!Number.isFinite(completedQuantity) || completedQuantity <= 0) return toast('请填写正确的完成件数');
    if (!garment) return toast('请填写自定义产品类型');
    if (!f.color || !String(f.color).trim()) return toast('请选择颜色');

    // ====== 重复分配防护：同一工人 + 同一款号 + 同一颜色 不可重复录入 ======
    if (!this.data.isEditMode) {
      const dup = this.data.records.find(r =>
        r.workerId === f.workerId &&
        (r.garment || '') === garment &&
        (r.color || '').trim() === f.color.trim()
      );
      if (dup) {
        return wx.showModal({
          title: '不可重复添加',
          content: `「${dup.workerName || '该工人'}」在此工序中已有「${garment} / ${f.color.trim()}」的记录，无法重复添加。`,
          showCancel: false
        });
      }
    }

    // ====== 单条记录校验：尺码之和 = 完成件数 ======
    const { currentColorConfig, sizeList, sizeQuantities } = this.data;
    const selectedNames = sizeList.filter(s => s.selected).map(s => s.name);
    let sizeDetails = null;
    if (currentColorConfig && currentColorConfig.sizes && currentColorConfig.sizes.length > 0) {
      sizeDetails = {};
      let sum = 0;
      currentColorConfig.sizes.forEach(s => {
        if (selectedNames.includes(s)) {
          const n = Number(sizeQuantities[s]) || 0;
          if (n > 0) sizeDetails[s] = n;
          sum += n;
        }
      });
      if (sum <= 0) return toast('请至少选择一个尺码并填写数量');
      // 校验尺码之和 = 完成件数
      if (sum !== completedQuantity) {
        wx.showModal({
          title: '数量不一致',
          content: `尺码数量汇总（${sum}）与填写的完成件数（${completedQuantity}）不一致，请核对！`,
          showCancel: false
        });
        return;
      }
    }

    try {
      this.setData({ isSubmitting: true });
      wx.showLoading({ title: '保存中' });

      if (this.data.isEditMode) {
        // 编辑模式：冲正旧记录（乐观锁），生成新记录
        const old = this.data.records.find(x => x._id === this.data.editingRecordId);
        if (!old) throw new Error('未找到原工票');
        const oldVersion = this.recordVersions[old._id] || 0;
        const log = await dbUtils.addDocument('revoke_logs', {
          originalDetailId: old._id,
          modifyType: '修改工票',
          oldValue: JSON.stringify({ workerId: old.workerId, garment: old.garment, color: old.color, completedQuantity: old.completedQuantity, unitPrice: old.unitPrice, sizeDetails: old.sizeDetails }),
          newValue: JSON.stringify({ workerId: f.workerId, garment, color: f.color.trim(), completedQuantity, unitPrice, sizeDetails }),
          operator: '管理员',
          operateTime: new Date()
        });
        // 冲正旧记录：使用乐观锁，避免并发冲突
        try {
          await dbUtils.updateWithVersion('work_details', old._id, oldVersion, { isRevoked: true, revokeRecordId: log._id });
        } catch (conflictErr) {
          if (dbUtils.isConflict(conflictErr)) {
            wx.showModal({
              title: '数据已被他人修改',
              content: '这条工票刚刚被另一位管理员修改过，为避免覆盖，请刷新后重试。',
              showCancel: false,
              success: () => this.load()
            });
            return;
          }
          throw conflictErr;
        }
        // 编辑模式新增替代记录：也走云函数做查重
        const editAddResult = await wx.cloud.callFunction({
          name: 'workDetailService',
          data: {
            action: 'add',
            data: {
              orderId: old.orderId, processName: old.processName, workerId: f.workerId,
              completedQuantity, unitPrice, subtotal,
              garment, color: f.color.trim(),
              sizeDetails, workerName: f.workerName || ''
            }
          }
        });
        const editRes = editAddResult.result || {};
        if (editRes.success === false) {
          wx.showModal({ title: '修改失败', content: editRes.message || '写入失败', showCancel: false });
          return;
        }
        wx.showToast({ title: '修改成功' });
      } else {
        // 新增模式：通过云函数写入（后端做幂等查重，防重复提交）
        const addResult = await wx.cloud.callFunction({
          name: 'workDetailService',
          data: {
            action: 'add',
            data: {
              orderId: this.data.orderId, processName: this.data.processName,
              workerId: f.workerId, completedQuantity, unitPrice,
              subtotal, garment, color: f.color.trim(),
              sizeDetails, workerName: f.workerName || ''
            }
          }
        });
        const res = addResult.result || {};
        if (res.success === false) {
          wx.showModal({ title: '保存失败', content: res.message || '写入失败', showCancel: false });
          return;
        }
        this.setData({ unitPrice: f.unitPrice });
        wx.showToast({ title: '工票已保存' });
      }

      this.closeModal();
      this.load();
    } catch (e) {
      this.showError(this.data.isEditMode ? '修改工票失败' : '工票保存失败', e);
    } finally {
      wx.hideLoading();
      this.setData({ isSubmitting: false });
    }
  },

  // ========== 全局总量校验 ==========
  checkTotal() {
    const records = this.data.records;
    const totalInput = records.reduce((sum, r) => sum + (Number(r.completedQuantity) || 0), 0);
    const orderTotal = this.data.orderTotalQuantity;
    const diff = totalInput - orderTotal;

    if (diff === 0) {
      wx.showModal({
        title: '✅ 数量完美匹配',
        content: `已录入 ${totalInput} 件，订单总数 ${orderTotal} 件，完全一致！`,
        showCancel: false
      });
    } else if (diff < 0) {
      wx.showModal({
        title: '⚠️ 数量不足',
        content: `已录入 ${totalInput} 件，订单总数 ${orderTotal} 件，还差 ${-diff} 件未录入。`,
        showCancel: false
      });
    } else {
      wx.showModal({
        title: '❌ 数量超出',
        content: `已录入 ${totalInput} 件，订单总数 ${orderTotal} 件，超出 ${diff} 件，请检查是否有重录！`,
        showCancel: false
      });
    }
  },

  // 冲正删除
  async revokeRecord(e) {
    const old = this.data.records.find(x => x._id === e.currentTarget.dataset.id);
    const ok = await confirm('确认删除此工票？'); if (!ok) return;
    try {
      const oldVersion = this.recordVersions[old._id] || 0;
      const log = await dbUtils.addDocument('revoke_logs', { originalDetailId: old._id, modifyType: '删除工票', oldValue: old.completedQuantity, newValue: 0, operator: '管理员', operateTime: new Date() });
      // 冲正旧记录：使用乐观锁
      try {
        await dbUtils.updateWithVersion('work_details', old._id, oldVersion, { isRevoked: true, revokeRecordId: log._id });
      } catch (conflictErr) {
        if (dbUtils.isConflict(conflictErr)) {
          wx.showModal({
            title: '数据已被他人修改',
            content: '这条工票刚刚被另一位管理员修改过，为避免覆盖，请刷新后重试。',
            showCancel: false,
            success: () => this.load()
          });
          return;
        }
        throw conflictErr;
      }
      wx.showToast({ title: '已冲正' }); this.load();
    } catch (e) { this.showError('冲正失败', e); }
  },

  showError(title, error) {
    console.error(title, error);
    wx.showModal({ title, content: String(error?.errMsg || error?.message || '未知错误').slice(0, 300), showCancel: false });
  },

  // ========== 退出时自动检验（仅提醒不拦截） ==========
  checkAssignments() {
    const { records, orderTotalQuantity } = this.data;
    if (!records || records.length === 0) return;
    const warnings = [];

    // 1. 同一工人重复分配检查
    const workerCounts = {};
    records.forEach(r => {
      const key = `${r.workerName || '未知'}_${r.garment || ''}_${(r.color || '').trim()}`;
      workerCounts[key] = (workerCounts[key] || 0) + 1;
    });
    const dupes = Object.entries(workerCounts).filter(([, cnt]) => cnt > 1).map(([key]) => key.replace(/_([^_]+)$/, '（$1）'));
    if (dupes.length > 0) {
      warnings.push(`以下工人在同一款号/颜色下被分配了多次：${dupes.join('、')}，请注意核对`);
    }

    // 2. 分配总数 vs 工序总数
    const totalAssigned = records.reduce((sum, r) => sum + (Number(r.completedQuantity) || 0), 0);
    if (orderTotalQuantity > 0) {
      if (totalAssigned > orderTotalQuantity) {
        warnings.push(`分配总数（${totalAssigned}件）超过订单总数（${orderTotalQuantity}件），超出${totalAssigned - orderTotalQuantity}件`);
      } else if (totalAssigned < orderTotalQuantity) {
        warnings.push(`分配总数（${totalAssigned}件）不足订单总数（${orderTotalQuantity}件），还差${orderTotalQuantity - totalAssigned}件`);
      }
    }

    if (warnings.length > 0) {
      wx.showModal({
        title: '⚠️ 分配提醒',
        content: warnings.join('\n'),
        showCancel: false,
        confirmText: '知道了'
      });
    }
  }
});

function confirm(title) { return new Promise(resolve => wx.showModal({ title, content: '该操作会保留审计记录。', success: r => resolve(r.confirm) })); }
function toast(title) { wx.showToast({ title, icon: 'none' }); }
