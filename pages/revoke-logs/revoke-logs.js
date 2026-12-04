// 撤销记录页：显示最近 20 条删除记录，可「撤销恢复」或「彻底删除」。
// 所有状态判断都在云函数端完成（revokeLogList），本页只负责渲染与发起操作。
const dbUtils = require('../../数据库工具类');
Page({
  data: {
    loading: true,
    loadError: false,
    items: [],
    actionBusy: false
  },

  onLoad() {
    this.loadList();
  },

  onPullDownRefresh() {
    this.loadList();
    // 无论成败都停掉下拉动画；loadList 内部会更新 loading 状态
    setTimeout(() => wx.stopPullDownRefresh(), 600);
  },

  onRetry() {
    this.loadList(); // 显式入口：不能直接绑 loadList，否则事件对象会被当成 silent 参数
  },

  loadList(silent) {
    if (!silent) this.setData({ loading: true, loadError: false });
    wx.cloud.callFunction({ name: 'monthlySummary', data: { action: 'revokeLogList' } })
      .then(res => {
        const result = res.result || {};
        const items = Array.isArray(result.items) ? result.items : [];
        this.setData({ loading: false, loadError: false, items });
      })
      .catch(() => {
        // 静默模式下失败不打断当前界面（保留旧行内容）
        if (!silent) this.setData({ loading: false, loadError: true });
      });
  },

  // 撤销恢复：普通确认 → 云函数（服务端有状态锁，双击/并发安全） → 行内即时更新 → 后台刷新兜底
  onRestore(e) {
    if (this.data.actionBusy) return;
    const logId = e.currentTarget.dataset.logid;
    const item = this.data.items.find(x => x.logId === logId);
    if (!item) return;
    wx.showModal({
      title: '撤销删除',
      content: `将恢复该记录对应的数据：\n\n${item.summary || item.modifyType}\n\n确定恢复吗？`,
      success: r => {
        if (!r.confirm) return;
        this.setData({ actionBusy: true });
        wx.showLoading({ title: '恢复中', mask: true });
        wx.cloud.callFunction({ name: 'monthlySummary', data: { action: 'revokeRestore', logId } })
          .then(res => {
            wx.hideLoading();
            const result = res.result || {};
            if (result.success) {
              this.setData({
                actionBusy: false,
                items: this.data.items.map(x => x.logId === logId
                  ? { ...x, status: 'restored', statusText: '已恢复', canRestore: false }
                  : x)
              });
              // 恢复会影响报表金额与订单进度：统一清缓存 + 设刷新标志
              dbUtils.notifyDataChanged('work');
              const msg = result.message || '已恢复';
              if (msg.length > 14) {
                // 整单恢复等长消息（可能含"工人已删除不计工资"的警告）toast 会截断，改用弹窗
                wx.showModal({ title: '恢复成功', content: msg, showCancel: false });
              } else {
                wx.showToast({ title: msg, icon: 'success' });
              }
              this.loadList(true);
            } else {
              this.setData({ actionBusy: false });
              wx.showModal({
                title: '无法恢复',
                content: result.message || '请刷新后重试',
                confirmText: '刷新列表',
                cancelText: '关闭',
                success: () => this.loadList(true)
              });
            }
          })
          .catch(err => {
            wx.hideLoading();
            this.setData({ actionBusy: false });
            wx.showModal({
              title: '恢复失败',
              content: String((err && (err.errMsg || err.message)) || '网络异常，请重试').slice(0, 200),
              confirmText: '重试',
              cancelText: '关闭',
              success: s => {
                if (s.confirm) this.onRestore(e);
                else this.loadList(true);
              }
            });
          });
      }
    });
  },

  // 彻底删除：红色确认（不可逆）。幂等：记录已被并发删除时按成功处理
  onPurge(e) {
    if (this.data.actionBusy) return;
    const logId = e.currentTarget.dataset.logid;
    const item = this.data.items.find(x => x.logId === logId);
    if (!item) return;
    let extra = '';
    if (item.kind === 'piece' && item.status !== 'restored') extra = '及其对应的工票数据';
    else if (item.kind === 'order' && item.status !== 'restored') extra = '及其全部工票/计时数据';
    wx.showModal({
      title: '彻底删除',
      content: `将永久删除该撤销记录${extra}，此操作不可恢复。\n\n${item.summary || item.modifyType}`,
      confirmText: '彻底删除',
      confirmColor: '#FF4D4F',
      success: r => {
        if (!r.confirm) return;
        this.setData({ actionBusy: true });
        wx.showLoading({ title: '删除中', mask: true });
        wx.cloud.callFunction({ name: 'monthlySummary', data: { action: 'revokePurge', logId } })
          .then(res => {
            wx.hideLoading();
            const result = res.result || {};
            if (result.success) {
              this.setData({
                actionBusy: false,
                items: this.data.items.filter(x => x.logId !== logId)
              });
              wx.showToast({ title: result.message || '已彻底删除', icon: 'success' });
              this.loadList(true);
            } else {
              this.setData({ actionBusy: false });
              wx.showModal({
                title: '无法删除',
                content: result.message || '请刷新后重试',
                confirmText: '刷新列表',
                cancelText: '关闭',
                success: () => this.loadList(true)
              });
            }
          })
          .catch(err => {
            wx.hideLoading();
            this.setData({ actionBusy: false });
            wx.showModal({
              title: '删除失败',
              content: String((err && (err.errMsg || err.message)) || '网络异常，请重试').slice(0, 200),
              confirmText: '重试',
              cancelText: '关闭',
              success: s => {
                if (s.confirm) this.onPurge(e);
                else this.loadList(true);
              }
            });
          });
      }
    });
  }
});
