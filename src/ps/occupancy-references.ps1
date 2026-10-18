
$needles = @((ConvertFrom-Json $env:CM_NEEDLES) | ForEach-Object { "$_".ToLowerInvariant() })
$hits = [System.Collections.Generic.List[object]]::new()
foreach ($p in @(Get-CimInstance Win32_Process -Property ProcessId, Name, CommandLine)) {
  if ($p.ProcessId -eq $PID -or -not $p.CommandLine) { continue }
  $c = $p.CommandLine.ToLowerInvariant().Replace('/', '\')
  foreach ($n in $needles) { if ($n -and $c.Contains($n)) { $hits.Add([ordered]@{ pid = [int]$p.ProcessId; name = "$($p.Name)" }); break } }
}
[ordered]@{ hits = $hits } | ConvertTo-Json -Depth 4 -Compress
