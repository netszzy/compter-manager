'use strict';
// 有界目录遍历（动作层私有实现）：实际分配口径 lstat blocks*512，dev:ino 去重，不跟随 junction/symlink。
// 超出时间预算、根目录 lstat 抛非 ENOENT、或遍历中任一处 readdir/lstat 被拒（denied>0），都如实标记 complete=false，
// 结果只是下界；根不可读时另用 statErrorCode 区分「确实不存在(ENOENT)」与「权限/瞬时错误」。同时收集抽样文件与嵌套 .git。

const fsp = require('fs').promises;
const path = require('path');
const U = require('../util');

const PRIORITY_EXT = new Set(['.exe', '.dll', '.node', '.pdb']);

/**
 * @param {string} root
 * @param {{budgetMs?:number, concurrency?:number, sampleLimit?:number, signal?:AbortSignal}} opts
 */
async function walk(root, opts = {}) {
  const { budgetMs = 20000, concurrency = 32, sampleLimit = 0, signal } = opts;
  const t0 = Date.now();
  const r = {
    path: root, exists: false, isReparse: false, statErrorCode: null,
    allocatedBytes: 0, logicalBytes: 0, files: 0, dirs: 0,
    complete: true, truncatedReason: null, denied: 0, deniedSamples: [], reparseSkipped: 0,
    gitMarkers: [], samples: [], ms: 0,
  };
  const finish = () => { r.ms = Date.now() - t0; return r; };
  let st;
  try {
    st = await fsp.lstat(root, { bigint: true });
  } catch (e) {
    r.statErrorCode = e.code || 'ERR';
    // 非 ENOENT（EPERM/瞬时 IO 错）分不清「不存在」与「读不到」：计入 denied 并置 complete=false，消费方据此拒绝当作已清空
    if (e.code !== 'ENOENT') { r.denied++; r.complete = false; r.deniedSamples.push(root); }
    return finish();
  }
  r.exists = true;
  if (st.isSymbolicLink()) { r.isReparse = true; r.reparseSkipped = 1; return finish(); }
  if (!st.isDirectory()) {
    r.files = 1;
    r.allocatedBytes = Number(st.blocks * 512n);
    r.logicalBytes = Number(st.size);
    if (sampleLimit > 0) r.samples.push(root);
    return finish();
  }

  const seen = new Set();
  let alloc = 0n, logical = 0n;
  const prio = [], other = [];
  const statLimit = U.pLimit(concurrency);
  const over = () => (Date.now() - t0 > budgetMs ? 'time-budget' : (signal && signal.aborted ? 'aborted' : null));

  async function visit(dir) {
    let ents;
    try {
      ents = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      // 被拒绝访问的部分计入下界并标记未完成，避免把「没读到的」当成「不存在」的精确值
      r.denied++; r.complete = false;
      if (r.deniedSamples.length < 5) r.deniedSamples.push(dir);
      return [];
    }
    r.dirs++;
    const subdirs = [];
    const files = [];
    for (const ent of ents) {
      const full = path.join(dir, ent.name);
      if (ent.name.toLowerCase() === '.git') r.gitMarkers.push(full);
      if (ent.isSymbolicLink()) { r.reparseSkipped++; continue; }
      if (ent.isDirectory()) subdirs.push(full);
      else files.push(full);
    }
    await Promise.all(files.map(f => statLimit(async () => {
      let s;
      try { s = await fsp.lstat(f, { bigint: true }); } catch { r.denied++; r.complete = false; return; }
      if (s.isSymbolicLink()) { r.reparseSkipped++; return; }
      const key = `${s.dev}:${s.ino}`;
      if (seen.has(key)) return;
      seen.add(key);
      r.files++;
      alloc += s.blocks * 512n;
      logical += s.size;
      if (sampleLimit > 0) {
        const bucket = PRIORITY_EXT.has(path.extname(f).toLowerCase()) ? prio : other;
        if (bucket.length < sampleLimit) bucket.push(f);
      }
    })));
    return subdirs;
  }

  let queue = [root];
  while (queue.length) {
    const why = over();
    if (why) { r.complete = false; r.truncatedReason = why; break; }
    const batch = queue.splice(0, concurrency);
    const next = await Promise.all(batch.map(visit));
    for (const list of next) queue.push(...list);
  }
  r.allocatedBytes = Number(alloc);
  r.logicalBytes = Number(logical);
  if (sampleLimit > 0) r.samples = prio.concat(other).slice(0, sampleLimit);
  return finish();
}

module.exports = { walk, PRIORITY_EXT };
