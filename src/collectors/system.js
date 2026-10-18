'use strict';
// 系统与磁盘：一次 pwsh 调用取 OS / 注册表版本 / CPU / 内存条 / PowerShell / 管理员 / 卷 / 分区 / 物理盘 / 在场只读事实。
// 不用 Win32_Processor.CurrentClockSpeed（本机恒等于 MaxClockSpeed，是假值，见 MACHINE.md §4）。

const U = require('../util');
const H = require('./_sys-helpers');
const PRESENCE = require('../rules/presence');

const PS_SYSTEM = H.PS_STEP_FRAME + String.raw`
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
` + H.PS_PARTITIONS_STEP + String.raw`
if (-not $out.Contains('partitions')) {
  Step 'partitions-fallback' 'Get-CimInstance Win32_LogicalDiskToPartition' {
    $out.partitions = @(Get-CimInstance -ClassName Win32_LogicalDiskToPartition | ForEach-Object {
      $m = [regex]::Match("$($_.Antecedent.DeviceID)", 'Disk #(\d+)')
      if ($m.Success) { [ordered]@{ letter = "$($_.Dependent.DeviceID)"; disk = [int]$m.Groups[1].Value } }
    })
  }
}
Step 'disks' 'Get-Disk' {
  $out.disks = @(Get-Disk | ForEach-Object {
    $model = $_.FriendlyName
    if (-not $model) { $model = $_.Model }
    [ordered]@{ number = [int]$_.Number; model = "$model".Trim(); busType = "$($_.BusType)"; size = [long]$_.Size }
  })
}
if (-not $out.Contains('disks')) {
  Step 'disks-fallback' 'Get-CimInstance Win32_DiskDrive' {
    $out.disks = @(Get-CimInstance -ClassName Win32_DiskDrive -Property Index,Model,InterfaceType,Size | ForEach-Object {
      [ordered]@{ number = [int]$_.Index; model = "$($_.Model)".Trim(); busType = "$($_.InterfaceType)"; size = [long]$_.Size }
    })
  }
}
Step 'physicalDisks' 'Get-PhysicalDisk 关联 Get-Disk（MediaType 按盘号配对）' {
  $out.media = @(Get-PhysicalDisk | ForEach-Object {
    $pd = $_
    $nums = @()
    try { $nums = @($pd | Get-Disk -ErrorAction Stop | ForEach-Object { [int]$_.Number }) } catch { $nums = @() }
    [ordered]@{ deviceId = "$($pd.DeviceId)"; mediaType = "$($pd.MediaType)"; diskNumbers = $nums }
  })
}
Step 'logonUi' 'Get-Process -Name LogonUI（只读：锁屏推断依据）' {
  try {
    $lu = @(Get-Process -Name LogonUI -ErrorAction Stop)
    $out.logonUi = [ordered]@{ present = ($lu.Count -gt 0); count = $lu.Count }
  } catch {
    if ("$($_.FullyQualifiedErrorId)" -match '^NoProcessFoundForGivenName') { $out.logonUi = [ordered]@{ present = $false; count = 0 } } else { throw }
  }
}
Step 'monitor' 'Get-CimInstance root\wmi WmiMonitorBasicDisplayParams（只读：显示器电源状态）' {
  $mon = @(Get-CimInstance -Namespace 'root/wmi' -ClassName WmiMonitorBasicDisplayParams -ErrorAction Stop)
  $out.monitor = [ordered]@{ count = $mon.Count; active = @($mon | ForEach-Object { [bool]$_.Active }) }
}
$out | ConvertTo-Json -Depth 6 -Compress
`;

const COMMAND_SUMMARY = 'pwsh -NoProfile: Get-CimInstance Win32_OperatingSystem/Win32_Processor/Win32_PhysicalMemory; '
  + 'Get-ItemProperty HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion; Get-Volume; Get-Partition; Get-Disk; Get-PhysicalDisk; '
  + 'Get-Process -Name LogonUI; Get-CimInstance root\\wmi WmiMonitorBasicDisplayParams';

