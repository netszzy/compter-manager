'use strict';
// 趋势指标表与两次巡检的比较（纯函数，L1）。分析层、CLI 与历史渲染共用这一份定义；
// 指标表本身来自 web/shared/metrics.js（前后端唯一来源），这里只做取值与差分的纯计算。

const { TREND_METRICS } = require('../../web/shared/metrics.js');

// [key, label, unit]：界面「与上次相比」面板取其中 panel 为真的几项。
const ROWS = TREND_METRICS.map(m => [m.key, m.label, m.unit]);
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const pick = (o, key) => key.split('.').reduce((v, k) => (v == null ? null : v[k]), o);

/** 两次指标的差异（纯函数）。只列两边都有数的项；卷按盘符对比可用空间。 */
function compare(prev, cur) {
  if (!prev || !cur) return [];
  const out = [];
  for (const [key, label, unit] of ROWS) {
    const b = pick(prev, key), a = pick(cur, key);
    if (!isNum(a) || !isNum(b)) continue;
    out.push({ key, label, unit, before: b, after: a, delta: a - b });
  }
  const pv = new Map((prev.volumes || []).map(v => [v.letter, v.freeBytes]));
  for (const v of cur.volumes || []) {
    const b = pv.get(v.letter);
    if (!isNum(b) || !isNum(v.freeBytes)) continue;
    out.push({ key: `volume.${v.letter}`, label: `${v.letter} 可用空间`, unit: 'bytes', before: b, after: v.freeBytes, delta: v.freeBytes - b });
  }
  return out;
}

/** 某次巡检之前的最近一条历史（按 id 排序）。 */
function previousOf(entries, id) {
  const older = entries.filter(e => String(e.id) < String(id));
  return older.length ? older[older.length - 1] : null;
}

module.exports = { ROWS, compare, previousOf };
