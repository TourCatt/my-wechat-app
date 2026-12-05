// 云函数 aiService：AI 能力统一入口。
// 数据库纪律：业务路径（extract/getConfig）从不读写数据库——数据由客户端传入、结果返回展示；
// 唯一例外 autoBenchmark 只读 production_orders/companies 两表做自动评测（人工确认过的订单数据即标准答案），
// 且仅限云端测试面板手动触发 + ADMIN_OPENIDS 白名单。
//
// 部署/运维（详见同目录 部署说明.md）：
//   1. 开发者工具右键本目录 →「上传并部署：云端安装依赖」
//   2. 云开发控制台 → 云函数 → aiService → 配置 → 环境变量：
//        LLM_API_KEY_ZHIPU   = 智谱开放平台(bigmodel.cn)的 API Key（必配，默认模型依赖它）
//        LLM_API_KEY_DEEPSEEK = DeepSeek 平台的 API Key（选配）
//   3. 总开关 AI_ENABLED 默认 false：客户端拉到 false 时云函数路径走原规则引擎，对线上零影响；
//      自测/灰度时改为 true 重新部署本函数即全局生效，出问题改回 false 重新部署即全局回退，
//      全程无需发小程序版本（与 ocrRecognize 的 ROTATE_ENABLED 同一套止血模式）
//      注意：客户端「本机 Key 直连」模式不经过本函数，不受此开关控制（用户在客户端设置里自行管理）
//   4. 准确率评测：开发者工具对准本函数点「云端测试」，发送 {action:'benchmark', fileIDs:[...], expected:[...]}

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const axios = require('axios')
const db = cloud.database()
const { PROVIDERS, DEFAULT_MODEL, listModels, resolveModel, resolveDynamic, getProviders, envWithDbKeys } = require('./models.js')
const { PROMPT_VERSION, isValidSessionId, extractJson, validateAndCleanDraft, draftDiff, payloadToSlim, orderToExpected, validateAnomalies, validateTicketDrafts, validateSentencePlan, formatAnomaliesText, sanitizeClientHistory } = require('./draft.js')
const { SYSTEM_PROMPT, itemsToLines, buildUserPrompt, buildVisionUserPrompt, REPORT_SYSTEM_PROMPT, buildReportUserPrompt, PARSE_SYSTEM_PROMPT, buildParseUserPrompt, buildChatHistoryMessages } = require('./prompt.js')

// ★ 远程止血总开关：控制所有 AI 能力（拍照解析/工作台）。当前已启用；
//   紧急全局回滚：改回 false 重新部署本函数即可，客户端自动回退规则引擎，无需发小程序版本
const AI_ENABLED = true

// 评测白名单：与 dataService 等函数同一约定（空数组 = 不限制，便于开发者工具「云端测试」直接调用）
const ADMIN_OPENIDS = []

// 出站超时必须小于本函数 timeout(60s)，客户端另有 45s 兜底
const LLM_TIMEOUT_MS = 20000
const LIST_MODELS_TIMEOUT_MS = 10000
const MAX_FILEIDS = 20
const MAX_EXPECTED = 20

function msg(e) {
  return String((e && (e.errMsg || e.message)) || e || '').slice(0, 300)
}

function getOpenid() {
  try {
    const ctx = cloud.getWXContext()
    return String((ctx && ctx.OPENID) || '')
  } catch (e) { return '' }
}

function isAdmin(openid) {
  return ADMIN_OPENIDS.length === 0 || ADMIN_OPENIDS.indexOf(openid) >= 0
}

// ===== 云端钥匙串：Key 存 app_config 集合（客户端禁读禁写），服务端读写、按次合并进环境 =====
const KEYS_DOC_ID = 'llm_keys'

async function loadDbKeys() {
  try {
    const r = await db.collection('app_config').doc(KEYS_DOC_ID).get()
    return (r && r.data) || null
  } catch (e) { return null } // 集合/文档不存在 = 还没配过
}

// 服务端已配置的 Key 的"存在性"标记（只报有没有，绝不回传 Key 本体）
function serverKeyFlags(dbKeys) {
  const p = (dbKeys && dbKeys.providers) || {}
  const flags = {}
  Object.keys(PROVIDERS).forEach(k => { flags[k] = !!String(p[k] || '').trim() })
  flags.custom = !!(dbKeys && dbKeys.custom && dbKeys.custom.baseUrl && dbKeys.custom.apiKey)
  return flags
}

