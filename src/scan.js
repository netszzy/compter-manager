'use strict';
// 巡检编排：按固定阶段顺序运行只读采集器，汇总为 runs/<id>/scan.json，再交给分析层。

const path = require('path');
const fsp = require('fs').promises;
const U = require('./util');

// 提权可靠性采集的逐字确认短语：唯一的真源在编排层，CLI 与服务端只是把它转交进来。
const ELEVATED_CONFIRM = '采集磁盘可靠性计数';

// 阶段顺序即工作流顺序：进程快照尽早采样，重 IO 的 git/space 放最后。
const PHASES = [
  { id: 'system', title: '系统与磁盘', module: './collectors/system' },
  { id: 'processes', title: '进程与启动项', module: './collectors/processes' },
  { id: 'devenv', title: '开发环境', module: './collectors/devenv' },
  { id: 'agents', title: 'Agent 安装与入口', module: './collectors/agents' },
  { id: 'git', title: '项目、Git 与 Worktree', module: './collectors/git' },
  { id: 'space', title: '缓存与空间', module: './collectors/space' },
  { id: 'health', title: '硬件健康', module: './collectors/health' },
];

async function listRuns() {
  let names = [];
  try { names = await fsp.readdir(U.DIRS.runs); } catch { return []; }
  const runs = [];
  for (const name of names.sort().reverse()) {
    const meta = await U.readJson(path.join(U.DIRS.runs, name, 'summary.json'));
    if (meta) runs.push(meta);
  }
  return runs;
}

async function loadScan(id) {
  if (!/^\d{8}-\d{6}$/.test(id)) return null;
  const scan = await U.readJson(path.join(U.DIRS.runs, id, 'scan.json'));
  return scan ? require('./schema').migrateScan(scan) : null;
}

async function latestScan() {
  const runs = await listRuns();
  return runs.length ? loadScan(runs[0].id) : null;
}

function summarize(scan) {
  const a = scan.analysis || {};
  return {
    id: scan.id,
    startedAt: scan.startedAt,
    finishedAt: scan.finishedAt,
    durationMs: scan.durationMs,
    // 被取消的巡检不是正常样本：留痕里要一眼看出，趋势与基线都要排除它。
    aborted: scan.aborted === true,
    trigger: (scan.options && scan.options.trigger) || null,
    phases: Object.fromEntries(Object.entries(scan.sections).map(([k, s]) => [k, s.status])),
    headline: a.headline || null,
    counts: a.counts || null,
  };
}

const RUN_ID_RE = /^\d{8}-\d{6}$/;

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

/**
 * @param {object} o
 * @param {string[]} [o.phases]  只跑部分阶段；未跑的阶段沿用上一次巡检结果（标记 reused）。
 *                               未识别的阶段 id 直接抛错，避免手误产出「全部沿用」的伪巡检。
 * @param {(ev:object)=>void} [o.onEvent]
 * @param {AbortSignal} [o.signal]
 * @param {boolean} [o.persist=true] false 时只返回内存结果，不写 runs/history 或触发轮换。
 *        被取消（signal aborted）或阶段选择为空时，即使 persist=true 也不追加历史趋势。
 */
