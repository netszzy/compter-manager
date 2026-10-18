'use strict';
// 分析层：把巡检各区块归纳为发现、清理分级、勿动清单与下一步建议。
// 纯函数、同步、不访问磁盘；任一区块缺失或出错只降级并写进 coverage，不抛异常。

const U = require('./util');
const DP = require('./rules/diskPolicy');
const KI = require('./rules/knownItems');
const BAT = require('./rules/battery');

const SECTION_IDS = ['system', 'processes', 'devenv', 'agents', 'git', 'space', 'health'];
const SECTION_TITLES = {
  system: '系统与磁盘', processes: '进程与启动项', devenv: '开发环境',
  agents: 'Agent 安装与入口', git: '项目、Git 与 Worktree', space: '缓存与空间', health: '硬件健康',
};
const DEFAULT_THRESHOLDS = {
  diskFreeWarnPct: 15, diskFreeWarnGiB: 60, diskFreeRecoverFactor: 1.5, processGroupWarnMiB: 3072,
  hddPowerOnWarnHours: 20000, hddTempWarnC: 55, ssdTempWarnC: 70, gpuTempWarnC: 85,
};
const SEVERITIES = ['high', 'medium', 'low', 'info'];
const RISKS = ['none', 'low', 'medium', 'high'];

// 与 src/actions 动作目录一致；这里只用于推导建议的整体风险。
const ACTION_RISK = {
  'launch.version-center': 'none', 'launch.orcaterm': 'none', 'launch.procexp': 'none', 'launch.wiztree': 'none',
  'open.storage-sense': 'none', 'open.url': 'none', 'open.folder': 'none',
  'export.report': 'none', 'export.protect-list': 'none', 'pane.trial-checklist': 'none',
  'entry.quarantine-wrapper': 'low', 'entry.quarantine-shadowed': 'low', 'entry.reinstall': 'medium', 'entry.remove-duplicate': 'medium',
  'cache.npm-clean': 'medium', 'cache.pip-purge': 'medium', 'cache.uv-prune': 'medium', 'cache.pnpm-prune': 'medium',
  'build.quarantine': 'medium', 'codex.quarantine-old': 'medium', 'quarantine.purge': 'high',
  'ai.quarantine-old': 'medium', 'process.end': 'high', 'process.force-end': 'high',
  'tools.install-wiztree': 'medium', 'tools.install-procexp': 'medium',
  'git.quarantine-marker': 'medium', 'path.user-clean': 'medium',
};
// spaceTargets / parts 的 id 到动作的映射（_npx 故意没有动作）。
const TARGET_ACTION = {
  'npm-cacache': 'cache.npm-clean', 'pip-cache': 'cache.pip-purge', 'uv-cache': 'cache.uv-prune',
  'pnpm-store-c': 'cache.pnpm-prune', 'pnpm-store-e': 'cache.pnpm-prune',
};
const PNPM_STORE = { 'pnpm-store-c': 'c', 'pnpm-store-e': 'e' };
const BUILD_KIND_LABEL = { 'cargo-target': 'Rust 构建目录', 'next-build': 'Next.js 构建产物' };
const MANAGER_LABEL = {
  npm: 'npm 全局包', pnpm: 'pnpm 全局包', native: '用户目录原生程序', standalone: '独立安装',
  'desktop-bundled': '桌面应用配套', unknown: '未知',
};

// ---------- 小工具 ----------

const arr = v => (Array.isArray(v) ? v.filter(x => x != null && typeof x === 'object' || typeof x === 'string') : []);
const objs = v => (Array.isArray(v) ? v.filter(x => x && typeof x === 'object') : []);
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const str = v => (v == null ? '' : String(v));
const groupDigits = s => s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

function fmtNum(n, digits = 2) {
  if (!isNum(n)) return '未知';
  const [i, d] = Math.abs(n).toFixed(digits).split('.');
  return (n < 0 ? '-' : '') + groupDigits(i) + (d ? '.' + d : '');
}
const fmtInt = n => (isNum(n) ? (n < 0 ? '-' : '') + groupDigits(String(Math.round(Math.abs(n)))) : '未知');
const fmtGiB = b => (isNum(b) ? `${fmtNum(U.toGiB(b))} GiB` : '未知');
const fmtMiB = b => (isNum(b) ? `${fmtNum(U.toMiB(b))} MiB` : '未知');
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

/** 把 Measure 解释成「已知 / 下界 / 未知」，未知绝不当成 0。 */
function measureState(m) {
  if (!m || typeof m !== 'object') return { known: false, bytes: null, lowerBound: false, label: '本次未采集' };
  if (m.exists === false) return { known: true, bytes: 0, lowerBound: false, missing: true, label: '不存在' };
  const bytes = isNum(m.allocatedBytes) ? m.allocatedBytes : null;
  const denied = isNum(m.denied) && m.denied > 0;
  const incomplete = m.complete === false;
  if (bytes == null || ((incomplete || denied) && bytes === 0)) {
    return { known: false, bytes: null, lowerBound: false, label: denied ? '未知（当前权限无法读取）' : '未知（扫描未完成）' };
  }
  if (incomplete || denied) return { known: true, bytes, lowerBound: true, label: `至少 ${fmtGiB(bytes)}` };
  return { known: true, bytes, lowerBound: false, label: fmtGiB(bytes) };
}

function sectionInfo(scan, id) {
  const s = scan && scan.sections && typeof scan.sections === 'object' ? scan.sections[id] : null;
  if (!s || typeof s !== 'object') return { id, status: 'missing', data: null, usable: false, sec: null };
  const usable = s.data != null && typeof s.data === 'object' && s.status !== 'error' && s.status !== 'skipped';
  return { id, status: s.status || 'unknown', data: usable ? s.data : null, usable, sec: s };
}

function maxRisk(actions) {
  let r = 0;
  for (const a of actions) r = Math.max(r, RISKS.indexOf(ACTION_RISK[a.actionId] || 'none'));
  return RISKS[r];
}

const act = (actionId, params, label, available, reason = null) =>
  ({ actionId, params: params || {}, label, available: !!available, reason: reason || null });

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
    clean: n(sum.clean, repos.length - dirtyRepos.length),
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
  // 影响当前使用的入口问题（不含仅有旧版残留的 low 级多份安装）
  f.majorCount = f.broken.length + f.multi.filter(m => m.major).length + f.mismatches.length;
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
  const staleFiles = (claude && isNum(claude.staleFiles) ? claude.staleFiles : 0)
    + (codex && isNum(codex.staleFiles) ? codex.staleFiles : 0);
  const staleBytes = (claude && isNum(claude.staleBytes) ? claude.staleBytes : 0)
    + (codex && isNum(codex.staleBytes) ? codex.staleBytes : 0);
  const sessionsComplete = !(claude && claude.truncated) && !(codex && codex.complete === false);
  const uncheckedRoots = roots.filter(r => r && r.exists === null);
  return {
    raw: ai, tools, roots, oldRoots, oldCount, oldBytes,
    oldLowerBound: !!(ai.versions && ai.versions.oldLowerBound), oldUnknown: isNum(ai.versions && ai.versions.oldUnknown) ? ai.versions.oldUnknown : 0,
    pinUnknown, claude, codex, opencode, staleFiles, staleBytes, sessionsComplete,
    uncheckedRoots, versionsComplete: ai.complete !== false && uncheckedRoots.length === 0,
    toolsFound: tools.filter(t => t && t.exists === true).length,
  };
}

// Get-ScheduledTask 的 State 枚举名。界面与报告译成中文；未知值原样保留，不猜测。
const TASK_STATE_LABEL = { Disabled: '已禁用', Ready: '就绪', Running: '运行中', Queued: '排队' };
function taskStateLabel(state) {
  if (state == null || state === '') return '状态未知';
  return TASK_STATE_LABEL[state] || `状态 ${state}`;
}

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

// ---------- 清理分级 ----------

function emptyCleanup() {
  return {
    tiers: [
      { tier: 'A', title: 'A 级：可先申请批准', items: [], totalBytes: 0, lowerBound: false, unknownItems: 0 },
      { tier: 'B', title: 'B 级：需项目级确认后处理', items: [], totalBytes: 0, lowerBound: false, unknownItems: 0 },
      { tier: 'C', title: 'C 级：默认不动', items: [], totalBytes: 0, lowerBound: false, unknownItems: 0 },
    ],
    notAdded: [],
  };
}

// 把一项计入分级合计：未知项不加数字但让合计变成下界；全部未知时合计为 null（未知，不是 0）
function countInto(tier, ms) {
  if (ms.known && ms.bytes != null) {
    tier.totalBytes += ms.bytes;
    tier.knownItems = (tier.knownItems || 0) + 1;
    if (ms.lowerBound) tier.lowerBound = true;
  } else {
    tier.unknownItems += 1;
  }
}
function finishTier(tier) {
  if (tier.unknownItems && !tier.knownItems) tier.totalBytes = null;
  else if (tier.unknownItems) tier.lowerBound = true;
  delete tier.knownItems;
  return tier;
}

function sizeText(ms) {
  if (!ms.known) return '大小未知';
  return ms.lowerBound ? `至少 ${fmtGiB(ms.bytes)}` : fmtGiB(ms.bytes);
}

// 不相加的原因：未完成扫描、无权限、硬链接、年龄、口径未确认。
function reasonsFor(u, ms) {
  const why = [];
  if (!ms.known) why.push(u.denied > 0 ? '当前权限无法读取，不能记成 0' : '扫描未完成，不能记成 0');
  else if (u.complete === false) why.push(`扫描未完成${u.truncatedReason === 'time-budget' ? '（达到时间预算）' : ''}，只是下界`);
  else if (u.denied > 0) why.push(`${u.denied} 处访问失败，只是下界`);
  if (isNum(u.logicalBytes) && isNum(u.allocatedBytes) && u.allocatedBytes > 0 && u.logicalBytes > u.allocatedBytes * 1.2) {
    why.push(`逻辑大小约 ${fmtGiB(u.logicalBytes)}，存在硬链接复用`);
  }
  if (isNum(u.externalHardlinkBytes) && u.externalHardlinkBytes > 0) {
    why.push(`约 ${fmtGiB(u.externalHardlinkBytes)} 存在目录外硬链接引用，清理不能回收全部`);
  }
  if (u.category === 'temp') {
    why.push(isNum(u.oldBytes) && u.oldBytes > 0
      ? `其中约 ${fmtGiB(u.oldBytes)} 修改时间超过 ${u.oldDays || 30} 天，但年龄不是删除许可`
      : '年龄不是删除许可');
  }
  if (u.category === 'runtime') why.push('包含当前运行时及旧／临时目录，口径未确认，不能整体删除');
  if (u.category === 'wsl') why.push('WSL 虚拟磁盘与发行版数据，不是普通缓存');
  if (u.id === 'npm-npx') why.push('不宜与内容缓存一起盲删');
  if (TARGET_ACTION[u.id] && u.tier === 'B') why.push(`只用原管理器命令处理${u.manager ? `（${u.manager}）` : ''}，按实际占用复核`);
  return why;
}

/** 已知大资产的目录上下文：环境变量之外，把注册表登记的发行版目录与配置里声明为 WSL 的目标一起喂进去。 */
function knownItemContext(facts) {
  const wsl = facts && facts.dev && facts.dev.wsl;
  const distros = Array.isArray(wsl && wsl.distros) ? wsl.distros.map(d => d && d.basePath) : [];
  const targets = facts && facts.space && Array.isArray(facts.space.targets)
    ? facts.space.targets.filter(t => t && t.category === 'wsl').map(t => t.path) : [];
  return KI.context(process.env, { wslDataPaths: [...distros, ...targets].filter(Boolean) });
}

