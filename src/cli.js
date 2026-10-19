'use strict';
// 机械盘冷缓存下扩大 libuv 线程池可让空间测量快 1.3-1.5 倍（只影响本进程）。
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '16';
// 命令行入口（无界面时使用，也供 Claude Code 工作流调用）：
//   node src/cli.js scan [--phases system,agents] [--incremental|--full] [--elevated-reliability --confirm 采集磁盘可靠性计数]
//                                                   运行只读巡检，打印摘要与产物路径
//   node src/cli.js list                            列出巡检记录
//   node src/cli.js report [scanId]                 输出报告 Markdown（默认最新）
//   node src/cli.js handoff [scanId]                输出交接说明
//   node src/cli.js summary [scanId]                输出分析摘要 JSON（headline/counts/findings/suggestions）
//   node src/cli.js actions                         列出动作目录及其对最新巡检的可用实例
//   node src/cli.js plan <动作> [--params JSON]      只生成计划（只读前置检查），不执行
//   node src/cli.js do <动作> [--params JSON] --confirm <短语>   生成计划并在同一进程执行（短语必须与计划一致）
//   node src/cli.js history                         执行记录
//   node src/cli.js rollback <执行ID> --confirm "回滚 <ID前6位>"
//   node src/cli.js fix [--level safe|standard] [--dry-run] [--confirm 执行标准修复] [--expect JSON]
//                                                   自动修复（2.0）：按级别一次确认，逐个执行后复扫核验，失败或意外新发现自动回滚，写修复报告
//   node src/cli.js fix --policy                    打印自动修复分级表（动作 → 级别 → 回滚方式）
//   node src/cli.js trend [--limit N]               历史趋势（runs/history.jsonl）与上次相比的变化
//   node src/cli.js rules [--scan ID] [--admin]      只读评估清理目录：每条规则当前能否清、大概多少、被什么挡住

