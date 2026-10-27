'use strict';

// 磁盘低容量迟滞告警：纯模型 + 经 analyze() 的端到端断言（构造数据，不碰真实磁盘）。



const test = require('node:test');

const assert = require('node:assert');

const DP = require('../src/rules/diskPolicy');

const A = require('../src/analysis');



const TH = { diskFreeWarnPct: 15, diskFreeWarnGiB: 60, diskFreeRecoverFactor: 1.5 };

const G = 1024 * 1024 * 1024;

const vol = (freeGiB, totalGiB = 1000) => ({ sizeBytes: totalGiB * G, freeBytes: freeGiB * G });



test('告警线与既有语义一致（比例或绝对量任一不达标）', () => {

  assert.equal(DP.isLow(vol(160), TH), false);

  assert.equal(DP.isLow(vol(140), TH), true);   // 14% < 15%

  assert.equal(DP.isLow(vol(50), TH), true);    // 绝对量也破线

  assert.equal(DP.isLow({ sizeBytes: 0, freeBytes: 0 }, TH), false, '拿不到容量不当作告警');

});



test('恢复线按 factor 放大，且两条都要满足', () => {

  assert.equal(DP.hasRecovered(vol(230), TH), true);   // 23% ≥ 22.5% 且 230 ≥ 90

  assert.equal(DP.hasRecovered(vol(160), TH), false, '回到告警线之上但未到恢复线，不算恢复');

  const small = { sizeBytes: 200 * G, freeBytes: 40 * G };

  assert.equal(DP.hasRecovered(small, TH), false, '比例够但绝对量不够 → 未恢复');

});



test('迟滞迁移：临界抖动不解除告警', () => {

  let st = null;

  st = DP.evaluate(vol(160), TH, st && st.alert); assert.equal(st.alert, false);

  st = DP.evaluate(vol(140), TH, false); assert.equal(st.alert, true); assert.equal(st.held, false);

  const held = DP.evaluate(vol(170), TH, true);

  assert.equal(held.alert, true, '170GiB 已回到告警线之上但未到恢复线 → 继续告警');

  assert.equal(held.held, true);

  const off = DP.evaluate(vol(240), TH, true);

  assert.equal(off.alert, false); assert.equal(off.recovered, true);

});



test('prevAlertedFrom 取历史里该盘符最新一行', () => {

  const tail = [

    { at: '2026-10-16T00:00:00.000Z', volumes: [{ letter: 'C:', sizeBytes: 1000 * G, freeBytes: 100 * G }] },

    { at: '2026-10-18T00:00:00.000Z', volumes: [{ letter: 'C:', sizeBytes: 1000 * G, freeBytes: 400 * G }] },

    { at: '2026-10-17T00:00:00.000Z', volumes: [{ letter: 'D:', sizeBytes: 1000 * G, freeBytes: 100 * G }] },

  ];

  assert.equal(DP.prevAlertedFrom(tail, 'C:', TH), false, '最新一行 400GiB 不告警');

  assert.equal(DP.prevAlertedFrom(tail, 'D:', TH), true);

  assert.equal(DP.prevAlertedFrom(tail, 'E:', TH), null, '历史里没有这块盘 → 未知，不当作已告警');

  assert.equal(DP.prevAlertedFrom(null, 'C:', TH), null);

});



const scanWith = (letter, freeGiB) => ({

  schema: 2, id: 'x', sections: {

    system: { status: 'ok', data: { volumes: [{ letter, sizeBytes: 1000 * G, freeBytes: freeGiB * G, freePct: (freeGiB / 1000) * 100 }], physicalDisks: [], sharedDiskGroups: [] } },

  },

});

const diskFindings = (a) => (a.findings || []).filter(f => String(f.id).startsWith('disk-low-'));



test('analyze：无历史时按告警线判定', () => {

  assert.equal(diskFindings(A.analyze(scanWith('C:', 140), {})).length, 1);

  assert.equal(diskFindings(A.analyze(scanWith('C:', 160), {})).length, 0);

});



test('analyze：上次已告警时靠迟滞保持，并说明恢复线', () => {

  const tail = [{ at: '2026-10-18T00:00:00.000Z', volumes: [{ letter: 'C:', sizeBytes: 1000 * G, freeBytes: 140 * G }] }];

  const f = diskFindings(A.analyze(scanWith('C:', 170), {}, tail));

  assert.equal(f.length, 1, '170GiB 高于告警线但低于恢复线，应保持告警');

  assert.match(f[0].detail, /恢复线/);

  assert.match(f[0].detail, /22\.5%|90 GiB/);

  const cleared = diskFindings(A.analyze(scanWith('C:', 400), {}, tail));

  assert.equal(cleared.length, 0, '越过恢复线后解除');

});



test('analyze：关闭迟滞（factor=1）时退回一次性判定语义', () => {

  const cfg = { thresholds: { diskFreeRecoverFactor: 1 } };

  const tail = [{ at: '2026-10-18T00:00:00.000Z', volumes: [{ letter: 'C:', sizeBytes: 1000 * G, freeBytes: 140 * G }] }];

  assert.equal(diskFindings(A.analyze(scanWith('C:', 160), cfg, tail)).length, 0, 'factor=1 时恢复线等于告警线，回到线上即解除');

  assert.equal(diskFindings(A.analyze(scanWith('C:', 140), cfg, tail)).length, 1, 'factor=1 时仍低于告警线 → 照旧告警');

});


test('prevAlertedFrom 重放保持区间：告警之后一直没到恢复线，不能提前解除', () => {

  const tail = [

    { at: '2026-10-16T00:00:00.000Z', volumes: [{ letter: 'C:', sizeBytes: 1000 * G, freeBytes: 100 * G }] },  // 低于告警线

    { at: '2026-10-17T00:00:00.000Z', volumes: [{ letter: 'C:', sizeBytes: 1000 * G, freeBytes: 170 * G }] },  // 保持区间（仅看这一行 isLow=false）

    { at: '2026-10-18T00:00:00.000Z', volumes: [{ letter: 'C:', sizeBytes: 1000 * G, freeBytes: 200 * G }] },  // 仍未到恢复线 225GiB

  ];

  assert.equal(DP.prevAlertedFrom(tail, 'C:', TH), true, '只看最后一行会把迟滞状态丢掉');
});