const STEP_LIMITS = {
  os: 'Win32_OperatingSystem 查询失败：系统版本、内存总量与可用量、启动时间未知',
  registry: '注册表 CurrentVersion 读取失败：DisplayVersion / Build / Edition 未知',
  cpu: 'Win32_Processor 查询失败：CPU 型号与核心数未知',
  memory: 'Win32_PhysicalMemory 查询失败：内存条容量与频率未知',
  pwsh: 'PowerShell 版本或管理员身份未能确认',
  volumes: 'Get-Volume 查询失败，卷列表改用 Win32_LogicalDisk',
  'volumes-fallback': 'Win32_LogicalDisk 也查询失败：卷容量与可用空间未知',
  partitions: 'Get-Partition 查询失败，盘符与物理盘的对应改用 Win32_LogicalDiskToPartition',
  'partitions-fallback': '盘符与物理盘的对应关系未知：同盘多分区判断不可用',
  disks: 'Get-Disk 查询失败，物理盘信息改用 Win32_DiskDrive（接口类型口径不同）',
  'disks-fallback': '物理盘型号、接口与容量未知',
  physicalDisks: 'Get-PhysicalDisk 查询失败：SSD/HDD 介质类型未知',
  logonUi: 'LogonUI 进程查询失败：锁屏状态未知，未知不等于未锁屏',
  monitor: '显示器电源状态查询失败：亮屏与否未知，不能当成熄屏',
};

const MEDIA_UNKNOWN = new Set(['', 'unspecified', 'unknown', '0']);

