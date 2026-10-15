'use strict';
// 硬件健康（只读）：物理盘健康状态与可靠性计数器、近 7 天 System 日志里的磁盘类错误、NVIDIA GPU 状态。
// Get-StorageReliabilityCounter 通常需要管理员；读不到就如实记 limits，并提示用管理员跑一次本阶段。
// nvidia-smi 只用 --query-gpu 查询；找不到就跳过 GPU，不算错误。

const U = require('../util');
const H = require('./_sys-helpers');

const EVENT_DAYS = 7;
const EVENT_PROVIDERS = ['disk', 'Ntfs', 'Microsoft-Windows-Ntfs', 'stornvme', 'storahci'];
const GPU_FIELDS = ['name', 'driver_version', 'temperature.gpu', 'utilization.gpu', 'memory.used', 'memory.total', 'power.draw', 'fan.speed'];

const PS_HEALTH = H.PS_STEP_FRAME + String.raw`
Step 'admin' 'WindowsPrincipal.IsInRole(Administrator)' {
  $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  $out.isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
Step 'physical' 'Get-PhysicalDisk' {
  $out.physical = @(Get-PhysicalDisk | ForEach-Object {
    [ordered]@{ deviceId = "$($_.DeviceId)"; model = "$($_.FriendlyName)".Trim(); mediaType = "$($_.MediaType)"; busType = "$($_.BusType)"
      size = [long]$_.Size; health = "$($_.HealthStatus)"; operational = "$(@($_.OperationalStatus) -join ',')" }
  })
}
Step 'partitions' 'Get-Partition（DriveLetter -> DiskNumber）' {
  $out.partitions = @(Get-Partition | Where-Object { "$($_.DriveLetter)" -match '^[A-Za-z]$' } | ForEach-Object {
    [ordered]@{ letter = "$($_.DriveLetter):"; disk = [int]$_.DiskNumber }
  })
}
Step 'reliability' 'Get-PhysicalDisk | Get-StorageReliabilityCounter' {
  $out.reliability = @(foreach ($d in @(Get-PhysicalDisk)) {
    try {
      $c = $d | Get-StorageReliabilityCounter -ErrorAction Stop
      [ordered]@{ deviceId = "$($d.DeviceId)"; ok = $true; temperature = $c.Temperature; temperatureMax = $c.TemperatureMax
        powerOnHours = $c.PowerOnHours; readErrorsTotal = $c.ReadErrorsTotal; readErrorsUncorrected = $c.ReadErrorsUncorrected
        writeErrorsTotal = $c.WriteErrorsTotal; writeErrorsUncorrected = $c.WriteErrorsUncorrected
        startStop = $c.StartStopCycleCount; loadUnload = $c.LoadUnloadCycleCount; wear = $c.Wear }
    } catch {
      [ordered]@{ deviceId = "$($d.DeviceId)"; ok = $false; error = "$($_.Exception.Message)".Trim() }
    }
  })
}
Step 'events' 'Get-WinEvent System（近 ${EVENT_DAYS} 天，Level 1-3，disk/Ntfs/stornvme/storahci）' {
  $providers = @(${EVENT_PROVIDERS.map(p => `'${p}'`).join(', ')})
  $ev = @()
  try {
    $ev = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; Level = @(1, 2, 3); StartTime = (Get-Date).AddDays(-${EVENT_DAYS}) } -ErrorAction Stop |
      Where-Object { $providers -contains $_.ProviderName })
  } catch {
    if ("$($_.FullyQualifiedErrorId)" -notmatch 'NoMatchingEventsFound') { throw }
  }
  $out.events = [ordered]@{
    days = ${EVENT_DAYS}
    groups = @($ev | Group-Object ProviderName, Id, Level | ForEach-Object {
      $f = $_.Group[0]
      [ordered]@{ provider = $f.ProviderName; id = [int]$f.Id; level = [int]$f.Level; count = [int]$_.Count; last = Iso (($_.Group | Measure-Object TimeCreated -Maximum).Maximum) }
    })
    latest = @($ev | Sort-Object TimeCreated -Descending | Select-Object -First 10 | ForEach-Object {
      $msg = "$($_.Message)" -split "\r?\n" | Where-Object { $_.Trim() } | Select-Object -First 1
      [ordered]@{ time = Iso $_.TimeCreated; provider = $_.ProviderName; id = [int]$_.Id; level = [int]$_.Level; message = "$msg".Trim() }
    })
  }
}
Step 'gpu' 'nvidia-smi --query-gpu=${GPU_FIELDS.join(',')} --format=csv,noheader,nounits' {
  $exe = $null
  $cmd = Get-Command nvidia-smi -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd) { $exe = $cmd.Source }
  elseif (Test-Path -LiteralPath "$env:SystemRoot\System32\nvidia-smi.exe") { $exe = "$env:SystemRoot\System32\nvidia-smi.exe" }
  $out.gpu = [ordered]@{ tool = $exe; lines = @(); code = $null }
  if ($exe) {
    $lines = @(& $exe '--query-gpu=${GPU_FIELDS.join(',')}' '--format=csv,noheader,nounits' 2>$null)
    $out.gpu = [ordered]@{ tool = $exe; lines = @($lines | ForEach-Object { "$_" }); code = $LASTEXITCODE }
  }
}
$out | ConvertTo-Json -Depth 6 -Compress
`;

