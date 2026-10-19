'use strict';
const { pick } = require('./_shared');

async function run(arg) {
  const scan = await pick(arg);
  const a = scan.analysis || {};
  process.stdout.write(JSON.stringify({ id: scan.id, headline: a.headline, counts: a.counts, conclusions: a.conclusions, findings: a.findings, suggestions: a.suggestions, coverage: a.coverage }, null, 2) + '\n');
}

module.exports = { run };
