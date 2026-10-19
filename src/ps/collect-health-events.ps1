
Step 'events' 'Get-WinEvent System（近 {{EVENT_DAYS}} 天，Level 1-3，disk/Ntfs/stornvme/storahci）' {
  $providers = @({{EVENT_PROVIDERS}})
  $ev = @()
  try {
    $ev = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; Level = @(1, 2, 3); StartTime = (Get-Date).AddDays(-{{EVENT_DAYS}}) } -ErrorAction Stop |
      Where-Object { $providers -contains $_.ProviderName })
  } catch {
    if ("$($_.FullyQualifiedErrorId)" -notmatch 'NoMatchingEventsFound') { throw }
  }
  $out.events = [ordered]@{
    days = {{EVENT_DAYS}}
    groups = @($ev | Group-Object ProviderName, Id, Level | ForEach-Object {
      $f = $_.Group[0]
      [ordered]@{ provider = $f.ProviderName; id = [int]$f.Id; level = [int]$f.Level; count = [int]$_.Count; last = Iso (($_.Group | Measure-Object TimeCreated -Maximum).Maximum) }
    })
    latest = @($ev | Sort-Object TimeCreated -Descending | Select-Object -First 10 | ForEach-Object {
      $msg = "$($_.Message)" -split "\r?\n" | Where-Object { $_.Trim() } | Select-Object -First 1
      [ordered]@{ time = Iso $_.TimeCreated; provider = $_.ProviderName; id = [int]$_.Id; level = [int]$_.Level; message = "$msg".Trim() }
    })
  }
}
Step 'gpu' 'nvidia-smi --query-gpu=${GPU_FIELDS.join(',')} --format=csv,noheader,nounits' {
  $exe = $null
  $cmdError = $null
  try { $cmd = Get-Command nvidia-smi -CommandType Application -ErrorAction Stop | Select-Object -First 1 }
  catch {
    $notFound = ($_.CategoryInfo.Category -eq 'ObjectNotFound') -or ($_.CategoryInfo.Reason -eq 'CommandNotFoundException') -or ($_.Exception -is [Management.Automation.CommandNotFoundException])
    if (-not $notFound) { $cmdError = "$($_.Exception.GetType().Name)：$($_.Exception.Message)" }
    $cmd = $null
  }
  if ($cmd) { $exe = $cmd.Source }
  elseif (Test-Path -LiteralPath "$env:SystemRoot\System32\nvidia-smi.exe") { $exe = "$env:SystemRoot\System32\nvidia-smi.exe" }
  $out.gpu = [ordered]@{ tool = $exe; lines = @(); code = $null; skipped = $cmdError }
  if ($exe) {
    # PATH 前置目录可写时，任意同名程序都可能被执行；只信任 System32 / NVIDIA 安装目录。
    $full = [IO.Path]::GetFullPath($exe).ToLowerInvariant()
    $sys32 = (Join-Path $env:SystemRoot 'System32').ToLowerInvariant() + '\'
    $nvdir = (Join-Path $env:ProgramFiles 'NVIDIA Corporation').ToLowerInvariant() + '\'
    $trusted = @($sys32, $nvdir)
    if (-not ($trusted | Where-Object { $full.StartsWith($_) })) {
      $out.gpu.skipped = "nvidia-smi 来源未验证：$exe"
    } else {
      $lines = @(& $exe '--query-gpu=${GPU_FIELDS.join(',')}' '--format=csv,noheader,nounits' 2>$null)
      $out.gpu = [ordered]@{ tool = $exe; lines = @($lines | ForEach-Object { "$_" }); code = $LASTEXITCODE; skipped = $null }
    }
  }
}
Step 'battery' 'Get-CimInstance Win32_Battery + root\wmi BatteryFullChargedCapacity/BatteryCycleCount/BatteryStatus' {
  $out.battery = [ordered]@{ present = $false }
  try {
    $bat = @(Get-CimInstance -ClassName Win32_Battery -ErrorAction Stop)
    if ($bat.Count -gt 0) {
      $b = $bat[0]
      $status = $null; if ($null -ne $b.BatteryStatus) { $status = [int]$b.BatteryStatus }
      $percent = $null; if ($null -ne $b.EstimatedChargeRemaining) { $percent = [int]$b.EstimatedChargeRemaining }
      $runTime = $null; if ($null -ne $b.EstimatedRunTime) { $runTime = [int]$b.EstimatedRunTime }
      $design = $null; if ($null -ne $b.DesignCapacity) { $design = [int64]$b.DesignCapacity }
      $voltage = $null; if ($null -ne $b.Voltage) { $voltage = [int]$b.Voltage }
      $full = $null; $cycles = $null; $powerOnline = $null; $charging = $null; $chargeRate = $null; $dischargeRate = $null
      try { $x = @(Get-CimInstance -Namespace 'root\wmi' -ClassName BatteryFullChargedCapacity -ErrorAction Stop); if ($x.Count) { $full = [int64]$x[0].FullChargedCapacity } } catch {}
      try { $x = @(Get-CimInstance -Namespace 'root\wmi' -ClassName BatteryCycleCount -ErrorAction Stop); if ($x.Count) { $cycles = [int64]$x[0].CycleCount } } catch {}
      try {
        $x = @(Get-CimInstance -Namespace 'root\wmi' -ClassName BatteryStatus -ErrorAction Stop)
        if ($x.Count) {
          if ($null -ne $x[0].PowerOnline) { $powerOnline = [bool]$x[0].PowerOnline }
          if ($null -ne $x[0].Charging) { $charging = [bool]$x[0].Charging }
          if ($null -ne $x[0].ChargeRate) { $chargeRate = [int64]$x[0].ChargeRate }
          if ($null -ne $x[0].DischargeRate) { $dischargeRate = [int64]$x[0].DischargeRate }
        }
      } catch {}
      $out.battery = [ordered]@{
        present = $true; count = [int]$bat.Count; name = "$($b.Name)".Trim(); status = $status; percent = $percent
        estimatedRunTime = $runTime; designCapacity = $design; fullChargeCapacity = $full; cycleCount = $cycles
        voltage = $voltage; powerOnline = $powerOnline; charging = $charging; chargeRate = $chargeRate; dischargeRate = $dischargeRate
      }
    }
  } catch { $out.battery = [ordered]@{ present = $null; error = "$($_.Exception.Message)" } }
}
$out | ConvertTo-Json -Depth 6 -Compress
