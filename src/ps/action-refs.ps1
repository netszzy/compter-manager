
$needles = @($env:CM_NEEDLES | ConvertFrom-Json)
$hit = { param($text) foreach ($n in $needles) { if ($text -and $text.IndexOf($n, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true } }; return $false }
$shortcutErrors = [System.Collections.Generic.List[object]]::new()
$dirs = [System.Collections.Generic.List[string]]::new()
foreach ($d in @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('CommonDesktopDirectory'),
                 [Environment]::GetFolderPath('StartMenu'), [Environment]::GetFolderPath('CommonStartMenu'))) {
  if (-not $d -or $dirs.Contains($d)) { continue }
  # 不用 Test-Path：访问被拒时它也返回 false，会把权限问题静默当成“没有这个目录”。
  try { $null = Get-Item -LiteralPath $d -ErrorAction Stop; $dirs.Add($d) }
  catch {
    $notFound = ($_.CategoryInfo.Category -eq 'ObjectNotFound') -or ($_.CategoryInfo.Reason -eq 'ObjectNotFound') -or ($_.Exception -is [Management.Automation.ItemNotFoundException])
    if (-not $notFound) { $shortcutErrors.Add([ordered]@{ path = $d; reason = $_.Exception.GetType().Name }) }
  }
}
$sh = New-Object -ComObject WScript.Shell
$hits = [System.Collections.Generic.List[object]]::new()
$lnkCount = 0
foreach ($d in $dirs) {
  $files = $null
  try { $files = @(Get-ChildItem -LiteralPath $d -Filter *.lnk -Recurse -File -ErrorAction Stop) }
  catch {
    $notFound = ($_.CategoryInfo.Category -eq 'ObjectNotFound') -or ($_.CategoryInfo.Reason -eq 'ObjectNotFound') -or ($_.Exception -is [Management.Automation.ItemNotFoundException])
    if (-not $notFound) { $shortcutErrors.Add([ordered]@{ path = $d; reason = $_.Exception.GetType().Name }) }
    continue
  }
  foreach ($f in $files) {
    $lnkCount++
    try { $s = $sh.CreateShortcut($f.FullName); $text = "$($s.TargetPath) $($s.Arguments) $($s.WorkingDirectory)" }
    catch { $shortcutErrors.Add([ordered]@{ path = $f.FullName; reason = $_.Exception.GetType().Name }); continue }
    if (& $hit $text) { $hits.Add([pscustomobject]@{ kind = 'shortcut'; path = $f.FullName }) }
  }
}
$taskCount = 0; $taskError = $null
try {
  foreach ($t in @(Get-ScheduledTask -ErrorAction Stop | Where-Object { $_.TaskPath -notlike '\Microsoft\*' })) {
    $taskCount++
    foreach ($a in @($t.Actions)) {
      if (& $hit "$($a.Execute) $($a.Arguments) $($a.WorkingDirectory)") { $hits.Add([pscustomobject]@{ kind = 'task'; path = "$($t.TaskPath)$($t.TaskName)" }); break }
    }
  }
} catch { $taskError = $_.Exception.Message }
[pscustomobject]@{ hits = @($hits); shortcuts = $lnkCount; shortcutErrors = @($shortcutErrors); tasks = $taskCount; taskError = $taskError } | ConvertTo-Json -Depth 4 -Compress
