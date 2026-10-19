'use strict';
const H = require('../_sys-helpers');
const { TASK_ACTION_MAX } = require('./constants.js');
const { show } = require('./redact.js');
const { COMMAND_MAX, SCOPE_BY_HIVE, SOURCE_BY_POLICY_HIVE, SOURCE_BY_RUNONCE_HIVE, SOURCE_BY_RUN_HIVE, SOURCE_BY_STARTUP_SCOPE, SOURCE_BY_WINLOGON_HIVE, approvedIndex, lookupEnabled, lookupEnabledStrict, packagedEnabledFromState } = require('./startup-meta.js');
const { compileProtected, isUnderWindowsDir } = require('./sampling.js');

const DENIED_EXCEPTIONS = new Set(['UnauthorizedAccessException', 'SecurityException']);
function describeKeyErrors(errors) {
  const denied = [];
  const missing = [];
  const other = [];
  for (const e of errors) {
    if (!e) continue;
    const who = [e.hive, e.stage, e.name, e.path].filter(Boolean).map(String).join(' ');
    const reason = String(e.reason || 'Unknown');
    if (reason === 'NotFound') missing.push(who);
    else if (DENIED_EXCEPTIONS.has(reason)) denied.push(`${who} AccessDenied`);
    else other.push(`${who} ${reason}`);
  }
  return { denied, missing, other };
}

function buildStartup(raw, env = process.env) {
  const idx = approvedIndex(raw);
  // 勿动名单要用「脱敏 + 截断之前」的原始串匹配（标识 token 可能正好被 *** 吃掉或落在截断之外）。
  // matchIndex 只在内存里传给 findProtectedHits，绝不进 data/报告。
  const matchIndex = [];
  const remember = (kind, name, texts) => matchIndex.push({ kind, name: String(name || ''), texts: texts.filter(Boolean) });
  const startupFolder = H.arr(raw.startupFolder).map(f => {
    let target = H.nonEmpty(f.target);
    const args = H.nonEmpty(f.arguments);
    if (target && args) target = `${target} ${args}`;
    const scope = f.scope === 'common' ? 'common' : 'user';
    const name = String(f.name || '');
    remember('startup', name, [name, target]);
    return {
      scope, source: SOURCE_BY_STARTUP_SCOPE[scope] || null, name,
      target: target ? show(target, COMMAND_MAX) : null,
      enabled: lookupEnabled(idx, scope === 'common' ? 'HKLM' : 'HKCU', 'StartupFolder', name),
    };
  });
  const runKeys = H.arr(raw.runKeys).map(r => {
    const hive = r.hive;
    const name = String(r.name || '');
    remember('runKey', name, [name, r.command]);
    return {
      hive, source: SOURCE_BY_RUN_HIVE[hive] || null, name,
      command: show(r.command || '', COMMAND_MAX),
      enabled: lookupEnabled(idx, hive, hive === 'HKLM32' ? 'Run32' : 'Run', name),
    };
  });
  const runOnce = H.arr(raw.runOnce).map(r => {
    const hive = String(r.hive || '');
    const source = SOURCE_BY_RUNONCE_HIVE[hive] || null;
    const name = String(r.name || '');
    return {
      scope: SCOPE_BY_HIVE[hive] || null, source, name,
      command: show(r.command || '', COMMAND_MAX),
      // RunOnce 的禁用标志写在 StartupApproved\RunOnce（机器 32 位项同样落在 HKLM 那一个键上）。
      enabled: lookupEnabledStrict(idx, hive === 'HKLM32' ? 'HKLM' : hive, 'RunOnce', name),
    };
  });
  const policyRun = H.arr(raw.policyRun).map(r => {
    const hive = String(r.hive || '');
    const source = SOURCE_BY_POLICY_HIVE[hive] || null;
    // 策略托管项（Mole 的 IsPolicyManaged）没有任务管理器禁用标志：存在是事实，启用与否是未知。
    return {
      scope: SCOPE_BY_HIVE[hive] || null, source, name: String(r.name || ''),
      command: show(r.command || '', COMMAND_MAX),
      enabled: null,
    };
  });
  const winlogon = H.arr(raw.winlogon).map(w => {
    const hive = String(w.hive || '');
    const source = SOURCE_BY_WINLOGON_HIVE[hive] || null;
    const value = H.nonEmpty(w.command);
    // Winlogon 的 Userinit/Shell 没有启用/禁用标志，只报值与存在性：enabled 记 null，不记 true。
    return {
      scope: SCOPE_BY_HIVE[hive] || null, source, name: String(w.name || ''),
      present: w.present === true,
      command: value ? show(value, COMMAND_MAX) : null,
      enabled: null,
    };
  });
  const packagedTasks = H.arr(raw.packagedTasks).map(p => {
    // Number(null) === 0、Number(true) === 1，所以先看 statePresent 与值类型，绝不把「读不到」折成 0（禁用）。
    const state = p.statePresent
      && (typeof p.state === 'number' || typeof p.state === 'string')
      && p.state !== '' && Number.isInteger(Number(p.state))
      ? Number(p.state)
      : null;
    return {
      scope: 'user', source: 'PackagedTask',
      name: String(p.name || ''),
      packageFamilyName: H.nonEmpty(p.familyName),
      packageFullName: H.nonEmpty(p.package),
      applicationId: H.nonEmpty(p.applicationId),
      displayName: H.nonEmpty(p.displayName),
      flags: H.nonEmpty(p.flags),
      manifestEnabled: typeof p.manifestEnabled === 'boolean' ? p.manifestEnabled : null,
      target: show(H.nonEmpty(p.root) || '', COMMAND_MAX) || null,
      state,
      enabled: packagedEnabledFromState(state),
    };
  });
  const scheduledTasks = H.arr(raw.tasks).map(t => {
    const name = String(t.name || '');
    remember('task', name, [name, t.actions]);
    return {
      path: String(t.path || ''),
      source: 'ScheduledTask',
      name,
      state: String(t.state || ''),
      actions: show(t.actions || '', TASK_ACTION_MAX),
    };
  });
  let unknownPath = 0;
  const services = [];
  for (const s of H.arr(raw.services)) {
    const under = isUnderWindowsDir(s.pathName, env);
    if (under === null) { unknownPath++; continue; }
    if (under) continue;
    if (s.state !== 'Running' && s.startMode !== 'Auto') continue;
    services.push({ name: s.name, displayName: s.displayName || null, status: s.state || null, startType: s.startMode || null });
  }
  services.sort((a, b) => String(a.name).localeCompare(String(b.name)));

  const limits = startupSourceLimits(raw, { runOnce, policyRun, winlogon, packagedTasks }, idx);
  return {
    startup: { startupFolder, runKeys, runOnce, policyRun, winlogon, packagedTasks, scheduledTasks, services },
    // 仅供同一次采集内的勿动名单匹配使用；调用方不得把它放进 data/报告。
    matchIndex,
    unknownServicePaths: unknownPath,
    startupLimits: limits,
  };
}

