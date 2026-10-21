$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# 删除传递优化缓存文件。只删文件，不改服务状态。
$ns = 'root/Microsoft/Windows/DeliveryOptimization'
try {
  $before = @(Get-CimInstance -Namespace $ns -ClassName MSFT_DeliveryOptimizationFile -ErrorAction Stop)
  $beforeCount = $before.Count
  $beforeBytes = [int64]0
  foreach ($f in $before) { if ($null -ne $f.FileSize) { $beforeBytes += [int64]$f.FileSize } }

  # 调用 Delete 方法删除每个文件
  $deleted = 0
  $failed = 0
  foreach ($f in $before) {
    try {
      Invoke-CimMethod -InputObject $f -MethodName Delete -ErrorAction Stop | Out-Null
      $deleted++
    } catch {
      $failed++
    }
  }

  $after = @(Get-CimInstance -Namespace $ns -ClassName MSFT_DeliveryOptimizationFile -ErrorAction Stop)
  $afterCount = $after.Count
  $afterBytes = [int64]0
  foreach ($f in $after) { if ($null -ne $f.FileSize) { $afterBytes += [int64]$f.FileSize } }

  [ordered]@{
    ok = $true
    beforeCount = $beforeCount
    beforeBytes = $beforeBytes
    afterCount = $afterCount
    afterBytes = $afterBytes
    deleted = $deleted
    failed = $failed
    error = $null
  } | ConvertTo-Json -Compress
} catch {
  [ordered]@{
    ok = $false
    beforeCount = $null
    beforeBytes = $null
    afterCount = $null
    afterBytes = $null
    deleted = 0
    failed = 0
    error = $_.Exception.Message
  } | ConvertTo-Json -Compress
}
