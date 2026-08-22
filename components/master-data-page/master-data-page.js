const app = getApp();
const dbUtils = require('../../数据库工具类');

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
      if (wx.onKeyboardHeightChange) {
        this._keyboardListener = wx.onKeyboardHeightChange(res => {
          this.setData({ keyboardHeight: res.height || 0 });
        });
      }
    },
    detached() {
      // 取消键盘监听
      if (this._keyboardListener && this._keyboardListener.stop) {
        this._keyboardListener.stop();
      }
    }
  },

  observers: {
    // 滑动/点击切换进入本 Tab 时加载数据
    active(v) {
      if (v) this.onActivate();
    }
  },

  methods: {
    // 进入本页：处理跳转请求 + 测量指示条 + 加载数据（带节流，避免初始时与宿主 onShow 重复加载）
    onActivate() {
      const now = Date.now();
      if (now - (this._lastLoad || 0) < 800) return;
      this._lastLoad = now;
      this._handleStorageRequest();
      this.measureTabs();
      this.loadAll();
      // 骨架屏懒加载：首次激活时延迟 200ms 渲染真实内容，先显示骨架屏避免卡顿
      if (!this.data.contentReady) {
        setTimeout(() => {
          this.setData({ contentReady: true });
        }, 200);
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

    // 下拉刷新 / 宿主页面刷新入口
    refresh() {
      this._handleStorageRequest();
      return this.loadAll();
    },

    // 下拉刷新（scroll-view refresher）
    async onPullRefresh() {
      this.setData({ refreshing: true });
      await this.refresh();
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
        if (!tabsRect || !textRects.length) return;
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

    async loadAll() {
      try {
        const db = app.globalData.db || wx.cloud.database();
        const [companies, workers, templates] = await Promise.all([
          dbUtils.getAll(db.collection('companies').orderBy('name', 'asc')),
          dbUtils.getAll(db.collection('workers').orderBy('name', 'asc')),
          dbUtils.getAll(db.collection('template_library').orderBy('templateName', 'asc'))
        ]);
        const monthOf = (date) => {
          const d = new Date(date);
          return Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        };
        this.setData({
          companies: (companies.data || []).map(x => ({ ...x, searchText: x.name, monthKey: monthOf(x.createdAt) })),
          workers: (workers.data || []).map(x => ({ ...x, hireDateText: dbUtils.formatDate(x.hireDate), searchText: x.name, monthKey: monthOf(x.hireDate) })),
          templates: (templates.data || []).map(x => ({ ...x, searchText: x.templateName, monthKey: monthOf(x.createdAt) }))
        }, () => {
          this._applySearch();
          if (this._pendingCreate) { this._pendingCreate = false; this.openCreate(); }
        });
      } catch (e) { wx.showToast({ title: '基础资料加载失败', icon: 'none' }); }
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
      const titles = ['新建合作公司', '新建工人', '新建工序模板'];
      this.setData({
        showEditor: true, editorClosing: false, editingId: '', editorTitle: titles[this.data.currentTab],
        form: { name: '', contact: '', phone: '', hireDate: dbUtils.formatDate(new Date()), templateName: '', processes: [], processDraft: '' }
      });
    },
    openEdit(e) {
      const id = e.currentTarget.dataset.id;
      const item = [this.data.companies, this.data.workers, this.data.templates][this.data.currentTab].find(x => x._id === id);
      if (!item) return;
      const titles = ['编辑合作公司', '编辑工人', '编辑工序模板'];
      let form;
      if (this.data.currentTab === 0) form = { name: item.name, contact: item.contact || '', phone: item.phone || '' };
      else if (this.data.currentTab === 1) form = { name: item.name, hireDate: dbUtils.formatDate(item.hireDate) };
      else form = { templateName: item.templateName, processes: Array.isArray(item.processes) ? [...item.processes] : [], processDraft: '' };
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
    inputForm(e) { this.setData({ [`form.${e.currentTarget.dataset.key}`]: e.detail.value }); },
    pickHireDate(e) { this.setData({ 'form.hireDate': e.detail.value }); },
    addProcess() {
      const name = (this.data.form.processDraft || '').trim();
      if (!name) { wx.showToast({ title: '请输入工序名称', icon: 'none' }); return; }
      const processes = Array.isArray(this.data.form.processes) ? this.data.form.processes : [];
      if (processes.includes(name)) { wx.showToast({ title: '该工序已添加', icon: 'none' }); return; }
      this.setData({ 'form.processes': [...processes, name], 'form.processDraft': '' });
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
      const name = item ? (item.name || item.templateName) : '';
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
              wx.showModal({ title: '无法删除', content: result.message || '该记录还有关联数据，无法删除', showCancel: false });
              return;
            }
            wx.showToast({ title: '删除成功' });
            await this.loadAll();
          } catch (err) {
            console.error('[master-data] 删除失败', err);
            wx.showToast({ title: '删除失败，请重试', icon: 'none' });
          } finally {
            wx.hideLoading();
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
        const processes = Array.isArray(f.processes) ? [...f.processes] : [];
        if (!processes.length) return toast('请至少添加一道工序');
        collection = 'template_library'; data = { templateName: f.templateName.trim(), processes };
      }
      const isEdit = !!this.data.editingId;
      try {
        wx.showLoading({ title: '保存中' });
        if (isEdit) {
          await dbUtils.updateWithVersion(collection, this.data.editingId, this.editingVersion || 0, data);
        } else {
          await dbUtils.addDocument(collection, data);
        }
        this.setData({ showEditor: false, editorClosing: false, editingId: '' });
        this.editingVersion = 0;
        wx.showToast({ title: isEdit ? '修改成功' : '创建成功' });
        await this.loadAll();
      } catch (e) {
        console.error('[master-data] 保存失败', e);
        const msg = String(e?.errMsg || e?.message || '未知错误');
        wx.showModal({ title: '保存失败', content: msg.slice(0, 300), showCancel: false });
      } finally { wx.hideLoading(); }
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