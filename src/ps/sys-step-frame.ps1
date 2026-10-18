
$out = [ordered]@{ steps = [System.Collections.Generic.List[object]]::new() }
function Step([string]$name, [string]$cmd, [scriptblock]$sb) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $err = $null
  try { & $sb } catch { $err = "$($_.Exception.Message)" }
  $out.steps.Add([ordered]@{ name = $name; command = $cmd; ok = ($null -eq $err); ms = [long]$sw.ElapsedMilliseconds; error = $err })
}
function Iso($d) {
  if ($null -eq $d) { return $null }
  return ([datetime]$d).ToUniversalTime().ToString('o')
}
