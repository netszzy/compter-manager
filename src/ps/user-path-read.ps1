
$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $false)
$raw = $null; $kind = $null
if ($k) { $raw = $k.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); if ($null -ne $raw) { $kind = $k.GetValueKind('Path').ToString() } }
[ordered]@{ raw = $raw; kind = $kind; machine = [Environment]::GetEnvironmentVariable('Path', 'Machine') } | ConvertTo-Json -Compress
