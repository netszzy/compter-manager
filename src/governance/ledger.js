'use strict';
// 治理台账的纯状态机：不读写文件、不依赖分析/动作/报告，只接收 scan 与 ledger 对象。
// 安全边界（I5）：这里算出的状态只用于呈现与报告摘要，绝不参与动作可用性、闸门或一键修复挑选。
const { pad } = require('../core/time');
const { findingKey, pathSummary } = require('../rules/findingKeys');

const STATUSES = Object.freeze(['new', 'known', 'planned', 'accepted', 'resolved', 'reopened']);
const MANUAL_STATUSES = Object.freeze(['known', 'planned', 'accepted', 'resolved']);
const DEFAULT_REVIEW_DAYS = Object.freeze({ high: 30, medium: 90, low: 365, info: 365 });

const emptyLedger = () => ({ schema: 1, updatedAt: null, entries: {} });

function ledgerError(message, code) {
  return Object.assign(new Error(message), { code });
}

function localDate(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function isDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!m) return false;
  // Date.parse('2026-02-31') 会归一化成 3 月 3 日；回构并比较三段，拒绝不存在的日历日。
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

function reviewDays(config, severity) {
  const table = config && config.ledger && config.ledger.acceptedReviewDays;
  const v = table && table[severity];
  return Number.isInteger(v) && v > 0 ? v : (DEFAULT_REVIEW_DAYS[severity] || DEFAULT_REVIEW_DAYS.info);
}

/** 只有本次实际测量且成功的区块才允许把「没看到」解释成已解决；复用/跳过/部分完成一律保守处理。 */
function sectionMeasured(scan, section) {
  if (!scan || scan.aborted) return false;
  const sec = scan.sections && scan.sections[section];
  if (!sec) return false;
  if (sec.reusedFrom || sec.freshness === 'user-reuse' || sec.freshness === 'volume-stable-reuse'
    || sec.freshness === 'mixed' || sec.freshness === 'unknown') return false;
  if (sec.status !== 'ok') return false;
  // git 发现被拒绝访问/截断时，"这次没列出某个仓库"可能只是没扫到：不能把它的发现标为已解决。
  if (section === 'git') {
    const disc = sec.data && sec.data.discovery;
    if (disc && (disc.truncated === true || (Number.isFinite(disc.denied) && disc.denied > 0))) return false;
  }
  return true;
}

function entrySnapshot(finding, scan, at, maxPathsSample, prev) {
  const paths = pathSummary(finding, maxPathsSample);
  return {
    key: findingKey(finding),
    id: finding.id,
    section: finding.section || 'unknown',
    severity: finding.severity,
    title: finding.title,
    status: prev ? prev.status : 'new',
    firstSeenScanId: prev ? prev.firstSeenScanId : scan.id,
    firstSeenAt: prev ? prev.firstSeenAt : at,
    lastSeenScanId: scan.id,
    lastSeenAt: at,
    statusChangedAt: prev ? prev.statusChangedAt || at : at,
    reason: prev ? prev.reason || null : null,
    reviewAt: prev ? prev.reviewAt || null : null,
    needsReview: prev ? !!prev.needsReview : false,
    lastNotMeasuredScanId: null,
    ...paths,
  };
}

/**
 * 用一次完成的巡检更新台账。
 * - 当前存在的发现：首次出现记 new；下一次仍存在且用户未处理时自动转 known；已解决后再次出现记 reopened。
 * - 当前不存在的发现：只有所属区块本次实测成功时才转 resolved；否则只记录 lastNotMeasuredScanId。
 * - 路径摘要或严重度变化会把 needsReview 置真；高风险接受项因此回到默认视图。
 */
