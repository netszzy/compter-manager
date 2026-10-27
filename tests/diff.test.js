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
  assert.equal(d.repos.comparable, false);
  assert.equal(d.spaceTargets.comparable, false);
  const d2 = diffScans(null, b, { now: NOW });
  assert.deepEqual(d, d2);
});

const repo = (path, over = {}) => ({
  path, dirty: false, trackedChanges: 0, untrackedEntries: 0, conflicts: 0, stashCount: 0,
  branch: 'main', head: 'aaaa', upstream: 'origin/main', ahead: 0, behind: 0,
  statusOk: true, isLinkedWorktree: false, ...over,
});
const gitData = (repos, over = {}) => ({ repos, discovery: { truncated: false }, summary: { unchecked: 0 }, ...over });
const target = (id, allocatedBytes, over = {}) => ({
  id, name: `${id} 名称`, path: `C:\\${id}`, exists: true, allocatedBytes, complete: true, denied: 0, ...over,
});
const spaceData = targets => ({ targets });

test('仓库级变化：变脏/变干净、分支与提交、计数排序', () => {
  const a = scan('20261019-000001', { git: { data: gitData([
    repo('C:\\r1'), repo('C:\\r2', { dirty: true, trackedChanges: 2 }), repo('C:\\r3', { branch: 'dev' }),
  ]) } });
  const b = scan('20261019-000002', { git: { data: gitData([
    repo('C:\\r1', { dirty: true, untrackedEntries: 1 }), repo('C:\\r2'), repo('C:\\r3', { branch: 'main', head: 'bbbb' }),
  ]) } });
  const d = diffScans(a, b, { now: NOW });
  assert.equal(d.repos.comparable, true);
  assert.equal(d.repos.counts.changed, 3);
  assert.equal(d.repos.counts.dirtyAdded, 1);
  assert.equal(d.repos.counts.dirtyRemoved, 1);
  const byPath = p => d.repos.changed.find(x => x.path === p);
  assert.deepEqual(byPath('C:\\r1').changes, ['dirty', 'untracked']);
  assert.deepEqual(byPath('C:\\r2').changes, ['dirty', 'tracked']);
  assert.deepEqual(byPath('C:\\r3').changes, ['branch', 'head']);
  assert.equal(d.repos.changed[0].path, 'C:\\r1', '变脏/变干净应排在分支变化前面');
  assert.equal(d.repos.truncated, false);
});

test('仓库级变化：新增/不再发现；发现截断时只记「至少」不列明细', () => {
  const only = (id, data) => scan(id, { git: { data } });
  const a = only('20261019-000001', gitData([repo('C:\\gone', { dirty: true }), repo('C:\\same')]));
  const b = only('20261019-000002', gitData([repo('C:\\new', { dirty: true }), repo('C:\\same')]));
  const d = diffScans(a, b, { now: NOW });
  assert.deepEqual(d.repos.added.map(x => x.path), ['C:\\new']);
  assert.deepEqual(d.repos.removed.map(x => x.path), ['C:\\gone']);
  assert.equal(d.repos.counts.discoveredDirty, 1);
  assert.equal(d.repos.counts.removedDirty, 1);

  const truncated = only('20261019-000003', gitData([repo('C:\\new', { dirty: true }), repo('C:\\same')], { discovery: { truncated: true } }));
  const d2 = diffScans(a, truncated, { now: NOW });
  assert.equal(d2.repos.added.length, 0);
  assert.equal(d2.repos.counts.notMeasuredAdded, 1);
  assert.ok(d2.limits.some(x => /仓库列表在至少一侧不完整/.test(x)));
});

test('仓库级变化：状态未知不当作变干净或消失', () => {
  const a = scan('20261019-000001', { git: { data: gitData([repo('C:\\r', { dirty: true })]) } });
  const b = scan('20261019-000002', { git: { data: gitData([repo('C:\\r', { dirty: null, statusOk: false })]) } });
  const d = diffScans(a, b, { now: NOW });
  assert.equal(d.repos.counts.changed, 0);
  assert.equal(d.repos.counts.dirtyRemoved, 0);
  assert.equal(d.repos.counts.statusUnknown, 1);
  assert.deepEqual(d.repos.unknown.map(x => x.path), ['C:\\r']);
  assert.ok(d.limits.some(x => /状态未知/.test(x)));
});

