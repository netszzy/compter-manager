'use strict';
// system / processes / devenv 采集器测试：纯函数 + 打桩 runner 的集成测试。
// 不对真实系统执行任何外部命令；文件夹具只建在 .tmp/test-sys/ 下，结束即清理。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const U = require('../src/util');
const system = require('../src/collectors/system');
const processes = require('../src/collectors/processes');
const devenv = require('../src/collectors/devenv');

const FX_ROOT = path.join(U.DIRS.tmp, 'test-sys', `run-${process.pid}`);
const junctions = [];

function mkfile(p, content = '') {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}
function junction(target, link) {
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link, 'junction');
  junctions.push(link);
  return link;
}

test.after(() => {
  // 先摘掉 junction 本身，再删夹具目录，避免任何递归删除穿过链接
  for (const j of junctions.reverse()) { try { fs.rmdirSync(j); } catch { /* 已不存在 */ } }
  fs.rmSync(FX_ROOT, { recursive: true, force: true });
  // 只在为空时删掉标签目录；并行运行的其他夹具还在时保留
  try { fs.rmdirSync(path.dirname(FX_ROOT)); } catch { /* 非空或已不存在 */ }
});

const okRes = { code: 0, stdout: '', stderr: '', error: null, timedOut: false, truncated: false, ms: 3 };
const step = (name, ok = true, error = null) => ({ name, command: name, ok, ms: 1, error });

// ---------- system ----------

