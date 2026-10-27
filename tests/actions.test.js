'use strict';
// 动作层：生命周期闸门、保护规则、隔离/回滚/永久删除、缓存命令。
// 全部在 .tmp/test-actions 夹具 + 打桩 runner 上运行；打桩对任何未预期的外部调用直接报错，保证不会触达真实目标。
// 唯一真实的外部调用是 findLockers / managerBusy 的只读查询（Restart Manager、Win32_Process）。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const U = require('../src/util');
const A = require('../src/actions');
const G = require('../src/actions/guard');
const OCC = require('../src/probes/occupancy');
const MGR = require('../src/probes/managers');
const Q = require('../src/actions/quarantine');
const H = require('../src/actions/_util');
const catalog = require('../src/actions/catalog');
const P = require('../src/actions/process');
const AI = require('../src/rules/aiData');

const ROOT = path.join(U.DIRS.tmp, 'test-actions', `run-${process.pid}-${U.randomId(3)}`);
const BASE_CONFIG = U.loadConfig();
// 构建目录隔离到「同卷、仓库外」的容器；测试里把容器根限制在夹具目录内，绝不碰真实盘符根
process.env.CM_QUARANTINE_ROOT = path.join(ROOT, '.cm-quarantine'); // 与正式的 X:\.cm-quarantine 同名，永久删除只认带这个标记的路径
const T0 = Date.parse('2026-10-15T04:00:00.000Z');

test.after(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  try { fs.rmdirSync(path.dirname(ROOT)); } catch { /* 还有其他运行的夹具，保留 */ }
});

let seq = 0;
async function caseDir(name) {
  const d = path.join(ROOT, `${++seq}-${name}`);
  await fsp.mkdir(d, { recursive: true });
  return d;
}

const clone = v => JSON.parse(JSON.stringify(v));

function scanOf(sections = {}, id = '20261015-120000') {
  const out = {};
  for (const k of ['system', 'processes', 'devenv', 'agents', 'git', 'space']) {
    out[k] = sections[k]
      ? { status: 'ok', data: sections[k], evidence: [], limits: [], errors: [] }
      : { status: 'skipped', data: null, evidence: [], limits: [], errors: [] };
  }
  return { schema: 1, id, startedAt: '2026-10-15T04:00:00.000Z', finishedAt: new Date().toISOString(), sections: out, analysis: null };
}

function stubRunner(handler) {
  const calls = [];
  const fn = async (file, args = [], opts = {}) => {
    calls.push({ file, args: [...args], cwd: opts.cwd || null });
    const r = handler ? await handler(file, args, opts) : null;
    if (!r) throw new Error(`打桩：未预期的外部命令 ${file} ${args.join(' ')}`);
    return { code: 0, stdout: '', stderr: '', error: null, timedOut: false, truncated: false, ms: 1, ...r };
  };
  fn.calls = calls;
  return fn;
}

function stubGit({ toplevel = null } = {}) {
  const calls = [];
  const fn = async (dir, args) => {
    calls.push({ dir, args: [...args] });
    if (args[0] === 'rev-parse') return toplevel ? { code: 0, stdout: `${toplevel(dir)}\n`, stderr: '' } : { code: 128, stdout: '', stderr: 'fatal: not a git repository' };
    if (args[0] === 'ls-files') return { code: 0, stdout: '', stderr: '' };
    if (args[0] === 'check-ignore') return { code: 0, stdout: '', stderr: '' };
    throw new Error(`打桩：未预期的 git ${args.join(' ')}`);
  };
  fn.calls = calls;
  return fn;
}

const quietGuard = () => ({
  ancestorWithGit: async () => null, // 夹具位于本项目的 Git 仓库里，这里只测隔离与回滚机制
  managerBusy: async () => ({ busy: false, pids: [], procs: [], error: null }),
  findLockers: async files => ({ ok: true, lockers: [], checked: files.length, total: files.length, sampled: false, note: null, error: null }),
  processesUnder: async () => ({ ok: true, processes: [], unknownExe: 0, error: null }),
});

async function pwshJsonStub(script) {
  if (script.includes('Get-Command -Name $env:CM_CMD')) return { ok: true, data: { paths: [] }, error: null };
  throw new Error('打桩：未预期的 pwshJson 调用');
}

function depsFor(dir, over = {}) {
  return {
    config: clone(BASE_CONFIG),
    scan: null,
    dirs: { actions: path.join(dir, 'logs', 'actions'), reports: path.join(dir, 'reports') },
    run: stubRunner(), runShim: stubRunner(), pwsh: stubRunner(),
    pwshJson: pwshJsonStub, git: stubGit(), guard: quietGuard(),
    ...over,
  };
}

const mkio = () => {
  const lines = [];
  return { lines, log: l => lines.push(String(l)) };
};

async function writeFile(p, text = 'x') {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, text);
}

// ---------- 夹具 ----------

async function npmFixture(dir, { onClean } = {}) {
  const nodeDir = path.join(dir, 'nodejs');
  const npmCmd = path.join(nodeDir, 'npm.cmd');
  await writeFile(npmCmd, '@echo off\r\nrem fixture\r\n');
  const cache = path.join(dir, 'npm-cache');
  const cacache = path.join(cache, '_cacache');
  const npx = path.join(cache, '_npx');
  await writeFile(path.join(cacache, 'content-v2', 'sha512', 'aa', 'blob'), Buffer.alloc(64 * 1024, 1));
  await writeFile(path.join(npx, 'keep', 'package.json'), '{}');
  const scan = scanOf({
    devenv: { tools: [{ id: 'node', found: true, path: path.join(nodeDir, 'node.exe') }, { id: 'npm', found: true, path: npmCmd }] },
    space: {
      targets: [{
        id: 'npm-cache', name: 'npm 缓存', path: cache, exists: true, category: 'cache', tier: 'A',
        allocatedBytes: 200000, complete: true, externalHardlinkBytes: null,
        parts: [
          { id: 'npm-cacache', name: 'npm 内容缓存 _cacache', path: cacache, tier: 'A', allocatedBytes: 131072, complete: true },
          { id: 'npm-npx', name: 'npx 缓存 _npx', path: npx, tier: 'B', allocatedBytes: 4096, complete: true },
        ],
      }],
    },
  });
  const runShim = stubRunner(async (file, args) => {
    const line = args.join(' ');
    if (line === 'config get cache') return { stdout: `${cache}\r\n` };
    if (line === 'cache clean --force') {
      if (onClean) await onClean();
      await fsp.rm(cache, { recursive: true, force: true });
      return { stdout: 'npm warn using --force Recommended protections disabled.\n' };
    }
    if (line === '--version') return { stdout: '11.19.0\n' };
    return null;
  });
  return { npmCmd, cache, cacache, npx, scan, runShim };
}

const CMD_SHIM = rel => [
  '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0',
  'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', ')',
  `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${rel.replace(/\//g, '\\')}" %*`, '',
].join('\r\n');
const SH_SHIM = rel => `#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")\nif [ -x "$basedir/node" ]; then\n  exec "$basedir/node"  "$basedir/${rel}" "$@"\nelse\n  exec node  "$basedir/${rel}" "$@"\nfi\n`;
const PS_SHIM = rel => `$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n$exe=""\nif (Test-Path "$basedir/node$exe") {\n  & "$basedir/node$exe"  "$basedir/${rel}" $args\n} else {\n  & "node$exe"  "$basedir/${rel}" $args\n}\n`;

async function wrapperFixture(dir) {
  const bin = path.join(dir, 'pnpm', 'bin');
  const rel = 'node_modules/@google/gemini-cli/bundle/gemini.js';
  await writeFile(path.join(bin, 'gemini.cmd'), CMD_SHIM(rel));
  await writeFile(path.join(bin, 'gemini'), SH_SHIM(rel));
  // 目标仍存在的包装器必须保留
  await writeFile(path.join(bin, 'alive', 'gemini.js'), '// alive');
  await writeFile(path.join(bin, 'gemini.ps1'), PS_SHIM('alive/gemini.js'));
  const missing = path.join(bin, ...rel.split('/'));
  const scan = scanOf({
    agents: {
      cli: [{
        id: 'gemini', name: 'Gemini CLI', command: 'gemini', status: 'broken', primary: path.join(bin, 'gemini.cmd'),
        version: null, resolutions: [{
          path: path.join(bin, 'gemini.cmd'), dir: bin, ext: '.cmd', pathIndex: 1, shells: ['cmd'], kind: 'wrapper',
          manager: 'pnpm', wrapperTarget: missing, targetExists: false, packageName: '@google/gemini-cli', packageVersion: null,
        }, {
          path: path.join(bin, 'gemini'), dir: bin, ext: '', pathIndex: 1, shells: ['bash'], kind: 'wrapper',
          manager: 'pnpm', wrapperTarget: missing, targetExists: false, packageName: '@google/gemini-cli', packageVersion: null,
        }], issues: [], installs: [],
      }],
      pathDirs: [{ index: 1, dir: bin, scope: 'user', exists: true }],
    },
  });
  return { bin, missing, scan };
}

// ---------- 目录与一致性 ----------

