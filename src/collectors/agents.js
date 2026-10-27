'use strict';
// agents 采集器：CLI Agent 的 PATH 入口、包装器目标、版本与多份安装；extraCommands；Codex 桌面后端；
// 桌面应用；管理工具；PATH 目录。严格只读：只读目录项、包装器文本、package.json、注册表与 Appx 登记，
// 外部命令只有 `--version` 与一次 PowerShell 7 查询。
// --version 之前还有一道来源校验（entryTrust）：入口必须落在已知安装基内，否则不执行、只记缺口——
// PATH 被前置投毒时，"只读巡检"也不该替攻击者执行程序。

const fsp = require('fs').promises;
const os = require('os');
const W = require('path').win32;
const { ps } = require('../core/ps');
const U = require('../util');
const L = require('./_agents-lib');
const { PROCS } = require('./processes/constants.js');

const arr = v => (Array.isArray(v) ? v : []);
const VERSION_TIMEOUT_MS = 20000;
const INVENTORY_TIMEOUT_MS = 90000;
const FS_CONCURRENCY = 8;
const EXEC_CONCURRENCY = 4;
const MAX_PKGS_PER_ROOT = 600;
const MAX_PNPM_GLOBAL_DIRS = 300;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;

const lower = s => String(s || '').toLowerCase();

