// 视图：总览（Phase 5 自 app.js 迁出，正文未改）。
// 所有依赖经 ctx 注入：视图之间不互相调用，只读共享状态对象。
export function createOverviewView(ctx) {
  const { I, ROUTES, S, SEV_ORDER, analysis, callout, chip, dat, empty, fmtBytes, fmtDur, fmtNum, fmtPct, freshnessChip, h, icon, render, sec, sectionHead, sectionStatusChip, sevChip, table, totalText, trendPanel } = ctx;

  function viewOverview() {
    const a = analysis();
    const root = h('div');
    if (!S.scan) {
      root.append(h('div', { class: 'empty-state' },
        h('div', { class: 'empty-mark' }, icon(I.diag)),
        h('h2', null, '还没有巡检记录'),
        h('p', null, '点击右上角「重新巡检」开始一次完整的只读巡检。'),
        h('p', { class: 'muted small' }, '巡检只读取系统信息、安装登记、版本、进程资源、项目 Git 状态与文件元数据；不安装、不删除、不停止进程、不改 Git 状态，也不读取凭据或会话内容。')));
      return root;
    }
    if (!a) {
      root.append(callout('danger', `分析层出错：${(S.scan.analysis && S.scan.analysis.error) || '无分析结果'}`, I.fail));
    } else if (a.headline) {
      root.append(h('div', { class: 'headline' }, a.headline));
    }

    const sys = dat('system');
    const git = dat('git');
    const counts = (a && a.counts) || {};
    const vols = (sys && sys.volumes) || [];
    const tight = vols.slice().sort((x, y) => (x.freePct ?? 101) - (y.freePct ?? 101))[0];
    const kpis = h('div', { class: 'kpis' });
    let kpiIndex = 0;
    const kpi = (label, value, sub, alert) => {
      const n = String(++kpiIndex).padStart(2, '0');
      kpis.append(h('div', { class: `kpi ${alert ? 'alert' : ''}` },
        h('div', { class: 'kpi-top' }, h('span', { class: 'kpi-label' }, label), h('span', { class: 'kpi-index' }, n)),
        h('div', { class: 'kpi-value' }, value), sub ? h('div', { class: 'kpi-sub' }, sub) : null));
    };
    if (git && git.summary) kpi('有未提交工作的仓库', `${fmtNum(git.summary.dirty)} / ${fmtNum(git.summary.total)}`, `附加 Worktree 有改动 ${fmtNum(git.summary.linkedDirty)} 个`, git.summary.dirty > 0);
    kpi('失效或重复入口', fmtNum(counts.brokenEntries ?? 0), '入口治理优先于清理', (counts.brokenEntries || 0) > 0);
    kpi('A 级清理候选', totalText(counts.tierABytes, counts.tierALowerBound), '需确认，不等于已可回收');
    if (tight) kpi('最紧张的卷', `${tight.letter} ${fmtBytes(tight.freeBytes)}`, `可用 ${fmtPct(tight.freePct)}`);
    if (sys && sys.memory) kpi('可用内存', fmtBytes(sys.memory.freeBytes), `共 ${fmtBytes(sys.memory.totalBytes)}，单次快照`);
    root.append(kpis);

    const main = h('div', { class: 'overview-main' });
    const side = h('div', { class: 'overview-side' });

    const briefText = s => {
      const t = String(s || '').replace(/\s+/g, ' ').trim();
      if (t.length <= 140) return t;
      const i = t.indexOf('。');
      return i > 20 && i < 160 ? t.slice(0, i + 1) : `${t.slice(0, 140)}…`;
    };
    const findingRow = (f, withDetail) => {
      const route = ROUTES.find(r => r.section === f.section);
      return h('li', { class: withDetail ? '' : 'compact' },
        sevChip(f.severity),
        h('div', null,
          h('div', { class: 'finding-title' }, f.title),
          withDetail && f.detail ? h('div', { class: 'finding-detail' }, f.detail) : null),
        route ? h('a', { class: 'small', href: `#/${route.id}` }, route.title) : h('span'));
    };
    if (a) {
      const d = S.diff;
      if (d && d.from) {
        const repoCounts = d.repos && d.repos.counts;
        const chips = h('div', { class: 'chips' },
          chip(`新增 ${d.findings.added.length}`, 'accent'),
          d.findings.removed.length ? chip(`消失 ${d.findings.removed.length}`, 'ok') : null,
          d.findings.changed.length ? chip(`变化 ${d.findings.changed.length}`, 'medium') : null,
          d.findings.notMeasured.length ? chip(`未判定 ${d.findings.notMeasured.length}`, 'outline') : null,
          repoCounts && repoCounts.dirtyAdded ? chip(`新变脏仓库 ${repoCounts.dirtyAdded}`, 'medium') : null,
          repoCounts && repoCounts.dirtyRemoved ? chip(`变干净仓库 ${repoCounts.dirtyRemoved}`, 'ok') : null);
        const rows = [];
        for (const v of d.metrics.volumes || []) {
          if (v.delta == null || v.delta === 0) continue;
          rows.push({ label: `${v.letter} 可用空间`, delta: v.delta, text: `${v.delta > 0 ? '+' : '-'}${fmtBytes(Math.abs(v.delta))}`, worse: v.delta < 0 });
        }
        if (d.metrics.git && d.metrics.git.comparable && d.metrics.git.dirtyRepos.delta) {
          const delta = d.metrics.git.dirtyRepos.delta;
          rows.push({ label: '有未提交工作的仓库', delta, text: `${delta > 0 ? '+' : ''}${fmtNum(delta)}`, worse: delta > 0 });
        }
        for (const tier of ['A', 'B']) {
          const x = d.metrics.cleanup && d.metrics.cleanup[tier];
          if (!x || x.delta == null || x.delta === 0) continue;
          rows.push({ label: `${tier} 级清理候选`, delta: x.delta, text: `${x.delta > 0 ? '+' : '-'}${fmtBytes(Math.abs(x.delta))}`, worse: x.delta > 0 });
        }
        for (const x of ((d.spaceTargets && d.spaceTargets.targets) || []).filter(t => typeof t.delta === 'number' && t.delta !== 0).slice(0, 3)) {
          rows.push({ label: `空间目标 ${x.label || x.id}`, delta: x.delta, text: `${x.delta > 0 ? '+' : '-'}${fmtBytes(Math.abs(x.delta))}`, worse: x.delta > 0 });
        }
        main.append(h('div', { class: 'section' },
          sectionHead('自上次相比', h('span', null, `${d.from} → ${d.to} · `, h('a', { class: 'small', href: '#/history' }, '仓库与空间明细'))), chips,
          rows.length ? table([
            { key: 'label', label: '指标' },
            { key: 'text', label: '变化', num: true },
          ], rows.map(r => ({ ...r, text: chip(r.text, r.worse ? 'medium' : 'ok') }))) : h('p', { class: 'muted small' }, '关键指标没有变化。'),
          (d.limits || []).length ? h('details', null, h('summary', { class: 'small muted' }, `口径限制 ${d.limits.length} 条`),
            h('ul', { class: 'small sub' }, d.limits.map(x => h('li', null, x)))) : null));
      }
      const ledger = S.ledger && S.ledger.summary;
      if (ledger) {
        const chips = h('div', { class: 'chips' },
          chip(`新发现 ${ledger.counts.new}`, 'accent'),
          ledger.needsReview ? chip(`需复核 ${ledger.needsReview}`, 'high') : null,
          ledger.counts.planned ? chip(`计划处理 ${ledger.counts.planned}`, 'medium') : null,
          ledger.counts.known ? chip(`已知 ${ledger.counts.known}`, 'outline') : null,
          ledger.acceptedHigh ? chip(`已接受高风险 ${ledger.acceptedHigh}（复核 ${ledger.acceptedHighReviewAt || '未设置'}）`, 'high') : null,
          ledger.counts.resolved ? chip(`已解决 ${ledger.counts.resolved}`, 'ok') : null);
        main.append(h('div', { class: 'section' }, sectionHead('治理台账', h('a', { class: 'small', href: '#/next' }, '去治理')), chips));
      }
      const rec = (a.suggestions || []).filter(s => s.recommended);
      const doList = h('ul', { class: 'brief' });
      for (const s of rec) {
        doList.append(h('li', null,
          h('a', { href: '#/next' }, s.title),
          h('span', { class: 'sub' }, briefText(s.summary))));
      }
      main.append(h('div', { class: 'section' }, sectionHead('先做', rec.length ? h('a', { class: 'small', href: '#/next' }, '去处理') : null),
        rec.length ? doList : empty('这次没有建议先做的动作。')));

      const findings = (a.findings || []).slice().sort((x, y) => (SEV_ORDER[x.severity] ?? 9) - (SEV_ORDER[y.severity] ?? 9));
      const urgent = findings.filter(f => f.severity === 'high' || f.severity === 'medium');
      const rest = findings.filter(f => f.severity !== 'high' && f.severity !== 'medium');
      const urgentList = h('ul', { class: 'findings' });
      for (const f of urgent) urgentList.append(findingRow(f, true));
      main.append(h('div', { class: 'section' }, sectionHead('先看', urgent.length ? `${urgent.length} 条高、中风险` : '没有高、中风险'),
        urgent.length ? urgentList : empty('没有需要马上处理的高、中风险发现。明细在各阶段页和报告里。')));
      if (rest.length) {
        const low = rest.filter(f => f.severity === 'low').length;
        const info = rest.length - low;
        const restList = h('ul', { class: 'findings' });
        for (const f of rest) restList.append(findingRow(f, false));
        main.append(h('details', { class: 'fold' },
          h('summary', null, `其余 ${rest.length} 条（低 ${low}、提示 ${info}）`),
          restList));
      }
    }

    const phaseRows = ((S.state && S.state.phases) || []).map(p => ({ ...p, s: sec(p.id) }));
    const reusedN = phaseRows.filter(r => r.s && (r.s.reusedFrom || ['volume-stable-reuse', 'mixed'].includes(r.s.freshness))).length;
    const trend = trendPanel();
    if (trend) side.append(trend);
    side.append(h('div', { class: 'section side-panel' },
      sectionHead('采集状态', `${phaseRows.length} 个阶段`),
      h('details', { class: 'fold phase-fold' },
        h('summary', null, reusedN ? `${reusedN} 个阶段沿用上次，展开明细` : '全部阶段本次实测，展开明细'),
        table([
          { key: 'title', label: '阶段', render: r => h('a', { href: `#/${(ROUTES.find(x => x.section === r.id) || {}).id || 'overview'}` }, r.title) },
          { key: 'status', label: '状态', render: r => r.s ? sectionStatusChip(r.s.status) : chip('无数据') },
          { key: 'dur', label: '耗时', num: true, render: r => r.s ? fmtDur(r.s.durationMs) : '' },
          { key: 'freshness', label: '新鲜度', render: r => r.s ? freshnessChip(r.s.freshness || (r.s.reusedFrom ? 'user-reuse' : 'unknown')) : '' },
          { key: 'reused', label: '来源', render: r => r.s && r.s.reusedFrom ? `沿用 ${r.s.reusedFrom}` : '本次巡检' },
          { key: 'limits', label: '覆盖限制', num: true, render: r => r.s ? String((r.s.limits || []).length) : '' },
          { key: 'errors', label: '错误', num: true, render: r => r.s ? String((r.s.errors || []).length) : '' },
        ], phaseRows))));
    root.append(h('div', { class: 'overview-grid' }, main, side));
    return root;
  }


  return { viewOverview };
}
