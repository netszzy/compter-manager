'use strict';
// 在场感知：逆向自 Mole.Platform.Shell.DisplayPresence（Mole 0.14.0）。
// 本工程只把它当"只读事实"：巡检由任务计划程序在进程外触发，服务内只有窗口空闲退出计时器，
// 没有可暂停的采样循环；所以这里不接原生消息循环、不暂停任何任务、不降级任何发现。

// 厂商用这三个 Windows 消息驱动状态机；保留常量是为了以后接事件源时口径一致。
// WM_POWERBROADCAST=0x0218，其 lParam 指向 POWERBROADCAST_SETTING（GUID + 8 字节对齐填充，DWORD 值在偏移 20）；
// WM_WTSSESSION_CHANGE=0x02B1，wParam 为 WTS_SESSION_LOCK(0x7)/WTS_SESSION_UNLOCK(0x8)。
const WIN_EVENTS = {
  WM_POWERBROADCAST: 0x0218,
  PBT_POWERSETTINGCHANGE: 0x8013,
  WM_WTSSESSION_CHANGE: 0x02B1,
  WTS_SESSION_LOCK: 0x7,
  WTS_SESSION_UNLOCK: 0x8,
};
const GUID_MONITOR_POWER_ON = '{027310f1-4510-4acf-a350-bb013ebb4733}';

function emptyState() {
  return { displayOn: null, sessionLocked: null };
}

/** 三值：任一必要条件未知时返回 null，不能把"没查到"当成在场或离开。 */
function isAway(state) {
  const s = state || emptyState();
  if (s.sessionLocked === true || s.displayOn === false) return true;
  if (s.sessionLocked === false && s.displayOn === true) return false;
  return null;
}

/** 纯 reducer：把一条 Windows 消息并入状态。未知消息原样返回，不猜测。 */
function applyMessage(state, msg) {
  const s = Object.assign(emptyState(), state || {});
  const m = msg || {};
  let next = s;
  if (m.message === WIN_EVENTS.WM_POWERBROADCAST && m.wParam === WIN_EVENTS.PBT_POWERSETTINGCHANGE) {
    // 只有 GUID_MONITOR_POWER_ON 的订阅驱动亮屏与否；调用方若带上别的 guid（合盖电池、电源方案变化等）一律忽略。
    const forMonitor = m.guid === undefined || String(m.guid).toLowerCase() === GUID_MONITOR_POWER_ON;
    if (forMonitor && (m.setting === undefined || m.setting === null || typeof m.setting === 'number')) {
      next = { ...s, displayOn: m.setting === 0 ? false : m.setting === 1 ? true : s.displayOn };
    }
  } else if (m.message === WIN_EVENTS.WM_WTSSESSION_CHANGE) {
    if (m.wParam === WIN_EVENTS.WTS_SESSION_LOCK) next = { ...s, sessionLocked: true };
    else if (m.wParam === WIN_EVENTS.WTS_SESSION_UNLOCK) next = { ...s, sessionLocked: false };
  }
  return { state: next, changed: next.displayOn !== s.displayOn || next.sessionLocked !== s.sessionLocked };
}

/**
 * 只读采集事实 -> 在场状态。facts 来自 system 采集器的 logonUi / monitor 两个步骤：
 * logonUi: { ok, present }；monitor: { ok, count, active }。
 * 缺字段一律按未知处理；查询本身失败（ok:false）由采集步骤的 limit 说明，这里只补"来源没上报"这一类。
 */
function derivePresence(facts) {
  const f = facts || {};
  const lu = f.logonUi || {};
  const mo = f.monitor || {};
  const limits = [];

  const sessionLocked = lu.ok !== true ? null : lu.present === true ? true : lu.present === false ? false : null;
  if (lu.ok === true && sessionLocked === null) limits.push('锁屏来源没有返回可用结果，锁屏与否未知，未知不等于未锁屏');

  // WmiMonitorBasicDisplayParams.Active 是"活动显示器"属性（显示器被识别/启用），Microsoft 文档
  // 没有把它定义为电源状态：Active=true 不代表亮屏、用户在场，Active=false 也不代表熄屏。
  // 在没有可靠电源状态来源（例如事件驱动的显示器电源通知）之前，亮屏与否一律保持未知。
  const displayOn = null;
  if (mo.ok === true && Array.isArray(mo.active) && mo.active.length) {
    limits.push('root\\wmi 只提供活动显示器属性（Active），不是显示器电源状态；亮屏与否未知，不据此判定在场');
  } else if (mo.ok === true) {
    limits.push('没有可用的显示器电源状态来源，亮屏与否未知，不能当成熄屏');
  }

  return { away: isAway({ displayOn, sessionLocked }), sessionLocked, displayOn, limits };
}

/** 一行中文事实；未采集与未知分开表达。 */
function describe(p) {
  if (!p) return '未采集';
  const lock = p.sessionLocked === true ? '锁屏（推断）' : p.sessionLocked === false ? '未锁屏' : '锁屏状态未知';
  const disp = p.displayOn === true ? '亮屏' : p.displayOn === false ? '熄屏' : '亮屏状态未知';
  const away = p.away === true ? '；判定为不在场' : p.away === false ? '；判定为在场' : '；是否在场未知';
  return `${lock}，${disp}${away}`;
}

module.exports = { WIN_EVENTS, GUID_MONITOR_POWER_ON, emptyState, isAway, applyMessage, derivePresence, describe };
