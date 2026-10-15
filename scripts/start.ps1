param([switch]$NoWindow)
# 启动「多 Agent 巡检台」：探测/启动本地服务，然后用 Edge 应用窗口打开。
# 服务只监听 127.0.0.1；窗口关闭后服务在空闲期满后自动退出。

$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$config = Get-Content -LiteralPath (Join-Path $root 'config\audit.config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$ports = @([int]$config.app.port) + @($config.app.portFallbacks | ForEach-Object { [int]$_ })
$logDir = Join-Path $root 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$outLog = Join-Path $logDir 'server-stdout.log'
$errLog = Join-Path $logDir 'server-stderr.log'

function Show-Failure([string]$Message) {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    [void][System.Windows.Forms.MessageBox]::Show($Message, '多 Agent 巡检台', 'OK', 'Error')
  } catch {}
  Set-Content -LiteralPath (Join-Path $logDir 'startup-error.log') -Value ("{0}`n{1}" -f (Get-Date -Format s), $Message) -Encoding utf8
}

function Test-OurServer([int]$Port) {
  try {
    $r = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/ping" -TimeoutSec 2
    return $r.app -eq 'compter-manager'
  } catch { return $false }
}

function Test-PortFree([int]$Port) {
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $Port)
  try { $listener.Start(); return $true } catch { return $false } finally { try { $listener.Stop() } catch {} }
}

function Find-Edge {
  $cands = @($config.app.edge,
    (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\Application\msedge.exe'))
  foreach ($hive in 'HKLM:', 'HKCU:') {
    try { $cands += (Get-ItemProperty -LiteralPath "$hive\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe" -ErrorAction Stop).'(default)' } catch {}
  }
  foreach ($c in $cands) { if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) { return $c } }
  return $null
}

function Open-Window([string]$Url) {
  if ($NoWindow) { Write-Output "READY $Url"; return }
  $edge = Find-Edge
  if (-not $edge) {
    # 没有 Edge 时只能用默认浏览器的日常配置打开：其中的扩展可能读取页面 token 并调用本地接口，先征求同意
    Add-Type -AssemblyName System.Windows.Forms
    $answer = [System.Windows.Forms.MessageBox]::Show(
      "未找到 Microsoft Edge，将改用默认浏览器打开 $Url 。`n日常浏览器里的扩展可能读取该页面并以你的身份调用本地接口。是否继续？",
      '多 Agent 巡检台', 'YesNo', 'Warning')
    if ($answer -ne 'Yes') { return }
  }
  if ($edge) {
    # 独立的 Edge 配置目录：窗口与日常浏览隔离，扩展不会注入本页面。
    $profileDir = Join-Path $root '.edge-profile'
    $size = if ($config.app.windowSize) { $config.app.windowSize } else { '1480,960' }
    Start-Process -FilePath $edge -ArgumentList @(
      "--app=$Url", "--user-data-dir=`"$profileDir`"", "--window-size=$size",
      '--no-first-run', '--no-default-browser-check', '--disable-extensions'
    ) | Out-Null
  } else {
    Start-Process $Url | Out-Null
  }
}

try {
  $node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
  $serverJs = Join-Path $root 'src\server.js'
  $chosen = $null

  foreach ($port in $ports) {
    if (Test-OurServer $port) { Open-Window "http://127.0.0.1:$port/"; exit 0 }
    if (Test-PortFree $port) { $chosen = $port; break }
  }
  if (-not $chosen) { throw "端口 $($ports -join '/') 都被其他程序占用，无法启动。" }

  Start-Process -FilePath $node -ArgumentList @("`"$serverJs`"", '--port', $chosen, '--auto-exit') `
    -WorkingDirectory $root -WindowStyle Hidden `
    -RedirectStandardOutput $outLog -RedirectStandardError $errLog | Out-Null

  $deadline = (Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $deadline) {
    if (Test-OurServer $chosen) { Open-Window "http://127.0.0.1:$chosen/"; exit 0 }
    Start-Sleep -Milliseconds 300
  }
  $tail = if (Test-Path -LiteralPath $errLog) { (Get-Content -LiteralPath $errLog -Tail 20 -Encoding utf8) -join "`n" } else { '' }
  throw "本地服务 20 秒内没有就绪（端口 $chosen）。`n$tail"
} catch {
  Show-Failure $_.Exception.Message
  exit 1
}
