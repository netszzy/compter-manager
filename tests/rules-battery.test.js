'use strict';
// 电池健康纯函数测试：容量健康、功率流向、充电判定、时间/状态文案与分级。
const test = require('node:test');
const assert = require('node:assert/strict');
const B = require('../src/rules/battery');

test('capacityHealth / healthPercent：Mole 的取整与回退口径', () => {
  assert.equal(B.capacityHealth(50000, 60000), 83);
  assert.equal(B.capacityHealth(40000, 50000), 80);
  assert.equal(B.capacityHealth(60000, 50000), 100, '满充高于设计容量时封顶 100');
  assert.equal(B.capacityHealth(0, 50000), null);
  assert.equal(B.capacityHealth(null, 50000), null);
  assert.equal(B.capacityHealth(50000, null), null);
  assert.equal(B.healthPercent(92, 50000, 60000), 92);
  assert.equal(B.healthPercent(null, 50000, 60000), 83);
  assert.equal(B.healthPercent(101, 50000, 60000), 83, '越界报告值不用');
});

test('powerFlow / isActivelyCharging / isCharged：三态与回退', () => {
  assert.equal(B.powerFlow(1500), 'charging');
  assert.equal(B.powerFlow(0), 'idle');
  assert.equal(B.powerFlow(-2000), 'discharging');
  assert.equal(B.powerFlow(null), 'unknown');
  assert.equal(B.isActivelyCharging('charging', false), true);
  assert.equal(B.isActivelyCharging('idle', true), false, '功率计说空闲时不信状态码');
  assert.equal(B.isActivelyCharging('unknown', true), true, '功率未知时回退状态码');
  assert.equal(B.isActivelyCharging('unknown', null), false);
  assert.equal(B.isCharged(100, true, false), true);
  assert.equal(B.isCharged(99, true, false), false);
  assert.equal(B.isCharged(100, true, true), false);
  assert.equal(B.isCharged(100, false, false), false);
});

test('powerWatts / batteryTime / statusLabel / statusCharging', () => {
  assert.equal(B.powerWatts(15500), 15.5);
  assert.equal(B.powerWatts(-20000), 20);
  assert.equal(B.powerWatts(0), null);
  assert.equal(B.powerWatts(null), null);
  assert.equal(B.batteryTime(0), '00:00');
  assert.equal(B.batteryTime(59), '00:59');
  assert.equal(B.batteryTime(3661), '61:01', '小时不进位');
  assert.equal(B.batteryTime(-1), null);
  assert.equal(B.statusLabel(2), '接交流电');
  assert.equal(B.statusLabel(6), '充电中');
  assert.equal(B.statusLabel(99), '状态 99');
  assert.equal(B.statusLabel(null), '状态未知');
  assert.equal(B.statusCharging(6), true);
  assert.equal(B.statusCharging(1), false);
  assert.equal(B.statusCharging(null), null);
});

test('severity：<60 高、<80 中、循环 >=1000 低，不覆盖更高等级', () => {
  assert.equal(B.severity(55, 100), 'high');
  assert.equal(B.severity(75, 100), 'medium');
  assert.equal(B.severity(90, 1200), 'low');
  assert.equal(B.severity(75, 1200), 'medium');
  assert.equal(B.severity(null, null), null);
});
