'use strict';
const { SEVERITY_LABEL, code, countedItems, ensureAnalysis, fmtNum, gib, isCanceled, isFixRescan, isNum, itemSize, loadConfigSafe, localTime, mdText, objs, sectionInfo, strs, sumPhrase, totalPhrase, triggerLabel, triggerOf } = require('./util.js');

// ---------- 交接说明 ----------

function baseline(scan) {
  const out = [];
  const sys = sectionInfo(scan, 'system').data;
  if (sys) {
    const os = sys.os || {};
    const cpu = sys.cpu || {};
    // isAdmin 未知（提权状态没读到）时不能说「非管理员会话」，那是把未知渲染成结论；与正文表格同一套三态。
    out.push(`- 系统：${[os.caption, os.displayVersion].filter(Boolean).join(' ') || '未知'}，Build ${os.build || '未知'}；${cpu.name || 'CPU 未知'}${isNum(cpu.cores) ? `，${cpu.cores} 核／${isNum(cpu.logicalProcessors) ? cpu.logicalProcessors : '线程数未知'}` : ''}；内存 ${gib(sys.memory && sys.memory.totalBytes)} GiB；${sys.isAdmin === true ? '管理员会话' : sys.isAdmin === false ? '非管理员会话（普通权限）' : '管理员权限状态未知'}。`);
    const vols = objs(sys.volumes).map(v => `${v.letter} 剩余 ${gib(v.freeBytes)} GiB（${isNum(v.freePct) ? fmtNum(v.freePct, 1) : '?'}%）`);
    if (vols.length) out.push(`- 磁盘：${vols.join('；')}。`);
    const groups = (Array.isArray(sys.sharedDiskGroups) ? sys.sharedDiskGroups : []).filter(g => Array.isArray(g) && g.length > 1);
    if (groups.length) out.push(`- 同盘分区：${groups.map(g => g.join('/')).join('、')}，同盘分区不能互为备份。`);
    if (sys.pwsh) out.push(`- Shell：PowerShell ${sys.pwsh.version || '?'}（${sys.pwsh.path || '路径未知'}），不使用 powershell.exe。`);
  } else out.push('- 系统与磁盘：本次未采集。');
  const dev = sectionInfo(scan, 'devenv').data;
  if (dev) {
    const tools = objs(dev.tools).filter(t => t.found && t.id !== 'docker' && t.id !== 'wsl').map(t => `${t.name || t.id} ${t.version || '版本未知'}`);
    const wsl = dev.wsl && dev.wsl.installed ? objs(dev.wsl.distros).map(d => `${d.name}/WSL${d.version || '?'}/${d.state}`).join('、') : '';
    out.push(`- 开发环境：${tools.join('；') || '未发现'}${wsl ? `；WSL 发行版 ${wsl}` : ''}${dev.docker && dev.docker.found === false ? '；未发现 Windows 侧 Docker' : ''}。`);
  } else out.push('- 开发环境：本次未采集。');
  const ag = sectionInfo(scan, 'agents').data;
  if (ag) {
    const cli = objs(ag.cli).filter(c => c.status !== 'missing')
      .map(c => `${c.name || c.id}${c.status === 'broken' ? '（入口失效）' : ` ${c.version || '版本未知'}`}`);
    out.push(`- CLI Agent：${cli.join('；') || '未发现'}。`);
    const be = objs(ag.codexBackends).map(b => b.version).filter(Boolean);
    if (be.length) out.push(`- Codex 桌面内置后端：${be.join('、')}（与独立 CLI 分开，不是重复垃圾）。`);
    const tools = objs(ag.managementTools);
    const yes = tools.filter(t => t.installed).map(t => `${t.name || t.id}${t.version ? ` ${t.version}` : ''}`);
    const no = tools.filter(t => !t.installed).map(t => t.name || t.id);
    out.push(`- 管理工具：已安装 ${yes.join('、') || '无'}${no.length ? `；未安装 ${no.join('、')}` : ''}。`);
  } else out.push('- Agent 安装与入口：本次未采集。');
  return out;
}

