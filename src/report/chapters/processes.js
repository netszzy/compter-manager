'use strict';
const { CHAPTERS, findingsOf, fmtInt, fmtNum, isNum, localTime, mdText, mib, notCollected, objs, sectionBanner, sectionInfo, str, table, taskStateLabel, uniq } = require('../util.js');

// ---------- 四、进程、父子关系与启动项 ----------

function chProcesses(scan, a) {
  const out = [`## ${CHAPTERS[3]}`, ''];
  const S = sectionInfo(scan, 'processes');
  const p = S.data;
  if (!p) return out.concat([notCollected(S), '']);
  out.push(...sectionBanner(S));

  out.push('### 1. 资源占用快照', '');
  const groups = objs(p.groups);
  const running = groups.filter(g => isNum(g.processCount) && g.processCount > 0)
    .sort((x, y) => (y.privateBytes || 0) - (x.privateBytes || 0));
  const win = isNum(p.cpuWindowSec) ? p.cpuWindowSec : '?';
  out.push(`${localTime(p.sampledAt, false)} 左右，按程序路径和父子关系归组，并排除识别到的本次巡检进程（${Array.isArray(p.excludedPids) ? p.excludedPids.length : 0} 个）：`, '');
  out.push(...table(['应用组', '进程数', '工作集合计 MiB', '私有提交内存 MiB', `约 ${win} 秒窗口 CPU`],
    running.map(g => [g.name || g.id, fmtInt(g.processCount), mib(g.workingSetBytes), mib(g.privateBytes), isNum(g.cpuPct) ? `约 ${fmtNum(g.cpuPct)}%` : '未知']),
    [1, 2, 3]), '');
  const idle = groups.filter(g => !(isNum(g.processCount) && g.processCount > 0)).map(g => g.name || g.id);
  if (idle.length) out.push(`采样时未运行：${idle.join('、')}。`, '');
  const large = findingsOf(a, x => /^process-group-large-/.test(x.id));
  for (const f of large) out.push(`- **${f.title}**：${mdText(f.detail)}`);
  if (large.length) out.push('');
  const t = p.totals || {};
  out.push(`全部进程 ${fmtInt(t.processCount)} 个，其中 node.exe ${fmtInt(t.nodeCount)} 个、python.exe ${fmtInt(t.pythonCount)} 个。`, '');
  const top = objs(p.top).slice(0, 10);
  if (top.length) {
    out.push('私有提交内存前 10 的进程（只列程序路径，不记录命令行）：', '');
    out.push(...table(['进程', 'PID', '父 PID', '私有 MiB', '工作集 MiB', '归属组'],
      top.map(x => [x.name || '?', str(x.pid), str(x.ppid), mib(x.privateBytes), mib(x.workingSetBytes), x.group || '未归组']), [1, 2, 3, 4]), '');
  }
  out.push('说明：', '');
  out.push('- 这些是**进程数，不是独立 Agent 会话数**。');
  out.push('- 工作集可能包含共享页，不能把各进程工作集简单当成独占物理内存。');
  out.push('- 短窗口低 CPU 不证明长期没有卡顿或泄漏。');
  out.push('', '**没有证据支持「一键结束所有 node.exe/python.exe」。** 这会误伤当前聊天、工具服务和业务程序。', '');

  out.push('### 2. 启动项和服务', '');
  const st = p.startup || {};
  const taskMgr = item => {
    if (!item || !Object.prototype.hasOwnProperty.call(item, 'enabled')) return '';
    if (item.enabled === true) return '，任务管理器中启用';
    if (item.enabled === false) return '，任务管理器中已禁用';
    return '，任务管理器启用状态未知';
  };
  const lines = [];
  for (const s of objs(st.startupFolder)) lines.push(`- 启动文件夹（${s.scope === 'common' ? '所有用户' : '当前用户'}）：\`${s.name}\`${taskMgr(s)}`);
  for (const r of objs(st.runKeys)) lines.push(`- Run 键（${r.hive}）：\`${r.name}\`${taskMgr(r)}`);
  const tasks = objs(st.scheduledTasks);
  const disabledN = tasks.filter(t => t.state === 'Disabled').length;
  const activeN = tasks.filter(t => t.state === 'Ready' || t.state === 'Running' || t.state === 'Queued').length;
  const otherN = tasks.length - disabledN - activeN;
  if (tasks.length) {
    lines.push(`非 Microsoft 计划任务 ${fmtInt(tasks.length)} 个：未禁用 ${fmtInt(activeN)} 个，已禁用 ${fmtInt(disabledN)} 个${otherN ? `，另有 ${fmtInt(otherN)} 个状态未识别` : ''}。已禁用的到点不会运行，不是删除许可。`, '');
  }
  const taskRank = s => ({ Running: 0, Queued: 1, Ready: 2, Disabled: 3 }[s] ?? 4);
  const orderedTasks = tasks.map((t, i) => ({ t, i })).sort((a, b) => taskRank(a.t.state) - taskRank(b.t.state) || a.i - b.i);
  for (const { t: k } of orderedTasks) lines.push(`- 计划任务 \`${k.name}\`：${taskStateLabel(k.state)}`);
  for (const s of objs(st.services)) lines.push(`- 服务 \`${s.name}\`${s.displayName && s.displayName !== s.name ? `（${s.displayName}）` : ''}：${s.status || '未知'}，${s.startType || '启动类型未知'}`);
  out.push(...(lines.length ? lines : ['（无非 Microsoft 启动项、计划任务或服务）']), '');
  const hits = objs(p.protectedHits);
  if (hits.length) {
    const byReason = new Map();
    for (const h of hits) {
      const k = h.reason || '勿动清单';
      if (!byReason.has(k)) byReason.set(k, []);
      byReason.get(k).push(h.name);
    }
    out.push(`命中勿动清单 ${hits.length} 项：`, '');
    for (const [k, v] of byReason) out.push(`- ${k}：${uniq(v).join('、')}`);
    out.push('');
  }
  out.push('**保留边界：代理、远控、Hyper-V/WSL、沙箱及现有业务任务不属于本次清理对象。**', '');
  return out;
}

module.exports = { chProcesses };
