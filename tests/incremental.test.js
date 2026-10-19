'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const U = require('../src/util');
const I = require('../src/incremental');
const space = require('../src/collectors/space');
const occupancy = require('../src/probes/occupancy');

const now = Date.parse('2026-10-18T04:00:00.000Z');
const GiB = U.GiB;
const measuredAt = new Date(now - 60_000).toISOString();
// 复用判定会 lstat 目标路径：夹具必须用真实目录，否则「路径不存在」会被正确判为不可复用。
const LIVE = path.join(U.DIRS.tmp, `incremental-live-${process.pid}-${U.randomId(3)}`);
const BUILD_ROOT = path.join(LIVE, 'build');
fs.mkdirSync(BUILD_ROOT, { recursive: true });
test.after(() => fs.rmSync(LIVE, { recursive: true, force: true }));
const liveLetter = I.volumeLetterOf(LIVE) || 'C:';
const systemLetter = (() => {
  const m = /^([A-Za-z]):/.exec(process.env.SystemRoot || 'C:\\Windows');
  return m ? `${m[1].toUpperCase()}:` : 'C:';
})();
const configFor = () => ({
  spaceTargets: [{ id: 'store', name: 'Store', path: LIVE, timeBudgetSec: 300 }],
  spaceDefaults: { concurrency: 4, timeBudgetSec: 30 },
  buildScan: { roots: [BUILD_ROOT], depth: 5, timeBudgetSec: 240, kinds: [] },
  codexStandalone: null,
  discoverySkipDirs: ['node_modules'],
  thresholds: {
    buildDirMinBytes: 100, incrementalVolumeQuietGiB: 0.5,
    incrementalSystemVolumeQuietGiB: 2, incrementalMaxAgeHours: 6,
  },
});

function scanFor(config, overrides = {}) {
  const targetPath = config.spaceTargets[0].path;
  const buildRoot = config.buildScan && (config.buildScan.roots || [])[0];
  const spaceData = {
    configHash: U.hash(U.stableStringify(I.spaceConfigSubset(config))),
    targets: [{ id: 'store', path: targetPath, exists: true, measuredAt, complete: true, denied: 0, allocatedBytes: 100, truncatedReason: null }],
    buildDirs: [],
    buildDiscovery: buildRoot ? { roots: [{ configRoot: buildRoot, path: buildRoot, letter: I.volumeLetterOf(buildRoot), exists: true,
      truncated: false, dirsVisited: 2, denied: 0, candidateCount: 1, measuredAt,
      freshness: 'measured', candidates: [], summaries: [] }] } : null,
  };
  const volumes = [...new Set([liveLetter, systemLetter])].map(letter => ({
    letter, freeBytes: 100 * GiB, sizeBytes: 500 * GiB,
  }));
  return {
    id: '20261018-035900',
    sections: {
      system: { status: 'ok', data: { volumes } },
      space: { status: 'ok', data: { ...spaceData, ...(overrides.space || {}) } },
    },
  };
}

const optionsFor = (config, previousScan, changes = {}) => ({
  incremental: true, previousScan, config,
  systemMeasuredThisTick: true,
  currentVolumes: previousScan.sections.system.data.volumes.map(v => ({ ...v })),
  now,
  ...changes,
});

test('盘符解析拒绝 UNC 和未展开环境变量', () => {
  assert.equal(I.volumeLetterOf('E:\\cache'), 'E:');
  assert.equal(I.volumeLetterOf('\\\\server\\share\\cache'), null);
  const old = process.env.CM_INCREMENTAL_TEST_PATH;
  delete process.env.CM_INCREMENTAL_TEST_PATH;
  assert.equal(I.volumeLetterOf('%CM_INCREMENTAL_TEST_PATH%'), null);
  if (old == null) delete process.env.CM_INCREMENTAL_TEST_PATH;
  else process.env.CM_INCREMENTAL_TEST_PATH = old;
});

