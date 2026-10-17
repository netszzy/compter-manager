'use strict';
// 只读采集：缓存/临时/运行时/会话目录的实际占用、构建目录发现与 Git 检查、Codex 独立版历史版本。
// 只读目录项和文件元数据（fsmeasure），不读缓存、会话、凭据或数据库正文。

const fsp = require('fs').promises;
const path = require('path');
const U = require('../util');
const { measure, emptyMeasure } = require('./fsmeasure');
const I = require('../incremental');
const guard = require('../actions/guard');
const { walk } = require('../actions/_measure');

const BUILD_DISCOVERY_CONCURRENCY = 16;
const BUILD_MEASURE_PARALLEL = 3;
const CHILDREN_TOP = 12;
const OCCUPANCY_BUDGET_MS = 30_000;

const gib = b => U.toGiB(b, 2);

// fsmeasure 子项结果去掉自身标识字段，只留 Measure。
function asMeasure(m) {
  const { name, isDir, children, exists, ...rest } = m;
  return rest;
}

// ---------- 目标目录 ----------

async function measureTarget(t, ctx, defaults, pct = null) {
  const p = U.expandPath(t.path);
  const parts = t.parts || [];
  const budgetSec = t.timeBudgetSec || defaults.timeBudgetSec || 120;
  const base = {
    id: t.id, name: t.name, path: p, exists: false,
    category: t.category, tier: t.tier, protected: !!t.protected,
    manager: t.manager || null, doc: t.doc || null,
  };

  let isLink = false, linkTarget = null;
  try {
    const st = await fsp.lstat(p);
    if (st.isSymbolicLink()) { isLink = true; linkTarget = await U.realpathSafe(p); }
  } catch { /* 不存在或无权限交给 measure 判定 */ }

  // 一级子目录分项（parts）只支持单层 rel，与 children 同一次遍历；多层 rel 单独测。
  const nestedParts = parts.filter(pt => /[\\/]/.test(pt.rel));
  const topLevel = !!(t.breakdown || parts.length > nestedParts.length);
  const m = await measure(p, {
    timeBudgetMs: budgetSec * 1000,
    concurrency: defaults.concurrency,
    signal: ctx.signal,
    hardlinkCheck: !!t.hardlinkCheck,
    oldDays: t.oldDays || null,
    topLevel,
    onProgress: pr => ctx.progress(pct, `${t.name}：已测 ${pr.files} 个文件，${gib(pr.allocatedBytes)} GiB`),
  });
  const kids = m.children || [];

  const partsOut = [];
  for (const pt of parts) {
    const pp = path.join(p, pt.rel);
    let pm;
    if (nestedParts.includes(pt)) {
      const r = await measure(pp, { timeBudgetMs: budgetSec * 1000, concurrency: defaults.concurrency, signal: ctx.signal, hardlinkCheck: !!t.hardlinkCheck });
      pm = { ...asMeasure(r), exists: r.exists };
    } else {
      const c = kids.find(k => k.name.toLowerCase() === pt.rel.toLowerCase());
      if (c) pm = { ...asMeasure(c), exists: true };
      // 父目录完整读完仍没有该子项才是真不存在；父目录不可读时是未知。
      else if (m.exists && m.complete) pm = emptyMeasure({ exists: false });
      else pm = emptyMeasure({ exists: m.exists, complete: false, truncatedReason: m.truncatedReason });
    }
    partsOut.push({ id: pt.id, name: pt.name, path: pp, tier: pt.tier || t.tier, ...pm });
  }

  const out = {
    ...base,
    ...asMeasure(m),
    measuredAt: U.nowIso(),
    freshness: 'measured',
    exists: m.exists,
    parts: partsOut,
    children: t.breakdown ? kids.slice(0, CHILDREN_TOP).map(k => ({ name: k.name, allocatedBytes: k.allocatedBytes })) : [],
  };
  // 根本身是链接时按口径不跟随，0 字节不是测量结果，标记未完成以免被当成「已知为 0」。
  if (isLink) out.complete = false;

  // 覆盖限制：未知不能记成 0。
  if (!m.exists) ctx.addLimit(`${t.name} 路径不存在，未测量：${p}`);
  else if (isLink) ctx.addLimit(`${t.name} 本身是目录链接（指向 ${linkTarget || '无法解析的位置'}），按口径不跟随，未计入`);
  else if (!m.complete && !m.truncatedReason) ctx.addLimit(`${t.name} 当前权限无法读取，未提权，不能记成 0`);
  else {
    if (m.truncatedReason === 'time-budget') {
      ctx.addLimit(`${t.name} 达到有界扫描时限（${budgetSec} 秒），未遍历完成，至少 ${gib(m.allocatedBytes)} GiB，这是下界`);
      if (t.hardlinkCheck) ctx.addLimit(`${t.name} 未遍历完成，目录外硬链接字节数不可靠`);
    } else if (m.truncatedReason === 'aborted') {
      ctx.addLimit(`${t.name} 测量被取消，数字是下界`);
    }
    if (m.denied) ctx.addLimit(`${t.name} 有 ${m.denied} 处访问失败，相关数字不包含这些项`);
  }
  ctx.addEvidence(`空间测量：${t.name}`, { code: out.complete ? 0 : 1, ms: m.ms }, {
    command: `fsmeasure "${p}"（lstat 元数据，不读正文）`,
    note: !m.exists ? '路径不存在'
      // 未完成或有拒绝时 0 字节不代表空，写「未知」；有数字时写「至少」
      : (!out.complete || m.denied) && !m.allocatedBytes
        ? `大小未知（${m.denied ? `拒绝 ${m.denied} 处` : '未完成'}），不能记成 0`
        : `${!out.complete || m.denied ? '至少 ' : ''}${gib(m.allocatedBytes)} GiB 实际占用，逻辑 ${gib(m.logicalBytes)} GiB，${m.files} 个文件，拒绝 ${m.denied}，跳过重解析点 ${m.reparseSkipped}${out.complete ? '' : '，未完成'}`,
  });
  return out;
}

