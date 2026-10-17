param([Parameter(Mandatory)][string]$OutFile)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$rows = @(foreach ($d in @(Get-PhysicalDisk)) {
  try {
    $c = $d | Get-StorageReliabilityCounter -ErrorAction Stop
    [ordered]@{
      deviceId = "$($d.DeviceId)"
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
    [ordered]@{ deviceId = "$($d.DeviceId)"; ok = $false; error = "$($_.Exception.Message)".Trim() }
  }
})

$json = ConvertTo-Json -InputObject $rows -Depth 6 -Compress
Set-Content -LiteralPath $OutFile -Value $json -Encoding utf8
