// ================= OCR 识别结果智能校验（独立纯函数模块） =================
// 输入页面数据快照（colorGroups / blocks），输出结构化校验结果，供 UI 渲染状态卡片。
// 与 pages/ocr-extract 完全解耦：不引用页面任何函数，小程序运行时与 Node 均可直接运行。
//
// ---------------- B0823-9 合并后的集成指南（复制粘贴即用） ----------------
// 【JS】pages/ocr-extract/ocr-extract.js
//   1) 文件顶部引入：       const validate = require('../../utils/validate.js');
//   2) Page data 增加字段： validation: null,
//   3) 以下 4 个挂点各追加一行（建议并入同一次 setData，减少一次渲染）：
//        this.setData({ validation: validate.validateOcrResult(this.data) });
//      · runOcr()       —— setData(blocks/colorGroups/...) 之后（识别完成）
//      · patchCur()     —— 组内任何变更（撤销配对/关联数量）的公共出口
//      · applyTagMenu() —— 用户标记"总件数"标签后，总数来源变化
//      · tapColorTab()  —— 颜色标签页切换（当前全局校验下属防御性冗余，
//                          为将来"卡片只高亮当前颜色组错误"预留钩子）
//   4) confirmExtract() 中 emitOcrResult() 之前加异常拦截（放行需二次确认）：
//        const v = this.data.validation;
//        if (v && v.hasData && !v.ok) {
//          wx.showModal({
//            title: '数据存在异常',
//            content: v.errors.map(e => e.message).join('\n') + '\n确定要继续吗？',
//            confirmText: '继续提取', cancelText: '返回核对',
//            success: r => { if (r.confirm) this.emitOcrResult(); }
//          });
//          return;
//        }
//
// 【WXML】ocr-extract.wxml 底部操作栏（bottom-actions）上方插入：
//   <view class="validation-card {{validation.ok ? 'validation-ok' : 'validation-bad'}}"
//         wx:if="{{validation && validation.hasData}}">
//     <view wx:if="{{validation.ok}}">✅ {{validation.summary}}</view>
//     <block wx:else>
//       <view class="validation-title">⚠️ {{validation.summary}}</view>
//       <view class="validation-item" wx:for="{{validation.errors}}" wx:key="index">{{item.message}}</view>
//     </block>
//   </view>
//
// 【WXSS】ocr-extract.wxss 末尾追加：
//   .validation-card { margin: 16rpx 24rpx; padding: 20rpx 24rpx; border-radius: 12rpx;
//                      font-size: 26rpx; line-height: 1.6; }
//   .validation-ok  { background: #f6ffed; color: #389e0d; }
//   .validation-bad { background: #fff1f0; color: #cf1322; }
//   .validation-title { font-weight: 600; margin-bottom: 8rpx; }
//   .validation-item { margin-top: 4rpx; }
// ============================================================================

// 字母尺码序，与 pages/ocr-extract/ocr-extract.js、components/size-picker 的 ALPHA_SIZES 保持一致
const ALPHA_SIZES = ['5XS', '4XS', '3XS', '2XS', 'XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', '5XL'];

// 单一尺码占该组合计的比例超过该值时预警（options.outlierRatio 可覆盖）
const DEFAULT_OUTLIER_RATIO = 0.6;

// 疑似数字误识：数字后紧跟 O/o/I/l（如 "5O"、"5O件"，字母 O 被当成数字 0）。
// 集合不含大写 L/X，"2XL"、"S100"（字母在前）、"S:100"（冒号）均不会命中
const SUSPICIOUS_NUM_RE = /[0-9][OoIl]/;

function sumEntries(entries) {
  return (entries || []).reduce((s, e) => s + (Number(e && e.qty) || 0), 0);
}

// 组名展示前缀：命名组返回"黑色组"，未分色组返回"未分色组"
function groupLabel(g) {
  return g && g.name ? g.name + '组' : '未分色组';
}