test('target 复用要求增量开关、当 tick 实测 system、有效 configHash 和静默卷', () => {
  const config = configFor();
  const previous = scanFor(config);
  const opts = optionsFor(config, previous);
  assert.equal(I.shouldReuseSpaceTarget(config.spaceTargets[0], opts).ok, true);
  assert.equal(I.shouldReuseSpaceTarget(config.spaceTargets[0], { ...opts, incremental: false }).reason, 'incremental-disabled');
  assert.equal(I.shouldReuseSpaceTarget(config.spaceTargets[0], { ...opts, systemMeasuredThisTick: false }).reason, 'system-not-measured');
  assert.equal(I.shouldReuseSpaceTarget(config.spaceTargets[0], { ...opts, currentVolumes: null }).reason, 'system-not-measured');
  assert.equal(I.shouldReuseSpaceTarget(config.spaceTargets[0], { ...opts, previousScan: { sections: {} } }).reason, 'previous-space-unavailable');
  assert.equal(I.shouldReuseSpaceTarget(config.spaceTargets[0], { ...opts, previousScan: scanFor(config, { space: { configHash: null } }) }).reason, 'config-changed');
  const e = opts.currentVolumes.find(v => v.letter === liveLetter);
  assert.equal(I.shouldReuseSpaceTarget(config.spaceTargets[0], { ...opts, currentVolumes: opts.currentVolumes.map(v => v.letter === liveLetter ? { ...e, freeBytes: e.freeBytes - 0.49 * GiB } : v) }).ok, true);
  assert.equal(I.shouldReuseSpaceTarget(config.spaceTargets[0], { ...opts, currentVolumes: opts.currentVolumes.map(v => v.letter === liveLetter ? { ...e, freeBytes: e.freeBytes - 0.5 * GiB } : v) }).reason, 'volume-changed');
  assert.equal(I.shouldReuseSpaceTarget(config.spaceTargets[0], { ...opts, currentVolumes: opts.currentVolumes.map(v => v.letter === liveLetter ? { ...e, freeBytes: null } : v) }).reason, 'unknown-free-bytes');
});

test('完整测量与 time-budget 下界可复用；权限未知、deny、缺时戳和过期结果不可复用', () => {
  const config = configFor();
  const previous = scanFor(config);
  const opts = optionsFor(config, previous);
  const target = config.spaceTargets[0];
  const lower = scanFor(config, { space: { targets: [{ id: 'store', path: target.path, exists: true, measuredAt, complete: false,
    denied: 0, allocatedBytes: 22, truncatedReason: 'time-budget' }] } });
  assert.equal(I.shouldReuseSpaceTarget(target, optionsFor(config, lower)).lowerBound, true);
  for (const change of [
    { complete: false, truncatedReason: null, denied: 0, allocatedBytes: 0 },
    { complete: true, truncatedReason: null, denied: 1, allocatedBytes: 1 },
    { complete: true, denied: 0, allocatedBytes: 1, measuredAt: undefined },
    { complete: true, denied: 0, allocatedBytes: 1, measuredAt: new Date(now - 7 * 3600e3).toISOString() },
  ]) {
    const s = scanFor(config, { space: { targets: [{ id: 'store', path: target.path, exists: true, measuredAt, complete: true, denied: 0,
      allocatedBytes: 1, truncatedReason: null, ...change }] } });
    assert.equal(I.shouldReuseSpaceTarget(target, optionsFor(config, s)).ok, false);
  }
  assert.equal(I.shouldReuseSpaceTarget(target, { ...opts, config: { ...config, spaceTargets: [{ ...target, path: 'E:\\other' }] } }).reason, 'config-changed');
});

