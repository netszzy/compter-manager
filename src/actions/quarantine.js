'use strict';
// 隔离与回滚：同卷 fs.rename（瞬时、可回滚、不释放空间）。
// 永久删除只经 purge：先确认路径是本工具隔离产生且记录在案，再拆掉其中的 junction/symlink（只删链接），最后 fs.rm。

const fsp = require('fs').promises;
const path = require('path');
const U = require('../util');

const QUAR_TAG = '.cm-quarantine';
const WRAPPER_TAG = '.disabled-by-compter-manager';

const lstatSafe = async p => { try { return await fsp.lstat(p); } catch { return null; } };
const psLiteral = value => `'${String(value).replace(/'/g, "''")}'`;

/**
 * 对象指纹：目录/文件在改名后保持同一 inode，回滚时用它区分「当初隔离的那一份」和
 * 「原位置后来新建的同名对象」。老记录没有指纹，回滚时不再猜测。
 */
async function identityOf(p) {
  const st = await lstatSafe(p);
  if (!st) return null;
  return { dev: st.dev, ino: st.ino, birthtimeMs: Math.round(st.birthtimeMs || 0) };
}

function sameIdentity(a, b) {
  if (!a || !b) return false;
  if (a.ino !== b.ino || a.dev !== b.dev) return false;
  if (a.birthtimeMs && b.birthtimeMs && a.birthtimeMs !== b.birthtimeMs) return false;
  return true;
}

/** 本工具隔离产生的路径：目录名带 .cm-quarantine- 后缀，或位于名为 .cm-quarantine 的容器目录内。 */
function isQuarantinePath(p) {
  const segs = path.resolve(p).split(/[\\/]+/).map(s => s.toLowerCase());
  const base = segs[segs.length - 1] || '';
  return base.includes(`${QUAR_TAG}-`) || segs.slice(0, -1).includes(QUAR_TAG);
}

async function assertSameVolume(src, destDir) {
  const [a, b] = await Promise.all([fsp.stat(path.dirname(src)), fsp.stat(destDir)]);
  if (a.dev !== b.dev) throw new Error(`${src} 与 ${destDir} 不在同一卷，拒绝跨卷移动`);
}

/**
 * 不覆盖的改名（Windows 上 fs.rename 会静默覆盖同名文件/把目录盖到文件上）：
 *   - 目录：走 .NET Directory.Move，目标存在即失败，同卷原子；
 *   - 文件：先用硬链接原子占住目标名（EEXIST 即拒绝），再删源名，全程不覆盖。
 * 检查目标是否存在与真正改名之间没有可插入的窗口。
 */
async function renameNoReplace(from, to) {
  const st = await lstatSafe(from);
  if (!st) throw new Error(`源路径不存在：${from}`);
  if (st.isSymbolicLink()) throw new Error(`源路径是 junction/symlink，拒绝移动：${from}`);
  if (st.isDirectory()) {
    const script = [
      `$src = ${psLiteral(path.resolve(from))}`,
      `$dst = ${psLiteral(path.resolve(to))}`,
      'try { [System.IO.Directory]::Move($src, $dst); "OK" }',
      'catch { if (Test-Path -LiteralPath $dst) { "EXISTS" } else { "ERR " + $_.Exception.Message } }',
    ].join('\n');
    const res = await U.pwsh(script, { timeoutMs: 60000 });
    const out = String(res.stdout || '').trim();
    if (out === 'OK') return;
    if (out === 'EXISTS') throw new Error(`目标已存在，拒绝覆盖：${to}`);
    const why = (out.replace(/^ERR\s*/, '') || String(res.stderr || '').trim() || res.error || `exit ${res.code}`).trim();
    throw new Error(`移动目录失败：${why}`);
  }
  try {
    await fsp.link(from, to);
  } catch (e) {
    if (e.code === 'EEXIST' || ((e.code === 'EPERM' || e.code === 'EACCES') && await lstatSafe(to))) {
      throw new Error(`目标已存在，拒绝覆盖：${to}`);
    }
    if (!['EXDEV', 'EPERM', 'ENOSYS', 'ENOTSUP', 'EACCES'].includes(e.code)) throw e;
    // 不支持硬链接的卷：退回 .NET File.Move（同样目标存在即失败）
    const script = [
      `$src = ${psLiteral(path.resolve(from))}`,
      `$dst = ${psLiteral(path.resolve(to))}`,
      'try { [System.IO.File]::Move($src, $dst); "OK" }',
      'catch { if (Test-Path -LiteralPath $dst) { "EXISTS" } else { "ERR " + $_.Exception.Message } }',
    ].join('\n');
    const res = await U.pwsh(script, { timeoutMs: 60000 });
    const out = String(res.stdout || '').trim();
    if (out === 'OK') return;
    if (out === 'EXISTS') throw new Error(`目标已存在，拒绝覆盖：${to}`);
    const why = (out.replace(/^ERR\s*/, '') || String(res.stderr || '').trim() || res.error || `exit ${res.code}`).trim();
    throw new Error(`移动文件失败：${why}`);
  }
  try {
    await fsp.unlink(from);
  } catch (e) {
    // 源名没删掉：撤掉新链接，保持「要么全成、要么原样」，绝不留下两份名字让回滚判断不了状态。
    await fsp.unlink(to).catch(() => {});
    throw new Error(`移动文件失败（源文件未删除）：${e.message}`);
  }
}

