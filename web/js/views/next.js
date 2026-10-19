// 视图：下一步建议（Phase 5 自 app.js 迁出，正文未改）。
// 所有依赖经 ctx 注入：视图之间不互相调用，只读共享状态对象。
export function createNextView(ctx) {
  const { I, LEDGER_STATUS_LABEL, RISK_LABEL, S, actionButtonLabel, analysis, callout, chip, decideLedger, empty, executionsForScan, executionKey, fixPanel, fmtTime, h, initLedger, isLatest, sectionHead, sevChip, showAcceptLedger, startAction } = ctx;

  function ledgerTone(status) {
    return status === 'new' ? 'accent' : status === 'reopened' || status === 'planned' ? 'medium'
      : status === 'accepted' ? 'outline' : status === 'resolved' ? 'ok' : 'outline';
  }

  function ledgerRow(f) {
    const life = f.lifecycle || { status: 'new' };
    const actions = h('div', { class: 'ledger-actions' });
    if (isLatest() && life.status !== 'resolved') {
      const action = (label, status) => {
        const b = h('button', { class: 'btn small' }, label);
        b.addEventListener('click', () => decideLedger(f.key, { status }));
        return b;
      };
      if (life.status !== 'known') actions.append(action('标记已知', 'known'));
      if (life.status !== 'planned') actions.append(action('计划处理', 'planned'));
      const accept = h('button', { class: 'btn small' }, life.status === 'accepted' ? '续期' : '接受并复核');
      accept.addEventListener('click', () => showAcceptLedger(f));
      actions.append(accept);
      if (life.status === 'accepted') actions.append(action('重新打开', 'known'));
    }
    return h('div', { class: 'action-row' },
      h('div', null,
        h('div', { class: 'action-label' }, f.title),
        h('div', { class: 'action-meta' },
          sevChip(f.severity),
          chip(LEDGER_STATUS_LABEL[life.status] || life.status, ledgerTone(life.status)),
          life.reviewAt ? chip(`复核 ${life.reviewAt}`, 'outline') : null,
          life.reviewDue ? chip('复核到期', 'high') : null,
          life.needsReview && !life.reviewDue ? chip('需复核', 'high') : null,
          h('span', { class: 'mono' }, f.key))),
      actions);
  }

  function resolvedRow(e) {
    return h('div', { class: 'action-row' },
      h('div', null,
        h('div', { class: 'action-label' }, e.title),
        h('div', { class: 'action-meta' }, sevChip(e.severity), chip('已解决', 'ok'), h('span', { class: 'mono' }, e.key))),
      h('span', { class: 'muted small' }, e.resolvedScanId ? `巡检 ${e.resolvedScanId}` : ''));
  }

  function ledgerPanel() {
    const ledger = S.ledger;
    if (!ledger || !ledger.summary) return null;
    const summary = ledger.summary;
    const findings = ledger.findings || [];
    const open = findings.filter(f => ['new', 'reopened'].includes(f.lifecycle.status) || f.lifecycle.needsReview || f.lifecycle.reviewDue);
    const openKeys = new Set(open.map(f => f.key));
    const planned = findings.filter(f => !openKeys.has(f.key) && f.lifecycle.status === 'planned');
    const known = findings.filter(f => !openKeys.has(f.key) && f.lifecycle.status === 'known');
    const accepted = findings.filter(f => !openKeys.has(f.key) && f.lifecycle.status === 'accepted');
    const resolved = ledger.resolved || [];
    const allNew = summary.total > 0 && summary.counts.new === summary.total;
    const chips = h('div', { class: 'chips' },
      chip(`新发现 ${summary.counts.new}`, 'accent'),
      summary.needsReview ? chip(`需复核 ${summary.needsReview}`, 'high') : null,
      chip(`计划处理 ${summary.counts.planned}`, 'medium'),
      chip(`已知 ${summary.counts.known}`, 'outline'),
      chip(`已接受 ${summary.counts.accepted}`, 'outline'),
      summary.acceptedHigh ? chip(`已接受高风险 ${summary.acceptedHigh}（复核 ${summary.acceptedHighReviewAt || '未设置'}）`, 'high') : null,
      summary.reviewDue ? chip(`复核到期 ${summary.reviewDue}`, 'high') : null,
      chip(`已解决 ${summary.counts.resolved}`, 'ok'));
    const panel = h('div', { class: 'section' },
      sectionHead('治理台账', `${summary.total} 条`), chips);
    if (ledger.recovered) panel.append(callout('warn', `台账文件损坏，已备份并以空台账恢复${ledger.backup ? `：${ledger.backup}` : ''}。`, I.warn));
    if (allNew && isLatest()) {
      panel.append(callout('warn', '当前发现全部是首次出现。可以先把它们标为已知，建立本机基线；以后只突出真正的新变化。', I.info));
      const init = h('button', { class: 'btn small primary' }, '初始化台账');
      init.addEventListener('click', initLedger);
      panel.append(h('div', { class: 'toolbar' }, init));
    }
    const fold = (title, list, openByDefault, rowFn = ledgerRow) => {
      if (!list.length) return null;
      const d = h('details', { class: 'fold' });
      d.open = openByDefault;
      d.append(h('summary', null, `${title} ${list.length}`));
      for (const item of list) d.append(rowFn(item));
      return d;
    };
    if (!findings.length && !resolved.length) panel.append(empty('当前巡检没有发现。'));
    const groups = [
      fold('需要你决定', open, true),
      fold('计划处理', planned, true),
      fold('已知', known, false),
      fold('已接受', accepted, false),
      fold('已解决', resolved, false, resolvedRow),
    ].filter(Boolean);
    for (const g of groups) panel.append(g);
    return panel;
  }

  function viewNext() {
    const a = analysis();
    const root = h('div');
    root.append(callout('', '每个动作都先生成计划：只读重查现场，列出确切对象、命令、保留项和回滚方式。需要确认的动作必须逐字输入确认短语；执行前服务端会再核对一次现场。', I.shield));
    if (S.scan && S.scan.aborted) root.append(callout('warn', '本次巡检已取消，结果可能不完整；建议先重新巡检，再按建议执行动作。', I.warn));
    const ledger = ledgerPanel();
    if (ledger) root.append(ledger);
    // 巡检结论不会因为执行动作而回写：把本巡检之后成功执行的动作标出来，避免“修完还像没修”。
    const executed = executionsForScan();
    if (executed.size) {
      const done = [...executed.values()].sort((x, y) => x.at - y.at);
      const names = done.slice(0, 3).map(x => `${x.record.title || x.record.actionId}（${fmtTime(x.record.finishedAt || x.record.startedAt)}）`);
      const more = done.length > 3 ? ` 等 ${done.length} 项` : '';
      root.append(callout('good', `本次巡检之后已成功执行 ${done.length} 项：${names.join('、')}${more}。下方相同动作标为「已执行」；巡检结论不会回写，需要刷新请重新巡检。`, I.ok));
    }
    if (!a) { root.append(empty('没有可用的分析结果，请先完成一次巡检。')); return root; }
    const fix = fixPanel();
    if (fix) root.append(fix);
    const suggestionBox = s => {
      const box = h('div', { class: `suggestion ${s.recommended ? 'recommended' : ''}` });
      box.append(h('div', { class: 'suggestion-head' },
        h('span', { class: 'letter', 'aria-hidden': 'true' }, s.letter || String(s.order ?? '')),
        h('h3', null, s.title),
        s.recommended ? chip('建议先做', 'accent') : chip('暂缓', 'outline'),
        chip(RISK_LABEL[s.risk] || s.risk || '', s.risk === 'high' ? 'high' : s.risk === 'medium' ? 'medium' : 'low')));
      const body = h('div', { class: 'suggestion-body' }, h('p', { class: 'sub' }, s.summary));
      if (s.rationale) body.append(h('details', null, h('summary', null, '依据'), h('p', null, s.rationale)));
      box.append(body);
      const acts = h('div', { class: 'actions-list' });
      for (const act of s.actions || []) {
        const def = S.actionMap.get(act.actionId) || {};
        const available = act.available !== false && (def.available == null || def.available === true || (def.available && def.available.ok !== false));
        const lowRisk = !def.risk || def.risk === 'none' || def.risk === 'low';
        const done = executed.get(executionKey(act.actionId, act.params)) || null;
        const btn = h('button', { class: `btn ${s.recommended && available && lowRisk && !done ? 'primary' : ''} small`, disabled: !available || !isLatest() }, actionButtonLabel(act.actionId));
        btn.addEventListener('click', () => startAction(act.actionId, act.params, act.label));
        acts.append(h('div', { class: 'action-row' },
          h('div', null,
            h('div', { class: 'action-label' }, act.label || def.title || act.actionId),
            h('div', { class: 'action-meta' },
              h('span', { class: 'mono' }, act.actionId),
              def.risk ? chip(RISK_LABEL[def.risk] || def.risk, def.risk === 'high' ? 'high' : def.risk === 'medium' ? 'medium' : 'low') : null,
              def.tier ? chip(`${def.tier} 级`, 'outline') : null,
              done ? chip(`已执行 ${String(done.record.id || '').slice(0, 6)}`, 'ok') : null,
              !available ? h('span', null, `不可用：${act.reason || (def.available && def.available.reason) || '前置条件不满足'}`) : (act.reason ? h('span', null, act.reason) : null))),
          btn));
      }
      if (!(s.actions || []).length) acts.append(h('div', { class: 'action-row' }, h('span', { class: 'muted small' }, '没有可执行的动作'), h('span')));
      box.append(acts);
      return box;
    };
    const list = (a.suggestions || []).slice().sort((x, y) => (x.order ?? 99) - (y.order ?? 99));
    const now = list.filter(s => s.recommended);
    const later = list.filter(s => !s.recommended);
    for (const s of now) root.append(suggestionBox(s));
    if (later.length) {
      const fold = h('details', { class: 'fold' }, h('summary', null, `暂缓 ${later.length} 项`));
      for (const s of later) fold.append(suggestionBox(s));
      root.append(fold);
    }
    if (a.keep && a.keep.length) {
      const n = a.keep.reduce((s, k) => s + (k.items || []).length, 0);
      root.append(h('details', { class: 'fold' }, h('summary', null, `默认不动（${n} 条）`),
        h('div', { class: 'panel panel-pad' }, a.keep.map(k => h('div', null, h('strong', null, k.title),
          h('ul', { class: 'small sub' }, (k.items || []).map(i => h('li', null, i))))))));
    }
    return root;
  }


  return { viewNext };
}
