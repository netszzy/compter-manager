'use strict';
// 只读 AI 数据治理采集：工具数据根存在性、5 个版本根与旧版本、会话文件的年龄/大小。
// 边界（与本项目 README 一致）：只 readdir/lstat/stat 与读启动脚本（≤64KB 正则），
// 不解析 JSONL、不打开 SQLite、不读会话正文、不执行任何工具。

const fsp = require('fs').promises;
const path = require('path');
const U = require('../util');
const AI = require('../rules/aiData');
const { measure } = require('../probes/fswalk');

const DEFAULT_BUDGET_MS = 25000;
const VERSION_MEASURE_MS = 6000;
const MAX_SCRIPT_BYTES = 64 * 1024;
const SESSION_MAX_FILES = 2000;
const SESSION_MAX_DIRS = 800;

const isNum = v => typeof v === 'number' && Number.isFinite(v);
const lower = s => String(s == null ? '' : s).toLowerCase();

function cfgOf(config) {
  const c = config && config.ai && typeof config.ai === 'object' ? config.ai : {};
  return {
    budgetMs: isNum(c.scanBudgetSec) && c.scanBudgetSec > 0 ? c.scanBudgetSec * 1000 : DEFAULT_BUDGET_MS,
    versionKeep: isNum(c.versionKeep) && c.versionKeep > 0 ? Math.floor(c.versionKeep) : 2,
    maxFiles: isNum(c.sessionMaxFiles) && c.sessionMaxFiles > 0 ? Math.floor(c.sessionMaxFiles) : SESSION_MAX_FILES,
    maxDirs: isNum(c.sessionMaxDirs) && c.sessionMaxDirs > 0 ? Math.floor(c.sessionMaxDirs) : SESSION_MAX_DIRS,
  };
}

/** 只展开 %VAR% 与 ~；用传入 env 而不是 process.env，测试才能真正隔离。 */
function expandWithEnv(p, env) {
  if (!p) return p;
  let s = String(p).replace(/%([^%]+)%/g, (m, name) => {
    const k = Object.keys(env || {}).find(x => x.toLowerCase() === name.toLowerCase());
    return k ? env[k] : m;
  });
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) s = path.win32.join(env.USERPROFILE || '', s.slice(1));
  return path.win32.normalize(s);
}

async function statSafe(p) {
  try { return { ok: true, st: await fsp.lstat(p) }; } catch (e) { return { ok: false, code: e && e.code ? e.code : 'ERROR' }; }
}

function readdirSafe(dir) {
  return fsp.readdir(dir, { withFileTypes: true }).catch(e => ({ error: e && e.code ? e.code : 'ERROR' }));
}

// ---------- 版本根 ----------

async function readPinCurrent(rootDesc, candidates, ctx, env, root) {
  const pinKind = rootDesc.pin && rootDesc.pin.kind;
  const pinPath = rootDesc.pin && rootDesc.pin.path ? AI.resolveRoot(rootDesc.pin.path, env) : null;
  const out = { current: null, source: null, verified: false, pinPath, reason: null };
  if (!pinKind || !pinPath) {
    out.reason = '版本根没有声明 pin';
    return out;
  }
  if (pinKind === 'current-link') {
    let target = null;
    try { target = await fsp.readlink(pinPath); } catch (e) {
      const rp = await U.realpathSafe(pinPath);
      if (rp) target = rp;
      else out.reason = `current 链接读不到（${e && e.code ? e.code : 'ERROR'}）`;
    }
    const abs = target
      ? (() => {
        const clean = String(target).replace(/^\\\\\?\\/, '');
        return path.win32.isAbsolute(clean) ? clean : path.win32.resolve(path.win32.dirname(pinPath), clean);
      })()
      : null;
    const real = abs ? (await U.realpathSafe(abs)) || abs : null;
    const name = real ? AI.versionNameFromPath(real, root) : null;
    const match = name ? candidates.find(c => lower(c) === lower(name)) : null;
    if (match) {
      return { ...out, current: match, source: 'current-link', verified: true, reason: null };
    }
    out.reason = name ? `current 指向 ${name}，但版本目录里没有这一项` : 'current 链接没有指向版本根下的版本目录';
    return out;
  }
  if (pinKind === 'launcher-script') {
    let text = null;
    try {
      const st = await fsp.stat(pinPath);
      if (st.size <= MAX_SCRIPT_BYTES) text = await fsp.readFile(pinPath, 'utf8');
      else out.reason = `启动脚本超过 ${MAX_SCRIPT_BYTES} 字节，未读取`;
    } catch (e) {
      out.reason = `启动脚本读不到（${e && e.code ? e.code : 'ERROR'}）`;
    }
    if (text) {
      const refs = AI.parseLauncherScript(text);
      const matches = [...new Set(refs.map(r => candidates.find(c => lower(c) === lower(r))).filter(Boolean))];
      if (matches.length === 1) return { ...out, current: matches[0], source: 'launcher-script', verified: true, reason: null };
      if (matches.length > 1) {
        out.reason = `启动脚本引用了多个版本（${matches.slice(0, 3).join('、')}），无法确定当前版本`;
        return out;
      }
      out.reason = refs.length ? `启动脚本引用的版本不在版本根里（${refs.slice(0, 3).join('、')}）` : '启动脚本里没有 versions 目录引用';
    }
    return out;
  }
  if (pinKind === 'launcher-identity') {
    return { ...out, reason: 'launcher identity 需要读启动器载荷；本工具不读 PE 版本，因此当前版本未验证' };
  }
  return { ...out, reason: `未知 pin 类型：${pinKind}` };
}

