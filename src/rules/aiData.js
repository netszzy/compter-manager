'use strict';
// 只读 AI 数据治理规则层：工具数据根、版本根、路径形状、拒绝条件与会话留存口径。
// 语义取自 E:\cc\Mole 的 findings/06-AI数据治理.md 与 findings/04 §9（Mole 0.14.0 静态逆向）。
// 本层只做"这是什么 / 这条路径能不能算 AI 数据"的纯函数判定：不碰磁盘、不提权、不读会话内容。
// 与本项目的既有边界一致：会话只按文件时间与大小统计，不解析 JSONL、不打开 SQLite。

const path = require('path');
const PG = require('./pathguard');

// 工具数据根（Mole AI 表里 21 个 presence root 的路径事实；Measured 只影响对方是否默认计量）。
// 这里只记录"工具把数据放在哪"，不复制对方 232 行清理规则或带厂商工单号的表。
const TOOL_ROOTS = [
  { id: 'codex-home', tool: 'Codex', base: 'userProfile', rel: '.codex', measured: false, role: 'session' },
  { id: 'codex-package', tool: 'Codex', base: 'localAppData', rel: 'Packages\\OpenAI.Codex_2p2nqsd0c76g0', measured: false, role: 'package' },
  { id: 'claude-code-home', tool: 'Claude Code', base: 'userProfile', rel: '.claude', measured: false, role: 'session' },
  { id: 'claude-code-share', tool: 'Claude Code', base: 'userProfile', rel: '.local\\share\\claude', measured: false, role: 'runtime' },
  { id: 'claude-desktop', tool: 'Claude', base: 'roamingAppData', rel: 'Claude', measured: true, role: 'app' },
  { id: 'cursor-home', tool: 'Cursor', base: 'userProfile', rel: '.cursor', measured: true, role: 'session' },
  { id: 'cursor-appdata', tool: 'Cursor', base: 'roamingAppData', rel: 'Cursor', measured: true, role: 'app' },
  { id: 'chatgpt-desktop', tool: 'ChatGPT', base: 'localAppData', rel: 'Packages\\OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0', measured: true, role: 'package' },
  { id: 'gemini-home', tool: 'Gemini CLI', base: 'userProfile', rel: '.gemini', measured: true, role: 'session' },
  { id: 'antigravity-appdata', tool: 'Antigravity', base: 'roamingAppData', rel: 'Antigravity', measured: true, role: 'app' },
  { id: 'copilot-home', tool: 'GitHub Copilot CLI', base: 'userProfile', rel: '.copilot', measured: false, role: 'session' },
  { id: 'copilot-local', tool: 'GitHub Copilot CLI', base: 'localAppData', rel: 'copilot', measured: false, role: 'session' },
  { id: 'ollama-home', tool: 'Ollama', base: 'userProfile', rel: '.ollama', measured: true, role: 'models' },
  { id: 'opencode-share', tool: 'opencode', base: 'userProfile', rel: '.local\\share\\opencode', measured: false, role: 'session' },
  { id: 'devin-cli', tool: 'Devin', base: 'localAppData', rel: 'devin', measured: false, role: 'runtime' },
  { id: 'lmstudio-home', tool: 'LM Studio', base: 'userProfile', rel: '.lmstudio', measured: true, role: 'models' },
  { id: 'lmstudio-appdata', tool: 'LM Studio', base: 'roamingAppData', rel: 'LM Studio', measured: true, role: 'app' },
  { id: 'kimi-webbridge', tool: 'Kimi', base: 'userProfile', rel: '.kimi-webbridge', measured: true, role: 'session' },
  { id: 'kimi-work', tool: 'Kimi', base: 'userProfile', rel: '.kimi-work', measured: true, role: 'session' },
  { id: 'codebuddy-home', tool: 'CodeBuddy', base: 'userProfile', rel: '.codebuddy', measured: true, role: 'session' },
  { id: 'workbuddy-home', tool: 'WorkBuddy', base: 'userProfile', rel: '.workbuddy', measured: true, role: 'session' },
];