// 云端钥匙串保存（仅管理员）：写 app_config；之后每次调用的模型解析都会合并这些 Key
// ★ 合并写入：本次留空的 Key 一律保留库里的原值。
//   此前是"整文档覆盖"，而客户端保存成功后会清空三个输入框（ai-hub.js saveCloudKeys），
//   于是"只想改一家的 Key"时，另外两家会被写成不存在 —— 团队统一模型随之集体不可用。
async function handleSaveKeys(evt) {
  const openid = getOpenid()
  if (!isAdmin(openid)) {
    return { success: false, error: '无权限：不在管理员名单（ADMIN_OPENIDS）' }
  }
  // 先读旧文档做底稿；文档不存在时 loadDbKeys 返回 null，等价于空底稿
  const existing = await loadDbKeys()
  const providers = Object.assign({}, (existing && existing.providers) || {})
  const keys = evt.keys || {}
  const touched = []
  Object.keys(PROVIDERS).forEach(p => {
    const v = String(keys[p] || '').trim()
    if (!v) return // 留空 = 本次不改动这一家，保留原值
    if (!/^[!-~]{16,200}$/.test(v)) throw new Error(p + ' 的 Key 格式不合法（16 位以上可打印字符）')
    providers[p] = v
    touched.push(p)
  })
  // custom 同理：只有本次真的传了合法内容才覆盖，否则沿用旧值（客户端从不下发 custom，
  // 旧版每次都把它写成 null，等于只要有任意一家 Key 被保存，自定义供应商就没了）
  let custom = (existing && existing.custom) || null
  if (keys.custom && typeof keys.custom === 'object') {
    const name = String(keys.custom.name || '自定义').slice(0, 20)
    const baseUrl = String(keys.custom.baseUrl || '').trim().replace(/\/+$/, '')
    const apiKey = String(keys.custom.apiKey || '').trim()
    if (baseUrl || apiKey) {
      if (!/^https:\/\/[^\s]{1,200}$/.test(baseUrl)) throw new Error('自定义 Base URL 必须以 https:// 开头')
      if (!/^[!-~]{16,200}$/.test(apiKey)) throw new Error('自定义 Key 格式不合法')
      custom = { name: name, baseUrl: baseUrl, apiKey: apiKey }
      touched.push('custom')
    }
  }
  // touched 为空 = 本次一个字都没填（全是空串）：报错，而不是把库里的旧 Key 覆盖成空
  if (!touched.length) {
    return { success: false, error: '没有可保存的内容（至少填一个 Key）' }
  }
  const payload = { providers: providers, custom: custom, updatedAt: Date.now() }
  try {
    try { await db.createCollection('app_config') } catch (e) { /* 已存在则忽略 */ }
    await db.collection('app_config').doc(KEYS_DOC_ID).set({ data: payload })
  } catch (e) {
    console.error('[aiService] saveKeys 写入失败', msg(e))
    return { success: false, error: '保存失败：' + msg(e) }
  }
  console.log('[aiService] saveKeys ok', 'touched=' + touched.join(','), 'total=' + Object.keys(providers).join(','), custom ? '+custom' : '')
  return { success: true, data: { providers: Object.keys(providers), hasCustom: !!custom } }
}

// 可用列表里的默认模型；默认模型没配密钥时退而取第一个可用的
function availableDefault(env) {
  const models = listModels(env)
  if (models.some(m => m.key === DEFAULT_MODEL)) return DEFAULT_MODEL
  return models.length ? models[0].key : ''
}

