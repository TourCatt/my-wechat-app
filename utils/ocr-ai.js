// OCR 结果 AI 解析辅助（纯模块：顶层不触碰 wx，可被 scripts/test-ai-draft.js 离线单测直接 require）
// 两种模式：
//   ① 云函数模式（推荐）：aiService 云函数代理调用，Key 在云函数环境变量，本模块只拉开关/模型列表
//   ② 本机 Key 直连：Key 存本机 storage，wx.request 直连大模型服务商，无需部署云函数
//      （正式版需在公众平台后台把接口域名加入 request 合法域名；开发者工具可直接测试）
// 镜像说明：slim 压缩与 prompt/草稿校验逻辑与 cloudfunctions/aiService/{draft.js,prompt.js} 是跨端
// 镜像实现（小程序打包不含 cloudfunctions/），行为一致性由 test-ai-draft.js 交叉断言锁定，改动必须两端同步。

// 款号归一化（纯函数、零依赖）。与订单录入页用同一套规则，
// 保证"用户口述的款号"和"库里的款号"在喂给模型前已经是同一种写法。
const { normalizeStyleNumber } = require('./normalizeStyle.js');

// ===== OCR 原始返回 → slim 块（与 aiService/draft.js 镜像）=====
var SLIM_MAX_ITEMS = 400;
var SLIM_MAX_TEXT = 120;

// 深度搜索 OCR 返回里的"文字条目"（兼容 items[{text,position}] / TextDetections[{words,location}] 等）
function findOcrEntries(value, out, depth) {
  out = out || [];
  depth = depth || 0;
  if (!value || typeof value !== 'object' || depth > 6 || out.length >= SLIM_MAX_ITEMS) return out;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length && out.length < SLIM_MAX_ITEMS; i++) findOcrEntries(value[i], out, depth + 1);
    return out;
  }
  const text = typeof value.text === 'string' && value.text.trim() ? value.text
    : typeof value.words === 'string' && value.words.trim() ? value.words
    : typeof value.content === 'string' && value.content.trim() ? value.content : '';
  if (text) {
    out.push({ text: text.trim(), raw: value });
    return out; // 条目内部不再下钻，避免同一文字被重复收集
  }
  Object.keys(value).forEach(k => {
    const v = value[k];
    if (v && typeof v === 'object') findOcrEntries(v, out, depth + 1);
  });
  return out;
}

// 从条目上取几何框 [left, top, right, bottom]（原始坐标单位），拿不到返回 null
function rawBoxOf(entry) {
  const v = entry && entry.raw;
  if (!v || typeof v !== 'object') return null;
  const pts = v.position || v.polygon || v.points;
  if (Array.isArray(pts) && pts.length) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, got = false;
    pts.forEach(p => {
      let x = null, y = null;
      if (p && typeof p === 'object') { x = Number(p.x); y = Number(p.y); }
      else if (Array.isArray(p) && p.length >= 2) { x = Number(p[0]); y = Number(p[1]); }
      if (Number.isFinite(x) && Number.isFinite(y)) {
        got = true;
        minX = Math.min(minX, x); minY = Math.min(minY, y);
        maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
      }
    });
    if (got) return [minX, minY, maxX, maxY];
  }
  const loc = v.location;
  if (loc && typeof loc === 'object') {
    const tl = loc.top_left || loc.left_top, br = loc.lower_right || loc.right_bottom;
    if (tl && br && Number.isFinite(Number(tl.x)) && Number.isFinite(Number(br.x))) {
      return [Number(tl.x), Number(tl.y), Number(br.x), Number(br.y)];
    }
  }
  const x = Number(v.x !== undefined ? v.x : v.left), y = Number(v.y !== undefined ? v.y : v.top);
  const w = Number(v.width), h = Number(v.height);
  if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    return [x, y, x + w, y + h];
  }
  return null;
}

// → slim 块：坐标转 0-100 百分比（dims 为坐标基准）；无坐标或缺基准尺寸时省略 box
function toSlimItems(entries, dims) {
  const w = Number(dims && dims.w) > 0 ? Number(dims.w) : 0;
  const h = Number(dims && dims.h) > 0 ? Number(dims.h) : 0;
  return (entries || []).slice(0, SLIM_MAX_ITEMS).map(en => {
    const item = { t: String(en.text || '').slice(0, SLIM_MAX_TEXT) };
    const b = rawBoxOf(en);
    if (b && w > 0 && h > 0) {
      const pc = (v, m) => Math.max(0, Math.min(100, v / m * 100));
      item.box = [pc(b[0], w), pc(b[1], h), pc(b[2], w), pc(b[3], h)].map(n => Math.round(n * 10) / 10);
    }
    return item;
  });
}

function dimsOfPayload(data) {
  const is = data && data.img_size;
  const w = Number(is && (is.w || is.W)) || 0;
  const h = Number(is && (is.h || is.H)) || 0;
  return w > 0 && h > 0 ? { w, h } : null;
}

// 任意 OCR 厂商返回 → { items: [{t, box?}] }（调 aiService / 直连前统一压缩）
function slimOcrPayload(data, dimsPrefer) {
  return { items: toSlimItems(findOcrEntries(data, [], 0), dimsOfPayload(data) || dimsPrefer || null) };
}

// ===== Prompt 与草稿校验（与 aiService/{prompt.js,draft.js} 镜像，直连模式在本机执行）=====
// 改动提示词时须与 aiService/draft.js 的 PROMPT_VERSION 同步递增（测试锁定两端相等）
const PROMPT_VERSION = 5;

const SYSTEM_PROMPT = [
  '你是制衣/服装车间生产单据的结构化助手。输入是单据 OCR 识别出的文字（可能带识别噪声），单据上常见：公司名、款号、总件数、单价，以及按颜色分组的尺码数量表（表头为尺码，行首为颜色或"订单/总数"等）。',
  '请只输出一个 JSON 对象，不要输出任何解释文字或代码块标记，格式：',
  '{"companyName":"公司名","styleNumber":"款号","totalQuantity":0,"companyUnitPrice":0,"colors":[{"name":"颜色","sizes":[{"name":"尺码","qty":0}]}]}',
  '提取规则：',
  '1. 只使用原文出现过的文字与数字，严禁编造；看不清或原文没有的字段：字符串留空、数字填 0。',
  '2. 尺码名规范化为 S/M/L/XL/2XL/3XL/4XL/5XL（原文 XXL 记作 2XL，XXXL 记作 3XL）；数字尺码（110、115 等）保留数字原文。',
  '3. 数量为正整数（去掉"件/双"等单位与千分位逗号）；同一尺码出现多次时取尺码表内最可信的一处。',
  '4. "总数/合计/小计"行的数字不要当作某个尺码的数量。',
  '5. 颜色名用原文（如 黑色、白、藏青）；单据未分颜色时 colors 为 [{"name":"","sizes":[...]}]。',
  '6. 没有尺码明细只有总数时，colors 为空数组。'
].join('\n');

// 把 slim 块聚类成阅读顺序的文本行（按垂直中心聚类 + 行内按水平位置排序）
function itemsToLines(items) {
  const list = (Array.isArray(items) ? items : [])
    .map(it => ({ t: String(it && it.t || '').trim(), box: it && it.box }))
    .filter(it => it.t);
  if (!list.length) return [];
  const geo = list.filter(it => Array.isArray(it.box) && it.box.length === 4);
  if (geo.length < 2 || geo.length < list.length * 0.6) {
    return list.map(it => it.t);
  }
  const rows = list.map(it => {
    const b = Array.isArray(it.box) && it.box.length === 4 ? it.box : null;
    return b ? {
      t: it.t,
      cx: (b[0] + b[2]) / 2,
      cy: (b[1] + b[3]) / 2,
      h: Math.abs(b[3] - b[1])
    } : null;
  }).filter(Boolean);
  const hs = rows.map(r => r.h).filter(h => h > 0).sort((a, b) => a - b);
  const medH = hs.length ? hs[Math.floor(hs.length / 2)] : 2;
  const tol = Math.max(1.0, medH * 0.85);
  rows.sort((a, b) => a.cy - b.cy || a.cx - b.cx);
  const lines = [];
  let cur = null;
  rows.forEach(r => {
    if (!cur || r.cy - cur.base > tol) {
      cur = { base: r.cy, items: [r] };
      lines.push(cur);
    } else {
      cur.items.push(r);
      if (r.cy < cur.base) cur.base = r.cy;
    }
  });
  return lines.map(l => l.items.sort((a, b) => a.cx - b.cx).map(x => x.t).join('  '));
}

function buildUserPrompt(lines) {
  const body = (lines || []).map((l, i) => (i + 1) + '. ' + l).join('\n');
  return '单据 OCR 内容（按阅读顺序编号，同一行内从左到右）：\n' + (body || '（无文字）');
}

function buildVisionUserPrompt() {
  return '这是一张车间生产单据照片。请按系统规则提取结构化信息，只输出 JSON。';
}

// 从 LLM 返回文本里抠出第一个可解析的 JSON 对象（兼容 ```json 围栏、前后闲话）
function extractJson(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  if (start < 0) return null;
  const end = s.lastIndexOf('}');
  if (end <= start) return null;
  for (let cut = end; cut > start; cut--) {
    if (s.charAt(cut) !== '}') continue;
    try { return JSON.parse(s.slice(start, cut + 1)); } catch (e) { /* 试更短前缀 */ }
  }
  return null;
}

// 尺码名规范化：字母尺码对齐页面 normalizeSizeToken（S/M/L/XL/2XL…5XL），数字尺码原样保留
function normalizeSizeName(raw) {
  const t = String(raw || '').trim().toUpperCase().replace(/(码|号)$/, '');
  if (/^\d{1,4}$/.test(t)) return t;
  if (t === 'M') return 'M';
  const m = t.match(/^([2-5])?(X{0,5})([SL])$/);
  if (m) {
    const xs = m[1] ? Number(m[1]) : m[2].length;
    if (xs >= 0 && xs <= 5) {
      if (xs === 0) return m[3];
      if (xs === 1) return 'X' + m[3];
      return xs + 'X' + m[3];
    }
  }
  return t ? t.slice(0, 12) : '';
}

const MAX_COLORS = 20;
const MAX_SIZES = 60;

// 校验并清洗 LLM 草稿：只保留 schema 内字段，非法项剔除（绝不透传模型自由文本）
function validateAndCleanDraft(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: '不是对象' };
  const str = v => (typeof v === 'string' ? v.trim().slice(0, 50) : '');
  const num = v => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 && n <= 1e8 ? Math.round(n * 100) / 100 : 0;
  };
  const draft = {
    companyName: str(raw.companyName),
    styleNumber: str(raw.styleNumber),
    totalQuantity: num(raw.totalQuantity),
    companyUnitPrice: num(raw.companyUnitPrice),
    colors: []
  };
  const seenColors = {};
  (Array.isArray(raw.colors) ? raw.colors : []).slice(0, MAX_COLORS).forEach(c => {
    if (!c || typeof c !== 'object') return;
    const name = str(c.name).slice(0, 20);
    if (seenColors[name]) return;
    seenColors[name] = true;
    const sizes = [];
    const seenSizes = {};
    (Array.isArray(c.sizes) ? c.sizes : []).slice(0, MAX_SIZES).forEach(s => {
      if (!s || typeof s !== 'object') return;
      const n = normalizeSizeName(s.name);
      const qty = Number(s.qty);
      if (!n) return;
      if (!Number.isInteger(qty) || qty <= 0 || qty > 1e6) return;
      if (seenSizes[n]) return;
      seenSizes[n] = true;
      sizes.push({ name: n, qty });
    });
    draft.colors.push({ name, sizes });
  });
  const hasSizes = draft.colors.some(c => c.sizes.length > 0);
  const hasScalar = !!(draft.companyName || draft.styleNumber || draft.totalQuantity > 0 || draft.companyUnitPrice > 0);
  if (!hasSizes && !hasScalar) return { ok: false, reason: '未提取到有效数据' };
  return { ok: true, draft };
}

