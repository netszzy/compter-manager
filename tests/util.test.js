'use strict';
// 共享底座的只读与取消边界：git filter 中和、白名单、预先取消的 signal、runShim 字符校验。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const U = require('../src/util');

const ROOT = path.join(U.DIRS.tmp, 'test-util', `run-${process.pid}`);

test.after(() => fs.rmSync(path.join(U.DIRS.tmp, 'test-util'), { recursive: true, force: true }));

test('git status 不执行仓库配置的 clean filter（防 git-lfs 等外部命令）', async () => {
  const repo = path.join(ROOT, 'filter-repo');
  fs.mkdirSync(repo, { recursive: true });
  const marker = path.join(ROOT, 'clean-ran.txt');
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' });
  g('init', '-q');
  g('config', 'user.email', 't@example.invalid');
  g('config', 'user.name', 't');
  g('config', 'core.autocrlf', 'false');
  // filter 命令执行时会写 marker；node 路径与 marker 路径都经环境变量传入，避免引号转义问题
  g('config', 'filter.probe.clean', 'node -e "require(\'fs\').appendFileSync(process.env.CM_MARKER,\'ran\')" && cat');
  g('config', 'filter.probe.required', 'true');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt filter=probe\n');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
  process.env.CM_MARKER = marker;
  g('add', '.');
  g('commit', '-q', '-m', 'init');
  if (fs.existsSync(marker)) fs.unlinkSync(marker); // 提交时运行过一次，这里清掉
  await new Promise(r => setTimeout(r, 1200));
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hellp\n'); // 同长度改写，迫使 status 比对内容
  const res = await U.git(repo, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal']);
  assert.strictEqual(res.code, 0, res.stderr);
  assert.ok(res.filtersNeutralized.includes('probe'));
  assert.ok(!fs.existsSync(marker), 'clean filter must not run during read-only status');
  assert.match(res.stdout, /a\.txt/);
  // 阳性对照：不加中和的原生 status 确实会运行这个 filter，证明上面的断言不是空转
  g('--no-optional-locks', 'status', '--porcelain');
  delete process.env.CM_MARKER;
  assert.ok(fs.existsSync(marker), 'positive control: plain git status should run the probe filter');
});

test('git 白名单拒绝 log/diff 与危险选项', () => {
  assert.throws(() => U.git('.', ['log', '-p']), /not allowed/);
  assert.throws(() => U.git('.', ['diff']), /not allowed/);
  assert.throws(() => U.git('.', ['config', 'user.name', 'x']), /read-only/);
  assert.throws(() => U.git('.', ['ls-files', '--output=x']), /not allowed/);
  assert.throws(() => U.git('.', ['worktree', 'prune']), /only/);
});

test('预先取消的 signal 不再启动子进程', async () => {
  const ac = new AbortController();
  ac.abort();
  const t0 = Date.now();
  const res = await U.run(process.execPath, ['-e', 'setTimeout(()=>{},4000)'], { timeoutMs: 30000, signal: ac.signal });
  assert.strictEqual(res.code, -1);
  assert.ok(res.timedOut);
  assert.ok(Date.now() - t0 < 1000);
});

test('runShim 拒绝含 ! 或 cmd 元字符的路径', () => {
  assert.throws(() => U.runShim(String.raw`C:\tools!x!\npm.cmd`, ['--version']), /unsafe shim path/);
  assert.throws(() => U.runShim(String.raw`C:\a&b\npm.cmd`, []), /unsafe shim path/);
  assert.throws(() => U.runShim(String.raw`C:\ok\npm.cmd`, ['a b']), /unsafe shim argument/);
});