exports.main = async (event) => {
  const evt = event || {}
  const action = String(evt.action || '')
  try {
    // 云端钥匙串：每次调用把 DB 里保存的 Key 合并进环境（DB 优先，env 兜底），全程只在本函数内使用
    const dbKeys = await loadDbKeys()
    const env = envWithDbKeys(process.env, dbKeys)
    // 团队统一模型（管理员设置）：getConfig 下发给所有客户端
    const choice = await loadModelChoice()
    const groupModel = (choice && choice.modelKey)
      ? { modelKey: choice.modelKey, provider: String(choice.provider || ''), vision: !!choice.vision }
      : null
    if (evt.getConfig) {
      const providers = getProviders(env)
      return {
        success: true,
        config: {
          aiEnabled: AI_ENABLED,
          promptVersion: PROMPT_VERSION,
          models: listModels(env),
          defaultModel: availableDefault(env),
          // 云函数模式的自定义供应商位（控制台环境变量或云端钥匙串配置后下发）
          customProvider: providers.custom ? { name: providers.custom.name, baseUrl: providers.custom.baseUrl } : null,
          // 服务端已配置 Key 的"存在性"标记 + 当前用户是否管理员（客户端据此显示管理入口）
          serverKeys: serverKeyFlags(dbKeys),
          isAdmin: isAdmin(getOpenid()),
          // 紧急回滚（AI_ENABLED=false）时不下发团队统一模型：客户端自动回退本机/规则引擎
          groupModel: AI_ENABLED ? groupModel : null
        }
      }
    }
    if (action === 'extract') return await handleExtract(evt, env)
    if (action === 'benchmark') return await handleBenchmark(evt, env)
    // 云函数模式下客户端没有 Key，由服务端代拉服务商的可用模型清单（GET /models）
    if (action === 'listProviderModels') return await handleListProviderModels(evt, env)
    // 自动评测：从最近的订单照片倒推标准答案（订单=人工确认过的数据），只读 production_orders/companies
    if (action === 'autoBenchmark') return await handleAutoBenchmark(evt, env)
    if (action === 'reportInsight') return await handleReportInsight(evt, env)
    if (action === 'parseSentence') return await handleParseSentence(evt, env)
    // 云端钥匙串保存（仅管理员）：Key 存 app_config，客户端禁读写
    if (action === 'saveKeys') return await handleSaveKeys(evt)
    // 团队统一模型（仅管理员）：存 app_config，全员自动跟随
    if (action === 'saveModelChoice') return await handleSaveModelChoice(evt, env)
    // 连通测试的"真打一发"：验证当前模型名在该服务商真实可用（404/401/429 当场暴露）
    if (action === 'ping') return await handlePing(evt, env)
    return { success: false, error: '未知 action：' + action.slice(0, 40) }
  } catch (e) {
    console.error('[aiService] 未捕获异常', action, msg(e))
    return { success: false, error: 'AI 服务异常：' + msg(e) }
  }
}

// ===== 团队统一模型（仅管理员）：存 app_config，全员 getConfig 下发、自动跟随 =====
async function loadModelChoice() {
  try {
    const r = await db.collection('app_config').doc('model_choice').get()
    return (r && r.data) || null
  } catch (e) { return null }
}

async function handleSaveModelChoice(evt, env) {
  if (!isAdmin(getOpenid())) {
    return { success: false, error: '无权限：不在管理员名单（ADMIN_OPENIDS）' }
  }
  if (evt.clear) {
    try {
      await db.collection('app_config').doc('model_choice').set({ data: { cleared: true, updatedAt: Date.now() } })
    } catch (e) {
      return { success: false, error: '清除失败：' + msg(e) }
    }
    return { success: true, data: { cleared: true } }
  }
  const resolved = resolveForAction(evt, env)
  if (!resolved.ok) return { success: false, error: resolved.reason }
  const data = { modelKey: resolved.key, provider: resolved.provider, vision: !!evt.vision, updatedAt: Date.now() }
  try {
    try { await db.createCollection('app_config') } catch (e) { /* 已存在则忽略 */ }
    await db.collection('app_config').doc('model_choice').set({ data: data })
  } catch (e) {
    console.error('[aiService] saveModelChoice 写入失败', msg(e))
    return { success: false, error: '保存失败：' + msg(e) }
  }
  console.log('[aiService] saveModelChoice ok', resolved.key)
  return { success: true, data: { groupModel: { modelKey: data.modelKey, provider: data.provider, vision: data.vision } } }
}