test('listActions：31 个动作（2.0 新增 git.quarantine-marker、path.user-clean；3.4 新增进程结束与 AI 旧版本隔离；5.0 新增 Go 缓存；5.1 新增 DO 清理与 Cargo 缓存）元数据取自单表，带可用性与实例', async () => {
  const dir = await caseDir('list');
  const fx = await wrapperFixture(dir);
  const out = await A.listActions(fx.scan, clone(BASE_CONFIG));
  assert.equal(out.scanId, fx.scan.id);
  assert.equal(out.actions.length, 31);
  const AM = require('../src/rules/actionMeta');
  for (const a of out.actions) {
    const m = AM.get(a.id);
    assert.ok(m, `元数据表里没有 ${a.id}`);
    assert.deepEqual([a.kind, a.risk, a.tier, a.purgeable], [m.kind, m.risk, m.tier, m.purgeable], a.id);
    // 前端只按下发的 ui/refresh 渲染按钮与重新巡检提示，不再按 id 前缀推断
    assert.equal(typeof a.ui.verb, 'string', a.id);
    assert.equal(typeof a.ui.quick, 'boolean', a.id);
    assert.ok(Array.isArray(a.refresh), a.id);
    assert.equal(typeof a.available.ok, 'boolean', a.id);
  }
  const byId = new Map(out.actions.map(a => [a.id, a]));
  const wq = byId.get('entry.quarantine-wrapper');
  assert.equal(wq.available.ok, true);
  assert.deepEqual(wq.instances.map(i => [i.params.command, i.confirmPhrase]), [['gemini', '隔离 gemini 失效入口']]);
  assert.equal(byId.get('quarantine.purge').available.ok, true, '永久删除按需使用');
  assert.equal(byId.get('build.quarantine').available.ok, false, '没有构建目录时不可用');
  assert.equal(byId.get('cache.npm-clean').requiresConfirm, true);
  assert.equal(byId.get('launch.orcaterm').requiresConfirm, false);
  assert.equal(byId.get('git.quarantine-marker').requiresConfirm, true);
  assert.equal(byId.get('path.user-clean').rollbackable, true);
});

// ---------- 生命周期闸门 ----------

test('cache.npm-clean：打桩 runner 断言确切命令与参数，执行后重新测量并留记录', async () => {
  const dir = await caseDir('npm');
  const fx = await npmFixture(dir);
  const d = depsFor(dir, { scan: fx.scan, runShim: fx.runShim });
  const plan = await A.createPlan('cache.npm-clean', {}, d);
  assert.equal(plan.blocked, false, JSON.stringify(plan.prechecks));
  assert.equal(plan.confirmPhrase, '清理 npm 缓存');
  assert.equal(plan.expectedGainBytes, 200000, 'npm cache clean 作用于整个缓存根（含 _npx）');
  assert.match(plan.backup, /可重新下载，不等于能逐字节恢复/);
  assert.deepEqual(plan.commands.map(c => [c.file, c.args]), [[fx.npmCmd, ['cache', 'clean', '--force']]]);
  const saved = await U.readJson(path.join(d.dirs.actions, 'plans', `${plan.planId}.json`));
  assert.equal(saved.actionId, 'cache.npm-clean');
  assert.equal(saved.title, '清理 npm 缓存');

  const io = mkio();
  const rec = await A.executePlan(plan.planId, '清理 npm 缓存', io, d);
  assert.equal(rec.status, 'succeeded', JSON.stringify(rec.verify));
  const cleans = fx.runShim.calls.filter(c => c.args[0] === 'cache');
  assert.equal(cleans.length, 1);
  assert.equal(cleans[0].file, fx.npmCmd);
  assert.deepEqual(cleans[0].args, ['cache', 'clean', '--force']);
  assert.equal(d.run.calls.length, 0, '.cmd 入口只能经 runShim');
  assert.ok(!fs.existsSync(fx.cacache));
  assert.ok(!fs.existsSync(fx.npx), 'npm cache clean 会连 _npx 一起删除');
  assert.ok(rec.verify.checks.some(c => c.name === '重新测量' && c.ok));
  assert.ok(io.lines.some(l => l.includes('$ npm cache clean --force')));
  const onDisk = await A.getExecution(rec.id, d);
  assert.equal(onDisk.status, 'succeeded');
  assert.equal(onDisk.plan.planId, plan.planId, '记录含计划快照');
  assert.ok(onDisk.lines.length > 0);
  assert.deepEqual((await A.history(d)).map(r => r.id), [rec.id]);
  assert.equal(A.lockState().locked, false);
  await assert.rejects(A.executePlan(plan.planId, '清理 npm 缓存', mkio(), d), /计划不存在/, '计划只能用一次');
});

test('cache.go-clean：只清 GOCACHE，命令为 go clean -cache，核验目录缩小/消失', async () => {
  const dir = await caseDir('go');
  const bin = path.join(dir, 'go', 'bin');
  const goCmd = path.join(bin, 'go.cmd');
  await writeFile(goCmd, '@echo off\r\nrem fixture\r\n');
  const cache = path.join(dir, 'go-build');
  await writeFile(path.join(cache, 'aa', 'blob'), Buffer.alloc(64 * 1024, 1));
  const scan = scanOf({
    devenv: { tools: [{ id: 'go', found: true, path: goCmd }] },
    space: { targets: [{ id: 'go-build-cache', name: 'Go 构建缓存', path: cache, exists: true, category: 'cache', tier: 'B', allocatedBytes: 65536, complete: true }] },
  });
  const runShim = stubRunner(async (file, args) => {
    const line = args.join(' ');
    if (line === 'env GOCACHE') return { stdout: `${cache}\r\n` };
    if (line === 'version') return { stdout: 'go version go1.23.0 windows/amd64\n' };
    if (line === 'clean -cache') {
      await fsp.rm(cache, { recursive: true, force: true });
      return { stdout: '' };
    }
    return null;
  });
  const d = depsFor(dir, { scan, runShim });
  const plan = await A.createPlan('cache.go-clean', {}, d);
  assert.equal(plan.blocked, false, JSON.stringify(plan.prechecks));
  assert.equal(plan.confirmPhrase, '清理 Go 构建缓存');
  assert.deepEqual(plan.commands.map(c => [c.file, c.args]), [[goCmd, ['clean', '-cache']]]);
  assert.equal(plan.expectedGainBytes, 65536);
  const rec = await A.executePlan(plan.planId, '清理 Go 构建缓存', mkio(), d);
  assert.equal(rec.status, 'succeeded', JSON.stringify(rec.verify));
  assert.ok(!fs.existsSync(cache), 'GOCACHE 已被清理');
  assert.deepEqual(runShim.calls.filter(c => c.args[0] === 'clean').map(c => c.args), [['clean', '-cache']]);
});

test('确认短语不符被拒，且不执行任何命令、不留执行记录', async () => {
  const dir = await caseDir('confirm');
  const fx = await npmFixture(dir);
  const d = depsFor(dir, { scan: fx.scan, runShim: fx.runShim });
  const plan = await A.createPlan('cache.npm-clean', {}, d);
  for (const bad of ['', '清理npm缓存', '清理 npm 缓存 ', '清理 NPM 缓存', '清理 npm 内容缓存']) {
    await assert.rejects(A.executePlan(plan.planId, bad, mkio(), d), e => e.code === 'CONFIRM_MISMATCH');
  }
  assert.equal(fx.runShim.calls.filter(c => c.args[0] === 'cache').length, 0);
  assert.ok(fs.existsSync(fx.cacache));
  assert.deepEqual(await A.history(d), []);
});

test('过期计划被拒', async () => {
  const dir = await caseDir('expired');
  const fx = await npmFixture(dir);
  let now = T0;
  const d = depsFor(dir, { scan: fx.scan, runShim: fx.runShim, now: () => now });
  const plan = await A.createPlan('cache.npm-clean', {}, d);
  assert.equal(Date.parse(plan.expiresAt) - Date.parse(plan.createdAt), BASE_CONFIG.thresholds.planTtlSeconds * 1000);
  now = Date.parse(plan.expiresAt) + 1;
  await assert.rejects(A.executePlan(plan.planId, '清理 npm 缓存', mkio(), d), e => e.code === 'EXPIRED' && /过期/.test(e.message));
  assert.ok(fs.existsSync(fx.cacache));
});

test('fingerprint 漂移被拒：计划后包装器被改动', async () => {
  const dir = await caseDir('drift');
  const fx = await wrapperFixture(dir);
  const d = depsFor(dir, { scan: fx.scan });
  const plan = await A.createPlan('entry.quarantine-wrapper', { command: 'gemini' }, d);
  assert.equal(plan.blocked, false);
  const old = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(path.join(fx.bin, 'gemini.cmd'), old, old);
  await assert.rejects(A.executePlan(plan.planId, '隔离 gemini 失效入口', mkio(), d), /现场已变化，请重新生成计划/);
  assert.ok(fs.existsSync(path.join(fx.bin, 'gemini.cmd')), '没有改名');
  assert.equal(A.lockState().locked, false);
});

