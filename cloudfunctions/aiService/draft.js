// ===== 草稿纯函数：JSON 提取 / 校验清洗 / 尺码规范化 / 评测比对 / OCR 压缩 =====
// 无 SDK 依赖，可被 scripts/test-ai-draft.js 离线单测直接 require。
// OCR 压缩部分与 utils/ocr-ai.js 是跨端镜像实现（小程序打包不含 cloudfunctions/），
// 两端行为一致性由 test-ai-draft.js 用同一份夹具交叉断言锁定，改动必须两端同步。

// prompt 版本：改动 prompt.js 提示词时递增，评测报告与配对日志据此区分效果
// 5：一句话开工改为多单（order → orders 数组 + orderRef 归属），PARSE_SYSTEM_PROMPT 语义变更
const PROMPT_VERSION = 5;

// 会话 id 格式（前端生成：s + 时间戳36进制 + 随机段）
const CHAT_SESSION_RE = /^s[a-z0-9]{6,32}$/;
function isValidSessionId(sid) {
  return CHAT_SESSION_RE.test(String(sid || ''));
}

// 从 LLM 返回文本里抠出第一个可解析的 JSON 对象（兼容 ```json 围栏、前后闲话）
function extractJson(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  if (start < 0) return null;
  const end = s.lastIndexOf('}');
  if (end <= start) return null;
  // 从最后一个 '}' 起逐级缩短候选串尝试解析（模型偶尔在 JSON 后补说明文字）
  for (let cut = end; cut > start; cut--) {
    if (s.charAt(cut) !== '}') continue;
    try { return JSON.parse(s.slice(start, cut + 1)); } catch (e) { /* 试更短前缀 */ }
  }
  return null;
}

// 尺码名规范化：字母尺码对齐页面 normalizeSizeToken（S/M/L/XL/2XL…5XL，XXL→2XL）；
// 数字尺码（110 等）与其他文本尺码（均码/F）原样保留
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
    if (seenColors[name]) return; // 同名颜色组只保留第一组
    seenColors[name] = true;
    const sizes = [];
    const seenSizes = {};
    (Array.isArray(c.sizes) ? c.sizes : []).slice(0, MAX_SIZES).forEach(s => {
      if (!s || typeof s !== 'object') return;
      const n = normalizeSizeName(s.name);
      const qty = Number(s.qty);
      if (!n) return;
      if (!Number.isInteger(qty) || qty <= 0 || qty > 1e6) return; // 数量必须是正整数
      if (seenSizes[n]) return;                                    // 同尺码重复只保留第一条
      seenSizes[n] = true;
      sizes.push({ name: n, qty });
    });
    draft.colors.push({ name, sizes });
  });
  // 至少要有一样有效产出，否则视为"AI 没读懂"，让客户端回退规则引擎
  const hasSizes = draft.colors.some(c => c.sizes.length > 0);
  const hasScalar = !!(draft.companyName || draft.styleNumber || draft.totalQuantity > 0 || draft.companyUnitPrice > 0);
  if (!hasSizes && !hasScalar) return { ok: false, reason: '未提取到有效数据' };
  return { ok: true, draft };
}

