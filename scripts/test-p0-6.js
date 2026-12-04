// P0 #6 离线回归测试：云端钥匙串保存必须"合并"，不能整文档覆盖。
// 做法：桩掉 wx-server-sdk 与 axios（index.js 顶层 require 它们），用内存假库模拟 app_config，
// 然后调用真实的 aiService.main({action:'saveKeys'})，逐条断言库里的最终状态。
// 运行：node scripts/test-p0-6.js
const path = require('path');
const Module = require('module');

// ---------- 内存假库 ----------
const store = new Map(); // docId -> data
let setCalls = [];
let collectionCreated = 0;

function makeDoc(id) {
  return {
    get: async () => {
      if (!store.has(id)) {
        const err = new Error('document.get:fail document does not exist');
        err.errMsg = 'document.get:fail document does not exist';
        throw err;
      }
      return { data: JSON.parse(JSON.stringify(store.get(id))) };
    },
    set: async ({ data }) => {
      setCalls.push({ id: id, data: JSON.parse(JSON.stringify(data)) });
      store.set(id, JSON.parse(JSON.stringify(data)));
      return { stats: { created: 1 } };
    }
  };
}

const fakeDb = {
  createCollection: async () => { collectionCreated++; return { errMsg: 'ok' }; },
  collection: () => ({ doc: makeDoc }),
  command: {}
};

const fakeCloud = {
  DYNAMIC_CURRENT_ENV: 'fake-env',
  init: () => {},
  database: () => fakeDb,
  getWXContext: () => ({ OPENID: 'test-openid' })
};

// ---------- 拦截 require ----------
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'wx-server-sdk') return fakeCloud;
  if (request === 'axios') return { get: async () => ({ data: {} }), post: async () => ({ data: {} }) };
  return origLoad.call(this, request, parent, isMain);
};

const aiShell = require(path.join(__dirname, '..', 'cloudfunctions', 'aiService', 'index.js'));
Module._load = origLoad;

// ---------- 断言框架 ----------
let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('  ✓ ' + label); }
  else { fail++; console.log('  ✗ ' + label + (extra ? '  → ' + extra : '')); }
}
function reset(seed) {
  store.clear(); setCalls = []; collectionCreated = 0;
  if (seed) store.set('llm_keys', JSON.parse(JSON.stringify(seed)));
}
const KEY_A = 'aaaaaaaaaaaaaaaa1111'; // 20 位可打印
const KEY_B = 'bbbbbbbbbbbbbbbb2222';
const KEY_C = 'cccccccccccccccc3333';

