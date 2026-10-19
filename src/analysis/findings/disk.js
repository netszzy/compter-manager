'use strict';
const DP = require('../../rules/diskPolicy');
const { aboutMiB, fmtGiB, fmtInt, isNum, measureState, sumKnown } = require('../lib.js');
const { byTrackedDesc } = require('../facts.js');

// ---------- 发现 ----------

// 跌破告警线一半，或剩余低于这个绝对量，就不只是"提醒"，而是必须优先处理的空间风险。
const DISK_CRITICAL_FREE_GIB = 10;
function diskSeverity(v, th) {
  const warnPct = Number(th.diskFreeWarnPct), warnGiB = Number(th.diskFreeWarnGiB);
  const halfPct = Number.isFinite(warnPct) ? warnPct / 2 : 7.5;
  const halfGiB = Number.isFinite(warnGiB) ? warnGiB / 2 : 30;
  if ((isNum(v.pct) && v.pct < halfPct) || (isNum(v.freeGiB) && v.freeGiB < halfGiB)
    || (isNum(v.freeGiB) && v.freeGiB < DISK_CRITICAL_FREE_GIB)) return 'high';
  return 'medium';
}

function diskFindings(d, th, add) {
  if (!d) return;
  // 阈值本身被配坏时不能静默：diskPolicy 已回退默认口径，这里把回退说出去。
  const thNotes = DP.lines(th).notes || [];
  if (thNotes.length) {
    add({
      id: 'disk-threshold-invalid', severity: 'medium', category: 'coverage', section: 'system',
      title: `磁盘告警阈值有非法取值，已按默认口径回退（${thNotes.length} 项）`,
      detail: `${thNotes.join('；')}。告警线不能因为键缺失或写成 null／"abc" 就折成 0 而整体静默。`,
      paths: [],
    });
  }
  for (const v of d.low) {
    add({
      id: `disk-low-${v.letter}`, severity: diskSeverity(v, th), category: 'space', section: 'system',
      title: `${v.letter} 剩余空间偏低：约 ${fmtGiB(v.freeBytes)}（${v.pct}%）`,
      detail: v.held
        ? `上一次已在告警，本次回到告警线（${th.diskFreeWarnPct}% 或 ${th.diskFreeWarnGiB} GiB）之上但还没到恢复线（${v.recoverPctGiB.pct}% 且 ${v.recoverPctGiB.gib} GiB，两条要同时满足；当前 ${v.freeGiB} GiB），所以先保持提示、不反复抖动。先按实际分配口径定位大目录，再按批次申请清理，不按「看起来很大」直接删除。`
        : `低于提示阈值（可用比例低于 ${th.diskFreeWarnPct}% 或可用低于 ${th.diskFreeWarnGiB} GiB）。先按实际分配口径定位大目录，再按批次申请清理，不按「看起来很大」直接删除。`,
      paths: [`${v.letter}\\`],
    });
  }
  // 数据不全、没能参与判定的卷：单独说出去，不能让"剩下的卷都宽裕"覆盖掉它们。
  if (d.skipped && d.skipped.length) {
    add({
      id: 'disk-volume-unmeasured', severity: 'info', category: 'coverage', section: 'system',
      title: `${d.skipped.length} 个卷的容量数据不全，未参与低容量判定`,
      detail: `${d.skipped.map(s => `${s.letter} ${s.reason}`).join('；')}。未判定不等于没有压力，这些盘本次不能算宽裕。`,
      paths: d.skipped.map(s => `${s.letter}\\`),
    });
  }
  for (const grp of d.groups) {
    const disk = d.disks.find(x => Array.isArray(x.letters) && x.letters.includes(grp[0]));
    add({
      id: `shared-disk-${grp.join('-')}`, severity: 'info', category: 'environment', section: 'system',
      title: `${grp.join(' 与 ')} 是同一块物理盘的分区${disk && disk.model ? `（${disk.model}）` : ''}`,
      detail: `同盘分区不能互为备份：把 ${grp[0]} 的内容复制到 ${grp.slice(1).join('、')} 不能抵御物理盘故障，重要内容应保存在另一块物理盘。`,
      paths: [],
    });
  }
}

const changeText = r => `已跟踪 ${fmtInt(r.trackedChanges)}，未跟踪 ${fmtInt(r.untrackedEntries)}`;
const dirtyKindLabel = r => {
  if (isNum(r.trackedChanges) && r.trackedChanges > 0) return '有已跟踪改动';
  if (isNum(r.trackedChanges) && r.trackedChanges === 0 && isNum(r.untrackedEntries) && r.untrackedEntries > 0) return '仅未跟踪';
  return '改动类型未知';
};

function dirtySplitText(g) {
  const hidden = Math.max(0, g.dirty - g.dirtyRepos.length);
  const parts = [];
  if (g.trackedDirty.length) parts.push(`${fmtInt(g.trackedDirty.length)} 个有已跟踪改动`);
  if (g.untrackedOnly.length) parts.push(`${fmtInt(g.untrackedOnly.length)} 个只有未跟踪条目`);
  if (g.unknownDirty.length) parts.push(`${fmtInt(g.unknownDirty.length)} 个改动类型未知`);
  let text = parts.length ? `明细里 ${parts.join('，')}。` : '';
  if (hidden) text += `另有 ${fmtInt(hidden)} 个只在汇总里，类型未知。`;
  if (g.untrackedOnly.length) text += '只有未跟踪条目的副本同样默认保护，不能据此清理。';
  return text;
}

