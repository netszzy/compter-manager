'use strict';
// 修复批次的「为什么没做」词表与动作traits。语义参照对 Mole 0.14.0 OptimizeCatalog 的静态逆向结论：
// 它给每个任务挂三个谓词（WritesToDisk / MeetsInstallers / NeedsAdmin），并且每条没做的事都产出稳定的
// 跳过原因码（optimize.skip.notNeeded、win.optimize.skip.updateBusy、restartPending…），而不是只报"失败"。
// 本文件是纯映射：不读磁盘、不执行任何东西。

const TRAITS_DEFAULT = { writesDisk: false, needsIdle: null, requiresAdmin: false };

// 按动作 id 精确标注；kind 只作兜底，避免"忘了标"就默认安全。
const TRAITS = {
  'cache.npm-clean': { writesDisk: true, needsIdle: 'installer' },
  'cache.pip-purge': { writesDisk: true, needsIdle: 'installer' },
  'cache.uv-prune': { writesDisk: true, needsIdle: 'installer' },
  'cache.pnpm-prune': { writesDisk: true, needsIdle: 'packageManager' },
  'build.quarantine': { writesDisk: true },
  'codex.quarantine-old': { writesDisk: true },
  'ai.quarantine-old': { writesDisk: true },
  'git.quarantine-marker': { writesDisk: true },
  'entry.quarantine-wrapper': { writesDisk: true },
  'entry.quarantine-shadowed': { writesDisk: true },
  'quarantine.purge': { writesDisk: true },
  'path.user-clean': { writesDisk: true },
  'entry.reinstall': { writesDisk: true, needsIdle: 'installer' },
  'entry.remove-duplicate': { writesDisk: true, needsIdle: 'installer' },
  'tools.install-wiztree': { writesDisk: true, needsIdle: 'installer' },
  'tools.install-procexp': { writesDisk: true, needsIdle: 'installer' },
};

const SKIP = {
  notNeeded: { zh: '现场已经没有这个项目', advice: '不必处理；若下次巡检复现再看' },
  busy: { zh: '目标被占用，或安装器/包管理器正忙', advice: '等构建或安装结束后重新预演' },
  requiresAdmin: { zh: '需要管理员权限', advice: '以管理员身份运行，或单独逐项执行' },
  restartPending: { zh: '系统有待重启的组件变更', advice: '先重启，再跑这一项' },
  recentlyDone: { zh: '距上次成功执行未超过宽限期', advice: '确需重跑就单独生成计划确认执行' },
  planFailed: { zh: '生成计划失败，未做任何改动', advice: '看错误详情，必要时 node src/cli.js plan <动作>' },
  rejected: { zh: '执行前被闸门拒绝，未改动任何东西', advice: '按拒绝原因调整参数，或逐项确认' },
  verifyFailed: { zh: '执行后核验未通过，且没有可自动回滚的信息', advice: '核对现场并按需手动恢复' },
  healed: { zh: '核验发现副作用，已自动回滚，现场保持原状', advice: '排查该动作的适用条件后再试' },
  healFailed: { zh: '需要回滚但自动回滚失败，本批已停止', advice: '必须人工按执行 ID 回滚后再继续' },
  aborted: { zh: '本批提前停止，未执行到该项', advice: '重新预演以获取最新现场' },
  unplanned: { zh: '仅生成计划，未执行', advice: '按计划里的确认短语执行' },
  done: { zh: '已执行并通过复扫核验', advice: '无需处理' },
  // 以下用于「需要你决定」清单：不是错误，而是分级与可用性的结果
  unavailable: { zh: '前置条件不满足，本次不可用', advice: '条件满足后重新预演' },
  manual: { zh: '属于必须逐项确认的动作类型', advice: '单独 plan/do 并逐字确认' },
  levelHigher: { zh: '该动作属于更高级别', advice: '用更高级别纳入，或单独生成计划确认' },
  notRecommended: { zh: '所在建议不是当前推荐项', advice: '确有需要时单独执行' },
  missingAction: { zh: '动作目录里没有这个动作', advice: '检查分析层给出的动作 id' },
  levelOff: { zh: '自动修复已关闭（autoFix.level = off）', advice: '开启级别或逐项执行' },
};

