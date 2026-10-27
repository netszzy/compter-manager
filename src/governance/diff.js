'use strict';
// 巡检差异（纯函数）：只比较两次都已实际测量的区块；复用/跳过/失败的区块只记 notMeasured，
// 绝不把「这次没测」写成「已经消失」。
const { SECTION_IDS } = require('../../web/shared/sections.js');
const { findingKey, normalizePath, normalizedPaths, pathDigest } = require('../rules/findingKeys');

const MAX_REPO_ROWS = 200;
const MAX_SPACE_ROWS = 30;
const MAX_UNKNOWN_REPOS = 100;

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

const blankRepoChanges = () => ({
  comparable: false,
  completeBefore: false,
  completeAfter: false,
  counts: {
    added: 0, removed: 0, changed: 0, dirtyAdded: 0, dirtyRemoved: 0,
    discoveredDirty: 0, removedDirty: 0, statusUnknown: 0,
    notMeasuredAdded: 0, notMeasuredRemoved: 0,
  },
  added: [], removed: [], changed: [], unknown: [],
  truncated: false,
});

const blankSpaceChanges = () => ({
  comparable: false,
  counts: { added: 0, removed: 0, changed: 0, grew: 0, shrank: 0, unknown: 0 },
  targets: [], added: [], removed: [],
  truncated: false,
});

function emptyDiff(from, to, now) {
  return {
    schema: 1, from: from ? from.id : null, to: to ? to.id : null,
    generatedAt: new Date(now).toISOString(),
    comparable: Object.fromEntries(SECTION_IDS.map(id => [id, false])),
    findings: { added: [], removed: [], changed: [], notMeasured: [] },
    metrics: { counts: {}, volumes: [], cleanup: null, git: null, ai: null, health: null },
    repos: blankRepoChanges(),
    spaceTargets: blankSpaceChanges(),
    limits: from ? [] : ['没有上一条巡检可比'],
  };
}

const repoBrief = r => ({
  path: String(r.path),
  dirty: typeof r.dirty === 'boolean' ? r.dirty : null,
  branch: r.branch == null ? null : String(r.branch),
  head: r.head == null ? null : String(r.head),
  trackedChanges: num(r.trackedChanges),
  untrackedEntries: num(r.untrackedEntries),
  conflicts: num(r.conflicts),
  stashCount: num(r.stashCount),
  upstream: r.upstream == null ? null : String(r.upstream),
  ahead: num(r.ahead),
  behind: num(r.behind),
  isLinkedWorktree: r.isLinkedWorktree === true,
  // statusOk 是后加的字段：更早的巡检没有它，但有布尔 dirty 就说明当时 status 成功。
  statusOk: r.statusOk !== false,
});

function repoState(scan) {
  if (!sectionOk(scan, 'git')) return null;
  const d = scan.sections.git.data;
  if (!d || !Array.isArray(d.repos)) return null;
  const map = new Map();
  for (const r of d.repos) {
    if (!r || typeof r.path !== 'string' || !r.path.trim()) continue;
    map.set(normalizePath(r.path), r);
  }
  const summary = d.summary || {};
  const discovery = d.discovery || {};
  const reported = num(summary.unchecked);
  const inferred = [...map.values()].filter(r => r.statusOk === false || r.dirty == null).length;
  return {
    map,
    truncated: discovery.truncated === true,
    // 发现阶段有目录拒绝访问时，某个仓库没出现在列表里可能只是没扫到，不能当成"不再发现"。
    denied: num(discovery.denied) || 0,
    unchecked: reported == null ? inferred : reported,
  };
}

const repoComplete = state => !state.truncated && state.denied === 0 && state.unchecked === 0;

