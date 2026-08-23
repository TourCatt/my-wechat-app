# 交付前性能与代码优化方案（B0823-18）

## 背景诊断（探索结论）
进页面卡顿的复合根因，按影响排序：
1. **全局 `.card-item`（app.wxss:125-129）给所有列表项常驻 `will-change: transform, opacity`** —— reports/index 等页每个列表节点一个常驻合成层，叠加 8 档阶梯入场动画，进页面时合成压力是卡顿主源；全项目另有约 15 处同类常驻 will-change。
2. **reports-page 一次激活触发 4 次整列表 setData**（`_applySummaryResult` 全量 → `_applySearch` 再全量 → `_applyMiscFees` 第三次全量 → `_applySearch` 第四次）；toggle 折叠/展开同样每次 2 次全量。
3. index-page 把 `allOrders` 全量 + `grouped` 聚合副本**双份**都推进 data（WXML 只用 grouped）。
4. reports banner `backdrop-filter: blur(10px)`（高成本滤镜，已批准移除）。
5. order-edit 每次键入深拷贝全部明细并整数组重推（`inputSizeQty`/`inputItem`）。
6. ocr-extract 热路径 16 处 console.log（含 :129 全块拼大字符串）+ 多处 1-4 连发 setData。
7. order-edit/process-detail/order-detail 每次 onShow 全量重拉基础资料（已批准改 60s 缓存）。

测试设施：110 项 = `scripts/test-validate.js`(39) + `scripts/test-ocr-detect.js`(71)，纯 Node 零依赖。BUILD_TAG 唯一定义于 `pages/ocr-extract/ocr-extract.js:2`（当前 B0823-17）。

---

## 一、卡顿优化（最高优先级）

### 1.1 will-change 治理（动画仍保留，删的是常驻合成层提示）
- 删除：`app.wxss:108(.primary-btn)/112(.press-scale)/119(.tab-content-active)/128(.card-item)/238(.search-panel —— max-height 非合成属性，will-change 本就无效)`；`index-page.wxss:374`；`master-data-page.wxss:55/69/71`（:41 指示条待核实，若为指示条则保留）；`order-detail.wxss:11/40/66`；`reports-page.wxss:342/364`（:222 若为 tab 指示条则保留）。
- 保留：`custom-tab-bar/index.wxss:28/66`（滑块高频位移动画，真正受益）及两个 tab 指示条。
- 原理：短时 keyframes/transition 期间浏览器自动合成加速，常驻 will-change 只增加内存与合成开销。

### 1.2 reports-page setData 合并（4 次全量 → 2 次）
- 将 `_applySearch` 的过滤逻辑抽为纯计算函数（输入 workerSummary/companyStatements + 当前搜索态，输出 display* patch），`_applySearch()` 本身行为不变（内部调用纯函数后 setData）。
- `_applySummaryResult`（reports-page.js:351-431）：源数据与 display* 合并为**一次** setData。
- `_applyMiscFees`（:481-519）：companyStatements 与 displayCompanyStatements 合并为**一次**。
- `toggleWorker/toggleCompany/toggleStyleGroup`（:284-314）：源数组 + display 数组合并为**一次**（当前每次折叠展开 2 次全量）。
- 保证：最终 data 状态与原逐次推送完全一致（同 tick 内合并，中间态本就不可见）。

### 1.3 index-page 数据去重
- `setData({ allOrders })`（index-page.js:189）→ 改存实例字段 `this._allOrders`；`_searchBase()`（:219）改读实例字段。已确认 WXML 不引用 allOrders，实施时再 grep 复核全部引用点。

### 1.4 order-edit 输入路径 setData（每键整数组 → 路径更新）
- `inputSizeQty`（order-edit.js:222-230）→ `setData({ ['form.items[i].sizeConfig.sizeQty.' + size]: value })`；size 含 `.`/`[` 等路径特殊字符时回退旧的整数组方式（双保险）。
- `inputItem`（:107-114）→ 路径更新 `form.items[i].key`，quantity 分支的 `calcSizeStatus`/`recalculateTotal` 时序与结果保持一致（setData 后 this.data 同步可读）。
- 低频路径（addItem/removeItem/confirmSizeConfig 等）不动。

