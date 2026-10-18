'use strict';
const U = require('./pure');
const AM = require('../rules/actionMeta');
const F = require('../../web/shared/format.js');
const MS = require('../../web/shared/measure.js');
const { RISKS } = require('./constants.js');

// ---------- 小工具 ----------

const arr = v => (Array.isArray(v) ? v.filter(x => x != null && typeof x === 'object' || typeof x === 'string') : []);
const objs = v => (Array.isArray(v) ? v.filter(x => x && typeof x === 'object') : []);
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const str = v => (v == null ? '' : String(v));
// 数字与字节写法来自共享模块（web/shared/format.js），这里只取别名沿用既有调用
const { formatNumber: fmtNum, formatInt: fmtInt, formatGiB: fmtGiB, formatMiB: fmtMiB, formatBytes } = F;
const sumKnown = list => list.reduce((s, v) => (isNum(v) ? s + v : s), 0);
const volumeOf = p => { const m = /^([A-Za-z]):/.exec(str(p)); return m ? m[1].toUpperCase() + ':' : null; };
const driveName = letter => `${str(letter).replace(/:$/, '')} 盘`;
const samePath = (a, b) => { try { return !!a && !!b && U.norm(a) === U.norm(b); } catch { return false; } };
const inside = (base, p) => { try { return !!base && !!p && U.isInside(base, p); } catch { return false; } };
const uniq = list => [...new Set(list.filter(Boolean))];
// 中文名后接「约」时，ASCII 结尾补一个空格，避免「_cacache约」。
const cat = (a, b) => (/[A-Za-z0-9_)）]$/.test(a) && !/[)）]$/.test(a) ? `${a} ${b}` : `${a}${b}`);
const basename = p => str(p).split(/[\\/]/).filter(Boolean).pop() || str(p);
// 「约 X」或「至少 X」：下界数字不能说成约数。
const about = (bytes, lower) => (isNum(bytes) ? `${lower ? '至少' : '约'} ${fmtGiB(bytes)}` : '大小未知');
const aboutMiB = (bytes, lower) => (isNum(bytes) ? `${lower ? '至少' : '约'} ${fmtMiB(bytes)}` : '大小未知');
const tierALower = (sp, A) => !!sp && A.items.some(i => sp.lower(i.id));
const aItemText = (sp, i) => cat(i.name, about(i.bytes, sp && sp.lower(i.id)));
// A 级合计的说法：有未知项时只能说「至少」，全部未知时不给数字。
function aTotalText(sp, A) {
  if (!isNum(A.totalBytes) || !A.items.some(i => isNum(i.bytes))) return '合计大小未知';
  return about(A.totalBytes, A.lowerBound || tierALower(sp, A));
}

/** 把 Measure 解释成「已知 / 下界 / 未知」，未知绝不当成 0。判定在共享的 web/shared/measure.js，这里保留分析层既有的返回形状。 */
function measureState(m) {
  const s = MS.measureState(m);
  if (s.state === 'uncollected') return { known: false, bytes: null, lowerBound: false, label: MS.MEASURE_LABEL.uncollected };
  if (s.state === 'missing') return { known: true, bytes: 0, lowerBound: false, missing: true, label: MS.MEASURE_LABEL.missing };
  if (s.state === 'unknown') return { known: false, bytes: null, lowerBound: false, label: MS.MEASURE_LABEL[s.reason] };
  return { known: true, bytes: s.bytes, lowerBound: s.state === 'lower', label: MS.measureText(m, fmtGiB) };
}

function sectionInfo(scan, id) {
  const s = scan && scan.sections && typeof scan.sections === 'object' ? scan.sections[id] : null;
  if (!s || typeof s !== 'object') return { id, status: 'missing', data: null, usable: false, sec: null };
  const usable = s.data != null && typeof s.data === 'object' && s.status !== 'error' && s.status !== 'skipped';
  return { id, status: s.status || 'unknown', data: usable ? s.data : null, usable, sec: s };
}

function maxRisk(actions) {
  let r = 0;
  // 风险来自动作元数据表；未登记的动作按高风险计（宁可高估，不能把未知动作说成无风险）
  for (const a of actions) r = Math.max(r, RISKS.indexOf(AM.riskOf(a.actionId)));
  return RISKS[r];
}

const act = (actionId, params, label, available, reason = null) =>
  ({ actionId, params: params || {}, label, available: !!available, reason: reason || null });

module.exports = { arr, objs, isNum, str, sumKnown, volumeOf, driveName, samePath, inside, uniq, cat, basename, about, aboutMiB, tierALower, aItemText, aTotalText, measureState, sectionInfo, maxRisk, act, fmtNum, fmtInt, fmtGiB, fmtMiB, formatBytes };
