'use strict';
// 动作定义：git 族（Phase 3 自 catalog.js 按族迁出，正文未改）。
const { def } = require('../registry');
const { isNotRepoError } = require('../../core/git');
const { H, NO_SCAN, OK, Q, U, WT_REASON, body, fsCmd, guard, localPath, lockCheck, markerOf, no, path, processCheck, target, walk } = require('../_shared');
def({
  id: 'git.quarantine-marker', title: '隔离无效 .git 标记', suggestion: 'repair',
  guard: 'invalid-git-marker',
  paramsSpec: { path: '最新巡检 git.invalidMarkers 中的目录（.git 所在目录）' },
  normalize: p => ({ path: localPath(p && p.path, 'path') }),
  instances: scan => H.arr(H.sec(scan, 'git') && H.sec(scan, 'git').invalidMarkers)
    .filter(m => m && m.path && !WT_REASON.test(m.reason || '')).map(m => ({ path: m.path })),
  confirm: () => '隔离无效 .git 标记',
  available(scan, config, params) {
    if (!scan) return NO_SCAN;
    const m = markerOf(scan, params.path);
    if (!m) return no('这个目录不在最新巡检的无效 .git 标记中');
    if (WT_REASON.test(m.reason || '')) return no('这是主仓库 worktree list 登记的路径，不是孤立标记；请在主仓库里自行核对（git worktree prune 属于 Git 写操作，本工具不做）');
    return OK;
  },
  async plan(env, params) {
    const m = markerOf(env.scan, params.path);
    const dir = m.path;
    const marker = path.join(dir, '.git');
    const st = await H.lstatSafe(marker);
    const pre = [H.pc('标记存在且不是链接', !!st && !st.isSymbolicLink(), !st ? `${marker} 不存在（可能已处理）` : st.isSymbolicLink() ? '是 junction/symlink，拒绝' : `${st.isDirectory() ? '目录' : '文件'} ${marker}`)];
    let res = null;
    try { res = await env.git(dir, ['rev-parse', '--show-toplevel']); } catch (e) { res = { code: -1, stderr: e.message, error: e.message }; }
    const notRepo = !!res && res.code !== 0 && isNotRepoError(res.stderr || res.error);
    pre.push(H.pc('现场：Git 确认这里不是仓库', notRepo,
      !res || res.code === -1 ? `无法运行 git：${(res && (res.stderr || res.error)) || '未知'}`
        : res.code === 0 ? `Git 已能识别为 ${String(res.stdout || '').trim()}，不需要隔离`
          : notRepo ? `${U.firstLine(res.stderr) || `退出码 ${res.code}`}`
            : `Git 查询失败但不是「不是仓库」（${U.firstLine(res.stderr) || res.error || `退出码 ${res.code}`}），不能按无效标记处理`));
    const up = await guard.ancestorWithGit(dir);
    pre.push(H.pc('上层目录都没有 .git', !up, up ? `${up} 有 .git：改名会让 ${dir} 的文件出现在外层仓库里，拒绝` : '没有'));
    let w = null;
    if (st && st.isDirectory() && !st.isSymbolicLink()) {
      w = await walk(marker, { budgetMs: 15000, sampleLimit: 200 });
      pre.push(await lockCheck(env, w.samples, w.complete ? null : '标记目录未遍历完成，只检查了已遍历部分'));
    } else if (st && st.isFile()) {
      pre.push(await lockCheck(env, [marker], null));
    }
    pre.push(await processCheck(env, [dir], '该目录'));
    let gOk = true, gDetail = '通过';
    try { await env.guard.assertInvalidGitMarker(marker, {}); } catch (e) { gOk = false; gDetail = e.message; }
    pre.push(H.pc('专用保护闸门（只放行这一个无效标记）', gOk, gDetail));
    return body({
      summary: `把 ${marker} 原地改名为 .git${Q.QUAR_TAG}-<时间戳>（内容不变、同卷瞬时、可回滚）`,
      targets: [target('无效 .git 标记', marker, w ? w.allocatedBytes : (st ? st.size : null), m.reason)],
      commands: [fsCmd(`重命名 "${marker}" → ".git${Q.QUAR_TAG}-<时间戳>"`)],
      keep: [`${dir} 下除 .git 标记以外的所有文件不动`, '标记里的内容（可能是损坏仓库残留的历史）原样保留在改名后的位置'],
      impact: [`之后 ${dir} 不再带 .git 标记，巡检不再把它列为 Git 不认的标记`, '若这是某个工具刻意留下的占位，它可能会重新创建；那时回滚会被拒绝（不会覆盖）', '同卷改名不释放空间'],
      expectedGainBytes: 0,
      backup: '原地改名隔离（同卷、瞬时、内容不变）',
      rollback: `改回 ${marker}；若原位置已出现新的 .git 则拒绝回滚`,
      prechecks: pre,
      facts: { dir, measure: w ? { files: w.files, allocatedBytes: w.allocatedBytes, complete: w.complete } : null },
    });
  },
  async execute(env, plan, io) {
    const m = await Q.quarantineMarker(plan.targets[0].path, env.stamp(), plan.facts.measure, io.log);
    return { ok: true, summary: `已隔离到 ${m.to}`, details: { moves: [m] }, undo: { moves: [m] } };
  },
  async verify(env, plan, result) {
    const m = result.details.moves[0];
    const gone = !(await H.lstatSafe(m.from));
    const there = !!(await H.lstatSafe(m.to));
    let res = null;
    try { res = await env.git(plan.facts.dir, ['rev-parse', '--show-toplevel']); } catch { res = null; }
    const top = res && res.code === 0 ? String(res.stdout || '').trim() : '';
    const queryOk = !!res && (res.code === 0 || isNotRepoError(res.stderr || res.error));
    const notRepo = queryOk && (res.code !== 0
      ? true
      : !H.samePath(top.replace(/\//g, '\\'), plan.facts.dir));
    return { ok: gone && there && notRepo, checks: [
      { name: '原 .git 已空出', ok: gone, detail: gone ? m.from : `${m.from} 仍存在` },
      { name: '隔离后的标记存在', ok: there, detail: m.to },
      { name: '该目录没有变成仓库', ok: notRepo, detail: !res ? '无法运行 git 复核' : !queryOk ? `Git 查询失败（${U.firstLine(res.stderr) || res.error || res.code}），不能确认` : notRepo ? (top ? `解析到外层 ${top}` : '不是仓库') : `意外：Git 认为它是仓库 ${top}` },
    ] };
  },
  async rollback(env, record, io) {
    return Q.restoreMoves(record.undo && record.undo.moves, io.log);
  },
});
