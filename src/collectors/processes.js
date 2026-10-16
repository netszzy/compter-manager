'use strict';
// 进程与启动项。进程只取路径和内存/CPU，不取 CommandLine（可能含密钥）。
// 启动项、Run 键、计划任务、服务均为只读查询；.lnk 只用 CreateShortcut 读属性，不调用 Save()。

const U = require('../util');
const H = require('./_sys-helpers');

const CPU_WINDOW_SEC = 3;
const TOP_N = 25;
const TASK_ACTION_MAX = 160;

// 逻辑核数取整机值：Environment.ProcessorCount 受进程亲和性/作业对象限制，可能偏小而把 CPU% 放大。
const PS_PROCESSES = String.raw`
$lp = 0
try { $lp = [int](Get-CimInstance -ClassName Win32_ComputerSystem -Property NumberOfLogicalProcessors).NumberOfLogicalProcessors } catch { }
if ($lp -le 0) { $lp = [Environment]::ProcessorCount }
function Snap {
  $h = @{}
  foreach ($p in Get-Process) {
    try {
      $t = $p.TotalProcessorTime
      if ($null -ne $t) { $h[[int]$p.Id] = [long]$t.Ticks }
    } catch { }
  }
  return $h
}
$s1 = Snap
$sw = [Diagnostics.Stopwatch]::StartNew()
Start-Sleep -Milliseconds __WINDOW_MS__
$s2 = Snap
$elapsed = $sw.Elapsed.TotalSeconds
$sampledAt = (Get-Date).ToUniversalTime().ToString('o')
$procs = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,Name,ExecutablePath,WorkingSetSize,PrivatePageCount,CreationDate | ForEach-Object {
  $id = [int]$_.ProcessId
  $cpu = $null
  if ($s1.ContainsKey($id) -and $s2.ContainsKey($id)) { $cpu = $s2[$id] - $s1[$id] }
  $created = $null
  if ($_.CreationDate) { $created = [long](($_.CreationDate.ToUniversalTime() - [datetime]::UnixEpoch).TotalMilliseconds) }
  [ordered]@{ pid = $id; ppid = [int]$_.ParentProcessId; name = $_.Name; exe = $_.ExecutablePath; ws = [long]$_.WorkingSetSize; priv = [long]$_.PrivatePageCount; created = $created; cpuTicks = $cpu }
})
[ordered]@{ sampledAt = $sampledAt; logicalProcessors = $lp; elapsedSec = $elapsed; selfPid = $PID; processes = $procs } | ConvertTo-Json -Depth 4 -Compress
`;

