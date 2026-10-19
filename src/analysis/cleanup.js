'use strict';
const U = require('./pure');
const KI = require('../rules/knownItems');
const { BUILD_KIND_LABEL, TARGET_ACTION } = require('./constants.js');
const { basename, fmtGiB, fmtInt, isNum, measureState, objs, uniq } = require('./lib.js');

// ---------- 清理分级 ----------

function emptyCleanup(unknown = false) {
  const total = unknown ? null : 0;
  return {
    tiers: [
      { tier: 'A', title: 'A 级：可先申请批准', items: [], totalBytes: total, lowerBound: !!unknown, unknownItems: 0 },
      { tier: 'B', title: 'B 级：需项目级确认后处理', items: [], totalBytes: total, lowerBound: !!unknown, unknownItems: 0 },
      { tier: 'C', title: 'C 级：默认不动', items: [], totalBytes: total, lowerBound: !!unknown, unknownItems: 0 },
    ],
    notAdded: [],
  };
}

// 把一项计入分级合计：未知项不加数字但让合计变成下界；全部未知时合计为 null（未知，不是 0）
function countInto(tier, ms) {
  if (ms.known && ms.bytes != null) {
    tier.totalBytes += ms.bytes;
    tier.knownItems = (tier.knownItems || 0) + 1;
    if (ms.lowerBound) tier.lowerBound = true;
  } else {
    tier.unknownItems += 1;
  }
}
function finishTier(tier) {
  if (tier.unknownItems && !tier.knownItems) tier.totalBytes = null;
  // 契约：有下界项或未知项时 lowerBound=true；全部未知时同时成立。
  if (tier.unknownItems) tier.lowerBound = true;
  delete tier.knownItems;
  return tier;
}

function sizeText(ms) {
  if (!ms.known) return '大小未知';
  return ms.lowerBound ? `至少 ${fmtGiB(ms.bytes)}` : fmtGiB(ms.bytes);
}

// 不相加的原因：未完成扫描、无权限、硬链接、年龄、口径未确认。
function reasonsFor(u, ms) {
  const why = [];
  if (!ms.known) why.push(u.denied > 0 ? '当前权限无法读取，不能记成 0' : '扫描未完成，不能记成 0');
  else if (u.complete === false) why.push(`扫描未完成${u.truncatedReason === 'time-budget' ? '（达到时间预算）' : ''}，只是下界`);
  else if (u.denied > 0) why.push(`${u.denied} 处访问失败，只是下界`);
  if (isNum(u.logicalBytes) && isNum(u.allocatedBytes) && u.allocatedBytes > 0 && u.logicalBytes > u.allocatedBytes * 1.2) {
    why.push(`逻辑大小约 ${fmtGiB(u.logicalBytes)}，存在硬链接复用`);
  }
  if (isNum(u.externalHardlinkBytes) && u.externalHardlinkBytes > 0) {
    why.push(`约 ${fmtGiB(u.externalHardlinkBytes)} 存在目录外硬链接引用，清理不能回收全部`);
  }
  if (u.category === 'temp') {
    why.push(isNum(u.oldBytes) && u.oldBytes > 0
      ? `其中约 ${fmtGiB(u.oldBytes)} 修改时间超过 ${u.oldDays || 30} 天，但年龄不是删除许可`
      : '年龄不是删除许可');
  }
  if (u.category === 'runtime') why.push('包含当前运行时及旧／临时目录，口径未确认，不能整体删除');
  if (u.category === 'wsl') why.push('WSL 虚拟磁盘与发行版数据，不是普通缓存');
  if (u.id === 'npm-npx') why.push('不宜与内容缓存一起盲删');
  // 旧巡检里的 manager 文案可能是旧口径（例如 npm cache clean 曾宣称不含 _npx）；
  // 具体命令以动作计划现场展示为准，这里不复制历史快照里的说明。
  if (TARGET_ACTION[u.id] && u.tier === 'B') why.push('只用原管理器命令处理，按实际占用复核');
  return why;
}

/** 已知大资产的目录上下文：环境变量之外，把注册表登记的发行版目录与配置里声明为 WSL 的目标一起喂进去。 */
function knownItemContext(facts) {
  const wsl = facts && facts.dev && facts.dev.wsl;
  const distros = Array.isArray(wsl && wsl.distros) ? wsl.distros.map(d => d && d.basePath) : [];
  const targets = facts && facts.space && Array.isArray(facts.space.targets)
    ? facts.space.targets.filter(t => t && t.category === 'wsl').map(t => t.path) : [];
  return KI.context(process.env, { wslDataPaths: [...distros, ...targets].filter(Boolean) });
}

