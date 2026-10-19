'use strict';
const U = require('../pure');
const { aItemText, aTotalText, about, arr, cat, fmtGiB, fmtInt, fmtMiB, formatBytes, isNum, measureState, objs, sumKnown, uniq } = require('../lib.js');
const { buildCleanup } = require('../cleanup.js');

function spaceFindings(sp, cleanup, add) {
  if (!sp) return;
  const A = cleanup.tiers[0];
  if (A.items.length) {
    const total = aTotalText(sp, A);
    add({
      id: 'cache-tier-a', severity: 'low', category: 'space', section: 'space',
      title: `第一轮缓存候选${total.startsWith('合计') ? `（${total}）` : total}：${A.items.map(i => aItemText(sp, i)).join(' + ')}`,
      detail: `需批准、占用检查和恢复条件确认，不等于已可回收空间。缓存不是备份，清理后可能需要重新下载，影响离线使用和恢复速度。${total.startsWith('至少') ? '部分统计未完成或大小未知，合计只是下界。' : ''}`,
      paths: A.items.map(i => i.path).filter(Boolean),
    });
  }
  if (sp.buildDirs.length) {
    // 与 buildCleanup 同一套三态口径：成员有未知或下界时，合计只能说"至少"，全未知就不给数字。
    const states = sp.buildDirs.map(b => measureState(b));
    const known = states.filter(s => s.known);
    const unknownCount = states.length - known.length;
    const total = sumKnown(states.map(s => s.bytes));
    const lower = known.length < states.length || known.some(s => s.lowerBound);
    const totalText = known.length ? about(total, lower) : '合计大小未知';
    add({
      id: 'build-dirs', severity: 'low', category: 'space', section: 'space',
      title: `${sp.buildDirs.length} 个构建目录${totalText}（条件性候选${unknownCount ? `，其中 ${unknownCount} 个大小未知` : ''}）`,
      detail: `${sp.buildDirs.map((b, i) => `${b.path} ${about(states[i].bytes, states[i].lowerBound)}（${b.trackedFiles === 0 ? '无已跟踪文件' : `已跟踪文件 ${isNum(b.trackedFiles) ? b.trackedFiles : '未知'}`}，${b.ignored === true ? '命中忽略规则' : '未命中忽略规则'}）`).join('；')}。命中忽略规则不等于可以立即删除：.next 可能是运行服务依赖的构建产物，Rust 构建目录也可能包含正在使用的程序；处理前仍需检查文件占用和重建条件。${lower ? `${unknownCount ? `${unknownCount} 个目录大小未知，未计入合计` : ''}${unknownCount ? '；' : ''}部分统计未完成，合计只是下界。` : ''}`,
      paths: sp.buildDirs.map(b => b.path),
    });
  }
  if (sp.oldCodex.length) {
    const codexText = sp.oldCodexState.unknown ? '合计大小未知' : about(sp.oldCodexBytes, sp.oldCodexState.lowerBound);
    add({
      id: 'codex-old-versions', severity: 'low', category: 'space', section: 'space',
      title: `Codex 独立 CLI 保留了 ${sp.versions.length} 个版本目录，${sp.oldCodex.length} 个旧版${codexText}`,
      detail: `保留当前版与上一版；确认 current 不指向它们、没有进程从这些目录运行后才可隔离。这是待审候选，不是删除授权。${sp.oldCodexState.unknown ? '旧版本大小全部未知，不能承诺回收量。' : sp.oldCodexState.lowerBound ? '部分旧版本大小未知或扫描未完成，合计只是下界。' : ''}`,
      paths: sp.oldCodex.map(v => v.path),
    });
  }
  for (const t of sp.targets) {
    if (t.exists === false) continue;
    const ms = measureState(t);
    if (!ms.known) {
      add({
        id: `${t.id}-unknown`, severity: 'info', category: 'coverage', section: 'space',
        title: cat(t.name, `大小未知（${t.denied > 0 ? '当前权限无法读取' : '扫描未完成'}）`),
        detail: '未提权读取，不能记成 0；需要时由用户在提权环境或存储感知里核对。',
        paths: [t.path],
      });
    } else if (ms.lowerBound) {
      const why = [];
      if (t.complete === false) why.push(t.truncatedReason === 'aborted' ? '扫描被取消' : '达到有界扫描时限，未遍历完成');
      if (t.denied > 0) why.push(`${t.denied} 处访问失败`);
      add({
        id: `scan-incomplete-${t.id}`, severity: 'info', category: 'coverage', section: 'space',
        title: cat(t.name, `统计不完整，只能报告至少 ${fmtGiB(ms.bytes)}`),
        detail: `${why.join('，')}。这是下界，不是实际总量。`,
        paths: [t.path, ...arr(t.deniedSamples).slice(0, 3)],
      });
    }
  }
  const occupancyObjects = [...objs(sp.targets), ...objs(sp.buildDirs)];
  for (const obj of occupancyObjects) {
    const occ = obj.occupancy;
    if (!occ || obj.freshness !== 'measured') continue;
    const key = obj.id || `build-${U.hash(String(obj.path || '')).slice(0, 12)}`;
    const processes = [...new Map([...objs(occ.lockers), ...objs(occ.processes)]
      .filter(p => Number.isInteger(p.pid)).map(p => [p.pid, p])).values()];
    if (processes.length) {
      add({
        id: `occupancy-locked-${key}`, severity: 'info', category: 'coverage', section: 'space',
        title: `${obj.name || obj.path} 有 ${processes.length} 个进程占用或引用`,
        detail: `${processes.map(p => `${p.name || '未知进程'} (PID ${p.pid})`).join('、')}。这里只记录 PID 与进程名；占用检查不是删除许可。`,
        paths: [obj.path].filter(Boolean),
      });
    }
    if (!occ.ok) {
      add({
        id: `occupancy-unknown-${key}`, severity: 'info', category: 'coverage', section: 'space',
        title: `${obj.name || obj.path} 的占用状态未知`,
        detail: `本次只读占用检查未完整覆盖（${occ.error || '原因未知'}）；不能据此判断目录无人使用。`,
        paths: [obj.path].filter(Boolean),
      });
    }
  }
  for (const s of sp.buildSummary) {
    if (s.complete === false) {
      add({
        id: `scan-incomplete-${s.kind}`, severity: 'info', category: 'coverage', section: 'space',
        title: `${s.kind === 'node-modules' ? 'node_modules' : 'Python 虚拟环境'} 统计未完成，数字只是下界`,
        detail: '构建目录扫描达到时间预算，未覆盖的目录不计入。', paths: [],
      });
    }
  }
}

