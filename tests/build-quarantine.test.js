'use strict';
// 构建目录隔离到「同卷、仓库外」：默认容器在盘符根；容器落在 Git 仓库里时阻断；.next 有进程引用项目时阻断。
// 只生成计划（只读），不执行任何移动；夹具在 .tmp 下。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const U = require('../src/util');
const A = require('../src/actions');
const Q = require('../src/actions/quarantine');

const ROOT = path.join(U.DIRS.tmp, 'test-build-quarantine', `run-${process.pid}`);
test.after(() => fs.rmSync(path.join(U.DIRS.tmp, 'test-build-quarantine'), { recursive: true, force: true }));

function fixture(kind) {
  const repo = path.join(ROOT, `${kind}-repo`);
  const dir = path.join(repo, kind === 'next-build' ? '.next' : 'target');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sub', 'a.bin'), 'x');
  const space = { buildDirs: [{ path: dir, kind, repo, trackedFiles: 0, ignored: true, allocatedBytes: 4096, logicalBytes: 1, files: 1, dirs: 2, complete: true }] };
  const scan = { schema: 1, id: '20261016-100000', finishedAt: new Date().toISOString(), sections: {}, analysis: null };
  for (const k of ['system', 'processes', 'devenv', 'agents', 'git', 'space']) {
    scan.sections[k] = k === 'space' ? { status: 'ok', data: space, evidence: [], limits: [], errors: [] } : { status: 'skipped', data: null, evidence: [], limits: [], errors: [] };
  }
  const git = async (d, args) => (args[0] === 'ls-files' || args[0] === 'check-ignore' ? { code: 0, stdout: '', stderr: '' } : { code: 128, stdout: '', stderr: 'fatal' });
  return { repo, dir, scan, git };
}

const guardStub = over => ({
  managerBusy: async () => ({ busy: false, pids: [], procs: [], error: null }),
  findLockers: async files => ({ ok: true, lockers: [], checked: files.length, total: files.length, sampled: false, note: null, error: null }),
  processesUnder: async () => ({ ok: true, processes: [], unknownExe: 0, error: null }),
  processesReferencing: async () => ({ ok: true, processes: [], error: null }),
  ...over,
});
const depsFor = (fx, guard) => ({ scan: fx.scan, git: fx.git, guard, dirs: { actions: path.join(ROOT, 'logs'), reports: path.join(ROOT, 'reports') } });
const failed = plan => plan.prechecks.filter(c => c.blocking && !c.ok).map(c => c.name);

test('默认容器根是同卷盘符根下的 .cm-quarantine，不在任何仓库里', () => {
  delete process.env.CM_QUARANTINE_ROOT;
  assert.equal(Q.outsideContainerRoot(String.raw`E:\codex\abtop\target`), String.raw`E:\.cm-quarantine`);
  assert.equal(Q.outsideContainerRoot(String.raw`C:\Users\u\proj\target`), String.raw`C:\.cm-quarantine`);
  assert.equal(Q.encodePath(String.raw`E:\codex\abtop\target`), 'E~codex~abtop~target');
  assert.ok(Q.isQuarantinePath(path.join(String.raw`E:\.cm-quarantine`, '20261016-100000', 'E~codex~abtop~target')));
});

test('容器若落在 Git 仓库里则阻断（真实的上层 .git 检查）', async () => {
  // 本项目目录本身是 Git 仓库：把容器根指到这里，计划必须拒绝
  process.env.CM_QUARANTINE_ROOT = path.join(ROOT, '.cm-quarantine');
  const fx = fixture('cargo-target');
  const plan = await A.createPlan('build.quarantine', { path: fx.dir }, depsFor(fx, guardStub({})));
  assert.equal(plan.blocked, true);
  assert.ok(failed(plan).includes('隔离容器不在任何 Git 仓库里'), JSON.stringify(failed(plan)));
  assert.ok(plan.commands[0].display.includes(Q.encodePath(fx.dir)));
  assert.ok(!fs.existsSync(process.env.CM_QUARANTINE_ROOT), '生成计划不能创建容器');
});

test('.next：有进程的命令行引用这个项目时阻断；没有时这一项通过', async () => {
  process.env.CM_QUARANTINE_ROOT = path.join(ROOT, '.cm-quarantine');
  const fx = fixture('next-build');
  const busy = guardStub({ ancestorWithGit: async () => null, processesReferencing: async () => ({ ok: true, processes: [{ pid: 4242, name: 'node.exe' }], error: null }) });
  const p1 = await A.createPlan('build.quarantine', { path: fx.dir }, depsFor(fx, busy));
  assert.ok(failed(p1).some(n => n.includes('命令行引用这个项目')), JSON.stringify(failed(p1)));
  const idle = guardStub({ ancestorWithGit: async () => null });
  const p2 = await A.createPlan('build.quarantine', { path: fx.dir }, depsFor(fx, idle));
  assert.equal(p2.blocked, false, JSON.stringify(failed(p2)));
  // Rust target 不做这项检查（运行中的程序已由「没有进程从该目录运行」覆盖）
  const cargo = fixture('cargo-target');
  const p3 = await A.createPlan('build.quarantine', { path: cargo.dir }, depsFor(cargo, guardStub({ ancestorWithGit: async () => null, processesReferencing: async () => { throw new Error('不应调用'); } })));
  assert.equal(p3.blocked, false, JSON.stringify(failed(p3)));
});