const COMMAND_SUMMARY = 'pwsh -NoProfile: Get-PhysicalDisk; Get-Partition; Get-StorageReliabilityCounter; '
  + `Get-WinEvent System 近 ${EVENT_DAYS} 天（${EVENT_PROVIDERS.join('/')}，Level 1-3）; nvidia-smi --query-gpu`;

const STEP_LIMITS = {
  admin: '管理员身份未能确认',
  physical: 'Get-PhysicalDisk 查询失败：物理盘健康状态未知',
  partitions: 'Get-Partition 查询失败：物理盘与盘符的对应未知',
  reliability: 'Get-StorageReliabilityCounter 整体失败：温度、通电时间与读写错误计数未知',
  events: `System 日志查询失败：近 ${EVENT_DAYS} 天磁盘类错误计数未知`,
  gpu: 'nvidia-smi 查询失败：GPU 状态未知',
};

const num = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const LEVEL_NAME = { 1: 'critical', 2: 'error', 3: 'warning' };

/** nvidia-smi CSV（noheader,nounits）→ GPU 列表；[N/A]、[Not Supported] 记 null。 */
function parseGpuCsv(lines) {
  const out = [];
  for (const line of H.arr(lines)) {
    const t = String(line || '').trim();
    if (!t) continue;
    const c = t.split(',').map(s => s.trim());
    if (c.length < GPU_FIELDS.length) continue;
    const n = s => (/^\[.*\]$|^N\/A$/i.test(s) ? null : num(s));
    out.push({
      name: c[0] || null, driver: c[1] || null, temperatureC: n(c[2]), utilizationPct: n(c[3]),
      memoryUsedMiB: n(c[4]), memoryTotalMiB: n(c[5]), powerW: n(c[6]), fanPct: n(c[7]),
    });
  }
  return out;
}

