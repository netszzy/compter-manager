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

test('health.buildHealthData：盘符映射、可靠性计数、全空计数记为读不到、事件分组与 GPU', () => {
  const { data, problems, relFailed } = health.buildHealthData(RAW());
  assert.deepEqual(problems, []);
  assert.equal(data.isAdmin, true);
  assert.equal(data.disks.length, 6);
  const wd4 = data.disks.find(d => d.number === 2);
  assert.deepEqual(wd4.letters, ['E:', 'F:']);
  assert.equal(wd4.reliability.powerOnHours, 24301);
  assert.equal(wd4.reliability.loadUnloadCycles, 40112);
  assert.equal(data.disks.find(d => d.number === 3).reliability.powerOnHours, 37338);
  const st = data.disks.find(d => d.number === 4);
  assert.equal(st.reliability, null, 'ST2000DX002 字段全空：记为读不到而不是 0');
  assert.match(st.reliabilityError, /字段全部为空/);
  assert.deepEqual(relFailed, [4]);
  assert.equal(data.events.errors, 0);
  assert.equal(data.events.warnings, 3);
  assert.deepEqual(data.events.groups[0], { provider: 'disk', id: 153, level: 'warning', count: 3, last: '2026-10-14T02:11:09.000Z' });
  assert.deepEqual(data.gpus, [{ name: 'NVIDIA GeForce RTX 4070', driver: '581.42', temperatureC: 46, utilizationPct: 7, memoryUsedMiB: 1830, memoryTotalMiB: 12282, powerW: 23.15, fanPct: 30 }]);
});

test('health.parseGpuCsv：[N/A]、[Not Supported] 记 null，列数不足的行跳过', () => {
  const g = health.parseGpuCsv(['NVIDIA GeForce RTX 4070, 581.42, 46, [N/A], 1830, 12282, [Not Supported], N/A', 'garbage', '']);
  assert.equal(g.length, 1);
  assert.equal(g[0].utilizationPct, null);
  assert.equal(g[0].powerW, null);
  assert.equal(g[0].fanPct, null);
});

test('health.run：非管理员读不到可靠性计数时如实写 limits 并提示用管理员跑一次；没有 nvidia-smi 只跳过 GPU', async t => {
  const raw = RAW();
  raw.isAdmin = false;
  raw.reliability = raw.physical.map(d => ({ deviceId: d.deviceId, ok: false, error: 'Access denied' }));
  raw.gpu = { tool: null, lines: [], code: null };
  const orig = U.pwshJson;
  let script = null;
  U.pwshJson = async s => { script = s; return { ok: true, data: raw, res: okRes, error: null }; };
  t.after(() => { U.pwshJson = orig; });
  const ctx = U.createContext({ config: {}, phase: 'health' });
  const data = await health.run(ctx);
  assert.match(script, /Get-StorageReliabilityCounter/);
  assert.match(script, /Get-WinEvent/);
  assert.equal(data.isAdmin, false);
  assert.ok(data.disks.every(d => d.reliability === null && d.reliabilityError === 'Access denied'));
  assert.ok(ctx.limits.some(l => /不是管理员/.test(l) && /scan --phases health/.test(l)), ctx.limits.join('\n'));
  assert.ok(ctx.limits.some(l => /nvidia-smi/.test(l)));
  assert.deepEqual(data.gpus, []);
  assert.deepEqual(ctx.errors, [], '读不到计数与没有 GPU 都不是采集错误');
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
