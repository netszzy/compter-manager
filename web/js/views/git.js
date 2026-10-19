// 视图：Git（Phase 5 自 app.js 迁出，正文未改）。
// 所有依赖经 ctx 注入：视图之间不互相调用，只读共享状态对象。
export function createGitView(ctx) {
  const { S, callout, chip, dat, fmtBytes, fmtNum, h, kv, pathText, render, sectionBrief, sectionHead, sectionMeta, table } = ctx;

  function viewGit() {
    const root = h('div', null, sectionMeta('git'));
    const d = dat('git');
    if (!d) return root;
    const brief = sectionBrief('git');
    if (brief) root.append(brief);
    const s = d.summary || {};
    const kpis = h('div', { class: 'kpis' });
    const kpi = (label, value, sub, alert) => kpis.append(h('div', { class: `kpi ${alert ? 'alert' : ''}` }, h('div', { class: 'kpi-label' }, label), h('div', { class: 'kpi-value' }, value), sub ? h('div', { class: 'kpi-sub' }, sub) : null));
    kpi('独立工作副本', fmtNum(s.total), '按真实顶层路径去重');
    const listedDirty = (d.repos || []).filter(r => r.dirty);
    const trackedN = listedDirty.filter(r => typeof r.trackedChanges === 'number' && r.trackedChanges > 0).length;
    const onlyN = listedDirty.filter(r => r.trackedChanges === 0 && typeof r.untrackedEntries === 'number' && r.untrackedEntries > 0).length;
    const hiddenDirty = Math.max(0, (s.dirty || 0) - listedDirty.length);
    const unchecked = typeof s.unchecked === 'number' ? s.unchecked : (d.repos || []).filter(r => r.dirty == null).length;
    kpi('有改动或未跟踪', fmtNum(s.dirty), `${hiddenDirty
      ? `明细 ${trackedN} 个有已跟踪改动，${onlyN} 个仅未跟踪`
      : `已跟踪改动 ${trackedN}，仅未跟踪 ${onlyN}`}${unchecked ? `；${fmtNum(unchecked)} 个状态未知` : ''}`, s.dirty > 0);
    kpi('附加 Worktree', fmtNum(s.linkedWorktrees), `其中有改动 ${fmtNum(s.linkedDirty)}`, s.linkedDirty > 0);
    kpi('未合并冲突', fmtNum(s.conflicts), null, s.conflicts > 0);
    kpi('领先本地缓存上游', fmtNum(s.aheadOfUpstream), '未 fetch，不代表远端现状');
    root.append(kpis);
    root.append(callout('', '「未跟踪条目」按 Git normal 模式计数，一个目录可能只算一条，不是逐文件总数。detached HEAD 本身不表示孤立或可删除。'));

    const seg = h('div', { class: 'segmented', role: 'group', 'aria-label': '筛选' });
    for (const [id, label] of [['all', '全部'], ['dirty', '有改动'], ['tracked', '已跟踪'], ['untracked', '仅未跟踪'], ['linked', '附加 Worktree'], ['clean', '干净']]) {
      const b = h('button', { 'aria-pressed': S.ui.gitFilter === id ? 'true' : 'false' }, label);
      b.addEventListener('click', () => { S.ui.gitFilter = id; render(); });
      seg.append(b);
    }
    const search = h('input', { class: 'input', placeholder: '按路径筛选', value: S.ui.gitQuery, 'aria-label': '按路径筛选' });
    search.addEventListener('input', () => { S.ui.gitQuery = search.value; clearTimeout(search._t); search._t = setTimeout(() => { render(); const el = document.querySelector('.toolbar .input'); if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } }, 250); });
    root.append(h('div', { class: 'toolbar' }, seg, search));

    const q = S.ui.gitQuery.trim().toLowerCase();
    const repos = (d.repos || []).filter(r => {
      if (S.ui.gitFilter === 'dirty' && !r.dirty) return false;
      if (S.ui.gitFilter === 'tracked' && !(r.dirty && typeof r.trackedChanges === 'number' && r.trackedChanges > 0)) return false;
      if (S.ui.gitFilter === 'untracked' && !(r.dirty && r.trackedChanges === 0 && typeof r.untrackedEntries === 'number' && r.untrackedEntries > 0)) return false;
      if (S.ui.gitFilter === 'linked' && !r.isLinkedWorktree) return false;
      if (S.ui.gitFilter === 'clean' && r.dirty !== false) return false;
      return !q || String(r.path).toLowerCase().includes(q);
    });
    if (!S.ui.sort.repos) S.ui.sort.repos = { key: 'trackedChanges', dir: -1 };
    root.append(h('div', { class: 'section' }, sectionHead('仓库', `显示 ${repos.length} 个`), table([
      { key: 'path', label: '工作副本', render: r => h('div', null, pathText(r.path), h('div', { class: 'chips' },
        r.dirty && typeof r.trackedChanges === 'number' && r.trackedChanges > 0 ? chip('已跟踪改动', 'medium') : null,
        r.dirty && r.trackedChanges === 0 && typeof r.untrackedEntries === 'number' && r.untrackedEntries > 0 ? chip('仅未跟踪', 'outline') : null,
        r.dirty == null ? chip('状态未知', 'outline') : null,
        r.isLinkedWorktree ? chip('附加 Worktree', 'accent') : null, r.detached ? chip('detached', 'outline') : null,
        r.stashCount ? chip(`stash ${r.stashCount}`, 'outline') : null, r.indexUnchanged === false ? chip('索引有变化', 'medium') : null)) },
      { key: 'branch', label: '分支', render: r => r.branch || (r.head ? h('span', { class: 'mono' }, r.head) : '') },
      { key: 'trackedChanges', label: '已跟踪改动', num: true },
      { key: 'untrackedEntries', label: '未跟踪条目', num: true },
      { key: 'conflicts', label: '冲突', num: true },
      { key: 'ahead', label: '领先/落后', num: true, sort: r => r.ahead, render: r => r.upstream ? `${r.ahead ?? '?'} / ${r.behind ?? '?'}` : h('span', { class: 'muted' }, '无上游') },
      { key: 'allocatedBytes', label: '实际占用', num: true, render: r => r.allocatedBytes == null ? '' : fmtBytes(r.allocatedBytes) },
    ], repos, {
      // 默认把已跟踪改动多的排在前面；用户点过列标题之后沿用该选择。
      id: 'repos', rowKey: r => r.path,
      expand: r => h('div', null,
        kv([['gitDir', r.gitDir], ['commonDir', r.commonDir], ['主 Worktree', r.mainWorktree || (r.isLinkedWorktree ? '未知' : '本身')], ['上游', r.upstream || '无']]),
        (r.worktrees || []).length ? h('div', null, h('h4', null, '登记的 Worktree'), table([
          { key: 'path', label: '路径', render: w => pathText(w.path) },
          { key: 'branch', label: '分支', render: w => w.branch || (w.detached ? 'detached' : '') },
          { key: 'flags', label: '标记', render: w => h('div', { class: 'chips' }, w.locked ? chip('locked', 'outline') : null, w.prunable ? chip('prunable', 'medium') : null, w.exists === false ? chip('路径不存在', 'high') : null) },
        ], r.worktrees)) : null,
        (r.errors || []).length ? h('ul', { class: 'small' }, r.errors.map(e => h('li', null, e))) : null),
    })));
    if ((d.invalidMarkers || []).length) {
      root.append(h('div', { class: 'section' }, sectionHead('Git 不认的 .git 标记', '不当成可清理的孤立 Worktree，也不修复'), table([
        { key: 'path', label: '路径', render: r => pathText(r.path) }, { key: 'reason', label: '原因' },
      ], d.invalidMarkers)));
    }
    return root;
  }


  return { viewGit };
}