test('blocked 计划被拒：包管理器正在运行', async () => {
  const dir = await caseDir('blocked');
  const fx = await npmFixture(dir);
  const guard = { ...quietGuard(), managerBusy: async () => ({ busy: true, pids: [4242], procs: [{ pid: 4242, name: 'node.exe' }], error: null }) };
  const d = depsFor(dir, { scan: fx.scan, runShim: fx.runShim, guard });
  const plan = await A.createPlan('cache.npm-clean', {}, d);
  assert.equal(plan.blocked, true);
  const busy = plan.prechecks.find(c => c.name.includes('没有正在运行'));
  assert.equal(busy.ok, false);
  assert.equal(busy.blocking, true);
  await assert.rejects(A.executePlan(plan.planId, '清理 npm 缓存', mkio(), d), e => e.code === 'BLOCKED');
  assert.equal(fx.runShim.calls.filter(c => c.args[0] === 'cache').length, 0);
  assert.equal(A.lockState().locked, false);

  // 有进程从缓存目录运行（如 uvx 环境）同样阻断
  const guard2 = { ...quietGuard(), processesUnder: async () => ({ ok: true, processes: [{ pid: 77, name: 'python.exe', exePath: path.join(fx.cacache, 'python.exe') }], unknownExe: 0, error: null }) };
  const p2 = await A.createPlan('cache.npm-clean', {}, { ...d, guard: guard2 });
  assert.equal(p2.blocked, true);
  assert.ok(p2.prechecks.some(c => c.name.includes('缓存目录') && !c.ok && c.detail.includes('python.exe(77)')));
});

test('执行成功但核验未通过：状态 verify-failed，错误里列出未通过的检查', async () => {
  const dir = await caseDir('verify-failed');
  const fx = await npmFixture(dir);
  const runShim = stubRunner(async (file, args) => (args[0] === '--version' ? { code: 1, stderr: 'boom' } : fx.runShim(file, args)));
  const d = depsFor(dir, { scan: fx.scan, runShim });
  const plan = await A.createPlan('cache.npm-clean', {}, d);
  const rec = await A.executePlan(plan.planId, '清理 npm 缓存', mkio(), d);
  assert.equal(rec.status, 'verify-failed');
  assert.match(rec.error, /执行后核验未通过：npm 仍可运行/);
  assert.equal((await A.getExecution(rec.id, d)).status, 'verify-failed');
  assert.equal(A.lockState().locked, false);
});

test('互斥锁：执行异常写入失败记录并释放锁；执行中另一个变更被拒；跨进程锁文件', async () => {
  const dir = await caseDir('mutex');
  // 1) 执行阶段抛异常
  const fx = await npmFixture(dir, { onClean: async () => { throw new Error('模拟崩溃'); } });
  const d = depsFor(dir, { scan: fx.scan, runShim: fx.runShim });
  const p1 = await A.createPlan('cache.npm-clean', {}, d);
  const r1 = await A.executePlan(p1.planId, '清理 npm 缓存', mkio(), d);
  assert.equal(r1.status, 'failed');
  assert.match(r1.error, /执行异常：模拟崩溃/);
  assert.equal((await A.getExecution(r1.id, d)).status, 'failed', '异常也写进记录');
  assert.equal(A.lockState().locked, false);
  assert.ok(!fs.existsSync(path.join(d.dirs.actions, '.lock')));

  // 2) 执行中的第二个变更被拒
  const dir2 = await caseDir('mutex2');
  let release;
  const gate = new Promise(r => { release = r; });
  let entered;
  const inside = new Promise(r => { entered = r; });
  const fx2 = await npmFixture(dir2, { onClean: async () => { entered(); await gate; } });
  const d2 = depsFor(dir2, { scan: fx2.scan, runShim: fx2.runShim });
  const pa = await A.createPlan('cache.npm-clean', {}, d2);
  const pb = await A.createPlan('cache.npm-clean', {}, d2);
  const running = A.executePlan(pa.planId, '清理 npm 缓存', mkio(), d2);
  await inside;
  assert.equal(A.lockState().locked, true);
  assert.ok(fs.existsSync(path.join(d2.dirs.actions, '.lock')));
  await assert.rejects(A.executePlan(pb.planId, '清理 npm 缓存', mkio(), d2), e => e.code === 'BUSY');
  release();
  assert.equal((await running).status, 'succeeded');
  assert.equal(A.lockState().locked, false);
  assert.ok(!fs.existsSync(path.join(d2.dirs.actions, '.lock')));

  // 3) 另一个仍存活进程持有的锁文件 → 拒绝；已退出进程留下的锁 → 接管
  const dir3 = await caseDir('mutex3');
  const fx3 = await npmFixture(dir3);
  const d3 = depsFor(dir3, { scan: fx3.scan, runShim: fx3.runShim });
  const lockFile = path.join(d3.dirs.actions, '.lock');
  await writeFile(lockFile, JSON.stringify({ pid: process.ppid, token: 'other', title: '另一个实例' }));
  const pc = await A.createPlan('cache.npm-clean', {}, d3);
  await assert.rejects(A.executePlan(pc.planId, '清理 npm 缓存', mkio(), d3), e => e.code === 'BUSY');
  assert.ok(fs.existsSync(fx3.cacache));
  await writeFile(lockFile, JSON.stringify({ pid: 2147483644, token: 'dead' }));
  const rc = await A.executePlan(pc.planId, '清理 npm 缓存', mkio(), d3);
  assert.equal(rc.status, 'succeeded');
  assert.ok(!fs.existsSync(lockFile));

  // PID 被系统复用：锁里登记的进程启动时间与现在占用该 PID 的进程对不上，按陈旧锁接管
  await writeFile(fx3.cacache + path.sep + 'again.bin', 'x');
  await writeFile(lockFile, JSON.stringify({ pid: process.ppid, procStart: 1000, token: 'reused', title: '崩溃前的实例' }));
  const d4 = { ...d3, processStartMs: async pid => (pid === process.ppid ? Date.now() - 60000 : null) };
  const pd = await A.createPlan('cache.npm-clean', {}, d4);
  const rd = await A.executePlan(pd.planId, '清理 npm 缓存', mkio(), d4);
  assert.equal(rd.status, 'succeeded', 'PID 复用的旧锁不应锁死后续动作');
  // 启动时间一致：确实是另一个活着的实例，必须拒绝
  await writeFile(lockFile, JSON.stringify({ pid: process.ppid, procStart: 5000000, token: 'live', title: '另一个实例' }));
  const d5 = { ...d3, processStartMs: async () => 5000000 + 1200 };
  const pe = await A.createPlan('cache.npm-clean', {}, d5);
  await assert.rejects(A.executePlan(pe.planId, '清理 npm 缓存', mkio(), d5), e => e.code === 'BUSY');
  fs.rmSync(lockFile, { force: true });
});

test('计划一次性语义：盘上文件被另一进程删除后，内存缓存不能让计划复活', async () => {
  const dir = await caseDir('plan-consumed');
  const fx = await npmFixture(dir);
  const d = depsFor(dir, { scan: fx.scan, runShim: fx.runShim });
  const plan = await A.createPlan('cache.npm-clean', {}, d);
  assert.ok(await A.loadPlan(plan.planId, d), '先放进内存缓存');
  // 模拟另一个进程执行后删除计划文件
  fs.rmSync(path.join(d.dirs.actions, 'plans', `${plan.planId}.json`));
  assert.equal(await A.loadPlan(plan.planId, d), null);
  await assert.rejects(A.executePlan(plan.planId, '清理 npm 缓存', mkio(), d), e => e.code === 'NO_PLAN');
  assert.ok(fs.existsSync(fx.cacache), '不得执行已被消费的计划');
});

test('变更型动作的确认短语为空时拒绝生成计划', async () => {
  const dir = await caseDir('empty-confirm');
  const fx = await npmFixture(dir);
  const d = depsFor(dir, { scan: fx.scan, runShim: fx.runShim });
  const def = catalog.get('cache.npm-clean');
  const original = def.confirm;
  def.confirm = () => '   ';
  try {
    await assert.rejects(A.createPlan('cache.npm-clean', {}, d), e => e.code === 'NO_CONFIRM_PHRASE');
    const plansDir = path.join(d.dirs.actions, 'plans');
    assert.equal(fs.existsSync(plansDir) ? fs.readdirSync(plansDir).length : 0, 0, '被拒绝的计划不得落盘');
  } finally {
    def.confirm = original;
  }
});

// ---------- 入口治理 ----------

