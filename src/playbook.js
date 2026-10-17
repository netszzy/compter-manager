'use strict';
// Backward-compatible safe-fix alias. Execution belongs to autofix.runFix only.

const U = require('./util');

const ACCEPT = ['执行安全优化', '执行安全修复'];
const PLAYBOOKS = [{
  id: 'safe',
  title: '安全优化',
  summary: '安全级自动修复：推荐建议中的低风险隔离与导出动作。',
  risks: ['none', 'low'],
  kinds: ['quarantine', 'export'],
  confirmPhrase: '执行安全优化',
  aliasOf: 'fix:safe',
}];

const get = id => PLAYBOOKS.find(p => p.id === id) || null;
const list = () => PLAYBOOKS.map(({ id, title, summary, confirmPhrase, risks, kinds, aliasOf }) => ({
  id, title, summary, confirmPhrase, acceptPhrases: ACCEPT.slice(), aliasOf, risks: risks.slice(), kinds: kinds.slice(),
}));
const confirmAccepted = text => ACCEPT.includes(String(text || ''));

/** Compatibility view only; keep its picks identical to fix:safe. */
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
      if (kind === 'launch') continue;
      const allowed = s.recommended && a.available !== false && pb.risks.includes(risk) && pb.kinds.includes(kind);
      if (allowed) picks.push({ suggestionId: s.id, actionId: a.actionId, params: a.params || {}, label: a.label, risk, kind });
      else {
        const why = !def ? '动作目录里没有这个动作'
          : a.available === false ? `暂不可用：${a.reason || '前置条件不满足'}`
            : !pb.risks.includes(risk) ? `风险为「${risk}」，需要你单独确认`
              : !pb.kinds.includes(kind) ? `属于「${kind}」类，不进安全预案`
                : '所在建议不是当前推荐项';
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

async function runPlaybook(id, o = {}) {
  if (!get(id)) throw new Error(`没有这个优化预案：${id}`);
  if (!o.dryRun && !confirmAccepted(o.confirmText)) {
    throw Object.assign(new Error(`确认短语不符，应为「${ACCEPT.join('」或「')}」`), { code: 'CONFIRM_MISMATCH' });
  }
  const F = o.fix || require('./autofix');
  return F.runFix('safe', { ...o, confirmText: F.CONFIRM.safe });
}

module.exports = { ACCEPT, PLAYBOOKS, list, get, select, confirmAccepted, runPlaybook };
