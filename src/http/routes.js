'use strict';
/*
 * 本地服务的 API 路由表。鉴权、Host、同源与 Content-Type 由 server.js 在进入这里之前统一校验；
 * 这里只负责把请求映射到扫描、动作、修复与历史模块。
 *
 * API：
 *   GET  /api/ping                          -> { app, version }（无需 token，供启动脚本探测）
 *   GET  /api/state                         -> apiVersion/scanSchema、运行概况、巡检列表与任务
 *   GET  /api/scans/latest | /api/scans/:id -> scan.json
 *   GET  /api/scans/:id/report.md|evidence.md|handoff.md|handoff.json
 *   POST /api/scans {phases?, incremental?, elevatedReliability?, confirmText?} -> { jobId }
 *   GET  /api/jobs/:id?since=N              -> 任务进度与日志
 *   POST /api/jobs/:id/cancel
 *   GET  /api/actions                       -> 动作目录（含对最新巡检的可用性）
 *   POST /api/actions/:id/plan {params}     -> Plan
 *   POST /api/plans/:planId/execute {confirmText} -> { jobId }
 *   GET  /api/executions | /api/executions/:id
 *   POST /api/executions/:id/rollback {confirmText} -> { jobId }
 *   POST /api/heartbeat
 *   GET  /api/fix                           -> 自动修复级别、默认级别与分级表（2.0）
 *   POST /api/fix/run {level, dryRun, confirmText, expect} -> { jobId }
 *   GET  /api/history?limit=N               -> 历史趋势指标（runs/history.jsonl）
 *   GET  /api/ledger?scanId=<id>             -> 治理台账视图（发现生命周期/摘要/已解决）
 *   POST /api/ledger/decision {key,status,reason?,reviewAt?}
 *   POST /api/ledger/init {confirmText}
 *   GET  /api/diff?from=<id>&to=<id>       -> 两次巡检差异（默认上次 → 最新）
 *   GET/POST/DELETE /api/baseline           -> 固定基线（只做对比参照，不是清理授权）
 */

const path = require('path');
const fsp = require('fs').promises;
const U = require('../util');
const { normalizeExpect } = require('../input');
const { ok, fail, send, readBody } = require('./security');
const J = require('./jobs');
const ledgerStore = require('../ledgerStore');
const baselineStore = require('../baselineStore');
const diffScans = require('../governance/diff').diffScans;

// 「是否变更型」只由动作注册表回答（类型登记在 src/rules/actionMeta.js）。注册表加载失败或动作未知时按变更型处理。
function isMutating(actionId) {
  try { return require('../actions/catalog').isMutating(String(actionId || '')); } catch { return true; }
}

// 报告摘要与交接 JSON 需要当前台账/差异/基线；证据全文不依赖它们。
async function reportContext(scan, config) {
  let governance = null;
  try { governance = await ledgerStore.view(scan, config); } catch { /* 摘要仍可生成 */ }
  const diff = await U.readJson(path.join(U.DIRS.runs, scan.id, 'diff.json'), null);
  const baseline = await baselineStore.load().catch(() => null);
  return { governance, diff, baseline };
}

