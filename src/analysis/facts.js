'use strict';
const U = require('./pure');
const DP = require('../rules/diskPolicy');
const { SEVERITIES } = require('./constants.js');
const { inside, isNum, measureState, objs, samePath, str, sumKnown, uniq } = require('./lib.js');

// ---------- 事实提取（每个区块各自容错） ----------

function diskFacts(sys, th, historyTail = null) {
  if (!sys) return null;
  const vols = [];
  // 数据不全的卷不能被静默丢掉：结论层必须能说"这几块盘本次没参与判定"。
  const skipped = [];
  for (const v of objs(sys.volumes)) {
    if (typeof v.letter !== 'string' || !v.letter) continue;      // 连盘符都没有：脏数据，不是"未判定的卷"
    const letter = String(v.letter).toUpperCase();
    const reason = (!isNum(v.sizeBytes) || v.sizeBytes <= 0) ? '容量数据缺失或非法'
      : !isNum(v.freeBytes) ? '剩余空间缺失' : null;
    if (reason) { skipped.push({ letter, reason }); continue; }
    const pct = isNum(v.freePct) ? v.freePct : Math.round((v.freeBytes / v.sizeBytes) * 1000) / 10;
    const freeGiB = U.toGiB(v.freeBytes);
    // 迟滞：上一次已在告警，就要越过恢复线才解除（恢复线 = 告警线 × diskFreeRecoverFactor）
    const prev = DP.prevAlertedFrom(historyTail, letter, th);
    const st = DP.evaluate({ sizeBytes: v.sizeBytes, freeBytes: v.freeBytes }, th, prev);
    vols.push(Object.assign({}, v, { letter, pct, freeGiB, low: st.alert, held: st.held, recovered: st.recovered,
      prevAlerted: prev, recoverPctGiB: st.recoverPctGiB }));
  }
  const groups = (Array.isArray(sys.sharedDiskGroups) ? sys.sharedDiskGroups : [])
    .map(g => (Array.isArray(g) ? g.map(String) : [])).filter(g => g.length > 1);
  return { vols, low: vols.filter(v => v.low), groups, disks: objs(sys.physicalDisks), skipped };
}

/** 已列出的 dirty 仓库按改动类型分开。trackedChanges 不是数字时记为未知，不当成 0。 */
function classifyDirty(repos) {
  const tracked = [];
  const untrackedOnly = [];
  const unknown = [];
  for (const r of objs(repos)) {
    if (!r.dirty) continue;
    if (isNum(r.trackedChanges) && r.trackedChanges > 0) tracked.push(r);
    else if (isNum(r.trackedChanges) && r.trackedChanges === 0 && isNum(r.untrackedEntries) && r.untrackedEntries > 0) untrackedOnly.push(r);
    else unknown.push(r);
  }
  return { tracked, untrackedOnly, unknown };
}

function byTrackedDesc(a, b) {
  return ((b.trackedChanges || 0) - (a.trackedChanges || 0)) || ((b.untrackedEntries || 0) - (a.untrackedEntries || 0));
}