test('空间目标变化：增长/缩小、新增/移除；未完成测量保持 null', () => {
  const a = scan('20261019-000001', { space: { data: spaceData([
    target('npm-cache', 100), target('pip-cache', 50), target('go-build-cache', 10),
  ]) } });
  const b = scan('20261019-000002', { space: { data: spaceData([
    target('npm-cache', 150), target('pip-cache', 50), target('uv-cache', 20),
  ]) } });
  const d = diffScans(a, b, { now: NOW });
  assert.equal(d.spaceTargets.comparable, true);
  assert.deepEqual(d.spaceTargets.targets.map(x => [x.id, x.delta]), [['npm-cache', 50]]);
  assert.equal(d.spaceTargets.counts.grew, 1);
  assert.equal(d.spaceTargets.counts.changed, 1);
  assert.deepEqual(d.spaceTargets.added.map(x => x.id), ['uv-cache']);
  assert.deepEqual(d.spaceTargets.removed.map(x => x.id), ['go-build-cache']);

  const b2 = scan('20261019-000003', { space: { data: spaceData([
    target('npm-cache', 200, { complete: false }), target('pip-cache', 50), target('uv-cache', 20),
  ]) } });
  const d2 = diffScans(a, b2, { now: NOW });
  const npm = d2.spaceTargets.targets.find(x => x.id === 'npm-cache');
  assert.equal(npm.delta, null);
  assert.equal(npm.lowerBoundAfter, true);
  assert.equal(d2.spaceTargets.counts.unknown, 1);
  assert.ok(d2.limits.some(x => /空间目标 npm-cache/.test(x)));
});

test('仓库/空间区块不可比时明确写 limit，不产生空明细的结论', () => {
  const a = scan('20261019-000001', { git: { data: gitData([repo('C:\\r')]) }, space: { data: spaceData([target('npm-cache', 100)]) } });
  const b = scan('20261019-000002', {
    git: { data: gitData([repo('C:\\r')]), freshness: 'user-reuse', reusedFrom: a.id },
    space: { data: spaceData([target('npm-cache', 200)]), freshness: 'user-reuse', reusedFrom: a.id },
  });
  const d = diffScans(a, b, { now: NOW });
  assert.equal(d.repos.comparable, false);
  assert.equal(d.spaceTargets.comparable, false);
  assert.ok(d.limits.some(x => /git 在本次或上次未实测/.test(x)));
  assert.ok(d.limits.some(x => /(空间|space) ?在本次或上次未实测/.test(x)));
});

test('git 发现被拒绝访问：不再发现只记未测量，不报消失', () => {
  const a = scan('20261019-000001', { git: { data: gitData([repo('C:\gone', { dirty: true }), repo('C:\same')]) } });
  const b = scan('20261019-000002', { git: { data: gitData([repo('C:\same')], { discovery: { truncated: false, denied: 2 } }) } });
  const d = diffScans(a, b, { now: NOW });
  assert.deepEqual(d.repos.removed.map(x => x.path), [], '发现不完整时不得报「不再发现」');
  assert.equal(d.repos.counts.removedDirty, 0);
  assert.equal(d.repos.counts.notMeasuredRemoved, 1);
  assert.ok(d.limits.some(x => /仓库列表在至少一侧不完整/.test(x)));
});

test('清理分级 A/B 任一侧是下界时不算确定增减', () => {
  const a = scan('20261019-000001');
  const b = scan('20261019-000002');
  b.analysis.cleanup.tiers[0].lowerBound = true;
  const d = diffScans(a, b, { now: NOW });
  assert.equal(d.metrics.cleanup.A.delta, null, '下界相减不是确定变化');
  assert.equal(d.metrics.cleanup.A.lowerBoundAfter, true);
  assert.equal(d.metrics.cleanup.B.delta, 0);
  assert.ok(d.limits.some(x => /下界/.test(x)));
});

test('git 发现不完整时，发现的消失/新增只记未测量', () => {
  const a = scan('20261019-000001', { findings: [finding('gone', ['C:\Gone'])],
    git: { data: gitData([repo('C:\r')], { discovery: { truncated: false, denied: 1 } }) } });
  const b = scan('20261019-000002', { findings: [],
    git: { data: gitData([repo('C:\r')], { discovery: { truncated: false, denied: 1 } }) } });
  const d = diffScans(a, b, { now: NOW });
  assert.deepEqual(d.findings.removed.map(x => x.key), [], '发现不完整时不能报「发现消失」');
  assert.ok(d.findings.notMeasured.some(x => x.key === 'git:gone'));
  assert.ok(d.limits.some(x => /git 项目发现不完整/.test(x)));
});
