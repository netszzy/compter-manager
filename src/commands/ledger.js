'use strict';
const U = require('../util');
const ledgerStore = require('../ledgerStore');
const { LEDGER_STATUS_LABEL, SEVERITY_LABEL } = require('../../web/shared/labels.js');
const { opt, has, out, pick } = require('./_shared');

function subcommand() { return process.argv[3] || ''; }
function keyArg() { return process.argv[4] || ''; }

async function loadScan() {
  return pick(opt('--scan'));
}

async function list(scan, config) {
  const view = await ledgerStore.view(scan, config);
  const status = opt('--status');
  const rows = view.findings.filter(f => !status || f.lifecycle.status === status);
  if (has('--json')) {
    out({ scanId: scan.id, summary: view.summary, findings: rows, resolved: view.resolved, recovered: view.recovered });
    return;
  }
  out(`巡检 ${scan.id}  台账：新增 ${view.summary.counts.new} / 已知 ${view.summary.counts.known} / 计划 ${view.summary.counts.planned} / 已接受 ${view.summary.counts.accepted} / 已解决 ${view.summary.counts.resolved} / 重新出现 ${view.summary.counts.reopened}`);
  if (view.summary.acceptedHigh) out(`已接受高风险 ${view.summary.acceptedHigh} 项，最近复核：${view.summary.acceptedHighReviewAt || '未设置'}`);
  if (!rows.length) { out(status ? `没有状态为 ${status} 的发现。` : '当前巡检没有发现。'); return; }
  for (const f of rows) {
    out(`${(LEDGER_STATUS_LABEL[f.lifecycle.status] || f.lifecycle.status).padEnd(4, '　')}  ${(SEVERITY_LABEL[f.severity] || f.severity).padEnd(2, '　')}  ${f.key}  ${f.title}${f.lifecycle.reviewAt ? `（复核 ${f.lifecycle.reviewAt}）` : ''}`);
  }
}

async function run() {
  const sub = subcommand();
  if (!['list', 'init', 'set', 'reopen'].includes(sub)) {
    process.stderr.write('用法：node src/cli.js ledger list [--scan ID] [--status S] [--json] | ledger init --confirm 初始化巡检台账 | ledger set <findingKey> --status ... | ledger reopen <findingKey>\n');
    process.exit(2);
  }
  const scan = await loadScan();
  const config = U.loadConfig();
  if (sub === 'list') return list(scan, config);
  if (sub === 'init') {
    const res = await ledgerStore.init(scan, { config, confirmText: opt('--confirm') || '' });
    out({ scanId: scan.id, summary: res.summary, entries: Object.keys(res.ledger.entries).length });
    return;
  }
  if (sub === 'set' || sub === 'reopen') {
    const key = keyArg();
    if (!key) {
      process.stderr.write(`用法：node src/cli.js ledger ${sub} <findingKey>${sub === 'set' ? ' --status known|planned|accepted|resolved --reason "..." [--review-at YYYY-MM-DD]' : ''}\n`);
      process.exit(2);
    }
    const status = sub === 'reopen' ? 'known' : (opt('--status') || '');
    const patch = { status, reason: opt('--reason') || (sub === 'reopen' ? '重新打开' : ''), reviewAt: opt('--review-at') || null };
    const res = await ledgerStore.decide(key, patch, { scan, config });
    out({ key: res.entry.key, status: res.entry.status, reason: res.entry.reason, reviewAt: res.entry.reviewAt, summary: res.summary });
  }
}

module.exports = { run };
