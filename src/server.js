'use strict';
// 机械盘冷缓存下扩大 libuv 线程池可让空间测量快 1.3-1.5 倍（只影响本进程）。
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '16';
/*
 * 本地服务：只监听 127.0.0.1，给窗口前端提供 API。
 *
 * 安全：每次启动生成随机 token 注入 index.html；所有 /api/*（除 ping）需 X-CM-Token；
 * Host 必须是 127.0.0.1:<port> 或 localhost:<port>（防 DNS rebinding）；POST 必须是 JSON 且同源。
 *
 * API：
 *   GET  /api/ping                          -> { app, version }（无需 token，供启动脚本探测）
 *   GET  /api/state                         -> apiVersion/scanSchema、运行概况、巡检列表与任务
 *   GET  /api/scans/latest | /api/scans/:id -> scan.json
 *   GET  /api/scans/:id/report.md|handoff.md
 *   POST /api/scans {phases?, incremental?, elevatedReliability?, confirmText?} -> { jobId }
 *   GET  /api/jobs/:id?since=N              -> 任务进度与日志
 *   POST /api/jobs/:id/cancel
 *   GET  /api/actions                       -> 动作目录（含对最新巡检的可用性）
 *   POST /api/actions/:id/plan {params}     -> Plan
 *   POST /api/plans/:planId/execute {confirmText} -> { jobId }
 *   GET  /api/executions | /api/executions/:id
 *   POST /api/executions/:id/rollback {confirmText} -> { jobId }
 *   POST /api/heartbeat
 *   GET  /api/playbooks                     -> 兼容别名元数据
 *   POST /api/playbooks/:id/run {dryRun, confirmText, expect?} -> { jobId }（只委派 runFix('safe')）
 *   GET  /api/fix                           -> 自动修复级别、默认级别与分级表（2.0）
 *   POST /api/fix/run {level, dryRun, confirmText, expect} -> { jobId }（执行需该级别的确认短语；只做预演展示过的动作）
 *   GET  /api/history?limit=N               -> 历史趋势指标（runs/history.jsonl）
 */

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const U = require('./util');
const scanner = require('./scan');

const APP_ID = 'compter-manager';
const args = process.argv.slice(2);
const argVal = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const config = U.loadConfig();
const PORT = Number(argVal('--port') || config.app.port);
const AUTO_EXIT = args.includes('--auto-exit');
const IDLE_MS = (config.app.idleExitSeconds || 150) * 1000;
const TOKEN = U.randomId(24);
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([...ALLOWED_HOSTS].map(h => `http://${h}`));

// 动作层按需加载，便于在其缺失时服务仍可浏览巡检结果。
let actionsModule = null;
function actions() {
  if (!actionsModule) actionsModule = require('./actions');
  return actionsModule;
}

// ---------- 任务 ----------

const jobs = new Map();
let jobSeq = 0;
// 「是否变更型」的真源是动作目录里的 kind（与 src/actions/index.js 的 NON_MUTATING_KINDS 同一份口径）。
// 原先这里按 id 前缀再推一遍，新增动作时两份定义必然漂移。
const NON_MUTATING_KINDS = new Set(['launch', 'export']);
function isMutating(actionId) {
  const id = String(actionId || '');
  try {
    const def = require('./actions/catalog').get(id);
    if (def) return !NON_MUTATING_KINDS.has(def.kind);
  } catch { /* 目录读不到时退回保守判定 */ }
  return !/^(launch|open|export|pane)\./.test(id);
}

function runningJobs() {
  return [...jobs.values()].filter(j => j.status === 'running');
}

function createJob(kind, title, meta = {}) {
  const job = {
    id: String(++jobSeq), kind, title, status: 'running', mutating: meta.mutating !== false,
    startedAt: U.nowIso(), finishedAt: null, phase: null, phaseTitle: null, phaseIndex: 0, phaseTotal: 0,
    pct: null, lines: [], seq: 0, result: null, error: null, controller: new AbortController(), ...meta,
  };
  jobs.set(job.id, job);
  // 结束的任务保留 30 分钟供界面回看
  for (const [id, j] of jobs) {
    if (j.status !== 'running' && j.finishedAt && Date.now() - Date.parse(j.finishedAt) > 30 * 60 * 1000) jobs.delete(id);
  }
  return job;
}