async function moveDir(from, to) {
  const st = await lstatSafe(from);
  if (!st) throw new Error(`源目录不存在：${from}`);
  if (st.isSymbolicLink()) throw new Error(`源路径是 junction/symlink，拒绝隔离：${from}`);
  if (!st.isDirectory()) throw new Error(`源路径不是目录：${from}`);
  await fsp.mkdir(path.dirname(to), { recursive: true });
  await assertSameVolume(from, path.dirname(to));
  await renameNoReplace(from, to);
}

async function freeName(base) {
  for (let i = 1; i < 100; i++) {
    const cand = i === 1 ? base : `${base}-${i}`;
    if (!(await lstatSafe(cand))) return cand;
  }
  throw new Error(`找不到可用的隔离名：${base}`);
}

const manifestOf = async (from, to, facts) => ({
  from, to,
  files: facts && Number.isFinite(facts.files) ? facts.files : null,
  allocatedBytes: facts && Number.isFinite(facts.allocatedBytes) ? facts.allocatedBytes : null,
  complete: facts ? !!facts.complete : false,
  id: await identityOf(to),
});

/**
 * 原地改名隔离一个目录：<dir>.cm-quarantine-<stamp>。
 * @returns {Promise<{from,to,files,allocatedBytes,complete}>}
 */
async function quarantineInPlace(dir, stamp, facts, log = () => {}) {
  const to = await freeName(`${path.resolve(dir)}${QUAR_TAG}-${stamp}`);
  await moveDir(dir, to);
  log(`已隔离：${dir} → ${to}`);
  return await manifestOf(path.resolve(dir), to, facts);
}

