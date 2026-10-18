'use strict';
// 在场感知：纯状态机 + 三值判定。这里没有消息循环，也没有任何"暂停/降级"的权力——测试把这条钉住。

const test = require('node:test');
const assert = require('node:assert');
const P = require('../src/rules/presence');

test('isAway 是三值的：任一必要条件未知就保持未知，不猜成在场', () => {
  assert.equal(P.isAway({ displayOn: true, sessionLocked: false }), false);
  assert.equal(P.isAway({ displayOn: false, sessionLocked: false }), true);
  assert.equal(P.isAway({ displayOn: true, sessionLocked: true }), true);
  assert.equal(P.isAway({ displayOn: null, sessionLocked: false }), null, '亮屏与否未知时不能宣布在场');
  assert.equal(P.isAway({ displayOn: true, sessionLocked: null }), null);
  assert.equal(P.isAway(P.emptyState()), null);
  assert.equal(P.isAway(undefined), null);
});

test('applyMessage 还原厂商消息序列，未知消息原样返回', () => {
  const E = P.WIN_EVENTS;
  let s = P.emptyState();
  let r = P.applyMessage(s, { message: E.WM_WTSSESSION_CHANGE, wParam: E.WTS_SESSION_LOCK });
  s = r.state;
  assert.deepEqual(s, { displayOn: null, sessionLocked: true });
  assert.equal(r.changed, true);

  r = P.applyMessage(s, { message: E.WM_POWERBROADCAST, wParam: E.PBT_POWERSETTINGCHANGE, setting: 0 });
  s = r.state;
  assert.equal(s.displayOn, false, '偏移 20 的 DWORD 为 0 表示熄屏');
  assert.equal(P.isAway(s), true);

  r = P.applyMessage(s, { message: E.WM_POWERBROADCAST, wParam: E.PBT_POWERSETTINGCHANGE, setting: 1 });
  s = r.state;
  assert.equal(s.displayOn, true);
  assert.equal(P.isAway(s), true, '未解锁前仍是离开');

  r = P.applyMessage(s, { message: 0x0112, wParam: 7 });
  assert.equal(r.changed, false);
  assert.deepEqual(r.state, s, '不认识的消息不改动状态');

  r = P.applyMessage(s, { message: E.WM_POWERBROADCAST, wParam: E.PBT_POWERSETTINGCHANGE, setting: 2 });
  assert.equal(r.state.displayOn, true, '既非 0 也非 1 的取值保持原状');

  r = P.applyMessage(s, { message: E.WM_WTSSESSION_CHANGE, wParam: E.WTS_SESSION_UNLOCK });
  assert.equal(P.isAway(r.state), false);
  assert.equal(r.changed, true);
});

test('电源设置只认 GUID_MONITOR_POWER_ON，其他设置不驱动亮屏与否', () => {
  const E = P.WIN_EVENTS;
  const base = { displayOn: true, sessionLocked: false };
  const r = P.applyMessage(base, {
    message: E.WM_POWERBROADCAST, wParam: E.PBT_POWERSETTINGCHANGE,
    guid: '{bae08b81-2d5e-45d8-adf7-23225cb4bc7c}', setting: 0, // 合盖事件，不是显示器电源
  });
  assert.equal(r.changed, false);
  assert.equal(r.state.displayOn, true);

  const ok = P.applyMessage(base, {
    message: E.WM_POWERBROADCAST, wParam: E.PBT_POWERSETTINGCHANGE, guid: P.GUID_MONITOR_POWER_ON.toUpperCase(), setting: 0,
  });
  assert.equal(ok.state.displayOn, false, 'GUID 大小写不敏感');
});

test('derivePresence：查询失败交给采集步骤说明，这里只补"来源没上报"', () => {
  const a = P.derivePresence({ logonUi: { ok: true, present: false }, monitor: { ok: true, count: 1, active: [true] } });
  assert.deepEqual({ away: a.away, lock: a.sessionLocked, disp: a.displayOn }, { away: false, lock: false, disp: true });
  assert.deepEqual(a.limits, [], '两条来源都可用时不制造覆盖缺口');

  const b = P.derivePresence({ logonUi: { ok: true, present: true }, monitor: { ok: true, count: 1, active: [false] } });
  assert.equal(b.away, true);

  const c = P.derivePresence({ logonUi: { ok: false }, monitor: { ok: false } });
  assert.equal(c.sessionLocked, null);
  assert.equal(c.displayOn, null);
  assert.equal(c.away, null);
  assert.deepEqual(c.limits, [], '查询失败的说明由采集步骤负责，避免同一件事写两遍');

  const d = P.derivePresence({ logonUi: { ok: true, present: false }, monitor: { ok: true, count: 0, active: [] } });
  assert.equal(d.displayOn, null, '没有显示器来源时不能当成熄屏');
  assert.equal(d.away, null);
  assert.equal(d.limits.length, 1);
  assert.match(d.limits[0], /不能当成熄屏/);

  const e = P.derivePresence({ logonUi: { ok: true, present: false }, monitor: { ok: true, count: 2, active: [true, null] } });
  assert.equal(e.displayOn, true, '任一显示器亮屏即亮屏');
  const f = P.derivePresence({ logonUi: { ok: true, present: false }, monitor: { ok: true, count: 2, active: [false, null] } });
  assert.equal(f.displayOn, null, '有显示器取值读不到就不宣布熄屏');
  assert.deepEqual(P.derivePresence(undefined).away, null);
});

test('describe 分开表达未采集、未知与判定结果', () => {
  assert.equal(P.describe(null), '未采集');
  assert.equal(P.describe(undefined), '未采集');
  assert.equal(P.describe(P.derivePresence({ logonUi: { ok: true, present: true }, monitor: { ok: true, count: 1, active: [false] } })),
    '锁屏（推断），熄屏；判定为不在场');
  assert.match(P.describe(P.derivePresence({ logonUi: { ok: false }, monitor: { ok: false } })), /^锁屏状态未知，亮屏状态未知；是否在场未知$/);
});

test('权限边界：本模块只给事实，不导出任何严重度、暂停或动作决策', () => {
  assert.deepEqual(Object.keys(P).sort(),
    ['GUID_MONITOR_POWER_ON', 'WIN_EVENTS', 'applyMessage', 'derivePresence', 'describe', 'emptyState', 'isAway']);
  for (const forbidden of ['severity', 'pause', 'action', 'skip', 'decision']) {
    assert.ok(!Object.keys(P).some(k => k.toLowerCase().includes(forbidden)), `不该导出：${forbidden}`);
  }
});
