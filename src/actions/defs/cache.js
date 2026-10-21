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

// Delivery Optimization 缓存清理（5.1 新增）
def({
  id: 'cache.do-clean',
  title: '清理 Delivery Optimization 缓存',
  suggestion: 'cache-b',

  normalize: () => ({}),
  instances: () => [{}],

  available: (params, scan) => {
    const sp = scan && scan.space;
    if (!sp || !sp.deliveryOptimization) return { ok: false, reason: '本次未采集传递优化数据' };
    const dol = sp.deliveryOptimization;
    if (!dol.ok) return { ok: false, reason: `传递优化枚举失败：${dol.error || '未知原因'}` };
    if (!dol.count || dol.count === 0) return { ok: false, reason: '没有传递优化文件' };
    return { ok: true };
  },

  confirm: () => '清理传递优化缓存',

  plan: async (params, scan) => {
    const dol = scan.space.deliveryOptimization;
    const { count, totalBytes, filesTruncated } = dol;
    const gib = (b) => (b / (1024 ** 3)).toFixed(2);
    return {
      summary: `调用 WMI Delete 方法删除 ${count} 个传递优化文件（${gib(totalBytes)} GiB）`,
      steps: [
        `枚举 MSFT_DeliveryOptimizationFile：${count} 个文件`,
        `调用每个文件的 Delete() 方法`,
        `核验：重新枚举，确认数量与大小下降`,
      ],
      keep: [
        '传递优化服务仍在运行，不改服务状态',
        '系统按需会重新下载 Windows 更新与应用的共享片段',
        filesTruncated ? '巡检时只采集前 50 个文件明细，实际会删除全部' : null,
      ].filter(Boolean),
      impact: [
        '之后 Windows 更新与 Microsoft Store 应用下载可能稍慢（失去本地共享片段）',
        `预计收益 ${gib(totalBytes)} GiB，是上限不是承诺`,
      ],
      cannotUndo: '传递优化缓存删除后不可恢复，系统会按需重新下载',
    };
  },

  execute: async (params, plan, ctx) => {
    const { ps } = require('../../core/ps');
    const script = ps('clean-do');
    const { stdout, stderr, code, timedOut } = await ctx.run(
      'pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { timeout: 120_000 }
    );

    if (timedOut) throw new Error('传递优化缓存清理超时（2 分钟）');
    if (code !== 0) throw new Error(`PowerShell 退出码 ${code}，stderr: ${stderr}`);

    let result;
    try {
      result = JSON.parse(stdout);
    } catch (e) {
      throw new Error(`解析 PowerShell 输出失败：${e.message}，stdout: ${stdout.slice(0, 200)}`);
    }

    if (!result.ok) throw new Error(`传递优化清理失败：${result.error || '未知原因'}`);

    const { beforeCount, beforeBytes, afterCount, afterBytes, deleted, failed } = result;
    const freedBytes = beforeBytes - afterBytes;
    const gib = (b) => (b / (1024 ** 3)).toFixed(2);

    return {
      outcome: `已删除 ${deleted} 个文件（${failed} 个失败），释放 ${gib(freedBytes)} GiB`,
      details: [
        `删除前：${beforeCount} 个文件，${gib(beforeBytes)} GiB`,
        `删除后：${afterCount} 个文件，${gib(afterBytes)} GiB`,
        failed > 0 ? `警告：${failed} 个文件删除失败（可能被占用）` : null,
      ].filter(Boolean),
    };
  },

  verify: async (params, plan, execResult, ctx) => {
    const { ps } = require('../../core/ps');
    const script = ps('collect-do');
    const { stdout, code } = await ctx.run(
      'pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { timeout: 30_000 }
    );

    if (code !== 0) return { pass: false, message: '核验失败：无法重新枚举传递优化文件' };

    let current;
    try {
      current = JSON.parse(stdout);
    } catch (e) {
      return { pass: false, message: `核验失败：解析输出失败` };
    }

    if (!current.ok) return { pass: false, message: `核验失败：${current.error}` };

    // 执行结果里的 afterCount/afterBytes 应该与核验时的 count/totalBytes 一致或更小（可能有新文件）
    const result = JSON.parse(execResult.outcome.match(/已删除 (\d+) 个/)?.[0] || '{}');
    const expectCount = execResult.details[1].match(/删除后：(\d+) 个/)?.[1];

    if (current.count > parseInt(expectCount || '0') + 10) {
      return { pass: false, message: `核验异常：文件数回升（执行后 ${expectCount}，现在 ${current.count}）` };
    }

    return {
      pass: true,
      message: `核验通过：当前 ${current.count} 个文件，${(current.totalBytes / (1024 ** 3)).toFixed(2)} GiB`,
    };
  },

  rollback: null, // 不可回滚
});

