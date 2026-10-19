'use strict';
const PRESENCE = require('../../rules/presence');
const { CHAPTERS, SEVERITY_LABEL, VERSION_SOURCE, code, esc, findingsOf, fmtInt, fmtNum, gib, isNum, localTime, mdText, notCollected, objs, sectionBanner, sectionInfo, strs, table, uniq } = require('../util.js');

// ---------- 二、系统、磁盘与运行环境 ----------

function memoryText(mem) {
  const mods = objs(mem.modules);
  const parts = [`${gib(mem.totalBytes)} GiB`];
  if (mods.length) {
    const byCap = new Map();
    for (const m of mods) byCap.set(m.capacityBytes, (byCap.get(m.capacityBytes) || 0) + 1);
    parts.push([...byCap].map(([cap, n]) => `${n} × ${gib(cap)} GiB`).join(' + '));
    const speed = uniq(mods.map(m => m.configuredSpeedMHz || m.speedMHz).filter(isNum).map(String));
    if (speed.length) parts.push(`配置频率 ${speed.join('/')} MHz`);
  }
  return parts.join('，');
}

function chSystem(scan, a) {
  const out = [`## ${CHAPTERS[1]}`, ''];
  const S = sectionInfo(scan, 'system');
  const sys = S.data;

  out.push('### 1. 系统和硬件', '');
  if (!sys) out.push(notCollected(S), '');
  else {
    out.push(...sectionBanner(S));
    const os = sys.os || {};
    const cpu = sys.cpu || {};
    const mem = sys.memory || {};
    const rows = [
      ['Windows', [os.caption, os.displayVersion].filter(Boolean).join('，') || '未知'],
      ['系统版本', `${os.version || '未知'}，Build **${os.build || '未知'}**`],
      ['CPU', `${cpu.name || '未知'}${isNum(cpu.cores) ? `，${cpu.cores} 核／${isNum(cpu.logicalProcessors) ? cpu.logicalProcessors : '?'} 线程` : ''}`],
      ['内存', memoryText(mem)],
      ['采样时可用内存', isNum(mem.freeBytes) ? `约 ${gib(mem.freeBytes)} GiB` : '未知'],
      ['PowerShell', sys.pwsh ? `${sys.pwsh.version || '未知'}（${sys.pwsh.path || '路径未知'}）` : '未知'],
      ['本次启动时间', `${localTime(os.lastBootTime)}${isNum(os.uptimeHours) ? `，已运行约 ${fmtNum(os.uptimeHours, 1)} 小时` : ''}`],
      ['管理员权限', sys.isAdmin === true ? '是' : sys.isAdmin === false ? '否（本次以普通权限巡检）' : '未知'],
      ['在场状态（只读）', `${PRESENCE.describe(sys.presence)}；只作事实记录，不据此暂停任务或降级结论`],
    ];
    out.push(...table(['项目', '本次结果'], rows), '');
    if (isNum(mem.freeBytes) && isNum(mem.totalBytes) && mem.totalBytes > 0) {
      const pct = (mem.freeBytes / mem.totalBytes) * 100;
      out.push(pct >= 15
        ? '**判断：本次没有看到必须通过强制结束 Agent 来缓解的内存危机。** 可用内存会随应用状态变化，不宜用单次快照判断长期泄漏。'
        : `**判断：采样时可用内存约 ${fmtNum(pct, 1)}%，偏低。** 仍不建议按进程名批量结束；先用 Process Explorer 定位占用大的进程组，优先在应用内正常结束任务。`, '');
    }
  }

  out.push('### 2. 磁盘容量', '');
  if (!sys) out.push(notCollected(S), '');
  else {
    const lowIds = new Set(findingsOf(a, f => /^disk-low-/.test(f.id)).map(f => f.id.slice('disk-low-'.length)));
    const vols = objs(sys.volumes);
    // 卷标全空时不出这一列。
    const withLabel = vols.some(v => v.label);
    const head = ['盘符', ...(withLabel ? ['卷标'] : []), '总容量 GiB', '可用 GiB', '可用比例', '物理盘'];
    const off = withLabel ? 1 : 0;
    out.push(...table(head, vols.map(v => {
      const low = lowIds.has(v.letter);
      return [v.letter || '?', ...(withLabel ? [v.label || ''] : []), gib(v.sizeBytes), low ? `**${gib(v.freeBytes)}**（偏低）` : gib(v.freeBytes),
        isNum(v.freePct) ? `${fmtNum(v.freePct, 1)}%` : '未知', isNum(v.diskNumber) ? `#${v.diskNumber}` : '未知'];
    }), [1 + off, 2 + off, 3 + off]), '');
    const disks = objs(sys.physicalDisks);
    const groups = (Array.isArray(sys.sharedDiskGroups) ? sys.sharedDiskGroups : []).filter(g => Array.isArray(g) && g.length > 1);
    if (disks.length) {
      out.push(`本次确认是 **${disks.length} 块物理盘、${vols.length} 个卷**：`, '');
      for (const d of disks) {
        const letters = strs(d.letters);
        const kind = [d.busType, d.mediaType].filter(Boolean).join('，');
        out.push(letters.length > 1
          ? `- **${letters.join(' 与 ')} 是同一块 ${d.model || '物理盘'} 的 ${letters.length} 个分区。**`
          : `- ${letters[0] || '（无盘符）'} 位于 ${d.model || '未知型号'}${kind ? `（${kind}）` : ''}。`);
      }
      out.push('');
    }
    if (groups.length) {
      const [g0, ...rest] = groups;
      out.push(`因此，**把 ${g0[0].replace(':', '')} 盘内容复制到 ${g0.slice(1).map(x => x.replace(':', '')).join('、')} 盘不能作为抵御物理盘故障的备份**${rest.length ? `；${rest.map(g => g.map(x => x.replace(':', '')).join('/')).join('、')} 同理` : ''}。`, '');
    }
  }

  out.push('### 3. 开发环境', '');
  const D = sectionInfo(scan, 'devenv');
  const dev = D.data;
  if (!dev) out.push(notCollected(D), '');
  else {
    out.push(...sectionBanner(D));
    const rows = [];
    const pythons = objs(dev.pythons);
    for (const t of objs(dev.tools)) {
      if (t.id === 'wsl' || t.id === 'docker') continue;
      let text;
      if (t.found) {
        const vs = t.versionSource ? `（${VERSION_SOURCE[t.versionSource] || t.versionSource}）` : '';
        text = `主入口 ${code(t.path)}，${t.version ? `${t.version}${vs}` : '版本未确认'}`;
        if (strs(t.allPaths).length > 1) text += `；PATH 上另有 ${strs(t.allPaths).length - 1} 个同名入口`;
        if (t.id === 'python' && pythons.length > 1) {
          text += `；另有 ${pythons.filter(p => p.path !== t.path).map(p => `${p.version || '?'}（${p.source}）`).join('、')}`;
        }
      } else text = '未发现';
      if (t.note) text += `；${mdText(t.note)}`;
      rows.push([t.name || t.id, text]);
    }
    const wsl = dev.wsl;
    if (wsl && typeof wsl === 'object') {
      const ds = objs(wsl.distros).map(d => `${d.name} 使用 WSL${d.version || '?'}，查询时为 **${d.state || '未知'}**${d.isDefault ? '（默认）' : ''}`);
      rows.push(['WSL', wsl.installed ? `已安装${ds.length ? `；${ds.join('；')}` : '；未列出发行版'}` : '未安装']);
    }
    const dk = dev.docker;
    if (dk && typeof dk === 'object') {
      rows.push(['Docker', dk.found ? '已发现 Windows 侧安装' : `未在 ${strs(dk.checked).join('、') || '已检查位置'} 中发现 Windows 侧 Docker 安装证据`]);
    }
    out.push(...table(['项目', '本次证据'], rows), '');
    for (const l of strs(D.sec && D.sec.limits)) out.push(`**边界：** ${mdText(l)}。`.replace(/。。$/, '。'));
    out.push('');
  }
  out.push(...healthPart(scan, a));
  return out;
}

