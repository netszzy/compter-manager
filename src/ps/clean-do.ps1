$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Only the confirmed FileIds are passed to the provider; pinned files stay pinned.
$ns = 'root/Microsoft/Windows/DeliveryOptimization'
$deleted = 0
$failures = @()
try {
  $targets = @(ConvertFrom-Json -InputObject $env:CM_DO_FILES -ErrorAction Stop)
  if ($targets.Count -eq 0) { throw 'Empty confirmed file list' }
  $seen = @{}
  foreach ($t in $targets) {
    if ($t.fileId -isnot [string] -or [string]::IsNullOrWhiteSpace($t.fileId) -or $t.fileId.Length -gt 512 -or $t.fileId -match '[\x00-\x1f]') { throw 'Invalid FileId' }
    if (($t.bytes -isnot [long] -and $t.bytes -isnot [int]) -or $t.bytes -le 0 -or $t.bytes -gt 9007199254740991) { throw 'Invalid cached byte count' }
    if ($seen.ContainsKey($t.fileId)) { throw 'Duplicate FileId' }
    $seen[$t.fileId] = $true
  }

  $before = @(Get-CimInstance -Namespace $ns -ClassName MSFT_DeliveryOptimizationFile -ErrorAction Stop)
  # Validate the entire scope before the first mutation.
  foreach ($t in $targets) {
    $live = @($before | Where-Object { $_.FileId -eq $t.fileId })
    if ($live.Count -ne 1 -or $live[0].IsPinned -isnot [bool] -or $live[0].IsPinned -or $null -eq $live[0].FileSizeInCache -or [int64]$live[0].FileSizeInCache -ne $t.bytes) {
      throw 'Confirmed files changed; create a new plan'
    }
  }
  foreach ($t in $targets) {
    try {
      $result = Invoke-CimMethod -Namespace $ns -ClassName MSFT_DeliveryOptimizationFile -MethodName Delete -Arguments @{ fileId = [string]$t.fileId; deletePinned = $false } -ErrorAction Stop
      if ($null -eq $result.ReturnValue -or $result.ReturnValue -ne 0) { throw "Delete returned $($result.ReturnValue)" }
      $deleted++
    } catch {
      $failures += [ordered]@{ fileId = $t.fileId; error = $_.Exception.Message }
    }
  }
  [ordered]@{
    ok = ($failures.Count -eq 0)
    deleted = $deleted
    failed = $failures.Count
    failures = @($failures)
    error = if ($failures.Count) { 'Some confirmed files could not be deleted' } else { $null }
  } | ConvertTo-Json -Depth 4 -Compress
} catch {
  [ordered]@{
    ok = $false
    deleted = $deleted
    failed = $failures.Count
    failures = @($failures)
    error = $_.Exception.Message
  } | ConvertTo-Json -Depth 4 -Compress
}
