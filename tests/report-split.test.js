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

test('摘要与交接 JSON 带仓库级/空间目标级变化，并保持路径上限', () => {
  const repo = path => ({ path, dirty: true, branch: 'main', trackedChanges: 1, untrackedEntries: 0, conflicts: 0, stashCount: 0, statusOk: true });
  const diff = {
    from: '20261018-000001', to: '20261019-000001',
    findings: { added: [], removed: [], changed: [], notMeasured: [] },
    metrics: { volumes: [], cleanup: { A: { delta: 0 }, B: { delta: 0 } }, git: { comparable: true, dirtyRepos: { delta: 1 } } },
    repos: {
      comparable: true,
      counts: { added: 1, removed: 1, changed: 1, dirtyAdded: 1, dirtyRemoved: 0, discoveredDirty: 0, removedDirty: 0, statusUnknown: 0, notMeasuredAdded: 0, notMeasuredRemoved: 0 },
      added: [], removed: [], unknown: [],
      changed: [{ path: 'C:\\repo\\new-dirty', changes: ['dirty'], before: repo('C:\\repo\\new-dirty'), after: repo('C:\\repo\\new-dirty') }],
      truncated: false,
    },
    spaceTargets: {
      comparable: true,
      counts: { added: 0, removed: 0, changed: 1, grew: 1, shrank: 0, unknown: 0 },
      targets: [{ id: 'npm-cache', label: 'npm 缓存', before: 100, after: 200, delta: 100 }],
      added: [], removed: [], truncated: false,
    },
    limits: [],
  };
  const md = R.renderSummary(scan, config, { diff });
  assert.match(md, /新增变脏仓库 1/);
  assert.match(md, /新增变脏：.*new-dirty/);
  assert.match(md, /空间目标 npm 缓存 \+100 B/);
  const json = R.renderHandoffJson(scan, config, { diff });
  assert.deepEqual(json.diff.repos.dirtyAdded, ['C:\\repo\\new-dirty']);
  assert.deepEqual(json.diff.spaceTargets.changed, [{ id: 'npm-cache', label: 'npm 缓存', delta: 100 }]);
  assert.equal(json.diff.spaceTargets.counts.grew, 1);
});
