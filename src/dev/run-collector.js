'use strict';
// 机械盘冷缓存下扩大 libuv 线程池可让空间测量快 1.3-1.5 倍（只影响本进程）。
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '16';
// 开发用：单独运行一个采集器并输出 Section JSON。
// 用法：node src/dev/run-collector.js <system|processes|devenv|agents|git|space> [--out file]

const fs = require('fs');
const path = require('path');
const U = require('../util');

async function main() {
  const id = process.argv[2];
  const outIdx = process.argv.indexOf('--out');
  if (!id) {
    console.error('usage: node src/dev/run-collector.js <collector> [--out file]');
    process.exit(2);
  }
  const config = U.loadConfig();
  const ctx = U.createContext({
    config, phase: id,
    onEvent: ev => process.stderr.write(`[${ev.type}] ${ev.phase || ''} ${ev.message || ''}${ev.pct != null ? ` ${ev.pct}%` : ''}\n`),
  });
  const t0 = Date.now();
  let data = null, status = 'ok';
  try {
    data = await require(path.join('..', 'collectors', id)).run(ctx);
    if (ctx.errors.length) status = 'partial';
  } catch (e) {
    status = 'error';
    ctx.addError('collector', e.stack || e);
  }
  const section = { status, durationMs: Date.now() - t0, data, evidence: ctx.evidence, limits: ctx.limits, errors: ctx.errors };
  const json = JSON.stringify(section, null, 2);
  if (outIdx > 0) fs.writeFileSync(process.argv[outIdx + 1], json, 'utf8');
  else process.stdout.write(json + '\n');
  process.stderr.write(`status=${status} ms=${section.durationMs} errors=${ctx.errors.length}\n`);
}

main();
