// 视图：空间（Phase 5 自 app.js 迁出，正文未改）。
// 所有依赖经 ctx 注入：视图之间不互相调用，只读共享状态对象。
export function createSpaceView(ctx) {
  const { FRESHNESS_LABEL, analysis, callout, chip, completenessChip, dat, fmtBytes, fmtNum, fmtTime, freshnessChip, h, itemBytes, kv, measureView, pathText, render, safeHttpUrl, sectionBrief, sectionHead, sectionMeta, table, totalText } = ctx;

  function viewSpace() {
    const root = h('div', null, sectionMeta('space'));
    const d = dat('space');
    const a = analysis();
    const brief = sectionBrief('space');
    if (brief) root.append(brief);
    root.append(callout('', '口径：Windows 实际分配空间，按卷与文件标识去重，不跟随 junction/符号链接。「占用多少」与「安全可删多少」分开报告；标「下界」的表示扫描未完成。'));
    root.append(callout('', '默认增量：E: 静默、C: 活动时会重测 C: 快目标并重新发现 Codex 根，整次约 1 分钟；E: 不静默时仍可能 9–10 分钟，另有最多 30 秒占用检查。C: 日常活动不会单独触发 E: 长尾重测；全量复测用 --full。'));
    if (a && a.cleanup) {
      const tiers = a.cleanup.tiers || [];
      const kpis = h('div', { class: 'kpis' });
      for (const t of tiers) {
        const tierLabel = String(t.title || '').startsWith(t.tier) ? t.title : `${t.tier} 级：${t.title}`;
        kpis.append(h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, tierLabel),
          h('div', { class: 'kpi-value' }, t.tier === 'C' ? `${(t.items || []).length} 项` : totalText(t.totalBytes, t.lowerBound)),
          h('div', { class: 'kpi-sub' }, t.tier === 'C' ? '默认不动' : '账面候选，不是保证释放量')));
      }
      root.append(kpis);
      for (const t of tiers.filter(x => x.tier !== 'C')) {
        root.append(h('div', { class: 'section' }, sectionHead(`${t.tier} 级候选`), table([
          { key: 'name', label: '项目' }, { key: 'path', label: '路径', render: r => pathText(r.path) },
          { key: 'bytes', label: '实际占用', num: true, render: r => itemBytes(r) },
          { key: 'note', label: '说明', render: r => h('span', { class: 'small sub' }, r.note || '') },
          { key: 'actionId', label: '动作', render: r => r.actionId ? h('a', { href: '#/next' }, r.actionId) : '' },
        ], t.items || [])));
      }
      if ((a.cleanup.notAdded || []).length) {
        root.append(h('div', { class: 'section' }, sectionHead('不计入收益的项目'), h('ul', { class: 'small sub' }, a.cleanup.notAdded.map(x => h('li', null, x)))));
      }
    }
    if (!d) return root;
    root.append(h('div', { class: 'section' }, sectionHead('测量目标', '点击行展开分项'), table([
      { key: 'name', label: '项目', render: r => h('div', null, h('strong', null, r.name), h('div', { class: 'chips' }, chip(`${r.tier} 级`, r.tier === 'A' ? 'accent' : 'outline'), r.protected ? chip('保护', 'accent') : null)) },
      { key: 'path', label: '路径', render: r => pathText(r.path) },
      { key: 'allocatedBytes', label: '实际占用', num: true, render: r => measureView(r).text },
      { key: 'logicalBytes', label: '逻辑大小', num: true, render: r => r.exists === false ? '' : measureView(r, 'logicalBytes').text },
      { key: 'externalHardlinkBytes', label: '外部硬链接', num: true, render: r => r.externalHardlinkBytes == null ? '' : fmtBytes(r.externalHardlinkBytes) },
      { key: 'files', label: '文件数', num: true, render: r => fmtNum(r.files) },
      { key: 'freshness', label: '新鲜度', render: r => freshnessChip(r.freshness || 'measured') },
      { key: 'complete', label: '完整性', render: r => completenessChip(r) },
    ], d.targets || [], {
      id: 'targets', rowKey: r => r.id,
      expand: r => h('div', null,
        kv([['管理方式', r.manager || '无'], ['官方说明', r.doc ? (safeHttpUrl(r.doc) ? h('a', { href: safeHttpUrl(r.doc) }, r.doc) : h('span', { class: 'path' }, r.doc)) : '无'], ['新鲜度', FRESHNESS_LABEL[r.freshness] || '未知'], ['测量时间', fmtTime(r.measuredAt)], ['占用检查', r.occupancy ? (r.occupancy.ok ? '完成' : `未完整：${r.occupancy.error || '未知'}`) : '未采集'], ['占用进程', r.occupancy && r.occupancy.processes && r.occupancy.processes.length ? r.occupancy.processes.map(p => `${p.name || '未知'} (PID ${p.pid})`).join('、') : '无已识别进程'], ['拒绝访问', r.denied ? `${r.denied} 处${(r.deniedSamples || []).length ? '，例：' + r.deniedSamples.join('；') : ''}` : '无'], ['跳过重解析点', fmtNum(r.reparseSkipped)], ['超过天数的占用', r.oldBytes == null ? '不适用' : `${fmtBytes(r.oldBytes)}（${r.oldDays} 天前，年龄不是删除许可）`]]),
        (r.parts || []).length ? h('div', null, h('h4', null, '分项'), table([
          { key: 'name', label: '分项' }, { key: 'tier', label: '级别' },
          { key: 'allocatedBytes', label: '实际占用', num: true, render: x => measureView(x).text },
        ], r.parts)) : null,
        (r.children || []).length ? h('div', null, h('h4', null, '一级子项'), table([
          { key: 'name', label: '名称' }, { key: 'allocatedBytes', label: '实际占用', num: true, render: x => fmtBytes(x.allocatedBytes) },
        ], r.children)) : null),
    })));
    root.append(h('div', { class: 'section' }, sectionHead('构建目录（条件性候选）', '命中忽略规则不等于可以立即删除'), table([
      { key: 'path', label: '目录', render: r => pathText(r.path) },
      { key: 'kind', label: '类型' },
      { key: 'allocatedBytes', label: '实际占用', num: true, render: r => measureView(r).text },
      { key: 'trackedFiles', label: '已跟踪文件', num: true, render: r => r.trackedFiles == null ? '未知' : String(r.trackedFiles) },
      { key: 'ignored', label: '忽略规则', render: r => r.ignored == null ? '未知' : r.ignored ? chip('命中', 'ok') : chip('未命中', 'high') },
      { key: 'repo', label: '所属仓库', render: r => pathText(r.repo) },
      { key: 'freshness', label: '新鲜度', render: r => freshnessChip(r.freshness || 'measured') },
    ], d.buildDirs || [], { id: 'builds' })));
    if (d.buildDiscovery && (d.buildDiscovery.roots || []).length) {
      root.append(h('div', { class: 'section' }, sectionHead('构建目录按根发现', `${d.buildDiscovery.roots.length} 个配置根；沿用根上的新 target/.next 可能未纳入`), table([
        { key: 'configRoot', label: '配置根', render: r => pathText(r.configRoot) },
        { key: 'freshness', label: '新鲜度', render: r => freshnessChip(r.freshness) },
        { key: 'exists', label: '存在', render: r => r.isReparse ? chip('链接，跳过', 'medium') : r.exists ? chip('存在', 'ok') : chip('缺失', 'outline') },
        { key: 'candidateCount', label: '候选数', num: true },
        { key: 'dirsVisited', label: '访问目录', num: true },
        { key: 'denied', label: '拒绝访问', num: true },
        { key: 'measuredAt', label: '测量时间', render: r => fmtTime(r.measuredAt) },
        { key: 'truncated', label: '发现完整', render: r => r.truncated || r.denied ? chip('未完成', 'medium') : chip('完成', 'ok') },
      ], d.buildDiscovery.roots, { id: 'build-roots' })));
    }
    if ((d.buildSummary || []).length) {
      root.append(h('div', { class: 'section' }, sectionHead('依赖与虚拟环境统计', '含备份副本，不计入承诺释放量'), table([
        { key: 'kind', label: '类型' }, { key: 'count', label: '数量', num: true },
        { key: 'logicalBytes', label: '逻辑大小', num: true, render: r => fmtBytes(r.logicalBytes, r.complete === false) },
        { key: 'allocatedBytes', label: '实际占用', num: true, render: r => fmtBytes(r.allocatedBytes, r.complete === false) },
      ], d.buildSummary)));
    }
    const dol = d.deliveryOptimization;
    if (dol) {
      if (!dol.ok) {
        root.append(h('div', { class: 'section' }, sectionHead('传递优化文件（只读）'),
          callout('warn', `查询失败：${dol.error || '未知错误'}。大小未知，不是 0；不提供删除入口。`)));
      } else {
        const files = dol.files || [];
        const pinned = files.filter(f => f.isPinned).length;
        const box = h('div', { class: 'section' },
          sectionHead('传递优化文件（只读）', '5.0 只枚举，不提供删除'),
          h('div', { class: 'chips' },
            chip(`${fmtNum(dol.count)} 个文件`, 'outline'),
            chip(dol.totalBytes == null ? '大小未知' : fmtBytes(dol.totalBytes), 'outline'),
            pinned ? chip(`固定保留 ${pinned} 个`, 'medium') : null,
            dol.filesTruncated ? chip('明细只列前 50 个', 'outline') : null),
          h('p', { class: 'small muted' }, '只读查询 MSFT_DeliveryOptimizationFile；不删除、不改服务状态。FileId 与 SourceURL 不写入结论。'));
        if (files.length) {
          box.append(h('details', null, h('summary', { class: 'small muted' }, '文件明细（前 50 个）'),
            table([
              { key: 'fileId', label: 'FileId', render: r => h('span', { class: 'mono small' }, String(r.fileId || '').slice(0, 24)) },
              { key: 'fileSize', label: '文件大小', num: true, render: r => r.fileSize == null ? '未知' : fmtBytes(r.fileSize) },
              { key: 'fileSizeInCache', label: '缓存中', num: true, render: r => r.fileSizeInCache == null ? '' : fmtBytes(r.fileSizeInCache) },
              { key: 'isPinned', label: '固定', render: r => r.isPinned ? chip('是', 'medium') : '否' },
              { key: 'status', label: '状态', render: r => r.status == null ? '未知' : String(r.status) },
            ], files)));
        } else box.append(h('p', { class: 'muted small' }, '未发现传递优化文件（已成功查询）。'));
        root.append(box);
      }
    }
    const cx = d.codexStandalone;
    if (cx && (cx.versions || []).length) {
      root.append(h('div', { class: 'section' }, sectionHead('Codex 独立 CLI 版本', `current 指向 ${cx.current || '未知'}`), table([
        { key: 'name', label: '版本目录' },
        { key: 'allocatedBytes', label: '实际占用', num: true, render: r => measureView(r).text },
        { key: 'keep', label: '处理', render: r => r.isCurrent ? chip('当前，保留', 'accent') : r.keep ? chip('上一版，保留', 'ok') : chip('待审候选', 'outline') },
      ], cx.versions, { wrapClass: 'fit' })));
    }
    return root;
  }


  return { viewSpace };
}
