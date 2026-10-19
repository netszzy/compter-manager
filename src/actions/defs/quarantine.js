'use strict';
// 动作定义：quarantine 族（Phase 3 自 catalog.js 按族迁出，正文未改）。
const { def, isPurgeable } = require('../registry');
const { EXEC_ID_RE, H, OK, Q, U, badParams, body, fsCmd, fsp, lockCheck, path, processCheck, target, walk } = require('../_shared');
def({
  id: 'quarantine.purge', title: '永久删除隔离目录', suggestion: null,
  paramsSpec: { execId: '一次已完成的隔离执行记录 id' },
  normalize: p => {
    const execId = String((p && p.execId) || '');
    if (!EXEC_ID_RE.test(execId)) throw badParams('execId 参数无效');
    return { execId };
  },
  instances: () => [],
  // 只从执行记录页发起，不进建议列表。
  onDemand: true,
  confirm: () => '永久删除隔离目录',
  available: () => OK,
  async plan(env, params) {
    const rec = await env.records.get(params.execId);
    // 上次永久删除只完成一部分时，已删除的条目不再列入，剩余的可以重试。
    const removedBefore = new Set(H.arr(rec && rec.purgeRemoved).map(U.norm));
    const moves = H.arr(rec && rec.undo && rec.undo.moves).filter(m => !removedBefore.has(U.norm(m.to)));
    const pre = [
      H.pc('执行记录存在', !!rec, rec ? `${rec.actionId}（${rec.startedAt}）` : '找不到这条执行记录'),
      H.pc('是隔离类执行', !!rec && isPurgeable(rec.actionId), rec ? rec.actionId : '-'),
      H.pc('执行已成功', !!rec && rec.status === 'succeeded', rec ? `状态：${rec.status}` : '-'),
      H.pc('没有被回滚', !(rec && (rec.rolledBack || (rec.rollback && rec.rollback.status === 'succeeded'))), rec && rec.rollback ? `回滚状态：${rec.rollback.status}` : '未回滚'),
      H.pc('没有被永久删除过', !(rec && rec.purged), rec && rec.purged ? `已由 ${rec.purgedBy} 删除` : (removedBefore.size ? `上次只删除了 ${removedBefore.size} 项，本次处理剩余部分` : '未删除')),
      H.pc('记录中有待删除的隔离条目', moves.length > 0, `${moves.length} 项`),
    ];
    const files = [];
    for (const m of moves) {
      const st = await H.lstatSafe(m.to);
      pre.push(H.pc(`隔离目录在案且存在：${path.basename(m.to)}`, !!st && st.isDirectory() && Q.isQuarantinePath(m.to),
        !st ? `${m.to} 不存在` : (!Q.isQuarantinePath(m.to) ? '名字不含 .cm-quarantine，拒绝' : m.to)));
      if (st && st.isDirectory()) files.push(...(await walk(m.to, { budgetMs: 5000, sampleLimit: 200 })).samples);
    }
    if (moves.length) {
      pre.push(await processCheck(env, moves.map(m => m.to), '隔离目录'));
      pre.push(await lockCheck(env, files, null));
    }
    const total = moves.reduce((s, m) => s + (m.allocatedBytes || 0), 0);
    // 本工具自己的隔离容器可能位于受保护目录（如 ~/.codex）内，只对登记在案的容器内路径放行 protected 规则。
    const inContainer = p => path.resolve(p).split(/[\\/]+/).slice(0, -1).some(s => s.toLowerCase() === Q.QUAR_TAG);
    return body({
      summary: `永久删除 ${moves.length} 个隔离目录（约 ${H.fmtBytes(total)}），不跟随其中的 junction/symlink`,
      targets: moves.map(m => target(`隔离目录（原 ${m.from}）`, m.to, m.allocatedBytes, m.files != null ? `${m.files} 个文件` : null, inContainer(m.to) ? { allow: ['protected'] } : {})),
      commands: moves.map(m => fsCmd(`永久删除 "${m.to}"（先拆除其中的链接，只删链接本身）`)),
      keep: ['原位置如已重新生成的目录不受影响', '其他执行记录的隔离目录不受影响'],
      impact: ['删除后无法恢复；隔离期即观察期，请确认这段时间内构建/运行都正常', `预计释放约 ${H.fmtBytes(total)}（以隔离时测量为准）`],
      expectedGainBytes: total,
      backup: '无备份：永久删除后无法恢复',
      rollback: '不可回滚',
      prechecks: pre,
      facts: { sourceExecId: params.execId },
    });
  },
  async execute(env, plan, io) {
    const rec = await env.records.get(plan.facts.sourceExecId);
    const recorded = H.arr(rec && rec.undo && rec.undo.moves).map(m => m.to);
    const paths = plan.targets.map(t => t.path);
    const r = await Q.purge(paths, recorded, { log: io.log });
    for (const c of Q.containersOf(H.arr(rec && rec.undo && rec.undo.moves))) await Q.removeEmptyDir(c, io.log);
    if (r.removed.length) {
      const purgeRemoved = [...H.arr(rec && rec.purgeRemoved), ...r.removed];
      const all = H.arr(rec && rec.undo && rec.undo.moves).every(m => purgeRemoved.some(p => H.samePath(p, m.to)));
      const patch = { id: plan.facts.sourceExecId, purged: all, purgeRemoved, purgedBy: env.execId, purgedAt: new Date(env.nowMs()).toISOString() };
      try {
        await env.records.update(plan.facts.sourceExecId, patch);
      } catch (e) {
        // 删除已经发生；源记录更新失败时写旁路标记，回滚闸门与执行记录列表仍能看到「已删除」。
        await fsp.writeFile(path.join(env.dirs.actions, `${plan.facts.sourceExecId}.purged.json`), JSON.stringify(patch, null, 2), 'utf8');
        io.log(`源执行记录更新失败（${e.message}），已写旁路删除标记；这些隔离目录不能再回滚`);
      }
    }
    return { ok: r.ok, summary: r.summary, details: { removed: r.removed, linksRemoved: r.linksRemoved } };
  },
  async verify(env, plan) {
    const checks = [];
    for (const t of plan.targets) {
      const gone = !(await H.lstatSafe(t.path));
      checks.push({ name: `已删除 ${path.basename(t.path)}`, ok: gone, detail: gone ? t.path : `${t.path} 仍存在` });
    }
    return { ok: checks.every(c => c.ok), checks };
  },
});
