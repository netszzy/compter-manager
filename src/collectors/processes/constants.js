'use strict';

const CPU_WINDOW_SEC = 3;
const TOP_N = 25;
const TASK_ACTION_MAX = 160;
// 仅本轮内存传递的完整进程清单（供 agents 判断版本目录是否正在运行）；用 Symbol 避免进入 scan.json/契约。
const PROCS = Symbol.for('compter-manager.processes.procs');
module.exports = { CPU_WINDOW_SEC, TOP_N, TASK_ACTION_MAX, PROCS };
