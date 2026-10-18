'use strict';
// 历史趋势（2.0）：指标提取、只追加、损坏行跳过、对比与补齐。全部写在 .tmp 下的临时文件。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const U = require('../src/util');
const A = require('../src/analysis');
const H = require('../src/history');
const T = require('../src/rules/trend');

const config = U.loadConfig();
const DIR = path.join(U.DIRS.tmp, 'test-history', `run-${process.pid}-${U.randomId(3)}`);
test.after(() => fs.rmSync(DIR, { recursive: true, force: true }));
const analyzed = (id, mut) => {
  const s = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'scan.sample.json'), 'utf8'));
  s.id = id;
  if (mut) mut(s);
  s.analysis = A.analyze(s, config);
  return s;
};

test('metricsOf：关键指标来自分析结果与 system/health 数据', () => {
  const scan = analyzed('20261015-100000');
  scan.sections.system.freshness = 'measured';
  scan.sections.space.freshness = 'mixed';
  const m = H.metricsOf(scan);
  assert.equal(m.id, '20261015-100000');
  assert.equal(m.schema, 2);
  assert.equal(m.findings.high, 2);
  assert.equal(m.findings.medium, 4);
  assert.equal(m.dirtyRepos, 44);
  assert.equal(m.brokenEntries, 1);
  assert.equal(m.volumes.length, 8);
  assert.equal(m.volumes[0].sizeBytes, analyzed('20261015-100002').sections.system.data.volumes[0].sizeBytes);
  assert.equal(m.freshness.system, 'measured');
  assert.ok(Array.isArray(m.spaceReusedIds));
  assert.equal(m.health.maxHddPowerOnHours, 37338);
  assert.equal(m.health.diskEventErrors, 0);
  assert.equal(m.health.diskEventWarnings, 3);
  assert.equal(m.health.maxGpuTempC, 46);
  assert.equal(m.health.unhealthyDisks, 0);
});

test('metricsOf 不把 trend-* 发现计入高/中/低当前态计数，total 保留总发现数', () => {
  const scan = analyzed('20261015-100001');
  scan.analysis.findings.push({ id: 'trend-disk-errors', severity: 'high' }, { id: 'trend-volume-drop-C:', severity: 'medium' });
  const m = H.metricsOf(scan);
  assert.equal(m.findings.high, 2);
  assert.equal(m.findings.medium, 4);
  assert.equal(m.findings.total, scan.analysis.findings.length);
});

test('整段 user-reuse 只由 freshness/reused 表示，不复述旧 scan 的空间单元沿用 ID', () => {
  const scan = analyzed('20261015-100003');
  scan.sections.space.reusedFrom = '20261015-095900';
  scan.sections.space.freshness = 'user-reuse';
  scan.sections.space.data.targets[0].freshness = 'volume-stable-reuse';
  const m = H.metricsOf(scan);
  assert.equal(m.freshness.space, 'user-reuse');
  assert.deepEqual(m.spaceReusedIds, []);
  assert.ok(m.reused.includes('space'));
});

test('append/read：只追加一行；损坏行跳过；limit 取最近 N 条；文件不在 runs/<id> 里，不受轮换影响', async () => {
  const file = path.join(DIR, 'a', 'history.jsonl');
  await H.append(analyzed('20261015-100000'), file);
  fs.appendFileSync(file, '{broken json\n');
  await H.append(analyzed('20261015-110000', s => { s.sections.git.data.summary.dirty = 40; }), file);
  await H.append(analyzed('20261015-120000'), file);
  const all = await H.read({ file });
  assert.deepEqual(all.map(e => e.id), ['20261015-100000', '20261015-110000', '20261015-120000']);
  assert.deepEqual((await H.read({ file, limit: 2 })).map(e => e.id), ['20261015-110000', '20261015-120000']);
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 4, '原有行（含损坏行）保持不动');
  assert.equal(path.basename(H.FILE()), 'history.jsonl');
  assert.ok(!/^\d{8}-\d{6}$/.test(path.basename(path.dirname(H.FILE()))) && path.dirname(H.FILE()) === U.DIRS.runs);
});

test('读取旧 history 行时把缺少的 volume.sizeBytes 规范成 null', async () => {
  const file = path.join(DIR, 'legacy-history.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ id: '20261015-095900', volumes: [{ letter: 'C:', freeBytes: 100 }] }) + '\n');
  const [row] = await H.read({ file });
  assert.equal(row.volumes[0].sizeBytes, null);
});

test('compare / previousOf / renderTrend：与上次相比的变化', () => {
  const a = H.metricsOf(analyzed('20261015-100000'));
  const b = H.metricsOf(analyzed('20261015-110000', s => {
    s.sections.git.data.summary.dirty = 40;
    s.sections.system.data.volumes[0].freeBytes -= 5 * 2 ** 30;
    s.sections.health.data.events.warnings = 7;
  }));
  const d = T.compare(a, b);
  const dirty = d.find(x => x.key === 'dirtyRepos');
  assert.deepEqual([dirty.before, dirty.after, dirty.delta], [44, 40, -4]);
  assert.equal(d.find(x => x.key === 'health.diskEventWarnings').delta, 4);
  const vol = d.find(x => x.key === `volume.${b.volumes[0].letter}`);
  assert.equal(vol.delta, -5 * 2 ** 30);
  assert.equal(T.previousOf([a, b], b.id).id, a.id);
  assert.equal(T.previousOf([a, b], a.id), null);
  const text = H.renderTrend([a, b]);
  assert.match(text, /与上次（20261015-100000）相比/);
  assert.match(text, /有改动的仓库：44 → 40（-4）/);
  assert.match(text, /近 7 天磁盘类警告：3 → 7（\+4）/);
  assert.match(H.renderTrend([]), /还没有历史记录/);
  assert.match(H.renderTrend([a]), /暂无对比/);
});

test('seedIfMissing：history.jsonl 不存在时用现有巡检补齐；已存在时不动', async () => {
  const file = path.join(DIR, 'b', 'history.jsonl');
  const scans = [analyzed('20261015-090000'), analyzed('20261015-080000')];
  const scanner = { listRuns: async () => scans.map(s => ({ id: s.id })), loadScan: async id => scans.find(s => s.id === id) };
  assert.equal(await H.seedIfMissing(scanner, file), 2);
  assert.deepEqual((await H.read({ file })).map(e => e.id), ['20261015-080000', '20261015-090000'], '按时间正序');
  assert.equal(await H.seedIfMissing(scanner, file), 0);
});

test('readForScan 预演模式：history 不存在时从现有 runs 内存取数，不创建文件', async () => {
  const file = path.join(DIR, 'preview', 'history.jsonl');
  const scans = [analyzed('20261015-090000'), analyzed('20261015-080000')];
  const scanner = { listRuns: async () => scans.map(s => ({ id: s.id })), loadScan: async id => scans.find(s => s.id === id) };
  const rows = await H.readForScan(scanner, { limit: 1, file, persist: false });
  assert.deepEqual(rows.map(e => e.id), ['20261015-090000'], '仍按历史时间顺序取最近记录');
  assert.equal(fs.existsSync(file), false, '预演不得创建 history.jsonl');
});
