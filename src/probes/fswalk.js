'use strict';
// 唯一的目录遍历器（Phase 2 合并 collectors/fsmeasure.measure 与 actions/_measure.walk）。
// 口径只此一份：lstat(bigint).blocks*512；硬链接按 dev:ino 去重；不跟随 junction/symlink；
// 有并发上限与时间预算，超时/拒绝访问如实标记 complete=false（结果是下界），不把未知记成 0。
//
// 两个入口，返回形状各自保持不变：
//   measure(target, opts)  采集层与动作层共用的测量口径（topLevel/oldDays/hardlinkCheck）
//   walk(root, opts)       动作层核验与隔离预检（samples/gitMarkers/statErrorCode）
// 内部只有一次遍历实现（walk 是 measure 的 walkMode 适配）。

const fsp = require('fs').promises;
const fs = require('fs');
const path = require('path');
const U = require('../util');

const VANISHED = new Set(['ENOENT', 'ENOTDIR']);   // 遍历期间被删掉的项，不算拒绝访问
const BATCH = 64;                                  // 一个工作项里串行 lstat 的文件数
const MAX_DENIED_SAMPLES = 5;
const DAY_MS = 86400000;
const PRIORITY_EXT = new Set(['.exe', '.dll', '.node', '.pdb']);

// 按 config 文件的 mtime 失效缓存：server 常驻时改了 spaceDefaults 会立刻生效，
// 避免「configHash 取当前 config、而测量默认值取进程级永久缓存」两者漂移。
let cachedDefaults = null;
let cachedConfigMs = null;
function defaults() {
  let ms = null;
  try { ms = fs.statSync(U.CONFIG_PATH).mtimeMs; } catch { ms = null; }
  if (cachedDefaults && (ms == null || ms === cachedConfigMs)) return cachedDefaults;
  let d = {};
  try { d = U.loadConfig().spaceDefaults || {}; } catch { /* 配置缺失时用内置默认值 */ }
  cachedConfigMs = ms;
  cachedDefaults = {
    concurrency: d.concurrency || 48,
    timeBudgetMs: (d.timeBudgetSec || 120) * 1000,
  };
  return cachedDefaults;
}

function newStats() {
  return {
    allocated: 0n, logical: 0n, old: 0n, external: 0n,
    files: 0, dirs: 0, dirsVisited: 0, denied: 0, deniedSamples: [], reparseSkipped: 0,
    pending: 0,     // 尚未完整处理的工作项数，用于判定一级子项是否测完
  };
}

/**
 * 内部遍历：唯一的目录遍历实现。
 * walkMode=true 时额外收集 samples/gitMarkers/statErrorCode/dirsVisited，并按 dev:ino 去重 files/logical
 * （即 actions/_measure.walk 的语义）；默认 false 时保持 space/git 采集的 Measure 口径。
 */
