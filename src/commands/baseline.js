'use strict';
const scanner = require('../scan');
const baselineStore = require('../baselineStore');
const { opt, has, out } = require('./_shared');

async function run() {
  const sub = process.argv[3] || '';
  if (sub === 'show') {
    const b = await baselineStore.load();
    out(b || { baseline: null });
    return;
  }
  if (sub === 'clear') {
    await baselineStore.clear();
    out({ baseline: null, cleared: true });
    return;
  }
  if (sub === 'set') {
    const id = process.argv[4];
    if (!id) { process.stderr.write('用法：node src/cli.js baseline set <巡检ID> [--label "..."] [--note "..."]\n'); process.exit(2); }
    const scan = await scanner.loadScan(id);
    if (!scan) throw Object.assign(new Error(`找不到巡检 ${id}`), { code: 'NOT_FOUND' });
    if (scan.aborted) throw Object.assign(new Error('被取消的巡检不能设为基线'), { code: 'BASELINE_ABORTED' });
    if (has('--note') && !opt('--note')) { process.stderr.write('--note 需要值。\n'); process.exit(2); }
    out(await baselineStore.set(id, { label: opt('--label'), note: opt('--note') }));
    return;
  }
  process.stderr.write('用法：node src/cli.js baseline set <巡检ID> [--label "..."] [--note "..."] | baseline show | baseline clear\n');
  process.exit(2);
}

module.exports = { run };
