'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const U = require('../src/util');
const E = require('../src/elevated');

test('runElevated 把校验值交给提权进程自行核验并执行同一份字节（不落可被替换的暂存脚本）', async t => {
  const root = path.join(U.DIRS.tmp, `elevated-test-${process.pid}-${U.randomId(3)}`);
  fs.mkdirSync(root, { recursive: true });
  const source = E.RELIABILITY_PS1;
  const out = path.join(root, 'health-rel.json');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let spawned = null;
  const spawnFn = (file, args, options) => {
    spawned = { file, args, options };
    const child = new EventEmitter();
    child.pid = 989898;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => { child.stdout.emit('data', Buffer.from('0\r\n')); child.emit('close', 0); });
    return child;
  };
  const result = await E.runElevated({ ps1Path: source, outFile: out, scanId: '20261018-120000', spawnFn, timeoutMs: 2000 });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(spawned.file, U.PWSH);
  assert.equal(spawned.options.windowsHide, false);
  const command = spawned.args.at(-1);
  assert.match(command, /-Verb RunAs/);
  assert.match(command, /-EncodedCommand/);
  assert.doesNotMatch(command, /'-File'|'-OutFile'/, '不得再把可写临时脚本交给提权进程执行');
  assert.match(command, /'C:\\Program Files\\PowerShell\\7\\pwsh\.exe'/);
  // 解出提权进程实际执行的 loader：必须包含仓库脚本的哈希与「先校验、再从同一份字节执行」
  const m = command.match(/-EncodedCommand','([A-Za-z0-9+/=]+)'/);
  assert.ok(m, `命令里应能取出 base64 loader：${command}`);
  const loader = Buffer.from(m[1], 'base64').toString('utf16le');
  const expected = require('crypto').createHash('sha256').update(fs.readFileSync(source)).digest('hex');
  assert.ok(loader.includes(expected), 'loader 必须携带仓库脚本的 SHA-256');
  assert.match(loader, /ReadAllBytes/);
  assert.match(loader, /ScriptBlock\]::Create/);
  assert.match(loader, /exit 91/);
  assert.ok(loader.includes(out.replace(/'/g, "''")), 'loader 必须写入约定 OutFile');
  assert.deepEqual(fs.readdirSync(root).filter(n => n.endsWith('.ps1')), [], '不得残留暂存脚本');
});

test('runElevated does not spawn after a pre-aborted signal', async () => {
  const controller = new AbortController();
  controller.abort();
  let spawned = false;
  const result = await E.runElevated({ ps1Path: E.RELIABILITY_PS1, outFile: path.join(U.DIRS.tmp, 'not-written.json'), signal: controller.signal,
    spawnFn: () => { spawned = true; } });
  assert.equal(spawned, false);
  assert.equal(result.ok, false);
  assert.match(result.error, /aborted before UAC start/);
});

test('runElevated fail-closed rejects an alternate script path', async () => {
  const result = await E.runElevated({ ps1Path: path.join(U.DIRS.tmp, 'other.ps1'), outFile: path.join(U.DIRS.tmp, 'out.json') });
  assert.equal(result.ok, false);
  assert.match(result.error, /拒绝运行非仓库 reliability\.ps1/);
});