function gitFacts(git) {
  if (!git) return null;
  const repos = objs(git.repos);
  const sum = git.summary && typeof git.summary === 'object' ? git.summary : {};
  const n = (v, fb) => (isNum(v) ? v : fb);
  const dirtyRepos = repos.filter(r => r.dirty);
  const dirtyShape = classifyDirty(dirtyRepos);
  const linked = repos.filter(r => r.isLinkedWorktree);
  const linkedDirty = linked.filter(r => r.dirty);
  const conflictRepos = repos.filter(r => isNum(r.conflicts) && r.conflicts > 0);
  const wtEntries = repos.flatMap(r => objs(r.worktrees));
  return {
    repos, dirtyRepos, linked, linkedDirty, conflictRepos, wtEntries,
    trackedDirty: dirtyShape.tracked,
    untrackedOnly: dirtyShape.untrackedOnly,
    unknownDirty: dirtyShape.unknown,
    total: n(sum.total, repos.length),
    dirty: n(sum.dirty, dirtyRepos.length),
    clean: n(sum.clean, repos.filter(r => r.dirty === false).length),
    // status 失败的仓库状态未知：不能算干净，也不能算有改动。
    unchecked: n(sum.unchecked, repos.filter(r => r.dirty == null).length),
    linkedCount: n(sum.linkedWorktrees, linked.length),
    linkedDirtyCount: n(sum.linkedDirty, linkedDirty.length),
    conflicts: n(sum.conflicts, sumKnown(conflictRepos.map(r => r.conflicts))),
    ahead: n(sum.aheadOfUpstream, repos.filter(r => isNum(r.ahead) && r.ahead > 0).length),
    invalid: objs(git.invalidMarkers),
    detachedLinked: linked.filter(r => r.detached),
    prunable: wtEntries.filter(w => w.prunable),
    missingWt: wtEntries.filter(w => w.exists === false),
    discovery: git.discovery && typeof git.discovery === 'object' ? git.discovery : null,
  };
}

/** 多份安装里哪一份是当前首选：primary 或其包装目标落在哪份安装的 root 下。 */
function preferredInstall(agent) {
  const installs = objs(agent && agent.installs);
  if (!installs.length) return null;
  const res = objs(agent.resolutions).find(r => samePath(r.path, agent.primary));
  for (const p of [agent.primary, res && res.wrapperTarget]) {
    const hit = p && installs.find(i => inside(i.root, p));
    if (hit) return hit;
  }
  if (res) {
    const same = installs.filter(i => i.manager === res.manager);
    if (same.length === 1) return same[0];
  }
  return installs.find(i => i.onPath) || installs[0];
}

// 采集层会把「旧版不在 PATH 上 / 同版本并存」的多份安装降为 low，这里沿用；最高只到 medium。
function issueSeverity(issues, fallback) {
  let best = -1;
  for (const i of issues) {
    const k = SEVERITIES.indexOf(i.severity);
    if (k >= 0 && (best < 0 || k < best)) best = k;
  }
  return best < 0 ? fallback : SEVERITIES[Math.max(best, 1)];
}

function entryFacts(agents, cfg) {
  if (!agents) return null;
  const cli = objs(agents.cli);
  const cfgAgents = objs(cfg.cliAgents);
  const f = { cli, broken: [], multi: [], disabled: [], other: [], quarantined: [] };
  for (const a of cli) {
    const issues = objs(a.issues);
    const of = code => issues.filter(i => i.code === code);
    const conf = cfgAgents.find(c => c.id === a.id || (c.command && c.command === a.command)) || null;
    if (of('broken-wrapper').length || a.status === 'broken') f.broken.push({ agent: a, issues: of('broken-wrapper'), conf });
    if (of('multiple-installs').length) {
      const sev = issueSeverity(of('multiple-installs'), 'medium');
      f.multi.push({ agent: a, issues: of('multiple-installs'), severity: sev, major: sev === 'medium' });
    }
    if (of('disabled-wrapper').length) f.disabled.push({ agent: a, issues: of('disabled-wrapper') });
    if (a.status === 'missing' && conf && conf.reinstall && objs(a.resolutions).some(r => r.kind === 'disabled' && /disabled-by-compter-manager$/i.test(str(r.path)))) {
      f.quarantined.push({ agent: a, conf });
    }
    for (const code of ['shadowed', 'version-query-failed']) {
      if (of(code).length) f.other.push({ agent: a, code, issues: of(code) });
    }
  }
  f.mismatches = objs(agents.extraCommands).filter(c => c.matchesExpect === false);
  f.codexCli = cli.find(a => a.id === 'codex' && a.status !== 'missing') || null;
  f.backends = objs(agents.codexBackends);
  const bv = f.backends.map(b => b.version).filter(Boolean);
  f.codexDiffers = !!(f.codexCli && f.codexCli.version && bv.length && !bv.includes(f.codexCli.version));
  f.tools = {};
  for (const t of objs(agents.managementTools)) if (t.id) f.tools[t.id] = t;
  f.pathDirs = objs(agents.pathDirs);
  f.desktop = objs(agents.desktop);
  // 影响当前使用的入口问题（不含仅有旧版残留的 low 级多份安装）；shadowed 与入口建议的口径一致。
  f.majorCount = f.broken.length + f.multi.filter(m => m.major).length + f.mismatches.length
    + f.other.filter(o => o.code === 'shadowed').length;
  return f;
}

