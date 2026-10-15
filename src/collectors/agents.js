'use strict';
// agents 采集器：CLI Agent 的 PATH 入口、包装器目标、版本与多份安装；extraCommands；Codex 桌面后端；
// 桌面应用；管理工具；PATH 目录。严格只读：只读目录项、包装器文本、package.json、注册表与 Appx 登记，
// 外部命令只有 `--version` 与一次 PowerShell 7 查询。

const fsp = require('fs').promises;
const os = require('os');
const W = require('path').win32;
const U = require('../util');
const L = require('./_agents-lib');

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
const INVENTORY_PS = String.raw`
$res = [ordered]@{ errors = [ordered]@{} }
$hives = @(
  @('HKCU', 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'),
  @('HKLM', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'),
  @('HKLM32', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'))
try {
  $res.uninstall = @(foreach ($h in $hives) {
    Get-ItemProperty -Path $h[1] -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName } | ForEach-Object {
      [pscustomobject]@{ hive = $h[0]; name = [string]$_.DisplayName; version = [string]$_.DisplayVersion
        location = [string]$_.InstallLocation; publisher = [string]$_.Publisher; icon = [string]$_.DisplayIcon }
    }
  })
} catch { $res.errors.uninstall = $_.Exception.Message; $res.uninstall = @() }
try {
  $res.appx = @(Get-AppxPackage | ForEach-Object {
    [pscustomobject]@{ name = [string]$_.Name; version = [string]$_.Version; location = [string]$_.InstallLocation; publisher = [string]$_.Publisher }
  })
} catch { $res.errors.appx = $_.Exception.Message; $res.appx = @() }
$res.exes = @(foreach ($p in @($in.exes)) {
  if (Test-Path -LiteralPath $p -PathType Leaf) {
    try {
      $vi = (Get-Item -LiteralPath $p -ErrorAction Stop).VersionInfo
      [pscustomobject]@{ path = $p; productVersion = [string]$vi.ProductVersion; fileVersion = [string]$vi.FileVersion; company = [string]$vi.CompanyName }
    } catch { [pscustomobject]@{ path = $p; error = $_.Exception.Message } }
  }
})
$wsh = $null
try { $wsh = New-Object -ComObject WScript.Shell } catch { $res.errors.wsh = $_.Exception.Message }
function Read-Lnk([string]$p) {
  $o = [ordered]@{ path = $p; exists = $false; target = $null; workingDirectory = $null }
  if (Test-Path -LiteralPath $p -PathType Leaf) {
    $o.exists = $true
    if ($wsh) {
      try { $l = $wsh.CreateShortcut($p); $o.target = [string]$l.TargetPath; $o.workingDirectory = [string]$l.WorkingDirectory }
      catch { $o.error = $_.Exception.Message }
    }
  }
  [pscustomobject]$o
}
$desk = [Environment]::GetFolderPath('Desktop')
$res.shortcuts = @(foreach ($p in @($in.shortcuts)) {
  $r = Read-Lnk $p
  if (-not $r.exists -and $desk) {
    $alt = Join-Path $desk (Split-Path $p -Leaf)
    if ($alt -ne $p) { $r2 = Read-Lnk $alt; if ($r2.exists) { $r = $r2 } }
  }
  $r
})
$sd = @(@([Environment]::GetFolderPath('Startup'), [Environment]::GetFolderPath('CommonStartup')) | Where-Object { $_ })
$res.startupDirs = $sd
$res.startup = @(foreach ($n in @($in.startupNames)) {
  foreach ($d in $sd) {
    $p = Join-Path $d $n
    if (Test-Path -LiteralPath $p -PathType Leaf) { $x = Read-Lnk $p; [pscustomobject]@{ name = $n; path = $x.path; target = $x.target } }
  }
})
if ($in.path) { $env:Path = $in.path }
$res.commands = @(foreach ($c in @($in.commands)) {
  [pscustomobject]@{ name = $c; paths = @(Get-Command -Name $c -CommandType Application -All -ErrorAction SilentlyContinue | ForEach-Object { $_.Source }) }
})
$res.listening = @(foreach ($port in @($in.ports)) {
  try { $n = @(Get-NetTCPConnection -State Listen -LocalPort ([int]$port) -ErrorAction SilentlyContinue).Count; [pscustomobject]@{ port = [int]$port; listening = ($n -gt 0) } }
  catch { [pscustomobject]@{ port = [int]$port; listening = $null; error = $_.Exception.Message } }
})
$res | ConvertTo-Json -Depth 6 -Compress
`;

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
      else if (res.ext === '.cmd' || res.ext === '.bat') r = await U.runShim(res.path, ['--version'], opts);
      else if (res.ext === '.ps1') {
        command = `& '${res.path}' --version`;
        r = await U.pwsh(`& '${res.path.replace(/'/g, "''")}' --version`, opts);
      } else return { attempted: false, skipReason: `不执行扩展名为 ${res.ext || '（无）'} 的入口` };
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