test('上次测量后目标消失、被替换成链接或记录为不存在时拒绝复用', async t => {
  const config = configFor();
  // 目标从未存在
  const missing = path.join(LIVE, 'never-exists');
  const cfgMissing = { ...config, spaceTargets: [{ ...config.spaceTargets[0], path: missing }] };
  assert.equal(I.shouldReuseSpaceTarget(cfgMissing.spaceTargets[0], optionsFor(cfgMissing, scanFor(cfgMissing))).reason, 'target-missing');
  // 上次记录存在、现在已删除
  const dir = path.join(LIVE, `gone-${process.pid}-${U.randomId(3)}`);
  fs.mkdirSync(dir, { recursive: true });
  const cfgGone = { ...config, spaceTargets: [{ ...config.spaceTargets[0], path: dir }] };
  const prevGone = scanFor(cfgGone);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(I.shouldReuseSpaceTarget(cfgGone.spaceTargets[0], optionsFor(cfgGone, prevGone)).reason, 'target-missing');
  // 上次就记录为不存在
  const prevAbsent = scanFor(config, { space: { targets: [{ id: 'store', path: LIVE, exists: false, measuredAt,
    complete: true, denied: 0, allocatedBytes: 0, truncatedReason: null }] } });
  assert.equal(I.shouldReuseSpaceTarget(config.spaceTargets[0], optionsFor(config, prevAbsent)).reason, 'target-missing');
  // 目标被替换成目录链接
  const link = path.join(LIVE, `link-${process.pid}-${U.randomId(3)}`);
  try { fs.symlinkSync(LIVE, link, 'junction'); } catch (e) { t.diagnostic(`无法创建 junction：${e.code}`); return; }
  const cfgLink = { ...config, spaceTargets: [{ ...config.spaceTargets[0], path: link }] };
  assert.equal(I.shouldReuseSpaceTarget(cfgLink.spaceTargets[0], optionsFor(cfgLink, scanFor(cfgLink))).reason, 'target-is-link');
});

test('路径时间戳基准命中变化时拒绝复用', () => {
  const config = configFor();
  const st = fs.lstatSync(LIVE);
  const previous = scanFor(config, { space: { targets: [{ id: 'store', path: LIVE, exists: true, measuredAt,
    complete: true, denied: 0, allocatedBytes: 1, truncatedReason: null,
    pathMtimeMs: st.mtimeMs, pathBirthtimeMs: st.birthtimeMs }] } });
  assert.equal(I.shouldReuseSpaceTarget(config.spaceTargets[0], optionsFor(config, previous)).ok, true);
  const changed = scanFor(config, { space: { targets: [{ id: 'store', path: LIVE, exists: true, measuredAt,
    complete: true, denied: 0, allocatedBytes: 1, truncatedReason: null,
    pathMtimeMs: st.mtimeMs - 12345, pathBirthtimeMs: st.birthtimeMs }] } });
  assert.equal(I.shouldReuseSpaceTarget(config.spaceTargets[0], optionsFor(config, changed)).reason, 'target-path-churned');
});

test('空间测量把目标与构建根的路径时间戳写进结果', async () => {
  const dir = path.join(LIVE, `stamp-${process.pid}-${U.randomId(3)}`);
  fs.mkdirSync(dir, { recursive: true });
  const ctx = U.createContext({ config: {}, phase: 'space' });
  const out = await space.measureTarget({ id: 't', name: 't', path: dir, parts: [] }, ctx, { concurrency: 1, timeBudgetSec: 5 });
  const st = fs.lstatSync(dir);
  assert.equal(out.exists, true);
  assert.equal(out.pathMtimeMs, st.mtimeMs);
  assert.equal(out.pathBirthtimeMs, st.birthtimeMs);
});

test('build root 有缺失测量时间、发现截断或拒绝访问时都不能复用', () => {
  const config = configFor();
  const target = scanFor(config);
  const opts = optionsFor(config, target);
  for (const change of [
    { measuredAt: undefined },
    { truncated: true },
    { denied: 1 },
  ]) {
    const prev = scanFor(config, { space: { buildDiscovery: { roots: [{
      configRoot: BUILD_ROOT, path: BUILD_ROOT, letter: liveLetter, exists: true, truncated: false,
      dirsVisited: 10, denied: 0, candidateCount: 1, measuredAt, freshness: 'measured', candidates: [], summaries: [], ...change,
    }] } } });
    assert.equal(I.shouldReuseBuildRoot(BUILD_ROOT, optionsFor(config, prev)).ok, false);
  }
  assert.equal(I.shouldReuseBuildRoot(BUILD_ROOT, { ...opts, previousScan: target }).ok, true);
});

