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
  }
});