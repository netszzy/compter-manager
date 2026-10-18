'use strict';
// 动作定义：pane 族（Phase 3 自 catalog.js 按族迁出，正文未改）。
const { def } = require('../registry');
const { H, OK, R, body, fsCmd, launchCommand, no, reportPath, startProcess, target, urlWhitelist, verifyFiles, writeReport } = require('../_shared');
def({
  id: 'pane.trial-checklist', title: '生成 Pane 试点清单并打开发布页', suggestion: 'pane',
  paramsSpec: {}, normalize: () => ({}), instances: () => [{}],
  available: (scan, config) => (H.configTool(config, 'pane') ? OK : no('配置中没有 Pane')),
  async plan(env) {
    const pane = H.configTool(env.config, 'pane') || {};
    const file = reportPath(env, 'pane-trial-checklist.md');
    const url = urlWhitelist(env.config).includes(pane.release) ? pane.release : null;
    const spec = url ? { file: url, args: null, cwd: null, hidden: false } : null;
    return body({
      summary: '生成 Pane 无敏感数据试点清单，并用默认浏览器打开 Pane 发布页（不安装）',
      targets: [target('试点清单', file), target('发布页', null, null, url)],
      commands: [fsCmd(`写入 ${file}`), ...(spec ? [launchCommand(spec)] : [])],
      keep: ['不安装 Pane；安装需另行批准', '只写 reports/ 目录'],
      impact: ['Pane 接正式项目前必须核查密钥自动复制、跨机器访问、会话删除与 Worktree 清理行为'],
      prechecks: [H.pc('发布页链接已登记', !!url, url || '配置中没有 Pane 的 release 链接', false)],
      facts: { file, launch: spec },
    });
  },
  async execute(env, plan, io) {
    await writeReport(plan.facts.file, R.renderPaneChecklist(env.config, new Date(env.nowMs()).toISOString()), io);
    if (plan.facts.launch) await startProcess(env, plan.facts.launch, io);
    return { ok: true, summary: '已生成试点清单', details: { file: plan.facts.file } };
  },
  verify: (env, plan) => verifyFiles([plan.facts.file]),
});
