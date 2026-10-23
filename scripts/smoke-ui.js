'use strict';
// 零依赖界面冒烟：起本地服务 + Edge headless（CDP），逐个路由检查渲染与 console。
// 用法：node scripts/smoke-ui.js [--port 18787] [--keep]
// 只写 .tmp/：临时数据目录（CM_DATA_DIR）与 Edge 配置目录；不碰真实 runs/logs/reports。
// 退出码：0 无错误；1 有 console 错误/异常/渲染失败；2 起不来（缺少 Edge 等）。

const { spawn } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const net = require('net');
const { executedSinceScan } = require('../web/shared/executions.js');
const { findingKey } = require('../src/rules/findingKeys');

const ROOT = path.resolve(__dirname, '..');
const TMP = path.join(ROOT, '.tmp', 'smoke');
const PORT = Number(process.argv.includes('--port') ? process.argv[process.argv.indexOf('--port') + 1] : 18787);
const ROUTES = ['overview', 'next', 'system', 'devenv', 'agents', 'processes', 'git', 'space', 'health', 'history', 'report'];

const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

const sleep = ms => new Promise(r => setTimeout(r, ms));
const wait = async (fn, timeoutMs, label) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await sleep(120);
  }
  throw new Error(`等待超时：${label}`);
};

async function requireFreePort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('测试端口必须是 1–65535 的整数');
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', e => reject(new Error(`测试端口 ${port} 不可用：${e.code}`)));
    probe.listen(port, '127.0.0.1', () => probe.close(resolve));
  });
}

