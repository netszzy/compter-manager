'use strict';
// agents 采集器测试：纯解析逻辑 + 在 .tmp 夹具上跑完整流程（版本查询与 pwsh 盘点均打桩，不执行任何外部程序）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const W = require('path').win32;
const U = require('../src/util');
const L = require('../src/collectors/_agents-lib');
const A = require('../src/collectors/agents');

const PATHEXT = L.parsePathext('.COM;.EXE;.BAT;.CMD');
// 各用例清理自己的子目录；最后只在为空时移除标签目录本身
test.after(() => { try { fs.rmdirSync(W.join(U.DIRS.tmp, 'test-agents')); } catch { /* 非空或不存在 */ } });

// ---------- 纯逻辑 ----------

test('classifyEntry：可执行入口、禁用变体与备份文件', () => {
  const c = (n, cmd = 'qwen') => L.classifyEntry(n, cmd, PATHEXT);
  assert.deepEqual(c('qwen.cmd'), { ext: '.cmd', kind: 'wrapper' });
  assert.deepEqual(c('qwen.PS1'), { ext: '.ps1', kind: 'wrapper' });
  assert.deepEqual(c('qwen'), { ext: '', kind: 'wrapper' });
  assert.deepEqual(c('qwen.EXE'), { ext: '.exe', kind: 'native' });
  assert.deepEqual(c('qwen.CMD.disabled-by-qwenfix'), { ext: '.cmd', kind: 'disabled' });
  assert.deepEqual(c('qwen.disabled-by-qwenfix'), { ext: '', kind: 'disabled' });
  assert.deepEqual(c('pnpm.ps1.disabled-by-codex', 'pnpm'), { ext: '.ps1', kind: 'disabled' });
  assert.equal(c('kimi.exe.bak', 'kimi'), null);
  assert.equal(c('agy.exe.bak-1.2.14', 'agy'), null);
  assert.equal(c('qwen-code.cmd'), null);
  assert.equal(c('qwen.json'), null);
});

test('assignShells：cmd 按 PATHEXT，pwsh 同目录 .ps1 优先，bash 取无扩展名/.exe', () => {
  const mk = (p, ext, idx, kind = 'wrapper') => ({ path: p, dir: W.dirname(p), ext, pathIndex: idx, kind, shells: [] });
  const rs = [
    mk('C:\\a\\claude', '', 5), mk('C:\\a\\claude.ps1', '.ps1', 5), mk('C:\\a\\claude.cmd', '.cmd', 5),
    mk('C:\\b\\claude.cmd.disabled-x', '.cmd', 1, 'disabled'),
  ];
  const s = L.assignShells(rs, PATHEXT);
  assert.equal(s.cmd.path, 'C:\\a\\claude.cmd');
  assert.equal(s.pwsh.path, 'C:\\a\\claude.ps1');
  assert.equal(s.bash.path, 'C:\\a\\claude');
  assert.deepEqual(rs[3].shells, [], '禁用变体不参与首选');
  // 更早目录里的 exe 在三个 shell 中都胜出
  const rs2 = [mk('C:\\k\\kimi.exe', '.exe', 2, 'native'), mk('C:\\p\\kimi.ps1', '.ps1', 9), mk('C:\\p\\kimi.cmd', '.cmd', 9)];
  L.assignShells(rs2, PATHEXT);
  assert.deepEqual(rs2[0].shells, ['cmd', 'pwsh', 'bash']);
  assert.deepEqual(rs2[1].shells, []);
});

test('parseWrapperText：npm cmd shim 跳过 node.exe 与 %COMSPEC%，取 .js 目标', () => {
  const text = String.raw`@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\@google\gemini-cli\bundle\gemini.js" %*`;
  const r = L.parseWrapperText(text, 'C:\\x\\pnpm\\bin\\gemini.cmd', { ComSpec: 'C:\\Windows\\system32\\cmd.exe' });
  assert.deepEqual(r, { target: 'C:\\x\\pnpm\\bin\\node_modules\\@google\\gemini-cli\\bundle\\gemini.js', forward: false });
  const ps = '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n$exe=".exe"\n& "$basedir/node$exe"  "$basedir/../global/v11/ab/node_modules/@q/q/cli-entry.js" $args';
  assert.equal(L.parseWrapperText(ps, 'C:\\x\\pnpm\\bin\\q.ps1', {}).target, 'C:\\x\\pnpm\\global\\v11\\ab\\node_modules\\@q\\q\\cli-entry.js');
  assert.equal(L.parseWrapperText('@echo hello', 'C:\\x\\a.cmd', {}), null, '没有路径时返回 null 而不是猜');
  // 省略 SET dp0 的手写包装器、绝对路径转发 shim
  assert.equal(L.parseWrapperText('@"%dp0%\\node.exe" "%dp0%\\lib\\cli.mjs" %*', 'C:\\y\\t.cmd', {}).target, 'C:\\y\\lib\\cli.mjs');
  assert.deepEqual(L.parseWrapperText('@echo off\r\n"E:\\cc\\bin\\real.cmd" %*', 'C:\\y\\fw.cmd', {}), { target: 'E:\\cc\\bin\\real.cmd', forward: true });
  // 包装器指向自身或只出现解释器时不算目标
  assert.equal(L.parseWrapperText('"%~dp0t.cmd" & "C:\\Windows\\System32\\cmd.exe"', 'C:\\y\\t.cmd', {}), null);
  // UNC 目标不进入候选，避免后续 stat/读 package.json 触发 SMB
  assert.equal(L.parseWrapperText(String.raw`"\\server\share\payload.js" %*`, 'C:\\y\\net.cmd', {}), null);
  assert.equal(L.parseWrapperText(String.raw`"%~dp0\node_modules\@q\q\cli.js" --x="\\server\share\secret"`, 'C:\\y\\q.cmd', {}).target,
    'C:\\y\\node_modules\\@q\\q\\cli.js', '参数里的 UNC 不影响本地目标');
});

