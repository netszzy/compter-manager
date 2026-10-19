// 视图：执行记录（Phase 5 自 app.js 迁出，正文未改）。
// 所有依赖经 ctx 注入：视图之间不互相调用，只读共享状态对象。
export function createHistoryView(ctx) {
  const { S, api, callout, checkList, chip, empty, fmtTime, h, isLatest, kv, render, showRollback, startAction, statusChip, table } = ctx;

  function viewHistory() {
    const root = h('div');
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
