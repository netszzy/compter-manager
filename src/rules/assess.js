'use strict';
// 只读评估：给定规则与机器现状，判断"能不能清、清哪些、大概多少"。
// 不删除、不写盘、不提权；命中守卫/占用/年龄/权限任一条件即降级状态并给出中文原因。
// fs 注入以便测试；默认用 fs.promises。未知一律记为限制，绝不记成 0。

const fsp = require('fs').promises;
const path = require('path');
const U = require('../util');
const PG = require('./pathguard');
const { RULES, wildcardRe } = require('./cleanRules');

// 进程名归一：采集侧给的是 Win32_Process.Name（本机实测 'codex.exe'、'Qoder CN.exe' 这类带扩展名、
// 带空格的名字），规则侧声明的是无后缀基名（'chrome'、'Code'）。两侧必须先归一再比，
// 否则 blockingProcesses 永不命中——正在运行的程序会被判成"没被占用，可以清"。
// procBase 由 src/util.js 导出；这里保留同语义兜底，绝不因为归一函数缺席就让占用判定静默失效。
const procBaseFallback = name => String(name || '').split(/[\\/]/).pop().replace(/\.(exe|cmd|bat|com)$/i, '').toLowerCase();
const procBase = typeof U.procBase === 'function' ? U.procBase : procBaseFallback;

/** 限制去重：按 code 聚合，只保留少量示例，避免上百条同义行淹没报告。 */
function pushLimit(out, code, sample) {
  const g = out.lim.get(code) || { n: 0, samples: [] };
  g.n++;
  if (g.samples.length < 3) g.samples.push(sample);
  out.lim.set(code, g);
  return out;
}
const LIMIT_TEXT = {
  depth: g => `${g.n} 个目录达到层级上限（${g.samples[0] ? g.samples[0].split(String.fromCharCode(92)).slice(-2).join(String.fromCharCode(92)) : ''} 等，示例 ${g.samples.length} 个），未统计其下内容，结果为下界`,
  fileLimit: g => `${g.n} 处触发条目数上限 ${g.samples.length ? '（示例 ' + g.samples.join('、') + '）' : ''}，结果为下界`,
  visit: g => `${g.n} 处达到目录访问数上限（已访问 ${g.samples.join('、')} 个目录），其下未遍历，结果为下界`,
  entries: g => `${g.n} 处达到条目枚举上限，队列里还有未访问条目，结果为下界`,
  time: g => `${g.n} 处达到遍历时间预算（${g.samples.join('、')} 个条目未访问），结果为下界`,
  link: g => `跳过 ${g.n} 个链接对象（示例 ${g.samples.join('、')}），不计入统计`,
  missingRoot: g => `${g.n} 个根目录在本机不可解析`,
  unreadable: g => `${g.n} 个条目无法读取或列举，结果为下界`,
};
// 出现任一项就说明"没看完"：字节数只是下界，不能说成精确值。
const TRUNCATING_CODES = ['depth', 'fileLimit', 'visit', 'entries', 'time', 'unreadable'];
function formatLimits(lim, ruleId) {
  const out = [];
  for (const [code, g] of lim || []) out.push(`${ruleId}：${(LIMIT_TEXT[code] || (x => `${code} ×${x.n}`))(g)}`);
  return out;
}

// 遍历预算：fileLimit 只看"已匹配的文件数"，对"匹配极少但目录极大"的规则（ollama-log 的
// %LOCALAPPDATA%\Ollama 内含模型与可执行文件）拦不住——非匹配子树会全量遍历，depth 之内目录数无上限。
// 所以再补三道：目录访问数、条目枚举数、墙钟时间。超限一律记下界，绝不把"没看完"当成"就这么大"。
const BUDGET = { depthLimit: 6, fileLimit: 20000, dirVisitLimit: 4000, entryLimit: 200000, timeBudgetMs: 20000, sampleLimit: 6 };

