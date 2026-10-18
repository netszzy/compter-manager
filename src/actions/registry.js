'use strict';
// 动作注册表：DEFS 与 def()。派生查询在 catalog.js（要在全部 defs 注册完成后才有意义）；
// isPurgeable 供动作定义自身判断「某个执行记录的动作能不能永久删除」，避免定义层反向依赖 catalog。

const DEFS = [];
const def = d => (DEFS.push(d), d);

/** 动作是否允许永久删除隔离目录（等价于 catalog.PURGEABLE.has(id)，改为惰性查表以避开循环依赖）。 */
const isPurgeable = id => {
  const d = DEFS.find(x => x.id === id);
  return !!(d && d.purgeable);
};

module.exports = { DEFS, def, isPurgeable };