function applyScan(ledger, scan, { now = Date.now(), maxPathsSample = 20, config = {} } = {}) {
  const base = ledger && ledger.entries && typeof ledger.entries === 'object' ? ledger.entries : {};
  const entries = Object.fromEntries(Object.entries(base).map(([k, v]) => [k, { ...v }]));
  const at = scan.finishedAt || new Date(now).toISOString();
  const findings = scan.analysis && !scan.analysis.error && Array.isArray(scan.analysis.findings) ? scan.analysis.findings : [];
  const seen = new Set();
  let added = 0, resolved = 0, reopened = 0;

  for (const finding of findings) {
    const key = findingKey(finding);
    seen.add(key);
    const prev = entries[key];
    if (!prev) {
      entries[key] = entrySnapshot(finding, scan, at, maxPathsSample, null);
      added++;
      continue;
    }
    const next = entrySnapshot(finding, scan, at, maxPathsSample, prev);
    const changed = prev.severity !== next.severity || prev.pathsDigest !== next.pathsDigest || prev.pathCount !== next.pathCount;
    // 严重度升高后，旧的接受日期可能超出新等级的最长复核间隔（例如 low 接受 365 天后升为 high）。
    if (next.status === 'accepted' && next.reviewAt && next.severity !== prev.severity) {
      const maxReview = localDate(now + reviewDays(config, next.severity) * 86400000);
      if (next.reviewAt > maxReview) {
        next.reviewAt = maxReview;
        next.needsReview = true;
      }
    }
    if (next.status === 'new' && prev.firstSeenScanId !== scan.id) {
      next.status = 'known';
      next.statusChangedAt = at;
      next.needsReview = changed;
    }
    if (next.status === 'resolved') {
      next.status = 'reopened';
      next.statusChangedAt = at;
      next.reason = null;
      next.reviewAt = null;
      next.needsReview = true;
      reopened++;
    }
    if (changed && next.status !== 'new') next.needsReview = true;
    entries[key] = next;
  }

  for (const [key, entry] of Object.entries(entries)) {
    if (seen.has(key) || entry.status === 'resolved') continue;
    if (sectionMeasured(scan, entry.section)) {
      entries[key] = { ...entry, status: 'resolved', statusChangedAt: at, resolvedAt: at, resolvedScanId: scan.id,
        needsReview: false, lastNotMeasuredScanId: null };
      resolved++;
    } else {
      entries[key] = { ...entry, lastNotMeasuredScanId: scan.id };
    }
  }

  const next = { schema: 1, updatedAt: new Date(now).toISOString(), entries };
  return { ledger: next, summary: summarize(next, { now }), added, resolved, reopened };
}

function reviewDue(entry, now = Date.now()) {
  return entry.status === 'accepted' && !!entry.reviewAt && String(entry.reviewAt) <= localDate(now);
}

function summarize(ledger, { now = Date.now() } = {}) {
  const entries = Object.values((ledger && ledger.entries) || {});
  const counts = Object.fromEntries(STATUSES.map(s => [s, 0]));
  for (const e of entries) if (counts[e.status] != null) counts[e.status]++;
  const acceptedHigh = entries.filter(e => e.status === 'accepted' && e.severity === 'high');
  const due = entries.filter(e => reviewDue(e, now));
  const needs = entries.filter(e => e.needsReview || e.status === 'reopened' || reviewDue(e, now));
  const highReview = acceptedHigh.map(e => e.reviewAt).filter(Boolean).sort()[0] || null;
  return {
    total: entries.length,
    counts,
    acceptedHigh: acceptedHigh.length,
    acceptedHighReviewAt: highReview,
    reviewDue: due.length,
    needsReview: needs.length,
  };
}

/** 把台账状态叠加到当前巡检的发现上；不修改 scan，也不改变任何安全判断。 */
function overlay(scan, ledger, { now = Date.now(), maxPathsSample = 20 } = {}) {
  const entries = (ledger && ledger.entries) || {};
  const findings = ((scan && scan.analysis && !scan.analysis.error && scan.analysis.findings) || []).map(finding => {
    const key = findingKey(finding);
    const e = entries[key];
    const status = e ? e.status : 'new';
    const life = e ? {
      status,
      needsReview: !!e.needsReview || status === 'reopened' || reviewDue(e, now),
      reviewDue: reviewDue(e, now),
      reviewAt: e.reviewAt || null,
      reason: e.reason || null,
      firstSeenScanId: e.firstSeenScanId || null,
      lastSeenScanId: e.lastSeenScanId || null,
      lastNotMeasuredScanId: e.lastNotMeasuredScanId || null,
    } : { status: 'new', needsReview: false, reviewDue: false, reviewAt: null, reason: null,
      firstSeenScanId: null, lastSeenScanId: null, lastNotMeasuredScanId: null };
    return { ...finding, key, lifecycle: life };
  });
  const current = new Set(findings.map(f => f.key));
  const resolved = Object.values(entries)
    .filter(e => e.status === 'resolved' && !current.has(e.key))
    .map(e => ({ key: e.key, id: e.id, section: e.section, severity: e.severity, title: e.title,
      lastSeenScanId: e.lastSeenScanId || null, resolvedScanId: e.resolvedScanId || null }))
    .sort((a, b) => String(b.resolvedScanId || '').localeCompare(String(a.resolvedScanId || '')));
  // 首次打开旧巡检（台账尚未由 scan.js 更新）时，未登记的当前发现也要计入 new，
  // 否则界面会显示 0 条新发现却列出满屏 new 行。
  const summaryEntries = { ...entries };
  for (const finding of findings) {
    if (!summaryEntries[finding.key]) summaryEntries[finding.key] = { status: 'new', severity: finding.severity, needsReview: false, reviewAt: null };
  }
  const summary = summarize({ schema: 1, updatedAt: (ledger && ledger.updatedAt) || null, entries: summaryEntries }, { now });
  return { schema: 1, updatedAt: (ledger && ledger.updatedAt) || null, summary, findings, resolved };
}

