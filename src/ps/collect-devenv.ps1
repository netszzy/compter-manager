
Step 'path' '注册表 Machine + User PATH（与新开终端一致；仅本地盘符目录）' {
  $m = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $u = [Environment]::GetEnvironmentVariable('Path', 'User')
  $joined = [Environment]::ExpandEnvironmentVariables((@($m, $u) | Where-Object { $_ }) -join ';')
  $parts = @($joined -split ';' | Where-Object { $_ -match '^[A-Za-z]:\\' })
  $out.pathSkipped = @($joined -split ';' | Where-Object { $_ -and $_ -notmatch '^[A-Za-z]:\\' }).Count
  if ($parts.Count) { $env:Path = ($parts -join ';') }
}
Step 'commands' 'Get-Command <name> -All -CommandType Application' {
  $cmds = [ordered]@{}
  foreach ($n in @(__NAMES__)) {
    $cmds[$n] = @(Get-Command -Name $n -All -CommandType Application -ErrorAction SilentlyContinue | ForEach-Object { $_.Source })
  }
  $out.commands = $cmds
}
Step 'appx' 'Get-AppxPackage Microsoft.DesktopAppInstaller / MicrosoftCorporationII.WindowsSubsystemForLinux' {
  $mod = Get-Module -ListAvailable -Name Appx | Select-Object -First 1
  if ($null -eq $mod -or -not ($mod.CompatiblePSEditions -contains 'Core')) {
    throw 'Appx 模块不能在 PowerShell 7 原生加载，已跳过（不启用 Windows PowerShell 兼容会话）'
  }
  Import-Module -Name Appx -ErrorAction Stop
  $ai = Get-AppxPackage -Name 'Microsoft.DesktopAppInstaller' | Select-Object -First 1
  $wp = Get-AppxPackage -Name 'MicrosoftCorporationII.WindowsSubsystemForLinux' | Select-Object -First 1
  $out.appx = [ordered]@{ appInstaller = $null; wsl = $null }
  if ($ai) { $out.appx.appInstaller = "$($ai.Version)" }
  if ($wp) { $out.appx.wsl = "$($wp.Version)" }
}
Step 'lxss' 'HKCU Lxss 发行版登记（只读 DistributionName/BasePath/Version，区分「键不存在」与「读不到」）' {
  $base = 'Software\Microsoft\Windows\CurrentVersion\Lxss'
  $root = $null
  # OpenSubKey 抛异常=无权读取，返回 null=键确实不存在；两种情况都不能塌成「空列表 + ok」。
  try { $root = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($base, $false) }
  catch { throw "Lxss 键无法打开（$($_.Exception.GetType().Name)）：发行版数据目录未知" }
  if ($null -eq $root) {
    $out.lxss = [ordered]@{ state = 'missing'; items = @() }
  } else {
    try {
      $list = [System.Collections.Generic.List[object]]::new()
      $denied = [System.Collections.Generic.List[string]]::new()
      foreach ($gn in @($root.GetSubKeyNames())) {
        $k = $null
        try { $k = $root.OpenSubKey($gn, $false) } catch { $denied.Add("$gn ($($_.Exception.GetType().Name))"); continue }
        if ($null -eq $k) { $denied.Add("$gn (OpenSubKey=null)"); continue }
        try { $list.Add([ordered]@{ name = "$($k.GetValue('DistributionName'))"; basePath = "$($k.GetValue('BasePath'))"; version = $k.GetValue('Version') }) }
        catch { $denied.Add("$gn 值读取失败 ($($_.Exception.GetType().Name))") }
        finally { $k.Close() }
      }
      $out.lxss = [ordered]@{ state = 'ok'; items = $list; denied = $denied }
    } finally { $root.Close() }
  }
}
Step 'docker' 'Get-Service com.docker.service; Uninstall 登记 DisplayName ^Docker Desktop' {
  $svc = Get-Service -Name 'com.docker.service' -ErrorAction SilentlyContinue
  $names = [System.Collections.Generic.List[string]]::new()
  $roots = @(
    'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall'
  )
  foreach ($root in $roots) {
    foreach ($k in @(Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue)) {
      $dn = $k.GetValue('DisplayName')
      if ($dn -and ("$dn" -match '^Docker Desktop')) { $names.Add("$dn") }
    }
  }
  $status = $null
  if ($svc) { $status = "$($svc.Status)" }
  $out.docker = [ordered]@{ service = $status; uninstall = $names }
}
Step 'choco' 'choco.exe 文件版本' {
  $root = $env:ChocolateyInstall
  if (-not $root) { $root = Join-Path $env:ProgramData 'chocolatey' }
  $exe = Join-Path $root 'choco.exe'
  $ver = $null
  $has = Test-Path -LiteralPath $exe
  if ($has) { $ver = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion }
  $out.choco = [ordered]@{ root = $root; exe = $exe; exeExists = $has; rootExists = (Test-Path -LiteralPath $root); version = $ver }
}
$out | ConvertTo-Json -Depth 6 -Compress
