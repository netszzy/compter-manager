'use strict';
// 跨进程文件锁：wx 独占创建；陈旧锁只能由「按代际命名的接管票」持有者删除。
// 票名由被接管锁的代际决定，所以同一代际只有一个进程能拿到票：
// 不会出现「两个接管者都确认陈旧，其中一个删掉另一个刚建好的新锁」的窗口。
// 票按代际命名，不同代际的接管互不阻塞，残留票也不会挡住后续代的正常获取。

const fsp = require('fs').promises;
const path = require('path');
const { hash, randomId } = require('./ids');
const { readJson } = require('./fs');

const defaultSleep = ms => new Promise(r => setTimeout(r, ms));

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

async function defaultOwnerAlive(cur) {
  if (!cur || !Number.isInteger(cur.pid)) return false;
  // 同进程的并发请求（例如两个台账写）也要互斥：自己进程的锁/票按占用处理。
  if (cur.pid === process.pid) return true;
  return pidAlive(cur.pid);
}

const generationOf = (cur, st) => (cur && typeof cur.token === 'string' && cur.token)
  ? `t${hash(cur.token).slice(0, 24)}`
  : `s${hash(`${st ? st.ino : 'x'}:${st ? Math.round(st.mtimeMs) : 0}:${st ? st.size : 0}`).slice(0, 24)}`;

function busyError(owner) {
  const e = new Error(`锁被占用${owner && owner.pid ? `（进程 ${owner.pid}）` : ''}`);
  e.code = 'BUSY';
  e.owner = owner || null;
  return e;
}

/**
 * 获取跨进程锁。
 * @param {string} file 锁文件路径
 * @param {{token?:string, payload?:object, staleMs?:number, maxAttempts?:number,
 *          isStale?:(cur:object|null, st:object|null, age:number)=>Promise<boolean>,
 *          ownerAlive?:(cur:object)=>Promise<boolean>, ticketGraceMs?:number,
 *          waitWhileHeld?:boolean, pollMs?:number|(()=>number),
 *          fsx?:object, sleep?:(ms:number)=>Promise<void>}} opts
 * @returns {Promise<{file:string, token:string, release:()=>Promise<void>}>}
 */
async function acquire(file, opts = {}) {
  const fsx = opts.fsx || fsp;
  const sleep = opts.sleep || defaultSleep;
  const token = opts.token || randomId(8);
  const staleMs = Number.isFinite(opts.staleMs) ? opts.staleMs : 15000;
  const maxAttempts = Number.isInteger(opts.maxAttempts) && opts.maxAttempts > 0 ? opts.maxAttempts : 8;
  const ticketGraceMs = Number.isFinite(opts.ticketGraceMs) ? opts.ticketGraceMs : 10000;
  const ownerAlive = opts.ownerAlive || defaultOwnerAlive;
  const waitWhileHeld = opts.waitWhileHeld === true;
  const pollMs = typeof opts.pollMs === 'function'
    ? opts.pollMs
    : () => (opts.pollMs != null ? opts.pollMs : 20 + Math.floor(Math.random() * 30));
  const payload = opts.payload || {};
  const body = JSON.stringify({ pid: process.pid, token, ...payload, at: new Date().toISOString() });
  await fsx.mkdir(path.dirname(file), { recursive: true });
  let last = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await fsx.writeFile(file, body, { flag: 'wx' });
      // 回读确认拿到的是自己这一代：wx 不会覆盖，这里防的是盘上被外部改写。
      const mine = await readJson(file, null);
      if (!mine || mine.token !== token) throw busyError(mine || null);
      return { file, token, release: () => release(file, token, fsx) };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const cur = await readJson(file, null);
    last = cur;
    const st = await fsx.stat(file).catch(() => null);
    if (!cur && !st) continue; // 另一个接管者刚删掉陈旧锁：直接进入下一轮竞争创建
    const age = st ? Date.now() - st.mtimeMs : Infinity;
    if (!cur && age < 10000) { // 内容为空且刚创建：别的实例正在写入
      if (waitWhileHeld) { await sleep(pollMs()); continue; }
      throw busyError(null);
    }
    // 默认口径：持有者已死，或锁龄超过上限（临界区只应持续毫秒）。
    const stale = opts.isStale ? await opts.isStale(cur, st, age) : (!cur || !(await ownerAlive(cur)) || age > staleMs);
    if (!stale) {
      // 短临界区（台账/历史追加）宁可等也不失败；执行动作则立即报忙，不排队。
      if (waitWhileHeld && cur) { await sleep(pollMs()); continue; }
      throw busyError(cur);
    }

    // 接管票：按代际命名、wx 原子创建。只有持票者可以删除这一代锁。
    const gen = generationOf(cur, st);
    const ticket = `${file}.break-${gen}`;
    const ticketToken = randomId(8);
    try {
      await fsx.writeFile(ticket, JSON.stringify({ pid: process.pid, ...payload, token: ticketToken, gen, at: new Date().toISOString() }), { flag: 'wx' });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const t = await readJson(ticket, null);
      const tst = await fsx.stat(ticket).catch(() => null);
      const tAge = tst ? Date.now() - tst.mtimeMs : Infinity;
      // 同进程的并发请求（例如两个台账写）也要互斥：不能把自己进程的票当成死票回收。
      const tAlive = t && t.pid === process.pid ? true : (t ? await ownerAlive(t).catch(() => false) : false);
      // 票主还在接管：等它结束（它会删掉陈旧锁或创建新锁，下一轮就能看到结果）。
      if (tAlive && tAge < ticketGraceMs) { await sleep(pollMs()); continue; }
      // 票主已死或长期未释放：回收。持票者删除锁前还会核对代际，回收不会误删新锁。
      await fsx.rm(ticket, { force: true }).catch(() => {});
      continue;
    }
    try {
      // 复核：锁仍是判定为陈旧的那一代，才允许删除。
      const again = await readJson(file, null);
      const st2 = await fsx.stat(file).catch(() => null);
      if (generationOf(again, st2) !== gen) continue;
      await fsx.rm(file, { force: true });
    } finally {
      const mine = await readJson(ticket, null).catch(() => null);
      if (mine && mine.token === ticketToken) await fsx.rm(ticket, { force: true }).catch(() => {});
    }
  }
  throw busyError(last);
}

async function release(file, token, fsx = fsp) {
  const cur = await readJson(file, null);
  if (cur && cur.token === token) await fsx.rm(file, { force: true }).catch(() => {});
}

module.exports = { acquire, release, pidAlive, generationOf };