// 评测比对：actual 与人工核对的 expected 逐字段比对。
// 期望值缺省（空串/0）的字段不计分——人工答案只需核对关注项
function draftDiff(expected, actual) {
  const e = expected || {}, a = actual || {};
  const r = {
    scalars: { hit: 0, total: 0, miss: [] },
    colors: { hit: 0, total: 0, miss: [], extra: [] },
    sizes: { hit: 0, total: 0, miss: [], extra: [], wrongQty: [] },
    exact: false
  };
  const strEq = (x, y) => String(x == null ? '' : x).trim() === String(y == null ? '' : y).trim();
  const numEq = (x, y) => Number(x || 0) === Number(y || 0);
  [['companyName', strEq], ['styleNumber', strEq], ['totalQuantity', numEq], ['companyUnitPrice', numEq]].forEach(pair => {
    const f = pair[0], eq = pair[1];
    const ev = e[f];
    const meaningful = typeof ev === 'number' ? ev > 0 : String(ev == null ? '' : ev).trim() !== '';
    if (!meaningful) return;
    r.scalars.total++;
    if (eq(ev, a[f])) r.scalars.hit++; else r.scalars.miss.push(f);
  });

  const keyOf = n => String(n || '').trim() || '未分色';
  const eColors = {}, aColors = {};
  (e.colors || []).forEach(c => { eColors[keyOf(c && c.name)] = c || {}; });
  (a.colors || []).forEach(c => { aColors[keyOf(c && c.name)] = c || {}; });
  Object.keys(eColors).forEach(n => {
    if (aColors[n]) r.colors.hit++; else r.colors.miss.push(n);
  });
  Object.keys(aColors).forEach(n => { if (!eColors[n]) r.colors.extra.push(n); });
  r.colors.total = Object.keys(eColors).length;

  Object.keys(eColors).forEach(n => {
    const ec = eColors[n], ac = aColors[n];
    if (!ac) return;
    const aMap = {};
    (ac.sizes || []).forEach(s => { if (s && s.name) aMap[s.name] = s.qty; });
    (ec.sizes || []).forEach(s => {
      if (!s || !s.name) return;
      r.sizes.total++;
      if (!(s.name in aMap)) r.sizes.miss.push(n + '/' + s.name);
      else if (Number(aMap[s.name]) !== Number(s.qty)) r.sizes.wrongQty.push(n + '/' + s.name + '(' + aMap[s.name] + '≠' + s.qty + ')');
      else r.sizes.hit++;
    });
    (ac.sizes || []).forEach(s => {
      if (s && s.name && !(ec.sizes || []).some(x => x && x.name === s.name)) r.sizes.extra.push(n + '/' + s.name);
    });
  });

  r.exact = r.scalars.miss.length === 0 && r.colors.miss.length === 0 && r.colors.extra.length === 0
    && r.sizes.miss.length === 0 && r.sizes.extra.length === 0 && r.sizes.wrongQty.length === 0
    && r.sizes.total > 0;
  return r;
}

// ===== OCR 原始返回 → slim 块（与 utils/ocr-ai.js 镜像，行为由交叉测试锁定）=====
const SLIM_MAX_ITEMS = 400;
const SLIM_MAX_TEXT = 120;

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

// 任意 OCR 厂商返回 → { items: [{t, box?}] }（云端 benchmark 用；客户端镜像为 slimOcrPayload）
function payloadToSlim(data, dimsPrefer) {
  return { items: toSlimItems(findOcrEntries(data, [], 0), dimsOfPayload(data) || dimsPrefer || null) };
}

// 从生产订单倒推"标准答案"（自动评测用）：订单是人工确认过的数据，直接当 expected。
// 同一颜色跨多件 garment 时合并为一组，同尺码数量相加（AI 草稿里一个颜色只有一份尺码表）；
// sizeQty 缺失/非法的项剔除
function orderToExpected(order, companyName) {
  const items = Array.isArray(order && order.items) ? order.items : [];
  const byColor = {};
  const colorOrder = [];
  items.forEach(it => {
    const sq = it && it.sizeConfig && it.sizeConfig.sizeQty;
    if (!sq || typeof sq !== 'object') return;
    const name = String(it.color || '');
    if (!byColor[name]) { byColor[name] = {}; colorOrder.push(name); }
    Object.keys(sq).forEach(sz => {
      const qty = Number(sq[sz]);
      if (!sz || !Number.isFinite(qty) || qty <= 0) return;
      const key = String(sz);
      byColor[name][key] = (byColor[name][key] || 0) + qty;
    });
  });
  return {
    companyName: String(companyName || ''),
    styleNumber: String((order && order.styleNumber) || ''),
    totalQuantity: Number((order && order.totalQuantity) || 0),
    companyUnitPrice: Number((order && order.companyUnitPrice) || 0),
    colors: colorOrder.map(n => ({
      name: n,
      sizes: Object.keys(byColor[n]).map(sz => ({ name: sz, qty: byColor[n][sz] }))
    })).filter(c => c.sizes.length > 0)
  };
}

// ===== AI 工作台 schema 校验 =====
const MAX_ANOMALIES = 10;

