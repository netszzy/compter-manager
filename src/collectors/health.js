'use strict';
// 硬件健康（只读）：普通信息在当前进程采集；可靠性计数按需使用隔离的 -File/-OutFile 调用。
// nvidia-smi 只用 --query-gpu 查询；找不到就跳过 GPU，不算错误。

const path = require('path');
const fsp = require('fs').promises;
const U = require('../util');
const H = require('./_sys-helpers');
const B = require('../rules/battery');

const EVENT_DAYS = 7;
const EVENT_PROVIDERS = ['disk', 'Ntfs', 'Microsoft-Windows-Ntfs', 'stornvme', 'storahci'];
const GPU_FIELDS = ['name', 'driver_version', 'temperature.gpu', 'utilization.gpu', 'memory.used', 'memory.total', 'power.draw', 'fan.speed'];

const PS_HEALTH = H.PS_STEP_FRAME + String.raw`
Step 'admin' 'WindowsPrincipal.IsInRole(Administrator)' {
  $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  $out.isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
Step 'physical' 'Get-PhysicalDisk 关联 Get-Disk（介质/盘号配对）' {
  $out.physical = @(Get-PhysicalDisk | ForEach-Object {
    $pd = $_
    $nums = @()
    try { $nums = @($pd | Get-Disk -ErrorAction Stop | ForEach-Object { [int]$_.Number }) } catch { $nums = @() }
    [ordered]@{ deviceId = "$($pd.DeviceId)"; diskNumbers = $nums; model = "$($pd.FriendlyName)".Trim(); mediaType = "$($pd.MediaType)"; busType = "$($pd.BusType)"
      size = [long]$pd.Size; health = "$($pd.HealthStatus)"; operational = "$(@($pd.OperationalStatus) -join ',')" }
  })
}
` + H.PS_PARTITIONS_STEP + String.raw`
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
Step 'battery' 'Get-CimInstance Win32_Battery + root\wmi BatteryFullChargedCapacity/BatteryCycleCount/BatteryStatus' {
  $out.battery = [ordered]@{ present = $false }
  try {
    $bat = @(Get-CimInstance -ClassName Win32_Battery -ErrorAction Stop)
    if ($bat.Count -gt 0) {
      $b = $bat[0]
      $status = $null; if ($null -ne $b.BatteryStatus) { $status = [int]$b.BatteryStatus }
      $percent = $null; if ($null -ne $b.EstimatedChargeRemaining) { $percent = [int]$b.EstimatedChargeRemaining }
      $runTime = $null; if ($null -ne $b.EstimatedRunTime) { $runTime = [int]$b.EstimatedRunTime }
      $design = $null; if ($null -ne $b.DesignCapacity) { $design = [int64]$b.DesignCapacity }
      $voltage = $null; if ($null -ne $b.Voltage) { $voltage = [int]$b.Voltage }
      $full = $null; $cycles = $null; $powerOnline = $null; $charging = $null; $chargeRate = $null; $dischargeRate = $null
      try { $x = @(Get-CimInstance -Namespace 'root\wmi' -ClassName BatteryFullChargedCapacity -ErrorAction Stop); if ($x.Count) { $full = [int64]$x[0].FullChargedCapacity } } catch {}
      try { $x = @(Get-CimInstance -Namespace 'root\wmi' -ClassName BatteryCycleCount -ErrorAction Stop); if ($x.Count) { $cycles = [int64]$x[0].CycleCount } } catch {}
      try {
        $x = @(Get-CimInstance -Namespace 'root\wmi' -ClassName BatteryStatus -ErrorAction Stop)
        if ($x.Count) {
          if ($null -ne $x[0].PowerOnline) { $powerOnline = [bool]$x[0].PowerOnline }
          if ($null -ne $x[0].Charging) { $charging = [bool]$x[0].Charging }
          if ($null -ne $x[0].ChargeRate) { $chargeRate = [int64]$x[0].ChargeRate }
          if ($null -ne $x[0].DischargeRate) { $dischargeRate = [int64]$x[0].DischargeRate }
        }
      } catch {}
      $out.battery = [ordered]@{
        present = $true; count = [int]$bat.Count; name = "$($b.Name)".Trim(); status = $status; percent = $percent
        estimatedRunTime = $runTime; designCapacity = $design; fullChargeCapacity = $full; cycleCount = $cycles
        voltage = $voltage; powerOnline = $powerOnline; charging = $charging; chargeRate = $chargeRate; dischargeRate = $dischargeRate
      }
    }
  } catch { $out.battery = [ordered]@{ present = $null; error = "$($_.Exception.Message)" } }
}
$out | ConvertTo-Json -Depth 6 -Compress
`;

