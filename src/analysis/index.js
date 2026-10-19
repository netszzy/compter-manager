'use strict';
const { version: ENGINE_VERSION } = require('../../package.json');
const { SECTION_IDS, SECTION_TITLES } = require('../../web/shared/sections.js');
const { SAME_DISK_NOT_BACKUP } = require('../../web/shared/copy.js');
const { BUILD_KIND_LABEL, DEFAULT_THRESHOLDS, MANAGER_LABEL, SEVERITIES, taskStateLabel } = require('./constants.js');
const { arr, fmtGiB, fmtInt, fmtMiB, fmtNum, measureState, sectionInfo, uniq } = require('./lib.js');
const { aiFacts, classifyDirty, devFacts, diskFacts, entryFacts, gitFacts, preferredInstall, procFacts, spaceFacts } = require('./facts.js');
const { buildCleanup, emptyCleanup } = require('./cleanup.js');
const { diskFindings, gitFindings } = require('./findings/disk.js');
const { healthFacts, healthFindings, userPathFacts, userPathFindings } = require('./findings/path-health.js');
const { entryFindings, toolFindings } = require('./findings/entry.js');
const { aiFindings, procFindings, spaceFindings } = require('./findings/space-ai.js');
const { buildSuggestions } = require('./suggestions.js');
const { buildBackupIdentity, buildConclusions, buildCoverage, buildHeadline, buildKeep } = require('./summary.js');
const { trendFindings } = require('./trend.js');

// 分析层：把巡检各区块归纳为发现、清理分级、勿动清单与下一步建议。
// 纯函数、同步、不访问磁盘；任一区块缺失或出错只降级并写进 coverage，不抛异常。

// 分析层只引用纯模块（core/* 的纯函数与 rules/* 的纯数据/判断），不得经任何路径触到 fs / child_process。
// 这条约束由 tests/architecture.test.js 静态强制。
const U = {
  ...require('../core/units'),
  ...require('../core/paths'),
  ...require('../core/time'),
  ...require('../core/ids'),
};



// ---------- 入口 ----------