function buildCleanup(facts, cfg) {
  // 空间区块缺失时，分级合计是未知而不是 0；只有确实扫描过、没有候选才是 0。
  const out = emptyCleanup(!facts.space);
  const [A, B, C] = out.tiers;
  const sp = facts.space;
  const g = facts.git;
  const ki = knownItemContext(facts);
  const bucket = { build: [], codex: [], ai: [], targetsB: [], nodeModules: [] };

  if (sp) {
    for (const t of sp.targets) {
      if (t.exists === false) continue;
      const tier = t.tier || 'C';
      if (tier === 'A' || tier === 'B') {
        const parts = objs(t.parts);
        const units = parts.length
          ? parts.map(p => Object.assign({}, p, { category: t.category, manager: t.manager, tier: p.tier || tier }))
          : [t];
        for (const u of units) {
          const ms = measureState(u);
          const actionId = TARGET_ACTION[u.id] || null;
          if (u.tier === 'A') {
            A.items.push({
              id: u.id, name: u.name, path: u.path, bytes: ms.bytes, actionId, lowerBound: !!ms.lowerBound, unknown: !ms.known,
              note: `需批准、占用检查和恢复条件确认，不等于已可回收空间；缓存可重新下载，不等于逐字节恢复${ms.lowerBound ? '；统计只是下界' : ''}`,
            });
            countInto(A, ms);
          } else {
            const why = reasonsFor(u, ms);
            bucket.targetsB.push({ id: u.id, name: u.name, path: u.path, bytes: ms.bytes, actionId, lowerBound: !!ms.lowerBound, unknown: !ms.known, note: why.join('；') || '需项目级确认' });
            out.notAdded.push(`${u.name} ${sizeText(ms)}：${why.join('；') || '需项目级确认'}；未相加`);
          }
        }
      } else {
        const ms = measureState(t);
        const notes = {
          session: '会话、认证与配置：只统计存在性和大小，默认保护',
          temp: '年龄不是删除许可；系统临时文件交给存储感知',
          runtime: '包含当前运行时，不能整体删除',
          wsl: 'WSL 虚拟磁盘，不是普通缓存',
        };
        C.items.push({ id: t.id, name: t.name, path: t.path, bytes: ms.bytes, actionId: null, lowerBound: !!ms.lowerBound, unknown: !ms.known,
          note: (notes[t.category] || '默认不动') + (ms.known ? (ms.lowerBound ? '；统计只是下界' : '') : '；大小未知，不能记成 0') });
        if (t.category !== 'session') out.notAdded.push(`${t.name} ${sizeText(ms)}：${reasonsFor(t, ms).join('；') || '默认不动'}；未相加`);
      }
    }

    for (const b of sp.buildDirs) {
      const ms = measureState(b);
      const eligible = b.trackedFiles === 0 && b.ignored === true;
      const item = {
        id: `build-dir:${b.path}`, name: `${BUILD_KIND_LABEL[b.kind] || '构建目录'} ${basename(b.path)}`,
        path: b.path, bytes: ms.bytes, actionId: eligible ? 'build.quarantine' : null, lowerBound: !!ms.lowerBound, unknown: !ms.known,
        note: eligible
          ? '无已跟踪文件、命中忽略规则；仍需检查文件占用、运行依赖和重建条件'
          : `不满足隔离前置（已跟踪文件 ${isNum(b.trackedFiles) ? b.trackedFiles : '未知'}，忽略规则${b.ignored === true ? '命中' : '未命中或未知'}）`,
      };
      bucket.build.push(item);
      if (eligible) countInto(B, ms);
      else out.notAdded.push(`${b.path} ${sizeText(ms)}：${item.note}；未相加`);
    }

    if (sp.oldCodex.length) {
      bucket.codex.push({
        id: 'codex-old-versions', name: `Codex 独立 CLI 旧版本（${sp.oldCodex.length} 个）`,
        path: sp.cs.root || null, bytes: sp.oldCodexState.unknown ? null : sp.oldCodexBytes, actionId: 'codex.quarantine-old',
        lowerBound: sp.oldCodexState.lowerBound, unknown: sp.oldCodexState.unknown,
        note: '保留当前版与上一版；需确认 current 不指向它们、没有进程从这些目录运行',
      });
      countInto(B, sp.oldCodexState.unknown ? { known: false } : { known: true, bytes: sp.oldCodexBytes, lowerBound: sp.oldCodexState.lowerBound });
    }

    // 3.4：Codex 之外的 AI 版本根也进入 B 级；每个根单独隔离，保留 current 与上一版。
    const ai = facts.ai;
    if (ai) {
      for (const r of ai.oldRoots) {
        if (!r || r.id === 'codex-standalone' || !(Number(r.oldCount) > 0)) continue;
        const ms = { known: isNum(r.oldBytes), bytes: isNum(r.oldBytes) ? r.oldBytes : null, lowerBound: !!r.oldLowerBound };
        bucket.ai.push({
          id: `ai-old:${r.id}`, name: `${r.tool} 旧版本（${fmtInt(r.oldCount)} 个）`, path: r.root || null,
          bytes: ms.bytes, actionId: 'ai.quarantine-old', lowerBound: ms.lowerBound, unknown: !ms.known,
          note: '保留 current 与上一版；需确认没有进程从这些旧版本目录运行',
        });
        countInto(B, ms.known ? ms : { known: false });
      }
    }

    for (const s of sp.buildSummary) {
      const label = s.kind === 'node-modules' ? `${fmtInt(s.count)} 个 node_modules 目录` : `${fmtInt(s.count)} 个 Python 虚拟环境类目录`;
      const incomplete = s.complete === false ? '（扫描未完成，只是下界）' : '';
      out.notAdded.push(`${label}逻辑大小约 ${fmtGiB(s.logicalBytes)}${incomplete}：包含不同项目及部分备份中的副本，不加入承诺释放量`);
      if (s.kind === 'node-modules') {
        bucket.nodeModules.push({ id: 'node-modules', name: label, path: null, bytes: isNum(s.allocatedBytes) ? s.allocatedBytes : null,
          actionId: null, note: '仅限确认不再使用的项目，需项目级确认；无批量动作' });
      }
    }
  }
  B.items.push(...bucket.build, ...bucket.nodeModules, ...bucket.codex, ...bucket.ai, ...bucket.targetsB);

  // C 级其余默认不动项：未提交工作、.git/数据库、模型与业务数据、代理远控沙箱服务。
  const cHead = [];
  const cTail = [];
  if (g) {
    for (const r of g.linkedDirty) {
      cHead.push({ id: `worktree:${r.path}`, name: '有改动的附加 Worktree', path: r.path,
        bytes: isNum(r.allocatedBytes) ? r.allocatedBytes : null, actionId: null,
        note: `已跟踪改动 ${fmtInt(r.trackedChanges)}，未跟踪条目 ${fmtInt(r.untrackedEntries)}` });
    }
    if (g.dirty > 0) {
      cHead.push({ id: 'dirty-repos', name: `${fmtInt(g.dirty)} 个有改动的工作副本`, path: null, bytes: null, actionId: null,
        note: 'Worktree 与未提交代码默认保护，清单见「导出必须保留清单」' });
    }
  }
  cHead.push({ id: 'git-and-databases', name: '.git、数据库及 WAL／SHM', path: null, bytes: null, actionId: null,
    note: '运行中的 SQLite 不能只复制主数据库文件就宣称获得一致备份' });
  const venv = sp ? sp.buildSummary.find(s => s.kind === 'python-venv') : null;
  const dataPaths = classifyProtected(cfg).data.filter(p => !/\\wsl$/i.test(p));
  cHead.push({ id: 'models-business-data', name: '模型、虚拟环境、业务数据、原始素材和交付文件', path: null,
    bytes: null, actionId: null,
    note: [dataPaths.length ? `含保护路径 ${dataPaths.join('、')}` : '', venv ? `虚拟环境逻辑大小约 ${fmtGiB(venv.logicalBytes)}` : '']
      .filter(Boolean).join('；') || '不能归为普通缓存' });
  const hits = facts.proc ? facts.proc.hits : [];
  cTail.push({ id: 'protected-services', name: '代理、远控、沙箱和业务服务', path: null, bytes: null, actionId: null,
    note: hits.length ? uniq(hits.map(h => h.name)).join('、') : '代理、远控、Hyper-V/WSL 及业务任务不属于清理对象' });
  // 会话目录排在最前，其余 C 级目标（Temp/运行时/WSL）放在模型与业务数据之后。
  const sessions = C.items.filter(i => sp && (sp.find(i.id) || {}).category === 'session');
  // WSL 数据不在默认目录时也要留在勿动清单里，只是没有测量值。
  if (!C.items.some(i => sp && (sp.find(i.id) || {}).category === 'wsl')) {
    cTail.unshift({ id: 'wsl-disk', name: 'WSL 虚拟磁盘', path: null, bytes: null, actionId: null,
      note: '本次未在默认目录测到 WSL 数据；无论位置在哪，都不是普通缓存' });
  }
  const others = C.items.filter(i => !sessions.includes(i));
  C.items = [...sessions, ...cHead, ...others, ...cTail];
  // 已知大资产标签：只补"这是什么"，不改 tier、不改 actionId、不参与可清性与删除判定。
  for (const it of [...A.items, ...B.items, ...C.items]) {
    const known = KI.classify(it.path, { context: ki });
    if (known.kind === null) continue;
    it.knownItem = known.kind;
    it.note = KI.noteWith(it.note, known);
  }
  finishTier(A);
  finishTier(B);
  delete C.knownItems;
  return out;
}

// config.protectedPaths 分成：会话配置 / 系统与应用目录 / 其他数据。展开 %VAR% 只读环境变量。
function classifyProtected(cfg) {
  const out = { session: [], system: [], data: [] };
  for (const raw of Array.isArray(cfg.protectedPaths) ? cfg.protectedPaths : []) {
    let p;
    try { p = U.expandPath(String(raw)); } catch { p = String(raw); }
    if (/^[A-Za-z]:\\(Windows|Program Files|Program Files \(x86\)|ProgramData)(\\|$)/i.test(p) || /\\Packages$/i.test(p)) out.system.push(p);
    else if (/\\\.[^\\]+$/.test(p) || /\\\.local\\share\\/i.test(p)) out.session.push(p);
    else out.data.push(p);
  }
  return out;
}

module.exports = { emptyCleanup, countInto, finishTier, sizeText, reasonsFor, knownItemContext, buildCleanup, classifyProtected };