function runningVersions(rootPath, candidates, procs) {
  const hits = new Set();
  const byLower = new Map(candidates.map(c => [lower(c), c]));
  for (const p of Array.isArray(procs) ? procs : []) {
    const exe = p && p.exePath ? String(p.exePath) : null;
    if (!exe || !U.isInside(rootPath, exe)) continue;
    // 直接子目录就是版本目录；只把候选版本名当作运行证据（大小写不敏感地归回候选名）。
    const rel = exe.slice(rootPath.length).replace(/^[\\/]/, '');
    const name = rel.split(/[\\/]/)[0];
    const cand = name ? byLower.get(lower(name)) : null;
    if (cand) hits.add(cand);
  }
  return hits;
}

async function versionRoot(rootDesc, ctx, { config, env, procs, deadline, keepCount }) {
  const started = Date.now();
  const root = AI.resolveRoot(rootDesc.root, env);
  const out = {
    id: rootDesc.id, tool: rootDesc.tool, root, pin: null, pinKind: rootDesc.pin ? rootDesc.pin.kind : null,
    pinPath: null, exists: false, current: null, currentSource: null, pinVerified: false, pinReason: null,
    keepCount, versions: [], oldCount: 0, oldBytes: null, oldLowerBound: false, oldUnknown: 0,
  };
  if (!root) {
    ctx.addLimit(`${rootDesc.id} 的版本根无法从环境变量解析，未检查`);
    return out;
  }
  const denied = AI.isDenied(root, env);
  if (denied.denied) {
    out.exists = null;
    ctx.addLimit(`${rootDesc.tool} 的版本根被路径策略拒绝（${denied.reason}）：${root}`);
    return out;
  }
  const st = await statSafe(root);
  if (!st.ok) {
    if (st.code !== 'ENOENT' && st.code !== 'ENOTDIR') {
      out.exists = null;
      ctx.addLimit(`${rootDesc.tool} 版本根无法读取（${st.code}）：${root}`);
    }
    return out;
  }
  if (st.st.isSymbolicLink()) {
    out.exists = null;
    ctx.addLimit(`${rootDesc.tool} 版本根是链接/重解析点，未跟随：${root}`);
    return out;
  }
  out.exists = st.st.isDirectory();
  if (!out.exists) return out;
  const ents = await readdirSafe(root);
  if (ents.error) {
    out.exists = null;
    ctx.addLimit(`${rootDesc.tool} 版本根无法列出（${ents.error}）：${root}`);
    return out;
  }
  const links = ents.filter(e => e.isSymbolicLink() && AI.isVersionCandidate(e.name)).map(e => e.name);
  if (links.length) ctx.addLimit(`${rootDesc.tool} 版本根有 ${links.length} 个版本目录是链接，未跟随：${links.slice(0, 3).join('、')}${links.length > 3 ? ' 等' : ''}`);
  const candidates = ents.filter(e => e.isDirectory() && !e.isSymbolicLink() && AI.isVersionCandidate(e.name)).map(e => e.name);
  if (!candidates.length) return out;

  const pin = await readPinCurrent(rootDesc, candidates, ctx, env, root);
  out.pinPath = pin.pinPath;
  out.pinReason = pin.reason;
  out.current = pin.current;
  out.currentSource = pin.source;
  out.pinVerified = pin.verified;

  const running = runningVersions(root, candidates, procs);
  let current = pin.current;
  let currentSource = pin.source;
  if (!current && running.size) {
    // 没有链接/启动脚本证据时，运行中的版本是唯一可确认的"在用"；取最高版本，只作为运行证据。
    current = [...running].sort(AI.compareVersionNames).pop();
    currentSource = 'running-process';
    out.pinVerified = true;
    out.current = current;
    out.currentSource = currentSource;
  }
  if (!out.pinVerified) {
    ctx.addLimit(`${rootDesc.tool} 的当前版本无法静态确认（${pin.reason || '缺少 pin'}）；本工具不判定它的旧版本，避免把在用版本说成可清理`);
  }

  const plan = AI.planKeep(candidates, current, keepCount);
  const keepMap = new Map(plan.map(p => [p.name, p]));
  const rows = [];
  let truncated = false;
  for (const name of candidates) {
    const p = path.win32.join(root, name);
    const keep = keepMap.get(name) || { keep: true, isCurrent: false };
    const isRunning = running.has(name);
    const row = {
      name, path: p, allocatedBytes: null, complete: false, measured: false,
      isCurrent: current ? lower(name) === lower(current) : false, keep: keep.keep || isRunning, running: isRunning,
      truncatedReason: null,
    };
    const remaining = deadline - Date.now();
    if (remaining <= 250) {
      truncated = true;
      row.truncatedReason = 'time-budget';
      rows.push(row);
      continue;
    }
    const budget = Math.min(VERSION_MEASURE_MS, remaining);
    const m = await measure(p, { timeBudgetMs: budget, concurrency: config && config.spaceDefaults ? config.spaceDefaults.concurrency : undefined, signal: ctx.signal });
    row.allocatedBytes = m.allocatedBytes;
    // 有拒绝访问时字节数只是下界，不能算完整测量。
    row.complete = m.complete && m.denied === 0;
    row.measured = true;
    row.truncatedReason = m.truncatedReason;
    if (!m.complete) truncated = true;
    rows.push(row);
  }
  // 新版在前；与 space 的 Codex 版本展示一致。
  rows.sort((a, b) => AI.compareVersionNames(b.name, a.name));
  out.versions = rows;

  const old = out.pinVerified ? rows.filter(v => !v.keep && !v.isCurrent && !v.running) : [];
  out.oldCount = old.length;
  if (old.length) {
    const known = old.filter(v => v.measured && isNum(v.allocatedBytes));
    out.oldBytes = known.length ? known.reduce((s, v) => s + v.allocatedBytes, 0) : null;
    out.oldLowerBound = known.length < old.length || known.some(v => !v.complete);
    out.oldUnknown = old.length - known.length;
  }
  if (truncated) {
    ctx.addLimit(`${rootDesc.tool} 版本目录测量达到时间预算或未完成，旧版本大小是下界`);
  }
  if (out.pinVerified && old.length) {
    ctx.addEvidence(`AI 版本根：${rootDesc.tool}`, { code: truncated ? 1 : 0, ms: Date.now() - started }, {
      command: `readdir "${root}" + pin ${rootDesc.pin ? rootDesc.pin.kind : 'none'} + fsmeasure`,
      note: `${candidates.length} 个版本目录，current=${current || '未确认'}，旧版本 ${old.length} 个；各版本独立测量，假定版本间无硬链接`,
    });
  }
  return out;
}

