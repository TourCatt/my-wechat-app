// 全局完整性自检（一次性审查脚本，不进正式测试链）
// ① wxml 事件处理器 ↔ js 方法 ② data 字段 ③ 云函数 action ↔ handler ④ ocrAi 导出覆盖
const fs = require('fs');
let bad = 0;
function check(name, cond, extra) {
  if (cond) { console.log('  ok ' + name); }
  else { bad++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

console.log('[1] ai-hub wxml ↔ js 绑定');
{
  const wxml = fs.readFileSync('pages/ai-hub/ai-hub.wxml', 'utf8');
  const js = fs.readFileSync('pages/ai-hub/ai-hub.js', 'utf8');
  const handlers = new Set();
  for (const m of wxml.matchAll(/(?:bind|catch)\w+="([A-Za-z]\w*)"/g)) handlers.add(m[1]);
  const missing = [...handlers].filter(h => !new RegExp('\\b' + h + '\\s*\\(').test(js));
  check('事件处理器 ' + handlers.size + ' 个全部存在', missing.length === 0, missing.join(','));
  const dataRefs = ['planOrders', 'planOrderCount', 'planOrderLabels', 'ticketDrafts', 'groupModel', 'groupModelLabel', 'mode', 'serverKeys', 'ticketProcessOptions', 'ticketColorOptions', 'keyVisible', 'cloudKeys', 'savingModel', 'serverEnabled', 'serverReady'];
  const missData = dataRefs.filter(k => !js.includes(k + ':'));
  check('data 字段齐全', missData.length === 0, missData.join(','));
}

console.log('[2] ocr-extract wxml ↔ js 绑定');
{
  const wxml = fs.readFileSync('pages/ocr-extract/ocr-extract.wxml', 'utf8');
  const js = fs.readFileSync('pages/ocr-extract/ocr-extract.js', 'utf8');
  const handlers = new Set();
  for (const m of wxml.matchAll(/(?:bind|catch)\w+="([A-Za-z]\w*)"/g)) handlers.add(m[1]);
  const missing = [...handlers].filter(h => !new RegExp('\\b' + h + '\\s*\\(').test(js));
  check('事件处理器 ' + handlers.size + ' 个全部存在', missing.length === 0, missing.join(','));
}

console.log('[3] 云函数 action ↔ handler');
{
  const idx = fs.readFileSync('cloudfunctions/aiService/index.js', 'utf8');
  const actions = [...idx.matchAll(/action === '(\w+)'/g)].map(m => m[1]);
  const missing = actions.filter(a => !idx.includes('function handle' + a.charAt(0).toUpperCase() + a.slice(1)));
  check('actions ' + actions.join(',') + ' 全有 handler', missing.length === 0, missing.join(','));
}

console.log('[4] ocrAi 导出覆盖');
{
  const exp = fs.readFileSync('utils/ocr-ai.js', 'utf8');
  const used = new Set();
  for (const f of ['pages/ai-hub/ai-hub.js', 'pages/ocr-extract/ocr-extract.js', 'components/master-data-page/master-data-page.js', 'scripts/test-ai-draft.js', 'scripts/test-ai-report.js', 'scripts/test-ai-workplan.js']) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/ocrAi\.(\w+)/g)) used.add(m[1]);
  }
  const expIdx = exp.lastIndexOf('module.exports');
  const expBlock = exp.slice(expIdx);
  const missing = [...used].filter(u => !expBlock.includes(u));
  check('页面/测试用到 ' + used.size + ' 个 ocrAi 方法全部导出', missing.length === 0, missing.join(','));
}

console.log('[5] tab-map 映射自检');
{
  const t = require('../utils/tab-map.js');
  check('tabToSwiper 0/1/2/3 → 0/1/2/2', t.tabToSwiper(0) === 0 && t.tabToSwiper(1) === 1 && t.tabToSwiper(2) === 2 && t.tabToSwiper(3) === 2);
  check('swiperToTab 0/1/2 → 0/1/3', t.swiperToTab(0) === 0 && t.swiperToTab(1) === 1 && t.swiperToTab(2) === 3);
}

console.log(bad === 0 ? '\n完整性自检：全部通过' : '\n完整性自检：' + bad + ' 处失败');
process.exit(bad ? 1 : 0);
