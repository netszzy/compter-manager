'use strict';
// 机械盘冷缓存下扩大 libuv 线程池可让空间测量快 1.3-1.5 倍（只影响本进程）。
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '16';
// 命令行入口（无界面时使用，也供 Claude Code 工作流调用）：
//   node src/cli.js scan [--phases system,agents] [--incremental|--full] [--elevated-reliability --confirm 采集磁盘可靠性计数]
//                                                   运行只读巡检，打印摘要与产物路径
//   node src/cli.js list                            列出巡检记录
//   node src/cli.js report [scanId]                 输出报告摘要 Markdown（默认最新）
//   node src/cli.js evidence [scanId]               输出完整证据 Markdown
//   node src/cli.js handoff [scanId] [--json]       输出交接说明或交接 JSON
//   node src/cli.js summary [scanId]                输出分析摘要 JSON（headline/counts/findings/suggestions）
//   node src/cli.js actions                         列出动作目录及其对最新巡检的可用实例
//   node src/cli.js plan <动作> [--params JSON]      只生成计划（只读前置检查），不执行
//   node src/cli.js do <动作> [--params JSON]        生成并展示计划（不执行，给出下一步命令）
//   node src/cli.js do --plan <计划ID> --confirm <短语>          执行此前展示过的计划（短语必须与计划一致）
//   node src/cli.js history                         执行记录
//   node src/cli.js rollback <执行ID> --confirm "回滚 <ID前6位>"
//   node src/cli.js fix [--level safe|standard] [--dry-run] [--confirm 执行标准修复] [--expect JSON | --expect-b64 BASE64]
//                                                   自动修复（2.0）：按级别一次确认，逐个执行后复扫核验，失败或意外新发现自动回滚，写修复报告
//   node src/cli.js fix --policy                    打印自动修复分级表（动作 → 级别 → 回滚方式）
//   node src/cli.js trend [--limit N]               历史趋势（runs/history.jsonl）与上次相比的变化
//   node src/cli.js rules [--scan ID] [--admin]      只读评估清理目录：每条规则当前能否清、大概多少、被什么挡住

const COMMANDS = {
  scan: require('./commands/scan'),
  list: require('./commands/list'),
  report: require('./commands/report'),
  evidence: require('./commands/report'),
  handoff: require('./commands/report'),
  summary: require('./commands/summary'),
  actions: require('./commands/actions'),
  plan: require('./commands/actions'),
  do: require('./commands/actions'),
  history: require('./commands/actions'),
  rollback: require('./commands/actions'),
  fix: require('./commands/fix'),
  trend: require('./commands/trend'),
  rules: require('./commands/rules'),
  ledger: require('./commands/ledger'),
  diff: require('./commands/diff'),
  baseline: require('./commands/baseline'),
};

const USAGE = '用法：node src/cli.js scan [--phases a,b] [--incremental|--full] [--elevated-reliability --confirm 采集磁盘可靠性计数] [--trigger cli|pc-audit] | list | report [id] | evidence [id] | handoff [id] | summary [id] | actions | plan <动作> | do <动作> | do --plan <计划ID> --confirm <短语> | history | rollback <执行ID> --confirm <短语> | fix [--level safe|standard] [--dry-run|--confirm <短语>] [--expect JSON | --expect-b64 BASE64] [--policy] | trend [--limit N] | ledger list|init|set|reopen | diff [--from ID] [--to ID] [--baseline] [--json] | baseline set|show|clear\n';

async function main() {
  const [cmd, rawArg] = process.argv.slice(2);
  // `handoff --json` 里的 --json 不是巡检 id；以 -- 开头的参数一律留给命令自己解析。
  const arg = rawArg && !String(rawArg).startsWith('--') ? rawArg : undefined;
  // 4.0 移除 playbook 兼容入口（D3）：给一句明确的替代命令，而不是栈回溯。
  if (cmd === 'playbook') {
    process.stderr.write('playbook 已在 4.0 移除；请改用 node src/cli.js fix --level safe（先加 --dry-run 预演）。\n');
    process.exit(2);
  }
  const command = Object.prototype.hasOwnProperty.call(COMMANDS, cmd) ? COMMANDS[cmd] : null;
  if (command) return command.run(cmd, arg);
  process.stderr.write(USAGE);
  process.exit(2);
}

// 计划被拒、参数不对属于「用户能改的错」：只打一行原因，不打栈；意外错误仍带栈便于定位。
const USER_ERRORS = new Set(['BAD_PARAMS', 'UNAVAILABLE', 'NO_PLAN', 'EXPIRED', 'CONFIRM_MISMATCH',
  'DRIFT', 'BLOCKED', 'BUSY', 'UNKNOWN_ACTION', 'BAD_LEVEL', 'NO_EXPECT', 'UNKNOWN_PHASE',
  'NOT_FOUND', 'NO_RECORD', 'NO_UNDO', 'NOT_FINISHED', 'ROLLED_BACK', 'PURGED', 'NO_ROLLBACK',
  'PLAN_NOT_CONSUMED',
  'NO_CONFIRM_PHRASE', 'GUARD_REJECTED', 'LEVEL_OFF', 'BAD_LEDGER_STATUS', 'UNKNOWN_LEDGER_KEY',
  'LEDGER_REASON_REQUIRED', 'LEDGER_REASON_TOO_LONG', 'BAD_REVIEW_DATE', 'REVIEW_TOO_FAR',
  'LEDGER_STILL_PRESENT', 'LEDGER_LOCK_TIMEOUT', 'BASELINE_NOT_FOUND', 'BASELINE_ABORTED', 'BAD_BASELINE']);
main().catch(e => {
  const msg = e && e.message ? e.message : String(e);
  process.stderr.write(USER_ERRORS.has(e && e.code) ? `错误：${msg}\n` : `${e && e.stack ? e.stack : msg}\n`);
  process.exit(1);
});