function spaceFacts(space) {
  if (!space) return null;
  const targets = objs(space.targets);
  const cs = space.codexStandalone && typeof space.codexStandalone === 'object' ? space.codexStandalone : null;
  const versions = cs ? objs(cs.versions) : [];
  const oldCodex = versions.filter(v => v.keep === false && !v.isCurrent);
  const find = id => targets.find(t => t.id === id) || null;
  const findPart = id => { for (const t of targets) for (const p of objs(t.parts)) if (p.id === id) return p; return null; };
  return {
    targets, find, findPart,
    // 某个目标或子项的统计是否只是下界（未完成或有拒绝访问）
    lower: id => { const m = find(id) || findPart(id); return !!(m && measureState(m).lowerBound); },
    buildDirs: objs(space.buildDirs),
    buildSummary: objs(space.buildSummary),
    cs, versions, oldCodex,
    oldCodexBytes: sumKnown(oldCodex.map(v => v.allocatedBytes)),
    // 旧版本里有未知或下界时，合计也只能算下界；全部未知则为未知
    oldCodexState: (() => {
      const st = oldCodex.map(v => measureState(v));
      const known = st.filter(x => x.known);
      return { lowerBound: known.length > 0 && (known.length < st.length || known.some(x => x.lowerBound)), unknown: st.length > 0 && !known.length };
    })(),
  };
}

/** AI 数据治理事实（agents.ai，见 src/collectors/aiData.js）。缺失时返回 null，不把未采集当成 0。 */
function aiFacts(ai) {
  if (!ai || typeof ai !== 'object') return null;
  const tools = objs(ai.tools);
  const roots = objs(ai.versions && ai.versions.roots);
  const oldRoots = roots.filter(r => r && r.exists === true && r.pinVerified === true && isNum(r.oldCount) && r.oldCount > 0);
  const oldCount = isNum(ai.versions && ai.versions.oldCount) ? ai.versions.oldCount
    : oldRoots.reduce((s, r) => s + (isNum(r.oldCount) ? r.oldCount : 0), 0);
  const oldBytes = isNum(ai.versions && ai.versions.oldBytes) ? ai.versions.oldBytes : null;
  const pinUnknown = objs(ai.versions && ai.versions.pinUnknown);
  const claude = ai.sessions && ai.sessions.claude && typeof ai.sessions.claude === 'object' ? ai.sessions.claude : null;
  const codex = ai.sessions && ai.sessions.codex && typeof ai.sessions.codex === 'object' ? ai.sessions.codex : null;
  const opencode = ai.sessions && ai.sessions.opencode && typeof ai.sessions.opencode === 'object' ? ai.sessions.opencode : null;
  const staleState = s => {
    if (!s || typeof s !== 'object' || !isNum(s.staleFiles) || !isNum(s.staleBytes)) {
      return { known: false, lowerBound: false, files: 0, bytes: 0 };
    }
    // 未完成或有读取失败的项没计入统计：数字只能当下界，不能当精确值。
    const lowerBound = s.truncated === true || s.complete === false || (isNum(s.denied) && s.denied > 0);
    return { known: true, lowerBound, files: s.staleFiles, bytes: s.staleBytes };
  };
  const staleStates = [staleState(claude), staleState(codex)];
  const knownStale = staleStates.filter(x => x.known);
  // 两个工具都未知时合计未知（null），不能写成 0；只有一个已知时合计是下界。
  const staleFiles = knownStale.length ? knownStale.reduce((n, x) => n + x.files, 0) : null;
  const staleBytes = knownStale.length ? knownStale.reduce((n, x) => n + x.bytes, 0) : null;
  const staleLowerBound = knownStale.some(x => x.lowerBound) || knownStale.length < staleStates.length;
  const staleUnknown = knownStale.length === 0;
  // 会话完整性要覆盖拒绝访问与 opencode 数据库状态，不能只看 truncated。
  const claudeIncomplete = !claude || claude.truncated === true || (isNum(claude.denied) && claude.denied > 0);
  const codexIncomplete = !codex || codex.complete === false || (isNum(codex.denied) && codex.denied > 0);
  const opencodeIncomplete = !!(opencode && opencode.error);
  const sessionsComplete = !claudeIncomplete && !codexIncomplete && !opencodeIncomplete;
  const uncheckedRoots = roots.filter(r => r && r.exists === null);
  return {
    raw: ai, tools, roots, oldRoots, oldCount, oldBytes,
    oldLowerBound: !!(ai.versions && ai.versions.oldLowerBound), oldUnknown: isNum(ai.versions && ai.versions.oldUnknown) ? ai.versions.oldUnknown : 0,
    pinUnknown, claude, codex, opencode, staleFiles, staleBytes, staleLowerBound, staleUnknown, sessionsComplete,
    uncheckedRoots, versionsComplete: ai.complete !== false && uncheckedRoots.length === 0,
    toolsFound: tools.filter(t => t && t.exists === true).length,
  };
}

