'use strict';
// 巡检编排：按固定阶段顺序运行只读采集器，汇总为 runs/<id>/scan.json，再交给分析层。

const path = require('path');
const fsp = require('fs').promises;
const U = require('./util');
const runs = require('./runs');

// 提权可靠性采集的逐字确认短语：唯一的真源在编排层，CLI 与服务端只是把它转交进来。
const ELEVATED_CONFIRM = require('../web/shared/phrases.js').ELEVATED_RELIABILITY_CONFIRM;

// 阶段顺序即工作流顺序（进程快照尽早采样，重 IO 的 git/space 放最后），id 与标题以共享的区块表为准；
// 每个区块的采集器是 collectors/<id>.js。
const PHASES = require('../web/shared/sections.js').SECTIONS
  .map(s => ({ id: s.id, title: s.title, module: `./collectors/${s.id}` }));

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

/** 只有成功读取且未被取消的巡检才能作为未选阶段的复用基线。 */
const usablePrevious = scan => (scan && !scan.loadError && scan.aborted !== true ? scan : null);

// 巡检存储（listRuns/loadScan/latestScan/pruneRuns/referencedRunIds）已迁到 src/runs.js；
// 这里保留同名 re-export，调用方（cli/server/autofix/回放脚本）路径不变。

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
  const loadedPrevious = await runs.latestScan();
  const previous = usablePrevious(loadedPrevious);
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
  const scanId = await runs.allocateScanId(started, { reserve: persist !== false });
  const scan = {
    schema: require('./schema').SCAN_SCHEMA,
    id: scanId,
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
      scan.sections[p.id] = prev ? { ...prev, freshness: 'user-reuse', reusedFrom: prev.reusedFrom || previous.id } : { status: 'skipped', data: null, evidence: [], limits: [], errors: [], freshness: 'unknown' };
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
      // 采集失败/无数据时不能默认成「本次实测」；只有成功且有 data 才接受 measured。
      freshness: ctx.freshness || (status === 'ok' && data != null ? 'measured' : 'unknown'),
      // 只有「用户未选该阶段而整段沿用」才写 reusedFrom；卷稳定复用按契约不设置。
      reusedFrom: ctx.freshness === 'user-reuse' ? ((previous && previous.id) || ctx.reusedFrom || null) : null,
    };
    onEvent({ type: 'phase-done', phase: p.id, status, durationMs: Date.now() - t0 });
  }

  scan.aborted = !!(signal && signal.aborted) || abortedSkipped > 0;
  if (scan.aborted) scan.abortedSkippedPhases = abortedSkipped;

  try {
    const history = require('./history');
    // 可用性注入：分析层只表达意图，布尔闸门统一由动作注册表判断（4.4）。
    const availability = (id, params) => require('./actions').checkAvailable(id, params, scan, config);
    scan.analysis = require('./analysis').analyze(scan, config, await history.readForScan(module.exports, { limit: 100, persist }), availability);
  } catch (e) {
    scan.analysis = { error: String(e && e.stack || e) };
  }
  scan.finishedAt = U.nowIso();
  scan.durationMs = Date.now() - started.getTime();

  if (persist && !emptySelection) {
    let governance = null;
    let diff = null;
    // 台账只更新「完成且未取消、分析成功」的持久化巡检；写失败不影响 scan.json/报告/历史。
    if (!scan.aborted && scan.analysis && !scan.analysis.error) {
      try {
        const g = await require('./ledgerStore').applyScan(scan, config);
        if (g) onEvent({ type: 'log', phase: 'ledger', message: `台账已更新：新增 ${g.added}、解决 ${g.resolved}、重新出现 ${g.reopened}` });
        if (g && g.recovered) onEvent({ type: 'log', phase: 'ledger', message: `台账文件损坏，已备份到 ${g.backup || '（备份失败）'} 并以空台账重建；旧生命周期需人工核对` });
        governance = await require('./ledgerStore').view(scan, config);
      } catch (e) {
        onEvent({ type: 'log', phase: 'ledger', message: `台账更新失败：${e.message}` });
      }
    }
    const dir = path.join(U.DIRS.runs, scan.id);
    await U.writeJsonAtomic(path.join(dir, 'scan.json'), scan);
    await U.writeJsonAtomic(path.join(dir, 'summary.json'), summarize(scan));
    if (!scan.aborted) {
      try {
        diff = require('./governance/diff').diffScans(previous, scan);
        await U.writeJsonAtomic(path.join(dir, 'diff.json'), diff);
      } catch (e) {
        onEvent({ type: 'log', phase: 'diff', message: `巡检差异生成失败：${e.message}` });
      }
    }
    try {
      const report = require('./report');
      const baseline = await require('./baselineStore').load().catch(() => null);
      const ctx = { governance, diff, baseline };
      await fsp.writeFile(path.join(dir, 'report.md'), report.renderSummary(scan, config, ctx), 'utf8');
      await fsp.writeFile(path.join(dir, 'evidence.md'), report.renderEvidence(scan, config), 'utf8');
      await fsp.writeFile(path.join(dir, 'handoff.md'), report.renderHandoff(scan, config), 'utf8');
      await fsp.writeFile(path.join(dir, 'handoff.json'), JSON.stringify(report.renderHandoffJson(scan, config, ctx), null, 2) + '\n', 'utf8');
    } catch (e) {
      onEvent({ type: 'log', phase: 'report', message: `报告生成失败：${e.message}` });
    }
    // 历史趋势：只追加一行关键指标到 runs/history.jsonl，不受轮换影响；写失败不影响巡检结果。
    // 被取消的巡检不追加：否则趋势序列会出现「高风险 0 条 / A 级 null」的可疑点，被 compare 当正常基线。
    if (scan.aborted) onEvent({ type: 'log', phase: 'history', message: '本次巡检已被取消，不追加历史趋势（避免把中断当基线）' });
    else if (scan.analysis && scan.analysis.error) onEvent({ type: 'log', phase: 'history', message: '分析未完成，不追加历史趋势（避免把未知写成 0）' });
    else {
      try { await require('./history').append(scan); } catch (e) { onEvent({ type: 'log', phase: 'history', message: `历史指标写入失败：${e.message}` }); }
    }
    try {
      const pruned = await runs.pruneRuns((config.app && config.app.keepRuns) || 20);
      if (pruned && pruned.error) onEvent({ type: 'log', phase: 'runs', message: `轮换未执行：无法确认引用关系（${pruned.error}）` });
      else if (pruned && pruned.held) onEvent({ type: 'log', phase: 'runs', message: `轮换保留 ${pruned.held} 个被历史或变更凭证引用的旧巡检，未删除` });
    } catch (e) {
      onEvent({ type: 'log', phase: 'runs', message: `巡检轮换失败：${e.message}` });
    }
  }
  onEvent({ type: 'done', scanId: scan.id });
  return scan;
}

module.exports = {
  PHASES, ELEVATED_CONFIRM, runScan, summarize, usablePrevious,
  listRuns: runs.listRuns, loadScan: runs.loadScan, latestScan: runs.latestScan,
  pruneRuns: runs.pruneRuns, referencedRunIds: runs.referencedRunIds,
};
