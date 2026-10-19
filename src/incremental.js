'use strict';

const fs = require('fs');
const path = require('path');
const U = require('./util');

const HEX_256 = /^[a-f0-9]{64}$/i;

function volumeLetterOf(absOrConfigRoot) {
  const abs = U.expandPath(absOrConfigRoot);
  if (!abs || /%[^%]+%/.test(abs)) return null;
  const root = path.parse(abs).root;
  const m = /^([A-Za-z]):/.exec(root);
  return m ? `${m[1].toUpperCase()}:` : null;
}

function spaceConfigSubset(config = {}) {
  const th = config.thresholds || {};
  return {
    spaceTargets: config.spaceTargets,
    spaceDefaults: config.spaceDefaults,
    buildScan: config.buildScan,
    codexStandalone: config.codexStandalone,
    discoverySkipDirs: config.discoverySkipDirs,
    thresholds: {
      buildDirMinBytes: th.buildDirMinBytes,
      incrementalVolumeQuietGiB: th.incrementalVolumeQuietGiB,
      incrementalSystemVolumeQuietGiB: th.incrementalSystemVolumeQuietGiB,
      incrementalMaxAgeHours: th.incrementalMaxAgeHours,
    },
  };
}

function measuredAtIsFresh(value, config, now) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return false;
  const age = now - Date.parse(value);
  const hours = Number(config.thresholds && config.thresholds.incrementalMaxAgeHours);
  const maxAge = Number.isFinite(hours) && hours > 0 ? hours * 3600e3 : 6 * 3600e3;
  return age >= 0 && age < maxAge;
}

function basePreviousSpace({ previousScan, config, currentVolumes, systemMeasuredThisTick, incremental, now = Date.now() }) {
  if (incremental !== true) return { ok: false, reason: 'incremental-disabled' };
  if (!systemMeasuredThisTick || !Array.isArray(currentVolumes)) return { ok: false, reason: 'system-not-measured' };
  const section = previousScan && previousScan.sections && previousScan.sections.space;
  if (!section || section.status === 'error' || !section.data || typeof section.data !== 'object') return { ok: false, reason: 'previous-space-unavailable' };
  const data = section.data;
  const currentHash = U.hash(U.stableStringify(spaceConfigSubset(config)));
  if (!HEX_256.test(data.configHash || '') || data.configHash !== currentHash) return { ok: false, reason: 'config-changed' };
  const prevSystem = previousScan.sections.system;
  if (!prevSystem || !prevSystem.data || !Array.isArray(prevSystem.data.volumes)) return { ok: false, reason: 'previous-volumes-unavailable' };
  const prevVolumes = new Map(prevSystem.data.volumes.filter(v => v && v.letter).map(v => [String(v.letter).toUpperCase(), v]));
  const curVolumes = new Map(currentVolumes.filter(v => v && v.letter).map(v => [String(v.letter).toUpperCase(), v]));
  const systemDrive = volumeLetterOf(process.env.SystemRoot || `${process.env.SystemDrive || 'C:'}\\Windows`);
  return { ok: true, data, prevVolumes, curVolumes, systemDrive, now };
}

function quietVolume(letter, base, config) {
  if (!letter || !base.ok) return { ok: false, reason: base.reason || 'unknown-volume' };
  const prev = base.prevVolumes.get(letter);
  const cur = base.curVolumes.get(letter);
  if (!prev || !cur || !Number.isFinite(prev.freeBytes) || !Number.isFinite(cur.freeBytes)) return { ok: false, reason: 'unknown-free-bytes' };
  const th = config.thresholds || {};
  const configured = letter === base.systemDrive ? th.incrementalSystemVolumeQuietGiB : th.incrementalVolumeQuietGiB;
  const limit = Number.isFinite(Number(configured)) ? Number(configured) : (letter === base.systemDrive ? 2 : 0.5);
  const deltaGiB = Math.abs(cur.freeBytes - prev.freeBytes) / U.GiB;
  return { ok: deltaGiB < limit, letter, deltaGiB, limit, reason: deltaGiB < limit ? null : 'volume-changed' };
}

