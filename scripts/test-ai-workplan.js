// 一句话开工离线单测：纯 node 直接 require（被测逻辑均为无 wx 依赖的纯函数）
// 覆盖：双段计划校验（validateSentencePlan）、建单页草稿生成（buildOrderEditDraft）、
//       工票分码明细（buildTicketSizeDetails）、镜像一致性（客户端 vs 云端）
// 运行：node scripts/test-ai-workplan.js
const ocrAi = require('../utils/ocr-ai.js');
const draft = require('../cloudfunctions/aiService/draft.js');
const prompt = require('../cloudfunctions/aiService/prompt.js');
const models = require('../cloudfunctions/aiService/models.js');

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ok ' + name); }
  else { failed++; console.log('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}
function group(name) { console.log(name); }

// 老板的原话拆出来的计划（本例：绿色只有小码共120件；红色小/大/中码数量待填；某某人打边1元全做绿色）
const spokenPlan = {
  order: {
    companyName: '某某',
    styleNumber: '',
    colors: [
      { color: '绿色', garment: '上衣', sizes: [{ size: '小码', qty: 0 }], totalQty: 120 },
      { color: '红色', garment: '上衣', sizes: [{ size: '小码', qty: 0 }, { size: '大码', qty: 0 }, { size: '中码', qty: 0 }], totalQty: 0 }
    ]
  },
  tickets: [
    { workerName: '某某', processName: '打边', color: '绿色', quantity: 120, unitPrice: 1, remark: '' }
  ]
};

// ============ T1 双段计划校验 ============
group('T1 validateSentencePlan');
{
  const c1 = draft.validateSentencePlan(spokenPlan);
  check('合法双段通过', c1.ok === true);
  check('order 保留：公司/空款号/两色', c1.order && c1.order.companyName === '某某' && c1.order.styleNumber === '' && c1.order.colors.length === 2);
  check('红色无数量也保留（3 个尺码挂上）', c1.order.colors[1].sizes.length === 3);
  check('tickets 透传', c1.tickets.length === 1 && c1.tickets[0].quantity === 120);

  const c2 = draft.validateSentencePlan({
    tickets: [{ workerName: '张三', processName: '裁剪', quantity: 10 }]
  });
  check('纯工票（order=null）通过', c2.ok === true && c2.order === null && c2.tickets.length === 1);
  check('纯工票时 orders 为空数组、orderRef 恒为 null', c2.orders.length === 0 && c2.tickets[0].orderRef === null);
  check('颜色无尺码无总数 → 无效颜色行剔除，极简工单保留（colors 空）', (() => {
    const r = draft.validateSentencePlan({ order: { companyName: 'x', colors: [{ color: '黑' }] }, tickets: [] });
    return r.ok === true && r.order && r.order.styleNumber === '' && r.order.colors.length === 0;
  })());
  check('极简工单（只有款号）保留', (() => {
    const r = draft.validateSentencePlan({ order: { companyName: '', styleNumber: 'cs10-2', colors: [] }, tickets: [] });
    return r.ok === true && r.order && r.order.styleNumber === 'cs10-2' && r.order.colors.length === 0;
  })());
  check('全空拒绝', draft.validateSentencePlan({ order: null, tickets: [] }).ok === false);
  check('非对象拒绝', draft.validateSentencePlan('x').ok === false);
  check('缺款号允许（老板自己补）', draft.validateSentencePlan(JSON.parse(JSON.stringify(spokenPlan))).order.styleNumber === '');
}

// ============ T1b 多张新单（orders 数组） ============
group('T1b validateSentencePlan 多单');
{
  const three = {
    orders: [
      { companyName: '上尚', styleNumber: 'ces-1', colors: [] },
      { companyName: '上尚', styleNumber: 'ces-2', colors: [] },
      { companyName: '上尚', styleNumber: 'ces-3', colors: [] }
    ],
    tickets: []
  };
  const r = draft.validateSentencePlan(three);
  check('三张单全保留', r.ok === true && r.orders.length === 3);
  check('款号各自独立不串联', r.orders.map(o => o.styleNumber).join(',') === 'ces-1,ces-2,ces-3');
  check('order 兼容字段 = orders[0]', r.order && r.order.styleNumber === 'ces-1');

  // 超过上限截断到 MAX_ORDERS
  const many = { orders: Array.from({ length: 8 }, (_, i) => ({ styleNumber: 'S' + i })), tickets: [] };
  const rm = draft.validateSentencePlan(many);
  check('超 5 张截断到 MAX_ORDERS', rm.orders.length === draft.MAX_ORDERS && draft.MAX_ORDERS === 5);
  check('截断保留前 5 张顺序', rm.orders.map(o => o.styleNumber).join(',') === 'S0,S1,S2,S3,S4');

  // 无效单被剔除，但不影响其它单
  const mixed = { orders: [{ styleNumber: '' }, { styleNumber: 'OK-1' }], tickets: [] };
  const rmx = draft.validateSentencePlan(mixed);
  check('无效单剔除后只留有效单', rmx.orders.length === 1 && rmx.orders[0].styleNumber === 'OK-1');

  // 兼容旧版单 order 对象
  const legacy = draft.validateSentencePlan({ order: { styleNumber: 'LEG-1' }, tickets: [] });
  check('旧版单个 order 对象兼容（orders 长度 1）', legacy.ok === true && legacy.orders.length === 1 && legacy.order.styleNumber === 'LEG-1');

  // orderRef 归属
  const withRef = draft.validateSentencePlan({
    orders: [{ styleNumber: 'A-1' }, { styleNumber: 'A-2' }],
    tickets: [
      { workerName: '张三', processName: '裁剪', quantity: 10, orderRef: 1 },
      { workerName: '李四', processName: '平车', quantity: 5, orderRef: 9 },
      { workerName: '王五', processName: '打边', quantity: 5 },
      { workerName: '赵六', processName: '整烫', quantity: 5, orderRef: '1' }
    ]
  });
  check('orderRef 合法值保留', withRef.tickets[0].orderRef === 1);
  check('orderRef 越界置 null', withRef.tickets[1].orderRef === null);
  check('orderRef 缺省置 null（不给默认值）', withRef.tickets[2].orderRef === null);
  check('orderRef 字符串数字归一化为整数', withRef.tickets[3].orderRef === 1);

  // 纯工票时 orderRef 全部 null（orderCount=0）
  check('纯工票 orderRef 恒 null', draft.validateSentencePlan({
    tickets: [{ workerName: '张三', processName: '裁剪', quantity: 1, orderRef: 0 }]
  }).tickets[0].orderRef === null);

  // normalizeOrderRef 单元
  check('normalizeOrderRef 负数 → null', draft.normalizeOrderRef(-1, 3) === null);
  check('normalizeOrderRef 小数 → null', draft.normalizeOrderRef(1.5, 3) === null);
  check('normalizeOrderRef 边界 orderCount-1 保留', draft.normalizeOrderRef(2, 3) === 2);
  check('normalizeOrderRef orderCount=0 → null', draft.normalizeOrderRef(0, 0) === null);
}

// ============ T2 建单页草稿生成 ============
group('T2 buildOrderEditDraft');
{
  const companies = [{ _id: 'c1', name: '某某制衣' }, { _id: 'c2', name: '另一家' }];
  const templates = [
    { _id: 't1', templateName: '基础工序', processes: ['裁剪', '平车'] },
    { _id: 't2', templateName: '全套工序', processes: ['裁剪', '打边', '平车', '整烫'] }
  ];
  const built = ocrAi.buildOrderEditDraft(spokenPlan.order, companies, templates, ['打边']);
  const f = built.draft.form;

  check('公司模糊匹配（某某 → 某某制衣）', f.companyId === 'c1' && built.draft.companyName === '某某制衣');
  check('companyIndex 指向匹配公司', built.draft.companyIndex === 0);
  check('模板按工票工序重合度推荐（含打边的 t2）', f.templateId === 't2' && built.suggestedTemplateId === 't2');
  check('款号留空（老板自己补）', f.styleNumber === '' && built.needs.styleNumber === true);
  check('两个颜色 → 两行 items', f.items.length === 2);

  const green = f.items[0];
  check('绿色：单尺码+总数 120 → 归入小码', green.quantity === '120' && green.sizeConfig.sizeQty['小码'] === 120 && green.sizeSum === 120);
  check('绿色尺码模式 alpha', green.sizeConfig.mode === 'alpha');

  const red = f.items[1];
  check('红色：3 尺码全待填 → quantity 留空（建单页补）', red.quantity === '' && red.sizeConfig.sizeQty['大码'] === '' && built.needs.pendingQty === true);
  check('items 带 rid（wxml wx:key）', typeof green.rid === 'string' && green.rid.length > 0);
  check('总数量 = 已知数量合计', built.draft.totalQuantity === '120');

  check('公司不在名单时 needs.company=true', ocrAi.buildOrderEditDraft(
    { companyName: '不存在的厂', colors: [{ color: '黑', sizes: [{ size: 'M', qty: 5 }] }] }, companies, templates, []
  ).needs.company === true);
  check('只有总数没有尺码 → 无 sizeConfig 但 quantity=总数', (() => {
    const b = ocrAi.buildOrderEditDraft(
      { companyName: '某某', colors: [{ color: '黑', sizes: [], totalQty: 60 }] }, companies, templates, []);
    return b.draft.form.items[0].quantity === '60' && b.draft.form.items[0].sizeConfig === null;
  })());
  check('数字尺码 → sizeMode number', ocrAi.buildOrderEditDraft(
    { companyName: '某某', colors: [{ color: '黑', sizes: [{ size: '110', qty: 10 }, { size: '120', qty: 20 }] }] }, companies, templates, []
  ).draft.form.items[0].sizeConfig.mode === 'number');
}

// ============ T3 工票分码明细 ============
group('T3 buildTicketSizeDetails');
{
  const colors = [
    { color: '绿色', sizes: [{ size: '小码', qty: 120 }] },
    { color: '红色', sizes: [{ size: '小码', qty: 0 }, { size: '大码', qty: 0 }, { size: '中码', qty: 0 }] }
  ];
  const d1 = ocrAi.buildTicketSizeDetails({ color: '绿色', quantity: 120 }, colors);
  check('票数=颜色合计 → 生成 {小码:120}', d1 && d1['小码'] === 120);
  check('数量不等 → null', ocrAi.buildTicketSizeDetails({ color: '绿色', quantity: 100 }, colors) === null);
  check('该颜色数量未填 → null', ocrAi.buildTicketSizeDetails({ color: '红色', quantity: 50 }, colors) === null);
  check('颜色不存在 → null', ocrAi.buildTicketSizeDetails({ color: '蓝', quantity: 10 }, colors) === null);
  check('无颜色 → null', ocrAi.buildTicketSizeDetails({ quantity: 10 }, colors) === null);
}

// ============ T4 镜像一致性（客户端 vs 云端） ============
group('T4 validateSentencePlan 镜像一致性');
{
  check('PARSE_SYSTEM_PROMPT 两端逐字一致', prompt.PARSE_SYSTEM_PROMPT === ocrAi.PARSE_SYSTEM_PROMPT);
  const samples = [
    spokenPlan,
    { tickets: [{ workerName: '张三', processName: '裁剪', quantity: 10 }] },
    { order: { companyName: 'x', colors: [{ color: '黑' }] }, tickets: [] },
    { orders: [{ styleNumber: 'A-1' }, { styleNumber: 'A-2' }], tickets: [{ workerName: '张三', processName: '裁剪', quantity: 3, orderRef: 1 }] },
    { orders: Array.from({ length: 8 }, (_, i) => ({ styleNumber: 'S' + i })), tickets: [] },
    null,
    '垃圾'
  ];
  let same = samples.every(s => JSON.stringify(draft.validateSentencePlan(s)) === JSON.stringify(ocrAi.validateSentencePlan(s)));
  check('七组样本两端输出一致（含多单/截断）', same);
  check('PROMPT_VERSION 已升级为 5（多单语义变更）', draft.PROMPT_VERSION === 5 && ocrAi.PROMPT_VERSION === 5);
}

// ============ T9 云端钥匙串合并（envWithDbKeys） ============
group('T9 envWithDbKeys');
{
  const baseEnv = { LLM_API_KEY_ZHIPU: 'env-zhipu', LLM_API_KEY_ALIYUN: 'env-aliyun' };
  const dbKeys = { providers: { zhipu: 'db-zhipu-new', deepseek: 'db-deepseek' }, custom: { name: 'Kimi', baseUrl: 'https://api.moonshot.cn/v1', apiKey: 'db-kimi-key-123456' } };
  const env = models.envWithDbKeys(baseEnv, dbKeys);
  check('DB Key 覆盖同名环境变量', env.LLM_API_KEY_ZHIPU === 'db-zhipu-new');
  check('DB Key 补齐环境变量没有的', env.LLM_API_KEY_DEEPSEEK === 'db-deepseek');
  check('环境变量未被覆盖时保留', env.LLM_API_KEY_ALIYUN === 'env-aliyun');
  check('自定义供应商注入 LLM_CUSTOM_*', env.LLM_CUSTOM_BASE_URL === 'https://api.moonshot.cn/v1'
    && env.LLM_CUSTOM_KEY === 'db-kimi-key-123456' && env.LLM_CUSTOM_NAME === 'Kimi');
  check('空 dbKeys 原样返回环境', (() => {
    const e2 = models.envWithDbKeys(baseEnv, null);
    return e2.LLM_API_KEY_ZHIPU === 'env-zhipu' && e2.LLM_CUSTOM_BASE_URL === undefined;
  })());
  check('合并后 resolveDynamic 可用 DB Key 解析', (() => {
    const r = models.resolveDynamic('zhipu', 'glm-4.7-flash', models.envWithDbKeys(baseEnv, dbKeys), false);
    return r.ok === true && r.apiKey === 'db-zhipu-new';
  })());
}

// ============ T10 会话记忆（sessionId / 历史拼装 / 本机上下文） ============
group('T10 会话记忆');
{
  check('合法 sessionId', draft.isValidSessionId('s' + 'abc123456789') === true);
  check('无 s 前缀拒绝', draft.isValidSessionId('abc123456789') === false);
  check('大写拒绝', draft.isValidSessionId('SABC12345678') === false);
  check('过短拒绝', draft.isValidSessionId('s123') === false);
  check('超长拒绝', draft.isValidSessionId('s' + 'a'.repeat(40)) === false);

  const rows = [];
  for (let i = 0; i < 25; i++) rows.push({ user: '问' + i, assistant: '答' + i });
  rows.unshift({ junk: 1 });
  const h = prompt.buildChatHistoryMessages(rows);
  check('取最近 20 条并转正序 roles', h.length === 40 && h[0].role === 'user' && h[0].content === '问5' && h[h.length - 1].content === '答24');
  check('缺 assistant 的行只出 user', prompt.buildChatHistoryMessages([{ user: '问' }]).length === 1);
  check('空入参安全', prompt.buildChatHistoryMessages(null).length === 0);

  const msgs = [
    { role: 'ai', text: '你好！我是你的记工数据助手 🙋' },
    { role: 'user', text: '总结一下本月' },
    { role: 'ai', text: '本月工资合计 38,435 元…' },
    { role: 'ai', text: '思考中...' },
    { role: 'user', text: '那李四呢' },
    { role: 'ai', text: '李四 1,234 元' }
  ];
  const lc = ocrAi.buildLocalChatHistory(msgs);
  check('欢迎语/占位/错误气泡跳过，两轮问答共 4 条上下文', lc.length === 4
    && lc[0].role === 'user' && lc[0].content === '总结一下本月'
    && lc[1].role === 'assistant' && lc[1].content.indexOf('38,435') >= 0
    && lc[2].role === 'user' && lc[2].content === '那李四呢'
    && lc[3].role === 'assistant');
  check('空消息安全', ocrAi.buildLocalChatHistory(null).length === 0);
}

console.log('');
console.log('结果: ' + passed + ' 通过, ' + failed + ' 失败');
process.exit(failed ? 1 : 0);