/** 纯函数：PowerShell 原始结果 -> SystemData，并给出失败步骤对应的 error/limit。 */
function buildSystemData(raw, nowMs = Date.now()) {
  const steps = H.stepMap(raw);
  const problems = [];
  for (const s of steps.values()) {
    if (!s.ok) problems.push({ step: s.name, error: s.error || 'failed', limit: STEP_LIMITS[s.name] || `${s.name} 查询失败` });
  }

  const os = raw.os || {};
  const reg = raw.reg || {};
  let build = null;
  if (reg.currentBuild) build = reg.ubr != null ? `${reg.currentBuild}.${reg.ubr}` : String(reg.currentBuild);
  const bootMs = os.lastBootTime ? Date.parse(os.lastBootTime) : NaN;

  const cpus = H.arr(raw.cpu);
  const cpu = cpus.length
    ? {
      name: H.nonEmpty(cpus[0].name),
      cores: cpus.reduce((a, c) => a + (Number(c.cores) || 0), 0),
      logicalProcessors: cpus.reduce((a, c) => a + (Number(c.logical) || 0), 0),
    }
    : { name: null, cores: null, logicalProcessors: null };

  const mhz = v => (Number(v) > 0 ? Number(v) : null);
  const memory = {
    totalBytes: os.totalKB != null ? Number(os.totalKB) * 1024 : null,
    freeBytes: os.freeKB != null ? Number(os.freeKB) * 1024 : null,
    modules: H.arr(raw.modules).map(m => ({
      capacityBytes: Number(m.capacity) || 0,
      speedMHz: mhz(m.speed),
      configuredSpeedMHz: mhz(m.configured),
    })),
  };

  const normLetter = H.normLetter;
  const letterDisk = new Map();
  for (const p of H.arr(raw.partitions)) {
    const l = normLetter(p.letter);
    if (l && Number.isInteger(Number(p.disk))) letterDisk.set(l, Number(p.disk));
  }

  const volumes = H.arr(raw.volumes)
    .map(v => {
      const letter = normLetter(v.letter);
      if (!letter) return null;
      const size = Number(v.size) || 0;
      const free = Number(v.free) || 0;
      return {
        letter,
        label: H.nonEmpty(v.label),
        fileSystem: H.nonEmpty(v.fileSystem),
        sizeBytes: size,
        freeBytes: free,
        freePct: size > 0 ? H.round((free / size) * 100, 1) : null,
        diskNumber: letterDisk.has(letter) ? letterDisk.get(letter) : null,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.letter.localeCompare(b.letter));

  const lettersByDisk = new Map();
  for (const [l, d] of letterDisk) {
    if (!lettersByDisk.has(d)) lettersByDisk.set(d, []);
    lettersByDisk.get(d).push(l);
  }
  for (const ls of lettersByDisk.values()) ls.sort();

  // 介质类型按「Get-PhysicalDisk 关联出来的 Get-Disk 盘号」配对，不再拿 Get-Disk 的 Number 去查
  // 由 Get-PhysicalDisk DeviceId 建的表——两者属不同命名空间（Storage Spaces／多命名空间 NVMe 的
  // DeviceId 形如 1-0，带读卡器时盘号也会错位），错配会把 A 盘介质安到 B 盘上。
  // 只有 PowerShell 侧确证了 diskNumbers 才采信；配对不上就留空，不猜。
  const mediaByNumber = new Map();
  let mediaRows = 0, mediaPaired = 0;
  for (const m of H.arr(raw.media)) {
    mediaRows++;
    const nums = H.arr(m.diskNumbers).map(Number).filter(Number.isInteger);
    if (!nums.length) continue;
    mediaPaired++;
    for (const n of nums) if (!mediaByNumber.has(n)) mediaByNumber.set(n, m.mediaType);
  }
  const physicalDisks = H.arr(raw.disks)
    .map(d => {
      const n = Number(d.number);
      const mt = mediaByNumber.get(n);
      return {
        number: n,
        model: H.nonEmpty(d.model) || '',
        busType: H.nonEmpty(d.busType),
        mediaType: mt == null || MEDIA_UNKNOWN.has(String(mt).toLowerCase()) ? null : String(mt),
        sizeBytes: Number(d.size) || 0,
        letters: lettersByDisk.get(n) || [],
      };
    })
    .sort((a, b) => a.number - b.number);

  // 盘号与物理盘介质对应关系未能确认时给出缺口说明（未知不折叠成「没有介质类型」）。
  const limits = [];
  const mediaStep = steps.get('physicalDisks');
  if (mediaStep && mediaStep.ok && mediaRows > 0 && mediaPaired < mediaRows) {
    limits.push('盘号与物理盘介质类型的对应关系未能完全确认（Get-Disk 与 Get-PhysicalDisk 属不同命名空间，Storage Spaces／多命名空间 NVMe 尤其如此）：未能确认对应关系的盘其介质类型记为未知，不会把 A 盘的介质类型安到 B 盘上');
  }

  // 大盘在前，与契约示例 [["E:","F:"],["D:","K:"]] 的顺序一致；盘大小未知时按盘号。
  const diskSize = new Map(physicalDisks.map(d => [d.number, d.sizeBytes]));
  const sharedDiskGroups = [...lettersByDisk.entries()]
    .filter(([, ls]) => ls.length >= 2)
    .sort(([a], [b]) => (diskSize.get(b) || 0) - (diskSize.get(a) || 0) || a - b)
    .map(([, ls]) => ls.slice());

  // 在场事实：两步都在但来源没上报时记为未知；两步都没跑到就整体记 null（未采集），不伪装成"未知"。
  const luStep = steps.get('logonUi');
  const moStep = steps.get('monitor');
  const presence = (luStep || moStep) ? PRESENCE.derivePresence({
    logonUi: luStep && luStep.ok && raw.logonUi ? { ok: true, present: raw.logonUi.present === true } : { ok: false },
    monitor: moStep && moStep.ok && raw.monitor ? { ok: true, count: Number(raw.monitor.count) || 0, active: H.arr(raw.monitor.active) } : { ok: false },
  }) : null;

  const data = {
    os: {
      caption: H.nonEmpty(os.caption),
      edition: H.nonEmpty(reg.editionId),
      displayVersion: H.nonEmpty(reg.displayVersion),
      version: H.nonEmpty(os.version),
      build,
      installDate: H.isoNorm(os.installDate),
      lastBootTime: H.isoNorm(os.lastBootTime),
      uptimeHours: Number.isFinite(bootMs) ? H.round((nowMs - bootMs) / 3600000, 1) : null,
    },
    cpu,
    memory,
    pwsh: { version: (raw.pwsh && raw.pwsh.version) || null, path: H.nonEmpty(raw.pwsh && raw.pwsh.path) },
    isAdmin: raw.isAdmin === true ? true : raw.isAdmin === false ? false : null,
    volumes,
    physicalDisks,
    sharedDiskGroups,
    presence,
  };
  return { data, problems, limits };
}

async function run(ctx) {
  ctx.progress(5, '查询系统、内存与磁盘');
  const r = await U.pwshJson(PS_SYSTEM, { timeoutMs: 90000, signal: ctx.signal });
  ctx.addEvidence('系统/硬件/磁盘查询（单次 pwsh）', r.res, { command: COMMAND_SUMMARY, note: r.ok ? null : r.error });
  if (!r.ok) {
    ctx.addError('pwsh', r.error);
    ctx.addLimit('系统信息查询失败：本节没有数据，不代表相应项目为 0');
    return null;
  }
  H.recordSteps(ctx, r.data.steps, 'system/');
  const { data, problems, limits } = buildSystemData(r.data);
  for (const p of problems) {
    ctx.addError(p.step, p.error);
    ctx.addLimit(p.limit);
  }
  for (const l of limits || []) ctx.addLimit(l);
  if (data.presence) for (const l of data.presence.limits) ctx.addLimit(l);
  ctx.progress(100, `卷 ${data.volumes.length} 个，物理盘 ${data.physicalDisks.length} 块`);
  return data;
}

module.exports = { id: 'system', run, buildSystemData, PS_SYSTEM };
