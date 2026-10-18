'use strict';
// 2.0 新增修复动作：隔离无效 .git 标记、清理用户级 PATH。
// .git 标记夹具放在系统临时目录（项目目录本身是 Git 仓库，放在 .tmp 下会被「上层有 .git」规则拒绝）；
// 用户级 PATH 用内存里的假注册表打桩 pwshJson，绝不读写真实注册表。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const U = require('../src/util');
const A = require('../src/actions');
const G = require('../src/actions/guard');
const C = require('../src/actions/catalog');

const BASE = path.join(fs.realpathSync(os.tmpdir()), `cm-test-repair-${process.pid}-${U.randomId(3)}`);
const config = U.loadConfig();
test.after(() => fs.rmSync(BASE, { recursive: true, force: true }));
let seq = 0;
const caseDir = async name => { const d = path.join(BASE, `${++seq}-${name}`); await fsp.mkdir(d, { recursive: true }); return d; };
const mkio = () => { const lines = []; return { lines, log: l => lines.push(String(l)) }; };

function scanOf(sections) {
  const out = {};
  for (const k of ['system', 'processes', 'devenv', 'agents', 'git', 'space']) {
    out[k] = sections[k] ? { status: 'ok', data: sections[k], evidence: [], limits: [], errors: [] } : { status: 'skipped', data: null, evidence: [], limits: [], errors: [] };
  }
  return { schema: 1, id: '20261015-120000', startedAt: '2026-10-15T04:00:00.000Z', finishedAt: new Date().toISOString(), sections: out, analysis: null };
}
const gitScan = dirs => scanOf({ git: { repos: [], invalidMarkers: dirs.map(d => ({ path: d, reason: 'git rev-parse 失败：fatal: not a git repository' })), summary: {} } });
function stubGit(isRepo = () => false) {
  const calls = [];
  const fn = async (dir, args) => {
    calls.push([dir, ...args]);
    if (args[0] === 'rev-parse') return isRepo(dir) ? { code: 0, stdout: `${dir.replace(/\\/g, '/')}\n`, stderr: '' } : { code: 128, stdout: '', stderr: 'fatal: not a git repository' };
    throw new Error(`打桩：未预期的 git ${args.join(' ')}`);
  };
  fn.calls = calls;
  return fn;
}
const quietGuard = () => ({
  managerBusy: async () => ({ busy: false, pids: [], procs: [], error: null }),
  findLockers: async files => ({ ok: true, lockers: [], checked: files.length, total: files.length, sampled: false, note: null, error: null }),
  processesUnder: async () => ({ ok: true, processes: [], unknownExe: 0, error: null }),
});
const noExternal = async () => { throw new Error('打桩：未预期的外部命令'); };
const depsFor = (dir, over = {}) => ({
  config, scan: null, dirs: { actions: path.join(dir, 'logs', 'actions'), reports: path.join(dir, 'reports') },
  run: noExternal, runShim: noExternal, pwsh: noExternal, pwshJson: noExternal, git: stubGit(), guard: quietGuard(), ...over,
});