function buildCleanup(facts, cfg) {
  const out = emptyCleanup();
  const [A, B, C] = out.tiers;
  const sp = facts.space;
  const g = facts.git;
  const ki = knownItemContext(facts);
  const bucket = { build: [], codex: [], ai: [], targetsB: [], nodeModules: [] };

  if (sp) {
    for (const t of sp.targets) {
      if (t.exists === false) continue;
      const tier = t.tier || 'C';
      if (tier === 'A' || tier === 'B') {
        const parts = objs(t.parts);
        const units = parts.length
          ? parts.map(p => Object.assign({}, p, { category: t.category, manager: t.manager, tier: p.tier || tier }))
          : [t];
        for (const u of units) {
          const ms = measureState(u);
          const actionId = TARGET_ACTION[u.id] || null;
          if (u.tier === 'A') {
            A.items.push({
              id: u.id, name: u.name, path: u.path, bytes: ms.bytes, actionId, lowerBound: !!ms.lowerBound, unknown: !ms.known,
              note: `需批准、占用检查和恢复条件确认，不等于已可回收空间；缓存可重新下载，不等于逐字节恢复${ms.lowerBound ? '；统计只是下界' : ''}`,
            });
            countInto(A, ms);
          } else {
            const why = reasonsFor(u, ms);
            bucket.targetsB.push({ id: u.id, name: u.name, path: u.path, bytes: ms.bytes, actionId, lowerBound: !!ms.lowerBound, unknown: !ms.known, note: why.join('；') || '需项目级确认' });
            out.notAdded.push(`${u.name} ${sizeText(ms)}：${why.join('；') || '需项目级确认'}；未相加`);
          }
        }
      } else {
        const ms = measureState(t);
        const notes = {
          session: '会话、认证与配置：只统计存在性和大小，默认保护',
          temp: '年龄不是删除许可；系统临时文件交给存储感知',
          runtime: '包含当前运行时，不能整体删除',
          wsl: 'WSL 虚拟磁盘，不是普通缓存',
        };
        C.items.push({ id: t.id, name: t.name, path: t.path, bytes: ms.bytes, actionId: null, lowerBound: !!ms.lowerBound, unknown: !ms.known,
          note: (notes[t.category] || '默认不动') + (ms.known ? (ms.lowerBound ? '；统计只是下界' : '') : '；大小未知，不能记成 0') });
        if (t.category !== 'session') out.notAdded.push(`${t.name} ${sizeText(ms)}：${reasonsFor(t, ms).join('；') || '默认不动'}；未相加`);
      }
    }

    for (const b of sp.buildDirs) {
      const ms = measureState(b);
      const eligible = b.trackedFiles === 0 && b.ignored === true;
      const item = {
        id: `build-dir:${b.path}`, name: `${BUILD_KIND_LABEL[b.kind] || '构建目录'} ${basename(b.path)}`,
        path: b.path, bytes: ms.bytes, actionId: eligible ? 'build.quarantine' : null, lowerBound: !!ms.lowerBound, unknown: !ms.known,
        note: eligible
          ? '无已跟踪文件、命中忽略规则；仍需检查文件占用、运行依赖和重建条件'
          : `不满足隔离前置（已跟踪文件 ${isNum(b.trackedFiles) ? b.trackedFiles : '未知'}，忽略规则${b.ignored === true ? '命中' : '未命中或未知'}）`,
      };
      bucket.build.push(item);
      if (eligible) countInto(B, ms);
      else out.notAdded.push(`${b.path} ${sizeText(ms)}：${item.note}；未相加`);
    }

    if (sp.oldCodex.length) {
      bucket.codex.push({
        id: 'codex-old-versions', name: `Codex 独立 CLI 旧版本（${sp.oldCodex.length} 个）`,
        path: sp.cs.root || null, bytes: sp.oldCodexState.unknown ? null : sp.oldCodexBytes, actionId: 'codex.quarantine-old',
        lowerBound: sp.oldCodexState.lowerBound, unknown: sp.oldCodexState.unknown,
        note: '保留当前版与上一版；需确认 current 不指向它们、没有进程从这些目录运行',
      });
      countInto(B, sp.oldCodexState.unknown ? { known: false } : { known: true, bytes: sp.oldCodexBytes, lowerBound: sp.oldCodexState.lowerBound });
    }

    // 3.4：Codex 之外的 AI 版本根也进入 B 级；每个根单独隔离，保留 current 与上一版。
    const ai = facts.ai;
    if (ai) {
      for (const r of ai.oldRoots) {
        if (!r || r.id === 'codex-standalone' || !(Number(r.oldCount) > 0)) continue;
        const ms = { known: isNum(r.oldBytes), bytes: isNum(r.oldBytes) ? r.oldBytes : null, lowerBound: !!r.oldLowerBound };
        bucket.ai.push({
          id: `ai-old:${r.id}`, name: `${r.tool} 旧版本（${fmtInt(r.oldCount)} 个）`, path: r.root || null,
          bytes: ms.bytes, actionId: 'ai.quarantine-old', lowerBound: ms.lowerBound, unknown: !ms.known,
          note: '保留 current 与上一版；需确认没有进程从这些旧版本目录运行',
        });
        countInto(B, ms.known ? ms : { known: false });
      }
    }

    for (const s of sp.buildSummary) {
      const label = s.kind === 'node-modules' ? `${fmtInt(s.count)} 个 node_modules 目录` : `${fmtInt(s.count)} 个 Python 虚拟环境类目录`;
      const incomplete = s.complete === false ? '（扫描未完成，只是下界）' : '';
      out.notAdded.push(`${label}逻辑大小约 ${fmtGiB(s.logicalBytes)}${incomplete}：包含不同项目及部分备份中的副本，不加入承诺释放量`);
      if (s.kind === 'node-modules') {
        bucket.nodeModules.push({ id: 'node-modules', name: label, path: null, bytes: isNum(s.allocatedBytes) ? s.allocatedBytes : null,
          actionId: null, note: '仅限确认不再使用的项目，需项目级确认；无批量动作' });
      }
    }
  }
  B.items.push(...bucket.build, ...bucket.nodeModules, ...bucket.codex, ...bucket.ai, ...bucket.targetsB);

  // C 级其余默认不动项：未提交工作、.git/数据库、模型与业务数据、代理远控沙箱服务。
  const cHead = [];
  const cTail = [];
  if (g) {
    for (const r of g.linkedDirty) {
      cHead.push({ id: `worktree:${r.path}`, name: '有改动的附加 Worktree', path: r.path,
        bytes: isNum(r.allocatedBytes) ? r.allocatedBytes : null, actionId: null,
        note: `已跟踪改动 ${fmtInt(r.trackedChanges)}，未跟踪条目 ${fmtInt(r.untrackedEntries)}` });
    }
    if (g.dirty > 0) {
      cHead.push({ id: 'dirty-repos', name: `${fmtInt(g.dirty)} 个有改动的工作副本`, path: null, bytes: null, actionId: null,
        note: 'Worktree 与未提交代码默认保护，清单见「导出必须保留清单」' });
    }
  }
  cHead.push({ id: 'git-and-databases', name: '.git、数据库及 WAL／SHM', path: null, bytes: null, actionId: null,
    note: '运行中的 SQLite 不能只复制主数据库文件就宣称获得一致备份' });
  const venv = sp ? sp.buildSummary.find(s => s.kind === 'python-venv') : null;
  const dataPaths = classifyProtected(cfg).data.filter(p => !/\\wsl$/i.test(p));
  cHead.push({ id: 'models-business-data', name: '模型、虚拟环境、业务数据、原始素材和交付文件', path: null,
    bytes: null, actionId: null,
    note: [dataPaths.length ? `含保护路径 ${dataPaths.join('、')}` : '', venv ? `虚拟环境逻辑大小约 ${fmtGiB(venv.logicalBytes)}` : '']
      .filter(Boolean).join('；') || '不能归为普通缓存' });
  const hits = facts.proc ? facts.proc.hits : [];
  cTail.push({ id: 'protected-services', name: '代理、远控、沙箱和业务服务', path: null, bytes: null, actionId: null,
    note: hits.length ? uniq(hits.map(h => h.name)).join('、') : '代理、远控、Hyper-V/WSL 及业务任务不属于清理对象' });
  // 会话目录排在最前，其余 C 级目标（Temp/运行时/WSL）放在模型与业务数据之后。
  const sessions = C.items.filter(i => sp && (sp.find(i.id) || {}).category === 'session');
  // WSL 数据不在默认目录时也要留在勿动清单里，只是没有测量值。
  if (!C.items.some(i => sp && (sp.find(i.id) || {}).category === 'wsl')) {
    cTail.unshift({ id: 'wsl-disk', name: 'WSL 虚拟磁盘', path: null, bytes: null, actionId: null,
      note: '本次未在默认目录测到 WSL 数据；无论位置在哪，都不是普通缓存' });
  }
  const others = C.items.filter(i => !sessions.includes(i));
  C.items = [...sessions, ...cHead, ...others, ...cTail];
  // 已知大资产标签：只补"这是什么"，不改 tier、不改 actionId、不参与可清性与删除判定。
  for (const it of [...A.items, ...B.items, ...C.items]) {
    const known = KI.classify(it.path, { context: ki });
    if (known.kind === null) continue;
    it.knownItem = known.kind;
    it.note = KI.noteWith(it.note, known);
  }
  finishTier(A);
  finishTier(B);
  delete C.knownItems;
  return out;
}

// config.protectedPaths 分成：会话配置 / 系统与应用目录 / 其他数据。展开 %VAR% 只读环境变量。
function classifyProtected(cfg) {
  const out = { session: [], system: [], data: [] };
  for (const raw of Array.isArray(cfg.protectedPaths) ? cfg.protectedPaths : []) {
    let p;
    try { p = U.expandPath(String(raw)); } catch { p = String(raw); }
    if (/^[A-Za-z]:\\(Windows|Program Files|Program Files \(x86\)|ProgramData)(\\|$)/i.test(p) || /\\Packages$/i.test(p)) out.system.push(p);
    else if (/\\\.[^\\]+$/.test(p) || /\\\.local\\share\\/i.test(p)) out.session.push(p);
    else out.data.push(p);
  }
  return out;
}

// ---------- 发现 ----------

// 跌破告警线一半，或剩余低于这个绝对量，就不只是"提醒"，而是必须优先处理的空间风险。
const DISK_CRITICAL_FREE_GIB = 10;
function diskSeverity(v, th) {
  const warnPct = Number(th.diskFreeWarnPct), warnGiB = Number(th.diskFreeWarnGiB);
  const halfPct = Number.isFinite(warnPct) ? warnPct / 2 : 7.5;
  const halfGiB = Number.isFinite(warnGiB) ? warnGiB / 2 : 30;
  if ((isNum(v.pct) && v.pct < halfPct) || (isNum(v.freeGiB) && v.freeGiB < halfGiB)
    || (isNum(v.freeGiB) && v.freeGiB < DISK_CRITICAL_FREE_GIB)) return 'high';
  return 'medium';
}

function diskFindings(d, th, add) {
  if (!d) return;
  // 阈值本身被配坏时不能静默：diskPolicy 已回退默认口径，这里把回退说出去。
  const thNotes = DP.lines(th).notes || [];
  if (thNotes.length) {
    add({
      id: 'disk-threshold-invalid', severity: 'medium', category: 'coverage', section: 'system',
      title: `磁盘告警阈值有非法取值，已按默认口径回退（${thNotes.length} 项）`,
      detail: `${thNotes.join('；')}。告警线不能因为键缺失或写成 null／"abc" 就折成 0 而整体静默。`,
      paths: [],
    });
  }
  for (const v of d.low) {
    add({
      id: `disk-low-${v.letter}`, severity: diskSeverity(v, th), category: 'space', section: 'system',
      title: `${v.letter} 剩余空间偏低：约 ${fmtGiB(v.freeBytes)}（${v.pct}%）`,
      detail: v.held
        ? `上一次已在告警，本次回到告警线（${th.diskFreeWarnPct}% 或 ${th.diskFreeWarnGiB} GiB）之上但还没到恢复线（${v.recoverPctGiB.pct}% 且 ${v.recoverPctGiB.gib} GiB，两条要同时满足；当前 ${v.freeGiB} GiB），所以先保持提示、不反复抖动。先按实际分配口径定位大目录，再按批次申请清理，不按「看起来很大」直接删除。`
        : `低于提示阈值（可用比例低于 ${th.diskFreeWarnPct}% 或可用低于 ${th.diskFreeWarnGiB} GiB）。先按实际分配口径定位大目录，再按批次申请清理，不按「看起来很大」直接删除。`,
      paths: [`${v.letter}\\`],
    });
  }
  // 数据不全、没能参与判定的卷：单独说出去，不能让"剩下的卷都宽裕"覆盖掉它们。
  if (d.skipped && d.skipped.length) {
    add({
      id: 'disk-volume-unmeasured', severity: 'info', category: 'coverage', section: 'system',
      title: `${d.skipped.length} 个卷的容量数据不全，未参与低容量判定`,
      detail: `${d.skipped.map(s => `${s.letter} ${s.reason}`).join('；')}。未判定不等于没有压力，这些盘本次不能算宽裕。`,
      paths: d.skipped.map(s => `${s.letter}\\`),
    });
  }
  for (const grp of d.groups) {
    const disk = d.disks.find(x => Array.isArray(x.letters) && x.letters.includes(grp[0]));
    add({
      id: `shared-disk-${grp.join('-')}`, severity: 'info', category: 'environment', section: 'system',
      title: `${grp.join(' 与 ')} 是同一块物理盘的分区${disk && disk.model ? `（${disk.model}）` : ''}`,
      detail: `同盘分区不能互为备份：把 ${grp[0]} 的内容复制到 ${grp.slice(1).join('、')} 不能抵御物理盘故障，重要内容应保存在另一块物理盘。`,
      paths: [],
    });
  }
}

const changeText = r => `已跟踪 ${fmtInt(r.trackedChanges)}，未跟踪 ${fmtInt(r.untrackedEntries)}`;
const dirtyKindLabel = r => {
  if (isNum(r.trackedChanges) && r.trackedChanges > 0) return '有已跟踪改动';
  if (isNum(r.trackedChanges) && r.trackedChanges === 0 && isNum(r.untrackedEntries) && r.untrackedEntries > 0) return '仅未跟踪';
  return '改动类型未知';
};

function dirtySplitText(g) {
  const hidden = Math.max(0, g.dirty - g.dirtyRepos.length);
  const parts = [];
  if (g.trackedDirty.length) parts.push(`${fmtInt(g.trackedDirty.length)} 个有已跟踪改动`);
  if (g.untrackedOnly.length) parts.push(`${fmtInt(g.untrackedOnly.length)} 个只有未跟踪条目`);
  if (g.unknownDirty.length) parts.push(`${fmtInt(g.unknownDirty.length)} 个改动类型未知`);
  let text = parts.length ? `明细里 ${parts.join('，')}。` : '';
  if (hidden) text += `另有 ${fmtInt(hidden)} 个只在汇总里，类型未知。`;
  if (g.untrackedOnly.length) text += '只有未跟踪条目的副本同样默认保护，不能据此清理。';
  return text;
}