function gitFindings(g, add) {
  if (!g) return;
  if (g.unchecked > 0) {
    add({
      id: 'git-status-unknown', severity: 'info', category: 'coverage', section: 'git',
      title: `${fmtInt(g.unchecked)} 个工作副本的 Git 状态未知`,
      detail: 'git status 查询失败，这些仓库既不能算有改动，也不能算干净；在补查前不要据此得出「全部干净」的结论，也不要删除它们的任何文件。',
      paths: g.repos.filter(r => r.dirty == null).map(r => r.path).slice(0, 20),
    });
  }
  if (g.dirty > 0) {
    const examples = g.dirtyRepos.filter(r => !r.isLinkedWorktree)
      .slice().sort(byTrackedDesc)
      .slice(0, 6).map(r => `${r.path}（${changeText(r)}）`);
    const split = dirtySplitText(g);
    add({
      id: 'dirty-repos', severity: 'high', category: 'data-risk', section: 'git',
      title: `${fmtInt(g.dirty)} 个工作副本有未提交修改或未跟踪条目（共 ${fmtInt(g.total)} 个）`,
      detail: `默认保护，不得删除、重置或清理。${split ? `${split}` : ''}${examples.length ? `重点例子：${examples.join('；')}。` : ''}「未跟踪条目」采用 Git normal 模式，目录可能计为一个条目，不是逐文件总数。`,
      paths: g.dirtyRepos.map(r => r.path),
    });
  }
  const linkedDirtyN = Math.max(g.linkedDirty.length, g.linkedDirtyCount || 0);
  if (linkedDirtyN > 0) {
    const all = g.linkedCount > 0 && linkedDirtyN >= g.linkedCount;
    // 三态口径：有 worktree 大小未知或是下界时，合计不能说成"约"。
    const wtStates = g.linkedDirty.map(r => measureState(r));
    const wtKnown = wtStates.filter(s => s.known);
    const total = sumKnown(wtStates.map(s => s.bytes));
    const wtLower = wtKnown.length < wtStates.length || wtKnown.some(s => s.lowerBound);
    const listed = g.linkedDirty.map((r, i) => `${r.path}（${changeText(r)}，${aboutMiB(wtStates[i].bytes, wtStates[i].lowerBound)}）`);
    const notes = [];
    if (g.linkedDirty.length < linkedDirtyN) notes.push(`明细列出 ${g.linkedDirty.length} 个，统计为 ${linkedDirtyN} 个`);
    if (g.detachedLinked.length) notes.push(`其中 ${g.detachedLinked.length} 个处于 detached HEAD，这本身不表示孤立或可删除`);
    if (g.wtEntries.length) {
      notes.push(g.prunable.length || g.missingWt.length
        ? `Git 标记 ${g.prunable.length} 个为 prunable、${g.missingWt.length} 个注册路径不存在，仍需逐个确认`
        : '所有已列出的注册路径均存在，没有发现 Git 标记为 prunable 的项');
    }
    const totalText = wtKnown.length ? `合计实际占用${aboutMiB(total, wtLower)}` : '合计大小未知（明细里没有一个是已知大小）';
    add({
      id: 'linked-worktrees-dirty', severity: 'high', category: 'data-risk', section: 'git',
      title: `${linkedDirtyN} 个附加 Worktree ${all ? '全部' : ''}有改动，必须保留`,
      detail: `${listed.length ? `${listed.join('；')}；${totalText}。` : '巡检明细未列出具体路径。'}这些 Worktree 的数据风险远高于空间收益。${notes.length ? notes.join('；') + '。' : ''}`,
      paths: g.linkedDirty.map(r => r.path),
    });
  }
  if (g.conflicts > 0 || g.conflictRepos.length) {
    add({
      id: 'git-conflicts', severity: 'high', category: 'data-risk', section: 'git',
      title: `${fmtInt(g.conflictRepos.length || g.conflicts)} 个工作副本存在未合并冲突`,
      detail: '冲突状态下的工作副本最容易在清理或切换时丢失改动，先由用户在对应工具里处理冲突。',
      paths: g.conflictRepos.map(r => r.path),
    });
  }
  if (g.invalid.length) {
    add({
      id: 'invalid-git-markers', severity: 'low', category: 'data-risk', section: 'git',
      title: `${g.invalid.length} 处 .git 标记不能被 Git 识别`,
      detail: '不是可清理的孤立 Worktree，也不按正常仓库计数；本工具永不删除它们。孤立标记可用「隔离无效 .git 标记」原地改名（内容不变、可回滚，标准级自动修复）；worktree list 登记的路径需在主仓库里自行核对。',
      paths: g.invalid.map(m => m.path),
    });
  }
}

module.exports = { DISK_CRITICAL_FREE_GIB, diskSeverity, diskFindings, changeText, dirtyKindLabel, dirtySplitText, gitFindings };
