'use strict';
// 台账存储（L1）：state/ledger.json 原子写 + state/ledger.lock 跨进程锁 + 决策审计日志。
// 台账只写本工具自己的数据目录；写失败不阻塞巡检，调用方负责提示。
const fsp = require('fs').promises;
const path = require('path');
const U = require('./util');
const L = require('./governance/ledger');
const { LEDGER_INIT_CONFIRM } = require('../web/shared/phrases.js');

const FILE = () => path.join(U.DIRS.state, 'ledger.json');
const LOG = () => path.join(U.DIRS.state, 'ledger.log.jsonl');
const LOCK = () => path.join(U.DIRS.state, 'ledger.lock');
const LOCK_STALE_MS = 15_000;

function defaults(config) {
  const c = config && config.ledger;
  return {
    enabled: !c || c.enabled !== false,
    maxPathsSample: c && Number.isInteger(c.maxPathsSample) && c.maxPathsSample > 0 ? c.maxPathsSample : 20,
    acceptedReviewDays: (c && c.acceptedReviewDays) || L.DEFAULT_REVIEW_DAYS,
  };
}

function normalizeLedger(obj) {
  if (!obj || obj.schema !== 1 || !obj.entries || typeof obj.entries !== 'object' || Array.isArray(obj.entries)) return L.emptyLedger();
  const entries = {};
  for (const [key, e] of Object.entries(obj.entries)) {
    if (!e || typeof e !== 'object' || !L.STATUSES.includes(e.status)) continue;
    entries[key] = { ...e, key };
  }
  return { schema: 1, updatedAt: obj.updatedAt || null, entries };
}

async function readLedger() {
  let text;
  try {
    text = await fsp.readFile(FILE(), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { ledger: L.emptyLedger(), recovered: false };
    throw e;
  }
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    // 未知 schema / 形状不对按损坏处理并备份；不能静默清空后覆盖原文件。
    if (!parsed || parsed.schema !== 1 || !parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
      throw new Error(`unsupported ledger schema: ${parsed && parsed.schema}`);
    }
    return { ledger: normalizeLedger(parsed), recovered: false };
  } catch {
    // 损坏状态不能静默丢：先复制一份带时间戳的副本（复制失败就不继续，否则下一次写会覆盖原文件）。
    const backup = path.join(U.DIRS.state, `ledger.corrupt-${U.stamp()}.json`);
    await fsp.mkdir(U.DIRS.state, { recursive: true });
    await fsp.copyFile(FILE(), backup);
    return { ledger: L.emptyLedger(), recovered: true, backup };
  }
}

async function writeLedger(ledger) {
  await U.writeJsonAtomic(FILE(), ledger);
}

async function acquireLock() {
  await fsp.mkdir(U.DIRS.state, { recursive: true });
  const file = LOCK();
  const token = U.randomId(6);
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      await fsp.writeFile(file, JSON.stringify({ pid: process.pid, token, at: U.nowIso() }), { flag: 'wx' });
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        const cur = await U.readJson(file);
        if (cur && cur.token === token) await fsp.rm(file, { force: true }).catch(() => {});
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const st = await fsp.stat(file).catch(() => null);
    if (!st || Date.now() - st.mtimeMs > LOCK_STALE_MS) {
      await fsp.rm(file, { force: true }).catch(() => {});
      continue;
    }
    await new Promise(r => setTimeout(r, 20 + Math.floor(Math.random() * 30)));
  }
  throw Object.assign(new Error('台账写锁等待超时'), { code: 'LEDGER_LOCK_TIMEOUT' });
}

async function withLock(fn) {
  const release = await acquireLock();
  try { return await fn(); } finally { await release(); }
}

async function appendLog(record) {
  try {
    await fsp.mkdir(U.DIRS.state, { recursive: true });
    await fsp.appendFile(LOG(), JSON.stringify({ at: U.nowIso(), ...record }) + '\n', 'utf8');
  } catch {
    // 审计日志写失败不影响台账状态；状态文件才是唯一事实源。
  }
}

/** 巡检完成后更新台账。调用方只在持久化、未取消、分析成功的巡检上调用。 */
async function applyScan(scan, config) {
  const cfg = defaults(config);
  if (!cfg.enabled) return null;
  return withLock(async () => {
    const { ledger, recovered, backup } = await readLedger();
    const out = L.applyScan(ledger, scan, { maxPathsSample: cfg.maxPathsSample, config });
    await writeLedger(out.ledger);
    return { summary: out.summary, added: out.added, resolved: out.resolved, reopened: out.reopened, recovered, backup: backup || null };
  });
}

/** 当前巡检的台账视图；只读，不写盘。 */
async function view(scan, config) {
  const cfg = defaults(config);
  const { ledger, recovered, backup } = await readLedger();
  const base = L.overlay(scan, cfg.enabled ? ledger : L.emptyLedger(), { maxPathsSample: cfg.maxPathsSample });
  return { ...base, recovered: !!recovered, backup: backup || null };
}

async function current() {
  return readLedger();
}

async function decide(key, patch, { scan = null, config = {} } = {}) {
  return withLock(async () => {
    const { ledger, recovered, backup } = await readLedger();
    const out = L.applyDecision(ledger, String(key || ''), patch || {}, { config, scan });
    await writeLedger(out.ledger);
    await appendLog({ action: 'decision', key: out.entry.key, status: out.entry.status,
      reason: out.entry.reason || null, reviewAt: out.entry.reviewAt || null,
      scanId: scan && scan.id ? scan.id : null, recovered: !!recovered, backup: backup || null });
    return { ...out, recovered, backup: backup || null };
  });
}

async function init(scan, { config = {}, confirmText = '' } = {}) {
  if (String(confirmText || '') !== LEDGER_INIT_CONFIRM) {
    throw Object.assign(new Error(`初始化台账必须逐字确认「${LEDGER_INIT_CONFIRM}」`), { code: 'CONFIRM_MISMATCH' });
  }
  return withLock(async () => {
    const { ledger, recovered, backup } = await readLedger();
    const out = L.initFromScan(scan, ledger, { maxPathsSample: defaults(config).maxPathsSample });
    await writeLedger(out.ledger);
    await appendLog({ action: 'init', scanId: scan.id, count: Object.keys(out.ledger.entries).length, recovered: !!recovered, backup: backup || null });
    return { ...out, recovered, backup: backup || null };
  });
}

module.exports = { FILE, LOG, LOCK, LEDGER_INIT_CONFIRM, defaults, normalizeLedger, readLedger, writeLedger, applyScan, view, current, decide, init };
