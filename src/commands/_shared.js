'use strict';
// CLI 命令共用的小工具。命令模块只依赖这里与各自的领域模块，不互相调用。
const scanner = require('../scan');

async function pick(id) {
  const scan = id ? await scanner.loadScan(id) : await scanner.latestScan();
  if (!scan) {
    const e = new Error(id ? `找不到巡检 ${id}` : '还没有巡检记录，先运行 node src/cli.js scan');
    e.code = 'NOT_FOUND';
    throw e;
  }
  return scan;
}

const opt = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const has = name => process.argv.includes(name);
const out = v => process.stdout.write((typeof v === 'string' ? v : JSON.stringify(v, null, 2)) + '\n');
const io = { log: line => process.stderr.write(`  ${line}\n`) };

// 强制点在 autofix.runFix（非预演必须有 expect 数组）；这里只把命令行形态说清楚，
// 避免用户拿到一句栈回溯而不知道下一步该跑哪条命令。
function parseExpect(dryRun) {
  const raw = opt('--expect');
  if (raw == null) {
    if (!dryRun) {
      process.stderr.write('执行必须带 --expect <预演清单>：先跑带 --dry-run 的命令，再把它返回的 next 原样执行。\n');
      process.exit(2);
    }
    return undefined;
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { process.stderr.write('--expect 不是合法 JSON。\n'); process.exit(2); }
  if (!Array.isArray(parsed)) { process.stderr.write('--expect 必须是预演清单的 JSON 数组。\n'); process.exit(2); }
  // 与本地服务同一个清洗（src/input.js）：只保留 { actionId, params }
  return require('../input').normalizeExpect(parsed);
}

function validPhases(list) {
  const known = scanner.PHASES.map(p => p.id);
  const bad = list.filter(x => !known.includes(x));
  if (bad.length) {
    process.stderr.write(`不支持的巡检阶段：${bad.join('、')}；可用：${known.join(', ')}\n`);
    process.exit(2);
  }
  return list;
}

function planView(p) {
  return {
    planId: p.planId, actionId: p.actionId, params: p.params, summary: p.summary, blocked: p.blocked,
    confirmPhrase: p.confirmPhrase, requiresConfirm: p.requiresConfirm, expiresAt: p.expiresAt,
    targets: p.targets.map(t => ({ label: t.label, path: t.path, bytes: t.bytes })),
    commands: p.commands.map(c => c.display), keep: p.keep, impact: p.impact, backup: p.backup, rollback: p.rollback,
    prechecks: p.prechecks.map(c => `${c.ok ? 'OK ' : c.blocking ? 'BLOCK' : 'WARN'} ${c.name}：${c.detail}`),
    explanation: p.explanation || [],
  };
}

module.exports = { pick, opt, has, out, io, parseExpect, validPhases, planView };