// ---------- 会话（只读元数据） ----------

async function walkSessions(root, { match, maxFiles, maxDirs, deadline, stats, env, gateKind, signal }) {
  const out = { exists: false, files: 0, bytes: 0, staleFiles: 0, staleBytes: 0, dirs: 0, denied: 0, rejected: 0, truncated: false, reason: null };
  if (!root) return out;
  const st = await statSafe(root);
  if (!st.ok) {
    if (st.code !== 'ENOENT' && st.code !== 'ENOTDIR') { out.denied++; out.reason = st.code; }
    return out;
  }
  out.exists = true;
  if (st.st.isSymbolicLink()) { out.reason = 'root-is-reparse'; return out; }
  if (!st.st.isDirectory()) { out.reason = 'not-a-directory'; return out; }
  const queue = [root];
  while (queue.length) {
    if (signal && signal.aborted) { out.truncated = true; out.reason = 'aborted'; break; }
    if (Date.now() > deadline) { out.truncated = true; out.reason = 'time-budget'; break; }
    const dir = queue.shift();
    const ents = await readdirSafe(dir);
    if (ents.error) {
      if (ents.error !== 'ENOENT' && ents.error !== 'ENOTDIR') out.denied++;
      continue;
    }
    out.dirs++;
    if (out.dirs > maxDirs) { out.truncated = true; out.reason = 'dir-limit'; break; }
    for (const e of ents) {
      const p = path.win32.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { queue.push(p); continue; }
      if (!e.isFile() || (match && !match(e.name))) continue;
      // 路径策略是采集侧的硬闸：形状不对、命中 memory/容器/密钥等拒绝项的匹配文件不计入统计。
      if (gateKind) {
        const gate = AI.accepts(p, { env, kind: gateKind });
        if (!gate.allow) { out.rejected++; continue; }
      }
      let s;
      try { s = await fsp.lstat(p); } catch (err) { if (err && err.code !== 'ENOENT') out.denied++; continue; }
      out.files++;
      out.bytes += s.size;
      if (AI.isStale(s.mtimeMs, stats.retentionDays, stats.now)) {
        out.staleFiles++;
        out.staleBytes += s.size;
      }
      if (out.files >= maxFiles) { out.truncated = true; out.reason = 'file-limit'; return out; }
    }
  }
  return out;
}