function aiFindings(ai, add) {
  if (!ai) return;
  const size = b => (b == null ? '大小未知' : formatBytes(b));
  if (ai.oldCount > 0) {
    const total = ai.oldBytes == null ? '大小未知' : `${ai.oldLowerBound ? '至少 ' : '约 '}${size(ai.oldBytes)}`;
    const per = ai.oldRoots.map(r => `${r.tool} ${fmtInt(r.oldCount)} 个（${size(r.oldBytes)}）`).join('；');
    add({
      id: 'ai-old-versions', severity: ai.oldBytes != null && ai.oldBytes >= U.GiB ? 'medium' : 'low',
      category: 'space', section: 'agents',
      title: `AI 工具旧版本 ${fmtInt(ai.oldCount)} 个，${total}`,
      detail: `${per}。当前版本已由 current 链接、启动脚本或运行进程确认；本工具不批量删除；可在 Agent 入口逐根隔离（保留 current 与上一版，可回滚）。处理前还要确认 current 不指向这些目录、没有进程从这些目录运行，并逐个核对工具的版本回退方式。${ai.oldLowerBound ? '部分版本目录未测完，合计是下界。' : ''}`,
      paths: ai.oldRoots.map(r => r.root).filter(Boolean),
    });
  }
  if (ai.pinUnknown.length) {
    add({
      id: 'ai-pin-unknown', severity: 'info', category: 'coverage', section: 'agents',
      title: `${fmtInt(ai.pinUnknown.length)} 个 AI 版本根的当前版本未确认，未判定旧版本`,
      detail: `${ai.pinUnknown.map(r => `${r.tool}（${r.reason || '缺少 pin'}）`).join('；')}。不把「看起来旧」的目录当作可清理项，避免误伤在用版本。`,
      paths: ai.pinUnknown.map(r => r.root).filter(Boolean),
    });
  }
  if (!ai.versionsComplete) {
    add({
      id: 'ai-versions-partial', severity: 'info', category: 'coverage', section: 'agents',
      title: 'AI 版本根检查未完成，不能据此说没有旧版本',
      detail: ai.uncheckedRoots.length
        ? `${ai.uncheckedRoots.map(r => `${r.tool}（${r.pinReason || '未检查'}）`).join('；')}。这些根没有完成检查，旧版本数量是未知，不是 0。`
        : '时间预算耗尽或采集被取消，部分版本根没有检查；已检查的结果仍有效，但不能当作完整盘点。',
      paths: ai.uncheckedRoots.map(r => r.root).filter(Boolean),
    });
  }
  if (ai.staleFiles > 0) {
    const parts = [];
    if (ai.claude && isNum(ai.claude.staleFiles)) parts.push(`Claude ${fmtInt(ai.claude.staleFiles)} 个（保留 ${fmtInt(ai.claude.retentionDays)} 天）`);
    if (ai.codex && isNum(ai.codex.staleFiles)) parts.push(`Codex ${fmtInt(ai.codex.staleFiles)} 个（保留 ${fmtInt(ai.codex.retentionDays)} 天）`);
    const lower = ai.staleLowerBound ? '至少 ' : '';
    add({
      id: 'ai-stale-sessions', severity: ai.staleBytes >= 2 * U.GiB ? 'low' : 'info', category: 'space', section: 'agents',
      title: `AI 会话文件超龄 ${lower}${fmtInt(ai.staleFiles)} 个，${formatBytes(ai.staleBytes, ai.staleLowerBound)}`,
      detail: `${parts.join('；')}。只按文件 mtime 与大小统计，未读 JSONL/SQLite 正文；超龄不等于可删，会话可能仍被工具引用或用于恢复。${ai.staleLowerBound ? '部分会话目录有拒绝访问或统计未完成，数字只是下界。' : ''}`,
      paths: [ai.claude && ai.claude.root, ai.codex && ai.codex.root].filter(Boolean),
    });
  }
  if (!ai.sessionsComplete) {
    add({
      id: 'ai-sessions-partial', severity: 'info', category: 'coverage', section: 'agents',
      title: 'AI 会话统计未完成，文件数与大小只是下界',
      detail: '会话目录达到条目/目录上限、存在无法读取的项、opencode 数据库状态未知，或会话统计没有执行；未覆盖的项没有计入，不能把当前数字当成完整总量。',
      paths: [],
    });
  }
}