async function main() {
  const edge = EDGE_CANDIDATES.find(p => fs.existsSync(p));
  if (!edge) { console.error('找不到 Edge（msedge.exe），跳过界面冒烟'); process.exit(2); }
  await requireFreePort(PORT);

  // 每次用独立的临时目录：Edge 会锁住 profile 里的文件，复用同目录时删除会失败。
  const stamp = `${process.pid}-${Date.now().toString(36)}`;
  const dataDir = path.join(TMP, `data-${stamp}`);
  const profile = path.join(TMP, `edge-${stamp}`);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(profile, { recursive: true });
  // --with-data：把最近一次真实巡检与执行记录复制进临时数据目录，用来覆盖"有数据"的视图分支
  // （空数据只验证空状态；带数据的渲染路径完全不同）。只读源目录，不改 runs/logs。
  let expectExecuted = false;
  let expectedKnownKeys = [];
  if (process.argv.includes('--with-data')) {
    const srcRuns = path.join(ROOT, 'runs');
    const allRuns = fs.existsSync(srcRuns)
      ? fs.readdirSync(srcRuns).filter(n => /^\d{8}-\d{6}$/.test(n)).sort()
      : [];
    const latest = allRuns.length ? allRuns[allRuns.length - 1] : null;
    if (!latest) { console.error('--with-data：runs/ 里没有可用的巡检'); process.exit(2); }
    fs.mkdirSync(path.join(dataDir, 'runs'), { recursive: true });
    // 复制最近两次：第二次用于验证 /api/diff 的「上次 → 本次」与界面差异面板。
    const copied = allRuns.slice(-2);
    for (const id of copied) fs.cpSync(path.join(srcRuns, id), path.join(dataDir, 'runs', id), { recursive: true });
    console.log(`已复制巡检 ${copied.join('、')} 到临时数据目录`);
    // 执行记录也复制：否则“已执行”标记与执行记录页只能用空数据验证。
    const srcActions = path.join(ROOT, 'logs', 'actions');
    const dstActions = path.join(dataDir, 'logs', 'actions');
    const records = [];
    if (fs.existsSync(srcActions)) {
      fs.mkdirSync(dstActions, { recursive: true });
      for (const n of fs.readdirSync(srcActions)) {
        if (!/^[0-9a-f]{16}\.json$/.test(n)) continue;
        const text = fs.readFileSync(path.join(srcActions, n), 'utf8');
        try { records.push(JSON.parse(text)); } catch { continue; }
        fs.writeFileSync(path.join(dstActions, n), text);
      }
    }
    if (records.length) console.log(`已复制 ${records.length} 条执行记录到临时数据目录`);
    try {
      const scan = JSON.parse(fs.readFileSync(path.join(dataDir, 'runs', latest, 'scan.json'), 'utf8'));
      if (scan.analysis?.error || !Array.isArray(scan.analysis?.findings)) throw new Error('巡检缺少有效发现列表');
      expectedKnownKeys = [...new Set(scan.analysis.findings.map(findingKey))].sort();
      // 与界面同口径：打开窗口/设置不算“已执行”的修复动作。
      expectExecuted = [...executedSinceScan(records, scan).values()]
        .some(x => !/^(launch|open)\./.test(String((x.record && x.record.actionId) || '')));
    } catch (e) { throw new Error(`无法建立带数据冒烟预期：${e.message}`); }
  }

  const server = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), '--port', String(PORT)], {
    cwd: ROOT, env: { ...process.env, CM_DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let serverErr = '';
  server.stderr.on('data', d => { serverErr += d.toString(); });
  const base = `http://127.0.0.1:${PORT}`;

  const browser = spawn(edge, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--mute-audio', `--user-data-dir=${profile}`,
    '--remote-debugging-port=0', 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });

  const errors = [];
  let done = false;   // 结果统计完成后不再收集（清理阶段杀掉服务会引发无意义的连接拒绝）
  const cleanup = () => { try { browser.kill(); } catch { /* ignore */ } try { server.kill(); } catch { /* ignore */ } };
  process.on('exit', cleanup);

  let ws = null;
  let send = null;
  let debugPort = null;
  try {
    await wait(async () => {
      try { const r = await fetch(`${base}/api/ping`); return r.ok; } catch { return false; }
    }, 15000, '服务启动');

    debugPort = await wait(async () => {
      try {
        const lines = (await fsp.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/);
        const port = Number(lines[0]);
        return Number.isInteger(port) && port > 0 && port <= 65535 && lines[1]?.startsWith('/devtools/browser/') ? port : null;
      } catch { return null; }
    }, 15000, '本次 Edge 的独立调试端口');
    const targets = await wait(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        const pages = (await r.json()).filter(t => t.type === 'page');
        return pages.length ? pages : null;
      } catch { return null; }
    }, 15000, 'Edge 调试端口');

    ws = new WebSocket(targets[0].webSocketDebuggerUrl);
    let seq = 0;
    const pending = new Map();
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
      if (!done) {
        if (msg.method === 'Runtime.exceptionThrown') errors.push(`异常：${msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text}`);
        if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
          errors.push(`console.error：${msg.params.args.map(a => a.value ?? a.description ?? '').join(' ')}`);
        }
        if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') errors.push(`页面错误：${msg.params.entry.text}`);
      }
    });
    send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, m => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
      ws.send(JSON.stringify({ id, method, params }));
    });
    await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
    await send('Runtime.enable');
    await send('Log.enable');
    await send('Page.enable');
    await send('Page.navigate', { url: `${base}/` });
    await sleep(800);
    // 首屏加载期间 Edge 可能先拿到一次连接拒绝（服务刚监听/导航竞态）：这不是路由问题，
    // 页面都还没就绪，清掉这批噪声，只保留首屏之后（真正的渲染期）错误。
    errors.length = 0;

    const results = [];
    for (const route of ROUTES) {
      await send('Runtime.evaluate', { expression: `location.hash = '#/${route}'` });
      await sleep(450);
      const probe = await send('Runtime.evaluate', {
        expression: `(() => {
          const view = document.querySelector('#view');
          const danger = view && view.querySelector('.callout.danger');
          return JSON.stringify({
            route: location.hash,
            len: view ? view.textContent.trim().length : -1,
            danger: danger ? danger.textContent.slice(0, 160) : null,
            title: (document.querySelector('#viewTitle') || {}).textContent || null,
            bg: getComputedStyle(document.body).backgroundColor,
            executed: view ? [...view.querySelectorAll('.chip.ok')].some(x => /^已执行/.test(x.textContent.trim())) : false,
            ledger: view ? view.textContent.includes('治理台账') : false,
            diffPanel: view ? view.textContent.includes('自上次相比') || view.textContent.includes('巡检差异') : false,
          });
        })()`,
        returnByValue: true,
      });
      const info = JSON.parse(probe.result.value || '{}');
      results.push(info);
      if (info.danger) errors.push(`路由 ${route} 渲染出错：${info.danger}`);
      if (!(info.len > 4)) errors.push(`路由 ${route} 内容为空（${info.len} 字符）`);
      if (route === 'next' && expectExecuted && !info.executed) errors.push('治理队列没有标出本巡检之后已执行的动作');
      if (process.argv.includes('--with-data') && route === 'next' && !info.ledger) errors.push('治理队列没有渲染治理台账');
      if (process.argv.includes('--with-data') && route === 'overview' && !info.diffPanel) errors.push('总览没有渲染「自上次相比」差异面板');
      if (process.argv.includes('--with-data') && route === 'history' && !info.diffPanel) errors.push('执行记录页没有渲染巡检差异面板');
      // @import 的样式表不出现在 document.styleSheets 里，用 body 背景色判断 CSS 是否真的生效
      if (!info.bg || /rgba\(0, 0, 0, 0\)|transparent/.test(info.bg)) errors.push(`样式未生效（body 背景 ${info.bg}）`);
    }

    if (process.argv.includes('--with-data') && expectedKnownKeys.length) {
      // 真实交互：打开治理队列 → 初始化台账 → 输入确认短语 → 确认；只写临时 state/。
      await send('Runtime.evaluate', { expression: `location.hash = '#/next'` });
      await sleep(450);
      const open = await send('Runtime.evaluate', { expression: `(() => {
        const b = [...document.querySelectorAll('#view button')].find(x => x.textContent.trim() === '初始化台账');
        if (!b) return 'missing'; b.click(); return 'clicked';
      })()`, returnByValue: true });
      await sleep(250);
      const fill = await send('Runtime.evaluate', { expression: `(() => {
        const i = document.querySelector('#ledgerInitConfirm');
        if (!i) return 'missing';
        i.value = '初始化巡检台账';
        i.dispatchEvent(new Event('input', { bubbles: true }));
        return 'filled';
      })()`, returnByValue: true });
      await sleep(150);
      const confirm = await send('Runtime.evaluate', { expression: `(() => {
        const b = [...document.querySelectorAll('#drawer button')].find(x => x.textContent.trim() === '初始化台账' && !x.disabled);
        if (!b) return 'missing'; b.click(); return 'clicked';
      })()`, returnByValue: true });
      if (open.result.value !== 'clicked') errors.push(`治理队列初始化入口不可用：${open.result.value}`);
      if (fill.result.value !== 'filled') errors.push(`初始化确认框不可用：${fill.result.value}`);
      if (confirm.result.value !== 'clicked') errors.push(`初始化确认按钮不可用：${confirm.result.value}`);
      const expectedChip = `已知 ${expectedKnownKeys.length}`;
      await wait(async () => {
        const after = await send('Runtime.evaluate', { expression: `[...document.querySelectorAll('#view .chip')].map(x => x.textContent.trim())`, returnByValue: true });
        return Array.isArray(after.result.value) && after.result.value.includes(expectedChip);
      }, 5000, `初始化台账后显示 ${expectedKnownKeys.length} 条已知`);
      const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'state', 'ledger.json'), 'utf8'));
      const entries = persisted.entries || {};
      if (JSON.stringify(Object.keys(entries).sort()) !== JSON.stringify(expectedKnownKeys)
        || Object.values(entries).some(e => e.status !== 'known')) {
        errors.push('初始化台账落盘结果与当前巡检的发现集合不一致');
      } else console.log(`台账初始化：页面与落盘均核对 ${expectedKnownKeys.length} 条已知`);
    }

    done = true;
    if (server.exitCode != null) {
      errors.push(`本地服务在冒烟过程中退出（code=${server.exitCode}）：${serverErr.trim().split('\n').slice(-4).join(' / ')}`);
    }
    console.log(`路由 ${results.length} 个：`);
    for (const r of results) console.log(`  ${String(r.route).padEnd(16)} 标题=${r.title || '-'} 正文=${r.len} 字符`);
    if (errors.length) {
      console.error(`\n发现 ${errors.length} 个问题：`);
      for (const e of [...new Set(errors)]) console.error(' -', e);
      process.exitCode = 1;
    } else {
      console.log('\n界面冒烟通过：0 个 console 错误 / 异常，全部路由有内容');
    }
  } catch (e) {
    console.error('界面冒烟失败：', e.message);
    if (serverErr.trim()) console.error(serverErr.trim().split('\n').slice(-8).join('\n'));
    process.exitCode = 2;
  } finally {
    done = true;
    // Edge may relaunch itself, so the original child PID is not the browser owner.
    if (send && ws?.readyState === WebSocket.OPEN) {
      try { await Promise.race([send('Browser.close'), sleep(3000)]); } catch { /* verify below */ }
    }
    try { ws.close(); } catch { /* 已关闭 */ }
    cleanup();
    if (debugPort) {
      try {
        await wait(async () => {
          try { await fetch(`http://127.0.0.1:${debugPort}/json/version`, { signal: AbortSignal.timeout(500) }); return false; }
          catch { return true; }
        }, 5000, '本次测试浏览器关闭');
        console.log('测试浏览器已关闭，独立调试端口已释放');
      } catch (e) { console.error(e.message); process.exitCode = 2; }
    }
    if (!process.argv.includes('--keep')) {
      await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
      await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    }
    // WebSocket/子进程句柄可能让事件循环挂着；结果已定，直接退出。
    process.exit(process.exitCode || 0);
  }
}

main().catch(e => { console.error(e.message); process.exitCode = 2; });
