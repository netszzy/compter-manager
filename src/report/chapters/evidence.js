'use strict';
const AN = require('../../analysis');
const { CHAPTERS, STATUS_LABEL, fmtNum, isFixRescan, isNum, mdText, notCollected, objs, sectionInfo, str, strs, uniq } = require('../util.js');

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

module.exports = { chEvidence };
