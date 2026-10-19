// 视图：Agent（Phase 5 自 app.js 迁出，正文未改）。
// 所有依赖经 ctx 注入：视图之间不互相调用，只读共享状态对象。
export function createAgentsView(ctx) {
  const { agentStatusChip, chip, dat, isDrawerBusy, fmtBytes, fmtNum, h, isLatest, pathText, render, sectionBrief, sectionHead, sectionMeta, startAction, table } = ctx;

  function resolutionTable(list) {
    return table([
      { key: 'pathIndex', label: 'PATH 序', num: true },
      { key: 'path', label: '入口', render: r => pathText(r.path) },
      { key: 'kind', label: '类型', render: r => r.kind === 'disabled' ? chip('已禁用', 'outline') : r.kind === 'wrapper' ? '包装器' : '原生' },
      { key: 'manager', label: '来源' },
      { key: 'shells', label: '首选于', render: r => (r.shells || []).join(' ') },
      { key: 'wrapperTarget', label: '包装器目标', render: r => r.wrapperTarget ? h('div', null, pathText(r.wrapperTarget), r.targetExists === false ? chip('目标不存在', 'high') : null) : '' },
      { key: 'packageVersion', label: '包版本', render: r => r.packageName ? `${r.packageName} ${r.packageVersion || ''}` : '' },
    ], list || []);
  }

  function viewAgents() {
    const root = h('div', null, sectionMeta('agents'));
    const d = dat('agents');
    if (!d) return root;
    const brief = sectionBrief('agents');
    if (brief) root.append(brief);
    root.append(h('div', { class: 'section' }, sectionHead('命令行 Agent', '点击行展开全部入口'), table([
      { key: 'name', label: 'Agent', render: r => h('div', null, h('strong', null, r.name), h('div', { class: 'mono muted' }, r.command)) },
      { key: 'status', label: '状态', render: r => agentStatusChip(r.status) },
      { key: 'version', label: '版本', render: r => r.version ? h('div', null, r.version, h('div', { class: 'muted small' }, r.versionSource === 'exec' ? '实际 --version' : r.versionSource === 'package.json' ? '包元数据' : '')) : h('span', { class: 'muted' }, '未能确认') },
      { key: 'primary', label: '首选入口', render: r => pathText(r.primary) },
      { key: 'installs', label: '安装份数', num: true, render: r => String((r.installs || []).length) },
      { key: 'issues', label: '问题', render: r => h('div', { class: 'chips' }, (r.issues || []).map(i => chip(i.code, i.severity === 'medium' ? 'medium' : i.severity === 'low' ? 'low' : ''))) },
    ], d.cli || [], {
      id: 'cli', rowKey: r => r.id,
      expand: r => h('div', null,
        (r.issues || []).length ? h('ul', { class: 'small' }, r.issues.map(i => h('li', null, chip(i.code, i.severity), ' ', i.detail))) : null,
        (r.installs || []).length ? h('div', { class: 'section' }, h('h4', null, '各份安装'), table([
          { key: 'manager', label: '来源' }, { key: 'packageName', label: '包' }, { key: 'version', label: '版本' },
          { key: 'root', label: '位置', render: x => pathText(x.root) },
          { key: 'onPath', label: '在 PATH 上', render: x => x.onPath ? '是' : '否' },
          { key: 'removeCommand', label: '移除命令（仅参考）', render: x => x.removeCommand ? h('span', { class: 'mono' }, x.removeCommand) : '' },
        ], r.installs)) : null,
        h('h4', null, '全部 PATH 命中'), resolutionTable(r.resolutions)),
    })));

    if ((d.extraCommands || []).length) {
      root.append(h('div', { class: 'section' }, sectionHead('其他命令'), table([
        { key: 'name', label: '命令' },
        { key: 'primary', label: '首选解析', render: r => pathText(r.primary) },
        { key: 'resolvesTo', label: '实际产品' },
        { key: 'expect', label: '期望' },
        { key: 'matchesExpect', label: '一致', render: r => r.matchesExpect == null ? '' : r.matchesExpect ? chip('一致', 'ok') : chip('不一致', 'low') },
      ], d.extraCommands)));
    }
    if ((d.codexBackends || []).length) {
      root.append(h('div', { class: 'section' }, sectionHead('Codex 桌面内置后端', '与独立 CLI 版本不同不代表重复，不能当垃圾删除'), table([
        { key: 'version', label: '版本' },
        { key: 'isLatest', label: '最新', render: r => r.isLatest ? chip('当前', 'accent') : '' },
        { key: 'path', label: '路径', render: r => pathText(r.path) },
      ], d.codexBackends)));
    }
    root.append(h('div', { class: 'section' }, sectionHead('桌面应用'), table([
      { key: 'name', label: '应用' },
      { key: 'found', label: '状态', render: r => r.found ? chip('已安装', 'ok') : chip('未发现', 'outline') },
      { key: 'version', label: '版本' },
      { key: 'source', label: '证据来源' },
      { key: 'exePath', label: '程序 / 安装位置', render: r => pathText(r.exePath || r.installLocation) },
    ], d.desktop || [], { id: 'desktop' })));
    root.append(h('div', { class: 'section' }, sectionHead('管理工具'), table([
      { key: 'name', label: '工具' },
      { key: 'installed', label: '状态', render: r => r.installed ? chip('已安装', 'ok') : chip('未安装', 'outline') },
      { key: 'version', label: '版本' },
      { key: 'path', label: '位置', render: r => pathText(r.path) },
      { key: 'extra', label: '补充', render: r => {
        const e = r.extra || {};
        const bits = [];
        if (e.port) bits.push(`端口 ${e.port}${e.listening ? '（正在监听）' : '（未监听）'}`);
        if (e.shortcut) bits.push(`快捷方式 ${e.shortcutTarget ? '指向 ' + e.shortcutTarget : e.shortcut}`);
        return bits.length ? h('span', { class: 'small sub' }, bits.join('；')) : '';
      } },
    ], d.managementTools || [])));
    if (d.ai === undefined) {
      root.append(h('div', { class: 'section' }, sectionHead('AI 数据治理（只读）', '旧巡检没有该字段'),
        h('p', { class: 'small muted' }, '旧巡检记录没有 AI 数据治理数据；重新巡检后可见版本根、旧版本与会话文件的只读统计。')));
    } else if (d.ai === null) {
      root.append(h('div', { class: 'section' }, sectionHead('AI 数据治理（只读）', '本次采集失败'),
        h('p', { class: 'small muted' }, 'AI 数据治理采集失败；缺项不代表本机没有旧版本或超龄会话。')));
    } else {
      const ai = d.ai;
      const allRoots = (ai.versions && ai.versions.roots) || [];
      const vs = allRoots.filter(r => r && r.exists === true);
      const missingRoots = allRoots.length - vs.length;
      const incompleteRoots = allRoots.filter(r => r && r.exists === null).length;
      const toolRows = (ai.tools || []).filter(t => t.exists === true);
      const sess = ai.sessions || {};
      root.append(h('div', { class: 'section' }, sectionHead('AI 数据治理（只读）',
        `工具根 ${toolRows.length} 个 · 旧版本 ${ai.versions && ai.versions.oldCount != null ? fmtNum(ai.versions.oldCount) : '未判定'}${incompleteRoots ? '（部分版本根未检查）' : ''}`),
        h('p', { class: 'small sub' }, '只统计数据根存在性、版本目录与会话文件的时间/大小；不读 JSONL/SQLite 正文，不执行工具。旧版本与超龄会话都不是删除授权。')));
      if (toolRows.length) {
        root.append(h('details', { class: 'section' }, h('summary', { class: 'small muted' }, `工具数据根（${toolRows.length} 个，点击展开）`), table([
          { key: 'tool', label: '工具', render: r => h('div', null, r.tool, h('div', { class: 'small muted' }, r.id)) },
          { key: 'path', label: '路径', render: r => pathText(r.path) },
          { key: 'entries', label: '顶层条目', num: true, render: r => r.entries == null ? '未读' : fmtNum(r.entries) },
          { key: 'space', label: '大小', render: r => r.spaceTargetId ? `空间页${r.spaceCoverage === 'full' ? '完整' : '部分'}测量` : '本节不测' },
        ], toolRows, { id: 'ai-tools' })));
      }
      if (vs.length) {
        root.append(h('div', { class: 'section' }, sectionHead('版本根与旧版本', `${vs.length} 个版本根`), table([
          { key: 'tool', label: '工具', render: r => r.tool || r.id },
          { key: 'root', label: '版本根', render: r => pathText(r.root) },
          { key: 'current', label: '当前版本', render: r => (r.versions || []).length === 0 ? '—' : r.pinVerified ? h('span', null, r.current || '未确认', r.currentSource === 'running-process' ? chip('按运行进程', 'accent') : null) : chip('未确认', 'outline') },
          { key: 'versions', label: '目录数', num: true, render: r => fmtNum((r.versions || []).length) },
          { key: 'old', label: '旧版本', num: true, render: r => (r.versions || []).length === 0 ? '—' : r.pinVerified ? fmtNum(r.oldCount || 0) : '未判定' },
          { key: 'oldBytes', label: '旧版本大小', num: true, render: r => !r.pinVerified || !(r.oldCount > 0) ? '—' : r.oldBytes == null ? '未知' : fmtBytes(r.oldBytes, r.oldLowerBound) },
          { key: 'act', label: '操作', render: r => {
            if (r.id === 'codex-standalone') return h('span', { class: 'small muted' }, '在空间页');
            if (!r.pinVerified || !(r.oldCount > 0)) return '';
            const btn = h('button', { class: 'btn small', disabled: !isLatest() || isDrawerBusy() }, '隔离旧版本');
            btn.addEventListener('click', () => startAction('ai.quarantine-old', { rootId: r.id }, `隔离 ${r.tool} 旧版本`));
            return btn;
          } },
          { key: 'note', label: '判定', render: r => (r.versions || []).length === 0 ? h('span', { class: 'small muted' }, '空版本根，无需判定') : r.pinVerified ? '' : h('span', { class: 'small muted' }, r.pinReason || '当前版本未确认，不判定旧版本') },
        ], vs, { id: 'ai-versions' })));
        if (missingRoots > 0) root.append(h('p', { class: 'small muted' }, `另有 ${missingRoots} 个版本根不存在或无法确认，未列出。`));
      }
      const sessRows = [];
      if (sess.claude) sessRows.push({ tool: 'Claude Code', root: sess.claude.root, files: sess.claude.files, bytes: sess.claude.bytes, stale: sess.claude.staleFiles, staleBytes: sess.claude.staleBytes, days: sess.claude.retentionDays, complete: !sess.claude.truncated });
      if (sess.codex) sessRows.push({ tool: 'Codex', root: sess.codex.root, files: sess.codex.files, bytes: sess.codex.bytes, stale: sess.codex.staleFiles, staleBytes: sess.codex.staleBytes, days: sess.codex.retentionDays, complete: sess.codex.complete !== false });
      if (sessRows.length) {
        root.append(h('div', { class: 'section' }, sectionHead('会话文件', '只按文件时间与大小统计'), table([
          { key: 'tool', label: '工具' },
          { key: 'root', label: '目录', render: r => pathText(r.root) },
          { key: 'files', label: '文件数', num: true, render: r => fmtNum(r.files) },
          { key: 'bytes', label: '合计大小', num: true, render: r => fmtBytes(r.bytes) },
          { key: 'stale', label: '超龄', num: true, render: r => fmtNum(r.stale) },
          { key: 'staleBytes', label: '超龄大小', num: true, render: r => fmtBytes(r.staleBytes) },
          { key: 'days', label: '保留期', num: true, render: r => `${fmtNum(r.days)} 天` },
          { key: 'complete', label: '统计', render: r => r.complete ? chip('完成', 'ok') : chip('未完成（下界）', 'medium') },
        ], sessRows, { id: 'ai-sessions' })));
      }
      if (sess.opencode && sess.opencode.exists) {
        root.append(h('p', { class: 'small muted' }, `opencode 会话数据库：${sess.opencode.root}，主库 ${fmtBytes(sess.opencode.dbBytes)}${sess.opencode.walBytes != null ? `，WAL ${fmtBytes(sess.opencode.walBytes)}` : ''}；不打开数据库。`));
      }
    }

    if ((d.pathDirs || []).length) {
      const seenPath = new Set();
      const dupIdx = new Set();
      for (const p of d.pathDirs) {
        const key = String(p.dir || '').trim().replace(/[\\/]+$/, '').toLowerCase();
        if (!key) continue;
        if (p.scope === 'user' && seenPath.has(key)) dupIdx.add(p.index);
        seenPath.add(key);
      }
      const driveRoot = dir => /^[a-z]:\\?$/i.test(String(dir || '').trim());
      root.append(h('details', { class: 'section' }, h('summary', { class: 'small muted' }, `PATH 目录顺序（${d.pathDirs.length} 条，以注册表为准）`), table([
        { key: 'index', label: '#', num: true }, { key: 'scope', label: '范围' },
        { key: 'dir', label: '目录', render: r => h('span', null, pathText(r.dir), ' ',
          dupIdx.has(r.index) ? chip('重复', 'low') : null,
          r.scope === 'user' && driveRoot(r.dir) ? chip('盘符根', 'outline') : null) },
        { key: 'exists', label: '存在', render: r => r.exists ? '' : chip('不存在', 'low') },
      ], d.pathDirs)));
    }
    return root;
  }


  return { viewAgents };
}
