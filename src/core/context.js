'use strict';
// 采集器上下文：只负责收集证据、限制说明与局部错误，不做任何 I/O。

/**
 * 采集器上下文。采集器不得 throw 局部失败：用 addError 记录后继续。
 * onEvent({type:'log'|'progress', phase, message, pct})
 */
function createContext({ config, phase, onEvent = () => {}, signal, previousScan = null,
  incremental = false, currentVolumes = null, systemMeasuredThisTick = false, elevatedReliability = false, scanId = null,
  sections = null }) {
  const ctx = {
    config, phase, signal, previousScan, incremental: !!incremental, currentVolumes, systemMeasuredThisTick: !!systemMeasuredThisTick,
    elevatedReliability: !!elevatedReliability, scanId, sections,
    evidence: [], limits: [], errors: [],
    aborted: () => !!(signal && signal.aborted),
    log: message => onEvent({ type: 'log', phase, message: String(message) }),
    progress: (pct, message) => onEvent({ type: 'progress', phase, pct, message }),
    addEvidence: (label, res, extra = {}) => {
      ctx.evidence.push({
        label,
        command: extra.command || null,
        exitCode: res && typeof res.code === 'number' ? res.code : null,
        ms: res && typeof res.ms === 'number' ? res.ms : null,
        note: extra.note || (res && res.error) || null,
      });
    },
    addLimit: text => { if (!ctx.limits.includes(text)) ctx.limits.push(text); },
    addError: (step, err) => ctx.errors.push({ step, message: String(err && err.message ? err.message : err) }),
  };
  return ctx;
}

module.exports = { createContext };