function gitFindings(g, add) {
  if (!g) return;
  if (g.dirty > 0) {
    const examples = g.dirtyRepos.filter(r => !r.isLinkedWorktree)
      .slice().sort(byTrackedDesc)
      .slice(0, 6).map(r => `${r.path}（${changeText(r)}）`);
    const split = dirtySplitText(g);
    add({
      id: 'dirty-repos', severity: 'high', category: 'data-risk', section: 'git',
      title: `${fmtInt(g.dirty)} 个工作副本有未提交修改或未跟踪条目（共 ${fmtInt(g.total)} 个）`,
      detail: `默认保护，不得删除、重置或清理。${split ? `${split}` : ''}${examples.length ? `重点例子：${examples.join('；')}。` : ''}「未跟踪条目」采用 Git normal 模式，目录可能计为一个条目，不是逐文件总数。`,
      paths: g.dirtyRepos.map(r => r.path),
    });
  }
  const linkedDirtyN = Math.max(g.linkedDirty.length, g.linkedDirtyCount || 0);
  if (linkedDirtyN > 0) {
    const all = g.linkedCount > 0 && linkedDirtyN >= g.linkedCount;
    // 三态口径：有 worktree 大小未知或是下界时，合计不能说成"约"。
    const wtStates = g.linkedDirty.map(r => measureState(r));
    const wtKnown = wtStates.filter(s => s.known);
    const total = sumKnown(wtStates.map(s => s.bytes));
    const wtLower = wtKnown.length < wtStates.length || wtKnown.some(s => s.lowerBound);
    const listed = g.linkedDirty.map((r, i) => `${r.path}（${changeText(r)}，${aboutMiB(wtStates[i].bytes, wtStates[i].lowerBound)}）`);
    const notes = [];
    if (g.linkedDirty.length < linkedDirtyN) notes.push(`明细列出 ${g.linkedDirty.length} 个，统计为 ${linkedDirtyN} 个`);
    if (g.detachedLinked.length) notes.push(`其中 ${g.detachedLinked.length} 个处于 detached HEAD，这本身不表示孤立或可删除`);
    if (g.wtEntries.length) {
      notes.push(g.prunable.length || g.missingWt.length
        ? `Git 标记 ${g.prunable.length} 个为 prunable、${g.missingWt.length} 个注册路径不存在，仍需逐个确认`
        : '所有已列出的注册路径均存在，没有发现 Git 标记为 prunable 的项');
    }
    const totalText = wtKnown.length ? `合计实际占用${aboutMiB(total, wtLower)}` : '合计大小未知（明细里没有一个是已知大小）';
    add({
      id: 'linked-worktrees-dirty', severity: 'high', category: 'data-risk', section: 'git',
      title: `${linkedDirtyN} 个附加 Worktree ${all ? '全部' : ''}有改动，必须保留`,
      detail: `${listed.length ? `${listed.join('；')}；${totalText}。` : '巡检明细未列出具体路径。'}这些 Worktree 的数据风险远高于空间收益。${notes.length ? notes.join('；') + '。' : ''}`,
      paths: g.linkedDirty.map(r => r.path),
    });
  }
  if (g.conflicts > 0 || g.conflictRepos.length) {
    add({
      id: 'git-conflicts', severity: 'high', category: 'data-risk', section: 'git',
      title: `${fmtInt(g.conflictRepos.length || g.conflicts)} 个工作副本存在未合并冲突`,
      detail: '冲突状态下的工作副本最容易在清理或切换时丢失改动，先由用户在对应工具里处理冲突。',
      paths: g.conflictRepos.map(r => r.path),
    });
  }
  if (g.invalid.length) {
    add({
      id: 'invalid-git-markers', severity: 'low', category: 'data-risk', section: 'git',
      title: `${g.invalid.length} 处 .git 标记不能被 Git 识别`,
      detail: '不是可清理的孤立 Worktree，也不按正常仓库计数；本工具永不删除它们。孤立标记可用「隔离无效 .git 标记」原地改名（内容不变、可回滚，标准级自动修复）；worktree list 登记的路径需在主仓库里自行核对。',
      paths: g.invalid.map(m => m.path),
    });
  }
}

// ---------- 2.0：用户级 PATH 与硬件健康 ----------

function pathKey(dir) {
  return str(dir).trim().replace(/[\\/]+$/, '').toLowerCase();
}
const isDriveRoot = dir => /^[a-z]:$/i.test(pathKey(dir));

/** 用户级 PATH：不存在的目录、与前面重复的条目、盘符根（H:\ 这类）。盘符根不是失效目录。 */
function userPathFacts(agents) {
  if (!agents) return null;
  const seen = new Set();
  const missing = [], dup = [], driveRoots = [];
  for (const p of objs(agents.pathDirs)) {
    const key = pathKey(p.dir);
    if (!key) continue;
    if (p.scope === 'user' && isDriveRoot(p.dir)) driveRoots.push(p.dir);
    if (p.scope === 'user' && seen.has(key)) dup.push(p.dir);
    else if (p.scope === 'user' && p.exists === false && /^[a-z]:\\/.test(key)) missing.push(p.dir);
    seen.add(key);
  }
  return { missing, dup, driveRoots };
}

function userPathFindings(u, add) {
  if (!u) return;
  if (u.missing.length || u.dup.length) {
    const bits = [];
    if (u.missing.length) bits.push(`失效：${u.missing.join('、')}`);
    if (u.dup.length) bits.push(`重复：${u.dup.join('、')}`);
    add({
      id: 'user-path-stale', severity: 'low', category: 'entry', section: 'agents',
      title: `用户级 PATH 有 ${u.missing.length} 个失效、${u.dup.length} 个重复条目`,
      detail: `${bits.join('。')}。失效条目会拖慢命令查找，重复条目让入口判断更难读。可用「清理用户级 PATH」处理：只动 HKCU，先导出备份，可写回原值；仍然存在的目录和盘符根不会删。属于改注册表，必须单独确认，不进自动修复批次。`,
      paths: [...u.missing, ...u.dup],
    });
  }
  if (u.driveRoots.length) {
    add({
      id: 'user-path-drive-root', severity: 'info', category: 'entry', section: 'agents',
      title: `用户级 PATH 含 ${fmtInt(u.driveRoots.length)} 个盘符根`,
      detail: `${u.driveRoots.join('、')}。解析命令时会搜索该盘根目录下的程序，可能挡住后面的同名命令。这不是失效目录，「清理用户级 PATH」不会删除仍然存在的目录；要拿掉需单独决定。`,
      paths: u.driveRoots.slice(),
    });
  }
}

const HDD_MODEL_RE = /^(WDC\s+)?WD\d{2,}[A-Z]|^ST\d{3,}(DM|DX|VN|NM|VX|LM)|^HGST\s|^HDS\d|^HUS\d|^TOSHIBA\s+(DT|MG|HDW|MD)|^HITACHI\s/i;

function healthFacts(h, th) {
  if (!h) return null;
  const disks = objs(h.disks).map(d => {
    const r = d.reliability && typeof d.reliability === 'object' ? d.reliability : null;
    // MediaType 报 Unspecified 的老 SATA 盘（本机 WD20EARX 就是）按常见机械盘型号前缀兜底判断；判断不了就不当机械盘
    const hdd = /hdd/i.test(str(d.mediaType)) || (!d.mediaType && HDD_MODEL_RE.test(str(d.model)));
    const name = `${isNum(d.number) ? `${d.number} 号盘 ` : ''}${d.model || '未知型号'}${arr(d.letters).length ? `（${d.letters.join('/')}）` : ''}`;
    return {
      d, r, hdd, name,
      unhealthy: !!d.healthStatus && !/^healthy$/i.test(str(d.healthStatus)),
      uncorrected: r ? (r.readErrorsUncorrected || 0) + (r.writeErrorsUncorrected || 0) : 0,
      oldHdd: hdd && r && isNum(r.powerOnHours) && r.powerOnHours >= th.hddPowerOnWarnHours,
      hot: r && isNum(r.temperatureC) && r.temperatureC >= (hdd ? th.hddTempWarnC : th.ssdTempWarnC),
    };
  });
  return { raw: h, disks, events: h.events || null, gpus: objs(h.gpus), isAdmin: h.isAdmin, elevatedReliability: h.elevatedReliability || null,
    battery: h.battery && typeof h.battery === 'object' ? h.battery : null };
}

function healthFindings(hf, th, add) {
  if (!hf) return;
  for (const x of hf.disks) {
    if (x.unhealthy || x.uncorrected > 0) {
      add({
        id: `disk-unhealthy-${x.d.number}`, severity: 'high', category: 'hardware', section: 'health',
        title: `${x.name} ${x.unhealthy ? `健康状态为 ${x.d.healthStatus}` : ''}${x.unhealthy && x.uncorrected ? '，且' : ''}${x.uncorrected ? `有 ${fmtInt(x.uncorrected)} 次不可纠正读写错误` : ''}`,
        detail: '先把这块盘上的重要数据复制到另一块物理盘（同盘分区不算备份），再考虑更换；在此之前不要在这块盘上做大批量清理或整理。',
        paths: arr(x.d.letters).map(l => `${l}\\`),
      });
    }
    if (x.oldHdd) {
      const yrs = Math.round(x.r.powerOnHours / 8760 * 10) / 10;
      add({
        id: `disk-old-hdd-${x.d.number}`, severity: 'medium', category: 'hardware', section: 'health',
        title: `${x.name} 通电约 ${fmtInt(x.r.powerOnHours)} 小时（约 ${yrs} 年），建议确认重要数据有备份`,
        detail: `机械盘通电时间超过 ${fmtInt(th.hddPowerOnWarnHours)} 小时后故障率明显上升；${isNum(x.r.loadUnloadCycles) ? `磁头停靠 ${fmtInt(x.r.loadUnloadCycles)} 次、` : ''}${isNum(x.r.startStopCycles) ? `启停 ${fmtInt(x.r.startStopCycles)} 次。` : ''}不能只靠同盘的另一个分区做备份。`,
        paths: arr(x.d.letters).map(l => `${l}\\`),
      });
    }
    if (x.hot) {
      add({
        id: `disk-hot-${x.d.number}`, severity: 'medium', category: 'hardware', section: 'health',
        title: `${x.name} 温度 ${x.r.temperatureC}°C 偏高`,
        detail: `${x.hdd ? '机械盘' : '固态盘'}长期高于 ${x.hdd ? th.hddTempWarnC : th.ssdTempWarnC}°C 会缩短寿命；检查机箱风道与散热。`,
        paths: [],
      });
    }
  }
  const noRel = hf.disks.filter(x => !x.r);
  if (noRel.length) {
    const withStatus = noRel.filter(x => str(x.d.healthStatus));
    const healthyN = withStatus.filter(x => /^healthy$/i.test(str(x.d.healthStatus))).length;
    const allHealthy = withStatus.length === noRel.length && healthyN === noRel.length;
    const readErrors = uniq(noRel.map(x => str(x.d.reliabilityError)).filter(x => x && !/控制器没有提供可靠性计数|没有返回这块盘的可靠性计数/.test(x)));
    const title = allHealthy
      ? `${fmtInt(noRel.length)} 块盘健康状态为 Healthy，但读不到温度、通电时间与读写错误计数`
      : `${fmtInt(noRel.length)} 块盘读不到温度、通电时间与读写错误计数`;
    const elev = hf.elevatedReliability;
    let detail = hf.isAdmin === false && elev && elev.attempted && !elev.ok
      ? `本次提权采集${elev.error === 'cancelled' ? '已取消' : '失败'}，计数仍未知。健康状态来自 Get-PhysicalDisk，不需要管理员。`
      : hf.isAdmin === false
        ? '健康状态来自 Get-PhysicalDisk，不需要管理员。温度、通电时间与读写错误计数通常需要管理员。可用硬件健康页的「采集可靠性计数」按钮，或运行 node src/cli.js scan --phases health --elevated-reliability --confirm 采集磁盘可靠性计数（只读）。'
        : hf.isAdmin === true && readErrors.length
          ? `管理员进程内采集可靠性计数失败（${readErrors.join('；')}），不能据此判断控制器不支持；可重试只读采集。`
          : hf.isAdmin === true
            ? `读不到计数的盘：${noRel.map(x => x.name).join('、')}。控制器或驱动不提供这些计数时，可用厂商工具或 CrystalDiskInfo 只读查看 SMART。`
          : '管理员身份未能确认，可靠性计数没有尝试；健康状态与事件数据仍按各自结果报告。';
    if (!allHealthy && withStatus.length) {
      detail = `已读到的健康状态：${withStatus.map(x => `${x.name} ${x.d.healthStatus}`).join('、')}。` + detail;
    }
    add({
      id: 'disk-reliability-unknown', severity: 'info', category: 'hardware', section: 'health',
      title, detail, paths: [],
    });
  }
  const ev = hf.events;
  if (ev && ev.errors > 0) {
    const top = objs(ev.groups).filter(g => g.level !== 'warning').slice(0, 4).map(g => `${g.provider} ${g.id}×${g.count}`);
    add({
      id: 'disk-event-errors', severity: 'high', category: 'hardware', section: 'health',
      title: `近 ${ev.days} 天 System 日志有 ${fmtInt(ev.errors)} 条磁盘/文件系统错误`,
      detail: `${top.join('、')}。磁盘或 NTFS 报错常是坏道、线缆或供电问题的早期信号：先备份受影响盘上的重要数据，再查看事件查看器里的详细信息。`,
      paths: [],
    });
  } else if (ev && ev.warnings > 0) {
    const top = objs(ev.groups).filter(g => g.level === 'warning').slice(0, 4).map(g => `${g.provider} ${g.id}×${g.count}`);
    add({
      id: 'disk-event-warnings', severity: 'low', category: 'hardware', section: 'health',
      title: `近 ${ev.days} 天 System 日志有 ${fmtInt(ev.warnings)} 条磁盘/文件系统警告`,
      detail: `${top.join('、')}。偶发警告（如 disk 153 重试）多与休眠唤醒或线缆有关；持续增加时请先备份再排查。`,
      paths: [],
    });
  }
  const bat = hf.battery;
  if (bat && bat.present === true) {
    const sev = BAT.severity(bat.healthPct, bat.cycleCount);
    if (sev) {
      const bits = [];
      if (isNum(bat.healthPct)) bits.push(`健康度约 ${fmtInt(bat.healthPct)}%`);
      if (isNum(bat.designCapacityMilliwattHours) && isNum(bat.fullChargeCapacityMilliwattHours)) {
        bits.push(`设计 ${fmtNum(bat.designCapacityMilliwattHours / 1000, 1)} Wh，满充 ${fmtNum(bat.fullChargeCapacityMilliwattHours / 1000, 1)} Wh`);
      }
      if (isNum(bat.cycleCount)) bits.push(`循环 ${fmtInt(bat.cycleCount)} 次`);
      add({
        id: 'battery-health', severity: sev, category: 'hardware', section: 'health',
        title: `${bat.name || '电池'}${bits.length ? ` ${bits.join('，')}` : ''}`,
        detail: `容量健康按满充/设计容量计算；${isNum(bat.cycleCount) && bat.cycleCount >= 1000 ? '循环次数较高；' : ''}电池衰减是化学老化，软件优化不能恢复容量。经常移动使用可考虑更换；长期接电使用影响较小，不必仅为数字更换。`,
        paths: [],
      });
    }
    if (isNum(bat.percent) && bat.percent <= 20 && bat.onAc === false) {
      add({
        id: 'battery-low', severity: bat.percent <= 10 ? 'medium' : 'low', category: 'hardware', section: 'health',
        title: `电池电量 ${fmtInt(bat.percent)}%，当前未接交流电`,
        detail: '这是巡检时刻的单次读数，不是耗电趋势；先接上电源或保存工作，再判断电池是否需要校准或更换。',
        paths: [],
      });
    }
  } else if (bat && bat.present === null) {
    add({
      id: 'battery-unknown', severity: 'info', category: 'coverage', section: 'health',
      title: '电池信息读取失败，健康度与充放电状态未知',
      detail: `${bat.error || 'WMI 查询失败'}。未知不等于没有电池或电池健康；需要时可用厂商工具或 Windows 电池报告核对。`,
      paths: [],
    });
  }

  for (const [i, g] of hf.gpus.entries()) {
    if (isNum(g.temperatureC) && g.temperatureC >= th.gpuTempWarnC) {
      add({
        id: `gpu-hot-${i}`, severity: 'medium', category: 'hardware', section: 'health',
        title: `${g.name || 'GPU'} 温度 ${g.temperatureC}°C 偏高`,
        detail: '巡检时刻的单次读数；若空闲时也很高，检查风扇与散热。',
        paths: [],
      });
    }
  }
}

