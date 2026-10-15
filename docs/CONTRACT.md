# 模块契约（开发用）

本文件是各模块之间唯一的接口约定。字段名一律英文 camelCase，界面文案一律简体中文。
改动 schema 必须同步改本文件、`tests/fixtures/scan.sample.json` 和所有消费方。

## 0. 硬约束（所有模块）

1. **采集层严格只读**：不得安装、卸载、停止进程、删除/改名/写入采集目标、修改注册表/计划任务/服务/系统设置或 Git 状态。
   - 唯一允许写入的位置：本工具目录下的 `runs/`、`logs/`、`reports/`、`.tmp/`。
   - Git 只能经 `util.git()`（已强制 `--no-optional-locks`、关闭 fsmonitor/untrackedCache/自动维护，且白名单子命令）。
   - 不读取凭据、token、认证文件、会话数据库的**内容**；对这类文件只取存在性和大小。
   - 进程命令行（CommandLine）可能含密钥：**不得持久化**，只允许在内存里做匹配。
2. **Windows 原生**：外部命令只用 PowerShell 7（`util.pwsh`，即 `C:\Program Files\PowerShell\7\pwsh.exe -NoProfile`），永不调用 `powershell.exe`。
3. **零第三方依赖**：只用 Node 24 标准库 + 系统自带程序。
4. **采集器不 throw 局部失败**：用 `ctx.addError(step, err)` 记录后继续；权限拒绝、超时、扫描未完成要写进 `ctx.addLimit()`，绝不能把未知记成 0。
5. **数字口径**：容量统一字节整数（`*Bytes`），界面再换算 GiB/MiB（`util.toGiB`）。空间用实际分配口径：Node `fs.lstat(p, {bigint:true})` 的 `blocks * 512n`；去重键 `dev:ino`；`nlink` 判外部硬链接；不跟随 junction/symlink（`isSymbolicLink()` 为真即跳过并计数）。
6. 时间统一 ISO 字符串（`new Date().toISOString()`）。

## 1. 采集器接口

```js
// src/collectors/<id>.js
module.exports = {
  id: 'system',
  async run(ctx) { /* ... */ return data; }   // data 见下文各节
};
```

`ctx`（见 `src/util.js createContext`）：`config`、`log(msg)`、`progress(pct, msg)`、`signal`（AbortSignal，可能为 undefined）、`aborted()`、`addEvidence(label, runResult, {command, note})`、`addLimit(text)`、`addError(step, err)`、`previousScan`。

编排器 `src/scan.js` 把返回值包成 Section：

```ts
Section<T> = {
  status: 'ok' | 'partial' | 'error' | 'skipped',
  startedAt: string, durationMs: number,
  data: T | null,
  evidence: { label: string, command: string|null, exitCode: number|null, ms: number|null, note: string|null }[],
  limits: string[],          // 覆盖限制/未验证项（中文）
  errors: { step: string, message: string }[],
  reusedFrom?: string        // 局部重扫时沿用的旧巡检 id
}
```

单独调试：`node src/dev/run-collector.js <id> [--out file]`。

## 2. scan.json

```ts
Scan = {
  schema: 1, id: 'YYYYMMDD-HHmmss', toolVersion: string,
  startedAt, finishedAt, durationMs,
  host: { computerName, user },
  options: { phases: string[] },
  sections: { system, processes, devenv, agents, git, space },   // 各为 Section<...>
  analysis: Analysis
}
```

### 2.1 system → SystemData

```ts
{
  os: { caption: 'Microsoft Windows 11 Pro', edition: string, displayVersion: '26H2', version: '10.0.26300',
        build: '26300.9711', installDate: string|null, lastBootTime: string, uptimeHours: number },
  cpu: { name: string, cores: number, logicalProcessors: number },
  memory: { totalBytes: number, freeBytes: number,
            modules: { capacityBytes: number, speedMHz: number|null, configuredSpeedMHz: number|null }[] },
  pwsh: { version: string, path: string },
  isAdmin: boolean,
  volumes: { letter: 'C:', label: string|null, fileSystem: string|null, sizeBytes: number, freeBytes: number,
             freePct: number, diskNumber: number|null }[],
  physicalDisks: { number: number, model: string, busType: string|null, mediaType: string|null,
                   sizeBytes: number, letters: string[] }[],
  sharedDiskGroups: string[][]     // 同一物理盘上的多个盘符，如 [["E:","F:"],["D:","K:"]]
}
```

