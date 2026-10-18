'use strict';
// 自动修复（2.0）：按策略级别把「可完整回滚」的修复动作纳入一次确认，执行后逐个复扫核验，
// 核验失败或复扫出现意外新发现时自动回滚该动作（自愈），整批写修复报告。
//
// 安全边界（代码层强制，不靠配置）：
//   - 卸载、安装、缓存清理、永久删除、改注册表/环境变量/服务 —— kind 为 install/uninstall/cleanup/purge/env —— 永远是 manual，
//     不论配置或级别如何都不进自动批次，只列入「需要你决定」；
//   - 风险为 high 的动作永远是 manual；没有登记在 POLICY 里的动作一律 manual；
//   - 每个动作仍走 计划 → 指纹复核 → 保护闸门 → 互斥锁 → 执行 → 核验 → 可回滚 的同一条链（src/actions/index.js），这里不绕过任何一步；
//   - 非预演执行必须带预演清单（expect 数组）：单项确认短语由批次代填，所以"看过计划"这一步不能省。

const path = require('path');
const fsp = require('fs').promises;
const U = require('./util');
const defaultScanner = require('./scan');
const defaultActions = require('./actions');
const SK = require('./rules/skipReasons');

const LEVELS = ['off', 'safe', 'standard', 'aggressive'];
const LEVEL_TITLE = { off: '关闭', safe: '安全', standard: '标准', aggressive: '激进', manual: '逐项确认' };
const CONFIRM = { safe: '执行安全修复', standard: '执行标准修复', aggressive: '执行激进修复' };
const LEVEL_SUMMARY = {
  off: '不做任何自动修复，只列出可修复项。',
  safe: '只做推荐建议里风险为无/低的隔离与导出（与「安全优化」预案相同的范围）。',
  standard: '安全级 + 可完整回滚的中风险隔离：构建目录（移到同卷、仓库外的 .cm-quarantine；Next.js 的 .next 除外，逐项确认）、旧 Codex 版本、无效 .git 标记（一键改回）。',
  aggressive: '标准级的动作不再要求所在建议被推荐（仍只限可完整回滚的隔离/导出）；卸载、安装、清理、永久删除、改注册表照样不做。',
};
// 这些类型永远需要逐项确认，任何级别都不进自动批次。
const MANUAL_KINDS = new Set(['install', 'uninstall', 'cleanup', 'purge', 'env', 'registry', 'service', 'process']);

