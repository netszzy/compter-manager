'use strict';
// 硬件健康采集器（2.0）：纯函数解析 + 打桩 pwsh 的 run()，以及分析层的发现与报告小节。全部用夹具，不访问真实硬件。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const U = require('../src/util');
const health = require('../src/collectors/health');
const A = require('../src/analysis');
const R = require('../src/report');

const RAW = () => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'health.raw.json'), 'utf8'));
const sample = () => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'scan.sample.json'), 'utf8'));
const config = U.loadConfig();
const okRes = { code: 0, stdout: '', stderr: '', error: null, timedOut: false, truncated: false, ms: 5 };

test('health.buildHealthData 与 applyReliability：普通健康数据先独立生成，可靠性数组后合并', () => {
  const { data, problems, relFailed } = health.buildHealthData(RAW());
  assert.deepEqual(problems, []);
  assert.equal(data.isAdmin, true);
  assert.equal(data.disks.length, 6);
  const wd4 = data.disks.find(d => d.number === 2);
  assert.deepEqual(wd4.letters, ['E:', 'F:']);
  assert.ok(data.disks.every(d => d.reliability === null && d.reliabilityError === null));
  assert.deepEqual(relFailed, [], '未跑可靠性脚本时不能先记成失败');
  const applied = health.applyReliability(data.disks, RAW().reliability);
  const wd4WithRel = applied.disks.find(d => d.number === 2);
  assert.equal(wd4WithRel.reliability.powerOnHours, 24301);
  assert.equal(wd4WithRel.reliability.loadUnloadCycles, 40112);
  assert.equal(applied.disks.find(d => d.number === 3).reliability.powerOnHours, 37338);
  const st = applied.disks.find(d => d.number === 4);
  assert.equal(st.reliability, null, 'ST2000DX002 字段全空：记为读不到而不是 0');
  assert.match(st.reliabilityError, /字段全部为空/);
  assert.deepEqual(applied.relFailed, [4]);
  assert.equal(data.events.errors, 0);
  assert.equal(data.events.warnings, 3);
  assert.deepEqual(data.events.groups[0], { provider: 'disk', id: 153, level: 'warning', count: 3, last: '2026-10-14T02:11:09.000Z' });
  assert.deepEqual(data.gpus, [{ name: 'NVIDIA GeForce RTX 4070', driver: '581.42', temperatureC: 46, utilizationPct: 7, memoryUsedMiB: 1830, memoryTotalMiB: 12282, powerW: 23.15, fanPct: 30 }]);
});

test('health.buildHealthData：物理盘容量缺失时记未知，不折成 0', () => {
  const raw = RAW();
  raw.physical[0] = { ...raw.physical[0], size: null };
  const d = health.buildHealthData(raw).data.disks.find(x => x.deviceId === raw.physical[0].deviceId);
  assert.equal(d.sizeBytes, null);
});

test('health.buildHealthData：没有 diskNumbers 时不把 DeviceId 猜成盘号，也不分派盘符', () => {
  const raw = RAW();
  raw.physical = raw.physical.map(({ diskNumbers, ...rest }) => rest);
  const { data } = health.buildHealthData(raw);
  assert.equal(data.disks.length, 6);
  for (const d of data.disks) {
    assert.equal(d.number, null, `盘号必须未知：${d.deviceId}`);
    assert.deepEqual(d.letters, [], '未配对盘号时不得安上盘符');
  }
});

test('health.parseGpuCsv：[N/A]、[Not Supported] 记 null，列数不足的行跳过', () => {
  const g = health.parseGpuCsv(['NVIDIA GeForce RTX 4070, 581.42, 46, [N/A], 1830, 12282, [Not Supported], N/A', 'garbage', '']);
  assert.equal(g.length, 1);
  assert.equal(g[0].utilizationPct, null);
  assert.equal(g[0].powerW, null);
  assert.equal(g[0].fanPct, null);
});

