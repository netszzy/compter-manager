'use strict';
// 导出类动作的 Markdown 生成（纯函数，容忍缺失 Section）。

const U = require('../util');
const H = require('./_util');

const esc = s => String(s == null ? '' : s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const yes = v => (v == null ? '未知' : String(v));

function table(head, rows) {
  if (!rows.length) return '（无）\n';
  return [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map(r => `| ${r.map(esc).join(' | ')} |`)].join('\n') + '\n';
}

/** 必须保留清单：有改动的仓库/Worktree、附加 Worktree、会话与配置目录、受保护路径、勿动启动项。 */
function renderProtectList(scan, config, generatedAt) {
  const git = H.sec(scan, 'git');
  const space = H.sec(scan, 'space');
  const procs = H.sec(scan, 'processes');
  const analysis = scan.analysis && scan.analysis.backupIdentity ? scan.analysis
    : scan.loadError ? (scan.analysis || null) : require('../analysis').analyze(scan, config || {});
  const backupIdentity = analysis && analysis.backupIdentity;
  const out = [];
  out.push(`# 必须保留清单（巡检 ${scan.id}）`, '');
  out.push(`> 生成时间 ${generatedAt}。数据来自巡检快照（${scan.startedAt || '时间未知'}），不是实时状态；任何清理、迁移或 Worktree 操作前都要以现场复核为准。`, '');

  out.push('## 一、有未提交改动或未跟踪条目的仓库与 Worktree', '');
  if (!git) out.push('本次巡检未采集 Git 信息，无法列出；在补采前请把所有项目目录视为必须保留。', '');
  else {
    const dirty = H.arr(git.repos).filter(r => r.dirty);
    out.push(`共 ${dirty.length} 个（全部 ${H.arr(git.repos).length} 个）。「未跟踪条目」按 Git normal 模式计数，目录可能只计为一条，不是逐文件总数。`, '');
    out.push(table(['路径', '类型', '分支', '已跟踪改动', '未跟踪条目', '冲突', '领先本地上游引用'],
      dirty.map(r => [r.path, r.isLinkedWorktree ? '附加 Worktree' : '仓库', r.detached ? `detached ${r.head ? r.head.slice(0, 8) : ''}` : yes(r.branch),
        r.trackedChanges, r.untrackedEntries, r.conflicts, r.ahead == null ? '未知' : r.ahead])));
    const linked = H.arr(git.repos).filter(r => r.isLinkedWorktree);
    out.push('## 二、全部附加 Worktree（不论有无改动）', '');
    out.push('detached HEAD 不代表孤立或可删除；清理应使用对应 Agent 的原生 Worktree 管理功能，不要用资源管理器直接删。', '');
    out.push(table(['路径', '主仓库', '有改动', '实际占用'],
      linked.map(r => [r.path, yes(r.mainWorktree), r.dirty ? '是' : '否', H.fmtBytes(r.allocatedBytes)])));
    const markers = H.arr(git.invalidMarkers);
    if (markers.length) {
      out.push('## 三、Git 不认的 .git 标记（不修复、不清理）', '');
      out.push(table(['路径', '原因'], markers.map(m => [m.path, m.reason])));
    }
  }

  out.push('## 四、Agent 会话、认证与配置目录（只统计，默认保护）', '');
  const sessions = H.arr(space && space.targets).filter(t => t.category === 'session' || t.protected);
  if (sessions.length) {
    out.push(table(['名称', '路径', '实际占用', '说明'], sessions.map(t => [t.name, t.path,
      t.exists === false ? '不存在' : `${H.fmtBytes(t.allocatedBytes)}${t.complete === false ? '（至少）' : ''}`, '保留会话历史、数据库、认证与配置'])));
  } else {
    out.push('本次巡检未采集空间信息；以下配置中的受保护路径仍然适用。', '');
  }

  out.push('## 五、配置中的受保护路径', '');
  const exceptions = H.arr(config && config.protectedPathExceptions).map(U.expandPath);
  out.push(...H.arr(config && config.protectedPaths).map(p => `- \`${U.expandPath(p)}\``), '');
  if (exceptions.length) out.push('例外（允许本工具在其中做可回滚的隔离）：', ...exceptions.map(p => `- \`${p}\``), '');

  out.push('## 六、启动项、服务与进程中的勿动项', '');
  const hits = H.arr(procs && procs.protectedHits);
  if (hits.length) out.push(table(['类型', '名称', '原因'], hits.map(h => [h.kind, h.name, h.reason])));
  else out.push(procs ? '本次未命中配置中的勿动名称。' : '本次巡检未采集进程与启动项。', '');

  out.push('## 七、C 级：默认不动', '');
  const keep = H.arr(analysis && analysis.keep);
  if (keep.length) {
    for (const k of keep) out.push(`**${k.title}**`, '', ...H.arr(k.items).map(i => `- ${i}`), '');
  } else {
    out.push('- 全部 Agent 会话、认证和配置目录',
      '- Worktree 与未提交代码；`.git`、数据库及 WAL/SHM',
      '- 模型、虚拟环境、业务数据、原始素材和交付文件',
      '- WSL 虚拟磁盘',
      '- 代理、远控、沙箱和业务服务', '');
  }
  out.push('## 八、盘符与物理盘身份', '');
  if (backupIdentity && H.arr(backupIdentity.groups).length) {
    out.push(...backupIdentity.groups.map(g => `- ${g.diskNumber == null ? '物理盘编号未知' : `${g.diskNumber} 号盘`}${g.model ? `（${g.model}）` : ''}：${H.arr(g.letters).join('、')}`), '');
  } else {
    out.push('本次未能确认盘符到物理盘的映射；请勿假设不同盘符就是不同物理盘。', '');
  }
  out.push(`> ${backupIdentity && backupIdentity.note || require('../../web/shared/copy.js').SAME_DISK_NOT_BACKUP}。`, '');
  out.push('---', '', '同卷改名隔离不会释放该盘空间；备份应落在不同物理盘上。', '');
  return out.join('\n');
}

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

module.exports = { renderProtectList, renderPaneChecklist };