const PS_STARTUP = H.PS_STEP_FRAME + String.raw`
Step 'identity' 'WindowsPrincipal.IsInRole(Administrator)' {
  $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  $out.isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
Step 'startupFolder' 'GetFolderPath(Startup/CommonStartup); WScript.Shell.CreateShortcut（只读属性）' {
  $sh = New-Object -ComObject WScript.Shell
  try {
    $list = [System.Collections.Generic.List[object]]::new()
    foreach ($pair in @(@('user', 'Startup'), @('common', 'CommonStartup'))) {
      $dir = [Environment]::GetFolderPath($pair[1])
      if (-not $dir -or -not (Test-Path -LiteralPath $dir)) { continue }
      foreach ($f in @(Get-ChildItem -LiteralPath $dir -File -Force -ErrorAction SilentlyContinue)) {
        if ($f.Name -ieq 'desktop.ini') { continue }
        $target = $f.FullName
        $arguments = $null
        $readError = $null
        if ($f.Extension -ieq '.lnk') {
          $target = $null
          try {
            $lnk = $sh.CreateShortcut($f.FullName)
            $target = $lnk.TargetPath
            $arguments = $lnk.Arguments
          } catch { $readError = "$($_.Exception.Message)" }
        }
        $list.Add([ordered]@{ scope = $pair[0]; name = $f.Name; target = $target; arguments = $arguments; error = $readError })
      }
    }
    $out.startupFolder = $list
  } finally {
    [void][Runtime.InteropServices.Marshal]::ReleaseComObject($sh)
  }
}
Step 'runKeys' 'Get-Item HKCU/HKLM/HKLM WOW6432Node ...\CurrentVersion\Run' {
  $list = [System.Collections.Generic.List[object]]::new()
  $keys = @(
    @('HKCU', 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'),
    @('HKLM', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Run'),
    @('HKLM32', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run')
  )
  foreach ($k in $keys) {
    $item = Get-Item -LiteralPath $k[1] -ErrorAction SilentlyContinue
    if ($null -eq $item) { continue }
    foreach ($n in $item.GetValueNames()) {
      if ($n -eq '') { continue }
      $list.Add([ordered]@{ hive = $k[0]; name = $n; command = [string]$item.GetValue($n) })
    }
  }
  $out.runKeys = $list
}
Step 'startupApproved' 'Registry.OpenSubKey StartupApproved Run/Run32/StartupFolder（只读首字节）' {
  $list = [System.Collections.Generic.List[object]]::new()
  $denied = [System.Collections.Generic.List[string]]::new()
  $specs = @(
    @('HKCU', 'Run', [Microsoft.Win32.Registry]::CurrentUser, 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'),
    @('HKCU', 'StartupFolder', [Microsoft.Win32.Registry]::CurrentUser, 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder'),
    @('HKLM', 'Run', [Microsoft.Win32.Registry]::LocalMachine, 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'),
    @('HKLM', 'StartupFolder', [Microsoft.Win32.Registry]::LocalMachine, 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder'),
    @('HKLM32', 'Run32', [Microsoft.Win32.Registry]::LocalMachine, 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run32')
  )
  foreach ($s in $specs) {
    $key = $null
    try { $key = $s[2].OpenSubKey($s[3], $false) }
    catch { $denied.Add("$($s[0]):$($s[1])"); continue }
    if ($null -eq $key) { continue }
    try {
      foreach ($n in @($key.GetValueNames())) {
        if (-not $n) { continue }
        $v = $key.GetValue($n)
        $b0 = $null
        if ($v -is [byte[]] -and $v.Length -ge 1) { $b0 = [int]$v[0] }
        $list.Add([ordered]@{ hive = $s[0]; kind = $s[1]; name = $n; b0 = $b0 })
      }
    } finally { $key.Close() }
  }
  $out.startupApproved = $list
  $out.startupApprovedDenied = $denied
}
Step 'scheduledTasks' 'Get-ScheduledTask（排除 \Microsoft\ 路径）' {
  $out.tasks = @(Get-ScheduledTask | Where-Object { $_.TaskPath -notlike '\Microsoft\*' } | ForEach-Object {
    $acts = [System.Collections.Generic.List[string]]::new()
    foreach ($a in @($_.Actions)) {
      if ($a.CimClass.CimClassName -eq 'MSFT_TaskExecAction') { $acts.Add(("$($a.Execute) $($a.Arguments)").Trim()) }
      else { $acts.Add("COM $($a.ClassId)") }
    }
    [ordered]@{ path = $_.TaskPath; name = $_.TaskName; state = "$($_.State)"; actions = ($acts -join ' ; ') }
  })
}
Step 'services' 'Get-CimInstance Win32_Service' {
  $out.services = @(Get-CimInstance -ClassName Win32_Service -Property Name,DisplayName,State,StartMode,PathName | ForEach-Object {
    [ordered]@{ name = $_.Name; displayName = $_.DisplayName; state = $_.State; startMode = $_.StartMode; pathName = $_.PathName }
  })
}
$out | ConvertTo-Json -Depth 6 -Compress
`;

const STARTUP_LIMITS = {
  identity: '未能确认是否管理员会话',
  startupFolder: '启动文件夹读取失败：启动快捷方式未知',
  runKeys: 'Run 注册表键读取失败：Run 启动项未知',
  startupApproved: '启动文件夹与 Run 键按登记列出，未区分任务管理器中已禁用的启动项（StartupApproved）',
  scheduledTasks: 'Get-ScheduledTask 失败：计划任务未知',
  services: 'Win32_Service 查询失败：服务清单未知',
};