// ===== 本机 Key 直连模式 =====
// 与 aiService/models.js 同名同义；直连时由本机发起 HTTPS，故 baseUrl 存客户端。
// origin 为域名白名单报备用（错误提示里指引去公众平台后台加哪个域名）。
// aliyun 的 noThink：qwen3 系等思考型模型默认先长篇推理，单据解析要快，统一关闭
// 思考模式（对不支持思考的模型该参数会被服务端忽略）
const DIRECT_ENDPOINTS = {
  zhipu:    { origin: 'https://open.bigmodel.cn',       baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
  deepseek: { origin: 'https://api.deepseek.com',       baseUrl: 'https://api.deepseek.com' },
  aliyun:   { origin: 'https://dashscope.aliyuncs.com', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', noThink: { enable_thinking: false } }
};

const DIRECT_MODELS = [
  { key: 'glm-4.7-flash',  provider: 'zhipu',    vision: false, label: 'GLM-4.7-Flash（免费·文本）' },
  { key: 'glm-4.5-flash',  provider: 'zhipu',    vision: false, label: 'GLM-4.5-Flash（免费·文本）' },
  { key: 'glm-4.6v-flash', provider: 'zhipu',    vision: true,  label: 'GLM-4.6V-Flash（免费·看图）' },
  { key: 'deepseek-chat',  provider: 'deepseek', vision: false, label: 'DeepSeek-Chat（官方平台·文本）' },
  { key: 'deepseek-v3',    provider: 'aliyun',   vision: false, label: 'DeepSeek-V3（阿里云·文本）' },
  { key: 'qwen-flash',     provider: 'aliyun',   vision: false, label: 'Qwen-Flash（阿里云·文本）' },
  { key: 'qwen-vl-plus',   provider: 'aliyun',   vision: true,  label: 'Qwen-VL-Plus（阿里云·看图）' }
];

// 服务商显示名（设置页两级选择的第一级）
const PROVIDER_LABELS = {
  zhipu: '智谱 GLM',
  deepseek: 'DeepSeek（官方平台）',
  aliyun: '阿里云百炼'
};

// 按服务商分组（纯函数，供设置页"先选服务商再选模型"的两级菜单用）。
// 云函数模式传来的模型条目没有 provider 字段，用本机注册表按 key 补齐；未知 key 归入 other 组
function groupModelsByProvider(models) {
  const groups = [];
  (models || []).forEach(m => {
    if (!m || !m.key) return;
    const hit = DIRECT_MODELS.find(x => x.key === m.key);
    const provider = (hit && hit.provider) || 'other';
    let g = groups.find(x => x.provider === provider);
    if (!g) {
      g = { provider: provider, label: PROVIDER_LABELS[provider] || provider, models: [] };
      groups.push(g);
    }
    g.models.push(m);
  });
  return groups.filter(g => g.models.length > 0);
}

// 直连请求出站超时：思考型模型即使关了思考也可能偏慢，50s 兜底（页面另有确认页闸门，慢不出错只耽误）
const DIRECT_TIMEOUT_MS = 50000;

const DIRECT_CFG_KEY = 'ai_direct_cfg';
const STORAGE_KEY = 'ai_model_key'; // 云函数模式的模型选择（对象 {key, provider, vision}，兼容旧版纯字符串）
const MODE_KEY = 'ai_mode';         // 全页唯一"当前"：direct=本机直连 / server=云函数
const KEY_RE = /^[!-~]{16,200}$/; // 可打印 ASCII（无空格），兼容各家 Key 的特殊字符
// 自定义模型 id 安全格式（与 aiService/models.js 的 SAFE_MODEL_RE 同义）
const SAFE_MODEL_RE = /^[A-Za-z0-9._:\-]{1,80}$/;
// 自定义供应商 id 形如 cu<时间戳36进制>（AI 助手页手工录入的服务商）
const CUSTOM_PROVIDER_ID_RE = /^cu[a-z0-9]{4,12}$/;

// 直连配置形状校验（纯函数，便于离线单测）。
// 新结构 { keys:{服务商:Key}, modelKey, modelProvider }：多家 Key 共存，切模型不用重贴 Key；
// modelKey 允许注册表内的模型，也允许"获取可用模型"自选的自定义 id（须带 modelProvider）；
// 兼容旧结构 { apiKey, modelKey }：自动把 Key 归档到当时所选模型的服务商名下
function validateDirectCfg(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const keys = {};
  if (raw.keys && typeof raw.keys === 'object') {
    Object.keys(raw.keys).forEach(p => {
      const v = String(raw.keys[p] || '').trim();
      if (KEY_RE.test(v) && DIRECT_ENDPOINTS[p]) keys[p] = v;
    });
  } else {
    const legacy = String(raw.apiKey || '').trim();
    const legacyProvider = providerOf(raw.modelKey);
    if (KEY_RE.test(legacy) && legacyProvider) keys[legacyProvider] = legacy;
  }
  const modelKey = String(raw.modelKey || '').trim();
  let modelKeyOut = '';
  let modelProvider = '';
  if (modelKey && DIRECT_MODELS.some(m => m.key === modelKey)) {
    modelKeyOut = modelKey;
    modelProvider = providerOf(modelKey);
  } else if (modelKey && SAFE_MODEL_RE.test(modelKey)) {
    const p = String(raw.modelProvider || '').trim();
    if (DIRECT_ENDPOINTS[p] || CUSTOM_PROVIDER_ID_RE.test(p)) { modelKeyOut = modelKey; modelProvider = p; }
  }
  return { keys, modelKey: modelKeyOut, modelProvider: modelProvider };
}

function getDirectLlmCfg() {
  let cfg = null;
  try { cfg = validateDirectCfg(wx.getStorageSync(DIRECT_CFG_KEY)); } catch (e) { cfg = null; }
  if (!cfg) return null;
  const hasKey = Object.keys(cfg.keys).length > 0;
  return (hasKey || cfg.modelKey) ? cfg : null;
}

// 保存某服务商的 Key（key 为空 = 删除该家）；Key 格式非法返回 false
function setDirectKey(provider, key) {
  if (!DIRECT_ENDPOINTS[provider]) return false;
  const v = String(key || '').trim();
  if (v && !KEY_RE.test(v)) return false;
  const cfg = getDirectLlmCfg() || { keys: {}, modelKey: '', modelProvider: '' };
  const keys = Object.assign({}, cfg.keys);
  if (v) keys[provider] = v; else delete keys[provider];
  // 重校验必须带上 modelProvider：否则自定义模型选择会被静默清掉
  try { wx.setStorageSync(DIRECT_CFG_KEY, validateDirectCfg({ keys: keys, modelKey: cfg.modelKey, modelProvider: cfg.modelProvider || '' })); } catch (e) { return false; }
  return true;
}

// 保存直连当前选择的模型：注册表模型 provider 自动推导；自定义 id 必须带 provider
function setDirectModel(modelKey, provider) {
  const cfg = getDirectLlmCfg() || { keys: {}, modelKey: '', modelProvider: '' };
  const next = validateDirectCfg({ keys: cfg.keys, modelKey: modelKey, modelProvider: provider || '' });
  if (!next || !next.modelKey) return false;
  try { wx.setStorageSync(DIRECT_CFG_KEY, next); } catch (e) { return false; }
  return true;
}

function clearDirectLlmCfg() {
  try { wx.removeStorageSync(DIRECT_CFG_KEY); } catch (e) { /* 忽略 */ }
}

function directModelLabel(key) {
  const m = DIRECT_MODELS.find(x => x.key === key);
  return m ? m.label : (key || '');
}

function providerOf(modelKey) {
  const m = DIRECT_MODELS.find(x => x.key === modelKey);
  return (m && m.provider) || '';
}

// Key 掩码展示：sk-1234567890abcdef → sk-1****cdef
function maskKey(key) {
  const k = String(key || '');
  return k.length <= 8 ? '****' : k.slice(0, 4) + '****' + k.slice(-4);
}

// ===== 开关与模型选择 =====
let _aiCfg = { fetched: false, aiEnabled: false, models: [], defaultModel: '' };

// 拉取云函数配置并更新缓存；返回 Promise<config|null>（供设置页 await 拿最新数据）
function fetchServerConfig() {
  return new Promise(resolve => {
    try {
      wx.cloud.callFunction({ name: 'aiService', data: { getConfig: true } })
        .then(res => {
          const c = res && res.result && res.result.config;
          if (c && typeof c.aiEnabled === 'boolean') {
          _aiCfg = {
            fetched: true,
            aiEnabled: !!c.aiEnabled,
            models: Array.isArray(c.models) ? c.models : [],
            defaultModel: String(c.defaultModel || ''),
            // 团队统一模型（管理员在服务端设置）：全员自动跟随，优先于本机选择
            groupModel: (c.groupModel && c.groupModel.modelKey) ? {
              modelKey: String(c.groupModel.modelKey),
              provider: String(c.groupModel.provider || ''),
              vision: !!c.groupModel.vision
            } : null,
            isAdmin: !!c.isAdmin
          };
            resolve(_aiCfg);
          } else {
            resolve(null);
          }
        })
        .catch(() => resolve(null)); // 静默：AI 是增强项，拉不到配置就关着
    } catch (e) { resolve(null); /* 云未初始化等异常：保持关闭 */ }
  });
}

// 页面 onLoad 时调用（后台执行，不阻塞）；拉不到（函数未部署/网络失败）→ 维持默认关闭
function refreshAiConfig() { fetchServerConfig(); }

function getStoredModelKey() {
  try {
    const v = wx.getStorageSync(STORAGE_KEY);
    if (v && typeof v === 'object') return String(v.key || '');
    return String(v || '');
  } catch (e) { return ''; }
}

// ===== 使用模式（全页唯一"当前"）：点哪条路线的模型，哪条就是当前，另一条自动变备用 =====
function getAiMode() {
  try {
    const v = String(wx.getStorageSync(MODE_KEY) || '');
    if (v === 'direct' || v === 'server') return v;
  } catch (e) { /* 忽略 */ }
  return ''; // 未选过：直连可用则用直连，否则云函数
}

function setAiMode(mode) {
  try { wx.setStorageSync(MODE_KEY, mode === 'direct' || mode === 'server' ? mode : ''); } catch (e) { /* 忽略 */ }
}

function buildDirectRuntime() {
  const direct = getDirectLlmCfg();
  if (!(direct && direct.modelKey)) return null;
  const reg = DIRECT_MODELS.find(x => x.key === direct.modelKey);
  const provider = direct.modelProvider || providerOf(direct.modelKey);
  // 直连 Key 来源：静态服务商存 direct.keys；自定义供应商存它自己的记录里
  const apiKey = direct.keys[provider] || (getCustomProviders().find(x => x.id === provider) || {}).apiKey || '';
  if (!provider || !apiKey) return null;
  return { direct: true, modelKey: direct.modelKey, modelProvider: provider, vision: !!(reg && reg.vision), apiKey: apiKey };
}

function buildServerRuntime() {
  if (!_aiCfg.fetched || !_aiCfg.aiEnabled || !_aiCfg.models.length) return null;
  const storedKey = getStoredModelKey();
  const meta = getStoredModelMeta();
  // 本机记忆的是"获取可用模型"自选的自定义模型（不在注册表清单里）：带服务商直接放行，服务端动态解析
  if (storedKey && meta.provider && !_aiCfg.models.some(x => x && x.key === storedKey)) {
    return { direct: false, modelKey: storedKey, modelProvider: meta.provider, vision: !!meta.vision };
  }
  const key = chooseModelKey(_aiCfg.models, _aiCfg.defaultModel, storedKey);
  if (!key) return null;
  const m = _aiCfg.models.find(x => x && x.key === key);
  if (m) {
    // 服务端注册表模型：provider/vision 由服务端白名单判定
    return { direct: false, modelKey: key, modelProvider: '', vision: !!m.vision };
  }
  return { direct: false, modelKey: key, modelProvider: meta.provider, vision: meta.vision };
}

// 云函数模式的模型附加信息（自定义模型的服务商与 vision 标记）；旧版纯字符串存储返回空值
function getStoredModelMeta() {
  try {
    const v = wx.getStorageSync(STORAGE_KEY);
    if (v && typeof v === 'object') {
      return { provider: String(v.provider || ''), vision: !!v.vision };
    }
  } catch (e) { /* 忽略 */ }
  return { provider: '', vision: false };
}

function setStoredModelKey(key, provider, vision) {
  try {
    if (key) wx.setStorageSync(STORAGE_KEY, { key: String(key), provider: String(provider || ''), vision: !!vision });
    else wx.removeStorageSync(STORAGE_KEY);
  } catch (e) { /* 存储失败不影响本次使用 */ }
}

// ===== 自定义模型清单（"获取可用模型"弹窗里勾选添加的，与预置注册表分开存放）=====
const CUSTOM_MODELS_KEY = 'ai_custom_models';        // 直连：[{id, provider}]
const SERVER_CUSTOM_KEY = 'ai_server_custom_models'; // 云函数：[{id, provider}]

function getCustomModels(server) {
  try {
    const v = wx.getStorageSync(server ? SERVER_CUSTOM_KEY : CUSTOM_MODELS_KEY);
    if (Array.isArray(v)) {
      // provider 允许静态注册表服务商与自定义供应商（cu 开头）
      return v.filter(x => x && SAFE_MODEL_RE.test(String(x.id || ''))
        && (DIRECT_ENDPOINTS[x.provider] || CUSTOM_PROVIDER_ID_RE.test(String(x.provider || '')))).slice(0, 50);
    }
  } catch (e) { /* 忽略 */ }
  return [];
}

// 批量添加（按 id+provider 去重），返回实际新增数
function addCustomModels(server, provider, ids) {
  // 静态服务商与自定义供应商（cu 开头）都可以添加
  if (!DIRECT_ENDPOINTS[provider] && !CUSTOM_PROVIDER_ID_RE.test(String(provider || ''))) return 0;
  const clean = (ids || []).filter(id => typeof id === 'string' && SAFE_MODEL_RE.test(id));
  const cur = getCustomModels(server);
  let added = 0;
  clean.forEach(id => {
    if (!cur.some(x => x.id === id && x.provider === provider)) {
      cur.push({ id: id, provider: provider });
      added++;
    }
  });
  try { wx.setStorageSync(server ? SERVER_CUSTOM_KEY : CUSTOM_MODELS_KEY, cur.slice(-50)); } catch (e) { return 0; }
  return added;
}

function removeCustomModel(server, id, provider) {
  const cur = getCustomModels(server).filter(x => !(x.id === id && x.provider === provider));
  try { wx.setStorageSync(server ? SERVER_CUSTOM_KEY : CUSTOM_MODELS_KEY, cur); } catch (e) { /* 忽略 */ }
}

// 清除直连当前模型选择（保留已存 Key）：删除"当前"正在使用的自定义模型时调用
function clearDirectModelSelection() {
  const cfg = getDirectLlmCfg() || { keys: {} };
  try { wx.setStorageSync(DIRECT_CFG_KEY, validateDirectCfg({ keys: cfg.keys, modelKey: '' })); } catch (e) { /* 忽略 */ }
}

// ===== 自定义供应商（AI 助手页手工录入，直连模式使用；Key 只存本机）=====
// 结构 [{id:'cu'+时间戳36进制, name, baseUrl, apiKey}]，上限 5 个
function getCustomProviders() {
  try {
    const v = wx.getStorageSync('ai_custom_providers');
    if (Array.isArray(v)) {
      return v.filter(x => x && CUSTOM_PROVIDER_ID_RE.test(String(x.id || ''))
        && /^https:\/\/[^\s]{1,200}$/.test(String(x.baseUrl || ''))
        && KEY_RE.test(String(x.apiKey || '')))
        .map(x => ({
          id: String(x.id),
          name: String(x.name || '自定义').slice(0, 20),
          baseUrl: String(x.baseUrl),
          apiKey: String(x.apiKey)
        }))
        .slice(0, 5);
    }
  } catch (e) { /* 忽略 */ }
  return [];
}

// 新建/编辑（id 为空 = 新建）；返回清洗后的条目，非法返回 null
function saveCustomProvider(data) {
  const d = data || {};
  const name = String(d.name || '').trim().slice(0, 20);
  const baseUrl = String(d.baseUrl || '').trim().replace(/\/+$/, '');
  const apiKey = String(d.apiKey || '').trim();
  if (!name) return null;
  if (!/^https:\/\/[^\s]{1,200}$/.test(baseUrl)) return null;
  if (!KEY_RE.test(apiKey)) return null;
  const cur = getCustomProviders();
  let id = String(d.id || '').trim();
  if (!(id && CUSTOM_PROVIDER_ID_RE.test(id) && cur.some(x => x.id === id))) {
    if (cur.length >= 5) return null;
    id = 'cu' + Date.now().toString(36) + Math.floor(Math.random() * 36).toString(36);
  }
  const item = { id: id, name: name, baseUrl: baseUrl, apiKey: apiKey };
  const idx = cur.findIndex(x => x.id === id);
  if (idx >= 0) cur[idx] = item; else cur.push(item);
  try { wx.setStorageSync('ai_custom_providers', cur); } catch (e) { return null; }
  return item;
}

function removeCustomProvider(id) {
  const cur = getCustomProviders().filter(x => x.id !== id);
  try { wx.setStorageSync('ai_custom_providers', cur); } catch (e) { /* 忽略 */ }
}

// 端点二级解析：静态注册表优先，其次自定义供应商（origin 取 baseUrl 的域名部分，供白名单提示）
function endpointOf(provider) {
  const p = DIRECT_ENDPOINTS[provider];
  if (p) return p;
  const id = String(provider || '');
  if (CUSTOM_PROVIDER_ID_RE.test(id)) {
    const c = getCustomProviders().find(x => x.id === id);
    if (c) {
      const m = c.baseUrl.match(/^https:\/\/[^/]+/);
      return { origin: m ? m[0] : c.baseUrl, baseUrl: c.baseUrl, custom: true };
    }
  }
  return null;
}

// 纯函数：本机选择仍在本机可用列表内才生效，否则回默认
function chooseModelKey(models, defaultModel, storedKey) {
  const keys = (models || []).map(m => m && m.key);
  if (storedKey && keys.indexOf(storedKey) >= 0) return storedKey;
  if (defaultModel && keys.indexOf(defaultModel) >= 0) return defaultModel;
  return keys[0] || '';
}

// AI 是否可用 + 本次怎么调。优先级：本机直连配置（用户显式设置）> 云函数模式。
// 返回 null 表示 AI 关闭（页面据此走规则引擎）：
//   { direct:true,  modelKey, vision, apiKey }  直连
//   { direct:false, modelKey, vision }          云函数
function getAiRuntime() {
  // 团队统一模型（管理员在服务端设置）优先：全员一致，走云函数代理
  const gm = _aiCfg.groupModel;
  if (gm && gm.modelKey) {
    return { direct: false, modelKey: gm.modelKey, modelProvider: String(gm.provider || ''), vision: !!gm.vision, group: true };
  }
  const mode = getAiMode();
  const direct = buildDirectRuntime();
  const server = buildServerRuntime();
  // 全页唯一"当前"：按使用模式取运行时；所选模式不可用时自动落到另一条（都不行 = null）
  if (mode === 'server') return server || direct || null;
  if (mode === 'direct') return direct || server || null;
  return direct || server || null; // 从未选过：直连可用则用直连（老用户无感），否则云函数
}

// 供设置页展示当前配置
function getAiConfigSnapshot() {
  const snap = {
    fetched: _aiCfg.fetched,
    aiEnabled: _aiCfg.aiEnabled,
    models: _aiCfg.models.slice(),
    defaultModel: _aiCfg.defaultModel,
    groupModel: _aiCfg.groupModel,
    isAdmin: _aiCfg.isAdmin !== false
  };
  try { snap.storedKey = getStoredModelKey(); } catch (e) { snap.storedKey = ''; }
  try { snap.direct = getDirectLlmCfg(); } catch (e) { snap.direct = null; }
  snap.customProviders = getCustomProviders();
  return snap;
}

// ===== 从服务商拉取可用模型清单（OpenAI 兼容 GET /models），供"获取可用模型"自选 =====
function fetchProviderModels(provider, apiKey) {
  const p = endpointOf(provider);
  if (!p || !apiKey) return Promise.resolve({ ok: false, error: '请先保存该服务商的 API Key' });
  return new Promise(resolve => {
    try {
      wx.request({
        url: p.baseUrl.replace(/\/+$/, '') + '/models',
        method: 'GET',
        timeout: 12000,
        header: { Authorization: 'Bearer ' + apiKey },
        success: res => {
          const arr = res.data && Array.isArray(res.data.data) ? res.data.data : [];
          const ids = arr.map(x => x && x.id)
            .filter(id => typeof id === 'string' && SAFE_MODEL_RE.test(id))
            .slice(0, 100);
          if (res.statusCode === 200 && ids.length) resolve({ ok: true, ids: ids });
          else if (res.statusCode === 200) resolve({ ok: false, error: '服务商返回了空模型清单' });
          else resolve({ ok: false, error: 'HTTP ' + res.statusCode + '（该服务商可能不支持模型列表接口）' });
        },
        fail: err => resolve({ ok: false, error: '请求失败：' + String((err && err.errMsg) || err).slice(0, 120) })
      });
    } catch (e) { resolve({ ok: false, error: '请求构造异常' }); }
  });
}

// 云函数模式下由服务端代拉（客户端没有 Key）
function fetchServerModels(provider) {
  return new Promise(resolve => {
    try {
      wx.cloud.callFunction({ name: 'aiService', data: { action: 'listProviderModels', provider: provider } })
        .then(res => {
          const r = res && res.result;
          if (r && r.success) resolve({ ok: true, ids: (r.data && r.data.ids) || [] });
          else resolve({ ok: false, error: (r && r.error) || '拉取失败' });
        })
        .catch(() => resolve({ ok: false, error: 'aiService 未部署或网络失败' }));
    } catch (e) { resolve({ ok: false, error: '请求构造异常' }); }
  });
}

// ===== AI 工作台能力（报表解读/问一问/录错提醒/一句话拆票）=====
// 统一走 aiService 云函数，受 AI_ENABLED 总开关控制；只做薄封装，超时由调用页 withTimeout 包裹
function callAiService(payload) {
  return new Promise(resolve => {
    try {
      wx.cloud.callFunction({ name: 'aiService', data: payload })
        .then(res => {
          const r = (res && res.result) || { success: false, error: '云函数无返回' };
          // 云端版本比本地代码旧时会出现"未知 action"——直接告诉用户重新部署
          if (r.success === false && /未知 action/.test(String(r.error || ''))) {
            r.error = String(r.error) + '（云函数版本过旧：请右键 aiService「上传并部署：云端安装依赖」后重试）';
          }
          resolve(r);
        })
        .catch(err => {
          const s = String((err && err.errMsg) || err);
          let error = s.slice(0, 200);
          // 云函数执行超时（最常见：执行超时还是默认 3 秒）——直接给出修复路径
          if (/FUNCTIONS_TIME_LIMIT_EXCEEDED|Invoking task timed out/i.test(s)) {
            error = '云函数执行超时：LLM 调用需要更长时间。修复：云开发控制台 → 云函数 → aiService → 配置 → 「执行超时」改成 60 秒后保存';
          }
          resolve({ success: false, error: error });
        });
    } catch (e) { resolve({ success: false, error: '云未初始化：' + (e && e.message) }); }
  });
}

// 月度汇总 → AI 精简数据（纯函数）：只保留解读所需字段，控制传输体量与隐私暴露面。
// 输入为 monthlySummary 云函数的返回（workerSummary/companyStatements）
function slimReportAggregates(summaryResult) {
  const src = summaryResult || {};
  const workers = (Array.isArray(src.workerSummary) ? src.workerSummary : []).slice(0, 60).map(w => ({
    name: String((w && w.workerName) || '').trim().slice(0, 20),
    salary: Math.round(Number((w && w.totalSalary) || 0) * 100) / 100,
    entries: (Array.isArray(w && w.details) ? w.details : []).slice(0, 40).map(d => ({
      process: String((d && d.processName) || '').slice(0, 20),
      garment: String((d && d.garment) || '').slice(0, 12),
      color: String((d && d.color) || '').slice(0, 12),
      qty: Number((d && d.completedQuantity) || 0) || undefined,
      subtotal: Math.round(Number((d && d.subtotal) || 0) * 100) / 100,
      type: String((d && d.type) || '') || undefined
    }))
  }));
  const companies = (Array.isArray(src.companyStatements) ? src.companyStatements : []).slice(0, 30).map(c => ({
    name: String((c && c.companyName) || '').trim().slice(0, 30),
    receivable: Math.round(Number((c && c.totalReceivable) || 0) * 100) / 100,
    styles: (Array.isArray(c && c.styles) ? c.styles : []).slice(0, 20).map(s => ({
      style: String((s && s.styleNumber) || '').slice(0, 30),
      receivable: Math.round(Number((s && s.receivable) || 0) * 100) / 100
    }))
  }));
  return {
    workers: workers,
    companies: companies,
    totalSalary: Math.round(workers.reduce((s, w) => s + w.salary, 0) * 100) / 100,
    totalReceivable: Math.round(companies.reduce((s, c) => s + c.receivable, 0) * 100) / 100
  };
}

// ===== 聚合数据体积预算（纯函数）=====
// 云端 aiService 对 aggregates 的 JSON 有硬上限（MAX_AGGREGATES_CHARS = 60000），超限直接拒绝回答；
// 而"全部月份"合并后动辄 10 万字符。这里按"先砍明细、再砍工票、最后砍概要"的顺序逐级收缩，
// 保证送出去的 payload 一定落在预算内——宁可少给明细，也不能整条请求被拒。
// 注意：总工资/总应收等合计值始终保留（它们在收缩前就算好，不随明细重算）。
const AGGREGATES_BUDGET_CHARS = 56000; // 留 4k 余量给 action/mode/question/history 等外层字段

// 收缩阶梯：全部命中为止，最后一级极简（仅姓名+金额），体积约 1KB
const AGG_SHRINK_LADDER = [
  { workers: 60, entries: 40, companies: 30, styles: 20, tickets: 200, brief: 400 },
  { workers: 60, entries: 40, companies: 30, styles: 20, tickets: 120, brief: 240 },
  { workers: 60, entries: 24, companies: 30, styles: 12, tickets: 80, brief: 160 },
  { workers: 50, entries: 12, companies: 24, styles: 6, tickets: 50, brief: 100 },
  { workers: 40, entries: 6, companies: 20, styles: 3, tickets: 30, brief: 60 },
  { workers: 30, entries: 3, companies: 15, styles: 2, tickets: 15, brief: 30 },
  { workers: 20, entries: 0, companies: 10, styles: 0, tickets: 5, brief: 10 },
  { workers: 10, entries: 0, companies: 5, styles: 0, tickets: 0, brief: 0 }
];

function _sliceArr(v, n) {
  if (!Array.isArray(v)) return [];
  return n > 0 ? v.slice(0, n) : [];
}

// 按一档 cap 重建聚合对象（只保留源对象本来就有的字段，避免给"今天的改动"这类
// 无 workers/companies 的 payload 凭空塞进 totalSalary:0 误导模型）
function _rebuildAggregates(agg, cap) {
  const src = agg || {};
  const out = {};
  if (Array.isArray(src.workers)) {
    out.workers = _sliceArr(src.workers, cap.workers).map(w => ({
      name: String((w && w.name) || ''),
      salary: Number((w && w.salary) || 0),
      entries: _sliceArr(w && w.entries, cap.entries)
    }));
  }
  if (Array.isArray(src.companies)) {
    out.companies = _sliceArr(src.companies, cap.companies).map(c => ({
      name: String((c && c.name) || ''),
      receivable: Number((c && c.receivable) || 0),
      styles: _sliceArr(c && c.styles, cap.styles)
    }));
  }
  if ('totalSalary' in src) out.totalSalary = Number(src.totalSalary || 0);
  if ('totalReceivable' in src) out.totalReceivable = Number(src.totalReceivable || 0);
  if (src.rangeLabel) out.rangeLabel = String(src.rangeLabel);
  if (Array.isArray(src.recentTickets)) out.recentTickets = _sliceArr(src.recentTickets, cap.tickets);
  if (Array.isArray(src.ordersBrief)) out.ordersBrief = _sliceArr(src.ordersBrief, cap.brief);
  Object.keys(src).forEach(k => {
    if (k in out || k === 'workers' || k === 'companies') return;
    out[k] = Array.isArray(src[k]) ? _sliceArr(src[k], cap.tickets) : src[k];
  });
  return out;
}

// 把聚合体收缩到 maxChars 之内；返回的一定是可直接 JSON.stringify 的普通对象
function fitAggregatesToBudget(agg, maxChars) {
  if (!agg || typeof agg !== 'object') return agg;
  const limit = Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : AGGREGATES_BUDGET_CHARS;
  let smallest = null;
  for (let i = 0; i < AGG_SHRINK_LADDER.length; i++) {
    const cand = _rebuildAggregates(agg, AGG_SHRINK_LADDER[i]);
    smallest = cand;
    let size = -1;
    try { size = JSON.stringify(cand).length; } catch (e) { continue; }
    if (size <= limit) return cand;
  }
  return smallest; // 极端情况（连极简档都超限）：返回最小档，交给上层决定
}

// 多月合并（"全部"范围用）：同名工人/公司跨月累加，明细按月顺序拼接；label 会随数据一起发给模型
function mergeRangeAggregates(parts, label) {
  const list = Array.isArray(parts) ? parts : [];
  const byWorker = {}, workerOrder = [];
  const byCompany = {}, companyOrder = [];
  const round2 = n => Math.round(n * 100) / 100;
  list.forEach(p => {
    ((p && p.workers) || []).forEach(w => {
      if (!w || !w.name) return;
      if (!byWorker[w.name]) { byWorker[w.name] = { name: w.name, salary: 0, entries: [] }; workerOrder.push(w.name); }
      byWorker[w.name].salary += Number(w.salary || 0);
      (w.entries || []).forEach(e => byWorker[w.name].entries.push(e));
    });
    ((p && p.companies) || []).forEach(c => {
      if (!c || !c.name) return;
      if (!byCompany[c.name]) { byCompany[c.name] = { name: c.name, receivable: 0, styles: [] }; companyOrder.push(c.name); }
      byCompany[c.name].receivable += Number(c.receivable || 0);
      (c.styles || []).forEach(s => byCompany[c.name].styles.push(s));
    });
  });
  return {
    workers: workerOrder.map(n => ({ name: n, salary: round2(byWorker[n].salary), entries: byWorker[n].entries.slice(0, 80) })),
    companies: companyOrder.map(n => ({ name: n, receivable: round2(byCompany[n].receivable), styles: byCompany[n].styles.slice(0, 20) })),
    totalSalary: round2(workerOrder.reduce((s, n) => s + byWorker[n].salary, 0)),
    totalReceivable: round2(companyOrder.reduce((s, n) => s + byCompany[n].receivable, 0)),
    rangeLabel: String(label || '全部月份')
  };
}

// 近期工票明细精简（纯函数）：映射款号、日期（MM-DD）
// monthFilter 支持 'YYYY-MM'（推荐，跨年同月可区分）与旧签名 'MM'；空 = 不过滤
const RECENT_TICKETS_MAX = 200;

function ticketDateShort(v) {
  try {
    if (!v) return '';
    if (typeof v === 'object' && typeof v.getMonth === 'function') {
      return String(v.getMonth() + 1).padStart(2, '0') + '-' + String(v.getDate()).padStart(2, '0');
    }
    const m2 = String(v).match(/\d{4}-(\d{2})-(\d{2})/);
    return m2 ? m2[1] + '-' + m2[2] : '';
  } catch (e) { return ''; }
}

// 日期 → 'YYYY-MM'（与 ticketDateShort 同一套解析口径：Date 走本地时区，字符串取字面年月）
function ticketMonthKey(v) {
  try {
    if (!v) return '';
    if (typeof v === 'object' && typeof v.getMonth === 'function') {
      return String(v.getFullYear()) + '-' + String(v.getMonth() + 1).padStart(2, '0');
    }
    // 本身已是归档月份 'YYYY-MM'：直接认，不再要求有"日"。
    // 补录功能上线后，工票的归属月来自订单 month 字段（如 '2026-11'），
    // 没有日，走下面的 ISO 分支会返回空串，等于把补录票全部丢掉。
    const ym = String(v).trim().match(/^(\d{4})-(\d{1,2})$/);
    if (ym) {
      const mo = Number(ym[2]);
      return (mo >= 1 && mo <= 12) ? ym[1] + '-' + String(mo).padStart(2, '0') : '';
    }
    const m2 = String(v).match(/(\d{4})-(\d{2})-\d{2}/);
    return m2 ? m2[1] + '-' + m2[2] : '';
  } catch (e) { return ''; }
}

// 订单归属月（'YYYY-MM'）：优先 month 字段，缺失/非法才退回 createDate 派生。
// 与 buildOrdersBrief 内部同一口径，抽出来是为了让工票归属月跟着订单走——
// 补录单的 createDate 是"录入那天"（今天），month 才是"算哪个月的工资"，两者不能混用。
function orderMonthKey(o) {
  if (!o || typeof o !== 'object') return '';
  // month 是补录功能写入的归档月，权威值；缺失/非法才退回 createDate。
  // 中间那层 ticketMonthKey(o.month) 兜住"month 存成 Date 对象"的历史数据；
  // createDate 可能是 Date 对象（云端返回）或 ISO 字符串，统一交给 ticketMonthKey 解析。
  return padMonthKey(o.month) || ticketMonthKey(o.month) || ticketMonthKey(o.createDate);
}

// 月份过滤：传 'YYYY-MM' 比全年月（避免 2025-12 与 2026-12 混为一谈），传 'MM' 仅比月（兼容旧调用）
function matchTicketMonth(monthKey, monthFilter) {
  const f = String(monthFilter || '');
  if (!f) return true;
  const ym = ticketMonthKey(monthKey);
  if (!ym) return false; // 日期不可解析：无法证明属于该月，一律排除（与旧行为一致）
  return f.length >= 7 ? ym === f.slice(0, 7) : ym.slice(5, 7) === f;
}

function buildRecentTickets(tickets, orders, monthFilter, maxItems) {
  const cap = Number(maxItems) > 0 ? Math.floor(Number(maxItems)) : RECENT_TICKETS_MAX;
  const styleOf = {};
  // 工票归属月 = 所属订单的 month，不是工票 createdAt 所在的月。
  // 报表与工资（cloudfunctions/monthlySummary buildSummary）就是按订单 month 归月的：
  // 先 where({month}) 取订单、再按 orderId 反查工票，工票自身没有月份字段。
  // 补录单的工票是今天录的、归属月却在上个月，若仍按 createdAt 判月份，
  // 查上月会漏掉这些票、查本月会把它们算进来，与工资口径直接打架。
  const monthOf = {};
  (Array.isArray(orders) ? orders : []).forEach(o => {
    if (!o || !o._id) return;
    const oid = String(o._id);
    styleOf[oid] = String(o.styleNumber || '');
    monthOf[oid] = orderMonthKey(o);
  });
  const out = [];
  (Array.isArray(tickets) ? tickets : []).forEach(t => {
    if (!t || typeof t !== 'object') return;
    const worker = String(t.workerName || '').trim().slice(0, 20);
    if (!worker) return;
    if (out.length >= cap) return;
    const d = ticketDateShort(t.createdAt);
    // 订单查不到（已删单的孤儿工票）才退回用工票自己的 createdAt，与旧行为一致
    const ownMonth = monthOf[String(t.orderId || '')] || ticketMonthKey(t.createdAt);
    if (!matchTicketMonth(ownMonth, monthFilter)) return;
    const item = {
      d: d,
      worker: worker,
      process: String(t.processName || '').slice(0, 20),
      color: String(t.color || '').slice(0, 12),
      qty: Number(t.completedQuantity) || 0,
      subtotal: Math.round(Number(t.subtotal) * 100) / 100,
      style: styleOf[String(t.orderId || '')] || ''
    };
    // 补录票：d 是真实录入日，归属月与录入月不同，必须明写 m，
    // 否则模型会把"11 月的活今天补录"答成"12 月做的"。
    const recMonth = ticketMonthKey(t.createdAt);
    if (ownMonth && ownMonth !== recMonth) item.m = ownMonth;
    out.push(item);
  });
  return out;
}

// ===== 生产单概要：按款号聚合（纯函数）=====
// 为什么不用"每张单一行"：旧形态 {style,total} 一张单占一行，单子一多就被体积预算
// 从尾部整段截掉，而列表是按 createDate 倒序来的，截掉的正是最早的历史单——
// 而"某款号历史上哪个月做过"恰恰只需要历史。按款号聚合后，一个款号只占一行，
// 月份明细内嵌，同一款号做 20 次也只是多 20 条月份记录，不会挤掉别的款号。
// 输出：[{ s 归一化款号, n 累计总件数, m: [{ m 'YYYY-MM', q 该月件数, c 公司名, st 状态 }] }]
// 约束：只保留最近 monthLimit 个月（默认 12，与"全部月份"的合并上限一致）
// 排序：m 按月份升序（代码排好，模型按顺序念即可，不用它自己排）；
//       款号按最近活跃月份倒序（最近在做的排在最前面，避免被预算从尾部砍掉）
const ORDERS_BRIEF_MONTHS = 12;

// 归档月份统一成 'YYYY-MM'：历史数据里存在 '2025-3' 这种没补零的写法，
// 直接拿去排序会得到 '2025-10' < '2025-3' 的错误时间线。
function padMonthKey(v) {
  const m = String(v == null ? '' : v).trim().match(/^(\d{4})-(\d{1,2})$/);
  if (!m) return '';
  const mo = Number(m[2]);
  return (mo >= 1 && mo <= 12) ? m[1] + '-' + String(mo).padStart(2, '0') : '';
}

function buildOrdersBrief(orders, companies, monthLimit) {
  const limit = Number(monthLimit) > 0 ? Math.floor(Number(monthLimit)) : ORDERS_BRIEF_MONTHS;
  const companyNameOf = {};
  (Array.isArray(companies) ? companies : []).forEach(c => {
    if (c && c._id != null) companyNameOf[String(c._id)] = String(c.name || '');
  });

  // 第一步：每张单折成一行（款号归一化、归档月份取 month 字段，缺失才退回 createDate）
  const rows = [];
  (Array.isArray(orders) ? orders : []).forEach(o => {
    if (!o || typeof o !== 'object') return;
    const style = normalizeStyleNumber(o.styleNumber).value;
    if (!style) return;
    const month = padMonthKey(o.month) || ticketMonthKey(o.month) || ticketMonthKey(o.createDate);
    if (!month) return; // 没有归档月份就无法归入时间线，跳过，不猜
    rows.push({
      style: style,
      month: month,
      qty: Number(o.totalQuantity) || 0,
      company: companyNameOf[String(o.companyId || '')] || '',
      status: String(o.status || '').trim()
    });
  });

  // 第二步：只保留最近 limit 个月
  const allMonths = Array.from(new Set(rows.map(r => r.month))).sort();
  const keptMonths = new Set(allMonths.slice(-limit));

  // 第三步：按 (款号, 月份) 聚合。同款号同月有多张单 → 件数累加；
  // 公司/状态取该月第一张单的值（多张单可能不同，拼成一串会让模型读不准）
  const byStyle = {};
  const styleOrder = [];
  rows.forEach(r => {
    if (!keptMonths.has(r.month)) return;
    if (!byStyle[r.style]) {
      byStyle[r.style] = { s: r.style, n: 0, months: {} };
      styleOrder.push(r.style);
    }
    const g = byStyle[r.style];
    if (!g.months[r.month]) g.months[r.month] = { m: r.month, q: 0, c: r.company, st: r.status };
    g.months[r.month].q += r.qty;
    g.n += r.qty;
  });

  // 第四步：月份升序、款号按最近活跃月份倒序
  const round2 = n => Math.round(n * 100) / 100;
  const sorted = styleOrder.map(s => {
    const g = byStyle[s];
    const list = Object.keys(g.months).sort().map(k => {
      const x = g.months[k];
      const item = { m: x.m, q: round2(x.q) };
      if (x.c) item.c = x.c;   // 空公司名不写键，省体积
      if (x.st) item.st = x.st;
      return item;
    });
    return { s: g.s, n: round2(g.n), m: list, last: list.length ? list[list.length - 1].m : '' };
  });
  sorted.sort((a, b) => {
    if (a.last !== b.last) return a.last < b.last ? 1 : -1;
    return a.s < b.s ? -1 : (a.s > b.s ? 1 : 0);
  });
  return sorted.map(x => ({ s: x.s, n: x.n, m: x.m }));
}

// 本机最近对话 → 直连模式的上下文（纯函数）：跳过欢迎语/占位/错误气泡，取最近 20 条
function buildLocalChatHistory(messages) {
  const out = [];
  (Array.isArray(messages) ? messages : []).forEach(m => {
    if (!m || (m.role !== 'user' && m.role !== 'ai')) return;
    const text = String(m.text || '');
    if (m.role === 'user') {
      out.push({ role: 'user', content: text.slice(0, 500) });
    } else if (out.length && out[out.length - 1].role === 'user' && text.indexOf('思考中') < 0 && text.indexOf('⚠') < 0) {
      out.push({ role: 'assistant', content: text.slice(0, 1000) });
    }
  });
  return out.slice(-20);
}

// 今天的改动（纯函数）：今天新增/修改的工票 + 冲正/修正记录 → 给 AI 的结构化摘要
// ticketsRaw: 今天 touch 过（createdAt/updatedAt >= 今天0点）的未冲正工票；revokesRaw: 今天 operateTime 的 revoke_logs
function buildTodayChanges(ticketsRaw, revokesRaw, orders) {
  const styleOf = {};
  (Array.isArray(orders) ? orders : []).forEach(o => {
    if (o && o._id) styleOf[String(o._id)] = String(o.styleNumber || '');
  });
  const tickets = [];
  let totalQty = 0, totalAmount = 0;
  (Array.isArray(ticketsRaw) ? ticketsRaw : []).forEach(t => {
    if (!t || typeof t !== 'object') return;
    const worker = String(t.workerName || '').trim().slice(0, 20);
    const qty = Number(t.completedQuantity) || 0;
    const subtotal = Math.round(Number(t.subtotal) * 100) / 100;
    if (!worker) return;
    const createdMs = ticketMs(t.createdAt), updatedMs = ticketMs(t.updatedAt);
    const edited = createdMs > 0 && updatedMs > createdMs + 5000; // 超过 5 秒视为改过
    tickets.push({
      time: timeShort(updatedMs || createdMs),
      worker: worker,
      process: String(t.processName || '').slice(0, 20),
      color: String(t.color || '').slice(0, 12),
      qty: qty,
      subtotal: subtotal,
      style: styleOf[String(t.orderId || '')] || '',
      edited: edited
    });
    totalQty += qty;
    totalAmount += subtotal;
  });
  const revokes = (Array.isArray(revokesRaw) ? revokesRaw : []).slice(0, 50).map(r => {
    const type = String((r && r.modifyType) || '冲正/修正');
    let desc = '';
    try {
      const nv = r && r.newValue ? JSON.parse(r.newValue) : null;
      if (nv && typeof nv === 'object') {
        desc = '改为 ' + String(nv.color || '') + ' ' + String(nv.garment || '') + ' ' + Number(nv.completedQuantity || 0) + '件';
      }
    } catch (e) { /* JSON 解析失败就只报类型 */ }
    return { type: type, desc: desc };
  });
  return {
    tickets: tickets,
    revokes: revokes,
    totalQty: totalQty,
    totalAmount: Math.round(totalAmount * 100) / 100
  };
}

function ticketMs(v) {
  try {
    if (!v) return 0;
    if (typeof v === 'object' && typeof v.getTime === 'function') return v.getTime();
    const n = String(v).match(/\d{13}/);
    return n ? Number(n[0]) : Date.parse(v) || 0;
  } catch (e) { return 0; }
}

function timeShort(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

// ===== 一句话记工：模型拆票 → 与本单/工人名单对号入座（纯函数，离线可测）=====
// 匹配规则：完全一致 > 互相包含（唯一命中直接用，多个命中标 ambiguous 取第一个）> 未匹配原样保留
function matchName(name, candidates) {
  const n = String(name || '').trim();
  if (!n) return { value: '', match: 'empty' };
  const exact = candidates.filter(c => c === n);
  if (exact.length) return { value: exact[0], match: 'exact' };
  const partial = candidates.filter(c => c && (c.indexOf(n) >= 0 || n.indexOf(c) >= 0));
  if (partial.length === 1) return { value: partial[0], match: 'fuzzy' };
  if (partial.length > 1) return { value: partial[0], match: 'ambiguous' };
  return { value: n, match: 'none' };
}

// 录错提醒清单 → 聊天气泡文本（纯函数）
function formatAnomaliesText(anomalies) {
  const list = Array.isArray(anomalies) ? anomalies : [];
  if (!list.length) return '✅ 本月数据检查完毕，没有发现明显可疑的地方。';
  const lines = list.map((a, i) =>
    (i + 1) + '. ' + String(a && a.who || '') + (a && a.where ? '（' + a.where + '）' : '') + '：'
    + String(a && a.issue || '') + ' [' + (a.severity === 'high' ? '高' : a.severity === 'low' ? '低' : '中') + ']'
  );
  return '⚠ 发现 ' + list.length + ' 处可疑，仅供人工核对：\n' + lines.join('\n');
}

// tickets: 服务端 validateTicketDrafts 产出的草稿；ctx: {workers:[{id,name}], processes:[names], colors:[names]}
// orderRef 原样带出（多单批量建单时用它把工票挂到第 N 张新单上；-1 表示"未指定/无效"，由确认页人工选）
function mapTicketsToContext(tickets, ctx) {
  const c = ctx || {};
  const workerNames = (c.workers || []).map(w => String(typeof w === 'string' ? w : (w && w.name) || '')).filter(Boolean);
  const workerIds = (c.workers || []).map(w => (typeof w === 'object' && w) ? String(w.id || '') : '');
  const processes = (c.processes || []).map(x => String(x || '')).filter(Boolean);
  const colors = (c.colors || []).map(x => String(x || '')).filter(Boolean);
  return (Array.isArray(tickets) ? tickets : []).slice(0, 30).map(t => {
    const wm = matchName(t && t.workerName, workerNames);
    const workerIdx = workerNames.indexOf(wm.value);
    const pm = matchName(t && t.processName, processes);
    const cm = matchName(t && t.color, colors);
    // 只认非负整数；越界/缺省一律 -1（页面据此显示"未指定归属单"并强制手选）
    // 注意 Number(null)===0、Number('')===0，必须先排掉空值，否则"没给"会被误判成"挂第 0 张单"
    const rawRef = (t && t.orderRef);
    const hasRef = rawRef !== null && rawRef !== undefined && rawRef !== '';
    const refNum = hasRef ? Number(rawRef) : NaN;
    return {
      workerId: workerIdx >= 0 ? (workerIds[workerIdx] || '') : '',
      workerName: wm.value,
      workerMatch: wm.match,
      processName: pm.value,
      processMatch: pm.match,
      color: cm.value,
      colorMatch: cm.match,
      quantity: Number((t && t.quantity) || 0),
      unitPrice: Number((t && t.unitPrice) || 0),
      remark: String((t && t.remark) || '').slice(0, 50),
      orderRef: (Number.isInteger(refNum) && refNum >= 0) ? refNum : -1
    };
  });
}

// ===== 直连调用：OCR 结果（或图片链接）→ 结构化草稿 =====
// 与页面 tryAiDraft 的云函数路径同构；任何失败 resolve null（页面回退规则引擎），绝不抛错
function directExtract(opts) {
  const o = opts || {};
  const provider = o.provider || providerOf(o.modelKey);
  const p = endpointOf(provider);
  const reg = DIRECT_MODELS.find(x => x.key === o.modelKey);
  const vision = o.vision !== undefined ? !!o.vision : !!(reg && reg.vision);
  if (!p || !o.apiKey || !o.modelKey) return Promise.resolve(null);
  const started = Date.now();
  return new Promise(resolve => {
    try {
      const messages = [{ role: 'system', content: SYSTEM_PROMPT }];
      if (vision) {
        if (!o.imageUrl) { resolve(null); return; }
        messages.push({
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: o.imageUrl } },
            { type: 'text', text: buildVisionUserPrompt() }
          ]
        });
      } else {
        messages.push({ role: 'user', content: buildUserPrompt(itemsToLines(slimOcrPayload(o.data, o.dims).items)) });
      }
      const body = { model: o.modelKey, messages, temperature: 0.1, max_tokens: 1500, stream: false };
      // 阿里云系（含自定义填了 dashscope 地址的）统一关闭思考模式，单据解析要快
      if (p.noThink || /dashscope\.aliyuncs\.com/i.test(p.baseUrl || '')) body.enable_thinking = false;
      wx.request({
        url: p.baseUrl.replace(/\/+$/, '') + '/chat/completions',
        method: 'POST',
        timeout: DIRECT_TIMEOUT_MS,
        header: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + o.apiKey },
        data: body,
        success: res => {
          try {
            const choice = res.data && res.data.choices && res.data.choices[0];
            const content = choice && choice.message && choice.message.content;
            const parsed = content ? extractJson(content) : null;
            const cleaned = parsed ? validateAndCleanDraft(parsed) : null;
            if (cleaned && cleaned.ok) {
              resolve({ draft: cleaned.draft, meta: { model: o.modelKey, promptVersion: PROMPT_VERSION, ms: Date.now() - started } });
              return;
            }
            console.warn('[ocr-ai] 直连输出不可用', o.modelKey, String(content || '').slice(0, 120));
          } catch (e) {
            console.warn('[ocr-ai] 直连响应解析异常:', e && e.message);
          }
          resolve(null);
        },
        fail: err => {
          const s = String((err && err.errMsg) || err);
          if (/url not in domain list/i.test(s)) {
            console.warn('[ocr-ai] 直连被域名白名单拦截：开发者工具可在「详情→本地设置」勾选不校验合法域名立即测试；正式版需在公众平台后台把 ' + (p && p.origin) + ' 加入 request 合法域名');
          } else {
            console.warn('[ocr-ai] 直连请求失败:', s.slice(0, 200));
          }
          resolve(null);
        }
      });
    } catch (e) {
      console.warn('[ocr-ai] 直连构造请求异常:', e && e.message);
      resolve(null);
    }
  });
}

