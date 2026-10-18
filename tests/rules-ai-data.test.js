'use strict';
// AI 数据治理规则层测试：工具根/版本根表、路径形状、拒绝表、版本比较与保留计划、留存口径。
// 全部纯函数，不访问磁盘，不读会话内容。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const AI = require('../src/rules/aiData');

const ENV = {
  USERPROFILE: 'C:\\Users\\Test',
  LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local',
  APPDATA: 'C:\\Users\\Test\\AppData\\Roaming',
  TEMP: 'C:\\Users\\Test\\AppData\\Local\\Temp',
  SystemRoot: 'C:\\Windows',
  ProgramData: 'C:\\ProgramData',
};
const U = (rel) => path.win32.join(ENV.USERPROFILE, rel);
const L = (rel) => path.win32.join(ENV.LOCALAPPDATA, rel);

test('工具数据根与版本根：21 个 presence root、5 个版本根，路径由已知目录展开', () => {
  assert.equal(AI.TOOL_ROOTS.length, 21);
  assert.equal(AI.VERSION_ROOTS.length, 5);
  assert.equal(AI.resolveRoot({ base: 'userProfile', rel: '.codex' }, ENV), U('.codex'));
  assert.equal(AI.resolveRoot({ base: 'localAppData', rel: 'devin\\cli\\_versions' }, ENV), L('devin\\cli\\_versions'));
  assert.equal(AI.resolveRoot({ base: 'localAppData', rel: 'x' }, {}), null, '基准目录未知时不猜');
  assert.equal(AI.resolveRoot({ base: 'userProfile', rel: '..\\escape' }, ENV), null, '含 .. 的路径不解析');
  const ids = AI.VERSION_ROOTS.map(r => r.id);
  assert.deepEqual(ids, ['codex-standalone', 'codex-app-server', 'claude-code', 'devin', 'cursor-agent']);
});

test('shapeOf：Codex/Claude/opencode/worktree/Ollama 的路径形状', () => {
  const rollout = U('.codex\\sessions\\2026\\10\\18\\rollout-2026-10-18T21-00-00-abc.jsonl');
  assert.equal(AI.shapeOf(rollout, ENV), 'codexRollout');
  assert.equal(AI.shapeOf(U('.codex\\archived_sessions\\x\\rollout-a.jsonl'), ENV), 'codexRollout');
  assert.equal(AI.shapeOf(U('.codex\\visualizations\\s1\\index.html'), ENV), 'codexVisualization');
  assert.equal(AI.shapeOf(U('.claude\\projects\\E--cc\\abc.jsonl'), ENV), 'claudeTranscript');
  assert.equal(AI.shapeOf(U('.claude\\file-history\\x'), ENV), 'claudeCompanion');
  assert.equal(AI.shapeOf(U('.claude\\session-env\\x'), ENV), 'claudeCompanion');
  assert.equal(AI.shapeOf(U('.local\\share\\opencode\\opencode.db'), ENV), 'sessionDatabase');
  assert.equal(AI.shapeOf(U('.claude\\worktrees\\w1'), ENV), 'worktree');
  assert.equal(AI.shapeOf(U('.codex\\worktrees\\w1'), ENV), 'worktree');
  assert.equal(AI.shapeOf(U('.ollama\\models\\manifests\\registry.ollama.ai\\library\\x\\latest'), ENV), 'ollamaManifest');
  assert.equal(AI.shapeOf(U('Documents\\notes.txt'), ENV), null);
});

test('isDenied：容器根本身、用户目录之外、密钥、skills/dev/WindowsApps、特殊文件', () => {
  const d = p => AI.isDenied(p, ENV).denied;
  assert.equal(d(U('')), true, '用户目录本身');
  assert.equal(d(U('.codex')), true);
  assert.equal(d(U('.claude\\projects')), true);
  assert.equal(d(U('.claude\\projects\\E--cc\\memory')), true);
  assert.equal(d(U('.claude.json')), true);
  assert.equal(d(U('.claude\\history.jsonl')), true);
  assert.equal(d(U('.ssh\\id_rsa')), true);
  assert.equal(d(U('Documents\\notes.txt')), false);
  assert.equal(d(U('.codex\\sessions\\a.jsonl')), false);
  assert.equal(d('C:\\Windows\\System32\\x'), true);
  assert.equal(d(U('skills\\foo')), true);
  assert.equal(d(U('dev\\foo')), true, 'Mole AIPathPolicy 拒绝 dev 段');
  assert.equal(d(U('AppData\\Local\\Packages\\X\\WindowsApps\\y')), true);
});

