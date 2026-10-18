'use strict';
// AI 数据治理采集器测试：只读夹具，验证版本根 current/pin、旧版本 keep、运行中排除、
// 会话年龄只按 mtime、工具根存在性；不读 JSONL/SQLite 正文。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const U = require('../src/util');
const AI = require('../src/collectors/aiData');
const AIR = require('../src/rules/aiData');

const FX = path.join(U.DIRS.tmp, 'test-ai', `fx-${process.pid}-${U.randomId(3)}`);
const H = path.join(FX, 'user');
const L = path.join(H, 'AppData', 'Local');
const A = path.join(H, 'AppData', 'Roaming');
const ENV = {
  USERPROFILE: H, LOCALAPPDATA: L, APPDATA: A,
  TEMP: path.join(L, 'Temp'), SystemRoot: 'C:\\Windows', ProgramData: 'C:\\ProgramData',
};
const W = path.win32;
const write = (p, size = 100) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(size, 1)); };
const old = (p, days) => {
  const t = new Date(Date.now() - days * 86400000);
  fs.utimesSync(p, t, t);
};

test.before(() => {
  fs.mkdirSync(FX, { recursive: true });
  // Codex standalone：1.0 旧、1.1 正在运行、1.2 current
  const rel = path.join(H, '.codex', 'packages', 'standalone', 'releases');
  for (const v of ['1.0.0-x', '1.1.0-x', '1.2.0-x']) write(path.join(rel, v, 'bin', 'codex.exe'), 4000);
  fs.symlinkSync(path.join(rel, '1.2.0-x'), path.join(H, '.codex', 'packages', 'standalone', 'current'), 'junction');
  // Codex app-server
  const app = path.join(H, '.codex', 'packages', 'app-server-daemon', 'releases');
  for (const v of ['0.8.0-x', '0.9.0-x', '1.0.0-x']) write(path.join(app, v, 'bin', 'app-server.exe'), 3000);
  fs.symlinkSync(path.join(app, '1.0.0-x'), path.join(H, '.codex', 'packages', 'app-server-daemon', 'current'), 'junction');
  // Claude Code：有版本根、启动器，但没有 current 链接 → 当前版本未验证
  write(path.join(H, '.local', 'share', 'claude', 'versions', '1.0.0', 'claude.js'), 2000);
  write(path.join(H, '.local', 'share', 'claude', 'versions', '1.1.0', 'claude.js'), 2000);
  write(path.join(H, '.local', 'bin', 'claude.exe'), 100);
  // Devin：同样只有启动器
  write(path.join(L, 'devin', 'cli', '_versions', '1.0.0', 'devin.exe'), 1000);
  write(path.join(L, 'devin', 'cli', 'bin', 'devin.exe'), 100);
  // Cursor Agent：启动脚本能读出当前版本
  write(path.join(L, 'cursor-agent', 'versions', '2026.09.02-c22c1a3', 'cursor-agent.exe'), 2500);
  write(path.join(L, 'cursor-agent', 'cursor-agent.ps1'), 100);
  fs.writeFileSync(path.join(L, 'cursor-agent', 'cursor-agent.ps1'),
    '$p = Join-Path $PSScriptRoot "versions\\2026.09.02-c22c1a3\\cursor-agent.exe"\n& $p');
  // 工具根（只验证存在性/条目数）
  write(path.join(H, '.cursor', 'argv.json'), 10);
  write(path.join(H, '.gemini', 'settings.json'), 10);
  write(path.join(H, '.codebuddy', 'config.json'), 10);
  // Claude 会话：一个新、一个 120 天前
  const cp = path.join(H, '.claude', 'projects', 'E--x');
  write(path.join(cp, 'new.jsonl'), 1000);
  write(path.join(cp, 'old.jsonl'), 2000);
  old(path.join(cp, 'old.jsonl'), 120);
  write(path.join(cp, 'memory', 'm.jsonl'), 300);   // memory 目录被路径策略拒绝，不计入
  // Codex rollout：一个新、一个 200 天前
  const cs = path.join(H, '.codex', 'sessions', '2026', '10', '18');
  write(path.join(cs, 'rollout-new.jsonl'), 1500);
  write(path.join(cs, 'rollout-old.jsonl'), 2500);
  old(path.join(cs, 'rollout-old.jsonl'), 200);
  const ca = path.join(H, '.codex', 'archived_sessions', '2026', '01', '01');
  write(path.join(ca, 'rollout-archived.jsonl'), 500);
  // opencode 会话数据库（只看大小）
  write(path.join(H, '.local', 'share', 'opencode', 'opencode.db'), 7000);
  write(path.join(H, '.local', 'share', 'opencode', 'opencode.db-wal'), 300);
});

