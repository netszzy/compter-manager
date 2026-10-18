// 前后端共享（浏览器直接 import，后端 require）：不得引用任何模块，不得使用顶层 await。
// 数字与字节的写法：每种写法只有这一个实现。
//   formatBytes      自动单位（B / KiB / MiB / GiB）——界面、计划、CLI 趋势、报告里不限定单位的地方
//   formatGiB/MiB    固定单位——分析层结论句与报告的 GiB 表格列刻意用固定单位，便于横向比较
// 未知一律写「未知」，绝不把未知写成 0。

export const KiB = 1024;
export const MiB = 2 ** 20;
export const GiB = 2 ** 30;

const isNum = v => typeof v === 'number' && Number.isFinite(v);
const groupDigits = s => s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
// 与 util.toGiB/toMiB 相同的先舍入再定小数位，保证同一个数在各处写出来一致
const roundTo = (x, digits) => Math.round(x * 10 ** digits) / 10 ** digits;

/** 千分位 + 固定小数位；非有限数字写「未知」。 */
export function formatNumber(n, digits = 2) {
  if (!isNum(n)) return '未知';
  const [i, d] = Math.abs(n).toFixed(digits).split('.');
  return (n < 0 ? '-' : '') + groupDigits(i) + (d ? '.' + d : '');
}

/** 取整 + 千分位。 */
export const formatInt = n => (isNum(n) ? (n < 0 ? '-' : '') + groupDigits(String(Math.round(Math.abs(n)))) : '未知');

export const formatGiB = b => (isNum(b) ? `${formatNumber(roundTo(b / GiB, 2))} GiB` : '未知');
export const formatMiB = b => (isNum(b) ? `${formatNumber(roundTo(b / MiB, 2))} MiB` : '未知');

/** 自动单位。lowerBound 为真时前缀「至少」（下界不能说成约数）。 */
export function formatBytes(b, lowerBound = false) {
  if (b == null || b === '' || !Number.isFinite(Number(b))) return '未知';
  const n = Number(b);
  const a = Math.abs(n);
  let s;
  if (a >= GiB) s = `${formatNumber(roundTo(n / GiB, 2))} GiB`;
  else if (a >= MiB) s = `${formatNumber(roundTo(n / MiB, 2))} MiB`;
  else if (a >= KiB) s = `${formatNumber(roundTo(n / KiB, 1), 1)} KiB`;
  else s = `${n} B`;
  return lowerBound ? `至少 ${s}` : s;
}

export const formatPct = n => (isNum(n) ? `${formatNumber(n, 1)}%` : '未知');

export function formatDuration(ms) {
  if (!isNum(ms)) return '未知';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
}
