'use strict';
// 架构依赖棘轮（docs/refactor-4.0-plan.md 第 4.1 节）：静态扫描 src/ 与 web/shared/ 的 require/import，
// 按分层规则找违规。现存违规登记在 KNOWN 里并注明由哪个阶段消除；测试只断言两件事：
//   1. 不许出现 KNOWN 之外的新违规；
//   2. 已经消除的违规必须从 KNOWN 删掉（清单只减不增，Phase 2 结束时应为空）。
// 规则 4（只有动作层引入写操作原语）与规则 5（前端不硬编码后端知识）不在这里静态检查，靠审阅。
// 动态 require（例如 scan.js 按 PHASES[].module 加载采集器）不在扫描范围内。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// 层号越小越底层；只能依赖同层或更低层。共享层（web/shared）不得依赖任何模块。
const SHARED = -1;
function layerOf(rel) {
  if (rel.startsWith('web/shared/')) return SHARED;
  const p = rel.replace(/^src\//, '');
  if (p === 'util.js' || p.startsWith('core/')) return 0;
  if (p.startsWith('rules/') || p.startsWith('probes/')
    || ['elevated.js', 'incremental.js', 'schema.js', 'version.js', 'runs.js', 'history.js'].includes(p)) return 1;
  if (p.startsWith('collectors/') || p.startsWith('actions/') || p.startsWith('analysis/') || p.startsWith('report/')
    || p === 'analysis.js' || p === 'report.js') return 2;
  if (['scan.js', 'autofix.js', 'playbook.js'].includes(p)) return 3;
  if (p.startsWith('dev/') || p.startsWith('http/') || p.startsWith('commands/')
    || ['server.js', 'cli.js', 'input.js'].includes(p)) return 4;
  return null;
}

// 同层内的分组与禁止方向（规则 2）
function groupOf(rel) {
  const p = rel.replace(/^src\//, '');
  if (p.startsWith('collectors/')) return 'collectors';
  if (p.startsWith('actions/')) return 'actions';
  if (p === 'analysis.js' || p.startsWith('analysis/')) return 'analysis';
  if (p === 'report.js' || p.startsWith('report/')) return 'report';
  return null;
}
const FORBIDDEN_GROUPS = {
  collectors: ['actions', 'analysis', 'report'],
  analysis: ['actions', 'collectors', 'report'],
};

// 规则 3：分析层不得直接或间接引入这些内置模块
const IO_BUILTINS = new Set(['fs', 'fs/promises', 'child_process', 'net', 'http', 'https', 'dgram', 'worker_threads']);

// 现存违规 → 消除它的阶段与做法。键形如「来源 -> 目标（规则）」，路径相对 src/。
const KNOWN = new Map([
  ['collectors/space.js -> actions/guard.js（规则 2）', 'Phase 2：占用查询迁到 probes/occupancy.js'],
  ['collectors/space.js -> actions/_measure.js（规则 2）', 'Phase 2：遍历器合并为 probes/fswalk.js'],
  ['analysis.js -> history.js（规则 3）', 'Phase 2：ROWS/compare 拆到纯模块 rules/trend.js'],
  ['analysis.js -> util.js（规则 3）', 'Phase 2：分析层只引用 core/ 下的纯模块'],
  ['analysis.js -> rules/knownItems.js（规则 3）', 'Phase 2：knownItems 只为 U.norm 引入整个 util，改用纯路径模块'],
  ['actions/index.js -> scan.js（规则 1）', 'Phase 2：巡检存储迁到 src/runs.js（L1）'],
]);

/** 去掉注释后提取 require('x') 与 import ... from 'x' / import('x') 的字面量目标（含函数体内的懒加载）。 */
function parseDeps(source) {
  const code = String(source)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map(line => line.replace(/^\s*\/\/.*$/, '').replace(/\s\/\/\s.*$/, ''))
    .join('\n');
  const out = [];
  for (const m of code.matchAll(/\brequire\(\s*(['"])([^'"]+)\1\s*\)/g)) out.push(m[2]);
  for (const m of code.matchAll(/\bimport\s*(?:[\w*{}\s,]+\s+from\s+)?(['"])([^'"]+)\1/g)) out.push(m[2]);
  for (const m of code.matchAll(/\bimport\(\s*(['"])([^'"]+)\1\s*\)/g)) out.push(m[2]);
  return out;
}

function listJs(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listJs(p));
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

const relOf = abs => path.relative(ROOT, abs).split(path.sep).join('/');

function resolveLocal(fromAbs, spec) {
  const base = path.resolve(path.dirname(fromAbs), spec);
  for (const c of [base, `${base}.js`, path.join(base, 'index.js')]) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function buildGraph() {
  const files = [...listJs(path.join(ROOT, 'src')), ...listJs(path.join(ROOT, 'web', 'shared'))];
  const graph = new Map();   // rel -> { local: Set<rel>, builtins: Set<string>, unresolved: string[] }
  for (const abs of files) {
    const node = { local: new Set(), builtins: new Set(), unresolved: [] };
    for (const spec of parseDeps(fs.readFileSync(abs, 'utf8'))) {
      if (spec.startsWith('.')) {
        const target = resolveLocal(abs, spec);
        if (target) node.local.add(relOf(target)); else node.unresolved.push(spec);
      } else {
        node.builtins.add(spec.replace(/^node:/, ''));
      }
    }
    graph.set(relOf(abs), node);
  }
  return graph;
}

// 从某个模块出发能否走到 I/O 内置模块（含自身）
function reachesIo(graph, start, memo = new Map(), stack = new Set()) {
  if (memo.has(start)) return memo.get(start);
  if (stack.has(start)) return false;
  stack.add(start);
  const node = graph.get(start);
  let hit = false;
  if (node) {
    hit = [...node.builtins].some(b => IO_BUILTINS.has(b))
      || [...node.local].some(t => reachesIo(graph, t, memo, stack));
  }
  stack.delete(start);
  memo.set(start, hit);
  return hit;
}

function findViolations(graph) {
  const out = [];
  const short = rel => rel.replace(/^src\//, '');
  for (const [from, node] of graph) {
    const lf = layerOf(from);
    const gf = groupOf(from);
    for (const to of node.local) {
      const lt = layerOf(to);
      if (lf === SHARED) { out.push(`${short(from)} -> ${short(to)}（规则 1）`); continue; }
      if (lt !== SHARED && lt != null && lf != null && lt > lf) out.push(`${short(from)} -> ${short(to)}（规则 1）`);
      const gt = groupOf(to);
      if (gf && gt && gf !== gt && (FORBIDDEN_GROUPS[gf] || []).includes(gt)) out.push(`${short(from)} -> ${short(to)}（规则 2）`);
      if (gf === 'analysis' && gt !== 'analysis' && lt !== SHARED && reachesIo(graph, to)) out.push(`${short(from)} -> ${short(to)}（规则 3）`);
    }
    if (lf === SHARED && node.builtins.size) out.push(`${short(from)} -> ${[...node.builtins].join(',')}（规则 1）`);
    if (gf === 'analysis') for (const b of node.builtins) if (IO_BUILTINS.has(b)) out.push(`${short(from)} -> ${b}（规则 3）`);
  }
  return [...new Set(out)].sort();
}

test('依赖扫描器：识别函数体内的懒加载与 ESM 导入，忽略注释', () => {
  const src = [
    "const a = require('./a');",
    '/* require(\'./in-block-comment\') */',
    "// require('./in-line-comment')",
    "function f() { return require('../lazy'); } // require('./trailing')",
    "import x from './esm.js';",
    "import { y } from 'node:fs';",
    "const z = await import('./dyn.js');",
    "const url = 'https://example.com/x'; require('./after-url');",
  ].join('\n');
  assert.deepStrictEqual(parseDeps(src).sort(),
    ['./a', '../lazy', './esm.js', 'node:fs', './dyn.js', './after-url'].sort());
});

test('每个源文件都已归层（新文件要在 layerOf 里登记）', () => {
  const graph = buildGraph();
  const unclassified = [...graph.keys()].filter(rel => layerOf(rel) == null);
  assert.deepStrictEqual(unclassified, [], `未归层的文件：${unclassified.join('、')}`);
});

test('相对路径的 require 都能解析到文件', () => {
  const graph = buildGraph();
  const bad = [...graph].flatMap(([rel, n]) => n.unresolved.map(s => `${rel} -> ${s}`));
  assert.deepStrictEqual(bad, [], `解析不到：${bad.join('；')}`);
});

test('分层棘轮：不许新增违规，已消除的违规要从 KNOWN 删除', () => {
  const found = findViolations(buildGraph());
  const unexpected = found.filter(v => !KNOWN.has(v));
  assert.deepStrictEqual(unexpected, [], `新增的分层违规（按 docs/refactor-4.0-plan.md 4.1 节调整依赖）：\n${unexpected.join('\n')}`);
  const resolved = [...KNOWN.keys()].filter(k => !found.includes(k));
  assert.deepStrictEqual(resolved, [], `这些违规已消除，请从 KNOWN 删除：\n${resolved.join('\n')}`);
});