const COMMAND_SUMMARY = 'pwsh -NoProfile: Get-PhysicalDisk; Get-Partition; '
  + `Get-WinEvent System 近 ${EVENT_DAYS} 天（${EVENT_PROVIDERS.join('/')}，Level 1-3）; nvidia-smi --query-gpu; `
  + 'Get-CimInstance Win32_Battery + root\\wmi Battery*';

const STEP_LIMITS = {
  admin: '管理员身份未能确认',
  physical: 'Get-PhysicalDisk 查询失败：物理盘健康状态未知',
  partitions: 'Get-Partition 查询失败：物理盘与盘符的对应未知',
  events: `System 日志查询失败：近 ${EVENT_DAYS} 天磁盘类错误计数未知`,
  gpu: 'nvidia-smi 查询失败：GPU 状态未知',
  battery: '电池状态查询失败：电池健康与充放电状态未知',
};

const num = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
// Get-StorageReliabilityCounter 对「控制器不提供」的字段会返回该类型最大值哨兵（UInt16→65535、UInt32→4294967295、UInt8→255）。
// 按字段位宽过滤，避免把哨兵当成真实读数（否则报告里会出现「温度 65535℃」这类假高危）。
const SMART_U8_UNKNOWN = 255;
const SMART_U16_UNKNOWN = 65535;
const SMART_U32_UNKNOWN = 4294967295;
const numU8 = v => { const n = num(v); return n === null || n === SMART_U8_UNKNOWN ? null : n; };
const numU16 = v => { const n = num(v); return n === null || n === SMART_U16_UNKNOWN ? null : n; };
const numU32 = v => { const n = num(v); return n === null || n === SMART_U32_UNKNOWN ? null : n; };
const numWear = v => { const n = numU8(v); return n === SMART_U16_UNKNOWN ? null : n; };
const LEVEL_NAME = { 1: 'critical', 2: 'error', 3: 'warning' };

/**
 * 电池原始读数 → 稳定结构。语义取自 findings/08 §7（容量健康、功率流向、充电判定）。
 * 台式机没有电池时 present=false 是事实，不是错误；查询失败才 present=null。
 */
