# 工厂计件工资管理小程序

这是微信小程序原生 JavaScript + 微信云开发版本。

## 导入与部署

1. 使用微信开发者工具导入本目录，在 `app.js` 的 `envId` 填入云开发环境 ID。
2. 开通云开发后，在云函数终端执行 `npm install wx-server-sdk`，运行 `node scripts/init-db.js` 创建 6 个集合。
3. 在云开发数据库中为 `work_details` 创建联合索引：`orderId` 升序、`processName` 升序；建议另建 `isRevoked` 和 `workerId` 索引。
4. 上传并部署 `cloudfunctions/monthlySummary` 云函数。
5. 在 `companies`、`workers`、`template_library` 中录入基础资料后即可创建生产单。

模板保存生产单时使用 `JSON.parse(JSON.stringify(processes))` 深拷贝到 `templateSnapshot`；工票修改和删除均采用冲正方式，汇总云函数只统计 `isRevoked: false` 的明细。

## 上线检查清单

以下每一项在「提交代码」「上传云函数」「提交审核」三个节点各过一遍，任何一条不满足就不要发版。

### 一、功能目录必须同步改（硬性）

AI 助手能回答"有没有 XX 功能、在哪点"，靠的是 `utils/ocr-ai.js` 里的手写常量 `FEATURE_CATALOG`，不是读代码。它是一份人工副本，**代码改了它不会自动跟着改**。

> **任何改页面按钮文案、增删功能、改限制条件（次数/金额/月份范围/状态取值）的提交，必须同步改 `FEATURE_CATALOG`。**

不同步的后果：老板问"补录怎么弄"，AI 照着旧目录指到已经不存在的按钮上；问"能不能导出单公司"，AI 说不能，而其实早就支持了。这种错比不回答更糟 —— 老板会照着做，然后卡住。

配套约束：
- `FEATURE_CATALOG` 有两份，`utils/ocr-ai.js`（客户端直连用）与 `cloudfunctions/aiService/prompt.js`（云端用），必须**逐字一致**。改一份必须改另一份，`scripts/test-ai-report.js` 的 T6h/T7 会逐字比对，不一致直接红。
- 目录里的 12 个锚点条目（补录 / 款号查重 / 删除拦截 / 已报工下限 / 计件计时 / 冲正删除 / 杂费 / 导出 / 自定义导出 / 撤销记录 / 公司应收口径 / 状态取值）被 T6h 锁住，删掉或改写测试会红。
- 测试锁不住的：按钮文案改了、目录没改。这条只能靠人，过清单时对着目录逐段看一遍。

### 二、发版前必跑的检查

1. `node scripts/check-integrity.js` — 页面绑定、云函数 action、导出一致性、tab 映射，必须「全部通过」。
2. 全量 `node --check`（排除 `node_modules` / `_deprecated` / `miniprogram_npm`），必须 0 失败。
3. 相关离线测试全绿：`test-ai-report` / `test-ai-draft` / `test-ai-hub-month` / `test-backfill` / `test-p0-2..6` / `test-ai-workplan` / `test-validate` / `test-ocr-detect` / `test-image-orient`。

### 三、云函数部署

1. 只部署本次真正改过的云函数，右键选「上传并部署：云端安装依赖（不上传 node_modules）」。**不要整体重传 `monthlySummary`、`ocrRecognize`**（各带几千个 node_modules 文件）。
2. `aiService` 部署后确认执行超时仍是 60 秒（`config.json` 已声明，首次部署有时会退回 3 秒）。
3. 提示词是两份逐字副本时（如 `REPORT_SYSTEM_PROMPT`），**云函数与小程序必须同版本**。顺序：先后端、后前端；必要时用 `AI_ENABLED` 开关过渡。

### 四、小程序发布

1. 隐私协议必须声明「选中的照片或视频信息」（`wx.chooseImage` 在 `ocr-extract` 与 `order-edit` 都有调用），未声明会被拦。
2. `project.config.json` 的 `packOptions.ignore` 要排除 `cloudfunctions` / `scripts` / `_deprecated` / `.zcode` 与根目录的 md 文档。
3. 建 tag 作为回滚点，必要时先推远端。

