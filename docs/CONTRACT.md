# 模块契约（开发用）

本文件是各模块之间唯一的接口约定。字段名一律英文 camelCase，界面文案一律简体中文。
改动 schema 必须同步改本文件、`tests/fixtures/scan.sample.json` 和所有消费方。

## 0. 硬约束（所有模块）

1. **采集层严格只读**：不得安装、卸载、停止进程、删除/改名/写入采集目标、修改注册表/计划任务/服务/系统设置或 Git 状态。
   - 唯一允许写入的位置：本工具数据目录下的 `runs/`、`logs/`、`reports/`、`state/`、`.tmp/`（`state/` 只存台账/基线，不写系统）。
   - Git 只能经 `util.git()`（已强制 `--no-optional-locks`、关闭 fsmonitor/untrackedCache/自动维护，且白名单子命令）。
   - 不读取凭据、token、认证文件、会话数据库的**内容**；对这类文件只取存在性和大小。
   - 进程命令行（CommandLine）可能含密钥：**不得持久化**，只允许在内存里做匹配。
2. **Windows 原生**：外部命令只用 PowerShell 7（`util.pwsh`，即 `C:\Program Files\PowerShell\7\pwsh.exe -NoProfile`），永不调用 `powershell.exe`。
3. **零第三方依赖**：只用 Node 24 标准库 + 系统自带程序。
4. **采集器不 throw 局部失败**：用 `ctx.addError(step, err)` 记录后继续；权限拒绝、超时、扫描未完成要写进 `ctx.addLimit()`，绝不能把未知记成 0。
5. **数字口径**：容量统一字节整数（`*Bytes`），界面再换算 GiB/MiB（`util.toGiB`）。空间用实际分配口径：Node `fs.lstat(p, {bigint:true})` 的 `blocks * 512n`；去重键 `dev:ino`；`nlink` 判外部硬链接；不跟随 junction/symlink（`isSymbolicLink()` 为真即跳过并计数）。
6. 时间统一 ISO 字符串（`new Date().toISOString()`）。

### 0.1 修复层（3.4 起）

采集层仍然严格只读；变更只能经 `src/actions/` 的单一入口：

- 计划（只读重查现场）→ 逐字确认 → 服务端复核指纹 → 保护闸门 → 执行 → 核验 → 留痕。
- 3.4 新增 `kind:'process'` 的进程结束动作；进程动作不进入自动批次，不可回滚，不读写文件目标，不经过路径保护闸门（由 `process.js` 自己的保护规则把关）。
- `kind:'quarantine'` 的 AI 旧版本隔离仍走同卷移动 + 回滚；`ai.quarantine-old` 已纳入 `PURGEABLE`，永久删除仍需独立确认。
- 任何动作都不得结束本工具自身、父进程或子进程；进程动作不得请求/持久化 `Win32_Process.CommandLine`。

### 0.2 单一来源（4.0 起）

- 前后端共用的写法与词表只在 `web/shared/` 定义（ES 模块，浏览器直接 `import`，后端 `require(esm)`，需 Node ≥ 22.12）：`sections.js`（七个区块的 id/标题与顺序）、`format.js`（自动单位 `formatBytes` 与固定单位 `formatGiB/formatMiB`，每种写法一个实现）、`measure.js`（已知/下界/未知/不存在/未采集的判定）、`labels.js`（按语境分表的状态词、严重度、风险、计划任务状态、安装来源、构建目录类型）、`phrases.js`（固定确认短语与 `rollbackPhrase`）、`metrics.js`（趋势指标表）、`copy.js`（逐字复用的边界声明）。共享模块不得引用任何模块、不得有顶层 `await`。
- 动作元数据只在 `src/rules/actionMeta.js`（见第 5 节）。
- 依赖方向由 `tests/architecture.test.js` 检查（分层见 `docs/refactor-4.0-plan.md` 4.1 节）。

## 1. 采集器接口

```js
// src/collectors/<id>.js
module.exports = {
  id: 'system',
  async run(ctx) { /* ... */ return data; }   // data 见下文各节
};
```

`ctx`（见 `src/util.js createContext`）：`config`、`log(msg)`、`progress(pct, msg)`、`signal`（AbortSignal，可能为 undefined）、`aborted()`、`addEvidence(label, runResult, {command, note})`、`addLimit(text)`、`addError(step, err)`、`previousScan`、`incremental`、`currentVolumes`、`systemMeasuredThisTick`、`elevatedReliability`、`scanId`。

编排器 `src/scan.js` 把返回值包成 Section：

```ts
Section<T> = {
  status: 'ok' | 'partial' | 'error' | 'skipped',
  startedAt: string, durationMs: number,
  data: T | null,
  evidence: { label: string, command: string|null, exitCode: number|null, ms: number|null, note: string|null }[],
  limits: string[],          // 覆盖限制/未验证项（中文）
  errors: { step: string, message: string }[],
  reusedFrom?: string,       // 用户未选阶段时沿用的旧巡检 id
  freshness?: 'measured'|'user-reuse'|'volume-stable-reuse'|'mixed'|'unknown'
}
```

单独调试：`node src/dev/run-collector.js <id> [--out file]`。

## 2. scan.json

```ts
Scan = {
  schema: 2, id: 'YYYYMMDD-HHmmss', toolVersion: string,
  startedAt, finishedAt, durationMs,
  host: { computerName, user },
  options: { phases: string[], incremental: boolean, elevatedReliability: boolean,
             trigger: 'ui'|'cli'|'schedule'|'autofix-rescan'|'pc-audit' },
  schemaMigratedFrom?: 1, loadError?: string,
  sections: { system, processes, devenv, agents, git, space, health },   // 各为 Section<...>；health 自 2.0 起
  analysis: Analysis
}
```

`loadScan` 只在内存中把 schema 1（或能识别的无 schema 旧 scan）迁移为 schema 2，永不回写旧 `runs/<id>/scan.json`。迁移结果标 `schemaMigratedFrom: 1`、`options.incremental: false`；旧空间数据的 `configHash` / `buildDiscovery` 为 `null`，且不补 `measuredAt`，所以不能增量复用。缺失的 health 标为 skipped 并说明 `schema 1 无 health`。schema 2 原样读取；不得根据 `toolVersion` 推断契约。未知 schema 返回 `loadError`，不得填造 freshness 或指标。

每个 Section 可带 `freshness: 'measured'|'user-reuse'|'volume-stable-reuse'|'mixed'|'unknown'`。未选阶段整体沿用旧结果时为 `user-reuse` 并保留 `reusedFrom`；卷静默复用不设置 `reusedFrom`；skipped/error 区块为 `unknown`。schema 2 读取不为缺少 freshness 的旧区块补造状态。

### 2.1 system → SystemData

```ts
{
  os: { caption: 'Microsoft Windows 11 Pro', edition: string, displayVersion: '26H2', version: '10.0.26300',
        build: '26300.9711', installDate: string|null, lastBootTime: string, uptimeHours: number },
  cpu: { name: string, cores: number, logicalProcessors: number },
  memory: { totalBytes: number|null, freeBytes: number|null,
            modules: { capacityBytes: number|null, speedMHz: number|null, configuredSpeedMHz: number|null }[] },
  pwsh: { version: string, path: string },
  isAdmin: boolean,
  volumes: { letter: 'C:', label: string|null, fileSystem: string|null, sizeBytes: number|null, freeBytes: number|null,
             freePct: number|null, diskNumber: number|null }[],
  physicalDisks: { number: number, model: string, busType: string|null, mediaType: string|null,
                   sizeBytes: number|null, letters: string[] }[],
  sharedDiskGroups: string[][],    // 同一物理盘上的多个盘符，如 [["E:","F:"],["D:","K:"]]
  presence: { sessionLocked: boolean|null, displayOn: boolean|null, away: boolean|null, limits: string[] } | null
  // null=本次没跑过这两步（未采集）；字段为 null=跑了但来源没上报（未知，不等于相反状态）。
  // 只读事实，不参与任何暂停或降级判定。
}
```

### 2.2 processes → ProcessesData

