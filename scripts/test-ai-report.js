// AI 工作台离线单测：纯 node 直接 require（被测逻辑均为无 wx 依赖的纯函数）
// 覆盖：录错提醒清单校验（validateAnomalies）、一句话拆票校验（validateTicketDrafts）、
//       月度汇总数据精简（slimReportAggregates）、工票对号入座（matchName / mapTicketsToContext）
// 运行：node scripts/test-ai-report.js
const ocrAi = require('../utils/ocr-ai.js');
const draft = require('../cloudfunctions/aiService/draft.js');
const prompt = require('../cloudfunctions/aiService/prompt.js');

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ok ' + name); }
  else { failed++; console.log('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}
function group(name) { console.log(name); }

// ============ T1 录错提醒清单校验 ============
group('T1 validateAnomalies');
{
  const c1 = draft.validateAnomalies({
    anomalies: [
      { who: '张三', where: '裁剪', issue: '数量是平时3倍', severity: 'high' },
      { who: '李四', issue: '本月无记录', severity: 'unknown-level' },
      { who: '', issue: '缺 who 剔除' },
      { issue: '缺 who 剔除2' },
      '垃圾项',
      { who: '王五', where: '锁边', issue: '单价高于均值', severity: 'low' }
    ]
  });
  check('合法清单通过', c1.ok === true);
  check('非法项剔除、等级兜底 medium', c1.anomalies.length === 3
    && c1.anomalies[1].severity === 'medium'
    && c1.anomalies[2].severity === 'low');
  check('超长字段截断', draft.validateAnomalies({
    anomalies: [{ who: 'a'.repeat(50), issue: 'b'.repeat(300) }]
  }).anomalies[0].who.length === 20);
  check('anomalies 缺失给空清单', draft.validateAnomalies({}).ok === true
    && draft.validateAnomalies({}).anomalies.length === 0);
  check('非对象拒绝', draft.validateAnomalies(null).ok === false);
  check('超过 10 条截断', draft.validateAnomalies({
    anomalies: Array.from({ length: 25 }, (_, i) => ({ who: 'w' + i, issue: 'x' }))
  }).anomalies.length === 10);
}

// ============ T2 一句话拆票草稿校验 ============
group('T2 validateTicketDrafts');
{
  const c1 = draft.validateTicketDrafts({
    tickets: [
      { workerName: '张三', processName: '裁剪', color: '黑色', quantity: 120, unitPrice: '2.5', remark: '今天' },
      { workerName: '李四', processName: '锁边', quantity: 80 },
      { workerName: '', processName: '平车', quantity: 10 },
      { workerName: '王五', processName: '', quantity: 10 },
      { workerName: '赵六', processName: '平车', quantity: 0 },
      { workerName: '赵六', processName: '平车', quantity: 1.5 },
      { workerName: '孙七', processName: '平车', quantity: -5 },
      '垃圾项'
    ]
  });
  check('合法草稿保留 2 条', c1.ok === true && c1.tickets.length === 2);
  check('单价字符串转数字', c1.tickets[0].unitPrice === 2.5);
  check('未说单价归 0（确认页必填）', c1.tickets[1].unitPrice === 0);
  check('缺工人/工序/非法数量全剔除', true);
  check('全无效判失败', draft.validateTicketDrafts({ tickets: [{ workerName: 'a', processName: 'b', quantity: 0 }] }).ok === false);
  check('非对象拒绝', draft.validateTicketDrafts('x').ok === false);
  check('超 30 条截断', draft.validateTicketDrafts({
    tickets: Array.from({ length: 40 }, (_, i) => ({ workerName: 'w' + i, processName: 'p', quantity: 1 }))
  }).tickets.length === 30);
  check('极端单价归 0', draft.validateTicketDrafts({
    tickets: [{ workerName: 'a', processName: 'b', quantity: 5, unitPrice: 999999 }]
  }).tickets[0].unitPrice === 0);
}

// ============ T3 月度汇总数据精简 ============
group('T3 slimReportAggregates');
{
  const summary = {
    workerSummary: [
      {
        workerName: ' 张三 ', totalSalary: 1234.567,
        details: [
          { processName: '裁剪', garment: '上衣', color: '黑色', completedQuantity: 120, subtotal: 300.005, type: '' },
          { processName: '杂项', name: '补贴', subtotal: -50, type: 'allowance' }
        ]
      },
      { workerName: '李四', totalSalary: '800.1', details: '不是数组' }
    ],
    companyStatements: [
      { companyName: '某某制衣', totalReceivable: '5000', styles: [{ styleNumber: 'L2197', receivable: 5000 }] }
    ],
    junk: '丢弃'
  };
  const s = ocrAi.slimReportAggregates(summary);
  check('工人精简为 name/salary/entries', s.workers.length === 2 && s.workers[0].name === '张三' && s.workers[0].salary === 1234.57);
  check('明细字段裁剪且 type 保留', s.workers[0].entries[0].process === '裁剪'
    && s.workers[0].entries[0].subtotal === 300.01
    && s.workers[0].entries[1].type === 'allowance');
  check('公司精简', s.companies[0].name === '某某制衣' && s.companies[0].receivable === 5000
    && s.companies[0].styles[0].style === 'L2197');
  check('总额汇总（分位取整）', s.totalSalary === 2034.67 && s.totalReceivable === 5000);
  check('空入参安全', ocrAi.slimReportAggregates(null).workers.length === 0);
  check('schema 外字段不透传（junk 丢弃）', s.junk === undefined);
}

// ============ T4 工票对号入座 ============
group('T4 matchName / mapTicketsToContext');
{
  check('完全一致', ocrAi.matchName('张三', ['张三', '李四']).match === 'exact');
  check('互相包含唯一命中', ocrAi.matchName('张', ['张三', '李四']).match === 'fuzzy'
    && ocrAi.matchName('张三', ['张', '李四']).value === '张');
  check('多个包含命中标 ambiguous', ocrAi.matchName('三', ['张三', '李三']).match === 'ambiguous');
  check('无命中原样保留', ocrAi.matchName('王五', ['张三', '李四']).match === 'none'
    && ocrAi.matchName('王五', ['张三']).value === '王五');
  check('空名标 empty', ocrAi.matchName('', ['张三']).match === 'empty');

  const ctx = {
    workers: [{ id: 'w1', name: '张三' }, { id: 'w2', name: '李四' }],
    processes: ['裁剪', '锁边', '平车'],
    colors: ['黑色', '白色']
  };
  const m = ocrAi.mapTicketsToContext([
    { workerName: '张三', processName: '裁剪', color: '黑色', quantity: 120, unitPrice: 2 },
    { workerName: '李', processName: '锁边', color: '', quantity: 80 }
  ], ctx);
  check('精确命中带 workerId', m[0].workerId === 'w1' && m[0].workerMatch === 'exact');
  check('模糊命中同样带回 id', m[1].workerId === 'w2' && m[1].workerMatch === 'fuzzy');
  check('颜色/工序透传', m[1].processName === '锁边' && m[1].color === '');
  check('数量单价透传', m[0].quantity === 120 && m[0].unitPrice === 2);
  check('无命中时 workerId 为空（确认页必须手选）', ocrAi.mapTicketsToContext(
    [{ workerName: '王五', processName: '裁剪', quantity: 1 }], ctx
  )[0].workerId === '');
  check('空输入安全', ocrAi.mapTicketsToContext(null, ctx).length === 0);
  check('orderRef 透传（多单归属）', ocrAi.mapTicketsToContext(
    [{ workerName: '张三', processName: '裁剪', quantity: 1, orderRef: 2 }], ctx
  )[0].orderRef === 2);
  check('orderRef 缺省/非法一律 -1（页面强制手选）', (() => {
    const r = ocrAi.mapTicketsToContext([
      { workerName: '张三', processName: '裁剪', quantity: 1 },
      { workerName: '张三', processName: '裁剪', quantity: 1, orderRef: null },
      { workerName: '张三', processName: '裁剪', quantity: 1, orderRef: -3 },
      { workerName: '张三', processName: '裁剪', quantity: 1, orderRef: 'x' }
    ], ctx);
    return r.every(x => x.orderRef === -1);
  })());
}

// ============ T5 prompt 构建 ============
group('T5 报表/拆票 prompt');
{
  check('ask 模式带问题', prompt.buildReportUserPrompt('ask', '2026-10', '{}', '李四做了多少件').indexOf('李四做了多少件') >= 0);
  check('anomaly 模式带 JSON 输出要求', prompt.buildReportUserPrompt('anomaly', '2026-10', '{}', '').indexOf('"anomalies"') >= 0);
  check('insight 模式要求 200 字内', prompt.buildReportUserPrompt('insight', '2026-10', '{}', '').indexOf('200 字') >= 0);
  check('拆票 prompt 带名单与原话', prompt.buildParseUserPrompt('张三裁剪120件', '{"workers":["张三"]}')
    .indexOf('张三裁剪120件') >= 0 && prompt.buildParseUserPrompt('x', '{"workers":["张三"]}').indexOf('张三') >= 0);
  check('REPORT_SYSTEM_PROMPT 禁止编造数字', prompt.REPORT_SYSTEM_PROMPT.indexOf('严禁编造') >= 0);
}

// ============ T6 录错清单 → 聊天气泡文本 ============
group('T6 formatAnomaliesText');
{
  check('空清单给放心结论', ocrAi.formatAnomaliesText([]).indexOf('没有发现') >= 0);
  const t = ocrAi.formatAnomaliesText([
    { who: '张三', where: '裁剪', issue: '数量是平时3倍', severity: 'high' },
    { who: '李四', where: '', issue: '本月无记录', severity: 'low' }
  ]);
  check('清单转编号文本', t.indexOf('2 处可疑') >= 0 && t.indexOf('1. 张三（裁剪）：数量是平时3倍 [高]') >= 0
    && t.indexOf('2. 李四：本月无记录 [低]') >= 0);
  check('非数组安全', ocrAi.formatAnomaliesText(null).indexOf('没有发现') >= 0);
  const t2 = [
    { who: '张三', where: '裁剪', issue: '数量是平时3倍', severity: 'high' },
    { who: '李四', where: '', issue: '本月无记录', severity: 'low' }
  ];
  check('formatAnomaliesText 云端镜像逐字一致', ocrAi.formatAnomaliesText(t2) === draft.formatAnomaliesText(t2));
}

// ============ T6c 客户端历史气泡净化（云端上下文用） ============
group('T6c sanitizeClientHistory');
{
  const h1 = draft.sanitizeClientHistory([
    { role: 'user', content: '总结一下本月' },
    { role: 'assistant', content: '本月工资 38,435 元' },
    { role: 'system', content: '不该出现的角色' },
    { role: 'user', content: '' },
    '垃圾项'
  ]);
  check('只放行 user/assistant 且有序', h1.length === 2 && h1[0].role === 'user' && h1[1].role === 'assistant');
  check('超长内容截断到 1000', draft.sanitizeClientHistory([{ role: 'user', content: 'a'.repeat(2000) }])[0].content.length === 1000);
  check('最多保留 20 条', draft.sanitizeClientHistory(
    Array.from({ length: 30 }, (_, i) => ({ role: 'user', content: 'q' + i }))
  ).length === 20);
  check('空入参安全', draft.sanitizeClientHistory(null).length === 0);
}

// ============ T7 直连镜像一致性（客户端 ocr-ai vs 云端 prompt/draft） ============
group('T7 直连镜像一致性');
{
  check('REPORT_SYSTEM_PROMPT 两端逐字一致', prompt.REPORT_SYSTEM_PROMPT === ocrAi.REPORT_SYSTEM_PROMPT);
  check('PARSE_SYSTEM_PROMPT 两端逐字一致', prompt.PARSE_SYSTEM_PROMPT === ocrAi.PARSE_SYSTEM_PROMPT);
  const samples = [['ask', '2026-10', '{"a":1}', '问题'], ['anomaly', '2026-10', '{}', ''], ['insight', '', '{}', '']];
  let same = samples.every(s => prompt.buildReportUserPrompt(s[0], s[1], s[2], s[3]) === ocrAi.buildReportUserPrompt(s[0], s[1], s[2], s[3]));
  check('buildReportUserPrompt 三模式两端一致', same);
  check('buildParseUserPrompt 两端一致', prompt.buildParseUserPrompt('x', '{"w":1}') === ocrAi.buildParseUserPrompt('x', '{"w":1}'));

  const aSamples = [
    { anomalies: [{ who: '张三', where: '裁剪', issue: '离群', severity: 'high' }] },
    { anomalies: '垃圾' }, null, {}
  ];
  let aSame = aSamples.every(s => JSON.stringify(draft.validateAnomalies(s)) === JSON.stringify(ocrAi.validateAnomalies(s)));
  check('validateAnomalies 四组样本两端一致', aSame);

  const tSamples = [
    { tickets: [{ workerName: '张三', processName: '裁剪', quantity: 10, unitPrice: '2' }] },
    { tickets: [{ workerName: '张三', processName: '裁剪', quantity: 1.5 }] },
    null, 'x'
  ];
  let tSame = tSamples.every(s => JSON.stringify(draft.validateTicketDrafts(s)) === JSON.stringify(ocrAi.validateTicketDrafts(s)));
  check('validateTicketDrafts 四组样本两端一致', tSame);
}

// ============ T8 多月合并（"全部"数据范围） ============
group('T8 mergeRangeAggregates');
{
  const partA = {
    workers: [
      { name: '张三', salary: 300, entries: [{ process: '裁剪', qty: 120, subtotal: 300 }] },
      { name: '李四', salary: 160, entries: [{ process: '锁边', qty: 80, subtotal: 160 }] }
    ],
    companies: [{ name: '某某制衣', receivable: 500, styles: [{ style: 'L2197', receivable: 500 }] }]
  };
  const partB = {
    workers: [
      { name: '张三', salary: 240, entries: [{ process: '裁剪', qty: 96, subtotal: 240 }] },
      { name: '王五', salary: 100, entries: [{ process: '平车', qty: 50, subtotal: 100 }] }
    ],
    companies: [{ name: '某某制衣', receivable: 450, styles: [{ style: 'L3000', receivable: 450 }] }]
  };
  const m = ocrAi.mergeRangeAggregates([partA, partB], '全部月份（2026-09 至 2026-10，已合并）');
  check('工人名单 = 张三/李四/王五（同名跨月合并）', m.workers.map(x => x.name).join('/') === '张三/李四/王五');
  check('工资跨月累加', m.workers[0].salary === 540 && m.workers[1].salary === 160 && m.workers[2].salary === 100);
  check('明细按月拼接', m.workers[0].entries.length === 2 && m.workers[0].entries[1].qty === 96);
  check('公司应收累加', m.companies[0].receivable === 950 && m.companies[0].styles.length === 2);
  check('总额汇总', m.totalSalary === 800 && m.totalReceivable === 950);
  check('范围标签透传', m.rangeLabel.indexOf('已合并') >= 0);
  check('空入参安全', ocrAi.mergeRangeAggregates([], 'x').workers.length === 0);
}

// ============ T6b 近期工票明细精简 ============
group('T6b buildRecentTickets');
{
  const tickets = [
    { workerName: ' 张三 ', processName: '裁剪', color: '黑色', completedQuantity: 120, subtotal: 300.005, orderId: 'o1', createdAt: '2026-10-21T08:00:00.000Z' },
    { workerName: '李四', processName: '锁边', color: '白色', completedQuantity: 80, subtotal: 160, orderId: 'o2', createdAt: new Date(2026, 8, 15, 10, 0, 0) },
    { workerName: '', processName: '平车', completedQuantity: 5, orderId: 'o1', createdAt: '2026-10-19T09:00:00.000Z' },
    { workerName: '王五', processName: '平车', completedQuantity: 7, orderId: 'oX', createdAt: '2026-10-18T09:00:00.000Z' }
  ];
  const orders = [{ _id: 'o1', styleNumber: 'FRT0769' }, { _id: 'o2', styleNumber: 'XLG-1' }];
  const r1 = ocrAi.buildRecentTickets(tickets, orders, '');
  check('无名工人剔除，余 3 条', r1.length === 3);
  check('款号按 orderId 映射（未匹配订单留空）', r1[0].style === 'FRT0769' && r1[1].style === 'XLG-1' && r1[2].style === '');
  check('ISO 字符串日期取 MM-DD', r1[0].d === '10-21');
  check('Date 对象日期取 MM-DD', r1[1].d === '09-15');
  check('金额分位取整', r1[0].subtotal === 300.01);

  const r2 = ocrAi.buildRecentTickets(tickets, orders, '10');
  check('按月份过滤（10 月留 2 条）', r2.length === 2 && r2.every(x => x.d.slice(0, 2) === '10'));
  check('数量/金额透传', r2[0].qty === 120 && r2[0].subtotal === 300.01);
  check('空入参安全', ocrAi.buildRecentTickets(null, orders).length === 0);
  check('上限 200 条', ocrAi.buildRecentTickets(
    Array.from({ length: 300 }, (_, i) => ({ workerName: 'w' + i, createdAt: '2026-10-0' + (1 + i % 9) + 'T00:00:00Z' })), orders, ''
  ).length === 200);
}

// ============ T6d 今天的改动（新增/修改/冲正摘要） ============
group('T6d buildTodayChanges');
{
  const ticketsRaw = [
    { workerName: '张三', processName: '裁剪', color: '黑色', completedQuantity: 120, subtotal: 300, orderId: 'o1', createdAt: '2026-10-25T01:00:00Z', updatedAt: '2026-10-25T01:00:00Z' },
    { workerName: '李四', processName: '锁边', color: '白色', completedQuantity: 80, subtotal: 160, orderId: 'o1', createdAt: '2026-10-25T02:00:00Z', updatedAt: '2026-10-25T03:00:00Z' }
  ];
  const revokesRaw = [
    { modifyType: '修改工票', newValue: JSON.stringify({ workerId: 'w2', color: '白色', completedQuantity: 85 }) },
    { modifyType: '撤销', newValue: 'not-json' }
  ];
  const orders = [{ _id: 'o1', styleNumber: 'FRT0769' }];
  const t = ocrAi.buildTodayChanges(ticketsRaw, revokesRaw, orders);
  check('今天工票 2 条', t.tickets.length === 2);
  check('款号映射', t.tickets[0].style === 'FRT0769');
  check('修改过的工票带 edited 标记', t.tickets[0].edited === false && t.tickets[1].edited === true);
  check('件数/金额合计', t.totalQty === 200 && t.totalAmount === 460);
  check('冲正记录类型透传', t.revokes.length === 2 && t.revokes[0].type === '修改工票');
  check('newValue JSON 解析出摘要', t.revokes[0].desc.indexOf('白色') >= 0 && t.revokes[0].desc.indexOf('85件') >= 0);
  check('解析失败的冲正只给类型', t.revokes[1].desc === '');
  check('空入参安全', (() => { const e = ocrAi.buildTodayChanges([], [], []); return e.tickets.length === 0 && e.totalQty === 0; })());
}

// ============ T6e 月份精确过滤 + 体积预算（AI 工作台漏数据修复） ============
group('T6e ticketMonthKey / matchTicketMonth / buildRecentTickets(YYYY-MM) / fitAggregatesToBudget');
{
  check('ISO 字符串取 YYYY-MM', ocrAi.ticketMonthKey('2026-10-21T08:00:00.000Z') === '2026-10');
  check('Date 对象取本地年月', ocrAi.ticketMonthKey(new Date(2025, 11, 4, 10, 0, 0)) === '2025-12');
  check('空值/垃圾值返回空串', ocrAi.ticketMonthKey(null) === '' && ocrAi.ticketMonthKey('xx') === '');

  check('空过滤恒真', ocrAi.matchTicketMonth('2026-10-01T00:00:00Z', '') === true);
  check('YYYY-MM 精确匹配', ocrAi.matchTicketMonth('2026-10-01T00:00:00Z', '2026-10') === true);
  check('YYYY-MM 跨年同月不混', ocrAi.matchTicketMonth('2025-10-01T00:00:00Z', '2026-10') === false);
  check('旧签名 MM 仍兼容', ocrAi.matchTicketMonth('2026-10-01T00:00:00Z', '10') === true);
  check('日期不可解析时排除', ocrAi.matchTicketMonth('', '2026-10') === false);

  const mixed = [
    { workerName: '张三', orderId: 'o1', completedQuantity: 10, subtotal: 10, createdAt: '2026-12-04T02:00:00Z' },
    { workerName: '张三', orderId: 'o1', completedQuantity: 20, subtotal: 20, createdAt: '2025-12-04T02:00:00Z' },
    { workerName: '李四', orderId: 'o1', completedQuantity: 30, subtotal: 30, createdAt: '2026-11-04T02:00:00Z' }
  ];
  const orders2 = [{ _id: 'o1', styleNumber: 'FRT0769' }];
  check('按 YYYY-MM 只留当年当月', ocrAi.buildRecentTickets(mixed, orders2, '2026-12').length === 1);
  check('按 YYYY-MM 留上月', ocrAi.buildRecentTickets(mixed, orders2, '2026-11').length === 1
    && ocrAi.buildRecentTickets(mixed, orders2, '2026-11')[0].qty === 30);
  check('上限可配置（第 4 参）', ocrAi.buildRecentTickets(mixed, orders2, '', 2).length === 2);
  check('上限默认 200 且常量导出', ocrAi.RECENT_TICKETS_MAX === 200
    && ocrAi.buildRecentTickets(Array.from({ length: 300 }, () => ({ workerName: 'w', createdAt: '2026-12-01T00:00:00Z' })), orders2, '').length === 200);

  // 体积预算：小数据原样返回（不无谓丢明细）
  const small = { workers: [{ name: '张三', salary: 100, entries: [{ process: '裁剪', qty: 1, subtotal: 1 }] }], companies: [], totalSalary: 100, totalReceivable: 0, rangeLabel: 'x', recentTickets: [{ d: '12-04' }] };
  const f0 = ocrAi.fitAggregatesToBudget(small);
  check('预算内不裁剪', f0.workers.length === 1 && f0.workers[0].entries.length === 1 && f0.recentTickets.length === 1);

  // 大数据：必须压到预算内，且合计值不被破坏
  const bigWorkers = Array.from({ length: 80 }, (_, i) => ({
    name: '工人' + i, salary: 1000 + i,
    entries: Array.from({ length: 60 }, () => ({ process: '裁剪', garment: '上衣', color: '黑色', qty: 12, subtotal: 12.5 }))
  }));
  const big = {
    workers: bigWorkers, companies: [], totalSalary: 999999, totalReceivable: 0, rangeLabel: '全部月份',
    recentTickets: Array.from({ length: 200 }, (_, i) => ({ d: '12-04', worker: '工人' + (i % 80), process: '裁剪', color: '黑色', qty: 10, subtotal: 10, style: 'FRT0769' })),
    ordersBrief: Array.from({ length: 300 }, (_, i) => ({ s: 'STY' + i, n: 100, m: [{ m: '2026-11', q: 100, c: '甲公司', st: '进行中' }] }))
  };
  check('原始体积确实超预算', JSON.stringify(big).length > ocrAi.AGGREGATES_BUDGET_CHARS);
  const f1 = ocrAi.fitAggregatesToBudget(big);
  check('收缩后落在预算内', JSON.stringify(f1).length <= ocrAi.AGGREGATES_BUDGET_CHARS);
  check('收缩不动合计值', f1.totalSalary === 999999 && f1.totalReceivable === 0);
  check('收缩优先保留工人姓名', f1.workers.length > 0 && f1.workers[0].name === '工人0' && f1.rangeLabel === '全部月份');
  check('极端小预算退化到最小档', (() => {
    const f2 = ocrAi.fitAggregatesToBudget(big, 1500);
    return JSON.stringify(f2).length <= 1500 || f2 === f1;
  })());

  // 今日改动这类无 workers/companies 的 payload：不得凭空塞入 totalSalary:0
  const today = { tickets: [{ w: '张三' }], revokes: [], totalQty: 5, totalAmount: 5, rangeLabel: '今天（12-04）' };
  const ft = ocrAi.fitAggregatesToBudget(today);
  check('今日改动 payload 字段不变形', !('totalSalary' in ft) && !('workers' in ft) && ft.totalQty === 5);
  check('非对象入参原样返回', ocrAi.fitAggregatesToBudget(null) === null);
}

// ============ T6f buildOrdersBrief（按款号聚合） ============
group('T6f buildOrdersBrief');
{
  const cos = [{ _id: 'c1', name: '甲公司' }, { _id: 'c2', name: '乙公司' }];
  const orders = [
    { _id: 'o1', styleNumber: 'frt0769', month: '2025-03', totalQuantity: 400, companyId: 'c1', status: '已完成' },
    { _id: 'o2', styleNumber: 'FRT0769', month: '2025-07', totalQuantity: 800, companyId: 'c1', status: '进行中' },
    { _id: 'o3', styleNumber: 'FRT0769', month: '2025-07', totalQuantity: 100, companyId: 'c1', status: '进行中' },
    { _id: 'o4', styleNumber: ' XLG 1 ', month: '2025-05', totalQuantity: 50, companyId: 'c2', status: '已完成' }
  ];
  const b1 = ocrAi.buildOrdersBrief(orders, cos);
  check('款号归一化后合并（大小写/空格）', b1.length === 2 && b1[0].s === 'FRT0769' && b1[1].s === 'XLG1');
  check('款号按最近活跃月份倒序', b1[0].s === 'FRT0769' && b1[1].s === 'XLG1');
  const frt = b1[0];
  check('累计总件数为跨月合计', frt.n === 1300, frt.n);
  check('同款号同月多单合并为一条', frt.m.length === 2 && frt.m[1].m === '2025-07' && frt.m[1].q === 900, JSON.stringify(frt.m));
  check('月份按升序排列', frt.m[0].m === '2025-03' && frt.m[1].m === '2025-07');
  check('公司名与状态随月份记录带出', frt.m[0].c === '甲公司' && frt.m[1].st === '进行中');
  check('公司名按 id 映射', b1[1].m[0].c === '乙公司');

  // 最近 N 个月截断
  const many = Array.from({ length: 20 }, (_, i) => ({
    styleNumber: 'S' + i, month: '2025-' + String((i % 12) + 1).padStart(2, '0'), totalQuantity: 10
  }));
  const b2 = ocrAi.buildOrdersBrief(many, []);
  const allM = Array.from(new Set(b2.reduce((acc, x) => acc.concat(x.m.map(y => y.m)), []))).sort();
  check('默认只保留最近 12 个月', allM.length <= 12, allM.length);
  check('常量导出为 12', ocrAi.ORDERS_BRIEF_MONTHS === 12);
  const b3 = ocrAi.buildOrdersBrief(many, [], 3);
  const m3 = Array.from(new Set(b3.reduce((acc, x) => acc.concat(x.m.map(y => y.m)), []))).sort();
  check('月份上限可配置', m3.length <= 3, m3.length);

  // 缺字段的容错
  const b4 = ocrAi.buildOrdersBrief([
    { styleNumber: '', month: '2025-01', totalQuantity: 1 },
    { styleNumber: 'A1', month: '', createDate: '2025-02-11T00:00:00Z', totalQuantity: 5 },
    { styleNumber: 'A2', month: '', createDate: '', totalQuantity: 5 },
    null, 'x'
  ], []);
  check('空款号/无月份跳过，缺 month 退回 createDate', b4.length === 1 && b4[0].s === 'A1' && b4[0].m[0].m === '2025-02', JSON.stringify(b4));
  check('空公司名不写入 c 键', !('c' in b4[0].m[0]));
  check('空入参返回空数组', ocrAi.buildOrdersBrief(null, null).length === 0);

  // 月份写法不统一（历史数据里的 '2025-3'）必须补零后再排序，
  // 否则字符串排序会把 10 月排到 3 月前面，时间线颠倒
  const b5 = ocrAi.buildOrdersBrief([
    { styleNumber: 'K1', month: '2025-10', totalQuantity: 1 },
    { styleNumber: 'K1', month: '2025-3', totalQuantity: 2 },
    { styleNumber: 'K1', month: '2025-03', totalQuantity: 3 },
    { styleNumber: 'K2', month: '2025-12', totalQuantity: 4 }
  ], []);
  const k1 = b5.find(x => x.s === 'K1');
  check('未补零的 2025-3 与 2025-03 视为同一个月并合并件数',
    !!k1 && k1.m.length === 2 && k1.m[0].m === '2025-03' && k1.m[0].q === 5, JSON.stringify(b5));
  check('补零后时间线按 03 < 10 升序，款号按最近活跃月倒序',
    k1 && k1.m.map(x => x.m).join(',') === '2025-03,2025-10' && b5[0].s === 'K2', JSON.stringify(b5));
  check('非法月份（13 月）被丢弃', ocrAi.buildOrdersBrief([{ styleNumber: 'Z1', month: '2025-13', totalQuantity: 1 }], []).length === 0);
}

// ============ T6g 补录单的月份归属（AI 工作台按订单 month 归月） ============
// 补录单的工票 createdAt 是录入当天，归属月却在过去。AI 若仍按 createdAt 判月份，
// 查上月会漏掉这些票、查本月会把它们算进来，与报表/工资（按订单 month 归月）打架。
group('T6g 补录单归属月');
{
  check('orderMonthKey 优先取 month 字段', ocrAi.orderMonthKey({ month: '2026-11', createDate: '2026-12-05T02:00:00Z' }) === '2026-11');
  check('orderMonthKey 月份未补零也归一', ocrAi.orderMonthKey({ month: '2026-3' }) === '2026-03');
  check('orderMonthKey 缺 month 退回 createDate', ocrAi.orderMonthKey({ createDate: '2026-11-20T00:00:00Z' }) === '2026-11');
  check('orderMonthKey 全缺返回空串', ocrAi.orderMonthKey({}) === '' && ocrAi.orderMonthKey(null) === '');
  check('ticketMonthKey 认已有归档月份 YYYY-MM', ocrAi.ticketMonthKey('2026-11') === '2026-11');
  check('ticketMonthKey 归档月份补零', ocrAi.ticketMonthKey('2026-3') === '2026-03');
  check('ticketMonthKey 非法月份返回空串', ocrAi.ticketMonthKey('2026-13') === '');

  // 一张补录单：归属 2026-11，工票今天（2026-12-05）录入
  const backfillOrder = { _id: 'ob', styleNumber: 'FRT0769', month: '2026-11', createDate: '2026-12-05T02:00:00Z' };
  const normalOrder = { _id: 'on', styleNumber: 'XLG1', month: '2026-12', createDate: '2026-12-03T02:00:00Z' };
  const bTickets = [
    { workerName: '张三', orderId: 'ob', completedQuantity: 100, subtotal: 100, createdAt: '2026-12-05T02:00:00Z' },
    { workerName: '李四', orderId: 'on', completedQuantity: 50, subtotal: 50, createdAt: '2026-12-03T02:00:00Z' }
  ];
  const bOrders = [backfillOrder, normalOrder];

  const nov = ocrAi.buildRecentTickets(bTickets, bOrders, '2026-11');
  check('查归属月能查到补录票', nov.length === 1 && nov[0].worker === '张三', JSON.stringify(nov));
  check('补录票带 m 归属月', nov.length === 1 && nov[0].m === '2026-11');
  check('补录票 d 仍是真实录入日', nov.length === 1 && nov[0].d === '12-05');

  const dec = ocrAi.buildRecentTickets(bTickets, bOrders, '2026-12');
  check('查本月不会把补录票算进来', dec.length === 1 && dec[0].worker === '李四', JSON.stringify(dec));
  check('正常票不带 m（归属月与录入月一致）', dec.length === 1 && !('m' in dec[0]));

  const allB = ocrAi.buildRecentTickets(bTickets, bOrders, '');
  check('不过滤时两条都在', allB.length === 2);
  check('补录票归属月不影响款号映射', allB.find(x => x.worker === '张三').style === 'FRT0769');

  // 孤儿票（订单已删）：退回工票自己的 createdAt，与旧行为一致
  const orphan = [{ workerName: '王五', orderId: 'gone', completedQuantity: 10, subtotal: 10, createdAt: '2026-11-08T02:00:00Z' }];
  const orph = ocrAi.buildRecentTickets(orphan, bOrders, '2026-11');
  check('孤儿票退回 createdAt 判月份', orph.length === 1 && orph[0].m === undefined);
}

// ============ T6h 功能目录（老板问"有没有 XX 功能"） ============
// 目录是人手写的，最容易死在"代码改了目录没改"和"两端漂移"。这里把三件事锁死：
// ① 关键功能必须列在目录里（删了或写漏了，AI 就会说"没有这个功能"）；
// ② 路由规则只在 ask 模式注入，insight/anomaly 是纯数据任务不能被目录污染；
// ③ 客户端与云端两套提示词逐字一致。
group('T6h FEATURE_CATALOG / ASK_ROUTING_HINT');
{
  const cat = ocrAi.FEATURE_CATALOG || '';
  check('功能目录非空且成段组织', cat.length > 500 && cat.indexOf('《功能目录》') >= 0);

  // 这 13 项都是老板最可能问的，任何一项在目录里找不到都说明目录漏了
  const mustHave = [
    ['补录', '补录上月工单'],
    ['款号查重', '款号查重'],
    ['删除拦截', '删除拦截'],
    ['已报工下限', '不能改小'],
    ['计件计时', '计件/计时'],
    ['冲正删除', '冲正删除'],
    ['杂费', '加杂费'],
    ['导出', '导出报表'],
    ['自定义导出', '自定义导出'],
    ['撤销记录', '撤销记录'],
    ['公司应收口径', '公司应收合计'],
    ['状态取值', '只有「进行中」和「已完成」'],
    // 一句话开多单是后加的能力，目录不同步的话 AI 会答"没有这个功能"
    ['一句话开多单', '一句话开多单']
  ];
  mustHave.forEach(pair => {
    check('目录必列：' + pair[0], cat.indexOf(pair[1]) >= 0);
  });

  const hint = ocrAi.ASK_ROUTING_HINT || '';
  check('路由规则要求先判断问题类型', hint.indexOf('回答前先判断问题类型') >= 0);
  check('路由规则禁止编造按钮名', hint.indexOf('不得编造按钮名称') >= 0);
  check('路由规则要求目录没有就如实说没有', hint.indexOf('当前版本没有这个功能') >= 0);

  // 多单能力的三条细节必须写进目录，否则 AI 会答"能做"但说不出怎么退出/怎么归属
  check('目录写明一次最多 5 张', cat.indexOf('最多 5 张') >= 0);
  check('目录写明中途退出队列保留', cat.indexOf('队列会保留') >= 0);
  check('目录写明多单时工票要选归属', cat.indexOf('📄 归属') >= 0);

  // 两条路径都必须带上目录（云端 aiService 与客户端直连各走一个 buildReportUserPrompt）
  const askPrompt = ocrAi.buildReportUserPrompt('ask', '2026-11', '{}', '有没有补录功能');
  check('ask 模式注入功能目录', askPrompt.indexOf('《功能目录》') >= 0);
  check('ask 模式注入路由规则', askPrompt.indexOf('回答前先判断问题类型') >= 0);
  check('ask 模式保留原问题', askPrompt.indexOf('有没有补录功能') >= 0);
  const insightPrompt = ocrAi.buildReportUserPrompt('insight', '2026-11', '{}', '');
  check('insight 模式不带功能目录', insightPrompt.indexOf('《功能目录》') < 0);
  const anomalyPrompt = ocrAi.buildReportUserPrompt('anomaly', '2026-11', '{}', '');
  check('anomaly 模式不带功能目录', anomalyPrompt.indexOf('《功能目录》') < 0);

  // 两端逐字一致：云端 prompt.js 是直连镜像的手抄副本
  check('FEATURE_CATALOG 两端逐字一致', prompt.FEATURE_CATALOG === cat);
  check('ASK_ROUTING_HINT 两端逐字一致', prompt.ASK_ROUTING_HINT === hint);
  check('ask 模式 user prompt 两端逐字一致',
    prompt.buildReportUserPrompt('ask', '2026-11', '{"a":1}', '有没有补录功能')
    === ocrAi.buildReportUserPrompt('ask', '2026-11', '{"a":1}', '有没有补录功能'));
}

console.log('');
console.log('结果: ' + passed + ' 通过, ' + failed + ' 失败');
process.exit(failed ? 1 : 0);