function shadowedWrapperPaths(a) {
  if (!a || a.status !== 'ok' || !a.primary || !a.version) return [];
  const installs = objs(a.installs);
  const own = p => installs.find(i => i.root && p && inside(i.root, p)) || null;
  const pr = objs(a.resolutions).find(r => samePath(r.path, a.primary));
  const prim = own(a.primary) || (pr && pr.wrapperTarget ? own(pr.wrapperTarget) : null);
  return objs(a.resolutions).filter(r => {
    if (r.kind !== 'wrapper' || r.targetExists !== true || !r.wrapperTarget || samePath(r.path, a.primary)) return false;
    if (prim && inside(prim.root, r.wrapperTarget)) return false;
    const inst = own(r.wrapperTarget);
    return !!inst && require('./version').isOlder(inst.version, a.version); // 只算严格更旧；同版本多半是刻意兜底，更新的不当旧入口
  }).map(r => r.path);
}

function installText(i) {
  const label = i.manager === 'npm' && i.npmPrefix ? `npm 全局包（prefix ${i.npmPrefix}）` : (MANAGER_LABEL[i.manager] || i.manager || '未知来源');
  return `${label} ${i.version || '版本未知'}${i.packageName ? `（${i.packageName}）` : ''}`;
}

// 能由本工具移除的重复安装：pnpm 全局包，或以非默认 prefix 安装的 npm 包
const removableDup = i => i.manager === 'pnpm' || (i.manager === 'npm' && !!i.npmPrefix);
const removeCmdText = (i, pkg) => i.manager === 'pnpm' ? `pnpm remove -g ${pkg}` : `npm uninstall -g --prefix ${i.npmPrefix} ${pkg}`;

function entryFindings(e, add) {
  if (!e) return;
  for (const { agent: a, issues } of e.broken) {
    const brokenRes = objs(a.resolutions).filter(r => r.targetExists === false);
    const targets = uniq(brokenRes.map(r => r.wrapperTarget));
    add({
      id: `entry-broken-${a.id}`, severity: 'medium', category: 'entry', section: 'agents',
      title: brokenRes.length || issues.length
        ? `${a.name} 入口失效：包装器仍在，但目标程序已不存在`
        : `${a.name} 入口失效`,
      detail: [issues.map(i => i.detail).filter(Boolean).join('；'),
        targets.length && !issues.some(i => targets.some(t => str(i.detail).includes(t))) ? `包装器指向：${targets.join('、')}` : '',
        '后续由用户选择「恢复安装」还是「仅隔离失效包装器」；本工具不会自动执行任何一种。']
        .filter(Boolean).join('。').replace(/。。/g, '。'),
      paths: uniq([...issues.flatMap(i => arr(i.paths)), ...brokenRes.map(r => r.path)]),
    });
  }
  for (const { agent: a, issues, severity } of e.multi) {
    const installs = objs(a.installs);
    const pref = preferredInstall(a);
    const others = installs.filter(i => i !== pref);
    const n = Math.max(installs.length, 2);
    const offPathOnly = others.length > 0 && others.every(i => i.onPath === false);
    add({
      id: `entry-multi-${a.id}`, severity, category: 'entry', section: 'agents',
      title: offPathOnly ? `${a.name} 另有 ${others.length} 份不在 PATH 上的安装` : `${a.name} 有 ${n} 套入口并存`,
      detail: [
        pref ? `当前优先入口：${installText(pref)}${a.primary ? `，${a.primary}` : ''}` : (a.primary ? `当前优先入口：${a.primary}` : ''),
        others.length ? `另有 ${others.map(i => installText(i) + (i.onPath === false ? '，无 PATH 入口指向' : '')).join('、')}` : issues.map(i => i.detail).filter(Boolean).join('；'),
        '不要直接删除旧目录：先检查快捷方式和启动配置是否仍引用旧版',
      ].filter(Boolean).join('；') + '。',
      paths: uniq([...issues.flatMap(i => arr(i.paths)), ...others.map(i => i.root)]),
    });
  }
  for (const { agent: a, issues } of e.disabled) {
    const offPath = objs(a.installs).filter(i => i.onPath === false);
    add({
      id: `entry-disabled-${a.id}`, severity: 'info', category: 'entry', section: 'agents',
      title: `${a.name} 有已停用的包装器`,
      detail: [issues.map(i => i.detail).filter(Boolean).join('；'),
        offPath.length ? `另有不在 PATH 上的安装：${offPath.map(installText).join('、')}` : '',
        '属于入口与用途需要厘清，不是自动卸载依据'].filter(Boolean).join('；') + '。',
      paths: uniq(issues.flatMap(i => arr(i.paths))),
    });
  }
  for (const { agent: a, code, issues } of e.other) {
    add({
      id: `entry-${code}-${a.id}`, severity: SEVERITIES.includes(issues[0].severity) ? issues[0].severity : 'low',
      category: 'entry', section: 'agents',
      title: code === 'shadowed' ? `${a.name} 的入口被同名命令遮蔽` : `${a.name} 版本查询失败`,
      detail: issues.map(i => i.detail).filter(Boolean).join('；') || '需要人工核对实际入口。',
      paths: uniq(issues.flatMap(i => arr(i.paths))),
    });
  }
  for (const c of e.mismatches) {
    const expected = objs(c.resolutions).filter(r => !samePath(r.path, c.primary)).map(r => r.path);
    add({
      id: `${c.id}-command-mismatch`, severity: 'low', category: 'entry', section: 'agents',
      title: `${c.command || c.id} 命令优先解析到 ${c.resolvesTo || c.primary || '未知程序'}，而不是 ${c.expect || '预期程序'}`,
      detail: `首选入口：${c.primary || '未知'}${expected.length ? `；其他同名入口：${expected.slice(0, 3).join('、')}` : ''}。这是入口与用途需要厘清，不是自动卸载依据。`,
      paths: uniq([c.primary, ...expected]),
    });
  }
  if (e.codexDiffers) {
    const bv = uniq(e.backends.map(b => b.version));
    add({
      id: 'codex-backend-differs', severity: 'info', category: 'entry', section: 'agents',
      title: `Codex 独立 CLI ${e.codexCli.version} 与桌面内置后端 ${bv.join('、')} 版本不同`,
      detail: '两者用途不同：独立 CLI 供终端使用，桌面后端随桌面应用更新。不能简单当作「重复垃圾」删除。',
      paths: uniq([e.codexCli.primary, ...e.backends.map(b => b.path)]),
    });
  }
}

function toolFindings(e, add) {
  if (!e) return;
  const t = e.tools;
  const ver = x => (x && x.version ? ` ${x.version}` : '');
  if (t.procexp) {
    add(t.procexp.installed ? {
      id: 'procexp-installed', severity: 'info', category: 'tooling', section: 'agents',
      title: `Process Explorer${ver(t.procexp)} 已安装，可直接用于诊断`,
      detail: '先普通权限运行；显示进程树并增加 PID、CPU、Private Bytes、Working Set 等列；文件删不掉时用句柄搜索定位占用者；优先在应用内正常结束任务，不用 Kill Process Tree。',
      paths: [t.procexp.path],
    } : {
      id: 'procexp-missing', severity: 'info', category: 'tooling', section: 'agents',
      title: 'Process Explorer 未安装（进程与占用诊断可另行批准安装）',
      detail: '批准后从微软 Sysinternals 官方页面取得，先普通权限运行，不当「加速器」。',
      paths: [],
    });
  }
  if (t.wiztree) {
    add(t.wiztree.installed ? {
      id: 'wiztree-installed', severity: 'info', category: 'tooling', section: 'agents',
      title: `WizTree${ver(t.wiztree)} 已安装，可用于磁盘可视化盘点`,
      detail: '用 Allocated／实际分配空间排序，先定位报告列出的缓存目录；不启用任何清理动作，不对会话、数据库、模型或源码执行「看起来很大就删」。',
      paths: [t.wiztree.path],
    } : {
      id: 'wiztree-missing', severity: 'info', category: 'tooling', section: 'agents',
      title: 'WizTree 未安装（磁盘可视化盘点可另行批准安装）',
      detail: '批准安装后从官方入口取得，先不启用任何清理动作，用 Allocated／实际分配空间排序。',
      paths: [],
    });
  }
  if (t.pane) {
    add(t.pane.installed ? {
      id: 'pane-installed', severity: 'info', category: 'tooling', section: 'agents',
      title: 'Pane 已安装：只用于无敏感数据试点，不直接接管正式项目',
      detail: '先核查自动复制密钥文件、跨机器访问、删除会话时清理 Worktree 等行为的实际开关。',
      paths: [t.pane.path],
    } : {
      id: 'pane-missing', severity: 'info', category: 'tooling', section: 'agents',
      title: 'Pane 未安装，仅建议无敏感数据试点',
      detail: 'README 描述了自动复制项目密钥文件、跨机器访问、删除会话时清理 Worktree 等行为，需先验证边界；不必立即安装。',
      paths: [],
    });
  }
}

function spaceFindings(sp, cleanup, add) {
  if (!sp) return;
  const A = cleanup.tiers[0];
  if (A.items.length) {
    const total = aTotalText(sp, A);
    add({
      id: 'cache-tier-a', severity: 'low', category: 'space', section: 'space',
      title: `第一轮缓存候选${total.startsWith('合计') ? `（${total}）` : total}：${A.items.map(i => aItemText(sp, i)).join(' + ')}`,
      detail: `需批准、占用检查和恢复条件确认，不等于已可回收空间。缓存不是备份，清理后可能需要重新下载，影响离线使用和恢复速度。${total.startsWith('至少') ? '部分统计未完成或大小未知，合计只是下界。' : ''}`,
      paths: A.items.map(i => i.path).filter(Boolean),
    });
  }
  if (sp.buildDirs.length) {
    // 与 buildCleanup 同一套三态口径：成员有未知或下界时，合计只能说"至少"，全未知就不给数字。
    const states = sp.buildDirs.map(b => measureState(b));
    const known = states.filter(s => s.known);
    const unknownCount = states.length - known.length;
    const total = sumKnown(states.map(s => s.bytes));
    const lower = known.length < states.length || known.some(s => s.lowerBound);
    const totalText = known.length ? about(total, lower) : '合计大小未知';
    add({
      id: 'build-dirs', severity: 'low', category: 'space', section: 'space',
      title: `${sp.buildDirs.length} 个构建目录${totalText}（条件性候选${unknownCount ? `，其中 ${unknownCount} 个大小未知` : ''}）`,
      detail: `${sp.buildDirs.map((b, i) => `${b.path} ${about(states[i].bytes, states[i].lowerBound)}（${b.trackedFiles === 0 ? '无已跟踪文件' : `已跟踪文件 ${isNum(b.trackedFiles) ? b.trackedFiles : '未知'}`}，${b.ignored === true ? '命中忽略规则' : '未命中忽略规则'}）`).join('；')}。命中忽略规则不等于可以立即删除：.next 可能是运行服务依赖的构建产物，Rust 构建目录也可能包含正在使用的程序；处理前仍需检查文件占用和重建条件。${lower ? `${unknownCount ? `${unknownCount} 个目录大小未知，未计入合计` : ''}${unknownCount ? '；' : ''}部分统计未完成，合计只是下界。` : ''}`,
      paths: sp.buildDirs.map(b => b.path),
    });
  }
  if (sp.oldCodex.length) {
    const codexText = sp.oldCodexState.unknown ? '合计大小未知' : about(sp.oldCodexBytes, sp.oldCodexState.lowerBound);
    add({
      id: 'codex-old-versions', severity: 'low', category: 'space', section: 'space',
      title: `Codex 独立 CLI 保留了 ${sp.versions.length} 个版本目录，${sp.oldCodex.length} 个旧版${codexText}`,
      detail: `保留当前版与上一版；确认 current 不指向它们、没有进程从这些目录运行后才可隔离。这是待审候选，不是删除授权。${sp.oldCodexState.unknown ? '旧版本大小全部未知，不能承诺回收量。' : sp.oldCodexState.lowerBound ? '部分旧版本大小未知或扫描未完成，合计只是下界。' : ''}`,
      paths: sp.oldCodex.map(v => v.path),
    });
  }
  for (const t of sp.targets) {
    if (t.exists === false) continue;
    const ms = measureState(t);
    if (!ms.known) {
      add({
        id: `${t.id}-unknown`, severity: 'info', category: 'coverage', section: 'space',
        title: cat(t.name, `大小未知（${t.denied > 0 ? '当前权限无法读取' : '扫描未完成'}）`),
        detail: '未提权读取，不能记成 0；需要时由用户在提权环境或存储感知里核对。',
        paths: [t.path],
      });
    } else if (ms.lowerBound) {
      const why = [];
      if (t.complete === false) why.push(t.truncatedReason === 'aborted' ? '扫描被取消' : '达到有界扫描时限，未遍历完成');
      if (t.denied > 0) why.push(`${t.denied} 处访问失败`);
      add({
        id: `scan-incomplete-${t.id}`, severity: 'info', category: 'coverage', section: 'space',
        title: cat(t.name, `统计不完整，只能报告至少 ${fmtGiB(ms.bytes)}`),
        detail: `${why.join('，')}。这是下界，不是实际总量。`,
        paths: [t.path, ...arr(t.deniedSamples).slice(0, 3)],
      });
    }
  }
  const occupancyObjects = [...objs(sp.targets), ...objs(sp.buildDirs)];
  for (const obj of occupancyObjects) {
    const occ = obj.occupancy;
    if (!occ || obj.freshness !== 'measured') continue;
    const key = obj.id || `build-${U.hash(String(obj.path || '')).slice(0, 12)}`;
    const processes = [...new Map([...objs(occ.lockers), ...objs(occ.processes)]
      .filter(p => Number.isInteger(p.pid)).map(p => [p.pid, p])).values()];
    if (processes.length) {
      add({
        id: `occupancy-locked-${key}`, severity: 'info', category: 'coverage', section: 'space',
        title: `${obj.name || obj.path} 有 ${processes.length} 个进程占用或引用`,
        detail: `${processes.map(p => `${p.name || '未知进程'} (PID ${p.pid})`).join('、')}。这里只记录 PID 与进程名；占用检查不是删除许可。`,
        paths: [obj.path].filter(Boolean),
      });
    }
    if (!occ.ok) {
      add({
        id: `occupancy-unknown-${key}`, severity: 'info', category: 'coverage', section: 'space',
        title: `${obj.name || obj.path} 的占用状态未知`,
        detail: `本次只读占用检查未完整覆盖（${occ.error || '原因未知'}）；不能据此判断目录无人使用。`,
        paths: [obj.path].filter(Boolean),
      });
    }
  }
  for (const s of sp.buildSummary) {
    if (s.complete === false) {
      add({
        id: `scan-incomplete-${s.kind}`, severity: 'info', category: 'coverage', section: 'space',
        title: `${s.kind === 'node-modules' ? 'node_modules' : 'Python 虚拟环境'} 统计未完成，数字只是下界`,
        detail: '构建目录扫描达到时间预算，未覆盖的目录不计入。', paths: [],
      });
    }
  }
}

