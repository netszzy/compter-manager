'use strict';
// entry.quarantine-shadowed：只隔离指向「旧版本」非首选安装的包装器；同版本兜底与保留名单不动；可回滚。
// 全部在 .tmp 夹具与打桩 runner 上运行。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const U = require('../src/util');
const A = require('../src/actions');
const C = require('../src/actions/catalog');

const ROOT = path.join(U.DIRS.tmp, 'test-actions-shadowed', `run-${process.pid}`);
const BASE = U.loadConfig();
const clone = v => JSON.parse(JSON.stringify(v));
let seq = 0;

test.after(() => fs.rmSync(path.join(U.DIRS.tmp, 'test-actions-shadowed'), { recursive: true, force: true }));

async function write(p, text = 'x') {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, text);
}

const CMD = rel => `@ECHO off\r\n"%_prog%"  "%dp0%\\${rel.split('/').join('\\')}" %*\r\n`;
const PS = rel => `$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n& "node$exe"  "$basedir/${rel}" $args\n`;

async function fixture({ oldVersion = '0.22.1' } = {}) {
  const dir = path.join(ROOT, `${++seq}`);
  const nativeExe = path.join(dir, 'kimi-code', 'bin', 'kimi.exe');
  await write(nativeExe, 'MZ');
  const bin = path.join(dir, 'pnpm', 'bin');
  const rel = 'node_modules/@moonshot-ai/kimi-code/dist/main.mjs';
  const pkgRoot = path.join(bin, 'node_modules', '@moonshot-ai', 'kimi-code');
  await write(path.join(bin, ...rel.split('/')), '//');
  await write(path.join(bin, 'kimi.cmd'), CMD(rel));
  await write(path.join(bin, 'kimi.ps1'), PS(rel));
  const target = path.join(bin, ...rel.split('/'));
  const wrap = (file, ext) => ({ path: file, dir: bin, ext, pathIndex: 3, shells: [], kind: 'wrapper', manager: 'pnpm',
    wrapperTarget: target, targetExists: true, packageName: '@moonshot-ai/kimi-code', packageVersion: oldVersion });
  const agent = {
    id: 'kimi', name: 'Kimi Code CLI', command: 'kimi', status: 'ok', primary: nativeExe, version: '0.36.0',
    resolutions: [
      { path: nativeExe, dir: path.dirname(nativeExe), ext: '.exe', pathIndex: 0, shells: ['cmd', 'pwsh', 'bash'], kind: 'native', manager: 'native', wrapperTarget: null, targetExists: null },
      wrap(path.join(bin, 'kimi.cmd'), '.cmd'), wrap(path.join(bin, 'kimi.ps1'), '.ps1'),
    ],
    installs: [
      { manager: 'native', packageName: null, version: '0.36.0', root: path.dirname(nativeExe), onPath: true, npmPrefix: null },
      { manager: 'npm', packageName: '@moonshot-ai/kimi-code', version: oldVersion, root: pkgRoot, onPath: true, npmPrefix: bin },
    ],
    issues: [{ code: 'multiple-installs', severity: 'medium', detail: '', paths: [] }],
  };
  const sections = { agents: { cli: [agent], pathDirs: [] } };
  const scan = { schema: 1, id: '20261015-230000', finishedAt: new Date().toISOString(), sections: {}, analysis: null };
  for (const k of ['system', 'processes', 'devenv', 'agents', 'git', 'space']) {
    scan.sections[k] = sections[k] ? { status: 'ok', data: sections[k], evidence: [], limits: [], errors: [] } : { status: 'skipped', data: null, evidence: [], limits: [], errors: [] };
  }
  const config = clone(BASE);
  config.managementTools.find(t => t.id === 'version-center').root = path.join(dir, 'update');
  let resolved = [nativeExe, path.join(bin, 'kimi.cmd'), path.join(bin, 'kimi.ps1')];
  const pwshJson = async script => {
    if (script.includes('CreateShortcut')) return { ok: true, data: { hits: [], shortcuts: 3, tasks: 2, taskError: null }, error: null };
    if (script.includes('Get-Command -Name $env:CM_CMD')) return { ok: true, data: { paths: resolved.filter(p => fs.existsSync(p)) }, error: null };
    throw new Error('打桩：未预期的 pwshJson 调用');
  };
  const refuse = async (file, args) => { throw new Error(`打桩：不应运行外部命令 ${file} ${(args || []).join(' ')}`); };
  const deps = {
    config, scan, dirs: { actions: path.join(dir, 'logs', 'actions'), reports: path.join(dir, 'reports') },
    run: refuse, runShim: refuse, pwsh: refuse, pwshJson,
    guard: { managerBusy: async () => ({ busy: false, pids: [], procs: [], error: null }) },
  };
  return { dir, bin, nativeExe, deps, scan, config, setResolved: r => { resolved = r; } };
}

