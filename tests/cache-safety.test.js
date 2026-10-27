'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const U = require('../src/util');
const A = require('../src/actions');
const catalog = require('../src/actions/catalog');
const { ps } = require('../src/core/ps');

const scanOf = data => ({ schema: 2, id: '20261023-100000', sections: Object.fromEntries(
  Object.entries(data).map(([id, value]) => [id, { status: 'ok', data: value, limits: [], errors: [] }])) });
const noExternal = async () => { throw new Error('Unexpected external call'); };

async function fixture(t) {
  await fs.mkdir(U.DIRS.tmp, { recursive: true });
  const root = await fs.mkdtemp(path.join(U.DIRS.tmp, 'cache-safety-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const deps = {
    config: { thresholds: { planTtlSeconds: 900 } }, scan: null,
    dirs: { actions: path.join(root, 'actions'), reports: path.join(root, 'reports') },
    run: noExternal, runShim: noExternal, pwsh: noExternal, pwshJson: noExternal, git: noExternal,
    guard: {
      assertMutable: async () => {},
      managerBusy: async () => ({ busy: false, procs: [] }),
      processesUnder: async () => ({ ok: true, processes: [], unknownExe: 0 }),
    },
  };
  return { root, deps };
}

test('DO availability uses the canonical scan sections', () => {
  const scan = scanOf({ space: { deliveryOptimization: { ok: true, count: 1, totalBytes: 4096 } } });
  assert.equal(catalog.checkAvailable('cache.do-clean', {}, scan, {}).ok, true);
});

test('Cargo availability recognizes found cargo-cache and measured registry', () => {
  const scan = scanOf({
    devenv: { tools: [{ id: 'cargo-cache', found: true, path: 'C:\\Users\\fixture\\.cargo\\bin\\cargo-cache.exe' }] },
    space: { targets: [{ id: 'cargo-registry', exists: true, allocatedBytes: 4096 }] },
  });
  assert.equal(catalog.checkAvailable('cache.cargo-clean', {}, scan, {}).ok, true);
});

const doFile = (fileId, extra = {}) => ({ fileId, fileSize: 8192, fileSizeInCache: 4096, isPinned: false, status: 2, ...extra });
const doData = files => ({ ok: true, count: files.length, files, filesTruncated: false, totalBytes: 8192 * files.length, isAdmin: true });

async function doFixture(t) {
  const fx = await fixture(t);
  fx.files = [doFile('a'), doFile('b'), doFile('pinned', { isPinned: true })];
  fx.cleanCalls = [];
  fx.snapshot = () => ({ ok: true, data: doData(fx.files) });
  fx.clean = () => {
    fx.files = [doFile('pinned', { isPinned: true }), doFile('new-download')];
    return { ok: true, data: { ok: true, deleted: 2, failed: 0 } };
  };
  fx.deps.scan = scanOf({ space: { deliveryOptimization: doData(fx.files) } });
  fx.deps.pwshJson = async (script, opts) => {
    if (script === ps('collect-do')) {
      assert.equal(opts.env.CM_DO_FULL, '1');
      assert.equal(opts.timeoutMs, 30000);
      return fx.snapshot();
    }
    assert.equal(script, ps('clean-do'));
    assert.equal(opts.timeoutMs, 120000);
    const targets = JSON.parse(opts.env.CM_DO_FILES);
    assert.deepEqual(targets, [{ fileId: 'a', bytes: 4096 }, { fileId: 'b', bytes: 4096 }]);
    fx.cleanCalls.push(targets);
    return fx.clean();
  };
  return fx;
}

test('DO plan -> confirmation -> execution -> verification persists real contract fields', async t => {
  const fx = await doFixture(t);
  const p = await A.createPlan('cache.do-clean', {}, fx.deps);
  assert.equal(p.blocked, false, JSON.stringify(p.prechecks));
  assert.equal(p.expectedGainBytes, 8192, 'cached bytes, not original download size');
  assert.deepEqual(p.targets.map(x => x.fileId), ['a', 'b']);
  assert.equal(p.commands[0].file, U.PWSH);
  assert.match(p.rollback, /不可回滚/);
  await assert.rejects(A.executePlan(p.planId, '', null, fx.deps), { code: 'CONFIRM_MISMATCH' });
  assert.equal(fx.cleanCalls.length, 0);
  const rec = await A.executePlan(p.planId, p.confirmPhrase, null, fx.deps);
  assert.equal(rec.status, 'succeeded', JSON.stringify(rec));
  assert.equal(rec.verify.ok, true);
  assert.equal(rec.details.deleted, 2);
  assert.equal(rec.undo, null);
  assert.equal((await A.getExecution(rec.id, fx.deps)).status, 'succeeded');
  await assert.rejects(A.executePlan(p.planId, p.confirmPhrase, null, fx.deps), { code: 'NO_PLAN' });
  assert.equal(fx.cleanCalls.length, 1);
});

test('DO planning includes every eligible file, not only the scan top 50', async t => {
  const fx = await doFixture(t);
  fx.files = Array.from({ length: 60 }, (_, i) => doFile(`file-${i}`));
  const p = await A.createPlan('cache.do-clean', {}, fx.deps);
  assert.equal(p.blocked, false);
  assert.equal(p.targets.length, 60);
});

for (const [name, mutate] of [
  ['non-admin', d => { d.isAdmin = false; }],
  ['truncated snapshot', d => { d.filesTruncated = true; }],
  ['unknown cached bytes', d => { d.files[0].fileSizeInCache = null; }],
  ['unknown pin state', d => { d.files[0].isPinned = null; }],
  ['empty FileId', d => { d.files[0].fileId = ''; }],
  ['duplicate FileId', d => { d.files[1].fileId = 'A'; }],
  ['incomplete list', d => { d.count++; }],
  ['all pinned', d => { d.files.forEach(f => { f.isPinned = true; }); }],
]) {
  test(`DO blocks ${name} before invoking deletion`, async t => {
    const fx = await doFixture(t);
    const data = doData(fx.files);
    mutate(data);
    fx.snapshot = () => ({ ok: true, data });
    const p = await A.createPlan('cache.do-clean', {}, fx.deps);
    assert.equal(p.blocked, true);
    await assert.rejects(A.executePlan(p.planId, p.confirmPhrase, null, fx.deps), { code: 'BLOCKED' });
    assert.equal(fx.cleanCalls.length, 0);
  });
}

test('DO changed FileIds or byte counts invalidate the confirmed plan', async t => {
  const fx = await doFixture(t);
  const p = await A.createPlan('cache.do-clean', {}, fx.deps);
  fx.files[0].fileSizeInCache++;
  await assert.rejects(A.executePlan(p.planId, p.confirmPhrase, null, fx.deps), { code: 'DRIFT' });
  assert.equal(fx.cleanCalls.length, 0);
});

for (const [name, result] of [
  ['partial failure', { ok: true, data: { ok: false, deleted: 1, failed: 1, error: 'denied' } }],
  ['inconsistent success', { ok: true, data: { ok: true, deleted: 1, failed: 0 } }],
  ['timeout', { ok: false, data: null, error: 'timeout' }],
]) {
  test(`DO records ${name} as failed, not succeeded`, async t => {
    const fx = await doFixture(t);
    fx.clean = () => result;
    const p = await A.createPlan('cache.do-clean', {}, fx.deps);
    const rec = await A.executePlan(p.planId, p.confirmPhrase, null, fx.deps);
    assert.equal(rec.status, 'failed');
    assert.equal(rec.verify, null);
  });
}

test('DO remaining planned files and unreadable verification are not success', async t => {
  const fx = await doFixture(t);
  fx.clean = () => ({ ok: true, data: { ok: true, deleted: 2, failed: 0 } });
  const p = await A.createPlan('cache.do-clean', {}, fx.deps);
  const rec = await A.executePlan(p.planId, p.confirmPhrase, null, fx.deps);
  assert.equal(rec.status, 'verify-failed');
  fx.snapshot = () => ({ ok: false, error: 'access denied' });
  const v = await catalog.get('cache.do-clean').verify({ pwshJson: fx.deps.pwshJson }, p);
  assert.equal(v.ok, false);
});

async function cargoFixture(t) {
  const fx = await fixture(t);
  const user = path.join(fx.root, 'user');
  fx.cargoHome = path.join(user, '.cargo');
  fx.registry = path.join(fx.cargoHome, 'registry');
  fx.exe = path.join(fx.cargoHome, 'bin', 'cargo-cache.exe');
  const previous = { USERPROFILE: process.env.USERPROFILE, CARGO_HOME: process.env.CARGO_HOME };
  process.env.USERPROFILE = user;
  process.env.CARGO_HOME = fx.cargoHome;
  t.after(() => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  for (const part of ['index', 'cache', 'src']) {
    await fs.mkdir(path.join(fx.registry, part), { recursive: true });
    await fs.writeFile(path.join(fx.registry, part, 'item'), 'fixture');
  }
  await fs.writeFile(path.join(fx.registry, 'CACHEDIR.TAG'), 'keep');
  await fs.mkdir(path.dirname(fx.exe), { recursive: true });
  await fs.writeFile(fx.exe, 'never executed');
  await fs.mkdir(path.join(fx.cargoHome, 'git'), { recursive: true });
  await fs.writeFile(path.join(fx.cargoHome, 'git', 'keep'), 'keep');
  fx.cleanCalls = [];
  fx.guardCalls = [];
  fx.deps.guard.assertMutable = async p => { fx.guardCalls.push(p); };
  fx.clean = async () => {
    for (const part of ['index', 'cache', 'src']) await fs.rm(path.join(fx.registry, part), { recursive: true });
    return { code: 0, stdout: '', stderr: '', timedOut: false };
  };
  fx.deps.run = async (file, args, opts) => {
    assert.equal(file, fx.exe);
    if (args.join(' ') === '--version') return { code: 0, stdout: 'cargo-cache 0.8.3', stderr: '' };
    assert.deepEqual(args, ['--remove-dir', 'registry']);
    assert.equal(opts.env.CARGO_HOME, fx.cargoHome);
    assert.equal(opts.timeoutMs, 120000);
    fx.cleanCalls.push({ file, args, opts });
    return fx.clean();
  };
  fx.deps.scan = scanOf({
    devenv: { tools: [{ id: 'cargo-cache', found: true, path: fx.exe }] },
    space: { targets: [{ id: 'cargo-registry', path: fx.registry, exists: true, allocatedBytes: 4096, complete: true }] },
  });
  return fx;
}

test('Cargo lifecycle pins the helper and CARGO_HOME, preserves siblings and verifies components', async t => {
  const fx = await cargoFixture(t);
  const p = await A.createPlan('cache.cargo-clean', {}, fx.deps);
  assert.equal(p.blocked, false, JSON.stringify(p.prechecks));
  assert.equal(p.commands[0].cargoHome, fx.cargoHome);
  assert.equal(p.targets[0].path, fx.registry);
  const rec = await A.executePlan(p.planId, p.confirmPhrase, null, fx.deps);
  assert.equal(rec.status, 'succeeded', JSON.stringify(rec));
  assert.equal(rec.verify.checks.length, 3);
  assert.equal(fx.cleanCalls.length, 1);
  assert.ok(fx.guardCalls.length >= 3);
  assert.equal(await fs.readFile(fx.exe, 'utf8'), 'never executed');
  assert.equal(await fs.readFile(path.join(fx.cargoHome, 'git', 'keep'), 'utf8'), 'keep');
  assert.equal(await fs.readFile(path.join(fx.registry, 'CACHEDIR.TAG'), 'utf8'), 'keep');
});

for (const [name, change] of [
  ['CARGO_HOME mismatch', fx => { process.env.CARGO_HOME = path.join(fx.root, 'another'); }],
  ['relative CARGO_HOME', () => { process.env.CARGO_HOME = 'relative'; }],
  ['UNC CARGO_HOME', () => { process.env.CARGO_HOME = '\\\\server\\share'; }],
  ['untrusted helper', fx => { fx.deps.scan.sections.devenv.data.tools[0].path = path.join(fx.root, 'unknown.exe'); }],
  ['busy Cargo', fx => { fx.deps.guard.managerBusy = async () => ({ busy: true, procs: [{ name: 'cargo.exe', pid: 11 }] }); }],
  ['unknown busy state', fx => { fx.deps.guard.managerBusy = async () => ({ busy: null, error: 'denied' }); }],
  ['unknown process paths', fx => { fx.deps.guard.processesUnder = async () => ({ ok: true, processes: [], unknownExe: 1, conclusive: false }); }],
]) {
  test(`Cargo blocks ${name} without cleanup`, async t => {
    const fx = await cargoFixture(t);
    change(fx);
    const p = await A.createPlan('cache.cargo-clean', {}, fx.deps);
    assert.equal(p.blocked, true, JSON.stringify(p.prechecks));
    await assert.rejects(A.executePlan(p.planId, p.confirmPhrase, null, fx.deps), { code: 'BLOCKED' });
    assert.equal(fx.cleanCalls.length, 0);
  });
}

test('Cargo plan refuses nested junctions without touching their destination', async t => {
  const fx = await cargoFixture(t);
  const outside = path.join(fx.root, 'keep');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'sentinel'), 'keep');
  await fs.symlink(outside, path.join(fx.registry, 'src', 'linked'), 'junction');
  const p = await A.createPlan('cache.cargo-clean', {}, fx.deps);
  assert.equal(p.blocked, true);
  assert.equal(fx.cleanCalls.length, 0);
  assert.equal(await fs.readFile(path.join(outside, 'sentinel'), 'utf8'), 'keep');
});

