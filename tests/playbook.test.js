'use strict';
// 优化预案的安全边界：只挑推荐项里的低风险隔离/导出；卸载、安装、清理、永久删除永远不进预案。
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const U = require('../src/util');
const A = require('../src/analysis');
const C = require('../src/actions/catalog');
const PB = require('../src/playbook');

const config = U.loadConfig();
const sample = () => JSON.parse(require('fs').readFileSync(path.join(__dirname, 'fixtures', 'scan.sample.json'), 'utf8'));
const defs = new Map(C.DEFS.map(d => [d.id, d]));

test('select：只挑推荐建议里风险 none/low、类型 quarantine/export 的可用动作', () => {
  const pb = PB.get('safe');
  const a = A.analyze(sample(), config);
  const { picks, deferred } = PB.select(pb, a, defs);
  assert.ok(picks.length > 0);
  for (const p of picks) {
    assert.ok(['none', 'low'].includes(p.risk), `${p.actionId} 风险 ${p.risk}`);
    assert.ok(['quarantine', 'export'].includes(p.kind), `${p.actionId} 类型 ${p.kind}`);
    const s = a.suggestions.find(x => x.id === p.suggestionId);
    assert.ok(s && s.recommended, `${p.actionId} 必须来自推荐项`);
  }
  const ids = picks.map(p => p.actionId);
  assert.ok(ids.includes('entry.quarantine-wrapper'));
  assert.ok(ids.includes('entry.quarantine-shadowed'));
  assert.ok(ids.includes('export.protect-list'));
  // 这些类型永远不进预案
  const forbidden = ['install', 'uninstall', 'cleanup', 'purge'];
  assert.ok(!picks.some(p => forbidden.includes(p.kind)));
  for (const id of ['entry.reinstall', 'entry.remove-duplicate', 'cache.npm-clean', 'cache.pip-purge', 'tools.install-wiztree']) {
    assert.ok(!ids.includes(id), `${id} 不能自动执行`);
  }
  assert.ok(deferred.some(d => d.actionId === 'cache.npm-clean' && /暂缓/.test(d.advice)), '缓存清理应列为暂缓并带默认建议');
  assert.ok(deferred.every(d => d.why && d.advice));
  // 打开窗口类不算优化动作，也不列为待决定
  assert.ok(![...picks, ...deferred].some(x => x.actionId.startsWith('launch.')));
});

test('select：中风险的隔离（构建目录）即使将来被推荐也不进安全预案', () => {
  const pb = PB.get('safe');
  const a = A.analyze(sample(), config);
  for (const s of a.suggestions) s.recommended = true; // 模拟所有建议都被推荐
  const { picks } = PB.select(pb, a, defs);
  assert.ok(!picks.some(p => p.actionId === 'build.quarantine' || p.actionId === 'codex.quarantine-old'));
  assert.ok(picks.every(p => ['none', 'low'].includes(p.risk)));
});

test('runPlaybook：确认短语不符时在复扫之前就拒绝', async () => {
  await assert.rejects(PB.runPlaybook('safe', { dryRun: false, confirmText: '执行' }), e => e.code === 'CONFIRM_MISMATCH');
  await assert.rejects(PB.runPlaybook('nope', { dryRun: true }), /没有这个优化预案/);
});

test('renderRecord：包含已执行、复扫核验、需要你决定（带默认建议）与回滚命令', () => {
  const md = PB.renderRecord({
    title: '安全优化', startedAt: '2026-10-15T14:26:26.000Z', beforeScanId: 'a', afterScanId: 'b',
    items: [{ actionId: 'entry.quarantine-shadowed', params: { command: 'kimi' }, label: '隔离 kimi', kind: 'quarantine', targets: ['C:/x/kimi.cmd'], failedChecks: [], status: 'succeeded', execId: 'abcdef1234567890', verify: { ok: true, checks: [] }, resultSummary: '已隔离' }],
    deferred: [{ suggestionTitle: '第一轮缓存清理', actionId: 'cache.npm-clean', label: '清理 npm', risk: 'medium', why: '风险为「medium」', advice: '暂缓：磁盘宽裕' }],
    resolved: [{ id: 'entry-shadowed-kimi', title: '被遮蔽' }], remaining: [], appeared: [{ id: 'entry-disabled-kimi', title: '已停用', expected: true }],
  }, null);
  for (const h of ['## 已执行', '## 复扫核验', '## 需要你决定', '## 回滚']) assert.ok(md.includes(h), h);
  assert.match(md, /本次隔离的预期结果：「已停用」/);
  assert.match(md, /暂缓：磁盘宽裕/);
  assert.match(md, /node src\/cli\.js rollback abcdef1234567890 --confirm "回滚 abcdef"/);
});