const CACHE_ROOTS = ['LocalAppData', 'RoamingAppData', 'LocalLow', 'UserTemp'];
const USER_ROOTS = ['UserProfile'];
const ADMIN_ROOTS = ['Windows', 'ProgramData', 'SystemDrive'];
const rootValue = (rule, folders) => ({
  LocalAppData: folders.localAppData, RoamingAppData: folders.roamingAppData, LocalLow: folders.localLow,
  UserTemp: folders.userTemp, UserProfile: folders.userProfile, Windows: folders.windows,
  ProgramData: folders.programData, SystemDrive: folders.usersRoot,
}[rule.root] || null);

/** 该规则是否只统计"匹配子集"（有年龄或文件名过滤）。 */
const isFiltered = rule => rule.minAgeDays != null || !!(rule.filePatterns && rule.filePatterns.length)
  || !!(rule.keepDirectories && rule.keepDirectories.length);
/** 该规则的处置单位是否就是整个候选目录（无任何过滤，可以按容器整体处置）。 */
const isWholeDirectory = rule => !isFiltered(rule);

/** 过滤口径的中文描述；用于说明"统计范围 ≠ 候选目录"。 */
function filterText(rule) {
  const bits = [];
  if (rule.minAgeDays != null) bits.push(`修改时间超过 ${rule.minAgeDays} 天`);
  if (rule.filePatterns && rule.filePatterns.length) bits.push(`文件名匹配 ${rule.filePatterns.join('、')}`);
  if (rule.keepDirectories && rule.keepDirectories.length) bits.push(`排除子目录 ${rule.keepDirectories.join('、')}`);
  return bits.join('、');
}

/** 该规则走哪种守卫。八个 ROOTS 都有归类，不存在"不走守卫"的规则根；
 *  回收站形态（$Recycle.Bin 按卷枚举）不在本目录里表达，由动作层单独判定。
 *  缓存根下：整目录处置走 cacheContainer（pathguard 明确规定用户临时目录本身不可当容器删），
 *  只统计匹配子集的走 cache（删除单位是子集内的条目，不是容器本身）。 */
const guardKindFor = rule => {
  if (CACHE_ROOTS.includes(rule.root)) return isWholeDirectory(rule) ? 'cacheContainer' : 'cache';
  if (USER_ROOTS.includes(rule.root)) return 'leftover';
  if (ADMIN_ROOTS.includes(rule.root)) return 'adminCache';
  return null;
};

/** 通配 → 锚定正则的唯一实现见 cleanRules.wildcardRe：
 *  `*` 任意长度、`?` 单字符，其余正则元字符按字面转义。expand 与 measure 共用，避免两处语法分叉。 */

/** root + pattern → 候选路径列表；pattern 里含 `*` 或 `?` 的段做一层目录展开。 */
async function expand(rule, folders, fsx) {
  const base = rootValue(rule, folders);
  if (!base) return { paths: [], limits: [`${rule.id}：根目录 ${rule.root} 在本机不可解析`] };
  if (!rule.pattern) return { paths: [base], limits: [] };
  const segs = rule.pattern.split('\\').filter(Boolean);
  let frontier = [base];
  const limits = [];
  for (const seg of segs) {
    if (!/[*?]/.test(seg)) { frontier = frontier.map(p => path.join(p, seg)); continue; }
    const next = [];
    const re = wildcardRe(seg);
    for (const dir of frontier) {
      let names;
      try { names = await fsx.readdir(dir); } catch (e) { limits.push(`${rule.id}：无法列举 ${dir}（${e.code || e.message}）`); continue; }
      next.push(...names.filter(n => re.test(n)).map(n => path.join(dir, n)));
    }
    frontier = next;
  }
  return { paths: frontier, limits };
}