### 2.2 processes → ProcessesData

```ts
{
  sampledAt: string, cpuWindowSec: number, logicalProcessors: number,
  excludedPids: number[],                       // 本工具自身及其子进程
  groups: { id, name, processCount: number, workingSetBytes: number, privateBytes: number, cpuPct: number|null,  // 组内 CPU 全部读不到时为 null
            rootPids: number[], exeSamples: string[] }[],   // 按 config.processGroups + 父子链归组
  top: { pid, ppid, name, exePath: string|null, workingSetBytes, privateBytes, cpuPct, group: string|null }[], // 按 private 前 25
  totals: { processCount: number, nodeCount: number, pythonCount: number },
  startup: {
    startupFolder: { scope: 'user'|'common', name: string, target: string|null }[],
    runKeys: { hive: 'HKCU'|'HKLM'|'HKLM32', name: string, command: string }[],
    scheduledTasks: { path: string, name: string, state: string, actions: string }[],   // 非 \Microsoft\ 任务
    services: { name, displayName, status, startType }[]   // PathName 不在 %SystemRoot% 下，且运行中或自动启动（Defender 等不在系统目录的微软服务也会出现）
  },
  protectedHits: { kind: 'startup'|'runKey'|'task'|'service'|'process', name: string, reason: string }[]  // 命中 config.protectedNames
}
```

### 2.3 devenv → DevEnvData

```ts
{
  tools: {
    id: 'git'|'node'|'python'|'npm'|'pnpm'|'uv'|'corepack'|'winget'|'scoop'|'choco'|'wsl'|'docker',
    name: string, found: boolean,
    path: string|null,             // PATH 首个解析
    allPaths: string[],
    version: string|null, versionSource: 'exec'|'package.json'|'file-version'|'appx'|null,
    exitCode: number|null, note: string|null
  }[],
  pythons: { version: string|null, path: string, source: 'py-launcher'|'uv'|'path' }[],
  nodeRuntimes: { version: string|null, path: string, source: string }[],   // 系统 Node、pnpm 管理的 Node、Codex 自带等
  npmCopies: { version: string, path: string }[],
  wsl: { installed: boolean, distros: { name: string, state: string, version: number|null, isDefault: boolean,
         basePath: string|null }[] },   // basePath 来自 HKCU Lxss 登记，保护闸门据此保护 ext4.vhdx 所在目录
  docker: { found: boolean, checked: string[] }      // checked 列出查过的位置（PATH、服务、安装登记、数据目录）
}
```

### 2.4 agents → AgentsData

```ts
Resolution = {
  path: string, dir: string, ext: '.exe'|'.cmd'|'.bat'|'.ps1'|''|string,
  pathIndex: number,                 // 所在 PATH 目录序号
  shells: ('cmd'|'pwsh'|'bash')[],   // 在哪些 shell 里这是首选
  kind: 'native'|'wrapper'|'disabled',
  manager: 'npm'|'pnpm'|'native'|'standalone'|'desktop-bundled'|'unknown',
  wrapperTarget: string|null, targetExists: boolean|null,
  packageName: string|null, packageVersion: string|null
}
CliAgent = {
  id, name, command,
  resolutions: Resolution[],               // 所有 PATH 命中（含 .ps1/.cmd/无扩展名）
  primary: string|null,                    // cmd/pwsh 下实际首选的那个可执行入口（优先 .exe/.cmd）
  version: string|null, versionSource: 'exec'|'package.json'|null, exitCode: number|null,
  status: 'ok'|'broken'|'missing',
  issues: { code: 'broken-wrapper'|'multiple-installs'|'shadowed'|'disabled-wrapper'|'version-query-failed',
            severity: 'medium'|'low'|'info', detail: string, paths: string[] }[],
  installs: { manager, packageName: string|null, version: string|null, root: string, onPath: boolean,
              npmPrefix: string|null,   // npm 以非默认 prefix 安装时的 prefix（例如 <pnpm>\bin\node_modules 下的包，manager 为 npm 而不是 pnpm）
              removeCommand: string|null }[]   // 同一 agent 的每份安装（npm 全局 / pnpm 全局 / 原生）
}
{
  cli: CliAgent[],
  extraCommands: { id, name, command, primary: string|null, resolvesTo: string|null, expect: string|null,
                   matchesExpect: boolean|null, resolutions: Resolution[] }[],
  codexBackends: { path: string, version: string|null, isLatest: boolean }[],   // 桌面内置 codex.exe
  desktop: { id, name, found: boolean, version: string|null, exePath: string|null,
             source: 'exe'|'appx'|'registry'|null, publisher: string|null, installLocation: string|null }[],
  managementTools: { id, name, installed: boolean, path: string|null, version: string|null,
                     extra: object }[],    // version-center 的 extra: { shortcut, shortcutTarget, port, listening }
  pathDirs: { index: number, dir: string, scope: 'machine'|'user', exists: boolean }[]
}
```