test('entry.quarantine-wrapper：夹具上只改名目标缺失的包装器，回滚遇占用拒绝，之后可恢复', async () => {
  const dir = await caseDir('wrapper');
  const fx = await wrapperFixture(dir);
  const d = depsFor(dir, { scan: fx.scan });
  const before = fs.readFileSync(path.join(fx.bin, 'gemini.cmd'), 'utf8');
  const plan = await A.createPlan('entry.quarantine-wrapper', { command: 'gemini' }, d);
  assert.equal(plan.risk, 'low');
  assert.equal(plan.tier, null);
  assert.deepEqual(plan.targets.map(t => path.basename(t.path)), ['gemini', 'gemini.cmd']);
  assert.ok(plan.keep.some(k => k.includes('gemini.ps1') && k.includes('目标仍存在')));
  const rec = await A.executePlan(plan.planId, '隔离 gemini 失效入口', mkio(), d);
  assert.equal(rec.status, 'succeeded', JSON.stringify(rec.verify));
  for (const n of ['gemini', 'gemini.cmd']) {
    assert.ok(!fs.existsSync(path.join(fx.bin, n)));
    assert.ok(fs.existsSync(path.join(fx.bin, `${n}${Q.WRAPPER_TAG}`)));
  }
  assert.ok(fs.existsSync(path.join(fx.bin, 'gemini.ps1')));
  assert.equal(rec.undo.renames.length, 2);

  await assert.rejects(A.rollback(rec.id, '回滚', mkio(), d), e => e.code === 'CONFIRM_MISMATCH');
  const phrase = `回滚 ${rec.id.slice(0, 6)}`;
  await writeFile(path.join(fx.bin, 'gemini.cmd'), 'new');
  const blocked = await A.rollback(rec.id, phrase, mkio(), d);
  assert.equal(blocked.ok, false);
  assert.match(blocked.summary, /原名已被占用/);
  assert.equal((await A.getExecution(rec.id, d)).rollback.status, 'failed');
  assert.ok(fs.existsSync(path.join(fx.bin, `gemini${Q.WRAPPER_TAG}`)), '整体拒绝，没有部分恢复');

  await fsp.unlink(path.join(fx.bin, 'gemini.cmd'));
  const ok = await A.rollback(rec.id, phrase, mkio(), d);
  assert.equal(ok.ok, true, ok.summary);
  assert.equal(fs.readFileSync(path.join(fx.bin, 'gemini.cmd'), 'utf8'), before);
  assert.ok(fs.existsSync(path.join(fx.bin, 'gemini')));
  const after = await A.getExecution(rec.id, d);
  assert.equal(after.rolledBack, true);
  assert.equal(after.rollback.status, 'succeeded');
  await assert.rejects(A.rollback(rec.id, phrase, mkio(), d), e => e.code === 'ROLLED_BACK');
  assert.equal(A.lockState().locked, false);
});

test('entry.reinstall：失效包装器排在 PATH 前面时阻断；隔离后可安装，回滚执行 npm uninstall', async () => {
  const dir = await caseDir('reinstall');
  const fx = await wrapperFixture(dir);
  const npmCmd = path.join(dir, 'nodejs', 'npm.cmd');
  await writeFile(npmCmd, '@echo off\r\n');
  const prefix = path.join(dir, 'npm-global');
  await fsp.mkdir(prefix, { recursive: true });
  const scan = clone(fx.scan);
  scan.sections.devenv = { status: 'ok', data: { tools: [{ id: 'node', found: true, path: path.join(dir, 'nodejs', 'node.exe') }, { id: 'npm', found: true, path: npmCmd }] }, evidence: [], limits: [], errors: [] };
  scan.sections.agents.data.pathDirs.push({ index: 3, dir: prefix, scope: 'user', exists: true });
  let currentPrefix = prefix;
  const installedAt = new Map();
  const runShim = stubRunner(async (file, args) => {
    const line = args.join(' ');
    if (line === 'prefix -g') return { stdout: `${currentPrefix}\n` };
    if (args[0] === 'ls') {
      const at = args.includes('--prefix') ? args[args.indexOf('--prefix') + 1] : currentPrefix;
      const v = installedAt.get(at) || null;
      return { stdout: JSON.stringify(v ? { dependencies: { '@google/gemini-cli': { version: v } } } : {}) };
    }
    if (line === 'install -g @google/gemini-cli') { installedAt.set(currentPrefix, '0.9.0'); await writeFile(path.join(currentPrefix, 'gemini.cmd'), '@echo off'); return { stdout: 'added 1 package' }; }
    if (file.endsWith('gemini.cmd') && line === '--version') return { stdout: '0.9.0\n' };
    if (args[0] === 'uninstall') {
      const at = args.includes('--prefix') ? args[args.indexOf('--prefix') + 1] : currentPrefix;
      installedAt.delete(at);
      return { stdout: 'removed 1 package' };
    }
    return null;
  });
  const d = depsFor(dir, { scan, runShim });
  const p1 = await A.createPlan('entry.reinstall', { command: 'gemini' }, d);
  assert.equal(p1.confirmPhrase, '重新安装 gemini');
  assert.equal(p1.blocked, true, '失效包装器仍在且排在 npm 全局目录之前');
  assert.ok(p1.prechecks.some(c => !c.ok && c.blocking && c.detail.includes('请先执行')));
  assert.deepEqual(p1.commands[0].args, ['install', '-g', '@google/gemini-cli']);
  for (const a of p1.commands[0].args) assert.ok(H.SHIM_SAFE_ARG.test(a), `runShim 安全字符校验：${a}`);

  await fsp.rename(path.join(fx.bin, 'gemini.cmd'), path.join(fx.bin, `gemini.cmd${Q.WRAPPER_TAG}`));
  await fsp.rename(path.join(fx.bin, 'gemini'), path.join(fx.bin, `gemini${Q.WRAPPER_TAG}`));
  const p2 = await A.createPlan('entry.reinstall', { command: 'gemini' }, d);
  assert.equal(p2.blocked, false, JSON.stringify(p2.prechecks));
  const rec = await A.executePlan(p2.planId, '重新安装 gemini', mkio(), d);
  assert.equal(rec.status, 'succeeded', JSON.stringify(rec.verify));
  assert.deepEqual(rec.undo, { npm: npmCmd, uninstall: '@google/gemini-cli', prefix, installedVersion: '0.9.0', versionError: null });
  const rb = await A.rollback(rec.id, `回滚 ${rec.id.slice(0, 6)}`, mkio(), d);
  assert.equal(rb.ok, true, rb.summary);
  assert.deepEqual(runShim.calls.at(-1).args, ['uninstall', '-g', '--prefix', prefix, '@google/gemini-cli'], '卸载必须绑定安装时的前缀');

  // 安装后用户升级了版本：回滚必须拒绝卸载，而不是删掉新版本
  const p3 = await A.createPlan('entry.reinstall', { command: 'gemini' }, d);
  const rec3 = await A.executePlan(p3.planId, '重新安装 gemini', mkio(), d);
  assert.equal(rec3.status, 'succeeded');
  installedAt.set(prefix, '1.0.0');
  const callsBefore = runShim.calls.length;
  const rb2 = await A.rollback(rec3.id, `回滚 ${rec3.id.slice(0, 6)}`, mkio(), d);
  assert.equal(rb2.ok, false);
  assert.match(rb2.summary, /不同.*拒绝/);
  assert.equal(runShim.calls.slice(callsBefore).filter(c => c.args[0] === 'uninstall').length, 0, '拒绝后不应执行卸载');
  assert.equal(installedAt.get(prefix), '1.0.0');

  // 用户把 npm 全局前缀改到别处后安装：记录安装时实际前缀；之后前缀又被改回，回滚仍锁定记录里的那份
  const other = path.join(dir, 'npm-other');
  await fsp.mkdir(other, { recursive: true });
  currentPrefix = other;
  const p4 = await A.createPlan('entry.reinstall', { command: 'gemini' }, d);
  assert.equal(p4.blocked, false, JSON.stringify(p4.prechecks));
  const rec4 = await A.executePlan(p4.planId, '重新安装 gemini', mkio(), d);
  assert.equal(rec4.status, 'succeeded', JSON.stringify(rec4.verify));
  assert.equal(rec4.undo.prefix, other, '回滚绑定的是安装后实际使用的前缀');
  currentPrefix = prefix;
  const callsBefore4 = runShim.calls.length;
  const rb3 = await A.rollback(rec4.id, `回滚 ${rec4.id.slice(0, 6)}`, mkio(), d);
  assert.equal(rb3.ok, true, rb3.summary);
  const tail = runShim.calls.slice(callsBefore4);
  const un = tail.filter(c => c.args[0] === 'uninstall').at(-1);
  assert.deepEqual(un.args, ['uninstall', '-g', '--prefix', other, '@google/gemini-cli'], '不得按当前默认前缀卸载另一份安装');
  for (const c of tail.filter(x => x.args[0] === 'ls')) {
    assert.equal(c.args[c.args.indexOf('--prefix') + 1], other, '核对也必须带原前缀');
  }
});

test('winget 安装回滚：安装后版本被升级时拒绝卸载', async () => {
  const def = catalog.get('tools.install-wiztree');
  let version = '26.00';
  const calls = [];
  const env = {
    run: async (file, args) => {
      calls.push([file, ...args]);
      if (args[0] === 'list') {
        return { code: 0, stdout: `WizTree  AntibodySoftware.WizTree  ${version}  26.10  winget\n`, stderr: '', error: null, timedOut: false, truncated: false, ms: 1 };
      }
      return { code: 0, stdout: '', stderr: '', error: null, timedOut: false, truncated: false, ms: 1 };
    },
  };
  const plan = { commands: [{ display: 'winget install', file: process.execPath, args: ['install', '--id', 'AntibodySoftware.WizTree'] }] };
  const io = { log: () => {} };
  const rec = await def.execute(env, plan, io);
  assert.equal(rec.ok, true);
  assert.equal(rec.undo.installedVersion, '26.00');
  version = '26.10';
  const before = calls.length;
  const rb = await def.rollback(env, { undo: rec.undo }, io);
  assert.equal(rb.ok, false);
  assert.match(rb.summary, /不同（可能已被升级）/);
  assert.equal(calls.slice(before).filter(c => c[1] === 'uninstall').length, 0, '不应执行 winget uninstall');
});

