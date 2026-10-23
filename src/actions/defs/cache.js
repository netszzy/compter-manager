'use strict';
// Cache actions share the plan/confirmation/verification lifecycle.
const { def } = require('../registry');
const { badParams, body, busyCheck, cacheDef, cacheInfo, guard, H, home, localPath,
  path, processCheck, ps, resolveNpm, resolvePython, resolveTool, target, U, walk } = require('../_shared');
const { pathHasReparse } = require('../../collectors/_agents-lib');
const { toolTrust } = require('../../collectors/devenv');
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

const nonnegative = n => Number.isSafeInteger(n) && n >= 0;

async function doSnapshot(env) {
  const r = await env.pwshJson(ps('collect-do'), {
    timeoutMs: 30000, env: { ...process.env, CM_DO_FULL: '1' },
  });
  const d = r.data;
  const ids = new Set();
  const valid = r.ok && d && d.ok === true && d.filesTruncated === false
    && nonnegative(d.count) && Array.isArray(d.files) && d.files.length === d.count
    && d.files.every(f => {
      if (!f || typeof f.fileId !== 'string' || !f.fileId.trim() || f.fileId.length > 512
        || /[\x00-\x1f]/.test(f.fileId) || !nonnegative(f.fileSizeInCache)
        || typeof f.isPinned !== 'boolean' || ids.has(f.fileId.toLowerCase())) return false;
      ids.add(f.fileId.toLowerCase());
      return true;
    });
  return valid ? { ...d, files: [...d.files].sort((a, b) => a.fileId.localeCompare(b.fileId)) }
    : { ok: false, files: [], error: r.error || (d && d.error) || '文件清单不完整或字段未知' };
}

def({
  id: 'cache.do-clean',
  title: '清理 Delivery Optimization 缓存',
  suggestion: 'cache-b',
  normalize: () => ({}),
  instances: () => [{}],
  available(scan) {
    const d = H.sec(scan, 'space')?.deliveryOptimization;
    if (!d || d.ok !== true) return { ok: false, reason: '本次未成功采集传递优化数据' };
    if (!nonnegative(d.count)) return { ok: false, reason: '传递优化文件数量未知' };
    if (!d.count) return { ok: false, reason: '没有传递优化文件' };
    return { ok: true };
  },
  confirm: () => '清理传递优化缓存',
  async plan(env) {
    const d = await doSnapshot(env);
    const files = d.files.filter(f => !f.isPinned && f.fileSizeInCache > 0);
    const bytes = files.reduce((n, f) => n + f.fileSizeInCache, 0);
    return body({
      summary: d.ok ? `按 FileId 清理 ${files.length} 个未固定的传递优化缓存（最多 ${H.fmtBytes(bytes)}）` : '传递优化文件清单未知，禁止清理',
      targets: files.map(f => target(`DO ${f.fileId}`, null, f.fileSizeInCache, '仅清理此 FileId', { fileId: f.fileId })),
      commands: [{ display: 'MSFT_DeliveryOptimizationFile.Delete(fileId=<逐项计划 ID>, deletePinned=false)',
        file: U.PWSH, args: ['-NoProfile', '-NonInteractive', '-File', path.join(__dirname, '../../ps/clean-do.ps1')] }],
      keep: ['固定文件（IsPinned）与计划外文件保留', '不停止服务、不改更新设置、不自动提权'],
      impact: ['之后 Windows 更新与 Microsoft Store 下载可能需要重新获取片段', '收益按缓存内字节计算，是上限而非保证'],
      expectedGainBytes: d.ok ? bytes : null,
      backup: '不做备份：系统缓存可重新下载，但不能恢复原缓存',
      rollback: '不可回滚；系统按需重新下载',
      prechecks: [H.pc('完整重查传递优化文件', d.ok, d.error || `${d.count} 个文件`),
        H.pc('当前进程有管理员权限', d.isAdmin === true, '不自动提权；非管理员只生成阻断计划'),
        H.pc('存在未固定的缓存文件', files.length > 0 && nonnegative(bytes), `${files.length} 个文件`)],
    });
  },
  async execute(env, plan) {
    const r = await env.pwshJson(ps('clean-do'), { timeoutMs: 120000,
      env: { ...process.env, CM_DO_FILES: JSON.stringify(plan.targets.map(t => ({ fileId: t.fileId, bytes: t.bytes }))) } });
    const d = r.data;
    const ok = r.ok && d?.ok === true && d.deleted === plan.targets.length && d.failed === 0;
    return { ok: !!ok, summary: ok ? `已请求删除 ${d.deleted} 个传递优化文件，等待核验`
      : `传递优化清理失败：${r.error || d?.error || '删除未全部完成'}`,
    details: d ? { deleted: d.deleted, failed: d.failed, failures: d.failures || [] } : null };
  },
  async verify(env, plan) {
    const d = await doSnapshot(env);
    const ids = new Set(d.files.map(f => f.fileId.toLowerCase()));
    const remaining = plan.targets.filter(t => ids.has(t.fileId.toLowerCase()));
    const checks = [H.pc('完整复查传递优化文件', d.ok, d.error || '枚举完成'),
      H.pc('计划内 FileId 全部消失', d.ok && remaining.length === 0, `剩余 ${remaining.length} 个计划内文件；计划外新文件不算失败`)];
    return { ok: checks.every(c => c.ok), checks };
  },
});