// ===== 直连连通性测试：向指定模型发一条极短请求（设置页"测试连通"按钮用）=====
function directTestConnection(opts) {
  const o = opts || {};
  const provider = o.provider || providerOf(o.modelKey);
  const p = endpointOf(provider);
  const cfg = getDirectLlmCfg();
  const apiKey = (cfg && cfg.keys[provider]) || (getCustomProviders().find(x => x.id === provider) || {}).apiKey || '';
  if (!p || !apiKey || !o.modelKey) return Promise.resolve({ ok: false, error: '未配置该服务商的 API Key' });
  const started = Date.now();
  return new Promise(resolve => {
    try {
      wx.request({
        url: p.baseUrl.replace(/\/+$/, '') + '/chat/completions',
        method: 'POST',
        timeout: 15000,
        header: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        data: { model: o.modelKey, messages: [{ role: 'user', content: '请只回复两个字：正常' }], temperature: 0, max_tokens: 16, stream: false },
        success: res => {
          // HTTP 200 即视为连通：推理型模型在测试额度（max_tokens 很小）下可能正文为空，
          // 但请求已被正确受理——连通性测试不苛求回复内容
          if (res.statusCode === 200 && res.data && Array.isArray(res.data.choices)) {
            resolve({ ok: true, ms: Date.now() - started });
            return;
          }
          // 附上服务商返回的具体原因（如"并发数超过限制"），一眼定位是哪种限制
          const apiMsg = res.data && res.data.error && res.data.error.message
            ? '：' + String(res.data.error.message).slice(0, 100)
            : '';
          if (res.statusCode === 401 || res.statusCode === 403) {
            resolve({ ok: false, error: 'Key 无效或未授权（' + res.statusCode + '）' + apiMsg });
          } else if (res.statusCode === 404) {
            resolve({ ok: false, error: '模型 id 无效（404），检查注册表与服务商' + apiMsg });
          } else if (res.statusCode === 429) {
            resolve({
              ok: false,
              error: '触发限流（429），Key 有效' + apiMsg
                + '。免费模型并发/每分钟额度很低：等 1 分钟只测一次；持续如此请到服务商控制台完成实名认证提高限额，或换有额度的付费模型'
            });
          } else {
            resolve({ ok: false, error: 'HTTP ' + res.statusCode + apiMsg });
          }
        },
        fail: err => {
          const s = String((err && err.errMsg) || err);
          if (/url not in domain list/i.test(s)) {
            resolve({
              ok: false,
              error: '域名白名单未放行（这不是 Key 的问题）。① 开发者工具立即测试：右上角「详情」→「本地设置」→ 勾选「不校验合法域名…」；② 正式使用：mp.weixin.qq.com → 开发管理 → 开发设置 → 服务器域名，把 ' + (p && p.origin) + ' 加入 request 合法域名'
            });
            return;
          }
          resolve({
            ok: false,
            error: /timeout/i.test(s) ? '请求超时' : '请求失败：' + s.slice(0, 120)
          });
        }
      });
    } catch (e) {
      resolve({ ok: false, error: '请求构造异常：' + (e && e.message) });
    }
  });
}

