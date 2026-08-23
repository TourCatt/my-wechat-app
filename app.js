App({
  globalData: { db: null, envId: 'cloud1-d0gpohnb2212bda46' },
  onLaunch() {
    if (!wx.cloud) {
      wx.showModal({ title: '提示', content: '当前基础库不支持云开发', showCancel: false });
      return;
    }

    wx.cloud.init({
      env: this.globalData.envId,
      traceUser: true
    });

    this.globalData.db = wx.cloud.database();

    // 启动预热：错峰预取"汇总报表/基础资料"Tab 数据并预热云函数容器，
    // 消除首次切换 Tab 时的冷启动卡顿（内部自带延迟，不阻塞首页首屏）
    try {
      require('./数据库工具类').prefetchTabData();
    } catch (e) {
      console.warn('[app] Tab 数据预热失败（不影响正常使用）:', e);
    }
  }
});