// ---------- 构建目录 ----------

async function matchKind(kinds, parentDir, name, siblingNames) {
  for (const k of kinds) {
    const sib = String(k.sibling || '');
    if (!sib) return k;
    if (k.siblingInside) {
      if (await U.exists(path.join(parentDir, name, sib))) return k;
    } else if (siblingNames.has(sib.toLowerCase())) return k;
  }
  return null;
}

/** 有界 BFS：目录名匹配 kinds 且 sibling 条件满足即候选，不再向内下钻；不跟随 junction。 */
async function discoverBuildDirs(cfg, skipDirs, { deadline, signal }) {
  const t0 = Date.now();
  const depth = Number.isFinite(cfg.depth) ? cfg.depth : 5;
  const byName = new Map();
  for (const k of cfg.kinds || []) {
    const key = String(k.dirName).toLowerCase();
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(k);
  }
  const skip = new Set((skipDirs || []).map(s => s.toLowerCase()));
  const visited = new Set();
  const candidates = [];
  const queue = [];
  const roots = [];
  let dirsVisited = 0, denied = 0, truncated = false;
  for (const r of cfg.roots || []) {
    const p = U.expandPath(r);
    let ok = false, isReparse = false;
    try {
      const st = await fsp.lstat(p);
      isReparse = st.isSymbolicLink();
      ok = st.isDirectory() && !isReparse;
    } catch { /* 不存在或无权限 */ }
    roots.push({ path: p, exists: ok, isReparse });
    if (ok) queue.push({ dir: p, level: 0 });
  }

  await new Promise(resolve => {
    let running = 0;
    const pump = () => {
      while (running < BUILD_DISCOVERY_CONCURRENCY && queue.length) {
        if ((signal && signal.aborted) || Date.now() > deadline) { truncated = true; queue.length = 0; break; }
        const item = queue.shift();
        const key = item.dir.toLowerCase();
        if (visited.has(key)) continue;
        visited.add(key);
        running++;
        visit(item).catch(() => {}).then(() => { running--; pump(); });
      }
      if (running === 0) resolve();
    };
    const visit = async ({ dir, level }) => {
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch (e) {
        if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') denied++;
        return;
      }
      dirsVisited++;
      const names = new Set(entries.map(e => e.name.toLowerCase()));
      for (const e of entries) {
        if (!e.isDirectory() || e.isSymbolicLink()) continue;
        const lower = e.name.toLowerCase();
        const ks = byName.get(lower);
        if (ks) {
          const k = await matchKind(ks, dir, e.name, names);
          if (k) { candidates.push({ kind: k.kind, summaryOnly: !!k.summaryOnly, path: path.join(dir, e.name) }); continue; }
        }
        if (skip.has(lower)) continue;
        // 候选目录本身的层级不超过 depth。
        if (level + 1 < depth) queue.push({ dir: path.join(dir, e.name), level: level + 1 });
      }
    };
    pump();
  });
  candidates.sort((a, b) => a.path.localeCompare(b.path));
  return { roots, candidates, dirsVisited, denied, truncated, ms: Date.now() - t0 };
}

