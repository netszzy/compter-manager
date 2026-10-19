'use strict';
const KI = require('../rules/knownItems');
const { SECTION_IDS, SECTION_TITLES } = require('../../web/shared/sections.js');
const { SAME_DISK_NOT_BACKUP } = require('../../web/shared/copy.js');
const { aItemText, aTotalText, arr, driveName, fmtGiB, fmtInt, formatBytes, isNum, measureState, objs, samePath, str, uniq, volumeOf } = require('./lib.js');
const { byTrackedDesc } = require('./facts.js');
const { classifyProtected, knownItemContext } = require('./cleanup.js');
const { changeText, dirtyKindLabel } = require('./findings/disk.js');

// ---------- 结论与汇总 ----------

function buildConclusions(facts, cleanup, S) {
  const out = [];
  const d = facts.disk;
  // 数据不全、没参与判定的卷：正面结论必须带上这个口子，不能说成"没有压力"。
  const gap = d && d.skipped && d.skipped.length
    ? d.skipped.map(s => `${s.letter} ${s.reason}，未判定`).join('；') : '';
  if (d && d.vols.length) {
    if (!d.low.length) {
      const c = d.vols.find(v => v.letter === 'C:');
      const big = d.vols.filter(v => v.letter !== 'C:').sort((a, b) => b.freeBytes - a.freeBytes)[0];
      const tight = d.vols.slice().sort((a, b) => a.pct - b.pct)[0];
      const parts = [c, big].filter(Boolean).map(v => `${driveName(v.letter)}剩余约 ${fmtInt(v.freeGiB)} GiB`);
      const tail = tight && tight !== c && tight !== big ? `；${driveName(tight.letter)}相对更满，但仍剩约 ${fmtInt(tight.freeGiB)} GiB` : '';
      out.push(`${gap ? `已测卷无压力；${gap}。` : '没有紧迫的磁盘空间压力。'}${parts.join('，')}${tail}。`);
    } else {
      const low = d.low.filter(v => !v.held);
      const held = d.low.filter(v => v.held);
      const aVols = uniq(cleanup.tiers[0].items.map(i => volumeOf(i.path)));
      if (low.length) {
        const helps = !aVols.length || low.some(v => aVols.includes(v.letter));
        out.push(`${low.map(v => `${v.letter} 剩余约 ${fmtInt(v.freeGiB)} GiB（${v.pct}%）`).join('，')}，低于提示阈值；${helps
          ? '可以按批次推进第一轮缓存清理，但仍需逐项批准。'
          : '第一轮缓存候选不在这些盘上，清理缓存缓解不了，应先按实际分配口径定位该盘的大目录。'}${gap ? `另有 ${gap}。` : ''}`);
      }
      if (held.length) {
        out.push(`${held.map(v => `${v.letter} 剩余约 ${fmtInt(v.freeGiB)} GiB（${v.pct}%）`).join('，')} 已回到告警线之上，但仍处于保持区间（未到恢复线），继续保留提示；这是迟滞口径，不等于再次跌破。${gap ? `另有 ${gap}。` : ''}`);
      }
    }
  } else if (gap) {
    out.push(`磁盘容量本次无法判定：${gap}。未判定不等于没有压力。`);
  }
  const e = facts.entry;
  if (e) {
    const names = Object.values(e.tools).filter(t => t.installed && !['wiztree', 'pane'].includes(t.id))
      .map(t => (t.version ? `${t.name || t.id} ${t.version}` : (t.name || t.id)));
    if (names.length >= 2) out.push(`现有工具已经能覆盖大半需求。本机已有 ${names.join('、')}。没有必要先叠加另一套统一管理器。`);
  }
  const g = facts.git;
  if (g) {
    if (g.dirty > 0) {
      const linked = g.linkedDirtyCount > 0
        ? `其中 ${fmtInt(g.linkedDirtyCount)} 个附加 Worktree ${g.linkedCount > 0 && g.linkedDirtyCount >= g.linkedCount ? '全部' : ''}有改动。` : '';
      const unchecked = g.unchecked > 0 ? `另有 ${fmtInt(g.unchecked)} 个状态未知（git status 失败），不能算作干净。` : '';
      out.push(`最需要防范的是误删工作成果。去重后检查到 ${fmtInt(g.total)} 个独立 Git 工作副本：${fmtInt(g.dirty)} 个有未提交修改或未跟踪条目，${fmtInt(g.clean)} 个干净。${linked}${unchecked}`);
    } else if (g.unchecked > 0) {
      out.push(`检查到 ${fmtInt(g.total)} 个独立 Git 工作副本，其中 ${fmtInt(g.unchecked)} 个状态未知（git status 失败），不能据此说全部干净。`);
    } else {
      out.push(`检查到 ${fmtInt(g.total)} 个独立 Git 工作副本，均没有未提交修改或未跟踪条目。`);
    }
  }
  const [A] = cleanup.tiers;
  const sp = facts.space;
  if (sp && A.items.length) {
    const total = aTotalText(sp, A);
    out.push(`最明确的第一轮清理候选${total.startsWith('合计') ? `（${total}）` : total}：${A.items.map(i => aItemText(sp, i)).join('，')}。它们仍需批准、占用检查和恢复条件确认，不能直接视为已可回收空间。`);
  }
  const ai = facts.ai;
  if (ai && ai.oldCount > 0) {
    const bytes = ai.oldBytes == null ? '大小未知' : `${ai.oldLowerBound ? '至少 ' : '约 '}${formatBytes(ai.oldBytes)}`;
    out.push(`AI 工具另有 ${fmtInt(ai.oldCount)} 个旧版本（${bytes}，仅已检查且当前版本已确认的版本根），本工具不批量删除，可在 Agent 入口逐根隔离；动手前还需核对 current/pin 与占用。`);
  }
  if (e) {
    const bits = [];
    for (const b of e.broken) bits.push(`${b.agent.name} 的命令包装器仍在，但目标程序已不存在`);
    for (const m of e.multi.filter(x => x.major)) bits.push(`${m.agent.name} 有 ${Math.max(objs(m.agent.installs).length, 2)} 套入口`);
    for (const c of e.mismatches) bits.push(`${c.command || c.id} 命令优先解析到 ${c.resolvesTo || '其他程序'}`);
    const minor = e.multi.filter(x => !x.major).map(x => x.agent.name);
    if (minor.length && bits.length) bits.push(`另有 ${minor.join('、')} 存在多份安装，需厘清用途`);
    const codex = e.codexDiffers ? 'Codex 独立 CLI 与桌面内置后端版本不同，则不能简单当作「重复垃圾」删除。' : '';
    if (bits.length) out.push(`确实存在入口维护问题。${bits.join('；')}。${codex}`);
    else if (minor.length) out.push(`没有发现失效入口。${minor.join('、')} 存在多份安装，属于入口与用途需要厘清，不是自动卸载依据。${codex}`);
    else if (codex) out.push(`没有发现失效入口。${codex}`);
  }
  const missing = SECTION_IDS.filter(id => !S[id].usable).map(id => SECTION_TITLES[id]);
  if (missing.length) out.push(`本次有 ${missing.length} 个区块未采集或失败（${missing.join('、')}），相关结论缺失，不能视为「没有问题」。`);
  const pad = [
    '本轮为只读盘点；实际清理、入口修复、安装工具和设置修改均尚未执行。',
    '下一步每次只推进一种明确范围：先列出确切对象、影响、保留项与回滚方式，再取得批准。',
    '缓存不是备份；任何清理都要先确认恢复条件。',
  ];
  for (const p of pad) if (out.length < 3) out.push(p);
  if (out.length > 6) {
    // 超长时保留末尾的覆盖提示，截掉中间的次要项。
    const last = missing.length ? out[out.length - 1] : null;
    const head = out.slice(0, last ? 5 : 6);
    return last ? [...head, last] : head;
  }
  return out;
}

