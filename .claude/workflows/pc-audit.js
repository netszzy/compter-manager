export const meta = {
  name: 'pc-audit',
  description: 'Run the read-only Windows multi-agent audit via the compter_manager CLI, adversarially re-check key findings, and write a Chinese chat report',
  whenToUse: '用户要求重新做一次本机多 Agent 只读巡检、复核巡检结论或生成交接说明时',
  phases: [
    { title: 'Scan', detail: 'node src/cli.js scan --full --trigger pc-audit（严格只读全量审计）' },
    { title: 'Verify', detail: '三个独立视角反驳式复核：入口、数据风险、空间口径' },
    { title: 'Report', detail: '合成中文报告与交接说明' },
  ],
}

const ROOT = 'E:/cc/compter_manager'
const READONLY = `这是用户的真实工作机，只允许只读查询：不得安装/卸载、停止进程、删除/改名/写入（本工具 ${ROOT}/runs 与 .tmp 除外）、修改注册表/计划任务/服务/PATH、任何 git 写操作或 fetch、npm cache clean / pip cache purge / uv cache prune / pnpm store prune。Git 查询带 --no-optional-locks。外部命令用 PowerShell 7（C:/Program Files/PowerShell/7/pwsh.exe -NoProfile），永不用 powershell.exe。不读取凭据、会话数据库内容，不输出进程命令行。`

const SCAN = {
  type: 'object',
  properties: { scanId: { type: 'string' }, exitCode: { type: 'number' }, phases: { type: 'object' }, headline: { type: 'string' }, error: { type: 'string' } },
  required: ['scanId', 'exitCode'],
}
const VERDICTS = {
  type: 'object',
  properties: {
    checked: { type: 'array', items: { type: 'object', properties: {
      findingId: { type: 'string' }, verdict: { type: 'string', enum: ['confirmed', 'refuted', 'uncertain'] },
      evidence: { type: 'string' }, command: { type: 'string' }, exitCode: { type: 'number' },
    }, required: ['findingId', 'verdict', 'evidence'] } },
    missed: { type: 'array', items: { type: 'string' } },
  },
  required: ['checked', 'missed'],
}

phase('Scan')
// args.phases 原本被原样拼进"让 agent 在真实工作机用 Bash 执行"的命令行，
// 传 `system; <任意命令>` 就能越出 --phases 的语义，也能塞进 --elevated-reliability 之类的开关。
const PHASES = ['system', 'processes', 'devenv', 'agents', 'git', 'space', 'health']
const badPhases = String((args && args.phases) || '').split(',').map(s => s.trim()).filter(s => s && !PHASES.includes(s))
if (badPhases.length) return { error: `args.phases 含未知阶段：${badPhases.join('、')}；可用：${PHASES.join(', ')}` }
const goodPhases = String((args && args.phases) || '').split(',').map(s => s.trim()).filter(s => PHASES.includes(s))
const PHASE_ARG = goodPhases.length ? ` --phases ${goodPhases.join(',')}` : ''

const scan = await agent(`${READONLY}

在 ${ROOT} 用 Bash 运行 \`node src/cli.js scan --full --trigger pc-audit\`（超时设 900000 毫秒；审计工作流必须全量，不复用空间测量）。若用户通过 args 指定了阶段，已按白名单校验并整理为：${PHASE_ARG || '（未指定，全量）'}
返回 stdout JSON 里的 id 作为 scanId、退出码、各阶段状态和 headline。失败时 scanId 填空串并在 error 写明 stderr 末尾。`, { label: 'scan', phase: 'Scan', schema: SCAN })

if (!scan || !scan.scanId) return { error: (scan && scan.error) || '巡检失败' }
if (!/^\d{8}-\d{6}$/.test(String(scan.scanId))) return { error: `巡检 id 形态异常：${scan.scanId}` }
const scanFile = `${ROOT}/runs/${scan.scanId}/scan.json`

const LENSES = [
  { key: 'entries', prompt: `入口视角：读取 ${scanFile} 中 sections.agents 与 analysis.findings 里 category=entry 的每一条。逐条独立复核：Get-Command <cmd> -All 的结果、包装器目标文件是否真的存在、对应 package.json 版本、必要时对 .exe 执行 --version。尝试证伪每一条（例如包装器其实能用、所谓重复安装其实是同一份）。` },
  { key: 'data-risk', prompt: `数据风险视角：读取 ${scanFile} 中 sections.git 与 analysis。抽查 analysis 标为有改动的仓库（至少 8 个，含全部附加 Worktree）与 3 个标为干净的仓库，用 git --no-optional-locks -C <path> status --porcelain=v2 --branch 复核；再检查 analysis.cleanup 的 A/B 级候选里是否混入任何有改动仓库、.git、会话/凭据目录或勿动清单对象（那是严重问题）。` },
  { key: 'space', prompt: `空间口径视角：读取 ${scanFile} 中 sections.space 与 analysis.cleanup。对 A 级候选（npm _cacache、pip 缓存）各取一个子目录，用另一种方法独立测实际占用（例如 pwsh 调 GetCompressedFileSizeW，或 fs.lstat 的 blocks*512），确认量级一致；确认未完成扫描标为下界、无权限目录没有被记成 0、uv/pnpm/Temp 没有被计入收益。` },
]

phase('Verify')
const verdicts = await parallel(LENSES.map(l => () => agent(`${READONLY}

${l.prompt}
默认怀疑：证据不足时判 uncertain，不要为了「确认」而确认。每条给出同次命令与退出码。missed 写你发现但巡检没覆盖的问题。`, { label: `verify:${l.key}`, phase: 'Verify', schema: VERDICTS }).then(v => ({ lens: l.key, ...(v || { checked: [], missed: ['复核失败'] }) }))))

phase('Report')
const report = await agent(`${READONLY}

用 Bash 运行 \`node src/cli.js summary ${scan.scanId}\`、\`node src/cli.js ledger list --scan ${scan.scanId} --json\`、\`node src/cli.js diff --to ${scan.scanId} --json\` 与 \`node src/cli.js handoff ${scan.scanId}\` 读取分析摘要、台账状态、与上次的差异和交接说明。结合下面三个视角的复核结果，用简体中文写一份聊天里直接交付的巡检报告：
- 先结论后细节，开头写清「本轮没有安装、卸载、删除、停止进程、修改系统设置或改变 Git 状态」。
- 区分「本次新增/需复核」与「已知/已接受」；对已接受项只复述状态，不重新当成新问题；巡检差异里 `notMeasured` 的区块不能写成「已消失」。
- 被复核推翻（refuted）的发现要明确更正；uncertain 的标「未验证」并给补验方法。
- 下一步按 A/B/C/D 给出，并提醒：变更请在「多 Agent 巡检台」窗口（${ROOT}/start.bat）里生成计划、逐字确认后执行。
- 末尾附交接说明原文。

复核结果：
${JSON.stringify(verdicts.filter(Boolean), null, 2)}`, { label: 'report', phase: 'Report' })

return { scanId: scan.scanId, verdicts, report }
