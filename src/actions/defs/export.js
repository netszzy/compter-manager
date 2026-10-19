'use strict';
// 动作定义：export 族（Phase 3 自 catalog.js 按族迁出，正文未改）。
const { def } = require('../registry');
const { H, OK, R, body, fsCmd, path, readRunFile, renderReportPair, reportPath, scanIdParam, target, verifyFiles, writeReport } = require('../_shared');
def({
  id: 'export.report', title: '导出巡检报告与交接说明', suggestion: 'protect',
  paramsSpec: { scanId: '巡检 id（YYYYMMDD-HHmmss）' },
  normalize: scanIdParam,
  instances: scan => (scan && scan.id ? [{ scanId: scan.id }] : []),
  available: () => OK,
  async plan(env, params) {
    const scan = await env.loadScan(params.scanId);
    const pair = scan ? await renderReportPair(scan, env) : null;
    const fallback = !pair && scan ? await readRunFile(params.scanId, 'report.md') : null;
    const files = [reportPath(env, `${params.scanId}-report.md`), reportPath(env, `${params.scanId}-evidence.md`),
      reportPath(env, `${params.scanId}-handoff.md`), reportPath(env, `${params.scanId}-handoff.json`)];
    return body({
      summary: `把巡检 ${params.scanId} 的摘要、证据、交接说明与交接 JSON 写到 reports/`,
      targets: [target('报告摘要', files[0]), target('证据附录', files[1]), target('交接说明', files[2]), target('交接 JSON', files[3])],
      commands: files.map(f => fsCmd(`写入 ${f}`)),
      keep: ['只写 reports/ 目录；同名文件会被新内容覆盖'],
      impact: ['报告是巡检时的快照，不代表当前状态'],
      prechecks: [
        H.pc('巡检记录存在', !!scan, scan ? `runs/${params.scanId}/scan.json` : '找不到这次巡检'),
        H.pc('报告内容可用', !!(pair || fallback), pair ? `由 ${pair.source} 生成` : (fallback ? '使用巡检目录中已生成的报告文件' : '报告模块不可用，且巡检目录中没有已生成的报告')),
      ],
      facts: { files },
    });
  },
  async execute(env, plan, io) {
    const scanId = plan.facts.files[0].match(/(\d{8}-\d{6})-report\.md$/)[1];
    const scan = await env.loadScan(scanId);
    const pair = await renderReportPair(scan, env) || {
      report: await readRunFile(scanId, 'report.md'),
      evidence: (await readRunFile(scanId, 'evidence.md')) || (await readRunFile(scanId, 'report.md')),
      handoff: (await readRunFile(scanId, 'handoff.md')) || '（本次巡检没有生成交接说明）\n',
      handoffJson: (await readRunFile(scanId, 'handoff.json')) || JSON.stringify({ schema: 1, scanId, error: '没有生成交接 JSON' }, null, 2) + '\n',
    };
    if (!pair.report) return { ok: false, summary: '报告内容不可用' };
    await writeReport(plan.facts.files[0], pair.report, io);
    await writeReport(plan.facts.files[1], pair.evidence, io);
    await writeReport(plan.facts.files[2], pair.handoff, io);
    await writeReport(plan.facts.files[3], pair.handoffJson, io);
    return { ok: true, summary: '已导出摘要、证据、交接说明与交接 JSON', details: { files: plan.facts.files } };
  },
  verify: (env, plan) => verifyFiles(plan.facts.files),
});
def({
  id: 'export.protect-list', title: '导出必须保留清单', suggestion: 'protect',
  paramsSpec: { scanId: '巡检 id（YYYYMMDD-HHmmss）' },
  normalize: scanIdParam,
  instances: scan => (scan && scan.id ? [{ scanId: scan.id }] : []),
  available: () => OK,
  async plan(env, params) {
    const scan = await env.loadScan(params.scanId);
    const file = reportPath(env, `${params.scanId}-protect.md`);
    const git = H.sec(scan, 'git');
    return body({
      summary: `列出巡检 ${params.scanId} 中必须保留的仓库/Worktree、会话目录与勿动项，写到 reports/`,
      targets: [target('保留清单', file)],
      commands: [fsCmd(`写入 ${file}`)],
      keep: ['只写 reports/ 目录；同名文件会被新内容覆盖'],
      impact: [git ? `包含 ${H.arr(git.repos).filter(r => r.dirty).length} 个有改动的仓库/Worktree` : '本次巡检未采集 Git，清单会注明'],
      prechecks: [H.pc('巡检记录存在', !!scan, scan ? `runs/${params.scanId}/scan.json` : '找不到这次巡检')],
      facts: { file },
    });
  },
  async execute(env, plan, io) {
    const scanId = path.basename(plan.facts.file).slice(0, 15);
    const scan = await env.loadScan(scanId);
    await writeReport(plan.facts.file, R.renderProtectList(scan, env.config, new Date(env.nowMs()).toISOString()), io);
    return { ok: true, summary: '已导出必须保留清单', details: { file: plan.facts.file } };
  },
  verify: (env, plan) => verifyFiles([plan.facts.file]),
});
