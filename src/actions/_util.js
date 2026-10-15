'use strict';
// 动作层私有工具：读巡检数据、组装前置检查、执行计划命令并逐行写日志、解析命令包装器。

const fsp = require('fs').promises;
const path = require('path');
const U = require('../util');

// 与 util.runShim 的校验保持一致，提前在计划阶段给出中文原因，而不是执行时才抛异常。
const SHIM_SAFE_ARG = /^[A-Za-z0-9_.:=\/\\@+,-]+$/;

const sec = (scan, id) => (scan && scan.sections && scan.sections[id] && scan.sections[id].data) || null;
const arr = v => (Array.isArray(v) ? v : []);

function spaceTarget(scan, id) {
  const d = sec(scan, 'space');
  return arr(d && d.targets).find(t => t.id === id) || null;
}
function spacePart(target, id) {
  return arr(target && target.parts).find(p => p.id === id) || null;
}
function tool(scan, id) {
  const d = sec(scan, 'devenv');
  return arr(d && d.tools).find(t => t.id === id) || null;
}
function cliAgent(scan, command) {
  const d = sec(scan, 'agents');
  const lc = String(command).toLowerCase();
  return arr(d && d.cli).find(a => String(a.command).toLowerCase() === lc) || null;
}
function mgmtTool(scan, id) {
  const d = sec(scan, 'agents');
  return arr(d && d.managementTools).find(t => t.id === id) || null;
}
const configTool = (config, id) => arr(config && config.managementTools).find(t => t.id === id) || null;
const configTarget = (config, id) => arr(config && config.spaceTargets).find(t => t.id === id) || null;

const pc = (name, ok, detail, blocking = true) => ({ name, ok: !!ok, detail: String(detail == null ? '' : detail), blocking });

function fmtBytes(b) {
  if (b == null || !Number.isFinite(Number(b))) return '未知';
  if (Number(b) >= U.GiB) return `${U.toGiB(b)} GiB`;
  return `${U.toMiB(b)} MiB`;
}

const samePath = (a, b) => !!a && !!b && U.norm(a) === U.norm(b);
const uniqPaths = list => {
  const seen = new Set();
  return list.filter(p => p && !seen.has(U.norm(p)) && seen.add(U.norm(p)));
};

async function lstatSafe(p) {
  try { return await fsp.lstat(p); } catch { return null; }
}

function splitLines(s, max = 2000) {
  const lines = U.stripAnsi(s).split(/\r?\n|\r/).map(l => l.trimEnd()).filter(Boolean);
  if (lines.length <= max) return lines;
  return [...lines.slice(0, max), `……另有 ${lines.length - max} 行输出未记录`];
}

/**
 * 执行一条计划命令：.cmd/.bat 只能经 runShim，其余直接 run。
 * util.run 不支持流式回调，所以输出在结束后逐行写入；长命令期间定时写心跳。
 */
async function runCommand(env, cmd, io, { timeoutMs = 30 * 60 * 1000 } = {}) {
  const log = (io && io.log) || (() => {});
  log(`$ ${cmd.display}`);
  const started = Date.now();
  const beat = setInterval(() => log(`仍在执行（已 ${Math.round((Date.now() - started) / 1000)} 秒）`), 30000);
  let res;
  try {
    const opts = { timeoutMs, cwd: cmd.cwd };
    res = /\.(cmd|bat)$/i.test(cmd.file)
      ? await env.runShim(cmd.file, cmd.args, opts)
      : await env.run(cmd.file, cmd.args, opts);
  } finally {
    clearInterval(beat);
  }
  for (const line of splitLines(res.stdout)) log(line);
  for (const line of splitLines(res.stderr)) log(`[stderr] ${line}`);
  log(`退出码 ${res.code}，用时 ${res.ms} ms${res.timedOut ? '（超时被终止）' : ''}${res.error && !res.timedOut ? `，${res.error}` : ''}`);
  return res;
}

/** 只读查询：返回去掉首尾空白的 stdout，失败返回 null。 */
async function query(env, file, args, opts = {}) {
  const res = /\.(cmd|bat)$/i.test(file)
    ? await env.runShim(file, args, { timeoutMs: 60000, ...opts })
    : await env.run(file, args, { timeoutMs: 60000, ...opts });
  return res.code === 0 ? String(res.stdout || '').trim() : null;
}

// ---------- 命令包装器解析（npm/pnpm 生成的 cmd-shim 三件套） ----------

const NODE_RUNTIME = /^(node|node\.exe|node\$exe)$/i;

/**
 * 从包装器文本里找出它真正要运行的目标文件（相对包装器目录解析成绝对路径）。
 * 只认 %dp0% / %~dp0 / $basedir 前缀与带盘符的绝对路径；node 运行时本身不算目标。
 */
function parseWrapperTarget(text, dir) {
  const rel = [];
  const patterns = [/"%(?:~dp0|dp0%)\\?([^"%]+)"/gi, /"\$basedir[\\/]([^"$]+(?:\$exe)?)"/gi];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(text))) {
      const r = m[1].replace(/^[\\/]+/, '');
      if (!NODE_RUNTIME.test(path.basename(r.replace(/\//g, '\\')))) rel.push(r);
    }
  }
  if (rel.length) return path.resolve(dir, rel[rel.length - 1].replace(/\//g, '\\'));
  const abs = [];
  const reAbs = /"([A-Za-z]:\\[^"]+)"/g;
  let m;
  while ((m = reAbs.exec(text))) {
    if (!/\\(node|pwsh|powershell|cmd)\.exe$/i.test(m[1])) abs.push(m[1]);
  }
  return abs.length ? path.normalize(abs[abs.length - 1]) : null;
}

const WRAPPER_EXTS = ['', '.cmd', '.ps1', '.bat'];
const isWrapperName = (name, command) => {
  const lc = name.toLowerCase();
  return WRAPPER_EXTS.some(ext => lc === `${command.toLowerCase()}${ext}`);
};

// ---------- 版本目录排序 ----------

function versionKey(name) {
  const m = String(name).match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function compareVersionNames(a, b) {
  const ka = versionKey(a), kb = versionKey(b);
  if (!ka || !kb) return String(a).localeCompare(String(b));
  for (let i = 0; i < 3; i++) if (ka[i] !== kb[i]) return ka[i] - kb[i];
  return String(a).localeCompare(String(b));
}

module.exports = {
  SHIM_SAFE_ARG, sec, arr, spaceTarget, spacePart, tool, cliAgent, mgmtTool, configTool, configTarget,
  pc, fmtBytes, samePath, uniqPaths, lstatSafe, splitLines, runCommand, query,
  parseWrapperTarget, isWrapperName, WRAPPER_EXTS, versionKey, compareVersionNames,
};