test('Cargo target changes invalidate the plan before cleanup', async t => {
  const fx = await cargoFixture(t);
  const p = await A.createPlan('cache.cargo-clean', {}, fx.deps);
  await fs.writeFile(path.join(fx.registry, 'src', 'added'), 'new');
  await assert.rejects(A.executePlan(p.planId, p.confirmPhrase, null, fx.deps), { code: 'DRIFT' });
  assert.equal(fx.cleanCalls.length, 0);
});

test('Cargo verification rejects unchanged or zero-length residual files', async t => {
  const fx = await cargoFixture(t);
  fx.clean = async () => ({ code: 0 });
  const p = await A.createPlan('cache.cargo-clean', {}, fx.deps);
  const rec = await A.executePlan(p.planId, p.confirmPhrase, null, fx.deps);
  assert.equal(rec.status, 'verify-failed');
  for (const part of ['index', 'cache', 'src']) await fs.writeFile(path.join(fx.registry, part, 'item'), '');
  const v = await catalog.get('cache.cargo-clean').verify({}, p);
  assert.equal(v.ok, false);
});

test('Cargo timeout is a failed execution, even with a zero exit code', async t => {
  const fx = await cargoFixture(t);
  fx.clean = async () => ({ code: 0, timedOut: true });
  const p = await A.createPlan('cache.cargo-clean', {}, fx.deps);
  const rec = await A.executePlan(p.planId, p.confirmPhrase, null, fx.deps);
  assert.equal(rec.status, 'failed');
  assert.equal(rec.verify, null);
});