function aiFindings(ai, add) {
  if (!ai) return;
  const size = b => (b == null ? '大小未知' : b < U.GiB ? fmtMiB(b) : fmtGiB(b));
  if (ai.oldCount > 0) {
    const total = ai.oldBytes == null ? '大小未知' : `${ai.oldLowerBound ? '至少 ' : '约 '}${size(ai.oldBytes)}`;
    const per = ai.oldRoots.map(r => `${r.tool} ${fmtInt(r.oldCount)} 个（${size(r.oldBytes)}）`).join('；');
    add({
      id: 'ai-old-versions', severity: ai.oldBytes != null && ai.oldBytes >= U.GiB ? 'medium' : 'low',
      category: 'space', section: 'agents',
      title: `AI 工具旧版本 ${fmtInt(ai.oldCount)} 个，${total}`,
      detail: `${per}。当前版本已由 current 链接、启动脚本或运行进程确认；本工具不批量删除；可在 Agent 入口逐根隔离（保留 current 与上一版，可回滚）。处理前还要确认 current 不指向这些目录、没有进程从这些目录运行，并逐个核对工具的版本回退方式。${ai.oldLowerBound ? '部分版本目录未测完，合计是下界。' : ''}`,
      paths: ai.oldRoots.map(r => r.root).filter(Boolean),
    });
  }
  if (ai.pinUnknown.length) {
    add({
      id: 'ai-pin-unknown', severity: 'info', category: 'coverage', section: 'agents',
      title: `${fmtInt(ai.pinUnknown.length)} 个 AI 版本根的当前版本未确认，未判定旧版本`,
      detail: `${ai.pinUnknown.map(r => `${r.tool}（${r.reason || '缺少 pin'}）`).join('；')}。不把「看起来旧」的目录当作可清理项，避免误伤在用版本。`,
      paths: ai.pinUnknown.map(r => r.root).filter(Boolean),
    });
  }
  if (!ai.versionsComplete) {
    add({
      id: 'ai-versions-partial', severity: 'info', category: 'coverage', section: 'agents',
      title: 'AI 版本根检查未完成，不能据此说没有旧版本',
      detail: ai.uncheckedRoots.length
        ? `${ai.uncheckedRoots.map(r => `${r.tool}（${r.pinReason || '未检查'}）`).join('；')}。这些根没有完成检查，旧版本数量是未知，不是 0。`
        : '时间预算耗尽或采集被取消，部分版本根没有检查；已检查的结果仍有效，但不能当作完整盘点。',
      paths: ai.uncheckedRoots.map(r => r.root).filter(Boolean),
    });
  }
  if (ai.staleFiles > 0) {
    const parts = [];
    if (ai.claude && isNum(ai.claude.staleFiles)) parts.push(`Claude ${fmtInt(ai.claude.staleFiles)} 个（保留 ${fmtInt(ai.claude.retentionDays)} 天）`);
    if (ai.codex && isNum(ai.codex.staleFiles)) parts.push(`Codex ${fmtInt(ai.codex.staleFiles)} 个（保留 ${fmtInt(ai.codex.retentionDays)} 天）`);
    add({
      id: 'ai-stale-sessions', severity: ai.staleBytes >= 2 * U.GiB ? 'low' : 'info', category: 'space', section: 'agents',
      title: `AI 会话文件超龄 ${fmtInt(ai.staleFiles)} 个，${size(ai.staleBytes)}`,
      detail: `${parts.join('；')}。只按文件 mtime 与大小统计，未读 JSONL/SQLite 正文；超龄不等于可删，会话可能仍被工具引用或用于恢复。`,
      paths: [ai.claude && ai.claude.root, ai.codex && ai.codex.root].filter(Boolean),
    });
  }
  if (!ai.sessionsComplete) {
    add({
      id: 'ai-sessions-partial', severity: 'info', category: 'coverage', section: 'agents',
      title: 'AI 会话统计未完成，文件数与大小只是下界',
      detail: '会话目录达到条目/目录上限或时间预算，未覆盖的项没有计入；不能把当前数字当成完整总量。',
      paths: [],
    });
  }
}

function procFindings(p, th, add) {
  if (!p) return;
  for (const g of p.large) {
    add({
      id: `process-group-large-${g.id}`, severity: 'info', category: 'process', section: 'processes',
      title: `${g.name} 私有提交内存约 ${fmtMiB(g.privateBytes)}（${fmtInt(g.processCount)} 个进程）`,
      detail: `超过提示阈值 ${fmtInt(th.processGroupWarnMiB)} MiB。进程数不是会话数，工作集可能包含共享页；没有证据支持一键结束所有 node.exe/python.exe，优先在应用内正常结束任务。`,
      paths: arr(g.exeSamples).slice(0, 3),
    });
  }
  if (p.tasksDisabled.length) {
    let detail = `${p.tasksDisabled.join('、')}。到点不会运行。这不是删除许可，本工具也不改计划任务。`;
    if (p.tasksDisabledProtected.length) detail += `其中 ${p.tasksDisabledProtected.join('、')} 属于勿动清单，即使已禁用也不要删除。`;
    add({
      id: 'tasks-disabled', severity: 'info', category: 'process', section: 'processes',
      title: `${fmtInt(p.tasksDisabled.length)} 个计划任务已禁用`,
      detail, paths: [],
    });
  }
  if (p.startupDisabled.length) {
    add({
      id: 'startup-disabled', severity: 'info', category: 'process', section: 'processes',
      title: `${fmtInt(p.startupDisabled.length)} 个启动项已在任务管理器中禁用`,
      detail: `${p.startupDisabled.join('、')}。登记还在，登录时不会启动。这不是删除许可，本工具也不改这些注册表值。`,
      paths: [],
    });
  }
  if (p.hits.length) {
    const byReason = new Map();
    for (const h of p.hits) {
      const k = h.reason || '勿动清单';
      if (!byReason.has(k)) byReason.set(k, []);
      byReason.get(k).push(h.name);
    }
    add({
      id: 'protected-items', severity: 'info', category: 'environment', section: 'processes',
      title: `${p.hits.length} 个启动项、任务、服务或进程属于勿动范围`,
      detail: `${[...byReason].map(([k, v]) => `${k}：${uniq(v).join('、')}`).join('；')}。代理、远控、Hyper-V/WSL、沙箱与业务任务不属于清理对象。`,
      paths: [],
    });
  }
}

// ---------- 下一步建议 ----------

function versionCenterAction(e) {
  const vc = e && e.tools['version-center'];
  if (!e) return act('launch.version-center', {}, '打开 Agent 版本中心', false, 'Agent 区块本次未采集，无法确认版本中心是否存在');
  return act('launch.version-center', {}, '打开 Agent 版本中心核对入口与版本', !!(vc && vc.installed),
    vc && vc.installed ? null : '本次未发现 Agent 版本中心');
}

function launchToolAction(e, id, actionId, label) {
  const t = e && e.tools[id];
  if (!e) return act(actionId, {}, label, false, 'Agent 区块本次未采集，无法确认是否已安装');
  return act(actionId, {}, label, !!(t && t.installed), t && t.installed ? null : '本次未发现已安装');
}

function npmGlobalIndex(e) {
  let idx = null;
  for (const a of e.cli) {
    for (const r of objs(a.resolutions)) {
      if (r.manager === 'npm' && r.targetExists !== false && isNum(r.pathIndex)) idx = idx == null ? r.pathIndex : Math.min(idx, r.pathIndex);
    }
  }
  if (idx == null) {
    const d = e.pathDirs.find(x => /[\\/]npm$/i.test(str(x.dir)));
    if (d && isNum(d.index)) idx = d.index;
  }
  return idx;
}

/** 磁盘"宽裕"结论的三态口径：未采集、没有卷的容量可用、有卷未参与判定时都不能说成宽裕。
 *  返回 null 才表示"已测卷确实宽裕"；否则返回可直接进文案的缺口说明。 */
function diskComfortCaveat(facts) {
  const d = facts.disk;
  if (!d) return '磁盘状态本次未采集';
  if (!d.vols || !d.vols.length) return '本次没有任何卷的容量口径可用';
  if (d.skipped && d.skipped.length) return `已测卷宽裕，但 ${d.skipped.map(s => `${s.letter}${s.reason}`).join('；')}，这些卷未参与判定`;
  return null;
}