/** 纯函数：PowerShell 原始结果 → HealthData，以及失败步骤对应的 error/limit。 */
function buildHealthData(raw) {
  const steps = H.stepMap(raw);
  const problems = [];
  for (const s of steps.values()) {
    if (!s.ok) problems.push({ step: s.name, error: s.error || 'failed', limit: STEP_LIMITS[s.name] || `${s.name} 查询失败` });
  }
  const isAdmin = raw.isAdmin === true ? true : raw.isAdmin === false ? false : null;
  const letters = new Map();
  for (const p of H.arr(raw.partitions)) {
    const m = /^([A-Za-z]):?$/.exec(String(p.letter || '').trim());
    const d = Number(p.disk);
    if (!m || !Number.isInteger(d)) continue;
    if (!letters.has(d)) letters.set(d, []);
    letters.get(d).push(`${m[1].toUpperCase()}:`);
  }
  const rel = new Map(H.arr(raw.reliability).map(r => [String(r.deviceId), r]));
  const relFailed = [];
  const disks = H.arr(raw.physical).map(d => {
    const n = num(d.deviceId);
    const r = rel.get(String(d.deviceId)) || null;
    let reliability = null, reliabilityError = null;
    if (r && r.ok) {
      reliability = {
        temperatureC: num(r.temperature) || null, temperatureMaxC: num(r.temperatureMax) || null,
        powerOnHours: num(r.powerOnHours),
        readErrorsTotal: num(r.readErrorsTotal), readErrorsUncorrected: num(r.readErrorsUncorrected),
        writeErrorsTotal: num(r.writeErrorsTotal), writeErrorsUncorrected: num(r.writeErrorsUncorrected),
        startStopCycles: num(r.startStop), loadUnloadCycles: num(r.loadUnload), wearPct: num(r.wear),
      };
      // 计数器对象拿到了但全部字段为空：驱动/控制器不提供数据（例如部分 USB 桥接或老固件）
      if (Object.values(reliability).every(v => v == null)) { reliability = null; reliabilityError = '控制器没有提供可靠性计数（字段全部为空）'; }
    } else {
      reliabilityError = r ? (r.error || '读取失败') : (steps.get('reliability') && !steps.get('reliability').ok ? '可靠性计数查询整体失败' : '没有返回这块盘的可靠性计数');
    }
    if (reliabilityError) relFailed.push(n);
    const mt = H.nonEmpty(d.mediaType);
    return {
      number: n, model: H.nonEmpty(d.model) || '', mediaType: mt && !/^(unspecified|unknown|0)$/i.test(mt) ? mt : null,
      busType: H.nonEmpty(d.busType), sizeBytes: num(d.size) || 0,
      healthStatus: H.nonEmpty(d.health), operationalStatus: H.nonEmpty(d.operational),
      letters: (letters.get(n) || []).sort(), reliability, reliabilityError,
    };
  }).sort((a, b) => (a.number ?? 99) - (b.number ?? 99));

  const ev = raw.events || null;
  let events = null;
  if (ev && !(steps.get('events') && !steps.get('events').ok)) {
    const groups = H.arr(ev.groups).map(g => ({ provider: String(g.provider || ''), id: num(g.id), level: LEVEL_NAME[num(g.level)] || String(g.level), count: num(g.count) || 0, last: H.isoNorm(g.last) }))
      .sort((a, b) => b.count - a.count || a.provider.localeCompare(b.provider));
    const byLevel = lv => groups.filter(g => lv.includes(g.level)).reduce((s, g) => s + g.count, 0);
    events = {
      days: num(ev.days) || EVENT_DAYS, providers: EVENT_PROVIDERS.slice(),
      errors: byLevel(['critical', 'error']), warnings: byLevel(['warning']), groups,
      latest: H.arr(ev.latest).map(e => ({ time: H.isoNorm(e.time), provider: String(e.provider || ''), id: num(e.id), level: LEVEL_NAME[num(e.level)] || String(e.level), message: H.truncate(H.nonEmpty(e.message) || '', 200) })),
    };
  }

  const g = raw.gpu || null;
  const gpuTool = g && g.tool ? String(g.tool) : null;
  const gpus = gpuTool && (g.code === 0 || g.code == null) ? parseGpuCsv(g.lines) : [];
  if (gpuTool && g.code != null && g.code !== 0) problems.push({ step: 'gpu', error: `nvidia-smi 退出码 ${g.code}`, limit: STEP_LIMITS.gpu });

  return { data: { isAdmin, disks, events, gpus, gpuTool }, problems, relFailed };
}

async function run(ctx) {
  ctx.progress(5, '查询物理盘健康、可靠性计数、磁盘类事件与 GPU');
  const r = await U.pwshJson(PS_HEALTH, { timeoutMs: 120000, signal: ctx.signal });
  ctx.addEvidence('硬件健康查询（单次 pwsh）', r.res, { command: COMMAND_SUMMARY, note: r.ok ? null : r.error });
  if (!r.ok) {
    ctx.addError('pwsh', r.error);
    ctx.addLimit('硬件健康查询失败：本节没有数据，不代表硬件没有问题');
    return null;
  }
  H.recordSteps(ctx, r.data.steps, 'health/');
  const { data, problems, relFailed } = buildHealthData(r.data);
  for (const p of problems) {
    ctx.addError(p.step, p.error);
    ctx.addLimit(p.limit);
  }
  if (relFailed.length) {
    const names = data.disks.filter(d => relFailed.includes(d.number)).map(d => `${d.number} 号 ${d.model}${d.letters.length ? `（${d.letters.join('/')}）` : ''}`);
    ctx.addLimit(data.isAdmin === false
      ? `当前不是管理员：${names.join('、')} 的温度、通电时间与读写错误计数读不到；请用管理员 PowerShell 7 运行一次 node src/cli.js scan --phases health`
      : `${names.join('、')} 没有可靠性计数（控制器或驱动不提供），温度与通电时间未知；可用厂商工具或 CrystalDiskInfo 只读查看 SMART`);
  }
  if (!data.gpuTool) ctx.addLimit('没有找到 nvidia-smi，跳过 GPU 状态（不是错误）');
  ctx.progress(100, `物理盘 ${data.disks.length} 块，磁盘类事件 ${data.events ? data.events.errors + data.events.warnings : '未知'} 条，GPU ${data.gpus.length} 块`);
  return data;
}

module.exports = { id: 'health', run, buildHealthData, parseGpuCsv, PS_HEALTH, EVENT_PROVIDERS };
