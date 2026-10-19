'use strict';
const scanner = require('../scan');
const baselineStore = require('../baselineStore');
const { diffScans } = require('../governance/diff');
const { opt, has, out, pick } = require('./_shared');

async function run() {
  const to = await pick(opt('--to'));
  let from = null;
  if (has('--baseline')) {
    const b = await baselineStore.load();
    if (!b) throw Object.assign(new Error('还没有固定基线；先运行 node src/cli.js baseline set <巡检ID>'), { code: 'BASELINE_NOT_FOUND' });
    from = await scanner.loadScan(b.scanId);
    if (!from) throw Object.assign(new Error(`基线巡检 ${b.scanId} 已不存在`), { code: 'BASELINE_NOT_FOUND' });
  } else if (opt('--from')) {
    from = await scanner.loadScan(opt('--from'));
    if (!from) throw Object.assign(new Error(`找不到巡检 ${opt('--from')}`), { code: 'NOT_FOUND' });
  } else {
    const runs = await scanner.listRuns();
    const idx = runs.findIndex(r => r.id === to.id);
    const prev = idx >= 0 ? runs[idx + 1] : null;
    if (prev) from = await scanner.loadScan(prev.id);
  }
  const d = diffScans(from, to);
  if (has('--json')) { out(d); return; }
  out(`巡检差异：${d.from || '（无）'} → ${d.to}`);
  out(`新增 ${d.findings.added.length} / 消失 ${d.findings.removed.length} / 变化 ${d.findings.changed.length} / 未判定 ${d.findings.notMeasured.length}`);
  for (const f of d.findings.added) out(`  + ${f.severity}  ${f.key}  ${f.title}`);
  for (const f of d.findings.removed) out(`  - ${f.severity}  ${f.key}  ${f.title}`);
  for (const f of d.findings.changed) out(`  ~ ${f.severity}  ${f.key}  ${f.title}（${f.changes.join('、')}）`);
  for (const v of d.metrics.volumes || []) {
    if (v.delta == null || v.delta === 0) continue;
    out(`  卷 ${v.letter} 可用空间 ${v.delta > 0 ? '+' : ''}${(v.delta / 1073741824).toFixed(2)} GiB`);
  }
  if (d.metrics.git && d.metrics.git.comparable && d.metrics.git.dirtyRepos.delta) out(`  有改动仓库 ${d.metrics.git.dirtyRepos.delta > 0 ? '+' : ''}${d.metrics.git.dirtyRepos.delta}`);
  if (d.metrics.cleanup) for (const tier of ['A', 'B']) {
    const x = d.metrics.cleanup[tier];
    if (!x || x.delta == null || x.delta === 0) continue;
    out(`  ${tier} 级候选 ${x.delta > 0 ? '+' : ''}${(x.delta / 1073741824).toFixed(2)} GiB`);
  }
  for (const l of d.limits) out(`  限制：${l}`);
}

module.exports = { run };
