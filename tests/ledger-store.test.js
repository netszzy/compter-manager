'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, '.tmp', `ledger-store-${process.pid}-${Date.now()}`);
fs.mkdirSync(DATA, { recursive: true });
process.env.CM_DATA_DIR = DATA;

const store = require('../src/ledgerStore');

const NOW = '2026-10-19T02:00:00.000Z';
const config = { ledger: { enabled: true, acceptedReviewDays: { high: 30, medium: 90, low: 365, info: 365 }, maxPathsSample: 20 } };
const finding = (id, paths, severity = 'high') => ({ id, severity, category: 'data-risk', section: 'git', title: `finding ${id}`, detail: '', paths });
const scan = (id, findings) => ({
  id, aborted: false, finishedAt: NOW,
  sections: { git: { status: 'ok', freshness: 'measured' } },
  analysis: { findings, error: null },
});

test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));

test('台账落盘：首次新增、读取视图、接受决策写审计日志、锁已释放', async () => {
  const s = scan('20261019-000001', [finding('f1', ['C:\\Work\\A'])]);
  const r = await store.applyScan(s, config);
  assert.equal(r.summary.counts.new, 1);
  assert.ok(fs.existsSync(store.FILE()));
  const v = await store.view(s, config);
  assert.equal(v.findings.length, 1);
  assert.equal(v.findings[0].lifecycle.status, 'new');
  assert.equal(v.recovered, false);

  const d = await store.decide('git:f1', { status: 'accepted', reason: '常驻工作区', reviewAt: '2026-11-01' }, { scan: s, config });
  assert.equal(d.entry.status, 'accepted');
  const log = fs.readFileSync(store.LOG(), 'utf8').trim().split(/\r?\n/);
  assert.equal(log.length, 1);
  assert.match(log[0], /"action":"decision"/);
  assert.equal(fs.existsSync(store.LOCK()), false, '锁必须释放');
});

test('初始化必须逐字确认；有效初始化把当前发现标为 known', async () => {
  const s = scan('20261019-000002', [finding('f9', ['C:\\Work\\A']), finding('f10', ['C:\\Work\\B'], 'medium')]);
  await assert.rejects(() => store.init(s, { config, confirmText: '随便' }), e => e.code === 'CONFIRM_MISMATCH');
  const r = await store.init(s, { config, confirmText: store.LEDGER_INIT_CONFIRM });
  assert.equal(r.summary.counts.known, 2);
  assert.equal(r.summary.counts.new, 0);
});

test('损坏的 ledger.json 会备份并以空台账恢复，不静默丢原文件', async () => {
  fs.writeFileSync(store.FILE(), '{not json', 'utf8');
  const s = scan('20261019-000003', [finding('f3', ['C:\\Work\\C'])]);
  const v = await store.view(s, config);
  assert.equal(v.recovered, true);
  assert.equal(v.findings[0].lifecycle.status, 'new');
  const backups = fs.readdirSync(path.dirname(store.FILE())).filter(n => n.startsWith('ledger.corrupt-'));
  assert.ok(backups.length >= 1, '应保留损坏副本');
  const r = await store.applyScan(s, config);
  assert.equal(r.summary.counts.new, 1);
});
