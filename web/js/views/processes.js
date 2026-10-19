// 视图：进程（Phase 5 自 app.js 迁出，正文未改）。
// 所有依赖经 ctx 注入：视图之间不互相调用，只读共享状态对象。
export function createProcessesView(ctx) {
  const { I, S, TASK_STATE_LABEL, analysis, callout, chip, dat, isDrawerBusy, fmtBytes, fmtPct, fmtTime, h, isLatest, pathText, render, sectionBrief, sectionHead, sectionMeta, startAction, table } = ctx;

  function viewProcesses() {
    const root = h('div', null, sectionMeta('processes'));
    const d = dat('processes');
    if (!d) return root;
    const brief = sectionBrief('processes');
    if (brief) root.append(brief);
    root.append(callout('', '这些是进程数，不是独立会话数；工作集含共享页，不能简单相加；短窗口 CPU 不能证明长期无卡顿。没有证据支持「一键结束所有 node/python」。'));
    root.append(h('div', { class: 'section' }, sectionHead('应用组', `采样 ${fmtTime(d.sampledAt)}，CPU 窗口 ${d.cpuWindowSec ?? '?'} 秒`), table([
      { key: 'name', label: '应用组' },
      { key: 'processCount', label: '进程数', num: true },
      { key: 'workingSetBytes', label: '工作集合计', num: true, render: r => fmtBytes(r.workingSetBytes) },
      { key: 'privateBytes', label: '私有提交', num: true, render: r => fmtBytes(r.privateBytes) },
      { key: 'cpuPct', label: 'CPU', num: true, render: r => r.cpuPct == null ? '未知' : fmtPct(r.cpuPct) },
    ], d.groups || [], { id: 'groups' })));
    const endAction = S.actionMap.get('process.end');
    const forceAction = S.actionMap.get('process.force-end');
    const endMap = new Map(((endAction && endAction.instances) || []).filter(i => i.available.ok).map(i => [i.params.pid, i.params]));
    const forceMap = new Map(((forceAction && forceAction.instances) || []).filter(i => i.available.ok).map(i => [i.params.pid, i.params]));
    const endCell = r => {
      const p = endMap.get(r.pid);
      if (!p) return h('span', { class: 'muted small' }, '—');
      const b = (label, params, cls) => {
        const btn = h('button', { class: `btn small ${cls || ''}`, disabled: !isLatest() || isDrawerBusy() }, label);
        btn.addEventListener('click', () => startAction(params.force ? 'process.force-end' : 'process.end', params, `${label} ${r.name} (${r.pid})`));
        return btn;
      };
      const f = forceMap.get(r.pid);
      return h('div', { class: 'chips' }, b('结束', p), f ? b('强制', f, 'danger') : null);
    };
    root.append(callout('warn', '进程结束是不可回滚动作：只在逐项计划 + 逐字确认后执行，不批量、不结束本工具自身/父进程与系统关键进程。温和结束没有主窗口时会失败，可改用「强制」。', I.shield));
    root.append(h('div', { class: 'section' }, sectionHead('私有内存前 25', '允许结束的进程才有操作按钮'), table([
      { key: 'name', label: '进程' }, { key: 'pid', label: 'PID', num: true }, { key: 'ppid', label: '父 PID', num: true },
      { key: 'group', label: '归组' },
      { key: 'privateBytes', label: '私有提交', num: true, render: r => fmtBytes(r.privateBytes) },
      { key: 'workingSetBytes', label: '工作集', num: true, render: r => fmtBytes(r.workingSetBytes) },
      { key: 'cpuPct', label: 'CPU', num: true, render: r => r.cpuPct == null ? '' : fmtPct(r.cpuPct) },
      { key: 'exePath', label: '程序', render: r => pathText(r.exePath) },
      { key: 'end', label: '操作', render: endCell },
    ], d.top || [], { id: 'top' })));
    const st = d.startup || {};
    const protectedSet = new Set((d.protectedHits || []).map(x => `${x.kind}:${x.name}`.toLowerCase()));
    const prot = (kind, name) => protectedSet.has(`${kind}:${name}`.toLowerCase()) ? chip('勿动', 'accent') : null;
    const taskMgr = r => {
      if (!Object.prototype.hasOwnProperty.call(r, 'enabled')) return h('span', { class: 'muted' }, '未采集');
      if (r.enabled === true) return chip('启用', 'ok');
      if (r.enabled === false) return chip('已禁用', 'low');
      return chip('未知', 'outline');
    };
    const startupAside = '按任务管理器 StartupApproved；无记录视为启用';
    root.append(h('div', { class: 'section' }, sectionHead('启动文件夹', startupAside), table([
      { key: 'scope', label: '范围' }, { key: 'name', label: '名称', render: r => h('span', null, r.name, ' ', prot('startup', r.name)) },
      { key: 'enabled', label: '任务管理器', render: taskMgr },
      { key: 'target', label: '目标', render: r => pathText(r.target) },
    ], st.startupFolder || [])));
    root.append(h('div', { class: 'section' }, sectionHead('注册表 Run', startupAside), table([
      { key: 'hive', label: '位置' }, { key: 'name', label: '名称', render: r => h('span', null, r.name, ' ', prot('runKey', r.name)) },
      { key: 'enabled', label: '任务管理器', render: taskMgr },
      { key: 'command', label: '命令', render: r => h('span', { class: 'path' }, r.command) },
    ], st.runKeys || [])));
    // 状态文案与 analysis.taskStateLabel 一致：Disabled/Ready/Running/Queued。
    // 标签取共享的 TASK_STATE_LABEL（与分析层、报告同一张表），这里只决定颜色
    const TASK_TONE = { Disabled: 'low', Ready: 'ok', Running: 'accent', Queued: 'outline' };
    const taskStateCell = state => (TASK_TONE[state]
      ? chip(TASK_STATE_LABEL[state], TASK_TONE[state])
      : h('span', { class: 'muted' }, state ? `状态 ${state}` : '状态未知'));
    if (!S.ui.sort.tasks) S.ui.sort.tasks = { key: 'state', dir: 1 };
    root.append(h('div', { class: 'section' }, sectionHead('计划任务（非 Microsoft）', '已禁用的到点不会运行，不是删除许可'), table([
      { key: 'name', label: '任务', render: r => h('span', null, r.name, ' ', prot('task', r.name)) },
      { key: 'path', label: '路径' },
      { key: 'state', label: '状态', render: r => taskStateCell(r.state), sort: r => ({ Running: 0, Queued: 1, Ready: 2, Disabled: 3 }[r.state] ?? 9) },
      { key: 'actions', label: '动作', render: r => h('span', { class: 'path' }, r.actions) },
    ], st.scheduledTasks || [], { id: 'tasks' })));
    root.append(h('div', { class: 'section' }, sectionHead('服务（非系统目录）'), table([
      { key: 'displayName', label: '服务', render: r => h('div', null, r.displayName, ' ', prot('service', r.name), h('div', { class: 'mono muted' }, r.name)) },
      { key: 'status', label: '状态' }, { key: 'startType', label: '启动类型' },
    ], st.services || [], { id: 'services' })));
    if ((d.protectedHits || []).length) {
      root.append(h('div', { class: 'section' }, sectionHead('命中勿动清单', '代理、远控、Hyper-V/WSL、业务任务不属于清理对象'), table([
        { key: 'kind', label: '类型' }, { key: 'name', label: '名称' }, { key: 'reason', label: '原因' },
      ], d.protectedHits)));
    }
    return root;
  }


  return { viewProcesses };
}
