'use strict';
// Phase 4 语义收敛的验收用例：配置校验、巡检编号冲突、计划落盘为准（重启后仍可执行、短语重算）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const U = require('../src/util');
const config = require('../src/core/config');
const runs = require('../src/runs');
const A = require('../src/actions');
const catalog = require('../src/actions/catalog');

const DIR = path.join(U.DIRS.tmp, 'test-phase4', `run-${process.pid}-${U.randomId(3)}`);
test.after(() => fs.rmSync(DIR, { recursive: true, force: true }));

const minimal = () => {
  const o = {};
  for (const [k, t] of Object.entries(config.TOP_LEVEL)) o[k] = t === 'array' ? [] : {};
  o.cliAgents = [{}];
  o.spaceTargets = [{ id: 'x', path: 'C:\\x' }];
  return o;
};

test('配置校验：拼错键只警告、类型不对直接报错并指名键', () => {
  assert.deepEqual(config.configIssues(minimal()), []);

  const typo = { ...minimal(), threshold: {} };
  const typoIssues = config.configIssues(typo);
  assert.ok(typoIssues.some(x => x.includes('未识别的键 threshold')), typoIssues.join('；'));

  const wrongType = { ...minimal(), cliAgents: {} };
  assert.ok(config.configIssues(wrongType).some(x => x.includes('cliAgents 应为 array')));

  const missing = minimal();
  delete missing.ai;
  assert.ok(config.configIssues(missing).some(x => x.includes('缺少必填键 ai')));

  const emptyTargets = { ...minimal(), spaceTargets: [] };
  assert.ok(config.configIssues(emptyTargets).some(x => x.includes('spaceTargets 不应为空数组')));
});

test('配置校验：坏文件在 loadConfig 里抛出中文原因', () => {
  fs.mkdirSync(DIR, { recursive: true });
  const bad = path.join(DIR, 'bad.json');
  fs.writeFileSync(bad, JSON.stringify({ ...minimal(), cliAgents: 'nope' }));
  assert.throws(() => config.loadConfig(bad), /配置校验失败[\s\S]*cliAgents 应为 array/);

  const good = path.join(DIR, 'good.json');
  fs.writeFileSync(good, JSON.stringify(minimal()));
  assert.equal(config.loadConfig(good).cliAgents.length, 1);
});

test('巡检编号：同一秒连续取号不会重复（必要时等到下一秒）', async () => {
  const ids = new Set();
  for (let i = 0; i < 3; i++) ids.add(await runs.allocateScanId());
  assert.equal(ids.size, 3);
  for (const id of ids) assert.match(id, /^\d{8}-\d{6}$/, id);
});

test('计划落盘为准：重启后仍能取回，确认短语按 def 重算、不信任文件', async () => {
  const plans = path.join(DIR, 'plans');
  fs.mkdirSync(plans, { recursive: true });
  const planId = 'a'.repeat(16);
  const tampered = '文件里被改过的短语';
  const dummy = {
    planId, actionId: 'cache.npm-clean', params: { targetId: 'npm-cacache' },
    requiresConfirm: true, confirmPhrase: tampered,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    fingerprint: 'deadbeef',
  };
  fs.writeFileSync(path.join(plans, `${planId}.json`), JSON.stringify(dummy));

  const loaded = await A.loadPlan(planId, { dirs: { plans } });
  const expected = catalog.get('cache.npm-clean').confirm(dummy.params);
  assert.equal(loaded.confirmPhrase, expected);
  assert.notEqual(loaded.confirmPhrase, tampered);

  // 一次性消费：内存与盘上一起作废，重启后不会复活。
  await A.dropPlan(planId, { dirs: { plans } });
  assert.equal(await A.loadPlan(planId, { dirs: { plans } }), null);
  assert.equal(fs.existsSync(path.join(plans, `${planId}.json`)), false);
});
