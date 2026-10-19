'use strict';
// 契约形状测试（CONTRACT.md §1–§3）：对外边界对象的字段与类型。
// 只在 fixture 与黄金回放产物上做形状检查，不校验内部 data 细节（那属于采集器自己的契约）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const U = require('../src/util');
const A = require('../src/analysis');
const C = require('../src/actions/catalog');

const ROOT = path.resolve(__dirname, '..');
const config = U.loadConfig();
const { migrateScan } = require('../src/schema');
const fixture = name => migrateScan(JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8')));

const isStr = v => typeof v === 'string';
const isNumOrNull = v => v === null || (typeof v === 'number' && Number.isFinite(v));
const isBool = v => typeof v === 'boolean';
const arr = Array.isArray;

function checkScan(scan, { requireAll = true } = {}) {
  assert.equal(scan.schema, 2, 'scan.schema');
  assert.match(scan.id, /^\d{8}-\d{6}$/, 'scan.id');
  assert.ok(isStr(scan.startedAt) && isStr(scan.finishedAt), 'scan 时间');
  assert.ok(scan.options && arr(scan.options.phases), 'scan.options.phases');
  assert.ok(scan.sections && typeof scan.sections === 'object', 'scan.sections');
  for (const s of A.SECTION_IDS) {
    const sec = scan.sections[s];
    if (!sec) { assert.ok(!requireAll, `缺少区块 ${s}`); continue; }
    assert.ok(isStr(sec.status), `${s}.status`);
    for (const k of ['evidence', 'limits', 'errors']) assert.ok(arr(sec[k]), `${s}.${k} 应为数组`);
  }
}

function checkAnalysis(a) {
  assert.ok(isStr(a.generatedAt) && isStr(a.engineVersion), 'generatedAt/engineVersion');
  assert.ok(isStr(a.headline), 'headline');
  assert.ok(a.counts && typeof a.counts === 'object', 'counts');
  for (const k of ['conclusions', 'findings', 'suggestions', 'keep', 'coverage']) assert.ok(arr(a[k]), `${k} 应为数组`);
  assert.ok(a.cleanup && arr(a.cleanup.tiers), 'cleanup.tiers');
  assert.ok(a.backupIdentity && arr(a.backupIdentity.groups), 'backupIdentity.groups');
  assert.ok(a.trend && typeof a.trend === 'object', 'trend');
  for (const f of a.findings) {
    assert.ok(isStr(f.id) && isStr(f.severity) && isStr(f.title) && isStr(f.detail), `发现 ${f.id} 的字段`);
    assert.ok(arr(f.paths), `发现 ${f.id}.paths`);
  }
  for (const s of a.suggestions) {
    assert.ok(isStr(s.id) && isStr(s.title) && arr(s.actions), `建议 ${s.id}`);
    for (const act of s.actions) {
      assert.ok(isStr(act.actionId) && isStr(act.label), `建议 ${s.id} 的动作字段`);
      assert.ok(isBool(act.available), `建议 ${s.id} 的 ${act.actionId}.available 应为布尔`);
      assert.ok(act.reason === null || isStr(act.reason), 'reason 应为 null 或字符串');
    }
  }
}

function checkActionList(list) {
  for (const a of list) {
    assert.ok(isStr(a.id) && isStr(a.title), 'action.id/title');
    assert.ok(['none', 'low', 'medium', 'high'].includes(a.risk), `${a.id}.risk`);
    assert.ok(isStr(a.kind), `${a.id}.kind`);
    assert.ok(a.available && isBool(a.available.ok), `${a.id}.available.ok`);
    assert.ok(a.ui && isStr(a.ui.verb) && isBool(a.ui.quick), `${a.id}.ui`);
    assert.ok(arr(a.instances), `${a.id}.instances`);
  }
}

test('Scan / Section：两个 fixture 的字段形状（v1 允许缺区块，但已有的必须完整）', () => {
  checkScan(fixture('scan.sample.json'), { requireAll: true });
  checkScan(fixture('scan.v1.sample.json'), { requireAll: false });
});

test('Analysis：字段、发现与建议动作的形状；counts 里的数字不为 0 冒充未知', () => {
  for (const name of ['scan.sample.json', 'scan.v1.sample.json']) {
    const scan = fixture(name);
    const a = A.analyze(scan, config);
    checkAnalysis(a);
    for (const key of ['findingsHigh', 'findingsMedium', 'findingsLow']) {
      if (key in a.counts) assert.ok(isNumOrNull(a.counts[key]), `${name}: counts.${key}`);
    }
  }
});

test('Action 列表（/api/actions 的数据源）：风险、可用性、ui 与实例形状', async () => {
  const scan = fixture('scan.sample.json');
  const list = (await require('../src/actions').listActions(scan, config)).actions;
  assert.ok(list.length >= 25, `动作数量异常：${list.length}`);
  checkActionList(list);
  // 每个动作都能在注册表里找到，且 id 唯一
  const ids = new Set();
  for (const a of list) {
    assert.ok(C.get(a.id), `${a.id} 未注册`);
    assert.ok(!ids.has(a.id), `${a.id} 重复`);
    ids.add(a.id);
  }
});

test('Plan：字段与指纹形状（用只读的导出动作生成，不执行）', async () => {
  const scan = fixture('scan.sample.json');
  const plans = path.join(U.DIRS.tmp, 'test-contract', `plans-${process.pid}`);
  const plan = await require('../src/actions').createPlan('export.report', { scanId: scan.id }, {
    scan, config, now: () => Date.parse('2026-10-19T00:00:00Z'), dirs: { plans },
  });
  for (const k of ['planId', 'actionId', 'title', 'kind', 'risk', 'createdAt', 'expiresAt', 'fingerprint']) assert.ok(plan[k], `plan.${k}`);
  assert.match(plan.planId, /^[0-9a-f]{16}$/);
  assert.ok(arr(plan.targets), 'plan.targets');
  assert.ok(arr(plan.prechecks), 'plan.prechecks');
  const source = plan.prechecks.find(c => c.name === '报告内容可用');
  assert.ok(source, '导出计划应有报告来源检查');
  assert.match(source.detail, /src\/report\/index\.js/, '用户可见的报告来源应指向当前模块');
  assert.ok(isBool(plan.requiresConfirm), 'plan.requiresConfirm');
  fs.rmSync(path.dirname(plans), { recursive: true, force: true });
});