test('所有 skip-eligible 单元沿用时 section freshness 为 volume-stable-reuse', async () => {
  const root = path.join(U.DIRS.tmp, `incremental-all-reuse-${process.pid}-${U.randomId(3)}`);
  fs.mkdirSync(root, { recursive: true });
  const config = {
    spaceTargets: [{ id: 'small', name: 'small', path: root, tier: 'C', category: 'temp' }],
    spaceDefaults: { concurrency: 1, timeBudgetSec: 1 },
    codexStandalone: null,
    discoverySkipDirs: [],
    thresholds: { buildDirMinBytes: 1, incrementalVolumeQuietGiB: 0.5, incrementalSystemVolumeQuietGiB: 2, incrementalMaxAgeHours: 6 },
  };
  const previous = scanFor(config, { space: {
    targets: [{ id: 'small', path: root, exists: true, measuredAt: new Date(Date.now() - 60000).toISOString(), complete: true, denied: 0, allocatedBytes: 77, tier: 'C', name: 'small', parts: [] }],
    buildDiscovery: null, buildDirs: [],
  } });
  const ctx = U.createContext({ config, phase: 'space', incremental: true, previousScan: previous,
    systemMeasuredThisTick: true, currentVolumes: previous.sections.system.data.volumes });
  const result = await space.run(ctx);
  assert.equal(result.targets[0].allocatedBytes, 77);
  assert.equal(result.targets[0].freshness, 'volume-stable-reuse');
  assert.equal(ctx.freshness, 'volume-stable-reuse');
  fs.rmSync(root, { recursive: true, force: true });
});

