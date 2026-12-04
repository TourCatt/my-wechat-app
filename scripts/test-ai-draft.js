// aiService / ocr-ai 离线单测：纯 node 直接 require（被测模块顶层均无 wx / SDK 依赖）
// 覆盖：模型注册表白名单、模型选择、JSON 提取、草稿校验清洗、评测比对、行聚类、
//       OCR→slim 压缩（客户端 utils/ocr-ai.js 与云端 aiService/draft.js 镜像实现的交叉一致性）、草稿→colorGroups 映射
// 运行：node scripts/test-ai-draft.js
const draft = require('../cloudfunctions/aiService/draft.js');
const models = require('../cloudfunctions/aiService/models.js');
const prompt = require('../cloudfunctions/aiService/prompt.js');
const ocrAi = require('../utils/ocr-ai.js');

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ok ' + name); }
  else { failed++; console.log('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}
function group(name) { console.log(name); }
const fakeEnv = { LLM_API_KEY_ZHIPU: 'zk-test', LLM_API_KEY_DEEPSEEK: 'sk-test', LLM_API_KEY_ALIYUN: 'sk-aliyun-test' };

// ============ T1 模型注册表 ============
group('T1 模型注册表');
{
  const list = models.listModels(fakeEnv);
  check('全配 key 时列出 7 个模型', list.length === 7, JSON.stringify(list));
  check('默认模型标记在 deepseek-v3（阿里云额度）', list.some(m => m.key === 'deepseek-v3' && m.default === true));
  check('glm-4.6v-flash 是视觉模型', (list.find(m => m.key === 'glm-4.6v-flash') || {}).vision === true);
  check('qwen-vl-plus 是视觉模型', (list.find(m => m.key === 'qwen-vl-plus') || {}).vision === true);

  const onlyZhipu = models.listModels({ LLM_API_KEY_ZHIPU: 'zk' });
  check('只配智谱 key 时过滤掉其他家', onlyZhipu.length === 3 && !onlyZhipu.some(m => m.provider === 'deepseek' || m.provider === 'aliyun'));
  check('一个 key 都没有时列表为空', models.listModels({}).length === 0);

  const r1 = models.resolveModel('glm-4.5-flash', fakeEnv);
  check('白名单内模型解析成功', r1.ok === true && r1.baseUrl.indexOf('bigmodel.cn') > 0 && r1.apiKey === 'zk-test');
  const ra = models.resolveModel('qwen-flash', fakeEnv);
  check('阿里云模型解析成功（兼容模式端点）', ra.ok === true && ra.baseUrl.indexOf('dashscope.aliyuncs.com') > 0 && ra.apiKey === 'sk-aliyun-test');
  const rd = models.resolveModel('deepseek-v3', fakeEnv);
  check('百炼托管的 DeepSeek 走阿里云端点（用百炼额度计费）', rd.ok === true && rd.baseUrl.indexOf('dashscope.aliyuncs.com') > 0);
  const r2 = models.resolveModel('gpt-4o', fakeEnv);
  check('白名单外模型拒绝', r2.ok === false);
  const r3 = models.resolveModel('../etc/passwd', fakeEnv);
  check('路径注入样模型标识拒绝', r3.ok === false);
  const r4 = models.resolveModel('', fakeEnv);
  check('缺省走默认模型（deepseek-v3）', r4.ok === true && r4.key === 'deepseek-v3');
  const r5 = models.resolveModel('deepseek-chat', { LLM_API_KEY_ZHIPU: 'zk' });
  check('key 未配置的模型拒绝并提示环境变量名', r5.ok === false && r5.reason.indexOf('LLM_API_KEY_DEEPSEEK') >= 0);
}

// ============ T1b 动态模型解析（"获取可用模型"自选任意 id） ============
group('T1b resolveDynamic 动态模型');
{
  const dyn = models.resolveDynamic('aliyun', 'qwen3-max', fakeEnv, false);
  check('自定义模型解析成功（走对应服务商端点）', dyn.ok === true && dyn.model === 'qwen3-max' && dyn.baseUrl.indexOf('dashscope') > 0);
  check('vision 提示透传', models.resolveDynamic('zhipu', 'glm-4.6v-flash', fakeEnv, true).vision === true);
  check('未知服务商拒绝', models.resolveDynamic('openai', 'gpt-x', fakeEnv).ok === false);
  check('非法模型 id 拒绝（含空格/斜杠）', models.resolveDynamic('aliyun', 'a b/c!', fakeEnv).ok === false);
  check('该服务商缺 Key 拒绝', models.resolveDynamic('deepseek', 'deepseek-chat', { LLM_API_KEY_ZHIPU: 'zk' }).ok === false);
  check('超长 id 拒绝', models.resolveDynamic('aliyun', 'a'.repeat(90), fakeEnv).ok === false);
}

// ============ T2 模型选择（客户端） ============
group('T2 模型选择 chooseModelKey');
{
  const m = [{ key: 'glm-4.7-flash' }, { key: 'glm-4.6v-flash' }];
  check('本机选择有效则用之', ocrAi.chooseModelKey(m, 'glm-4.7-flash', 'glm-4.6v-flash') === 'glm-4.6v-flash');
  check('本机选择不在列表则回默认', ocrAi.chooseModelKey(m, 'glm-4.7-flash', 'deepseek-chat') === 'glm-4.7-flash');
  check('无选择走默认', ocrAi.chooseModelKey(m, 'glm-4.7-flash', '') === 'glm-4.7-flash');
  check('默认也不可用取第一个', ocrAi.chooseModelKey(m, 'deepseek-chat', '') === 'glm-4.7-flash');
  check('空列表返回空串', ocrAi.chooseModelKey([], '', '') === '');
}

// ============ T3 JSON 提取 ============
group('T3 extractJson');
{
  const obj = { a: 1, colors: [{ name: '黑' }] };
  check('裸 JSON', JSON.stringify(draft.extractJson(JSON.stringify(obj))) === JSON.stringify(obj));
  check('```json 围栏', JSON.stringify(draft.extractJson('```json\n' + JSON.stringify(obj) + '\n```')) === JSON.stringify(obj));
  check('前后有闲话', JSON.stringify(draft.extractJson('好的，结果如下：' + JSON.stringify(obj) + ' 以上。')) === JSON.stringify(obj));
  check('JSON 后尾随垃圾', JSON.stringify(draft.extractJson(JSON.stringify(obj) + ' 注意数量单位是件。')) === JSON.stringify(obj));
  check('完全不是 JSON 返回 null', draft.extractJson('抱歉我无法回答') === null);
  check('空串返回 null', draft.extractJson('') === null);
  const nested = { x: { y: '}' } };
  check('字符串内含花括号不崩', JSON.stringify(draft.extractJson(JSON.stringify(nested))) === JSON.stringify(nested));
}

// ============ T4 尺码名规范化 ============
group('T4 normalizeSizeName');
{
  check('小写 s → S', draft.normalizeSizeName('s') === 'S');
  check('去"码"后缀：L码 → L', draft.normalizeSizeName('L码') === 'L');
  check('XXL → 2XL', draft.normalizeSizeName('XXL') === '2XL');
  check('小写 xxxl → 3XL', draft.normalizeSizeName('xxxl') === '3XL');
  check('4XL 保持', draft.normalizeSizeName('4XL') === '4XL');
  check('5XL 保持', draft.normalizeSizeName('5xl') === '5XL');
  check('XL 保持单 X 写法', draft.normalizeSizeName('XL') === 'XL');
  check('M 特判', draft.normalizeSizeName('m') === 'M');
  check('数字尺码 110 原样', draft.normalizeSizeName('110') === '110');
  check('数字尺码 115码 去后缀', draft.normalizeSizeName('115码') === '115');
  check('空串返回空', draft.normalizeSizeName('') === '');
}

// ============ T5 草稿校验清洗 ============
group('T5 validateAndCleanDraft');
{
  const good = {
    companyName: ' 广州某某制衣  ', styleNumber: 'L2197', totalQuantity: 500, companyUnitPrice: '2.5',
    colors: [
      { name: '黑色', sizes: [{ name: 's', qty: 50 }, { name: 'XXL', qty: '80' }] },
      { name: '白', sizes: [{ name: 'M', qty: 120, note: '多余字段' }] }
    ],
    junk: '应被丢弃'
  };
  const c1 = draft.validateAndCleanDraft(good);
  check('合法草稿通过', c1.ok === true);
  check('公司名去首尾空白', c1.draft.companyName === '广州某某制衣');
  check('单价字符串转数字', c1.draft.companyUnitPrice === 2.5);
  check('尺码规范化 s→S / XXL→2XL', c1.draft.colors[0].sizes[0].name === 'S' && c1.draft.colors[0].sizes[1].name === '2XL');
  check('数量字符串转数字', c1.draft.colors[0].sizes[1].qty === 80);
  check('schema 外字段被剔除', c1.draft.colors[1].sizes[0].note === undefined && c1.draft.junk === undefined);
  check('组数正确', c1.draft.colors.length === 2);

  const c2 = draft.validateAndCleanDraft({
    totalQuantity: 500,
    colors: [{ name: '黑', sizes: [{ name: 'M', qty: 0 }, { name: 'L', qty: -5 }, { name: 'XL', qty: 1.5 }, { name: 'S', qty: 'abc' }] }]
  });
  check('非法数量全剔除', c2.ok === true && c2.draft.colors[0].sizes.length === 0);
  check('超上限数组截断：颜色 ≤ 20', draft.validateAndCleanDraft({
    colors: Array.from({ length: 30 }, (_, i) => ({ name: 'C' + i, sizes: [{ name: 'S', qty: 1 }] }))
  }).draft.colors.length === 20);
  check('同尺码重复只留第一条', draft.validateAndCleanDraft({
    colors: [{ name: '黑', sizes: [{ name: 'M', qty: 10 }, { name: 'M', qty: 20 }] }]
  }).draft.colors[0].sizes[0].qty === 10);
  check('全空草稿判无效', draft.validateAndCleanDraft({ companyName: '', colors: [] }).ok === false);
  check('只有标量也算有效', draft.validateAndCleanDraft({ totalQuantity: 100, colors: [] }).ok === true);
  check('非对象判无效', draft.validateAndCleanDraft('hello').ok === false);
  check('数组判无效', draft.validateAndCleanDraft([1]).ok === false);
  check('null 判无效', draft.validateAndCleanDraft(null).ok === false);
}

// ============ T6 评测比对 ============
group('T6 draftDiff');
{
  const expected = {
    companyName: '广州某某制衣', styleNumber: 'L2197', totalQuantity: 500,
    colors: [{ name: '黑色', sizes: [{ name: 'S', qty: 50 }, { name: 'M', qty: 100 }] }, { name: '白', sizes: [{ name: 'M', qty: 120 }] }]
  };
  const perfect = draft.draftDiff(expected, JSON.parse(JSON.stringify(expected)));
  check('完全一致 exact=true', perfect.exact === true);
  check('尺码命中 3/3', perfect.sizes.hit === 3 && perfect.sizes.total === 3);
  check('颜色命中 2/2', perfect.colors.hit === 2 && perfect.colors.total === 2);

  const d1 = draft.draftDiff(expected, {
    companyName: '某某制衣', totalQuantity: 480,
    colors: [{ name: '黑色', sizes: [{ name: 'S', qty: 50 }, { name: 'M', qty: 90 }, { name: 'XL', qty: 10 }] }]
  });
  check('公司名不一致被捕获', d1.scalars.miss.indexOf('companyName') >= 0);
  check('总数不一致被捕获', d1.scalars.miss.indexOf('totalQuantity') >= 0);
  check('整组颜色缺失被捕获', d1.colors.miss.indexOf('白') >= 0);
  check('多出颜色被捕获', d1.colors.extra.length === 0 && d1.colors.miss.length === 1);
  check('数量错被捕获', d1.sizes.wrongQty.length === 1 && d1.sizes.wrongQty[0].indexOf('黑色/M') === 0);
  check('多出尺码被捕获', d1.sizes.extra.indexOf('黑色/XL') >= 0);
  check('非整张全对 exact=false', d1.exact === false);

  const d2 = draft.draftDiff({ totalQuantity: 0, colors: [] }, { totalQuantity: 999, colors: [{ name: '黑', sizes: [{ name: 'S', qty: 1 }] }] });
  check('期望缺省字段不计分', d2.scalars.total === 0 && d2.sizes.total === 0);

  const d3 = draft.draftDiff(
    { colors: [{ name: '', sizes: [{ name: 'S', qty: 50 }] }] },
    { colors: [{ name: '', sizes: [{ name: 'S', qty: 50 }] }] }
  );
  check('未分色组按"未分色"键匹配', d3.exact === true);
}

// ============ T7 行聚类（prompt 输入） ============
group('T7 itemsToLines');
{
  // 百分比坐标：两行文字，行内乱序
  const items = [
    { t: '黑色', box: [2, 20, 10, 24] },
    { t: '50', box: [30, 20, 34, 24] },
    { t: '尺码', box: [2, 10, 8, 14] },
    { t: '100', box: [20, 20, 26, 24] },
    { t: 'S', box: [14, 10, 18, 14] },
    { t: 'M', box: [22, 10, 26, 14] }
  ];
  const lines = prompt.itemsToLines(items);
  check('聚类成 2 行', lines.length === 2, JSON.stringify(lines));
  check('行内按从左到右排序', lines[1].indexOf('100') < lines[1].indexOf('50') && lines[0].indexOf('S') < lines[0].indexOf('M'), JSON.stringify(lines));
  const noGeo = prompt.itemsToLines([{ t: '甲' }, { t: '乙' }]);
  check('无坐标按原顺序输出', noGeo.length === 2 && noGeo[0] === '甲' && noGeo[1] === '乙');
  check('空输入返回空数组', prompt.itemsToLines([]).length === 0);
  check('SYSTEM_PROMPT 强调只输出 JSON 且禁止编造', prompt.SYSTEM_PROMPT.indexOf('JSON') >= 0 && prompt.SYSTEM_PROMPT.indexOf('严禁编造') >= 0);
}

// ============ T8 OCR→slim 压缩（跨端镜像一致性） ============
group('T8 payloadToSlim / slimOcrPayload 交叉一致');
{
  // 形态1：微信 printedText（items + position 多边形 + img_size 像素坐标）
  const wechat = {
    errcode: 0,
    img_size: { w: 1000, h: 500 },
    items: [
      { text: '尺码', itemstring: '', position: [{ x: 100, y: 100 }, { x: 200, y: 100 }, { x: 200, y: 140 }, { x: 100, y: 140 }] },
      { text: 'S', itemstring: '', position: [{ x: 300, y: 100 }, { x: 340, y: 100 }, { x: 340, y: 140 }, { x: 300, y: 140 }] },
      { text: '100件', itemstring: '', position: [{ x: 400, y: 100 }, { x: 500, y: 100 }, { x: 500, y: 140 }, { x: 400, y: 140 }] }
    ]
  };
  const a1 = draft.payloadToSlim(wechat, null);
  const b1 = ocrAi.slimOcrPayload(wechat, null);
  check('微信形态两端输出一致', JSON.stringify(a1) === JSON.stringify(b1));
  check('像素坐标转百分比', a1.items[0].box[0] === 10 && a1.items[0].box[1] === 20, JSON.stringify(a1.items[0]));
  check('文字截断单位不去（AI 端处理）', a1.items[2].t === '100件');

  // 形态2：x/y/width/height + 无 img_size（用调用方 dimsPrefer）
  const generic = { result: { words_result: [{ words: '总数', x: 0, y: 0, width: 100, height: 50 }, { words: '300', x: 200, y: 0, width: 100, height: 50 }] } };
  const a2 = draft.payloadToSlim(generic, { w: 1000, h: 500 });
  const b2 = ocrAi.slimOcrPayload(generic, { w: 1000, h: 500 });
  check('words+x/y/wh 形态两端一致', JSON.stringify(a2) === JSON.stringify(b2) && a2.items.length === 2);
  check('dimsPrefer 兜底生效', a2.items[1].box[0] === 20);

  // 形态3：完全没有几何信息 → 省略 box
  const bare = { items: [{ text: '只' }, { text: '有字' }] };
  const a3 = draft.payloadToSlim(bare, null);
  check('无坐标省略 box', a3.items.length === 2 && a3.items[0].box === undefined);

  // 形态4：空/异常输入
  check('null 输入返回空 items', draft.payloadToSlim(null, null).items.length === 0);
  check('空对象返回空 items', ocrAi.slimOcrPayload({}, null).items.length === 0);
}

// ============ T9 草稿 → colorGroups 映射 ============
group('T9 aiDraftToColorGroups');
{
  const g = ocrAi.aiDraftToColorGroups({
    colors: [
      { name: '黑色', sizes: [{ name: 'S', qty: 50 }, { name: 'M', qty: 100 }] },
      { name: '白', sizes: [] },
      { name: '藏青', sizes: [{ name: '2XL', qty: 30 }] }
    ]
  });
  check('空尺码组被丢弃', g.length === 2, JSON.stringify(g));
  check('key 按序重排 c0/c1', g[0].key === 'c0' && g[1].key === 'c1');
  check('组名透传', g[0].name === '黑色' && g[1].name === '藏青');
  check('total 为组内合计', g[0].total === 150 && g[1].total === 30);
  check('pending/loose 置空（无规则引擎遗留）', g[0].pendingSizes.length === 0 && g[0].looseNumbers.length === 0);
  check('entries 形态 {name,qty}', g[0].entries[0].name === 'S' && g[0].entries[0].qty === 50);
  check('全空返回 null', ocrAi.aiDraftToColorGroups({ colors: [{ name: '黑', sizes: [] }] }) === null);
  check('缺 colors 返回 null', ocrAi.aiDraftToColorGroups({}) === null);
  check('null 草稿返回 null', ocrAi.aiDraftToColorGroups(null) === null);
}

// ============ T10 直连模式镜像一致性（客户端 ocr-ai vs 云端 draft/prompt） ============
group('T10 直连镜像一致性');
{
  check('PROMPT_VERSION 两端相等', draft.PROMPT_VERSION === ocrAi.PROMPT_VERSION);
  check('SYSTEM_PROMPT 两端逐字一致', prompt.SYSTEM_PROMPT === ocrAi.SYSTEM_PROMPT);

  const items = [
    { t: '黑色', box: [2, 20, 10, 24] },
    { t: '50', box: [30, 20, 34, 24] },
    { t: '尺码', box: [2, 10, 8, 14] },
    { t: '100', box: [20, 20, 26, 24] }
  ];
  check('itemsToLines 两端输出一致', JSON.stringify(prompt.itemsToLines(items)) === JSON.stringify(ocrAi.itemsToLines(items)));
  check('buildUserPrompt 两端输出一致', prompt.buildUserPrompt(['A', 'B']) === ocrAi.buildUserPrompt(['A', 'B']));
  check('buildVisionUserPrompt 两端输出一致', prompt.buildVisionUserPrompt() === ocrAi.buildVisionUserPrompt());

  const jsonSamples = [
    '{"a":1,"colors":[{"name":"黑"}]}',
    '```json\n{"a":1}\n```',
    '结果：{"a":1} 以上。',
    '没有 JSON',
    ''
  ];
  let jsonSame = true;
  jsonSamples.forEach(s => {
    if (JSON.stringify(draft.extractJson(s)) !== JSON.stringify(ocrAi.extractJson(s))) jsonSame = false;
  });
  check('extractJson 五组样本两端一致', jsonSame);

  const draftSamples = [
    { companyName: '某厂', totalQuantity: 500, colors: [{ name: '黑', sizes: [{ name: 'xxl', qty: '80' }] }] },
    { colors: [{ name: '黑', sizes: [{ name: 'M', qty: 0 }, { name: 'M', qty: 9 }] }] },
    '垃圾输入', null, { totalQuantity: -3 }
  ];
  let draftSame = true;
  draftSamples.forEach(s => {
    if (JSON.stringify(draft.validateAndCleanDraft(s)) !== JSON.stringify(ocrAi.validateAndCleanDraft(s))) draftSame = false;
  });
  check('validateAndCleanDraft 五组样本两端一致', draftSame);
}

// ============ T11 直连配置（多服务商 Key） ============
group('T11 直连配置');
{
  const ok1 = ocrAi.validateDirectCfg({ keys: { zhipu: 'abcd1234.efgh5678', aliyun: 'sk-aliyun-1234567890' }, modelKey: 'deepseek-v3' });
  check('多 Key 配置合法并清洗', !!ok1
    && ok1.keys.zhipu === 'abcd1234.efgh5678'
    && ok1.keys.aliyun === 'sk-aliyun-1234567890'
    && ok1.modelKey === 'deepseek-v3');
  check('非法 Key 被剔除', ocrAi.validateDirectCfg({ keys: { zhipu: 'short', aliyun: 'sk-aliyun-1234567890' }, modelKey: 'qwen-flash' }).keys.zhipu === undefined);
  check('未知服务商 Key 被剔除', !ocrAi.validateDirectCfg({ keys: { openai: 'sk-1234567890abcdef' }, modelKey: '' }).keys.openai);
  check('未知模型归空', ocrAi.validateDirectCfg({ keys: { zhipu: 'abcd1234.efgh5678' }, modelKey: 'gpt-4o' }).modelKey === '');
  const legacy = ocrAi.validateDirectCfg({ apiKey: 'abcd1234.efgh5678', modelKey: 'glm-4.7-flash' });
  check('旧版单 Key 结构自动迁移到对应服务商', !!legacy && legacy.keys.zhipu === 'abcd1234.efgh5678');
  check('旧版未知模型的 Key 无法归档', ocrAi.validateDirectCfg({ apiKey: 'abcd1234.efgh5678', modelKey: 'gpt-4o' }).keys.zhipu === undefined);

  const serverKeys = Object.keys(models.MODELS).sort();
  const directKeys = ocrAi.DIRECT_MODELS.map(m => m.key).sort();
  check('直连模型与云端注册表一一对应', JSON.stringify(serverKeys) === JSON.stringify(directKeys), JSON.stringify(directKeys));
  const visionSame = serverKeys.every(k => {
    const d = ocrAi.DIRECT_MODELS.find(m => m.key === k);
    return !!d && !!d.vision === !!models.MODELS[k].vision;
  });
  check('视觉标记两端一致', visionSame);
  check('直连端点均为 https', Object.keys(ocrAi.DIRECT_ENDPOINTS).every(p => /^https:\/\//.test(ocrAi.DIRECT_ENDPOINTS[p].baseUrl)));

  check('providerOf 映射', ocrAi.providerOf('deepseek-v3') === 'aliyun' && ocrAi.providerOf('glm-4.7-flash') === 'zhipu' && ocrAi.providerOf('gpt-4o') === '');
  check('maskKey 掩码', ocrAi.maskKey('sk-1234567890abcdef') === 'sk-1****cdef' && ocrAi.maskKey('short') === '****');
  const rc = ocrAi.validateDirectCfg({ keys: { aliyun: 'sk-aliyun-1234567890' }, modelKey: 'deepseek-v3.1', modelProvider: 'aliyun' });
  check('自定义模型 id（带 provider）合法', !!rc && rc.modelKey === 'deepseek-v3.1' && rc.modelProvider === 'aliyun');
  check('自定义模型缺 provider 被拒', ocrAi.validateDirectCfg({ keys: { aliyun: 'sk-aliyun-1234567890' }, modelKey: 'deepseek-v3.1' }).modelKey === '');
  check('模型 id 含空格被拒', ocrAi.validateDirectCfg({ keys: { aliyun: 'sk-aliyun-1234567890' }, modelKey: 'a b', modelProvider: 'aliyun' }).modelKey === '');
}

// ============ T12 按服务商分组（两级模型选择） ============
group('T12 groupModelsByProvider');
{
  const g = ocrAi.groupModelsByProvider([
    { key: 'glm-4.7-flash', label: 'GLM' },
    { key: 'deepseek-v3', label: 'DS-V3' },
    { key: 'qwen-flash', label: 'Qwen' },
    { key: 'qwen-vl-plus', label: 'Qwen-VL' }
  ]);
  check('分 2 组（智谱 / 阿里云）', g.length === 2, JSON.stringify(g.map(x => x.label)));
  check('组名映射为服务商显示名', g[0].label === '智谱 GLM' && g[1].label === '阿里云百炼');
  check('组内模型数正确', g[0].models.length === 1 && g[1].models.length === 3);
  check('组内保留原始条目', g[1].models[0].label === 'DS-V3');
  check('未知模型归入 other 组', ocrAi.groupModelsByProvider([{ key: 'unknown-x' }])[0].provider === 'other');
  check('空输入返回空数组', ocrAi.groupModelsByProvider([]).length === 0);
  check('全量直连模型分组数 ≤ 6（ActionSheet 上限）', ocrAi.groupModelsByProvider(ocrAi.DIRECT_MODELS).length <= 6);
}

// ============ T13 订单倒推标准答案（自动评测出题） ============
group('T13 orderToExpected');
{
  const order = {
    styleNumber: 'L2197', totalQuantity: 500, companyUnitPrice: 2.5,
    items: [
      { garment: '上衣', color: '黑色', quantity: 150, sizeConfig: { mode: 'alpha', sizes: ['S', 'M'], sizeQty: { S: 50, M: 100 } } },
      { garment: '裤子', color: '黑色', quantity: 60, sizeConfig: { mode: 'alpha', sizes: ['M'], sizeQty: { M: 60 } } },
      { garment: '上衣', color: '白', quantity: 120, sizeConfig: { mode: 'alpha', sizes: ['M'], sizeQty: { M: 120, XL: -5, '': 3 } } },
      { garment: '上衣', color: '红', quantity: 10 }
    ]
  };
  const e1 = draft.orderToExpected(order, '某制衣厂');
  check('公司名透传', e1.companyName === '某制衣厂');
  check('标量字段倒推', e1.styleNumber === 'L2197' && e1.totalQuantity === 500 && e1.companyUnitPrice === 2.5);
  check('同色多 garment 合并为一组', e1.colors.length === 2, JSON.stringify(e1.colors));
  check('黑色组合并后含 S/M 两尺码', e1.colors[0].name === '黑色' && e1.colors[0].sizes.length === 2
    && e1.colors[0].sizes.some(s => s.name === 'S' && s.qty === 50) && e1.colors[0].sizes.some(s => s.name === 'M' && s.qty === 160));
  check('非法 sizeQty 剔除', e1.colors[1].sizes.length === 1 && e1.colors[1].sizes[0].qty === 120);
  check('无 sizeConfig 的 item 跳过', !e1.colors.some(c => c.name === '红'));

  const e2 = draft.orderToExpected(null, '');
  check('空订单返回空 colors 且不崩', e2.colors.length === 0 && e2.styleNumber === '');
  const d = draft.draftDiff(e1, { companyName: '某制衣厂', styleNumber: 'L2197', totalQuantity: 500, companyUnitPrice: 2.5,
    colors: [{ name: '黑色', sizes: [{ name: 'S', qty: 50 }, { name: 'M', qty: 160 }] }, { name: '白', sizes: [{ name: 'M', qty: 120 }] }] });
  check('倒推答案可直接作为 expected 比对', d.exact === true);
}

console.log('');
console.log('结果: ' + passed + ' 通过, ' + failed + ' 失败');
process.exit(failed ? 1 : 0);
