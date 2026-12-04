// 款号规范化（手写 / OCR 录入校准）
// 用户确认的规则：
//   1) 删除款号中所有空格（含全角空格）；
//   2) 英文字母一律转大写；
//   3) 只自动纠正“明确”的手写形近字（丫→Y、叉→X）、全角转半角、中文标点转英文、各种横杠统一为 -；
//   4) 有歧义、无法确定的（残留手写汉字、圆圈、与数字相邻的 O/I）只给出提示，绝不自动改写；
//   5) 仅在新建 / 编辑工单输入时使用，不批量改动历史数据。
//
// 纯函数，便于隔离测试，不依赖任何小程序运行时 API。

// 明确安全的手写 / 形近字 → 标准字符
const SAFE_CHAR_MAP = {
  '丫': 'Y',
  'ヤ': 'Y', // 日文片假名，手写 Y 易被识成此形
  '×': 'X',
  'メ': 'X',
  'ㄨ': 'X'
};

// 中文标点 → 英文标点（顿号“、”可能用于一个字段内分隔多个款号，故保留不处理）
const PUNCT_MAP = {
  '，': ',',
  '。': '.',
  '（': '(',
  '）': ')',
  '：': ':',
  '；': ';',
  '／': '/',
  '＼': '\\',
  '“': '"',
  '”': '"',
  '‘': "'",
  '’': "'",
  '【': '[',
  '】': ']',
  '〔': '[',
  '〕': ']',
  '〈': '<',
  '〉': '>',
  '《': '<',
  '》': '>',
  '＋': '+',
  '＝': '=',
  '＊': '*',
  '％': '%',
  '＃': '#',
  '＆': '&',
  '＠': '@'
};

// 各种“长得像减号”的横杠，统一成英文半角连字符（下划线 _ 保留不动）
const DASH_CHARS = new Set(['—', '–', '―', '﹣', '─', '━', '−', '‒', '﹉', '﹍']);

// 规范化款号。
// 返回 { value, changed, changes:[], warnings:[] }
//   value    规范化后的款号
//   changed  是否发生了任何自动改动
//   changes  自动改动的人类可读描述（用于“已校准”提示）
//   warnings 需要人工核对的歧义提示（自动不改写）
function normalizeStyleNumber(raw) {
  const src = String(raw == null ? '' : raw);
  const changes = new Set();
  let out = '';

  for (const ch of src) {
    const code = ch.codePointAt(0);
    // 1) 全角 ASCII（！～ ＠…）→ 半角
    if (code >= 0xFF01 && code <= 0xFF5E) {
      out += String.fromCodePoint(code - 0xFEE0);
      changes.add('全角转半角');
      continue;
    }
    // 全角空格 → 普通空格（随后随空白一起删除）
    if (code === 0x3000) {
      out += ' ';
      changes.add('全角转半角');
      continue;
    }
    // 2) 明确安全的手写形近字
    if (SAFE_CHAR_MAP[ch]) {
      out += SAFE_CHAR_MAP[ch];
      changes.add(`${ch}→${SAFE_CHAR_MAP[ch]}`);
      continue;
    }
    // 3) 中文标点
    if (PUNCT_MAP[ch]) {
      out += PUNCT_MAP[ch];
      changes.add('标点规范化');
      continue;
    }
    // 4) 特殊横杠
    if (DASH_CHARS.has(ch)) {
      out += '-';
      changes.add('标点规范化');
      continue;
    }
    out += ch;
  }

  // 5) 删除所有空白（空格 / 制表 / 换行）
  if (/\s/.test(out)) {
    out = out.replace(/\s+/g, '');
    changes.add('删除空格');
  }

  // 6) 英文字母统一大写
  if (/[a-z]/.test(out)) changes.add('字母转大写');
  out = out.toUpperCase();

  // 7) 歧义检测（只提示，不改写）
  const warnings = detectWarnings(out);

  const changeList = Array.from(changes);
  return {
    value: out,
    changed: changeList.length > 0 || out !== src,
    changes: changeList,
    warnings
  };
}

// 歧义 / 需人工核对项。刻意保持“低误报”：
// 数字串里正常的 0、1 不报警，只对真正可疑的情形报警。
function detectWarnings(s) {
  const w = [];
  // 残留汉字（乙 / 了 / 其他未被识别的手写字符）
  if (/[\u4e00-\u9fff]/.test(s)) {
    w.push('款号含手写/中文字符（如 乙、了 等），请人工核对');
  }
  // 圆圈类符号，可能本应是数字 0
  if (/[〇○●◯◎]/.test(s)) {
    w.push('款号含圆圈字符，可能应为数字 0，请人工核对');
  }
  // 字母 O 与数字相邻（数字串中混入 O），可能应为 0
  if (/\dO|O\d/.test(s)) {
    w.push('字母 O 紧邻数字，可能应为数字 0，请人工核对');
  }
  // 字母 I 与数字相邻，可能应为 1
  if (/\dI|I\d/.test(s)) {
    w.push('字母 I 紧邻数字，可能应为数字 1，请人工核对');
  }
  return Array.from(new Set(w));
}

module.exports = {
  normalizeStyleNumber,
  detectWarnings
};
