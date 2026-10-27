'use strict';
const { pick } = require('./_shared');

// CLI 统一以 run(cmd, arg) 调用命令模块：首个参数是命令名，巡检 ID 在第二个。
async function run(cmd, arg) {
  const scan = await pick(arg);
  const a = scan.analysis || {};
  process.stdout.write(JSON.stringify({ id: scan.id, headline: a.headline, counts: a.counts, conclusions: a.conclusions, findings: a.findings, suggestions: a.suggestions, coverage: a.coverage }, null, 2) + '\n');
}

module.exports = { run };
