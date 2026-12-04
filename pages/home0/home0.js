// 宿主页三面板 swiper 与 4 项 tab 栏的序号映射（AI tab 独立成页，基础资料 tab3 ↔ 面板2）
const tabMap = require('../../utils/tab-map.js');

Page({
  data: {
    // 主 swiper 当前页（0 生产单 / 1 汇总报表 / 2 基础资料），与底部导航联动
    currentTab: 0
  },

  async onShow() {
    let needRefreshOrderList = false;
    try {
      needRefreshOrderList = !!wx.getStorageSync('needRefreshOrderList');
    } catch (e) {}
    // 底部导航点击的目标页：对齐主 swiper 到本次点击的 Tab
    const app = getApp();
    if (app && app.globalData && typeof app.globalData.pendingTabIndex === 'number') {
      const index = app.globalData.pendingTabIndex;
      app.globalData.pendingTabIndex = undefined;
      this.setData({ currentTab: tabMap.tabToSwiper(index) });
    }
    // 延迟 100ms 同步底部导航，避免动画和页面渲染抢占资源导致卡顿
    setTimeout(() => this.syncTabBar(), 100);
    await this._refreshActive(needRefreshOrderList);
    if (needRefreshOrderList) {
      try {
        wx.removeStorageSync('needRefreshOrderList');
      } catch (e) {}
    }
  },

  // 主 swiper 左右滑动切换 → 同步底部导航选中态
  onSwiperChange(e) {
    this.setData({ currentTab: e.detail.current });
    this.syncTabBar();
  },

  // 底部导航选中态与当前主 swiper 保持一致
  syncTabBar() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: tabMap.swiperToTab(this.data.currentTab) });
    }
  },

  // 刷新当前激活的内容组件（下拉刷新 / 从子页面返回后数据保鲜）
  _refreshActive(force = false) {
    const now = Date.now();
    if (!force && now - (this._lastRefresh || 0) < 800) return Promise.resolve();
    this._lastRefresh = now;
    const ids = ['#tab0', '#tab1', '#tab2'];
    const comp = this.selectComponent(ids[this.data.currentTab]);
    if (comp && typeof comp.refresh === 'function') return comp.refresh(force);
    return Promise.resolve();
  }
});
