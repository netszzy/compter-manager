'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { execFile } = require('node:child_process');

const run = port => new Promise(resolve => {
  execFile(process.execPath, [path.join(__dirname, '../scripts/smoke-ui.js'), '--port', String(port)],
    { windowsHide: true, timeout: 10000 }, (error, stdout, stderr) => resolve({ code: error?.code || 0, stdout, stderr }));
});

test('smoke rejects an occupied port before launching or contacting an existing service', async t => {
  let contacted = false;
  const server = net.createServer(socket => { contacted = true; socket.destroy(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const r = await run(server.address().port);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /EADDRINUSE/);
  assert.equal(contacted, false);
});

test('smoke rejects an invalid port without launching the browser', async () => {
  const r = await run(0);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /1–65535/);
});