function sessionStats(root, opts, now, config) {
  return { root, retentionDays: AI.retentionFor(opts.tool, config), now, ...opts };
}

async function sessions(ctx, { config, env, deadline, cfg, now }) {
  // 用原始大小写的用户目录：knownFolders() 统一小写，适合比较但不适合展示。
  const base = AI.basePath('userProfile', env);
  const result = { claude: null, codex: null, opencode: null };
  if (!base) {
    ctx.addLimit('用户目录未知，AI 会话统计未执行');
    return result;
  }
  const started = Date.now();
  const mk = (root, tool) => sessionStats(root, { tool }, now, config);
  const claudeRoot = path.win32.join(base, '.claude', 'projects');
  const claude = await walkSessions(claudeRoot, {
    match: name => /\.jsonl$/i.test(name), maxFiles: cfg.maxFiles, maxDirs: cfg.maxDirs, deadline,
    stats: mk(claudeRoot, 'claude'), env, gateKind: 'claude-transcript', signal: ctx.signal,
  });
  result.claude = { ...claude, root: claudeRoot, retentionDays: AI.retentionFor('claude', config) };
  const codexBase = path.win32.join(base, '.codex');
  const codexSessions = path.win32.join(codexBase, 'sessions');
  const codexArchived = path.win32.join(codexBase, 'archived_sessions');
  const c1 = await walkSessions(codexSessions, {
    match: name => /^rollout-.*\.jsonl$/i.test(name), maxFiles: cfg.maxFiles, maxDirs: cfg.maxDirs,
    deadline: Math.min(deadline, Date.now() + 8000), stats: mk(codexSessions, 'codex'), env, gateKind: 'codex-rollout', signal: ctx.signal,
  });
  const c2 = await walkSessions(codexArchived, {
    match: name => /^rollout-.*\.jsonl$/i.test(name), maxFiles: cfg.maxFiles, maxDirs: cfg.maxDirs,
    deadline: Math.min(deadline, Date.now() + 4000), stats: mk(codexArchived, 'codex'), env, gateKind: 'codex-rollout', signal: ctx.signal,
  });
  const blockedRoot = r => r.reason === 'root-is-reparse' || r.reason === 'not-a-directory';
  result.codex = {
    root: codexSessions, archivedRoot: codexArchived,
    files: c1.files + c2.files, bytes: c1.bytes + c2.bytes,
    staleFiles: c1.staleFiles + c2.staleFiles, staleBytes: c1.staleBytes + c2.staleBytes,
    active: c1, archived: c2, retentionDays: AI.retentionFor('codex', config),
    complete: !(c1.truncated || c2.truncated || blockedRoot(c1) || blockedRoot(c2)),
    truncatedReason: c1.reason || c2.reason || null,
    denied: (c1.denied || 0) + (c2.denied || 0),
  };
  const ocRoot = path.win32.join(base, '.local', 'share', 'opencode');
  const oc = { root: ocRoot, exists: false, dbBytes: null, walBytes: null, shmBytes: null, error: null };
  const ocSt = await statSafe(ocRoot);
  if (ocSt.ok && ocSt.st.isDirectory()) {
    oc.exists = true;
    for (const [key, name] of [['dbBytes', 'opencode.db'], ['walBytes', 'opencode.db-wal'], ['shmBytes', 'opencode.db-shm']]) {
      const s = await statSafe(path.win32.join(ocRoot, name));
      oc[key] = s.ok ? s.st.size : null;
    }
  } else if (!ocSt.ok && ocSt.code !== 'ENOENT') oc.error = ocSt.code;
  result.opencode = oc;
  if (claude.truncated) ctx.addLimit(`Claude 会话统计达到上限（${claude.reason}），文件数与大小是下界`);
  if (claude.rejected) ctx.addLimit(`Claude 会话目录有 ${claude.rejected} 个 .jsonl 不在 AI 路径策略内（如 memory/容器/密钥），未计入`);
  if (result.codex.complete === false) ctx.addLimit(`Codex 会话统计未完成（${result.codex.truncatedReason}），文件数与大小是下界`);
  if (result.codex.active.rejected || result.codex.archived.rejected) {
    ctx.addLimit(`Codex 会话目录有 ${result.codex.active.rejected + result.codex.archived.rejected} 个 rollout 不在 AI 路径策略内，未计入`);
  }
  if (claude.denied) ctx.addLimit(`Claude 会话目录有 ${claude.denied} 处无法读取，统计不含这些项`);
  if (result.codex.denied) ctx.addLimit(`Codex 会话目录有 ${result.codex.denied} 处无法读取，统计不含这些项`);
  if (blockedRoot(claude)) ctx.addLimit(`Claude 会话根 ${claudeRoot} 是链接或不是目录（${claude.reason}），会话统计未知`);
  if (blockedRoot(c1) || blockedRoot(c2)) {
    ctx.addLimit(`Codex 会话根是链接或不是目录（${[c1.reason, c2.reason].filter(Boolean).join('、')}），会话统计未知`);
  }
  ctx.addEvidence('AI 会话统计', { code: claude.truncated || !result.codex.complete ? 1 : 0, ms: Date.now() - started }, {
    command: 'readdir + lstat（只读元数据，不读 JSONL/SQLite 正文）',
    note: `Claude ${claude.files} 个文件，Codex ${result.codex.files} 个 rollout；超龄按文件 mtime 统计`,
  });
  return result;
}