```ts
{
  sampledAt: string, cpuWindowSec: number, logicalProcessors: number,
  excludedPids: number[],                       // 本工具自身及其子进程
  groups: { id, name, processCount: number, workingSetBytes: number, privateBytes: number, cpuPct: number|null,  // 组内 CPU 全部读不到时为 null
            rootPids: number[], exeSamples: string[] }[],   // 按 config.processGroups + 父子链归组
  top: { pid, ppid, name, exePath: string|null, createdAt: number|null, workingSetBytes, privateBytes, cpuPct, group: string|null }[], // 按 private 前 25；createdAt 为 Win32_Process.CreationDate（Unix ms，用于进程结束防 PID 复用）
  totals: { processCount: number, nodeCount: number, pythonCount: number },
  startup: {
    // source 取值固定为对 Mole 0.14.0 的 Mole.Core.Startup.StartupSource 枚举名（声明序 0..14，共 15 个源）：
    // UserRun MachineRun MachineRun32 UserStartupFolder CommonStartupFolder PackagedTask ScheduledTask Service
    // UserRunOnce MachineRunOnce MachineRunOnce32 UserPolicyRun MachinePolicyRun UserWinlogon MachineWinlogon
    // 采集全部只读（OpenSubKey(path, $false) / 读属性 / Get-AppxPackage 兜底），不写任何值。
    startupFolder: { scope: 'user'|'common', source: string, name: string, target: string|null,
                     enabled: boolean|null }[],   // StartupApproved：true 启用，false 任务管理器已禁用，null 读不到或首字节未知；无记录且键可读为 true。旧巡检可能没有 source/enabled 字段
    runKeys: { hive: 'HKCU'|'HKLM'|'HKLM32', source: string, name: string, command: string, enabled: boolean|null }[],
    runOnce: { scope: 'user'|'machine'|'machine32', source: string, name: string, command: string, enabled: boolean|null }[],
        // HKCU/HKLM/HKLM(WOW6432Node)\CurrentVersion\RunOnce。enabled 取 StartupApproved\RunOnce 首字节；
        // 该键未确认存在时记 null（机器 32 位项按同一 HKLM 键，未观察到 RunOnce32 视图）。
    policyRun: { scope: 'user'|'machine', source: string, name: string, command: string, enabled: null }[],
        // HKCU/HKLM\CurrentVersion\Policies\Explorer\Run。策略托管项单独成组，不并入 runKeys，报告里也须与普通 Run 分开；
        // 该来源没有任务管理器禁用标志（Mole 对 source>=11 拒绝改写），enabled 恒为 null，不写成 true。
    winlogon: { scope: 'user'|'machine', source: string, name: 'Userinit'|'Shell', present: boolean, command: string|null, enabled: null }[],
        // HKLM/HKCU\Software\Microsoft\Windows NT\CurrentVersion\Winlogon，只取值与是否存在（present 是事实），永不写。
    packagedTasks: { scope: 'user', source: string, name: string, packageFamilyName: string|null, packageFullName: string|null,
                     applicationId: string|null, displayName: string|null, flags: string|null, manifestEnabled: boolean|null,
                     target: string|null, state: number|null, enabled: boolean|null }[],
        // UWP 启动任务：HKCU\...\AppModel\Repository\Packages 的子键 + 包内 AppxManifest.xml 的 windows.startupTask 扩展；
        // Repository 读不到或某包没有 PackageRootFolder 时用只读的 Get-AppxPackage 兜底，两条路都失败只记 limits，不记成「没有启动任务」。
        // target 是包根目录（不是可执行命令）。name=TaskId；state 取 SystemAppData\<包家庭名>\<TaskId> 的 State DWORD；
        // enabled 只认 0=禁用、1=启用，2/3/4 或读不到记 null；manifestEnabled 是清单默认值，不代表本机状态；
        // displayName 的 ms-resource: 形式未解析（不加载 Shell）。
    scheduledTasks: { path: string, source: string, name: string, state: string, actions: string }[],   // 非 \Microsoft\ 任务。state 为 Windows 枚举名 Disabled/Ready/Running/Queued；界面与报告再译成中文，未知值原样保留
    services: { name, displayName, status, startType }[]   // PathName 不在 %SystemRoot% 下，且运行中或自动启动（Defender 等不在系统目录的微软服务也会出现）。本数组每项隐含 source='Service'，未带该字段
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
  pathDirs: { index: number, dir: string, scope: 'machine'|'user', exists: boolean }[],
  ai: AiData|null               // 3.3 只读采集；3.4 起旧版本可经 ai.quarantine-old 隔离（采集本身仍只读）
}

AiData = {
  scannedAt: string, budgetMs: number, complete: boolean,   // complete=false 表示时间预算耗尽
  tools: { id, tool, path, role: 'session'|'runtime'|'app'|'models'|'package',
           measured: boolean, exists: boolean|null, error: string|null, isLink: boolean,
           lastWrite: string|null, entries: number|null,
           spaceTargetId: string|null, spaceCoverage: 'full'|'partial'|null }[],   // exists=null 表示无法确认
  versions: {
    roots: { id, tool, root, pinKind: 'current-link'|'launcher-identity'|'launcher-script'|null,
             pinPath: string|null, exists: boolean|null, current: string|null,
             currentSource: 'current-link'|'launcher-script'|'running-process'|null,
             pinVerified: boolean, pinReason: string|null, keepCount: number,
             versions: { name, path, allocatedBytes: number|null, complete: boolean, measured: boolean,
                         isCurrent: boolean, keep: boolean, running: boolean, truncatedReason: string|null }[],
             oldCount: number, oldBytes: number|null, oldLowerBound: boolean, oldUnknown: number }[],
    oldCount: number, oldBytes: number|null, oldLowerBound: boolean, oldUnknown: number,
    pinUnknown: { id, tool, root, reason }[]      // 只含非空版本根；未确认时不判定旧版本
  },
  sessions: {
    claude: { root, exists: boolean, files: number, bytes: number, staleFiles: number, staleBytes: number,
              dirs: number, denied: number, rejected: number, truncated: boolean, reason: string|null,
              retentionDays: number } | null,
    codex: { root, archivedRoot, files, bytes, staleFiles, staleBytes, retentionDays,
             active: object, archived: object, complete: boolean, truncatedReason: string|null, denied: number } | null,
    opencode: { root, exists: boolean, dbBytes: number|null, walBytes: number|null, shmBytes: number|null,
                error: string|null } | null
  }
}
```

3.3 的 AI 数据**只读元数据**：`readdir`/`lstat`/读启动脚本（≤64KB），不解析 JSONL、不打开 SQLite。`current` 未确认时 `oldCount=0`，运行中版本即使目录名旧也 `keep=true`。3.4 起，`pinVerified=true && oldCount>0` 的版本根可由 `ai.quarantine-old` 逐根隔离（保留 current 与上一版、同卷可回滚、进入 `PURGEABLE`）；超龄会话仍只进 `findings` 与界面，**不进入** `cleanup` 分级，也没有动作。

### 2.5 git → GitData

```ts
Repo = {
  path: string,                  // worktree 顶层（规范化真实路径）
  gitDir: string, commonDir: string,
  isLinkedWorktree: boolean, mainWorktree: string|null,
  branch: string|null, head: string|null, detached: boolean,
  upstream: string|null, ahead: number|null, behind: number|null,   // 相对本地缓存的上游引用，未 fetch
  trackedChanges: number, untrackedEntries: number, conflicts: number, stashCount: number|null,
  dirty: boolean|null,           // null = git status 失败，状态未知（不算干净也不算有改动）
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
  summary: { total, dirty, clean, unchecked, linkedWorktrees, linkedDirty, conflicts, aheadOfUpstream }
                                                   // unchecked = status 失败数；total = dirty + clean + unchecked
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
    children: { name: string, allocatedBytes: number }[],   // breakdown:true 时的一级子目录 Top 12
    freshness?: 'measured'|'volume-stable-reuse', measuredAt?: string,
    occupancy?: { ok: boolean, lockers: {pid:number,name:string|null}[], processes: {pid:number,name:string|null}[], error: string|null }
  })[],
  buildDirs: (Measure & {
    path: string, kind: 'cargo-target'|'next-build', repo: string|null,
    trackedFiles: number|null, ignored: boolean|null,
    freshness?: 'measured'|'volume-stable-reuse', measuredAt?: string,
    occupancy?: { ok: boolean, lockers: {pid:number,name:string|null}[], processes: {pid:number,name:string|null}[], error: string|null }
  })[],                                       // 仅 >= thresholds.buildDirMinBytes
  buildSummary: { kind: 'node-modules'|'python-venv', count: number, logicalBytes: number, allocatedBytes: number, complete: boolean }[],
  configHash: string|null,
  buildDiscovery: { truncated: boolean, dirsVisited: number, denied: number, candidateCount: number, ms: number,
    roots: { configRoot: string, path: string, letter: string|null, exists: boolean, isReparse?: boolean, truncated: boolean,
      dirsVisited: number, denied: number, candidateCount: number, measuredAt: string,
      freshness: 'measured'|'volume-stable-reuse', candidates: {kind: string, summaryOnly: boolean, path: string}[],
      summaries: {kind: string, count: number, logicalBytes: number, allocatedBytes: number, complete: boolean}[] }[] } | null,
  codexStandalone: { root: string, current: string|null,
    versions: { name: string, path: string, allocatedBytes: number, isCurrent: boolean, keep: boolean }[] } | null,
  summary: { tierABytes: number, tierBBytes: number }
}
```

