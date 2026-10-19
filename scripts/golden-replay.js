'use strict';
// 黄金回放：在冻结的输入（巡检、配置、历史、时钟）上重算全部纯计算产物，
// 用来证明结构重构没有改变行为（见 docs/refactor-4.0-plan.md 第 6.1 节）。
//
// 只读：不巡检、不执行任何动作、不写 runs/ logs/ reports/；只写 .tmp/golden/。
// 输入里有本机巡检数据（路径、仓库、进程名），与 runs/ 一样不进版本库（.tmp/ 已在 .gitignore）。
//
//   node scripts/golden-replay.js freeze [--runs id,id] [--force]  冻结输入：默认最近 3 次未取消的巡检 + 两个 fixture
//   node scripts/golden-replay.js run <标签>                        在冻结输入上重算，写 .tmp/golden/out/<标签>/
//   node scripts/golden-replay.js diff <标签A> <标签B>              逐文件比较；有差异退出码 1
//   node scripts/golden-replay.js check [基线标签]                  run current 再与基线（默认 baseline）diff，日常用这个

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const GOLDEN = path.join(ROOT, '.tmp', 'golden');
const INPUTS = path.join(GOLDEN, 'inputs');
const OUT = path.join(GOLDEN, 'out');
const FIXTURES = [
  ['fixture-sample', path.join(ROOT, 'tests', 'fixtures', 'scan.sample.json')],
  ['fixture-v1', path.join(ROOT, 'tests', 'fixtures', 'scan.v1.sample.json')],
];
const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HISTORY_LIMIT = 100;   // 与 scan.js 调用 history.readForScan 的 limit 一致