### 1.5 ocr-extract setData 合并 + 日志清理
- 合并连发调用：:152+161、:200-205、:215-216、:247-255、:274-276、:293-296、:352-358（同 tick 合并为一次）。
- 删除 16 处 console.log（重点 :129 热路径大字符串拼接）；保留 console.error/warn（:434/:498 调试 log 删除）。
- **红线**：不触碰 detectSizes/dedupSplitNumberBlocks/parseLineSizes 等被 `test-ocr-detect.js` 以 vm 装载测试的纯函数区域，也不新增顶层 require（避免 vm stub require 不兼容）。

### 1.6 基础数据 60s 缓存复用（已批准）
- 在 `数据库工具类.js` 增加一个读封装（复用现有 `getMemCache`/`getAll`，不新造缓存键，与 prefetchTabData 写入的键对齐；实施时核对 master 缓存键的确切结构，并保证 master-data-page 保存后的缓存失效逻辑不被绕过）。
- 替换三处：`order-edit.loadOptions`（companies+templates）、`process-detail`（workers）、`order-detail`（companies）。miss 自动回源查询并回写。

---

## 二、动画优化（保留体感，砍掉掉帧因素）
1. will-change 治理（见 1.1）——所有 keyframes/transition 原样保留。
2. **入场阶梯收紧**：`.card-item` nth-child 延迟 0.05~0.4s → 0.03 步长封顶 0.21s（保留"渐次弹出"体感，总窗口 0.7s→0.51s）；WXML 内联 delay 加封顶：`index-page.wxml:103/138`、`reports-page.wxml:161/332`、`process-detail.wxml:28`（`index*步长` → `(i<8?i:7)*步长`），长列表不再无限排队。
3. **backdrop-filter 移除**（已批准）：`reports-page.wxss:296-303` `.banner-right` 去掉 blur(10px)，`rgba(255,255,255,0.2)` 调至 0.32 近似原观感。
4. **无动画弹窗补齐统一动画**：process-detail 工人选择面板、ocr-extract 的 showAssign/showColorModal/showTagMenu 三个弹窗 → 挂全局 `.anim-mask-in/out` + `.anim-modal-in/out`，关闭走现有 220ms 两段式模式（与其他 10 个弹窗一致）。
5. 保留不动：`_bounceStats` 数字弹跳（3 次小 setData 开销可忽略）、countIn/bounceIn、fadeSlideIn、骨架屏 shimmer、modalIn 曲线、tab-bar 滑块首帧禁动画逻辑、contentReady 200ms 骨架节奏。

## 三、代码检查清理（仅删死代码，重复逻辑只报告）
1. 删除零引用死代码：`数据库工具类.js` 的 `updateDocumentWithLock`/`getCachedData`/`setCachedData`（含 exports 条目，删前 grep 复核）；`reports-page.wxss:1080` 未使用的 `slideInRight` keyframes；空目录 `cloudfunctions/exportToExcel/`、`cloudfunctions/wageService/`。
2. wx:key 修正：`ocr-extract.wxml:79/97`（字符串数组）`wx:key="index"` → `wx:key="*this"`；:146（errors 对象数组无唯一字段）保持现状、清单注明。
3. 重复逻辑（键盘监听×4、指示条×2、toast×3、ALPHA_SIZES×4 等）**仅在交付清单中报告**，不动代码。
4. 不动：`_deprecated/`（已排除打包）、`order-edit.wxml` 单行格式化（避免全文件 diff）、home0/1/2 结构、云函数、wx:if 折叠子树（改 hidden 会预创建全部明细，首屏反而更慢）。

## 四、回归与交付
1. `pages/ocr-extract/ocr-extract.js:2` BUILD_TAG → `'B0823-18'`。
2. 全量回归：`node scripts/test-validate.js` + `node scripts/test-ocr-detect.js` → **110/110 零失败**（在每大类改动完成后各跑一次，最后总跑一次）。
3. 复查 grep：will-change 仅剩保留清单；ocr-extract 无 console.log 残留；被删函数无任何引用。
4. 输出**变更清单**：每个文件改了什么、为什么改、风险点与验证方式。

## 明确不做（红线保护）
- 不改 home0/1/2 三宿主页与 swiper 三组件结构、不改路由与交互流程。
- 不动云函数（monthlySummary 返回体精简、杂费并入等列为后续建议——需重新部署）。
- 所有数据计算、展示结果、交互行为保持逐字段等价。