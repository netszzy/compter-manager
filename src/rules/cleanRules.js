'use strict';
// 清理规则目录：字段与取值范围取自对 Mole 0.14.0 的静态逆向结论（19 字段 CleanRule schema，
// 枚举值经元数据 Constant 表证实），但规则内容是本项目自有的判断，不复制第三方应用的策展表。
// 详见 E:\cc\Mole\findings\01-清理规则与守卫.md。

const SECTIONS = ['Apps', 'SystemCaches', 'Logs', 'Developer', 'AITools', 'Browsers', 'DesignTools', 'Communication', 'Leftovers', 'RecycleBin'];
const ROOTS = ['LocalAppData', 'RoamingAppData', 'LocalLow', 'UserTemp', 'UserProfile', 'Windows', 'ProgramData', 'SystemDrive'];
const SAFETY = ['AutoClean', 'ReviewOnly'];
const EXTERNAL_ROOTS = ['None', 'ScoopCache', 'SteamShaderCache', 'ScoopOldVersion'];
const TRIMS = ['None', 'GoBuild'];

const F = (o = {}) => ({
  id: null, section: 'SystemCaches', label: null, root: 'LocalAppData', pattern: null, labelKey: null,
  owner: null, minAgeDays: null, blockingProcesses: null, safety: 'AutoClean', filePatterns: null,
  keepDirectories: null, ownerLock: null, requiresAdmin: false, externalRoot: 'None', trim: 'None',
  wholeChildren: false, keepChildren: null, quitTargetsAreOneApp: false, ...o,
});

// 只读判定用的目录。命名一律 `<owner>-<对象>`，与动作层 id 命名一致。
const RULES = [
  F({ id: 'user-temp', section: 'SystemCaches', label: '用户临时文件', root: 'UserTemp', minAgeDays: 7, keepDirectories: ['Low'] }),
  F({ id: 'chrome-cache', section: 'Browsers', label: 'Chrome 缓存', root: 'LocalAppData', pattern: 'Google\\Chrome\\User Data\\Default\\Cache', owner: 'Chrome', blockingProcesses: ['chrome'], minAgeDays: 7 }),
  F({ id: 'chrome-code-cache', section: 'Browsers', label: 'Chrome Code Cache', root: 'LocalAppData', pattern: 'Google\\Chrome\\User Data\\Default\\Code Cache', owner: 'Chrome', blockingProcesses: ['chrome'] }),
  F({ id: 'edge-cache', section: 'Browsers', label: 'Edge 缓存', root: 'LocalAppData', pattern: 'Microsoft\\Edge\\User Data\\Default\\Cache', owner: 'Edge', blockingProcesses: ['msedge'], minAgeDays: 7 }),
  F({ id: 'firefox-cache', section: 'Browsers', label: 'Firefox 缓存', root: 'LocalAppData', pattern: 'Mozilla\\Firefox\\Profiles\\*\\cache2', owner: 'Firefox', blockingProcesses: ['firefox'] }),
  F({ id: 'npm-cache', section: 'Developer', label: 'npm 缓存', root: 'LocalAppData', pattern: 'npm-cache', owner: 'npm', blockingProcesses: ['node'] }),
  F({ id: 'pnpm-store', section: 'Developer', label: 'pnpm 内容存储', root: 'LocalAppData', pattern: 'pnpm-store', owner: 'pnpm', safety: 'ReviewOnly', blockingProcesses: ['node', 'pnpm'] }),
  F({ id: 'pip-cache', section: 'Developer', label: 'pip 缓存', root: 'LocalAppData', pattern: 'pip\\Cache', owner: 'pip' }),
  F({ id: 'uv-cache', section: 'Developer', label: 'uv 缓存', root: 'LocalAppData', pattern: 'uv\\cache', owner: 'uv' }),
  F({ id: 'nuget-http-cache', section: 'Developer', label: 'NuGet HTTP 插件缓存', root: 'LocalAppData', pattern: 'NuGet\\Http Plugins', owner: 'NuGet' }),
  F({ id: 'vscode-cache', section: 'Developer', label: 'VS Code 缓存', root: 'RoamingAppData', pattern: 'Code\\Cache', owner: 'VS Code', blockingProcesses: ['Code'] }),
  F({ id: 'jetbrains-log', section: 'Logs', label: 'JetBrains IDE 日志', root: 'LocalAppData', pattern: 'JetBrains\\*\\log', owner: 'JetBrains IDE', filePatterns: ['*.log'], minAgeDays: 7 }),
  F({ id: 'ollama-log', section: 'AITools', label: 'Ollama 日志', root: 'LocalAppData', pattern: 'Ollama', owner: 'Ollama', filePatterns: ['*.log'], blockingProcesses: ['ollama'] }),
  F({ id: 'claude-cache', section: 'AITools', label: 'Claude Code 缓存', root: 'UserProfile', pattern: '.claude\\cache', owner: 'Claude Code' }),
  F({ id: 'codex-cache', section: 'AITools', label: 'Codex CLI 缓存', root: 'UserProfile', pattern: '.codex\\cache', owner: 'Codex', blockingProcesses: ['codex'] }),
  F({ id: 'wer-report-archive', section: 'SystemCaches', label: '系统错误报告存档', root: 'LocalAppData', pattern: 'Microsoft\\Windows\\WER\\ReportArchive', minAgeDays: 7 }),
  F({ id: 'crash-dumps', section: 'SystemCaches', label: '崩溃转储', root: 'LocalAppData', pattern: 'CrashDumps', minAgeDays: 7 }),
  F({ id: 'delivery-optimization', section: 'SystemCaches', label: '传递优化文件', root: 'Windows', pattern: 'SoftwareDistribution\\DeliveryOptimization', requiresAdmin: true, minAgeDays: 7, safety: 'ReviewOnly' }),
  F({ id: 'recycle-bin', section: 'RecycleBin', label: '回收站', root: 'UserProfile', safety: 'ReviewOnly' }),
];