function buildHeadline(facts, suggestions, ctx) {
  const e = facts.entry;
  const g = facts.git;
  const hasTools = e && Object.values(e.tools).some(t => t.installed && !['wiztree', 'pane'].includes(t.id));
  const doing = [];
  if (e && e.broken.length) doing.push('修正失效入口');
  else if (e && e.majorCount > 0) doing.push('厘清重复入口');
  if (!g || g.dirty > 0) doing.push('保护未提交工作');
  let head = hasTools ? `先复用你已经拥有的管理工具${doing.length ? '，' + doing.join('、') : ''}` : (doing.length ? '先' + doing.join('、') : '本次没有发现必须立即处理的问题');
  head += ctx.pressure ? '；磁盘空间偏低，可按批次推进第一轮缓存清理' : '；不要先做全局清理';
  const pane = e && e.tools.pane;
  if (pane && !pane.installed) head += '，也不必立即安装 Pane';
  return head + '。';
}

function buildKeep(facts, cfg) {
  const keep = [];
  const g = facts.git;
  const sp = facts.space;
  const prot = classifyProtected(cfg);
  if (g) {
    const items = [
      ...g.linkedDirty.slice().sort(byTrackedDesc).map(r => `${r.path}（附加 Worktree，${dirtyKindLabel(r)}，${changeText(r)}）`),
      ...g.dirtyRepos.filter(r => !r.isLinkedWorktree).slice().sort(byTrackedDesc).map(r => `${r.path}（${dirtyKindLabel(r)}，${changeText(r)}）`),
    ];
    if (g.dirty > g.dirtyRepos.length) items.push(`另有 ${fmtInt(g.dirty - g.dirtyRepos.length)} 个有改动的工作副本未在明细中列出，以 Git 统计为准`);
    if (items.length) keep.push({ title: '有改动的仓库与 Worktree', items });
  }
  {
    const sessions = sp ? sp.targets.filter(t => t.category === 'session' && t.exists !== false).map(t => `${t.path}：${t.name}`) : [];
    const listed = sp ? sp.targets.filter(t => t.category === 'session').map(t => t.path) : [];
    const extra = prot.session.filter(p => !listed.some(x => samePath(x, p)));
    const items = [...sessions, ...extra];
    if (items.length) keep.push({ title: 'Agent 会话、认证与配置', items });
  }
  {
    const ai = facts.ai;
    const roots = ai ? ai.roots.filter(r => r && r.exists === true) : [];
    if (roots.length) {
      keep.push({
        title: 'AI 工具版本根与当前版本',
        items: [
          ...roots.map(r => `${r.tool}：${r.root}（current=${r.current || '未确认'}）`),
          '旧版本只能在确认 current/pin 与没有进程从这些目录运行后逐个处理，不能按目录名整批删除',
        ],
      });
    }
  }
  {
    const hits = facts.proc ? facts.proc.hits : [];
    const items = uniq(hits.map(h => `${h.name}：${h.reason || '勿动清单'}`));
    items.push('不按进程名或「后台很多」批量结束 node.exe／python.exe／MCP 进程');
    keep.push({ title: '代理、远控、Hyper-V/WSL、沙箱与业务服务', items });
  }
  if (prot.data.length) {
    const ki = knownItemContext(facts);
    keep.push({
      title: '其他保护路径（模型、业务数据、WSL、规则源）',
      items: prot.data.map(p => { const l = KI.labelOf(p, ki); return l ? `${p}（识别为 ${l}）` : p; }),
    });
  }
  if (prot.system.length) keep.push({ title: '系统与应用安装目录', items: prot.system });
  if (g && g.invalid.length) keep.push({ title: '无效 .git 标记（不删除；只允许原地改名隔离）', items: g.invalid.map(m => m.path) });
  return keep;
}