function createApiHandler({ scanner, config, port, appId, actions, touchHeartbeat }) {
  return async function handleApi(req, res, url) {
    const p = url.pathname;
    const m = (re) => p.match(re);
    let r;

    if (req.method === 'GET' && p === '/api/state') {
      const runs = await scanner.listRuns();
      return ok(res, {
        app: appId, name: config.app.name, version: U.TOOL_VERSION, pid: process.pid, port,
        apiVersion: 4, scanSchema: 2,
        latestScanId: runs.length ? runs[0].id : null, runs,
        jobs: J.runningJobs().map(j => J.jobView(j, Number.MAX_SAFE_INTEGER)),
        phases: scanner.PHASES.map(({ id, title }) => ({ id, title })),
        ledger: ledgerStore.defaults(config),
        dirs: { root: U.DIRS.root, reports: U.DIRS.reports, runs: U.DIRS.runs, logs: U.DIRS.logs, state: U.DIRS.state },
      });
    }

    if (req.method === 'GET' && p === '/api/scans/latest') {
      const scan = await scanner.latestScan();
      return scan ? ok(res, scan) : fail(res, 404, '还没有巡检记录');
    }
    if (req.method === 'GET' && (r = m(/^\/api\/scans\/(\d{8}-\d{6})$/))) {
      const scan = await scanner.loadScan(r[1]);
      return scan ? ok(res, scan) : fail(res, 404, '找不到该巡检');
    }
    if (req.method === 'GET' && (r = m(/^\/api\/scans\/(\d{8}-\d{6})\/(report|evidence|handoff)\.md$/))) {
      const scan = await scanner.loadScan(r[1]);
      if (scan && scan.loadError) return fail(res, 422, scan.loadError);
      const file = path.join(U.DIRS.runs, r[1], `${r[2]}.md`);
      let text = null;
      try { text = await fsp.readFile(file, 'utf8'); } catch {
        if (scan) {
          const report = require('../report');
          const cfg = U.loadConfig();
          if (r[2] === 'evidence') text = report.renderEvidence(scan, cfg);
          else if (r[2] === 'report') text = report.renderSummary(scan, cfg, await reportContext(scan, cfg));
          else text = report.renderHandoff(scan, cfg);
        }
      }
      return text == null ? fail(res, 404, '找不到报告') : send(res, 200, text, 'text/markdown; charset=utf-8');
    }
    if (req.method === 'GET' && (r = m(/^\/api\/scans\/(\d{8}-\d{6})\/handoff\.json$/))) {
      const scan = await scanner.loadScan(r[1]);
      if (scan && scan.loadError) return fail(res, 422, scan.loadError);
      let obj = await U.readJson(path.join(U.DIRS.runs, r[1], 'handoff.json'), null);
      if (!obj && scan) {
        const cfg = U.loadConfig();
        obj = require('../report').renderHandoffJson(scan, cfg, await reportContext(scan, cfg));
      }
      return obj == null ? fail(res, 404, '找不到交接 JSON') : ok(res, obj);
    }

    if (req.method === 'POST' && p === '/api/scans') {
      const body = await readBody(req);
      const elevatedReliability = body.elevatedReliability === true;
      if (elevatedReliability && String(body.confirmText || '') !== scanner.ELEVATED_CONFIRM) {
        return fail(res, 400, `确认短语不符，应为「${scanner.ELEVATED_CONFIRM}」`);
      }
      const conflict = J.busyConflict(true);
      if (conflict) return fail(res, 409, conflict);
      const valid = new Set(scanner.PHASES.map(x => x.id));
      if (body.phases != null && !Array.isArray(body.phases)) return fail(res, 400, 'phases 必须是阶段 id 数组');
      const requested = Array.isArray(body.phases) ? [...new Set(body.phases)] : [];
      const unknown = requested.filter(x => !valid.has(x));
      if (unknown.length) return fail(res, 400, `不支持的巡检阶段：${unknown.join('、')}；可用：${[...valid].join(', ')}`);
      const phases = requested;
      if (elevatedReliability && requested.length && !phases.includes('health')) {
        return fail(res, 400, '一次性可靠性采集需要把 health 包含在本次巡检阶段中');
      }
      const job = J.createJob('scan', phases.length && phases.length < valid.size ? `局部巡检（${phases.length} 个阶段）` : '完整只读巡检');
      job.phaseTotal = scanner.PHASES.length;
      J.pushLine(job, '开始只读巡检：不安装、不删除、不停止进程、不改 Git 状态。');
      scanner.runScan({
        phases,
        incremental: body.incremental !== false,
        elevatedReliability,
        elevatedConfirm: String(body.confirmText || ''),
        trigger: 'ui',
        signal: job.controller.signal,
        onEvent: ev => {
          if (ev.type === 'phase') {
            job.phase = ev.phase; job.phaseTitle = ev.title; job.phaseIndex = ev.index; job.pct = null;
            J.pushLine(job, `阶段 ${ev.index + 1}/${ev.total}：${ev.title}`);
          } else if (ev.type === 'phase-done') {
            J.pushLine(job, `  完成 ${ev.phase}：${ev.status}，${Math.round(ev.durationMs / 100) / 10} 秒`);
          } else if (ev.type === 'progress') {
            job.pct = ev.pct;
            if (ev.message) job.progressMessage = ev.message;
          } else if (ev.type === 'log' && ev.message) {
            J.pushLine(job, `  ${ev.message}`);
          }
        },
      }).then(scan => {
        J.finishJob(job, job.controller.signal.aborted ? 'cancelled' : 'succeeded', { scanId: scan.id });
      }).catch(e => J.finishJob(job, 'failed', null, e));
      return ok(res, { jobId: job.id });
    }

    if (req.method === 'GET' && (r = m(/^\/api\/jobs\/(\d+)$/))) {
      const job = J.jobs.get(r[1]);
      return job ? ok(res, J.jobView(job, Number(url.searchParams.get('since') || 0))) : fail(res, 404, '任务不存在');
    }
    if (req.method === 'POST' && (r = m(/^\/api\/jobs\/(\d+)\/cancel$/))) {
      const job = J.jobs.get(r[1]);
      if (!job) return fail(res, 404, '任务不存在');
      if (job.status !== 'running') return fail(res, 400, '任务已结束，不能取消');
      if (job.kind !== 'scan') return fail(res, 400, '变更型动作开始后不支持中途取消，以免留下半完成状态');
      job.controller.abort();
      J.pushLine(job, '已请求取消，当前阶段结束后停止。');
      return ok(res, { ok: true });
    }

    if (req.method === 'GET' && p === '/api/actions') {
      const scan = await scanner.latestScan();
      return ok(res, await actions().listActions(scan, U.loadConfig()));
    }
    if (req.method === 'POST' && (r = m(/^\/api\/actions\/([a-z0-9.-]+)\/plan$/))) {
      const body = await readBody(req);
      try {
        const plan = await actions().createPlan(r[1], body.params || {});
        return ok(res, plan);
      } catch (e) {
        return fail(res, 400, e.message);
      }
    }
    if (req.method === 'POST' && (r = m(/^\/api\/plans\/([a-f0-9]+)\/execute$/))) {
      const body = await readBody(req);
      // 是否变更型以服务端保存的计划为准，不信任客户端传来的 actionId。
      const plan = await U.readJson(path.join(U.DIRS.actions, 'plans', `${r[1]}.json`));
      if (!plan) return fail(res, 404, '计划不存在或已过期，请重新生成');
      const mutating = isMutating(plan.actionId);
      const conflict = J.busyConflict(mutating);
      if (conflict) return fail(res, 409, conflict);
      const job = J.createJob('action', plan.title || plan.summary || plan.actionId, { mutating, planId: r[1], actionId: plan.actionId });
      const io = { log: line => J.pushLine(job, line) };
      Promise.resolve()
        .then(() => actions().executePlan(r[1], String(body.confirmText || ''), io))
        .then(rec => J.finishJob(job, rec && rec.status === 'succeeded' ? 'succeeded' : 'failed', rec,
          rec && rec.status !== 'succeeded' ? (rec.error || rec.summary || rec.status) : null))
        .catch(e => J.finishJob(job, 'failed', null, e));
      return ok(res, { jobId: job.id });
    }
    if (req.method === 'GET' && p === '/api/executions') {
      return ok(res, await actions().history());
    }
    if (req.method === 'GET' && (r = m(/^\/api\/executions\/([a-f0-9]+)$/))) {
      const rec = await actions().getExecution(r[1]);
      return rec ? ok(res, rec) : fail(res, 404, '找不到执行记录');
    }
    if (req.method === 'POST' && (r = m(/^\/api\/executions\/([a-f0-9]+)\/rollback$/))) {
      const body = await readBody(req);
      const conflict = J.busyConflict(true);
      if (conflict) return fail(res, 409, conflict);
      const job = J.createJob('rollback', `回滚 ${r[1].slice(0, 6)}`);
      const io = { log: line => J.pushLine(job, line) };
      Promise.resolve()
        .then(() => actions().rollback(r[1], String(body.confirmText || ''), io))
        .then(out => J.finishJob(job, out && out.ok ? 'succeeded' : 'failed', out, out && !out.ok ? out.summary : null))
        .catch(e => J.finishJob(job, 'failed', null, e));
      return ok(res, { jobId: job.id });
    }

    if (req.method === 'GET' && p === '/api/fix') {
      const F = require('../autofix');
      return ok(res, { defaultLevel: F.configLevel(U.loadConfig()), levels: F.levels(), policy: F.policyTable(require('../actions/catalog').DEFS) });
    }
    if (req.method === 'POST' && p === '/api/fix/run') {
      const F = require('../autofix');
      const body = await readBody(req);
      const level = String(body.level || '');
      if (!F.LEVELS.includes(level)) return fail(res, 400, '没有这个修复级别');
      const dryRun = body.dryRun !== false;
      if (!dryRun && level === 'off') return fail(res, 400, '自动修复级别为 off，只能预演');
      if (!dryRun && String(body.confirmText || '') !== F.CONFIRM[level]) return fail(res, 400, `确认短语不符，应为「${F.CONFIRM[level]}」`);
      // 执行必须带预演清单：只做你看过计划的动作
      if (!dryRun && !Array.isArray(body.expect)) return fail(res, 400, '执行必须附带预演清单');
      const conflict = J.busyConflict(true);
      if (conflict) return fail(res, 409, conflict);
      const job = J.createJob('fix', `${dryRun ? '预演' : '执行'}${F.LEVEL_TITLE[level]}级自动修复`);
      job.phaseTotal = 0;
      const io = { log: line => J.pushLine(job, line) };
      F.runFix(level, {
        dryRun, confirmText: String(body.confirmText || ''), io, signal: job.controller.signal,
        expect: normalizeExpect(body.expect),
        onEvent: ev => { if (ev.type === 'phase') { job.phaseTitle = `复扫：${ev.title}`; J.pushLine(job, `复扫 ${ev.title}`); } },
      }).then(out => J.finishJob(job, out.aborted || out.items.some(x => ['failed', 'verify-failed', 'rejected', 'heal-failed'].includes(x.status)) ? 'failed' : 'succeeded', out))
        .catch(e => J.finishJob(job, 'failed', null, e));
      return ok(res, { jobId: job.id });
    }
    if (req.method === 'GET' && p === '/api/history') {
      const H = require('../history');
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 30) || 30, 1), 500);
      return ok(res, await H.read({ limit }));
    }

    if (req.method === 'GET' && p === '/api/ledger') {
      const scanId = url.searchParams.get('scanId');
      if (scanId && !/^\d{8}-\d{6}$/.test(scanId)) return fail(res, 400, '巡检编号形态不对');
      const scan = scanId ? await scanner.loadScan(scanId) : await scanner.latestScan();
      if (!scan) return fail(res, 404, scanId ? '找不到该巡检' : '还没有巡检记录');
      const view = await ledgerStore.view(scan, config);
      return ok(res, { ...view, scanId: scan.id });
    }
    if (req.method === 'POST' && p === '/api/ledger/decision') {
      const body = await readBody(req);
      const scan = await scanner.latestScan();
      if (!scan) return fail(res, 404, '还没有巡检记录');
      try {
        const out = await ledgerStore.decide(body.key, { status: body.status, reason: body.reason, reviewAt: body.reviewAt }, { scan, config });
        return ok(res, { key: out.entry.key, status: out.entry.status, reason: out.entry.reason, reviewAt: out.entry.reviewAt, summary: out.summary });
      } catch (e) {
        return fail(res, e.code === 'LEDGER_LOCK_TIMEOUT' ? 409 : 400, e.message);
      }
    }
    if (req.method === 'POST' && p === '/api/ledger/init') {
      const body = await readBody(req);
      const scan = await scanner.latestScan();
      if (!scan) return fail(res, 404, '还没有巡检记录');
      try {
        const out = await ledgerStore.init(scan, { config, confirmText: String(body.confirmText || '') });
        return ok(res, { scanId: scan.id, summary: out.summary, entries: Object.keys(out.ledger.entries).length });
      } catch (e) {
        return fail(res, e.code === 'LEDGER_LOCK_TIMEOUT' ? 409 : 400, e.message);
      }
    }

    if (req.method === 'GET' && p === '/api/diff') {
      const fromId = url.searchParams.get('from');
      const toId = url.searchParams.get('to');
      const to = toId ? await scanner.loadScan(toId) : await scanner.latestScan();
      if (!to) return fail(res, 404, toId ? '找不到目标巡检' : '还没有巡检记录');
      let from = null;
      if (fromId) {
        from = await scanner.loadScan(fromId);
        if (!from) return fail(res, 404, '找不到源巡检');
      } else {
        const runs = await scanner.listRuns();
        const idx = runs.findIndex(r => r.id === to.id);
        const prev = idx >= 0 ? runs[idx + 1] : null;
        if (prev) from = await scanner.loadScan(prev.id);
      }
      return ok(res, diffScans(from, to));
    }
    if (req.method === 'GET' && p === '/api/baseline') {
      const b = await baselineStore.load();
      if (!b) return ok(res, null);
      const scan = await scanner.loadScan(b.scanId);
      return ok(res, { ...b, available: !!scan, headline: scan && scan.analysis ? scan.analysis.headline : null });
    }
    if (req.method === 'POST' && p === '/api/baseline') {
      const body = await readBody(req);
      const scan = await scanner.loadScan(body.scanId);
      if (!scan) return fail(res, 404, '找不到该巡检');
      if (scan.aborted) return fail(res, 400, '被取消的巡检不能设为基线');
      try { return ok(res, await baselineStore.set(body.scanId, { label: body.label, note: body.note })); } catch (e) { return fail(res, 400, e.message); }
    }
    if (req.method === 'DELETE' && p === '/api/baseline') {
      await baselineStore.clear();
      return ok(res, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/heartbeat') {
      touchHeartbeat();
      return ok(res, { ok: true });
    }

    return fail(res, 404, '未知接口');
  };
}

module.exports = { createApiHandler, isMutating };
