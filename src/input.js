'use strict';
// 入口层（CLI 与本地服务）共用的入参清洗。这里只做形态清洗，放行与否仍由 runFix / runScan / executePlan 内部把关。

/**
 * 预演清单：只保留 { actionId: string, params: object } 形态的条目，其余字段丢弃。
 * 不是数组时返回 undefined（调用方据此给出「执行必须附带预演清单」）。
 * 丢弃畸形条目只会让清单变短；runFix 只执行清单里出现的动作，所以清洗不会扩大执行范围。
 */
function normalizeExpect(raw) {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter(x => x && typeof x.actionId === 'string')
    .map(x => ({ actionId: x.actionId, params: x.params && typeof x.params === 'object' ? x.params : {} }));
}

module.exports = { normalizeExpect };