test('entry.remove-duplicate：快捷方式引用这份安装时阻断，命令与回滚为 pnpm remove/add；安装不在 pnpm 全局根内时阻断', async () => {
  const dir = await caseDir('dup');
  const nativeExe = path.join(dir, 'kimi-code', 'bin', 'kimi.exe');
  await writeFile(nativeExe, 'MZ');
  const pnpmBin = path.join(dir, 'pnpm', 'bin');
  const pnpmRoot = path.join(dir, 'pnpm', 'global', '5', 'node_modules', '@moonshot', 'kimi-cli');
  await writeFile(path.join(pnpmRoot, 'dist', 'kimi.js'), '//');
  await writeFile(path.join(pnpmBin, 'kimi.cmd'), CMD_SHIM('../global/5/node_modules/@moonshot/kimi-cli/dist/kimi.js'));
  const pnpmCmd = path.join(dir, 'pnpm', 'pnpm.cmd');
  await writeFile(pnpmCmd, '@echo off');
  const scan = scanOf({
    devenv: { tools: [{ id: 'pnpm', found: true, path: pnpmCmd, allPaths: [] }] },
    agents: {
      cli: [{
        id: 'kimi', name: 'Kimi Code CLI', command: 'kimi', status: 'ok', primary: nativeExe, version: '0.36.0',
        resolutions: [
          { path: nativeExe, dir: path.dirname(nativeExe), ext: '.exe', pathIndex: 0, kind: 'native', manager: 'native', wrapperTarget: null, targetExists: null },
          { path: path.join(pnpmBin, 'kimi.cmd'), dir: pnpmBin, ext: '.cmd', pathIndex: 2, kind: 'wrapper', manager: 'pnpm', wrapperTarget: path.join(pnpmRoot, 'dist', 'kimi.js'), targetExists: true },
        ],
        installs: [
          { manager: 'native', packageName: null, version: '0.36.0', root: path.dirname(path.dirname(nativeExe)), onPath: true, removeCommand: null },
          { manager: 'pnpm', packageName: '@moonshot/kimi-cli', version: '0.22.1', root: pnpmRoot, onPath: true, removeCommand: 'pnpm remove -g @moonshot/kimi-cli' },
        ],
        issues: [],
      }],
      pathDirs: [],
    },
  });
  const config = clone(BASE_CONFIG);
  config.managementTools.find(t => t.id === 'version-center').root = path.join(dir, 'update');
  let hits = [{ kind: 'shortcut', path: 'C:\\fixture\\Kimi 旧版.lnk' }];
  const seen = [];
  const pwshJson = async (script, opts) => {
    if (script.includes('CreateShortcut')) {
      assert.ok(!/\.Save\(/.test(script), '快捷方式只读，绝不调用 Save()');
      seen.push(JSON.parse(opts.env.CM_NEEDLES));
      return { ok: true, data: { hits, shortcuts: 7, tasks: 4, taskError: null }, error: null };
    }
    return pwshJsonStub(script);
  };
  let pnpmGlobalRoot = path.join(dir, 'pnpm', 'global', '5');
  const runShim = stubRunner(async (file, args) => (args.join(' ') === 'root -g' ? { stdout: pnpmGlobalRoot + String.fromCharCode(10) } : null));
  const d = depsFor(dir, { scan, config, pwshJson, runShim });
  const params = { command: 'kimi', manager: 'pnpm', packageName: '@moonshot/kimi-cli' };
  const p1 = await A.createPlan('entry.remove-duplicate', params, d);
  assert.equal(p1.confirmPhrase, '移除 kimi 的 pnpm 副本');
  assert.equal(p1.blocked, true);
  assert.ok(p1.prechecks.some(c => c.name.includes('快捷方式') && !c.ok && c.blocking));
  assert.ok(seen[0].some(n => U.norm(n) === U.norm(pnpmRoot)), '以安装根路径为匹配针');
  assert.deepEqual(p1.commands.map(c => [c.file, c.args]), [[pnpmCmd, ['remove', '-g', '@moonshot/kimi-cli']]]);
  assert.equal(p1.rollback, 'pnpm add -g @moonshot/kimi-cli@0.22.1');
  hits = [];
  const p2 = await A.createPlan('entry.remove-duplicate', params, d);
  assert.equal(p2.blocked, false, JSON.stringify(p2.prechecks.filter(c => !c.ok)));
  // pnpm remove -g 只作用于 pnpm 全局根：安装若不在根内（例如其实是 npm 以 pnpm 目录为 prefix 装的），必须阻断
  pnpmGlobalRoot = path.join(dir, 'elsewhere', 'global');
  const p3 = await A.createPlan('entry.remove-duplicate', params, d);
  assert.equal(p3.blocked, true);
  assert.ok(p3.prechecks.some(c => c.name.includes('pnpm 全局根') && !c.ok && c.blocking));
  await assert.rejects(A.createPlan('entry.remove-duplicate', { ...params, manager: 'yarn' }, d), /只支持 pnpm 或 npm/);
});

test('entry.remove-duplicate 回滚：旧记录从 --prefix 恢复查询位置，已安装不同版本时拒绝覆盖', async () => {
  const def = catalog.get('entry.remove-duplicate');
  const prefix = path.join(await caseDir('dup-rb'), 'prefix with space');
  const spec = '@moonshot/kimi-cli@0.22.1';
  const calls = [];
  let current = null;
  const env = {
    run: async (file, args) => {
      calls.push(args);
      if (args[0] === 'ls') {
        return { code: 0, stdout: JSON.stringify(current ? { dependencies: { '@moonshot/kimi-cli': { version: current } } } : {}), stderr: '', error: null, timedOut: false, truncated: false, ms: 1 };
      }
      return { code: 0, stdout: '', stderr: '', error: null, timedOut: false, truncated: false, ms: 1 };
    },
  };
  const io = { log: () => {} };
  // 旧记录没有 undo.prefix，只能从 addArgs 的 --prefix 恢复；路径含空格也必须能查询（这里走 .exe 直跑）。
  const undo = { manager: 'npm', file: process.execPath, args: ['install', '-g', '--prefix', prefix, spec], packageName: '@moonshot/kimi-cli', version: '0.22.1' };
  const ok = await def.rollback(env, { undo }, io);
  assert.equal(ok.ok, true, ok.summary);
  assert.ok(calls.some(a => a[0] === 'install' && a.includes(prefix)));
  current = '0.23.0';
  const blocked = await def.rollback(env, { undo }, io);
  assert.equal(blocked.ok, false);
  assert.match(blocked.summary, /不同.*拒绝覆盖/);
});

test('entry.remove-duplicate：npm 以非默认 prefix 安装的副本用 npm uninstall -g --prefix，回滚用同一 prefix 重装', async () => {
  const dir = await caseDir('dup-npm');
  const nativeExe = path.join(dir, 'kimi-code', 'bin', 'kimi.exe');
  await writeFile(nativeExe, 'MZ');
  const prefix = path.join(dir, 'pnpm', 'bin');
  const root = path.join(prefix, 'node_modules', '@moonshot', 'kimi-cli');
  await writeFile(path.join(root, 'dist', 'kimi.js'), '//');
  const npmCmd = path.join(dir, 'nodejs', 'npm.cmd');
  await writeFile(npmCmd, '@echo off');
  const scan = scanOf({
    devenv: { tools: [{ id: 'npm', found: true, path: npmCmd, allPaths: [] }] },
    agents: { cli: [{
      id: 'kimi', name: 'Kimi Code CLI', command: 'kimi', status: 'ok', primary: nativeExe, version: '0.36.0',
      resolutions: [{ path: nativeExe, dir: path.dirname(nativeExe), ext: '.exe', pathIndex: 0, kind: 'native', manager: 'native', wrapperTarget: null, targetExists: null }],
      installs: [
        { manager: 'native', packageName: null, version: '0.36.0', root: path.dirname(path.dirname(nativeExe)), onPath: true, npmPrefix: null },
        { manager: 'npm', packageName: '@moonshot/kimi-cli', version: '0.22.1', root, onPath: true, npmPrefix: prefix },
      ], issues: [] }], pathDirs: [] },
  });
  const config = clone(BASE_CONFIG);
  config.managementTools.find(t => t.id === 'version-center').root = path.join(dir, 'update');
  const pwshJson = async script => (script.includes('CreateShortcut') ? { ok: true, data: { hits: [], shortcuts: 0, tasks: 0, taskError: null }, error: null } : pwshJsonStub(script));
  const runShim = stubRunner(async (file, args) => {
    if (args[0] === 'uninstall') { fs.rmSync(root, { recursive: true, force: true }); return { stdout: 'removed 1 package' }; }
    return null;
  });
  const run = stubRunner(async () => null);
  const d = depsFor(dir, { scan, config, pwshJson, runShim, run });
  const params = { command: 'kimi', manager: 'npm', packageName: '@moonshot/kimi-cli' };
  const plan = await A.createPlan('entry.remove-duplicate', params, d);
  assert.equal(plan.blocked, false, JSON.stringify(plan.prechecks.filter(c => !c.ok)));
  assert.deepEqual(plan.commands.map(c => [c.file, c.args]), [[npmCmd, ['uninstall', '-g', '--prefix', prefix, '@moonshot/kimi-cli']]]);
  assert.equal(plan.rollback, `npm install -g --prefix ${prefix} @moonshot/kimi-cli@0.22.1`);
  // 默认 prefix 的 npm 副本不提供自动移除
  scan.sections.agents.data.cli[0].installs[1].npmPrefix = null;
  await assert.rejects(A.createPlan('entry.remove-duplicate', params, d), /没有这份 npm 安装|默认 prefix/);
});

// ---------- 隔离、回滚与永久删除 ----------

test('build.quarantine：夹具上隔离 / 回滚 / 再隔离 / purge，junction 只删链接不删目标', async () => {
  const dir = await caseDir('build');
  const repo = path.join(dir, 'repo');
  const target = path.join(repo, 'target');
  await writeFile(path.join(repo, 'Cargo.toml'), '[package]');
  await writeFile(path.join(target, 'debug', 'app.exe'), 'MZ');
  await writeFile(path.join(target, 'debug', 'deps', 'lib.rlib'), Buffer.alloc(8192, 2));
  const outside = path.join(dir, 'outside');
  await writeFile(path.join(outside, 'keep.txt'), 'must survive');
  fs.symlinkSync(outside, path.join(target, 'link-out'), 'junction');
  const scan = scanOf({
    space: { buildDirs: [{ path: target, kind: 'cargo-target', repo, trackedFiles: 0, ignored: true, allocatedBytes: 16384, logicalBytes: 8194, files: 2, dirs: 3, complete: true }] },
  });
  const git = stubGit();
  let now = T0;
  const d = depsFor(dir, { scan, git, now: () => (now += 1000) });

  const p1 = await A.createPlan('build.quarantine', { path: target }, d);
  assert.equal(p1.blocked, false, JSON.stringify(p1.prechecks));
  assert.equal(p1.confirmPhrase, '隔离构建目录');
  assert.equal(p1.tier, 'B');
  assert.equal(p1.expectedGainBytes, 0, '同卷改名不释放空间');
  assert.ok(git.calls.some(c => c.args[0] === 'ls-files' && c.args.at(-1) === 'target'));
  assert.ok(git.calls.some(c => c.args[0] === 'check-ignore'));
  await assert.rejects(A.createPlan('build.quarantine', { path: path.join(repo, 'other') }, d), /不在最新巡检的构建目录候选中/);

  const r1 = await A.executePlan(p1.planId, '隔离构建目录', mkio(), d);
  assert.equal(r1.status, 'succeeded', JSON.stringify(r1.verify));
  const q1 = r1.undo.moves[0].to;
  // 移到仓库外的容器：<容器根>\<时间戳>\<编码后的原路径>，原仓库里不留任何未跟踪内容
  assert.ok(U.isInside(process.env.CM_QUARANTINE_ROOT, q1), q1);
  assert.equal(path.basename(q1), Q.encodePath(target));
  assert.ok(!U.isInside(repo, q1), '隔离目录不能留在原仓库里');
  assert.ok(r1.verify.checks.some(c => c.name.includes('不在任何 Git 仓库里') && c.ok));
  assert.ok(!fs.existsSync(target));
  assert.ok(fs.lstatSync(path.join(q1, 'link-out')).isSymbolicLink(), 'junction 随目录一起改名，未被跟随');

  const rb = await A.rollback(r1.id, `回滚 ${r1.id.slice(0, 6)}`, mkio(), d);
  assert.equal(rb.ok, true, rb.summary);
  assert.ok(fs.existsSync(path.join(target, 'debug', 'app.exe')));
  assert.ok(!fs.existsSync(q1));
  const pb = await A.createPlan('quarantine.purge', { execId: r1.id }, d);
  assert.equal(pb.blocked, true, '已回滚的记录不能永久删除');

  const p2 = await A.createPlan('build.quarantine', { path: target }, d);
  const r2 = await A.executePlan(p2.planId, '隔离构建目录', mkio(), d);
  assert.equal(r2.status, 'succeeded');
  const q2 = r2.undo.moves[0].to;

  const pp = await A.createPlan('quarantine.purge', { execId: r2.id }, d);
  assert.equal(pp.risk, 'high');
  assert.equal(pp.confirmPhrase, '永久删除隔离目录');
  assert.equal(pp.blocked, false, JSON.stringify(pp.prechecks.filter(c => !c.ok)));
  assert.deepEqual(pp.targets.map(t => t.path), [q2]);
  await assert.rejects(A.executePlan(pp.planId, '隔离构建目录', mkio(), d), e => e.code === 'CONFIRM_MISMATCH');
  const rp = await A.executePlan(pp.planId, '永久删除隔离目录', mkio(), d);
  assert.equal(rp.status, 'succeeded', JSON.stringify(rp.verify));
  assert.equal(rp.details.linksRemoved, 1);
  assert.ok(!fs.existsSync(q2));
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'must survive', 'junction 目标完好');
  const src = await A.getExecution(r2.id, d);
  assert.equal(src.purged, true);
  assert.equal(src.purgedBy, rp.id);
  await assert.rejects(A.rollback(r2.id, `回滚 ${r2.id.slice(0, 6)}`, mkio(), d), e => e.code === 'PURGED');
  const again = await A.createPlan('quarantine.purge', { execId: r2.id }, d);
  assert.equal(again.blocked, true, '不能重复永久删除');
});