// StartupApproved 的 REG_BINARY 首字节。02/06 为任务管理器启用，01/03/07 为禁用
// （03/07 是 02/06 被关掉后的值，01 在本机同样带禁用时间）。其余首字节不猜测。
function startupEnabledFromByte(b) {
  if (b == null || b === '') return null;
  const n = Number(b);
  if (!Number.isInteger(n) || n < 0 || n > 255) return null;
  if (n === 0x02 || n === 0x06) return true;
  if (n === 0x01 || n === 0x03 || n === 0x07) return false;
  return null;
}

function approvedIndex(raw) {
  // ConvertTo-Json 可能把只有一条的列表收成对象；空数组仍表示「读过，只是没有记录」。
  const value = raw && raw.startupApproved;
  const collected = Array.isArray(value) || (!!value && typeof value === 'object');
  const map = new Map();
  for (const e of H.arr(raw && raw.startupApproved)) {
    const name = String(e && e.name || '');
    if (!name) continue;
    map.set(`${e.hive}|${e.kind}|${name.toLowerCase()}`, e.b0);
  }
  const denied = new Set(H.arr(raw && raw.startupApprovedDenied).map(s => String(s)));
  return { collected, map, denied };
}

/** 没有记录且该键可读：Windows 默认启用。键读不到、未采集或首字节未知：null。 */
function lookupEnabled(idx, hive, kind, name) {
  if (!idx.collected) return null;
  if (idx.denied.has(`${hive}:${kind}`)) return null;
  const key = `${hive}|${kind}|${String(name).toLowerCase()}`;
  if (!idx.map.has(key)) return true;
  return startupEnabledFromByte(idx.map.get(key));
}

// ---------- 纯函数 ----------

function compileGroups(config) {
  return H.arr(config && config.processGroups).map(g => {
    let re = null;
    if (g.nameRegex) { try { re = new RegExp(g.nameRegex, 'i'); } catch { re = null; } }
    return {
      id: g.id,
      name: g.name || g.id,
      prefixes: H.arr(g.exePrefix).map(p => U.expandPath(p).toLowerCase()),
      re,
    };
  });
}

function compileProtected(config) {
  const out = [];
  for (const p of H.arr(config && config.protectedNames)) {
    try { out.push({ re: new RegExp(p.pattern, 'i'), reason: p.reason || p.pattern }); } catch { /* 配置里写坏的正则直接跳过 */ }
  }
  return out;
}

/**
 * 进程快照 -> 归组 / Top / 计数。
 * 父子关系要求父进程创建时间不晚于子进程，避免 PID 复用把无关进程串进同一组。
 */
