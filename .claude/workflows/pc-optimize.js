export const meta = {
  name: 'pc-optimize',
  description: 'Apply the compter_manager auto-fix (fix --level safe by default, standard only on explicit args.level; rescan, reversible actions with self-heal, independent verification, Chinese report)',
  whenToUse: '用户要求「根据巡检结果落地优化 / 一键修复」、复跑安全修复或核对上次修复效果时；args.dryRun=true 只预演；args.level=\'standard\' 才纳入标准级（隔离构建目录、旧 Codex、无效 .git 标记）',
  phases: [
    { title: 'Preview', detail: 'node src/cli.js fix --level <safe|standard> --dry-run（只读复扫与计划）' },
    { title: 'Execute', detail: 'node src/cli.js fix --level <级别> --confirm <级别短语> --expect-b64 <base64 预演清单>（每项执行后自动复扫，失败自动回滚）' },
    { title: 'Verify', detail: '全新 pwsh 进程独立复核每个已执行动作' },
    { title: 'Report', detail: '中文结果与待决定事项' },
  ],
}

const ROOT = 'E:/cc/compter_manager'
// 级别只能由调用方显式给出 standard；其余一律按 safe。4.0 起只有 off/safe/standard。
const LEVEL = args && args.level === 'standard' ? 'standard' : 'safe'
const PHRASE = LEVEL === 'standard' ? '执行标准修复' : '执行安全修复'
const RULES = `这是用户的真实工作机。你唯一允许执行的变更命令是 \`node src/cli.js fix --level ${LEVEL} --confirm ${PHRASE} --expect-b64 <base64 预演清单>\`（只做本级别允许的可回滚隔离改名与导出，且只限预演展示过的动作；每项执行后工具自动复扫，核验失败自动回滚）。
禁止：单独调用 node src/cli.js do / rollback、改用其他 --level、任何卸载/安装/清理缓存/永久删除、停止进程、改注册表/PATH/计划任务/服务、git 写操作。
外部命令用 PowerShell 7（C:/Program Files/PowerShell/7/pwsh.exe -NoProfile），永不用 powershell.exe。不读取凭据与会话数据库内容。`

const PREVIEW = {
  type: 'object',
  properties: {
    exitCode: { type: 'number' }, beforeScanId: { type: 'string' },
    items: { type: 'array', items: { type: 'object', properties: { actionId: { type: 'string' }, params: { type: 'object' }, planFingerprint: { type: 'string' }, blocked: { type: 'boolean' }, targets: { type: 'array', items: { type: 'string' } } }, required: ['actionId'] } },
    deferredCount: { type: 'number' }, error: { type: 'string' },
  },
  required: ['exitCode', 'items'],
}
const RUN = {
  type: 'object',
  properties: {
    exitCode: { type: 'number' }, reportPath: { type: 'string' },
    items: { type: 'array', items: { type: 'object', properties: { actionId: { type: 'string' }, params: { type: 'object' }, status: { type: 'string' }, execId: { type: 'string' }, targets: { type: 'array', items: { type: 'string' } } }, required: ['actionId', 'status'] } },
    error: { type: 'string' },
  },
  required: ['exitCode', 'items'],
}
const VERDICT = {
  type: 'object',
  properties: {
    checks: { type: 'array', items: { type: 'object', properties: { execId: { type: 'string' }, claim: { type: 'string' }, verdict: { type: 'string', enum: ['confirmed', 'refuted', 'uncertain'] }, command: { type: 'string' }, exitCode: { type: 'number' }, evidence: { type: 'string' } }, required: ['claim', 'verdict', 'evidence'] } },
  },
  required: ['checks'],
}

// 人工门：只有用户本人读过预演结果、并把「级别短语 + 预演清单」一起回传时才进入执行阶段。
// 原先 expect 由程序从预演拼、--confirm 由模板填，等于无人确认就能改机，与工具「计划→逐字确认→执行」的边界不符。
const USER_PHRASE = String((args && args.confirm) || '')
const USER_EXPECT = Array.isArray(args && args.expect) ? args.expect : null
const authorized = args && args.dryRun === true ? false : (USER_PHRASE === PHRASE && USER_EXPECT !== null && USER_EXPECT.length > 0)
const dryRun = !authorized

phase('Preview')
const preview = await agent(`${RULES}

在 ${ROOT} 用 Bash 运行 \`node src/cli.js fix --level ${LEVEL} --dry-run\`（超时 600000 毫秒）。stdout 是 JSON。
返回退出码、beforeScanId、items（actionId、params、blocked、targets）和 deferred 的条数。只读，不要执行任何其他变更命令。`, { label: 'preview', phase: 'Preview', schema: PREVIEW })

