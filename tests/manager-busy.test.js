'use strict';
// 包管理器忙碌探针：命令行读不到的候选进程不能被当成"空闲"。
const test = require('node:test');
const assert = require('node:assert/strict');
const U = require('../src/util');
const { psFill } = require('../src/core/ps');
const { BUSY_RULES, managerBusy } = require('../src/probes/managers');

const stub = `
function Get-CimInstance {
  param($ClassName, $Property, $ErrorAction)
  @(ConvertFrom-Json $env:CM_TEST_PROCS)
}
`;

async function runScript(kind, procs) {
  const script = stub + psFill('manager-busy', { RULE: BUSY_RULES[kind].rule, CANDIDATE: BUSY_RULES[kind].candidates });
  const r = await U.pwshJson(script, {
    timeoutMs: 30000,
    env: { ...process.env, CM_SELF_PID: '1', CM_TEST_PROCS: JSON.stringify(procs) },
  });
  assert.equal(r.ok, true, r.error);
  const asArr = v => (Array.isArray(v) ? v : (v && typeof v === 'object' ? [v] : []));
  return { procs: asArr(r.data.procs), unknown: asArr(r.data.unknown) };
}

test('候选进程命令行读不到时报告 unknown，而不是空命中', async () => {
  const r = await runScript('npm', [{ ProcessId: 100, Name: 'node.exe', CommandLine: null }]);
  assert.deepEqual(r.procs, []);
  assert.equal(r.unknown.length, 1);
  assert.equal(r.unknown[0].pid, 100);
  assert.equal(r.unknown[0].name, 'node.exe');
  for (const p of [...r.procs, ...r.unknown]) assert.deepEqual(Object.keys(p).sort(), ['name', 'pid']);
});

test('命令行可读时按原规则命中；与包管理器无关的进程不受影响', async () => {
  const hit = await runScript('npm', [{ ProcessId: 101, Name: 'node.exe', CommandLine: 'node C:\\npm\\node_modules\\npm\\bin\\npm-cli.js install' }]);
  assert.equal(hit.procs.length, 1);
  assert.equal(hit.unknown.length, 0);
  const other = await runScript('npm', [{ ProcessId: 102, Name: 'notepad.exe', CommandLine: null }]);
  assert.deepEqual(other.procs, []);
  assert.deepEqual(other.unknown, []);
});

test('pip 的候选解释器按 unknown 处理；msiexec 读不到命令行时仍按占用（规则本身失败关闭）', async () => {
  const pip = await runScript('pip', [{ ProcessId: 103, Name: 'python3.exe', CommandLine: '' }]);
  assert.equal(pip.unknown.length, 1);
  assert.deepEqual(pip.procs, []);
  const msi = await runScript('msiexec', [{ ProcessId: 104, Name: 'msiexec.exe', CommandLine: null }]);
  assert.equal(msi.procs.length, 1, '无法排除安装器在跑时必须按占用处理');
  assert.deepEqual(msi.unknown, []);
});

test('managerBusy：有命中为 true；只有 unknown 时为 null（调用方按无法确认阻断）', async () => {
  const one = await managerBusy('npm', { pwshJson: async () => ({ ok: true, data: { procs: { pid: 7, name: 'node.exe' }, unknown: [] }, error: null }) });
  assert.equal(one.busy, true, 'ConvertTo-Json 的单元素对象也要收');
  assert.deepEqual(one.pids, [7]);
  const unknown = await managerBusy('npm', { pwshJson: async () => ({ ok: true, data: { procs: [], unknown: [{ pid: 8, name: 'node.exe' }] }, error: null }) });
  assert.equal(unknown.busy, null);
  assert.match(unknown.error, /命令行无法读取/);
  const idle = await managerBusy('npm', { pwshJson: async () => ({ ok: true, data: { procs: [], unknown: [] }, error: null }) });
  assert.equal(idle.busy, false);
});
