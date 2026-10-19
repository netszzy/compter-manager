'use strict';
// 巡检差异（纯函数）：只比较两次都已实际测量的区块；复用/跳过/失败的区块只记 notMeasured，
// 绝不把「这次没测」写成「已经消失」。
const { SECTION_IDS } = require('../../web/shared/sections.js');
const { findingKey, normalizedPaths, pathDigest } = require('../rules/findingKeys');

function sectionOk(scan, section) {
  if (!scan || scan.aborted) return false;
  const sec = scan.sections && scan.sections[section];
  if (!sec || sec.data == null) return false;
  if (sec.reusedFrom || sec.freshness === 'user-reuse' || sec.freshness === 'volume-stable-reuse' || sec.freshness === 'mixed' || sec.freshness === 'unknown') return false;
  return sec.status === 'ok';
}

const analysisOk = scan => !!(scan && scan.analysis && !scan.analysis.error && Array.isArray(scan.analysis.findings));

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const delta = (a, b) => (num(a) == null || num(b) == null ? null : b - a);

function findMap(scan) {
  const map = new Map();
  const findings = (scan && scan.analysis && !scan.analysis.error && Array.isArray(scan.analysis.findings)) ? scan.analysis.findings : [];
  for (const f of findings) map.set(findingKey(f), f);
  return map;
}

function brief(f) {
  return {
    key: findingKey(f), id: f.id, section: f.section || 'unknown', severity: f.severity, title: f.title,
    paths: f.paths ? normalizedPaths(f).slice(0, 20) : [],
  };
}

function emptyDiff(from, to, now) {
  return {
    schema: 1, from: from ? from.id : null, to: to ? to.id : null,
    generatedAt: new Date(now).toISOString(),
    comparable: Object.fromEntries(SECTION_IDS.map(id => [id, false])),
    findings: { added: [], removed: [], changed: [], notMeasured: [] },
    metrics: { counts: {}, volumes: [], cleanup: null, git: null, ai: null, health: null },
    limits: from ? [] : ['没有上一条巡检可比'],
  };
}

