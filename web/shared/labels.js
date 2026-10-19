// 前后端共享（浏览器直接 import，后端 require）：不得引用任何模块，不得使用顶层 await。
// 枚举值 → 中文标签。同一个枚举只有一张表；同一个词在不同语境含义不同时（例如 ok、missing），按语境分表。

export const SEVERITY_ORDER = Object.freeze(['high', 'medium', 'low', 'info']);
export const SEVERITY_LABEL = Object.freeze({ high: '高', medium: '中', low: '低', info: '提示' });

export const RISK_ORDER = Object.freeze(['none', 'low', 'medium', 'high']);
export const RISK_LABEL = Object.freeze({ none: '无风险', low: '低风险', medium: '中风险', high: '高风险' });

// 巡检区块（Section.status）
export const SECTION_STATUS_LABEL = Object.freeze({
  ok: '完成', partial: '部分完成', error: '失败', skipped: '未运行', missing: '缺失',
});
// Agent 入口（CliAgent.status）
export const AGENT_STATUS_LABEL = Object.freeze({ ok: '正常', broken: '失效', missing: '未找到' });
// 任务与执行记录（job.status / ExecutionRecord.status）
export const RUN_STATUS_LABEL = Object.freeze({
  running: '运行中', started: '执行中', succeeded: '成功', failed: '失败', cancelled: '已取消', 'verify-failed': '核验未通过',
});
// 一键修复逐项结果（修复报告里的终态；planned 在终态里就是「未执行」）
export const FIX_ITEM_STATUS_LABEL = Object.freeze({
  succeeded: '成功（已复扫核验）', failed: '失败', 'verify-failed': '核验未通过', healed: '已自愈回滚', 'heal-failed': '自动回滚失败',
  'skipped-blocked': '跳过（有阻断项）', 'skipped-error': '跳过（计划失败）', 'skipped-aborted': '未执行（本批已停止）',
  rejected: '被拒绝（未改动）', planned: '未执行',
});
export const FIX_LEVEL_TITLE = Object.freeze({ off: '关闭', safe: '安全', standard: '标准', manual: '逐项确认' });

// 治理台账（Finding 生命周期）。new 只表示「本次巡检首次出现」，下一次仍存在时自动转 known。
export const LEDGER_STATUS_LABEL = Object.freeze({
  new: '新发现', known: '已知', planned: '计划处理', accepted: '已接受', resolved: '已解决', reopened: '重新出现',
});

// 计划任务状态：Windows 枚举名原样采集，展示时译成中文；未知值原样保留
export const TASK_STATE_LABEL = Object.freeze({ Disabled: '已禁用', Ready: '就绪', Running: '运行中', Queued: '排队' });
export function taskStateLabel(state) {
  if (state == null || state === '') return '状态未知';
  return TASK_STATE_LABEL[state] || `状态 ${state}`;
}

// 安装来源（Resolution.manager / installs[].manager）
export const MANAGER_LABEL = Object.freeze({
  npm: 'npm 全局包', pnpm: 'pnpm 全局包', native: '用户目录原生程序', standalone: '独立安装',
  'desktop-bundled': '桌面应用配套', unknown: '未知',
});

// 构建目录类型（space.buildDirs[].kind）
export const BUILD_KIND_LABEL = Object.freeze({ 'cargo-target': 'Rust 构建目录', 'next-build': 'Next.js 构建产物' });
