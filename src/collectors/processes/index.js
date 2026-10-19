'use strict';
const U = require('../../util');
const H = require('../_sys-helpers');
const { CPU_WINDOW_SEC, PROCS } = require('./constants.js');
const { MOLE_STARTUP_SOURCES, PS_PROCESSES, PS_STARTUP, STARTUP_LIMITS, packagedEnabledFromState, startupEnabledFromByte } = require('./startup-meta.js');
const { analyzeProcesses, isUnderWindowsDir, serviceImagePath } = require('./sampling.js');
const { buildStartup, findProtectedHits } = require('./startup.js');

// 进程与启动项。进程只取路径和内存/CPU，不取 CommandLine（可能含密钥）。
// 启动项、Run 键、计划任务、服务均为只读查询；.lnk 只用 CreateShortcut 读属性，不调用 Save()。



// 逻辑核数取整机值：Environment.ProcessorCount 受进程亲和性/作业对象限制，可能偏小而把 CPU% 放大。

// ---------- 采集 ----------

async function run(ctx) {
  const config = ctx.config || {};
  const data = {
    sampledAt: null, cpuWindowSec: CPU_WINDOW_SEC, logicalProcessors: null,
    excludedPids: [process.pid], groups: [], top: [],
    totals: { processCount: null, nodeCount: null, pythonCount: null },
    startup: { startupFolder: [], runKeys: [], runOnce: [], policyRun: [], winlogon: [], packagedTasks: [], scheduledTasks: [], services: [] },
    protectedHits: [],
  };

  ctx.progress(5, `进程快照与 CPU 采样（约 ${CPU_WINDOW_SEC} 秒窗口）`);
  const pr = await U.pwshJson(PS_PROCESSES.replace('__WINDOW_MS__', String(CPU_WINDOW_SEC * 1000)), { timeoutMs: 90000, signal: ctx.signal });
  ctx.addEvidence('进程快照与 CPU 采样（单次 pwsh）', pr.res, {
    command: `pwsh -NoProfile: Get-Process TotalProcessorTime 两次（间隔 ${CPU_WINDOW_SEC} 秒）; Get-CimInstance Win32_Process（不取 CommandLine）`,
    note: pr.ok ? null : pr.error,
  });
  let procs = [];
  if (pr.ok) {
    const a = analyzeProcesses(pr.data, { config, selfPid: process.pid });
    procs = a.procs;
    Object.assign(data, {
      sampledAt: a.sampledAt, logicalProcessors: a.logicalProcessors, excludedPids: a.excludedPids,
      groups: a.groups, top: a.top, totals: a.totals,
    });
    // 只在本轮内存里供 agents/AI 数据采集判断「版本目录是否正在运行」；Symbol 键不会写进 scan.json，
    // 契约里的进程数据仍只有 top，也不含 CommandLine。
    data[PROCS] = a.procs;
    ctx.addLimit(`进程 CPU 是约 ${CPU_WINDOW_SEC} 秒窗口的快照，不代表长期负载；工作集可能包含共享页`);
    if (a.coverage.noExe || a.coverage.noCpu) {
      ctx.addLimit(`${a.coverage.noExe} 个进程读不到可执行路径、${a.coverage.noCpu} 个读不到 CPU 时间（系统或受保护进程，未提权），这些进程只按名称归组，CPU 记为未知`);
    }
  } else {
    ctx.addError('processes', pr.error);
    ctx.addLimit('进程快照失败：进程归组、Top 与计数未知');
  }

  if (ctx.aborted()) {
    ctx.addLimit('巡检被取消：启动项（含 RunOnce、策略 Run、Winlogon、打包任务）、计划任务与服务未采集');
    return data;
  }

  ctx.progress(60, '读取启动文件夹、Run/RunOnce/策略 Run/Winlogon、打包启动任务、计划任务与服务');
  const sr = await U.pwshJson(PS_STARTUP, { timeoutMs: 90000, signal: ctx.signal });
  ctx.addEvidence('启动项/计划任务/服务查询（单次 pwsh）', sr.res, {
    command: 'pwsh -NoProfile: GetFolderPath Startup/CommonStartup + CreateShortcut; Get-Item ...\\CurrentVersion\\Run; Registry.OpenSubKey RunOnce/Policies\\Explorer\\Run/Winlogon(Userinit,Shell)（只读）; Registry.OpenSubKey StartupApproved Run/Run32/RunOnce/StartupFolder（只读首字节）; Registry.OpenSubKey AppModel Repository\\Packages + 包内 AppxManifest.xml + SystemAppData State（Get-AppxPackage 只读兜底）; Get-ScheduledTask; Get-CimInstance Win32_Service',
    note: sr.ok ? null : sr.error,
  });
  let rawServices = [];
  let matchIndex = [];
  if (sr.ok) {
    H.recordSteps(ctx, sr.data.steps, 'processes/');
    for (const s of H.arr(sr.data.steps)) {
      if (s.ok) continue;
      ctx.addError(s.name, s.error);
      ctx.addLimit(STARTUP_LIMITS[s.name] || `${s.name} 查询失败`);
    }
    const folderItemErrors = H.arr(sr.data.startupFolder).filter(f => f && f.error);
    for (const f of folderItemErrors) ctx.addError('startupFolder', `${f.name}: ${f.error}`);
    if (folderItemErrors.length) ctx.addLimit(`${folderItemErrors.length} 个启动文件夹快捷方式无法读取属性（${folderItemErrors.slice(0, 3).map(f => f.name).join('、')}${folderItemErrors.length > 3 ? ' 等' : ''}），其目标未知`);
    const b = buildStartup(sr.data);
    data.startup = b.startup;
    matchIndex = b.matchIndex || [];
    for (const l of b.startupLimits) ctx.addLimit(l);
    rawServices = H.arr(sr.data.services);
    if (b.unknownServicePaths) ctx.addLimit(`${b.unknownServicePaths} 个服务读不到程序路径（权限），未纳入非 Windows 服务清单`);
    if (sr.data.isAdmin === false) ctx.addLimit('非管理员会话：计划任务只列出当前用户有权读取的部分');
    // identity 步骤本身失败时 isAdmin 是未知，同样不能说"覆盖完整"，也不能折叠成"非管理员"。
    else if (sr.data.isAdmin !== true) ctx.addLimit('未能确认是否管理员会话：计划任务与部分启动项的读取范围未知，本区块可能不完整');
    const approvedStep = H.stepMap(sr.data).get('startupApproved');
    if (!approvedStep) ctx.addLimit(STARTUP_LIMITS.startupApproved);
    else if (approvedStep.ok === true) {
      const denied = H.arr(sr.data.startupApprovedDenied);
      if (denied.length) ctx.addLimit(`部分 StartupApproved 键读不到（${denied.join('、')}），这些范围的启动项启用状态未知`);
      const unknown = [...data.startup.startupFolder, ...data.startup.runKeys].filter(x => x.enabled == null).length;
      if (!denied.length && unknown) {
        ctx.addLimit(`${unknown} 个启动项的 StartupApproved 首字节不在已知集合（02/06 为启用，01/03/07 为禁用），启用状态记为未知`);
      }
    }
  } else {
    ctx.addError('startup', sr.error);
    ctx.addLimit('启动项（Run/RunOnce/策略 Run/Winlogon/打包任务）、计划任务与服务查询失败：本部分未知，不代表没有启动项');
  }

  data.protectedHits = findProtectedHits(config, { startup: data.startup, rawServices, procs, matchIndex });
  const taskStepOk = H.stepMap(sr.data).get('scheduledTasks')?.ok === true;
  ctx.progress(100, `进程 ${data.totals.processCount ?? '?'} 个，计划任务 ${taskStepOk ? `${data.startup.scheduledTasks.length} 个` : '本次未知'}`);
  return data;
}

module.exports = {
  id: 'processes', run,
  analyzeProcesses, buildStartup, findProtectedHits, serviceImagePath, isUnderWindowsDir,
  startupEnabledFromByte, packagedEnabledFromState, MOLE_STARTUP_SOURCES,
  PS_PROCESSES, PS_STARTUP, CPU_WINDOW_SEC,
};

