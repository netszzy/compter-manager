'use strict';
const U = require('../util');
const { opt, has, out, io, parseExpect } = require('./_shared');

async function run() {
  const F = require('../autofix');
  if (has('--policy')) {
    const C = require('../actions/catalog');
    for (const r of F.policyTable(C.DEFS)) {
      const t = r.traits || {};
      const mark = [t.writesDisk ? '写盘' : null, t.needsIdle ? `待${t.needsIdle === 'installer' ? '安装器' : '包管理器'}空闲` : null, t.requiresAdmin ? '需管理员' : null].filter(Boolean).join('、') || '不写盘';
      out(`${r.levelTitle.padEnd(4, '　')}  ${r.actionId}  [${r.risk}/${r.kind}]  ${mark}  回滚：${r.rollback}  理由：${r.why}`);
    }
    return;
  }
  const levelRaw = opt('--level');
  if (has('--level') && (!levelRaw || levelRaw.startsWith('--'))) {
    process.stderr.write('--level 需要值：safe 或 standard。\n');
    process.exit(2);
  }
  const level = levelRaw || F.configLevel(U.loadConfig());
  const expect = parseExpect(has('--dry-run'));
  const res = await F.runFix(level, { dryRun: has('--dry-run'), confirmText: opt('--confirm') || '', expect, io,
    onEvent: ev => { if (ev.type === 'phase') process.stderr.write(`  [复扫] ${ev.title}\n`); } });
  out({
    level: res.level, dryRun: res.dryRun, confirmPhrase: res.confirmPhrase, beforeScanId: res.beforeScanId, beforeScanPersisted: res.beforeScanPersisted, afterScanId: res.afterScanId, aborted: res.aborted,
    items: res.items.map(x => ({ actionId: x.actionId, params: x.params, level: x.level, risk: x.risk, rollback: x.rollbackHow, status: x.status, blocked: x.blocked,
      failedChecks: x.failedChecks, execId: x.execId, result: x.resultSummary, rescan: x.rescan, healed: x.healed, targets: x.targets,
      planFingerprint: x.planFingerprint || null, traits: x.traits, skip: x.skip })),
    deferred: res.deferred.map(d => `[${F.LEVEL_TITLE[d.level] || d.level}] ${d.label || d.actionId}：${d.why}${d.skip ? `（分类：${d.skip.code}${d.skip.writesDisk ? '，写盘' : ''}）` : ''}`),
    skips: res.skips || [],
    reportPath: res.reportPath,
    // 预演清单必须带上每项的计划指纹：执行前用它复核目标没有变化（只比 actionId + params 挡不住新增对象）。
    next: res.dryRun && res.level !== 'off' ? `确认后执行：node src/cli.js fix --level ${res.level} --confirm ${res.confirmPhrase} --expect '${JSON.stringify(res.items.filter(x => !x.blocked && !x.error).map(x => ({ actionId: x.actionId, params: x.params, planFingerprint: x.planFingerprint })))}'` : undefined,
  });
  process.exit(res.items.some(x => ['failed', 'verify-failed', 'rejected', 'heal-failed'].includes(x.status)) || res.aborted ? 4 : 0);
}

module.exports = { run };
