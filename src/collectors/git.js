'use strict';
// 只读采集：在配置的项目根目录下有界发现 Git 工作副本，查询 status / worktree / stash。
// 所有 Git 调用经 util.git（--no-optional-locks、关闭 fsmonitor 等、白名单子命令），不 fetch。

const fsp = require('fs').promises;
const path = require('path');
const U = require('../util');
const { isNotRepoError } = require('../core/git');
const { measure } = require('../probes/fswalk');

const GIT_CONCURRENCY = 6;
const DISCOVERY_CONCURRENCY = 16;
const DISCOVERY_BUDGET_MS = 120000;
const WORKTREE_MEASURE_MS = 20000;
// worktree 展开的迭代轮数上限：仓库自述的 worktree 里又登记新主仓库时逐轮跟进，设上限防自指环。
const WORKTREE_MAX_ROUNDS = 5;

// ---------- 发现 ----------

/**
 * 有界 BFS：某目录含 .git（目录或文件）即候选，继续向下（存在嵌套仓库），但不进入 .git。
 * 跳过 skipDirs 与重解析点。
 */
async function discover(roots, skipDirs, { signal, budgetMs = DISCOVERY_BUDGET_MS, concurrency = DISCOVERY_CONCURRENCY } = {}) {
  const t0 = Date.now();
  const deadline = t0 + budgetMs;
  const skip = new Set(skipDirs.map(s => s.toLowerCase()));
  skip.add('.git');
  const visited = new Set();
  const candidates = [];
  const rootInfo = [];
  let dirsVisited = 0, denied = 0, truncated = false;

  const queue = [];
  for (const r of roots) {
    const p = U.expandPath(r.path);
    const depth = Number.isFinite(r.depth) ? r.depth : 3;
    let ok = false;
    try { ok = (await fsp.stat(p)).isDirectory(); } catch { ok = false; }
    rootInfo.push({ path: p, exists: ok, depth });
    if (ok) queue.push({ dir: p, level: 0, depth });
  }

  await new Promise(resolve => {
    let running = 0;
    const pump = () => {
      while (running < concurrency && queue.length) {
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
    const visit = async ({ dir, level, depth }) => {
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch (e) {
        if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') denied++;
        return;
      }
      dirsVisited++;
      if (entries.some(e => e.name.toLowerCase() === '.git')) candidates.push(dir);
      if (level >= depth) return;
      for (const e of entries) {
        if (!e.isDirectory() || e.isSymbolicLink()) continue;
        if (skip.has(e.name.toLowerCase())) continue;
        queue.push({ dir: path.join(dir, e.name), level: level + 1, depth });
      }
    };
    pump();
  });

  return { roots: rootInfo, candidates: candidates.sort(), dirsVisited, denied, truncated, ms: Date.now() - t0 };
}

// ---------- 解析 Git 输出 ----------

/** 解析 `git status --porcelain=v2 --branch -z`。 */
function parseStatusV2(stdout) {
  const r = {
    oid: null, head: null, upstream: null, ahead: null, behind: null,
    trackedChanges: 0, untrackedEntries: 0, conflicts: 0,
  };
  const recs = String(stdout || '').split('\0');
  for (let i = 0; i < recs.length; i++) {
    const rec = recs[i];
    if (!rec) continue;
    if (rec.startsWith('# ')) {
      const sp = rec.indexOf(' ', 2);
      const key = sp < 0 ? rec.slice(2) : rec.slice(2, sp);
      const val = sp < 0 ? '' : rec.slice(sp + 1);
      if (key === 'branch.oid') r.oid = val === '(initial)' ? null : val;
      else if (key === 'branch.head') r.head = val;
      else if (key === 'branch.upstream') r.upstream = val || null;
      else if (key === 'branch.ab') {
        const m = val.match(/^\+(\d+) -(\d+)$/);
        if (m) { r.ahead = Number(m[1]); r.behind = Number(m[2]); }
      }
      continue;
    }
    const type = rec.slice(0, 2);
    if (type === '1 ') r.trackedChanges++;
    else if (type === '2 ') { r.trackedChanges++; i++; }   // -z 下重命名记录后紧跟一个原路径字段
    else if (type === 'u ') r.conflicts++;
    else if (type === '? ') r.untrackedEntries++;
  }
  return r;
}

/** 解析 `git worktree list --porcelain -z`。 */
function parseWorktreeList(stdout) {
  const list = [];
  let cur = null;
  for (const field of String(stdout || '').split('\0')) {
    if (!field) { if (cur) { list.push(cur); cur = null; } continue; }
    const sp = field.indexOf(' ');
    const key = sp < 0 ? field : field.slice(0, sp);
    const val = sp < 0 ? '' : field.slice(sp + 1);
    if (key === 'worktree') {
      if (cur) list.push(cur);
      cur = { path: path.resolve(val), head: null, branch: null, detached: false, locked: false, prunable: false, bare: false };
      continue;
    }
    if (!cur) continue;
    if (key === 'HEAD') cur.head = val || null;
    else if (key === 'branch') cur.branch = val.replace(/^refs\/heads\//, '') || null;
    else if (key === 'detached') cur.detached = true;
    else if (key === 'locked') cur.locked = true;
    else if (key === 'prunable') cur.prunable = true;
    else if (key === 'bare') cur.bare = true;
  }
  if (cur) list.push(cur);
  return list;
}

// ---------- 单仓库查询 ----------

/**
 * worktree 路径闸门。`git worktree list` 的输出由被检查的仓库自己决定，属于不受信内容：
 * 登记一个 \\attacker\share\wt 就能让「只读巡检」向远端发起 SMB 认证（NTLM 哈希外泄/中继）。
 * 因此坚决拒绝 UNC 与 `\\?\` 之类非常规形态：不 lstat、不 realpath、不 rev-parse、不测量。
 * 本地盘符路径即使超出 config.projectRoots 仍然跟随——真机上 linked worktree 常被放在发现根之外，
 * 而保护闸门依赖完整的 worktree 清单；越界跟随会标注来源并记入覆盖限制，测量本身受既有时间预算约束。
 */
function worktreeTrust(p, roots) {
  if (typeof p !== 'string' || !p.trim()) return { ok: false, reason: '路径为空或不是字符串' };
  if (p.startsWith('\\\\')) return { ok: false, reason: 'UNC 或 \\\\?\\ 前缀路径' };
  if (!/^[A-Za-z]:[\\/]/.test(p)) return { ok: false, reason: '不是本地盘符绝对路径' };
  let inside = false;
  for (const r of roots) {
    try { if (U.isInside(r, p)) { inside = true; break; } } catch { /* 单个根目录比对失败按未命中处理 */ }
  }
  return { ok: true, outsideRoots: !inside };
}

/** 逐段 lstat；遇到 junction/symlink 立即停止，不进入其目标。 */
async function pathHasReparse(p) {
  const abs = path.resolve(String(p || ''));
  if (!/^[A-Za-z]:[\\/]/.test(abs)) return { reparse: false, missing: true, at: abs };
  const root = path.parse(abs).root;
  let cur = root;
  const segs = abs.slice(root.length).split(/[\\/]+/).filter(Boolean);
  for (const seg of segs) {
    cur = path.join(cur, seg);
    let st;
    try { st = await fsp.lstat(cur); } catch { return { reparse: false, missing: true, at: cur }; }
    if (st.isSymbolicLink()) return { reparse: true, missing: false, at: cur };
  }
  return { reparse: false, missing: false, at: abs };
}

/** 失败既要写进数据体（repo.errors），也要进采集缺口（ctx.errors -> section.errors -> 报告）。 */
function noteRepoError(ctx, repo, msg) {
  repo.errors.push(msg);
  ctx.addError(`git:${repo.path}`, msg);
}

async function statIndex(gitDir) {
  try {
    const st = await fsp.stat(path.join(gitDir, 'index'));
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch { return null; }
}

function makeStats() {
  const s = {};
  return {
    add(name, res) {
      const e = s[name] || (s[name] = { ok: 0, fail: 0, ms: 0 });
      if (res && res.code === 0) e.ok++; else e.fail++;
      e.ms += (res && res.ms) || 0;
    },
    get: name => s[name] || { ok: 0, fail: 0, ms: 0 },
  };
}

async function revParse(dir, opts, stats) {
  const res = await U.git(dir, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'], opts);
  stats.add('rev-parse', res);
  const lines = res.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (res.code !== 0 || lines.length < 3) {
    return { ok: false, reason: U.firstLine(res.stderr) || res.error || `git rev-parse 退出码 ${res.code}` };
  }
  const top = path.resolve(lines[0]);
  const real = (await U.realpathSafe(top)) || top;
  return { ok: true, path: real, gitDir: path.resolve(lines[1]), commonDir: path.resolve(lines[2]) };
}

// 只看 .git 标记的类型与是否为空（目录项元数据），不读文件内容。
async function markerReason(dir, gitReason) {
  const p = path.join(dir, '.git');
  let kind;
  try {
    const st = await fsp.lstat(p);
    if (st.isSymbolicLink()) kind = '重解析点';
    else if (st.isDirectory()) kind = (await fsp.readdir(p)).length ? '目录结构不完整' : '空目录';
    else kind = 'gitfile 格式无效或指向的目录不存在';
  } catch {
    kind = '标记无法读取';
  }
  return `存在 .git 标记，但 Git 不能识别为仓库（${kind}）：${gitReason}`;
}

async function stashCount(dir, opts, stats, errors) {
  const v = await U.git(dir, ['rev-parse', '--verify', '--quiet', 'refs/stash'], opts);
  // --verify --quiet：引用不存在时退出码 1 且无输出，这是「无 stash」而不是出错。
  if (v.code === 1 && !v.stdout.trim()) { stats.add('stash', { code: 0, ms: v.ms }); return 0; }
  if (v.code !== 0) {
    stats.add('stash', v);
    errors.push(`stash 查询失败：${U.firstLine(v.stderr) || v.error || v.code}`);
    return null;
  }
  const c = await U.git(dir, ['rev-list', '--walk-reflogs', '--count', 'refs/stash'], opts);
  stats.add('stash', c);
  const n = parseInt(c.stdout.trim(), 10);
  if (c.code !== 0 || !Number.isFinite(n)) {
    errors.push(`stash 计数失败：${U.firstLine(c.stderr) || c.error || c.code}`);
    return null;
  }
  return n;
}

async function inspectRepo(repo, opts, stats, ctx) {
  const st = await U.git(repo.path, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal'], opts);
  stats.add('status', st);
  for (const n of st.filtersNeutralized || []) (stats.filters || (stats.filters = new Set())).add(n);
  if (st.code === 0 && !st.truncated) {
    const s = parseStatusV2(st.stdout);
    repo.statusOk = true;
    repo.head = s.oid;
    repo.detached = s.head === '(detached)';
    repo.branch = repo.detached ? null : (s.head || null);
    repo.upstream = s.upstream;
    repo.ahead = s.ahead;
    repo.behind = s.behind;
    repo.trackedChanges = s.trackedChanges;
    repo.untrackedEntries = s.untrackedEntries;
    repo.conflicts = s.conflicts;
    repo.dirty = s.trackedChanges + s.untrackedEntries + s.conflicts > 0;
  } else {
    // status 查不到就是不知道：计数与 dirty 一律记 null，绝不能留着初始值冒充「干净仓库」。
    repo.statusOk = false;
    repo.detached = null;
    repo.trackedChanges = null;
    repo.untrackedEntries = null;
    repo.conflicts = null;
    repo.dirty = null;
    noteRepoError(ctx, repo, st.truncated
      ? 'git status 输出超过 16 MiB 上限，已截断；状态与计数按未知处理，不能当作干净仓库'
      : `git status 失败：${U.firstLine(st.stderr) || st.error || st.code}`);
  }
  const beforeErrors = repo.errors.length;
  repo.stashCount = await stashCount(repo.path, opts, stats, repo.errors);
  for (const msg of repo.errors.slice(beforeErrors)) ctx.addError(`git:${repo.path}`, msg);
  return st.code === 0 && !st.truncated;
}

// ---------- 采集器 ----------

function blankRepo(r) {
  return {
    path: r.path, gitDir: r.gitDir, commonDir: r.commonDir,
    isLinkedWorktree: U.norm(r.gitDir) !== U.norm(r.commonDir),
    mainWorktree: null,
    branch: null, head: null, detached: false,
    upstream: null, ahead: null, behind: null,
    // 未查询成功前一律 null：0/false 是「确认干净」的断言，不能当作初值（见 inspectRepo 的失败分支）。
    statusOk: false,
    trackedChanges: null, untrackedEntries: null, conflicts: null, stashCount: null,
    dirty: null,
    worktrees: [],
    allocatedBytes: null,
    indexUnchanged: null,
    errors: [],
  };
}

async function run(ctx) {
  const config = ctx.config || {};
  const signal = ctx.signal;
  const gitOpts = signal ? { signal } : {};
  const limit = U.pLimit(GIT_CONCURRENCY);
  const stats = makeStats();

  ctx.progress(0, '发现项目目录中的 Git 工作副本');
  const disc = await discover(config.projectRoots || [], config.discoverySkipDirs || [], { signal });
  ctx.addEvidence('有界目录发现（readdir，不跟随重解析点）', { code: 0, ms: disc.ms }, {
    note: `${disc.roots.length} 个根目录，访问 ${disc.dirsVisited} 个目录，${disc.candidates.length} 个 .git 标记，拒绝访问 ${disc.denied}`,
  });
  for (const r of disc.roots) if (!r.exists) ctx.addLimit(`项目根目录不存在，未扫描：${r.path}`);
  if (disc.truncated) ctx.addLimit(`项目发现达到时间预算（${DISCOVERY_BUDGET_MS / 1000} 秒）未完成，仓库列表可能不全`);
  if (disc.denied) ctx.addLimit(`项目发现中有 ${disc.denied} 个目录拒绝访问，其中的仓库未纳入`);
  ctx.addLimit('项目发现是已知根目录下的有界扫描（按各根目录 depth），不是所有磁盘的无限递归搜索');

  // 1. 解析每个候选，按 toplevel 真实路径去重。
  const repos = new Map();            // key: U.norm(真实路径)
  const invalidMarkers = [];
  const merged = [];                  // 候选目录解析到其他（上层）仓库
  const before = new Map();           // key -> 查询前 index 状态
  const addRepo = async (r, fromDir) => {
    const key = U.norm(r.path);
    if (repos.has(key)) {
      if (U.norm(fromDir) !== key) merged.push({ from: fromDir, to: r.path });
      return repos.get(key);
    }
    const repo = blankRepo(r);
    repos.set(key, repo);
    before.set(key, await statIndex(repo.gitDir));
    if (U.norm(fromDir) !== key) merged.push({ from: fromDir, to: r.path });
    return repo;
  };

  ctx.progress(10, `解析 ${disc.candidates.length} 个 .git 标记`);
  await Promise.all(disc.candidates.map(dir => limit(async () => {
    const r = await revParse(dir, gitOpts, stats);
    if (!r.ok) {
      if (isNotRepoError(r.reason)) invalidMarkers.push({ path: dir, reason: await markerReason(dir, r.reason) });
      else {
        const why = `存在 .git 标记，但 Git 查询失败且不能确认该目录不是仓库：${r.reason}`;
        ctx.addError(`git:${dir}`, why);
        ctx.addLimit(`${dir}：${why}；未纳入无效标记，也不能当作正常仓库`);
      }
      return;
    }
    await addRepo(r, dir);
  })));

  // 2. 主 worktree 列出全部 worktree；未被发现的 linked worktree 补进待查列表。
  //    新补入的仓库可能自己又是主仓库，因此逐轮展开到不动点（有轮数上限，未完成时记为缺口）。
  ctx.progress(30, '列出 worktree');
  const roots = (config.projectRoots || [])
    .map(r => { try { return r && r.path ? U.expandPath(r.path) : null; } catch { return null; } })
    .filter(Boolean);
  if (!roots.length) ctx.addLimit('配置里没有可用的项目根目录：worktree list 登记的任何路径都不会被跟随，只列出并记为缺口');
  const expanded = new Set();
  const queued = new Set();
  let frontier = [...repos.values()].filter(r => !r.isLinkedWorktree);
  let rounds = 0;
  while (frontier.length && rounds < WORKTREE_MAX_ROUNDS) {
    rounds++;
    const found = [];
    await Promise.all(frontier.map(repo => limit(async () => {
      expanded.add(U.norm(repo.path));
      const res = await U.git(repo.path, ['worktree', 'list', '--porcelain', '-z'], gitOpts);
      stats.add('worktree list', res);
      if (res.code !== 0) {
        noteRepoError(ctx, repo, `git worktree list 失败：${U.firstLine(res.stderr) || res.error || res.code}`);
        return;
      }
      const list = parseWorktreeList(res.stdout);
      // 只有一项（主 worktree 自己）时留空；有 linked worktree 时按 git worktree list 原样列出（含主 worktree）。
      if (list.length < 2) return;
      for (const [i, wt] of list.entries()) {
        // 有意丢弃 bare 标记：契约（docs/CONTRACT.md §2.5）里的 worktrees 条目没有该字段，
        // 既有测试也断言它不出现；bare 仓库不是工作副本，不能当作可跟随的路径。
        const { bare, ...rest } = wt;
        const trust = worktreeTrust(wt.path, roots);
        if (!trust.ok) {
          // 仓库自述的路径：只列出，不 lstat / realpath / rev-parse / measure，避免向远端发起认证或遍历配置之外目录。
          repo.worktrees.push({ ...rest, exists: null, followed: false });
          ctx.addLimit(`worktree 路径超出配置根目录，未跟随：${wt.path}（${trust.reason}，来自 ${repo.path} 的 git worktree list）`);
          continue;
        }
        const rp = await pathHasReparse(wt.path);
        if (rp.reparse) {
          // 只 lstat 到重解析点本身，不进入目标：本地 junction 也可能指向 UNC。
          repo.worktrees.push({ ...rest, exists: null, followed: false });
          ctx.addLimit(`worktree 路径是重解析点，未跟随：${wt.path}（${rp.at}，来自 ${repo.path} 的 git worktree list）`);
          continue;
        }
        if (rp.missing) {
          const entry = { ...rest, exists: false };
          if (trust.outsideRoots) entry.outsideRoots = true;
          repo.worktrees.push(entry);
          continue;
        }
        wt.exists = true;
        // exists 必须在赋值之后再拷贝，否则落盘的 worktree 条目会丢掉这个字段（保护闸门与报告都用它）。
        const entry = { ...rest, exists: wt.exists };
        if (trust.outsideRoots) {
          // 仍然跟随（保护闸门需要完整清单），但标明它是仓库自述的越界路径，便于复核。
          entry.outsideRoots = true;
          ctx.addLimit(`worktree 超出配置根目录，按仓库自述只读跟随：${wt.path}（来自 ${repo.path} 的 git worktree list）`);
        }
        repo.worktrees.push(entry);
        if (i === 0 || U.norm(wt.path) === U.norm(repo.path)) continue;
        if (wt.exists && !queued.has(U.norm(wt.path))) { queued.add(U.norm(wt.path)); found.push({ path: wt.path, main: repo.path }); }
      }
    })));
    const added = [];
    await Promise.all(found.map(x => limit(async () => {
      const real = (await U.realpathSafe(x.path)) || x.path;
      if (repos.has(U.norm(real))) return;
      const r = await revParse(x.path, gitOpts, stats);
      if (!r.ok) {
        if (isNotRepoError(r.reason)) invalidMarkers.push({ path: x.path, reason: `worktree list 登记的路径 Git 不认：${r.reason}` });
        else {
          ctx.addError(`git:${x.path}`, `worktree list 登记路径查询失败，但不是「不是仓库」：${r.reason}`);
          ctx.addLimit(`${x.path}：worktree 登记路径无法复核（${r.reason}），未纳入无效标记`);
        }
        return;
      }
      const repo = await addRepo(r, r.path);
      if (!repo.isLinkedWorktree && !expanded.has(U.norm(repo.path))) added.push(repo);
    })));
    frontier = added;
  }
  if (frontier.length) {
    ctx.addLimit(`worktree 展开达到 ${WORKTREE_MAX_ROUNDS} 轮上限：${frontier.length} 个由 worktree list 补入的主仓库没有列出过自己的 worktree，其下属 Worktree 未知`);
    for (const repo of frontier) noteRepoError(ctx, repo, `worktree 展开轮数达到上限（${WORKTREE_MAX_ROUNDS} 轮），本仓库的 worktree 列表未采集`);
  }

  // linked worktree 的主 worktree：优先用主仓库 worktree list 的结果，其次由 common dir 推断。
  const mains = [...repos.values()].filter(r => !r.isLinkedWorktree);
  const mainByCommon = new Map(mains.map(m => [U.norm(m.commonDir), m.path]));
  for (const repo of repos.values()) {
    if (!repo.isLinkedWorktree) continue;
    repo.mainWorktree = mainByCommon.get(U.norm(repo.commonDir))
      || (path.basename(repo.commonDir).toLowerCase() === '.git' ? path.dirname(repo.commonDir) : null);
  }

  // 3. 逐仓库查询 status / stash；linked worktree 测实际占用。
  const all = [...repos.values()];
  let done = 0;
  const statusFailed = new Set();
  ctx.progress(40, `查询 ${all.length} 个仓库状态`);
  await Promise.all(all.map(repo => limit(async () => {
    if (!(await inspectRepo(repo, gitOpts, stats, ctx))) statusFailed.add(repo);
    if (repo.isLinkedWorktree) {
      try {
        const m = await measure(repo.path, { timeBudgetMs: WORKTREE_MEASURE_MS, signal });
        repo.allocatedBytes = m.allocatedBytes;
        if (!m.complete) {
          noteRepoError(ctx, repo, `实际占用测量未完成（${m.truncatedReason || '拒绝访问'}），${m.allocatedBytes} 字节是下界`);
        }
      } catch (e) {
        noteRepoError(ctx, repo, `实际占用测量失败：${U.firstLine(e && e.message) || String(e)}`);
      }
    }
    const b = before.get(U.norm(repo.path));
    const a = await statIndex(repo.gitDir);
    repo.indexUnchanged = b && a ? (b.size === a.size && b.mtimeMs === a.mtimeMs) : null;
    done++;
    if (done % 10 === 0) ctx.progress(40 + Math.round((done / all.length) * 55), `已查询 ${done}/${all.length}`);
  })));

  const out = all.sort((a, b) => a.path.localeCompare(b.path));

  // 证据：按命令汇总，避免每个仓库一条。命令串用 util 的真实只读前缀生成，不手写常量副本；
  // 聚合项没有「一次真实退出码」，exitCode 记 null，成功/失败数写在 note。
  const cmdBase = `git ${U.GIT_READONLY_ARGS.join(' ')} -C <repo>`;
  const ev = (name, command, extraNote) => {
    const s = stats.get(name);
    if (!s.ok && !s.fail) return;
    const note = `成功 ${s.ok} / 失败 ${s.fail}${extraNote ? `；${extraNote}` : ''}`;
    ctx.addEvidence(`git ${name}`, { code: null, ms: s.ms }, { command: `${cmdBase} ${command}`, note });
  };
  ev('rev-parse', 'rev-parse --path-format=absolute --show-toplevel --absolute-git-dir --git-common-dir');
  ev('worktree list', 'worktree list --porcelain -z');
  ev('status', 'status --porcelain=v2 --branch -z --untracked-files=normal',
    'status 还会按仓库追加 -c filter.<驱动>.clean= / .process= / .required=false 中和项（见 filter 证据）');
  ev('stash', 'rev-parse --verify --quiet refs/stash; rev-list --walk-reflogs --count refs/stash');
  const withIndex = out.filter(r => r.indexUnchanged !== null);
  const changed = withIndex.filter(r => r.indexUnchanged === false);
  ctx.addEvidence('查询前后 index 大小与修改时间比对', { code: null, ms: null }, {
    note: `有既存 index 的 ${withIndex.length} 个仓库中 ${changed.length} 个发生变化`,
  });
  if (changed.length) {
    ctx.addLimit(`${changed.length} 个仓库查询前后 index 有变化（可能是其他程序同时在写），见各仓库 indexUnchanged`);
  }
  if (statusFailed.size) {
    ctx.addLimit(`${statusFailed.size} 个仓库 git status 失败：trackedChanges/untrackedEntries/conflicts/dirty 记为 null（状态未知），不计入 dirty 也不计入 clean`);
  }
  const unfollowed = out.reduce((n, r) => n + (r.worktrees || []).filter(w => w && w.followed === false).length, 0);
  if (unfollowed) {
    ctx.addLimit(`${unfollowed} 个 worktree 登记路径形态不可信（UNC、\\\\?\\ 前缀或非本地盘符路径），只列出并标 followed:false：未跟随、未测量；本地越界路径仍只读跟随并标 outsideRoots`);
  }
  if (merged.length) {
    const list = merged.map(m => `${m.from} -> ${m.to}`).join('；');
    ctx.log(`去重：${list}`);
    ctx.addEvidence('候选目录解析到上层仓库（按 toplevel 去重）', { code: 0, ms: null }, { note: list });
  }
  ctx.addLimit('ahead/behind 相对本地缓存的上游引用，本次未执行 fetch，不代表远端当前状态');
  ctx.addLimit('未跟踪条目采用 Git normal 模式，目录可能计为一个条目，不是逐文件总数');
  if (stats.filters && stats.filters.size) {
    const names = [...stats.filters].join('、');
    ctx.addEvidence('git status 前中和 filter 驱动（不执行仓库/全局配置的外部 clean/process 命令）', { code: 0, ms: null }, { note: names });
    ctx.addLimit(`为保持只读，git status 中和了 filter 驱动（${names}）；使用这些 filter 的文件（如 Git LFS）可能被误报为有改动`);
  }

  const okRepos = out.filter(r => !statusFailed.has(r));
  const summary = {
    total: out.length,
    dirty: okRepos.filter(r => r.dirty).length,
    clean: okRepos.filter(r => !r.dirty).length,
    // status 失败的仓库既不算 dirty 也不算 clean，必须单列，否则 total = dirty + clean 会骗人。
    unchecked: out.length - okRepos.length,
    linkedWorktrees: out.filter(r => r.isLinkedWorktree).length,
    linkedDirty: out.filter(r => r.isLinkedWorktree && r.dirty).length,
    conflicts: out.filter(r => r.conflicts > 0).length,
    aheadOfUpstream: out.filter(r => r.ahead > 0).length,
  };
  ctx.progress(100, `完成：${summary.total} 个仓库，${summary.dirty} 个有改动`);

  return {
    roots: disc.roots,
    discovery: { dirsVisited: disc.dirsVisited, ms: disc.ms, truncated: disc.truncated, denied: disc.denied },
    repos: out,
    invalidMarkers: invalidMarkers.sort((a, b) => a.path.localeCompare(b.path)),
    summary,
  };
}

module.exports = { id: 'git', run, discover, parseStatusV2, parseWorktreeList, stashCount, makeStats, worktreeTrust, pathHasReparse };
