'use strict';
// 动作生命周期：计划（只读）→ 逐字确认 → 占锁后重查现场并比对指纹 → 保护闸门 → 执行 → 核验 → 记录；以及回滚与历史。
// 这是整个工具唯一会改变系统的入口。执行开始前的任何拒绝都直接抛出（不留执行记录）；
// 执行开始后的任何异常都写进执行记录并以失败返回，锁一律在 finally 中释放。

const fsp = require('fs').promises;
const path = require('path');
const U = require('../util');
const catalog = require('./catalog');
const guard = require('./guard');
const occupancy = require('../probes/occupancy');
const managers = require('../probes/managers');

const ID_RE = /^[0-9a-f]{16}$/;
const { NON_MUTATING_KINDS } = require('../rules/actionMeta');
const { rollbackPhrase } = require('../../web/shared/phrases.js');
// 失败但留有 undo 的记录（例如隔离进行到一半）也必须能恢复原状，所以不只限于 succeeded。
const ROLLBACKABLE = new Set(['succeeded', 'verify-failed', 'failed']);
const MAX_LINES = 5000;
const PLAN_FILE_KEEP_MS = 7 * 24 * 3600 * 1000;
// 单个动作的命令超时最长 45 分钟；锁超过这个时长仍在，只可能是进程异常退出或 PID 被复用。
const LOCK_STALE_MS = 3 * 3600 * 1000;
const LOCK_NAME = '.lock';

const plans = new Map();
const inFlight = new Set();
let memLock = null;

