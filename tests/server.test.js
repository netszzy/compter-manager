'use strict';
// 本地服务安全边界：token、Host、Origin、Content-Type、静态目录穿越。
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 18997;
const ROOT = path.resolve(__dirname, '..');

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
  child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), '--port', String(PORT)], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CM_NO_SERVER_INFO: '1' } });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start')), 15000);
    child.stdout.on('data', d => { if (String(d).includes('READY')) { clearTimeout(timer); resolve(); } });
    child.on('exit', code => { clearTimeout(timer); reject(new Error(`server exited ${code}`)); });
  });
  const page = await request({ urlPath: '/' });
  token = (page.text.match(/name="cm-token" content="([a-f0-9]+)"/) || [])[1];
});

test.after(() => { if (child) child.kill(); });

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
  assert.strictEqual(state.apiVersion, 2);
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

test('playbook 兼容别名：列表公布 fix:safe 与两句短语；错误短语被拒', async () => {
  const list = await request({ urlPath: '/api/playbooks', headers: { 'x-cm-token': token } });
  assert.strictEqual(list.status, 200);
  const pb = JSON.parse(list.text).find(x => x.id === 'safe');
  assert.ok(pb && pb.confirmPhrase === '执行安全优化');
  assert.deepStrictEqual(pb.acceptPhrases, ['执行安全优化', '执行安全修复']);
  assert.strictEqual(pb.aliasOf, 'fix:safe');
  const bad = await request({ method: 'POST', urlPath: '/api/playbooks/safe/run', headers: { 'x-cm-token': token, 'content-type': 'application/json' }, body: JSON.stringify({ dryRun: false, confirmText: '执行' }) });
  assert.strictEqual(bad.status, 400);
  const missing = await request({ method: 'POST', urlPath: '/api/playbooks/nope/run', headers: { 'x-cm-token': token, 'content-type': 'application/json' }, body: '{}' });
  assert.strictEqual(missing.status, 404);
});

test('一键修复（2.0）：级别与分级表可读；执行必须带该级别的确认短语与预演清单；历史可读', async () => {
  const noToken = await request({ urlPath: '/api/fix' });
  assert.strictEqual(noToken.status, 401);
  const r = await request({ urlPath: '/api/fix', headers: { 'x-cm-token': token } });
  assert.strictEqual(r.status, 200);
  const fix = JSON.parse(r.text);
  assert.deepStrictEqual(fix.levels.map(l => l.id), ['off', 'safe', 'standard', 'aggressive']);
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
