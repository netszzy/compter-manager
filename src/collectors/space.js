'use strict';
// 只读采集：缓存/临时/运行时/会话目录的实际占用、构建目录发现与 Git 检查、Codex 独立版历史版本。
// 只读目录项和文件元数据（fsmeasure），不读缓存、会话、凭据或数据库正文。

const fsp = require('fs').promises;
const path = require('path');
const U = require('../util');
const { ps } = require('../core/ps');
const { measure, emptyMeasure, PRIORITY_EXT } = require('../probes/fswalk');
const I = require('../incremental');
// 占用与进程查询是只读探针（L1），采集层与动作层共用；不再依赖变更层。
const occupancy = require('../probes/occupancy');
const { PROCS } = require('./processes/constants.js');

const BUILD_DISCOVERY_CONCURRENCY = 16;
const BUILD_MEASURE_PARALLEL = 3;
const CHILDREN_TOP = 12;
const OCCUPANCY_BUDGET_MS = 30_000;
const OCCUPANCY_SAMPLE_LIMIT = 500;
// 分项/根「本身是链接」时的未完成原因：与 'time-budget'、'aborted' 区分，避免被读成时限或取消。
const LINK_REASON = 'root-is-reparse';

const isNum = v => typeof v === 'number' && Number.isFinite(v);
const gib = b => U.toGiB(b, 2);
// 「至少 X GiB」「合计 X GiB」这类下界陈述里的数字必须向下截断，向上取整会让「至少」不成立。
const gibFloor = b => (isNum(b) ? Math.floor((Number(b) / U.GiB) * 100) / 100 : null);

// fsmeasure 子项结果去掉自身标识字段，只留 Measure。
function asMeasure(m) {
  const { name, isDir, children, exists, ...rest } = m;
  return rest;
}

/** 与 src/analysis/ 的 measureState 同口径的三态判定：未知绝不是 0。 */
function stateOf(m) {
  if (!m || typeof m !== 'object') return { known: false, bytes: 0, lowerBound: false, missing: false };
  if (m.exists === false) return { known: true, bytes: 0, lowerBound: false, missing: true };
  const bytes = isNum(m.allocatedBytes) ? m.allocatedBytes : null;
  const denied = isNum(m.denied) && m.denied > 0;
  const incomplete = m.complete === false;
  if (bytes == null || ((incomplete || denied) && bytes === 0)) {
    return { known: false, bytes: 0, lowerBound: false, missing: false };
  }
  return { known: true, bytes, lowerBound: incomplete || denied, missing: false };
}

/**
 * 一组测量对象的账面合计（与 analysis.finishTier 同口径）：
 * 未知项不加数字但让整个合计变成下界；全部未知时给 null，不给 0。
 */
function sumStates(list) {
  const items = list.length;
  let bytes = 0, knownItems = 0, unknownItems = 0, lowerBound = false;
  for (const m of list) {
    const st = stateOf(m);
    if (!st.known) { unknownItems++; continue; }
    bytes += st.bytes; knownItems++;
    if (st.lowerBound) lowerBound = true;
  }
  if (!items) return { bytes: null, lowerBound: false, unknown: 0, items: 0 };
  if (unknownItems && !knownItems) return { bytes: null, lowerBound: false, unknown: unknownItems, items };
  return { bytes, lowerBound: lowerBound || unknownItems > 0, unknown: unknownItems, items };
}

// 面向进度播报的说法：有未知项或有下界时绝不说成精确值。
function tierPhrase(t) {
  if (!t.items) return '本轮没有计入项';
  if (t.bytes == null) return `大小未知（${t.unknown} 项未测完，不能记成 0）`;
  return `${t.lowerBound ? '至少 ' : ''}${gibFloor(t.bytes)} GiB${t.unknown ? `（含 ${t.unknown} 项未测完）` : ''}`;
}

// 增量复用判定的入参（buildScan 与 run 共用，字段必须一致才不会出现两套口径）。
function reuseOptionsOf(ctx, config) {
  return {
    incremental: ctx.incremental,
    previousScan: ctx.previousScan, config, currentVolumes: ctx.currentVolumes,
    systemMeasuredThisTick: ctx.systemMeasuredThisTick, now: Date.now(),
  };
}

