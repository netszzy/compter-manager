
$r = @()
$err = $null
try { $r = @(Get-Command -Name $env:CM_CMD -All -CommandType Application,ExternalScript -ErrorAction Stop | ForEach-Object { $_.Source }) }
catch {
  $notFound = ($_.CategoryInfo.Category -eq 'ObjectNotFound') -or ($_.CategoryInfo.Reason -eq 'CommandNotFoundException') -or ($_.Exception -is [Management.Automation.CommandNotFoundException])
  if (-not $notFound) { $err = $_.Exception.Message }
}
[pscustomobject]@{ paths = $r; error = $err } | ConvertTo-Json -Compress