test('entryTrust：信任绑定实际执行链，不可信包装器不因目标可信而放行', () => {
  const bases = { npm: 'C:\\npm', pnpm: 'C:\\pnpm', standalone: ['C:\\standalone'], programs: ['C:\\Program Files'], home: 'C:\\Users\\u' };
  const trust = (res, b = bases) => A._entryTrust(res, b);
  // 入口本身可信
  assert.equal(trust({ path: 'C:\\npm\\claude.cmd', kind: 'wrapper' }).ok, true);
  // 不可信包装器 + 可信目标：不执行包装器，改为直接执行目标
  const skip = trust({ path: 'C:\\evil\\claude.cmd', kind: 'wrapper', wrapperTarget: 'C:\\Program Files\\Claude\\claude.exe', targetExists: true });
  assert.equal(skip.ok, true);
  assert.equal(skip.execPath, 'C:\\Program Files\\Claude\\claude.exe');
  assert.equal(skip.skippedShim, 'C:\\evil\\claude.cmd');
  assert.notEqual(skip.execPath, 'C:\\evil\\claude.cmd');
  // 可信包装器 + 不可信目标：目标会被 shim 执行，必须拒绝
  assert.equal(trust({ path: 'C:\\npm\\claude.cmd', kind: 'wrapper', wrapperTarget: 'C:\\evil\\payload.exe', targetExists: true }).ok, false);
  // 转发链中间跳不可信也拒绝
  assert.equal(trust({ path: 'C:\\npm\\claude.cmd', kind: 'wrapper', wrapperTarget: 'C:\\npm\\cli.js', targetExists: true,
    wrapperChain: ['C:\\npm\\claude.cmd', 'C:\\evil\\hop.cmd', 'C:\\npm\\cli.js'] }).ok, false);
  // 两头都不可信
  assert.equal(trust({ path: 'C:\\evil\\claude.cmd', kind: 'wrapper', wrapperTarget: 'C:\\evil\\claude.exe', targetExists: true }).ok, false);
  // 用户目录点目录安装
  assert.equal(trust({ path: 'C:\\Users\\u\\.kimi-code\\bin\\kimi.exe', kind: 'native' }).ok, true);
  assert.equal(trust({ path: 'C:\\Users\\u\\Documents\\kimi.exe', kind: 'native' }).ok, false);
});