// ---------- 工具根 ----------

function spaceTargetFor(root, config, env) {
  for (const t of Array.isArray(config && config.spaceTargets) ? config.spaceTargets : []) {
    if (!t || !t.path) continue;
    const p = expandWithEnv(t.path, env);
    if (U.norm(p) === U.norm(root)) return { id: t.id, coverage: 'full' };
    if (U.isInside(p, root)) return { id: t.id, coverage: 'full' };
    if (U.isInside(root, p)) return { id: t.id, coverage: 'partial' };
  }
  return null;
}

async function toolRoots(ctx, { config, env }) {
  const out = [];
  let envMissing = 0;
  const unreadable = [];
  const unlisted = [];
  for (const r of AI.TOOL_ROOTS) {
    const p = AI.resolveRoot(r, env);
    if (!p) { envMissing++; continue; }
    const st = await statSafe(p);
    const row = {
      id: r.id, tool: r.tool, path: p, role: r.role, measured: r.measured,
      exists: st.ok ? true : (st.code === 'ENOENT' || st.code === 'ENOTDIR' ? false : null),
      error: st.ok ? null : (st.code === 'ENOENT' || st.code === 'ENOTDIR' ? null : st.code),
      isLink: st.ok ? st.st.isSymbolicLink() : false,
      lastWrite: st.ok ? new Date(st.st.mtimeMs).toISOString() : null,
      entries: null, spaceTargetId: null, spaceCoverage: null,
    };
    if (!st.ok && st.code !== 'ENOENT' && st.code !== 'ENOTDIR') unreadable.push(`${r.id}（${st.code}）`);
    if (st.ok && st.st.isDirectory()) {
      const ents = await readdirSafe(p);
      if (!ents.error) row.entries = ents.length;
      else unlisted.push(`${r.id}（${ents.error}）`);
    }
    const sp = spaceTargetFor(p, config, env);
    if (sp) { row.spaceTargetId = sp.id; row.spaceCoverage = sp.coverage; }
    out.push(row);
  }
  if (envMissing) ctx.addLimit(`${envMissing} 个 AI 工具数据根无法从环境变量解析（缺少用户目录/AppData），未检查`);
  if (unreadable.length) ctx.addLimit(`${unreadable.length} 个 AI 工具数据根无法读取（${unreadable.slice(0, 5).join('、')}${unreadable.length > 5 ? ' 等' : ''}），这些根的存在性与大小未知`);
  if (unlisted.length) ctx.addLimit(`${unlisted.length} 个 AI 工具数据根无法列出（${unlisted.slice(0, 5).join('、')}${unlisted.length > 5 ? ' 等' : ''}），条目数未知`);
  return out;
}

