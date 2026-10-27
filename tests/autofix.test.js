'use strict';
// 自动修复（2.0）：级别硬规则、按级别挑选、回归判断、执行→复扫→自愈闭环。全部用假的 scanner / actions，不碰真实文件。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const U = require('../src/util');
const A = require('../src/analysis');
const F = require('../src/autofix');
const C = require('../src/actions/catalog');

const config = U.loadConfig();
const DEFS = new Map(C.DEFS.map(d => [d.id, d]));
const REPORTS = path.join(U.DIRS.tmp, 'test-autofix', `run-${process.pid}-${U.randomId(3)}`);
test.after(() => fs.rmSync(REPORTS, { recursive: true, force: true }));
const sample = () => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'scan.sample.json'), 'utf8'));

test('levelOf：卸载/安装/清理/永久删除/改 PATH 永远逐项确认，代码硬规则优先于登记表', () => {
  for (const d of C.DEFS) {
    const lv = F.levelOf(d);
    if (F.MANUAL_KINDS.has(d.kind) || d.risk === 'high') assert.equal(lv.level, 'manual', d.id);
    if (lv.level !== 'manual') {
      assert.ok(['quarantine', 'export'].includes(d.kind), `${d.id} 只有隔离/导出能进自动批次`);
      if (d.kind === 'quarantine') assert.equal(typeof d.rollback, 'function', `${d.id} 必须能回滚`);
    }
  }
  const expect = {
    'export.protect-list': 'safe', 'export.report': 'safe', 'entry.quarantine-wrapper': 'safe', 'entry.quarantine-shadowed': 'safe',
    'build.quarantine': 'standard', 'codex.quarantine-old': 'standard', 'git.quarantine-marker': 'standard',
    'entry.reinstall': 'manual', 'entry.remove-duplicate': 'manual', 'cache.npm-clean': 'manual', 'cache.pnpm-prune': 'manual',
    'quarantine.purge': 'manual', 'path.user-clean': 'manual', 'tools.install-wiztree': 'manual',
  };
  for (const [id, lv] of Object.entries(expect)) assert.equal(F.levelOf(DEFS.get(id)).level, lv, id);
  // 即使动作定义上的 autofix 被改成 safe（绕过元数据表自检），卸载/清理/改 PATH/永久删除也不会进自动批次
  for (const id of ['cache.npm-clean', 'entry.remove-duplicate', 'path.user-clean', 'quarantine.purge']) {
    const tampered = { ...DEFS.get(id), autofix: { level: 'safe', why: 'tampered', rollback: 'x', rescan: [] } };
    assert.equal(F.levelOf(tampered).level, 'manual', id);
  }
  assert.equal(F.levelOf({ id: 'x.fake', kind: 'quarantine', risk: 'low', rollback() {} }).level, 'manual', '未登记的动作逐项确认');
  assert.equal(F.levelOf(null).level, 'manual');
  assert.equal(F.levelOf({ ...DEFS.get('build.quarantine'), rollback: undefined }).level, 'manual', '不能回滚的隔离不进自动批次');
  for (const row of F.policyTable(C.DEFS)) assert.ok(row.why && row.rollback && !row.rollback.includes('—'), row.actionId);
});

test('select：safe 只收推荐建议里的 safe 级；standard 加入隔离无效 .git 标记；manual 永远在「需要你决定」', () => {
  const an = A.analyze(sample(), config);
  const off = F.select('off', an, DEFS);
  assert.equal(off.picks.length, 0);
  const safe = F.select('safe', an, DEFS);
  assert.ok(safe.picks.length > 0);
  assert.ok(safe.picks.every(p => p.level === 'safe'));
  const std = F.select('standard', an, DEFS);
  const markers = std.picks.filter(p => p.actionId === 'git.quarantine-marker').map(p => p.params.path);
  assert.deepEqual(markers, sample().sections.git.data.invalidMarkers.map(m => m.path));
  assert.ok(std.picks.every(p => ['safe', 'standard'].includes(p.level)));
  for (const lv of ['safe', 'standard']) {
    const s = F.select(lv, an, DEFS);
    assert.ok(s.picks.every(p => F.levelOf(DEFS.get(p.actionId)).level !== 'manual'), lv);
    assert.ok(s.deferred.filter(d => d.level === 'manual').every(d => /^逐项确认|^暂不可用/.test(d.why)), lv);
  }
  assert.ok(std.deferred.some(d => d.actionId === 'entry.remove-duplicate'));
  assert.ok(std.deferred.some(d => d.actionId === 'cache.npm-clean'));
  const keys = x => x.map(p => `${p.actionId}:${JSON.stringify(p.params)}`);
  assert.ok(keys(safe.picks).every(k => keys(std.picks).includes(k)), 'standard 包含 safe');
});

