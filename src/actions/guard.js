'use strict';
// 保护闸门：任何变更前对目标路径做最后一道判断。只做判断，不做只读探针——
// 文件占用、目录内进程、包管理器忙碌在 L1 的 probes/（Phase 2 迁出），采集层与动作层共用。

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const U = require('../util');
const RULES = require('../rules');
const { isNotRepoError } = require('../core/git');

const VANISHED = new Set(['ENOENT', 'ENOTDIR']);

// 只有这两类可以由动作定义按目标显式放行（例如 E:\.pnpm-store 深度为 1；本工具自己的隔离区位于受保护目录内）。
const BYPASSABLE = new Set(['shallow', 'protected']);

class GuardError extends Error {
  constructor(target, kind, reason) {
    super(`拒绝修改 ${target}：${reason}`);
    this.code = 'GUARD_REJECTED';
    this.kind = kind;
    this.reason = reason;
    this.target = target;
  }
}

const envPath = name => {
  const key = Object.keys(process.env).find(k => k.toLowerCase() === name.toLowerCase());
  return key ? process.env[key] : null;
};

function systemDirs() {
  const list = ['SystemRoot', 'windir', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData']
    .map(envPath).filter(Boolean);
  const drive = envPath('SystemDrive') || 'C:';
  list.push(`${drive}\\Windows`, `${drive}\\Program Files`, `${drive}\\Program Files (x86)`, `${drive}\\ProgramData`,
    `${drive}\\Users\\Default`, `${drive}\\Users\\Public`);
  return [...new Set(list.map(p => path.resolve(p)))];
}

function homeDirs() {
  return [...new Set([os.homedir(), envPath('USERPROFILE')].filter(Boolean).map(p => path.resolve(p)))];
}

// 用户目录下这些目录本身一旦被改名/删除，影响面等同用户目录根（其内部的具体子目录不受此条限制）。
function wellKnownExact() {
  const out = [];
  for (const h of homeDirs()) {
    out.push(path.join(h, 'AppData', 'Local'), path.join(h, 'AppData', 'Roaming'), path.join(h, 'AppData', 'LocalLow'));
  }
  for (const name of ['LOCALAPPDATA', 'APPDATA']) {
    const base = envPath(name);
    if (!base) continue;
    out.push(base);
    if (name === 'LOCALAPPDATA') {
      for (const sub of ['Programs', 'Temp', 'Microsoft', 'Packages', 'pnpm']) out.push(path.join(base, sub));
    } else {
      out.push(path.join(base, 'npm'), path.join(base, 'Microsoft'));
    }
  }
  return out;
}

const depthOf = p => path.resolve(p).slice(3).split(/[\\/]+/).filter(Boolean).length;

function repoList(scan) {
  const d = scan && scan.sections && scan.sections.git && scan.sections.git.data;
  return d && Array.isArray(d.repos) ? d : null;
}

/** 静态规则（不访问磁盘）。返回全部命中 [{kind, reason}]，调用方逐条判断能否放行。 */
function staticCheck(p, { config, scan }) {
  const np = path.resolve(p);
  const hits = [];
  const hit = (kind, reason, extra) => hits.push({ kind, reason, ...(extra || {}) });
  if (/^[A-Za-z]:\\?$/.test(np)) hit('root', '这是盘符根目录');
  if (/^[A-Za-z]:\\(\$recycle\.bin|system volume information)(\\|$)/i.test(np)) hit('system', '这是回收站或系统卷信息目录');
  for (const h of homeDirs()) {
    if (U.norm(np) === U.norm(h)) hit('home', '这是用户目录根');
    else if (U.norm(path.dirname(np)) === U.norm(h)) hit('home', '这是用户目录下的一级目录');
  }
  for (const w of wellKnownExact()) {
    if (U.norm(np) === U.norm(w)) hit('home', '这是用户配置/程序的公共根目录');
  }
  for (const s of systemDirs()) {
    if (U.isInside(s, np)) hit('system', `位于系统目录 ${s} 内`);
    else if (U.isInside(np, s)) hit('system', `包含系统目录 ${s}`);
  }
  const pathSegs = np.split(/[\\/]+/).map(s => s.toLowerCase());
  if (pathSegs.includes('.git')) hit('git', '路径位于 .git 目录内', { atMarker: pathSegs[pathSegs.length - 1] === '.git' });
  const exceptions = ((config && config.protectedPathExceptions) || []).map(U.expandPath);
  for (const raw of (config && config.protectedPaths) || []) {
    const prot = U.expandPath(raw);
    if (U.isInside(prot, np)) {
      if (!exceptions.some(e => U.isInside(e, np))) hit('protected', `位于受保护路径 ${prot} 内`);
    } else if (U.isInside(np, prot)) {
      hit('protected', `包含受保护路径 ${prot}`);
    }
  }
  // WSL 发行版数据目录（ext4.vhdx）以注册表登记为准，不依赖配置里写死的路径
  const devSec = scan && scan.sections && scan.sections.devenv;
  const wsl = devSec && devSec.data && devSec.data.wsl;
  const wslDistros = (wsl && wsl.distros) || [];
  for (const dd of wslDistros) {
    if (!dd || !dd.basePath) continue;
    if (U.isInside(dd.basePath, np) || U.isInside(np, dd.basePath)) hit('protected', `涉及 WSL 发行版 ${dd.name} 的数据目录 ${dd.basePath}`);
  }
  // 注册表读不出 BasePath 时上面那条保护等于不存在（lxss 步骤失败会被折叠成空清单），所以显式拦住 WSL 形态路径。
  // devenv 整段没数据时同样无法确认 WSL 数据目录，一律按未定处理。
  if ((wsl && (wsl.distrosUnconfirmed === true || wslDistros.some(d => d && !d.basePath)))
    || (scan && !wsl && /\\wsl|\.vhdx$/i.test(np))) {
    if (/\\wsl|\.vhdx$/i.test(np)) hit('wslUnconfirmed', `WSL 发行版数据目录未能确认（Lxss 登记未读到），涉及 WSL 形态的路径一律不动：${np}`);
  }
  const git = repoList(scan);
  if (git) {
    for (const r of git.repos) {
      if (!r || !r.path) continue;
      if (U.norm(np) === U.norm(r.path)) {
        if (r.dirty) hit('repo', `这是有未提交改动的仓库/Worktree（巡检：已跟踪改动 ${r.trackedChanges}，未跟踪 ${r.untrackedEntries}）`);
        else hit('git', '这是 Git 工作树根');
      } else if (U.isInside(np, r.path)) {
        hit('repo', `包含${r.dirty ? '有改动的' : ''}仓库/Worktree ${r.path}`);
      }
      for (const g of [r.gitDir, r.commonDir]) {
        if (g && U.isInside(g, np)) hit('git', `位于仓库 ${r.path} 的 Git 目录内`);
      }
      for (const w of r.worktrees || []) {
        if (w && w.path && U.isInside(np, w.path)) hit('repo', `包含 Worktree ${w.path}`);
      }
    }
    for (const m of git.invalidMarkers || []) {
      if (m && m.path && (U.isInside(np, m.path) || U.isInside(m.path, np))) {
        hits.push({ kind: 'git', reason: `涉及 Git 不认的 .git 标记 ${m.path}（不修复、不清理）`, marker: m.path });
      }
    }
  }
  const depth = depthOf(np);
  if (depth < 3) hit('shallow', `路径层级只有 ${depth} 级（至少需要 3 级）`);
  // 规则层的通用否决（包数据根 / scoop current / Steam 库根 / 密钥存储）：kind 不可被 allow 豁免。
  for (const v of RULES.ruleVetoes(np)) hits.push(v);
  return hits;
}

/** 解析真实路径；目标不存在时解析最近的已存在祖先再拼回剩余部分。
 *  只有「确实不存在」才允许向上一级；权限/IO 错误返回 null，让调用方按未定拒绝，
 *  否则 junction 指向 UNC 或不可读目录时会被拼成一条看似正常的本地路径。 */
async function realOf(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (let i = 0; i < 64; i++) {
    try {
      const real = await fsp.realpath(cur);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch (e) {
      if (!VANISHED.has(e && e.code)) return null;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
  return null;
}

const isLocalAbsolute = p => /^[A-Za-z]:[\\/]/.test(String(p || ''));

/**
 * 变更前的最后一道判断。通过时返回 {path, realPath}，否则抛 GuardError。
 * @param {string} target
 * @param {{config?:object, scan?:object, git?:Function, allow?:string[]}} opts
 */
async function assertMutable(target, opts = {}) {
  const { config = null, scan = null, git = U.git, allow = [] } = opts;
  if (typeof target !== 'string' || !target.trim()) throw new GuardError(String(target), 'invalid', '路径为空');
  if (!isLocalAbsolute(target)) throw new GuardError(target, 'invalid', '只接受本地盘符绝对路径（不接受相对路径或网络路径）');
  const given = path.resolve(target);
  let givenSt = null;
  try { givenSt = await fsp.lstat(given); } catch (e) {
    if (!VANISHED.has(e && e.code)) throw new GuardError(target, 'invalid', `无法读取目标（${e && e.code ? e.code : 'ERROR'}），拒绝修改`);
  }
  const real = await realOf(given);
  if (!real) throw new GuardError(target, 'link', '无法确认真实路径（权限、IO 错误或层级过深），拒绝修改');
  // realOf 可能沿 junction 走到网络路径/设备路径：最终路径也必须是本地盘符绝对路径。
  if (!isLocalAbsolute(real)) throw new GuardError(target, 'invalid', `真实路径不是本地盘符绝对路径（${real}），拒绝修改`);
  const allowed = new Set((allow || []).filter(k => BYPASSABLE.has(k)));
  for (const cand of [...new Set([given, real])]) {
    const bad = staticCheck(cand, { config, scan }).find(h => !allowed.has(h.kind));
    if (bad) throw new GuardError(target, bad.kind, cand === given ? bad.reason : `真实路径 ${cand} ${bad.reason}`);
  }
  const probe = real;
  let st = givenSt;
  if (probe !== given) {
    try { st = await fsp.lstat(probe); } catch (e) {
      if (!VANISHED.has(e && e.code)) throw new GuardError(target, 'invalid', `无法读取真实路径（${e && e.code ? e.code : 'ERROR'}），拒绝修改`);
      st = null;
    }
  }
  if (st && st.isDirectory()) {
    const dotGit = path.join(probe, '.git');
    try {
      await fsp.lstat(dotGit);
      throw new GuardError(target, 'git', '目录内含 .git（是仓库或 Worktree）');
    } catch (e) {
      if (e instanceof GuardError) throw e;
      if (!VANISHED.has(e && e.code)) throw new GuardError(target, 'git', `无法确认目录内是否有 .git（${e && e.code ? e.code : 'ERROR'}），拒绝修改`);
    }
    let res = null;
    try { res = await git(probe, ['rev-parse', '--show-toplevel']); } catch { /* git 不可用时依赖上面的 .git 检查 */ }
    if (res && res.code !== 0 && !isNotRepoError(res.stderr || res.error)) {
      throw new GuardError(target, 'git', `无法用 Git 复核（${U.firstLine(res.stderr) || res.error || res.code}），拒绝修改`);
    }
    const top = res && res.code === 0 ? String(res.stdout || '').trim() : '';
    if (top && U.norm(top.replace(/\//g, '\\')) === U.norm(probe)) {
      throw new GuardError(target, 'git', '它本身是 Git 工作树根');
    }
  }
  return { path: given, realPath: real };
}

// ---------- 无效 .git 标记的专用闸门 ----------

/** 从 dir 的上一级起向上找 .git（文件或目录）。返回第一个命中的目录，没有返回 null。 */
async function ancestorWithGit(dir) {
  let cur = path.dirname(path.resolve(dir));
  for (let i = 0; i < 64; i++) {
    try {
      await fsp.lstat(path.join(cur, '.git'));
      return cur;
    } catch (e) {
      if (!VANISHED.has(e && e.code)) throw new GuardError(dir, 'git', `无法确认上层目录 ${cur} 是否有 .git（${e && e.code ? e.code : 'ERROR'}），拒绝`);
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return null;
}

/**
 * 只供 git.quarantine-marker 使用：目标必须恰好是「巡检登记为 Git 不认」的 <目录>\.git。
 * 通用闸门对 .git 一律拒绝，这里只放行这一个标记本身，其余规则（盘根、用户目录、系统、受保护、仓库）照常生效；
 * 浅路径规则不适用（只改名标记，目录内容不动）；
 * 另外要求：路径上没有 junction、上层目录都没有 .git（否则改名会把文件暴露给外层仓库）、现场 Git 仍不认。
 * 回滚时（rollback=true）标记应当不存在，巡检登记不再要求（隔离后的巡检里它已消失）。
 */
async function assertInvalidGitMarker(target, opts = {}) {
  const { config = null, scan = null, git = U.git, rollback = false } = opts;
  if (typeof target !== 'string' || !isLocalAbsolute(target)) throw new GuardError(String(target), 'invalid', '只接受本地盘符绝对路径');
  const given = path.resolve(target);
  if (path.basename(given).toLowerCase() !== '.git') throw new GuardError(target, 'invalid', '只接受名为 .git 的标记');
  const dir = path.dirname(given);
  if (dir.split(/[\\/]+/).some(seg => seg.toLowerCase() === '.git')) throw new GuardError(target, 'git', '标记位于另一个 .git 目录内');
  const real = await realOf(dir);
  if (!real || !isLocalAbsolute(real) || U.norm(real) !== U.norm(dir)) throw new GuardError(target, 'link', `所在目录经过 junction/symlink 或真实路径无法确认（真实路径 ${real || '未知'}），拒绝`);
  const bad = staticCheck(given, { config, scan }).find(h => {
    // 浅路径规则防的是整目录搬动；这里只改名标记本身、目录内容不动，所以不按层级拦（盘根、用户目录、系统、受保护照常拦）
    if (h.kind === 'shallow') return false;
    if (h.kind !== 'git') return true;
    if (h.marker && U.norm(h.marker) === U.norm(dir)) return false; // 就是这个标记本身
    return !h.atMarker; // 末段 .git 就是目标本身；上层 .git 段已在上面拒绝（不再靠中文理由文本判定）
  });
  if (bad) throw new GuardError(target, bad.kind, bad.reason);
  const up = await ancestorWithGit(dir);
  if (up) throw new GuardError(target, 'git', `上层目录 ${up} 有 .git，改名会让这些文件出现在外层仓库里`);
  let st = null;
  try { st = await fsp.lstat(given); } catch (e) {
    if (!VANISHED.has(e && e.code)) throw new GuardError(target, 'invalid', `无法读取 .git 标记（${e && e.code ? e.code : 'ERROR'}），拒绝`);
  }
  if (rollback) {
    if (st) throw new GuardError(target, 'git', '原位置已经出现新的 .git，拒绝覆盖');
    return { path: given, realPath: given };
  }
  const listed = (repoList(scan) || { invalidMarkers: [] }).invalidMarkers || [];
  if (!listed.some(m => m && m.path && U.norm(m.path) === U.norm(dir))) throw new GuardError(target, 'git', '最新巡检没有把它登记为 Git 不认的标记');
  if (!st) throw new GuardError(target, 'invalid', '标记已不存在');
  if (st.isSymbolicLink()) throw new GuardError(target, 'link', '标记本身是重解析点，拒绝');
  let res = null;
  try { res = await git(dir, ['rev-parse', '--show-toplevel']); } catch { /* git 不可用 */ }
  if (!res) throw new GuardError(target, 'git', '无法用 Git 复核（git 不可用），拒绝');
  if (res.code === 0) throw new GuardError(target, 'git', `现场 Git 已能识别（toplevel ${String(res.stdout || '').trim()}），不再是无效标记`);
  if (!isNotRepoError(res.stderr || res.error)) {
    throw new GuardError(target, 'git', `Git 查询失败但不是「不是仓库」（${U.firstLine(res.stderr) || res.error || `退出码 ${res.code}`}），拒绝按无效标记处理`);
  }
  return { path: given, realPath: given };
}

module.exports = {
  GuardError, assertMutable, assertInvalidGitMarker, ancestorWithGit, staticCheck, realOf, depthOf,
};
