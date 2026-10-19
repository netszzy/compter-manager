'use strict';
const path = require('path');
const U = require('../util');
const scanner = require('../scan');
const { opt, has } = require('./_shared');

async function run() {
  let phases = [];
  if (has('--phases')) {
    const pi = process.argv.indexOf('--phases');
    const raw = pi >= 0 ? process.argv[pi + 1] : null;
    if (raw == null || raw.startsWith('--') || !raw.trim()) {
      process.stderr.write('--phases 需要逗号分隔的阶段列表，例如 system,agents。\n');
      process.exit(2);
    }
    phases = require('./_shared').validPhases(raw.split(',').map(s => s.trim()).filter(Boolean));
    if (!phases.length) {
      process.stderr.write('--phases 至少需要一个阶段，例如 system,agents。\n');
      process.exit(2);
    }
  }
  const elevatedReliability = has('--elevated-reliability');
  if (has('--full') && has('--incremental')) {
    process.stderr.write('不能同时指定 --full 与 --incremental。\n');
    process.exit(2);
  }
  if (elevatedReliability && opt('--confirm') !== scanner.ELEVATED_CONFIRM) {
    process.stderr.write(`--elevated-reliability 必须与 --confirm ${scanner.ELEVATED_CONFIRM} 一起使用。\n`);
    process.exit(2);
  }
  if (elevatedReliability && phases.length && !phases.includes('health')) {
    process.stderr.write('--elevated-reliability 需要在 --phases 中包含 health。\n');
    process.exit(2);
  }
  const triggerRaw = opt('--trigger');
  if (has('--trigger') && (!triggerRaw || triggerRaw.startsWith('--'))) {
    process.stderr.write('--trigger 需要值：cli、schedule、autofix-rescan 或 pc-audit。\n');
    process.exit(2);
  }
  const trigger = triggerRaw || 'cli';
  if (!['cli', 'schedule', 'autofix-rescan', 'pc-audit'].includes(trigger)) {
    process.stderr.write(`不支持的巡检 trigger：${trigger}\n`);
    process.exit(2);
  }
  const scan = await scanner.runScan({
    phases,
    incremental: !has('--full'),
    elevatedReliability,
    elevatedConfirm: opt('--confirm') || '',
    trigger,
    onEvent: ev => {
      if (ev.type === 'phase') process.stderr.write(`[${ev.index + 1}/${ev.total}] ${ev.title}\n`);
      else if (ev.type === 'phase-done') process.stderr.write(`    ${ev.phase}: ${ev.status} ${Math.round(ev.durationMs / 1000)}s\n`);
      else if (ev.type === 'log' && ev.message) process.stderr.write(`    ${ev.message}\n`);
    },
  });
  const dir = path.join(U.DIRS.runs, scan.id);
  process.stdout.write(JSON.stringify({
    id: scan.id, durationMs: scan.durationMs,
    phases: Object.fromEntries(Object.entries(scan.sections).map(([k, s]) => [k, s.status])),
    headline: scan.analysis && scan.analysis.headline,
    counts: scan.analysis && scan.analysis.counts,
    files: { scan: path.join(dir, 'scan.json'), report: path.join(dir, 'report.md'), evidence: path.join(dir, 'evidence.md'),
      handoff: path.join(dir, 'handoff.md'), handoffJson: path.join(dir, 'handoff.json'), diff: path.join(dir, 'diff.json') },
  }, null, 2) + '\n');
}

module.exports = { run };
