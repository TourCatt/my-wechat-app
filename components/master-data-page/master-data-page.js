const app = getApp();
const dbUtils = require('../../数据库工具类');
// AI 模型设置（⚙ 菜单）：拉取 aiService 可用模型列表、保存本机选择
const ocrAi = require('../../utils/ocr-ai.js');

Component({
  options: {
    styleIsolation: 'apply-shared'
  },
  properties: {
    active: { type: Boolean, value: false }
  },
  data: {
    currentTab: 0,
    companies: [], workers: [], templates: [],
    showEditor: false, editorClosing: false, editorTitle: '', editingId: '',
    showSettings: false, settingsClosing: false,
    form: { name: '', contact: '', phone: '', hireDate: '', templateName: '', processes: [], processDraft: '' },
    // Tab 底部指示条位置（px，由 measureTabs 计算，宽度跟随文字自适应）
    indicatorLeft: 0, indicatorWidth: 0, indicatorReady: false,
    // 键盘高度（用于弹窗输入框防遮挡）
    keyboardHeight: 0,
    refreshing: false,
    // 搜索面板：按名称搜索 + 当月/全局范围 + 日期（工人按入职日期，公司/模板按创建时间）
    searchOpen: false,
    searchKeyword: '',
    searchScope: 'month',
    searchMonth: '',
    searchActive: false,
    filteredCompanies: [], filteredWorkers: [], filteredTemplates: [],
    // 日期限制：当天日期（YYYY-MM-DD）和当月（YYYY-MM）
    today: '',
    todayMonth: '',
    contentReady: false  // 骨架屏懒加载：首次激活时延迟渲染真实内容
  },

  lifetimes: {
    attached() {
      const d = new Date();
      const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      this.setData({ searchMonth: month, today, todayMonth: month });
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
      // 取消键盘监听与搜索防抖定时器
      if (this._kbCallback && wx.offKeyboardHeightChange) {
        wx.offKeyboardHeightChange(this._kbCallback);
        this._kbCallback = null;
      }
      if (this._searchTimer) clearTimeout(this._searchTimer);
    }
  },

  pageLifetimes: {
    // 所在页面显示（含从子页面返回、switchTab）时：有"基础资料已变更"标志就强制刷新
    show() {
      if (!this.properties.active) return;
      try {
        if (wx.getStorageSync('needRefreshMaster')) {
          wx.removeStorageSync('needRefreshMaster');
          // 非强制：宿主 onShow 刚刷新过时节流自动去重；宿主漏刷时兜底重拉
          this.refresh(false);
        }
      } catch (e) { /* 存储异常不阻断展示 */ }
    }
  },
  observers: {
    // 滑动/点击切换进入本 Tab 时加载数据
    active(v) {
      if (v) this.onActivate();
    }
  },

  methods: {
    // 进入本页：处理跳转请求 + 加载数据（带节流，避免初始时与宿主 onShow 重复加载）
    onActivate() {
      const now = Date.now();
      if (now - (this._lastLoad || 0) < 800) return;
      this._lastLoad = now;
      this._handleStorageRequest();
      this.loadAll();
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

    // 处理来自订单编辑页的"新建模板"跳转请求（storage 中转，读取即清除）
    _handleStorageRequest() {
      const request = wx.getStorageSync('masterDataRequest');
      if (!request) return;
      wx.removeStorageSync('masterDataRequest');
      this._pendingCreate = request.create === true;
      this.setData({ currentTab: Number(request.tab) || 0 }, () => this._applySearch());
    },

    // 下拉刷新 / 宿主页面刷新入口（与 onActivate 共用节流，冷启动 observer 加载与宿主 onShow 刷新只执行一次）
    refresh(force = false) {
      const now = Date.now();
      if (!force && now - (this._lastLoad || 0) < 800) return Promise.resolve();
      this._lastLoad = now;
      this._handleStorageRequest();
      return this.loadAll(force);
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
        this._moveIndicator(this.data.currentTab, true);
      });
    },
    _moveIndicator(tab, instant) {
      const m = (this.tabMetrics || [])[tab];
      if (!m) return;
      const patch = { indicatorLeft: m.left, indicatorWidth: m.width };
      if (instant || !this.data.indicatorReady) patch.indicatorReady = true;
      this.setData(patch);
    },

    async loadAll(force = false) {
      // 命中新鲜缓存（启动预取 / 上次加载回写）直接渲染，0 网络请求
      const cached = dbUtils.getMemCache('tab_master');
      if (!force && cached) {
        this._applyMasterData(cached.companies, cached.workers, cached.templates);
        return;
      }
      try {
        const db = app.globalData.db || wx.cloud.database();
        const [companies, workers, templates] = await Promise.all([
          dbUtils.getAll(() => db.collection('companies').orderBy('name', 'asc')),
          dbUtils.getAll(() => db.collection('workers').orderBy('name', 'asc')),
          dbUtils.getAll(() => db.collection('template_library').orderBy('templateName', 'asc'))
        ]);
        dbUtils.setMemCache('tab_master', {
          companies: companies.data || [],
          workers: workers.data || [],
          templates: templates.data || []
        });
        this._applyMasterData(companies.data, workers.data, templates.data);
      } catch (e) { wx.showToast({ title: '基础资料加载失败', icon: 'none' }); }
    },

    // 将原始三张主数据表映射为渲染结构（网络结果与缓存共用）
    _applyMasterData(companies, workers, templates) {
      const monthOf = (date) => {
        const d = new Date(date);
        return Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      };
      this.setData({
        companies: (companies || []).map(x => ({ ...x, searchText: x.name, monthKey: monthOf(x.createdAt) })),
        workers: (workers || []).map(x => ({ ...x, nameChar: (String(x.name || '').trim()[0] || '工'), hireDateText: dbUtils.formatDate(x.hireDate), searchText: x.name, monthKey: monthOf(x.hireDate) })),
        templates: (templates || []).map(x => ({
          ...x,
          searchText: x.templateName,
          monthKey: monthOf(x.createdAt),
          // 预处理工序显示数据：WXML 不支持 String/Object 等全局构造函数，
          // 所以提前计算好 _displayName（显示名称）和 _isTime（是否计时）
          _displayProcesses: (x.processes || []).map((p, idx) => {
            if (typeof p === 'string') return { _displayName: p, _isTime: false, _k: idx };
            return { _displayName: p.name, _isTime: p.type === 'time', _k: idx };
          })
        }))
      }, () => {
        this._applySearch();
        if (this._pendingCreate) { this._pendingCreate = false; this.openCreate(); }
      });
    },

    // 顶部子 Tab 点击
    switchTab(e) {
      const tab = Number(e.currentTarget.dataset.tab);
      if (tab === this.data.currentTab) return;
      this.setData({ currentTab: tab }, () => this._moveIndicator(tab));
    },

    // 子 Tab 横向滑动切换（与点击切换保持同步）
    onSwiperChange(e) {
      const tab = Number(e.detail.current);
      if (tab === this.data.currentTab) return;
      this.setData({ currentTab: tab }, () => this._moveIndicator(tab));
    },

    // ── 搜索面板：名称模糊搜索 + 当月/全局范围 + 日期（300ms 防抖） ──
    toggleSearch() {
      if (this.data.searchOpen) {
        if (this._searchTimer) clearTimeout(this._searchTimer);
        this.setData({ searchOpen: false, searchKeyword: '', searchScope: 'month' });
        this._applySearch();
      } else {
        this.setData({ searchOpen: true });
      }
    },
    onSearchInput(e) {
      this.setData({ searchKeyword: e.detail.value });
      if (this._searchTimer) clearTimeout(this._searchTimer);
      this._searchTimer = setTimeout(() => this._applySearch(), 300);
    },
    toggleSearchScope() {
      this.setData({ searchScope: this.data.searchScope === 'month' ? 'all' : 'month' }, () => this._applySearch());
    },
    pickSearchMonth(e) {
      this.setData({ searchMonth: e.detail.value }, () => this._applySearch());
    },
    _applySearch() {
      const { searchOpen, searchKeyword, searchScope, searchMonth, companies, workers, templates } = this.data;
      const kw = String(searchKeyword || '').trim().toLowerCase();
      const active = searchOpen && (!!kw || searchScope === 'all');
      const inScope = (item) => searchScope === 'all' || !item.monthKey || item.monthKey === searchMonth;
      const match = (item) => !kw || String(item.searchText || '').toLowerCase().includes(kw);
      const filter = (arr) => active ? arr.filter(x => inScope(x) && match(x)) : arr;
      const filteredCompanies = filter(companies);
      const filteredWorkers = filter(workers);
      const filteredTemplates = filter(templates);
      this.setData({ filteredCompanies, filteredWorkers, filteredTemplates, searchActive: active });
    },

    openCreate() {
      this._procSeq = 0; // 工序行 wx:key 计数器
      const titles = ['新建合作公司', '新建工人', '新建工序模板'];
      this.setData({
        showEditor: true, editorClosing: false, editingId: '', editorTitle: titles[this.data.currentTab],
        form: { name: '', contact: '', phone: '', hireDate: dbUtils.formatDate(new Date()), templateName: '', processes: [], processDraft: '' }
      });
    },
    async openEdit(e) {
      const id = e.currentTarget.dataset.id;
      let item = [this.data.companies, this.data.workers, this.data.templates][this.data.currentTab].find(x => x._id === id);
      if (!item) return;
      // 绕过 60s 内存缓存，从数据库重新拉取该记录的最新版本（含 _version）
      // 确保编辑时携带的版本号不会被乐观锁拦截
      try {
        const db = app.globalData.db || wx.cloud.database();
        const collections = ['companies', 'workers', 'template_library'];
        const snap = await db.collection(collections[this.data.currentTab]).doc(id).get();
        if (snap && snap.data) {
          item = snap.data;
        }
      } catch (e) {
        console.warn('[openEdit] 获取最新数据失败，使用缓存版本:', e);
        // 获取失败时继续使用缓存数据，不阻塞编辑
      }
      const titles = ['编辑合作公司', '编辑工人', '编辑工序模板'];
      let form;
      if (this.data.currentTab === 0) form = { name: item.name, contact: item.contact || '', phone: item.phone || '' };
      else if (this.data.currentTab === 1) form = { name: item.name, hireDate: dbUtils.formatDate(item.hireDate) };
      else {
        const raw = Array.isArray(item.processes) ? item.processes : [];
        // 兼容旧数据：将 string[] 升级为对象格式；_k 供 wx:key 使用（存库前在 save() 中剥离）
        const processes = raw.map((p, idx) => {
          if (typeof p === 'string') return { name: p, type: 'piece', _k: idx };
          return { name: p.name, type: p.type || 'piece', _k: idx };
        });
        this._procSeq = processes.length;
        form = { templateName: item.templateName, processes, processDraft: '' };
      }
      this.editingVersion = Number(item._version || 0);
      this.setData({ showEditor: true, editorClosing: false, editingId: id, editorTitle: titles[this.data.currentTab], form });
    },
    // 关闭弹窗：先播放反向动画，再移除节点
    closeEditor() {
      if (this.data.editorClosing) return;
      this.setData({ editorClosing: true });
      setTimeout(() => {
        this.setData({ showEditor: false, editorClosing: false, editingId: '' });
      }, 220);
    },

    // ── 设置菜单（⚙）：撤销记录入口 ──
    openSettings() {
      this.setData({ showSettings: true, settingsClosing: false });
    },
    closeSettings() {
      if (this.data.settingsClosing) return;
      this.setData({ settingsClosing: true });
      setTimeout(() => {
        this.setData({ showSettings: false, settingsClosing: false });
      }, 220);
    },
    openRevokeLogs() {
      this.setData({ showSettings: false, settingsClosing: false });
      wx.navigateTo({ url: '/pages/revoke-logs/revoke-logs' });
    },
    openPrintGuide() {
      this.setData({ showSettings: false, settingsClosing: false });
      wx.navigateTo({ url: '/pages/print-guide/print-guide' });
    },
    // ── 设置菜单：AI 助手（已是第 4 个 tab，用 switchTab 跳转）──
    openAiHub() {
      this.setData({ showSettings: false, settingsClosing: false });
      ocrAi.refreshAiConfig(); // 预热配置缓存（AI tab onShow 会再拉一次最新）
      wx.switchTab({ url: '/pages/ai-hub/ai-hub' });
    },
    inputForm(e) { this.setData({ [`form.${e.currentTarget.dataset.key}`]: e.detail.value }); },
    // 阻止事件冒泡（弹窗内容区使用，避免点击输入框时冒泡到遮罩触发关闭）
    stopPropagation() {},
    pickHireDate(e) { this.setData({ 'form.hireDate': e.detail.value }); },
    addProcess() {
      const name = (this.data.form.processDraft || '').trim();
      if (!name) { wx.showToast({ title: '请输入工序名称', icon: 'none' }); return; }
      const processes = Array.isArray(this.data.form.processes) ? this.data.form.processes : [];
      if (processes.some(p => (typeof p === 'object' ? p.name : p) === name)) { wx.showToast({ title: '该工序已添加', icon: 'none' }); return; }
      this._procSeq = (this._procSeq || 0) + 1;
      this.setData({ 'form.processes': [...processes, { name, type: 'piece', _k: this._procSeq }], 'form.processDraft': '' });
    },
    // 切换工序类型：计件/计时
    switchProcessType(e) {
      const index = Number(e.currentTarget.dataset.index);
      const processes = [...this.data.form.processes];
      const proc = { ...processes[index] };
      proc.type = proc.type === 'time' ? 'piece' : 'time';
      processes[index] = proc;
      this.setData({ 'form.processes': processes });
    },
    removeProcess(e) {
      const index = Number(e.currentTarget.dataset.index);
      this.setData({ 'form.processes': this.data.form.processes.filter((_, i) => i !== index) });
    },
    // ── 删除基础资料（公司/工人/模板）：二次确认 → 云函数校验引用依赖 → 删除/提示 ──
    deleteItem(e) {
      const id = e.currentTarget.dataset.id;
      if (!id) return;
      const lists = [this.data.companies, this.data.workers, this.data.templates];
      const item = lists[this.data.currentTab].find(x => x._id === id);
      // 列表刚被刷新时 dataset.id 可能已过期，找不到记录就不发起删除（避免误删与"删除「」"弹窗）
      if (!item) return;
      const name = item.name || item.templateName || '';
      const actions = ['deleteCompany', 'deleteWorker', 'deleteTemplate'];
      const action = actions[this.data.currentTab];
      wx.showModal({
        title: '确认删除',
        content: `确认删除「${name}」吗？`,
        confirmText: '确认',
        cancelText: '取消',
        confirmColor: '#E05252',
        success: async r => {
          if (!r.confirm) return;
          wx.showLoading({ title: '删除中' });
          try {
            const res = await wx.cloud.callFunction({ name: 'masterDataService', data: { action, id } });
            const result = res.result || {};
            if (result.success === false) {
              wx.hideLoading();
              wx.showModal({ title: '无法删除', content: result.message || '该记录还有关联数据，无法删除', showCancel: false });
              return;
            }
            // 先关 loading 再弹 toast：两者共用原生实例，hideLoading 会把 toast 一起关掉
            wx.hideLoading();
            wx.showToast({ title: '删除成功' });
            dbUtils.notifyDataChanged('master');
            await this.loadAll(true);
            try { wx.removeStorageSync('needRefreshMaster'); } catch (e) {}
          } catch (err) {
            wx.hideLoading();
            console.error('[master-data] 删除失败', err);
            wx.showToast({ title: '删除失败，请重试', icon: 'none' });
          }
        }
      });
    },

    async save() {
      const f = this.data.form;
      let collection, data;
      if (this.data.currentTab === 0) {
        if (!f.name || !f.name.trim()) return toast('请输入公司名称');
        collection = 'companies'; data = { name: f.name.trim(), contact: (f.contact || '').trim(), phone: (f.phone || '').trim() };
      } else if (this.data.currentTab === 1) {
        if (!f.name || !f.name.trim()) return toast('请输入工人姓名');
        collection = 'workers';
        const isEditNow = !!this.data.editingId;
        data = { name: f.name.trim() };
        if (!isEditNow) data.jobNumber = '';
        // 入职日期：必须使用弹窗回显/用户选择的值，禁止用当天日期覆盖
        if (f.hireDate) {
          data.hireDate = parseLocalDate(f.hireDate);
        } else if (!isEditNow) {
          data.hireDate = new Date(); // 仅新建时默认今天
        }
        // 编辑时若 hireDate 为空，不更新该字段，保留数据库原始值
      } else {
        if (!f.templateName || !f.templateName.trim()) return toast('请输入模板名称');
        // 剥掉 _k（wx:key 专用字段）再存库，避免污染 template_library
        const processes = (Array.isArray(f.processes) ? f.processes : []).map(p => (
          typeof p === 'string' ? { name: p, type: 'piece' } : { name: p.name, type: p.type || 'piece' }
        ));
        if (!processes.length) return toast('请至少添加一道工序');
        collection = 'template_library'; data = { templateName: f.templateName.trim(), processes };
      }
      const isEdit = !!this.data.editingId;
      // 防重复提交：showLoading 默认不挡点击，双击会创建两条同名记录
      if (this._saving) return;
      this._saving = true;
      try {
        wx.showLoading({ title: '保存中', mask: true });
        if (isEdit) {
          await dbUtils.updateWithVersion(collection, this.data.editingId, this.editingVersion || 0, data);
        } else {
          await dbUtils.addDocument(collection, data);
        }
        this.setData({ showEditor: false, editorClosing: false, editingId: '' });
        this.editingVersion = 0;
        wx.hideLoading();
        wx.showToast({ title: isEdit ? '修改成功' : '创建成功' });
        dbUtils.notifyDataChanged('master');
        await this.loadAll(true);
        // 当前组件已刷新，撤掉 master 标志，避免下次进入重复刷新；
        // 首页/报表的标志保留，等切到对应页时由其自行刷新
        try { wx.removeStorageSync('needRefreshMaster'); } catch (e) {}
      } catch (e) {
        wx.hideLoading();
        console.error('[master-data] 保存失败', e);
        if (dbUtils.isConflict(e)) {
          wx.showModal({ title: '保存冲突', content: '该记录刚刚被其他管理员修改过。为避免覆盖，请关闭弹窗后重新打开编辑。', showCancel: false });
        } else {
          const msg = String(e?.errMsg || e?.message || '未知错误');
          wx.showModal({ title: '保存失败', content: msg.slice(0, 300), showCancel: false });
        }
      } finally { this._saving = false; }
    }
  }
});

function toast(title) { wx.showToast({ title, icon: 'none' }); }
// 将 "YYYY-MM-DD" 解析为本地日期，避免 new Date(str) 按 UTC 解析造成时区偏移
function parseLocalDate(str) {
  const parts = String(str).split('-').map(Number);
  if (parts.length !== 3 || parts.some(isNaN)) return new Date(str);
  return new Date(parts[0], parts[1] - 1, parts[2]);
}