function entrySuggestion(facts, ctx) {
  const e = facts.entry;
  const base = { id: 'entry', letter: 'B', title: '入口治理', order: 1 };
  if (!e) {
    const actions = [versionCenterAction(null)];
    return [Object.assign(base, {
      summary: 'Agent 区块本次未采集，无法判断入口状态。', rationale: '先补采 Agent 区块再决定是否需要入口治理。',
      recommended: false, risk: maxRisk(actions), actions,
    })];
  }
  const actions = [];
  const problems = [];
  const npmIdx = npmGlobalIndex(e);
  for (const b of e.broken) {
    const a = b.agent;
    const cmd = a.command || a.id;
    const brokenRes = objs(a.resolutions).filter(r => r.targetExists === false && r.kind !== 'disabled');
    problems.push(`${a.name} 失效包装器`);
    actions.push(act('entry.quarantine-wrapper', { command: cmd },
      `隔离失效的 ${cmd} 包装器（原地改名为 .disabled-by-compter-manager，可回滚）`,
      brokenRes.length > 0, brokenRes.length ? null : '巡检没有发现目标缺失的包装器文件'));
    const re = b.conf && b.conf.reinstall;
    if (re && re.package) {
      const npmOk = (re.manager || 'npm') === 'npm';
      const ahead = brokenRes.some(r => !isNum(r.pathIndex) || npmIdx == null || r.pathIndex < npmIdx);
      actions.push(act('entry.reinstall', { command: cmd }, `恢复安装 ${a.name}（npm install -g ${re.package}）`, npmOk,
        !npmOk ? '目前只支持经 npm 重新安装'
          : (ahead && brokenRes.length ? '前置：同名失效包装器排在 PATH 前面，须先完成上一步隔离，否则执行时会被阻断' : null)));
    }
  }
  for (const q of e.quarantined) {
    const re = q.conf.reinstall;
    const npmOk = (re.manager || 'npm') === 'npm';
    actions.push(act('entry.reinstall', { command: q.agent.command || q.agent.id },
      `恢复安装 ${q.agent.name}（npm install -g ${re.package}；失效入口已隔离，也可以保持移除）`, npmOk,
      npmOk ? '由你决定：需要这个 CLI 就恢复安装，不需要就保持现状' : '目前只支持经 npm 重新安装'));
  }
  const manual = [];
  const minor = [];
  const dupActions = [];
  for (const m of e.multi) {
    const a = m.agent;
    const pref = preferredInstall(a);
    if (m.major) problems.push(`${a.name} 多套入口`);
    else minor.push(a.name);
    for (const o of objs(a.installs).filter(i => i !== pref)) {
      if (!removableDup(o)) { manual.push(`${a.name} 的 ${installText(o)}`); continue; }
      const ok = a.status === 'ok' && !!o.packageName;
      dupActions.push(act('entry.remove-duplicate', { command: a.command || a.id, manager: o.manager, packageName: o.packageName },
        `移除 ${a.name} 的 ${o.manager} 重复安装 ${o.version || ''}（${removeCmdText(o, o.packageName || '?')}）`.replace(/ （/, '（'),
        ok,
        !o.packageName ? '巡检没有识别出这份安装的包名'
          : a.status !== 'ok' ? '首选入口状态不是正常，先修复首选入口'
            : '前置：执行前会检查快捷方式、版本中心配置和计划任务没有引用这份安装路径'));
    }
  }
  // 被遮蔽的旧入口：原地改名即可让 PATH 上只剩首选入口，包文件不动、可回滚，属于入口治理的安全动作
  const keepShadowed = objs(ctx.cfg && ctx.cfg.entryPolicy && ctx.cfg.entryPolicy.keepShadowed);
  for (const a of e.cli) {
    // 只在采集层确实报告了多份安装或遮蔽时才给动作，「入口无问题」时不凭解析细节另起动作
    if (!objs(a.issues).some(i => i.code === 'shadowed' || i.code === 'multiple-installs')) continue;
    const paths = shadowedWrapperPaths(a);
    if (!paths.length) continue;
    if (keepShadowed.some(x => str(x.command).toLowerCase() === str(a.command || a.id).toLowerCase())) continue;
    const cmd = a.command || a.id;
    actions.push(act('entry.quarantine-shadowed', { command: cmd },
      `隔离 ${a.name} 被遮蔽的旧入口（${paths.length} 个包装器原地改名，包文件不动，可回滚）`, true,
      '前置：执行前会检查快捷方式、版本中心配置和计划任务没有引用这些包装器'));
  }
  for (const c of e.mismatches) problems.push(`${c.command || c.id} 命令指向 ${c.resolvesTo || '其他程序'}`);
  // 同一 Agent 已按多套入口报告时，被遮蔽的旧入口不再重复列出。
  const multiIds = new Set(e.multi.map(m => m.agent.id));
  for (const o of e.other.filter(x => x.code === 'shadowed' && !multiIds.has(x.agent.id))) problems.push(`${o.agent.name} 入口被遮蔽`);
  // 只有「不在 PATH 前列 / 同版本」的旧安装时不影响当前使用，不据此推荐入口治理。
  const major = problems.length > 0;
  if (minor.length) problems.push(`${minor.join('、')} 另有多份安装`);
  actions.push(versionCenterAction(e));
  const disabledNames = e.disabled.map(d => d.agent.name);
  const has = problems.length > 0;
  const steps = [];
  if (e.broken.length) steps.push('先隔离失效包装器，再由你决定恢复安装还是保持移除');
  if (e.multi.length) steps.push('重复安装先核对快捷方式与启动配置的引用再处理');
  if (dupActions.length) steps.push('重复安装的卸载动作单列在「移除重复安装」，不随本项推荐');
  if (manual.length) steps.push(cat(manual.join('、'), '与首选入口同在 npm 默认目录或来源不明，本工具不提供移除动作，需人工核对'));
  if (disabledNames.length) steps.push(`${disabledNames.join('、')} 的停用包装器只需厘清`);
  steps.push('处理完回 Agent 版本中心核对实际版本');
  const summary = has
    ? `发现 ${problems.join('、')}。${steps.join('；')}。`
    : `本次未发现失效入口或重复安装，入口无需处理${disabledNames.length ? `（${disabledNames.join('、')} 的停用包装器只需厘清）` : ''}。`;
  const confirmed = [...e.broken.map(b => `${b.agent.name} 失效`), ...e.multi.filter(m => m.major).map(m => `${m.agent.name} 多入口`)];
  const diskCaveat = diskComfortCaveat(facts);
  const rationale = major
    ? `${confirmed.length ? confirmed.join('、') + '是已经确认的问题；' : ''}入口治理不触碰缓存、会话和项目数据；隔离失效包装器是原地改名，可回滚。${ctx.pressure || ctx.lowElsewhere.length
      ? '磁盘虽有压力，仍建议把入口治理与缓存清理分开执行。'
      : (diskCaveat
        ? `${diskCaveat}，不能据此说磁盘宽裕；在口径补全前也没必要为几十 GiB 冒险触碰正在使用的环境。`
        : '磁盘目前足够宽裕，没必要为了几十 GiB 冒险触碰正在使用的环境。')}`
    : has
      ? '只有不在 PATH 前列或版本相同的旧安装，不影响当前使用；需要时先核对快捷方式与启动配置的引用再处理。'
      : '没有入口问题时无需治理；需要时用版本中心核对版本即可。';
  const entry = Object.assign(base, { summary, rationale, recommended: major, risk: maxRisk(actions), actions });
  if (!dupActions.length) return [entry];
  const dup = {
    id: 'entry-dup', letter: 'B', title: '移除重复安装（暂缓，逐项核对）', order: 3.5,
    summary: `共 ${dupActions.length} 份非首选的重复安装可由包管理器移除。先在版本中心核对实际使用的是哪一份，再逐项决定。`,
    rationale: '重复安装属于入口与用途需要厘清，不是自动卸载依据。卸载后只能重装原版本来回滚（需联网，不是原地恢复），所以不随入口治理一起推荐。',
    recommended: false, risk: maxRisk(dupActions), actions: dupActions,
  };
  return [entry, dup];
}

function buildSuggestions(facts, cleanup, scan, cfg) {
  const e = facts.entry;
  const g = facts.git;
  const sp = facts.space;
  const [A] = cleanup.tiers;
  const aVolumes = uniq(A.items.map(i => volumeOf(i.path)));
  const pressureVols = facts.disk ? facts.disk.low.filter(v => !aVolumes.length || aVolumes.includes(v.letter)) : [];
  // 空间偏低、但第一轮缓存不在其上的卷：清缓存缓解不了，不能据此推荐清理，也不能说「磁盘宽裕」。
  const lowElsewhere = facts.disk ? facts.disk.low.filter(v => !pressureVols.includes(v)).map(v => v.letter) : [];
  const ctx = { pressure: pressureVols.length > 0, lowElsewhere, cfg };
  const list = [];

  list.push(...entrySuggestion(facts, ctx));

  {
    const actions = [act('export.protect-list', { scanId: scan && scan.id ? scan.id : null }, '导出必须保留清单（有改动的仓库、Worktree、会话目录）',
      !!(scan && scan.id), scan && scan.id ? null : '巡检缺少编号')];
    list.push({
      id: 'protect', letter: null, title: '保护未提交工作', order: 2,
      summary: g
        ? `导出 ${fmtInt(g.dirty)} 个有改动的工作副本${g.linkedDirtyCount ? `（含 ${fmtInt(g.linkedDirtyCount)} 个附加 Worktree）` : ''}、会话目录等必须保留项清单。`
        : 'Git 区块本次未采集；仍可导出会话目录等保留项清单，有改动的仓库需补采后再确认。',
      rationale: '最需要防范的是误删工作成果；清单供后续任何清理、迁移或交接时对照，导出只写本工具的 reports 目录。',
      recommended: true, risk: maxRisk(actions), actions,
    });
  }

  {
    const actions = [
      versionCenterAction(e),
      launchToolAction(e, 'orcaterm', 'launch.orcaterm', '打开 OrcaTerm 整理多个 CLI 终端'),
      launchToolAction(e, 'procexp', 'launch.procexp', '以普通权限打开 Process Explorer'),
      act('open.storage-sense', {}, '打开存储感知设置（只管系统临时文件）', true),
    ];
    const names = e ? Object.values(e.tools).filter(t => t.installed && !['wiztree', 'pane'].includes(t.id)).map(t => t.name || t.id) : [];
    list.push({
      id: 'reuse', letter: null, title: '复用现有工具', order: 3,
      summary: names.length
        ? `本机已有 ${names.join('、')}；用版本中心核对版本与入口，用终端工具整理多个 CLI，用 Process Explorer 诊断进程与占用，Windows 临时文件交给存储感知。`
        : '本次没有确认到已安装的管理工具；存储感知仍可用于系统临时文件。',
      rationale: '现有工具已经能覆盖大半需求，没有必要先叠加另一套统一管理器；桌面应用继续用原快捷方式启动。',
      recommended: names.length > 0, risk: maxRisk(actions), actions,
    });
  }

  {
    const actions = [];
    const g = facts.git;
    for (const m of g ? objs(g.invalid) : []) {
      if (/worktree list/.test(str(m.reason))) continue;
      actions.push(act('git.quarantine-marker', { path: m.path }, `隔离 ${m.path} 下无效的 .git 标记（原地改名，内容不变，可回滚）`, true,
        '前置：执行前复核 Git 仍不认、上层目录没有 .git、没有进程占用'));
    }
    const u = facts.userPath;
    if (u && (u.missing.length || u.dup.length)) {
      actions.push(act('path.user-clean', {}, `清理用户级 PATH（${u.missing.length} 个失效、${u.dup.length} 个重复；先导出备份，可写回）`, true,
        '由你决定：改注册表中的用户环境变量，必须单独确认'));
    }
    const parts = [];
    if (actions.some(a => a.actionId === 'git.quarantine-marker')) parts.push(`${actions.filter(a => a.actionId === 'git.quarantine-marker').length} 处 Git 不认的 .git 标记可原地改名隔离`);
    if (actions.some(a => a.actionId === 'path.user-clean')) parts.push('用户级 PATH 有失效或重复条目');
    list.push({
      id: 'repair', letter: 'B', title: '可回滚的修复', order: 3.6,
      summary: parts.length ? `${parts.join('；')}。` : '本次没有发现需要修复的无效 .git 标记或用户级 PATH 条目。',
      rationale: '隔离 .git 标记是同目录改名、内容不变，属于标准级自动修复；清理用户级 PATH 改的是注册表，先导出备份、可写回，但必须单独确认。',
      recommended: false, risk: maxRisk(actions), actions,
    });
  }

  {
    const npmItem = A.items.find(i => i.actionId === 'cache.npm-clean');
    const pipItem = A.items.find(i => i.actionId === 'cache.pip-purge');
    const noSpace = sp ? null : '缓存与空间区块本次未采集';
    const npmFound = toolFound(facts, 'npm');
    const pyFound = toolFound(facts, 'python');
    const actions = [
      act('cache.npm-clean', {}, `清理 npm 内容缓存 _cacache${npmItem && npmItem.bytes != null ? `（${about(npmItem.bytes, sp && sp.lower(npmItem.id))}，不含 _npx）` : ''}`,
        !noSpace && !!npmItem && npmItem.bytes > 0 && npmFound !== false,
        noSpace || (!npmItem ? '巡检没有发现 npm 内容缓存' : npmItem.bytes > 0 ? (npmFound === false ? '未找到 npm' : null) : '缓存为空或大小未知')),
      act('cache.pip-purge', {}, `清理 pip 缓存${pipItem && pipItem.bytes != null ? `（${about(pipItem.bytes, sp && sp.lower(pipItem.id))}）` : ''}`,
        !noSpace && !!pipItem && pipItem.bytes > 0 && pyFound !== false,
        noSpace || (!pipItem ? '巡检没有发现 pip 缓存' : pipItem.bytes > 0 ? (pyFound === false ? '未找到主 Python' : null) : '缓存为空或大小未知')),
    ];
    const rationale = ctx.pressure
      ? `${pressureVols.map(v => v.letter).join('、')} 空间偏低，第一轮缓存清理的收益最明确；每批单独确认，清理后可能需要重新下载。`
      : ctx.lowElsewhere.length
        ? `${ctx.lowElsewhere.join('、')} 空间偏低，但第一轮缓存候选不在这些盘上，清理它们缓解不了；应先按实际分配口径定位该盘的大目录。需要时再单独批准。`
        : diskComfortCaveat(facts)
          ? `${diskComfortCaveat(facts)}，无法确认没有空间压力；需要时再单独批准，清理后可能需要重新下载。`
          : '磁盘宽裕，不必为几十 GiB 冒险；需要时再单独批准，清理后可能需要重新下载，影响离线使用和恢复速度。';
    list.push({
      id: 'cache-a', letter: 'A', title: '第一轮缓存清理', order: 4,
      summary: A.items.length
        ? `${A.items.map(i => aItemText(sp, i)).join(' + ')}，${aTotalText(sp, A).replace(/^(约|至少)/, '合计$1')}；仍需批准、占用检查和恢复条件确认，不等于已可回收空间。`
        : (noSpace ? '缓存与空间区块本次未采集，无法给出第一轮候选。' : '本次没有发现第一轮缓存候选。'),
      rationale, recommended: ctx.pressure && A.items.length > 0, risk: maxRisk(actions), actions,
    });
  }

  {
    const actions = [];
    const noSpace = sp ? null : '缓存与空间区块本次未采集';
    if (sp) {
      for (const b of sp.buildDirs) {
        const ok = b.trackedFiles === 0 && b.ignored === true;
        actions.push(act('build.quarantine', { path: b.path }, `隔离构建目录 ${b.path}（约 ${fmtGiB(b.allocatedBytes)}，移到同卷、仓库外的 .cm-quarantine，不释放空间）`, ok,
          ok ? null : '有已跟踪文件或未命中忽略规则，不满足隔离前置'));
      }
    }
    actions.push(act('codex.quarantine-old', {},
      sp && sp.oldCodex.length ? `隔离 ${sp.oldCodex.length} 个旧 Codex 独立版（约 ${fmtGiB(sp.oldCodexBytes)}，保留当前版与上一版）` : '隔离旧 Codex 独立版',
      !!(sp && sp.oldCodex.length), noSpace || (sp.oldCodex.length ? null : '没有可隔离的旧版本（保留当前版与上一版）')));
    // 3.4：Codex 之外的 AI 版本根，每个根单独隔离；没有确认 current/pin 的根不会出现在这里。
    const aiOld = facts.ai ? facts.ai.oldRoots.filter(r => r && r.id !== 'codex-standalone') : [];
    for (const r of aiOld) {
      actions.push(act('ai.quarantine-old', { rootId: r.id },
        `隔离 ${r.tool} 旧版本（${fmtInt(r.oldCount)} 个，${r.oldBytes == null ? '大小未知' : `${r.oldLowerBound ? '至少 ' : '约 '}${fmtGiB(r.oldBytes)}`}，保留 current 与上一版）`,
        true));
    }
    const uv = sp && sp.find('uv-cache');
    const uvFound = toolFound(facts, 'uv');
    actions.push(act('cache.uv-prune', {}, '运行 uv cache prune（只清理未引用缓存）',
      !!(uv && uv.exists !== false) && uvFound !== false,
      noSpace || (!uv || uv.exists === false ? '巡检没有发现 uv 缓存' : uvFound === false ? '未找到 uv' : '收益不相加：存在目录外硬链接引用时不能回收全部')));
    const pnpmFound = toolFound(facts, 'pnpm');
    for (const id of ['pnpm-store-c', 'pnpm-store-e']) {
      const t = sp && sp.find(id);
      const ms = measureState(t);
      actions.push(act('cache.pnpm-prune', { store: PNPM_STORE[id] }, `运行 pnpm store prune（${t ? t.name : id}）`,
        !!(t && t.exists !== false) && pnpmFound !== false,
        noSpace || (!t || t.exists === false ? '巡检没有发现该 store' : pnpmFound === false ? '未找到 pnpm'
          : ms.lowerBound || !ms.known ? '扫描未完成，收益只是下界' : null)));
    }
    const B = cleanup.tiers[1];
    // 同一句话里只用一个口径：计数与求和都限于"满足隔离前置"的子集，其余单独说明。
    const eligible = sp ? sp.buildDirs.filter(b => b.trackedFiles === 0 && b.ignored === true) : [];
    const elStates = eligible.map(b => measureState(b));
    const elKnown = elStates.filter(s => s.known);
    const bd = sumKnown(elStates.map(s => s.bytes));
    const bdLower = elKnown.length < elStates.length || elKnown.some(s => s.lowerBound);
    const bdText = !sp || !sp.buildDirs.length ? '没有发现的构建目录'
      : !eligible.length ? `${sp.buildDirs.length} 个构建目录都不满足隔离前置，无可计入项`
        : `${eligible.length} 个满足隔离前置的构建目录${elKnown.length ? about(bd, bdLower) : '大小未知'}（共扫描 ${sp.buildDirs.length} 个，其余不满足前置未计入）`;
    const aiBytes = sumKnown(aiOld.map(r => r.oldBytes));
    const aiLower = aiOld.some(r => r.oldLowerBound) || aiOld.some(r => !isNum(r.oldBytes));
    const aiText = aiOld.length ? ` + ${aiOld.length} 个 AI 版本根的旧版本（${aiOld.some(r => isNum(r.oldBytes)) ? about(aiBytes, aiLower) : '大小未知'}）` : '';
    list.push({
      id: 'cache-b', letter: null, title: '第二轮条件性候选', order: 5,
      summary: sp
        ? `${bdText}${sp.oldCodex.length ? ` + 旧 Codex 独立版${sp.oldCodexState.unknown ? '大小未知' : about(sp.oldCodexBytes, sp.oldCodexState.lowerBound)}` : ''}${aiText}，合计${about(B.totalBytes, B.lowerBound)}；uv、pnpm 只走原管理器命令，收益不相加。`
        : '缓存与空间区块本次未采集，无法给出第二轮候选。',
      rationale: '命中忽略规则不等于可以立即删除；构建目录隔离是移到同卷、仓库外的 .cm-quarantine（瞬时、可回滚，不会在仓库里留下未跟踪内容），不释放空间，观察无影响后才能经单独的永久删除动作释放；Next.js 的 .next 可能被运行中的服务读取，只能逐项确认。AI 旧版本只隔离旧目录，保留 current 与上一版；没有确认 current/pin 的版本根不会出现在这里。uv、pnpm 存在硬链接引用或未完成扫描，不能承诺回收量。',
      recommended: false, risk: maxRisk(actions), actions,
    });
  }

  {
    const wiz = e && e.tools.wiztree;
    const pe = e && e.tools.procexp;
    const unknown = e ? null : 'Agent 区块本次未采集，无法确认是否已安装';
    const actions = [
      wiz && wiz.installed
        ? act('launch.wiztree', {}, '打开 WizTree（按 Allocated 排序，只看不删）', true)
        : act('tools.install-wiztree', {}, '安装 WizTree（winget：AntibodySoftware.WizTree）', !!e, unknown),
      pe && pe.installed
        ? act('launch.procexp', {}, '以普通权限打开 Process Explorer', true)
        : act('tools.install-procexp', {}, '安装 Process Explorer（winget：Microsoft.Sysinternals.ProcessExplorer）', !!e, unknown),
    ];
    const state = (t, name) => (!e ? `${name} 安装情况未知` : t && t.installed ? `${name} 已安装` : `${name} 未安装`);
    list.push({
      id: 'tools', letter: 'C', title: '补充诊断工具', order: 6,
      summary: `${state(wiz, 'WizTree')}；${state(pe, 'Process Explorer')}${pe && pe.installed ? '，可直接用于进程与占用诊断' : ''}。`,
      rationale: 'WizTree 适合磁盘可视化盘点（只看不删），Process Explorer 适合进程与句柄诊断，不当「加速器」；安装需单独批准。',
      recommended: false, risk: maxRisk(actions), actions,
    });
  }

  {
    const paneCfg = objs(cfg.managementTools).find(t => t.id === 'pane');
    const url = paneCfg && (paneCfg.release || paneCfg.doc) || null;
    const pane = e && e.tools.pane;
    const actions = [
      act('pane.trial-checklist', {}, '生成 Pane 安全试点清单', true),
      act('open.url', { url }, '打开 Pane 发布页', !!url, url ? null : '配置里没有 Pane 发布页地址'),
    ];
    list.push({
      id: 'pane', letter: 'D', title: 'Pane 无敏感数据试点', order: 7,
      summary: pane && pane.installed
        ? 'Pane 已安装：先按试点清单核查边界，不直接接管正式项目。'
        : 'Pane 未安装，不必立即安装；如需跨 Agent Worktree 编排，只在无密钥、无真实业务数据的测试仓库试点。',
      rationale: 'README 描述了自动复制项目密钥文件、跨机器访问、删除会话时清理 Worktree 等行为，需先验证边界；通过后再讨论少量正式项目迁入。',
      recommended: false, risk: maxRisk(actions), actions,
    });
  }
  list.sort((x, y) => x.order - y.order);
  return { list, ctx };
}

