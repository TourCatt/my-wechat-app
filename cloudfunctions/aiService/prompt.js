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
// 下面两个常量是 utils/ocr-ai.js 里同名常量的逐字副本（云端与直连两条路径各用一份，
// 客户端没机会把常量传进云函数再替换）。改一边必须改另一边，
// scripts/test-ai-report.js 的 T6h/T7 会逐字比对，不一致直接红。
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

// ===== AI 工作台：一句话开工（双段：新工单草稿 + 工票，order 可为 null）=====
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

module.exports = { SYSTEM_PROMPT, itemsToLines, buildUserPrompt, buildVisionUserPrompt, REPORT_SYSTEM_PROMPT, FEATURE_CATALOG, ASK_ROUTING_HINT, buildReportUserPrompt, PARSE_SYSTEM_PROMPT, buildParseUserPrompt, buildChatHistoryMessages };
