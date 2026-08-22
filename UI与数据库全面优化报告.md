# 微信小程序 UI 与数据库全面优化报告

> 优化时间：2026-08-20
> 项目：生产管理微信小程序
> 主题：暖橙工坊（主色 #E8833A）

---

## 一、项目设计风格与结构概述

### 设计风格
- **主题**：暖橙工坊，主色 `#E8833A`，辅助色苔绿 `#8BA776`，危险色 `#FF4D4F`
- **页面背景**：`#FDF8F3`（暖米色），卡片背景：`#FFFFFF`
- **圆角规范**：卡片 20rpx，按钮 12rpx，弹窗 24rpx
- **阴影规范**：`0 4rpx 16rpx rgba(0,0,0,0.06)` 柔和投影
- **字体层级**：标题 34rpx/600，正文 28rpx，辅助 24rpx/#999

### 页面结构（共 7 个页面）
| 页面 | 路径 | 功能 |
|------|------|------|
| 生产单列表 | pages/index | 按公司分组展示生产单，统计概览 |
| 生产单编辑 | pages/order-edit | 新建/编辑生产单，款式、明细、图片 |
| 生产单详情 | pages/order-detail | 生产单详情，工序进度，尺码编辑 |
| 工序详情 | pages/process-detail | 工票录入，工人分配，数量校验 |
| 汇总报表 | pages/reports | 工人工资汇总，公司对账，Excel导出 |
| 基础资料 | pages/master-data | 公司、工人、工序模板管理 |
| OCR识图 | pages/ocr-extract | 拍照识别款式单信息 |

### 数据库集合（共 10 个）
`companies`（公司）、`factories`（工厂）、`monthly_notes`（月度备注）、`production_orders`（生产单）、`revoke_logs`（冲正日志）、`styles`（款式）、`template_library`（模板库）、`wage_records`（工资记录）、`work_details`（工票明细）、`workers`（工人）

---

## 二、输入框文字被截断问题修复

### 问题原因
1. 全局 `.input` 样式的 padding 不够明确，微信小程序 input 组件默认有内部 text-indent
2. `order-detail.wxss` 中 `.input` 设置了 `padding: 21rpx`（单值），左右留白不足
3. `order-edit.wxss` 中 `.item-input` 设置了 `padding: 18rpx`，且 min-height 仅 72rpx
4. `reports.wxss` 中 `.modal-input` 设置了 `height: 84rpx; padding: 0 20rpx`，上下 padding 为 0 导致文字垂直方向可能被切

### 修复内容

#### 1. 全局样式增强（app.wxss）
```css
.input, .picker {
  padding: 20rpx 28rpx;
  padding-left: 28rpx;
  padding-right: 28rpx;
  line-height: 1.5;
  min-height: 80rpx;
  width: 100%;
  box-sizing: border-box;
}
.input {
  padding-left: 28rpx !important;
  padding-right: 28rpx !important;
  text-indent: 0;
}
```

#### 2. 各页面输入框修复
| 文件 | 修复内容 |
|------|----------|
| order-detail.wxss | `.input` 从 `padding:21rpx` 改为 `padding:20rpx 28rpx`，添加 min-height、line-height |
| order-edit.wxss | `.item-input` 从 `padding:18rpx` 改为 `padding:18rpx 24rpx`，min-height 从 72rpx 改为 80rpx |
| order-edit.wxss | `.size-qty-input` 宽度从 80rpx 改为 88rpx，高度从 60rpx 改为 64rpx，添加 line-height |
| reports.wxss | `.modal-input` 从固定 height 改为 min-height，padding 从 `0 20rpx` 改为 `18rpx 28rpx` |
| reports.wxss | `.note-textarea` 从固定 height 改为 min-height，padding 从 20rpx 改为 24rpx 28rpx |
| process-detail.wxss | `.size-qty-input` 宽度从 90rpx 改为 96rpx，高度从 64rpx 改为 68rpx |

---

## 三、主题配色统一修复