function analyze(scan, config, historyTail = null, availability = null) {
  const cfg = config && typeof config === 'object' ? config : {};
  const th = Object.assign({}, DEFAULT_THRESHOLDS, cfg.thresholds && typeof cfg.thresholds === 'object' ? cfg.thresholds : {});
  const S = {};
  for (const id of SECTION_IDS) S[id] = sectionInfo(scan, id);
  const extra = [];
  const safe = (label, fn, fallback) => {
    try { return fn(); } catch (e) {
      extra.push(`分析步骤「${label}」出错，相关结论可能缺失：${e && e.message ? e.message : e}`);
      return fallback;
    }
  };

  const facts = {
    disk: safe('磁盘', () => diskFacts(S.system.data, th, historyTail), null),
    git: safe('Git', () => gitFacts(S.git.data), null),
    entry: safe('入口', () => entryFacts(S.agents.data, cfg), null),
    ai: safe('AI 数据', () => aiFacts(S.agents.data && S.agents.data.ai), null),
    space: safe('空间', () => spaceFacts(S.space.data), null),
    proc: safe('进程', () => procFacts(S.processes.data, th), null),
    dev: safe('开发环境', () => devFacts(S.devenv.data), null),
    userPath: safe('用户级 PATH', () => userPathFacts(S.agents.data), null),
    health: safe('硬件健康', () => healthFacts(S.health.data, th), null),
  };

  const cleanup = safe('清理分级', () => buildCleanup(facts, cfg), null) || emptyCleanup(true);

  const findings = [];
  const add = f => findings.push({
    id: f.id, severity: SEVERITIES.includes(f.severity) ? f.severity : 'info', category: f.category,
    title: f.title, detail: f.detail || '', paths: uniq(arr(f.paths).map(String)), section: f.section,
  });
  safe('磁盘发现', () => diskFindings(facts.disk, th, add));
  safe('数据风险发现', () => gitFindings(facts.git, add));
  safe('入口发现', () => entryFindings(facts.entry, add));
  safe('AI 数据发现', () => aiFindings(facts.ai, add));
  safe('空间发现', () => spaceFindings(facts.space, cleanup, add));
  safe('进程发现', () => procFindings(facts.proc, th, add));
  safe('工具发现', () => toolFindings(facts.entry, add));
  safe('用户级 PATH 发现', () => userPathFindings(facts.userPath, add));
  safe('硬件健康发现', () => healthFindings(facts.health, th, add));
  const trend = safe('历史趋势发现', () => trendFindings(scan, facts, th, historyTail), []);
  for (const f of trend) add(f);
  findings.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));

  const sug = safe('下一步建议', () => buildSuggestions(facts, cleanup, scan, cfg), null) || { list: [], ctx: { pressure: false } };
  // 可用性只判一次：建议只表达意图，布尔闸门一律取注册表（注入的 availability）。
  // 未注入时保留分析层自己的判断（黄金回放与纯函数测试走这条路径）。
  if (typeof availability === 'function') {
    for (const s of sug.list) for (const a of s.actions || []) {
      let r;
      try { r = availability(a.actionId, a.params) || { ok: true }; } catch (e) { r = { ok: false, reason: `可用性判断失败：${e.message}` }; }
      a.available = !!r.ok;
      a.reason = r.ok ? null : (r.reason || a.reason || null);
    }
  }
  const conclusions = safe('结论', () => buildConclusions(facts, cleanup, S), null)
    || ['本次分析未能生成结论，请查看覆盖范围中的错误说明。', '本轮为只读盘点；实际清理、入口修复、安装工具和设置修改均尚未执行。', '下一步每次只推进一种明确范围。'];
  const headline = safe('核心建议', () => buildHeadline(facts, sug.list, sug.ctx), null) || '先保护未提交工作，不要先做全局清理。';
  const keep = safe('勿动清单', () => buildKeep(facts, cfg), null) || [];
  const backupIdentity = safe('备份身份', () => buildBackupIdentity(facts.health), { groups: [], note: SAME_DISK_NOT_BACKUP });
  const [A, B] = cleanup.tiers;
  let coverage;
  try { coverage = buildCoverage(S, facts, extra); } catch (e) {
    coverage = [...extra, `覆盖范围汇总出错，以下结论可能不完整：${e && e.message ? e.message : e}`];
  }
  if (!backupIdentity.groups.length && !coverage.some(x => x.includes('partitions-fallback'))) {
    coverage.push('partitions-fallback：本次未能确认盘符到物理盘的映射；请勿假设不同盘符就是不同物理盘。');
  }

  const counts = {
    findingsHigh: findings.filter(f => f.severity === 'high').length,
    findingsMedium: findings.filter(f => f.severity === 'medium').length,
    dirtyRepos: facts.git ? facts.git.dirty : null,
    brokenEntries: facts.entry ? facts.entry.broken.length : null,
    tierABytes: facts.space ? A.totalBytes : null,
    tierBBytes: facts.space ? B.totalBytes : null,
    tierALowerBound: !!(facts.space && A.lowerBound),
    tierBLowerBound: !!(facts.space && B.lowerBound),
  };
  // 旧巡检没有 AI 数据时不要新增 null 键：既有的 counts 契约保持原样，消费方按缺键处理。
  if (facts.ai) {
    counts.aiOldVersions = facts.ai.oldCount;
    counts.aiOldBytes = facts.ai.oldBytes;
    // 会话统计缺失/有拒绝项时，超龄数是下界（全未知为 null），不能当成精确的 0。
    counts.aiStaleFiles = facts.ai.staleFiles;
    if (facts.ai.staleLowerBound) counts.aiStaleLowerBound = true;
  }

  return {
    generatedAt: U.nowIso(),
    // 生成这份结论的分析引擎版本（只增不改，schema 仍为 2）：旧快照据此提示「由 x.y 版分析生成」。
    engineVersion: ENGINE_VERSION,
    headline,
    counts,
    conclusions,
    findings,
    cleanup,
    suggestions: sug.list,
    keep,
    backupIdentity,
    trend,
    coverage,
  };
}

module.exports = {
  analyze, classifyDirty, taskStateLabel, measureState, preferredInstall, sectionInfo,
  fmtNum, fmtInt, fmtGiB, fmtMiB,
  SECTION_IDS, SECTION_TITLES, MANAGER_LABEL, BUILD_KIND_LABEL, buildBackupIdentity, trendFindings,
};

