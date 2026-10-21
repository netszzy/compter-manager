'use strict';
// 动作元数据单表（纯数据，L1）：每个动作的类型、风险、清理级、一键修复策略、写盘特征、界面提示与刷新阶段
// 只在这里写一次。动作的行为（可用性、计划、执行、核验、回滚）在 src/actions/catalog.js；注册表加载时按 id
// 把两边配对并自检，缺一边或字段不合法直接抛错（fail-closed）。分析层、一键修复、服务端与前端（经 /api/actions）
// 都从这里推导，不再各抄一份。
//
// 两个「阶段」字段语义不同，不能合并：
//   refresh         这个动作会改变哪些区块的数据 → 界面执行完后提示「重新巡检：…」，让你看到变化；
//   autofix.rescan  一键修复逐项执行后，为发现意外副作用而复扫的阶段 → 选便宜且能暴露回归的区块
//                   （例如隔离构建目录复扫 git 而不是 space：要确认没带走已跟踪文件，空间重测要几分钟）。

const { SECTION_IDS } = require('../../web/shared/sections.js');

const KINDS = ['launch', 'export', 'quarantine', 'cleanup', 'install', 'uninstall', 'purge', 'env', 'process'];
const RISKS = ['none', 'low', 'medium', 'high'];
const TIERS = [null, 'A', 'B', 'C'];
const AUTOFIX_LEVELS = ['safe', 'standard', 'manual'];
const NEEDS_IDLE = [null, 'installer', 'packageManager'];
// 不改动系统的类型：只开窗口、只写本工具 reports/。其余一律视为变更型。
const NON_MUTATING_KINDS = new Set(['launch', 'export']);
// 能进一键修复自动批次的类型（还要求可回滚，由注册表核对 def.rollback）
const AUTO_BATCH_KINDS = new Set(['quarantine', 'export']);

const OPEN = Object.freeze({ verb: '打开', quick: true });
const EXPORT = Object.freeze({ verb: '导出', quick: true });
const CHECKLIST = Object.freeze({ verb: '生成清单', quick: true });
const PLAN = Object.freeze({ verb: '生成计划', quick: false });

const REPORT_ONLY = { level: 'safe', rollback: '无需回滚（只新增报告文件）', rescan: [] };
const RENAME_BACK = '改回原名（回滚 <执行ID前6位>）';
const CACHE_WHY_REDOWNLOAD = '清理缓存：可重新下载，但不能逐字节恢复';
const CACHE_WHY_IRREVERSIBLE = '清理缓存：不可回滚';
const CACHE_ROLLBACK = '不可回滚（重新下载）';