test('Cargo availability does not offer installation or cleanup without the helper', () => {
  const scan = scanOf({ devenv: { tools: [{ id: 'cargo', found: true }] },
    space: { targets: [{ id: 'cargo-registry', allocatedBytes: 10, exists: true }] } });
  const result = catalog.checkAvailable('cache.cargo-clean', {}, scan, {});
  assert.equal(result.ok, false);
  assert.match(result.reason, /cargo-cache/);
});

test('Cargo rejects a registry replaced by a regular file', async t => {
  const fx = await cargoFixture(t);
  await fs.rename(fx.registry, `${fx.registry}.saved`);
  await fs.writeFile(fx.registry, 'not a cache directory');
  const p = await A.createPlan('cache.cargo-clean', {}, fx.deps);
  assert.equal(p.blocked, true);
  assert.equal(fx.cleanCalls.length, 0);
});

test('Cargo protection errors block the plan', async t => {
  const fx = await cargoFixture(t);
  fx.deps.guard.assertMutable = async () => { throw new Error('protected path'); };
  const p = await A.createPlan('cache.cargo-clean', {}, fx.deps);
  assert.equal(p.blocked, true);
  assert.ok(p.prechecks.some(c => !c.ok && /protected path/.test(c.detail)));
  assert.equal(fx.cleanCalls.length, 0);
});