/** 首次运行初始化：把当前发现标为 known；不覆盖用户已经做过的 planned/accepted/resolved 决策。 */
function initFromScan(scan, ledger, { now = Date.now(), maxPathsSample = 20 } = {}) {
  const base = ledger && ledger.entries && typeof ledger.entries === 'object' ? ledger.entries : {};
  const entries = Object.fromEntries(Object.entries(base).map(([k, v]) => [k, { ...v }]));
  const at = scan.finishedAt || new Date(now).toISOString();
  const findings = (scan.analysis && !scan.analysis.error && Array.isArray(scan.analysis.findings)) ? scan.analysis.findings : [];
  for (const finding of findings) {
    const key = findingKey(finding);
    const prev = entries[key];
    const next = entrySnapshot(finding, scan, at, maxPathsSample, prev);
    if (!prev || prev.status === 'new' || prev.status === 'reopened') {
      next.status = 'known';
      next.statusChangedAt = at;
      next.reason = `初始化巡检台账（${scan.id}）`;
      next.reviewAt = null;
      next.needsReview = false;
      entries[key] = next;
    }
  }
  const nextLedger = { schema: 1, updatedAt: new Date(now).toISOString(), entries };
  return { ledger: nextLedger, summary: summarize(nextLedger, { now }) };
}

/** 用户决策。accepted 必须给原因与复核日期；高风险最远 30 天，中 90，低/提示 365。 */
function applyDecision(ledger, key, patch, { now = Date.now(), config = {}, scan = null } = {}) {
  if (!STATUSES.includes(String(patch && patch.status))) throw ledgerError(`未知台账状态：${patch && patch.status}`, 'BAD_LEDGER_STATUS');
  if (!MANUAL_STATUSES.includes(String(patch.status))) throw ledgerError('这个状态只能由巡检自动计算，不能手工设置', 'BAD_LEDGER_STATUS');
  const entry = ledger && ledger.entries && ledger.entries[key];
  if (!entry) throw ledgerError(`最新巡检里没有这个发现：${key}`, 'UNKNOWN_LEDGER_KEY');
  if (patch.status === 'resolved' && scan && (scan.analysis?.findings || []).some(f => findingKey(f) === key)) {
    throw ledgerError('当前巡检仍能看到这个发现；如果确认它可接受，请用 known/planned/accepted，而不是标记已解决', 'LEDGER_STILL_PRESENT');
  }
  const next = { ...entry, status: String(patch.status), statusChangedAt: new Date(now).toISOString(), needsReview: false };
  if (patch.status === 'accepted') {
    const reason = String(patch.reason || '').trim();
    if (!reason) throw ledgerError('接受一个发现必须填写原因', 'LEDGER_REASON_REQUIRED');
    if (reason.length > 500) throw ledgerError('原因不能超过 500 字', 'LEDGER_REASON_TOO_LONG');
    const reviewAt = String(patch.reviewAt || '');
    if (!isDate(reviewAt)) throw ledgerError('复核日期必须是 YYYY-MM-DD', 'BAD_REVIEW_DATE');
    const today = localDate(now);
    if (reviewAt < today) throw ledgerError('复核日期不能早于今天', 'BAD_REVIEW_DATE');
    const max = localDate(now + reviewDays(config, entry.severity) * 86400000);
    if (reviewAt > max) throw ledgerError(`复核日期最远为 ${max}（${entry.severity} 风险，最多 ${reviewDays(config, entry.severity)} 天）`, 'REVIEW_TOO_FAR');
    next.reason = reason;
    next.reviewAt = reviewAt;
  } else {
    next.reason = String(patch.reason || '').trim() || null;
    next.reviewAt = null;
    if (patch.status === 'resolved') {
      next.resolvedAt = new Date(now).toISOString();
      next.resolvedScanId = scan && scan.id ? scan.id : entry.lastSeenScanId || null;
    }
  }
  const nextLedger = { schema: 1, updatedAt: new Date(now).toISOString(), entries: { ...ledger.entries, [key]: next } };
  return { ledger: nextLedger, entry: next, summary: summarize(nextLedger, { now }) };
}

module.exports = {
  STATUSES, MANUAL_STATUSES, DEFAULT_REVIEW_DAYS, emptyLedger, localDate, sectionMeasured,
  applyScan, applyDecision, initFromScan, overlay, summarize, reviewDue, ledgerError,
};
