'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const U = require('../src/util');
const R = require('../src/report');

const scan = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'scan.sample.json'), 'utf8'));
const config = U.loadConfig();

test('摘要报告 ≤20KB，包含治理/变化/先做/证据入口，不重复完整章节', () => {
  const md = R.renderSummary(scan, config, {
    governance: { updatedAt: '2026-10-19T00:00:00Z', summary: { counts: { new: 2, known: 3, planned: 1, accepted: 1, resolved: 1, reopened: 0 }, acceptedHigh: 1, acceptedHighReviewAt: '2026-11-01', reviewDue: 0, needsReview: 1 }, findings: [], resolved: [] },
    diff: { from: '20261018-000001', to: '20261019-000001', findings: { added: [], removed: [], changed: [], notMeasured: [] }, metrics: { volumes: [], cleanup: { A: { delta: 0 }, B: { delta: 0 } }, git: { comparable: true, dirtyRepos: { delta: 0 } } }, limits: [] },
  });
  assert.match(md, /## 一、结论与治理摘要/);
  assert.match(md, /## 二、与上次相比/);
  assert.match(md, /## 三、先做/);
  assert.match(md, /## 六、证据/);
  assert.match(md, /evidence\.md/);
  assert.ok(Buffer.byteLength(md, 'utf8') <= 20 * 1024, `摘要 ${Buffer.byteLength(md, 'utf8')} 字节超过 20KB`);
  assert.doesNotMatch(md, /## 五、项目、Git 与 Worktree/);
});

test('证据全文仍保留九章；交接 JSON 稳定、可序列化、路径有上限', () => {
  const evidence = R.renderEvidence(scan, config);
  assert.match(evidence, /## 一、结论先看/);
  assert.match(evidence, /## 九、证据与未验证范围/);
  const json = R.renderHandoffJson(scan, config, {
    governance: { updatedAt: '2026-10-19T00:00:00Z', summary: { counts: { new: 1 } }, findings: [], resolved: [] },
    baseline: { scanId: '20261018-000001', label: '正常状态' },
  });
  assert.equal(json.schema, 1);
  assert.equal(json.scanId, scan.id);
  assert.ok(Array.isArray(json.findings));
  assert.ok(Array.isArray(json.suggestions));
  assert.equal(json.baseline.scanId, '20261018-000001');
  for (const f of json.findings) assert.ok((f.paths || []).length <= 20);
  const text = JSON.stringify(json, null, 2);
  assert.doesNotThrow(() => JSON.parse(text));
});