test('quarantine.purge 底层：拒绝未登记路径与非隔离路径；rm 遇 junction 只删链接', async () => {
  const dir = await caseDir('purge-unit');
  const plain = path.join(dir, 'plain');
  await writeFile(path.join(plain, 'a.txt'));
  let r = await Q.purge([plain], [plain]);
  assert.equal(r.ok, false);
  assert.match(r.summary, /不是本工具的隔离路径/);
  const quar = path.join(dir, `x${Q.QUAR_TAG}-20261015-000000`);
  await writeFile(path.join(quar, 'a.txt'));
  r = await Q.purge([quar], []);
  assert.equal(r.ok, false);
  assert.match(r.summary, /没有登记/);
  assert.ok(fs.existsSync(quar));
  const victim = path.join(dir, 'victim');
  await writeFile(path.join(victim, 'v.txt'), 'v');
  await fsp.mkdir(path.join(quar, 'nested'), { recursive: true });
  fs.symlinkSync(victim, path.join(quar, 'nested', 'j'), 'junction');
  r = await Q.purge([quar], [quar]);
  assert.equal(r.ok, true, r.summary);
  assert.equal(r.linksRemoved, 1);
  assert.ok(!fs.existsSync(quar));
  assert.equal(fs.readFileSync(path.join(victim, 'v.txt'), 'utf8'), 'v');
});

test('codex.quarantine-old：保留 current 与上一版，移到同卷 .cm-quarantine 后可回滚', async () => {
  const dir = await caseDir('codex');
  const root = path.join(dir, 'standalone');
  const rel = path.join(root, 'releases');
  for (const v of ['1.0.0', '1.1.0', '1.2.0']) await writeFile(path.join(rel, v, 'bin', 'codex.exe'), `MZ ${v}`);
  fs.symlinkSync(path.join(rel, '1.2.0'), path.join(root, 'current'), 'junction');
  const config = clone(BASE_CONFIG);
  config.codexStandalone = { root, keep: 2 };
  const v = (name, keep, isCurrent = false) => ({ name, path: path.join(rel, name), allocatedBytes: 4096, isCurrent, keep });
  const scan = scanOf({ space: { codexStandalone: { root, current: path.join(rel, '1.2.0'), versions: [v('1.2.0', true, true), v('1.1.0', true), v('1.0.0', false)] } } });
  const d = depsFor(dir, { scan, config });
  const plan = await A.createPlan('codex.quarantine-old', {}, d);
  assert.equal(plan.blocked, false, JSON.stringify(plan.prechecks.filter(c => !c.ok)));
  assert.deepEqual(plan.targets.map(t => t.path), [path.join(rel, '1.0.0')]);
  assert.ok(plan.keep.some(k => k.includes('1.2.0')) && plan.keep.some(k => k.includes('1.1.0')));
  const rec = await A.executePlan(plan.planId, '隔离旧版 Codex', mkio(), d);
  assert.equal(rec.status, 'succeeded', JSON.stringify(rec.verify));
  const to = rec.undo.moves[0].to;
  assert.ok(U.isInside(path.join(root, Q.QUAR_TAG), to));
  assert.ok(!fs.existsSync(path.join(rel, '1.0.0')));
  assert.ok(fs.existsSync(path.join(rel, '1.1.0')) && fs.existsSync(path.join(root, 'current', 'bin', 'codex.exe')));
  const rb = await A.rollback(rec.id, `回滚 ${rec.id.slice(0, 6)}`, mkio(), d);
  assert.equal(rb.ok, true, rb.summary);
  assert.equal(fs.readFileSync(path.join(rel, '1.0.0', 'bin', 'codex.exe'), 'utf8'), 'MZ 1.0.0');
  assert.ok(!fs.existsSync(path.join(root, Q.QUAR_TAG)), '空的隔离容器已移除');
});

// ---------- 导出 ----------

