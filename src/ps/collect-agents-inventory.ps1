
$res = [ordered]@{ errors = [ordered]@{} }
$hives = @(
  @('HKCU', 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'),
  @('HKLM', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'),
  @('HKLM32', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'))
try {
  $entries = [System.Collections.Generic.List[object]]::new()
  foreach ($h in $hives) {
    $items = $null
    try { $items = @(Get-ItemProperty -Path $h[1] -ErrorAction Stop) }
    catch {
      $notFound = ($_.CategoryInfo.Category -eq 'ObjectNotFound') -or ($_.CategoryInfo.Reason -eq 'ObjectNotFound') -or ($_.Exception -is [Management.Automation.ItemNotFoundException])
      if (-not $notFound) { $res.errors["uninstall-$($h[0])"] = "$($_.Exception.GetType().Name)：$($_.Exception.Message)" }
      continue
    }
    foreach ($x in $items) {
      if (-not $x.DisplayName) { continue }
      $entries.Add([pscustomobject]@{ hive = $h[0]; name = [string]$x.DisplayName; version = [string]$x.DisplayVersion
        location = [string]$x.InstallLocation; publisher = [string]$x.Publisher; icon = [string]$x.DisplayIcon })
    }
  }
  $res.uninstall = @($entries)
} catch { $res.errors.uninstall = $_.Exception.Message; $res.uninstall = @() }
try {
  $res.appx = @(Get-AppxPackage | ForEach-Object {
    [pscustomobject]@{ name = [string]$_.Name; version = [string]$_.Version; location = [string]$_.InstallLocation; publisher = [string]$_.Publisher }
  })
} catch { $res.errors.appx = $_.Exception.Message; $res.appx = @() }
# Test-Path 对「访问被拒」也返回 false，会把权限问题塌成「文件不存在」。
# 这里用 Get-Item 的异常类型分三态：present=true 读到、present=false 确认不存在、present=null 不知道。
$res.exes = @(foreach ($p in @($in.exes)) {
  $item = $null
  try {
    $item = Get-Item -LiteralPath $p -ErrorAction Stop
  } catch {
    $notFound = ($_.CategoryInfo.Category -eq 'ObjectNotFound') -or ($_.CategoryInfo.Reason -eq 'ObjectNotFound') -or ($_.Exception -is [Management.Automation.ItemNotFoundException])
    if ($notFound) { [pscustomobject]@{ path = $p; present = $false } }
    else { [pscustomobject]@{ path = $p; present = $null; error = $_.Exception.GetType().Name } }
    continue
  }
  try {
    $vi = $item.VersionInfo
    [pscustomobject]@{ path = $p; present = $true; productVersion = [string]$vi.ProductVersion; fileVersion = [string]$vi.FileVersion; company = [string]$vi.CompanyName }
  } catch { [pscustomobject]@{ path = $p; present = $null; error = "VersionInfo: $($_.Exception.GetType().Name)" } }
})
$wsh = $null
try { $wsh = New-Object -ComObject WScript.Shell } catch { $res.errors.wsh = $_.Exception.Message }
# 与 $res.exes 同理：Test-Path 把「访问被拒」也说成不存在，快捷方式同样分三态（true/false/null）。
function Read-Lnk([string]$p) {
  $o = [ordered]@{ path = $p; exists = $null; target = $null; workingDirectory = $null }
  $item = $null
  try { $item = Get-Item -LiteralPath $p -ErrorAction Stop }
  catch {
    $notFound = ($_.CategoryInfo.Category -eq 'ObjectNotFound') -or ($_.CategoryInfo.Reason -eq 'ObjectNotFound') -or ($_.Exception -is [Management.Automation.ItemNotFoundException])
    if ($notFound) { $o.exists = $false } else { $o.exists = $null; $o.error = $_.Exception.GetType().Name }
  }
  if ($item -and -not $item.PSIsContainer) { $o.exists = $true }
  elseif ($item) { $o.exists = $false }
  if ($o.exists -eq $true -and $wsh) {
    try { $l = $wsh.CreateShortcut($p); $o.target = [string]$l.TargetPath; $o.workingDirectory = [string]$l.WorkingDirectory }
    catch { $o.error = $_.Exception.GetType().Name }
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
    $item = $null
    try { $item = Get-Item -LiteralPath $p -ErrorAction Stop }
    catch {
      $notFound = ($_.CategoryInfo.Category -eq 'ObjectNotFound') -or ($_.CategoryInfo.Reason -eq 'ObjectNotFound') -or ($_.Exception -is [Management.Automation.ItemNotFoundException])
      if (-not $notFound) { $res.errors["startup-$n"] = "$($_.Exception.GetType().Name)：$p" }
      continue
    }
    if ($item.PSIsContainer) { continue }
    $x = Read-Lnk $p
    [pscustomobject]@{ name = $n; path = $x.path; target = $x.target; error = $x.error }
  }
})
if ($in.path) { $env:Path = $in.path }
$res.commands = @(foreach ($c in @($in.commands)) {
  $paths = @()
  try { $paths = @(Get-Command -Name $c -CommandType Application -All -ErrorAction Stop | ForEach-Object { $_.Source }) }
  catch {
    $notFound = ($_.CategoryInfo.Category -eq 'ObjectNotFound') -or ($_.CategoryInfo.Reason -eq 'CommandNotFoundException') -or ($_.Exception -is [Management.Automation.CommandNotFoundException])
    if (-not $notFound) { $res.errors["command-$c"] = "$($_.Exception.GetType().Name)：$($_.Exception.Message)" }
  }
  [pscustomobject]@{ name = $c; paths = $paths }
})
$res.listening = @(foreach ($port in @($in.ports)) {
  try { $n = @(Get-NetTCPConnection -State Listen -LocalPort ([int]$port) -ErrorAction Stop).Count; [pscustomobject]@{ port = [int]$port; listening = ($n -gt 0) } }
  catch {
    # 端口没有监听时 Get-NetTCPConnection 也会抛「No matching ...」；这是“没有”，不是查询失败。
    $noMatch = ($_.CategoryInfo.Category -eq 'ObjectNotFound') -or ($_.FullyQualifiedErrorId -match 'NotFound') -or ($_.Exception.Message -match 'No matching .*objects|No matching MSFT_NetTCPConnection')
    [pscustomobject]@{ port = [int]$port; listening = $(if ($noMatch) { $false } else { $null }); error = $(if ($noMatch) { $null } else { $_.Exception.Message }) }
  }
})
$res | ConvertTo-Json -Depth 6 -Compress