test('隔离旧版本入口：只改名包装器、包文件不动，核验首选不变，可回滚', async () => {
  const fx = await fixture();
  const plan = await A.createPlan('entry.quarantine-shadowed', { command: 'kimi' }, fx.deps);
  assert.equal(plan.blocked, false, JSON.stringify(plan.prechecks.filter(c => !c.ok)));
  assert.equal(plan.confirmPhrase, '隔离 kimi 旧入口');
  assert.deepEqual(plan.targets.map(t => path.basename(t.path)).sort(), ['kimi.cmd', 'kimi.ps1']);
  assert.ok(plan.keep.some(k => k.includes('kimi.exe')), '首选入口必须在保留项里');
  assert.ok(plan.keep.some(k => k.includes('不卸载')), '旧包本身保留');
  const rec = await A.executePlan(plan.planId, '隔离 kimi 旧入口', { log: () => {} }, fx.deps);
  assert.equal(rec.status, 'succeeded', JSON.stringify(rec.verify));
  assert.ok(!fs.existsSync(path.join(fx.bin, 'kimi.cmd')));
  assert.ok(fs.existsSync(path.join(fx.bin, 'kimi.cmd.disabled-by-compter-manager')));
  assert.ok(fs.existsSync(path.join(fx.bin, 'node_modules', '@moonshot-ai', 'kimi-code', 'dist', 'main.mjs')), '包文件不能被动');
  assert.ok(rec.verify.checks.some(c => c.name.includes('首选仍是原首选入口') && c.ok));
  const rb = await A.rollback(rec.id, `回滚 ${rec.id.slice(0, 6)}`, { log: () => {} }, fx.deps);
  assert.ok(rb.ok, rb.summary);
  assert.ok(fs.existsSync(path.join(fx.bin, 'kimi.cmd')) && fs.existsSync(path.join(fx.bin, 'kimi.ps1')));
});

test('同版本并存（刻意兜底）不算旧入口；配置保留名单直接不可用', async () => {
  const same = await fixture({ oldVersion: '0.36.0' });
  const r1 = C.checkAvailable('entry.quarantine-shadowed', { command: 'kimi' }, same.scan, same.config);
  assert.equal(r1.ok, false);
  assert.match(r1.reason, /旧版本/);

  const kept = await fixture();
  kept.config.entryPolicy = { keepShadowed: [{ command: 'kimi', reason: '测试：刻意保留' }] };
  const r2 = C.checkAvailable('entry.quarantine-shadowed', { command: 'kimi' }, kept.scan, kept.config);
  assert.equal(r2.ok, false);
  assert.match(r2.reason, /刻意保留/);
});

test('首选入口异常时不隔离其他入口', async () => {
  const fx = await fixture();
  fx.scan.sections.agents.data.cli[0].status = 'broken';
  const r = C.checkAvailable('entry.quarantine-shadowed', { command: 'kimi' }, fx.scan, fx.config);
  assert.equal(r.ok, false);
});

test('被首选入口引用（转发/回退目标）的旧包装器保留；更新的安装不当旧入口；巡检过期时阻断', async () => {
  const fx = await fixture();
  // 首选改成一个转发 shim：先找原生，找不到回退到 pnpm 下的旧 kimi.cmd
  const shim = path.join(fx.dir, 'bin', 'kimi.cmd');
  await write(shim, `@echo off\r\nif exist "${fx.nativeExe}" ("${fx.nativeExe}" %*) else ("${path.join(fx.bin, 'kimi.cmd')}" %*)\r\n`);
  const agent = fx.scan.sections.agents.data.cli[0];
  agent.resolutions.unshift({ path: shim, dir: path.dirname(shim), ext: '.cmd', pathIndex: 0, shells: ['cmd'], kind: 'wrapper', manager: 'unknown', wrapperTarget: fx.nativeExe, targetExists: true });
  agent.primary = shim;
  const plan = await A.createPlan('entry.quarantine-shadowed', { command: 'kimi' }, fx.deps);
  assert.ok(!plan.targets.some(t => /kimi\.cmd$/i.test(t.path) && t.path.includes('pnpm')), '被首选 shim 引用的 kimi.cmd 必须保留');
  assert.ok(plan.keep.some(k => k.includes('引用')), JSON.stringify(plan.keep));

  const newer = await fixture({ oldVersion: '0.40.0' });
  const r = C.checkAvailable('entry.quarantine-shadowed', { command: 'kimi' }, newer.scan, newer.config);
  assert.equal(r.ok, false, '比首选新的安装不是旧入口');

  const stale = await fixture();
  stale.scan.finishedAt = new Date(Date.now() - 7 * 3600000).toISOString();
  const p2 = await A.createPlan('entry.quarantine-shadowed', { command: 'kimi' }, stale.deps);
  assert.equal(p2.blocked, true);
  assert.ok(p2.prechecks.some(c => c.name.includes('小时以内') && !c.ok && c.blocking));
});