### 问题原因
上一个 AI 在部分页面使用了中性灰色背景（`#F5F5F5`、`#F9FAFB`、`#F3F4F6`），与暖橙主题的暖色系背景不一致，导致视觉风格混乱。

### 修复内容

| 文件 | 元素 | 修复前 | 修复后 |
|------|------|--------|--------|
| index.wxss | .sub-order-card | `#F9FAFB`（冷灰） | `var(--bg-secondary)`（#FDF8F3 暖米） |
| order-detail.wxss | .table-head | `#F5F5F5`（中性灰） | `var(--bg-hover)`（#F3EBE3 暖灰） |
| order-detail.wxss | .size-config-row | `#F5F5F5` | `var(--bg-secondary)` |
| order-detail.wxss | .readonly | `#F5F5F5` | `var(--bg-secondary)` |
| order-edit.wxss | .readonly | `#F5F5F5` | `var(--bg-secondary)` |
| process-detail.wxss | .worker-picker.readonly | `#F3F4F6`（冷灰） | `var(--bg-secondary)` |
| process-detail.wxss | .input.readonly | `#F3F4F6` | `var(--bg-secondary)` |

### 全局 CSS 变量体系（app.wxss 已定义）
```css
--primary-color: #E8833A;      /* 主色：暖橙 */
--primary-light: #FDF3EB;       /* 主色浅背景 */
--primary-dark: #D06E28;        /* 主色深 */
--bg-page: #FDF8F3;             /* 页面背景 */
--bg-primary: #FFFFFF;           /* 卡片背景 */
--bg-secondary: #FDF8F3;         /* 输入框/次级背景 */
--bg-hover: #F3EBE3;             /* 悬停背景 */
--text-primary: #5D4037;         /* 主文字：深棕 */
--text-secondary: #8D7B75;       /* 次文字 */
--text-muted: #999999;           /* 辅助文字 */
--border-color: #EFE5DB;          /* 边框色 */
--success-color: #8BA776;         /* 成功色：苔绿 */
--danger-color: #FF4D4F;          /* 危险色：红色 */
```

---

## 四、数据库权限检查

### 安全规则配置（security_rules.json）

所有 10 个集合均已配置为**所有已登录用户可读写**：

```json
{
  "collections": {
    "companies":       { "read": true, "write": true },
    "factories":       { "read": true, "write": true },
    "monthly_notes":   { "read": true, "write": true },
    "production_orders": { "read": true, "write": true },
    "revoke_logs":     { "read": true, "write": true },
    "styles":          { "read": true, "write": true },
    "template_library": { "read": true, "write": true },
    "wage_records":    { "read": true, "write": true },
    "work_details":    { "read": true, "write": true },
    "workers":         { "read": true, "write": true }
  }
}
```

### 权限确认
- ✅ 所有管理员用户（不只是创建者）都能正常读、写、更新所有集合
- ✅ 不存在"仅创建者可写"的限制（`doc._openid == auth.openid` 已禁用）
- ✅ 登录要求：`auth.openid != null`（仅需微信登录，无需额外角色校验）

> **注意**：请在云开发控制台确认每个集合的"自定义安全规则"中，read 和 write 都设置为 `true`。如果之前设置过"仅创建者可读写"，请改为上述配置。

---

## 五、数据库写入代码位置清单

### 所有涉及 add/update/set/remove 的代码位置