test('statExists：经过指向 UNC 的 junction 返回未知且不触网；本地 junction 正常跟随', async t => {
  const base = W.join(U.DIRS.tmp, 'test-agents', `stat-${process.pid}-${U.randomId(3)}`);
  fs.mkdirSync(W.join(base, 'real'), { recursive: true });
  fs.writeFileSync(W.join(base, 'real', 'f.txt'), 'x');
  const localLink = W.join(base, 'local-link');
  const netLink = W.join(base, 'net-link');
  try {
    try { fs.symlinkSync(W.join(base, 'real'), localLink, 'junction'); fs.symlinkSync(String.raw`\\server\share`, netLink, 'junction'); }
    catch (e) { t.skip(`无法创建 junction：${e.code}`); return; }
    assert.equal(await L.statExists(W.join(localLink, 'f.txt')), true, '本地 junction 应能跟随');
    assert.equal(await L.statExists(W.join(localLink, 'missing.txt')), false);
    assert.equal(await L.statExists(W.join(netLink, 'f.txt')), null, '指向 UNC 的 junction 必须按未知处理');
  } finally {
    for (const p of [localLink, netLink]) { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* 非目录 */ } }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('pathHasReparse：遇到 junction 不进入目标，普通本地目录返回 false', async t => {
  const base = W.join(U.DIRS.tmp, 'test-agents', `reparse-${process.pid}-${U.randomId(3)}`);
  const target = W.join(base, 'target');
  const link = W.join(base, 'link');
  fs.mkdirSync(target, { recursive: true });
  try { fs.symlinkSync(target, link, 'junction'); } catch (e) { t.skip(`无法创建 junction：${e.code}`); return; }
  try {
    assert.equal((await L.pathHasReparse(link)).reparse, true);
    assert.equal((await L.pathHasReparse(target)).reparse, false);
    assert.equal(await L.statExists(String.raw`\\server\share\package.json`), null, 'UNC 不做 stat');
  } finally {
    try { fs.rmSync(link, { recursive: true, force: true }); } catch { /* 不是目录 */ }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('pickExeVersion / extractVersion / parsePort / matchUninstall', () => {
  assert.equal(L.pickExeVersion('0.2.0.0', '0.2.0-rc.2'), '0.2.0-rc.2');
  assert.equal(L.pickExeVersion('1.19.0.0', '1.19.0'), '1.19.0');
  assert.equal(L.pickExeVersion('3.15.3.8237', '3.15.3.8237'), '3.15.3.8237');
  assert.equal(L.pickExeVersion('0.0.0.0', '1.2.3'), '1.2.3');
  assert.equal(L.pickExeVersion('', '0.0.0.0'), null);
  assert.equal(L.extractVersion('\x1b[32mNode.js v24.20.0\x1b[0m\ncodex-cli 0.162.1\n', ''), '0.162.1');
  assert.equal(L.extractVersion('', 'grok 1.0.52 (stable)'), '1.0.52');
  assert.equal(L.parsePort('const PORT = Number(process.env.PORT || 18080);'), 18080);
  assert.equal(L.parsePort('const PORT = 1;'), null);
  const u = [
    { hive: 'HKCU', name: 'Qoder CN 0.4.7', version: '0.4.7' },
    { hive: 'HKLM', name: 'Qoder CN IDE', version: '1.106.3' },
    { hive: 'HKLM', name: 'Qoder', version: '1.106.3' },
  ];
  const m = L.matchUninstall(u, '^Qoder', 'Qoder');
  assert.equal(m.best.name, 'Qoder');
  assert.equal(m.all.length, 3);
  assert.equal(L.matchUninstall(u, '([', 'x').best, null, '非法正则不抛错');
  assert.equal(L.parsePublisherDn('CN="Anthropic, PBC", O="Anthropic, PBC", L=SF'), 'Anthropic, PBC');
});

// ---------- 夹具上的完整流程 ----------

const FX = W.join(U.DIRS.tmp, `test-agents`, `fx-${process.pid}-${U.randomId(4)}`);
const P = (...s) => W.join(FX, ...s);
function put(rel, content = '') {
  const f = P(...rel.split('/'));
  fs.mkdirSync(W.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content));
  return f;
}
const npmShim = target => String.raw`@ECHO off
SETLOCAL
SET dp0=%~dp0
IF EXIST "%dp0%\node.exe" ( SET "_prog=%dp0%\node.exe" ) ELSE ( SET "_prog=node" )
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules` + '\\' + target + '" %*\n';
const psShim = target => `$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n& "$basedir/node$exe" "$basedir/node_modules/${target.replace(/\\/g, '/')}" $args\n`;
const shShim = target => `#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")\nexec node  "$basedir/node_modules/${target.replace(/\\/g, '/')}" "$@"\n`;

function buildFixture() {
  fs.rmSync(FX, { recursive: true, force: true });
  // machine：Qoder CN IDE 的 code 包装器
  put('PF/Qoder CN IDE/bin/code.cmd', String.raw`@echo off` + '\n' + String.raw`"%~dp0..\Qoder CN IDE.exe" "%~dp0..\resources\app\out\cli.js" %*`);
  put('PF/Qoder CN IDE/Qoder CN IDE.exe', 'MZ');
  // 原生 kimi
  put('home/.kimi-code/bin/kimi.exe', 'MZ');
  put('home/.kimi-code/bin/kimi.exe.bak', 'MZ');
  put('home/.grok/bin/grok.exe', 'MZ');
  // pnpm\bin：kimi 旧包、失效的 gemini、被禁用的 qwen
  const kimiT = String.raw`@moonshot-ai\kimi-code\dist\main.mjs`;
  put('LA/pnpm/bin/kimi.cmd', npmShim(kimiT));
  put('LA/pnpm/bin/kimi.ps1', psShim(kimiT));
  put('LA/pnpm/bin/kimi', shShim(kimiT));
  put('LA/pnpm/bin/node_modules/@moonshot-ai/kimi-code/package.json', { name: '@moonshot-ai/kimi-code', version: '0.22.1', bin: { kimi: 'dist/main.mjs' } });
  put('LA/pnpm/bin/node_modules/@moonshot-ai/kimi-code/dist/main.mjs', '');
  const gemT = String.raw`@google\gemini-cli\bundle\gemini.js`;
  put('LA/pnpm/bin/gemini.cmd', npmShim(gemT));
  put('LA/pnpm/bin/gemini.ps1', psShim(gemT));
  put('LA/pnpm/bin/gemini', shShim(gemT));
  put('LA/pnpm/bin/qwen.CMD.disabled-by-qwenfix', String.raw`@"%~dp0\node.exe"  "%~dp0\..\global\v11\6688-x\node_modules\@qwen-code\qwen-code\cli-entry.js" %*`);
  put('LA/pnpm/global/v11/6688-x/node_modules/@qwen-code/qwen-code/package.json', { name: '@qwen-code/qwen-code', version: '0.21.3', bin: { qwen: 'cli-entry.js' } });
  put('LA/pnpm/global/v11/6688-x/node_modules/@qwen-code/qwen-code/cli-entry.js', '');
  // pnpm 11 布局：哈希名链接指向同级实目录（junction 无需特权）
  fs.symlinkSync(P('LA', 'pnpm', 'global', 'v11', '6688-x'), P('LA', 'pnpm', 'global', 'v11', 'c0d6hash'), 'junction');
  // 转发 shim：用 set "VAR=%LOCALAPPDATA%..." 再 call 桌面自带的 dsh.cmd
  put('ccbin/dsh.cmd', [
    '@echo off', 'rem forwarder "C:\\nowhere\\fake.exe"',
    String.raw`set "DSH_DESKTOP_BIN=%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin"`,
    String.raw`if not exist "%DSH_DESKTOP_BIN%\dsh.cmd" exit /b 9009`,
    String.raw`call "%DSH_DESKTOP_BIN%\dsh.cmd" %*`,
  ].join('\r\n'));
  put('LA/Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd',
    String.raw`"%~dp0..\..\..\..\DeepSeek Harness.exe" --expose-internals "%~dp0..\..\..\app.asar\dsh\cli.js" %*`);
  put('LA/Programs/DeepSeek Harness/DeepSeek Harness.exe', 'MZ');
  put('LA/Programs/DeepSeek Harness/resources/app.asar', 'asar');
  // npm 全局
  const qT = String.raw`@qwen-code\qwen-code\cli-entry.js`;
  put('AD/npm/qwen.cmd', npmShim(qT));
  put('AD/npm/qwen.ps1', psShim(qT));
  put('AD/npm/node_modules/@qwen-code/qwen-code/package.json', { name: '@qwen-code/qwen-code', version: '0.25.1', bin: { qwen: 'cli-entry.js' } });
  put('AD/npm/node_modules/@qwen-code/qwen-code/cli-entry.js', '');
  put('AD/npm/dsh.cmd', npmShim(String.raw`@deepseek-ai\dsh\lib\bin.js`));
  // bin 为字符串时命令名取包名（去掉 scope），不是脚本文件名
  put('AD/npm/node_modules/@deepseek-ai/dsh/package.json', { name: '@deepseek-ai/dsh', version: '0.2.0-rc.2', bin: 'lib/bin.js' });
  put('AD/npm/node_modules/@deepseek-ai/dsh/lib/bin.js', '');
  // 恶意/异常的包目录链接：npm 全局 node_modules 里指向安装基之外，不得被索引为 kimi 的第三份安装
  put('outside/rogue-kimi/package.json', { name: 'rogue-kimi', version: '9.9.9', bin: { kimi: 'rogue.js' } });
  put('outside/rogue-kimi/rogue.js', '');
  fs.symlinkSync(P('outside', 'rogue-kimi'), P('AD', 'npm', 'node_modules', 'rogue-kimi'), 'junction');
  // VS Code
  put('vscode/Microsoft VS Code/bin/code.cmd', String.raw`"%~dp0..\Code.exe" "%~dp0..\abc\resources\app\out\cli.js" %*`);
  put('vscode/Microsoft VS Code/Code.exe', 'MZ');
  // Codex 桌面后端：两个版本目录 + 一个无 codex.exe 的目录
  const oldExe = put('LA/OpenAI/Codex/bin/old111/codex.exe', 'MZ');
  put('LA/OpenAI/Codex/bin/new222/codex.exe', 'MZ');
  fs.mkdirSync(P('LA', 'OpenAI', 'Codex', 'bin', 'empty'), { recursive: true });
  const t = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(oldExe, t, t);
  // 管理工具与 Appx
  put('update/server.js', 'const PORT = Number(process.env.PORT || 18099);\n');
  put('update/start.bat', '@echo off');
  put('appx/Pkg/AppxManifest.xml', '<Package><Properties><PublisherDisplayName>Acme</PublisherDisplayName></Properties><Applications><Application Id="App" Executable="app\\Thing.exe" /></Applications></Package>');
}

function fixtureConfig() {
  return {
    cliAgents: [
      { id: 'kimi', name: 'Kimi', command: 'kimi' },
      { id: 'gemini', name: 'Gemini', command: 'gemini', reinstall: { manager: 'npm', package: '@google/gemini-cli' } },
      { id: 'qwen', name: 'Qwen', command: 'qwen', execVersion: false },
      { id: 'dsh', name: 'dsh', command: 'dsh' },
      { id: 'grok', name: 'Grok', command: 'grok' },
      { id: 'nothere', name: 'None', command: 'nothere' },
    ],
    extraCommands: [{ id: 'code', name: 'code', command: 'code', expect: 'Microsoft VS Code' }],
    desktopApps: [
      { id: 'exeapp', name: 'ExeApp', exe: [P('missing.exe'), P('apps', 'ExeApp', 'ExeApp.exe')] },
      { id: 'appxapp', name: 'AppxApp', appx: '^Acme\\.Thing$' },
      { id: 'qoder', name: 'Qoder', uninstallName: '^Qoder' },
      { id: 'absent', name: 'Absent', exe: [P('none.exe')] },
    ],
    managementTools: [
      { id: 'version-center', name: 'VC', kind: 'version-center', root: P('update'), shortcut: P('Desktop', 'VC.lnk'), start: P('update', 'start.bat'), defaultPort: 18080 },
      { id: 'dash', name: 'Dash', startupShortcut: 'Dash.lnk' },
      { id: 'pe', name: 'PE', exe: [P('pe.exe')], pathCommand: 'pe64' },
      { id: 'wt', name: 'WT', uninstallName: '^WizTree', exe: [P('nowt.exe')], pathCommand: 'WizTree64' },
    ],
  };
}

async function runFixture() {
  buildFixture();
  const config = fixtureConfig();
  const ctx = U.createContext({ config, phase: 'agents' });
  const calls = [];
  let invReq = null;
  const ok = v => ({ attempted: true, ok: true, code: 0, timedOut: false, error: null, version: v });
  const user = [P('ccbin'), P('home', '.kimi-code', 'bin'), P('home', '.kimi-code', 'bin') + '\\', P('home', '.grok', 'bin'),
    P('LA', 'pnpm', 'bin'), P('AD', 'npm'), P('vscode', 'Microsoft VS Code', 'bin'), P('nope')].join(';');
  const data = await A._collect({
    ctx, config, compareProcessPath: false,
    env: { LOCALAPPDATA: P('LA'), APPDATA: P('AD'), USERPROFILE: P('home'), ComSpec: 'C:\\Windows\\system32\\cmd.exe' },
    bases: {
      npm: P('AD', 'npm'), pnpm: P('LA', 'pnpm'), standalone: [P('LA', 'Programs', 'OpenAI', 'Codex')],
      programs: [P('LA', 'Programs'), P('PF')], home: P('home'), codexBackends: P('LA', 'OpenAI', 'Codex', 'bin'),
    },
    readEnv: async () => ({ ok: true, machine: P('PF', 'Qoder CN IDE', 'bin'), user, pathext: '.COM;.EXE;.BAT;.CMD' }),
    runVersion: async res => {
      calls.push(res.path);
      if (/kimi\.exe$/i.test(res.path)) return ok('0.36.0');
      // 不可信目录里的 dsh.cmd 不会被直接执行；工具跳过它，直接跑可信目标 exe
      if (/ccbin\\dsh\.cmd$/i.test(res.path)) return ok('0.2.0-rc.2');
      if (/DeepSeek Harness\.exe$/i.test(res.path)) return ok('0.2.0-rc.2');
      if (/new222\\codex\.exe$/i.test(res.path)) return ok('0.162.0-alpha.17.2');
      return { attempted: true, ok: false, code: 1, timedOut: false, error: 'boom', version: null };
    },
    inventory: async req => {
      invReq = req;
      return {
        ok: true, error: null, data: {
          errors: {},
          uninstall: [
            { hive: 'HKCU', name: 'Qoder CN 0.4.7', version: '0.4.7', location: '', publisher: 'Qoder', icon: 'C:\\X\\Qoder CN\\uninstallerIcon.ico' },
            { hive: 'HKLM', name: 'Qoder', version: '1.106.3', location: 'C:\\Program Files\\Qoder\\', publisher: 'Qoder', icon: 'C:\\Program Files\\Qoder\\Qoder.exe,0' },
            { hive: 'HKLM', name: 'Qoder CN IDE', version: '1.106.3', location: '"C:\\Program Files\\Qoder CN IDE\\"', publisher: 'Alibaba Cloud', icon: '' },
            { hive: 'HKCU', name: 'ExeApp', version: '9.9', location: P('apps', 'ExeApp'), publisher: 'ExeCorp', icon: '' },
          ],
          appx: [
            { name: 'Acme.Thing', version: '1.0.0.0', location: 'C:\\old', publisher: '' },
            { name: 'Acme.Thing', version: '1.2.3.0', location: P('appx', 'Pkg'), publisher: 'CN=ABC, O="Acme, Inc.", C=US' },
          ],
          exes: [
            { path: P('apps', 'ExeApp', 'ExeApp.exe'), productVersion: '0.2.0.0', fileVersion: '0.2.0-rc.2', company: 'GitHub, Inc.' },
            { path: P('pe.exe'), productVersion: '17.14', fileVersion: '17.14', company: 'Sysinternals' },
          ],
          shortcuts: req.shortcuts.map(p => ({ path: p, exists: true, target: P('update', 'start.bat') })),
          startup: [{ name: 'Dash.lnk', path: 'C:\\S\\Dash.lnk', target: 'C:\\Windows\\System32\\wscript.exe' }],
          commands: [{ name: 'pe64', paths: [] }, { name: 'WizTree64', paths: [] }],
          listening: req.ports.map(p => ({ port: p, listening: false })),
        },
      };
    },
  });
  return { data, ctx, calls, invReq };
}

test.describe('agents 夹具完整流程', () => {
  let R;
  test.before(async () => { R = await runFixture(); });
  test.after(() => fs.rmSync(FX, { recursive: true, force: true }));

  const agent = id => R.data.cli.find(a => a.id === id);

  test('pathDirs：machine 在前、重复目录保留序号、不存在的目录标记 exists=false', () => {
    const d = R.data.pathDirs;
    assert.equal(d.length, 9);
    assert.equal(d[0].scope, 'machine');
    assert.ok(d.slice(1).every(x => x.scope === 'user'));
    assert.equal(d[3].dir, P('home', '.kimi-code', 'bin'), '尾部反斜杠被去掉');
    assert.equal(d[8].exists, false);
    assert.equal(d[1].exists, true);
  });

  test('kimi：原生首选 + pnpm 旧包被压住，多份安装为 medium', () => {
    const k = agent('kimi');
    assert.equal(k.primary, P('home', '.kimi-code', 'bin', 'kimi.exe'));
    assert.equal(k.version, '0.36.0');
    assert.equal(k.versionSource, 'exec');
    assert.equal(k.exitCode, 0);
    assert.equal(k.status, 'ok');
    assert.equal(k.resolutions.length, 4, '重复 PATH 目录不重复计入，.bak 不算入口');
    assert.deepEqual(k.resolutions[0].shells, ['cmd', 'pwsh', 'bash']);
    assert.equal(k.resolutions[0].manager, 'native');
    const pn = k.resolutions.find(r => r.ext === '.cmd');
    assert.equal(pn.manager, 'pnpm');
    assert.equal(pn.packageName, '@moonshot-ai/kimi-code');
    assert.equal(pn.packageVersion, '0.22.1');
    assert.equal(pn.targetExists, true);
    assert.equal(k.installs.length, 2);
    // <pnpm>\bin\node_modules 下的包是 npm 以该目录为 prefix 装的，按 npm + prefix 记录
    assert.deepEqual(k.installs.map(i => [i.manager, i.version, i.onPath]), [['native', '0.36.0', true], ['npm', '0.22.1', true]]);
    assert.equal(k.installs[1].npmPrefix, P('LA', 'pnpm', 'bin'));
    assert.equal(k.installs[0].removeCommand, null);
    assert.equal(k.installs[1].removeCommand, `npm uninstall -g @moonshot-ai/kimi-code --prefix "${P('LA', 'pnpm', 'bin')}"`);
    const mi = k.issues.find(i => i.code === 'multiple-installs');
    assert.equal(mi.severity, 'medium');
    // 安装来源标签与分析层共用 web/shared/labels.js 的 MANAGER_LABEL
    assert.match(mi.detail, /用户目录原生程序 0\.36\.0/);
    assert.match(mi.detail, /npm（prefix [^）]*pnpm[^）]*bin） 0\.22\.1/);
    const sh = k.issues.find(i => i.code === 'shadowed');
    assert.equal(sh.severity, 'low');
    assert.equal(sh.paths.length, 3);
  });

  test('包索引不跟随安装基之外的链接', () => {
    assert.equal(agent('kimi').installs.length, 2, '安装基外的 rogue-kimi 不能被当成第三份安装');
    assert.ok(R.ctx.limits.some(l => l.includes('不在 npm/pnpm 安装基内') && l.includes('rogue-kimi')), R.ctx.limits.join('\n'));
  });

  test('gemini：包装器目标缺失 -> broken，列出同目录全部变体，不执行 --version', () => {
    const g = agent('gemini');
    assert.equal(g.status, 'broken');
    assert.equal(g.primary, P('LA', 'pnpm', 'bin', 'gemini.cmd'));
    assert.equal(g.version, null);
    assert.equal(g.exitCode, null);
    const r = g.resolutions.find(x => x.ext === '.cmd');
    assert.equal(r.targetExists, false);
    assert.equal(r.packageName, '@google/gemini-cli');
    assert.equal(r.packageVersion, null);
    const bw = g.issues.find(i => i.code === 'broken-wrapper');
    assert.equal(bw.severity, 'medium');
    assert.equal(bw.paths.length, 3);
    assert.match(bw.detail, /对应包 @google\/gemini-cli 的目录也不存在/);
    assert.deepEqual(g.installs, []);
    assert.ok(!R.calls.some(p => /gemini/i.test(p)));
  });

  test('qwen：execVersion=false 用包元数据；pnpm 包装器已禁用，pnpm 副本不在 PATH 上', () => {
    const q = agent('qwen');
    assert.equal(q.primary, P('AD', 'npm', 'qwen.cmd'));
    assert.equal(q.version, '0.25.1');
    assert.equal(q.versionSource, 'package.json');
    assert.equal(q.exitCode, null);
    assert.ok(!R.calls.some(p => /qwen/i.test(p)));
    const dis = q.resolutions.find(r => r.kind === 'disabled');
    assert.equal(dis.ext, '.cmd');
    assert.deepEqual(dis.shells, []);
    assert.equal(dis.packageVersion, '0.21.3');
    assert.equal(q.issues.find(i => i.code === 'disabled-wrapper').severity, 'info');
    assert.equal(q.issues.find(i => i.code === 'multiple-installs').severity, 'low');
    assert.equal(q.installs.length, 2, 'pnpm 11 的哈希链接与实目录只算一份安装');
    const pn = q.installs.find(i => i.manager === 'pnpm');
    assert.equal(pn.root, P('LA', 'pnpm', 'global', 'v11', '6688-x', 'node_modules', '@qwen-code', 'qwen-code'), '取可读的实目录路径');
    assert.equal(pn.onPath, false);
    assert.equal(pn.version, '0.21.3');
    assert.equal(pn.removeCommand, 'pnpm remove -g @qwen-code/qwen-code');
    assert.equal(q.installs.find(i => i.manager === 'npm').removeCommand, 'npm uninstall -g @qwen-code/qwen-code');
  });

  test('dsh：转发 shim 经 set 变量与 %LOCALAPPDATA% 解析到桌面自带 exe', () => {
    const d = agent('dsh');
    assert.equal(d.primary, P('ccbin', 'dsh.cmd'));
    const r = d.resolutions[0];
    assert.equal(r.wrapperTarget, P('LA', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'));
    assert.equal(r.targetExists, true);
    assert.equal(r.manager, 'desktop-bundled');
    assert.equal(d.version, '0.2.0-rc.2');
    // 执行的是可信目标，不是不可信目录里的包装器（包装器里的额外命令不会运行）
    assert.ok(R.calls.some(p => /DeepSeek Harness\.exe$/i.test(p)), JSON.stringify(R.calls));
    assert.ok(!R.calls.some(p => /ccbin\\dsh\.cmd$/i.test(p)), '不可信的包装器不得被执行');
    assert.deepEqual(d.installs.map(i => [i.manager, i.version]), [['desktop-bundled', '0.2.0-rc.2'], ['npm', '0.2.0-rc.2']]);
    assert.equal(d.issues.find(i => i.code === 'multiple-installs').severity, 'low', '版本一致的双份安装只算 low');
    assert.equal(d.issues.find(i => i.code === 'shadowed'), undefined);
  });

  test('grok：版本查询失败且无包元数据 -> broken；nothere -> missing', () => {
    const g = agent('grok');
    assert.equal(g.status, 'broken');
    assert.equal(g.exitCode, 1);
    const vf = g.issues.find(i => i.code === 'version-query-failed');
    assert.equal(vf.severity, 'medium');
    const n = agent('nothere');
    assert.equal(n.status, 'missing');
    assert.equal(n.primary, null);
    assert.deepEqual(n.resolutions, []);
    assert.deepEqual(n.installs, []);
  });

  test('extraCommands：code 首选解析到 Qoder CN IDE，与期望不符', () => {
    const c = R.data.extraCommands[0];
    assert.equal(c.primary, P('PF', 'Qoder CN IDE', 'bin', 'code.cmd'));
    assert.equal(c.resolvesTo, 'Qoder CN IDE');
    assert.equal(c.matchesExpect, false);
    assert.equal(c.resolutions.length, 2);
    assert.equal(c.resolutions[0].manager, 'desktop-bundled');
  });

  test('codexBackends：只收有 codex.exe 的目录，按修改时间标 isLatest', () => {
    const b = R.data.codexBackends;
    assert.equal(b.length, 2);
    const latest = b.filter(x => x.isLatest);
    assert.equal(latest.length, 1);
    assert.match(latest[0].path, /new222/);
    assert.equal(latest[0].version, '0.162.0-alpha.17.2');
    assert.equal(b.find(x => !x.isLatest).version, null);
  });

  test('desktop：exe / appx / 卸载项三种来源', () => {
    const by = id => R.data.desktop.find(x => x.id === id);
    const e = by('exeapp');
    assert.deepEqual([e.found, e.version, e.source, e.publisher], [true, '0.2.0-rc.2', 'exe', 'ExeCorp']);
    const a = by('appxapp');
    assert.deepEqual([a.version, a.source, a.publisher, a.exePath], ['1.2.3.0', 'appx', 'Acme', P('appx', 'Pkg', 'app', 'Thing.exe')]);
    const q = by('qoder');
    assert.deepEqual([q.version, q.source, q.exePath, q.installLocation], ['1.106.3', 'registry', 'C:\\Program Files\\Qoder\\Qoder.exe', 'C:\\Program Files\\Qoder']);
    assert.equal(by('absent').found, false);
    assert.ok(R.ctx.limits.some(l => l.includes('不以启动器文件版本代表应用版本')));
    assert.ok(R.ctx.limits.some(l => l.includes('匹配到 3 条')));
  });

  test('managementTools：版本中心端口取自 server.js，其余按 exe / 启动项 / 未安装', () => {
    const by = id => R.data.managementTools.find(x => x.id === id);
    const vc = by('version-center');
    assert.equal(vc.installed, true);
    assert.deepEqual([vc.extra.port, vc.extra.portSource, vc.extra.listening, vc.extra.shortcut], [18099, 'server.js', false, true]);
    assert.equal(vc.extra.shortcutTarget, P('update', 'start.bat'));
    assert.deepEqual(R.invReq.ports, [18099]);
    assert.equal(R.invReq.path.split(';')[0], P('PF', 'Qoder CN IDE', 'bin'), 'Get-Command 用注册表 PATH');
    const dash = by('dash');
    assert.deepEqual([dash.installed, dash.extra.source, dash.extra.startupTarget], [true, 'startup', 'C:\\Windows\\System32\\wscript.exe']);
    assert.deepEqual([by('pe').installed, by('pe').version], [true, '17.14']);
    const wt = by('wt');
    assert.equal(wt.installed, false);
    assert.equal(wt.extra.checked.length, 3);
  });

  test('输出字段与契约一致（Resolution / install 不夹带内部字段）', () => {
    const keys = Object.keys(agent('kimi').resolutions[0]).sort();
    assert.deepEqual(keys, ['dir', 'ext', 'kind', 'manager', 'packageName', 'packageVersion', 'path', 'pathIndex', 'shells', 'targetExists', 'wrapperTarget']);
    assert.deepEqual(Object.keys(agent('kimi').installs[0]).sort(), ['manager', 'npmPrefix', 'onPath', 'packageName', 'removeCommand', 'root', 'version']);
    assert.deepEqual(Object.keys(R.data).sort(), ['cli', 'codexBackends', 'desktop', 'extraCommands', 'managementTools', 'pathDirs']);
    assert.equal(R.ctx.errors.length, 0);
  });
});

test('注册表与盘点查询失败：不抛错，记 error/limit，未知状态记 null 而不是 false', async () => {
  const dir = W.join(U.DIRS.tmp, 'test-agents', `fail-${process.pid}-${U.randomId(4)}`);
  fs.mkdirSync(W.join(dir, 'bin'), { recursive: true });
  try {
    fs.writeFileSync(W.join(dir, 'bin', 'zz.exe'), 'MZ');
    const config = {
      cliAgents: [{ id: 'zz', name: 'ZZ', command: 'zz' }],
      desktopApps: [{ id: 'd', name: 'D', exe: [W.join(dir, 'bin', 'zz.exe')] }],
      managementTools: [{ id: 'vc', name: 'VC', kind: 'version-center', root: dir, defaultPort: 18080 }],
    };
    const ctx = U.createContext({ config, phase: 'agents' });
    const data = await A._collect({
      ctx, config, env: { PATH: W.join(dir, 'bin'), PATHEXT: '.EXE;.CMD' },
      bases: { npm: W.join(dir, 'npm'), pnpm: W.join(dir, 'pnpm'), standalone: [W.join(dir, 'bin')], programs: [], home: W.join(dir, 'home'), codexBackends: W.join(dir, 'cx') },
      readEnv: async () => ({ ok: false, error: 'denied' }),
      runVersion: async () => ({ attempted: true, ok: false, code: -1, timedOut: true, error: 'timeout', version: null }),
      inventory: async () => ({ ok: false, error: 'pwsh exit 1', data: null }),
    });
    const z = data.cli[0];
    assert.equal(z.primary, W.join(dir, 'bin', 'zz.exe'));
    assert.equal(z.status, 'broken', '版本查询失败且没有包元数据');
    assert.equal(z.exitCode, -1);
    assert.match(z.issues.find(i => i.code === 'version-query-failed').detail, /超时/);
    assert.deepEqual(data.pathDirs.map(p => [p.scope, p.exists]), [['user', true]]);
    assert.equal(data.desktop[0].found, false);
    const vc = data.managementTools[0];
    assert.deepEqual([vc.installed, vc.extra.port, vc.extra.portSource, vc.extra.listening, vc.extra.shortcut], [true, 18080, 'default', null, null]);
    assert.ok(ctx.errors.some(e => e.step === 'registry-path'));
    assert.ok(ctx.errors.some(e => e.step === 'inventory'));
    assert.ok(ctx.limits.some(l => l.includes('found=false 不代表未安装')));
    assert.ok(ctx.limits.some(l => l.includes('注册表 PATH 读取失败')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('statExists：asar 内部路径记为无法判断，确实缺失记为 false', async () => {
  const dir = W.join(U.DIRS.tmp, 'test-agents', `asar-${process.pid}-${U.randomId(4)}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(W.join(dir, 'app.asar'), 'x');
    assert.equal(await L.statExists(W.join(dir, 'app.asar', 'a', 'cli.js')), null);
    assert.equal(await L.statExists(W.join(dir, 'missing.asar', 'cli.js')), false);
    assert.equal(await L.statExists(W.join(dir, 'app.asar')), true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