3.0 space 增量复用只可由 `src/incremental.js` 的纯谓词决定。公共前置：`options.incremental === true`、本 tick system 实测且 `currentVolumes` 是数组、上次 space 有效、该单元 `measuredAt` 在 `incrementalMaxAgeHours` 内、上次 `configHash` 与本次 `SHA-256(stableStringify(spaceConfigSubset(config)))` 相同、该单元所在卷前后 `freeBytes` 都为有限数字且差值严格小于阈值。系统卷阈值默认 2 GiB，其他卷默认 0.5 GiB；TTL 默认 6 小时。`spaceConfigSubset` 包含 `spaceTargets`、`spaceDefaults`、`buildScan`、`codexStandalone`、`discoverySkipDirs` 与 `buildDirMinBytes`/三个 `incremental*` 阈值。

完整目标（`complete===true && denied===0`）可复用；`truncatedReason==='time-budget' && denied===0 && allocatedBytes` 有限时可复用其下界，但必须保留 `complete:false` 并说明 `--full`；权限未知、aborted、deny、缺 `measuredAt`、路径变化或无效 hash 均重测。目标此刻不存在、上次记录 `exists!==true`、或路径 mtime/birthtime 与上次记录不一致时同样重测（上次测量会写入 `pathMtimeMs/pathBirthtimeMs`）。buildScan 按 `configRoot` 独立处理：缺记录、根不存在、TTL 过期、发现截断或有拒绝访问的根都重做 BFS 与候选测量；沿用根保留 candidates/summaries/measuredAt，并把该根内的 `buildDirs` freshness 设为 `volume-stable-reuse`。`codexStandalone` 不跳过，Git status 与 linked-worktree 测量也不跳过。未选 space 整段沿用仍用 `reusedFrom`/`user-reuse`，不能伪装为卷稳定复用。

占用查询只针对本 tick 重测的 A/B target 与达阈值 buildDirs。`walk` 上限 15 秒、样本最多 500；walk 与 Restart Manager / `.next` 引用进程查询共用 30 秒墙钟预算，`guard.findLockers` / `processesReferencing` 可接收 `opts.timeoutMs`（不传仍为 120/60 秒）。只保存 PID 与进程名，不保存 CommandLine；沿用对象上的占用快照不生成 `occupancy-locked-*`。

### 2.7 health → HealthData（2.0/3.0，只读）

普通采集：`Get-PhysicalDisk`、`Get-Partition`（盘符映射）、`Get-WinEvent` System 日志近 **7 天**（固定常量 `EVENT_DAYS`，`collectors/health.js`；配置里没有 `events.days` 这个键）、提供程序为 disk / Ntfs / Microsoft-Windows-Ntfs / stornvme / storahci、`nvidia-smi --query-gpu=...`（找不到就跳过）、`Get-CimInstance Win32_Battery` + `root\wmi` 的 `BatteryFullChargedCapacity`/`BatteryCycleCount`/`BatteryStatus`（3.3，只读，无电池时 `present=false`）。可靠性计数只由仓库内 `src/collectors/reliability.ps1` 单独通过 `-File <script> -OutFile <tmp-json>` 读取；已是管理员时直接进程内运行，不弹 UAC。非管理员只有在新巡检明确提供确认短语 `采集磁盘可靠性计数` 时才经一次性 `Start-Process -Verb RunAs` 运行该只读脚本；该短语由 `scan.ELEVATED_CONFIRM` 单一定义，并由 `runScan()` 自己复核（不只靠调用方）。UAC 不会改变 `isAdmin`。未运行可靠性步骤前，`buildHealthData` 不写失败；最终仍无计数时记 `reliability: null` + `reliabilityError`，绝不记成 0。

```ts
{
  isAdmin: boolean|null,
  elevatedReliability: { attempted: boolean, ok: boolean, at: string|null, error: string|null }|null,
  disks: { number: number, model: string|null, mediaType: 'HDD'|'SSD'|'SCM'|'Unspecified'|string|null, busType: string|null,
           sizeBytes: number|null, healthStatus: string|null, operationalStatus: string|null, letters: string[],   // 'E:'
           reliability: { temperatureC, temperatureMaxC, powerOnHours, readErrorsTotal, readErrorsUncorrected,
                          writeErrorsTotal, writeErrorsUncorrected, startStopCycles, loadUnloadCycles, wearPct } | null,  // 各字段 number|null
           reliabilityError: string|null }[],
  events: { days: number, providers: string[], errors: number, warnings: number,
            groups: { provider: string, id: number, level: 'error'|'warning', count: number, last: string }[],
            latest: { provider, id, level, time, message }[] } | null,     // 查询失败为 null（并记 error + limit）
  gpus: { name, driver, temperatureC, utilizationPct, memoryUsedMiB, memoryTotalMiB, powerW, fanPct }[],   // 数字字段 number|null
  gpuTool: string|null,                  // nvidia-smi 路径；null 表示未找到
  battery: {                             // 3.3 只读电池信息；旧巡检无该字段（undefined）
    present: true, count: number, name: string, status: number|null, statusLabel: string,
    percent: number|null, estimatedRunTimeSec: number|null,
    designCapacityMilliwattHours: number|null, fullChargeCapacityMilliwattHours: number|null,
    cycleCount: number|null, voltageMillivolts: number|null,
    onAc: boolean|null, charging: boolean|null,
    powerFlow: 'charging'|'idle'|'discharging'|'unknown',
    activelyCharging: boolean, charged: boolean,
    capacityHealthPct: number|null, healthPct: number|null, powerWatts: number|null
  } | { present: false } | { present: null, error: string } | null
}
```

阈值（`config.thresholds`）：`hddPowerOnWarnHours`（默认 20000）、`hddTempWarnC`（55）、`ssdTempWarnC`（70）、`gpuTempWarnC`（85）。

电池（3.3）：`src/rules/battery.js` 只做派生，不采样；`buildBattery` 把 WMI 原始值映射为上述结构。`present=false` 是「本机没有电池」的事实，不是错误；`present=null` 才是查询失败（同时进 `problems` 与 `limits`）。`EstimatedRunTime=71582788`、UInt32 最大值与 `0 mW` 不当作真实读数。分析只在健康度 <80%、循环 ≥1000 或未接电且 ≤20% 时给发现；无电池不产生发现。

- 磁盘低容量迟滞（3.1）：`diskFacts` 用 `src/rules/diskPolicy.js` 判定，语义取自 Mole 的 `DiskSpaceAlertPolicy`（它有预警线与恢复线两条）。告警线沿用 `thresholds.diskFreeWarnPct` / `diskFreeWarnGiB`（任一不达标即告警，与 3.0 一致）；恢复线 = 两条线同乘 `diskFreeRecoverFactor`（缺省 1.5），**上一次已告警时必须越过恢复线才解除**，防止容量在临界值来回抖动导致提示反复出现/消失。"上一次是否告警"由 `analyze(scan, config, historyTail)` 传入的历史趋势行按同一阈值重算得到，不新增任何落盘状态；该盘符不在历史里时按未知处理（等同一次性判定），绝不当成"上次没告警"。每个 volume 事实带 `low / held / recovered / prevAlerted / recoverPctGiB`；`held` 为真时 `disk-low-*` 的 detail 会说明"已回到告警线之上但未到恢复线"。`diskFreeRecoverFactor = 1` 即退回 3.0 的一次性语义。

## 3. 分析层 `src/analysis/`

