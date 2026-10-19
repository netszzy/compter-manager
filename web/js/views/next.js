// 视图：下一步建议（Phase 5 自 app.js 迁出，正文未改）。
// 所有依赖经 ctx 注入：视图之间不互相调用，只读共享状态对象。
export function createNextView(ctx) {
  const { I, RISK_LABEL, S, actionButtonLabel, analysis, callout, chip, empty, fixPanel, h, isLatest, startAction } = ctx;

  function viewNext() {
    const a = analysis();
    const root = h('div');
    root.append(callout('', '每个动作都先生成计划：只读重查现场，列出确切对象、命令、保留项和回滚方式。需要确认的动作必须逐字输入确认短语；执行前服务端会再核对一次现场。', I.shield));
    if (S.scan && S.scan.aborted) root.append(callout('warn', '本次巡检已取消，结果可能不完整；建议先重新巡检，再按建议执行动作。', I.warn));
    if (!a) { root.append(empty('没有可用的分析结果，请先完成一次巡检。')); return root; }
    root.append(fixPanel());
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
        const btn = h('button', { class: `btn ${s.recommended && available && lowRisk ? 'primary' : ''} small`, disabled: !available || !isLatest() }, actionButtonLabel(act.actionId));
        btn.addEventListener('click', () => startAction(act.actionId, act.params, act.label));
        acts.append(h('div', { class: 'action-row' },
          h('div', null,
            h('div', { class: 'action-label' }, act.label || def.title || act.actionId),
            h('div', { class: 'action-meta' },
              h('span', { class: 'mono' }, act.actionId),
              def.risk ? chip(RISK_LABEL[def.risk] || def.risk, def.risk === 'high' ? 'high' : def.risk === 'medium' ? 'medium' : 'low') : null,
              def.tier ? chip(`${def.tier} 级`, 'outline') : null,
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