test('accepts：按 Mole AIPathPolicy 的顺序拒绝，未知事实不拒绝', () => {
  const rollout = U('.codex\\sessions\\2026\\10\\18\\rollout-a.jsonl');
  assert.equal(AI.accepts(rollout, { env: ENV, kind: 'codex-rollout' }).allow, true);
  assert.equal(AI.accepts(rollout, { env: ENV, kind: 'claude-transcript' }).code, 'not an AI shape');
  assert.equal(AI.accepts(rollout, { env: ENV, kind: 'codex-rollout', isRedirected: true }).code, 'redirected');
  assert.equal(AI.accepts(rollout, { env: ENV, kind: 'codex-rollout', driveKind: 'network' }).code, 'not a local fixed drive');
  assert.equal(AI.accepts(rollout, { env: ENV, kind: 'codex-rollout', driveKind: 1 }).allow, true);
  assert.equal(AI.accepts(rollout, { env: ENV, kind: 'codex-rollout', syncRoots: ['C:\\Users\\Test\\OneDrive'] }).allow, true,
    '不在同步根内');
  assert.equal(AI.accepts(U('.claude\\\\projects\\\\OneDrive\\\\x.jsonl'), { env: ENV, kind: 'claude-transcript', syncRoots: [U('.claude\\\\projects\\\\OneDrive')] }).code, 'cloud sync root');
  assert.equal(AI.accepts(rollout, { env: ENV, kind: 'codex-rollout', cloudPlaceholder: true }).code, 'cloud placeholder');
  assert.equal(AI.accepts(rollout, { env: ENV, kind: 'codex-rollout', cloudPlaceholder: false }).allow, true);
  assert.equal(AI.accepts(rollout, { env: ENV, kind: 'codex-rollout', cloudPlaceholder: null }).allow, true, '未知不拒绝');
  assert.equal(AI.accepts('not-a-path', { env: ENV, kind: 'codex-rollout' }).code, 'unsupported path form');
  assert.equal(AI.accepts(U('.codex\\sessions\\rollout-a.jsonl'), { env: ENV, kind: 'cache-rule' }).allow, false,
    'cache-rule 走 PathGuard 的四根，不在四根就拒');
});

test('版本目录：候选名、载荷名、比较与保留计划', () => {
  assert.equal(AI.isVersionCandidate('0.162.1-x86_64-pc-windows-msvc'), true);
  assert.equal(AI.isVersionCandidate('.hidden'), false);
  assert.equal(AI.isVersionCandidate('current'), false);
  assert.equal(AI.isVersionCandidate(''), false);
  assert.equal(AI.isVersionPayloadName('0.162.1-x86_64-pc-windows-msvc'), true);
  assert.equal(AI.isVersionPayloadName('0.162.1.tmp'), false);
  assert.equal(AI.isVersionPayloadName('0.162.1.json'), false);
  assert.equal(AI.isVersionPayloadName('weird'), false);

  assert.ok(AI.compareVersionNames('0.9.0-x', '0.10.0-x') < 0);
  assert.ok(AI.compareVersionNames('1.2.0-alpha.1', '1.2.0') < 0);
  assert.equal(AI.compareVersionNames('1.2.0', '1.2.0'), 0);
  assert.ok(AI.compareVersionNames('2026.09.02-c22c1a3', '2026.09.01-a') > 0);

  const plan = AI.planKeep(['0.1.0', '0.2.0', '0.3.0', '0.4.0', 'weird'], '0.3.0', 2);
  const by = Object.fromEntries(plan.map(p => [p.name, p]));
  assert.equal(by['0.3.0'].isCurrent, true);
  assert.equal(by['0.3.0'].keep, true);
  assert.equal(by['0.2.0'].keep, true, 'current 之前保留上一版');
  assert.equal(by['0.1.0'].keep, false);
  assert.equal(by['0.4.0'].keep, true, '比 current 新的版本可能是待切换更新');
  assert.equal(by.weird.keep, true, '认不出版本号的目录不建议删');
  assert.equal(plan.filter(p => p.isCurrent).length, 1);

  const noCur = AI.planKeep(['1.0.0', '1.2.0', '1.10.0'], null, 2);
  assert.deepEqual(noCur.filter(p => p.keep).map(p => p.name), ['1.2.0', '1.10.0']);
  assert.equal(noCur.some(p => p.isCurrent), false, 'current 未知时不伪造');
});

test('启动脚本与留存：只读正则、默认 120/90 天、非法时间未知', () => {
  assert.deepEqual(AI.parseLauncherScript('$p = Join-Path $root "versions\\2026.09.02-c22c1a3\\cursor-agent.exe"'),
    ['2026.09.02-c22c1a3']);
  assert.deepEqual(AI.parseLauncherScript('Write-Host hello'), []);
  assert.equal(AI.retentionFor('codex', {}), 120);
  assert.equal(AI.retentionFor('claude', {}), 90);
  assert.equal(AI.retentionFor('unknown', {}), 90);
  assert.equal(AI.retentionFor('codex', { ai: { retentionDays: { codex: 15 } } }), 15);
  assert.equal(AI.retentionFor('codex', { ai: { retentionDays: { codex: -1 } } }), 120, '非法值回退默认');
  const now = Date.UTC(2026, 9, 18);
  assert.equal(AI.ageDays(now - 100 * 86400000, now), 100);
  assert.equal(AI.ageDays(null, now), null);
  assert.equal(AI.isStale(now - 100 * 86400000, 90, now), true);
  assert.equal(AI.isStale(now - 89 * 86400000, 90, now), false);
  assert.equal(AI.isStale(null, 90, now), false, '时间未知不判定为超龄');
  assert.equal(AI.versionNameFromPath(U('.codex\\packages\\standalone\\releases\\1.2.3'), U('.codex\\packages\\standalone\\releases')), '1.2.3');
  assert.equal(AI.versionNameFromPath(U('.codex\\packages\\standalone\\current\\1.2.3'), U('.codex\\packages\\standalone\\releases')), null);
});
