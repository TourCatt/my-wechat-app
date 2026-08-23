const app = getApp();
const dbUtils = require('../../数据库工具类');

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
  '精益求精，严抓细节，打造高品质生产标准。',
  '今日事今日毕，每一件工单都及时跟进。',
  '品质是生产的生命线，守住底线才有口碑。',
  '效率来自有序，细节决定成败。',
  '认真对待每道工序，不辜负每份信任。',
  '再小的订单也全力以赴，再忙也要保证品质。',
  '先求做得对，再求做得快，慢即是快。',
  '做工有诚意，出货有保障，合作才长久。',
  '今天的严格标准，是明天的客户口碑。',
  '踏实走好每一步，产量与质量都要兼顾。',
  '早安排、勤检查、常沟通，生产顺顺当当。'
];

Component({
  options: {
    styleIsolation: 'apply-shared'
  },
  properties: {
    active: { type: Boolean, value: false }
  },
  data: {
    contentReady: false,  // 骨架屏懒加载：首次激活时延迟渲染真实内容

    // 月份：格式 'YYYY-MM'，与汇总报表保持一致
    activeMonth: '',
    todayMonth: '',

    // 公司筛选
    companyFilter: [],
    activeCompany: '',

    // 聚合后分组数据
    grouped: [],

    // 统计（跟随当前月份/公司筛选，不含 activeFilter）
    stats: { total: 0, running: 0, done: 0 },

    dailyQuote: '',
    quoteIndex: 0,

    // 当前选中的状态 Tab（全部/进行中/已完成）——直接联动下方列表
    activeFilter: 'all',

    // 搜索面板
    searchOpen: false,
    searchKeyword: '',
    searchScope: 'month', // 'month' 当月 | 'all' 全局
    searchStatus: 'all', // 'all' | '进行中' | '已完成'
    searchActive: false,
    refreshing: false
  },
  lifetimes: {
    attached() {
      this._attached = true;
      // 默认选本月（与汇总报表 pickMonth 初始化一致）
      const d = new Date();
      const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      this.setData({ activeMonth: month, todayMonth: month });
    },
    detached() {
      if (this._searchTimer) clearTimeout(this._searchTimer);
    }
  },
  observers: {
    // 滑动/点击切换进入本 Tab 时加载数据
    active(v) {
      if (v) this.onActivate();
    }
  },
  methods: {
    // 进入本页：换鸡汤 + 加载数据（带节流，避免初始时与宿主 onShow 重复加载）
    onActivate() {
      const now = Date.now();
      if (now - (this._lastLoad || 0) < 800) return;
      this._lastLoad = now;
      this.refreshQuote();
      this.load();
      // 骨架屏懒加载：首次激活时延迟 200ms 渲染真实内容，先显示骨架屏避免卡顿
      if (!this.data.contentReady) {
        setTimeout(() => {
          this.setData({ contentReady: true });
        }, 200);
      }
    },
    // 下拉刷新入口（宿主页面回调）。与 onActivate 共用节流：
    // 冷启动时 observer 触发的加载与宿主 onShow 的刷新只执行一次，避免双倍请求
    refresh(force = false) {
      const now = Date.now();
      if (!force && now - (this._lastLoad || 0) < 800) return Promise.resolve();
      this._lastLoad = now;
      this.refreshQuote();
      return this.load(force);
    },

    // 下拉刷新（scroll-view refresher）
    async onPullRefresh() {
      this.setData({ refreshing: true });
      await this.refresh(true);
      this.setData({ refreshing: false });
    },

    // 随机换一条鸡汤，避免与上一条重复
    refreshQuote() {
      let index = Math.floor(Math.random() * QUOTES.length);
      if (QUOTES.length > 1 && index === this.data.quoteIndex) {
        index = (index + 1) % QUOTES.length;
      }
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

    async load(force = false) {
      // 命中新鲜缓存（启动预取 / 上次加载回写）直接渲染，不发网络请求，
      // 消除切回本 Tab 时的等待
      const cached = dbUtils.getMemCache('tab_home');
      if (!force && cached) {
        this._applyHomeData(cached.orders, cached.companies);
        return;
      }
      try {
        const db = app.globalData.db || wx.cloud.database();
        const [ordersRes, companiesRes] = await Promise.all([
          dbUtils.getAll(() => db.collection('production_orders').orderBy('createDate', 'desc')),
          dbUtils.getAll(() => db.collection('companies'))
        ]);
        dbUtils.setMemCache('tab_home', { orders: ordersRes.data || [], companies: companiesRes.data || [] });
        this._applyHomeData(ordersRes.data, companiesRes.data);
      } catch (e) {
        wx.showToast({ title: '加载失败', icon: 'none' });
      }
    },

    // 将原始订单/公司数据映射为渲染结构（网络结果与缓存共用）
    _applyHomeData(orders, companies) {
      const map = Object.fromEntries((companies || []).map(x => [x._id, x.name]));
      const allOrders = (orders || []).map(x => {
        const d = new Date(x.createDate);
        const valid = !Number.isNaN(d.getTime());
        return {
          ...x,
          companyName: map[x.companyId] || '未知公司',
          companyShort: (map[x.companyId] || '未').slice(0, 1),
          dateText: dbUtils.formatDate(x.createDate),
          // createDate 缺失/非法时置空（否则生成 "NaN-NaN"，该单从月份视图中静默消失）
          monthKey: valid ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` : ''
        };
      });
      // 全量订单只存实例字段不进 data：WXML 只渲染聚合后的 grouped，
      // 避免同一批订单以 allOrders + grouped 双份形式重复序列化传输
      this._allOrders = allOrders;
      this._refreshGrouped();
    },

    // ── 搜索面板 ──
    toggleSearch() {
      if (this.data.searchOpen) {
        if (this._searchTimer) clearTimeout(this._searchTimer);
        this.setData({ searchOpen: false, searchKeyword: '', searchScope: 'month', searchStatus: 'all' });
        this._refreshGrouped();
      } else {
        this.setData({ searchOpen: true });
      }
    },
    onSearchInput(e) {
      this.setData({ searchKeyword: e.detail.value });
      if (this._searchTimer) clearTimeout(this._searchTimer);
      this._searchTimer = setTimeout(() => this._refreshGrouped(), 300);
    },
    toggleSearchScope() {
      this.setData({ searchScope: this.data.searchScope === 'month' ? 'all' : 'month' }, () => this._refreshGrouped());
    },
    pickSearchStatus(e) {
      const status = e.currentTarget.dataset.status;
      if (status === this.data.searchStatus) return;
      this.setData({ searchStatus: status }, () => this._refreshGrouped());
    },

    // 搜索筛选基础数据（关键词 + 状态 + 当月/全局）
    _searchBase() {
      const { activeMonth, searchKeyword, searchStatus, searchScope, searchOpen } = this.data;
      const allOrders = this._allOrders || [];
      const active = searchOpen && (String(searchKeyword || '').trim() || searchStatus !== 'all' || searchScope === 'all');
      let list = allOrders;
      if (searchScope !== 'all') {
        list = list.filter(o => o.monthKey === activeMonth);
      }
      if (active && String(searchKeyword || '').trim()) {
        const kw = String(searchKeyword).trim().toLowerCase();
        list = list.filter(o =>
          String(o.styleNumber || '').toLowerCase().includes(kw) ||
          String(o.companyName || '').toLowerCase().includes(kw)
        );
      }
      if (active && searchStatus !== 'all') {
        list = list.filter(o => o.status === searchStatus);
      }
      return { list, active };
    },

    // 根据 activeMonth + activeCompany + activeFilter + 搜索条件联合筛选并重新聚合
    _refreshGrouped() {
      const { activeCompany, activeFilter } = this.data;
      const { list, active } = this._searchBase();

      // 1. 统计数字：基于月份 + 搜索条件（不含 activeFilter / activeCompany），始终展示全局数据
      const stats = {
        total:   list.length,
        running: list.filter(o => o.status === '进行中').length,
        done:    list.filter(o => o.status === '已完成').length
      };

      // 2. 应用状态 Tab 联动筛选
      let filtered = list;
      if (activeFilter === 'inProgress') {
        filtered = list.filter(o => o.status === '进行中');
      } else if (activeFilter === 'completed') {
        filtered = list.filter(o => o.status === '已完成');
      }

      // 3. 构建公司快筛列表（只含当前筛选结果中有数据的公司，状态 Tab 变化时自动更新）
      const companySet = new Map();
      filtered.forEach(o => {
        const key = o.companyId || '__none__';
        if (!companySet.has(key)) companySet.set(key, o.companyName);
      });
      const companyFilter = [
        { id: '', name: '全部' },
        ...Array.from(companySet.entries()).map(([id, name]) => ({ id, name }))
      ];

      // 4. 应用公司筛选
      if (activeCompany) {
        filtered = filtered.filter(o => (o.companyId || '__none__') === activeCompany);
      }

      // 5. 按公司聚合分组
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

      this.setData({ grouped, companyFilter, stats, searchActive: active });
    },

    createOrder() {
      wx.navigateTo({ url: '/pages/order-edit/order-edit' });
    },

    openOrder(e) {
      wx.navigateTo({ url: `/pages/order-detail/order-detail?id=${e.currentTarget.dataset.id}` });
    },

    // ── 状态 Tab 点击：直接联动筛选下方列表（非弹窗） ──
    pickStatus(e) {
      const filter = e.currentTarget.dataset.filter;
      if (filter === this.data.activeFilter) return;
      this.setData({ activeFilter: filter }, () => this._refreshGrouped());
    }
  }
});