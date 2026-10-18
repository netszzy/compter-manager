param([switch]$NoWindow)
# 启动「多 Agent 巡检台」：探测/启动本地服务，然后用 Edge 应用窗口打开。
# 服务只监听 127.0.0.1；窗口关闭后服务在空闲期满后自动退出。

$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))

# 先把日志目录定义好（不依赖配置）：这样任何早期错误（读配置失败、端口非法等）都能落到 startup-error.log，
# 而不是在 Show-Failure 里因为 $logDir 还没定义又抛一次错、把最需要留痕的启动失败吞掉。
$logDir = $null
try {
  $logDir = Join-Path $root 'logs'
  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
} catch {
  try {
    $logDir = Join-Path $env:TEMP 'compter-manager-logs'
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
  } catch { $logDir = $null }
}
$outLog = if ($logDir) { Join-Path $logDir 'server-stdout.log' } else { $null }
$errLog = if ($logDir) { Join-Path $logDir 'server-stderr.log' } else { $null }

function Show-Failure([string]$Message) {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    [void][System.Windows.Forms.MessageBox]::Show($Message, '多 Agent 巡检台', 'OK', 'Error')
  } catch {}
  # 写 startup-error.log：主目录不可用就退回 TEMP，绝不再因 Join-Path null 二次抛错。
  try {
    if ($logDir) {
      Set-Content -LiteralPath (Join-Path $logDir 'startup-error.log') -Value ("{0}`n{1}" -f (Get-Date -Format s), $Message) -Encoding utf8
    } else { throw '日志目录不可用' }
  } catch {
    try {
      $fallback = Join-Path $env:TEMP 'compter-manager-startup-error.log'
      Set-Content -LiteralPath $fallback -Value ("{0}`n{1}" -f (Get-Date -Format s), $Message) -Encoding utf8
    } catch {}
  }
}

function Test-OurServer([int]$Port) {
  try {
    $r = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/ping" -TimeoutSec 2
    return $r.app -eq 'compter-manager'
  } catch { return $false }
}

function Test-PortFree([int]$Port) {
  # 端口 0 会让 TcpListener 绑到随机临时端口而恒返回 true，误导成“端口空闲”后超时失败；越界端口同样直接判不可用。
  if ($Port -lt 1 -or $Port -gt 65535) { return $false }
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
    # windowSize 必须严格是 "宽,高"；含空格/其它字符的值会被拆成额外的 Chromium 旗标（注入面），不合规就回退默认。
    $size = '1480,960'
    $ws = "$($config.app.windowSize)".Trim()
    if ($ws -match '^\d+,\d+$') { $size = $ws }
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

  # 读配置放进 try：失败也能被 catch 到、写 startup-error.log，而不是在最需要留痕时裸抛。
  $config = Get-Content -LiteralPath (Join-Path $root 'config\audit.config.json') -Raw -Encoding UTF8 | ConvertFrom-Json

  # 端口校验：只接受能解析成 1-65535 的整数并去重。避免 [int]$null -> 0 让 Test-PortFree 0 恒真，
  # 造成“看似找到空闲端口、实际启动即失败”的误导性 20 秒超时。
  $ports = @()
  foreach ($cand in @($config.app.port) + @($config.app.portFallbacks)) {
    $p = 0
    if ([int]::TryParse("$cand", [ref]$p) -and $p -ge 1 -and $p -le 65535 -and ($ports -notcontains $p)) { $ports += $p }
  }
  if ($ports.Count -eq 0) { throw "配置里的 app.port / portFallbacks 没有可用的 1-65535 端口（当前 app.port = '$($config.app.port)'），无法启动。" }

  $chosen = $null
  foreach ($port in $ports) {
    if (Test-OurServer $port) { Open-Window "http://127.0.0.1:$port/"; exit 0 }
    if (Test-PortFree $port) { $chosen = $port; break }
  }
  if (-not $chosen) { throw "端口 $($ports -join '/') 都被其他程序占用，无法启动。" }

  $launch = @{
    FilePath = $node
    ArgumentList = @("`"$serverJs`"", '--port', $chosen, '--auto-exit')
    WorkingDirectory = $root
    WindowStyle = 'Hidden'
  }
  if ($outLog) { $launch.RedirectStandardOutput = $outLog }
  if ($errLog) { $launch.RedirectStandardError = $errLog }
  Start-Process @launch | Out-Null

  $deadline = (Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $deadline) {
    if (Test-OurServer $chosen) { Open-Window "http://127.0.0.1:$chosen/"; exit 0 }
    Start-Sleep -Milliseconds 300
  }
  $tail = if ($errLog -and (Test-Path -LiteralPath $errLog)) { (Get-Content -LiteralPath $errLog -Tail 20 -Encoding utf8) -join "`n" } else { '' }
  throw "本地服务 20 秒内没有就绪（端口 $chosen）。`n$tail"
} catch {
  Show-Failure $_.Exception.Message
  exit 1
}
