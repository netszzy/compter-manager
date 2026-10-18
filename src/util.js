'use strict';
// 共享底座：子进程、PowerShell 7、只读 Git、路径与 JSON 工具。
// 所有采集器只能通过这里的 run/pwsh/git 访问外部程序，便于统一超时、编码和只读约束。

// web/shared/ 是 ES 模块，后端经 require(esm) 引用，需要 Node 22.12 起的版本；更低版本只会报费解的
// ERR_REQUIRE_ESM。本模块是服务、CLI、测试与回放脚本最先加载的内部模块，在这里给出明确原因。
{
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 12)) {
    throw new Error(`需要 Node.js 22.12 或更高版本（当前 ${process.versions.node}）：web/shared 共享模块经 require(esm) 加载。`);
  }
}

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIRS = {
  root: ROOT,
  config: path.join(ROOT, 'config'),
  runs: path.join(ROOT, 'runs'),
  logs: path.join(ROOT, 'logs'),
  actions: path.join(ROOT, 'logs', 'actions'),
  reports: path.join(ROOT, 'reports'),
  web: path.join(ROOT, 'web'),
  tmp: path.join(ROOT, '.tmp'),
};
const CONFIG_PATH = path.join(DIRS.config, 'audit.config.json');
const PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
// 版本号唯一来源是仓库根目录的 package.json（不含任何依赖，只承载版本与脚本）。
const TOOL_VERSION = require('../package.json').version;

// ---------- 子进程 ----------

function killTree(pid) {
  return new Promise(resolve => {
    if (!pid) return resolve();
    const k = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    k.on('error', () => resolve());
    k.on('close', () => resolve());
  });
}

// 'auto'：大量 NUL 字节视为 UTF-16LE（wsl.exe 等），否则 UTF-8；去掉 BOM。
function decode(buf, encoding = 'auto') {
  if (!buf || !buf.length) return '';
  let enc = encoding;
  if (enc === 'auto') {
    let nul = 0;
    const n = Math.min(buf.length, 512);
    for (let i = 1; i < n; i += 2) if (buf[i] === 0) nul++;
    enc = nul > n / 4 ? 'utf16le' : 'utf8';
  }
  let s = buf.toString(enc);
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  return s;
}

/**
 * 运行外部程序（不经 shell）。永不 reject。
 * @returns {Promise<{code:number, stdout:string, stderr:string, error:string|null, timedOut:boolean, truncated:boolean, ms:number}>}
 */
