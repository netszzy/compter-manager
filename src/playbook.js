'use strict';
// 优化预案：把「按巡检结果落地优化」固化成可重复执行的流程。
//   复扫相关阶段 → 从推荐建议里挑出可回滚的低风险动作 → 逐个生成计划（只读）→ 一次确认
//   → 逐个执行（各动作自己的指纹复核、保护闸门、互斥锁照常生效）→ 复扫核验 → 写优化记录。
// 中/高风险、卸载、安装、清理缓存、永久删除永远不进预案，只列为「需要你决定」。

const path = require('path');
const fsp = require('fs').promises;
const U = require('./util');
const defaultScanner = require('./scan');
const defaultActions = require('./actions');

const PLAYBOOKS = [
  {
    id: 'safe',
    title: '安全优化',
    summary: '只执行推荐建议里风险为无/低、可回滚或只写本工具目录的动作：隔离失效与被遮蔽的旧入口、导出必须保留清单。',
    preScan: ['devenv', 'agents', 'git'],
    postScan: ['devenv', 'agents'],
    risks: ['none', 'low'],
    kinds: ['quarantine', 'export'],
    confirmPhrase: '执行安全优化',
  },
];

const get = id => PLAYBOOKS.find(p => p.id === id) || null;
const list = () => PLAYBOOKS.map(({ id, title, summary, confirmPhrase, risks, kinds }) => ({ id, title, summary, confirmPhrase, risks, kinds }));