/** 新增四类源的覆盖限制：键读不到、清单读不到、State 缺失或取值未知都要说清，不能只留空数组。 */
function startupSourceLimits(raw, lists, idx) {
  const limits = [];
  const pushKeyErrors = (label, key) => {
    const d = describeKeyErrors(H.arr(raw[key]));
    if (d.denied.length) limits.push(`${label} 键无法打开：${d.denied.join('、')}，该来源的启动项未知`);
    if (d.other.length) limits.push(`${label} 键读取失败：${d.other.join('、')}，该来源的启动项未知`);
    if (d.missing.length) limits.push(`${label} 键不存在：${d.missing.join('、')}（该来源没有登记项，不是被禁用）`);
  };
  pushKeyErrors('Run', 'runKeysErrors');
  pushKeyErrors('RunOnce', 'runOnceErrors');
  pushKeyErrors('策略 Run', 'policyRunErrors');
  pushKeyErrors('Winlogon', 'winlogonErrors');
  const folderErrs = H.arr(raw.startupFolderErrors);
  if (folderErrs.length) {
    const denied = folderErrs.filter(e => e && e.reason !== 'NotFound').map(e => `${e.scope || '?'} ${e.path || '?'}（${e.reason || 'Unknown'}）`);
    if (denied.length) limits.push(`启动文件夹无法读取：${denied.join('、')}，其中的启动项未知`);
  }

  if (lists.runOnce.length && !idx.openedKnown) {
    limits.push('本次未记录 StartupApproved\\RunOnce 键是否存在，RunOnce 的启用状态全部记为未知');
  } else if (lists.runOnce.length) {
    const approvedHive = r => (r.scope === 'user' ? 'HKCU' : (r.scope === 'machine' || r.scope === 'machine32') ? 'HKLM' : null);
    const needed = [...new Set(lists.runOnce.map(approvedHive).filter(Boolean))].map(h => `${h}:RunOnce`);
    const unknown = needed.filter(h => !idx.opened.has(h));
    if (unknown.length) limits.push(`StartupApproved\\RunOnce 读不到或不存在（${unknown.join('、')}），这些 RunOnce 项的启用状态记为未知`);
    const byteUnknown = lists.runOnce.filter(r => {
      const h = approvedHive(r);
      return r.enabled === null && h && idx.opened.has(`${h}:RunOnce`) && idx.map.has(`${h}|RunOnce|${r.name.toLowerCase()}`);
    }).length;
    if (byteUnknown) limits.push(`${byteUnknown} 个 RunOnce 项的 StartupApproved 首字节不在已知集合，启用状态记为未知`);
  }
  if (lists.policyRun.length) {
    limits.push('策略 Run（Policies\\Explorer\\Run）是策略托管项，单独成组，不并入普通 Run；该来源没有任务管理器禁用标志，enabled 记为未知');
  }
  if (lists.winlogon.length) {
    limits.push('Winlogon 的 Userinit/Shell 只读取值与存在性，本工具不写任何值；该来源没有启用/禁用标志，enabled 记为未知');
  }

  const pe = [];
  const packErrs = H.arr(raw.packagedTaskErrors);
  for (const e of packErrs.slice(0, 12)) {
    if (!e) continue;
    const reason = String(e.reason || 'Unknown');
    pe.push(`${e.stage || 'packaged'} ${reason === 'NotFound' ? '键不存在' : reason === 'UnauthorizedAccessException' ? 'AccessDenied' : reason}`);
  }
  if (pe.length) limits.push(`打包启动任务部分读取失败：${pe.join('、')}${packErrs.length > 12 ? `（共 ${packErrs.length} 条）` : ''}，未覆盖的包不代表没有启动任务`);
  const noRoot = Number(raw.packagedTasksNoRoot) || 0;
  const noManifest = Number(raw.packagedTasksNoManifest) || 0;
  const manifestErrors = Number(raw.packagedTasksManifestErrors) || 0;
  const skipped = noRoot + noManifest + manifestErrors;
  if (skipped) limits.push(`${skipped} 个包定位不到 AppxManifest.xml（PackageRootFolder 缺失 ${noRoot}、清单不存在 ${noManifest}、清单解析失败 ${manifestErrors}），这些包的启动任务未覆盖`);
  if (lists.packagedTasks.length) {
    const noState = lists.packagedTasks.filter(p => p.state === null).length;
    const unmapped = lists.packagedTasks.filter(p => p.state !== null && p.enabled === null).length;
    if (noState) limits.push(`${noState} 个打包启动任务读不到 SystemAppData 的 State DWORD（缺失、被拒绝或不是 DWORD），启用状态记为未知`);
    if (unmapped) limits.push(`${unmapped} 个打包启动任务的 State 取值不在已证实集合（0=禁用、1=启用；2/3/4 与 StartupTaskState 的对应关系仍是推断），启用状态记为未知`);
    limits.push('AppxManifest.xml 里的 Enabled 是清单默认值，不代表本机当前状态，已单独保留在 manifestEnabled 字段；DisplayName 的 ms-resource: 形式未解析');
  }
  return limits;
}