async function runScan({ phases, onEvent = () => {}, signal, incremental = true, elevatedReliability = false, elevatedConfirm = '', trigger = 'cli', persist = true } = {}) {
  // 提权采集必须由这里把关：此前确认短语只在 CLI 与服务端各查一遍，
  // 任何其它调用方直接 runScan({ elevatedReliability: true }) 就能弹 UAC。
  if (elevatedReliability === true && String(elevatedConfirm) !== ELEVATED_CONFIRM) {
    throw Object.assign(new Error(`提权可靠性采集必须由调用方给出确认短语「${ELEVATED_CONFIRM}」`), { code: 'CONFIRM_MISMATCH' });
  }
  const config = U.loadConfig();
  const loadedPrevious = await latestScan();
  const previous = loadedPrevious && !loadedPrevious.loadError ? loadedPrevious : null;
  // 阶段白名单在这里也要判一次：手误写成 sysem 时，旧实现会让每个区块都走「沿用上次」，
  // 产出一条全部 reused 的伪巡检还写进历史。宁可当场报错，不产出看起来像实测的东西。
  const known = new Set(PHASES.map(p => p.id));
  const requested = Array.isArray(phases) ? phases.map(String) : (phases == null ? [] : [String(phases)]);
  const unknown = [...new Set(requested.filter(id => !known.has(id)))];
  if (unknown.length) {
    throw new Error(`不认识的巡检阶段：${unknown.join('、')}；可用：${[...known].join(' / ')}`);
  }
  const wanted = new Set(requested.length ? requested : [...known]);
  // 显式点了阶段但一个都没落到实测上（上面已拦未识别 id，这里是双保险）：拒绝持久化。
  const emptySelection = requested.length > 0 && wanted.size === 0;
  const started = new Date();
  const scan = {
    schema: require('./schema').SCAN_SCHEMA,
    id: U.stamp(started),
    toolVersion: U.TOOL_VERSION,
    startedAt: started.toISOString(),
    finishedAt: null,
    durationMs: null,
    host: { computerName: process.env.COMPUTERNAME || null, user: process.env.USERNAME || null },
    options: { phases: [...wanted], incremental: !!incremental, elevatedReliability: !!elevatedReliability, trigger },
    sections: {},
    analysis: null,
    aborted: false,
  };

  let abortedSkipped = 0;
  for (const [i, p] of PHASES.entries()) {
    if (!wanted.has(p.id)) {
      const prev = previous && previous.sections && previous.sections[p.id];
      scan.sections[p.id] = prev ? { ...prev, freshness: 'user-reuse', reusedFrom: prev.reusedFrom || previous.id } : { status: 'skipped', data: null, evidence: [], limits: [], errors: [], freshness: 'user-reuse' };
      continue;
    }
    if (signal && signal.aborted) {
      abortedSkipped++;
      scan.sections[p.id] = { status: 'skipped', data: null, evidence: [], limits: ['巡检被取消'], errors: [], aborted: true, freshness: 'unknown' };
      continue;
    }
    onEvent({ type: 'phase', phase: p.id, title: p.title, index: i, total: PHASES.length });
    const sys = scan.sections.system;
    const systemMeasuredThisTick = !!(sys && !sys.reusedFrom && sys.status !== 'error' && sys.status !== 'skipped' && sys.data);
    const currentVolumes = systemMeasuredThisTick && Array.isArray(sys.data.volumes) ? sys.data.volumes : null;
    const ctx = U.createContext({ config, phase: p.id, onEvent, signal, previousScan: previous, incremental, currentVolumes,
      systemMeasuredThisTick, elevatedReliability, scanId: scan.id, sections: scan.sections });
    const t0 = Date.now();
    let data = null, status = 'ok';
    try {
      data = await require(p.module).run(ctx);
      if (ctx.errors.length) status = 'partial';
    } catch (e) {
      status = 'error';
      ctx.addError('collector', e);
    }
    scan.sections[p.id] = {
      status, startedAt: new Date(t0).toISOString(), durationMs: Date.now() - t0,
      data, evidence: ctx.evidence, limits: ctx.limits, errors: ctx.errors,
      freshness: ctx.freshness || 'measured',
      // 区块整体沿用上一轮时要把来源透传出去：下游一律按 reusedFrom 拒绝把复用当核验。
      reusedFrom: ctx.freshness === 'volume-stable-reuse' ? ((previous && previous.id) || ctx.reusedFrom || null) : null,
    };
    onEvent({ type: 'phase-done', phase: p.id, status, durationMs: Date.now() - t0 });
  }

  scan.aborted = !!(signal && signal.aborted) || abortedSkipped > 0;
  if (scan.aborted) scan.abortedSkippedPhases = abortedSkipped;

  try {
    const history = require('./history');
    scan.analysis = require('./analysis').analyze(scan, config, await history.readForScan(module.exports, { limit: 100, persist }));
  } catch (e) {
    scan.analysis = { error: String(e && e.stack || e) };
  }
  scan.finishedAt = U.nowIso();
  scan.durationMs = Date.now() - started.getTime();

  if (persist && !emptySelection) {
    const dir = path.join(U.DIRS.runs, scan.id);
    await U.writeJsonAtomic(path.join(dir, 'scan.json'), scan);
    await U.writeJsonAtomic(path.join(dir, 'summary.json'), summarize(scan));
    try {
      const report = require('./report');
      await fsp.writeFile(path.join(dir, 'report.md'), report.renderMarkdown(scan, config), 'utf8');
      await fsp.writeFile(path.join(dir, 'handoff.md'), report.renderHandoff(scan, config), 'utf8');
    } catch (e) {
      onEvent({ type: 'log', phase: 'report', message: `报告生成失败：${e.message}` });
    }
    // 历史趋势：只追加一行关键指标到 runs/history.jsonl，不受轮换影响；写失败不影响巡检结果。
    // 被取消的巡检不追加：否则趋势序列会出现「高风险 0 条 / A 级 null」的可疑点，被 compare 当正常基线。
    if (scan.aborted) onEvent({ type: 'log', phase: 'history', message: '本次巡检已被取消，不追加历史趋势（避免把中断当基线）' });
    else {
      try { await require('./history').append(scan); } catch (e) { onEvent({ type: 'log', phase: 'history', message: `历史指标写入失败：${e.message}` }); }
    }
    try {
      const pruned = await pruneRuns((config.app && config.app.keepRuns) || 20);
      if (pruned && pruned.held) onEvent({ type: 'log', phase: 'runs', message: `轮换保留 ${pruned.held} 个被历史或变更凭证引用的旧巡检，未删除` });
    } catch (e) {
      onEvent({ type: 'log', phase: 'runs', message: `巡检轮换失败：${e.message}` });
    }
  }
  onEvent({ type: 'done', scanId: scan.id });
  return scan;
}

module.exports = { PHASES, ELEVATED_CONFIRM, runScan, listRuns, loadScan, latestScan, summarize, pruneRuns, referencedRunIds };
