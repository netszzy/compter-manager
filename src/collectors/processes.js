'use strict';
// 进程与启动项。进程只取路径和内存/CPU，不取 CommandLine（可能含密钥）。
// 启动项、Run 键、计划任务、服务均为只读查询；.lnk 只用 CreateShortcut 读属性，不调用 Save()。

const U = require('../util');
const H = require('./_sys-helpers');

const CPU_WINDOW_SEC = 3;
const TOP_N = 25;
const TASK_ACTION_MAX = 160;

// ---------- 落盘前的脱敏（调用侧补救） ----------
// _sys-helpers.js 的 redactSecrets 是黑名单式，实测漏掉短口令标志与 KEY=值 / 头字段形态。
// 这里在调用侧补上；补不全的部分靠 show() 的口径说明写进报告，不假装已彻底脱敏。
const SECRET_SHORT_FLAG = /((?:^|\s)(?:-{1,2}|\/)(?:p|pass|password|pwd|pw)(?:[=:]\s*|\s+))("[^"]*"|'[^']*'|[^\s"']+)/gi;
const SECRET_KV = /(^|[\s"'(])([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[-_]?key|credential|authorization|access[-_]?key)[A-Za-z0-9_.-]*)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s"']+)/gi;

function redactExtra(s) {
  if (s == null) return s;
  return String(s)
    .replace(SECRET_SHORT_FLAG, '$1***')
    .replace(SECRET_KV, '$1$2$3***');
}

/** 落盘口径：redactSecrets + 本文件补充形态，再截断。链式调用只在这里出现一次，避免各处漏一步。 */
function show(s, max = COMMAND_MAX) {
  return H.truncate(H.redactSecrets(redactExtra(s)), max);
}

// 环境变量大小写无关读取（Windows 上 SystemRoot / systemroot 都可能出现）。
function envGet(env, name) {
  const key = Object.keys(env || {}).find(k => k.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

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
function Probe-AppxLocations([System.Collections.IDictionary]$map) {
  # 只读兜底：Get-AppxPackage 不加载 Shell，也不改动任何包；失败返回异常类型名，调用方记为限制。
  try {
    foreach ($p in @(Get-AppxPackage -ErrorAction Stop)) {
      $fn = [string]$p.PackageFullName
      if ($fn -and -not $map.Contains($fn)) {
        $map[$fn] = [ordered]@{ root = [string]$p.InstallLocation; pfn = [string]$p.PackageFamilyName }
      }
    }
    return $null
  } catch { return $_.Exception.GetType().Name }
}
function Split-PackageFamilyName([string]$fullName) {
  # 包全名形如 Name_Version_Arch__PublisherHash，家庭名是 Name_PublisherHash；PublisherHash 是末尾 13 位小写字母数字段。
  # 认不出该段时返回 null（由调用方记为未覆盖），不猜一个名字去读 State。
  $parts = @($fullName -split '_')
  for ($i = $parts.Count - 1; $i -ge 1; $i--) {
    if ($parts[$i] -cmatch '^[a-z0-9]{13}$') { return ($parts[0], $parts[$i] -join '_') }
  }
  return $null
}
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
# 源名取自对 Mole 0.14.0 的 StartupSource 枚举（15 个成员，声明序 0..14，见 docs/CONTRACT.md §2.2）。
# 每个来源用 OpenSubKey(path, $false) 打开：抛异常=读不到（权限），返回 null=键不存在，
# 两种情况都只记错误并继续，绝不把未知写成「没有」。
Step 'runOnce' 'Registry.OpenSubKey HKCU/HKLM/HKLM32 ...\CurrentVersion\RunOnce（只读值名与值）' {
  $list = [System.Collections.Generic.List[object]]::new()
  $errs = [System.Collections.Generic.List[object]]::new()
  $specs = @(
    @('HKCU', [Microsoft.Win32.Registry]::CurrentUser, 'Software\Microsoft\Windows\CurrentVersion\RunOnce'),
    @('HKLM', [Microsoft.Win32.Registry]::LocalMachine, 'Software\Microsoft\Windows\CurrentVersion\RunOnce'),
    @('HKLM32', [Microsoft.Win32.Registry]::LocalMachine, 'Software\WOW6432Node\Microsoft\Windows\CurrentVersion\RunOnce')
  )
  foreach ($s in $specs) {
    $key = $null
    try { $key = $s[1].OpenSubKey($s[2], $false) }
    catch { $errs.Add([ordered]@{ hive = $s[0]; path = $s[2]; reason = $_.Exception.GetType().Name }); continue }
    if ($null -eq $key) { $errs.Add([ordered]@{ hive = $s[0]; path = $s[2]; reason = 'NotFound' }); continue }
    try {
      foreach ($n in @($key.GetValueNames())) {
        if (-not $n) { continue }
        $list.Add([ordered]@{ hive = $s[0]; name = $n; command = [string]$key.GetValue($n) })
      }
    } catch { $errs.Add([ordered]@{ hive = $s[0]; path = $s[2]; reason = $_.Exception.GetType().Name }) }
    finally { $key.Close() }
  }
  $out.runOnce = $list
  $out.runOnceErrors = $errs
}
Step 'policyRun' 'Registry.OpenSubKey HKCU/HKLM ...\CurrentVersion\Policies\Explorer\Run（只读，策略托管项单独成组）' {
  $list = [System.Collections.Generic.List[object]]::new()
  $errs = [System.Collections.Generic.List[object]]::new()
  $specs = @(
    @('HKCU', [Microsoft.Win32.Registry]::CurrentUser, 'Software\Microsoft\Windows\CurrentVersion\Policies\Explorer\Run'),
    @('HKLM', [Microsoft.Win32.Registry]::LocalMachine, 'Software\Microsoft\Windows\CurrentVersion\Policies\Explorer\Run')
  )
  foreach ($s in $specs) {
    $key = $null
    try { $key = $s[1].OpenSubKey($s[2], $false) }
    catch { $errs.Add([ordered]@{ hive = $s[0]; path = $s[2]; reason = $_.Exception.GetType().Name }); continue }
    if ($null -eq $key) { $errs.Add([ordered]@{ hive = $s[0]; path = $s[2]; reason = 'NotFound' }); continue }
    try {
      foreach ($n in @($key.GetValueNames())) {
        if (-not $n) { continue }
        $list.Add([ordered]@{ hive = $s[0]; name = $n; command = [string]$key.GetValue($n) })
      }
    } catch { $errs.Add([ordered]@{ hive = $s[0]; path = $s[2]; reason = $_.Exception.GetType().Name }) }
    finally { $key.Close() }
  }
  $out.policyRun = $list
  $out.policyRunErrors = $errs
}
Step 'winlogon' 'Registry.OpenSubKey HKLM/HKCU ...\Windows NT\CurrentVersion\Winlogon（只读 Userinit/Shell 的值与存在性）' {
  $list = [System.Collections.Generic.List[object]]::new()
  $errs = [System.Collections.Generic.List[object]]::new()
  $specs = @(
    @('HKLM', [Microsoft.Win32.Registry]::LocalMachine, 'Software\Microsoft\Windows NT\CurrentVersion\Winlogon'),
    @('HKCU', [Microsoft.Win32.Registry]::CurrentUser, 'Software\Microsoft\Windows NT\CurrentVersion\Winlogon')
  )
  foreach ($s in $specs) {
    $key = $null
    try { $key = $s[1].OpenSubKey($s[2], $false) }
    catch { $errs.Add([ordered]@{ hive = $s[0]; path = $s[2]; reason = $_.Exception.GetType().Name }); continue }
    if ($null -eq $key) { $errs.Add([ordered]@{ hive = $s[0]; path = $s[2]; reason = 'NotFound' }); continue }
    try {
      $names = @($key.GetValueNames())
      foreach ($v in @('Userinit', 'Shell')) {
        $hit = @($names | Where-Object { $_ -ieq $v })
        $val = $null
        if ($hit.Count -gt 0) {
          try { $val = [string]$key.GetValue($hit[0]) }
          catch { $errs.Add([ordered]@{ hive = $s[0]; path = $v; reason = $_.Exception.GetType().Name }) }
        }
        $list.Add([ordered]@{ hive = $s[0]; name = $v; present = ($hit.Count -gt 0); command = $val })
      }
    } catch { $errs.Add([ordered]@{ hive = $s[0]; path = $s[2]; reason = $_.Exception.GetType().Name }) }
    finally { $key.Close() }
  }
  $out.winlogon = $list
  $out.winlogonErrors = $errs
}
Step 'startupApproved' 'Registry.OpenSubKey StartupApproved Run/Run32/RunOnce/StartupFolder（只读首字节）' {
  $list = [System.Collections.Generic.List[object]]::new()
  $denied = [System.Collections.Generic.List[string]]::new()
  $opened = [System.Collections.Generic.List[string]]::new()
  $specs = @(
    @('HKCU', 'Run', [Microsoft.Win32.Registry]::CurrentUser, 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'),
    @('HKCU', 'StartupFolder', [Microsoft.Win32.Registry]::CurrentUser, 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder'),
    @('HKCU', 'RunOnce', [Microsoft.Win32.Registry]::CurrentUser, 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\RunOnce'),
    @('HKLM', 'Run', [Microsoft.Win32.Registry]::LocalMachine, 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'),
    @('HKLM', 'StartupFolder', [Microsoft.Win32.Registry]::LocalMachine, 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder'),
    @('HKLM', 'RunOnce', [Microsoft.Win32.Registry]::LocalMachine, 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\RunOnce'),
    @('HKLM32', 'Run32', [Microsoft.Win32.Registry]::LocalMachine, 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run32')
  )
  foreach ($s in $specs) {
    $key = $null
    try { $key = $s[2].OpenSubKey($s[3], $false) }
    catch { $denied.Add("$($s[0]):$($s[1])"); continue }
    if ($null -eq $key) { continue }
    $opened.Add("$($s[0]):$($s[1])")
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
  $out.startupApprovedOpened = $opened
}
Step 'packagedTasks' 'Registry.OpenSubKey AppModel Repository\Packages；包内 AppxManifest.xml 的 windows.startupTask 扩展；SystemAppData\<PFN>\<TaskId> 的 State（Get-AppxPackage 只读兜底）' {
  $list = [System.Collections.Generic.List[object]]::new()
  $errs = [System.Collections.Generic.List[object]]::new()
  $repoRel = 'Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages'
  $sysRel = 'Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\SystemAppData'
  $appxLocations = @{}
  $appxProbed = $false
  $appxError = $null
  $pkgNames = @()
  $repo = $null
  try { $repo = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($repoRel, $false) }
  catch { $errs.Add([ordered]@{ stage = 'repository'; name = $repoRel; reason = $_.Exception.GetType().Name }) }
  if ($null -eq $repo) { $errs.Add([ordered]@{ stage = 'repository'; name = $repoRel; reason = 'NotFound' }) }
  if ($null -ne $repo) {
    try { $pkgNames = @($repo.GetSubKeyNames()) }
    catch { $errs.Add([ordered]@{ stage = 'repository'; name = $repoRel; reason = $_.Exception.GetType().Name }) }
  } else {
    # 注册表路径不可用才用 Get-AppxPackage 枚举包；两条路都失败时由 JS 侧记为「未知」，不能记成「没有启动任务」。
    $appxError = Probe-AppxLocations $appxLocations
    $appxProbed = $true
    if ($appxError) { $errs.Add([ordered]@{ stage = 'appx'; name = 'Get-AppxPackage'; reason = $appxError }) }
    else { $pkgNames = @($appxLocations.Keys) }
  }
  $noRoot = 0
  $noManifest = 0
  $manifestErrors = 0
  foreach ($pkg in $pkgNames) {
    if (-not $pkg) { continue }
    $root = $null
    if ($null -ne $repo) {
      $pk = $null
      try { $pk = $repo.OpenSubKey($pkg, $false) } catch { }
      if ($null -ne $pk) {
        try { $root = [string]$pk.GetValue('PackageRootFolder') } catch { }
        finally { $pk.Close() }
      }
    }
    if (-not $root -and -not $appxProbed) {
      $appxError = Probe-AppxLocations $appxLocations
      $appxProbed = $true
      if ($appxError) { $errs.Add([ordered]@{ stage = 'appx'; name = 'Get-AppxPackage'; reason = $appxError }) }
    }
    if (-not $root -and $appxProbed) { $root = [string]$appxLocations[$pkg].root }
    if (-not $root) { $noRoot++; continue }
    $manifest = Join-Path $root 'AppxManifest.xml'
    if (-not (Test-Path -LiteralPath $manifest)) { $noManifest++; continue }
    $doc = $null
    try { $doc = [xml](Get-Content -LiteralPath $manifest -Raw -ErrorAction Stop) }
    catch { $manifestErrors++; $errs.Add([ordered]@{ stage = 'manifest'; name = $pkg; reason = $_.Exception.GetType().Name }); continue }
    $pfn = $null
    if ($appxProbed -and $appxLocations.Contains($pkg)) { $pfn = [string]$appxLocations[$pkg].pfn }
    if (-not $pfn) { $pfn = Split-PackageFamilyName $pkg }
    # 命名空间前缀（uap:/windows:）在不同清单里不稳定，一律按 LocalName 匹配，不做前缀假设。
    foreach ($el in @($doc.SelectNodes('//*'))) {
      if ($el.LocalName -ne 'Extension') { continue }
      if ($el.GetAttribute('Category') -ine 'windows.startupTask') { continue }
      $app = $null
      $anc = $el.ParentNode
      while ($null -ne $anc) {
        if ($anc.LocalName -eq 'Application') { $app = $anc.GetAttribute('Id'); break }
        $anc = $anc.ParentNode
      }
      foreach ($child in @($el.SelectNodes('.//*'))) {
        if ($child.LocalName -ne 'StartupTask') { continue }
        $taskId = [string]$child.GetAttribute('TaskId')
        if (-not $taskId) { $taskId = [string]$el.GetAttribute('TaskId') }
        $disp = [string]$child.GetAttribute('DisplayName')
        $flags = [string]$child.GetAttribute('Flags')
        if (-not $flags) { $flags = [string]$el.GetAttribute('Flags') }
        $mEnabled = $null
        $mRaw = [string]$child.GetAttribute('Enabled')
        if ($mRaw -ieq 'true') { $mEnabled = $true } elseif ($mRaw -ieq 'false') { $mEnabled = $false }
        # State 是 DWORD：0=Disabled、1=Enabled（StartupTaskState）。其余取值不猜，只原样保留。
        $state = $null
        $statePresent = $false
        $stateError = $null
        foreach ($cand in @(@($pfn, $pkg) | Where-Object { $_ })) {
          if ($statePresent) { break }
          $sk = $null
          try { $sk = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("$sysRel\$cand\$taskId", $false) }
          catch { $stateError = $_.Exception.GetType().Name; $errs.Add([ordered]@{ stage = 'state'; name = "$cand\$taskId"; reason = $stateError }) }
          if ($null -eq $sk) { continue }
          try {
            $hitState = @($sk.GetValueNames() | Where-Object { $_ -ieq 'State' })
            if ($hitState.Count -gt 0) {
              $statePresent = $true
              $stateError = $null
              try {
                if ($sk.GetValueKind($hitState[0]) -eq [Microsoft.Win32.RegistryValueKind]::DWord) { $state = [int]$sk.GetValue($hitState[0]) }
                else { $stateError = 'NotDWord' }
              } catch { $stateError = $_.Exception.GetType().Name }
            }
          } catch { $stateError = $_.Exception.GetType().Name }
          finally { $sk.Close() }
        }
        $list.Add([ordered]@{
          package = $pkg; familyName = $pfn; applicationId = $app; name = $taskId
          displayName = $disp; flags = $flags; manifestEnabled = $mEnabled; root = $root
          statePresent = $statePresent; state = $state; stateError = $stateError
        })
      }
    }
  }
  if ($null -ne $repo) { $repo.Close() }
  $out.packagedTasks = $list
  $out.packagedTaskErrors = $errs
  $out.packagedTasksNoRoot = $noRoot
  $out.packagedTasksNoManifest = $noManifest
  $out.packagedTasksManifestErrors = $manifestErrors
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
  runOnce: 'RunOnce 注册表键读取失败：RunOnce 启动项未知，不代表没有 RunOnce 项',
  policyRun: '策略 Run 键读取失败：策略托管启动项未知，不代表没有策略启动项',
  winlogon: 'Winlogon 键读取失败：Userinit/Shell 未知',
  packagedTasks: '打包（UWP）启动任务枚举失败：注册表 Repository 与 Get-AppxPackage 两条路都不可用，不代表没有启动任务',
  startupApproved: '启动文件夹与 Run 键按登记列出，未区分任务管理器中已禁用的启动项（StartupApproved）',
  scheduledTasks: 'Get-ScheduledTask 失败：计划任务未知',
  services: 'Win32_Service 查询失败：服务清单未知',
};

// Mole 0.14.0 的 Mole.Core.Startup.StartupSource 枚举名（声明序 0..14，共 15 个源）。
// 采集结果里的 source 只能取这些名字，取值即声明序，不再自造别名。
const MOLE_STARTUP_SOURCES = [
  'UserRun', 'MachineRun', 'MachineRun32', 'UserStartupFolder', 'CommonStartupFolder',
  'PackagedTask', 'ScheduledTask', 'Service', 'UserRunOnce', 'MachineRunOnce', 'MachineRunOnce32',
  'UserPolicyRun', 'MachinePolicyRun', 'UserWinlogon', 'MachineWinlogon',
];
const SCOPE_BY_HIVE = { HKCU: 'user', HKLM: 'machine', HKLM32: 'machine32' };
const SOURCE_BY_RUN_HIVE = { HKCU: 'UserRun', HKLM: 'MachineRun', HKLM32: 'MachineRun32' };
const SOURCE_BY_STARTUP_SCOPE = { user: 'UserStartupFolder', common: 'CommonStartupFolder' };
const SOURCE_BY_RUNONCE_HIVE = { HKCU: 'UserRunOnce', HKLM: 'MachineRunOnce', HKLM32: 'MachineRunOnce32' };
const SOURCE_BY_POLICY_HIVE = { HKCU: 'UserPolicyRun', HKLM: 'MachinePolicyRun' };
const SOURCE_BY_WINLOGON_HIVE = { HKCU: 'UserWinlogon', HKLM: 'MachineWinlogon' };
const COMMAND_MAX = 300;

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

/**
 * 打包（UWP）启动任务的 State 是 DWORD，取值按 Windows.Foundation StartupTaskState：
 * 0=Disabled、1=Enabled。2/3/4（DisabledByPolicy、EnabledWithLimits、NotDisabledForQuickLaunch）
 * 只在逆向结论里是推断，读不到就记 null（未知），不当成禁用也不当成启用。
 */
function packagedEnabledFromState(state) {
  if (state == null || state === '' || typeof state === 'boolean') return null;
  const n = Number(state);
  if (!Number.isInteger(n)) return null;
  if (n === 0) return false;
  if (n === 1) return true;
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
  // opened：确认「这个 StartupApproved 子键真的存在」。旧巡检没有该字段时视为没把握，只走宽松的 lookupEnabled。
  const openedKnown = Array.isArray(raw && raw.startupApprovedOpened) || !!(raw && raw.startupApprovedOpened);
  const opened = new Set(H.arr(raw && raw.startupApprovedOpened).map(s => String(s)));
  return { collected, map, denied, openedKnown, opened };
}

/** 没有记录且该键可读：Windows 默认启用。键读不到、未采集或首字节未知：null。 */
function lookupEnabled(idx, hive, kind, name) {
  if (!idx.collected) return null;
  if (idx.denied.has(`${hive}:${kind}`)) return null;
  const key = `${hive}|${kind}|${String(name).toLowerCase()}`;
  if (!idx.map.has(key)) return true;
  return startupEnabledFromByte(idx.map.get(key));
}

/**
 * 严格口径：只有确认该 StartupApproved 子键存在时，「没有记录」才等于启用。
 * 键不存在（例如本机没有 RunOnce 记录时 Explorer 未必建该键）记 null，不写成 true。
 */
function lookupEnabledStrict(idx, hive, kind, name) {
  if (!idx.collected || !idx.openedKnown) return null;
  if (idx.denied.has(`${hive}:${kind}`) || !idx.opened.has(`${hive}:${kind}`)) return null;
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
    createdAt: Number.isFinite(Number(p.created)) ? Number(p.created) : null,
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

/** 把 PowerShell 记下的键级错误按「权限拒绝 / 键不存在 / 其它」分开，口径不同不能混成一句。 */
const DENIED_EXCEPTIONS = new Set(['UnauthorizedAccessException', 'SecurityException']);
function describeKeyErrors(errors) {
  const denied = [];
  const missing = [];
  const other = [];
  for (const e of errors) {
    if (!e) continue;
    const who = [e.hive, e.stage, e.name, e.path].filter(Boolean).map(String).join(' ');
    const reason = String(e.reason || 'Unknown');
    if (reason === 'NotFound') missing.push(who);
    else if (DENIED_EXCEPTIONS.has(reason)) denied.push(`${who} AccessDenied`);
    else other.push(`${who} ${reason}`);
  }
  return { denied, missing, other };
}

function buildStartup(raw, env = process.env) {
  const idx = approvedIndex(raw);
  // 勿动名单要用「脱敏 + 截断之前」的原始串匹配（标识 token 可能正好被 *** 吃掉或落在截断之外）。
  // matchIndex 只在内存里传给 findProtectedHits，绝不进 data/报告。
  const matchIndex = [];
  const remember = (kind, name, texts) => matchIndex.push({ kind, name: String(name || ''), texts: texts.filter(Boolean) });
  const startupFolder = H.arr(raw.startupFolder).map(f => {
    let target = H.nonEmpty(f.target);
    const args = H.nonEmpty(f.arguments);
    if (target && args) target = `${target} ${args}`;
    const scope = f.scope === 'common' ? 'common' : 'user';
    const name = String(f.name || '');
    remember('startup', name, [name, target]);
    return {
      scope, source: SOURCE_BY_STARTUP_SCOPE[scope] || null, name,
      target: target ? show(target, COMMAND_MAX) : null,
      enabled: lookupEnabled(idx, scope === 'common' ? 'HKLM' : 'HKCU', 'StartupFolder', name),
    };
  });
  const runKeys = H.arr(raw.runKeys).map(r => {
    const hive = r.hive;
    const name = String(r.name || '');
    remember('runKey', name, [name, r.command]);
    return {
      hive, source: SOURCE_BY_RUN_HIVE[hive] || null, name,
      command: show(r.command || '', COMMAND_MAX),
      enabled: lookupEnabled(idx, hive, hive === 'HKLM32' ? 'Run32' : 'Run', name),
    };
  });
  const runOnce = H.arr(raw.runOnce).map(r => {
    const hive = String(r.hive || '');
    const source = SOURCE_BY_RUNONCE_HIVE[hive] || null;
    const name = String(r.name || '');
    return {
      scope: SCOPE_BY_HIVE[hive] || null, source, name,
      command: show(r.command || '', COMMAND_MAX),
      // RunOnce 的禁用标志写在 StartupApproved\RunOnce（机器 32 位项同样落在 HKLM 那一个键上）。
      enabled: lookupEnabledStrict(idx, hive, 'RunOnce', name),
    };
  });
  const policyRun = H.arr(raw.policyRun).map(r => {
    const hive = String(r.hive || '');
    const source = SOURCE_BY_POLICY_HIVE[hive] || null;
    // 策略托管项（Mole 的 IsPolicyManaged）没有任务管理器禁用标志：存在是事实，启用与否是未知。
    return {
      scope: SCOPE_BY_HIVE[hive] || null, source, name: String(r.name || ''),
      command: show(r.command || '', COMMAND_MAX),
      enabled: null,
    };
  });
  const winlogon = H.arr(raw.winlogon).map(w => {
    const hive = String(w.hive || '');
    const source = SOURCE_BY_WINLOGON_HIVE[hive] || null;
    const value = H.nonEmpty(w.command);
    // Winlogon 的 Userinit/Shell 没有启用/禁用标志，只报值与存在性：enabled 记 null，不记 true。
    return {
      scope: SCOPE_BY_HIVE[hive] || null, source, name: String(w.name || ''),
      present: w.present === true,
      command: value ? show(value, COMMAND_MAX) : null,
      enabled: null,
    };
  });
  const packagedTasks = H.arr(raw.packagedTasks).map(p => {
    // Number(null) === 0、Number(true) === 1，所以先看 statePresent 与值类型，绝不把「读不到」折成 0（禁用）。
    const state = p.statePresent
      && (typeof p.state === 'number' || typeof p.state === 'string')
      && p.state !== '' && Number.isInteger(Number(p.state))
      ? Number(p.state)
      : null;
    return {
      scope: 'user', source: 'PackagedTask',
      name: String(p.name || ''),
      packageFamilyName: H.nonEmpty(p.familyName),
      packageFullName: H.nonEmpty(p.package),
      applicationId: H.nonEmpty(p.applicationId),
      displayName: H.nonEmpty(p.displayName),
      flags: H.nonEmpty(p.flags),
      manifestEnabled: typeof p.manifestEnabled === 'boolean' ? p.manifestEnabled : null,
      target: show(H.nonEmpty(p.root) || '', COMMAND_MAX) || null,
      state,
      enabled: packagedEnabledFromState(state),
    };
  });
  const scheduledTasks = H.arr(raw.tasks).map(t => {
    const name = String(t.name || '');
    remember('task', name, [name, t.actions]);
    return {
      path: String(t.path || ''),
      source: 'ScheduledTask',
      name,
      state: String(t.state || ''),
      actions: show(t.actions || '', TASK_ACTION_MAX),
    };
  });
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

  const limits = startupSourceLimits(raw, { runOnce, policyRun, winlogon, packagedTasks }, idx);
  return {
    startup: { startupFolder, runKeys, runOnce, policyRun, winlogon, packagedTasks, scheduledTasks, services },
    unknownServicePaths: unknownPath,
    startupLimits: limits,
  };
}

/** 新增四类源的覆盖限制：键读不到、清单读不到、State 缺失或取值未知都要说清，不能只留空数组。 */
function startupSourceLimits(raw, lists, idx) {
  const limits = [];
  const pushKeyErrors = (label, key) => {
    const d = describeKeyErrors(H.arr(raw[key]));
    if (d.denied.length) limits.push(`${label} 键无法打开：${d.denied.join('、')}，该来源的启动项未知`);
    if (d.other.length) limits.push(`${label} 键读取失败：${d.other.join('、')}，该来源的启动项未知`);
    if (d.missing.length) limits.push(`${label} 键不存在：${d.missing.join('、')}（该来源没有登记项，不是被禁用）`);
  };
  pushKeyErrors('RunOnce', 'runOnceErrors');
  pushKeyErrors('策略 Run', 'policyRunErrors');
  pushKeyErrors('Winlogon', 'winlogonErrors');

  if (lists.runOnce.length && !idx.openedKnown) {
    limits.push('本次未记录 StartupApproved\\RunOnce 键是否存在，RunOnce 的启用状态全部记为未知');
  } else if (lists.runOnce.length) {
    const approvedHive = r => (r.scope === 'user' ? 'HKCU' : (r.scope === 'machine' || r.scope === 'machine32') ? 'HKLM' : null);
    const needed = [...new Set(lists.runOnce.map(approvedHive).filter(Boolean))].map(h => `${h}:RunOnce`);
    const unknown = needed.filter(h => !idx.opened.has(h));
    if (unknown.length) limits.push(`StartupApproved\\RunOnce 读不到或不存在（${unknown.join('、')}），这些 RunOnce 项的启用状态记为未知`);
    const byteUnknown = lists.runOnce.filter(r => {
      const h = approvedHive(r);
      return r.enabled === null && h && idx.opened.has(`${h}:RunOnce`) && idx.map.has(`${h}|RunOnce|${r.name.toLowerCase()}`);
    }).length;
    if (byteUnknown) limits.push(`${byteUnknown} 个 RunOnce 项的 StartupApproved 首字节不在已知集合，启用状态记为未知`);
  }
  if (lists.policyRun.length) {
    limits.push('策略 Run（Policies\\Explorer\\Run）是策略托管项，单独成组，不并入普通 Run；该来源没有任务管理器禁用标志，enabled 记为未知');
  }
  if (lists.winlogon.length) {
    limits.push('Winlogon 的 Userinit/Shell 只读取值与存在性，本工具不写任何值；该来源没有启用/禁用标志，enabled 记为未知');
  }

  const pe = [];
  const packErrs = H.arr(raw.packagedTaskErrors);
  for (const e of packErrs.slice(0, 12)) {
    if (!e) continue;
    const reason = String(e.reason || 'Unknown');
    pe.push(`${e.stage || 'packaged'} ${reason === 'NotFound' ? '键不存在' : reason === 'UnauthorizedAccessException' ? 'AccessDenied' : reason}`);
  }
  if (pe.length) limits.push(`打包启动任务部分读取失败：${pe.join('、')}${packErrs.length > 12 ? `（共 ${packErrs.length} 条）` : ''}，未覆盖的包不代表没有启动任务`);
  const noRoot = Number(raw.packagedTasksNoRoot) || 0;
  const noManifest = Number(raw.packagedTasksNoManifest) || 0;
  const manifestErrors = Number(raw.packagedTasksManifestErrors) || 0;
  const skipped = noRoot + noManifest + manifestErrors;
  if (skipped) limits.push(`${skipped} 个包定位不到 AppxManifest.xml（PackageRootFolder 缺失 ${noRoot}、清单不存在 ${noManifest}、清单解析失败 ${manifestErrors}），这些包的启动任务未覆盖`);
  if (lists.packagedTasks.length) {
    const noState = lists.packagedTasks.filter(p => p.state === null).length;
    const unmapped = lists.packagedTasks.filter(p => p.state !== null && p.enabled === null).length;
    if (noState) limits.push(`${noState} 个打包启动任务读不到 SystemAppData 的 State DWORD（缺失、被拒绝或不是 DWORD），启用状态记为未知`);
    if (unmapped) limits.push(`${unmapped} 个打包启动任务的 State 取值不在已证实集合（0=禁用、1=启用；2/3/4 与 StartupTaskState 的对应关系仍是推断），启用状态记为未知`);
    limits.push('AppxManifest.xml 里的 Enabled 是清单默认值，不代表本机当前状态，已单独保留在 manifestEnabled 字段；DisplayName 的 ms-resource: 形式未解析');
  }
  return limits;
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
  // 未覆盖：RunOnce / 策略 Run / Winlogon / 打包启动任务四类新增源没有对应的 protectedHits.kind
  // （§2.2 的 kind 枚举里没有它们，补 kind 需要先定契约），因此不会命中勿动名单。
  // 采集层与动作层要按这两条分开对待：新增源只用于报告与核对，删除许可仍只走已定义的 kind。
  return hits;
}

// ---------- 采集 ----------

async function run(ctx) {
  const config = ctx.config || {};
  const data = {
    sampledAt: null, cpuWindowSec: CPU_WINDOW_SEC, logicalProcessors: null,
    excludedPids: [process.pid], groups: [], top: [],
    totals: { processCount: null, nodeCount: null, pythonCount: null },
    startup: { startupFolder: [], runKeys: [], runOnce: [], policyRun: [], winlogon: [], packagedTasks: [], scheduledTasks: [], services: [] },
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
    ctx.addLimit('巡检被取消：启动项（含 RunOnce、策略 Run、Winlogon、打包任务）、计划任务与服务未采集');
    return data;
  }

  ctx.progress(60, '读取启动文件夹、Run/RunOnce/策略 Run/Winlogon、打包启动任务、计划任务与服务');
  const sr = await U.pwshJson(PS_STARTUP, { timeoutMs: 90000, signal: ctx.signal });
  ctx.addEvidence('启动项/计划任务/服务查询（单次 pwsh）', sr.res, {
    command: 'pwsh -NoProfile: GetFolderPath Startup/CommonStartup + CreateShortcut; Get-Item ...\\CurrentVersion\\Run; Registry.OpenSubKey RunOnce/Policies\\Explorer\\Run/Winlogon(Userinit,Shell)（只读）; Registry.OpenSubKey StartupApproved Run/Run32/RunOnce/StartupFolder（只读首字节）; Registry.OpenSubKey AppModel Repository\\Packages + 包内 AppxManifest.xml + SystemAppData State（Get-AppxPackage 只读兜底）; Get-ScheduledTask; Get-CimInstance Win32_Service',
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
    for (const l of b.startupLimits) ctx.addLimit(l);
    rawServices = H.arr(sr.data.services);
    if (b.unknownServicePaths) ctx.addLimit(`${b.unknownServicePaths} 个服务读不到程序路径（权限），未纳入非 Windows 服务清单`);
    if (sr.data.isAdmin === false) ctx.addLimit('非管理员会话：计划任务只列出当前用户有权读取的部分');
    // identity 步骤本身失败时 isAdmin 是未知，同样不能说"覆盖完整"，也不能折叠成"非管理员"。
    else if (sr.data.isAdmin !== true) ctx.addLimit('未能确认是否管理员会话：计划任务与部分启动项的读取范围未知，本区块可能不完整');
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
    ctx.addLimit('启动项（Run/RunOnce/策略 Run/Winlogon/打包任务）、计划任务与服务查询失败：本部分未知，不代表没有启动项');
  }

  data.protectedHits = findProtectedHits(config, { startup: data.startup, rawServices, procs });
  const taskStepOk = H.stepMap(sr.data).get('scheduledTasks')?.ok === true;
  ctx.progress(100, `进程 ${data.totals.processCount ?? '?'} 个，计划任务 ${taskStepOk ? `${data.startup.scheduledTasks.length} 个` : '本次未知'}`);
  return data;
}

module.exports = {
  id: 'processes', run,
  analyzeProcesses, buildStartup, findProtectedHits, serviceImagePath, isUnderWindowsDir,
  startupEnabledFromByte, packagedEnabledFromState, MOLE_STARTUP_SOURCES,
  PS_PROCESSES, PS_STARTUP, CPU_WINDOW_SEC,
};
