'use strict';
// 修复分类层：traits 标注、跳过原因码归类、聚合，以及 select() 的 deferred 带码。纯映射，不执行任何东西。

const test = require('node:test');
const assert = require('node:assert');
const SK = require('../src/rules/skipReasons');
const F = require('../src/autofix');

test('traitsOf：显式标注优先，未标的隔离/清理类兜底为写盘', () => {
  assert.deepEqual(SK.traitsOf('cache.npm-clean', 'cleanup'), { writesDisk: true, needsIdle: 'installer', requiresAdmin: false });
  assert.equal(SK.traitsOf('build.quarantine', 'quarantine').writesDisk, true);
  assert.equal(SK.traitsOf('export.report', 'export').writesDisk, false);
  assert.equal(SK.traitsOf('whatever.purge', 'purge').writesDisk, true, 'kind 兜底应把 purge 视为写盘');
});

test('classify：状态与阻断项映射到稳定原因码', () => {
  assert.equal(SK.classify({ status: 'succeeded', targetCount: 3 }).code, 'done');
  assert.equal(SK.classify({ status: 'succeeded', targetCount: 0 }).code, 'notNeeded');
  assert.equal(SK.classify({ status: 'skipped-aborted' }).code, 'aborted');
  assert.equal(SK.classify({ status: 'skipped-error' }).code, 'planFailed');
  assert.equal(SK.classify({ status: 'heal-failed' }).code, 'healFailed');
  assert.equal(SK.classify({ status: 'skipped-blocked', failedChecks: ['locker：目标被 3 个进程占用'] }).code, 'busy');
  assert.equal(SK.classify({ status: 'skipped-blocked', failedChecks: ['admin：需要管理员权限'] }).code, 'requiresAdmin');
  assert.equal(SK.classify({ status: 'skipped-blocked', failedChecks: ['reboot：待重启组件变更'] }).code, 'restartPending');
  assert.equal(SK.classify({ status: 'skipped-blocked', failedChecks: ['别的'] }).code, 'busy', '未知阻断按最保守的占用处理');
  assert.equal(SK.classify({ status: 'planned' }).code, 'unplanned');
});

test('classify：宽限期只影响 done→recentlyDone，且默认关闭', () => {
  const now = Date.parse('2026-10-18T12:00:00.000Z');
  const last = new Date(now - 2 * 3600000).toISOString();
  assert.equal(SK.classify({ status: 'succeeded', targetCount: 2, lastRunAt: last, now }).code, 'done');
  assert.equal(SK.classify({ status: 'succeeded', targetCount: 2, lastRunAt: last, now, graceHours: 6 }).code, 'recentlyDone');
  assert.equal(SK.classify({ status: 'succeeded', targetCount: 2, lastRunAt: last, now, graceHours: 1 }).code, 'done', '超过宽限期应照做');
});

test('deferCode：待决定项拿到与既有判据一致的码', () => {
  assert.equal(SK.deferCode({ def: null }), 'missingAction');
  assert.equal(SK.deferCode({ def: {}, availableFalse: true }), 'unavailable');
  assert.equal(SK.deferCode({ def: {}, itemLevel: 'manual' }), 'manual');
  assert.equal(SK.deferCode({ def: {}, level: 'off' }), 'levelOff');
  assert.equal(SK.deferCode({ def: {}, level: 'safe', itemLevel: 'standard' }), 'levelHigher');
  assert.equal(SK.deferCode({ def: {}, level: 'safe', itemLevel: 'safe', recommended: false }), 'notRecommended');
});

test('groupSkips：按码聚合、限量示例、带写盘标注', () => {
  const items = [
    { label: 'A', skip: { code: 'busy', reason: '占用', advice: '等一等', writesDisk: true, needsIdle: 'installer' } },
    { label: 'B', skip: { code: 'busy', reason: '占用', advice: '等一等', writesDisk: true, needsIdle: null } },
    { label: 'C', skip: null },
  ];
  const rows = F.groupSkips(items, []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].code, 'busy');
  assert.equal(rows[0].count, 2);
  assert.deepEqual(rows[0].actions, ['A', 'B']);
  assert.equal(rows[0].writesDisk, true);
});

test('select() 给待决定项带上 skip 分类（不执行任何东西）', () => {
  const analysis = { suggestions: [{ id: 's1', title: '清理缓存', recommended: true, actions: [
    { actionId: 'cache.npm-clean', params: {}, label: 'npm 缓存', available: false, reason: '安装器正忙' },
    { actionId: 'build.quarantine', params: { path: 'E:/x/.next' }, label: '构建目录', available: true },
  ] }] };
  const defs = new Map([['cache.npm-clean', { id: 'cache.npm-clean', kind: 'cleanup', risk: 'low', title: 'npm 缓存' }],
    ['build.quarantine', { id: 'build.quarantine', kind: 'quarantine', risk: 'medium', title: '构建目录' }]]);
  const sel = F.select('safe', analysis, defs, null);
  assert.ok(sel.deferred.length >= 1, '不可用项应进待决定清单');
  const d = sel.deferred.find(x => x.actionId === 'cache.npm-clean');
  assert.equal(d.skip.code, 'unavailable');
  assert.ok(d.skip.reason.length > 0);
  assert.equal(d.traits.needsIdle, 'installer');
  const p = sel.picks.find(x => x.actionId === 'build.quarantine');
  if (p) assert.equal(p.traits.writesDisk, true);
});

test('policyTable 每行都有 traits，分级表能看出会不会写盘', () => {
  const rows = F.policyTable([{ id: 'cache.npm-clean', kind: 'cleanup', risk: 'low', title: 'npm 缓存' },
    { id: 'export.report', kind: 'export', risk: 'low', title: '导出报告' }]);
  const npm = rows.find(r => r.actionId === 'cache.npm-clean');
  assert.equal(npm.traits.writesDisk, true);
  assert.equal(rows.find(r => r.actionId === 'export.report').traits.writesDisk, false);
});