### 2.5 git → GitData

```ts
Repo = {
  path: string,                  // worktree 顶层（规范化真实路径）
  gitDir: string, commonDir: string,
  isLinkedWorktree: boolean, mainWorktree: string|null,
  branch: string|null, head: string|null, detached: boolean,
  upstream: string|null, ahead: number|null, behind: number|null,   // 相对本地缓存的上游引用，未 fetch
  trackedChanges: number, untrackedEntries: number, conflicts: number, stashCount: number|null,
  dirty: boolean,
  worktrees: { path: string, head: string|null, branch: string|null, detached: boolean, locked: boolean,
               prunable: boolean, exists: boolean }[],              // 仅主 worktree 填写；有 linked worktree 时按 git worktree list 原样列出（第一项是主 worktree 自己），否则为 []
  allocatedBytes: number|null,     // 仅 linked worktree 测量（通常很小）
  indexUnchanged: boolean|null,    // 查询前后 .git/index 大小与 mtime 是否不变
  errors: string[]
}
{
  roots: { path: string, exists: boolean, depth: number }[],
  discovery: { dirsVisited: number, ms: number, truncated: boolean, denied: number },
  repos: Repo[],
  invalidMarkers: { path: string, reason: string }[],   // 有 .git 但 Git 不认
  summary: { total, dirty, clean, linkedWorktrees, linkedDirty, conflicts, aheadOfUpstream }
}
```

### 2.6 space → SpaceData

```ts
Measure = {
  allocatedBytes: number, logicalBytes: number, files: number, dirs: number,
  externalHardlinkBytes: number|null,      // hardlinkCheck 时：nlink > 本目标内出现次数的文件
  oldBytes: number|null, oldDays: number|null,   // 仅 temp：mtime 早于 N 天的实际占用
  complete: boolean, truncatedReason: 'time-budget'|'aborted'|null,
  denied: number, deniedSamples: string[], reparseSkipped: number, ms: number
}
{
  method: { allocated: 'lstat.blocks*512', dedup: 'dev:ino', followReparse: false },
  targets: (Measure & {
    id, name, path: string, exists: boolean, category: 'cache'|'temp'|'runtime'|'wsl'|'session',
    tier: 'A'|'B'|'C', protected: boolean, manager: string|null, doc: string|null,
    parts: (Measure & { id, name, path, tier })[],          // config.parts
    children: { name: string, allocatedBytes: number }[]    // breakdown:true 时的一级子目录 Top 12
  })[],
  buildDirs: (Measure & {
    path: string, kind: 'cargo-target'|'next-build', repo: string|null,
    trackedFiles: number|null, ignored: boolean|null
  })[],                                       // 仅 >= thresholds.buildDirMinBytes
  buildSummary: { kind: 'node-modules'|'python-venv', count: number, logicalBytes: number, allocatedBytes: number, complete: boolean }[],
  codexStandalone: { root: string, current: string|null,
    versions: { name: string, path: string, allocatedBytes: number, isCurrent: boolean, keep: boolean }[] } | null,
  summary: { tierABytes: number, tierBBytes: number }
}
```

## 3. 分析层 `src/analysis.js`

`analyze(scan, config) → Analysis`，纯函数、同步、不访问磁盘（便于测试）。必须容忍任一 Section 为 error/skipped/data=null。

