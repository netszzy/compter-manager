'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');

const { acquire, generationOf } = require('../src/core/lockfile');

const tmpRoot = path.join(os.tmpdir(), `cm-lockfile-${process.pid}-${Date.now()}`);
fs.mkdirSync(tmpRoot, { recursive: true });
let seq = 0;
const lockPath = () => path.join(tmpRoot, `case-${++seq}`, '.lock');
const read = async p => JSON.parse(await fsp.readFile(p, 'utf8'));
const writeStale = async (p, cur) => {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, JSON.stringify(cur));
  const old = new Date(Date.now() - 60_000);
  await fsp.utimes(p, old, old);
};
const deadPid = 2147483644;

test.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

test('接管陈旧锁：并发接管者只有一个成功，新锁不会被另一个接管者删掉', async () => {
  const file = lockPath();
  await writeStale(file, { pid: deadPid, token: 'dead-generation', at: new Date(0).toISOString() });
  // A 删除陈旧锁后故意停顿：给 B 留出「也判定陈旧」的窗口（旧实现里正是这里互相删锁）
  const slowFsx = {
    mkdir: fsp.mkdir.bind(fsp),
    writeFile: fsp.writeFile.bind(fsp),
    stat: fsp.stat.bind(fsp),
    readFile: fsp.readFile.bind(fsp),
    rm: async (p, o) => {
      if (path.resolve(p) === path.resolve(file)) await new Promise(r => setTimeout(r, 60));
      return fsp.rm(p, o);
    },
  };
  const a = acquire(file, { token: 'aaaa', maxAttempts: 4, fsx: slowFsx });
  await new Promise(r => setTimeout(r, 10));
  const b = acquire(file, { token: 'bbbb', maxAttempts: 4 });
  const results = await Promise.allSettled([a, b]);
  const ok = results.filter(r => r.status === 'fulfilled');
  assert.equal(ok.length, 1, `只能有一个持有者：${JSON.stringify(results.map(r => r.status === 'fulfilled' ? r.value.token : r.reason.code))}`);
  const winner = ok[0].value;
  assert.equal((await read(file)).token, winner.token, '盘上的锁必须是成功者的 token');
  const debris = (await fsp.readdir(path.dirname(file))).filter(n => n.includes('.break-'));
  assert.deepEqual(debris, [], '接管票不得残留');
  await winner.release();
  assert.equal(fs.existsSync(file), false);
});

test('陈旧锁并发接管：多轮竞争都只产生一个持有者', async () => {
  for (let round = 0; round < 15; round++) {
    const file = lockPath();
    await writeStale(file, { pid: deadPid, token: `dead-${round}` });
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => acquire(file, { token: `t${round}-${i}`, maxAttempts: 3 })));
    const winners = results.filter(r => r.status === 'fulfilled');
    assert.equal(winners.length, 1, `第 ${round} 轮出现 ${winners.length} 个持有者`);
    assert.equal((await read(file)).token, winners[0].value.token);
    await winners[0].value.release();
  }
});

test('活进程持锁立即报忙；死进程留下的旧格式锁可接管', async () => {
  const file = lockPath();
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, JSON.stringify({ pid: process.ppid, token: 'live' }));
  await assert.rejects(acquire(file, { token: 'mine', maxAttempts: 2 }), e => e.code === 'BUSY');
  assert.equal((await read(file)).token, 'live');

  await fsp.writeFile(file, JSON.stringify({ pid: deadPid, token: 'dead' }));
  const lease = await acquire(file, { token: 'mine', maxAttempts: 3 });
  assert.equal((await read(file)).token, 'mine');
  await lease.release();
});

test('遗留接管票：票主已死可回收；票主还活着时不抢票也不删锁', async () => {
  const file = lockPath();
  await writeStale(file, { pid: deadPid, token: 'dead-generation' });
  const gen = generationOf({ token: 'dead-generation' }, null);
  const ticket = `${file}.break-${gen}`;
  await fsp.writeFile(ticket, JSON.stringify({ pid: deadPid, token: 'abandoned', gen }));
  const lease = await acquire(file, { token: 'recovery', maxAttempts: 4 });
  assert.equal((await read(file)).token, 'recovery');
  await lease.release();

  const file2 = lockPath();
  await writeStale(file2, { pid: deadPid, token: 'dead-generation-2' });
  const ticket2 = `${file2}.break-${generationOf({ token: 'dead-generation-2' }, null)}`;
  await fsp.writeFile(ticket2, JSON.stringify({ pid: process.ppid, token: 'held', gen: 'x' }));
  await assert.rejects(acquire(file2, { token: 'should-wait', maxAttempts: 2, pollMs: 5 }), e => e.code === 'BUSY');
  assert.equal((await read(file2)).token, 'dead-generation-2', '别人的票有效时不得删除陈旧锁');
  await fsp.rm(ticket2, { force: true });
});

test('接管期间内容为空且刚创建的锁按占用处理（不误删正在写入的实例）', async () => {
  const file = lockPath();
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, '');
  await assert.rejects(acquire(file, { token: 'mine', maxAttempts: 2 }), e => e.code === 'BUSY');
});

test('等待模式：短临界区锁被占用时排队，释放后拿到', async () => {
  const file = lockPath();
  const a = await acquire(file, { token: 'a', waitWhileHeld: true, maxAttempts: 50, pollMs: 5 });
  let got = false;
  const b = acquire(file, { token: 'b', waitWhileHeld: true, maxAttempts: 50, pollMs: 5 }).then(l => { got = true; return l; });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(got, false, '锁没释放前不应拿到');
  await a.release();
  const lb = await b;
  assert.equal((await read(file)).token, 'b');
  await lb.release();
});