function procFindings(p, th, add) {
  if (!p) return;
  for (const g of p.large) {
    add({
      id: `process-group-large-${g.id}`, severity: 'info', category: 'process', section: 'processes',
      title: `${g.name} 私有提交内存约 ${fmtMiB(g.privateBytes)}（${fmtInt(g.processCount)} 个进程）`,
      detail: `超过提示阈值 ${fmtInt(th.processGroupWarnMiB)} MiB。进程数不是会话数，工作集可能包含共享页；没有证据支持一键结束所有 node.exe/python.exe，优先在应用内正常结束任务。`,
      paths: arr(g.exeSamples).slice(0, 3),
    });
  }
  if (p.tasksDisabled.length) {
    let detail = `${p.tasksDisabled.join('、')}。到点不会运行。这不是删除许可，本工具也不改计划任务。`;
    if (p.tasksDisabledProtected.length) detail += `其中 ${p.tasksDisabledProtected.join('、')} 属于勿动清单，即使已禁用也不要删除。`;
    add({
      id: 'tasks-disabled', severity: 'info', category: 'process', section: 'processes',
      title: `${fmtInt(p.tasksDisabled.length)} 个计划任务已禁用`,
      detail, paths: [],
    });
  }
  if (p.startupDisabled.length) {
    add({
      id: 'startup-disabled', severity: 'info', category: 'process', section: 'processes',
      title: `${fmtInt(p.startupDisabled.length)} 个启动项已在任务管理器中禁用`,
      detail: `${p.startupDisabled.join('、')}。登记还在，登录时不会启动。这不是删除许可，本工具也不改这些注册表值。`,
      paths: [],
    });
  }
  if (p.hits.length) {
    const byReason = new Map();
    for (const h of p.hits) {
      const k = h.reason || '勿动清单';
      if (!byReason.has(k)) byReason.set(k, []);
      byReason.get(k).push(h.name);
    }
    add({
      id: 'protected-items', severity: 'info', category: 'environment', section: 'processes',
      title: `${p.hits.length} 个启动项、任务、服务或进程属于勿动范围`,
      detail: `${[...byReason].map(([k, v]) => `${k}：${uniq(v).join('、')}`).join('；')}。代理、远控、Hyper-V/WSL、沙箱与业务任务不属于清理对象。`,
      paths: [],
    });
  }
}

module.exports = { spaceFindings, aiFindings, procFindings };
