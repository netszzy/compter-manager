'use strict';
// 进程结束：只做「结束一个已确认身份的进程」，不批量、不做服务控制、不结束本工具自身。
// 语义取自 Mole 0.14.0 的 ProcessProtection / WindowsProcessEnder（findings/08）：
//   - Pid<=4、自身、读不到程序路径、系统/非授权目录、勿动名单一律拒绝；
//   - 用 CreationDate 防 PID 复用；
//   - 温和结束只发主窗口关闭消息，没有主窗口就拒绝，要求用户改用「强制结束」；
//   - 进程结束不可回滚，不写 undo。

const path = require('path');
const U = require('../util');
const H = require('./_util');

const OK = { ok: true, reason: null };
const no = reason => ({ ok: false, reason });

// Windows 关键进程：结束它们会导致登录会话、图形栈或系统服务异常。
const SYSTEM_NAMES = new Set([
  'system', 'idle', 'registry', 'memory compression', 'smss', 'csrss', 'wininit', 'winlogon',
  'services', 'lsass', 'lsaiso', 'svchost', 'fontdrvhost', 'dwm', 'sihost', 'ctfmon', 'taskhostw',
  'audiodg', 'explorer', 'msmpeng', 'securityhealthservice', 'securityhealthsystray', 'searchhost',
  'startmenuexperiencehost', 'shellexperiencehost', 'textinputhost', 'widgetservice',
]);

const baseName = p => String(p || '').split(/[\\/]/).filter(Boolean).pop() || '';
const procName = n => baseName(String(n || '')).replace(/\.exe$/i, '').trim().toLowerCase();
const cleanPath = p => String(p == null ? '' : p).replace(/^\\\\\?\\/, '');

function systemDirs() {
  const get = n => {
    const k = Object.keys(process.env).find(x => x.toLowerCase() === n.toLowerCase());
    return k ? process.env[k] : null;
  };
  const drive = get('SystemDrive') || 'C:';
  return [
    get('SystemRoot'), get('windir'), get('ProgramFiles'), get('ProgramFiles(x86)'), get('ProgramW6432'),
    get('ProgramData'), `${drive}\\Windows`, `${drive}\\Program Files`, `${drive}\\Program Files (x86)`,
    `${drive}\\ProgramData`,
  ].filter(Boolean).map(p => path.resolve(cleanPath(p)));
}

function allowedRoots(config) {
  const list = [];
  const configuredRaw = config && Array.isArray(config.processEndRoots) ? config.processEndRoots : null;
  const configured = configuredRaw ? configuredRaw.map(U.expandPath).filter(Boolean) : [];
  if (configuredRaw) list.push(...configured);
  else for (const p of ['%USERPROFILE%', '%LOCALAPPDATA%', '%APPDATA%']) list.push(U.expandPath(p));
  for (const r of H.arr(config && config.projectRoots)) {
    const p = typeof r === 'string' ? r : r && r.path;
    if (p) list.push(U.expandPath(p));
  }
  const seen = new Set();
  return list.filter(p => p && !seen.has(U.norm(p)) && seen.add(U.norm(p)));
}

function underAny(target, roots) {
  const t = cleanPath(target);
  return roots.some(r => U.isInside(r, t));
}

function configProtected(name, exePath, config) {
  const text = `${name || ''} ${exePath || ''}`;
  for (const p of H.arr(config && config.protectedNames)) {
    if (!p || !p.pattern) continue;
    try { if (new RegExp(p.pattern, 'i').test(text)) return p.reason || '命中勿动名单'; } catch { /* 无效配置不当作保护 */ }
  }
  return null;
}

/**
 * 进程是否允许被本工具结束。
 * @param {object} proc 巡检 processes.top / procs 一项：pid,name,exePath,createdAt
 * @param {{config:object, scan:object, selfPid?:number}} opts
 * @returns {{ok:boolean, reason:string|null}}
 */
function eligibility(proc, { config = {}, scan = null, selfPid = process.pid } = {}) {
  if (!proc || !Number.isInteger(Number(proc.pid)) || Number(proc.pid) <= 0) return no('进程 PID 无效');
  const pid = Number(proc.pid);
  if (pid <= 4) return no('PID <= 4 是系统进程，不结束');
  if (pid === Number(selfPid)) return no('这是本工具自身进程');
  if (Number(process.ppid) > 4 && pid === Number(process.ppid)) return no('这是本工具的父进程（通常是最外层窗口/宿主）');
  const d = H.sec(scan, 'processes');
  if (H.arr(d && d.excludedPids).includes(pid)) return no('这是本工具自身或其派生的子进程');
  if (!Number.isFinite(Number(proc.createdAt))) return no('缺少进程创建时间，无法防 PID 复用');
  const exe = cleanPath(proc.exePath);
  if (!exe) return no('读不到程序路径（可能是提权或受保护进程），拒绝结束');
  if (systemDirs().some(s => U.isInside(s, exe))) return no('程序位于 Windows / Program Files / ProgramData，系统目录内进程不结束');
  if (!underAny(exe, allowedRoots(config))) return no(`程序不在允许结束的目录内（${allowedRoots(config).join('、')}）`);
  const n = procName(proc.name || exe);
  if (SYSTEM_NAMES.has(n)) return no(`系统关键进程 ${proc.name || n} 不结束`);
  const cp = configProtected(proc.name || n, exe, config);
  if (cp) return no(cp);
  const hit = H.arr(d && d.protectedHits).find(h => h && String(h.name || '').toLowerCase() === String(proc.name || '').toLowerCase());
  if (hit) return no(`命中勿动清单：${hit.reason || hit.kind || '受保护项'}`);
  return OK;
}

