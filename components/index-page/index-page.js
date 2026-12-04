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
    refreshing: false,

    // 款号查重
    showDupCheck: false,
    dupCheckResults: [],
    dupCheckTotal: 0,
    dupCheckRange: 'month',
    dupCheckLoading: false,
    dupCheckCheckedOnce: false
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
  pageLifetimes: {
    // 所在页面显示（含从编辑/详情页 navigateBack 返回、switchTab）时：
    // 有"订单数据已变更"标志就强制刷新，绕开内存缓存与节流，保证返回即看到最新工单
    show() {
      // 仅当本组件是当前可见 Tab 时才消费标志，避免在其他宿主页面里隐藏时提前消费
      if (!this.properties.active) return;
      try {
        if (wx.getStorageSync('needRefreshOrderList')) {
          wx.removeStorageSync('needRefreshOrderList');
          // 强制兜底：宿主 onShow 已触发加载则 single-flight 复用；宿主漏刷则由此强制重拉
          this.load(true);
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

    // single-flight：返回页面瞬间宿主 onShow 与组件 show 会连续触发加载，
    // 复用同一个进行中的请求，保证只发一次网络（强制语义以本次 force 为准）
    load(force = false) {
      if (this._loadPromise) return this._loadPromise;
      this._loadPromise = this._doLoad(force).finally(() => { this._loadPromise = null; });
      return this._loadPromise;
    },
    async _doLoad(force = false) {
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
        // 归属月优先取 month 字段（补录单在这里与"录入时间"分离）：
        // 补录上月的单 createDate 是今天，若仍用 createDate 派生，它会出现在本月列表里而不是上月。
        // month 缺失/格式非法时才回退 createDate 派生，保持历史数据行为不变。
        const monthField = String(x.month || '').trim();
        const monthKey = /^\d{4}-\d{2}$/.test(monthField)
          ? monthField
          : (valid ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` : '');
        return {
          ...x,
          companyName: map[x.companyId] || '未知公司',
          companyShort: (map[x.companyId] || '未').slice(0, 1),
          dateText: dbUtils.formatDate(x.createDate),
          isBackfill: !!x.isBackfill,
          // createDate 缺失/非法时置空（否则生成 "NaN-NaN"，该单从月份视图中静默消失）
          monthKey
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

      const grouped = Array.from(groupMap.values()).map(g => {
        // 组内按创建时间倒序（与卡片日期展示一致）；再按月分段：
        // 全局搜索/跨月浏览时公司组内插"月份分隔条"，单月视图不加避免噪音。
        // 注意：克隆后再标注，绝不写回 _allOrders 的原对象（否则上轮筛选的标注会残留到下轮）
        const orders = g.orders.slice().sort((a, b) => {
          const ta = new Date(a.createDate).getTime() || 0;
          const tb = new Date(b.createDate).getTime() || 0;
          return tb - ta;
        }).map(o => ({ ...o }));
        const monthStat = new Map();
        orders.forEach(o => {
          const mk = o.monthKey || '';
          if (!monthStat.has(mk)) monthStat.set(mk, { count: 0, qty: 0 });
          const st = monthStat.get(mk);
          st.count += 1;
          st.qty += Number(o.totalQuantity) || 0;
        });
        if (monthStat.size > 1) {
          const seen = new Set();
          orders.forEach(o => {
            const mk = o.monthKey || '';
            if (seen.has(mk)) return;
            seen.add(mk);
            const st = monthStat.get(mk);
            const label = mk ? `${mk.slice(0, 4)}年${parseInt(mk.slice(5, 7), 10)}月` : '无日期';
            o.monthHeader = `${label} · ${st.count} 款 / ${st.qty} 件`;
          });
        }
        return {
          ...g,
          orders,
          styleCount:   orders.length,
          totalQty:     orders.reduce((s, o) => s + (Number(o.totalQuantity) || 0), 0),
          runningCount: orders.filter(o => o.status === '进行中').length,
          doneCount:    orders.filter(o => o.status === '已完成').length
        };
      });

      this.setData({ grouped, companyFilter, stats, searchActive: active });
    },

    createOrder() {
      // 带上当前筛选月份：新建页据此把"归属月"默认设成用户正在看的这个月。
      // 用户在列表里筛到 9 月再点新建，是要补 9 月的单，不能默认落到当前自然月。
      const m = String(this.data.activeMonth || '').trim();
      const q = /^\d{4}-\d{2}$/.test(m) ? ('?month=' + m) : '';
      wx.navigateTo({ url: '/pages/order-edit/order-edit' + q });
    },

    openOrder(e) {
      wx.navigateTo({ url: `/pages/order-detail/order-detail?id=${e.currentTarget.dataset.id}` });
    },

    // ================= 款号查重 =================

    openDupCheck() {
      this.setData({ showDupCheck: true, dupCheckResults: [], dupCheckTotal: 0, dupCheckLoading: false, dupCheckCheckedOnce: false });
    },

    closeDupCheck() {
      this.setData({ showDupCheck: false, dupCheckResults: [], dupCheckTotal: 0, dupCheckLoading: false });
    },

    toggleDupRange() {
      const next = this.data.dupCheckRange === 'month' ? 'year' : 'month';
      this.setData({ dupCheckRange: next });
    },

    async doDupCheck() {
      if (this.data.dupCheckLoading) return;
      this.setData({ dupCheckLoading: true, dupCheckResults: [], dupCheckTotal: 0 });
      try {
        const db = app.globalData.db || wx.cloud.database();
        const range = this.data.dupCheckRange;
        let query = db.collection('production_orders');
        if (range === 'month') {
          // 跟随顶部月份选择器所选月份（而非自然月）：用户切到 9 月查重时，
          // 查的就是 9 月，所见即所查。activeMonth 异常缺失时兜底当前自然月。
          const d = new Date();
          const fallback = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
          const month = this.data.activeMonth || fallback;
          query = query.where({ month });
        }
        const result = await dbUtils.getAll(() => query);
        const orders = result.data || [];

        const { companies } = await dbUtils.getMasterData();
        const companyMap = {};
        (companies || []).forEach(function(c) { if (c._id) companyMap[c._id] = c.name || '未知公司'; });

        // 按标准化款号聚类（Levenshtein 相似度 >= 90%）
        const clusters = [];
        for (let i = 0; i < orders.length; i++) {
          const norm = dbUtils.normalizeStyleNo(orders[i].styleNumber || '');
          if (!norm) continue;
          let matched = false;
          for (let j = 0; j < clusters.length; j++) {
            const dist = dbUtils.levenshteinDistance(norm, clusters[j].norm);
            const maxLen = Math.max(norm.length, clusters[j].norm.length);
            const sim = maxLen === 0 ? 1.0 : 1 - dist / maxLen;
            if (sim >= 0.9) {
              clusters[j].members.push(orders[i]);
              matched = true;
              break;
            }
          }
          if (!matched) {
            clusters.push({ norm: norm, members: [orders[i]] });
          }
        }

        const dupes = clusters
          .filter(function(c) { return c.members.length >= 2; })
          .map(function(c) {
            return {
              styleNo: c.members[0].styleNumber || '',
              count: c.members.length,
              orders: c.members.map(function(o, i) {
                return {
                  _k: i,
                  _id: o._id,
                  company: companyMap[o.companyId] || '未知公司',
                  date: dbUtils.formatDate(o.createDate || o.createdAt || '')
                };
              })
            };
          })
          .sort(function(a, b) { return b.count - a.count; });

        this.setData({ dupCheckResults: dupes, dupCheckTotal: dupes.length, dupCheckCheckedOnce: true });
      } catch (e) {
        console.warn('[doDupCheck] 批量查重失败:', e);
      } finally {
        this.setData({ dupCheckLoading: false });
      }
    },

    dupStopProp() {},

    // 查重结果点击：保留弹窗与结果，直接打开该工单的编辑页；
    // 返回后弹窗仍在、结果不丢，无需重新查重（页面数据刷新走 needRefresh 标志，不影响弹窗）
    openDupOrder(e) {
      const id = e.currentTarget.dataset.id;
      if (!id) return;
      wx.navigateTo({ url: `/pages/order-edit/order-edit?id=${id}` });
    },

    // ── 状态 Tab 点击：直接联动筛选下方列表（非弹窗） ──
    pickStatus(e) {
      const filter = e.currentTarget.dataset.filter;
      if (filter === this.data.activeFilter) return;
      this.setData({ activeFilter: filter }, () => this._refreshGrouped());
    }
  }
});