// 廉价只读校验：目录自身的 mtime/birthtime 会随内容增删（改名、新建、删除子项）而更新，
// 因此能捕捉「同卷删 5 GiB + 写 5 GiB」这类可用空间净差很小、但目标实际换了手的陈旧测量。
// 路径已不存在时旧数字必然失效，直接拒绝复用；无权限等无法判断的情况不据此下结论，交回既有 TTL 口径。
// 有了基准时间戳（上一次测量写入 pathMtimeMs/pathBirthtimeMs）后再比较，命中变化即要求重测。
function pathStampOk(unit) {
  if (!unit || typeof unit.path !== 'string' || !unit.path) return { ok: false, reason: 'target-path-missing' };
  let st;
  try { st = fs.lstatSync(unit.path); }
  catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return { ok: false, reason: 'target-missing' };
    // 权限/占用/IO 错误无法确认路径没变，不能沿用旧测量。
    return { ok: false, reason: 'target-unreadable' };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: 'target-is-link' };
  if (!st.isDirectory()) return { ok: false, reason: 'target-not-directory' };
  const hasBase = Number.isFinite(unit.pathMtimeMs) || Number.isFinite(unit.pathBirthtimeMs);
  if (!hasBase) return { ok: true };
  const mtimeChanged = Number.isFinite(unit.pathMtimeMs) && st.mtimeMs !== unit.pathMtimeMs;
  const birthChanged = Number.isFinite(unit.pathBirthtimeMs) && st.birthtimeMs !== unit.pathBirthtimeMs;
  if (mtimeChanged || birthChanged) return { ok: false, reason: 'target-path-churned' };
  return { ok: true };
}

function commonForUnit(unit, base, config) {
  if (!base.ok) return { ok: false, reason: base.reason };
  if (!measuredAtIsFresh(unit && unit.measuredAt, config, base.now)) return { ok: false, reason: 'stale-or-missing-measuredAt' };
  const quiet = quietVolume(volumeLetterOf(unit.path), base, config);
  if (!quiet.ok) return quiet;
  const stamp = pathStampOk(unit);
  if (!stamp.ok) return stamp;
  return { ok: true, ...quiet };
}

function shouldReuseSpaceTarget(targetConfig, options = {}) {
  const base = basePreviousSpace(options);
  if (!base.ok) return { ok: false, reason: base.reason };
  const cfg = options.config || {};
  const prev = (base.data.targets || []).find(t => t && t.id === targetConfig.id);
  if (!prev) return { ok: false, reason: 'target-not-found' };
  // 上次就没测到东西（路径不存在）：不能把「不存在」当成可沿用的测量结果。
  if (prev.exists !== true) return { ok: false, reason: 'target-missing' };
  const expectedPath = U.expandPath(targetConfig.path);
  if (!expectedPath || U.norm(prev.path || '') !== U.norm(expectedPath)) return { ok: false, reason: 'target-path-changed' };
  const readiness = commonForUnit(prev, base, cfg);
  if (!readiness.ok) return readiness;
  const full = prev.complete === true && prev.denied === 0;
  const lowerBound = prev.truncatedReason === 'time-budget' && prev.denied === 0 && Number.isFinite(prev.allocatedBytes);
  if (!full && !lowerBound) return { ok: false, reason: 'previous-measure-ineligible' };
  return { ok: true, previous: prev, lowerBound, ...readiness };
}

function shouldReuseBuildRoot(configRoot, options = {}) {
  const base = basePreviousSpace(options);
  if (!base.ok) return { ok: false, reason: base.reason };
  const cfg = options.config || {};
  const expanded = U.expandPath(configRoot);
  if (!expanded || /%[^%]+%/.test(expanded)) return { ok: false, reason: 'root-expansion-failed' };
  const prev = base.data.buildDiscovery && (base.data.buildDiscovery.roots || [])
    .find(r => r && r.configRoot === configRoot);
  if (!prev) return { ok: false, reason: 'root-not-found' };
  if (prev.exists !== true || prev.truncated !== false || prev.denied > 0) return { ok: false, reason: 'root-incomplete' };
  if (U.norm(prev.path || '') !== U.norm(expanded)) return { ok: false, reason: 'root-path-changed' };
  const readiness = commonForUnit(prev, base, cfg);
  if (!readiness.ok) return readiness;
  return { ok: true, previous: prev, ...readiness };
}

module.exports = { volumeLetterOf, spaceConfigSubset, measuredAtIsFresh, shouldReuseSpaceTarget, shouldReuseBuildRoot };
