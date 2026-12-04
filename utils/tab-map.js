// 底部 tab（4 项：生产单0/汇总报表1/AI2/基础资料3）与宿主页三面板 swiper（0生产单/1汇总/2基础资料）的序号映射。
// AI tab 独立成页、不在宿主页 swiper 内；基础资料 tab 序号 3 对应 swiper 面板 2。
// 首页结构是"三个宿主页 + 每页一个三面板 swiper"，加第 4 个 tab 后两套序号不再一一对应，必须经过本映射。
function tabToSwiper(tabIndex) {
  if (tabIndex === 3) return 2; // 基础资料：tab 3 → swiper 面板 2
  return tabIndex;              // 生产单/汇总报表直映；AI(2) 不会进入宿主页 swiper 场景
}

function swiperToTab(swiperIndex) {
  if (swiperIndex === 2) return 3; // swiper 面板 2（基础资料）→ tab 3
  return swiperIndex;              // 面板 0/1 直映
}

module.exports = { tabToSwiper, swiperToTab };