function systemRaw() {
  return {
    steps: ['os', 'registry', 'cpu', 'memory', 'pwsh', 'volumes', 'partitions', 'disks', 'physicalDisks'].map(n => step(n)),
    os: { caption: 'Microsoft Windows 11 Pro', version: '10.0.26300', installDate: '2026-06-09T11:33:58.0000000Z', lastBootTime: '2026-10-15T01:15:57.5000000Z', freeKB: 1000, totalKB: 2000 },
    reg: { displayVersion: '26H2', currentBuild: '26300', ubr: 9711, editionId: 'Professional' },
    cpu: [{ name: 'AMD Ryzen 7 5800X 8-Core Processor', cores: 8, logical: 16 }],
    modules: [{ capacity: 17179869184, speed: 3600, configured: 3600 }, { capacity: 17179869184, speed: 0, configured: null }],
    pwsh: { version: '7.6.6', path: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' },
    isAdmin: false,
    volumes: [
      { letter: 'C:', label: '', fileSystem: 'NTFS', size: 2000, free: 1452 },
      { letter: 'E:', label: 'LLM', fileSystem: 'NTFS', size: 1000, free: 814 },
      { letter: 'F:', label: 'Backup ', fileSystem: 'NTFS', size: 1000, free: 536 },
      { letter: 'D:', label: '程序', fileSystem: 'NTFS', size: 300, free: 295 },
      { letter: 'k', label: 'oldest', fileSystem: 'NTFS', size: 100, free: 59 },
    ],
    partitions: [
      { letter: 'C:', disk: 4 }, { letter: 'E:', disk: 1 }, { letter: 'F:', disk: 1 }, { letter: 'D:', disk: 0 }, { letter: 'K:', disk: 0 },
    ],
    disks: [
      { number: 0, model: 'WDC WD20EARX', busType: 'SATA', size: 2000398934016 },
      { number: 1, model: 'WDC WD40EZRZ', busType: 'SATA', size: 4000787030016 },
      { number: 4, model: 'Samsung SSD 990 PRO', busType: 'NVMe', size: 2000398934016 },
    ],
    media: [{ deviceId: '0', mediaType: 'Unspecified' }, { deviceId: '1', mediaType: 'HDD' }, { deviceId: '4', mediaType: 'SSD' }],
  };
}

test('system.buildSystemData：版本、内存、卷与同盘分组', () => {
  const now = Date.parse('2026-10-15T04:15:57.500Z');
  const { data, problems } = system.buildSystemData(systemRaw(), now);
  assert.deepEqual(problems, []);
  assert.equal(data.os.build, '26300.9711');
  assert.equal(data.os.edition, 'Professional');
  assert.equal(data.os.installDate, '2026-06-09T11:33:58.000Z');
  assert.equal(data.os.uptimeHours, 3);
  assert.deepEqual(data.cpu, { name: 'AMD Ryzen 7 5800X 8-Core Processor', cores: 8, logicalProcessors: 16 });
  assert.equal(data.memory.totalBytes, 2000 * 1024);
  assert.deepEqual(data.memory.modules[1], { capacityBytes: 17179869184, speedMHz: null, configuredSpeedMHz: null });
  assert.deepEqual(data.volumes.map(v => v.letter), ['C:', 'D:', 'E:', 'F:', 'K:']);
  const e = data.volumes.find(v => v.letter === 'E:');
  assert.equal(e.freePct, 81.4);
  assert.equal(e.diskNumber, 1);
  assert.equal(data.volumes.find(v => v.letter === 'C:').label, null);
  assert.equal(data.volumes.find(v => v.letter === 'F:').label, 'Backup');
  // 大盘（4TB）在前，与契约示例一致
  assert.deepEqual(data.sharedDiskGroups, [['E:', 'F:'], ['D:', 'K:']]);
  const d0 = data.physicalDisks.find(d => d.number === 0);
  assert.equal(d0.mediaType, null, 'Unspecified 记为未知');
  assert.deepEqual(d0.letters, ['D:', 'K:']);
});

test('system.buildSystemData：缺失或非法的容量/可用空间保留为未知，不折成 0', () => {
  const raw = systemRaw();
  raw.volumes.push({ letter: 'G:', label: '', fileSystem: 'NTFS', size: null, free: null });
  raw.volumes.push({ letter: 'H:', label: '', fileSystem: 'NTFS', size: 'abc', free: 12 });
  raw.disks.push({ number: 9, model: 'Unknown', busType: 'USB', size: null });
  raw.modules.push({ capacity: null, speed: 3600, configured: 3600 });
  const { data } = system.buildSystemData(raw, Date.now());
  const g = data.volumes.find(v => v.letter === 'G:');
  assert.deepEqual([g.sizeBytes, g.freeBytes, g.freePct], [null, null, null]);
  const h = data.volumes.find(v => v.letter === 'H:');
  assert.deepEqual([h.sizeBytes, h.freeBytes, h.freePct], [null, 12, null], '容量未知时不能算出比例');
  assert.equal(data.physicalDisks.find(d => d.number === 9).sizeBytes, null);
  assert.equal(data.memory.modules.at(-1).capacityBytes, null);
});

test('system.run：Get-Disk 失败时 addError + addLimit，其余字段照常返回', async t => {
  const raw = systemRaw();
  raw.steps = raw.steps.map(s => (s.name === 'disks' ? step('disks', false, 'Access denied') : s));
  raw.steps.push(step('disks-fallback', false, 'WMI error'));
  delete raw.disks;
  const orig = U.pwshJson;
  let script = null;
  U.pwshJson = async s => { script = s; return { ok: true, data: raw, res: okRes, error: null }; };
  t.after(() => { U.pwshJson = orig; });

  const ctx = U.createContext({ config: {}, phase: 'system' });
  const data = await system.run(ctx);
  assert.ok(!/CurrentClockSpeed/.test(script), '不使用 CurrentClockSpeed 假值');
  assert.deepEqual(ctx.errors.map(e => e.step), ['disks', 'disks-fallback']);
  assert.ok(ctx.limits.some(l => l.includes('Get-Disk')));
  assert.deepEqual(data.physicalDisks, []);
  assert.deepEqual(data.sharedDiskGroups, [['D:', 'K:'], ['E:', 'F:']], '盘大小未知时按盘号，仍能从分区得出');
  assert.equal(data.os.build, '26300.9711');
  assert.equal(data.volumes.length, 5);
});

test('system.run：pwsh 整体失败返回 null 并记录限制', async t => {
  const orig = U.pwshJson;
  U.pwshJson = async () => ({ ok: false, data: null, res: { ...okRes, code: 1 }, error: 'boom' });
  t.after(() => { U.pwshJson = orig; });
  const ctx = U.createContext({ config: {}, phase: 'system' });
  assert.equal(await system.run(ctx), null);
  assert.equal(ctx.errors.length, 1);
  assert.equal(ctx.limits.length, 1);
  assert.equal(ctx.evidence[0].exitCode, 1);
});

// ---------- system：在场只读事实 ----------

test('system.buildSystemData：两步可用时给出三值在场事实', () => {
  const raw = systemRaw();
  raw.steps = raw.steps.concat([step('logonUi'), step('monitor')]);
  raw.logonUi = { present: false, count: 0 };
  raw.monitor = { count: 1, active: [true] };
  const { data, problems } = system.buildSystemData(raw, Date.now());
  assert.deepEqual(problems, []);
  assert.deepEqual({ away: data.presence.away, lock: data.presence.sessionLocked, disp: data.presence.displayOn },
    { away: null, lock: false, disp: null }, 'Active 是活动显示器属性，不是电源状态');
  assert.ok(data.presence.limits.some(l => /不是显示器电源状态/.test(l)));

  raw.logonUi = { present: true, count: 1 };
  raw.monitor = { count: 1, active: [false] };
  assert.equal(system.buildSystemData(raw, Date.now()).data.presence.away, true, '锁屏足以判定不在场');
});

test('system.buildSystemData：旧巡检没跑过这两步时记为未采集，不伪装成未知', () => {
  const { data, problems } = system.buildSystemData(systemRaw(), Date.now());
  assert.equal(data.presence, null);
  assert.deepEqual(problems, [], '步骤缺失不算出错');
});

test('system.run：显示器来源没上报时写清"未知不等于熄屏"', async t => {
  const raw = systemRaw();
  raw.steps = raw.steps.concat([step('logonUi'), step('monitor')]);
  raw.logonUi = { present: false, count: 0 };
  raw.monitor = { count: 0, active: [] };
  const orig = U.pwshJson;
  U.pwshJson = async () => ({ ok: true, data: raw, res: okRes, error: null });
  t.after(() => { U.pwshJson = orig; });
  const ctx = U.createContext({ config: {}, phase: 'system' });
  const data = await system.run(ctx);
  assert.equal(data.presence.displayOn, null);
  assert.deepEqual(ctx.errors, []);
  assert.ok(ctx.limits.some(l => /不能当成熄屏/.test(l)), ctx.limits.join(' | '));
});

test('system.run：logonUi 步骤失败记 error+limit，在场整体未知', async t => {
  const raw = systemRaw();
  raw.steps = raw.steps.concat([step('logonUi', false, 'Access denied'), step('monitor')]);
  raw.monitor = { count: 1, active: [true] };
  const orig = U.pwshJson;
  U.pwshJson = async () => ({ ok: true, data: raw, res: okRes, error: null });
  t.after(() => { U.pwshJson = orig; });
  const ctx = U.createContext({ config: {}, phase: 'system' });
  const data = await system.run(ctx);
  assert.equal(data.presence.sessionLocked, null);
  assert.equal(data.presence.displayOn, null);
  assert.equal(data.presence.away, null, '锁屏未知时不能宣布在场');
  assert.deepEqual(ctx.errors.map(e => e.step), ['logonUi']);
  assert.ok(ctx.limits.some(l => /未知不等于未锁屏/.test(l)));
  assert.ok(!ctx.limits.some(l => /锁屏来源没有返回可用结果/.test(l)), '查询失败只说一遍');
});

test('安全：在场两步只读，且不出现写动词', () => {
  assert.match(system.PS_SYSTEM, /Get-Process -Name LogonUI/);
  assert.match(system.PS_SYSTEM, /WmiMonitorBasicDisplayParams/);
  assert.ok(!/Add-Type|Register-PowerLine|\.SendKeys/.test(system.PS_SYSTEM), '不注册消息循环，不注入输入');
});

// ---------- processes ----------

const WA = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1007.9446.0_x64__abc\\app\\';
const CONFIG = {
  processGroups: [
    { id: 'codex', name: 'Codex', exePrefix: ['C:\\Program Files\\WindowsApps\\OpenAI.Codex_'] },
    { id: 'zcode', name: 'ZCode', exePrefix: ['C:\\Apps\\ZCode\\'] },
    { id: 'orcaterm', name: 'OrcaTerm', exePrefix: ['C:\\Apps\\OrcaTerm\\'] },
    { id: 'ai-usage-dashboard', name: 'AI 用量面板', nameRegex: 'AIUsageDashboard|ai-usage' },
  ],
  protectedNames: [
    { pattern: 'clash|verge|mihomo|vpn07', reason: '代理链路（勿动清单）' },
    { pattern: 'hyper-?v|vmcompute|vmms|wsl', reason: 'Hyper-V / WSL 依赖' },
    { pattern: 'coworkvm|codexsandbox|codex.*sandbox', reason: 'Agent 沙箱服务' },
  ],
};

const P = (pid, ppid, name, exe, extra = {}) => ({ pid, ppid, name, exe, ws: 100, priv: 1000, created: 1000 + pid, cpuTicks: 0, ...extra });

function processRaw() {
  return {
    sampledAt: '2026-10-15T03:08:00.1234567Z', logicalProcessors: 16, elapsedSec: 3, selfPid: 501,
    processes: [
      P(0, 0, 'System Idle Process', null, { cpuTicks: null }),
      P(4, 0, 'System', null, { cpuTicks: null }),
      P(100, 4, 'explorer.exe', 'C:\\Windows\\explorer.exe'),
      P(200, 100, 'ChatGPT.exe', WA + 'ChatGPT.exe', { priv: 9000, cpuTicks: 4800000 }),
      P(201, 200, 'codex.exe', WA + 'resources\\codex.exe', { priv: 500 }),
      P(202, 201, 'node.exe', 'C:\\Program Files\\nodejs\\node.exe', { priv: 700, cpuTicks: null }),
      P(203, 202, 'python.exe', 'C:\\Py\\python.exe', { priv: 300 }),
      // PID 复用：父 PID 指向 Codex，但“父进程”比它晚创建，不能归入 Codex
      P(150, 200, 'stale-child.exe', 'C:\\Tools\\stale.exe', { created: 900 }),
      P(300, 100, 'AI-Usage-Dashboard-0.1.0-portable.exe', 'E:\\dash\\AI-Usage-Dashboard-0.1.0-portable.exe'),
      P(301, 300, 'AI Usage Dashboard.exe', 'C:\\Temp\\x\\AI Usage Dashboard.exe'),
      P(400, 100, 'ZCode.exe', 'C:\\Apps\\ZCode\\ZCode.exe', { cpuTicks: null }),
      P(401, 400, 'ZCode.exe', 'C:\\Apps\\ZCode\\ZCode.exe', { cpuTicks: null }),
      // 本工具：node 500 -> pwsh 501 -> conhost 502，均排除
      P(500, 100, 'node.exe', 'C:\\Program Files\\nodejs\\node.exe', { priv: 99999 }),
      P(501, 500, 'pwsh.exe', 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', { priv: 88888 }),
      P(502, 501, 'conhost.exe', 'C:\\Windows\\System32\\conhost.exe'),
      // 父子环：不能死循环
      P(600, 601, 'loop-a.exe', null),
      P(601, 600, 'loop-b.exe', null),
      P(700, 4, 'pythonw.exe', null),
      P(701, 4, 'vmms.exe', null),
      P(702, 4, 'vmms.exe', null),
    ],
  };
}

test('processes.analyzeProcesses：自身排除、父子链归组、CPU 换算', () => {
  const a = processes.analyzeProcesses(processRaw(), { config: CONFIG, selfPid: 500 });
  assert.deepEqual(a.excludedPids, [500, 501, 502]);
  assert.equal(a.sampledAt, '2026-10-15T03:08:00.123Z');
  assert.equal(a.cpuWindowSec, 3);
  const codex = a.groups.find(g => g.id === 'codex');
  assert.equal(codex.processCount, 4, 'ChatGPT -> codex.exe app-server -> node -> python 都归入 Codex');
  assert.deepEqual(codex.rootPids, [200]);
  assert.equal(codex.privateBytes, 9000 + 500 + 700 + 300);
  // 4.8e6 tick / (3 s * 1e7 * 16) * 100 = 1%
  assert.equal(codex.cpuPct, 1);
  assert.equal(a.procs.find(p => p.pid === 202).cpuPct, null, '读不到 CPU 记 null');
  assert.equal(a.procs.find(p => p.pid === 150).group, null, 'PID 复用不跟随');
  const dash = a.groups.find(g => g.id === 'ai-usage-dashboard');
  assert.equal(dash.processCount, 2, 'nameRegex 命中 + 子进程跟随');
  assert.deepEqual(dash.rootPids, [300]);
  const zcode = a.groups.find(g => g.id === 'zcode');
  assert.equal(zcode.cpuPct, null, '组内 CPU 全部未知时记 null，不记 0');
  const orca = a.groups.find(g => g.id === 'orcaterm');
  assert.equal(orca.processCount, 0);
  assert.equal(orca.cpuPct, 0);
  assert.ok(!a.procs.some(p => p.pid === 0), 'Idle 进程不计');
  assert.ok(!a.top.some(p => [500, 501, 502].includes(p.pid)));
  assert.equal(a.top[0].pid, 200);
  assert.deepEqual(a.totals, { processCount: 16, nodeCount: 1, pythonCount: 2 });
});

test('processes.analyzeProcesses：Top 只取 private 前 25', () => {
  const raw = { logicalProcessors: 4, elapsedSec: 3, processes: [] };
  for (let i = 1; i <= 40; i++) raw.processes.push(P(1000 + i, 4, `p${i}.exe`, null, { priv: i }));
  const a = processes.analyzeProcesses(raw, { config: CONFIG, selfPid: 1 });
  assert.equal(a.top.length, 25);
  assert.equal(a.top[0].privateBytes, 40);
  assert.equal(a.top[24].privateBytes, 16);
});

test('processes.isUnderWindowsDir：各种服务 PathName 写法', () => {
  const env = { SystemRoot: 'C:\\WINDOWS' };
  assert.equal(processes.isUnderWindowsDir('C:\\WINDOWS\\system32\\svchost.exe -k netsvcs -p', env), true);
  assert.equal(processes.isUnderWindowsDir('"C:\\Program Files\\Clash Verge\\clash-verge-service.exe"', env), false);
  assert.equal(processes.isUnderWindowsDir('C:\\Program Files\\Some Dir\\svc.exe --flag', env), false);
  assert.equal(processes.isUnderWindowsDir('\\SystemRoot\\System32\\drivers\\x.sys', env), true);
  assert.equal(processes.isUnderWindowsDir('system32\\lsass.exe', env), true);
  assert.equal(processes.isUnderWindowsDir('%SystemRoot%\\System32\\svchost.exe -k x', env), true);
  assert.equal(processes.isUnderWindowsDir('C:\\WindowsApps\\x.exe', env), false, '前缀必须是完整目录');
  assert.equal(processes.isUnderWindowsDir(null, env), null);
});

test('processes.buildStartup + findProtectedHits：服务过滤、截断与勿动命中', () => {
  const env = { SystemRoot: 'C:\\Windows' };
  const raw = {
    startupFolder: [
      { scope: 'user', name: 'AIUsageDashboardDesktop.lnk', target: 'C:\\Windows\\System32\\wscript.exe', arguments: '"E:\\dash\\run.vbs"' },
      { scope: 'common', name: 'Clash.lnk', target: '', arguments: null },
    ],
    runKeys: [{ hive: 'HKCU', name: 'GameViewer', command: 'C:\\gv.exe' }, { hive: 'HKLM32', name: 'Verge', command: 'x' }],
    tasks: [
      { path: '\\', name: 'ClaudeQuotaWidget', state: 'Disabled', actions: 'C:\\pwsh.exe ' + 'a'.repeat(400) },
      { path: '\\', name: 'CodexLogGuard', state: 'Disabled', actions: 'COM {abc}' },
      { path: '\\', name: 'HarmlessTask', state: 'Disabled', actions: 'C:\\tool.exe --password clash' },
    ],
    services: [
      { name: 'CoworkVMService', displayName: 'Claude', state: 'Running', startMode: 'Auto', pathName: '"C:\\Program Files\\WindowsApps\\Claude_1\\cowork-svc.exe"' },
      { name: 'brave', displayName: 'Brave Update', state: 'Stopped', startMode: 'Auto', pathName: 'C:\\Program Files\\Brave\\u.exe' },
      { name: 'manualStopped', displayName: 'x', state: 'Stopped', startMode: 'Manual', pathName: 'C:\\Program Files\\x.exe' },
      { name: 'vmms', displayName: 'Hyper-V Virtual Machine Management', state: 'Running', startMode: 'Auto', pathName: 'C:\\Windows\\system32\\vmms.exe' },
      { name: 'secret', displayName: 'no path', state: 'Running', startMode: 'Auto', pathName: null },
    ],
  };
  const { startup, matchIndex, unknownServicePaths } = processes.buildStartup(raw, env);
  assert.equal(startup.startupFolder[0].target, 'C:\\Windows\\System32\\wscript.exe "E:\\dash\\run.vbs"');
  assert.equal(startup.startupFolder[0].enabled, null, '未采集 StartupApproved 时不把启动项说成启用');
  assert.equal(startup.startupFolder[1].target, null);
  assert.equal(startup.scheduledTasks[0].actions.length, 160);
  assert.equal(startup.scheduledTasks[0].state, 'Disabled');
  assert.deepEqual(startup.services.map(s => s.name), ['brave', 'CoworkVMService']);
  assert.deepEqual(Object.keys(startup.services[0]).sort(), ['displayName', 'name', 'startType', 'status']);
  assert.equal(unknownServicePaths, 1);

  const a = processes.analyzeProcesses(processRaw(), { config: CONFIG, selfPid: 500 });
  // 落盘文本里的口令值已脱敏；勿动名单必须回查采集时的原始串，否则这个命中会漏掉。
  assert.ok(!startup.scheduledTasks.find(t => t.name === 'HarmlessTask').actions.includes('clash'));
  const hits = processes.findProtectedHits(CONFIG, { startup, rawServices: raw.services, procs: a.procs, matchIndex });
  const keys = hits.map(h => `${h.kind}:${h.name}`);
  assert.ok(keys.includes('task:HarmlessTask'), '脱敏后的参数仍要按原始串命中勿动名单');
  assert.ok(keys.includes('startup:Clash.lnk'));
  assert.ok(keys.includes('runKey:Verge'));
  assert.ok(keys.includes('service:CoworkVMService'));
  assert.ok(keys.includes('service:vmms'), 'System32 下的 Hyper-V 服务也要命中');
  assert.equal(keys.filter(k => k === 'process:vmms.exe').length, 1, '同名进程只记一次');
  assert.ok(!keys.includes('runKey:GameViewer'), '未配置的规则不命中');
  const withoutIndex = processes.findProtectedHits(CONFIG, { startup, rawServices: raw.services, procs: a.procs });
  assert.ok(!withoutIndex.some(h => h.name === 'HarmlessTask'), '对照：只看脱敏文本确实会漏');
});

test('processes.startupEnabledFromByte + buildStartup：02/06 启用，01/03/07 禁用，无记录默认启用', () => {
  assert.equal(processes.startupEnabledFromByte(0x02), true);
  assert.equal(processes.startupEnabledFromByte(0x06), true);
  assert.equal(processes.startupEnabledFromByte(0x01), false);
  assert.equal(processes.startupEnabledFromByte(0x03), false);
  assert.equal(processes.startupEnabledFromByte(0x07), false);
  assert.equal(processes.startupEnabledFromByte(0x05), null);
  assert.equal(processes.startupEnabledFromByte(null), null);
  const { startup } = processes.buildStartup({
    startupFolder: [
      { scope: 'user', name: 'Ollama.lnk', target: 'C:\\Ollama\\Ollama.exe' },
      { scope: 'user', name: 'AIUsageDashboardDesktop.lnk', target: 'C:\\dash\\run.vbs' },
      { scope: 'common', name: 'AdsPower.lnk', target: 'C:\\Ads\\AdsPower.exe' },
    ],
    runKeys: [
      { hive: 'HKCU', name: 'GameViewer', command: 'C:\\gv.exe' },
      { hive: 'HKCU', name: 'OneDrive', command: 'C:\\od.exe' },
      { hive: 'HKLM', name: 'SecurityHealth', command: 'C:\\sh.exe' },
      { hive: 'HKLM32', name: 'OldTool', command: 'C:\\old.exe' },
    ],
    startupApproved: [
      { hive: 'HKCU', kind: 'StartupFolder', name: 'ollama.lnk', b0: 3 },
      { hive: 'HKCU', kind: 'Run', name: 'OneDrive', b0: 1 },
      { hive: 'HKCU', kind: 'Run', name: 'GameViewer', b0: 2 },
      { hive: 'HKLM', kind: 'Run', name: 'SecurityHealth', b0: 6 },
      { hive: 'HKLM32', kind: 'Run32', name: 'OldTool', b0: 5 },
    ],
    startupApprovedDenied: ['HKLM:StartupFolder'],
    tasks: [], services: [],
  });
  assert.equal(startup.startupFolder[0].enabled, false);
  assert.equal(startup.startupFolder[1].enabled, true, '没有记录视为启用');
  assert.equal(startup.startupFolder[2].enabled, null, '该键读不到则未知');
  assert.deepEqual(startup.runKeys.map(r => r.enabled), [true, false, true, null]);
  const single = processes.buildStartup({
    startupFolder: [],
    runKeys: [{ hive: 'HKCU', name: 'Only', command: 'C:\\only.exe' }],
    startupApproved: { hive: 'HKCU', kind: 'Run', name: 'Only', b0: 3 },
    tasks: [], services: [],
  });
  assert.equal(single.startup.runKeys[0].enabled, false, '单条记录被收成对象时仍然算已采集');
});

test('processes.run：打桩 runner，两次 pwsh 均只读且结果正确组装', async t => {
  const startupRaw = {
    steps: ['identity', 'startupFolder', 'runKeys', 'startupApproved', 'scheduledTasks', 'services'].map(n => step(n)),
    isAdmin: false,
    startupFolder: [{ scope: 'user', name: 'Keep.lnk', target: 'C:\\keep.exe' }],
    runKeys: [{ hive: 'HKCU', name: 'GameViewer', command: 'C:\\gv.exe' }],
    startupApproved: [{ hive: 'HKCU', kind: 'Run', name: 'GameViewer', b0: 2 }],
    startupApprovedDenied: [],
    tasks: [{ path: '\\', name: 'CodexLogGuard', state: 'Disabled', actions: 'x' }],
    services: [],
  };
  const scripts = [];
  const orig = U.pwshJson;
  U.pwshJson = async s => {
    scripts.push(s);
    return { ok: true, data: /Start-Sleep/.test(s) ? { ...processRaw(), selfPid: process.pid + 1 } : startupRaw, res: okRes, error: null };
  };
  t.after(() => { U.pwshJson = orig; });
  const ctx = U.createContext({ config: CONFIG, phase: 'processes' });
  const data = await processes.run(ctx);
  assert.equal(scripts.length, 2);
  assert.ok(/Start-Sleep -Milliseconds 3000/.test(scripts[0]));
  assert.ok(/Win32_ComputerSystem[\s\S]*NumberOfLogicalProcessors/.test(scripts[0]), '逻辑核数取整机值，不受亲和性影响');
  assert.equal(data.cpuWindowSec, 3);
  assert.equal(data.logicalProcessors, 16);
  assert.deepEqual(data.excludedPids, [process.pid, process.pid + 1], '本 node 进程与本次 pwsh 都排除，即使快照里不在');
  assert.deepEqual(data.startup.scheduledTasks.map(x => x.name), ['CodexLogGuard']);
  assert.equal(data.startup.runKeys[0].enabled, true);
  assert.equal(data.startup.startupFolder[0].enabled, true, '没有 StartupApproved 记录时视为启用');
  assert.ok(ctx.limits.some(l => l.includes('非管理员')));
  assert.ok(!ctx.limits.some(l => l.includes('未区分')), '读到 StartupApproved 后不再声称未区分');
  assert.ok(!('procs' in data) && !('coverage' in data), '内部字段不外泄');
  assert.deepEqual(Object.keys(data).sort(), ['cpuWindowSec', 'excludedPids', 'groups', 'logicalProcessors', 'protectedHits', 'sampledAt', 'startup', 'top', 'totals']);
});

test('安全：脚本不取 CommandLine、不调用 Save()、不用 powershell.exe', () => {
  assert.ok(!/CommandLine/i.test(processes.PS_PROCESSES));
  assert.ok(!/CommandLine/i.test(processes.PS_STARTUP));
  assert.ok(!/\.Save\s*\(/i.test(processes.PS_STARTUP));
  assert.ok(/CreateShortcut/.test(processes.PS_STARTUP));
  for (const s of [processes.PS_PROCESSES, processes.PS_STARTUP, system.PS_SYSTEM, devenv.PS_DEVENV]) {
    assert.ok(!/powershell\.exe/i.test(s));
    assert.ok(!/\b(Set-|Remove-|Stop-|Start-Process|New-Item|Register-|Unregister-|Disable-|Enable-)/.test(s), '只读脚本');
  }
});

// ---------- processes：Mole StartupSource 的四个新增只读源 ----------

const NEW_STEP_NAMES = ['runOnce', 'policyRun', 'winlogon', 'packagedTasks'];

function newSourcesRaw() {
  return {
    steps: ['identity', 'startupFolder', 'runKeys', 'runOnce', 'policyRun', 'winlogon', 'startupApproved', 'packagedTasks', 'scheduledTasks', 'services'].map(n => step(n)),
    isAdmin: true,
    startupFolder: [{ scope: 'common', name: 'Tool.lnk', target: 'C:\\tool.exe' }],
    runKeys: [{ hive: 'HKCU', name: 'GameViewer', command: 'C:\\gv.exe' }],
    runOnce: [
      { hive: 'HKCU', name: 'One', command: 'C:\\one.exe --token=abcdefghij123456' },
      { hive: 'HKLM', name: 'Two', command: 'C:\\two.exe' },
      { hive: 'HKLM32', name: 'Three', command: 'C:\\three.exe' },
    ],
    runOnceErrors: [{ hive: 'HKLM32', path: 'Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\RunOnce', reason: 'NotFound' }],
    policyRun: [{ hive: 'HKLM', name: 'ManagedByPolicy', command: 'C:\\policy.exe' }],
    policyRunErrors: [{ hive: 'HKCU', path: 'Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer\\Run', reason: 'UnauthorizedAccessException' }],
    winlogon: [
      { hive: 'HKLM', name: 'Userinit', present: true, command: 'C:\\WINDOWS\\system32\\userinit.exe,' },
      { hive: 'HKLM', name: 'Shell', present: true, command: 'explorer.exe' },
      { hive: 'HKCU', name: 'Shell', present: false, command: null },
    ],
    winlogonErrors: [],
    startupApproved: [
      { hive: 'HKCU', kind: 'Run', name: 'GameViewer', b0: 2 },
      { hive: 'HKCU', kind: 'RunOnce', name: 'One', b0: 3 },
    ],
    startupApprovedOpened: ['HKCU:Run', 'HKCU:StartupFolder', 'HKCU:RunOnce'],
    startupApprovedDenied: [],
    packagedTasks: [
      { package: 'Demo.App_1.0.0.0_x64__abcdefghij123', familyName: 'Demo.App_abcdefghij123', applicationId: 'App', name: 'StartupTask', displayName: 'ms-resource:AppName', flags: '', manifestEnabled: true, root: 'C:\\Program Files\\WindowsApps\\Demo.App_1.0.0.0_x64__abcdefghij123', statePresent: true, state: 1, stateError: null },
      { package: 'Other.App_2.0.0.0_x64__xyz1234567890', familyName: 'Other.App_xyz1234567890', applicationId: 'App', name: 'OtherTask', manifestEnabled: false, root: 'C:\\WindowsApps\\Other', statePresent: true, state: 2, stateError: null },
      { package: 'Lost.App_1.0.0.0_x64__lostlostlo1', familyName: 'Lost.App_lostlostlo1', applicationId: 'App', name: 'LostTask', root: 'C:\\WindowsApps\\Lost', statePresent: false, state: null, stateError: 'UnauthorizedAccessException' },
    ],
    packagedTaskErrors: [{ stage: 'state', name: 'Lost.App_lostlostlo1\\LostTask', reason: 'UnauthorizedAccessException' }],
    packagedTasksNoRoot: 2, packagedTasksNoManifest: 3, packagedTasksManifestErrors: 1,
    tasks: [{ path: '\\', name: 'DemoTask', state: 'Ready', actions: 'x' }],
    services: [],
  };
}

test('processes.buildStartup：四个新源单独成组，source 只用 Mole 的 StartupSource 枚举名', () => {
  const { startup } = processes.buildStartup(newSourcesRaw(), { SystemRoot: 'C:\\Windows' });
  assert.deepEqual(Object.keys(startup), ['startupFolder', 'runKeys', 'runOnce', 'policyRun', 'winlogon', 'packagedTasks', 'scheduledTasks', 'services']);
  assert.deepEqual(startup.runOnce.map(r => r.source), ['UserRunOnce', 'MachineRunOnce', 'MachineRunOnce32']);
  assert.deepEqual(startup.runOnce.map(r => r.scope), ['user', 'machine', 'machine32']);
  assert.deepEqual(startup.policyRun.map(r => r.source), ['MachinePolicyRun'], '策略 Run 单独成组，不并入 runKeys');
  assert.equal(startup.runKeys.length, 1, '普通 Run 仍然只有它自己那一条');
  assert.deepEqual(startup.winlogon.map(r => r.source), ['MachineWinlogon', 'MachineWinlogon', 'UserWinlogon']);
  assert.deepEqual(startup.winlogon.map(r => r.present), [true, true, false], '值是否存在是事实，读不到不写成存在');
  assert.deepEqual(startup.packagedTasks.map(r => r.source), ['PackagedTask', 'PackagedTask', 'PackagedTask']);
  assert.deepEqual(startup.startupFolder.map(r => r.source), ['CommonStartupFolder']);
  assert.deepEqual(startup.runKeys.map(r => r.source), ['UserRun']);
  assert.deepEqual(startup.scheduledTasks.map(r => r.source), ['ScheduledTask']);
  // 除 services（既有断言钉住其键集合）外，每项的 source 必须落在 15 个枚举名内
  for (const [key, list] of Object.entries(startup)) {
    if (key === 'services') continue;
    for (const item of list) {
      assert.ok(processes.MOLE_STARTUP_SOURCES.includes(item.source), `${key} 的 source=${item.source} 不在 Mole 枚举里`);
    }
  }
  assert.equal(startup.runOnce[0].command.includes('***'), true, 'RunOnce 参数同样脱敏');
  assert.equal(startup.packagedTasks[0].packageFamilyName, 'Demo.App_abcdefghij123');
  assert.equal(startup.packagedTasks[0].flags, null, '清单里没有 Flags 属性时保持未知，不编造');
});

test('启动项权限错误转成 limit：Run 键与启动文件夹不再静默为空', () => {
  const raw = {
    startupApproved: [], startupFolder: [], runKeys: [], runOnce: [], policyRun: [], winlogon: [],
    packagedTasks: [], tasks: [], services: [],
    runKeysErrors: [{ hive: 'HKLM', path: 'Software\\Microsoft\\Windows\\CurrentVersion\\Run', reason: 'UnauthorizedAccessException' }],
    startupFolderErrors: [{ scope: 'user', path: 'C:\\Users\\u\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup', reason: 'UnauthorizedAccessException' }],
  };
  const { startupLimits } = processes.buildStartup(raw, { SystemRoot: 'C:\\Windows' });
  assert.ok(startupLimits.some(l => l.includes('Run 键无法打开')), startupLimits.join('\n'));
  assert.ok(startupLimits.some(l => l.includes('启动文件夹无法读取')), startupLimits.join('\n'));
});

test('processes.buildStartup：RunOnce 用 StartupApproved\\RunOnce，键没打开时只记 null 且不编造启用', () => {
  const raw = newSourcesRaw();
  const { startup, startupLimits } = processes.buildStartup(raw, { SystemRoot: 'C:\\Windows' });
  assert.deepEqual(startup.runOnce.map(r => r.enabled), [false, null, null], 'HKLM/HKLM32 的 StartupApproved\\RunOnce 没确认存在过 -> 未知');
  assert.deepEqual(startup.policyRun.map(r => r.enabled), [null], '策略托管项没有禁用标志');
  assert.deepEqual(startup.winlogon.map(r => r.enabled), [null, null, null]);
  assert.deepEqual(startup.packagedTasks.map(r => r.enabled), [true, null, null], 'State 1=启用、2 未证实、读不到为 null');
  assert.deepEqual(startup.packagedTasks.map(r => r.state), [1, 2, null]);
  assert.ok(startupLimits.some(l => l.includes('策略 Run 键无法打开') && l.includes('HKCU') && l.includes('AccessDenied')), startupLimits.join('\n'));
  assert.ok(startupLimits.some(l => l.includes('RunOnce 键不存在') && l.includes('HKLM32')));
  assert.ok(startupLimits.some(l => l.includes('StartupApproved\\RunOnce') && l.includes('记为未知')));
  assert.ok(startupLimits.some(l => l.includes('单独成组') && l.includes('Policies\\Explorer\\Run')));
  assert.ok(startupLimits.some(l => l.includes('不写任何值') && l.includes('Winlogon')));
  assert.ok(startupLimits.some(l => l.includes('6 个包定位不到 AppxManifest.xml')));
  assert.ok(startupLimits.some(l => l.includes('1 个打包启动任务读不到 SystemAppData 的 State')));
  assert.ok(startupLimits.some(l => l.includes('1 个打包启动任务的 State 取值不在已证实集合')));
});

test('processes.buildStartup：打包启动任务的 State 缺失或类型未知时不折成 0（禁用）', () => {
  const raw = newSourcesRaw();
  raw.packagedTasks = [
    { package: 'A_1.0.0.0_x64__aaaaaaaaaaaaa', familyName: 'A_aaaaaaaaaaaaa', name: 'T', root: 'C:\\a', statePresent: false, state: 0 },
    { package: 'B_1.0.0.0_x64__bbbbbbbbbbbb', familyName: 'B_bbbbbbbbbbbb', name: 'T', root: 'C:\\b', statePresent: true, state: 'not-a-number' },
    { package: 'C_1.0.0.0_x64__cccccccccccc', familyName: 'C_cccccccccccc', name: 'T', root: 'C:\\c', statePresent: true, state: 3 },
  ];
  const { startup, startupLimits } = processes.buildStartup(raw, { SystemRoot: 'C:\\Windows' });
  assert.deepEqual(startup.packagedTasks.map(p => p.state), [null, null, 3]);
  assert.deepEqual(startup.packagedTasks.map(p => p.enabled), [null, null, null]);
  assert.ok(startupLimits.some(l => l.includes('2 个打包启动任务读不到 SystemAppData 的 State')));
  assert.ok(startupLimits.some(l => l.includes('1 个打包启动任务的 State 取值不在已证实集合')));
});

test('processes.packagedEnabledFromState：只认 0/1，其余一律未知', () => {
  assert.equal(processes.packagedEnabledFromState(0), false);
  assert.equal(processes.packagedEnabledFromState(1), true);
  assert.equal(processes.packagedEnabledFromState(2), null);
  assert.equal(processes.packagedEnabledFromState(3), null);
  assert.equal(processes.packagedEnabledFromState(4), null);
  assert.equal(processes.packagedEnabledFromState(-1), null);
  assert.equal(processes.packagedEnabledFromState(null), null);
  assert.equal(processes.packagedEnabledFromState(''), null);
  assert.equal(processes.packagedEnabledFromState('1'), true, 'ConvertTo-Json 偶尔给字符串数字');
  assert.equal(processes.packagedEnabledFromState(true), null, '布尔不是 DWORD，不猜');
});

test('processes.run：打桩 runner 采集新四源；步骤失败时 addError + addLimit，既有源不受影响', async t => {
  const startupRaw = newSourcesRaw();
  const scripts = [];
  const orig = U.pwshJson;
  U.pwshJson = async s => {
    scripts.push(s);
    return { ok: true, data: /Start-Sleep/.test(s) ? { ...processRaw(), selfPid: process.pid + 1 } : startupRaw, res: okRes, error: null };
  };
  t.after(() => { U.pwshJson = orig; });
  const ctx = U.createContext({ config: CONFIG, phase: 'processes' });
  const data = await processes.run(ctx);
  assert.equal(scripts.length, 2, '新源仍走同一次 pwsh，不额外起进程');
  assert.deepEqual(data.startup.runOnce.map(r => r.name), ['One', 'Two', 'Three']);
  assert.deepEqual(data.startup.policyRun.map(r => r.name), ['ManagedByPolicy']);
  assert.equal(data.startup.policyRun[0].enabled, null);
  assert.deepEqual(data.startup.winlogon.map(r => r.name), ['Userinit', 'Shell', 'Shell']);
  assert.deepEqual(data.startup.packagedTasks.map(r => r.enabled), [true, null, null]);
  assert.ok(ctx.limits.some(l => l.includes('策略 Run 键无法打开')), '权限拒绝必须落到 limits');
  assert.ok(!ctx.errors.length, '步骤都成功时不记 error');
});

test('processes.run：新源步骤失败时记为未知，不写成「没有该来源的启动项」', async t => {
  const startupRaw = newSourcesRaw();
  // 步骤失败 = 该步没有产出任何条目：真实 pwsh 里 $out.<键> 不会被赋值，这里按同一形状删掉。
  for (const k of ['runOnce', 'runOnceErrors', 'policyRun', 'policyRunErrors', 'winlogon', 'winlogonErrors',
    'packagedTasks', 'packagedTaskErrors', 'packagedTasksNoRoot', 'packagedTasksNoManifest', 'packagedTasksManifestErrors']) {
    delete startupRaw[k];
  }
  startupRaw.steps = ['identity', 'startupFolder', 'runKeys', 'startupApproved', 'scheduledTasks', 'services'].map(n => step(n))
    .concat(NEW_STEP_NAMES.map(n => step(n, false, 'Access to the registry key is denied.')));
  const orig = U.pwshJson;
  U.pwshJson = async s => ({ ok: true, data: /Start-Sleep/.test(s) ? { ...processRaw(), selfPid: process.pid + 1 } : startupRaw, res: okRes, error: null });
  t.after(() => { U.pwshJson = orig; });
  const ctx = U.createContext({ config: CONFIG, phase: 'processes' });
  const data = await processes.run(ctx);
  for (const name of NEW_STEP_NAMES) {
    assert.ok(ctx.errors.some(e => e.step === name), `${name} 要记 error`);
    assert.ok(ctx.limits.some(l => l.includes(name) || l.includes('未知')), `${name} 要记 limit`);
    assert.deepEqual(data.startup[name], [], `${name} 失败后是空数组加限制说明，不编造条目`);
  }
  assert.equal(data.startup.startupFolder.length, 1, '局部失败不影响其余源');
});

test('安全：新增四个源仍是只读注册表查询，不写值、不调用 powershell.exe', () => {
  const src = processes.PS_STARTUP;
  for (const name of NEW_STEP_NAMES) {
    assert.match(src, new RegExp(`Step '${name}' 'Reg|Step '${name}' 'Get`), `${name} 步骤要有 Step 标记与命令形状`);
  }
  assert.ok(!/OpenSubKey\([^)]*\$true/.test(src), '绝不以可写方式打开注册表');
  assert.ok(!/\.SetValue\(/i.test(src) && !/New-ItemProperty|Set-ItemProperty|Remove-ItemProperty/i.test(src), '不写注册表值');
  assert.ok(/Get-AppxPackage/.test(src) && /PackageRootFolder/.test(src), '打包任务保留 Get-AppxPackage 只读兜底');
  assert.ok(/Policies\\Explorer\\Run/.test(src) && /CurrentVersion\\RunOnce/.test(src) && /Winlogon/.test(src));
});

// ---------- devenv：解析 ----------

test('devenv.parsePyList / parseUvList / mergePythons', () => {
  const py = devenv.parsePyList(String.raw` -V:3.14 *        C:\Py\pythoncore-3.14-64\python.exe
 -V:3.11          C:\Py\Python311\python.exe
 -V:Astral/CPython3.12.13 C:\uv\cpython-3.12.13\python.exe
 -3.10-64         C:\Old\python.exe
`);
  assert.deepEqual(py.map(p => p.version), ['3.14', '3.11', '3.12.13', '3.10']);
  assert.equal(py[0].isDefault, true);
  const uv = devenv.parseUvList(String.raw`cpython-3.14.5-windows-x86_64-none     C:\Py\pythoncore-3.14-64\python.exe
cpython-3.13.0rc1-windows-x86_64-none  C:\Users\x\.local\bin\python3.13.exe -> C:\uv\python.exe
cpython-3.11.9-windows-x86_64-none     c:\py\python311\python.exe
`);
  assert.deepEqual(uv.map(p => p.version), ['3.14.5', '3.13.0rc1', '3.11.9']);
  assert.equal(uv[1].path, 'C:\\Users\\x\\.local\\bin\\python3.13.exe');
  const merged = devenv.mergePythons(py, uv, [{ version: null, path: 'C:\\Py\\Python311\\python.exe', source: 'path' }]);
  const p314 = merged.find(p => /3\.14-64/.test(p.path));
  assert.equal(p314.version, '3.14.5', '版本取更精确的一个');
  assert.equal(p314.source, 'py-launcher', '来源保留首次发现');
  const p311 = merged.filter(p => /python311\\python\.exe$/i.test(p.path));
  assert.equal(p311.length, 1, '路径大小写不同也去重');
  assert.equal(p311[0].version, '3.11.9');
});

test('devenv.parseWslList：UTF-16 输出解码与默认标记', () => {
  const text = '  NAME            STATE           VERSION\r\n* Ubuntu          Stopped         2\r\n  docker-desktop  Running         2\r\n';
  const decoded = U.decode(Buffer.from(text, 'utf16le'), 'auto');
  assert.deepEqual(devenv.parseWslList(decoded), [
    { name: 'Ubuntu', state: 'Stopped', version: 2, isDefault: true },
    { name: 'docker-desktop', state: 'Running', version: 2, isDefault: false },
  ]);
  assert.deepEqual(devenv.parseWslList('Windows Subsystem for Linux has no installed distributions.\r\n'), []);
  assert.deepEqual(devenv.parseWslList(''), []);
});

test('devenv.shimTargets / packageRoot', () => {
  const t = devenv.shimTargets('@"%~dp0\\..\\global\\v11\\9dc\\node_modules\\@pnpm\\exe\\pnpm.exe"   %*\r\nSET "NODE_EXE=%~dp0\\node.exe"\r\n"%dp0%\\node_modules\\x\\cli.js"', 'C:\\pn\\bin');
  assert.deepEqual(t, ['C:\\pn\\global\\v11\\9dc\\node_modules\\@pnpm\\exe\\pnpm.exe', 'C:\\pn\\bin\\node.exe', 'C:\\pn\\bin\\node_modules\\x\\cli.js']);
  assert.equal(devenv.packageRoot(t[0]), 'C:\\pn\\global\\v11\\9dc\\node_modules\\@pnpm\\exe');
  assert.equal(devenv.packageRoot('C:\\a\\node_modules\\npm\\bin\\npm-cli.js'), 'C:\\a\\node_modules\\npm');
  assert.equal(devenv.packageRoot('C:\\a\\node.exe'), null);
  assert.equal(devenv.pickPrimary(['C:\\n\\npm', 'C:\\n\\npm.cmd']), 'C:\\n\\npm.cmd', '无扩展名脚本不是 cmd/pwsh 的首选');
  assert.equal(devenv.isStoreAlias('C:\\Users\\x\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe'), true);
});

test('devenv.packageFromShim：只读包装器前 64 KiB，超长文件不整份读入', async () => {
  const dir = path.join(FX_ROOT, 'shim-bound');
  mkfile(path.join(dir, 'node_modules', 'npm', 'package.json'), JSON.stringify({ name: 'npm', version: '11.0.0' }));
  const shim = path.join(dir, 'npm.cmd');
  fs.writeFileSync(shim, '"%~dp0node_modules\\npm\\bin\\npm-cli.js"\r\n' + 'x'.repeat(70000) + '\r\n"%~dp0late\\node_modules\\npm\\package.json"\r\n');
  const r = await devenv.packageFromShim(shim, ['npm']);
  assert.deepEqual([r.name, r.version], ['npm', '11.0.0']);
  assert.ok(r.shimText.length <= 65536, `实际读取 ${r.shimText.length} 字节`);
});

test('devenv.findNpmDirs：有界深度、不下钻 junction、按真实路径去重', async () => {
  const root = path.join(FX_ROOT, 'walk');
  const store = path.join(root, 'store', 'npm-12', 'node_modules', 'npm');
  mkfile(path.join(store, 'package.json'), JSON.stringify({ name: 'npm', version: '12.0.2' }));
  const g = path.join(root, 'global');
  mkfile(path.join(g, 'v11', 'real', 'node_modules', 'npm', 'package.json'), JSON.stringify({ name: 'npm', version: '11.0.0' }));
  junction(store, path.join(g, 'v11', 'a', 'node_modules', 'npm'));
  junction(store, path.join(g, 'v11', 'b', 'node_modules', 'npm'));
  junction(g, path.join(g, 'v11', 'loop'));   // 指回根：若跟随链接就会无限递归
  mkfile(path.join(g, '1', '2', '3', '4', '5', '6', 'node_modules', 'npm', 'package.json'), JSON.stringify({ name: 'npm', version: '9.9.9' }));
  mkfile(path.join(g, 'v11', 'c', 'node_modules', 'npm', 'package.json'), JSON.stringify({ name: 'not-npm', version: '1.0.0' }));

  const w = await devenv.findNpmDirs(g, { maxDepth: 6 });
  assert.equal(w.stats.truncated, false);
  assert.ok(w.stats.reparseSkipped >= 1, 'loop junction 被跳过');
  assert.ok(!w.found.some(p => p.includes(`${path.sep}6${path.sep}`)), '超过深度不找');
  const copies = await devenv.collectNpmCopies(w.found);
  assert.deepEqual(copies.map(c => c.version).sort(), ['11.0.0', '12.0.2']);
  assert.ok(copies.find(c => c.version === '12.0.2').path.endsWith(path.join('a', 'node_modules', 'npm')), '同一 store 副本只记首个');

  const tight = await devenv.findNpmDirs(g, { maxDirs: 1 });
  assert.equal(tight.stats.truncated, true, '达到上限要如实标记未完成');

  const cancelled = await devenv.findNpmDirs(g, { aborted: () => true });
  assert.deepEqual([cancelled.stats.truncated, cancelled.stats.aborted, cancelled.found.length], [true, true, 0], '取消时标记未完成，不当成没有副本');
});

// ---------- devenv：打桩集成 ----------

test('devenv.run：打桩 runner 与夹具目录，WSL 只用 --list --verbose', async t => {
  const fx = path.join(FX_ROOT, 'env');
  const L = path.join(fx, 'Local');
  const R = path.join(fx, 'Roaming');
  const PF = path.join(fx, 'PF');
  const PD = path.join(fx, 'PD');
  const UP = path.join(fx, 'User');
  const nodeSys = mkfile(path.join(PF, 'nodejs', 'node.exe'));
  const npmCmd = mkfile(path.join(PF, 'nodejs', 'npm.cmd'), 'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"\r\nSET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"\r\nIF EXIST "%NPM_PREFIX_NPM_CLI_JS%" ( SET x=1 )\r\n');
  mkfile(path.join(PF, 'nodejs', 'node_modules', 'npm', 'package.json'), JSON.stringify({ name: 'npm', version: '11.19.0' }));
  const corepackCmd = mkfile(path.join(PF, 'nodejs', 'corepack.cmd'), '"%~dp0\\node_modules\\corepack\\dist\\corepack.js" %*');
  mkfile(path.join(PF, 'nodejs', 'node_modules', 'corepack', 'package.json'), JSON.stringify({ name: 'corepack', version: '0.35.0' }));
  const pnpmCmd = mkfile(path.join(L, 'pnpm', 'bin', 'pnpm.CMD'), '@"%~dp0\\..\\global\\v11\\9dc\\node_modules\\@pnpm\\exe\\pnpm.exe"   %*');
  mkfile(path.join(L, 'pnpm', 'global', 'v11', '9dc', 'node_modules', '@pnpm', 'exe', 'package.json'), JSON.stringify({ name: '@pnpm/exe', version: '11.2.2' }));
  const storeNpm = path.join(L, 'pnpm', 'store', 'links', 'npm', '12.0.2', 'node_modules', 'npm');
  mkfile(path.join(storeNpm, 'package.json'), JSON.stringify({ name: 'npm', version: '12.0.2' }));
  junction(storeNpm, path.join(L, 'pnpm', 'global', 'v11', '615c', 'node_modules', 'npm'));
  const nodePnpm = mkfile(path.join(L, 'pnpm', 'bin', 'node.EXE'));
  const nodeCodex = mkfile(path.join(L, 'OpenAI', 'Codex', 'bin', 'hash1', 'node.exe'));
  const git = mkfile(path.join(PF, 'Git', 'cmd', 'git.exe'));
  const py311 = mkfile(path.join(L, 'Programs', 'Python', 'Python311', 'python.exe'));
  const storePy = path.join(L, 'Microsoft', 'WindowsApps', 'python.exe');
  const uvExe = mkfile(path.join(UP, '.local', 'bin', 'uv.exe'));
  const cargoExe = mkfile(path.join(UP, '.cargo', 'bin', 'cargo.exe'));
  const cargoCacheExe = mkfile(path.join(UP, '.cargo', 'bin', 'cargo-cache.exe'));
  const winget = mkfile(path.join(L, 'Microsoft', 'WindowsApps', 'winget.exe'));
  const pyExe = mkfile(path.join(L, 'Programs', 'Python', 'Launcher', 'py.exe'));
  const wslExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe');

  const devRaw = {
    steps: ['path', 'commands', 'appx', 'lxss', 'docker', 'choco'].map(n => step(n)),
    commands: {
      git: [git], node: [nodeSys, nodePnpm], python: [py311, storePy], npm: [path.join(PF, 'nodejs', 'npm'), npmCmd],
      pnpm: [pnpmCmd], uv: [uvExe], corepack: [corepackCmd], winget: [winget], scoop: [], choco: [],
      wsl: [wslExe], docker: [], py: [pyExe],
      cargo: [cargoExe], 'cargo-cache': [cargoCacheExe],
    },
    appx: { appInstaller: '1.29.380.0', wsl: '2.7.13.0' },
    lxss: [{ name: 'Ubuntu', basePath: String.raw`\\?\C:\Users\u\wsl-distros\ubuntu`, version: 2 }],
    docker: { service: null, uninstall: [] },
    choco: { root: path.join(PD, 'chocolatey'), exe: path.join(PD, 'chocolatey', 'choco.exe'), exeExists: false, rootExists: false, version: null },
  };

  const envKeys = ['LOCALAPPDATA', 'APPDATA', 'ProgramFiles', 'ProgramData', 'USERPROFILE', 'PNPM_HOME', 'SCOOP', 'SCOOP_GLOBAL'];
  const savedEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  Object.assign(process.env, { LOCALAPPDATA: L, APPDATA: R, ProgramFiles: PF, ProgramData: PD, USERPROFILE: UP });
  for (const k of ['PNPM_HOME', 'SCOOP', 'SCOOP_GLOBAL']) delete process.env[k];

  const calls = [];
  const shimCalls = [];
  const orig = { pwshJson: U.pwshJson, run: U.run, runShim: U.runShim };
  U.pwshJson = async s => (/Get-Command/.test(s)
    ? { ok: true, data: devRaw, res: okRes, error: null }
    : { ok: false, data: null, res: { ...okRes, code: 1 }, error: 'unexpected script' });
  U.runShim = async (file, args) => { shimCalls.push([file, args]); return okRes; };
  U.run = async (file, args, opts) => {
    calls.push({ file, args, opts });
    const out = s => ({ ...okRes, stdout: s });
    const k = file.toLowerCase();
    if (k === git.toLowerCase()) return out('git version 2.55.0.windows.5\n');
    if (k === cargoExe.toLowerCase()) { assert.deepEqual(args, ['--version']); return out('cargo 1.90.0\n'); }
    if (k === cargoCacheExe.toLowerCase()) { assert.deepEqual(args, ['--version']); return out('cargo-cache 0.8.3\n'); }
    if (k === nodeSys.toLowerCase()) return out('v24.20.0\n');
    if (k === nodePnpm.toLowerCase()) return out('v22.23.0\n');
    if (k === nodeCodex.toLowerCase()) return out('v24.14.0\n');
    if (k === py311.toLowerCase()) return out('Python 3.11.9\r\n');
    if (k === uvExe.toLowerCase() && args[0] === '--version') return out('uv 0.11.19 (7b2cff1c3 2026-06-03)\n');
    if (k === uvExe.toLowerCase()) return out(`cpython-3.11.9-windows-x86_64-none     ${py311}\n`);
    if (k === winget.toLowerCase()) return out('v1.29.380\r\n');
    if (k === pyExe.toLowerCase()) return out(` -V:3.11 *        ${py311}\r\n`);
    if (k === wslExe.toLowerCase()) return out('  NAME      STATE           VERSION\r\n* Ubuntu    Stopped         2\r\n');
    return { ...okRes, code: 1, error: 'unexpected' };
  };
  t.after(() => {
    Object.assign(U, orig);
    for (const k of envKeys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  });

  const ctx = U.createContext({ config: {}, phase: 'devenv' });
  const data = await devenv.run(ctx);
  const tool = id => data.tools.find(x => x.id === id);

  assert.deepEqual(data.tools.map(x => x.id), ['git', 'go', 'cargo', 'cargo-cache', 'node', 'python', 'npm', 'pnpm', 'uv', 'corepack', 'winget', 'scoop', 'choco', 'wsl', 'docker']);
  assert.equal(tool('cargo').version, '1.90.0');
  assert.equal(tool('cargo-cache').version, '0.8.3');
  assert.equal(tool('git').version, '2.55.0.windows.5');
  assert.equal(tool('node').version, '24.20.0');
  assert.equal(tool('python').version, '3.11.9');
  assert.deepEqual([tool('npm').version, tool('npm').versionSource, tool('npm').path], ['11.19.0', 'package.json', npmCmd]);
  assert.equal(tool('npm').allPaths.length, 2);
  assert.equal(tool('pnpm').version, '11.2.2');
  assert.equal(tool('corepack').version, '0.35.0');
  assert.equal(tool('uv').version, '0.11.19');
  assert.deepEqual([tool('winget').version, tool('winget').versionSource], ['1.29.380.0', 'appx']);
  assert.equal(tool('scoop').found, false);
  assert.equal(tool('choco').found, false);
  assert.deepEqual([tool('wsl').found, tool('wsl').version, tool('wsl').exitCode], [true, '2.7.13.0', 0]);
  assert.deepEqual(data.wsl, { installed: true, distrosUnconfirmed: false, distros: [{ name: 'Ubuntu', state: 'Stopped', version: 2, isDefault: true, basePath: String.raw`C:\Users\u\wsl-distros\ubuntu` }] });
  assert.equal(data.docker.found, false);
  assert.ok(data.docker.checked.includes(path.join(PF, 'Docker')));
  assert.deepEqual(data.npmCopies.map(c => c.version), ['11.19.0', '12.0.2']);
  assert.deepEqual(data.nodeRuntimes.map(n => [n.version, n.source]), [['24.20.0', 'system'], ['22.23.0', 'pnpm'], ['24.14.0', 'codex']]);
  assert.deepEqual(data.pythons.map(p => [p.version, p.source]), [['3.11.9', 'py-launcher'], [null, 'path']]);
  assert.ok(ctx.limits.some(l => l.includes('未检查 WSL 内部')));
  assert.deepEqual(ctx.errors, []);
  assert.equal((await devenv.toolTrust(pyExe)).ok, true, '已知安装基内的 .exe 可执行');
  const outsideExe = mkfile(path.join(fx, 'outside', 'tool.exe'));
  assert.equal((await devenv.toolTrust(outsideExe)).ok, false, '任意 PATH 目录的 exe 不执行');
  const script = mkfile(path.join(PF, 'nodejs', 'tool.cmd'));
  assert.equal((await devenv.toolTrust(script)).ok, false, '脚本入口不执行');

  // 安全断言：wsl.exe 只以 --list --verbose 调用，并设置 WSL_UTF8；Store 占位 python 不执行；.cmd 包装器不执行
  const wslCalls = calls.filter(c => /wsl\.exe$/i.test(c.file));
  assert.equal(wslCalls.length, 1);
  assert.deepEqual(wslCalls[0].args, ['--list', '--verbose']);
  assert.equal(wslCalls[0].opts.env.WSL_UTF8, '1');
  assert.ok(!calls.some(c => c.file.toLowerCase() === storePy.toLowerCase()));
  assert.ok(!calls.some(c => /pip/i.test(c.args.join(' '))));
  assert.deepEqual(shimCalls, []);
  assert.ok(calls.every(c => !('NODE_OPTIONS' in c.opts.env)));
});

test('启动项参数落盘前脱敏常见凭据形态', () => {
  const H = require('../src/collectors/_sys-helpers');
  const cases = [
    ['tool.exe --api-key sk-abcdef1234567890 --verbose', /--api-key \*\*\* --verbose/],
    ['sync.exe --token=abc123def456', /--token=\*\*\*/],
    ['app.exe /password "p a s s"', /\/password \*\*\*/],
    ['curl -H "Authorization: Bearer abcdefgh12345678"', /Bearer \*\*\*/],
    ['git.exe clone https://user:pw12345@example.com/r.git', /:\/\/\*\*\*@example\.com/],
    ['open https://x.example/?a=1&token=zzzz9999', /token=\*\*\*/],
    ['run ghp_ABCDEFGHIJKLMNOP1234', /run \*\*\*/],
  ];
  for (const [input, re] of cases) {
    const out = H.redactSecrets(input);
    assert.match(out, re, `${input} -> ${out}`);
  }
  const benign = String.raw`wscript.exe //B "E:\cc\x\run.vbs"`;
  assert.strictEqual(H.redactSecrets(benign), benign, '普通路径与参数不应被改写');
});
