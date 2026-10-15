'use strict';
// 版本比较（分析层与动作层共用，保证「建议可点」与「计划可做」判断一致）。
// 规范化：去掉前缀 v、build 元数据（+...）、忽略大小写；数字段逐段比较，预发布版低于正式版。

function parse(v) {
  if (v == null) return null;
  const s = String(v).trim().toLowerCase().replace(/^v(?=\d)/, '').replace(/\+.*$/, '');
  const m = s.match(/^(\d+(?:\.\d+)*)(?:-([0-9a-z.-]+))?$/);
  if (!m) return null;
  return { core: m[1].split('.').map(Number), pre: m[2] ? m[2].split('.') : null };
}

/** -1：a 更旧；0：相同；1：a 更新；null：无法比较。 */
function compare(a, b) {
  const x = parse(a), y = parse(b);
  if (!x || !y) return null;
  const n = Math.max(x.core.length, y.core.length);
  for (let i = 0; i < n; i++) {
    const d = (x.core[i] || 0) - (y.core[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  if (!x.pre && !y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    if (i >= x.pre.length) return -1;
    if (i >= y.pre.length) return 1;
    const p = x.pre[i], q = y.pre[i];
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) { const d = Number(p) - Number(q); if (d) return d < 0 ? -1 : 1; continue; }
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/** 被遮蔽安装是否「严格更旧」：只有这种才算可隔离的旧入口；相同、更新或无法比较都不算。 */
const isOlder = (candidate, primary) => compare(candidate, primary) === -1;

module.exports = { parse, compare, isOlder };
