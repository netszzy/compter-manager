'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../src/governance/ledger');
const K = require('../src/rules/findingKeys');

const NOW = Date.parse('2026-10-19T02:00:00.000Z');
const CONFIG = { ledger: { acceptedReviewDays: { high: 30, medium: 90, low: 365, info: 365 }, maxPathsSample: 20 } };
const finding = (id, paths, severity = 'high', section = 'git') => ({
  id, severity, category: 'data-risk', section, title: `finding ${id}`, detail: '', paths,
});
const mkScan = (id, findings, sections = {}) => ({
  id, aborted: false, finishedAt: '2026-10-19T02:00:00.000Z',
  sections: { git: { status: 'ok', freshness: 'measured', ...(sections.git || {}) }, ...sections },
  analysis: { findings, error: null },
});
const f1 = finding('f1', ['C:\\Work\\A\\']);
const f2 = finding('f2', ['C:\\Work\\B'], 'medium');

test('发现身份稳定，路径大小写/斜杠/尾分隔符不影响摘要', () => {
  assert.equal(K.findingKey(f1), 'git:f1');
  assert.equal(K.normalizePath('C:\\Work\\A\\'), 'c:\\work\\a');
  assert.equal(K.pathDigest(['c:\\work\\a']), K.pathDigest(['C:/Work/A/']));
  const a = K.pathSummary(finding('x', ['C:\\Work\\A\\', 'c:/work/a']));
  assert.equal(a.pathCount, 1);
  assert.equal(a.pathsSample.length, 1);
});

test('首次全部 new；同一发现下一次巡检自动转 known，新增数为 0', () => {
  const a = L.applyScan(L.emptyLedger(), mkScan('20261019-000001', [f1, f2]), { now: NOW });
  assert.deepEqual([a.summary.counts.new, a.summary.counts.known, a.added], [2, 0, 2]);
  const b = L.applyScan(a.ledger, mkScan('20261019-000002', [f1, f2]), { now: NOW + 60000 });
  assert.deepEqual([b.summary.counts.new, b.summary.counts.known, b.added], [0, 2, 0]);
  assert.equal(b.ledger.entries['git:f1'].firstSeenScanId, '20261019-000001');
  assert.equal(b.ledger.entries['git:f1'].lastSeenScanId, '20261019-000002');
});

test('实测区块里消失才 resolved；复用/跳过/部分完成不把未知当已解决', () => {
  const a = L.applyScan(L.emptyLedger(), mkScan('20261019-000001', [f1, f2]), { now: NOW });
  const gone = L.applyScan(a.ledger, mkScan('20261019-000002', [f1]), { now: NOW + 60000 });
  assert.equal(gone.ledger.entries['git:f2'].status, 'resolved');
  assert.equal(gone.resolved, 1);

  const reused = L.applyScan(a.ledger, mkScan('20261019-000003', [f1], { git: { freshness: 'user-reuse', reusedFrom: '20261019-000001' } }), { now: NOW + 120000 });
  assert.notEqual(reused.ledger.entries['git:f2'].status, 'resolved');
  assert.equal(reused.ledger.entries['git:f2'].lastNotMeasuredScanId, '20261019-000003');
  assert.equal(reused.resolved, 0);

  const partial = L.applyScan(a.ledger, mkScan('20261019-000004', [f1], { git: { status: 'partial' } }), { now: NOW + 180000 });
  assert.notEqual(partial.ledger.entries['git:f2'].status, 'resolved');
  assert.equal(partial.resolved, 0);
});

test('已解决后再次出现转 reopened；路径范围变化把 known/accepted 标为 needsReview', () => {
  const a = L.applyScan(L.emptyLedger(), mkScan('20261019-000001', [f1, f2]), { now: NOW });
  const gone = L.applyScan(a.ledger, mkScan('20261019-000002', [f1]), { now: NOW + 60000 });
  const back = L.applyScan(gone.ledger, mkScan('20261019-000003', [f1, f2]), { now: NOW + 120000 });
  assert.equal(back.ledger.entries['git:f2'].status, 'reopened');
  assert.equal(back.ledger.entries['git:f2'].needsReview, true);

  const accepted = L.applyDecision(back.ledger, 'git:f1', { status: 'accepted', reason: '已知', reviewAt: '2026-11-01' }, { now: NOW + 180000, config: CONFIG });
  const changed = L.applyScan(accepted.ledger, mkScan('20261019-000004', [finding('f1', ['C:\\Work\\A', 'C:\\Work\\New']) , f2]), { now: NOW + 240000 });
  assert.equal(changed.ledger.entries['git:f1'].status, 'accepted');
  assert.equal(changed.ledger.entries['git:f1'].needsReview, true);
});

