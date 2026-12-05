// ===== Prompt 构建（纯模块，无 SDK 依赖，可离线单测）=====
// 输入统一为 slim 块 [{t:'文字', box:[left,top,right,bottom]}]（box 为 0-100 百分比，可能缺省）

// 提取规则与 utils/validate.js 的校验口径对齐：宁缺勿造，异常交给确认页人工核对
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

// 把 slim 块聚类成阅读顺序的文本行（按垂直中心聚类 + 行内按水平位置排序）。
// 坐标缺失过半时放弃几何聚类，按原顺序逐项输出（模型自行理解结构）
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

// ===== AI 工作台：报表解读 / 问一问 / 录错提醒（数据由客户端传入，模型只依据数据回答）=====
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
    return head + '\n\n用户的问题：' + String(question || '').slice(0, 200) + '\n请直接回答，引用具体数字。';
  }
  if (mode === 'anomaly') {
    return head + '\n\n' + REPORT_ANOMALY_HINT;
  }
  return head + '\n\n请生成一段 200 字以内的本月解读：工资总额与人均、值得注意的异常、建议关注的工序。';
}

// ===== AI 工作台：一句话开工（双段：新工单草稿 + 工票，order 可为 null）=====
const PARSE_SYSTEM_PROMPT = [
  '你是制衣车间的记工/开单助手。老板会说一段话，可能包含：① 新工单信息（公司、款号、颜色、各颜色的尺码和数量）；② 工票（某工人做了某工序、数量、单价）。也可能只包含其中一种。',
  '给你名单：工人名单、工序列表、颜色列表。工票的 workerName/processName 优先用名单原文写法（按读音或叫法就近匹配，如"三"匹配"张三"），名单里没有的原样填入由人工修正。',
  '只输出一个 JSON 对象：{"order":{...}|null,"tickets":[...]}。',
  'order 仅当老板描述了新工单（提到公司/款号/颜色尺码结构，或明说"新建工单/开个单"）时输出，否则必须是 null。结构：',
  '"order":{"companyName":"公司名","styleNumber":"款号","colors":[{"color":"颜色","garment":"上衣","sizes":[{"size":"尺码","qty":0}],"totalQty":0}]}。',
  'order 规则：老板说"新建工单/开个单/新单"，或提到公司/款号/颜色等任一开单要素，就输出 order——哪怕只提到其中一项（比如只说了款号，其他老板说自己填），此时没提到的字段留空、colors 给空数组；提到颜色时按老板原话列出，数量没说 qty 填 0，只给总数填 totalQty，没提 garment 填"上衣"；纯工票（没提任何开单要素）时 order 必须是 null。颜色列表仅用于工票颜色的就近匹配。',
  'tickets 规则：没提单价 unitPrice 填 0；没提颜色 color 填空字符串；quantity 是正整数；只拆老板明说的内容，严禁编造。',
  '不要任何解释文字。'
].join('\n');

function buildParseUserPrompt(text, contextJson) {
  return '名单：' + contextJson + '\n\n老板说的话：' + String(text || '').slice(0, 300) + '\n请拆成结果，只输出 JSON。';
}

// 会话历史行（DB 里按时间倒序取回的最近 20 条）→ messages 片段（正序）
function buildChatHistoryMessages(rows) {
  const out = [];
  (Array.isArray(rows) ? rows.slice(-20) : []).forEach(r => {
    if (!r || typeof r !== 'object') return;
    if (r.user) out.push({ role: 'user', content: String(r.user).slice(0, 500) });
    if (r.assistant) out.push({ role: 'assistant', content: String(r.assistant).slice(0, 1000) });
  });
  return out;
}

module.exports = { SYSTEM_PROMPT, itemsToLines, buildUserPrompt, buildVisionUserPrompt, REPORT_SYSTEM_PROMPT, buildReportUserPrompt, PARSE_SYSTEM_PROMPT, buildParseUserPrompt, buildChatHistoryMessages };
