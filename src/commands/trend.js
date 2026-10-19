'use strict';
const scanner = require('../scan');
const { opt, has, out } = require('./_shared');

async function run() {
  const H = require('../history');
  let limit = 10;
  if (has('--limit')) {
    const raw = opt('--limit');
    limit = Number(raw);
    if (raw == null || raw.startsWith('--') || !Number.isInteger(limit) || limit < 1) {
      process.stderr.write('--limit 必须是正整数。\n');
      process.exit(2);
    }
  }
  const seeded = await H.seedIfMissing(scanner);
  if (seeded) process.stderr.write(`  首次运行：已用现有 ${seeded} 次巡检补齐 runs/history.jsonl\n`);
  out(H.renderTrend(await H.read(), { limit }));
}

module.exports = { run };