// ---------- 入口 ----------

/**
 * @param {object} ctx 采集上下文（createContext）；仅用 signal/progress/addLimit/addEvidence
 * @param {object} opts { config, env, procs, now, budgetMs }
 */
async function collect(ctx = {}, opts = {}) {
  const config = opts.config || ctx.config || {};
  const env = opts.env || process.env;
  const procs = Array.isArray(opts.procs) ? opts.procs
    : (ctx.sections && ctx.sections.processes && ctx.sections.processes.data && Array.isArray(ctx.sections.processes.data.procs)
      ? ctx.sections.processes.data.procs : []);
  const now = isNum(opts.now) ? opts.now : Date.now();
  const cfg = cfgOf(config);
  const budgetMs = isNum(opts.budgetMs) ? opts.budgetMs : cfg.budgetMs;
  const deadline = now + budgetMs;
  const progress = typeof ctx.progress === 'function' ? ctx.progress : () => {};
  const addLimit = typeof ctx.addLimit === 'function' ? ctx.addLimit : () => {};

  progress(35, 'AI 数据治理：检查工具数据根与版本根');
  const tools = await toolRoots(ctx, { config, env });
  const versionRoots = [];
  for (const r of AI.VERSION_ROOTS) {
    if (Date.now() > deadline) {
      addLimit(`AI 版本根检查达到 ${Math.round(budgetMs / 1000)} 秒预算，后续版本根未检查`);
      versionRoots.push({ id: r.id, tool: r.tool, root: AI.resolveRoot(r.root, env), exists: null, versions: [], oldCount: 0, oldBytes: null, oldLowerBound: false, oldUnknown: 0, pinVerified: false, pinReason: 'time-budget' });
      continue;
    }
    try {
      versionRoots.push(await versionRoot(r, ctx, { config, env, procs, deadline, keepCount: cfg.versionKeep }));
    } catch (e) {
      ctx.addError(`ai:${r.id}`, e);
      versionRoots.push({ id: r.id, tool: r.tool, root: AI.resolveRoot(r.root, env), exists: null, versions: [], oldCount: 0, oldBytes: null, oldLowerBound: false, oldUnknown: 0, pinVerified: false, pinReason: 'collector-error' });
    }
  }
  progress(70, 'AI 数据治理：统计会话文件年龄与大小');
  const sess = await sessions(ctx, { config, env, deadline, cfg, now });

  const oldRoots = versionRoots.filter(v => v.oldCount > 0);
  const oldCount = oldRoots.reduce((s, v) => s + v.oldCount, 0);
  const knownOld = oldRoots.filter(v => isNum(v.oldBytes));
  const oldBytes = knownOld.length ? knownOld.reduce((s, v) => s + v.oldBytes, 0) : null;
  const pinUnknown = versionRoots.filter(v => v.exists === true && !v.pinVerified && Array.isArray(v.versions) && v.versions.length > 0)
    .map(v => ({ id: v.id, tool: v.tool, root: v.root, reason: v.pinReason }));
  progress(95, 'AI 数据治理：完成');
  return {
    scannedAt: new Date(now).toISOString(),
    budgetMs,
    complete: Date.now() <= deadline,
    tools,
    versions: {
      roots: versionRoots, oldCount, oldBytes,
      oldLowerBound: oldRoots.some(v => v.oldLowerBound) || knownOld.length < oldRoots.length,
      oldUnknown: oldRoots.reduce((s, v) => s + (v.oldUnknown || 0), 0),
      pinUnknown,
    },
    sessions: sess,
  };
}

module.exports = {
  collect, toolRoots, versionRoot, sessions, walkSessions, readPinCurrent, runningVersions,
  DEFAULT_BUDGET_MS, VERSION_MEASURE_MS, MAX_SCRIPT_BYTES,
};