function pushLine(job, text) {
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    job.lines.push({ n: ++job.seq, t: Date.now(), text: U.stripAnsi(line).slice(0, 2000) });
  }
  if (job.lines.length > 5000) job.lines.splice(0, job.lines.length - 5000);
}

function finishJob(job, status, result, error) {
  job.status = status;
  job.result = result === undefined ? null : result;
  job.error = error ? String(error && error.message ? error.message : error) : null;
  job.finishedAt = U.nowIso();
  if (job.error) pushLine(job, `错误：${job.error}`);
}

function jobView(job, since = 0) {
  const { controller, ...rest } = job;
  return { ...rest, lines: job.lines.filter(l => l.n > since) };
}

function busyConflict(mutating) {
  const running = runningJobs();
  if (!mutating) return null;
  const blocker = running.find(j => j.mutating);
  return blocker ? `「${blocker.title}」正在运行，请等它结束` : null;
}

// ---------- HTTP 工具 ----------

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
};

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, ...SEC_HEADERS, ...extra });
  res.end(data);
}
const ok = (res, body) => send(res, 200, body);
const fail = (res, status, message) => send(res, status, { error: message });

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('请求体过大'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const s = Buffer.concat(chunks).toString('utf8');
      if (!s) return resolve({});
      try { resolve(JSON.parse(s)); } catch { reject(Object.assign(new Error('JSON 格式错误'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

async function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath.slice(1));
  const file = path.resolve(U.DIRS.web, rel);
  if (!U.isInside(U.DIRS.web, file) || file === path.resolve(U.DIRS.web)) return fail(res, 404, 'not found');
  const type = STATIC_TYPES[path.extname(file).toLowerCase()];
  if (!type) return fail(res, 404, 'not found');
  let data;
  try { data = await fsp.readFile(file); } catch { return fail(res, 404, 'not found'); }
  if (rel === 'index.html') data = data.toString('utf8').replace('{{CM_TOKEN}}', TOKEN);
  send(res, 200, data, type, { 'Content-Security-Policy': CSP });
}

// ---------- 路由 ----------

// 单调时钟：电脑睡眠/改系统时间不会让空闲计时突然「跳过」窗口仍在的心跳间隔
const { performance } = require('perf_hooks');
let lastHeartbeat = performance.now();

async function handleApi(req, res, url) {
  const p = url.pathname;
  const m = (re) => p.match(re);
  let r;

  if (req.method === 'GET' && p === '/api/state') {
    const runs = await scanner.listRuns();
    return ok(res, {
      app: APP_ID, name: config.app.name, version: U.TOOL_VERSION, pid: process.pid, port: PORT,
      apiVersion: 2, scanSchema: 2,
      latestScanId: runs.length ? runs[0].id : null, runs,
      jobs: runningJobs().map(j => jobView(j, Number.MAX_SAFE_INTEGER)),
      phases: scanner.PHASES.map(({ id, title }) => ({ id, title })),
      dirs: { root: U.DIRS.root, reports: U.DIRS.reports, runs: U.DIRS.runs, logs: U.DIRS.logs },
    });
  }

  if (req.method === 'GET' && p === '/api/scans/latest') {
    const scan = await scanner.latestScan();
    return scan ? ok(res, scan) : fail(res, 404, '还没有巡检记录');
  }
  if (req.method === 'GET' && (r = m(/^\/api\/scans\/(\d{8}-\d{6})$/))) {
    const scan = await scanner.loadScan(r[1]);
    return scan ? ok(res, scan) : fail(res, 404, '找不到该巡检');
  }
  if (req.method === 'GET' && (r = m(/^\/api\/scans\/(\d{8}-\d{6})\/(report|handoff)\.md$/))) {
    const scan = await scanner.loadScan(r[1]);
    if (scan && scan.loadError) return fail(res, 422, scan.loadError);
    const file = path.join(U.DIRS.runs, r[1], `${r[2]}.md`);
    let text = null;
    try { text = await fsp.readFile(file, 'utf8'); } catch {
      if (scan) {
        const report = require('./report');
        const cfg = U.loadConfig();
        text = r[2] === 'report' ? report.renderMarkdown(scan, cfg) : report.renderHandoff(scan, cfg);
      }
    }
    return text == null ? fail(res, 404, '找不到报告') : send(res, 200, text, 'text/markdown; charset=utf-8');
  }

  if (req.method === 'POST' && p === '/api/scans') {
    const body = await readBody(req);
    const elevatedReliability = body.elevatedReliability === true;
    if (elevatedReliability && String(body.confirmText || '') !== scanner.ELEVATED_CONFIRM) {
      return fail(res, 400, `确认短语不符，应为「${scanner.ELEVATED_CONFIRM}」`);
    }
    const conflict = busyConflict(true);
    if (conflict) return fail(res, 409, conflict);
    const valid = new Set(scanner.PHASES.map(x => x.id));
    const phases = Array.isArray(body.phases) ? body.phases.filter(x => valid.has(x)) : [];
    if (elevatedReliability && Array.isArray(body.phases) && body.phases.length && !phases.includes('health')) {
      return fail(res, 400, '一次性可靠性采集需要把 health 包含在本次巡检阶段中');
    }
    const job = createJob('scan', phases.length && phases.length < valid.size ? `局部巡检（${phases.length} 个阶段）` : '完整只读巡检');
    job.phaseTotal = scanner.PHASES.length;
    pushLine(job, '开始只读巡检：不安装、不删除、不停止进程、不改 Git 状态。');
    scanner.runScan({
      phases,
      incremental: body.incremental !== false,
      elevatedReliability,
      elevatedConfirm: String(body.confirmText || ''),
      trigger: 'ui',
      signal: job.controller.signal,
      onEvent: ev => {
        if (ev.type === 'phase') {
          job.phase = ev.phase; job.phaseTitle = ev.title; job.phaseIndex = ev.index; job.pct = null;
          pushLine(job, `阶段 ${ev.index + 1}/${ev.total}：${ev.title}`);
        } else if (ev.type === 'phase-done') {
          pushLine(job, `  完成 ${ev.phase}：${ev.status}，${Math.round(ev.durationMs / 100) / 10} 秒`);
        } else if (ev.type === 'progress') {
          job.pct = ev.pct;
          if (ev.message) job.progressMessage = ev.message;
        } else if (ev.type === 'log' && ev.message) {
          pushLine(job, `  ${ev.message}`);
        }
      },
    }).then(scan => {
      finishJob(job, job.controller.signal.aborted ? 'cancelled' : 'succeeded', { scanId: scan.id });
    }).catch(e => finishJob(job, 'failed', null, e));
    return ok(res, { jobId: job.id });
  }

  if (req.method === 'GET' && (r = m(/^\/api\/jobs\/(\d+)$/))) {
    const job = jobs.get(r[1]);
    return job ? ok(res, jobView(job, Number(url.searchParams.get('since') || 0))) : fail(res, 404, '任务不存在');
  }
  if (req.method === 'POST' && (r = m(/^\/api\/jobs\/(\d+)\/cancel$/))) {
    const job = jobs.get(r[1]);
    if (!job) return fail(res, 404, '任务不存在');
    if (job.kind !== 'scan') return fail(res, 400, '变更型动作开始后不支持中途取消，以免留下半完成状态');
    job.controller.abort();
    pushLine(job, '已请求取消，当前阶段结束后停止。');
    return ok(res, { ok: true });
  }

  if (req.method === 'GET' && p === '/api/actions') {
    const scan = await scanner.latestScan();
    return ok(res, await actions().listActions(scan, U.loadConfig()));
  }
  if (req.method === 'POST' && (r = m(/^\/api\/actions\/([a-z0-9.-]+)\/plan$/))) {
    const body = await readBody(req);
    try {
      const plan = await actions().createPlan(r[1], body.params || {});
      return ok(res, plan);
    } catch (e) {
      return fail(res, 400, e.message);
    }
  }
  if (req.method === 'POST' && (r = m(/^\/api\/plans\/([a-f0-9]+)\/execute$/))) {
    const body = await readBody(req);
    // 是否变更型以服务端保存的计划为准，不信任客户端传来的 actionId。
    const plan = await U.readJson(path.join(U.DIRS.actions, 'plans', `${r[1]}.json`));
    if (!plan) return fail(res, 404, '计划不存在或已过期，请重新生成');
    const mutating = isMutating(plan.actionId);
    const conflict = busyConflict(mutating);
    if (conflict) return fail(res, 409, conflict);
    const job = createJob('action', plan.title || plan.summary || plan.actionId, { mutating, planId: r[1], actionId: plan.actionId });
    const io = { log: line => pushLine(job, line) };
    Promise.resolve()
      .then(() => actions().executePlan(r[1], String(body.confirmText || ''), io))
      .then(rec => finishJob(job, rec && rec.status === 'succeeded' ? 'succeeded' : 'failed', rec,
        rec && rec.status !== 'succeeded' ? (rec.error || rec.summary || rec.status) : null))
      .catch(e => finishJob(job, 'failed', null, e));
    return ok(res, { jobId: job.id });
  }
  if (req.method === 'GET' && p === '/api/executions') {
    return ok(res, await actions().history());
  }
  if (req.method === 'GET' && (r = m(/^\/api\/executions\/([a-f0-9]+)$/))) {
    const rec = await actions().getExecution(r[1]);
    return rec ? ok(res, rec) : fail(res, 404, '找不到执行记录');
  }
  if (req.method === 'POST' && (r = m(/^\/api\/executions\/([a-f0-9]+)\/rollback$/))) {
    const body = await readBody(req);
    const conflict = busyConflict(true);
    if (conflict) return fail(res, 409, conflict);
    const job = createJob('rollback', `回滚 ${r[1].slice(0, 6)}`);
    const io = { log: line => pushLine(job, line) };
    Promise.resolve()
      .then(() => actions().rollback(r[1], String(body.confirmText || ''), io))
      .then(out => finishJob(job, out && out.ok ? 'succeeded' : 'failed', out, out && !out.ok ? out.summary : null))
      .catch(e => finishJob(job, 'failed', null, e));
    return ok(res, { jobId: job.id });
  }

  if (req.method === 'GET' && p === '/api/playbooks') {
    return ok(res, require('./playbook').list());
  }
  if (req.method === 'POST' && (r = m(/^\/api\/playbooks\/([a-z0-9-]+)\/run$/))) {
    const pbm = require('./playbook');
    const pb = pbm.get(r[1]);
    if (!pb) return fail(res, 404, '没有这个优化预案');
    const body = await readBody(req);
    const dryRun = body.dryRun !== false;
    if (!dryRun && !pbm.confirmAccepted(body.confirmText)) return fail(res, 400, `确认短语不符，应为「${pbm.ACCEPT.join('」或「')}」`);
    // 预演也会复扫（写 runs/），与变更动作互斥
    const conflict = busyConflict(true);
    if (conflict) return fail(res, 409, conflict);
    const job = createJob('fix', `${dryRun ? '预演' : '执行'}安全级修复（playbook ${pb.id} 兼容入口）`);
    job.phaseTotal = 0;
    const io = { log: line => pushLine(job, line) };
    pbm.runPlaybook(pb.id, {
      dryRun, confirmText: String(body.confirmText || ''), io, signal: job.controller.signal,
      expect: Array.isArray(body.expect) ? body.expect.filter(x => x && typeof x.actionId === 'string').map(x => ({ actionId: x.actionId, params: x.params && typeof x.params === 'object' ? x.params : {} })) : undefined,
      onEvent: ev => { if (ev.type === 'phase') { job.phaseTitle = `复扫：${ev.title}`; pushLine(job, `复扫 ${ev.title}`); } },
    }).then(out => finishJob(job, out.aborted || out.items.some(x => ['failed', 'verify-failed', 'rejected', 'heal-failed'].includes(x.status)) ? 'failed' : 'succeeded', out))
      .catch(e => finishJob(job, 'failed', null, e));
    return ok(res, { jobId: job.id });
  }

  if (req.method === 'GET' && p === '/api/fix') {
    const F = require('./autofix');
    return ok(res, { defaultLevel: F.configLevel(U.loadConfig()), levels: F.levels(), policy: F.policyTable(require('./actions/catalog').DEFS) });
  }
  if (req.method === 'POST' && p === '/api/fix/run') {
    const F = require('./autofix');
    const body = await readBody(req);
    const level = String(body.level || '');
    if (!F.LEVELS.includes(level)) return fail(res, 400, '没有这个修复级别');
    const dryRun = body.dryRun !== false;
    if (!dryRun && level === 'off') return fail(res, 400, '自动修复级别为 off，只能预演');
    if (!dryRun && String(body.confirmText || '') !== F.CONFIRM[level]) return fail(res, 400, `确认短语不符，应为「${F.CONFIRM[level]}」`);
    // 执行必须带预演清单：只做你看过计划的动作
    if (!dryRun && !Array.isArray(body.expect)) return fail(res, 400, '执行必须附带预演清单');
    const conflict = busyConflict(true);
    if (conflict) return fail(res, 409, conflict);
    const job = createJob('fix', `${dryRun ? '预演' : '执行'}${F.LEVEL_TITLE[level]}级自动修复`);
    job.phaseTotal = 0;
    const io = { log: line => pushLine(job, line) };
    F.runFix(level, {
      dryRun, confirmText: String(body.confirmText || ''), io, signal: job.controller.signal,
      expect: Array.isArray(body.expect) ? body.expect.filter(x => x && typeof x.actionId === 'string').map(x => ({ actionId: x.actionId, params: x.params && typeof x.params === 'object' ? x.params : {} })) : undefined,
      onEvent: ev => { if (ev.type === 'phase') { job.phaseTitle = `复扫：${ev.title}`; pushLine(job, `复扫 ${ev.title}`); } },
    }).then(out => finishJob(job, out.aborted || out.items.some(x => ['failed', 'verify-failed', 'rejected', 'heal-failed'].includes(x.status)) ? 'failed' : 'succeeded', out))
      .catch(e => finishJob(job, 'failed', null, e));
    return ok(res, { jobId: job.id });
  }
  if (req.method === 'GET' && p === '/api/history') {
    const H = require('./history');
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 30) || 30, 1), 500);
    return ok(res, await H.read({ limit }));
  }

  if (req.method === 'POST' && p === '/api/heartbeat') {
    lastHeartbeat = performance.now();
    return ok(res, { ok: true });
  }

  return fail(res, 404, '未知接口');
}

