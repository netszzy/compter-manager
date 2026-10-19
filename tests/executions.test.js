'use strict';
// 执行记录与巡检建议的对应关系：只匹配「本巡检之后成功执行且未回滚」的动作。
const test = require('node:test');
const assert = require('node:assert/strict');
const { executedSinceScan, actionKey, stableValue } = require('../web/shared/executions.js');

const SCAN = { id: '20261019-091841', finishedAt: '2026-10-19T01:18:41.000Z' };
const AFTER = '2026-10-19T01:18:50.000Z';
const BEFORE = '2026-10-19T01:18:40.000Z';
const rec = (id, actionId, params, extra = {}) => ({
  id, actionId, params, status: 'succeeded', finishedAt: AFTER, ...extra,
});

test('参数键稳定：对象键顺序不同仍对齐', () => {
  assert.deepEqual(stableValue({ b: 2, a: { d: 4, c: 3 } }), { a: { c: 3, d: 4 }, b: 2 });
  assert.equal(actionKey('x', { b: 2, a: 1 }), actionKey('x', { a: 1, b: 2 }));
});

test('只匹配本巡检之后成功且未回滚的动作', () => {
  const history = [
    rec('aaaaaaaaaaaaaaaa', 'export.protect-list', { scanId: SCAN.id }, { scanId: SCAN.id }),
    rec('bbbbbbbbbbbbbbbb', 'cache.npm-clean', {}, { finishedAt: BEFORE }),
    rec('cccccccccccccccc', 'entry.remove-duplicate', { manager: 'npm' }, { rolledBack: true }),
    rec('dddddddddddddddd', 'export.protect-list', { scanId: '20261018-223602' }, { scanId: '20261018-223602' }),
    rec('eeeeeeeeeeeeeeee', 'git.quarantine-marker', { path: 'e:\\x' }, { status: 'failed' }),
  ];
  const m = executedSinceScan(history, SCAN);
  assert.deepEqual([...m.keys()], [actionKey('export.protect-list', { scanId: SCAN.id })]);
  assert.equal(m.get(actionKey('export.protect-list', { scanId: SCAN.id })).record.id, 'aaaaaaaaaaaaaaaa');
});

test('同一动作多次执行保留最后一次；无巡检或时间非法时为空', () => {
  const history = [
    rec('1111111111111111', 'cache.npm-clean', {}, { finishedAt: '2026-10-19T01:18:50.000Z' }),
    rec('2222222222222222', 'cache.npm-clean', {}, { finishedAt: '2026-10-19T01:19:10.000Z' }),
  ];
  const m = executedSinceScan(history, SCAN);
  assert.equal(m.get(actionKey('cache.npm-clean', {})).record.id, '2222222222222222');
  assert.equal(executedSinceScan(history, null).size, 0);
  assert.equal(executedSinceScan(history, { id: 'x', finishedAt: 'not-a-date' }).size, 0);
});
