'use strict';
// 电池健康纯函数：语义取自 E:\cc\Mole 的 findings/08-Status进程与电池.md（Mole 0.14.0）。
// 只做读数派生，不采样、不提权；输入缺失/非法时返回 null（未知不是 0）。

const isNum = v => typeof v === 'number' && Number.isFinite(v);

// Win32_Battery.BatteryStatus（1..9）的稳定含义；10/11 是厂商扩展，未知时显示原值。
const BATTERY_STATUS = {
  1: '放电中', 2: '接交流电', 3: '已充满', 4: '电量低', 5: '电量危急',
  6: '充电中', 7: '充电中（电量低）', 8: '充电中（电量危急）', 9: '充电中（电量偏高）',
};
const CHARGING_STATUS = new Set([6, 7, 8, 9]);

/** Mole BatteryMetrics.CapacityHealth：min(100, round(full*100/design))；两者必须 >0，否则未知。 */
function capacityHealth(fullMilliwattHours, designMilliwattHours) {
  if (!isNum(fullMilliwattHours) || !isNum(designMilliwattHours)) return null;
  if (fullMilliwattHours <= 0 || designMilliwattHours <= 0) return null;
  return Math.min(100, Math.round((fullMilliwattHours * 100) / designMilliwattHours));
}

/** Mole HealthPercent：ReportedHealthPercent ?? CapacityHealth。 */
function healthPercent(reported, fullMilliwattHours, designMilliwattHours) {
  if (isNum(reported) && reported >= 0 && reported <= 100) return Math.round(reported);
  return capacityHealth(fullMilliwattHours, designMilliwattHours);
}

/** Mole PowerFlow：null→unknown；>0→charging；0→idle；<0→discharging（输入单位 mW）。 */
function powerFlow(rateMilliwatts) {
  if (!isNum(rateMilliwatts)) return 'unknown';
  if (rateMilliwatts > 0) return 'charging';
  if (rateMilliwatts === 0) return 'idle';
  return 'discharging';
}

/** Mole IsActivelyCharging：PowerFlow 已知时取 charging，否则回退 Win32 状态。 */
function isActivelyCharging(flow, statusCharging) {
  if (flow === 'charging') return true;
  if (flow === 'idle' || flow === 'discharging') return false;
  return statusCharging === true;
}

/** Mole IsCharged：IsOnAc && !IsCharging && Percent >= 100。 */
function isCharged(percent, onAc, charging) {
  return onAc === true && charging === false && isNum(percent) && percent >= 100;
}

/** Mole PowerWatts：RateMilliwatts 为空或 0 → 未知；否则 abs(rate)/1000。 */
function powerWatts(rateMilliwatts) {
  if (!isNum(rateMilliwatts) || rateMilliwatts === 0) return null;
  return Math.abs(rateMilliwatts) / 1000;
}

/** Mole BatteryTime：秒 → mm:ss（小时不进位，分钟向下取整）。 */
function batteryTime(seconds) {
  if (!isNum(seconds) || seconds < 0) return null;
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${String(h * 60 + m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function statusLabel(status) {
  if (!isNum(status)) return '状态未知';
  return BATTERY_STATUS[status] || `状态 ${status}`;
}

/** 从状态码判断是否在充电；未知状态返回 null（不猜）。 */
function statusCharging(status) {
  if (!isNum(status)) return null;
  if (!(status >= 1 && status <= 9)) return null; // 10/11 是厂商扩展，不能猜成未充电
  return CHARGING_STATUS.has(status);
}

/** 发现分级：健康度 <60 高、<80 中；循环次数 >=1000 只在没有更高等级时给低。 */
function severity(healthPct, cycles) {
  if (isNum(healthPct) && healthPct < 60) return 'high';
  if (isNum(healthPct) && healthPct < 80) return 'medium';
  if (isNum(cycles) && cycles >= 1000) return 'low';
  return null;
}

module.exports = {
  BATTERY_STATUS, capacityHealth, healthPercent, powerFlow, isActivelyCharging, isCharged,
  powerWatts, batteryTime, statusLabel, statusCharging, severity,
};
