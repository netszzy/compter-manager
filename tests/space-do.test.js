'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const U = require('../src/util');
const space = require('../src/collectors/space');

function ctx() {
  const out = { evidence: [], limits: [], errors: [], aborted: () => false,
    addEvidence: (label, res, extra) => out.evidence.push({ label, res, extra }),
    addLimit: x => out.limits.push(x), addError: (s, e) => out.errors.push({ s, e }) };
  return out;
}

test('DO 只读枚举：成功时返回数量/合计/前 50 个明细，不写 SourceURL', async () => {
  const orig = U.pwshJson;
  U.pwshJson = async () => ({ ok: true, data: { ok: true, count: 15, totalBytes: 5873263388,
    files: [{ fileId: 'a', fileSize: 1, fileSizeInCache: 1, isPinned: false, status: 2, sourceUrl: 'should-not-leak' }],
    filesTruncated: false, error: null } });
  try {
    const c = ctx();
    const d = await space.collectDeliveryOptimization(c);
    assert.equal(d.ok, true);
    assert.equal(d.count, 15);
    assert.equal(d.totalBytes, 5873263388);
    assert.equal(d.files.length, 1);
    assert.equal(c.limits.length, 0);
    assert.equal(c.evidence.length, 1);
    assert.doesNotMatch(JSON.stringify(c.evidence), /should-not-leak/);
  } finally { U.pwshJson = orig; }
});

test('DO 枚举失败：大小是未知，不记 0，也不抛异常', async () => {
  const orig = U.pwshJson;
  U.pwshJson = async () => ({ ok: false, data: null, error: 'WMI 不可用' });
  try {
    const c = ctx();
    const d = await space.collectDeliveryOptimization(c);
    assert.equal(d.ok, false);
    assert.equal(d.count, null);
    assert.equal(d.totalBytes, null);
    assert.ok(c.limits.some(x => /传递优化文件大小未知/.test(x) && /不是 0/.test(x)));
    assert.equal(c.errors.length, 0);
  } finally { U.pwshJson = orig; }
});
