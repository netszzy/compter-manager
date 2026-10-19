'use strict';
// 本地服务的治理台账 API：读视图、初始化、接受决策、校验失败。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = 18998;
const DATA_DIR = path.join(ROOT, '.tmp', 'test-server-ledger', `run-${process.pid}`);
const SCAN_ID = '20261019-000001';

function request({ method = 'GET', urlPath = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, method, path: urlPath, headers: { host: `127.0.0.1:${PORT}`, ...headers } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.end(body); else req.end();
  });
}

const TEST_FINDING = { id: 'test-finding', severity: 'high', category: 'data-risk', section: 'system',
  title: '测试发现', detail: '', paths: ['C:\\Work\\Test'] };

function writeScan(id = SCAN_ID, findings = [TEST_FINDING], day = '19') {
  const scan = {
    schema: 2, id, toolVersion: '4.0.0',
    startedAt: `2026-10-${day}T01:00:00.000Z`, finishedAt: `2026-10-${day}T01:01:00.000Z`, durationMs: 60000,
    host: { computerName: 'TEST', user: 'tester' }, options: { phases: ['system'], trigger: 'ui' }, aborted: false,
    sections: { system: { status: 'ok', data: { volumes: [] }, evidence: [], limits: [], errors: [], freshness: 'measured' } },
    analysis: {
      generatedAt: `2026-10-${day}T01:01:00.000Z`, engineVersion: '4.0.0', headline: '测试巡检',
      counts: { findingsHigh: findings.length, findingsMedium: 0, dirtyRepos: 0, brokenEntries: 0, tierABytes: 0, tierBBytes: 0 },
      conclusions: [], findings,
      cleanup: { tiers: [] }, suggestions: [], keep: [], backupIdentity: { groups: [], note: '' }, trend: [], coverage: [],
    },
  };
  const dir = path.join(DATA_DIR, 'runs', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'scan.json'), JSON.stringify(scan), 'utf8');
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({
    id, startedAt: scan.startedAt, finishedAt: scan.finishedAt, durationMs: scan.durationMs,
    aborted: false, trigger: 'ui', phases: { system: 'ok' }, headline: scan.analysis.headline, counts: scan.analysis.counts,
  }), 'utf8');
}

let child;
let token;
const authed = (method, urlPath, body) => request({
  method, urlPath,
  headers: { 'x-cm-token': token, ...(body ? { 'content-type': 'application/json' } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});

test.before(async () => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  writeScan();
  child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), '--port', String(PORT)], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CM_DATA_DIR: DATA_DIR, CM_NO_SERVER_INFO: '1' },
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start')), 15000);
    child.stdout.on('data', d => { if (String(d).includes('READY')) { clearTimeout(timer); resolve(); } });
    child.on('exit', code => { clearTimeout(timer); reject(new Error(`server exited ${code}`)); });
  });
  const page = await request({ urlPath: '/' });
  token = (page.text.match(/name="cm-token" content="([a-f0-9]+)"/) || [])[1];
});

test.after(async () => {
  if (child) {
    child.kill();
    await new Promise(resolve => child.once('exit', resolve));
  }
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test('台账 API：新发现、初始化、接受与校验', async () => {
  const unauth = await request({ urlPath: '/api/ledger' });
  assert.equal(unauth.status, 401);

  const first = await authed('GET', '/api/ledger');
  assert.equal(first.status, 200);
  const view = JSON.parse(first.text);
  assert.equal(view.scanId, SCAN_ID);
  assert.equal(view.summary.counts.new, 1);
  assert.equal(view.findings[0].key, 'system:test-finding');
  assert.equal(view.findings[0].lifecycle.status, 'new');

  const noConfirm = await authed('POST', '/api/ledger/init', { confirmText: '随便' });
  assert.equal(noConfirm.status, 400);
  const init = await authed('POST', '/api/ledger/init', { confirmText: '初始化巡检台账' });
  assert.equal(init.status, 200);
  assert.equal(JSON.parse(init.text).summary.counts.known, 1);

  const accepted = await authed('POST', '/api/ledger/decision', { key: 'system:test-finding', status: 'accepted', reason: '测试接受', reviewAt: '2026-11-01' });
  assert.equal(accepted.status, 200);
  assert.equal(JSON.parse(accepted.text).summary.acceptedHigh, 1);

  const badDate = await authed('POST', '/api/ledger/decision', { key: 'system:test-finding', status: 'accepted', reason: 'x', reviewAt: '2026-12-31' });
  assert.equal(badDate.status, 400);
  assert.match(JSON.parse(badDate.text).error, /最远/);

  const missing = await authed('POST', '/api/ledger/decision', { key: 'system:nope', status: 'known' });
  assert.equal(missing.status, 400);
  assert.match(JSON.parse(missing.text).error, /没有这个发现/);

  // 报告分层端点：旧巡检没有落盘文件时按纯函数生成摘要/证据/交接 JSON。
  const reportMd = await authed('GET', `/api/scans/${SCAN_ID}/report.md`);
  assert.equal(reportMd.status, 200);
  assert.match(reportMd.text, /结论与治理摘要/);
  assert.doesNotMatch(reportMd.text, /## 九、证据与未验证范围/);
  const evidenceMd = await authed('GET', `/api/scans/${SCAN_ID}/evidence.md`);
  assert.equal(evidenceMd.status, 200);
  assert.match(evidenceMd.text, /## 九、证据与未验证范围/);
  const handoffJson = await authed('GET', `/api/scans/${SCAN_ID}/handoff.json`);
  assert.equal(handoffJson.status, 200);
  assert.equal(JSON.parse(handoffJson.text).schema, 1);

  // 第二条巡检：新增一个发现；默认 diff 应以上一条为源。
  writeScan('20261019-000002', [TEST_FINDING, { ...TEST_FINDING, id: 'new-finding', title: '新发现' }], '20');
  const diff = await authed('GET', '/api/diff');
  assert.equal(diff.status, 200);
  const d = JSON.parse(diff.text);
  assert.equal(d.from, SCAN_ID);
  assert.equal(d.to, '20261019-000002');
  assert.deepEqual(d.findings.added.map(x => x.key), ['system:new-finding']);

  const setBase = await authed('POST', '/api/baseline', { scanId: SCAN_ID, label: '测试基线' });
  assert.equal(setBase.status, 200);
  const gotBase = await authed('GET', '/api/baseline');
  assert.equal(JSON.parse(gotBase.text).scanId, SCAN_ID);
  assert.equal(JSON.parse(gotBase.text).available, true);
  const cleared = await authed('DELETE', '/api/baseline');
  assert.equal(cleared.status, 200);
  assert.equal(await authed('GET', '/api/baseline').then(r => JSON.parse(r.text)), null);
});