`analyze(scan, config, historyTail?) → Analysis`，纯函数、同步、不访问磁盘（便于测试）。必须容忍任一 Section 为 error/skipped/data=null。分析增加 `backupIdentity` 与 `trend`；趋势发现并入 `findings`，历史计数不得把 `trend-*` 算作当前态高/中/低风险。

```ts
Analysis = {
  generatedAt: string,
  headline: string,                     // 一句话核心建议
  counts: { findingsHigh, findingsMedium, dirtyRepos, brokenEntries, tierABytes, tierBBytes, tierALowerBound, tierBLowerBound,
            aiOldVersions?: number, aiOldBytes?: number|null, aiStaleFiles?: number|null,
            aiStaleLowerBound?: boolean },   // 3.3 仅当 agents.ai 存在时出现；会话统计缺失/有拒绝项时超龄数是下界（全未知为 null）
  conclusions: string[],                // 「一、结论先看」的 3-6 条
  findings: { id: string, severity: 'high'|'medium'|'low'|'info',
              category: 'data-risk'|'entry'|'space'|'process'|'tooling'|'environment'|'coverage'|'hardware',
              title: string, detail: string, paths: string[], section: string }[],
  trend: { id: `trend-${string}`, severity: 'high'|'medium'|'info', title: string, detail: string }[],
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
  backupIdentity: { groups: { letters: string[], diskNumber: number|null, model: string|null }[], note: string },
  coverage: string[]                    // 汇总所有 section.limits + 分析层补充
}
Suggestion = {
  id: 'entry'|'entry-dup'|'repair'|'protect'|'reuse'|'cache-a'|'cache-b'|'tools'|'pane'|string,   // entry-dup：卸载类重复安装动作单列、不推荐；repair（2.0，order 3.6，不推荐）：git.quarantine-marker 与 path.user-clean，总是在列；按 order 排序
  letter: 'A'|'B'|'C'|'D'|null,         // 对应交接说明里的 A/B/C/D
  title: string, summary: string, rationale: string,
  recommended: boolean, order: number, risk: 'none'|'low'|'medium'|'high',
  actions: { actionId: string, params: object, label: string, available: boolean, reason: string|null }[]
}
```

2.0/3.0 新增发现：`disk-unhealthy-<n>`（high）、`disk-old-hdd-<n>`（medium）、`disk-hot-<n>`（medium）、`disk-reliability-unknown`（info；非管理员提示硬件健康页或显式 `--elevated-reliability --confirm 采集磁盘可靠性计数`；UAC 取消/失败会单独说明）、`disk-event-errors`（high）/ `disk-event-warnings`（low，仅在没有错误时出现）、`gpu-hot-<i>`（medium）、`user-path-stale`（low）、`user-path-drive-root`（info）、`occupancy-locked-*` / `occupancy-unknown-*`（info，仅反映本 tick 实测对象）、`trend-*`（历史变化达到阈值）。

3.3 新增发现：`ai-old-versions`（按旧版本总量给 low/medium，≥1 GiB 为 medium）、`ai-pin-unknown`（info；当前版本未确认，未判定旧版本）、`ai-stale-sessions`（low/info；只按 mtime）、`ai-sessions-partial`（info；会话统计下界）、`ai-versions-partial`（info；版本根未检查，不能据此说没有旧版本）、`battery-health`（健康度 <60 high、<80 medium；循环 ≥1000 low）、`battery-low`（未接电且 ≤20% 给 low/medium）、`battery-unknown`（info；电池查询失败）。

## 4. 报告 `src/report/`

- `renderSummary(scan, config?, context?) → string`（5.0）：`report.md` 的决策摘要，≤20 KB。含结论/治理摘要、自上次/基线变化、先做、必须保留、覆盖与未知、证据入口；`context = {governance, diff, baseline}` 可省略。
- `renderEvidence(scan, config?) → string`（5.0）：完整证据报告（`evidence.md`），结构与 4.x `renderMarkdown` 相同：一、结论先看；二、系统、磁盘与运行环境；三、Agent 安装与实际入口；四、进程、父子关系与启动项；五、项目、Git 与 Worktree；六、缓存、日志及可释放空间（含传递优化只读小节）；七、图形化管理方案；八、风险排序、清理等级与回滚；九、证据与未验证范围。`renderMarkdown` 保留为同一实现的别名。
- `renderHandoff(scan) → string`：可直接复制到另一个 Agent 聊天的交接说明（授权边界 / 本机基线 / 必须保留 / 空间候选 / 下一步）。
- `renderHandoffJson(scan, config?, context?) → object`（5.0）：`schema:1` 的机器可读交接；字段只增不改，不嵌 HTML、不包含凭据/命令行；路径列表最多 20 条；`governance`/`diff`/`baseline` 可省略。
- 纯函数，容忍缺失 Section（写「本次未采集」）；报告层不读写文件。

## 5. 动作层 `src/actions/`

所有会改变系统的事只能通过这里，并且只能由**用户在窗口里确认**触发。

4.0 起动作分两半登记，注册表（`src/actions/catalog.js`）加载时按 id 配对并自检，任何不一致都拒绝加载（服务与 CLI 起不来）：

- **元数据**只写在 `src/rules/actionMeta.js`（纯数据）：类型、风险、清理级、界面提示、刷新阶段、写盘特征、可否永久删除、一键修复策略。分析层、一键修复、服务端、前端（经 `/api/actions`）都从这里推导；未登记的动作按高风险、变更型、逐项确认处理。
- **行为**写在 `catalog.js` 的定义里，定义里**不得**再写 `kind/risk/tier/ui/refresh/purgeable/traits/autofix`。

