'use strict';
// 只读评估：给定规则与机器现状，判断"能不能清、清哪些、大概多少"。
// 不删除、不写盘、不提权；命中守卫/占用/年龄/权限任一条件即降级状态并给出中文原因。
// fs 注入以便测试；默认用 fs.promises。未知一律记为限制，绝不记成 0。

const fsp = require('fs').promises;
const path = require('path');
const U = require('../util');
const PG = require('./pathguard');
const { RULES } = require('./cleanRules');

/** 限制去重：按 code 聚合，只保留少量示例，避免上百条同义行淹没报告。 */
function pushLimit(out, code, sample, note) {
  const g = out.lim.get(code) || { n: 0, samples: [] };
  g.n++;
  if (g.samples.length < 3) g.samples.push(sample);
  out.lim.set(code, g);
  return out;
}
const LIMIT_TEXT = {
  depth: g => `${g.n} 个目录达到层级上限（${g.samples[0] ? g.samples[0].split(String.fromCharCode(92)).slice(-2).join(String.fromCharCode(92)) : ''} 等，示例 ${g.samples.length} 个），未统计其下内容，结果为下界`,
  fileLimit: g => `${g.n} 处触发条目数上限 ${g.samples.length ? '（示例 ' + g.samples.join('、') + '）' : ''}，结果为下界`,
  link: g => `跳过 ${g.n} 个链接对象（示例 ${g.samples.join('、')}），不计入统计`,
  missingRoot: g => `${g.n} 个根目录在本机不可解析`,
  unreadable: g => `${g.n} 个条目无法读取或列举，结果为下界`,
};
function formatLimits(lim, ruleId) {
  const out = [];
  for (const [code, g] of lim || []) out.push(`${ruleId}：${(LIMIT_TEXT[code] || (x => `${code} ×${x.n}`))(g)}`);
  return out;
}

const CACHE_ROOTS = ['LocalAppData', 'RoamingAppData', 'LocalLow', 'UserTemp'];
const USER_ROOTS = ['UserProfile'];
const ADMIN_ROOTS = ['Windows', 'ProgramData', 'SystemDrive'];
const rootValue = (rule, folders) => ({
  LocalAppData: folders.localAppData, RoamingAppData: folders.roamingAppData, LocalLow: folders.localLow,
  UserTemp: folders.userTemp, UserProfile: folders.userProfile, Windows: folders.windows,
  ProgramData: folders.programData, SystemDrive: folders.usersRoot,
}[rule.root] || null);

/** 该规则走哪种守卫；回收站/未知根不走路径守卫（由动作层单独处理并记限制）。 */
const guardKindFor = rule => {
  if (CACHE_ROOTS.includes(rule.root)) return 'cache';
  if (USER_ROOTS.includes(rule.root)) return 'leftover';
  if (ADMIN_ROOTS.includes(rule.root)) return 'adminCache';
  return null;
};

