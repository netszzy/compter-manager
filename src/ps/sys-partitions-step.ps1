Step 'partitions' 'Get-Partition（DriveLetter -> DiskNumber）' {
  $out.partitions = @(Get-Partition | Where-Object { "$($_.DriveLetter)" -match '^[A-Za-z]$' } | ForEach-Object {
    [ordered]@{ letter = "$($_.DriveLetter):"; disk = [int]$_.DiskNumber }
  })
}