const server = http.createServer(async (req, res) => {
  try {
    const host = String(req.headers.host || '').toLowerCase();
    if (!ALLOWED_HOSTS.has(host)) return fail(res, 403, 'host not allowed');
    const url = new URL(req.url, `http://${host}`);

    if (url.pathname === '/api/ping') {
      // 启动脚本复用本服务前会 ping，顺便续期，避免刚复用就空闲退出
      lastHeartbeat = performance.now();
      return ok(res, { app: APP_ID, version: U.TOOL_VERSION });
    }

    if (url.pathname.startsWith('/api/')) {
      if (req.headers['x-cm-token'] !== TOKEN) return fail(res, 401, 'token required');
      if (req.method === 'POST') {
        const origin = req.headers.origin;
        if (origin && !ALLOWED_ORIGINS.has(String(origin).toLowerCase())) return fail(res, 403, 'origin not allowed');
        if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
          return fail(res, 415, 'content-type must be application/json');
        }
      } else if (req.method !== 'GET') {
        return fail(res, 405, 'method not allowed');
      }
      return await handleApi(req, res, url);
    }

    if (req.method !== 'GET') return fail(res, 405, 'method not allowed');
    return await serveStatic(req, res, url.pathname);
  } catch (e) {
    if (!res.headersSent) fail(res, e.status || 500, e.message || String(e));
  }
});