test('regressions：新出现/升级/新增对象算回归；改名后的预期路径、已停用包装器提示、info 不算', () => {
  const mk = findings => ({ analysis: { findings } });
  const before = mk([{ id: 'dirty-repos', section: 'git', severity: 'low', paths: ['E:\\a'] }]);
  assert.deepEqual(F.regressions(before, mk([{ id: 'dirty-repos', section: 'git', severity: 'low', paths: ['E:\\a'] }]), ['git']), []);
  assert.equal(F.regressions(before, mk([{ id: 'dirty-repos', section: 'git', severity: 'medium', paths: ['E:\\a'], title: 't' }]), ['git'])[0].why, '级别从 low 升到 medium');
  assert.match(F.regressions(before, mk([{ id: 'dirty-repos', section: 'git', severity: 'low', paths: ['E:\\a', 'E:\\b'], title: 't' }]), ['git'])[0].why, /新增对象：E:\\b/);
  assert.equal(F.regressions(before, mk([{ id: 'x-new', section: 'git', severity: 'low', paths: [], title: 't' }]), ['git'])[0].why, '新出现');
  assert.deepEqual(F.regressions(before, mk([{ id: 'x-new', section: 'git', severity: 'info', paths: [] }]), ['git']), []);
  assert.deepEqual(F.regressions(before, mk([{ id: 'x-new', section: 'space', severity: 'high', paths: [] }]), ['git']), [], '只看复扫的区块');
  assert.deepEqual(F.regressions(before, mk([{ id: 'x-moved', section: 'git', severity: 'low', paths: ['E:\\p\\.git.cm-quarantine-1'] }]), ['git'], { paths: ['E:\\p\\.git.cm-quarantine-1'] }), []);
  assert.deepEqual(F.regressions(mk([]), mk([{ id: 'entry-disabled-gemini', section: 'agents', severity: 'low', paths: ['X'] }]), ['agents'], { commands: ['gemini'] }), []);
});

// ---------- runFix 闭环（假 scanner / actions） ----------

function fakeAnalysis(actions, findings = []) {
  return { suggestions: [{ id: 'entry', title: '入口', recommended: true, rationale: 'r', actions }], findings };
}
const WRAP = c => ({ actionId: 'entry.quarantine-wrapper', params: { command: c }, label: `隔离 ${c}` });
// 与 harness 的计划指纹同口径（真实实现是 U.hash({targets, commands, actionId, params})；
// 单测只验证「携带并复核」这一机制，不复制真实动作的 targets 形状）
const planFp = (id, params) => U.hash({ id, params });
const expectFor = list => list.map(a => ({ actionId: a.actionId, params: a.params, planFingerprint: planFp(a.actionId, a.params) }));