// ===== 连通测试的真打一发：用当前模型发一条极短消息，模型名/Key/额度问题当场暴露 =====
async function handlePing(evt, env) {
  if (!isAdmin(getOpenid())) {
    return { success: false, error: '无权限：不在管理员名单（ADMIN_OPENIDS）' }
  }
  const resolved = resolveForAction(evt, env)
  if (!resolved.ok) return { success: false, error: resolved.reason }
  const t0 = Date.now()
  let answer
  try {
    answer = await callLlmWithMessages(resolved, [{ role: 'user', content: '请只回复两个字：正常' }])
  } catch (e) {
    console.error('[aiService] ping 失败', resolved.key, msg(e))
    return { success: false, error: friendlyLlmError(e, resolved) || ('AI 调用失败：' + msg(e)) }
  }
  return {
    success: true,
    data: { model: resolved.key, provider: resolved.provider, ms: Date.now() - t0, reply: String(answer || '').slice(0, 20) }
  }
}

// ===== 拍照单据解析：OCR 结果（或图片链接）→ 结构化草稿 =====
async function handleExtract(evt, env) {
  if (!AI_ENABLED) return { success: false, error: 'AI 解析未开启（服务端开关关闭）' }
  // 模型解析：客户端带 provider 时按"服务商+模型id"动态解析（支持"获取可用模型"自选的任意模型）；
  // 否则按注册表白名单解析（兼容旧客户端）
  const provider = String(evt.provider || '').trim()
  const resolved = provider
    ? resolveDynamic(provider, evt.modelKey, env, evt.vision)
    : resolveModel(evt.modelKey, env)
  if (!resolved.ok) return { success: false, error: resolved.reason }

  // 文本模式：客户端压好的 slim 块；视觉模式：临时图片链接。二者必居其一
  const slim = normalizeSlimInput(evt.ocr)
  const imageUrl = String(evt.imageUrl || '')
  if (imageUrl && !/^https:\/\/.{1,800}$/.test(imageUrl)) {
    return { success: false, error: 'imageUrl 不合法' }
  }
  const fileID = String(evt.fileID || '')
  if (fileID && !/^cloud:\/\/.{1,500}$/.test(fileID)) {
    return { success: false, error: 'fileID 不合法' }
  }
  if (!slim.length && !imageUrl) {
    return { success: false, error: '没有可解析的内容（缺 ocr 与 imageUrl）' }
  }

  const t0 = Date.now()
  let answer
  try {
    answer = await callLlm(resolved, slim, imageUrl)
  } catch (e) {
    console.error('[aiService] LLM 调用失败', resolved.key, msg(e))
    const friendly = friendlyLlmError(e, resolved)
    return { success: false, error: friendly || ('AI 调用失败：' + msg(e)) }
  }
  const parsed = extractJson(answer)
  const cleaned = parsed ? validateAndCleanDraft(parsed) : null
  if (!cleaned || !cleaned.ok) {
    console.warn('[aiService] extract 输出不可用', resolved.key, String(answer || '').slice(0, 120))
    return { success: false, error: 'AI 未能提取出有效单据信息' }
  }
  console.log('[aiService] extract ok', resolved.key, (Date.now() - t0) + 'ms',
    'colors=' + cleaned.draft.colors.length, 'fileID=' + (fileID || '-').slice(0, 64))
  return {
    success: true,
    data: {
      draft: cleaned.draft,
      meta: { model: resolved.key, promptVersion: PROMPT_VERSION, ms: Date.now() - t0 }
    }
  }
}

// 入参防御：slim 块数量/长度/数值全部钳制，超限部分直接丢弃
function normalizeSlimInput(ocr) {
  const items = ocr && Array.isArray(ocr.items) ? ocr.items : []
  return items.slice(0, 400).map(it => {
    const t = String((it && it.t) || '').slice(0, 120)
    const b = it && Array.isArray(it.box) && it.box.length === 4 ? it.box.map(Number) : null
    const box = b && b.every(n => Number.isFinite(n)) ? b.map(n => Math.round(n * 100) / 100) : null
    return box ? { t, box } : { t }
  }).filter(it => it.t.trim())
}

async function callLlmWithMessages(resolved, messages) {
  const body = { model: resolved.model, messages, temperature: 0.1, max_tokens: 1500, stream: false }
  // 阿里云：关闭思考模式（qwen3 系默认先长篇推理，单据解析要快；不支持思考的模型会忽略该参数）
  if (resolved.provider === 'aliyun') body.enable_thinking = false
  const resp = await axios.post(
    resolved.baseUrl.replace(/\/+$/, '') + '/chat/completions',
    body,
    {
      timeout: LLM_TIMEOUT_MS,
      headers: { Authorization: 'Bearer ' + resolved.apiKey, 'Content-Type': 'application/json' }
    }
  )
  const choice = resp.data && resp.data.choices && resp.data.choices[0]
  const content = choice && choice.message && choice.message.content
  if (!content) throw new Error('模型返回为空')
  return content
}

