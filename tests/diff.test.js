'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { diffScans, sectionOk } = require('../src/governance/diff');

const NOW = Date.parse('2026-10-19T03:00:00.000Z');
const finding = (id, paths, severity = 'high', section = 'git') => ({ id, severity, category: 'data-risk', section, title: `finding ${id}`, detail: '', paths });
const scan = (id, { findings = [], git = {}, system = {}, space = {}, health = {}, counts = {} } = {}) => ({
  id, aborted: false,
  sections: {
    system: { status: 'ok', freshness: 'measured', ...system, data: system.data || { volumes: [{ letter: 'C:', freeBytes: 100, sizeBytes: 200 }] } },
    git: { status: 'ok', freshness: 'measured', ...git, data: git.data || { repos: [] } },
    space: { status: 'ok', freshness: 'measured', ...space, data: space.data || {} },
    health: { status: 'ok', freshness: 'measured', ...health, data: health.data || { events: { errors: 0, warnings: 1 }, disks: [] } },
    agents: { status: 'ok', freshness: 'measured' },
  },
  analysis: {
    error: null,
    findings,
    counts: { dirtyRepos: 1, brokenEntries: 0, tierABytes: 100, tierBBytes: 200, findingsHigh: 1, ...counts },
    cleanup: { tiers: [{ tier: 'A', totalBytes: 100, lowerBound: false }, { tier: 'B', totalBytes: 200, lowerBound: false }] },
  },
});

test('sectionOk：复用/跳过/部分完成都不算可比', () => {
  assert.equal(sectionOk(scan('20261019-000001'), 'git'), true);
  assert.equal(sectionOk(scan('20261019-000001', { git: { freshness: 'user-reuse', reusedFrom: 'x' } }), 'git'), false);
  assert.equal(sectionOk(scan('20261019-000001', { git: { status: 'partial' } }), 'git'), false);
  assert.equal(sectionOk({ aborted: true, sections: { git: { status: 'ok' } } }, 'git'), false);
});

test('新增/消失/变化与路径变化', () => {
  const a = scan('20261019-000001', { findings: [finding('same', ['C:\\A']), finding('gone', ['C:\\Gone'], 'medium'), finding('changed', ['C:\\Old'])] });
  const b = scan('20261019-000002', { findings: [finding('same', ['C:\\A']), finding('new', ['C:\\New'], 'low'), finding('changed', ['C:\\Old', 'C:\\New'])] });
  const d = diffScans(a, b, { now: NOW });
  assert.deepEqual(d.findings.added.map(x => x.key), ['git:new']);
  assert.deepEqual(d.findings.removed.map(x => x.key), ['git:gone']);
  assert.deepEqual(d.findings.changed.map(x => [x.key, x.changes]), [['git:changed', ['paths']]]);
  assert.equal(d.findings.notMeasured.length, 0);
  assert.equal(d.metrics.git.dirtyRepos.before, 1);
  assert.equal(d.metrics.cleanup.A.delta, 0);
});

test('不可比区块只记 notMeasured，不产生假消失', () => {
  const a = scan('20261019-000001', { findings: [finding('gone', ['C:\\Gone'])] });
  const b = scan('20261019-000002', { findings: [], git: { freshness: 'user-reuse', reusedFrom: a.id } });
  const d = diffScans(a, b, { now: NOW });
  assert.equal(d.findings.removed.length, 0);
  assert.ok(d.findings.notMeasured.some(x => x.key === 'git:gone'));
  assert.ok(d.limits.some(x => /git.*未实测/.test(x)));
  assert.equal(d.comparable.git, false);
});

test('卷空间与 null 语义：未知不当 0，差异为 null', () => {
  const a = scan('20261019-000001');
  const b = scan('20261019-000002', { system: { data: { volumes: [{ letter: 'C:', freeBytes: null, sizeBytes: 200 }] } } });
  const d = diffScans(a, b, { now: NOW });
  assert.equal(d.metrics.volumes[0].before, 100);
  assert.equal(d.metrics.volumes[0].after, null);
  assert.equal(d.metrics.volumes[0].delta, null);
});

test('无源巡检时输出空壳并说明没有可比对象；同一输入结果确定', () => {
  const b = scan('20261019-000002', { findings: [finding('x', ['C:\\X'])] });
  const d = diffScans(null, b, { now: NOW });
  assert.equal(d.from, null);
  assert.equal(d.findings.added.length, 0);
  assert.ok(d.findings.notMeasured.length > 0);
  const d2 = diffScans(null, b, { now: NOW });
  assert.deepEqual(d, d2);
});