async function markerFixture(name, kind = 'file') {
  const root = await caseDir(name);
  const dir = path.join(root, 'proj');
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'keep.txt'), 'user file');
  if (kind === 'dir') { await fsp.mkdir(path.join(dir, '.git', 'objects'), { recursive: true }); await fsp.writeFile(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n'); }
  else await fsp.writeFile(path.join(dir, '.git'), 'gitdir: D:/gone/.git/worktrees/proj\n');
  return { root, dir, marker: path.join(dir, '.git') };
}

test('前提：系统临时目录上层没有 .git（否则下面的夹具无意义）', async () => {
  await fsp.mkdir(BASE, { recursive: true });
  assert.equal(await G.ancestorWithGit(path.join(BASE, 'x')), null, `${BASE} 上层有 .git`);
});

test('assertInvalidGitMarker：只放行巡检登记、现场 Git 仍不认的那一个 .git；其余一律拒绝', async () => {
  const fx = await markerFixture('guard');
  const scan = gitScan([fx.dir]);
  const ok = await G.assertInvalidGitMarker(fx.marker, { config, scan, git: stubGit() });
  assert.equal(ok.path, fx.marker);
  const code = async (p, o) => { try { await G.assertInvalidGitMarker(p, { config, scan, git: stubGit(), ...o }); return 'pass'; } catch (e) { assert.ok(e instanceof G.GuardError); return e.kind; } };
  assert.equal(await code(fx.dir), 'invalid', '目录本身不行，只接受 .git');
  assert.equal(await code(path.join(fx.dir, 'keep.txt')), 'invalid');
  assert.equal(await code('proj\\.git'), 'invalid', '相对路径');
  assert.equal(await code(fx.marker, { scan: gitScan([]) }), 'git', '巡检没登记');
  assert.equal(await code(fx.marker, { git: stubGit(() => true) }), 'git', '现场 Git 已能识别');
  assert.equal(await code(fx.marker, { git: async () => { throw new Error('no git'); } }), 'git', 'git 不可用就拒绝');
  assert.equal(await code(path.join(fx.marker, 'x', '.git')), 'git', '位于另一个 .git 内');
  assert.equal(await code(path.join(BASE, 'nope', '.git'), { scan: gitScan([path.join(BASE, 'nope')]) }), 'invalid', '不存在');
  assert.equal(await code(fx.marker, { rollback: true }), 'git', '回滚时原位置已有 .git 则拒绝');
  assert.equal(await code(path.join(BASE, 'nope2', '.git'), { rollback: true }), 'pass');
  const prot = { ...config, protectedPaths: [path.join(fx.root)] };
  assert.equal(await code(fx.marker, { config: prot }), 'protected', '受保护路径照常拦');
});

test('assertInvalidGitMarker / 计划：上层目录有 .git（嵌套）时拒绝，改名会把文件暴露给外层仓库', async () => {
  const root = await caseDir('nested');
  const outer = path.join(root, 'outer');
  const inner = path.join(outer, 'inner');
  await fsp.mkdir(path.join(outer, '.git'), { recursive: true });
  await fsp.mkdir(inner, { recursive: true });
  await fsp.writeFile(path.join(inner, '.git'), 'gitdir: X:/missing\n');
  const scan = gitScan([inner]);
  await assert.rejects(G.assertInvalidGitMarker(path.join(inner, '.git'), { config, scan, git: stubGit() }), e => e.kind === 'git' && /上层目录/.test(e.message));
  const plan = await A.createPlan('git.quarantine-marker', { path: inner }, depsFor(root, { scan }));
  assert.equal(plan.blocked, true);
  assert.ok(plan.prechecks.some(c => !c.ok && /上层目录都没有 \.git/.test(c.name)));
});

test('assertInvalidGitMarker：所在目录经过 junction 时拒绝', async t => {
  const fx = await markerFixture('junction');
  const link = path.join(fx.root, 'via-link');
  try { await fsp.symlink(fx.dir, link, 'junction'); } catch (e) { t.skip(`无法创建 junction：${e.code}`); return; }
  const scan = gitScan([link]);
  await assert.rejects(G.assertInvalidGitMarker(path.join(link, '.git'), { config, scan, git: stubGit() }), e => e.kind === 'link');
});

test('git.quarantine-marker：计划→确认→执行（原地改名）→核验→回滚，目录里其他文件不动', async () => {
  for (const kind of ['file', 'dir']) {
    const fx = await markerFixture(`life-${kind}`, kind);
    const scan = gitScan([fx.dir]);
    const git = stubGit();
    const d = depsFor(fx.root, { scan, git });
    const plan = await A.createPlan('git.quarantine-marker', { path: fx.dir }, d);
    assert.equal(plan.blocked, false, JSON.stringify(plan.prechecks.filter(c => !c.ok)));
    assert.equal(plan.confirmPhrase, '隔离无效 .git 标记');
    assert.equal(plan.risk, 'medium');
    await assert.rejects(A.executePlan(plan.planId, '隔离', mkio(), d), e => e.code === 'CONFIRM_MISMATCH');
    const plan2 = await A.createPlan('git.quarantine-marker', { path: fx.dir }, d);
    const rec = await A.executePlan(plan2.planId, '隔离无效 .git 标记', mkio(), d);
    assert.equal(rec.status, 'succeeded', rec.error || '');
    const moved = rec.undo.moves[0].to;
    assert.match(path.basename(moved), /^\.git\.cm-quarantine-/);
    assert.equal(path.dirname(moved), fx.dir);
    assert.equal(fs.existsSync(fx.marker), false);
    assert.equal(fs.readFileSync(path.join(fx.dir, 'keep.txt'), 'utf8'), 'user file');
    const rb = await A.rollback(rec.id, `回滚 ${rec.id.slice(0, 6)}`, mkio(), d);
    assert.equal(rb.ok, true, rb.summary);
    assert.equal(fs.existsSync(fx.marker), true);
    assert.equal(fs.existsSync(moved), false);
    assert.ok(git.calls.every(c => c[1] === 'rev-parse'), '只做只读的 rev-parse');
  }
});

test('git.quarantine-marker：回滚前原位置又出现 .git 时拒绝回滚（不覆盖）；worktree 登记的路径不给动作', async () => {
  const fx = await markerFixture('regrow');
  const scan = gitScan([fx.dir]);
  const d = depsFor(fx.root, { scan, git: stubGit() });
  const plan = await A.createPlan('git.quarantine-marker', { path: fx.dir }, d);
  const rec = await A.executePlan(plan.planId, '隔离无效 .git 标记', mkio(), d);
  assert.equal(rec.status, 'succeeded');
  await fsp.writeFile(fx.marker, 'new marker');
  await assert.rejects(A.rollback(rec.id, `回滚 ${rec.id.slice(0, 6)}`, mkio(), d), /新的 \.git|拒绝/);
  assert.equal(fs.readFileSync(fx.marker, 'utf8'), 'new marker');

  const wt = scanOf({ git: { repos: [], invalidMarkers: [{ path: fx.dir, reason: '主仓库 worktree list 登记了它，但目录已失效' }], summary: {} } });
  const def = C.get('git.quarantine-marker');
  assert.deepEqual(def.instances(wt), []);
  assert.equal(def.available(wt, config, { path: fx.dir }).ok, false);
});

// ---------- 用户级 PATH ----------

test('planUserPath：只删空条目、重复与确实不存在的目录；变量、相对路径、盘符不在、无法确认的都保留', () => {
  const probe = new Map([
    ['c:\\tools\\bin', 'exists'], ['c:\\gone', 'missing'], ['x:\\usb\\bin', 'no-drive'], ['c:\\odd', 'unknown'], ['c:\\users\\u\\bin', 'exists'],
  ]);
  const r = C.planUserPath({
    raw: 'C:\\tools\\bin;;C:\\gone;C:\\Windows\\System32;c:\\TOOLS\\bin\\;%NOPE%\\x;relative\\dir;X:\\usb\\bin;C:\\odd;%HOMEDIR%\\bin;',
    machine: 'C:\\Windows\\System32;C:\\Windows', envMap: { homedir: 'C:\\Users\\u' }, probe,
  });
  assert.equal(r.value, 'C:\\tools\\bin;%NOPE%\\x;relative\\dir;X:\\usb\\bin;C:\\odd;%HOMEDIR%\\bin');
  assert.deepEqual(r.removed.map(x => x.reason.slice(0, 6)), ['空条目', '目录不存在：', '与系统级 P', '与前面的用户'].map(s => s.slice(0, 6)));
  assert.ok(r.kept.some(k => /无法展开/.test(k.reason)));
  assert.ok(r.kept.some(k => /不是本地盘符/.test(k.reason)));
  assert.ok(r.kept.some(k => /移动盘/.test(k.reason)));
  assert.ok(r.kept.some(k => /无法确认/.test(k.reason)));
  assert.deepEqual(C.planUserPath({ raw: 'C:\\a', machine: '', envMap: {}, probe: new Map([['c:\\a', 'exists']]) }).removed, []);
  assert.equal(C.expandVars('%UserProfile%\\x', { USERPROFILE: 'C:\\U' }), 'C:\\U\\x');
});

function fakeRegistry(raw, kind = 'ExpandString') {
  const reg = { raw, kind, writes: [] };
  reg.pwshJson = async (script, opts = {}) => {
    if (script.includes('SetValue')) {
      assert.ok(!/HKLM|LocalMachine|SetEnvironmentVariable/.test(script), '只写 HKCU');
      if (opts.env.CM_EXPECT !== reg.raw) return { ok: true, data: { ok: false, reason: 'changed' }, error: null };
      reg.writes.push({ value: opts.env.CM_VALUE, kind: opts.env.CM_KIND });
      reg.raw = opts.env.CM_VALUE; reg.kind = opts.env.CM_KIND;
      return { ok: true, data: { ok: true }, error: null };
    }
    if (script.includes('DoNotExpandEnvironmentNames')) return { ok: true, data: { raw: reg.raw, kind: reg.kind, machine: 'C:\\Windows\\System32' }, error: null };
    throw new Error('打桩：未预期的 pwsh 调用');
  };
  return reg;
}

test('path.user-clean：先导出备份再写，核验新值，回滚写回原值与原类型；期间被改过则拒绝回滚', async () => {
  const root = await caseDir('userpath');
  const alive = path.join(root, 'alive-bin');
  await fsp.mkdir(alive);
  const gone = path.join(root, 'gone-bin');
  const raw = `${alive};${gone};${alive};C:\\Windows\\System32`;
  const reg = fakeRegistry(raw);
  const scan = scanOf({ agents: { cli: [], pathDirs: [
    { index: 0, dir: alive, scope: 'user', exists: true }, { index: 1, dir: gone, scope: 'user', exists: false }, { index: 2, dir: alive, scope: 'user', exists: true },
  ] } });
  const d = depsFor(root, { scan, pwshJson: reg.pwshJson });
  const plan = await A.createPlan('path.user-clean', {}, d);
  assert.equal(plan.blocked, false, JSON.stringify(plan.prechecks.filter(c => !c.ok)));
  assert.equal(plan.confirmPhrase, '清理用户级 PATH');
  assert.equal(plan.targets.length, 3);
  const rec = await A.executePlan(plan.planId, '清理用户级 PATH', mkio(), d);
  assert.equal(rec.status, 'succeeded', rec.error || '');
  assert.equal(reg.raw, alive);
  assert.equal(reg.kind, 'ExpandString');
  const backups = fs.readdirSync(path.join(root, 'reports')).filter(f => f.endsWith('-user-path-backup.json'));
  assert.equal(backups.length, 1);
  const bk = JSON.parse(fs.readFileSync(path.join(root, 'reports', backups[0]), 'utf8'));
  assert.equal(bk.value, raw);
  assert.equal(bk.kind, 'ExpandString');
  const rb = await A.rollback(rec.id, `回滚 ${rec.id.slice(0, 6)}`, mkio(), d);
  assert.equal(rb.ok, true, rb.summary);
  assert.equal(reg.raw, raw);

  // 再执行一次，然后模拟其他程序改了 PATH：回滚必须拒绝，不覆盖
  const plan2 = await A.createPlan('path.user-clean', {}, d);
  const rec2 = await A.executePlan(plan2.planId, '清理用户级 PATH', mkio(), d);
  assert.equal(rec2.status, 'succeeded');
  reg.raw = `${alive};D:\\installed-later`;
  const rb2 = await A.rollback(rec2.id, `回滚 ${rec2.id.slice(0, 6)}`, mkio(), d).catch(e => ({ ok: false, summary: e.message }));
  assert.equal(rb2.ok, false);
  assert.match(rb2.summary, /拒绝回滚|又被改过/);
  assert.equal(reg.raw, `${alive};D:\\installed-later`);
});

test('path.user-clean：计划后、执行前 PATH 被改动 → 不写入；没有可清理条目时计划被阻断', async () => {
  const root = await caseDir('userpath2');
  const gone = path.join(root, 'gone');
  const keep = path.join(root, 'k');
  await fsp.mkdir(keep);
  const reg = fakeRegistry(`${keep};${gone}`, 'String');
  const scan = scanOf({ agents: { cli: [], pathDirs: [{ index: 0, dir: keep, scope: 'user', exists: true }, { index: 1, dir: gone, scope: 'user', exists: false }] } });
  const d = depsFor(root, { scan, pwshJson: reg.pwshJson });
  const plan = await A.createPlan('path.user-clean', {}, d);
  reg.raw = `${keep};${gone};C:\\new`;
  const rec = await A.executePlan(plan.planId, '清理用户级 PATH', mkio(), d).catch(e => ({ status: 'rejected', error: e.message }));
  assert.notEqual(rec.status, 'succeeded');
  assert.equal(reg.writes.length, 0, '没有写入');

  const clean = fakeRegistry(keep, 'String');
  const p2 = await A.createPlan('path.user-clean', {}, depsFor(root, { scan, pwshJson: clean.pwshJson }));
  assert.equal(p2.blocked, true);
  assert.ok(p2.prechecks.some(c => !c.ok && c.name === '有可清理的条目'));
});

test('path.user-clean：写入已生效但收尾步骤（Add-Type/广播）报错时，必须登记回滚依据', async () => {
  const root = await caseDir('userpath-heal');
  const alive = path.join(root, 'alive-bin');
  await fsp.mkdir(alive);
  const raw = `${alive};${path.join(root, 'gone-bin')}`;
  const reg = fakeRegistry(raw);
  let writes = 0;
  // 模拟审阅里那条真实失效：SetValue 已经成功，随后的 Add-Type/广播抛错使整次调用被判失败。
  const pwshJson = async (script, opts = {}) => {
    if (script.includes('SetValue')) {
      writes++;
      reg.writes.push({ value: opts.env.CM_VALUE, kind: opts.env.CM_KIND });
      reg.raw = opts.env.CM_VALUE; reg.kind = opts.env.CM_KIND;
      if (writes === 1) return { ok: false, data: null, error: 'Add-Type 编译失败' };
      return { ok: true, data: { ok: true, broadcast: false }, error: null };
    }
    return reg.pwshJson(script, opts);
  };
  const scan = scanOf({ agents: { cli: [], pathDirs: [
    { index: 0, dir: alive, scope: 'user', exists: true }, { index: 1, dir: path.join(root, 'gone-bin'), scope: 'user', exists: false },
  ] } });
  const d = depsFor(root, { scan, pwshJson });
  const plan = await A.createPlan('path.user-clean', {}, d);
  assert.equal(plan.blocked, false, JSON.stringify(plan.prechecks.filter(c => !c.ok)));
  const rec = await A.executePlan(plan.planId, '清理用户级 PATH', mkio(), d);
  assert.equal(rec.status, 'failed', '收尾报错仍应如实记为失败');
  assert.ok(rec.undo && rec.undo.userPath, '现场已改就必须留下回滚依据');
  assert.equal(rec.undo.userPath.value, raw, 'undo 里存的应是原值');
  assert.equal(rec.undo.userPath.written, alive, 'undo 里应记录已写入的新值以便 CAS');
  const rb = await A.rollback(rec.id, `回滚 ${rec.id.slice(0, 6)}`, mkio(), d);
  assert.equal(rb.ok, true, rb.summary);
  assert.equal(reg.raw, raw, '回滚后原值应恢复');
});