const path = require('path');
const U = require('./util');
const scanner = require('./scan');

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
  return require('./input').normalizeExpect(parsed);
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
  };
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  // 4.0 移除 playbook 兼容入口（D3）：给一句明确的替代命令，而不是栈回溯。
  if (cmd === 'playbook') {
    process.stderr.write('playbook 已在 4.0 移除；请改用 node src/cli.js fix --level safe（先加 --dry-run 预演）。\n');
    process.exit(2);
  }
  const pi = process.argv.indexOf('--phases');
  if (cmd === 'trend') {
    const H = require('./history');
    let limit = 10;
    if (has('--limit')) {
      const raw = opt('--limit');
      limit = Number(raw);
      if (raw == null || raw.startsWith('--') || !Number.isInteger(limit) || limit < 1) {
        process.stderr.write('--limit 必须是正整数。\n');
        process.exit(2);
      }
    }
    const seeded = await H.seedIfMissing(scanner);
    if (seeded) process.stderr.write(`  首次运行：已用现有 ${seeded} 次巡检补齐 runs/history.jsonl\n`);
    out(H.renderTrend(await H.read(), { limit }));
    return;
  }
  if (cmd === 'rules') {
    const R = require('./rules');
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
    return;
  }
  if (cmd === 'fix') {
    const F = require('./autofix');
    if (has('--policy')) {
      const C = require('./actions/catalog');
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
        traits: x.traits, skip: x.skip })),
      deferred: res.deferred.map(d => `[${F.LEVEL_TITLE[d.level] || d.level}] ${d.label || d.actionId}：${d.why}${d.skip ? `（分类：${d.skip.code}${d.skip.writesDisk ? '，写盘' : ''}）` : ''}`),
      skips: res.skips || [],
      reportPath: res.reportPath,
      next: res.dryRun && res.level !== 'off' ? `确认后执行：node src/cli.js fix --level ${res.level} --confirm ${res.confirmPhrase} --expect '${JSON.stringify(res.items.filter(x => !x.blocked && !x.error).map(x => ({ actionId: x.actionId, params: x.params })))}'` : undefined,
    });
    process.exit(res.items.some(x => ['failed', 'verify-failed', 'rejected', 'heal-failed'].includes(x.status)) || res.aborted ? 4 : 0);
  }
  if (['actions', 'plan', 'do', 'history', 'rollback'].includes(cmd)) {
    const actions = require('./actions');
    if (cmd === 'actions') {
      const res = await actions.listActions(await scanner.latestScan(), U.loadConfig());
      for (const a of res.actions) {
        const inst = (a.instances || []).filter(i => i.available && i.available.ok !== false);
        out(`${a.available && a.available.ok ? '可用' : '不可用'}  ${a.id}  [${a.risk}/${a.kind}]  ${a.title}${inst.length ? `  实例：${inst.map(i => JSON.stringify(i.params)).join(' ')}` : ''}${a.available && !a.available.ok ? `  （${a.available.reason}）` : ''}`);
      }
      return;
    }
    if (cmd === 'plan' || cmd === 'do') {
      if (!arg) throw Object.assign(new Error(`用法：node src/cli.js ${cmd} <动作> [--params JSON]`), { code: 'BAD_PARAMS' });
      const raw = opt('--params');
      let params;
      if (raw) {
        try { params = JSON.parse(raw); } catch (e) {
          throw Object.assign(new Error(`--params 不是合法 JSON：${e.message}`), { code: 'BAD_PARAMS' });
        }
      } else {
        // 没给 --params 时用动作自己公布的实例：只有一个就直接用，多个要求显式指定，
        // 一个都没有就说明这个动作必须带参数（例如 open.folder）。
        const res = await actions.listActions(await scanner.latestScan(), U.loadConfig());
        const def = res.actions.find(a => a.id === arg);
        if (!def) throw Object.assign(new Error(`未知动作：${arg}`), { code: 'UNKNOWN_ACTION' });
        const inst = (def.instances || []).filter(i => i.available && i.available.ok !== false);
        if (inst.length === 1) params = inst[0].params;
        else if (!inst.length) throw Object.assign(new Error(`动作 ${arg} 必须带 --params（当前没有可用实例）`), { code: 'BAD_PARAMS' });
        else throw Object.assign(new Error(`动作 ${arg} 有 ${inst.length} 个实例，请用 --params 指定其一：${inst.map(i => JSON.stringify(i.params)).join(' 或 ')}`), { code: 'BAD_PARAMS' });
      }
      const plan = await actions.createPlan(arg, params);
      out(planView(plan));
      if (cmd === 'plan') return;
      if (plan.blocked) { process.stderr.write('计划有阻断项，未执行。\n'); process.exit(3); }
      const rec = await actions.executePlan(plan.planId, opt('--confirm') || '', io);
      out({ execId: rec.id, status: rec.status, summary: rec.summary, verify: rec.verify, undo: !!rec.undo });
      process.exit(rec.status === 'succeeded' ? 0 : 4);
    }
    if (cmd === 'history') {
      for (const r of await actions.history()) out(`${r.startedAt}  ${r.id}  ${r.status}  ${r.actionId}  ${r.summary || ''}${r.rolledBack ? '  （已回滚）' : ''}`);
      return;
    }
    if (cmd === 'rollback') {
      if (!arg) throw Object.assign(new Error('用法：node src/cli.js rollback <执行ID> --confirm "回滚 <ID前6位>"'), { code: 'BAD_PARAMS' });
      const r = await actions.rollback(arg, opt('--confirm') || '', io);
      out(r);
      process.exit(r && r.ok ? 0 : 4);
    }
  }
  if (cmd === 'scan') {
    let phases = [];
    if (has('--phases')) {
      const raw = pi >= 0 ? process.argv[pi + 1] : null;
      if (raw == null || raw.startsWith('--') || !raw.trim()) {
        process.stderr.write('--phases 需要逗号分隔的阶段列表，例如 system,agents。\n');
        process.exit(2);
      }
      phases = validPhases(raw.split(',').map(s => s.trim()).filter(Boolean));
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
      files: { scan: path.join(dir, 'scan.json'), report: path.join(dir, 'report.md'), handoff: path.join(dir, 'handoff.md') },
    }, null, 2) + '\n');
    return;
  }
  if (cmd === 'list') {
    for (const r of await scanner.listRuns()) process.stdout.write(`${r.id}  ${Math.round((r.durationMs || 0) / 1000)}s  ${r.headline || ''}\n`);
    return;
  }
  if (cmd === 'report' || cmd === 'handoff') {
    const scan = await pick(arg);
    const report = require('./report');
    process.stdout.write((cmd === 'report' ? report.renderMarkdown(scan, U.loadConfig()) : report.renderHandoff(scan, U.loadConfig())) + '\n');
    return;
  }
  if (cmd === 'summary') {
    const scan = await pick(arg);
    const a = scan.analysis || {};
    process.stdout.write(JSON.stringify({ id: scan.id, headline: a.headline, counts: a.counts, conclusions: a.conclusions, findings: a.findings, suggestions: a.suggestions, coverage: a.coverage }, null, 2) + '\n');
    return;
  }
  process.stderr.write('用法：node src/cli.js scan [--phases a,b] [--incremental|--full] [--elevated-reliability --confirm 采集磁盘可靠性计数] [--trigger cli|pc-audit] | list | report [id] | handoff [id] | summary [id] | actions | plan <动作> | do <动作> --confirm <短语> | history | rollback <执行ID> --confirm <短语> | fix [--level safe|standard] [--dry-run|--confirm <短语>] [--policy] | trend [--limit N]\n');
  process.exit(2);
}

// 计划被拒、参数不对属于「用户能改的错」：只打一行原因，不打栈；意外错误仍带栈便于定位。
const USER_ERRORS = new Set(['BAD_PARAMS', 'UNAVAILABLE', 'NO_PLAN', 'EXPIRED', 'CONFIRM_MISMATCH',
  'DRIFT', 'BLOCKED', 'BUSY', 'UNKNOWN_ACTION', 'BAD_LEVEL', 'NO_EXPECT', 'UNKNOWN_PHASE',
  'NOT_FOUND', 'NO_RECORD', 'NO_UNDO', 'NOT_FINISHED', 'ROLLED_BACK', 'PURGED', 'NO_ROLLBACK',
  'NO_CONFIRM_PHRASE', 'GUARD_REJECTED', 'LEVEL_OFF']);
main().catch(e => {
  const msg = e && e.message ? e.message : String(e);
  process.stderr.write(USER_ERRORS.has(e && e.code) ? `错误：${msg}\n` : `${e && e.stack ? e.stack : msg}\n`);
  process.exit(1);
});