/** 从分析结果里挑出预案允许执行的动作，以及需要用户决定的其余动作。 */
function select(pb, analysis, catalogDefs) {
  const defOf = id => catalogDefs.get(id) || null;
  const picks = [];
  const deferred = [];
  const seen = new Set();
  for (const s of (analysis && analysis.suggestions) || []) {
    for (const a of s.actions || []) {
      const key = `${a.actionId}:${U.stableStringify(a.params || {})}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const def = defOf(a.actionId);
      const risk = def ? def.risk : 'unknown';
      const kind = def ? def.kind : 'unknown';
      if (kind === 'launch') continue; // 打开窗口不是优化动作
      const allowed = s.recommended && a.available !== false && pb.risks.includes(risk) && pb.kinds.includes(kind);
      if (allowed) picks.push({ suggestionId: s.id, actionId: a.actionId, params: a.params || {}, label: a.label, risk, kind });
      else {
        const why = !def ? '动作目录里没有这个动作'
          : a.available === false ? `暂不可用：${a.reason || '前置条件不满足'}`
            : !pb.risks.includes(risk) ? `风险为「${risk}」，需要你单独确认`
              : !pb.kinds.includes(kind) ? `属于「${kind}」类，不进安全预案`
                : '所在建议不是当前推荐项';
        // 给出默认建议：所在建议不推荐时取它的依据首句，推荐项里的中风险动作提示按需确认
        const firstClause = String(s.rationale || '').split(/[。；]/)[0];
        const advice = !s.recommended ? `暂缓${firstClause ? `：${firstClause}` : ''}`
          : a.reason && /由你决定/.test(a.reason) ? a.reason.replace(/^由你决定：/, '')
            : '推荐项里的中风险动作：确有需要再单独生成计划确认';
        deferred.push({ suggestionId: s.id, suggestionTitle: s.title, actionId: a.actionId, params: a.params || {}, label: a.label, risk, kind, why, advice });
      }
    }
  }
  return { picks, deferred };
}

function findingKeys(scan) {
  return new Map(((scan && scan.analysis && scan.analysis.findings) || []).map(f => [f.id, f]));
}

async function catalogMap() {
  const C = require('./actions/catalog');
  return new Map(C.DEFS.map(d => [d.id, d]));
}

/**
 * @param {string} id
 * @param {{dryRun?:boolean, confirmText?:string, expect?:{actionId:string, params:object}[], io?:{log:Function}, onEvent?:Function, signal?:AbortSignal, deps?:object}} o
 * expect：执行时只做预演中展示过的这些动作；预演之后才新出现的一律不执行、列入「需要你决定」。
 */
async function runPlaybook(id, o = {}) {
  const pb = get(id);
  if (!pb) throw new Error(`没有这个优化预案：${id}`);
  const io = o.io || { log: () => {} };
  const log = m => io.log(m);
  const deps = o.deps || {};
  const scanner = o.scanner || defaultScanner;
  const actions = o.actions || defaultActions;
  const startedAt = U.nowIso();
  if (!o.dryRun && o.confirmText !== pb.confirmPhrase) {
    throw Object.assign(new Error(`确认短语不符，应为「${pb.confirmPhrase}」`), { code: 'CONFIRM_MISMATCH' });
  }

  log(`优化预案「${pb.title}」：先只读复扫 ${pb.preScan.join('、')}，按现场重新判断。`);
  const before = await scanner.runScan({ phases: pb.preScan, onEvent: o.onEvent, signal: o.signal });
  if (o.signal && o.signal.aborted) throw new Error('已取消');
  const defs = await catalogMap();
  const sel = select(pb, before.analysis, defs);
  const deferred = sel.deferred;
  let picks = sel.picks;
  if (!o.dryRun && Array.isArray(o.expect)) {
    const keyOf = x => `${x.actionId}:${U.stableStringify(x.params || {})}`;
    const ok = new Set(o.expect.map(keyOf));
    for (const p of picks.filter(x => !ok.has(keyOf(x)))) {
      deferred.push({ suggestionId: p.suggestionId, suggestionTitle: '预演后新出现', actionId: p.actionId, params: p.params, label: p.label,
        risk: p.risk, kind: p.kind, why: '预演之后才出现，没有给你看过计划，本次未执行', advice: '重新预演，确认后再执行' });
    }
    picks = picks.filter(x => ok.has(keyOf(x)));
  }
  log(`复扫完成（巡检 ${before.id}）：可执行 ${picks.length} 项，需你决定 ${deferred.length} 项。`);

  const planned = [];
  for (const p of picks) {
    try {
      const plan = await actions.createPlan(p.actionId, p.params, { ...deps, scan: before });
      planned.push({ ...p, plan });
      log(`  计划 ${p.actionId} ${JSON.stringify(p.params)}：${plan.blocked ? '有阻断项，跳过' : '前置检查通过'}`);
    } catch (e) {
      planned.push({ ...p, plan: null, error: e.message });
      log(`  计划 ${p.actionId} 失败：${e.message}`);
    }
  }

  const result = {
    playbook: pb.id, title: pb.title, dryRun: !!o.dryRun, startedAt, finishedAt: null,
    beforeScanId: before.id, afterScanId: null,
    items: planned.map(x => ({
      actionId: x.actionId, params: x.params, label: x.label, risk: x.risk, kind: x.kind,
      planId: x.plan ? x.plan.planId : null, blocked: x.plan ? x.plan.blocked : null, error: x.error || null,
      summary: x.plan ? x.plan.summary : null,
      targets: x.plan ? x.plan.targets.map(t => t.path || t.label) : [],
      failedChecks: x.plan ? x.plan.prechecks.filter(c => c.blocking && !c.ok).map(c => `${c.name}：${c.detail}`) : [],
      status: 'planned', execId: null, verify: null, resultSummary: null,
    })),
    deferred, resolved: [], remaining: [], appeared: [], reportPath: null,
  };
  if (o.dryRun) {
    result.finishedAt = U.nowIso();
    return result;
  }

  for (const [i, x] of planned.entries()) {
    const item = result.items[i];
    if (!x.plan || x.plan.blocked) { item.status = x.plan ? 'skipped-blocked' : 'skipped-error'; continue; }
    log(`执行 ${x.actionId} ${JSON.stringify(x.params)}`);
    try {
      // 预案已在开头核对过总确认短语；单个动作沿用它自己的短语，执行前仍会重新核对现场指纹
      const rec = await actions.executePlan(x.plan.planId, x.plan.confirmPhrase || '', io, deps);
      item.status = rec.status;
      item.execId = rec.id;
      item.verify = rec.verify || null;
      item.resultSummary = rec.summary;
      item.hasUndo = !!rec.undo;
      item.renamedTo = ((rec.undo && rec.undo.renames) || []).map(x => x.to);
      log(`  → ${rec.status}：${rec.summary || ''}`);
    } catch (e) {
      item.status = 'rejected';
      item.resultSummary = e.message;
      log(`  → 被拒绝：${e.message}`);
    }
  }

  const executed = result.items.filter(x => x.execId);
  let after = before;
  if (executed.length) {
    log(`复扫 ${pb.postScan.join('、')} 核验效果。`);
    after = await scanner.runScan({ phases: pb.postScan, onEvent: o.onEvent, signal: o.signal });
  }
  result.afterScanId = after.id;
  // 只有执行后真正重跑且成功的阶段，才能据以判断「已消除」；失败、被取消或分析出错的标为未能核验
  const analysisOk = !!(after.analysis && !after.analysis.error);
  const rerun = executed.length ? pb.postScan : [];
  const verifiedSections = new Set(rerun.filter(id => analysisOk && after.sections[id] && after.sections[id].status === 'ok' && !after.sections[id].reusedFrom && !(o.signal && o.signal.aborted)));
  result.unverifiedSections = rerun.filter(id => !verifiedSections.has(id));
  const fb = findingKeys(before), fa = findingKeys(after);
  const gone = [...fb.values()].filter(f => !fa.has(f.id));
  result.resolved = gone.filter(f => verifiedSections.has(f.section)).map(f => ({ id: f.id, severity: f.severity, title: f.title }));
  result.unverified = gone.filter(f => !verifiedSections.has(f.section)).map(f => ({ id: f.id, severity: f.severity, title: f.title, section: f.section }));
  result.remaining = [...fa.values()].filter(f => fb.has(f.id) && f.severity !== 'info').map(f => ({ id: f.id, severity: f.severity, title: f.title }));
  // 隔离入口后出现「已停用的包装器」提示是预期结果，标出来避免误当成新问题
  const qItems = result.items.filter(x => x.execId && x.kind === 'quarantine');
  const agentIds = new Set();
  for (const x of qItems) {
    const cmd = String((x.params && x.params.command) || '').toLowerCase();
    const ag = ((after.sections.agents && after.sections.agents.data && after.sections.agents.data.cli) || []).find(c => String(c.command || '').toLowerCase() === cmd);
    if (cmd) agentIds.add(cmd);
    if (ag && ag.id) agentIds.add(String(ag.id).toLowerCase());
  }
  const renamed = new Set(qItems.flatMap(x => x.renamedTo || []).map(p => U.norm(p)));
  result.appeared = [...fa.values()].filter(f => !fb.has(f.id)).map(f => ({
    id: f.id, severity: f.severity, title: f.title,
    expected: [...agentIds].some(c => f.id === `entry-disabled-${c}`) || (f.paths || []).some(p => renamed.has(U.norm(p))),
  }));
  result.finishedAt = U.nowIso();
  result.reportPath = await writeRecord(result, after, o.reportsDir);
  log(`优化记录：${result.reportPath}`);
  return result;
}

const esc = s => String(s == null ? '' : s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const STATUS = {
  succeeded: '成功', failed: '失败', 'verify-failed': '核验未通过', 'skipped-blocked': '跳过（有阻断项）',
  'skipped-error': '跳过（计划失败）', rejected: '被拒绝', planned: '未执行',
};

function renderRecord(r, after) {
  const L = [];
  L.push(`# 优化记录：${r.title}（${r.startedAt.slice(0, 19).replace('T', ' ')} UTC）`, '');
  L.push('> 由「多 Agent 巡检台」优化预案生成。只执行了风险为无/低、可回滚或只写本工具目录的动作；', '> 卸载、安装、清理缓存、永久删除等一律没有执行，列在「需要你决定」。', '');
  L.push(`- 执行前复扫：巡检 \`${r.beforeScanId}\`；执行后复扫：巡检 \`${r.afterScanId}\``);
  L.push(`- 执行动作 ${r.items.filter(x => x.execId).length} 项，跳过 ${r.items.filter(x => !x.execId).length} 项，需你决定 ${r.deferred.length} 项`, '');

  L.push('## 已执行', '');
  if (!r.items.length) L.push('本次没有符合安全预案的动作（现场已无需处理）。', '');
  else {
    L.push('| 动作 | 对象 | 状态 | 核验 | 执行 ID |', '|---|---|---|---|---|');
    for (const x of r.items) {
      const v = x.verify ? (x.verify.ok ? '通过' : `未通过：${(x.verify.checks || []).filter(c => !c.ok).map(c => c.name).join('、')}`) : '';
      L.push(`| ${esc(x.label || x.actionId)} | ${esc(x.targets.join('；'))} | ${STATUS[x.status] || x.status}${x.resultSummary ? `：${esc(x.resultSummary)}` : ''}${x.failedChecks.length ? `（${esc(x.failedChecks.join('；'))}）` : ''} | ${esc(v)} | ${x.execId ? `\`${x.execId}\`` : ''} |`);
    }
    L.push('');
  }

  L.push('## 复扫核验', '');
  L.push(r.resolved.length ? `已消除的发现：${r.resolved.map(f => `「${f.title}」`).join('；')}` : '没有发现被消除（若本次未执行任何动作，这是预期的）。');
  const expected = r.appeared.filter(f => f.expected);
  const surprise = r.appeared.filter(f => !f.expected);
  if (expected.length) L.push('', `本次隔离的预期结果：${expected.map(f => `「${f.title}」`).join('；')}（停用的包装器留在原目录，可随时回滚）`);
  if (surprise.length) L.push('', `新出现的发现（请核对是否与本次动作有关）：${surprise.map(f => `「${f.title}」（${f.severity}）`).join('；')}`);
  if ((r.unverified || []).length || (r.unverifiedSections || []).length) {
    L.push('', `未能核验：执行后复扫中 ${(r.unverifiedSections || []).join('、') || '部分阶段'} 没有成功完成，以下发现是否消除未知，不算已消除：${(r.unverified || []).map(f => `「${f.title}」`).join('；') || '无'}`);
  }
  if (r.remaining.length) L.push('', `仍存在的发现（多数不属于自动优化范围，例如未提交工作只能保护、不能清理）：${r.remaining.map(f => `「${f.title}」（${f.severity}）`).join('；')}`);
  L.push('');

  L.push('## 需要你决定', '');
  if (!r.deferred.length) L.push('无。', '');
  else {
    L.push('| 建议 | 动作 | 风险 | 没有自动执行的原因 | 默认建议 |', '|---|---|---|---|---|');
    for (const d of r.deferred) L.push(`| ${esc(d.suggestionTitle)} | ${esc(d.label || d.actionId)} | ${esc(d.risk)} | ${esc(d.why)} | ${esc(d.advice)} |`);
    L.push('', '在窗口「下一步建议」里逐项生成计划、逐字确认后执行；或用命令行：`node src/cli.js do <动作> --params <JSON> --confirm <确认短语>`。', '');
  }

  L.push('## 回滚', '');
  const rb = r.items.filter(x => x.execId && x.kind === 'quarantine' && x.hasUndo !== false);
  if (!rb.length) L.push('本次没有可回滚的改动。', '');
  else {
    L.push('隔离类改动都是同目录原地改名，可随时恢复：窗口「执行记录」里点「回滚」，或命令行：', '');
    for (const x of rb) L.push(`- \`node src/cli.js rollback ${x.execId} --confirm "回滚 ${x.execId.slice(0, 6)}"\``);
    L.push('');
  }

  const cov = (after && after.analysis && after.analysis.coverage) || [];
  if (cov.length) {
    L.push('## 覆盖限制', '');
    for (const c of cov.slice(0, 20)) L.push(`- ${c}`);
    L.push('');
  }
  return L.join('\n');
}

async function writeRecord(r, after, dir = U.DIRS.reports) {
  const file = path.join(dir, `${U.stamp()}-optimize-${r.playbook}.md`);
  await fsp.mkdir(dir, { recursive: true });
  r.reportPath = file;
  await fsp.writeFile(file, renderRecord(r, after), 'utf8');
  // 结构化结果一并保存，便于以后复盘、比对或重新生成记录
  await fsp.writeFile(file.replace(/\.md$/, '.json'), JSON.stringify(r, null, 2), 'utf8');
  return file;
}

module.exports = { PLAYBOOKS, list, get, select, runPlaybook, renderRecord };