if (!preview || preview.exitCode !== 0) return { error: (preview && preview.error) || '预演失败' }
const runnable = preview.items.filter(x => !x.blocked)
if (dryRun || !runnable.length) {
  const text = await agent(`在 ${ROOT} 运行 \`node src/cli.js fix --level ${LEVEL} --dry-run\` 只读预演已经完成，结果如下。用简体中文写一段给用户的说明：将执行哪些动作（对象路径、级别、回滚方式）、为什么安全、有多少项需要用户决定（可运行 \`node src/cli.js summary\` 读取建议的默认做法），以及如何正式执行——必须由用户本人核对这份清单后，把级别短语与这份 expect 清单一起作为工作流入参回传（或在窗口「下一步建议 → 一键修复」里逐字确认）。只读，不执行任何变更命令。
${JSON.stringify(preview, null, 2)}`, { label: 'report', phase: 'Report' })
  return {
    dryRun: true, preview, report: text, authorized: false,
    // 只到预演为止：要真正执行，必须由用户本人确认短语并把这份清单回传。
    howToExecute: `复核下面 items 后，用 { "level": "${LEVEL}", "confirm": "${PHRASE}", "expect": ${JSON.stringify(runnable.map(x => ({ actionId: x.actionId, params: x.params || {}, planFingerprint: x.planFingerprint || null })))} } 再次调用本工作流`,
  }
}

phase('Execute')
// 清单来自用户本人回传的 args.expect，不再由程序从预演结果自行拼装。
// planFingerprint 必须一起回传：它把确认绑定到预演时那批对象，执行前后新增的目标会被拒绝。
const expect = JSON.stringify(USER_EXPECT.map(x => {
  const item = { actionId: x.actionId, params: (x && x.params) || {} }
  if (x && typeof x.planFingerprint === 'string' && x.planFingerprint) item.planFingerprint = x.planFingerprint
  return item
}))
// 不把 JSON 拼进 shell：路径/参数里的引号会破坏参数边界。base64 只含 [A-Za-z0-9+/=]。
const expectB64 = Buffer.from(expect, 'utf8').toString('base64')
const run = await agent(`${RULES}

在 ${ROOT} 用 Bash 运行下面这条命令（超时 600000 毫秒；--expect-b64 的值原样传入，不要改动）：
\`node src/cli.js fix --level ${LEVEL} --confirm ${PHRASE} --expect-b64 '${expectB64}'\`
stdout 是 JSON，stderr 是过程日志。
返回退出码、reportPath、items（actionId、params、status、execId、targets）。退出码 4 表示有失败或自愈回滚，照实返回。不要运行其他变更命令；失败就如实返回 error。`, { label: 'execute', phase: 'Execute', schema: RUN })

if (!run) return { error: '执行阶段失败', preview }
const executed = run.items.filter(x => x.execId && x.status === 'succeeded')

phase('Verify')
const verdict = executed.length ? await agent(`${RULES}

你是独立复核员，默认怀疑工具自己的核验结论。只读复核下面每个已执行的动作，每条都给出同次命令与退出码：
- entry.quarantine-wrapper / entry.quarantine-shadowed：新开一个 pwsh 进程，先把 $env:Path 设为注册表的 Machine+User Path，再看 Get-Command <命令> -All 与 cmd /c where <命令> 是否已不含被隔离的路径；首选入口（若有）执行 --version 是否仍正常；对象路径改名为 *.disabled-by-compter-manager 后是否存在；旧包目录是否仍在（不应被删）。
- build.quarantine / codex.quarantine-old / git.quarantine-marker：原路径已空出、改名后的 *.cm-quarantine-* 存在；git.quarantine-marker 所在目录 git rev-parse --show-toplevel 仍失败或解析到外层，目录内其他文件仍在。
- export.*：报告文件是否存在、非空，且路径在 ${ROOT}/reports 下。
也读取 ${ROOT}/logs/actions/<执行ID>.json 对照记录。证据不足判 uncertain，不要为了确认而确认。
已执行：${JSON.stringify(executed, null, 2)}`, { label: 'verify', phase: 'Verify', schema: VERDICT }) : { checks: [] }

phase('Report')
const report = await agent(`用简体中文给用户写本次「${LEVEL === 'standard' ? '标准' : '安全'}级自动修复」的结果，先结论后细节：
- 明确写出：只执行了本级别允许的可回滚动作（自愈回滚的项目单独列出原因）；没有卸载、安装、清理缓存或永久删除。
- 列出每个已执行动作的对象、结果、执行 ID、独立复核结论（refuted 必须醒目说明，uncertain 写补验方法）和回滚命令（node src/cli.js rollback <执行ID> --confirm "回滚 <ID前6位>"）。
- 读取优化记录 ${run.reportPath || `（见 reports/ 下最新 *-fix-${LEVEL}.md）`}，把「需要你决定」的事项连同默认建议整理成清单。
只读，不执行任何变更命令。
执行结果：${JSON.stringify(run, null, 2)}
复核：${JSON.stringify(verdict, null, 2)}`, { label: 'report', phase: 'Report' })

return { preview, run, verdict, report }
