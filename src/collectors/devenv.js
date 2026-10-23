'use strict';
// 开发环境：Git / Node / Python / 包管理器 / WSL / Docker 的入口与版本。
// 只执行 --version、py -0p、uv python list --offline、wsl.exe --list --verbose 这类查询；不执行 pip，不启动 WSL 发行版。

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { ps } = require('../core/ps');
const U = require('../util');
const H = require('./_sys-helpers');

const TOOL_DEFS = [
  { id: 'git', name: 'Git', how: 'exec' },
  { id: 'go', name: 'Go', how: 'exec' },
  { id: 'cargo', name: 'Cargo', how: 'exec' },
  { id: 'cargo-cache', name: 'cargo-cache', how: 'exec' },
  { id: 'node', name: 'Node.js', how: 'exec' },
  { id: 'python', name: 'Python', how: 'exec' },
  { id: 'npm', name: 'npm', how: 'package', pkgNames: ['npm'] },
  { id: 'pnpm', name: 'pnpm', how: 'package', pkgNames: ['pnpm', '@pnpm/exe'] },
  { id: 'uv', name: 'uv', how: 'exec' },
  { id: 'corepack', name: 'Corepack', how: 'package', pkgNames: ['corepack'] },
  { id: 'winget', name: 'winget', how: 'winget' },
  { id: 'scoop', name: 'Scoop', how: 'scoop' },
  { id: 'choco', name: 'Chocolatey', how: 'choco' },
  { id: 'wsl', name: 'WSL', how: 'wsl' },
  { id: 'docker', name: 'Docker', how: 'docker' },
];
const COMMAND_NAMES = [...TOOL_DEFS.map(t => t.id), 'py'];
const EXEC_TIMEOUT_MS = 20000;
const NPM_WALK = { maxDepth: 6, budgetMs: 10000, maxDirs: 20000 };

// 环境变量大小写无关读取（Windows 上 PATH/Path、systemroot/SystemRoot 都可能出现）。
function envGet(env, name) {
  const key = Object.keys(env || {}).find(k => k.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

const PS_DEVENV = H.PS_STEP_FRAME + ps('collect-devenv').replace('__NAMES__', COMMAND_NAMES.map(H.psQuote).join(', '));

// ---------- 纯函数：解析 ----------

const EXEC_EXT = /\.(exe|cmd|bat|com)$/i;
const pickPrimary = paths => paths.find(p => EXEC_EXT.test(p)) || paths[0] || null;
const isStoreAlias = p => /\\microsoft\\windowsapps\\[^\\]+$/i.test(String(p || ''));
const keyOf = p => path.normalize(String(p)).replace(/[\\/]+$/, '').toLowerCase();

function shortVersion(s) {
  const full = U.matchVersion(s);
  if (full) return full;
  const m = U.stripAnsi(s).match(/\d+\.\d+/);
  return m ? m[0] : null;
}

/** py -0p：" -V:3.14 *   C:\...\python.exe" 或旧格式 " -3.11-64 *  C:\..."。 */
function parsePyList(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*-(?:V:)?(\S+)\s+(?:\*\s+)?([A-Za-z]:\\.+?)\s*$/.exec(line);
    if (!m) continue;
    out.push({ version: shortVersion(m[1]), path: m[2], source: 'py-launcher', isDefault: /\s\*\s/.test(line) });
  }
  return out;
}

/** uv python list：每行 "<key> <path>[ -> <target>]"，key 形如 cpython-3.11.9-windows-x86_64-none。 */
function parseUvList(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*(\S+)\s+([A-Za-z]:\\.+?)(?:\s+->\s+.+)?\s*$/.exec(line);
    if (!m) continue;
    // 通用 VERSION_RE 会把 "-windows-x86" 也吞进去，这里只取 x.y.z 及预发布后缀
    const v = /(\d+\.\d+\.\d+(?:(?:a|b|rc)\d+)?)/.exec(m[1]);
    out.push({ version: v ? v[1] : null, path: m[2], source: 'uv' });
  }
  return out;
}

/** 合并去重（按路径，忽略大小写）；保留首次发现的来源，版本取更精确的一个。 */
function mergePythons(...lists) {
  const map = new Map();
  const precision = v => (v ? String(v).split('.').length : 0);
  for (const list of lists) {
    for (const p of H.arr(list)) {
      if (!p || !p.path) continue;
      const k = keyOf(p.path);
      const cur = map.get(k);
      if (!cur) { map.set(k, { version: p.version || null, path: p.path, source: p.source }); continue; }
      if (precision(p.version) > precision(cur.version)) cur.version = p.version;
    }
  }
  return [...map.values()];
}

/** wsl.exe --list --verbose；名称前的 * 表示默认发行版。 */
function parseWslList(text) {
  const distros = [];
  const lines = String(text || '').replace(/\u0000/g, '').split(/\r?\n/).map(l => l.replace(/\s+$/, ''));
  for (const raw of lines) {
    if (!raw.trim()) continue;
    const isDefault = /^\s*\*/.test(raw);
    const tokens = raw.replace(/^\s*\*?\s*/, '').split(/\s+/);
    if (tokens.length < 3) continue;
    const verTok = tokens[tokens.length - 1];
    if (!/^\d+$/.test(verTok)) continue;   // 表头（NAME STATE VERSION）或说明文字
    distros.push({
      name: tokens.slice(0, tokens.length - 2).join(' '),
      state: tokens[tokens.length - 2],
      version: Number(verTok),
      isDefault,
    });
  }
  return distros;
}