test('接受必须有原因和复核日期；高风险最远 30 天；仍存在的发现不能手工标已解决', () => {
  const a = L.applyScan(L.emptyLedger(), mkScan('20261019-000001', [f1, f2]), { now: NOW });
  const key = 'git:f1';
  assert.throws(() => L.applyDecision(a.ledger, key, { status: 'accepted', reviewAt: '2026-11-01' }, { now: NOW, config: CONFIG }), e => e.code === 'LEDGER_REASON_REQUIRED');
  assert.throws(() => L.applyDecision(a.ledger, key, { status: 'accepted', reason: 'x', reviewAt: '2026-12-31' }, { now: NOW, config: CONFIG }), e => e.code === 'REVIEW_TOO_FAR');
  assert.throws(() => L.applyDecision(a.ledger, key, { status: 'resolved' }, { now: NOW, config: CONFIG, scan: mkScan('20261019-000001', [f1, f2]) }), e => e.code === 'LEDGER_STILL_PRESENT');
  const ok = L.applyDecision(a.ledger, key, { status: 'accepted', reason: '常驻工作区', reviewAt: '2026-11-01' }, { now: NOW, config: CONFIG });
  assert.equal(ok.entry.status, 'accepted');
  assert.equal(ok.summary.acceptedHigh, 1);
  const known = L.applyDecision(ok.ledger, key, { status: 'known' }, { now: NOW + 1000, config: CONFIG });
  assert.equal(known.entry.reviewAt, null);
});

test('复核到期后 overlay 给出 reviewDue，接受项仍在；初始化只把 new/reopened 转 known，不覆盖 accepted', () => {
  const a = L.applyScan(L.emptyLedger(), mkScan('20261019-000001', [f1, f2]), { now: NOW });
  const accepted = L.applyDecision(a.ledger, 'git:f1', { status: 'accepted', reason: '已知', reviewAt: '2026-10-20' }, { now: NOW, config: CONFIG });
  const view = L.overlay(mkScan('20261019-000002', [f1, f2]), accepted.ledger, { now: NOW + 2 * 86400000 });
  const item = view.findings.find(f => f.key === 'git:f1');
  assert.equal(item.lifecycle.status, 'accepted');
  assert.equal(item.lifecycle.reviewDue, true);
  assert.equal(view.summary.reviewDue, 1);

  const init = L.initFromScan(mkScan('20261019-000003', [f1, f2]), a.ledger, { now: NOW + 3 * 86400000 });
  assert.equal(init.ledger.entries['git:f2'].status, 'known');
  const init2 = L.initFromScan(mkScan('20261019-000003', [f1, f2]), accepted.ledger, { now: NOW + 3 * 86400000 });
  assert.equal(init2.ledger.entries['git:f1'].status, 'accepted');
});

test('overlay 不修改 scan，也不改分析结论（I5 的结构性保证）', () => {
  const scan = mkScan('20261019-000001', [f1, f2]);
  const before = JSON.stringify(scan);
  const emptyView = L.overlay(scan, L.emptyLedger(), { now: NOW });
  assert.equal(emptyView.summary.counts.new, 2, '旧巡检尚未写台账时也要把当前发现算作 new');
  const a = L.applyScan(L.emptyLedger(), scan, { now: NOW });
  const view = L.overlay(scan, a.ledger, { now: NOW });
  assert.equal(JSON.stringify(scan), before);
  assert.equal(view.findings.length, 2);
  assert.equal(view.findings[0].lifecycle.status, 'new');
});

test('git 发现被拒绝访问时，消失的发现不标为已解决', () => {
  const a = L.applyScan(L.emptyLedger(), mkScan('20261019-000001', [f1, f2]), { now: NOW });
  const denied = L.applyScan(a.ledger,
    mkScan('20261019-000002', [f1], { git: { data: { discovery: { truncated: false, denied: 1 } } } }),
    { now: NOW + 60000 });
  assert.notEqual(denied.ledger.entries['git:f2'].status, 'resolved');
  assert.equal(denied.resolved, 0);
  assert.equal(denied.ledger.entries['git:f2'].lastNotMeasuredScanId, '20261019-000002');
});