// 解析全局总数：显式 data.totalQuantity 优先，否则从 blocks 中 tag==='quantity' 的文字块推导
// （推导逻辑与 ocr-extract.js 的 numberTag 一致：拼接文本 → 去千分位逗号 → 取首个数字）
function resolveTotalQty(data) {
  const d = data || {};
  const fromBlocks = (d.blocks || [])
    .filter(x => x && x.tag === 'quantity')
    .map(x => x.text).join('');
  const sources = [d.totalQuantity, fromBlocks];
  for (let i = 0; i < sources.length; i++) {
    const raw = sources[i];
    if (raw === undefined || raw === null) continue;
    const m = String(raw).replace(/,/g, '').match(/\d+(?:\.\d+)?/);
    if (m) return Number(m[0]);
  }
  return null;
}

// ================== 四条校验规则 ==================

// ① 数量平衡：全局"各尺码合计 vs 总数"；另做组内 total 与分项和的防御性核对
// （total 由 ocr-extract.js 三处维护点计算，正常恒等于分项和，失守时兜底报警；
//   全局求和始终以 entries 为准，不受脏 total 影响。将来若支持每组小计，
//   可在组上挂 groupTotal 字段后扩展每组平衡校验）
function checkBalance(groups, totalQty, errors) {
  const perGroup = groups.map(g => ({ g, sum: sumEntries(g.entries), count: (g.entries || []).length }));
  const sumAll = perGroup.reduce((s, x) => s + x.sum, 0);
  const pairedCount = perGroup.reduce((s, x) => s + x.count, 0);

  // 全局平衡：未标记总数或尚未配对任何数量时跳过（避免识别初期噪音）
  if (totalQty !== null && pairedCount > 0 && sumAll !== totalQty) {
    errors.push({
      type: 'balance', level: 'error', groupKey: '', groupName: '',
      message: `数量不平：各尺码合计(${sumAll}) ≠ 总数(${totalQty})`
    });
  }
  // 组内防御性核对
  perGroup.forEach(({ g, sum }) => {
    if (g.total === undefined || g.total === null) return;
    if (Number(g.total) !== sum) {
      errors.push({
        type: 'balance', level: 'error', groupKey: g.key || '', groupName: g.name || '',
        message: `合计字段不符：${groupLabel(g)}合计字段(${g.total})与分项和(${sum})不符`
      });
    }
  });
  return { sumAll, pairedCount };
}

// ② 尺码连续性：字母码组内断档提示（初期简化：只要断档就提示确认是否漏识，
// 不结合业务配置判断断档处是否本应为 0；数字码/均码/混排组跳过，避免误报）
function checkContinuity(g, errors) {
  const entries = g.entries || [];
  if (entries.length < 2) return;
  const idxs = entries.map(e => ALPHA_SIZES.indexOf(e.name));
  if (idxs.some(i => i < 0)) return;
  const min = Math.min.apply(null, idxs);
  const max = Math.max.apply(null, idxs);
  const present = entries.map(e => e.name);
  const missing = [];
  for (let i = min; i <= max; i++) {
    if (present.indexOf(ALPHA_SIZES[i]) < 0) missing.push(ALPHA_SIZES[i]);
  }
  if (missing.length) {
    const prefix = g.name ? g.name + '组' : '';
    errors.push({
      type: 'continuity', level: 'warn', groupKey: g.key || '', groupName: g.name || '',
      message: `${prefix}尺码缺失：${ALPHA_SIZES[min]}~${ALPHA_SIZES[max]} 之间未识别到 ${missing.join('、')} 码，请确认是否漏识`
    });
  }
}

// ③ 异常值：单一尺码占该组合计比例超阈值（分母用组内合计而非全局总数，多色场景语义更准）。
//    单尺码组没有占比参照，但单码数量 ≥1000 几乎都是款号/编号被误配成"尺码=数量"
//    （B0823-20 真机：款号 L2197 被拆成 L=2197 件），必须警示
function checkOutlier(g, ratio, errors) {
  const entries = (g.entries || []).filter(e => Number(e && e.qty) > 0);
  if (!entries.length) return;
  if (entries.length === 1) {
    if (Number(entries[0].qty) >= 1000) {
      errors.push({
        type: 'outlier', level: 'warn', groupKey: g.key || '', groupName: g.name || '',
        message: `数量异常：${groupLabel(g)}只有 ${entries[0].name}=${entries[0].qty} 一项且数量过大，疑似款号/编号被误配，请核对`
      });
    }
    return;
  }
  const sum = entries.reduce((s, e) => s + Number(e.qty), 0);
  entries.forEach(e => {
    const share = Number(e.qty) / sum;
    if (share > ratio) {
      const prefix = g.name ? g.name + '组' : '';
      errors.push({
        type: 'outlier', level: 'warn', groupKey: g.key || '', groupName: g.name || '',
        message: `数量异常：${prefix}${e.name}码(${e.qty}) 占合计(${sum})的 ${Math.round(share * 100)}%，请核对`
      });
    }
  });
}

