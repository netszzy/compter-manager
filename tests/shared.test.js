'use strict';
// web/shared 前后端共享模块（4.0 Phase 1）：后端经 require(esm) 引用，浏览器直接 import。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SHARED = path.join(__dirname, '..', 'web', 'shared');
const F = require('../web/shared/format.js');
const MS = require('../web/shared/measure.js');
const L = require('../web/shared/labels.js');
const P = require('../web/shared/phrases.js');
const M = require('../web/shared/metrics.js');
const S = require('../web/shared/sections.js');
const { normalizeExpect } = require('../src/input');
const A = require('../src/actions');

test('formatBytes：自动单位的进位边界与下界前缀，未知不写成 0', () => {
  assert.equal(F.formatBytes(0), '0 B');
  assert.equal(F.formatBytes(1023), '1023 B');
  assert.equal(F.formatBytes(1024), '1.0 KiB');
  assert.equal(F.formatBytes(F.MiB - 1), '1,024.0 KiB');
  assert.equal(F.formatBytes(F.MiB), '1.00 MiB');
  assert.equal(F.formatBytes(F.GiB - F.MiB), '1,023.00 MiB');
  assert.equal(F.formatBytes(F.GiB), '1.00 GiB');
  assert.equal(F.formatBytes(1536 * F.GiB), '1,536.00 GiB');
  assert.equal(F.formatBytes(2 * F.GiB, true), '至少 2.00 GiB');
  for (const v of [null, undefined, '', 'abc', NaN, Infinity]) assert.equal(F.formatBytes(v), '未知', String(v));
});

test('固定单位与数字写法：与分析层原实现逐字一致（先舍入到两位再定小数）', () => {
  assert.equal(F.formatGiB(0.004 * F.GiB), '0.00 GiB');
  assert.equal(F.formatGiB(43.105 * F.GiB), '43.11 GiB');
  assert.equal(F.formatMiB(187.456 * F.MiB), '187.46 MiB');
  assert.equal(F.formatNumber(1234567.891), '1,234,567.89');
  assert.equal(F.formatNumber(-1234.5, 0), '-1,235');
  assert.equal(F.formatInt(9876543.4), '9,876,543');
  assert.equal(F.formatGiB(null), '未知');
  assert.equal(F.formatPct(12.345), '12.3%');
  assert.equal(F.formatDuration(65000), '1 分 5 秒');
});

test('measureState：已知 / 下界 / 未知 / 不存在 / 本次未采集，0 字节在不完整时是未知', () => {
  const cases = [
    [null, 'uncollected', null],
    [{ exists: false }, 'missing', 0],
    [{ allocatedBytes: 10, complete: true, denied: 0 }, 'known', 10],
    [{ allocatedBytes: 10, complete: false, denied: 0 }, 'lower', 10],
    [{ allocatedBytes: 10, complete: true, denied: 2 }, 'lower', 10],
    [{ allocatedBytes: 0, complete: false, denied: 0 }, 'unknown', null],
    [{ allocatedBytes: 0, complete: true, denied: 1 }, 'unknown', null],
    [{ complete: true }, 'unknown', null],
    [{ allocatedBytes: 0, complete: true, denied: 0 }, 'known', 0],
  ];
  for (const [m, state, bytes] of cases) {
    const s = MS.measureState(m);
    assert.deepEqual([s.state, s.bytes], [state, bytes], JSON.stringify(m));
  }
  assert.equal(MS.measureText({ allocatedBytes: 0, complete: true, denied: 1 }, F.formatGiB), '未知（当前权限无法读取）');
  assert.equal(MS.measureText({ allocatedBytes: F.GiB, complete: false }, F.formatBytes), '至少 1.00 GiB');
  assert.equal(MS.measureText({ logicalBytes: F.MiB, complete: true }, F.formatBytes, 'logicalBytes'), '1.00 MiB');
});