```ts
ActionMeta = {                           // src/rules/actionMeta.js，一行一个动作
  kind: 'launch'|'export'|'quarantine'|'cleanup'|'install'|'uninstall'|'purge'|'env'|'process',   // env（2.0）：改用户级环境变量；process（3.4）：结束进程，高风险、不可回滚、不进自动批次
  risk: 'none'|'low'|'medium'|'high',
  tier: 'A'|'B'|'C'|null,
  ui: { verb: string, quick: boolean },  // quick=true 时界面跳过计划抽屉直接执行，只允许 launch/export
  refresh: SectionId[],                  // 执行后界面提示「重新巡检」的区块（数据会因它变化的区块）
  purgeable: boolean,                    // 隔离目录可在执行记录页「永久删除」，只允许 quarantine
  traits: { writesDisk: boolean, needsIdle: null|'installer'|'packageManager' },
  autofix: null | { level: 'safe'|'standard'|'manual', why: string, rollback: string,
                    rescan: SectionId[] }   // 一键修复逐项执行后为发现副作用而复扫的区块；与 refresh 语义不同，不能合并
}
ActionDef = {                            // 行为；注册表加载后并入上面的元数据字段
  id: string, title: string, suggestion: string,
  guard?: 'invalid-git-marker',          // 2.0：用专用闸门 assertInvalidGitMarker 代替 assertMutable（执行与回滚都用）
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
1. `createPlan(actionId, params)`：校验 `available`，调用 `plan`，计算 `fingerprint = hash({targets, commands, actionId, params})`，存内存并写 `logs/actions/plans/<planId>.json`（含 `actionId`、`title`，服务端据此判断是否变更型）。变更型动作的确认短语必须非空，否则拒绝生成计划。计划一次性：执行成功、漂移、过期即作废；内存只是缓存，落盘副本在服务重启后仍可加载（4.0），确认短语按 def 现场重算；盘上文件已被其他进程删除时，内存缓存不得让计划复活。
2. `executePlan(planId, confirmText, io)`：计划存在且未过期 → 确认短语严格相等 → **先取全局互斥**（进程内标志 + `logs/actions/.lock`，pid 不存在或超过 3 小时视为陈旧）→ 重新 `plan` 并比对 fingerprint（不一致：「现场已变化，请重新生成计划」）→ 无 blocking 前置失败 → 逐目标 `guard.assertMutable`（`kind:'process'` 的目标 `path` 为 null，跳过路径闸门，由 `process.js` 的保护规则把关）→ 写执行记录 `logs/actions/<execId>.json`（started）→ `execute` → `verify` → 写最终记录；`finally` 释放锁。执行开始前的拒绝抛带 code 的 Error（NO_PLAN / EXPIRED / CONFIRM_MISMATCH / UNAVAILABLE / DRIFT / BLOCKED / GUARD_REJECTED / BUSY），不留执行记录。launch/export 类不取锁。
3. `rollback(execId, confirmText, io)`：确认短语「回滚 <execId 前 6 位>」（`web/shared/phrases.js` 的 `rollbackPhrase`）；是否可回滚由 `rollbackBlocker(rec)` 一处判断：带 `undo`、状态为 succeeded / verify-failed / failed（半途失败的隔离也要能恢复）、未回滚、未（部分）永久删除、动作支持回滚；返回 `{ok, summary}`。
4. `history()` / `getExecution(execId)`：读取执行记录。4.0 起 `history()` 的每条结果附带计算字段 `canRollback: boolean`（与 `rollbackBlocker` 同一判断，不写回记录文件），界面据此显示「回滚」按钮。

`listActions(scan, config)` 返回 `{ scanId, generatedAt, actions: [{ id, title, suggestion, tier, kind, risk, paramsSpec, requiresConfirm, rollbackable, purgeable, ui: {verb, quick}, refresh: SectionId[], available: {ok, reason}, instances: [{ params, available, confirmPhrase }] }] }`。`ui`、`refresh`、`purgeable` 来自动作元数据表（4.0）。

执行记录字段：`id/execId, planId, actionId, title, kind, risk, tier, params, scanId, status（started/succeeded/failed/verify-failed）, startedAt, finishedAt, durationMs, summary, error, details, verify{ok,checks}, undo, freedBytes, plan（快照）, lines[{t,text}]（≤5000）, rollback{status,ok,summary,...}, rolledBack, purged, purgeRemoved, purgedBy, purgedAt`。

`guard`（`src/actions/guard.js`）：
- `assertMutable(path, {allowKinds})`：拒绝盘符根、用户目录根、`config.protectedPaths`（`protectedPathExceptions` 内除外）、任何含 `.git` 的目录或 Git 工作树根、最新巡检里有改动的仓库路径本身、路径深度 < 3；解析真实路径后再判断。
- `assertInvalidGitMarker(<dir>\\.git, {config, scan, git, rollback})`（2.0，只供 `git.quarantine-marker`）：只接受名为 `.git`、且被最新巡检登记在 `git.invalidMarkers`、现场 `git rev-parse --show-toplevel` 仍失败的那一个标记；拒绝路径上有 junction、上层目录有 `.git`（改名会暴露给外层仓库）、位于另一个 `.git` 内；盘根/用户目录/系统/受保护规则照常生效，浅路径规则不适用（只改名标记，不搬目录）。git 不可用即拒绝。回滚时只要求原位置没有新的 `.git`。
- `findLockers(paths)`：Restart Manager（`RmGetList`，经 PowerShell Add-Type）查占用进程；`processesUnder(dir)`：可执行路径在目录下的进程。
- `managerBusy(name)`：npm/pip/uv/pnpm/winget 是否正在运行（内存里匹配命令行，不落盘）。
- `processesReferencing(dirs)`：命令行里出现这些路径的进程（只返回 pid 与进程名）；`.next` 隔离前用来发现正在 serve 这个项目的服务。
- `ancestorWithGit(p)`：从 p 的上一级向上找 `.git`；构建目录隔离容器必须不在任何仓库里。

隔离约定：文件 → 原地改名 `<name>.disabled-by-compter-manager`（与本机已有 `.disabled-by-codex` 约定一致）；
构建目录（2.0.1）→ **移到同卷、仓库外的容器** `<盘符>:\.cm-quarantine\<stamp>\<编码后的原路径>`（如 `E~codex~abtop~target`）。不能在仓库里原地改名：`target.cm-quarantine-*` 这类新名字会逃出 `.gitignore`，几 GiB 产物变成仓库的未跟踪内容。计划阶段阻断「容器在 Git 仓库里」与「跨卷」；测试用 `CM_QUARANTINE_ROOT` 把容器根限制在夹具目录；
旧 Codex 版本 → `<root>\.cm-quarantine\<stamp>\<原名>`。以上都是同卷瞬时、可回滚、**不释放空间**。永久删除只能经单独的 `purge` 动作，并需要更强确认短语。
无效 .git 标记（2.0）→ 原地改名 `<dir>\.git.cm-quarantine-<stamp>`（文件或目录都可，拒绝链接）。

2.0 新增动作：
- `git.quarantine-marker`（quarantine / medium，参数 `{ path: <标记所在目录> }`，确认短语「隔离无效 .git 标记」）：主仓库 `worktree list` 登记的路径不给动作。核验：原 `.git` 已空出、隔离后存在、目录没有变成仓库。回滚改回原名，原位置已有新 `.git` 则拒绝。
- `path.user-clean`（env / medium，无参数，确认短语「清理用户级 PATH」）：只读写 `HKCU\Environment\Path`（`DoNotExpandEnvironmentNames` 读取原值，保留原类型 REG_SZ/REG_EXPAND_SZ）。只删空条目、与系统级或前面条目重复的条目、确实不存在的目录；含无法展开变量、相对路径、盘符不存在、无法确认的条目一律保留。执行前先写 `reports/<stamp>-user-path-backup.json`（`wx`），写入前在同一 pwsh 进程里复读，与计划时原值不符就不写；写后广播 `WM_SETTINGCHANGE`。回滚写回原值，若执行后 PATH 又被改过则拒绝（不覆盖）。系统级 PATH 永远不动。

- 规则层否决（3.1）：`staticCheck()` 末尾追加 `src/rules/index.js` 的 `ruleVetoes(path)`，命中四类不可豁免的 kind：`packaged`（UWP/MSIX 包的数据根，只能动包内子项）、`scoopCurrent`（scoop 在用的 `apps\<app>\current`）、`steamLibrary`（`…\steamapps` 库根）、`secret`（密钥/凭据存储目录）。这些 kind **不在 `BYPASSABLE` 里**，动作里写 `allow: ['protected','shallow']` 也绕不过；要放宽必须显式改 `BYPASSABLE` 并过评审。判定是纯路径函数，不加放行语义：范围之外的路径一律不产生命中，普通项目目录（`E:\...\.next`、`runs/`）不受影响。

## 6. 优化预案（4.0 已移除）

- 4.0 删除了 `src/playbook.js`、CLI `playbook` 子命令与 `/api/playbooks*`（决定 D3）；等价用法是 `fix --level safe`。
- 旧脚本会收到明确的替代提示并以退出码 2 结束，不再静默转发。
## 6.1 自动修复 `src/autofix.js`（2.0）

- 级别 `LEVELS = off | safe | standard`；默认取 `config.autoFix.level`（缺省 `safe`）。确认短语：`执行安全修复` / `执行标准修复`；off 只能预演。4.0 移除了 `aggressive` 级别（决定 D2）。
- 动作的自动修复登记在 `src/rules/actionMeta.js` 的 `autofix` 字段（4.0 起从 `autofix.POLICY` 迁入元数据表）：`{ level, why, rollback, rescan: SectionId[] }`。`levelOf(def)` 的**代码硬规则优先于登记表**：`kind ∈ install/uninstall/cleanup/purge/env/registry/service`、`risk = high`、未登记、非 quarantine/export、没有 `rollback` 的隔离 → 一律 `manual`（只能逐项确认，永远不进自动批次）。
- `admits(level, lv, recommended)`：级别 ≤ 本次级别；safe 级还要求所在建议被推荐。
- `select(level, analysis, defs) → { picks, deferred }`：纯函数，launch 与试点清单忽略；`deferred` 带 `why` 与 `advice`。
- `regressions(before, after, sections, expect)`：复扫区块里新出现、级别升高或新增对象的非 info 发现；本动作改名后的路径与 `entry-disabled-<命令>` 视为预期。
- `runFix(level, { dryRun, confirmText, expect, io, onEvent, signal, scanner, actions, deps, reportsDir, config })`：校验短语 → 复扫 devenv/agents/git → `select` →（`expect` 过滤：预演后才出现的不执行；非 export 动作的条目必须带 `planFingerprint`，否则视为「没看过目标」不执行）→ 逐个 `createPlan` →（非 export 且计划指纹与 `planFingerprint` 不符 → 目标已变化，跳过该项；dryRun 返回）→ 逐个 `executePlan`（各计划自己的短语；指纹、闸门、互斥照常）→ 动作自身核验失败，或按 `rescan` 复扫失败/出现回归 → 自动 `rollback`（`回滚 <id前6位>`）并记 `healed.reason`（自愈）；自动回滚失败 → `heal-failed` 并停止本批其余动作（`aborted`）。`config.autoFix.rescanAfterEach = false` 时只看动作自身核验。
- 结果 `{ kind:'fix', level, dryRun, confirmPhrase, beforeScanId, afterScanId, aborted, items[{actionId, params, label, risk, kind, level, levelWhy, rollbackHow, planId, blocked, targets, failedChecks, status, execId, verify, resultSummary, rescan{scanId, ok, regressions}, healed{reason, rolledBack, summary}}], deferred, reportPath }`；`status ∈ planned/succeeded/failed/verify-failed/healed/heal-failed/skipped-blocked/skipped-error/skipped-aborted/rejected`。非预演写 `reports/<stamp>-fix-<level>.md` 与同名 `.json`。
- 动作 traits（3.1）：`src/rules/skipReasons.js` 的 `traitsOf(actionId, kind)` 给每个动作标注 `{ writesDisk, needsIdle: 'installer'|'packageManager'|null, requiresAdmin }`；未登记但 kind 属于 cleanup/uninstall/install/purge 或 id 含 quarantine/purge/cache 时兜底为「写盘」，宁可多提示也不默认无害。`select()` 的 picks/deferred 与 `policyTable()` 每行都带 `traits`；`--policy` 行打印「写盘 / 待安装器空闲 / 需管理员」。
- 跳过分类（3.1）：`classify({status, failedChecks, targetCount, traits, lastRunAt, now, graceHours})` 把既有 `status` 与阻断文案映射为稳定码（`notNeeded|busy|requiresAdmin|restartPending|recentlyDone|planFailed|rejected|verifyFailed|healed|healFailed|aborted|unplanned|done`），`deferCode()` 给待决定项（`unavailable|manual|levelOff|levelHigher|notRecommended|missingAction`）。每个 `items[]` 与 `deferred[]` 带 `skip: {code, reason, advice, writesDisk, needsIdle}`，结果新增 `skips: [{code, reason, advice, writesDisk, needsIdle, actions[], count}]`，报告新增「为什么没做（按原因归类）」表。`config.autoFix.recentGraceHours`（缺省 0 = 关闭）配合注入的 `o.recentActions`（`actionKey → ISO 时间`）才会把已完成项降级为 `recentlyDone`；不接历史数据源时行为与 3.0 完全一致。
- CLI：`node src/cli.js fix --level safe|standard [--dry-run] [--confirm 短语 (--expect JSON | --expect-b64 BASE64)] [--policy]`；非预演**必须**带 `--expect`/`--expect-b64` 数组（缺省即 `NO_EXPECT` 拒绝执行，且不产生复扫产物），条目可带 `planFingerprint`（工作流用 base64 传递，避免把预演数据拼进 shell），有 failed/verify-failed/rejected/heal-failed/aborted 时退出码 4。

## 6.2 历史趋势 `src/history.js`（3.0 扩展）

- 文件 `runs/history.jsonl`：每次完整或局部巡检写完 scan.json 后追加一行，不参与 `runs/<id>` 的 20 次轮换；损坏行读取时跳过。
- 行格式以 `schema: 2` 起始：`{ schema, id, at, phases, freshness:{sectionId: freshness}, spaceReusedIds:string[], findings{high,medium,low,total}, dirtyRepos, brokenEntries, tierABytes, tierBBytes, volumes[{letter, freeBytes, sizeBytes}], health{maxHddPowerOnHours, unhealthyDisks, diskEventErrors, diskEventWarnings, maxGpuTempC} }`（缺失为 null；旧行缺少 `sizeBytes` 时读作 null；`findings.high/medium/low` 排除 `trend-*`，`total` 是全部发现数）。
- `metricsOf(scan)`、`append(scan, file?)`、`read({limit, file})`、`compare(a, b)`、`previousOf(list, id)`、`seedIfMissing(scanner, file?)`（文件不存在时用现有巡检补齐）、`renderTrend(list)`。CLI `node src/cli.js trend [--limit N]`。

## 6.3 规则层 `src/rules/`（3.1）

只读层，不参与采集与执行；动作层若要用它，必须在真正执行前再跑一次判定（最后一道闸）。

```js
const R = require('./rules');
R.validateCatalog()                                  // → [] 或问题列表，非空即拒绝加载目录
R.assessDeletion(kind, target, { folders, allowList, secretMarkers })
  // kind: cache | cacheContainer | recycle | admin | adminCache | personal | leftover | package | external
  //       | registryUninstall | registryProtocol | registryClasses | registryNativeHost
  // → { allowed: true, path, ... } 或 { allowed: false, code, reason }（code 英文可回溯，reason 中文）