function reject(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

const iso = ms => new Date(ms).toISOString();
const clock = ms => {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
};

function dirsOf(deps = {}) {
  const d = deps.dirs || {};
  const actions = d.actions || U.DIRS.actions;
  return { actions, plans: d.plans || path.join(actions, 'plans'), reports: d.reports || U.DIRS.reports };
}

function nowFn(deps = {}) {
  if (typeof deps.now !== 'function') return Date.now;
  return () => {
    const v = deps.now();
    return v instanceof Date ? v.getTime() : Number(v);
  };
}

// ---------- 执行记录 ----------

const recordFile = (dirs, id) => path.join(dirs.actions, `${id}.json`);

async function readRecord(dirs, id) {
  if (!ID_RE.test(String(id || ''))) return null;
  const rec = await U.readJson(recordFile(dirs, id));
  // 旁路文件：最终记录写失败时仍保留完整结果/回滚信息；purge 后记录更新失败时也保留「已删除」事实。
  const side = await U.readJson(path.join(dirs.actions, `${id}.result.json`));
  let out = rec;
  if (side && side.id === id && (!out || out.status === 'started')) out = side;
  const purge = await U.readJson(path.join(dirs.actions, `${id}.purged.json`));
  if (purge && purge.id === id) out = { ...(out || {}), ...purge };
  return out || null;
}

async function writeRecord(dirs, rec) {
  await U.writeJsonAtomic(recordFile(dirs, rec.id), rec);
}

async function updateRecord(dirs, id, patch) {
  const rec = await readRecord(dirs, id);
  if (!rec) return null;
  Object.assign(rec, patch);
  await writeRecord(dirs, rec);
  return rec;
}

// ---------- 环境 ----------

async function buildEnv(deps = {}) {
  const config = deps.config || U.loadConfig();
  const scan = Object.prototype.hasOwnProperty.call(deps, 'scan') ? deps.scan : await require('../runs').latestScan();
  const dirs = dirsOf(deps);
  const nowMs = nowFn(deps);
  const pwshJson = deps.pwshJson || U.pwshJson;
  const git = deps.git || U.git;
  const g = deps.guard || {};
  return {
    config, scan, dirs, nowMs,
    run: deps.run || U.run,
    runShim: deps.runShim || U.runShim,
    pwsh: deps.pwsh || U.pwsh,
    pwshJson, git,
    guard: {
      assertMutable: g.assertMutable || ((p, o = {}) => guard.assertMutable(p, { config, scan, git, ...o })),
      assertInvalidGitMarker: g.assertInvalidGitMarker || ((p, o = {}) => guard.assertInvalidGitMarker(p, { config, scan, git, ...o })),
      findLockers: g.findLockers || (files => occupancy.findLockers(files, { pwshJson })),
      processesUnder: g.processesUnder || (list => occupancy.processesUnder(list, { pwshJson })),
      processesReferencing: g.processesReferencing || (list => occupancy.processesReferencing(list, { pwshJson })),
      ancestorWithGit: g.ancestorWithGit || (p => guard.ancestorWithGit(p)),
      managerBusy: g.managerBusy || (kind => managers.managerBusy(kind, { pwshJson })),
    },
    loadScan: deps.loadScan || (async id => (scan && scan.id === id ? scan : require('../runs').loadScan(id))),
    stamp: () => U.stamp(new Date(nowMs())),
    records: { get: id => readRecord(dirs, id), update: (id, patch) => updateRecord(dirs, id, patch) },
    log: () => {},
    execId: null,
  };
}

function ioOf(io) {
  const log = io && typeof io.log === 'function' ? io.log : () => {};
  return { log: line => { try { log(line); } catch { /* 界面日志失败不影响执行 */ } } };
}

function safeAvailable(def, env, params) {
  try {
    return def.available(env.scan, env.config, params) || { ok: false, reason: '可用性判断没有结果' };
  } catch (e) {
    return { ok: false, reason: `可用性判断失败：${e.message}` };
  }
}

const fingerprintOf = (actionId, params, body) => U.hash({ targets: body.targets, commands: body.commands, actionId, params });
const failedBlocking = body => (body.prechecks || []).filter(c => c.blocking && !c.ok);

// ---------- 全局互斥：进程内标记 + logs/actions/.lock（防止误开两个服务实例时并发变更） ----------

function pidAlive(pid) {
  // 信号 0 只探测进程是否存在，不会结束或影响目标进程。
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const busyError = owner => reject('BUSY', `另一个变更动作正在执行${owner && owner.title ? `（${owner.title}）` : ''}${owner && owner.pid ? `，持锁进程 ${owner.pid}，自 ${owner.at || '未知时间'}` : ''}，请等它结束`);

// 本进程的启动时间（毫秒），写进锁文件用于识别 PID 复用
const PROC_START_MS = Math.round(Date.now() - process.uptime() * 1000);

// 锁的持有者是否真的还活着：PID 存在之外，还要求进程启动时间与锁里登记的一致（Windows 会复用 PID）
async function lockOwnerAlive(cur, deps) {
  if (!cur || !Number.isInteger(cur.pid) || cur.pid === process.pid) return false;
  if (!pidAlive(cur.pid)) return false;
  if (!Number.isFinite(cur.procStart)) return true; // 旧格式锁，无法核对身份，保守按占用处理
  const query = (deps && deps.processStartMs) || defaultProcessStartMs;
  const started = await query(cur.pid).catch(() => null);
  if (started == null) return true; // 查不到启动时间时保守按占用处理
  return Math.abs(started - cur.procStart) < 5000;
}
async function defaultProcessStartMs(pid) {
  const res = await U.pwsh(`$p = Get-Process -Id ${Number(pid)} -ErrorAction Stop; [long]([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds()`, { timeoutMs: 15000 });
  const n = Number(String(res.stdout).trim());
  return res.code === 0 && Number.isFinite(n) ? n : null;
}

async function acquireLock(dirs, owner, deps) {
  if (memLock) throw busyError(memLock);
  const token = U.randomId();
  // 先同步占住进程内标记，避免两个并发请求都通过上面的检查。
  memLock = { ...owner, token };
  try {
    await fsp.mkdir(dirs.actions, { recursive: true });
    const file = path.join(dirs.actions, LOCK_NAME);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await fsp.writeFile(file, JSON.stringify({ pid: process.pid, procStart: PROC_START_MS, token, ...owner, at: U.nowIso() }), { flag: 'wx' });
        // 回读确认：另一个实例若在同一瞬间接管了陈旧锁，以文件里最终的 token 为准
        const mine = await U.readJson(file);
        if (!mine || mine.token !== token) throw busyError(mine);
        return { file, token };
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
      const cur = await U.readJson(file);
      const st = await fsp.stat(file).catch(() => null);
      const age = st ? Date.now() - st.mtimeMs : Infinity;
      const alive = await lockOwnerAlive(cur, deps);
      // 内容为空且刚创建：可能是另一个实例正在写入，按占用处理。
      if ((alive && age < LOCK_STALE_MS) || (!cur && age < 10000)) throw busyError(cur);
      // 删除前再读一次：只删刚才判定为陈旧的那一份，不误删别的实例刚建好的新锁
      const again = await U.readJson(file);
      const st2 = await fsp.stat(file).catch(() => null);
      const same = cur ? !!again && again.token === cur.token : !again && !!st && !!st2 && st2.mtimeMs === st.mtimeMs;
      if (!same) throw busyError(again);
      await fsp.rm(file, { force: true });
    }
    throw reject('BUSY', '无法获取执行锁，请稍后重试');
  } catch (e) {
    memLock = null;
    throw e;
  }
}

async function releaseLock(lock) {
  if (!lock) return;
  if (memLock && memLock.token === lock.token) memLock = null;
  const cur = await U.readJson(lock.file);
  if (cur && cur.token === lock.token) await fsp.rm(lock.file, { force: true }).catch(() => {});
}

// ---------- 保护闸门 ----------

async function guardTargets(env, def, targets, { rollback = false } = {}) {
  if (def.kind === 'launch') return;
  for (const t of targets || []) {
    if (!t || !t.path) continue;
    // 无效 .git 标记有专用闸门：只放行巡检登记、现场仍无效、上层无 .git 的那一个标记
    if (def.guard === 'invalid-git-marker') {
      await env.guard.assertInvalidGitMarker(t.path, { rollback });
      continue;
    }
    if (def.kind === 'export') {
      if (!U.isInside(env.dirs.reports, t.path) || U.norm(t.path) === U.norm(env.dirs.reports)) {
        throw reject('GUARD_REJECTED', `导出只能写入 reports 目录，拒绝写 ${t.path}`);
      }
      continue;
    }
    await env.guard.assertMutable(t.path, { allow: Array.isArray(t.allow) ? t.allow : [] });
  }
}

// ---------- 目录 ----------

function describe(def, scan, config) {
  let list = [];
  try { list = def.instances(scan, config) || []; } catch { list = []; }
  const instances = list.map(params => {
    let phrase = null;
    if (typeof def.confirm === 'function') {
      try { phrase = def.confirm(def.normalize(params)); } catch { phrase = null; }
    }
    return { params, available: catalog.checkAvailable(def.id, params, scan, config), confirmPhrase: phrase };
  });
  let available;
  if (instances.length) {
    const hit = instances.find(i => i.available.ok);
    available = hit ? { ok: true, reason: null } : { ok: false, reason: instances[0].available.reason };
  } else if (def.onDemand) {
    available = { ok: true, reason: '按需使用：生成计划时校验参数' };
  } else if (Object.keys(def.paramsSpec || {}).length) {
    available = { ok: false, reason: '最新巡检中没有适用对象' };
  } else {
    available = catalog.checkAvailable(def.id, {}, scan, config);
  }
  return {
    id: def.id, title: def.title, suggestion: def.suggestion, tier: def.tier, kind: def.kind, risk: def.risk,
    paramsSpec: def.paramsSpec || {},
    requiresConfirm: typeof def.confirm === 'function',
    rollbackable: typeof def.rollback === 'function',
    // 永久删除入口由动作目录把守，前端不再自己抄一份 id 清单（两处漂移会让人看不到入口）。
    purgeable: catalog.PURGEABLE.has(def.id),
    // 界面动词与是否快捷执行、执行后建议重新巡检的区块：都来自动作元数据表，前端不再按 id 前缀猜。
    ui: def.ui, refresh: def.refresh,
    available, instances,
  };
}

/** 动作目录 + 对给定（最新）巡检的可用性。纯读取，不访问外部程序。 */
async function listActions(scan, config) {
  const cfg = config || U.loadConfig();
  return {
    scanId: scan && scan.id ? scan.id : null,
    generatedAt: U.nowIso(),
    actions: catalog.DEFS.map(d => describe(d, scan || null, cfg)),
  };
}

// ---------- 计划 ----------

async function prunePlans(env) {
  const now = env.nowMs();
  for (const [id, p] of plans) if (now > Date.parse(p.expiresAt)) plans.delete(id);
  let names = [];
  try { names = await fsp.readdir(env.dirs.plans); } catch { return; }
  for (const n of names) {
    if (!/^[0-9a-f]{16}\.json$/.test(n)) continue;
    const f = path.join(env.dirs.plans, n);
    const st = await fsp.stat(f).catch(() => null);
    if (st && Date.now() - st.mtimeMs > PLAN_FILE_KEEP_MS) await fsp.unlink(f).catch(() => {});
  }
}

/**
 * 生成计划（只读）：校验可用性 → def.plan 重查现场 → 计算指纹与阻断状态。
 * 常规计划会存内存并落盘；ephemeralPlan 仅返回预演结果，不注册可执行计划或写计划文件。
 * @returns {Promise<object>} Plan
 */
async function createPlan(actionId, params, deps = {}) {
  const def = catalog.get(actionId);
  if (!def) throw reject('UNKNOWN_ACTION', `未知动作：${actionId}`);
  // 变更型动作必须自带逐字确认短语：只靠每个 def 自觉写 confirm 是 fail-open 的默认值，
  // 漏写一个就等于"无需确认即可改机"，所以在注册层直接拒绝生成计划。
  if (!NON_MUTATING_KINDS.has(def.kind) && typeof def.confirm !== 'function') {
    throw reject('NO_CONFIRM_PHRASE', `动作 ${def.id} 属于变更类型（${def.kind}）却没有定义确认短语，已拒绝生成计划`);
  }
  const p = def.normalize(params || {});
  const env = await buildEnv(deps);
  const av = safeAvailable(def, env, p);
  if (!av.ok) throw reject('UNAVAILABLE', `动作不可用：${av.reason}`);
  const body = await def.plan(env, p);
  const now = env.nowMs();
  const ttlSec = (env.config.thresholds && env.config.thresholds.planTtlSeconds) || 900;
  let phrase = '';
  if (typeof def.confirm === 'function') {
    try {
      const rawPhrase = def.confirm(p);
      phrase = String(rawPhrase == null ? '' : rawPhrase).trim();
    } catch { phrase = ''; }
  }
  // 变更型动作的确认短语不能是空串：空短语会让 requiresConfirm 变成 false，等于无需确认即可改机。
  if (!NON_MUTATING_KINDS.has(def.kind) && !phrase) {
    throw reject('NO_CONFIRM_PHRASE', `动作 ${def.id} 属于变更类型（${def.kind}），确认短语为空，已拒绝生成计划`);
  }
  const plan = {
    ...body,
    requiresConfirm: !!phrase,
    confirmPhrase: phrase || null,
    planId: U.randomId(),
    actionId: def.id, title: def.title, kind: def.kind, risk: def.risk, tier: def.tier,
    params: p,
    scanId: env.scan && env.scan.id ? env.scan.id : null,
    createdAt: iso(now),
    expiresAt: iso(now + ttlSec * 1000),
    fingerprint: fingerprintOf(def.id, p, body),
    blocked: failedBlocking(body).length > 0,
  };
  if (deps.ephemeralPlan !== true) {
    // 存副本：调用方改动返回值不能影响服务端保存的计划。
    plans.set(plan.planId, JSON.parse(JSON.stringify(plan)));
    await U.writeJsonAtomic(path.join(env.dirs.plans, `${plan.planId}.json`), plan);
    await prunePlans(env).catch(() => {});
  }
  return plan;
}

// ---------- 执行 ----------

async function runExecution(env, def, plan, fresh, out) {
  const execId = U.randomId();
  const t0 = env.nowMs();
  const lines = [];
  const log = line => {
    const text = String(line == null ? '' : line);
    if (lines.length < MAX_LINES) lines.push(`${clock(env.nowMs())} ${text}`);
    else if (lines.length === MAX_LINES) lines.push(`……日志超过 ${MAX_LINES} 行，其余未记录`);
    out.log(text);
  };
  const execPlan = {
    ...fresh,
    planId: plan.planId, actionId: def.id, title: def.title, kind: def.kind, risk: def.risk, tier: def.tier,
    params: plan.params, scanId: plan.scanId, createdAt: plan.createdAt, expiresAt: plan.expiresAt,
    fingerprint: plan.fingerprint, requiresConfirm: plan.requiresConfirm, confirmPhrase: plan.confirmPhrase, blocked: false,
  };
  const rec = {
    id: execId, execId, planId: plan.planId,
    actionId: def.id, title: def.title, kind: def.kind, risk: def.risk, tier: def.tier,
    params: plan.params, scanId: plan.scanId,
    status: 'started', startedAt: iso(t0), finishedAt: null, durationMs: null,
    summary: null, error: null, details: null, verify: null, undo: null,
    rollback: null, rolledBack: false, purged: false,
    plan: execPlan, lines,
  };
  // started 记录写不进去就不执行：没有记录就没有回滚依据。
  await writeRecord(env.dirs, rec);
  log(`开始执行 ${def.title}（执行 ID ${execId}）`);
  const xenv = { ...env, execId, log };
  let result;
  try {
    result = await def.execute(xenv, execPlan, { log });
    if (!result || typeof result !== 'object') result = { ok: false, summary: '执行没有返回结果' };
  } catch (e) {
    log(`执行异常：${e && e.message ? e.message : e}`);
    result = { ok: false, summary: `执行异常：${e && e.message ? e.message : e}` };
  }
  let verify = null;
  if (result.ok) {
    try {
      verify = await def.verify(xenv, execPlan, result);
    } catch (e) {
      verify = { ok: false, checks: [{ name: '核验过程出错', ok: false, detail: e && e.message ? e.message : String(e) }] };
    }
    verify = verify && typeof verify === 'object' ? verify : { ok: false, checks: [] };
    for (const c of verify.checks || []) log(`核验${c.ok ? '通过' : '未通过'}：${c.name}${c.detail ? `（${c.detail}）` : ''}`);
  }
  const t1 = env.nowMs();
  rec.status = !result.ok ? 'failed' : (verify.ok ? 'succeeded' : 'verify-failed');
  rec.summary = result.summary || null;
  const failedChecks = verify ? (verify.checks || []).filter(c => !c.ok).map(c => c.name) : [];
  rec.error = result.ok
    ? (verify.ok ? null : `执行后核验未通过${failedChecks.length ? `：${failedChecks.join('、')}` : ''}`)
    : (result.summary || '执行失败');
  rec.details = result.details || null;
  rec.undo = result.undo || null;
  rec.verify = verify ? { ok: !!verify.ok, checks: verify.checks || [] } : null;
  if (verify && verify.freedBytes != null) rec.freedBytes = verify.freedBytes;
  rec.finishedAt = iso(t1);
  rec.durationMs = t1 - t0;
  log(`结束：${rec.status}，用时 ${Math.round(rec.durationMs / 100) / 10} 秒${rec.undo ? '，已记录回滚信息' : ''}`);
  // 最终记录承载 undo，写失败时重试；仍失败就写旁路结果文件，避免盘上只有 started 且没有回滚信息。
  let wrote = false;
  for (let i = 0; i < 2; i++) {
    try { await writeRecord(env.dirs, rec); delete rec.writeError; wrote = true; break; } catch (e) { rec.writeError = `执行记录写入失败：${e.message}`; }
  }
  if (wrote) {
    await fsp.unlink(path.join(env.dirs.actions, `${rec.id}.result.json`)).catch(() => {});
  } else {
    try {
      await U.writeJsonAtomic(path.join(env.dirs.actions, `${rec.id}.result.json`), rec);
      rec.writeError = `${rec.writeError || '执行记录写入失败'}；已写旁路结果文件 ${rec.id}.result.json`;
    } catch (e) {
      rec.writeError = `${rec.writeError || '执行记录写入失败'}；旁路结果文件也写入失败：${e.message}`;
    }
    out.log(rec.writeError);
  }
  return rec;
}

/**
 * 取计划：落盘为准，内存只做缓存。
 * 服务重启后计划仍然有效，但确认短语一律按 def 现场重算，不信任文件里的那份
 * （文件可改，短语必须由动作定义决定）；现场指纹在执行前还会再核一次。
 */
async function loadPlan(planId, deps = {}) {
  if (!ID_RE.test(String(planId || ''))) return null;
  const dirs = dirsOf(deps);
  const file = path.join(dirs.plans, `${planId}.json`);
  const cached = plans.get(planId);
  if (cached) {
    // 盘上那份是唯一事实源：别的进程执行后已删除时，内存缓存不能让计划复活。
    try { await fsp.access(file); return cached; }
    catch { plans.delete(planId); return null; }
  }
  const raw = await U.readJson(file);
  if (!raw || raw.planId !== planId) return null;
  const def = catalog.get(raw.actionId);
  if (!def) return null;
  // 时间字段必须可解析且在合理区间：Date.parse 为 NaN 时 `now > NaN` 恒为 false，会让计划永不过期。
  const created = Date.parse(raw.createdAt);
  const expires = Date.parse(raw.expiresAt);
  if (!Number.isFinite(created) || !Number.isFinite(expires) || expires < created || expires - created > PLAN_FILE_KEEP_MS) return null;
  // 盘上参数重新过 normalize：闭包里的模式（如 process 的 force）以定义为准确认短语也随之重算。
  let params;
  try { params = def.normalize(raw.params || {}); } catch { return null; }
  let phrase = '';
  if (typeof def.confirm === 'function') {
    try {
      const rawPhrase = def.confirm(params);
      phrase = String(rawPhrase == null ? '' : rawPhrase).trim();
    } catch { phrase = ''; }
  }
  // 变更型动作没有非空确认短语的计划不可执行（旧文件或异常定义都不放行）。
  if (!NON_MUTATING_KINDS.has(def.kind) && !phrase) return null;
  const plan = { ...raw, params, requiresConfirm: !!phrase, confirmPhrase: phrase || null };
  plans.set(planId, plan);
  return plan;
}

/** 计划的两种结束：过期作废与一次性消费。都要连盘上那份一起删掉，避免重启后复活。 */
async function dropPlan(planId, deps = {}, { strict = false } = {}) {
  plans.delete(planId);
  const dirs = dirsOf(deps);
  const err = await fsp.unlink(path.join(dirs.plans, `${planId}.json`)).catch(e => (e && e.code === 'ENOENT' ? null : e));
  if (err && strict) throw reject('PLAN_NOT_CONSUMED', `无法作废计划文件（${err.code || err.message}），为避免重复执行已中止`);
}

/**
 * 执行计划。执行前的拒绝（计划不存在/过期、短语不符、现场变化、阻断项、保护闸门、锁被占用）直接抛出。
 * @returns {Promise<object>} 执行记录（status: succeeded/failed/verify-failed）
 */
async function executePlan(planId, confirmText, io, deps = {}) {
  const plan = await loadPlan(planId, deps);
  if (!plan) throw reject('NO_PLAN', '计划不存在或已过期，请重新生成');
  if (inFlight.has(planId)) throw reject('BUSY', '这个计划正在执行，请勿重复提交');
  if (nowFn(deps)() > Date.parse(plan.expiresAt)) {
    await dropPlan(planId, deps);
    throw reject('EXPIRED', '计划已过期，请重新生成');
  }
  if (plan.requiresConfirm && confirmText !== plan.confirmPhrase) {
    throw reject('CONFIRM_MISMATCH', `确认短语不符，未执行（需要逐字输入「${plan.confirmPhrase}」）`);
  }
  // 同步占位：重复点击（尤其是不占全局锁的启动/导出类）不会让同一计划跑两次。
  inFlight.add(planId);
  try {
    return await executeChecked(plan, io, deps);
  } finally {
    inFlight.delete(planId);
  }
}

async function executeChecked(plan, io, deps) {
  const out = ioOf(io);
  const planId = plan.planId;
  const env = await buildEnv(deps);
  const def = catalog.get(plan.actionId);
  if (!def) throw reject('UNKNOWN_ACTION', `未知动作：${plan.actionId}`);
  const av = safeAvailable(def, env, plan.params);
  if (!av.ok) throw reject('UNAVAILABLE', `动作已不可用：${av.reason}`);

  // 先占锁再重查现场，避免「重查通过」与「真正执行」之间被另一个变更插队。
  const lock = NON_MUTATING_KINDS.has(def.kind) ? null : await acquireLock(env.dirs, { planId, actionId: def.id, title: def.title }, deps);
  try {
    // 占锁后从盘上重读：另一个进程可能已经消费/替换了这份计划，不能沿用拿锁前的内存副本。
    plans.delete(planId);
    const locked = await loadPlan(planId, deps);
    if (!locked) throw reject('NO_PLAN', '计划已被其他进程消费或删除，请重新生成');
    if (locked.fingerprint !== plan.fingerprint) throw reject('DRIFT', '计划文件已变化，请重新生成计划');
    plan = locked;
    out.log('重新检查现场……');
    const fresh = await def.plan(env, plan.params);
    if (fingerprintOf(def.id, plan.params, fresh) !== plan.fingerprint) {
      await dropPlan(planId, deps);
      throw reject('DRIFT', '现场已变化，请重新生成计划');
    }
    const bad = failedBlocking(fresh);
    if (bad.length) {
      throw reject('BLOCKED', `有阻断项没有通过，未执行：${bad.map(c => `${c.name}（${c.detail}）`).join('；')}`);
    }
    await guardTargets(env, def, fresh.targets);
    // 计划一次性使用，防止重放（内存与盘上一起作废）；盘上删不掉就中止，否则重启后还能再执行一次。
    await dropPlan(planId, deps, { strict: true });
    return await runExecution(env, def, plan, fresh, out);
  } finally {
    await releaseLock(lock);
  }
}

// ---------- 回滚 ----------

/**
 * 回滚闸门：这条执行记录现在能不能回滚。返回拒绝原因 {code, message}，可以回滚时返回 null。
 * rollback() 与执行记录列表的 canRollback 用同一个判断，界面不再自己抄一份状态集合。
 */
function rollbackBlocker(r) {
  if (!r) return { code: 'NO_RECORD', message: '找不到执行记录' };
  if (!r.undo) return { code: 'NO_UNDO', message: '这条执行记录没有可回滚的信息' };
  if (!ROLLBACKABLE.has(r.status)) return { code: 'NOT_FINISHED', message: `执行状态为 ${r.status}，不能回滚` };
  if (r.rolledBack) return { code: 'ROLLED_BACK', message: '这条执行已经回滚过' };
  if (r.purged || r.purgedBy || (Array.isArray(r.purgeRemoved) && r.purgeRemoved.length)) {
    return { code: 'PURGED', message: '隔离目录已被（部分）永久删除，无法回滚' };
  }
  const def = catalog.get(r.actionId);
  if (!def || typeof def.rollback !== 'function') return { code: 'NO_ROLLBACK', message: '这个动作不支持回滚' };
  return null;
}

/**
 * 回滚一次带 undo 的执行。确认短语为「回滚 <execId 前 6 位>」。
 * @returns {Promise<{ok:boolean, summary:string, execId:string}>}
 */
async function rollback(execId, confirmText, io, deps = {}) {
  const out = ioOf(io);
  const env = await buildEnv(deps);
  const rec = await readRecord(env.dirs, execId);
  if (!rec) throw reject('NO_RECORD', '找不到执行记录');
  const phrase = rollbackPhrase(execId);
  if (confirmText !== phrase) throw reject('CONFIRM_MISMATCH', `确认短语不符，未回滚（需要逐字输入「${phrase}」）`);
  const def = catalog.get(rec.actionId);
  const check = r => {
    const blocked = rollbackBlocker(r);
    if (blocked) throw reject(blocked.code, blocked.message);
  };
  check(rec);
  const lock = await acquireLock(env.dirs, { execId, actionId: rec.actionId, title: `回滚 ${rec.title || rec.actionId}` }, deps);
  try {
    // 占锁后重读：等锁期间可能已被永久删除或回滚。
    const cur = await readRecord(env.dirs, execId);
    check(cur);
    await guardTargets(env, def, cur.plan && cur.plan.targets, { rollback: true });
    const t0 = env.nowMs();
    const lines = [];
    const log = line => {
      const text = String(line == null ? '' : line);
      if (lines.length < MAX_LINES) lines.push(`${clock(env.nowMs())} ${text}`);
      out.log(text);
    };
    log(`开始回滚 ${cur.title || cur.actionId}（执行 ID ${execId}）`);
    let r;
    try {
      r = await def.rollback({ ...env, execId, log }, cur, { log });
      if (!r || typeof r !== 'object') r = { ok: false, summary: '回滚没有返回结果' };
    } catch (e) {
      r = { ok: false, summary: `回滚异常：${e && e.message ? e.message : e}` };
    }
    log(`回滚${r.ok ? '完成' : '失败'}：${r.summary || ''}`);
    const t1 = env.nowMs();
    cur.rollback = {
      status: r.ok ? 'succeeded' : 'failed', ok: !!r.ok, summary: r.summary || null,
      startedAt: iso(t0), finishedAt: iso(t1), durationMs: t1 - t0, lines,
    };
    if (r.ok) cur.rolledBack = true;
    await writeRecord(env.dirs, cur);
    return { ok: !!r.ok, summary: r.summary || (r.ok ? '已回滚' : '回滚失败'), execId };
  } finally {
    await releaseLock(lock);
  }
}

// ---------- 历史 ----------

/** 全部执行记录，按开始时间倒序。 */
async function history(deps = {}) {
  const dirs = dirsOf(deps);
  let names = [];
  try { names = await fsp.readdir(dirs.actions); } catch { return []; }
  const out = [];
  for (const n of names) {
    const m = /^([0-9a-f]{16})\.json$/.exec(n);
    if (!m) continue;
    const rec = await readRecord(dirs, m[1]);
    // canRollback 只出现在列表结果里（与回滚闸门同一判断），不写回执行记录
    if (rec && rec.id === m[1]) out.push({ ...rec, canRollback: rollbackBlocker(rec) === null });
  }
  return out.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
}

async function getExecution(execId, deps = {}) {
  return readRecord(dirsOf(deps), execId);
}

/** 调试与测试用：只读地查看锁与计划缓存状态。 */
const lockState = () => ({ locked: !!memLock, plans: plans.size });

module.exports = { listActions, createPlan, executePlan, rollback, rollbackBlocker, history, getExecution, lockState, checkAvailable: catalog.checkAvailable, loadPlan, dropPlan };