/** root + pattern → 候选路径列表；pattern 里单个 `*` 段做一层目录展开。 */
async function expand(rule, folders, fsx) {
  const base = rootValue(rule, folders);
  if (!base) return { paths: [], limits: [`${rule.id}：根目录 ${rule.root} 在本机不可解析`] };
  if (!rule.pattern) return { paths: [base], limits: [] };
  const segs = rule.pattern.split('\\').filter(Boolean);
  let frontier = [base];
  const limits = [];
  for (const seg of segs) {
    if (!seg.includes('*')) { frontier = frontier.map(p => path.join(p, seg)); continue; }
    const next = [];
    for (const dir of frontier) {
      let names;
      try { names = await fsx.readdir(dir); } catch (e) { limits.push(`${rule.id}：无法列举 ${dir}（${e.code || e.message}）`); continue; }
      const re = new RegExp('^' + seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i');
      next.push(...names.filter(n => re.test(n)).map(n => path.join(dir, n)));
    }
    frontier = next;
  }
  return { paths: frontier, limits };
}

async function measure(p, rule, fsx, now, opts = {}) {
  const { depthLimit = 6, fileLimit = 20000 } = opts;
  const out = { bytes: 0, allocatedBytes: 0, files: 0, staleBytes: 0, staleAllocatedBytes: 0, staleFiles: 0, unreadable: 0, limits: [], lim: new Map() };
  const minAgeMs = rule.minAgeDays == null ? 0 : rule.minAgeDays * 86400000;
  const keep = (rule.keepDirectories || []).map(d => d.toLowerCase());
  const fileRes = rule.filePatterns && rule.filePatterns.length ? rule.filePatterns : null;
  const matchFile = name => !fileRes || fileRes.some(g => {
    const re = new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
    return re.test(name);
  });
  const stack = [{ p, depth: 0 }];
  while (stack.length) {
    const { p: cur, depth } = stack.pop();
    let st;
    try { st = await fsx.lstat(cur, { bigint: true }); } catch (e) { out.unreadable++; continue; }
    if (st.isSymbolicLink && st.isSymbolicLink()) { pushLimit(out, 'link', cur, '链接对象'); continue; }
    if (st.isDirectory()) {
      if (depth >= depthLimit) { pushLimit(out, 'depth', cur, `${depthLimit} 层`); continue; }
      let names;
      try { names = await fsx.readdir(cur); } catch { out.unreadable++; continue; }
      if (out.files >= fileLimit) { pushLimit(out, 'fileLimit', cur, `${fileLimit} 条`); continue; }
      for (const n of names) {
        if (keep.includes(n.toLowerCase())) continue;
        stack.push({ p: path.join(cur, n), depth: depth + 1 });
      }
      continue;
    }
    if (!matchFile(path.basename(cur))) continue;
    const size = Number(st.size), alloc = Number(st.blocks) * 512;
    const stale = minAgeMs > 0 && (now - Number(st.mtimeMs)) >= minAgeMs;
    out.bytes += size; out.allocatedBytes += alloc; out.files++;
    if (stale) { out.staleBytes += size; out.staleAllocatedBytes += alloc; out.staleFiles++; }
  }
  return out;
}

/** 单条规则的只读评估。status：blocked / review / ready / empty / unknown。 */
async function assess(rule, opts = {}) {
  const {
    folders = PG.knownFolders(), isAdmin = false, processNames = [], now = Date.now(),
    fsx = fsp,
  } = opts;
  const names = new Set(processNames.filter(Boolean).map(n => String(n).toLowerCase()));
  const reasons = [];
  const allLimitsNote = [];
  let status = 'ready';

  if (rule.requiresAdmin && !isAdmin) { reasons.push('需要管理员权限'); status = 'blocked'; }
  const busy = (rule.blockingProcesses || []).filter(p => names.has(String(p).toLowerCase()));
  if (busy.length) { reasons.push(`进程占用：${busy.join('、')}`); status = 'blocked'; }

  const { paths, limits } = await expand(rule, folders, fsx);
  const guardKind = guardKindFor(rule);
  const kept = [];
  if (guardKind === null) {
    allLimitsNote.push(`${rule.id}：根 ${rule.root} 不走路径守卫，仅由动作层判定`);
    kept.push(...paths);
  } else {
    const adminAllow = [folders.windows, folders.programData, folders.usersRoot].filter(Boolean);
    for (const p of paths) {
      const v = PG.assessDeletion(guardKind, p, { folders, allowList: adminAllow, secretMarkers: opts.secretMarkers });
      if (v.allowed) kept.push(p);
      else { status = 'blocked'; reasons.push(`${path.basename(p) || p}：${v.reason}（${v.code}）`); }
    }
  }

  const measured = [];
  const limAgg = new Map();
  let totalBytes = 0, totalFiles = 0, allLimits = [...limits, ...allLimitsNote];
  const absorb = (code, g) => {
    const cur = limAgg.get(code) || { n: 0, samples: [] };
    cur.n += g.n;
    for (const s of g.samples) if (cur.samples.length < 3) cur.samples.push(s);
    limAgg.set(code, cur);
  };
  for (const p of kept) {
    const exists = await fsx.lstat(p, { bigint: true }).then(() => true, () => false);
    if (!exists) continue;
    const m = await measure(p, rule, fsx, now);
    for (const [code, g] of m.lim) absorb(code, g);
    if (m.unreadable) absorb('unreadable', { n: m.unreadable, samples: [] });
    const bytes = rule.minAgeDays == null ? m.bytes : m.staleBytes;
    if (!bytes) continue;
    measured.push({ path: p, bytes, files: rule.minAgeDays == null ? m.files : m.staleFiles });
    totalBytes += bytes; totalFiles += m.files;
  }
  allLimits = allLimits.concat(formatLimits(limAgg, rule.id));

  if (status !== 'blocked' && !measured.length) status = 'empty';
  else if (status !== 'blocked' && rule.safety === 'ReviewOnly') status = 'review';

  return {
    id: rule.id, label: rule.label, section: rule.section, status, guardKind,
    bytes: totalBytes, files: totalFiles, candidates: measured,
    reasons, limits: [...new Set(allLimits)],
    requiresAdmin: rule.requiresAdmin, safety: rule.safety, minAgeDays: rule.minAgeDays,
  };
}

async function assessAll(rules = RULES, opts = {}) {
  const out = [];
  for (const r of rules) out.push(await assess(r, opts));
  return out;
}

module.exports = { assess, assessAll, expand, measure, guardKindFor, rootValue, pushLimit, formatLimits };
