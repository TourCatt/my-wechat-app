const dbUtils = require('../../数据库工具类');
const { accMul, accAdd, formatMoney } = require('../../utils/calc');

Component({
  options: {
    styleIsolation: 'apply-shared'
  },
  properties: {
    active: { type: Boolean, value: false }
  },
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
    refreshing: false,

    // 自定义时间范围导出弹窗
    showRangeModal: false,
    rangeStart: '',
    rangeEnd: '',
    today: '',
    todayMonth: '',
    contentReady: false,  // 骨架屏懒加载：首次激活时延迟渲染真实内容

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

    // 杂项费用弹窗状态
    showMiscFeeModal: false,
    editingMiscFee: null,
    miscFeeForm: { name: '', quantity: '', unitPrice: '', totalAmount: '', remark: '' },
    miscFeeTargetCompany: '',
    miscFeeTargetCompanyId: '',

    // 工票单条备注弹窗
    showDetailNoteModal: false,
    editingDetailForNote: null,
    detailNoteContent: '',

    // Tab 底部指示条（宽度跟随文字自适应，平滑滑动）
    indicatorLeft: 0, indicatorWidth: 0, indicatorReady: false,
    // 弹窗关闭动画标志（同一时间只开一个弹窗，共用）
    modalClosing: false,
    // 统计数字弹跳动画开关
    statsBounce: false,
    // 键盘高度（用于弹窗输入框防遮挡）
    keyboardHeight: 0,

    // 搜索面板（"当月"仅搜当前月份；"全局"搜所有历史月份，按工人分组按月列出）
    searchOpen: false,
    searchKeyword: '',
    searchScope: 'month', // 'month' | 'global'
    displayWorkerSummary: [],
    displayCompanyStatements: [],
    // 全局搜索结果（所有历史月份按工人分组）
    globalResults: [],
    displayGlobalResults: [],
    activeGlobalSearch: false,
    globalSearchTotal: '0.00'
  },

  lifetimes: {
    attached() {
      this._initDate();
      // 监听键盘高度变化，弹窗输入框防遮挡
      // 注意：wx.onKeyboardHeightChange 无返回值，必须保存回调引用用 off 接口注销
      if (wx.onKeyboardHeightChange) {
        this._kbCallback = res => {
          this.setData({ keyboardHeight: res.height || 0 });
        };
        wx.onKeyboardHeightChange(this._kbCallback);
      }
    },
    detached() {
      // 取消键盘监听
      if (this._kbCallback && wx.offKeyboardHeightChange) {
        wx.offKeyboardHeightChange(this._kbCallback);
        this._kbCallback = null;
      }
      if (this._searchTimer) clearTimeout(this._searchTimer);
      if (this._bounceTimer) clearTimeout(this._bounceTimer);
    }
  },

  observers: {
    // 滑动/点击切换进入本 Tab 时加载数据
    active(v) {
      if (v) this.onActivate();
    }
  },

  methods: {
    // 初始化默认月份与今日
    _initDate() {
      const d = new Date();
      const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      this.setData({ month, today, todayMonth: month });
    },

    // 进入本页：加载数据（带节流，避免初始时与宿主 onShow 重复加载）
    onActivate() {
      const now = Date.now();
      if (now - (this._lastLoad || 0) < 800) return;
      this._lastLoad = now;
      if (!this.data.month) this._initDate();
      this.load();
      // 骨架屏懒加载：首次激活时延迟 200ms 渲染真实内容，渲染完成后再测量 Tab 指示条
      // （不能在骨架屏阶段测量：此时 .tabs 节点不存在，测量必失败）
      if (!this.data.contentReady) {
        setTimeout(() => {
          this.setData({ contentReady: true }, () => this.measureTabs());
        }, 200);
      } else {
        this.measureTabs();
      }
    },

    // 下拉刷新 / 宿主页面刷新入口（与 onActivate 共用节流，冷启动只加载一次；下拉刷新强制执行）
    async refresh(force = false) {
      const now = Date.now();
      if (!force && now - (this._lastLoad || 0) < 800) return Promise.resolve();
      this._lastLoad = now;
      // 全局搜索需等待拉取完成，否则下拉刷新指示器会提前收起
      if (this.data.searchScope === 'global') await this.loadGlobalSearch(force);
      return this.load(true, force);
    },

    // 下拉刷新（scroll-view refresher）
    async onPullRefresh() {
      this.setData({ refreshing: true });
      await this.refresh(true);
      this.setData({ refreshing: false });
    },

    // 测量每个 tab 文字的宽度与位置，让指示条宽度跟随文字自适应
    measureTabs() {
      if (this._tabsMeasured) return;
      this._tabsMeasured = true;
      const query = this.createSelectorQuery();
      query.select('.tabs').boundingClientRect();
      query.selectAll('.tab-text').boundingClientRect();
      query.exec(res => {
        const tabsRect = res && res[0];
        const textRects = (res && res[1]) || [];
        // 节点尚未渲染时重置标志，允许下次进入时重测，否则指示条将永远不出现
        if (!tabsRect || !textRects.length) { this._tabsMeasured = false; return; }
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

    // 顶部子 Tab 点击
    switchTab(e) {
      const tab = Number(e.currentTarget.dataset.tab);
      if (tab !== this.data.tab) {
        this.setData({ tab }, () => {
          this._moveIndicator(tab);
          this._bounceStats();
        });
      }
    },

    // 子 Tab 横向滑动切换（与点击切换保持同步）
    onSwiperChange(e) {
      const tab = Number(e.detail.current);
      if (tab !== this.data.tab) {
        this.setData({ tab }, () => {
          this._moveIndicator(tab);
          this._bounceStats();
        });
      }
    },

    // ── 搜索面板：输入即搜（300ms 防抖）──
    toggleSearch() {
      if (this.data.searchOpen) {
        if (this._searchTimer) clearTimeout(this._searchTimer);
        this.setData({ searchOpen: false, searchKeyword: '' });
        this._applySearch();
      } else {
        this.setData({ searchOpen: true });
      }
    },
    // 切换搜索范围：当月 / 全局
    toggleSearchScope() {
      const next = this.data.searchScope === 'global' ? 'month' : 'global';
      this.setData({ searchScope: next });
      if (next === 'global') {
        this.loadGlobalSearch();
      } else {
        this._applySearch();
      }
    },
    // 加载全局搜索数据（所有历史月份按工人汇总；仅首次或强制刷新时请求云函数）
    async loadGlobalSearch(force = false) {
      if (!force && (this._globalCache || []).length) { this._applySearch(); return; }
      try {
        const response = await wx.cloud.callFunction({
          name: 'monthlySummary',
          data: { action: 'searchGlobal' }
        });
        const results = ((response.result && response.result.results) || []).map(x => {
          const name = String(x.workerName || '工人').trim();
          const avatarText = name.length > 2 ? name.slice(-2) : name;
          return {
            ...x,
            avatarText,
            formattedTotal: formatMoney(x.totalSalary),
            months: (x.months || []).map(m => ({ ...m, formattedAmount: formatMoney(m.amount) }))
          };
        });
        this._globalCache = results;
        this.setData({ globalResults: results });
        this._applySearch();
      } catch (e) {
        this.showError('全局搜索加载失败', e);
      }
    },
    onSearchInput(e) {
      this.setData({ searchKeyword: e.detail.value });
      if (this._searchTimer) clearTimeout(this._searchTimer);
      this._searchTimer = setTimeout(() => this._applySearch(), 300);
    },
    _applySearch() {
      this.setData(this._displayPatch(this.data.workerSummary, this.data.companyStatements));
    },
    // 纯计算：由源列表 + 当前搜索态得出展示列表补丁（不 setData，
    // 便于与源数据变更合并为一次推送，避免同 tick 内整列表序列化两遍）
    _displayPatch(workerSummary, companyStatements) {
      const kw = String(this.data.searchKeyword || '').trim().toLowerCase();
      const isGlobal = this.data.searchScope === 'global';
      const monthActive = this.data.searchOpen && !!kw && !isGlobal;
      // 全局搜索仅作用于工人工资 Tab（tab0）
      const globalActive = this.data.searchOpen && !!kw && isGlobal && this.data.tab === 0;
      const cache = this._globalCache || [];
      const filteredGlobal = globalActive
        ? cache.filter(w => String(w.workerName || '').toLowerCase().includes(kw))
        : [];
      const globalTotal = filteredGlobal.reduce((sum, x) => accAdd(sum, x.totalSalary), 0);
      return {
        displayWorkerSummary: monthActive
          ? workerSummary.filter(w => String(w.workerName || '').toLowerCase().includes(kw))
          : workerSummary,
        displayCompanyStatements: (monthActive || isGlobal)
          ? companyStatements.filter(c => String(c.companyName || '').toLowerCase().includes(kw))
          : companyStatements,
        displayGlobalResults: filteredGlobal,
        activeGlobalSearch: globalActive,
        globalSearchTotal: formatMoney(globalTotal)
      };
    },

    toggleWorker(e) {
      const id = e.currentTarget.dataset.id;
      if (!id) return;
      const workerSummary = this.data.workerSummary.map(x =>
        x.workerId === id ? { ...x, open: !x.open } : x
      );
      this.setData({ workerSummary, ...this._displayPatch(workerSummary, this.data.companyStatements) });
    },

    toggleCompany(e) {
      const id = e.currentTarget.dataset.id;
      if (!id) return;
      const companyStatements = this.data.companyStatements.map(x =>
        x.companyId === id ? { ...x, open: !x.open } : x
      );
      this.setData({ companyStatements, ...this._displayPatch(this.data.workerSummary, companyStatements) });
    },

    toggleStyleGroup(e) {
      const workerId = e.currentTarget.dataset.workerId;
      const style = e.currentTarget.dataset.style;
      if (!workerId || !style) return;
      const workerSummary = this.data.workerSummary.map(w => {
        if (w.workerId !== workerId) return w;
        const groups = (w.groups || []).map(g =>
          g.styleNumber === style ? { ...g, expanded: !g.expanded } : g
        );
        return { ...w, groups };
      });
      this.setData({ workerSummary, ...this._displayPatch(workerSummary, this.data.companyStatements) });
    },

    async load(isSilent = false, force = false) {
      if (!this.data.month) return;
      // 请求序号：快速切月时丢弃过期响应，避免旧月份数据覆盖新月份
      const token = (this._loadSeq = (this._loadSeq || 0) + 1);
      const requestMonth = this.data.month;
      // 命中新鲜缓存（启动预取 / 上次加载回写）直接渲染，0 网络请求，Tab 秒开
      const cached = dbUtils.getMemCache(`tab_summary_${requestMonth}`);
      if (!force && cached) {
        this._applySummaryResult(cached);
        this._loadMiscFees();
        return;
      }
      if (!isSilent && !this.data.workerSummary.length && !this.data.companyStatements.length) {
        this.setData({ isLoading: true });
      }
      try {
        const response = await wx.cloud.callFunction({
          name: 'monthlySummary',
          data: { month: requestMonth }
        });
        if (token !== this._loadSeq || this.data.month !== requestMonth) return;
        const result = response.result || {};
        // 回写内存缓存，供再次激活本 Tab 时直接渲染
        dbUtils.setMemCache(`tab_summary_${requestMonth}`, result);
        this._applySummaryResult(result);
        // 加载杂项费用数据（异步，不阻塞主数据显示）
        this._loadMiscFees();
      } catch (e) {
        if (token !== this._loadSeq) return; // 过期请求的报错不再打扰用户
        this.setData({ isLoading: false });
        this.showError('汇总刷新失败', e);
      }
    },

    // 将云函数返回的月度汇总映射为渲染结构并渲染（网络结果与缓存共用）
    _applySummaryResult(result) {
      const workerSummary = (result.workerSummary || []).map(x => {
        const name = String(x.workerName || '工人').trim();
        const avatarText = name.length > 2 ? name.slice(-2) : name;
        const total = Number(x.totalSalary || 0);
        const details = (x.details || []).map(d => {
          const subtotal = Number(d.subtotal || 0);
          const unitPrice = Number(d.unitPrice || 0);
          return {
            ...d,
            // sizeDetails 是对象，对象遍历无法配 wx:key，转为数组渲染
            sizeDetailList: Object.entries(d.sizeDetails || {}).map(([name, qty]) => ({ name, qty })),
            subtotalText: formatMoney(subtotal),
            formattedSubtotal: formatMoney(subtotal),
            unitPriceText: formatMoney(unitPrice)
          };
        });
        return {
          ...x,
          open: false,
          avatarText,
          note: x.note || '',
          salaryText: formatMoney(total),
          formattedSalary: formatMoney(total),
          details,
          // 同款工序分组：同一款号 >3 条时二次折叠
          groups: groupDetailsByStyle(details)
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
          receivableText: formatMoney(total),
          formattedReceivable: formatMoney(total),
          styles: (x.styles || []).map(s => {
            const styleRec = Number(s.receivable || 0);
            return {
              ...s,
              receivableText: formatMoney(styleRec),
              formattedReceivable: formatMoney(styleRec),
              formattedCompanyUnitPrice: formatMoney(s.companyUnitPrice || 0),
              itemDetails: (s.itemDetails || []).map(d => ({
                ...d,
                receivableText: formatMoney(d.receivable || 0),
                formattedReceivable: formatMoney(d.receivable || 0),
                unitPriceText: formatMoney(d.companyUnitPrice || 0)
              }))
            };
          })
        };
      });

      const totalSalNum = workerSummary.reduce((sum, x) => accAdd(sum, x.totalSalary), 0);
      const totalRecNum = companyStatements.reduce((sum, x) => accAdd(sum, x.totalReceivable), 0);

      const newSalary = formatMoney(totalSalNum);
      const newReceivable = formatMoney(totalRecNum);
      const numbersChanged = newSalary !== this.data.totalSalary || newReceivable !== this.data.totalReceivable;

      this.setData({
        workerSummary,
        companyStatements,
        totalSalary: newSalary,
        totalReceivable: newReceivable,
        formattedSalary: formatMoney(totalSalNum),
        formattedReceivable: formatMoney(totalRecNum),
        isLoading: false,
        // 展示列表与源数据合并为一次推送（原为 setData 后再 _applySearch 二次全量推送）
        ...this._displayPatch(workerSummary, companyStatements)
      }, () => {
        // 数字变化时触发弹跳动画
        if (numbersChanged) this._bounceStats();
      });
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

    // ================= 杂项费用：数据加载 =================
    async _loadMiscFees(force = false) {
      if (!this.data.month) return;
      // 请求序号 + 月份快照：防止旧月份的杂费合并进切换后的新月份
      const token = (this._miscSeq = (this._miscSeq || 0) + 1);
      const requestMonth = this.data.month;
      // 命中新鲜缓存直接合并渲染，不发请求
      const cached = dbUtils.getMemCache(`tab_misc_${requestMonth}`);
      if (!force && cached) {
        this._applyMiscFees(cached);
        return;
      }
      try {
        const db = wx.cloud.database();
        // 小程序端单次 get 上限 20 条，用 getAll 并行分页拉全量，避免杂费超 20 条被截断
        const res = await dbUtils.getAll(() => db.collection('misc_fees').where({ month: requestMonth }));
        if (token !== this._miscSeq || this.data.month !== requestMonth) return;
        const fees = res.data || [];
        dbUtils.setMemCache(`tab_misc_${requestMonth}`, fees);
        this._applyMiscFees(fees);
      } catch (e) {
        console.error('加载杂项费用失败', e);
      }
    },

    // 将杂费列表合并进公司对账数据（网络结果与缓存共用）
    _applyMiscFees(fees) {
      // 双索引分组：按 companyId（主）与公司名称（兼容迁移前的存量数据）
      const feesByCompany = {};
      const feesByCompanyId = {};
      (fees || []).forEach(f => {
        const mapped = {
          ...f,
          quantityText: f.quantity != null ? String(f.quantity) : '',
          unitPriceText: f.unitPrice != null ? formatMoney(Number(f.unitPrice || 0)) : '',
          totalAmountText: formatMoney(Number(f.totalAmount || 0))
        };
        const key = (f.company || '').trim();
        if (!feesByCompany[key]) feesByCompany[key] = [];
        feesByCompany[key].push(mapped);
        if (f.companyId) {
          if (!feesByCompanyId[f.companyId]) feesByCompanyId[f.companyId] = [];
          feesByCompanyId[f.companyId].push(mapped);
        }
      });
      // 合并到 companyStatements
      const updated = this.data.companyStatements.map(comp => {
        const key = (comp.companyName || '').trim();
        const companyFees = (comp.companyId && feesByCompanyId[comp.companyId]) || feesByCompany[key] || [];
        const miscTotal = companyFees.reduce((sum, f) => accAdd(sum, Number(f.totalAmount || 0)), 0);
        const styleTotal = Number(comp.totalReceivable || 0);
        const grandTotal = accAdd(styleTotal, miscTotal);
        return {
          ...comp,
          miscFees: companyFees,
          miscFeesTotal: miscTotal,
          miscFeesTotalText: formatMoney(miscTotal),
          grandTotal: grandTotal,
          grandTotalText: formatMoney(grandTotal)
        };
      });
      // 合并为一次推送（原为 setData 后再 _applySearch 二次全量推送）
      this.setData({ companyStatements: updated, ...this._displayPatch(this.data.workerSummary, updated) });
    },

    // 阻止事件冒泡（弹窗内容区使用，避免点击输入框时事件冒泡到遮罩层触发关闭）
    stopPropagation() {},

    // ================= 杂项费用：弹窗与表单 =================
    openAddMiscFee(e) {
      const { company, id } = e.currentTarget.dataset;
      this.setData({
        showMiscFeeModal: true,
        modalClosing: false,
        editingMiscFee: null,
        miscFeeTargetCompany: company,
        miscFeeTargetCompanyId: id,
        miscFeeForm: { name: '', quantity: '', unitPrice: '', totalAmount: '', remark: '' }
      });
    },
    openEditMiscFee(e) {
      const { fee, company, id } = e.currentTarget.dataset;
      this.setData({
        showMiscFeeModal: true,
        modalClosing: false,
        editingMiscFee: fee,
        miscFeeTargetCompany: company,
        miscFeeTargetCompanyId: id,
        miscFeeForm: {
          name: fee.name || '',
          quantity: fee.quantity != null ? String(fee.quantity) : '',
          unitPrice: fee.unitPrice != null ? String(fee.unitPrice) : '',
          totalAmount: fee.totalAmount != null ? String(fee.totalAmount) : '',
          remark: fee.remark || ''
        }
      });
    },
    inputMiscFee(e) {
      const { field } = e.currentTarget.dataset;
      const value = e.detail.value;
      const form = { ...this.data.miscFeeForm, [field]: value };
      // 如果同时填了数量和单价，自动计算总价
      if ((field === 'quantity' || field === 'unitPrice') && form.quantity && form.unitPrice) {
        const qty = Number(form.quantity) || 0;
        const price = Number(form.unitPrice) || 0;
        form.totalAmount = String(accMul(qty, price));
      }
      this.setData({ miscFeeForm: form });
    },
    closeMiscFeeModal() {
      this._animateModalClose('showMiscFeeModal');
    },
    async saveMiscFee() {
      const { miscFeeForm, editingMiscFee, miscFeeTargetCompany, miscFeeTargetCompanyId, month } = this.data;
      const name = (miscFeeForm.name || '').trim();
      if (!name) {
        return wx.showToast({ title: '请输入费用名称', icon: 'none' });
      }
      const totalAmount = Number(miscFeeForm.totalAmount) || 0;
      if (totalAmount <= 0) {
        return wx.showToast({ title: '请输入有效金额', icon: 'none' });
      }
      const now = new Date().toISOString();
      const db = wx.cloud.database();
      wx.showLoading({ title: '保存中...', mask: true });
      try {
        const data = {
          company: miscFeeTargetCompany,
          companyId: miscFeeTargetCompanyId || '', // 主关联键：公司改名不影响费用归属
          month: month,
          name: name,
          quantity: miscFeeForm.quantity ? Number(miscFeeForm.quantity) : null,
          unitPrice: miscFeeForm.unitPrice ? Number(miscFeeForm.unitPrice) : null,
          totalAmount: totalAmount,
          remark: (miscFeeForm.remark || '').trim(),
          updateTime: now
        };
        if (editingMiscFee && editingMiscFee._id) {
          await db.collection('misc_fees').doc(editingMiscFee._id).update({ data });
        } else {
          data.createTime = now;
          await db.collection('misc_fees').add({ data });
        }
        wx.hideLoading();
        wx.showToast({ title: '保存成功', icon: 'success' });
        this._animateModalClose('showMiscFeeModal');
        // 重新加载杂项费用（force 绕过缓存，确保看到刚保存的修改）
        this._loadMiscFees(true);
      } catch (e) {
        wx.hideLoading();
        this.showError('保存失败', e);
      }
    },
    deleteMiscFee(e) {
      const { fee } = e.currentTarget.dataset;
      if (!fee || !fee._id) return;
      wx.showModal({
        title: '确认删除',
        content: `确定删除"${fee.name}"吗？`,
        confirmColor: '#FF4D4F',
        success: async (res) => {
          if (!res.confirm) return;
          wx.showLoading({ title: '删除中...', mask: true });
          try {
            const db = wx.cloud.database();
            await db.collection('misc_fees').doc(fee._id).remove();
            wx.hideLoading();
            wx.showToast({ title: '已删除', icon: 'success' });
            this._loadMiscFees(true);
          } catch (err) {
            wx.hideLoading();
            this.showError('删除失败', err);
          }
        }
      });
    },

    // ================= 1. 工票明细 编辑与删除 =================
    openEditDetail(e) {
      const detail = e.currentTarget.dataset.detail;
      const qty = String(detail.quantity || '');
      const price = String(detail.unitPrice || '');
      const subtotal = formatMoney(accMul(qty, price));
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
      const editSubtotalText = (qty && price) ? formatMoney(accMul(qty, price)) : '0.00';
      this.setData({ editQty, editSubtotalText });
    },

    inputDetailPrice(e) {
      const editPrice = e.detail.value;
      const qty = Number(this.data.editQty);
      const price = Number(editPrice);
      const editSubtotalText = (qty && price) ? formatMoney(accMul(qty, price)) : '0.00';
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
          wx.hideLoading();
          wx.showModal({ title: '数据已被他人修改', content: res.result.message || '请刷新后重试', showCancel: false, success: () => this.load(true, true) });
          return;
        }
        this.closeDetailModal();
        // 先关 loading 再弹 toast：两者共用原生实例，hideLoading 会把 toast 一起关掉
        wx.hideLoading();
        wx.showToast({ title: '修改已生效' });
        this.load(true, true);
      } catch (e) {
        wx.hideLoading();
        this.showError('修改工票失败', e);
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
              wx.hideLoading();
              wx.showToast({ title: '工票已删除' });
              this.load(true, true);
            } catch (err) {
              wx.hideLoading();
              this.showError('删除工票失败', err);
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
      const { style, company, note, id, name } = e.currentTarget.dataset;
      // 公司卡片入口不传款式（style 为 undefined）：此时用纯 companyId 作为键，
      // 与云函数读取公司总备注的键（companyNotes[companyId]）保持一致；
      // 款式入口才拼接 "companyId__styleNumber"
      const styleNo = String(style || '').trim();
      const targetKey = styleNo ? `${id}__${styleNo}` : (id || company);
      this.setData({
        showNoteModal: true,
        modalClosing: false,
        noteTargetType: 'company',
        noteTargetId: targetKey,
        noteTargetName: styleNo ? `${company} (${styleNo})` : (company || name || '公司'),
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
      if (this._savingNote) return; // 防双击：避免并发产生重复备注文档
      this._savingNote = true;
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
        wx.hideLoading();
        wx.showToast({ title: '备注已保存' });
        // 立即更新本地数据，避免云函数重载延迟导致页面显示旧备注
        this.updateLocalNote(noteTargetType, noteTargetId, noteContent);
        // 后台静默重载以保证数据完全一致（不阻塞UI；force 绕过缓存）
        this.load(true, true);
      } catch (e) {
        wx.hideLoading();
        this.showError('保存备注失败', e);
      } finally {
        this._savingNote = false;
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
          wx.hideLoading();
          wx.showModal({ title: '数据已被他人修改', content: res.result.message || '请刷新后重试', showCancel: false, success: () => this.load(true, true) });
          return;
        }
        this.closePriceModal();
        wx.hideLoading();
        wx.showToast({ title: '对账单价已更新' });
        this.load(true, true);
      } catch (e) {
        wx.hideLoading();
        this.showError('更新单价失败', e);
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
              wx.hideLoading();
              wx.showToast({ title: '已删除对账单' });
              this.load(true, true);
            } catch (err) {
              wx.hideLoading();
              this.showError('删除失败', err);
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

    // ================= 5. 照片预览（先通过云函数获取临时链接，再用原生预览） =================
    async previewOrderImages(e) {
      const data = e.currentTarget.dataset;
      // 工人工资板块传 data-detail，公司对账板块传 data-row
      const source = data.detail || data.row;
      const imageList = source?.imageList || [];
      if (!imageList.length) {
        wx.showToast({ title: '该工单暂无图片', icon: 'none' });
        return;
      }
      // 兼容 imageList 可能是字符串数组或对象数组
      const fileIDs = imageList.map(img => typeof img === 'string' ? img : (img.url || img.fileID || img.tempFilePath || '')).filter(Boolean);
      if (!fileIDs.length) {
        wx.showToast({ title: '该工单暂无图片', icon: 'none' });
        return;
      }
      // 先通过云函数将 cloud:// fileID 转换为临时 HTTP 链接（解决非创建者无法查看的问题）
      let urls = fileIDs;
      try {
        wx.showLoading({ title: '加载图片中' });
        const res = await wx.cloud.callFunction({
          name: 'getFileURL',
          data: { fileList: fileIDs }
        });
        if (res.result && res.result.success && res.result.fileList) {
          urls = res.result.fileList.map(item => item.tempFileURL || item.fileID).filter(Boolean);
        }
      } catch (err) {
        console.warn('[previewOrderImages] 获取临时链接失败，使用原 fileID:', err);
      } finally {
        wx.hideLoading();
      }
      // 原生图片预览：支持双指捏合缩放、左右滑动切换
      if (!urls || !urls.length) {
        wx.showToast({ title: '图片加载失败', icon: 'none' });
        return;
      }
      wx.previewImage({
        current: urls[0],
        urls
      });
    },

    // ================= 6. 工票单条备注 =================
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
              success: () => this.load(true, true)
            });
            return;
          }
          throw conflictErr;
        }
        this.closeDetailNoteModal();
        wx.hideLoading();
        wx.showToast({ title: '备注已保存' });
        // 本地即时更新工票备注
        this.updateLocalDetailRemark(detailId, remarkText);
        // 后台静默重载保证数据一致（force 绕过缓存）
        this.load(true, true);
      } catch (e) {
        wx.hideLoading();
        this.showError('保存工票备注失败', e);
      }
    },

    // 本地即时更新单条工票的备注
    updateLocalDetailRemark(detailId, remark) {
      const workerSummary = this.data.workerSummary.map(worker => {
        const details = (worker.details || []).map(d =>
          d.detailId === detailId ? { ...d, remark } : d
        );
        // 同步重建同款分组，保证折叠区内的行内容一致
        return { ...worker, details, groups: groupDetailsByStyle(details) };
      });
      this.setData({ workerSummary });
    },

    // 空状态引导：跳转生产单页
    goCreateOrder() {
      wx.switchTab({ url: '/pages/home0/home0' });
    },

    showError(title, error) {
      console.error(title, error);
      wx.showModal({
        title,
        content: String(error?.errMsg || error?.message || '未知错误').slice(0, 300),
        showCancel: false
      });
    }
  }
});

// 将工票明细按款号分组：同一款号 >3 条时用于二次折叠；每组独立维护 expanded 状态
function groupDetailsByStyle(details) {
  const groups = [];
  const index = {};
  (details || []).forEach(d => {
    const key = String(d.styleNumber || '未知款号');
    if (!index[key]) {
      index[key] = { styleNumber: key, count: 0, expanded: false, items: [] };
      groups.push(index[key]);
    }
    index[key].items.push(d);
    index[key].count++;
  });
  return groups;
}