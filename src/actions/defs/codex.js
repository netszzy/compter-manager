'use strict';
// 动作定义：codex 族（Phase 3 自 catalog.js 按族迁出，正文未改）。
const { def } = require('../registry');
const { H, NO_SCAN, OK, Q, U, body, codexState, fsCmd, fsp, lockCheck, no, path, processCheck, target, walk } = require('../_shared');
def({
  id: 'codex.quarantine-old', title: '隔离旧版 Codex 独立 CLI', suggestion: 'cache-b',
  paramsSpec: {}, normalize: () => ({}), instances: () => [{}],
  confirm: () => '隔离旧版 Codex',
  available(scan, config) {
    if (!scan) return NO_SCAN;
    const s = codexState(scan, config);
    if (!s) return no('本次巡检没有 Codex 独立 CLI 的版本信息');
    if (!s.old.length) return no('没有需要隔离的旧版本');
    if (!s.cfgRoot || !H.samePath(s.cs.root, s.cfgRoot)) return no('巡检的根目录与配置不一致');
    return OK;
  },
  async plan(env) {
    const { cs, old } = codexState(env.scan, env.config);
    const root = cs.root;
    const currentReal = await U.realpathSafe(path.join(root, 'current'));
    const pre = [H.pc('current 链接可解析', !!currentReal, currentReal || `${path.join(root, 'current')} 无法解析`)];
    const relDir = old.length ? path.dirname(old[0].path) : path.join(root, 'releases');
    let live = [];
    try { live = (await fsp.readdir(relDir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name).sort(H.compareVersionNames); } catch { /* 下面会报 */ }
    const curName = currentReal ? path.basename(currentReal) : null;
    const below = curName ? live.filter(n => H.compareVersionNames(n, curName) < 0) : [];
    const prev = below.length ? below[below.length - 1] : null;
    const facts = {};
    const files = [];
    for (const v of old) {
      const st = await H.lstatSafe(v.path);
      const okDir = !!st && st.isDirectory() && !st.isSymbolicLink();
      const isCur = currentReal && (U.isInside(v.path, currentReal) || U.isInside(currentReal, v.path));
      const isPrev = prev && path.basename(v.path).toLowerCase() === prev.toLowerCase();
      pre.push(H.pc(`${v.name}：可以隔离`, okDir && !isCur && !isPrev && path.dirname(path.resolve(v.path)) === path.resolve(relDir),
        !okDir ? '目录不存在或是链接' : (isCur ? 'current 指向它' : (isPrev ? '它现在是上一版，按规则保留；请重新巡检' : '不是 current，也不是上一版'))));
      if (okDir) {
        const w = await walk(v.path, { budgetMs: 5000, sampleLimit: 100 });
        facts[U.norm(v.path)] = { files: w.files, allocatedBytes: w.allocatedBytes, complete: w.complete };
        files.push(...w.samples);
      }
    }
    pre.push(await processCheck(env, old.map(v => v.path), '这些旧版本目录', { blockingUnknown: true }));
    pre.push(await lockCheck(env, files, null));
    const codex = H.cliAgent(env.scan, 'codex');
    const primaryReal = codex && codex.primary ? await U.realpathSafe(codex.primary) : null;
    if (primaryReal) {
      const hit = old.find(v => U.isInside(v.path, primaryReal));
      pre.push(H.pc('codex 命令不指向旧版本', !hit, hit ? `codex 实际解析到 ${primaryReal}` : primaryReal));
    }
    const total = old.reduce((s, v) => s + (v.allocatedBytes || 0), 0);
    const container = path.join(root, Q.QUAR_TAG, '<时间戳>');
    return body({
      summary: `把 ${old.length} 个旧版本移到同卷 ${container}\\ 下，保留 current 与上一版`,
      targets: old.map(v => target(v.name, v.path, v.allocatedBytes, null)),
      commands: old.map(v => fsCmd(`移动 "${v.path}" → "${path.join(container, v.name)}"`)),
      keep: [`当前版本 ${curName || '未知'}`, `上一版 ${prev || '无'}`, 'current 链接、auto-update-version、install.lock 等安装器文件不动'],
      impact: ['隔离后这些旧版本不能再被直接启动；Codex 独立 CLI 只使用 current 指向的版本', `同卷移动不释放空间；确认无影响后可在执行记录页「永久删除隔离目录」释放约 ${H.fmtBytes(total)}`],
      expectedGainBytes: 0,
      backup: '同卷移动到隔离区（瞬时、可回滚）',
      rollback: '逐个移回 releases 原位置；任一原路径已被占用则整体拒绝',
      prechecks: pre,
      facts: { measures: facts, root },
    });
  },
  async execute(env, plan, io) {
    const r = await Q.quarantineInto(plan.targets.map(t => t.path), plan.facts.root, env.stamp(), plan.facts.measures, io.log);
    return {
      ok: r.ok,
      summary: r.ok ? `已隔离 ${r.moves.length} 个旧版本到 ${r.container}` : `隔离中断：${r.error}（已移动 ${r.moves.length} 个，可回滚）`,
      details: { container: r.container, moves: r.moves },
      undo: r.moves.length ? { moves: r.moves } : undefined,
    };
  },
  async verify(env, plan, result) {
    const checks = [];
    for (const m of result.details.moves) {
      const ok = !(await H.lstatSafe(m.from)) && !!(await H.lstatSafe(m.to));
      checks.push({ name: `已隔离 ${path.basename(m.from)}`, ok, detail: ok ? m.to : '移动结果与预期不符' });
    }
    const exe = path.join(plan.facts.root, 'current', 'bin', 'codex.exe');
    const has = await U.exists(exe);
    checks.push({ name: 'current 版本仍可用', ok: has, detail: has ? exe : `找不到 ${exe}` });
    return { ok: checks.every(c => c.ok), checks };
  },
  async rollback(env, record, io) {
    return Q.restoreMoves(record.undo && record.undo.moves, io.log);
  },
});
