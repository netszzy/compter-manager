'use strict';
// 进程结束：只做「结束一个已确认身份的进程」，不批量、不做服务控制、不结束本工具自身。
// 语义取自 Mole 0.14.0 的 ProcessProtection / WindowsProcessEnder（findings/08）：
//   - Pid<=4、自身、读不到程序路径、系统/非授权目录、勿动名单一律拒绝；
//   - 用 CreationDate 防 PID 复用；
//   - 温和结束只发主窗口关闭消息，没有主窗口就拒绝，要求用户改用「强制结束」；
//   - 进程结束不可回滚，不写 undo。

const path = require('path');
const { psFill } = require('../core/ps');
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
    try { if (new RegExp(p.pattern, 'i').test(text)) return p.reason || '命中勿动名单'; } catch {
      // 配错的正则若被当成「没有规则」，勿动名单会静默失效；按命中保护处理。
      return `勿动名单正则无效（${p.pattern}），按保护处理`;
    }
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

const enabledText = v => v === true ? '已启用' : v === false ? '已禁用' : '启用状态未知';

/** 只使用巡检已有证据解释「为什么在这里」；不读取命令行，也不新增采集。 */
function explain(scan, proc) {
  if (!proc) return ['巡检没有这个进程的明细，无法解释来源。'];
  const d = H.sec(scan, 'processes');
  const top = H.arr(d && d.top);
  const groups = H.arr(d && d.groups);
  const name = procName(proc.name);
  const pid = Number(proc.pid);
  const parent = top.find(p => Number(p.pid) === Number(proc.ppid));
  const group = groups.find(g => g.id === proc.group);
  const lines = [
    parent ? `父进程：${parent.name}（PID ${parent.pid}）` : `父进程：PID ${proc.ppid || '未知'} 不在巡检前 25 个进程明细中`,
    group ? `进程组：${group.name}（${group.processCount} 个进程）` : '进程组：未归入已知组',
  ];
  const startup = (d && d.startup) || {};
  const hits = [];
  const matchText = (hay, label) => {
    const text = String(hay || '').toLowerCase();
    if (!text || !name) return;
    if (!text.includes(name)) return;
    hits.push(`${label}：${text.length > 160 ? `${text.slice(0, 160)}…` : text}`);
  };
  for (const [key, label] of [
    ['startupFolder', '启动文件夹'], ['runKeys', 'Run 键'], ['runOnce', 'RunOnce'], ['policyRun', '策略 Run'],
    ['winlogon', 'Winlogon'], ['packagedTasks', '打包启动任务'],
  ]) {
    for (const item of H.arr(startup[key])) {
      matchText(`${item.name || ''} ${item.command || ''} ${item.target || ''} ${item.actions || ''} ${item.path || ''} ${item.displayName || ''}`,
        `${label}（${enabledText(item.enabled)}）`);
    }
  }
  for (const item of H.arr(startup.scheduledTasks)) {
    matchText(`${item.name || ''} ${item.actions || ''} ${item.path || ''}`, `计划任务（${item.state || '状态未知'}）`);
  }
  for (const item of H.arr(startup.services)) {
    const hay = `${item.name || ''} ${item.displayName || ''}`.toLowerCase();
    if (name && hay.includes(name)) hits.push(`服务：${item.name || item.displayName || '未知'}（${item.status || '状态未知'}，${item.startType || '启动类型未知'}）`);
  }
  if (hits.length) lines.push(...[...new Set(hits)].slice(0, 6));
  else lines.push('启动来源：未在启动项、计划任务或服务中匹配到（可能由父进程、桌面会话或安装器拉起）');
  const hit = H.arr(d && d.protectedHits).find(h => h && String(h.name || '').toLowerCase() === String(proc.name || '').toLowerCase());
  if (hit) lines.push(`保护：命中勿动清单（${hit.reason || hit.kind || '受保护项'}）`);
  lines.push('说明：只使用巡检已有证据；未读取命令行。');
  return lines;
}

const inspectScript = pid => psFill('action-process-inspect', { PID: Number(pid) });

/** 只读查询一个进程的当前身份；用于计划/执行前核对 PID 复用。 */
async function inspect(env, pid) {
  const r = await env.pwshJson(inspectScript(pid), { timeoutMs: 20000 });
  if (!r.ok) return { ok: false, found: null, error: r.error || '进程查询失败', data: r.data || null };
  if (!r.data || r.data.found === undefined) return { ok: false, found: null, error: '进程查询没有返回 found 字段', data: r.data || null };
  if (r.data.found === null) return { ok: false, found: null, error: r.data.error || '进程查询失败', data: r.data };
  if (r.data.found !== true) return { ok: true, found: false, error: null, data: r.data };
  return { ok: true, found: true, error: null, data: r.data };
}

const endScript = ({ pid, createdAt, force }) => psFill('action-process-end', { PID: Number(pid), CREATED_AT: Number(createdAt), FORCE: force ? '$true' : '$false' });

/** 结束一个已确认身份的进程；温和模式没有主窗口会失败并要求改用强制。 */
async function end(env, { pid, createdAt, force }) {
  const r = await env.pwshJson(endScript({ pid, createdAt, force }), { timeoutMs: 30000 });
  if (!r.ok) return { ok: false, error: r.error || '结束进程失败', data: r.data || null };
  if (!r.data || r.data.ok !== true) return { ok: false, error: (r.data && r.data.error) || '结束进程没有返回成功结果', data: r.data || null };
  return { ok: true, error: null, data: r.data };
}

module.exports = {
  SYSTEM_NAMES, systemDirs, allowedRoots, eligibility, candidates, confirm, explain, inspect, end,
  _inspectScript: inspectScript, _endScript: endScript,
};
