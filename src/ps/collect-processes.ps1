
$lp = 0
try { $lp = [int](Get-CimInstance -ClassName Win32_ComputerSystem -Property NumberOfLogicalProcessors).NumberOfLogicalProcessors } catch { }
if ($lp -le 0) { $lp = [Environment]::ProcessorCount }
function Snap {
  $h = @{}
  foreach ($p in Get-Process) {
    try {
      $t = $p.TotalProcessorTime
      if ($null -ne $t) { $h[[int]$p.Id] = [long]$t.Ticks }
    } catch { }
  }
  return $h
}
$s1 = Snap
$sw = [Diagnostics.Stopwatch]::StartNew()
Start-Sleep -Milliseconds __WINDOW_MS__
$s2 = Snap
$elapsed = $sw.Elapsed.TotalSeconds
$sampledAt = (Get-Date).ToUniversalTime().ToString('o')
$procs = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,Name,ExecutablePath,WorkingSetSize,PrivatePageCount,CreationDate | ForEach-Object {
  $id = [int]$_.ProcessId
  $cpu = $null
  if ($s1.ContainsKey($id) -and $s2.ContainsKey($id)) { $cpu = $s2[$id] - $s1[$id] }
  $created = $null
  if ($_.CreationDate) { $created = [long](($_.CreationDate.ToUniversalTime() - [datetime]::UnixEpoch).TotalMilliseconds) }
  [ordered]@{ pid = $id; ppid = [int]$_.ParentProcessId; name = $_.Name; exe = $_.ExecutablePath; ws = [long]$_.WorkingSetSize; priv = [long]$_.PrivatePageCount; created = $created; cpuTicks = $cpu }
})
[ordered]@{ sampledAt = $sampledAt; logicalProcessors = $lp; elapsedSec = $elapsed; selfPid = $PID; processes = $procs } | ConvertTo-Json -Depth 4 -Compress