test.after(() => { try { fs.rmSync(FX, { recursive: true, force: true }); } catch { /* 清理失败不影响断言 */ } });

const CONFIG = {
  spaceDefaults: { concurrency: 4 },
  ai: { versionKeep: 2, retentionDays: { codex: 120, claude: 90 } },
  spaceTargets: [{ id: 'codex-home', path: '%USERPROFILE%\\.codex', category: 'session', tier: 'C' }],
};

function ctxOf() {
  return U.createContext({ config: CONFIG, phase: 'agents' });
}

test('collect：5 个版本根、current/pin、运行中排除、旧版本与超龄会话', async () => {
  const ctx = ctxOf();
  const procs = [{ pid: 42, exePath: path.join(H, '.codex', 'packages', 'standalone', 'releases', '1.1.0-x', 'bin', 'codex.exe') }];
  const data = await AI.collect(ctx, { config: CONFIG, env: ENV, procs, now: Date.now(), budgetMs: 15000 });

  const root = id => data.versions.roots.find(r => r.id === id);
  const cs = root('codex-standalone');
  assert.equal(cs.exists, true);
  assert.equal(cs.current, '1.2.0-x');
  assert.equal(cs.currentSource, 'current-link');
  assert.equal(cs.pinVerified, true);
  assert.equal(cs.versions.length, 3);
  assert.equal(cs.versions.find(v => v.name === '1.2.0-x').isCurrent, true);
  assert.equal(cs.versions.find(v => v.name === '1.1.0-x').running, true);
  assert.equal(cs.versions.find(v => v.name === '1.1.0-x').keep, true);
  assert.equal(cs.oldCount, 1, '1.0 旧；1.1 运行中保留；1.2 当前保留');
  assert.ok(cs.oldBytes > 0);

  const as = root('codex-app-server');
  assert.equal(as.current, '1.0.0-x');
  assert.equal(as.oldCount, 1, '0.9 旧');

  const cc = root('claude-code');
  assert.equal(cc.pinVerified, false);
  assert.equal(cc.current, null);
  assert.equal(cc.oldCount, 0, '当前版本未确认时不判定旧版本');
  assert.equal(cc.versions.filter(v => v.keep).length, 2);

  const ca = root('cursor-agent');
  assert.equal(ca.current, '2026.09.02-c22c1a3');
  assert.equal(ca.currentSource, 'launcher-script');
  assert.equal(ca.pinVerified, true);

  const dv = root('devin');
  assert.equal(dv.pinVerified, false);
  assert.equal(dv.oldCount, 0);
  assert.ok(data.versions.pinUnknown.some(x => x.id === 'devin'));

  assert.equal(data.versions.oldCount, 2, 'codex standalone 1 个 + app-server 1 个');
  assert.ok(data.versions.oldBytes >= 7000);

  const tool = id => data.tools.find(t => t.id === id);
  assert.equal(tool('codex-home').exists, true);
  assert.equal(tool('codex-home').spaceTargetId, 'codex-home');
  assert.equal(tool('codex-home').spaceCoverage, 'full');
  assert.equal(tool('cursor-home').exists, true);
  assert.equal(tool('ollama-home').exists, false, '不存在的根记 false，而不是不报');

  assert.equal(data.sessions.claude.files, 2);
  assert.equal(data.sessions.claude.bytes, 3000);
  assert.equal(data.sessions.claude.staleFiles, 1);
  assert.equal(data.sessions.claude.staleBytes, 2000);
  assert.equal(data.sessions.claude.retentionDays, 90);
  assert.equal(data.sessions.claude.rejected, 1, 'memory 下的 .jsonl 被路径策略拒绝');
  assert.equal(data.sessions.codex.files, 3, '2 个 active + 1 个 archived');
  assert.equal(data.sessions.codex.staleFiles, 1);
  assert.equal(data.sessions.codex.archived.files, 1);
  assert.equal(data.sessions.codex.retentionDays, 120);
  assert.equal(data.sessions.opencode.dbBytes, 7000);
  assert.equal(data.sessions.opencode.walBytes, 300);
  assert.equal(data.complete, true);
});

