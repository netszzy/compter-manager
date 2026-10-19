'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const U = require('../src/util');
const S = require('../src/schema');
const scanner = require('../src/scan');

const fixture = path.join(__dirname, 'fixtures', 'scan.v1.sample.json');
const originalRuns = U.DIRS.runs;
const tempRuns = path.join(U.DIRS.tmp, `schema-test-${process.pid}-${U.randomId(3)}`);
test.after(() => {
  U.DIRS.runs = originalRuns;
  fs.rmSync(tempRuns, { recursive: true, force: true });
});

test('schema 2 原样返回，不补造 freshness', () => {
  const scan = { schema: 2, sections: { system: { status: 'ok', data: null } } };
  assert.equal(S.migrateScan(scan), scan);
  assert.equal(scan.sections.system.freshness, undefined);
});

test('schema 1 只读迁移到内存 schema 2，旧空间缺口阻止增量复用', () => {
  const v1 = JSON.parse(fs.readFileSync(fixture, 'utf8'));
  const migrated = S.migrateScan(v1);
  assert.equal(migrated.schema, 2);
  assert.equal(migrated.schemaMigratedFrom, 1);
  assert.equal(migrated.options.incremental, false);
  assert.equal(migrated.options.elevatedReliability, false);
  assert.equal(migrated.sections.system.freshness, 'measured');
  assert.equal(migrated.sections.git.freshness, 'user-reuse');
  assert.deepEqual(migrated.sections.health, {
    status: 'skipped', data: null, evidence: [], errors: [], limits: ['schema 1 无 health'], freshness: 'unknown',
  });
  // 迁移出来的 skipped/error 区块没有本次实测，不能标成 measured。
  const withBad = JSON.parse(fs.readFileSync(fixture, 'utf8'));
  withBad.sections.broken = { status: 'error', data: null, evidence: [], limits: [], errors: [] };
  withBad.sections.omitted = { status: 'skipped', data: null, evidence: [], limits: [], errors: [] };
  const m2 = S.migrateScan(withBad);
  assert.equal(m2.sections.broken.freshness, 'unknown');
  assert.equal(m2.sections.omitted.freshness, 'unknown');
  assert.equal(migrated.sections.space.data.configHash, null);
  assert.equal(migrated.sections.space.data.buildDiscovery, null);
  assert.equal(migrated.sections.space.data.targets[0].measuredAt, undefined);
  assert.equal(v1.schema, 1);
  const noSchema = { ...v1 };
  delete noSchema.schema;
  assert.equal(S.migrateScan(noSchema).schemaMigratedFrom, 1, '可识别的无 schema 旧 scan 也作为 schema 1 读');
});

test('loadScan 读取 schema 1 时不回写旧 scan.json', async () => {
  fs.mkdirSync(path.join(tempRuns, '20261018-120000'), { recursive: true });
  const bytes = fs.readFileSync(fixture);
  fs.writeFileSync(path.join(tempRuns, '20261018-120000', 'scan.json'), bytes);
  U.DIRS.runs = tempRuns;
  const migrated = await scanner.loadScan('20261018-120000');
  assert.equal(migrated.schema, 2);
  assert.deepEqual(fs.readFileSync(path.join(tempRuns, '20261018-120000', 'scan.json')), bytes);
});

test('未知 schema 和不可识别对象返回错误而不合成 freshness', () => {
  const migrated = S.migrateScan({ schema: 9, toolVersion: '3.0.0', id: 'x', sections: { system: { status: 'ok' } } });
  assert.match(migrated.loadError, /schema：9/);
  assert.deepEqual(migrated.analysis, { error: migrated.loadError });
  assert.equal(migrated.sections.system.freshness, undefined);
  assert.match(S.migrateScan({}).loadError, /schema：缺失/);
});
