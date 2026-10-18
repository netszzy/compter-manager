$ErrorActionPreference = 'Stop'
try {
  $p = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId={{PID}}" -Property ProcessId,Name,ExecutablePath,CreationDate -ErrorAction Stop
  if (-not $p) { throw '进程不存在' }
  $created = $null
  if ($p.CreationDate) { $created = [long](($p.CreationDate.ToUniversalTime() - [datetime]::UnixEpoch).TotalMilliseconds) }
  if ($null -eq $created -or [math]::Abs($created - {{CREATED_AT}}) -gt 2000) { throw 'PID 已被复用，拒绝结束' }
  $proc = Get-Process -Id {{PID}} -ErrorAction Stop
  $start = [long](($proc.StartTime.ToUniversalTime() - [datetime]::UnixEpoch).TotalMilliseconds)
  if ([math]::Abs($start - {{CREATED_AT}}) -gt 2000) { throw 'PID 已被复用，拒绝结束' }
  $force = {{FORCE}}
  if ($force) {
    $proc.Kill()
    if (-not $proc.WaitForExit(5000)) { throw '强制结束后仍在运行' }
  } else {
    if (-not $proc.CloseMainWindow()) { throw '没有可关闭的主窗口；请重新生成「强制结束」计划' }
    if (-not $proc.WaitForExit(5000)) { throw '等待温和退出超时；请重新生成「强制结束」计划' }
  }
  [ordered]@{ ok = $true; pid = [int]$p.ProcessId; name = "$($p.Name)"; force = $force; exited = $proc.HasExited } | ConvertTo-Json -Compress
} catch {
  [ordered]@{ ok = $false; error = "$($_.Exception.Message)" } | ConvertTo-Json -Compress
}