const byId = new Map(RULES.map(r => [r.id, r]));

/** 校验目录自身的枚举与形态，返回问题列表（空数组 = 合格）。 */
function validate(list = RULES) {
  const issues = [];
  const seen = new Set();
  for (const r of list) {
    if (!r.id) issues.push({ rule: String(r.label), issue: '缺少 id' });
    if (seen.has(r.id)) issues.push({ rule: r.id, issue: 'id 重复' });
    seen.add(r.id);
    for (const [field, domain] of [['section', SECTIONS], ['root', ROOTS], ['safety', SAFETY], ['externalRoot', EXTERNAL_ROOTS], ['trim', TRIMS]]) {
      if (!domain.includes(r[field])) issues.push({ rule: r.id, issue: `${field} 取值非法：${r[field]}` });
    }
    if (r.pattern && /[<>|]/.test(r.pattern)) issues.push({ rule: r.id, issue: 'pattern 含非法字符' });
    if (r.pattern && /^(?:[A-Za-z]:)?[\\/]/.test(r.pattern)) issues.push({ rule: r.id, issue: 'pattern 必须是相对 root 的路径' });
    if (r.minAgeDays != null && !(Number.isInteger(r.minAgeDays) && r.minAgeDays >= 0)) issues.push({ rule: r.id, issue: 'minAgeDays 必须是非负整数或 null' });
    for (const arr of ['blockingProcesses', 'filePatterns', 'keepDirectories', 'keepChildren']) {
      if (r[arr] != null && !Array.isArray(r[arr])) issues.push({ rule: r.id, issue: `${arr} 必须是数组或 null` });
    }
    if (r.requiresAdmin && r.safety === 'AutoClean') issues.push({ rule: r.id, issue: '需提权的规则必须 ReviewOnly' });
  }
  return issues;
}

module.exports = { SECTIONS, ROOTS, SAFETY, EXTERNAL_ROOTS, TRIMS, RULES, byId, validate, F };
