'use strict';
// 统一目标表（4.5）的一致性检查：采集侧（config.spaceTargets）与评估侧（rules/cleanRules）
// 不能各自长出一套位置而没有登记，也不能出现没有动作/没有用途的孤儿行。
const test = require('node:test');
const assert = require('node:assert/strict');
const U = require('../src/util');
const { RULES } = require('../src/rules/cleanRules');
const { TARGET_ACTION, buildTargets } = require('../src/rules/targets');

const config = U.loadConfig();
const rows = buildTargets(config);
const byId = new Map(rows.map(r => [r.id, r]));
const ALIAS = { 'pnpm-store-c': 'pnpm-store', 'pnpm-store-e': 'pnpm-store' };

test('空间采集的每个目标都在表里，且标记为 measure', () => {
  for (const t of config.spaceTargets) {
    const r = byId.get(ALIAS[t.id] || t.id);
    assert.ok(r, `spaceTargets 的 ${t.id} 没有进目标表`);
    assert.equal(r.measure, true, `${t.id} 未标记 measure`);
    assert.ok(r.paths.includes(t.path), `${t.id} 的路径丢失`);
  }
});

test('清理评估的每条规则都在表里，且标记为 assess', () => {
  for (const rule of RULES) {
    const r = byId.get(rule.id);
    assert.ok(r, `cleanRules 的 ${rule.id} 没有进目标表`);
    assert.equal(r.assess, true, `${rule.id} 未标记 assess`);
  }
});

test('没有既不该采集也不该评估的孤儿行', () => {
  const orphans = rows.filter(r => !r.measure && !r.assess).map(r => r.id);
  assert.deepEqual(orphans, []);
});

test('动作映射：分项/目标动作都能落到表内，且动作 id 确实存在', () => {
  const catalog = require('../src/actions/catalog');
  const ids = new Set([...rows.map(r => r.id), ...rows.flatMap(r => r.parts.map(p => p.id))]);
  const known = id => ids.has(id) || (ALIAS[id] && ids.has(ALIAS[id]));
  for (const id of Object.keys(TARGET_ACTION)) assert.ok(known(id), `动作映射的 ${id} 既不是目标也不是分项`);
  for (const actionId of new Set(Object.values(TARGET_ACTION))) {
    assert.ok(catalog.get(actionId), `动作 ${actionId} 未注册`);
  }
});