// 5 个版本根（Mole AIOldVersions..cctor）。pin 语义：
//   current-link      读 <root>\current 的链接目标（Codex）
//   launcher-identity 看启动器载荷（Claude Code / Devin），本工具不做 PE 版本读取，因此只能标"未验证"
//   launcher-script   读 .ps1 启动脚本里的 versions\<name> 引用（Cursor Agent）
const VERSION_ROOTS = [
  {
    id: 'codex-standalone', tool: 'Codex', root: { base: 'userProfile', rel: '.codex\\packages\\standalone\\releases' },
    pin: { kind: 'current-link', path: { base: 'userProfile', rel: '.codex\\packages\\standalone\\current' } },
    visibleBin: { base: 'localAppData', rel: 'Programs\\OpenAI\\Codex\\bin' },
    pathEntriesPin: true, payloadName: null,
  },
  {
    id: 'codex-app-server', tool: 'Codex', root: { base: 'userProfile', rel: '.codex\\packages\\app-server-daemon\\releases' },
    pin: { kind: 'current-link', path: { base: 'userProfile', rel: '.codex\\packages\\app-server-daemon\\current' } },
    visibleBin: null, pathEntriesPin: false, payloadName: null,
  },
  {
    id: 'claude-code', tool: 'Claude Code', root: { base: 'userProfile', rel: '.local\\share\\claude\\versions' },
    pin: { kind: 'launcher-identity', path: { base: 'userProfile', rel: '.local\\bin\\claude.exe' } },
    visibleBin: null, pathEntriesPin: false, payloadName: 'claude.exe',
  },
  {
    id: 'devin', tool: 'Devin', root: { base: 'localAppData', rel: 'devin\\cli\\_versions' },
    pin: { kind: 'launcher-identity', path: { base: 'localAppData', rel: 'devin\\cli\\bin\\devin.exe' } },
    visibleBin: null, pathEntriesPin: false, payloadName: 'devin.exe',
  },
  {
    id: 'cursor-agent', tool: 'Cursor Agent', root: { base: 'localAppData', rel: 'cursor-agent\\versions' },
    pin: { kind: 'launcher-script', path: { base: 'localAppData', rel: 'cursor-agent\\cursor-agent.ps1' } },
    visibleBin: null, pathEntriesPin: false, payloadName: null,
  },
];

// Mole 的 17 个瞬态扩展名（IsVersionPayloadFileName）。
const TRANSIENT_EXT = new Set(['.tmp', '.partial', '.download', '.crdownload', '.part', '.sha256', '.sha512',
  '.txt', '.log', '.json', '.sig', '.asc', '.bak', '.old', '.backup', '.orig', '.save']);

// Mole AIRetention.Choices = [15,30,90,120]；DefaultFor(Codex)=120，其他=90。
const RETENTION_CHOICES = [15, 30, 90, 120];
const RETENTION_DEFAULTS = { codex: 120, claude: 90, opencode: 90, default: 90 };

const SHAPE = {
  codexRollout: 'Codex 会话 rollout',
  codexVisualization: 'Codex 会话可视化',
  claudeTranscript: 'Claude 会话记录',
  claudeCompanion: 'Claude 会话配套文件',
  sessionDatabase: '会话数据库',
  worktree: 'Agent Worktree',
  ollamaManifest: 'Ollama 模型清单',
  versionEntry: '工具版本目录',
  cacheRule: '缓存规则命中',
};

const lower = s => String(s == null ? '' : s).toLowerCase();
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const baseOf = p => String(p || '').split(/[\\/]/).filter(Boolean).pop() || '';
const extOf = p => { const b = baseOf(p); const i = b.lastIndexOf('.'); return i > 0 ? b.slice(i).toLowerCase() : ''; };
const rootOf = p => { const m = /^([a-z]:\\)/i.exec(String(p || '')); return m ? m[1] : null; };