function envGet(env, name) {
  const key = Object.keys(env || {}).find(k => k.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

function defaultBases(env = process.env) {
  const la = envGet(env, 'LOCALAPPDATA') || W.join(os.homedir(), 'AppData', 'Local');
  const ad = envGet(env, 'APPDATA') || W.join(os.homedir(), 'AppData', 'Roaming');
  const home = envGet(env, 'USERPROFILE') || os.homedir();
  return {
    npm: W.join(ad, 'npm'),
    pnpm: envGet(env, 'PNPM_HOME') || W.join(la, 'pnpm'),
    standalone: [W.join(la, 'Programs', 'OpenAI', 'Codex'), W.join(home, '.codex', 'packages', 'standalone')],
    programs: [W.join(la, 'Programs'), envGet(env, 'ProgramFiles') || 'C:\\Program Files',
      envGet(env, 'ProgramFiles(x86)') || 'C:\\Program Files (x86)'],
    home,
    codexBackends: W.join(la, 'OpenAI', 'Codex', 'bin'),
  };
}

// ---------- 执行入口的来源校验 ----------

/**
 * 本工具唯一会「跑外部程序」的地方是 --version。PATH 被前置投毒一个 claude.cmd 时，
 * 直接执行等于用用户令牌运行任意程序，所以只允许执行落在已知安装基内的入口。
 * 口径与 _agents-lib.detectManager 一致：npm/pnpm 前缀、standalone、Programs 系、Codex 后端目录，
 * 以及用户目录下的点目录（<home>\<.某安装>\…，原生安装位置）。其余一律不执行。
 */
function knownBases(bases) {
  const out = [];
  const push = (label, dir) => { if (typeof dir === 'string' && dir) out.push({ label, dir }); };
  push('npm 全局前缀', bases && bases.npm);
  push('pnpm 前缀', bases && bases.pnpm);
  push('Codex 桌面后端目录', bases && bases.codexBackends);
  for (const dir of (bases && bases.standalone) || []) push('独立安装目录', dir);
  for (const dir of (bases && bases.programs) || []) push('程序安装目录', dir);
  return out;
}

const TRUST_BASIS = 'npm/pnpm 前缀、独立安装、Programs、Codex 后端目录、用户目录点目录';

function trustedPath(p, bases) {
  if (typeof p !== 'string' || !p.trim()) return null;
  for (const b of knownBases(bases)) {
    try { if (U.isInside(b.dir, p)) return b.label; } catch { /* 比不出来的基跳过 */ }
  }
  const home = bases && bases.home;
  if (typeof home === 'string' && home) {
    try {
      if (U.isInside(home, p)) {
        const rel = W.relative(W.normalize(home), W.normalize(p)).replace(/\//g, '\\');
        // 只认 <home>\.点目录\…：第一级目录名必须以字面点开头，否则 home 下任意子目录都会被当成安装基。
        if (/^\.[^\\]*(?:\\|$)/.test(rel)) return '用户目录下的点目录安装';
      }
    } catch { /* 按未命中处理 */ }
  }
  return null;
}

function entryTrust(res, bases) {
  // 实际被执行的是入口本身（shim 会依次执行它转发的每一跳），所以信任必须绑定到实际执行链，
  // 不能因为「包装目标在可信目录」就替一个位于不可信目录的包装器背书。
  if (!res || typeof res.path !== 'string' || !res.path.trim()) return { ok: false, reason: '入口路径无效' };
  const targetTrusted = res.kind === 'wrapper' && res.targetExists === true
    && typeof res.wrapperTarget === 'string' && res.wrapperTarget.trim() && trustedPath(res.wrapperTarget, bases);
  const shimVia = trustedPath(res.path, bases);
  if (!shimVia) {
    // 入口本身不可信就绝不执行它；如果它只是一个转发到可信目标的包装器，
    // 直接执行目标、跳过这层包装器，恶意包装器里的额外命令不会运行。
    if (targetTrusted) return { ok: true, via: '直接执行可信目标（跳过不可信包装器）', execPath: res.wrapperTarget, skippedShim: res.path };
    return { ok: false, reason: `入口 ${res.path} 不在已知安装基（${TRUST_BASIS}）内` };
  }
  for (const hop of Array.isArray(res.wrapperChain) ? res.wrapperChain : []) {
    if (!hop || U.norm(hop) === U.norm(res.path)) continue;
    if (!trustedPath(hop, bases)) return { ok: false, reason: `包装器转发链上的 ${hop} 不在已知安装基（${TRUST_BASIS}）内` };
  }
  if (res.kind === 'wrapper' && res.targetExists === true && typeof res.wrapperTarget === 'string' && res.wrapperTarget.trim() && !targetTrusted) {
    return { ok: false, reason: `包装器目标 ${res.wrapperTarget} 不在已知安装基（${TRUST_BASIS}）内` };
  }
  return { ok: true, via: shimVia, execPath: res.path };
}

// ---------- 真实依赖（仅 run() 使用；测试注入桩） ----------

async function readRegistryEnv(ctx) {
  const script = [
    '$o = [ordered]@{',
    "  machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')",
    "  user = [Environment]::GetEnvironmentVariable('Path', 'User')",
    "  pathext = [Environment]::GetEnvironmentVariable('PATHEXT', 'Machine')",
    "  pathextUser = [Environment]::GetEnvironmentVariable('PATHEXT', 'User')",
    '}',
    '$o | ConvertTo-Json -Compress',
  ].join('\n');
  const r = await U.pwshJson(script, { timeoutMs: 30000, signal: ctx.signal });
  ctx.addEvidence('注册表 PATH / PATHEXT', r.res, { command: "[Environment]::GetEnvironmentVariable('Path', 'Machine' / 'User')" });
  if (!r.ok) return { ok: false, error: r.error };
  const d = r.data || {};
  return { ok: true, machine: d.machine || '', user: d.user || '', pathext: d.pathextUser || d.pathext || '' };
}

// 一次 pwsh 拿全卸载项、Appx 列表、exe 文件版本、快捷方式目标、启动文件夹、Get-Command、端口监听。
// 快捷方式只用 CreateShortcut(path) 读属性，从不 Save()。
const INVENTORY_PS = ps('collect-agents-inventory');

async function realInventory(req, ctx) {
  const script = "$in = ConvertFrom-Json -InputObject @'\n" + JSON.stringify(req) + "\n'@\n" + INVENTORY_PS;
  const r = await U.pwshJson(script, { timeoutMs: INVENTORY_TIMEOUT_MS, signal: ctx.signal });
  ctx.addEvidence('卸载项 / Appx / 文件版本 / 快捷方式 / Get-Command / 端口', r.res, {
    command: 'Get-ItemProperty Uninstall\\*; Get-AppxPackage; (Get-Item).VersionInfo; WScript.Shell.CreateShortcut（只读）; Get-Command -All; Get-NetTCPConnection -State Listen',
  });
  return r;
}

function makeRunVersion(ctx, childEnv) {
  return async (res, label) => {
    const opts = { timeoutMs: VERSION_TIMEOUT_MS, env: childEnv, signal: ctx.signal };
    try { await fsp.mkdir(U.DIRS.tmp, { recursive: true }); opts.cwd = U.DIRS.tmp; } catch { /* 用默认 cwd */ }
    let r, command = `"${res.path}" --version`;
    try {
      if (res.ext === '.exe' || res.ext === '.com') r = await U.run(res.path, ['--version'], opts);
      // 无扩展名但内容已确认是二进制（enrich 把 kind 改成 native）的入口，可以直接执行；其余无扩展名入口仍拒绝。
      else if (!res.ext && res.kind === 'native') r = await U.run(res.path, ['--version'], opts);
      else if (res.ext === '.cmd' || res.ext === '.bat') r = await U.runShim(res.path, ['--version'], opts);
      else if (res.ext === '.ps1') {
        command = `& '${res.path}' --version`;
        r = await U.pwsh(`& '${res.path.replace(/'/g, "''")}' --version`, opts);
      } else return { attempted: false, skipReason: `扩展名「${res.ext || '无'}」的入口本工具不执行（无法确定它由哪个解释器接管，交给解释器执行等于跑任意代码）` };
    } catch (e) {
      ctx.addEvidence(label, null, { command, note: e.message });
      return { attempted: true, ok: false, code: null, timedOut: false, error: e.message, version: null };
    }
    ctx.addEvidence(label, r, { command });
    const version = r.code === 0 ? L.extractVersion(r.stdout, r.stderr) : null;
    return {
      attempted: true, ok: r.code === 0 && !!version, code: r.code, timedOut: !!r.timedOut,
      error: r.code === 0 ? null : (r.error || U.firstLine(r.stderr) || U.firstLine(r.stdout) || null), version,
    };
  };
}

// ---------- 包索引（npm / pnpm 全局） ----------

/**
 * 扫一个 node_modules。返回值必须被调用方接住：
 * 'absent' 目录确实不存在、'denied' 读不了（未知，不是「没有包」）、'ok' 正常、'truncated' 达到每根上限（下界）。
 * stats.scopeDenied 记 @scope 子目录列不出来的次数（同样是未知，不能当成「该作用域没有包」）。
 */
const insideAny = (roots, p) => roots.some(r => {
  try { return L.normKey(r) === L.normKey(p) || U.isInside(r, p); } catch { return false; }
});

/**
 * 包索引只接受「真实路径仍在已知安装基内」的目录。
 * node_modules 里的链接可以指向任意目录（甚至是 UNC），跟随它读 package.json 会把外部内容当成
 * 本机全局安装，进而影响重复安装判断与卸载计划；这里在读取前先解析真实路径并失败关闭。
 * allowedRoots 是 npm/pnpm 安装基及其真实路径。
 * @returns {{ok:boolean, real?:string, reason?:string}}
 */
/**
 * 解析路径时先逐段 lstat/readlink，遇到链接只在“目标仍是本地盘符路径”时才继续；
 * 不能先用 realpath：junction 指向 UNC 时 realpath 本身就可能触发 SMB 认证。
 */
async function safeRealPath(p) {
  let cur = W.resolve(p);
  for (let i = 0; i < 8; i++) {
    const rp = await L.pathHasReparse(cur);
    if (rp.missing) return { ok: false, reason: rp.nonlocal ? 'nonlocal' : rp.error ? 'unreadable' : 'missing' };
    if (!rp.reparse) {
      const real = await U.realpathSafe(cur);
      return real ? { ok: true, real } : { ok: false, reason: 'realpath-unconfirmed' };
    }
    let target;
    try { target = await fsp.readlink(rp.at); } catch { return { ok: false, reason: 'link-unreadable' }; }
    const abs = W.isAbsolute(target) ? target : W.resolve(W.dirname(rp.at), target);
    if (!/^[A-Za-z]:[\\/]/.test(abs)) return { ok: false, reason: 'link-nonlocal' };
    const rel = W.relative(rp.at, cur);
    cur = rel ? W.join(abs, rel) : abs;
  }
  return { ok: false, reason: 'link-chain' };
}

async function trustedPackageDir(dir, allowedRoots) {
  let st;
  try { st = await fsp.lstat(dir); } catch (e) {
    return { ok: false, reason: e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? 'missing' : 'unreadable' };
  }
  const link = st.isSymbolicLink();
  if (!link && !st.isDirectory()) return { ok: false, reason: 'not-directory' };
  const resolved = await safeRealPath(dir);
  if (!resolved.ok) return { ok: false, reason: resolved.reason };
  const real = resolved.real;
  if (!/^[A-Za-z]:[\\/]/.test(real)) return { ok: false, reason: 'realpath-unconfirmed' };
  if (!insideAny(allowedRoots, real)) return { ok: false, reason: link ? 'link-outside-bases' : 'dir-outside-bases' };
  return { ok: true, real };
}

/**
 * 扫一个 node_modules。返回值必须被调用方接住：
 * 'absent' 目录确实不存在、'denied' 读不了（未知，不是「没有包」）、'ok' 正常、'truncated' 达到每根上限（下界）。
 * stats.scopeDenied 记 @scope 子目录列不出来的次数（同样是未知，不能当成「该作用域没有包」）。
 * 任何被跟随的目录都必须落在 allowedRoots（npm/pnpm 安装基的真实路径）内。
 */
async function scanNodeModules(nm, meta, out, limitFs, stats = { scopeDenied: 0 }, allowedRoots = []) {
  // 先解析真实路径再碰文件系统：基目录本身可能是指向 UNC 的 junction，直接 lstat/readdir 会触发 SMB。
  const rootResolved = await safeRealPath(nm);
  if (!rootResolved.ok) {
    if (rootResolved.reason === 'missing') return 'absent';
    stats.untrustedRoot = (stats.untrustedRoot || 0) + 1;
    return 'untrusted';
  }
  const rootReal = rootResolved.real;
  if (!/^[A-Za-z]:[\\/]/.test(rootReal) || !insideAny(allowedRoots, rootReal)) {
    stats.untrustedRoot = (stats.untrustedRoot || 0) + 1;
    return 'untrusted';
  }
  let rootSt;
  try { rootSt = await fsp.lstat(rootReal); } catch { return 'denied'; }
  if (!rootSt.isDirectory()) return 'absent';
  let ents;
  try { ents = await fsp.readdir(rootReal, { withFileTypes: true }); } catch (e) {
    return e.code === 'ENOENT' ? 'absent' : 'denied';
  }
  const noteUntrusted = (p, reason) => {
    if (reason === 'missing') return;
    stats.untrusted = (stats.untrusted || 0) + 1;
    stats.untrustedSample = stats.untrustedSample || [];
    if (stats.untrustedSample.length < 3) stats.untrustedSample.push(`${p}（${reason}）`);
  };
  const dirs = [];
  for (const e of ents) {
    if (e.name.startsWith('.') || !(e.isDirectory() || e.isSymbolicLink())) continue;
    const p = W.join(rootReal, e.name);
    if (e.name.startsWith('@')) {
      const scope = await trustedPackageDir(p, allowedRoots);
      if (!scope.ok) { noteUntrusted(p, scope.reason); continue; }
      let sub = [];
      try { sub = await fsp.readdir(p); } catch { stats.scopeDenied++; }
      for (const s of sub) if (!s.startsWith('.')) dirs.push(W.join(p, s));
    } else dirs.push(p);
    if (dirs.length >= MAX_PKGS_PER_ROOT) break;
  }
  await Promise.all(dirs.slice(0, MAX_PKGS_PER_ROOT).map(dir => limitFs(async () => {
    const trust = await trustedPackageDir(dir, allowedRoots);
    if (!trust.ok) { noteUntrusted(dir, trust.reason); return; }
    // package.json 本身是链接时不跟随：链接目标不受包目录真实路径的约束。
    const pj = W.join(dir, 'package.json');
    const pjSt = await fsp.lstat(pj).catch(() => null);
    if (!pjSt || !pjSt.isFile() || pjSt.isSymbolicLink() || pjSt.size > 2 * 1024 * 1024) return;
    const j = await U.readJson(pj);
    if (!j || typeof j.name !== 'string') return;
    // npm 语义：bin 为字符串时，命令名是包名（去掉 scope），不是脚本文件名。
    const bins = typeof j.bin === 'string' ? [j.name.replace(/^@[^/]+\//, '')]
      : (j.bin && typeof j.bin === 'object' ? Object.keys(j.bin) : []);
    out.push({
      name: j.name, version: typeof j.version === 'string' ? j.version : null, bins: bins.map(lower),
      dir, real: trust.real, ...meta,
    });
  })));
  return dirs.length >= MAX_PKGS_PER_ROOT ? 'truncated' : 'ok';
}

async function buildPackageIndex(bases, limitFs, ctx) {
  const out = [];
  const notes = [];
  const scanStats = { scopeDenied: 0 };
  // 安装基的「字面路径 + 真实路径」都算允许范围：基目录本身可以是指向另一本地目录的链接，
  // 但 node_modules 里的包再链接到基外（例如公共目录或 UNC）时不跟随。
  const allowedRoots = [];
  for (const b of [bases && bases.npm, bases && bases.pnpm].filter(Boolean)) {
    allowedRoots.push(b);
    const resolved = await safeRealPath(b);
    if (resolved.ok) allowedRoots.push(resolved.real);
  }
  // 每个调用点都要接住返回状态：'denied'/'truncated'/'untrusted' 都只能记成缺口，不能当成「这里没有包」。
  const scan = async (nm, meta) => {
    const st = await scanNodeModules(nm, meta, out, limitFs, scanStats, allowedRoots);
    if (st === 'denied') notes.push(`${nm} 无法读取，其中的包未纳入`);
    else if (st === 'untrusted') notes.push(`${nm} 的真实路径不在 npm/pnpm 安装基内，整个根未跟随`);
    else if (st === 'truncated') notes.push(`${nm} 的包目录超过 ${MAX_PKGS_PER_ROOT} 个，只收录前 ${MAX_PKGS_PER_ROOT} 个（索引是下界）`);
    return st;
  };
  // npm 全局（默认 prefix）
  await scan(W.join(bases.npm, 'node_modules'), { manager: 'npm', npmPrefix: null });
  // pnpm 管理的 node.exe 所在目录会被 npm 当作全局 prefix：<pnpm>\bin\node_modules（以及旧版 <pnpm>\node_modules）。
  // 这些是 npm 装的（只能用 npm uninstall -g --prefix 移除），不是 pnpm 全局包，按 npm + prefix 记录。
  for (const prefix of [W.join(bases.pnpm, 'bin'), bases.pnpm]) {
    await scan(W.join(prefix, 'node_modules'), { manager: 'npm', npmPrefix: prefix });
  }
  // pnpm 全局：<pnpm>\global\<v>\node_modules（旧布局）与 <pnpm>\global\<v>\<id>\node_modules（pnpm 11 每包隔离）
  const gLexical = W.join(bases.pnpm, 'global');
  const gResolved = await safeRealPath(gLexical);
  let versions = [];
  if (!gResolved.ok) {
    if (gResolved.reason !== 'missing') notes.push(`${gLexical} 的真实路径无法确认（${gResolved.reason}），pnpm 全局包未纳入`);
  } else {
    try { versions = await fsp.readdir(gResolved.real, { withFileTypes: true }); } catch (e) {
      if (e.code !== 'ENOENT') notes.push(`${gLexical} 无法读取，pnpm 全局包未纳入`);
    }
  }
  const g = gResolved.ok ? gResolved.real : gLexical;
  let visited = 0, truncated = false, idDirsDenied = 0;
  for (const v of versions) {
    if (!(v.isDirectory() || v.isSymbolicLink())) continue;
    const vp = W.join(g, v.name);
    const vTrust = await trustedPackageDir(vp, allowedRoots);
    if (!vTrust.ok) {
      scanStats.untrusted = (scanStats.untrusted || 0) + 1;
      scanStats.untrustedSample = scanStats.untrustedSample || [];
      if (scanStats.untrustedSample.length < 3) scanStats.untrustedSample.push(`${vp}（${vTrust.reason}）`);
      continue;
    }
    await scan(W.join(vp, 'node_modules'), { manager: 'pnpm', npmPrefix: null });
    let ids = [];
    try { ids = await fsp.readdir(vp, { withFileTypes: true }); } catch { idDirsDenied++; continue; }
    // 实目录在前、哈希别名链接在后，去重时保留可读的实目录路径
    ids = ids.filter(e => e.name !== 'node_modules' && (e.isDirectory() || e.isSymbolicLink()))
      .sort((a, b) => Number(a.isSymbolicLink()) - Number(b.isSymbolicLink()) || a.name.localeCompare(b.name));
    const seenReal = new Set();
    for (const id of ids) {
      if (visited >= MAX_PNPM_GLOBAL_DIRS) { truncated = true; break; }
      const idPath = W.join(vp, id.name);
      const idTrust = await trustedPackageDir(idPath, allowedRoots);
      if (!idTrust.ok) {
        scanStats.untrusted = (scanStats.untrusted || 0) + 1;
        scanStats.untrustedSample = scanStats.untrustedSample || [];
        if (scanStats.untrustedSample.length < 3) scanStats.untrustedSample.push(`${idPath}（${idTrust.reason}）`);
        continue;
      }
      // pnpm 11 的哈希名符号链接指向同级实目录，同一实目录只扫一次
      const real = L.normKey(idTrust.real);
      if (seenReal.has(real)) continue;
      seenReal.add(real);
      visited++;
      await scan(W.join(idPath, 'node_modules'), { manager: 'pnpm', npmPrefix: null });
    }
  }
  if (truncated) notes.push(`pnpm 全局目录超过 ${MAX_PNPM_GLOBAL_DIRS} 个，只检查了前 ${MAX_PNPM_GLOBAL_DIRS} 个（结果为下界）`);
  if (idDirsDenied) notes.push(`${idDirsDenied} 个 pnpm 全局版本目录列不出子项，其中的包未纳入`);
  if (scanStats.scopeDenied) notes.push(`${scanStats.scopeDenied} 个 @scope 目录列不出来，这些作用域里的包未纳入`);
  if (scanStats.untrustedRoot) notes.push(`${scanStats.untrustedRoot} 个 node_modules 根的真实路径不在 npm/pnpm 安装基内，整个根未跟随`);
  if (scanStats.untrusted) {
    notes.push(`${scanStats.untrusted} 个包目录链接或真实路径不在 npm/pnpm 安装基内，未跟随、未纳入索引${scanStats.untrustedSample && scanStats.untrustedSample.length ? `（${scanStats.untrustedSample.join('；')}）` : ''}`);
  }
  for (const n of notes) ctx.addLimit(`包安装索引：${n}`);
  return out;
}

// ---------- 主流程 ----------

/**
 * d: { ctx, config, bases, env, readEnv(), runVersion(res, label), inventory(req) }
 * 测试注入桩，生产由 run() 组装。
 */
async function collect(d) {
  const { ctx, config, bases } = d;
  const env = d.env || process.env;
  const limitFs = U.pLimit(FS_CONCURRENCY);
  const limitExec = U.pLimit(EXEC_CONCURRENCY);
  const meta = new Map();   // resolution -> { pkgDir, pkgFound, pkgDirMissing }

  // 1. 注册表 PATH
  ctx.progress(5, '读取注册表 PATH');
  const reg = await d.readEnv();
  let machine = '', user = '', pathextRaw = '';
  if (reg.ok) {
    ({ machine, user } = reg);
    pathextRaw = reg.pathext;
    ctx.addLimit('PATH 取自注册表（Machine 在前、User 在后）；已开的 shell 不会刷新 PATH，需新开终端才按本结果解析');
    // 启动本工具的 shell 往进程 PATH 里额外加目录很常见，不算旧值；只有注册表里有而进程里没有才说明进程 PATH 过期。
    const proc = new Set(L.splitPathValue(envGet(process.env, 'PATH')).map(s => L.normKey(U.expandPath(s))));
    const missing = [...L.splitPathValue(machine), ...L.splitPathValue(user)].filter(s => !proc.has(L.normKey(U.expandPath(s))));
    if (d.compareProcessPath !== false && missing.length) {
      ctx.addLimit(`本工具进程的 PATH 是旧值（缺少注册表中的 ${missing.length} 个目录，例如 ${U.expandPath(missing[0])}）；入口解析以注册表为准`);
    }
  } else {
    ctx.addError('registry-path', reg.error || '读取失败');
    ctx.addLimit('注册表 PATH 读取失败，退回本工具进程的 PATH（可能是旧值；scope 无法区分，统一记为 user）');
    user = envGet(env, 'PATH') || '';
  }
  const pathext = L.parsePathext(pathextRaw || envGet(env, 'PATHEXT'));
  const pathDirs = L.buildPathDirs(machine, user, U.expandPath);
  // 子进程与 Get-Command 的 PATH 只保留本地盘符目录：UNC/设备路径会把一次只读查询变成 SMB 认证尝试。
  const localDirs = pathDirs.filter(p => /^[A-Za-z]:\\/.test(p.dir));
  const skippedDirs = pathDirs.length - localDirs.length;
  if (skippedDirs) ctx.addLimit(`${skippedDirs} 个 PATH 目录不是本地盘符路径，未传给子进程与命令查找：${pathDirs.filter(p => !/^[A-Za-z]:\\/.test(p.dir)).slice(0, 3).map(p => p.dir).join('、')}`);
  const freshPath = localDirs.map(p => p.dir).join(';');

  // 2. 每个 PATH 目录只列一次
  const listing = new Map();
  await Promise.all(pathDirs.map(pd => limitFs(async () => {
    if (!/^[A-Za-z]:\\/.test(pd.dir)) {
      pd.exists = false;
      ctx.addLimit(`PATH 目录不是本地盘符路径，未访问：${pd.dir}`);
      return;
    }
    const rp = await L.pathHasReparse(pd.dir);
    if (rp.reparse) {
      pd.exists = false;
      ctx.addLimit(`PATH 目录是重解析点，未跟随：${pd.dir}（${rp.at}）`);
      return;
    }
    try { pd.exists = (await fsp.stat(pd.dir)).isDirectory(); } catch { pd.exists = false; }
    if (!pd.exists) return;
    try { listing.set(pd.index, await fsp.readdir(pd.dir)); } catch (e) {
      ctx.addLimit(`PATH 目录无法列出（${e.code || e.message}）：${pd.dir}，其中的入口未纳入`);
    }
  })));

  async function enrich(r) {
    const m = { pkgDir: null, pkgFound: false, pkgDirMissing: false };
    meta.set(r, m);
    r.readState = null;    // 内部字段（不进 publicResolution/契约）：native|unreadable|unparsed|parsed
    r.error = null;
    if (r.kind !== 'native' && L.PARSABLE_EXT.has(r.ext)) {
      const w = await L.resolveWrapper(r.path, env);
      r.readState = w.readState || null;
      r.error = w.error || null;
      r.wrapperChain = Array.isArray(w.chain) ? w.chain : null;
      if (w.readState === 'native') {
        // 内容是二进制：这是以无扩展名发布的原生入口，不是坏包装，也不能因为解析不出目标就从安装清单里消失。
        r.kind = 'native';
      } else {
        r.wrapperTarget = w.target;
        r.targetExists = w.target ? w.exists : null;
      }
    }
    const base = r.wrapperTarget || (r.kind === 'native' ? r.path : null);
    if (base && (r.kind !== 'native' || /\\node_modules\\/i.test(base))) {
      const pkg = await L.findPackage(base);
      if (pkg) {
        r.packageName = pkg.name; r.packageVersion = pkg.version;
        m.pkgDir = pkg.dir; m.pkgFound = true;
      } else if (r.wrapperTarget) {
        const name = L.packageNameFromPath(r.wrapperTarget);
        if (name) {
          r.packageName = name;
          m.pkgDir = L.packageDirFromPath(r.wrapperTarget);
          m.pkgDirMissing = (await L.statExists(m.pkgDir)) === false;
        }
      }
    }
    r.manager = L.detectManager(r.wrapperTarget || r.path, bases) || (r.kind === 'native' ? 'native' : 'unknown');
  }

  async function resolveCommand(command) {
    const resolutions = [], seen = new Set(), variantsByDir = new Map();
    for (const pd of pathDirs) {
      const entries = listing.get(pd.index);
      if (!entries) continue;
      const names = L.variantFiles(entries, command);
      if (!names.length) continue;
      const dk = L.normKey(pd.dir);
      if (!variantsByDir.has(dk)) variantsByDir.set(dk, names.map(n => W.join(pd.dir, n)));
      for (const n of names) {
        const c = L.classifyEntry(n, command, pathext);
        if (!c) continue;
        const full = W.join(pd.dir, n);
        const key = L.normKey(full);
        if (seen.has(key)) continue;     // 重复 PATH 目录只记第一次出现
        seen.add(key);
        resolutions.push({
          path: full, dir: pd.dir, ext: c.ext, pathIndex: pd.index, shells: [], kind: c.kind,
          manager: 'unknown', wrapperTarget: null, targetExists: null, packageName: null, packageVersion: null,
        });
      }
    }
    // 同名子目录不是入口
    const files = [];
    await Promise.all(resolutions.map(r => limitFs(async () => {
      try { if ((await fsp.stat(r.path)).isDirectory()) return; } catch { /* 坏链接也保留为入口 */ }
      files.push(r);
    })));
    await Promise.all(files.map(r => limitFs(() => enrich(r))));
    const shells = L.assignShells(files, pathext);
    L.sortResolutions(files, pathext);
    return { resolutions: files, shells, variantsByDir };
  }

  // 3. 解析 CLI 与 extraCommands 入口
  ctx.progress(15, '解析 PATH 入口与包装器');
  const agents = (config.cliAgents || []).filter(a => a && a.command);
  const extras = (config.extraCommands || []).filter(a => a && a.command);
  const resolved = new Map();
  for (const a of [...agents, ...extras]) {
    if (!resolved.has(lower(a.command))) resolved.set(lower(a.command), await resolveCommand(a.command));
  }
  const pkgIndex = await buildPackageIndex(bases, limitFs, ctx);

  // 4. 并行：--version、Codex 桌面后端、一次 pwsh 盘点
  ctx.progress(35, '查询 CLI 版本与安装登记');
  const aborted = () => ctx.aborted();
  const untrusted = [];      // 来源未验证、因此拒绝执行的入口（PATH 投毒防线）
  const execJobs = agents.map(a => {
    const { shells } = resolved.get(lower(a.command));
    const primaryRes = shells.cmd || shells.pwsh || null;
    if (!primaryRes || a.execVersion === false) return Promise.resolve({ attempted: false });
    if (primaryRes.kind === 'wrapper' && primaryRes.targetExists === false) {
      return Promise.resolve({ attempted: false, skipReason: '包装器指向的目标已不存在（坏包装）' });
    }
    const trust = entryTrust(primaryRes, bases);
    if (!trust.ok) {
      untrusted.push({ name: a.name || a.id, path: primaryRes.path });
      return Promise.resolve({ attempted: false, skipReason: `入口来源未验证：${trust.reason}` });
    }
    let execRes = primaryRes;
    if (trust.skippedShim) {
      untrusted.push({ name: a.name || a.id, path: trust.skippedShim });
      ctx.addLimit(`${a.name || a.id} 的首选入口 ${trust.skippedShim} 不在已知安装基内，已跳过该包装器、直接执行可信目标 ${trust.execPath} 查询版本`);
      // 跳过包装器后按目标自己的扩展名分派；无扩展名目标无法确定解释器，runVersion 会拒绝执行。
      execRes = { ...primaryRes, path: trust.execPath, ext: W.extname(trust.execPath).toLowerCase() };
    }
    return limitExec(() => (aborted() ? { attempted: false, skipReason: '巡检被取消' } : d.runVersion(execRes, `${a.id} --version`)));
  });

  const backendsJob = (async () => {
    const root = bases.codexBackends;
    let subs = [];
    try { subs = await fsp.readdir(root, { withFileTypes: true }); } catch (e) {
      if (e.code !== 'ENOENT') ctx.addLimit(`Codex 桌面后端目录无法列出：${root}`);
      return [];
    }
    const found = [];
    for (const s of subs) {
      if (!(s.isDirectory() || s.isSymbolicLink())) continue;
      const p = W.join(root, s.name, 'codex.exe');
      try { const st = await fsp.stat(p); if (st.isFile()) found.push({ path: p, mtimeMs: st.mtimeMs }); } catch { /* 该子目录没有 codex.exe */ }
    }
    const latest = found.length ? Math.max(...found.map(f => f.mtimeMs)) : null;
    return Promise.all(found.map(f => limitExec(async () => {
      // 后端 exe 按构造应位于 Codex 后端目录内，仍走同一道来源校验，不给自己开例外。
      const trust = entryTrust({ path: f.path }, bases);
      if (!trust.ok) {
        ctx.addLimit(`Codex 桌面后端 ${f.path} 的来源未验证（${trust.reason}），未执行 --version，版本记未知`);
        return { path: f.path, version: null, isLatest: f.mtimeMs === latest };
      }
      const v = aborted() ? { attempted: false } : await d.runVersion({ path: f.path, ext: '.exe' }, 'Codex 桌面后端 --version');
      return { path: f.path, version: v.ok ? v.version : null, isLatest: f.mtimeMs === latest };
    })));
  })();

  // 配置不完整不能让整段 agents 阶段崩掉：单项校验不过就记 error 跳过该项，已采结果保留。
  const tools = [];
  for (const t of (config.managementTools || [])) {
    if (t && t.kind === 'version-center' && (typeof t.root !== 'string' || !t.root.trim())) {
      ctx.addError(`management-tool:${t.id || '未命名'}`, "kind:'version-center' 的配置缺少 root，已跳过该项");
      continue;
    }
    tools.push(t);
  }
  if (tools.length !== (config.managementTools || []).length) {
    ctx.addLimit('有管理工具配置不完整被跳过：报告中不会给出它的结论，缺项不代表未安装');
  }

  const vc = tools.find(t => t.kind === 'version-center');
  let vcPort = null, vcPortSource = null;
  if (vc) {
    const root = U.expandPath(vc.root);
    let text = null;
    // 限 64KB（与包装器同一口径），且把「读不到」与「读到了但不是这份文件」分开：缺 server.js 只按默认端口，不编造。
    let readIssue = null;
    try {
      const r = await L.readText(W.join(root, 'server.js'));
      if (r.binary) readIssue = 'server.js 是二进制，无法解析端口';
      else if (r.error) { if (r.error !== 'ENOENT') readIssue = `server.js 读不到（${r.error}）`; }
      else { text = r.text; if (r.truncated) readIssue = `server.js 超过 ${64 * 1024} 字节，只读了前 64KB`; }
    } catch (e) { readIssue = `server.js 读取失败：${e.message}`; }
    vcPort = L.parsePort(text);
    vcPortSource = vcPort ? 'server.js' : 'default';
    if (!vcPort) vcPort = Number(vc.defaultPort) || null;
    if (readIssue) {
      ctx.addLimit(`版本中心端口：${readIssue}，改用配置默认值 ${vcPort == null ? '（未配置）' : vcPort} 探测监听；监听结论按该端口给出，换端口则不代表未运行`);
    }
  }
  const exeList = [];
  for (const a of [...(config.desktopApps || []), ...tools]) {
    for (const e of a.exe || []) exeList.push(U.expandPath(e));
  }
  const invReq = {
    exes: [...new Set(exeList)],
    shortcuts: tools.filter(t => t.shortcut).map(t => U.expandPath(t.shortcut)),
    startupNames: tools.filter(t => t.startupShortcut).map(t => t.startupShortcut),
    commands: tools.filter(t => t.pathCommand).map(t => t.pathCommand),
    ports: vcPort ? [vcPort] : [],
    path: freshPath,
  };
  const invJob = aborted() ? Promise.resolve({ ok: false, error: 'aborted', data: null }) : d.inventory(invReq);

  const [execResults, codexBackends, inv] = await Promise.all([Promise.all(execJobs), backendsJob, invJob]);
  if (aborted()) ctx.addLimit('巡检被取消：部分版本查询或安装登记未完成');

  // 5. 组装 CLI Agent
  ctx.progress(75, '汇总入口、版本与安装');
  const cli = [];
  for (const [i, a] of agents.entries()) {
    const { resolutions, shells, variantsByDir } = resolved.get(lower(a.command));
    const primaryRes = shells.cmd || shells.pwsh || null;
    const exec = execResults[i] || { attempted: false };
    let version = null, versionSource = null;
    if (exec.ok) { version = exec.version; versionSource = 'exec'; }
    else if (primaryRes && primaryRes.packageVersion) { version = primaryRes.packageVersion; versionSource = 'package.json'; }
    const installs = await computeInstalls(a, resolutions, primaryRes, version, pkgIndex, meta, bases);
    const pkgDirMissing = new Set(resolutions.filter(r => meta.get(r) && meta.get(r).pkgDirMissing).map(r => r.path));
    const { issues, status } = L.deriveIssues({ primaryRes, resolutions, version, exec, installs, variantsByDir, pkgDirMissing });
    cli.push({
      id: a.id, name: a.name || a.id, command: a.command,
      resolutions: resolutions.map(publicResolution),
      primary: primaryRes ? primaryRes.path : null,
      version, versionSource, exitCode: exec.attempted && typeof exec.code === 'number' ? exec.code : null,
      execSkipReason: exec.skipReason || null,
      status, issues,
      installs: installs.map(x => ({
        manager: x.manager, packageName: x.packageName, version: x.version, root: x.root, onPath: x.onPath,
        npmPrefix: x.npmPrefix || null, removeCommand: L.removeCommandFor(x),
      })),
    });
  }
  const noExec = agents.filter(a => a.execVersion === false).map(a => a.name || a.id);
  if (noExec.length) ctx.addLimit(`${noExec.join('、')} 按配置不执行 --version，版本取自包元数据，未启动实际会话`);
  if (untrusted.length) {
    ctx.addLimit(`${untrusted.map(u => `${u.name}（${u.path}）`).join('、')} 的首选入口来源未验证，本工具没有执行它的 --version：`
      + '入口不在已知安装基内时执行等于替 PATH 里可能被前置投毒的程序运行代码，与只读巡检的承诺不符；这些 Agent 的版本只按包元数据给出，否则记未知');
  }
  const skipped = cli.filter(c => c.execSkipReason && c.execSkipReason.indexOf('来源未验证') < 0);
  if (skipped.length) {
    ctx.addLimit(`${skipped.map(c => `${c.name}（${c.execSkipReason}）`).join('、')} 未执行 --version，版本取自包元数据或记为未知，不是「未安装」`);
  }
  if (execResults.some(e => e.attempted)) {
    ctx.addLimit('对首选入口执行 --version 时，个别 CLI 可能自行写缓存或检查更新（属于应用自身行为，本工具不写入）');
  }

  const extraCommands = extras.map(x => {
    const { resolutions, shells } = resolved.get(lower(x.command));
    const primaryRes = shells.cmd || shells.pwsh || null;
    const where = primaryRes && primaryRes.wrapperTarget && primaryRes.targetExists !== false ? primaryRes.wrapperTarget
      : primaryRes ? primaryRes.path : null;
    const resolvesTo = L.inferProductName(where);
    const expect = x.expect || null;
    return {
      id: x.id, name: x.name || x.id, command: x.command, primary: primaryRes ? primaryRes.path : null,
      resolvesTo, expect,
      matchesExpect: expect == null ? null : resolvesTo == null ? false : lower(resolvesTo) === lower(expect),
      resolutions: resolutions.map(publicResolution),
    };
  });

  // 6. 桌面应用与管理工具
  ctx.progress(88, '桌面应用与管理工具');
  const invData = inv && inv.ok && inv.data ? inv.data : null;
  if (!invData) {
    ctx.addError('inventory', (inv && inv.error) || '盘点查询失败');
    ctx.addLimit('卸载项 / Appx / 文件版本 / 快捷方式查询失败，桌面应用与管理工具结果不完整（found=false 不代表未安装）');
  } else {
    for (const [k, v] of Object.entries(invData.errors || {})) {
      ctx.addError(`inventory-${k}`, v);
      ctx.addLimit(`盘点子项 ${k} 失败：${String(v).slice(0, 120)}；相关项的 found=false 不代表未安装`);
    }
    // 单项查询失败（快捷方式/启动项/端口监听）不阻断整步，但必须进 limit，不能把「读不到」当成「没有」。
    const soft = [];
    for (const s of arr(invData.shortcuts)) if (s && s.error) soft.push(`快捷方式 ${s.path || '?'}（${s.error}）`);
    for (const s of arr(invData.startup)) if (s && s.error) soft.push(`启动项 ${s.name || '?'}（${s.error}）`);
    for (const x of arr(invData.listening)) if (x && x.error) soft.push(`端口 ${x.port == null ? '?' : x.port}（${x.error}）`);
    if (soft.length) ctx.addLimit(`${soft.length} 项安装盘点查询失败，相关状态未知：${soft.slice(0, 3).join('；')}${soft.length > 3 ? ' 等' : ''}`);
  }
  const look = buildLookup(invData);
  await loadManifests(look, config, limitFs);
  const desktop = (config.desktopApps || []).map(app => desktopEntry(app, look, ctx));
  const registryNamed = desktop.filter(x => x.source === 'registry').map(x => x.name);
  if (registryNamed.length) {
    ctx.addLimit(`${registryNamed.join('、')} 的版本取自 Windows 安装登记（卸载项）；这类产品经启动器跳转内部版本目录，不以启动器文件版本代表应用版本`);
  }
  const managementTools = await Promise.all(tools.map(t => toolEntry(t, look, { port: vcPort, portSource: vcPortSource }, ctx)));
  ctx.addLimit('安装来源按本机安装布局、包元数据或 Windows 登记判断，不代表已验证下载来源和签名');

  ctx.progress(92, '安装与入口盘点完成，开始 AI 数据治理');
  return {
    cli, extraCommands, codexBackends, desktop, managementTools,
    pathDirs: pathDirs.map(p => ({ index: p.index, dir: p.dir, scope: p.scope, exists: !!p.exists })),
  };
}

function publicResolution(r) {
  return {
    path: r.path, dir: r.dir, ext: r.ext, pathIndex: r.pathIndex, shells: r.shells.slice(), kind: r.kind,
    manager: r.manager, wrapperTarget: r.wrapperTarget, targetExists: r.targetExists,
    packageName: r.packageName, packageVersion: r.packageVersion,
  };
}

async function computeInstalls(agent, resolutions, primaryRes, version, pkgIndex, meta, bases) {
  const cmd = lower(agent.command);
  const names = new Set(resolutions.map(r => lower(r.packageName)).filter(Boolean));
  if (agent.reinstall && agent.reinstall.package) names.add(lower(agent.reinstall.package));
  const list = [], keys = new Set();
  const add = (inst, real) => {
    const key = L.normKey(real || inst.root);
    if (keys.has(key)) return;
    keys.add(key);
    list.push({ ...inst, real: real || inst.root });
  };
  for (const p of pkgIndex) {
    if (p.bins.includes(cmd) || names.has(lower(p.name))) {
      add({ manager: p.manager, packageName: p.name, version: p.version, root: p.dir, npmPrefix: p.npmPrefix }, p.real);
    }
  }
  const live = resolutions.filter(r => r.kind !== 'disabled');
  for (const r of resolutions) {
    const m = meta.get(r);
    if (!m || !m.pkgFound) continue;
    const real = (await U.realpathSafe(m.pkgDir)) || m.pkgDir;
    if (keys.has(L.normKey(real))) continue;
    const manager = L.detectManager(m.pkgDir, bases) || 'unknown';
    add({ manager, packageName: r.packageName, version: r.packageVersion, root: m.pkgDir, npmPrefix: null }, real);
  }
  for (const r of live) {
    const m = meta.get(r);
    if (m && m.pkgFound) continue;
    let exe = null;
    if (r.kind === 'native') exe = r.path;
    else if (r.wrapperTarget && r.targetExists !== false && /\.exe$/i.test(r.wrapperTarget) && !/\\node_modules\\/i.test(r.wrapperTarget)) exe = r.wrapperTarget;
    if (!exe) continue;
    const manager = L.detectManager(exe, bases) || 'native';
    if (manager === 'npm' || manager === 'pnpm') continue;   // 包管理器区域里的 exe 归属于包本身
    const root = W.dirname(exe);
    add({ manager, packageName: null, version: null, root, npmPrefix: null }, (await U.realpathSafe(root)) || root);
  }

  // onPath：任一未禁用入口（自身、包装目标、所属包目录）落在该安装里
  const pointsOf = async r => {
    const m = meta.get(r) || {};
    const pts = [r.path, r.wrapperTarget, m.pkgDir].filter(Boolean);
    const reals = await Promise.all(pts.map(p => U.realpathSafe(p)));
    return [...pts, ...reals.filter(Boolean)];
  };
  const livePoints = (await Promise.all(live.map(pointsOf))).flat();
  const primaryPoints = primaryRes ? await pointsOf(primaryRes) : [];
  const hits = (inst, pts) => pts.some(p => U.isInside(inst.root, p) || U.isInside(inst.real, p));
  for (const inst of list) {
    inst.onPath = hits(inst, livePoints);
    inst.isPrimary = hits(inst, primaryPoints);
    if (inst.isPrimary && inst.version == null) inst.version = version;
  }
  const order = { npm: 1, pnpm: 2, standalone: 3, native: 4, 'desktop-bundled': 5, unknown: 6 };
  list.sort((x, y) => Number(y.isPrimary) - Number(x.isPrimary) || Number(y.onPath) - Number(x.onPath)
    || (order[x.manager] || 9) - (order[y.manager] || 9));
  return list;
}

function buildLookup(inv) {
  const data = inv || {};
  return {
    // 原先带一个 look.ok 字段但全仓没有消费方，盘点失败的口径由 collect() 的 addError/addLimit 负责，这里不再重复保存。
    uninstall: (data.uninstall || []).map(L.normalizeUninstall),
    appx: (data.appx || []).map(p => ({ ...p, exePath: null, publisherDisplayName: null })),
    exes: new Map((data.exes || []).filter(e => e && e.path).map(e => [L.normKey(e.path), e])),
    shortcuts: data.shortcuts || [],
    startup: data.startup || [],
    commands: new Map((data.commands || []).map(c => [lower(c.name), (c.paths || []).filter(Boolean)])),
    listening: new Map((data.listening || []).map(x => [Number(x.port), x.listening])),
  };
}

// 只为配置里命中的 Appx 包读 AppxManifest.xml，取首个 Application 的 Executable 与发布者显示名。
async function loadManifests(look, config, limitFs) {
  const pats = [...(config.desktopApps || []), ...(config.managementTools || [])].map(a => a.appx).filter(Boolean);
  const pkgs = new Set(pats.map(p => L.matchAppx(look.appx, p)).filter(Boolean));
  await Promise.all([...pkgs].map(pkg => limitFs(async () => {
    if (!pkg.location) return;
    const file = W.join(pkg.location, 'AppxManifest.xml');
    try {
      const st = await fsp.stat(file);
      if (st.size > MAX_MANIFEST_BYTES) return;
      const m = L.parseAppxManifest(await fsp.readFile(file, 'utf8'));
      pkg.exePath = m.executable ? W.join(pkg.location, m.executable) : null;
      pkg.publisherDisplayName = m.publisherDisplayName;
    } catch { /* 清单不可读时仅缺 exePath */ }
  })));
}

/**
 * exe 文件版本的三态判定（旧实现把「访问被拒」「盘点没覆盖」和「确实不存在」都塌成 found:false，报告会说成未安装）：
 *   hit     读到版本信息；
 *   present 文件在但版本信息取不到；
 *   absent  PowerShell 确认该路径不存在（present===false）；
 *   unknown 权限拒绝、VersionInfo 读取失败，或本次盘点根本没覆盖到这个路径 —— 未知就是未知。
 */
function exeHit(look, list) {
  let unknown = 0, absent = 0;
  for (const e of list || []) {
    const p = U.expandPath(e);
    const hit = look.exes.get(L.normKey(p));
    if (!hit) { unknown++; continue; }
    if (hit.error || hit.present === null) { unknown++; continue; }
    if (hit.present === false) { absent++; continue; }
    const version = L.pickExeVersion(hit.productVersion, hit.fileVersion);
    const company = hit.company || null;
    return { state: version ? 'hit' : 'present', path: p, version, company, unknown, absent };
  }
  return { state: unknown ? 'unknown' : 'absent', path: null, version: null, company: null, unknown, absent };
}

function uninstallHit(look, pattern, preferName, ctx, label) {
  if (!pattern) return null;
  const m = L.matchUninstall(look.uninstall, pattern, preferName);
  if (m.all.length > 1 && ctx) {
    const show = e => (e.version && !e.name.includes(e.version) ? `${e.name} ${e.version}` : e.name);
    ctx.addLimit(`${label} 的卸载项匹配到 ${m.all.length} 条（${m.all.map(show).join('；')}），取「${show(m.best)}」`);
  }
  return m.best;
}

// exe 的发布者：优先同目录卸载项的 Publisher；Electron 未改写时 CompanyName 是占位的 "GitHub, Inc."，不采信。
function exePublisher(look, exe) {
  const dir = L.normKey(W.dirname(exe.path));
  const u = look.uninstall.find(e => e.publisher && ((e.location && L.normKey(e.location) === dir) || (e.exePath && L.normKey(e.exePath) === L.normKey(exe.path))));
  if (u) return u.publisher;
  return exe.company && !/^GitHub, Inc\.?$/i.test(exe.company.trim()) ? exe.company : null;
}

function desktopEntry(app, look, ctx) {
  const out = { id: app.id, name: app.name || app.id, found: false, version: null, exePath: null, source: null, publisher: null, installLocation: null };
  const exe = exeHit(look, app.exe);
  if (exe.state === 'unknown' && ctx) ctx.addLimit(`${app.name} 的 exe 位置未能确认（权限拒绝或本次盘点未覆盖），下面的结论不含该路径，found=false 不代表未安装`);
  if (exe.state === 'hit' || exe.state === 'present') {
    Object.assign(out, { found: true, version: exe.version, exePath: exe.path, source: 'exe', publisher: exePublisher(look, exe), installLocation: W.dirname(exe.path) });
    if (!out.version && app.uninstallName) {
      const u = uninstallHit(look, app.uninstallName, app.name, ctx, app.name);
      if (u) out.version = u.version;
    }
    return out;
  }
  if (app.appx) {
    const p = L.matchAppx(look.appx, app.appx);
    if (p) {
      return Object.assign(out, {
        found: true, version: p.version || null, exePath: p.exePath, source: 'appx',
        publisher: p.publisherDisplayName || L.parsePublisherDn(p.publisher), installLocation: p.location || null,
      });
    }
  }
  const u = uninstallHit(look, app.uninstallName, app.name, ctx, app.name);
  if (u) {
    Object.assign(out, { found: true, version: u.version, exePath: u.exePath, source: 'registry', publisher: u.publisher, installLocation: u.location });
  }
  return out;
}

async function toolEntry(t, look, vcInfo, ctx) {
  const limit = msg => { if (ctx) ctx.addLimit(msg); };
  if (t.kind === 'version-center') {
    const root = U.expandPath(t.root);
    const start = t.start ? U.expandPath(t.start) : null;
    const wanted = t.shortcut ? U.expandPath(t.shortcut) : null;
    const idx = look.shortcuts.length && wanted ? look.shortcuts.findIndex(s => s && (L.normKey(s.path) === L.normKey(wanted) || lower(W.basename(s.path)) === lower(W.basename(wanted)))) : -1;
    const lnk = idx >= 0 ? look.shortcuts[idx] : null;
    const rootExists = await L.statExists(root);
    const startExists = start ? await L.statExists(start) : null;
    const listening = vcInfo.port != null && look.listening.has(vcInfo.port) ? look.listening.get(vcInfo.port) : null;
    if (rootExists === null) limit(`${t.name || t.id} 的根目录 ${root} 无法确认存在与否（权限或读取失败），installed=false 只代表没有确认，不代表未安装`);
    if (lnk && lnk.exists === null) limit(`${t.name || t.id} 的快捷方式 ${lnk.path} 无法确认存在与否（${lnk.error || '读取失败'}），shortcut 结论记为未知`);
    return {
      id: t.id, name: t.name || t.id, installed: rootExists === true, path: rootExists ? root : null, version: null,
      extra: {
        shortcut: lnk ? (lnk.exists === true ? true : lnk.exists === false ? false : null) : null,
        shortcutPath: lnk && lnk.exists === true ? lnk.path : wanted,
        shortcutTarget: lnk && lnk.target ? lnk.target : null,
        port: vcInfo.port, portSource: vcInfo.portSource, listening,
        root, rootExists, start, startExists,
      },
    };
  }
  const checked = [];
  const probe = exeHit(look, t.exe);
  const exe = probe.state === 'hit' || probe.state === 'present' ? probe : null;
  if (probe.state === 'unknown') limit(`${t.name || t.id} 的 exe 位置未能确认（权限拒绝或本次盘点未覆盖），installed=false 不代表未安装`);
  if (t.exe) checked.push(...t.exe.map(e => U.expandPath(e)));
  const u = uninstallHit(look, t.uninstallName, t.name, null, t.name);
  if (t.uninstallName) checked.push(`卸载项 /${t.uninstallName}/`);
  const ax = t.appx ? L.matchAppx(look.appx, t.appx) : null;
  if (t.appx) checked.push(`Appx /${t.appx}/`);
  const cmdPaths = t.pathCommand ? (look.commands.get(lower(t.pathCommand)) || []) : [];
  if (t.pathCommand) checked.push(`PATH 命令 ${t.pathCommand}`);
  const st = t.startupShortcut ? look.startup.find(s => lower(s.name) === lower(t.startupShortcut)) : null;
  if (t.startupShortcut) checked.push(`启动文件夹 ${t.startupShortcut}`);
  const source = exe ? 'exe' : ax ? 'appx' : u ? 'registry' : cmdPaths.length ? 'path' : st ? 'startup' : null;
  return {
    id: t.id, name: t.name || t.id,
    installed: !!source,
    path: (exe && exe.path) || (ax && (ax.exePath || ax.location)) || (u && (u.exePath || u.location)) || cmdPaths[0] || (st && st.path) || null,
    version: (exe && exe.version) || (u && u.version) || (ax && ax.version) || null,
    extra: {
      source, checked,
      pathCommand: cmdPaths[0] || null,
      uninstall: u ? { name: u.name, version: u.version, location: u.location } : null,
      startupShortcut: st ? st.path : null, startupTarget: st ? st.target || null : null,
      doc: t.doc || null,
    },
  };
}

async function run(ctx) {
  const childEnv = { ...process.env };
  // 防止用户的 NODE_OPTIONS（如 --require）在 --version 查询时预加载脚本；与 devenv 口径一致。
  delete childEnv.NODE_OPTIONS;
  const data = await collect({
    ctx, config: ctx.config, bases: defaultBases(process.env), env: process.env,
    // --version 子进程用注册表的新 PATH（与新开终端一致），并去掉大小写不同的重复 Path 键
    readEnv: async () => {
      const r = await readRegistryEnv(ctx);
      if (r.ok) {
        for (const k of Object.keys(childEnv)) if (k.toLowerCase() === 'path') delete childEnv[k];
        childEnv.Path = L.buildPathDirs(r.machine, r.user, U.expandPath)
          .map(p => p.dir).filter(p => /^[A-Za-z]:\\/.test(p)).join(';');
      }
      return r;
    },
    inventory: req => realInventory(req, ctx),
    runVersion: makeRunVersion(ctx, childEnv),
  });
  // AI 数据治理与安装入口同属 Agent 区块：只读元数据（版本根/旧版本/会话年龄），失败不影响已采到的入口结果。
  try {
    const aiCtx = Object.create(ctx);
    aiCtx.progress = (pct, message) => ctx.progress(92 + Math.round((Number(pct) || 0) * 0.08), message);
    // processes 区块先于 agents 采集；完整进程清单通过 Symbol 键只在本轮内存传递，不落盘。
    const procsData = ctx.sections && ctx.sections.processes && ctx.sections.processes.data;
    const procs = procsData && Array.isArray(procsData[PROCS]) ? procsData[PROCS] : [];
    data.ai = await require('./aiData').collect(aiCtx, { config: ctx.config, procs });
  } catch (e) {
    ctx.addError('ai-data', e);
    ctx.addLimit('AI 数据治理采集失败：本节没有数据，不代表本机没有 AI 旧版本或超龄会话');
    data.ai = null;
  }
  ctx.progress(100, '完成');
  return data;
}

module.exports = { id: 'agents', run, _collect: collect, _defaultBases: defaultBases, _entryTrust: entryTrust, _readRegistryEnv: readRegistryEnv, _realInventory: realInventory };