test('readPinCurrent：启动脚本只引用一个版本才确认；多个版本不冒充当前版本', async () => {
  const relRoot = path.join(H, '.multi', 'releases');
  write(path.join(relRoot, '1.0.0', 'x'), 10);
  write(path.join(relRoot, '1.1.0', 'x'), 10);
  const script = path.join(H, '.multi', 'launcher.ps1');
  write(script, 10);
  fs.writeFileSync(script, '$v = @("versions\\1.0.0\\a.exe", "versions\\1.1.0\\a.exe")\n');
  const desc = {
    root: { base: 'userProfile', rel: '.multi\\releases' },
    pin: { kind: 'launcher-script', path: { base: 'userProfile', rel: '.multi\\launcher.ps1' } },
  };
  const ctx = ctxOf();
  const root = AIR.resolveRoot(desc.root, ENV);
  const multi = await AI.readPinCurrent(desc, ['1.0.0', '1.1.0'], ctx, ENV, root);
  assert.equal(multi.verified, false);
  assert.match(multi.reason, /多个版本/);
  assert.equal(multi.current, null);

  fs.writeFileSync(script, '$v = "versions\\1.1.0\\a.exe"\n');
  const one = await AI.readPinCurrent(desc, ['1.0.0', '1.1.0'], ctx, ENV, root);
  assert.equal(one.verified, true);
  assert.equal(one.current, '1.1.0');
});

test('collect：时间预算耗尽时如实标未完成，不把未测版本当 0', async () => {
  const ctx = ctxOf();
  const data = await AI.collect(ctx, { config: CONFIG, env: ENV, procs: [], now: Date.now(), budgetMs: 1 });
  assert.equal(data.complete, false);
  assert.ok(ctx.limits.some(l => l.includes('预算')), '预算耗尽要有可见限制');
  for (const r of data.versions.roots) {
    for (const v of r.versions) {
      if (v.measured === false) assert.equal(v.allocatedBytes, null, '未测版本不能记 0');
    }
  }
});

test('walkSessions：只统计匹配文件，超龄按 mtime，拒绝访问不吞成 0', async () => {
  const ctx = ctxOf();
  const root = path.join(H, '.claude', 'projects');
  const s = await AI.walkSessions(root, {
    match: n => /\.jsonl$/i.test(n), maxFiles: 10, maxDirs: 10, deadline: Date.now() + 5000,
    stats: { retentionDays: 90, now: Date.now() }, env: ENV, gateKind: 'claude-transcript',
  });
  assert.equal(s.files, 2);
  assert.equal(s.staleFiles, 1);
  assert.equal(s.bytes, 3000);
  assert.equal(s.rejected, 1);

  const orig = fs.promises.readdir;
  fs.promises.readdir = async p => {
    if (path.resolve(p) === path.resolve(root)) { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; }
    return orig.call(fs.promises, p);
  };
  try {
    const denied = await AI.walkSessions(root, {
      match: n => /\.jsonl$/i.test(n), maxFiles: 10, maxDirs: 10, deadline: Date.now() + 5000,
      stats: { retentionDays: 90, now: Date.now() },
    });
    assert.equal(denied.denied, 1);
    assert.equal(denied.files, 0, '读不到时不能记成 0 个文件并声称完整');
  } finally { fs.promises.readdir = orig; }
});