function foldersOf(env = process.env) {
  return PG.knownFolders(env);
}

function basePath(base, env = process.env) {
  // 这里保留环境变量里的原始大小写：knownFolders() 的值经过 U.norm 会统一小写，适合比较，
  // 但直接拿来展示会把 C:\Users\... 变成 c:\users\...。判定仍走 normPath()，不受影响。
  const get = n => {
    const k = Object.keys(env || {}).find(x => x.toLowerCase() === n.toLowerCase());
    return k && env[k] ? path.win32.normalize(String(env[k])) : null;
  };
  const home = get('userprofile')
    || (env === process.env && require('os').homedir ? path.win32.normalize(require('os').homedir()) : null);
  return {
    userProfile: home,
    localAppData: get('localappdata') || (home ? path.win32.join(home, 'AppData', 'Local') : null),
    roamingAppData: get('appdata') || (home ? path.win32.join(home, 'AppData', 'Roaming') : null),
    localLow: get('locallow') || (home ? path.win32.join(home, 'AppData', 'LocalLow') : null),
    userTemp: get('temp') || (home ? path.win32.join(home, 'AppData', 'Local', 'Temp') : null),
    windows: get('systemroot') || get('windir'),
    programData: get('programdata'),
    systemDrive: home ? home.slice(0, 3) : null,
  }[base] || null;
}

/** root/base 描述 → 绝对路径；基准目录未知时返回 null（不猜）。 */
function resolveRoot(desc, env = process.env) {
  if (!desc || !desc.base || !desc.rel) return null;
  // rel 是我们自己的静态表；仍显式拒绝 ..，避免以后从配置读取时把根拼出用户目录。
  if (String(desc.rel).split(/[\\/]+/).includes('..')) return null;
  const b = basePath(desc.base, env);
  if (!b) return null;
  const p = path.win32.join(b, desc.rel);
  return PG.normalizePath(p).ok ? p : null;
}

function normPath(p) {
  // junction/symlink 目标在 Windows 上可能带 \\?\ 前缀；PathGuard 只认盘符绝对路径，先去掉。
  const raw = String(p == null ? '' : p).replace(/^\\\\\?\\/, '');
  const n = PG.normalizePath(raw);
  return n.ok ? n.path : null;
}

function isUnder(child, parent) {
  const c = normPath(child), p = normPath(parent);
  if (!c || !p) return false;
  return c === p || c.startsWith(p + '\\');
}

function hasSegment(p, seg) {
  const n = normPath(p);
  return !!n && n.split('\\').includes(String(seg).toLowerCase());
}

function exactContainerRoots(env = process.env) {
  const f = foldersOf(env);
  const h = f.userProfile;
  const sub = rel => (h ? PG.normalizePath(path.win32.join(h, rel)).path : null);
  return [
    h, f.localAppData, f.roamingAppData, f.localLow, f.userTemp, f.desktop, f.documents,
    sub('AppData'), sub('Downloads'), sub('.local'), sub('.local\\share'), sub('.local\\state'),
    sub('.local\\bin'), sub('.config'), sub('.cache'), sub('.claude'), sub('.claude\\projects'),
    sub('.codex'), sub('.codex\\sessions'), sub('.codex\\archived_sessions'), sub('.ollama\\models'),
    sub('npm'), sub('npm\\node_modules'), sub('Programs'),
  ].filter(Boolean);
}

