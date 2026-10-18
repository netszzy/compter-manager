'use strict';
// 巡检编排：按固定阶段顺序运行只读采集器，汇总为 runs/<id>/scan.json，再交给分析层。

const path = require('path');
const fsp = require('fs').promises;
const U = require('./util');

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
    phases: Object.fromEntries(Object.entries(scan.sections).map(([k, s]) => [k, s.status])),
    headline: a.headline || null,
    counts: a.counts || null,
  };
}

async function pruneRuns(keep) {
  let names = [];
  try { names = (await fsp.readdir(U.DIRS.runs)).filter(n => /^\d{8}-\d{6}$/.test(n)).sort(); } catch { return; }
  for (const name of names.slice(0, Math.max(0, names.length - keep))) {
    await fsp.rm(path.join(U.DIRS.runs, name), { recursive: true, force: true });
  }
}

/**
 * @param {object} o
 * @param {string[]} [o.phases]  只跑部分阶段；未跑的阶段沿用上一次巡检结果（标记 reused）。
 * @param {(ev:object)=>void} [o.onEvent]
 * @param {AbortSignal} [o.signal]
 * @param {boolean} [o.persist=true] false 时只返回内存结果，不写 runs/history 或触发轮换。
 */
async function runScan({ phases, onEvent = () => {}, signal, incremental = true, elevatedReliability = false, trigger = 'cli', persist = true } = {}) {
  const config = U.loadConfig();
  const loadedPrevious = await latestScan();
  const previous = loadedPrevious && !loadedPrevious.loadError ? loadedPrevious : null;
  const wanted = new Set(phases && phases.length ? phases : PHASES.map(p => p.id));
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
  };

  for (const [i, p] of PHASES.entries()) {
    if (!wanted.has(p.id)) {
      const prev = previous && previous.sections && previous.sections[p.id];
      scan.sections[p.id] = prev ? { ...prev, freshness: 'user-reuse', reusedFrom: prev.reusedFrom || previous.id } : { status: 'skipped', data: null, evidence: [], limits: [], errors: [], freshness: 'user-reuse' };
      continue;
    }
    if (signal && signal.aborted) {
      scan.sections[p.id] = { status: 'skipped', data: null, evidence: [], limits: ['巡检被取消'], errors: [] };
      continue;
    }
    onEvent({ type: 'phase', phase: p.id, title: p.title, index: i, total: PHASES.length });
    const sys = scan.sections.system;
    const systemMeasuredThisTick = !!(sys && !sys.reusedFrom && sys.status !== 'error' && sys.status !== 'skipped' && sys.data);
    const currentVolumes = systemMeasuredThisTick && Array.isArray(sys.data.volumes) ? sys.data.volumes : null;
    const ctx = U.createContext({ config, phase: p.id, onEvent, signal, previousScan: previous, incremental, currentVolumes,
      systemMeasuredThisTick, elevatedReliability, scanId: scan.id });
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
      data, evidence: ctx.evidence, limits: ctx.limits, errors: ctx.errors, freshness: ctx.freshness || 'measured',
    };
    onEvent({ type: 'phase-done', phase: p.id, status, durationMs: Date.now() - t0 });
  }

  try {
    const history = require('./history');
    scan.analysis = require('./analysis').analyze(scan, config, await history.readForScan(module.exports, { limit: 100, persist }));
  } catch (e) {
    scan.analysis = { error: String(e && e.stack || e) };
  }
  scan.finishedAt = U.nowIso();
  scan.durationMs = Date.now() - started.getTime();

  if (persist) {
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
    // 历史趋势：只追加一行关键指标到 runs/history.jsonl，不受轮换影响；写失败不影响巡检结果
    try { await require('./history').append(scan); } catch (e) { onEvent({ type: 'log', phase: 'history', message: `历史指标写入失败：${e.message}` }); }
    await pruneRuns((config.app && config.app.keepRuns) || 20);
  }
  onEvent({ type: 'done', scanId: scan.id });
  return scan;
}

module.exports = { PHASES, runScan, listRuns, loadScan, latestScan, summarize };
