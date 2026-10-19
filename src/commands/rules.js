'use strict';
const { opt, has, out, pick } = require('./_shared');

async function run() {
  const R = require('../rules');
  const issues = R.validateCatalog();
  if (issues.length) { out({ error: '清理目录自检未通过', issues }); process.exitCode = 4; return; }
  let processNames = [], from = null, limits = [];
  const id = opt('--scan');
  try {
    const scan = await pick(id);
    from = scan.id;
    const d = scan.sections && scan.sections.processes && scan.sections.processes.data;
    if (d && Array.isArray(d.top)) processNames = d.top.map(p => p && p.name).filter(Boolean);
    else limits.push('该巡检没有 processes 区块，未做进程占用判定');
  } catch (e) {
    limits.push(`未读取到巡检进程快照（${e.message}），本次不做占用判定`);
  }
  const isAdmin = has('--admin');
  const rows = await R.assessAll(R.RULES, { folders: R.knownFolders(), now: Date.now(), isAdmin, processNames });
  out({
    from, isAdmin, processSamples: processNames.length,
    totals: { rules: rows.length, bytes: rows.reduce((a, r) => a + r.bytes, 0) },
    limits: [...new Set(rows.flatMap(r => r.limits).concat(limits))],
    rules: rows.map(r => ({
      id: r.id, label: r.label, section: r.section, status: r.status, bytes: r.bytes, files: r.files,
      reasons: r.reasons, safety: r.safety, requiresAdmin: r.requiresAdmin, minAgeDays: r.minAgeDays,
    })),
  });
}

module.exports = { run };