function repoChangeList(before, after) {
  const changes = [];
  if (typeof before.dirty === 'boolean' && typeof after.dirty === 'boolean' && before.dirty !== after.dirty) changes.push('dirty');
  for (const [key, id, onlyWhenNonZero] of [
    ['trackedChanges', 'tracked', false], ['untrackedEntries', 'untracked', false],
    ['conflicts', 'conflicts', true], ['stashCount', 'stash', true],
  ]) {
    const a = before[key], b = after[key];
    if (num(a) == null || num(b) == null || a === b) continue;
    if (onlyWhenNonZero && !(a > 0 || b > 0)) continue;
    changes.push(id);
  }
  if (before.branch !== after.branch) changes.push('branch');
  if (before.head !== after.head && (before.head != null || after.head != null)) changes.push('head');
  if (before.upstream !== after.upstream) changes.push('upstream');
  else if (before.upstream != null) {
    if (num(before.ahead) != null && num(after.ahead) != null && before.ahead !== after.ahead) changes.push('ahead');
    if (num(before.behind) != null && num(after.behind) != null && before.behind !== after.behind) changes.push('behind');
  }
  if (before.isLinkedWorktree !== after.isLinkedWorktree) changes.push('worktree');
  return changes;
}

const REPO_CHANGE_RANK = {
  dirty: 0, conflicts: 1, branch: 2, head: 3, upstream: 4, ahead: 5, behind: 6,
  tracked: 7, untracked: 8, stash: 9, worktree: 10,
};

function repoChangeRank(row) {
  let best = 99;
  for (const c of row.changes) best = Math.min(best, REPO_CHANGE_RANK[c] ?? 50);
  return best;
}

function repoChanges(from, to, comparable, limits) {
  const out = blankRepoChanges();
  out.comparable = comparable;
  if (!comparable || !from) return out;
  const a = repoState(from), b = repoState(to);
  if (!a || !b) { limits.add('git 仓库明细不可用，未判定仓库级变化'); return out; }
  out.completeBefore = repoComplete(a);
  out.completeAfter = repoComplete(b);
  const keys = [...new Set([...a.map.keys(), ...b.map.keys()])].sort();

  for (const key of keys) {
    const before = a.map.get(key), after = b.map.get(key);
    if (before && after) {
      const x = repoBrief(before), y = repoBrief(after);
      if (!x.statusOk || !y.statusOk || x.dirty == null || y.dirty == null) {
        out.counts.statusUnknown++;
        out.unknown.push(y);
        continue;
      }
      const changes = repoChangeList(x, y);
      if (!changes.length) continue;
      if (x.dirty === false && y.dirty === true) out.counts.dirtyAdded++;
      if (x.dirty === true && y.dirty === false) out.counts.dirtyRemoved++;
      out.changed.push({ path: y.path, changes, before: x, after: y });
      continue;
    }
    if (out.completeBefore && out.completeAfter) {
      if (after) {
        const y = repoBrief(after);
        out.added.push(y);
        if (y.dirty === true) out.counts.discoveredDirty++;
      } else {
        const x = repoBrief(before);
        out.removed.push(x);
        if (x.dirty === true) out.counts.removedDirty++;
      }
    } else if (after) {
      out.counts.notMeasuredAdded++;
    } else {
      out.counts.notMeasuredRemoved++;
    }
  }

  out.changed.sort((x, y) => repoChangeRank(x) - repoChangeRank(y) || x.path.localeCompare(y.path));
  out.added.sort((x, y) => x.path.localeCompare(y.path));
  out.removed.sort((x, y) => x.path.localeCompare(y.path));
  out.unknown.sort((x, y) => x.path.localeCompare(y.path));
  out.counts.added = out.added.length;
  out.counts.removed = out.removed.length;
  out.counts.changed = out.changed.length;

  if (!out.completeBefore || !out.completeAfter) {
    limits.add('git 仓库列表在至少一侧不完整（发现截断或状态未检查），新增与不再发现的工作副本只按「至少」计数');
  }
  if (out.counts.statusUnknown) limits.add(`git 有 ${out.counts.statusUnknown} 个工作副本状态未知，未判定其变化`);
  if (out.counts.notMeasuredAdded || out.counts.notMeasuredRemoved) {
    // 只出现在一侧、而列表本身不完整：无法判定是新增、消失，还是本次没扫到——不写方向结论。
    limits.add(`git 列表不完整：${out.counts.notMeasuredAdded + out.counts.notMeasuredRemoved} 个条目无法归类（可能是新增/不再发现，也可能本次没扫到），未列入明细`);
  }
  if (out.changed.length > MAX_REPO_ROWS) { out.changed = out.changed.slice(0, MAX_REPO_ROWS); out.truncated = true; }
  if (out.added.length > MAX_REPO_ROWS) { out.added = out.added.slice(0, MAX_REPO_ROWS); out.truncated = true; }
  if (out.removed.length > MAX_REPO_ROWS) { out.removed = out.removed.slice(0, MAX_REPO_ROWS); out.truncated = true; }
  if (out.unknown.length > MAX_UNKNOWN_REPOS) { out.unknown = out.unknown.slice(0, MAX_UNKNOWN_REPOS); out.truncated = true; }
  return out;
}

