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
// blockingProcesses 写无扩展名基名即可（比较两侧都走 util.procBase 归一）；写 'chrome.exe' 也匹配。
// 回收站不在本目录里：ROOTS 八个取值没有一个指向"卷根"，$Recycle.Bin 必须按卷枚举，
// 从 UserProfile 展开只会得到 C:\Users\<u>\$Recycle.Bin 这种不存在的位置，守卫恒拒（等于永久 blocked 的假规则）。
// 回收站的正确落点是动作层 + pathguard 的 recycle 种类（要求 $Recycle.Bin\<SID>\$R/$I 顶层配对形态）。
const RULES = [
  F({ id: 'user-temp', section: 'SystemCaches', label: '用户临时文件', root: 'UserTemp', minAgeDays: 7, keepDirectories: ['Low'] }),
  F({ id: 'chrome-cache', section: 'Browsers', label: 'Chrome 缓存', root: 'LocalAppData', pattern: 'Google\\Chrome\\User Data\\Default\\Cache', owner: 'Chrome', blockingProcesses: ['chrome'], minAgeDays: 7 }),
  F({ id: 'chrome-code-cache', section: 'Browsers', label: 'Chrome Code Cache', root: 'LocalAppData', pattern: 'Google\\Chrome\\User Data\\Default\\Code Cache', owner: 'Chrome', blockingProcesses: ['chrome'] }),
  F({ id: 'edge-cache', section: 'Browsers', label: 'Edge 缓存', root: 'LocalAppData', pattern: 'Microsoft\\Edge\\User Data\\Default\\Cache', owner: 'Edge', blockingProcesses: ['msedge'], minAgeDays: 7 }),
  F({ id: 'firefox-cache', section: 'Browsers', label: 'Firefox 缓存', root: 'LocalAppData', pattern: 'Mozilla\\Firefox\\Profiles\\*\\cache2', owner: 'Firefox', blockingProcesses: ['firefox'] }),
  // 只到 _cacache：config.spaceTargets 的契约是 _cacache=A（可由 npm cache clean 处理）、_npx=B（不宜与内容缓存一起盲删）。
  F({ id: 'npm-cache', section: 'Developer', label: 'npm 内容缓存 _cacache', root: 'LocalAppData', pattern: 'npm-cache\\_cacache', owner: 'npm', blockingProcesses: ['node'] }),
  // 真实 store 是 %LOCALAPPDATA%\pnpm\store（E 盘的 E:\.pnpm-store 由 spaceTargets 覆盖，ROOTS 里没有卷根可用）。
  F({ id: 'pnpm-store', section: 'Developer', label: 'pnpm 内容存储', root: 'LocalAppData', pattern: 'pnpm\\store', owner: 'pnpm', safety: 'ReviewOnly', blockingProcesses: ['node', 'pnpm'] }),
  F({ id: 'pip-cache', section: 'Developer', label: 'pip 缓存', root: 'LocalAppData', pattern: 'pip\\Cache', owner: 'pip' }),
  F({ id: 'uv-cache', section: 'Developer', label: 'uv 缓存', root: 'LocalAppData', pattern: 'uv\\cache', owner: 'uv' }),
  F({ id: 'go-build', section: 'Developer', label: 'Go 构建缓存', root: 'LocalAppData', pattern: 'go-build', owner: 'Go', blockingProcesses: ['go'], safety: 'ReviewOnly', trim: 'GoBuild' }),
  F({ id: 'nuget-http-cache', section: 'Developer', label: 'NuGet HTTP 插件缓存', root: 'LocalAppData', pattern: 'NuGet\\Http Plugins', owner: 'NuGet' }),
  F({ id: 'vscode-cache', section: 'Developer', label: 'VS Code 缓存', root: 'RoamingAppData', pattern: 'Code\\Cache', owner: 'VS Code', blockingProcesses: ['Code'] }),
  F({ id: 'jetbrains-log', section: 'Logs', label: 'JetBrains IDE 日志', root: 'LocalAppData', pattern: 'JetBrains\\*\\log', owner: 'JetBrains IDE', filePatterns: ['*.log'], minAgeDays: 7 }),
  F({ id: 'ollama-log', section: 'AITools', label: 'Ollama 日志', root: 'LocalAppData', pattern: 'Ollama', owner: 'Ollama', filePatterns: ['*.log'], blockingProcesses: ['ollama'] }),
  F({ id: 'claude-cache', section: 'AITools', label: 'Claude Code 缓存', root: 'UserProfile', pattern: '.claude\\cache', owner: 'Claude Code' }),
  F({ id: 'codex-cache', section: 'AITools', label: 'Codex CLI 缓存', root: 'UserProfile', pattern: '.codex\\cache', owner: 'Codex', blockingProcesses: ['codex'] }),
  F({ id: 'wer-report-archive', section: 'SystemCaches', label: '系统错误报告存档', root: 'LocalAppData', pattern: 'Microsoft\\Windows\\WER\\ReportArchive', minAgeDays: 7 }),
  F({ id: 'crash-dumps', section: 'SystemCaches', label: '崩溃转储', root: 'LocalAppData', pattern: 'CrashDumps', minAgeDays: 7 }),
  F({ id: 'delivery-optimization', section: 'SystemCaches', label: '传递优化文件', root: 'Windows', pattern: 'SoftwareDistribution\\DeliveryOptimization', requiresAdmin: true, minAgeDays: 7, safety: 'ReviewOnly' }),
];