async function callLlm(resolved, slim, imageUrl) {
  const messages = [{ role: 'system', content: SYSTEM_PROMPT }]
  if (resolved.vision) {
    if (!imageUrl) throw new Error('视觉模型需要 imageUrl')
    messages.push({
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: imageUrl } },
        { type: 'text', text: buildVisionUserPrompt() }
      ]
    })
  } else {
    messages.push({ role: 'user', content: buildUserPrompt(itemsToLines(slim)) })
  }
  return callLlmWithMessages(resolved, messages)
}

// 常见 LLM 接口错误 → 用户能看懂的中文；带上出问题的模型名与服务商原话，远程可定位
function friendlyLlmError(e, resolved) {
  const s = msg(e)
  const status = e && e.response && e.response.status
  const apiMsg = e && e.response && e.response.data && e.response.data.error && e.response.data.error.message
    ? '：' + String(e.response.data.error.message).slice(0, 120) : ''
  const modelTxt = resolved ? '「' + resolved.provider + ' · ' + resolved.model + '」' : ''
  if (status === 401 || status === 403 || /api ?key|unauthorized|invalid.*key|token/i.test(s)) {
    return 'AI 服务密钥无效或未授权（' + modelTxt + '请检查该服务商的 Key）' + apiMsg
  }
  if (status === 429 || /quota|rate|limit|频率|余额|欠费/i.test(s)) {
    return 'AI 调用达到限额（429），Key 有效' + apiMsg + '。请稍后再试，或换有额度的模型'
  }
  if (/timeout|ETIME|超时/i.test(s)) {
    return 'AI 解析超时，请重试（' + modelTxt + '）'
  }
  if (status === 404 || /model.*not|不存在|not found/i.test(s)) {
    return '模型 ' + modelTxt + ' 在该服务商不存在或未开通（404）' + apiMsg + '。去 AI 工作台用「获取可用模型」改选一个'
  }
  return modelTxt ? ('调用失败（' + modelTxt + '）：' + s) : ''
}

// ===== 云函数模式代拉服务商可用模型清单（客户端没有 Key，这里用环境变量里的 Key 代拉）=====
async function handleListProviderModels(evt, env) {
  const provider = String(evt.provider || '').trim()
  const p = getProviders(env)[provider]
  const apiKey = p ? String(env[p.keyEnv] || '').trim() : ''
  if (!p || !apiKey) {
    return { success: false, error: '该服务商未配置密钥（缺少环境变量 ' + (p ? p.keyEnv : provider) + '）' }
  }
  try {
    const resp = await axios.get(p.baseUrl.replace(/\/+$/, '') + '/models', {
      timeout: LIST_MODELS_TIMEOUT_MS,
      headers: { Authorization: 'Bearer ' + apiKey }
    })
    const arr = resp.data && Array.isArray(resp.data.data) ? resp.data.data : []
    const ids = arr.map(x => x && x.id)
      .filter(id => typeof id === 'string' && /^[A-Za-z0-9._:\-]{1,80}$/.test(id))
      .slice(0, 100)
    return { success: true, data: { provider, ids } }
  } catch (e) {
    console.error('[aiService] 拉取模型列表失败', provider, msg(e))
    return { success: false, error: friendlyLlmError(e) || ('拉取失败：' + msg(e)) }
  }
}

// ===== AI 工作台：报表解读 / 问一问 / 录错提醒（数据由客户端传入，本函数不读库）=====
const REPORT_MODES = ['insight', 'ask', 'anomaly']
const MAX_AGGREGATES_CHARS = 60000

function resolveForAction(evt, env) {
  // 与 extract 相同的路由：客户端带 provider 按动态解析（支持自定义供应商），否则走注册表
  const provider = String(evt.provider || '').trim()
  return provider
    ? resolveDynamic(provider, evt.modelKey, env, false)
    : resolveModel(evt.modelKey, env)
}

