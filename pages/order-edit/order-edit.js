const app = getApp();
const dbUtils = require('../../数据库工具类');
// OCR 拍照图片方向矫正（横屏识别不了的根因修复）+ 远程止血开关预取
const { normalizeOcrImage, refreshRotateConfig } = require('../../utils/image-process.js');
// 款号规范化（手写/OCR 校准：删空格、字母大写、丫→Y 等；歧义字符只提示不改）
const { normalizeStyleNumber } = require('../../utils/normalizeStyle.js');
const GARMENTS = ['上衣', '裤子', '裙子', '外套', '其他'];
// 字母尺码序，与 size-picker / monthlySummary 的 ALPHA_SIZES 保持一致（OCR 回填排序用）
const ALPHA_SIZES = ['5XS', '4XS', '3XS', '2XS', 'XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', '5XL'];
// 新建工单草稿的本地存储键（图片存的是云端 fileID，草稿可跨次恢复）
const DRAFT_KEY = 'order_edit_draft';
// 批量建单队列的本地存储键：AI 一次拆出多张新单时，逐张建完自跳续下一张。
// 与 DRAFT_KEY 互斥使用（见 afterNewReady 的优先级），否则批量建到一半退回走单张，
// 会有一张草稿永远轮不到。
const BATCH_KEY = 'order_edit_batch';
// 批量自跳兜底上限：正常一队最多 5 张，累计自跳超过此数说明 cursor 没推进，必须断链防死循环
const BATCH_MAX_HOPS = 8;
// 补录回溯上限（月）：最多只允许补录 12 个月内的归属月
const BACKFILL_MAX_MONTHS = 12;

// 读取批量队列。返回 null 表示没有待建内容（不存在 / 结构损坏 / 已建完）。
// 结构：{ createdAt, cursor, hops, auto, items: [draft...] }
// cursor = 下一张要建的下标；items 里每项与单张草稿同构。
function readBatchQueue() {
  let raw = null;
  try { raw = wx.getStorageSync(BATCH_KEY); } catch (e) { return null; }
  if (!raw || !Array.isArray(raw.items) || !raw.items.length) return null;
  const cursor = Number(raw.cursor);
  if (!Number.isInteger(cursor) || cursor < 0) return null;
  if (cursor >= raw.items.length) return null;
  return {
    createdAt: Number(raw.createdAt) || 0,
    cursor: cursor,
    hops: Number(raw.hops) || 0,
    auto: raw.auto === true,
    items: raw.items
  };
}
function writeBatchQueue(q) {
  try { wx.setStorageSync(BATCH_KEY, q); } catch (e) { /* 写入失败由调用方兜底提示 */ }
}
function clearBatchQueue() {
  try { wx.removeStorageSync(BATCH_KEY); } catch (e) {}
}

// 'YYYY-MM' 合法性校验
function isMonthKey(v) {
  return /^\d{4}-\d{2}$/.test(String(v || ''));
}
// 本地时区的当前月份键（不能用 toISOString，UTC 会在每月 1 日 0:00-8:00 取到上月）
function currentMonthKey(base) {
  const d = base ? new Date(base) : new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}
