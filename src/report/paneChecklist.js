'use strict';
// Pane 试点清单（Phase 3 自 actions/_render.js 迁出）：与保护清单共用表格转义。
const U = require('../util');
const H = require('../actions/_util');
const { esc, table } = require('./protectList');

/** Pane 安全试点清单（源报告第七节第 7 条）。 */
function renderPaneChecklist(config, generatedAt) {
  const pane = H.configTool(config, 'pane') || {};
  return [
    '# Pane 安全试点清单',
    '',
    `> 生成时间 ${generatedAt}。Pane 只建议试点，不直接接管正式项目；本清单不包含安装动作。`,
    '',
    `- 发布页：${pane.release || '（配置中没有发布页）'}`,
    `- 仓库说明：${pane.doc || '（配置中没有仓库地址）'}`,
    '',
    '## 安装前',
    '',
    '- [ ] 安装需要单独批准；只用正式发布包（Windows x64），不绕过 SmartScreen',
    '- [ ] 先读 README 里关于自动复制项目密钥文件、跨机器访问、删除会话时清理 Worktree 的说明',
    '',
    '## 试点范围',
    '',
    '- [ ] 只加入一个没有密钥、没有真实业务数据的测试仓库',
    '- [ ] 不启用 Remote Access（跨机器访问）',
    '- [ ] 核对自动密钥复制与 Workspaces 的实际开关状态，确认默认不会复制敏感文件',
    '',
    '## 行为验证',
    '',
    '- [ ] 创建、关闭、恢复、删除会话各做一次，记录每一步对工作目录的影响',
    '- [ ] 在测试仓库里分别放未提交修改、未跟踪文件、被忽略文件，验证删除会话后它们是否保留',
    '- [ ] 确认删除会话是否会连带清理 Worktree，以及清理前是否有提示',
    '',
    '## 通过之后',
    '',
    '- [ ] 再讨论是否迁入少量正式项目；不批量导入',
    '- [ ] 不搬迁各 Agent 的历史数据库，原生历史管理保持不变',
    '',
  ].join('\n');
}



module.exports = { renderPaneChecklist };