test('health.buildBattery：容量健康、功率流向、充电/充满判定与哨兵未知', () => {
  const b = health.buildBattery({
    present: true, count: 1, name: 'Test Battery', status: 2, percent: 100, estimatedRunTime: 71582788,
    designCapacity: 60000, fullChargeCapacity: 50000, cycleCount: 320, voltage: 12000,
    powerOnline: true, charging: false, chargeRate: 0, dischargeRate: 0,
  });
  assert.equal(b.present, true);
  assert.equal(b.statusLabel, '接交流电');
  assert.equal(b.capacityHealthPct, 83);
  assert.equal(b.healthPct, 83);
  assert.equal(b.powerFlow, 'idle');
  assert.equal(b.activelyCharging, false);
  assert.equal(b.charged, true);
  assert.equal(b.estimatedRunTimeSec, null, '71582788 是未知哨兵');
  assert.equal(health.buildBattery({ present: true, status: 1, percent: 50, estimatedRunTime: 120 }).estimatedRunTimeSec, 7200,
    'Win32_Battery.EstimatedRunTime 的单位是分钟，字段是秒');
  assert.equal(b.powerWatts, null, '0 mW 不当作有功率读数');
  assert.equal(b.cycleCount, 320);

  const dis = health.buildBattery({ present: true, status: 1, percent: 55, powerOnline: false, charging: false, dischargeRate: 18000 });
  assert.equal(dis.powerFlow, 'discharging');
  assert.equal(dis.powerWatts, 18);
  assert.equal(dis.charged, false);

  const unknown = health.buildBattery({ present: true, status: 1, percent: 55, powerOnline: false, charging: false, dischargeRate: 4294967295 });
  assert.equal(unknown.powerFlow, 'unknown', 'UInt32 最大值是哨兵，不是 4294967 W');
  assert.equal(unknown.powerWatts, null);

  assert.equal(health.buildBattery({ present: false }).present, false);
  assert.equal(health.buildBattery({ present: null, error: 'WMI 失败' }).present, null);
  assert.equal(health.buildBattery(null), null, '旧巡检没有该字段时保持 null，不伪装成未检测到电池');

  const withBat = RAW();
  withBat.battery = { present: true, status: 2, percent: 100, designCapacity: 60000, fullChargeCapacity: 48000, cycleCount: 900 };
  const { data, problems } = health.buildHealthData(withBat);
  assert.equal(data.battery.present, true);
  assert.equal(data.battery.capacityHealthPct, 80);
  assert.deepEqual(problems, []);
  const noBat = RAW();
  noBat.battery = { present: false };
  assert.equal(health.buildHealthData(noBat).data.battery.present, false);
  const badBat = RAW();
  badBat.battery = { present: null, error: 'WMI 失败' };
  const bad = health.buildHealthData(badBat);
  assert.equal(bad.data.battery.present, null);
  assert.equal(bad.problems.length, 1);
  assert.equal(bad.problems[0].step, 'battery');
});

test('health.run：非管理员不自动调用可靠性脚本；确认短语提示一次性只读 UAC；没有 GPU 只跳过', async t => {
  const raw = RAW();
  raw.isAdmin = false;
  delete raw.reliability;
  raw.gpu = { tool: null, lines: [], code: null };
  const orig = U.pwshJson, origRun = U.run;
  let script = null;
  U.pwshJson = async s => { script = s; return { ok: true, data: raw, res: okRes, error: null }; };
  U.run = async () => { throw new Error('must not run reliability without explicit confirmation'); };
  t.after(() => { U.pwshJson = orig; U.run = origRun; });
  const ctx = U.createContext({ config: {}, phase: 'health' });
  const data = await health.run(ctx);
  assert.doesNotMatch(script, /Get-StorageReliabilityCounter/);
  assert.match(script, /Get-WinEvent/);
  assert.equal(data.isAdmin, false);
  assert.ok(data.disks.every(d => d.reliability === null));
  assert.ok(ctx.limits.some(l => /不是管理员/.test(l) && /--elevated-reliability --confirm 采集磁盘可靠性计数/.test(l)), ctx.limits.join('\n'));
  assert.ok(ctx.limits.some(l => /nvidia-smi/.test(l)));
  assert.deepEqual(data.gpus, []);
  assert.deepEqual(ctx.errors, [], '读不到计数与没有 GPU 都不是采集错误');
});

test('health.run：管理员进程内路径用 -File/-OutFile + U.run，不再经 pwshJson 解析可靠性 stdout', async t => {
  const raw = RAW();
  raw.isAdmin = true;
  delete raw.reliability;
  const original = { pwshJson: U.pwshJson, run: U.run, readJson: U.readJson };
  let args = null;
  U.pwshJson = async () => ({ ok: true, data: raw, res: okRes, error: null });
  U.run = async (exe, argv) => { args = { exe, argv }; return { ...okRes, code: 0 }; };
  U.readJson = async file => file.includes('health-rel-') ? RAW().reliability : await original.readJson(file);
  t.after(() => { U.pwshJson = original.pwshJson; U.run = original.run; U.readJson = original.readJson; });
  const data = await health.run(U.createContext({ config: {}, phase: 'health', scanId: '20261018-123456' }));
  assert.equal(data.isAdmin, true);
  assert.equal(data.elevatedReliability, null);
  assert.equal(data.disks.find(d => d.number === 2).reliability.powerOnHours, 24301);
  assert.ok(args.argv.includes('-File') && args.argv.includes('-OutFile'));
  assert.equal(args.exe, U.PWSH);
  assert.equal(args.argv.includes('-EncodedCommand'), false);
});