function run(file, args = [], opts = {}) {
  const {
    timeoutMs = 30000, cwd, env, input, maxBytes = 16 * 1024 * 1024,
    windowsVerbatimArguments = false, encoding = 'auto', signal,
  } = opts;
  const started = Date.now();
  return new Promise(resolve => {
    if (signal && signal.aborted) {
      return resolve({ code: -1, stdout: '', stderr: '', error: 'aborted before start', timedOut: true, truncated: false, ms: 0 });
    }
    let child;
    try {
      child = spawn(file, args, {
        cwd, env: env || process.env, windowsHide: true, windowsVerbatimArguments,
        stdio: [input != null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      return resolve({ code: -1, stdout: '', stderr: '', error: e.message, timedOut: false, truncated: false, ms: 0 });
    }
    const out = [], err = [];
    let outLen = 0, errLen = 0, truncated = false, timedOut = false, done = false;
    child.stdout.on('data', d => { if (outLen < maxBytes) { out.push(d); outLen += d.length; } else truncated = true; });
    child.stderr.on('data', d => { if (errLen < maxBytes) { err.push(d); errLen += d.length; } else truncated = true; });
    if (input != null) { child.stdin.on('error', () => {}); child.stdin.end(input); }
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, timeoutMs);
    const onAbort = () => { timedOut = true; killTree(child.pid); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const finish = (code, error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({
        code: timedOut ? -1 : code,
        stdout: decode(Buffer.concat(out), encoding),
        stderr: decode(Buffer.concat(err), encoding),
        error: error || (timedOut ? `timeout/aborted after ${Date.now() - started} ms` : null),
        timedOut, truncated, ms: Date.now() - started,
      });
    };
    child.on('error', e => finish(-1, e.message));
    child.on('close', code => finish(code == null ? -1 : code, null));
  });
}

// .cmd/.bat 只能经 cmd.exe 运行。参数只允许安全字符，杜绝注入。
const SAFE_ARG = /^[A-Za-z0-9_.:=\/\\@+,-]+$/;
function runShim(shimPath, args = [], opts = {}) {
  for (const a of args) if (!SAFE_ARG.test(a)) throw new Error(`unsafe shim argument: ${a}`);
  if (/["%^&|<>!]/.test(shimPath)) throw new Error(`unsafe shim path: ${shimPath}`);
  const line = [`"${shimPath}"`, ...args].join(' ');
  // /d 跳过 AutoRun，/v:off 关闭延迟展开（防 !var! 被替换）
  return run(process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe', ['/d', '/v:off', '/s', '/c', `"${line}"`],
    { ...opts, windowsVerbatimArguments: true });
}

const PS_PRELUDE = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  '$OutputEncoding = [Text.UTF8Encoding]::new($false)',
].join('; ') + '\n';

/** 运行 PowerShell 7 脚本（-NoProfile，避开 PythonRouter 等 Profile 副作用）。 */
async function pwsh(script, opts = {}) {
  const full = PS_PRELUDE + script;
  const encoded = Buffer.from(full, 'utf16le').toString('base64');
  const base = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
  if (encoded.length < 24000) {
    return run(PWSH, [...base, '-EncodedCommand', encoded], { encoding: 'utf8', ...opts });
  }
  // 超长脚本写到工具自己的 .tmp 目录（带 BOM），跑完即删。
  await fsp.mkdir(DIRS.tmp, { recursive: true });
  const file = path.join(DIRS.tmp, `ps-${process.pid}-${crypto.randomBytes(6).toString('hex')}.ps1`);
  await fsp.writeFile(file, '\ufeff' + full, 'utf8');
  try {
    return await run(PWSH, [...base, '-File', file], { encoding: 'utf8', ...opts });
  } finally {
    fsp.unlink(file).catch(() => {});
  }
}

/** 运行以 ConvertTo-Json 结尾的脚本并解析。永不 reject：{ok, data, res, error}。 */
async function pwshJson(script, opts = {}) {
  const res = await pwsh(script, opts);
  const text = res.stdout.trim();
  if (res.code !== 0 || !text) {
    return { ok: false, data: null, res, error: res.error || firstLine(res.stderr) || `exit ${res.code}` };
  }
  try {
    return { ok: true, data: JSON.parse(text), res, error: null };
  } catch (e) {
    return { ok: false, data: null, res, error: `JSON parse failed: ${e.message}` };
  }
}

// ---------- 只读 Git ----------

const GIT_READONLY_ARGS = [
  '--no-optional-locks',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false',
  '-c', 'maintenance.auto=false',
  '-c', 'gc.auto=0',
  '-c', 'core.quotePath=false',
  '-c', 'color.ui=false',
];
const GIT_ENV = () => ({ ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', PAGER: 'cat' });

// 只允许实际用到的查询类子命令（没用到就不放行）；任何写操作在这里就被拒绝。
// log/diff/show 会执行 textconv、外部 diff，故不在白名单内。
const GIT_READONLY_SUBCOMMANDS = new Set([
  'status', 'rev-parse', 'worktree', 'ls-files', 'check-ignore', 'rev-list', 'config', 'version',
]);
const GIT_CONFIG_READ = new Set(['--get', '--get-all', '--get-regexp', '--list', '-l']);
// 这些子命令可能为比对内容而运行 clean/process filter（例如 git-lfs filter-process），需先中和
const GIT_FILTER_SENSITIVE = new Set(['status']);

// 读出该仓库（含 system/global/local）配置的全部 filter 驱动名，生成「空命令 + 非必需」覆盖。
// git 对空的 clean/process 命令不执行，required=false 让它直接按原始内容比对。
async function gitFilterOverrides(dir, opts) {
  const exec = typeof opts.run === 'function' ? opts.run : run;
  const res = await exec('git', [...GIT_READONLY_ARGS, '-C', dir, 'config', '--get-regexp', '^filter\\.'],
    { timeoutMs: 20000, env: GIT_ENV(), encoding: 'utf8', signal: opts && opts.signal });
  const names = new Set();
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = line.match(/^filter\.(.+)\.(clean|smudge|process|required)\s/i);
    if (m) names.add(m[1]);
  }
  const out = [];
  for (const n of names) out.push('-c', `filter.${n}.clean=`, '-c', `filter.${n}.process=`, '-c', `filter.${n}.required=false`);
  return { args: out, names: [...names], ok: res.code === 0 || (res.code === 1 && !res.stdout.trim()) };
}

function git(dir, args, opts = {}) {
  const sub = args[0];
  // opts.run 只为测试注入实参断言而存在（默认仍是本模块的 run），生产调用路径不变。
  const exec = typeof opts.run === 'function' ? opts.run : run;
  const { run: _ignoredRun, ...runOpts0 } = opts;
  if (!GIT_READONLY_SUBCOMMANDS.has(sub)) throw new Error(`git ${sub} is not allowed (read-only)`);
  if (sub === 'worktree' && args[1] !== 'list') throw new Error('only `git worktree list` is allowed');
  if (sub === 'config' && !args.slice(1).some(a => GIT_CONFIG_READ.has(a))) {
    throw new Error('only read-only git config queries are allowed');
  }
  if (args.slice(1).some(a => /^--(output|ext-diff|textconv|exec)\b/.test(a))) throw new Error('git option not allowed (read-only)');
  const base = [...GIT_READONLY_ARGS, '-C', dir];
  const runOpts = { timeoutMs: 60000, env: GIT_ENV(), encoding: 'utf8', ...runOpts0 };
  if (!GIT_FILTER_SENSITIVE.has(sub)) return exec('git', [...base, ...args], runOpts);
  return gitFilterOverrides(dir, { ...opts, run: exec }).then(f => {
    if (!f.ok) {
      // 读不出驱动名就不冒险运行可能触发 filter 的命令
      return { code: -1, stdout: '', stderr: '', error: '无法读取 filter 配置，已跳过以免执行仓库配置的外部 filter', timedOut: false, truncated: false, ms: 0 };
    }
    return exec('git', [...base, ...f.args, ...args], runOpts).then(r => Object.assign(r, { filtersNeutralized: f.names }));
  });
}

// ---------- 路径 ----------

function expandPath(p) {
  if (!p) return p;
  let s = String(p).replace(/%([^%]+)%/g, (m, name) => {
    const key = Object.keys(process.env).find(k => k.toLowerCase() === name.toLowerCase());
    return key ? process.env[key] : m;
  });
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) s = path.join(os.homedir(), s.slice(1));
  return path.normalize(s);
}

// 采集到的进程名是 Win32_Process.Name（带 .exe、可能含空格），规则声明的是裸名，
// 两侧都归一再比较，否则占用判定永不命中。
const norm = p => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
const procBase = name => String(name == null ? '' : name)
  .split(/[\\/]/).pop()
  .replace(/\.(exe|cmd|bat|com)$/i, '')
  .trim()
  .toLowerCase();

function isInside(base, target) {
  const b = norm(base), t = norm(target);
  return t === b || t.startsWith(b + '\\');
}

async function exists(p) {
  try { await fsp.lstat(p); return true; } catch { return false; }
}

async function realpathSafe(p) {
  try { return await fsp.realpath(p); } catch { return null; }
}

// ---------- JSON / 时间 / 杂项 ----------

async function readJson(file, fallback = null) {
  try {
    let s = await fsp.readFile(file, 'utf8');
    if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    return JSON.parse(s);
  } catch { return fallback; }
}

async function writeJsonAtomic(file, obj) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(obj, null, 2), 'utf8');
  await fsp.rename(tmp, file);
}

function loadConfig() {
  let s = fs.readFileSync(CONFIG_PATH, 'utf8');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  return JSON.parse(s);
}

const pad = n => String(n).padStart(2, '0');
function stamp(d = new Date()) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
const nowIso = () => new Date().toISOString();

const GiB = 2 ** 30, MiB = 2 ** 20;
const toGiB = (b, digits = 2) => b == null ? null : Math.round((Number(b) / GiB) * 10 ** digits) / 10 ** digits;
const toMiB = (b, digits = 2) => b == null ? null : Math.round((Number(b) / MiB) * 10 ** digits) / 10 ** digits;

function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
}
const hash = v => crypto.createHash('sha256').update(typeof v === 'string' ? v : stableStringify(v)).digest('hex');
const randomId = (bytes = 8) => crypto.randomBytes(bytes).toString('hex');

function firstLine(s) {
  return String(s || '').trim().split(/\r?\n/)[0] || '';
}

const stripAnsi = s => String(s || '')
  .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');

const VERSION_RE = /\d+\.\d+\.\d+(?:[-.+][0-9A-Za-z.-]+)?/;
const matchVersion = s => { const m = stripAnsi(s).match(VERSION_RE); return m ? m[0] : null; };

// 并发限制器
function pLimit(n) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= n || !queue.length) return;
    active++;
    const { fn, res, rej } = queue.shift();
    Promise.resolve().then(fn).then(res, rej).finally(() => { active--; next(); });
  };
  return fn => new Promise((res, rej) => { queue.push({ fn, res, rej }); next(); });
}