const ROWS = {
  'launch.version-center': { kind: 'launch', risk: 'none', tier: null, ui: OPEN, refresh: [] },
  'launch.orcaterm': { kind: 'launch', risk: 'none', tier: null, ui: OPEN, refresh: [] },
  'launch.procexp': { kind: 'launch', risk: 'none', tier: null, ui: OPEN, refresh: [] },
  'launch.wiztree': { kind: 'launch', risk: 'none', tier: null, ui: OPEN, refresh: [] },
  'open.storage-sense': { kind: 'launch', risk: 'none', tier: null, ui: OPEN, refresh: [] },
  'open.url': { kind: 'launch', risk: 'none', tier: null, ui: OPEN, refresh: [] },
  'open.folder': { kind: 'launch', risk: 'none', tier: null, ui: OPEN, refresh: [] },

  'export.report': { kind: 'export', risk: 'none', tier: null, ui: EXPORT, refresh: [],
    autofix: { ...REPORT_ONLY, why: '只在本工具 reports/ 目录写报告' } },
  'export.protect-list': { kind: 'export', risk: 'none', tier: null, ui: EXPORT, refresh: [],
    autofix: { ...REPORT_ONLY, why: '只在本工具 reports/ 目录新写一份清单，不改动系统' } },
  'pane.trial-checklist': { kind: 'export', risk: 'none', tier: null, ui: CHECKLIST, refresh: [] },

  'entry.quarantine-wrapper': { kind: 'quarantine', risk: 'low', tier: null, ui: PLAN, refresh: ['agents', 'devenv'],
    traits: { writesDisk: true },
    autofix: { level: 'safe', why: '目标已不存在的包装器原地改名，文件内容不变，本来就不能用', rollback: RENAME_BACK, rescan: ['agents'] } },
  'entry.quarantine-shadowed': { kind: 'quarantine', risk: 'low', tier: null, ui: PLAN, refresh: ['agents', 'devenv'],
    traits: { writesDisk: true },
    autofix: { level: 'safe', why: '只改名指向更旧版本、且没被其他入口引用的包装器，包文件不动', rollback: RENAME_BACK, rescan: ['agents'] } },
  'entry.reinstall': { kind: 'install', risk: 'medium', tier: null, ui: PLAN, refresh: ['agents', 'devenv'],
    traits: { writesDisk: true, needsIdle: 'installer' },
    autofix: { level: 'manual', why: '安装软件：需要联网下载，回滚要靠卸载', rollback: 'npm uninstall -g（不是原地恢复）' } },
  'entry.remove-duplicate': { kind: 'uninstall', risk: 'medium', tier: null, ui: PLAN, refresh: ['agents', 'devenv'],
    traits: { writesDisk: true, needsIdle: 'installer' },
    autofix: { level: 'manual', why: '卸载软件：回滚只能重新下载安装原版本', rollback: '按原版本重装（需联网）' } },

  'cache.npm-clean': { kind: 'cleanup', risk: 'medium', tier: 'A', ui: PLAN, refresh: ['space'],
    traits: { writesDisk: true, needsIdle: 'installer' },
    autofix: { level: 'manual', why: CACHE_WHY_REDOWNLOAD, rollback: CACHE_ROLLBACK } },
  'cache.pip-purge': { kind: 'cleanup', risk: 'medium', tier: 'A', ui: PLAN, refresh: ['space'],
    traits: { writesDisk: true, needsIdle: 'installer' },
    autofix: { level: 'manual', why: CACHE_WHY_REDOWNLOAD, rollback: CACHE_ROLLBACK } },
  'cache.uv-prune': { kind: 'cleanup', risk: 'medium', tier: 'B', ui: PLAN, refresh: ['space'],
    traits: { writesDisk: true, needsIdle: 'installer' },
    autofix: { level: 'manual', why: CACHE_WHY_IRREVERSIBLE, rollback: CACHE_ROLLBACK } },
  'cache.go-clean': { kind: 'cleanup', risk: 'medium', tier: 'B', ui: PLAN, refresh: ['space'],
    traits: { writesDisk: true, needsIdle: 'packageManager' },
    autofix: { level: 'manual', why: CACHE_WHY_REDOWNLOAD, rollback: '不可回滚（重新编译即可重建）' } },
  'cache.pnpm-prune': { kind: 'cleanup', risk: 'medium', tier: 'B', ui: PLAN, refresh: ['space'],
    traits: { writesDisk: true, needsIdle: 'packageManager' },
    autofix: { level: 'manual', why: CACHE_WHY_IRREVERSIBLE, rollback: CACHE_ROLLBACK } },
  'cache.do-clean': { kind: 'cleanup', risk: 'medium', tier: 'B', ui: PLAN, refresh: ['space'],
    traits: { writesDisk: true },
    autofix: { level: 'manual', why: '清理传递优化缓存：不可回滚，但系统会按需重新下载', rollback: '不可回滚（系统按需重新下载）' } },
  'cache.cargo-clean': { kind: 'cleanup', risk: 'medium', tier: 'B', ui: PLAN, refresh: ['space'],
    traits: { writesDisk: true },
    autofix: { level: 'manual', why: CACHE_WHY_REDOWNLOAD, rollback: CACHE_ROLLBACK } },

  'build.quarantine': { kind: 'quarantine', risk: 'medium', tier: 'B', ui: PLAN, refresh: ['space'], purgeable: true,
    traits: { writesDisk: true },
    autofix: { level: 'standard', why: '移到同卷、仓库外的隔离容器，可完整回滚、不留未跟踪内容；但下次构建要全量重建，所以不进安全级',
      rollback: '移回原位置（回滚 <执行ID前6位>）；原位置被新目录占用时拒绝', rescan: ['git'] } },
  'codex.quarantine-old': { kind: 'quarantine', risk: 'medium', tier: 'B', ui: PLAN, refresh: ['space'], purgeable: true,
    traits: { writesDisk: true },
    autofix: { level: 'standard', why: '旧版本目录移到同卷隔离容器，保留当前版与上一版，可完整回滚；但会让固定引用旧版本路径的脚本失效',
      rollback: '移回原位置（回滚 <执行ID前6位>）', rescan: ['agents'] } },
  'ai.quarantine-old': { kind: 'quarantine', risk: 'medium', tier: 'B', ui: PLAN, refresh: ['agents'], purgeable: true,
    traits: { writesDisk: true } },

  'process.end': { kind: 'process', risk: 'high', tier: null, ui: PLAN, refresh: ['processes'] },
  'process.force-end': { kind: 'process', risk: 'high', tier: null, ui: PLAN, refresh: ['processes'] },

  'quarantine.purge': { kind: 'purge', risk: 'high', tier: null, ui: PLAN, refresh: ['space'],
    traits: { writesDisk: true },
    autofix: { level: 'manual', why: '永久删除：无法恢复', rollback: '不可回滚' } },

  'tools.install-wiztree': { kind: 'install', risk: 'medium', tier: null, ui: PLAN, refresh: ['agents'],
    traits: { writesDisk: true, needsIdle: 'installer' },
    autofix: { level: 'manual', why: '安装软件', rollback: 'winget uninstall' } },
  'tools.install-procexp': { kind: 'install', risk: 'medium', tier: null, ui: PLAN, refresh: ['agents'],
    traits: { writesDisk: true, needsIdle: 'installer' },
    autofix: { level: 'manual', why: '安装软件', rollback: 'winget uninstall' } },

  'git.quarantine-marker': { kind: 'quarantine', risk: 'medium', tier: null, ui: PLAN, refresh: ['git'],
    traits: { writesDisk: true },
    autofix: { level: 'standard', why: 'Git 不认的 .git 标记原地改名，内容一字不动、可回滚；来历不明（可能是损坏仓库的残留），所以不进安全级',
      rollback: '改回 .git（回滚 <执行ID前6位>）；原位置出现新 .git 时拒绝', rescan: ['git'] } },
  'path.user-clean': { kind: 'env', risk: 'medium', tier: null, ui: PLAN, refresh: ['agents'],
    traits: { writesDisk: true },
    autofix: { level: 'manual', why: '修改注册表中的用户环境变量（HKCU\\Environment\\Path）：先导出备份、可写回，但属于改系统设置',
      rollback: '写回原值（回滚 <执行ID前6位>）；期间被改过则拒绝' } },
};

