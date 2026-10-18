'use strict';
// 动作元数据单表与注册表自检（4.0 Phase 1）：元数据只写一处，行为与元数据按 id 配对，不一致就拒绝加载。
const test = require('node:test');
const assert = require('node:assert');
const AM = require('../src/rules/actionMeta');
const C = require('../src/actions/catalog');
const SK = require('../src/rules/skipReasons');
const A = require('../src/analysis');

// 构造一个最小但完整的行为定义，用来做反例
const fakeDef = (id, extra = {}) => ({
  id, title: id,
  normalize: () => ({}), instances: () => [], available: () => ({ ok: true }),
  plan: async () => ({}), execute: async () => ({ ok: true }), verify: async () => ({ ok: true, checks: [] }),
  ...extra,
});
const row = (o = {}) => ({
  kind: 'quarantine', risk: 'low', tier: null, ui: { verb: '生成计划', quick: false }, refresh: [],
  purgeable: false, traits: { writesDisk: true, needsIdle: null }, autofix: null, ...o,
});
const issuesOf = (defs, meta) => C.registryIssues(defs, meta);
const has = (issues, re) => issues.some(s => re.test(s));

test('真实注册表：元数据表自检无问题，28 个动作与行为一一配对', () => {
  assert.deepEqual(AM.validate(), []);
  assert.equal(AM.IDS.length, 28);
  assert.deepEqual([...C.ACTION_IDS].sort(), [...AM.IDS].sort());
  for (const d of C.DEFS) assert.equal(d.risk, AM.get(d.id).risk, d.id);
  assert.deepEqual([...C.PURGEABLE].sort(), ['ai.quarantine-old', 'build.quarantine', 'codex.quarantine-old']);
});

test('元数据表反例：快捷执行、自动批次、刷新阶段、永久删除的约束都会报出', () => {
  const v = meta => AM.validate(meta);
  assert.ok(has(v({ 'x.a': row({ ui: { verb: '打开', quick: true } }) }), /不能是快捷动作/), '变更型不能跳过计划抽屉');
  assert.ok(has(v({ 'x.a': row({ kind: 'cleanup', autofix: { level: 'safe', why: 'w', rollback: 'r', rescan: [] } }) }), /只有隔离与导出类/));
  assert.ok(has(v({ 'x.a': row({ risk: 'high', autofix: { level: 'standard', why: 'w', rollback: 'r', rescan: [] } }) }), /高风险/));
  assert.ok(has(v({ 'x.a': row({ refresh: ['sysem'] }) }), /未知区块 sysem/));
  assert.ok(has(v({ 'x.a': row({ autofix: { level: 'safe', why: 'w', rollback: 'r', rescan: ['nope'] } }) }), /autofix\.rescan 含未知区块/));
  assert.ok(has(v({ 'x.a': row({ kind: 'cleanup', purgeable: true }) }), /只有隔离类可以标记为可永久删除/));
  assert.ok(has(v({ 'x.a': row({ kind: 'reboot' }) }), /未知类型/));
  assert.ok(has(v({ 'x.a': row({ autofix: { level: 'manual', why: 'w', rollback: 'r', rescan: ['git'] } }) }), /不需要 autofix\.rescan/));
});

test('注册表反例：缺配对、在行为里重复写元数据、缺确认短语、自动批次不可回滚都会拒绝', () => {
  const meta = { 'x.a': AM.META['build.quarantine'] };
  assert.ok(has(issuesOf([fakeDef('x.b', { confirm: () => 'p' })], meta), /x\.b：元数据表里没有/));
  assert.ok(has(issuesOf([fakeDef('x.b', { confirm: () => 'p' })], meta), /x\.a：元数据表里有，但没有行为定义/));
  assert.ok(has(issuesOf([fakeDef('x.a', { confirm: () => 'p', rollback() {}, risk: 'none' })], meta), /risk 只能写在元数据表里/));
  assert.ok(has(issuesOf([fakeDef('x.a', { rollback() {} })], meta), /必须定义确认短语/));
  assert.ok(has(issuesOf([fakeDef('x.a', { confirm: () => 'p' })], meta), /必须可回滚/), 'build.quarantine 级别是 standard');
  assert.ok(has(issuesOf([fakeDef('x.a', { confirm: () => 'p', rollback() {}, verify: undefined })], meta), /缺少 verify/));
  assert.deepEqual(issuesOf([fakeDef('x.a', { confirm: () => 'p', rollback() {} })], meta), [], '完整配对时无问题');
});

test('未登记动作一律按最坏情况处理：高风险、变更型、逐项确认', () => {
  assert.equal(AM.riskOf('nope.unknown'), 'high');
  assert.equal(AM.isMutating('nope.unknown'), true);
  assert.equal(C.isMutating('nope.unknown'), true);
  assert.equal(C.isMutating('export.report'), false);
  assert.equal(C.isMutating('launch.wiztree'), false);
  assert.equal(C.isMutating('process.end'), true);
  // 写盘特征：登记过的取表，未登记的按 id/kind 兜底为写盘
  assert.deepEqual(SK.traitsOf('cache.pnpm-prune', 'cleanup'), { writesDisk: true, needsIdle: 'packageManager', requiresAdmin: false });
  assert.equal(SK.traitsOf('process.end', 'process').writesDisk, false);
  assert.equal(SK.traitsOf('x.cache-thing', 'unknown').writesDisk, true);
});

test('分析层建议只引用已登记的动作；各动作的刷新阶段都是已知区块', () => {
  const s = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'fixtures', 'scan.sample.json'), 'utf8'));
  const a = A.analyze(s, require('../src/util').loadConfig());
  const ids = a.suggestions.flatMap(x => x.actions.map(y => y.actionId));
  assert.ok(ids.length > 0);
  for (const id of ids) assert.ok(AM.get(id), `建议引用了未登记的动作 ${id}`);
  // 刷新阶段与区块表一致：界面据此提示「重新巡检」
  const sections = new Set(A.SECTION_IDS);
  for (const id of AM.IDS) for (const p of AM.get(id).refresh) assert.ok(sections.has(p), `${id} refresh ${p}`);
});
