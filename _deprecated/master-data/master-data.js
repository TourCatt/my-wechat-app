const app = getApp();
const dbUtils = require('../../数据库工具类');

Page({
  data: {
    currentTab: 0,
    companies: [], workers: [], templates: [],
    showEditor: false, editorClosing: false, editorTitle: '', editingId: '', isEmpty: true,
    form: { name: '', contact: '', phone: '', hireDate: '', templateName: '', processes: [], processDraft: '' },
    // Tab 底部指示条位置（px，由 measureTabs 计算，宽度跟随文字自适应）
    indicatorLeft: 0, indicatorWidth: 0, indicatorReady: false,
    // 键盘高度（用于弹窗输入框防遮挡）
    keyboardHeight: 0
  },
  onLoad(options) {
    const tab = Number(options.tab);
    if ([0, 1, 2].includes(tab)) this.setData({ currentTab: tab });
    this.openAfterLoad = options.create === '1';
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
  onShow() {
    const request = wx.getStorageSync('masterDataRequest');
    if (request) {
      wx.removeStorageSync('masterDataRequest');
      this.setData({ currentTab: request.tab });
      this.openAfterLoad = request.create;
    }
    this.loadAll();
  },
  onReady() {
    this.measureTabs();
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
        getAll(db.collection('companies').orderBy('name', 'asc')),
        getAll(db.collection('workers').orderBy('name', 'asc')),
        getAll(db.collection('template_library').orderBy('templateName', 'asc'))
      ]);
      this.setData({
        companies: companies.data || [],
        workers: (workers.data || []).map(x => ({ ...x, hireDateText: formatDate(x.hireDate) })),
        templates: templates.data || []
      }, () => {
        this.refreshEmpty();
        if (this.openAfterLoad) { this.openAfterLoad = false; this.openCreate(); }
      });
    } catch (e) { wx.showToast({ title: '基础资料加载失败', icon: 'none' }); }
  },
  switchTab(e) {
    const tab = Number(e.currentTarget.dataset.tab);
    if (tab === this.data.currentTab) return;
    this.setData({ currentTab: tab }, () => {
      this._moveIndicator(tab);
      this.refreshEmpty();
    });
  },
  refreshEmpty() { this.setData({ isEmpty: ![this.data.companies, this.data.workers, this.data.templates][this.data.currentTab].length }); },
  openCreate() {
    const titles = ['新建合作公司', '新建工人', '新建工序模板'];
    this.setData({
      showEditor: true, editorClosing: false, editingId: '', editorTitle: titles[this.data.currentTab],
      form: { name: '', contact: '', phone: '', hireDate: formatDate(new Date()), templateName: '', processes: [], processDraft: '' }
    });
  },
  openEdit(e) {
    const id = e.currentTarget.dataset.id;
    const item = [this.data.companies, this.data.workers, this.data.templates][this.data.currentTab].find(x => x._id === id);
    if (!item) return;
    const titles = ['编辑合作公司', '编辑工人', '编辑工序模板'];
    let form;
    if (this.data.currentTab === 0) form = { name: item.name, contact: item.contact || '', phone: item.phone || '' };
    else if (this.data.currentTab === 1) form = { name: item.name, hireDate: formatDate(item.hireDate) };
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
  preventMove() {},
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
});

function toast(title) { wx.showToast({ title, icon: 'none' }); }
// 将 "YYYY-MM-DD" 解析为本地日期，避免 new Date(str) 按 UTC 解析造成时区偏移
function parseLocalDate(str) {
  const parts = String(str).split('-').map(Number);
  if (parts.length !== 3 || parts.some(isNaN)) return new Date(str);
  return new Date(parts[0], parts[1] - 1, parts[2]);
}
function formatDate(value) { const d = new Date(value); return Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
// 客户端 get() 单次默认最多 20 条，分页拉全量
async function getAll(query) {
  const all = [];
  let skip = 0;
  while (true) {
    const page = await query.skip(skip).limit(100).get();
    all.push(...page.data);
    if (page.data.length < 100) break;
    skip += 100;
  }
  return { data: all };
}