// ===== AI 工作台直连镜像（与 aiService/{prompt.js,draft.js} 同义，test-ai-report.js 交叉锁定）=====

// 《功能目录》——给老板问"有没有 XX 功能、在哪点"用。
// 为什么是手写目录而不是塞代码：老板要的是"点哪里"，代码里只有 bindtap 标识；
// 全项目 2.6 万行也远超 payload 上限，且 Key 处理/白名单等实现没必要送去第三方模型。
// 维护纪律：任何页面改了按钮文案、增删功能、改了限制，必须同步改这里，
// 否则 AI 会照着旧目录指路。scripts/test-ai-report.js 会校验必列条目是否还在。
const FEATURE_CATALOG = [
  '《功能目录》（当前版本，按底部四个标签页组织；"→"表示点击路径）',
  '',
  '一、生产单（第 1 个标签）',
  '· 看某个月的单：顶部「📅 月份」选月份 → 列表只显示该月',
  '· 找单：右上「🔍」→ 输入款号或公司名；「当月/全局」切搜索范围；下方可筛 全部/进行中/已完成',
  '· 按公司看：统计条下方有公司筛选条（公司多于 2 家时才出现）',
  '· 新建工单：「＋ 新建」→ 填公司、款号、颜色、各尺码数量 → 底部「保存并进入工序分配」',
  '· 补录上月工单：先把月份切到要补的那月 → 新建时「归属月」自动跟随 → 表单内也能手动改 → 最多补 12 个月、不能选未来月 → 保存后卡片显示「补录」标记。归属月决定算哪个月工资，录入时间始终是当天，两者独立',
  '· 拍照自动填单：新建页的识字功能，识别后要人工核对',
  '· 看单详情：点列表卡片 → 可「编辑生产单」「标记已完成/重新进行中」「删除生产单」',
  '· 改某尺码数量：详情页点尺码标签 → 该尺码已报工的数量是最低下限，不能改小',
  '· 删除拦截：有工票或计时记录的生产单会被拦住，要先删工票',
  '· 款号查重：保存时自动查，发现相似款号会弹提示，可自行决定是否继续',
  '',
  '二、工序报工（从订单详情点工序进入）',
  '· 计件/计时：顶部两个按钮切换，两种账分开算',
  '· 添加工人报工：「＋ 添加工人」；工人不存在可先「新建工人」',
  '· 改件数/单价：某行「修改件数/单价」',
  '· 冲正删除：某行「冲正删除」，会在撤销记录里留快照',
  '· 检验总数：「🔍 检验总数」核对是否超报',
  '',
  '三、汇总报表（第 2 个标签）',
  '· 切月份：顶部「📅 月份」',
  '· 两栏：「工人工资」（按工人汇总）/「公司对账」（按款式汇总）',
  '· 搜索：右上「🔍」，可切「当月/全局」，全局搜所有历史月份',
  '· 展开收起：点工人名或公司名展开明细',
  '· 加杂费/补贴：公司卡片里的费用区「确认添加」；补贴可「自定义录入」或「新建预设」',
  '· 改单价：公司卡片里的「保存单价」',
  '· 改明细：某条明细「确认修改」',
  '· 写备注：工人、公司、明细都有备注入口',
  '· 导出：「📊 导出报表」（当月）、「📅 自定义导出」（跨月区间）；工人行可单人导出、公司卡片可单公司导出，支持 Excel 与 PDF',
  '· 打印：「🖨️ 打印教程」',
  '· 最近导出：导出区下方可重新「打开」最近 3 个文件',
  '· 口径：公司应收合计 = 工序应收 + 杂费，顶部横幅、每家总计、导出三者一致',
  '',
  '四、AI 助手（第 3 个标签）',
  '· 数据问答：选 本月/上月/全部 → 输入问题或点快捷词组',
  '· 一句话记工：展开后写一句话，可自动拆成工单草稿和工票，确认后保存',
  '· 一句话开多单：一句话里报多个款号（如“款号 ces-1、ces-2、ces-3”）会自动拆成多张新工单草稿，最多 5 张；每张可单独改款号/颜色/尺码，再一键「① 预填并去建单页保存」逐张确认，或点「② 依次建全部 N 张」连建（建完一张自动跳下一张）。中途退出队列会保留，下次进建单页会问是否继续，已填的不白填',
  '· 多单时的工票归属：拆出多张单时，每条工票要手动选「📄 归属」算在哪张单上，没选会被拦下不保存',
  '· 模型配置：右上「⚙」，可配本机 Key 直连或云端共用 Key；云函数模式团队成员共用',
  '· 限制：AI 只读数据，不会改动任何记录；回答仅供参考',
  '',
  '五、基础资料（第 4 个标签）',
  '· 三个子页：合作公司 / 工人档案 / 工序模板，「＋ 新建」添加',
  '· 工序模板里每道工序可单独设「计件」或「计时」',
  '· 删除被引用的公司或模板会被拦住',
  '',
  '六、设置与撤销（基础资料右上「⚙」）',
  '· 撤销记录：查看最近 20 条删除，可「恢复」或「彻底删除」；位置被新数据占用时无法恢复',
  '· 打印教程',
  '· AI 助手入口',
  '',
  '七、通用',
  '· 底部四个标签：生产单 / 汇总报表 / AI 助手 / 基础资料',
  '· 生产单状态只有「进行中」和「已完成」两种',
  '· 已撤销或已删除的单据不在数据里，只在撤销记录里留快照'
].join('\n');

