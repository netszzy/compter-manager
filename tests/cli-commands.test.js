'use strict';
// CLI 命令模块的入口契约：(cmd, arg) 签名、summary 不把命令名当巡检 ID、do 不执行用户没看过的计划。
const test = require('node:test');
const assert = require('node:assert/strict');

test('summary：CLI 传入 (cmd, id) 时按 ID 取巡检，不把命令名当巡检 ID', async () => {
  const scanner = require('../src/scan');
  const orig = { latest: scanner.latestScan, load: scanner.loadScan };
  const fake = { id: '20260101-000000', analysis: { headline: 'h', counts: {}, conclusions: [], findings: [], suggestions: [], coverage: {} } };
  scanner.latestScan = async () => fake;
  scanner.loadScan = async id => (id === fake.id ? fake : null);
  const writes = [];
  const origWrite = process.stdout.write;
  process.stdout.write = chunk => { writes.push(String(chunk)); return true; };
  try {
    const C = require('../src/commands/summary');
    await C.run('summary', undefined);   // 无 ID：取最新
    await C.run('summary', fake.id);     // 带 ID：按 ID 取
  } finally {
    process.stdout.write = origWrite;
    scanner.latestScan = orig.latest;
    scanner.loadScan = orig.load;
  }
  assert.equal(writes.length, 2);
  assert.deepEqual(writes.map(w => JSON.parse(w).id), [fake.id, fake.id]);
});

test('do：不带 --plan 只展示计划并给出下一步；带 --plan 才执行已展示的计划', async () => {
  const actions = require('../src/actions');
  const orig = { create: actions.createPlan, exec: actions.executePlan };
  const calls = [];
  const plan = {
    planId: '0123456789abcdef', actionId: 'cache.npm-clean', params: {}, summary: 's', blocked: false,
    confirmPhrase: '清理 npm 缓存', requiresConfirm: true, expiresAt: '2026-01-01T00:00:00.000Z',
    targets: [], commands: [], keep: [], impact: [], backup: '', rollback: '', prechecks: [], explanation: [],
  };
  actions.createPlan = async (id, params) => ({ ...plan, actionId: id, params });
  actions.executePlan = async (planId, phrase) => {
    calls.push(['exec', planId, phrase]);
    return { id: 'ffffffffffffffff', status: 'succeeded', summary: 'ok', verify: null, undo: null };
  };
  const exits = [];
  const stderr = [];
  const origExit = process.exit;
  const origErr = process.stderr.write;
  const origOut = process.stdout.write;
  const origArgv = process.argv;
  process.exit = code => { exits.push(code); throw new Error(`EXIT:${code}`); };
  process.stderr.write = chunk => { stderr.push(String(chunk)); return true; };
  process.stdout.write = () => true;
  const C = require('../src/commands/actions');
  try {
    process.argv = ['node', 'src/cli.js', 'do', 'cache.npm-clean', '--params', '{}', '--confirm', '清理 npm 缓存'];
    await assert.rejects(C.run('do', 'cache.npm-clean'), /EXIT:2/);
    assert.equal(calls.length, 0, '用户还没看到计划，不能执行');
    assert.ok(stderr.join('').includes('do --plan 0123456789abcdef'), '必须给出执行已展示计划的命令');

    process.argv = ['node', 'src/cli.js', 'do', '--plan', '0123456789abcdef', '--confirm', '清理 npm 缓存'];
    await assert.rejects(C.run('do', undefined), /EXIT:0/);
    assert.deepEqual(calls, [['exec', '0123456789abcdef', '清理 npm 缓存']]);

    process.argv = ['node', 'src/cli.js', 'do', '--plan', 'not-a-plan-id'];
    await assert.rejects(C.run('do', undefined), e => e.code === 'BAD_PARAMS');
  } finally {
    process.exit = origExit;
    process.stderr.write = origErr;
    process.stdout.write = origOut;
    process.argv = origArgv;
    actions.createPlan = orig.create;
    actions.executePlan = orig.exec;
  }
});

test('parseExpect：--expect-b64 接受含单引号的路径，并保留绑定用的 planFingerprint', () => {
  const S = require('../src/commands/_shared');
  const list = [{ actionId: 'build.quarantine', params: { path: "E:\it's a dir", scanId: 'x' }, planFingerprint: 'f'.repeat(64) }];
  const b64 = Buffer.from(JSON.stringify(list), 'utf8').toString('base64');
  const argv = process.argv;
  process.argv = ['node', 'cli.js', 'fix', '--expect-b64', b64];
  try {
    assert.deepEqual(S.parseExpect(false), list);
  } finally { process.argv = argv; }
});