// 2.0：硬件健康（只读）。放在第二节末尾，不改变九节结构。
function healthPart(scan, a) {
  const out = ['### 4. 硬件健康', ''];
  const S = sectionInfo(scan, 'health');
  const h = S.data;
  if (!h) { out.push(notCollected(S), ''); return out; }
  out.push(...sectionBanner(S));
  const disks = objs(h.disks);
  if (disks.length) {
    const n = v => (isNum(v) ? fmtInt(v) : '-');
    out.push(...table(['物理盘', '盘符', '介质', '健康', '温度 °C', '通电小时', '读错误（不可纠正）', '写错误（不可纠正）', '启停／磁头停靠'], disks.map(d => {
      const r = d.reliability || null;
      return [`#${isNum(d.number) ? d.number : '?'} ${d.model || '未知'}`, strs(d.letters).join('/') || '-', [d.busType, d.mediaType].filter(Boolean).join(' ') || '-',
        d.healthStatus || '未知', r ? n(r.temperatureC) : '读不到', r ? n(r.powerOnHours) : '读不到',
        r ? `${n(r.readErrorsTotal)}（${n(r.readErrorsUncorrected)}）` : '读不到', r ? `${n(r.writeErrorsTotal)}（${n(r.writeErrorsUncorrected)}）` : '读不到',
        r ? `${n(r.startStopCycles)}／${n(r.loadUnloadCycles)}` : '读不到'];
    })), '');
  } else out.push('没有列出物理盘。', '');
  const ev = h.events;
  if (ev) {
    out.push(`近 ${ev.days} 天 System 日志（${strs(ev.providers).join('、')}）：错误 **${fmtInt(ev.errors)}** 条，警告 ${fmtInt(ev.warnings)} 条。`, '');
    if (objs(ev.groups).length) out.push(...table(['来源', '事件 ID', '级别', '次数', '最近一次'], objs(ev.groups).slice(0, 10).map(g => [g.provider, String(g.id), g.level, fmtInt(g.count), localTime(g.last)])), '');
  } else out.push('System 日志：本次未能读取。', '');
  const gpus = objs(h.gpus);
  if (gpus.length) {
    out.push(...table(['GPU', '驱动', '温度 °C', '使用率 %', '显存 MiB', '功耗 W'], gpus.map(g => [g.name || '未知', g.driver || '-', isNum(g.temperatureC) ? String(g.temperatureC) : '-',
      isNum(g.utilizationPct) ? String(g.utilizationPct) : '-', `${isNum(g.memoryUsedMiB) ? fmtInt(g.memoryUsedMiB) : '?'} / ${isNum(g.memoryTotalMiB) ? fmtInt(g.memoryTotalMiB) : '?'}`,
      isNum(g.powerW) ? fmtNum(g.powerW, 1) : '-'])), '');
  } else out.push(h.gpuSkipped ? 'GPU：nvidia-smi 来源未验证，已跳过（GPU 状态未知）。' : h.gpuTool ? 'GPU：nvidia-smi 没有返回数据。' : 'GPU：没有找到 nvidia-smi，已跳过。', '');
  const bat = h.battery;
  if (bat && bat.present === true) {
    const bits = [];
    if (isNum(bat.percent)) bits.push(`电量 ${fmtInt(bat.percent)}%`);
    bits.push(bat.statusLabel || '状态未知');
    if (isNum(bat.healthPct)) bits.push(`健康度约 ${fmtInt(bat.healthPct)}%`);
    if (isNum(bat.designCapacityMilliwattHours) && isNum(bat.fullChargeCapacityMilliwattHours)) {
      bits.push(`设计 ${fmtNum(bat.designCapacityMilliwattHours / 1000, 1)} Wh／满充 ${fmtNum(bat.fullChargeCapacityMilliwattHours / 1000, 1)} Wh`);
    }
    if (isNum(bat.cycleCount)) bits.push(`循环 ${fmtInt(bat.cycleCount)} 次`);
    if (bat.powerFlow === 'charging' && isNum(bat.powerWatts)) bits.push(`充电 ${fmtNum(bat.powerWatts, 1)} W`);
    else if (bat.powerFlow === 'discharging' && isNum(bat.powerWatts)) bits.push(`放电 ${fmtNum(bat.powerWatts, 1)} W`);
    out.push(`**电池：** ${bits.join('，')}。`, '');
  } else if (bat && bat.present === null) {
    out.push(`**电池：** 本次未能读取（${esc(bat.error || '查询失败')}）；电池健康与充放电状态未知。`, '');
  } else if (bat) {
    out.push('**电池：** 未检测到电池（台式机常见）。', '');
  }
  const fs = findingsOf(a, f => f.section === 'health' && f.severity !== 'info');
  if (fs.length) out.push(...fs.map(f => `- **${SEVERITY_LABEL[f.severity] || f.severity}**：${mdText(f.title)}。${mdText(f.detail)}`), '');
  for (const l of strs(S.sec && S.sec.limits)) out.push(`**边界：** ${mdText(l)}。`.replace(/。。$/, '。'));
  out.push('');
  return out;
}

module.exports = { memoryText, chSystem, healthPart };
