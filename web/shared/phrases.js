// 前后端共享（浏览器直接 import，后端 require）：不得引用任何模块，不得使用顶层 await。
// 固定的逐字确认短语。短语不是秘密（计划里本来就会回显），共享只为让界面与服务端用同一个字面量；
// 是否放行永远由服务端比对决定，界面上的比对只用来启用按钮。
// 按参数生成的动作短语（如「隔离 gemini 失效入口」）仍由动作定义的 confirm(params) 给出，经计划下发。

export const ELEVATED_RELIABILITY_CONFIRM = '采集磁盘可靠性计数';

export const FIX_CONFIRM = Object.freeze({ safe: '执行安全修复', standard: '执行标准修复' });

export const LEDGER_INIT_CONFIRM = '初始化巡检台账';

/** 回滚一次执行的确认短语：「回滚 <执行 ID 前 6 位>」。 */
export const rollbackPhrase = execId => `回滚 ${String(execId == null ? '' : execId).slice(0, 6)}`;
