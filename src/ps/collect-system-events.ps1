
if (-not $out.Contains('partitions')) {
  Step 'partitions-fallback' 'Get-CimInstance Win32_LogicalDiskToPartition' {
    $out.partitions = @(Get-CimInstance -ClassName Win32_LogicalDiskToPartition | ForEach-Object {
      $m = [regex]::Match("$($_.Antecedent.DeviceID)", 'Disk #(\d+)')
      if ($m.Success) { [ordered]@{ letter = "$($_.Dependent.DeviceID)"; disk = [int]$m.Groups[1].Value } }
    })
  }
}
Step 'disks' 'Get-Disk' {
  $out.disks = @(Get-Disk | ForEach-Object {
    $model = $_.FriendlyName
    if (-not $model) { $model = $_.Model }
    [ordered]@{ number = [int]$_.Number; model = "$model".Trim(); busType = "$($_.BusType)"; size = [long]$_.Size }
  })
}
if (-not $out.Contains('disks')) {
  Step 'disks-fallback' 'Get-CimInstance Win32_DiskDrive' {
    $out.disks = @(Get-CimInstance -ClassName Win32_DiskDrive -Property Index,Model,InterfaceType,Size | ForEach-Object {
      [ordered]@{ number = [int]$_.Index; model = "$($_.Model)".Trim(); busType = "$($_.InterfaceType)"; size = [long]$_.Size }
    })
  }
}
Step 'physicalDisks' 'Get-PhysicalDisk 关联 Get-Disk（MediaType 按盘号配对）' {
  $out.media = @(Get-PhysicalDisk | ForEach-Object {
    $pd = $_
    $nums = @()
    try { $nums = @($pd | Get-Disk -ErrorAction Stop | ForEach-Object { [int]$_.Number }) } catch { $nums = @() }
    [ordered]@{ deviceId = "$($pd.DeviceId)"; mediaType = "$($pd.MediaType)"; diskNumbers = $nums }
  })
}
Step 'logonUi' 'Get-Process -Name LogonUI（只读：锁屏推断依据）' {
  try {
    $lu = @(Get-Process -Name LogonUI -ErrorAction Stop)
    $out.logonUi = [ordered]@{ present = ($lu.Count -gt 0); count = $lu.Count }
  } catch {
    if ("$($_.FullyQualifiedErrorId)" -match '^NoProcessFoundForGivenName') { $out.logonUi = [ordered]@{ present = $false; count = 0 } } else { throw }
  }
}
Step 'monitor' 'Get-CimInstance root\wmi WmiMonitorBasicDisplayParams（只读：活动显示器属性，不是电源状态）' {
  $mon = @(Get-CimInstance -Namespace 'root/wmi' -ClassName WmiMonitorBasicDisplayParams -ErrorAction Stop)
  $out.monitor = [ordered]@{ count = $mon.Count; active = @($mon | ForEach-Object { [bool]$_.Active }) }
}
$out | ConvertTo-Json -Depth 6 -Compress