const deepFreeze = o => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
};

/** 规范化一行：补齐默认值，返回只读对象。 */
function normalizeRow(id, r) {
  return deepFreeze({
    id,
    kind: r.kind,
    risk: r.risk,
    tier: r.tier === undefined ? null : r.tier,
    ui: { verb: r.ui && r.ui.verb, quick: !!(r.ui && r.ui.quick) },
    refresh: Array.isArray(r.refresh) ? [...r.refresh] : [],
    purgeable: r.purgeable === true,
    traits: { writesDisk: !!(r.traits && r.traits.writesDisk), needsIdle: (r.traits && r.traits.needsIdle) || null },
    autofix: r.autofix ? { level: r.autofix.level, why: r.autofix.why, rollback: r.autofix.rollback,
      rescan: Array.isArray(r.autofix.rescan) ? [...r.autofix.rescan] : [] } : null,
  });
}

const META = deepFreeze(Object.fromEntries(Object.entries(ROWS).map(([id, r]) => [id, normalizeRow(id, r)])));
const IDS = Object.freeze(Object.keys(META));

const get = id => (Object.prototype.hasOwnProperty.call(META, String(id)) ? META[id] : null);
/** 未登记的动作按高风险处理（fail-closed）：呈现时宁可高估，也不能把未知动作说成无风险。 */
const riskOf = id => (get(id) ? get(id).risk : 'high');
/** 未登记的动作按变更型处理。 */
const isMutating = id => { const m = get(id); return !m || !NON_MUTATING_KINDS.has(m.kind); };

/** 表本身的自检，返回问题列表（空数组为合格）。注册表在加载时调用并在有问题时抛错。 */
function validate(meta = META) {
  const issues = [];
  const sections = new Set(SECTION_IDS);
  for (const [id, m] of Object.entries(meta)) {
    const bad = msg => issues.push(`${id}：${msg}`);
    if (!/^[a-z]+\.[a-z0-9-]+$/.test(id)) bad('动作 id 形态不对');
    if (!KINDS.includes(m.kind)) bad(`未知类型 ${m.kind}`);
    if (!RISKS.includes(m.risk)) bad(`未知风险 ${m.risk}`);
    if (!TIERS.includes(m.tier)) bad(`未知清理级 ${m.tier}`);
    if (!m.ui || typeof m.ui.verb !== 'string' || !m.ui.verb) bad('缺少界面动词');
    // 快捷动作在界面上跳过计划抽屉直接执行，只允许不改动系统的类型
    if (m.ui && m.ui.quick && !NON_MUTATING_KINDS.has(m.kind)) bad(`变更型（${m.kind}）不能是快捷动作`);
    for (const s of m.refresh || []) if (!sections.has(s)) bad(`refresh 含未知区块 ${s}`);
    if (m.purgeable && m.kind !== 'quarantine') bad('只有隔离类可以标记为可永久删除');
    if (m.traits && !NEEDS_IDLE.includes(m.traits.needsIdle)) bad(`未知 needsIdle ${m.traits.needsIdle}`);
    const a = m.autofix;
    if (a) {
      if (!AUTOFIX_LEVELS.includes(a.level)) bad(`未知自动修复级别 ${a.level}`);
      if (!a.why || !a.rollback) bad('自动修复策略缺少理由或回滚说明');
      for (const s of a.rescan || []) if (!sections.has(s)) bad(`autofix.rescan 含未知区块 ${s}`);
      if (a.level !== 'manual' && !AUTO_BATCH_KINDS.has(m.kind)) bad(`只有隔离与导出类可以进自动批次，${m.kind} 不行`);
      if (a.level !== 'manual' && m.risk === 'high') bad('高风险动作不能进自动批次');
      if (a.level === 'manual' && (a.rescan || []).length) bad('逐项确认的动作不需要 autofix.rescan');
    }
  }
  return issues;
}

module.exports = {
  META, IDS, get, riskOf, isMutating, validate,
  KINDS, RISKS, TIERS, AUTOFIX_LEVELS, NON_MUTATING_KINDS, AUTO_BATCH_KINDS,
};
