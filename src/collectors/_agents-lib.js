'use strict';
// agents 采集器的解析逻辑：PATH 拆分、入口分类、各 shell 首选、包装器文本解析、来源判定、版本口径。
// 只做读取与字符串处理，不执行任何外部程序，便于用夹具测试。

const fsp = require('fs').promises;
const W = require('path').win32;
const U = require('../util');

const DEFAULT_PATHEXT = ['.com', '.exe', '.bat', '.cmd', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.msc'];
const NATIVE_EXT = new Set(['.exe', '.com']);
// 只解析这几类包装器文本；.js/.vbs 等交给 WSH 执行，不是转发 shim。
const PARSABLE_EXT = new Set(['.cmd', '.bat', '.ps1', '']);
const MAX_WRAPPER_BYTES = 64 * 1024;
// 包装器里出现的解释器本身不是目标（spec 只点名 node.exe；cmd/pwsh 等同理，否则 %COMSPEC% 会被当成目标）。
const INTERPRETERS = new Set(['node', 'node.exe', 'cmd.exe', 'pwsh.exe', 'powershell.exe', 'bash.exe', 'sh.exe',
  'wscript.exe', 'cscript.exe', 'python.exe', 'pythonw.exe', 'bun.exe', 'deno.exe']);
const TARGET_RE = /\.(?:js|mjs|cjs|exe)$/i;
const FORWARD_RE = /\.(?:cmd|bat|ps1)$/i;
const GENERIC_DIRS = new Set(['bin', 'cli', 'cmd', 'resources', 'runtime', 'app', 'out', 'scripts', 'lib', 'dist',
  'node_modules', '.bin', 'tools']);

const lower = s => String(s || '').toLowerCase();
const normKey = p => lower(W.normalize(p)).replace(/[\\/]+$/, '');
const isAbsWin = p => /^[A-Za-z]:\\/.test(p) || /^\\\\[^\\]/.test(p);

// ---------- PATH ----------

function splitPathValue(value) {
  return String(value || '').split(';')
    .map(s => s.trim().replace(/^"(.*)"$/, '$1').trim())
    .filter(Boolean);
}

function trimDir(d) {
  const s = W.normalize(d);
  return /^[A-Za-z]:\\$/.test(s) ? s : s.replace(/[\\/]+$/, '');
}

/** Windows 拼接顺序：machine 在前、user 在后。expand 负责展开 %VAR%。 */
function buildPathDirs(machine, user, expand = s => s) {
  const out = [];
  for (const [scope, value] of [['machine', machine], ['user', user]]) {
    for (const raw of splitPathValue(value)) out.push({ index: out.length, dir: trimDir(expand(raw)), scope });
  }
  return out;
}

function parsePathext(s) {
  const list = String(s || '').split(';').map(x => x.trim().toLowerCase()).filter(x => /^\.[a-z0-9]+$/.test(x));
  return list.length ? [...new Set(list)] : DEFAULT_PATHEXT.slice();
}

/**
 * 判断目录项是否是 command 的入口。返回 null 表示无关（含 .bak/.old 等备份文件）。
 * 已禁用变体：<cmd>.<ext>.disabled-by-* 或 <cmd>.disabled-*，ext 记原扩展名。
 * 无扩展名只能先按 wrapper 登记（PARSABLE_EXT 含 ''，随后读文本判断）；
 * 读到二进制时由采集侧按 resolveWrapper 的 readState='native' 改判为原生入口，
 * 否则这份以无扩展名发布的原生安装会既走不到 native 也走不到 wrapperTarget，从 installs 里消失。
 */
function classifyEntry(fileName, command, pathext) {
  const name = lower(fileName), cmd = lower(command);
  if (name === cmd) return { ext: '', kind: 'wrapper' };
  if (!name.startsWith(cmd + '.')) return null;
  const rest = name.slice(cmd.length);
  const dis = rest.match(/^((?:\.[a-z0-9]+)?)\.disabled-.+$/);
  if (dis) return { ext: dis[1] || '', kind: 'disabled' };
  if (rest === '.ps1' || pathext.includes(rest)) return { ext: rest, kind: NATIVE_EXT.has(rest) ? 'native' : 'wrapper' };
  return null;
}

/** 同目录里与命令同名的全部文件（含禁用与备份），用于 issue 列出变体。 */
function variantFiles(entries, command) {
  const cmd = lower(command);
  return entries.filter(n => { const l = lower(n); return l === cmd || l.startsWith(cmd + '.'); });
}

/**
 * 各 shell 首选：
 * cmd：目录顺序 -> 目录内 PATHEXT 顺序；
 * pwsh：第一个有匹配的目录，目录内 .ps1 优先于 PATHEXT（与本机 Get-Command 实测一致）；
 * bash：第一个 .exe 或无扩展名文件，目录内无扩展名优先。
 */
function assignShells(resolutions, pathext) {
  for (const r of resolutions) r.shells = [];
  const byIndex = new Map();
  for (const r of resolutions) {
    if (r.kind === 'disabled') continue;
    if (!byIndex.has(r.pathIndex)) byIndex.set(r.pathIndex, []);
    byIndex.get(r.pathIndex).push(r);
  }
  const order = [...byIndex.keys()].sort((a, b) => a - b);
  const pe = e => { const k = pathext.indexOf(e); return k < 0 ? Infinity : k; };
  const pick = rank => {
    for (const i of order) {
      let best = null, br = Infinity;
      for (const r of byIndex.get(i)) { const k = rank(r.ext); if (k < br) { br = k; best = r; } }
      if (best) return best;
    }
    return null;
  };
  const cmd = pick(pe);
  const pw = pick(e => (e === '.ps1' ? -1 : pe(e)));
  const bash = pick(e => (e === '' ? 0 : e === '.exe' ? 1 : Infinity));
  if (cmd) cmd.shells.push('cmd');
  if (pw) pw.shells.push('pwsh');
  if (bash) bash.shells.push('bash');
  return { cmd: cmd || null, pwsh: pw || null, bash: bash || null };
}

// 解析结果排序：目录序号，其次 cmd 查找顺序，.ps1、无扩展名、禁用变体在后。
function sortResolutions(list, pathext) {
  const rank = r => (r.kind === 'disabled' ? 1000 : r.ext === '.ps1' ? 500 : r.ext === '' ? 600
    : (pathext.indexOf(r.ext) >= 0 ? pathext.indexOf(r.ext) : 700));
  return list.sort((a, b) => a.pathIndex - b.pathIndex || rank(a) - rank(b) || a.path.localeCompare(b.path));
}

// ---------- 包装器文本 ----------

function envLookup(env, name) {
  const key = Object.keys(env || {}).find(k => k.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

function substitute(raw, c) {
  let s = String(raw);
  s = s.replace(/%~dp0/gi, c.dir + '\\');
  s = s.replace(/%([A-Za-z_][\w()]*)%/g, (m, n) => {
    const v = c.vars.get(n.toLowerCase());
    if (v != null) return v;
    // npm/pnpm cmd-shim 的惯例变量；个别手写包装器省略了 SET dp0=%~dp0
    if (n.toLowerCase() === 'dp0') return c.dir + '\\';
    const e = envLookup(c.env, n);
    return e != null ? e : m;
  });
  s = s.replace(/\$\{?(basedir|PSScriptRoot)\}?/gi, c.dir);
  s = s.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (m, n) => {
    const v = c.vars.get(n.toLowerCase());
    return v != null ? v : m;
  });
  return s;
}

function stripComments(text) {
  return text.split(/\r?\n/).filter(l => !/^\s*(?:@?rem(?:\s|$)|::|#)/i.test(l)).join('\n');
}

// 只收字面量赋值：cmd 的 set "A=B" / set A=B，sh 的 A="B"，ps1 的 $A = "B"。按出现顺序，后者覆盖前者。
function parseVars(text, dir, env) {
  const vars = new Map();
  const c = { dir, vars, env };
  const re = /^\s*@?set\s+(?:"([A-Za-z_][\w()]*)=([^"\r\n]*)"|([A-Za-z_][\w()]*)=([^\r\n]*?))\s*$|^\s*(?:export\s+)?([A-Za-z_]\w*)=(?:"([^"$`\r\n]*)"|'([^'\r\n]*)')\s*$|^\s*\$([A-Za-z_]\w*)\s*=\s*(?:"([^"$\r\n]*)"|'([^'\r\n]*)')\s*$/gim;
  let m;
  while ((m = re.exec(text))) {
    const name = m[1] || m[3] || m[5] || m[8];
    const value = m[1] ? m[2] : m[3] ? m[4] : m[5] ? (m[6] != null ? m[6] : m[7]) : (m[9] != null ? m[9] : m[10]);
    if (name) vars.set(name.toLowerCase(), substitute(value || '', c));
  }
  return vars;
}

/** 按出现位置收集引号里的路径和未加引号的绝对/变量开头路径。 */
function extractCandidates(text) {
  const hits = [];
  let m;
  const q = /"([^"\r\n]+)"/g;
  while ((m = q.exec(text))) hits.push({ i: m.index, s: m[1] });
  const bare = /(?:^|[\s=&|(])((?:[A-Za-z]:\\|%~dp0|%[A-Za-z_][\w()]*%|\$basedir|\$PSScriptRoot)[^\s"'&|<>]*)/gim;
  while ((m = bare.exec(text))) hits.push({ i: m.index + m[0].indexOf(m[1]), s: m[1] });
  hits.sort((a, b) => a.i - b.i);
  const seen = new Set(), out = [];
  for (const h of hits) if (!seen.has(h.s)) { seen.add(h.s); out.push(h.s); }
  return out;
}

function resolveCandidate(raw, c) {
  const s = substitute(raw, c);
  if (/%[^%\s]+%|\$[A-Za-z_{(]/.test(s)) return null;   // 仍有无法展开的变量
  const p = W.normalize(s.replace(/\//g, '\\'));
  // 包装器目标只接受本地盘符路径；UNC 会让后续 stat/读 package.json 变成对远端共享的访问。
  return /^[A-Za-z]:\\/.test(p) ? p : null;
}

/** 目标优先级：脚本/exe -> 转发 .cmd/.bat/.ps1 -> node_modules 下无扩展名文件。 */
function pickTarget(cands, self) {
  const ok = cands.filter(p => normKey(p) !== normKey(self) && !INTERPRETERS.has(lower(W.basename(p))));
  let t = ok.find(p => TARGET_RE.test(p));
  if (t) return { target: t, forward: false };
  t = ok.find(p => FORWARD_RE.test(p));
  if (t) return { target: t, forward: true };
  t = ok.find(p => /\\node_modules\\/i.test(p) && !/\\$/.test(p));
  return t ? { target: t, forward: false } : null;
}

/** 解析包装器文本得到候选路径（纯函数）。 */
function parseWrapperText(text, file, env) {
  const dir = W.dirname(file);
  const vars = parseVars(text, dir, env);
  const c = { dir, vars, env };
  const cands = extractCandidates(stripComments(text)).map(x => resolveCandidate(x, c)).filter(Boolean);
  return pickTarget(cands, file);
}

/**
 * 读取入口文件的前 64KB 并判定类型（三态，绝不把「读不到」当成「不是脚本」）。
 * @returns {Promise<{text:string|null, binary:boolean, truncated:boolean, error:string|null}>}
 *  binary=true 表示内容是二进制（很可能就是以无扩展名发布的原生入口）；
 *  error 非空表示根本没读到（不存在、权限、目录）。两者含义不同，调用方要分开处理。
 */
async function readText(file) {
  let fh;
  try {
    fh = await fsp.open(file, 'r');
    const buf = Buffer.alloc(MAX_WRAPPER_BYTES);
    const { bytesRead } = await fh.read(buf, 0, MAX_WRAPPER_BYTES, 0);
    const b = buf.subarray(0, bytesRead);
    const truncated = bytesRead >= MAX_WRAPPER_BYTES;
    if (b[0] === 0xff && b[1] === 0xfe) return { text: b.subarray(2).toString('utf16le'), binary: false, truncated, error: null };
    if (b.subarray(0, 1024).includes(0)) return { text: null, binary: true, truncated, error: null };   // 二进制，不是脚本
    let s = b.toString('utf8');
    if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    return { text: s, binary: false, truncated, error: null };
  } catch (e) {
    return { text: null, binary: false, truncated: false, error: (e && e.code) || String(e && e.message || e) };
  } finally { if (fh) await fh.close().catch(() => {}); }
}

/**
 * 逐段 lstat 并只跟随「目标仍是本地盘符路径」的重解析点；返回 exists/missing/unreadable/nonlocal。
 * 不做整路径 stat：本地盘符字符串的中间目录仍可能是指向 UNC 的链接，stat 本身就会发起 SMB 访问。
 */
async function localWalk(p) {
  let cur = W.resolve(String(p || ''));
  if (!/^[A-Za-z]:\\/.test(cur)) return { state: 'nonlocal' };
  for (let i = 0; i < 8; i++) {
    const walk = await pathHasReparse(cur);
    if (walk.nonlocal) return { state: 'nonlocal' };
    if (walk.error) return { state: 'unreadable', error: walk.error };
    if (walk.reparse) {
      let target;
      try { target = await fsp.readlink(walk.at); } catch { return { state: 'unreadable', error: 'link-unreadable' }; }
      const abs = W.isAbsolute(target) ? target : W.resolve(W.dirname(walk.at), target);
      if (!/^[A-Za-z]:[\\/]/.test(abs)) return { state: 'nonlocal' };
      const rel = W.relative(walk.at, cur);
      cur = rel ? W.join(abs, rel) : abs;
      continue;
    }
    return { state: walk.missing ? 'missing' : 'exists', path: cur };
  }
  return { state: 'unreadable', error: 'link-chain' };
}

/**
 * true=存在，false=确认不存在（ENOENT/ENOTDIR），null=无法判断（权限、asar 内部、远端路径）。
 * 只跟随本地重解析点；任何一步指向非本地路径都不再探测。
 */
async function statExists(p) {
  // 远端路径不做任何探测：stat 一个 UNC 共享本身就会发起 SMB 认证。
  if (typeof p !== 'string' || !/^[A-Za-z]:\\/.test(p)) return null;
  const r = await localWalk(p);
  if (r.state === 'exists') return true;
  if (r.state === 'missing') {
    const m = p.match(/^(.*?\.asar)\\/i);
    if (m) { const a = await statExists(m[1]); return a ? null : a; }
    return false;
  }
  return null;
}

/**
 * 读取父目录项并判断子项形态，不解析重解析点。
 * Windows 上 lstat 一个指向不可达 UNC 的 junction 会去解析目标（返回 ENOENT，且可能触网），
 * 所以逐段检查必须用 readdir 的 Dirent 属性（带 FILE_ATTRIBUTE_REPARSE_POINT），只有确定
 * 是本地重解析点时才 readlink 继续。
 */
async function segmentKind(parent, name) {
  let ents;
  try { ents = await fsp.readdir(parent, { withFileTypes: true }); } catch (e) {
    const vanished = e && (e.code === 'ENOENT' || e.code === 'ENOTDIR');
    return vanished ? { state: 'missing' } : { state: 'unreadable', error: (e && e.code) || 'ERROR' };
  }
  const hit = ents.find(e => lower(e.name) === lower(name));
  if (!hit) return { state: 'missing' };
  if (hit.isSymbolicLink()) return { state: 'reparse' };
  return { state: hit.isDirectory() ? 'dir' : 'file' };
}

/** 从盘符根逐段检查；遇到重解析点立即返回，不进入其目标（避免 junction 指向 UNC 时触网）。 */
async function pathHasReparse(p) {
  const abs = W.resolve(String(p || ''));
  if (!/^[A-Za-z]:\\/.test(abs)) return { reparse: false, missing: true, nonlocal: true };
  const root = W.parse(abs).root;
  let cur = root;
  const segs = abs.slice(root.length).split(/[\\/]+/).filter(Boolean);
  for (const seg of segs) {
    const info = await segmentKind(cur, seg);
    const at = W.join(cur, seg);
    if (info.state === 'missing') return { reparse: false, missing: true, error: null, at };
    if (info.state === 'unreadable') return { reparse: false, missing: true, error: info.error, at };
    if (info.state === 'reparse') return { reparse: true, missing: false, at };
    cur = at;
  }
  return { reparse: false, missing: false, at: abs };
}

/**
 * 解析包装器（最多跟随 3 层转发 shim），返回最终目标。
 * 结果除 target/exists 外还带一个 readState，区分四种「为什么没有目标」：
 *   native     内容是二进制 —— 很可能就是以无扩展名发布的原生可执行，不是包装器；
 *   unreadable 根本没读到（权限/损坏）—— 未知，不能当成「没有安装」；
 *   unparsed   读到了文本但解析不出目标；
 *   parsed     解析出目标（target 非空）。
 */
async function resolveWrapper(file, env, depth = 0, seen = new Set()) {
  // 读之前先确认整条路径只经过本地重解析点：否则读一个「本地盘符」包装器就可能触发远端 SMB 访问。
  const local = await localWalk(file);
  if (local.state !== 'exists') {
    return { target: null, exists: null, readState: 'unreadable', error: local.state === 'nonlocal' ? 'NONLOCAL' : (local.error || local.state), chain: [file] };
  }
  const r = await readText(file);
  if (r.binary) return { target: null, exists: null, readState: 'native', truncated: r.truncated, chain: [file] };
  if (r.error) return { target: null, exists: null, readState: 'unreadable', error: r.error, chain: [file] };
  const pick = parseWrapperText(r.text, file, env);
  if (!pick) return { target: null, exists: null, readState: 'unparsed', truncated: r.truncated, chain: [file] };
  const exists = await statExists(pick.target);
  seen.add(normKey(file));
  if (pick.forward && exists && depth < 3 && !seen.has(normKey(pick.target))) {
    const next = await resolveWrapper(pick.target, env, depth + 1, seen);
    // 完整转发链：每一跳都会被上一跳的 shim 执行，来源校验必须逐跳通过。
    if (next.target) return { ...next, chain: [file, ...(next.chain || [])] };
  }
  return { target: pick.target, exists, readState: 'parsed', truncated: r.truncated, chain: [file] };
}

// ---------- package.json ----------

function packageNameFromPath(p) {
  const re = /\\node_modules\\((?:@[^\\]+\\)?[^\\]+)/gi;
  let m, last = null;
  while ((m = re.exec(W.normalize(p)))) last = m[1];
  return last ? last.replace(/\\/g, '/') : null;
}

function packageDirFromPath(p) {
  const n = W.normalize(p);
  const re = /\\node_modules\\(?:@[^\\]+\\)?[^\\]+/gi;
  let m, end = -1;
  while ((m = re.exec(n))) end = m.index + m[0].length;
  return end > 0 ? n.slice(0, end) : null;
}

/** 从目标向上找第一个带 name 的 package.json；在 node_modules 内不越过该包边界，否则最多向上 2 层。 */
async function findPackage(target) {
  const n = W.normalize(target);
  const boundary = (() => {
    const parts = n.split('\\');
    let k = -1;
    parts.forEach((s, i) => { if (lower(s) === 'node_modules') k = i; });
    return k >= 0 ? parts.slice(0, k + 1).join('\\') : null;
  })();
  let dir = W.dirname(n);
  for (let step = 0; step < 12; step++) {
    if (boundary) { if (!U.isInside(boundary, dir) || normKey(dir) === normKey(boundary)) break; }
    else if (step >= 2) break;
    const j = await U.readJson(W.join(dir, 'package.json'));
    if (j && typeof j.name === 'string' && j.name) {
      return { name: j.name, version: typeof j.version === 'string' ? j.version : null, dir };
    }
    const up = W.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

// ---------- 来源判定 ----------

/**
 * bases: { npm, pnpm, standalone: [], programs: [], home }
 * 返回 null 表示按路径无法判断，由调用方按 kind 兜底。
 */
function detectManager(p, bases) {
  if (!p) return null;
  const inside = b => b && U.isInside(b, p);
  if (inside(bases.npm)) return 'npm';
  if (inside(bases.pnpm)) return 'pnpm';
  if ((bases.standalone || []).some(inside)) return 'standalone';
  if (/\\resources\\/i.test(p)) return 'desktop-bundled';
  if ((bases.programs || []).some(b => inside(b) && normKey(b) !== normKey(W.dirname(p)))) return 'desktop-bundled';
  if (bases.home && inside(bases.home)) {
    const rel = W.relative(bases.home, p);
    if (/^\.[^\\]+\\/.test(rel)) return 'native';
  }
  return null;
}

/** 从路径推断产品名：跳过 bin/resources 等通用目录名，取安装目录名。 */
function inferProductName(p) {
  if (!p) return null;
  let d = W.dirname(W.normalize(p));
  for (let i = 0; i < 6; i++) {
    const name = W.basename(d);
    if (!name || /^[A-Za-z]:\\?$/.test(d)) return null;
    if (!GENERIC_DIRS.has(lower(name))) return name;
    const up = W.dirname(d);
    if (up === d) return null;
    d = up;
  }
  return null;
}

// ---------- 版本 ----------

/** 去掉 ANSI 和以 Node.js v 开头的行后取版本号；stdout 优先，退 stderr。 */
function extractVersion(stdout, stderr) {
  for (const s of [stdout, stderr]) {
    const text = U.stripAnsi(s).split(/\r?\n/).filter(l => !/^\s*Node\.js v/i.test(l)).join('\n');
    const v = U.matchVersion(text);
    if (v) return v;
  }
  return null;
}

function cleanFileVersion(v) {
  const s = String(v || '').trim().replace(/\s*,\s*/g, '.');
  if (!s || /^0+(\.0+)*$/.test(s) || s === '0.0.0.0') return null;
  return s;
}

const verCore = v => ((String(v).match(/^\d+(?:\.\d+)*/) || [''])[0]).replace(/(\.0+)+$/, '');
const trimQuad = v => (/^\d+\.\d+\.\d+\.0$/.test(v) ? v.slice(0, -2) : v);

/**
 * exe 版本：ProductVersion 优先，退 FileVersion；0.0.0.0 无效。
 * 两者数字核心相同且 FileVersion 带预发布标记时取 FileVersion（例 0.2.0.0 vs 0.2.0-rc.2），
 * 并去掉 Electron 自动补的第四段 .0，与人工报告口径一致。
 */
function pickExeVersion(productVersion, fileVersion) {
  const p = cleanFileVersion(productVersion), f = cleanFileVersion(fileVersion);
  if (!p) return f ? trimQuad(f) : null;
  if (f && /[-+]/.test(f) && verCore(f) === verCore(p)) return f;
  return trimQuad(p);
}

function sameVersion(a, b) {
  if (!a || !b) return null;
  const x = U.matchVersion(a) || a, y = U.matchVersion(b) || b;
  return lower(x) === lower(y);
}

function compareNumericVersion(a, b) {
  const pa = String(a || '').split(/[.-]/).map(n => parseInt(n, 10) || 0);
  const pb = String(b || '').split(/[.-]/).map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

// ---------- 安装登记 ----------

function safeRegex(pattern) {
  try { return new RegExp(pattern, 'i'); } catch { return null; }
}

function iconPath(icon) {
  const s = String(icon || '').trim().replace(/,\s*-?\d+$/, '').replace(/^"(.*)"$/, '$1').trim();
  return s || null;
}

/** 卸载项规范化：InstallLocation 去引号；为空时用 DisplayIcon 所在目录。 */
function normalizeUninstall(e) {
  const icon = iconPath(e.icon);
  let location = String(e.location || '').trim().replace(/^"(.*)"$/, '$1').trim();
  if (!location && icon && isAbsWin(icon)) location = W.dirname(icon);
  location = location ? trimDir(location) : null;
  return {
    hive: e.hive || null, name: String(e.name || ''), version: e.version ? String(e.version) : null,
    location, publisher: e.publisher ? String(e.publisher) : null,
    exePath: icon && /\.exe$/i.test(icon) ? icon : null,
  };
}

const stripTrailingVersion = n => String(n).replace(/\s+\(user\)$/i, '').replace(/\s+v?\d+(?:\.\d+)+\S*$/, '').trim();

/** 多条命中时：名称（去版本后缀）等于配置名的优先，否则取最短名称。 */
function matchUninstall(entries, pattern, preferName) {
  const re = safeRegex(pattern);
  if (!re) return { best: null, all: [] };
  const all = entries.filter(e => re.test(e.name));
  const hiveRank = h => ({ HKCU: 0, HKLM: 1, HKLM32: 2 }[h] ?? 3);
  const sorted = all.slice().sort((a, b) => {
    const ea = lower(stripTrailingVersion(a.name)) === lower(preferName) ? 0 : 1;
    const eb = lower(stripTrailingVersion(b.name)) === lower(preferName) ? 0 : 1;
    return ea - eb || stripTrailingVersion(a.name).length - stripTrailingVersion(b.name).length || hiveRank(a.hive) - hiveRank(b.hive);
  });
  return { best: sorted[0] || null, all: sorted };
}

/** 同名多份 Appx（不同版本）取最高版本。 */
function matchAppx(packages, pattern) {
  const re = safeRegex(pattern);
  if (!re) return null;
  const all = packages.filter(p => re.test(p.name));
  all.sort((a, b) => compareNumericVersion(b.version, a.version));
  return all[0] || null;
}

function parsePublisherDn(dn) {
  const s = String(dn || '');
  const m = s.match(/(?:^|,\s*)O=("([^"]*)"|[^,]*)/) || s.match(/(?:^|,\s*)CN=("([^"]*)"|[^,]*)/);
  if (!m) return s || null;
  return (m[2] != null ? m[2] : m[1]).trim() || null;
}

function parseAppxManifest(xml) {
  const s = String(xml || '');
  const exe = (s.match(/<Application\b[^>]*?\bExecutable="([^"]+)"/) || [])[1] || null;
  const pub = (s.match(/<PublisherDisplayName>([^<]*)<\/PublisherDisplayName>/) || [])[1] || null;
  return { executable: exe ? exe.replace(/\//g, '\\') : null, publisherDisplayName: pub ? pub.trim() : null };
}

function parsePort(serverJs) {
  const m = String(serverJs || '').match(/process\.env\.PORT\s*(?:\|\||\?\?)\s*['"]?(\d{2,5})/);
  const n = m ? Number(m[1]) : NaN;
  return n > 0 && n < 65536 ? n : null;
}

// ---------- 问题与状态 ----------

// 安装来源标签与分析层、报告共用一张表（web/shared/labels.js）
const { MANAGER_LABEL } = require('../../web/shared/labels.js');

function groupBy(list, keyFn) {
  const m = new Map();
  for (const x of list) { const k = keyFn(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); }
  return m;
}

/**
 * 由解析结果推出 issues 与 status（纯函数）。
 * a: { primaryRes, resolutions, version, exec: {attempted, ok, code, timedOut, error, versionFound, skipReason},
 *      installs, variantsByDir: Map(dirKey -> 完整路径[]), pkgDirMissing: Set(resolution.path) }
 * 新增两类 info issue：exec-skipped（没跑成的原因，含入口来源未验证）、wrapper-unreadable（包装器文本读不到）。
 * resolution.readState（native/unreadable/unparsed/parsed）由采集侧 enrich 填，只在内部用于给 issue，不进契约字段。
 */
function deriveIssues(a) {
  const issues = [];
  const live = a.resolutions.filter(r => r.kind !== 'disabled');
  const variants = r => (a.variantsByDir && a.variantsByDir.get(normKey(r.dir))) || [r.path];

  const broken = live.filter(r => r.kind === 'wrapper' && r.targetExists === false);
  for (const [, rs] of groupBy(broken, r => normKey(r.dir))) {
    const r0 = rs[0];
    const pkg = r0.packageName ? `，对应包 ${r0.packageName}${a.pkgDirMissing && a.pkgDirMissing.has(r0.path) ? ' 的目录也不存在' : ''}` : '';
    issues.push({
      code: 'broken-wrapper', severity: 'medium',
      detail: `包装器 ${rs.map(r => W.basename(r.path)).join('、')}（${r0.dir}）指向 ${r0.wrapperTarget}，目标文件不存在${pkg}`,
      paths: variants(r0),
    });
  }

  if (a.installs.length > 1) {
    const onPath = a.installs.filter(i => i.onPath);
    const versions = new Set(onPath.map(i => lower(i.version || '?')));
    const severe = onPath.length > 1 && (versions.size > 1 || versions.has('?'));
    issues.push({
      code: 'multiple-installs', severity: severe ? 'medium' : 'low',
      detail: `共 ${a.installs.length} 份安装：` + a.installs.map(i =>
        `${i.npmPrefix ? `npm（prefix ${i.npmPrefix}）` : (MANAGER_LABEL[i.manager] || i.manager)} ${i.version || '版本未知'}${i.packageName ? `（${i.packageName}）` : ''}${i.onPath ? '' : '，无 PATH 入口指向'}`).join('；'),
      paths: a.installs.map(i => i.root),
    });
  }

  if (a.primaryRes && a.version) {
    const primaryTarget = normKey(a.primaryRes.wrapperTarget || a.primaryRes.path);
    const shadow = live.filter(r => r !== a.primaryRes && r.packageVersion
      && normKey(r.wrapperTarget || r.path) !== primaryTarget && sameVersion(r.packageVersion, a.version) === false);
    if (shadow.length) {
      const otherShell = shadow.some(r => r.shells.length);
      issues.push({
        code: 'shadowed', severity: otherShell ? 'medium' : 'low',
        detail: `首选入口 ${a.primaryRes.path} 为 ${a.version}；被压住的入口版本不同：` +
          shadow.map(r => `${r.path}（${r.packageVersion}${r.shells.length ? `，在 ${r.shells.join('/')} 中为首选` : ''}）`).join('；'),
        paths: shadow.map(r => r.path),
      });
    }
  }

  const disabled = a.resolutions.filter(r => r.kind === 'disabled');
  for (const [, rs] of groupBy(disabled, r => normKey(r.dir))) {
    const suffix = [...new Set(rs.map(r => (W.basename(r.path).match(/\.(disabled-[^\\]*)$/i) || [])[1]).filter(Boolean))].join('、');
    const t = rs.find(r => r.wrapperTarget);
    issues.push({
      code: 'disabled-wrapper', severity: 'info',
      detail: `${rs[0].dir} 下的 ${rs.map(r => W.basename(r.path)).join('、')} 已改名停用（${suffix}），不再作为可执行入口` +
        (t ? `；原目标 ${t.wrapperTarget}${t.targetExists === false ? '（已不存在）' : ''}` : ''),
      paths: rs.map(r => r.path),
    });
  }

  const ex = a.exec || {};
  if (ex.attempted && !ex.ok) {
    const reason = ex.timedOut ? '超时' : ex.code !== 0 ? `退出码 ${ex.code}` : '输出中未找到版本号';
    const fallback = a.primaryRes && a.primaryRes.packageVersion;
    issues.push({
      code: 'version-query-failed', severity: fallback ? 'low' : 'medium',
      detail: `${a.primaryRes ? a.primaryRes.path : ''} --version 失败（${reason}${ex.error ? `：${String(ex.error).slice(0, 160)}` : ''}）；` +
        (fallback ? `已退回包元数据版本 ${fallback}` : '没有可退回的包元数据版本'),
      paths: a.primaryRes ? [a.primaryRes.path] : [],
    });
  }

  // 没执行成功要有原因可看：skipReason（无扩展名/被取消/坏包装/入口来源未验证）以前只产出不消费，
  // 读者只能对着 version:null + status:'ok' 猜。这里明确写成 info issue，状态仍按事实给。
  if (ex.attempted === false && ex.skipReason) {
    issues.push({
      code: 'exec-skipped', severity: 'info',
      detail: `未执行 --version：${ex.skipReason}${a.primaryRes ? `（首选入口 ${a.primaryRes.path}）` : ''}；` +
        (a.version ? `版本取自包元数据 ${a.version}` : '版本未知（不是「没有安装」）'),
      paths: a.primaryRes ? [a.primaryRes.path] : [],
    });
  }

  // 包装器文本根本读不到（权限/坏文件）时不能算「没有目标」，也不能算「未安装」：明确记为未能确认。
  const unreadable = live.filter(r => r.readState === 'unreadable');
  for (const [, rs] of groupBy(unreadable, r => normKey(r.dir))) {
    const r0 = rs[0];
    issues.push({
      code: 'wrapper-unreadable', severity: 'info',
      detail: `${rs.map(r => W.basename(r.path)).join('、')}（${r0.dir}）的包装器文本读不到` +
        `${r0.error ? `（${String(r0.error).slice(0, 80)}）` : ''}：目标未确认，既不算坏包装也不算已确认安装`,
      paths: rs.map(r => r.path),
    });
  }

  let status = 'ok';
  if (!a.primaryRes) status = 'missing';
  else if (a.primaryRes.kind === 'wrapper' && a.primaryRes.targetExists === false) status = 'broken';
  else if (ex.attempted && !ex.ok && !(a.primaryRes.packageVersion)) status = 'broken';
  return { issues, status };
}

// 包名白名单：packageName / npmPrefix 取自被安装包自己的 package.json（不受信内容），而 removeCommand 会以
// 「移除命令（仅参考）」展示给人复制执行。只放行 npm 合法包名字形，其余一律不给命令，不给人一条可能被动过的手串。
const PKG_NAME_RE = /^(@[a-z0-9.-]+\/)?[a-z0-9._-]{1,214}$/;
const SAFE_PREFIX_RE = /^[A-Za-z]:[\\/][^"<>|&^%\r\n]*$/;

function safePackageName(name) {
  if (typeof name !== 'string') return null;
  const s = name.trim();
  return PKG_NAME_RE.test(s) ? s : null;
}

function removeCommandFor(inst) {
  const name = safePackageName(inst && inst.packageName);
  if (!name) return null;
  // pnpm\bin\node_modules 是 npm 以 pnpm 管理的 node.exe 所在目录为 prefix 装进去的，pnpm remove -g 管不到。
  if (inst.npmPrefix) {
    if (typeof inst.npmPrefix !== 'string' || !SAFE_PREFIX_RE.test(inst.npmPrefix.trim())) return null;
    return `npm uninstall -g ${name} --prefix "${inst.npmPrefix.trim()}"`;
  }
  if (inst.manager === 'npm') return `npm uninstall -g ${name}`;
  if (inst.manager === 'pnpm') return `pnpm remove -g ${name}`;
  return null;
}

module.exports = {
  DEFAULT_PATHEXT, NATIVE_EXT, PARSABLE_EXT, MANAGER_LABEL,
  normKey, isAbsWin, splitPathValue, trimDir, buildPathDirs, parsePathext,
  classifyEntry, variantFiles, assignShells, sortResolutions,
  substitute, parseVars, extractCandidates, resolveCandidate, pickTarget, parseWrapperText,
  readText, statExists, resolveWrapper, pathHasReparse,
  packageNameFromPath, packageDirFromPath, findPackage,
  detectManager, inferProductName,
  extractVersion, pickExeVersion, sameVersion, compareNumericVersion,
  normalizeUninstall, matchUninstall, matchAppx, parsePublisherDn, parseAppxManifest, parsePort, iconPath,
  deriveIssues, removeCommandFor, safePackageName,
};