/** 构建目录的隔离容器根：同卷盘符根下的 .cm-quarantine（不在任何仓库工作树里）。 */
function outsideContainerRoot(dir) {
  const fallback = path.join(path.parse(path.resolve(dir)).root, QUAR_TAG);
  const override = process.env.CM_QUARANTINE_ROOT;
  if (!override) return fallback;
  // 容器落点决定"改完还能不能搬回来"，所以测试用的覆盖也必须过同一套形态约束：本地盘符绝对路径，
  // 且不得落在系统目录（那里跨卷、需要提权、且回滚语义不成立）。不合法就退回盘符根，不静默接受。
  const resolved = path.resolve(override);
  const sysRoots = [process.env.SystemRoot, process.env.windir, process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'], process.env.ProgramW6432, process.env.ProgramData]
    .filter(Boolean).map(p => path.resolve(p).toLowerCase());
  // 与系统目录「相等」也要拒绝：只写 startsWith(s + '\\') 会放行 C:\ProgramData 本身。
  if (!/^[A-Za-z]:[\\/]/.test(resolved)
    || sysRoots.some(s => resolved.toLowerCase() === s || resolved.toLowerCase().startsWith(s + '\\'))) {
    process.stderr.write(`CM_QUARANTINE_ROOT 形态不合法或落在系统目录，已改用 ${fallback}\n`);
    return fallback;
  }
  return resolved;
}

/** 把原路径编码成容器里的一级目录名，便于一眼看出它来自哪里：E:\codex\abtop\target → E~codex~abtop~target。 */
const encodePath = p => path.resolve(p).replace(/^([A-Za-z]):[\\/]*/, '$1~').split(/[\\/]+/).filter(Boolean).join('~').replace(/[<>:"|?*]/g, '_');

/**
 * 把构建目录移到同卷、仓库外的容器：<盘符>:\.cm-quarantine\<stamp>\<编码后的原路径>。
 * 原地改名会让 target.cm-quarantine-* 这类新名字逃出 .gitignore，变成仓库里的大块未跟踪内容；移到盘符根就没有这个问题。
 * @returns {Promise<{from,to,files,allocatedBytes,complete}>}
 */
async function quarantineOutside(dir, stamp, facts, log = () => {}) {
  const from = path.resolve(dir);
  const container = await freeName(path.join(outsideContainerRoot(from), stamp));
  const to = path.join(container, encodePath(from));
  await moveDir(from, to);
  log(`已隔离：${from} → ${to}`);
  return await manifestOf(from, to, facts);
}

/**
 * 原地改名隔离一个 .git 标记（目录或 gitfile 文件均可，拒绝重解析点）：<dir>\.git.cm-quarantine-<stamp>。
 * @returns {Promise<{from,to,files,allocatedBytes,complete}>}
 */
async function quarantineMarker(marker, stamp, facts, log = () => {}) {
  const from = path.resolve(marker);
  if (path.basename(from).toLowerCase() !== '.git') throw new Error(`不是 .git 标记：${from}`);
  const st = await lstatSafe(from);
  if (!st) throw new Error(`标记不存在：${from}`);
  if (st.isSymbolicLink()) throw new Error(`标记是 junction/symlink，拒绝隔离：${from}`);
  const to = await freeName(`${from}${QUAR_TAG}-${stamp}`);
  await renameNoReplace(from, to);
  log(`已隔离：${from} → ${to}`);
  return await manifestOf(from, to, facts);
}

/**
 * 把多个目录移到同卷容器 <root>\.cm-quarantine\<stamp>\<原名>。中途失败时已移动的条目照样返回，便于回滚。
 * @returns {Promise<{ok:boolean, container:string, moves:object[], error:string|null}>}
 */
async function quarantineInto(dirs, root, stamp, factsByPath = {}, log = () => {}) {
  const container = await freeName(path.join(path.resolve(root), QUAR_TAG, stamp));
  const moves = [];
  for (const dir of dirs) {
    const to = path.join(container, path.basename(dir));
    try {
      await moveDir(dir, to);
    } catch (e) {
      log(`隔离失败：${dir}：${e.message}`);
      return { ok: false, container, moves, error: e.message };
    }
    log(`已隔离：${dir} → ${to}`);
    moves.push(await manifestOf(path.resolve(dir), to, factsByPath[U.norm(dir)]));
  }
  return { ok: true, container, moves, error: null };
}

/**
 * 回滚目录隔离：先整体检查（任一原路径已被占用则全部拒绝），再逐个改回。
 * @returns {Promise<{ok:boolean, summary:string, restored:string[]}>}
 */
async function restoreMoves(moves, log = () => {}) {
  const list = Array.isArray(moves) ? moves : [];
  if (!list.length) return { ok: false, summary: '记录里没有可回滚的隔离条目', restored: [] };
  // 半途失败后重试：已经恢复过的条目（to 不存在、from 已存在）跳过，但要先确认 from 上确实是
  // 当初隔离的那一份（对象指纹）；没有指纹的旧记录无法区分，按失败报告而不是当成已恢复。
  const pending = [];
  const restored = [];
  for (const m of list) {
    const to = await lstatSafe(m.to);
    const from = await lstatSafe(m.from);
    if (!to && from) {
      if (!m.id) return { ok: false, summary: `隔离目录已不在，原路径上已有对象，但记录没有对象指纹，无法确认它就是隔离的那一份：${m.from}`, restored };
      if (!sameIdentity(m.id, await identityOf(m.from))) return { ok: false, summary: `原路径上的对象不是当初隔离的那一份（可能已被重新生成），拒绝回滚：${m.from}`, restored };
      restored.push(m.from);
      continue;
    }
    if (!to && !from) return { ok: false, summary: `隔离目录和原路径都不存在，无法判断状态：${m.to}`, restored };
    if (to && from) return { ok: false, summary: `原路径已被占用（可能已重新生成），拒绝回滚：${m.from}`, restored };
    if (m.id && !sameIdentity(m.id, await identityOf(m.to))) return { ok: false, summary: `隔离位置上的对象与记录不符（可能已被替换），拒绝回滚：${m.to}`, restored };
    pending.push(m);
  }
  for (const m of [...pending].reverse()) {
    try {
      await assertSameVolume(m.to, path.dirname(m.from));
      await renameNoReplace(m.to, m.from);
      if (m.id && !sameIdentity(m.id, await identityOf(m.from))) throw new Error(`恢复后的对象与记录不符：${m.from}`);
    } catch (e) {
      log(`回滚失败：${m.to}：${e.message}`);
      return { ok: false, summary: `部分回滚失败：${e.message}（已恢复 ${restored.length} 项）`, restored };
    }
    restored.push(m.from);
    log(`已恢复：${m.to} → ${m.from}`);
  }
  for (const c of containersOf(list)) await removeEmptyDir(c, log);
  return { ok: true, summary: `已恢复 ${restored.length} 个目录${pending.length < list.length ? `（其中 ${list.length - pending.length} 项此前已恢复）` : ''}`, restored };
}

// 容器目录 <root>\.cm-quarantine\<stamp> 与其父目录 .cm-quarantine。
function containersOf(moves) {
  const out = [];
  for (const m of moves) {
    const parent = path.dirname(m.to);
    if (path.basename(path.dirname(parent)).toLowerCase() === QUAR_TAG) out.push(parent, path.dirname(parent));
  }
  return [...new Set(out)];
}

// 只删空目录（非递归），不是空的就留着。
async function removeEmptyDir(dir, log = () => {}) {
  try {
    await fsp.rmdir(dir);
    log(`已移除空的隔离容器：${dir}`);
  } catch { /* 非空或不存在：保留 */ }
}

// ---------- 文件包装器隔离 ----------

/**
 * 原地改名 <file> → <file>.disabled-by-compter-manager。中途失败时返回已完成部分。
 * @returns {Promise<{ok:boolean, renames:{from,to}[], error:string|null}>}
 */
async function disableFiles(files, log = () => {}) {
  const renames = [];
  for (const from of files) {
    const to = `${from}${WRAPPER_TAG}`;
    try {
      const st = await lstatSafe(from);
      if (!st || !st.isFile()) throw new Error('文件不存在或不是普通文件');
      await renameNoReplace(from, to);
    } catch (e) {
      log(`隔离失败：${from}：${e.message}`);
      return { ok: false, renames, error: `${from}：${e.message}` };
    }
    renames.push({ from, to, id: await identityOf(to) });
    log(`已隔离：${from} → ${path.basename(to)}`);
  }
  return { ok: true, renames, error: null };
}

/** 回滚文件改名：任一原名已被占用则整体拒绝。 */
async function restoreRenames(renames, log = () => {}) {
  const list = Array.isArray(renames) ? renames : [];
  if (!list.length) return { ok: false, summary: '记录里没有可回滚的改名', restored: [] };
  const pending = [];
  const restored = [];
  for (const r of list) {
    if (!String(r.to).endsWith(WRAPPER_TAG)) return { ok: false, summary: `记录异常，拒绝回滚：${r.to}`, restored };
    const to = await lstatSafe(r.to);
    const from = await lstatSafe(r.from);
    if (!to && from) {
      if (!r.id) return { ok: false, summary: `隔离文件已不在，原名上已有对象，但记录没有对象指纹，无法确认它就是被隔离的那一份：${r.from}`, restored };
      if (!sameIdentity(r.id, await identityOf(r.from))) return { ok: false, summary: `原名上的对象不是当初被隔离的那一份，拒绝回滚：${r.from}`, restored };
      restored.push(r.from);
      continue;
    }
    if (!to && !from) return { ok: false, summary: `已隔离文件和原名都不存在，无法判断状态：${r.to}`, restored };
    if (to && from) return { ok: false, summary: `原名已被占用，拒绝回滚：${r.from}`, restored };
    if (r.id && !sameIdentity(r.id, await identityOf(r.to))) return { ok: false, summary: `隔离位置上的文件与记录不符（可能已被替换），拒绝回滚：${r.to}`, restored };
    pending.push(r);
  }
  for (const r of pending) {
    try {
      await renameNoReplace(r.to, r.from);
      if (r.id && !sameIdentity(r.id, await identityOf(r.from))) throw new Error(`恢复后的文件与记录不符：${r.from}`);
    } catch (e) {
      return { ok: false, summary: `部分回滚失败：${e.message}（已恢复 ${restored.length} 项）`, restored };
    }
    restored.push(r.from);
    log(`已恢复：${r.from}`);
  }
  return { ok: true, summary: `已恢复 ${restored.length} 个入口文件${pending.length < list.length ? `（其中 ${list.length - pending.length} 项此前已恢复）` : ''}`, restored };
}

// ---------- 永久删除 ----------

/** 列出目录树里所有 junction/symlink（不跟随）。超时则返回 complete=false。 */
async function listReparse(root, budgetMs) {
  const t0 = Date.now();
  const links = [];
  const queue = [root];
  while (queue.length) {
    if (Date.now() - t0 > budgetMs) return { complete: false, links };
    const dir = queue.shift();
    let ents;
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return { complete: false, links, error: `${dir}：${e.message}` }; }
    for (const ent of ents) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) links.push(full);
      else if (ent.isDirectory()) queue.push(full);
    }
  }
  return { complete: true, links };
}