// 问一问的路由规则：让模型在同一次调用里分清"问功能"还是"问数据"。
// 只挂到 ask 模式（见 buildReportUserPrompt）——insight/anomaly 是纯数据任务，
// 塞目录进去只会增加体积和跑偏风险。
const ASK_ROUTING_HINT = [
  '回答前先判断问题类型：',
  '1) 问"怎么操作、在哪里点、有没有 XX 功能、能不能做 XX" → 只依据下面的《功能目录》回答：先说有没有，有就给页面位置、操作步骤、限制条件；目录里没有的一律回答"当前版本没有这个功能"。',
  '2) 问"多少、谁、哪个月、排名、有没有录错" → 只依据上面的汇总数据回答，引用具体数字。',
  '3) 既问功能又问数据 → 分成两段，功能部分与数据部分各自独立，不要混着说。',
  '硬约束：不得把相近的功能说成是问题里问的那个；不得编造按钮名称、页面路径或菜单项；目录是当前版本的快照，老板提的新需求可能确实还没做，如实说明即可，不要为了好听而含糊其辞。'
].join('\n');

const REPORT_SYSTEM_PROMPT = [
  '你是制衣车间的工资数据助手。给你的是真实汇总数据（JSON），你只能依据这些数字回答，严禁编造或推算数据里没有的数字。',
  '面向不擅长看表的老板，用口语化中文，直接给结论。',
  '数据里除按月汇总外，可能还有 recentTickets（近期工票明细：d 日期 MM-DD / worker 工人 / process 工序 / color 颜色 / qty 数量 / subtotal 金额 / style 款号 / m 归属月份 YYYY-MM，仅在归属月与录入月不一致时出现）与 ordersBrief（生产单概要，按款号聚合：s 款号 / n 累计总件数 / m 月份明细数组）。涉及"某张单、某天、最近、按款号"的问题，依据这些明细回答。',
  'recentTickets 里的 d 是实际录入那天，m 在归属月与录入月不一致时出现（通常是事后补录），表示这活算在哪个月。有 m 的条目，回答"哪个月做的"要用 m，不要用 d 的月份；没有 m 的条目两者一致。',
  'ordersBrief 的 m 是月份明细数组，每项 m 归档月份（YYYY-MM）、q 该月件数、c 公司名、st 状态，已按月份从早到晚排好；同款号同月有多张单时 q 是该月合计件数。回答"某款号历史上哪几个月做过"时，按 m 的顺序逐月列出月份、件数、公司、状态，不要漏项、不要重新排序，也不要补 m 里没有的月份。款号已由程序统一了大小写、空格和横杠写法，直接按 s 的写法作答。',
  '注意：ordersBrief 是跨月的历史时间线，和"当前所选范围"的月度汇总不是同一口径。回答"本月/上月一共多少件、多少钱"这类问题时，用按月汇总里的数字，不要把 ordersBrief 的 q 或 n 加起来当成本月合计。',
  '状态只有"进行中"和"已完成"两种。已撤销或已删除的生产单不在数据范围内，问到时要明确说明"已撤销的单据不在当前数据里，无法列出"，不得编造不存在的单据，也不得用别的款号顶替。',
  'ordersBrief 只包含近 12 个月内有单据的款号，更早的款号不会出现；数据里确实没有的款号，要直接回答"数据里没有这个款号"，不要猜测。'
].join('\n');

