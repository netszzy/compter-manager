'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'src', 'cli.js');
function run(args) { return spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 10000 }); }

test('CLI 在执行前拦截缺失的可靠性确认短语、缺少 health 阶段和互斥的空间模式', () => {
  const noPhrase = run(['scan', '--phases', 'health', '--elevated-reliability']);
  assert.equal(noPhrase.status, 2);
  assert.match(noPhrase.stderr, /必须与 --confirm/);
  const noHealth = run(['scan', '--phases', 'system', '--elevated-reliability', '--confirm', '采集磁盘可靠性计数']);
  assert.equal(noHealth.status, 2);
  assert.match(noHealth.stderr, /包含 health/);
  const conflict = run(['scan', '--full', '--incremental']);
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /不能同时指定/);
});

test('CLI 对用户可改的错误只打一行原因，不吐堆栈', () => {
  const missingScan = run(['report', '19990101-000000']);
  assert.equal(missingScan.status, 1);
  assert.match(missingScan.stderr, /^错误：找不到巡检 19990101-000000\n$/);
  assert.doesNotMatch(missingScan.stderr, /\n\s+at /);

  const noArg = run(['plan']);
  assert.equal(noArg.status, 1);
  assert.match(noArg.stderr, /^错误：用法：/);
  assert.doesNotMatch(noArg.stderr, /\n\s+at /);

  const missingExec = run(['rollback', 'deadbeefdeadbeef', '--confirm', '回滚 deadbe']);
  assert.equal(missingExec.status, 1);
  assert.match(missingExec.stderr, /^错误：找不到执行记录\n$/);
  assert.doesNotMatch(missingExec.stderr, /\n\s+at /);
});

test('CLI 参数缺值或取值非法时在开跑前报错', () => {
  for (const args of [['trend', '--limit', 'abc'], ['trend', '--limit', '0'], ['trend', '--limit'], ['trend', '--limit', '-1']]) {
    const r = run(args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /--limit 必须是正整数/);
  }
  for (const args of [['scan', '--phases'], ['scan', '--phases', ','], ['scan', '--phases', '--full']]) {
    const r = run(args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /--phases /);
  }
  const noTrigger = run(['scan', '--trigger']);
  assert.equal(noTrigger.status, 2);
  assert.match(noTrigger.stderr, /--trigger 需要值/);
  const noLevel = run(['fix', '--level']);
  assert.equal(noLevel.status, 2);
  assert.match(noLevel.stderr, /--level 需要值/);
});
