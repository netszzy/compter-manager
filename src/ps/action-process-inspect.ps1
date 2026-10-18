$ErrorActionPreference = 'Stop'
try {
  $p = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId={{PID}}" -Property ProcessId,ParentProcessId,Name,ExecutablePath,CreationDate -ErrorAction Stop
  if (-not $p) { [ordered]@{ found = $false } | ConvertTo-Json -Compress; exit 0 }
  $created = $null
  if ($p.CreationDate) { $created = [long](($p.CreationDate.ToUniversalTime() - [datetime]::UnixEpoch).TotalMilliseconds) }
  [ordered]@{ found = $true; pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId; name = "$($p.Name)"; exe = "$($p.ExecutablePath)"; created = $created } | ConvertTo-Json -Compress
} catch {
  [ordered]@{ found = $null; error = "$($_.Exception.Message)" } | ConvertTo-Json -Compress
}