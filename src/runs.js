'use strict';
// 巡检存储（自 scan.js 拆出，Phase 2）：列出、读取、轮换 runs/<id>/。
// 放在 L1 是为了让动作层读取最新巡检时不再向上依赖编排层 scan.js。

const path = require('path');
const fsp = require('fs').promises;
const U = require('./util');

const RUN_ID_RE = /^\d{8}-\d{6}$/;

// 同一进程内已分配过的编号：两次巡检在同一秒启动时，第二个要等到下一秒，
// 否则后写的 scan.json 会覆盖先写的（编号是唯一的目录名）。
let lastAllocated = null;

/**
 * 分配巡检编号（YYYYMMDD-HHmmss）。已有同名 run 目录或本进程刚分配过，就等到下一秒再取。
 * 不改格式：所有正则、历史数据与前端链接都依赖这 15 个字符。
 *
 * 局限：这里只防「同一进程」和「已有目录」两种冲突。两个进程在同一秒各自启动、
 * 且都还没写出 runs/<id>/ 时仍可能撞号（服务端用 busyConflict 串行化扫描，CLI 没有锁）。
 * 单人本机工具按「别同时开两个 scan」使用；真要彻底消除，得把编号目录改成 wx 预留。
 */
async function allocateScanId(started = new Date()) {
  let d = new Date(started.getTime());
  for (let i = 0; i < 5; i++) {
    const id = U.stamp(d);
    const taken = id === lastAllocated || await U.exists(path.join(U.DIRS.runs, id));
    if (!taken) { lastAllocated = id; return id; }
    await new Promise(r => setTimeout(r, 1010 - d.getMilliseconds()));
    d = new Date();
  }
  throw new Error('无法分配巡检编号：连续 5 次都与已有巡检冲突');
}

async function listRuns() {
  let names = [];
  try { names = await fsp.readdir(U.DIRS.runs); } catch { return []; }
  const runs = [];
  // 只认规范编号目录，并核对 summary 自述的 id：少了这一步，任意带 summary.json 的目录都会混进列表。
  for (const name of names.filter(n => RUN_ID_RE.test(n)).sort().reverse()) {
    const meta = await U.readJson(path.join(U.DIRS.runs, name, 'summary.json'));
    if (meta && meta.id === name) runs.push(meta);
  }
  return runs;
}

async function loadScan(id) {
  if (!RUN_ID_RE.test(String(id || ''))) return null;
  const scan = await U.readJson(path.join(U.DIRS.runs, id, 'scan.json'));
  // 目录名与内容自述不一致时不能把它当作这条巡检（复制/损坏都可能造成）。
  if (!scan || scan.id !== id) return null;
  return require('./schema').migrateScan(scan);
}

async function latestScan() {
  const runs = await listRuns();
  // 最新一条损坏/不支持的 schema 不能挡住更早的有效巡检。
  for (const meta of runs) {
    const scan = await loadScan(meta.id);
    if (scan && !scan.loadError) return scan;
  }
  return null;
}

/**
 * 收集「不许删」的 run id：历史行、执行记录、待执行计划、reports 里的导出凭证。
 * 这里只做只读扫描，不 require('./actions')：动作层会拉起目录/闸门等实现，轮换用不上它，
 * 直接按同一套文件命名规则读 id 更安全（读不到就当作没有引用，删除动作本身仍受 keepRuns 约束）。
 */
async function referencedRunIds(history) {
  const ids = new Set();
  const add = v => { const s = String(v || ''); if (RUN_ID_RE.test(s)) ids.add(s); };
  try {
    for (const row of await history.read({ includeAborted: true })) add(row && row.id);
  } catch { /* 历史读不出时只按其余凭证保护，不阻断轮换 */ }
  // 固定基线的巡检即使早于 keepRuns 也不能删：删了就无法解释「与基线相比」。
  try {
    const baseline = await U.readJson(path.join(U.DIRS.state, 'baseline.json'));
    add(baseline && baseline.scanId);
  } catch { /* 基线读不出时只按其余凭证保护 */ }
  for (const dir of [U.DIRS.actions, path.join(U.DIRS.actions, 'plans')]) {
    let names = [];
    try { names = await fsp.readdir(dir); } catch { continue; }
    for (const n of names) {
      if (!/\.json$/i.test(n)) continue;
      const rec = await U.readJson(path.join(dir, n));
      if (!rec || typeof rec !== 'object') continue;
      add(rec.scanId);
      add(rec.plan && rec.plan.scanId);
      add(rec.params && rec.params.scanId);
    }
  }
  let names = [];
  try { names = await fsp.readdir(U.DIRS.reports); } catch { names = []; }
  for (const n of names) {
    const m = RUN_ID_RE.exec(n);
    if (m) add(m[0]);                       // 导出文件名里就带巡检编号
    if (!/\.json$/i.test(n)) continue;
    const rec = await U.readJson(path.join(U.DIRS.reports, n));
    if (!rec || typeof rec !== 'object') continue;
    add(rec.beforeScanId);
    add(rec.afterScanId);
    for (const it of Array.isArray(rec.items) ? rec.items : []) add(it && it.rescan && it.rescan.scanId);
  }
  return ids;
}

async function pruneRuns(keep) {
  let names = [];
  try { names = (await fsp.readdir(U.DIRS.runs)).filter(n => RUN_ID_RE.test(n)).sort(); } catch { return { deleted: 0, held: 0 }; }
  const excess = Math.max(0, names.length - keep);
  if (excess <= 0) return { deleted: 0, held: 0 };
  const held = await referencedRunIds(require('./history'));
  let deleted = 0, keptByReference = 0;
  for (const name of names.slice(0, excess)) {
    // 被历史趋势或变更凭证引用的 run 不能删：删掉就没有人能对上那次结论与那次变更的来源。
    if (held.has(name)) { keptByReference++; continue; }
    await fsp.rm(path.join(U.DIRS.runs, name), { recursive: true, force: true });
    deleted++;
  }
  return { deleted, held: keptByReference };
}

module.exports = { RUN_ID_RE, listRuns, loadScan, latestScan, referencedRunIds, pruneRuns, allocateScanId };
