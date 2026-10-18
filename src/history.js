'use strict';
// 历史趋势（3.0）：每次巡检把 schema 2 关键指标追加一行到 runs/history.jsonl。
// 这个文件不在 runs/<id>/ 目录里，不受「只保留最近 N 次巡检」轮换影响；只追加、不改写已有行。

const path = require('path');
const fsp = require('fs').promises;
const U = require('./util');

const FILE = () => path.join(U.DIRS.runs, 'history.jsonl');
const isNum = v => typeof v === 'number' && Number.isFinite(v);

/** 从一次巡检提取关键指标（纯函数）。沿用上次结果的阶段记在 reused，指标照样取（与界面看到的一致）。 */
function metricsOf(scan) {
  const a = (scan && scan.analysis) || {};
  const c = a.counts || {};
  const f = Array.isArray(a.findings) ? a.findings : [];
  const sec = id => (scan && scan.sections && scan.sections[id]) || null;
  const data = id => { const s = sec(id); return s && s.data && s.status !== 'error' && s.status !== 'skipped' ? s.data : null; };
  const sys = data('system');
  const h = data('health');
  const hdd = h ? (h.disks || []).filter(d => /hdd/i.test(String(d.mediaType || '')) && d.reliability && isNum(d.reliability.powerOnHours)) : [];
  const temps = h ? (h.disks || []).map(d => d.reliability && d.reliability.temperatureC).filter(isNum) : [];
  const ordinaryFindings = f.filter(x => !String(x.id || '').startsWith('trend-'));
  const freshness = Object.fromEntries(Object.entries((scan && scan.sections) || {}).map(([id, s]) => [
    id, s && (s.freshness || (s.reusedFrom ? 'user-reuse' : null)),
  ]).filter(([, value]) => value));
  const sp = data('space');
  const spaceSection = sec('space');
  const wholeSpaceReused = spaceSection && (spaceSection.freshness === 'user-reuse' || spaceSection.reusedFrom);
  const spaceReusedIds = wholeSpaceReused ? [] : [
    ...(sp && sp.targets || []).filter(t => t.freshness === 'volume-stable-reuse').map(t => t.id),
    ...(sp && sp.buildDiscovery && sp.buildDiscovery.roots || []).filter(r => r.freshness === 'volume-stable-reuse').map(r => `buildScan:${r.configRoot}`),
  ];
  return {
    schema: 2,
    id: scan.id,
    at: scan.finishedAt || scan.startedAt || null,
    toolVersion: scan.toolVersion || null,
    phases: (scan.options && scan.options.phases) || [],
    reused: Object.entries((scan && scan.sections) || {}).filter(([, s]) => s && s.reusedFrom).map(([k]) => k),
    findings: { high: ordinaryFindings.filter(x => x.severity === 'high').length, medium: ordinaryFindings.filter(x => x.severity === 'medium').length, low: ordinaryFindings.filter(x => x.severity === 'low').length, total: f.length },
    freshness,
    spaceReusedIds,
    dirtyRepos: isNum(c.dirtyRepos) ? c.dirtyRepos : null,
    brokenEntries: isNum(c.brokenEntries) ? c.brokenEntries : null,
    tierABytes: isNum(c.tierABytes) ? c.tierABytes : null,
    tierBBytes: isNum(c.tierBBytes) ? c.tierBBytes : null,
    memFreeBytes: sys && sys.memory && isNum(sys.memory.freeBytes) ? sys.memory.freeBytes : null,
    volumes: sys ? (sys.volumes || []).map(v => ({ letter: v.letter, freeBytes: isNum(v.freeBytes) ? v.freeBytes : null, sizeBytes: isNum(v.sizeBytes) ? v.sizeBytes : null })) : [],
    health: h ? {
      diskEventErrors: h.events && isNum(h.events.errors) ? h.events.errors : null,
      diskEventWarnings: h.events && isNum(h.events.warnings) ? h.events.warnings : null,
      unhealthyDisks: (h.disks || []).filter(d => d.healthStatus && !/^healthy$/i.test(d.healthStatus)).length,
      maxHddPowerOnHours: hdd.length ? Math.max(...hdd.map(d => d.reliability.powerOnHours)) : null,
      maxDiskTempC: temps.length ? Math.max(...temps) : null,
      maxGpuTempC: (h.gpus || []).map(g => g.temperatureC).filter(isNum).reduce((m, v) => (m == null || v > m ? v : m), null),
    } : null,
  };
}

async function append(scan, file = FILE()) {
  const line = JSON.stringify(metricsOf(scan));
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.appendFile(file, line + '\n', 'utf8');
  return line;
}

/** history.jsonl 还不存在时，用现有 runs/<id>/scan.json 补齐（按时间正序）。只读巡检产物，只写 history.jsonl。 */
async function rowsFromRuns(scanner) {
  const runs = (await scanner.listRuns()).slice().reverse();
  const rows = [];
  for (const r of runs) {
    const scan = await scanner.loadScan(r.id);
    if (scan && scan.analysis && !scan.analysis.error) rows.push(metricsOf(scan));
  }
  return rows;
}