const REPORT_ANOMALY_HINT = [
  '请从以下角度找可疑之处：某工人数量/工资突然离群、尺码分布失衡、单价明显异常、汇总与明细对不上、某人长期零记录。',
  '只输出一个 JSON 对象，不要任何解释文字，格式：',
  '{"anomalies":[{"who":"工人或公司名","where":"工序或款项","issue":"一句话说明为什么可疑","severity":"high|medium|low"}]}',
  '最多 10 条，按严重程度从高到低；确实没有可疑之处就输出 {"anomalies":[]}。'
].join('\n');

function buildReportUserPrompt(mode, month, dataJson, question) {
  const head = '月份：' + (month || '本月') + '\n汇总数据 JSON：\n' + dataJson;
  if (mode === 'ask') {
    // 只有自由问答才带功能目录：老板既可能问"这个月谁工资最高"，也可能问"有没有补录功能"，
    // 两种问题都得答得出来，所以让模型自己按 ASK_ROUTING_HINT 分流。
    // insight/anomaly 是纯数据任务，不塞目录，避免体积翻倍和跑偏。
    return head
      + '\n\n' + ASK_ROUTING_HINT
      + '\n\n' + FEATURE_CATALOG
      + '\n\n用户的问题：' + String(question || '').slice(0, 200)
      + '\n请按上面的路由规则回答。属于数据问题的必须引用具体数字；属于功能问题的按目录给页面位置和步骤，目录里没有的就直说没有。';
  }
  if (mode === 'anomaly') {
    return head + '\n\n' + REPORT_ANOMALY_HINT;
  }
  return head + '\n\n请生成一段 200 字以内的本月解读：工资总额与人均、值得注意的异常、建议关注的工序。';
}

