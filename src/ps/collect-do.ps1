$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# 只读枚举传递优化文件。不删除、不改服务状态；不输出 SourceURL（可能含签名参数）。
$ns = 'root/Microsoft/Windows/DeliveryOptimization'
try {
  $all = @(Get-CimInstance -Namespace $ns -ClassName MSFT_DeliveryOptimizationFile -ErrorAction Stop)
  $sum = [int64]0
  foreach ($f in $all) { if ($null -ne $f.FileSize) { $sum += [int64]$f.FileSize } }
  $top = @($all | Sort-Object FileSize -Descending | Select-Object -First 50 | ForEach-Object {
    [ordered]@{
      fileId = [string]$_.FileId
      fileSize = [int64]$_.FileSize
      fileSizeInCache = [int64]$_.FileSizeInCache
      isPinned = [bool]$_.IsPinned
      status = [int]$_.Status
    }
  })
  [ordered]@{
    ok = $true
    count = [int]$all.Count
    totalBytes = $sum
    files = $top
    filesTruncated = [bool]($all.Count -gt 50)
    error = $null
  } | ConvertTo-Json -Depth 4 -Compress
} catch {
  [ordered]@{
    ok = $false
    count = $null
    totalBytes = $null
    files = @()
    filesTruncated = $false
    error = $_.Exception.Message
  } | ConvertTo-Json -Depth 4 -Compress
}