async function scanNodeModules(nm, meta, out, limitFs) {
  let ents;
  try { ents = await fsp.readdir(nm, { withFileTypes: true }); } catch (e) {
    return e.code === 'ENOENT' ? 'absent' : 'denied';
  }
  const dirs = [];
  for (const e of ents) {
    if (e.name.startsWith('.') || !(e.isDirectory() || e.isSymbolicLink())) continue;
    const p = W.join(nm, e.name);
    if (e.name.startsWith('@')) {
      let sub = [];
      try { sub = await fsp.readdir(p); } catch { /* 跳过 */ }
      for (const s of sub) if (!s.startsWith('.')) dirs.push(W.join(p, s));
    } else dirs.push(p);
    if (dirs.length >= MAX_PKGS_PER_ROOT) break;
  }
  await Promise.all(dirs.slice(0, MAX_PKGS_PER_ROOT).map(dir => limitFs(async () => {
    const j = await U.readJson(W.join(dir, 'package.json'));
    if (!j || typeof j.name !== 'string') return;
    const bins = typeof j.bin === 'string' ? [j.name.replace(/^@[^/]+\//, '')]
      : (j.bin && typeof j.bin === 'object' ? Object.keys(j.bin) : []);
    out.push({
      name: j.name, version: typeof j.version === 'string' ? j.version : null, bins: bins.map(lower),
      dir, real: (await U.realpathSafe(dir)) || dir, ...meta,
    });
  })));
  return dirs.length >= MAX_PKGS_PER_ROOT ? 'truncated' : 'ok';
}

async function buildPackageIndex(bases, limitFs, ctx) {
  const out = [];
  const notes = [];
  // npm 全局（默认 prefix）
  const st = await scanNodeModules(W.join(bases.npm, 'node_modules'), { manager: 'npm', npmPrefix: null }, out, limitFs);
  if (st === 'denied') notes.push(`${bases.npm}\\node_modules 无法读取`);
  // pnpm 管理的 node.exe 所在目录会被 npm 当作全局 prefix：<pnpm>\bin\node_modules（以及旧版 <pnpm>\node_modules）。
  // 这些是 npm 装的（只能用 npm uninstall -g --prefix 移除），不是 pnpm 全局包，按 npm + prefix 记录。
  for (const prefix of [W.join(bases.pnpm, 'bin'), bases.pnpm]) {
    const s = await scanNodeModules(W.join(prefix, 'node_modules'), { manager: 'npm', npmPrefix: prefix }, out, limitFs);
    if (s === 'denied') notes.push(`${prefix}\\node_modules 无法读取`);
  }
  // pnpm 全局：<pnpm>\global\<v>\node_modules（旧布局）与 <pnpm>\global\<v>\<id>\node_modules（pnpm 11 每包隔离）
  const g = W.join(bases.pnpm, 'global');
  let versions = [];
  try { versions = await fsp.readdir(g, { withFileTypes: true }); } catch (e) {
    if (e.code !== 'ENOENT') notes.push(`${g} 无法读取`);
  }
  let visited = 0, truncated = false;
  for (const v of versions) {
    if (!(v.isDirectory() || v.isSymbolicLink())) continue;
    const vp = W.join(g, v.name);
    await scanNodeModules(W.join(vp, 'node_modules'), { manager: 'pnpm', npmPrefix: null }, out, limitFs);
    let ids = [];
    try { ids = await fsp.readdir(vp, { withFileTypes: true }); } catch { continue; }
    // 实目录在前、哈希别名链接在后，去重时保留可读的实目录路径
    ids = ids.filter(e => e.name !== 'node_modules' && (e.isDirectory() || e.isSymbolicLink()))
      .sort((a, b) => Number(a.isSymbolicLink()) - Number(b.isSymbolicLink()) || a.name.localeCompare(b.name));
    const seenReal = new Set();
    for (const id of ids) {
      if (visited >= MAX_PNPM_GLOBAL_DIRS) { truncated = true; break; }
      const idPath = W.join(vp, id.name);
      // pnpm 11 的哈希名符号链接指向同级实目录，同一实目录只扫一次
      const real = L.normKey((await U.realpathSafe(idPath)) || idPath);
      if (seenReal.has(real)) continue;
      seenReal.add(real);
      visited++;
      await scanNodeModules(W.join(idPath, 'node_modules'), { manager: 'pnpm', npmPrefix: null }, out, limitFs);
    }
  }
  if (truncated) notes.push(`pnpm 全局目录超过 ${MAX_PNPM_GLOBAL_DIRS} 个，只检查了前 ${MAX_PNPM_GLOBAL_DIRS} 个（结果为下界）`);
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
  const freshPath = pathDirs.map(p => p.dir).join(';');

  // 2. 每个 PATH 目录只列一次
  const listing = new Map();
  await Promise.all(pathDirs.map(pd => limitFs(async () => {
    try { pd.exists = (await fsp.stat(pd.dir)).isDirectory(); } catch { pd.exists = false; }
    if (!pd.exists) return;
    try { listing.set(pd.index, await fsp.readdir(pd.dir)); } catch (e) {
      ctx.addLimit(`PATH 目录无法列出（${e.code || e.message}）：${pd.dir}，其中的入口未纳入`);
    }
  })));

  async function enrich(r) {
    const m = { pkgDir: null, pkgFound: false, pkgDirMissing: false };
    meta.set(r, m);
    if (r.kind !== 'native' && L.PARSABLE_EXT.has(r.ext)) {
      const w = await L.resolveWrapper(r.path, env);
      r.wrapperTarget = w.target;
      r.targetExists = w.target ? w.exists : null;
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
  const execJobs = agents.map(a => {
    const { shells } = resolved.get(lower(a.command));
    const primaryRes = shells.cmd || shells.pwsh || null;
    if (!primaryRes || a.execVersion === false) return Promise.resolve({ attempted: false });
    if (primaryRes.kind === 'wrapper' && primaryRes.targetExists === false) return Promise.resolve({ attempted: false, skipReason: 'broken' });
    return limitExec(() => (aborted() ? { attempted: false, skipReason: 'aborted' } : d.runVersion(primaryRes, `${a.id} --version`)));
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
      const v = aborted() ? { attempted: false } : await d.runVersion({ path: f.path, ext: '.exe' }, 'Codex 桌面后端 --version');
      return { path: f.path, version: v.ok ? v.version : null, isLatest: f.mtimeMs === latest };
    })));
  })();

  const vc = (config.managementTools || []).find(t => t.kind === 'version-center');
  let vcPort = null, vcPortSource = null;
  if (vc) {
    const root = U.expandPath(vc.root);
    let text = null;
    try { text = await fsp.readFile(W.join(root, 'server.js'), 'utf8'); } catch { /* 用默认端口 */ }
    vcPort = L.parsePort(text);
    vcPortSource = vcPort ? 'server.js' : 'default';
    if (!vcPort) vcPort = Number(vc.defaultPort) || null;
  }
  const exeList = [];
  for (const a of [...(config.desktopApps || []), ...(config.managementTools || [])]) {
    for (const e of a.exe || []) exeList.push(U.expandPath(e));
  }
  const tools = config.managementTools || [];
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
      status, issues,
      installs: installs.map(x => ({
        manager: x.manager, packageName: x.packageName, version: x.version, root: x.root, onPath: x.onPath,
        npmPrefix: x.npmPrefix || null, removeCommand: L.removeCommandFor(x),
      })),
    });
  }
  const noExec = agents.filter(a => a.execVersion === false).map(a => a.name || a.id);
  if (noExec.length) ctx.addLimit(`${noExec.join('、')} 按配置不执行 --version，版本取自包元数据，未启动实际会话`);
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
  }
  const look = buildLookup(invData);
  await loadManifests(look, config, limitFs);
  const desktop = (config.desktopApps || []).map(app => desktopEntry(app, look, ctx));
  const registryNamed = desktop.filter(x => x.source === 'registry').map(x => x.name);
  if (registryNamed.length) {
    ctx.addLimit(`${registryNamed.join('、')} 的版本取自 Windows 安装登记（卸载项）；这类产品经启动器跳转内部版本目录，不以启动器文件版本代表应用版本`);
  }
  const managementTools = await Promise.all(tools.map(t => toolEntry(t, look, { port: vcPort, portSource: vcPortSource })));
  ctx.addLimit('安装来源按本机安装布局、包元数据或 Windows 登记判断，不代表已验证下载来源和签名');

  ctx.progress(100, '完成');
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
    ok: !!inv,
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

