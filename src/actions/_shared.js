'use strict';
// 动作定义的共享辅助（Phase 3 自 catalog.js 迁出）：计划体构造、占用/进程检查、解析器与各类 def 工厂。
// 这里不做注册；DEFS 与 def() 在 registry.js，注册顺序由 catalog.js 的 require 顺序决定。

const fsp = require('fs').promises;
const path = require('path');
const os = require('os');
const net = require('net');
const { ps } = require('../core/ps');
const U = require('../util');
const H = require('./_util');
const Q = require('./quarantine');
// 导出类动作要用的 Markdown 生成（Phase 3 迁到 report/，此处合并成一个命名空间保持调用点不变）
const R = { ...require('../report/protectList'), ...require('../report/paneChecklist') };
const { walk } = require('../probes/fswalk');
const guard = require('./guard');
const P = require('./process');
const AI = require('../rules/aiData');
const AM = require('../rules/actionMeta');
const AID = require('../collectors/aiData');

const MIN = 60 * 1000;
const OK = { ok: true, reason: null };
const no = reason => ({ ok: false, reason });
const NO_SCAN = no('尚无巡检结果，请先运行一次巡检');
const home = () => os.homedir();
const CACHE_BACKUP = '不做备份：缓存可重新下载，不等于能逐字节恢复原缓存';

const CMD_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SCAN_ID_RE = /^\d{8}-\d{6}$/;
const EXEC_ID_RE = /^[0-9a-f]{16}$/;
const PKG_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;

function badParams(message) {
  const e = new Error(message);
  e.code = 'BAD_PARAMS';
  return e;
}
const pickCommand = p => {
  const c = String((p && p.command) || '');
  if (!CMD_RE.test(c)) throw badParams('command 参数无效');
  return c;
};
function localPath(v, name) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!/^[A-Za-z]:[\\/]/.test(s) || /[":<>|?*\0]/.test(s.slice(2))) throw badParams(`${name} 必须是本地盘符绝对路径`);
  return path.resolve(s);
}
const scanIdParam = p => {
  const id = String((p && p.scanId) || '');
  if (!SCAN_ID_RE.test(id)) throw badParams('scanId 参数无效');
  return { scanId: id };
};

function body(b) {
  return {
    summary: b.summary || '',
    targets: b.targets || [],
    commands: b.commands || [],
    keep: b.keep || [],
    impact: b.impact || [],
    expectedGainBytes: b.expectedGainBytes == null ? null : b.expectedGainBytes,
    backup: b.backup || '无需备份（不修改文件）',
    rollback: b.rollback || '无需回滚',
    prechecks: b.prechecks || [],
    ...(Array.isArray(b.explanation) && b.explanation.length ? { explanation: b.explanation } : {}),
    ...(b.facts ? { facts: b.facts } : {}),
  };
}

const target = (label, p, bytes = null, detail = null, extra = {}) => ({ label, path: p || null, bytes: bytes == null ? null : bytes, detail, ...extra });
const fsCmd = display => ({ display, file: 'node:fs', args: [] });
const firstExisting = async list => {
  for (const p of list) if (p && await U.exists(p)) return p;
  return null;
};

async function busyCheck(env, kind, label) {
  const r = await env.guard.managerBusy(kind);
  const name = `没有正在运行的 ${label}`;
  if (r.busy === null) return H.pc(name, false, `无法确认是否有 ${label} 在运行：${r.error}`);
  return H.pc(name, !r.busy, r.busy
    ? `检测到相关进程：${r.procs.map(p => `${p.name}(${p.pid})`).join('、')}；请等它们结束后重新生成计划`
    : '没有检测到相关进程');
}

async function processCheck(env, dirs, label, { blockingUnknown = false } = {}) {
  const r = await env.guard.processesUnder(dirs);
  if (!r.ok) return H.pc(`没有进程从${label}运行`, false, `无法查询进程：${r.error}`);
  const note = r.unknownExe ? `（另有 ${r.unknownExe} 个进程的程序路径无权读取，未纳入判断）` : '';
  if (r.processes.length) {
    return H.pc(`没有进程从${label}运行`, false, `正在运行：${r.processes.map(p => `${p.name}(${p.pid})`).join('、')}${note}`);
  }
  // 读不到程序路径的多是提权进程，它们可能正从该目录运行：不能声称"没有进程在运行"。
  // 隔离「正在运行的版本」风险更高，调用方可以要求未定时直接阻断（拿不准就拒绝）。
  if (r.conclusive === false) return H.pc(`未能完全确认没有进程从${label}运行`, false, `未发现${note}`, blockingUnknown);
  return H.pc(`没有进程从${label}运行`, true, `未发现${note}`);
}

async function lockCheck(env, files, extraNote) {
  const r = await env.guard.findLockers(files);
  const notes = [r.note, extraNote].filter(Boolean).join('；');
  if (!r.ok) return H.pc('没有文件被占用', false, `无法检查文件占用：${r.error}`);
  if (r.lockers.length) return H.pc('没有文件被占用', false, `占用进程：${r.lockers.map(l => `${l.name || '未知'}(${l.pid})`).join('、')}`);
  if (r.conclusive === false) {
    return H.pc('未能完全确认没有文件被占用', false, `只抽样检查了 ${r.checked}/${r.total} 个文件，未覆盖的部分未知${notes ? `；${notes}` : ''}`, false);
  }
  return H.pc('没有文件被占用', true, `检查了 ${r.checked} 个文件，未发现占用${notes ? `；${notes}` : ''}`);
}

// ---------- 启动类 ----------

const START_SCRIPT = [
  '$p = @{ FilePath = $env:CM_FILE }',
  'if ($env:CM_ARGS) { $p.ArgumentList = $env:CM_ARGS }',
  'if ($env:CM_CWD) { $p.WorkingDirectory = $env:CM_CWD }',
  "if ($env:CM_HIDDEN -eq '1') { $p.WindowStyle = 'Hidden' }",
  'Start-Process @p',
  "'started'",
].join('\n');

function launchCommand(spec) {
  const parts = [`Start-Process -FilePath "${spec.file}"`];
  if (spec.args) parts.push(`-ArgumentList '${spec.args}'`);
  if (spec.cwd) parts.push(`-WorkingDirectory "${spec.cwd}"`);
  if (spec.hidden) parts.push('-WindowStyle Hidden');
  return { display: parts.join(' '), file: U.PWSH, args: ['-NoProfile', '-Command', 'Start-Process'], visibleWindow: !spec.hidden };
}

// 不提权：普通 Start-Process；参数经环境变量传入，避免拼接脚本。
async function startProcess(env, spec, io) {
  const res = await env.pwsh(START_SCRIPT, {
    timeoutMs: 30000,
    env: { ...process.env, CM_FILE: spec.file, CM_ARGS: spec.args || '', CM_CWD: spec.cwd || '', CM_HIDDEN: spec.hidden ? '1' : '' },
  });
  const ok = res.code === 0;
  const why = U.firstLine(res.stderr) || res.error || `exit ${res.code}`;
  io.log(ok ? `已发出启动请求：${spec.file}${spec.args ? ` ${spec.args}` : ''}` : `启动失败：${why}`);
  return { ok, summary: ok ? `已启动 ${path.basename(spec.file)}` : `启动失败：${why}` };
}