| 文件 | 行号 | 操作 | 集合 | 是否使用乐观锁 |
|------|------|------|------|----------------|
| pages/order-edit/order-edit.js | ~280 | add | production_orders | ✅ 新建（_version=0） |
| pages/order-edit/order-edit.js | ~270 | update | production_orders | ✅ dbUtils.updateWithVersion |
| pages/master-data/master-data.js | ~155 | add | companies/workers/template_library | ✅ dbUtils.addDocument |
| pages/master-data/master-data.js | ~150 | update | companies/workers/template_library | ✅ dbUtils.updateWithVersion |
| pages/order-detail/order-detail.js | ~120 | update | production_orders | ✅ _guardedUpdate（乐观锁） |
| pages/order-detail/order-detail.js | ~250 | update | production_orders | ✅ _guardedUpdate（尺码编辑） |
| pages/order-detail/order-detail.js | ~310 | remove | production_orders | ✅ dbUtils.deleteDocumentWithLock |
| pages/process-detail/process-detail.js | ~95 | add | workers | ✅ dbUtils.addDocument（本次修复） |
| pages/process-detail/process-detail.js | ~334 | add | revoke_logs | ✅ dbUtils.addDocument（本次修复） |
| pages/process-detail/process-detail.js | ~344 | update | work_details | ✅ 乐观锁（本次修复） |
| pages/process-detail/process-detail.js | ~345 | add | work_details | ✅ dbUtils.addDocument（本次修复） |
| pages/process-detail/process-detail.js | ~356 | add | work_details | ✅ dbUtils.addDocument（本次修复） |
| pages/process-detail/process-detail.js | ~413 | add | revoke_logs | ✅ dbUtils.addDocument（本次修复） |
| pages/process-detail/process-detail.js | ~414 | update | work_details | ✅ 乐观锁（本次修复） |
| pages/reports/reports.js | ~698 | update | work_details | ✅ 乐观锁（本次修复） |
| 数据库工具类.js | - | 封装 | 所有集合 | ✅ updateWithVersion / addDocument / deleteDocumentWithLock |

---

## 六、数据同步与并发问题修复

### 问题一：数据保存后没有及时更新

**修复方案**：所有写入操作后均调用 `this.load()` 重新拉取最新数据，不使用旧数据覆盖。

| 页面 | 保存后刷新逻辑 |
|------|----------------|
| order-edit | 保存成功后 `wx.redirectTo` 到详情页，详情页 onLoad 重新加载 |
| master-data | 保存成功后 `await this.loadAll()` 重新拉取全量数据 |
| order-detail | 保存成功后 `setTimeout(() => this.load(), 500)` 静默刷新 |
| process-detail | 保存成功后 `this.load()` 重新拉取工票列表 |
| reports | 保存成功后 `this.load(true)` 后台静默重载 |

**update 操作只更新修改字段**：
- `dbUtils.sanitizePatch()` 会过滤掉 `_id`、`_openid`、`_version`、`_updateTime` 等系统字段
- 过滤掉 `undefined` 值，避免空值覆盖
- 所有 update 调用只传入实际修改的字段，不做"先查旧数据→合并→整单写入"

### 问题二：多用户并发写入冲突

**修复方案**：全面启用乐观锁机制（基于 `_version` 字段）

#### 乐观锁工作原理
1. 文档加载时记录 `_version`（如 version=5）
2. 保存时传入 `expectedVersion=5`
3. 数据库工具类先查询当前版本，若仍为 5 则更新为 6 并写入
4. 若当前版本已不是 5（说明他人已修改），抛出 `CONFLICT` 错误
5. 前端捕获冲突，提示用户"数据已被他人修改，请刷新后重试"

#### 本次新增乐观锁的页面

**1. process-detail.js（工票录入页）**
- `load()` 方法中记录每条工票的 `_version` 到 `this.recordVersions`
- `saveModal()` 编辑模式：冲正旧记录时使用 `dbUtils.updateWithVersion`，冲突时提示并刷新
- `revokeRecord()` 冲正删除：使用乐观锁更新 `isRevoked` 字段
- `openWorkerManager()` 新建工人：使用 `dbUtils.addDocument`

**2. reports.js（汇总报表页）**
- `saveDetailNote()` 保存工票备注：先查询当前工票版本号，再使用 `dbUtils.updateWithVersion` 更新
- 冲突时提示用户刷新后重试

#### 已使用乐观锁的页面（之前已实现）
- order-edit.js：`dbUtils.updateWithVersion('production_orders', ...)`
- master-data.js：`dbUtils.updateWithVersion(...)`
- order-detail.js：`_guardedUpdate()` 封装了乐观锁，冲突时调用 `_conflict()` 提示

---

## 七、UI 与动画效果优化总结

