'use strict';
// 机械盘冷缓存下扩大 libuv 线程池可让空间测量快 1.3-1.5 倍（只影响本进程）。
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '16';
// 开发用：单独运行一个采集器并输出 Section JSON。
// 用法：node src/dev/run-collector.js <system|processes|devenv|agents|git|space|health> [--out file]
// 本入口不做增量复用、也不做提权确认：health 的可靠性计数按「未确认」跳过，space 强制完整测量。

const fs = require('fs');
const path = require('path');
const U = require('../util');

const IDS = ['system', 'processes', 'devenv', 'agents', 'git', 'space', 'health'];
const USAGE = 'usage: node src/dev/run-collector.js <collector> [--out file]';

async function main() {
  const id = process.argv[2];
  if (!id) {
    console.error(USAGE);
    process.exit(2);
  }
  // id 会变成 require 的路径片段与 ctx.phase，必须先按白名单收口
  if (!IDS.includes(id)) {
    console.error(`未知采集器：${id}；可用：${IDS.join(', ')}`);
    process.exit(2);
  }
  const outIdx = process.argv.indexOf('--out');
  let outFile = null;
  if (outIdx > 0) {
    if (outIdx === process.argv.length - 1) {
      console.error('--out 后面缺少文件路径');
      process.exit(2);
    }
    outFile = path.resolve(process.argv[outIdx + 1]);
    // 采集结果里含本机路径与启动项内容，落点不设约束就能覆盖配置或源码。
    const allowed = [U.DIRS.runs, U.DIRS.reports, U.DIRS.tmp];
    if (!allowed.some(d => U.isInside(d, outFile)) || U.norm(outFile).length <= 3) {
      console.error(`--out 只能落在 runs/、reports/ 或 .tmp/ 之下，已拒绝：${outFile}`);
      process.exit(2);
    }
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
  }
  const config = U.loadConfig();
  const ctx = U.createContext({
    config, phase: id,
    onEvent: ev => process.stderr.write(`[${ev.type}] ${ev.phase || ''} ${ev.message || ''}${ev.pct != null ? ` ${ev.pct}%` : ''}\n`),
  });
  const t0 = Date.now();
  let data = null, status = 'ok';
  try {
    data = await require('../collectors/' + id).run(ctx);
    if (ctx.errors.length) status = 'partial';
  } catch (e) {
    status = 'error';
    ctx.addError('collector', e.stack || e);
  }
  const section = { status, durationMs: Date.now() - t0, data, evidence: ctx.evidence, limits: ctx.limits, errors: ctx.errors };
  const json = JSON.stringify(section, null, 2);
  if (outFile) {
    try {
      fs.writeFileSync(outFile, json, { encoding: 'utf8', flag: 'wx' });
    } catch (e) {
      if (e.code === 'EEXIST') console.error(`目标已存在，不覆盖：${outFile}`);
      else console.error(`写入失败：${e.message}`);
      process.exit(1);
    }
  } else process.stdout.write(json + '\n');
  process.stderr.write(`status=${status} ms=${section.durationMs} errors=${ctx.errors.length}\n`);
}

main().catch(e => { console.error(String(e && e.stack || e)); process.exit(1); });