function analyzeProcesses(raw, { config, selfPid }) {
  const lp = Number(raw.logicalProcessors) > 0 ? Number(raw.logicalProcessors) : 1;
  const elapsed = Number(raw.elapsedSec) > 0 ? Number(raw.elapsedSec) : CPU_WINDOW_SEC;
  // PID 0 是 System Idle Process，不是真实进程
  const all = H.arr(raw.processes).filter(p => p && Number(p.pid) > 0);
  const byPid = new Map(all.map(p => [p.pid, p]));

  const parentOf = p => {
    if (p.ppid === p.pid) return null;
    const q = byPid.get(p.ppid);
    if (!q) return null;
    if (p.created != null && q.created != null && q.created > p.created) return null;
    return q;
  };
  const children = new Map();
  for (const p of all) {
    const par = parentOf(p);
    if (!par) continue;
    if (!children.has(par.pid)) children.set(par.pid, []);
    children.get(par.pid).push(p.pid);
  }

  const excluded = new Set();
  const queue = [];
  for (const seed of [selfPid, raw.selfPid]) {
    if (Number.isInteger(seed) && seed > 0 && !excluded.has(seed)) { excluded.add(seed); queue.push(seed); }
  }
  while (queue.length) {
    const pid = queue.shift();
    for (const c of children.get(pid) || []) if (!excluded.has(c)) { excluded.add(c); queue.push(c); }
  }

  const groups = compileGroups(config);
  const direct = p => {
    const exe = p.exe ? String(p.exe).toLowerCase() : null;
    for (const g of groups) {
      if (exe && g.prefixes.some(pre => exe.startsWith(pre))) return g.id;
      if (g.re && g.re.test(String(p.name || ''))) return g.id;
    }
    return null;
  };
  const groupOf = new Map();
  const resolve = p => {
    if (groupOf.has(p.pid)) return groupOf.get(p.pid);
    let g = direct(p);
    if (!g) {
      const seen = new Set([p.pid]);
      let cur = parentOf(p);
      while (cur && !seen.has(cur.pid)) {
        seen.add(cur.pid);
        if (groupOf.has(cur.pid)) { g = groupOf.get(cur.pid); break; }
        const d = direct(cur);
        if (d) { g = d; break; }
        cur = parentOf(cur);
      }
    }
    groupOf.set(p.pid, g || null);
    return g || null;
  };

  const cpuPctOf = p => (p.cpuTicks == null || Number(p.cpuTicks) < 0
    ? null
    : H.round((Number(p.cpuTicks) / (elapsed * 1e7 * lp)) * 100, 2));

  const procs = all.filter(p => !excluded.has(p.pid)).map(p => ({
    pid: p.pid,
    ppid: p.ppid,
    name: p.name || '',
    exePath: p.exe || null,
    workingSetBytes: Number(p.ws) || 0,
    privateBytes: Number(p.priv) || 0,
    cpuPct: cpuPctOf(p),
    group: resolve(p),
  }));

  const groupsOut = groups.map(g => {
    const members = procs.filter(p => p.group === g.id);
    const known = members.filter(p => p.cpuPct != null);
    const memberPids = new Set(members.map(p => p.pid));
    const exeCount = new Map();
    for (const p of members) {
      const k = p.exePath || p.name;
      exeCount.set(k, (exeCount.get(k) || 0) + 1);
    }
    return {
      id: g.id,
      name: g.name,
      processCount: members.length,
      workingSetBytes: members.reduce((a, p) => a + p.workingSetBytes, 0),
      privateBytes: members.reduce((a, p) => a + p.privateBytes, 0),
      // 有进程但 CPU 全部读不到时记 null（未知），不记 0
      cpuPct: members.length && !known.length ? null : H.round(known.reduce((a, p) => a + p.cpuPct, 0), 2),
      rootPids: members.filter(p => {
        const par = parentOf(byPid.get(p.pid));
        return !par || !memberPids.has(par.pid);
      }).map(p => p.pid).sort((a, b) => a - b),
      exeSamples: [...exeCount.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).slice(0, 5).map(e => e[0]),
    };
  });

  const top = procs.slice().sort((a, b) => b.privateBytes - a.privateBytes || a.pid - b.pid).slice(0, TOP_N);

  const totals = {
    processCount: procs.length,
    nodeCount: procs.filter(p => /^node\.exe$/i.test(p.name)).length,
    pythonCount: procs.filter(p => /^python[^\\/]*\.exe$/i.test(p.name)).length,
  };

  const coverage = {
    noExe: procs.filter(p => !p.exePath).length,
    noCpu: procs.filter(p => p.cpuPct == null).length,
  };

  return {
    sampledAt: H.isoNorm(raw.sampledAt) || new Date().toISOString(),
    cpuWindowSec: CPU_WINDOW_SEC,
    logicalProcessors: lp,
    excludedPids: [...excluded].sort((a, b) => a - b),
    groups: groupsOut,
    top,
    totals,
    coverage,
    procs,
  };
}

/** 服务映像路径（去引号、展开 \SystemRoot\ 与环境变量），用于判断是否位于 Windows 目录。 */
function serviceImagePath(pathName, env = process.env) {
  let s = String(pathName || '').trim();
  if (!s) return null;
  if (s.startsWith('"')) {
    const end = s.indexOf('"', 1);
    s = end > 0 ? s.slice(1, end) : s.slice(1);
  }
  s = s.replace(/^\\\?\?\\/, '');
  s = s.replace(/^\\SystemRoot\\/i, '%SystemRoot%\\');
  if (/^system32\\/i.test(s)) s = `%SystemRoot%\\${s}`;
  s = s.replace(/%([^%]+)%/g, (m, n) => {
    const key = Object.keys(env).find(k => k.toLowerCase() === n.toLowerCase());
    return key ? env[key] : m;
  });
  return s;
}

