'use strict';
// 磁盘低容量告警的迟滞模型。语义取自 Mole.Core.Notifications.DiskSpaceAlertPolicy（Mole 0.14.0）：
// 它有两条线（预警 min(30GB, 10%)、恢复 min(45GB, 15%)），一旦告警就要越过恢复线才解除，
// 专治可用空间在临界值附近来回抖动导致的反复骚扰。本项目沿用配置里已有的告警线，只补恢复线。

const GiB = 1024 * 1024 * 1024;

// 阈值兜底口径（与 analysis.js 的 DEFAULT_THRESHOLDS 同源）。非法值一律回退到这里，
// 绝不用 `Number(x) || 0` —— 键缺失、写成 null 或 "abc" 时告警线会变成 0，
// 于是 `p < 0 || g < 0` 永假：整套磁盘告警静默失效，而且不产生任何覆盖说明。
const DEFAULTS = { warnPct: 15, warnGiB: 60, factor: 1.5 };

const fmtRaw = v => (v === undefined ? '缺失' : v === null ? 'null' : JSON.stringify(v));

/** 阈值解析：非法/越界都回退默认并给出 notes，让"回退"这件事本身可被上层报出来。 */
function lines(th) {
  const t = th && typeof th === 'object' ? th : {};
  const notes = [];
  // Number(null)、Number('') 都是 0：不先排除这些形态，"没设值"会被当成"显式设成 0"而静默关掉一条线。
  const okNum = (v, min, max) => {
    if (v === null || v === undefined || typeof v === 'boolean') return false;
    const n = Number(v);
    return Number.isFinite(n) && n >= min && (max === undefined || n <= max);
  };
  const rawFactor = Number(t.diskFreeRecoverFactor);
  const warnPct = okNum(t.diskFreeWarnPct, 0, 100) ? Number(t.diskFreeWarnPct)
    : (notes.push(`diskFreeWarnPct=${fmtRaw(t.diskFreeWarnPct)} 非法（需 0–100），已回退默认 ${DEFAULTS.warnPct}`), DEFAULTS.warnPct);
  const warnGiB = okNum(t.diskFreeWarnGiB, 0) ? Number(t.diskFreeWarnGiB)
    : (notes.push(`diskFreeWarnGiB=${fmtRaw(t.diskFreeWarnGiB)} 非法（需 ≥0），已回退默认 ${DEFAULTS.warnGiB}`), DEFAULTS.warnGiB);
  let factor;
  if (!Number.isFinite(rawFactor) || rawFactor <= 0) {
    notes.push(`diskFreeRecoverFactor=${fmtRaw(t.diskFreeRecoverFactor)} 非法（需 >0），已回退默认 ${DEFAULTS.factor}`);
    factor = DEFAULTS.factor;
  } else if (rawFactor < 1) {
    // 恢复线必须不低于告警线：factor<1 会让"刚触发的告警"下一轮立刻被解除，迟滞被反转成抖动放大器。
    notes.push(`diskFreeRecoverFactor=${rawFactor} 会让恢复线低于告警线（迟滞反转），已按 1 处理`);
    factor = 1;
  } else factor = rawFactor;
  factor = Math.max(1, factor);
  if (!(warnPct > 0) && !(warnGiB > 0)) notes.push('两条告警线都是 0：低容量告警不会触发，需要时请显式确认这是有意关闭');
  return { warnPct, warnGiB, factor, notes };
}

const isFiniteNumber = v => typeof v === 'number' && Number.isFinite(v);
function ratio(v) {
  return v && isFiniteNumber(v.sizeBytes) && v.sizeBytes > 0 && isFiniteNumber(v.freeBytes) ? (v.freeBytes / v.sizeBytes) * 100 : null;
}
function freeGiB(v) {
  return v && isFiniteNumber(v.freeBytes) ? v.freeBytes / GiB : null;
}

/** 是否跌破告警线（与既有 analysis 的语义逐字一致：比例或绝对量任一不达标即告警）。 */
function isLow(v, th) {
  const L = lines(th), p = ratio(v), g = freeGiB(v);
  // 容量口径不完整就不判定：宁可漏报一次，也不把"未知"当成"快满了"或"没问题"。
  if (p === null || g === null) return false;
  return (p !== null && p < L.warnPct) || (g !== null && g < L.warnGiB);
}

/** 是否已越过恢复线（两条线都按 factor 放大，需同时满足才算恢复）。 */
function hasRecovered(v, th) {
  const L = lines(th), p = ratio(v), g = freeGiB(v);
  if (p === null || g === null) return false;
  return p >= L.warnPct * L.factor && g >= L.warnGiB * L.factor;
}

/** 单块盘的状态迁移。prevAlerted 为 null/undefined 时按"无历史"处理：等价于既有的一次性判定。 */
function evaluate(v, th, prevAlerted) {
  const L = lines(th);
  const on = freeGiB(v);
  let alert;
  if (prevAlerted) alert = !hasRecovered(v, th);
  else alert = isLow(v, th);
  return {
    alert,
    held: alert && !isLow(v, th),                 // 已回到告警线之上，但没到恢复线 → 靠迟滞保持
    recovered: !alert && !!prevAlerted,
    recoverPctGiB: { pct: round1(L.warnPct * L.factor), gib: round1(L.warnGiB * L.factor), freeGiB: on === null ? null : round1(on), factor: L.factor },
  };
}

const round1 = x => Math.round(x * 10) / 10;
// 历史行的时间只能按数值比：`String(null)` 是 'null'，字典序大于任何 ISO 时间戳，
// 用字典序会把"缺时间的旧行"选成最近一行，迟滞就建立在过期事实上。无时间的行排到最后。
const atMs = at => { const ms = Date.parse(String(at == null ? '' : at)); return Number.isFinite(ms) ? ms : -Infinity; };

/**
 * 从历史趋势行里重放该盘符的告警状态（由旧到新，用同一套阈值）。
 * 不能只看最后一行：处于「保持区间」（已高于告警线、未到恢复线）的那一轮本身 isLow=false，
 * 只看它会把迟滞状态丢掉，下一轮就提前解除告警。重放才能得到「现在是否仍处于告警保持中」。
 */
function prevAlertedFrom(historyTail, letter, th) {
  const rows = (Array.isArray(historyTail) ? historyTail : [])
    .filter(r => r && Array.isArray(r.volumes))
    .slice()
    .sort((a, b) => atMs(a.at) - atMs(b.at));
  const key = String(letter || '').toUpperCase();
  let alerted = null;
  for (const r of rows) {
    const v = r.volumes.find(x => x && String(x.letter || '').toUpperCase() === key);
    if (!v || typeof v.freeBytes !== 'number' || !(v.sizeBytes > 0)) continue;
    alerted = evaluate(v, th, alerted).alert;
  }
  return alerted;
}

module.exports = { GiB, DEFAULTS, lines, isLow, hasRecovered, evaluate, prevAlertedFrom };
