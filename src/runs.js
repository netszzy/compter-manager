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
 * 分配巡检编号（YYYYMMDD-HHmmss）。用 mkdir 原子预留 runs/<id>/：两个进程在同一秒启动时，
 * 只有一个能建出目录，另一个等下一秒再取，不会出现两个进程拿到同一个编号、后写覆盖先写。
 * 预演等不落盘的巡检不预留目录（reserve:false），避免留下空目录。
 * 不改格式：所有正则、历史数据与前端链接都依赖这 15 个字符。
 */
async function allocateScanId(started = new Date(), { reserve = true } = {}) {
  let d = new Date(started.getTime());
  if (reserve) await fsp.mkdir(U.DIRS.runs, { recursive: true });
  for (let i = 0; i < 5; i++) {
    const id = U.stamp(d);
    if (id !== lastAllocated) {
      if (reserve) {
        try {
          // 原子占号：EEXIST 说明另一个进程（或上一次巡检）已经占用了这一秒。
          await fsp.mkdir(path.join(U.DIRS.runs, id));
          lastAllocated = id;
          return id;
        } catch (e) {
          if (e.code !== 'EEXIST') throw e;
        }
      } else if (!(await U.exists(path.join(U.DIRS.runs, id)))) {
        lastAllocated = id;
        return id;
      }
    }
    // 等到这一秒过去后再试下一秒：编号仍是真实时间戳，不是凭空往后编号。
    await new Promise(r => setTimeout(r, 1010 - d.getMilliseconds()));
    d = new Date(d.getTime() + 1000);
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
    // 取消的巡检是中断残局，不能当作动作可用性与保护闸门的「最新现场」。
    if (scan && !scan.loadError && scan.aborted !== true) return scan;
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
  // 引用来源读不到时不能当作「没有引用」继续删；只有 ENOENT 才算确实不存在。
  const readJsonStrict = async file => {
    let text;
    try { text = await fsp.readFile(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  };
  const readdirStrict = async dir => {
    try { return await fsp.readdir(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  };
  for (const row of await history.read({ includeAborted: true, strict: true })) add(row && row.id);
  // 固定基线的巡检即使早于 keepRuns 也不能删：删了就无法解释「与基线相比」。
  const baseline = await readJsonStrict(path.join(U.DIRS.state, 'baseline.json'));
  add(baseline && baseline.scanId);
  for (const dir of [U.DIRS.actions, path.join(U.DIRS.actions, 'plans')]) {
    for (const n of await readdirStrict(dir)) {
      if (!/\.json$/i.test(n)) continue;
      const rec = await readJsonStrict(path.join(dir, n));
      if (!rec || typeof rec !== 'object') continue;
      add(rec.scanId);
      add(rec.plan && rec.plan.scanId);
      add(rec.params && rec.params.scanId);
    }
  }
  for (const n of await readdirStrict(U.DIRS.reports)) {
    const m = RUN_ID_RE.exec(n);
    if (m) add(m[0]);                       // 导出文件名里就带巡检编号
    if (!/\.json$/i.test(n)) continue;
    const rec = await readJsonStrict(path.join(U.DIRS.reports, n));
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
  let held;
  try { held = await referencedRunIds(require('./history')); } catch (e) {
    // 引用来源读不出时本轮不删任何巡检：宁可晚点轮换，也不能删掉仍被历史/凭证引用的记录。
    return { deleted: 0, held: 0, error: e && e.message ? e.message : String(e) };
  }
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
