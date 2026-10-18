// 前后端共享（浏览器直接 import，后端 require）：不得引用任何模块，不得使用顶层 await。
// 巡检的七个区块：数组顺序即工作流顺序（进程快照尽早采样，重 IO 的 git/space 放后面）。
// 编排（scan.js PHASES）、分析、报告与动作元数据的「刷新阶段」都以这里为准。

export const SECTIONS = Object.freeze([
  Object.freeze({ id: 'system', title: '系统与磁盘' }),
  Object.freeze({ id: 'processes', title: '进程与启动项' }),
  Object.freeze({ id: 'devenv', title: '开发环境' }),
  Object.freeze({ id: 'agents', title: 'Agent 安装与入口' }),
  Object.freeze({ id: 'git', title: '项目、Git 与 Worktree' }),
  Object.freeze({ id: 'space', title: '缓存与空间' }),
  Object.freeze({ id: 'health', title: '硬件健康' }),
]);

export const SECTION_IDS = Object.freeze(SECTIONS.map(s => s.id));
export const SECTION_TITLES = Object.freeze(Object.fromEntries(SECTIONS.map(s => [s.id, s.title])));