// ---------- runPlaybook（打桩巡检器与动作层，不碰真实系统） ----------

function fakes({ afterAgentsStatus = 'ok' } = {}) {
  const before = sample();
  before.id = '20261015-230001';
  before.finishedAt = new Date().toISOString();
  before.analysis = A.analyze(before, config);
  const after = JSON.parse(JSON.stringify(before));
  after.id = '20261015-230002';
  // 模拟隔离 kimi 后：遮蔽问题消失
  const kimi = after.sections.agents.data.cli.find(c => c.id === 'kimi');
  kimi.issues = kimi.issues.filter(i => i.code !== 'shadowed' && i.code !== 'multiple-installs');
  after.sections.agents.status = afterAgentsStatus;
  if (afterAgentsStatus !== 'ok') after.sections.agents.data = null;
  after.analysis = A.analyze(after, config);
  const scans = [before, after];
  const scanner = { runScan: async () => scans.shift() };
  const executed = [];
  const actions = {
    createPlan: async (actionId, params) => ({ planId: `p-${actionId}`, actionId, params, blocked: false, targets: [{ label: 'x', path: 'C:/x' }], prechecks: [], confirmPhrase: 'ok', summary: actionId }),
    executePlan: async planId => { executed.push(planId); return { id: `e${executed.length}aaaaaa`, status: 'succeeded', summary: 'done', verify: { ok: true, checks: [] }, undo: { renames: [{ from: 'C:/x', to: 'C:/x.disabled-by-compter-manager' }] } }; },
  };
  return { before, after, scanner, actions, executed };
}

test('runPlaybook：执行时只做预演展示过的动作，之后新出现的列入待决定', async () => {
  const f = fakes();
  const reportsDir = path.join(U.DIRS.tmp, 'test-playbook', 'reports');
  const expect = [{ actionId: 'export.protect-list', params: { scanId: f.before.id } }];
  const res = await PB.runPlaybook('safe', { confirmText: '执行安全优化', expect, scanner: f.scanner, actions: f.actions, reportsDir });
  assert.deepEqual(f.executed, ['p-export.protect-list'], '只执行预演过的那一项');
  assert.ok(res.deferred.some(d => d.suggestionTitle === '预演后新出现' && d.actionId === 'entry.quarantine-wrapper'));
  assert.ok(require('fs').existsSync(res.reportPath) && require('fs').existsSync(res.reportPath.replace(/\.md$/, '.json')));
  require('fs').rmSync(path.join(U.DIRS.tmp, 'test-playbook'), { recursive: true, force: true });
});

test('runPlaybook：执行后复扫失败时不把发现记成已消除，而是未能核验', async () => {
  const f = fakes({ afterAgentsStatus: 'error' });
  const reportsDir = path.join(U.DIRS.tmp, 'test-playbook2', 'reports');
  const res = await PB.runPlaybook('safe', { confirmText: '执行安全优化', scanner: f.scanner, actions: f.actions, reportsDir });
  assert.ok(f.executed.length > 0);
  assert.ok(!res.resolved.some(x => /^entry-/.test(x.id)), JSON.stringify(res.resolved));
  assert.ok(res.unverified.some(x => /^entry-/.test(x.id)));
  assert.ok(res.unverifiedSections.includes('agents'));
  const md = require('fs').readFileSync(res.reportPath, 'utf8');
  assert.match(md, /未能核验/);
  require('fs').rmSync(path.join(U.DIRS.tmp, 'test-playbook2'), { recursive: true, force: true });
});

test('runPlaybook：复扫成功时，隔离消除的发现记为已消除，停用提示标为预期', async () => {
  const f = fakes();
  const reportsDir = path.join(U.DIRS.tmp, 'test-playbook3', 'reports');
  const res = await PB.runPlaybook('safe', { confirmText: '执行安全优化', scanner: f.scanner, actions: f.actions, reportsDir });
  assert.ok(res.resolved.some(x => x.id === 'entry-multi-kimi'), JSON.stringify(res.resolved));
  assert.deepEqual(res.unverified, []);
  require('fs').rmSync(path.join(U.DIRS.tmp, 'test-playbook3'), { recursive: true, force: true });
});
