'use strict';
// 共享的实际占用测量器（git 测 linked worktree、space 测缓存/构建目录共用）。
// 口径：lstat(bigint).blocks*512；硬链接按 dev:ino 去重；不跟随 junction/symlink；
// 有并发上限和时间预算，超时如实标记为下界（complete=false），不把未知记成 0。

const fsp = require('fs').promises;
const fs = require('fs');
const path = require('path');
const U = require('../util');

const VANISHED = new Set(['ENOENT', 'ENOTDIR']);   // 遍历期间被删掉的项，不算拒绝访问
const BATCH = 64;                                  // 一个工作项里串行 lstat 的文件数
const MAX_DENIED_SAMPLES = 5;
const DAY_MS = 86400000;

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
    files: 0, dirs: 0, denied: 0, deniedSamples: [], reparseSkipped: 0,
    pending: 0,     // 尚未完整处理的工作项数，用于判定一级子项是否测完
  };
}

/**
 * 测量目录（或单个文件）的实际占用。永不 reject。
 * @param {string} target
 * @param {object} [opts]
 * @param {number} [opts.concurrency]   同时进行的 fs 操作上限，默认 config.spaceDefaults.concurrency
 * @param {number} [opts.timeBudgetMs]  超时立即停止派发，结果为下界
 * @param {AbortSignal} [opts.signal]
 * @param {boolean} [opts.hardlinkCheck] 统计 nlink 大于本目标内出现次数的文件（目录外仍有引用）
 * @param {number} [opts.oldDays]       mtime 早于 N 天的文件实际占用计入 oldBytes
 * @param {boolean} [opts.topLevel]     同一次遍历按一级子项分别累计，返回 children
 * @param {number} [opts.now]           测试用：oldDays 的基准时间
 * @param {(p:{files:number, allocatedBytes:number})=>void} [opts.onProgress]
 */
async function measure(target, opts = {}) {
  const t0 = Date.now();
  const def = defaults();
  const concurrency = Math.max(1, Math.floor(opts.concurrency || def.concurrency));
  const budgetMs = opts.timeBudgetMs != null ? Math.max(0, opts.timeBudgetMs) : def.timeBudgetMs;
  const deadline = t0 + budgetMs;
  const signal = opts.signal;
  const hardlinkCheck = !!opts.hardlinkCheck;
  const oldDays = opts.oldDays > 0 ? opts.oldDays : null;
  const oldBefore = oldDays ? (opts.now || Date.now()) - oldDays * DAY_MS : null;
  const topLevel = !!opts.topLevel;
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const progressEvery = opts.progressIntervalMs || 2000;
  const root = path.resolve(String(target));

  const total = newStats();
  const children = [];
  // 只有 nlink>1 的文件才可能在树里出现多次，只为它们记去重键，避免百万级文件撑爆内存。
  const multi = new Map();
  let exists = true;
  let rootComplete = true;
  let truncatedReason = null;
  let lastProgress = t0;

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
  const addFile = (st, child) => {
    const alloc = typeof st.blocks === 'bigint' ? st.blocks * 512n : BigInt(st.size);
    const nlink = Number(st.nlink);
    let first = true;
    if (nlink > 1 && st.ino !== 0n) {
      const key = `${st.dev}:${st.ino}`;
      const rec = multi.get(key);
      if (rec) { rec.occ++; first = false; }
      else multi.set(key, { nlink, occ: 1, alloc, child });
    }
    const isOld = first && oldBefore != null && Number(st.mtimeMs) < oldBefore;
    for (const s of statsOf(child)) {
      s.logical += st.size;
      s.files++;
      if (first) s.allocated += alloc;
      if (isOld) s.old += alloc;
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
      if (!VANISHED.has(e.code)) {
        deny(item.child, item.path);
        if (item.isRoot) rootComplete = false;
      }
      return true;
    }
    const files = new Map();   // child -> names（根目录下每个文件就是自己的一级子项）
    for (const ent of entries) {
      const child = item.child || (topLevel ? newChild(ent.name, ent.isDirectory()) : null);
      const p = path.join(item.path, ent.name);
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
        if (!VANISHED.has(e.code)) deny(item.child, p);
        continue;
      }
      if (st.isSymbolicLink()) skipReparse(item.child);
      else if (st.isDirectory()) { countDir(item.child); push({ type: 'dir', path: p, child: item.child }); }
      else addFile(st, item.child);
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
    return out;
  };

  let rootSt;
  try {
    rootSt = await fsp.lstat(root, { bigint: true });
  } catch (e) {
    if (VANISHED.has(e.code)) exists = false;
    else { deny(null, root); rootComplete = false; }
    return result();
  }
  if (rootSt.isSymbolicLink()) { skipReparse(null); return result(); }
  if (!rootSt.isDirectory()) { addFile(rootSt, null); return result(); }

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

module.exports = { measure, emptyMeasure, finalize, BATCH };