function buildCoverage(S, facts, extra) {
  const out = [];
  const push = s => { if (s && !out.includes(s)) out.push(s); };
  for (const id of SECTION_IDS) {
    const s = S[id];
    const title = SECTION_TITLES[id];
    if (!s.usable) {
      const err = s.sec && Array.isArray(s.sec.errors) && s.sec.errors[0] ? `：${s.sec.errors[0].message || s.sec.errors[0].step}` : '';
      const why = { missing: '区块缺失', skipped: '已跳过', error: '采集失败' }[s.status] || `状态 ${s.status}`;
      push(`「${title}」本次未采集（${why}${err}），相关结论缺失`);
    } else if (s.status === 'partial') {
      const errs = Array.isArray(s.sec.errors) ? s.sec.errors : [];
      push(`「${title}」部分完成：${errs.length} 个步骤出错（${errs.slice(0, 3).map(x => x.step).join('、') || '未知步骤'}）`);
    }
    if (s.sec && s.sec.reusedFrom) push(`「${title}」沿用巡检 ${s.sec.reusedFrom} 的结果，不是本次实测`);
  }
  for (const id of SECTION_IDS) {
    const s = S[id];
    for (const l of s.sec && Array.isArray(s.sec.limits) ? s.sec.limits : []) push(String(l));
  }
  const g = facts.git;
  if (g && g.repos.length < g.total) push(`Git 明细列出 ${g.repos.length} 个工作副本，统计以汇总为准（共 ${g.total} 个）`);
  if (g && g.discovery && g.discovery.truncated) push('项目发现达到遍历上限，可能有仓库未纳入');
  const sp = facts.space;
  if (sp) {
    for (const t of sp.targets) {
      const ms = measureState(t);
      if (t.exists === false || (ms.known && !ms.lowerBound)) continue;
      if (out.some(l => l.includes(t.name))) continue;
      push(ms.known ? `${t.name} 统计不完整，只能报告至少 ${fmtGiB(ms.bytes)}` : `${t.name} 大小未知，不能记成 0`);
    }
  }
  for (const x of extra) push(x);
  return out;
}

function buildBackupIdentity(health) {
  const disks = health && health.raw && Array.isArray(health.raw.disks) ? health.raw.disks : [];
  const groups = disks.map(d => ({
    letters: uniq(arr(d.letters).map(x => String(x || '').trim().toUpperCase()).filter(x => /^[A-Z]:$/.test(x))).sort(),
    diskNumber: isNum(d.number) ? d.number : null,
    model: str(d.model) || null,
  })).filter(g => g.letters.length);
  return { groups, note: SAME_DISK_NOT_BACKUP };
}

module.exports = { buildConclusions, buildHeadline, buildKeep, buildCoverage, buildBackupIdentity };
