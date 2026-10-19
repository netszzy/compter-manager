'use strict';
// 目录与配置常量。数据目录（runs/logs/reports/.tmp）可用环境变量 CM_DATA_DIR 整体改道，
// 供冒烟测试与 fixture 使用；配置与前端资源始终留在仓库内。

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const DATA_DIR = process.env.CM_DATA_DIR ? path.resolve(process.env.CM_DATA_DIR) : ROOT;
const DIRS = {
  root: ROOT,
  data: DATA_DIR,
  config: path.join(ROOT, 'config'),
  runs: path.join(DATA_DIR, 'runs'),
  logs: path.join(DATA_DIR, 'logs'),
  actions: path.join(DATA_DIR, 'logs', 'actions'),
  reports: path.join(DATA_DIR, 'reports'),
  state: path.join(DATA_DIR, 'state'),
  web: path.join(ROOT, 'web'),
  tmp: path.join(DATA_DIR, '.tmp'),
};
const CONFIG_PATH = path.join(DIRS.config, 'audit.config.json');
// 版本号唯一来源是仓库根目录的 package.json（不含任何依赖，只承载版本与脚本）。
const TOOL_VERSION = require('../../package.json').version;

// 20 个顶层键的类型表。新增键必须同时登记在这里，否则会被当作拼错的键警告出来。
const TOP_LEVEL = {
  app: 'object', thresholds: 'object', autoFix: 'object', ledger: 'object', spaceDefaults: 'object',
  codexStandalone: 'object', ai: 'object', buildScan: 'object', entryPolicy: 'object',
  cliAgents: 'array', extraCommands: 'array', desktopApps: 'array', managementTools: 'array',
  processGroups: 'array', projectRoots: 'array', discoverySkipDirs: 'array', spaceTargets: 'array',
  processEndRoots: 'array', protectedPaths: 'array', protectedPathExceptions: 'array', protectedNames: 'array',
};
const NON_EMPTY_ARRAYS = new Set(['cliAgents', 'spaceTargets']);

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const typeOf = v => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/**
 * 校验配置对象。返回问题清单（空数组表示通过）。
 * 只做「形状」检查：拼错键、类型不对、必填缺失、条目缺 id/path。值域判断仍留给使用处，
 * 因为很多阈值允许缺省并在代码里取默认值。
 */
function configIssues(cfg) {
  const issues = [];
  if (!isObj(cfg)) return [`配置根节点应为对象（当前 ${typeOf(cfg)}）`];
  for (const [key, want] of Object.entries(TOP_LEVEL)) {
    if (!(key in cfg)) issues.push(`缺少必填键 ${key}（应为 ${want}）`);
    else if (typeOf(cfg[key]) !== want) issues.push(`${key} 应为 ${want}（当前 ${typeOf(cfg[key])}）`);
    else if (want === 'array' && NON_EMPTY_ARRAYS.has(key) && cfg[key].length === 0) issues.push(`${key} 不应为空数组`);
  }
  for (const key of Object.keys(cfg)) if (!(key in TOP_LEVEL)) issues.push(`未识别的键 ${key}（拼写错误？）`);

  if (isObj(cfg.app)) {
    if (cfg.app.keepRuns != null && !(Number.isInteger(cfg.app.keepRuns) && cfg.app.keepRuns > 0)) {
      issues.push('app.keepRuns 应为正整数');
    }
    if (cfg.app.port != null && !(Number.isInteger(cfg.app.port) && cfg.app.port >= 1 && cfg.app.port <= 65535)) {
      issues.push('app.port 应为 1–65535 的整数');
    }
    if (cfg.app.idleExitSeconds != null && !(Number.isFinite(cfg.app.idleExitSeconds) && cfg.app.idleExitSeconds > 0)) {
      issues.push('app.idleExitSeconds 应为正数');
    }
  }
  // 正则写坏会让勿动名单/进程归组静默失效，必须在加载时拒绝。
  for (const [key, src] of [['protectedNames', 'pattern'], ['processGroups', 'nameRegex']]) {
    if (!Array.isArray(cfg[key])) continue;
    for (const [i, item] of cfg[key].entries()) {
      if (!isObj(item) || item[src] == null) continue;
      try { new RegExp(item[src], 'i'); } catch { issues.push(`${key}[${i}].${src} 不是合法正则`); }
    }
  }
  if (isObj(cfg.thresholds)) {
    for (const [k, v] of Object.entries(cfg.thresholds)) if (typeof v !== 'number' || !Number.isFinite(v)) issues.push(`thresholds.${k} 应为数字（当前 ${typeOf(v)}）`);
  }
  if (isObj(cfg.ledger)) {
    if (cfg.ledger.enabled != null && typeof cfg.ledger.enabled !== 'boolean') issues.push('ledger.enabled 应为布尔值');
    if (cfg.ledger.maxPathsSample != null && !(Number.isInteger(cfg.ledger.maxPathsSample) && cfg.ledger.maxPathsSample > 0)) {
      issues.push('ledger.maxPathsSample 应为正整数');
    }
    if (cfg.ledger.acceptedReviewDays != null) {
      if (!isObj(cfg.ledger.acceptedReviewDays)) issues.push('ledger.acceptedReviewDays 应为对象');
      else for (const [sev, days] of Object.entries(cfg.ledger.acceptedReviewDays)) {
        if (!['high', 'medium', 'low', 'info'].includes(sev)) issues.push(`ledger.acceptedReviewDays 含未知严重度 ${sev}`);
        else if (!(Number.isInteger(days) && days > 0)) issues.push(`ledger.acceptedReviewDays.${sev} 应为正整数`);
      }
    }
  }
  if (isObj(cfg.spaceDefaults)) {
    for (const k of ['concurrency', 'timeBudgetSec']) {
      if (cfg.spaceDefaults[k] != null && !(Number.isFinite(cfg.spaceDefaults[k]) && cfg.spaceDefaults[k] > 0)) issues.push(`spaceDefaults.${k} 应为正数`);
    }
  }
  if (Array.isArray(cfg.spaceTargets)) {
    for (const [i, t] of cfg.spaceTargets.entries()) {
      if (!isObj(t)) { issues.push(`spaceTargets[${i}] 应为对象`); continue; }
      if (!t.id) issues.push(`spaceTargets[${i}] 缺少 id`);
      if (!t.path && !t.root) issues.push(`spaceTargets[${i}]（${t.id || i}）缺少 path 或 root`);
    }
  }
  return issues;
}

let warnedUnknown = '';
function loadConfig(file = CONFIG_PATH) {
  let s = fs.readFileSync(file, 'utf8');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  const cfg = JSON.parse(s);
  const issues = configIssues(cfg);
  const hard = issues.filter(x => !x.startsWith('未识别的键'));
  if (hard.length) throw new Error(`配置校验失败（${file}）：\n- ${hard.join('\n- ')}`);
  // 未知键只警告一次，避免每次巡检/每次请求都刷屏；仍照常加载，不影响既有用法。
  const unknown = issues.filter(x => x.startsWith('未识别的键'));
  const stampText = `${file}:${unknown.join('|')}`;
  if (unknown.length && warnedUnknown !== stampText) {
    warnedUnknown = stampText;
    process.stderr.write(`警告：${file}\n- ${unknown.join('\n- ')}\n`);
  }
  return cfg;
}

module.exports = { ROOT, DATA_DIR, DIRS, CONFIG_PATH, TOOL_VERSION, TOP_LEVEL, configIssues, loadConfig };