// 动作 → 级别、理由、回滚方式、执行后要复扫的阶段。没有登记的动作一律 manual。
const POLICY = {
  'export.protect-list': { level: 'safe', why: '只在本工具 reports/ 目录新写一份清单，不改动系统', rollback: '无需回滚（只新增报告文件）', rescan: [] },
  'export.report': { level: 'safe', why: '只在本工具 reports/ 目录写报告', rollback: '无需回滚（只新增报告文件）', rescan: [] },
  'entry.quarantine-wrapper': { level: 'safe', why: '目标已不存在的包装器原地改名，文件内容不变，本来就不能用', rollback: '改回原名（回滚 <执行ID前6位>）', rescan: ['agents'] },
  'entry.quarantine-shadowed': { level: 'safe', why: '只改名指向更旧版本、且没被其他入口引用的包装器，包文件不动', rollback: '改回原名（回滚 <执行ID前6位>）', rescan: ['agents'] },
  'build.quarantine': { level: 'standard', why: '移到同卷、仓库外的隔离容器，可完整回滚、不留未跟踪内容；但下次构建要全量重建，所以不进安全级', rollback: '移回原位置（回滚 <执行ID前6位>）；原位置被新目录占用时拒绝', rescan: ['git'] },
  'codex.quarantine-old': { level: 'standard', why: '旧版本目录移到同卷隔离容器，保留当前版与上一版，可完整回滚；但会让固定引用旧版本路径的脚本失效', rollback: '移回原位置（回滚 <执行ID前6位>）', rescan: ['agents'] },
  'git.quarantine-marker': { level: 'standard', why: 'Git 不认的 .git 标记原地改名，内容一字不动、可回滚；来历不明（可能是损坏仓库的残留），所以不进安全级', rollback: '改回 .git（回滚 <执行ID前6位>）；原位置出现新 .git 时拒绝', rescan: ['git'] },
  'entry.reinstall': { level: 'manual', why: '安装软件：需要联网下载，回滚要靠卸载', rollback: 'npm uninstall -g（不是原地恢复）' },
  'entry.remove-duplicate': { level: 'manual', why: '卸载软件：回滚只能重新下载安装原版本', rollback: '按原版本重装（需联网）' },
  'cache.npm-clean': { level: 'manual', why: '清理缓存：可重新下载，但不能逐字节恢复', rollback: '不可回滚（重新下载）' },
  'cache.pip-purge': { level: 'manual', why: '清理缓存：可重新下载，但不能逐字节恢复', rollback: '不可回滚（重新下载）' },
  'cache.uv-prune': { level: 'manual', why: '清理缓存：不可回滚', rollback: '不可回滚（重新下载）' },
  'cache.pnpm-prune': { level: 'manual', why: '清理缓存：不可回滚', rollback: '不可回滚（重新下载）' },
  'quarantine.purge': { level: 'manual', why: '永久删除：无法恢复', rollback: '不可回滚' },
  'tools.install-wiztree': { level: 'manual', why: '安装软件', rollback: 'winget uninstall' },
  'tools.install-procexp': { level: 'manual', why: '安装软件', rollback: 'winget uninstall' },
  'path.user-clean': { level: 'manual', why: '修改注册表中的用户环境变量（HKCU\\Environment\\Path）：先导出备份、可写回，但属于改系统设置', rollback: '写回原值（回滚 <执行ID前6位>）；期间被改过则拒绝' },
};

const rank = l => LEVELS.indexOf(l);

/** 动作的修复级别（代码层的硬规则优先于登记表）。 */
function levelOf(def) {
  if (!def) return { level: 'manual', why: '动作目录里没有这个动作', rollback: '-', rescan: [] };
  const p = POLICY[def.id];
  if (MANUAL_KINDS.has(def.kind)) return { level: 'manual', why: (p && p.why) || `属于「${def.kind}」类，必须逐项确认`, rollback: (p && p.rollback) || '见计划', rescan: [] };
  if (def.risk === 'high') return { level: 'manual', why: '高风险动作必须逐项确认', rollback: (p && p.rollback) || '见计划', rescan: [] };
  if (!p) return { level: 'manual', why: '没有登记自动修复策略的动作一律逐项确认', rollback: '见计划', rescan: [] };
  // 自动批次只收可回滚的隔离与只写 reports 的导出
  if (p.level !== 'manual' && !['quarantine', 'export'].includes(def.kind)) return { ...p, level: 'manual', why: '只有隔离与导出类可以进自动批次' };
  if (p.level !== 'manual' && def.kind === 'quarantine' && typeof def.rollback !== 'function') return { ...p, level: 'manual', why: '不能回滚的隔离不进自动批次' };
  return { rescan: [], ...p };
}

// 按条目的例外（优先于动作级别）：Next.js 的 .next 可能被运行中的服务直接读取。服务的 node.exe 不在 .next 里，
// 「没有进程从该目录运行」看不到它；按命令行查引用也只是尽力而为，所以任何级别都不自动隔离，只能逐项确认。
const NEXT_BUILD_WHY = 'Next.js 的 .next 可能被运行中的服务直接读取，预检不能可靠判断服务是否在用，必须逐项确认';
function itemOverride(def, params, scan) {
  if (!def || def.id !== 'build.quarantine') return null;
  const p = params && params.path ? String(params.path) : '';
  const space = scan && scan.sections && scan.sections.space && scan.sections.space.data;
  const bd = ((space && space.buildDirs) || []).find(b => b && b.path && p && U.norm(b.path) === U.norm(p));
  // 巡检里有类型就按类型；没有（例如旧调用方没传巡检）按目录名兜底
  const isNext = bd ? bd.kind === 'next-build' : path.basename(p).toLowerCase() === '.next';
  if (!isNext) return null;
  return { level: 'manual', why: NEXT_BUILD_WHY, rollback: POLICY['build.quarantine'].rollback, rescan: [] };
}