async function scanTree(target, opts = {}) {
  const walkMode = opts.walkMode === true;
  const t0 = Date.now();
  const def = defaults();
  const concurrency = Math.max(1, Math.floor(opts.concurrency || (walkMode ? 32 : def.concurrency)));
  const budgetMs = opts.timeBudgetMs != null ? Math.max(0, opts.timeBudgetMs) : (walkMode ? 20000 : def.timeBudgetMs);
  const deadline = t0 + budgetMs;
  const signal = opts.signal;
  const hardlinkCheck = !!opts.hardlinkCheck;
  const oldDays = opts.oldDays > 0 ? opts.oldDays : null;
  const oldBefore = oldDays ? (opts.now || Date.now()) - oldDays * DAY_MS : null;
  const topLevel = !!opts.topLevel;
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const progressEvery = opts.progressIntervalMs || 2000;
  const sampleLimit = walkMode ? Math.max(0, Number(opts.sampleLimit) || 0) : 0;
  const root = path.resolve(String(target));

  const total = newStats();
  const children = [];
  // 非 walk 模式只为 nlink>1 的文件记去重键，避免百万级文件撑爆内存；
  // walk 模式按 dev:ino 去重全部文件（与旧 walk 一致）。
  const multi = new Map();
  const seen = walkMode ? new Set() : null;
  let exists = true;
  let rootComplete = true;
  let truncatedReason = null;
  let lastProgress = t0;
  let isReparse = false;
  let statErrorCode = null;
  const gitMarkers = [];
  const prio = [], other = [];

  const stopped = () => {
    if (truncatedReason) return true;
    if (signal && signal.aborted) { truncatedReason = 'aborted'; return true; }
    if (Date.now() >= deadline) { truncatedReason = 'time-budget'; return true; }
    return false;
  };

  const statsOf = child => (child ? [total, child.stats] : [total]);

  const deny = (child, p) => {
    for (const s of statsOf(child)) {
      s.denied++;
      if (s.deniedSamples.length < MAX_DENIED_SAMPLES) s.deniedSamples.push(p);
    }
  };
  const skipReparse = child => { for (const s of statsOf(child)) s.reparseSkipped++; };
  const countDir = child => { for (const s of statsOf(child)) s.dirs++; };

  // files/logicalBytes 按目录项计（不去重，与资源管理器的「大小」一致）；
  // allocatedBytes/oldBytes 按 dev:ino 去重，同一份数据只算一次。
  const addFile = (st, child, p) => {
    const alloc = typeof st.blocks === 'bigint' ? st.blocks * 512n : BigInt(st.size);
    const nlink = Number(st.nlink);
    let first = true;
    if (seen) {
      const key = `${st.dev}:${st.ino}`;
      if (seen.has(key)) first = false;
      else seen.add(key);
      if (nlink > 1 && st.ino !== 0n) multi.set(`${st.dev}:${st.ino}`, { nlink, occ: 1, alloc, child });
    } else if (nlink > 1 && st.ino !== 0n) {
      const key = `${st.dev}:${st.ino}`;
      const rec = multi.get(key);
      if (rec) { rec.occ++; first = false; }
      else multi.set(key, { nlink, occ: 1, alloc, child });
    }
    const isOld = first && oldBefore != null && Number(st.mtimeMs) < oldBefore;
    for (const s of statsOf(child)) {
      if (!seen || first) { s.logical += st.size; s.files++; }
      if (first) s.allocated += alloc;
      if (isOld) s.old += alloc;
    }
    if (sampleLimit > 0 && first && p) {
      const bucket = PRIORITY_EXT.has(path.extname(p).toLowerCase()) ? prio : other;
      if (bucket.length < sampleLimit) bucket.push(p);
    }
  };

  const stack = [];
  const push = item => {
    if (item.child) item.child.stats.pending++;
    stack.push(item);
  };

  const newChild = (name, isDir) => {
    const c = { name, isDir, stats: newStats() };
    children.push(c);
    return c;
  };

  // 返回 true 表示该工作项完整处理完。
  async function processDir(item) {
    let entries;
    try {
      entries = await fsp.readdir(item.path, { withFileTypes: true });
    } catch (e) {
      // 被拒绝访问的部分计入下界并标记未完成；walk 模式不区分「遍历期间消失」，与旧实现一致。
      if (walkMode || !VANISHED.has(e.code)) {
        deny(item.child, item.path);
        if (item.isRoot) rootComplete = false;
      }
      return true;
    }
    for (const s of statsOf(item.child)) s.dirsVisited++;
    const files = new Map();   // child -> names（根目录下每个文件就是自己的一级子项）
    for (const ent of entries) {
      const child = item.child || (topLevel ? newChild(ent.name, ent.isDirectory()) : null);
      const p = path.join(item.path, ent.name);
      if (walkMode && ent.name.toLowerCase() === '.git') gitMarkers.push(p);
      if (ent.isSymbolicLink()) { skipReparse(child); continue; }
      if (ent.isDirectory()) {
        countDir(child);
        push({ type: 'dir', path: p, child });
        continue;
      }
      // 普通文件和类型未知的项都交给 lstat 判定。
      let list = files.get(child);
      if (!list) { list = []; files.set(child, list); }
      list.push(ent.name);
    }
    for (const [child, names] of files) {
      for (let i = 0; i < names.length; i += BATCH) {
        push({ type: 'files', dir: item.path, names: names.slice(i, i + BATCH), child });
      }
    }
    return true;
  }

  async function processFiles(item) {
    for (const name of item.names) {
      if (stopped()) return false;
      const p = path.join(item.dir, name);
      let st;
      try {
        st = await fsp.lstat(p, { bigint: true });
      } catch (e) {
        if (walkMode || !VANISHED.has(e.code)) deny(item.child, p);
        continue;
      }
      if (st.isSymbolicLink()) skipReparse(item.child);
      else if (st.isDirectory()) { countDir(item.child); push({ type: 'dir', path: p, child: item.child }); }
      else addFile(st, item.child, p);
    }
    return true;
  }

  const result = () => {
    for (const rec of multi.values()) {
      if (rec.nlink > rec.occ) {
        total.external += rec.alloc;
        if (rec.child) rec.child.stats.external += rec.alloc;
      }
    }
    const ms = Date.now() - t0;
    const complete = !exists || (rootComplete && !truncatedReason);
    const out = finalize(total, { complete, truncatedReason: complete ? null : truncatedReason, ms, hardlinkCheck, oldDays });
    out.exists = exists;
    if (topLevel) {
      out.children = children.map(c => {
        // 全局被截断时，已无待处理工作项的一级子项仍然是完整的。
        const cComplete = complete || c.stats.pending === 0;
        return {
          name: c.name, isDir: c.isDir,
          ...finalize(c.stats, { complete: cComplete, truncatedReason: cComplete ? null : truncatedReason, ms, hardlinkCheck, oldDays }),
        };
      }).sort((a, b) => b.allocatedBytes - a.allocatedBytes);
    }
    if (walkMode) {
      out.isReparse = isReparse;
      out.statErrorCode = statErrorCode;
      out.dirsVisited = total.dirsVisited;
      out.gitMarkers = gitMarkers;
      out.samples = sampleLimit > 0 ? prio.concat(other).slice(0, sampleLimit) : [];
    }
    return out;
  };

  let rootSt;
  try {
    rootSt = await fsp.lstat(root, { bigint: true });
  } catch (e) {
    statErrorCode = e.code || 'ERR';
    if (VANISHED.has(e.code)) exists = false;
    else { deny(null, root); rootComplete = false; }
    return result();
  }
  if (rootSt.isSymbolicLink()) { isReparse = true; skipReparse(null); return result(); }
  if (!rootSt.isDirectory()) {
    addFile(rootSt, null, root);
    return result();
  }

  push({ type: 'dir', path: root, child: null, isRoot: true });
  await new Promise(resolve => {
    let running = 0;
    const pump = () => {
      while (running < concurrency && stack.length && !stopped()) {
        const item = stack.pop();
        running++;
        const work = item.type === 'dir' ? processDir(item) : processFiles(item);
        work.catch(() => false).then(done => {
          if (done && item.child) item.child.stats.pending--;
          running--;
          if (onProgress && Date.now() - lastProgress > progressEvery) {
            lastProgress = Date.now();
            try { onProgress({ files: total.files, allocatedBytes: Number(total.allocated) }); } catch { /* 进度回调失败不影响测量 */ }
          }
          pump();
        });
      }
      if (running === 0) resolve();
    };
    pump();
  });
  return result();
}

