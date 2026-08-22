// 金额计算工具：避免浮点精度丢失（如 81 × 2.3 应为 186.3，而非 186.29999999999998）

// 精确乘法
function accMul(arg1, arg2) {
  const a = Number(arg1 || 0);
  const b = Number(arg2 || 0);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  const m = (a.toString().split('.')[1] || '').length;
  const n = (b.toString().split('.')[1] || '').length;
  const int1 = Number(a.toString().replace('.', ''));
  const int2 = Number(b.toString().replace('.', ''));
  return (int1 * int2) / Math.pow(10, m + n);
}

// 精确加法
function accAdd(arg1, arg2) {
  const a = Number(arg1 || 0);
  const b = Number(arg2 || 0);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Number(arg1 || 0) + Number(arg2 || 0);
  const m = Math.pow(10, Math.max(
    (a.toString().split('.')[1] || '').length,
    (b.toString().split('.')[1] || '').length
  ));
  return (a * m + b * m) / m;
}

// 格式化金额：保留两位小数（带千分位）
function formatMoney(num) {
  const n = Number(num || 0);
  if (!Number.isFinite(n)) return '0.00';
  const parts = n.toFixed(2).split('.');
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return parts.join('.');
}

module.exports = { accMul, accAdd, formatMoney };