'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const U = require('../src/util');
const E = require('../src/elevated');

test('runElevated stages and hashes the repository script, then launches only PowerShell 7 with UAC', async t => {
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
  const result = await E.runElevated({ ps1Path: source, outFile: out, scanId: '20261018-120000', spawnFn, tmpDir: root, timeoutMs: 2000 });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(spawned.file, U.PWSH);
  assert.equal(spawned.options.windowsHide, false);
  const command = spawned.args.at(-1);
  assert.match(command, /-Verb RunAs/);
  assert.match(command, /-File/);
  assert.match(command, /-OutFile/);
  assert.match(command, /'C:\\Program Files\\PowerShell\\7\\pwsh\.exe'/);
  assert.match(command, /'".*health-rel-20261018-120000\.ps1"'/);
  assert.match(command, /'".*health-rel\.json"'/);
  assert.equal(fs.existsSync(path.join(root, 'health-rel-20261018-120000.ps1')), false, 'staged script removed after process exits');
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