/** 从 .cmd 包装器里提取 %~dp0 / %dp0% 相对路径，解析成绝对路径。 */
function shimTargets(text, shimDir) {
  const out = [];
  for (const m of String(text || '').matchAll(/%(?:~dp0|dp0%)\\?([^"%\r\n*]+)/gi)) {
    const rel = m[1].trim();
    if (rel) out.push(path.resolve(shimDir, rel));
  }
  return out;
}

/** 路径中最后一个 node_modules 后面的包目录（含 @scope）。 */
function packageRoot(p) {
  const parts = path.normalize(String(p)).split(/[\\/]+/);
  const i = parts.map(s => s.toLowerCase()).lastIndexOf('node_modules');
  if (i < 0 || i + 1 >= parts.length) return null;
  const n = parts[i + 1].startsWith('@') ? 3 : 2;
  if (i + n > parts.length) return null;
  return parts.slice(0, i + n).join(path.sep);
}

async function readPackage(dir) {
  const pkg = await U.readJson(path.join(dir, 'package.json'));
  if (!pkg || typeof pkg !== 'object' || !pkg.version) return null;
  return { name: String(pkg.name || ''), version: String(pkg.version), dir };
}

/** 只读包装器前 64 KiB：包装器可能被误放成巨大文件，不能整份读进内存。 */
async function readBoundedText(file, maxBytes = 65536) {
  let fh = null;
  try {
    fh = await fsp.open(file, 'r');
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch { return ''; }
  finally { if (fh) await fh.close().catch(() => {}); }
}

/** 从 .cmd 包装器定位 node_modules/<pkg>/package.json；找不到时看包装器同目录的 node_modules。 */
async function packageFromShim(shimPath, pkgNames) {
  const text = await readBoundedText(shimPath);
  const dir = path.dirname(shimPath);
  const roots = [];
  for (const t of shimTargets(text, dir)) {
    const r = packageRoot(t);
    if (r && !roots.some(x => keyOf(x) === keyOf(r))) roots.push(r);
  }
  for (const n of pkgNames) roots.push(path.join(dir, 'node_modules', ...n.split('/')));
  for (const r of roots) {
    const pkg = await readPackage(r);
    if (pkg && pkgNames.includes(pkg.name)) return { ...pkg, shimText: text };
  }
  return { shimText: text, name: null, version: null, dir: null };
}

/**
 * 有界查找 node_modules/npm：不跟随 junction/symlink 下钻（pnpm 全局目录大量链接到 store），
 * 但 node_modules 下名为 npm 的链接本身要记下来（pnpm 正是用 junction 指向 store 里的 npm）。
 */
async function findNpmDirs(root, opts = {}) {
  const { maxDepth = NPM_WALK.maxDepth, budgetMs = NPM_WALK.budgetMs, maxDirs = NPM_WALK.maxDirs, aborted = () => false } = opts;
  const t0 = Date.now();
  const stats = { dirsVisited: 0, denied: 0, reparseSkipped: 0, truncated: false, aborted: false, ms: 0 };
  const found = [];
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length) {
    if (aborted()) { stats.truncated = true; stats.aborted = true; break; }
    if (Date.now() - t0 > budgetMs || stats.dirsVisited >= maxDirs) { stats.truncated = true; break; }
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (e) {
      if (e && e.code !== 'ENOENT' && e.code !== 'ENOTDIR') stats.denied++;
      continue;
    }
    stats.dirsVisited++;
    const inNodeModules = path.basename(dir).toLowerCase() === 'node_modules';
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (inNodeModules && e.name.toLowerCase() === 'npm') { found.push(full); continue; }
      if (e.isSymbolicLink()) { stats.reparseSkipped++; continue; }
      if (e.isDirectory() && depth < maxDepth && e.name !== '.bin') stack.push({ dir: full, depth: depth + 1 });
    }
  }
  stats.ms = Date.now() - t0;
  found.sort((a, b) => a.localeCompare(b));
  return { found, stats };
}

/** 读取 npm 副本并按真实路径去重（多个 pnpm 全局项目常链接到同一份 store）。 */
async function collectNpmCopies(dirs) {
  const out = [];
  const seen = new Set();
  for (const d of dirs) {
    const pkg = await readPackage(d);
    if (!pkg || pkg.name !== 'npm') continue;
    const real = (await U.realpathSafe(d)) || d;
    const k = keyOf(real);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ version: pkg.version, path: d });
  }
  return out;
}

async function findChildCI(dir, name) {
  try {
    const hit = (await fsp.readdir(dir)).find(n => n.toLowerCase() === name.toLowerCase());
    return hit ? path.join(dir, hit) : null;
  } catch { return null; }
}

async function subdirs(dir) {
  try {
    return (await fsp.readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => path.join(dir, e.name));
  } catch { return []; }
}