test('Cargo incomplete measurements cannot pass planning or verification', async t => {
  const fx = await cargoFixture(t);
  const lstat = fs.lstat;
  const denied = path.join(fx.registry, 'src', 'item');
  t.mock.method(fs, 'lstat', async (p, ...args) => {
    if (p === denied) throw Object.assign(new Error('fixture access denied'), { code: 'EACCES' });
    return lstat(p, ...args);
  });
  const p = await A.createPlan('cache.cargo-clean', {}, fx.deps);
  assert.equal(p.blocked, true);
  const v = await catalog.get('cache.cargo-clean').verify({}, p);
  assert.equal(v.ok, false);
  assert.equal(fx.cleanCalls.length, 0);
});

test('Cargo helper replacement invalidates the plan before cleanup', async t => {
  const fx = await cargoFixture(t);
  const p = await A.createPlan('cache.cargo-clean', {}, fx.deps);
  await fs.appendFile(fx.exe, 'changed binary');
  await assert.rejects(A.executePlan(p.planId, p.confirmPhrase, null, fx.deps), { code: 'DRIFT' });
  assert.equal(fx.cleanCalls.length, 0);
});

test('DO new eligible IDs invalidate the plan without deleting new arrivals', async t => {
  const fx = await doFixture(t);
  const p = await A.createPlan('cache.do-clean', {}, fx.deps);
  fx.files.push(doFile('new-file'));
  await assert.rejects(A.executePlan(p.planId, p.confirmPhrase, null, fx.deps), { code: 'DRIFT' });
  assert.equal(fx.cleanCalls.length, 0);
});