function normalizeLevel(v, fallback = 'safe') {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return LEVELS.includes(s) ? s : fallback;
}

function configLevel(config) {
  const a = config && config.autoFix;
  return normalizeLevel(a && a.level, 'safe');
}

/** 某级别会自动执行的条件。 */
function admits(level, lv, recommended) {
  if (level === 'off' || lv.level === 'manual') return false;
  if (rank(lv.level) > rank(level)) return false;
  if (lv.level === 'safe' && level !== 'aggressive') return !!recommended;
  return true; // standard 级动作本身就是「需要时再做」的候选，不要求所在建议被推荐；aggressive 连 safe 级也不要求
}

/** 分级表：每个动作 → 级别、理由、回滚方式（供 CLI / 界面 / 文档展示）。 */
function policyTable(defs) {
  const rows = [];
  for (const d of defs.filter(x => x.kind !== 'launch' && x.id !== 'pane.trial-checklist')) {
    const lv = levelOf(d);
    rows.push({ actionId: d.id, title: d.title, kind: d.kind, risk: d.risk, level: lv.level, levelTitle: LEVEL_TITLE[lv.level], why: lv.why, rollback: lv.rollback, traits: SK.traitsOf(d.id, d.kind) });
    // 按条目的例外单列一行，CLI / 界面的分级表里能看到
    if (d.id === 'build.quarantine') {
      rows.push({ actionId: d.id, title: `${d.title}（Next.js 的 .next）`, kind: d.kind, risk: d.risk, level: 'manual', levelTitle: LEVEL_TITLE.manual,
        why: NEXT_BUILD_WHY, rollback: POLICY['build.quarantine'].rollback, exception: 'next-build' });
    }
  }
  return rows;
}

