'use strict';
// 动作定义：cache 族（Phase 3 自 catalog.js 按族迁出，正文未改）。
const { def } = require('../registry');
const { badParams, cacheDef, guard, resolveNpm, resolvePython, resolveTool } = require('../_shared');
def(cacheDef({
  id: 'cache.npm-clean', title: '清理 npm 缓存', suggestion: 'cache-a', phrase: '清理 npm 缓存',
  targetIdOf: () => 'npm-cache', toolId: 'npm', toolName: 'npm', busyKind: 'npm', strict: true,
  // npm 11 的 `cache clean --force` 删除的是整个 cache 根（含 _npx），计划与保留项必须如实覆盖这个范围。
  summaryVerb: '执行 npm cache clean --force，删除整个 npm 缓存目录（含 _cacache 与 _npx）',
  resolveExe: resolveNpm,
  dirQuery: ['config', 'get', 'cache'],
  command: exe => ({ display: 'npm cache clean --force', file: exe, args: ['cache', 'clean', '--force'] }),
  versionArgs: ['--version'],
  keep: () => ['npm 全局包与各项目 node_modules 不受影响', '_npx 中的临时环境会一并清空，之后首次 npx 运行需要重新下载'],
  impact: () => ['之后首次安装依赖或运行 npx 需要重新下载'],
}));
def(cacheDef({
  id: 'cache.pip-purge', title: '清理 pip 缓存', suggestion: 'cache-a', phrase: '清理 pip 缓存',
  targetIdOf: () => 'pip-cache', toolId: 'python', toolName: 'pip', busyKind: 'pip', strict: true,
  summaryVerb: '用主 Python 执行 pip cache purge，清空',
  resolveExe: resolvePython,
  dirQuery: ['-m', 'pip', 'cache', 'dir'],
  command: exe => ({ display: `"${exe}" -m pip cache purge`, file: exe, args: ['-m', 'pip', 'cache', 'purge'] }),
  versionArgs: ['-m', 'pip', '--version'],
  keep: () => ['已安装的 Python 包与虚拟环境不受影响', 'uv 缓存不在本次范围'],
  impact: () => ['之后 pip 安装需要重新下载 wheel 与 HTTP 缓存'],
}));
def(cacheDef({
  id: 'cache.uv-prune', title: '清理 uv 未引用缓存', suggestion: 'cache-b', phrase: '清理 uv 未引用缓存',
  targetIdOf: () => 'uv-cache', toolId: 'uv', toolName: 'uv', busyKind: 'uv', strict: false,
  summaryVerb: '执行 uv cache prune，只删除未引用条目，范围是',
  resolveExe: env => resolveTool(env, 'uv'),
  dirQuery: ['cache', 'dir'],
  command: exe => ({ display: 'uv cache prune', file: exe, args: ['cache', 'prune'] }),
  versionArgs: ['--version'],
  keep: () => ['仍被引用的缓存条目与 uv 管理的 Python 不会被删除', '不手工改动缓存内部结构（uv 官方不建议）'],
  impact: () => ['预计收益取巡检实际占用，是上限不是承诺；prune 只删未引用条目'],
}));
def(cacheDef({
  id: 'cache.go-clean', title: '清理 Go 构建缓存', suggestion: 'cache-b', phrase: '清理 Go 构建缓存',
  targetIdOf: () => 'go-build-cache', toolId: 'go', toolName: 'Go', busyKind: 'go', strict: true,
  summaryVerb: '执行 go clean -cache，清空',
  resolveExe: env => resolveTool(env, 'go'),
  dirQuery: ['env', 'GOCACHE'],
  command: exe => ({ display: 'go clean -cache', file: exe, args: ['clean', '-cache'] }),
  versionArgs: ['version'],
  keep: () => ['Go 模块缓存（GOMODCACHE）不在本次范围', '已安装的 Go 工具链与 GOPATH 不受影响'],
  impact: () => ['之后首次构建需要重新编译，可能更慢'],
}));
def(cacheDef({
  id: 'cache.pnpm-prune', title: '清理 pnpm 未引用包', suggestion: 'cache-b', phrase: '清理 pnpm 未引用包',
  paramsSpec: { store: "'c'（C 盘 store）或 'e'（E 盘 store）" },
  normalize: p => {
    const store = String((p && p.store) || '').toLowerCase();
    if (store !== 'c' && store !== 'e') throw badParams("store 只能是 'c' 或 'e'");
    return { store };
  },
  instances: () => [{ store: 'c' }, { store: 'e' }],
  targetIdOf: p => `pnpm-store-${p.store}`, toolId: 'pnpm', toolName: 'pnpm', busyKind: 'pnpm', strict: false,
  summaryVerb: '执行 pnpm store prune，只删除未被任何项目引用的包，范围是',
  resolveExe: env => resolveTool(env, 'pnpm'),
  command: (exe, info) => ({ display: `pnpm store prune --store-dir ${info.dir}`, file: exe, args: ['store', 'prune', '--store-dir', info.dir] }),
  versionArgs: ['--version'],
  // E:\.pnpm-store 只有 1 级深度，按目标放行深度规则；其余规则照常生效。
  guardAllow: info => (info.dir && guard.depthOf(info.dir) < 3 ? ['shallow'] : []),
  keep: () => ['仍被项目引用的包不会被删除', '另一块盘上的 store 不在本次范围'],
  impact: info => ['预计收益取巡检实际占用，是上限不是承诺；store 内大量硬链接与项目共享', ...(info.complete ? [] : ['巡检时该 store 未遍历完成，占用只是下界'])],
}));