// 规则层的 requiresAdmin 是"这个清理位置需要提权"的唯一事实源；把动作 id 对到规则 id，
// traits.requiresAdmin 才有真实来源，cli.js 的「需管理员」标记不再是恒为 false 的死渲染。
// 动作目录（src/actions/catalog.js）目前还没声明提权；等它声明后应把 def.requiresAdmin 一起传进来。
const { RULES } = require('./cleanRules');
const ACTION_RULE = {
  'cache.npm-clean': 'npm-cache',
  'cache.pip-purge': 'pip-cache',
  'cache.uv-prune': 'uv-cache',
  'cache.pnpm-prune': 'pnpm-store',
};
const ADMIN_RULE_IDS = new Set(RULES.filter(r => r.requiresAdmin).map(r => r.id));

function traitsOf(actionId, kind, extra = null) {
  const t = TRAITS[actionId] || null;
  const base = { ...TRAITS_DEFAULT, ...(t || {}), ...(extra || {}) };
  if (!t) {
    // 兜底：隔离/清理/安装类默认视为会写盘，宁可多提示一次，也不要把写盘动作当无害操作
    if (kind === 'cleanup' || kind === 'uninstall' || kind === 'install' || kind === 'purge') base.writesDisk = true;
    if (/quarantine|purge|cache/.test(String(actionId))) base.writesDisk = true;
  }
  const rid = ACTION_RULE[actionId];
  if (rid && ADMIN_RULE_IDS.has(rid) && !(extra && 'requiresAdmin' in extra)) base.requiresAdmin = true;
  return base;
}

const CHECK_CODE = [
  [/管理员|权限|admin|access denied|denied/i, 'requiresAdmin'],
  [/(占用|锁定|正忙|busy|locker|in use|被.*使用)/i, 'busy'],
  [/(重启|pending.*reboot|reboot)/i, 'restartPending'],
  [/包管理器|installer|msi|winget/i, 'busy'],
];

function codeFromChecks(checks = []) {
  const text = checks.join(' ');
  for (const [re, code] of CHECK_CODE) if (re.test(text)) return code;
  return null;
}

const STATUS_CODE = {
  'skipped-aborted': 'aborted', 'skipped-error': 'planFailed', rejected: 'rejected',
  'verify-failed': 'verifyFailed', healed: 'healed', 'heal-failed': 'healFailed',
  succeeded: 'done', planned: 'unplanned',
};

/** 一条动作的跳过/结果分类。status 用 autofix 既有的状态字面量，不新造第二套词。 */
function classify({ status, failedChecks = [], targetCount = null, traits = TRAITS_DEFAULT, lastRunAt = null, now = Date.now(), graceHours = 0 }) {
  let code = STATUS_CODE[status] || null;
  if (status === 'skipped-blocked') code = codeFromChecks(failedChecks) || 'busy';
  if (code === 'done' && targetCount === 0) code = 'notNeeded';
  if (code === 'done' && graceHours > 0 && lastRunAt) {
    const ageMs = now - Date.parse(lastRunAt);
    if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < graceHours * 3600000) code = 'recentlyDone';
  }
  if (!code) return null;
  const s = SKIP[code] || { zh: code, advice: '' };
  return { code, reason: s.zh, advice: s.advice, writesDisk: !!traits.writesDisk, needsIdle: traits.needsIdle || null };
}

/** 「需要你决定」条目的分类：沿用 select() 已有的判据顺序，只补一个稳定 code。
 *  级别不同就是「更高级别」，与是不是当前推荐项无关；同级别才轮到 notRecommended。 */
function deferCode({ def, availableFalse, level, itemLevel }) {
  if (!def) return 'missingAction';
  if (availableFalse) return 'unavailable';
  if (itemLevel === 'manual') return 'manual';
  if (level === 'off') return 'levelOff';
  if (itemLevel !== level) return 'levelHigher';
  return 'notRecommended';
}

module.exports = { TRAITS, TRAITS_DEFAULT, SKIP, STATUS_CODE, traitsOf, codeFromChecks, classify, deferCode };