async function handleReportInsight(evt, env) {
  if (!AI_ENABLED) return { success: false, error: 'AI 未开启（服务端开关关闭）' }
  const mode = REPORT_MODES.indexOf(evt.mode) >= 0 ? evt.mode : 'insight'
  const resolved = resolveForAction(evt, env)
  if (!resolved.ok) return { success: false, error: resolved.reason }
  const dataJson = JSON.stringify(evt.aggregates || {})
  if (dataJson.length > MAX_AGGREGATES_CHARS) {
    return { success: false, error: '汇总数据过大，请缩小月份范围后再试' }
  }
  const sessionId = isValidSessionId(evt.sessionId) ? String(evt.sessionId) : ''
  const openid = getOpenid()
  // 会话记忆统一收口：优先用客户端送来的本机对话气泡（所见即所记）；
  // 客户端没送时回退读 ai_chat_history（sessionId+openid 的云端会话记录）
  let historyMsgs = sanitizeClientHistory(evt.history)
  if (!historyMsgs.length && sessionId && openid) {
    try {
      const hRes = await db.collection('ai_chat_history').where({ openid: openid, sessionId: sessionId }).orderBy('createdAt', 'desc').limit(20).get()
      historyMsgs = buildChatHistoryMessages(((hRes && hRes.data) || []).reverse())
    } catch (e) {
      console.warn('[aiService] 会话历史读取失败（按无记忆继续）', msg(e))
    }
  }
  const messages = [
    { role: 'system', content: REPORT_SYSTEM_PROMPT },
    ...historyMsgs,
    { role: 'user', content: buildReportUserPrompt(mode, String(evt.month || '').slice(0, 20), dataJson, evt.question) }
  ]
  let answer
  try {
    answer = await callLlmWithMessages(resolved, messages)
  } catch (e) {
    console.error('[aiService] reportInsight 调用失败', resolved.key, msg(e))
    return { success: false, error: friendlyLlmError(e, resolved) || ('AI 调用失败：' + msg(e)) }
  }
  const meta = { model: resolved.key, provider: resolved.provider, mode: mode }
  if (mode === 'anomaly') {
    const parsed = extractJson(answer)
    const cleaned = parsed ? validateAnomalies(parsed) : null
    if (!cleaned || !cleaned.ok) {
      console.warn('[aiService] anomaly 输出不可用', String(answer || '').slice(0, 120))
      return { success: false, error: 'AI 未能完成数据检查，请重试' }
    }
    return { success: true, data: { anomalies: cleaned.anomalies, meta: meta } }
  }
  const text = String(answer || '').trim().slice(0, 2000)
  if (!text) return { success: false, error: 'AI 返回为空，请重试' }
  // 问答落库（所有模式：总结/查录错/自由问答都进会话历史；写入失败不影响回答）
  if (sessionId && openid) {
    try {
      try { await db.createCollection('ai_chat_history') } catch (e2) { /* 已存在则忽略 */ }
      await db.collection('ai_chat_history').add({
        data: {
          openid: openid,
          sessionId: sessionId,
          user: String(evt.question || '').slice(0, 500),
          assistant: mode === 'anomaly' ? formatAnomaliesText(anomalies) : text,
          mode: mode,
          createdAt: Date.now()
        }
      })
    } catch (e) {
      console.warn('[aiService] 会话记录写入失败（不影响回答）', msg(e))
    }
  }
  return { success: true, data: { text: text, meta: meta } }
}

// ===== AI 工作台：一句话拆票（对号入座在客户端做，本函数不读库）=====
async function handleParseSentence(evt, env) {
  if (!AI_ENABLED) return { success: false, error: 'AI 未开启（服务端开关关闭）' }
  const resolved = resolveForAction(evt, env)
  if (!resolved.ok) return { success: false, error: resolved.reason }
  const text = String(evt.text || '').trim().slice(0, 300)
  if (!text) return { success: false, error: '没有输入内容' }
  const ctx = evt.context || {}
  const pick = arr => (Array.isArray(arr) ? arr : []).slice(0, 100).map(x => String(x || '').slice(0, 20)).filter(Boolean)
  const contextJson = JSON.stringify({ workers: pick(ctx.workers), processes: pick(ctx.processes), colors: pick(ctx.colors) })
  const messages = [
    { role: 'system', content: PARSE_SYSTEM_PROMPT },
    { role: 'user', content: buildParseUserPrompt(text, contextJson) }
  ]
  let answer
  try {
    answer = await callLlmWithMessages(resolved, messages)
  } catch (e) {
    console.error('[aiService] parseSentence 调用失败', resolved.key, msg(e))
    return { success: false, error: friendlyLlmError(e, resolved) || ('AI 调用失败：' + msg(e)) }
  }
  const parsed = extractJson(answer)
  const cleaned = parsed ? validateSentencePlan(parsed) : null
  if (!cleaned || !cleaned.ok) {
    console.warn('[aiService] parseSentence 输出不可用', String(answer || '').slice(0, 120))
    return { success: false, error: 'AI 未能拆出有效内容，试着说得更明确些，或改用手动录入' }
  }
  return { success: true, data: { order: cleaned.order, orders: cleaned.orders, tickets: cleaned.tickets, meta: { model: resolved.key, provider: resolved.provider } } }
}

