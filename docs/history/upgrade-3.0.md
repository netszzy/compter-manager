# 多 Agent 巡检台 3.0 大版本升级计划

| 字段 | 值 |
|---|---|
| 作者 | （待填） |
| 日期 | 2026-10-18 |
| 状态 | Draft（已按第三轮设计评审修订） |
| 当前发布 | 2.0.8（`src/util.js` `TOOL_VERSION`） |
| 目标版本 | 3.0.0 |
| 仓库 | `E:\cc\compter_manager` |

消费方判断契约版本只读 `scan.schema` / `apiVersion`，**禁止**用 `toolVersion.startsWith('3.')` 推断 schema。PR1–PR8 写出的 `schema: 2` 文件在 `TOOL_VERSION` 仍为 2.0.8 时合法。

---

## Overview

2.x 已经把「只读七阶段巡检 → 分析分级 → 计划 → 逐字确认 → 指纹复核 → 闸门 → 执行 → 核验」做成可复现代码。3.0 **不重写这条链**，也不另起产品。一次完整巡检在本机实测 **588710 ms**（`runs/20261017-215253/summary.json`），其中 `space.durationMs` **564910**。采集器虽然收到 `ctx.previousScan`（`src/scan.js` → `util.createContext`），**没有任何采集器读取它**；局部重扫只是整段 `reusedFrom` 拷贝。契约写着 `schema: 1`，字段却已在 2.0.0–2.0.8 悄悄膨胀，且 `docs/CONTRACT.md` §6.2 的 `history.jsonl` 行格式与 `src/history.js` `metricsOf()` 实际输出不一致。

3.0 的一句话能力跃迁：

> **把一次性巡检窗口升级为可重复、可增量、可对照历史的本机治理运行时：契约升到 `scan.schema` 2；space 的长尾（本机 `pnpm-store-e` 300 s、E: 上的 `buildScan` 根约 241 s）在「本 tick 实采了 system、该单元所在卷静默、该单元 `measuredAt` 未超 TTL」时沿用上次结果（含 time-budget 下界；`buildScan` **按根**跳过发现与测量）；历史差值变成发现；源规格缺口进入采集/分析；playbook 收敛为 autofix。服务仍然只监听 127.0.0.1，空闲约 150 s 退出，安全边界只收紧不放宽。**

可验证（与谓词同一句话，**不承诺数秒**）：

1. 读 `runs/20261017-215253/scan.json`：`pnpm-store-e.ms === 300166` 且 `complete === false` 且 `truncatedReason === "time-budget"`；构建目录 evidence `ms === 240604`，note「7 个根，访问 6947 个目录」；`config/audit.config.json` `buildScan.roots[6] === "%USERPROFILE%\\Documents\\Codex"`（本机展开在 **C:**），前六个根在 **E:**。这是默认增量必须能跳过的两段长尾（pnpm-e 整段 + E: 六根的发现/测量）。
2. 在 E: `freeBytes` 相对该次变化 &lt; `incrementalVolumeQuietGiB`（0.5）、各跳过单元的 `measuredAt` 年龄 &lt; `incrementalMaxAgeHours`（6）、本 tick `system` 为实测、C: 不静默时：默认 `scan` 跳过 `pnpm-store-e` 与 **E: 六根** `buildScan`（`freshness === 'volume-stable-reuse'`），**仍**对 C: 的 Codex 根跑发现+测量（秒级，不是 241 s）。整次墙钟约 **1 分钟**（其它阶段 ~25 s + C: 快目标 ~25 s + Codex 根 rediscovery + 不跳的 `codexStandalone`）。`SpaceData.configHash` 有值。
3. E: 不静默或 `--full` 时，pnpm-e 与 E: 构建根仍会跑满预算，整次约 **9–10 分钟**。窗口副文案必须写这两档，不得写「数秒」，也不得把「E: 静默、C: 不静默」写成会重跑 241 s。
4. `schema: 1` 的旧 `runs/<id>/scan.json` 经 `loadScan` 可打开（内存 `schema === 2` 且 `schemaMigratedFrom === 1`）。迁移后无 `measuredAt` / `configHash` / `buildDiscovery` ⇒ 不能跳，直到一次 schema 2 实测。
5. CLI `playbook safe --confirm 执行安全优化` 与 `--confirm 执行安全修复` 都能进 `runFix('safe')`；JSON 为 `kind:'fix'`，不再输出 `resolved`/`appeared`。

---

## Background & Motivation

### 产品与硬约束（3.0 不得打破）

本机 Windows 11 窗口工具：把多 AI Agent 只读巡检固化成可复现代码。技术栈仍是 Node 24 标准库 + PowerShell 7（`C:\Program Files\PowerShell\7\pwsh.exe`，永不 `powershell.exe`）+ 系统自带 Edge 应用窗口。零第三方依赖。巡检严格只读；唯一允许写入 `runs/`、`logs/`、`reports/`、`.tmp/`。Git 只经 `util.git()`，强制 `--no-optional-locks`，白名单子命令。变更只能走动作生命周期。本地服务仅 `127.0.0.1`，随机 token、Host 校验、同源、CSP。`/api/ping` **无** token（写作当时位于 `src/server.js` 375–378 行，行号会随版本漂移，请按 `/api/ping` 分支定位）；其余 `/api/*` 要 `X-CM-Token`。3.0 须把这条 ping 例外写进 `docs/CONTRACT.md` §7，还清 2.x 文档债。

这些约束写在 `README.md`、`docs/CONTRACT.md` §0、`docs/WORKFLOW.md`。3.0 若要破其中任何一条，必须作为 Key Decision 并给出替代与否决理由。**本设计不破。**

### 2.x 现状（已对照代码）

版本线见 `CHANGELOG.md`。编排与契约：

| 层 | 路径 | 现状 |
|---|---|---|
| 编排 | `src/scan.js` | `schema: 1`，七阶段 `system → processes → devenv → agents → git → space → health`；未选阶段整段拷贝上次并标 `reusedFrom`（86–89 行）；选中阶段每次写本 tick `startedAt`（106–109 行） |
| 采集 | `src/collectors/*.js` | 只读；`ctx.previousScan` 传入但采集器零读取；采集器互相看不见本 tick 兄弟阶段 |
| 分析 | `src/analysis.js` | `analyze(scan, config)` 两参纯函数；已有 info 发现 `shared-disk-E:-F:` / `shared-disk-D:-K:`；`disk-reliability-unknown` 在 `isAdmin===true` 时写「控制器或驱动不提供」（695–697 行） |
| 报告 | `src/report.js` | 九节中文报告；`ensureAnalysis` 在 `scan.analysis` 已合法时 **不** 再分析 |
| 动作 | `src/actions/{catalog,index,guard,quarantine}.js` | `findLockers` 吃文件路径列表，`timeoutMs: 120000` **写死**、不读 `opts.timeoutMs`（`guard.js` 317 行）；`processesReferencing` 写死 60000（382 行）；计划层 `walk` + `lockCheck`；`.next` 另走 `processesReferencing` |
| 一键修复 | `src/autofix.js` | 级别硬规则；每项复扫自愈；显式 skip `pane.trial-checklist`；`CONFIRM.safe === '执行安全修复'` |
| 旧预案 | `src/playbook.js` | 整批后复扫、写 `*-optimize-safe.md`；返回 `resolved/appeared/remaining`；确认短语「执行安全优化」（87–88 行） |
| 历史 | `src/history.js` | `findings.high` 来自 findings 数组计数；卷对象无 `sizeBytes` |
| 服务 | `src/server.js` | 有 running job 则不清 idle strike；playbook 确认门 312 行只认 `pb.confirmPhrase` |
| 配置 | `config/audit.config.json` | `keepRuns: 20`，`idleExitSeconds: 150`，`entryScanMaxAgeHours: 6`（只约束入口动作）；`buildDirMinBytes: 524288000`（19 行）；`discoverySkipDirs`（387 行）；`buildScan.roots` 七个，第六个索引为 `%USERPROFILE%\Documents\Codex`（549–558 行） |
| 工作流 | `.claude/workflows/pc-audit.js` | `node src/cli.js scan` **无** `--full`。`pc-optimize.js` 已用 `fix` |
| 健康 | `src/collectors/health.js` | `PS_HEALTH` 把 reliability 与 physical/events/gpu 绑在同一次 pwsh（29–41 行）；`buildHealthData` 吃 `{ deviceId, ok, temperature, temperatureMax, powerOnHours, readErrorsTotal, ... }`（125–138 行） |
| 子进程 | `src/util.js` | `run` / `pwsh` 为 `windowsHide: true`（70 行）；超时与 abort 走 `killTree` → `taskkill /PID /T /F`（29–36、81–82 行） |

### 本机墙钟证据（`runs/20261017-215253`）

