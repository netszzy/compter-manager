
$selfNode = [int]$env:CM_SELF_PID
$hits = @(Get-CimInstance Win32_Process -Property ProcessId,Name,CommandLine | ForEach-Object {
  $n = ([string]$_.Name).ToLowerInvariant(); $c = [string]$_.CommandLine
  if ($_.ProcessId -ne $PID -and $_.ProcessId -ne $selfNode -and ({{RULE}})) {
    [pscustomobject]@{ pid = [int]$_.ProcessId; name = $_.Name }
  }
})
[pscustomobject]@{ procs = $hits } | ConvertTo-Json -Depth 4 -Compress
