
$needles = @($env:CM_NEEDLES | ConvertFrom-Json)
$hit = { param($text) foreach ($n in $needles) { if ($text -and $text.IndexOf($n, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true } }; return $false }
$dirs = @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('CommonDesktopDirectory'),
          [Environment]::GetFolderPath('StartMenu'), [Environment]::GetFolderPath('CommonStartMenu')) |
        Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -Unique
$sh = New-Object -ComObject WScript.Shell
$hits = [System.Collections.Generic.List[object]]::new()
$lnkCount = 0
foreach ($d in $dirs) {
  foreach ($f in @(Get-ChildItem -LiteralPath $d -Filter *.lnk -Recurse -File -ErrorAction SilentlyContinue)) {
    $lnkCount++
    try { $s = $sh.CreateShortcut($f.FullName); $text = "$($s.TargetPath) $($s.Arguments) $($s.WorkingDirectory)" } catch { continue }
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
[pscustomobject]@{ hits = @($hits); shortcuts = $lnkCount; tasks = $taskCount; taskError = $taskError } | ConvertTo-Json -Depth 4 -Compress