function spaceState(scan) {
  if (!sectionOk(scan, 'space')) return null;
  const d = scan.sections.space.data;
  if (!d || !Array.isArray(d.targets)) return null;
  const map = new Map();
  for (const t of d.targets) {
    if (!t || !t.id) continue;
    map.set(String(t.id), t);
  }
  return map;
}

const targetBrief = t => ({
  id: String(t.id),
  label: t.name ? String(t.name) : String(t.id),
  path: typeof t.path === 'string' ? t.path : null,
  exists: t.exists !== false,
  bytes: num(t.allocatedBytes),
  lowerBound: t.complete !== true || (num(t.denied) || 0) > 0,
});

function spaceChanges(from, to, comparable, limits) {
  const out = blankSpaceChanges();
  out.comparable = comparable;
  if (!comparable || !from) return out;
  const a = spaceState(from), b = spaceState(to);
  if (!a || !b) { limits.add('空间目标明细不可用，未判定空间目标级变化'); return out; }
  const keys = [...new Set([...a.keys(), ...b.keys()])].sort();
  const unknownIds = [];

  for (const key of keys) {
    const before = a.get(key), after = b.get(key);
    if (before && after) {
      const x = targetBrief(before), y = targetBrief(after);
      const comparableTarget = x.bytes != null && y.bytes != null && !x.lowerBound && !y.lowerBound;
      const delta = comparableTarget ? y.bytes - x.bytes : null;
      const existsChanged = x.exists !== y.exists;
      if (delta === 0 && !existsChanged) continue;
      if (delta == null && x.bytes == null && y.bytes == null && !existsChanged) continue;
      if (delta == null) unknownIds.push(y.id);
      out.targets.push({
        id: y.id, label: y.label, path: y.path || x.path,
        before: x.bytes, after: y.bytes, delta,
        lowerBoundBefore: x.lowerBound, lowerBoundAfter: y.lowerBound,
        existsBefore: x.exists, existsAfter: y.exists,
      });
      continue;
    }
    if (after) out.added.push(targetBrief(after));
    else out.removed.push(targetBrief(before));
  }

  out.targets.sort((x, y) => {
    const ax = x.delta == null ? -1 : Math.abs(x.delta);
    const ay = y.delta == null ? -1 : Math.abs(y.delta);
    return ay - ax || x.id.localeCompare(y.id);
  });
  out.added.sort((x, y) => x.id.localeCompare(y.id));
  out.removed.sort((x, y) => x.id.localeCompare(y.id));
  out.counts.added = out.added.length;
  out.counts.removed = out.removed.length;
  out.counts.changed = out.targets.filter(x => x.delta != null && x.delta !== 0).length;
  out.counts.grew = out.targets.filter(x => x.delta != null && x.delta > 0).length;
  out.counts.shrank = out.targets.filter(x => x.delta != null && x.delta < 0).length;
  out.counts.unknown = unknownIds.length;
  if (unknownIds.length) {
    const sample = unknownIds.slice(0, 8).join('、');
    limits.add(`空间目标 ${sample}${unknownIds.length > 8 ? ` 等 ${unknownIds.length} 个` : ''} 至少一侧测量未完成，变化未判定`);
  }
  if (out.targets.length > MAX_SPACE_ROWS) { out.targets = out.targets.slice(0, MAX_SPACE_ROWS); out.truncated = true; }
  if (out.added.length > MAX_SPACE_ROWS) { out.added = out.added.slice(0, MAX_SPACE_ROWS); out.truncated = true; }
  if (out.removed.length > MAX_SPACE_ROWS) { out.removed = out.removed.slice(0, MAX_SPACE_ROWS); out.truncated = true; }
  return out;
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
  // git 发现目录有拒绝访问/截断时，某条发现没出现可能只是没扫到：不能算作"消失"或"新增"。
  const gitDiscoveryIncomplete = scan => {
    if (!scan || !sectionOk(scan, 'git')) return false;
    const disc = scan.sections.git.data && scan.sections.git.data.discovery;
    return !!disc && (disc.truncated === true || (num(disc.denied) || 0) > 0);
  };
  const fromDiscovery = gitDiscoveryIncomplete(from);
  const toDiscovery = gitDiscoveryIncomplete(to);
  if (fromDiscovery || toDiscovery) notMeasured.set('section:git-discovery', 'git 项目发现不完整（截断或有目录拒绝访问），发现的增减无法完全判定');

  if (from) {
    for (const [key, f] of toFindings) {
      const prev = fromFindings.get(key);
      const section = f.section || 'unknown';
      if (!comparable[section]) {
        out.findings.notMeasured.push(brief(f));
        limitFor(section);
        continue;
      }
      if (!prev) {
        if (section === 'git' && fromDiscovery) { out.findings.notMeasured.push(brief(f)); continue; }
        out.findings.added.push(brief(f));
        continue;
      }
      const changes = [];
      if (prev.severity !== f.severity) changes.push('severity');
      if (String(prev.title || '') !== String(f.title || '')) changes.push('title');
      if (pathDigest(prev.paths || []) !== pathDigest(f.paths || [])) changes.push('paths');
      if (changes.length) out.findings.changed.push({ ...brief(f), changes, beforeSeverity: prev.severity });
    }
    for (const [key, f] of fromFindings) {
      if (toFindings.has(key)) continue;
      const section = f.section || 'unknown';
      if (!comparable[section]) {
        out.findings.notMeasured.push(brief(f));
        limitFor(section);
      } else if (section === 'git' && toDiscovery) {
        out.findings.notMeasured.push(brief(f));
      } else out.findings.removed.push(brief(f));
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
    const row = (a, b) => {
      const lowerBoundBefore = !!(a && a.lowerBound), lowerBoundAfter = !!(b && b.lowerBound);
      // 任一侧是下界时相减不是确定变化：只给两端的账面数，delta 记 null。
      const certain = !lowerBoundBefore && !lowerBoundAfter;
      return { before: a && a.bytes, after: b && b.bytes, delta: certain ? delta(a && a.bytes, b && b.bytes) : null,
        lowerBoundBefore, lowerBoundAfter };
    };
    out.metrics.cleanup = { A: row(cfa.A, cta.A), B: row(cfa.B, cta.B) };
    const bounded = x => x && (x.lowerBoundBefore || x.lowerBoundAfter);
    if (bounded(out.metrics.cleanup.A) || bounded(out.metrics.cleanup.B)) {
      out.limits.push('清理分级 A/B 至少一侧是下界（测量未完成），未计算确定增减');
    }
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

  const detailLimits = new Set();
  out.repos = repoChanges(from, to, comparable.git, detailLimits);
  out.spaceTargets = spaceChanges(from, to, comparable.space, detailLimits);
  const hasSectionLimit = section => out.limits.some(x => String(x).startsWith(`${section} 在本次或上次未实测`));
  if (from && !comparable.git && !hasSectionLimit('git')) detailLimits.add('git 在本次或上次未实测，未判定仓库级变化');
  if (from && !comparable.space && !hasSectionLimit('space')) detailLimits.add('空间在本次或上次未实测，未判定空间目标级变化');

  out.limits = [...new Set([...out.limits, ...detailLimits])];
  return out;
}

module.exports = { diffScans, sectionOk };
