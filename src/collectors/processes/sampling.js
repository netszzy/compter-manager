'use strict';
const U = require('../../util');
const H = require('../_sys-helpers');
const { CPU_WINDOW_SEC, TOP_N } = require('./constants.js');

// ---------- 纯函数 ----------

function compileGroups(config) {
  return H.arr(config && config.processGroups).map(g => {
    let re = null;
    if (g.nameRegex) { try { re = new RegExp(g.nameRegex, 'i'); } catch { re = null; } }
    return {
      id: g.id,
      name: g.name || g.id,
      prefixes: H.arr(g.exePrefix).map(p => U.expandPath(p).toLowerCase()),
      re,
    };
  });
}

function compileProtected(config) {
  const out = [];
  for (const p of H.arr(config && config.protectedNames)) {
    try { out.push({ re: new RegExp(p.pattern, 'i'), reason: p.reason || p.pattern }); } catch {
      // 配置写坏时不能让保护静默消失：匹配全部名称，宁可多报勿动项。
      out.push({ re: /.*/, reason: `勿动名单正则无效（${p.pattern}），按保护处理` });
    }
  }
  return out;
}

/**
 * 进程快照 -> 归组 / Top / 计数。
 * 父子关系要求父进程创建时间不晚于子进程，避免 PID 复用把无关进程串进同一组。
 */
function analyzeProcesses(raw, { config, selfPid }) {
  const lp = Number(raw.logicalProcessors) > 0 ? Number(raw.logicalProcessors) : 1;
  const elapsed = Number(raw.elapsedSec) > 0 ? Number(raw.elapsedSec) : CPU_WINDOW_SEC;
  // PID 0 是 System Idle Process，不是真实进程
  const all = H.arr(raw.processes).filter(p => p && Number(p.pid) > 0);
  const byPid = new Map(all.map(p => [p.pid, p]));

  const parentOf = p => {
    if (p.ppid === p.pid) return null;
    const q = byPid.get(p.ppid);
    if (!q) return null;
    if (p.created != null && q.created != null && q.created > p.created) return null;
    return q;
  };
  const children = new Map();
  for (const p of all) {
    const par = parentOf(p);
    if (!par) continue;
    if (!children.has(par.pid)) children.set(par.pid, []);
    children.get(par.pid).push(p.pid);
  }

  const excluded = new Set();
  const queue = [];
  for (const seed of [selfPid, raw.selfPid]) {
    if (Number.isInteger(seed) && seed > 0 && !excluded.has(seed)) { excluded.add(seed); queue.push(seed); }
  }
  while (queue.length) {
    const pid = queue.shift();
    for (const c of children.get(pid) || []) if (!excluded.has(c)) { excluded.add(c); queue.push(c); }
  }

  const groups = compileGroups(config);
  const direct = p => {
    const exe = p.exe ? String(p.exe).toLowerCase() : null;
    for (const g of groups) {
      if (exe && g.prefixes.some(pre => exe.startsWith(pre))) return g.id;
      if (g.re && g.re.test(String(p.name || ''))) return g.id;
    }
    return null;
  };
  const groupOf = new Map();
  const resolve = p => {
    if (groupOf.has(p.pid)) return groupOf.get(p.pid);
    let g = direct(p);
    if (!g) {
      const seen = new Set([p.pid]);
      let cur = parentOf(p);
      while (cur && !seen.has(cur.pid)) {
        seen.add(cur.pid);
        if (groupOf.has(cur.pid)) { g = groupOf.get(cur.pid); break; }
        const d = direct(cur);
        if (d) { g = d; break; }
        cur = parentOf(cur);
      }
    }
    groupOf.set(p.pid, g || null);
    return g || null;
  };

  const cpuPctOf = p => (p.cpuTicks == null || Number(p.cpuTicks) < 0
    ? null
    : H.round((Number(p.cpuTicks) / (elapsed * 1e7 * lp)) * 100, 2));

  const procs = all.filter(p => !excluded.has(p.pid)).map(p => ({
    pid: p.pid,
    ppid: p.ppid,
    name: p.name || '',
    exePath: p.exe || null,
    createdAt: Number.isFinite(Number(p.created)) ? Number(p.created) : null,
    workingSetBytes: Number(p.ws) || 0,
    privateBytes: Number(p.priv) || 0,
    cpuPct: cpuPctOf(p),
    group: resolve(p),
  }));

  const groupsOut = groups.map(g => {
    const members = procs.filter(p => p.group === g.id);
    const known = members.filter(p => p.cpuPct != null);
    const memberPids = new Set(members.map(p => p.pid));
    const exeCount = new Map();
    for (const p of members) {
      const k = p.exePath || p.name;
      exeCount.set(k, (exeCount.get(k) || 0) + 1);
    }
    return {
      id: g.id,
      name: g.name,
      processCount: members.length,
      workingSetBytes: members.reduce((a, p) => a + p.workingSetBytes, 0),
      privateBytes: members.reduce((a, p) => a + p.privateBytes, 0),
      // 有进程但 CPU 全部读不到时记 null（未知），不记 0
      cpuPct: members.length && !known.length ? null : H.round(known.reduce((a, p) => a + p.cpuPct, 0), 2),
      rootPids: members.filter(p => {
        const par = parentOf(byPid.get(p.pid));
        return !par || !memberPids.has(par.pid);
      }).map(p => p.pid).sort((a, b) => a - b),
      exeSamples: [...exeCount.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).slice(0, 5).map(e => e[0]),
    };
  });

  const top = procs.slice().sort((a, b) => b.privateBytes - a.privateBytes || a.pid - b.pid).slice(0, TOP_N);

  const totals = {
    processCount: procs.length,
    nodeCount: procs.filter(p => /^node\.exe$/i.test(p.name)).length,
    pythonCount: procs.filter(p => /^python[^\\/]*\.exe$/i.test(p.name)).length,
  };

  const coverage = {
    noExe: procs.filter(p => !p.exePath).length,
    noCpu: procs.filter(p => p.cpuPct == null).length,
  };

  return {
    sampledAt: H.isoNorm(raw.sampledAt) || new Date().toISOString(),
    cpuWindowSec: CPU_WINDOW_SEC,
    logicalProcessors: lp,
    excludedPids: [...excluded].sort((a, b) => a - b),
    groups: groupsOut,
    top,
    totals,
    coverage,
    procs,
  };
}

