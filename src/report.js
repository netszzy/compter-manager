'use strict';
// 报告层：把一次巡检渲染成中文 Markdown 报告与交接说明，结构对齐 docs/source-report-2026-10-15.md。
// 纯函数：只读 scan（与可选 config）；任一区块缺失写「本次未采集」，任何一章出错只影响该章，不抛异常。

const U = require('./util');
const AN = require('./analysis');
const PRESENCE = require('./rules/presence');

const { fmtNum, fmtInt, fmtGiB, fmtMiB, measureState, sectionInfo, taskStateLabel, MANAGER_LABEL, BUILD_KIND_LABEL } = AN;

const CHAPTERS = [
  '一、结论先看',
  '二、系统、磁盘与运行环境',
  '三、Agent 安装与实际入口',
  '四、进程、父子关系与启动项',
  '五、项目、Git 与 Worktree',
  '六、缓存、日志及可释放空间',
  '七、图形化管理方案',
  '八、风险排序、清理等级与回滚',
  '九、证据与未验证范围',
];
// 存储感知说明不在配置里（不是工具清单的一部分），沿用源报告引用的官方页面。
const STORAGE_SENSE_DOC = 'https://support.microsoft.com/en-us/windows/experience/storage-filemanagement/manage-drive-space-with-storage-sense';
const STATUS_LABEL = { ok: '完成', partial: '部分完成', error: '失败', skipped: '已跳过', missing: '缺失' };
const SEVERITY_LABEL = { high: '高', medium: '中', low: '低', info: '提示' };
const CATEGORY_LABEL = {
  'data-risk': '数据风险', entry: '入口', space: '空间', process: '进程', tooling: '工具', environment: '环境', coverage: '覆盖限制', hardware: '硬件',
};
const VERSION_SOURCE = { exec: '实际执行 --version', 'package.json': '包元数据', 'file-version': '文件版本', appx: 'Appx 包版本' };

// ---------- 小工具 ----------

