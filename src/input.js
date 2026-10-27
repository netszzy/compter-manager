'use strict';
// 入口层（CLI 与本地服务）共用的入参清洗。这里只做形态清洗，放行与否仍由 runFix / runScan / executePlan 内部把关。

/**
 * 预演清单：只保留 { actionId, params, planFingerprint } 形态的条目，其余字段丢弃。
 * planFingerprint 是预演时展示的计划指纹，执行前用来复核目标没有变化；字符串以外的值一律丢弃，
 * runFix 会把缺指纹的条目当作「没有看过目标」而不执行。
 * 不是数组时返回 undefined（调用方据此给出「执行必须附带预演清单」）。
 */
function normalizeExpect(raw) {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter(x => x && typeof x.actionId === 'string')
    .map(x => {
      const out = { actionId: x.actionId, params: x.params && typeof x.params === 'object' ? x.params : {} };
      if (typeof x.planFingerprint === 'string' && x.planFingerprint) out.planFingerprint = x.planFingerprint;
      return out;
    });
}

module.exports = { normalizeExpect };