function isUnderWindowsDir(pathName, env = process.env) {
  const p = serviceImagePath(pathName, env);
  if (!p) return null;
  const root = String(env.SystemRoot || env.windir || 'C:\\Windows').replace(/[\\/]+$/, '').toLowerCase();
  return p.toLowerCase().startsWith(root + '\\');
}

function buildStartup(raw, env = process.env) {
  const idx = approvedIndex(raw);
  const startupFolder = H.arr(raw.startupFolder).map(f => {
    let target = H.nonEmpty(f.target);
    const args = H.nonEmpty(f.arguments);
    if (target && args) target = `${target} ${args}`;
    const scope = f.scope === 'common' ? 'common' : 'user';
    const name = String(f.name || '');
    return {
      scope, name, target: target ? H.truncate(H.redactSecrets(target), 300) : null,
      enabled: lookupEnabled(idx, scope === 'common' ? 'HKLM' : 'HKCU', 'StartupFolder', name),
    };
  });
  const runKeys = H.arr(raw.runKeys).map(r => {
    const hive = r.hive;
    const name = String(r.name || '');
    return {
      hive, name, command: H.truncate(H.redactSecrets(r.command || ''), 300),
      enabled: lookupEnabled(idx, hive, hive === 'HKLM32' ? 'Run32' : 'Run', name),
    };
  });
  const scheduledTasks = H.arr(raw.tasks).map(t => ({
    path: String(t.path || ''),
    name: String(t.name || ''),
    state: String(t.state || ''),
    actions: H.truncate(H.redactSecrets(t.actions || ''), TASK_ACTION_MAX),
  }));
  let unknownPath = 0;
  const services = [];
  for (const s of H.arr(raw.services)) {
    const under = isUnderWindowsDir(s.pathName, env);
    if (under === null) { unknownPath++; continue; }
    if (under) continue;
    if (s.state !== 'Running' && s.startMode !== 'Auto') continue;
    services.push({ name: s.name, displayName: s.displayName || null, status: s.state || null, startType: s.startMode || null });
  }
  services.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return { startup: { startupFolder, runKeys, scheduledTasks, services }, unknownServicePaths: unknownPath };
}