// 录错提醒：LLM 输出的异常清单校验清洗（入参为已解析的对象）
function validateAnomalies(parsed) {
  if (!parsed || typeof parsed !== 'object') return { ok: false, reason: '不是对象' };
  const arr = Array.isArray(parsed.anomalies) ? parsed.anomalies : [];
  const out = [];
  arr.slice(0, MAX_ANOMALIES).forEach(a => {
    if (!a || typeof a !== 'object') return;
    const who = String(a.who || '').trim().slice(0, 20);
    const issue = String(a.issue || '').trim().slice(0, 100);
    if (!who || !issue) return;
    const severity = ['high', 'medium', 'low'].indexOf(a.severity) >= 0 ? a.severity : 'medium';
    out.push({ who: who, where: String(a.where || '').trim().slice(0, 30), issue: issue, severity: severity });
  });
  return { ok: true, anomalies: out };
}

const MAX_TICKETS = 30;
// 一句话最多拆几张开新单：单张 order 序列化约 150~200 字符，5 张也远低于提示词与 payload 上限
const MAX_ORDERS = 5;

// orderRef 归一化：只有落在 [0, orderCount) 的整数才算有效归属，其余一律 null（由人工在确认页选）
// 注意：orderCount=0（纯工票，没有新单）时恒为 null，调用方不得据此推断归属。
function normalizeOrderRef(v, orderCount) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n >= orderCount) return null;
  return n;
}

// 一句话拆票：LLM 草稿校验清洗（数量必须是正整数；单价非法归 0，由确认页标红必填）
// orderCount：本次一起拆出的新单数量，用于校验 orderRef 越界（缺省 0 → 全部置 null）
function validateTicketDrafts(parsed, orderCount) {
  if (!parsed || typeof parsed !== 'object') return { ok: false, reason: '不是对象' };
  const count = Number.isInteger(orderCount) && orderCount > 0 ? orderCount : 0;
  const arr = Array.isArray(parsed.tickets) ? parsed.tickets : [];
  const out = [];
  arr.slice(0, MAX_TICKETS).forEach(t => {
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

// 录错清单 → 聊天气泡文本（与 utils/ocr-ai.js 的 formatAnomaliesText 逐字一致，测试锁定）
function formatAnomaliesText(anomalies) {
  const list = Array.isArray(anomalies) ? anomalies : [];
  if (!list.length) return '✅ 本月数据检查完毕，没有发现明显可疑的地方。';
  const lines = list.map((a, i) =>
    (i + 1) + '. ' + String(a && a.who || '') + (a && a.where ? '（' + a.where + '）' : '') + '：'
    + String(a && a.issue || '') + ' [' + (a.severity === 'high' ? '高' : a.severity === 'low' ? '低' : '中') + ']'
  );
  return '⚠ 发现 ' + list.length + ' 处可疑，仅供人工核对：\n' + lines.join('\n');
}

// 客户端送来的本机对话气泡 → 上下文（纯函数）：只放行 user/assistant，单条截断、最多 20 条
function sanitizeClientHistory(history) {
  const out = [];
  (Array.isArray(history) ? history : []).slice(-20).forEach(h => {
    if (!h || typeof h !== 'object') return;
    const role = h.role === 'user' ? 'user' : (h.role === 'assistant' ? 'assistant' : '');
    const content = String(h.content || '').trim();
    if (!role || !content) return;
    out.push({ role: role, content: content.slice(0, 1000) });
  });
  return out;
}

// 单张新工单草稿清洗：无效颜色行剔除；只要提到公司/款号/颜色任一开单要素就保留
// （哪怕只说了款号，其他字段老板自己在确认页补）。返回 null 表示这张单整张无效。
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
    if (!sizes.length && !hasTotal) return null; // 无效颜色行剔除（无尺码也无总数）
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

// 一句话开工：三段校验（orders 为"口述的多张新工单草稿"，可为空数组；tickets 规则同上）
// 兼容旧版模型输出：模型仍返回单个 order 对象时，当作只有一张单处理。
// 返回 order 字段保留为 orders[0]（旧调用方零改动），orders 为新字段。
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

module.exports = {
  PROMPT_VERSION, isValidSessionId, formatAnomaliesText, sanitizeClientHistory, extractJson, normalizeSizeName, validateAndCleanDraft, draftDiff, orderToExpected, validateAnomalies, validateTicketDrafts, validateSentencePlan, normalizeOrderRef, MAX_ORDERS,
  SLIM_MAX_ITEMS, SLIM_MAX_TEXT, findOcrEntries, rawBoxOf, toSlimItems, dimsOfPayload, payloadToSlim
};