async function measure(p, rule, fsx, now, opts = {}) {
  const {
    depthLimit = BUDGET.depthLimit, fileLimit = BUDGET.fileLimit,
    dirVisitLimit = BUDGET.dirVisitLimit, entryLimit = BUDGET.entryLimit,
    deadline = Date.now() + BUDGET.timeBudgetMs, sampleLimit = BUDGET.sampleLimit,
  } = opts;
  const out = { bytes: 0, files: 0, staleBytes: 0, staleFiles: 0, unreadable: 0, samples: [], truncated: false, limits: [], lim: new Map() };
  const ageFilter = rule.minAgeDays != null;
  const minAgeMs = ageFilter ? rule.minAgeDays * 86400000 : 0;
  const keep = (rule.keepDirectories || []).map(d => d.toLowerCase());
  const fileRes = rule.filePatterns && rule.filePatterns.length ? rule.filePatterns.map(wildcardRe) : null;
  const matchFile = name => !fileRes || fileRes.some(re => re.test(name));
  const stack = [{ p, depth: 0 }];
  let dirsVisited = 0, entriesQueued = 0, budgetHit = null;
  while (stack.length) {
    if (!budgetHit) {
      if (dirsVisited >= dirVisitLimit) budgetHit = 'visit';
      else if (entriesQueued >= entryLimit) budgetHit = 'entries';
      else if (Date.now() >= deadline) budgetHit = 'time';
    }
    const { p: cur, depth } = stack.pop();
    if (budgetHit) continue;                       // 已超限：栈里剩下的条目不再访问，只把结果标成下界
    let st;
    try { st = await fsx.lstat(cur, { bigint: true }); } catch { out.unreadable++; continue; }
    if (st.isSymbolicLink && st.isSymbolicLink()) { pushLimit(out, 'link', cur); continue; }
    if (st.isDirectory()) {
      if (depth >= depthLimit) { pushLimit(out, 'depth', cur); continue; }
      if (++dirsVisited > dirVisitLimit) { budgetHit = 'visit'; continue; }
      let names;
      try { names = await fsx.readdir(cur); } catch { out.unreadable++; continue; }
      if (out.files >= fileLimit) { pushLimit(out, 'fileLimit', cur); continue; }
      for (const n of names) {
        if (keep.includes(n.toLowerCase())) continue;
        if (++entriesQueued > entryLimit) { budgetHit = 'entries'; break; }
        stack.push({ p: path.join(cur, n), depth: depth + 1 });
      }
      continue;
    }
    if (!matchFile(path.basename(cur))) continue;
    const size = Number(st.size);
    if (out.samples.length < sampleLimit) out.samples.push(cur);
    // 0 天是有效的「所有文件都匹配」，不能和「未启用年龄过滤」混为一谈。
    const stale = !ageFilter || (now - Number(st.mtimeMs)) >= minAgeMs;
    out.bytes += size; out.files++;
    if (stale) { out.staleBytes += size; out.staleFiles++; }
  }
  if (budgetHit) {
    pushLimit(out, budgetHit, budgetHit === 'time' ? `${Math.max(0, stack.length)} 项待访问`
      : budgetHit === 'visit' ? String(dirsVisited) : String(entriesQueued));
    out.truncated = true;
  }
  return out;
}