| 阶段 / 分项 | duration / ms | complete | 备注 |
|---|---:|---|---|
| 整次巡检 | 588710 | | summary.json |
| system / processes / devenv / agents / git / health | 8906 / 5008 / 1887 / 2431 / **3402** / 2159 | ok | git 含 worktree 测量，3.0 **不**为这 3 s 做跳过 |
| space 合计 | **564910** | | |
| `pnpm-store-e` | **300166** | **false** `time-budget` | 214611 个文件；`denied: 0` |
| 构建目录发现+测量 | **240604** | `buildSummary.*.complete: false` | 7 根、6947 目录、40 候选、3 个达阈值（均在 **E:**）；**没有**「发现达到时间预算」limit，发现本身完成 |
| `uv-cache` | 12028 | true, denied 0 | 已完整，但本来就快 |
| `npm-cache` / `pnpm-store-c` / `user-temp` | 2417 / 4842 / 4185 | true（temp 有 denied 3） | C: |
| `windows-temp` | 0 | **false**, truncatedReason **null**, denied 1 | 权限未知，**禁止**当 time-budget 下界复用 |
| 三个达阈值的 `buildDirs` | 35566 / 22846 / 2282 | true | 路径均 `E:\...` |

`space.js` `run()` 串行三类工作：`measureTarget` × N、`buildScan`、`codexStandalone`。`discoverBuildDirs` 今日用**一个队列扫全部根**（`space.js` 119–183 行）。3.0 必须改成可按根过滤 `cfg.roots`，否则 C: 上一个 Codex 根会拖住 E: 六根的 241 s。

### 痛点（有代码证据）

1. **契约已经在撒谎。** `scan.schema` 仍是 1，但 2.0 起加了 `health`、`startup.enabled` 等。CONTRACT §6.2 与 `metricsOf()` 漂移。
2. **「重新巡检」不是治理循环，且 naive 增量跳不过长尾。** 见上表。全根静默谓词同样跳不过：第七根在 C:。
3. **双路径。** playbook 与 autofix 的 safe 级 picks 在当前样例上碰巧相等，实现不同。薄封装会破 CLI JSON / 确认门 / 测试；`runPlaybook` 与 `runFix` 确认短语不是同一句（`playbook.js` 22 vs `autofix.js` 19）。
4. **源规格第九节缺口仍在采集层。** 句柄只在计划层；保护清单写死 E:/F: D:/K:；可靠性计数要求整进程管理员。
5. **安全边界 2.x 已经正确，3.0 不能放宽。** `MANUAL_KINDS` 含 install/uninstall/cleanup/purge/env/registry/service。

### 为什么必须是 3.0 而不是 2.0.9

2.0.8 是信息架构打磨。3.0 要有意破坏 `schema: 1` 的「字段可以悄悄加」惯例，并把 space 长尾从「每次必跑满预算」变成「可证伪地按卷、按根沿用下界」。这不是 UI 抛光，也不靠「数秒」营销句。

---

## Goals & Non-Goals

### 3.0 必做（破坏性 + 跃迁）

1. **`scan.schema` 2 + 内存迁移。** 新巡检写 schema 2；读取 schema 1 只在内存里 `migrateScan()`，**永不回写**旧 `runs/<id>/scan.json`。未知 schema 不编造 freshness。同步 CONTRACT、夹具、消费方。CONTRACT §7 补 ping 例外。
2. **增量复扫（可证伪，默认开，墙钟诚实）。** 扩展 `createContext`：注入本 tick 的 `currentVolumes` 与 `systemMeasuredThisTick`。space **按目标 / buildScan 根 / codexStandalone 三张表**跳过。`buildScan` **按根**跳过发现与测量。TTL 用每单元 `measuredAt`，不用 section `startedAt`。Git **不**跳过 `status`，也 **不**在 3.0 跳过 linked worktree 测量。
3. **历史差值 → 发现。** `analyze(scan, config, historyTail?)`。`trend-*` 可并入 `findings`，但 `metricsOf.findings.high` **排除** `id` 前缀 `trend-`。不设 `trend-high-findings`。
4. **覆盖缺口进入采集/分析。**
   - 句柄：对**本 tick 重测**的 A/B target 与 `buildDirs`，`walk({ budgetMs: min(15000, remaining) })` + `findLockers(..., { timeoutMs: remaining })`；`next-build` 额外 `processesReferencing(..., { timeoutMs })`。space 占用总预算 30 s（含 walk）。须改 `findLockers` / `processesReferencing` 使 `opts.timeoutMs` 传入 `pwshJson`。沿用的 occupancy **不**生成 `occupancy-locked-*`。
   - 备份身份：`analysis.backupIdentity`；保护清单动态读组，删除写死文案。
   - 可靠性计数：已是管理员则进程内 `U.run(U.PWSH, ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File', repoPs1, '-OutFile', absJson])` + `U.readJson`（不弹 UAC，禁止 `pwsh`/`pwshJson`）；仅 `isAdmin===false && ctx.elevatedReliability` 走 `elevated.js`。`buildHealthData` 在 reliability 步完成前不把缺数组当失败。只走**新 scan**，不 merge 旧文件。
5. **`playbook` 适配器契约。** `ACCEPT` 在 `runPlaybook` 内（CLI 与 API 同一函数）。窗口去掉优化预案。CLI JSON 有意破坏。`pc-audit.js` 改为 `scan --full`。

### 3.0 可做（同一主题）

- 用户确认后的当前用户计划任务（kind `schedule` ∈ `MANUAL_KINDS`）。默认 **3.1**（Open Question 4）。
- `agents`/`devenv` PATH 指纹跳过 `--version`：**3.1**，无 3.0 PR。
- 总览新鲜度列：进 PR8。
- `history.jsonl` 可选归档：3.1。

### 明确不做（3.1 或永不）