test('export.protect-list：只写 reports/，不占互斥锁，内容含有改动的仓库', async () => {
  const dir = await caseDir('export');
  const scan = scanOf({ git: { repos: [{ path: 'E:\\fixture\\dirty-repo', dirty: true, trackedChanges: 3, untrackedEntries: 2, conflicts: 0, isLinkedWorktree: false, branch: 'main', ahead: 0 }], invalidMarkers: [] } });
  const d = depsFor(dir, { scan });
  const plan = await A.createPlan('export.protect-list', { scanId: scan.id }, d);
  assert.equal(plan.requiresConfirm, false);
  plan.fingerprint = 'tampered';
  const first = A.executePlan(plan.planId, '', mkio(), d);
  await assert.rejects(A.executePlan(plan.planId, '', mkio(), d), e => e.code === 'BUSY', '同一计划重复提交被拒');
  const rec = await first;
  assert.equal(rec.status, 'succeeded', '改动返回的计划对象不影响服务端保存的计划');
  const file = path.join(d.dirs.reports, `${scan.id}-protect.md`);
  assert.ok(fs.readFileSync(file, 'utf8').includes('E:\\fixture\\dirty-repo'));
  await assert.rejects(A.createPlan('export.protect-list', { scanId: '../evil' }, d), /scanId 参数无效/);
});

test('预演计划只返回计算结果：不注册可执行计划，也不写 plans 文件', async () => {
  const dir = await caseDir('ephemeral-plan');
  const scan = scanOf({ git: { repos: [{ path: 'E:\\fixture\\dirty-repo', dirty: true, trackedChanges: 1, untrackedEntries: 0, conflicts: 0, isLinkedWorktree: false, branch: 'main', ahead: 0 }], invalidMarkers: [] } });
  const d = depsFor(dir, { scan, ephemeralPlan: true });
  const plan = await A.createPlan('export.protect-list', { scanId: scan.id }, d);
  assert.ok(plan.planId);
  assert.equal(fs.existsSync(path.join(d.dirs.actions, 'plans')), false, '没有创建计划目录/文件');
  await assert.rejects(A.executePlan(plan.planId, '', mkio(), d), e => e.code === 'NO_PLAN', '预演结果不能直接执行');
});

// ---------- 保护闸门 ----------

test('guard.assertMutable：拒绝盘根、用户目录、受保护路径、系统目录、浅路径与相对路径', async () => {
  const opts = { config: BASE_CONFIG, scan: null, git: stubGit() };
  const kindOf = async (p, o = opts) => {
    try { await G.assertMutable(p, o); return null; } catch (e) { assert.equal(e.code, 'GUARD_REJECTED'); assert.match(e.message, /^拒绝修改/); return e.kind; }
  };
  assert.equal(await kindOf('C:\\'), 'root');
  assert.equal(await kindOf('E:\\'), 'root');
  assert.equal(await kindOf(os.homedir()), 'home');
  assert.equal(await kindOf(path.join(os.homedir(), 'Documents')), 'home');
  assert.equal(await kindOf(path.join(os.homedir(), '.codex', 'sessions')), 'protected');
  assert.equal(await kindOf(path.join(os.homedir(), '.claude', 'projects', 'x')), 'protected');
  assert.equal(await kindOf('C:\\Windows\\System32\\drivers'), 'system');
  assert.equal(await kindOf('C:\\Program Files\\nodejs'), 'system');
  assert.equal(await kindOf('E:\\cm-test-not-exist'), 'shallow');
  assert.equal(await kindOf('relative\\path'), 'invalid');
  assert.equal(await kindOf('\\\\server\\share\\a\\b\\c'), 'invalid');
  assert.equal(await kindOf('E:\\cm-test-not-exist', { ...opts, allow: ['shallow'] }), null, 'shallow 可按目标放行');
  assert.equal(await kindOf(path.join(os.homedir(), '.codex', 'packages', 'standalone', 'releases', '0.0.0-cm-test')), null, '例外目录放行');
});

test('guard.assertMutable：拒绝 .git 目录、Git 工作树根、有改动的仓库，并按真实路径（junction）判断', async () => {
  const dir = await caseDir('guard-git');
  const repo = path.join(dir, 'repo');
  await fsp.mkdir(path.join(repo, '.git', 'objects'), { recursive: true });
  const opts = { config: BASE_CONFIG, scan: null, git: stubGit() };
  const kindOf = async (p, o = opts) => {
    try { await G.assertMutable(p, o); return null; } catch (e) { return e.kind; }
  };
  assert.equal(await kindOf(repo), 'git');
  assert.equal(await kindOf(path.join(repo, '.git', 'objects')), 'git');
  assert.equal(await kindOf(repo, { ...opts, allow: ['git', 'repo'] }), 'git', 'git 规则不可放行');
  const link = path.join(dir, 'link-to-repo');
  fs.symlinkSync(repo, link, 'junction');
  assert.equal(await kindOf(link), 'git', '经 junction 指向仓库也拒绝');

  const wt = path.join(dir, 'worktree-root');
  await fsp.mkdir(wt, { recursive: true });
  assert.equal(await kindOf(wt, { ...opts, git: stubGit({ toplevel: p => p.replace(/\\/g, '/') }) }), 'git');

  const dirty = path.join(dir, 'dirty');
  await fsp.mkdir(path.join(dirty, 'src'), { recursive: true });
  const scan = scanOf({ git: { repos: [{ path: dirty, gitDir: path.join(dirty, '.git'), commonDir: path.join(dirty, '.git'), dirty: true, trackedChanges: 2, untrackedEntries: 1, worktrees: [] }], invalidMarkers: [] } });
  assert.equal(await kindOf(dirty, { ...opts, scan }), 'repo');
  assert.equal(await kindOf(dir, { ...opts, scan }), 'repo', '包含有改动的仓库');
  assert.equal(await kindOf(path.join(dirty, 'src'), { ...opts, scan }), null, '仓库内的普通子目录不受此条限制');
});

test('guard.findLockers：Restart Manager 能发现测试进程自己打开的夹具文件', async () => {
  const dir = await caseDir('lockers');
  const file = path.join(dir, 'held.bin');
  await writeFile(file, 'held');
  const fd = fs.openSync(file, 'r+');
  try {
    const r = await OCC.findLockers([file]);
    assert.equal(r.ok, true, r.error);
    assert.ok(r.lockers.some(l => l.pid === process.pid), JSON.stringify(r.lockers));
  } finally {
    fs.closeSync(fd);
  }
  const after = await OCC.findLockers([file]);
  assert.equal(after.ok, true);
  assert.ok(!after.lockers.some(l => l.pid === process.pid));
});

test('guard.pickLockSample：超过 500 个文件时按 .exe/.dll/.node/.pdb 优先抽样', () => {
  const files = Array.from({ length: 700 }, (_, i) => `C:\\x\\f${i}.txt`);
  files.push('C:\\x\\a.exe', 'C:\\x\\b.dll', 'C:\\x\\c.node', 'C:\\x\\d.pdb');
  const r = OCC.pickLockSample(files);
  assert.equal(r.sampled, true);
  assert.equal(r.files.length, OCC.MAX_LOCK_FILES);
  assert.equal(r.total, 704);
  assert.deepEqual(r.files.slice(0, 4), ['C:\\x\\a.exe', 'C:\\x\\b.dll', 'C:\\x\\c.node', 'C:\\x\\d.pdb']);
});

test('guard.managerBusy：只返回 pid 与进程名，不带命令行；命令行读不到时返回未知', async () => {
  const r = await MGR.managerBusy('npm');
  // 机器上有提权 node 进程时命令行读不到，按 unknown（busy=null）返回；不能伪装成空闲。
  assert.ok(typeof r.busy === 'boolean' || r.busy === null, JSON.stringify(r));
  if (r.busy === null) assert.match(r.error, /命令行无法读取/);
  else assert.equal(r.error, null);
  for (const p of [...r.procs, ...(r.unknown || [])]) assert.deepEqual(Object.keys(p).sort(), ['name', 'pid']);
  await assert.rejects(MGR.managerBusy('rm-rf'), /未知的包管理器类型/);
});

test('参数校验：未知动作、非法参数与不在白名单的 URL 被拒', async () => {
  const dir = await caseDir('params');
  const d = depsFor(dir, { scan: scanOf({}) });
  await assert.rejects(A.createPlan('nope.action', {}, d), /未知动作/);
  await assert.rejects(A.createPlan('cache.pnpm-prune', { store: 'd' }, d), /store 只能是/);
  await assert.rejects(A.createPlan('entry.quarantine-wrapper', { command: 'a&b' }, d), /command 参数无效/);
  await assert.rejects(A.createPlan('open.url', { url: 'https://evil.example/' }, d), /白名单|登记/);
  await assert.rejects(A.createPlan('quarantine.purge', { execId: '../../x' }, d), /execId 参数无效/);
  const ok = catalog.urlWhitelist(BASE_CONFIG);
  assert.ok(ok.includes('https://github.com/greenfield-inc/Pane/releases'));
});

test('guard 按巡检里的注册表登记保护 WSL 发行版数据目录（不依赖配置路径）', () => {
  const base = String.raw`D:\vm\wsl\ubuntu`;
  const scan = { sections: { devenv: { data: { wsl: { distros: [{ name: 'Ubuntu', basePath: base }] } } } } };
  const cfg = { protectedPaths: [], protectedPathExceptions: [] };
  const inside = G.staticCheck(path.join(base, 'ext4.vhdx'), { config: cfg, scan });
  assert.ok(inside.some(h => h.kind === 'protected' && h.reason.includes('WSL')), JSON.stringify(inside));
  const parent = G.staticCheck(String.raw`D:\vm\wsl`, { config: cfg, scan });
  assert.ok(parent.some(h => h.kind === 'protected'), '包含发行版目录的上级也要拒绝');
  const other = G.staticCheck(String.raw`D:\vm\other\build`, { config: cfg, scan });
  assert.ok(!other.some(h => h.kind === 'protected'), '无关目录不受影响');
});