function envDirs(env = process.env) {
  const local = envGet(env, 'LOCALAPPDATA') || path.join(envGet(env, 'USERPROFILE') || '', 'AppData', 'Local');
  return {
    local,
    roaming: envGet(env, 'APPDATA') || path.join(envGet(env, 'USERPROFILE') || '', 'AppData', 'Roaming'),
    programFiles: envGet(env, 'ProgramFiles') || 'C:\\Program Files',
    programFilesX86: envGet(env, 'ProgramFiles(x86)') || 'C:\\Program Files (x86)',
    systemRoot: envGet(env, 'SystemRoot') || envGet(env, 'windir') || 'C:\\Windows',
    programData: envGet(env, 'ProgramData') || 'C:\\ProgramData',
    userProfile: envGet(env, 'USERPROFILE') || '',
    pnpmHome: envGet(env, 'PNPM_HOME') || path.join(local, 'pnpm'),
    codex: path.join(local, 'OpenAI', 'Codex'),
  };
}

/**
 * PATH 上的开发工具只允许从已知安装基执行 .exe。devenv 和 agents 一样会跑外部程序，
 * 不能因为“版本查询”就把 PATH 前置目录里的任意 exe 当作可信入口。
 */
function toolBases(env = process.env) {
  const d = envDirs(env);
  return [...new Set([
    d.programFiles, d.programFilesX86, d.systemRoot,
    path.join(d.local, 'Programs'), path.join(d.local, 'Python'),
    path.join(d.local, 'Microsoft', 'WindowsApps'), path.join(d.local, 'pnpm'),
    path.join(d.local, 'OpenAI', 'Codex'),
    path.join(d.roaming, 'npm'), path.join(d.roaming, 'uv'),
    path.join(d.userProfile, '.local', 'bin'), path.join(d.userProfile, '.codex'),
    path.join(d.userProfile, '.volta'), path.join(d.userProfile, '.bun'),
    path.join(d.userProfile, '.deno'), path.join(d.userProfile, '.cargo', 'bin'),
  ].filter(Boolean))];
}
function isDotDirUnder(home, p) {
  if (!home) return false;
  const rel = path.relative(home, p);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return false;
  const first = rel.split(/[\\/]+/).filter(Boolean)[0] || '';
  return first.length > 1 && first.startsWith('.') && first !== '..';
}
async function toolTrust(file, env = process.env) {
  const abs = path.resolve(String(file || ''));
  if (!/^[A-Za-z]:\\/.test(abs)) return { ok: false, reason: '不是本地盘符绝对路径' };
  if (!/\.exe$/i.test(abs)) return { ok: false, reason: '只执行 .exe（脚本/无扩展名入口不执行）' };
  const d = envDirs(env);
  const bases = toolBases(env);
  const inBase = bases.some(b => U.isInside(b, abs));
  const inDot = isDotDirUnder(d.userProfile, abs);
  if (!inBase && !inDot) return { ok: false, reason: '入口不在已知安装基（Program Files/SystemRoot/AppData 程序与语言目录/用户点目录）' };
  const st = await fsp.lstat(abs).catch(() => null);
  if (!st || !st.isFile()) return { ok: false, reason: '入口不存在或不是普通文件' };
  if (st.isSymbolicLink() && !/\\microsoft\\windowsapps\\/i.test(abs)) return { ok: false, reason: '入口是重解析点，拒绝执行' };
  const real = await U.realpathSafe(abs);
  if (!real || !/^[A-Za-z]:\\/.test(real)) return { ok: false, reason: '真实路径不是本地盘符路径' };
  if (!bases.some(b => U.isInside(b, real)) && !isDotDirUnder(d.userProfile, real)) {
    return { ok: false, reason: '真实路径落在已知安装基之外' };
  }
  return { ok: true, path: abs, real };
}

function nodeSource(p, d) {
  const inside = base => base && U.isInside(base, p);
  if (inside(path.join(d.programFiles, 'nodejs'))) return 'system';
  if (inside(d.pnpmHome) || inside(path.join(d.local, 'pnpm'))) return 'pnpm';
  if (inside(path.join(d.codex, 'runtimes'))) return 'codex-runtime';
  if (inside(d.codex)) return 'codex';
  return 'path';
}

/** Node 运行时候选：PATH 上的 node.exe、pnpm 管理的 node、Codex 自带 node。 */
async function nodeCandidates(pathNodes, d) {
  const list = [];
  for (const p of pathNodes) if (/\.exe$/i.test(p)) list.push(p);
  const homes = [];
  for (const h of [d.pnpmHome, path.join(d.local, 'pnpm')]) if (!homes.some(x => keyOf(x) === keyOf(h))) homes.push(h);
  for (const h of homes) {
    const bin = await findChildCI(path.join(h, 'bin'), 'node.exe');
    if (bin) list.push(bin);
    for (const v of await subdirs(path.join(h, 'nodejs'))) {
      const n = await findChildCI(v, 'node.exe');
      if (n) list.push(n);
    }
  }
  for (const b of await subdirs(path.join(d.codex, 'bin'))) {
    const n = await findChildCI(b, 'node.exe');
    if (n) list.push(n);
  }
  for (const kind of await subdirs(path.join(d.codex, 'runtimes'))) {
    for (const ver of await subdirs(kind)) {
      const n = await findChildCI(path.join(ver, 'bin'), 'node.exe');
      if (n) list.push(n);
    }
  }
  const out = [];
  const seen = new Set();
  for (const p of list) {
    const real = (await U.realpathSafe(p)) || p;
    const k = keyOf(real);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ path: p, source: nodeSource(p, d) });
  }
  return out;
}

