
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
  $errs = [System.Collections.Generic.List[object]]::new()
  try {
    $list = [System.Collections.Generic.List[object]]::new()
    foreach ($pair in @(@('user', 'Startup'), @('common', 'CommonStartup'))) {
      $dir = [Environment]::GetFolderPath($pair[1])
      if (-not $dir) { continue }
      $items = $null
      try { $items = @(Get-ChildItem -LiteralPath $dir -File -Force -ErrorAction Stop) }
      catch {
        $notFound = ($_.CategoryInfo.Category -eq 'ObjectNotFound') -or ($_.CategoryInfo.Reason -eq 'ObjectNotFound') -or ($_.Exception -is [Management.Automation.ItemNotFoundException])
        if (-not $notFound) { $errs.Add([ordered]@{ scope = $pair[0]; path = $dir; reason = $_.Exception.GetType().Name }) }
        continue
      }
      foreach ($f in $items) {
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
    $out.startupFolderErrors = $errs
  } finally {
    [void][Runtime.InteropServices.Marshal]::ReleaseComObject($sh)
  }
}
Step 'runKeys' 'Registry.OpenSubKey HKCU/HKLM/HKLM32 ...\CurrentVersion\Run（只读值名与值）' {
  $list = [System.Collections.Generic.List[object]]::new()
  $errs = [System.Collections.Generic.List[object]]::new()
  $keys = @(
    @('HKCU', [Microsoft.Win32.Registry]::CurrentUser, 'Software\Microsoft\Windows\CurrentVersion\Run'),
    @('HKLM', [Microsoft.Win32.Registry]::LocalMachine, 'Software\Microsoft\Windows\CurrentVersion\Run'),
    @('HKLM32', [Microsoft.Win32.Registry]::LocalMachine, 'Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run')
  )
  foreach ($k in $keys) {
    $item = $null
    try { $item = $k[1].OpenSubKey($k[2], $false) }
    catch { $errs.Add([ordered]@{ hive = $k[0]; path = $k[2]; reason = $_.Exception.GetType().Name }); continue }
    if ($null -eq $item) { $errs.Add([ordered]@{ hive = $k[0]; path = $k[2]; reason = 'NotFound' }); continue }
    try {
      foreach ($n in @($item.GetValueNames())) {
        if ($n -eq '') { continue }
        $list.Add([ordered]@{ hive = $k[0]; name = $n; command = [string]$item.GetValue($n) })
      }
    } catch { $errs.Add([ordered]@{ hive = $k[0]; path = $k[2]; reason = $_.Exception.GetType().Name }) }
    finally { $item.Close() }
  }
  $out.runKeys = $list
  $out.runKeysErrors = $errs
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
    # 注册表里的 PackageRootFolder 不受信：只接受本地盘符绝对路径，避免把清单读取引到 UNC。
    if ($root -notmatch '^[A-Za-z]:\\') {
      $manifestErrors++
      $errs.Add([ordered]@{ stage = 'manifest'; name = $pkg; reason = 'UnsupportedPath' })
      continue
    }
    $manifest = Join-Path $root 'AppxManifest.xml'
    if (-not (Test-Path -LiteralPath $manifest)) { $noManifest++; continue }
    $doc = $null
    try {
      $mi = Get-Item -LiteralPath $manifest -ErrorAction Stop
      if ($mi.Length -gt 2MB) { throw 'ManifestTooLarge' }
      $doc = [xml](Get-Content -LiteralPath $manifest -Raw -ErrorAction Stop)
    }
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
