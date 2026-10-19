'use strict';
const { CHAPTERS, MANAGER_LABEL, SEVERITY_LABEL, code, findingsOf, fmtInt, formatBytes, isFixRescan, isNum, mdText, notCollected, objs, sectionBanner, sectionInfo, strs, table } = require('../util.js');

// ---------- 三、Agent 安装与实际入口 ----------

const aiSize = b => (!isNum(b) ? '未知' : formatBytes(b));

function aiPart(ai) {
  const out = ['### 5. AI 数据治理（只读）', ''];
  if (!ai) {
    out.push('本节未采集（旧巡检没有该字段，或 AI 数据采集失败）；缺项不代表没有 AI 旧版本或超龄会话。', '');
    return out;
  }
  out.push('只统计工具数据根的存在性、版本目录与会话文件的时间/大小；不读 JSONL/SQLite 正文，不执行任何工具。版本根与旧版本语义取自 Mole 0.14.0 的 AIOldVersions/AIRetention 静态逆向。', '');
  const tools = objs(ai.tools);
  const found = tools.filter(t => t.exists === true);
  out.push(`工具数据根：发现 **${fmtInt(found.length)}** / ${fmtInt(tools.length)} 个存在。`, '');
  if (found.length) {
    out.push(...table(['工具', '数据根', '顶层条目', '大小口径'], found.map(t => [
      `${t.tool}${t.id ? `（${t.id}）` : ''}`, code(t.path),
      isNum(t.entries) ? String(t.entries) : '未读',
      t.spaceTargetId ? `空间页 ${t.spaceCoverage === 'full' ? '完整' : '部分'}测量（${t.spaceTargetId}）` : '本节不测大小',
    ])), '');
  }
  const allRoots = objs(ai.versions && ai.versions.roots);
  const roots = allRoots.filter(r => r.exists === true);
  const incompleteRoots = allRoots.filter(r => r.exists === null);
  if (roots.length) {
    out.push('#### 版本根与旧版本', '');
    out.push(...table(['工具', '版本根', '当前版本', '目录数', '旧版本', '旧版本大小', '判定'], roots.map(r => {
      const verified = r.pinVerified === true;
      const count = objs(r.versions).length;
      return [
        r.tool || r.id, code(r.root), count === 0 ? '—' : verified ? (r.current || '未确认') : '未确认',
        String(count),
        verified ? fmtInt(r.oldCount || 0) : '未判定',
        verified ? (r.oldCount > 0 ? (r.oldBytes == null ? '未知' : `${r.oldLowerBound ? '至少 ' : '约 '}${aiSize(r.oldBytes)}`) : '—') : '—',
        count === 0 ? '空版本根，无需判定' : verified ? (r.currentSource === 'running-process' ? '按运行进程判定' : 'current/pin 已确认') : '当前版本未确认，不判定旧版本',
      ];
    })), '');
    if (objs(ai.versions && ai.versions.pinUnknown).length) {
      out.push(`以下版本根的当前版本无法静态确认：${objs(ai.versions.pinUnknown).map(r => `${r.tool}（${r.reason || '缺少 pin'}）`).join('；')}。本工具不把它们的旧目录当成可清理项。`, '');
    }
  }
  const s = ai.sessions || {};
  const rows = [];
  // 拒绝访问与统计未完成都意味着数字只是下界；stale 数本身未知时照实写「未知」。
  const sessionLower = (x, truncated) => !!(x && (truncated === true || x.complete === false || (isNum(x.denied) && x.denied > 0)));
  const staleText = (x, truncated) => `${sessionLower(x, truncated) ? '至少 ' : ''}${fmtInt(x.staleFiles)}`;
  const staleSize = (x, truncated) => (!isNum(x.staleBytes) ? '未知' : formatBytes(x.staleBytes, sessionLower(x, truncated)));
  if (s.claude) rows.push(['Claude Code', code(s.claude.root), fmtInt(s.claude.files), aiSize(s.claude.bytes), staleText(s.claude, s.claude.truncated === true), staleSize(s.claude, s.claude.truncated === true), `${fmtInt(s.claude.retentionDays)} 天`, sessionLower(s.claude, s.claude.truncated === true) ? '未完成（下界）' : '完成']);
  if (s.codex) rows.push(['Codex', code(s.codex.root), fmtInt(s.codex.files), aiSize(s.codex.bytes), staleText(s.codex, s.codex.complete === false), staleSize(s.codex, s.codex.complete === false), `${fmtInt(s.codex.retentionDays)} 天`, sessionLower(s.codex, s.codex.complete === false) ? '未完成（下界）' : '完成']);
  if (rows.length) {
    out.push('#### 会话文件（只读元数据）', '');
    out.push(...table(['工具', '目录', '文件数', '合计大小', '超龄文件', '超龄大小', '保留期', '统计'], rows), '');
  }
  if (s.opencode && s.opencode.exists) {
    out.push(`opencode 会话数据库：${code(s.opencode.root)}，主库 ${aiSize(s.opencode.dbBytes)}${isNum(s.opencode.walBytes) ? `，WAL ${aiSize(s.opencode.walBytes)}` : ''}；本工具不打开数据库。`, '');
  }
  const incompleteText = incompleteRoots.length
    ? `另有 ${fmtInt(incompleteRoots.length)} 个版本根未完成检查（${incompleteRoots.map(r => `${r.tool}：${r.pinReason || '未检查'}`).join('；')}），这些根上的旧版本数量是未知，不是 0。`
    : '';
  out.push(ai.versions && ai.versions.oldCount > 0
    ? `旧版本合计 **${fmtInt(ai.versions.oldCount)}** 个${ai.versions.oldBytes == null ? '，大小未知' : `，${ai.versions.oldLowerBound ? '至少 ' : '约 '}${aiSize(ai.versions.oldBytes)}`}。这是只读观察，不是删除授权；处理前还要确认 current/pin 与没有进程从这些目录运行。${incompleteText}`
    : incompleteRoots.length
      ? `在已检查的版本根里没有发现旧版本。${incompleteText}`
      : '本次没有在已确认 current/pin 的版本根里发现旧版本。', '');
  return out;
}