const byId = new Map(RULES.map(r => [r.id, r]));

/** 通配语法（唯一实现；assess 的目录展开与文件匹配都复用这里，避免两处语义分叉）：
 *  `*` 匹配任意长度、`?` 匹配单字符，其余正则元字符按字面转义。 */
function wildcardRe(glob) {
  return new RegExp('^' + String(glob)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.') + '$', 'i');
}

/** 校验目录自身的枚举与形态，返回问题列表（空数组 = 合格）。 */
function validate(list = RULES) {
  const issues = [];
  const seen = new Set();
  // 通配自检：不含 * / ? 的片段必须能原样匹配自己。转义漏了任何正则元字符（例如把 ? 当量词），
  // 这条就会红，逼着语法只有一份定义。
  const checkGlob = (rule, field, g) => {
    let re = null;
    try { re = wildcardRe(g); } catch (e) { issues.push({ rule, issue: `${field} 无法编译为通配正则：${g}` }); return; }
    if (!re.test(g)) issues.push({ rule, issue: `${field} 的通配语法不自洽（${g} 匹配不到自己）：只有 * 与 ? 是通配符` });
  };
  for (const r of list) {
    if (!r.id) issues.push({ rule: String(r.label), issue: '缺少 id' });
    if (seen.has(r.id)) issues.push({ rule: r.id, issue: 'id 重复' });
    seen.add(r.id);
    for (const [field, domain] of [['section', SECTIONS], ['root', ROOTS], ['safety', SAFETY], ['externalRoot', EXTERNAL_ROOTS], ['trim', TRIMS]]) {
      if (!domain.includes(r[field])) issues.push({ rule: r.id, issue: `${field} 取值非法：${r[field]}` });
    }
    if (r.pattern && /[<>|]/.test(r.pattern)) issues.push({ rule: r.id, issue: 'pattern 含非法字符' });
    if (r.pattern && /^(?:[A-Za-z]:)?[\\/]/.test(r.pattern)) issues.push({ rule: r.id, issue: 'pattern 必须是相对 root 的路径' });
    if (r.pattern) for (const seg of String(r.pattern).split('\\').filter(Boolean)) checkGlob(r.id, 'pattern', seg);
    if (r.minAgeDays != null && !(Number.isInteger(r.minAgeDays) && r.minAgeDays >= 0)) issues.push({ rule: r.id, issue: 'minAgeDays 必须是非负整数或 null' });
    for (const arr of ['blockingProcesses', 'filePatterns', 'keepDirectories', 'keepChildren']) {
      if (r[arr] != null && !Array.isArray(r[arr])) issues.push({ rule: r.id, issue: `${arr} 必须是数组或 null` });
    }
    if (r.requiresAdmin && r.safety === 'AutoClean') issues.push({ rule: r.id, issue: '需提权的规则必须 ReviewOnly' });
    // 进程占用声明必须是"单个进程名"：带路径分隔符的名字经 procBase 归一后必然对不上，等于永不生效。
    for (const p of Array.isArray(r.blockingProcesses) ? r.blockingProcesses : []) {
      if (typeof p !== 'string' || !p.trim()) issues.push({ rule: r.id, issue: 'blockingProcesses 必须是非空字符串' });
      else if (/[\\/]/.test(p)) issues.push({ rule: r.id, issue: `blockingProcesses 不能带路径（${p}）：比较前会取 basename` });
    }
    for (const g of Array.isArray(r.filePatterns) ? r.filePatterns : []) checkGlob(r.id, 'filePatterns', g);
    // keepDirectories 是精确名字比较（不走通配），写错成通配会静默不生效。
    for (const k of Array.isArray(r.keepDirectories) ? r.keepDirectories : []) {
      if (/[*?]/.test(String(k))) issues.push({ rule: r.id, issue: `keepDirectories 只按名字精确匹配，不支持通配（${k}）` });
    }
    // 形态自检：pattern 为空会把整个 root 当候选。缓存根下靠 minAgeDays/filePatterns 收成子集才成立，
    // 否则容器不可删（pathguard 的 cacheContainer）；用户目录根下则一律被 leftover 拒绝，等于永不生效的规则。
    if (!r.pattern) {
      if (r.root === 'UserProfile') issues.push({ rule: r.id, issue: 'root=UserProfile 且 pattern 为空会把整个用户目录当候选，守卫必拒；请给出具体子路径' });
      if (['LocalAppData', 'RoamingAppData', 'LocalLow', 'UserTemp'].includes(r.root)
        && r.minAgeDays == null && !(r.filePatterns && r.filePatterns.length) && !(r.keepDirectories && r.keepDirectories.length)) {
        issues.push({ rule: r.id, issue: '缓存根且无过滤条件＝整容器处置，用户临时目录本身不可整体删（cacheContainer 口径）；请给出子路径或过滤条件' });
      }
    }
  }
  return issues;
}

module.exports = { SECTIONS, ROOTS, SAFETY, EXTERNAL_ROOTS, TRIMS, RULES, byId, validate, F, wildcardRe };
