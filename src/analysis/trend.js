'use strict';
const U = require('./pure');
const { fmtGiB, isNum } = require('./lib.js');

function trendFindings(scan, facts, thresholds, historyTail) {
  const previous = require('../rules/trend').previousOf(Array.isArray(historyTail) ? historyTail : [], scan && scan.id);
  if (!previous) return [];
  const sec = id => scan && scan.sections && scan.sections[id];
  const currentReuse = id => {
    const s = sec(id);
    return !!(s && (s.freshness === 'user-reuse' || s.reusedFrom));
  };
  const previousReuse = id => previous.freshness && previous.freshness[id]
    ? previous.freshness[id] === 'user-reuse'
    : (previous.reused || []).includes(id);
  const suppress = id => currentReuse(id) && previousReuse(id);
  const out = [];
  const add = (id, severity, section, title, detail, category = 'hardware') => out.push({ id, severity, category, section, title, detail, paths: [] });

  const system = sec('system');
  if (!suppress('system') && system && system.status !== 'error' && system.status !== 'skipped' && system.data) {
    const before = new Map((previous.volumes || []).filter(v => v && v.letter).map(v => [String(v.letter).toUpperCase(), v.freeBytes]));
    const rawMin = Number(thresholds.trendVolumeDropGiB);
    const minGiB = Number.isFinite(rawMin) && rawMin > 0 ? rawMin : 20;
    for (const v of system.data.volumes || []) {
      const letter = String(v.letter || '').toUpperCase();
      const old = before.get(letter);
      if (!/^[A-Z]:$/.test(letter) || !isNum(old) || !isNum(v.freeBytes)) continue;
      const dropGiB = (old - v.freeBytes) / U.GiB;
      if (dropGiB > 0 && dropGiB >= minGiB) add(`trend-volume-drop-${letter}`, 'medium', 'system',
        `${letter} 可用空间较上次减少 ${fmtGiB(dropGiB * U.GiB)}`,
        `与巡检 ${previous.id} 相比，可用空间减少 ${fmtGiB(dropGiB * U.GiB)}（阈值 ${minGiB} GiB）；这是历史变化提示，不等同于磁盘故障。`, 'space');
    }
  }

  const health = sec('health');
  if (!suppress('health') && health && health.status !== 'error' && health.status !== 'skipped' && health.data) {
    const currentErrors = health.data.events && health.data.events.errors;
    const beforeErrors = previous.health && previous.health.diskEventErrors;
    if (isNum(currentErrors) && isNum(beforeErrors) && currentErrors - beforeErrors >= 1) {
      add('trend-disk-errors', 'high', 'health', '磁盘类错误较上次增加',
        `System 日志磁盘类错误从 ${beforeErrors} 条增至 ${currentErrors} 条（巡检 ${previous.id}）；先复核事件与备份状态。`);
    }
    const currentUnhealthy = (health.data.disks || []).filter(d => d.healthStatus && !/^healthy$/i.test(String(d.healthStatus))).length;
    const beforeUnhealthy = previous.health && previous.health.unhealthyDisks;
    if (isNum(beforeUnhealthy) && currentUnhealthy - beforeUnhealthy >= 1) {
      add('trend-unhealthy-disks', 'high', 'health', '健康异常物理盘较上次增加',
        `健康异常物理盘从 ${beforeUnhealthy} 块增至 ${currentUnhealthy} 块（巡检 ${previous.id}）；先复核对应设备状态与备份。`);
    }
  }

  const git = sec('git');
  const currentDirty = facts.git && facts.git.dirty;
  const beforeDirty = previous.dirtyRepos;
  const rawJump = Number(thresholds.trendDirtyRepoJump);
  const dirtyJump = Number.isFinite(rawJump) && rawJump > 0 ? rawJump : 10;
  if (!suppress('git') && git && git.status !== 'error' && git.status !== 'skipped' && isNum(currentDirty) && isNum(beforeDirty)
    && currentDirty > beforeDirty && currentDirty - beforeDirty >= dirtyJump) {
    add('trend-dirty-repos', 'info', 'git', `有改动的仓库较上次增加 ${currentDirty - beforeDirty} 个`,
      `有改动的仓库从 ${beforeDirty} 个增至 ${currentDirty} 个（巡检 ${previous.id}）；这表示工作树状态变化，不是清理建议。`, 'data-risk');
  }
  return out;
}

module.exports = { trendFindings };
