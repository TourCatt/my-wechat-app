// P0 #6 只读核对脚本：云端钥匙串（app_config / llm_keys）是否已经发生过 Key 丢失。
// —— 本脚本严格只读：仅对 app_config 做 doc().get()，不含 add / set / update / remove，也不调用 aiService。
// 执行方式与 verify-p0-3.js 相同：
//   npm i wx-server-sdk
//   CLOUD_ENV_ID=你的环境ID node scripts/verify-p0-6.js
//
// 判定口径（旧 bug：handleSaveKeys 用 set() 整文档覆盖 + 客户端保存后清空输入框，
//          于是每保存一次只剩"这一次填的那一家"，其余 provider 与 custom 被抹掉）：
//   ① 文档不存在           → 从没配过，不存在丢失
//   ② providers 非空 0 家  → 文档在但全空，几乎可以确定被覆盖清空过
//   ③ providers 非空 1 家  → 高度疑似：符合"每存一次只剩最后一家"的特征
//   ④ providers 非空 ≥2 家 → 大概率没被抹过（多次保存同一家不会累积，所以 ≥2 只能来自合并或早期一次性填多家）
//   ⑤ model_choice 指向的 provider 在库里没有 Key → 团队统一模型此刻不可用，属已发生的丢失（除非云函数环境变量兜底）
//   ⑥ custom === null      → 若曾配过自定义供应商，则已被旧代码写成 null
const cloud = require('wx-server-sdk');
cloud.init({ env: process.env.CLOUD_ENV_ID || cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

// 纯模块，无 SDK 依赖，可直接 require 复用白名单与模型清单
const { PROVIDERS, MODELS, DEFAULT_MODEL, listModels } = require('../cloudfunctions/aiService/models.js');

const KEYS_DOC_ID = 'llm_keys';
const CHOICE_DOC_ID = 'model_choice';

function fmtTime(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '(无记录)';
  const d = new Date(n);
  const pad = v => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// 只回传"有没有"，绝不打印 Key 本体
function mask(v) {
  const s = String(v || '').trim();
  if (!s) return '(空)';
  return `已配置（${s.length} 字符，末尾 ${s.slice(-4)}）`;
}

async function readDoc(id) {
  try {
    const r = await db.collection('app_config').doc(id).get();
    return { exists: true, data: (r && r.data) || null };
  } catch (e) {
    // 文档不存在时 SDK 抛错，等同"没配过"，不当作失败
    return { exists: false, data: null, err: String((e && e.message) || e) };
  }
}

async function main() {
  console.log('=== P0 #6 只读核对：云端钥匙串是否发生 Key 丢失 ===\n');

  // ---------- 1. 读 llm_keys ----------
  const keysDoc = await readDoc(KEYS_DOC_ID);
  if (!keysDoc.exists || !keysDoc.data) {
    console.log(`[1] app_config/${KEYS_DOC_ID} 不存在（${keysDoc.err || '无此文档'}）`);
    console.log('    → 从没保存过云端钥匙串，不存在"被覆盖丢失"的情况。');
    console.log('    注：若你们一直在用云函数环境变量配 Key，这是正常的。');
    console.log('\n（本脚本未执行任何写操作）');
    return;
  }

  const data = keysDoc.data || {};
  const providers = data.providers || {};
  const providerKeys = Object.keys(PROVIDERS);
  const filled = providerKeys.filter(p => String(providers[p] || '').trim());
  const empty = providerKeys.filter(p => !String(providers[p] || '').trim());
  const strayKeys = Object.keys(providers).filter(p => providerKeys.indexOf(p) < 0); // 白名单外的残留键
  const hasCustom = !!(data.custom && data.custom.baseUrl && data.custom.apiKey);

  console.log(`[1] app_config/${KEYS_DOC_ID}`);
  console.log(`    updatedAt（最后保存时间）：${fmtTime(data.updatedAt)}`);
  console.log(`    providers 键数：${filled.length} / ${providerKeys.length}`);
  filled.forEach(p => console.log(`      ✓ ${p.padEnd(9)} ${mask(providers[p])}`));
  empty.forEach(p => console.log(`      ✗ ${p.padEnd(9)} (空)`));
  if (strayKeys.length) console.log(`    ⚠ 白名单外的 provider 键：${strayKeys.join(', ')}（非本版本代码写入，注意来历）`);
  console.log(`    custom：${hasCustom ? `已配置（${data.custom.name || '自定义'} / ${data.custom.baseUrl}）` : 'null'}`);

  // ---------- 2. 读 model_choice 交叉验证 ----------
  const choiceDoc = await readDoc(CHOICE_DOC_ID);
  const choice = (choiceDoc.exists && choiceDoc.data) || null;
  const choiceModel = choice && choice.modelKey ? String(choice.modelKey) : '';
  const choiceProvider = choiceModel && MODELS[choiceModel] ? MODELS[choiceModel].provider : (choice ? String(choice.provider || '') : '');
  console.log(`\n[2] app_config/${CHOICE_DOC_ID}（团队统一模型）`);
  if (!choice) {
    console.log('    未设置团队统一模型');
  } else if (choice.cleared) {
    console.log('    已清除（cleared:true）');
  } else {
    console.log(`    modelKey=${choiceModel || '(空)'}  provider=${choiceProvider || '(空)'}  updatedAt=${fmtTime(choice.updatedAt)}`);
  }

  // ---------- 3. 判定 ----------
  console.log('\n=== 判定 ===');
  const verdicts = [];

  if (!filled.length) {
    verdicts.push('❗ providers 一家都没有 —— 文档存在却全空，几乎可以确定被旧版整文档覆盖清空过。');
  } else if (filled.length === 1) {
    verdicts.push(`⚠ providers 只剩 1 家（${filled[0]}）—— 符合旧 bug "每保存一次只剩最后填的那一家"的特征，高度疑似已丢失。`);
    verdicts.push('   反证方法：如果你们确实只配过这一家，那属于正常；只要曾经配过第二家，就是被抹掉了。');
  } else {
    verdicts.push(`✅ providers 有 ${filled.length} 家（${filled.join(', ')}）—— 单次保存不可能累积出多家，说明这些键至少有一次是"一次性填多家"存进去的，未被全抹。`);
    if (empty.length) verdicts.push(`   但 ${empty.join(', ')} 为空：若曾单独配过它们，则那些已经丢了。`);
  }

  if (!hasCustom) {
    verdicts.push('⚠ custom 为 null —— 若曾配过自定义供应商，则是被旧代码覆盖掉的（旧版每次保存都写 custom:null）。');
  }

  // 强证据：团队统一模型指向的 provider 现在没有 Key
  if (choiceProvider) {
    const def = PROVIDERS[choiceProvider];
    const hasKeyInDb = def ? !!String(providers[choiceProvider] || '').trim() : hasCustom;
    if (!hasKeyInDb) {
      verdicts.push(`❗ 团队统一模型「${choiceModel}」所属 provider「${choiceProvider}」在库里没有 Key —— 除非云函数环境变量兜底，否则此刻全员调用都会失败，属已发生的丢失。`);
    } else {
      verdicts.push(`✅ 团队统一模型「${choiceModel}」的 Key 在库里存在，该模型可用。`);
    }
  }

  verdicts.forEach(v => console.log('  ' + v));

  // ---------- 4. 仅按库里的 Key 推算模型可用性（不含云函数环境变量兜底） ----------
  const envFromDb = {};
  filled.forEach(p => { envFromDb[PROVIDERS[p].keyEnv] = String(providers[p]).trim(); });
  if (hasCustom) {
    envFromDb.LLM_CUSTOM_BASE_URL = data.custom.baseUrl;
    envFromDb.LLM_CUSTOM_KEY = data.custom.apiKey;
  }
  const usable = listModels(envFromDb).map(m => m.key);
  const usableSet = new Set(usable);
  console.log('\n[3] 仅按库里 Key 推算的模型可用性（不含环境变量兜底）');
  Object.keys(MODELS).forEach(k => {
    const m = MODELS[k];
    const tag = usableSet.has(k) ? '✓ 可用' : '✗ 不可用';
    const def = k === DEFAULT_MODEL ? '  ← 默认模型' : '';
    console.log(`    ${tag}  ${k.padEnd(16)} ${m.label}${def}`);
  });
  if (!usable.length) console.log('    ⚠ 库里没有任何可用模型 —— 若环境变量也没配，AI 工作台会整体不可用。');

  // ---------- 5. 结论 ----------
  const lost = !filled.length || (choiceProvider && !String(providers[choiceProvider] || '').trim() && !hasCustom);
  console.log('\n=== 结论 ===');
  console.log(lost
    ? '已发生过 Key 丢失。修复后新保存不会再抹掉其他家，但历史丢失的 Key 需要重新填一次。'
    : '未发现明确丢失证据。修复上线后，"只填一家保存"不再影响其他家。');
  console.log('\n（本脚本未执行任何写操作）');
}

main().catch(e => { console.error('核对失败：', e); process.exit(1); });
