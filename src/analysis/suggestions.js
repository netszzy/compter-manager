'use strict';
const { PNPM_STORE } = require('./constants.js');
const { aItemText, aTotalText, about, act, cat, fmtGiB, fmtInt, isNum, maxRisk, measureState, objs, str, sumKnown, uniq, volumeOf } = require('./lib.js');
const { preferredInstall, toolFound } = require('./facts.js');
const { installText, removableDup, removeCmdText, shadowedWrapperPaths } = require('./findings/entry.js');

// ---------- 下一步建议 ----------

function versionCenterAction(e) {
  const vc = e && e.tools['version-center'];
  if (!e) return act('launch.version-center', {}, '打开 Agent 版本中心', false, 'Agent 区块本次未采集，无法确认版本中心是否存在');
  return act('launch.version-center', {}, '打开 Agent 版本中心核对入口与版本', !!(vc && vc.installed),
    vc && vc.installed ? null : '本次未发现 Agent 版本中心');
}

function launchToolAction(e, id, actionId, label) {
  const t = e && e.tools[id];
  if (!e) return act(actionId, {}, label, false, 'Agent 区块本次未采集，无法确认是否已安装');
  return act(actionId, {}, label, !!(t && t.installed), t && t.installed ? null : '本次未发现已安装');
}

function npmGlobalIndex(e) {
  let idx = null;
  for (const a of e.cli) {
    for (const r of objs(a.resolutions)) {
      if (r.manager === 'npm' && r.targetExists !== false && isNum(r.pathIndex)) idx = idx == null ? r.pathIndex : Math.min(idx, r.pathIndex);
    }
  }
  if (idx == null) {
    const d = e.pathDirs.find(x => /[\\/]npm$/i.test(str(x.dir)));
    if (d && isNum(d.index)) idx = d.index;
  }
  return idx;
}

/** 磁盘"宽裕"结论的三态口径：未采集、没有卷的容量可用、有卷未参与判定时都不能说成宽裕。
 *  返回 null 才表示"已测卷确实宽裕"；否则返回可直接进文案的缺口说明。 */
function diskComfortCaveat(facts) {
  const d = facts.disk;
  if (!d) return '磁盘状态本次未采集';
  if (!d.vols || !d.vols.length) return '本次没有任何卷的容量口径可用';
  if (d.skipped && d.skipped.length) return `已测卷宽裕，但 ${d.skipped.map(s => `${s.letter}${s.reason}`).join('；')}，这些卷未参与判定`;
  return null;
}