const argv = process.argv.slice(2);
const opt = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const has = name => argv.includes(name);
const die = (msg, code = 2) => { process.stderr.write(`${msg}\n`); process.exit(code); };
const writeJson = (file, obj) => fsp.writeFile(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');
const readJson = async file => JSON.parse((await fsp.readFile(file, 'utf8')).replace(/^﻿/, ''));

function insideGolden(p) {
  const rel = path.relative(GOLDEN, path.resolve(p));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// 固定时钟：分析与渲染里的「现在」（generatedAt、天数、超龄判断）都取冻结时刻，
// 否则同一份输入隔天重算也会出差异，回放就失去证明力。
function freezeClock(ms) {
  const Real = Date;
  class FixedDate extends Real {
    constructor(...a) { if (a.length) super(...a); else super(ms); }
    static now() { return ms; }
  }
  globalThis.Date = FixedDate;
}

async function freeze() {
  if (fs.existsSync(path.join(INPUTS, 'manifest.json')) && !has('--force')) {
    die('已有冻结输入（.tmp/golden/inputs）。重冻会让已有基线失去可比性；确需重冻请加 --force，并重新 run baseline。');
  }
  const U = require('../src/util');
  const scanner = require('../src/scan');
  const H = require('../src/history');
  let ids = (opt('--runs') || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!ids.length) ids = (await scanner.listRuns()).filter(r => !r.aborted).slice(0, 3).map(r => r.id);
  if (!ids.length) die('runs/ 里没有可用的巡检；先运行一次巡检，或用 --runs 指定。');
  for (const id of ids) if (!/^\d{8}-\d{6}$/.test(id)) die(`巡检编号格式不对：${id}`);

  if (fs.existsSync(INPUTS)) await fsp.rm(INPUTS, { recursive: true, force: true });
  await fsp.mkdir(path.join(INPUTS, 'scans'), { recursive: true });
  const cases = [];
  for (const id of ids) {
    const src = path.join(U.DIRS.runs, id, 'scan.json');
    if (!fs.existsSync(src)) die(`找不到 ${src}`);
    await fsp.copyFile(src, path.join(INPUTS, 'scans', `run-${id}.json`));
    cases.push({ name: `run-${id}`, source: `runs/${id}/scan.json` });
  }
  for (const [name, src] of FIXTURES) {
    await fsp.copyFile(src, path.join(INPUTS, 'scans', `${name}.json`));
    cases.push({ name, source: path.relative(ROOT, src).split(path.sep).join('/') });
  }
  const head = await U.git(ROOT, ['rev-parse', '--short', 'HEAD']);
  const frozenAt = new Date().toISOString();
  await writeJson(path.join(INPUTS, 'config.json'), U.loadConfig());
  await writeJson(path.join(INPUTS, 'history.json'), await H.read({ limit: 0 }));
  await writeJson(path.join(INPUTS, 'manifest.json'), {
    frozenAt, toolVersion: U.TOOL_VERSION, gitHead: head.code === 0 ? head.stdout.trim() : null, cases,
  });
  process.stdout.write(`已冻结 ${cases.length} 个输入（${cases.map(c => c.name).join('、')}），时钟固定为 ${frozenAt}\n`);
}

async function replay(tag) {
  if (!TAG_RE.test(String(tag || ''))) die('标签只能是字母、数字、点、下划线与连字符，例如 baseline');
  const manifest = await readJson(path.join(INPUTS, 'manifest.json')).catch(() => null);
  if (!manifest) die('还没有冻结输入；先运行 node scripts/golden-replay.js freeze');
  freezeClock(Date.parse(manifest.frozenAt));

  const config = await readJson(path.join(INPUTS, 'config.json'));
  const history = await readJson(path.join(INPUTS, 'history.json'));
  const { migrateScan } = require('../src/schema');
  const { analyze } = require('../src/analysis');
  const report = require('../src/report');
  const render = { ...require('../src/report/protectList'), ...require('../src/report/paneChecklist') };
  const C = require('../src/actions/catalog');
  const F = require('../src/autofix');
  const actions = require('../src/actions');
  const defsMap = new Map(C.DEFS.map(d => [d.id, d]));

  const dest = path.join(OUT, tag);
  if (!insideGolden(dest)) die(`输出目录越界：${dest}`);
  await fsp.rm(dest, { recursive: true, force: true });

  // 每个产物单独兜底：出错时只记录 message（不记栈，栈里的行号会随拆分变化），diff 一样能看到「出错/恢复」。
  const emit = async (dir, file, fn) => {
    await fsp.mkdir(dir, { recursive: true });
    try {
      const v = await fn();
      await fsp.writeFile(path.join(dir, file), typeof v === 'string' ? v : JSON.stringify(v, null, 2) + '\n', 'utf8');
    } catch (e) {
      await fsp.writeFile(path.join(dir, `${file}.error.txt`), `${e && e.message ? e.message : e}\n`, 'utf8');
    }
  };

  const at = manifest.frozenAt;
  const shared = path.join(dest, '_shared');
  await emit(shared, 'policy.json', () => F.policyTable(C.DEFS));
  await emit(shared, 'pane-checklist.md', () => render.renderPaneChecklist(config, at));

  for (const c of manifest.cases) {
    const dir = path.join(dest, c.name);
    const load = async () => migrateScan(await readJson(path.join(INPUTS, 'scans', `${c.name}.json`)));
    const raw = await load();
    // 与 scan.js 当时的调用一致：分析时 scan.analysis 尚为空，历史只含早于本次的行
    raw.analysis = null;
    const tail = history.filter(r => r && String(r.id) < String(raw.id)).slice(-HISTORY_LIMIT);
    let analysis = null;
    await emit(dir, 'analysis.json', () => (analysis = analyze(raw, config, tail)));
    const scan = await load();
    scan.analysis = analysis;
    await emit(dir, 'report.md', () => report.renderSummary(scan, config));
    await emit(dir, 'evidence.md', () => report.renderEvidence(scan, config));
    await emit(dir, 'handoff.md', () => report.renderHandoff(scan, config));
    await emit(dir, 'handoff.json', () => report.renderHandoffJson(scan, config));
    await emit(dir, 'protect-list.md', () => render.renderProtectList(scan, config, at));
    await emit(dir, 'actions.json', () => actions.listActions(scan, config));
    for (const level of ['safe', 'standard']) {
      await emit(dir, `fix-select-${level}.json`, () => F.select(level, analysis, defsMap, scan));
    }
  }
  const files = await listFiles(dest);
  const errors = files.filter(f => f.endsWith('.error.txt'));
  process.stdout.write(`已重算 ${manifest.cases.length} 个输入 → .tmp/golden/out/${tag}/（${files.length} 个文件${errors.length ? `，其中 ${errors.length} 个出错：${errors.join('、')}` : ''}）\n`);
}

async function listFiles(dir, base = dir) {
  const out = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...await listFiles(p, base));
    else out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out.sort();
}

async function diff(a, b) {
  for (const t of [a, b]) if (!TAG_RE.test(String(t || ''))) die('用法：diff <标签A> <标签B>');
  const da = path.join(OUT, a), db = path.join(OUT, b);
  for (const d of [da, db]) if (!fs.existsSync(d)) die(`没有回放结果：${path.relative(ROOT, d)}`);
  const fa = await listFiles(da), fb = await listFiles(db);
  const all = [...new Set([...fa, ...fb])].sort();
  const changed = [];
  for (const f of all) {
    const ta = fa.includes(f) ? await fsp.readFile(path.join(da, f), 'utf8') : null;
    const tb = fb.includes(f) ? await fsp.readFile(path.join(db, f), 'utf8') : null;
    if (ta === tb) continue;
    if (ta == null || tb == null) { changed.push(`${f}：只在 ${ta == null ? b : a} 中存在`); continue; }
    const la = ta.split('\n'), lb = tb.split('\n');
    const lines = [];
    for (let i = 0; i < Math.max(la.length, lb.length) && lines.length < 3; i++) {
      if (la[i] === lb[i]) continue;
      const cut = s => (s == null ? '（无此行）' : s.length > 160 ? `${s.slice(0, 160)}…` : s);
      lines.push(`  第 ${i + 1} 行\n    - ${cut(la[i])}\n    + ${cut(lb[i])}`);
    }
    changed.push(`${f}（${a} ${la.length} 行 / ${b} ${lb.length} 行）\n${lines.join('\n')}`);
  }
  if (!changed.length) {
    process.stdout.write(`一致：${a} 与 ${b} 的 ${all.length} 个文件逐字节相同\n`);
    return 0;
  }
  process.stdout.write(`有差异：${changed.length}/${all.length} 个文件\n${changed.join('\n')}\n`);
  return 1;
}

async function main() {
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--runs') { i++; continue; }
    if (!argv[i].startsWith('--')) positional.push(argv[i]);
  }
  const [cmd, x, y] = positional;
  if (cmd === 'freeze') return freeze();
  if (cmd === 'run') return replay(x);
  if (cmd === 'diff') process.exitCode = await diff(x, y);
  else if (cmd === 'check') {
    await replay('current');
    process.exitCode = await diff(x || 'baseline', 'current');
  } else die('用法：golden-replay.js freeze [--runs id,id] [--force] | run <标签> | diff <A> <B> | check [基线标签]');
}

main().catch(e => die(`黄金回放失败：${e && e.stack ? e.stack : e}`, 1));
