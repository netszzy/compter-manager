
$selfNode = [int]$env:CM_SELF_PID
$hits = @()
$unknown = @()
foreach ($p in @(Get-CimInstance Win32_Process -Property ProcessId, Name, CommandLine)) {
  if ($p.ProcessId -eq $PID -or $p.ProcessId -eq $selfNode) { continue }
  $n = ([string]$p.Name).ToLowerInvariant(); $c = [string]$p.CommandLine
  if ({{RULE}}) {
    $hits += [pscustomobject]@{ pid = [int]$p.ProcessId; name = $p.Name }
  }
  elseif ([string]::IsNullOrWhiteSpace($c) -and ({{CANDIDATE}})) {
    # 名称像候选进程但命令行读不到（多为提权进程）：不能当成"没有包管理器在运行"。
    $unknown += [pscustomobject]@{ pid = [int]$p.ProcessId; name = $p.Name }
  }
}
[pscustomobject]@{ procs = $hits; unknown = $unknown } | ConvertTo-Json -Depth 4 -Compress