function renderHandoff(scan, config) {
  if (scan && scan.loadError) return `巡检交接不可用：无法安全读取巡检 ${scan.id || ''}：${scan.loadError}。原始 scan.json 未被修改。`;
  const cfg = config && typeof config === 'object' ? config : loadConfigSafe();
  const a = ensureAnalysis(scan, cfg);
  const s = scan || {};
  const out = [];
  const block = (title, fn) => {
    out.push(`【${title}】`);
    try { out.push(...fn()); } catch (e) { out.push(`（本段生成出错：${e && e.message ? e.message : e}）`); }
    out.push('');
  };
  out.push(`# 交接说明（巡检 ${s.id || '未知'}，${localTime(s.startedAt)}）`, '');
  out.push(`**本次产物来源：${triggerLabel(s)}（trigger \`${triggerOf(s)}\`）。**`);
  if (isCanceled(s)) out.push('**本次巡检被取消**：未采集的区块是中断造成的，不是「检查过、没有问题」；这份交接不能作为对比基线，请重跑后再据此决策。', '');
  out.push('以下内容可直接复制到另一个 Agent 聊天。数字是巡检时刻的快照，不代表当前状态；涉及路径的结论动手前要现场复核。', '');

  block('授权边界', () => [
    '默认严格只读。可以查询系统、安装登记、程序版本、进程资源、项目路径、Git 状态及文件元数据；不读取凭据、敏感配置正文或会话数据库内容。',
    '不得安装、卸载、停止进程、删除文件、修改系统设置或 Git 状态。用户说「继续/goon」不扩大以上授权。',
    '任何变更先给出确切对象、影响、预计收益、保留项和回滚方式，再取得批准；在本工具里只能由用户在窗口中逐项确认后执行。',
    isFixRescan(s)
      ? '本份交接来自一键修复批次的只读复扫：复扫阶段自身只读，但该批次随后可能已经执行变更（改名隔离、卸载重装等）。接手前必须先读 `logs\\actions` 的执行记录与 `reports\\*-fix-*.md`，不要把它当成一次独立审计。'
      : '本份交接来自独立只读巡检：巡检阶段自身只读，没有执行变更。',
  ]);

  block('本机基线', () => baseline(scan));

  block('必须保留', () => {
    if (!a) return ['分析层本次不可用；在补齐前把所有项目目录、会话与配置目录视为必须保留。'];
    const lines = [];
    const g = sectionInfo(scan, 'git');
    if (!g.usable) lines.push('- Git 区块本次未采集：在补采前把所有项目目录视为必须保留。');
    for (const k of objs(a.keep)) {
      lines.push(`- ${k.title}：`);
      for (const it of strs(k.items)) lines.push(`  - ${mdText(it)}`);
    }
    return lines.length ? lines : ['（无）'];
  });

  block('空间候选（不是删除授权）', () => {
    if (!a) return ['分析层本次不可用，无法给出空间候选。'];
    const lines = [];
    const [A, B] = objs(a.cleanup.tiers);
    const fmtItems = t => countedItems(t)
      .map(i => `${i.name} ${itemSize(scan, i)}${i.path ? `（${code(i.path)}）` : ''}`);
    const aP = totalPhrase(scan, A);
    const bP = totalPhrase(scan, B);
    if (A) lines.push(`- A 级，计入${aP.replace(/^合计/, '')}：${fmtItems(A).join('；') || '无'}。`);
    if (B) lines.push(`- B 级，计入${bP.replace(/^合计/, '')}：${fmtItems(B).join('；') || '无'}。`);
    if (A && B) lines.push(`- 两轮账面候选合计${sumPhrase(scan, A, B)}，不是保证释放量；仍需批准、占用检查和恢复条件确认。`);
    const na = strs(a.cleanup.notAdded);
    if (na.length) {
      lines.push('- 不相加的项目：');
      for (const x of na) lines.push(`  - ${mdText(x)}`);
    }
    return lines;
  });

  block('当前发现', () => {
    const f = a ? objs(a.findings).filter(x => x.severity === 'high' || x.severity === 'medium') : [];
    if (!a) return ['分析层本次不可用。'];
    return f.length ? f.map(x => `- [${SEVERITY_LABEL[x.severity]}] ${x.title}`) : ['- 没有高、中级发现。'];
  });

  block('下一步', () => {
    if (!a) return ['先补齐巡检与分析，再决定下一步。'];
    const sug = objs(a.suggestions);
    const lines = ['根据用户选择，仅推进一种明确范围：'];
    for (const s of sug.filter(x => x.letter).sort((x, y) => x.letter.localeCompare(y.letter))) {
      lines.push(`${s.letter}. ${s.title}${s.recommended ? '（推荐）' : ''}：${mdText(s.summary)}`);
    }
    const others = sug.filter(x => !x.letter);
    const free = others.filter(x => x.risk === 'none');
    const gated = others.filter(x => x.risk !== 'none');
    if (free.length) lines.push(`另外随时可做（无变更风险，只打开工具或导出）：${free.map(x => x.title).join('、')}。`);
    for (const x of gated) lines.push(`${x.title}${x.recommended ? '（推荐）' : '（暂不推荐）'}：${mdText(x.summary)}需单独批准。`);
    const first = sug.filter(x => x.letter && x.recommended).sort((x, y) => (x.order || 0) - (y.order || 0))[0];
    const cacheA = sug.find(x => x.id === 'cache-a');
    if (first) {
      lines.push('', `**建议下一步先选「${first.title}」${first.id === 'entry' && cacheA && !cacheA.recommended ? '，而不是清理磁盘' : ''}。** ${first.rationale || ''}`.trimEnd());
    } else lines.push('', '目前没有必须立即推进的变更；保持只读，按需选择。');
    lines.push('', '优先复用现有版本中心和 OrcaTerm，不新造管理器，不强行合并各 Agent 历史。Pane 接正式项目前必须核查密钥自动复制、跨机器访问、会话删除与 Worktree 清理行为。实际清理前执行 list → 经批准的备份 → 小批处理 → 验证；不得把「已有备份」当成删除授权。');
    return lines;
  });

  block('覆盖限制', () => {
    const cov = a ? strs(a.coverage) : [];
    if (!cov.length) return ['（本次没有记录覆盖限制）'];
    const lines = cov.slice(0, 10).map(c => `- ${mdText(c)}`);
    if (cov.length > 10) lines.push(`- 另有 ${cov.length - 10} 条，见报告第九节。`);
    return lines;
  });

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

module.exports = { baseline, renderHandoff };