async function gitCheck(dir, signal) {
  const opts = signal ? { signal } : {};
  const parent = path.dirname(dir);
  const name = path.basename(dir);
  const top = await U.git(parent, ['rev-parse', '--show-toplevel'], opts);
  if (top.code !== 0 || !top.stdout.trim()) return { repo: null, trackedFiles: null, ignored: null };
  const t = path.resolve(top.stdout.trim());
  const repo = (await U.realpathSafe(t)) || t;
  const ls = await U.git(parent, ['ls-files', '-z', '--', name], opts);
  const trackedFiles = ls.code === 0 ? ls.stdout.split('\0').filter(Boolean).length : null;
  const ci = await U.git(parent, ['check-ignore', '-q', name], opts);
  const ignored = ci.code === 0 ? true : ci.code === 1 ? false : null;
  return { repo, trackedFiles, ignored };
}

async function buildScan(config, ctx, defaults, pct = null) {
  const cfg = config.buildScan || {};
  const t0 = Date.now();
  const budgetSec = cfg.timeBudgetSec || 240;
  const deadline = t0 + budgetSec * 1000;
  const minBytes = (config.thresholds && config.thresholds.buildDirMinBytes) || 0;
  const kinds = cfg.kinds || [];
  const roots = [];
  const buildDirs = [];
  let unmeasured = 0, undecided = 0;
  let dirsVisited = 0, denied = 0, candidateCount = 0, truncated = false;
  const uniqueDirs = new Set();
  const discoveryCfg = { ...cfg, roots: [] };
  const reuseOptions = {
    incremental: ctx.incremental,
    previousScan: ctx.previousScan, config, currentVolumes: ctx.currentVolumes,
    systemMeasuredThisTick: ctx.systemMeasuredThisTick, now: Date.now(),
  };

  for (const configRoot of cfg.roots || []) {
    if (ctx.aborted()) break;
    const reusable = ctx.incremental ? I.shouldReuseBuildRoot(configRoot, reuseOptions) : { ok: false };
    if (reusable.ok) {
      const root = { ...reusable.previous, freshness: 'volume-stable-reuse' };
      roots.push(root);
      candidateCount += root.candidateCount || 0;
      truncated ||= root.truncated === true;
      const delta = reusable.deltaGiB.toFixed(3);
      ctx.addLimit(`${configRoot} 发现沿用巡检 ${ctx.previousScan.id}；该根可用空间变化 ${delta} GiB < ${reusable.limit} GiB；该根上新出现的 target/.next 在卷静默期间可能未纳入`);
      const expanded = U.expandPath(configRoot);
      for (const item of (ctx.previousScan.sections.space.data.buildDirs || [])) {
        if (!U.isInside(expanded, item.path)) continue;
        const key = U.norm(item.path);
        if (uniqueDirs.has(key)) continue;
        uniqueDirs.add(key);
        buildDirs.push({ ...item, freshness: 'volume-stable-reuse' });
      }
      continue;
    }

    const disc = await discoverBuildDirs({ ...discoveryCfg, roots: [configRoot] }, config.discoverySkipDirs, { deadline, signal: ctx.signal });
    const foundRoot = disc.roots[0] || { path: U.expandPath(configRoot), exists: false };
    if (foundRoot.isReparse) ctx.addLimit(`构建目录扫描根是链接/重解析点，按口径不跟随：${foundRoot.path}`);
    else if (!foundRoot.exists) ctx.addLimit(`构建目录扫描根不存在：${foundRoot.path}`);
    if (disc.truncated) ctx.addLimit(`构建目录发现达到时间预算（${budgetSec} 秒），候选可能不全`);
    if (disc.denied) ctx.addLimit(`构建目录发现中有 ${disc.denied} 个目录拒绝访问，其中的构建目录未纳入`);
    dirsVisited += disc.dirsVisited;
    denied += disc.denied;
    candidateCount += disc.candidates.length;
    truncated ||= disc.truncated;

    // 先测会进入 B 级候选的构建目录，再测只做汇总的 node_modules / venv。
    const order = [...disc.candidates].sort((a, b) => Number(a.summaryOnly) - Number(b.summaryOnly));
    const results = new Map();
    const limit = U.pLimit(BUILD_MEASURE_PARALLEL);
    const concurrency = Math.max(4, Math.floor((defaults.concurrency || 48) / BUILD_MEASURE_PARALLEL));
    await Promise.all(order.map(c => limit(async () => {
      const left = deadline - Date.now();
      if (left <= 0 || (ctx.signal && ctx.signal.aborted)) return;
      results.set(c.path, await measure(c.path, { timeBudgetMs: left, concurrency, signal: ctx.signal }));
      if (results.size % 10 === 0) ctx.progress(pct, `构建目录：已测 ${results.size}/${order.length}`);
    })));

    const rootBuildDirs = [];
    for (const c of order.filter(x => !x.summaryOnly)) {
      const m = results.get(c.path);
      if (!m) { unmeasured++; continue; }
      if (m.allocatedBytes < minBytes) { if (!m.complete) undecided++; continue; }
      const g = await gitCheck(c.path, ctx.signal);
      rootBuildDirs.push({ path: c.path, kind: c.kind, ...g, ...asMeasure(m), measuredAt: U.nowIso(), freshness: 'measured' });
    }
    for (const d of rootBuildDirs) {
      const key = U.norm(d.path);
      if (!uniqueDirs.has(key)) { uniqueDirs.add(key); buildDirs.push(d); }
    }
    const summaries = kinds.filter(k => k.summaryOnly).map(k => {
      const list = order.filter(c => c.kind === k.kind);
      let logicalBytes = 0, allocatedBytes = 0, complete = foundRoot.exists && !disc.truncated && !disc.denied;
      for (const c of list) {
        const m = results.get(c.path);
        if (!m) { complete = false; continue; }
        logicalBytes += m.logicalBytes;
        allocatedBytes += m.allocatedBytes;
        if (!m.complete) complete = false;
      }
      return { kind: k.kind, count: list.length, logicalBytes, allocatedBytes, complete };
    });
    roots.push({
      configRoot, path: foundRoot.path, letter: I.volumeLetterOf(configRoot), exists: foundRoot.exists,
      truncated: disc.truncated, dirsVisited: disc.dirsVisited, denied: disc.denied,
      candidateCount: disc.candidates.length, measuredAt: U.nowIso(), freshness: 'measured',
      candidates: order.map(c => ({ kind: c.kind, summaryOnly: !!c.summaryOnly, path: c.path })), summaries,
    });
  }

  buildDirs.sort((a, b) => b.allocatedBytes - a.allocatedBytes);
  const buildSummary = kinds.filter(k => k.summaryOnly).map(k => {
    const matches = roots.map(r => (r.summaries || []).find(s => s.kind === k.kind)).filter(Boolean);
    return {
      kind: k.kind,
      count: matches.reduce((n, s) => n + s.count, 0),
      logicalBytes: matches.reduce((n, s) => n + s.logicalBytes, 0),
      allocatedBytes: matches.reduce((n, s) => n + s.allocatedBytes, 0),
      complete: roots.length === (cfg.roots || []).length && roots.every(r => {
        const summary = (r.summaries || []).find(s => s.kind === k.kind);
        return summary && summary.complete;
      }),
    };
  });

  if (unmeasured || undecided) ctx.addLimit(`构建目录：${unmeasured} 个候选因时间预算未测量，${undecided} 个未测完且未达阈值，无法判定是否进入候选`);
  for (const s of buildSummary) if (!s.complete) ctx.addLimit(`${s.kind} 汇总未完成（共享 ${budgetSec} 秒预算），数字是下界`);
  const big = buildDirs.filter(b => b.trackedFiles == null || b.ignored == null);
  if (big.length) ctx.addLimit(`${big.length} 个构建目录不在 Git 仓库内或 Git 检查失败，无法确认是否被忽略`);
  const buildDiscovery = {
    truncated, dirsVisited, denied, candidateCount, ms: Date.now() - t0, roots,
  };
  ctx.addEvidence('构建目录发现与测量', { code: truncated || denied || unmeasured ? 1 : 0, ms: buildDiscovery.ms }, {
    command: 'readdir 按根有界 BFS + fsmeasure；git rev-parse --show-toplevel / ls-files -z -- <dir> / check-ignore -q <dir>',
    note: `${roots.length} 个根，访问 ${dirsVisited} 个目录，${candidateCount} 个候选，${buildDirs.length} 个达到阈值`,
  });
  return { buildDirs, buildSummary, buildDiscovery };
}

