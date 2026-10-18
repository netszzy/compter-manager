'use strict';
// 磁盘低容量告警的迟滞模型。语义取自 Mole.Core.Notifications.DiskSpaceAlertPolicy（Mole 0.14.0）：
// 它有两条线（预警 min(30GB, 10%)、恢复 min(45GB, 15%)），一旦告警就要越过恢复线才解除，
// 专治可用空间在临界值附近来回抖动导致的反复骚扰。本项目沿用配置里已有的告警线，只补恢复线。

const GiB = 1024 * 1024 * 1024;

const lines = th => ({
  warnPct: Number(th.diskFreeWarnPct) || 0,
  warnGiB: Number(th.diskFreeWarnGiB) || 0,
  factor: Number(th.diskFreeRecoverFactor) > 0 ? Number(th.diskFreeRecoverFactor) : 1.5,
});

function ratio(v) {
  return v && v.sizeBytes > 0 && typeof v.freeBytes === 'number' ? (v.freeBytes / v.sizeBytes) * 100 : null;
}
function freeGiB(v) {
  return v && typeof v.freeBytes === 'number' ? v.freeBytes / GiB : null;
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
  const on = v && typeof v.freeBytes === 'number' ? v.freeBytes / GiB : null;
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

/** 从历史趋势行里取该盘符最近一次的告警状态：用同一套阈值重算，不额外存盘。 */
function prevAlertedFrom(historyTail, letter, th) {
  const rows = Array.isArray(historyTail) ? historyTail : [];
  let best = null;
  for (const r of rows) {
    if (!r || !Array.isArray(r.volumes)) continue;
    const v = r.volumes.find(x => x && String(x.letter || '').toUpperCase() === String(letter).toUpperCase());
    if (!v || typeof v.freeBytes !== 'number' || !(v.sizeBytes > 0)) continue;
    if (!best || String(r.at) > String(best.at)) best = { at: r.at, v };
  }
  if (!best) return null;
  return isLow(best.v, th);
}

module.exports = { GiB, lines, isLow, hasRecovered, evaluate, prevAlertedFrom };
