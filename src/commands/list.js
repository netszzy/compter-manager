'use strict';
const scanner = require('../scan');

async function run() {
  for (const r of await scanner.listRuns()) process.stdout.write(`${r.id}  ${Math.round((r.durationMs || 0) / 1000)}s  ${r.headline || ''}\n`);
}

module.exports = { run };