test('health.run：非管理员显式 UAC 成功沿用文件数组，身份仍记为非管理员', async t => {
  const raw = RAW();
  raw.isAdmin = false;
  delete raw.reliability;
  const elevated = require('../src/elevated');
  const original = { pwshJson: U.pwshJson, runElevated: elevated.runElevated, readJson: U.readJson };
  U.pwshJson = async () => ({ ok: true, data: raw, res: okRes, error: null });
  elevated.runElevated = async () => ({ ok: true, code: 0, res: okRes, ms: 5 });
  U.readJson = async file => file.includes('health-rel-') ? RAW().reliability : await original.readJson(file);
  t.after(() => { U.pwshJson = original.pwshJson; elevated.runElevated = original.runElevated; U.readJson = original.readJson; });
  const data = await health.run(U.createContext({ config: {}, phase: 'health', scanId: '20261018-123457', elevatedReliability: true }));
  assert.equal(data.isAdmin, false);
  assert.equal(data.elevatedReliability.attempted, true);
  assert.equal(data.elevatedReliability.ok, true);
  assert.equal(data.elevatedReliability.error, null);
  assert.equal(data.disks.find(d => d.number === 3).reliability.powerOnHours, 37338);
});

test('health.run：UAC 取消留下 null 计数与 attempted=false 成功标记，不合并旧结果', async t => {
  const raw = RAW();
  raw.isAdmin = false;
  delete raw.reliability;
  const elevated = require('../src/elevated');
  const old = { pwshJson: U.pwshJson, runElevated: elevated.runElevated, readJson: U.readJson };
  U.pwshJson = async () => ({ ok: true, data: raw, res: okRes, error: null });
  elevated.runElevated = async () => ({ ok: false, cancelled: true, error: 'cancelled', code: 1223, res: { code: 1223 }, ms: 2 });
  U.readJson = async () => { throw new Error('must not read counts after cancelled elevation'); };
  t.after(() => { U.pwshJson = old.pwshJson; elevated.runElevated = old.runElevated; U.readJson = old.readJson; });
  const ctx = U.createContext({ config: {}, phase: 'health', scanId: '20261018-123458', elevatedReliability: true });
  const data = await health.run(ctx);
  assert.equal(data.isAdmin, false);
  assert.equal(data.elevatedReliability.attempted, true);
  assert.equal(data.elevatedReliability.ok, false);
  assert.equal(data.elevatedReliability.error, 'cancelled');
  assert.ok(data.disks.every(d => d.reliability === null));
  assert.ok(ctx.limits.some(l => /提权可靠性计数采集已取消/.test(l)));
});

test('health.readReliabilityFile 只走 -File/-OutFile，并校验 JSON 数组', async t => {
  const original = { run: U.run, readJson: U.readJson };
  let argv;
  U.run = async (exe, args) => { assert.equal(exe, U.PWSH); argv = args; return { ...okRes, code: 0 }; };
  U.readJson = async () => [{ deviceId: '0', ok: true }];
  t.after(() => { U.run = original.run; U.readJson = original.readJson; });
  const result = await health.readReliabilityFile(path.join(__dirname, '..', 'src', 'collectors', 'reliability.ps1'), path.join(U.DIRS.tmp, 'health-rel-test.json'));
  assert.equal(result.ok, true);
  assert.ok(argv.includes('-File') && argv.includes('-OutFile'));
  assert.equal(argv.includes('-EncodedCommand'), false);
});

test('health.run：事件步骤失败记 error + limit，events 为 null；pwsh 整体失败返回 null', async t => {
  const raw = RAW();
  raw.steps = raw.steps.map(s => (s.name === 'events' ? { ...s, ok: false, error: 'The RPC server is unavailable' } : s));
  delete raw.events;
  const orig = U.pwshJson;
  U.pwshJson = async () => ({ ok: true, data: raw, res: okRes, error: null });
  t.after(() => { U.pwshJson = orig; });
  const ctx = U.createContext({ config: {}, phase: 'health' });
  const data = await health.run(ctx);
  assert.equal(data.events, null);
  assert.deepEqual(ctx.errors.map(e => e.step), ['events']);
  assert.ok(ctx.limits.some(l => /System 日志查询失败/.test(l)));

  U.pwshJson = async () => ({ ok: false, data: null, res: { ...okRes, code: 1 }, error: 'boom' });
  const ctx2 = U.createContext({ config: {}, phase: 'health' });
  assert.equal(await health.run(ctx2), null);
  assert.equal(ctx2.errors.length, 1);
  assert.ok(ctx2.limits[0].includes('不代表硬件没有问题'));
});

test('安全：硬件健康脚本只读，不用 powershell.exe', () => {
  const s = health.PS_HEALTH;
  assert.ok(!/powershell\.exe/i.test(s));
  assert.ok(!/\b(Set-|Remove-|Stop-|Start-Process|New-Item|Register-|Unregister-|Disable-|Enable-|Clear-|Reset-|Repair-|Optimize-|Initialize-|Format-Volume)/.test(s), '只读脚本');
  assert.match(s, /--query-gpu=/);
});