```ts
Analysis = {
  generatedAt: string,
  headline: string,                     // 一句话核心建议
  counts: { findingsHigh, findingsMedium, dirtyRepos, brokenEntries, tierABytes, tierBBytes, tierALowerBound, tierBLowerBound },
  conclusions: string[],                // 「一、结论先看」的 3-6 条
  findings: { id: string, severity: 'high'|'medium'|'low'|'info',
              category: 'data-risk'|'entry'|'space'|'process'|'tooling'|'environment'|'coverage',
              title: string, detail: string, paths: string[], section: string }[],
  cleanup: {
    tiers: { tier: 'A'|'B'|'C', title: string, items: { id, name, path, bytes: number|null, note: string,
             actionId: string|null, lowerBound: boolean, unknown: boolean }[],
             totalBytes: number|null,    // 只加已知项；全部未知时为 null（不是 0）
             lowerBound: boolean,        // 有下界项或未知项时为 true，界面/报告必须写「至少」
             unknownItems: number }[],
    notAdded: string[]                  // 为避免重复/口径不实而不相加的项目及原因
  },
  suggestions: Suggestion[],            // 下一步建议（界面「下一步」页的数据源）
  keep: { title: string, items: string[] }[],   // C 级/勿动清单
  coverage: string[]                    // 汇总所有 section.limits + 分析层补充
}
Suggestion = {
  id: 'entry'|'entry-dup'|'protect'|'reuse'|'cache-a'|'cache-b'|'tools'|'pane'|string,   // entry-dup：卸载类重复安装动作单列、不推荐；按 order 排序
  letter: 'A'|'B'|'C'|'D'|null,         // 对应交接说明里的 A/B/C/D
  title: string, summary: string, rationale: string,
  recommended: boolean, order: number, risk: 'none'|'low'|'medium'|'high',
  actions: { actionId: string, params: object, label: string, available: boolean, reason: string|null }[]
}
```

## 4. 报告 `src/report.js`

- `renderMarkdown(scan, config?) → string`（config 省略时读工具配置）：中文报告，结构对齐人工巡检报告：一、结论先看；二、系统、磁盘与运行环境；三、Agent 安装与实际入口；四、进程、父子关系与启动项；五、项目、Git 与 Worktree；六、缓存、日志及可释放空间；七、图形化管理方案；八、风险排序、清理等级与回滚；九、证据与未验证范围。
- `renderHandoff(scan) → string`：可直接复制到另一个 Agent 聊天的交接说明（授权边界 / 本机基线 / 必须保留 / 空间候选 / 下一步）。
- 纯函数，容忍缺失 Section（写「本次未采集」）。

## 5. 动作层 `src/actions/`

所有会改变系统的事只能通过这里，并且只能由**用户在窗口里确认**触发。

```ts
ActionDef = {
  id: string, title: string, suggestion: string, tier: 'A'|'B'|'C'|null,
  kind: 'launch'|'export'|'quarantine'|'restore'|'cleanup'|'install'|'uninstall'|'purge',
  risk: 'none'|'low'|'medium'|'high',
  available(scan, config, params) → { ok: boolean, reason: string|null },
  plan(env, params) → Promise<PlanBody>,          // 只读：重新做前置检查
  execute(env, plan, io) → Promise<{ ok: boolean, summary: string, details?: object, undo?: object }>,
  verify(env, plan, result) → Promise<{ ok: boolean, checks: { name, ok, detail }[] }>,
  rollback?(env, record, io) → Promise<{ ok: boolean, summary: string }>
}
PlanBody = {
  summary: string,
  targets: { label: string, path: string|null, bytes: number|null, detail: string|null }[],
  commands: { display: string, file: string, args: string[], cwd?: string, visibleWindow?: boolean }[],
  keep: string[], impact: string[], expectedGainBytes: number|null,
  backup: string,       // 备份/隔离方式；缓存类写明「可重新下载，不等于逐字节恢复」
  rollback: string,     // 回滚方式
  prechecks: { name: string, ok: boolean, detail: string, blocking: boolean }[],
  requiresConfirm: boolean, confirmPhrase: string|null
}
Plan = PlanBody & { planId, actionId, params, createdAt, expiresAt, fingerprint, blocked: boolean }
```

`env` = `{ config, scan (最新 scan), run, pwsh, pwshJson, git, guard, log }`；`io.log(line)` 流式输出。

