'use strict';
const { BUILD_KIND_LABEL, CACHE_NOT_BACKUP, CHAPTERS, cleanupItem, code, fmtGiB, fmtInt, gib, isNum, itemLower, mdText, measureState, notCollected, objs, sectionBanner, sectionInfo, sizeAuto, str, strs, sumPhrase, table, totalPhrase } = require('../util.js');

// ---------- 六、缓存、日志及可释放空间 ----------

function sizeCell(m) {
  if (m && m.exists === false) return '不存在';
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
  out.push(...table(['目录', '类型', '实际占用 GiB', 'Git 检查'], bds.map(b => {
    const ms = measureState(b);
    const size = b.exists === false ? '不存在' : ms.known ? `${ms.lowerBound ? '至少 ' : ''}${gib(ms.bytes)}` : ms.label;
    return [
    code(b.path), BUILD_KIND_LABEL[b.kind] || b.kind || '构建目录', size,
    [b.trackedFiles === 0 ? '无已跟踪文件' : `已跟踪文件 ${isNum(b.trackedFiles) ? b.trackedFiles : '未知'}`,
      b.ignored === true ? '命中忽略规则' : b.ignored === false ? '未命中忽略规则' : '忽略规则未知'].join('，'),
    ];
  }), [2]), '');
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
  if (!cs || typeof cs !== 'object') out.push('本次未采集或未确认 Codex 独立 CLI 的版本目录（不代表没有旧版本）。', '');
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

  const dol = sp.deliveryOptimization;
  out.push('### 6. 传递优化文件（只读）', '');
  if (!dol) out.push('本次没有采集传递优化文件（旧巡检或空间区块未执行）。', '');
  else if (!dol.ok) out.push(`传递优化文件大小未知（${mdText(dol.error || '查询失败')}）；这不是 0。本工具不提供删除入口。`, '');
  else {
    const pinned = objs(dol.files).filter(f => f.isPinned).length;
    out.push(`已只读枚举 ${fmtInt(dol.count)} 个文件，FileSize 合计 ${dol.totalBytes == null ? '未知' : `${fmtGiB(dol.totalBytes)} GiB`}${pinned ? `，其中 ${pinned} 个固定保留` : ''}。只查 **MSFT_DeliveryOptimizationFile** 的元数据，不删除、不改服务状态；**5.0 不提供删除动作**。`, '');
  }

  out.push('### 7. 收益分层', '');
  if (!a) out.push('分析层本次不可用，无法给出收益分层。', '');
  else {
    const [A, B] = objs(a.cleanup.tiers);
    const aText = objs(A && A.items).map(i => `${i.name} ${i.bytes == null ? '未知' : `${itemLower(scan, i) ? '至少 ' : ''}${gib(i.bytes)} GiB`}`).join(' + ');
    // B 级只把计入合计的部分写进括号：构建目录合成一项，旧 Codex 与 AI 旧版本各一项。
    const bItems = objs(B && B.items);
    const builds = bItems.filter(i => i.actionId === 'build.quarantine');
    const bParts = [];
    if (builds.length) {
      const known = builds.filter(i => isNum(i.bytes));
      const bytes = known.reduce((s2, i) => s2 + i.bytes, 0);
      bParts.push(known.length
        ? `${builds.length} 个构建目录 ${builds.some(i => itemLower(scan, i)) || known.length < builds.length ? '至少 ' : ''}${gib(bytes)} GiB${known.length < builds.length ? `（另有 ${builds.length - known.length} 个大小未知）` : ''}`
        : `${builds.length} 个构建目录大小未知`);
    }
    for (const i of bItems.filter(x => x.actionId === 'codex.quarantine-old' || x.actionId === 'ai.quarantine-old')) {
      bParts.push(`${i.name} ${i.bytes == null ? '未知' : `${itemLower(scan, i) ? '至少 ' : ''}${gib(i.bytes)} GiB`}`);
    }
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
    out.push(`${CACHE_NOT_BACKUP}。`, '');
  }
  return out;
}

module.exports = { sizeCell, chSpace };