| 项 | 原因 |
|---|---|
| 插件市场、云同步、多用户、遥测上传 | YAGNI，外传需批准 |
| Electron / Tauri | 硬约束是 Edge 应用窗口 |
| 常驻守护 / 取消空闲退出 | 150 s 退出是资产 |
| 默认扫描 WSL/Docker 内部 | 会启动发行版或越权 |
| 验证应用登录 / 模型调用 / 完整 GUI | 源规格已标未验证 |
| 全盘无限递归发现 Git | 有界扫描是规格 |
| 整进程提权跑巡检 | 只收紧不放宽 |
| cache/purge/install/uninstall/env/registry/service/high/无回滚 进自动级别 | 2.0 硬规则 |
| 改隔离根 `<盘符>:\.cm-quarantine\` | 2.0.1 回归 |
| 凭据正文；CommandLine 落盘 | CONTRACT §0 |
| npm 包 / USN Journal | 零依赖；USN 常要提权 |
| 用目录 mtime 或 git index mtime 跳过 | 会漏检 |
| 3.0 跳过 git linked-worktree `fsmeasure` | 本机 3 s，干扰增量叙事 |
| 已是管理员仍 `Start-Process -Verb RunAs` | 多余弹窗；进程内可跑同一脚本 |

---

## Key Decisions

1. **主题是治理运行时，不是新壳、不是调度器。** 每次 `runScan` 是一次 tick。服务照样空闲退出。
2. **`schema` 升到 2，旧文件只读迁移、不回写。** 判断 schema 只看 `schema` 字段。
3. **空间增量：卷自由字节静默 + 每单元 `measuredAt` TTL + 本 tick system 实采；允许复用 time-budget 下界。** 否决目录 mtime / git index mtime。section `startedAt` 只表示本 tick 阶段墙钟，**不**参与复用年龄。`windows-temp` 那种 `complete:false && truncatedReason==null` **永不复用**。
4. **Git 3.0 全量 `discover + status + stash`。** 不跳 worktree 测量。
5. **API 不引入 `/api/v2` 前缀。** `GET /api/state` 增加 `apiVersion: 2`、`scanSchema: 2`。
6. **playbook 是 `runFix('safe')` 的适配器，不删 CLI 命令。** `ACCEPT` 放在 `runPlaybook`：**两句**都过门，然后内部 map 成 `F.CONFIRM.safe`。server 用同一 `ACCEPT` 做 HTTP 400，**不再**先 map 再传入。挑选委托 `F.select`。CLI JSON 改为 fix 形状（有意破坏）。
7. **可靠性计数：已管理员进程内采集；非管理员才一次性 UAC。** 不提权服务进程。`.ps1` 契约统一为 `-File` + `-OutFile`，计数只从文件 `U.readJson`，永不 `JSON.parse(stdout)`。进程内：`U.run(U.PWSH, ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File', repoPs1, '-OutFile', absJson], { timeoutMs: 120000 })`。**禁止**用 `util.pwsh` / `pwshJson` 跑这份 `.ps1`。UAC：`elevated.js` 的 `Start-Process -Verb RunAs`（`windowsHide: false` + `killTree`），成功后只 `U.readJson`，不要再 `U.run`。`health.isAdmin` 仍是采集进程身份。脚本源锁定 `src/collectors/reliability.ps1`。
8. **句柄：walk 抽样 + findLockers，只存 pid/name；next-build 加 processesReferencing。** 总预算 30 s（含 walk）。`findLockers` / `processesReferencing` 必须把 `opts.timeoutMs` 传进 `pwshJson`（缺省仍 120 s / 60 s，保持动作层）。失败 = unknown。
9. **隔离根、闸门、互斥、确认短语机制保持。**
10. **安全只收紧。** 跳过条件失败则重测。kind `schedule`（若做）∈ `MANUAL_KINDS`。
11. **默认增量开启，墙钟按按根谓词验收。** E: 静默、C: 不静默（常见）约 **1 分钟**（跳过 pnpm-e 300 s 与 E: 构建根 ~241 s；C: Codex 根仍 rediscovery，秒级）。双静默约 30–40 s。E: 不静默仍约 9–10 分钟。`pc-audit` 强制 `--full`。
12. **零依赖、PS7、Edge 壳、只写四目录。**
13. **freshness 是 per-target / per-buildDir / per-buildScan-root。** section 级只允许 `measured | mixed | volume-stable-reuse | user-reuse`。合成时 **排除表 3**（3.0 明确不跳的 `codexStandalone`）。
14. **三张 skip 表。** 表 1 targets；表 2 **按根**（不是全根静默才整段跳）；表 3 `codexStandalone` 3.0 不跳。禁止「跳过发现、只重测旧路径」——对**不静默**的根必须 rediscovery。
15. **任何 space 跳过都要求本 tick `system` 为实测**（无 `reusedFrom`）。`--phases space` 不含 system ⇒ space **不跳**。
16. **占用查询只跑在本 tick 重测的对象上**；沿用块不发射 `occupancy-locked-*`。PR3 依赖 PR2。
17. **根 → 卷字母：** `letter = (path.parse(U.expandPath(root)).root.match(/^([A-Za-z]):/) || [])[1]`，再与 `volumes[].letter` 做 `${L.toUpperCase()}:` 比较（`system.js` `normLetter` 产出 `C:`）。展开失败、非 `X:` 固定盘、卷不在 `currentVolumes`、`freeBytes` 非有限 ⇒ 该根 **不静默**。

---

## Proposed Design

### 3.0 运行时（仍可空闲退出）

```mermaid
flowchart LR
  subgraph trigger [触发]
    UI[窗口 重新巡检]
    CLI["cli.js scan"]
    AUDIT["pc-audit --full"]
  end
  subgraph tick [一次治理 tick]
    SYS["实采 system → ctx.currentVolumes"]
    INC[space 按三张表增量]
    AN[analyze 一次 含 trend]
    HIST[追加 history.jsonl]
    OUT[scan.json schema 2]
  end
  UI --> tick
  CLI --> tick
  AUDIT -->|"incremental=false"| tick
  SYS --> INC --> AN --> HIST --> OUT
```

窗口服务：`node src/server.js --auto-exit`，心跳 20 s，空闲约 150 s **且无 running job** 才退出。UAC 必须发生在 scan job 内。计划任务（3.1）不保活服务，只跑 CLI。

### ctx 扩展（数据流）

`src/util.js` `createContext` 现签名只有 `previousScan`。3.0：

```js
function createContext({
  config, phase, onEvent = () => {}, signal,
  previousScan = null,
  incremental = false,
  currentVolumes = null,          // 本 tick system.data.volumes；非实测则为 null
  systemMeasuredThisTick = false, // system 无 reusedFrom 且 status 非 error/skipped 且 data 非 null
  elevatedReliability = false,
} = {}) { /* 字段原样挂到 ctx */ }
```

`src/scan.js` 在创建 **space** 的 ctx 之前读取已经写入的 `scan.sections.system`：

- 若本 tick 跑过 system 且无 `reusedFrom`：`systemMeasuredThisTick=true`，`currentVolumes=system.data.volumes`。
- 否则两者为 false/null，space 采集器 **禁止**跳过。

编排器只注入数据；`shouldReuse*` 纯函数在 `src/incremental.js`，由 `space.js` 调用。`ctx.previousScan` 对 space 仍是**上一份完整 scan**（`latestScan`）。

### 增量：公共前置与三张表

```mermaid
sequenceDiagram
  participant U as 用户/CLI
  participant S as scan.runScan
  participant SYS as collectors/system
  participant SP as collectors/space
  participant I as incremental.js
  U->>S: incremental=true, phases 含 space
  alt phases 不含 system
    S->>SP: systemMeasuredThisTick=false
    Note over SP: 不跳过，整段测量
  else phases 含 system
    S->>SYS: 实采 volumes
    SYS-->>S: freshness=measured
    S->>SP: currentVolumes + systemMeasuredThisTick=true
    SP->>I: shouldReuseSpaceTarget / shouldReuseBuildRoot
  end
```

**公共前置（任一 space 跳过都要满足，否则重测）：**

1. `ctx.incremental === true`
2. `ctx.systemMeasuredThisTick === true` 且 `ctx.currentVolumes` 为数组
3. 上次 `sections.space` 存在、`status !== 'error'`、有 `data`
4. **该单元** `measuredAt` 为可解析 ISO，且 `now - Date.parse(measuredAt) < incrementalMaxAgeHours * 3600e3`。缺 `measuredAt` ⇒ **不跳**。section `startedAt` / `prevScan.finishedAt` **不**用于 TTL。
5. `prev.data.configHash` 为 64 位 hex，且等于本次 `U.hash(U.stableStringify(spaceConfigSubset(config)))`。缺字段（schema 1 迁移）⇒ **不跳**。
6. 所涉卷的 `freeBytes` 两边都是有限数字，且 `|Δ| / GiB` &lt; 该卷阈值。系统盘（`letter` 等于 `%SystemRoot%` 所在盘，通常 `C:`）用 `incrementalSystemVolumeQuietGiB`（默认 **2**）；其它卷用 `incrementalVolumeQuietGiB`（默认 **0.5**）。未知自由字节 ⇒ 该卷不静默。

`spaceConfigSubset`（写进 CONTRACT）：

```js
{
  spaceTargets: config.spaceTargets,
  spaceDefaults: config.spaceDefaults,
  buildScan: config.buildScan,
  codexStandalone: config.codexStandalone,
  discoverySkipDirs: config.discoverySkipDirs,
  thresholds: {
    buildDirMinBytes: config.thresholds.buildDirMinBytes,
    incrementalVolumeQuietGiB: config.thresholds.incrementalVolumeQuietGiB,
    incrementalSystemVolumeQuietGiB: config.thresholds.incrementalSystemVolumeQuietGiB,
    incrementalMaxAgeHours: config.thresholds.incrementalMaxAgeHours,
  },
}
```

`SpaceData.configHash`：**每次** space 实跑（含内部跳过）都写入**本次**重算值；比较用 **prev** 的字段。跳过 note 可重复该哈希，但谓词只读字段。

`volumeLetterOf(absOrConfigRoot)`：

```js
function volumeLetterOf(p) {
  const abs = U.expandPath(p);
  if (!abs || /%[^%]+%/.test(abs)) return null; // 展开失败
  const m = /^([A-Za-z]):/.exec(path.parse(abs).root);
  return m ? `${m[1].toUpperCase()}:` : null;     // UNC / 无盘符 → null → 不静默
}
```

#### 表 1 — `targets[]`（`shouldReuseSpaceTarget`）

跳过时拷贝整个 Measure，**原样拷贝 `measuredAt`**，不跑 `fsmeasure`，不跑 occupancy。

| 上次状态 | 跳过？ | freshness | limits |
|---|---|---|---|
| `complete===true && denied===0` | 是（公共前置过，TTL 用该 target 的 `measuredAt`，卷用该 path 的 letter） | `volume-stable-reuse` | 「沿用巡检 {id}：{letter} 可用空间变化 {Δ} GiB &lt; 阈值；测量于 {measuredAt}」 |
| `truncatedReason==='time-budget' && denied===0 && Number.isFinite(allocatedBytes)` | **是** | `volume-stable-reuse` | 必须含「这是下界，未重测；完整重测用 --full」 |
| `complete===false && truncatedReason==null`（如 windows-temp 权限） | **否** | `measured` | 保持 2.x 未知口径 |
| `truncatedReason==='aborted'` / 路径变更 / 上次无此 id / 无 `measuredAt` | **否** | `measured` | |
| `denied>0` 且非「完整+denied=0」 | **否** | `measured` | user-temp denied 3，仅 4 s |

实测时 `measuredAt = nowIso()`，`freshness = 'measured'`。

#### 表 2 — `buildScan` **按根**（`shouldReuseBuildRoot`）

现行 `discoverBuildDirs` 把七个根放进**同一个 BFS 队列**。3.0 改为：对每个 `config.buildScan.roots[]` 独立判断。实现上调用现函数时传入 `cfg = { ...cfg, roots: [thisRoot] }`（或一次传入不静默根列表），再按 `U.isInside(expandedRoot, candidate.path)` 归属。

schema 1 迁移 `buildDiscovery: null` ⇒ **所有根都不能跳**，直到一次 schema 2 实采写下 per-root 块。

**跳过该根**（公共前置过，且）：

- `prev.buildDiscovery.roots` 有匹配项（按 **config 字符串** `configRoot` 相等，不是展开路径）
- 该根 `truncated === false`
- 该根 `measuredAt` 过 TTL 检查
- `volumeLetterOf(configRoot)` 对应卷静默

则：

- **不**对该根跑 BFS，**不**重测该根下任何 candidate
- 拷贝该根记录（含 `candidates[]`、`summaries[]`、`measuredAt`），`freshness = 'volume-stable-reuse'`
- 拷贝 `buildDirs[]` 中 `U.isInside(expandedRoot, d.path)` 的项（含其 `measuredAt` / occupancy 展示字段）

**不跳过该根**（truncated、卷不静默、缺记录、TTL 过期、configHash 失败……）：对该根跑 `discoverBuildDirs` + 测量其 candidate（受剩余 `timeBudgetSec`，默认 240 s 只分给**本 tick 要 rediscovery 的根**）。新 candidate 全部测量（含 `summaryOnly`）。`measuredAt = nowIso()`，`freshness = 'measured'`。这不是「跳过发现、只重测旧路径」。

合并：

- `buildDirs` = 各根保留/新测的非 summaryOnly 且达 `buildDirMinBytes` 的项，按 `allocatedBytes` 降序
- `buildSummary` = 按 kind 把各根 `summaries[]` 的 count/bytes 相加；`complete` = 该 kind 在每个根都 complete
- 总 `buildDiscovery.truncated` = 任一根（含沿用）`truncated===true`
- limits：静默根写「{configRoot} 发现沿用巡检 {id}；该根上新出现的 target/.next 在卷静默期间可能未纳入」

本机常见路径：E: 六根全部跳过，只 rediscovery `%USERPROFILE%\Documents\Codex`。参考 run 三个达阈值 `buildDirs` 全在 E:；C: Codex 根相对 6947 目录是小根，墙钟按 **秒级** 计，不把 241 s 算进常见路径。

`buildDirs[].freshness` 跟它所在根走。

#### 表 3 — `codexStandalone`

3.0 **不跳过**。体积小。**不参与** section 级 freshness 合成。

#### section 级 `space.freshness`

**skip-eligible 单元** = 每个 `targets[]` 项 + 每个 `buildDiscovery.roots[]` 项。表 3、occupancy、`buildSummary` **排除**。

```
若 整段 user-reuse（用户未选 space）→ user-reuse
否则若 skip-eligible 非空且全部 freshness===volume-stable-reuse → volume-stable-reuse
否则若 skip-eligible 里同时有 reuse 与 measured → mixed
否则 → measured
```

因此双静默时 section 可达 `volume-stable-reuse`（Codex 版本目录虽实测也不挡）。C: 目标重测 + E: pnpm-e / E: 构建根沿用 → `mixed`。`mixed` 时 section.limits 列出未重测的 target id 与 `buildScan:{configRoot}`。

分析层：仅当 section `reusedFrom`（user-reuse）时沿用「不是本次实测」旧句；`volume-stable-reuse` / `mixed` 用新句。**不要**给 volume-stable 标 `reusedFrom`。

`history.jsonl`：`freshness.space` 用 section 级标量；`spaceReusedIds: string[]`（target id 加 `buildScan:{configRoot}`）。

### 本机默认增量墙钟估算

假设相对 `20261017-215253`、各单元 `measuredAt` &lt; 6 h、`configHash` 一致、system 本 tick 实采。谓词 = 表 1 + **按根**表 2。

| 情景 | 跳过 | 仍跑 | space 估算 | 整次估算 |
|---|---|---|---|---|
| E: 静默，C: 不静默（常见） | pnpm-e 300 s；E: 六根 buildScan ~241 s | C: 快目标 ~25 s；C: Codex 根 rediscovery 秒级；codexStandalone | ~30 s | **约 1 分钟**（+其它阶段 ~25 s） |
| E: 与 C: 都静默 | 上者 + C: 快目标 + C: Codex 根 | 仅 codexStandalone（不计入 section freshness） | 数秒级 space + codex | **约 30–40 s** |
| E: 不静默 | 不跳 pnpm-e 与 E: 构建根 | 长尾 | ~540 s+ | **约 9–10 分钟**（与 2.x 同级） |
| `--phases space` 无 system | 全部不跳 | 全量 space | ~565 s | 只跑 space 仍数分钟 |
| `--full` | 不跳 | 全量 | ~565 s | ~10 分钟 |

验收用：「E: 静默、C: 不静默时 `pnpm-store-e` 与 E: 六根为 `volume-stable-reuse`，C: Codex 根为 `measured`，space 远低于 564910 ms」。禁止「数秒」。禁止把常见路径写成 5 分钟——那是全根谓词的后果，本设计不采用全根谓词。

### schema 2 与兼容读路径

```mermaid
flowchart TB
  S1["磁盘 schema 1"] --> R[readJson]
  S2["磁盘 schema 2"] --> R
  SX["schema 缺失或其它"] --> R
  R --> V{schema}
  V -->|1 或缺失当 1| M[migrateScan]
  V -->|2| MEM[内存 schema 2]
  V -->|其它| ERR["返回对象 + loadError/analysis.error；不填假 freshness"]
  M --> MEM
```

`migrateScan(s)`：

- `schema === 2`：原样返回。**不**给缺 `freshness` 的 section 填 `measured`。缺 freshness 时：有 `reusedFrom` ⇒ `user-reuse`，否则视为未知、分析按 2.x `reusedFrom` 文案。
- `schema === 1` 或字段缺失但能认出是本工具 scan（有 `id` 与 `sections`）：浅拷贝；`schema: 2`；`schemaMigratedFrom: 1`；各 section `freshness = reusedFrom ? 'user-reuse' : 'measured'`；`options.incremental = false`；缺 `health` 填 skipped + limit「schema 1 无 health」。不编造 occupancy / trend / reliability。`buildDiscovery: null`，`configHash: null`，各 target / buildDir **不**填 `measuredAt`（缺则增量不跳）。
- 其它：`loadScan` 返回对象，设 `loadError`，`analysis = { error: loadError }`。UI 只展示错误，不填假数字。

`tests/actions.test.js` 等手写 `schema: 1` 不经 `loadScan` 的可以继续用 1。`tests/analysis.test.js` 的 `assert.equal(s.schema, 1)` 必须改。`web/app.js` 不得依赖 `schema===1`。

PR1 还债：CONTRACT §6.2 与现行 `metricsOf()` 对齐；schema 2 **开始**让 `metricsOf` 抄 `volumes[].sizeBytes`（旧行 null）；CONTRACT §7：`/api/ping` 无需 token。

### 历史趋势变成发现

`analyze(scan, config, historyTail?)` 第三参由 `runScan` 在**唯一一次** `analyze` 前注入。`report.ensureAnalysis` 已有「合法则原样返回」。禁止第二条路径用无 history 的 `analyze` 覆盖 `scan.analysis`。

| id | 条件 | severity |
|---|---|---|
| `trend-volume-drop-<letter>` | freeBytes 下降 ≥ `trendVolumeDropGiB`（20） | medium |
| `trend-disk-errors` | `health.diskEventErrors` 增加 ≥ 1 | high |
| `trend-unhealthy-disks` | `unhealthyDisks` 增加 ≥ 1 | high |
| `trend-dirty-repos` | `dirtyRepos` 增加 ≥ `trendDirtyRepoJump`（10） | info |

**不**做 `trend-high-findings`。`alerts` 并入 `findings`。`metricsOf` / `compare` 的 `findings.high|medium|low` **不计** `id.startsWith('trend-')`。抑制：首次巡检、字段非有限数字、对应阶段本次与上次都是 `user-reuse`。默认增量（system 实采 + space 复用）**可以**出卷/磁盘趋势。

### 句柄占用采集

文件列表不得对 `pnpm-store-e`（21 万文件）全量 readdir。与 `catalog.js` 1242–1250 同一抽样，但 **超时必须可注入**（今日 `guard.js` 317 / 382 行写死，不改则 30 s 硬顶是空话）：

```js
// PR3：缺省保持动作层
async function findLockers(files, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 120000;
  // ...
  const r = await pwshJson(RM_SCRIPT, { input: JSON.stringify(pick.files), timeoutMs });
}
async function processesReferencing(dirs, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 60000;
  const r = await pwshJson(REF_SCRIPT, { timeoutMs, env: { ...process.env, CM_NEEDLES: JSON.stringify(needles) } });
}
```

space 侧（30 s 是整段占用查询的墙钟预算，**不要**对同一 `t0` 做两次 `remaining -= (now - t0)`——walk 5 s + RM 3 s 会被算成 13 s）：

```js
const OCCUPANCY_BUDGET_MS = 30_000;
const occupancyStarted = Date.now(); // 本 tick 占用查询开始，跨所有重测对象
const remaining = () => Math.max(0, OCCUPANCY_BUDGET_MS - (Date.now() - occupancyStarted));

for (const obj of measuredObjects) {
  if (remaining() < 1000) {
    obj.occupancy = { ok: false, lockers: [], error: 'occupancy-budget', /* ... */ };
    continue;
  }
  const walkMs = Math.min(15000, remaining());
  const w = await walk(obj.path, { budgetMs: walkMs, sampleLimit: 500, signal: ctx.signal });
  if (remaining() < 1000) { obj.occupancy = { ok: false, /* ... */ }; continue; }
  const occ = await guard.findLockers(w.samples, { pwshJson: U.pwshJson, timeoutMs: remaining() });
  if (obj.kind === 'next-build' && remaining() >= 1000) {
    const refs = await guard.processesReferencing([obj.repo, obj.path], { timeoutMs: remaining() });
    // 并入 pid/name，不落 CommandLine
  }
}
```

每步之后 `remaining()` 都是 `30000 - (Date.now() - occupancyStarted)`（下限 0）。walk 的 15 s **计入** 30 s。超时：剩余对象 `ok:false` + `occupancy-unknown-*`（info），**不挡**测量。只对 `freshness===measured` 查询。沿用 occupancy **不**生成 `occupancy-locked-*`。PR3 **依赖 PR2**；合入即开，硬顶 30 s，不另做配置开关。`catalog.lockCheck` 不传 timeout ⇒ 仍 120 s。PR3 用假时钟断言两步之后 `remaining()` 等于 `30000` 减真实墙钟，而不是把已流逝时间再减一遍。

### 备份身份

```ts
analysis.backupIdentity = {
  groups: { letters: string[], diskNumber: number | null, model: string | null }[],
  note: '同盘分区互相复制不能抵御物理盘故障'
}
```

`renderProtectList` 遍历该字段；删除 `_render.js` 74 行写死的 E:/F: D:/K:。空组 + `partitions-fallback` limit 时不假装每盘独立。

### 可靠性计数：迷你契约（PR7 可直接开工）

**入口只有一种：新 scan。** 禁止 merge 进已有 `runs/<id>/scan.json`。

| 入口 | 请求 |
|---|---|
| CLI | `node src/cli.js scan [--phases health] --elevated-reliability --confirm 采集磁盘可靠性计数` |
| API | `POST /api/scans` `{ phases?, incremental?, elevatedReliability: true, confirmText: "采集磁盘可靠性计数" }` |
| 窗口 | 硬件健康页按钮 → 同一确认短语 → 上述 POST（可只 `phases:['health']`） |

`--elevated-reliability` 而无精确确认短语 → CLI 退出 2 / API 400。窗口 body 必须带短语。不存在第二种短语。已是管理员的进程 **不必**带该旗标也能拿到计数（见下）。

**脚本源锁定一份：** 仓库 `src/collectors/reliability.ps1`（不是 `health.js` 导出字符串双轨）。内容：

```powershell
param([Parameter(Mandatory)][string]$OutFile)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# 输出必须是数组，元素字段与 health.js Step 'reliability'（29–36 行）完全相同：
# deviceId, ok, temperature, temperatureMax, powerOnHours,
# readErrorsTotal, readErrorsUncorrected, writeErrorsTotal, writeErrorsUncorrected,
# startStop, loadUnload, wear
# 失败元素：deviceId, ok=$false, error
@(foreach ($d in @(Get-PhysicalDisk)) {
  try {
    $c = $d | Get-StorageReliabilityCounter -ErrorAction Stop
    [ordered]@{ deviceId = "$($d.DeviceId)"; ok = $true; temperature = $c.Temperature; temperatureMax = $c.TemperatureMax
      powerOnHours = $c.PowerOnHours; readErrorsTotal = $c.ReadErrorsTotal; readErrorsUncorrected = $c.ReadErrorsUncorrected
      writeErrorsTotal = $c.WriteErrorsTotal; writeErrorsUncorrected = $c.WriteErrorsUncorrected
      startStop = $c.StartStopCycleCount; loadUnload = $c.LoadUnloadCycleCount; wear = $c.Wear }
  } catch {
    [ordered]@{ deviceId = "$($d.DeviceId)"; ok = $false; error = "$($_.Exception.Message)".Trim() }
  }
}) | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $OutFile -Encoding utf8
```

合并：从 `buildHealthData` 抽出 `applyReliability(disks, reliabilityArray)`（125–143 行那支），UAC 与进程内共用。禁止另写一套字段名。

**进程内调用（无 UAC）**——与 UAC 相同的 `-File` + `-OutFile` 契约，计数只从文件读，不解析 stdout：

```js
// health.js；PR7 测试 mock 的是 U.run，不是 pwshJson
async function readReliabilityFile(absPs1, absJson, { timeoutMs = 120000, signal } = {}) {
  const res = await U.run(U.PWSH, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', absPs1, '-OutFile', absJson,
  ], { timeoutMs, signal });
  if (res.code !== 0) return { ok: false, data: null, res, error: res.error || firstLine(res.stderr) || `exit ${res.code}` };
  const data = await U.readJson(absJson, null); // util.js 238 行
  const arr = Array.isArray(data) ? data : null;
  if (!arr) return { ok: false, data: null, res, error: 'reliability JSON 不是数组' };
  return { ok: true, data: arr, res, error: null };
}
```

UAC 成功后 **只** `U.readJson(absJson)` 再 `applyReliability`，不要再 `U.run` 一遍（那会跳过提权）。`applyReliability` 永远吃文件数组。

**禁止** `U.pwsh` / `U.pwshJson` 跑这份 `.ps1`：`pwsh` 把字符串拼进 EncodedCommand（`util.js` 121–126 行），没有 `-File`/`-OutFile`；`pwshJson` 只 `JSON.parse(stdout)`（140–147 行）。草案脚本 `param($OutFile)` + `Set-Content` **不写 stdout**。

**`buildHealthData` 时序（避免先写「读不到」再合并）：**

今日 `buildHealthData` 在 `raw.reliability` 缺数组时给每块盘 `reliabilityError = '没有返回这块盘的可靠性计数'` 并填 `relFailed`（`health.js` 125–144、190–194 行）。3.0 拆掉 reliability 步之后，**不得**对「尚未跑 `.ps1`」的 raw 走这条。

```js
function buildHealthData(raw) {
  // 只处理 admin/physical/partitions/events/gpu。
  // disks[].reliability = null、reliabilityError = null；不填 relFailed。
  // 缺 raw.reliability 不是失败。
}
function applyReliability(disks, reliabilityArray) { /* 现 125–143 行 */ return { disks, relFailed }; }

async function run(ctx) {
  const r = await U.pwshJson(PS_HEALTH_NO_REL, { timeoutMs: 120000, signal: ctx.signal }); // 脚本字符串 → stdout JSON，这条仍用 pwshJson
  const { data, problems } = buildHealthData(r.data);
  for (const p of problems) { ctx.addError(p.step, p.error); ctx.addLimit(p.limit); } // 不含 reliability
  let relArr = null, relAttempt = null;
  // 三分支（见下）得到 relArr
  const applied = applyReliability(data.disks, relArr);
  data.disks = applied.disks;
  data.elevatedReliability = relAttempt;
  // 现在才根据最终 disks[].reliability 写 relFailed / limits / 分析口径
}
```

`relFailed`、对应 `ctx.addLimit`、`disk-reliability-unknown` **只在三分支都结束后**、最终 `disks[].reliability` 仍空时写。管理员有数之后不得残留「读不到」limit。

**采集分支（health.js `run`，在 `buildHealthData` 之后、`applyReliability` 之前）：**

1. 先跑拆掉 reliability 步的 `PS_HEALTH`（admin / physical / partitions / events / gpu）。这条是脚本字符串 + stdout JSON，**继续** `util.pwshJson`。
2. **`isAdmin === true`：** `readReliabilityFile(repoPs1, tmpJson)`，其中 `repoPs1 = path.join(__dirname, 'reliability.ps1')`（仓库内路径，**不必**为 TOCTOU 再拷 tmp），`tmpJson = path.join(U.DIRS.tmp, 'health-rel-' + scanId + '.json')`。不弹 UAC，不走 `elevated.js`。`elevatedReliability = null`（未 attempted）。`U.run` 的 `windowsHide: true` 可接受（无对话框）。
3. **`isAdmin === false && ctx.elevatedReliability === true`：** 走 `src/elevated.js`（见下）。成功后仍 `U.readJson(absJson)` + `applyReliability`，不解析 UAC 进程 stdout 当计数。
4. **`isAdmin === false && !ctx.elevatedReliability`：** 不调 `.ps1`；`relArr = null`；`elevatedReliability = null`。

**`elevated.js`（仅分支 3）：** 不走 `util.pwsh` / `util.run`（`windowsHide: true` 会吞 UAC）。复制 `util.js` 29–36、81–82 行的超时 + `killTree` 语义：`taskkill /PID /T /F`；`signal` abort 同样杀树。超时 300 s。

1. 把仓库 `.ps1` **复制**到 `U.DIRS.tmp/health-rel-<scanId>.ps1`（UTF-8 BOM），立刻 SHA-256；`Start-Process` 前再哈希，不一致则拒绝。Node **不**内嵌脚本字符串。
2. `OutFile = U.DIRS.tmp/health-rel-<scanId>.json`。
3. `spawn(U.PWSH, args, { windowsHide: false })`，args：

```
-NoProfile -NonInteractive -Command
Start-Process -FilePath 'C:\Program Files\PowerShell\7\pwsh.exe' -Verb RunAs -Wait -PassThru
  -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','<absPs1>','-OutFile','<absJson>'
  | Select-Object -ExpandProperty ExitCode
```

`FilePath` / `-File` / `-OutFile` 的绝对路径一律用 PowerShell **单引号**包（`U.PWSH` 含空格）。内部单引号加倍。`FilePath` 仅 `U.PWSH`。

4. 退出码 `0` 后 **不要**解析外层 stdout 当计数：读 `absJson`（`U.readJson`），数组才 `applyReliability`。`1223` 或 stdout/stderr 含 `canceled by the user` / `被用户取消` → `elevatedReliability: { attempted:true, ok:false, error:'cancelled' }`，reliability 仍 **null**。其它非 0 / 超时 / JSON 失败 → `ok:false` + error 文本。换用户导致 ACL 读不到 → `ok:false` + limit。
5. 必须在 `createJob('scan')` 已 running 之后启动。

**字段（CONTRACT）：**

```ts
HealthData = {
  isAdmin: boolean | null,  // 采集进程身份；UAC 成功也不改
  elevatedReliability: { attempted: boolean, ok: boolean, at: string | null, error: string | null } | null,
  disks: { ..., reliability: ... | null, reliabilityError: string | null }[],
  ...
}
```

分析 `disk-reliability-unknown`（`analysis.js` 687–697 行）文案：

| 条件 | detail |
|---|---|
| 无计数且 `isAdmin===false` 且 `elevatedReliability` 为 null / 未 attempted | 请用窗口按钮或 `scan --phases health --elevated-reliability --confirm 采集磁盘可靠性计数`（只读） |
| `elevatedReliability.attempted && !ok` | 本次提权采集失败/取消；计数仍未知 |
| `isAdmin===true` 仍无计数 | 控制器或驱动不提供（与 2.x 管理员仍空同一句） |

`system.isAdmin` **永不**因 UAC 变 true。

### playbook 适配器契约（PR6 可直接开工）

单一调用链：CLI / `POST /api/playbooks/safe/run` → `runPlaybook` → `runFix('safe')`。

**`ACCEPT` 定义在 `playbook.js` 并导出**（CLI 与 API 同一函数，避免只在 server map）：

```js
const ACCEPT = ['执行安全优化', '执行安全修复']; // F.CONFIRM.safe === '执行安全修复'
function confirmAccepted(text) { return ACCEPT.includes(String(text || '')); }

async function runPlaybook(id, o = {}) {
  if (!o.dryRun && !confirmAccepted(o.confirmText)) {
    throw Object.assign(new Error('确认短语不符，应为「执行安全优化」或「执行安全修复」'), { code: 'CONFIRM_MISMATCH' });
  }
  return F.runFix('safe', { ...o, confirmText: F.CONFIRM.safe });
}
```

server（`server.js` 312 行今日只认 `pb.confirmPhrase`）：

```js
if (!dryRun && !pbm.confirmAccepted(body.confirmText)) return fail(res, 400, ...);
pbm.runPlaybook(pb.id, { dryRun, confirmText: String(body.confirmText || ''), ... });
// 不再改写成另一句再传入
```

`GET /api/playbooks` / `list()`：

```js
{ id:'safe', title, summary, confirmPhrase:'执行安全优化',
  acceptPhrases: ACCEPT, aliasOf:'fix:safe',
  risks:['none','low'], kinds:['quarantine','export'] }
```

`risks`/`kinds` 仅展示；挑选以 `F.select('safe')` 为准。`docs/history/PLAYBOOK-3.x.md`「改 risks/kinds 与 POLICY」改为「改 POLICY / `levelOf` / `itemOverride`」。

playbook API 3.0 **仍允许无 expect**；fix API 继续强制 expect。CLI `playbook` 无 `--expect` 仍执行全部 picks。

**CLI JSON 有意破坏：**

```js
out({
  playbook: 'safe', kind: 'fix', level: 'safe', dryRun, confirmPhrase: F.CONFIRM.safe,
  beforeScanId, afterScanId, aborted,
  items: res.items.map(... heals/rescan ...),
  deferred: ...,
  reportPath,  // reports/<stamp>-fix-safe.md
});
```

不再输出 `resolved`/`appeared`/`remaining`/`unverified`。stderr：「3.0：playbook safe 即 fix --level safe」。帮助字符串两句都写。

测试：`tests/playbook.test.js` — 两句 confirm 都能执行；错短语 `CONFIRM_MISMATCH`；picks 与 `F.select('safe')` 键集合相等；即使 pane 标 recommended 仍不含 `pane.trial-checklist`。`tests/server.test.js` — 两句过门，错短语 400。

窗口：删除 `playbookPanel`。`.claude/workflows/pc-audit.js`：`scan --full`（PR8）。`pc-optimize.js` 不改。

### 服务 / CLI / 窗口

```text
node src/cli.js scan [--phases a,b] [--incremental|--full]
                    [--elevated-reliability --confirm 采集磁盘可靠性计数]
```

- 3.0.0 默认 `--incremental`（PR8 才打开；PR2 落地时默认 false）。
- `--full` ⇒ `incremental=false`。
- `--phases space` 且未包含 `system`：不跳过，提示「未实采 system，已按完整测量跑 space」。
- `playbook` 保留，形状见上。

`POST /api/scans`：`{ phases?, incremental?, elevatedReliability?, confirmText? }`。

窗口：「重新巡检」默认增量，副文案「E: 可用空间变化大时仍会重测 pnpm store 与 E: 上的构建目录，可能数分钟；C: 日常活动不会单独触发这两段」。新鲜度列：`mixed` 显示「部分沿用」；`volume-stable-reuse` 显示「卷稳定沿用」。硬件健康页 UAC 按钮走新 scan。下一步页只留一键修复。

### 配置与版本

`TOOL_VERSION` 仅 PR9 改为 `3.0.0`。

`config/audit.config.json` **只新增**：

```json
"thresholds": {
  "incrementalVolumeQuietGiB": 0.5,
  "incrementalSystemVolumeQuietGiB": 2,
  "incrementalMaxAgeHours": 6,
  "trendVolumeDropGiB": 20,
  "trendDirtyRepoJump": 10
}
```

`entryScanMaxAgeHours: 6` 仍只约束入口动作。`buildDirMinBytes` 与 `discoverySkipDirs` 已存在，进入 `configHash` 子集，不新增键。

---

## API / Interface Changes

### scan.json

```ts
Scan = {
  schema: 2, id, toolVersion, startedAt, finishedAt, durationMs,
  host: { computerName, user },
  options: {
    phases: string[],
    incremental: boolean,
    elevatedReliability: boolean,
    trigger: 'ui' | 'cli' | 'schedule' | 'autofix-rescan' | 'pc-audit'
  },
  schemaMigratedFrom?: 1,
  loadError?: string,
  sections: { system, processes, devenv, agents, git, space, health },
  analysis: Analysis
}

type BuildRootDiscovery = {
  configRoot: string,           // 配置里的原文
  path: string,                 // expandPath
  letter: string | null,        // "E:"
  exists: boolean,
  truncated: boolean,
  dirsVisited: number,
  denied: number,
  candidateCount: number,
  measuredAt: string,           // ISO；仅 freshness==='measured' 时刷新
  freshness: 'measured' | 'volume-stable-reuse',
  candidates: { kind: string, summaryOnly: boolean, path: string }[],
  summaries: { kind: string, count: number, logicalBytes: number, allocatedBytes: number, complete: boolean }[],
}

SpaceData = {
  method, targets, buildDirs, buildSummary, codexStandalone, summary,
  configHash: string | null,    // 本次 spaceConfigSubset 的 sha256 hex
  buildDiscovery: {
    truncated: boolean,
    dirsVisited: number,
    denied: number,
    candidateCount: number,
    ms: number,
    roots: BuildRootDiscovery[],
  } | null,
}
```

`targets[]` / `buildDirs[]` 增加 `freshness?`、`measuredAt?`、`occupancy?`。`HealthData` 增加 `elevatedReliability`。`Analysis` 增加 `backupIdentity`、`trend`。

### HTTP

| 方法 | 路径 | 3.0 |
|---|---|---|
| GET | `/api/ping` | 仍无 token；CONTRACT 写明 |
| GET | `/api/state` | `apiVersion:2` `scanSchema:2` |
| POST | `/api/scans` | `{phases?, incremental?, elevatedReliability?, confirmText?}` |
| GET | `/api/scans/:id` | 内存 migrate 后的 schema 2 |
| GET | `/api/playbooks` | `acceptPhrases` + `aliasOf` |
| POST | `/api/playbooks/safe/run` | 两句短语；内部 `runPlaybook`；expect 可选 |
| GET/POST | `/api/fix*` | 不变；执行仍强制 expect |

### CLI 破坏

| 命令 | 破坏 |
|---|---|
| `scan` | 默认增量（PR8）；`--full` 恢复全量 |
| `playbook safe` | 报告 `fix-safe.md`；JSON 无 resolved/appeared；两句 confirm 均可 |
| `fix` / `plan` / `do` | 无 |

---

## Data Model Changes

| 产物 | 策略 |
|---|---|
| `runs/<id>/scan.json` schema 1 | 只读；`loadScan` 内存迁移；无 `measuredAt`/`configHash`/`buildDiscovery` |
| 同目录 report.md / handoff.md | 不回写 |
| `runs/history.jsonl` | 只追加 schema 2 行；旧行 `sizeBytes` 读作 null；`findings.*` 不计 trend- |
| `logs/actions/*.json` | 不改字段 |
| `<盘符>:\.cm-quarantine\` | 不变 |
| `reports/*-optimize-safe.md` | 历史保留；3.0 不再新写 |
| 配置 | 只加五个新阈值键 |

---

## Alternatives Considered

### A–F（仍成立）

A 保持 schema 1、B `/api/v2`、C 常驻守护、D 目录 mtime / git index、E 删除 playbook 命令、F 默认关增量——否决理由同前。

### G. 卷静默时复用 time-budget 下界（采纳）

本机 541 / 565 s 长尾正是 `complete:false`。**采纳**。

### H. 仅配置 `incrementalEligible:true` 的目标可跳

**否决单独开关。** `truncatedReason==='time-budget'` 更贴数据。

### I. 先把 `pnpm-store-e.timeBudgetSec` 提到能 complete 再启用跳过

**否决作为 3.0 前置。** 21 万文件可能永远 complete 不了。

### J. `buildScan` 全根静默才整段跳 vs 按根跳过发现（采纳按根）

- 全根：实现简单，但本机第七根在 C:，常见「E: 静默、C: 不静默」仍跑 241 s，整次约 5 分钟，与「约 1 分钟」矛盾。
- 按根：静默卷上的根不 BFS、沿用 candidate；不静默根 rediscovery 后与沿用候选合并，只测新路径。须持久化 per-root `candidates`/`summaries`/`measuredAt`。
- **采纳按根**（KD14）。不采用「改墙钟为 5 分钟」——谓词做得到 1 分钟时不应降级验收句。

---

## Security & Privacy Considerations

| 威胁 | 严重度 | 缓解 |
|---|---|---|
| 提权脚本被换成任意命令 | 高 | 仓库唯一 `.ps1`；复制到 tmp 后双 SHA-256；`FilePath` 仅 `U.PWSH`；路径只经 `-OutFile` |
| UAC 写到系统位置 | 高 | OutFile 只在 `U.DIRS.tmp` |
| `util.pwsh` `windowsHide` 吞 UAC | 高 | 仅非管理员走 `elevated.js`，`windowsHide: false` |
| 超时留下提权 pwsh | 高 | `elevated.js` 复制 `killTree`（`taskkill /PID /T /F`）；abort 同样杀树 |
| 空闲退出在 UAC 对话框期间杀进程 | 高 | 只在 running scan job 内启动 |
| 换用户提权导致假成功 | 中 | 读回失败 = ok:false，不合并 |
| 增量把未知当 0 | 高 | 权限未知 / aborted / 无数字的 incomplete **不跳**；下界复用保留 `complete:false` |
| TTL 被 section `startedAt` 重置 | 高 | 每单元 `measuredAt`，跳过时原样拷贝 |
| 过时 occupancy-locked 当现行占用 | 中 | 沿用块不发射 locked 发现 |
| CommandLine 落盘 | 高 | occupancy / processesReferencing 仅 pid/name |
| `--phases space` 用过期 volumes 假跳过 | 高 | 要求 systemMeasuredThisTick |
| 改 `buildDirMinBytes` / `discoverySkipDirs` 仍跳过旧候选 | 中 | 二者进入 `configHash` |
| 计划任务跑任意 Node | 中 | 3.1：MANUAL + 白名单命令行 |

---

## Observability

- per-target / per-root `freshness`、`measuredAt`、section `freshness`（含 `mixed`）、`durationMs`、`configHash`。
- `options.trigger`。
- evidence：跳过 note（上次 id、卷 Δ、configHash、measuredAt）；UAC：脚本哈希、ExitCode、`elevatedReliability`。
- 验收看 `schema===2`、`pnpm-store-e.freshness`、`buildDiscovery.roots[].freshness`、history 最后一行 `schema===2`。

---

## Rollout Plan

1. PR1–PR8 期间 `TOOL_VERSION` 仍 2.0.8。PR2 的 `incremental` **默认 false**；PR8 改默认 true。
2. 每 PR：`node --test "tests/*.test.js"` 退出码 0。
3. **回滚：** git revert。2.x 二进制读 schema 2 **未验证**，回退是旧标签 + 旧 runs。
4. 隔离区、执行记录不迁移。

---

## Risks

| 风险 | 严重度 | 缓解 |
|---|---|---|
| 下界复用漏掉 store 内部同体积替换 | 中 | 每单元 `measuredAt` TTL 6 h；`--full`；计划层 lockCheck；limits |
| 跳过某根发现漏掉该根上新的小型 `.next` | 中 | 仅该根卷静默时跳；TTL；文案；`--full` |
| C: Codex 根意外极大，常见路径不再是 1 分钟 | 低 | 参考 run 达阈值 buildDirs 全在 E:；PR8 本机对照；若实测 &gt; 2 min 再改文案 |
| 默认增量在 E: 不静默时仍约 10 分钟 | 中 | 窗口副文案写清两档 |
| UAC 在 Edge 应用窗口会话里点不到 | 中 | PR7 标「未验证：本机点一次」；失败降级 null |
| playbook CLI JSON 破坏外部脚本 | 低 | CHANGELOG + stderr |
| occupancy 30 s 加在全量 scan 上 | 低 | 硬顶 30 s 且 `timeoutMs` 真正传入 |
| `analyze` 第三参漏传 | 中 | 默认无 trend；`runScan` 只分析一次 |

---

## Open Questions

### Q1. 3.0.0 发布时默认增量还是默认全量？

- **A.** 默认增量 + 诚实文案（推荐）。E: 静默时可跳过 541 s 量级长尾（按根）；不静默时仍数分钟。
- **B.** 默认全量。
- **推荐：A。**

### Q2. 一次性 UAC 是否 3.0 必做？

- **A.** 必做（推荐），按迷你契约。已管理员不依赖 UAC。
- **B.** 3.1。
- **推荐：A。** 选 B 则 PR7 不挡 PR8/PR9。

### Q3. `playbook` CLI 保留还是删除？

- **A.** 保留别名，JSON 改为 fix 形状（推荐）。
- **B.** 3.0 删除命令。
- **推荐：A**，声明 3.1 删命令。

### Q4. 用户级定时巡检？

- **A.** 3.0 可做 PR。
- **B.** 3.1（推荐）。
- **推荐：B。**

---

## Verification

```bash
node --test "tests/*.test.js"
```

发布前本机对照（与表 1 / 按根表 2 同一句话）：

1. `node src/cli.js scan --full` → `schema===2`，各 target / 各 `buildDiscovery.roots` 的 `freshness` 为 `measured` 且有 `measuredAt`，`configHash` 为 64 hex；`pnpm-store-e` 仍可能 `complete:false`。
2. 立即默认 `node src/cli.js scan`（E: 静默、C: 不静默）：`system` 实测；`pnpm-store-e.freshness === 'volume-stable-reuse'` 且仍 `complete:false`，`measuredAt` 与步骤 1 相同；`buildDiscovery.roots` 里六个 `E:\...` 根为 `volume-stable-reuse`，`%USERPROFILE%\Documents\Codex` 根为 `measured`；space `durationMs` 远小于 564910（约 1 分钟量级）。若 E: 不静默：允许仍数分钟。
3. `node src/cli.js scan --phases space`：space **不跳**。
4. 将某 target 的 `measuredAt` 改为 7 h 前再增量：该 target **不跳**（TTL 不被本 tick `startedAt` 救活）。
5. 管理员 CLI `scan --phases health`（无 `--elevated-reliability`）：`isAdmin===true`，`disks[].reliability` 有数或走「控制器不提供」，`elevatedReliability` 为 null。非管理员带确认短语：UAC；取消则 reliability null。不回写其它 runs。
6. `playbook safe --dry-run --confirm 执行安全优化` 与 `--confirm 执行安全修复` 均 `kind:'fix'`，无 `resolved` 键。
7. `loadScan` 任意 schema 1：内存 `schema===2`、`schemaMigratedFrom===1`、无 `configHash` ⇒ 增量不跳 buildScan。
8. `pc-audit` 工作流命令含 `--full`。

---

## References

- `E:\cc\compter_manager\README.md`、`CHANGELOG.md`
- `docs/CONTRACT.md`、`WORKFLOW.md`、`PLAYBOOK.md`
- `docs/history/source-report-2026-10-15.md` 第九节
- `src/scan.js` 69、86–89、106–109 行；`util.js` `createContext` / `killTree` / `expandPath` / `hash`；`cli.js` 15、110–116 行；`server.js` 312/375–428 行
- `src/autofix.js` 19、65–76、121、200 行；`src/playbook.js` 22、87–88 行
- `src/history.js` `metricsOf`；`src/analysis.js` 687–697、1433、1457 行；`src/report.js` 87–89 行
- `src/actions/catalog.js` 89–90、1242–1250 行；`guard.js` 310–325、377–382 行；`_measure.js` `walk`；`_render.js` 74 行
- `src/collectors/space.js` `discoverBuildDirs` / `buildScan`；`health.js` 29–41、125–138、192–194 行
- `config/audit.config.json` 19、387、549–558 行
- `.claude/workflows/pc-audit.js`、`pc-optimize.js`
- `runs/20261017-215253/scan.json` space 分项与 buildDirs 路径
- `E:\cc\doctrine\MACHINE.md` §2

---

## PR Plan

PR2/PR7 必须带本修订后的按根谓词与 UAC/进程内契约才算可实现。TOOL_VERSION 留到 PR9。

### PR1 — schema 2 管道与只读迁移

- **标题：** `feat(schema): scan.schema 2 与 schema 1 内存迁移`
- **影响：** `docs/CONTRACT.md`（Scan/Section/history/`/api/ping`）；`src/schema.js`；`src/scan.js` `loadScan`；夹具升 2 + `scan.v1.sample.json`；`tests/schema.test.js`；`tests/analysis.test.js`；`tests/history.test.js`；grep `schema: 1` 与 `web/app.js`。
- **依赖：** 无
- **测试：** `node --test "tests/*.test.js"`
- **禁止：** 用 `toolVersion` 推断 schema。

### PR2 — space 增量（三张表 + 按根 + ctx 注入）

- **标题：** `feat(scan): space 按卷静默与按根跳过 buildScan`
- **影响：** `src/util.js` `createContext`；`src/scan.js` 注入 volumes；`src/incremental.js`（`volumeLetterOf`、`shouldReuseSpaceTarget`、`shouldReuseBuildRoot`、`spaceConfigSubset`）；`src/collectors/space.js`（按根过滤 `discoverBuildDirs`、持久化 `buildDiscovery.roots` / `configHash` / `measuredAt`）；CONTRACT；配置三个 incremental* 键；`tests/incremental.test.js`。
- **依赖：** PR1
- **内容：** 此 PR `options.incremental` 默认 **false**。Git 不跳。
- **测试表必须含：** 无 system 不跳；time-budget 可跳；windows-temp 不可跳；无 `measuredAt` 不跳；`measuredAt` 7 h 前不跳（即使 section `startedAt` 是本 tick）；无 `configHash` 不跳；改 `buildDirMinBytes` 或 `discoverySkipDirs` 不跳；**C: 不静默 + E: 静默 → E: 六根 skip、Codex 根 rediscovery**；全根 truncated 的根不跳；UNC/展开失败不静默。
- **测试：** 全量。

### PR3 — occupancy（依赖 PR2）

- **标题：** `feat(space): walk+findLockers 占用采集，timeoutMs 注入`
- **影响：** `guard.js` `findLockers` / `processesReferencing` 读 `opts.timeoutMs`；`space.js`；`analysis.js`；CONTRACT；`tests/analysis.test.js`。总预算 30 s 含 walk。沿用不发 locked 发现。
- **依赖：** PR2
- **测试：** mock `pwshJson` 断言传入的 `timeoutMs ≤ remaining()`；假时钟：walk 5 s + RM 3 s 后 `remaining() === 30000 - 8000`，不是 `30000 - 13000`。不传 opts 时仍 120 s / 60 s。JSON 无 commandLine 键。

### PR4 — backupIdentity

- **标题：** `feat(analysis): backupIdentity 驱动保护清单`
- **影响：** `analysis.js`；`_render.js`；`report.js`；CONTRACT；测试
- **依赖：** PR1
- **测试：** 全量。

### PR5 — trend 发现

- **标题：** `feat(analysis): history 差值提升为 trend-* 发现`
- **影响：** `analysis.js` 第三参；`scan.js` 只 analyze 一次；`history.js` 计数排除 `trend-`、抄 `sizeBytes`；CONTRACT；测试。无 `trend-high-findings`。
- **依赖：** PR1
- **测试：** 全量。

### PR6 — playbook 适配器

- **标题：** `refactor(playbook): safe 作为 runFix('safe') 的别名`
- **影响：** `playbook.js` 导出 `ACCEPT` / `confirmAccepted`；`server.js` 用同一函数；`cli.js` JSON；`web/app.js` 删面板；`docs/history/PLAYBOOK-3.x.md`；`tests/playbook.test.js`（两句 confirm + pane 谓词）；`tests/server.test.js`。
- **依赖：** 建议 PR1 之后
- **测试：** 全量。不断言 `optimize-safe` 文件名。

### PR7 — 可靠性（进程内 + UAC；不挡 PR8）

- **标题：** `feat(health): 管理员进程内采集可靠性；非管理员一次性 UAC`
- **影响：** `src/collectors/reliability.ps1`；`src/elevated.js`（killTree、单引号路径）；`health.js` 拆脚本 + `buildHealthData` 不再把缺 reliability 当失败 + `applyReliability` 后才写 limit；`readReliabilityFile` 用 `U.run` `-File`/`-OutFile`；`cli.js`；`server.js`；窗口按钮；CONTRACT；`tests/health.test.js`。
- **依赖：** PR1
- **本机：** UAC 可点性未验证，失败降级。
- **测试：** 全量。进程内成功路径 mock `U.run` 断言 argv 含 `-File` 与 `-OutFile`，**不**把 `pwshJson` mock 成成功；`buildHealthData` 在无 `raw.reliability` 时 `relFailed` 为空、盘上无 `reliabilityError`；`applyReliability` 之后才出现 limit。

### PR8 — 默认增量 + 新鲜度列 + pc-audit --full

- **标题：** `feat(3.0): 默认增量巡检、新鲜度展示、审计全量`
- **影响：** `cli.js` 默认 incremental true、`--full`、`--phases space` 提示；`server.js`；`web/app.js`（两档墙钟；mixed vs 卷稳定沿用）；`.claude/workflows/pc-audit.js`。
- **依赖：** PR2、PR3、PR5。**不依赖 PR7。**
- **测试：** 全量。

### PR9 — 3.0.0

- **标题：** `release: 3.0.0 治理运行时`
- **影响：** `TOOL_VERSION`；CHANGELOG；README；CONTRACT 终核；WORKFLOW；PLAYBOOK。
- **依赖：** PR1–PR6、PR8。PR7 虚线：Q2 推迟可无 PR7。
- **测试：** 全量 + Verification 清单。

### PR10（默认 3.1）— `scan.schedule`

- **依赖：** PR9
- **内容：** MANUAL kind；失败给手建 pwsh 命令。

```mermaid
flowchart TB
  PR1[PR1 schema2] --> PR2[PR2 增量 space]
  PR1 --> PR4[PR4 backupIdentity]
  PR1 --> PR5[PR5 trend]
  PR1 --> PR7[PR7 可靠性]
  PR2 --> PR3[PR3 occupancy]
  PR6[PR6 playbook 适配器]
  PR2 --> PR8[PR8 默认增量]
  PR3 --> PR8
  PR5 --> PR8
  PR6 --> PR9[PR9 3.0.0]
  PR4 --> PR9
  PR8 --> PR9
  PR7 -.-> PR9
  PR9 -.-> PR10[PR10 3.1 schedule]
```