function harness({ pre, rescans = [], exec = {}, rollbackOk = true }) {
  const calls = { scans: [], scanOptions: [], exec: [], rollback: [], plans: [], planOptions: [] };
  let n = 0;
  const mkScan = (phases, analysis, status = 'ok') => ({ id: `scan-${++n}`, sections: Object.fromEntries(phases.map(p => [p, { status }])), analysis });
  const scanner = {
    async runScan(options) {
      const { phases } = options;
      calls.scans.push(phases);
      calls.scanOptions.push(options);
      if (calls.scans.length === 1) return mkScan(phases, pre);
      const r = rescans.shift();
      if (r === 'throw') throw new Error('扫描崩了');
      if (r && r.status) return mkScan(phases, r.analysis || pre, r.status);
      return mkScan(phases, r || pre);
    },
  };
  const actions = {
    async createPlan(id, params, options) {
      calls.plans.push([id, params]);
      calls.planOptions.push(options);
      const blocked = exec[params.command] === 'blocked';
      return { planId: `p-${params.command}`, confirmPhrase: `隔离 ${params.command} 失效入口`, blocked, summary: 's', targets: [{ path: `C:\\bin\\${params.command}.cmd` }],
        fingerprint: planFp(id, params),
        prechecks: blocked ? [{ name: '锁', blocking: true, ok: false, detail: '被占用' }] : [] };
    },
    async executePlan(planId, phrase) {
      const c = planId.slice(2);
      calls.exec.push([planId, phrase]);
      if (exec[c] === 'reject') throw new Error('指纹变了');
      const status = exec[c] === 'verify-failed' ? 'verify-failed' : 'succeeded';
      return { id: `abcdef${c}`, status, summary: status, undo: { renames: [{ from: `C:\\bin\\${c}.cmd`, to: `C:\\bin\\${c}.cmd.disabled-by-compter-manager` }] } };
    },
    async rollback(id, phrase) { calls.rollback.push([id, phrase]); return { ok: rollbackOk, summary: rollbackOk ? '已恢复' : '目标已被占用' }; },
  };
  return { calls, scanner, actions };
}
const run = (h, level, o = {}) => F.runFix(level, { config, scanner: h.scanner, actions: h.actions, reportsDir: REPORTS, ...o });

test('runFix：短语不符 / off 级直接拒绝，不复扫不执行；未知级别报错', async () => {
  const h = harness({ pre: fakeAnalysis([WRAP('a')]) });
  await assert.rejects(run(h, 'safe', { confirmText: '执行标准修复' }), e => e.code === 'CONFIRM_MISMATCH');
  await assert.rejects(run(h, 'off', { confirmText: '' }), e => e.code === 'LEVEL_OFF');
  await assert.rejects(run(h, 'turbo', { dryRun: true }), e => e.code === 'BAD_LEVEL');
  assert.equal(h.calls.scans.length, 0);
  assert.equal(h.calls.exec.length, 0);
});

test('runFix --dry-run：只复扫与生成计划，不执行；条目带级别、回滚方式与对象', async () => {
  const h = harness({ pre: fakeAnalysis([WRAP('a'), { actionId: 'cache.npm-clean', params: {}, label: '清 npm' }]) });
  const r = await run(h, 'safe', { dryRun: true });
  assert.equal(h.calls.exec.length, 0);
  assert.deepEqual(h.calls.scans, [['devenv', 'agents', 'git']]);
  assert.equal(h.calls.scanOptions[0].persist, false, '临时复扫不进 runs/history');
  assert.equal(h.calls.planOptions[0].ephemeralPlan, true, '预演计划不注册/落盘');
  assert.equal(r.beforeScanPersisted, false);
  assert.equal(r.items[0].planId, null, '未注册的预演计划不暴露可执行 ID');
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].level, 'safe');
  assert.match(r.items[0].rollbackHow, /改回原名|回滚/);
  assert.deepEqual(r.items[0].targets, ['C:\\bin\\a.cmd']);
  assert.equal(r.deferred[0].actionId, 'cache.npm-clean');
  assert.match(r.deferred[0].why, /^逐项确认/);
  assert.equal(r.reportPath, null, '预演不写报告');
});

