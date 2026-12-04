const app = getApp();
const dbUtils = require('../../数据库工具类');
const { formatMoney } = require('../../utils/calc');
const GARMENTS = ['上衣', '裤子', '裙子', '外套', '其他'];

Page({
  data: {
    orderId: '', processName: '', records: [], workers: [], unitPrice: '', garmentOptions: GARMENTS,
    orderTotalQuantity: 0,  // 订单总件数（用于全局校验）
    processType: 'piece',   // 'piece' | 'time' 当前工序的计费方式
    // 计时记录（同一订单下所有计时记录，不限工序）
    timeRecords: [],
    // 弹窗状态（新增/编辑共用）
    showModal: false,
    modalClosing: false,
    isEditMode: false,
    editingRecordId: '',
    modalTitle: '新增工票',
    // 弹窗表单数据
    form: {
      workerId: '', workerName: '',
      // 计件模式
      unitPrice: '',
      completedQuantity: '',
      // 计时模式
      hourlyRate: '',
      hours: '',
      date: '',
      timeRemark: '',
      // 通用
      garment: '上衣', garmentIndex: 0, customGarment: '',
      color: ''
    },
    // 颜色与尺码配置
    colorList: [],
    colorSizeMap: {},
    currentColorConfig: null,
    // 完成件数输入框：有尺码=只读(自动算)；无尺码(不分码)=手填本工人实际数
    completedQtyReadonly: true,
    nosizeHint: '',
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
    this._skipNextShowLoad = true; // onLoad 已加载，跳过紧随其后的首次 onShow 重复加载
    // 监听键盘高度变化，弹窗输入框防遮挡
    // 注意：wx.onKeyboardHeightChange 无返回值，必须保存回调引用用 off 接口注销
    if (wx.onKeyboardHeightChange) {
      this._kbCallback = res => {
        this.setData({ keyboardHeight: res.height || 0 });
      };
      wx.onKeyboardHeightChange(this._kbCallback);
    }
  },
  onUnload() {
    // 取消键盘监听
    if (this._kbCallback && wx.offKeyboardHeightChange) {
      wx.offKeyboardHeightChange(this._kbCallback);
      this._kbCallback = null;
    }
    // 退出时自动检验分配情况（仅提醒，不拦截）
    this.checkAssignments();
  },
  onShow() {
    if (!this.data.orderId) return;
    if (this._skipNextShowLoad) { this._skipNextShowLoad = false; return; }
    this.load();
  },
  onPullDownRefresh() {
    this.load().finally(() => wx.stopPullDownRefresh());
  },

  async load() {
    try {
      const db = app.globalData.db || wx.cloud.database();
      const [records, { workers }, timeRecordsRes] = await Promise.all([
        dbUtils.getAll(() => db.collection('work_details').where({ orderId: this.data.orderId, processName: this.data.processName, isRevoked: false })),
        dbUtils.getMasterData(),
        // 加载该生产单下的所有计时记录
        dbUtils.safeGet(() => dbUtils.getAll(() => db.collection('time_records').where({ orderId: this.data.orderId })))
      ]);
      const workerMap = Object.fromEntries(workers.map(x => [x._id, x.name]));
      // 记录每条工票的版本号，用于编辑时乐观锁
      this.recordVersions = {};
      records.data.forEach(r => { this.recordVersions[r._id] = Number(r._version || 0); });
      const mapped = records.data.map(x => ({
        ...x,
        workerName: workerMap[x.workerId] || '未知工人',
        garmentText: x.garment || '未填写类型',
        colorText: x.color || '未填写颜色',
        // sizeDetails 是对象，对象遍历无法配 wx:key，转为数组渲染
        sizeDetailList: Object.entries(x.sizeDetails || {}).map(([name, qty]) => ({ name, qty })),
        formattedUnitPrice: formatMoney(x.unitPrice),
        formattedSubtotal: formatMoney(x.subtotal)
      }));
      // 重建已占用集合：编辑中的记录本身不占用（允许它继续持有或放弃自己的尺码）
      const occupiedMap = this.buildOccupiedMap(mapped, this.data.editingRecordId);
      // 处理计时记录
      const timeData = (timeRecordsRes && timeRecordsRes.data) || [];
      const timeMapped = timeData.map(x => ({
        ...x,
        workerName: workerMap[x.workerId] || '未知工人',
        amount: Number(x.amount || 0),
        formattedAmount: formatMoney(Number(x.amount || 0)),
        formattedHourlyRate: formatMoney(Number(x.hourlyRate || 0))
      }));
      const patch = { records: mapped, workers, occupiedMap, timeRecords: timeMapped };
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
        orderStatus: order.status || '',
        configError: false,
        orderTotalQuantity: Number(order.totalQuantity) || items.reduce((s, i) => s + (Number(i.quantity) || 0), 0)
      });
      // 读取当前工序的类型（计件/计时）
      this.determineProcessType(order);
    } catch (e) {
      // 配置加载失败时置标记：数量校验/退出提醒依赖订单配置，此时不可给出误导性的"匹配/不匹配"结论
      this.setData({ configError: true });
      console.warn('加载生产单配置失败', e);
    }
  },

  inputPrice(e) { this.setData({ unitPrice: e.detail.value }); },

  // 从订单模板快照中读取当前工序的计费类型
  determineProcessType(order) {
    const snapshot = order.templateSnapshot || [];
    const proc = snapshot.find(p => {
      const name = typeof p === 'string' ? p : p.name;
      return name === this.data.processName;
    });
    const type = (proc && typeof proc === 'object' && proc.type === 'time') ? 'time' : 'piece';
    this.setData({ processType: type });
  },

  // 手动切换计件/计时模式（管理员可覆盖模板默认）
  switchProcessType() {
    const newType = this.data.processType === 'piece' ? 'time' : 'piece';
    this.setData({ processType: newType }, () => {
      // 切换后关闭弹窗，重置表单，避免残留数据
      if (this.data.showModal) this.closeModal();
    });
  },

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

  // 弹窗当前产品类型（"其他"时取自定义名）
  _modalGarment() {
    const f = this.data.form;
    return f.garment === '其他' ? ((f.customGarment || '').trim() || '其他') : (f.garment || '其他');
  },

  // 统计某无尺码颜色已分配给（除 excludeId 外）工人的数量；只统计不分码(sizeDetails为空)的工票
  _nosizeAssigned(garment, color, excludeId) {
    let assigned = 0;
    this.data.records.forEach(r => {
      if (excludeId && r._id === excludeId) return;
      if (r.sizeDetails) return;
      if ((r.garment || '') !== garment) return;
      if (String(r.color || '').trim() !== String(color || '').trim()) return;
      assigned += Number(r.completedQuantity) || 0;
    });
    return assigned;
  },

  // 生成无尺码颜色的提示文案（总数/其他工人已分配/本工人最多可填）
  _buildNosizeHint(config, garment, color, excludeId) {
    if (!config || !config.totalQuantity) return '';
    const assigned = this._nosizeAssigned(garment, color, excludeId);
    const remain = Math.max(config.totalQuantity - assigned, 0);
    return `该颜色共 ${config.totalQuantity} 件，其他工人已分配 ${assigned} 件，本工人最多可填 ${remain} 件`;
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

  // 从当前 sizeList 重建 sizeTags（toggleSize/编辑后调用）；渲染完整 sizeList 以覆盖历史额外尺码
  _refreshSizeTags() {
    const cfg = this.data.currentColorConfig;
    if (!cfg || !cfg.sizes || !this.data.sizeList) return;
    const sizeTags = this.buildSizeTags(this.data.sizeList.map(x => x.name), cfg.mode || 'alpha', this.data.sizeList, this.data.occupiedMap, this.data.form.color);
    this.setData({ sizeTags });
  },

  openWorkerManager() {
    wx.showModal({ title: '新建工人', editable: true, placeholderText: '请输入工人姓名', confirmText: '创建', success: async r => {
      const name = (r.content || '').trim();
      if (!r.confirm || !name) return;
      // 清基础资料 60s 内存缓存，否则刚创建的工人在选择面板里最多 1 分钟内选不到
      try { await dbUtils.addDocument('workers', { name, jobNumber: '', hireDate: new Date() }); wx.showToast({ title: '工人已创建' }); dbUtils.clearMemCache('tab_master'); this.load(); }
      catch (e) { this.showError('创建工人失败', e); }
    }});
  },

  // ========== 打开新增工票弹窗 ==========
  openAddModal() {
    if (!this.data.workers.length) {
      wx.showModal({ title: '还没有工人', content: '请先创建工人档案，再返回本工序添加。', confirmText: '去创建', success: r => r.confirm && this.openWorkerManager() });
      return;
    }
    // 软提醒：订单已标记完成仍允许录入，但先警示（业务确认：警示不拦截）
    if (this.data.orderStatus === '已完成') {
      return wx.showModal({
        title: '⚠️ 该订单已标记完成',
        content: '此生产单状态为"已完成"。如需继续录入工票，请确认操作无误。',
        confirmText: '继续录入',
        cancelText: '取消',
        success: r => r.confirm && this._openAddModalInner()
      });
    }
    this._openAddModalInner();
  },
  _openAddModalInner() {
    const isTime = this.data.processType === 'time';
    const today = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-${String(new Date().getDate()).padStart(2, '0')}`;
    this.setData({
      showModal: true,
      modalClosing: false,
      isEditMode: false,
      editingRecordId: '',
      modalTitle: `新增 ${this.data.processName} 工票`,
      form: {
        workerId: '', workerName: '',
        // 计件模式
        unitPrice: this.data.unitPrice || '',
        completedQuantity: '',
        // 计时模式
        hourlyRate: '',
        hours: '',
        date: today,
        timeRemark: '',
        totalCost: '0.00',
        // 通用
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
      occupiedMap: this.buildOccupiedMap(this.data.records, ''),
      completedQtyReadonly: true,
      nosizeHint: ''
    });
  },

  // ========== 打开编辑工票弹窗 ==========
  openEditModal(e) {
    const id = e.currentTarget.dataset.id;
    const record = this.data.records.find(x => x._id === id);
    if (!record) return;
    // 软提醒：订单已标记完成仍允许修改，但先警示（业务确认：警示不拦截）
    if (this.data.orderStatus === '已完成') {
      return wx.showModal({
        title: '⚠️ 该订单已标记完成',
        content: '此生产单状态为"已完成"。如需修改工票，请确认操作无误。',
        confirmText: '继续修改',
        cancelText: '取消',
        success: r => r.confirm && this._openEditModalInner(id, record)
      });
    }
    this._openEditModalInner(id, record);
  },
  _openEditModalInner(id, record) {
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
      // 数量优先取工人记录中的实际值，记录缺失该尺码时才用订单预设兜底：
      // 若直接用预设，订单改过尺码配置而工票未同步时，"打开即保存"会把工人已报数量静默覆盖
      const recorded = Number(record.sizeDetails ? record.sizeDetails[s] : NaN);
      sizeQuantities[s] = Number.isFinite(recorded) && recorded > 0 ? recorded : sizePresets[s];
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

    // 构建占用映射和尺码标签（渲染完整 sizeList，含订单配置之外的历史尺码，否则无法取消勾选）
    const occupiedMap = this.buildOccupiedMap(this.data.records, id);
    const sizeTags = this.buildSizeTags(
      sizeList.map(x => x.name),
      cfg.mode || 'alpha',
      sizeList,
      occupiedMap,
      record.color || ''
    );

    // 计算总数
    let total = 0;
    let qtyReadonly = true;
    let nosizeHint = '';
    if (cfgSizes.length > 0) {
      // 有码数：从选中尺码计算
      sizeList.forEach(item => {
        if (item.selected) total += Number(sizeQuantities[item.name]) || 0;
      });
    } else {
      // 无码数：显示工票原完成件数，输入框放开手填（可改本工人数量）
      total = Number(record.completedQuantity) || 0;
      qtyReadonly = false;
      if (cfg.totalQuantity) nosizeHint = this._buildNosizeHint(cfg, record.garment, record.color, id);
    }

    // 自定义类型（不在预设 GARMENTS 中）回退为"其他"+回填自定义输入框，
    // 否则 picker 显示自定义名但选中项错位指向"上衣"
    const gi = GARMENTS.indexOf(record.garment);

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
        garment: gi >= 0 ? record.garment : '其他',
        garmentIndex: gi >= 0 ? gi : 4,
        customGarment: gi >= 0 ? '' : (record.garment || ''),
        color: record.color || ''
      },
      colorIndex: this.data.colorList.indexOf(record.color),
      currentColorConfig: cfg.sizes ? cfg : null,
      sizeList,
      sizeQuantities,
      sizePresets,
      sizeTags,
      occupiedMap,
      completedQtyReadonly: qtyReadonly,
      nosizeHint,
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
    this.setData({ showWorkerPicker: true, modalClosing: false });
  },
  closeWorkerPicker() {
    if (this.data.modalClosing) return;
    this.setData({ modalClosing: true });
    setTimeout(() => {
      this.setData({ showWorkerPicker: false, modalClosing: false });
    }, 220);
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
    this.setData({ [`form.${key}`]: value }, () => {
      if (key === 'hourlyRate' || key === 'hours') this.calculateTimeCost();
    });
  },
  // 计算工时费（计时模式）
  calculateTimeCost() {
    const hours = Number(this.data.form.hours || 0);
    const rate = Number(this.data.form.hourlyRate || 0);
    const total = (hours * rate).toFixed(2);
    this.setData({ 'form.totalCost': total });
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
    // 完成件数：有尺码=自动合计(只读)；无尺码(不分码)=留空由用户填本工人实际数
    let total = 0;
    let qtyReadonly = true;
    let nosizeHint = '';
    if (config && config.sizes && config.sizes.length > 0) {
      // 有码数：合计选中尺码的数量
      sizeList.forEach(item => { if (item.selected) total += Number(sizeQuantities[item.name]) || 0; });
    } else {
      // 无码数(不分码)：不自动报满整色，完成件数改为手填，避免多人分工时数量翻倍
      qtyReadonly = false;
      if (config && config.totalQuantity) {
        nosizeHint = this._buildNosizeHint(config, this._modalGarment(), color, '');
      }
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
    // 换颜色时始终按新颜色重算完成件数，避免编辑时残留旧颜色的数值被一并保存
    patch['form.completedQuantity'] = total > 0 ? total : '';
    patch.completedQtyReadonly = qtyReadonly;
    patch.nosizeHint = nosizeHint;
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
    const isTime = this.data.processType === 'time';
    const garment = f.garment === '其他' ? (f.customGarment || '').trim() : f.garment;

    if (!f.workerId) return toast('请选择工人');

    if (isTime) {
      // ====== 计时模式 ======
      const hourlyRate = Number(f.hourlyRate);
      const hours = Number(f.hours);
      if (!Number.isFinite(hourlyRate) || hourlyRate <= 0) return toast('请填写有效的时薪');
      if (!Number.isFinite(hours) || hours <= 0) return toast('请填写有效的小时数');
      if (!f.date) return toast('请选择工作日期');

      try {
        this.setData({ isSubmitting: true });
        wx.showLoading({ title: '保存中' });
        // 云函数事务内同时写 misc_fees 主记录与 time_records：任一步失败整体回滚，
        // 不再出现"主记录已写、计时记录失败"的孤儿数据；金额由服务端计算，不信任本地传值
        const addRes = await wx.cloud.callFunction({
          name: 'workDetailService',
          data: {
            action: 'addTimeRecord',
            data: {
              orderId: this.data.orderId,
              processName: this.data.processName,
              workerId: f.workerId,
              workerName: f.workerName,
              hours: hours,
              hourlyRate: hourlyRate,
              date: f.date,
              remark: (f.timeRemark || '').trim()
            }
          }
        });
        const result = (addRes && addRes.result) || {};
        if (result.success === false) {
          wx.hideLoading();
          wx.showModal({ title: '保存失败', content: result.message || '写入失败，请重试', showCancel: false });
          return;
        }
        wx.hideLoading();
        wx.showToast({ title: '计时记录已保存' });
        dbUtils.notifyDataChanged('work');
        this.closeModal();
        this.load();
      } catch (e) {
        wx.hideLoading();
        this.showError('保存计时记录失败', e);
      } finally {
        this.setData({ isSubmitting: false });
      }
      return;
    }

    // ====== 计件模式验证 ======
    const unitPrice = Number(f.unitPrice);
    const completedQuantity = Number(f.completedQuantity);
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
    let sizeDetails = null;
    if (currentColorConfig && currentColorConfig.sizes && currentColorConfig.sizes.length > 0) {
      sizeDetails = {};
      let sum = 0;
      // 按 sizeList 求和（含订单配置之外的历史尺码），与 calculateTotal 的口径一致，
      // 否则订单后来删掉某尺码后，旧工票会因两边口径不同永远无法通过校验
      sizeList.forEach(s => {
        if (s.selected) {
          const n = Number(sizeQuantities[s.name]) || 0;
          if (n > 0) sizeDetails[s.name] = n;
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

    // ====== 无尺码(不分码)总和校验：本工人数量 + 其他工人已分配 ≤ 订单该颜色总数 ======
    if (currentColorConfig && (!currentColorConfig.sizes || !currentColorConfig.sizes.length)) {
      const cap = Number(currentColorConfig.totalQuantity) || 0;
      const excludeId = this.data.isEditMode ? this.data.editingRecordId : '';
      const assigned = this._nosizeAssigned(garment, f.color.trim(), excludeId);
      if (cap && assigned + completedQuantity > cap) {
        wx.showModal({
          title: '超过该颜色可分配数量',
          content: `该颜色共 ${cap} 件，其他工人已分配 ${assigned} 件，本工人最多可填 ${Math.max(cap - assigned, 0)} 件。`,
          showCancel: false
        });
        return;
      }
    }

    try {
      this.setData({ isSubmitting: true });
      wx.showLoading({ title: '保存中' });

      if (this.data.isEditMode) {
        // 编辑模式：云函数在事务内完成“作废旧记录 + 写入新记录”，
        // 任一步失败整体回滚，避免旧记录已作废而新记录写入失败导致工票丢失
        const old = this.data.records.find(x => x._id === this.data.editingRecordId);
        if (!old) throw new Error('未找到原工票');
        const editResult = await wx.cloud.callFunction({
          name: 'workDetailService',
          data: {
            action: 'edit',
            oldId: old._id,
            expectedVersion: this.recordVersions[old._id] || 0,
            data: {
              workerId: f.workerId, workerName: f.workerName || '',
              completedQuantity, unitPrice,
              garment, color: f.color.trim(),
              sizeDetails
            }
          }
        });
        const editRes = editResult.result || {};
        if (editRes.success === false) {
          if (editRes.code === 'CONFLICT') {
            wx.showModal({
              title: '数据已被他人修改',
              content: '这条工票刚刚被另一位管理员修改过，为避免覆盖，请刷新后重试。',
              showCancel: false,
              success: () => this.load()
            });
            return;
          }
          wx.showModal({ title: '修改失败', content: editRes.message || '写入失败', showCancel: false });
          return;
        }
        wx.showToast({ title: '修改成功' });
      } else {
        // 新增模式：通过云函数写入（确定性 _id 原子防重，金额由服务端计算）
        const addResult = await wx.cloud.callFunction({
          name: 'workDetailService',
          data: {
            action: 'add',
            data: {
              orderId: this.data.orderId, processName: this.data.processName,
              workerId: f.workerId, completedQuantity, unitPrice,
              garment, color: f.color.trim(),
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

      dbUtils.notifyDataChanged('work');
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
    if (this.data.configError) {
      return wx.showModal({
        title: '⚠️ 订单配置未加载',
        content: '订单颜色/尺码配置加载失败，无法准确校验数量。请下拉刷新页面后重试。',
        showCancel: false
      });
    }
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

  // 删除工票
  async deleteRecord(e) {
    const id = e.currentTarget.dataset.id;
    const type = e.currentTarget.dataset.type; // 判断是 'time' 还是 'piece'
    if (!id) return;
    const ok = await confirm('确认删除此工票？'); if (!ok) return;

    try {
      const db = app.globalData.db || wx.cloud.database();

      if (type === 'time') {
        // ====== 计时工票：物理删除两表。先取两表快照写撤销日志（删了就没了，凭快照才能恢复）；删除失败则补偿删日志 ======
        const timeRecords = await db.collection('time_records')
          .where({ miscFeeId: id })
          .get();
        const feeSnap = await db.collection('misc_fees').doc(id).get().catch(() => null);
        const feeDoc = feeSnap && feeSnap.data;
        const firstRec = (timeRecords.data && timeRecords.data[0]) || null;
        const log = await dbUtils.addDocument('revoke_logs', {
          originalDetailId: firstRec ? firstRec._id : ('fee_' + id),
          modifyType: '删除计时',
          snapshot: { kind: 'time', time: { record: firstRec, fee: feeDoc } },
          summary: firstRec
            ? `${firstRec.workerName || '未知工人'} · ${firstRec.processName || '计时'} · ${firstRec.hours}小时 × ¥${firstRec.hourlyRate} = ¥${firstRec.amount}`
            : (feeDoc ? `计时杂费 ¥${feeDoc.amount}` : '计时记录'),
          oldValue: firstRec ? firstRec.amount : ((feeDoc && feeDoc.amount) || 0),
          newValue: 0, operator: '管理员', operateTime: new Date(),
          status: 'active'
        });
        try {
          for (const record of timeRecords.data) {
            const delRes = await db.collection('time_records').doc(record._id).remove();
            if (delRes && delRes.stats && delRes.stats.removed === 0) {
              throw new Error(`删除计时记录失败：${record._id} 未被删除`);
            }
          }
          const miscDelRes = await db.collection('misc_fees').doc(id).remove();
          if (miscDelRes && miscDelRes.stats && miscDelRes.stats.removed === 0) {
            throw new Error('删除杂费主记录失败：数据库未删除任何记录');
          }
        } catch (e) {
          // 补偿：数据没删成，回滚刚写的撤销日志，避免出现"数据还在、日志说已删"的虚假记录
          await db.collection('revoke_logs').doc(log._id).remove().catch(() => {});
          throw e;
        }
      } else {
        // ====== 计件工票：冲正 work_details（先写快照日志 → 软删除挂 revokeRecordId；失败补偿删日志） ======
        const old = this.data.records.find(x => x._id === id);
        if (!old) return toast('该工票已不存在，请刷新列表');
        const oldVersion = this.recordVersions[old._id] || 0;
        const log = await dbUtils.addDocument('revoke_logs', {
          originalDetailId: old._id, modifyType: '删除工票',
          snapshot: { kind: 'piece', piece: old },
          summary: `${old.workerName || '未知工人'} · ${old.processName || ''} · ${old.garment || ''}${old.color ? ' ' + old.color : ''} · ${Number(old.completedQuantity || 0)}件 × ¥${Number(old.unitPrice || 0)} = ¥${Number(old.subtotal || 0)}`,
          oldValue: old.completedQuantity, newValue: 0, operator: '管理员', operateTime: new Date(),
          status: 'active'
        });
        try {
          await dbUtils.updateWithVersion('work_details', old._id, oldVersion, { isRevoked: true, revokeRecordId: log._id });
        } catch (e) {
          // 补偿：冲正失败回滚日志，保持日志与数据一致
          await db.collection('revoke_logs').doc(log._id).remove().catch(() => {});
          throw e;
        }
      }

      wx.showToast({ title: '删除成功', icon: 'success' });
      dbUtils.notifyDataChanged('work');
      this.load();

    } catch (err) {
      console.error('删除失败', err);
      // 冲突单独提示：别人刚改过这条工票时，泛泛的"删除失败"会让人连点重试，
      // 实际上必须刷新拿到最新版本号才能删成功（补偿逻辑已回滚撤销日志，数据无恙）
      if (dbUtils.isConflict(err)) {
        wx.showModal({
          title: '数据已被他人修改',
          content: '这条工票刚刚被另一位管理员修改过，为避免误删，请刷新后重试。',
          confirmText: '刷新',
          showCancel: false,
          success: () => this.load()
        });
      } else {
        wx.showToast({ title: '删除失败，请重试', icon: 'none' });
      }
    }
  },

  // ========== 获取该订单模板中的计时工序列表 ==========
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