const PARSE_SYSTEM_PROMPT = [
  '你是制衣车间的记工/开单助手。老板会说一段话，可能包含：① 新工单信息（公司、款号、颜色、各颜色的尺码和数量）；② 工票（某工人做了某工序、数量、单价）。也可能只包含其中一种。',
  '给你名单：工人名单、工序列表、颜色列表。工票的 workerName/processName 优先用名单原文写法（按读音或叫法就近匹配，如"三"匹配"张三"），名单里没有的原样填入由人工修正。',
  '只输出一个 JSON 对象：{"orders":[...],"tickets":[...]}。orders 是数组，没有新工单时为空数组 []。',
  '单个 order 结构：{"companyName":"公司名","styleNumber":"款号","colors":[{"color":"颜色","garment":"上衣","sizes":[{"size":"尺码","qty":0}],"totalQty":0}]}。',
  'orders 规则：老板说"新建工单/开个单/新单"，或提到公司/款号/颜色等任一开单要素，就输出对应的单——哪怕只提到其中一项（比如只说了款号，其他老板说自己填），此时没提到的字段留空、colors 给空数组；提到颜色时按老板原话列出，数量没说 qty 填 0，只给总数填 totalQty，没提 garment 填"上衣"；纯工票（没提任何开单要素）时 orders 必须是空数组。颜色列表仅用于工票颜色的就近匹配。',
  '多单拆分规则：老板一次报了多个不同款号（例如"款号是 ces-1、ces-2、ces-3"），按款号拆成多个 order，一个款号一个 order，每条 order 的 styleNumber 只写自己的那一个款号，严禁把"ces-1、ces-2、ces-3"整串塞进一个 styleNumber。老板没提款号、且明显在说同一张单时，只输出一个 order。最多 5 个 order。',
  'tickets 规则：没提单价 unitPrice 填 0；没提颜色 color 填空字符串；quantity 是正整数；只拆老板明说的内容，严禁编造。',
  'orderRef 规则：tickets 里每条工票带 orderRef，表示这活算在哪张新单上，值是 orders 数组下标（从 0 开始）。能明确对上某张单就填那个下标；完全判断不出就填 null，由人工在确认页选择。只有一张单时通常填 0。',
  '不要任何解释文字。'
].join('\n');

function buildParseUserPrompt(text, contextJson) {
  return '名单：' + contextJson + '\n\n老板说的话：' + String(text || '').slice(0, 300) + '\n请拆成结果，只输出 JSON。';
}

// 录错提醒清单校验（与 aiService/draft.js 同义）
function validateAnomalies(parsed) {
  if (!parsed || typeof parsed !== 'object') return { ok: false, reason: '不是对象' };
  const arr = Array.isArray(parsed.anomalies) ? parsed.anomalies : [];
  const out = [];
  arr.slice(0, 10).forEach(a => {
    if (!a || typeof a !== 'object') return;
    const who = String(a.who || '').trim().slice(0, 20);
    const issue = String(a.issue || '').trim().slice(0, 100);
    if (!who || !issue) return;
    const severity = ['high', 'medium', 'low'].indexOf(a.severity) >= 0 ? a.severity : 'medium';
    out.push({ who: who, where: String(a.where || '').trim().slice(0, 30), issue: issue, severity: severity });
  });
  return { ok: true, anomalies: out };
}

// 一句话最多拆几张开新单（与 aiService/draft.js 的 MAX_ORDERS 一致，测试锁定）
const MAX_ORDERS = 5;

// orderRef 归一化：只有落在 [0, orderCount) 的整数才算有效归属，其余一律 null（由人工在确认页选）
// 注意：orderCount=0（纯工票，没有新单）时恒为 null，调用方不得据此推断归属。
function normalizeOrderRef(v, orderCount) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n >= orderCount) return null;
  return n;
}

// 一句话拆票草稿校验（与 aiService/draft.js 同义）
// orderCount：本次一起拆出的新单数量，用于校验 orderRef 越界（缺省 0 → 全部置 null）
function validateTicketDrafts(parsed, orderCount) {
  if (!parsed || typeof parsed !== 'object') return { ok: false, reason: '不是对象' };
  const count = Number.isInteger(orderCount) && orderCount > 0 ? orderCount : 0;
  const arr = Array.isArray(parsed.tickets) ? parsed.tickets : [];
  const out = [];
  arr.slice(0, 30).forEach(t => {
    if (!t || typeof t !== 'object') return;
    const workerName = String(t.workerName || '').trim().slice(0, 20);
    const processName = String(t.processName || '').trim().slice(0, 20);
    const quantity = Number(t.quantity);
    if (!workerName || !processName) return;
    if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 1e6) return;
    const priceNum = Number(t.unitPrice);
    out.push({
      workerName: workerName,
      processName: processName,
      color: String(t.color || '').trim().slice(0, 20),
      quantity: quantity,
      unitPrice: Number.isFinite(priceNum) && priceNum > 0 && priceNum < 1e5 ? Math.round(priceNum * 100) / 100 : 0,
      remark: String(t.remark || '').trim().slice(0, 50),
      orderRef: normalizeOrderRef(t.orderRef, count)
    });
  });
  if (!out.length) return { ok: false, reason: '没有拆出有效工票' };
  return { ok: true, tickets: out };
}

// 单张新工单草稿清洗（与 aiService/draft.js 的 _cleanOrder 逐字同义）：
// 无效颜色行剔除；只要提到公司/款号/颜色任一开单要素就保留，返回 null 表示整张无效。
function _cleanOrder(rawOrder) {
  if (!rawOrder || typeof rawOrder !== 'object') return null;
  const colors = (Array.isArray(rawOrder.colors) ? rawOrder.colors : []).slice(0, 20).map(c => {
    if (!c || typeof c !== 'object') return null;
    const color = String(c.color || '').trim().slice(0, 20);
    if (!color) return null;
    const sizes = (Array.isArray(c.sizes) ? c.sizes : []).slice(0, 30).map(s => {
      if (!s || typeof s !== 'object') return null;
      const size = String(s.size || '').trim().slice(0, 12);
      if (!size) return null;
      const qty = Number(s.qty);
      return { size: size, qty: Number.isInteger(qty) && qty > 0 ? qty : 0 };
    }).filter(Boolean);
    const totalQty = Number(c.totalQty);
    const hasTotal = Number.isFinite(totalQty) && totalQty > 0;
    if (!sizes.length && !hasTotal) return null;
    return {
      color: color,
      garment: String(c.garment || '').trim().slice(0, 12) || '上衣',
      sizes: sizes,
      totalQty: hasTotal ? totalQty : 0
    };
  }).filter(Boolean);
  const companyName = String(rawOrder.companyName || '').trim().slice(0, 30);
  const styleNumber = String(rawOrder.styleNumber || '').trim().slice(0, 30);
  if (!companyName && !styleNumber && !colors.length) return null;
  return { companyName: companyName, styleNumber: styleNumber, colors: colors };
}

// 一句话开工三段校验（与 aiService/draft.js 同义）：orders 为口述的多张新工单草稿，可为空数组。
// 兼容旧版模型输出（单个 order 对象）；返回 order 保留为 orders[0]，旧调用方零改动。
function validateSentencePlan(parsed) {
  if (!parsed || typeof parsed !== 'object') return { ok: false, reason: '不是对象' };
  const rawList = Array.isArray(parsed.orders)
    ? parsed.orders
    : ((parsed.order && typeof parsed.order === 'object') ? [parsed.order] : []);
  const orders = rawList.slice(0, MAX_ORDERS).map(_cleanOrder).filter(Boolean);
  const ticketsRes = validateTicketDrafts(parsed, orders.length);
  if (!orders.length && !ticketsRes.ok) return { ok: false, reason: '没有拆出有效的新工单或工票' };
  return {
    ok: true,
    orders: orders,
    order: orders.length ? orders[0] : null,
    tickets: ticketsRes.ok ? ticketsRes.tickets : []
  };
}

const GARMENT_OPTIONS = ['上衣', '裤子', '裙子', '外套', '其他'];

