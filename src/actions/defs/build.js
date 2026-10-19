'use strict';
// 动作定义：build 族（Phase 3 自 catalog.js 按族迁出，正文未改）。
const { def } = require('../registry');
const { H, KIND_NAME, NO_SCAN, OK, Q, body, fsCmd, fsp, liveGitFacts, localPath, lockCheck, no, path, processCheck, target, walk } = require('../_shared');
def({
  id: 'build.quarantine', title: '隔离构建目录', suggestion: 'cache-b',
  paramsSpec: { path: '最新巡检 space.buildDirs 中的一项' },
  normalize: p => ({ path: localPath(p && p.path, 'path') }),
  instances: scan => H.arr(H.sec(scan, 'space') && H.sec(scan, 'space').buildDirs)
    .filter(b => b.trackedFiles === 0 && b.ignored === true).map(b => ({ path: b.path })),
  confirm: () => '隔离构建目录',
  available(scan, config, params) {
    if (!scan) return NO_SCAN;
    const bd = H.arr(H.sec(scan, 'space') && H.sec(scan, 'space').buildDirs).find(b => H.samePath(b.path, params.path));
    if (!bd) return no('这个目录不在最新巡检的构建目录候选中');
    if (bd.trackedFiles !== 0) return no('巡检显示目录内有已跟踪文件（或未能确认）');
    if (bd.ignored !== true) return no('巡检显示目录未命中忽略规则（或未能确认）');
    if (!bd.repo) return no('巡检没有确定所属仓库');
    return OK;
  },
  async plan(env, params) {
    const bd = H.arr(H.sec(env.scan, 'space').buildDirs).find(b => H.samePath(b.path, params.path));
    const dir = bd.path;
    const st = await H.lstatSafe(dir);
    const pre = [H.pc('目录存在且不是链接', !!st && st.isDirectory() && !st.isSymbolicLink(), st ? (st.isSymbolicLink() ? '这是 junction/symlink，拒绝' : dir) : '目录不存在')];
    let w = null;
    if (st && st.isDirectory() && !st.isSymbolicLink()) {
      const g = await liveGitFacts(env, bd.repo, dir);
      pre.push(H.pc('现场：没有已跟踪文件', g.ok && g.tracked === 0, g.ok ? `git ls-files 返回 ${g.tracked} 个已跟踪文件` : g.detail));
      pre.push(H.pc('现场：命中忽略规则', g.ok && g.ignored, g.ok ? (g.ignored ? 'git check-ignore 命中' : `git check-ignore 未命中（退出码 ${g.ignoreCode}）`) : g.detail));
      w = await walk(dir, { budgetMs: 15000, sampleLimit: 500 });
      // 没遍历完/有拒绝访问时，「没发现嵌套 .git」不是结论：不能把未检查的部分当成没有。
      const walked = w.complete && w.denied === 0;
      pre.push(H.pc('目录内没有嵌套 .git（已完整遍历）', walked && !w.gitMarkers.length,
        w.gitMarkers.length ? `发现：${w.gitMarkers.slice(0, 3).join('；')}`
          : walked ? `已遍历 ${w.files} 个文件`
            : `遍历未完成（${w.complete ? `拒绝访问 ${w.denied} 处` : '达到时间预算'}），未检查的部分不能当作没有 .git`));
      pre.push(await lockCheck(env, w.samples, w.complete ? null : '目录未遍历完成，只检查了已遍历部分'));
      pre.push(await processCheck(env, [dir], '该目录'));
      if (bd.kind === 'next-build') {
        // Next.js 服务的 node.exe 不在 .next 里，上一项看不到它；按命令行是否引用这个项目再查一次
        const r = await env.guard.processesReferencing([bd.repo, dir]);
        pre.push(H.pc('没有进程的命令行引用这个项目（可能正在 serve 它）', r.ok && r.processes.length === 0,
          !r.ok ? `无法查询进程：${r.error}` : r.processes.length ? `正在运行：${r.processes.map(p => `${p.name}(${p.pid})`).join('、')}；先停掉服务再隔离` : '未发现'));
      }
    }
    // 隔离到同卷盘符根下的容器：不能在仓库里原地改名，否则新名字逃出 .gitignore，几 GiB 产物变成仓库的未跟踪内容
    const qroot = Q.outsideContainerRoot(dir);
    const dest = path.join(qroot, '<时间戳>', Q.encodePath(dir));
    const repoAbove = await env.guard.ancestorWithGit(path.join(qroot, 'x'));
    pre.push(H.pc('隔离容器不在任何 Git 仓库里', !repoAbove, repoAbove ? `${repoAbove} 有 .git，隔离进去会变成它的未跟踪内容` : qroot));
    // 同卷判断必须用实际容器根（CM_QUARANTINE_ROOT 可改到别的盘），不是源目录所在盘的根。
    const [stSrc, stRoot] = await Promise.all([fsp.stat(path.dirname(dir)).catch(() => null), fsp.stat(path.parse(qroot).root).catch(() => null)]);
    pre.push(H.pc('隔离容器与原目录同卷（移动是瞬时改名，不复制）', !!stSrc && !!stRoot && stSrc.dev === stRoot.dev,
      stSrc && stRoot ? (stSrc.dev === stRoot.dev ? `同卷 ${path.parse(qroot).root}` : `容器 ${qroot} 与原目录不在同一卷，拒绝跨卷移动`) : '无法读取卷信息'));
    return body({
      summary: `把 ${dir} 移到同卷、仓库外的隔离容器 ${qroot}（瞬时改名，不释放空间，可回滚）`,
      targets: [target(`${KIND_NAME[bd.kind] || '构建目录'}`, dir, bd.allocatedBytes, `仓库 ${bd.repo}`)],
      commands: [fsCmd(`移动 "${dir}" → "${dest}"`)],
      keep: [`仓库 ${bd.repo} 的源码、锁文件与其他目录不动`],
      impact: [
        bd.kind === 'next-build' ? '.next 可能是运行服务依赖的构建产物；隔离后需要重新 build 才能启动' : '下次构建会全量重建，耗时较长且可能需要联网下载依赖',
        `同卷改名不释放空间；确认无影响后可在执行记录页「永久删除隔离目录」释放约 ${H.fmtBytes(bd.allocatedBytes)}`,
      ],
      expectedGainBytes: 0,
      backup: `移到 ${qroot} 下的隔离容器（同卷、瞬时、可回滚；不在任何仓库里，不会变成未跟踪文件）`,
      rollback: `移回原位置 ${dir}；若原位置已被重新生成的目录占用则拒绝回滚`,
      prechecks: pre,
      facts: { measure: w ? { files: w.files, allocatedBytes: w.allocatedBytes, complete: w.complete } : null },
    });
  },
  async execute(env, plan, io) {
    const dir = plan.targets[0].path;
    const m = await Q.quarantineOutside(dir, env.stamp(), plan.facts.measure, io.log);
    return { ok: true, summary: `已隔离到 ${m.to}`, details: { moves: [m] }, undo: { moves: [m] } };
  },
  async verify(env, plan, result) {
    const m = result.details.moves[0];
    const gone = !(await H.lstatSafe(m.from));
    const st = await H.lstatSafe(m.to);
    const repoAbove = await env.guard.ancestorWithGit(m.to);
    const checks = [
      { name: '原路径已空出', ok: gone, detail: gone ? m.from : `${m.from} 仍存在` },
      { name: '隔离目录存在', ok: !!st && st.isDirectory(), detail: m.to },
      { name: '隔离目录不在任何 Git 仓库里', ok: !repoAbove, detail: repoAbove ? `${repoAbove} 有 .git` : '通过' },
    ];
    return { ok: checks.every(c => c.ok), checks };
  },
  async rollback(env, record, io) {
    return Q.restoreMoves(record.undo && record.undo.moves, io.log);
  },
});