test('runFix：执行→复扫核验通过保留；核验失败与复扫出现意外都自动回滚并记原因；报告写清', async () => {
  const pre = fakeAnalysis([WRAP('a'), WRAP('b'), WRAP('c'), WRAP('d')], [{ id: 'dirty-repos', section: 'git', severity: 'low', paths: ['E:\\r1'] }]);
  const regress = fakeAnalysis([], [{ id: 'agents-new-broken', section: 'agents', severity: 'medium', title: '新的失效入口', paths: ['C:\\x'] }]);
  const h = harness({ pre, exec: { b: 'verify-failed', d: 'blocked' }, rescans: [pre, regress] });
  const r = await run(h, 'safe', { confirmText: '执行安全修复', expect: expectFor(pre.suggestions[0].actions) });
  assert.equal(r.beforeScanPersisted, true);
  assert.equal(h.calls.scanOptions[0].persist, true, '执行前复扫保留为正式巡检');
  assert.equal(h.calls.planOptions[0].ephemeralPlan, false, '执行计划正常注册');
  assert.deepEqual(r.items.map(x => x.status), ['succeeded', 'healed', 'healed', 'skipped-blocked']);
  assert.deepEqual(h.calls.exec.map(e => e[1]), ['隔离 a 失效入口', '隔离 b 失效入口', '隔离 c 失效入口'], '用计划自己的确认短语执行');
  assert.deepEqual(h.calls.rollback, [['abcdefb', '回滚 abcdef'], ['abcdefc', '回滚 abcdef']]);
  assert.match(r.items[1].healed.reason, /动作自身核验未通过/);
  assert.match(r.items[2].healed.reason, /复扫出现意外发现：「新的失效入口」/);
  assert.deepEqual(h.calls.scans.slice(1), [['agents'], ['agents']], 'b 核验失败直接回滚，不复扫');
  const md = fs.readFileSync(r.reportPath, 'utf8');
  assert.match(md, /成功 1 项，自愈回滚 2 项/);
  assert.match(md, /rollback abcdefa --confirm "回滚 abcdef"/);
  assert.ok(!md.includes('—'), '报告不出现 em dash');
  assert.ok(fs.existsSync(r.reportPath.replace(/\.md$/, '.json')));
});

test('runFix：复扫失败按「无法确认」自愈；自动回滚失败则停止本批其余动作', async () => {
  const pre = fakeAnalysis([WRAP('a'), WRAP('b'), WRAP('c')]);
  const expect = expectFor(pre.suggestions[0].actions);
  const h = harness({ pre, rescans: ['throw', { status: 'error' }], rollbackOk: true });
  const r = await run(h, 'safe', { confirmText: '执行安全修复', expect });
  assert.deepEqual(r.items.map(x => x.status), ['healed', 'healed', 'succeeded']);
  assert.match(r.items[0].healed.reason, /没有成功完成/);

  const h2 = harness({ pre, exec: { a: 'verify-failed' }, rollbackOk: false });
  const r2 = await run(h2, 'safe', { confirmText: '执行安全修复', expect });
  assert.deepEqual(r2.items.map(x => x.status), ['heal-failed', 'skipped-aborted', 'skipped-aborted']);
  assert.match(r2.aborted, /自动回滚 abcdefa 失败/);
  assert.equal(h2.calls.exec.length, 1);
  assert.match(fs.readFileSync(r2.reportPath, 'utf8'), /本批已提前停止/);
});

test('runFix：预演之后才出现的项目不执行（expect 过滤）；被拒绝的计划记为未改动', async () => {
  const pre = fakeAnalysis([WRAP('a'), WRAP('new')]);
  const h = harness({ pre, exec: { a: 'reject' } });
  const r = await run(h, 'safe', { confirmText: '执行安全修复', expect: [{ actionId: 'entry.quarantine-wrapper', params: { command: 'a' }, planFingerprint: planFp('entry.quarantine-wrapper', { command: 'a' }) }] });
  assert.deepEqual(r.items.map(x => [x.params.command, x.status]), [['a', 'rejected']]);
  assert.ok(r.deferred.some(d => d.params.command === 'new' && /预演之后才出现/.test(d.why)));
  assert.equal(h.calls.plans.length, 1);
});

test('runFix：预演清单缺少计划指纹时不执行（无法证明看过的就是将要做的）', async () => {
  const pre = fakeAnalysis([WRAP('a')]);
  const h = harness({ pre });
  const r = await run(h, 'safe', { confirmText: '执行安全修复', expect: [{ actionId: 'entry.quarantine-wrapper', params: { command: 'a' } }] });
  assert.equal(r.items.length, 0);
  assert.ok(r.deferred.some(d => d.params.command === 'a' && /没有携带目标指纹/.test(d.why)));
  assert.equal(h.calls.exec.length, 0);
  assert.equal(h.calls.plans.length, 0);
});