server.on('error', e => {
  process.stderr.write(`server error: ${e.code || ''} ${e.message}\n`);
  process.exit(e.code === 'EADDRINUSE' ? 3 : 1);
});

server.listen(PORT, '127.0.0.1', async () => {
  const info = { pid: process.pid, port: PORT, url: `http://127.0.0.1:${PORT}/`, startedAt: U.nowIso() };
  if (!process.env.CM_NO_SERVER_INFO) await U.writeJsonAtomic(path.join(U.DIRS.logs, 'server.json'), info).catch(() => {});
  process.stdout.write(`READY ${info.url}\n`);
});

if (AUTO_EXIT) {
  // 窗口关闭后无心跳，且没有运行中的任务时自动退出，避免后台残留。
  // 连续两次检查都超过空闲阈值才退出：睡眠唤醒后首次补跑的检查不会直接退出，给窗口一次心跳机会
  let idleStrikes = 0;
  setInterval(() => {
    if (runningJobs().length) { idleStrikes = 0; return; }
    if (performance.now() - lastHeartbeat > IDLE_MS) {
      idleStrikes += 1;
      if (idleStrikes >= 2) {
        process.stdout.write('idle exit\n');
        process.exit(0);
      }
    } else {
      idleStrikes = 0;
    }
  }, 15000).unref();
}

module.exports = { server, TOKEN };
