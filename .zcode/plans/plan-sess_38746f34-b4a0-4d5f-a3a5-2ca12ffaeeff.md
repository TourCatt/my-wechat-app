按审查报告分四个阶段修复（已按用户要求调整：getAll 保持循环分页拉取全量，页大小用 20 是因为小程序端单次 get 上限即 20——写 100 会被钳制导致翻页终止条件永假而丢数据）：

**阶段一：🔴 高危数据正确性**
1. `数据库工具类.js` getAll：循环分页拉取全量——每页 limit(20)、skip 按实际返回条数递增，直到取回不足一页（保留循环结构，仅修正页大小与终止条件）
2. `workDetailService` 云函数重写：确定性 _id（orderId_processName_workerId_garment_color）原子防重 + 字段白名单 + 服务端算 subtotal + 数值校验；新增 edit action（事务内作废旧记录+写新记录，目标键冲突时旧记录不动）；`process-detail.js` 编辑分支改走该云函数（修复"作废后新增失败丢数据"）
3. `reports-page.js` openCompanyNote：无 style 入口回退纯 companyId 键（修复公司总备注失效与 undefined 渲染）
4. `reports-page.js` load/_loadMiscFees：请求序号 + 月份校验防切月竞态
5. `order-edit.js` persistOrder：编辑保存前拉工票——禁止删除有工票的颜色行、禁止把数量减到低于已报工数；catch 识别乐观锁冲突

**阶段二：🔴 原子乐观锁与安全**
6. 新建 `dataService` 云函数：服务端 where({_id,_version}) 条件 update/remove（+inc 版本）实现真原子乐观锁；客户端 `updateWithVersion`/`deleteDocumentWithLock` 改为优先走云函数，未部署/调用失败时自动回退原客户端逻辑
7. dataService/workDetailService/masterDataService/monthlySummary 入口加管理员 openid 白名单（列表为空时放行并告警，避免未配置时锁死）；security_rules.json 补 misc_fees 集合

**阶段三：🟡 中危**
8. measureTabs 测量失败重置标志重试 + contentReady 渲染回调后测量（master-data-page、reports-page，修复 Tab 指示条消失）
9. 键盘监听保存回调引用，onUnload/detached 用 wx.offKeyboardHeightChange 注销（order-detail、process-detail、master-data-page、reports-page 共 4 处）
10. hideLoading 先于 showToast（reports-page 6 处、master-data-page 2 处，共 8-9 处）
11. process-detail 编辑弹窗：尺码求和/校验统一按完整 sizeList（含订单已删尺码），sizeTags 渲染完整列表（修复编辑死锁）
12. order-detail：catch 内 e.message 兜底（防 TypeError）；loadError 失败重试 UI；legacy 订单幻影行删除时明确提示
13. order-edit：重复颜色行查重；删行二次确认；数量/尺码必须为非负整数且码数和=行数量；图片上传 Promise.allSettled + 总数封顶 9 + 合并 setData
14. master-data-page：save 防重复提交守卫；refresh() 复用加载节流（消除冷启动 observer+onShow 双载）；删除弹窗找不到记录直接 return；index-page refresh 同样接入节流

**阶段四：🟢 低危与清理**
15. 顺手修复：wx:key 补齐/修正（order-detail、reports-page 多处）、防抖定时器 detached 清理、云函数默认月改东八区、报表空态排除 isLoading、previewImage 过滤空 URL、getFileURL 按 50 分批
16. app.json 删除无效 preloadRule；死代码目录 pages/index、pages/master-data、pages/reports 移入 _deprecated/（均为 git 未跟踪文件，不直接删除以便可恢复）

验证：微信开发者工具编译检查；云函数需手动重新部署，最后给出部署清单。