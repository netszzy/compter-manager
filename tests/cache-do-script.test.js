'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const U = require('../src/util');
const { ps } = require('../src/core/ps');

// The only provider commands in the scripts are shadowed before evaluation.
const providerStub = `
$script:calls = @()
function Get-CimInstance {
  param($Namespace, $ClassName, $ErrorAction)
  if ($Namespace -ne 'root/Microsoft/Windows/DeliveryOptimization' -or $ClassName -ne 'MSFT_DeliveryOptimizationFile') { throw 'Unexpected provider query' }
  @(ConvertFrom-Json $env:CM_TEST_FILES)
}
function Invoke-CimMethod {
  param($Namespace, $ClassName, $MethodName, $Arguments, $ErrorAction)
  if ($Namespace -ne 'root/Microsoft/Windows/DeliveryOptimization' -or $ClassName -ne 'MSFT_DeliveryOptimizationFile' -or $MethodName -ne 'Delete') { throw 'Unexpected provider method' }
  if ([string]::IsNullOrWhiteSpace($Arguments.fileId) -or $Arguments.deletePinned -ne $false) { throw 'Unsafe deletion arguments' }
  $script:calls += $Arguments
  [pscustomobject]@{ ReturnValue = if ($Arguments.fileId -eq $env:CM_TEST_FAIL_ID) { 5 } else { 0 } }
}
`;

async function simulate(script, files, env = {}) {
  const wrapper = providerStub + '\n$result = (& {\n' + script
    + '\n} | ConvertFrom-Json)\n[ordered]@{ result = $result; calls = @($script:calls) } | ConvertTo-Json -Depth 8 -Compress';
  const r = await U.pwshJson(wrapper, { timeoutMs: 30000,
    env: { ...process.env, CM_DO_FULL: '', CM_TEST_FAIL_ID: '', CM_TEST_FILES: JSON.stringify(files), ...env } });
  assert.equal(r.ok, true, r.error);
  return r.data;
}

const file = (id, extra = {}) => ({ FileId: id, FileSize: 8192, FileSizeInCache: 4096, IsPinned: false, Status: 2, ...extra });
const targets = ids => JSON.stringify(ids.map(fileId => ({ fileId, bytes: 4096 })));

test('DO script invokes class Delete only with confirmed IDs and deletePinned=false', async () => {
  const r = await simulate(ps('clean-do'), [file('a'), file('b'), file('pinned', { IsPinned: true }), file('new')],
    { CM_DO_FILES: targets(['a', 'b']) });
  assert.equal(r.result.ok, true);
  assert.equal(r.result.deleted, 2);
  assert.deepEqual(r.calls, [{ fileId: 'a', deletePinned: false }, { fileId: 'b', deletePinned: false }]);
});

test('DO script retains partial failure counts and rejects nonzero provider return codes', async () => {
  const r = await simulate(ps('clean-do'), [file('a'), file('b')],
    { CM_DO_FILES: targets(['a', 'b']), CM_TEST_FAIL_ID: 'b' });
  assert.equal(r.result.ok, false);
  assert.equal(r.result.deleted, 1);
  assert.equal(r.result.failed, 1);
  assert.equal(r.result.failures[0].fileId, 'b');
});

for (const [name, files, expected] of [
  ['pinned second file', [file('a'), file('b', { IsPinned: true })], targets(['a', 'b'])],
  ['resized second file', [file('a'), file('b', { FileSizeInCache: 1 })], targets(['a', 'b'])],
  ['missing file', [file('a')], targets(['a', 'b'])],
  ['unknown pin state', [file('a', { IsPinned: null })], targets(['a'])],
  ['empty ID', [file('a')], targets([''])],
  ['duplicate ID', [file('a')], targets(['a', 'A'])],
  ['empty list', [file('a')], '[]'],
  ['malformed list', [file('a')], '{'],
]) {
  test(`DO script validates ${name} before any mutation`, async () => {
    const r = await simulate(ps('clean-do'), files, { CM_DO_FILES: expected });
    assert.equal(r.result.ok, false);
    assert.equal(r.result.deleted, 0);
    assert.deepEqual(r.calls, []);
  });
}

test('DO collector uses bounded summaries but full action snapshots without URLs', async () => {
  const files = Array.from({ length: 60 }, (_, i) => file(`file-${i}`, { SourceURL: 'private-signed-url' }));
  const summary = await simulate(ps('collect-do'), files);
  assert.equal(summary.result.files.length, 50);
  assert.equal(summary.result.filesTruncated, true);
  const full = await simulate(ps('collect-do'), files, { CM_DO_FULL: '1' });
  assert.equal(full.result.files.length, 60);
  assert.equal(full.result.filesTruncated, false);
  assert.deepEqual(full.calls, []);
  assert.doesNotMatch(JSON.stringify(full.result), /private-signed-url|SourceURL/);
});

test('DO collector preserves unknown cached bytes and pin state', async () => {
  const r = await simulate(ps('collect-do'), [file('a', { FileSizeInCache: null, IsPinned: null })], { CM_DO_FULL: '1' });
  assert.equal(r.result.files[0].fileSizeInCache, null);
  assert.equal(r.result.files[0].isPinned, null);
});