function buildBattery(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.present === false) return { present: false };
  if (raw.present !== true) return { present: null, error: raw.error || '电池查询没有返回 present' };
  const status = num(raw.status);
  const rawPercent = num(raw.percent);
  // 255/其它越界值在部分驱动上表示"未知"，不当作 255%。
  const percent = rawPercent != null && rawPercent >= 0 && rawPercent <= 100 ? rawPercent : null;
  const design = numU32(raw.designCapacity);
  const full = numU32(raw.fullChargeCapacity);
  const cycles = numU32(raw.cycleCount);
  const onAc = raw.powerOnline === true ? true : raw.powerOnline === false ? false : (status === 2 || status === 3 ? true : null);
  const charging = raw.charging === true ? true : raw.charging === false ? false : B.statusCharging(status);
  const chargeRate = numU32(raw.chargeRate);
  const dischargeRate = numU32(raw.dischargeRate);
  // ChargeRate/DischargeRate 都以 mW 表示；有充电速率时取正，否则放电速率取负；两者都为 0 才是空闲。
  const rate = chargeRate != null && chargeRate > 0 ? chargeRate
    : dischargeRate != null && dischargeRate > 0 ? -dischargeRate
      : chargeRate === 0 && dischargeRate === 0 ? 0 : null;
  const flow = B.powerFlow(rate);
  const runtime = num(raw.estimatedRunTime);
  return {
    present: true, count: num(raw.count) || 1, name: H.nonEmpty(raw.name) || '', status,
    statusLabel: B.statusLabel(status), percent,
    // Win32_Battery 的 71582788 秒是"未知"哨兵；超过 5 年的剩余时间也不当作有效读数。
    estimatedRunTimeSec: runtime != null && runtime > 0 && runtime !== 71582788 && runtime < 5 * 365 * 24 * 3600 ? runtime : null,
    designCapacityMilliwattHours: design, fullChargeCapacityMilliwattHours: full,
    cycleCount: cycles, voltageMillivolts: numU16(raw.voltage),
    onAc, charging, powerFlow: flow, activelyCharging: B.isActivelyCharging(flow, charging),
    charged: B.isCharged(percent, onAc, charging),
    capacityHealthPct: B.capacityHealth(full, design),
    healthPct: B.healthPercent(null, full, design),
    powerWatts: B.powerWatts(rate),
  };
}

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
  // 分区按 Get-Disk 盘号命名空间（Get-Partition.DiskNumber）建表。
  const lettersByDisk = new Map();
  for (const p of H.arr(raw.partitions)) {
    const l = H.normLetter(p.letter);
    const d = Number(p.disk);
    if (!l || !Number.isInteger(d)) continue;
    if (!lettersByDisk.has(d)) lettersByDisk.set(d, []);
    lettersByDisk.get(d).push(l);
  }
  const disks = H.arr(raw.physical).map(d => {
    // 盘号/分区对应只在 PowerShell 侧确证了 diskNumbers（Get-PhysicalDisk | Get-Disk）时才可信；
    // 拿 Get-PhysicalDisk 的 DeviceId（形如 1-0）去套 Get-Disk 盘号是跨命名空间错配，会把 A 盘的分区安到 B 盘上。
    const nums = H.arr(d.diskNumbers).map(Number).filter(Number.isInteger);
    const deviceId = H.nonEmpty(d.deviceId);
    const number = nums.length ? nums[0] : num(d.deviceId);
    const srcNums = nums.length ? nums : (Number.isInteger(number) ? [number] : []);
    const diskLetters = [...new Set(srcNums.flatMap(k => lettersByDisk.get(k) || []))].sort();
    const mt = H.nonEmpty(d.mediaType);
    return {
      number, deviceId, model: H.nonEmpty(d.model) || '', mediaType: mt && !/^(unspecified|unknown|0)$/i.test(mt) ? mt : null,
      busType: H.nonEmpty(d.busType), sizeBytes: num(d.size) || 0,
      healthStatus: H.nonEmpty(d.health), operationalStatus: H.nonEmpty(d.operational),
      letters: diskLetters, reliability: null, reliabilityError: null,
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

  const battery = buildBattery(raw.battery);
  // 电池步骤整体失败已经由上面的 steps 循环记过；只有"步骤成功但 present 为空"才在这里补一条。
  if (battery && battery.present === null && !(steps.get('battery') && !steps.get('battery').ok)) {
    problems.push({ step: 'battery', error: battery.error || '电池状态未知', limit: STEP_LIMITS.battery });
  }

  return { data: { isAdmin, elevatedReliability: raw.elevatedReliability || null, disks, events, gpus, gpuTool, battery }, problems, relFailed: [] };
}

function applyReliability(disks, reliabilityArray) {
  // reliability.ps1 与 Get-PhysicalDisk 同命名空间（都按 DeviceId 输出），优先按 deviceId 字符串配对；
  // 兼容旧形状：再按 diskNumbers（Get-Disk 盘号）与把盘号当 deviceId 的字符串各兜一次。
  const relByDeviceId = new Map();
  const relByNumber = new Map();
  for (const r of H.arr(reliabilityArray)) {
    if (!r) continue;
    if (r.deviceId != null && String(r.deviceId) !== '') relByDeviceId.set(String(r.deviceId), r);
    for (const n of H.arr(r.diskNumbers).map(Number).filter(Number.isInteger)) if (!relByNumber.has(n)) relByNumber.set(n, r);
  }
  const relFailed = [];
  const updated = H.arr(disks).map(d => {
    const r = (d.deviceId != null ? relByDeviceId.get(String(d.deviceId)) : null)
      || (Number.isInteger(d.number) ? (relByNumber.get(d.number) || relByDeviceId.get(String(d.number))) : null)
      || null;
    let reliability = null, reliabilityError = null;
    if (r && r.ok) {
      reliability = {
        temperatureC: numU16(r.temperature) || null, temperatureMaxC: numU16(r.temperatureMax) || null, powerOnHours: numU32(r.powerOnHours),
        readErrorsTotal: numU32(r.readErrorsTotal), readErrorsUncorrected: numU32(r.readErrorsUncorrected),
        writeErrorsTotal: numU32(r.writeErrorsTotal), writeErrorsUncorrected: numU32(r.writeErrorsUncorrected),
        startStopCycles: numU32(r.startStop), loadUnloadCycles: numU32(r.loadUnload), wearPct: numWear(r.wear),
      };
      if (Object.values(reliability).every(v => v == null)) {
        reliability = null;
        reliabilityError = '控制器没有提供可靠性计数（字段全部为空）';
      }
    } else reliabilityError = r ? (r.error || '读取失败') : '没有返回这块盘的可靠性计数';
    if (reliabilityError) relFailed.push(d.number);
    return { ...d, reliability, reliabilityError };
  });
  return { disks: updated, relFailed };
}

async function readReliabilityFile(absPs1, absJson, { timeoutMs = 120000, signal } = {}) {
  if (path.resolve(absPs1) !== path.resolve(path.join(__dirname, 'reliability.ps1'))) {
    return { ok: false, data: null, res: null, error: '拒绝运行非仓库 reliability.ps1' };
  }
  if (!U.isInside(U.DIRS.tmp, path.resolve(absJson))) {
    return { ok: false, data: null, res: null, error: 'reliability OutFile 必须位于本工具 .tmp 目录' };
  }
  const res = await U.run(U.PWSH, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', absPs1, '-OutFile', absJson,
  ], { timeoutMs, signal });
  if (res.code !== 0) return { ok: false, data: null, res, error: res.error || U.firstLine(res.stderr) || `exit ${res.code}` };
  const data = await U.readJson(absJson, null);
  if (!Array.isArray(data)) return { ok: false, data: null, res, error: 'reliability JSON 不是数组' };
  return { ok: true, data, res, error: null };
}

async function run(ctx) {
  ctx.progress(5, '查询物理盘健康、磁盘类事件与 GPU');
  const r = await U.pwshJson(PS_HEALTH, { timeoutMs: 120000, signal: ctx.signal });
  ctx.addEvidence('硬件健康查询', r.res, { command: COMMAND_SUMMARY, note: r.ok ? null : r.error });
  if (!r.ok) {
    ctx.addError('pwsh', r.error);
    ctx.addLimit('硬件健康查询失败：本节没有数据，不代表硬件没有问题');
    return null;
  }
  H.recordSteps(ctx, r.data.steps, 'health/');
  const { data, problems } = buildHealthData(r.data);
  for (const p of problems) {
    ctx.addError(p.step, p.error);
    ctx.addLimit(p.limit);
  }

  const scanKey = String(ctx.scanId || `${process.pid}-${Date.now()}`).replace(/[^A-Za-z0-9_-]/g, '_');
  const absPs1 = path.join(__dirname, 'reliability.ps1');
  const absJson = path.join(U.DIRS.tmp, `health-rel-${scanKey}.json`);
  let relArr = null;
  let elevatedReliability = null;
  let adminReliabilityError = null;
  if (data.isAdmin === true) {
    await fsp.mkdir(path.dirname(absJson), { recursive: true });
    let rel;
    try { rel = await readReliabilityFile(absPs1, absJson, { timeoutMs: 120000, signal: ctx.signal }); }
    catch (e) { rel = { ok: false, error: e.message || String(e), res: null }; }
    if (rel.ok) relArr = rel.data;
    else {
      adminReliabilityError = rel.error;
      ctx.addError('reliability', rel.error);
      ctx.addLimit(`管理员进程内可靠性计数读取失败：${rel.error}`);
    }
    ctx.addEvidence('可靠性计数（管理员进程内 -File）', rel.res, {
      command: `pwsh -NoProfile -File "${absPs1}" -OutFile "${absJson}"`, note: rel.ok ? `${relArr.length} 块物理盘返回计数` : rel.error,
    });
  } else if (data.isAdmin === false && ctx.elevatedReliability === true) {
    await fsp.mkdir(path.dirname(absJson), { recursive: true });
    let elevated;
    try {
      elevated = await require('../elevated').runElevated({ ps1Path: absPs1, outFile: absJson, scanId: scanKey, signal: ctx.signal });
    } catch (e) { elevated = { ok: false, cancelled: false, error: e.message || String(e) }; }
    let error = elevated.ok ? null : (elevated.cancelled ? 'cancelled' : elevated.error || '提权进程失败');
    if (elevated.ok) {
      const parsed = await U.readJson(absJson, null);
      if (Array.isArray(parsed)) relArr = parsed;
      else error = 'reliability JSON 不是数组';
    }
    elevatedReliability = { attempted: true, ok: !!relArr, at: U.nowIso(), error };
    ctx.addEvidence('可靠性计数（一次性 UAC）', elevated.res || { code: elevated.ok ? 0 : -1, ms: elevated.ms }, {
      command: 'Start-Process pwsh.exe -Verb RunAs -File reliability.ps1 -OutFile <tmp-json>',
      note: elevatedReliability.ok ? `${relArr.length} 块物理盘返回计数` : error,
    });
    if (!elevatedReliability.ok) ctx.addLimit(`本次提权可靠性计数采集${error === 'cancelled' ? '已取消' : '失败'}：${error}；计数仍未知`);
  }

  const applied = applyReliability(data.disks, relArr);
  data.disks = applied.disks;
  if (adminReliabilityError) data.disks = data.disks.map(d => ({ ...d, reliabilityError: d.reliability ? null : adminReliabilityError }));
  data.elevatedReliability = elevatedReliability;
  const relFailed = applied.relFailed;
  if (relFailed.length) {
    const names = data.disks.filter(d => relFailed.includes(d.number)).map(d => `${d.number} 号 ${d.model}${d.letters.length ? `（${d.letters.join('/')}）` : ''}`);
    const queryErrors = data.disks.filter(d => relFailed.includes(d.number)).map(d => d.reliabilityError)
      .filter(e => e && !/控制器没有提供可靠性计数|没有返回这块盘的可靠性计数/.test(e));
    if (data.isAdmin === false && !elevatedReliability) {
      ctx.addLimit(`当前不是管理员：${names.join('、')} 的温度、通电时间与读写错误计数读不到；可用硬件健康页按钮，或 node src/cli.js scan --phases health --elevated-reliability --confirm 采集磁盘可靠性计数（只读）`);
    } else if (elevatedReliability && !elevatedReliability.ok) {
      ctx.addLimit(`${names.join('、')} 的可靠性计数本次提权${elevatedReliability.error === 'cancelled' ? '已取消' : '失败'}，仍未知；可重新从硬件健康页发起一次只读采集`);
    } else if (data.isAdmin == null) {
      ctx.addLimit(`管理员身份未能确认，${names.join('、')} 的可靠性计数本次未尝试；可重新巡检确认身份后再决定是否发起一次性采集`);
    } else if (adminReliabilityError || queryErrors.length) {
      const detail = adminReliabilityError || queryErrors.join('；');
      ctx.addLimit(`${names.join('、')} 的可靠性计数读取失败，不能据此判断控制器不支持：${detail}`);
    } else {
      ctx.addLimit(`${names.join('、')} 没有可靠性计数（控制器或驱动不提供），温度与通电时间未知；可用厂商工具或 CrystalDiskInfo 只读查看 SMART`);
    }
  }
  await fsp.unlink(absJson).catch(() => {});
  if (!data.gpuTool) ctx.addLimit('没有找到 nvidia-smi，跳过 GPU 状态（不是错误）');
  const batteryText = data.battery && data.battery.present === true
    ? `电池 ${data.battery.percent == null ? '电量未知' : `${data.battery.percent}%`}`
    : data.battery && data.battery.present === null ? '电池状态未知' : '未检测到电池';
  ctx.progress(100, `物理盘 ${data.disks.length} 块，磁盘类事件 ${data.events ? data.events.errors + data.events.warnings : '未知'} 条，GPU ${data.gpus.length} 块，${batteryText}`);
  return data;
}

module.exports = { id: 'health', run, buildHealthData, buildBattery, applyReliability, readReliabilityFile, parseGpuCsv, PS_HEALTH, EVENT_PROVIDERS };