// ===== 准确率评测（云端测试面板手动触发，仅 ADMIN_OPENIDS）=====
// 入参 {fileIDs:[cloud://...], expected:[草稿...] , modes:['text','vision'], textModel?, visionModel?}
// expected[i] 与 fileIDs[i] 对应，为人工核对的标准答案（字段缺省不计时）
async function handleBenchmark(evt, env) {
  const openid = getOpenid()
  if (ADMIN_OPENIDS.length && ADMIN_OPENIDS.indexOf(openid) < 0) {
    return { success: false, error: '无权限：不在评测白名单' }
  }
  const fileIDs = (Array.isArray(evt.fileIDs) ? evt.fileIDs : []).map(String)
    .filter(id => /^cloud:\/\/.{1,500}$/.test(id)).slice(0, MAX_FILEIDS)
  if (!fileIDs.length) {
    return { success: false, error: '请传 fileIDs（cloud:// 开头，单次 ≤ ' + MAX_FILEIDS + ' 张）' }
  }
  const expected = (Array.isArray(evt.expected) ? evt.expected : []).slice(0, MAX_EXPECTED)
  const modes = (Array.isArray(evt.modes) && evt.modes.length
    ? evt.modes.filter(m => m === 'text' || m === 'vision') : ['text'])
  const tasks = []
  for (let i = 0; i < fileIDs.length; i++) {
    for (let m = 0; m < modes.length; m++) {
      tasks.push({ fileID: fileIDs[i], mode: modes[m], expected: expected[i] || null })
    }
  }
  const results = await runBounded(tasks, t => benchOne(t.fileID, t.mode, t.expected, evt, env), 3)
  const summary = { calls: results.length, ok: 0, exact: 0, sizeHit: 0, sizeTotal: 0, scalarHit: 0, scalarTotal: 0, avgMs: 0 }
  results.forEach(r => {
    if (r.ok) summary.ok++
    if (r.diff) {
      if (r.diff.exact) summary.exact++
      summary.sizeHit += r.diff.sizes.hit
      summary.sizeTotal += r.diff.sizes.total
      summary.scalarHit += r.diff.scalars.hit
      summary.scalarTotal += r.diff.scalars.total
    }
  })
  summary.avgMs = Math.round(results.reduce((s, r) => s + (r.ms || 0), 0) / Math.max(1, results.length))
  console.log('[aiService] benchmark', JSON.stringify(summary))
  return { success: true, data: { results, summary } }
}

async function benchOne(fileID, mode, expected, evt, env) {
  const t0 = Date.now()
  const rec = { fileID: fileID.slice(0, 64), mode, ok: false, ms: 0 }
  try {
    const tmp = await cloud.getTempFileURL({ fileList: [fileID] })
    const url = tmp && tmp.fileList && tmp.fileList[0] && tmp.fileList[0].tempFileURL
    if (!url) throw new Error('拿不到临时链接')
    let slim = []
    if (mode === 'text') {
      // 与线上同源：微信印刷体 OCR（免费额度内）→ slim → 文本模型
      const ocr = await cloud.openapi.ocr.printedText({ imgUrl: url })
      slim = payloadToSlim(ocr, null).items
      if (!slim.length) throw new Error('OCR 未识别到文字')
    }
    const key = mode === 'vision' ? String(evt.visionModel || 'glm-4.6v-flash') : String(evt.textModel || '')
    const resolved = resolveModel(key, env)
    if (!resolved.ok) throw new Error(resolved.reason)
    const answer = await callLlm(resolved, slim, mode === 'vision' ? url : '')
    const parsed = extractJson(answer)
    const cleaned = parsed ? validateAndCleanDraft(parsed) : null
    if (!cleaned || !cleaned.ok) throw new Error('AI 输出不可用：' + String(answer || '').slice(0, 80))
    rec.ok = true
    rec.model = resolved.key
    rec.draft = cleaned.draft
    if (expected) rec.diff = draftDiff(expected, cleaned.draft)
  } catch (e) {
    rec.error = msg(e)
  }
  rec.ms = Date.now() - t0
  return rec
}