// ③ 可疑文本：扫描 OCR 文字块，命中"数字+O/o/I/l"即疑似数字误识；同文本只报一次
function checkSuspiciousTexts(blocks, errors) {
  const seen = {};
  (blocks || []).forEach(b => {
    const t = String((b && b.text) || '').trim();
    if (!t || seen[t] || !SUSPICIOUS_NUM_RE.test(t)) return;
    seen[t] = true;
    errors.push({
      type: 'text', level: 'warn', groupKey: '', groupName: '',
      message: `识别文本异常：「${t}」疑似数字误识，请核对`
    });
  });
}

// ④ 推算值提示：由"汇总 − 已配合计"自动推导的末码数量（页面上带 ＊ 标记）必须人工核对。
//    推算会让"数量平衡"恒成立——若单据上的汇总数字本身误识（如 1000 读成 1600），
//    推算值会带着绿灯蒙混过关。此规则保证推算值永远出现在校验卡片上，由二次确认兜底。
//    注意：只提示不拦截（推算大多数时候是对的），用户点"继续提取"即可放行
function checkInferred(groups, errors) {
  (groups || []).forEach(g => {
    (g.entries || []).forEach(e => {
      if (e && e.inferred && Number(e.qty) > 0) {
        errors.push({
          type: 'inferred', level: 'warn', groupKey: g.key || '', groupName: g.name || '',
          message: `推算值请核对：${groupLabel(g)}「${e.name}=${e.qty}」由汇总减已配推算(＊)，若汇总数字本身有误则此值有误`
        });
      }
    });
  });
}

// ================== 入口 ==================
// data：页面数据快照（多余字段自动忽略），直接传 this.data 即可
//   - colorGroups: [{ key, name, entries:[{name, qty}], total, ... }]
//   - blocks（可选）: [{ id, text, tag }] → 推导总数(tag==='quantity') + 可疑文本扫描
//   - totalQuantity（可选）: 显式总数，优先于 blocks 推导
// options: { outlierRatio: 0.6 }
// 返回：{ ok, hasData, errorCount, errors:[{type,level,groupKey,groupName,message}], summary }
function validateOcrResult(data, options) {
  const opts = options || {};
  const outlierRatio = typeof opts.outlierRatio === 'number' && opts.outlierRatio > 0
    ? opts.outlierRatio : DEFAULT_OUTLIER_RATIO;

  const groups = ((data && data.colorGroups) || []).filter(g => g);
  const totalQty = resolveTotalQty(data);
  const errors = [];

  const balanceInfo = checkBalance(groups, totalQty, errors);
  groups.forEach(g => {
    checkContinuity(g, errors);
    checkOutlier(g, outlierRatio, errors);
  });
  checkSuspiciousTexts(data && data.blocks, errors);
  checkInferred(groups, errors);

  const hasData = balanceInfo.pairedCount > 0 || totalQty !== null || errors.length > 0;
  let summary;
  if (errors.length) {
    summary = `检测到 ${errors.length} 处异常，请核对`;
  } else if (totalQty !== null && balanceInfo.pairedCount > 0) {
    summary = '数据校验通过，总数匹配';
  } else {
    summary = '数据校验通过';
  }

  return {
    ok: errors.length === 0,
    hasData: hasData,
    errorCount: errors.length,
    // _k 供 wxml 的 wx:key 使用（errors 项无唯一字段，wx:key 引用不到会触发 [object Object] 告警）
    errors: errors.map((e, i) => ({ ...e, _k: i })),
    summary: summary
  };
}

module.exports = { validateOcrResult: validateOcrResult };
