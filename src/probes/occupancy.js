'use strict';
// 只读占用探针（Phase 2 自 actions/guard.js 迁出）：文件占用、目录内进程、命令行引用某个目录的进程。
// 只读、永不抛出业务错误；拿不准时用 conclusive=false 让调用方按「未定」处理。
// 进程命令行只在 PowerShell 进程内匹配，永不返回或落盘。

const path = require('path');
const { ps } = require('../core/ps');
const U = require('../util');
const { PRIORITY_EXT } = require('./fswalk');

// ---------- Restart Manager：查文件占用 ----------

const RM_SCRIPT = ps('occupancy-lockers');

const MAX_LOCK_FILES = 500;

function pickLockSample(files) {
  const list = [...new Set((files || []).filter(f => typeof f === 'string' && f))];
  if (list.length <= MAX_LOCK_FILES) return { files: list, sampled: false, total: list.length };
  const prio = list.filter(f => PRIORITY_EXT.has(path.extname(f).toLowerCase()));
  const other = list.filter(f => !PRIORITY_EXT.has(path.extname(f).toLowerCase()));
  return { files: prio.concat(other).slice(0, MAX_LOCK_FILES), sampled: true, total: list.length };
}

/**
 * 用 Restart Manager 查哪些进程占用这些文件。
 * @returns {Promise<{ok:boolean, conclusive:boolean, sampled:boolean, lockers:{pid:number,name:string|null}[], checked:number, total:number, note:string|null, error:string|null}>}
 */
async function findLockers(files, opts = {}) {
  const pwshJson = opts.pwshJson || U.pwshJson;
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? Math.max(0, opts.timeoutMs) : 120000;
  const pick = pickLockSample(files);
  const note = pick.sampled
    ? `文件 ${pick.total} 个，超过上限 ${MAX_LOCK_FILES}，已按 .exe/.dll/.node/.pdb 优先抽样检查`
    : null;
  if (!pick.files.length) return { ok: true, conclusive: true, lockers: [], checked: 0, total: 0, sampled: false, note, error: null };
  const r = await pwshJson(RM_SCRIPT, { input: JSON.stringify(pick.files), timeoutMs });
  if (!r.ok || !r.data) {
    return { ok: false, conclusive: false, lockers: [], checked: 0, total: pick.total, sampled: pick.sampled, note, error: r.error || '查询失败' };
  }
  const lockers = (Array.isArray(r.data.lockers) ? r.data.lockers : [])
    .filter(l => l && Number.isInteger(l.pid))
    .map(l => ({ pid: l.pid, name: l.name || null }));
  // checked 是 PowerShell 实际检查的文件数（Test-Path -Leaf 会过滤掉消失/非文件项）。
  // 不能把 0 回落成文件总数：那会伪造成「全部检查过、没有占用」。
  const checked = Number.isInteger(r.data.checked) ? r.data.checked : 0;
  const conclusive = !pick.sampled && checked === pick.total;
  return { ok: true, conclusive, lockers, checked, total: pick.total, sampled: pick.sampled, note: conclusive ? note : [note, `实际检查 ${checked}/${pick.total} 个文件`].filter(Boolean).join('；'), error: null };
}

// ---------- 可执行路径位于目录内的进程 ----------

const PROC_SCRIPT = ps('occupancy-processes');

/**
 * @param {string|string[]} dirs
 * @returns {Promise<{ok:boolean, conclusive:boolean, processes:{pid:number,name:string,exePath:string}[], unknownExe:number, error:string|null}>}
 */
async function processesUnder(dirs, opts = {}) {
  const pwshJson = opts.pwshJson || U.pwshJson;
  const list = (Array.isArray(dirs) ? dirs : [dirs]).filter(Boolean);
  const bases = [];
  for (const d of list) {
    bases.push(path.resolve(d));
    const real = await U.realpathSafe(d);
    if (real) bases.push(real);
  }
  const r = await pwshJson(PROC_SCRIPT, { timeoutMs: 60000 });
  if (!r.ok || !r.data) return { ok: false, conclusive: false, processes: [], unknownExe: 0, error: r.error || '查询失败' };
  const all = Array.isArray(r.data.processes) ? r.data.processes : [];
  const processes = all
    .filter(p => p && p.exe && p.pid !== r.data.self && bases.some(b => U.isInside(b, p.exe)))
    .map(p => ({ pid: p.pid, name: p.name, exePath: p.exe }));
  const unknownExe = all.filter(p => p && !p.exe).length;
  // 提权进程的程序路径普通用户读不到，它们可能正从目标目录运行：conclusive=false 让调用方按「未定」处理，
  // 而不是把"看不见"当成"没有进程在运行"。
  return { ok: true, conclusive: unknownExe === 0, processes, unknownExe, error: null };
}

// ---------- 命令行引用了某个目录的进程（例如正在 serve 这个项目的 node） ----------

// 命令行只在 PowerShell 进程内做匹配，返回值只有 pid 与进程名，绝不落盘。针对路径经环境变量传入，
// 本脚本自身走 EncodedCommand，命令行里不含这些路径，不会误报自己。
const REF_SCRIPT = ps('occupancy-references');

/**
 * 命令行里出现了这些路径的进程（排除本工具自身）。只返回 pid 与进程名。
 * @returns {Promise<{ok:boolean, processes:{pid:number,name:string}[], error:string|null}>}
 */
async function processesReferencing(dirs, opts = {}) {
  const pwshJson = opts.pwshJson || U.pwshJson;
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? Math.max(0, opts.timeoutMs) : 60000;
  const needles = [...new Set((Array.isArray(dirs) ? dirs : [dirs]).filter(Boolean)
    .map(d => path.resolve(d).replace(/[\\/]+$/, '').toLowerCase()))];
  if (!needles.length) return { ok: true, processes: [], error: null };
  const r = await pwshJson(REF_SCRIPT, { timeoutMs, env: { ...process.env, CM_NEEDLES: JSON.stringify(needles) } });
  if (!r.ok || !r.data) return { ok: false, processes: [], error: r.error || '查询失败' };
  const hits = Array.isArray(r.data.hits) ? r.data.hits : (r.data.hits ? [r.data.hits] : []);
  const processes = hits.filter(p => p && p.pid !== process.pid).map(p => ({ pid: p.pid, name: p.name }));
  return { ok: true, processes, error: null };
}

module.exports = { findLockers, pickLockSample, MAX_LOCK_FILES, processesUnder, processesReferencing };