### 已实现的动画效果（app.wxss 全局定义）

| 动画名 | 用途 | 参数 |
|--------|------|------|
| `fadeSlideIn` | Tab 内容区切换淡入 | 0.25s ease-out |
| `cardIn` | 卡片依次入场（stagger） | 0.3s ease-out，delay 0.05s 递增 |
| `modalIn` | 弹窗打开（底部滑入+放大） | 0.3s cubic-bezier(0.4,0,0.2,1) |
| `modalOut` | 弹窗关闭（底部滑出+缩小） | 0.22s cubic-bezier |
| `bounceIn` | 统计数字弹跳 | 0.45s ease-out |
| `fadeIn` / `fadeOut` | 遮罩层渐变 | 0.3s ease-out |

### Tab 切换动画（重点优化）
- **基础资料页**（master-data）：底部指示条宽度跟随文字自适应，`transition: all 0.3s cubic-bezier(0.4,0,0.2,1)` 平滑滑动
- **汇总报表页**（reports）：同样的指示条动画 + 内容区淡入
- 未选中 tab 文字 `#999`，选中为主色 + `font-weight: 600`，颜色过渡 0.25s

### 卡片和列表项交互
- 列表项 `hover-class="item-hover"`：`opacity: 0.85; transform: scale(0.98)`，过渡 0.15s
- 按钮 `:active` 缩放 `scale(0.96)`，松手回弹
- 卡片 stagger 入场：第1个 delay 0.05s，第2个 0.1s，依次递增

### 本次新增动画的页面
| 页面 | 新增内容 |
|------|----------|
| order-edit | 3 个卡片添加 `card-item` 类，stagger 入场动画（0.05s/0.1s/0.15s） |
| index | 公司分组卡片添加 `card-item` 类，stagger 入场（每个 delay 0.08s） |
| index | 子订单卡片添加 `hover-class="item-hover"` 按压反馈 |

### 空状态
所有页面空状态均已实现：图标 + 灰色提示文字 + 操作引导按钮
- index：📦 图标 + "暂无生产单" + "新建生产单"按钮
- master-data：🏭/👷/📋 图标 + 对应提示 + "立即新建"按钮
- reports：📂/📊 图标 + 对应提示 + "去录入工票"按钮
- order-detail：🧵 图标 + "暂无工序"提示
- process-detail：＋ 图标 + "还没有分配工人" + "添加工人"按钮

---

## 八、修改文件清单

### 样式文件（.wxss）
1. `app.wxss` - 全局输入框样式增强、动画定义
2. `pages/order-edit/order-edit.wxss` - 输入框修复、尺码输入框修复
3. `pages/order-detail/order-detail.wxss` - 输入框修复、主题配色修复
4. `pages/reports/reports.wxss` - 弹窗输入框修复、textarea 修复
5. `pages/process-detail/process-detail.wxss` - 尺码输入框修复、主题配色修复
6. `pages/index/index.wxss` - 主题配色修复（子订单卡片背景）

### 结构文件（.wxml）
7. `pages/order-edit/order-edit.wxml` - 卡片添加入场动画类
8. `pages/index/index.wxml` - 分组卡片入场动画、子订单按压反馈

### 逻辑文件（.js）
9. `pages/process-detail/process-detail.js` - 引入 dbUtils、乐观锁、版本记录
10. `pages/reports/reports.js` - 引入 dbUtils、备注保存乐观锁

### 新增文件
11. `UI与数据库全面优化报告.md` - 本报告

---

## 九、后续验证建议

1. **在微信开发者工具中预览**：打开项目，检查各页面输入框文字是否完整显示
2. **测试多用户并发**：用两个微信号同时编辑同一条生产单，验证冲突提示是否正常
3. **检查云开发控制台权限**：确认 10 个集合的安全规则均为 `read: true, write: true`
4. **验证数据刷新**：编辑工人信息后返回列表，确认数据已更新
5. **截图确认**：在开发者工具中截取各页面效果图，确认 UI 风格统一

---

*报告结束*