/** Mole AIPathPolicy.IsDenied 的只读版：容器根本身、用户目录之外、密钥存储、skills/WindowsApps、特殊文件。 */
function isDenied(target, env = process.env) {
  const n = normPath(target);
  if (!n) return { denied: true, code: 'unsupported path form', reason: '路径形态无法解析' };
  const f = foldersOf(env);
  if (!f.userProfile || !isUnder(n, f.userProfile)) {
    return { denied: true, code: 'outside user profile', reason: '不在当前用户目录之下' };
  }
  if (exactContainerRoots(env).includes(n)) {
    return { denied: true, code: 'container root', reason: '这是容器根本身，不是某个 AI 数据项' };
  }
  if (PG.isSecretStore(n)) {
    return { denied: true, code: 'secret store', reason: '命中密钥/凭据存储目录' };
  }
  if (hasSegment(n, 'skills') || hasSegment(n, 'dev') || hasSegment(n, 'windowsapps')) {
    return { denied: true, code: 'never an AI target', reason: 'skills / dev / WindowsApps 不是 AI 清理目标' };
  }
  const s = n.slice(f.userProfile.length).replace(/^\\/, '');
  const ls = s.toLowerCase();
  if (ls === '.claude.json' || ls === '.claude\\history.jsonl') {
    return { denied: true, code: 'never an AI target', reason: '会话索引/历史文件不当作可清目标' };
  }
  if (/^\.claude\\projects\\[^\\]+\\memory(?:\\|$)/i.test(s)) {
    return { denied: true, code: 'never an AI target', reason: 'Claude 项目 memory 目录不当作可清目标' };
  }
  return { denied: false, code: null, reason: null };
}

function underCodexSessions(p, env) {
  const f = foldersOf(env);
  if (!f.userProfile) return false;
  return isUnder(p, path.win32.join(f.userProfile, '.codex', 'sessions'))
    || isUnder(p, path.win32.join(f.userProfile, '.codex', 'archived_sessions'));
}

/** 路径形状判定（Mole AIPathPolicy 的 IsClaudeTranscript/IsCodexRollout/... 只读移植）。 */
function shapeOf(target, env = process.env) {
  const n = normPath(target);
  if (!n) return null;
  const f = foldersOf(env);
  if (!f.userProfile) return null;
  const base = f.userProfile;
  const name = baseOf(n);
  const ln = lower(n);
  const under = rel => isUnder(n, path.win32.join(base, rel));

  if (underCodexSessions(n, env) && /^rollout-.*\.jsonl$/i.test(name)) return 'codexRollout';
  if (under('.codex\\visualizations')) return 'codexVisualization';
  if (under('.codex\\worktrees') || under('.claude\\worktrees')) return 'worktree';
  if (under('.claude\\projects') && /\.jsonl$/i.test(name) && !hasSegment(n, 'memory')) return 'claudeTranscript';
  if (under('.claude\\file-history') || under('.claude\\session-env')) return 'claudeCompanion';
  if (under('.claude\\projects') && !/\.jsonl$/i.test(name)) return 'claudeCompanion';
  if (under('.ollama\\models\\manifests')) return 'ollamaManifest';
  if (under('.local\\share\\opencode') && /^opencode\.db(?:-wal|-shm)?$/i.test(name)) return 'sessionDatabase';
  return null;
}

// Mole AIPathPolicy.MatchesShape 的 Kind → 谓词映射；只覆盖本工具会用到的形状。
const SHAPE_BY_KIND = {
  'codex-rollout': 'codexRollout',
  'codex-visualization': 'codexVisualization',
  'claude-transcript': 'claudeTranscript',
  'claude-companion': 'claudeCompanion',
  'session-database': 'sessionDatabase',
  worktree: 'worktree',
  'ollama-manifest': 'ollamaManifest',
};

/**
 * 与 Mole AIPathPolicy.Accepts 同序的只读判定：规范化 → 缓存规则 → 拒绝表 → 形状 → 重定向 →
 * 固定盘 → 云同步根 → 云占位 → 允许。未知事实（null/undefined）不拒绝，但也不当作"已验证"。
 * @returns {{allow:boolean, code:string|null, reason:string|null, kind:string|null}}
 */