// ---------- 结论与汇总 ----------

function buildConclusions(facts, cleanup, S) {
  const out = [];
  const d = facts.disk;
  // 数据不全、没参与判定的卷：正面结论必须带上这个口子，不能说成"没有压力"。
  const gap = d && d.skipped && d.skipped.length
    ? d.skipped.map(s => `${s.letter} ${s.reason}，未判定`).join('；') : '';
  if (d && d.vols.length) {
    if (!d.low.length) {
      const c = d.vols.find(v => v.letter === 'C:');
      const big = d.vols.filter(v => v.letter !== 'C:').sort((a, b) => b.freeBytes - a.freeBytes)[0];
      const tight = d.vols.slice().sort((a, b) => a.pct - b.pct)[0];
      const parts = [c, big].filter(Boolean).map(v => `${driveName(v.letter)}剩余约 ${fmtInt(v.freeGiB)} GiB`);
      const tail = tight && tight !== c && tight !== big ? `；${driveName(tight.letter)}相对更满，但仍剩约 ${fmtInt(tight.freeGiB)} GiB` : '';
      out.push(`${gap ? `已测卷无压力；${gap}。` : '没有紧迫的磁盘空间压力。'}${parts.join('，')}${tail}。`);
    } else {
      const aVols = uniq(cleanup.tiers[0].items.map(i => volumeOf(i.path)));
      const helps = !aVols.length || d.low.some(v => aVols.includes(v.letter));
      out.push(`${d.low.map(v => `${v.letter} 剩余约 ${fmtInt(v.freeGiB)} GiB（${v.pct}%）`).join('，')}，低于提示阈值；${helps
        ? '可以按批次推进第一轮缓存清理，但仍需逐项批准。'
        : '第一轮缓存候选不在这些盘上，清理缓存缓解不了，应先按实际分配口径定位该盘的大目录。'}${gap ? `另有 ${gap}。` : ''}`);
    }
  } else if (gap) {
    out.push(`磁盘容量本次无法判定：${gap}。未判定不等于没有压力。`);
  }
  const e = facts.entry;
  if (e) {
    const names = Object.values(e.tools).filter(t => t.installed && !['wiztree', 'pane'].includes(t.id))
      .map(t => (t.version ? `${t.name || t.id} ${t.version}` : (t.name || t.id)));
    if (names.length >= 2) out.push(`现有工具已经能覆盖大半需求。本机已有 ${names.join('、')}。没有必要先叠加另一套统一管理器。`);
  }
  const g = facts.git;
  if (g) {
    if (g.dirty > 0) {
      const linked = g.linkedDirtyCount > 0
        ? `其中 ${fmtInt(g.linkedDirtyCount)} 个附加 Worktree ${g.linkedCount > 0 && g.linkedDirtyCount >= g.linkedCount ? '全部' : ''}有改动。` : '';
      out.push(`最需要防范的是误删工作成果。去重后检查到 ${fmtInt(g.total)} 个独立 Git 工作副本：${fmtInt(g.dirty)} 个有未提交修改或未跟踪条目，${fmtInt(g.clean)} 个干净。${linked}`);
    } else {
      out.push(`检查到 ${fmtInt(g.total)} 个独立 Git 工作副本，均没有未提交修改或未跟踪条目。`);
    }
  }
  const [A] = cleanup.tiers;
  const sp = facts.space;
  if (sp && A.items.length) {
    const total = aTotalText(sp, A);
    out.push(`最明确的第一轮清理候选${total.startsWith('合计') ? `（${total}）` : total}：${A.items.map(i => aItemText(sp, i)).join('，')}。它们仍需批准、占用检查和恢复条件确认，不能直接视为已可回收空间。`);
  }
  const ai = facts.ai;
  if (ai && ai.oldCount > 0) {
    const bytes = ai.oldBytes == null ? '大小未知' : `${ai.oldLowerBound ? '至少 ' : '约 '}${ai.oldBytes < U.GiB ? fmtMiB(ai.oldBytes) : fmtGiB(ai.oldBytes)}`;
    out.push(`AI 工具另有 ${fmtInt(ai.oldCount)} 个旧版本（${bytes}，仅已检查且当前版本已确认的版本根），本工具不批量删除，可在 Agent 入口逐根隔离；动手前还需核对 current/pin 与占用。`);
  }
  if (e) {
    const bits = [];
    for (const b of e.broken) bits.push(`${b.agent.name} 的命令包装器仍在，但目标程序已不存在`);
    for (const m of e.multi.filter(x => x.major)) bits.push(`${m.agent.name} 有 ${Math.max(objs(m.agent.installs).length, 2)} 套入口`);
    for (const c of e.mismatches) bits.push(`${c.command || c.id} 命令优先解析到 ${c.resolvesTo || '其他程序'}`);
    const minor = e.multi.filter(x => !x.major).map(x => x.agent.name);
    if (minor.length && bits.length) bits.push(`另有 ${minor.join('、')} 存在多份安装，需厘清用途`);
    const codex = e.codexDiffers ? 'Codex 独立 CLI 与桌面内置后端版本不同，则不能简单当作「重复垃圾」删除。' : '';
    if (bits.length) out.push(`确实存在入口维护问题。${bits.join('；')}。${codex}`);
    else if (minor.length) out.push(`没有发现失效入口。${minor.join('、')} 存在多份安装，属于入口与用途需要厘清，不是自动卸载依据。${codex}`);
    else if (codex) out.push(`没有发现失效入口。${codex}`);
  }
  const missing = SECTION_IDS.filter(id => !S[id].usable).map(id => SECTION_TITLES[id]);
  if (missing.length) out.push(`本次有 ${missing.length} 个区块未采集或失败（${missing.join('、')}），相关结论缺失，不能视为「没有问题」。`);
  const pad = [
    '本轮为只读盘点；实际清理、入口修复、安装工具和设置修改均尚未执行。',
    '下一步每次只推进一种明确范围：先列出确切对象、影响、保留项与回滚方式，再取得批准。',
    '缓存不是备份；任何清理都要先确认恢复条件。',
  ];
  for (const p of pad) if (out.length < 3) out.push(p);
  if (out.length > 6) {
    // 超长时保留末尾的覆盖提示，截掉中间的次要项。
    const last = missing.length ? out[out.length - 1] : null;
    const head = out.slice(0, last ? 5 : 6);
    return last ? [...head, last] : head;
  }
  return out;
}

function buildHeadline(facts, suggestions, ctx) {
  const e = facts.entry;
  const g = facts.git;
  const hasTools = e && Object.values(e.tools).some(t => t.installed && !['wiztree', 'pane'].includes(t.id));
  const doing = [];
  if (e && e.broken.length) doing.push('修正失效入口');
  else if (e && e.majorCount > 0) doing.push('厘清重复入口');
  if (!g || g.dirty > 0) doing.push('保护未提交工作');
  let head = hasTools ? `先复用你已经拥有的管理工具${doing.length ? '，' + doing.join('、') : ''}` : (doing.length ? '先' + doing.join('、') : '本次没有发现必须立即处理的问题');
  head += ctx.pressure ? '；磁盘空间偏低，可按批次推进第一轮缓存清理' : '；不要先做全局清理';
  const pane = e && e.tools.pane;
  if (pane && !pane.installed) head += '，也不必立即安装 Pane';
  return head + '。';
}

