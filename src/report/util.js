'use strict';
const U = require('../util');
const AN = require('../analysis');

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
const { SECTION_STATUS_LABEL: STATUS_LABEL, SEVERITY_LABEL } = require('../../web/shared/labels.js');
const { formatBytes } = require('../../web/shared/format.js');
const { CACHE_NOT_BACKUP } = require('../../web/shared/copy.js');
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
const code = p => (p ? '`' + str(p).replace(/[`\r\n]/g, c => (c === '`' ? "'" : ' ')) + '`' : '未知');
const gib = b => (isNum(b) ? fmtNum(U.toGiB(b)) : '未知');
const mib = b => (isNum(b) ? fmtNum(U.toMiB(b)) : '未知');
const pad2 = n => String(n).padStart(2, '0');
const uniq = list => [...new Set(list.filter(Boolean))];
// 自动单位（共享的 formatBytes）：小于 1 GiB 用 MiB/KiB，附加 Worktree 不会显示成 0.00 GiB。
const sizeAuto = b => (!isNum(b) ? null : formatBytes(b));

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

// 计入合计的项目：A 级全部；B 级只有构建目录、旧 Codex 与 AI 旧版本（与 analysis 的 totalBytes 口径一致）。
const countedItems = t => objs(t && t.items).filter(i => t.tier === 'A' || i.actionId === 'build.quarantine'
  || i.actionId === 'codex.quarantine-old' || i.actionId === 'ai.quarantine-old');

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

module.exports = { CHAPTERS, STORAGE_SENSE_DOC, CATEGORY_LABEL, VERSION_SOURCE, objs, strs, isNum, str, esc, code, gib, mib, pad2, uniq, sizeAuto, SEG, PATH_RE, mdText, TRIGGER_LABEL, triggerOf, triggerLabel, isFixRescan, isCanceled, table, localTime, tzLabel, sameDay, boldLead, loadConfigSafe, validAnalysis, ensureAnalysis, notCollected, sectionBanner, toolOf, cfgTool, link, findingsOf, spaceLower, itemLower, itemSize, countedItems, totalPhrase, tierSum, sumPhrase, cleanupItem, header, fmtNum, fmtInt, fmtGiB, fmtMiB, measureState, sectionInfo, taskStateLabel, MANAGER_LABEL, BUILD_KIND_LABEL, STATUS_LABEL, SEVERITY_LABEL, formatBytes, CACHE_NOT_BACKUP };