test('runFix：同一动作复扫后目标变化（指纹不符）时拒绝执行，不顺手做掉新对象', async () => {
  const pre = fakeAnalysis([WRAP('a')]);
  const h = harness({ pre });
  const expect = [{ actionId: 'entry.quarantine-wrapper', params: { command: 'a' }, planFingerprint: 'a'.repeat(64) }];
  const r = await run(h, 'safe', { confirmText: '执行安全修复', expect });
  assert.deepEqual(r.items.map(x => x.status), ['skipped-error']);
  assert.match(r.items[0].error, /目标发生变化/);
  assert.equal(h.calls.exec.length, 0, '不得执行');
});

test('expectKey：导出类忽略随复扫变化的 scanId，其余动作参数逐字比对', async () => {
  assert.equal(F.expectKey({ actionId: 'export.protect-list', params: { scanId: 'a' } }), F.expectKey({ actionId: 'export.protect-list', params: { scanId: 'b' } }));
  assert.notEqual(F.expectKey({ actionId: 'build.quarantine', params: { path: 'E:\\a', scanId: 'a' } }), F.expectKey({ actionId: 'build.quarantine', params: { path: 'E:\\a', scanId: 'b' } }));
  assert.notEqual(F.expectKey({ actionId: 'git.quarantine-marker', params: { path: 'E:\\a' } }), F.expectKey({ actionId: 'git.quarantine-marker', params: { path: 'E:\\b' } }));
  const pre = fakeAnalysis([{ actionId: 'export.protect-list', params: { scanId: 'scan-new' }, label: '导出' }]);
  const h = harness({ pre });
  h.actions.createPlan = async () => ({ planId: 'p-x', confirmPhrase: null, blocked: false, summary: 's', targets: [{ path: 'R' }], prechecks: [] });
  h.actions.executePlan = async () => ({ id: 'ffffff01', status: 'succeeded', summary: 'ok' });
  const r = await run(h, 'safe', { confirmText: '执行安全修复', expect: [{ actionId: 'export.protect-list', params: { scanId: 'scan-old' } }] });
  assert.deepEqual(r.items.map(x => x.status), ['succeeded'], '预演时的导出在执行时仍被认作同一项');
});

test('Next.js 的 .next 在任何级别都逐项确认；Rust target 仍按标准级', () => {
  const s = sample();
  s.analysis = A.analyze(s, config);
  const bds = s.sections.space.data.buildDirs;
  const next = bds.find(b => b.kind === 'next-build');
  const cargo = bds.find(b => b.kind === 'cargo-target');
  assert.ok(next && cargo, '样例里要有 .next 与 target 各一个');
  for (const level of ['standard']) {
    const { picks, deferred } = F.select(level, s.analysis, DEFS, s);
    const isNext = x => x.actionId === 'build.quarantine' && U.norm(x.params.path) === U.norm(next.path);
    const isCargo = x => x.actionId === 'build.quarantine' && U.norm(x.params.path) === U.norm(cargo.path);
    assert.ok(!picks.some(isNext), `${level}：.next 不能进自动批次`);
    const d = deferred.find(isNext);
    assert.ok(d && d.level === 'manual' && d.why.includes(F.NEXT_BUILD_WHY), `${level}：.next 列为逐项确认`);
    assert.ok(picks.some(isCargo), `${level}：Rust target 仍可自动隔离`);
  }
  // 没传巡检时按目录名兜底
  assert.equal(F.itemOverride(DEFS.get('build.quarantine'), { path: next.path }, null).level, 'manual');
  assert.equal(F.itemOverride(DEFS.get('build.quarantine'), { path: cargo.path }, null), null);
  const rows = F.policyTable(C.DEFS).filter(r => r.actionId === 'build.quarantine');
  assert.deepEqual(rows.map(r => r.level), ['standard', 'manual']);
});
