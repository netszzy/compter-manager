'use strict';
// playbook 是安全级自动修复的兼容入口；筛选规则必须与 fix:safe 保持一致。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const U = require('../src/util');
const A = require('../src/analysis');
const C = require('../src/actions/catalog');
const F = require('../src/autofix');
const PB = require('../src/playbook');

const config = U.loadConfig();
const sample = () => JSON.parse(require('fs').readFileSync(path.join(__dirname, 'fixtures', 'scan.sample.json'), 'utf8'));
const defs = new Map(C.DEFS.map(d => [d.id, d]));
const keySet = picks => picks.map(x => `${x.actionId}:${U.stableStringify(x.params || {})}`).sort();

test('safe 元数据声明 fix:safe 别名、两种确认短语和相同的挑选结果', () => {
  const listed = PB.list().find(x => x.id === 'safe');
  assert.deepEqual(listed.acceptPhrases, ['执行安全优化', '执行安全修复']);
  assert.equal(listed.aliasOf, 'fix:safe');
  assert.equal(listed.confirmPhrase, '执行安全优化');
  assert.equal(PB.confirmAccepted('执行安全优化'), true);
  assert.equal(PB.confirmAccepted('执行安全修复'), true);
  assert.equal(PB.confirmAccepted('执行'), false);

  const analysis = A.analyze(sample(), config);
  const playbook = PB.select(PB.get('safe'), analysis, defs);
  const fix = F.select('safe', analysis, defs);
  assert.deepEqual(keySet(playbook.picks), keySet(fix.picks));
  assert.ok(!keySet(playbook.picks).some(x => x.startsWith('pane.trial-checklist:')));
});

test('runPlaybook 两句确认都只委派到 runFix(safe)，不匹配时在调用前拒绝', async () => {
  const calls = [];
  const fix = {
    CONFIRM: F.CONFIRM,
    async runFix(level, options) {
      calls.push({ level, options });
      return { kind: 'fix', level, dryRun: options.dryRun, confirmPhrase: options.confirmText };
    },
  };
  for (const phrase of PB.ACCEPT) {
    const result = await PB.runPlaybook('safe', { dryRun: false, confirmText: phrase, fix });
    assert.deepEqual(result, { kind: 'fix', level: 'safe', dryRun: false, confirmPhrase: F.CONFIRM.safe });
  }
  assert.deepEqual(calls.map(c => c.level), ['safe', 'safe']);
  assert.ok(calls.every(c => c.options.confirmText === F.CONFIRM.safe));
  await assert.rejects(PB.runPlaybook('safe', { dryRun: false, confirmText: '执行', fix }), e => e.code === 'CONFIRM_MISMATCH');
  await assert.rejects(PB.runPlaybook('missing', { dryRun: true, fix }), /没有这个优化预案/);
  assert.equal(calls.length, 2, '确认不匹配及未知 ID 都不会调用 fix');
});
