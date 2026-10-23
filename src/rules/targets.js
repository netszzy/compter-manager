'use strict';
// 「机器上我们认识的位置」的唯一表（4.5）。三类用途共用同一组 id：
//   measure  space 采集是否测量它（来自 config.spaceTargets，本机路径仍写在配置里）
//   assess   只读清理评估是否检查它（来自 rules/cleanRules）
//   aiRole   是否属于 AI 工具数据根（session/runtime/ai）
// 采集与评估仍读各自模块以保证行为不变；这张表负责让「有哪些位置、谁负责、对应哪个动作」只有一份，
// 并由 tests/targets.test.js 检查两侧不漂移。动作映射（TARGET_ACTION）也以这里为准。

const { RULES: CLEAN_RULES } = require('./cleanRules');

// 分项 id → 动作 id。npm 的 manager 命令删除整个缓存根，所以 _npx 与 _cacache 都归同一个动作。
const TARGET_ACTION = {
  'npm-cacache': 'cache.npm-clean',
  'npm-npx': 'cache.npm-clean',
  'pip-cache': 'cache.pip-purge',
  'uv-cache': 'cache.uv-prune',
  'go-build-cache': 'cache.go-clean',
  'cargo-registry': 'cache.cargo-clean',
  'pnpm-store-c': 'cache.pnpm-prune',
  'pnpm-store-e': 'cache.pnpm-prune',
};
// pnpm store 的两个盘符在评估侧是同一类位置。
const PNPM_STORE = { 'pnpm-store-c': 'c', 'pnpm-store-e': 'e' };
const ALIAS = { 'pnpm-store-c': 'pnpm-store', 'pnpm-store-e': 'pnpm-store' };
// cleanRules id → 动作（只有确有对应动作的才登记）。
const ACTION_BY_CLEAN_ID = {
  'npm-cache': 'cache.npm-clean', 'pip-cache': 'cache.pip-purge',
  'uv-cache': 'cache.uv-prune', 'go-build': 'cache.go-clean', 'pnpm-store': 'cache.pnpm-prune',
};

function aiRoleOf(category, path) {
  if (category === 'session') return 'session';
  if (category === 'runtime') return 'runtime';
  if (category === 'ai') return 'ai';
  if (typeof path === 'string' && /\\(\.codex|\.claude|\.local\\share\\opencode)\b/i.test(path)) return 'session';
  return null;
}

/**
 * 构建统一目标表。纯函数（配置作为参数传入）。
 * @param {object} config 已加载的配置（只用 spaceTargets）
 * @returns {Array<{id,label,owner,category,tier,paths,parts,measure,assess,aiRole,actionId,protected}>}
 */
function buildTargets(config = {}) {
  const rows = new Map();
  const ensure = id => {
    if (!rows.has(id)) {
      rows.set(id, {
        id, label: null, owner: null, category: null, tier: null,
        paths: [], parts: [], measure: false, assess: false, aiRole: null, actionId: null, protected: false,
      });
    }
    return rows.get(id);
  };

  for (const t of Array.isArray(config.spaceTargets) ? config.spaceTargets : []) {
    if (!t || !t.id) continue;
    const r = ensure(ALIAS[t.id] || t.id);
    r.label = r.label || t.name || t.id;
    r.category = r.category || t.category || null;
    r.tier = r.tier || t.tier || null;
    if (t.path) r.paths.push(t.path);
    for (const p of Array.isArray(t.parts) ? t.parts : []) {
      if (!p || !p.id) continue;
      r.parts.push({ id: p.id, name: p.name || p.id, actionId: TARGET_ACTION[p.id] || null });
    }
    r.measure = true;
    const firstAction = (Array.isArray(t.parts) ? t.parts : []).map(p => TARGET_ACTION[p && p.id]).find(Boolean);
    r.actionId = r.actionId || TARGET_ACTION[t.id] || firstAction || null;
    r.protected = r.protected || t.protected === true;
    r.aiRole = r.aiRole || aiRoleOf(t.category, t.path);
  }

  for (const c of CLEAN_RULES) {
    const r = ensure(c.id);
    r.label = r.label || c.label || c.id;
    r.owner = r.owner || c.owner || null;
    r.assess = true;
    r.actionId = r.actionId || ACTION_BY_CLEAN_ID[c.id] || null;
    if (c.section === 'AITools') r.aiRole = r.aiRole || 'ai';
  }

  return [...rows.values()].sort((a, b) => a.id.localeCompare(b.id));
}

module.exports = { TARGET_ACTION, PNPM_STORE, actionForTarget: id => TARGET_ACTION[id] || null, buildTargets };
