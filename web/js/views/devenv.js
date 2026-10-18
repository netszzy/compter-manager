// 视图：开发环境（Phase 5 自 app.js 迁出，正文未改）。
// 所有依赖经 ctx 注入：视图之间不互相调用，只读共享状态对象。
export function createDevenvView(ctx) {
  const { callout, chip, dat, h, kv, pathText, render, sectionBrief, sectionHead, sectionMeta, table } = ctx;

  function viewDevenv() {
    const root = h('div', null, sectionMeta('devenv'));
    const d = dat('devenv');
    if (!d) return root;
    const brief = sectionBrief('devenv');
    if (brief) root.append(brief);
    root.append(h('div', { class: 'section' }, sectionHead('工具'), table([
      { key: 'name', label: '工具' },
      { key: 'found', label: '状态', render: r => r.found ? chip('已找到', 'ok') : chip('未发现', 'outline') },
      { key: 'version', label: '版本', render: r => r.version || h('span', { class: 'muted' }, '未知') },
      { key: 'versionSource', label: '版本来源' },
      { key: 'path', label: '主入口', render: r => pathText(r.path) },
      { key: 'allPaths', label: '其他入口', render: r => (r.allPaths || []).length > 1 ? h('details', null, h('summary', { class: 'small' }, `${r.allPaths.length - 1} 个`), r.allPaths.slice(1).map(p => h('div', { class: 'path' }, p))) : '' },
      { key: 'note', label: '备注', render: r => r.note ? h('span', { class: 'small sub' }, r.note) : '' },
    ], d.tools || [])));
    const small = (title, rows, cols) => h('div', { class: 'section' }, sectionHead(title), table(cols, rows || []));
    root.append(small('Python 安装', d.pythons, [
      { key: 'version', label: '版本' }, { key: 'source', label: '来源' }, { key: 'path', label: '路径', render: r => pathText(r.path) }]));
    root.append(small('Node 运行时', d.nodeRuntimes, [
      { key: 'version', label: '版本' }, { key: 'source', label: '来源' }, { key: 'path', label: '路径', render: r => pathText(r.path) }]));
    root.append(small('npm 副本', d.npmCopies, [
      { key: 'version', label: '版本' }, { key: 'path', label: '路径', render: r => pathText(r.path) }]));
    const wsl = d.wsl || {};
    root.append(h('div', { class: 'section' }, sectionHead('WSL 与 Docker'), h('div', { class: 'panel panel-pad' },
      kv([
        ['WSL', wsl.installed ? '已安装' : '未发现'],
        ['发行版', (wsl.distros || []).map(x => `${x.isDefault ? '默认 ' : ''}${x.name}（${x.state}，WSL${x.version ?? '?'}）`).join('；') || '无'],
        ['Windows 侧 Docker', d.docker ? (d.docker.found ? '发现' : '未发现安装证据') : '未知'],
        ['Docker 查过的位置', d.docker ? (d.docker.checked || []).join('；') : ''],
      ]),
      callout('', '巡检不启动 WSL 发行版，也不检查 WSL 内部是否装有 Docker。'))));
    return root;
  }


  return { viewDevenv };
}