function cliRow(agent) {
  const res = objs(agent.resolutions);
  const p = res.find(r => r.path === agent.primary) || null;
  const ver = agent.version
    ? `**${agent.version}**${agent.versionSource === 'package.json' ? '，包元数据' : ''}`
    : '**未能确认可运行版本**';
  let entry = code(agent.primary);
  if (p && p.kind === 'wrapper' && p.wrapperTarget) {
    entry += p.targetExists === false ? '（包装器存在，但目标文件缺失）' : `，指向 ${code(p.wrapperTarget)}`;
  }
  const installs = objs(agent.installs);
  let form = p ? (MANAGER_LABEL[p.manager] || p.manager || '未知') : (installs[0] ? MANAGER_LABEL[installs[0].manager] || installs[0].manager : '未知');
  if (installs.length > 1) form += `；共 ${installs.length} 份安装`;
  const state = { ok: '正常', broken: '**失效**', missing: '未安装' }[agent.status] || '未知';
  return [agent.name || agent.id, ver, entry, form, state];
}

function chAgents(scan, a) {
  const out = [`## ${CHAPTERS[2]}`, ''];
  const S = sectionInfo(scan, 'agents');
  const ag = S.data;
  if (!ag) return out.concat([notCollected(S), '']);
  out.push(...sectionBanner(S));
  out.push('以下「安装形态」指本机安装布局、包元数据或 Windows 登记证据，不代表已验证所有安装包的下载来源和签名。', '');

  out.push('### 1. 核心命令行 Agent', '');
  const cli = objs(ag.cli);
  const rows = [];
  for (const c of cli.filter(x => x.status !== 'missing')) {
    rows.push(cliRow(c));
    if (c.id === 'codex') {
      for (const b of objs(ag.codexBackends)) {
        rows.push(['Codex 桌面内置后端', b.version ? `**${b.version}**` : '未知', code(b.path), '桌面应用配套后端', b.isLatest ? '正常（当前）' : '旧版本目录']);
      }
    }
  }
  out.push(...table(['Agent', '已核实版本', '实际入口／程序', '安装形态', '状态'], rows), '');
  const execN = cli.filter(c => c.versionSource === 'exec' && c.exitCode === 0).length;
  if (execN) out.push(`其中 ${execN} 项版本来自对实际入口执行 --version，退出码 0；标注「包元数据」的没有启动实际会话。`);
  const missing = cli.filter(c => c.status === 'missing').map(c => `${c.name || c.id}（${c.command || c.id}）`);
  if (missing.length) out.push(`配置中的以下 CLI 本次未在 PATH 上发现：${missing.join('、')}。`);
  out.push('');

  out.push('### 2. 需要处理的入口问题', '');
  const issues = findingsOf(a, f => f.category === 'entry');
  if (!a) out.push('分析层本次不可用，无法归纳入口问题。', '');
  else if (!issues.length) out.push('本次没有发现失效入口、重复安装或命令指向异常。', '');
  else {
    issues.forEach((f, i) => {
      const letter = String.fromCharCode(65 + (i % 26));
      out.push(`**${letter}. ${f.title}**（${SEVERITY_LABEL[f.severity] || f.severity}）`, '', mdText(f.detail));
      const paths = strs(f.paths);
      if (paths.length) {
        out.push('');
        for (const p of paths.slice(0, 6)) out.push(`- ${code(p)}`);
        if (paths.length > 6) out.push(`- 另有 ${paths.length - 6} 个路径`);
      }
      out.push('');
    });
    out.push(isFixRescan(scan)
      ? '这些情况属于**入口与用途需要厘清**，不是自动卸载依据；本轮巡检阶段自身没有执行修复，但它所属的一键修复批次随后可能已经执行变更，见 `logs\\actions` 与 `reports\\*-fix-*.md`。'
      : '这些情况属于**入口与用途需要厘清**，不是自动卸载依据；本轮没有执行任何修复。', '');
  }

  const D = sectionInfo(scan, 'devenv');
  if (D.data) {
    const bits = [];
    const nodes = objs(D.data.nodeRuntimes);
    if (nodes.length > 1) bits.push(`Node 运行时并存：${nodes.map(n => `${n.version || '版本未知'}（${n.source}）`).join('、')}。`);
    const npms = objs(D.data.npmCopies);
    if (npms.length > 1) bits.push(`npm 有 ${npms.length} 份：${npms.map(n => `${n.version}（${code(n.path)}）`).join('、')}。`);
    if (bits.length) {
      out.push('### 3. 其他多版本现象', '');
      for (const b of bits) out.push(`- ${b}`);
      out.push('', '这些属于运行环境并存，不是自动卸载依据。', '');
    }
  }

  out.push('### 4. 已核实的桌面应用', '');
  const desk = objs(ag.desktop);
  const found = desk.filter(d => d.found);
  out.push(...table(['应用', '版本', '实际程序／安装登记'], found.map(d => [
    d.name || d.id, d.version || '未知',
    d.exePath ? code(d.exePath) : d.installLocation ? `${code(d.installLocation)}（${d.source === 'registry' ? '安装登记' : d.source || '登记'}）`
      : d.source === 'appx' ? 'Windows Appx/MSIX 包登记' : d.source === 'registry' ? 'Windows 安装登记' : '未知',
  ])), '');
  const notFound = desk.filter(d => !d.found).map(d => d.name || d.id);
  if (notFound.length) out.push(`本次未发现：${notFound.join('、')}。`, '');
  out.push('部分产品通过启动器跳转到内部版本目录，**不应仅用启动器文件版本判断整个应用版本，也不应绕过原快捷方式启动内部程序**。', '');
  out.push(...aiPart(ag.ai));
  return out;
}

module.exports = { aiSize, aiPart, cliRow, chAgents };