function accepts(target, opts = {}) {
  const env = opts.env || process.env;
  const n = normPath(target);
  if (!n) return { allow: false, code: 'unsupported path form', reason: '路径形态无法解析', kind: null };
  const kind = opts.kind || null;
  if (kind === 'cache-rule') {
    const v = PG.validateCachePath(n, opts.folders || foldersOf(env));
    return { allow: !!v.allowed, code: v.code || null, reason: v.reason || null, kind };
  }
  const den = isDenied(n, env);
  if (den.denied) return { allow: false, code: den.code, reason: den.reason, kind };
  const want = SHAPE_BY_KIND[kind] || (kind ? kind : null);
  const shape = shapeOf(n, env);
  if (!shape || (want && shape !== want)) {
    return { allow: false, code: 'not an AI shape', reason: `不是 ${SHAPE[want] || 'AI 数据'} 的路径形状`, kind };
  }
  if (opts.isRedirected === true) return { allow: false, code: 'redirected', reason: '路径经过 reparse/junction 重定向', kind };
  if (opts.driveKind != null && !['fixed-internal', 'fixed-hotplug', 1, 2].includes(opts.driveKind)) {
    return { allow: false, code: 'not a local fixed drive', reason: '不是本地固定磁盘', kind };
  }
  if (Array.isArray(opts.syncRoots) && opts.syncRoots.some(r => r && (isUnder(n, r) || isUnder(r, n)))) {
    return { allow: false, code: 'cloud sync root', reason: '落在云同步根内', kind };
  }
  // 云占位：显式 true 才是"确认是占位"；未知（没有值）不拒绝，也不当作已验证。
  // Mole 的 IsCloudPlaceholder 是三态辅助，逆向记录只有"返回 false → 拒绝"一句，语义容易读反；
  // 这里改用显式命名 cloudPlaceholder=true 表示确认是占位，避免把"已验证在本机"误判成占位。
  if (opts.cloudPlaceholder === true) {
    return { allow: false, code: 'cloud placeholder', reason: '路径是云占位文件，不在本机', kind };
  }
  return { allow: true, code: 'ok', reason: null, kind };
}

/** 版本目录名候选：非空、首字符不是 `.`、不等于 current（Mole IsCandidateName）。 */
function isVersionCandidate(name) {
  const s = String(name == null ? '' : name);
  return !!s && !s.startsWith('.') && lower(s) !== 'current';
}

/** 版本号形态：Mole 用 \d+\.\d+。 */
function hasVersionNumber(name) {
  return /\d+\.\d+/.test(String(name == null ? '' : name));
}

/** 版本载荷文件名：候选名 + 版本号 + 扩展名不在 17 个瞬态扩展名内（Mole IsVersionPayloadFileName）。 */
function isVersionPayloadName(name) {
  const s = String(name == null ? '' : name);
  if (!isVersionCandidate(s) || !hasVersionNumber(s)) return false;
  const ext = extOf(s);
  return !ext || !TRANSIENT_EXT.has(ext);
}

function parseVersionName(name) {
  const m = String(name == null ? '' : name).match(/^v?(\d+(?:\.\d+)*)(?:-((?:alpha|beta|rc|pre|preview)[0-9A-Za-z.]*))?(?:-|$)/i);
  if (!m) return null;
  return { nums: m[1].split('.').map(Number), pre: m[2] || null };
}

function comparePre(a, b) {
  const pa = a.split('.'), pb = b.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] == null) return -1;
    if (pb[i] == null) return 1;
    const na = /^\d+$/.test(pa[i]), nb = /^\d+$/.test(pb[i]);
    if (na && nb) { const d = Number(pa[i]) - Number(pb[i]); if (d) return d; continue; }
    if (na !== nb) return na ? -1 : 1;
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