/** 勿动名单命中。服务按全部服务匹配（Hyper-V 等位于 System32，不在上面的非 Windows 服务清单里）。 */
function findProtectedHits(config, { startup, rawServices, procs, matchIndex = [] }) {
  const rules = compileProtected(config);
  const hits = [];
  const seen = new Set();
  // 启动项用脱敏/截断之前的原始串匹配：标识 token 可能正好被 *** 吃掉或落在截断之外。
  const rawTexts = new Map();
  for (const m of H.arr(matchIndex)) {
    if (!m || !m.kind) continue;
    const key = `${m.kind}|${String(m.name || '').toLowerCase()}`;
    if (!rawTexts.has(key)) rawTexts.set(key, []);
    rawTexts.get(key).push(...H.arr(m.texts).map(String).filter(Boolean));
  }
  const textsOf = (kind, name, fallback) => {
    const raw = rawTexts.get(`${kind}|${String(name || '').toLowerCase()}`);
    return raw && raw.length ? raw : fallback;
  };
  const check = (kind, name, ...texts) => {
    for (const r of rules) {
      if (!texts.some(t => t && r.re.test(String(t)))) continue;
      const key = `${kind}|${String(name).toLowerCase()}|${r.reason}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({ kind, name: String(name), reason: r.reason });
    }
  };
  for (const f of startup.startupFolder) check('startup', f.name, ...textsOf('startup', f.name, [f.name, f.target]));
  for (const k of startup.runKeys) check('runKey', k.name, ...textsOf('runKey', k.name, [k.name]));
  for (const t of startup.scheduledTasks) check('task', t.name, ...textsOf('task', t.name, [t.name]));
  for (const s of H.arr(rawServices)) check('service', s.name, s.name, s.displayName);
  for (const p of H.arr(procs)) check('process', p.name, p.name);
  // 未覆盖：RunOnce / 策略 Run / Winlogon / 打包启动任务四类新增源没有对应的 protectedHits.kind
  // （§2.2 的 kind 枚举里没有它们，补 kind 需要先定契约），因此不会命中勿动名单。
  // 采集层与动作层要按这两条分开对待：新增源只用于报告与核对，删除许可仍只走已定义的 kind。
  return hits;
}

module.exports = { DENIED_EXCEPTIONS, describeKeyErrors, buildStartup, startupSourceLimits, findProtectedHits };