async function waitForProcess(env, exe, seconds) {
  for (let i = 0; i < seconds; i++) {
    const r = await env.guard.processesUnder(path.dirname(exe));
    if (r.ok && r.processes.some(p => H.samePath(p.exePath, exe))) return true;
    await new Promise(res => setTimeout(res, 1000));
  }
  return false;
}

function portOpen(port, timeoutMs = 1000) {
  return new Promise(resolve => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = v => { s.destroy(); resolve(v); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

function exeLaunchDef({ id, title, toolId, suggestion, keep, impact, uacNote }) {
  const resolveExe = async (scan, config) => {
    const m = H.mgmtTool(scan, toolId);
    const c = H.configTool(config, toolId) || {};
    return firstExisting([m && m.path, ...H.arr(c.exe).map(U.expandPath)]);
  };
  return {
    id, title, suggestion,
    paramsSpec: {}, normalize: () => ({}), instances: () => [{}],
    available(scan, config) {
      if (!H.configTool(config, toolId)) return no('配置中没有这个工具');
      const m = H.mgmtTool(scan, toolId);
      // 巡检没给出安装状态（旧 schema 或该区块未采集）时按「拿不准就拒绝」处理：
      // 这与分析层的判断一致，也避免给出一个点了必然失败的启动按钮。
      if (!m) return no(`巡检没有包含 ${toolId} 的安装状态，请先重新巡检`);
      if (m.installed !== true) return no(`巡检未发现已安装的 ${m.name || toolId}`);
      return OK;
    },
    async plan(env) {
      const exe = await resolveExe(env.scan, env.config);
      const spec = exe ? { file: exe, args: null, cwd: path.dirname(exe), hidden: false } : null;
      return body({
        summary: exe ? `以普通权限启动 ${exe}` : '未找到可执行文件',
        targets: [target('程序', exe)],
        commands: spec ? [launchCommand(spec)] : [],
        keep, impact: [...impact, ...(uacNote ? [uacNote] : [])],
        rollback: '如需关闭，请在程序内正常退出',
        prechecks: [H.pc('程序存在', !!exe, exe || '配置与巡检中的路径都不存在')],
        facts: { launch: spec },
      });
    },
    execute: (env, plan, io) => startProcess(env, plan.facts.launch, io),
    async verify(env, plan) {
      const exe = plan.facts.launch.file;
      const seen = await waitForProcess(env, exe, 10);
      return { ok: seen, checks: [{ name: '进程已出现', ok: seen, detail: seen ? `已看到 ${path.basename(exe)} 在运行` : `10 秒内未看到 ${path.basename(exe)}${uacNote ? '（可能在等待 UAC 确认）' : ''}` }] };
    },
  };
}

function shellOpenDef({ id, title, suggestion, paramsSpec, normalize, instances, available, resolve, onDemand = false }) {
  return {
    id, title, suggestion,
    paramsSpec, normalize, instances, available, onDemand,
    async plan(env, params) {
      const r = await resolve(env, params);
      return body({
        summary: r.summary,
        targets: r.targets || [],
        commands: r.spec ? [launchCommand(r.spec)] : [],
        keep: r.keep || [], impact: r.impact || [],
        rollback: '不改变系统，无需回滚',
        prechecks: r.prechecks || [],
        facts: { launch: r.spec },
      });
    },
    execute: (env, plan, io) => startProcess(env, plan.facts.launch, io),
    async verify() {
      return { ok: true, checks: [{ name: '启动请求已发出', ok: true, detail: '系统已接受打开请求；窗口是否出现请在桌面确认' }] };
    },
  };
}

// config 中出现过的 doc/release 链接才放行。
function urlWhitelist(config) {
  const out = new Set();
  const visit = v => {
    if (Array.isArray(v)) return v.forEach(visit);
    if (v && typeof v === 'object') {
      for (const [k, val] of Object.entries(v)) {
        if ((k === 'doc' || k === 'release') && typeof val === 'string' && /^https:\/\/[^\s"'<>]+$/.test(val)) out.add(val);
        else visit(val);
      }
    }
  };
  visit(config);
  return [...out];
}

// ---------- 导出类 ----------

const reportPath = (env, name) => path.join(env.dirs.reports, name);

async function renderReportPair(scan, env = {}) {
  try {
    const rep = require('../report');
    if (typeof rep.renderSummary === 'function' && typeof rep.renderEvidence === 'function' && typeof rep.renderHandoffJson === 'function') {
      const config = env.config || U.loadConfig();
      let governance = null;
      try { governance = await require('../ledgerStore').view(scan, config); } catch { /* 摘要仍可生成 */ }
      const diff = await U.readJson(path.join(U.DIRS.runs, scan.id, 'diff.json'), null);
      const baseline = await require('../baselineStore').load().catch(() => null);
      const ctx = { governance, diff, baseline };
      return {
        report: rep.renderSummary(scan, config, ctx),
        evidence: rep.renderEvidence(scan, config),
        handoff: rep.renderHandoff(scan, config),
        handoffJson: JSON.stringify(rep.renderHandoffJson(scan, config, ctx), null, 2) + '\n',
        source: 'src/report/index.js',
      };
    }
    if (typeof rep.renderMarkdown === 'function' && typeof rep.renderHandoff === 'function') {
      return { report: rep.renderMarkdown(scan), evidence: rep.renderMarkdown(scan), handoff: rep.renderHandoff(scan), handoffJson: null, source: 'src/report/index.js' };
    }
  } catch { /* 报告模块尚不可用时退回巡检目录里已生成的文件 */ }
  return null;
}

async function readRunFile(scanId, name) {
  try { return await fsp.readFile(path.join(U.DIRS.runs, scanId, name), 'utf8'); } catch { return null; }
}

async function writeReport(file, text, io) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, text, 'utf8');
  io.log(`已写入 ${file}（${Buffer.byteLength(text)} 字节）`);
}

async function verifyFiles(files) {
  const checks = [];
  for (const f of files) {
    const st = await H.lstatSafe(f);
    checks.push({ name: `已生成 ${path.basename(f)}`, ok: !!st && st.size > 0, detail: st ? `${st.size} 字节` : '文件不存在' });
  }
  return { ok: checks.every(c => c.ok), checks };
}

// ---------- 缓存类 ----------

async function resolveNpm(env) {
  const node = H.tool(env.scan, 'node');
  const npm = H.tool(env.scan, 'npm');
  const cands = [];
  if (node && node.path) cands.push(path.join(path.dirname(node.path), 'npm.cmd'));
  if (npm && npm.path) cands.push(npm.path.replace(/\.ps1$/i, '.cmd'), npm.path);
  return firstExisting(cands.filter(c => /\.(cmd|exe)$/i.test(c)));
}
async function resolvePython(env) {
  const py = H.tool(env.scan, 'python');
  const d = H.sec(env.scan, 'devenv');
  return firstExisting([py && py.path, ...H.arr(d && d.pythons).map(p => p.path)].filter(p => p && /python\.exe$/i.test(p)));
}
async function resolveTool(env, id) {
  const t = H.tool(env.scan, id);
  if (!t) return null;
  const cands = [t.path, ...H.arr(t.allPaths)].filter(Boolean).flatMap(p => [p.replace(/\.ps1$/i, '.cmd'), p]);
  return firstExisting(cands.filter(c => /\.(cmd|exe)$/i.test(c)));
}

function cacheInfo(scan, config, targetId, partId) {
  const t = H.spaceTarget(scan, targetId);
  const cfg = H.configTarget(config, targetId) || {};
  const root = (t && t.path) || (cfg.path ? U.expandPath(cfg.path) : null);
  const part = partId ? H.spacePart(t, partId) : null;
  const cfgPart = partId ? H.arr(cfg.parts).find(p => p.id === partId) : null;
  const dir = partId ? ((part && part.path) || (root && cfgPart ? path.join(root, cfgPart.rel) : null)) : root;
  const m = part || t;
  return {
    t, root, dir, name: (part && part.name) || (t && t.name) || targetId,
    bytes: m ? m.allocatedBytes : null, complete: m ? m.complete !== false : false,
    externalHardlinkBytes: t ? t.externalHardlinkBytes : null,
  };
}

function cacheDef(o) {
  return {
    id: o.id, title: o.title, suggestion: o.suggestion,
    paramsSpec: o.paramsSpec || {},
    normalize: o.normalize || (() => ({})),
    instances: o.instances || (() => [{}]),
    confirm: () => o.phrase,
    available(scan, config, params) {
      if (!scan) return NO_SCAN;
      const info = cacheInfo(scan, config, o.targetIdOf(params), o.partId);
      if (!info.t) return no('本次巡检没有测量这个缓存');
      if (info.t.exists === false) return no('缓存目录不存在');
      // null/undefined 是「未测得」，与「测得为 0」不是一回事；不能把未测量报成「无需清理」
      if (info.bytes == null) return no('巡检未能测得该缓存的占用（可能是无权限或遍历未完成），无法确认可清理');
      if (info.bytes === 0) return no('巡检测得占用为 0，无需清理');
      const tl = H.tool(scan, o.toolId);
      if (!tl || !tl.found) return no(`巡检未找到 ${o.toolName}`);
      return OK;
    },
    async plan(env, params) {
      const info = cacheInfo(env.scan, env.config, o.targetIdOf(params), o.partId);
      const exe = await o.resolveExe(env);
      const pre = [H.pc(`找到 ${o.toolName}`, !!exe, exe || `未找到可执行的 ${o.toolName}`)];
      if (exe && o.dirQuery) {
        const out = await H.query(env, exe, o.dirQuery, { cwd: home() });
        const configured = out ? out.split(/\r?\n/).pop().trim() : null;
        pre.push(H.pc('实际缓存目录与巡检一致', !!configured && H.samePath(configured, info.root),
          configured ? `${o.toolName} 报告：${configured}；巡检：${info.root}` : `无法查询 ${o.toolName} 的缓存目录`));
      }
      const st = info.dir ? await H.lstatSafe(info.dir) : null;
      pre.push(H.pc('缓存目录存在', !!st && st.isDirectory() && !st.isSymbolicLink(), st ? info.dir : `不存在：${info.dir}`));
      pre.push(await busyCheck(env, o.busyKind, o.toolName));
      // uvx 等会直接从缓存里的环境运行程序，清理前确认没有进程从缓存目录启动。
      if (st && st.isDirectory()) pre.push(await processCheck(env, [info.dir], '缓存目录'));
      const cmd = exe ? { ...o.command(exe, info), cwd: home() } : null;
      if (cmd && /\.(cmd|bat)$/i.test(cmd.file)) {
        const bad = cmd.args.filter(a => !H.SHIM_SAFE_ARG.test(a));
        pre.push(H.pc('参数可安全传给 .cmd 入口', !bad.length, bad.length ? `含不安全字符（如空格）：${bad.join(' ')}` : '通过'));
      }
      if (!info.complete) pre.push(H.pc('巡检测量完整', false, '巡检时该目录未遍历完成，占用只是下界', false));
      const hard = info.externalHardlinkBytes;
      return body({
        summary: `${o.summaryVerb} ${info.dir}（巡检时实际占用 ${H.fmtBytes(info.bytes)}${info.complete ? '' : '，至少'}）`,
        targets: [target(info.name, info.dir, info.bytes, `巡检时实际占用 ${H.fmtBytes(info.bytes)}`, o.guardAllow ? { allow: o.guardAllow(info) } : {})],
        commands: cmd ? [cmd] : [],
        keep: o.keep(info),
        impact: [
          ...o.impact(info),
          ...(hard ? [`约 ${H.fmtBytes(hard)} 仍被目录外硬链接引用，删除后这部分不会回收`] : []),
          require('../../web/shared/copy.js').CACHE_NOT_BACKUP,
        ],
        expectedGainBytes: info.bytes,
        backup: CACHE_BACKUP,
        rollback: '不可回滚；需要时由包管理器按需重新下载',
        prechecks: pre,
      });
    },
    async execute(env, plan, io) {
      const res = await H.runCommand(env, plan.commands[0], io, { timeoutMs: o.timeoutMs || 45 * MIN });
      const ok = res.code === 0;
      return { ok, summary: ok ? `${o.title}：命令已完成` : `命令失败（退出码 ${res.code}${res.timedOut ? '，超时' : ''}）`, details: { exitCode: res.code, ms: res.ms, timedOut: res.timedOut } };
    },
    async verify(env, plan) {
      const t = plan.targets[0];
      const m = await walk(t.path, { budgetMs: 60000 });
      // 只有 ENOENT 才算"目录已不存在"；权限抖动/瞬时 IO 错分不清 → 核验降级为不通过
      const gone = !m.exists && m.statErrorCode === 'ENOENT';
      const unmeasurable = !m.exists && m.statErrorCode != null && m.statErrorCode !== 'ENOENT';
      const after = m.exists ? m.allocatedBytes : 0;
      // 精确释放量要求遍历完整且没有拒绝访问，否则只能给下界
      const precise = m.complete && m.denied === 0;
      // 未完成遍历 / 有拒绝访问时 after 只是下界，不能拿来判断"缩小"：否则 0 B 的下界会让核验假通过。
      const shrunk = gone || (precise && (t.bytes ? after < t.bytes * 0.5 : true)) || (precise && after < 64 * U.MiB);
      const freed = (t.bytes == null || !precise) ? null : Math.max(0, t.bytes - after);
      const freedText = freed != null ? `约释放 ${H.fmtBytes(freed)}` : '释放量只是下界（未能完成精确测量）';
      const rmName = o.strict ? '重新测量' : '重新测量（prune 释放量取决于现场）';
      const recheck = unmeasurable
        ? { name: rmName, ok: false, blocking: true,
            detail: `无法确认目录是否已清空：读取 ${t.path} 出错（${m.statErrorCode}）` }
        : { name: rmName, ok: o.strict ? shrunk : true, blocking: o.strict,
            detail: `巡检时 ${H.fmtBytes(t.bytes)}，现在 ${m.exists ? `${H.fmtBytes(after)}${precise ? '' : '（至少，测量未完成）'}` : '目录已不存在'}；${freedText}${m.exists && !precise && o.strict ? '；遍历未完成或有拒绝访问，无法确认是否已缩小' : ''}${o.strict ? '' : '（prune 只删未引用条目，释放量取决于现场）'}` };
      const checks = [recheck];
      const exe = plan.commands[0].file;
      const out = await H.query(env, exe, o.versionArgs, { cwd: home() });
      checks.push({ name: `${o.toolName} 仍可运行`, ok: !!out, detail: out ? U.firstLine(out) : '版本查询失败' });
      return { ok: checks.every(c => c.blocking === false ? true : c.ok), checks, freedBytes: freed };
    },
  };
}

// ---------- Git 复查（只读） ----------

async function liveGitFacts(env, repo, dir) {
  const rel = path.relative(repo, dir).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..')) return { ok: false, detail: '目录不在所属仓库内' };
  const ls = await env.git(repo, ['ls-files', '-z', '--', rel]);
  const ign = await env.git(repo, ['check-ignore', '-q', '--', rel]);
  if (ls.code !== 0) return { ok: false, detail: `git ls-files 失败：${U.firstLine(ls.stderr) || ls.error}` };
  const tracked = String(ls.stdout || '').split('\0').filter(Boolean).length;
  return { ok: true, tracked, ignored: ign.code === 0, ignoreCode: ign.code };
}

// ---------- 引用检查（快捷方式 / 计划任务），只读 ----------

// WScript.Shell 只用 CreateShortcut 读取属性，绝不调用 Save()；只返回命中的快捷方式/任务路径。
const REFS_SCRIPT = ps('action-refs');

function needleVariants(paths) {
  const out = new Set();
  for (const p of paths.filter(Boolean)) {
    const b = path.resolve(p);
    out.add(b);
    out.add(b.replace(/\\/g, '/'));
    out.add(b.replace(/\\/g, '\\\\'));
  }
  return [...out];
}

async function referenceChecks(env, paths) {
  const needles = needleVariants(paths);
  const pre = [];
  const r = await env.pwshJson(REFS_SCRIPT, { timeoutMs: 120000, env: { ...process.env, CM_NEEDLES: JSON.stringify(needles) } });
  if (!r.ok || !r.data) {
    pre.push(H.pc('快捷方式与计划任务没有引用这份安装', false, `无法检查：${r.error}`));
  } else {
    const hits = H.arr(r.data.hits);
    const lnk = hits.filter(h => h.kind === 'shortcut');
    const tasks = hits.filter(h => h.kind === 'task');
    const se = H.arr(r.data.shortcutErrors);
    if (se.length) pre.push(H.pc('快捷方式引用检查完整', false, `${se.length} 个快捷方式无法读取（${se.slice(0, 3).map(x => x.path || x.reason).join('；')}），不能确认没有被引用`));
    pre.push(H.pc('快捷方式没有引用这份安装', !lnk.length, lnk.length ? `命中：${lnk.map(h => h.path).join('；')}` : `检查了桌面、公共桌面与开始菜单的 ${r.data.shortcuts} 个快捷方式`));
    pre.push(H.pc('非 Microsoft 计划任务没有引用这份安装', !tasks.length && !r.data.taskError,
      r.data.taskError ? `无法读取计划任务：${r.data.taskError}` : (tasks.length ? `命中：${tasks.map(h => h.path).join('；')}` : `检查了 ${r.data.tasks} 个计划任务`)));
  }
  const vc = H.configTool(env.config, 'version-center');
  const cfgFile = vc && vc.root ? path.join(U.expandPath(vc.root), 'agents.config.json') : null;
  if (cfgFile) {
    let text = null, readError = null;
    try { text = await fsp.readFile(cfgFile, 'utf8'); } catch (e) {
      if (e && e.code !== 'ENOENT') readError = e.code || e.message;
    }
    const low = text ? text.toLowerCase() : '';
    const found = text != null && needles.some(n => low.includes(n.toLowerCase()));
    pre.push(H.pc('版本中心配置没有引用这份安装', !readError && !found,
      readError ? `无法读取 ${cfgFile}（${readError}），不能确认没有被引用`
        : text == null ? `${cfgFile} 不存在` : (found ? `${cfgFile} 中包含这份安装的路径` : `已检查 ${cfgFile}`)));
  }
  return pre;
}

const RESOLVE_SCRIPT = ps('action-resolve');
async function resolveCommand(env, command) {
  const r = await env.pwshJson(RESOLVE_SCRIPT, { timeoutMs: 30000, env: { ...process.env, CM_CMD: command } });
  if (!r.ok || !r.data) return { ok: false, paths: [], error: r.error };
  if (r.data.error) return { ok: false, paths: H.arr(r.data.paths), error: String(r.data.error) };
  return { ok: true, paths: H.arr(r.data.paths), error: null };
}

// ---------- 定义 ----------










// 失效入口与被遮蔽旧入口两个隔离动作：execute/rollback 行为完全一致，只是提示里的名词不同；改名结果核验也一致。
function quarantineEntry(noun) {
  return {
    async execute(env, plan, io) {
      const r = await Q.disableFiles(plan.targets.map(t => t.path), io.log);
      return {
        ok: r.ok,
        summary: r.ok ? `已隔离 ${r.renames.length} 个${noun}` : `隔离中断：${r.error}（已完成 ${r.renames.length} 个，可回滚）`,
        details: { renames: r.renames },
        undo: r.renames.length ? { renames: r.renames } : undefined,
      };
    },
    async rollback(env, record, io) {
      return Q.restoreRenames(record.undo && record.undo.renames, io.log);
    },
  };
}
// 逐项确认改名后「原名已空、目标名存在」——两个隔离动作的这段核验逐行相同
async function renameResultChecks(renames) {
  const checks = [];
  for (const r of renames) {
    const gone = !(await H.lstatSafe(r.from));
    const there = !!(await H.lstatSafe(r.to));
    checks.push({ name: `已改名 ${path.basename(r.from)}`, ok: gone && there, detail: gone && there ? r.to : '改名结果与预期不符' });
  }
  return checks;
}


// 被遮蔽的旧入口：PATH 上指向「非首选安装」的包装器（目标存在、但不是首选入口用的那份）。
// 原地改名即可让入口唯一，包文件不动，可一键改回；卸载旧包另由 entry.remove-duplicate 决定。
function installOf(a, p) {
  return H.arr(a && a.installs).find(i => i.root && p && U.isInside(i.root, p)) || null;
}
function primaryInstall(a) {
  if (!a || !a.primary) return null;
  const pr = H.arr(a.resolutions).find(r => H.samePath(r.path, a.primary));
  return installOf(a, a.primary) || (pr && pr.wrapperTarget ? installOf(a, pr.wrapperTarget) : null);
}
const V = require('../version');
// 只算「旧」入口：被遮蔽安装的版本严格低于首选；相同（多半是刻意兜底）、更新或无法比较都不动
function shadowedWrappers(a) {
  if (!a || a.status !== 'ok' || !a.primary || !a.version) return [];
  const prim = primaryInstall(a);
  return H.arr(a.resolutions).filter(r => {
    if (r.kind !== 'wrapper' || r.targetExists !== true || !r.wrapperTarget || H.samePath(r.path, a.primary)) return false;
    if (prim && U.isInside(prim.root, r.wrapperTarget)) return false;
    const inst = installOf(a, r.wrapperTarget);
    return !!inst && V.isOlder(inst.version, a.version);
  });
}

// 巡检太旧时入口判断可能已过时（用户可能刚升级或改过 PATH），隔离类入口动作要求先复扫
function scanFreshCheck(env) {
  const hours = (env.config && env.config.thresholds && env.config.thresholds.entryScanMaxAgeHours) || 6;
  const at = Date.parse((env.scan && (env.scan.finishedAt || env.scan.startedAt)) || '');
  const now = typeof env.nowMs === 'function' ? env.nowMs() : Date.now();
  const age = Number.isFinite(at) ? (now - at) / 3600000 : Infinity;
  return H.pc(`巡检在 ${hours} 小时以内（入口状态以现场为准）`, age <= hours,
    Number.isFinite(age) ? `巡检 ${env.scan.id}，距今约 ${age.toFixed(1)} 小时${age > hours ? '，请先重新巡检 Agent 入口' : ''}` : '无法确定巡检时间');
}

// 首选入口或同命令其他存活入口的文本里引用了候选（作为转发或回退目标）时，候选必须保留
async function referencedByLiveEntries(a, candidateFiles, exclude) {
  const refs = new Map();
  const live = H.arr(a.resolutions).filter(r => r.kind !== 'disabled' && r.path && !exclude.some(p => H.samePath(p, r.path)));
  const texts = [];
  for (const r of live) {
    if (/\.exe$/i.test(r.path)) continue;
    const st = await H.lstatSafe(r.path);
    if (!st || !st.isFile() || st.size > 256 * 1024) continue;
    let t = '', unreadable = false;
    try { t = (await fsp.readFile(r.path, 'utf8')).toLowerCase().replace(/\//g, '\\'); } catch (e) {
      if (e && e.code !== 'ENOENT') unreadable = true;
    }
    texts.push({ path: r.path, dir: path.dirname(r.path), t, unreadable });
  }
  for (const f of candidateFiles) {
    const full = f.toLowerCase();
    const base = path.basename(f).toLowerCase();
    const hit = texts.find(x => x.t.includes(full) || (H.samePath(x.dir, path.dirname(f)) && x.t.includes(base)))
      || texts.find(x => x.unreadable);
    if (hit) refs.set(f, hit.unreadable ? `${hit.path}（无法读取，按引用保留）` : hit.path);
  }
  return refs;
}
function keptShadowed(config, command) {
  const list = H.arr(config && config.entryPolicy && config.entryPolicy.keepShadowed);
  return list.find(x => x && String(x.command).toLowerCase() === String(command).toLowerCase()) || null;
}




function findDupInstall(a, params) {
  return H.arr(a && a.installs).find(i => i.manager === params.manager && i.packageName === params.packageName
    && (params.manager !== 'npm' || i.npmPrefix));
}





const KIND_NAME = require('../../web/shared/labels.js').BUILD_KIND_LABEL;


function codexState(scan, config) {
  const cs = H.sec(scan, 'space') && H.sec(scan, 'space').codexStandalone;
  if (!cs) return null;
  const old = H.arr(cs.versions).filter(v => v.keep === false && !v.isCurrent);
  const cfgRoot = config && config.codexStandalone && config.codexStandalone.root ? U.expandPath(config.codexStandalone.root) : null;
  return { cs, old, cfgRoot };
}


function aiScanRoot(scan, rootId) {
  const ai = H.sec(scan, 'agents') && H.sec(scan, 'agents').ai;
  return H.arr(ai && ai.versions && ai.versions.roots).find(r => r && r.id === rootId) || null;
}

function aiRootDesc(rootId) {
  return AI.VERSION_ROOTS.find(r => r.id === rootId) || null;
}

async function readAiLiveRoot(env, desc, root) {
  let ents;
  try { ents = await fsp.readdir(root, { withFileTypes: true }); }
  catch (e) { return { ok: false, error: `版本根无法列出：${e.message}`, names: [], pin: null }; }
  const names = ents.filter(e => e.isDirectory() && !e.isSymbolicLink() && AI.isVersionCandidate(e.name)).map(e => e.name);
  if (!names.length) return { ok: false, error: '版本根下没有版本目录', names, pin: null };
  const pin = await AID.readPinCurrent(desc, names, { addLimit: () => {} }, process.env, root);
  return { ok: true, error: null, names, pin };
}


function processEndDef(force) {
  const id = force ? 'process.force-end' : 'process.end';
  const label = force ? '强制结束进程' : '结束进程';
  return {
    id, title: label, suggestion: null,
    paramsSpec: { pid: '巡检 processes.top 中的 PID', name: '进程名', createdAt: '巡检记录的创建时间（毫秒）' },
    normalize: p => {
      const pid = Number(p && p.pid);
      if (!Number.isInteger(pid) || pid <= 4 || pid > 2 ** 31 - 1) throw badParams('pid 参数无效');
      const createdAt = Number(p && p.createdAt);
      if (!Number.isFinite(createdAt) || createdAt <= 0) throw badParams('createdAt 参数无效');
      const name = String((p && p.name) || '').slice(0, 200);
      if (!name) throw badParams('name 参数无效');
      return { pid, name, createdAt, force };
    },
    instances: (scan, config) => P.candidates(scan, config).map(x => ({ ...x, force })),
    onDemand: true,
    confirm: p => P.confirm({ ...p, force }),
    available(scan, config, params) {
      if (!scan) return NO_SCAN;
      const d = H.sec(scan, 'processes');
      const proc = H.arr(d && d.top).find(x => Number(x.pid) === params.pid);
      if (!proc) return no('这个进程不在本次巡检的进程明细中');
      if (Number(proc.createdAt) !== params.createdAt) return no('巡检记录里的进程创建时间与参数不一致');
      return P.eligibility(proc, { config, scan });
    },
    async plan(env, params) {
      const d = H.sec(env.scan, 'processes');
      const scanProc = H.arr(d && d.top).find(x => Number(x.pid) === params.pid) || null;
      const live = await P.inspect(env, params.pid);
      const pre = [];
      let exe = scanProc ? scanProc.exePath : null;
      if (!live.ok) {
        pre.push(H.pc('进程仍存在且可读取', false, live.error));
      } else if (!live.found) {
        pre.push(H.pc('进程仍存在', false, '进程已经退出'));
      } else {
        const created = Number(live.data.created);
        pre.push(H.pc('PID 未被复用', Number.isFinite(created) && Math.abs(created - params.createdAt) <= 2000,
          `巡检 ${params.createdAt}，现场 ${Number.isFinite(created) ? created : '未知'}`));
        pre.push(H.pc('名称与计划一致', procNameOf(live.data.name) === procNameOf(params.name),
          `巡检 ${params.name}，现场 ${live.data.name || '未知'}`));
        exe = live.data.exe || exe;
        const elig = P.eligibility({
          pid: params.pid, name: live.data.name || params.name, exePath: live.data.exe, createdAt: created,
        }, { config: env.config, scan: env.scan });
        pre.push(H.pc('允许结束该进程', elig.ok, elig.reason || '通过'));
      }
      const targetLabel = `${params.name} (${params.pid})`;
      return body({
        summary: `${force ? '强制结束' : '温和结束'}进程 ${params.name}（PID ${params.pid}）`,
        targets: [target(targetLabel, null, null, `程序：${exe || '未知'}；${force ? '强制结束（TerminateProcess）' : '温和结束（请求关闭主窗口）'}；进程结束不可回滚`)],
        commands: [{ display: `pwsh -NoProfile: Get-CimInstance Win32_Process（核对 PID/创建时间）→ ${force ? 'Process.Kill()' : 'Process.CloseMainWindow()'}`, file: 'node:process', args: [] }],
        keep: ['不结束本工具自身及其子进程', '不结束系统关键进程、系统目录内进程、勿动名单进程', '不做服务控制、不重启机器'],
        impact: force
          ? ['强制结束不会给应用保存机会，未保存的数据可能丢失；桌面程序、数据库、正在写入的文件尤其明显', '只结束目标进程，不保证其子进程/服务随之退出；目标可能由系统服务自动拉起，这不是阻止重启的机制']
          : ['温和结束只请求关闭主窗口；没有主窗口或应用忽略关闭消息时会失败，不会自动升级为强制结束', '只结束目标进程，不保证其子进程/服务随之退出；应用可能弹出保存确认，请留在桌面前确认'],
        expectedGainBytes: null,
        backup: '不做备份：进程结束不是文件操作，无法复制未保存的内存状态',
        rollback: '不可回滚（进程不会自动重启）；需要时由你手动重新启动',
        prechecks: pre,
        explanation: P.explain(env.scan, scanProc),
        facts: { pid: params.pid, name: params.name, createdAt: params.createdAt, force, exe },
      });
    },
    async execute(env, plan) {
      const r = await P.end(env, { pid: plan.params.pid, createdAt: plan.params.createdAt, force: plan.params.force });
      return r.ok
        ? { ok: true, summary: `${plan.params.force ? '已强制结束' : '已结束'}进程 ${plan.params.name}（PID ${plan.params.pid}）`, details: { pid: plan.params.pid, name: plan.params.name, force: plan.params.force, result: r.data } }
        : { ok: false, summary: `结束进程失败：${r.error}` };
    },
    async verify(env, plan) {
      const live = await P.inspect(env, plan.params.pid);
      if (!live.ok) return { ok: false, checks: [{ name: '进程状态可核验', ok: false, detail: live.error || '查询失败，不能确认是否已退出' }] };
      if (!live.found) return { ok: true, checks: [{ name: '原进程已退出', ok: true, detail: `PID ${plan.params.pid} 已不存在` }] };
      const created = Number(live.data.created);
      const known = Number.isFinite(created);
      const same = known && Math.abs(created - plan.params.createdAt) <= 2000;
      const reused = known && !same;
      return {
        ok: reused,
        checks: [{ name: '原进程已退出', ok: reused, detail: reused ? `PID 已被 ${live.data.name || '其他进程'} 复用，原进程已退出` : (same ? '同一进程仍在运行' : '读不到创建时间，不能判定原进程已退出') }],
      };
    },
    // 进程结束没有 undo：不提供 rollback。
  };
}

const procNameOf = n => String(n || '').split(/[\\/]/).filter(Boolean).pop().replace(/\.exe$/i, '').toLowerCase();




// ---------- 安装版本核对（回滚前确认没有被用户升级） ----------

const runEntry = (env, file, args, opts) => (/\.(cmd|bat)$/i.test(file)
  ? env.runShim(file, args, opts) : env.run(file, args, opts));

function versionFromDepsJson(text, pkg) {
  let root;
  try { root = JSON.parse(String(text || '')); } catch { return { parsed: false, version: null }; }
  const seen = new Set();
  const walk = o => {
    if (!o || typeof o !== 'object' || seen.has(o)) return null;
    seen.add(o);
    const deps = o.dependencies;
    if (deps && typeof deps === 'object' && deps[pkg] && typeof deps[pkg].version === 'string') return deps[pkg].version;
    for (const v of Object.values(o)) {
      const hit = Array.isArray(v) ? v.map(walk).find(Boolean) : walk(v);
      if (hit) return hit;
    }
    return null;
  };
  return { parsed: true, version: walk(root) || null };
}

/** 查询 npm/pnpm 全局安装的包版本；查询失败与「未安装」分开返回。 */
async function queryManagerVersion(env, { manager, file, pkg, prefix = null } = {}) {
  if (!file) return { ok: false, error: `缺少 ${manager || ''} 可执行文件` };
  const args = manager === 'pnpm'
    ? ['list', '-g', pkg, '--depth=0', '--json']
    : ['ls', '-g', ...(prefix ? ['--prefix', prefix] : []), pkg, '--depth=0', '--json'];
  let res;
  try { res = await runEntry(env, file, args, { timeoutMs: 60000, cwd: home() }); } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
  if (res.timedOut) return { ok: false, error: '版本查询超时' };
  if (res.error) return { ok: false, error: res.error };
  const p = versionFromDepsJson(res.stdout, pkg);
  // npm/pnpm 在包不存在时常返回 0/1，但仍给出可解析的 JSON；其它退出码或权限/网络错误按查询失败处理。
  const stderr = String(res.stderr || '');
  if (!p.parsed || (res.code !== 0 && res.code !== 1)
    || (/EACCES|EPERM|ENOENT|EIO|ECONN|ENOTFOUND|ETIMEDOUT|ERR_INVALID/i.test(stderr) && !p.version)) {
    return { ok: false, error: U.firstLine(stderr) || res.error || `退出码 ${res.code}` };
  }
  return { ok: true, installed: !!p.version, version: p.version };
}

function versionFromWingetList(stdout, id) {
  const target = String(id || '').toLowerCase();
  const boundary = c => c === undefined || /\s/.test(c);
  // winget 在部分终端会输出 ANSI/进度控制序列，先剥掉再按列解析。
  for (const line of U.stripAnsi(String(stdout || '')).split(/\r?\n/)) {
    // 表格列之间通常是两个以上空格；先按列找独立 ID，找不到再退回字符边界匹配。
    const cells = line.trim().split(/\s{2,}/);
    const ci = cells.findIndex(c => c.toLowerCase() === target);
    if (ci >= 0) return { found: true, version: cells[ci + 1] || null };
    const low = line.toLowerCase();
    let at = 0;
    while ((at = low.indexOf(target, at)) >= 0) {
      const end = at + target.length;
      if (boundary(low[at - 1]) && boundary(low[end])) {
        const rest = line.slice(end).trim();
        const m = /^(\S+)/.exec(rest);
        return { found: true, version: m ? m[1] : null };
      }
      at = end;
    }
  }
  return { found: false, version: null };
}

async function queryWingetVersion(env, file, wingetId) {
  const res = await runEntry(env, file, ['list', '--id', wingetId, '-e', '--accept-source-agreements', '--disable-interactivity'], { timeoutMs: 120000, cwd: home() });
  if (res.code !== 0) return { ok: false, error: U.firstLine(res.stderr) || res.error || `退出码 ${res.code}` };
  return { ok: true, ...versionFromWingetList(res.stdout, wingetId) };
}

function installDef({ id, toolId, name, wingetId, extraKeep }) {
  const args = ['install', '--id', wingetId, '-e', '--source', 'winget', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'];
  const cfgExes = config => H.arr((H.configTool(config, toolId) || {}).exe).map(U.expandPath);
  return {
    id, title: `安装 ${name}`, suggestion: 'tools',
    paramsSpec: {}, normalize: () => ({}), instances: () => [{}],
    confirm: () => `安装 ${name}`,
    available(scan) {
      if (!scan) return NO_SCAN;
      const m = H.mgmtTool(scan, toolId);
      if (!m) return no('本次巡检没有采集这个工具');
      if (m.installed) return no(`${name} 已安装${m.path ? `：${m.path}` : ''}`);
      const w = H.tool(scan, 'winget');
      if (!w || !w.found) return no('巡检未找到 winget');
      return OK;
    },
    async plan(env) {
      const winget = await resolveTool(env, 'winget');
      const present = await firstExisting(cfgExes(env.config));
      // 安装前必须用 winget 现场确认包未安装；巡检的 installed=false 可能来自读不到证据。
      let listed = false, listKnown = false;
      if (winget) {
        const res = await env.run(winget, ['list', '--id', wingetId, '-e', '--accept-source-agreements', '--disable-interactivity'], { timeoutMs: 120000, cwd: home() });
        listKnown = res.code === 0;
        listed = listKnown && String(res.stdout).toLowerCase().includes(wingetId.toLowerCase());
      }
      const pre = [
        H.pc('找到 winget', !!winget, winget || '未找到 winget.exe'),
        H.pc(`${name} 尚未安装`, !present && listKnown && !listed,
          present ? `已存在 ${present}` : !listKnown ? 'winget list 查询失败，无法确认是否已安装' : listed ? `winget 已登记 ${wingetId}` : '配置位置不存在，winget 未登记'),
        await busyCheck(env, 'winget', 'winget'),
        await busyCheck(env, 'msiexec', 'Windows Installer 安装（msiexec/UAC 确认）'),
      ];
      return body({
        summary: `用 winget 从官方源安装 ${name}（${wingetId}）`,
        targets: [target(name, null, null, wingetId)],
        commands: winget ? [{ display: `winget ${args.join(' ')}`, file: winget, args, cwd: home() }] : [],
        keep: [...extraKeep, '不修改 PATH、不改其他软件'],
        impact: [
          '安装器可能弹出 UAC 提权确认，需要你在本机桌面上点「是」；在非管理员的远程会话中，machine-scope 安装器会卡在 UAC 安全桌面并留下占锁进程（见 MACHINE.md 已知坑）',
          'winget 下载走 Delivery Optimization，网络受限时可能很慢；本工具最多等待 30 分钟',
        ],
        backup: '无需备份（新增安装）',
        rollback: `winget uninstall --id ${wingetId} -e`,
        prechecks: pre,
        facts: { wingetId },
      });
    },
    async execute(env, plan, io) {
      const res = await H.runCommand(env, plan.commands[0], io, { timeoutMs: 30 * MIN });
      const ok = res.code === 0;
      // 记录安装后的版本，回滚时用它确认用户没有在期间升级；查询失败也保留错误，回滚会失败关闭。
      let installedVersion = null, versionError = null;
      if (ok) {
        const q = await queryWingetVersion(env, plan.commands[0].file, wingetId).catch(e => ({ ok: false, error: e && e.message ? e.message : String(e) }));
        if (q.ok && q.found) installedVersion = q.version;
        else versionError = q.ok ? 'winget list 未列出该包' : q.error;
        if (!installedVersion) io.log(`安装后未能确认 ${name} 的版本（${versionError || '版本列为空'}）；回滚前会再次核对`);
      }
      return {
        ok, summary: ok ? `已安装 ${name}` : `winget 安装失败（退出码 ${res.code}${res.timedOut ? '，超时' : ''}）`,
        details: { exitCode: res.code, installedVersion, versionError },
        undo: ok ? { winget: plan.commands[0].file, uninstall: wingetId, installedVersion, versionError } : undefined,
      };
    },
    async verify(env, plan) {
      const winget = plan.commands[0].file;
      const res = await env.run(winget, ['list', '--id', wingetId, '-e', '--accept-source-agreements', '--disable-interactivity'], { timeoutMs: 120000, cwd: home() });
      const listed = res.code === 0 && String(res.stdout).toLowerCase().includes(wingetId.toLowerCase());
      const exe = await firstExisting(cfgExes(env.config));
      return { ok: listed, checks: [
        { name: 'winget 已登记安装', ok: listed, detail: listed ? wingetId : `winget list 未列出（退出码 ${res.code}）` },
        // 只做信息展示：winget 装的位置可能与配置不同（快捷方式、多盘符），不阻断核验
        { name: '配置位置（信息项）', ok: !!exe, blocking: false, detail: exe ? `配置位置存在：${exe}` : '不在配置列出的位置（以 winget 登记为准）' },
      ] };
    },
    async rollback(env, record, io) {
      const u = record.undo || {};
      if (u.uninstall !== wingetId) return { ok: false, summary: '记录中没有可卸载的包' };
      const winget = (u.winget && await U.exists(u.winget)) ? u.winget : await resolveTool(env, 'winget');
      if (!winget) return { ok: false, summary: '找不到 winget' };
      const q = await queryWingetVersion(env, winget, wingetId).catch(e => ({ ok: false, error: e && e.message ? e.message : String(e) }));
      if (!q.ok) return { ok: false, summary: `无法核对 ${wingetId} 的当前版本（${q.error}），拒绝自动卸载` };
      if (!q.found) return { ok: true, summary: `${wingetId} 已不在安装列表，无需卸载` };
      if (!u.installedVersion) {
        return { ok: false, summary: `安装时未记录到可核对的版本（当前 ${q.version || '未知'}），拒绝自动卸载，请人工核对` };
      }
      if (q.version !== u.installedVersion) {
        return { ok: false, summary: `当前版本 ${q.version || '未知'} 与安装时 ${u.installedVersion} 不同（可能已被升级），拒绝自动卸载` };
      }
      const res = await H.runCommand(env, { display: `winget uninstall --id ${wingetId} -e`, file: winget, args: ['uninstall', '--id', wingetId, '-e'], cwd: home() }, io, { timeoutMs: 30 * MIN });
      return { ok: res.code === 0, summary: res.code === 0 ? `已卸载 ${name}` : `卸载失败（退出码 ${res.code}）` };
    },
  };
}


// ---------- 2.0 修复类 ----------

// Git 不认的 .git 标记：原地改名为 .git.cm-quarantine-<时间>，内容一字不动；专用闸门见 guard.assertInvalidGitMarker。
const markerOf = (scan, dir) => H.arr(H.sec(scan, 'git') && H.sec(scan, 'git').invalidMarkers).find(m => m && m.path && H.samePath(m.path, dir)) || null;
const WT_REASON = /worktree list/;


// 用户级 PATH（HKCU\Environment\Path）里的失效与重复条目。只动用户级，先导出备份到 reports/，回滚写回原值。
// 修改注册表永远不进自动批次（autofix 里登记为 manual）。
const USER_PATH_READ = ps('user-path-read');
// 写入前在同一进程里再读一次，与计划时的原值不符就不写；写完广播 WM_SETTINGCHANGE 让新开的程序拿到新值。
const USER_PATH_WRITE = ps('user-path-write');

const pathKey = s => String(s || '').trim().replace(/[\\/]+$/, '').toLowerCase();
function expandVars(s, envMap) {
  return String(s).replace(/%([^%;]+)%/g, (all, name) => {
    const k = Object.keys(envMap).find(x => x.toLowerCase() === name.toLowerCase());
    return k != null && envMap[k] != null ? envMap[k] : all;
  });
}

/**
 * 纯函数：给出清理后的用户级 PATH。只删三类：空条目、与前面（用户级或系统级）重复的条目、目录确实不存在的条目。
 * 含无法展开的变量、相对路径、盘符不存在（移动盘/未挂载）、无法确认是否存在的条目一律保留。
 * 末尾分号产生的空条目不算 removed（不改变解析结果），单独放进 notes 让调用方在文案里显式说明。
 * @param {{raw:string, machine:string, envMap:object, probe:Map<string,'exists'|'missing'|'unknown'|'no-drive'>}} o
 */
function planUserPath({ raw, machine, envMap, probe }) {
  const parts = String(raw || '').split(';');
  const seen = new Set(String(machine || '').split(';').map(x => expandVars(x, envMap)).map(pathKey).filter(Boolean));
  const machineKeys = new Set(seen);
  const keep = [], removed = [], kept = [], notes = [];
  for (const [i, entry] of parts.entries()) {
    const t = entry.trim();
    if (!t) {
      // 末尾分号产生的空条目不改变解析结果，但会让新值与旧值不同；单独记一笔让它在确认文案里显式出现
      if (i === parts.length - 1 && parts.length > 1) { notes.push('末尾分号'); continue; }
      removed.push({ entry, reason: '空条目' });
      continue;
    }
    const ex = expandVars(t, envMap);
    const key = pathKey(ex);
    if (seen.has(key)) { removed.push({ entry: t, reason: machineKeys.has(key) ? '与系统级 PATH 重复（系统级排在前面，已生效）' : '与前面的用户级条目重复' }); continue; }
    seen.add(key);
    if (/%[^%]+%/.test(ex)) { keep.push(t); kept.push({ entry: t, reason: '含无法展开的变量，保留' }); continue; }
    if (!/^[A-Za-z]:\\/.test(ex)) { keep.push(t); kept.push({ entry: t, reason: '不是本地盘符绝对路径，保留' }); continue; }
    const st = probe.get(key) || 'unknown';
    if (st === 'missing') { removed.push({ entry: t, reason: `目录不存在：${ex}` }); continue; }
    keep.push(t);
    if (st === 'no-drive') kept.push({ entry: t, reason: '盘符当前不存在（可能是移动盘或未挂载），保留' });
    else if (st === 'unknown') kept.push({ entry: t, reason: '无法确认是否存在，保留' });
  }
  return { value: keep.join(';'), removed, kept, notes };
}

async function probePaths(raw, envMap) {
  const out = new Map();
  for (const e of String(raw || '').split(';')) {
    const ex = expandVars(e.trim(), envMap);
    if (!/^[A-Za-z]:\\/.test(ex) || /%[^%]+%/.test(ex)) continue;
    const key = pathKey(ex);
    if (out.has(key)) continue;
    if (!(await U.exists(`${ex.slice(0, 2)}\\`))) { out.set(key, 'no-drive'); continue; }
    try { await fsp.stat(ex); out.set(key, 'exists'); } catch (err) { out.set(key, err && err.code === 'ENOENT' ? 'missing' : 'unknown'); }
  }
  return out;
}

async function readUserPath(env) {
  const r = await env.pwshJson(USER_PATH_READ, { timeoutMs: 30000 });
  if (!r.ok) return { ok: false, error: r.error };
  const d = r.data || {};
  return { ok: true, raw: d.raw == null ? null : String(d.raw), kind: d.kind || null, machine: String(d.machine || '') };
}

async function writeUserPath(env, expect, value, kind) {
  const r = await env.pwshJson(USER_PATH_WRITE, { timeoutMs: 60000, env: { ...process.env, CM_EXPECT: expect, CM_VALUE: value, CM_KIND: kind } });
  if (!r.ok) return { ok: false, reason: r.error };
  return r.data && r.data.ok ? { ok: true, broadcast: r.data.broadcast !== false } : { ok: false, reason: r.data && r.data.reason === 'changed' ? '写入前发现 PATH 已被其他程序修改，未写入' : '写入失败' };
}


/** 巡检里用户级 PATH 的失效（目录不存在）与重复条目，供 available/instances 与分析层共用。 */
function userPathIssues(scan) {
  const d = H.sec(scan, 'agents');
  const dirs = H.arr(d && d.pathDirs);
  const seen = new Set();
  const out = [];
  for (const p of dirs) {
    const key = pathKey(p.dir);
    if (!key) continue;
    if (p.scope === 'user' && seen.has(key)) out.push({ dir: p.dir, reason: 'duplicate' });
    else if (p.scope === 'user' && p.exists === false && /^[a-z]:\\/.test(key)) out.push({ dir: p.dir, reason: 'missing' });
    seen.add(key);
  }
  return out;
}


module.exports = {
  AI, AID, AM, CACHE_BACKUP, CMD_RE, EXEC_ID_RE, H, KIND_NAME, KIND_NAME, MIN, NO_SCAN, OK, P, PKG_RE, Q, R, REFS_SCRIPT, RESOLVE_SCRIPT, SCAN_ID_RE, START_SCRIPT, U, USER_PATH_READ, USER_PATH_WRITE, V, V, WT_REASON, aiRootDesc, aiScanRoot, badParams, body, busyCheck, cacheDef, cacheInfo, codexState, exeLaunchDef, expandVars, findDupInstall, firstExisting, fsCmd, fsp, guard, home, installDef, installOf, keptShadowed, launchCommand, liveGitFacts, localPath, lockCheck, markerOf, needleVariants, net, no, os, path, pathKey, pickCommand, planUserPath, portOpen, primaryInstall, probePaths, procNameOf, processCheck, processEndDef, ps, quarantineEntry, queryManagerVersion, readAiLiveRoot, readRunFile, readUserPath, referenceChecks, referencedByLiveEntries, renameResultChecks, renderReportPair, reportPath, resolveCommand, resolveNpm, resolvePython, resolveTool, scanFreshCheck, scanIdParam, shadowedWrappers, shellOpenDef, startProcess, target, urlWhitelist, userPathIssues, verifyFiles, waitForProcess, walk, writeReport, writeUserPath,
};