await R.assess(rule, { folders, now, isAdmin, processNames, fsx })
  // → { id, label, section, status, bytes, files, candidates[], reasons[], limits[], safety, requiresAdmin, minAgeDays }
  // status: ready | review | blocked | empty | unknown（empty=确认空；unknown=下界且一个可删单位都没测到，不能当成空；fsx 可注入假 fs，测试不触真实磁盘）
```

执行前硬闸：`src/actions/guard.js` 的 `staticCheck()` 末尾接入 `R.ruleVetoes()`（见 §5）；`assess` 只做只读预评估，不是执行许可。

3.2 起新增的字段与口径（都是"把未知如实标成未知"，不改变既有放行条件）：

- `guard.processesUnder()` / `findLockers()` 返回 `conclusive`：提权进程的程序路径读不到（`unknownExe > 0`），或占用检查只做了抽样时，结论为「未定」。动作层据此产出 `blocking: false` 的警告项（「未能完全确认…」），不再把"看不见"写成"没有进程在运行 / 没有文件被占用"。
- `staticCheck()` 在 WSL 发行版数据目录无法确认时产出不可豁免的 `wslUnconfirmed` 命中；`devenv.wsl` 相应带 `distrosUnconfirmed`。
- `git.worktrees[]`：`outsideRoots` 表示该路径超出 `config.projectRoots` 但形态合法、仍只读跟随；UNC 与 `\\?\` 形态一律 `followed: false`（不 lstat、不 realpath、不测量），因为让不受信的仓库内容触达远端路径会带来 SMB/NTLM 外泄面。
- `scan.aborted`：被取消的巡检带标记且不追加 `history.jsonl`；`pruneRuns` 先取 `referencedRunIds()`（历史行 + 执行记录的 `scanId`/`plan.scanId`/参数 + 修复项复扫 id）作为保护集再删。
- 空间区块的新鲜度在"一个单元都没测成"时为 `unknown`（不再是 `measured`），复用项带 `reusedFrom` 以便 `autofix` 拒绝把复用当核验。
- `diskPolicy.lines()` 返回 `notes`：阈值非法或恢复系数会反转迟滞时，回退动作本身可被上层报告，绝不静默把告警线变成 0。
- `runScan({ elevatedReliability: true })` 必须带 `elevatedConfirm === scan.ELEVATED_CONFIRM`，否则抛 `CONFIRM_MISMATCH`；`runFix` 非预演必须带 `expect` 数组，否则抛 `NO_EXPECT`；`createPlan` 对"变更型但 def 未定义 `confirm`"抛 `NO_CONFIRM_PHRASE`。
约束：`status` 不为 `ready` 时动作层不得删除；`limits` 是下界声明而非错误；`bytes` 只统计 `minAgeDays` 超龄内容；
`keepDirectories` 命中的子树不计量也不删除；进程名只来自内存中的 `processes.top[].name`，命令行永不参与。

### 6.4 已知大资产标签 `src/rules/knownItems.js`（3.1）

逆向自 Mole 的 `AnalyzeKnownItems`，九类：WSL 发行版数据 / Docker WSL 磁盘 / 手机备份 / 本地 AI 模型权重 / 休眠文件 / 分页文件 / Windows.old / VirtualBox 虚拟机 / Hyper-V 虚拟硬盘。

- 权限边界：**只回答"这是什么"**。可清性归属仍然是 `config.spaceTargets` 的 `category`/`tier` 与 `assessDeletion()`；本模块不产生命中、不改 `actionId`、不改 tier，也不参与 `ruleVetoes`。接线点只有两处文字：`cleanup.tiers[].items[].knownItem` 与说明文本 `；识别为X`，以及勿动清单里的 `（识别为X）`。
- 三值口径：`isDirectory` 为 `null`（形态未知）时只走不依赖形态或名字唯一（`ext4.vhdx`、`Windows.old`）的分支；`VirtualBox VMs` 必须有子项清单且含 `.vbox` 才判定，缺清单返回未识别而不是猜。
- 容器关系：登记的发行版目录（devenv 从注册表读到的 `basePath`）与装它的一层容器都算 WSL 数据；向上最多两层，超过就不算，避免把 `C:\Users` 整片说成 WSL。

### 6.5 在场事实 `src/rules/presence.js`（3.1）

逆向自 Mole 的 `DisplayPresence`（`WM_POWERBROADCAST`/`PBT_POWERSETTINGCHANGE` 的 DWORD 在 `POWERBROADCAST_SETTING` 偏移 20；`WM_WTSSESSION_CHANGE` 的 `WTS_SESSION_LOCK/UNLOCK`）。本工程当前没有原生消息循环，因此：

- 采集：`system` 区块增加两个只读查询——`Get-Process -Name LogonUI`（锁屏推断依据）与 `root\wmi` 的 `WmiMonitorBasicDisplayParams.Active`（显示器电源状态）。两步各自独立成败，失败写 `errors`+`limits`。
- 语义：`sessionLocked`/`displayOn`/`away` 全为三值。查询失败或来源没上报一律 `null`，**未知不等于未锁屏、也不等于熄屏**；"来源没上报"的 limit 只由本模块写，查询失败的说法由采集步骤写，同一件事不写两遍。
- 权限边界：本模块不导出严重度、暂停或动作决策；巡检由任务计划程序在进程外触发，服务内只有窗口空闲退出计时器，没有可暂停的采样循环，所以**在场与否不参与任何暂停或降级**。将来接消息源时用 `applyMessage(state, msg)` 这个纯 reducer，不改判定口径；它只认 `GUID_MONITOR_POWER_ON`，其他电源设置变更（合盖、电源方案等）不驱动亮屏与否。

### 6.6 AI 数据治理规则 `src/rules/aiData.js` 与采集 `src/collectors/aiData.js`（3.3）

语义取自 Mole 0.14.0 的 `AIPathPolicy`/`AIOldVersions`/`AIRetention`/`AIPresence`（findings 06 与 04 §9），只做只读元数据。

- 纯函数：`TOOL_ROOTS`（21 个工具根）、`VERSION_ROOTS`（5 个版本根）、`shapeOf`（路径形状）、`isDenied`/`accepts`（拒绝表与判定顺序）、`isVersionCandidate`/`isVersionPayloadName`/`compareVersionNames`/`planKeep`（版本治理）、`parseLauncherScript`（只读文本）、`retentionFor`/`ageDays`/`isStale`（留存）。
- 判定顺序对齐 `AIPathPolicy.Accepts`：规范化 → cache-rule（`PathGuard.validateCachePath`）→ 拒绝表 → 形状 → `redirected` → `not a local fixed drive` → `cloud sync root` → `cloud placeholder` → allow。`driveKind`/`syncRoots`/`cloudPlaceholder` 由调用方注入；未知（null/undefined）不拒绝，也不当作已验证。云占位采用显式 `cloudPlaceholder=true` 表示确认是占位（Mole 的三态辅助在逆向记录里语义易读反，本实现取不歧义的一侧）。
- 采集预算：`config.ai.scanBudgetSec`（默认 25 秒）；版本目录每个最多 6 秒，超时 `complete=false`、`allocatedBytes` 保留已知下界或 null；会话最多 `sessionMaxFiles`/`sessionMaxDirs`（默认 2000/800），超限 `truncated=true`。
- `current` 判定：`current-link` 读链接；`launcher-script` 读 `.ps1` 里的 `versions[\\/]+<name>`；`running-process` 由本轮 `processes.data.procs[].exePath` 落在版本目录得出。`launcher-identity` 不读 PE 版本，因此 `pinVerified=false`，该根的旧版本不判定。
- 安全：`current` 未确认或版本目录为空时不产旧版本；运行中版本强制 `keep`；旧版本/超龄会话只进 `findings`（`section:'agents'`）与界面，不进入 `cleanup`，不产生动作；不读 JSONL、不打开 SQLite、不执行工具。

### 6.7 电池派生 `src/rules/battery.js`（3.3）

纯函数：`capacityHealth`、`healthPercent`、`powerFlow`、`isActivelyCharging`、`isCharged`、`powerWatts`、`batteryTime`、`statusLabel`/`statusCharging`、`severity`。输入 `number|null`，非法/缺失返回 `null` 或 `'unknown'`，不猜 0。采集侧的 `buildBattery` 见 §2.7；本模块不采样、不提权、不改电源设置。

### 6.8 进程结束 `src/actions/process.js`（3.4）

```js
P.eligibility(proc, { config, scan, selfPid })
// proc: { pid, name, exePath, createdAt }
// → { ok, reason }：拒绝 PID≤4、自身/父进程/子进程、缺 createdAt、缺 exePath、
//   Windows/Program Files/ProgramData、不在 processEndRoots/projectRoots/用户目录、
//   系统关键名、config.protectedNames、巡检 protectedHits。
P.candidates(scan, config, limit = 25)     // → [{ pid, name, createdAt }]
P.inspect(env, pid)                        // 只读：{ ok, found, data:{pid,name,exe,created}, error }
P.end(env, { pid, createdAt, force })      // 执行：先核对 CreationDate（±2s），再 CloseMainWindow() 或 Kill()
```

- 两个动作：`process.end`（温和）与 `process.force-end`（强制），`kind:'process'`、`risk:'high'`、`params {pid,name,createdAt}`。
- 温和结束没有主窗口/5 秒未退出即失败，不自动升级为强制；强制结束是 `Process.Kill()`，仍受同一套保护。
- 目标 `targets[].path` 为 `null`，不进入路径保护闸门；身份与保护在 `plan`/`execute` 重新核对。
- 无 `undo`/`rollback`；核验只把「进程不存在」或「PID 已被不同 CreationDate 的进程复用」视为原进程已退出；查询失败不算通过。
- `config.processEndRoots` 有值时替换默认的用户目录白名单（不是追加）；`config.projectRoots` 始终允许；系统目录、WindowsApps、系统关键进程、勿动名单始终拒绝。

### 6.9 AI 旧版本隔离 `ai.quarantine-old`（3.4）

- `params {rootId}`；`rootId` 必须是 `rules/aiData.VERSION_ROOTS` 中的非 `codex-standalone` 根。
- 实例来自 `agents.ai.versions.roots` 中 `pinVerified=true && oldCount>0` 的根；`available` 只做纯巡检检查，`plan` 重读版本根/current/pin、`planKeep`、`processesUnder`、`lockCheck`。
- 只移动旧版本（不是 current/上一版），目标 `<root>\.cm-quarantine\<stamp>\<name>`；同卷、可回滚；`PURGEABLE` 含 `ai.quarantine-old`，永久删除仍需 `quarantine.purge` 单独确认。
- 没有 current/pin 证据的根不出现实例、不可用；运行中版本不会被列为旧版本。

## 7. 服务与界面

- `src/server.js`：仅监听 `127.0.0.1`；启动时生成随机 token 注入 `index.html` 的 `<meta name="cm-token">`；除 `GET /api/ping` 外，所有 `/api/*` 需请求头 `X-CM-Token`；ping 只返回存活与 app 标识，不回传私密内容；校验 `Host` 为 `127.0.0.1:<port>`/`localhost:<port>`；POST/DELETE 若带 `Origin` 必须同源；静态文件防目录穿越。`GET /api/state` 返回 `apiVersion: 4`、`scanSchema: 2`。
- `GET /api/ping` 不需 token。`GET /api/state` 返回 `apiVersion: 4`、`scanSchema: 2`。`POST /api/scans` 接受 `{phases?, incremental?, elevatedReliability?, confirmText?}`；提权字段为 true 时必须精确确认 `采集磁盘可靠性计数`，且本次选择 health 阶段，否则 400。
- 其他 API：`GET /api/fix`（级别、默认级别、分级表）、`POST /api/fix/run`（`{level, dryRun, confirmText, expect}`；执行必须带与级别一致的短语和预演清单，否则 400）、`GET /api/history?limit=N`。`POST /api/jobs/:id/cancel` 只接受运行中的 `scan` 任务；已结束或非 scan 任务返回 400。
- 5.0 治理 API：`GET /api/ledger?scanId=`、`POST /api/ledger/decision {key,status,reason?,reviewAt?}`、`POST /api/ledger/init {confirmText}`、`GET /api/diff?from=&to=`、`GET|POST|DELETE /api/baseline`、`GET /api/scans/:id/evidence.md`、`GET /api/scans/:id/handoff.json`。
- 界面：`web/index.html` + `web/js/main.js` + `web/styles/`（四个 CSS 文件，`styles.css` 只做 `@import`），原生 JS，无框架、无 CDN。

## 8. 5.0 治理台账、差异与基线

### 8.1 发现身份与台账

- `src/rules/findingKeys.js`：`findingKey = section:id`；路径归一为反斜杠、去尾分隔符、小写；`pathsDigest` 是排序后路径的 SHA-256 前 16 位，`pathsSample` 最多 20 条。
- `src/governance/ledger.js`（纯函数）：`applyScan(ledger, scan, {now,maxPathsSample})`、`applyDecision(ledger,key,patch,{now,config,scan})`、`initFromScan`、`overlay`、`summarize`。
- 状态：`new | known | planned | accepted | resolved | reopened`。`new` 只表示本次巡检首次出现；下一次仍存在且未处理时自动转 `known`。消失只有在所属区块本次 `status:'ok'` 且未复用/未跳过/未取消时才转 `resolved`；否则只记 `lastNotMeasuredScanId`。
- 接受 `accepted` 必须有 `reason`（≤500 字）与 `reviewAt`（YYYY-MM-DD）；高风险最远 30 天、中 90、低/提示 365（`config.ledger.acceptedReviewDays`）。路径摘要/严重度变化置 `needsReview=true`；到期由 `overlay` 给 `reviewDue=true`。
- I5：台账 overlay 只供呈现/报告；`actions.checkAvailable`、`autofix.select`、`guard`、`keep`、`coverage` 均不读取台账。

### 8.2 存储

```text
state/
  ledger.json       { schema:1, updatedAt, entries: { [findingKey]: Entry } }
  ledger.log.jsonl  用户决策审计（只追加）
  baseline.json     { schema:1, scanId, label, note, at }
  ledger.lock       跨进程短锁
```

`Entry = { key,id,section,severity,title,status,firstSeenScanId,firstSeenAt,lastSeenScanId,lastSeenAt,
statusChangedAt,reason,reviewAt,needsReview,lastNotMeasuredScanId,pathCount,pathsDigest,pathsSample }`。
损坏的 `ledger.json` 备份为 `ledger.corrupt-<stamp>.json` 后以空台账恢复；写失败不阻塞巡检。`state/` 受 `CM_DATA_DIR` 覆盖，不进版本库。

### 8.3 差异与基线

- `src/governance/diff.js`：`diffScans(from,to,{now}) → diff.json`（schema 1）。只比较双方区块都 `status:'ok'`、未复用、未取消的发现；否则进 `findings.notMeasured` 与 `limits`，绝不把「未测」写成「消失」。
- 输出：`{schema,from,to,generatedAt,comparable,findings:{added,removed,changed,notMeasured},metrics:{counts,volumes,cleanup,git,ai,health},repos,spaceTargets,limits}`。未知值保持 `null`，差值为 `null`。
- 基线：`state/baseline.json` 只存一个 scanId；`runs.referencedRunIds` 会保留基线巡检，轮换不删除。基线不是清理授权。

### 8.4 修复面扩展（5.0）

- `cache.go-clean`：`kind:'cleanup'`、`risk:'medium'`、`tier:'B'`、manual；目标 `go-build-cache`（`%LOCALAPPDATA%\go-build`），计划用 `go env GOCACHE` 复核目录，命令 `go clean -cache`，不动 GOMODCACHE。
- `process.end` / `process.force-end` 计划新增只读 `explanation: string[]`：父链、进程组、启动项/计划任务/服务匹配与保护原因；只使用巡检已有证据，不读取命令行。
- `space.data.deliveryOptimization`：`{ok,count,totalBytes,files,filesTruncated,error,ms}`；成功时 `files[]` 最多 50 条（fileId/fileSize/fileSizeInCache/isPinned/status），不输出 SourceURL；失败时 `count/totalBytes=null`，并写 limit「不是 0」。**5.0 不提供删除动作**。

### 8.5 缓存动作补全（5.1.1）

- `cache.do-clean`：B 级、manual、不可回滚。`available` 读取 `scan.sections.space.data.deliveryOptimization`；计划通过只读脚本完整复查（不受报告前 50 条限制），把未固定且缓存字节大于 0 的 `FileId/bytes` 写入 `targets` 和指纹。`expectedGainBytes` 使用 `FileSizeInCache` 合计，不把原始下载大小当作释放量。权限、缓存字节、固定状态或清单完整性未知时阻断；不自动提权。
- DO 执行脚本先校验整个确认集合，再调用 `MSFT_DeliveryOptimizationFile.Delete(fileId, deletePinned=false)`；不得省略 `fileId`、不得清理计划外文件、不得忽略非零返回码。结构化结果保留 `deleted/failed/failures`，部分失败为 `failed`；核验完整重新枚举，按计划 ID 全部消失判定，不解析中文输出，也不因计划外的新下载误判失败。
- `cache.cargo-clean`：B 级、manual、不可回滚。目标 `cargo-registry` 默认 `%USERPROFILE%\.cargo\registry`，需要采集到 `cargo-cache` 的 `found/path`。计划核对目标与当前 `CARGO_HOME/registry` 一致、目标及 helper 无链接、来源可信、完整测量且 Cargo/Rust 空闲；目录身份、文件数、实测字节、helper 身份和绑定的 `CARGO_HOME` 参与指纹。
- Cargo 命令直接调用已验证的 `cargo-cache.exe --remove-dir registry`，显式传入计划的 `CARGO_HOME`，不借助可漂移的 Cargo 子命令解析；不安装 helper。核验 `index/cache/src` 均不存在或完整测得文件数为 0；零字节残留文件、权限错误、遍历未完或链接均不得报成功。保留 `bin`、Git 依赖、项目 `target/` 和 registry 根标记文件。
- 两项动作均遵循第 6 节统一的确认、占锁、现场指纹复核、执行与核验记录；台账不改变这些闸门，自动修复策略仍为 `manual`。

### 8.6 变化下钻（5.2）

`diff.json` 仍为 schema 1，只增字段；`diffScans` 额外输出：

- `repos`：`{comparable,completeBefore,completeAfter,counts,added[],removed[],changed[],unknown[],truncated}`。
  - 仓库身份用 `findingKeys.normalizePath(path)`；`changed[].changes` 取值 `dirty|tracked|untracked|conflicts|stash|branch|head|upstream|ahead|behind|worktree`，`before/after` 是只读摘要。
  - `counts = {added,removed,changed,dirtyAdded,dirtyRemoved,discoveredDirty,removedDirty,statusUnknown,notMeasuredAdded,notMeasuredRemoved}`；`dirtyAdded` 只统计双方都存在且由干净变脏的仓库，`discoveredDirty` 单列新发现即脏的仓库。
  - 只有双方 `discovery.truncated=false` 且 `summary.unchecked=0` 时才列出 `added/removed`；否则只记 `notMeasuredAdded/notMeasuredRemoved`（「至少」语义）。`statusOk:false` 或 `dirty:null` 进入 `unknown[]`，不参与变干净/变脏判断。变化/新增/不再发现每类最多 200 条，未知最多 100 条。
- `spaceTargets`：`{comparable,counts,targets[],added[],removed[],truncated}`。`targets[]` 为 `{id,label,path,before,after,delta,lowerBoundBefore,lowerBoundAfter,existsBefore,existsAfter}`；只有双方 `complete:true` 且 `allocatedBytes` 非空时才计算 `delta`，否则 `delta:null` 并写 `limits`。`delta>0` 表示目标增长。最多 30 条。
- 区块不可比时两个对象仍存在但 `comparable:false`、明细为空；如果区块级 limit 已经说明未实测，不再重复写细节 limit。

`renderSummary` 在「与上次相比」列出新增变脏仓库与前 3 个空间目标变化；`renderHandoffJson` 的 `diff.repos` 与 `diff.spaceTargets` 是同一份数据的裁剪版（路径 50、目标 20）；CLI `diff` 与窗口执行记录页显示完整表（窗口最多先展开 12 条，其余折叠）。