function exeHit(look, list) {
  for (const e of list || []) {
    const p = U.expandPath(e);
    const hit = look.exes.get(L.normKey(p));
    if (hit && !hit.error) return { path: p, version: L.pickExeVersion(hit.productVersion, hit.fileVersion), company: hit.company || null };
  }
  return null;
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
  if (exe) {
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

async function toolEntry(t, look, vcInfo) {
  if (t.kind === 'version-center') {
    const root = U.expandPath(t.root);
    const start = t.start ? U.expandPath(t.start) : null;
    const wanted = t.shortcut ? U.expandPath(t.shortcut) : null;
    const idx = look.shortcuts.length && wanted ? look.shortcuts.findIndex(s => s && (L.normKey(s.path) === L.normKey(wanted) || lower(W.basename(s.path)) === lower(W.basename(wanted)))) : -1;
    const lnk = idx >= 0 ? look.shortcuts[idx] : null;
    const rootExists = await L.statExists(root);
    const startExists = start ? await L.statExists(start) : null;
    const listening = vcInfo.port != null && look.listening.has(vcInfo.port) ? look.listening.get(vcInfo.port) : null;
    return {
      id: t.id, name: t.name || t.id, installed: rootExists === true, path: rootExists ? root : null, version: null,
      extra: {
        shortcut: lnk ? !!lnk.exists : null, shortcutPath: lnk && lnk.exists ? lnk.path : wanted,
        shortcutTarget: lnk && lnk.target ? lnk.target : null,
        port: vcInfo.port, portSource: vcInfo.portSource, listening,
        root, rootExists, start, startExists,
      },
    };
  }
  const checked = [];
  const exe = exeHit(look, t.exe);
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
  return collect({
    ctx, config: ctx.config, bases: defaultBases(process.env), env: process.env,
    // --version 子进程用注册表的新 PATH（与新开终端一致），并去掉大小写不同的重复 Path 键
    readEnv: async () => {
      const r = await readRegistryEnv(ctx);
      if (r.ok) {
        for (const k of Object.keys(childEnv)) if (k.toLowerCase() === 'path') delete childEnv[k];
        childEnv.Path = L.buildPathDirs(r.machine, r.user, U.expandPath).map(p => p.dir).join(';');
      }
      return r;
    },
    inventory: req => realInventory(req, ctx),
    runVersion: makeRunVersion(ctx, childEnv),
  });
}

module.exports = { id: 'agents', run, _collect: collect, _defaultBases: defaultBases, _readRegistryEnv: readRegistryEnv, _realInventory: realInventory };
