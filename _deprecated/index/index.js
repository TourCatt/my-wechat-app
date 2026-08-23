const app = getApp();

const QUOTES = [
  '今天也把每一件衣服做好，细节成就品质。',
  '一针一线皆匠心，专注出精品。',
  '专注当下的每道工序，时间自会犒赏用心的人。',
  '日日行不怕千万里，常常做不怕千万事。',
  '把平凡的事情做到极致，就是非凡。',
  '严控品质，准时交付，以诚信赢得长远信任。',
  '心怀匠心，精工细作；踏实前行，步步生花。',
  '每一份认真付出，都将织就美好的收获。',
  '保持专注与热爱，今天的汗水是明天的底气。',
  '精益求精，严抓细节，打造高品质生产标准。'
];

function formatDate(value) {
  const d = new Date(value);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

Page({
  data: {
    allOrders: [],

    // 月份：格式 'YYYY-MM'，与汇总报表保持一致
    activeMonth: '',

    // 公司筛选
    companyFilter: [],
    activeCompany: '',

    // 聚合后分组数据
    grouped: [],

    // 统计（全量，不受月份/公司筛选影响）
    stats: { total: 0, running: 0, done: 0 },

    dailyQuote: '',
    quoteIndex: 0,

    // 统计数字点击 → 筛选生产单列表弹窗
    showOrderListModal: false,
    orderListFilter: 'all',
    orderListTitle: '',
    filteredOrderList: []
  },

  onLoad() {
    this.initDailyQuote();
    // 默认选本月（与汇总报表 pickMonth 初始化一致）
    const d = new Date();
    const activeMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    this.setData({ activeMonth });
  },

  onShow() {
    if (!this.data.dailyQuote) this.initDailyQuote();
    this.load();
  },

  initDailyQuote() {
    const today = new Date();
    const daySeed = today.getFullYear() * 1000 + (today.getMonth() + 1) * 31 + today.getDate();
    const index = daySeed % QUOTES.length;
    this.setData({ quoteIndex: index, dailyQuote: QUOTES[index] });
  },

  nextQuote() {
    const nextIdx = (this.data.quoteIndex + 1) % QUOTES.length;
    this.setData({ quoteIndex: nextIdx, dailyQuote: QUOTES[nextIdx] });
  },

  // ── 与汇总报表完全相同的月份选择回调 ──
  pickMonth(e) {
    this.setData({ activeMonth: e.detail.value, activeCompany: '' }, () => {
      this._refreshGrouped();
    });
  },

  // 公司筛选切换
  selectCompany(e) {
    const id = e.currentTarget.dataset.id;
    if (id === this.data.activeCompany) return;
    this.setData({ activeCompany: id }, () => this._refreshGrouped());
  },

  // 折叠展开公司分组
  toggleGroup(e) {
    const idx = Number(e.currentTarget.dataset.index);
    const grouped = this.data.grouped.map((g, i) =>
      i === idx ? { ...g, open: !g.open } : g
    );
    this.setData({ grouped });
  },

  async load() {
    try {
      const db = app.globalData.db || wx.cloud.database();
      const [ordersRes, companiesRes] = await Promise.all([
        getAll(db.collection('production_orders').orderBy('createDate', 'desc')),
        getAll(db.collection('companies'))
      ]);

      const map = Object.fromEntries(companiesRes.data.map(x => [x._id, x.name]));
      const allOrders = ordersRes.data.map(x => {
        const d = new Date(x.createDate);
        return {
          ...x,
          companyName: map[x.companyId] || '未知公司',
          companyShort: (map[x.companyId] || '未').slice(0, 1),
          dateText: formatDate(x.createDate),
          monthKey: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
        };
      });

      this.setData({ allOrders });
      this._refreshGrouped();
    } catch (e) {
      wx.showToast({ title: '加载失败', icon: 'none' });
    }
  },

  // 根据 activeMonth + activeCompany 重新聚合
  _refreshGrouped() {
    const { allOrders, activeMonth, activeCompany } = this.data;

    // 1. 按月份过滤
    let filtered = allOrders.filter(o => o.monthKey === activeMonth);

    // ── 统计数字跟着月份走 ──
    const stats = {
      total:   filtered.length,
      running: filtered.filter(o => o.status === '进行中').length,
      done:    filtered.filter(o => o.status === '已完成').length
    };

    // 2. 构建公司快筛列表（只含当月有数据的公司）
    const companySet = new Map();
    filtered.forEach(o => {
      const key = o.companyId || '__none__';
      if (!companySet.has(key)) companySet.set(key, o.companyName);
    });
    const companyFilter = [
      { id: '', name: '全部' },
      ...Array.from(companySet.entries()).map(([id, name]) => ({ id, name }))
    ];

    // 3. 按公司进一步过滤
    if (activeCompany) {
      filtered = filtered.filter(o => (o.companyId || '__none__') === activeCompany);
    }

    // 4. 按公司聚合分组
    const groupMap = new Map();
    filtered.forEach(o => {
      const key = o.companyId || '__none__';
      if (!groupMap.has(key)) {
        groupMap.set(key, {
          companyId:   key,
          companyName: o.companyName,
          avatarText:  o.companyShort,
          orders: [],
          open: false
        });
      }
      groupMap.get(key).orders.push(o);
    });

    const grouped = Array.from(groupMap.values()).map(g => ({
      ...g,
      styleCount:   g.orders.length,
      totalQty:     g.orders.reduce((s, o) => s + (Number(o.totalQuantity) || 0), 0),
      runningCount: g.orders.filter(o => o.status === '进行中').length,
      doneCount:    g.orders.filter(o => o.status === '已完成').length
    }));

    this.setData({ grouped, companyFilter, stats });
  },

  createOrder() {
    wx.navigateTo({ url: '/pages/order-edit/order-edit' });
  },

  openOrder(e) {
    wx.navigateTo({ url: `/pages/order-detail/order-detail?id=${e.currentTarget.dataset.id}` });
  },

  // ── 统计数字点击 → 筛选生产单列表弹窗 ──
  openOrderList(e) {
    const filter = e.currentTarget.dataset.filter;
    const { allOrders, activeMonth } = this.data;
    // 只统计当前选中月份的生产单
    const monthOrders = allOrders.filter(o => o.monthKey === activeMonth);
    let list = monthOrders;
    let title = '全部生产单';
    if (filter === 'inProgress') {
      list = monthOrders.filter(o => o.status === '进行中');
      title = '进行中的生产单';
    } else if (filter === 'completed') {
      list = monthOrders.filter(o => o.status === '已完成');
      title = '已完成的生产单';
    }
    // 按创建时间倒序
    list = [...list].sort((a, b) => new Date(b.createDate) - new Date(a.createDate));
    this.setData({ showOrderListModal: true, orderListFilter: filter, orderListTitle: title, filteredOrderList: list });
  },
  closeOrderListModal() {
    this.setData({ showOrderListModal: false });
  },
  preventMove() {}
});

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
