'use strict';
// 多 Agent 巡检台前端：原生 JS，所有外部数据一律经 textContent 渲染，避免注入。
(() => {
  const TOKEN = document.querySelector('meta[name="cm-token"]').content;
  const $ = sel => document.querySelector(sel);

  // ---------- DOM 工具 ----------

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else if (k === 'dataset') Object.assign(el.dataset, v);
        else if (v === true) el.setAttribute(k, '');
        else el.setAttribute(k, String(v));
      }
    }
    append(el, children);
    return el;
  }
  function append(el, children) {
    for (const c of children.flat(Infinity)) {
      if (c == null || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }
  const icon = (cp, cls) => h('span', { class: 'icon' + (cls ? ' ' + cls : ''), 'aria-hidden': 'true' }, String.fromCodePoint(cp));
  const I = {
    home: 0xE80F, bulb: 0xE82F, drive: 0xEDA2, code: 0xE943, cmd: 0xE756, diag: 0xE9D9, folder: 0xE8B7,
    pie: 0xEB05, history: 0xE81C, doc: 0xE8A5, refresh: 0xE72C, ok: 0xE73E, fail: 0xE711, warn: 0xE7BA,
    info: 0xE946, shield: 0xEA18, copy: 0xE8C8, open: 0xE8A7,
    heart: 0xE95E, repair: 0xE90F,
  };

  // ---------- 格式化 ----------

  const GiB = 2 ** 30, MiB = 2 ** 20;
  const fmtNum = (n, d = 0) => n == null || Number.isNaN(Number(n)) ? '未知'
    : Number(n).toLocaleString('zh-CN', { minimumFractionDigits: d, maximumFractionDigits: d });
  function fmtBytes(b, lowerBound) {
    if (b == null || Number.isNaN(Number(b))) return '未知';
    const n = Number(b);
    let s;
    if (n >= GiB) s = `${fmtNum(n / GiB, 2)} GiB`;
    else if (n >= MiB) s = `${fmtNum(n / MiB, 2)} MiB`;
    else if (n >= 1024) s = `${fmtNum(n / 1024, 1)} KiB`;
    else s = `${n} B`;
    return lowerBound ? `至少 ${s}` : s;
  }
  const fmtPct = n => n == null ? '未知' : `${fmtNum(n, 1)}%`;
  // 与分析层 measureState 同口径：未完成或有拒绝时 0 字节是「未知」，有数字是「至少」
  function measureView(m, field = 'allocatedBytes') {
    if (!m) return { text: '未知', state: 'unknown' };
    if (m.exists === false) return { text: '不存在', state: 'missing' };
    const denied = Number(m.denied) > 0;
    const incomplete = m.complete === false;
    const b = m[field];
    if (b == null || ((incomplete || denied) && !Number(b))) return { text: denied ? '未知（无权读取）' : '未知（未完成）', state: 'unknown' };
    if (incomplete || denied) return { text: `至少 ${fmtBytes(b)}`, state: 'lower' };
    return { text: fmtBytes(b), state: 'known' };
  }
  function completenessChip(m) {
    const v = measureView(m);
    if (v.state === 'missing') return '';
    if (v.state === 'known') return h('span', { class: 'chip ok' }, '完整');
    const why = m.truncatedReason === 'time-budget' ? '超时' : m.truncatedReason === 'aborted' ? '已取消' : null;
    const parts = [why, Number(m.denied) > 0 ? `拒绝 ${m.denied} 处` : null].filter(Boolean).join('，');
    return h('span', { class: 'chip medium' }, `${v.state === 'lower' ? '下界' : '未知'}${parts ? `（${parts}）` : ''}`);
  }
  const totalText = (bytes, lower) => (bytes == null ? '未知' : `${lower ? '至少 ' : ''}${fmtBytes(bytes)}`);
  const itemBytes = i => (i.bytes == null ? (i.path ? '未知' : '') : `${i.lowerBound ? '至少 ' : ''}${fmtBytes(i.bytes)}`);
  const fmtTime = iso => {
    if (!iso) return '未知';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString('zh-CN', { hour12: false });
  };
  const fmtDur = ms => {
    if (ms == null) return '未知';
    const s = Math.round(ms / 1000);
    return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  };
  const SEV_LABEL = { high: '高', medium: '中', low: '低', info: '提示' };
  const SEV_ORDER = { high: 0, medium: 1, low: 2, info: 3 };
  const RISK_LABEL = { none: '无风险', low: '低风险', medium: '中风险', high: '高风险' };
  const STATUS_LABEL = {
    ok: '正常', partial: '部分完成', error: '失败', skipped: '未运行', broken: '失效', missing: '未找到',
    running: '运行中', succeeded: '成功', failed: '失败', cancelled: '已取消', 'verify-failed': '核验未通过', started: '执行中',
  };
  const chip = (text, cls) => h('span', { class: `chip ${cls || ''}` }, text);
  const sevChip = s => chip(SEV_LABEL[s] || s, s);
  const statusChip = s => chip(STATUS_LABEL[s] || s || '未知', s);

  // ---------- API ----------

  async function api(path, opts = {}) {
    const method = opts.method || 'GET';
    const init = { method, headers: { 'X-CM-Token': TOKEN } };
    if (method !== 'GET') {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body || {});
    }
    const res = await fetch(path, init);
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json() : await res.text();
    if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
    return data;
  }

  // ---------- 状态 ----------

  const S = {
    state: null, scan: null, latestId: null, viewingId: null,
    actions: [], actionMap: new Map(), history: [], fix: null, trend: [],
    route: 'overview', phases: null, tracked: null,
    ui: { gitFilter: 'all', gitQuery: '', reportTab: 'report', reportText: {}, expanded: new Set(), sort: {} },
  };

  const ROUTES = [
    { id: 'overview', title: '总览', short: '总览', icon: I.home },
    { id: 'next', title: '下一步建议', short: '建议', icon: I.bulb },
    { id: 'system', title: '系统与磁盘', short: '系统', icon: I.drive, section: 'system' },
    { id: 'devenv', title: '开发环境', short: '开发', icon: I.code, section: 'devenv' },
    { id: 'agents', title: 'Agent 入口', short: 'Agent', icon: I.cmd, section: 'agents' },
    { id: 'processes', title: '进程与启动项', short: '进程', icon: I.diag, section: 'processes' },
    { id: 'git', title: '项目与 Git', short: 'Git', icon: I.folder, section: 'git' },
    { id: 'space', title: '缓存与空间', short: '空间', icon: I.pie, section: 'space' },
    { id: 'health', title: '硬件健康', short: '健康', icon: I.heart, section: 'health' },
    { id: 'history', title: '执行记录', short: '记录', icon: I.history },
    { id: 'report', title: '报告与交接', short: '报告', icon: I.doc },
  ];

  const sec = name => (S.scan && !S.scan.loadError && S.scan.sections && S.scan.sections[name]) || null;
  const dat = name => (sec(name) && sec(name).data) || null;
  const analysis = () => (S.scan && S.scan.analysis && !S.scan.analysis.error ? S.scan.analysis : null);
  const isLatest = () => S.viewingId && S.viewingId === S.latestId;

  // ---------- 提示 ----------

  function toast(message, kind) {
    const el = h('div', { class: `toast ${kind || ''}` }, message);
    $('#toasts').append(el);
    setTimeout(() => el.remove(), kind === 'error' ? 8000 : 4500);
  }

  // ---------- 通用组件 ----------

  function sectionHead(title, aside) {
    return h('div', { class: 'section-head' }, h('h2', null, title), aside ? h('span', { class: 'aside' }, aside) : null);
  }

  function empty(text) { return h('div', { class: 'empty' }, text); }

  function callout(kind, text, ic) {
    return h('div', { class: `callout ${kind || ''}` }, icon(ic || I.info), h('div', null, text));
  }

  function kv(pairs) {
    const dl = h('dl', { class: 'kv' });
    for (const [k, v] of pairs) {
      if (v === undefined) continue;
      dl.append(h('dt', null, k), h('dd', null, v == null || v === '' ? '未知' : v));
    }
    return dl;
  }

  /**
   * cols: [{key, label, num, render(row), sort(row), cls}]；opts: {id, empty, expand(row), rowKey(row)}
   */
  function table(cols, rows, opts = {}) {
    const wrap = h('div', { class: 'table-wrap' + (opts.wrapClass ? ` ${opts.wrapClass}` : '') });
    const id = opts.id;
    const tableEl = h('table', { class: 'grid' });
    const draw = () => {
      tableEl.textContent = '';
      const sort = id ? S.ui.sort[id] : null;
      let list = rows.slice();
      if (sort) {
        const col = cols.find(c => c.key === sort.key);
        const val = col && (col.sort || (r => r[col.key]));
        if (val) {
          list.sort((a, b) => {
            const x = val(a), y = val(b);
            if (x == null && y == null) return 0;
            if (x == null) return 1;
            if (y == null) return -1;
            return (x < y ? -1 : x > y ? 1 : 0) * sort.dir;
          });
        }
      }
      const thead = h('thead', null, h('tr', null, cols.map(c => {
        const th = h('th', { class: `${c.num ? 'num' : ''} ${id && c.sortable !== false ? 'sortable' : ''}`, scope: 'col' }, c.label);
        if (sort && sort.key === c.key) th.append(sort.dir > 0 ? ' ↑' : ' ↓');
        if (id && c.sortable !== false) {
          const toggle = () => {
            const cur = S.ui.sort[id];
            S.ui.sort[id] = { key: c.key, dir: cur && cur.key === c.key ? -cur.dir : (c.num ? -1 : 1) };
            draw();
            const again = [...tableEl.querySelectorAll('th[data-key]')].find(x => x.dataset.key === c.key);
            if (again) again.focus();
          };
          th.tabIndex = 0;
          th.dataset.key = c.key;
          th.setAttribute('aria-sort', sort && sort.key === c.key ? (sort.dir > 0 ? 'ascending' : 'descending') : 'none');
          th.addEventListener('click', toggle);
          th.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
        }
        return th;
      })));
      const tbody = h('tbody');
      if (!list.length) {
        tbody.append(h('tr', null, h('td', { colspan: cols.length }, empty(opts.empty || '没有数据'))));
      }
      for (const row of list) {
        const key = opts.rowKey ? `${id}:${opts.rowKey(row)}` : null;
        const open = key && S.ui.expanded.has(key);
        const tr = h('tr', { class: opts.expand ? 'expandable' : null }, cols.map(c => {
          const v = c.render ? c.render(row) : row[c.key];
          return h('td', { class: `${c.num ? 'num' : ''} ${c.cls || ''}` }, v == null || v === '' ? '' : v);
        }));
        if (opts.expand && key) {
          tr.setAttribute('aria-expanded', open ? 'true' : 'false');
          tr.tabIndex = 0;
          tr.dataset.rowKey = key;
          const toggle = () => {
            if (S.ui.expanded.has(key)) S.ui.expanded.delete(key); else S.ui.expanded.add(key);
            draw();
            const again = [...tableEl.querySelectorAll('tr[data-row-key]')].find(x => x.dataset.rowKey === key);
            if (again) again.focus();
          };
          tr.addEventListener('click', e => { if (!e.target.closest('button, a, input')) toggle(); });
          tr.addEventListener('keydown', e => {
            if (e.target !== tr) return;
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
          });
        }
        tbody.append(tr);
        if (open) tbody.append(h('tr', { class: 'detail' }, h('td', { colspan: cols.length }, opts.expand(row))));
      }
      tableEl.append(thead, tbody);
    };
    draw();
    wrap.append(tableEl);
    return wrap;
  }

  function meter(pct) {
    const p = Math.max(0, Math.min(100, Number(pct) || 0));
    const cls = p < 15 ? 'bad' : p < 30 ? 'warn' : '';
    const bar = h('i');
    bar.style.width = `${p}%`; // CSP 禁止内联 style 属性，CSSOM 赋值不受限
    return h('span', { class: `meter ${cls}`, role: 'img', 'aria-label': `可用 ${fmtPct(p)}` }, bar);
  }

  function pathText(p) { return p ? h('span', { class: 'path' }, p) : h('span', { class: 'muted' }, '无'); }

  function sectionMeta(name) {
    const s = sec(name);
    if (!s) return callout('warn', '本次巡检没有这一部分的数据。', I.warn);
    const parts = [statusChip(s.status)];
    if (s.durationMs != null) parts.push(h('span', { class: 'muted small' }, `耗时 ${fmtDur(s.durationMs)}`));
    if (s.reusedFrom) parts.push(chip(`沿用巡检 ${s.reusedFrom}`, 'outline'));
    else if (s.freshness) parts.push(freshnessChip(s.freshness));
    const box = h('div', { class: 'section' }, h('div', { class: 'toolbar' }, parts));
    const limits = s.limits || [];
    const errors = s.errors || [];
    const evidence = s.evidence || [];
    if (limits.length || errors.length) {
      box.append(h('details', null,
        h('summary', { class: 'small muted' }, `覆盖限制 ${limits.length} 条，错误 ${errors.length} 条`),
        limits.length ? h('ul', { class: 'small sub' }, limits.map(l => h('li', null, l))) : null,
        errors.length ? h('ul', { class: 'small' }, errors.map(e => h('li', null, chip(e.step, 'high'), ' ', e.message))) : null));
    }
    if (evidence.length) {
      box.append(h('details', null,
        h('summary', { class: 'small muted' }, `证据 ${evidence.length} 条（命令、退出码、耗时）`),
        table([
          { key: 'label', label: '查询' },
          { key: 'command', label: '命令', render: r => r.command ? h('span', { class: 'mono' }, r.command) : '' },
          { key: 'exitCode', label: '退出码', num: true },
          { key: 'ms', label: '毫秒', num: true },
          { key: 'note', label: '备注', render: r => r.note ? h('span', { class: 'small sub' }, r.note) : '' },
        ], evidence)));
    }
    return box;
  }

  const FRESHNESS_LABEL = { measured: '本次实测', 'user-reuse': '整段沿用', 'volume-stable-reuse': '卷稳定沿用', mixed: '部分沿用' };
  function freshnessChip(value) {
    const tone = value === 'mixed' ? 'medium' : value === 'volume-stable-reuse' ? 'accent' : value === 'user-reuse' ? 'outline' : 'ok';
    return chip(FRESHNESS_LABEL[value] || value || '未知', tone);
  }

  // 各阶段页顶部：和总览同一套发现。高、中风险展开说明；只有低风险和提示时默认展开标题。
  function sectionBrief(sectionId) {
    const a = analysis();
    if (!a) return null;
    const findings = (a.findings || []).filter(f => f.section === sectionId)
      .slice().sort((x, y) => (SEV_ORDER[x.severity] ?? 9) - (SEV_ORDER[y.severity] ?? 9));
    const row = (f, withDetail) => h('li', { class: withDetail ? '' : 'compact' },
      sevChip(f.severity),
      h('div', null,
        h('div', { class: 'finding-title' }, f.title),
        withDetail && f.detail ? h('div', { class: 'finding-detail' }, f.detail) : null));
    if (!findings.length) return h('p', { class: 'muted small' }, '本节没有单独的发现。');
    const urgent = findings.filter(f => f.severity === 'high' || f.severity === 'medium');
    const rest = findings.filter(f => !urgent.includes(f));
    const box = h('div', { class: 'section' });
    if (urgent.length) {
      const list = h('ul', { class: 'findings' });
      for (const f of urgent) list.append(row(f, true));
      box.append(list);
    }
    if (rest.length) {
      const list = h('ul', { class: 'findings' });
      for (const f of rest) list.append(row(f, false));
      const attrs = { class: 'fold' };
      if (!urgent.length) attrs.open = true;
      box.append(h('details', attrs, h('summary', null, urgent.length ? `其余 ${rest.length} 条` : `本节 ${rest.length} 条`), list));
    }
    return box;
  }

  // ---------- Markdown（仅本工具自己生成的报告） ----------

  // 渲染侧只接受 http(s) 绝对链接，其余 scheme（file:、ms-settings: 等）一律按纯文本处理。
  // 不能只靠全局 click 兜底：中键（auxclick）、拖拽、右键复制链接都不走 click，
  // 在 Edge 应用窗口里一个 file:// 链接就能跳出工具视图。
  const safeHttpUrl = u => {
    const s = String(u || '');
    return /^https?:\/\//i.test(s) ? s : null;
  };

  function inlineMd(text) {
    const out = [];
    const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
    let last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) out.push(text.slice(last, m.index));
      const t = m[0];
      if (t.startsWith('**')) out.push(h('strong', null, t.slice(2, -2)));
      else if (t.startsWith('`')) out.push(h('code', null, t.slice(1, -1)));
      else {
        const lm = t.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
        const url = lm && safeHttpUrl(lm[2]);
        out.push(url ? h('a', { href: url, 'data-external': '1' }, lm[1]) : t);
      }
      last = m.index + t.length;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
  }

  function renderMd(src) {
    const root = h('div', { class: 'md' });
    const lines = String(src || '').replace(/\r/g, '').split('\n');
    let i = 0;
    let para = [];
    const flush = () => { if (para.length) { root.append(h('p', null, inlineMd(para.join(' ')))); para = []; } };
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { flush(); i++; continue; }
      let m;
      if ((m = line.match(/^(#{1,4})\s+(.*)$/))) { flush(); root.append(h(`h${m[1].length}`, null, inlineMd(m[2]))); i++; continue; }
      if (/^(-{3,}|\*{3,})\s*$/.test(line)) { flush(); root.append(h('hr')); i++; continue; }
      if (line.trim().startsWith('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
        flush();
        // 报告会把单元格里的竖线写成 \|，切分时保留
        const cells = l => l.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));
        const head = cells(line);
        i += 2;
        const body = [];
        while (i < lines.length && lines[i].trim().startsWith('|')) { body.push(cells(lines[i])); i++; }
        root.append(h('table', null,
          h('thead', null, h('tr', null, head.map(c => h('th', null, inlineMd(c))))),
          h('tbody', null, body.map(r => h('tr', null, r.map(c => h('td', null, inlineMd(c))))))));
        continue;
      }
      if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
        flush();
        const ordered = /^\s*\d+\./.test(line);
        const list = h(ordered ? 'ol' : 'ul');
        while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) {
          list.append(h('li', null, inlineMd(lines[i].replace(/^\s*([-*]|\d+\.)\s+/, ''))));
          i++;
        }
        root.append(list);
        continue;
      }
      if (line.startsWith('>')) {
        flush();
        const q = [];
        while (i < lines.length && lines[i].startsWith('>')) { q.push(lines[i].replace(/^>\s?/, '')); i++; }
        root.append(h('blockquote', null, inlineMd(q.join(' '))));
        continue;
      }
      para.push(line.trim());
      i++;
    }
    flush();
    return root;
  }

  // 外链不在应用窗口内跳转：交给动作层的白名单 open.url，未放行则复制。
  document.addEventListener('click', async e => {
    const a = e.target.closest('a[href]');
    if (!a) return;
    const href = a.getAttribute('href');
    if (href.startsWith('#/')) return;
    e.preventDefault();
    if (!/^https?:\/\//i.test(href)) return;
    try {
      const plan = await api('/api/actions/open.url/plan', { method: 'POST', body: { params: { url: href } } });
      if (plan.blocked) throw new Error('不在白名单');
      await runQuick(plan, '打开链接');
    } catch {
      try { await navigator.clipboard.writeText(href); toast('该链接不在放行名单，已复制到剪贴板。'); } catch { toast(href); }
    }
  });

  // ---------- 导航与顶栏 ----------

  function buildNav() {
    const nav = $('#nav');
    nav.textContent = '';
    ROUTES.forEach((r, i) => {
      nav.append(h('li', null, h('a', { href: `#/${r.id}`, id: `nav-${r.id}`, title: r.title },
        h('span', { class: 'nav-index', 'aria-hidden': 'true' }, String(i + 1).padStart(2, '0')),
        icon(r.icon),
        h('span', { class: 'nav-title' }, r.short || r.title),
        h('span', { class: 'badge', id: `badge-${r.id}`, hidden: true }))));
    });
  }

  function setBadge(id, n, neutral) {
    const el = $(`#badge-${id}`);
    if (!el) return;
    if (!n) { el.hidden = true; return; }
    el.hidden = false;
    el.textContent = String(n);
    el.className = `badge ${neutral ? 'neutral' : ''}`;
  }

  function updateChrome() {
    const route = ROUTES.find(r => r.id === S.route) || ROUTES[0];
    const routeIndex = String(ROUTES.findIndex(r => r.id === route.id) + 1).padStart(2, '0');
    $('#viewTitle').textContent = route.title;
    if ($('#viewKicker')) $('#viewKicker').textContent = `模块 ${routeIndex} / ${route.id.toUpperCase()}`;
    for (const r of ROUTES) {
      const a = $(`#nav-${r.id}`);
      if (!a) continue;
      if (r.id === S.route) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
    const meta = $('#scanMeta');
    meta.textContent = '';
    const metaChip = (label, value, tone) => h('span', { class: `meta-chip ${tone || ''}` },
      h('span', { class: 'meta-k' }, label), h('span', { class: 'meta-v' }, value));
    if (!S.scan) {
      meta.append(h('span', { class: 'meta-empty' }, '还没有巡检记录，点击「重新巡检」开始只读巡检。'));
    } else if (S.scan.loadError) {
      meta.append(metaChip('读取失败', `${S.scan.id || ''} ${S.scan.loadError}`, 'danger'));
    } else {
      const sections = Object.values(S.scan.sections || {});
      const okCount = sections.filter(s => s.status === 'ok').length;
      const reused = sections.filter(s => s.reusedFrom || ['volume-stable-reuse', 'mixed'].includes(s.freshness)).length;
      const chips = [
        metaChip('巡检', S.scan.id),
        metaChip('时间', fmtTime(S.scan.startedAt)),
        metaChip('耗时', fmtDur(S.scan.durationMs)),
        metaChip('阶段', `${okCount}/${sections.length}`, okCount === sections.length ? 'ok' : 'warn'),
        reused ? metaChip('沿用', `${reused} 个阶段含旧数据`, 'warn') : null,
        metaChip('视图', isLatest() ? '最新巡检' : '历史快照', isLatest() ? 'ok' : 'warn'),
      ].filter(Boolean);
      meta.append(...chips);
    }
    const banner = $('#olderBanner');
    if (S.scan && !isLatest()) {
      banner.hidden = false;
      banner.textContent = `正在查看历史巡检 ${S.viewingId}。动作只基于最新巡检 ${S.latestId} 生成计划，切换回最新巡检后才能执行。`;
    } else banner.hidden = true;

    const a = analysis();
    const next = a ? (a.suggestions || []).filter(s => s.recommended).length : 0;
    setBadge('next', next);
    setBadge('agents', a && a.counts ? a.counts.brokenEntries : 0);
    const git = dat('git');
    setBadge('git', git && git.summary ? git.summary.dirty : 0, true);
    setBadge('history', 0);
  }

  function fillRunSelect() {
    const sel = $('#runSelect');
    sel.textContent = '';
    const runs = (S.state && S.state.runs) || [];
    if (!runs.length) sel.append(h('option', { value: '' }, '暂无记录'));
    for (const r of runs) {
      sel.append(h('option', { value: r.id, selected: r.id === S.viewingId }, `${r.id}${r.id === S.latestId ? '（最新）' : ''}`));
    }
  }

  function buildPhasePicker() {
    const pop = $('#phasePopover');
    pop.textContent = '';
    const phases = (S.state && S.state.phases) || [];
    if (!S.phases) S.phases = new Set(phases.map(p => p.id));
    for (const p of phases) {
      const cb = h('input', { type: 'checkbox', checked: S.phases.has(p.id) });
      cb.addEventListener('change', () => {
        if (cb.checked) S.phases.add(p.id); else S.phases.delete(p.id);
        updatePhaseLabel();
      });
      pop.append(h('label', null, cb, p.title));
    }
    pop.append(h('div', { class: 'popover-foot' }, '未勾选的阶段沿用上一次巡检结果。space 的增量跳过要求本 tick 实测 system。全部只读。'));
    updatePhaseLabel();
  }
  function updatePhaseLabel() {
    const total = ((S.state && S.state.phases) || []).length;
    const n = S.phases ? S.phases.size : total;
    $('#phaseLabel').textContent = n === total ? '全部阶段' : `${n} 个阶段`;
    $('#scanBtn').disabled = n === 0;
  }

  function bindTopbar() {
    $('#phaseToggle').addEventListener('click', () => {
      const pop = $('#phasePopover');
      pop.hidden = !pop.hidden;
      $('#phaseToggle').setAttribute('aria-expanded', String(!pop.hidden));
    });
    document.addEventListener('click', e => {
      if (!e.target.closest('#phasePicker')) { $('#phasePopover').hidden = true; $('#phaseToggle').setAttribute('aria-expanded', 'false'); }
    });
    $('#scanBtn').addEventListener('click', () => startScan());
    $('#runSelect').addEventListener('change', async e => {
      if (e.target.value) { await loadScan(e.target.value); render(); }
    });
    $('#jobLogToggle').addEventListener('click', () => { const l = $('#jobLog'); l.hidden = !l.hidden; });
    $('#drawerClose').addEventListener('click', closeDrawer);
    $('#overlay').addEventListener('click', closeDrawer);
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') { if (!$('#drawer').hidden) closeDrawer(); $('#phasePopover').hidden = true; }
    });
  }

  // ---------- 数据加载 ----------

  async function refreshState() {
    S.state = await api('/api/state');
    S.latestId = S.state.latestScanId;
    if (!S.viewingId) S.viewingId = S.latestId;
    fillRunSelect();
    buildPhasePicker();
  }

  async function loadScan(id) {
    if (!id) { S.scan = null; return; }
    try {
      S.scan = await api(`/api/scans/${id}`);
      S.viewingId = id;
      S.ui.reportText = {};
    } catch (e) {
      toast(`读取巡检失败：${e.message}`, 'error');
    }
    fillRunSelect();
  }

  function normalizeList(x, key) {
    if (Array.isArray(x)) return x;
    if (x && Array.isArray(x[key])) return x[key];
    if (x && typeof x === 'object') return Object.values(x).filter(v => v && typeof v === 'object');
    return [];
  }

  async function refreshActions() {
    try {
      S.actions = normalizeList(await api('/api/actions'), 'actions');
      S.actionMap = new Map(S.actions.map(a => [a.id, a]));
    } catch (e) {
      S.actions = [];
      S.actionMap = new Map();
      console.warn('actions unavailable', e);
    }
  }

  async function refreshFix() {
    try { S.fix = await api('/api/fix'); } catch { S.fix = null; }
  }
  async function refreshTrend() {
    try { S.trend = normalizeList(await api('/api/history?limit=60'), 'history'); } catch { S.trend = []; }
  }

  async function refreshHistory() {
    try { S.history = normalizeList(await api('/api/executions'), 'executions'); } catch { S.history = []; }
  }

  let heartbeatFails = 0;
  function setDisconnected(on) {
    const b = $('#connBanner');
    if (b) b.hidden = !on;
    if (on) drawerBusy = false;
  }
  async function heartbeat() {
    try {
      await api('/api/heartbeat', { method: 'POST' });
      heartbeatFails = 0;
      setDisconnected(false);
    } catch {
      heartbeatFails += 1;
      if (heartbeatFails >= 2) setDisconnected(true);
    }
  }

  // ---------- 任务跟踪 ----------

  function trackJob(jobId, hooks = {}) {
    let since = 0;
    let failures = 0;
    const bar = $('#jobbar');
    const logEl = $('#jobLog');
    const showBar = !hooks.silent;
    if (showBar) {
      bar.hidden = false;
      logEl.textContent = '';
      $('#jobCancel').hidden = false;
      $('#scanBtn').disabled = true;
    }
    const tick = async () => {
      let job;
      try { job = await api(`/api/jobs/${jobId}?since=${since}`); failures = 0; } catch (e) {
        failures += 1;
        if (showBar) $('#jobPhase').textContent = `无法读取任务：${e.message}`;
        if (failures >= 15) {
          // 约 30 秒读不到任务：服务多半已退出。结束等待并如实提示，不让抽屉一直卡在「执行中」
          setDisconnected(true);
          if (showBar) updatePhaseLabel();
          if (hooks.onDone) await hooks.onDone({ id: jobId, status: 'failed', error: '与本地服务的连接已断开，任务结果未知；请重新打开巡检台后在执行记录里核对', result: null, lines: [] });
          return null;
        }
        return setTimeout(tick, 2000);
      }
      const fresh = job.lines || [];
      if (fresh.length) since = fresh[fresh.length - 1].n;
      if (showBar) {
        $('#jobTitle').textContent = job.title;
        const phaseText = job.status === 'running'
          ? (job.phaseTitle ? `${job.phaseTitle}${job.progressMessage ? `，${job.progressMessage}` : ''}` : '运行中')
          : (STATUS_LABEL[job.status] || job.status);
        $('#jobPhase').textContent = phaseText;
        for (const l of fresh) logEl.append(`${l.text}\n`);
        logEl.scrollTop = logEl.scrollHeight;
        const prog = $('#jobbar .progress');
        if (job.kind === 'scan' && job.phaseTotal) {
          prog.classList.remove('indeterminate');
          const base = job.phaseIndex / job.phaseTotal;
          const within = job.pct != null ? Number(job.pct) / 100 / job.phaseTotal : 0;
          $('#jobProgress').style.width = `${Math.round((job.status === 'running' ? base + within : 1) * 100)}%`;
        } else {
          prog.classList.toggle('indeterminate', job.status === 'running');
          $('#jobProgress').style.width = job.status === 'running' ? '' : '100%';
        }
        const cancel = $('#jobCancel');
        cancel.hidden = !(job.kind === 'scan' && job.status === 'running');
        cancel.onclick = async () => { try { await api(`/api/jobs/${jobId}/cancel`, { method: 'POST' }); } catch (e) { toast(e.message, 'error'); } };
      }
      if (hooks.onUpdate) hooks.onUpdate(job, fresh);
      if (job.status === 'running') return setTimeout(tick, 700);
      if (showBar) {
        updatePhaseLabel();
        setTimeout(() => { if (!S.tracked || S.tracked === jobId) bar.hidden = true; }, job.status === 'succeeded' ? 5000 : 15000);
      }
      if (hooks.onDone) await hooks.onDone(job);
      return null;
    };
    S.tracked = showBar ? jobId : S.tracked;
    tick();
  }

  async function startScan() {
    const all = ((S.state && S.state.phases) || []).map(p => p.id);
    const phases = S.phases && S.phases.size < all.length ? [...S.phases] : [];
    await scanPhases(phases);
  }

  async function scanPhases(phases, options = {}) {
    let res;
    try { res = await api('/api/scans', { method: 'POST', body: { phases, incremental: true, ...options } }); } catch (e) { return toast(e.message, 'error'); }
    trackJob(res.jobId, {
      onDone: async job => {
        if (job.status === 'succeeded') toast('巡检完成。'); else toast(`巡检${STATUS_LABEL[job.status] || job.status}：${job.error || ''}`, job.status === 'failed' ? 'error' : '');
        await refreshState();
        S.viewingId = S.latestId;
        await loadScan(S.latestId);
        await refreshActions();
        await refreshTrend();
        render();
      },
    });
  }

  // ---------- 抽屉 ----------

  let drawerBusy = false;
  let drawerOpener = null;
  function openDrawer(title, body) {
    if ($('#drawer').hidden) drawerOpener = document.activeElement;
    document.querySelector('.shell').inert = true;
    $('#drawerTitle').textContent = title;
    const b = $('#drawerBody');
    b.textContent = '';
    b.append(body);
    b.scrollTop = 0;
    $('#drawer').hidden = false;
    $('#overlay').hidden = false;
    $('#drawerClose').focus();
  }
  function closeDrawer() {
    if (drawerBusy) { toast('动作正在执行，结束后再关闭。'); return; }
    $('#drawer').hidden = true;
    $('#overlay').hidden = true;
    document.querySelector('.shell').inert = false;
    if (drawerOpener && document.contains(drawerOpener)) drawerOpener.focus();
    drawerOpener = null;
  }

  function requestElevatedReliability() {
    if (drawerBusy) return toast('有动作正在执行，结束后再操作。', 'error');
    if (!isLatest()) return toast('请先切换到最新巡检再发起采集。', 'error');
    const phrase = '采集磁盘可靠性计数';
    const input = h('input', { class: 'input', id: 'healthReliabilityConfirm', autocomplete: 'off', spellcheck: 'false' });
    const run = h('button', { class: 'btn primary', disabled: true }, '请求一次性提权');
    const body = h('div', null,
      callout('warn', '仅此新巡检在可靠性计数步骤调用仓库内的只读脚本。若当前不是管理员，Windows 会显示 UAC；取消不会改动设置。', I.shield),
      h('div', { class: 'confirm-box' },
        h('label', { class: 'field-label', for: 'healthReliabilityConfirm' }, `逐字输入「${phrase}」`),
        input,
        h('div', { class: 'toolbar' }, run)));
    input.addEventListener('input', () => { run.disabled = input.value !== phrase; });
    input.addEventListener('keydown', e => { if (e.key === 'Enter' && !run.disabled) run.click(); });
    run.addEventListener('click', () => {
      if (input.value !== phrase) return;
      run.disabled = true;
      input.disabled = true;
      closeDrawer();
      scanPhases(['health'], { incremental: false, elevatedReliability: true, confirmText: phrase });
    });
    openDrawer('采集磁盘可靠性计数', body);
    input.focus();
  }

  // ---------- 动作 ----------

  const QUICK = /^(launch|open|export|pane)\./;
  const RESCAN_HINT = [
    [/^entry\./, ['agents', 'devenv']],
    [/^(cache|build|codex|quarantine)\./, ['space']],
    [/^ai\./, ['agents']],
    [/^process\./, ['processes']],
    [/^tools\./, ['agents']],
  ];

  function actionButtonLabel(id) {
    if (/^(launch|open)\./.test(id)) return '打开';
    if (/^export\./.test(id)) return '导出';
    if (/^pane\./.test(id)) return '生成清单';
    return '生成计划';
  }

  async function startAction(actionId, params, label) {
    if (drawerBusy) return toast('有动作正在执行，结束后再操作。', 'error');
    if (!isLatest()) return toast('请先切换到最新巡检再执行动作。', 'error');
    let plan;
    try {
      plan = await api(`/api/actions/${actionId}/plan`, { method: 'POST', body: { params: params || {} } });
    } catch (e) {
      return toast(`生成计划失败：${e.message}`, 'error');
    }
    if (QUICK.test(actionId) && !plan.requiresConfirm && !plan.blocked) return runQuick(plan, label);
    showPlan(plan, label);
  }

  async function runQuick(plan, label) {
    if (drawerBusy) return toast('有动作正在执行，结束后再操作。', 'error');
    let res;
    try { res = await api(`/api/plans/${plan.planId}/execute`, { method: 'POST', body: { confirmText: '' } }); } catch (e) {
      return toast(`${label || plan.actionId} 失败：${e.message}`, 'error');
    }
    trackJob(res.jobId, {
      silent: true,
      onDone: async job => {
        const r = job.result || {};
        if (job.status === 'succeeded') toast(r.summary || `${label || plan.actionId} 已完成。`);
        else toast(`${label || plan.actionId} 失败：${job.error || r.summary || ''}`, 'error');
        await refreshHistory();
        if (S.route === 'history') render();
      },
    });
  }

  // open.* 这类动作服务端不做机器核验：verify 恒 ok:true、detail 明写「请在桌面确认」。
  // 这类断言不能画成绿色「已通过」：用灰色中性态渲染。识别以 detail 文案兜底，
  // 并预留 verifiable:false / blocking:false 字段位——服务端下发后自动走同一分支。
  function checkUnverifiable(c) {
    if (c.verifiable === false || c.blocking === false) return true;
    return /请在桌面确认/.test(String(c.detail || ''));
  }

  function checkList(checks) {
    if (!checks || !checks.length) return h('p', { class: 'muted small' }, '无');
    return h('ul', { class: 'checks' }, checks.map(c => {
      const neutral = c.ok && checkUnverifiable(c);
      return h('li', null,
        neutral ? icon(I.info, 'neutralc') : c.ok ? icon(I.ok, 'okc') : icon(c.blocking === false ? I.warn : I.fail, c.blocking === false ? 'warnc' : 'failc'),
        h('div', null, h('strong', null, c.name), neutral ? chip('未核验', 'outline') : null,
          c.blocking && !c.ok ? chip('阻断', 'high') : null,
          c.detail ? h('div', { class: 'small sub' }, c.detail) : null));
    }));
  }

  function showPlan(plan, label) {
    const def = S.actionMap.get(plan.actionId) || {};
    const body = h('div');
    body.append(h('p', null, plan.summary || def.title || plan.actionId));
    body.append(h('div', { class: 'chips' },
      chip(RISK_LABEL[def.risk] || def.risk || '风险未标注', def.risk === 'high' ? 'high' : def.risk === 'medium' ? 'medium' : 'low'),
      def.tier ? chip(`${def.tier} 级`, 'outline') : null,
      def.kind ? chip(def.kind, 'outline') : null,
      plan.expiresAt ? chip(`计划有效至 ${new Date(plan.expiresAt).toLocaleTimeString('zh-CN', { hour12: false })}`, 'outline') : null));

    if (plan.blocked) body.append(callout('danger', '有阻断项没有通过，不能执行。处理后重新生成计划。', I.fail));

    body.append(h('h4', null, '前置检查'), checkList(plan.prechecks));

    body.append(h('h4', null, '确切对象'));
    body.append((plan.targets || []).length ? table([
      { key: 'label', label: '对象', render: r => h('div', null, h('strong', null, r.label), r.path ? h('div', null, pathText(r.path)) : null,
        r.detail ? h('div', { class: 'small sub' }, r.detail) : null) },
      { key: 'bytes', label: '实际占用', num: true, render: r => r.bytes == null ? '' : fmtBytes(r.bytes) },
    ], plan.targets) : h('p', { class: 'muted small' }, '无文件对象'));

    body.append(h('h4', null, '将执行的命令'));
    if ((plan.commands || []).length) for (const c of plan.commands) body.append(h('pre', { class: 'cmd' }, c.display || [c.file, ...(c.args || [])].join(' ')));
    else body.append(h('p', { class: 'muted small' }, '不运行外部命令（仅改名或写入本工具目录）'));

    if ((plan.keep || []).length) body.append(h('h4', null, '明确保留'), h('ul', { class: 'plain' }, plan.keep.map(k => h('li', null, k))));
    if ((plan.impact || []).length) body.append(h('h4', null, '影响'), h('ul', { class: 'plain' }, plan.impact.map(k => h('li', null, k))));
    body.append(h('h4', null, '收益、备份与回滚'), kv([
      ['预计收益', plan.expectedGainBytes == null ? '不适用' : `${fmtBytes(plan.expectedGainBytes)}（账面数，不保证全部释放）`],
      ['备份/隔离', plan.backup || '无'],
      ['回滚方式', plan.rollback || '无'],
    ]));

    const footer = h('div', { class: 'drawer-foot' });
    const execBtn = h('button', { class: `btn ${def.risk === 'high' || def.risk === 'medium' ? 'danger' : 'primary'}` }, '执行');
    const regen = h('button', { class: 'btn' }, '重新生成计划');
    regen.addEventListener('click', () => startAction(plan.actionId, plan.params, label));
    let input = null;
    const err = h('div', { class: 'field-error', hidden: true });
    const update = () => {
      const expired = plan.expiresAt && Date.now() > Date.parse(plan.expiresAt);
      const phraseOk = !plan.requiresConfirm || (input && input.value === plan.confirmPhrase);
      execBtn.disabled = !!plan.blocked || expired || !phraseOk;
      if (expired) { err.hidden = false; err.textContent = '计划已过期，请重新生成。'; }
    };
    if (plan.requiresConfirm) {
      input = h('input', { class: 'input', id: 'confirmInput', autocomplete: 'off', spellcheck: 'false' });
      input.addEventListener('input', () => { err.hidden = true; update(); });
      input.addEventListener('keydown', e => { if (e.key === 'Enter' && !execBtn.disabled) execBtn.click(); });
      body.append(h('div', { class: 'confirm-box' },
        h('label', { class: 'field-label', for: 'confirmInput' }, '输入确认短语后才能执行'),
        h('div', { class: 'small sub' }, '请逐字输入：', h('span', { class: 'phrase' }, plan.confirmPhrase)),
        h('div', { class: 'field' }, input, err),
        h('div', { class: 'field-help' }, '执行前服务端会重新检查现场；对象有变化会拒绝执行。')));
    }
    const cancel = h('button', { class: 'btn' }, '取消');
    cancel.addEventListener('click', closeDrawer);
    footer.append(regen, cancel, execBtn);
    body.append(footer);
    const runArea = h('div');
    body.append(runArea);

    execBtn.addEventListener('click', async () => {
      execBtn.disabled = true;
      regen.disabled = true;
      cancel.disabled = true;
      let res;
      try {
        res = await api(`/api/plans/${plan.planId}/execute`, { method: 'POST', body: { confirmText: input ? input.value : '' } });
      } catch (e) {
        err.hidden = false;
        err.textContent = e.message;
        regen.disabled = false;
        cancel.disabled = false;
        return;
      }
      drawerBusy = true;
      const log = h('pre', { class: 'log' });
      const status = h('div', { class: 'toolbar' }, statusChip('running'), h('span', { class: 'muted small' }, '正在执行，请勿关闭窗口'));
      runArea.textContent = '';
      runArea.append(h('h4', null, '执行过程'), status, log);
      trackJob(res.jobId, {
        silent: true,
        onUpdate: (job, fresh) => { for (const l of fresh) log.append(`${l.text}\n`); log.scrollTop = log.scrollHeight; },
        onDone: async job => {
          drawerBusy = false;
          cancel.disabled = false;
          cancel.textContent = '关闭';
          status.textContent = '';
          const r = job.result || {};
          status.append(statusChip(r.status || job.status), h('span', { class: 'small' }, r.summary || job.error || ''));
          const verify = r.verify || r.verification;
          if (verify && verify.checks) runArea.append(h('h4', null, '执行后核验'), checkList(verify.checks));
          if (r.undo) runArea.append(callout('good', '这次执行记录了回滚信息，可在「执行记录」里回滚。', I.ok));
          const hint = RESCAN_HINT.find(([re]) => re.test(plan.actionId));
          if (hint) {
            const b = h('button', { class: 'btn' }, icon(I.refresh), `重新巡检：${hint[1].join('、')}`);
            b.addEventListener('click', () => { closeDrawer(); scanPhases(hint[1]); });
            runArea.append(h('div', { class: 'drawer-foot' }, b));
          }
          await refreshHistory();
          await refreshActions();
          if (S.route === 'history' || S.route === 'next') render();
        },
      });
    });
    update();
    openDrawer(label || def.title || plan.actionId, body);
    if (input) {
      input.focus({ preventScroll: true });
      $('#drawerBody').scrollTop = 0;
    }
  }

  function showRollback(rec) {
    const id6 = String(rec.id || rec.execId).slice(0, 6);
    const phrase = `回滚 ${id6}`;
    const input = h('input', { class: 'input', id: 'rbInput', autocomplete: 'off' });
    const btn = h('button', { class: 'btn danger', disabled: true }, '回滚');
    const err = h('div', { class: 'field-error', hidden: true });
    const area = h('div');
    input.addEventListener('input', () => { btn.disabled = input.value !== phrase; });
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      let res;
      try { res = await api(`/api/executions/${rec.id || rec.execId}/rollback`, { method: 'POST', body: { confirmText: input.value } }); } catch (e) {
        err.hidden = false; err.textContent = e.message; return;
      }
      drawerBusy = true;
      const log = h('pre', { class: 'log' });
      area.append(h('h4', null, '回滚过程'), log);
      trackJob(res.jobId, {
        silent: true,
        onUpdate: (job, fresh) => { for (const l of fresh) log.append(`${l.text}\n`); },
        onDone: async job => {
          drawerBusy = false;
          const r = job.result || {};
          area.append(h('div', { class: 'toolbar' }, statusChip(job.status), h('span', { class: 'small' }, r.summary || job.error || '')));
          await refreshHistory();
          if (S.route === 'history') render();
        },
      });
    });
    openDrawer(`回滚：${rec.title || rec.actionId}`, h('div', null,
      h('p', null, '把这次执行记录在案的改动恢复原状（例如把隔离改名的目录或包装器改回原名，或重新安装原版本）。'),
      rec.undo ? h('pre', { class: 'cmd' }, JSON.stringify(rec.undo, null, 2)) : null,
      h('div', { class: 'confirm-box' },
        h('label', { class: 'field-label', for: 'rbInput' }, '输入确认短语'),
        h('div', { class: 'small sub' }, '请逐字输入：', h('span', { class: 'phrase' }, phrase)),
        h('div', { class: 'field' }, input, err)),
      h('div', { class: 'drawer-foot' }, btn), area));
    input.focus();
  }

  // ---------- 修复状态文案 ----------

  const PB_STATUS = {
    planned: '待执行', succeeded: '成功', failed: '失败', 'verify-failed': '核验未通过', rejected: '被拒绝',
    'skipped-blocked': '跳过（阻断）', 'skipped-error': '跳过（计划失败）',
  };
  function deferredTable(list) {
    return table([
      { key: 'suggestionTitle', label: '建议' },
      { key: 'label', label: '动作', render: d => d.label || d.actionId },
      { key: 'risk', label: '风险', render: d => chip(RISK_LABEL[d.risk] || d.risk, d.risk === 'high' ? 'high' : d.risk === 'medium' ? 'medium' : 'low') },
      { key: 'why', label: '没有自动执行的原因', render: d => h('span', { class: 'small sub' }, d.why) },
      { key: 'advice', label: '默认建议', render: d => h('span', { class: 'small' }, d.advice || '') },
    ], list || [], { empty: '无' });
  }

  // ---------- 2.0：与上次相比 ----------

  const TREND_ROWS = [
    ['findings.high', '高风险发现', 'count', true], ['findings.medium', '中风险发现', 'count', true],
    ['dirtyRepos', '有改动的仓库', 'count', true], ['brokenEntries', '失效或重复入口', 'count', true],
    ['tierABytes', 'A 级清理候选', 'bytes', false], ['health.diskEventErrors', '近 7 天磁盘类错误', 'count', true],
    ['health.unhealthyDisks', '健康异常的物理盘', 'count', true], ['health.maxDiskTempC', '最高盘温 °C', 'count', true],
  ];
  const pickPath = (o, k) => k.split('.').reduce((v, x) => (v == null ? null : v[x]), o);

  function trendPanel() {
    const list = S.trend || [];
    if (!S.scan || !list.length) return null;
    const cur = list.find(e => e.id === S.scan.id);
    if (!cur) return null;
    const older = list.filter(e => String(e.id) < String(cur.id));
    const prev = older[older.length - 1];
    if (!prev) return h('div', { class: 'section' }, sectionHead('与上次相比'), h('p', { class: 'muted small' }, '这是第一条历史记录，下次巡检后会显示变化。'));
    const rows = [];
    for (const [k, label, unit, upIsBad] of TREND_ROWS) {
      const b = pickPath(prev, k), v = pickPath(cur, k);
      if (typeof b !== 'number' || typeof v !== 'number' || b === v) continue;
      rows.push({ label, before: unit === 'bytes' ? fmtBytes(b) : fmtNum(b), after: unit === 'bytes' ? fmtBytes(v) : fmtNum(v), worse: upIsBad ? v > b : null, delta: v - b, unit });
    }
    const pv = new Map((prev.volumes || []).map(x => [x.letter, x.freeBytes]));
    for (const vol of cur.volumes || []) {
      const b = pv.get(vol.letter);
      if (typeof b !== 'number' || typeof vol.freeBytes !== 'number' || Math.abs(vol.freeBytes - b) < GiB) continue;
      rows.push({ label: `${vol.letter} 可用空间`, before: fmtBytes(b), after: fmtBytes(vol.freeBytes), worse: vol.freeBytes < b, delta: vol.freeBytes - b, unit: 'bytes' });
    }
    const body = rows.length ? table([
      { key: 'label', label: '指标' },
      { key: 'before', label: `上次（${prev.id}）`, num: true },
      { key: 'after', label: '本次', num: true },
      { key: 'delta', label: '变化', num: true, render: r => chip(`${r.delta > 0 ? '+' : '-'}${r.unit === 'bytes' ? fmtBytes(Math.abs(r.delta)) : fmtNum(Math.abs(r.delta))}`, r.worse == null ? 'outline' : r.worse ? 'medium' : 'ok') },
    ], rows) : h('p', { class: 'muted small' }, `与上次（${prev.id}）相比，关键指标没有变化。`);
    return h('div', { class: 'section' }, sectionHead('与上次相比', '来自 runs/history.jsonl；命令行 node src/cli.js trend'), body);
  }

  // ---------- 2.0：一键修复 ----------

  const LEVEL_CHIP = { safe: 'ok', standard: 'medium', aggressive: 'high', manual: 'outline' };
  const FIX_STATUS = { ...PB_STATUS, healed: '已自愈回滚', 'heal-failed': '自动回滚失败', 'skipped-aborted': '未执行（本批已停止）' };
  const fixChip = st => chip(FIX_STATUS[st] || st, st === 'succeeded' ? 'ok' : /failed|rejected/.test(st) ? 'high' : /healed|skipped/.test(st) ? 'medium' : 'outline');

  function fixItemsTable(items) {
    return table([
      { key: 'label', label: '修复项', render: x => h('div', null, h('strong', null, x.label || x.actionId), h('div', { class: 'mono muted' }, x.actionId)) },
      { key: 'level', label: '级别 / 风险', render: x => h('div', null, chip((S.fix && (S.fix.levels.find(l => l.id === x.level) || {}).title) || x.level, LEVEL_CHIP[x.level]), ' ', chip(RISK_LABEL[x.risk] || x.risk, x.risk === 'medium' ? 'medium' : 'low'), h('div', { class: 'small sub' }, x.levelWhy || '')) },
      { key: 'targets', label: '对象', render: x => h('div', null, (x.targets || []).map(t => h('div', { class: 'path' }, t))) },
      { key: 'rollbackHow', label: '回滚方式', render: x => h('span', { class: 'small' }, x.rollbackHow || '') },
      { key: 'status', label: '状态', render: x => h('div', null, fixChip(x.status),
        (x.failedChecks || []).length ? h('div', { class: 'small sub' }, x.failedChecks.join('；')) : null,
        x.resultSummary ? h('div', { class: 'small sub' }, x.resultSummary) : null,
        x.rescan ? h('div', { class: 'small sub' }, x.rescan.ok ? `复扫核验通过（${x.rescan.scanId}）` : `复扫：${(x.rescan.regressions || []).map(r => r.title).join('、') || '未完成'}`) : null,
        x.healed ? h('div', { class: 'small sub' }, `自愈：${x.healed.reason} → ${x.healed.rolledBack ? '已回滚' : x.healed.summary || '未回滚'}`) : null) },
      { key: 'execId', label: '执行 ID', render: x => x.execId ? h('span', { class: 'mono' }, x.execId) : '' },
    ], items || [], { empty: '这个级别现场没有可自动修复的项目' });
  }

  function runFixJob(payload, area, onFinish) {
    const log = h('pre', { class: 'log' });
    const status = h('div', { class: 'toolbar' }, statusChip('running'), h('span', { class: 'muted small' }, payload.dryRun ? '正在只读复扫并生成计划' : '正在逐项执行、复扫核验，请勿关闭窗口'));
    area.textContent = '';
    area.append(status, log);
    drawerBusy = true;
    api('/api/fix/run', { method: 'POST', body: payload }).then(res => {
      trackJob(res.jobId, {
        silent: true,
        onUpdate: (job, fresh) => { for (const l of fresh) log.append(`${l.text}\n`); log.scrollTop = log.scrollHeight; },
        onDone: async job => {
          drawerBusy = false;
          status.textContent = '';
          status.append(statusChip(job.status), h('span', { class: 'small' }, job.error || ''));
          await onFinish(job.result, job);
        },
      });
    }).catch(e => {
      drawerBusy = false;
      status.textContent = '';
      status.append(statusChip('failed'), h('span', { class: 'small' }, e.message));
    });
  }

  function showFix(level) {
    if (drawerBusy) return toast('有动作正在执行，结束后再操作。', 'error');
    const lv = (S.fix.levels || []).find(l => l.id === level);
    const body = h('div');
    body.append(h('p', null, lv.summary));
    body.append(callout('', '预演只读：复扫开发环境、Agent 入口与 Git，按现场为每个修复项生成计划，不改动任何东西。执行时每一项仍会重新核对现场指纹、过保护闸门、取互斥锁；执行后立即复扫核验，核验失败或出现意外新发现就自动回滚这一项。卸载、安装、清理缓存、永久删除、改注册表/PATH 在任何级别都不会自动执行。', I.shield));
    const area = h('div');
    body.append(area);
    openDrawer(`一键修复：${lv.title}级`, body);
    runFixJob({ level, dryRun: true }, area, async res => {
      if (!res) return;
      const runnable = (res.items || []).filter(x => !x.blocked && !x.error);
      const scanLabel = res.beforeScanPersisted === false ? `临时复扫 ${res.beforeScanId}（未保存）` : `巡检 ${res.beforeScanId}`;
      area.append(h('h4', null, `将自动修复（${runnable.length} 项，基于${scanLabel}）`), fixItemsTable(res.items));
      area.append(h('h4', null, `需要你逐项决定（${(res.deferred || []).length} 项，不会自动执行）`), deferredTable(res.deferred));
      await refreshState();
      S.viewingId = S.latestId;
      await loadScan(S.latestId);
      await refreshTrend();
      if (!runnable.length || !lv.confirmPhrase) { area.append(callout('good', '这个级别现场没有需要自动修复的项目。', I.ok)); return; }
      const input = h('input', { class: 'input', id: 'fixConfirm', autocomplete: 'off', spellcheck: 'false' });
      const run = h('button', { class: 'btn primary', disabled: true }, '执行修复');
      input.addEventListener('input', () => { run.disabled = input.value !== lv.confirmPhrase; });
      input.addEventListener('keydown', e => { if (e.key === 'Enter' && !run.disabled) run.click(); });
      const result = h('div');
      run.addEventListener('click', () => {
        run.disabled = true;
        input.disabled = true;
        const expect = runnable.map(x => ({ actionId: x.actionId, params: x.params }));
        runFixJob({ level, dryRun: false, confirmText: input.value, expect }, result, async out => {
          if (out) {
            result.append(h('h4', null, '修复结果'), fixItemsTable(out.items));
            if (out.aborted) result.append(callout('danger', out.aborted, I.fail));
            const healed = (out.items || []).filter(x => x.status === 'healed');
            if (healed.length) result.append(callout('warn', `已自愈回滚 ${healed.length} 项：${healed.map(x => `${x.label || x.actionId}（${x.healed.reason}）`).join('；')}`, I.warn));
            if (out.reportPath) result.append(h('p', { class: 'small sub' }, '修复报告：', h('span', { class: 'path' }, out.reportPath)));
          }
          await refreshState();
          S.viewingId = S.latestId;
          await loadScan(S.latestId);
          await refreshActions();
          await refreshHistory();
          await refreshTrend();
          render();
        });
      });
      area.append(h('div', { class: 'confirm-box' },
        h('label', { class: 'field-label', for: 'fixConfirm' }, '确认后一次执行上面的修复项（每项执行后自动复扫核验，失败自动回滚）'),
        h('div', { class: 'small sub' }, '请逐字输入：', h('span', { class: 'phrase' }, lv.confirmPhrase)),
        h('div', { class: 'field' }, input),
        h('div', { class: 'drawer-foot' }, run)), result);
      input.focus();
    });
  }

  function fixPanel() {
    if (!S.fix || !(S.fix.levels || []).length) return null;
    const levels = S.fix.levels.filter(l => l.id !== 'off');
    const cards = h('div', { class: 'fix-levels' }, levels.map((l, i) => {
      const btn = h('button', { class: `btn ${l.id === S.fix.defaultLevel ? 'primary' : ''} small`, disabled: !isLatest() }, icon(I.repair), '预演');
      btn.addEventListener('click', () => showFix(l.id));
      return h('div', { class: `fix-level ${l.id === S.fix.defaultLevel ? 'recommended' : ''}` },
        h('div', { class: 'fix-level-top' },
          h('span', { class: 'fix-level-num' }, String(i + 1).padStart(2, '0')),
          h('div', null,
            h('div', { class: 'fix-level-name' }, `${l.title}级`, l.id === S.fix.defaultLevel ? chip('默认', 'outline') : null),
            h('div', { class: 'fix-level-id' }, `LEVEL / ${String(l.id).toUpperCase()}`))),
        h('p', { class: 'fix-level-summary' }, l.summary),
        h('div', { class: 'fix-level-foot' }, h('span', { class: 'micro-label' }, l.id === S.fix.defaultLevel ? '当前默认' : '可切换'), btn));
    }));
    const policy = h('details', null, h('summary', { class: 'small muted' }, '分级表：每个动作属于哪个级别、为什么、怎么回滚'),
      table([
        { key: 'title', label: '动作', render: r => h('div', null, r.title, h('div', { class: 'mono muted' }, r.actionId)) },
        { key: 'level', label: '级别', render: r => chip(r.levelTitle, LEVEL_CHIP[r.level]) },
        { key: 'why', label: '理由', render: r => h('span', { class: 'small' }, r.why) },
        { key: 'rollback', label: '回滚方式', render: r => h('span', { class: 'small' }, r.rollback) },
      ], S.fix.policy || []));
    return h('div', { class: 'section' }, sectionHead('一键修复', `默认级别：${(S.fix.levels.find(l => l.id === S.fix.defaultLevel) || {}).title || S.fix.defaultLevel}（config.autoFix.level）`),
      cards, policy);
  }

  // ---------- 视图：硬件健康 ----------

  function viewHealth() {
    const root = h('div', null, sectionMeta('health'));
    const d = dat('health');
    if (!d) return root;
    const brief = sectionBrief('health');
    if (brief) root.append(brief);
    if (d.isAdmin === false) {
      const attempt = d.elevatedReliability;
      const button = h('button', { class: 'btn primary small', disabled: !isLatest() || drawerBusy }, '采集可靠性计数');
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

  // ---------- 视图：总览 ----------

  function viewOverview() {
    const a = analysis();
    const root = h('div');
    if (!S.scan) {
      root.append(h('div', { class: 'empty-state' },
        h('div', { class: 'empty-mark' }, icon(I.diag)),
        h('h2', null, '还没有巡检记录'),
        h('p', null, '点击右上角「重新巡检」开始一次完整的只读巡检。'),
        h('p', { class: 'muted small' }, '巡检只读取系统信息、安装登记、版本、进程资源、项目 Git 状态与文件元数据；不安装、不删除、不停止进程、不改 Git 状态，也不读取凭据或会话内容。')));
      return root;
    }
    if (!a) {
      root.append(callout('danger', `分析层出错：${(S.scan.analysis && S.scan.analysis.error) || '无分析结果'}`, I.fail));
    } else if (a.headline) {
      root.append(h('div', { class: 'headline' }, a.headline));
    }

    const sys = dat('system');
    const git = dat('git');
    const counts = (a && a.counts) || {};
    const vols = (sys && sys.volumes) || [];
    const tight = vols.slice().sort((x, y) => (x.freePct ?? 101) - (y.freePct ?? 101))[0];
    const kpis = h('div', { class: 'kpis' });
    let kpiIndex = 0;
    const kpi = (label, value, sub, alert) => {
      const n = String(++kpiIndex).padStart(2, '0');
      kpis.append(h('div', { class: `kpi ${alert ? 'alert' : ''}` },
        h('div', { class: 'kpi-top' }, h('span', { class: 'kpi-label' }, label), h('span', { class: 'kpi-index' }, n)),
        h('div', { class: 'kpi-value' }, value), sub ? h('div', { class: 'kpi-sub' }, sub) : null));
    };
    if (git && git.summary) kpi('有未提交工作的仓库', `${fmtNum(git.summary.dirty)} / ${fmtNum(git.summary.total)}`, `附加 Worktree 有改动 ${fmtNum(git.summary.linkedDirty)} 个`, git.summary.dirty > 0);
    kpi('失效或重复入口', fmtNum(counts.brokenEntries ?? 0), '入口治理优先于清理', (counts.brokenEntries || 0) > 0);
    kpi('A 级清理候选', totalText(counts.tierABytes, counts.tierALowerBound), '需确认，不等于已可回收');
    if (tight) kpi('最紧张的卷', `${tight.letter} ${fmtBytes(tight.freeBytes)}`, `可用 ${fmtPct(tight.freePct)}`);
    if (sys && sys.memory) kpi('可用内存', fmtBytes(sys.memory.freeBytes), `共 ${fmtBytes(sys.memory.totalBytes)}，单次快照`);
    root.append(kpis);

    const main = h('div', { class: 'overview-main' });
    const side = h('div', { class: 'overview-side' });

    const briefText = s => {
      const t = String(s || '').replace(/\s+/g, ' ').trim();
      if (t.length <= 140) return t;
      const i = t.indexOf('。');
      return i > 20 && i < 160 ? t.slice(0, i + 1) : `${t.slice(0, 140)}…`;
    };
    const findingRow = (f, withDetail) => {
      const route = ROUTES.find(r => r.section === f.section);
      return h('li', { class: withDetail ? '' : 'compact' },
        sevChip(f.severity),
        h('div', null,
          h('div', { class: 'finding-title' }, f.title),
          withDetail && f.detail ? h('div', { class: 'finding-detail' }, f.detail) : null),
        route ? h('a', { class: 'small', href: `#/${route.id}` }, route.title) : h('span'));
    };
    if (a) {
      const rec = (a.suggestions || []).filter(s => s.recommended);
      const doList = h('ul', { class: 'brief' });
      for (const s of rec) {
        doList.append(h('li', null,
          h('a', { href: '#/next' }, s.title),
          h('span', { class: 'sub' }, briefText(s.summary))));
      }
      main.append(h('div', { class: 'section' }, sectionHead('先做', rec.length ? h('a', { class: 'small', href: '#/next' }, '去处理') : null),
        rec.length ? doList : empty('这次没有建议先做的动作。')));

      const findings = (a.findings || []).slice().sort((x, y) => (SEV_ORDER[x.severity] ?? 9) - (SEV_ORDER[y.severity] ?? 9));
      const urgent = findings.filter(f => f.severity === 'high' || f.severity === 'medium');
      const rest = findings.filter(f => f.severity !== 'high' && f.severity !== 'medium');
      const urgentList = h('ul', { class: 'findings' });
      for (const f of urgent) urgentList.append(findingRow(f, true));
      main.append(h('div', { class: 'section' }, sectionHead('先看', urgent.length ? `${urgent.length} 条高、中风险` : '没有高、中风险'),
        urgent.length ? urgentList : empty('没有需要马上处理的高、中风险发现。明细在各阶段页和报告里。')));
      if (rest.length) {
        const low = rest.filter(f => f.severity === 'low').length;
        const info = rest.length - low;
        const restList = h('ul', { class: 'findings' });
        for (const f of rest) restList.append(findingRow(f, false));
        main.append(h('details', { class: 'fold' },
          h('summary', null, `其余 ${rest.length} 条（低 ${low}、提示 ${info}）`),
          restList));
      }
    }

    const phaseRows = ((S.state && S.state.phases) || []).map(p => ({ ...p, s: sec(p.id) }));
    const reusedN = phaseRows.filter(r => r.s && (r.s.reusedFrom || ['volume-stable-reuse', 'mixed'].includes(r.s.freshness))).length;
    const trend = trendPanel();
    if (trend) side.append(trend);
    side.append(h('div', { class: 'section side-panel' },
      sectionHead('采集状态', `${phaseRows.length} 个阶段`),
      h('details', { class: 'fold phase-fold' },
        h('summary', null, reusedN ? `${reusedN} 个阶段沿用上次，展开明细` : '全部阶段本次实测，展开明细'),
        table([
          { key: 'title', label: '阶段', render: r => h('a', { href: `#/${(ROUTES.find(x => x.section === r.id) || {}).id || 'overview'}` }, r.title) },
          { key: 'status', label: '状态', render: r => r.s ? statusChip(r.s.status) : chip('无数据') },
          { key: 'dur', label: '耗时', num: true, render: r => r.s ? fmtDur(r.s.durationMs) : '' },
          { key: 'freshness', label: '新鲜度', render: r => r.s ? freshnessChip(r.s.freshness || (r.s.reusedFrom ? 'user-reuse' : 'measured')) : '' },
          { key: 'reused', label: '来源', render: r => r.s && r.s.reusedFrom ? `沿用 ${r.s.reusedFrom}` : '本次巡检' },
          { key: 'limits', label: '覆盖限制', num: true, render: r => r.s ? String((r.s.limits || []).length) : '' },
          { key: 'errors', label: '错误', num: true, render: r => r.s ? String((r.s.errors || []).length) : '' },
        ], phaseRows))));
    root.append(h('div', { class: 'overview-grid' }, main, side));
    return root;
  }

  // ---------- 视图：下一步建议 ----------

  function viewNext() {
    const a = analysis();
    const root = h('div');
    root.append(callout('', '每个动作都先生成计划：只读重查现场，列出确切对象、命令、保留项和回滚方式。需要确认的动作必须逐字输入确认短语；执行前服务端会再核对一次现场。', I.shield));
    if (!a) { root.append(empty('没有可用的分析结果，请先完成一次巡检。')); return root; }
    root.append(fixPanel());
    const suggestionBox = s => {
      const box = h('div', { class: `suggestion ${s.recommended ? 'recommended' : ''}` });
      box.append(h('div', { class: 'suggestion-head' },
        h('span', { class: 'letter', 'aria-hidden': 'true' }, s.letter || String(s.order ?? '')),
        h('h3', null, s.title),
        s.recommended ? chip('建议先做', 'accent') : chip('暂缓', 'outline'),
        chip(RISK_LABEL[s.risk] || s.risk || '', s.risk === 'high' ? 'high' : s.risk === 'medium' ? 'medium' : 'low')));
      const body = h('div', { class: 'suggestion-body' }, h('p', { class: 'sub' }, s.summary));
      if (s.rationale) body.append(h('details', null, h('summary', null, '依据'), h('p', null, s.rationale)));
      box.append(body);
      const acts = h('div', { class: 'actions-list' });
      for (const act of s.actions || []) {
        const def = S.actionMap.get(act.actionId) || {};
        const available = act.available !== false && (def.available == null || def.available === true || (def.available && def.available.ok !== false));
        const lowRisk = !def.risk || def.risk === 'none' || def.risk === 'low';
        const btn = h('button', { class: `btn ${s.recommended && available && lowRisk ? 'primary' : ''} small`, disabled: !available || !isLatest() }, actionButtonLabel(act.actionId));
        btn.addEventListener('click', () => startAction(act.actionId, act.params, act.label));
        acts.append(h('div', { class: 'action-row' },
          h('div', null,
            h('div', { class: 'action-label' }, act.label || def.title || act.actionId),
            h('div', { class: 'action-meta' },
              h('span', { class: 'mono' }, act.actionId),
              def.risk ? chip(RISK_LABEL[def.risk] || def.risk, def.risk === 'high' ? 'high' : def.risk === 'medium' ? 'medium' : 'low') : null,
              def.tier ? chip(`${def.tier} 级`, 'outline') : null,
              !available ? h('span', null, `不可用：${act.reason || (def.available && def.available.reason) || '前置条件不满足'}`) : (act.reason ? h('span', null, act.reason) : null))),
          btn));
      }
      if (!(s.actions || []).length) acts.append(h('div', { class: 'action-row' }, h('span', { class: 'muted small' }, '没有可执行的动作'), h('span')));
      box.append(acts);
      return box;
    };
    const list = (a.suggestions || []).slice().sort((x, y) => (x.order ?? 99) - (y.order ?? 99));
    const now = list.filter(s => s.recommended);
    const later = list.filter(s => !s.recommended);
    for (const s of now) root.append(suggestionBox(s));
    if (later.length) {
      const fold = h('details', { class: 'fold' }, h('summary', null, `暂缓 ${later.length} 项`));
      for (const s of later) fold.append(suggestionBox(s));
      root.append(fold);
    }
    if (a.keep && a.keep.length) {
      const n = a.keep.reduce((s, k) => s + (k.items || []).length, 0);
      root.append(h('details', { class: 'fold' }, h('summary', null, `默认不动（${n} 条）`),
        h('div', { class: 'panel panel-pad' }, a.keep.map(k => h('div', null, h('strong', null, k.title),
          h('ul', { class: 'small sub' }, (k.items || []).map(i => h('li', null, i))))))));
    }
    return root;
  }

  // ---------- 视图：系统 ----------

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

  // ---------- 视图：开发环境 ----------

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

  // ---------- 视图：Agent ----------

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
      { key: 'status', label: '状态', render: r => statusChip(r.status) },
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
            const btn = h('button', { class: 'btn small', disabled: !isLatest() || drawerBusy }, '隔离旧版本');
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

  // ---------- 视图：进程 ----------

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
        const btn = h('button', { class: `btn small ${cls || ''}`, disabled: !isLatest() || drawerBusy }, label);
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
    const taskStateCell = state => {
      if (state === 'Disabled') return chip('已禁用', 'low');
      if (state === 'Ready') return chip('就绪', 'ok');
      if (state === 'Running') return chip('运行中', 'accent');
      if (state === 'Queued') return chip('排队', 'outline');
      return h('span', { class: 'muted' }, state ? `状态 ${state}` : '状态未知');
    };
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

  // ---------- 视图：Git ----------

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
    kpi('有改动或未跟踪', fmtNum(s.dirty), hiddenDirty
      ? `明细 ${trackedN} 个有已跟踪改动，${onlyN} 个仅未跟踪`
      : `已跟踪改动 ${trackedN}，仅未跟踪 ${onlyN}`, s.dirty > 0);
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
      if (S.ui.gitFilter === 'clean' && r.dirty) return false;
      return !q || String(r.path).toLowerCase().includes(q);
    });
    if (!S.ui.sort.repos) S.ui.sort.repos = { key: 'trackedChanges', dir: -1 };
    root.append(h('div', { class: 'section' }, sectionHead('仓库', `显示 ${repos.length} 个`), table([
      { key: 'path', label: '工作副本', render: r => h('div', null, pathText(r.path), h('div', { class: 'chips' },
        r.dirty && typeof r.trackedChanges === 'number' && r.trackedChanges > 0 ? chip('已跟踪改动', 'medium') : null,
        r.dirty && r.trackedChanges === 0 && typeof r.untrackedEntries === 'number' && r.untrackedEntries > 0 ? chip('仅未跟踪', 'outline') : null,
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

  // ---------- 视图：空间 ----------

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

  // ---------- 视图：执行记录 ----------

  function viewHistory() {
    const root = h('div');
    root.append(callout('', '每次执行都留有完整记录（计划快照、日志、核验结果）。隔离类动作可回滚；隔离目录观察无误后，才能在这里单独申请永久删除。'));
    const list = (S.history || []).slice().sort((x, y) => String(y.startedAt || '').localeCompare(String(x.startedAt || '')));
    // 注意：这不是权威定义。真源是服务端 src/actions/catalog.js 的 PURGEABLE。
    // 这里只是前端过渡期的镜像副本：服务端新增隔离动作而未同步本集合时，
    // 「永久删除」入口会缺失。待协调方案：/api/actions 元数据下发 purgeable:true 后删除本常量。
    // 真源是动作目录里的 PURGEABLE，经 /api/actions 的 purgeable 字段下发；元数据还没加载时退回这份兜底清单。
    const FALLBACK_QUAR = new Set(['build.quarantine', 'codex.quarantine-old']);
    const canPurge = id => {
      const a = S.actionMap && S.actionMap.get ? S.actionMap.get(id) : null;
      return a && typeof a.purgeable === 'boolean' ? a.purgeable : FALLBACK_QUAR.has(id);
    };
    root.append(table([
      { key: 'startedAt', label: '时间', render: r => fmtTime(r.startedAt) },
      { key: 'actionId', label: '动作', render: r => h('div', null, h('strong', null, r.title || r.actionId), h('div', { class: 'mono muted' }, r.actionId)) },
      { key: 'status', label: '状态', render: r => h('div', { class: 'chips' }, statusChip(r.status), r.rolledBack || (r.rollback && r.rollback.ok) ? chip('已回滚', 'outline') : null, r.purged ? chip('已永久删除', 'outline') : null) },
      { key: 'summary', label: '摘要', render: r => h('span', { class: 'small sub' }, r.summary || r.error || '') },
      { key: 'ops', label: '', sortable: false, render: r => {
        const box = h('div', { class: 'chips' });
        const done = r.rolledBack || (r.rollback && r.rollback.ok);
        // 半途失败的隔离也记录了 undo，必须能恢复
        if (r.undo && ['succeeded', 'verify-failed', 'failed'].includes(r.status) && !done && !r.purged) {
          const b = h('button', { class: 'btn small' }, '回滚');
          b.addEventListener('click', () => showRollback(r));
          box.append(b);
        }
        if (canPurge(r.actionId) && r.status === 'succeeded' && !done && !r.purged) {
          const b = h('button', { class: 'btn danger small' }, '永久删除隔离目录');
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

  // ---------- 视图：报告 ----------

  function viewReport() {
    const root = h('div');
    if (!S.scan) { root.append(empty('还没有巡检记录。')); return root; }
    const seg = h('div', { class: 'segmented', role: 'group' });
    for (const [id, label] of [['report', '巡检报告'], ['handoff', '交接说明']]) {
      const b = h('button', { 'aria-pressed': S.ui.reportTab === id ? 'true' : 'false' }, label);
      b.addEventListener('click', () => { S.ui.reportTab = id; render(); });
      seg.append(b);
    }
    const copy = h('button', { class: 'btn' }, icon(I.copy), '复制全文');
    const exp = h('button', { class: 'btn', disabled: !isLatest() }, icon(I.doc), '导出到 reports 文件夹');
    const openDir = h('button', { class: 'btn' }, icon(I.open), '打开 reports 文件夹');
    exp.addEventListener('click', () => startAction('export.report', { scanId: S.scan.id }, '导出报告'));
    openDir.addEventListener('click', () => startAction('open.folder', { path: S.state.dirs.reports }, '打开 reports 文件夹'));
    root.append(h('div', { class: 'toolbar' }, seg, copy, exp, openDir));
    const holder = h('div', null, h('div', { class: 'skeleton' }, h('i'), h('i'), h('i'), h('i')));
    root.append(holder);
    const tab = S.ui.reportTab;
    const show = text => {
      holder.textContent = '';
      holder.append(renderMd(text));
      copy.onclick = async () => { try { await navigator.clipboard.writeText(text); toast('已复制到剪贴板。'); } catch (e) { toast(`复制失败：${e.message}`, 'error'); } };
    };
    if (S.ui.reportText[tab]) show(S.ui.reportText[tab]);
    else {
      api(`/api/scans/${S.scan.id}/${tab}.md`).then(text => { S.ui.reportText[tab] = text; if (S.route === 'report' && S.ui.reportTab === tab) show(text); })
        .catch(e => { holder.textContent = ''; holder.append(callout('danger', `读取失败：${e.message}`, I.fail)); });
    }
    return root;
  }

  // ---------- 渲染 ----------

  const VIEWS = {
    overview: viewOverview, next: viewNext, system: viewSystem, devenv: viewDevenv, agents: viewAgents,
    processes: viewProcesses, git: viewGit, space: viewSpace, health: viewHealth, history: viewHistory, report: viewReport,
  };

  function render() {
    updateChrome();
    const view = $('#view');
    const keepScroll = view.dataset.route === S.route ? view.scrollTop : 0;
    view.textContent = '';
    let node;
    try { node = VIEWS[S.route](); } catch (e) {
      console.error(e);
      node = callout('danger', `界面渲染出错：${e.message}`, I.fail);
    }
    view.append(node);
    view.dataset.route = S.route;
    view.scrollTop = keepScroll;
  }

  async function onRoute() {
    const id = (location.hash.match(/^#\/([a-z]+)/) || [])[1];
    S.route = VIEWS[id] ? id : 'overview';
    if (S.route === 'history') await refreshHistory();
    render();
  }

  async function init() {
    buildNav();
    bindTopbar();
    window.addEventListener('hashchange', onRoute);
    heartbeat();
    setInterval(heartbeat, 20000);
    $('#view').append(h('div', { class: 'skeleton' }, h('i'), h('i'), h('i'), h('i')));
    try {
      await refreshState();
      if (S.latestId) await loadScan(S.latestId);
      await refreshActions();
      await refreshHistory();
      await refreshFix();
      await refreshTrend();
    } catch (e) {
      toast(`无法连接本地服务：${e.message}`, 'error');
    }
    const running = ((S.state && S.state.jobs) || []).find(j => j.status === 'running' && j.kind === 'scan');
    if (running) trackJob(running.id, { onDone: async () => { await refreshState(); S.viewingId = S.latestId; await loadScan(S.latestId); await refreshActions(); render(); } });
    await onRoute();
  }

  init();
})();
