// 视图：报告（Phase 5 自 app.js 迁出，正文未改）。
// 所有依赖经 ctx 注入：视图之间不互相调用，只读共享状态对象。
export function createReportView(ctx) {
  const { I, S, api, callout, empty, h, icon, isLatest, render, renderMd, startAction, toast } = ctx;

  function viewReport() {
    const root = h('div');
    if (!S.scan) { root.append(empty('还没有巡检记录。')); return root; }
    const seg = h('div', { class: 'segmented', role: 'group' });
    for (const [id, label] of [['report', '报告摘要'], ['evidence', '证据附录'], ['handoff', '交接说明'], ['handoff-json', '交接 JSON']]) {
      const b = h('button', { 'aria-pressed': S.ui.reportTab === id ? 'true' : 'false' }, label);
      b.addEventListener('click', () => { S.ui.reportTab = id; render(); });
      seg.append(b);
    }
    const copy = h('button', { class: 'btn' }, icon(I.copy), '复制全文');
    const exp = h('button', { class: 'btn', disabled: !isLatest() }, icon(I.doc), '导出四件套到 reports 文件夹');
    const openDir = h('button', { class: 'btn', disabled: !isLatest(), title: isLatest() ? '打开 reports 文件夹' : '切换回最新巡检后可打开' }, icon(I.open), '打开 reports 文件夹');
    exp.addEventListener('click', () => startAction('export.report', { scanId: S.scan.id }, '导出报告'));
    openDir.addEventListener('click', () => startAction('open.folder', { path: S.state.dirs.reports }, '打开 reports 文件夹'));
    root.append(h('div', { class: 'toolbar' }, seg, copy, exp, openDir));
    const holder = h('div', null, h('div', { class: 'skeleton' }, h('i'), h('i'), h('i'), h('i')));
    root.append(holder);
    const tab = S.ui.reportTab;
    const isJson = tab === 'handoff-json';
    const show = value => {
      const text = isJson ? JSON.stringify(value, null, 2) : value;
      holder.textContent = '';
      holder.append(isJson ? h('pre', { class: 'cmd' }, text) : renderMd(text));
      copy.onclick = async () => { try { await navigator.clipboard.writeText(text); toast('已复制到剪贴板。'); } catch (e) { toast(`复制失败：${e.message}`, 'error'); } };
    };
    // 缓存必须按巡检区分；只按 tab 缓存会让上一次巡检的正文出现在新巡检页面上。
    const cacheKey = `${S.scan.id}:${tab}`;
    const scanId = S.scan.id;
    if (S.ui.reportText[cacheKey]) show(S.ui.reportText[cacheKey]);
    else {
      const url = isJson ? `/api/scans/${scanId}/handoff.json` : `/api/scans/${scanId}/${tab}.md`;
      api(url).then(value => {
        if (!S.scan || S.scan.id !== scanId) return;
        S.ui.reportText[cacheKey] = value;
        if (S.route === 'report' && S.ui.reportTab === tab && S.scan.id === scanId) show(value);
      }).catch(e => {
        if (!S.scan || S.scan.id !== scanId) return;
        holder.textContent = '';
        holder.append(callout('danger', `读取失败：${e.message}`, I.fail));
      });
    }
    return root;
  }


  return { viewReport };
}
