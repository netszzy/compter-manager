'use strict';
// 多 Agent 巡检台前端：原生 JS（ES 模块），所有外部数据一律经 textContent 渲染，避免注入。
// 格式化、测量判定、标签、确认短语、趋势指标表与区块表来自 web/shared/，与后端共用同一份实现。
import { GiB, formatNumber, formatBytes, formatPct, formatDuration } from '../shared/format.js';
import { measureState, measureText } from '../shared/measure.js';
import {
  SEVERITY_LABEL, SEVERITY_ORDER, RISK_LABEL, SECTION_STATUS_LABEL, AGENT_STATUS_LABEL, RUN_STATUS_LABEL,
  FIX_ITEM_STATUS_LABEL, TASK_STATE_LABEL, LEDGER_STATUS_LABEL,
} from '../shared/labels.js';
import { ELEVATED_RELIABILITY_CONFIRM, LEDGER_INIT_CONFIRM, rollbackPhrase } from '../shared/phrases.js';
import { TREND_METRICS } from '../shared/metrics.js';
import { SECTION_TITLES } from '../shared/sections.js';
import { executedSinceScan, actionKey } from '../shared/executions.js';
import { createStore } from './core/store.js';
import { createConfirmBox } from './ui/confirm.js';
import { createHealthView } from './views/health.js';
import { createOverviewView } from './views/overview.js';
import { createNextView } from './views/next.js';
import { createSystemView } from './views/system.js';
import { createDevenvView } from './views/devenv.js';
import { createAgentsView } from './views/agents.js';
import { createProcessesView } from './views/processes.js';
import { createGitView } from './views/git.js';
import { createSpaceView } from './views/space.js';
import { createHistoryView } from './views/history.js';
import { createReportView } from './views/report.js';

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

  // ---------- 格式化（实现都在 web/shared，与后端报告、计划文本同一套写法） ----------

  const fmtNum = (n, d = 0) => formatNumber(n == null || n === '' ? NaN : Number(n), d);
  const fmtBytes = formatBytes;
  const fmtPct = n => formatPct(n == null || n === '' ? NaN : Number(n));
  // 测量结果的判定在 web/shared/measure.js（与分析层同一实现）：未完成或有拒绝时 0 字节是「未知」，有数字是「至少」
  function measureView(m, field = 'allocatedBytes') {
    const s = measureState(m, field);
    return { text: measureText(m, formatBytes, field), state: s.state === 'uncollected' ? 'unknown' : s.state };
  }
  function completenessChip(m) {
    const v = measureView(m);
    if (v.state === 'missing') return '';
    if (v.state === 'known') return h('span', { class: 'chip ok' }, '完整');
    const why = m && m.truncatedReason === 'time-budget' ? '超时' : m && m.truncatedReason === 'aborted' ? '已取消' : null;
    const parts = [why, m && Number(m.denied) > 0 ? `拒绝 ${m.denied} 处` : null].filter(Boolean).join('，');
    return h('span', { class: 'chip medium' }, `${v.state === 'lower' ? '下界' : '未知'}${parts ? `（${parts}）` : ''}`);
  }
  const totalText = (bytes, lower) => (bytes == null ? '未知' : `${lower ? '至少 ' : ''}${fmtBytes(bytes)}`);
  const itemBytes = i => (i.bytes == null ? (i.path ? '未知' : '') : `${i.lowerBound ? '至少 ' : ''}${fmtBytes(i.bytes)}`);
  const fmtTime = iso => {
    if (!iso) return '未知';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString('zh-CN', { hour12: false });
  };
  const fmtDur = formatDuration;
  const SEV_LABEL = SEVERITY_LABEL;
  const SEV_ORDER = Object.fromEntries(SEVERITY_ORDER.map((s, i) => [s, i]));
  // 状态词按语境分表（web/shared/labels.js）：同一个 ok/missing 对区块、Agent、任务含义不同
  const STATUS_LABEL = RUN_STATUS_LABEL;
  const chip = (text, cls) => h('span', { class: `chip ${cls || ''}` }, text);
  const sevChip = s => chip(SEV_LABEL[s] || s, s);
  const statusChip = (s, labels = RUN_STATUS_LABEL) => chip(labels[s] || s || '未知', s);
  const sectionStatusChip = s => statusChip(s, SECTION_STATUS_LABEL);
  const agentStatusChip = s => statusChip(s, AGENT_STATUS_LABEL);

  // ---------- API ----------

  async function api(path, opts = {}) {
    const method = opts.method || 'GET';
    const init = { method, headers: { 'X-CM-Token': TOKEN } };
    if (method !== 'GET') {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body || {});
    }
    // 没有超时会让一次挂起的请求卡住页面加载和任务轮询；30 秒足够覆盖本地 API。
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30000);
    init.signal = ctrl.signal;
    const res = await fetch(path, init).catch(e => {
      if (e && e.name === 'AbortError') throw new Error('请求超时，请确认本地服务仍在运行。');
      throw new Error('无法连接本地服务，请确认巡检台仍在运行。');
    }).finally(() => clearTimeout(timer));
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json() : await res.text();
    if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
    return data;
  }

  // ---------- 状态 ----------

  const store = createStore({
    state: null, scan: null, latestId: null, viewingId: null, ledger: null, diff: null, baseline: null,
    actions: [], actionMap: new Map(), history: [], fix: null, trend: [],
    route: 'overview', phases: null, tracked: null,
    ui: { gitFilter: 'all', gitQuery: '', reportTab: 'report', reportText: {}, expanded: new Set(), sort: {} },
  });
  const S = store.state;

  const ROUTES = [
    { id: 'overview', title: '总览', short: '总览', icon: I.home },
    { id: 'next', title: '治理队列', short: '治理', icon: I.bulb },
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
  // 本巡检之后成功执行过的动作：用于在建议里标「已执行」，避免修完仍看起来像待办。
  // 打开窗口/设置不是修复，不进摘要。
  const executionsForScan = () => {
    if (!isLatest()) return new Map();
    const all = executedSinceScan(S.history, S.scan);
    for (const [key, v] of all) if (/^(launch|open)\./.test(String((v.record && v.record.actionId) || ''))) all.delete(key);
    return all;
  };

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
    // null/NaN 是未知，不是 0%：不能画成红色空条。
    if (pct == null || !Number.isFinite(Number(pct))) return h('span', { class: 'muted small' }, '未知');
    const p = Math.max(0, Math.min(100, Number(pct)));
    const cls = p < 15 ? 'bad' : p < 30 ? 'warn' : '';
    const bar = h('i');
    bar.style.width = `${p}%`; // CSP 禁止内联 style 属性，CSSOM 赋值不受限
    return h('span', { class: `meter ${cls}`, role: 'img', 'aria-label': `可用 ${fmtPct(p)}` }, bar);
  }

  function pathText(p) { return p ? h('span', { class: 'path' }, p) : h('span', { class: 'muted' }, '无'); }

  function sectionMeta(name) {
    const s = sec(name);
    if (!s) return callout('warn', '本次巡检没有这一部分的数据。', I.warn);
    const parts = [sectionStatusChip(s.status)];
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
        S.scan.aborted ? metaChip('状态', '已取消', 'danger') : null,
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
      const marks = [r.id === S.latestId ? '最新' : null, r.aborted ? '已取消' : null].filter(Boolean).join('，');
      sel.append(h('option', { value: r.id, selected: r.id === S.viewingId }, `${r.id}${marks ? `（${marks}）` : ''}`));
    }
  }

  function buildPhasePicker() {
    const pop = $('#phasePopover');
    pop.textContent = '';
    const phases = (S.state && S.state.phases) || [];
    if (!S.phases) store.set('phases', new Set(phases.map(p => p.id)));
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
    const state = await api('/api/state');
    store.update({ state, latestId: state.latestScanId });
    if (!S.viewingId) store.set('viewingId', S.latestId);
    fillRunSelect();
    buildPhasePicker();
  }

  let scanSeq = 0;
  async function loadScan(id) {
    if (!id) { store.set('scan', null); return; }
    const seq = ++scanSeq;
    try {
      const scan = await api(`/api/scans/${id}`);
      // 快速切换巡检时，先发出的请求可能后返回：只接受最后一次选择。
      if (seq !== scanSeq) return;
      store.update({ scan, viewingId: id });
      S.ui.reportText = {};
    } catch (e) {
      if (seq === scanSeq) toast(`读取巡检失败：${e.message}`, 'error');
      return;
    }
    fillRunSelect();
    if (seq !== scanSeq) return;
    await refreshLedger();
    if (seq !== scanSeq) return;
    await refreshDiff();
  }

  async function refreshLedger() {
    const id = S.viewingId || S.latestId;
    if (!id) { store.set('ledger', null); return; }
    try {
      const data = await api(`/api/ledger?scanId=${encodeURIComponent(id)}`);
      if (data && data.scanId && data.scanId !== (S.viewingId || S.latestId)) return;
      store.set('ledger', data);
    } catch { store.set('ledger', null); }
  }

  async function refreshDiff() {
    const id = S.viewingId || S.latestId;
    if (!id) { store.update({ diff: null, baseline: null }); return; }
    // 固定基线参与差异：有可用基线时比较「基线 → 当前」，否则服务端默认「上次 → 当前」。
    let baseline = null;
    try { baseline = await api('/api/baseline'); } catch { baseline = null; }
    if (id !== (S.viewingId || S.latestId)) return;
    store.set('baseline', baseline);
    const from = baseline && baseline.available !== false && baseline.scanId && baseline.scanId !== id
      ? `&from=${encodeURIComponent(baseline.scanId)}` : '';
    try {
      const d = await api(`/api/diff?to=${encodeURIComponent(id)}${from}`);
      if (d && d.to && d.to !== (S.viewingId || S.latestId)) return;
      store.set('diff', d);
    } catch { store.set('diff', null); }
  }

  async function setBaseline() {
    const id = S.viewingId || S.latestId;
    if (!id) return toast('还没有可设为基线的巡检。', 'error');
    try {
      await api('/api/baseline', { method: 'POST', body: { scanId: id } });
      await refreshDiff();
      render();
      toast(`已把巡检 ${id} 设为固定基线。`);
    } catch (e) { toast(`设置基线失败：${e.message}`, 'error'); }
  }

  async function clearBaseline() {
    try {
      await api('/api/baseline', { method: 'DELETE' });
      await refreshDiff();
      render();
      toast('固定基线已清除。');
    } catch (e) { toast(`清除基线失败：${e.message}`, 'error'); }
  }

  function normalizeList(x, key) {
    if (Array.isArray(x)) return x;
    if (x && Array.isArray(x[key])) return x[key];
    if (x && typeof x === 'object') return Object.values(x).filter(v => v && typeof v === 'object');
    return [];
  }

  async function refreshActions() {
    try {
      const actions = normalizeList(await api('/api/actions'), 'actions');
      store.update({ actions, actionMap: new Map(actions.map(a => [a.id, a])) });
    } catch (e) {
      store.update({ actions: [], actionMap: new Map() });
      console.warn('actions unavailable', e);
    }
  }

  async function refreshFix() {
    try { store.set('fix', await api('/api/fix')); } catch { store.set('fix', null); }
  }
  async function refreshTrend() {
    try { store.set('trend', normalizeList(await api('/api/history?limit=60'), 'history')); } catch { store.set('trend', []); }
  }

  async function refreshHistory() {
    try { store.set('history', normalizeList(await api('/api/executions'), 'executions')); } catch { store.set('history', []); }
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
    store.set('tracked', showBar ? jobId : S.tracked);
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
        try {
          await refreshState();
        } catch (e) {
          toast(`刷新巡检列表失败：${e.message}`, 'error');
        }
        try {
          if (S.latestId) {
            store.set('viewingId', S.latestId);
            await loadScan(S.latestId);
          }
          await refreshActions();
          await refreshTrend();
        } catch (e) {
          toast(`加载新巡检失败：${e.message}`, 'error');
        } finally {
          render();
        }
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
    const phrase = ELEVATED_RELIABILITY_CONFIRM;
    const run = h('button', { class: 'btn primary', disabled: true }, '请求一次性提权');
    const confirm = createConfirmBox({
      h, id: 'healthReliabilityConfirm', label: `逐字输入「${phrase}」`, phrase, hint: false,
      extra: h('div', { class: 'toolbar' }, run),
      onInput: value => { run.disabled = value !== phrase; },
      onEnter: () => { if (!run.disabled) run.click(); },
    });
    const body = h('div', null,
      callout('warn', '仅此新巡检在可靠性计数步骤调用仓库内的只读脚本。若当前不是管理员，Windows 会显示 UAC；取消不会改动设置。', I.shield),
      confirm.node);
    run.addEventListener('click', () => {
      if (confirm.input.value !== phrase) return;
      run.disabled = true;
      confirm.input.disabled = true;
      closeDrawer();
      scanPhases(['health'], { incremental: false, elevatedReliability: true, confirmText: phrase });
    });
    openDrawer('采集磁盘可靠性计数', body);
    confirm.input.focus();
  }

  // ---------- 动作 ----------

  // 按钮动词、是否快捷执行、执行后建议重新巡检的区块都由 /api/actions 下发（源头是动作元数据表）。
  // 元数据没加载到时一律走「生成计划」抽屉：宁可多看一眼计划，也不跳过它。
  const actionUi = id => {
    const def = S.actionMap.get(id);
    return def && def.ui ? def.ui : { verb: '生成计划', quick: false };
  };
  const actionRefresh = id => {
    const def = S.actionMap.get(id);
    return def && Array.isArray(def.refresh) ? def.refresh : [];
  };
  const actionButtonLabel = id => actionUi(id).verb;

  async function startAction(actionId, params, label) {
    if (drawerBusy) return toast('有动作正在执行，结束后再操作。', 'error');
    if (!isLatest()) return toast('请先切换到最新巡检再执行动作。', 'error');
    let plan;
    try {
      plan = await api(`/api/actions/${actionId}/plan`, { method: 'POST', body: { params: params || {} } });
    } catch (e) {
      return toast(`生成计划失败：${e.message}`, 'error');
    }
    if (actionUi(actionId).quick && !plan.requiresConfirm && !plan.blocked) return runQuick(plan, label);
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
    // 元数据没加载到时，计划自带的风险/类型仍是服务端权威值；再缺就按高风险呈现。
    const risk = def.risk || plan.risk || 'high';
    const kind = def.kind || plan.kind || null;
    const tier = def.tier || plan.tier || null;
    const body = h('div');
    body.append(h('p', null, plan.summary || def.title || plan.title || plan.actionId));
    body.append(h('div', { class: 'chips' },
      chip(RISK_LABEL[risk] || risk || '风险未标注', risk === 'high' ? 'high' : risk === 'medium' ? 'medium' : 'low'),
      tier ? chip(`${tier} 级`, 'outline') : null,
      kind ? chip(kind, 'outline') : null,
      plan.expiresAt ? chip(`计划有效至 ${new Date(plan.expiresAt).toLocaleTimeString('zh-CN', { hour12: false })}`, 'outline') : null));

    if (plan.blocked) body.append(callout('danger', '有阻断项没有通过，不能执行。处理后重新生成计划。', I.fail));

    body.append(h('h4', null, '前置检查'), checkList(plan.prechecks));

    if ((plan.explanation || []).length) {
      body.append(h('h4', null, '为什么在这里'), h('ul', { class: 'plain' }, plan.explanation.map(x => h('li', null, x))));
    }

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
    const execBtn = h('button', { class: `btn ${risk === 'high' || risk === 'medium' ? 'danger' : 'primary'}` }, '执行');
    const regen = h('button', { class: 'btn' }, '重新生成计划');
    regen.addEventListener('click', () => startAction(plan.actionId, plan.params, label));
    let confirm = null;
    const update = () => {
      const expired = plan.expiresAt && Date.now() > Date.parse(plan.expiresAt);
      const phraseOk = !plan.requiresConfirm || (confirm && confirm.valid());
      execBtn.disabled = !!plan.blocked || expired || !phraseOk;
      if (expired && confirm) confirm.setError('计划已过期，请重新生成。');
    };
    if (plan.requiresConfirm) {
      confirm = createConfirmBox({
        h, id: 'confirmInput', label: '输入确认短语后才能执行', phrase: plan.confirmPhrase,
        help: '执行前服务端会重新检查现场；对象有变化会拒绝执行。',
        onInput: () => update(),
        onEnter: () => { if (!execBtn.disabled) execBtn.click(); },
      });
      body.append(confirm.node);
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
      // 请求在途就进入忙碌态：否则用户能在这几百毫秒里关闭抽屉，失去任务进度。
      drawerBusy = true;
      let res;
      try {
        res = await api(`/api/plans/${plan.planId}/execute`, { method: 'POST', body: { confirmText: confirm ? confirm.input.value : '' } });
      } catch (e) {
        drawerBusy = false;
        if (confirm) confirm.setError(e.message);
        regen.disabled = false;
        cancel.disabled = false;
        update();
        return;
      }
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
          const refresh = actionRefresh(plan.actionId);
          if (refresh.length) {
            const b = h('button', { class: 'btn' }, icon(I.refresh), `重新巡检：${refresh.map(id => SECTION_TITLES[id] || id).join('、')}`);
            b.addEventListener('click', () => { closeDrawer(); scanPhases(refresh); });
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
    if (confirm) {
      confirm.input.focus({ preventScroll: true });
      $('#drawerBody').scrollTop = 0;
    }
  }

  function showRollback(rec) {
    const phrase = rollbackPhrase(rec.id || rec.execId);
    const btn = h('button', { class: 'btn danger', disabled: true }, '回滚');
    const confirm = createConfirmBox({
      h, id: 'rbInput', label: '输入确认短语', phrase,
      onInput: value => { btn.disabled = value !== phrase; },
    });
    const area = h('div');
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      drawerBusy = true;
      let res;
      try { res = await api(`/api/executions/${rec.id || rec.execId}/rollback`, { method: 'POST', body: { confirmText: confirm.input.value } }); } catch (e) {
        drawerBusy = false;
        btn.disabled = false;
        confirm.setError(e.message);
        return;
      }
      const log = h('pre', { class: 'log' });
      area.append(h('h4', null, '回滚过程'), log);
      trackJob(res.jobId, {
        silent: true,
        onUpdate: (job, fresh) => { for (const l of fresh) log.append(`${l.text}\n`); },
        onDone: async job => {
          drawerBusy = false;
          const r = job.result || {};
          area.append(h('div', { class: 'toolbar' }, statusChip(job.status), h('span', { class: 'small' }, r.summary || job.error || '')));
          if (job.status !== 'succeeded') btn.disabled = false;
          await refreshHistory();
          if (S.route === 'history') render();
        },
      });
    });
    openDrawer(`回滚：${rec.title || rec.actionId}`, h('div', null,
      h('p', null, '把这次执行记录在案的改动恢复原状（例如把隔离改名的目录或包装器改回原名，或重新安装原版本）。'),
      rec.undo ? h('pre', { class: 'cmd' }, JSON.stringify(rec.undo, null, 2)) : null,
      confirm.node,
      h('div', { class: 'drawer-foot' }, btn), area));
    confirm.input.focus();
  }

  // ---------- 修复状态文案 ----------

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

  // 指标表与 CLI trend、趋势发现同一份（web/shared/metrics.js），面板只取 panel 为真的几项
  const TREND_ROWS = TREND_METRICS.filter(m => m.panel).map(m => [m.key, m.label, m.unit, m.upIsBad]);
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

  const LEVEL_CHIP = { safe: 'ok', standard: 'medium', manual: 'outline' };
  // 逐项结果与修复报告同一张表；只有 planned 在预演里是「待执行」（报告里的终态才是「未执行」）
  const FIX_STATUS = { ...FIX_ITEM_STATUS_LABEL, planned: '待执行' };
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

  function runFixJob(payload, area, onFinish, onError) {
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
      if (onError) onError(e);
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
      store.set('viewingId', S.latestId);
      await loadScan(S.latestId);
      await refreshTrend();
      if (!runnable.length || !lv.confirmPhrase) { area.append(callout('good', '这个级别现场没有需要自动修复的项目。', I.ok)); return; }
      const run = h('button', { class: 'btn primary', disabled: true }, '执行修复');
      const confirm = createConfirmBox({
        h, id: 'fixConfirm',
        label: '确认后一次执行上面的修复项（每项执行后自动复扫核验，失败自动回滚）',
        phrase: lv.confirmPhrase,
        extra: h('div', { class: 'drawer-foot' }, run),
        onInput: value => { run.disabled = value !== lv.confirmPhrase; },
        onEnter: () => { if (!run.disabled) run.click(); },
      });
      const result = h('div');
      run.addEventListener('click', () => {
        run.disabled = true;
        confirm.input.disabled = true;
        // 预演清单带计划指纹：执行前复核目标仍是用户看过的那一批（新增对象会被拒绝对待）
        const expect = runnable.map(x => ({ actionId: x.actionId, params: x.params, planFingerprint: x.planFingerprint || null }));
        runFixJob({ level, dryRun: false, confirmText: confirm.input.value, expect }, result, async out => {
          if (out) {
            result.append(h('h4', null, '修复结果'), fixItemsTable(out.items));
            if (out.aborted) result.append(callout('danger', out.aborted, I.fail));
            const healed = (out.items || []).filter(x => x.status === 'healed');
            if (healed.length) result.append(callout('warn', `已自愈回滚 ${healed.length} 项：${healed.map(x => `${x.label || x.actionId}（${x.healed.reason}）`).join('；')}`, I.warn));
            if (out.reportPath) result.append(h('p', { class: 'small sub' }, '修复报告：', h('span', { class: 'path' }, out.reportPath)));
          }
          await refreshState();
          store.set('viewingId', S.latestId);
          await loadScan(S.latestId);
          await refreshActions();
          await refreshHistory();
          await refreshTrend();
          render();
        }, () => {
          // 请求没建立成功：恢复按钮，用户可直接重试而不用重开抽屉。
          run.disabled = false;
          confirm.input.disabled = false;
        });
      });
      area.append(confirm.node, result);
      confirm.input.focus();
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

  // ---------- 治理台账 ----------

  const isoDate = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

  async function decideLedger(key, patch) {
    try {
      const res = await api('/api/ledger/decision', { method: 'POST', body: { key, ...patch } });
      await refreshLedger();
      render();
      toast(`台账已更新：${LEDGER_STATUS_LABEL[res.status] || res.status}`);
      return true;
    } catch (e) {
      toast(`台账更新失败：${e.message}`, 'error');
      return false;
    }
  }

  function showAcceptLedger(finding) {
    if (!isLatest()) return toast('请先切换到最新巡检再修改台账。', 'error');
    const days = ((S.state && S.state.ledger && S.state.ledger.acceptedReviewDays) || {})[finding.severity] || 365;
    const today = new Date();
    const max = addDays(today, days);
    const reason = h('textarea', { class: 'input', rows: '3', placeholder: '例如：常驻工作区，已确认不会清理' });
    const date = h('input', { class: 'input', type: 'date', value: isoDate(max), min: isoDate(today), max: isoDate(max) });
    const run = h('button', { class: 'btn primary', disabled: true }, '接受并设置复核');
    const sync = () => { run.disabled = !reason.value.trim() || !date.value; };
    reason.addEventListener('input', sync);
    date.addEventListener('change', sync);
    const body = h('div', null,
      callout('warn', '接受只影响默认视图与提醒，不改变保护闸门、动作可用性或一键修复。高风险会一直计数，报告附录也会保留。', I.shield),
      h('label', { class: 'field-label' }, '原因（必填，最多 500 字）'), reason,
      h('label', { class: 'field-label' }, `复核日期（最远 ${isoDate(max)}，${days} 天）`), date,
      h('div', { class: 'drawer-foot' }, run));
    run.addEventListener('click', async () => {
      run.disabled = true;
      const ok = await decideLedger(finding.key, { status: 'accepted', reason: reason.value.trim(), reviewAt: date.value });
      if (ok) closeDrawer(); else run.disabled = false;
    });
    openDrawer(`接受：${finding.title}`, body);
    reason.focus();
    sync();
  }

  function initLedger() {
    if (!isLatest()) return toast('请先切换到最新巡检再初始化台账。', 'error');
    const count = (S.ledger && S.ledger.summary && S.ledger.summary.total) || 0;
    const run = h('button', { class: 'btn primary', disabled: true }, '初始化台账');
    const confirm = createConfirmBox({
      h, id: 'ledgerInitConfirm', label: `逐字输入「${LEDGER_INIT_CONFIRM}」`, phrase: LEDGER_INIT_CONFIRM,
      extra: h('div', { class: 'drawer-foot' }, run),
      onInput: value => { run.disabled = value !== LEDGER_INIT_CONFIRM; },
      onEnter: () => { if (!run.disabled) run.click(); },
    });
    run.addEventListener('click', async () => {
      run.disabled = true;
      try {
        await api('/api/ledger/init', { method: 'POST', body: { confirmText: confirm.input.value } });
        await refreshLedger();
        render();
        closeDrawer();
        toast('台账已初始化：当前发现已标为已知。');
      } catch (e) {
        toast(`初始化失败：${e.message}`, 'error');
        run.disabled = false;
      }
    });
    const body = h('div', null,
      callout('warn', `把当前 ${count} 条发现标为「已知」。这只改变呈现与提醒，不改变保护闸门、动作可用性或一键修复；以后仍可在治理队列里逐条计划、接受或重新打开。`, I.shield),
      confirm.node);
    openDrawer('初始化治理台账', body);
    confirm.input.focus();
  }

  // ---------- 渲染 ----------

  // 视图实例（Phase 5：web/js/views/*.js）
  const { viewHealth } = createHealthView({ chip, dat, isDrawerBusy: () => drawerBusy, empty, fmtNum, fmtTime, h, isLatest, kv, render, requestElevatedReliability, sectionBrief, sectionHead, sectionMeta, table });
  const { viewOverview } = createOverviewView({ I, ROUTES, S, SEV_ORDER, analysis, callout, chip, dat, empty, fmtBytes, fmtDur, fmtNum, fmtPct, freshnessChip, h, icon, render, sec, sectionHead, sectionStatusChip, sevChip, table, totalText, trendPanel });
  const { viewNext } = createNextView({ I, LEDGER_STATUS_LABEL, RISK_LABEL, S, actionButtonLabel, analysis, callout, chip, decideLedger, empty, executionsForScan, executionKey: actionKey, fixPanel, fmtTime, h, initLedger, isLatest, sectionHead, sevChip, showAcceptLedger, startAction });
  const { viewSystem } = createSystemView({ I, callout, dat, fmtBytes, fmtNum, fmtPct, fmtTime, h, kv, meter, render, sectionBrief, sectionHead, sectionMeta, table });
  const { viewDevenv } = createDevenvView({ callout, chip, dat, h, kv, pathText, render, sectionBrief, sectionHead, sectionMeta, table });
  const { viewAgents } = createAgentsView({ agentStatusChip, chip, dat, isDrawerBusy: () => drawerBusy, fmtBytes, fmtNum, h, isLatest, pathText, render, sectionBrief, sectionHead, sectionMeta, startAction, table });
  const { viewProcesses } = createProcessesView({ I, S, TASK_STATE_LABEL, analysis, callout, chip, dat, isDrawerBusy: () => drawerBusy, fmtBytes, fmtPct, fmtTime, h, isLatest, pathText, render, sectionBrief, sectionHead, sectionMeta, startAction, table });
  const { viewGit } = createGitView({ S, callout, chip, dat, fmtBytes, fmtNum, h, kv, pathText, render, sectionBrief, sectionHead, sectionMeta, table });
  const { viewSpace } = createSpaceView({ FRESHNESS_LABEL, analysis, callout, chip, completenessChip, dat, fmtBytes, fmtNum, fmtTime, freshnessChip, h, itemBytes, kv, measureView, pathText, render, safeHttpUrl, sectionBrief, sectionHead, sectionMeta, table, totalText });
  const { viewHistory } = createHistoryView({ S, api, callout, checkList, chip, clearBaseline, empty, fmtBytes, fmtNum, fmtTime, h, isLatest, kv, pathText, render, sectionHead, setBaseline, sevChip, showRollback, startAction, statusChip, table });
  const { viewReport } = createReportView({ I, S, api, callout, empty, h, icon, isLatest, render, renderMd, startAction, toast });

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
    store.set('route', VIEWS[id] ? id : 'overview');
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
    if (running) trackJob(running.id, { onDone: async () => { await refreshState(); store.set('viewingId', S.latestId); await loadScan(S.latestId); await refreshActions(); render(); } });
    await onRoute();
  }


  init();
})();