function buildKeep(facts, cfg) {
  const keep = [];
  const g = facts.git;
  const sp = facts.space;
  const prot = classifyProtected(cfg);
  if (g) {
    const items = [
      ...g.linkedDirty.slice().sort(byTrackedDesc).map(r => `${r.path}（附加 Worktree，${dirtyKindLabel(r)}，${changeText(r)}）`),
      ...g.dirtyRepos.filter(r => !r.isLinkedWorktree).slice().sort(byTrackedDesc).map(r => `${r.path}（${dirtyKindLabel(r)}，${changeText(r)}）`),
    ];
    if (g.dirty > g.dirtyRepos.length) items.push(`另有 ${fmtInt(g.dirty - g.dirtyRepos.length)} 个有改动的工作副本未在明细中列出，以 Git 统计为准`);
    if (items.length) keep.push({ title: '有改动的仓库与 Worktree', items });
  }
  {
    const sessions = sp ? sp.targets.filter(t => t.category === 'session' && t.exists !== false).map(t => `${t.path}：${t.name}`) : [];
    const listed = sp ? sp.targets.filter(t => t.category === 'session').map(t => t.path) : [];
    const extra = prot.session.filter(p => !listed.some(x => samePath(x, p)));
    const items = [...sessions, ...extra];
    if (items.length) keep.push({ title: 'Agent 会话、认证与配置', items });
  }
  {
    const ai = facts.ai;
    const roots = ai ? ai.roots.filter(r => r && r.exists === true) : [];
    if (roots.length) {
      keep.push({
        title: 'AI 工具版本根与当前版本',
        items: [
          ...roots.map(r => `${r.tool}：${r.root}（current=${r.current || '未确认'}）`),
          '旧版本只能在确认 current/pin 与没有进程从这些目录运行后逐个处理，不能按目录名整批删除',
        ],
      });
    }
  }
  {
    const hits = facts.proc ? facts.proc.hits : [];
    const items = uniq(hits.map(h => `${h.name}：${h.reason || '勿动清单'}`));
    items.push('不按进程名或「后台很多」批量结束 node.exe／python.exe／MCP 进程');
    keep.push({ title: '代理、远控、Hyper-V/WSL、沙箱与业务服务', items });
  }
  if (prot.data.length) {
    const ki = knownItemContext(facts);
    keep.push({
      title: '其他保护路径（模型、业务数据、WSL、规则源）',
      items: prot.data.map(p => { const l = KI.labelOf(p, ki); return l ? `${p}（识别为 ${l}）` : p; }),
    });
  }
  if (prot.system.length) keep.push({ title: '系统与应用安装目录', items: prot.system });
  if (g && g.invalid.length) keep.push({ title: '无效 .git 标记（不删除；只允许原地改名隔离）', items: g.invalid.map(m => m.path) });
  return keep;
}

function buildCoverage(S, facts, extra) {
  const out = [];
  const push = s => { if (s && !out.includes(s)) out.push(s); };
  for (const id of SECTION_IDS) {
    const s = S[id];
    const title = SECTION_TITLES[id];
    if (!s.usable) {
      const err = s.sec && Array.isArray(s.sec.errors) && s.sec.errors[0] ? `：${s.sec.errors[0].message || s.sec.errors[0].step}` : '';
      const why = { missing: '区块缺失', skipped: '已跳过', error: '采集失败' }[s.status] || `状态 ${s.status}`;
      push(`「${title}」本次未采集（${why}${err}），相关结论缺失`);
    } else if (s.status === 'partial') {
      const errs = Array.isArray(s.sec.errors) ? s.sec.errors : [];
      push(`「${title}」部分完成：${errs.length} 个步骤出错（${errs.slice(0, 3).map(x => x.step).join('、') || '未知步骤'}）`);
    }
    if (s.sec && s.sec.reusedFrom) push(`「${title}」沿用巡检 ${s.sec.reusedFrom} 的结果，不是本次实测`);
  }
  for (const id of SECTION_IDS) {
    const s = S[id];
    for (const l of s.sec && Array.isArray(s.sec.limits) ? s.sec.limits : []) push(String(l));
  }
  const g = facts.git;
  if (g && g.repos.length < g.total) push(`Git 明细列出 ${g.repos.length} 个工作副本，统计以汇总为准（共 ${g.total} 个）`);
  if (g && g.discovery && g.discovery.truncated) push('项目发现达到遍历上限，可能有仓库未纳入');
  const sp = facts.space;
  if (sp) {
    for (const t of sp.targets) {
      const ms = measureState(t);
      if (t.exists === false || (ms.known && !ms.lowerBound)) continue;
      if (out.some(l => l.includes(t.name))) continue;
      push(ms.known ? `${t.name} 统计不完整，只能报告至少 ${fmtGiB(ms.bytes)}` : `${t.name} 大小未知，不能记成 0`);
    }
  }
  for (const x of extra) push(x);
  return out;
}

function buildBackupIdentity(health) {
  const disks = health && health.raw && Array.isArray(health.raw.disks) ? health.raw.disks : [];
  const groups = disks.map(d => ({
    letters: uniq(arr(d.letters).map(x => String(x || '').trim().toUpperCase()).filter(x => /^[A-Z]:$/.test(x))).sort(),
    diskNumber: isNum(d.number) ? d.number : null,
    model: str(d.model) || null,
  })).filter(g => g.letters.length);
  return { groups, note: '同盘分区互相复制不能抵御物理盘故障' };
}

function trendFindings(scan, facts, thresholds, historyTail) {
  const history = require('./history');
  const previous = history.previousOf(Array.isArray(historyTail) ? historyTail : [], scan && scan.id);
  if (!previous) return [];
  const sec = id => scan && scan.sections && scan.sections[id];
  const currentReuse = id => {
    const s = sec(id);
    return !!(s && (s.freshness === 'user-reuse' || s.reusedFrom));
  };
  const previousReuse = id => previous.freshness && previous.freshness[id]
    ? previous.freshness[id] === 'user-reuse'
    : (previous.reused || []).includes(id);
  const suppress = id => currentReuse(id) && previousReuse(id);
  const out = [];
  const add = (id, severity, section, title, detail, category = 'hardware') => out.push({ id, severity, category, section, title, detail, paths: [] });

  const system = sec('system');
  if (!suppress('system') && system && system.status !== 'error' && system.status !== 'skipped' && system.data) {
    const before = new Map((previous.volumes || []).filter(v => v && v.letter).map(v => [String(v.letter).toUpperCase(), v.freeBytes]));
    const minGiB = Number.isFinite(Number(thresholds.trendVolumeDropGiB)) ? Number(thresholds.trendVolumeDropGiB) : 20;
    for (const v of system.data.volumes || []) {
      const letter = String(v.letter || '').toUpperCase();
      const old = before.get(letter);
      if (!/^[A-Z]:$/.test(letter) || !isNum(old) || !isNum(v.freeBytes)) continue;
      const dropGiB = (old - v.freeBytes) / U.GiB;
      if (dropGiB >= minGiB) add(`trend-volume-drop-${letter}`, 'medium', 'system',
        `${letter} 可用空间较上次减少 ${fmtGiB(dropGiB)} GiB`,
        `与巡检 ${previous.id} 相比，可用空间减少 ${fmtGiB(dropGiB)} GiB（阈值 ${minGiB} GiB）；这是历史变化提示，不等同于磁盘故障。`, 'space');
    }
  }

  const health = sec('health');
  if (!suppress('health') && health && health.status !== 'error' && health.status !== 'skipped' && health.data) {
    const currentErrors = health.data.events && health.data.events.errors;
    const beforeErrors = previous.health && previous.health.diskEventErrors;
    if (isNum(currentErrors) && isNum(beforeErrors) && currentErrors - beforeErrors >= 1) {
      add('trend-disk-errors', 'high', 'health', '磁盘类错误较上次增加',
        `System 日志磁盘类错误从 ${beforeErrors} 条增至 ${currentErrors} 条（巡检 ${previous.id}）；先复核事件与备份状态。`);
    }
    const currentUnhealthy = (health.data.disks || []).filter(d => d.healthStatus && !/^healthy$/i.test(String(d.healthStatus))).length;
    const beforeUnhealthy = previous.health && previous.health.unhealthyDisks;
    if (isNum(beforeUnhealthy) && currentUnhealthy - beforeUnhealthy >= 1) {
      add('trend-unhealthy-disks', 'high', 'health', '健康异常物理盘较上次增加',
        `健康异常物理盘从 ${beforeUnhealthy} 块增至 ${currentUnhealthy} 块（巡检 ${previous.id}）；先复核对应设备状态与备份。`);
    }
  }

  const git = sec('git');
  const currentDirty = facts.git && facts.git.dirty;
  const beforeDirty = previous.dirtyRepos;
  const dirtyJump = Number.isFinite(Number(thresholds.trendDirtyRepoJump)) ? Number(thresholds.trendDirtyRepoJump) : 10;
  if (!suppress('git') && git && git.status !== 'error' && git.status !== 'skipped' && isNum(currentDirty) && isNum(beforeDirty)
    && currentDirty - beforeDirty >= dirtyJump) {
    add('trend-dirty-repos', 'info', 'git', `有改动的仓库较上次增加 ${currentDirty - beforeDirty} 个`,
      `有改动的仓库从 ${beforeDirty} 个增至 ${currentDirty} 个（巡检 ${previous.id}）；这表示工作树状态变化，不是清理建议。`, 'data-risk');
  }
  return out;
}

// ---------- 入口 ----------

function analyze(scan, config, historyTail = null) {
  const cfg = config && typeof config === 'object' ? config : {};
  const th = Object.assign({}, DEFAULT_THRESHOLDS, cfg.thresholds && typeof cfg.thresholds === 'object' ? cfg.thresholds : {});
  const S = {};
  for (const id of SECTION_IDS) S[id] = sectionInfo(scan, id);
  const extra = [];
  const safe = (label, fn, fallback) => {
    try { return fn(); } catch (e) {
      extra.push(`分析步骤「${label}」出错，相关结论可能缺失：${e && e.message ? e.message : e}`);
      return fallback;
    }
  };

  const facts = {
    disk: safe('磁盘', () => diskFacts(S.system.data, th, historyTail), null),
    git: safe('Git', () => gitFacts(S.git.data), null),
    entry: safe('入口', () => entryFacts(S.agents.data, cfg), null),
    ai: safe('AI 数据', () => aiFacts(S.agents.data && S.agents.data.ai), null),
    space: safe('空间', () => spaceFacts(S.space.data), null),
    proc: safe('进程', () => procFacts(S.processes.data, th), null),
    dev: safe('开发环境', () => devFacts(S.devenv.data), null),
    userPath: safe('用户级 PATH', () => userPathFacts(S.agents.data), null),
    health: safe('硬件健康', () => healthFacts(S.health.data, th), null),
  };

  const cleanup = safe('清理分级', () => buildCleanup(facts, cfg), null) || emptyCleanup();

  const findings = [];
  const add = f => findings.push({
    id: f.id, severity: SEVERITIES.includes(f.severity) ? f.severity : 'info', category: f.category,
    title: f.title, detail: f.detail || '', paths: uniq(arr(f.paths).map(String)), section: f.section,
  });
  safe('磁盘发现', () => diskFindings(facts.disk, th, add));
  safe('数据风险发现', () => gitFindings(facts.git, add));
  safe('入口发现', () => entryFindings(facts.entry, add));
  safe('AI 数据发现', () => aiFindings(facts.ai, add));
  safe('空间发现', () => spaceFindings(facts.space, cleanup, add));
  safe('进程发现', () => procFindings(facts.proc, th, add));
  safe('工具发现', () => toolFindings(facts.entry, add));
  safe('用户级 PATH 发现', () => userPathFindings(facts.userPath, add));
  safe('硬件健康发现', () => healthFindings(facts.health, th, add));
  const trend = safe('历史趋势发现', () => trendFindings(scan, facts, th, historyTail), []);
  for (const f of trend) add(f);
  findings.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));

  const sug = safe('下一步建议', () => buildSuggestions(facts, cleanup, scan, cfg), null) || { list: [], ctx: { pressure: false } };
  const conclusions = safe('结论', () => buildConclusions(facts, cleanup, S), null)
    || ['本次分析未能生成结论，请查看覆盖范围中的错误说明。', '本轮为只读盘点；实际清理、入口修复、安装工具和设置修改均尚未执行。', '下一步每次只推进一种明确范围。'];
  const headline = safe('核心建议', () => buildHeadline(facts, sug.list, sug.ctx), null) || '先保护未提交工作，不要先做全局清理。';
  const keep = safe('勿动清单', () => buildKeep(facts, cfg), null) || [];
  const backupIdentity = safe('备份身份', () => buildBackupIdentity(facts.health), { groups: [], note: '同盘分区互相复制不能抵御物理盘故障' });
  const [A, B] = cleanup.tiers;
  let coverage;
  try { coverage = buildCoverage(S, facts, extra); } catch (e) {
    coverage = [...extra, `覆盖范围汇总出错，以下结论可能不完整：${e && e.message ? e.message : e}`];
  }
  if (!backupIdentity.groups.length && !coverage.some(x => x.includes('partitions-fallback'))) {
    coverage.push('partitions-fallback：本次未能确认盘符到物理盘的映射；请勿假设不同盘符就是不同物理盘。');
  }

  const counts = {
    findingsHigh: findings.filter(f => f.severity === 'high').length,
    findingsMedium: findings.filter(f => f.severity === 'medium').length,
    dirtyRepos: facts.git ? facts.git.dirty : null,
    brokenEntries: facts.entry ? facts.entry.broken.length : null,
    tierABytes: facts.space ? A.totalBytes : null,
    tierBBytes: facts.space ? B.totalBytes : null,
    tierALowerBound: !!(facts.space && A.lowerBound),
    tierBLowerBound: !!(facts.space && B.lowerBound),
  };
  // 旧巡检没有 AI 数据时不要新增 null 键：既有的 counts 契约保持原样，消费方按缺键处理。
  if (facts.ai) {
    counts.aiOldVersions = facts.ai.oldCount;
    counts.aiOldBytes = facts.ai.oldBytes;
    counts.aiStaleFiles = facts.ai.staleFiles;
  }

  return {
    generatedAt: U.nowIso(),
    headline,
    counts,
    conclusions,
    findings,
    cleanup,
    suggestions: sug.list,
    keep,
    backupIdentity,
    trend,
    coverage,
  };
}

module.exports = {
  analyze, classifyDirty, taskStateLabel, measureState, preferredInstall, sectionInfo,
  fmtNum, fmtInt, fmtGiB, fmtMiB,
  SECTION_IDS, SECTION_TITLES, ACTION_RISK, MANAGER_LABEL, BUILD_KIND_LABEL, buildBackupIdentity, trendFindings,
};