async function seedIfMissing(scanner, file = FILE()) {
  try { await fsp.access(file); return 0; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const rows = await rowsFromRuns(scanner);
  if (!rows.length) return 0;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n', { encoding: 'utf8', flag: 'wx' }).catch(e => { if (e.code !== 'EEXIST') throw e; });
  return rows.length;
}

/** 扫描分析用历史；预演时只从现有文件或 runs 内存读取，不创建 history.jsonl。 */
async function readForScan(scanner, { limit = 100, file = FILE(), persist = true } = {}) {
  if (persist) {
    await seedIfMissing(scanner, file);
    return read({ limit, file });
  }
  try { await fsp.access(file); return read({ limit, file }); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const rows = await rowsFromRuns(scanner);
  return limit > 0 ? rows.slice(-limit) : rows;
}

/** 读全部历史（损坏的行跳过）；limit 取最近 N 条，按时间正序返回。 */
async function read({ limit = 0, file = FILE() } = {}) {
  let text = '';
  try { text = await fsp.readFile(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      if (o && o.id) {
        if (Array.isArray(o.volumes)) o.volumes = o.volumes.map(v => ({ ...v, sizeBytes: isNum(v.sizeBytes) ? v.sizeBytes : null }));
        out.push(o);
      }
    } catch { /* 跳过损坏行 */ }
  }
  return limit > 0 ? out.slice(-limit) : out;
}

const ROWS = [
  ['findings.high', '高风险发现', 'count'], ['findings.medium', '中风险发现', 'count'], ['findings.low', '低风险发现', 'count'],
  ['dirtyRepos', '有改动的仓库', 'count'], ['brokenEntries', '失效或重复入口', 'count'],
  ['tierABytes', 'A 级清理候选', 'bytes'], ['tierBBytes', 'B 级清理候选', 'bytes'], ['memFreeBytes', '可用内存', 'bytes'],
  ['health.diskEventErrors', '近 7 天磁盘类错误', 'count'], ['health.diskEventWarnings', '近 7 天磁盘类警告', 'count'],
  ['health.unhealthyDisks', '健康异常的物理盘', 'count'], ['health.maxHddPowerOnHours', '机械盘最长通电小时', 'count'],
  ['health.maxDiskTempC', '最高盘温 °C', 'count'], ['health.maxGpuTempC', 'GPU 温度 °C', 'count'],
];
const pick = (o, key) => key.split('.').reduce((v, k) => (v == null ? null : v[k]), o);

/** 两次指标的差异（纯函数）。只列两边都有数的项；卷按盘符对比可用空间。 */
function compare(prev, cur) {
  if (!prev || !cur) return [];
  const out = [];
  for (const [key, label, unit] of ROWS) {
    const b = pick(prev, key), a = pick(cur, key);
    if (!isNum(a) || !isNum(b)) continue;
    out.push({ key, label, unit, before: b, after: a, delta: a - b });
  }
  const pv = new Map((prev.volumes || []).map(v => [v.letter, v.freeBytes]));
  for (const v of cur.volumes || []) {
    const b = pv.get(v.letter);
    if (!isNum(b) || !isNum(v.freeBytes)) continue;
    out.push({ key: `volume.${v.letter}`, label: `${v.letter} 可用空间`, unit: 'bytes', before: b, after: v.freeBytes, delta: v.freeBytes - b });
  }
  return out;
}

/** 某次巡检之前的最近一条历史（按 id 排序）。 */
function previousOf(entries, id) {
  const older = entries.filter(e => String(e.id) < String(id));
  return older.length ? older[older.length - 1] : null;
}

const fmtVal = (v, unit) => (unit === 'bytes' ? `${U.toGiB(v)} GiB` : String(v));
const fmtDelta = (d, unit) => (d === 0 ? '持平' : `${d > 0 ? '+' : '-'}${unit === 'bytes' ? `${U.toGiB(Math.abs(d))} GiB` : Math.abs(d)}`);

function renderTrend(entries, { limit = 10 } = {}) {
  const list = entries.slice(-limit);
  if (!list.length) return '还没有历史记录：运行一次 node src/cli.js scan 后会追加到 runs/history.jsonl。';
  const L = [`最近 ${list.length} 次巡检（共 ${entries.length} 条历史，runs/history.jsonl）`, ''];
  L.push(['巡检', '高/中/低', '改动仓库', '失效入口', 'A 级 GiB', '磁盘错误/警告', '机械盘最长通电h', '本次阶段'].join(' | '));
  for (const e of list) {
    const h = e.health || {};
    L.push([e.id, `${e.findings.high}/${e.findings.medium}/${e.findings.low}`, e.dirtyRepos ?? '-', e.brokenEntries ?? '-',
      isNum(e.tierABytes) ? U.toGiB(e.tierABytes) : '-', e.health ? `${h.diskEventErrors ?? '-'}/${h.diskEventWarnings ?? '-'}` : '-',
      e.health ? (h.maxHddPowerOnHours ?? '-') : '-', (e.phases || []).join(',') || '全部'].join(' | '));
  }
  const cur = list[list.length - 1];
  const prev = previousOf(entries, cur.id);
  L.push('');
  if (!prev) L.push('只有一次记录，暂无对比。');
  else {
    const d = compare(prev, cur).filter(x => x.delta !== 0);
    L.push(`与上次（${prev.id}）相比：${d.length ? '' : '关键指标没有变化。'}`);
    for (const x of d) L.push(`  ${x.label}：${fmtVal(x.before, x.unit)} → ${fmtVal(x.after, x.unit)}（${fmtDelta(x.delta, x.unit)}）`);
  }
  return L.join('\n');
}

module.exports = { FILE, metricsOf, append, read, seedIfMissing, readForScan, compare, previousOf, renderTrend, fmtDelta };