/** 勿动名单命中。服务按全部服务匹配（Hyper-V 等位于 System32，不在上面的非 Windows 服务清单里）。 */
function findProtectedHits(config, { startup, rawServices, procs }) {
  const rules = compileProtected(config);
  const hits = [];
  const seen = new Set();
  const check = (kind, name, ...texts) => {
    for (const r of rules) {
      if (!texts.some(t => t && r.re.test(String(t)))) continue;
      const key = `${kind}|${String(name).toLowerCase()}|${r.reason}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({ kind, name: String(name), reason: r.reason });
    }
  };
  for (const f of startup.startupFolder) check('startup', f.name, f.name, f.target);
  for (const k of startup.runKeys) check('runKey', k.name, k.name);
  for (const t of startup.scheduledTasks) check('task', t.name, t.name);
  for (const s of H.arr(rawServices)) check('service', s.name, s.name, s.displayName);
  for (const p of H.arr(procs)) check('process', p.name, p.name);
  return hits;
}

// ---------- 采集 ----------

async function run(ctx) {
  const config = ctx.config || {};
  const data = {
    sampledAt: null, cpuWindowSec: CPU_WINDOW_SEC, logicalProcessors: null,
    excludedPids: [process.pid], groups: [], top: [],
    totals: { processCount: null, nodeCount: null, pythonCount: null },
    startup: { startupFolder: [], runKeys: [], scheduledTasks: [], services: [] },
    protectedHits: [],
  };

  ctx.progress(5, `进程快照与 CPU 采样（约 ${CPU_WINDOW_SEC} 秒窗口）`);
  const pr = await U.pwshJson(PS_PROCESSES.replace('__WINDOW_MS__', String(CPU_WINDOW_SEC * 1000)), { timeoutMs: 90000, signal: ctx.signal });
  ctx.addEvidence('进程快照与 CPU 采样（单次 pwsh）', pr.res, {
    command: `pwsh -NoProfile: Get-Process TotalProcessorTime 两次（间隔 ${CPU_WINDOW_SEC} 秒）; Get-CimInstance Win32_Process（不取 CommandLine）`,
    note: pr.ok ? null : pr.error,
  });
  let procs = [];
  if (pr.ok) {
    const a = analyzeProcesses(pr.data, { config, selfPid: process.pid });
    procs = a.procs;
    Object.assign(data, {
      sampledAt: a.sampledAt, logicalProcessors: a.logicalProcessors, excludedPids: a.excludedPids,
      groups: a.groups, top: a.top, totals: a.totals,
    });
    ctx.addLimit(`进程 CPU 是约 ${CPU_WINDOW_SEC} 秒窗口的快照，不代表长期负载；工作集可能包含共享页`);
    if (a.coverage.noExe || a.coverage.noCpu) {
      ctx.addLimit(`${a.coverage.noExe} 个进程读不到可执行路径、${a.coverage.noCpu} 个读不到 CPU 时间（系统或受保护进程，未提权），这些进程只按名称归组，CPU 记为未知`);
    }
  } else {
    ctx.addError('processes', pr.error);
    ctx.addLimit('进程快照失败：进程归组、Top 与计数未知');
  }

  if (ctx.aborted()) {
    ctx.addLimit('巡检被取消：启动项、计划任务与服务未采集');
    return data;
  }

  ctx.progress(60, '读取启动文件夹、Run 键、计划任务与服务');
  const sr = await U.pwshJson(PS_STARTUP, { timeoutMs: 90000, signal: ctx.signal });
  ctx.addEvidence('启动项/计划任务/服务查询（单次 pwsh）', sr.res, {
    command: 'pwsh -NoProfile: GetFolderPath Startup/CommonStartup + CreateShortcut; Get-Item ...\\CurrentVersion\\Run; Registry.OpenSubKey StartupApproved（只读首字节）; Get-ScheduledTask; Get-CimInstance Win32_Service',
    note: sr.ok ? null : sr.error,
  });
  let rawServices = [];
  if (sr.ok) {
    H.recordSteps(ctx, sr.data.steps, 'processes/');
    for (const s of H.arr(sr.data.steps)) {
      if (s.ok) continue;
      ctx.addError(s.name, s.error);
      ctx.addLimit(STARTUP_LIMITS[s.name] || `${s.name} 查询失败`);
    }
    for (const f of H.arr(sr.data.startupFolder)) {
      if (f.error) ctx.addError('startupFolder', `${f.name}: ${f.error}`);
    }
    const b = buildStartup(sr.data);
    data.startup = b.startup;
    rawServices = H.arr(sr.data.services);
    if (b.unknownServicePaths) ctx.addLimit(`${b.unknownServicePaths} 个服务读不到程序路径（权限），未纳入非 Windows 服务清单`);
    if (sr.data.isAdmin === false) ctx.addLimit('非管理员会话：计划任务只列出当前用户有权读取的部分');
    const approvedStep = H.stepMap(sr.data).get('startupApproved');
    if (!approvedStep) ctx.addLimit(STARTUP_LIMITS.startupApproved);
    else if (approvedStep.ok === true) {
      const denied = H.arr(sr.data.startupApprovedDenied);
      if (denied.length) ctx.addLimit(`部分 StartupApproved 键读不到（${denied.join('、')}），这些范围的启动项启用状态未知`);
      const unknown = [...data.startup.startupFolder, ...data.startup.runKeys].filter(x => x.enabled == null).length;
      if (!denied.length && unknown) {
        ctx.addLimit(`${unknown} 个启动项的 StartupApproved 首字节不在已知集合（02/06 为启用，01/03/07 为禁用），启用状态记为未知`);
      }
    }
  } else {
    ctx.addError('startup', sr.error);
    ctx.addLimit('启动项、计划任务与服务查询失败：本部分未知，不代表没有启动项');
  }

  data.protectedHits = findProtectedHits(config, { startup: data.startup, rawServices, procs });
  ctx.progress(100, `进程 ${data.totals.processCount ?? '?'} 个，计划任务 ${data.startup.scheduledTasks.length} 个`);
  return data;
}

module.exports = {
  id: 'processes', run,
  analyzeProcesses, buildStartup, findProtectedHits, serviceImagePath, isUnderWindowsDir, startupEnabledFromByte,
  PS_PROCESSES, PS_STARTUP, CPU_WINDOW_SEC,
};