// ---------- Codex 独立版历史版本 ----------

// 「0.162.1-x86_64-pc-windows-msvc」「0.162.0-alpha.17.2-…」→ 可比较的版本键；不认识的格式返回 null。
function parseVersionName(name) {
  const m = String(name).match(/^v?(\d+(?:\.\d+)*)(?:-((?:alpha|beta|rc|pre|preview)[0-9A-Za-z.]*))?(?:-|$)/i);
  if (!m) return null;
  return { nums: m[1].split('.').map(Number), pre: m[2] || null };
}

function comparePre(a, b) {
  const pa = a.split('.'), pb = b.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] == null) return -1;
    if (pb[i] == null) return 1;
    const na = /^\d+$/.test(pa[i]), nb = /^\d+$/.test(pb[i]);
    if (na && nb) { const d = Number(pa[i]) - Number(pb[i]); if (d) return d; continue; }
    if (na !== nb) return na ? -1 : 1;
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

function compareVersionNames(a, b) {
  const va = parseVersionName(a), vb = parseVersionName(b);
  if (!va || !vb) return va ? 1 : vb ? -1 : a.localeCompare(b);
  for (let i = 0; i < Math.max(va.nums.length, vb.nums.length); i++) {
    const d = (va.nums[i] || 0) - (vb.nums[i] || 0);
    if (d) return d;
  }
  if (va.pre && !vb.pre) return -1;
  if (!va.pre && vb.pre) return 1;
  if (va.pre && vb.pre) return comparePre(va.pre, vb.pre);
  return 0;
}