生命周期（`src/actions/index.js`）：
1. `createPlan(actionId, params)`：校验 `available`，调用 `plan`，计算 `fingerprint = hash({targets, commands, actionId, params})`，存内存并写 `logs/actions/plans/<planId>.json`（含 `actionId`、`title`，服务端据此判断是否变更型）。计划一次性：执行成功、漂移、过期即作废；服务重启后内存计划失效，需重新生成。
2. `executePlan(planId, confirmText, io)`：计划存在且未过期 → 确认短语严格相等 → **先取全局互斥**（进程内标志 + `logs/actions/.lock`，pid 不存在或超过 3 小时视为陈旧）→ 重新 `plan` 并比对 fingerprint（不一致：「现场已变化，请重新生成计划」）→ 无 blocking 前置失败 → 逐目标 `guard.assertMutable` → 写执行记录 `logs/actions/<execId>.json`（started）→ `execute` → `verify` → 写最终记录；`finally` 释放锁。执行开始前的拒绝抛带 code 的 Error（NO_PLAN / EXPIRED / CONFIRM_MISMATCH / UNAVAILABLE / DRIFT / BLOCKED / GUARD_REJECTED / BUSY），不留执行记录。launch/export 类不取锁。
3. `rollback(execId, confirmText, io)`：确认短语「回滚 <execId 前 6 位>」；对带 `undo` 且状态为 succeeded / verify-failed / failed 的记录有效（半途失败的隔离也要能恢复）；返回 `{ok, summary}`。
4. `history()` / `getExecution(execId)`：读取执行记录。

`listActions(scan, config)` 返回 `{ scanId, generatedAt, actions: [{ id, title, suggestion, tier, kind, risk, paramsSpec, requiresConfirm, rollbackable, available: {ok, reason}, instances: [{ params, available, confirmPhrase }] }] }`。

执行记录字段：`id/execId, planId, actionId, title, kind, risk, tier, params, scanId, status（started/succeeded/failed/verify-failed）, startedAt, finishedAt, durationMs, summary, error, details, verify{ok,checks}, undo, freedBytes, plan（快照）, lines[{t,text}]（≤5000）, rollback{status,ok,summary,...}, rolledBack, purged, purgeRemoved, purgedBy, purgedAt`。

`guard`（`src/actions/guard.js`）：
- `assertMutable(path, {allowKinds})`：拒绝盘符根、用户目录根、`config.protectedPaths`（`protectedPathExceptions` 内除外）、任何含 `.git` 的目录或 Git 工作树根、最新巡检里有改动的仓库路径本身、路径深度 < 3；解析真实路径后再判断。
- `findLockers(paths)`：Restart Manager（`RmGetList`，经 PowerShell Add-Type）查占用进程；`processesUnder(dir)`：可执行路径在目录下的进程。
- `managerBusy(name)`：npm/pip/uv/pnpm/winget 是否正在运行（内存里匹配命令行，不落盘）。

隔离约定：文件 → 原地改名 `<name>.disabled-by-compter-manager`（与本机已有 `.disabled-by-codex` 约定一致）；目录 → 原地改名 `<dir>.cm-quarantine-<stamp>`（同卷瞬时、可回滚、**不释放空间**）。永久删除只能经单独的 `purge` 动作，并需要更强确认短语。

## 6. 优化预案 `src/playbook.js`

- `list()`：预案列表 `{ id, title, summary, confirmPhrase, risks, kinds }`。目前只有 `safe`（risks: none/low；kinds: quarantine/export）。
- `select(pb, analysis, defs) → { picks, deferred }`：纯函数。只挑 `recommended` 建议里风险与类型都在白名单内、`available !== false` 的动作；launch 类忽略；其余进 `deferred`，带 `why`（没有自动执行的原因）与 `advice`（默认建议）。
- `runPlaybook(id, { dryRun, confirmText, io, onEvent, signal, deps })`：复扫 `preScan` → `select` → 逐个 `createPlan` →（dryRun 到此返回）→ 校验预案确认短语 → 逐个 `executePlan`（用各计划自己的确认短语；指纹、闸门、互斥照常）→ 复扫 `postScan` → 对比发现（`resolved` / `appeared`（`expected` 标出隔离带来的停用提示）/ `remaining`）→ 写 `reports/<stamp>-optimize-<id>.md` 与同名 `.json`。
- 中/高风险、install/uninstall/cleanup/purge 类动作永远不进预案。

## 7. 服务与界面

- `src/server.js`：仅监听 `127.0.0.1`；启动时生成随机 token 注入 `index.html` 的 `<meta name="cm-token">`；所有 `/api/*` 需请求头 `X-CM-Token`；校验 `Host` 为 `127.0.0.1:<port>`/`localhost:<port>`；POST 若带 `Origin` 必须同源；静态文件防目录穿越。
- API 见 `src/server.js` 顶部注释。
- 界面：`web/index.html` + `web/app.js` + `web/styles.css`，原生 JS，无框架、无 CDN。
