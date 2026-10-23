'use strict';
// 机器可读交接：给另一个 Agent 的稳定 JSON。字段只增不改；不嵌 HTML，不包含凭据/命令行。
const { ensureAnalysis, objs, strs, isNum } = require('./util.js');

const arr = v => (Array.isArray(v) ? v : []);
const pathsOf = (list, limit = 50) => arr(list).map(x => x && x.path).filter(Boolean).slice(0, limit);
const briefFinding = f => ({
  id: f.id, key: f.key || null, severity: f.severity, category: f.category, section: f.section,
  title: f.title, paths: arr(f.paths).slice(0, 20),
  lifecycle: f.lifecycle ? {
    status: f.lifecycle.status, needsReview: !!f.lifecycle.needsReview, reviewDue: !!f.lifecycle.reviewDue,
    reviewAt: f.lifecycle.reviewAt || null, reason: f.lifecycle.reason || null,
    firstSeenScanId: f.lifecycle.firstSeenScanId || null, lastSeenScanId: f.lifecycle.lastSeenScanId || null,
  } : null,
});

function renderHandoffJson(scan, config, context = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const a = ensureAnalysis(scan, cfg);
  const s = scan || {};
  // loadError / 分析失败 / 取消：不能让交接 JSON 看起来像一份完整结论。
  const scanError = s.loadError || (a && a.error) || null;
  const gov = context.governance || null;
  const d = context.diff || null;
  const govFindings = new Map(arr(gov && gov.findings).filter(f => f && f.key).map(f => [f.key, f]));
  const tier = id => {
    const t = a && a.cleanup && arr(a.cleanup.tiers).find(x => x && x.tier === id);
    return t ? { totalBytes: isNum(t.totalBytes) ? t.totalBytes : null, lowerBound: !!t.lowerBound, items: arr(t.items).length } : null;
  };
  return {
    schema: 1,
    scanId: s.id || null,
    generatedAt: s.finishedAt || s.startedAt || null,
    toolVersion: s.toolVersion || null,
    error: scanError,
    aborted: s.aborted === true,
    phases: arr(s.options && s.options.phases),
    freshness: Object.fromEntries(Object.entries(s.sections || {}).map(([id, sec]) => [
      id, sec && (sec.freshness || (sec.reusedFrom ? 'user-reuse' : 'unknown')),
    ])),
    engineVersion: a ? a.engineVersion || null : null,
    headline: a ? a.headline || null : null,
    counts: a ? a.counts || null : null,
    findings: a ? arr(a.findings).map(f => {
      const key = `${f.section || 'unknown'}:${f.id}`;
      const g = govFindings.get(key);
      return briefFinding(g ? { ...f, key, lifecycle: g.lifecycle } : f);
    }) : [],
    suggestions: a ? arr(a.suggestions).map(x => ({
      id: x.id, letter: x.letter || null, title: x.title, risk: x.risk || null, recommended: !!x.recommended,
      summary: x.summary || '', actions: arr(x.actions).map(y => ({ actionId: y.actionId, params: y.params || {}, available: y.available === true, reason: y.reason || null })),
    })) : [],
    keep: a ? arr(a.keep).map(k => ({ title: k.title, items: arr(k.items) })) : [],
    coverage: a ? strs(a.coverage) : (scanError ? [String(scanError)] : []),
    cleanup: { A: tier('A'), B: tier('B') },
    git: a && a.counts ? { dirtyRepos: a.counts.dirtyRepos, brokenEntries: a.counts.brokenEntries } : null,
    ai: a && a.counts ? {
      oldVersions: a.counts.aiOldVersions != null ? a.counts.aiOldVersions : null,
      oldBytes: a.counts.aiOldBytes != null ? a.counts.aiOldBytes : null,
      staleFiles: a.counts.aiStaleFiles != null ? a.counts.aiStaleFiles : null,
    } : null,
    governance: gov ? {
      updatedAt: gov.updatedAt || null,
      summary: gov.summary || null,
      resolved: arr(gov.resolved).map(x => ({ key: x.key, title: x.title, severity: x.severity, resolvedScanId: x.resolvedScanId || null })),
    } : null,
    diff: d ? {
      from: d.from || null, to: d.to || null,
      added: arr(d.findings && d.findings.added).map(x => x.key),
      removed: arr(d.findings && d.findings.removed).map(x => x.key),
      changed: arr(d.findings && d.findings.changed).map(x => x.key),
      notMeasured: arr(d.findings && d.findings.notMeasured).map(x => x.key),
      limits: arr(d.limits),
      repos: d.repos ? {
        comparable: d.repos.comparable === true,
        counts: d.repos.counts || null,
        added: pathsOf(d.repos.added),
        removed: pathsOf(d.repos.removed),
        dirtyAdded: pathsOf(arr(d.repos.changed).filter(x => arr(x.changes).includes('dirty') && x.after && x.after.dirty === true)),
        dirtyRemoved: pathsOf(arr(d.repos.changed).filter(x => arr(x.changes).includes('dirty') && x.after && x.after.dirty === false)),
        unknown: pathsOf(d.repos.unknown),
        truncated: d.repos.truncated === true,
      } : null,
      spaceTargets: d.spaceTargets ? {
        comparable: d.spaceTargets.comparable === true,
        counts: d.spaceTargets.counts || null,
        changed: arr(d.spaceTargets.targets).filter(x => isNum(x.delta) && x.delta !== 0).slice(0, 20)
          .map(x => ({ id: x.id, label: x.label || null, delta: x.delta })),
        added: arr(d.spaceTargets.added).map(x => x.id).slice(0, 50),
        removed: arr(d.spaceTargets.removed).map(x => x.id).slice(0, 50),
        truncated: d.spaceTargets.truncated === true,
      } : null,
    } : null,
    baseline: context.baseline || null,
  };
}

module.exports = { renderHandoffJson };
