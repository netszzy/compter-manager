'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const DATA = path.join(path.resolve(__dirname, '..'), '.tmp', `baseline-${process.pid}-${Date.now()}`);
fs.mkdirSync(DATA, { recursive: true });
process.env.CM_DATA_DIR = DATA;

const U = require('../src/util');
const baseline = require('../src/baselineStore');
const runs = require('../src/runs');

const ids = ['20261019-000001', '20261019-000002', '20261019-000003'];
for (const id of ids) {
  const dir = path.join(U.DIRS.runs, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ id }), 'utf8');
  fs.writeFileSync(path.join(dir, 'scan.json'), JSON.stringify({ schema: 2, id }), 'utf8');
}

test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));

test('基线设置/读取/清除；不存在的编号被拒', async () => {
  assert.equal(await baseline.load(), null);
  await assert.rejects(() => baseline.set('bad'), e => e.code === 'BAD_BASELINE');
  const b = await baseline.set(ids[0], { label: '正常状态', note: '测试' });
  assert.equal(b.scanId, ids[0]);
  assert.equal((await baseline.load()).label, '正常状态');
  await baseline.clear();
  assert.equal(await baseline.load(), null);
});

test('轮换不会删除基线巡检，即使它是最旧的一条', async () => {
  await baseline.set(ids[0]);
  const held = await runs.referencedRunIds({ read: async () => [] });
  assert.ok(held.has(ids[0]), '基线必须进入保留集合');
  const out = await runs.pruneRuns(1);
  assert.ok(out.held >= 1, '应至少保留一条被引用的巡检');
  assert.ok(fs.existsSync(path.join(U.DIRS.runs, ids[0])), '基线巡检仍在');
  assert.ok(!fs.existsSync(path.join(U.DIRS.runs, ids[1])), '其他旧巡检按轮换删除');
  await baseline.clear();
});
