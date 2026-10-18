param([Parameter(Mandatory)][string]$OutFile)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$rows = @(foreach ($d in @(Get-PhysicalDisk)) {
  # 与 system/health 一致：Get-PhysicalDisk 与 Get-Disk 属不同命名空间，在 PowerShell 侧就配对盘号，
  # 输出成对字段（deviceId + diskNumbers），避免 JS 侧拿 DeviceId 去套盘号造成跨命名空间错配。
  $nums = @()
  try { $nums = @($d | Get-Disk -ErrorAction Stop | ForEach-Object { [int]$_.Number }) } catch { $nums = @() }
  try {
    $c = $d | Get-StorageReliabilityCounter -ErrorAction Stop
    [ordered]@{
      deviceId = "$($d.DeviceId)"
      diskNumbers = $nums
      ok = $true
      temperature = $c.Temperature
      temperatureMax = $c.TemperatureMax
      powerOnHours = $c.PowerOnHours
      readErrorsTotal = $c.ReadErrorsTotal
      readErrorsUncorrected = $c.ReadErrorsUncorrected
      writeErrorsTotal = $c.WriteErrorsTotal
      writeErrorsUncorrected = $c.WriteErrorsUncorrected
      startStop = $c.StartStopCycleCount
      loadUnload = $c.LoadUnloadCycleCount
      wear = $c.Wear
    }
  } catch {
    [ordered]@{ deviceId = "$($d.DeviceId)"; diskNumbers = $nums; ok = $false; error = "$($_.Exception.Message)".Trim() }
  }
})

$json = ConvertTo-Json -InputObject $rows -Depth 6 -Compress
Set-Content -LiteralPath $OutFile -Value $json -Encoding utf8