test('标签按语境分表：同一个状态值在区块、Agent、任务里的说法各自唯一', () => {
  assert.equal(L.SECTION_STATUS_LABEL.ok, '完成');
  assert.equal(L.SECTION_STATUS_LABEL.skipped, '未运行');
  assert.equal(L.AGENT_STATUS_LABEL.ok, '正常');
  assert.equal(L.AGENT_STATUS_LABEL.missing, '未找到');
  assert.equal(L.SECTION_STATUS_LABEL.missing, '缺失');
  assert.equal(L.taskStateLabel('Disabled'), '已禁用');
  assert.equal(L.taskStateLabel('Weird'), '状态 Weird');
  assert.equal(L.taskStateLabel(''), '状态未知');
  assert.deepEqual([...L.SEVERITY_ORDER], ['high', 'medium', 'low', 'info']);
  assert.deepEqual(S.SECTION_IDS, ['system', 'processes', 'devenv', 'agents', 'git', 'space', 'health']);
  assert.equal(P.rollbackPhrase('0123456789abcdef'), '回滚 012345');
  assert.equal(new Set(M.TREND_METRICS.map(m => m.key)).size, M.TREND_METRICS.length, '趋势指标 key 唯一');
});

test('共享模块零依赖、无顶层 await（否则后端 require(esm) 会失败）', () => {
  for (const f of fs.readdirSync(SHARED).filter(n => n.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(SHARED, f), 'utf8');
    assert.ok(!/^\s*import\s/m.test(src), `${f} 不得 import`);
    assert.ok(!/^\s*(const|let|var)?[^/\n]*\bawait\b/m.test(src.replace(/\/\/.*$/gm, '')), `${f} 不得有顶层 await`);
  }
});

test('前端从共享模块导入的每个名字都真实存在（导入名写错会让整个页面白屏）', () => {
  const dirs = [path.join(__dirname, '..', 'web', 'js', 'views'), path.join(__dirname, '..', 'web', 'js')];
  const files = dirs.flatMap(d => fs.readdirSync(d).filter(n => n.endsWith('.js')).map(n => path.join(d, n)));
  let seen = 0;
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    for (const [, names, spec] of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*'(\.{1,2}\/shared\/[\w.]+)'/g)) {
      seen++;
      const mod = require(path.resolve(path.dirname(file), spec));
      for (const n of names.split(',').map(x => x.trim()).filter(Boolean)) {
        assert.ok(Object.prototype.hasOwnProperty.call(mod, n), `${path.relative(__dirname, file)}：${spec} 没有导出 ${n}`);
      }
    }
  }
  assert.ok(seen >= 5, `应能解析到前端的共享导入（实际 ${seen} 处）`);
});

test('预演清单清洗：只保留 { actionId, params }；非数组为 undefined；不会凭空加条目', () => {
  assert.equal(normalizeExpect(undefined), undefined);
  assert.equal(normalizeExpect({ actionId: 'x' }), undefined);
  assert.deepEqual(normalizeExpect([
    { actionId: 'build.quarantine', params: { path: 'E:\\a' }, extra: 1 },
    { actionId: 42 }, null, 'export.report',
    { actionId: 'export.report', params: 'bad' },
  ]), [
    { actionId: 'build.quarantine', params: { path: 'E:\\a' } },
    { actionId: 'export.report', params: {} },
  ]);
});

test('回滚闸门：列表里的 canRollback 与 rollback() 用同一判断', () => {
  const base = { actionId: 'build.quarantine', status: 'succeeded', undo: { moves: [] } };
  assert.equal(A.rollbackBlocker(base), null);
  assert.equal(A.rollbackBlocker({ ...base, status: 'verify-failed' }), null, '半途失败但留有 undo 的也能恢复');
  assert.equal(A.rollbackBlocker({ ...base, undo: null }).code, 'NO_UNDO');
  assert.equal(A.rollbackBlocker({ ...base, status: 'started' }).code, 'NOT_FINISHED');
  assert.equal(A.rollbackBlocker({ ...base, rolledBack: true }).code, 'ROLLED_BACK');
  assert.equal(A.rollbackBlocker({ ...base, purgeRemoved: ['x'] }).code, 'PURGED');
  assert.equal(A.rollbackBlocker({ ...base, actionId: 'cache.npm-clean' }).code, 'NO_ROLLBACK');
  assert.equal(A.rollbackBlocker(null).code, 'NO_RECORD');
});