function entrySuggestion(facts, ctx) {
  const e = facts.entry;
  const base = { id: 'entry', letter: 'B', title: '入口治理', order: 1 };
  if (!e) {
    const actions = [versionCenterAction(null)];
    return [Object.assign(base, {
      summary: 'Agent 区块本次未采集，无法判断入口状态。', rationale: '先补采 Agent 区块再决定是否需要入口治理。',
      recommended: false, risk: maxRisk(actions), actions,
    })];
  }
  const actions = [];
  const problems = [];
  const npmIdx = npmGlobalIndex(e);
  for (const b of e.broken) {
    const a = b.agent;
    const cmd = a.command || a.id;
    const brokenRes = objs(a.resolutions).filter(r => r.targetExists === false && r.kind !== 'disabled');
    problems.push(`${a.name} 失效包装器`);
    actions.push(act('entry.quarantine-wrapper', { command: cmd },
      `隔离失效的 ${cmd} 包装器（原地改名为 .disabled-by-compter-manager，可回滚）`,
      brokenRes.length > 0, brokenRes.length ? null : '巡检没有发现目标缺失的包装器文件'));
    const re = b.conf && b.conf.reinstall;
    if (re && re.package) {
      const npmOk = (re.manager || 'npm') === 'npm';
      const ahead = brokenRes.some(r => !isNum(r.pathIndex) || npmIdx == null || r.pathIndex < npmIdx);
      actions.push(act('entry.reinstall', { command: cmd }, `恢复安装 ${a.name}（npm install -g ${re.package}）`, npmOk,
        !npmOk ? '目前只支持经 npm 重新安装'
          : (ahead && brokenRes.length ? '前置：同名失效包装器排在 PATH 前面，须先完成上一步隔离，否则执行时会被阻断' : null)));
    }
  }
  for (const q of e.quarantined) {
    const re = q.conf.reinstall;
    const npmOk = (re.manager || 'npm') === 'npm';
    actions.push(act('entry.reinstall', { command: q.agent.command || q.agent.id },
      `恢复安装 ${q.agent.name}（npm install -g ${re.package}；失效入口已隔离，也可以保持移除）`, npmOk,
      npmOk ? '由你决定：需要这个 CLI 就恢复安装，不需要就保持现状' : '目前只支持经 npm 重新安装'));
  }
  const manual = [];
  const minor = [];
  const dupActions = [];
  for (const m of e.multi) {
    const a = m.agent;
    const pref = preferredInstall(a);
    if (m.major) problems.push(`${a.name} 多套入口`);
    else minor.push(a.name);
    for (const o of objs(a.installs).filter(i => i !== pref)) {
      if (!removableDup(o)) { manual.push(`${a.name} 的 ${installText(o)}`); continue; }
      const ok = a.status === 'ok' && !!o.packageName;
      dupActions.push(act('entry.remove-duplicate', { command: a.command || a.id, manager: o.manager, packageName: o.packageName },
        `移除 ${a.name} 的 ${o.manager} 重复安装 ${o.version || ''}（${removeCmdText(o, o.packageName || '?')}）`.replace(/ （/, '（'),
        ok,
        !o.packageName ? '巡检没有识别出这份安装的包名'
          : a.status !== 'ok' ? '首选入口状态不是正常，先修复首选入口'
            : '前置：执行前会检查快捷方式、版本中心配置和计划任务没有引用这份安装路径'));
    }
  }
  // 被遮蔽的旧入口：原地改名即可让 PATH 上只剩首选入口，包文件不动、可回滚，属于入口治理的安全动作
  const keepShadowed = objs(ctx.cfg && ctx.cfg.entryPolicy && ctx.cfg.entryPolicy.keepShadowed);
  for (const a of e.cli) {
    // 只在采集层确实报告了多份安装或遮蔽时才给动作，「入口无问题」时不凭解析细节另起动作
    if (!objs(a.issues).some(i => i.code === 'shadowed' || i.code === 'multiple-installs')) continue;
    const paths = shadowedWrapperPaths(a);
    if (!paths.length) continue;
    if (keepShadowed.some(x => str(x.command).toLowerCase() === str(a.command || a.id).toLowerCase())) continue;
    const cmd = a.command || a.id;
    actions.push(act('entry.quarantine-shadowed', { command: cmd },
      `隔离 ${a.name} 被遮蔽的旧入口（${paths.length} 个包装器原地改名，包文件不动，可回滚）`, true,
      '前置：执行前会检查快捷方式、版本中心配置和计划任务没有引用这些包装器'));
  }
  for (const c of e.mismatches) problems.push(`${c.command || c.id} 命令指向 ${c.resolvesTo || '其他程序'}`);
  // 同一 Agent 已按多套入口报告时，被遮蔽的旧入口不再重复列出。
  const multiIds = new Set(e.multi.map(m => m.agent.id));
  for (const o of e.other.filter(x => x.code === 'shadowed' && !multiIds.has(x.agent.id))) problems.push(`${o.agent.name} 入口被遮蔽`);
  // 只有「不在 PATH 前列 / 同版本」的旧安装时不影响当前使用，不据此推荐入口治理。
  const major = problems.length > 0;
  if (minor.length) problems.push(`${minor.join('、')} 另有多份安装`);
  actions.push(versionCenterAction(e));
  const disabledNames = e.disabled.map(d => d.agent.name);
  const has = problems.length > 0;
  const steps = [];
  if (e.broken.length) steps.push('先隔离失效包装器，再由你决定恢复安装还是保持移除');
  if (e.multi.length) steps.push('重复安装先核对快捷方式与启动配置的引用再处理');
  if (dupActions.length) steps.push('重复安装的卸载动作单列在「移除重复安装」，不随本项推荐');
  if (manual.length) steps.push(cat(manual.join('、'), '与首选入口同在 npm 默认目录或来源不明，本工具不提供移除动作，需人工核对'));
  if (disabledNames.length) steps.push(`${disabledNames.join('、')} 的停用包装器只需厘清`);
  steps.push('处理完回 Agent 版本中心核对实际版本');
  const summary = has
    ? `发现 ${problems.join('、')}。${steps.join('；')}。`
    : `本次未发现失效入口或重复安装，入口无需处理${disabledNames.length ? `（${disabledNames.join('、')} 的停用包装器只需厘清）` : ''}。`;
  const confirmed = [...e.broken.map(b => `${b.agent.name} 失效`), ...e.multi.filter(m => m.major).map(m => `${m.agent.name} 多入口`)];
  const diskCaveat = diskComfortCaveat(facts);
  const rationale = major
    ? `${confirmed.length ? confirmed.join('、') + '是已经确认的问题；' : ''}入口治理不触碰缓存、会话和项目数据；隔离失效包装器是原地改名，可回滚。${ctx.pressure || ctx.lowElsewhere.length
      ? '磁盘虽有压力，仍建议把入口治理与缓存清理分开执行。'
      : (diskCaveat
        ? `${diskCaveat}，不能据此说磁盘宽裕；在口径补全前也没必要为几十 GiB 冒险触碰正在使用的环境。`
        : '磁盘目前足够宽裕，没必要为了几十 GiB 冒险触碰正在使用的环境。')}`
    : has
      ? '只有不在 PATH 前列或版本相同的旧安装，不影响当前使用；需要时先核对快捷方式与启动配置的引用再处理。'
      : '没有入口问题时无需治理；需要时用版本中心核对版本即可。';
  const entry = Object.assign(base, { summary, rationale, recommended: major, risk: maxRisk(actions), actions });
  if (!dupActions.length) return [entry];
  const dup = {
    id: 'entry-dup', letter: 'B', title: '移除重复安装（暂缓，逐项核对）', order: 3.5,
    summary: `共 ${dupActions.length} 份非首选的重复安装可由包管理器移除。先在版本中心核对实际使用的是哪一份，再逐项决定。`,
    rationale: '重复安装属于入口与用途需要厘清，不是自动卸载依据。卸载后只能重装原版本来回滚（需联网，不是原地恢复），所以不随入口治理一起推荐。',
    recommended: false, risk: maxRisk(dupActions), actions: dupActions,
  };
  return [entry, dup];
}

