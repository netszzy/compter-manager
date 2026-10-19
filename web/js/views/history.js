// 视图：执行记录（Phase 5 自 app.js 迁出，正文未改）。
// 所有依赖经 ctx 注入：视图之间不互相调用，只读共享状态对象。
export function createHistoryView(ctx) {
  const { S, api, callout, checkList, chip, clearBaseline, empty, fmtBytes, fmtNum, fmtTime, h, isLatest, kv, render, sectionHead, setBaseline, sevChip, showRollback, startAction, statusChip, table } = ctx;

  function diffPanel() {
    const d = S.diff;
    const b = S.baseline;
    const box = h('div', { class: 'section' }, sectionHead('巡检差异', d ? `${d.from || '（无源）'} → ${d.to}` : '—'));
    const baseLine = h('div', { class: 'chips' },
      b ? chip(`固定基线 ${b.scanId}`, b.available === false ? 'high' : 'outline') : chip('未设置固定基线', 'outline'),
      b && b.available === false ? chip('基线巡检已不存在，请重设', 'high') : null);
    const set = h('button', { class: 'btn small' }, '把当前巡检设为基线');
    set.addEventListener('click', () => setBaseline());
    const clear = h('button', { class: 'btn small', disabled: !b }, '清除基线');
    clear.addEventListener('click', () => clearBaseline());
    box.append(baseLine, h('div', { class: 'toolbar' }, set, clear),
      h('p', { class: 'small muted' }, '基线只用于比较，不是清理或删除授权。'));
    if (!d || !d.from) { box.append(empty('没有上一条巡检可比。')); return box; }
    const changed = [
      ...d.findings.added.map(f => ({ kind: '+ 新增', f })),
      ...d.findings.removed.map(f => ({ kind: '− 消失', f })),
      ...d.findings.changed.map(f => ({ kind: '~ 变化', f })),
    ];
    if (!changed.length) box.append(h('p', { class: 'muted small' }, '两次巡检之间没有发现增减或变化。'));
    else box.append(table([
      { key: 'kind', label: '变化' },
      { key: 'severity', label: '严重度', render: r => sevChip(r.f.severity) },
      { key: 'title', label: '发现', render: r => h('div', null, h('strong', null, r.f.title), h('div', { class: 'mono muted' }, r.f.key)) },
      { key: 'detail', label: '说明', render: r => h('span', { class: 'small sub' }, r.f.changes ? r.f.changes.join('、') : '') },
    ], changed));
    const rows = [];
    for (const v of d.metrics.volumes || []) {
      if (v.delta == null || v.delta === 0) continue;
      rows.push({ label: `${v.letter} 可用空间`, before: v.before == null ? '未知' : fmtBytes(v.before), after: v.after == null ? '未知' : fmtBytes(v.after), delta: `${v.delta > 0 ? '+' : '-'}${fmtBytes(Math.abs(v.delta))}` });
    }
    if (d.metrics.git && d.metrics.git.comparable) {
      for (const [key, label] of [['dirtyRepos', '有改动仓库'], ['brokenEntries', '失效入口']]) {
        const x = d.metrics.git[key];
        if (!x || x.delta == null) continue;
        rows.push({ label, before: fmtNum(x.before), after: fmtNum(x.after), delta: `${x.delta > 0 ? '+' : ''}${fmtNum(x.delta)}` });
      }
    }
    for (const tier of ['A', 'B']) {
      const x = d.metrics.cleanup && d.metrics.cleanup[tier];
      if (!x || x.delta == null || x.delta === 0) continue;
      rows.push({ label: `${tier} 级候选`, before: x.before == null ? '未知' : fmtBytes(x.before), after: x.after == null ? '未知' : fmtBytes(x.after), delta: `${x.delta > 0 ? '+' : '-'}${fmtBytes(Math.abs(x.delta))}` });
    }
    for (const [key, label] of [['diskEventErrors', '磁盘错误事件'], ['diskEventWarnings', '磁盘警告事件'], ['unhealthyDisks', '不健康磁盘']]) {
      const x = d.metrics.health && d.metrics.health[key];
      if (!x || x.delta == null) continue;
      rows.push({ label, before: fmtNum(x.before), after: fmtNum(x.after), delta: `${x.delta > 0 ? '+' : ''}${fmtNum(x.delta)}` });
    }
    if (rows.length) box.append(h('h4', null, '关键指标'), table([
      { key: 'label', label: '指标' }, { key: 'before', label: `源 ${d.from}`, num: true },
      { key: 'after', label: `目标 ${d.to}`, num: true }, { key: 'delta', label: '变化', num: true },
    ], rows));
    if ((d.limits || []).length) box.append(h('details', null, h('summary', { class: 'small muted' }, `口径限制 ${d.limits.length} 条`),
      h('ul', { class: 'small sub' }, d.limits.map(x => h('li', null, x)))));
    return box;
  }

  function viewHistory() {
    const root = h('div');
    root.append(diffPanel());
    root.append(callout('', '每次执行都留有完整记录（计划快照、日志、核验结果）。隔离类动作可回滚；隔离目录观察无误后，才能在这里单独申请永久删除。'));
    const list = (S.history || []).slice().sort((x, y) => String(y.startedAt || '').localeCompare(String(x.startedAt || '')));
    // 能否永久删除只看 /api/actions 下发的 purgeable（源头是动作元数据表）；元数据没加载到时不显示入口。
    const canPurge = id => {
      const a = S.actionMap && S.actionMap.get ? S.actionMap.get(id) : null;
      return !!(a && a.purgeable === true);
    };
    root.append(table([
      { key: 'startedAt', label: '时间', render: r => fmtTime(r.startedAt) },
      { key: 'actionId', label: '动作', render: r => h('div', null, h('strong', null, r.title || r.actionId), h('div', { class: 'mono muted' }, r.actionId)) },
      { key: 'status', label: '状态', render: r => h('div', { class: 'chips' }, statusChip(r.status), r.rolledBack || (r.rollback && r.rollback.ok) ? chip('已回滚', 'outline') : null, r.purged ? chip('已永久删除', 'outline') : null) },
      { key: 'summary', label: '摘要', render: r => h('span', { class: 'small sub' }, r.summary || r.error || '') },
      { key: 'ops', label: '', sortable: false, render: r => {
        const box = h('div', { class: 'chips' });
        const done = r.rolledBack || (r.rollback && r.rollback.ok);
        // 能否回滚由服务端按回滚闸门同一判断下发（半途失败但留有 undo 的隔离也能恢复）
        if (r.canRollback === true) {
          const b = h('button', { class: 'btn small' }, '回滚');
          b.addEventListener('click', () => showRollback(r));
          box.append(b);
        }
        if (canPurge(r.actionId) && r.status === 'succeeded' && !done && !r.purged) {
          const b = h('button', { class: 'btn danger small', disabled: !isLatest(), title: isLatest() ? '永久删除隔离目录' : '切换回最新巡检后可执行' }, '永久删除隔离目录');
          b.addEventListener('click', () => startAction('quarantine.purge', { execId: r.id || r.execId }, '永久删除隔离目录'));
          box.append(b);
        }
        return box;
      } },
    ], list, {
      id: 'history', rowKey: r => r.id || r.execId, empty: '还没有执行过任何动作',
      expand: r => {
        const lines = r.lines || r.log || [];
        const verify = r.verify || r.verification;
        return h('div', null,
          kv([['执行 ID', r.id || r.execId], ['开始', fmtTime(r.startedAt)], ['结束', fmtTime(r.finishedAt)], ['参数', JSON.stringify(r.params || (r.plan && r.plan.params) || {})]]),
          verify && verify.checks ? h('div', null, h('h4', null, '核验'), checkList(verify.checks)) : null,
          lines.length ? h('div', null, h('h4', null, '日志'), h('pre', { class: 'log' }, lines.map(l => (typeof l === 'string' ? l : l.text || JSON.stringify(l)) + '\n'))) : null,
          r.undo ? h('div', null, h('h4', null, '回滚信息'), h('pre', { class: 'cmd' }, JSON.stringify(r.undo, null, 2))) : null);
      },
    }));
    return root;
  }


  return { viewHistory };
}
