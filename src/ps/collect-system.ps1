
Step 'os' 'Get-CimInstance Win32_OperatingSystem' {
  $o = Get-CimInstance -ClassName Win32_OperatingSystem -Property Caption,Version,InstallDate,LastBootUpTime,FreePhysicalMemory,TotalVisibleMemorySize
  $out.os = [ordered]@{
    caption = $o.Caption; version = $o.Version
    installDate = Iso $o.InstallDate; lastBootTime = Iso $o.LastBootUpTime
    freeKB = [long]$o.FreePhysicalMemory; totalKB = [long]$o.TotalVisibleMemorySize
  }
}
Step 'registry' 'Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion"' {
  $cv = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
  $out.reg = [ordered]@{ displayVersion = $cv.DisplayVersion; currentBuild = [string]$cv.CurrentBuild; ubr = $cv.UBR; editionId = $cv.EditionID }
}
Step 'cpu' 'Get-CimInstance Win32_Processor' {
  $out.cpu = @(Get-CimInstance -ClassName Win32_Processor -Property Name,NumberOfCores,NumberOfLogicalProcessors | ForEach-Object {
    [ordered]@{ name = "$($_.Name)".Trim(); cores = [int]$_.NumberOfCores; logical = [int]$_.NumberOfLogicalProcessors }
  })
}
Step 'memory' 'Get-CimInstance Win32_PhysicalMemory' {
  $out.modules = @(Get-CimInstance -ClassName Win32_PhysicalMemory -Property Capacity,Speed,ConfiguredClockSpeed | ForEach-Object {
    [ordered]@{ capacity = [long]$_.Capacity; speed = $_.Speed; configured = $_.ConfiguredClockSpeed }
  })
}
Step 'pwsh' '$PSVersionTable; WindowsPrincipal.IsInRole(Administrator)' {
  $out.pwsh = [ordered]@{ version = $PSVersionTable.PSVersion.ToString(); path = [Environment]::ProcessPath }
  $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  $out.isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
Step 'volumes' 'Get-Volume（DriveType=Fixed）' {
  $out.volumes = @(Get-Volume | Where-Object { $_.DriveType -eq 'Fixed' -and ("$($_.DriveLetter)" -match '^[A-Za-z]$') } | ForEach-Object {
    [ordered]@{ letter = "$($_.DriveLetter):"; label = $_.FileSystemLabel; fileSystem = $_.FileSystem; size = [long]$_.Size; free = [long]$_.SizeRemaining }
  })
}
if (-not $out.Contains('volumes')) {
  Step 'volumes-fallback' 'Get-CimInstance Win32_LogicalDisk -Filter DriveType=3' {
    $out.volumes = @(Get-CimInstance -ClassName Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object {
      [ordered]@{ letter = "$($_.DeviceID)"; label = $_.VolumeName; fileSystem = $_.FileSystem; size = [long]$_.Size; free = [long]$_.FreeSpace }
    })
  }
}