const cargoBase = cacheDef({
  id: 'cache.cargo-clean', title: '清理 Cargo 注册表缓存', suggestion: 'cache-b', phrase: '清理 Cargo 缓存',
  targetIdOf: () => 'cargo-registry', toolId: 'cargo-cache', toolName: 'cargo-cache',
});

async function localTree(p) {
  const r = await pathHasReparse(p);
  return !r.nonlocal && !r.reparse && !r.error;
}

def({
  ...cargoBase,
  available(scan, config, params) {
    const result = cargoBase.available(scan, config, params);
    if (!result.ok) return result;
    return nonnegative(cacheInfo(scan, config, 'cargo-registry').bytes)
      ? result : { ok: false, reason: 'Cargo 缓存占用未知或无效' };
  },
  async plan(env) {
    const info = cacheInfo(env.scan, env.config, 'cargo-registry');
    let cargoHome = null;
    try { cargoHome = localPath(process.env.CARGO_HOME || path.join(home(), '.cargo'), 'CARGO_HOME'); } catch { /* blocked below */ }
    const matches = !!cargoHome && H.samePath(info.dir, path.join(cargoHome, 'registry'));
    const pre = [H.pc('CARGO_HOME 与巡检目标一致', matches, `目标：${info.dir}；CARGO_HOME：${cargoHome || '不是本地绝对路径'}`)];
    let m = null;
    const rootStat = matches && await localTree(info.dir) ? await H.lstatSafe(info.dir) : null;
    if (rootStat?.isDirectory()) {
      try {
        await env.guard.assertMutable(info.dir);
        m = await walk(info.dir, { budgetMs: 30000 });
      } catch (e) { pre.push(H.pc('目标保护闸门', false, e.message)); }
    }
    pre.push(H.pc('完整重测缓存且无目录链接', m?.exists && m.complete && m.reparseSkipped === 0,
      m ? `${m.files} 个文件；跳过链接 ${m.reparseSkipped} 个` : '路径不匹配、包含重解析点或无法读取'));
    const exe = H.tool(env.scan, 'cargo-cache')?.path;
    const trust = exe && /^[A-Za-z]:[\\/]/.test(exe) && await localTree(exe) ? await toolTrust(exe) : { ok: false };
    let version = null;
    if (trust.ok) version = await H.query(env, exe, ['--version'], { cwd: home() });
    pre.push(H.pc('cargo-cache 入口可信且可运行', trust.ok && /^cargo-cache\s+\d+\./i.test(version || ''), version || '未找到可信的 cargo-cache.exe；本工具不会自动安装'));
    pre.push(await busyCheck(env, 'cargo', 'Cargo / Rust'));
    if (m?.exists) pre.push(await processCheck(env, [info.dir], 'Cargo 缓存目录', { blockingUnknown: true }));
    const st = trust.ok ? await H.lstatSafe(exe) : null;
    return body({
      summary: `清理 ${info.dir} 内的 index、cache、src（最多 ${H.fmtBytes(m?.allocatedBytes)}）`,
      targets: [target('Cargo registry', info.dir, m?.allocatedBytes ?? null, '仅注册表索引、压缩包与源码', {
        files: m?.files ?? null,
        identity: rootStat ? { dev: rootStat.dev, ino: rootStat.ino, birthtimeMs: rootStat.birthtimeMs } : null,
      })],
      commands: trust.ok ? [{ display: `CARGO_HOME=${cargoHome} "${exe}" --remove-dir registry`, file: exe,
        args: ['--remove-dir', 'registry'], cwd: home(), cargoHome,
        identity: st ? { size: st.size, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs } : null }] : [],
      keep: ['Cargo 安装的 bin、Git 依赖缓存与项目 target/ 不在清理范围', 'registry 根目录的标记文件保留'],
      impact: ['注册表索引、已下载 crate 压缩包及源码会删除；离线构建可能不可用', '之后构建需要重新下载依赖'],
      expectedGainBytes: m?.complete ? m.allocatedBytes : null,
      backup: '不做备份：缓存可重新下载，不等于能恢复原缓存',
      rollback: '不可回滚；需要时重新下载', prechecks: pre,
    });
  },
  async execute(env, plan, io) {
    const cmd = plan.commands[0];
    io.log(`$ ${cmd.display}`);
    const r = await env.run(cmd.file, cmd.args, { timeoutMs: 120000, cwd: cmd.cwd,
      env: { ...process.env, CARGO_HOME: cmd.cargoHome } });
    const ok = r.code === 0 && !r.timedOut && !r.error;
    return { ok, summary: ok ? 'Cargo 缓存清理命令完成，等待核验' : `Cargo 清理失败（退出码 ${r.code}${r.timedOut ? '，超时' : ''}）`,
      details: { exitCode: r.code, timedOut: !!r.timedOut } };
  },
  async verify(env, plan) {
    const root = plan.targets[0].path;
    const checks = [];
    for (const part of ['index', 'cache', 'src']) {
      const p = path.join(root, part);
      const safe = await localTree(p);
      const m = safe ? await walk(p, { budgetMs: 30000 }) : null;
      const gone = m && !m.exists && m.statErrorCode === 'ENOENT';
      const empty = m?.exists && m.complete && m.reparseSkipped === 0 && m.files === 0;
      checks.push(H.pc(`registry/${part} 已清空`, gone || empty, !m ? '路径包含链接或不可读' : gone ? '目录不存在' : `剩余 ${m.files} 个文件；完整测量 ${m.complete}`));
    }
    return { ok: checks.every(c => c.ok), checks };
  },
});
