// 视图：硬件健康（Phase 5 自 app.js 迁出，正文未改）。
// 所有依赖经 ctx 注入：视图之间不互相调用，只读共享状态对象。
export function createHealthView(ctx) {
  const { chip, dat, isDrawerBusy, empty, fmtNum, fmtTime, h, isLatest, kv, render, requestElevatedReliability, sectionBrief, sectionHead, sectionMeta, table } = ctx;

  function viewHealth() {
    const root = h('div', null, sectionMeta('health'));
    const d = dat('health');
    if (!d) return root;
    const brief = sectionBrief('health');
    if (brief) root.append(brief);
    if (d.isAdmin === false) {
      const attempt = d.elevatedReliability;
      const button = h('button', { class: 'btn primary small', disabled: !isLatest() || isDrawerBusy() }, '采集可靠性计数');
      button.addEventListener('click', requestElevatedReliability);
      root.append(h('div', { class: 'section' }, sectionHead('可靠性计数（可选）', attempt && attempt.attempted ? (attempt.ok ? '本次已完成' : '上次请求未完成') : '当前未提权'),
        h('div', { class: 'panel panel-pad' },
          h('p', { class: 'small sub' }, '健康状态、事件与 GPU 不需要提权；此按钮只读取物理盘可靠性计数。'),
          button)));
    }
    const rel = r => r.reliability || {};
    const n = v => (v == null ? '—' : fmtNum(v));
    root.append(h('div', { class: 'section' }, sectionHead('物理盘', `${(d.disks || []).length} 块`), table([
      { key: 'number', label: '#', num: true },
      { key: 'model', label: '型号', render: r => h('div', null, r.model, h('div', { class: 'small sub' }, [r.busType, r.mediaType].filter(Boolean).join(' '))) },
      { key: 'letters', label: '盘符', render: r => (r.letters || []).join(' ') },
      { key: 'healthStatus', label: '健康', render: r => {
        const s = r.healthStatus == null ? '' : String(r.healthStatus).trim();
        if (!s) return chip('未知', 'outline');
        if (/^healthy$/i.test(s)) return chip(s, 'ok');
        if (/^warning$/i.test(s)) return chip(s, 'medium');
        return chip(s, 'high');
      } },
      { key: 'temp', label: '温度 °C', num: true, render: r => r.reliability ? n(rel(r).temperatureC) : h('span', { class: 'muted' }, '读不到'), sort: r => rel(r).temperatureC },
      { key: 'poh', label: '通电小时', num: true, render: r => r.reliability ? n(rel(r).powerOnHours) : h('span', { class: 'muted' }, '读不到'), sort: r => rel(r).powerOnHours },
      { key: 'rerr', label: '读错误（不可纠正）', num: true, render: r => r.reliability ? `${n(rel(r).readErrorsTotal)}（${n(rel(r).readErrorsUncorrected)}）` : '' },
      { key: 'werr', label: '写错误（不可纠正）', num: true, render: r => r.reliability ? `${n(rel(r).writeErrorsTotal)}（${n(rel(r).writeErrorsUncorrected)}）` : '' },
      { key: 'cycles', label: '启停 / 磁头停靠', num: true, render: r => r.reliability ? `${n(rel(r).startStopCycles)} / ${n(rel(r).loadUnloadCycles)}` : '' },
      { key: 'err', label: '说明', render: r => r.reliabilityError ? h('span', { class: 'small sub' }, r.reliabilityError) : '' },
    ], d.disks || [], { id: 'health-disks' })));
    const bat = d.battery;
    if (bat && bat.present === true) {
      const wh = v => (v == null ? '未知' : `${fmtNum(v / 1000, 1)} Wh`);
      const flow = bat.powerFlow === 'charging' ? `充电 ${bat.powerWatts == null ? '（功率未知）' : `${fmtNum(bat.powerWatts, 1)} W`}`
        : bat.powerFlow === 'discharging' ? `放电 ${bat.powerWatts == null ? '（功率未知）' : `${fmtNum(bat.powerWatts, 1)} W`}`
          : bat.powerFlow === 'idle' ? '空闲（接电）' : '功率未知';
      root.append(h('div', { class: 'section' }, sectionHead('电池', bat.name || ''),
        h('div', { class: 'panel panel-pad' }, kv([
          ['电量', bat.percent == null ? '未知' : `${fmtNum(bat.percent)}%`],
          ['状态', bat.statusLabel || '未知'],
          ['健康度', bat.healthPct == null ? '未知（缺设计/满充容量）' : `${fmtNum(bat.healthPct)}%`],
          ['设计 / 满充', `${wh(bat.designCapacityMilliwattHours)} / ${wh(bat.fullChargeCapacityMilliwattHours)}`],
          ['循环次数', bat.cycleCount == null ? '未知' : fmtNum(bat.cycleCount)],
          ['功率', flow],
          ['预计剩余', bat.estimatedRunTimeSec == null ? '未知' : `${fmtNum(Math.floor(bat.estimatedRunTimeSec / 60))} 分钟`],
        ]))));
    } else if (bat && bat.present === null) {
      root.append(h('div', { class: 'section' }, sectionHead('电池', '本次未能读取'),
        h('p', { class: 'small muted' }, `电池状态未知：${bat.error || 'WMI 查询失败'}；未知不等于没有电池或电池健康。`)));
    } else if (bat) {
      root.append(h('p', { class: 'small muted' }, '未检测到电池（台式机常见）。'));
    }
    const ev = d.events;
    root.append(h('div', { class: 'section' }, sectionHead('System 日志（磁盘与文件系统）', ev ? `近 ${ev.days} 天：错误 ${ev.errors}，警告 ${ev.warnings}` : '未能读取'),
      ev ? table([
        { key: 'provider', label: '来源' }, { key: 'id', label: '事件 ID', num: true },
        { key: 'level', label: '级别', render: g => chip(g.level, g.level === 'warning' ? 'medium' : 'high') },
        { key: 'count', label: '次数', num: true }, { key: 'last', label: '最近一次', render: g => fmtTime(g.last) },
      ], ev.groups || [], { empty: '近 7 天没有相关错误或警告' }) : empty('System 日志本次未能读取'),
      ev && (ev.latest || []).length ? h('details', null, h('summary', { class: 'small muted' }, `最近 ${ev.latest.length} 条`),
        h('ul', { class: 'small' }, ev.latest.map(e => h('li', null, `${fmtTime(e.time)} ${e.provider} ${e.id}（${e.level}）：${e.message}`)))) : null));
    root.append(h('div', { class: 'section' }, sectionHead('GPU', d.gpuTool ? 'nvidia-smi' : '未找到 nvidia-smi，已跳过'),
      (d.gpus || []).length ? table([
        { key: 'name', label: '型号' }, { key: 'driver', label: '驱动' },
        { key: 'temperatureC', label: '温度 °C', num: true }, { key: 'utilizationPct', label: '使用率 %', num: true },
        { key: 'mem', label: '显存', num: true, render: g => `${fmtNum(g.memoryUsedMiB)} / ${fmtNum(g.memoryTotalMiB)} MiB` },
        { key: 'powerW', label: '功耗 W', num: true, render: g => fmtNum(g.powerW, 1) }, { key: 'fanPct', label: '风扇 %', num: true },
      ], d.gpus) : empty(d.gpuTool ? 'nvidia-smi 没有返回数据' : '没有 NVIDIA GPU 工具')));
    return root;
  }


  return { viewHealth };
}
