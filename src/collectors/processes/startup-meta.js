'use strict';
const { ps } = require('../../core/ps');
const H = require('../_sys-helpers');

const PS_PROCESSES = ps('collect-processes');

const PS_STARTUP = H.PS_STEP_FRAME + ps('collect-startup');

const STARTUP_LIMITS = {
  identity: '未能确认是否管理员会话',
  startupFolder: '启动文件夹读取失败：启动快捷方式未知',
  runKeys: 'Run 注册表键读取失败：Run 启动项未知',
  runOnce: 'RunOnce 注册表键读取失败：RunOnce 启动项未知，不代表没有 RunOnce 项',
  policyRun: '策略 Run 键读取失败：策略托管启动项未知，不代表没有策略启动项',
  winlogon: 'Winlogon 键读取失败：Userinit/Shell 未知',
  packagedTasks: '打包（UWP）启动任务枚举失败：注册表 Repository 与 Get-AppxPackage 两条路都不可用，不代表没有启动任务',
  startupApproved: '启动文件夹与 Run 键按登记列出，未区分任务管理器中已禁用的启动项（StartupApproved）',
  scheduledTasks: 'Get-ScheduledTask 失败：计划任务未知',
  services: 'Win32_Service 查询失败：服务清单未知',
};

// Mole 0.14.0 的 Mole.Core.Startup.StartupSource 枚举名（声明序 0..14，共 15 个源）。
// 采集结果里的 source 只能取这些名字，取值即声明序，不再自造别名。
const MOLE_STARTUP_SOURCES = [
  'UserRun', 'MachineRun', 'MachineRun32', 'UserStartupFolder', 'CommonStartupFolder',
  'PackagedTask', 'ScheduledTask', 'Service', 'UserRunOnce', 'MachineRunOnce', 'MachineRunOnce32',
  'UserPolicyRun', 'MachinePolicyRun', 'UserWinlogon', 'MachineWinlogon',
];
const SCOPE_BY_HIVE = { HKCU: 'user', HKLM: 'machine', HKLM32: 'machine32' };
const SOURCE_BY_RUN_HIVE = { HKCU: 'UserRun', HKLM: 'MachineRun', HKLM32: 'MachineRun32' };
const SOURCE_BY_STARTUP_SCOPE = { user: 'UserStartupFolder', common: 'CommonStartupFolder' };
const SOURCE_BY_RUNONCE_HIVE = { HKCU: 'UserRunOnce', HKLM: 'MachineRunOnce', HKLM32: 'MachineRunOnce32' };
const SOURCE_BY_POLICY_HIVE = { HKCU: 'UserPolicyRun', HKLM: 'MachinePolicyRun' };
const SOURCE_BY_WINLOGON_HIVE = { HKCU: 'UserWinlogon', HKLM: 'MachineWinlogon' };
const COMMAND_MAX = 300;

// StartupApproved 的 REG_BINARY 首字节。02/06 为任务管理器启用，01/03/07 为禁用
// （03/07 是 02/06 被关掉后的值，01 在本机同样带禁用时间）。其余首字节不猜测。
function startupEnabledFromByte(b) {
  if (b == null || b === '') return null;
  const n = Number(b);
  if (!Number.isInteger(n) || n < 0 || n > 255) return null;
  if (n === 0x02 || n === 0x06) return true;
  if (n === 0x01 || n === 0x03 || n === 0x07) return false;
  return null;
}

/**
 * 打包（UWP）启动任务的 State 是 DWORD，取值按 Windows.Foundation StartupTaskState：
 * 0=Disabled、1=Enabled。2/3/4（DisabledByPolicy、EnabledWithLimits、NotDisabledForQuickLaunch）
 * 只在逆向结论里是推断，读不到就记 null（未知），不当成禁用也不当成启用。
 */
function packagedEnabledFromState(state) {
  if (state == null || state === '' || typeof state === 'boolean') return null;
  const n = Number(state);
  if (!Number.isInteger(n)) return null;
  if (n === 0) return false;
  if (n === 1) return true;
  return null;
}

function approvedIndex(raw) {
  // ConvertTo-Json 可能把只有一条的列表收成对象；空数组仍表示「读过，只是没有记录」。
  const value = raw && raw.startupApproved;
  const collected = Array.isArray(value) || (!!value && typeof value === 'object');
  const map = new Map();
  for (const e of H.arr(raw && raw.startupApproved)) {
    const name = String(e && e.name || '');
    if (!name) continue;
    map.set(`${e.hive}|${e.kind}|${name.toLowerCase()}`, e.b0);
  }
  const denied = new Set(H.arr(raw && raw.startupApprovedDenied).map(s => String(s)));
  // opened：确认「这个 StartupApproved 子键真的存在」。旧巡检没有该字段时视为没把握，只走宽松的 lookupEnabled。
  const openedKnown = Array.isArray(raw && raw.startupApprovedOpened) || !!(raw && raw.startupApprovedOpened);
  const opened = new Set(H.arr(raw && raw.startupApprovedOpened).map(s => String(s)));
  return { collected, map, denied, openedKnown, opened };
}

/** 没有记录且该键可读：Windows 默认启用。键读不到、未采集或首字节未知：null。 */
function lookupEnabled(idx, hive, kind, name) {
  if (!idx.collected) return null;
  if (idx.denied.has(`${hive}:${kind}`)) return null;
  // 新数据记录了具体子键是否打开：没打开就不能把「没有记录」当成启用。
  // 旧巡检没有 opened 字段时保持兼容，仍按宽松口径读取。
  if (idx.openedKnown && !idx.opened.has(`${hive}:${kind}`)) return null;
  const key = `${hive}|${kind}|${String(name).toLowerCase()}`;
  if (!idx.map.has(key)) return true;
  return startupEnabledFromByte(idx.map.get(key));
}

/**
 * 严格口径：只有确认该 StartupApproved 子键存在时，「没有记录」才等于启用。
 * 键不存在（例如本机没有 RunOnce 记录时 Explorer 未必建该键）记 null，不写成 true。
 */
function lookupEnabledStrict(idx, hive, kind, name) {
  if (!idx.collected || !idx.openedKnown) return null;
  if (idx.denied.has(`${hive}:${kind}`) || !idx.opened.has(`${hive}:${kind}`)) return null;
  const key = `${hive}|${kind}|${String(name).toLowerCase()}`;
  if (!idx.map.has(key)) return true;
  return startupEnabledFromByte(idx.map.get(key));
}
module.exports = { PS_PROCESSES, PS_STARTUP, STARTUP_LIMITS, MOLE_STARTUP_SOURCES, SCOPE_BY_HIVE, SOURCE_BY_RUN_HIVE, SOURCE_BY_STARTUP_SCOPE, SOURCE_BY_RUNONCE_HIVE, SOURCE_BY_POLICY_HIVE, SOURCE_BY_WINLOGON_HIVE, COMMAND_MAX, startupEnabledFromByte, packagedEnabledFromState, approvedIndex, lookupEnabled, lookupEnabledStrict };
