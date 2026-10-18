'use strict';
const { CATEGORY_LABEL, CHAPTERS, SEVERITY_LABEL, code, itemSize, mdText, objs, sectionInfo, table, totalPhrase, uniq } = require('../util.js');

// ---------- 八、风险排序、清理等级与回滚 ----------

// 从入口类发现的稳定 id 反推简短说法，例如「Gemini CLI 失效」「`code` 指向预期以外的程序」。
function entryRiskParts(scan, findings) {
  const ag = sectionInfo(scan, 'agents').data;
  const nameOf = id => { const c = ag && objs(ag.cli).find(x => x.id === id); return c ? c.name || id : id; };
  const parts = [];
  for (const x of findings) {
    let m;
    if ((m = /^entry-broken-(.+)$/.exec(x.id))) parts.push(`${nameOf(m[1])} 失效`);
    else if ((m = /^entry-multi-(.+)$/.exec(x.id))) parts.push(`${nameOf(m[1])} 多入口`);
    else if ((m = /^(.+)-command-mismatch$/.exec(x.id))) parts.push(`\`${m[1]}\` 指向预期以外的程序`);
  }
  return uniq(parts);
}

function chRisk(scan, a) {
  const out = [`## ${CHAPTERS[7]}`, ''];
  if (!a) return out.concat(['分析层本次不可用，无法给出风险排序与清理分级；在补齐之前不做任何清理。', '']);
  const f = objs(a.findings);
  const has = re => f.some(x => re.test(x.id));
  const entryNames = entryRiskParts(scan, f);
  const pressure = has(/^disk-low-/);

  out.push('### 风险优先级', '');
  // 前两行过去无条件输出，进程/仓库区块没采时也会写成像本次发现的结论。现在按证据出行，
  // 没有对应发现的那条降到「通用风险模型」，不冒充本次采集结果。
  const dataEvidence = has(/^(dirty-repos|linked-worktrees-dirty)$/);
  const procEvidence = has(/^(protected-items|process-group-large-)/);
  const rows = [];
  if (dataEvidence) rows.push(['高', '删除有改动的 Worktree／仓库，清空会话数据库', '默认保护；先确认成果保存和恢复路径']);
  if (procEvidence) rows.push(['高', '终止共享 Node／Python／MCP 进程，误禁代理远控', '禁止按进程名或「后台很多」批量处理']);
  const generic = [!dataEvidence && '清空会话数据库、误删项目目录', !procEvidence && '终止共享 Node／Python／MCP 进程，误禁代理远控'].filter(Boolean);
  if (generic.length) rows.push(['高', generic.join('；'), '通用风险模型（与本次采集无关）：本次没有采到相应证据，只作原则约束，不据此认定本机存在该风险']);
  if (has(/^git-conflicts$/)) rows.push(['高', '有未合并冲突的工作副本', '先由用户在对应工具里处理冲突']);
  if (entryNames.length) rows.push(['中', `入口问题：${entryNames.join('、')}`, '单独做入口治理，不混入缓存删除']);
  rows.push(['中', 'uv/pnpm 硬链接、运行时与缓存混放', '用原管理器处理，按实际占用复核']);
  rows.push(['中', '新管理器复制密钥、自动清理或开启跨机访问', '先无敏感数据试点']);
  rows.push([pressure ? '中' : '低', '普通包下载缓存累积', pressure ? '磁盘偏低，可按批次申请清理' : '可以后续有序清理，但目前不紧急']);
  out.push(...table(['优先级', '风险', '建议'], rows), '');

  out.push('### 本次发现清单', '');
  out.push(...table(['级别', '类别', '发现'], f.map(x => [SEVERITY_LABEL[x.severity] || x.severity, CATEGORY_LABEL[x.category] || x.category, x.title])), '');

  out.push('### 清理分级', '');
  for (const t of objs(a.cleanup.tiers)) {
    const total = t.tier === 'C' ? '' : `（计入合计${totalPhrase(scan, t).replace(/^合计/, '')}）`;
    out.push(`**${t.title}**${total}`, '');
    out.push(...table(['项目', '路径', '实际占用', '说明', '对应动作'], objs(t.items).map(i => [
      i.name, i.path ? code(i.path) : '', i.bytes == null ? (i.path ? '未知' : '不适用') : itemSize(scan, i), mdText(i.note), i.actionId ? `\`${i.actionId}\`` : '无（不提供动作）',
    ])), '');
  }
  out.push('有「对应动作」的项目也只能在窗口中生成计划、核对前置检查并逐字确认后执行；动作不等于授权。', '');

  out.push('### 回滚计划', '');
  out.push('每一批实际清理都单独执行：', '');
  [
    '**列明确切路径和保留项。** 核对解析后的真实路径、链接关系和所属应用。',
    '**取得针对这一批的批准。** 安装、停止应用、删除和修改设置分别说明后果。',
    '**建立可恢复副本。** 重要内容保存在另一块物理盘，并核对文件数量、大小和必要的哈希。',
    '**先小批处理，再验证。** 检查 Agent 版本入口、会话可见性、项目运行和 Git 状态。',
    '**观察后再删除备份。** 同盘改名隔离不会释放该盘空间；跨盘转移也不等于全机总占用减少。',
    '**明确恢复能力的差异：** 缓存可重新下载，不等于能逐字节恢复原缓存；构建目录能重建的前提是源码、锁文件、工具链和所需下载仍可用；关闭存储感知只能阻止以后清理，不能恢复已删除文件；运行中的 SQLite 不能只复制主数据库文件就宣称获得一致备份。',
  ].forEach((x, i) => out.push(`${i + 1}. ${x}`));
  out.push('');

  out.push('### 下一步建议', '');
  const sug = objs(a.suggestions).slice().sort((x, y) => (x.order || 0) - (y.order || 0));
  const RISK = { none: '无', low: '低', medium: '中', high: '高' };
  // 每条建议单独一个小标题：界面里的简易 Markdown 渲染遇到缩进段落会打断有序列表编号。
  sug.forEach((s, i) => {
    const tag = [s.letter ? `交接 ${s.letter}` : '', s.recommended ? '推荐' : '暂不推荐', `风险 ${RISK[s.risk] || s.risk}`].filter(Boolean).join('，');
    out.push(`#### ${i + 1}. ${s.title}（${tag}）`, '', mdText(s.summary), '');
    if (s.rationale) out.push(`理由：${mdText(s.rationale)}`, '');
    const acts = objs(s.actions);
    if (acts.length) {
      out.push('对应动作（只在窗口中由你确认后触发）：', '');
      for (const x of acts) {
        const tail = !x.available ? `（不可用：${x.reason || '前置条件不满足'}）` : x.reason ? `。${x.reason}` : '';
        out.push(`- ${mdText(x.label)}${mdText(tail)}`);
      }
      out.push('');
    }
  });
  return out;
}

module.exports = { entryRiskParts, chRisk };
