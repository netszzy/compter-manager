'use strict';
// 机械盘冷缓存下扩大 libuv 线程池可让空间测量快 1.3-1.5 倍（只影响本进程）。
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '16';
/*
 * 本地服务入口：只监听 127.0.0.1，给窗口前端提供 API。
 *
 * 安全：每次启动生成随机 token 注入 index.html；所有 /api/*（除 ping）需 X-CM-Token；
 * Host 必须是 127.0.0.1:<port> 或 localhost:<port>（防 DNS rebinding）；POST 必须是 JSON 且同源。
 * 路由与任务分别见 src/http/routes.js 与 src/http/jobs.js。
 */

const http = require('http');
const path = require('path');
const { performance } = require('perf_hooks');
const U = require('./util');
const scanner = require('./scan');
const { ok, fail } = require('./http/security');
const { serveStatic } = require('./http/static');
const J = require('./http/jobs');
const { createApiHandler } = require('./http/routes');

const APP_ID = 'compter-manager';
const args = process.argv.slice(2);
const argVal = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const config = U.loadConfig();
const PORT = Number(argVal('--port') || config.app.port);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  process.stderr.write(`端口无效：${argVal('--port') || config.app.port}（应为 1–65535 的整数）\n`);
  process.exit(2);
}
const AUTO_EXIT = args.includes('--auto-exit');
const idleSec = Number(config.app.idleExitSeconds == null ? 150 : config.app.idleExitSeconds);
const IDLE_MS = (Number.isFinite(idleSec) && idleSec > 0 ? idleSec : 150) * 1000;
const TOKEN = U.randomId(24);
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([...ALLOWED_HOSTS].map(h => `http://${h}`));

// 动作层按需加载，便于在其缺失时服务仍可浏览巡检结果。
let actionsModule = null;
function actions() {
  if (!actionsModule) actionsModule = require('./actions');
  return actionsModule;
}

// 单调时钟：电脑睡眠/改系统时间不会让空闲计时突然「跳过」窗口仍在的心跳间隔
let lastHeartbeat = performance.now();
const touchHeartbeat = () => { lastHeartbeat = performance.now(); };
const handleApi = createApiHandler({ scanner, config, port: PORT, appId: APP_ID, actions, touchHeartbeat });

const server = http.createServer(async (req, res) => {
  try {
    const host = String(req.headers.host || '').toLowerCase();
    if (!ALLOWED_HOSTS.has(host)) return fail(res, 403, 'host not allowed');
    const url = new URL(req.url, `http://${host}`);

    // 只有 GET 免 token；其他方法不能借 ping 绕过鉴权或续期空闲计时。
    if (req.method === 'GET' && url.pathname === '/api/ping') {
      // 启动脚本复用本服务前会 ping，顺便续期，避免刚复用就空闲退出
      touchHeartbeat();
      return ok(res, { app: APP_ID, version: U.TOOL_VERSION });
    }

    if (url.pathname.startsWith('/api/')) {
      if (req.headers['x-cm-token'] !== TOKEN) return fail(res, 401, 'token required');
      if (req.method === 'POST' || req.method === 'DELETE') {
        const origin = req.headers.origin;
        if (origin && !ALLOWED_ORIGINS.has(String(origin).toLowerCase())) return fail(res, 403, 'origin not allowed');
        if (req.method === 'POST' && !String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
          return fail(res, 415, 'content-type must be application/json');
        }
      } else if (req.method !== 'GET') {
        return fail(res, 405, 'method not allowed');
      }
      return await handleApi(req, res, url);
    }

    if (req.method !== 'GET') return fail(res, 405, 'method not allowed');
    return await serveStatic(req, res, url.pathname, { webDir: U.DIRS.web, token: TOKEN });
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
    if (J.runningJobs().length) { idleStrikes = 0; return; }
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
