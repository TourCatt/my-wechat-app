// 宿主页三面板 swiper 与 4 项 tab 栏的序号映射（AI tab 独立成页）
const tabMap = require('../utils/tab-map.js');

Component({
  data: {
    selected: 0,
    sliderOffset: 0,
    pressing: [false, false, false, false],
    animationReady: false,
    list: [
      { pagePath: '/pages/home0/home0', text: '生产单' },
      { pagePath: '/pages/home1/home1', text: '汇总报表' },
      { pagePath: '/pages/ai-hub/ai-hub', text: 'AI' },
      { pagePath: '/pages/home2/home2', text: '基础资料' }
    ]
  },
  lifetimes: {
    attached() {
      // 跨页切换瞬间预读点击意图：避免新页面 tab bar 先高亮“生产单”再在
      // home*.js 的 100ms setTimeout 里跳变到目标 tab
      const pending = getApp() && getApp().globalData && getApp().globalData.pendingTabIndex;
      if (typeof pending === 'number') {
        this.setData({ selected: pending });
      }
    },
    detached() {
      // animationReady 的延迟回调在组件销毁后不得再 setData
      if (this._animTimer) clearTimeout(this._animTimer);
    }
  },
  observers: {
    // 选中 Tab 变化 → 滑块偏移（0/100/200/300），translateX(%) 相对滑块自身宽度，恰为一个 tab 格步长
    selected(selected) {
      this.setData({ sliderOffset: selected * 100 });
      // 首次进入时 animationReady 为 false，滑块无动画直接到位；
      // 延迟 500ms 等页面渲染完成后再开启动画，避免冷启动时动画和初始化抢占资源
      if (!this.data.animationReady) {
        this._animTimer = setTimeout(() => {
          this.setData({ animationReady: true });
        }, 500);
      }
    }
  },
  methods: {
    // 轻点：播放弹跳反馈并切换（动画结束后由 popEnd 清除类，可反复触发）
    handleTap(e) {
      const index = e.currentTarget.dataset.index;
      const path = e.currentTarget.dataset.path;
      this.setData({ [`pressing[${index}]`]: true });
      const pages = getCurrentPages();
      const page = pages[pages.length - 1];
      const targetRoute = path.replace(/^\//, '');
      // 已在目标宿主页：仅对齐主 swiper，不重复导航、不留下待消费的意图标记
      if (page && page.route === targetRoute) {
        if (page.data && typeof page.data.currentTab !== 'undefined') {
          page.setData({ currentTab: tabMap.tabToSwiper(index) });
        }
        return;
      }
      // 跨页切换：记录点击意图，目标宿主页 onShow 时据此对齐主 swiper，保证与左右滑动状态一致
      if (getApp() && getApp().globalData) {
        getApp().globalData.pendingTabIndex = index;
      }
      wx.switchTab({
        url: path,
        fail: () => {
          // 切换失败必须清掉意图标记，否则用户下次进入该页会被意外跳到这个 tab
          if (getApp() && getApp().globalData) getApp().globalData.pendingTabIndex = undefined;
        }
      });
    },
    // 弹跳动画结束：清除按压类，保证下次点击能重新触发
    popEnd(e) {
      const index = e.currentTarget.dataset.index;
      this.setData({ [`pressing[${index}]`]: false });
    }
  }
});