// ---------- 采集上下文 ----------

/**
 * 采集器上下文。采集器不得 throw 局部失败：用 addError 记录后继续。
 * onEvent({type:'log'|'progress', phase, message, pct})
 */
function createContext({ config, phase, onEvent = () => {}, signal, previousScan = null,
  incremental = false, currentVolumes = null, systemMeasuredThisTick = false, elevatedReliability = false, scanId = null,
  sections = null }) {
  const ctx = {
    config, phase, signal, previousScan, incremental: !!incremental, currentVolumes, systemMeasuredThisTick: !!systemMeasuredThisTick,
    elevatedReliability: !!elevatedReliability, scanId, sections,
    evidence: [], limits: [], errors: [],
    aborted: () => !!(signal && signal.aborted),
    log: message => onEvent({ type: 'log', phase, message: String(message) }),
    progress: (pct, message) => onEvent({ type: 'progress', phase, pct, message }),
    addEvidence: (label, res, extra = {}) => {
      ctx.evidence.push({
        label,
        command: extra.command || null,
        exitCode: res && typeof res.code === 'number' ? res.code : null,
        ms: res && typeof res.ms === 'number' ? res.ms : null,
        note: extra.note || (res && res.error) || null,
      });
    },
    addLimit: text => { if (!ctx.limits.includes(text)) ctx.limits.push(text); },
    addError: (step, err) => ctx.errors.push({ step, message: String(err && err.message ? err.message : err) }),
  };
  return ctx;
}

module.exports = {
  ROOT, DIRS, CONFIG_PATH, PWSH, TOOL_VERSION,
  run, runShim, SAFE_ARG, pwsh, pwshJson, killTree, decode,
  git, GIT_READONLY_ARGS, GIT_READONLY_SUBCOMMANDS, gitFilterOverrides,
  expandPath, norm, procBase, isInside, exists, realpathSafe,
  readJson, writeJsonAtomic, loadConfig,
  stamp, nowIso, GiB, MiB, toGiB, toMiB, stableStringify, hash, randomId,
  firstLine, stripAnsi, matchVersion, VERSION_RE, pLimit,
  createContext,
};