test('process.end / force-end：PID 与创建时间核对、逐字确认、核验退出、不可回滚', async () => {
  const dir = await caseDir('process-end');
  const CREATED = 1700000000000;
  const scan = scanOf({
    processes: {
      top: [{ pid: 1234, name: 'dummy.exe', exePath: 'C:\\Users\\x\\dummy.exe', createdAt: CREATED, privateBytes: 1 }],
      excludedPids: [], protectedHits: [],
    },
  });
  const config = clone(BASE_CONFIG);
  config.processEndRoots = ['C:\\Users\\x'];
  let ended = false;
  const pwshJson = async script => {
    if (script.includes('CloseMainWindow') || script.includes('$proc.Kill()')) {
      ended = true;
      return { ok: true, data: { ok: true, pid: 1234 }, error: null };
    }
    if (script.includes('Win32_Process')) {
      return { ok: true, data: ended ? { found: false } : { found: true, pid: 1234, name: 'dummy.exe', exe: 'C:\\Users\\x\\dummy.exe', created: CREATED }, error: null };
    }
    throw new Error(`打桩：未预期的 pwshJson：${script.slice(0, 60)}`);
  };
  const d = depsFor(dir, { scan, config, pwshJson });

  const plan = await A.createPlan('process.end', { pid: 1234, name: 'dummy.exe', createdAt: CREATED }, d);
  assert.equal(plan.blocked, false, JSON.stringify(plan.prechecks));
  assert.equal(plan.confirmPhrase, '结束进程 dummy.exe (1234)');
  assert.equal(plan.targets[0].path, null, '进程目标不进入文件保护闸门');
  assert.match(plan.backup, /不做备份/);
  assert.match(plan.rollback, /不可回滚/);
  const rec = await A.executePlan(plan.planId, plan.confirmPhrase, mkio(), d);
  assert.equal(rec.status, 'succeeded', JSON.stringify(rec.verify));
  assert.equal(rec.undo, null, '进程结束没有 undo');
  assert.equal(ended, true);

  ended = false;
  const fp = await A.createPlan('process.force-end', { pid: 1234, name: 'dummy.exe', createdAt: CREATED }, d);
  assert.equal(fp.confirmPhrase, '强制结束进程 dummy.exe (1234)');
  const fr = await A.executePlan(fp.planId, fp.confirmPhrase, mkio(), d);
  assert.equal(fr.status, 'succeeded', JSON.stringify(fr.verify));

  await assert.rejects(
    A.createPlan('process.end', { pid: 1234, name: 'dummy.exe', createdAt: CREATED - 5000 }, d),
    /UNAVAILABLE|巡检记录/,
    '参数里的创建时间必须与巡检一致',
  );
  await assert.rejects(A.createPlan('process.end', { pid: 4, name: 'System', createdAt: CREATED }, d), /pid 参数无效/);
});

test('process 保护：系统关键进程、系统目录、勿动名单与自身进程都拒绝', () => {
  const cfg = { processEndRoots: ['C:\\Users\\x'], projectRoots: [], protectedNames: [{ pattern: 'clash|vpn', reason: '代理' }] };
  const scan = scanOf({ processes: { top: [], excludedPids: [77], protectedHits: [{ kind: 'service', name: 'vpnhelper.exe', reason: '代理服务' }] } });
  const p = over => P.eligibility({ pid: 1234, name: 'app.exe', exePath: 'C:\\Users\\x\\app.exe', createdAt: 1, ...over }, { config: cfg, scan });
  assert.equal(p({ name: 'csrss.exe', exePath: 'C:\\Users\\x\\csrss.exe' }).ok, false);
  assert.match(p({ exePath: 'C:\\Windows\\System32\\app.exe' }).reason, /系统目录/);
  assert.match(p({ name: 'vpnhelper.exe' }).reason, /勿动|代理/);
  assert.match(p({ pid: 77 }).reason, /自身/);
  assert.match(p({ exePath: 'D:\\other\\app.exe' }).reason, /允许结束的目录/);
  assert.equal(p({}).ok, true);

  // 查询失败不是「进程不存在」：found=null 必须让上层判为未知，不能当作已退出。
  return Promise.all([
    P.inspect({ pwshJson: async () => ({ ok: true, data: { found: null, error: 'WMI 失败' } }) }, 1),
    P.inspect({ pwshJson: async () => ({ ok: true, data: { found: false } }) }, 1),
  ]).then(([bad, gone]) => {
    assert.equal(bad.ok, false);
    assert.equal(bad.found, null);
    assert.equal(gone.ok, true);
    assert.equal(gone.found, false);
  });
});

test('process.explain：用巡检已有证据解释父链/分组/启动项/服务/保护，不读取命令行', () => {
  const scan = scanOf({
    processes: {
      top: [
        { pid: 50, ppid: 4, name: 'Explorer.EXE', exePath: 'C:\\Windows\\explorer.exe', createdAt: 1 },
        { pid: 100, ppid: 50, name: 'ZCode.exe', exePath: 'C:\\Users\\x\\ZCode.exe', createdAt: 2, group: 'zcode' },
      ],
      groups: [{ id: 'zcode', name: 'ZCode', processCount: 2, rootPids: [50, 100] }],
      startup: {
        runKeys: [{ name: 'ZCode', command: '"C:\\Users\\x\\ZCode.exe" --autostart', enabled: true }],
        services: [{ name: 'ZCodeHelper', displayName: 'ZCode Helper', status: 'Running', startType: 'Automatic' }],
      },
      protectedHits: [{ kind: 'service', name: 'ZCode.exe', reason: '代理服务' }],
    },
  });
  const proc = scan.sections.processes.data.top[1];
  const lines = P.explain(scan, proc);
  assert.ok(lines.some(x => /父进程：Explorer\.EXE（PID 50）/.test(x)), lines.join('\n'));
  assert.ok(lines.some(x => /进程组：ZCode（2 个进程）/.test(x)), lines.join('\n'));
  assert.ok(lines.some(x => /Run 键（已启用）/.test(x)), lines.join('\n'));
  assert.ok(lines.some(x => /服务：ZCodeHelper/.test(x)), lines.join('\n'));
  assert.ok(lines.some(x => /命中勿动清单/.test(x)), lines.join('\n'));
  assert.ok(lines.some(x => /未读取命令行/.test(x)));
});

test('ai.quarantine-old：按 current/pin 隔离旧版本，保留 current，可回滚', async () => {
  const dir = await caseDir('ai-quarantine');
  const localapp = path.join(dir, 'localapp');
  const root = path.join(localapp, 'cursor-agent', 'versions');
  for (const v of ['1.0.0', '1.1.0', '1.2.0']) await writeFile(path.join(root, v, 'agent.exe'), 'x');
  const script = path.join(localapp, 'cursor-agent', 'cursor-agent.ps1');
  await writeFile(script, '$p = Join-Path $PSScriptRoot "versions\\1.2.0\\agent.exe"\n& $p');
  const oldLocal = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = localapp;
  try {
    const aiRoot = { id: 'cursor-agent', tool: 'Cursor Agent', root, pinVerified: true, current: '1.2.0', oldCount: 1, oldBytes: 1, versions: [] };
    const scan = scanOf({
      agents: { ai: { versions: { roots: [aiRoot], oldCount: 1, oldBytes: 1, pinUnknown: [] } } },
      processes: { top: [], excludedPids: [], protectedHits: [] },
    });
    const config = clone(BASE_CONFIG);
    config.ai = { ...(config.ai || {}), versionKeep: 2 };
    const d = depsFor(dir, { scan, config, guard: { ...quietGuard(), assertMutable: async () => {} } });

    const plan = await A.createPlan('ai.quarantine-old', { rootId: 'cursor-agent' }, d);
    assert.equal(plan.blocked, false, JSON.stringify(plan.prechecks));
    assert.equal(plan.confirmPhrase, '隔离 AI 旧版本（cursor-agent）');
    assert.deepEqual(plan.targets.map(t => path.basename(t.path)), ['1.0.0']);
    const rec = await A.executePlan(plan.planId, plan.confirmPhrase, mkio(), d);
    assert.equal(rec.status, 'succeeded', JSON.stringify(rec.verify));
    assert.equal(await U.exists(path.join(root, '1.0.0')), false);
    assert.equal(await U.exists(path.join(root, '1.1.0')), true);
    assert.equal(await U.exists(path.join(root, '1.2.0')), true);
    const quarantined = path.join(root, Q.QUAR_TAG);
    assert.equal(await U.exists(quarantined), true);

    const rb = await A.rollback(rec.id, `回滚 ${rec.id.slice(0, 6)}`, mkio(), d);
    assert.equal(rb.ok, true, rb.summary);
    assert.equal(await U.exists(path.join(root, '1.0.0')), true);
  } finally {
    if (oldLocal == null) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = oldLocal;
  }
});
