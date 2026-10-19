'use strict';
// 固定基线（L1）：state/baseline.json 只存一个 scanId 与说明，不是「可清理/安全」授权。
const fsp = require('fs').promises;
const path = require('path');
const U = require('./util');

const FILE = () => path.join(U.DIRS.state, 'baseline.json');
const ID_RE = /^\d{8}-\d{6}$/;

async function load() {
  const obj = await U.readJson(FILE(), null);
  if (!obj || obj.schema !== 1 || !ID_RE.test(String(obj.scanId || ''))) return null;
  return { scanId: obj.scanId, label: obj.label || null, note: obj.note || null, at: obj.at || null };
}

async function set(scanId, { label = null, note = null } = {}) {
  if (!ID_RE.test(String(scanId || ''))) throw Object.assign(new Error('基线巡检编号形态不对'), { code: 'BAD_BASELINE' });
  const obj = { schema: 1, scanId, label: String(label || '').slice(0, 200) || null, note: String(note || '').slice(0, 500) || null, at: U.nowIso() };
  await U.writeJsonAtomic(FILE(), obj);
  return obj;
}

async function clear() {
  await fsp.rm(FILE(), { force: true }).catch(() => {});
  return null;
}

async function referencedScanId() {
  const b = await load();
  return b ? b.scanId : null;
}

module.exports = { FILE, ID_RE, load, set, clear, referencedScanId };