/** 单条规则的只读评估。status：blocked / review / ready / empty / unknown。 */
async function assess(rule, opts = {}) {
  const {
    folders = PG.knownFolders(), isAdmin = false, processNames = [], now = Date.now(),
    fsx = fsp, budgets = null,
  } = opts;
  // 采集侧与规则侧都先归一成基名再比（'codex.exe' 与 'codex' 是同一个进程）。
  const names = new Set(processNames.filter(Boolean).map(n => procBase(n)).filter(Boolean));
  const reasons = [];
  let status = 'ready';

  if (rule.requiresAdmin && !isAdmin) { reasons.push('需要管理员权限'); status = 'blocked'; }
  const busy = (rule.blockingProcesses || []).filter(p => names.has(procBase(p)));
  if (busy.length) { reasons.push(`进程占用：${busy.join('、')}`); status = 'blocked'; }

  const { paths, limits } = await expand(rule, folders, fsx);
  const guardKind = guardKindFor(rule);
  const kept = [];
  const adminAllow = [folders.windows, folders.programData, folders.usersRoot].filter(Boolean);
  // 未知守卫种类（root 不在八个归类里）交给 pathguard 的默认拒绝，不再在本层放行。
  for (const p of paths) {
    const v = PG.assessDeletion(guardKind, p, { folders, allowList: adminAllow, secretMarkers: opts.secretMarkers });
    if (v.allowed) kept.push(p);
    else { status = 'blocked'; reasons.push(`${path.basename(p) || p}：${v.reason}（${v.code}）`); }
  }

  const filtered = isFiltered(rule);
  const measured = [];
  const limAgg = new Map();
  let totalBytes = 0, totalFiles = 0, allLimits = [...limits];
  const absorb = (code, g) => {
    const cur = limAgg.get(code) || { n: 0, samples: [] };
    cur.n += g.n;
    for (const s of g.samples) if (cur.samples.length < 3) cur.samples.push(s);
    limAgg.set(code, cur);
  };
  const deadline = Date.now() + (budgets && budgets.timeBudgetMs != null ? budgets.timeBudgetMs : BUDGET.timeBudgetMs);
  for (const p of kept) {
    try { await fsx.lstat(p, { bigint: true }); } catch (e) {
      // 只有「确实不存在」可以跳过；权限/IO 错误是未知，必须让结果标成下界。
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) continue;
      absorb('unreadable', { n: 1, samples: [p] });
      continue;
    }
    const m = await measure(p, rule, fsx, now, { ...(budgets || {}), deadline });
    for (const [code, g] of m.lim) absorb(code, g);
    if (m.unreadable) absorb('unreadable', { n: m.unreadable, samples: [] });
    // 统计口径：有过滤条件时只累计匹配子集，候选目录本身不等于可删单位。
    const bytes = filtered ? (rule.minAgeDays != null ? m.staleBytes : m.bytes) : m.bytes;
    const files = filtered ? (rule.minAgeDays != null ? m.staleFiles : m.files) : m.files;
    if (!bytes) continue;
    measured.push({
      path: p, bytes, files,
      scope: filtered ? 'matchedSubset' : 'wholeDirectory',
      filter: filtered ? filterText(rule) : null,
      samples: filtered ? m.samples.slice(0, 3) : [],
    });
    totalBytes += bytes; totalFiles += files;
  }
  // expand 的通配目录列举失败同样是「没看完」，不能只写 limit 却把 bytes 当精确值。
  const lowerBound = limits.length > 0 || [...limAgg.keys()].some(code => TRUNCATING_CODES.includes(code));
  allLimits = allLimits.concat(formatLimits(limAgg, rule.id));

  // 有内容但一个都没测到、且结果只是下界（拒绝访问/超限）时是"未知"，不是"确认空"。
  if (status !== 'blocked' && !measured.length) status = lowerBound ? 'unknown' : 'empty';
  else if (status !== 'blocked' && rule.safety === 'ReviewOnly') status = 'review';

  // 带 age/filePatterns 过滤的规则不得给出"整目录可以清"的裸结论：候选只是统计口径筛出来的子集。
  if (filtered && measured.length) {
    reasons.push(`${rule.id}：统计与候选只覆盖匹配子集（${filterText(rule)}），示例 ${measured[0].samples.join('、') || '见明细'}；整目录删除许可不成立`);
    if (!rule.pattern) {
      reasons.push(`${rule.id}：候选就是缓存根本身，按 pathguard 的 cacheContainer 口径容器不可整体删，只能按子集逐条处理`);
    }
  }
  if (lowerBound) reasons.push(`${rule.id}：遍历未看完，bytes 只是下界，不是实际总量`);

  return {
    id: rule.id, label: rule.label, section: rule.section, status, guardKind,
    bytes: totalBytes, files: totalFiles, candidates: measured,
    lowerBound, scope: filtered ? 'matchedSubset' : 'wholeDirectory',
    reasons, limits: [...new Set(allLimits)],
    requiresAdmin: rule.requiresAdmin, safety: rule.safety, minAgeDays: rule.minAgeDays,
  };
}

async function assessAll(rules = RULES, opts = {}) {
  const out = [];
  for (const r of rules) out.push(await assess(r, opts));
  return out;
}

module.exports = { assess, assessAll, expand, measure, guardKindFor, rootValue, pushLimit, formatLimits, wildcardRe, isFiltered, isWholeDirectory, filterText, procBase, BUDGET, TRUNCATING_CODES };