test('分析：老机械盘通电时间高 → 中风险提示备份；有错误 → 高风险；读不到计数 → 提示用管理员', () => {
  const a = A.analyze(sample(), config);
  const old = a.findings.find(f => f.id === 'disk-old-hdd-3');
  assert.equal(old.severity, 'medium');
  assert.match(old.title, /37,338 小时/);
  assert.match(old.title, /备份/);
  assert.deepEqual(old.paths, ['D:\\', 'K:\\']);
  assert.ok(!a.findings.some(f => f.id === 'disk-old-hdd-0'), 'SSD 不按机械盘通电时间提示');

  // 真机上 WD20EARX 的 MediaType 报 Unspecified（采集层记 null）：按型号前缀仍判为机械盘；型号判断不了的不当机械盘
  const m = sample();
  const wd = m.sections.health.data.disks.find(d => d.number === 3);
  wd.mediaType = null;
  const ssd = m.sections.health.data.disks.find(d => d.number === 0);
  ssd.mediaType = null;
  ssd.reliability = { ...ssd.reliability, powerOnHours: 99999 };
  const am = A.analyze(m, config);
  assert.equal(am.findings.find(f => f.id === 'disk-old-hdd-3').severity, 'medium');
  assert.ok(!am.findings.some(f => f.id === 'disk-old-hdd-0'), `${ssd.model} 不是机械盘型号`);

  const s = sample();
  const h = s.sections.health.data;
  h.events.errors = 5;
  h.events.groups.unshift({ provider: 'Ntfs', id: 55, level: 'error', count: 5, last: '2026-10-15T01:00:00.000Z' });
  h.disks[3].reliability.readErrorsUncorrected = 2;
  h.disks[1].healthStatus = 'Warning';
  h.isAdmin = false;
  const b = A.analyze(s, config);
  assert.equal(b.findings.find(f => f.id === 'disk-event-errors').severity, 'high');
  assert.match(b.findings.find(f => f.id === 'disk-event-errors').detail, /Ntfs 55×5/);
  assert.equal(b.findings.find(f => f.id === 'disk-unhealthy-3').severity, 'high');
  assert.match(b.findings.find(f => f.id === 'disk-unhealthy-3').title, /2 次不可纠正读写错误/);
  assert.equal(b.findings.find(f => f.id === 'disk-unhealthy-1').severity, 'high');
  assert.ok(!b.findings.some(f => f.id === 'disk-event-warnings'), '有错误时不再单列警告');
  assert.match(b.findings.find(f => f.id === 'disk-reliability-unknown').detail, /管理员.*scan --phases health/);
  assert.match(b.findings.find(f => f.id === 'disk-reliability-unknown').detail, /不需要管理员/);
  assert.ok(b.counts.findingsHigh >= a.counts.findingsHigh + 3);
});

test('读不到可靠性计数时，Healthy 不写成健康未知；没有健康状态时标题不提 Healthy', () => {
  const s = sample();
  s.sections.health.data.isAdmin = false;
  for (const d of s.sections.health.data.disks) {
    d.reliability = null;
    d.healthStatus = 'Healthy';
  }
  const f = A.analyze(s, config).findings.find(x => x.id === 'disk-reliability-unknown');
  assert.match(f.title, /健康状态为 Healthy/);
  assert.match(f.detail, /不需要管理员/);
  assert.match(f.detail, /scan --phases health/);

  const t = sample();
  t.sections.health.data.isAdmin = false;
  for (const d of t.sections.health.data.disks) {
    d.reliability = null;
    d.healthStatus = null;
  }
  const g = A.analyze(t, config).findings.find(x => x.id === 'disk-reliability-unknown');
  assert.doesNotMatch(g.title, /Healthy/);
  assert.match(g.title, /读不到温度/);
  assert.match(g.detail, /不需要管理员/);
});

test('报告：第二节末尾有硬件健康小节，读不到的盘写「读不到」，不改变九节结构', () => {
  const md = R.renderMarkdown(sample(), config);
  const i = md.indexOf('### 4. 硬件健康');
  assert.ok(i > md.indexOf('## 二、') && i < md.indexOf('## 三、'));
  const part = md.slice(i, md.indexOf('## 三、'));
  assert.match(part, /WD40EZRZ.*24,301/);
  assert.match(part, /ST2000DX002.*读不到/);
  assert.match(part, /RTX 4070/);
  assert.match(part, /警告 3 条/);
  const s = sample();
  delete s.sections.health;
  const md2 = R.renderMarkdown(s, config);
  assert.match(md2, /### 4\. 硬件健康\n\n本次未采集/);
});
