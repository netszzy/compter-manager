'use strict';
// 5.0 报告摘要：只回答「这次有什么、比上次变了什么、先做什么、必须保留什么」。
// 全部事实仍由 evidence.md 承载；这里不改写事实，只压缩阅读路径。
const {
  ensureAnalysis, header, mdText, isNum, formatBytes, SEVERITY_LABEL,
} = require('./util.js');
const { LEDGER_STATUS_LABEL } = require('../../web/shared/labels.js');

const arr = v => (Array.isArray(v) ? v : []);
const deltaText = v => (isNum(v) ? `${v > 0 ? '+' : '-'}${formatBytes(Math.abs(v))}` : '未知');

function findingLine(f) {
  const sev = SEVERITY_LABEL[f.severity] || f.severity || '提示';
  const status = f.lifecycle && f.lifecycle.status ? `（${LEDGER_STATUS_LABEL[f.lifecycle.status] || f.lifecycle.status}）` : '';
  return `- [${sev}] ${status}${mdText(f.title)}`;
}

function renderSummary(scan, config, context = {}) {
  if (scan && scan.loadError) return `# 巡检报告不可用\n\n无法安全读取巡检 ${scan.id || ''}：${scan.loadError}。请用支持该 scan schema 的版本打开原始记录。\n`;
  const cfg = config && typeof config === 'object' ? config : {};
  const a = ensureAnalysis(scan, cfg);
  const out = [];
  try { out.push(...header(scan, a)); } catch (e) { out.push('# Windows 11 原生多 AI Agent 只读巡检报告', '', `报告头生成出错：${e.message}`, ''); }

  out.push('## 一、结论与治理摘要', '');
  if (!a) {
    out.push('分析层本次不可用；在补齐前请把报告当作不完整记录。', '');
  } else {
    const gov = context.governance && context.governance.summary;
    if (gov && gov.counts) {
      const c = gov.counts;
      out.push(`台账：新发现 ${c.new}，已知 ${c.known}，计划处理 ${c.planned}，已接受 ${c.accepted}，已解决 ${c.resolved}，重新出现 ${c.reopened}。`);
      if (gov.acceptedHigh) out.push(`已接受高风险 ${gov.acceptedHigh} 项，最近复核 ${gov.acceptedHighReviewAt || '未设置'}；接受只影响提醒与默认视图，不改变保护闸门。`);
      if (gov.reviewDue) out.push(`有 ${gov.reviewDue} 项接受已到复核日期，请重新确认。`);
      const open = arr(context.governance.findings)
        .filter(f => f.lifecycle && (f.lifecycle.status === 'new' || f.lifecycle.status === 'reopened' || f.lifecycle.needsReview))
        .slice(0, 10);
      if (open.length) {
        out.push('', '需要你决定：');
        for (const f of open) out.push(findingLine(f));
      }
      const resolved = arr(context.governance.resolved).slice(0, 5);
      if (resolved.length) out.push('', `已解决（最近 ${resolved.length} 条）：${resolved.map(x => mdText(x.title)).join('；')}。`);
    } else {
      const findings = arr(a.findings);
      out.push(`本次共 ${findings.length} 条发现：高 ${findings.filter(x => x.severity === 'high').length}、中 ${findings.filter(x => x.severity === 'medium').length}、低 ${findings.filter(x => x.severity === 'low').length}、提示 ${findings.filter(x => x.severity === 'info').length}。`);
      for (const f of findings.slice(0, 10)) out.push(findingLine(f));
    }
    out.push('');
  }

  const d = context.diff;
  if (d && d.from) {
    out.push('## 二、与上次相比', '');
    out.push(`巡检 ${d.from} → ${d.to}：新增 ${arr(d.findings.added).length}，消失 ${arr(d.findings.removed).length}，变化 ${arr(d.findings.changed).length}，未判定 ${arr(d.findings.notMeasured).length}。`);
    for (const f of arr(d.findings.added).slice(0, 8)) out.push(`- 新增 [${SEVERITY_LABEL[f.severity] || f.severity}] ${mdText(f.title)}`);
    for (const f of arr(d.findings.removed).slice(0, 8)) out.push(`- 消失 [${SEVERITY_LABEL[f.severity] || f.severity}] ${mdText(f.title)}`);
    for (const f of arr(d.findings.changed).slice(0, 8)) out.push(`- 变化 [${SEVERITY_LABEL[f.severity] || f.severity}] ${mdText(f.title)}（${arr(f.changes).join('、')}）`);
    const metricRows = [];
    for (const v of arr(d.metrics && d.metrics.volumes)) if (isNum(v.delta) && v.delta !== 0) metricRows.push(`${v.letter} 可用空间 ${deltaText(v.delta)}`);
    if (d.metrics && d.metrics.git && d.metrics.git.comparable && isNum(d.metrics.git.dirtyRepos.delta) && d.metrics.git.dirtyRepos.delta !== 0) {
      metricRows.push(`有改动仓库 ${d.metrics.git.dirtyRepos.delta > 0 ? '+' : ''}${d.metrics.git.dirtyRepos.delta}`);
    }
    for (const tier of ['A', 'B']) {
      const x = d.metrics && d.metrics.cleanup && d.metrics.cleanup[tier];
      if (x && isNum(x.delta) && x.delta !== 0) metricRows.push(`${tier} 级候选 ${deltaText(x.delta)}`);
    }
    const repoCounts = d.repos && d.repos.counts;
    if (repoCounts) {
      if (repoCounts.added) metricRows.push(`新发现工作副本 ${repoCounts.added}`);
      if (repoCounts.removed) metricRows.push(`不再发现工作副本 ${repoCounts.removed}`);
      if (repoCounts.dirtyAdded) metricRows.push(`新增变脏仓库 ${repoCounts.dirtyAdded}`);
      if (repoCounts.dirtyRemoved) metricRows.push(`变干净的仓库 ${repoCounts.dirtyRemoved}`);
      if (repoCounts.statusUnknown) metricRows.push(`仓库状态未知 ${repoCounts.statusUnknown}`);
    }
    const targetRows = arr(d.spaceTargets && d.spaceTargets.targets)
      .filter(x => isNum(x.delta) && x.delta !== 0).slice(0, 3);
    if (targetRows.length) metricRows.push(`空间目标 ${targetRows.map(x => `${x.label || x.id} ${deltaText(x.delta)}`).join('、')}`);
    if (metricRows.length) out.push('', `关键指标：${metricRows.join('；')}。`);
    const newlyDirtyAll = arr(d.repos && d.repos.changed)
      .filter(x => arr(x.changes).includes('dirty') && x.after && x.after.dirty === true);
    if (newlyDirtyAll.length) {
      out.push('', `新增变脏：${newlyDirtyAll.slice(0, 5).map(x => mdText(x.path)).join('、')}${newlyDirtyAll.length > 5 ? ` 等 ${newlyDirtyAll.length} 个` : ''}。`);
    }
    if (arr(d.limits).length) out.push('', `口径限制：${arr(d.limits).slice(0, 6).map(mdText).join('；')}。`);
    out.push('');
  }
  if (context.baseline && context.baseline.scanId) out.push(`固定基线：${context.baseline.scanId}${context.baseline.label ? `（${mdText(context.baseline.label)}）` : ''}。基线只用于对比，不是清理授权。`, '');

  if (a) {
    const suggested = arr(a.suggestions).filter(s => s.recommended);
    if (suggested.length) {
      out.push('## 三、先做', '');
      for (const s of suggested.slice(0, 6)) out.push(`- ${s.letter ? `${s.letter}. ` : ''}${mdText(s.title)}：${mdText(s.summary || '')}`);
      out.push('');
    }
    const keep = arr(a.keep);
    if (keep.length) {
      out.push('## 四、必须保留', '');
      for (const k of keep.slice(0, 10)) out.push(`- ${mdText(k.title)}：${arr(k.items).length} 条`);
      out.push('', '完整清单见交接说明与证据附录；本报告不构成删除授权。', '');
    }
    const coverage = arr(a.coverage);
    if (coverage.length) {
      out.push('## 五、覆盖与未知', '');
      for (const c of coverage.slice(0, 8)) out.push(`- ${mdText(c)}`);
      if (coverage.length > 8) out.push(`- 另有 ${coverage.length - 8} 条，见证据附录。`);
      out.push('');
    }
  }
  out.push('## 六、证据', '');
  out.push('完整证据、逐项表格、限制与原始口径见同目录 `evidence.md`；机器可读交接见 `handoff.json`。');
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

module.exports = { renderSummary };
