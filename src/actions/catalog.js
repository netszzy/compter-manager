'use strict';
// 动作注册表：加载顺序决定 DEFS 顺序（/api/actions 与 ACTION_IDS 依赖它），改动前后必须跑黄金回放。
// 定义本体在 actions/defs/*.js，共享辅助在 actions/_shared.js。
const { DEFS, def } = require('./registry');
const U = require('../util');
const AM = require('../rules/actionMeta');
const { EXEC_ID_RE, SCAN_ID_RE, badParams, expandVars, no, planUserPath, urlWhitelist, userPathIssues } = require('./_shared');
// 按族注册（顺序与原文件一致）：
require('./defs/launch');
require('./defs/open');
require('./defs/export');
require('./defs/pane');
require('./defs/entry');
require('./defs/cache');
require('./defs/build');
require('./defs/codex');
require('./defs/ai');
require('./defs/process');
require('./defs/quarantine');
require('./defs/tools');
require('./defs/git');
require('./defs/path');// ---------- 注册表：行为（本文件）+ 元数据（rules/actionMeta.js）按 id 配对 ----------
// 类型、风险、清理级、界面提示、刷新阶段、写盘特征、一键修复策略只能写在元数据表里；
// 这里发现任何不一致都拒绝加载（服务与 CLI 起不来），而不是带着两份对不上的策略运行。

const META_FIELDS = ['kind', 'risk', 'tier', 'ui', 'refresh', 'purgeable', 'traits', 'autofix'];
const BEHAVIOR_FNS = ['normalize', 'instances', 'available', 'plan', 'execute', 'verify'];

/** 只读自检：返回问题列表（空数组为合格），不修改 defs。meta 可替换，供测试构造反例。 */
function registryIssues(defs, meta = AM.META) {
  const issues = AM.validate(meta).map(s => `元数据：${s}`);
  const has = id => Object.prototype.hasOwnProperty.call(meta, id);
  const seen = new Set();
  for (const d of defs) {
    const id = d && d.id;
    if (seen.has(id)) { issues.push(`${id}：重复定义`); continue; }
    seen.add(id);
    if (!has(id)) { issues.push(`${id}：元数据表里没有这个动作`); continue; }
    const m = meta[id];
    for (const f of META_FIELDS) if (Object.prototype.hasOwnProperty.call(d, f)) issues.push(`${id}：${f} 只能写在元数据表里`);
    for (const fn of BEHAVIOR_FNS) if (typeof d[fn] !== 'function') issues.push(`${id}：缺少 ${fn}`);
    if (!AM.NON_MUTATING_KINDS.has(m.kind) && typeof d.confirm !== 'function') issues.push(`${id}：变更型动作必须定义确认短语`);
    if (m.autofix && m.autofix.level !== 'manual' && m.kind === 'quarantine' && typeof d.rollback !== 'function') {
      issues.push(`${id}：进自动批次的隔离动作必须可回滚`);
    }
  }
  for (const id of Object.keys(meta)) if (!seen.has(id)) issues.push(`${id}：元数据表里有，但没有行为定义`);
  return issues;
}

const REGISTRY_ISSUES = registryIssues(DEFS);
if (REGISTRY_ISSUES.length) {
  throw new Error(`动作注册表自检未通过，拒绝加载：\n${REGISTRY_ISSUES.join('\n')}`);
}
for (const d of DEFS) {
  const m = AM.META[d.id];
  Object.assign(d, { kind: m.kind, risk: m.risk, tier: m.tier, ui: m.ui, refresh: m.refresh,
    purgeable: m.purgeable, traits: m.traits, autofix: m.autofix });
}

// 可永久删除的隔离动作：由元数据推导（原先在这里与前端各写一份清单）
const PURGEABLE = new Set(DEFS.filter(d => d.purgeable).map(d => d.id));
const BY_ID = new Map(DEFS.map(d => [d.id, d]));
const get = id => BY_ID.get(id) || null;
/** 未知动作按变更型处理（服务端据此决定是否与其他变更互斥）。 */
const isMutating = id => { const d = get(id); return !d || !AM.NON_MUTATING_KINDS.has(d.kind); };

/** 纯函数：给分析层/界面判断某个动作在这份巡检上是否可用。参数非法时返回不可用而不是抛出。 */
function checkAvailable(actionId, params, scan, config) {
  const d = get(actionId);
  if (!d) return no(`未知动作：${actionId}`);
  let p;
  try { p = d.normalize(params || {}); } catch (e) { return no(e.message); }
  try { return d.available(scan, config, p); } catch (e) { return no(`可用性判断失败：${e.message}`); }
}

module.exports = { DEFS, get, isMutating, registryIssues, checkAvailable, planUserPath, userPathIssues, expandVars, urlWhitelist, ACTION_IDS: DEFS.map(d => d.id), PURGEABLE, badParams, EXEC_ID_RE, SCAN_ID_RE };