// Get-ScheduledTask 的 State 枚举名。界面与报告译成中文；未知值原样保留，不猜测。

function procFacts(proc, th) {
  if (!proc) return null;
  const groups = objs(proc.groups);
  const st = proc.startup && typeof proc.startup === 'object' ? proc.startup : {};
  const startupDisabled = [];
  for (const s of objs(st.startupFolder)) if (s.enabled === false && s.name) startupDisabled.push(String(s.name));
  for (const r of objs(st.runKeys)) if (r.enabled === false && r.name) startupDisabled.push(r.hive ? `${r.hive} ${r.name}` : String(r.name));
  const hits = objs(proc.protectedHits);
  const protectedTasks = new Set(hits.filter(h => h.kind === 'task' && h.name).map(h => String(h.name).toLowerCase()));
  const tasksDisabled = [];
  const seenTask = new Set();
  for (const t of objs(st.scheduledTasks)) {
    if (t.state !== 'Disabled' || !t.name) continue;
    const name = String(t.name);
    const key = name.toLowerCase();
    if (seenTask.has(key)) continue;
    seenTask.add(key);
    tasksDisabled.push(name);
  }
  return {
    groups,
    large: groups.filter(g => isNum(g.privateBytes) && g.privateBytes > th.processGroupWarnMiB * U.MiB),
    hits,
    startupDisabled: uniq(startupDisabled),
    tasksDisabled,
    tasksDisabledProtected: tasksDisabled.filter(n => protectedTasks.has(n.toLowerCase())),
  };
}

function devFacts(dev) {
  if (!dev) return null;
  const tools = {};
  for (const t of objs(dev.tools)) if (t.id) tools[t.id] = t;
  // wsl 透传给已知大资产分类：注册表登记的发行版数据目录才是 WSL 磁盘的真实位置。
  return { tools, wsl: dev.wsl || null };
}

// devenv 未采集时返回 null（未知），否则返回是否找到。
const toolFound = (facts, id) => (facts.dev ? !!(facts.dev.tools[id] && facts.dev.tools[id].found) : null);
module.exports = { diskFacts, classifyDirty, byTrackedDesc, gitFacts, preferredInstall, issueSeverity, entryFacts, spaceFacts, aiFacts, procFacts, devFacts, toolFound };
