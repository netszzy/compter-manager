'use strict';
// 巡检编号：用 mkdir 原子预留目录，跨进程同秒也不会拿到同一个编号。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, '.tmp', `runs-id-${process.pid}-${Date.now()}`);
process.env.CM_DATA_DIR = DATA;
fs.mkdirSync(DATA, { recursive: true });

const U = require('../src/util');
const runs = require('../src/runs');

test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));

test('同一秒并发申请：每个调用拿到不同编号，并各自预留目录', async () => {
  const t = new Date();
  const ids = await Promise.all([runs.allocateScanId(t), runs.allocateScanId(t), runs.allocateScanId(t)]);
  assert.equal(new Set(ids).size, 3, ids.join(','));
  for (const id of ids) assert.ok(fs.existsSync(path.join(U.DIRS.runs, id)), `应预留目录 ${id}`);
});

test('已有目录（另一个进程刚占了这一秒）会被跳过', async () => {
  const t = new Date('2030-01-01T00:00:00Z');
  const taken = U.stamp(t);
  fs.mkdirSync(path.join(U.DIRS.runs, taken), { recursive: true });
  const id = await runs.allocateScanId(t);
  assert.notEqual(id, taken);
  assert.ok(id > taken, `${id} 应晚于 ${taken}`);
});

test('不落盘的巡检只借号，不预留空目录', async () => {
  const t = new Date('2030-02-01T00:00:00Z');
  const id = await runs.allocateScanId(t, { reserve: false });
  assert.equal(fs.existsSync(path.join(U.DIRS.runs, id)), false);
});