const objs = v => (Array.isArray(v) ? v.filter(x => x && typeof x === 'object') : []);
const strs = v => (Array.isArray(v) ? v.filter(x => x != null).map(String) : []);
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const str = v => (v == null ? '' : String(v));
const esc = s => str(s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const code = p => (p ? '`' + str(p).replace(/`/g, "'") + '`' : '未知');
const gib = b => (isNum(b) ? fmtNum(U.toGiB(b)) : '未知');
const mib = b => (isNum(b) ? fmtNum(U.toMiB(b)) : '未知');
const pad2 = n => String(n).padStart(2, '0');
const uniq = list => [...new Set(list.filter(Boolean))];
// 小于 100 MiB 用 MiB 显示，避免附加 Worktree 显示成 0.00 GiB。
const sizeAuto = b => (!isNum(b) ? null : b < 100 * U.MiB ? fmtMiB(b) : fmtGiB(b));

// 分析层文案里的 Windows 路径包成行内代码：标准 Markdown 会把 `\.`、`\@` 当转义吃掉反斜杠。
// 中间目录段允许空格（Program Files）；最后一段只有一直到行尾且都是 ASCII 时才允许空格，避免吞掉路径后的说明文字。
const SEG = '[^\\\\\\s`，。；、：（）「」]+';
const PATH_RE = new RegExp(`[A-Za-z]:\\\\(?:${SEG}(?: ${SEG})*\\\\)*(?:${SEG}(?: [\\x21-\\x7e]+)+$|${SEG})?`, 'g');
// 判断下移到每段：整串开关会让「文本里出现一个反引号」就完全不包壳，同一段里的其他路径也跟着漏网。
// 按反引号切分后，偶数段是代码之外的普通文本（做包壳），奇数段已在行内代码里（原样保留）。
const mdText = s => {
  const t = str(s);
  if (!t.includes('\\')) return t;
  const parts = t.split('`');
  return parts.map((seg, i) => (i % 2 === 0 ? seg.replace(PATH_RE, m => '`' + m + '`') : seg)).join('`');
};

// 巡检来源：报告与交接说明必须写清自己是哪一类运行产生的，修复复扫不能冒充独立审计。
const TRIGGER_LABEL = {
  cli: '命令行手动巡检', ui: '本机服务窗口发起的巡检', schedule: '定时任务发起的巡检',
  'pc-audit': '定时只读巡检（pc-audit）', 'autofix-rescan': '一键修复批次内的只读复扫',
};
const triggerOf = scan => str(scan && scan.options && scan.options.trigger) || 'cli';
const triggerLabel = scan => TRIGGER_LABEL[triggerOf(scan)] || `未登记的来源（${triggerOf(scan)}）`;
// 复扫 run 的 report.md／handoff.md 会交给用户或下一个 Agent：紧随其后可能就是真机改名隔离。
const isFixRescan = scan => triggerOf(scan) === 'autofix-rescan';
const isCanceled = scan => !!(scan && scan.aborted === true);

function table(head, rows, right = []) {
  if (!rows.length) return ['（无）'];
  const sep = head.map((_, i) => (right.includes(i) ? '---:' : '---'));
  return [`| ${head.map(esc).join(' | ')} |`, `|${sep.join('|')}|`, ...rows.map(r => `| ${r.map(esc).join(' | ')} |`)];
}

function localTime(iso, withDate = true) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return '时间未知';
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return withDate ? `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}` : hm;
}
function tzLabel(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return '';
  const off = -d.getTimezoneOffset();
  return `UTC${off >= 0 ? '+' : '-'}${pad2(Math.floor(Math.abs(off) / 60))}:${pad2(Math.abs(off) % 60)}`;
}
const sameDay = (a, b) => localTime(a).slice(0, 10) === localTime(b).slice(0, 10);

// 结论首句（到第一个「。」或「：」）加粗，对齐源报告「一、结论先看」的写法。
// 收尾 ** 后补空格：CommonMark 里紧跟中文标点的 ** 后面直接接文字时不会闭合。
function boldLead(text) {
  const s = str(text);
  const cut = [s.indexOf('。'), s.indexOf('：')].filter(i => i > 0).sort((x, y) => x - y)[0];
  return cut != null && cut < s.length - 1 ? `**${s.slice(0, cut + 1)}** ${mdText(s.slice(cut + 1))}` : `**${s}**`;
}

function loadConfigSafe() {
  try { return U.loadConfig(); } catch { return {}; }
}

function validAnalysis(a) {
  return !!(a && typeof a === 'object' && Array.isArray(a.findings) && a.cleanup && Array.isArray(a.cleanup.tiers));
}

function ensureAnalysis(scan, config) {
  if (scan && scan.loadError) return scan.analysis || { error: scan.loadError };
  if (scan && validAnalysis(scan.analysis)) return scan.analysis;
  try { return AN.analyze(scan, config); } catch { return null; }
}

function notCollected(info) {
  const sec = info.sec || {};
  const why = sec.aborted === true ? '巡检被取消，本区块未运行'
    : ({ missing: '区块缺失', skipped: '已跳过', error: '采集失败' }[info.status] || `状态 ${info.status}`);
  const errs = info.sec && Array.isArray(info.sec.errors) ? info.sec.errors : [];
  const msg = errs[0] ? `：${errs[0].message || errs[0].step}` : '';
  return `本次未采集（${why}${msg}）。`;
}

function sectionBanner(info) {
  const out = [];
  if (info.usable && info.status === 'partial') {
    const errs = objs(info.sec && info.sec.errors);
    out.push(`> 本区块部分完成：${errs.length} 个步骤出错（${errs.slice(0, 3).map(e => e.step).join('、') || '未知步骤'}），相关数字可能不完整。`, '');
  }
  if (info.sec && info.sec.reusedFrom) out.push(`> 本区块沿用巡检 ${info.sec.reusedFrom} 的结果，不是本次实测。`, '');
  // 区块级「卷稳定沿用」也标出来：整个 space 区块都是沿用时无 reusedFrom 就会读成本次实测。
  if (info.sec && info.sec.freshness === 'volume-stable-reuse' && !info.sec.reusedFrom) {
    out.push('> 本区块的每个对象都沿用上一轮巡检（卷可用空间变化低于阈值），不是本次实测；完整重测用 --full。', '');
  }
  return out;
}

const toolOf = (agents, id) => (agents ? objs(agents.managementTools).find(t => t.id === id) || null : null);
const cfgTool = (cfg, id) => objs(cfg && cfg.managementTools).find(t => t.id === id) || null;
const link = (label, url) => (url ? `[${label}](${url})` : '');
const findingsOf = (a, pred) => (a ? objs(a.findings).filter(pred) : []);

// 某个清理项的统计是否只是下界（扫描未完成或有拒绝访问）。
function spaceLower(scan, id) {
  const sp = sectionInfo(scan, 'space').data;
  if (!sp) return false;
  for (const t of objs(sp.targets)) {
    if (t.id === id) return measureState(t).lowerBound;
    for (const p of objs(t.parts)) if (p.id === id) return measureState(p).lowerBound;
  }
  const b = objs(sp.buildDirs).find(x => `build-dir:${x.path}` === id);
  return !!(b && measureState(b).lowerBound);
}

// 优先用分析层给清理项打的标记，旧巡检没有标记时再回查 space 区块
const itemLower = (scan, i) => (i && typeof i.lowerBound === 'boolean' ? i.lowerBound : spaceLower(scan, i && i.id));
const itemSize = (scan, i) => (i.bytes == null ? '大小未知' : `${itemLower(scan, i) ? '至少 ' : ''}${sizeAuto(i.bytes)}`);

// 计入合计的项目：A 级全部；B 级只有构建目录与旧 Codex（与 analysis 的 totalBytes 口径一致）。
const countedItems = t => objs(t && t.items).filter(i => t.tier === 'A' || i.actionId === 'build.quarantine' || i.actionId === 'codex.quarantine-old');

// 「约 X」「至少 X」或「合计大小未知」：有未知或下界项时不能说成约数，全部未知时不能写 0。
function totalPhrase(scan, t) {
  const items = countedItems(t);
  if (!t || !isNum(t.totalBytes) || (items.length && !items.some(i => isNum(i.bytes)))) return '合计大小未知';
  const lower = !!t.lowerBound || items.some(i => !isNum(i.bytes) || itemLower(scan, i));
  return `${lower ? '至少' : '约'} ${fmtGiB(t.totalBytes)}`;
}
// 任一桶没有数字就返回 null：把缺的当 0 累加，会产出「合计至少 0.00 GiB」这种没有依据的正面结论。
const tierSum = (...ts) => (ts.length && ts.every(t => t && isNum(t.totalBytes))
  ? ts.reduce((s2, t) => s2 + t.totalBytes, 0) : null);
// 两桶合计的说法：未知就说未知；有任一下界/未知项时只能说「至少」。
function sumPhrase(scan, A, B) {
  const bytes = tierSum(A, B);
  if (bytes == null) return '大小未知';
  const lower = [A, B].some(t => /^(至少|合计)/.test(totalPhrase(scan, t)));
  return `${lower ? '至少' : '约'} ${fmtGiB(bytes)}`;
}

function cleanupItem(a, id) {
  if (!a) return null;
  for (const t of objs(a.cleanup && a.cleanup.tiers)) {
    const hit = objs(t.items).find(i => i.id === id);
    if (hit) return Object.assign({ tier: t.tier }, hit);
  }
  return null;
}

// ---------- 报告头 ----------

function header(scan, a) {
  const out = ['# Windows 11 原生多 AI Agent 只读巡检报告', ''];
  const s = scan || {};
  const start = s.startedAt;
  const end = s.finishedAt;
  const span = start && end
    ? `${localTime(start)} 至 ${sameDay(start, end) ? localTime(end, false) : localTime(end)}`
    : localTime(start);
  const mins = isNum(s.durationMs) ? `，耗时约 ${fmtInt(Math.max(1, Math.round(s.durationMs / 60000)))} 分钟` : '';
  const tz = tzLabel(start);
  out.push(`**巡检编号 ${s.id || '未知'}；检查时间 ${span}${tz ? `（本机时区 ${tz}）` : ''}${mins}。**`);
  out.push(`**本次产物来源：${triggerLabel(s)}（trigger \`${triggerOf(s)}\`）。**`);
  if (isCanceled(s)) out.push(`**本次巡检被取消**（${fmtInt(s.abortedSkippedPhases || 0)} 个阶段未运行）：下面的数字是中断时的残局，未采集的区块不能读成「检查过、没有问题」；本次结果不追加历史趋势，也不应作为对比基线。`);
  const host = s.host && typeof s.host === 'object' ? s.host : {};
  if (host.computerName || host.user) out.push(`主机 ${host.computerName || '未知'}，用户 ${host.user || '未知'}。`);
  out.push('容量统一使用 GiB／MiB。进程和空间数字是检查期间的快照，不代表持续监控结果。');
  out.push(isFixRescan(s)
    ? '本巡检是一键修复批次的只读复扫：本阶段自身没有安装、卸载、删除、停止进程、修改系统设置或改变 Git 状态；该批次随后可能已经执行变更，具体以 `logs\\actions` 的执行记录与 `reports\\*-fix-*.md` 为准。'
    : '巡检阶段严格只读：没有安装、卸载、删除、停止进程、修改系统设置或改变 Git 状态。', '');
  if (a && a.headline) out.push(`**核心建议：${a.headline}**`, '');
  const states = AN.SECTION_IDS.map(id => {
    const info = sectionInfo(scan, id);
    const sec = info.sec || {};
    const reused = sec.reusedFrom ? `，沿用 ${sec.reusedFrom}`
      : sec.freshness === 'volume-stable-reuse' ? '，卷稳定沿用（不是本次实测）'
        : sec.freshness === 'mixed' ? '，部分沿用' : '';
    const aborted = sec.aborted === true ? '，因取消未运行' : '';
    return `${AN.SECTION_TITLES[id]} ${STATUS_LABEL[info.status] || info.status}${reused}${aborted}`;
  });
  out.push(`区块状态：${states.join('；')}。`, '');
  return out;
}

// ---------- 一、结论先看 ----------

function chConclusions(scan, a) {
  const out = [`## ${CHAPTERS[0]}`, ''];
  if (!a) return out.concat(['分析层本次不可用，无法给出结论；请查看第九节的覆盖说明。', '']);
  strs(a.conclusions).forEach((c, i) => out.push(`${i + 1}. ${boldLead(c)}`));
  out.push('');
  const c = a.counts || {};
  out.push(`本次共 ${fmtInt(objs(a.findings).length)} 条发现：高 ${fmtInt(c.findingsHigh || 0)} 条、中 ${fmtInt(c.findingsMedium || 0)} 条，明细见第八节。`, '');
  return out;
}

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
      return [`#${isNum(d.number) ? d.number : '?'} ${esc(d.model || '未知')}`, strs(d.letters).join('/') || '-', [d.busType, d.mediaType].filter(Boolean).join(' ') || '-',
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
  } else out.push(h.gpuTool ? 'GPU：nvidia-smi 没有返回数据。' : 'GPU：没有找到 nvidia-smi，已跳过。', '');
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

// ---------- 三、Agent 安装与实际入口 ----------

const aiSize = b => (!isNum(b) ? '未知' : b < U.GiB ? `${fmtNum(U.toMiB(b))} MiB` : `${fmtNum(U.toGiB(b))} GiB`);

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
  if (s.claude) rows.push(['Claude Code', code(s.claude.root), fmtInt(s.claude.files), aiSize(s.claude.bytes), fmtInt(s.claude.staleFiles), aiSize(s.claude.staleBytes), `${fmtInt(s.claude.retentionDays)} 天`, s.claude.truncated ? '未完成（下界）' : '完成']);
  if (s.codex) rows.push(['Codex', code(s.codex.root), fmtInt(s.codex.files), aiSize(s.codex.bytes), fmtInt(s.codex.staleFiles), aiSize(s.codex.staleBytes), `${fmtInt(s.codex.retentionDays)} 天`, s.codex.complete === false ? '未完成（下界）' : '完成']);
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

// ---------- 五、项目、Git 与 Worktree ----------

function chGit(scan, a) {
  const out = [`## ${CHAPTERS[4]}`, ''];
  const S = sectionInfo(scan, 'git');
  const g = S.data;
  if (!g) return out.concat([notCollected(S), '在补采前，请把所有项目目录视为必须保留。', '']);
  out.push(...sectionBanner(S));
  const repos = objs(g.repos);
  const sum = g.summary && typeof g.summary === 'object' ? g.summary : {};
  const n = (v, fb) => (isNum(v) ? v : fb);
  const total = n(sum.total, repos.length);
  const dirty = n(sum.dirty, repos.filter(r => r.dirty).length);

  out.push('### 1. 仓库情况', '');
  const roots = objs(g.roots);
  const disc = g.discovery || {};
  out.push(`本轮从 ${roots.length} 个项目根目录出发进行有界目录发现（访问 ${fmtInt(disc.dirsVisited)} 个目录${disc.truncated ? '，达到遍历上限' : ''}${disc.denied ? `，${fmtInt(disc.denied)} 个拒绝访问` : ''}），再用 Git 实际查询确认：`, '');
  out.push(`- **${fmtInt(total)} 个独立工作副本**`);
  out.push(`- **${fmtInt(dirty)} 个有改动或未跟踪条目**`);
  const listedDirty = repos.filter(r => r.dirty);
  const shape = AN.classifyDirty(listedDirty);
  const hiddenDirty = Math.max(0, dirty - listedDirty.length);
  const bits = [];
  if (shape.tracked.length) bits.push(`${fmtInt(shape.tracked.length)} 个有已跟踪改动`);
  if (shape.untrackedOnly.length) bits.push(`${fmtInt(shape.untrackedOnly.length)} 个只有未跟踪条目`);
  if (shape.unknown.length) bits.push(`${fmtInt(shape.unknown.length)} 个改动类型未知`);
  if (bits.length || hiddenDirty) {
    out.push(`- 明细中 ${bits.join('，') || '没有逐条列出的改动类型'}${hiddenDirty ? `；另有 ${fmtInt(hiddenDirty)} 个只在汇总里，类型未知` : ''}`);
  }
  if (shape.untrackedOnly.length) out.push('- 只有未跟踪条目的副本同样默认保护，不能据此清理');
  out.push(`- **${fmtInt(n(sum.clean, total - dirty))} 个干净**`);
  const conflicts = n(sum.conflicts, 0);
  out.push(conflicts > 0 ? `- **${fmtInt(conflicts)} 个存在未合并冲突**` : '- 未发现 Git 报告的未合并冲突条目');
  out.push('', '「未跟踪条目」采用 Git normal 模式，目录可能计为一个条目，**不是逐文件总数**。', '');

  const dirtyMain = repos.filter(r => r.dirty && !r.isLinkedWorktree)
    .sort((x, y) => ((y.trackedChanges || 0) - (x.trackedChanges || 0)) || ((y.untrackedEntries || 0) - (x.untrackedEntries || 0)));
  if (dirtyMain.length) {
    out.push('重点例子：', '');
    out.push(...table(['工作副本', '已跟踪改动', '未跟踪条目', '分支'], dirtyMain.slice(0, 12).map(r => [
      code(r.path), fmtInt(r.trackedChanges), fmtInt(r.untrackedEntries), r.detached ? 'detached HEAD' : (r.branch || '未知'),
    ]), [1, 2]), '');
    if (dirtyMain.length > 12) out.push(`另有 ${dirtyMain.length - 12} 个有改动的工作副本，完整清单见「导出必须保留清单」。`, '');
  }
  if (repos.length < total) out.push(`本次明细列出 ${repos.length} 个工作副本，统计以汇总为准（共 ${fmtInt(total)} 个）。`, '');
  const ahead = n(sum.aheadOfUpstream, 0);
  if (ahead > 0) out.push(`还有 ${fmtInt(ahead)} 个本地分支领先于**本地缓存的上游引用**。本轮没有执行 \`fetch\`，因此没有把这些数字宣称为远端当前状态。`, '');
  const inv = objs(g.invalidMarkers);
  if (inv.length) {
    out.push(`另有 ${inv.length} 处发现 \`.git\` 标记，但不能被 Git 识别为正常仓库；没有把它们误计为可清理的孤立 Worktree，也没有修复它们：`, '');
    for (const m of inv) out.push(`- ${code(m.path)}：${m.reason || '原因未知'}`);
    out.push('');
  }

  out.push('### 2. 附加 Worktree', '');
  const linked = repos.filter(r => r.isLinkedWorktree);
  if (!linked.length) out.push(isNum(sum.linkedWorktrees) && sum.linkedWorktrees > 0
    ? `汇总记录 ${fmtInt(sum.linkedWorktrees)} 个附加 Worktree，但明细未列出。` : '本次没有发现附加 Worktree。', '');
  else {
    const allDirty = linked.every(r => r.dirty);
    out.push(`共 ${linked.length} 个附加 Worktree${allDirty ? '，**全部有改动，全部保留**' : ''}：`, '');
    out.push(...table(['路径', '已跟踪改动', '未跟踪条目', '实际占用 MiB', 'HEAD'], linked.map(r => [
      code(r.path), fmtInt(r.trackedChanges), fmtInt(r.untrackedEntries), mib(r.allocatedBytes), r.detached ? 'detached' : (r.branch || '未知'),
    ]), [1, 2, 3]), '');
    const bytes = linked.reduce((s, r) => s + (isNum(r.allocatedBytes) ? r.allocatedBytes : 0), 0);
    out.push(`合计仅约 **${fmtMiB(bytes)}**。`, '');
    const wts = repos.flatMap(r => objs(r.worktrees));
    const prunable = wts.filter(w => w.prunable).length;
    const gone = wts.filter(w => w.exists === false).length;
    if (wts.length) {
      out.push(prunable || gone
        ? `Git 标记 ${prunable} 个为 \`prunable\`、${gone} 个注册路径不存在；仍需逐个确认，不能直接清理。`
        : '所有已列出的注册路径均存在，没有发现 Git 标记为 `prunable` 的项。');
    }
    if (linked.some(r => r.detached)) out.push(`${linked.filter(r => r.detached).length} 个 Worktree 处于 detached HEAD，**这本身不表示孤立或可删除**。`);
    if (linked.some(r => r.dirty)) out.push('', '结论很明确：**这几个 Worktree 的数据风险远高于空间收益。**');
    out.push('');
  }
  return out;
}

// ---------- 六、缓存、日志及可释放空间 ----------

function sizeCell(m) {
  const ms = measureState(m);
  if (!ms.known) return ms.label;
  return ms.lowerBound ? `**至少 ${gib(ms.bytes)} GiB**` : `**${gib(ms.bytes)} GiB**`;
}

function chSpace(scan, a) {
  const out = [`## ${CHAPTERS[5]}`, ''];
  const S = sectionInfo(scan, 'space');
  const sp = S.data;
  if (!sp) return out.concat([notCollected(S), '']);
  out.push(...sectionBanner(S));

  out.push('### 1. 测量口径', '');
  const method = sp.method || {};
  out.push(`对清理候选使用文件实际分配空间（${method.allocated || 'lstat.blocks*512'}），并按卷与文件标识去重（${method.dedup || 'dev:ino'}）；${method.followReparse === false ? '不跟随目录链接／重解析点' : '重解析点处理方式未知'}。因此：`, '');
  out.push('- 硬链接不会被重复累加。');
  out.push('- 仍被目录外硬链接引用的空间，不视为删除本目录就能回收。');
  out.push('- 不包含不可访问项、目录元数据等所有文件系统开销。');
  out.push('- 「占用多少」与「安全可删多少」分开报告。', '');

  out.push('### 2. 主要占用', '');
  const targets = objs(sp.targets);
  const rows = [];
  for (const t of targets.filter(x => x.category !== 'session')) {
    if (t.exists === false) { rows.push([t.name || t.id, code(t.path), '不存在', '本次未发现该目录']); continue; }
    const item = cleanupItem(a, t.id);
    const ms = measureState(t);
    // note 可能缺失：judge 必须是字符串，否则下面的 includes 会抛异常，整章丢失。
    let judge = str(item ? item.note : (objs(t.parts).length ? '按子项分级，见下' : ''));
    if (!judge && isNum(t.externalHardlinkBytes) && t.externalHardlinkBytes > 0) judge = `约 ${fmtGiB(t.externalHardlinkBytes)} 存在目录外硬链接引用`;
    if (!ms.known && !judge.includes('不能记成 0')) judge = [judge, '不能记成 0'].filter(Boolean).join('；');
    const tier = item ? `${item.tier} 级` : (t.tier ? `${t.tier} 级` : '');
    rows.push([t.name || t.id, code(t.path), sizeCell(t), mdText([tier, judge].filter(Boolean).join('：') || '只统计')]);
    for (const p of objs(t.parts)) {
      const pi = cleanupItem(a, p.id);
      rows.push([`其中 ${p.name || p.id}`, code(p.path), sizeCell(p), mdText([pi ? `${pi.tier} 级` : (p.tier ? `${p.tier} 级` : ''), pi ? pi.note : ''].filter(Boolean).join('：'))]);
    }
  }
  out.push(...table(['项目', '路径', '已测实际占用', '判断'], rows), '');
  // 同一文档只列一次（C/E 两个 pnpm store 共用一页说明），盘符前缀去掉。
  const seen = new Set();
  const docs = [];
  for (const t of targets.filter(x => x.doc)) {
    if (seen.has(t.doc)) continue;
    seen.add(t.doc);
    const label = str(t.name).replace(/^[A-Za-z] 盘\s*/, '');
    docs.push(`[${label}${/[A-Za-z0-9]$/.test(label) ? ' ' : ''}说明](${t.doc})`);
  }
  out.push(`缓存应走原管理器机制（不手工修改缓存内部结构）。**这些命令本轮均未执行。**${docs.length ? ` ${docs.join('、')}` : ''}`, '');

  const bds = objs(sp.buildDirs);
  // 构建目录合计同样走三态：未测完的目录不加数字，只让合计变成下界；全部未知时不写 0。
  const bdStates = bds.map(b => measureState(b));
  const bdKnown = bdStates.filter(x => x.known);
  const bdTotal = bdKnown.reduce((s, x) => s + x.bytes, 0);
  const bdUnknown = bdStates.length - bdKnown.length;
  const bdHeading = !bdStates.length ? '### 3. 构建目录：本轮没有达到阈值的条件性候选'
    : !bdKnown.length ? '### 3. 构建目录：条件性候选大小未知（全部未测完或不可读）'
      : `### 3. 构建目录：另有${bdKnown.some(x => x.lowerBound) || bdUnknown ? '至少' : '约'} ${fmtGiB(bdTotal)} 的条件性候选${bdUnknown ? `（另有 ${bdUnknown} 个未测完，未计入）` : ''}`;
  out.push(bdHeading, '');
  out.push(...table(['目录', '类型', '实际占用 GiB', 'Git 检查'], bds.map(b => [
    code(b.path), BUILD_KIND_LABEL[b.kind] || b.kind || '构建目录', `${b.complete === false ? '至少 ' : ''}${gib(b.allocatedBytes)}`,
    [b.trackedFiles === 0 ? '无已跟踪文件' : `已跟踪文件 ${isNum(b.trackedFiles) ? b.trackedFiles : '未知'}`,
      b.ignored === true ? '命中忽略规则' : b.ignored === false ? '未命中忽略规则' : '忽略规则未知'].join('，'),
  ]), [2]), '');
  if (bds.length) out.push('**命中忽略规则不等于可以立即删除。** 尤其 `.next` 可能是运行服务依赖的构建产物；Rust 构建目录也可能包含正在使用的程序。处理前仍需检查文件占用和重建条件。', '');
  const bs = objs(sp.buildSummary);
  if (bs.length) {
    const parts = bs.map(s => `${fmtInt(s.count)} 个${s.kind === 'node-modules' ? ' `node_modules` 目录' : ' Python 虚拟环境类目录'}，逻辑大小合计约 ${fmtGiB(s.logicalBytes)}${s.complete === false ? '（扫描未完成，下界）' : ''}`);
    out.push(`在扫描范围内还发现：${parts.join('；')}。这些统计包含不同项目及部分备份中的副本，**不加入承诺释放量**。`, '');
  }

  out.push('### 4. Agent 会话与配置：只统计，默认保护', '');
  const sessions = targets.filter(t => t.category === 'session');
  const srows = [];
  for (const t of sessions) {
    srows.push([code(t.path), t.exists === false ? '不存在' : sizeCell(t), t.exists === false ? '' : '不整体清理，保留会话历史、数据库、认证与配置']);
    for (const c of objs(t.children).slice(0, 4)) srows.push([`其中 ${code(c.name)}`, sizeAuto(c.allocatedBytes) || '未知', '保留']);
  }
  out.push(...table(['位置', '实际占用约', '处理原则'], srows), '');
  out.push('认证文件、配置文件及数据库仅检查是否存在和大小，**没有读取正文、数据库记录或凭据值**。', '');

  const cs = sp.codexStandalone;
  out.push('### 5. Codex 独立 CLI 版本目录', '');
  if (!cs || typeof cs !== 'object') out.push('本次没有发现 Codex 独立 CLI 的版本目录。', '');
  else {
    const vs = objs(cs.versions);
    const old = vs.filter(v => v.keep === false && !v.isCurrent);
    // 旧版本目录可能没测完或没权限：未知项不加数字，只让合计数变成下界；全未知时说「大小未知」。
    const states = old.map(v => measureState(v));
    const knownStates = states.filter(x => x.known);
    const oldBytes = knownStates.reduce((s, x) => s + x.bytes, 0);
    const unknownN = states.length - knownStates.length;
    const lower = knownStates.some(x => x.lowerBound) || unknownN > 0;
    const oldText = !knownStates.length
      ? `另外 ${old.length} 个旧版大小未知（${states.length} 项都没测完或不可读，不能记成 0）`
      : `另外 ${old.length} 个旧版${lower ? '至少占' : '占约'} **${fmtGiB(oldBytes)}**${unknownN ? `（另有 ${unknownN} 个未测完，未计入合计）` : ''}`;
    out.push(`Codex 独立 CLI 在 ${code(cs.root)} 下保留了 ${vs.length} 个版本目录，current 指向 ${code(cs.current)}。${old.length ? `${oldText}。这是待审候选，不是当前授权的删除清单；各版本目录独立测量，假定版本间没有硬链接（有共享时合计会虚高）。` : '没有超出保留数量的旧版本。'}`, '');
  }

  out.push('### 6. 收益分层', '');
  if (!a) out.push('分析层本次不可用，无法给出收益分层。', '');
  else {
    const [A, B] = objs(a.cleanup.tiers);
    const aText = objs(A && A.items).map(i => `${i.name} ${i.bytes == null ? '未知' : `${itemLower(scan, i) ? '至少 ' : ''}${gib(i.bytes)}`}`).join(' + ');
    // B 级只把计入合计的部分写进括号：构建目录合成一项，旧 Codex 一项。
    const bItems = objs(B && B.items);
    const builds = bItems.filter(i => i.actionId === 'build.quarantine' && isNum(i.bytes));
    const bParts = [];
    if (builds.length) bParts.push(`${builds.length} 个构建目录 ${builds.some(i => itemLower(scan, i)) ? '至少 ' : ''}${gib(builds.reduce((s2, i) => s2 + i.bytes, 0))}`);
    for (const i of bItems.filter(x => x.actionId === 'codex.quarantine-old')) bParts.push(`${i.name} ${i.bytes == null ? '未知' : `${itemLower(scan, i) ? '至少 ' : ''}${gib(i.bytes)}`}`);
    const bText = bParts.join(' + ');
    const aP = totalPhrase(scan, A);
    const bP = totalPhrase(scan, B);
    const sumP = sumPhrase(scan, A, B);
    out.push(`- **第一轮候选：${aP}**${aText ? `（${aText}）` : ''}。`);
    out.push(`- **第二轮条件性候选：${bP}**${bText ? `（${bText}）` : ''}。`);
    // 任一桶没有数字就只说未知：缺数当 0 累加会写出「合计至少 0.00 GiB」这种没有依据的话。
    out.push(`- **两轮账面候选合计${sumP}**，但不是保证释放量。`);
    out.push('- uv、pnpm、Temp、运行时缓存不再直接相加，避免把未确认安全性、硬链接引用或不完整扫描当成收益。', '');
    const na = strs(a.cleanup.notAdded);
    if (na.length) {
      out.push('不计入收益的项目：', '');
      for (const x of na) out.push(`- ${mdText(x)}`);
      out.push('');
    }
    out.push('缓存不是备份；清理后可能需要重新下载，影响离线使用及恢复速度。', '');
  }
  return out;
}

// ---------- 七、图形化管理方案 ----------

function chTools(scan, a, cfg) {
  const out = [`## ${CHAPTERS[6]}`, ''];
  const S = sectionInfo(scan, 'agents');
  const ag = S.data;
  const t = id => toolOf(ag, id);
  const has = id => !!(t(id) && t(id).installed);
  const state = id => (!ag ? '（安装情况本次未采集）' : has(id) ? '' : '（本次未发现）');
  // 「本次未发现」是一个已采集的结论；区块没采时只能说未采集，不能说没装。
  const missingText = () => (ag ? '本次未发现' : '安装情况本次未采集');
  const installedPrefix = id => (has(id) ? '已安装，' : `${missingText()}，`);
  const docOf = id => { const c = cfgTool(cfg, id); return c ? c.doc || null : null; };
  // 扫描顺序里的盘符必须来自本次实测：写死历史报告里的本机盘符会让复核员去核不存在的卷。
  const vols = objs(sectionInfo(scan, 'system').data && sectionInfo(scan, 'system').data.volumes);
  const letters = uniq(vols.map(v => str(v.letter).toUpperCase()).filter(x => /^[A-Z]:$/.test(x)));
  const sweep = !letters.length
    ? '先扫系统盘，再看其余卷（本次没有采到卷清单，请按实际盘符核对）'
    : letters.length > 1 ? `先扫 ${letters[0]}，再看 ${letters.slice(1).join('、')}` : `只扫 ${letters[0]}`;

  out.push('### 推荐分工：统一入口，不强行合并所有历史', '');
  out.push(...table(['管理对象', '本机建议'], [
    ['软件版本、启动入口', `复用 **Agent 版本中心**${state('version-center')}`],
    ['多个 CLI 终端', `复用 **OrcaTerm**${state('orcaterm')}；Windows Terminal 作备用`],
    ['Codex 会话与其 Worktree', '用 Codex 自身项目／聊天／Worktree 功能'],
    ['Claude、OpenCode 等历史', '保留各自原生历史管理，不迁移数据库'],
    ['账号／供应商配置', `CC Switch${has('cc-switch') ? '' : state('cc-switch')} 仅在明确需要时使用，不承担清理职责`],
    ['进程和占用诊断', has('procexp') ? '**Process Explorer** 已安装，可直接使用' : `待批准后补充 **Process Explorer**${state('procexp')}`],
    ['磁盘可视化盘点', has('wiztree') ? '**WizTree** 已安装，只看不删' : `待批准后补充 **WizTree**${state('wiztree')}`],
    ['Windows 临时文件', '谨慎设置 **存储感知**'],
    ['跨 Agent Worktree 编排', '**Pane 暂列试点，不直接接管正式项目**'],
  ]), '');

  const vc = t('version-center');
  out.push(`### 1. Agent 版本中心：${has('version-center') ? '已经存在，优先复用' : missingText()}`, '');
  if (has('version-center')) {
    const x = vc.extra || {};
    const port = isNum(x.port) ? x.port : null;
    out.push(`${x.shortcut ? `快捷方式 ${code(x.shortcut)}${x.shortcutTarget ? ` 指向 ${code(x.shortcutTarget)}` : ''}。` : `位置 ${code(vc.path)}。`}${port ? `默认监听本机 **${port}** 端口；检查时该端口${x.listening ? '有服务监听' : '没有服务监听'}。` : ''}`, '');
    out.push(`后续步骤：使用现有快捷方式 → 打开${port ? ` http://127.0.0.1:${port}/` : '版本中心页面'} → 先「刷新」查看 CLI 与桌面两个分区 → 优先核对入口有问题的 Agent 的实际版本 → 不点击「升级全部 CLI」，先逐项确认升级对象和安装来源 → 桌面应用继续用原快捷方式启动，不绕过内部启动器。`, '');
  } else out.push(ag ? '本次没有发现 Agent 版本中心；入口与版本可先在本工具「Agent」页核对。' : 'Agent 区块本次未采集，无法确认。', '');

  const oc = t('orcaterm');
  out.push(`### 2. OrcaTerm：${has('orcaterm') ? '已安装，可以先承担终端整理' : missingText()}`, '');
  if (has('orcaterm')) out.push(`实际程序 ${code(oc.path)}${oc.version ? `，版本 ${oc.version}` : ''}（OrcaTerm 终端产品，不要与同名 Orca Agent 管理器混淆）。`, '');
  out.push(`建议：「通用设置 → 终端设置 → 新建 Shell 连接类型」选 PowerShell 7；确认 Shell 为 \`C:\\Program Files\\PowerShell\\7\\pwsh.exe\`；每个项目单独打开终端、先确认工作目录；标签名统一成「项目｜Agent｜任务」；同一个工作副本只安排一个写入者，并行修改用独立 Worktree；暂不启用凭据同步、远程连接或自动启动。${docOf('orcaterm') ? ` ${link('OrcaTerm 桌面文档', docOf('orcaterm'))}` : ''}`, '');

  out.push('### 3. Codex：保留原生 Worktree 管理，不用资源管理器直接删', '');
  out.push('先检查 Worktree 根目录和自动清理策略；重要工作对应聊天先固定；清理前确认提交、未跟踪文件、忽略文件和业务数据；用原生归档／恢复机制，不手工删目录。**注意：归档关联聊天可能触发受管理 Worktree 清理，并不只是隐藏侧栏。**', '');

  const wz = t('wiztree');
  if (has('wiztree')) {
    out.push('### 4. WizTree：已安装，用于可视化盘点', '');
    out.push(`实际程序 ${code(wz.path)}${wz.version ? `，版本 ${wz.version}` : ''}。不启用任何清理动作；${sweep}；用 **Allocated／实际分配空间** 排序；先定位本报告列出的缓存目录；对大目录用「打开所在位置」检查归属，不直接批量删除；不对 \`.codex\`、\`.claude\`、数据库、模型或项目源码执行「看起来很大就删」。完整 NTFS 快速扫描若要求管理员权限，应另行批准。${docOf('wiztree') ? ` ${link('使用指南', docOf('wiztree'))}` : ''}`, '');
  } else {
    out.push(`### 4. WizTree：适合补充，${ag ? '但尚未发现已安装' : '安装情况本次未采集'}`, '');
    out.push(`批准安装后：从官方入口取得、先不启用任何清理动作；${sweep}；用 **Allocated／实际分配空间** 排序；先定位本报告列出的缓存目录；对大目录用「打开所在位置」检查归属，不直接批量删除；不对 \`.codex\`、\`.claude\`、数据库、模型或项目源码执行「看起来很大就删」。WizTree 支持硬链接去重；完整 NTFS 快速扫描若要求管理员权限，应另行批准。${docOf('wiztree') ? ` ${link('使用指南', docOf('wiztree'))}` : ''}`, '');
  }

  const pe = t('procexp');
  out.push(`### 5. Process Explorer：${installedPrefix('procexp')}适合诊断，不当「加速器」`, '');
  out.push(`${has('procexp') ? `实际程序 ${code(pe.path)}${pe.version ? `，版本 ${pe.version}` : ''}。先普通权限运行` : '批准后：从微软 Sysinternals 官方页面取得；先普通权限运行'}；显示进程树，增加 PID、CPU、Private Bytes、Working Set、启动时间等列；分别展开 Codex、ZCode、OrcaTerm；文件删不掉时用句柄搜索定位占用者；优先在应用内正常结束任务，不用 Kill Process Tree；不开启向第三方提交程序文件的功能。${docOf('procexp') ? ` ${link('Process Explorer', docOf('procexp'))}` : ''}`, '');

  out.push('### 6. Windows 存储感知：只管系统临时文件', '');
  out.push(`建议人工核对：设置 → 系统 → 存储 → 存储感知；频率选「磁盘空间不足时」；下载文件夹自动删除设为「从不」；第一阶段回收站自动删除也设为「从不」；云端文件自动仅联机先不启用；「临时文件」页逐项检查，不勾选下载内容或旧 Windows 安装；不把存储感知当成${letters.length > 1 ? ` ${letters.slice(1).join('/')} 等卷` : '其他卷'}上的项目清理器。 ${link('存储感知说明', STORAGE_SENSE_DOC)}`, '');

  const pc = cfgTool(cfg, 'pane') || {};
  const pn = t('pane');
  out.push(`### 7. Pane：${installedPrefix('pane')}仅建议试点`, '');
  out.push(`${has('pane') ? `本机已安装（${code(pn.path)}${pn.version ? `，${pn.version}` : ''}），先按试点清单核查边界。` : (ag ? '本机未安装，不必立即安装。' : '安装情况本次未采集。')}${[link('发布页', pc.release), link('仓库说明', pc.doc)].filter(Boolean).join('、')}`, '');
  out.push('README 描述了自动复制项目密钥文件、跨机器访问、删除会话时清理 Worktree 等行为，需先验证边界。安全试点：另行批准安装、用正式发布包、不绕过 SmartScreen；只加入一个无密钥、无真实业务数据的测试仓库；不启用 Remote Access；核查自动密钥复制和 Workspaces 的实际开关；测试创建/关闭/恢复/删除会话对工作目录的影响；验证未提交、未跟踪、忽略文件的保留行为；通过后再讨论少量正式项目迁入，不批量导入、不搬迁历史数据库。', '');
  return out;
}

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

// ---------- 九、证据与未验证范围 ----------

function chEvidence(scan, a) {
  const out = [`## ${CHAPTERS[8]}`, ''];
  out.push('### 本轮关键验证', '');
  for (const id of AN.SECTION_IDS) {
    const info = sectionInfo(scan, id);
    const title = AN.SECTION_TITLES[id];
    if (!info.sec) { out.push(`- ${title}：本次未采集。`); continue; }
    const reuseNote = info.sec.reusedFrom ? `，沿用 ${info.sec.reusedFrom}`
      : info.sec.freshness === 'volume-stable-reuse' ? '，逐项沿用上一轮（不是本次实测）'
        : info.sec.freshness === 'mixed' ? '，部分沿用'
          : info.sec.freshness === 'unknown' ? '，本次没有实测到任何对象' : '';
    const head = `${STATUS_LABEL[info.status] || info.status}${isNum(info.sec.durationMs) ? `，耗时 ${fmtNum(info.sec.durationMs / 1000, 1)} 秒` : ''}${reuseNote}`;
    out.push(`- **${title}**（${head}）`);
    if (!info.usable) out.push(`  - ${notCollected(info)}`);
    for (const e of objs(info.sec.evidence)) {
      const bits = [e.command ? `\`${str(e.command).replace(/`/g, "'")}\`` : '', isNum(e.exitCode) ? `退出码 ${e.exitCode}` : '',
        isNum(e.ms) ? `${fmtNum(e.ms / 1000, 1)} 秒` : '', mdText(e.note)].filter(Boolean);
      out.push(`  - ${e.label || '证据'}${bits.length ? `：${bits.join('，')}` : ''}`);
    }
    for (const err of objs(info.sec.errors)) out.push(`  - 出错步骤 ${err.step || '未知'}：${err.message || ''}`);
  }
  out.push('');
  out.push('### 未验证／覆盖限制', '');
  const cov = a ? strs(a.coverage) : uniq(AN.SECTION_IDS.flatMap(id => { const i = sectionInfo(scan, id); return strs(i.sec && i.sec.limits); }));
  out.push(...(cov.length ? cov.map(c => `- ${mdText(c)}`) : ['- （本次没有记录覆盖限制）']));
  out.push('- 未验证每个应用登录、真实模型调用、完整 GUI 设置或新版本兼容性', '');
  out.push(isFixRescan(scan)
    ? '**本轮结论：这是一键修复批次内的只读复扫，本阶段自身只读；该批次随后可能已经执行变更，实际改了什么要看 `logs\\actions` 的执行记录与 `reports\\*-fix-*.md`，不能把本页当成一次独立审计。后续清理、入口修复、安装工具和设置修改仍需在窗口中单独生成计划并确认后才执行。**'
    : '**本轮结论：只读盘点已经足以支持下一步决策；实际清理、入口修复、安装工具和设置修改都需要在窗口中单独生成计划并确认后才会执行。**', '');
  return out;
}

// ---------- 组装 ----------

function safeChapter(index, fn) {
  try { return fn(); } catch (e) {
    return [`## ${CHAPTERS[index]}`, '', `本节生成出错，内容缺失：${e && e.message ? e.message : e}`, ''];
  }
}

function renderMarkdown(scan, config) {
  if (scan && scan.loadError) return `# 巡检报告不可用\n\n无法安全读取巡检 ${scan.id || ''}：${scan.loadError}。请用支持该 scan schema 的版本打开原始记录。\n`;
  const cfg = config && typeof config === 'object' ? config : loadConfigSafe();
  const a = ensureAnalysis(scan, cfg);
  const parts = [];
  try { parts.push(...header(scan, a)); } catch (e) { parts.push('# Windows 11 原生多 AI Agent 只读巡检报告', '', `报告头生成出错：${e.message}`, ''); }
  const chapters = [chConclusions, chSystem, chAgents, chProcesses, chGit, chSpace, chTools, chRisk, chEvidence];
  chapters.forEach((fn, i) => parts.push(...safeChapter(i, () => fn(scan, a, cfg))));
  return parts.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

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

module.exports = { renderMarkdown, renderHandoff, CHAPTERS, mdText };
