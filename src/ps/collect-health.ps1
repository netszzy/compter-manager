
Step 'admin' 'WindowsPrincipal.IsInRole(Administrator)' {
  $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  $out.isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
Step 'physical' 'Get-PhysicalDisk 关联 Get-Disk（介质/盘号配对）' {
  $out.physical = @(Get-PhysicalDisk | ForEach-Object {
    $pd = $_
    $nums = @()
    try { $nums = @($pd | Get-Disk -ErrorAction Stop | ForEach-Object { [int]$_.Number }) } catch { $nums = @() }
    [ordered]@{ deviceId = "$($pd.DeviceId)"; diskNumbers = $nums; model = "$($pd.FriendlyName)".Trim(); mediaType = "$($pd.MediaType)"; busType = "$($pd.BusType)"
      size = [long]$pd.Size; health = "$($pd.HealthStatus)"; operational = "$(@($pd.OperationalStatus) -join ',')" }
  })
}
