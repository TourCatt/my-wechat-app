// ===== 模型注册表（纯模块，无 SDK 依赖，可被 scripts/test-ai-draft.js 离线单测直接 require）=====
// 接入新服务商共两步：① 在 PROVIDERS / MODELS 各加一行；② 云开发控制台为本函数配置对应 keyEnv 环境变量。
// 模型 key 是客户端唯一可传的"选择"，resolveModel 白名单校验——客户端输入不可信，绝不做字符串拼接进请求。

const PROVIDERS = {
  zhipu:    { baseUrl: 'https://open.bigmodel.cn/api/paas/v4',             keyEnv: 'LLM_API_KEY_ZHIPU' },
  deepseek: { baseUrl: 'https://api.deepseek.com',                         keyEnv: 'LLM_API_KEY_DEEPSEEK' },
  // 阿里云百炼：OpenAI 兼容模式端点。百炼上托管着通义千问与 DeepSeek 等多家模型，
  // 同一个 Key 按模型计费（如 deepseek-v3 走用户的百炼额度）；想再上架其他百炼模型，
  // 在 MODELS 加一行即可（模型 id 以百炼控制台"模型广场"显示的调用 id 为准）
  aliyun:   { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', keyEnv: 'LLM_API_KEY_ALIYUN' }
};

const MODELS = {
  'glm-4.7-flash':  { provider: 'zhipu',    vision: false, label: 'GLM-4.7-Flash（免费·文本）' },
  'glm-4.5-flash':  { provider: 'zhipu',    vision: false, label: 'GLM-4.5-Flash（免费·文本）' },
  'glm-4.6v-flash': { provider: 'zhipu',    vision: true,  label: 'GLM-4.6V-Flash（免费·看图）' },
  'deepseek-chat':  { provider: 'deepseek', vision: false, label: 'DeepSeek-Chat（官方平台·文本）' },
  'deepseek-v3':    { provider: 'aliyun',   vision: false, label: 'DeepSeek-V3（阿里云·文本）' },
  'qwen-flash':     { provider: 'aliyun',   vision: false, label: 'Qwen-Flash（阿里云·文本）' },
  'qwen-vl-plus':   { provider: 'aliyun',   vision: true,  label: 'Qwen-VL-Plus（阿里云·看图）' }
};

// 默认模型：客户端"跟随默认"选项与未传 modelKey 时使用；仅当其密钥已配置时真正可用。
// 团队主用阿里云百炼额度，默认走 DeepSeek-V3（按百炼计费）；智谱免费模型仍可在小程序里手选
const DEFAULT_MODEL = 'deepseek-v3';

// 按已配置的密钥列出可用模型（key 缺失的不暴露，避免选中后必然失败）
function listModels(env) {
  const e = env || {};
  const out = [];
  Object.keys(MODELS).forEach(key => {
    const m = MODELS[key];
    const p = PROVIDERS[m.provider];
    if (p && String(e[p.keyEnv] || '').trim()) {
      out.push({ key, label: m.label, vision: !!m.vision, default: key === DEFAULT_MODEL });
    }
  });
  return out;
}

// 云函数模式的自定义供应商位：控制台配 LLM_CUSTOM_BASE_URL + LLM_CUSTOM_KEY（可选 LLM_CUSTOM_NAME）
// 后即成为全员可用的第 4 家；模型清单由 GET /models 动态拉取，模型 id 经 resolveDynamic 校验
function getProviders(env) {
  const merged = Object.assign({}, PROVIDERS);
  const base = String((env || {}).LLM_CUSTOM_BASE_URL || '').trim().replace(/\/+$/, '');
  const key = String((env || {}).LLM_CUSTOM_KEY || '').trim();
  if (/^https:\/\/[^\s]{1,200}$/.test(base) && key) {
    merged.custom = { baseUrl: base, keyEnv: 'LLM_CUSTOM_KEY', name: String((env || {}).LLM_CUSTOM_NAME || '自定义').slice(0, 20) };
  }
  return merged;
}

// 解析客户端传来的模型标识 → 可调用配置；白名单外 / 密钥缺失一律拒绝
function resolveModel(modelKey, env) {
  const key = String(modelKey || '').trim() || DEFAULT_MODEL;
  const m = MODELS[key];
  if (!m) return { ok: false, reason: '未知的模型标识：' + key.slice(0, 40) };
  const p = PROVIDERS[m.provider];
  const apiKey = p ? String((env || {})[p.keyEnv] || '').trim() : '';
  if (!apiKey) return { ok: false, reason: '该模型未配置密钥（缺少环境变量 ' + (p ? p.keyEnv : m.provider) + '）' };
  return { ok: true, key, model: key, provider: m.provider, baseUrl: p.baseUrl, apiKey, vision: !!m.vision };
}

// 动态模型 id 安全格式：白名单外但格式干净的 id 允许使用（配合"获取可用模型"功能，
// 客户端从服务商 GET /models 拉到什么就选什么）。Key 与端点仍取自 PROVIDERS 白名单，无注入面
const SAFE_MODEL_RE = /^[A-Za-z0-9._:\-]{1,80}$/;

// 按服务商 + 任意模型 id 解析（vision 由调用方提示：注册表模型自动判定，自定义模型默认文本）
function resolveDynamic(provider, model, env, vision) {
  const p = getProviders(env)[provider];
  const id = String(model || '').trim();
  if (!p) return { ok: false, reason: '未知的服务商：' + String(provider).slice(0, 40) };
  if (!SAFE_MODEL_RE.test(id)) return { ok: false, reason: '模型 id 格式不合法' };
  const apiKey = String((env || {})[p.keyEnv] || '').trim();
  if (!apiKey) return { ok: false, reason: '该服务商未配置密钥（缺少环境变量 ' + p.keyEnv + '）' };
  return { ok: true, key: id, model: id, provider: provider, baseUrl: p.baseUrl, apiKey: apiKey, vision: !!vision };
}

// 云端钥匙串合并：DB 里保存的 Key 覆盖/补齐环境变量（仅服务端使用；客户端永远拿不到 Key 本体）
function envWithDbKeys(env, dbKeys) {
  const out = Object.assign({}, env || {});
  const providers = (dbKeys && dbKeys.providers) || {};
  Object.keys(providers).forEach(p => {
    const v = String(providers[p] || '').trim();
    const def = PROVIDERS[p];
    if (v && def) out[def.keyEnv] = v;
  });
  const c = dbKeys && dbKeys.custom;
  if (c && c.baseUrl && c.apiKey) {
    out.LLM_CUSTOM_BASE_URL = String(c.baseUrl);
    out.LLM_CUSTOM_KEY = String(c.apiKey);
    out.LLM_CUSTOM_NAME = String(c.name || '自定义');
  }
  return out;
}

module.exports = { PROVIDERS, MODELS, DEFAULT_MODEL, SAFE_MODEL_RE, getProviders, listModels, resolveModel, resolveDynamic, envWithDbKeys };