// 口述的新工单草稿 → order-edit 官方草稿对象（结构与 order-edit._persistDraft 完全一致）。
// companies: [{_id,name}]；templates: [{_id,templateName,processes}]；ticketProcesses: 工票里提到的工序（模板推荐用）。
// 返回 { draft, companyMatch, suggestedTemplateId, needs:{styleNumber,company,pendingQty} }
function buildOrderEditDraft(order, companies, templates, ticketProcesses) {
  const co = order || {};
  const companyList = (companies || []).map(c => ({ id: String(c._id || ''), name: String(c.name || '') })).filter(x => x.name);
  const cm = matchName(co.companyName, companyList.map(x => x.name));
  const companyIdx = companyList.findIndex(x => x.name === cm.value);
  const spoken = (ticketProcesses || []).filter(Boolean);

  const tplList = (templates || []).map(t => ({
    id: String(t._id || ''),
    name: String(t.templateName || ''),
    processes: (Array.isArray(t.processes) ? t.processes : [])
      .map(p => String(typeof p === 'string' ? p : (p && (p.name || p.processName)) || '')).filter(Boolean)
  }));
  let bestIdx = -1, bestScore = -1;
  tplList.forEach((t, i) => {
    if (!t.id) return;
    const score = spoken.length
      ? spoken.filter(s => t.processes.some(p => p === s || p.indexOf(s) >= 0 || s.indexOf(p) >= 0)).length
      : 0;
    if (score > bestScore) { bestScore = score; bestIdx = i; }
  });
  if (bestIdx < 0 && tplList.length) bestIdx = 0;

  const items = (co.colors || []).map(c => {
    // 拷贝后规整：单尺码 + 只给了总数 → 总数归入该尺码
    const sizes = (c.sizes || []).map(s => ({ size: String(s && s.size || ''), qty: Number(s && s.qty) || 0 }));
    if (sizes.length === 1 && !(sizes[0].qty > 0) && c.totalQty > 0) sizes[0].qty = c.totalQty;
    const filled = sizes.filter(s => s.qty > 0);
    const knownTotal = filled.reduce((s, x) => s + x.qty, 0);
    const quantity = sizes.length
      ? (knownTotal > 0 ? String(knownTotal) : '')
      : (c.totalQty > 0 ? String(c.totalQty) : '');
    const sizeMode = filled.length && filled.every(s => /^\d+$/.test(s.size)) ? 'number' : 'alpha';
    return {
      rid: 'p' + Math.random().toString(36).slice(2, 10),
      garment: GARMENT_OPTIONS.indexOf(c.garment || '上衣') >= 0 ? (c.garment || '上衣') : '上衣',
      garmentIndex: Math.max(0, GARMENT_OPTIONS.indexOf(c.garment || '上衣')),
      customGarment: '',
      color: String(c.color || ''),
      quantity: quantity,
      sizeConfig: sizes.length ? {
        mode: sizeMode,
        sizes: sizes.map(s => s.size),
        sizeQty: sizes.reduce((o, s) => { o[s.size] = s.qty > 0 ? s.qty : ''; return o; }, {})
      } : null,
      sizeWarning: '',
      sizeMatched: false,
      sizeHint: '',
      sizeSum: knownTotal
    };
  });
  const totalQuantity = items.reduce((s, it) => s + (Number(it.quantity) || 0), 0);
  // 极简开单（比如只说了款号）：没有颜色也留一行空白 item，老板在建单页直接补颜色/尺码
  if (!items.length) {
    items.push({
      rid: 'p' + Math.random().toString(36).slice(2, 10),
      garment: '上衣',
      garmentIndex: 0,
      customGarment: '',
      color: '',
      quantity: '',
      sizeConfig: null,
      sizeWarning: '',
      sizeMatched: false,
      sizeHint: '',
      sizeSum: 0
    });
  }

  return {
    draft: {
      savedAt: Date.now(),
      form: {
        styleNumber: String(co.styleNumber || ''),
        companyId: companyIdx >= 0 ? companyList[companyIdx].id : '',
        companyUnitPrice: '',
        templateId: bestIdx >= 0 ? tplList[bestIdx].id : '',
        items: items
      },
      companyIndex: companyIdx,
      companyName: companyIdx >= 0 ? companyList[companyIdx].name : String(co.companyName || ''),
      templateIndex: bestIdx,
      templateName: bestIdx >= 0 ? tplList[bestIdx].name : '',
      templateKeyword: '',
      imageList: [],
      totalQuantity: String(totalQuantity)
    },
    companyMatch: cm.match,
    suggestedTemplateId: bestIdx >= 0 ? tplList[bestIdx].id : '',
    needs: {
      styleNumber: !String(co.styleNumber || '').trim(),
      company: companyIdx < 0,
      pendingQty: items.some(it => it.quantity === '')
    }
  };
}

// 工票数量恰好等于某颜色全部已填尺码合计 → 自动生成分码明细 sizeDetails；否则 null
function buildTicketSizeDetails(ticket, orderColors) {
  const colors = Array.isArray(orderColors) ? orderColors : [];
  const color = String((ticket && ticket.color) || '').trim();
  if (!color) return null;
  const hit = colors.find(c => c && String(c.color || '') === color);
  if (!hit || !Array.isArray(hit.sizes) || !hit.sizes.length) return null;
  const known = hit.sizes.filter(s => s.qty > 0);
  if (!known.length) return null;
  const sum = known.reduce((s, x) => s + x.qty, 0);
  if (sum !== Number((ticket && ticket.quantity) || 0)) return null;
  const out = {};
  known.forEach(s => { out[s.size] = s.qty; });
  return out;
}

// 直连对话/拆票共用的出站请求（信封与 aiService 一致：{success, data|error}）
function directChatRequest(p, apiKey, body) {
  const merged = Object.assign({}, body);
  if (p.noThink || /dashscope\.aliyuncs\.com/i.test(p.baseUrl || '')) merged.enable_thinking = false;
  return new Promise(resolve => {
    try {
      wx.request({
        url: p.baseUrl.replace(/\/+$/, '') + '/chat/completions',
        method: 'POST',
        timeout: DIRECT_TIMEOUT_MS,
        header: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        data: merged,
        success: res => {
          const choice = res.data && res.data.choices && res.data.choices[0];
          const content = choice && choice.message && choice.message.content;
          if (res.statusCode === 200 && content) {
            resolve({ ok: true, content: content });
            return;
          }
          const apiMsg = res.data && res.data.error && res.data.error.message
            ? '：' + String(res.data.error.message).slice(0, 100) : '';
          if (res.statusCode === 429) resolve({ ok: false, error: '触发限流（429），Key 有效' + apiMsg + '。请等 1 分钟再试，或换有额度的模型' });
          else if (res.statusCode === 401 || res.statusCode === 403) resolve({ ok: false, error: 'Key 无效或未授权（' + res.statusCode + '）' + apiMsg });
          else if (res.statusCode === 404) resolve({ ok: false, error: '模型 id 无效（404）' + apiMsg });
          else resolve({ ok: false, error: 'HTTP ' + res.statusCode + apiMsg });
        },
        fail: err => {
          const s = String((err && err.errMsg) || err);
          if (/url not in domain list/i.test(s)) {
            resolve({ ok: false, error: '域名白名单未放行：① 开发者工具「详情→本地设置」勾选不校验合法域名；② 正式版在公众平台后台把接口域名加入 request 合法域名' });
          } else {
            resolve({ ok: false, error: /timeout/i.test(s) ? '请求超时' : '请求失败：' + s.slice(0, 120) });
          }
        }
      });
    } catch (e) { resolve({ ok: false, error: '请求构造异常' }); }
  });
}

// 直连·数据问答（insight/ask/anomaly 三模式）；返回信封与云函数版一致
function directChat(opts) {
  const o = opts || {};
  const provider = o.provider || providerOf(o.modelKey);
  const p = endpointOf(provider);
  if (!p || !o.apiKey || !o.modelKey) return Promise.resolve({ success: false, error: '直连未配置（缺 Key 或端点）' });
  const mode = ['insight', 'ask', 'anomaly'].indexOf(o.mode) >= 0 ? o.mode : 'insight';
  const dataJson = JSON.stringify(o.aggregates || {});
  const messages = [
    { role: 'system', content: REPORT_SYSTEM_PROMPT }
  ];
  // 直连模式的会话记忆：用本机最近对话拼上下文（云端模式则由 aiService 按 sessionId 读库）
  (Array.isArray(o.history) ? o.history : []).slice(-20).forEach(h => {
    if (h && (h.role === 'user' || h.role === 'assistant') && h.content) {
      messages.push({ role: h.role, content: String(h.content).slice(0, 1000) });
    }
  });
  messages.push({ role: 'user', content: buildReportUserPrompt(mode, o.month, dataJson, o.question) });
  return directChatRequest(p, o.apiKey, { model: o.modelKey, messages, temperature: 0.1, max_tokens: 1500, stream: false })
    .then(r => {
      if (!r.ok) return { success: false, error: r.error };
      if (mode === 'anomaly') {
        const parsed = extractJson(r.content);
        const cleaned = parsed ? validateAnomalies(parsed) : null;
        if (!cleaned || !cleaned.ok) return { success: false, error: 'AI 未能完成数据检查，请重试' };
        return { success: true, data: { anomalies: cleaned.anomalies, meta: { model: o.modelKey } } };
      }
      const text = String(r.content || '').trim().slice(0, 2000);
      if (!text) return { success: false, error: 'AI 返回为空，请重试' };
      return { success: true, data: { text: text, meta: { model: o.modelKey } } };
    });
}

// 直连·一句话拆票（对号入座仍在客户端 mapTicketsToContext）
function directParse(opts) {
  const o = opts || {};
  const provider = o.provider || providerOf(o.modelKey);
  const p = endpointOf(provider);
  if (!p || !o.apiKey || !o.modelKey) return Promise.resolve({ success: false, error: '直连未配置（缺 Key 或端点）' });
  const text = String(o.text || '').trim().slice(0, 300);
  if (!text) return Promise.resolve({ success: false, error: '没有输入内容' });
  const ctx = o.context || {};
  const pick = arr => (Array.isArray(arr) ? arr : []).slice(0, 100).map(x => String(x || '').slice(0, 20)).filter(Boolean);
  const contextJson = JSON.stringify({ workers: pick(ctx.workers), processes: pick(ctx.processes), colors: pick(ctx.colors) });
  const messages = [
    { role: 'system', content: PARSE_SYSTEM_PROMPT },
    { role: 'user', content: buildParseUserPrompt(text, contextJson) }
  ];
  return directChatRequest(p, o.apiKey, { model: o.modelKey, messages, temperature: 0.1, max_tokens: 1500, stream: false })
    .then(r => {
      if (!r.ok) return { success: false, error: r.error };
      const parsed = extractJson(r.content);
      const cleaned = parsed ? validateSentencePlan(parsed) : null;
      if (!cleaned || !cleaned.ok) return { success: false, error: 'AI 未能拆出有效内容，试着说得更明确些' };
      return { success: true, data: { order: cleaned.order, orders: cleaned.orders, tickets: cleaned.tickets, meta: { model: o.modelKey } } };
    });
}

// ===== AI 草稿 → 确认页 colorGroups 页面模型 =====
// 草稿在服务端/直连清洗环节已 schema 化；此处做映射 + 防御，空组丢弃，全空返回 null（页面回退规则引擎）
function aiDraftToColorGroups(draft) {
  const colors = draft && Array.isArray(draft.colors) ? draft.colors : [];
  const groups = [];
  colors.forEach(c => {
    const name = String((c && c.name) || '');
    const entries = (Array.isArray(c && c.sizes) ? c.sizes : [])
      .map(s => ({ name: String((s && s.name) || ''), qty: Number(s && s.qty) }))
      .filter(s => s.name && Number.isFinite(s.qty) && s.qty > 0);
    if (!entries.length) return;
    groups.push({
      key: 'c' + groups.length,
      name: name,
      entries: entries,
      total: entries.reduce((s, e) => s + e.qty, 0),
      pendingSizes: [],
      looseNumbers: []
    });
  });
  return groups.length ? groups : null;
}

module.exports = {
  slimOcrPayload, findOcrEntries, rawBoxOf, toSlimItems, dimsOfPayload,
  PROMPT_VERSION, SYSTEM_PROMPT, itemsToLines, buildUserPrompt, buildVisionUserPrompt,
  extractJson, normalizeSizeName, validateAndCleanDraft,
  DIRECT_ENDPOINTS, DIRECT_MODELS, PROVIDER_LABELS, groupModelsByProvider, validateDirectCfg, SAFE_MODEL_RE,
  getDirectLlmCfg, setDirectKey, setDirectModel, clearDirectLlmCfg,
  directModelLabel, providerOf, maskKey, directTestConnection, directExtract, endpointOf,
  getCustomProviders, saveCustomProvider, removeCustomProvider,
  REPORT_SYSTEM_PROMPT, FEATURE_CATALOG, ASK_ROUTING_HINT, buildReportUserPrompt, PARSE_SYSTEM_PROMPT, buildParseUserPrompt,
  validateAnomalies, validateTicketDrafts, validateSentencePlan, normalizeOrderRef, MAX_ORDERS, directChat, directParse,
  buildLocalChatHistory,
  buildOrderEditDraft, buildTicketSizeDetails, GARMENT_OPTIONS,
  fetchProviderModels, fetchServerModels, callAiService, slimReportAggregates, mergeRangeAggregates, buildRecentTickets, buildTodayChanges, matchName, mapTicketsToContext, formatAnomaliesText,
  fitAggregatesToBudget, AGGREGATES_BUDGET_CHARS, RECENT_TICKETS_MAX, ticketMonthKey, matchTicketMonth, orderMonthKey,
  buildOrdersBrief, ORDERS_BRIEF_MONTHS,
  fetchServerConfig, refreshAiConfig, getAiRuntime, getAiConfigSnapshot, getAiMode, setAiMode,
  chooseModelKey, getStoredModelKey, getStoredModelMeta, setStoredModelKey,
  getCustomModels, addCustomModels, removeCustomModel, clearDirectModelSelection,
  aiDraftToColorGroups
};