// 沿用上一轮的对象要带上来源巡检，下游（autofix/report/analysis/scan/history）统一按 reusedFrom 拒绝把复用当核验。
function reusedIdOf(ctx) {
  return (ctx.previousScan && ctx.previousScan.id) || null;
}

// 扫描根 lstat 失败的三种说法：不存在 / 无权限未提权 / 暂时无法访问。理由要能对得上账。
function rootGoneText(p, code) {
  if (code === 'ENOENT' || code === 'ENOTDIR') return `构建目录扫描根不存在：${p}`;
  if (code === 'EPERM' || code === 'EACCES') return `构建目录扫描根无权限读取（${code}，本次未提权），无法确认它是否存在：${p}`;
  return `构建目录扫描根暂时无法访问（${code || '错误码未知'}，可能是卷离线或瞬时 IO 故障），不能据此判定目录不存在：${p}`;
}

// ---------- 目标目录 ----------

// 非法时间预算会变成 NaN，`Date.now() >= NaN` 恒假，等于关掉时间上限；统一回退到默认值。
const positiveSec = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

async function measureTarget(t, ctx, defaults, pct = null) {
  const p = U.expandPath(t.path);
  const parts = t.parts || [];
  const budgetSec = positiveSec(t.timeBudgetSec, positiveSec(defaults.timeBudgetSec, 120));
  const base = {
    id: t.id, name: t.name, path: p, exists: false,
    category: t.category, tier: t.tier, protected: !!t.protected,
    manager: t.manager || null, doc: t.doc || null,
  };

  let isLink = false, linkTarget = null, st = null;
  try {
    st = await fsp.lstat(p);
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
  // 根本身是链接时按口径不跟随：一级子项从没被任何遍历覆盖过，只能记未知，不能记「该子项不存在」。
  const unknownReason = isLink ? LINK_REASON : m.truncatedReason;

  const partsOut = [];
  for (const pt of parts) {
    const pp = path.join(p, pt.rel);
    let pm;
    if (nestedParts.includes(pt)) {
      const r = await measure(pp, { timeBudgetMs: budgetSec * 1000, concurrency: defaults.concurrency, signal: ctx.signal,
        hardlinkCheck: !!t.hardlinkCheck, oldDays: t.oldDays || null });
      pm = { ...asMeasure(r), exists: r.exists };
    } else {
      const c = kids.find(k => k.name.toLowerCase() === pt.rel.toLowerCase());
      if (c) pm = { ...asMeasure(c), exists: true };
      // 父目录完整读完仍没有该子项才是真不存在；父目录不可读、或父根是链接没被跟随时都是未知。
      else if (m.exists && m.complete && !isLink) pm = emptyMeasure({ exists: false });
      else pm = emptyMeasure({ exists: m.exists, complete: false, truncatedReason: unknownReason });
    }
    partsOut.push({ id: pt.id, name: pt.name, path: pp, tier: pt.tier || t.tier, ...pm });
  }

  const out = {
    ...base,
    ...asMeasure(m),
    // 增量复用的廉价变更基准：目录自身 mtime/birthtime（见 incremental.pathStampOk）。
    ...(Number.isFinite(st && st.mtimeMs) ? { pathMtimeMs: st.mtimeMs, pathBirthtimeMs: st.birthtimeMs } : {}),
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
  else if (isLink) {
    ctx.addLimit(`${t.name} 本身是目录链接（指向 ${linkTarget || '无法解析的位置'}），按口径不跟随，未计入`);
    if (parts.length) ctx.addLimit(`${t.name} 的 ${parts.length} 个分项随根一起未测（根是链接，没有遍历过其内部），只能记大小未知，不能记「该子项不存在」`);
  } else if (!m.complete && !m.truncatedReason) ctx.addLimit(`${t.name} 当前权限无法读取，未提权，不能记成 0`);
  else {
    if (m.truncatedReason === 'time-budget') {
      // 下界数字向下截断；一个文件都没读到时不能说「至少 0 GiB」，那是没有信息的说法。
      ctx.addLimit(m.allocatedBytes
        ? `${t.name} 达到有界扫描时限（${budgetSec} 秒），未遍历完成，至少 ${gibFloor(m.allocatedBytes)} GiB，这是下界`
        : `${t.name} 达到有界扫描时限（${budgetSec} 秒），本 tick 一条文件都没读到，账面按未知处理，不能记成 0`);
      if (t.hardlinkCheck) ctx.addLimit(`${t.name} 未遍历完成，目录外硬链接字节数不可靠`);
    } else if (m.truncatedReason === 'aborted') {
      ctx.addLimit(`${t.name} 测量被取消，数字是下界`);
    }
    if (m.denied) ctx.addLimit(`${t.name} 有 ${m.denied} 处访问失败，相关数字不包含这些项`);
  }
  const noteLower = !out.complete || !!m.denied;
  ctx.addEvidence(`空间测量：${t.name}`, { code: out.complete ? 0 : 1, ms: m.ms }, {
    command: `fsmeasure "${p}"（lstat 元数据，不读正文）`,
    note: !m.exists ? '路径不存在'
      // 未完成或有拒绝时 0 字节不代表空，写「未知」；有数字时按下界口径写「至少」并向下截断
      : noteLower && !m.allocatedBytes
        ? `大小未知（${m.denied ? `拒绝 ${m.denied} 处` : isLink ? '根是目录链接，按口径不跟随' : '未完成'}），不能记成 0`
        : `${noteLower ? '至少 ' : ''}${noteLower ? gibFloor(m.allocatedBytes) : gib(m.allocatedBytes)} GiB 实际占用，逻辑 ${gib(m.logicalBytes)} GiB，${m.files} 个文件，拒绝 ${m.denied}，跳过重解析点 ${m.reparseSkipped}${out.complete ? '' : '，未完成'}`,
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
    let ok = false, isReparse = false, probeError = null, st = null;
    try {
      st = await fsp.lstat(p);
      isReparse = st.isSymbolicLink();
      ok = st.isDirectory() && !isReparse;
    } catch (e) {
      // 完成性标志本来就是 fail-closed；但给复核员的理由必须是真的：分「不存在 / 无权限未提权 / 暂时无法访问」。
      probeError = e && e.code ? String(e.code) : 'UNKNOWN';
    }
    roots.push({ path: p, exists: ok, isReparse, probeError,
      ...(Number.isFinite(st && st.mtimeMs) ? { pathMtimeMs: st.mtimeMs, pathBirthtimeMs: st.birthtimeMs } : {}) });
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
  // 输出被截断时计数只是下界，不能按完整清单判断「无已跟踪文件」。
  const trackedFiles = ls.code === 0 && !ls.truncated ? ls.stdout.split('\0').filter(Boolean).length : null;
  const ci = await U.git(parent, ['check-ignore', '-q', name], opts);
  const ignored = ci.code === 0 ? true : ci.code === 1 ? false : null;
  return { repo, trackedFiles, ignored };
}

async function buildScan(config, ctx, defaults, pct = null) {
  const cfg = config.buildScan || {};
  const t0 = Date.now();
  const budgetSec = positiveSec(cfg.timeBudgetSec, 240);
  const deadline = t0 + budgetSec * 1000;
  const minBytes = (config.thresholds && config.thresholds.buildDirMinBytes) || 0;
  const kinds = cfg.kinds || [];
  const roots = [];
  const buildDirs = [];
  let unmeasured = 0, undecided = 0;
  let dirsVisited = 0, denied = 0, candidateCount = 0, truncated = false;
  const uniqueDirs = new Set();
  const discoveryCfg = { ...cfg, roots: [] };
  const reuseOptions = reuseOptionsOf(ctx, config);
  const reusedFrom = reusedIdOf(ctx);

  for (const configRoot of cfg.roots || []) {
    if (ctx.aborted()) break;
    const reusable = ctx.incremental ? I.shouldReuseBuildRoot(configRoot, reuseOptions) : { ok: false };
    if (reusable.ok) {
      const root = { ...reusable.previous, freshness: 'volume-stable-reuse', reusedFrom };
      roots.push(root);
      candidateCount += root.candidateCount || 0;
      truncated ||= root.truncated === true;
      const delta = reusable.deltaGiB.toFixed(3);
      const expanded = U.expandPath(configRoot);
      // 沿用上一轮的构建目录清单要逐个复核存在性：卷静默只说明没写多少，不代表清单里的东西都还在。
      let reusedDirs = 0, vanished = 0;
      for (const item of (ctx.previousScan.sections.space.data.buildDirs || [])) {
        if (!U.isInside(expanded, item.path)) continue;
        const key = U.norm(item.path);
        if (uniqueDirs.has(key)) continue;
        uniqueDirs.add(key);
        reusedDirs++;
        const stillThere = await U.exists(item.path);
        if (!stillThere) {
          vanished++;
          buildDirs.push({ ...item, freshness: 'volume-stable-reuse', reusedFrom, exists: false, complete: true, denied: 0 });
        } else buildDirs.push({ ...item, freshness: 'volume-stable-reuse', reusedFrom });
      }
      const goneNote = vanished ? `；本轮现场复核其中 ${vanished} 个已经不存在（按不存在计，不是沿用旧数字）` : reusedDirs ? '；本轮已逐个复核清单仍然存在' : '';
      ctx.addLimit(`${configRoot} 发现沿用巡检 ${reusedFrom || '未知'}；该根可用空间变化 ${delta} GiB < ${reusable.limit} GiB；该根上新出现的 target/.next 在卷静默期间可能未纳入，已消失的目录也会原样带入并逐条复核${goneNote}`);
      continue;
    }

    const disc = await discoverBuildDirs({ ...discoveryCfg, roots: [configRoot] }, config.discoverySkipDirs, { deadline, signal: ctx.signal });
    const foundRoot = disc.roots[0] || { path: U.expandPath(configRoot), exists: false, probeError: 'NO-ROOT-RECORD' };
    if (foundRoot.isReparse) ctx.addLimit(`构建目录扫描根是链接/重解析点，按口径不跟随：${foundRoot.path}`);
    else if (!foundRoot.exists) ctx.addLimit(rootGoneText(foundRoot.path, foundRoot.probeError));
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
      // 有拒绝访问时低于阈值不能直接丢弃：未知项可能让它超过阈值。
      if (m.allocatedBytes < minBytes) { if (!m.complete || m.denied > 0) undecided++; continue; }
      const g = await gitCheck(c.path, ctx.signal);
      rootBuildDirs.push({ path: c.path, kind: c.kind, ...g, ...asMeasure(m), exists: m.exists, measuredAt: U.nowIso(), freshness: 'measured', reusedFrom: null });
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
        if (!m.complete || m.denied > 0) complete = false;
      }
      return { kind: k.kind, count: list.length, logicalBytes, allocatedBytes, complete };
    });
    roots.push({
      configRoot, path: foundRoot.path, letter: I.volumeLetterOf(configRoot), exists: foundRoot.exists,
      ...(Number.isFinite(foundRoot.pathMtimeMs) ? { pathMtimeMs: foundRoot.pathMtimeMs, pathBirthtimeMs: foundRoot.pathBirthtimeMs } : {}),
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
  const budgetSec = positiveSec(defaults.timeBudgetSec, 120);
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

  // 运行中的版本即使不在 current/上一版窗口内也必须保留；processes 区块已在本阶段之前采集。
  // 完整进程表只放在本轮内存的 Symbol 键上（不进 scan.json），契约里的 data.procs 不存在。
  const procsData = ctx.sections && ctx.sections.processes && ctx.sections.processes.data;
  const procs = procsData && Array.isArray(procsData[PROCS]) ? procsData[PROCS] : [];
  const running = new Set(names.filter(n => procs.some(p => p && p.exePath && U.isInside(path.join(relDir, n), p.exePath))));
  // 输出新版在前，便于界面直接展示。
  const plan = planKeep(names, currentName, cfg.keep).reverse();
  const versions = [];
  let versionsMs = 0;
  // 所有版本共享一份预算，避免版本很多时逐个拿满 120 秒把巡检时间无限拉长。
  const deadline = Date.now() + budgetSec * 1000;
  for (const v of plan) {
    const p = path.join(relDir, v.name);
    const left = Math.max(250, deadline - Date.now());
    const m = await measure(p, { concurrency: defaults.concurrency, timeBudgetMs: left, signal: ctx.signal });
    versionsMs += isNum(m.ms) ? m.ms : 0;
    if (!m.complete) ctx.addLimit(`Codex 独立版 ${v.name} 测量未完成，数字是下界`);
    // exists 必须留下：analysis 靠它区分「已知 0（目录不存在）」与「未知」。
    versions.push({ name: v.name, path: p, allocatedBytes: m.allocatedBytes, exists: m.exists,
      isCurrent: v.isCurrent, keep: v.keep || running.has(v.name), running: running.has(v.name),
      complete: m.complete && m.denied === 0, denied: m.denied, truncatedReason: m.truncatedReason });
  }
  const old = versions.filter(v => !v.keep);
  const oldSum = sumStates(old);
  // 每个版本目录各自 measure、各自去重，跨目录没有共享 dev:ino 集合：共享硬链接会让合计虚高，只能显式标注假定。
  ctx.addEvidence('Codex 独立版版本目录', { code: versions.every(v => v.complete) ? 0 : 1, ms: versionsMs }, {
    command: `readdir "${relDir}" + readlink "${link}" + fsmeasure`,
    note: `${versions.length} 个版本，current=${currentName || '无'}，可审候选 ${old.length} 个共 ${old.length ? tierPhrase(oldSum) : '0 GiB'}；各版本目录独立测量，假定版本间无硬链接（有共享时合计虚高）`,
  });
  // 独立版本目录不参与增量复用：本 tick 一定重测，所以直接标 measured（供区块新鲜度对账）。
  return { root, current, versions, measuredAt: U.nowIso(), freshness: 'measured', reusedFrom: null };
}

/**
 * 占用检查取样：只收集若干条文件路径给 Restart Manager 查询，拿到 sampleLimit+1 个文件就停。
 * 整棵树的数量/完整性以本 tick 的 measure 结果为准，这里不再重算一遍字节（fsmeasure 刚遍历过同一棵树）。
 */
async function sampleFiles(root, { budgetMs = 15000, sampleLimit = OCCUPANCY_SAMPLE_LIMIT, signal } = {}) {
  const t0 = Date.now();
  const r = { exists: false, complete: true, truncatedReason: null, denied: 0, files: 0, dirs: 0, samples: [], ms: 0 };
  const deadline = t0 + Math.max(0, budgetMs);
  const stoppedReason = () => (signal && signal.aborted ? 'aborted' : (Date.now() > deadline ? 'time-budget' : null));
  const finish = () => { r.ms = Date.now() - t0; return r; };
  let st;
  try { st = await fsp.lstat(root); } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') r.denied++;
    return finish();
  }
  r.exists = true;
  if (st.isSymbolicLink()) return finish();          // 按口径不跟随重解析点
  if (!st.isDirectory()) { r.files = 1; r.samples = [root]; return finish(); }
  const prio = [], other = [];
  let queue = [root];
  while (queue.length) {
    const why = stoppedReason();
    if (why) { r.complete = false; r.truncatedReason = why; break; }
    if (prio.length + other.length > sampleLimit) break;   // 已经能确定「取到的不是全部」，继续走完整棵树只是白烧预算
    const dir = queue.shift();
    let ents;
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { r.denied++; continue; }
    r.dirs++;
    for (const ent of ents) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) queue.push(full);
      else if (ent.isFile()) {
        r.files++;
        const bucket = PRIORITY_EXT.has(path.extname(ent.name).toLowerCase()) ? prio : other;
        if (bucket.length <= sampleLimit) bucket.push(full);
      }
    }
  }
  r.samples = prio.concat(other).slice(0, sampleLimit);
  return finish();
}

// 同时受「本次巡检取消」和「本步墙钟上限」打断的信号；ctx.signal 可能不存在。
function stepSignal(ctx, timeoutMs) {
  const sources = [];
  if (ctx && ctx.signal) sources.push(ctx.signal);
  const ms = Math.max(0, Math.floor(timeoutMs));
  if (typeof AbortSignal.any === 'function' && typeof AbortSignal.timeout === 'function' && ms > 0) {
    try { return AbortSignal.any([...sources, AbortSignal.timeout(ms)]); } catch { /* 环境不支持时退回单来源 */ }
  }
  return sources[0];
}

// 预算耗尽时的占位结果（两处赋值语义相同，只差是否已经拿到 walk 计数）。
const budgetOccupancy = (extra = {}) => ({ ok: false, lockers: [], processes: [], error: 'occupancy-budget', ...extra });

async function collectOccupancy(objects, ctx, { walkFn = sampleFiles, guardApi = occupancy, now = Date.now } = {}) {
  const occupancyStarted = now();
  const remaining = () => Math.max(0, OCCUPANCY_BUDGET_MS - (now() - occupancyStarted));
  for (const obj of objects) {
    // 路径本次未发现的对象不做占用检查：给不存在的目标报「占用状态未知」是假发现，还白烧预算。
    if (obj.exists === false) continue;
    if (remaining() < 1000) {
      obj.occupancy = budgetOccupancy();
      continue;
    }
    const walkMs = Math.min(15000, remaining());
    let w;
    try { w = await walkFn(obj.path, { budgetMs: walkMs, sampleLimit: OCCUPANCY_SAMPLE_LIMIT, signal: stepSignal(ctx, walkMs) }); }
    catch (e) {
      obj.occupancy = { ok: false, lockers: [], processes: [], error: e.message || 'walk-failed' };
      continue;
    }
    // 完整性与计数沿用本 tick measure 的结果（同一棵树已经遍历过），取样只负责给出几条路径。
    const view = {
      exists: obj.exists == null ? w.exists !== false : obj.exists !== false,
      complete: obj.complete === false ? false : w.complete !== false,
      denied: isNum(obj.denied) ? obj.denied : (w.denied || 0),
      files: isNum(obj.files) ? obj.files : (w.files || 0),
      dirs: isNum(obj.dirs) ? obj.dirs : (w.dirs || 0),
      truncatedReason: w.truncatedReason || obj.truncatedReason || null,
      samples: Array.isArray(w.samples) ? w.samples : [],
    };
    if (remaining() < 1000) {
      obj.occupancy = budgetOccupancy({ walk: { complete: view.complete, denied: view.denied, files: view.files, dirs: view.dirs } });
      continue;
    }
    let occ;
    try { occ = await guardApi.findLockers(view.samples, { pwshJson: U.pwshJson, timeoutMs: remaining() }); }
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
    const sampled = !!occ.sampled || (view.files > view.samples.length);
    const sampleComplete = view.exists === true && view.complete === true && !view.denied && !sampled;
    const ok = !!occ.ok && !!refs.ok && sampleComplete;
    const error = !occ.ok ? occ.error || 'lock-query-failed'
      : !refs.ok ? refs.error || 'process-reference-query-failed'
        : !sampleComplete ? (view.truncatedReason || (view.denied ? 'walk-denied' : 'sampled'))
          : null;
    obj.occupancy = {
      ok, lockers, processes: [...processMap.values()], checked: occ.checked || 0, total: occ.total || view.files || 0,
      sampled, error,
      walk: { complete: !!view.complete, denied: view.denied || 0, files: view.files || 0, dirs: view.dirs || 0, sampledCount: view.samples.length },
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
  const reuseOptions = reuseOptionsOf(ctx, config);
  const reusedFrom = reusedIdOf(ctx);
  for (const [n, u] of units.entries()) {
    if (ctx.aborted()) { ctx.addLimit(`空间测量被取消，${u.title} 及之后的项目未测量`); break; }
    const pct = Math.round((n / units.length) * 100);
    ctx.progress(pct, `测量：${u.title}`);
    try {
      if (u.kind === 'target') {
        const target = targetsCfg[u.i];
        const reusable = ctx.incremental ? I.shouldReuseSpaceTarget(target, reuseOptions) : { ok: false };
        if (reusable.ok) {
          // 沿用对象必须带 reusedFrom：下游（autofix/report/analysis/scan/history）都按 reusedFrom 拒绝把复用当核验。
          targets[u.i] = { ...reusable.previous, freshness: 'volume-stable-reuse', reusedFrom };
          const note = reusable.lowerBound ? '；这是下界，未重测；完整重测用 --full' : '';
          ctx.addLimit(`${target.name} 沿用巡检 ${reusedFrom || '未知'}：${reusable.letter} 可用空间变化 ${reusable.deltaGiB.toFixed(3)} GiB < ${reusable.limit} GiB；测量于 ${reusable.previous.measuredAt}${note}`);
        } else targets[u.i] = await measureTarget(target, ctx, defaults, pct);
      }
      else if (u.kind === 'build') build = await buildScan(config, ctx, defaults, pct);
      else standalone = await codexStandalone(config, ctx, defaults);
    } catch (e) {
      ctx.addError(`space:${u.title}`, e);
    }
  }

  const okTargets = targets.filter(Boolean);
  // A/B 账面合计走三态口径（与 analysis.measureState/finishTier 一致）：未知项不加数字，只让合计变成下界；
  // 全部未知时为 null，绝不播报「A 级 0 GiB」。
  const aItems = [];
  for (const t of okTargets) {
    const parts = Array.isArray(t.parts) ? t.parts : [];
    if (parts.length) aItems.push(...parts.filter(p => p.tier === 'A'));
    else if (t.tier === 'A') aItems.push(t);
  }
  const bItems = [...build.buildDirs, ...(standalone && Array.isArray(standalone.versions) ? standalone.versions.filter(v => !v.keep) : [])];
  const aSum = sumStates(aItems);
  const bSum = sumStates(bItems);

  ctx.addLimit('空间口径为文件实际分配（lstat blocks×512，按 dev:ino 去重），不含目录元数据等文件系统开销；不跟随目录链接/重解析点');
  ctx.addLimit('uv、pnpm、Temp、运行时缓存不计入 A/B 级账面候选，避免把硬链接引用、未确认安全性或不完整扫描当成收益');
  ctx.progress(100, `完成：A 级 ${tierPhrase(aSum)}，B 级 ${tierPhrase(bSum)}`);

  const discoveredRoots = (build.buildDiscovery && build.buildDiscovery.roots) || [];
  const eligible = [...okTargets, ...discoveredRoots, ...(standalone ? [standalone] : [])];
  const expectedEligible = targetsCfg.length + ((config.buildScan && config.buildScan.roots) || []).length + (config.codexStandalone ? 1 : 0);
  const reused = eligible.filter(x => x.freshness === 'volume-stable-reuse').length;
  const measuredCount = eligible.filter(x => x.freshness === 'measured').length;
  if (expectedEligible > 0 && eligible.length === expectedEligible && reused === expectedEligible) ctx.freshness = 'volume-stable-reuse';
  else if (expectedEligible > 0 && measuredCount === 0) {
    // 一个单元都没测成（首个单元就取消、或全部抛错）时不能报「已实测」，否则界面会出现「已实测、0 GiB」。
    ctx.freshness = 'unknown';
    ctx.addLimit(`本区块没有任何目录完成实测（计划 ${expectedEligible} 项，实测 0 项，沿用 ${reused} 项），账面数字全部按未知处理，不能当成「已扫过、结果为 0」`);
    ctx.progress(100, '未完成：本区块没有实测到任何目录，账面为未知');
  }
  // 有单元抛错/取消导致数量不足，即使该轮没有沿用，也不能把整段说成「全部实测」。
  else if (reused || eligible.length < expectedEligible) ctx.freshness = 'mixed';
  else ctx.freshness = 'measured';
  if (ctx.freshness === 'mixed') {
    const ids = [
      ...okTargets.filter(x => x.freshness === 'volume-stable-reuse').map(x => x.id),
      ...discoveredRoots.filter(x => x.freshness === 'volume-stable-reuse').map(x => `buildScan:${x.configRoot}`),
    ];
    const missing = expectedEligible - eligible.length;
    if (ids.length) ctx.addLimit(`空间部分沿用，未重测：${ids.join('、')}`);
    if (missing > 0) ctx.addLimit(`空间有 ${missing} 个计划单元没有完成测量（抛错或取消），整段新鲜度按「部分实测」处理`);
  }

  const configHash = U.hash(U.stableStringify(I.spaceConfigSubset(config)));

  // 只查本 tick 实测的 A/B target 与 buildDirs；复用对象上的占用快照可能已经过期。
  const occupancyCandidates = [
    ...okTargets.filter(t => ['A', 'B'].includes(t.tier) && t.freshness === 'measured')
      .map(t => ({ ...t, kind: 'target' })),
    ...build.buildDirs.filter(d => d.freshness === 'measured'),
  ];
  // 本次未发现的路径不进占用检查：给不存在的目标报「占用状态未知、不能判断目录无人使用」是假发现。
  const measuredObjects = occupancyCandidates.filter(x => x.exists !== false);
  const notFoundCount = occupancyCandidates.length - measuredObjects.length;
  const occupancyLeft = await collectOccupancy(measuredObjects, ctx);
  const occupancyByPath = new Map(measuredObjects.map(x => [U.norm(x.path), x.occupancy]));
  for (const t of okTargets) if (occupancyByPath.has(U.norm(t.path))) t.occupancy = occupancyByPath.get(U.norm(t.path));
  for (const d of build.buildDirs) if (occupancyByPath.has(U.norm(d.path))) d.occupancy = occupancyByPath.get(U.norm(d.path));
  for (const obj of measuredObjects) {
    if (obj.occupancy && !obj.occupancy.ok) ctx.addLimit(`占用检查不完整：${obj.path}（${obj.occupancy.error || 'unknown'}）`);
  }
  if (notFoundCount) ctx.addLimit(`${notFoundCount} 个账面候选本次没有发现该路径，已跳过占用检查（not-found）`);
  const budgetSkipped = measuredObjects.filter(x => x.occupancy && x.occupancy.error === 'occupancy-budget').length;
  if (budgetSkipped) {
    // 报实测耗时，不写死「30 秒」：预算是上限，实际用去的时间才是复核员要对账的数。
    const usedSec = ((OCCUPANCY_BUDGET_MS - occupancyLeft) / 1000).toFixed(1);
    ctx.addLimit(`占用检查已用去 ${usedSec} 秒（本 tick 上限 ${OCCUPANCY_BUDGET_MS / 1000} 秒），${budgetSkipped} 个对象未检查`);
  }

  const deliveryOptimization = await collectDeliveryOptimization(ctx);

  return {
    method: { allocated: 'lstat.blocks*512', dedup: 'dev:ino', followReparse: false },
    targets: okTargets,
    buildDirs: build.buildDirs,
    buildSummary: build.buildSummary,
    buildDiscovery: build.buildDiscovery,
    deliveryOptimization,
    configHash,
    codexStandalone: standalone,
    // 账面合计的三态口径：bytes 为该级别已知项之和（全未知为 null），lowerBound 表示含下界/未知项，unknown 是未知项个数。
    summary: {
      tierABytes: aSum.bytes, tierALowerBound: aSum.lowerBound, tierAUnknown: aSum.unknown,
      tierBBytes: bSum.bytes, tierBLowerBound: bSum.lowerBound, tierBUnknown: bSum.unknown,
    },
  };
}

/** 只读枚举传递优化文件；不用 FileId 做任何删除或状态变更。 */
async function collectDeliveryOptimization(ctx) {
  const t0 = Date.now();
  if (ctx && typeof ctx.aborted === 'function' && ctx.aborted()) {
    return { ok: false, count: null, totalBytes: null, files: [], filesTruncated: false, error: '巡检被取消', ms: 0 };
  }
  const r = await U.pwshJson(ps('collect-do'), { timeoutMs: 60000 });
  const ms = Date.now() - t0;
  if (!r.ok || !r.data) {
    const out = { ok: false, count: null, totalBytes: null, files: [], filesTruncated: false, error: r.error || '传递优化枚举失败', ms };
    ctx.addLimit(`传递优化文件大小未知（${out.error}）；这不是 0`);
    return out;
  }
  const d = r.data;
  const out = {
    ok: d.ok === true,
    count: isNum(d.count) ? d.count : null,
    totalBytes: isNum(d.totalBytes) ? d.totalBytes : null,
    files: Array.isArray(d.files) ? d.files.slice(0, 50) : [],
    filesTruncated: d.filesTruncated === true,
    error: d.ok === true ? null : (d.error || '传递优化枚举失败'),
    ms,
  };
  if (!out.ok) ctx.addLimit(`传递优化文件大小未知（${out.error}）；这不是 0`);
  else ctx.addEvidence('space/传递优化只读枚举', { ms, code: 0, stdout: null, stderr: null }, {
    command: 'Get-CimInstance MSFT_DeliveryOptimizationFile（只读）',
    note: `${out.count} 个文件，${out.totalBytes == null ? '大小未知' : `${U.toGiB(out.totalBytes, 2)} GiB`}`,
  });
  return out;
}

module.exports = {
  id: 'space', run, collectDeliveryOptimization,
  measureTarget, discoverBuildDirs, buildScan, gitCheck, codexStandalone, collectOccupancy, sampleFiles,
  OCCUPANCY_BUDGET_MS, OCCUPANCY_SAMPLE_LIMIT, LINK_REASON,
  parseVersionName, compareVersionNames, planKeep, stateOf, sumStates,
};