/** 服务映像路径（去引号、展开 \SystemRoot\ 与环境变量），用于判断是否位于 Windows 目录。 */
function serviceImagePath(pathName, env = process.env) {
  let s = String(pathName || '').trim();
  if (!s) return null;
  if (s.startsWith('"')) {
    const end = s.indexOf('"', 1);
    s = end > 0 ? s.slice(1, end) : s.slice(1);
  }
  s = s.replace(/^\\\?\?\\/, '');
  s = s.replace(/^\\SystemRoot\\/i, '%SystemRoot%\\');
  if (/^system32\\/i.test(s)) s = `%SystemRoot%\\${s}`;
  s = s.replace(/%([^%]+)%/g, (m, n) => {
    const key = Object.keys(env).find(k => k.toLowerCase() === n.toLowerCase());
    return key ? env[key] : m;
  });
  return s;
}

function isUnderWindowsDir(pathName, env = process.env) {
  const p = serviceImagePath(pathName, env);
  if (!p) return null;
  const root = String(env.SystemRoot || env.windir || 'C:\\Windows').replace(/[\\/]+$/, '').toLowerCase();
  return p.toLowerCase().startsWith(root + '\\');
}

/** 把 PowerShell 记下的键级错误按「权限拒绝 / 键不存在 / 其它」分开，口径不同不能混成一句。 */
module.exports = { compileGroups, compileProtected, analyzeProcesses, serviceImagePath, isUnderWindowsDir };