function buildSuggestions(facts, cleanup, scan, cfg) {
  const e = facts.entry;
  const g = facts.git;
  const sp = facts.space;
  const [A] = cleanup.tiers;
  const aVolumes = uniq(A.items.map(i => volumeOf(i.path)));
  const pressureVols = facts.disk ? facts.disk.low.filter(v => !aVolumes.length || aVolumes.includes(v.letter)) : [];
  // 空间偏低、但第一轮缓存不在其上的卷：清缓存缓解不了，不能据此推荐清理，也不能说「磁盘宽裕」。
  const lowElsewhere = facts.disk ? facts.disk.low.filter(v => !pressureVols.includes(v)).map(v => v.letter) : [];
  const ctx = { pressure: pressureVols.length > 0, lowElsewhere, cfg };
  const list = [];

  list.push(...entrySuggestion(facts, ctx));

  {
    const actions = [act('export.protect-list', { scanId: scan && scan.id ? scan.id : null }, '导出必须保留清单（有改动的仓库、Worktree、会话目录）',
      !!(scan && scan.id), scan && scan.id ? null : '巡检缺少编号')];
    list.push({
      id: 'protect', letter: null, title: '保护未提交工作', order: 2,
      summary: g
        ? `导出 ${fmtInt(g.dirty)} 个有改动的工作副本${g.linkedDirtyCount ? `（含 ${fmtInt(g.linkedDirtyCount)} 个附加 Worktree）` : ''}、会话目录等必须保留项清单。`
        : 'Git 区块本次未采集；仍可导出会话目录等保留项清单，有改动的仓库需补采后再确认。',
      rationale: '最需要防范的是误删工作成果；清单供后续任何清理、迁移或交接时对照，导出只写本工具的 reports 目录。',
      recommended: true, risk: maxRisk(actions), actions,
    });
  }

  {
    const actions = [
      versionCenterAction(e),
      launchToolAction(e, 'orcaterm', 'launch.orcaterm', '打开 OrcaTerm 整理多个 CLI 终端'),
      launchToolAction(e, 'procexp', 'launch.procexp', '以普通权限打开 Process Explorer'),
      act('open.storage-sense', {}, '打开存储感知设置（只管系统临时文件）', true),
    ];
    const names = e ? Object.values(e.tools).filter(t => t.installed && !['wiztree', 'pane'].includes(t.id)).map(t => t.name || t.id) : [];
    list.push({
      id: 'reuse', letter: null, title: '复用现有工具', order: 3,
      summary: names.length
        ? `本机已有 ${names.join('、')}；用版本中心核对版本与入口，用终端工具整理多个 CLI，用 Process Explorer 诊断进程与占用，Windows 临时文件交给存储感知。`
        : '本次没有确认到已安装的管理工具；存储感知仍可用于系统临时文件。',
      rationale: '现有工具已经能覆盖大半需求，没有必要先叠加另一套统一管理器；桌面应用继续用原快捷方式启动。',
      recommended: names.length > 0, risk: maxRisk(actions), actions,
    });
  }

  {
    const actions = [];
    const g = facts.git;
    for (const m of g ? objs(g.invalid) : []) {
      if (/worktree list/.test(str(m.reason))) continue;
      actions.push(act('git.quarantine-marker', { path: m.path }, `隔离 ${m.path} 下无效的 .git 标记（原地改名，内容不变，可回滚）`, true,
        '前置：执行前复核 Git 仍不认、上层目录没有 .git、没有进程占用'));
    }
    const u = facts.userPath;
    if (u && (u.missing.length || u.dup.length)) {
      actions.push(act('path.user-clean', {}, `清理用户级 PATH（${u.missing.length} 个失效、${u.dup.length} 个重复；先导出备份，可写回）`, true,
        '由你决定：改注册表中的用户环境变量，必须单独确认'));
    }
    const parts = [];
    if (actions.some(a => a.actionId === 'git.quarantine-marker')) parts.push(`${actions.filter(a => a.actionId === 'git.quarantine-marker').length} 处 Git 不认的 .git 标记可原地改名隔离`);
    if (actions.some(a => a.actionId === 'path.user-clean')) parts.push('用户级 PATH 有失效或重复条目');
    const missingSources = [!g ? 'Git' : null, !u ? '用户级 PATH' : null].filter(Boolean);
    list.push({
      id: 'repair', letter: 'B', title: '可回滚的修复', order: 3.6,
      summary: parts.length ? `${parts.join('；')}。`
        : missingSources.length ? `${missingSources.join('、')} 本次未采集，无法判断是否有可修复项。`
          : '本次没有发现需要修复的无效 .git 标记或用户级 PATH 条目。',
      rationale: '隔离 .git 标记是同目录改名、内容不变，属于标准级自动修复；清理用户级 PATH 改的是注册表，先导出备份、可写回，但必须单独确认。',
      recommended: false, risk: maxRisk(actions), actions,
    });
  }

  {
    // npm 的 manager 命令删除整个缓存根（含 _npx），目标与大小按 target 级展示，而不是只报 _cacache。
    const npmTarget = sp && sp.find('npm-cache');
    const npmMs = measureState(npmTarget);
    const pipItem = A.items.find(i => i.actionId === 'cache.pip-purge');
    const noSpace = sp ? null : '缓存与空间区块本次未采集';
    const npmFound = toolFound(facts, 'npm');
    const pyFound = toolFound(facts, 'python');
    const actions = [
      act('cache.npm-clean', {}, `清理 npm 缓存（_cacache 与 _npx）${npmTarget && npmMs.bytes != null ? `（${about(npmMs.bytes, npmMs.lowerBound)}）` : ''}`,
        !noSpace && !!npmTarget && npmMs.bytes > 0 && npmFound !== false,
        noSpace || (!npmTarget ? '巡检没有发现 npm 缓存' : npmMs.bytes > 0 ? (npmFound === false ? '未找到 npm' : null) : '缓存为空或大小未知')),
      act('cache.pip-purge', {}, `清理 pip 缓存${pipItem && pipItem.bytes != null ? `（${about(pipItem.bytes, sp && sp.lower(pipItem.id))}）` : ''}`,
        !noSpace && !!pipItem && pipItem.bytes > 0 && pyFound !== false,
        noSpace || (!pipItem ? '巡检没有发现 pip 缓存' : pipItem.bytes > 0 ? (pyFound === false ? '未找到主 Python' : null) : '缓存为空或大小未知')),
    ];
    const rationale = ctx.pressure
      ? `${pressureVols.map(v => v.letter).join('、')} 空间偏低，第一轮缓存清理的收益最明确；每批单独确认，清理后可能需要重新下载。`
      : ctx.lowElsewhere.length
        ? `${ctx.lowElsewhere.join('、')} 空间偏低，但第一轮缓存候选不在这些盘上，清理它们缓解不了；应先按实际分配口径定位该盘的大目录。需要时再单独批准。`
        : diskComfortCaveat(facts)
          ? `${diskComfortCaveat(facts)}，无法确认没有空间压力；需要时再单独批准，清理后可能需要重新下载。`
          : '磁盘宽裕，不必为几十 GiB 冒险；需要时再单独批准，清理后可能需要重新下载，影响离线使用和恢复速度。';
    list.push({
      id: 'cache-a', letter: 'A', title: '第一轮缓存清理', order: 4,
      summary: A.items.length
        ? `${A.items.map(i => aItemText(sp, i)).join(' + ')}，${aTotalText(sp, A).replace(/^(约|至少)/, '合计$1')}；仍需批准、占用检查和恢复条件确认，不等于已可回收空间。`
        : (noSpace ? '缓存与空间区块本次未采集，无法给出第一轮候选。' : '本次没有发现第一轮缓存候选。'),
      rationale, recommended: ctx.pressure && A.items.length > 0, risk: maxRisk(actions), actions,
    });
  }

  {
    const actions = [];
    const noSpace = sp ? null : '缓存与空间区块本次未采集';
    if (sp) {
      for (const b of sp.buildDirs) {
        const ok = b.trackedFiles === 0 && b.ignored === true;
        const ms = measureState(b);
        const size = ms.known ? `${ms.lowerBound ? '至少 ' : '约 '}${fmtGiB(ms.bytes)}` : '大小未知';
        actions.push(act('build.quarantine', { path: b.path }, `隔离构建目录 ${b.path}（${size}，移到同卷、仓库外的 .cm-quarantine，不释放空间）`, ok,
          ok ? null : '有已跟踪文件或未命中忽略规则，不满足隔离前置'));
      }
    }
    const codexSize = sp && sp.oldCodex.length
      ? (sp.oldCodexState.unknown || sp.oldCodexBytes == null ? '大小未知' : `${sp.oldCodexState.lowerBound ? '至少 ' : '约 '}${fmtGiB(sp.oldCodexBytes)}`)
      : null;
    actions.push(act('codex.quarantine-old', {},
      sp && sp.oldCodex.length ? `隔离 ${sp.oldCodex.length} 个旧 Codex 独立版（${codexSize}，保留当前版与上一版）` : '隔离旧 Codex 独立版',
      !!(sp && sp.oldCodex.length), noSpace || (sp.oldCodex.length ? null : '没有可隔离的旧版本（保留当前版与上一版）')));
    // 3.4：Codex 之外的 AI 版本根，每个根单独隔离；没有确认 current/pin 的根不会出现在这里。
    const aiOld = facts.ai ? facts.ai.oldRoots.filter(r => r && r.id !== 'codex-standalone') : [];
    for (const r of aiOld) {
      actions.push(act('ai.quarantine-old', { rootId: r.id },
        `隔离 ${r.tool} 旧版本（${fmtInt(r.oldCount)} 个，${r.oldBytes == null ? '大小未知' : `${r.oldLowerBound ? '至少 ' : '约 '}${fmtGiB(r.oldBytes)}`}，保留 current 与上一版）`,
        true));
    }
    const uv = sp && sp.find('uv-cache');
    const uvFound = toolFound(facts, 'uv');
    actions.push(act('cache.uv-prune', {}, '运行 uv cache prune（只清理未引用缓存）',
      !!(uv && uv.exists !== false) && uvFound !== false,
      noSpace || (!uv || uv.exists === false ? '巡检没有发现 uv 缓存' : uvFound === false ? '未找到 uv' : '收益不相加：存在目录外硬链接引用时不能回收全部')));
    const go = sp && sp.find('go-build-cache');
    const goFound = toolFound(facts, 'go');
    const goMs = measureState(go);
    actions.push(act('cache.go-clean', {}, '运行 go clean -cache（只清构建缓存，不动模块缓存）',
      !!(go && go.exists !== false) && goFound !== false,
      noSpace || (!go || go.exists === false ? '巡检没有发现 Go 构建缓存' : goFound === false ? '未找到 go'
        : goMs.lowerBound || !goMs.known ? '扫描未完成，收益只是下界' : null)));
    const pnpmFound = toolFound(facts, 'pnpm');
    for (const id of ['pnpm-store-c', 'pnpm-store-e']) {
      const t = sp && sp.find(id);
      const ms = measureState(t);
      actions.push(act('cache.pnpm-prune', { store: PNPM_STORE[id] }, `运行 pnpm store prune（${t ? t.name : id}）`,
        !!(t && t.exists !== false) && pnpmFound !== false,
        noSpace || (!t || t.exists === false ? '巡检没有发现该 store' : pnpmFound === false ? '未找到 pnpm'
          : ms.lowerBound || !ms.known ? '扫描未完成，收益只是下界' : null)));
    }
    const B = cleanup.tiers[1];
    // 同一句话里只用一个口径：计数与求和都限于"满足隔离前置"的子集，其余单独说明。
    const eligible = sp ? sp.buildDirs.filter(b => b.trackedFiles === 0 && b.ignored === true) : [];
    const elStates = eligible.map(b => measureState(b));
    const elKnown = elStates.filter(s => s.known);
    const bd = sumKnown(elStates.map(s => s.bytes));
    const bdLower = elKnown.length < elStates.length || elKnown.some(s => s.lowerBound);
    const bdText = !sp || !sp.buildDirs.length ? '没有发现的构建目录'
      : !eligible.length ? `${sp.buildDirs.length} 个构建目录都不满足隔离前置，无可计入项`
        : `${eligible.length} 个满足隔离前置的构建目录${elKnown.length ? about(bd, bdLower) : '大小未知'}（共扫描 ${sp.buildDirs.length} 个，其余不满足前置未计入）`;
    const aiBytes = sumKnown(aiOld.map(r => r.oldBytes));
    const aiLower = aiOld.some(r => r.oldLowerBound) || aiOld.some(r => !isNum(r.oldBytes));
    const aiText = aiOld.length ? ` + ${aiOld.length} 个 AI 版本根的旧版本（${aiOld.some(r => isNum(r.oldBytes)) ? about(aiBytes, aiLower) : '大小未知'}）` : '';
    list.push({
      id: 'cache-b', letter: null, title: '第二轮条件性候选', order: 5,
      summary: sp
        ? `${bdText}${sp.oldCodex.length ? ` + 旧 Codex 独立版${sp.oldCodexState.unknown ? '大小未知' : about(sp.oldCodexBytes, sp.oldCodexState.lowerBound)}` : ''}${aiText}，合计${about(B.totalBytes, B.lowerBound)}；uv、pnpm、Go 只走原命令，收益不相加。`
        : '缓存与空间区块本次未采集，无法给出第二轮候选。',
      rationale: '命中忽略规则不等于可以立即删除；构建目录隔离是移到同卷、仓库外的 .cm-quarantine（瞬时、可回滚，不会在仓库里留下未跟踪内容），不释放空间，观察无影响后才能经单独的永久删除动作释放；Next.js 的 .next 可能被运行中的服务读取，只能逐项确认。AI 旧版本只隔离旧目录，保留 current 与上一版；没有确认 current/pin 的版本根不会出现在这里。uv、pnpm、Go 存在硬链接引用或未完成扫描，不能承诺回收量。',
      recommended: false, risk: maxRisk(actions), actions,
    });
  }

  {
    const wiz = e && e.tools.wiztree;
    const pe = e && e.tools.procexp;
    const unknown = e ? null : 'Agent 区块本次未采集，无法确认是否已安装';
    const actions = [
      wiz && wiz.installed
        ? act('launch.wiztree', {}, '打开 WizTree（按 Allocated 排序，只看不删）', true)
        : act('tools.install-wiztree', {}, '安装 WizTree（winget：AntibodySoftware.WizTree）', !!e, unknown),
      pe && pe.installed
        ? act('launch.procexp', {}, '以普通权限打开 Process Explorer', true)
        : act('tools.install-procexp', {}, '安装 Process Explorer（winget：Microsoft.Sysinternals.ProcessExplorer）', !!e, unknown),
    ];
    const state = (t, name) => (!e ? `${name} 安装情况未知` : t && t.installed ? `${name} 已安装` : `${name} 未安装`);
    list.push({
      id: 'tools', letter: 'C', title: '补充诊断工具', order: 6,
      summary: `${state(wiz, 'WizTree')}；${state(pe, 'Process Explorer')}${pe && pe.installed ? '，可直接用于进程与占用诊断' : ''}。`,
      rationale: 'WizTree 适合磁盘可视化盘点（只看不删），Process Explorer 适合进程与句柄诊断，不当「加速器」；安装需单独批准。',
      recommended: false, risk: maxRisk(actions), actions,
    });
  }

  {
    const paneCfg = objs(cfg.managementTools).find(t => t.id === 'pane');
    const url = paneCfg && (paneCfg.release || paneCfg.doc) || null;
    const pane = e && e.tools.pane;
    const actions = [
      act('pane.trial-checklist', {}, '生成 Pane 安全试点清单', true),
      act('open.url', { url }, '打开 Pane 发布页', !!url, url ? null : '配置里没有 Pane 发布页地址'),
    ];
    list.push({
      id: 'pane', letter: 'D', title: 'Pane 无敏感数据试点', order: 7,
      summary: !e
        ? 'Agent 区块本次未采集，Pane 安装情况未知；试点前先补采 Agent 入口。'
        : pane && pane.installed
          ? 'Pane 已安装：先按试点清单核查边界，不直接接管正式项目。'
          : 'Pane 未安装，不必立即安装；如需跨 Agent Worktree 编排，只在无密钥、无真实业务数据的测试仓库试点。',
      rationale: 'README 描述了自动复制项目密钥文件、跨机器访问、删除会话时清理 Worktree 等行为，需先验证边界；通过后再讨论少量正式项目迁入。',
      recommended: false, risk: maxRisk(actions), actions,
    });
  }
  list.sort((x, y) => x.order - y.order);
  return { list, ctx };
}

module.exports = { versionCenterAction, launchToolAction, npmGlobalIndex, diskComfortCaveat, entrySuggestion, buildSuggestions };