test('buildScan 根按卷独立判断；E: 静默可沿用，C: 活动时必须重新发现', async () => {
  const root = path.join(U.DIRS.tmp, `incremental-${process.pid}-${U.randomId(3)}`);
  fs.mkdirSync(root, { recursive: true });
  const roots = [root, 'C:\\cm-nonexistent-build-root'];
  const config = {
    spaceTargets: [], spaceDefaults: { concurrency: 4, timeBudgetSec: 2 }, codexStandalone: null,
    buildScan: { roots, depth: 3, timeBudgetSec: 1, kinds: [{ kind: 'next-build', dirName: '.next', sibling: 'package.json' }] },
    discoverySkipDirs: [], thresholds: { buildDirMinBytes: 1, incrementalVolumeQuietGiB: 0.5,
      incrementalSystemVolumeQuietGiB: 2, incrementalMaxAgeHours: 6 },
  };
  const configHash = U.hash(U.stableStringify(I.spaceConfigSubset(config)));
  const liveMeasuredAt = new Date(Date.now() - 60_000).toISOString();
  const previousVolumes = [
    { letter: 'E:', freeBytes: 100 * GiB, sizeBytes: 500 * GiB },
    { letter: 'C:', freeBytes: 100 * GiB, sizeBytes: 250 * GiB },
  ];
  const candidate = { kind: 'next-build', summaryOnly: false, path: path.join(root, '.next') };
  const previous = {
    id: '20261018-035900',
    sections: {
      system: { status: 'ok', data: { volumes: previousVolumes } },
      space: { status: 'ok', data: {
        configHash, targets: [], buildDirs: [{ path: candidate.path, kind: 'next-build', allocatedBytes: 2048, measuredAt,
          freshness: 'measured', trackedFiles: 0, ignored: true }],
        buildDiscovery: { roots: [{ configRoot: root, path: root, letter: 'E:', exists: true, truncated: false,
          dirsVisited: 10, denied: 0, candidateCount: 1, measuredAt: liveMeasuredAt, freshness: 'measured', candidates: [candidate], summaries: [] }] },
      } },
    },
  };
  const currentVolumes = previousVolumes.map(v => v.letter === 'C:' ? { ...v, freeBytes: v.freeBytes - 3 * GiB } : { ...v });
  const ctx = U.createContext({ config, phase: 'space', incremental: true, previousScan: previous,
    currentVolumes, systemMeasuredThisTick: true });
  const data = await space.run(ctx);
  assert.equal(data.buildDiscovery.roots[0].freshness, 'volume-stable-reuse');
  assert.equal(data.buildDiscovery.roots[0].candidateCount, 1);
  assert.equal(data.buildDiscovery.roots[1].freshness, 'measured');
  assert.equal(data.buildDiscovery.roots[1].exists, false);
  assert.equal(data.buildDirs[0].freshness, 'volume-stable-reuse');
  assert.equal(ctx.freshness, 'mixed');
  assert.ok(ctx.limits.some(x => x.includes('该根上新出现的 target/.next')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('构建发现根自身是 junction 时不跟随', async t => {
  const base = path.join(U.DIRS.tmp, `incremental-junction-${process.pid}-${U.randomId(3)}`);
  const target = path.join(base, 'target');
  const link = path.join(base, 'link');
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(path.join(target, 'repo', '.next'), { recursive: true });
  fs.writeFileSync(path.join(target, 'repo', 'package.json'), '{}');
  fs.symlinkSync(target, link, 'junction');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const found = await space.discoverBuildDirs({ roots: [link], kinds: [{ kind: 'next-build', dirName: '.next', sibling: 'package.json' }], depth: 4 }, [], { deadline: Date.now() + 10000 });
  assert.deepEqual(found.candidates, []);
  assert.equal(found.roots[0].exists, false);
  assert.equal(found.roots[0].isReparse, true);
});

test('guard 的占用查询支持 timeoutMs 注入，缺省值维持动作层契约且不返回命令行', async () => {
  const seen = [];
  const pwshJson = async (script, opts) => {
    seen.push({ script, opts });
    return script.includes('$needles')
      ? { ok: true, data: { hits: [{ pid: 42, name: 'node.exe' }] } }
      : { ok: true, data: { lockers: [{ pid: 43, name: 'pwsh.exe' }], checked: 1 } };
  };
  const lock = await occupancy.findLockers(['C:\\sample.bin'], { pwshJson, timeoutMs: 12345 });
  assert.equal(seen[0].opts.timeoutMs, 12345);
  assert.deepEqual(lock.lockers, [{ pid: 43, name: 'pwsh.exe' }]);
  const refs = await occupancy.processesReferencing(['C:\\sample'], { pwshJson, timeoutMs: 23456 });
  assert.equal(seen[1].opts.timeoutMs, 23456);
  assert.deepEqual(refs.processes, [{ pid: 42, name: 'node.exe' }]);
  assert.equal(JSON.stringify(refs).includes('CommandLine'), false);

  seen.length = 0;
  await occupancy.findLockers(['C:\\sample.bin'], { pwshJson });
  await occupancy.processesReferencing(['C:\\sample'], { pwshJson });
  assert.equal(seen[0].opts.timeoutMs, 120000);
  assert.equal(seen[1].opts.timeoutMs, 60000);
});

test('占用查询 30 秒预算把 walk 和 Restart Manager 的真实墙钟各计一次', async () => {
  let elapsed = 0;
  let lockerTimeout = null;
  const obj = { kind: 'target', path: 'C:\\sample', tier: 'A' };
  const left = await space.collectOccupancy([obj], { signal: null }, {
    now: () => elapsed,
    walkFn: async (_p, opts) => {
      assert.equal(opts.budgetMs, 15000);
      elapsed += 5000;
      return { exists: true, complete: true, denied: 0, files: 1, dirs: 1, samples: ['C:\\sample\\a.bin'] };
    },
    guardApi: {
      findLockers: async (_files, opts) => {
        lockerTimeout = opts.timeoutMs;
        elapsed += 3000;
        return { ok: true, lockers: [{ pid: 123, name: 'node.exe' }], checked: 1, total: 1, sampled: false };
      },
      processesReferencing: async () => ({ ok: true, processes: [] }),
    },
  });
  assert.equal(lockerTimeout, 25000);
  assert.equal(left, 22000);
  assert.deepEqual(obj.occupancy.processes, [{ pid: 123, name: 'node.exe' }]);
  assert.equal(obj.occupancy.ok, true);
});
