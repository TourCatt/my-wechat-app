// AI 工作台（第 4 个 tab）：所有 AI 能力只在这一页发生，现有页面与手动流程零依赖本页。
// 能力：本月解读 / 问一问 / 录错提醒（零写库，数据由客户端传入 monthlySummary 只读结果）；
//       一句话记工（AI 拆票 → 确认闸门 → 逐条走现有 workDetailService.add 原路径）；
//       模型配置（直连/云函数/自定义供应商）收进可折叠区。
const ocrAi = require('../../utils/ocr-ai.js');
const dbUtils = require('../../数据库工具类');
const { withTimeout } = require('../../utils/image-process.js');

const TAB_INDEX = 2; // 本页在自定义 tab 栏中的序号（生产单0 / 汇总报表1 / AI2 / 基础资料3）

// 会话 id（前端生成，传给 aiService 做会话记忆的隔离键；下拉刷新时更换）
function newSessionId() {
  return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

Page({
  data: {
    // ── 状态与配置（可折叠区）──
    statusMode: '读取中...',
    directActive: false,
    configOpen: false,
    testing: false,
    testResult: null,
    providers: [],            // 直连服务商卡片（预置 + 自定义合并渲染）
    serverReady: false,
    serverEnabled: false,
    serverStatusText: '',
    serverModels: [],
    serverCustom: [],
    mode: '',                 // 全页唯一"当前"：direct | server（点哪条路线的模型，哪条生效）
    groupModel: null,         // 团队统一模型（管理员在服务端设置，全员自动跟随）
    groupModelLabel: '',
    savingModel: false,
    serverKeys: {},
    isAdmin: true,
    cloudKeys: { zhipu: '', aliyun: '', deepseek: '' },
    savingKeys: false,
    storedKey: '',
    storedProvider: '',
    showFetchModal: false,
    fetchMode: '',
    fetchProvider: '',
    fetchProviderLabel: '',
    fetchList: [],
    checkedCount: 0,
    customProviders: [],
    showProviderModal: false,
    providerForm: { id: '', name: '', baseUrl: '', apiKey: '' },
    keyVisible: {},
    // ── 数据问答（chat 流：insight/ask/anomaly 三模式统一收口成对话气泡）──
    month: '',
    range: 'current',          // 数据范围：current=本月 | prev=上月 | all=全部月份
    messages: [],
    chatLoading: false,
    chatScrollInto: '',
    sessionId: '',
    input: '',
    workOpen: false,
    // ── 能力二：一句话记工 / 一句话开工 ──
    orders: [],
    orderIndex: -1,
    ordersLoading: false,
    workers: [],
    workerNames: [],
    companyOptions: [],
    templates: [],
    ticketText: '',
    parseLoading: false,
    ticketDrafts: [],
    saving: false,
    // 一句话开工的多单草稿：每项独立可编辑，互不干扰
    // { order:{companyName,styleNumber,colors}, colors:[], styleNumberInput:'', companyPickIndex:-1, templatePickIndex:-1 }
    // 旧版是单值 planOrder/planColors/…，多单场景会把第 2 张以后的单静默丢掉，故整体改为数组
    planOrders: [],
    planOrderCount: 0,      // 本次一句话拆出几张新单（= planOrders.length，供保存工票前拦归属不清的行）
    planOrderLabels: [],    // 每张新单的显示名（款号，空则"第 N 张"），供工票"归属单"下拉用
    ticketColorOptions: [],
    ticketProcessOptions: [],
    ticketsNeedOrder: false
  },

  onLoad() {
    this._keyInputs = {};
    const d = new Date();
    const m = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    this.setData({
      month: m,
      sessionId: newSessionId(),
      messages: [{
        role: 'ai',
        text: '你好！我是你的记工数据助手 🙋\n初始数据范围：本月（' + m + '），可随时切到上月/全部月份。\n直接问我，或点下面的快捷问题，例如："总结一下数据""李四做了多少件""有没有录错的"。'
      }]
    });
  },

  onShow() {
    // 对齐自定义 tab 选中态；消费跨页点击意图（home 页依赖它对齐 swiper，本页无 swiper 只需清除）
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: TAB_INDEX });
    }
    if (getApp() && getApp().globalData) getApp().globalData.pendingTabIndex = undefined;
    this.refreshAll();
    this.loadOrders(); // 一句话记工的单子选择（静默，失败不影响其他能力）
  },

  // ===== 状态与模型配置（折叠区） =====
  toggleConfig() {
    this.setData({ configOpen: !this.data.configOpen });
  },

  toggleWork() {
    this.setData({ workOpen: !this.data.workOpen });
  },

  async refreshAll() {
    ocrAi.refreshAiConfig(); // 同步拍照识别页用的缓存
    const serverCfg = await ocrAi.fetchServerConfig();
    const direct = ocrAi.getDirectLlmCfg();
    const rt = ocrAi.getAiRuntime();
    const serverModels = (serverCfg && serverCfg.models) || [];
    const storedKey = ocrAi.getStoredModelKey();
    const customModels = ocrAi.getCustomModels(false);
    const mode = ocrAi.getAiMode(); // 必须在所有卡片构建之前声明（行内引用）

    const fixedCards = Object.keys(ocrAi.DIRECT_ENDPOINTS).map(p => {
      const key = (direct && direct.keys[p]) || '';
      const regModels = ocrAi.DIRECT_MODELS.filter(m => m.provider === p);
      const customs = customModels.filter(x => x.provider === p);
      return {
        provider: p,
        label: ocrAi.PROVIDER_LABELS[p] || p,
        baseUrl: ocrAi.DIRECT_ENDPOINTS[p].baseUrl,
        key: key,
        hasKey: !!key,
        isCustom: false,
        models: regModels.map(m => ({
          key: m.key,
          label: m.label,
          vision: !!m.vision,
          selected: !!(mode === 'direct' && direct && direct.modelKey === m.key),
          usable: !!key,
          custom: false
        })).concat(customs.map(x => ({
          key: x.id,
          label: x.id,
          vision: false,
          selected: !!(mode === 'direct' && direct && direct.modelKey === x.id && direct.modelProvider === p),
          usable: !!key,
          custom: true
        })))
      };
    });
    const customProviders = ocrAi.getCustomProviders();
    const customCards = customProviders.map(cp => ({
      provider: cp.id,
      label: cp.name,
      baseUrl: cp.baseUrl,
      key: cp.apiKey ? '已配置' : '',
      hasKey: true,
      isCustom: true,
      models: customModels.filter(x => x.provider === cp.id).map(x => ({
        key: x.id,
        label: x.id,
        selected: !!(mode === 'direct' && direct && direct.modelKey === x.id && direct.modelProvider === cp.id),
        usable: true,
        custom: true
      }))
    }));

    let statusMode;
    const gm = (serverCfg && serverCfg.groupModel) || null;
    let groupModelLabel = '';
    if (gm) {
      const hit = serverModels.find(x => x.key === gm.modelKey);
      groupModelLabel = hit ? hit.label : ((gm.provider ? gm.provider + ' · ' : '') + gm.modelKey);
      statusMode = '🔒 团队统一 · ' + groupModelLabel + '（全员生效）';
    } else if (rt && rt.direct) {
      statusMode = '本机直连 · ' + ocrAi.directModelLabel(rt.modelKey);
    } else if (rt) {
      const hit = serverModels.find(m => m.key === rt.modelKey) || {};
      statusMode = '云函数 · ' + (hit.label || rt.modelKey);
    } else if (serverCfg && serverCfg.aiEnabled && !serverModels.length) {
      statusMode = '未开启：云函数已连通但未配置任何模型密钥（去云开发控制台配环境变量）';
    } else if (serverCfg && serverCfg.aiEnabled) {
      statusMode = '未开启：在下方任一服务商粘贴 Key（直连）';
    } else if (serverCfg) {
      statusMode = '未开启：可在下方粘贴 Key 走直连（不受总开关影响）；或开启云函数总开关';
    } else {
      statusMode = '未开启：在下方任一服务商粘贴 Key（直连），或部署 aiService（云函数）';
    }

    let serverStatusText;
    if (!serverCfg) {
      serverStatusText = '未部署或未连通';
    } else if (rt && rt.direct) {
      serverStatusText = '备用（当前正使用本机直连）· ' + (serverCfg.aiEnabled ? '总开关已开启' : '总开关未开启（默认安全态）');
    } else if (serverCfg.aiEnabled) {
      serverStatusText = '已连通，总开关已开启';
    } else {
      serverStatusText = '已连通，总开关未开启（默认安全态）。启用云函数模式：把云函数 index.js 顶部 AI_ENABLED 改为 true 后重新部署';
    }

    this.setData({
      statusMode,
      providers: fixedCards.concat(customCards),
      customProviders: customProviders,
      directActive: !!(rt && rt.direct),
      mode: mode,
      serverReady: !!serverCfg,
      serverEnabled: !!(serverCfg && serverCfg.aiEnabled),
      serverStatusText,
      serverModels,
      serverCustom: ocrAi.getCustomModels(true),
      groupModel: gm,
      groupModelLabel: groupModelLabel,
      serverKeys: (serverCfg && serverCfg.serverKeys) || {},
      isAdmin: !!(serverCfg && serverCfg.isAdmin),
      storedKey,
      storedProvider: ocrAi.getStoredModelMeta().provider
    });
  },

  onKeyInput(e) {
    const pv = e.currentTarget.dataset.pv;
    this._keyInputs = this._keyInputs || {};
    this._keyInputs[pv] = e.detail.value;
  },

  // Key 查看/复制：存过的 Key 随时能调出来，不用去服务商后台重新生成
  toggleKeyVisibility(e) {
    const pv = e.currentTarget.dataset.pv;
    const map = Object.assign({}, this.data.keyVisible);
    map[pv] = !map[pv];
    this.setData({ keyVisible: map });
  },

  copyProviderKey(e) {
    const pv = e.currentTarget.dataset.pv;
    const direct = ocrAi.getDirectLlmCfg();
    const key = (direct && direct.keys[pv]) || '';
    if (!key) { wx.showToast({ title: '该服务商还没有保存 Key', icon: 'none' }); return; }
    wx.setClipboardData({ data: key, success: () => wx.showToast({ title: 'Key 已复制', icon: 'success' }) });
  },

  saveKey(e) {
    const pv = e.currentTarget.dataset.pv;
    const has = this._keyInputs && this._keyInputs[pv] !== undefined;
    const val = String(has ? this._keyInputs[pv] : '').trim();
    if (!val) {
      wx.showModal({
        title: '清除 Key',
        content: '输入框为空，保存将清除该服务商已保存的 Key，确定吗？',
        success: r => {
          if (!r.confirm) return;
          ocrAi.setDirectKey(pv, '');
          this._keyInputs = {};
          this.refreshAll();
          wx.showToast({ title: '已清除', icon: 'success' });
        }
      });
      return;
    }
    if (!ocrAi.setDirectKey(pv, val)) {
      wx.showModal({ title: 'Key 格式无效', content: '应为 16 位以上的字母/数字/短横线/下划线/点组合，请检查后重新粘贴。', showCancel: false });
      return;
    }
    const direct = ocrAi.getDirectLlmCfg();
    if (!direct || !direct.modelKey) {
      const first = ocrAi.DIRECT_MODELS.find(m => m.provider === pv);
      if (first) ocrAi.setDirectModel(first.key);
    }
    if (ocrAi.getAiMode() === '') ocrAi.setAiMode('direct'); // 首次配置：直连成为当前
    this._keyInputs = {};
    this.refreshAll();
    wx.showToast({ title: 'Key 已保存（仅本机）', icon: 'success' });
  },

  tapDirectModel(e) {
    const pv = e.currentTarget.dataset.pv;
    const key = e.currentTarget.dataset.key;
    const custom = e.currentTarget.dataset.custom === '1';
    const direct = ocrAi.getDirectLlmCfg();
    if (!direct || !direct.keys[pv]) {
      if (!ocrAi.getCustomProviders().some(x => x.id === pv)) {
        wx.showToast({ title: '请先保存该服务商的 API Key', icon: 'none' });
        return;
      }
    }
    const reg = ocrAi.DIRECT_MODELS.find(m => m.key === key);
    const label = custom ? key : ocrAi.directModelLabel(key);
    this.selectModelRow('direct', key, custom ? pv : '', custom ? false : !!(reg && reg.vision), label);
  },

  // ===== 自定义供应商 =====
  openProviderModal(e) {
    const id = (e && e.currentTarget && e.currentTarget.dataset.id) || '';
    const cur = ocrAi.getCustomProviders().find(x => x.id === id) || { id: '', name: '', baseUrl: '', apiKey: '' };
    this.setData({ showProviderModal: true, providerForm: { id: cur.id, name: cur.name, baseUrl: cur.baseUrl, apiKey: cur.apiKey } });
  },

  closeProviderModal() {
    this.setData({ showProviderModal: false });
  },

  onProviderInput(e) {
    const field = e.currentTarget.dataset.field;
    const form = Object.assign({}, this.data.providerForm);
    form[field] = e.detail.value;
    this.setData({ providerForm: form });
  },

  saveProvider() {
    const f = this.data.providerForm;
    const saved = ocrAi.saveCustomProvider(f);
    if (!saved) {
      wx.showModal({
        title: '保存失败',
        content: '请检查：名称非空；Base URL 以 https:// 开头且无空格；API Key 为 16 位以上字母数字组合；自定义供应商最多 5 个。',
        showCancel: false
      });
      return;
    }
    this.setData({ showProviderModal: false });
    this.refreshAll();
    wx.showToast({ title: '已保存（仅本机）', icon: 'success' });
  },

  removeProvider(e) {
    const id = e.currentTarget.dataset.id;
    const cur = ocrAi.getCustomProviders().find(x => x.id === id) || {};
    wx.showModal({
      title: '删除自定义供应商',
      content: (cur.name || id) + ' 及其 Key 将从本机删除。',
      success: r => {
        if (!r.confirm) return;
        ocrAi.removeCustomProvider(id);
        const direct = ocrAi.getDirectLlmCfg();
        if (direct && direct.modelProvider === id) ocrAi.clearDirectModelSelection();
        this.refreshAll();
      }
    });
  },

  // ===== 获取可用模型（预置与自定义供应商共用） =====
  async tapFetchModels(e) {
    const pv = e.currentTarget.dataset.pv;
    if (this.data.fetching) return;
    const direct = ocrAi.getDirectLlmCfg();
    const apiKey = (direct && direct.keys[pv]) || (ocrAi.getCustomProviders().find(x => x.id === pv) || {}).apiKey || '';
    if (!apiKey) {
      wx.showToast({ title: '请先保存该服务商的 API Key', icon: 'none' });
      return;
    }
    this.setData({ fetching: true });
    const r = await ocrAi.fetchProviderModels(pv, apiKey);
    this.setData({ fetching: false });
    if (!r.ok) {
      wx.showModal({ title: '获取失败', content: r.error, showCancel: false });
      return;
    }
    const label = (ocrAi.PROVIDER_LABELS[pv] || (ocrAi.getCustomProviders().find(x => x.id === pv) || {}).name || pv);
    this.setData({
      showFetchModal: true,
      fetchMode: 'direct',
      fetchProvider: pv,
      fetchProviderLabel: label,
      fetchList: r.ids.map(id => ({ id: id, checked: false })),
      checkedCount: 0
    });
  },

  tapFetchServerModels() {
    if (this.data.fetching) return;
    const groups = ocrAi.groupModelsByProvider(ocrAi.DIRECT_MODELS);
    const itemList = groups.map(g => g.label).slice(0, 6);
    wx.showActionSheet({
      itemList: itemList,
      success: async r => {
        const g = groups[r.tapIndex];
        if (!g) return;
        this.setData({ fetching: true });
        const res = await ocrAi.fetchServerModels(g.provider);
        this.setData({ fetching: false });
        if (!res.ok) {
          wx.showModal({ title: '获取失败', content: res.error, showCancel: false });
          return;
        }
        this.setData({
          showFetchModal: true,
          fetchMode: 'server',
          fetchProvider: g.provider,
          fetchProviderLabel: g.label,
          fetchList: res.ids.map(id => ({ id: id, checked: false })),
          checkedCount: 0
        });
      }
    });
  },

  toggleFetchItem(e) {
    const i = Number(e.currentTarget.dataset.index);
    const list = this.data.fetchList.slice();
    if (!list[i]) return;
    list[i].checked = !list[i].checked;
    this.setData({ fetchList: list, checkedCount: list.filter(x => x.checked).length });
  },

  closeFetchModal() {
    this.setData({ showFetchModal: false, fetchList: [], checkedCount: 0 });
  },

  // 移除已添加的自定义模型（正在使用的会一并清除当前选择）
  tapCustomRemove(e) {
    const id = e.currentTarget.dataset.id;
    const provider = e.currentTarget.dataset.provider;
    const mode = e.currentTarget.dataset.mode; // direct | server
    wx.showModal({
      title: '移除自定义模型',
      content: id + ' 将从列表移除（不影响已保存的 API Key）',
      success: r => {
        if (!r.confirm) return;
        ocrAi.removeCustomModel(mode === 'server', id, provider);
        if (mode === 'server') {
          if (ocrAi.getStoredModelKey() === id && ocrAi.getStoredModelMeta().provider === provider) ocrAi.setStoredModelKey('');
        } else {
          const direct = ocrAi.getDirectLlmCfg();
          if (direct && direct.modelKey === id && direct.modelProvider === provider) ocrAi.clearDirectModelSelection();
        }
        this.refreshAll();
      }
    });
  },

  confirmAddModels() {
    const checked = this.data.fetchList.filter(x => x.checked);
    if (!checked.length) {
      wx.showToast({ title: '请先勾选要添加的模型', icon: 'none' });
      return;
    }
    const added = ocrAi.addCustomModels(this.data.fetchMode === 'server', this.data.fetchProvider, checked.map(x => x.id));
    if (added > 0) {
      if (this.data.fetchMode === 'server') {
        if (!ocrAi.getStoredModelKey()) ocrAi.setStoredModelKey(checked[0].id, this.data.fetchProvider, false);
        ocrAi.setAiMode('server');
      } else {
        const direct = ocrAi.getDirectLlmCfg();
        if (!direct || !direct.modelKey) ocrAi.setDirectModel(checked[0].id, this.data.fetchProvider);
        ocrAi.setAiMode('direct');
      }
    }
    this.closeFetchModal();
    this.refreshAll();
    wx.showToast({ title: added > 0 ? '已添加 ' + added + ' 个模型' : '这些模型已在列表里', icon: 'none' });
  },

  tapServerModel(e) {
    if (!this.data.serverEnabled) {
      wx.showModal({ title: '云函数总开关未开启', content: '启用云函数模式：把云函数 index.js 顶部 AI_ENABLED 改为 true 后重新部署。', showCancel: false });
      return;
    }
    const m = this.data.serverModels.find(x => x.key === e.currentTarget.dataset.key);
    if (!m) return;
    this.selectModelRow('server', m.key, '', !!m.vision, m.label);
  },

  tapServerCustomModel(e) {
    if (!this.data.serverEnabled) {
      wx.showModal({ title: '云函数总开关未开启', content: '启用云函数模式：把云函数 index.js 顶部 AI_ENABLED 改为 true 后重新部署。', showCancel: false });
      return;
    }
    const id = e.currentTarget.dataset.key;
    const provider = e.currentTarget.dataset.provider;
    this.selectModelRow('server', id, provider, false, '自定义：' + id);
  },

  tapServerDefault() {
    if (!this.data.serverEnabled) {
      wx.showModal({ title: '云函数总开关未开启', content: '启用云函数模式：把云函数 index.js 顶部 AI_ENABLED 改为 true 后重新部署。', showCancel: false });
      return;
    }
    if (this.data.groupModel) {
      wx.showToast({ title: '团队统一模型生效中，此设置暂不起作用', icon: 'none' });
      return;
    }
    ocrAi.setStoredModelKey('');
    ocrAi.setAiMode('server');
    this.refreshAll();
    wx.showToast({ title: '已设为跟随云函数默认', icon: 'success' });
  },

  // ===== 模型选择统一收口：团队统一优先，其次询问"仅本机 / 全团队" =====
  selectModelRow(kind, modelKey, provider, vision, label) {
    if (this.data.groupModel) {
      if (!this.data.isAdmin) {
        wx.showToast({ title: '模型由管理员统一设置，全员跟随', icon: 'none' });
        return;
      }
      // 管理员在团队统一生效时点任意模型 = 更换团队统一
      this.saveGroupModel(modelKey, provider, vision, label);
      return;
    }
    if (!this.data.isAdmin) {
      if (this.applyLocalSelection(kind, modelKey, provider)) {
        wx.showToast({ title: '已切换（仅本机生效）', icon: 'none' });
      }
      return;
    }
    wx.showModal({
      title: '选择「' + label + '」',
      content: '「仅本机」= 只你这台手机用它；「全团队」= 三个人（包括爸妈）都自动换成它。',
      confirmText: '全团队',
      cancelText: '仅本机',
      success: r => {
        if (r.confirm) {
          this.saveGroupModel(modelKey, provider, vision, label);
        } else if (this.applyLocalSelection(kind, modelKey, provider)) {
          wx.showToast({ title: '已切换（仅本机生效）', icon: 'none' });
        }
      }
    });
  },

  applyLocalSelection(kind, modelKey, provider) {
    if (kind === 'direct') {
      if (!ocrAi.setDirectModel(modelKey, provider || '')) {
        wx.showToast({ title: '保存失败，请重试', icon: 'none' });
        return false;
      }
      ocrAi.setAiMode('direct');
    } else {
      ocrAi.setStoredModelKey(modelKey, provider || '', false);
      ocrAi.setAiMode('server');
    }
    this.refreshAll();
    return true;
  },

  async saveGroupModel(modelKey, provider, vision, label) {
    if (this.data.savingModel) return;
    this.setData({ savingModel: true });
    try {
      const result = await withTimeout(
        ocrAi.callAiService({ action: 'saveModelChoice', modelKey: modelKey, provider: provider || '', vision: !!vision }),
        30000, '保存设置'
      );
      if (!result.success) throw new Error(result.error || '保存失败');
      await this.refreshAll();
      wx.showToast({ title: '团队统一：' + label, icon: 'success' });
    } catch (e) {
      wx.showModal({ title: '设置失败', content: String((e && (e.message || e.errMsg)) || e).slice(0, 200), showCancel: false });
    } finally {
      this.setData({ savingModel: false });
    }
  },

  clearGroupModel() {
    if (!this.data.isAdmin) {
      wx.showToast({ title: '只有管理员可以解除', icon: 'none' });
      return;
    }
    wx.showModal({
      title: '解除团队统一',
      content: '解除后每个人按自己手机上的选择使用模型。',
      success: async r => {
        if (!r.confirm) return;
        try {
          const result = await withTimeout(ocrAi.callAiService({ action: 'saveModelChoice', clear: true }), 30000, '解除统一');
          if (!result.success) throw new Error(result.error || '操作失败');
          await this.refreshAll();
          wx.showToast({ title: '已解除团队统一', icon: 'success' });
        } catch (e) {
          wx.showModal({ title: '操作失败', content: String((e && (e.message || e.errMsg)) || e).slice(0, 200), showCancel: false });
        }
      }
    });
  },

  // ===== 云端钥匙串：Key 存服务端 app_config（客户端禁读写），清缓存/换手机都不丢，全员共用 =====
  onCloudKeyInput(e) {
    const k = e.currentTarget.dataset.k;
    const ck = Object.assign({}, this.data.cloudKeys);
    ck[k] = e.detail.value;
    this.setData({ cloudKeys: ck });
  },

  async saveCloudKeys() {
    if (this.data.savingKeys) return;
    if (!this.data.serverReady) {
      wx.showModal({ title: 'aiService 未连通', content: '云端钥匙串依赖 aiService 云函数，请先部署。', showCancel: false });
      return;
    }
    const ck = this.data.cloudKeys || {};
    const keys = {
      zhipu: String(ck.zhipu || '').trim(),
      aliyun: String(ck.aliyun || '').trim(),
      deepseek: String(ck.deepseek || '').trim()
    };
    if (!keys.zhipu && !keys.aliyun && !keys.deepseek) {
      wx.showToast({ title: '至少填一个 Key', icon: 'none' });
      return;
    }
    this.setData({ savingKeys: true });
    try {
      const result = await withTimeout(
        ocrAi.callAiService({ action: 'saveKeys', keys: keys }),
        30000, '云端保存'
      );
      if (!result.success) throw new Error(result.error || '保存失败');
      this.setData({ cloudKeys: { zhipu: '', aliyun: '', deepseek: '' } });
      await this.refreshAll();
      wx.showToast({ title: '已存到云端，全员可用', icon: 'success' });
    } catch (e) {
      wx.showModal({ title: '保存失败', content: String((e && (e.message || e.errMsg)) || e).slice(0, 200), showCancel: false });
    } finally {
      this.setData({ savingKeys: false });
    }
  },

  async testConnection() {
    if (this.data.testing) return;
    this.setData({ testing: true, testResult: null });
    const rt = ocrAi.getAiRuntime();
    let result;
    if (rt && rt.direct) {
      const r = await ocrAi.directTestConnection({ modelKey: rt.modelKey, provider: rt.modelProvider });
      result = r.ok
        ? { ok: true, text: '✓ 连通正常（' + r.ms + 'ms）· ' + (ocrAi.directModelLabel(rt.modelKey) === rt.modelKey ? rt.modelKey : ocrAi.directModelLabel(rt.modelKey)) + ' 实际调用成功' }
        : { ok: false, text: '✗ ' + r.error };
    } else if (rt) {
      // 云函数模式：真打一发当前模型，模型名/Key/额度问题当场暴露
      try {
        const ping = await withTimeout(
          ocrAi.callAiService({ action: 'ping', modelKey: rt.modelKey, provider: rt.modelProvider || '' }),
          45000, '模型测试'
        );
        if (!ping.success) throw new Error(ping.error || '测试失败');
        result = { ok: true, text: '✓ 连通正常（' + ping.data.ms + 'ms）· 模型「' + ping.data.model + '」实际调用成功，配置正确' };
      } catch (e) {
        result = { ok: false, text: '✗ ' + String((e && (e.message || e.errMsg)) || e).slice(0, 220) };
      }
    } else {
      const t0 = Date.now();
      const cfg = await ocrAi.fetchServerConfig();
      result = cfg
        ? { ok: true, text: '✓ aiService 连通（' + (Date.now() - t0) + 'ms），总开关' + (cfg.aiEnabled ? '已开启' : '未开启') + '；尚未选择模型，点下方模型行即可' }
        : { ok: false, text: '✗ aiService 未部署或网络失败（到云开发控制台检查部署与日志）' };
    }
    this.setData({ testing: false, testResult: result });
  },

  // ===== 能力公共：路由与数据 =====
  // AI 工作台能力统一路由到当前生效模型（直连=本机直调；云函数=aiService 代理）
  currentRoute() {
    const rt = ocrAi.getAiRuntime();
    if (!rt) return null;
    return { modelKey: rt.modelKey, provider: rt.modelProvider || '', vision: !!rt.vision, direct: !!rt.direct, apiKey: rt.apiKey || '' };
  },

  requireAi() {
    const route = this.currentRoute();
    if (!route) {
      wx.showModal({
        title: 'AI 未开启',
        content: '需满足其一：① 本机直连已配好 Key 并选好模型；② 已部署 aiService、总开关 AI_ENABLED=true 且本机选了模型。',
        showCancel: false
      });
      return null;
    }
    return route;
  },

  // 取某月汇总（复用 reports 页的内存缓存；未命中走同一个只读云函数调用）
  async loadMonthAggregates(month) {
    const cached = dbUtils.getMemCache('tab_summary_' + month);
    if (cached) return ocrAi.slimReportAggregates(cached);
    const response = await wx.cloud.callFunction({ name: 'monthlySummary', data: { month: month } });
    const result = (response && response.result) || {};
    dbUtils.setMemCache('tab_summary_' + month, result);
    return ocrAi.slimReportAggregates(result);
  },

  // 当前月份键 YYYY-MM（缓存键与月份过滤都用它，避免跨年同月相撞）
  _monthKey(offset) {
    const d = new Date();
    d.setDate(1);
    if (offset) d.setMonth(d.getMonth() + offset);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  },

  // 取最近 maxRows 条工票：按 skip 分页手动翻（每次 limit 必须 ≤20，小程序端上限），
  // 拿满即止，不做全表 count——"全部月份"只需填满明细池（200），没必要把整张表拖下来。
  async _fetchRecentTickets(makeQuery, maxRows) {
    const cap = Math.max(20, Math.floor(Number(maxRows) || ocrAi.RECENT_TICKETS_MAX));
    const PAGE = 20;
    const skips = [];
    for (let s = 0; s < cap; s += PAGE) skips.push(s);
    const all = [];
    for (let i = 0; i < skips.length; i += 5) {
      const batch = skips.slice(i, i + 5);
      const pages = await Promise.all(batch.map(skip => makeQuery().skip(skip).limit(PAGE).get()
        .then(r => (r && r.data) || [])));
      pages.forEach(p => all.push(...p));
      if (pages.some(p => p.length < PAGE)) break; // 某页不足一页 → 后面没有数据了
    }
    return all.slice(0, cap);
  },

  // 按订单 id 批量取工票（每批 100 个 id，避免 in() 参数过长）
  // 返回前统一按 createdAt 倒序重排：分批查询的原始顺序是"按订单批次的顺序"，
  // 直接拼接会出现"最近录入的票被排到后面"，与页面呈现的"最近工票"语义不符。
  //
  // 每批都必须取满 cap，不能按"剩余额度"递减取。
  // 批次是按 orderId 顺序切分的，与时间无关：若第一批就吃掉全部额度，
  // 后面批次里今天刚录的补录票永远查不到——而这正是本次要修的场景。
  // 代价是批次数 × cap 条候选（订单 250 张 = 3 批 = 最多 720 条），再排序取前 cap；
  // 一个月工票量在这个数量级以内，且结果有 60s 缓存，可接受。
  async _fetchTicketsOfOrders(orderIds, maxRows) {
    const ids = (Array.isArray(orderIds) ? orderIds : []).map(x => String(x || '')).filter(Boolean);
    if (!ids.length) return [];
    const cap = Math.max(20, Math.floor(Number(maxRows) || ocrAi.RECENT_TICKETS_MAX));
    const db = dbUtils.getDb();
    const _ = db.command;
    const all = [];
    const CHUNK = 100;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      // 同一订单的 id 不会重复，分批之间也不会重叠，不需要再去重
      const part = await this._fetchRecentTickets(() => db.collection('work_details')
        .where({ isRevoked: false, orderId: _.in(chunk) })
        .orderBy('createdAt', 'desc'), cap);
      all.push(...part);
    }
    all.sort((a, b) => new Date(b && b.createdAt).getTime() - new Date(a && a.createdAt).getTime());
    return all.slice(0, cap);
  },

  // 取某月工票：月份以【订单的 month】为准，不是工票 createdAt。
  // 旧实现用 createdAt 区间，补录单（今天录、归属上月）会被整个漏掉，
  // 而报表与工资是按订单 month 归月的（cloudfunctions/monthlySummary buildSummary），
  // 两边口径必须一致，否则同一个问题 AI 和报表给出不同答案。
  async _fetchTicketsOfMonth(ym, maxRows, orders) {
    const key = /^\d{4}-\d{2}$/.test(String(ym || '')) ? String(ym) : '';
    if (!key) return [];
    const ids = (Array.isArray(orders) ? orders : [])
      .filter(o => o && o._id && ocrAi.orderMonthKey(o) === key)
      .map(o => String(o._id));
    return this._fetchTicketsOfOrders(ids, maxRows);
  },

  // 按数据范围取汇总：本月 / 上月 / 全部（全部=逐月汇总合并）
  // 并附上近期工票明细与生产单概要——放开"按订单/按日期"的提问
  async loadRangeAggregates(range) {
    // 缓存键带月份：本月/上月的数据源月份不同，不能共用一个键
    const monthKey = range === 'all' ? 'all' : range === 'prev' ? this._monthKey(-1) : this._monthKey(0);
    const ctxKey = 'ai_ctx_' + range + '_' + monthKey;
    const cached = dbUtils.getMemCache(ctxKey);
    if (cached) return cached;
    let ticketsRaw = [];
    let ordersAll = [];
    try {
      // 本月/上月的工票要靠"订单 month"反查 orderId，所以订单必须先到手，
      // 不能再用工票 createdAt 的区间——补录单的 createdAt 是录入当天，不在归属月区间里。
      // "全部"不存在这个依赖，两条查询并行，避免白等一轮。
      if (range === 'all') {
        const results = await Promise.all([
          this._fetchRecentTickets(() => dbUtils.getDb().collection('work_details')
            .where({ isRevoked: false }).orderBy('createdAt', 'desc'), ocrAi.RECENT_TICKETS_MAX + 40),
          dbUtils.getAll(() => dbUtils.getDb().collection('production_orders').orderBy('createDate', 'desc'))
        ]);
        ticketsRaw = results[0] || [];
        ordersAll = (results[1] && results[1].data) || [];
      } else {
        const ordersRes = await dbUtils.getAll(() => dbUtils.getDb().collection('production_orders').orderBy('createDate', 'desc'));
        ordersAll = (ordersRes && ordersRes.data) || [];
        ticketsRaw = await this._fetchTicketsOfMonth(monthKey, ocrAi.RECENT_TICKETS_MAX + 40, ordersAll);
      }
    } catch (e) {
      console.warn('[ai-hub] 工票/生产单明细读取失败（汇总问答不受影响）:', e && e.message);
    }
    // 生产单概要按款号聚合：一个款号一行、月份明细内嵌。
    // 旧形态是"每张单一行 {style,total}"，按 createDate 倒序排列、靠体积预算取前 N 条，
    // 单子一多就被整段截断，而且截掉的正是最早的历史单——
    // 而"某款号历史上哪个月做过"恰恰只需要历史。按款号聚合后，同一款号做 20 次
    // 也只是多 20 条月份记录，不会把别的款号挤掉。
    // 公司名要 id→name 映射，取不到就让 c 留空（不影响按月份/按款号回答）。
    let companies = [];
    try {
      const master = await dbUtils.getMasterData();
      companies = (master && master.companies) || [];
    } catch (e) {
      console.warn('[ai-hub] 公司名映射读取失败（生产单概要里公司名留空）:', e && e.message);
    }
    const ordersBrief = ocrAi.buildOrdersBrief(ordersAll, companies);

    let agg;
    if (range === 'all') {
      const monthSet = {};
      ordersAll.forEach(o => { const mm = String(o.month || ''); if (/^\d{4}-\d{2}$/.test(mm)) monthSet[mm] = true; });
      const months = Object.keys(monthSet).sort().slice(-12); // 上限 12 个月，防失控
      if (!months.length) {
        agg = { workers: [], companies: [], totalSalary: 0, totalReceivable: 0, rangeLabel: '全部月份（暂无数据）' };
      } else {
        const parts = await Promise.all(months.map(mm => this.loadMonthAggregates(mm)));
        agg = ocrAi.mergeRangeAggregates(parts, '全部月份（' + months[0] + ' 至 ' + months[months.length - 1] + '，已合并）');
      }
      agg.recentTickets = ocrAi.buildRecentTickets(ticketsRaw, ordersAll, '');
    } else {
      // 本月/上月：按完整 YYYY-MM 过滤（只比 MM 会让去年同月的工票混进来）
      const m = monthKey;
      const label = range === 'prev' ? m + '（上月）' : m + '（本月）';
      agg = Object.assign({}, await this.loadMonthAggregates(m), { rangeLabel: label });
      agg.recentTickets = ocrAi.buildRecentTickets(ticketsRaw, ordersAll, m);
    }
    agg.ordersBrief = ordersBrief;
    // 云端对 aggregates 有 60000 字符硬上限，超限直接拒绝回答（"全部月份"合并后必然撞线）
    const fitted = ocrAi.fitAggregatesToBudget(agg);
    dbUtils.setMemCache(ctxKey, fitted);
    return fitted;
  },

  onRangeChange(e) {
    const r = e.currentTarget.dataset.range;
    if (r === this.data.range || ['current', 'prev', 'all'].indexOf(r) < 0) return;
    // 切换后在聊天流里插一条记录：历史里能看出每条回答用的什么范围
    const d = new Date();
    const cur = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    const dd = new Date();
    dd.setDate(1);
    dd.setMonth(dd.getMonth() - 1);
    const prev = dd.getFullYear() + '-' + String(dd.getMonth() + 1).padStart(2, '0');
    const label = r === 'current' ? '本月（' + cur + '）'
      : r === 'prev' ? '上月（' + prev + '）'
      : '全部月份（合并有数据的近 12 个月）';
    const messages = this.data.messages.concat([{ role: 'ai', text: '🔀 数据范围已切换：' + label }]);
    this.setData({ range: r, messages: messages, chatScrollInto: 'msg-' + (messages.length - 1) });
  },

  // 今天的改动：今天新增/修改的工票 + 冲正修正记录（只读查询，实时取）
  async loadTodayAggregates() {
    const db = dbUtils.getDb();
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const startTs = start.getTime();
    const _ = db.command;
    let ticketsRaw = [], revokesRaw = [];
    try {
      const results = await Promise.all([
        // 同样不能用 limit(100)：小程序端会被钳成 20，今天的改动只看到最早/最新的一小段
        dbUtils.getAll(() => db.collection('work_details').where({ isRevoked: false, updatedAt: _.gte(start) }).orderBy('updatedAt', 'desc')),
        dbUtils.getAll(() => db.collection('revoke_logs').where({ operateTime: _.gte(start) }).orderBy('operateTime', 'desc'))
      ]);
      ticketsRaw = (results[0] && results[0].data) || [];
      revokesRaw = (results[1] && results[1].data) || [];
    } catch (e) {
      console.warn('[ai-hub] 今日改动读取失败:', e && e.message);
    }
    const ordersAll = (await dbUtils.getAll(() => db.collection('production_orders').orderBy('createDate', 'desc'))).data || [];
    const agg = ocrAi.buildTodayChanges(ticketsRaw, revokesRaw, ordersAll);
    const d = new Date();
    agg.rangeLabel = '今天（' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + '）';
    return ocrAi.fitAggregatesToBudget(agg);
  },

  onMonthChange(e) {
    this.setData({ month: e.detail.value });
  },
  //（月份默认取当月，聊天内不切月；如需历史月份解读，后续可在此扩展月份选择）

  // ===== 数据问答（chat 流）=====
  onChatInput(e) {
    this.setData({ input: e.detail.value });
  },

  // 快捷问题（data-preset 为 __insight__/__anomaly__ 标记）与自由提问统一收口
  async sendChat(e) {
    const preset = (e && e.currentTarget && e.currentTarget.dataset.preset) || '';
    const isPreset = preset === '__insight__' || preset === '__anomaly__' || preset === '__today__' || preset === '__features__';
    const typed = String(this.data.input || '').trim();
    let question;
    if (preset === '__insight__') {
      question = '请总结一下本月的数据：工资总额与人均、值得注意的异常、建议关注的工序';
    } else if (preset === '__anomaly__') {
      question = '检查本月数据有没有录错的地方';
    } else if (preset === '__today__') {
      question = '请总结今天的改动：今天新增或修改了哪些工票（谁、什么工序、多少件、多少钱），有没有冲正或修正记录，并提示需要人工注意的地方';
    } else if (preset === '__features__') {
      // 走 ask 模式带功能目录；问法是"全部列出"而不是让模型猜老板想听哪一条
      question = '这个小程序都有哪些功能？每个功能在哪个页面、怎么操作？按生产单、工序报工、汇总报表、AI 助手、基础资料、撤销记录分开讲';
    } else {
      question = preset || typed;
    }
    if (!question) { wx.showToast({ title: '先输入问题', icon: 'none' }); return; }
    if (this.data.chatLoading) return;
    const route = this.requireAi();
    if (!route) return;
    const gen = (this._chatGen = (this._chatGen || 0) + 1);
    const sid = this.data.sessionId; // 下拉刷新会更换 sessionId：旧请求的回复按此丢弃
    const isToday = preset === '__today__';
    const messages = this.data.messages.concat([
      { role: 'user', text: question },
      { role: 'ai', text: '思考中...' }
    ]);
    const lastIdx = messages.length - 1;
    this.setData({ messages, chatLoading: true, input: isPreset ? this.data.input : '', chatScrollInto: 'msg-' + lastIdx });
    try {
      const mode = preset === '__today__' ? 'ask' : preset === '__insight__' ? 'insight' : preset === '__anomaly__' ? 'anomaly' : 'ask';
      // 今天的改动走专用数据源（今天新增/修改的工票 + 冲正记录）；其余按所选范围取汇总
      const agg = preset === '__today__' ? await this.loadTodayAggregates() : await this.loadRangeAggregates(this.data.range);
      const history = ocrAi.buildLocalChatHistory(this.data.messages.slice(0, -1));
      const payload = {
        action: 'reportInsight', mode: mode, sessionId: sid, month: agg.rangeLabel, question: question,
        aggregates: agg, modelKey: route.modelKey, provider: route.provider,
        history: history // 本机对话气泡：云函数按"所见即所记"拼上下文
      };
      // 直连=本机直调服务商；云函数=aiService 代理。两种路径返回同一信封
      const result = route.direct
        ? await withTimeout(
            ocrAi.directChat({ apiKey: route.apiKey, modelKey: route.modelKey, provider: route.provider, mode: mode, month: agg.rangeLabel, question: question, aggregates: agg, history: history }),
            55000, 'AI 回答'
          )
        : await withTimeout(ocrAi.callAiService(payload), 55000, 'AI 回答');
      // 会话已重置（下拉刷新）：过期回复直接丢弃
      if (gen !== this._chatGen || sid !== this.data.sessionId) return;
      if (!result.success) throw new Error(result.error || '回答失败');
      const answer = mode === 'anomaly' ? ocrAi.formatAnomaliesText(result.data.anomalies) : result.data.text;
      const msgs = this.data.messages.slice();
      msgs[lastIdx] = { role: 'ai', text: answer };
      this.setData({ messages: msgs, chatScrollInto: 'msg-' + lastIdx });
    } catch (err) {
      if (gen !== this._chatGen || sid !== this.data.sessionId) return;
      const msgs = this.data.messages.slice();
      msgs[lastIdx] = { role: 'ai', text: '⚠ ' + String((err && (err.message || err.errMsg)) || err).slice(0, 200) };
      this.setData({ messages: msgs, chatScrollInto: 'msg-' + lastIdx });
    } finally {
      if (gen === this._chatGen) this.setData({ chatLoading: false });
    }
  },

  // 页面级下拉刷新（滑到最顶部再往下拉，与其他 tab 同思路）：
  // 重置全新会话（更换 sessionId、旧会话作废、进行中的回复按过期丢弃），并连同语音记工工作区一起清空
  onPullDownRefresh() {
    this._chatGen = (this._chatGen || 0) + 1;
    const rangeText = this.data.range === 'prev' ? '上月' : this.data.range === 'all' ? '全部月份' : '本月';
    this.setData({
      sessionId: newSessionId(),
      messages: [{ role: 'ai', text: '🆕 新会话已开启。\n当前数据范围：' + rangeText + '。直接问我，或点下面的快捷问题。' }],
      chatLoading: false,
      input: '',
      chatScrollInto: '',
      // 语音记工工作区一并清空
      ticketText: '',
      ticketDrafts: [],
      planOrders: [],
      planOrderCount: 0,
      ticketColorOptions: [],
      ticketProcessOptions: [],
      ticketsNeedOrder: false
    });
    wx.stopPullDownRefresh();
  },

  // ===== 能力二：一句话记工 =====
  async loadOrders() {
    if (this.data.ordersLoading) return;
    this.setData({ ordersLoading: true });
    try {
      const res = await dbUtils.getAll(() => dbUtils.getDb().collection('production_orders').orderBy('createDate', 'desc'));
      const orders = (res.data || []).slice(0, 20).map(o => ({
        id: String(o._id || ''),
        label: (o.styleNumber || '无款号') + ' · ' + (o.totalQuantity || 0) + '件',
        styleNumber: o.styleNumber || '',
        processes: (Array.isArray(o.templateSnapshot) ? o.templateSnapshot : [])
          .map(p => String((p && p.name) || (typeof p === 'string' ? p : ''))).filter(Boolean),
        colors: (Array.isArray(o.items) ? o.items : []).map(it => String((it && it.color) || '')).filter(Boolean),
        garments: (Array.isArray(o.items) ? o.items : []).map(it => ({
          color: String((it && it.color) || ''), garment: String((it && it.garment) || '')
        }))
      })).filter(o => o.id);
      // 保留用户当前选中的单子（刷新后还在列表里就不重置选择）
      const prevId = this.data.orders[this.data.orderIndex] ? this.data.orders[this.data.orderIndex].id : '';
      let idx = orders.findIndex(o => o.id === prevId);
      if (idx < 0) idx = orders.length ? 0 : -1;
      this.setData({ orders: orders, orderIndex: idx });
      this.syncTicketOptions(orders[idx] || null);
      this.loadWorkers();
    } catch (e) {
      console.warn('[ai-hub] 生产单列表读取失败（一句话记工不可用）:', e && e.message);
      this.setData({ orders: [], orderIndex: -1 });
    } finally {
      this.setData({ ordersLoading: false });
    }
  },

  async loadWorkers() {
    try {
      const master = await dbUtils.getMasterData();
      const workers = (master.workers || [])
        .map(w => ({ id: String((w && w._id) || ''), name: String((w && w.name) || '') }))
        .filter(w => w.name);
      this.setData({
        workers: workers,
        workerNames: workers.map(w => w.name),
        companyOptions: (master.companies || [])
          .map(c => ({ id: String((c && c._id) || ''), name: String((c && c.name) || '') }))
          .filter(c => c.name),
        templates: (master.templates || []).map(t => ({
          id: String((t && t._id) || ''),
          name: String((t && t.templateName) || ''),
          processes: (Array.isArray(t && t.processes) ? t.processes : [])
            .map(p => String(typeof p === 'string' ? p : (p && (p.name || p.processName)) || '')).filter(Boolean)
        }))
      });
    } catch (e) {
      console.warn('[ai-hub] 基础资料读取失败:', e && e.message);
    }
  },

  // 同步工票的可选工序/颜色（来自所选生产单）
  syncTicketOptions(order) {
    this.setData({
      ticketProcessOptions: order ? order.processes : [],
      ticketColorOptions: order ? order.colors : this.data.ticketColorOptions
    });
  },

  onOrderChange(e) {
    const idx = Number(e.detail.value) || 0;
    const o = this.data.orders[idx] || null;
    this.setData({ orderIndex: idx });
    this.syncTicketOptions(o);
  },

  onTicketInput(e) {
    this.setData({ ticketText: e.detail.value });
  },

  currentOrder() {
    return this.data.orders[this.data.orderIndex] || null;
  },

  async parseTickets() {
    const text = String(this.data.ticketText || '').trim();
    if (!text) { wx.showToast({ title: '先说或写一句内容', icon: 'none' }); return; }
    if (this.data.parseLoading) return;
    this.setData({ parseLoading: true }); // 先上闸再 await，防双击并发解析
    const route = this.requireAi();
    if (!route) {
      this.setData({ parseLoading: false });
      return;
    }
    // 基础资料（工人/公司/模板）必须先就位：工票对号入座和建单草稿生成都要用
    if (!this.data.companyOptions.length || !this.data.templates.length) await this.loadWorkers();
    const order = this.currentOrder(); // 可为 null（开新单场景不需要已有订单）
    try {
      const context = { workers: this.data.workerNames, processes: order ? order.processes : [], colors: order ? order.colors : [] };
      // 直连=本机直调；云函数=aiService 代理，返回同一信封（{order, tickets}）
      const result = route.direct
        ? await withTimeout(
            ocrAi.directParse({ apiKey: route.apiKey, modelKey: route.modelKey, provider: route.provider, text: text, context: context }),
            55000, 'AI 解析'
          )
        : await withTimeout(
            ocrAi.callAiService({
              action: 'parseSentence', text: text, modelKey: route.modelKey, provider: route.provider, context: context
            }),
            55000, 'AI 解析'
          );
      if (!result.success) throw new Error(result.error || '解析失败');
      // 云端/直连已统一返回 orders 数组；兼容只有 order 的旧响应
      const planOrders = (Array.isArray(result.data.orders) && result.data.orders.length)
        ? result.data.orders.slice(0, ocrAi.MAX_ORDERS)
        : (result.data.order ? [result.data.order] : []);
      const tickets = result.data.tickets || [];
      if (!planOrders.length && !tickets.length) {
        wx.showToast({ title: '没拆出内容，试着说得更明确', icon: 'none' });
        return;
      }
      // 每张新单各自一份可编辑草稿（公司/款号/模板索引互不干扰）
      const plans = planOrders.map(o => this._makePlanItem(o, tickets));
      // 工票颜色候补：所有新单颜色并集（去重），其次当前订单颜色。
      // 多单时每条工票的颜色到底属于哪张单，由 orderRef 下拉显式指定，这里只负责给候选。
      const seen = {};
      const colorOptions = [];
      plans.forEach(p => (p.colors || []).forEach(c => {
        const name = String((c && c.color) || '').trim();
        if (!name || seen[name]) return;
        seen[name] = true;
        colorOptions.push(name);
      }));
      if (!colorOptions.length && order) order.colors.forEach(c => colorOptions.push(c));
      const drafts = ocrAi.mapTicketsToContext(tickets, {
        workers: this.data.workers, processes: order ? order.processes : [], colors: colorOptions
      });
      this.setData({
        planOrders: plans,
        planOrderCount: plans.length,
        planOrderLabels: plans.map((p, i) => {
          const sty = String((p.order && p.order.styleNumber) || '').trim();
          return sty || ('第 ' + (i + 1) + ' 张');
        }),
        ticketColorOptions: colorOptions,
        ticketProcessOptions: order ? order.processes : [],
        ticketDrafts: drafts,
        ticketsNeedOrder: plans.length > 0
      });
      const nOrders = plans.length;
      wx.showToast({
        title: nOrders
          ? ('已拆出 ' + nOrders + ' 张新单 + ' + drafts.length + ' 条工票')
          : ('已拆出 ' + drafts.length + ' 条工票'),
        icon: 'none'
      });
      // 自动滚到拆解结果，老板不用自己找
      wx.nextTick(() => {
        wx.pageScrollTo({ selector: nOrders ? '.order-draft' : '.ticket-drafts', duration: 300, fail: () => {} });
      });
    } catch (e) {
      wx.showModal({ title: '解析失败', content: String((e && (e.message || e.errMsg)) || e).slice(0, 200), showCancel: false });
    } finally {
      this.setData({ parseLoading: false });
    }
  },

  // 把 AI 拆出的一张新单转成可编辑草稿项：公司/模板各自匹配，缺省留空由人工补
  _makePlanItem(order, tickets) {
    const tplList = this.data.templates || [];
    const processNames = (tickets || []).map(d => d && d.processName).filter(Boolean);
    const built = ocrAi.buildOrderEditDraft(order, this.data.companyOptions || [], tplList, processNames);
    const tplIdx = built.suggestedTemplateId ? tplList.findIndex(t => t.id === built.suggestedTemplateId) : -1;
    return {
      order: order,
      colors: order && Array.isArray(order.colors) ? JSON.parse(JSON.stringify(order.colors)) : [],
      styleNumberInput: order ? String(order.styleNumber || '') : '',
      companyPickIndex: built.companyIndex,
      templatePickIndex: tplIdx
    };
  },

  // 取 data-oi 指向的草稿项下标；缺失/非法返回 -1（调用方必须自己兜）
  _planIndex(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const oi = Number(ds.oi);
    return (Number.isInteger(oi) && oi >= 0 && oi < this.data.planOrders.length) ? oi : -1;
  },

  // 用"函数式"更新草稿数组：只替换目标项，其余项保持同一引用，避免整体深拷贝带来的无谓重渲染
  _patchPlanItem(oi, patch) {
    const plans = this.data.planOrders.slice();
    if (!plans[oi]) return;
    plans[oi] = Object.assign({}, plans[oi], patch);
    this.setData({ planOrders: plans });
  },

  // ===== 工单草稿编辑（一句话开工，支持多单） =====
  // 所有草稿编辑都带 data-oi（第几张单）：多单场景下事件必须能定位到具体哪一张，
  // 否则会像旧版一样全部写进同一份 planColors，第 2 张单的内容被静默吞掉。
  onOrderCompanyPick(e) {
    const oi = this._planIndex(e);
    if (oi < 0) return;
    this._patchPlanItem(oi, { companyPickIndex: Number(e.detail.value) || 0 });
  },

  onStyleNoInput(e) {
    const oi = this._planIndex(e);
    if (oi < 0) return;
    this._patchPlanItem(oi, { styleNumberInput: e.detail.value });
  },

  onTemplatePick(e) {
    const oi = this._planIndex(e);
    if (oi < 0) return;
    this._patchPlanItem(oi, { templatePickIndex: Number(e.detail.value) || 0 });
  },

  onPlanColorInput(e) {
    const oi = this._planIndex(e);
    const ci = Number(e.currentTarget.dataset.ci);
    const field = e.currentTarget.dataset.field;
    const plans = this.data.planOrders.slice();
    if (oi < 0 || !plans[oi]) return;
    const colors = (plans[oi].colors || []).slice();
    if (!colors[ci]) return;
    colors[ci] = Object.assign({}, colors[ci]);
    colors[ci][field] = e.detail.value;
    this._patchPlanItem(oi, { colors: colors });
  },

  onPlanSizeInput(e) {
    const oi = this._planIndex(e);
    const ci = Number(e.currentTarget.dataset.ci);
    const si = Number(e.currentTarget.dataset.si);
    const field = e.currentTarget.dataset.field;
    const plans = this.data.planOrders.slice();
    if (oi < 0 || !plans[oi]) return;
    const colors = (plans[oi].colors || []).slice();
    if (!colors[ci] || !colors[ci].sizes || !colors[ci].sizes[si]) return;
    const sizes = colors[ci].sizes.slice();
    const item = Object.assign({}, sizes[si]);
    if (field === 'size') item.size = e.detail.value;
    else item.qty = Number(e.detail.value) || 0;
    sizes[si] = item;
    colors[ci] = Object.assign({}, colors[ci], { sizes: sizes });
    this._patchPlanItem(oi, { colors: colors });
  },

  addPlanColor(e) {
    const oi = this._planIndex(e);
    const plans = this.data.planOrders.slice();
    if (oi < 0 || !plans[oi]) return;
    this._patchPlanItem(oi, {
      colors: (plans[oi].colors || []).concat({ color: '', garment: '上衣', sizes: [{ size: '', qty: 0 }], totalQty: 0 })
    });
  },

  removePlanColor(e) {
    const oi = this._planIndex(e);
    const ci = Number(e.currentTarget.dataset.ci);
    const plans = this.data.planOrders.slice();
    if (oi < 0 || !plans[oi]) return;
    const colors = (plans[oi].colors || []).slice();
    if (!colors[ci]) return;
    colors.splice(ci, 1);
    this._patchPlanItem(oi, { colors: colors });
  },

  addPlanSize(e) {
    const oi = this._planIndex(e);
    const ci = Number(e.currentTarget.dataset.ci);
    const plans = this.data.planOrders.slice();
    if (oi < 0 || !plans[oi]) return;
    const colors = (plans[oi].colors || []).slice();
    if (!colors[ci]) return;
    colors[ci] = Object.assign({}, colors[ci], { sizes: (colors[ci].sizes || []).concat({ size: '', qty: 0 }) });
    this._patchPlanItem(oi, { colors: colors });
  },

  removePlanSize(e) {
    const oi = this._planIndex(e);
    const ci = Number(e.currentTarget.dataset.ci);
    const si = Number(e.currentTarget.dataset.si);
    const plans = this.data.planOrders.slice();
    if (oi < 0 || !plans[oi]) return;
    const colors = (plans[oi].colors || []).slice();
    if (!colors[ci] || !colors[ci].sizes) return;
    const sizes = colors[ci].sizes.slice();
    if (!sizes[si]) return;
    sizes.splice(si, 1);
    colors[ci] = Object.assign({}, colors[ci], { sizes: sizes });
    this._patchPlanItem(oi, { colors: colors });
  },

  // 校验并把第 oi 张草稿拼成 buildOrderEditDraft 需要的 order 结构。
  // 返回 { ok, message, order }：message 非空表示有问题，调用方直接弹窗给用户看。
  _collectPlanOrder(oi) {
    const plans = this.data.planOrders || [];
    const plan = plans[oi];
    if (!plan) return { ok: false, message: '草稿已失效，请重新拆解' };
    const label = '第 ' + (oi + 1) + ' 张';
    const company = this.data.companyOptions[plan.companyPickIndex];
    const companyName = company ? company.name : String((plan.order && plan.order.companyName) || '');
    if (!companyName) return { ok: false, message: label + '还没选公司（名单里没有就先到基础资料建档）。' };
    const colors = plan.colors || [];
    if (!colors.length) return { ok: false, message: label + '草稿里还没有颜色（点"＋ 加颜色"补上，或去建单页里加）。' };
    for (let i = 0; i < colors.length; i++) {
      if (!String(colors[i].color || '').trim()) {
        return { ok: false, message: label + '第 ' + (i + 1) + ' 个颜色名称为空，填上或删掉该行。' };
      }
      const hasSize = (colors[i].sizes || []).some(s => String(s.size || '').trim());
      if (!hasSize && !(colors[i].totalQty > 0)) {
        return { ok: false, message: label + '「' + colors[i].color + '」还没有尺码（至少加一个尺码，或给该颜色填总数）。' };
      }
    }
    return {
      ok: true,
      order: {
        companyName: companyName,
        styleNumber: String(plan.styleNumberInput || '').trim(),
        colors: colors
      }
    };
  },

  // 生成单张建单草稿（不写存储），供单张/批量两条通道复用
  _buildDraftOf(oi) {
    const collected = this._collectPlanOrder(oi);
    if (!collected.ok) return collected;
    const built = ocrAi.buildOrderEditDraft(
      collected.order, this.data.companyOptions, this.data.templates,
      this.data.ticketDrafts.map(d => d.processName)
    );
    return { ok: true, draft: built.draft };
  },

  // ① 预填并去建单页：单张通道，仍写官方草稿键（order_edit_draft）
  goCreateOrderOne(e) {
    const oi = this._planIndex(e);
    const target = oi >= 0 ? oi : 0;
    const built = this._buildDraftOf(target);
    if (!built.ok) {
      wx.showModal({ title: '这张还差内容', content: built.message, showCancel: false });
      return;
    }
    let existing = null, existingBatch = null;
    try { existing = wx.getStorageSync('order_edit_draft'); } catch (err) { existing = null; }
    try { existingBatch = wx.getStorageSync('order_edit_batch'); } catch (err) { existingBatch = null; }
    // 单张通道必须清掉批量队列：建单页 afterNewReady 的优先级是"队列 > 单张草稿"，
    // 队列还在就轮不到刚写进去的这张，用户会以为"点了没反应"。
    const doWrite = () => {
      try {
        wx.removeStorageSync('order_edit_batch');
        wx.setStorageSync('order_edit_draft', built.draft);
      } catch (err) {
        wx.showModal({ title: '写入草稿失败', content: String((err && err.message) || err), showCancel: false });
        return;
      }
      wx.navigateTo({ url: '/pages/order-edit/order-edit' });
    };
    const warnings = [];
    if (existing && existing.form) warnings.push('一份未保存的单张建单草稿');
    if (existingBatch && Array.isArray(existingBatch.items) && existingBatch.items.length) {
      const done = Number(existingBatch.cursor) || 0;
      warnings.push('一批还没建完的队列（' + existingBatch.items.length + ' 张，已建 ' + done + ' 张）');
    }
    if (warnings.length) {
      wx.showModal({
        title: '将覆盖本机未完成内容',
        content: '检测到本机还有' + warnings.join('、') + '，继续将覆盖它。',
        success: r => { if (r.confirm) doWrite(); }
      });
      return;
    }
    doWrite();
  },

  // ② 批量通道：把所有草稿按顺序写进 order_edit_batch，由建单页逐张建完自跳。
  // 与单张通道互斥（见 pages/order-edit/order-edit.js 的 afterNewReady 优先级），
  // 否则批量建到一半退回再走单张，会有一张草稿永远轮不到。
  goCreateOrdersBatch() {
    const plans = this.data.planOrders || [];
    if (!plans.length) return;
    const items = [];
    for (let i = 0; i < plans.length; i++) {
      const built = this._buildDraftOf(i);
      if (!built.ok) {
        wx.showModal({ title: '第 ' + (i + 1) + ' 张还差内容', content: built.message, showCancel: false });
        return;
      }
      items.push(built.draft);
    }
    let existingSingle = null, existingBatch = null;
    try { existingSingle = wx.getStorageSync('order_edit_draft'); } catch (err) {}
    try { existingBatch = wx.getStorageSync('order_edit_batch'); } catch (err) {}
    const warnings = [];
    if (existingSingle && existingSingle.form) warnings.push('一份未保存的单张建单草稿');
    if (existingBatch && existingBatch.items && existingBatch.items.length) {
      warnings.push('一批还没建完的队列（' + existingBatch.items.length + ' 张，已建 ' + (Number(existingBatch.cursor) || 0) + ' 张）');
    }
    const doWrite = () => {
      try {
        wx.removeStorageSync('order_edit_draft');
        // hops 归零：这是新的一批，自跳计数不能继承上一批的
        // auto=false：首次进入要让用户确认一声"还有 N 张待建"，确认后才置 true
        wx.setStorageSync('order_edit_batch', {
          createdAt: Date.now(),
          cursor: 0,
          hops: 0,
          auto: false,
          items: items
        });
      } catch (err) {
        wx.showModal({ title: '写入批量队列失败', content: String((err && err.message) || err), showCancel: false });
        return;
      }
      wx.navigateTo({ url: '/pages/order-edit/order-edit' });
    };
    if (warnings.length) {
      wx.showModal({
        title: '将覆盖本机未完成内容',
        content: '检测到本机还有' + warnings.join('、') + '，继续将覆盖它。',
        success: r => { if (r.confirm) doWrite(); }
      });
      return;
    }
    doWrite();
  },

  // 草稿行：picker 选择（worker/process/color）与输入（qty/price）
  onDraftPick(e) {
    const i = Number(e.currentTarget.dataset.index);
    const field = e.currentTarget.dataset.field;
    const idx = Number(e.detail.value);
    const drafts = this.data.ticketDrafts.slice();
    const order = this.currentOrder();
    if (!drafts[i]) return;
    if (field === 'worker') {
      const w = this.data.workers[idx];
      if (w) { drafts[i].workerId = w.id; drafts[i].workerName = w.name; drafts[i].workerMatch = 'exact'; }
    } else if (field === 'process') {
      drafts[i].processName = (order && order.processes[idx]) || drafts[i].processName;
      drafts[i].processMatch = 'exact';
    } else if (field === 'color') {
      // 颜色候补已改为本次所有新单颜色的并集（ticketColorOptions），
      // 不能再按选中生产单的 colors 取——多单场景下 order 可能为空或不是对应那张单
      const opts = this.data.ticketColorOptions || [];
      drafts[i].color = idx === 0 ? '' : (opts[idx - 1] || '');
      drafts[i].colorMatch = 'exact';
    } else if (field === 'orderRef') {
      // 归属单：显式选第几张新单；越界一律回到 -1（待选），不给默认值
      const n = Number(e.detail.value);
      drafts[i].orderRef = (Number.isInteger(n) && n >= 0 && n < this.data.planOrders.length) ? n : -1;
    }
    this.setData({ ticketDrafts: drafts });
  },

  onDraftInput(e) {
    const i = Number(e.currentTarget.dataset.index);
    const field = e.currentTarget.dataset.field;
    const drafts = this.data.ticketDrafts.slice();
    if (!drafts[i]) return;
    if (field === 'qty') drafts[i].quantity = Number(e.detail.value) || 0;
    if (field === 'price') drafts[i].unitPrice = Number(e.detail.value) || 0;
    this.setData({ ticketDrafts: drafts });
  },

  addDraftRow() {
    const order = this.currentOrder();
    if (!order) return;
    const drafts = this.data.ticketDrafts.concat({
      workerId: '', workerName: '', workerMatch: 'none',
      processName: order.processes[0] || '', processMatch: 'exact',
      color: order.colors[0] || '', colorMatch: 'exact',
      // 手工加行同样是"一句话开工"的产物：多单时归属必须人工指定，不给默认值
      orderRef: (Number(this.data.planOrderCount) > 1 ? -1 : 0),
      quantity: 0, unitPrice: 0, remark: ''
    });
    this.setData({ ticketDrafts: drafts });
  },

  removeDraftRow(e) {
    const i = Number(e.currentTarget.dataset.index);
    const drafts = this.data.ticketDrafts.slice();
    drafts.splice(i, 1);
    this.setData({ ticketDrafts: drafts });
  },

  // 保存：确认闸门——对号入座未完成的行绝不写入；逐条走现有 workDetailService.add 原路径
  async saveTickets() {
    if (this.data.saving) return;
    const order = this.currentOrder();
    if (!order) { wx.showToast({ title: '请先在上方选择生产单', icon: 'none' }); return; }
    const drafts = this.data.ticketDrafts;
    if (!drafts.length) { wx.showToast({ title: '没有待保存的工票', icon: 'none' }); return; }
    // 一句话拆出多张新单时，界面上的生产单选择器只能指向一张；
    // 保存前必须知道每条工票算在哪张单，否则挂上去就是记错账。
    // 规则：多单时 orderRef 必须显式选定（>=0），且只放行归属第 1 张的行，
    // 其余要求先建完那张单、在上方选中它再单独保存。
    if (Number(this.data.planOrderCount) > 1) {
      const unassigned = drafts.filter(d => !(Number(d.orderRef) >= 0));
      if (unassigned.length) {
        wx.showModal({
          title: '有工票没选归属单',
          content: '其中 ' + unassigned.length + ' 条工票还没指定算在哪张新单上（' + unassigned.slice(0, 3).map((d, k) => d.workerName + ' ' + d.processName).join('、') + '）。\n\n请在每行的「📄 归属」里选定，避免记错账。',
          showCancel: false
        });
        return;
      }
      const foreign = drafts.filter(d => Number(d.orderRef) > 0);
      if (foreign.length) {
        wx.showModal({
          title: '有工票属于其它新单',
          content: '其中 ' + foreign.length + ' 条工票属于第 2 张及之后的新单（' + foreign.slice(0, 3).map(d => d.workerName + ' ' + d.processName).join('、') + '）。\n\n当前上方只能选中一张生产单。请先建完这些单、在上方选中对应那张，再回来保存这几行（其余行可以先删掉或先保存第 1 张的）。',
          showCancel: false
        });
        return;
      }
    }
    // 一句话开工的工票：人工确认已选中新工单后才放行
    if (Number(this.data.planOrderCount) > 0 && this.data.ticketsNeedOrder) {
      wx.showModal({
        title: '工票来自一句话开工',
        content: '请确认上方已选中刚建好的生产单（款号 ' + (order.styleNumber || '-') + '），颜色/数量与草稿一致。',
        confirmText: '已确认',
        cancelText: '再看看',
        success: r => {
          if (r.confirm) {
            this.setData({ ticketsNeedOrder: false });
            this._doSaveTickets(order, drafts);
          }
        }
      });
      return;
    }
    this._doSaveTickets(order, drafts);
  },

  _doSaveTickets(order, drafts) {
    if (this.data.saving) return;
    for (let i = 0; i < drafts.length; i++) {
      const d = drafts[i];
      if (!d.workerId) {
        wx.showModal({ title: '第 ' + (i + 1) + ' 行未确认工人', content: '请在下拉里选定工人后再保存（找不到的工人请先到基础资料建档）。', showCancel: false });
        return;
      }
      if (order.processes.indexOf(d.processName) < 0) {
        wx.showModal({ title: '第 ' + (i + 1) + ' 行工序不在模板里', content: '「' + d.processName + '」不在该生产单的模板工序中，请在下拉里重选。', showCancel: false });
        return;
      }
      if (!(d.quantity > 0)) {
        wx.showModal({ title: '第 ' + (i + 1) + ' 行数量无效', content: '数量必须是正整数。', showCancel: false });
        return;
      }
      if (!(d.unitPrice > 0)) {
        wx.showModal({ title: '第 ' + (i + 1) + ' 行单价未填', content: '单价必填（AI 没听到就手动补上）。', showCancel: false });
        return;
      }
    }
    this.setData({ saving: true });
    // 工票的尺码明细要用"它所属那张单"的颜色/尺码配置来换算。
    // 单张时取第 0 张；多单时按 orderRef 取对应那张（保存前已校验 orderRef 必 >=0 且为 0）。
    const planColorsOf = d => {
      const plans = this.data.planOrders || [];
      const ref = Number(d && d.orderRef);
      const idx = (Number.isInteger(ref) && ref >= 0 && plans[ref]) ? ref : 0;
      return (plans[idx] && plans[idx].colors) || [];
    };
    const garmentOf = color => {
      const items = order.garments || [];
      const hit = items.find(x => x.color === color);
      return (hit && hit.garment) || (items[0] && items[0].garment) || '';
    };
    let ok = 0, fail = 0;
    const failures = [];
    const run = async () => {
      for (let i = 0; i < drafts.length; i++) {
        const d = drafts[i];
        try {
          const res = await wx.cloud.callFunction({
            name: 'workDetailService',
            data: {
              action: 'add',
              data: {
                orderId: order.id, processName: d.processName,
                workerId: d.workerId, completedQuantity: d.quantity, unitPrice: d.unitPrice,
                garment: garmentOf(d.color), color: d.color || '',
                sizeDetails: ocrAi.buildTicketSizeDetails(d, planColorsOf(d)), workerName: d.workerName
              }
            }
          });
          const r = (res && res.result) || {};
          if (r.success === false) throw new Error(r.message || '写入失败');
          ok++;
        } catch (e) {
          fail++;
          failures.push('第' + (i + 1) + '行（' + d.workerName + '）：' + String((e && e.message) || e).slice(0, 60));
        }
      }
      dbUtils.notifyDataChanged('work');
      this.setData({ saving: false, ticketDrafts: fail ? drafts : [], ticketText: fail ? this.data.ticketText : '' });
      if (!fail) {
        // 完整成功：连新工单草稿一起清场，随时可以继续下一批语音录入（有失败行时保留现场便于重试）
        this.setData({
          planOrders: [],
          planOrderCount: 0,
          planOrderLabels: [],
          ticketsNeedOrder: false
        });
      }
      if (fail) {
        wx.showModal({
          title: '保存完成：' + ok + ' 成功 / ' + fail + ' 失败',
          content: failures.join('\n') + '\n\n失败的行已保留，可修正后重试；提示"已存在"说明该工票已记过，删掉该行即可。',
          showCancel: false
        });
      } else {
        wx.showToast({ title: '已保存 ' + ok + ' 条工票', icon: 'success' });
      }
    };
    run();
  },

  stopPropagation() {},

  comingSoon() {
    wx.showToast({ title: '该能力按计划在后续阶段开放', icon: 'none' });
  }
});