/**
 * 保留：current、current 之前最近的 keep-1 个版本、比 current 新的版本（可能是待切换的更新），
 * 以及无法解析版本号的目录。没有 current 时保留最新的 keep 个。
 */
function planKeep(names, currentName, keepCount) {
  const sorted = [...names].sort(compareVersionNames);
  const keepN = Math.max(1, keepCount || 2);
  const curIdx = currentName ? sorted.findIndex(n => n.toLowerCase() === currentName.toLowerCase()) : -1;
  return sorted.map((name, i) => {
    let keep;
    if (!parseVersionName(name)) keep = true;
    else if (curIdx >= 0) keep = i >= curIdx - (keepN - 1);
    else keep = i >= sorted.length - keepN;
    return { name, isCurrent: i === curIdx, keep };
  });
}

async function codexStandalone(config, ctx, defaults) {
  const cfg = config.codexStandalone;
  if (!cfg || !cfg.root) return null;
  const root = U.expandPath(cfg.root);
  const relDir = path.join(root, 'releases');
  let entries;
  try {
    entries = await fsp.readdir(relDir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    ctx.addError('codexStandalone', e);
    return { root, current: null, versions: [] };
  }
  const names = entries.filter(e => e.isDirectory() && !e.isSymbolicLink()).map(e => e.name);

  let current = null, currentName = null;
  const link = path.join(root, 'current');
  try {
    const target = path.resolve(root, await fsp.readlink(link));
    current = (await U.realpathSafe(target)) || target;
  } catch {
    current = await U.realpathSafe(link);
  }
  if (current && U.norm(path.dirname(current)) === U.norm(relDir)) {
    currentName = path.basename(current);
  }
  if (!currentName) ctx.addLimit('Codex 独立版 current 链接缺失或不指向 releases 下的版本，按最新版本保留');

  // 输出新版在前，便于界面直接展示。
  const plan = planKeep(names, currentName, cfg.keep).reverse();
  const versions = [];
  for (const v of plan) {
    const p = path.join(relDir, v.name);
    const m = await measure(p, { concurrency: defaults.concurrency, timeBudgetMs: (defaults.timeBudgetSec || 120) * 1000, signal: ctx.signal });
    if (!m.complete) ctx.addLimit(`Codex 独立版 ${v.name} 测量未完成，数字是下界`);
    versions.push({ name: v.name, path: p, allocatedBytes: m.allocatedBytes, isCurrent: v.isCurrent, keep: v.keep,
      complete: m.complete, denied: m.denied, truncatedReason: m.truncatedReason });
  }
  const old = versions.filter(v => !v.keep);
  ctx.addEvidence('Codex 独立版版本目录', { code: 0, ms: null }, {
    command: `readdir "${relDir}" + readlink "${link}" + fsmeasure`,
    note: `${versions.length} 个版本，current=${currentName || '无'}，可审候选 ${old.length} 个共 ${gib(old.reduce((a, v) => a + v.allocatedBytes, 0))} GiB`,
  });
  return { root, current, versions };
}

async function collectOccupancy(objects, ctx, { walkFn = walk, guardApi = guard, now = Date.now } = {}) {
  const occupancyStarted = now();
  const remaining = () => Math.max(0, OCCUPANCY_BUDGET_MS - (now() - occupancyStarted));
  for (const obj of objects) {
    if (remaining() < 1000) {
      obj.occupancy = { ok: false, lockers: [], processes: [], error: 'occupancy-budget' };
      continue;
    }
    const walkMs = Math.min(15000, remaining());
    let w;
    try { w = await walkFn(obj.path, { budgetMs: walkMs, sampleLimit: 500, signal: ctx.signal }); }
    catch (e) {
      obj.occupancy = { ok: false, lockers: [], processes: [], error: e.message || 'walk-failed' };
      continue;
    }
    if (remaining() < 1000) {
      obj.occupancy = { ok: false, lockers: [], processes: [], error: 'occupancy-budget',
        walk: { complete: w.complete, denied: w.denied, files: w.files, dirs: w.dirs } };
      continue;
    }
    let occ;
    try { occ = await guardApi.findLockers(w.samples || [], { pwshJson: U.pwshJson, timeoutMs: remaining() }); }
    catch (e) { occ = { ok: false, lockers: [], error: e.message || 'lock-query-failed' }; }
    let refs = { ok: true, processes: [], error: null };
    if (obj.kind === 'next-build') {
      if (remaining() < 1000) refs = { ok: false, processes: [], error: 'occupancy-budget' };
      else {
        try { refs = await guardApi.processesReferencing([obj.repo, obj.path], { timeoutMs: remaining() }); }
        catch (e) { refs = { ok: false, processes: [], error: e.message || 'process-reference-query-failed' }; }
      }
    }
    const lockers = Array.isArray(occ.lockers) ? occ.lockers.map(x => ({ pid: x.pid, name: x.name || null })) : [];
    const processes = Array.isArray(refs.processes) ? refs.processes.map(x => ({ pid: x.pid, name: x.name || null })) : [];
    const processMap = new Map([...lockers, ...processes].filter(p => Number.isInteger(p.pid)).map(p => [p.pid, p]));
    const sampled = !!occ.sampled || (w.files > (w.samples || []).length);
    const sampleComplete = w.exists === true && w.complete === true && !w.denied && !sampled;
    const ok = !!occ.ok && !!refs.ok && sampleComplete;
    const error = !occ.ok ? occ.error || 'lock-query-failed'
      : !refs.ok ? refs.error || 'process-reference-query-failed'
        : !sampleComplete ? (w.truncatedReason || (w.denied ? 'walk-denied' : 'sampled'))
          : null;
    obj.occupancy = {
      ok, lockers, processes: [...processMap.values()], checked: occ.checked || 0, total: occ.total || w.files || 0,
      sampled, error,
      walk: { complete: !!w.complete, denied: w.denied || 0, files: w.files || 0, dirs: w.dirs || 0 },
    };
  }
  return remaining();
}

// ---------- 采集器 ----------

async function run(ctx) {
  const config = ctx.config || {};
  const defaults = config.spaceDefaults || {};
  const targetsCfg = config.spaceTargets || [];
  if (!ctx.systemMeasuredThisTick) ctx.addLimit('未实采 system，已按完整测量跑 space');

  // 逐项串行：fs 异步操作共用 libuv 线程池（默认 4 线程），机械盘上的慢操作会占满线程池，
  // 并行测不同盘反而拖慢 NVMe 上的目标（实测 npm 缓存从 5 秒变成分钟级）。
  const units = targetsCfg.map((t, i) => ({ kind: 'target', i, title: t.name }));
  if (config.buildScan) units.push({ kind: 'build', title: '构建目录' });
  if (config.codexStandalone) units.push({ kind: 'codex', title: 'Codex 独立版' });

  const targets = new Array(targetsCfg.length);
  let build = { buildDirs: [], buildSummary: [], buildDiscovery: null };
  let standalone = null;
  const reuseOptions = {
    incremental: ctx.incremental,
    previousScan: ctx.previousScan, config, currentVolumes: ctx.currentVolumes,
    systemMeasuredThisTick: ctx.systemMeasuredThisTick, now: Date.now(),
  };
  for (const [n, u] of units.entries()) {
    if (ctx.aborted()) { ctx.addLimit(`空间测量被取消，${u.title} 及之后的项目未测量`); break; }
    const pct = Math.round((n / units.length) * 100);
    ctx.progress(pct, `测量：${u.title}`);
    try {
      if (u.kind === 'target') {
        const target = targetsCfg[u.i];
        const reusable = ctx.incremental ? I.shouldReuseSpaceTarget(target, reuseOptions) : { ok: false };
        if (reusable.ok) {
          targets[u.i] = { ...reusable.previous, freshness: 'volume-stable-reuse' };
          const note = reusable.lowerBound ? '；这是下界，未重测；完整重测用 --full' : '';
          ctx.addLimit(`${target.name} 沿用巡检 ${ctx.previousScan.id}：${reusable.letter} 可用空间变化 ${reusable.deltaGiB.toFixed(3)} GiB < ${reusable.limit} GiB；测量于 ${reusable.previous.measuredAt}${note}`);
        } else targets[u.i] = await measureTarget(target, ctx, defaults, pct);
      }
      else if (u.kind === 'build') build = await buildScan(config, ctx, defaults, pct);
      else standalone = await codexStandalone(config, ctx, defaults);
    } catch (e) {
      ctx.addError(`space:${u.title}`, e);
    }
  }

  const okTargets = targets.filter(Boolean);
  let tierABytes = 0;
  for (const t of okTargets) {
    if (t.parts.length) tierABytes += t.parts.filter(p => p.tier === 'A').reduce((a, p) => a + p.allocatedBytes, 0);
    else if (t.tier === 'A') tierABytes += t.allocatedBytes;
  }
  const tierBBytes = build.buildDirs.reduce((a, b) => a + b.allocatedBytes, 0)
    + (standalone ? standalone.versions.filter(v => !v.keep).reduce((a, v) => a + v.allocatedBytes, 0) : 0);

  ctx.addLimit('空间口径为文件实际分配（lstat blocks×512，按 dev:ino 去重），不含目录元数据等文件系统开销；不跟随目录链接/重解析点');
  ctx.addLimit('uv、pnpm、Temp、运行时缓存不计入 A/B 级账面候选，避免把硬链接引用、未确认安全性或不完整扫描当成收益');
  ctx.progress(100, `完成：A 级 ${gib(tierABytes)} GiB，B 级 ${gib(tierBBytes)} GiB`);

  const eligible = [...okTargets, ...(build.buildDiscovery && build.buildDiscovery.roots || [])];
  const expectedEligible = targetsCfg.length + ((config.buildScan && config.buildScan.roots) || []).length;
  const reused = eligible.filter(x => x.freshness === 'volume-stable-reuse').length;
  const measured = eligible.filter(x => x.freshness === 'measured').length;
  if (expectedEligible > 0 && eligible.length === expectedEligible && reused === expectedEligible) ctx.freshness = 'volume-stable-reuse';
  else if (reused && (measured || eligible.length < expectedEligible)) ctx.freshness = 'mixed';
  else ctx.freshness = 'measured';
  if (ctx.freshness === 'mixed') {
    const ids = [
      ...okTargets.filter(x => x.freshness === 'volume-stable-reuse').map(x => x.id),
      ...(build.buildDiscovery && build.buildDiscovery.roots || []).filter(x => x.freshness === 'volume-stable-reuse').map(x => `buildScan:${x.configRoot}`),
    ];
    ctx.addLimit(`空间部分沿用，未重测：${ids.join('、')}`);
  }

  const configHash = U.hash(U.stableStringify(I.spaceConfigSubset(config)));

  // 只查本 tick 实测的 A/B target 与 buildDirs；复用对象上的占用快照可能已经过期。
  const measuredObjects = [
    ...okTargets.filter(t => ['A', 'B'].includes(t.tier) && t.freshness === 'measured')
      .map(t => ({ ...t, kind: 'target' })),
    ...build.buildDirs.filter(d => d.freshness === 'measured'),
  ];
  const occupancyLeft = await collectOccupancy(measuredObjects, ctx);
  const occupancyByPath = new Map(measuredObjects.map(x => [U.norm(x.path), x.occupancy]));
  for (const t of okTargets) if (occupancyByPath.has(U.norm(t.path))) t.occupancy = occupancyByPath.get(U.norm(t.path));
  for (const d of build.buildDirs) if (occupancyByPath.has(U.norm(d.path))) d.occupancy = occupancyByPath.get(U.norm(d.path));
  for (const obj of measuredObjects) {
    if (obj.occupancy && !obj.occupancy.ok) ctx.addLimit(`占用检查不完整：${obj.path}（${obj.occupancy.error || 'unknown'}）`);
  }
  if (occupancyLeft === 0 && measuredObjects.length) ctx.addLimit('占用检查达到本 tick 30 秒预算；剩余对象未检查');

  return {
    method: { allocated: 'lstat.blocks*512', dedup: 'dev:ino', followReparse: false },
    targets: okTargets,
    buildDirs: build.buildDirs,
    buildSummary: build.buildSummary,
    buildDiscovery: build.buildDiscovery,
    configHash,
    codexStandalone: standalone,
    summary: { tierABytes, tierBBytes },
  };
}

module.exports = {
  id: 'space', run,
  measureTarget, discoverBuildDirs, buildScan, gitCheck, codexStandalone, collectOccupancy, OCCUPANCY_BUDGET_MS,
  parseVersionName, compareVersionNames, planKeep,
};
