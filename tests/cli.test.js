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
