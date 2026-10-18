
$list = @(Get-CimInstance Win32_Process -Property ProcessId,Name,ExecutablePath | ForEach-Object {
  [pscustomobject]@{ pid = [int]$_.ProcessId; name = $_.Name; exe = $_.ExecutablePath }
})
[pscustomobject]@{ processes = $list; self = $PID } | ConvertTo-Json -Depth 4 -Compress