// Windows 上 unlink 能删 junction 本身；目录符号链接失败时退回 rmdir（同样只删链接）。
async function removeLink(p) {
  try { await fsp.unlink(p); } catch { await fsp.rmdir(p); }
}

/**
 * 永久删除隔离目录。recorded 为执行记录中登记的隔离路径集合，不在其中的一律拒绝。
 * @returns {Promise<{ok:boolean, summary:string, removed:string[], linksRemoved:number}>}
 */
async function purge(paths, recorded, { budgetMs = 10 * 60 * 1000, log = () => {} } = {}) {
  const allow = new Set((recorded || []).map(p => U.norm(p)));
  const removed = [];
  let linksRemoved = 0;
  for (const p of paths) {
    if (!isQuarantinePath(p)) return { ok: false, summary: `不是本工具的隔离路径，拒绝删除：${p}`, removed, linksRemoved };
    if (!allow.has(U.norm(p))) return { ok: false, summary: `执行记录中没有登记这个隔离路径，拒绝删除：${p}`, removed, linksRemoved };
    const st = await lstatSafe(p);
    if (!st) return { ok: false, summary: `隔离目录不存在：${p}`, removed, linksRemoved };
    // 单个路径内的任何异常都带着「已经删掉哪些」返回：调用方要据此把删除事实写回源记录，
    // 否则界面会把「部分已删除」的隔离内容继续当成可回滚。
    try {
      if (st.isSymbolicLink()) {
        await removeLink(p);
        linksRemoved++;
        removed.push(p);
        log(`隔离路径本身是链接，只删除链接：${p}`);
        continue;
      }
      const scan = await listReparse(p, budgetMs);
      if (!scan.complete) {
        return { ok: false, summary: `无法在时限内确认 ${p} 内没有 junction/symlink，已中止删除${scan.error ? `（${scan.error}）` : ''}`, removed, linksRemoved };
      }
      for (const link of scan.links) {
        await removeLink(link);
        linksRemoved++;
      }
      if (scan.links.length) log(`已先拆除 ${scan.links.length} 个 junction/symlink（只删链接，不动目标）`);
      await fsp.rm(p, { recursive: true, force: false });
    } catch (e) {
      const summary = `永久删除中断：${p}：${e.message}（此前已删除 ${removed.length} 项）`;
      log(summary);
      return { ok: false, summary, removed, linksRemoved };
    }
    removed.push(p);
    log(`已永久删除：${p}`);
  }
  return { ok: true, summary: `已永久删除 ${removed.length} 个隔离目录`, removed, linksRemoved };
}

module.exports = {
  QUAR_TAG, WRAPPER_TAG, isQuarantinePath, quarantineInPlace, quarantineOutside, outsideContainerRoot, encodePath, quarantineMarker, quarantineInto, restoreMoves,
  containersOf, removeEmptyDir, disableFiles, restoreRenames, purge, listReparse, renameNoReplace,
};
