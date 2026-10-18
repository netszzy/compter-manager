
$r = @(Get-Command -Name $env:CM_CMD -All -CommandType Application,ExternalScript -ErrorAction SilentlyContinue | ForEach-Object { $_.Source })
[pscustomobject]@{ paths = $r } | ConvertTo-Json -Compress