test('严格缓存核验：遍历不完整时 0 B 的下界不得当成"已缩小"', async t => {
  const fx = await fixture(t);
  const cache = path.join(fx.root, 'npm-cache');
  await fs.mkdir(path.join(cache, 'sub'), { recursive: true });
  await fs.writeFile(path.join(cache, 'sub', 'f.bin'), Buffer.alloc(4096));
  const lstat = fs.lstat;
  t.mock.method(fs, 'lstat', async (p, ...args) => {
    if (String(p).includes(`npm-cache${path.sep}sub`)) throw Object.assign(new Error('fixture denied'), { code: 'EACCES' });
    return lstat(p, ...args);
  });
  const p = { targets: [{ path: cache, bytes: 100 * U.MiB }], commands: [{ file: process.execPath, display: 'npm cache clean --force', args: [] }] };
  const env = { runShim: async () => ({ code: 0, stdout: '10.0.0', stderr: '', error: null }), run: async () => ({ code: 0, stdout: '10.0.0', stderr: '', error: null }) };
  const v = await catalog.get('cache.npm-clean').verify(env, p);
  assert.equal(v.ok, false, '下界 0 B 不能证明缩小');
  assert.match(v.checks[0].detail, /无法确认是否已缩小/);
  assert.equal(v.freedBytes, null);
});
