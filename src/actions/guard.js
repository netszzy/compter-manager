'use strict';
// 保护闸门：任何变更前对目标路径做最后一道判断，并提供占用进程、目录内运行进程、包管理器忙碌检测。
// 原则：拿不准就拒绝；拒绝时给出中文原因。进程命令行只在 PowerShell 进程内匹配，永不返回或落盘。

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const U = require('../util');
const RULES = require('../rules');
const { PRIORITY_EXT } = require('./_measure');

// 只有这两类可以由动作定义按目标显式放行（例如 E:\.pnpm-store 深度为 1；本工具自己的隔离区位于受保护目录内）。
const BYPASSABLE = new Set(['shallow', 'protected']);

class GuardError extends Error {
  constructor(target, kind, reason) {
    super(`拒绝修改 ${target}：${reason}`);
    this.code = 'GUARD_REJECTED';
    this.kind = kind;
    this.reason = reason;
    this.target = target;
  }
}

const envPath = name => {
  const key = Object.keys(process.env).find(k => k.toLowerCase() === name.toLowerCase());
  return key ? process.env[key] : null;
};

function systemDirs() {
  const list = ['SystemRoot', 'windir', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData']
    .map(envPath).filter(Boolean);
  const drive = envPath('SystemDrive') || 'C:';
  list.push(`${drive}\\Windows`, `${drive}\\Program Files`, `${drive}\\Program Files (x86)`, `${drive}\\ProgramData`,
    `${drive}\\Users\\Default`, `${drive}\\Users\\Public`);
  return [...new Set(list.map(p => path.resolve(p)))];
}

function homeDirs() {
  return [...new Set([os.homedir(), envPath('USERPROFILE')].filter(Boolean).map(p => path.resolve(p)))];
}

// 用户目录下这些目录本身一旦被改名/删除，影响面等同用户目录根（其内部的具体子目录不受此条限制）。
function wellKnownExact() {
  const out = [];
  for (const h of homeDirs()) {
    out.push(path.join(h, 'AppData', 'Local'), path.join(h, 'AppData', 'Roaming'), path.join(h, 'AppData', 'LocalLow'));
  }
  for (const name of ['LOCALAPPDATA', 'APPDATA']) {
    const base = envPath(name);
    if (!base) continue;
    out.push(base);
    if (name === 'LOCALAPPDATA') {
      for (const sub of ['Programs', 'Temp', 'Microsoft', 'Packages', 'pnpm']) out.push(path.join(base, sub));
    } else {
      out.push(path.join(base, 'npm'), path.join(base, 'Microsoft'));
    }
  }
  return out;
}

const depthOf = p => path.resolve(p).slice(3).split(/[\\/]+/).filter(Boolean).length;

function repoList(scan) {
  const d = scan && scan.sections && scan.sections.git && scan.sections.git.data;
  return d && Array.isArray(d.repos) ? d : null;
}

/** 静态规则（不访问磁盘）。返回全部命中 [{kind, reason}]，调用方逐条判断能否放行。 */
function staticCheck(p, { config, scan }) {
  const np = path.resolve(p);
  const hits = [];
  const hit = (kind, reason, extra) => hits.push({ kind, reason, ...(extra || {}) });
  if (/^[A-Za-z]:\\?$/.test(np)) hit('root', '这是盘符根目录');
  if (/^[A-Za-z]:\\(\$recycle\.bin|system volume information)(\\|$)/i.test(np)) hit('system', '这是回收站或系统卷信息目录');
  for (const h of homeDirs()) {
    if (U.norm(np) === U.norm(h)) hit('home', '这是用户目录根');
    else if (U.norm(path.dirname(np)) === U.norm(h)) hit('home', '这是用户目录下的一级目录');
  }
  for (const w of wellKnownExact()) {
    if (U.norm(np) === U.norm(w)) hit('home', '这是用户配置/程序的公共根目录');
  }
  for (const s of systemDirs()) {
    if (U.isInside(s, np)) hit('system', `位于系统目录 ${s} 内`);
    else if (U.isInside(np, s)) hit('system', `包含系统目录 ${s}`);
  }
  const pathSegs = np.split(/[\\/]+/).map(s => s.toLowerCase());
  if (pathSegs.includes('.git')) hit('git', '路径位于 .git 目录内', { atMarker: pathSegs[pathSegs.length - 1] === '.git' });
  const exceptions = ((config && config.protectedPathExceptions) || []).map(U.expandPath);
  for (const raw of (config && config.protectedPaths) || []) {
    const prot = U.expandPath(raw);
    if (U.isInside(prot, np)) {
      if (!exceptions.some(e => U.isInside(e, np))) hit('protected', `位于受保护路径 ${prot} 内`);
    } else if (U.isInside(np, prot)) {
      hit('protected', `包含受保护路径 ${prot}`);
    }
  }
  // WSL 发行版数据目录（ext4.vhdx）以注册表登记为准，不依赖配置里写死的路径
  const wsl = scan && scan.sections && scan.sections.devenv && scan.sections.devenv.data && scan.sections.devenv.data.wsl;
  const wslDistros = (wsl && wsl.distros) || [];
  for (const dd of wslDistros) {
    if (!dd || !dd.basePath) continue;
    if (U.isInside(dd.basePath, np) || U.isInside(np, dd.basePath)) hit('protected', `涉及 WSL 发行版 ${dd.name} 的数据目录 ${dd.basePath}`);
  }
  // 注册表读不出 BasePath 时上面那条保护等于不存在（lxss 步骤失败会被折叠成空清单），所以显式拦住 WSL 形态路径。
  if (wsl && (wsl.distrosUnconfirmed === true || wslDistros.some(d => d && !d.basePath))) {
    if (/\\wsl|\.vhdx$/i.test(np)) hit('wslUnconfirmed', `WSL 发行版数据目录未能确认（Lxss 登记未读到），涉及 WSL 形态的路径一律不动：${np}`);
  }
  const git = repoList(scan);
  if (git) {
    for (const r of git.repos) {
      if (!r || !r.path) continue;
      if (U.norm(np) === U.norm(r.path)) {
        if (r.dirty) hit('repo', `这是有未提交改动的仓库/Worktree（巡检：已跟踪改动 ${r.trackedChanges}，未跟踪 ${r.untrackedEntries}）`);
        else hit('git', '这是 Git 工作树根');
      } else if (U.isInside(np, r.path)) {
        hit('repo', `包含${r.dirty ? '有改动的' : ''}仓库/Worktree ${r.path}`);
      }
      for (const g of [r.gitDir, r.commonDir]) {
        if (g && U.isInside(g, np)) hit('git', `位于仓库 ${r.path} 的 Git 目录内`);
      }
      for (const w of r.worktrees || []) {
        if (w && w.path && U.isInside(np, w.path)) hit('repo', `包含 Worktree ${w.path}`);
      }
    }
    for (const m of git.invalidMarkers || []) {
      if (m && m.path && (U.isInside(np, m.path) || U.isInside(m.path, np))) {
        hits.push({ kind: 'git', reason: `涉及 Git 不认的 .git 标记 ${m.path}（不修复、不清理）`, marker: m.path });
      }
    }
  }
  const depth = depthOf(np);
  if (depth < 3) hit('shallow', `路径层级只有 ${depth} 级（至少需要 3 级）`);
  // 规则层的通用否决（包数据根 / scoop current / Steam 库根 / 密钥存储）：kind 不可被 allow 豁免。
  for (const v of RULES.ruleVetoes(np)) hits.push(v);
  return hits;
}

/** 解析真实路径；目标不存在时解析最近的已存在祖先再拼回剩余部分。 */
async function realOf(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (let i = 0; i < 64; i++) {
    try {
      const real = await fsp.realpath(cur);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
  return null;
}

/**
 * 变更前的最后一道判断。通过时返回 {path, realPath}，否则抛 GuardError。
 * @param {string} target
 * @param {{config?:object, scan?:object, git?:Function, allow?:string[]}} opts
 */
async function assertMutable(target, opts = {}) {
  const { config = null, scan = null, git = U.git, allow = [] } = opts;
  if (typeof target !== 'string' || !target.trim()) throw new GuardError(String(target), 'invalid', '路径为空');
  if (!/^[A-Za-z]:[\\/]/.test(target)) throw new GuardError(target, 'invalid', '只接受本地盘符绝对路径（不接受相对路径或网络路径）');
  const given = path.resolve(target);
  const real = await realOf(given);
  const allowed = new Set((allow || []).filter(k => BYPASSABLE.has(k)));
  for (const cand of [...new Set([given, real].filter(Boolean))]) {
    const bad = staticCheck(cand, { config, scan }).find(h => !allowed.has(h.kind));
    if (bad) throw new GuardError(target, bad.kind, cand === given ? bad.reason : `真实路径 ${cand} ${bad.reason}`);
  }
  const probe = real || given;
  let st = null;
  try { st = await fsp.lstat(probe); } catch { /* 不存在：静态规则已足够 */ }
  if (st && st.isDirectory()) {
    let hasGit = false;
    try { hasGit = !!(await fsp.lstat(path.join(probe, '.git'))); } catch { /* 无 .git */ }
    if (hasGit) throw new GuardError(target, 'git', '目录内含 .git（是仓库或 Worktree）');
    let res = null;
    try { res = await git(probe, ['rev-parse', '--show-toplevel']); } catch { /* git 不可用时依赖上面的 .git 检查 */ }
    const top = res && res.code === 0 ? String(res.stdout || '').trim() : '';
    if (top && U.norm(top.replace(/\//g, '\\')) === U.norm(probe)) {
      throw new GuardError(target, 'git', '它本身是 Git 工作树根');
    }
  }
  return { path: given, realPath: real || given };
}

// ---------- 无效 .git 标记的专用闸门 ----------

/** 从 dir 的上一级起向上找 .git（文件或目录）。返回第一个命中的目录，没有返回 null。 */
async function ancestorWithGit(dir) {
  let cur = path.dirname(path.resolve(dir));
  for (let i = 0; i < 64; i++) {
    try { await fsp.lstat(path.join(cur, '.git')); return cur; } catch { /* 没有 */ }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return null;
}

/**
 * 只供 git.quarantine-marker 使用：目标必须恰好是「巡检登记为 Git 不认」的 <目录>\.git。
 * 通用闸门对 .git 一律拒绝，这里只放行这一个标记本身，其余规则（盘根、用户目录、系统、受保护、仓库）照常生效；
 * 浅路径规则不适用（只改名标记，目录内容不动）；
 * 另外要求：路径上没有 junction、上层目录都没有 .git（否则改名会把文件暴露给外层仓库）、现场 Git 仍不认。
 * 回滚时（rollback=true）标记应当不存在，巡检登记不再要求（隔离后的巡检里它已消失）。
 */
async function assertInvalidGitMarker(target, opts = {}) {
  const { config = null, scan = null, git = U.git, rollback = false } = opts;
  if (typeof target !== 'string' || !/^[A-Za-z]:[\\/]/.test(target)) throw new GuardError(String(target), 'invalid', '只接受本地盘符绝对路径');
  const given = path.resolve(target);
  if (path.basename(given).toLowerCase() !== '.git') throw new GuardError(target, 'invalid', '只接受名为 .git 的标记');
  const dir = path.dirname(given);
  if (dir.split(/[\\/]+/).some(seg => seg.toLowerCase() === '.git')) throw new GuardError(target, 'git', '标记位于另一个 .git 目录内');
  const real = await realOf(dir);
  if (!real || U.norm(real) !== U.norm(dir)) throw new GuardError(target, 'link', `所在目录经过 junction/symlink（真实路径 ${real || '未知'}），拒绝`);
  const bad = staticCheck(given, { config, scan }).find(h => {
    // 浅路径规则防的是整目录搬动；这里只改名标记本身、目录内容不动，所以不按层级拦（盘根、用户目录、系统、受保护照常拦）
    if (h.kind === 'shallow') return false;
    if (h.kind !== 'git') return true;
    if (h.marker && U.norm(h.marker) === U.norm(dir)) return false; // 就是这个标记本身
    return !h.atMarker; // 末段 .git 就是目标本身；上层 .git 段已在上面拒绝（不再靠中文理由文本判定）
  });
  if (bad) throw new GuardError(target, bad.kind, bad.reason);
  const up = await ancestorWithGit(dir);
  if (up) throw new GuardError(target, 'git', `上层目录 ${up} 有 .git，改名会让这些文件出现在外层仓库里`);
  let st = null;
  try { st = await fsp.lstat(given); } catch { /* 不存在 */ }
  if (rollback) {
    if (st) throw new GuardError(target, 'git', '原位置已经出现新的 .git，拒绝覆盖');
    return { path: given, realPath: given };
  }
  const listed = (repoList(scan) || { invalidMarkers: [] }).invalidMarkers || [];
  if (!listed.some(m => m && m.path && U.norm(m.path) === U.norm(dir))) throw new GuardError(target, 'git', '最新巡检没有把它登记为 Git 不认的标记');
  if (!st) throw new GuardError(target, 'invalid', '标记已不存在');
  if (st.isSymbolicLink()) throw new GuardError(target, 'link', '标记本身是重解析点，拒绝');
  let res = null;
  try { res = await git(dir, ['rev-parse', '--show-toplevel']); } catch { /* git 不可用 */ }
  if (!res) throw new GuardError(target, 'git', '无法用 Git 复核（git 不可用），拒绝');
  if (res.code === 0) throw new GuardError(target, 'git', `现场 Git 已能识别（toplevel ${String(res.stdout || '').trim()}），不再是无效标记`);
  return { path: given, realPath: given };
}

// ---------- Restart Manager：查文件占用 ----------

const RM_SCRIPT = String.raw`
$files = @([Console]::In.ReadToEnd() | ConvertFrom-Json) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }
if (-not ('CmRestartManager' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class CmRestartManager {
  [StructLayout(LayoutKind.Sequential)]
  public struct RM_UNIQUE_PROCESS { public int dwProcessId; public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
    public int ApplicationType; public uint AppStatus; public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)] public bool bRestartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint h, int flags, System.Text.StringBuilder key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint h);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint h, uint nFiles, string[] files, uint nApps, RM_UNIQUE_PROCESS[] apps, uint nSvc, string[] svcs);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint h, out uint needed, ref uint count, [In, Out] RM_PROCESS_INFO[] info, ref uint reasons);
  public static int[] Find(string[] files) {
    uint h; var key = new System.Text.StringBuilder(64);
    int rc = RmStartSession(out h, 0, key);
    if (rc != 0) throw new Exception("RmStartSession " + rc);
    try {
      rc = RmRegisterResources(h, (uint)files.Length, files, 0, null, 0, null);
      if (rc != 0) throw new Exception("RmRegisterResources " + rc);
      uint needed = 0, count = 0, reasons = 0;
      RM_PROCESS_INFO[] info = null;
      for (int i = 0; i < 5; i++) {
        rc = RmGetList(h, out needed, ref count, info, ref reasons);
        if (rc == 0) break;
        if (rc != 234) throw new Exception("RmGetList " + rc);
        count = needed; info = new RM_PROCESS_INFO[needed];
      }
      if (rc != 0) throw new Exception("RmGetList " + rc);
      var list = new List<int>();
      for (int i = 0; i < count; i++) list.Add(info[i].Process.dwProcessId);
      return list.ToArray();
    } finally { RmEndSession(h); }
  }
}
'@
}
$pids = @()
if ($files.Count -gt 0) { $pids = @([CmRestartManager]::Find([string[]]$files)) }
$lockers = @($pids | Sort-Object -Unique | ForEach-Object {
  $p = Get-Process -Id $_ -ErrorAction SilentlyContinue
  [pscustomobject]@{ pid = [int]$_; name = $(if ($p) { $p.ProcessName } else { $null }) }
})
[pscustomobject]@{ lockers = $lockers; checked = $files.Count } | ConvertTo-Json -Depth 4 -Compress
`;

const MAX_LOCK_FILES = 500;

function pickLockSample(files) {
  const list = [...new Set((files || []).filter(f => typeof f === 'string' && f))];
  if (list.length <= MAX_LOCK_FILES) return { files: list, sampled: false, total: list.length };
  const prio = list.filter(f => PRIORITY_EXT.has(path.extname(f).toLowerCase()));
  const other = list.filter(f => !PRIORITY_EXT.has(path.extname(f).toLowerCase()));
  return { files: prio.concat(other).slice(0, MAX_LOCK_FILES), sampled: true, total: list.length };
}

/**
 * 用 Restart Manager 查哪些进程占用这些文件。
 * @returns {Promise<{ok:boolean, conclusive:boolean, sampled:boolean, lockers:{pid:number,name:string|null}[], checked:number, total:number, note:string|null, error:string|null}>}
 */
async function findLockers(files, opts = {}) {
  const pwshJson = opts.pwshJson || U.pwshJson;
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? Math.max(0, opts.timeoutMs) : 120000;
  const pick = pickLockSample(files);
  const note = pick.sampled
    ? `文件 ${pick.total} 个，超过上限 ${MAX_LOCK_FILES}，已按 .exe/.dll/.node/.pdb 优先抽样检查`
    : null;
  if (!pick.files.length) return { ok: true, conclusive: true, lockers: [], checked: 0, total: 0, sampled: false, note, error: null };
  const r = await pwshJson(RM_SCRIPT, { input: JSON.stringify(pick.files), timeoutMs });
  if (!r.ok || !r.data) {
    return { ok: false, conclusive: false, lockers: [], checked: 0, total: pick.total, sampled: pick.sampled, note, error: r.error || '查询失败' };
  }
  const lockers = (Array.isArray(r.data.lockers) ? r.data.lockers : [])
    .filter(l => l && Number.isInteger(l.pid))
    .map(l => ({ pid: l.pid, name: l.name || null }));
  // 抽样只查了优先级最高的 500 个文件：结论对未检查的部分不成立，conclusive 标给调用方按「未定」处理。
  return { ok: true, conclusive: !pick.sampled, lockers, checked: r.data.checked || pick.files.length, total: pick.total, sampled: pick.sampled, note, error: null };
}

// ---------- 可执行路径位于目录内的进程 ----------

const PROC_SCRIPT = String.raw`
$list = @(Get-CimInstance Win32_Process -Property ProcessId,Name,ExecutablePath | ForEach-Object {
  [pscustomobject]@{ pid = [int]$_.ProcessId; name = $_.Name; exe = $_.ExecutablePath }
})
[pscustomobject]@{ processes = $list; self = $PID } | ConvertTo-Json -Depth 4 -Compress
`;

/**
 * @param {string|string[]} dirs
 * @returns {Promise<{ok:boolean, conclusive:boolean, processes:{pid:number,name:string,exePath:string}[], unknownExe:number, error:string|null}>}
 */
async function processesUnder(dirs, opts = {}) {
  const pwshJson = opts.pwshJson || U.pwshJson;
  const list = (Array.isArray(dirs) ? dirs : [dirs]).filter(Boolean);
  const bases = [];
  for (const d of list) {
    bases.push(path.resolve(d));
    const real = await U.realpathSafe(d);
    if (real) bases.push(real);
  }
  const r = await pwshJson(PROC_SCRIPT, { timeoutMs: 60000 });
  if (!r.ok || !r.data) return { ok: false, conclusive: false, processes: [], unknownExe: 0, error: r.error || '查询失败' };
  const all = Array.isArray(r.data.processes) ? r.data.processes : [];
  const processes = all
    .filter(p => p && p.exe && p.pid !== r.data.self && bases.some(b => U.isInside(b, p.exe)))
    .map(p => ({ pid: p.pid, name: p.name, exePath: p.exe }));
  const unknownExe = all.filter(p => p && !p.exe).length;
  // 提权进程的程序路径普通用户读不到，它们可能正从目标目录运行：conclusive=false 让调用方按「未定」处理，
  // 而不是把"看不见"当成"没有进程在运行"。
  return { ok: true, conclusive: unknownExe === 0, processes, unknownExe, error: null };
}

// ---------- 命令行引用了某个目录的进程（例如正在 serve 这个项目的 node） ----------

// 命令行只在 PowerShell 进程内做匹配，返回值只有 pid 与进程名，绝不落盘。针对路径经环境变量传入，
// 本脚本自身走 EncodedCommand，命令行里不含这些路径，不会误报自己。
const REF_SCRIPT = String.raw`
$needles = @((ConvertFrom-Json $env:CM_NEEDLES) | ForEach-Object { "$_".ToLowerInvariant() })
$hits = [System.Collections.Generic.List[object]]::new()
foreach ($p in @(Get-CimInstance Win32_Process -Property ProcessId, Name, CommandLine)) {
  if ($p.ProcessId -eq $PID -or -not $p.CommandLine) { continue }
  $c = $p.CommandLine.ToLowerInvariant().Replace('/', '\')
  foreach ($n in $needles) { if ($n -and $c.Contains($n)) { $hits.Add([ordered]@{ pid = [int]$p.ProcessId; name = "$($p.Name)" }); break } }
}
[ordered]@{ hits = $hits } | ConvertTo-Json -Depth 4 -Compress
`;

/**
 * 命令行里出现了这些路径的进程（排除本工具自身）。只返回 pid 与进程名。
 * @returns {Promise<{ok:boolean, processes:{pid:number,name:string}[], error:string|null}>}
 */
async function processesReferencing(dirs, opts = {}) {
  const pwshJson = opts.pwshJson || U.pwshJson;
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? Math.max(0, opts.timeoutMs) : 60000;
  const needles = [...new Set((Array.isArray(dirs) ? dirs : [dirs]).filter(Boolean)
    .map(d => path.resolve(d).replace(/[\\/]+$/, '').toLowerCase()))];
  if (!needles.length) return { ok: true, processes: [], error: null };
  const r = await pwshJson(REF_SCRIPT, { timeoutMs, env: { ...process.env, CM_NEEDLES: JSON.stringify(needles) } });
  if (!r.ok || !r.data) return { ok: false, processes: [], error: r.error || '查询失败' };
  const hits = Array.isArray(r.data.hits) ? r.data.hits : (r.data.hits ? [r.data.hits] : []);
  const processes = hits.filter(p => p && p.pid !== process.pid).map(p => ({ pid: p.pid, name: p.name }));
  return { ok: true, processes, error: null };
}

// ---------- 包管理器是否正在运行 ----------

// 规则只在 PowerShell 进程里对命令行做匹配，返回值只有 pid 与进程名。
const BUSY_RULES = {
  npm: "($n -eq 'node.exe' -and $c -match 'npm-cli\\.js')",
  // pnpm 自带的 node.EXE 位于 pnpm\bin，下面跑的多是普通程序，所以只认 pnpm 自身的入口脚本。
  pnpm: "($n -eq 'pnpm.exe') -or ($n -eq 'node.exe' -and $c -match '[\\\\/]pnpm[\\\\/](bin[\\\\/])?pnpm\\.(c|m)?js')",
  pip: "($n -match '^pip[0-9.]*\\.exe$') -or ($n -match '^(python|pythonw|py)[0-9.]*\\.exe$' -and $c -match '-m\\s+pip\\b|[\\\\/]pip[0-9.]*(\\.exe)?[\"\\s]|[\\\\/]pip[\\\\/]__main__')",
  uv: "($n -eq 'uv.exe' -or $n -eq 'uvx.exe' -or $n -eq 'uvw.exe')",
  winget: "($n -eq 'winget.exe' -or $n -eq 'appinstallercli.exe')",
  msiexec: "($n -eq 'consent.exe') -or ($n -eq 'msiexec.exe' -and -not ($c -match '(?i)msiexec(\\.exe)?\"?\\s+/v\\s*$'))",
};

function busyScript(kind) {
  return String.raw`
$selfNode = [int]$env:CM_SELF_PID
$hits = @(Get-CimInstance Win32_Process -Property ProcessId,Name,CommandLine | ForEach-Object {
  $n = ([string]$_.Name).ToLowerInvariant(); $c = [string]$_.CommandLine
  if ($_.ProcessId -ne $PID -and $_.ProcessId -ne $selfNode -and (${BUSY_RULES[kind]})) {
    [pscustomobject]@{ pid = [int]$_.ProcessId; name = $_.Name }
  }
})
[pscustomobject]@{ procs = $hits } | ConvertTo-Json -Depth 4 -Compress
`;
}

/**
 * @param {'npm'|'pip'|'uv'|'pnpm'|'winget'|'msiexec'} kind
 * @returns {Promise<{busy:boolean|null, pids:number[], procs:{pid:number,name:string}[], error:string|null}>}
 *   busy=null 表示查询失败（调用方应按「无法确认」处理）。
 */
async function managerBusy(kind, opts = {}) {
  if (!BUSY_RULES[kind]) throw new Error(`未知的包管理器类型：${kind}`);
  const pwshJson = opts.pwshJson || U.pwshJson;
  const r = await pwshJson(busyScript(kind), {
    timeoutMs: 60000,
    env: { ...process.env, CM_SELF_PID: String(process.pid) },
  });
  if (!r.ok || !r.data) return { busy: null, pids: [], procs: [], error: r.error || '查询失败' };
  const procs = (Array.isArray(r.data.procs) ? r.data.procs : []).filter(p => p && Number.isInteger(p.pid));
  return { busy: procs.length > 0, pids: procs.map(p => p.pid), procs, error: null };
}

module.exports = {
  GuardError, assertMutable, assertInvalidGitMarker, ancestorWithGit, staticCheck, realOf, depthOf,
  findLockers, pickLockSample, MAX_LOCK_FILES, processesUnder, processesReferencing, managerBusy, BUSY_RULES,
};