function diffScans(from, to, { now = Date.now() } = {}) {
  if (!to) throw new Error('diffScans 需要目标巡检');
  const out = emptyDiff(from, to, now);
  const fromFindings = findMap(from);
  const toFindings = findMap(to);
  // 分析失败时 findings 是空数组，不是「没有发现」；此时任何 removed 都是假象。
  const analysesOk = (!from || analysisOk(from)) && analysisOk(to);
  const comparable = Object.fromEntries(SECTION_IDS.map(id => [id, analysesOk && sectionOk(from, id) && sectionOk(to, id)]));
  out.comparable = comparable;
  if (!analysesOk) out.limits.push('至少一侧巡检的分析未完成（analysis.error 或 findings 缺失），未判定发现增减');
  const notMeasured = new Map();
  const limitFor = section => notMeasured.set(`section:${section}`, `${section} 在本次或上次未实测，未判定增减`);

  if (from) {
    for (const [key, f] of toFindings) {
      const prev = fromFindings.get(key);
      const section = f.section || 'unknown';
      if (!comparable[section]) {
        out.findings.notMeasured.push(brief(f));
        limitFor(section);
        continue;
      }
      if (!prev) { out.findings.added.push(brief(f)); continue; }
      const changes = [];
      if (prev.severity !== f.severity) changes.push('severity');
      if (String(prev.title || '') !== String(f.title || '')) changes.push('title');
      if (pathDigest(prev.paths || []) !== pathDigest(f.paths || [])) changes.push('paths');
      if (changes.length) out.findings.changed.push({ ...brief(f), changes, beforeSeverity: prev.severity });
    }
    for (const [key, f] of fromFindings) {
      if (toFindings.has(key)) continue;
      const section = f.section || 'unknown';
      if (comparable[section]) out.findings.removed.push(brief(f));
      else {
        out.findings.notMeasured.push(brief(f));
        limitFor(section);
      }
    }
  } else {
    for (const f of toFindings.values()) out.findings.notMeasured.push(brief(f));
  }
  // 同一发现可能同时从两侧进入 notMeasured：按 key 去重。
  const seen = new Set();
  out.findings.notMeasured = out.findings.notMeasured.filter(f => (seen.has(f.key) ? false : (seen.add(f.key), true)));
  out.limits = [...out.limits, ...notMeasured.values()];

  const cf = analysesOk && from && from.analysis ? (from.analysis.counts || {}) : {};
  const ct = analysesOk ? (to.analysis.counts || {}) : {};
  if (analysesOk) {
    for (const key of [...new Set([...Object.keys(cf), ...Object.keys(ct)])].sort()) {
      const a = num(cf[key]), b = num(ct[key]);
      if (a == null && b == null) continue;
      out.metrics.counts[key] = { before: a, after: b, delta: delta(a, b) };
    }
  }

  const vols = scan => {
    if (!sectionOk(scan, 'system')) return null;
    const d = scan.sections.system.data;
    return Array.isArray(d.volumes) ? new Map(d.volumes.filter(v => v && v.letter).map(v => [String(v.letter).toUpperCase(), v])) : null;
  };
  const vf = vols(from), vt = vols(to);
  if (vf && vt) {
    for (const letter of [...new Set([...vf.keys(), ...vt.keys()])].sort()) {
      const a = vf.get(letter), b = vt.get(letter);
      const before = a ? num(a.freeBytes) : null, after = b ? num(b.freeBytes) : null;
      if (before == null && after == null) continue;
      out.metrics.volumes.push({ letter, before, after, delta: delta(before, after) });
    }
  } else {
    out.limits.push('卷可用空间：至少一侧未实测 system，未判定变化');
  }

  const cleanup = scan => {
    const a = scan && scan.analysis && scan.analysis.cleanup;
    if (!a || !Array.isArray(a.tiers)) return null;
    const get = id => (a.tiers.find(t => t && t.tier === id) || null);
    const A = get('A'), B = get('B');
    return {
      A: A ? { bytes: num(A.totalBytes), lowerBound: !!A.lowerBound } : null,
      B: B ? { bytes: num(B.totalBytes), lowerBound: !!B.lowerBound } : null,
    };
  };
  const cfa = analysesOk ? cleanup(from) : null, cta = analysesOk ? cleanup(to) : null;
  if (cfa && cta) {
    const row = (a, b) => ({ before: a && a.bytes, after: b && b.bytes, delta: delta(a && a.bytes, b && b.bytes),
      lowerBoundBefore: !!(a && a.lowerBound), lowerBoundAfter: !!(b && b.lowerBound) });
    out.metrics.cleanup = { A: row(cfa.A, cta.A), B: row(cfa.B, cta.B) };
  }

  const gitOk = comparable.git;
  out.metrics.git = {
    comparable: gitOk,
    dirtyRepos: { before: num(cf.dirtyRepos), after: num(ct.dirtyRepos), delta: delta(cf.dirtyRepos, ct.dirtyRepos) },
    brokenEntries: { before: num(cf.brokenEntries), after: num(ct.brokenEntries), delta: delta(cf.brokenEntries, ct.brokenEntries) },
  };
  out.metrics.ai = {
    comparable: comparable.agents,
    oldVersions: { before: num(cf.aiOldVersions), after: num(ct.aiOldVersions), delta: delta(cf.aiOldVersions, ct.aiOldVersions) },
    oldBytes: { before: num(cf.aiOldBytes), after: num(ct.aiOldBytes), delta: delta(cf.aiOldBytes, ct.aiOldBytes) },
    staleFiles: { before: num(cf.aiStaleFiles), after: num(ct.aiStaleFiles), delta: delta(cf.aiStaleFiles, ct.aiStaleFiles) },
  };

  const health = scan => {
    if (!sectionOk(scan, 'health')) return null;
    const d = scan.sections.health.data;
    return {
      diskEventErrors: num(d.events && d.events.errors),
      diskEventWarnings: num(d.events && d.events.warnings),
      unhealthyDisks: (d.disks || []).filter(x => x && x.healthStatus && !/^healthy$/i.test(String(x.healthStatus))).length,
    };
  };
  const hf = health(from), ht = health(to);
  out.metrics.health = hf && ht ? {
    comparable: true,
    diskEventErrors: { before: hf.diskEventErrors, after: ht.diskEventErrors, delta: delta(hf.diskEventErrors, ht.diskEventErrors) },
    diskEventWarnings: { before: hf.diskEventWarnings, after: ht.diskEventWarnings, delta: delta(hf.diskEventWarnings, ht.diskEventWarnings) },
    unhealthyDisks: { before: hf.unhealthyDisks, after: ht.unhealthyDisks, delta: delta(hf.unhealthyDisks, ht.unhealthyDisks) },
  } : { comparable: false };
  if (!(hf && ht)) out.limits.push('硬件健康：至少一侧未实测或部分完成，未判定变化');

  out.limits = [...new Set(out.limits)];
  return out;
}

module.exports = { diffScans, sectionOk };