/** PowerShell 失败时的兜底：按本进程 PATH + PATHEXT 自行解析（异步 stat，不阻塞事件循环；结果与旧的同步版一致）。 */
async function resolveOnPath(name, env = process.env) {
  const dirs = String(envGet(env, 'PATH') || '').split(';').map(s => s.trim())
    .filter(s => /^[A-Za-z]:\\/.test(s));
  const exts = String(envGet(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const out = [];
  for (const dir of dirs) {
    for (const ext of ['', ...exts]) {
      const p = path.join(dir, name + ext.toLowerCase());
      try {
        if ((await fsp.stat(p)).isFile() && !out.some(x => keyOf(x) === keyOf(p))) out.push(p);
      } catch { /* 该扩展名不存在，试下一个 */ }
    }
  }
  return out;
}

// ---------- 采集 ----------

function execEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  // 避免用户的 NODE_OPTIONS（如 --require）在查询版本时预加载脚本
  delete env.NODE_OPTIONS;
  return env;
}

async function execQuery(file, args, ctx, opts = {}) {
  const trust = await toolTrust(file);
  if (!trust.ok) {
    const res = { code: -1, stdout: '', stderr: '', error: `入口来源未验证：${trust.reason}`, timedOut: false, truncated: false, ms: 0 };
    ctx.addLimit(`${opts.label || path.basename(file)} 未执行：${trust.reason}`);
    ctx.addEvidence(opts.label || `${path.basename(file)} ${args.join(' ')}`, res, {
      command: `"${file}" ${args.join(' ')}`, note: '只读巡检不执行来源未验证的入口',
    });
    return res;
  }
  const runOpts = { timeoutMs: EXEC_TIMEOUT_MS, cwd: await execCwd(), env: execEnv(opts.env), signal: ctx.signal };
  let res;
  try {
    res = /\.(cmd|bat)$/i.test(file) ? await U.runShim(file, args, runOpts) : await U.run(file, args, runOpts);
  } catch (e) {
    res = { code: -1, stdout: '', stderr: '', error: e.message, timedOut: false, truncated: false, ms: 0 };
  }
  ctx.addEvidence(opts.label || `${path.basename(file)} ${args.join(' ')}`, res, { command: `"${file}" ${args.join(' ')}` });
  return res;
}

// 第三方 CLI 可能在当前目录留下缓存、日志或首次运行配置：cwd 必须是工具自己的 .tmp，
// 不能是巡检仓库根（agents 采集器同样如此），否则「只读巡检」会污染被检仓库。
let execCwdPromise = null;
function execCwd() {
  if (!execCwdPromise) {
    execCwdPromise = fsp.mkdir(U.DIRS.tmp, { recursive: true })
      .then(() => U.DIRS.tmp)
      .catch(() => undefined);   // 建不出来就退回默认 cwd，不让版本查询整体失败
  }
  return execCwdPromise;
}

function baseTool(def, allPaths) {
  const p = pickPrimary(allPaths);
  return { id: def.id, name: def.name, found: !!p, path: p, allPaths, version: null, versionSource: null, exitCode: null, note: null };
}

function applyExec(tool, res, { prefix = null } = {}) {
  tool.exitCode = res.code;
  const v = res.code === 0 ? U.matchVersion(res.stdout) || U.matchVersion(res.stderr) : null;
  if (v) { tool.version = v; tool.versionSource = 'exec'; }
  else tool.note = [prefix, `版本查询失败（exit ${res.code}${res.error ? `，${res.error}` : ''}）`].filter(Boolean).join('；');
}

async function run(ctx) {
  const d = envDirs();
  const limit = U.pLimit(4);

  ctx.progress(5, '解析 PATH 上的开发工具');
  const pr = await U.pwshJson(PS_DEVENV, { timeoutMs: 90000, signal: ctx.signal });
  ctx.addEvidence('开发工具入口解析（单次 pwsh）', pr.res, {
    command: 'pwsh -NoProfile: Get-Command <name> -All -CommandType Application（按注册表 Machine+User PATH）; Get-AppxPackage; Get-Service com.docker.service',
    note: pr.ok ? 'PATH 按注册表 Machine+User 组合解析，与新开终端一致' : pr.error,
  });
  const raw = pr.ok ? pr.data : {};
  if (pr.ok) {
    H.recordSteps(ctx, raw.steps, 'devenv/');
    for (const s of H.arr(raw.steps)) if (!s.ok) ctx.addError(s.name, s.error);
  } else {
    ctx.addError('pwsh', pr.error);
  }
  const steps = H.stepMap(raw);
  const commandsOk = pr.ok && steps.get('commands') && steps.get('commands').ok;
  if (!commandsOk) ctx.addLimit('Get-Command 解析失败，入口改按本工具进程的 PATH 解析，可能与新开终端不同');
  if (pr.ok && steps.get('path') && !steps.get('path').ok) ctx.addLimit('未能读取注册表 PATH，入口按本工具进程的 PATH 解析');
  if (!(pr.ok && steps.get('appx') && steps.get('appx').ok)) ctx.addLimit('未能读取 App Installer / WSL 的 Appx 包版本');
  if (!(pr.ok && steps.get('docker') && steps.get('docker').ok)) ctx.addLimit('Docker 服务与安装登记未能查询，Docker 结论只基于 PATH 和目录');
  if (!(pr.ok && steps.get('choco') && steps.get('choco').ok)) ctx.addLimit('Chocolatey 安装目录未能查询，结论只基于 PATH');
  if (pr.ok && Number(raw.pathSkipped) > 0) {
    ctx.addLimit(`注册表 PATH 中 ${Number(raw.pathSkipped)} 个条目不是本地盘符路径，未传给 Get-Command 与版本查询（避免访问网络路径）`);
  }
  if (pr.ok) {
    const cmdErrs = raw.commandErrors && typeof raw.commandErrors === 'object' ? Object.entries(raw.commandErrors) : [];
    if (cmdErrs.length) {
      ctx.addLimit(`${cmdErrs.length} 个命令入口无法用 Get-Command 解析（${cmdErrs.slice(0, 3).map(([n, e]) => `${n}：${String(e).slice(0, 60)}`).join('；')}${cmdErrs.length > 3 ? ' 等' : ''}），对应工具结论未知`);
    }
    const dk = raw.docker || {};
    if (dk.serviceError) ctx.addLimit(`Docker 服务状态无法读取：${String(dk.serviceError).slice(0, 120)}`);
    if (H.arr(dk.childErrors).length) ctx.addLimit(`${H.arr(dk.childErrors).length} 个卸载登记根无法读取，Docker 安装登记可能不全`);
  }

  // 入口路径预先一次性解析（resolveOnPath 现在是异步的，避免在 Map 构造里同步 stat）。
  const pathsByName = new Map();
  await Promise.all([...new Set([...COMMAND_NAMES, 'python'])].map(async name => {
    pathsByName.set(name, commandsOk ? H.arr(raw.commands && raw.commands[name]).map(String) : await resolveOnPath(name));
  }));
  const allPathsOf = name => pathsByName.get(name) || [];
  const appx = raw.appx || {};
  // Lxss 登记三态：ok（读到，可能为空）/ missing（键确实不存在）/ unknown（整步失败或 pwsh 失败）。
  const lxssStep = steps.get('lxss');
  const lxssState = !pr.ok || !lxssStep || !lxssStep.ok ? 'unknown'
    : (raw.lxss && typeof raw.lxss === 'object' && !Array.isArray(raw.lxss) ? (raw.lxss.state === 'missing' ? 'missing' : 'ok') : 'ok');
  const lxss = (() => {
    const v = raw.lxss;
    if (Array.isArray(v)) return v;
    if (v && typeof v === 'object') return H.arr(v.items);
    return [];
  })();
  const lxssDenied = H.arr(raw.lxss && raw.lxss.denied).map(String);
  const tools = new Map(TOOL_DEFS.map(def => [def.id, baseTool(def, allPathsOf(def.id))]));
  const jobs = [];

  // exec 类（TOOL_DEFS 的 how:'exec'）：git / node / python / uv
  for (const def of TOOL_DEFS.filter(x => x.how === 'exec')) {
    const t = tools.get(def.id);
    if (!t.found) continue;
    if (def.id === 'python' && isStoreAlias(t.path)) { t.note = 'PATH 首个 python 是 Microsoft Store 应用执行别名（占位），未执行'; continue; }
    jobs.push(limit(async () => applyExec(t, await execQuery(t.path, ['--version'], ctx, { label: `devenv/${def.id} --version` }))));
  }
  // 其余 how（winget / scoop / choco / wsl / docker）各有专属数据源（Appx、目录、注册表、wsl.exe），
  // 由下面按 id 写的专块处理；package 类走 package.json 兜底。这样 how 真正参与分派，不再是装饰值。

  // package.json 类：npm / pnpm / corepack
  for (const def of TOOL_DEFS.filter(x => x.how === 'package')) {
    const t = tools.get(def.id);
    if (!t.found) continue;
    if (/\.exe$/i.test(t.path)) {
      jobs.push(limit(async () => applyExec(t, await execQuery(t.path, ['--version'], ctx, { label: `devenv/${def.id} --version` }))));
      continue;
    }
    jobs.push((async () => {
      const pkg = await packageFromShim(t.path, def.pkgNames);
      if (pkg.version) {
        t.version = pkg.version;
        t.versionSource = 'package.json';
        t.note = `包元数据 ${path.join(pkg.dir, 'package.json')}`;
      } else {
        t.note = '未能从包装器定位 package.json';
      }
      // nodejs 自带的 npm.cmd 会优先转用全局前缀（默认 %APPDATA%\npm）下的 npm
      if (def.id === 'npm' && /NPM_PREFIX_NPM_CLI_JS/.test(pkg.shimText || '')) {
        const prefixNpm = await readPackage(path.join(d.roaming, 'npm', 'node_modules', 'npm'));
        if (prefixNpm && prefixNpm.name === 'npm') {
          t.version = prefixNpm.version;
          t.versionSource = 'package.json';
          t.note = `npm.cmd 优先使用全局前缀下的 npm：${path.join(prefixNpm.dir, 'package.json')}`;
        }
      }
      ctx.addEvidence(`devenv/${def.id} package.json`, null, { command: `读取 ${t.path} 指向的 package.json`, note: t.note });
    })());
  }

  // winget：命令入口 + App Installer 包版本
  {
    const t = tools.get('winget');
    if (t.found) {
      jobs.push(limit(async () => {
        const res = await execQuery(t.path, ['--version'], ctx, { label: 'devenv/winget --version' });
        t.exitCode = res.code;
        const execVer = res.code === 0 ? U.matchVersion(res.stdout) : null;
        if (appx.appInstaller) {
          t.version = appx.appInstaller;
          t.versionSource = 'appx';
          t.note = execVer ? `winget --version 返回 ${execVer}` : `winget --version 失败（exit ${res.code}）`;
        } else if (execVer) {
          t.version = execVer;
          t.versionSource = 'exec';
        } else {
          t.note = `winget --version 失败（exit ${res.code}）`;
        }
      }));
    } else if (appx.appInstaller) {
      t.note = `PATH 上没有 winget，但 App Installer 包已安装（${appx.appInstaller}）`;
    }
  }

  // scoop：PATH、%USERPROFILE%\scoop、SCOOP / SCOOP_GLOBAL、ProgramData\scoop
  {
    const t = tools.get('scoop');
    const dirs = [envGet(process.env, 'SCOOP'), path.join(d.userProfile, 'scoop'), envGet(process.env, 'SCOOP_GLOBAL'), path.join(d.programData, 'scoop')].filter(Boolean);
    const existing = [];
    for (const x of dirs) if (await U.exists(x)) existing.push(x);
    if (!t.found && existing.length) { t.found = true; t.path = existing[0]; }
    t.note = `已查 PATH、${dirs.join('、')}；${existing.length ? `存在：${existing.join('、')}` : '均未发现'}`;
  }

  // choco：PATH、ChocolateyInstall、ProgramData\chocolatey；版本取 choco.exe 文件版本（不执行）
  {
    const t = tools.get('choco');
    const c = raw.choco || {};
    if (!t.found && (c.exeExists || c.rootExists)) { t.found = true; t.path = c.exeExists ? c.exe : c.root; }
    if (c.version) { t.version = String(c.version); t.versionSource = 'file-version'; }
    t.note = `已查 PATH、${c.root || path.join(d.programData, 'chocolatey')}${t.found ? '' : '；均未发现'}`;
  }

  // WSL：只列发行版，不启动
  const wsl = { installed: false, distros: [] };
  {
    const t = tools.get('wsl');
    if (appx.wsl) { t.version = appx.wsl; t.versionSource = 'appx'; }
    if (t.found) {
      const sysRoot = envGet(process.env, 'SystemRoot') || 'C:\\Windows';
      const exe = t.allPaths.find(p => U.isInside(sysRoot, p) && /\.exe$/i.test(p)) || t.path;
      jobs.push(limit(async () => {
        const res = await execQuery(exe, ['--list', '--verbose'], ctx, { label: 'devenv/wsl.exe --list --verbose', env: { WSL_UTF8: '1' } });
        t.exitCode = res.code;
        wsl.distros = res.code === 0 ? parseWslList(res.stdout) : [];
        wsl.installed = res.code === 0 || !!appx.wsl;
        // 发行版数据目录（ext4.vhdx 所在）来自注册表登记，供保护闸门使用
        for (const dd of wsl.distros) {
          const reg = lxss.find(x => x && String(x.name).toLowerCase() === String(dd.name).toLowerCase());
          dd.basePath = reg && reg.basePath ? reg.basePath.replace(/^\\\\\?\\/, '') : null;
        }
        const def = wsl.distros.find(x => x.isDefault);
        t.note = res.code === 0
          ? `发行版 ${wsl.distros.length} 个${def ? `，默认 ${def.name}（${def.state}，WSL${def.version}）` : ''}；未启动任何发行版`
          : `wsl.exe --list --verbose 失败（exit ${res.code}）：${H.truncate(U.firstLine(res.stdout || res.stderr), 120)}`;
      }));
    } else {
      wsl.installed = !!appx.wsl;
    }
  }

  // Docker：PATH、安装目录、服务、卸载登记、数据目录
  const docker = { found: false, checked: [] };
  {
    const t = tools.get('docker');
    const dk = raw.docker || {};
    const dirChecks = [
      path.join(d.programFiles, 'Docker'),
      path.join(d.local, 'Docker'),
      path.join(d.roaming, 'Docker'),
      path.join(d.programData, 'DockerDesktop'),
    ];
    const hitDirs = [];
    for (const x of dirChecks) if (await U.exists(x)) hitDirs.push(x);
    docker.checked = ['PATH（docker）', ...dirChecks, '服务 com.docker.service', '卸载登记 Docker Desktop（HKLM / HKLM WOW6432Node / HKCU）'];
    const evidence = [
      t.found ? `PATH：${t.path}` : null,
      ...hitDirs.map(x => `目录：${x}`),
      dk.service ? `服务 com.docker.service：${dk.service}` : null,
      ...H.arr(dk.uninstall).map(x => `卸载登记：${x}`),
    ].filter(Boolean);
    docker.found = evidence.length > 0;
    if (!t.found && docker.found) { t.found = true; t.path = hitDirs[0] || null; }
    t.note = docker.found ? evidence.join('；') : '已查位置均未发现 Windows 侧 Docker';
    if (t.path && /\.exe$/i.test(t.path)) {
      jobs.push(limit(async () => applyExec(t, await execQuery(t.path, ['--version'], ctx, { label: 'devenv/docker --version' }), { prefix: t.note })));
    }
  }

  // Python：py -0p + uv python list（离线、只读）+ PATH 上的 python.exe
  let pyList = [];
  let uvList = [];
  {
    const py = allPathsOf('py').filter(p => /\.exe$/i.test(p) && !isStoreAlias(p))[0];
    if (py) jobs.push(limit(async () => {
      const res = await execQuery(py, ['-0p'], ctx, { label: 'devenv/py -0p' });
      if (res.code === 0) pyList = parsePyList(res.stdout);
    }));
    const uv = tools.get('uv');
    if (uv.found && /\.exe$/i.test(uv.path)) jobs.push(limit(async () => {
      const res = await execQuery(uv.path, ['python', 'list', '--only-installed', '--offline'], ctx, { label: 'devenv/uv python list --only-installed --offline' });
      if (res.code === 0) uvList = parseUvList(res.stdout);
    }));
  }

  // Node 运行时
  const nodeRuntimes = [];
  jobs.push((async () => {
    const cands = await nodeCandidates(allPathsOf('node'), d);
    await Promise.all(cands.map(c => limit(async () => {
      const res = await execQuery(c.path, ['--version'], ctx, { label: `devenv/node --version (${c.source})` });
      const v = res.code === 0 ? U.matchVersion(res.stdout) : null;
      nodeRuntimes.push({ version: v, path: c.path, source: c.source, _ok: !!v });
    })));
  })());

  // npm 副本
  let npmCopies = [];
  jobs.push((async () => {
    const direct = [
      path.join(d.programFiles, 'nodejs', 'node_modules', 'npm'),
      path.join(d.roaming, 'npm', 'node_modules', 'npm'),
    ];
    const walkRoot = path.join(d.pnpmHome, 'global');
    const w = await findNpmDirs(walkRoot, { aborted: ctx.aborted });
    ctx.addEvidence('devenv/npm 副本有界扫描', { ms: w.stats.ms }, {
      command: `fs.readdir ${walkRoot}（深度 ${NPM_WALK.maxDepth}，不跟随链接）`,
      note: `访问 ${w.stats.dirsVisited} 个目录，跳过链接 ${w.stats.reparseSkipped} 个，拒绝 ${w.stats.denied} 个${w.stats.truncated ? '，未完成' : ''}`,
    });
    if (w.stats.truncated) {
      ctx.addLimit(w.stats.aborted
        ? `巡检被取消：pnpm 全局目录扫描未完成，npm 副本列表只是下界（${walkRoot}）`
        : `pnpm 全局目录扫描达到时间/数量上限，npm 副本列表只是下界（${walkRoot}）`);
    }
    if (w.stats.denied) ctx.addLimit(`pnpm 全局目录有 ${w.stats.denied} 个子目录拒绝访问，npm 副本可能不全`);
    npmCopies = await collectNpmCopies([...direct, ...w.found]);
  })());

  ctx.progress(30, '查询版本、Python 列表、WSL 与 npm 副本');
  await Promise.all(jobs);

  // Lxss 与 wsl.exe 清单的对照只能在 job 全部结束后判定（distros 由 wsl.exe 那条 job 填充）。
  // distrosUnconfirmed 是给保护闸门用的显式字段：true 表示「可能存在发行版数据目录（ext4.vhdx）但本机没确认到路径」，
  // 闸门据此对 WSL 相关目标失败关闭，绝不能因为 basePath 为 null 就当「没有需要保护的 WSL 数据」。
  {
    const listed = wsl.distros.length;
    const withBase = wsl.distros.filter(x => x && x.basePath).length;
    const lxssBases = lxss.map(x => x && x.basePath).filter(Boolean).map(p => U.norm(String(p).replace(/^\\\\\?\\/, '')));
    // wsl.exe 可能失败/返回空清单，而 HKCU\Lxss 仍登记着发行版数据目录；这种「有登记但没出现在清单里」也算未确认。
    const unmatchedLxss = lxssBases.some(b => !wsl.distros.some(d => d && d.basePath && U.norm(d.basePath) === b));
    wsl.distrosUnconfirmed = lxssState !== 'ok'
      ? (wsl.installed || listed > 0 || lxssBases.length > 0)
      : (withBase < listed || unmatchedLxss || (lxssBases.length > 0 && listed === 0));
    if (lxssState === 'unknown') {
      ctx.addLimit('Lxss 注册表未读到（查询失败或整段 PowerShell 失败），发行版数据目录未知，保护闸门缺少依据');
    } else if (lxssState === 'missing') {
      if (listed || wsl.installed) ctx.addLimit('HKCU 的 Lxss 键不存在，但本机有 WSL 痕迹：发行版数据目录未知，保护闸门缺少依据');
    }
    if (listed && withBase === 0) ctx.addLimit('Lxss 注册表未读到，发行版数据目录未知，保护闸门缺少依据');
    else if (listed && withBase < listed) ctx.addLimit(`${listed - withBase} 个 WSL 发行版没有对应的 Lxss BasePath 登记，其数据目录未纳入保护闸门依据`);
    if (unmatchedLxss) ctx.addLimit('Lxss 登记的发行版数据目录没有全部出现在 wsl.exe 清单中（wsl.exe 可能失败或只列出部分），保护闸门按未确认处理');
    if (lxssDenied.length) ctx.addLimit(`Lxss 登记中有 ${lxssDenied.length} 项读取失败（${H.truncate(lxssDenied.join('、'), 200)}），对应发行版的数据目录未知`);
  }

  // PATH 上的 python.exe；py/uv 没给版本的再单独 --version（Store 别名不执行）
  const pathPythons = allPathsOf('python').filter(p => /(^|\\)python\.exe$/i.test(p)).map(p => ({ version: null, path: p, source: 'path' }));
  const pythons = mergePythons(pyList, uvList, pathPythons);
  ctx.progress(80, '补查 Python 版本');
  await Promise.all(pythons.filter(p => !p.version && !isStoreAlias(p.path)).map(p => limit(async () => {
    const res = await execQuery(p.path, ['--version'], ctx, { label: 'devenv/python --version (path)' });
    if (res.code === 0) p.version = U.matchVersion(res.stdout) || U.matchVersion(res.stderr);
  })));

  // node --version 失败的，用文件版本兜底。prelude 里 $ErrorActionPreference='Stop'，
  // 必须逐项 try/catch：一份 node.exe 消失或没权限时只让那一份拿不到版本，其余副本照常输出。
  const failedNodes = nodeRuntimes.filter(n => !n._ok);
  if (failedNodes.length) {
    const script = `$items = @(${failedNodes.map(n => H.psQuote(n.path)).join(', ')})
$list = [System.Collections.Generic.List[object]]::new()
foreach ($p in $items) {
  try {
    $v = (Get-Item -LiteralPath $p -ErrorAction Stop).VersionInfo.ProductVersion
    $list.Add([ordered]@{ path = $p; version = [string]$v; error = $null })
  } catch {
    $list.Add([ordered]@{ path = $p; version = $null; error = $_.Exception.GetType().Name })
  }
}
$list | ConvertTo-Json -Depth 4 -Compress`;
    const fr = await U.pwshJson(script, { timeoutMs: 30000, signal: ctx.signal });
    ctx.addEvidence('devenv/node 文件版本兜底', fr.res, { command: 'Get-Item <node.exe>.VersionInfo.ProductVersion（逐项 try/catch）', note: fr.ok ? null : fr.error });
    const rows = fr.ok ? H.arr(fr.data) : [];
    let missing = 0;
    for (const n of failedNodes) {
      const r = rows.find(x => x && keyOf(x.path) === keyOf(n.path));
      if (r && r.version) { n.version = U.matchVersion(r.version) || String(r.version); continue; }
      missing++;
    }
    if (!fr.ok) ctx.addError('node 文件版本兜底', fr.error);
    if (missing) {
      ctx.addLimit(`${missing} 个 Node 副本既没跑通 --version 也取不到文件版本（路径消失、无权限或 pwsh 失败），其版本记为未知，不是「未安装」`);
    }
  }
  const sourceOrder = ['system', 'path', 'pnpm', 'codex', 'codex-runtime'];
  nodeRuntimes.sort((a, b) => sourceOrder.indexOf(a.source) - sourceOrder.indexOf(b.source) || a.path.localeCompare(b.path));

  ctx.addLimit('未启动 WSL 发行版，未检查 WSL 内部（包括其中是否装有 Docker）');
  ctx.addLimit('未执行 pip，未检查各 Python 环境内的包');
  ctx.progress(100, `工具 ${[...tools.values()].filter(t => t.found).length}/${tools.size} 个已发现`);

  return {
    tools: [...tools.values()],
    pythons: pythons.map(p => ({ version: p.version || null, path: p.path, source: p.source })),
    nodeRuntimes: nodeRuntimes.map(n => ({ version: n.version || null, path: n.path, source: n.source })),
    npmCopies,
    wsl,
    docker,
  };
}

module.exports = {
  id: 'devenv', run,
  parsePyList, parseUvList, mergePythons, parseWslList, shimTargets, packageRoot, packageFromShim,
  findNpmDirs, collectNpmCopies, nodeSource, pickPrimary, isStoreAlias, resolveOnPath,
  toolBases, toolTrust,
  PS_DEVENV, TOOL_DEFS,
};
