// 视图：系统（Phase 5 自 app.js 迁出，正文未改）。
// 所有依赖经 ctx 注入：视图之间不互相调用，只读共享状态对象。
export function createSystemView(ctx) {
  const { I, callout, dat, fmtBytes, fmtNum, fmtPct, fmtTime, h, kv, meter, render, sectionBrief, sectionHead, sectionMeta, table } = ctx;

  function viewSystem() {
    const root = h('div', null, sectionMeta('system'));
    const d = dat('system');
    if (!d) return root;
    const brief = sectionBrief('system');
    if (brief) root.append(brief);
    const os = d.os || {}, cpu = d.cpu || {}, mem = d.memory || {};
    root.append(h('div', { class: 'section' }, sectionHead('系统与硬件'), h('div', { class: 'panel panel-pad' }, kv([
      ['Windows', `${os.caption || ''} ${os.displayVersion || ''}`.trim()],
      ['系统版本', `${os.version || ''}，Build ${os.build || '未知'}`],
      ['CPU', cpu.name ? `${cpu.name}，${cpu.cores} 核 / ${cpu.logicalProcessors} 线程` : null],
      ['内存', `${fmtBytes(mem.totalBytes)}，${(mem.modules || []).length} 条${(mem.modules || [])[0] ? `，配置频率 ${mem.modules[0].configuredSpeedMHz || mem.modules[0].speedMHz || '未知'} MHz` : ''}`],
      ['可用内存', `${fmtBytes(mem.freeBytes)}（单次快照）`],
      ['PowerShell', d.pwsh ? `${d.pwsh.version}，${d.pwsh.path}` : null],
      ['本次启动', `${fmtTime(os.lastBootTime)}，已运行 ${fmtNum(os.uptimeHours, 1)} 小时`],
      ['管理员会话', d.isAdmin ? '是' : '否（巡检不提权）'],
    ]))));

    const diskOf = n => (d.physicalDisks || []).find(x => x.number === n);
    root.append(h('div', { class: 'section' }, sectionHead('卷', `${(d.volumes || []).length} 个`), table([
      { key: 'letter', label: '盘符' },
      { key: 'label', label: '卷标', render: r => r.label || h('span', { class: 'muted' }, '无') },
      { key: 'fileSystem', label: '文件系统' },
      { key: 'sizeBytes', label: '总容量', num: true, render: r => fmtBytes(r.sizeBytes) },
      { key: 'freeBytes', label: '可用', num: true, render: r => fmtBytes(r.freeBytes) },
      { key: 'freePct', label: '可用比例', num: true, render: r => h('span', null, fmtPct(r.freePct), meter(r.freePct)) },
      { key: 'diskNumber', label: '物理盘', render: r => { const x = diskOf(r.diskNumber); return x ? `#${x.number} ${x.model}` : (r.diskNumber ?? '未知'); } },
    ], d.volumes || [], { id: 'volumes' })));

    root.append(h('div', { class: 'section' }, sectionHead('物理盘'), table([
      { key: 'number', label: '#', num: true },
      { key: 'model', label: '型号' },
      { key: 'busType', label: '接口' },
      { key: 'mediaType', label: '介质' },
      { key: 'sizeBytes', label: '容量', num: true, render: r => fmtBytes(r.sizeBytes) },
      { key: 'letters', label: '盘符', render: r => (r.letters || []).join(' ') },
    ], d.physicalDisks || [])));
    for (const g of d.sharedDiskGroups || []) {
      root.append(callout('warn', `${g.join(' 与 ')} 在同一块物理盘上：互相复制不能抵御物理盘故障，不能算备份。`, I.warn));
    }
    return root;
  }


  return { viewSystem };
}