// ===== 自动评测：从最近的订单照片倒推标准答案，无需人工写答案 =====
// 只读 production_orders / companies 两表，不改任何数据；仅限 ADMIN_OPENIDS（与 benchmark 同一约定）
// 入参 { limit?: 1-20 默认5, modes?: ['text','vision'] 默认['text'] }
async function handleAutoBenchmark(evt, env) {
  const openid = getOpenid()
  if (ADMIN_OPENIDS.length && ADMIN_OPENIDS.indexOf(openid) < 0) {
    return { success: false, error: '无权限：不在评测白名单' }
  }
  const limit = Math.min(Math.max(Math.floor(Number(evt.limit)) || 5, 1), 20)
  const modes = (Array.isArray(evt.modes) && evt.modes.length
    ? evt.modes.filter(m => m === 'text' || m === 'vision') : ['text'])

  // 最近订单里挑带识别照片的（imageList[0] 就是当时用于 OCR 的那张）
  const fetchCount = Math.min(limit * 6, 60)
  const res = await db.collection('production_orders')
    .orderBy('createDate', 'desc').limit(fetchCount).get()
  const picked = (res.data || []).filter(d =>
    Array.isArray(d.imageList) && d.imageList.length && /^cloud:\/\//.test(String(d.imageList[0]))).slice(0, limit)
  if (!picked.length) {
    return { success: false, error: '最近 ' + fetchCount + ' 张订单里没有带识别照片的（imageList 为空），自动评测无题可出' }
  }

  // 公司 id → 名称（答案里的 companyName 用；读失败只影响该字段评分）
  const nameById = {}
  try {
    const cRes = await db.collection('companies').limit(1000).get()
    ;(cRes.data || []).forEach(c => { nameById[c._id] = String(c.name || '') })
  } catch (e) {
    console.warn('[aiService] autoBenchmark 读 companies 失败（companyName 将不计分）:', msg(e))
  }

  const tasks = []
  picked.forEach(o => {
    modes.forEach(m => tasks.push({
      fileID: String(o.imageList[0]),
      mode: m,
      expected: orderToExpected(o, nameById[o.companyId]),
      styleNumber: String(o.styleNumber || '')
    }))
  })
  const results = await runBounded(tasks, t => benchOne(t.fileID, t.mode, t.expected, evt, env), 3)
  results.forEach((r, i) => { r.styleNumber = tasks[i].styleNumber })

  const summary = { calls: results.length, ok: 0, exact: 0, sizeHit: 0, sizeTotal: 0, scalarHit: 0, scalarTotal: 0, avgMs: 0 }
  results.forEach(r => {
    if (r.ok) summary.ok++
    if (r.diff) {
      if (r.diff.exact) summary.exact++
      summary.sizeHit += r.diff.sizes.hit
      summary.sizeTotal += r.diff.sizes.total
      summary.scalarHit += r.diff.scalars.hit
      summary.scalarTotal += r.diff.scalars.total
    }
  })
  summary.avgMs = Math.round(results.reduce((s, r) => s + (r.ms || 0), 0) / Math.max(1, results.length))
  console.log('[aiService] autoBenchmark', JSON.stringify(summary))
  return {
    success: true,
    data: { source: '最近订单的实拍照片 + 订单人工确认数据（自动出题）', orders: picked.length, results, summary }
  }
}

// 有界并发执行（保序）：压墙钟时间防函数 60s 超时，又不打爆服务商限流
async function runBounded(tasks, worker, size) {
  const out = new Array(tasks.length)
  for (let i = 0; i < tasks.length; i += size) {
    const part = await Promise.all(tasks.slice(i, i + size).map((t, j) => worker(t, i + j)))
    part.forEach((v, j) => { out[i + j] = v })
  }
  return out
}