// 在给定月份键上做月份加减（跨年由 Date 自动进位）
function shiftMonthKey(monthKey, offset) {
  const parts = String(monthKey || '').split('-');
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = new Date(y, m - 1, 1);
  d.setMonth(d.getMonth() + offset);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

Page({
  data: {
    // 自定义导航栏尺寸（onLoad 按机型计算，默认值兜底）
    statusBarHeight: 20, navBarHeight: 44, navBarTotalHeight: 64, navPadRight: 16,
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
    quantityManuallyEdited: {},
    // 款号查重
    duplicateWarnings: [],
    duplicateTotal: 0,
    duplicateRange: 'month',
    // 归属月（补录）：决定工资/报表落在哪个月，与"录入时间 createDate"完全独立。
    // targetMonth 默认继承列表页当前筛选月，用户在表单里可改；todayMonth/minMonth 供 picker 约束。
    targetMonth: '',
    todayMonth: '',
    minMonth: '',
    isBackfill: false,
    // 编辑模式下该单本身是否为补录单（只读展示用，与上面的可编辑 isBackfill 分开）
    orderIsBackfill: false,
    // 目标月已有生产单时的提醒文案（不拦死，仅提示）
    monthSettledHint: '',
    // 批量建单：AI 拆出多张单后逐张建，本页显示"第 N / M 张"
    batchActive: false,
    batchIndex: 0,
    batchTotal: 0,
    // 款号校准：歧义/手写字符的常驻人工核对提示（不阻断保存）
    styleNoHint: ''
  },
  onLoad(options) {
    refreshRotateConfig(); // 后台预取 OCR 止血开关（不阻塞页面加载，取不到默认开启）
    this._initNavBar();
    const today = currentMonthKey();
    // 归属月默认值：列表页传入的筛选月优先，缺省回退当前自然月。
    // 只在新建模式生效——编辑模式不允许移动已有工单的归属月（会连带改掉已核算的工资）。
    const incoming = String((options && options.month) || '').trim();
    let target = today;
    if (isMonthKey(incoming) && incoming <= today && incoming >= shiftMonthKey(today, -BACKFILL_MAX_MONTHS)) {
      target = incoming;
    }
    this.setData({
      isEdit: !!options.id,
      orderId: options.id || '',
      targetMonth: target,
      todayMonth: today,
      minMonth: shiftMonthKey(today, -BACKFILL_MAX_MONTHS),
      isBackfill: target !== today
    });
    this.loadOptions().then(() => options.id ? this.loadOrder(options.id) : this.afterNewReady());
  },
  // 计算自定义导航栏高度（状态栏 + 与右上角胶囊对齐的导航内容区）
  _initNavBar() {
    try {
      const win = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
      const statusBarHeight = win.statusBarHeight || 20;
      const screenWidth = win.screenWidth || win.windowWidth || 375;
      let navBarHeight = 44, navPadRight = 16;
      if (typeof wx.getMenuButtonBoundingClientRect === 'function') {
        const menu = wx.getMenuButtonBoundingClientRect();
        if (menu && menu.height) {
          navBarHeight = (menu.top - statusBarHeight) * 2 + menu.height;
          // 右侧内容止于胶囊左边界，避免"保存草稿"与系统胶囊重叠
          navPadRight = screenWidth - menu.left + 8;
        }
      }
      this.setData({ statusBarHeight, navBarHeight, navBarTotalHeight: statusBarHeight + navBarHeight, navPadRight });
    } catch (e) { /* 用默认值兜底 */ }
  },
  onShow() { if (this.data.orderId || this.data.companies.length) this.loadOptions(); },
  onPullDownRefresh() {
    // 仅刷新下拉数据，避免覆盖表单中未保存的输入
    this.loadOptions().finally(() => wx.stopPullDownRefresh());
  },

  // ───────── 草稿（仅新建模式）─────────
  // 判断表单是否已有实质内容（决定要不要保存草稿）
  _hasDraftContent() {
    const f = this.data.form || {};
    if (String(f.styleNumber || '').trim()) return true;
    if (f.companyId) return true;
    if (f.templateId) return true;
    if (String(f.companyUnitPrice || '').trim()) return true;
    if (this.data.imageList && this.data.imageList.length) return true;
    const items = f.items || [];
    for (const it of items) {
      if (String(it.color || '').trim() || String(it.quantity || '').trim()) return true;
      if (it.sizeConfig && it.sizeConfig.sizes && it.sizeConfig.sizes.length) return true;
    }
    return false;
  },
  // 右上角"保存草稿"：手动保存
  saveDraft() {
    if (this.data.isEdit) { wx.showToast({ title: '编辑模式无需草稿', icon: 'none' }); return; }
    // 批量建单时草稿在队列里（BATCH_KEY），此时再写单张草稿会与队列互斥打架
    if (this.data.batchActive) { wx.showToast({ title: '批量建单中，队列已自动保存', icon: 'none' }); return; }
    if (!this._hasDraftContent()) { wx.showToast({ title: '还没有可保存的内容', icon: 'none' }); return; }
    this._persistDraft();
    wx.showToast({ title: '草稿已保存' });
  },
  _persistDraft() {
    try {
      wx.setStorageSync(DRAFT_KEY, {
        savedAt: Date.now(),
        form: this.data.form,
        companyIndex: this.data.companyIndex,
        companyName: this.data.companyName,
        templateIndex: this.data.templateIndex,
        templateName: this.data.templateName,
        templateKeyword: this.data.templateKeyword,
        imageList: this.data.imageList,
        totalQuantity: this.data.totalQuantity,
        // 归属月随草稿一起存：恢复草稿时若丢掉月份，补录单会静默变回"本月"
        targetMonth: this.data.targetMonth
      });
    } catch (e) {
      wx.showToast({ title: '草稿保存失败', icon: 'none' });
    }
  },
  _clearDraft() { try { wx.removeStorageSync(DRAFT_KEY); } catch (e) {} },
  // 自定义返回箭头：新建且有内容时询问"保存 / 不保存"，否则直接返回
  onBack() {
    if (this.data.isEdit) { wx.navigateBack(); return; }
    // 批量建单：队列本身已经存着，退出不清队列，只告诉用户还差几张
    if (this.data.batchActive) {
      const q = readBatchQueue();
      const done = q ? q.cursor : this.data.batchIndex;
      const left = q ? (q.items.length - q.cursor) : (this.data.batchTotal - this.data.batchIndex);
      wx.showModal({
        title: '批量建单还没做完',
        content: left > 0
          ? ('已建 ' + done + ' 张，还有 ' + left + ' 张排队中。离开后下次进建单页会继续问你是否接着建。')
          : '本批已全部建完。',
        confirmText: '离开',
        showCancel: false,
        success: () => {
          this._draftHandled = true;
          wx.navigateBack();
        }
      });
      return;
    }
    if (this._hasDraftContent()) {
      wx.showModal({
        title: '保存草稿',
        content: '工单尚未填写完成，是否保存草稿，下次继续录入？',
        confirmText: '保存',
        cancelText: '不保存',
        success: (res) => {
          if (res.confirm) {
            this._persistDraft();
            this._draftHandled = true; // 已按"保存"处理离开，阻止 onUnload 重复存
            wx.navigateBack();
          } else if (res.cancel) {
            this._clearDraft();
            this._draftHandled = true;
            wx.navigateBack();
          }
          // 点遮罩/X 关闭：留在当前页，不动作
        }
      });
      return;
    }
    this._clearDraft();
    wx.navigateBack();
  },
  // 兜底：胶囊返回 / 手势滑动 / 物理返回键绕过自定义箭头时，自动保存草稿不丢内容
  onUnload() {
    if (this.data.isEdit || this._draftHandled) return;
    // 批量建单：队列里已经有后续内容，不能再把它降级成单张草稿（会丢批次）
    if (this.data.batchActive) return;
    if (this._hasDraftContent()) this._persistDraft();
  },
  // 新建模式、基础资料加载完成后：先看批量队列，再看单张草稿
  afterNewReady() {
    this.recalculateTotal();
    // 从列表页继承到补录月时，先提示该月是否已有单据（只提示不拦截）
    if (this.data.isBackfill && this.data.targetMonth) this._checkMonthOccupied(this.data.targetMonth);
    // 优先级：批量队列 > 单张草稿。
    // 两者同时存在时以队列为准——队列承载的是"一次拆出的 N 张单"，
    // 丢掉它会连带丢失后面几张的款号/颜色；单张草稿是历史遗留，只提醒不自动恢复。
    const queue = readBatchQueue();
    if (queue) {
      // auto=true 说明用户已经确认过"一路建到底"，自跳回来时不要再弹一次
      // （否则 5 张单要连续确认 5 次，等于把自动化做回手工）
      if (queue.auto) { this._loadBatchItem(queue); return; }
      this._askResumeBatch(queue);
      return;
    }
    let draft = null;
    try { draft = wx.getStorageSync(DRAFT_KEY); } catch (e) {}
    if (draft && draft.form) {
      wx.showModal({
        title: '恢复草稿',
        content: '检测到上次未填写完成的工单，是否继续录入？',
        confirmText: '继续',
        cancelText: '丢弃',
        success: (res) => {
          if (res.confirm) this._restoreDraft(draft);
          else this._clearDraft();
        }
      });
    }
  },
  // 询问是否继续批量建单；每次进入建单页都会问（用户可能中途去忙别的）
  _askResumeBatch(queue) {
    const left = queue.items.length - queue.cursor;
    const label = (it, i) => {
      const sty = String((it && it.form && it.form.styleNumber) || '').trim();
      return sty || ('第 ' + (i + 1) + ' 张');
    };
    const nextLabel = label(queue.items[queue.cursor], queue.cursor);
    wx.showModal({
      title: '还有 ' + left + ' 张工单待建',
      content: '上次批量建单还剩 ' + left + ' 张（下一张：' + nextLabel + '）。是否继续？',
      confirmText: '继续',
      cancelText: '放弃这批',
      success: (res) => {
        if (res.confirm) { this._loadBatchItem(queue); return; }
        // 放弃：清空队列。此时若还想单独建，用户可回 AI 页重新点单张通道
        clearBatchQueue();
        wx.showToast({ title: '已放弃这批待建工单', icon: 'none' });
        let single = null;
        try { single = wx.getStorageSync(DRAFT_KEY); } catch (e) {}
        if (single && single.form) this._restoreDraft(single);
      }
    });
  },
  // 把队列当前项装进表单。队列 cursor 是"下一张要建的下标"，这里不改 cursor，
  // 只有保存成功（_advanceBatch）才推进——否则中途退出会跳张。
  _loadBatchItem(queue) {
    const item = queue.items[queue.cursor];
    if (!item || !item.form) {
      clearBatchQueue();
      wx.showToast({ title: '队列内容损坏，已清空', icon: 'none' });
      return;
    }
    // auto=true 表示用户选了"一路建到底"，保存成功后自跳续下一张；
    // 首次进入由 _askResumeBatch 确认，确认后即置 auto=true。
    const nextQueue = Object.assign({}, queue, { auto: true, hops: Number(queue.hops) || 0 });
    writeBatchQueue(nextQueue);
    this.setData({
      batchActive: true,
      batchIndex: queue.cursor + 1,
      batchTotal: queue.items.length
    });
    this._restoreDraft(item, { batchMode: true });
  },
  // opts.batchMode：来自批量队列的项。与单张草稿的差别只有两点——
  // ① 不清 DRAFT_KEY（那是单张通道的），② batchActive 已在上层置好。
  async _restoreDraft(draft, opts) {
    const batchMode = !!(opts && opts.batchMode);
    // 归属月：草稿里的月份优先，但仍需过一遍范围校验（存档期间可能已跨月，导致草稿月份越界）
    const today = this.data.todayMonth || currentMonthKey();
    const min = this.data.minMonth || shiftMonthKey(today, -BACKFILL_MAX_MONTHS);
    const draftMonth = String(draft.targetMonth || '');
    const target = (isMonthKey(draftMonth) && draftMonth <= today && draftMonth >= min) ? draftMonth : (this.data.targetMonth || today);
    this.setData({
      form: draft.form,
      targetMonth: target,
      isBackfill: target !== today,
      monthSettledHint: '',
      companyIndex: typeof draft.companyIndex === 'number' ? draft.companyIndex : -1,
      companyName: draft.companyName || '',
      templateIndex: typeof draft.templateIndex === 'number' ? draft.templateIndex : -1,
      templateName: draft.templateName || '',
      templateKeyword: draft.templateKeyword || '',
      imageList: draft.imageList || [],
      totalQuantity: draft.totalQuantity || 0
    }, async () => {
      this.recalculateTotal();
      // 恢复出补录月时同步跑一次"该月是否已有单据"的提示，避免用户凭空以为这是全新月份
      if (target !== today) this._checkMonthOccupied(target);
      if (draft.imageList && draft.imageList.length) {
        const urls = await this.resolveImageUrls(draft.imageList);
        this.setData({ imageUrlList: urls });
      }
    });
    // 批量模式下这张是从队列里装的，提示要能区分"第 3 / 5 张"
    if (batchMode) {
      wx.showToast({ title: '第 ' + this.data.batchIndex + ' / ' + this.data.batchTotal + ' 张已载入', icon: 'none' });
    } else {
      wx.showToast({ title: '草稿已恢复', icon: 'none' });
    }
  },

  // 批量建单：当前这张已落库 → 推进 cursor → 自跳续下一张，或收尾回 AI 页。
  // 三条硬约束：
  // ① cursor 单调递增，绝不回退（重复保存同一张不会把后面几张吞掉）
  // ② hops 累计自跳次数，超 BATCH_MAX_HOPS 立即断链（防 cursor 因任何原因没推进时死循环）
  // ③ 收尾必须清队列，否则下次进建单页还会弹"还有 0 张"
  _advanceBatch(styleNumber) {
    const queue = readBatchQueue();
    if (!queue) {
      // 队列已不在（例如被别处清掉）：当作普通新建收尾，别把用户困在这页
      this.setData({ batchActive: false, batchIndex: 0, batchTotal: 0 });
      wx.showToast({ title: '保存成功', icon: 'success' });
      setTimeout(() => { wx.switchTab({ url: '/pages/ai-hub/ai-hub' }); }, 500);
      return;
    }
    const nextCursor = queue.cursor + 1;
    const hops = (Number(queue.hops) || 0) + 1;
    const done = nextCursor;
    const total = queue.items.length;
    if (hops > BATCH_MAX_HOPS) {
      clearBatchQueue();
      this.setData({ batchActive: false, batchIndex: 0, batchTotal: 0 });
      wx.showModal({
        title: '批量建单已中止',
        content: '连续跳转次数异常（已建 ' + done + ' / ' + total + ' 张），为避免死循环已清空剩余队列。已保存的工单都在，剩余张数请回 AI 页重新点批量建单。',
        showCancel: false,
        success: () => { wx.switchTab({ url: '/pages/ai-hub/ai-hub' }); }
      });
      return;
    }
    if (nextCursor >= total) {
      clearBatchQueue();
      this.setData({ batchActive: false, batchIndex: 0, batchTotal: 0 });
      wx.showModal({
        title: '批量建单完成',
        content: '本批 ' + total + ' 张工单已全部保存。' + (styleNumber ? '\n最后一张：' + styleNumber : ''),
        confirmText: '去 AI 页',
        showCancel: false,
        success: () => { wx.switchTab({ url: '/pages/ai-hub/ai-hub' }); }
      });
      return;
    }
    writeBatchQueue({
      createdAt: queue.createdAt, cursor: nextCursor, hops: hops, auto: true, items: queue.items
    });
    wx.showToast({ title: '已建 ' + done + ' / ' + total + ' 张，续下一张', icon: 'none' });
    setTimeout(() => {
      // redirectTo 而非 navigateTo：建单页不能堆栈叠加，否则连开 5 张后返回要点 5 次
      wx.redirectTo({ url: '/pages/order-edit/order-edit' });
    }, 600);
  },

  async loadOptions() {
    try {
      const { companies, templates } = await dbUtils.getMasterData();
      const all = templates || [];
      const kw = String(this.data.templateKeyword || '').trim();
      this.setData({ companies: companies || [], templates: kw ? all.filter(x => x.templateName.includes(kw)) : all, allTemplates: all });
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
        // 编辑模式只读展示归属月，不参与保存（common 里不带 month，编辑不会移动已有工单的月份）
        targetMonth: isMonthKey(order.month) ? order.month : this.data.targetMonth,
        orderIsBackfill: !!order.isBackfill,
        isBackfill: false,
        monthSettledHint: '',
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
  // 选择归属月：只改"算哪个月的工资"，不动 createDate（录入时间仍由系统在保存时写当前时刻）
  pickTargetMonth(e) {
    const raw = String((e && e.detail && e.detail.value) || '');
    if (!isMonthKey(raw)) return;
    const today = this.data.todayMonth || currentMonthKey();
    const min = this.data.minMonth || shiftMonthKey(today, -BACKFILL_MAX_MONTHS);
    // picker 已用 start/end 约束，这里再兜一层：手改参数/机型差异都不能突破范围
    if (raw > today) { toast('归属月不能选未来月份'); return; }
    if (raw < min) { toast(`最多只能补录 ${BACKFILL_MAX_MONTHS} 个月内的工单`); return; }
    this.setData({ targetMonth: raw, isBackfill: raw !== today, monthSettledHint: '' }, () => {
      this._checkMonthOccupied(raw);
    });
  },
  // 目标月已有生产单 → 提示"该月数据已参与过核算"，但不拦保存（用户自行决定）。
  // 查询失败静默放行：这是提示性信息，不能因为读不到就把用户堵在保存前。
  async _checkMonthOccupied(monthKey) {
    if (!isMonthKey(monthKey)) return;
    try {
      const db = app.globalData.db || wx.cloud.database();
      const res = await db.collection('production_orders').where({ month: monthKey }).count();
      const n = Number(res && res.total) || 0;
      // 异步返回时用户可能已改选别的月份，丢弃过期结果
      if (this.data.targetMonth !== monthKey) return;
      if (n > 0) {
        this.setData({ monthSettledHint: `该月已有 ${n} 张生产单，可能已据此核算过工资；保存后该月金额会随之变化。` });
      }
    } catch (e) {
      console.warn('[order-edit] 归属月占用检查失败（按"未核算"处理，不阻断保存）:', e && e.message);
    }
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
    // 非数量字段走路径级更新，避免每次键入深拷贝全部明细并整数组重推；
    // 数量字段涉及码数联动计算（calcSizeStatus 原地变异 + 整行推送），保留原流程
    if (key !== 'quantity') {
      this.setData({ [`form.items[${index}].` + key]: e.detail.value });
      return;
    }
    this.setData({ [`quantityManuallyEdited.${index}`]: true });
    const items = this.cloneItems();
    items[index] = { ...items[index], [key]: e.detail.value };
    this.calcSizeStatus(items, index);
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
    const row = this.data.form.items[index];
    const desc = row ? `${row.garment === '其他' ? (row.customGarment || '自定义类型') : row.garment} ${row.color || ''}`.trim() : '该行';
    wx.showModal({
      title: '确认删除明细行',
      content: `将删除「${desc}」及已填写的数量、尺码配置，确定吗？`,
      confirmText: '删除',
      confirmColor: '#FF4D4F',
      success: res => {
        if (!res.confirm) return;
        const filtered = this.cloneItems().filter((_, i) => i !== index);
        const finalItems = filtered.length ? filtered : [createItem()];
        const newEdited = {};
        finalItems.forEach((_, i) => {
          const origIdx = i >= index ? i + 1 : i;
          newEdited[i] = this.data.quantityManuallyEdited?.[origIdx] || false;
        });
        this.setData({ 'form.items': finalItems, quantityManuallyEdited: newEdited }, () => this.recalculateTotal());
      }
    });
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
    if (!this.data.form.items[index] || !this.data.form.items[index].sizeConfig) return;
    // 路径级更新当前格，避免每次键入深拷贝全部明细并整数组重推；
    // 尺码名含路径特殊字符时回退整行更新，行为一致
    if (/[.[\]]/.test(String(size))) {
      const items = this.cloneItems();
      items[index].sizeConfig.sizeQty[size] = e.detail.value;
      this.setData({ 'form.items': items });
      return;
    }
    this.setData({ [`form.items[${index}].sizeConfig.sizeQty.` + size]: e.detail.value });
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
      // 与页面文案“最多 9 张”对齐：剩余可传张数封顶，防止反复追加超出上限
      const remain = 9 - this.data.imageList.length;
      if (remain <= 0) return toast('最多上传 9 张图片');
      const r = await wx.chooseImage({ count: Math.min(9, remain), sizeType: ['compressed'], sourceType: ['album', 'camera'] });
      if (!r.tempFilePaths || !r.tempFilePaths.length) return;
      wx.showLoading({ title: '上传中' });
      // 部分失败不连坐：allSettled 只收集成功项，避免一张失败整体作废却留下云存储孤儿文件
      const results = await Promise.allSettled(r.tempFilePaths.map(filePath =>
        wx.cloud.uploadFile({ cloudPath: `orders/${Date.now()}-${Math.random().toString(16).slice(2)}.jpg`, filePath })
      ));
      const newFileIDs = results.filter(x => x.status === 'fulfilled').map(x => x.value.fileID);
      const failed = results.length - newFileIDs.length;
      if (!newFileIDs.length) throw new Error('全部图片上传失败，请重试');
      const newUrls = await this.resolveImageUrls(newFileIDs);
      // fileID 与临时链接一次性同步更新，避免中间态下两个数组长度不一致导致删图错位
      this.setData({ imageList: this.data.imageList.concat(newFileIDs), imageUrlList: this.data.imageUrlList.concat(newUrls) });
      if (failed > 0) toast(`${failed} 张图片上传失败，已跳过`);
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
      // 每次识图都重新拍照/选图：不能复用款式照片第一张的 fileID，
      // 否则第二张单据永远识别的是旧图（此前"连续识别两张报图片准备失败"的根因）
      // sizeType 用 compressed（用户要求：免费版云存储空间有限）：
      // 原图 7MB 只留在手机本地临时目录由微信自动清理，云上只存矫正后的小图（几百 KB）；
      // 压缩图仍保留 EXIF 方向标记，横屏矫正不受影响
      const r = await wx.chooseImage({ count: 1, sizeType: ['compressed'], sourceType: ['album', 'camera'] });
      const rawPath = r.tempFilePaths[0];
      wx.showLoading({ title: '处理图片中', mask: true }); isLoading = true;
      // 横屏照片在此转正（EXIF 矫正 + 最长边压到 2560 + 抹掉 EXIF），失败逐层降级回原图
      const norm = await normalizeOcrImage(rawPath);
      const localPath = norm.filePath;
      const upload = await wx.cloud.uploadFile({ cloudPath: `orders/${Date.now()}-${Math.floor(Math.random() * 100000)}-ocr.jpg`, filePath: localPath });
      const fileID = upload.fileID;
      // 识图图片同时计入款式资料（与 chooseImages 相同的 9 张上限），imageUrlList 同步维护防网格错位
      if (this.data.imageList.length < 9) {
        const urls = await this.resolveImageUrls([fileID]);
        this.setData({ imageList: this.data.imageList.concat(fileID), imageUrlList: this.data.imageUrlList.concat(urls[0] || fileID) });
      }
      // 矫正过才把原图路径带上：识别为空时 ocr-extract 会自动回退原图重试（rawW/H=原图像素尺寸）
      const qs = `fileID=${encodeURIComponent(fileID)}&localPath=${encodeURIComponent(localPath)}` +
        (norm.rotated ? `&rawPath=${encodeURIComponent(rawPath)}&rotated=1&w=${norm.width}&h=${norm.height}&rawW=${norm.rawWidth || 0}&rawH=${norm.rawHeight || 0}` : '');
      wx.navigateTo({ url: `/pages/ocr-extract/ocr-extract?${qs}`, success: res => res.eventChannel.on('ocrResult', data => this.applyOcrResult(data)) });
    } catch (e) { if (e.errMsg && !e.errMsg.includes('cancel')) this.showSaveError('识图图片准备失败', e); } finally { if (isLoading) wx.hideLoading(); }
  },
  applyOcrResult(result) {
    const patch = {};
    if (result.styleNumber) patch['form.styleNumber'] = result.styleNumber;
    if (result.companyUnitPrice !== undefined && result.companyUnitPrice !== '') patch['form.companyUnitPrice'] = result.companyUnitPrice;
    if (result.fileID && !this.data.imageList.includes(result.fileID)) patch.imageList = this.data.imageList.concat(result.fileID);
    // 多颜色分尺码：每个颜色一行逐行回填（行数不足自动补行）。订单总数是跨色合计，
    // 不再塞进某一行——每行数量由 calcSizeStatus 自动取该色码数合计（手填过的行尊重用户输入）
    const colorList = Array.isArray(result.colors) ? result.colors.filter(c => c && Array.isArray(c.sizes) && c.sizes.length) : [];
    const useColors = colorList.length > 1 || (colorList.length === 1 && colorList[0].name);
    if (useColors) {
      const items = this.cloneItems();
      while (items.length < colorList.length) items.push(createItem());
      const edited = { ...(this.data.quantityManuallyEdited || {}) };
      colorList.forEach((c, i) => {
        if (c.name) items[i].color = c.name;
        items[i].sizeConfig = mergeOcrSizeConfig(items[i].sizeConfig, c.sizes);
        // 未手填的行清空数量，让"码数合计=行数量"自动回填为该色的合计
        if (!edited[i]) items[i].quantity = '';
        edited[i] = false;
        this.calcSizeStatus(items, i);
      });
      patch['form.items'] = items;
      patch.quantityManuallyEdited = edited;
    } else {
      // 单色（未分色）路径：尺码明细与总件数一起回填到第一行明细，行为与旧版完全一致
      const hasSizes = Array.isArray(result.sizes) && result.sizes.length;
      const hasQty = result.totalQuantity !== undefined && result.totalQuantity !== '';
      if (hasSizes || hasQty) {
        const items = this.cloneItems();
        if (items[0]) {
          if (hasSizes) items[0].sizeConfig = mergeOcrSizeConfig(items[0].sizeConfig, result.sizes);
          if (hasQty) items[0].quantity = result.totalQuantity;
          this.calcSizeStatus(items, 0);
        }
        patch['form.items'] = items;
      }
    }
    const company = this.data.companies.find(x => x.name === result.companyName);
    if (company) { patch.companyIndex = this.data.companies.findIndex(x => x._id === company._id); patch.companyName = company.name; patch['form.companyId'] = company._id; }
    this.setData(patch, () => this.recalculateTotal());
    if (result.companyName && !company) wx.showModal({ title: '公司未匹配', content: `识别到公司"${result.companyName}"，请在"合作公司"中手动选择或先到基础资料创建。`, showCancel: false });
    wx.showToast({ title: '识别内容已回填', icon: 'none' });
  },
  async saveOrder() {
    const f = this.data.form;
    // 保存前兜底规范化款号（自动/一键校准之外的最后保险），歧义字符同步常驻提示
    {
      const nr = normalizeStyleNumber(f.styleNumber);
      if (nr.value !== String(f.styleNumber || '')) {
        f.styleNumber = nr.value;
        this.setData({ 'form.styleNumber': nr.value });
      }
      this.setData({ styleNoHint: nr.warnings.length ? nr.warnings[0] : '' });
    }
    if (!f.styleNumber || !String(f.styleNumber).trim()) return toast('请填写款号');
    // 归属月校验（仅新建）：补录时归属月由用户指定，必须落在 [minMonth, 今天] 内。
    // 编辑模式不校验也不写 month —— 移动已核算月份的工单会影响工资，不在本功能范围。
    if (!this.data.isEdit) {
      const today = this.data.todayMonth || currentMonthKey();
      const min = this.data.minMonth || shiftMonthKey(today, -BACKFILL_MAX_MONTHS);
      const tm = String(this.data.targetMonth || '');
      if (!isMonthKey(tm)) return toast('请选择归属月份');
      if (tm > today) return toast('归属月不能选未来月份');
      if (tm < min) return toast(`最多只能补录 ${BACKFILL_MAX_MONTHS} 个月内的工单`);
    }
    if (!this.data.totalQuantity) return toast('请至少填写一行产品明细数量');
    // 数量必须是正整数（拦截 0、负数、小数与非数字输入）
    if (f.items.some(item => { const q = Number(item.quantity); return !Number.isInteger(q) || q <= 0; })) {
      return toast('产品明细数量必须为正整数（不能为 0、负数或小数）');
    }
    // 颜色必填：工序分配页（第二步）按颜色建立尺码/件数体系，
    // 没有颜色的明细行在报工时选不到颜色、无法录入件数，从源头拦住
    if (f.items.some(item => !String(item.color || '').trim())) {
      return toast('请为每行产品明细填写颜色（第二步分配工序需按颜色录入件数）');
    }
    // 尺码数量必须为非负整数，且已填的尺码合计需与该行数量一致（否则保存时被静默丢弃造成不一致）
    for (let i = 0; i < f.items.length; i++) {
      const item = f.items[i];
      if (!item.sizeConfig || !Array.isArray(item.sizeConfig.sizes) || !item.sizeConfig.sizes.length) continue;
      let sizeSum = 0, filled = 0;
      const bad = item.sizeConfig.sizes.some(s => {
        const raw = item.sizeConfig.sizeQty?.[s];
        if (raw === '' || raw == null) return false;
        const v = Number(raw);
        if (!Number.isInteger(v) || v < 0) return true;
        sizeSum += v; filled++;
        return false;
      });
      if (bad) return toast(`第 ${i + 1} 行的尺码数量必须为非负整数`);
      if (filled > 0 && sizeSum !== Number(item.quantity)) {
        return wx.showModal({ title: '尺码数量不一致', content: `第 ${i + 1} 行尺码合计 ${sizeSum} 件，与该行数量 ${Number(item.quantity)} 件不符，请修正后再保存。`, showCancel: false });
      }
    }
    // 同一产品类型+颜色不能重复（报工页按颜色建立尺码体系，重复行会被后者覆盖）
    const seen = new Set();
    for (const item of f.items) {
      const garment = String(item.garment === '其他' ? (item.customGarment || '').trim() : item.garment);
      const color = String(item.color || '').trim();
      const key = `${garment}__${color}`;
      if (seen.has(key)) return toast(`存在重复的明细行：${garment} ${color || '(未填颜色)'}，请合并或修改颜色`);
      seen.add(key);
    }
    if (f.items.some(item => item.garment === '其他' && !(item.customGarment || '').trim())) return toast('请填写自定义产品类型');
    if (!this.data.isEdit && !f.templateId) return toast('请选择工序模板');
    const styleNo = String(this.data.form.styleNumber || '').trim();
    const excludeOrderId = this.data.isEdit ? this.data.orderId : null;
    const missing = [];
    if (!f.companyId) missing.push('合作公司');
    if (String(f.companyUnitPrice ?? '').trim() === '' || !(Number(f.companyUnitPrice) >= 0)) missing.push('公司单价');
    if (!this.data.imageList.length) missing.push('款式图片');
    if (missing.length) {
      return wx.showModal({ title: '还有内容未填写', content: `尚未填写：${missing.join('、')}。是否继续保存？`, cancelText: '继续填写', confirmText: '继续保存', success: r => { if (r.confirm) this._finalizeSave(styleNo, excludeOrderId); } });
    }
    // 所有校验通过后，查重后再保存
    this._finalizeSave(styleNo, excludeOrderId);
  },

  // 保存终段统一入口：_saving 防重锁覆盖"查重 → 落库"整个网络窗口，连点/弱网重复触发直接忽略。
  // persistOrder 成功后不释放锁（内部已触发 redirectTo 离开本页），失败或被拦截则立即释放允许重试。
  async _finalizeSave(styleNo, excludeOrderId) {
    if (this._saving) return;
    this._saving = true;
    try {
      const blocked = await this.checkDuplicate(styleNo, true, excludeOrderId);
      if (blocked) { this._saving = false; return; }
      const ok = await this.persistOrder();
      if (!ok) this._saving = false;
    } catch (e) {
      this._saving = false;
      console.error('[saveOrder] 保存流程异常:', e);
      this.showSaveError('生产单保存失败', e);
    }
  },
  // 返回 true=已成功保存（页面即将跳转），false=保存被拦截或失败。供 _finalizeSave 决定是否释放防重锁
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
      return false;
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
        return false;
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

    // 构造提交数据（所有字段确保类型正确）
    const common = {
      companyId: String(f.companyId || ''),
      styleNumber: normalizeStyleNumber(f.styleNumber).value,
      items: items,
      totalQuantity: totalQuantity,
      companyUnitPrice: Number(f.companyUnitPrice || 0) || 0,
      imageList: Array.isArray(this.data.imageList) ? this.data.imageList : []
    };

    try {
      wx.showLoading({ title: '保存中', mask: true });

      if (isEdit) {
        // 工票一致性防线（与订单详情页保持一致）：
        // 1) 已有报工记录的产品/颜色行不允许在此删除；2) 数量不允许减到低于已报工数。
        // 否则订单与工票脱钩，报工进度、工资统计都会错乱。
        const wdRes = await dbUtils.getAll(() => db.collection('work_details').where({ orderId, isRevoked: false }));
        const tickets = wdRes.data || [];
        if (tickets.length) {
          // 口径：每道工序都要把同样的件数各做一遍（详情页进度分母=订单数量），
          // 所以"已报工下限"取各工序报工合计的最大值，不能跨工序求和
          //（4 道工序各报 216 件是正常数据，求和得 864 会把合法编辑误判为超报）。
          const perProcess = {};
          tickets.forEach(t => {
            const k = `${String(t.garment || '')}__${String((t.color || '').trim())}`;
            const p = String(t.processName || '');
            if (!perProcess[k]) perProcess[k] = {};
            perProcess[k][p] = (perProcess[k][p] || 0) + (Number(t.completedQuantity) || 0);
          });
          const reported = {};
          Object.keys(perProcess).forEach(k => {
            reported[k] = Math.max.apply(null, Object.values(perProcess[k]));
          });
          const newKeys = new Set(items.map(it => `${it.garment}__${it.color}`));
          const removedKeys = Object.keys(reported).filter(k => !newKeys.has(k));
          if (removedKeys.length) {
            wx.hideLoading();
            const names = removedKeys.map(k => k.split('__').join(' ')).join('、');
            wx.showModal({
              title: '无法保存',
              content: `以下产品/颜色已有报工记录，不能删除：${names}。\n如需调整请先到订单详情页处理工票。`,
              showCancel: false
            });
            return false;
          }
          const shortRows = items.filter(it => {
            const k = `${it.garment}__${it.color}`;
            return reported[k] != null && it.quantity < reported[k];
          });
          if (shortRows.length) {
            wx.hideLoading();
            const names = shortRows.map(it => `${it.garment} ${it.color}（单工序最高已报工 ${reported[`${it.garment}__${it.color}`]} 件，新数量 ${it.quantity} 件不足）`).join('、');
            wx.showModal({ title: '无法保存', content: `明细数量不能低于已报工数：${names}。`, showCancel: false });
            return false;
          }
        }
        await dbUtils.updateWithVersion('production_orders', orderId, this.loadedVersion || 0, common);
        dbUtils.notifyDataChanged('order');
        wx.hideLoading();
        wx.showToast({ title: '修改成功' });
        setTimeout(() => {
          wx.redirectTo({ url: `/pages/order-detail/order-detail?id=${orderId}` });
        }, 500);
        return true;
      } else {
        // 新建模式：add
        const template = this.data.allTemplates.find(x => x._id === f.templateId);
        if (!template) {
          wx.hideLoading();
          toast('模板不存在，请重新选择');
          return false;
        }
        const now = new Date();
        // 归属月由用户指定（补录上月时 ≠ 今天所在月），createDate 始终是真实录入时间。
        // 二者严格分离：month 决定工资/报表归属，createDate 决定"什么时候录的"，
        // 后者绝不参与工资口径，也不能被补录改写。
        const targetMonth = isMonthKey(this.data.targetMonth)
          ? this.data.targetMonth
          : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
        const addData = {
          ...common,
          templateId: String(f.templateId),
          templateSnapshot: JSON.parse(JSON.stringify(template.processes || [])),
          status: '进行中',
          createDate: now,
          month: targetMonth,
          // 补录标记：仅供列表/详情区分"事后补录"与"当月实时录入"，不参与任何金额计算
          isBackfill: targetMonth !== `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`,
          _version: 0
        };
        const addRes = await db.collection('production_orders').add({ data: addData });
        dbUtils.notifyDataChanged('order');
        this._clearDraft(); // 已正式落库，草稿作废
        this._draftHandled = true; // 标记已正式保存，阻止随后 redirectTo→onUnload 把已落库订单又存回草稿

        wx.hideLoading();

        // 批量建单：这张存好后推进 cursor，接着自跳建下一张；队列空了就回 AI 页。
        // 不能走 redirectTo 到订单详情——那会把用户从批量流程里踢出去。
        if (this.data.batchActive) {
          this._advanceBatch(addData.styleNumber);
          return true;
        }

        wx.showToast({ title: '保存成功' });
        setTimeout(() => {
          wx.redirectTo({ url: `/pages/order-detail/order-detail?id=${addRes._id}` });
        }, 500);
        return true;
      }
    } catch (e) {
      try { wx.hideLoading(); } catch (hideErr) {}

      if (dbUtils.isConflict(e)) {
        wx.showModal({
          title: '保存冲突',
          content: '该生产单刚刚被其他管理员修改过。为避免覆盖他人改动，请返回订单列表重新进入编辑页。',
          showCancel: false
        });
        return false;
      }
      this.showSaveError('生产单保存失败', e);
      return false;
    }
  },
  showSaveError(title, error) { console.error(title, error); wx.showModal({ title, content: String(error?.errMsg || error?.message || '未知错误，请检查云数据库集合和权限设置。').slice(0, 300), showCancel: false }); },

  // ================= 款号查重 =================

  // 款号输入框失焦：先自动校准，再用校准结果查重
  onStyleNoBlur(e) {
    const raw = e.detail.value;
    const nr = normalizeStyleNumber(raw);
    const patch = {
      duplicateWarnings: [],
      duplicateTotal: 0,
      styleNoHint: nr.warnings.length ? nr.warnings[0] : ''
    };
    if (nr.value !== String(raw || '')) patch['form.styleNumber'] = nr.value;
    this.setData(patch);
    if (nr.changed) wx.showToast({ title: '已自动校准款号', icon: 'none' });
    const excludeOrderId = this.data.isEdit ? this.data.orderId : null;
    this.checkDuplicate(nr.value, false, excludeOrderId);
  },

  // 一键“校准”按钮：规范化当前款号，随后按结果重新查重
  onNormalizeStyle() {
    const raw = String(this.data.form.styleNumber || '');
    const nr = normalizeStyleNumber(raw);
    const patch = { styleNoHint: nr.warnings.length ? nr.warnings[0] : '' };
    if (nr.value !== raw) patch['form.styleNumber'] = nr.value;
    this.setData(patch);
    if (nr.changed) {
      wx.showToast({ title: nr.changes.length ? `已校准：${nr.changes.slice(0, 2).join('，')}` : '已校准款号', icon: 'none' });
    } else if (!nr.warnings.length) {
      wx.showToast({ title: '款号格式标准', icon: 'none' });
    }
    const excludeOrderId = this.data.isEdit ? this.data.orderId : null;
    if (nr.value) this.checkDuplicate(nr.value, false, excludeOrderId);
  },

  // 手动查重按钮
  onManualCheck() {
    const styleNo = String(this.data.form.styleNumber || '').trim();
    this.checkDuplicate(styleNo, true);
  },

  // 切换查重范围（月 ↔ 年）
  toggleDuplicateRange() {
    const next = this.data.duplicateRange === 'month' ? 'year' : 'month';
    this.setData({ duplicateRange: next });
    const styleNo = String(this.data.form.styleNumber || '').trim();
    if (styleNo) {
      const excludeOrderId = this.data.isEdit ? this.data.orderId : null;
      this.checkDuplicate(styleNo, false, excludeOrderId);
    }
  },

  // 查重核心逻辑
  async checkDuplicate(styleNo, showModalOnMatch, excludeOrderId = null) {
    if (!styleNo) { this.setData({ duplicateWarnings: [], duplicateTotal: 0 }); return false; }
    try {
      const results = await dbUtils.checkDuplicateStyleNo(
        styleNo,
        this.data.duplicateRange,
        this.data.companies,
        excludeOrderId,
        // 补录时查重必须跟着"归属月"走，否则补上月的单查的是本月，
        // 上月已有同款号查不出来，会重复建单。编辑模式沿用该单自己的月份。
        this.data.targetMonth
      );
      this.setData({ duplicateWarnings: results.slice(0, 3), duplicateTotal: results.length });
      if (showModalOnMatch && results.length > 0) {
        const lines = results.map(r => {
          const date = dbUtils.formatDate(r.createdAt);
          return `• ${r.styleNo}（${r.company}，${date}）相似度 ${Math.round(r.similarity * 100)}%`;
        });
        return new Promise(resolve => {
          wx.showModal({
            title: '发现相似款号',
            content: `发现 ${results.length} 条相似款号：\n\n${lines.join('\n')}`,
            confirmText: '继续添加',
            cancelText: '取消',
            success: res => {
              if (res.confirm) resolve(false);  // 不阻塞，继续保存
              else resolve(true);  // 用户取消，阻塞保存
            }
          });
        });
      }
      return false;
    } catch (e) {
      console.warn('[checkDuplicate] 查重失败:', e);
      return false; // 查重失败静默，不阻塞保存
    }
  }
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

// OCR 尺码回填：识别到的码覆盖其数量，原有未被识别到的码保留；sizes 按规范顺序重排
function mergeOcrSizeConfig(oldCfg, sizes) {
  const sizeQty = {};
  const old = oldCfg && oldCfg.sizeQty && typeof oldCfg.sizeQty === 'object' ? oldCfg.sizeQty : {};
  Object.keys(old).forEach(k => {
    const v = Number(old[k]);
    if (Number.isFinite(v) && v > 0) sizeQty[k] = v;
  });
  (sizes || []).forEach(x => {
    if (!x || !x.name) return;
    const v = Number(x.qty);
    if (Number.isFinite(v) && v > 0) sizeQty[String(x.name)] = v;
  });
  const names = Object.keys(sizeQty);
  if (!names.length) return oldCfg || null;
  names.sort((a, b) => ocrSizeOrder(a) - ocrSizeOrder(b));
  const hasAlpha = names.some(n => ALPHA_SIZES.includes(n));
  return { mode: hasAlpha ? 'alpha' : 'number', sizes: names, sizeQty };
}

function ocrSizeOrder(name) {
  const idx = ALPHA_SIZES.indexOf(name);
  if (idx >= 0) return idx;
  const n = Number(name);
  return Number.isInteger(n) && n >= 100 && n <= 250 ? n : 9999;
}
