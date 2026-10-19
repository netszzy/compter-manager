'use strict';
const { CHAPTERS, ensureAnalysis, header, mdText } = require('./util.js');
const { chConclusions } = require('./chapters/conclusions.js');
const { chSystem } = require('./chapters/system.js');
const { chAgents } = require('./chapters/agents.js');
const { chProcesses } = require('./chapters/processes.js');
const { chGit } = require('./chapters/git.js');
const { chSpace } = require('./chapters/space.js');
const { chTools } = require('./chapters/tools.js');
const { chRisk } = require('./chapters/risk.js');
const { chEvidence } = require('./chapters/evidence.js');
const { renderHandoff } = require('./handoff.js');
const { renderSummary } = require('./summary.js');
const { renderHandoffJson } = require('./handoff-json.js');

// 报告层：把一次巡检渲染成中文 Markdown 报告与交接说明，结构对齐 docs/history/source-report-2026-10-15.md。
// 纯函数：只读 scan（与可选 config）；任一区块缺失写「本次未采集」，任何一章出错只影响该章，不抛异常。


// ---------- 组装 ----------

function safeChapter(index, fn) {
  try { return fn(); } catch (e) {
    return [`## ${CHAPTERS[index]}`, '', `本节生成出错，内容缺失：${e && e.message ? e.message : e}`, ''];
  }
}

function renderMarkdown(scan, config) {
  if (scan && scan.loadError) return `# 巡检报告不可用\n\n无法安全读取巡检 ${scan.id || ''}：${scan.loadError}。请用支持该 scan schema 的版本打开原始记录。\n`;
  // 报告层是纯函数：省略 config 时用空对象，不读磁盘；调用方（CLI/服务）负责加载配置。
  const cfg = config && typeof config === 'object' ? config : {};
  const a = ensureAnalysis(scan, cfg);
  const parts = [];
  try { parts.push(...header(scan, a)); } catch (e) { parts.push('# Windows 11 原生多 AI Agent 只读巡检报告', '', `报告头生成出错：${e.message}`, ''); }
  const chapters = [chConclusions, chSystem, chAgents, chProcesses, chGit, chSpace, chTools, chRisk, chEvidence];
  chapters.forEach((fn, i) => parts.push(...safeChapter(i, () => fn(scan, a, cfg))));
  return parts.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

module.exports = { renderMarkdown, renderEvidence: renderMarkdown, renderSummary, renderHandoff, renderHandoffJson, CHAPTERS, mdText };