async function run() {
  console.log('=== P0 #6 saveKeys 合并写入回归 ===\n');

  // T1 空库首次保存一家
  console.log('T1 空库 → 只填 zhipu');
  reset(null);
  let r = await aiShell.main({ action: 'saveKeys', keys: { zhipu: KEY_A, aliyun: '', deepseek: '' } });
  ok(r && r.success === true, '返回 success');
  ok(setCalls.length === 1, '只写了一次文档', 'setCalls=' + setCalls.length);
  ok(setCalls[0].id === 'llm_keys', '写入 llm_keys 文档');
  ok(!!store.get('llm_keys').providers.zhipu, 'zhipu 已存');
  ok(!store.get('llm_keys').providers.aliyun, 'aliyun 未凭空出现');
  ok(store.get('llm_keys').custom === null, 'custom 为 null');
  ok(r.data.providers.length === 1, '返回 providers 列表长度 1', JSON.stringify(r.data));

  // T2 已有两家 → 只改第三家（旧 bug 会把前两家抹掉）
  console.log('\nT2 已有 zhipu+aliyun → 只填 deepseek');
  reset({ providers: { zhipu: KEY_A, aliyun: KEY_B }, custom: null, updatedAt: 111 });
  r = await aiShell.main({ action: 'saveKeys', keys: { zhipu: '', aliyun: '', deepseek: KEY_C } });
  const p2 = store.get('llm_keys').providers;
  ok(r.success === true, '返回 success');
  ok(p2.zhipu === KEY_A, 'zhipu 原值保留（旧 bug 会丢）', p2.zhipu);
  ok(p2.aliyun === KEY_B, 'aliyun 原值保留（旧 bug 会丢）', p2.aliyun);
  ok(p2.deepseek === KEY_C, 'deepseek 已写入');
  ok(Object.keys(p2).length === 3, '三家齐全', JSON.stringify(Object.keys(p2)));
  ok(r.data.providers.length === 3, '返回合并后的全集 3 家', JSON.stringify(r.data.providers));

  // T3 全空 → 报错且不动库
  console.log('\nT3 三个输入框全空 → 必须报错且不写库');
  reset({ providers: { zhipu: KEY_A }, custom: null, updatedAt: 111 });
  r = await aiShell.main({ action: 'saveKeys', keys: { zhipu: '', aliyun: '', deepseek: '' } });
  ok(r.success === false, '返回 success:false');
  ok(/没有可保存的内容/.test(r.error || ''), '错误文案正确', r.error);
  ok(setCalls.length === 0, '没有发生任何写入', 'setCalls=' + setCalls.length);
  ok(store.get('llm_keys').providers.zhipu === KEY_A, '原有 Key 未被清空');

  // T4 已有 custom → 只改一家 Key，custom 必须保留
  console.log('\nT4 已有 custom → 只填 aliyun');
  reset({ providers: { zhipu: KEY_A }, custom: { name: '自建', baseUrl: 'https://x.example.com', apiKey: KEY_B }, updatedAt: 111 });
  r = await aiShell.main({ action: 'saveKeys', keys: { aliyun: KEY_C } });
  const d4 = store.get('llm_keys');
  ok(r.success === true, '返回 success');
  ok(d4.custom && d4.custom.baseUrl === 'https://x.example.com', 'custom 保留（旧 bug 会写成 null）', JSON.stringify(d4.custom));
  ok(d4.custom.apiKey === KEY_B, 'custom.apiKey 原值保留');
  ok(d4.providers.aliyun === KEY_C && d4.providers.zhipu === KEY_A, '两家 Key 都在');

  // T5 显式传新的 custom → 覆盖
  console.log('\nT5 显式传新 custom → 覆盖旧的');
  reset({ providers: { zhipu: KEY_A }, custom: { name: '旧', baseUrl: 'https://old.example.com', apiKey: KEY_B }, updatedAt: 111 });
  r = await aiShell.main({ action: 'saveKeys', keys: { custom: { name: '新', baseUrl: 'https://new.example.com/', apiKey: KEY_C } } });
  const d5 = store.get('llm_keys');
  ok(r.success === true, '返回 success');
  ok(d5.custom.baseUrl === 'https://new.example.com', 'custom.baseUrl 已更新且去尾斜杠', d5.custom.baseUrl);
  ok(d5.custom.name === '新', 'custom.name 已更新');
  ok(d5.providers.zhipu === KEY_A, '原有 provider Key 保留');

  // T6 格式非法 → 拒绝（不能把坏 Key 写进库）
  console.log('\nT6 Key 格式非法 → 拒绝写入');
  reset({ providers: { zhipu: KEY_A }, custom: null, updatedAt: 111 });
  r = await aiShell.main({ action: 'saveKeys', keys: { deepseek: 'short' } });
  ok(r.success === false, '返回 success:false');
  ok(setCalls.length === 0, '没有写入', 'setCalls=' + setCalls.length);
  ok(!store.get('llm_keys').providers.deepseek, '坏 Key 未入库');

  // T7 只填 custom 不填任何 provider → 允许（touched 含 custom）
  console.log('\nT7 只配自定义供应商 → 允许保存');
  reset(null);
  r = await aiShell.main({ action: 'saveKeys', keys: { custom: { name: 'x', baseUrl: 'https://a.example.com', apiKey: KEY_A } } });
  ok(r.success === true, '返回 success');
  ok(!!store.get('llm_keys').custom.apiKey, 'custom 已存');
  ok(store.get('llm_keys').updatedAt > 0, 'updatedAt 已更新');
  ok(r.data.hasCustom === true, '返回 hasCustom:true');

  // T8 白名单外的残留键随合并保留，不被静默清除
  console.log('\nT8 库里已有白名单外的残留键 → 合并时保留（不静默清数据）');
  reset({ providers: { zhipu: KEY_A, legacyVendor: 'x'.repeat(20) }, custom: null, updatedAt: 111 });
  r = await aiShell.main({ action: 'saveKeys', keys: { aliyun: KEY_B } });
  const d8 = store.get('llm_keys').providers;
  ok(r.success === true, '返回 success');
  ok(d8.legacyVendor === 'x'.repeat(20), '残留键保留');
  ok(d8.zhipu === KEY_A && d8.aliyun === KEY_B, '已知两家都在');

  // T9 连续保存两次不同家 → 累积而不是互相覆盖
  console.log('\nT9 连续保存两家 → 累积');
  reset(null);
  await aiShell.main({ action: 'saveKeys', keys: { zhipu: KEY_A } });
  await aiShell.main({ action: 'saveKeys', keys: { aliyun: KEY_B } });
  await aiShell.main({ action: 'saveKeys', keys: { deepseek: KEY_C } });
  const p9 = store.get('llm_keys').providers;
  ok(Object.keys(p9).length === 3, '三次保存后三家齐全', JSON.stringify(Object.keys(p9)));
  ok(p9.zhipu === KEY_A && p9.aliyun === KEY_B && p9.deepseek === KEY_C, '三家的值都对');

  console.log(`\n=== ${pass} 通过 ${fail} 失败 ===`);
  process.exit(fail ? 1 : 0);
}

run().catch(e => { console.error('测试异常：', e); process.exit(1); });
