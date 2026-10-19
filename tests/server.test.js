'use strict';
// 本地服务安全边界：token、Host、Origin、Content-Type、静态目录穿越。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 18997;
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, '.tmp', 'test-server', `run-${process.pid}`);

function request({ method = 'GET', urlPath = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, method, path: urlPath, headers: { host: `127.0.0.1:${PORT}`, ...headers } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.end(body); else req.end();
  });
}

let child;
let token;

test.before(async () => {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), '--port', String(PORT)], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CM_DATA_DIR: DATA_DIR, CM_NO_SERVER_INFO: '1' } });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start')), 15000);
    child.stdout.on('data', d => { if (String(d).includes('READY')) { clearTimeout(timer); resolve(); } });
    child.on('exit', code => { clearTimeout(timer); reject(new Error(`server exited ${code}`)); });
  });
  const page = await request({ urlPath: '/' });
  token = (page.text.match(/name="cm-token" content="([a-f0-9]+)"/) || [])[1];
});

test.after(async () => {
  if (child) {
    child.kill();
    await new Promise(resolve => child.once('exit', resolve));
  }
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test('ping 无需 token，index 注入 token 且带 CSP', async () => {
  const ping = await request({ urlPath: '/api/ping' });
  assert.strictEqual(ping.status, 200);
  assert.strictEqual(JSON.parse(ping.text).app, 'compter-manager');
  assert.ok(token && token.length >= 32, 'token injected');
  const page = await request({ urlPath: '/' });
  assert.match(page.headers['content-security-policy'], /default-src 'self'/);
});

test('缺少或错误 token 被拒绝', async () => {
  assert.strictEqual((await request({ urlPath: '/api/state' })).status, 401);
  assert.strictEqual((await request({ urlPath: '/api/state', headers: { 'x-cm-token': 'deadbeef' } })).status, 401);
  assert.strictEqual((await request({ urlPath: '/api/state', headers: { 'x-cm-token': token } })).status, 200);
  const state = JSON.parse((await request({ urlPath: '/api/state', headers: { 'x-cm-token': token } })).text);
  assert.strictEqual(state.apiVersion, 4);
  assert.strictEqual(state.scanSchema, 2);
});

test('非本机 Host 被拒绝（防 DNS rebinding）', async () => {
  const r = await request({ urlPath: '/api/state', headers: { host: `evil.example:${PORT}`, 'x-cm-token': token } });
  assert.strictEqual(r.status, 403);
});

test('跨源 POST 与非 JSON POST 被拒绝', async () => {
  const evil = await request({ method: 'POST', urlPath: '/api/heartbeat', headers: { 'x-cm-token': token, origin: 'http://evil.example', 'content-type': 'application/json' }, body: '{}' });
  assert.strictEqual(evil.status, 403);
  const form = await request({ method: 'POST', urlPath: '/api/heartbeat', headers: { 'x-cm-token': token, 'content-type': 'text/plain' }, body: '{}' });
  assert.strictEqual(form.status, 415);
  const good = await request({ method: 'POST', urlPath: '/api/heartbeat', headers: { 'x-cm-token': token, origin: `http://127.0.0.1:${PORT}`, 'content-type': 'application/json' }, body: '{}' });
  assert.strictEqual(good.status, 200);
});

test('静态文件不能穿越到 web 目录之外', async () => {
  for (const p of ['/..%2fconfig%2faudit.config.json', '/../config/audit.config.json', '/%2e%2e/src/server.js']) {
    const r = await request({ urlPath: p });
    assert.notStrictEqual(r.status, 200, p);
  }
});

test('不存在的计划不能执行', async () => {
  const r = await request({ method: 'POST', urlPath: '/api/plans/abcdef0123/execute', headers: { 'x-cm-token': token, 'content-type': 'application/json' }, body: '{"confirmText":""}' });
  assert.strictEqual(r.status, 404);
});

test('一次性可靠性采集必须先提供精确确认短语', async () => {
  const post = body => request({ method: 'POST', urlPath: '/api/scans', headers: { 'x-cm-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.strictEqual((await post({ phases: ['health'], elevatedReliability: true })).status, 400);
  assert.strictEqual((await post({ phases: ['health'], elevatedReliability: true, confirmText: '采集可靠性' })).status, 400);
  assert.strictEqual((await post({ phases: ['system'], elevatedReliability: true, confirmText: '采集磁盘可靠性计数' })).status, 400);
});

test('未知巡检阶段直接拒绝，不会静默过滤后退化成全量巡检', async () => {
  const post = body => request({ method: 'POST', urlPath: '/api/scans', headers: { 'x-cm-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const one = await post({ phases: ['nope'] });
  assert.strictEqual(one.status, 400);
  assert.match(JSON.parse(one.text).error, /不支持的巡检阶段：nope/);
  const mixed = await post({ phases: ['system', 'nope'] });
  assert.strictEqual(mixed.status, 400);
  const badShape = await post({ phases: 'system' });
  assert.strictEqual(badShape.status, 400);
  assert.match(JSON.parse(badShape.text).error, /数组/);
});

test('已结束的巡检任务不能再次取消', async () => {
  const post = body => request({ method: 'POST', urlPath: '/api/scans', headers: { 'x-cm-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const started = await post({ phases: ['health'] });
  assert.strictEqual(started.status, 200);
  const jobId = JSON.parse(started.text).jobId;
  const job = await new Promise((resolve, reject) => {
    const t0 = Date.now();
    const timer = setInterval(async () => {
      try {
        const r = await request({ urlPath: `/api/jobs/${jobId}?since=0`, headers: { 'x-cm-token': token } });
        if (r.status !== 200) throw new Error(`job ${r.status}`);
        const j = JSON.parse(r.text);
        if (j.status !== 'running') { clearInterval(timer); resolve(j); }
        else if (Date.now() - t0 > 30000) { clearInterval(timer); reject(new Error('任务未在 30 秒内结束')); }
      } catch (e) { clearInterval(timer); reject(e); }
    }, 150);
  });
  assert.notStrictEqual(job.status, 'running');
  const cancel = await request({ method: 'POST', urlPath: `/api/jobs/${jobId}/cancel`, headers: { 'x-cm-token': token, 'content-type': 'application/json' }, body: '{}' });
  assert.strictEqual(cancel.status, 400);
  assert.match(JSON.parse(cancel.text).error, /任务已结束/);
});

test('一键修复（2.0）：级别与分级表可读；执行必须带该级别的确认短语与预演清单；历史可读', async () => {
  const noToken = await request({ urlPath: '/api/fix' });
  assert.strictEqual(noToken.status, 401);
  const r = await request({ urlPath: '/api/fix', headers: { 'x-cm-token': token } });
  assert.strictEqual(r.status, 200);
  const fix = JSON.parse(r.text);
  assert.deepStrictEqual(fix.levels.map(l => l.id), ['off', 'safe', 'standard']);
  assert.strictEqual(fix.levels.find(l => l.id === 'standard').confirmPhrase, '执行标准修复');
  assert.ok(fix.policy.every(p => p.level && p.why && p.rollback));
  for (const id of ['entry.reinstall', 'entry.remove-duplicate', 'cache.npm-clean', 'quarantine.purge', 'path.user-clean', 'tools.install-wiztree']) {
    assert.strictEqual(fix.policy.find(p => p.actionId === id).level, 'manual', id);
  }
  const post = body => request({ method: 'POST', urlPath: '/api/fix/run', headers: { 'x-cm-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.strictEqual((await post({ level: 'standard', dryRun: false, confirmText: '执行安全修复', expect: [] })).status, 400, '短语必须与级别一致');
  assert.strictEqual((await post({ level: 'standard', dryRun: false, confirmText: '执行标准修复' })).status, 400, '必须附带预演清单');
  assert.strictEqual((await post({ level: 'off', dryRun: false, confirmText: '' , expect: [] })).status, 400, 'off 只能预演');
  assert.strictEqual((await post({ level: 'nope', dryRun: true })).status, 400);
  const hist = await request({ urlPath: '/api/history?limit=3', headers: { 'x-cm-token': token } });
  assert.strictEqual(hist.status, 200);
  assert.ok(Array.isArray(JSON.parse(hist.text)));
});