function finalize(s, { complete, truncatedReason, ms, hardlinkCheck, oldDays }) {
  return {
    allocatedBytes: Number(s.allocated),
    logicalBytes: Number(s.logical),
    files: s.files,
    dirs: s.dirs,
    externalHardlinkBytes: hardlinkCheck ? Number(s.external) : null,
    oldBytes: oldDays ? Number(s.old) : null,
    oldDays: oldDays || null,
    complete,
    truncatedReason,
    denied: s.denied,
    deniedSamples: s.deniedSamples.slice(),
    reparseSkipped: s.reparseSkipped,
    ms,
  };
}

/** 空结果（路径不存在或未测量时占位用）。 */
function emptyMeasure(extra = {}) {
  return {
    allocatedBytes: 0, logicalBytes: 0, files: 0, dirs: 0,
    externalHardlinkBytes: null, oldBytes: null, oldDays: null,
    complete: true, truncatedReason: null, denied: 0, deniedSamples: [], reparseSkipped: 0, ms: 0,
    ...extra,
  };
}

/**
 * 测量目录（或单个文件）的实际占用。永不 reject。
 * 返回字段固定为 Measure 形状：内部遍历的附加字段只在 walk() 里出现，避免采集产物多出字段。
 */
async function measure(target, opts = {}) {
  return scanTree(target, { ...opts, walkMode: false });
}

/**
 * 动作层的遍历口径：在 measure 之上保留 _measure.walk 的返回字段。
 * complete 额外要求 denied === 0（旧 walk 把任何拒绝访问都视为未遍历完）。
 */
async function walk(root, opts = {}) {
  const { budgetMs, concurrency = 32, sampleLimit = 0, signal } = opts;
  const m = await scanTree(root, {
    walkMode: true, concurrency, sampleLimit, signal,
    timeBudgetMs: budgetMs != null ? budgetMs : 20000,
  });
  return {
    path: root,
    exists: m.exists,
    isReparse: m.isReparse,
    statErrorCode: m.statErrorCode,
    allocatedBytes: m.allocatedBytes,
    logicalBytes: m.logicalBytes,
    files: m.files,
    dirs: m.dirsVisited,
    complete: m.complete && m.denied === 0,
    truncatedReason: m.truncatedReason,
    denied: m.denied,
    deniedSamples: m.deniedSamples,
    reparseSkipped: m.reparseSkipped,
    gitMarkers: m.gitMarkers,
    samples: m.samples,
    ms: m.ms,
  };
}

module.exports = { measure, walk, emptyMeasure, finalize, PRIORITY_EXT, BATCH };