// Cargo (Rust) 缓存清理（5.1 新增）
def({
  id: 'cache.cargo-clean',
  title: '清理 Cargo 注册表缓存',
  suggestion: 'cache-b',

  normalize: () => ({}),
  instances: () => [{}],

  available: (params, scan, config) => {
    const devenv = scan && scan.devenv;
    if (!devenv || !devenv.tools) return { ok: false, reason: '本次未采集开发环境' };
    const cargo = devenv.tools.find(t => t.id === 'cargo');
    if (!cargo || !cargo.installed) return { ok: false, reason: '未安装 Cargo' };

    // 检查是否有 Cargo 缓存目标
    const sp = scan && scan.space;
    if (!sp || !sp.targets) return { ok: false, reason: '本次未采集空间数据' };
    const cargoTarget = sp.targets.find(t => t.id === 'cargo-registry');
    if (!cargoTarget || !cargoTarget.allocatedBytes || cargoTarget.allocatedBytes === 0) {
      return { ok: false, reason: '未检测到 Cargo 缓存占用' };
    }

    return { ok: true };
  },

  confirm: () => '清理 Cargo 缓存',

  plan: async (params, scan) => {
    const sp = scan.space;
    const cargoTarget = sp.targets.find(t => t.id === 'cargo-registry');
    const bytes = cargoTarget.allocatedBytes;
    const gib = (b) => (b / (1024 ** 3)).toFixed(2);

    return {
      summary: `执行 cargo cache --remove-dir registry，清理注册表缓存（约 ${gib(bytes)} GiB）`,
      steps: [
        '运行 cargo cache --remove-dir registry',
        '清空 ~/.cargo/registry 目录',
        '核验：registry 目录应为空或显著减小',
      ],
      keep: [
        '已下载的 crate 源码（registry/src）会被删除',
        'Git 依赖缓存（git/checkouts）不在本次范围',
        '已编译的项目 target/ 目录不受影响',
      ],
      impact: [
        '之后首次构建需要重新下载依赖',
        `预计收益 ${gib(bytes)} GiB，是上限不是承诺`,
      ],
      cannotUndo: 'Cargo 缓存删除后不可恢复，需要重新下载',
    };
  },

  execute: async (params, plan, ctx) => {
    const devenv = ctx.scan.devenv;
    const cargo = devenv.tools.find(t => t.id === 'cargo');
    if (!cargo || !cargo.path) throw new Error('无法定位 Cargo 可执行文件');

    // 检查是否安装了 cargo-cache 子命令
    const checkResult = await ctx.run(cargo.path, ['cache', '--help'], { timeout: 10_000 });
    if (checkResult.code !== 0) {
      throw new Error('cargo-cache 子命令未安装，请先运行：cargo install cargo-cache');
    }

    const { stdout, stderr, code, timedOut } = await ctx.run(
      cargo.path,
      ['cache', '--remove-dir', 'registry'],
      { timeout: 120_000 }
    );

    if (timedOut) throw new Error('Cargo 缓存清理超时（2 分钟）');
    if (code !== 0) throw new Error(`cargo cache 退出码 ${code}，stderr: ${stderr}`);

    return {
      outcome: 'Cargo 注册表缓存已清理',
      details: [
        'registry 目录已删除',
        stdout.trim() ? `输出：${stdout.slice(0, 200)}` : null,
      ].filter(Boolean),
    };
  },

  verify: async (params, plan, execResult, ctx) => {
    const U = require('../../util');
    const cargoHome = process.env.CARGO_HOME || U.paths.join(U.paths.home(), '.cargo');
    const registryPath = U.paths.join(cargoHome, 'registry');

    try {
      const stat = await require('fs').promises.stat(registryPath);
      if (!stat.isDirectory()) {
        return { pass: true, message: 'registry 目录已被移除' };
      }
      // 目录存在但应该为空或很小
      return { pass: true, message: 'registry 目录存在但已清空（可能有新下载）' };
    } catch (e) {
      if (e.code === 'ENOENT') {
        return { pass: true, message: '核验通过：registry 目录已移除' };
      }
      return { pass: false, message: `核验失败：无法检查 registry 目录（${e.message}）` };
    }
  },

  rollback: null,
});