/** 版本目录排序：数字段逐段比较，预发布低于正式版；不认识的格式排后（不参与旧版本判定）。 */
function compareVersionNames(a, b) {
  const va = parseVersionName(a), vb = parseVersionName(b);
  if (!va || !vb) return va ? 1 : vb ? -1 : String(a).localeCompare(String(b));
  for (let i = 0; i < Math.max(va.nums.length, vb.nums.length); i++) {
    const d = (va.nums[i] || 0) - (vb.nums[i] || 0);
    if (d) return d;
  }
  if (va.pre && !vb.pre) return -1;
  if (!va.pre && vb.pre) return 1;
  if (va.pre && vb.pre) return comparePre(va.pre, vb.pre);
  return 0;
}

/**
 * 保留：current、current 之前最近的 keep-1 个版本、比 current 新的版本、无法解析版本号的目录。
 * 与 space.planKeep 同口径；current 未知或不在列表时保留最新 keep 个，但仍不把 isCurrent 伪造出来。
 */
function planKeep(names, currentName, keepCount) {
  const list = [...new Set(names.map(String).filter(isVersionCandidate))].sort(compareVersionNames);
  const keepN = Math.max(1, Number(keepCount) || 2);
  const curIdx = currentName ? list.findIndex(n => lower(n) === lower(currentName)) : -1;
  return list.map((name, i) => {
    let keep;
    if (!parseVersionName(name)) keep = true;
    else if (curIdx >= 0) keep = i >= curIdx - (keepN - 1);
    else keep = i >= list.length - keepN;
    return { name, isCurrent: i === curIdx, keep };
  });
}

/**
 * 从启动脚本里取版本引用（Mole 的 versions[\\/]+([A-Za-z0-9][A-Za-z0-9._-]*)）。
 * 只读文本正则，不执行脚本。
 */
function parseLauncherScript(text) {
  const out = [];
  const re = /versions[\\/]+([A-Za-z0-9][A-Za-z0-9._-]*)/gi;
  let m;
  while ((m = re.exec(String(text == null ? '' : text))) !== null) out.push(m[1]);
  return [...new Set(out)];
}

/** 会话留存天数：config.ai.retentionDays 优先，未知工具回退 90 天；非法值回退默认。 */
function retentionFor(tool, config = {}) {
  const key = lower(tool);
  const cfg = config && config.ai && config.ai.retentionDays && typeof config.ai.retentionDays === 'object'
    ? config.ai.retentionDays : {};
  const pick = v => (isNum(v) && v > 0 ? v : null);
  return pick(cfg[key]) || pick(cfg.default) || RETENTION_DEFAULTS[key] || RETENTION_DEFAULTS.default;
}

/** 文件 mtime 距 now 的天数；时间非法返回 null（未知不是 0）。 */
function ageDays(mtimeMs, nowMs = Date.now()) {
  return isNum(mtimeMs) && isNum(nowMs) ? Math.max(0, (nowMs - mtimeMs) / 86400000) : null;
}

function isStale(mtimeMs, retentionDays, nowMs = Date.now()) {
  const d = ageDays(mtimeMs, nowMs);
  return d != null && isNum(retentionDays) && d > retentionDays;
}

/** 读回的服务路径必须落在版本根之下，防止把 `..\..` 之类的链接目标当成版本。 */
function versionNameFromPath(target, rootPath) {
  const n = normPath(target), r = normPath(rootPath);
  if (!n || !r || !isUnder(n, r)) return null;
  const rest = n.slice(r.length).replace(/^\\/, '');
  return rest && !rest.includes('\\') ? rest : null;
}

module.exports = {
  TOOL_ROOTS, VERSION_ROOTS, RETENTION_CHOICES, RETENTION_DEFAULTS, TRANSIENT_EXT, SHAPE, SHAPE_BY_KIND,
  foldersOf, basePath, resolveRoot, normPath, isUnder, isDenied, exactContainerRoots, shapeOf, accepts,
  isVersionCandidate, hasVersionNumber, isVersionPayloadName, parseVersionName, compareVersionNames, planKeep,
  parseLauncherScript, retentionFor, ageDays, isStale, versionNameFromPath,
};