/** 从巡检 top 选出允许结束的进程，作为动作实例。 */
function candidates(scan, config, limit = 25) {
  const d = H.sec(scan, 'processes');
  return H.arr(d && d.top)
    .filter(p => eligibility(p, { config, scan }).ok)
    .slice(0, Math.max(1, limit))
    .map(p => ({ pid: Number(p.pid), name: p.name || '', createdAt: Number(p.createdAt) }));
}

function confirm({ name, pid, force }) {
  return `${force ? '强制结束进程' : '结束进程'} ${String(name || '未知进程')} (${Number(pid)})`;
}

const inspectScript = pid => String.raw`$ErrorActionPreference = 'Stop'
try {
  $p = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=${Number(pid)}" -Property ProcessId,ParentProcessId,Name,ExecutablePath,CreationDate -ErrorAction Stop
  if (-not $p) { [ordered]@{ found = $false } | ConvertTo-Json -Compress; exit 0 }
  $created = $null
  if ($p.CreationDate) { $created = [long](($p.CreationDate.ToUniversalTime() - [datetime]::UnixEpoch).TotalMilliseconds) }
  [ordered]@{ found = $true; pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId; name = "$($p.Name)"; exe = "$($p.ExecutablePath)"; created = $created } | ConvertTo-Json -Compress
} catch {
  [ordered]@{ found = $null; error = "$($_.Exception.Message)" } | ConvertTo-Json -Compress
}`;

/** 只读查询一个进程的当前身份；用于计划/执行前核对 PID 复用。 */
async function inspect(env, pid) {
  const r = await env.pwshJson(inspectScript(pid), { timeoutMs: 20000 });
  if (!r.ok) return { ok: false, found: null, error: r.error || '进程查询失败', data: r.data || null };
  if (!r.data || r.data.found === undefined) return { ok: false, found: null, error: '进程查询没有返回 found 字段', data: r.data || null };
  if (r.data.found === null) return { ok: false, found: null, error: r.data.error || '进程查询失败', data: r.data };
  if (r.data.found !== true) return { ok: true, found: false, error: null, data: r.data };
  return { ok: true, found: true, error: null, data: r.data };
}

const endScript = ({ pid, createdAt, force }) => String.raw`$ErrorActionPreference = 'Stop'
try {
  $p = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=${Number(pid)}" -Property ProcessId,Name,ExecutablePath,CreationDate -ErrorAction Stop
  if (-not $p) { throw '进程不存在' }
  $created = $null
  if ($p.CreationDate) { $created = [long](($p.CreationDate.ToUniversalTime() - [datetime]::UnixEpoch).TotalMilliseconds) }
  if ($null -eq $created -or [math]::Abs($created - ${Number(createdAt)}) -gt 2000) { throw 'PID 已被复用，拒绝结束' }
  $proc = Get-Process -Id ${Number(pid)} -ErrorAction Stop
  $start = [long](($proc.StartTime.ToUniversalTime() - [datetime]::UnixEpoch).TotalMilliseconds)
  if ([math]::Abs($start - ${Number(createdAt)}) -gt 2000) { throw 'PID 已被复用，拒绝结束' }
  $force = ${force ? '$true' : '$false'}
  if ($force) {
    $proc.Kill()
    if (-not $proc.WaitForExit(5000)) { throw '强制结束后仍在运行' }
  } else {
    if (-not $proc.CloseMainWindow()) { throw '没有可关闭的主窗口；请重新生成「强制结束」计划' }
    if (-not $proc.WaitForExit(5000)) { throw '等待温和退出超时；请重新生成「强制结束」计划' }
  }
  [ordered]@{ ok = $true; pid = [int]$p.ProcessId; name = "$($p.Name)"; force = $force; exited = $proc.HasExited } | ConvertTo-Json -Compress
} catch {
  [ordered]@{ ok = $false; error = "$($_.Exception.Message)" } | ConvertTo-Json -Compress
}`;

/** 结束一个已确认身份的进程；温和模式没有主窗口会失败并要求改用强制。 */
async function end(env, { pid, createdAt, force }) {
  const r = await env.pwshJson(endScript({ pid, createdAt, force }), { timeoutMs: 30000 });
  if (!r.ok) return { ok: false, error: r.error || '结束进程失败', data: r.data || null };
  if (!r.data || r.data.ok !== true) return { ok: false, error: (r.data && r.data.error) || '结束进程没有返回成功结果', data: r.data || null };
  return { ok: true, error: null, data: r.data };
}

module.exports = {
  SYSTEM_NAMES, systemDirs, allowedRoots, eligibility, candidates, confirm, inspect, end,
  _inspectScript: inspectScript, _endScript: endScript,
};
