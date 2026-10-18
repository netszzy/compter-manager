'use strict';
// 动作目录。available 是纯函数（只看巡检与配置，分析层与界面共用同一份 id/参数）；
// plan 只读地重新检查现场；execute/verify/rollback 只在用户确认后由 index.js 调用。

const fsp = require('fs').promises;
const path = require('path');
const os = require('os');
const net = require('net');
const U = require('../util');
const H = require('./_util');
const Q = require('./quarantine');
const R = require('./_render');
const { walk } = require('./_measure');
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

async function processCheck(env, dirs, label) {
  const r = await env.guard.processesUnder(dirs);
  if (!r.ok) return H.pc(`没有进程从${label}运行`, false, `无法查询进程：${r.error}`);
  const note = r.unknownExe ? `（另有 ${r.unknownExe} 个进程的程序路径无权读取，未纳入判断）` : '';
  if (r.processes.length) {
    return H.pc(`没有进程从${label}运行`, false, `正在运行：${r.processes.map(p => `${p.name}(${p.pid})`).join('、')}${note}`);
  }
  // 读不到程序路径的多是提权进程，它们可能正从该目录运行：不能声称"没有进程在运行"。
  // 也不因此阻断（真在用则改名会自然失败），按「未定」显示成警告。
  if (r.conclusive === false) return H.pc(`未能完全确认没有进程从${label}运行`, false, `未发现${note}`, false);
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
      if (m && m.installed === false) return no(`巡检未发现已安装的 ${m.name || toolId}`);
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

function renderReportPair(scan) {
  try {
    const rep = require('../report');
    if (typeof rep.renderMarkdown === 'function' && typeof rep.renderHandoff === 'function') {
      return { report: rep.renderMarkdown(scan), handoff: rep.renderHandoff(scan), source: 'src/report.js' };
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
      const shrunk = gone || (t.bytes ? after < t.bytes * 0.5 : true) || after < 64 * U.MiB;
      // 精确释放量要求遍历完整且没有拒绝访问，否则只能给下界
      const precise = m.complete && m.denied === 0;
      const freed = (t.bytes == null || !precise) ? null : Math.max(0, t.bytes - after);
      const freedText = freed != null ? `约释放 ${H.fmtBytes(freed)}` : '释放量只是下界（未能完成精确测量）';
      const rmName = o.strict ? '重新测量' : '重新测量（prune 释放量取决于现场）';
      const recheck = unmeasurable
        ? { name: rmName, ok: false, blocking: true,
            detail: `无法确认目录是否已清空：读取 ${t.path} 出错（${m.statErrorCode}）` }
        : { name: rmName, ok: o.strict ? shrunk : true, blocking: o.strict,
            detail: `巡检时 ${H.fmtBytes(t.bytes)}，现在 ${m.exists ? `${H.fmtBytes(after)}${precise ? '' : '（至少，测量未完成）'}` : '目录已不存在'}；${freedText}${o.strict ? '' : '（prune 只删未引用条目，释放量取决于现场）'}` };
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
const REFS_SCRIPT = String.raw`
$needles = @($env:CM_NEEDLES | ConvertFrom-Json)
$hit = { param($text) foreach ($n in $needles) { if ($text -and $text.IndexOf($n, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true } }; return $false }
$dirs = @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('CommonDesktopDirectory'),
          [Environment]::GetFolderPath('StartMenu'), [Environment]::GetFolderPath('CommonStartMenu')) |
        Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -Unique
$sh = New-Object -ComObject WScript.Shell
$hits = [System.Collections.Generic.List[object]]::new()
$lnkCount = 0
foreach ($d in $dirs) {
  foreach ($f in @(Get-ChildItem -LiteralPath $d -Filter *.lnk -Recurse -File -ErrorAction SilentlyContinue)) {
    $lnkCount++
    try { $s = $sh.CreateShortcut($f.FullName); $text = "$($s.TargetPath) $($s.Arguments) $($s.WorkingDirectory)" } catch { continue }
    if (& $hit $text) { $hits.Add([pscustomobject]@{ kind = 'shortcut'; path = $f.FullName }) }
  }
}
$taskCount = 0; $taskError = $null
try {
  foreach ($t in @(Get-ScheduledTask -ErrorAction Stop | Where-Object { $_.TaskPath -notlike '\Microsoft\*' })) {
    $taskCount++
    foreach ($a in @($t.Actions)) {
      if (& $hit "$($a.Execute) $($a.Arguments) $($a.WorkingDirectory)") { $hits.Add([pscustomobject]@{ kind = 'task'; path = "$($t.TaskPath)$($t.TaskName)" }); break }
    }
  }
} catch { $taskError = $_.Exception.Message }
[pscustomobject]@{ hits = @($hits); shortcuts = $lnkCount; tasks = $taskCount; taskError = $taskError } | ConvertTo-Json -Depth 4 -Compress
`;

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
    pre.push(H.pc('快捷方式没有引用这份安装', !lnk.length, lnk.length ? `命中：${lnk.map(h => h.path).join('；')}` : `检查了桌面、公共桌面与开始菜单的 ${r.data.shortcuts} 个快捷方式`));
    pre.push(H.pc('非 Microsoft 计划任务没有引用这份安装', !tasks.length && !r.data.taskError,
      r.data.taskError ? `无法读取计划任务：${r.data.taskError}` : (tasks.length ? `命中：${tasks.map(h => h.path).join('；')}` : `检查了 ${r.data.tasks} 个计划任务`)));
  }
  const vc = H.configTool(env.config, 'version-center');
  const cfgFile = vc && vc.root ? path.join(U.expandPath(vc.root), 'agents.config.json') : null;
  if (cfgFile) {
    let text = null;
    try { text = await fsp.readFile(cfgFile, 'utf8'); } catch { /* 不存在则不构成引用 */ }
    const low = text ? text.toLowerCase() : '';
    const found = text != null && needles.some(n => low.includes(n.toLowerCase()));
    pre.push(H.pc('版本中心配置没有引用这份安装', !found, text == null ? `${cfgFile} 不存在` : (found ? `${cfgFile} 中包含这份安装的路径` : `已检查 ${cfgFile}`)));
  }
  return pre;
}

const RESOLVE_SCRIPT = String.raw`
$r = @(Get-Command -Name $env:CM_CMD -All -CommandType Application,ExternalScript -ErrorAction SilentlyContinue | ForEach-Object { $_.Source })
[pscustomobject]@{ paths = $r } | ConvertTo-Json -Compress
`;
async function resolveCommand(env, command) {
  const r = await env.pwshJson(RESOLVE_SCRIPT, { timeoutMs: 30000, env: { ...process.env, CM_CMD: command } });
  return r.ok && r.data ? { ok: true, paths: H.arr(r.data.paths) } : { ok: false, paths: [], error: r.error };
}

// ---------- 定义 ----------

const DEFS = [];
const def = d => (DEFS.push(d), d);

def({
  id: 'launch.version-center', title: '打开 Agent 版本中心', suggestion: 'reuse',
  paramsSpec: {}, normalize: () => ({}), instances: () => [{}],
  available(scan, config) {
    const t = H.configTool(config, 'version-center');
    if (!t || !t.start) return no('配置中没有版本中心的启动脚本');
    const m = H.mgmtTool(scan, 'version-center');
    if (m && m.installed === false) return no('巡检未发现 Agent 版本中心');
    return OK;
  },
  async plan(env) {
    const t = H.configTool(env.config, 'version-center');
    const start = U.expandPath(t.start);
    const st = await H.lstatSafe(start);
    const m = H.mgmtTool(env.scan, 'version-center');
    const port = (m && m.extra && m.extra.port) || t.defaultPort || 18080;
    const spec = { file: start, args: null, cwd: path.dirname(start), hidden: true };
    return body({
      summary: `运行 ${start}，启动版本中心本机服务并打开 http://127.0.0.1:${port}/`,
      targets: [target('启动脚本', start)],
      commands: [launchCommand(spec)],
      keep: ['只启动服务，不触发任何升级；「升级全部 CLI」请在版本中心逐项确认升级对象后再点', '桌面应用继续用原快捷方式启动，不绕过内部启动器'],
      impact: ['在 127.0.0.1 启动版本中心服务（隐藏窗口）', '端口被其他程序占用时版本中心会拒绝启动'],
      rollback: '如需停止，请在版本中心内或任务管理器中正常关闭',
      prechecks: [H.pc('启动脚本存在', !!st && st.isFile(), st ? start : `找不到 ${start}`)],
      facts: { launch: spec, port },
    });
  },
  execute: (env, plan, io) => startProcess(env, plan.facts.launch, io),
  async verify(env, plan) {
    const port = plan.facts.port;
    let up = false;
    for (let i = 0; i < 20 && !up; i++) {
      up = await portOpen(port);
      if (!up) await new Promise(r => setTimeout(r, 1000));
    }
    return { ok: up, checks: [{ name: `端口 ${port} 已监听`, ok: up, detail: up ? `http://127.0.0.1:${port}/ 可连接` : `20 秒内 ${port} 端口没有服务监听` }] };
  },
});

def(exeLaunchDef({
  id: 'launch.orcaterm', title: '打开 OrcaTerm', toolId: 'orcaterm', suggestion: 'reuse',
  keep: ['不启用凭据同步、远程连接或自动启动'],
  impact: ['建议在「通用设置 → 终端设置」把新建 Shell 设为 PowerShell 7（C:\\Program Files\\PowerShell\\7\\pwsh.exe）', '同一个工作副本只安排一个写入者，并行修改用独立 Worktree'],
}));
def(exeLaunchDef({
  id: 'launch.procexp', title: '打开 Process Explorer', toolId: 'procexp', suggestion: 'tools',
  keep: ['不开启向第三方提交程序文件的功能', '优先在应用内正常结束任务，不用 Kill Process Tree'],
  impact: ['普通权限运行：部分系统/提权进程的细节不可见', '文件删不掉时可用「查找句柄」定位占用者'],
}));
def(exeLaunchDef({
  id: 'launch.wiztree', title: '打开 WizTree', toolId: 'wiztree', suggestion: 'tools',
  keep: ['先不启用任何清理动作；不对 .codex、.claude、数据库、模型或项目源码做「看起来很大就删」'],
  impact: ['用 Allocated（实际分配空间）排序；先定位报告列出的缓存目录'],
  uacNote: 'WizTree 可能请求管理员权限（UAC），完整 NTFS 快速扫描需要提权；本工具不会代为提权',
}));

def(shellOpenDef({
  id: 'open.storage-sense', title: '打开存储感知设置', suggestion: 'reuse',
  paramsSpec: {}, normalize: () => ({}), instances: () => [{}], available: () => OK,
  async resolve() {
    return {
      summary: '打开 Windows 设置 → 系统 → 存储 → 存储感知（只打开页面，不修改设置）',
      targets: [target('设置页面', null, null, 'ms-settings:storagesense')],
      spec: { file: 'ms-settings:storagesense', args: null, cwd: null, hidden: false },
      impact: ['建议：频率选「磁盘空间不足时」；下载文件夹与回收站自动删除设为「从不」；云端文件自动仅联机先不启用', '「临时文件」页逐项检查，不勾选下载内容或旧 Windows 安装；存储感知不负责 E/J 盘项目清理'],
      prechecks: [H.pc('只打开页面', true, '不修改任何设置', false)],
    };
  },
}));

def(shellOpenDef({
  id: 'open.url', title: '打开官方文档或发布页', suggestion: null,
  paramsSpec: { url: '配置中出现过的 doc/release 链接' },
  normalize: p => {
    const url = String((p && p.url) || '');
    if (!/^https:\/\//.test(url)) throw badParams('url 参数无效');
    return { url };
  },
  instances: (scan, config) => urlWhitelist(config).map(url => ({ url })),
  available: (scan, config, params) => (urlWhitelist(config).includes(params.url) ? OK : no('只允许打开配置中登记过的文档或发布页链接')),
  async resolve(env, params) {
    const ok = urlWhitelist(env.config).includes(params.url);
    return {
      summary: `用默认浏览器打开 ${params.url}`,
      targets: [target('链接', null, null, params.url)],
      spec: ok ? { file: params.url, args: null, cwd: null, hidden: false } : null,
      prechecks: [H.pc('链接在白名单中', ok, ok ? '配置中登记过' : '不在配置的 doc/release 链接中')],
    };
  },
}));

def(shellOpenDef({
  id: 'open.folder', title: '在资源管理器中打开', suggestion: null,
  paramsSpec: { path: '已存在的目录或文件（本地绝对路径）' },
  normalize: p => ({ path: localPath(p && p.path, 'path') }),
  instances: () => [],
  onDemand: true,
  available: () => OK,
  async resolve(env, params) {
    const st = await H.lstatSafe(params.path);
    const explorer = path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
    // 文件一律用 /select 只选中，避免资源管理器直接打开（执行）它。
    const spec = !st ? null : st.isDirectory()
      ? { file: explorer, args: `"${params.path}"`, cwd: null, hidden: false }
      : { file: explorer, args: `/select,"${params.path}"`, cwd: null, hidden: false };
    return {
      summary: st ? (st.isDirectory() ? `打开目录 ${params.path}` : `打开所在目录并选中 ${params.path}`) : `路径不存在：${params.path}`,
      targets: [target(st && !st.isDirectory() ? '文件' : '目录', params.path)],
      spec,
      prechecks: [H.pc('路径存在', !!st, st ? params.path : '路径不存在')],
    };
  },
}));

def({
  id: 'export.report', title: '导出巡检报告与交接说明', suggestion: 'protect',
  paramsSpec: { scanId: '巡检 id（YYYYMMDD-HHmmss）' },
  normalize: scanIdParam,
  instances: scan => (scan && scan.id ? [{ scanId: scan.id }] : []),
  available: () => OK,
  async plan(env, params) {
    const scan = await env.loadScan(params.scanId);
    const pair = scan ? renderReportPair(scan) : null;
    const fallback = !pair && scan ? await readRunFile(params.scanId, 'report.md') : null;
    const files = [reportPath(env, `${params.scanId}-report.md`), reportPath(env, `${params.scanId}-handoff.md`)];
    return body({
      summary: `把巡检 ${params.scanId} 的报告与交接说明写到 reports/`,
      targets: [target('报告', files[0]), target('交接说明', files[1])],
      commands: [fsCmd(`写入 ${files[0]}`), fsCmd(`写入 ${files[1]}`)],
      keep: ['只写 reports/ 目录；同名文件会被新内容覆盖'],
      impact: ['报告是巡检时的快照，不代表当前状态'],
      prechecks: [
        H.pc('巡检记录存在', !!scan, scan ? `runs/${params.scanId}/scan.json` : '找不到这次巡检'),
        H.pc('报告内容可用', !!(pair || fallback), pair ? `由 ${pair.source} 生成` : (fallback ? '使用巡检目录中已生成的 report.md / handoff.md' : '报告模块不可用，且巡检目录中没有已生成的报告')),
      ],
      facts: { files },
    });
  },
  async execute(env, plan, io) {
    const scanId = plan.facts.files[0].match(/(\d{8}-\d{6})-report\.md$/)[1];
    const scan = await env.loadScan(scanId);
    const pair = renderReportPair(scan) || {
      report: await readRunFile(scanId, 'report.md'),
      handoff: (await readRunFile(scanId, 'handoff.md')) || '（本次巡检没有生成交接说明）\n',
    };
    if (!pair.report) return { ok: false, summary: '报告内容不可用' };
    await writeReport(plan.facts.files[0], pair.report, io);
    await writeReport(plan.facts.files[1], pair.handoff, io);
    return { ok: true, summary: '已导出报告与交接说明', details: { files: plan.facts.files } };
  },
  verify: (env, plan) => verifyFiles(plan.facts.files),
});

def({
  id: 'export.protect-list', title: '导出必须保留清单', suggestion: 'protect',
  paramsSpec: { scanId: '巡检 id（YYYYMMDD-HHmmss）' },
  normalize: scanIdParam,
  instances: scan => (scan && scan.id ? [{ scanId: scan.id }] : []),
  available: () => OK,
  async plan(env, params) {
    const scan = await env.loadScan(params.scanId);
    const file = reportPath(env, `${params.scanId}-protect.md`);
    const git = H.sec(scan, 'git');
    return body({
      summary: `列出巡检 ${params.scanId} 中必须保留的仓库/Worktree、会话目录与勿动项，写到 reports/`,
      targets: [target('保留清单', file)],
      commands: [fsCmd(`写入 ${file}`)],
      keep: ['只写 reports/ 目录；同名文件会被新内容覆盖'],
      impact: [git ? `包含 ${H.arr(git.repos).filter(r => r.dirty).length} 个有改动的仓库/Worktree` : '本次巡检未采集 Git，清单会注明'],
      prechecks: [H.pc('巡检记录存在', !!scan, scan ? `runs/${params.scanId}/scan.json` : '找不到这次巡检')],
      facts: { file },
    });
  },
  async execute(env, plan, io) {
    const scanId = path.basename(plan.facts.file).slice(0, 15);
    const scan = await env.loadScan(scanId);
    await writeReport(plan.facts.file, R.renderProtectList(scan, env.config, new Date(env.nowMs()).toISOString()), io);
    return { ok: true, summary: '已导出必须保留清单', details: { file: plan.facts.file } };
  },
  verify: (env, plan) => verifyFiles([plan.facts.file]),
});

def({
  id: 'pane.trial-checklist', title: '生成 Pane 试点清单并打开发布页', suggestion: 'pane',
  paramsSpec: {}, normalize: () => ({}), instances: () => [{}],
  available: (scan, config) => (H.configTool(config, 'pane') ? OK : no('配置中没有 Pane')),
  async plan(env) {
    const pane = H.configTool(env.config, 'pane') || {};
    const file = reportPath(env, 'pane-trial-checklist.md');
    const url = urlWhitelist(env.config).includes(pane.release) ? pane.release : null;
    const spec = url ? { file: url, args: null, cwd: null, hidden: false } : null;
    return body({
      summary: '生成 Pane 无敏感数据试点清单，并用默认浏览器打开 Pane 发布页（不安装）',
      targets: [target('试点清单', file), target('发布页', null, null, url)],
      commands: [fsCmd(`写入 ${file}`), ...(spec ? [launchCommand(spec)] : [])],
      keep: ['不安装 Pane；安装需另行批准', '只写 reports/ 目录'],
      impact: ['Pane 接正式项目前必须核查密钥自动复制、跨机器访问、会话删除与 Worktree 清理行为'],
      prechecks: [H.pc('发布页链接已登记', !!url, url || '配置中没有 Pane 的 release 链接', false)],
      facts: { file, launch: spec },
    });
  },
  async execute(env, plan, io) {
    await writeReport(plan.facts.file, R.renderPaneChecklist(env.config, new Date(env.nowMs()).toISOString()), io);
    if (plan.facts.launch) await startProcess(env, plan.facts.launch, io);
    return { ok: true, summary: '已生成试点清单', details: { file: plan.facts.file } };
  },
  verify: (env, plan) => verifyFiles([plan.facts.file]),
});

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

def({
  id: 'entry.quarantine-wrapper', title: '隔离失效命令入口', suggestion: 'entry',
  paramsSpec: { command: '命令名，如 gemini' },
  normalize: p => ({ command: pickCommand(p) }),
  instances: scan => {
    const d = H.sec(scan, 'agents');
    return H.arr(d && d.cli).filter(a => H.arr(a.resolutions).some(r => r.kind === 'wrapper' && r.targetExists === false))
      .map(a => ({ command: a.command }));
  },
  confirm: p => `隔离 ${p.command} 失效入口`,
  available(scan, config, params) {
    if (!scan) return NO_SCAN;
    const a = H.cliAgent(scan, params.command);
    if (!a) return no('巡检中没有这个命令');
    if (!H.arr(a.resolutions).some(r => r.kind === 'wrapper' && r.targetExists === false)) return no('巡检没有发现这个命令的失效包装器');
    return OK;
  },
  async plan(env, params) {
    const a = H.cliAgent(env.scan, params.command);
    const broken = H.arr(a && a.resolutions).filter(r => r.kind === 'wrapper' && r.targetExists === false);
    const dirs = H.uniqPaths(broken.map(r => r.dir || path.dirname(r.path)));
    const cands = [], skipped = [];
    for (const dir of dirs) {
      let names = [];
      try { names = await fsp.readdir(dir); } catch { skipped.push(`${dir}（无法读取目录）`); continue; }
      for (const name of names.filter(n => H.isWrapperName(n, params.command)).sort()) {
        const file = path.join(dir, name);
        if (a.status === 'ok' && H.samePath(file, a.primary)) { skipped.push(`${file}（首选入口且状态正常，保留）`); continue; }
        const st = await H.lstatSafe(file);
        if (!st || !st.isFile() || st.size > 256 * 1024) { skipped.push(`${file}（不是普通小文件）`); continue; }
        const res = H.arr(a.resolutions).find(r => H.samePath(r.path, file));
        const tgt = res && res.wrapperTarget ? res.wrapperTarget : H.parseWrapperTarget(await fsp.readFile(file, 'utf8'), dir);
        if (!tgt) { skipped.push(`${file}（看不出目标，保留）`); continue; }
        if (await U.exists(tgt)) { skipped.push(`${file}（目标仍存在，保留）`); continue; }
        cands.push({ file, size: st.size, mtimeMs: Math.round(st.mtimeMs), target: tgt });
      }
    }
    const wrefs = await referencedByLiveEntries(a, cands.map(c => c.file), cands.map(c => c.file));
    for (const [file, by] of wrefs) skipped.push(`${file}（被 ${by} 引用，保留）`);
    for (let i = cands.length - 1; i >= 0; i--) if (wrefs.has(cands[i].file)) cands.splice(i, 1);
    const pre = [scanFreshCheck(env), H.pc('找到目标缺失的包装器', cands.length > 0, cands.length ? `${cands.length} 个：${cands.map(c => path.basename(c.file)).join('、')}` : '现场没有目标缺失的包装器（可能已修复）')];
    for (const c of cands) {
      const dest = `${c.file}${Q.WRAPPER_TAG}`;
      const taken = await H.lstatSafe(dest);
      pre.push(H.pc(`隔离名可用：${path.basename(dest)}`, !taken, taken ? `${dest} 已存在` : '可用'));
    }
    const others = H.arr(a && a.resolutions).filter(r => !cands.some(c => H.samePath(c.file, r.path)) && r.kind !== 'disabled');
    return body({
      summary: `把 ${params.command} 的 ${cands.length} 个失效包装器原地改名为 *${Q.WRAPPER_TAG}`,
      targets: cands.map(c => target(path.basename(c.file), c.file, c.size, `指向不存在的 ${c.target}`, { mtimeMs: c.mtimeMs })),
      commands: cands.map(c => fsCmd(`重命名 "${c.file}" → "${path.basename(c.file)}${Q.WRAPPER_TAG}"`)),
      keep: [...skipped.map(s => `保留 ${s}`), ...others.map(r => `保留其他入口 ${r.path}`)],
      impact: [
        `之后 ${params.command} 不再解析到这些失效包装器`,
        others.some(r => r.kind === 'native' || r.targetExists) ? '其他可用入口仍会生效' : `若没有其他入口，${params.command} 会提示找不到命令，可再执行「重新安装」`,
      ],
      backup: `原地改名为 <名字>${Q.WRAPPER_TAG}，文件内容不变`,
      rollback: '改回原名；若原名已被新文件占用则拒绝回滚',
      prechecks: pre,
    });
  },
  ...quarantineEntry('失效入口'),
  async verify(env, plan, result) {
    const renames = H.arr(result.details && result.details.renames);
    const checks = await renameResultChecks(renames);
    const cmd = plan.params.command;
    const res = await resolveCommand(env, cmd);
    const still = res.paths.filter(p => renames.some(r => H.samePath(r.from, p)));
    checks.push({ name: `${cmd} 不再解析到失效入口`, ok: res.ok && !still.length, detail: !res.ok ? `无法查询：${res.error}` : (still.length ? `仍解析到 ${still.join('、')}` : (res.paths.length ? `当前解析：${res.paths[0]}` : '当前没有可用入口')) });
    return { ok: checks.every(c => c.ok), checks };
  },
});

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
    const t = (await fsp.readFile(r.path, 'utf8').catch(() => '')).toLowerCase().replace(/\//g, '\\');
    texts.push({ path: r.path, dir: path.dirname(r.path), t });
  }
  for (const f of candidateFiles) {
    const full = f.toLowerCase();
    const base = path.basename(f).toLowerCase();
    const hit = texts.find(x => x.t.includes(full) || (H.samePath(x.dir, path.dirname(f)) && x.t.includes(base)));
    if (hit) refs.set(f, hit.path);
  }
  return refs;
}
function keptShadowed(config, command) {
  const list = H.arr(config && config.entryPolicy && config.entryPolicy.keepShadowed);
  return list.find(x => x && String(x.command).toLowerCase() === String(command).toLowerCase()) || null;
}

def({
  id: 'entry.quarantine-shadowed', title: '隔离被遮蔽的旧入口', suggestion: 'entry',
  paramsSpec: { command: '命令名，如 kimi' },
  normalize: p => ({ command: pickCommand(p) }),
  instances: scan => {
    const d = H.sec(scan, 'agents');
    return H.arr(d && d.cli).filter(a => shadowedWrappers(a).length).map(a => ({ command: a.command }));
  },
  confirm: p => `隔离 ${p.command} 旧入口`,
  available(scan, config, params) {
    if (!scan) return NO_SCAN;
    const a = H.cliAgent(scan, params.command);
    if (!a) return no('巡检中没有这个命令');
    if (a.status !== 'ok') return no('首选入口状态不是 ok，先修好首选入口');
    const kept = keptShadowed(config, params.command);
    if (kept) return no(`配置里登记为刻意保留：${kept.reason || '见 entryPolicy.keepShadowed'}`);
    if (!shadowedWrappers(a).length) return no('巡检没有发现指向更旧版本安装的包装器（同版本、更新或版本无法比较的都保留）');
    return OK;
  },
  async plan(env, params) {
    const a = H.cliAgent(env.scan, params.command);
    const shadow = shadowedWrappers(a);
    const prim = primaryInstall(a);
    const dirs = H.uniqPaths(shadow.map(r => r.dir || path.dirname(r.path)));
    const cands = [], skipped = [];
    for (const dir of dirs) {
      let names = [];
      try { names = await fsp.readdir(dir); } catch { skipped.push(`${dir}（无法读取目录）`); continue; }
      for (const name of names.filter(n => H.isWrapperName(n, params.command)).sort()) {
        const file = path.join(dir, name);
        if (H.samePath(file, a.primary)) { skipped.push(`${file}（首选入口，保留）`); continue; }
        const st = await H.lstatSafe(file);
        if (!st || !st.isFile() || st.size > 256 * 1024) { skipped.push(`${file}（不是普通小文件）`); continue; }
        const tgt = H.parseWrapperTarget(await fsp.readFile(file, 'utf8'), dir);
        const inst = tgt ? installOf(a, tgt) : null;
        if (!tgt || !inst) { skipped.push(`${file}（看不出指向哪份安装，保留）`); continue; }
        if (prim && U.isInside(prim.root, tgt)) { skipped.push(`${file}（指向首选安装，保留）`); continue; }
        if (!V.isOlder(inst.version, a.version)) { skipped.push(`${file}（版本 ${inst.version || '未知'} 不低于首选 ${a.version || '未知'} 或无法比较，保留）`); continue; }
        cands.push({ file, size: st.size, mtimeMs: Math.round(st.mtimeMs), target: tgt, inst });
      }
    }
    // 被首选入口或其他存活入口引用（转发/回退目标）的不能动：改名会让那条链路失效
    const refs = await referencedByLiveEntries(a, cands.map(c => c.file), cands.map(c => c.file));
    for (const [file, by] of refs) skipped.push(`${file}（被 ${by} 引用，可能是转发或回退目标，保留）`);
    for (let i = cands.length - 1; i >= 0; i--) if (refs.has(cands[i].file)) cands.splice(i, 1);
    const pst = await H.lstatSafe(a.primary);
    const pre = [
      scanFreshCheck(env),
      H.pc('首选入口仍然存在', !!pst, pst ? `${a.primary}（${a.version || '版本未知'}）` : `${a.primary} 已不存在`),
      H.pc('找到指向更旧安装、且没被其他入口引用的包装器', cands.length > 0, cands.length ? `${cands.length} 个：${cands.map(c => path.basename(c.file)).join('、')}` : '现场没有（可能已处理，或都被保留）'),
    ];
    for (const c of cands) {
      const dest = `${c.file}${Q.WRAPPER_TAG}`;
      const taken = await H.lstatSafe(dest);
      pre.push(H.pc(`隔离名可用：${path.basename(dest)}`, !taken, taken ? `${dest} 已存在` : '可用'));
    }
    pre.push(...await referenceChecks(env, cands.map(c => c.file)));
    const roots = H.uniqPaths(cands.map(c => c.inst.root));
    return body({
      summary: `把 ${params.command} 指向旧安装的 ${cands.length} 个包装器原地改名为 *${Q.WRAPPER_TAG}，保留首选入口 ${a.primary}`,
      targets: cands.map(c => target(path.basename(c.file), c.file, c.size, `指向 ${c.inst.manager} ${c.inst.version || ''} 的 ${c.target}`, { mtimeMs: c.mtimeMs })),
      commands: cands.map(c => fsCmd(`重命名 "${c.file}" → "${path.basename(c.file)}${Q.WRAPPER_TAG}"`)),
      keep: [`首选入口 ${a.primary}（${a.version || '版本未知'}）`, ...roots.map(r => `旧安装的包文件 ${r}（不卸载）`), ...skipped.map(s => `保留 ${s}`)],
      impact: [`之后 PATH 上的 ${params.command} 只剩首选入口`, '直接用完整路径调用这些包装器的脚本会失效（已检查快捷方式、版本中心配置与计划任务）', '旧包本身仍在，是否卸载另行决定'],
      backup: `原地改名为 <名字>${Q.WRAPPER_TAG}，文件内容不变`,
      rollback: '改回原名；若原名已被新文件占用则拒绝回滚',
      prechecks: pre,
      facts: { primary: a.primary },
    });
  },
  ...quarantineEntry('旧入口'),
  async verify(env, plan, result) {
    const renames = H.arr(result.details && result.details.renames);
    const checks = await renameResultChecks(renames);
    const cmd = plan.params.command;
    const res = await resolveCommand(env, cmd);
    const still = res.paths.filter(p => renames.some(r => H.samePath(r.from, p)));
    const primaryFirst = res.ok && res.paths.length > 0 && H.samePath(res.paths[0], plan.facts.primary);
    checks.push({ name: `${cmd} 不再解析到旧入口`, ok: res.ok && !still.length, detail: !res.ok ? `无法查询：${res.error}` : (still.length ? `仍解析到 ${still.join('、')}` : '通过') });
    checks.push({ name: `${cmd} 首选仍是原首选入口`, ok: primaryFirst, detail: res.ok ? (res.paths[0] || '没有解析结果') : `无法查询：${res.error}` });
    return { ok: checks.every(c => c.ok), checks };
  },
});

def({
  id: 'entry.reinstall', title: '重新安装 CLI', suggestion: 'entry',
  paramsSpec: { command: '命令名（仅限配置 cliAgents 中带 reinstall 的命令）' },
  normalize: p => ({ command: pickCommand(p) }),
  instances: (scan, config) => H.arr(config && config.cliAgents).filter(a => a.reinstall).map(a => ({ command: a.command })),
  confirm: p => `重新安装 ${p.command}`,
  available(scan, config, params) {
    const a = H.arr(config && config.cliAgents).find(x => x.command === params.command);
    if (!a || !a.reinstall) return no('配置中没有这个命令的重新安装方式');
    if (a.reinstall.manager !== 'npm' || !PKG_RE.test(String(a.reinstall.package || ''))) return no('目前只支持经 npm 重新安装');
    if (!scan) return NO_SCAN;
    const npm = H.tool(scan, 'npm');
    if (!npm || !npm.found) return no('巡检未找到 npm');
    return OK;
  },
  async plan(env, params) {
    const cfg = H.arr(env.config.cliAgents).find(x => x.command === params.command);
    const pkg = cfg.reinstall.package;
    const npm = await resolveNpm(env);
    const pre = [H.pc('找到 npm', !!npm, npm || '未找到 npm.cmd')];
    let prefix = null, installed = null;
    if (npm) {
      prefix = await H.query(env, npm, ['prefix', '-g'], { cwd: home() });
      pre.push(H.pc('npm 全局目录可查询', !!prefix, prefix || 'npm prefix -g 失败'));
      const ls = await env.runShim(npm, ['ls', '-g', pkg, '--depth=0', '--json'], { timeoutMs: 60000, cwd: home() });
      try { const j = JSON.parse(ls.stdout || '{}'); installed = (j.dependencies && j.dependencies[pkg] && j.dependencies[pkg].version) || null; } catch { installed = null; }
    }
    const agents = H.sec(env.scan, 'agents');
    const prefixDir = prefix ? H.arr(agents && agents.pathDirs).find(d => H.samePath(d.dir, prefix)) : null;
    const a = H.cliAgent(env.scan, params.command);
    for (const r of H.arr(a && a.resolutions).filter(x => x.kind === 'wrapper' && x.targetExists === false)) {
      const live = !!(await H.lstatSafe(r.path));
      const ahead = !prefixDir || r.pathIndex < prefixDir.index;
      pre.push(H.pc(`失效包装器不会抢在新入口之前：${path.basename(r.path)}`, !(live && ahead),
        !live ? `${r.path} 已不存在` : (ahead
          ? `${r.path} 位于 PATH 第 ${r.pathIndex} 位，${prefixDir ? `排在 npm 全局目录（第 ${prefixDir.index} 位）之前` : 'npm 全局目录不在 PATH 中'}；请先执行「隔离 ${params.command} 失效入口」`
          : '排在 npm 全局目录之后，不影响')));
    }
    if (prefix && !prefixDir) pre.push(H.pc('npm 全局目录在 PATH 中', false, `${prefix} 不在巡检记录的 PATH 中，安装后可能无法直接调用`, false));
    pre.push(await busyCheck(env, 'npm', 'npm'));
    const dest = prefix ? path.join(prefix, 'node_modules', ...pkg.split('/')) : null;
    return body({
      summary: `用 npm 全局安装 ${pkg}，恢复 ${params.command} 命令`,
      targets: [target(`${pkg}（npm 全局）`, dest, null, installed ? `当前已安装 ${installed}` : '当前未安装')],
      commands: npm ? [{ display: `npm install -g ${pkg}`, file: npm, args: ['install', '-g', pkg], cwd: home() }] : [],
      keep: ['不改动 pnpm、其他 npm 全局包与已有配置'],
      impact: [
        '从 npm 注册表下载最新版，需要联网',
        '本机 npm allow-scripts 护栏可能拦截该包的安装脚本；如安装后命令不可用请查看日志',
        prefix ? `会在 ${prefix} 创建 ${params.command} 入口` : '入口位置取决于 npm 全局目录',
      ],
      backup: '无需备份（新增安装）',
      rollback: installed ? '安装前已存在该包：本次相当于覆盖升级，不提供自动回滚' : `npm uninstall -g ${pkg}`,
      prechecks: pre,
      facts: { wasInstalled: !!installed, prefix, pkg },
    });
  },
  async execute(env, plan, io) {
    const res = await H.runCommand(env, plan.commands[0], io, { timeoutMs: 20 * MIN });
    const ok = res.code === 0;
    return {
      ok, summary: ok ? `已安装 ${plan.facts.pkg}` : `npm install 失败（退出码 ${res.code}）`,
      details: { exitCode: res.code },
      undo: ok && !plan.facts.wasInstalled ? { npm: plan.commands[0].file, uninstall: plan.facts.pkg } : undefined,
    };
  },
  async verify(env, plan) {
    const npm = plan.commands[0].file;
    const pkg = plan.facts.pkg;
    const ls = await env.runShim(npm, ['ls', '-g', pkg, '--depth=0', '--json'], { timeoutMs: 60000, cwd: home() });
    let ver = null;
    try { const j = JSON.parse(ls.stdout || '{}'); ver = j.dependencies && j.dependencies[pkg] && j.dependencies[pkg].version; } catch { /* 解析失败按未安装 */ }
    const checks = [{ name: 'npm 全局包已登记', ok: !!ver, detail: ver ? `${pkg}@${ver}` : 'npm ls 未列出该包' }];
    const shim = plan.facts.prefix ? path.join(plan.facts.prefix, `${plan.params.command}.cmd`) : null;
    const hasShim = shim && await U.exists(shim);
    checks.push({ name: '命令入口已创建', ok: !!hasShim, detail: hasShim ? shim : `未找到 ${shim}` });
    if (hasShim) {
      const out = await H.query(env, shim, ['--version'], { cwd: home() });
      checks.push({ name: `${plan.params.command} --version`, ok: !!out, detail: out ? U.firstLine(out) : '版本查询失败' });
    }
    return { ok: checks.every(c => c.ok), checks };
  },
  async rollback(env, record, io) {
    const u = record.undo || {};
    if (!u.uninstall || !PKG_RE.test(u.uninstall)) return { ok: false, summary: '记录中没有可卸载的包' };
    const npm = (u.npm && await U.exists(u.npm)) ? u.npm : await resolveNpm(env);
    if (!npm) return { ok: false, summary: '找不到 npm' };
    const res = await H.runCommand(env, { display: `npm uninstall -g ${u.uninstall}`, file: npm, args: ['uninstall', '-g', u.uninstall], cwd: home() }, io, { timeoutMs: 10 * MIN });
    return { ok: res.code === 0, summary: res.code === 0 ? `已卸载 ${u.uninstall}` : `卸载失败（退出码 ${res.code}）` };
  },
});

def({
  id: 'entry.remove-duplicate', title: '移除重复安装', suggestion: 'entry-dup',
  paramsSpec: { command: '命令名', manager: 'pnpm 或 npm（仅限以非默认 prefix 安装的 npm 副本）', packageName: '包名' },
  normalize: p => {
    const command = pickCommand(p);
    const manager = String((p && p.manager) || '');
    const packageName = String((p && p.packageName) || '');
    if (manager !== 'pnpm' && manager !== 'npm') throw badParams('manager 只支持 pnpm 或 npm');
    if (!PKG_RE.test(packageName)) throw badParams('packageName 参数无效');
    return { command, manager, packageName };
  },
  instances(scan) {
    const d = H.sec(scan, 'agents');
    const out = [];
    for (const a of H.arr(d && d.cli)) {
      for (const i of H.arr(a.installs)) {
        if (!i.packageName || (a.primary && U.isInside(i.root, a.primary))) continue;
        // npm 默认 prefix 的副本与首选入口同处 %APPDATA%\npm，误删代价高，不提供自动移除
        if (i.manager === 'pnpm' || (i.manager === 'npm' && i.npmPrefix)) {
          out.push({ command: a.command, manager: i.manager, packageName: i.packageName });
        }
      }
    }
    return out;
  },
  confirm: p => `移除 ${p.command} 的 ${p.manager} 副本`,
  available(scan, config, params) {
    if (!scan) return NO_SCAN;
    const a = H.cliAgent(scan, params.command);
    if (!a) return no('巡检中没有这个命令');
    if (a.status !== 'ok') return no('首选入口状态不是 ok，先修好首选入口再处理重复安装');
    const inst = findDupInstall(a, params);
    if (!inst) return no(`巡检中没有这份 ${params.manager} 安装`);
    if (params.manager === 'npm' && !inst.npmPrefix) return no('npm 默认 prefix 下的副本不提供自动移除，请人工核对');
    if (H.arr(a.installs).length < 2) return no('只有一份安装，不是重复安装');
    if (!a.primary) return no('巡检没有确定首选入口');
    if (U.isInside(inst.root, a.primary)) return no('这份安装就是首选入口');
    const pr = H.arr(a.resolutions).find(r => H.samePath(r.path, a.primary));
    if (pr && pr.wrapperTarget && U.isInside(inst.root, pr.wrapperTarget)) return no('首选入口指向这份安装');
    const tool = H.tool(scan, params.manager);
    if (!tool || !tool.found) return no(`巡检未找到 ${params.manager}`);
    return OK;
  },
  async plan(env, params) {
    const a = H.cliAgent(env.scan, params.command);
    const inst = findDupInstall(a, params);
    const mgr = await resolveTool(env, params.manager);
    const pre = [H.pc(`找到 ${params.manager}`, !!mgr, mgr || `未找到 ${params.manager} 入口`)];
    const pst = await H.lstatSafe(a.primary);
    pre.push(H.pc('首选入口仍然存在', !!pst, pst ? `${a.primary}（${a.version || '版本未知'}）` : `${a.primary} 已不存在`));
    const pr = H.arr(a.resolutions).find(r => H.samePath(r.path, a.primary));
    if (pr && pr.kind === 'wrapper' && pst) {
      const tgt = H.parseWrapperTarget(await fsp.readFile(a.primary, 'utf8').catch(() => ''), path.dirname(a.primary));
      pre.push(H.pc('首选入口的目标存在且不属于这份安装', !!tgt && await U.exists(tgt) && !U.isInside(inst.root, tgt), tgt ? tgt : '看不出首选包装器的目标'));
    }
    const ist = await H.lstatSafe(inst.root);
    pre.push(H.pc('这份安装仍在', !!ist, ist ? inst.root : `${inst.root} 已不存在`));
    pre.push(H.pc('原版本已知（用于回滚）', !!inst.version, inst.version ? `${params.packageName}@${inst.version}` : '无法确定原版本，回滚不可用'));

    // 命令必须真的作用于计划里展示的那一份安装：用包管理器自己的只读查询核对它的根目录
    let removeArgs, addArgs, scopeDesc;
    if (params.manager === 'pnpm') {
      const root = mgr ? await H.query(env, mgr, ['root', '-g'], { cwd: home() }) : null;
      const inRoot = !!root && U.isInside(root, inst.root);
      pre.push(H.pc('这份安装位于 pnpm 全局根内（pnpm remove -g 只作用于这里）', inRoot,
        root ? `pnpm root -g = ${root}${inRoot ? '' : `；而这份安装在 ${inst.root}`}` : '无法读取 pnpm root -g'));
      removeArgs = ['remove', '-g', params.packageName];
      addArgs = ['add', '-g', `${params.packageName}@${inst.version || 'unknown'}`];
      scopeDesc = 'pnpm 全局';
    } else {
      const prefix = inst.npmPrefix;
      const nm = prefix ? path.join(prefix, 'node_modules') : null;
      const inPrefix = !!nm && U.isInside(nm, inst.root);
      pre.push(H.pc('这份安装位于记录的 npm prefix 下', inPrefix, prefix ? `prefix = ${prefix}` : '巡检没有记录 prefix'));
      pre.push(H.pc('prefix 路径可安全传给 .cmd 入口（不含空格与特殊字符）', !!prefix && H.SHIM_SAFE_ARG.test(prefix), prefix || '无'));
      removeArgs = ['uninstall', '-g', '--prefix', prefix, params.packageName];
      addArgs = ['install', '-g', '--prefix', prefix, `${params.packageName}@${inst.version || 'unknown'}`];
      scopeDesc = `npm（prefix ${prefix}）`;
    }
    const wrappers = H.arr(a.resolutions).filter(r => r.wrapperTarget && U.isInside(inst.root, r.wrapperTarget));
    const needlePaths = [inst.root, await U.realpathSafe(inst.root), ...wrappers.map(r => r.path)];
    pre.push(...await referenceChecks(env, needlePaths));
    pre.push(await busyCheck(env, params.manager, params.manager));
    const pkgSpec = `${params.packageName}@${inst.version || 'unknown'}`;
    const show = args => `${params.manager} ${args.join(' ')}`;
    return body({
      summary: `用 ${scopeDesc} 移除 ${params.command} 的副本 ${pkgSpec}，保留首选入口 ${a.primary}`,
      targets: [target(`${params.command} 的 ${params.manager} 副本`, inst.root, null, pkgSpec),
        ...wrappers.map(r => target('指向这份副本的命令包装器', r.path, null, null))],
      commands: mgr ? [{ display: show(removeArgs), file: mgr, args: removeArgs, cwd: home() }] : [],
      keep: [`首选入口 ${a.primary}（${a.version || '版本未知'}）`, `其他 ${params.manager} 全局包不受影响`],
      impact: [`${params.manager} 会删除这份包及其命令包装器`, '引用这份安装路径的脚本将失效（已检查快捷方式、版本中心配置与计划任务）'],
      backup: `不做文件备份；回滚通过 ${params.manager} 重新安装原版本（需联网，不等于逐字节恢复）`,
      rollback: show(addArgs),
      prechecks: pre,
      facts: { version: inst.version, root: inst.root, primary: a.primary, addArgs, manager: params.manager },
    });
  },
  async execute(env, plan, io) {
    const res = await H.runCommand(env, plan.commands[0], io, { timeoutMs: 10 * MIN });
    const gone = !(await H.lstatSafe(plan.facts.root));
    const ok = res.code === 0 && gone;
    return {
      ok,
      summary: res.code !== 0 ? `${plan.facts.manager} 卸载失败（退出码 ${res.code}）`
        : gone ? `已移除 ${plan.params.packageName} 的 ${plan.facts.manager} 副本` : `命令退出码 0，但 ${plan.facts.root} 仍在，未做任何回滚登记`,
      details: { exitCode: res.code, rootGone: gone },
      // 只有确实移除了这份安装才登记回滚，否则「回滚」只会多装一份
      undo: ok && plan.facts.version ? { manager: plan.facts.manager, file: plan.commands[0].file, args: plan.facts.addArgs } : undefined,
    };
  },
  async verify(env, plan) {
    const gone = !(await H.lstatSafe(plan.facts.root));
    const res = await resolveCommand(env, plan.params.command);
    const primaryFirst = res.ok && res.paths.some(p => H.samePath(p, plan.facts.primary));
    const leaked = res.paths.filter(p => U.isInside(plan.facts.root, p));
    return {
      ok: gone && primaryFirst && !leaked.length,
      checks: [
        { name: '副本目录已移除', ok: gone, detail: gone ? plan.facts.root : `${plan.facts.root} 仍存在` },
        { name: '首选入口仍可解析', ok: primaryFirst, detail: res.ok ? (res.paths.join('；') || '没有解析结果') : `无法查询：${res.error}` },
        { name: '不再解析到被移除的副本', ok: !leaked.length, detail: leaked.length ? leaked.join('；') : '通过' },
      ],
    };
  },
  async rollback(env, record, io) {
    const u = record.undo || {};
    const args = H.arr(u.args).map(String);
    const spec = args[args.length - 1] || '';
    const m = /^(.+)@([0-9][0-9A-Za-z.+-]*)$/.exec(spec);
    if (!m || !PKG_RE.test(m[1]) || (u.manager !== 'pnpm' && u.manager !== 'npm')) return { ok: false, summary: '记录中没有可恢复的原版本' };
    const file = (u.file && await U.exists(u.file)) ? u.file : await resolveTool(env, u.manager);
    if (!file) return { ok: false, summary: `找不到 ${u.manager}` };
    const res = await H.runCommand(env, { display: `${u.manager} ${args.join(' ')}`, file, args, cwd: home() }, io, { timeoutMs: 10 * MIN });
    return { ok: res.code === 0, summary: res.code === 0 ? `已重新安装 ${spec}` : `重新安装失败（退出码 ${res.code}）` };
  },
});

function findDupInstall(a, params) {
  return H.arr(a && a.installs).find(i => i.manager === params.manager && i.packageName === params.packageName
    && (params.manager !== 'npm' || i.npmPrefix));
}

def(cacheDef({
  id: 'cache.npm-clean', title: '清理 npm 内容缓存', suggestion: 'cache-a', phrase: '清理 npm 内容缓存',
  targetIdOf: () => 'npm-cache', partId: 'npm-cacache', toolId: 'npm', toolName: 'npm', busyKind: 'npm', strict: true,
  summaryVerb: '执行 npm cache clean --force，删除',
  resolveExe: resolveNpm,
  dirQuery: ['config', 'get', 'cache'],
  command: exe => ({ display: 'npm cache clean --force', file: exe, args: ['cache', 'clean', '--force'] }),
  versionArgs: ['--version'],
  keep: () => ['npx 缓存 _npx 不在本次范围', 'npm 全局包与各项目 node_modules 不受影响'],
  impact: () => ['之后首次安装依赖需要重新下载'],
}));

def(cacheDef({
  id: 'cache.pip-purge', title: '清理 pip 缓存', suggestion: 'cache-a', phrase: '清理 pip 缓存',
  targetIdOf: () => 'pip-cache', toolId: 'python', toolName: 'pip', busyKind: 'pip', strict: true,
  summaryVerb: '用主 Python 执行 pip cache purge，清空',
  resolveExe: resolvePython,
  dirQuery: ['-m', 'pip', 'cache', 'dir'],
  command: exe => ({ display: `"${exe}" -m pip cache purge`, file: exe, args: ['-m', 'pip', 'cache', 'purge'] }),
  versionArgs: ['-m', 'pip', '--version'],
  keep: () => ['已安装的 Python 包与虚拟环境不受影响', 'uv 缓存不在本次范围'],
  impact: () => ['之后 pip 安装需要重新下载 wheel 与 HTTP 缓存'],
}));

def(cacheDef({
  id: 'cache.uv-prune', title: '清理 uv 未引用缓存', suggestion: 'cache-b', phrase: '清理 uv 未引用缓存',
  targetIdOf: () => 'uv-cache', toolId: 'uv', toolName: 'uv', busyKind: 'uv', strict: false,
  summaryVerb: '执行 uv cache prune，只删除未引用条目，范围是',
  resolveExe: env => resolveTool(env, 'uv'),
  dirQuery: ['cache', 'dir'],
  command: exe => ({ display: 'uv cache prune', file: exe, args: ['cache', 'prune'] }),
  versionArgs: ['--version'],
  keep: () => ['仍被引用的缓存条目与 uv 管理的 Python 不会被删除', '不手工改动缓存内部结构（uv 官方不建议）'],
  impact: () => ['预计收益取巡检实际占用，是上限不是承诺；prune 只删未引用条目'],
}));

def(cacheDef({
  id: 'cache.pnpm-prune', title: '清理 pnpm 未引用包', suggestion: 'cache-b', phrase: '清理 pnpm 未引用包',
  paramsSpec: { store: "'c'（C 盘 store）或 'e'（E 盘 store）" },
  normalize: p => {
    const store = String((p && p.store) || '').toLowerCase();
    if (store !== 'c' && store !== 'e') throw badParams("store 只能是 'c' 或 'e'");
    return { store };
  },
  instances: () => [{ store: 'c' }, { store: 'e' }],
  targetIdOf: p => `pnpm-store-${p.store}`, toolId: 'pnpm', toolName: 'pnpm', busyKind: 'pnpm', strict: false,
  summaryVerb: '执行 pnpm store prune，只删除未被任何项目引用的包，范围是',
  resolveExe: env => resolveTool(env, 'pnpm'),
  command: (exe, info) => ({ display: `pnpm store prune --store-dir ${info.dir}`, file: exe, args: ['store', 'prune', '--store-dir', info.dir] }),
  versionArgs: ['--version'],
  // E:\.pnpm-store 只有 1 级深度，按目标放行深度规则；其余规则照常生效。
  guardAllow: info => (info.dir && guard.depthOf(info.dir) < 3 ? ['shallow'] : []),
  keep: () => ['仍被项目引用的包不会被删除', '另一块盘上的 store 不在本次范围'],
  impact: info => ['预计收益取巡检实际占用，是上限不是承诺；store 内大量硬链接与项目共享', ...(info.complete ? [] : ['巡检时该 store 未遍历完成，占用只是下界'])],
}));

const KIND_NAME = require('../../web/shared/labels.js').BUILD_KIND_LABEL;

def({
  id: 'build.quarantine', title: '隔离构建目录', suggestion: 'cache-b',
  paramsSpec: { path: '最新巡检 space.buildDirs 中的一项' },
  normalize: p => ({ path: localPath(p && p.path, 'path') }),
  instances: scan => H.arr(H.sec(scan, 'space') && H.sec(scan, 'space').buildDirs)
    .filter(b => b.trackedFiles === 0 && b.ignored === true).map(b => ({ path: b.path })),
  confirm: () => '隔离构建目录',
  available(scan, config, params) {
    if (!scan) return NO_SCAN;
    const bd = H.arr(H.sec(scan, 'space') && H.sec(scan, 'space').buildDirs).find(b => H.samePath(b.path, params.path));
    if (!bd) return no('这个目录不在最新巡检的构建目录候选中');
    if (bd.trackedFiles !== 0) return no('巡检显示目录内有已跟踪文件（或未能确认）');
    if (bd.ignored !== true) return no('巡检显示目录未命中忽略规则（或未能确认）');
    if (!bd.repo) return no('巡检没有确定所属仓库');
    return OK;
  },
  async plan(env, params) {
    const bd = H.arr(H.sec(env.scan, 'space').buildDirs).find(b => H.samePath(b.path, params.path));
    const dir = bd.path;
    const st = await H.lstatSafe(dir);
    const pre = [H.pc('目录存在且不是链接', !!st && st.isDirectory() && !st.isSymbolicLink(), st ? (st.isSymbolicLink() ? '这是 junction/symlink，拒绝' : dir) : '目录不存在')];
    let w = null;
    if (st && st.isDirectory() && !st.isSymbolicLink()) {
      const g = await liveGitFacts(env, bd.repo, dir);
      pre.push(H.pc('现场：没有已跟踪文件', g.ok && g.tracked === 0, g.ok ? `git ls-files 返回 ${g.tracked} 个已跟踪文件` : g.detail));
      pre.push(H.pc('现场：命中忽略规则', g.ok && g.ignored, g.ok ? (g.ignored ? 'git check-ignore 命中' : `git check-ignore 未命中（退出码 ${g.ignoreCode}）`) : g.detail));
      w = await walk(dir, { budgetMs: 15000, sampleLimit: 500 });
      pre.push(H.pc('目录内没有嵌套 .git', !w.gitMarkers.length, w.gitMarkers.length ? `发现：${w.gitMarkers.slice(0, 3).join('；')}` : `已遍历 ${w.files} 个文件${w.complete ? '' : '（未遍历完，是下界）'}`));
      pre.push(await lockCheck(env, w.samples, w.complete ? null : '目录未遍历完成，只检查了已遍历部分'));
      pre.push(await processCheck(env, [dir], '该目录'));
      if (bd.kind === 'next-build') {
        // Next.js 服务的 node.exe 不在 .next 里，上一项看不到它；按命令行是否引用这个项目再查一次
        const r = await env.guard.processesReferencing([bd.repo, dir]);
        pre.push(H.pc('没有进程的命令行引用这个项目（可能正在 serve 它）', r.ok && r.processes.length === 0,
          !r.ok ? `无法查询进程：${r.error}` : r.processes.length ? `正在运行：${r.processes.map(p => `${p.name}(${p.pid})`).join('、')}；先停掉服务再隔离` : '未发现'));
      }
    }
    // 隔离到同卷盘符根下的容器：不能在仓库里原地改名，否则新名字逃出 .gitignore，几 GiB 产物变成仓库的未跟踪内容
    const qroot = Q.outsideContainerRoot(dir);
    const dest = path.join(qroot, '<时间戳>', Q.encodePath(dir));
    const repoAbove = await env.guard.ancestorWithGit(path.join(qroot, 'x'));
    pre.push(H.pc('隔离容器不在任何 Git 仓库里', !repoAbove, repoAbove ? `${repoAbove} 有 .git，隔离进去会变成它的未跟踪内容` : qroot));
    const [stSrc, stRoot] = await Promise.all([fsp.stat(path.dirname(dir)).catch(() => null), fsp.stat(path.parse(dir).root).catch(() => null)]);
    pre.push(H.pc('隔离容器与原目录同卷（移动是瞬时改名，不复制）', !!stSrc && !!stRoot && stSrc.dev === stRoot.dev,
      stSrc && stRoot ? (stSrc.dev === stRoot.dev ? `同卷 ${path.parse(dir).root}` : '原目录位于挂载在文件夹上的另一个卷，拒绝跨卷移动') : '无法读取卷信息'));
    return body({
      summary: `把 ${dir} 移到同卷、仓库外的隔离容器 ${qroot}（瞬时改名，不释放空间，可回滚）`,
      targets: [target(`${KIND_NAME[bd.kind] || '构建目录'}`, dir, bd.allocatedBytes, `仓库 ${bd.repo}`)],
      commands: [fsCmd(`移动 "${dir}" → "${dest}"`)],
      keep: [`仓库 ${bd.repo} 的源码、锁文件与其他目录不动`],
      impact: [
        bd.kind === 'next-build' ? '.next 可能是运行服务依赖的构建产物；隔离后需要重新 build 才能启动' : '下次构建会全量重建，耗时较长且可能需要联网下载依赖',
        `同卷改名不释放空间；确认无影响后可在执行记录页「永久删除隔离目录」释放约 ${H.fmtBytes(bd.allocatedBytes)}`,
      ],
      expectedGainBytes: 0,
      backup: `移到 ${qroot} 下的隔离容器（同卷、瞬时、可回滚；不在任何仓库里，不会变成未跟踪文件）`,
      rollback: `移回原位置 ${dir}；若原位置已被重新生成的目录占用则拒绝回滚`,
      prechecks: pre,
      facts: { measure: w ? { files: w.files, allocatedBytes: w.allocatedBytes, complete: w.complete } : null },
    });
  },
  async execute(env, plan, io) {
    const dir = plan.targets[0].path;
    const m = await Q.quarantineOutside(dir, env.stamp(), plan.facts.measure, io.log);
    return { ok: true, summary: `已隔离到 ${m.to}`, details: { moves: [m] }, undo: { moves: [m] } };
  },
  async verify(env, plan, result) {
    const m = result.details.moves[0];
    const gone = !(await H.lstatSafe(m.from));
    const st = await H.lstatSafe(m.to);
    const repoAbove = await env.guard.ancestorWithGit(m.to);
    const checks = [
      { name: '原路径已空出', ok: gone, detail: gone ? m.from : `${m.from} 仍存在` },
      { name: '隔离目录存在', ok: !!st && st.isDirectory(), detail: m.to },
      { name: '隔离目录不在任何 Git 仓库里', ok: !repoAbove, detail: repoAbove ? `${repoAbove} 有 .git` : '通过' },
    ];
    return { ok: checks.every(c => c.ok), checks };
  },
  async rollback(env, record, io) {
    return Q.restoreMoves(record.undo && record.undo.moves, io.log);
  },
});

function codexState(scan, config) {
  const cs = H.sec(scan, 'space') && H.sec(scan, 'space').codexStandalone;
  if (!cs) return null;
  const old = H.arr(cs.versions).filter(v => v.keep === false && !v.isCurrent);
  const cfgRoot = config && config.codexStandalone && config.codexStandalone.root ? U.expandPath(config.codexStandalone.root) : null;
  return { cs, old, cfgRoot };
}

def({
  id: 'codex.quarantine-old', title: '隔离旧版 Codex 独立 CLI', suggestion: 'cache-b',
  paramsSpec: {}, normalize: () => ({}), instances: () => [{}],
  confirm: () => '隔离旧版 Codex',
  available(scan, config) {
    if (!scan) return NO_SCAN;
    const s = codexState(scan, config);
    if (!s) return no('本次巡检没有 Codex 独立 CLI 的版本信息');
    if (!s.old.length) return no('没有需要隔离的旧版本');
    if (!s.cfgRoot || !H.samePath(s.cs.root, s.cfgRoot)) return no('巡检的根目录与配置不一致');
    return OK;
  },
  async plan(env) {
    const { cs, old } = codexState(env.scan, env.config);
    const root = cs.root;
    const currentReal = await U.realpathSafe(path.join(root, 'current'));
    const pre = [H.pc('current 链接可解析', !!currentReal, currentReal || `${path.join(root, 'current')} 无法解析`)];
    const relDir = old.length ? path.dirname(old[0].path) : path.join(root, 'releases');
    let live = [];
    try { live = (await fsp.readdir(relDir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name).sort(H.compareVersionNames); } catch { /* 下面会报 */ }
    const curName = currentReal ? path.basename(currentReal) : null;
    const below = curName ? live.filter(n => H.compareVersionNames(n, curName) < 0) : [];
    const prev = below.length ? below[below.length - 1] : null;
    const facts = {};
    const files = [];
    for (const v of old) {
      const st = await H.lstatSafe(v.path);
      const okDir = !!st && st.isDirectory() && !st.isSymbolicLink();
      const isCur = currentReal && (U.isInside(v.path, currentReal) || U.isInside(currentReal, v.path));
      const isPrev = prev && path.basename(v.path).toLowerCase() === prev.toLowerCase();
      pre.push(H.pc(`${v.name}：可以隔离`, okDir && !isCur && !isPrev && path.dirname(path.resolve(v.path)) === path.resolve(relDir),
        !okDir ? '目录不存在或是链接' : (isCur ? 'current 指向它' : (isPrev ? '它现在是上一版，按规则保留；请重新巡检' : '不是 current，也不是上一版'))));
      if (okDir) {
        const w = await walk(v.path, { budgetMs: 5000, sampleLimit: 100 });
        facts[U.norm(v.path)] = { files: w.files, allocatedBytes: w.allocatedBytes, complete: w.complete };
        files.push(...w.samples);
      }
    }
    pre.push(await processCheck(env, old.map(v => v.path), '这些旧版本目录'));
    pre.push(await lockCheck(env, files, null));
    const codex = H.cliAgent(env.scan, 'codex');
    const primaryReal = codex && codex.primary ? await U.realpathSafe(codex.primary) : null;
    if (primaryReal) {
      const hit = old.find(v => U.isInside(v.path, primaryReal));
      pre.push(H.pc('codex 命令不指向旧版本', !hit, hit ? `codex 实际解析到 ${primaryReal}` : primaryReal));
    }
    const total = old.reduce((s, v) => s + (v.allocatedBytes || 0), 0);
    const container = path.join(root, Q.QUAR_TAG, '<时间戳>');
    return body({
      summary: `把 ${old.length} 个旧版本移到同卷 ${container}\\ 下，保留 current 与上一版`,
      targets: old.map(v => target(v.name, v.path, v.allocatedBytes, null)),
      commands: old.map(v => fsCmd(`移动 "${v.path}" → "${path.join(container, v.name)}"`)),
      keep: [`当前版本 ${curName || '未知'}`, `上一版 ${prev || '无'}`, 'current 链接、auto-update-version、install.lock 等安装器文件不动'],
      impact: ['隔离后这些旧版本不能再被直接启动；Codex 独立 CLI 只使用 current 指向的版本', `同卷移动不释放空间；确认无影响后可在执行记录页「永久删除隔离目录」释放约 ${H.fmtBytes(total)}`],
      expectedGainBytes: 0,
      backup: '同卷移动到隔离区（瞬时、可回滚）',
      rollback: '逐个移回 releases 原位置；任一原路径已被占用则整体拒绝',
      prechecks: pre,
      facts: { measures: facts, root },
    });
  },
  async execute(env, plan, io) {
    const r = await Q.quarantineInto(plan.targets.map(t => t.path), plan.facts.root, env.stamp(), plan.facts.measures, io.log);
    return {
      ok: r.ok,
      summary: r.ok ? `已隔离 ${r.moves.length} 个旧版本到 ${r.container}` : `隔离中断：${r.error}（已移动 ${r.moves.length} 个，可回滚）`,
      details: { container: r.container, moves: r.moves },
      undo: r.moves.length ? { moves: r.moves } : undefined,
    };
  },
  async verify(env, plan, result) {
    const checks = [];
    for (const m of result.details.moves) {
      const ok = !(await H.lstatSafe(m.from)) && !!(await H.lstatSafe(m.to));
      checks.push({ name: `已隔离 ${path.basename(m.from)}`, ok, detail: ok ? m.to : '移动结果与预期不符' });
    }
    const exe = path.join(plan.facts.root, 'current', 'bin', 'codex.exe');
    const has = await U.exists(exe);
    checks.push({ name: 'current 版本仍可用', ok: has, detail: has ? exe : `找不到 ${exe}` });
    return { ok: checks.every(c => c.ok), checks };
  },
  async rollback(env, record, io) {
    return Q.restoreMoves(record.undo && record.undo.moves, io.log);
  },
});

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

def({
  id: 'ai.quarantine-old', title: '隔离 AI 工具旧版本', suggestion: 'cache-b',
  paramsSpec: { rootId: 'agents.ai.versions.roots[].id（不含 codex-standalone）' },
  normalize: p => {
    const rootId = String((p && p.rootId) || '');
    const desc = aiRootDesc(rootId);
    if (!desc) throw badParams('rootId 不是已知的 AI 版本根');
    if (rootId === 'codex-standalone') throw badParams('Codex 独立版请使用 codex.quarantine-old');
    return { rootId };
  },
  instances: scan => {
    const ai = H.sec(scan, 'agents') && H.sec(scan, 'agents').ai;
    return H.arr(ai && ai.versions && ai.versions.roots)
      .filter(r => r && r.id !== 'codex-standalone' && r.pinVerified === true && Number(r.oldCount) > 0)
      .map(r => ({ rootId: r.id }));
  },
  onDemand: true,
  confirm: p => `隔离 AI 旧版本（${p.rootId}）`,
  available(scan, config, params) {
    if (!scan) return NO_SCAN;
    const r = aiScanRoot(scan, params.rootId);
    if (!r) return no('本次巡检没有这个 AI 版本根');
    if (!r.root) return no('巡检没有记录版本根的绝对路径');
    if (!r.pinVerified) return no('当前版本未确认，不判定旧版本');
    if (!(Number(r.oldCount) > 0)) return no('没有可隔离的旧版本');
    return OK;
  },
  async plan(env, params) {
    const scanRoot = aiScanRoot(env.scan, params.rootId);
    const desc = aiRootDesc(params.rootId);
    const root = desc ? AI.resolveRoot(desc.root, process.env) : null;
    const pre = [
      H.pc('版本根与巡检一致', !!scanRoot && !!root && H.samePath(scanRoot.root, root), scanRoot ? `${scanRoot.root} / ${root || '无法解析'}` : '巡检没有这个版本根'),
      H.pc('版本根存在且不是链接', false, '待检查'),
    ];
    if (!root || !scanRoot || !H.samePath(scanRoot.root, root)) {
      return body({
        summary: `无法隔离 ${params.rootId}：版本根与巡检不一致`,
        targets: [], commands: [], keep: [], impact: [], prechecks: pre,
        facts: { rootId: params.rootId, root, measures: {}, current: null },
      });
    }
    const st = await H.lstatSafe(root);
    const okRoot = !!st && st.isDirectory() && !st.isSymbolicLink();
    pre[1] = H.pc('版本根存在且不是链接', okRoot, okRoot ? root : (st ? '不是目录或是链接' : '目录不存在'));
    const live = okRoot ? await readAiLiveRoot(env, desc, root) : { ok: false, names: [], pin: null, error: '版本根不可用' };
    const pin = live.pin;
    pre.push(H.pc('当前版本可确认', !!live.ok && !!pin && pin.verified === true, live.error || (pin ? (pin.reason || pin.current || '未确认') : '没有 pin 结果')));
    const keepCount = Number(env.config && env.config.ai && env.config.ai.versionKeep) || 2;
    const plan = pin && pin.verified ? AI.planKeep(live.names, pin.current, keepCount) : [];
    const old = plan.filter(v => !v.keep && !v.isCurrent).map(v => v.name);
    pre.push(H.pc('有可隔离旧版本', old.length > 0, old.length ? old.join('、') : '没有'));
    const measures = {};
    const samples = [];
    for (const name of old) {
      const p = path.join(root, name);
      const s = await H.lstatSafe(p);
      const ok = !!s && s.isDirectory() && !s.isSymbolicLink();
      pre.push(H.pc(`${name}：可以隔离`, ok, ok ? p : '目录不存在或是链接'));
      if (ok) {
        const w = await walk(p, { budgetMs: 5000, sampleLimit: 100 });
        measures[U.norm(p)] = { files: w.files, allocatedBytes: w.allocatedBytes, complete: w.complete };
        samples.push(...w.samples);
      }
    }
    if (old.length) {
      pre.push(await processCheck(env, old.map(n => path.join(root, n)), '这些旧版本目录'));
      pre.push(await lockCheck(env, samples, null));
    }
    const container = path.join(root, Q.QUAR_TAG, '<时间戳>');
    const current = pin && pin.current ? pin.current : null;
    return body({
      summary: `把 ${old.length} 个 ${scanRoot.tool} 旧版本移到同卷 ${container}\\，保留 current 与上一版`,
      targets: old.map(n => target(n, path.join(root, n), measures[U.norm(path.join(root, n))] && measures[U.norm(path.join(root, n))].allocatedBytes, null)),
      commands: old.map(n => fsCmd(`移动 "${path.join(root, n)}" → "${path.join(container, n)}"`)),
      keep: [`当前版本 ${current || '未知'}`, 'current 链接/启动脚本、其他版本根不动'],
      impact: ['隔离后这些旧版本不能再被直接启动；工具仍使用 current 指向的版本', '同卷移动不释放空间；确认无影响后可在执行记录页「永久删除隔离目录」释放空间'],
      expectedGainBytes: 0,
      backup: '同卷移动到隔离区（瞬时、可回滚）',
      rollback: '逐个移回版本根原位置；任一原路径已被占用则整体拒绝',
      prechecks: pre,
      facts: { root, rootId: params.rootId, measures, current },
    });
  },
  async execute(env, plan, io) {
    const r = await Q.quarantineInto(plan.targets.map(t => t.path), plan.facts.root, env.stamp(), plan.facts.measures, io.log);
    return {
      ok: r.ok,
      summary: r.ok ? `已隔离 ${r.moves.length} 个旧版本到 ${r.container}` : `隔离中断：${r.error}（已移动 ${r.moves.length} 个，可回滚）`,
      details: { container: r.container, moves: r.moves, rootId: plan.facts.rootId },
      undo: r.moves.length ? { moves: r.moves } : undefined,
    };
  },
  async verify(env, plan, result) {
    const checks = [];
    for (const m of result.details.moves) {
      const ok = !(await H.lstatSafe(m.from)) && !!(await H.lstatSafe(m.to));
      checks.push({ name: `已隔离 ${path.basename(m.from)}`, ok, detail: ok ? m.to : '移动结果与预期不符' });
    }
    const desc = aiRootDesc(plan.facts.rootId);
    const live = desc ? await readAiLiveRoot(env, desc, plan.facts.root) : { ok: false, pin: null };
    checks.push({
      name: 'current 仍可解析且未被移走',
      ok: !!(live.ok && live.pin && live.pin.verified && live.pin.current === plan.facts.current),
      detail: live.ok && live.pin ? (live.pin.current || live.pin.reason || '未确认') : (live.error || '无法读取'),
    });
    return { ok: checks.every(c => c.ok), checks };
  },
  async rollback(env, record, io) {
    return Q.restoreMoves(record.undo && record.undo.moves, io.log);
  },
});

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

def(processEndDef(false));
def(processEndDef(true));


def({
  id: 'quarantine.purge', title: '永久删除隔离目录', suggestion: null,
  paramsSpec: { execId: '一次已完成的隔离执行记录 id' },
  normalize: p => {
    const execId = String((p && p.execId) || '');
    if (!EXEC_ID_RE.test(execId)) throw badParams('execId 参数无效');
    return { execId };
  },
  instances: () => [],
  // 只从执行记录页发起，不进建议列表。
  onDemand: true,
  confirm: () => '永久删除隔离目录',
  available: () => OK,
  async plan(env, params) {
    const rec = await env.records.get(params.execId);
    // 上次永久删除只完成一部分时，已删除的条目不再列入，剩余的可以重试。
    const removedBefore = new Set(H.arr(rec && rec.purgeRemoved).map(U.norm));
    const moves = H.arr(rec && rec.undo && rec.undo.moves).filter(m => !removedBefore.has(U.norm(m.to)));
    const pre = [
      H.pc('执行记录存在', !!rec, rec ? `${rec.actionId}（${rec.startedAt}）` : '找不到这条执行记录'),
      H.pc('是隔离类执行', !!rec && PURGEABLE.has(rec.actionId), rec ? rec.actionId : '-'),
      H.pc('执行已成功', !!rec && rec.status === 'succeeded', rec ? `状态：${rec.status}` : '-'),
      H.pc('没有被回滚', !(rec && (rec.rolledBack || (rec.rollback && rec.rollback.status === 'succeeded'))), rec && rec.rollback ? `回滚状态：${rec.rollback.status}` : '未回滚'),
      H.pc('没有被永久删除过', !(rec && rec.purged), rec && rec.purged ? `已由 ${rec.purgedBy} 删除` : (removedBefore.size ? `上次只删除了 ${removedBefore.size} 项，本次处理剩余部分` : '未删除')),
      H.pc('记录中有待删除的隔离条目', moves.length > 0, `${moves.length} 项`),
    ];
    const files = [];
    for (const m of moves) {
      const st = await H.lstatSafe(m.to);
      pre.push(H.pc(`隔离目录在案且存在：${path.basename(m.to)}`, !!st && st.isDirectory() && Q.isQuarantinePath(m.to),
        !st ? `${m.to} 不存在` : (!Q.isQuarantinePath(m.to) ? '名字不含 .cm-quarantine，拒绝' : m.to)));
      if (st && st.isDirectory()) files.push(...(await walk(m.to, { budgetMs: 5000, sampleLimit: 200 })).samples);
    }
    if (moves.length) {
      pre.push(await processCheck(env, moves.map(m => m.to), '隔离目录'));
      pre.push(await lockCheck(env, files, null));
    }
    const total = moves.reduce((s, m) => s + (m.allocatedBytes || 0), 0);
    // 本工具自己的隔离容器可能位于受保护目录（如 ~/.codex）内，只对登记在案的容器内路径放行 protected 规则。
    const inContainer = p => path.resolve(p).split(/[\\/]+/).slice(0, -1).some(s => s.toLowerCase() === Q.QUAR_TAG);
    return body({
      summary: `永久删除 ${moves.length} 个隔离目录（约 ${H.fmtBytes(total)}），不跟随其中的 junction/symlink`,
      targets: moves.map(m => target(`隔离目录（原 ${m.from}）`, m.to, m.allocatedBytes, m.files != null ? `${m.files} 个文件` : null, inContainer(m.to) ? { allow: ['protected'] } : {})),
      commands: moves.map(m => fsCmd(`永久删除 "${m.to}"（先拆除其中的链接，只删链接本身）`)),
      keep: ['原位置如已重新生成的目录不受影响', '其他执行记录的隔离目录不受影响'],
      impact: ['删除后无法恢复；隔离期即观察期，请确认这段时间内构建/运行都正常', `预计释放约 ${H.fmtBytes(total)}（以隔离时测量为准）`],
      expectedGainBytes: total,
      backup: '无备份：永久删除后无法恢复',
      rollback: '不可回滚',
      prechecks: pre,
      facts: { sourceExecId: params.execId },
    });
  },
  async execute(env, plan, io) {
    const rec = await env.records.get(plan.facts.sourceExecId);
    const recorded = H.arr(rec && rec.undo && rec.undo.moves).map(m => m.to);
    const paths = plan.targets.map(t => t.path);
    const r = await Q.purge(paths, recorded, { log: io.log });
    for (const c of Q.containersOf(H.arr(rec && rec.undo && rec.undo.moves))) await Q.removeEmptyDir(c, io.log);
    if (r.removed.length) {
      const purgeRemoved = [...H.arr(rec && rec.purgeRemoved), ...r.removed];
      const all = H.arr(rec && rec.undo && rec.undo.moves).every(m => purgeRemoved.some(p => H.samePath(p, m.to)));
      await env.records.update(plan.facts.sourceExecId, { purged: all, purgeRemoved, purgedBy: env.execId, purgedAt: new Date(env.nowMs()).toISOString() });
    }
    return { ok: r.ok, summary: r.summary, details: { removed: r.removed, linksRemoved: r.linksRemoved } };
  },
  async verify(env, plan) {
    const checks = [];
    for (const t of plan.targets) {
      const gone = !(await H.lstatSafe(t.path));
      checks.push({ name: `已删除 ${path.basename(t.path)}`, ok: gone, detail: gone ? t.path : `${t.path} 仍存在` });
    }
    return { ok: checks.every(c => c.ok), checks };
  },
});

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
      const pre = [
        H.pc('找到 winget', !!winget, winget || '未找到 winget.exe'),
        H.pc(`${name} 尚未安装`, !present, present ? `已存在 ${present}` : '配置中的安装位置都不存在'),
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
      return { ok, summary: ok ? `已安装 ${name}` : `winget 安装失败（退出码 ${res.code}${res.timedOut ? '，超时' : ''}）`, details: { exitCode: res.code }, undo: ok ? { winget: plan.commands[0].file, uninstall: wingetId } : undefined };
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
      const res = await H.runCommand(env, { display: `winget uninstall --id ${wingetId} -e`, file: winget, args: ['uninstall', '--id', wingetId, '-e'], cwd: home() }, io, { timeoutMs: 30 * MIN });
      return { ok: res.code === 0, summary: res.code === 0 ? `已卸载 ${name}` : `卸载失败（退出码 ${res.code}）` };
    },
  };
}

def(installDef({ id: 'tools.install-wiztree', toolId: 'wiztree', name: 'WizTree', wingetId: 'AntibodySoftware.WizTree', extraKeep: ['安装后先不启用任何清理动作'] }));
def(installDef({ id: 'tools.install-procexp', toolId: 'procexp', name: 'Process Explorer', wingetId: 'Microsoft.Sysinternals.ProcessExplorer', extraKeep: ['先普通权限运行，不开启向第三方提交程序文件的功能'] }));

// ---------- 2.0 修复类 ----------

// Git 不认的 .git 标记：原地改名为 .git.cm-quarantine-<时间>，内容一字不动；专用闸门见 guard.assertInvalidGitMarker。
const markerOf = (scan, dir) => H.arr(H.sec(scan, 'git') && H.sec(scan, 'git').invalidMarkers).find(m => m && m.path && H.samePath(m.path, dir)) || null;
const WT_REASON = /worktree list/;

def({
  id: 'git.quarantine-marker', title: '隔离无效 .git 标记', suggestion: 'repair',
  guard: 'invalid-git-marker',
  paramsSpec: { path: '最新巡检 git.invalidMarkers 中的目录（.git 所在目录）' },
  normalize: p => ({ path: localPath(p && p.path, 'path') }),
  instances: scan => H.arr(H.sec(scan, 'git') && H.sec(scan, 'git').invalidMarkers)
    .filter(m => m && m.path && !WT_REASON.test(m.reason || '')).map(m => ({ path: m.path })),
  confirm: () => '隔离无效 .git 标记',
  available(scan, config, params) {
    if (!scan) return NO_SCAN;
    const m = markerOf(scan, params.path);
    if (!m) return no('这个目录不在最新巡检的无效 .git 标记中');
    if (WT_REASON.test(m.reason || '')) return no('这是主仓库 worktree list 登记的路径，不是孤立标记；请在主仓库里自行核对（git worktree prune 属于 Git 写操作，本工具不做）');
    return OK;
  },
  async plan(env, params) {
    const m = markerOf(env.scan, params.path);
    const dir = m.path;
    const marker = path.join(dir, '.git');
    const st = await H.lstatSafe(marker);
    const pre = [H.pc('标记存在且不是链接', !!st && !st.isSymbolicLink(), !st ? `${marker} 不存在（可能已处理）` : st.isSymbolicLink() ? '是 junction/symlink，拒绝' : `${st.isDirectory() ? '目录' : '文件'} ${marker}`)];
    let res = null;
    try { res = await env.git(dir, ['rev-parse', '--show-toplevel']); } catch (e) { res = { code: -1, stderr: e.message }; }
    pre.push(H.pc('现场：Git 仍不能识别', !!res && res.code !== 0 && res.code !== -1, !res || res.code === -1 ? `无法运行 git：${(res && res.stderr) || '未知'}` : res.code === 0 ? `Git 已能识别为 ${String(res.stdout || '').trim()}，不需要隔离` : U.firstLine(res.stderr) || `退出码 ${res.code}`));
    const up = await guard.ancestorWithGit(dir);
    pre.push(H.pc('上层目录都没有 .git', !up, up ? `${up} 有 .git：改名会让 ${dir} 的文件出现在外层仓库里，拒绝` : '没有'));
    let w = null;
    if (st && st.isDirectory() && !st.isSymbolicLink()) {
      w = await walk(marker, { budgetMs: 15000, sampleLimit: 200 });
      pre.push(await lockCheck(env, w.samples, w.complete ? null : '标记目录未遍历完成，只检查了已遍历部分'));
    } else if (st && st.isFile()) {
      pre.push(await lockCheck(env, [marker], null));
    }
    pre.push(await processCheck(env, [dir], '该目录'));
    let gOk = true, gDetail = '通过';
    try { await env.guard.assertInvalidGitMarker(marker, {}); } catch (e) { gOk = false; gDetail = e.message; }
    pre.push(H.pc('专用保护闸门（只放行这一个无效标记）', gOk, gDetail));
    return body({
      summary: `把 ${marker} 原地改名为 .git${Q.QUAR_TAG}-<时间戳>（内容不变、同卷瞬时、可回滚）`,
      targets: [target('无效 .git 标记', marker, w ? w.allocatedBytes : (st ? st.size : null), m.reason)],
      commands: [fsCmd(`重命名 "${marker}" → ".git${Q.QUAR_TAG}-<时间戳>"`)],
      keep: [`${dir} 下除 .git 标记以外的所有文件不动`, '标记里的内容（可能是损坏仓库残留的历史）原样保留在改名后的位置'],
      impact: [`之后 ${dir} 不再带 .git 标记，巡检不再把它列为 Git 不认的标记`, '若这是某个工具刻意留下的占位，它可能会重新创建；那时回滚会被拒绝（不会覆盖）', '同卷改名不释放空间'],
      expectedGainBytes: 0,
      backup: '原地改名隔离（同卷、瞬时、内容不变）',
      rollback: `改回 ${marker}；若原位置已出现新的 .git 则拒绝回滚`,
      prechecks: pre,
      facts: { dir, measure: w ? { files: w.files, allocatedBytes: w.allocatedBytes, complete: w.complete } : null },
    });
  },
  async execute(env, plan, io) {
    const m = await Q.quarantineMarker(plan.targets[0].path, env.stamp(), plan.facts.measure, io.log);
    return { ok: true, summary: `已隔离到 ${m.to}`, details: { moves: [m] }, undo: { moves: [m] } };
  },
  async verify(env, plan, result) {
    const m = result.details.moves[0];
    const gone = !(await H.lstatSafe(m.from));
    const there = !!(await H.lstatSafe(m.to));
    let res = null;
    try { res = await env.git(plan.facts.dir, ['rev-parse', '--show-toplevel']); } catch { res = null; }
    const top = res && res.code === 0 ? String(res.stdout || '').trim() : '';
    const notRepo = !!res && (res.code !== 0 || !H.samePath(top.replace(/\//g, '\\'), plan.facts.dir));
    return { ok: gone && there && notRepo, checks: [
      { name: '原 .git 已空出', ok: gone, detail: gone ? m.from : `${m.from} 仍存在` },
      { name: '隔离后的标记存在', ok: there, detail: m.to },
      { name: '该目录没有变成仓库', ok: notRepo, detail: !res ? '无法运行 git 复核' : notRepo ? (top ? `解析到外层 ${top}` : '不是仓库') : `意外：Git 认为它是仓库 ${top}` },
    ] };
  },
  async rollback(env, record, io) {
    return Q.restoreMoves(record.undo && record.undo.moves, io.log);
  },
});

// 用户级 PATH（HKCU\Environment\Path）里的失效与重复条目。只动用户级，先导出备份到 reports/，回滚写回原值。
// 修改注册表永远不进自动批次（autofix 里登记为 manual）。
const USER_PATH_READ = String.raw`
$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $false)
$raw = $null; $kind = $null
if ($k) { $raw = $k.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); if ($null -ne $raw) { $kind = $k.GetValueKind('Path').ToString() } }
[ordered]@{ raw = $raw; kind = $kind; machine = [Environment]::GetEnvironmentVariable('Path', 'Machine') } | ConvertTo-Json -Compress
`;
// 写入前在同一进程里再读一次，与计划时的原值不符就不写；写完广播 WM_SETTINGCHANGE 让新开的程序拿到新值。
const USER_PATH_WRITE = String.raw`
$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
$cur = $k.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
if ("$cur" -cne $env:CM_EXPECT) { [ordered]@{ ok = $false; reason = 'changed' } | ConvertTo-Json -Compress; return }
$kind = [Microsoft.Win32.RegistryValueKind]$env:CM_KIND
$k.SetValue('Path', $env:CM_VALUE, $kind)
$k.Close()
# 广播只是让已打开的会话尽快看到新值：它失败不能把"已经写成的新值"报成失败，否则记录与现场不一致。
$broadcast = $true
try {
if (-not ('CmEnvBroadcast' -as [type])) {
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class CmEnvBroadcast {
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
}
'@
}
$r = [UIntPtr]::Zero
[void][CmEnvBroadcast]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$r)
} catch { $broadcast = $false }
[ordered]@{ ok = $true; broadcast = $broadcast } | ConvertTo-Json -Compress
`;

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

def({
  id: 'path.user-clean', title: '清理用户级 PATH 的失效与重复条目', suggestion: 'repair',
  paramsSpec: {}, normalize: () => ({}),
  instances: scan => (userPathIssues(scan).length ? [{}] : []),
  confirm: () => '清理用户级 PATH',
  available(scan) {
    if (!scan) return NO_SCAN;
    if (!H.sec(scan, 'agents')) return no('本次巡检没有 Agent 区块（PATH 来源）');
    return userPathIssues(scan).length ? OK : no('巡检没有发现用户级 PATH 中的失效或重复条目');
  },
  async plan(env) {
    const cur = await readUserPath(env);
    const pre = [H.pc('读取 HKCU\\Environment\\Path', cur.ok && cur.raw != null, cur.ok ? (cur.raw == null ? '用户级 PATH 不存在' : `类型 ${cur.kind}，${cur.raw.split(';').filter(Boolean).length} 个条目`) : cur.error)];
    let plan = { value: '', removed: [], kept: [], notes: [] };
    if (cur.ok && cur.raw != null) {
      pre.push(H.pc('值类型是字符串（REG_SZ / REG_EXPAND_SZ）', ['String', 'ExpandString'].includes(cur.kind), cur.kind || '未知'));
      plan = planUserPath({ raw: cur.raw, machine: cur.machine, envMap: process.env, probe: await probePaths(cur.raw, process.env) });
      pre.push(H.pc('有可清理的条目', plan.removed.length > 0, plan.removed.length ? `${plan.removed.length} 个` : '现场没有（可能已处理）'));
      pre.push(H.pc('清理后仍保留有效条目', plan.value.length > 0, plan.value ? `保留 ${plan.value.split(';').length} 个` : '清理后为空，拒绝'));
    }
    const rawHash = cur.ok && cur.raw != null ? U.hash(cur.raw).slice(0, 12) : 'none';
    return body({
      summary: `从用户级 PATH 删除 ${plan.removed.length} 个失效或重复条目（只动 HKCU，不动系统级；先导出备份）`,
      targets: plan.removed.map(r => target(r.entry || '（空条目）', null, null, r.reason)),
      commands: [
        { display: `导出备份到 reports\\<时间>-user-path-backup.json`, file: 'node:fs', args: [] },
        { display: `写入 HKCU\\Environment\\Path（${cur.kind || '?'}，原值指纹 ${rawHash}）并广播 WM_SETTINGCHANGE`, file: 'pwsh', args: [] },
      ],
      keep: ['系统级 PATH（HKLM）不动', ...plan.kept.map(k => `保留 ${k.entry}（${k.reason}）`)],
      impact: [
        '新开的终端/程序才会看到新 PATH；已打开的窗口保留旧值',
        '只删除不存在的目录和重复项，命令解析结果不应改变',
        ...(plan.notes.includes('末尾分号') ? ['原 PATH 末尾的多余分号会在写入的新值中去掉——纯格式差异，不改变任何条目的解析结果'] : []),
      ],
      backup: '执行前把原值与类型导出到 reports/<时间>-user-path-backup.json',
      rollback: '写回原值与原类型；若期间 PATH 又被其他程序改过则拒绝回滚（不覆盖）',
      prechecks: pre,
      facts: { raw: cur.ok ? cur.raw : null, kind: cur.ok ? cur.kind : null, value: plan.value, removed: plan.removed },
    });
  },
  async execute(env, plan, io) {
    const f = plan.facts;
    // 同一秒内可能执行多次（例如回滚后重做），文件名带随机后缀；wx 保证绝不覆盖已有备份
    const file = path.join(env.dirs.reports, `${env.stamp()}-${U.randomId(3)}-user-path-backup.json`);
    await fsp.mkdir(env.dirs.reports, { recursive: true });
    await fsp.writeFile(file, JSON.stringify({ key: 'HKCU\\Environment\\Path', kind: f.kind, value: f.raw, newValue: f.value, removed: f.removed, at: new Date(env.nowMs()).toISOString() }, null, 2), { encoding: 'utf8', flag: 'wx' });
    io.log(`已导出备份：${file}`);
    const w = await writeUserPath(env, f.raw, f.value, f.kind);
    if (!w.ok) {
      // SetValue 之后还有 Add-Type 与广播步骤：它们报错会让整次调用看起来"失败"，而注册表其实已经改过。
      // 回读现场确认：已生效就必须登记 undo，否则记录说没改、现场却改了，界面也拿不到回滚入口。
      const after = await readUserPath(env);
      if (after.ok && after.raw === f.value) {
        io.log(`PATH 已改为新值，但收尾步骤报错（${w.reason}）`);
        return {
          ok: false, summary: `${w.reason}；PATH 实际已改为新值，可回滚`, details: { backup: file, written: true },
          undo: { userPath: { kind: f.kind, value: f.raw, written: f.value, backup: file } },
        };
      }
      return { ok: false, summary: w.reason, details: { backup: file } };
    }
    io.log(`已写入用户级 PATH，删除 ${f.removed.length} 个条目${w.broadcast === false ? '（广播 WM_SETTINGCHANGE 未成功：新开的程序仍会拿到新值，已打开的窗口要重开才看得到）' : ''}`);
    return { ok: true, summary: `已从用户级 PATH 删除 ${f.removed.length} 个条目，备份 ${file}`, details: { backup: file }, undo: { userPath: { kind: f.kind, value: f.raw, written: f.value, backup: file } } };
  },
  async verify(env, plan) {
    const cur = await readUserPath(env);
    const ok = cur.ok && cur.raw === plan.facts.value;
    return { ok, checks: [{ name: '用户级 PATH 已是计划中的新值', ok, detail: cur.ok ? (ok ? '一致' : '与计划不一致') : cur.error }] };
  },
  async rollback(env, record, io) {
    const u = record.undo && record.undo.userPath;
    if (!u || typeof u.value !== 'string') return { ok: false, summary: '记录中没有原值' };
    const w = await writeUserPath(env, u.written, u.value, u.kind);
    if (!w.ok) return { ok: false, summary: w.reason === '写入前发现 PATH 已被其他程序修改，未写入' ? '执行后 PATH 又被改过，拒绝回滚（不覆盖）；原值见备份文件' : w.reason };
    io.log('已写回原用户级 PATH');
    return { ok: true, summary: '已恢复原用户级 PATH' };
  },
});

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

// ---------- 注册表：行为（本文件）+ 元数据（rules/actionMeta.js）按 id 配对 ----------
// 类型、风险、清理级、界面提示、刷新阶段、写盘特征、一键修复策略只能写在元数据表里；
// 这里发现任何不一致都拒绝加载（服务与 CLI 起不来），而不是带着两份对不上的策略运行。

const META_FIELDS = ['kind', 'risk', 'tier', 'ui', 'refresh', 'purgeable', 'traits', 'autofix'];
const BEHAVIOR_FNS = ['normalize', 'instances', 'available', 'plan', 'execute', 'verify'];

/** 只读自检：返回问题列表（空数组为合格），不修改 defs。meta 可替换，供测试构造反例。 */
function registryIssues(defs, meta = AM.META) {
  const issues = AM.validate(meta).map(s => `元数据：${s}`);
  const has = id => Object.prototype.hasOwnProperty.call(meta, id);
  const seen = new Set();
  for (const d of defs) {
    const id = d && d.id;
    if (seen.has(id)) { issues.push(`${id}：重复定义`); continue; }
    seen.add(id);
    if (!has(id)) { issues.push(`${id}：元数据表里没有这个动作`); continue; }
    const m = meta[id];
    for (const f of META_FIELDS) if (Object.prototype.hasOwnProperty.call(d, f)) issues.push(`${id}：${f} 只能写在元数据表里`);
    for (const fn of BEHAVIOR_FNS) if (typeof d[fn] !== 'function') issues.push(`${id}：缺少 ${fn}`);
    if (!AM.NON_MUTATING_KINDS.has(m.kind) && typeof d.confirm !== 'function') issues.push(`${id}：变更型动作必须定义确认短语`);
    if (m.autofix && m.autofix.level !== 'manual' && m.kind === 'quarantine' && typeof d.rollback !== 'function') {
      issues.push(`${id}：进自动批次的隔离动作必须可回滚`);
    }
  }
  for (const id of Object.keys(meta)) if (!seen.has(id)) issues.push(`${id}：元数据表里有，但没有行为定义`);
  return issues;
}

const REGISTRY_ISSUES = registryIssues(DEFS);
if (REGISTRY_ISSUES.length) {
  throw new Error(`动作注册表自检未通过，拒绝加载：\n${REGISTRY_ISSUES.join('\n')}`);
}
for (const d of DEFS) {
  const m = AM.META[d.id];
  Object.assign(d, { kind: m.kind, risk: m.risk, tier: m.tier, ui: m.ui, refresh: m.refresh,
    purgeable: m.purgeable, traits: m.traits, autofix: m.autofix });
}

// 可永久删除的隔离动作：由元数据推导（原先在这里与前端各写一份清单）
const PURGEABLE = new Set(DEFS.filter(d => d.purgeable).map(d => d.id));
const BY_ID = new Map(DEFS.map(d => [d.id, d]));
const get = id => BY_ID.get(id) || null;
/** 未知动作按变更型处理（服务端据此决定是否与其他变更互斥）。 */
const isMutating = id => { const d = get(id); return !d || !AM.NON_MUTATING_KINDS.has(d.kind); };

/** 纯函数：给分析层/界面判断某个动作在这份巡检上是否可用。参数非法时返回不可用而不是抛出。 */
function checkAvailable(actionId, params, scan, config) {
  const d = get(actionId);
  if (!d) return no(`未知动作：${actionId}`);
  let p;
  try { p = d.normalize(params || {}); } catch (e) { return no(e.message); }
  try { return d.available(scan, config, p); } catch (e) { return no(`可用性判断失败：${e.message}`); }
}

module.exports = { DEFS, get, isMutating, registryIssues, checkAvailable, planUserPath, userPathIssues, expandVars, urlWhitelist, ACTION_IDS: DEFS.map(d => d.id), PURGEABLE, badParams, EXEC_ID_RE, SCAN_ID_RE };
