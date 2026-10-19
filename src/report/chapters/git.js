'use strict';
const AN = require('../../analysis');
const { CHAPTERS, code, fmtInt, fmtMiB, isNum, mib, notCollected, objs, sectionBanner, sectionInfo, table } = require('../util.js');

// ---------- 五、项目、Git 与 Worktree ----------

function chGit(scan, a) {
  const out = [`## ${CHAPTERS[4]}`, ''];
  const S = sectionInfo(scan, 'git');
  const g = S.data;
  if (!g) return out.concat([notCollected(S), '在补采前，请把所有项目目录视为必须保留。', '']);
  out.push(...sectionBanner(S));
  const repos = objs(g.repos);
  const sum = g.summary && typeof g.summary === 'object' ? g.summary : {};
  const n = (v, fb) => (isNum(v) ? v : fb);
  const total = n(sum.total, repos.length);
  const dirty = n(sum.dirty, repos.filter(r => r.dirty).length);
  const unchecked = n(sum.unchecked, repos.filter(r => r.dirty == null).length);
  const clean = n(sum.clean, Math.max(0, total - dirty - unchecked));

  out.push('### 1. 仓库情况', '');
  const roots = objs(g.roots);
  const disc = g.discovery || {};
  out.push(`本轮从 ${roots.length} 个项目根目录出发进行有界目录发现（访问 ${fmtInt(disc.dirsVisited)} 个目录${disc.truncated ? '，达到遍历上限' : ''}${disc.denied ? `，${fmtInt(disc.denied)} 个拒绝访问` : ''}），再用 Git 实际查询确认：`, '');
  out.push(`- **${fmtInt(total)} 个独立工作副本**`);
  out.push(`- **${fmtInt(dirty)} 个有改动或未跟踪条目**`);
  const listedDirty = repos.filter(r => r.dirty);
  const shape = AN.classifyDirty(listedDirty);
  const hiddenDirty = Math.max(0, dirty - listedDirty.length);
  const bits = [];
  if (shape.tracked.length) bits.push(`${fmtInt(shape.tracked.length)} 个有已跟踪改动`);
  if (shape.untrackedOnly.length) bits.push(`${fmtInt(shape.untrackedOnly.length)} 个只有未跟踪条目`);
  if (shape.unknown.length) bits.push(`${fmtInt(shape.unknown.length)} 个改动类型未知`);
  if (bits.length || hiddenDirty) {
    out.push(`- 明细中 ${bits.join('，') || '没有逐条列出的改动类型'}${hiddenDirty ? `；另有 ${fmtInt(hiddenDirty)} 个只在汇总里，类型未知` : ''}`);
  }
  if (shape.untrackedOnly.length) out.push('- 只有未跟踪条目的副本同样默认保护，不能据此清理');
  if (unchecked > 0) out.push(`- **${fmtInt(unchecked)} 个状态未知（git status 失败，既不算干净也不算有改动）**`);
  out.push(`- **${fmtInt(clean)} 个干净**`);
  const conflicts = n(sum.conflicts, 0);
  out.push(conflicts > 0 ? `- **${fmtInt(conflicts)} 个存在未合并冲突**` : '- 未发现 Git 报告的未合并冲突条目');
  out.push('', '「未跟踪条目」采用 Git normal 模式，目录可能计为一个条目，**不是逐文件总数**。', '');

  const dirtyMain = repos.filter(r => r.dirty && !r.isLinkedWorktree)
    .sort((x, y) => ((y.trackedChanges || 0) - (x.trackedChanges || 0)) || ((y.untrackedEntries || 0) - (x.untrackedEntries || 0)));
  if (dirtyMain.length) {
    out.push('重点例子：', '');
    out.push(...table(['工作副本', '已跟踪改动', '未跟踪条目', '分支'], dirtyMain.slice(0, 12).map(r => [
      code(r.path), fmtInt(r.trackedChanges), fmtInt(r.untrackedEntries), r.detached ? 'detached HEAD' : (r.branch || '未知'),
    ]), [1, 2]), '');
    if (dirtyMain.length > 12) out.push(`另有 ${dirtyMain.length - 12} 个有改动的工作副本，完整清单见「导出必须保留清单」。`, '');
  }
  if (repos.length < total) out.push(`本次明细列出 ${repos.length} 个工作副本，统计以汇总为准（共 ${fmtInt(total)} 个）。`, '');
  const ahead = n(sum.aheadOfUpstream, 0);
  if (ahead > 0) out.push(`还有 ${fmtInt(ahead)} 个本地分支领先于**本地缓存的上游引用**。本轮没有执行 \`fetch\`，因此没有把这些数字宣称为远端当前状态。`, '');
  const inv = objs(g.invalidMarkers);
  if (inv.length) {
    out.push(`另有 ${inv.length} 处发现 \`.git\` 标记，但不能被 Git 识别为正常仓库；没有把它们误计为可清理的孤立 Worktree，也没有修复它们：`, '');
    for (const m of inv) out.push(`- ${code(m.path)}：${m.reason || '原因未知'}`);
    out.push('');
  }

  out.push('### 2. 附加 Worktree', '');
  const linked = repos.filter(r => r.isLinkedWorktree);
  if (!linked.length) out.push(isNum(sum.linkedWorktrees) && sum.linkedWorktrees > 0
    ? `汇总记录 ${fmtInt(sum.linkedWorktrees)} 个附加 Worktree，但明细未列出。` : '本次没有发现附加 Worktree。', '');
  else {
    const allDirty = linked.every(r => r.dirty === true);
    const dirtyUnknown = linked.filter(r => r.dirty == null).length;
    out.push(`共 ${linked.length} 个附加 Worktree${allDirty ? '，**全部有改动，全部保留**' : dirtyUnknown ? `，其中 ${dirtyUnknown} 个改动状态未知（按有改动保留）` : ''}：`, '');
    out.push(...table(['路径', '已跟踪改动', '未跟踪条目', '实际占用 MiB', 'HEAD'], linked.map(r => [
      code(r.path), fmtInt(r.trackedChanges), fmtInt(r.untrackedEntries), mib(r.allocatedBytes), r.detached ? 'detached' : (r.branch || '未知'),
    ]), [1, 2, 3]), '');
    const known = linked.filter(r => isNum(r.allocatedBytes));
    const unknownN = linked.length - known.length;
    const bytes = known.reduce((s, r) => s + r.allocatedBytes, 0);
    out.push(known.length
      ? `合计${unknownN ? '至少' : '仅约'} **${fmtMiB(bytes)}**${unknownN ? `（另有 ${unknownN} 个未测到大小）` : ''}。`
      : '附加 Worktree 的实际占用未知（全部未测到）；不能据此认为它们很小。', '');
    const wts = repos.flatMap(r => objs(r.worktrees));
    const prunable = wts.filter(w => w.prunable).length;
    const gone = wts.filter(w => w.exists === false).length;
    if (wts.length) {
      out.push(prunable || gone
        ? `Git 标记 ${prunable} 个为 \`prunable\`、${gone} 个注册路径不存在；仍需逐个确认，不能直接清理。`
        : '所有已列出的注册路径均存在，没有发现 Git 标记为 `prunable` 的项。');
    }
    if (linked.some(r => r.detached)) out.push(`${linked.filter(r => r.detached).length} 个 Worktree 处于 detached HEAD，**这本身不表示孤立或可删除**。`);
    if (linked.some(r => r.dirty)) out.push('', '结论很明确：**这几个 Worktree 的数据风险远高于空间收益。**');
    out.push('');
  }
  return out;
}

module.exports = { chGit };