/** 从分析结果里挑出该级别自动执行的动作与需要用户决定的其余动作。scan 用于按条目的例外（例如 .next）。 */
function select(level, analysis, defsMap, scan = null) {
  const picks = [], deferred = [], seen = new Set();
  for (const s of (analysis && analysis.suggestions) || []) {
    for (const a of s.actions || []) {
      const key = `${a.actionId}:${U.stableStringify(a.params || {})}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const def = defsMap.get(a.actionId) || null;
      if (def && (def.kind === 'launch' || def.id === 'pane.trial-checklist')) continue; // 打开窗口、试点清单不是修复
      const lv = itemOverride(def, a.params, scan) || levelOf(def);
      const item = { suggestionId: s.id, suggestionTitle: s.title, actionId: a.actionId, params: a.params || {}, label: a.label,
        risk: def ? def.risk : 'unknown', kind: def ? def.kind : 'unknown', level: lv.level, levelWhy: lv.why, rollbackHow: lv.rollback, rescan: lv.rescan || [],
        traits: SK.traitsOf(a.actionId, def ? def.kind : 'unknown') };
      if (a.available !== false && admits(level, lv, s.recommended)) { picks.push(item); continue; }
      const why = !def ? '动作目录里没有这个动作'
        : a.available === false ? `暂不可用：${a.reason || '前置条件不满足'}`
          : lv.level === 'manual' ? `逐项确认：${lv.why}`
            : level === 'off' ? '自动修复已关闭（autoFix.level = off）'
              : rank(lv.level) > rank(level) ? `属于「${LEVEL_TITLE[lv.level]}」级，高于本次的「${LEVEL_TITLE[level]}」级`
                : '所在建议不是当前推荐项（激进级才不要求推荐）';
      const firstClause = String(s.rationale || '').split(/[。；]/)[0];
      const advice = lv.level === 'manual' ? (a.reason && /由你决定/.test(a.reason) ? a.reason.replace(/^由你决定：/, '') : (s.recommended ? '确有需要再单独生成计划确认' : `暂缓${firstClause ? `：${firstClause}` : ''}`))
        : a.available === false ? '前置条件满足后重新预演'
          : `需要时用 fix --level ${lv.level} 纳入，或单独生成计划确认`;
      const dcode = SK.deferCode({ def, availableFalse: a.available === false, level, itemLevel: lv.level, recommended: !!s.recommended });
      const ds = SK.SKIP[dcode] || { zh: dcode, advice: '' };
      deferred.push({ ...item, why, advice, skip: { code: dcode, reason: ds.zh, advice: ds.advice,
        writesDisk: !!item.traits.writesDisk, needsIdle: item.traits.needsIdle || null } });
    }
  }
  return { picks, deferred };
}

const findingsOf = scan => new Map(((scan && scan.analysis && scan.analysis.findings) || []).map(f => [f.id, f]));

/**
 * 复扫后的回归：复扫阶段里新出现、或路径变多、或级别升高的发现（info 不算），且不是本动作的预期结果。
 * expected：本动作改名后的新路径、隔离入口后的「已停用包装器」提示。
 */
function regressions(before, after, sections, expect = {}) {
  const fb = findingsOf(before), fa = findingsOf(after);
  const sev = ['high', 'medium', 'low', 'info'];
  const renamed = new Set((expect.paths || []).map(p => U.norm(p)));
  const cmds = new Set((expect.commands || []).map(c => String(c).toLowerCase()));
  const isExpected = (f, newPaths) => [...cmds].some(c => f.id === `entry-disabled-${c}`)
    || (newPaths.length > 0 && newPaths.every(p => renamed.has(U.norm(p)) || [...renamed].some(r => U.isInside(r, p))));
  const out = [];
  for (const f of fa.values()) {
    if (!sections.includes(f.section) || f.severity === 'info') continue;
    const b = fb.get(f.id);
    const newPaths = (f.paths || []).filter(p => !b || !(b.paths || []).some(q => U.norm(q) === U.norm(p)));
    if (!b) { if (!isExpected(f, f.paths || [])) out.push({ id: f.id, severity: f.severity, title: f.title, why: '新出现' }); continue; }
    if (sev.indexOf(f.severity) < sev.indexOf(b.severity)) { out.push({ id: f.id, severity: f.severity, title: f.title, why: `级别从 ${b.severity} 升到 ${f.severity}` }); continue; }
    if (newPaths.length && !isExpected(f, newPaths)) out.push({ id: f.id, severity: f.severity, title: f.title, why: `新增对象：${newPaths.slice(0, 3).join('；')}` });
  }
  return out;
}

/**
 * 预演清单的比对键。导出类动作的参数带巡检 id，而执行时会重新复扫、id 必然不同；
 * 导出只写 reports/，所以比对时忽略它的 scanId，其余动作参数逐字比对。
 */
function expectKey(x) {
  const params = { ...((x && x.params) || {}) };
  if (/^export\./.test(String(x && x.actionId))) delete params.scanId;
  return `${x.actionId}:${U.stableStringify(params)}`;
}

async function catalogMap() {
  const C = require('./actions/catalog');
  return new Map(C.DEFS.map(d => [d.id, d]));
}

/**
 * @param {string} level  safe | standard | aggressive（off 只能预演）
 * @param {{dryRun?:boolean, confirmText?:string, expect?:object[], io?:object, onEvent?:Function, signal?:AbortSignal,
 *          scanner?:object, actions?:object, deps?:object, reportsDir?:string, config?:object}} o
 */
async function runFix(levelArg, o = {}) {
  const config = o.config || U.loadConfig();
  const level = levelArg == null ? configLevel(config) : String(levelArg).toLowerCase();
  if (!LEVELS.includes(level)) throw Object.assign(new Error(`没有这个修复级别：${levelArg}；可用：${LEVELS.join(' / ')}`), { code: 'BAD_LEVEL' });
  const io = o.io || { log: () => {} };
  const log = m => { try { io.log(m); } catch { /* 日志失败不影响执行 */ } };
  const scanner = o.scanner || defaultScanner;
  const actions = o.actions || defaultActions;
  const deps = o.deps || {};
  const af = (config && config.autoFix) || {};
  const rescanAfterEach = af.rescanAfterEach !== false;
  if (!o.dryRun) {
    if (level === 'off') throw Object.assign(new Error('自动修复级别为 off，只能预演'), { code: 'LEVEL_OFF' });
    if (o.confirmText !== CONFIRM[level]) throw Object.assign(new Error(`确认短语不符，应为「${CONFIRM[level]}」`), { code: 'CONFIRM_MISMATCH' });
    // 执行必须带预演清单：这一条放在这里而不是各调用方，CLI / 窗口 / playbook / 工作流都继承同一个收口，
    // 缺省时只允许预演，避免"没给你看过计划的动作被批量执行"（单项短语由本批次代填，所以这一步不能省）。
    if (!Array.isArray(o.expect)) throw Object.assign(new Error('执行必须附带预演清单：先跑 --dry-run，再把它返回的 next 命令原样执行'), { code: 'NO_EXPECT' });
  }
  const startedAt = U.nowIso();
  const preScan = ['devenv', 'agents', 'git'];
  log(`自动修复（${LEVEL_TITLE[level]}级）：先只读复扫 ${preScan.join('、')}，按现场重新判断。`);
  const before = await scanner.runScan({ phases: preScan, onEvent: o.onEvent, signal: o.signal, incremental: true, trigger: 'autofix-rescan', persist: !o.dryRun });
  if (o.signal && o.signal.aborted) throw new Error('已取消');
  const defs = await catalogMap();
  const sel = select(level, before.analysis, defs, before);
  const deferred = sel.deferred;
  let picks = sel.picks;
  if (!o.dryRun && Array.isArray(o.expect)) {
    const ok = new Set(o.expect.map(expectKey));
    for (const p of picks.filter(x => !ok.has(expectKey(x)))) deferred.push({ ...p, suggestionTitle: '预演后新出现', why: '预演之后才出现，没有给你看过计划，本次未执行', advice: '重新预演，确认后再执行' });
    picks = picks.filter(x => ok.has(expectKey(x)));
  }
  const scanLabel = o.dryRun ? `临时复扫完成（未保存，巡检 ${before.id}）` : `复扫完成（巡检 ${before.id}）`;
  log(`${scanLabel}：自动修复 ${picks.length} 项，需你决定 ${deferred.length} 项。`);

  const planned = [];
  for (const p of picks) {
    try {
      const plan = await actions.createPlan(p.actionId, p.params, { ...deps, scan: before, ephemeralPlan: !!o.dryRun });
      planned.push({ ...p, plan });
      log(`  计划 ${p.actionId} ${JSON.stringify(p.params)}：${plan.blocked ? '有阻断项，跳过' : '前置检查通过'}`);
    } catch (e) {
      planned.push({ ...p, plan: null, error: e.message });
      log(`  计划 ${p.actionId} 失败：${e.message}`);
    }
  }

  const result = {
    kind: 'fix', level, levelTitle: LEVEL_TITLE[level], confirmPhrase: CONFIRM[level] || null, dryRun: !!o.dryRun,
    startedAt, finishedAt: null, beforeScanId: before.id, beforeScanPersisted: !o.dryRun, afterScanId: null, aborted: null,
    items: planned.map(x => ({
      actionId: x.actionId, params: x.params, label: x.label, risk: x.risk, kind: x.kind, level: x.level, levelWhy: x.levelWhy, rollbackHow: x.rollbackHow,
      traits: x.traits || SK.traitsOf(x.actionId, x.kind), skip: null,
      planId: x.plan && !o.dryRun ? x.plan.planId : null, blocked: x.plan ? x.plan.blocked : null, error: x.error || null,
      summary: x.plan ? x.plan.summary : null,
      targets: x.plan ? x.plan.targets.map(t => t.path || t.label) : [],
      failedChecks: x.plan ? x.plan.prechecks.filter(c => c.blocking && !c.ok).map(c => `${c.name}：${c.detail}`) : [],
      status: 'planned', execId: null, verify: null, resultSummary: null, rescan: null, healed: null,
    })),
    deferred, reportPath: null,
  };
  const applySkips = () => {
    const grace = Number(af.recentGraceHours) || 0;
    const recent = o.recentActions || {};
    for (const [i, x] of planned.entries()) {
      const item = result.items[i];
      item.skip = SK.classify({ status: item.status, failedChecks: item.failedChecks || [], targetCount: item.targets.length,
        traits: item.traits, lastRunAt: recent[expectKey(x)] || null, now: Date.now(), graceHours: grace });
    }
    result.skips = groupSkips(result.items, result.deferred);
  };
  if (o.dryRun) { applySkips(); result.finishedAt = U.nowIso(); return result; }

  let current = before;
  for (const [i, x] of planned.entries()) {
    const item = result.items[i];
    if (result.aborted) { item.status = 'skipped-aborted'; continue; }
    if (!x.plan || x.plan.blocked) { item.status = x.plan ? 'skipped-blocked' : 'skipped-error'; continue; }
    log(`执行 ${x.actionId} ${JSON.stringify(x.params)}`);
    let rec;
    try {
      rec = await actions.executePlan(x.plan.planId, x.plan.confirmPhrase || '', io, deps);
    } catch (e) {
      item.status = 'rejected'; item.resultSummary = e.message;
      log(`  → 被拒绝（未改动）：${e.message}`);
      continue;
    }
    item.execId = rec.id; item.status = rec.status; item.verify = rec.verify || null; item.resultSummary = rec.summary;
    const renamedTo = [...((rec.undo && rec.undo.renames) || []), ...((rec.undo && rec.undo.moves) || [])].map(m => m.to);
    let healWhy = null;
    if (rec.status !== 'succeeded') healWhy = `动作自身核验未通过（${rec.error || rec.status}）`;
    else if (rescanAfterEach && x.rescan.length) {
      log(`  复扫 ${x.rescan.join('、')} 核验`);
      let after = null;
      try { after = await scanner.runScan({ phases: x.rescan, onEvent: o.onEvent, signal: o.signal, incremental: true, trigger: 'autofix-rescan' }); } catch (e) { after = null; log(`  复扫出错：${e.message}`); }
      const okSecs = after && after.analysis && !after.analysis.error ? x.rescan.filter(id => after.sections[id] && after.sections[id].status === 'ok' && !after.sections[id].reusedFrom) : [];
      if (!after || okSecs.length < x.rescan.length) {
        healWhy = `复扫 ${x.rescan.filter(id => !okSecs.includes(id)).join('、')} 没有成功完成，无法确认没有副作用`;
        item.rescan = { scanId: after ? after.id : null, ok: false, regressions: [] };
      } else {
        const cmd = x.params && x.params.command ? [x.params.command] : [];
        const reg = regressions(current, after, x.rescan, { paths: renamedTo, commands: cmd });
        item.rescan = { scanId: after.id, ok: reg.length === 0, regressions: reg };
        if (reg.length) healWhy = `复扫出现意外发现：${reg.map(r => `「${r.title}」（${r.why}）`).join('；')}`;
        else current = after;
      }
    }
    if (healWhy && rec.undo) {
      log(`  自愈：${healWhy}，自动回滚`);
      let rb;
      try { rb = await actions.rollback(rec.id, `回滚 ${rec.id.slice(0, 6)}`, io, deps); } catch (e) { rb = { ok: false, summary: e.message }; }
      item.healed = { reason: healWhy, rolledBack: !!rb.ok, summary: rb.summary || null };
      item.status = rb.ok ? 'healed' : 'heal-failed';
      if (!rb.ok) {
        result.aborted = `自动回滚 ${rec.id} 失败（${rb.summary}），为安全起见停止本批其余动作`;
        log(`  ${result.aborted}`);
      }
    } else if (healWhy) {
      item.healed = { reason: healWhy, rolledBack: false, summary: '这个动作没有可回滚的信息（例如只写报告的导出）' };
      item.status = 'verify-failed';
    }
  }
  applySkips();
  result.afterScanId = current.id;
  result.finishedAt = U.nowIso();
  result.reportPath = await writeReport(result, o.reportsDir);
  log(`修复报告：${result.reportPath}`);
  return result;
}

const esc = s => String(s == null ? '' : s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
/** 按原因码聚合：执行项 + 待决定项，供报告与界面统一展示「这次为什么没做」。 */
function groupSkips(items = [], deferred = []) {
  const g = new Map();
  for (const x of [...items, ...deferred]) {
    const s = x && x.skip; if (!s || !s.code) continue;
    const cur = g.get(s.code) || { code: s.code, reason: s.reason, advice: s.advice, writesDisk: !!s.writesDisk, needsIdle: s.needsIdle || null, actions: [] };
    if (cur.actions.length < 8) cur.actions.push(x.label || x.actionId);
    cur.count = (cur.count || 0) + 1;
    g.set(s.code, cur);
  }
  return [...g.values()].sort((a, b) => b.count - a.count);
}

const STATUS = {
  succeeded: '成功（已复扫核验）', failed: '失败', 'verify-failed': '核验未通过', healed: '已自愈回滚', 'heal-failed': '自动回滚失败',
  'skipped-blocked': '跳过（有阻断项）', 'skipped-error': '跳过（计划失败）', 'skipped-aborted': '未执行（本批已停止）', rejected: '被拒绝（未改动）', planned: '未执行',
};

function renderReport(r) {
  const L = [];
  L.push(`# 修复报告：${r.levelTitle}级自动修复（${String(r.startedAt).slice(0, 19).replace('T', ' ')} UTC）`, '');
  L.push('> 由「多 Agent 巡检台」自动修复生成。只执行本级别允许的可回滚动作；卸载、安装、清理缓存、永久删除、改注册表/PATH/服务一律没有执行，列在「需要你决定」。', '');
  L.push(`- 执行前复扫：巡检 \`${r.beforeScanId}\`；最后一次通过核验的巡检：\`${r.afterScanId}\``);
  const done = r.items.filter(x => x.status === 'succeeded').length;
  const healed = r.items.filter(x => x.status === 'healed').length;
  L.push(`- 成功 ${done} 项，自愈回滚 ${healed} 项，跳过/拒绝 ${r.items.filter(x => /^skipped|rejected/.test(x.status)).length} 项，需你决定 ${r.deferred.length} 项`);
  if (r.aborted) L.push(`- **本批已提前停止**：${r.aborted}`);
  L.push('');
  L.push('## 已执行', '');
  if (!r.items.length) L.push('本级别现场没有可自动修复的项目。', '');
  else {
    L.push('| 动作 | 级别 | 对象 | 结果 | 复扫核验 | 回滚方式 | 执行 ID |', '|---|---|---|---|---|---|---|');
    for (const x of r.items) {
      const rs = x.rescan ? (x.rescan.ok ? `通过（巡检 ${x.rescan.scanId}）` : (x.rescan.regressions.length ? `意外：${x.rescan.regressions.map(g => g.title).join('、')}` : '复扫未完成')) : (x.execId ? '无需复扫' : '');
      const heal = x.healed ? `；自愈：${x.healed.reason} → ${x.healed.rolledBack ? '已回滚' : `回滚未完成（${x.healed.summary || ''}）`}` : '';
      L.push(`| ${esc(x.label || x.actionId)} | ${LEVEL_TITLE[x.level] || x.level} | ${esc(x.targets.join('；'))} | ${STATUS[x.status] || x.status}${x.resultSummary ? `：${esc(x.resultSummary)}` : ''}${x.failedChecks.length ? `（${esc(x.failedChecks.join('；'))}）` : ''}${esc(heal)} | ${esc(rs)} | ${esc(x.rollbackHow)} | ${x.execId ? `\`${x.execId}\`` : ''} |`);
    }
    L.push('');
  }
  L.push('## 需要你决定', '');
  if (!r.deferred.length) L.push('无。', '');
  else {
    L.push('| 建议 | 动作 | 级别 | 风险 | 没有自动执行的原因 | 默认建议 | 单独执行 |', '|---|---|---|---|---|---|---|');
    for (const d of r.deferred) {
      const cmd = `node src/cli.js plan ${d.actionId}${Object.keys(d.params || {}).length ? ` --params '${JSON.stringify(d.params)}'` : ''}`;
      L.push(`| ${esc(d.suggestionTitle)} | ${esc(d.label || d.actionId)} | ${LEVEL_TITLE[d.level] || d.level} | ${esc(d.risk)} | ${esc(d.why)} | ${esc(d.advice)} | \`${esc(cmd)}\` |`);
    }
    L.push('');
  }
  L.push('## 为什么没做（按原因归类）', '');
  if (!(r.skips || []).length) L.push('本批没有额外的未执行分类。', '');
  else {
    L.push('| 原因 | 条数 | 涉及动作 | 默认建议 | 是否写盘 |', '|---|---|---|---|---|');
    for (const g of r.skips)
      L.push(`| ${esc(g.reason)} ×${g.count} | ${g.count} | ${esc(g.actions.join('、'))}${g.actions.length < g.count ? ' …' : ''} | ${esc(g.advice)} | ${g.writesDisk ? '是' : '否'} |`);
    L.push('');
  }
  L.push('## 回滚', '');
  const rb = r.items.filter(x => x.execId && x.status === 'succeeded' && x.kind !== 'export');
  if (!rb.length) L.push('本次没有保留下来的改动需要回滚。', '');
  else {
    L.push('保留下来的改动都可随时恢复：窗口「执行记录」里点「回滚」，或命令行：', '');
    for (const x of rb) L.push(`- \`node src/cli.js rollback ${x.execId} --confirm "回滚 ${x.execId.slice(0, 6)}"\``);
    L.push('');
  }
  return L.join('\n');
}

async function writeReport(r, dir = U.DIRS.reports) {
  const file = path.join(dir, `${U.stamp()}-fix-${r.level}.md`);
  await fsp.mkdir(dir, { recursive: true });
  r.reportPath = file;
  await fsp.writeFile(file, renderReport(r), 'utf8');
  await fsp.writeFile(file.replace(/\.md$/, '.json'), JSON.stringify(r, null, 2), 'utf8');
  return file;
}

function levels() {
  return LEVELS.map(id => ({ id, title: LEVEL_TITLE[id], summary: LEVEL_SUMMARY[id], confirmPhrase: CONFIRM[id] || null }));
}

module.exports = { itemOverride, groupSkips, NEXT_BUILD_WHY, expectKey, LEVELS, LEVEL_TITLE, CONFIRM, MANUAL_KINDS, POLICY, levelOf, admits, select, regressions, policyTable, runFix, renderReport, levels, configLevel, normalizeLevel };
