'use strict';
const path = require('path');
const U = require('../util');
const scanner = require('../scan');
const { diffScans } = require('../governance/diff');
const { pick, has } = require('./_shared');

async function contextFor(scan, config) {
  let governance = null;
  try { governance = await require('../ledgerStore').view(scan, config); } catch { /* 报告仍可生成摘要 */ }
  let diff = await U.readJson(path.join(U.DIRS.runs, scan.id, 'diff.json'), null);
  if (!diff) {
    const runs = await scanner.listRuns();
    const idx = runs.findIndex(r => r.id === scan.id);
    const prev = idx >= 0 ? runs[idx + 1] : null;
    if (prev) { const from = await scanner.loadScan(prev.id); if (from) diff = diffScans(from, scan); }
  }
  const baseline = await require('../baselineStore').load().catch(() => null);
  return { governance, diff, baseline };
}

async function run(cmd, arg) {
  const scan = await pick(arg);
  const report = require('../report');
  const config = U.loadConfig();
  if (cmd === 'handoff') {
    if (has('--json')) {
      const ctx = await contextFor(scan, config);
      process.stdout.write(JSON.stringify(report.renderHandoffJson(scan, config, ctx), null, 2) + '\n');
    } else {
      process.stdout.write(report.renderHandoff(scan, config) + '\n');
    }
    return;
  }
  if (cmd === 'evidence') {
    process.stdout.write(report.renderEvidence(scan, config) + '\n');
    return;
  }
  const ctx = await contextFor(scan, config);
  process.stdout.write(report.renderSummary(scan, config, ctx) + '\n');
}

module.exports = { run };
