# 工厂计件工资管理小程序

这是微信小程序原生 JavaScript + 微信云开发版本。

## 导入与部署

1. 使用微信开发者工具导入本目录，在 `app.js` 的 `envId` 填入云开发环境 ID。
2. 开通云开发后，在云函数终端执行 `npm install wx-server-sdk`，运行 `node scripts/init-db.js` 创建 6 个集合。
3. 在云开发数据库中为 `work_details` 创建联合索引：`orderId` 升序、`processName` 升序；建议另建 `isRevoked` 和 `workerId` 索引。
4. 上传并部署 `cloudfunctions/monthlySummary` 云函数。
5. 在 `companies`、`workers`、`template_library` 中录入基础资料后即可创建生产单。

模板保存生产单时使用 `JSON.parse(JSON.stringify(processes))` 深拷贝到 `templateSnapshot`；工票修改和删除均采用冲正方式，汇总云函数只统计 `isRevoked: false` 的明细。
