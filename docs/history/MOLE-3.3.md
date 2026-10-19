# Mole 0.14.0 新成果整合台账（compter_manager 3.3）

> 3.4 追加：旧版本已可由 `ai.quarantine-old` 逐根隔离，进程结束见 `docs/history/MOLE-3.4-repair.md`。本文保留 3.3 当时的「只读」取舍。

本文件记录 2026-10-18 对 `E:\cc\Mole` 成果包 **findings 04–14** 的逐项对照与取舍。
目标不是把对方的界面或规则表搬过来，而是把**可复用的机制语义**落进本项目的只读边界里。

- 来源：Tw93.Mole 0.14.0 的静态逆向（execution-free：未运行 Mole、未加载程序集、未反射）。
- 本项目基线：3.2.0（schema 2、7 个采集阶段、只读巡检 + 分级变更）。
- 本轮版本：3.3.0。
- 约束：本工具仍是**只读巡检**；不新增删除/结束进程/改注册表动作；不读会话正文、不打开 SQLite。

## 1. 总表

| 来源 | 机制 | 处置 | 落地 / 理由 |
|---|---|---|---|
| `04 §1` | FieldRVA 静态数组；AI 留存预设 `[15,30,90,120]`；Optimize Maintenance 6 任务 | 部分吸收 | 留存预设进 `src/rules/aiData.js`（`RETENTION_CHOICES`）；Maintenance 任务属于对方优化动作，本工具没有对应执行链，不移植 |
| `04 §2` | 磁盘迟滞双阈值 `DiskSpaceAlertPolicy` | 已吸收（3.1） | `src/rules/diskPolicy.js` + `analysis.diskFacts`；本轮未改 |
| `04 §3` | 屏幕在场/合盖低功耗 `DisplayPresence` | 已吸收（3.1） | `src/rules/presence.js` + `system.presence`；本轮未改 |
| `04 §4` | 虚拟磁盘/光驱/USB 安全弹出 | 不吸收 | 破坏性外设操作；本工具不做弹出，也没有对应动作链 |
| `04 §5` | 九类已知大资产 `AnalyzeKnownItems` | 已吸收（3.1） | `src/rules/knownItems.js`；只当标签，不当可清性 |
| `04 §6` | 托盘小人动力学、3D 软光栅行星 | 不吸收 | 纯品牌/UI 资产；本工程用 Edge + HTML，无托盘动画 |
| `04 §7` | 文件夹时空双维洞察（Top 14 扩展名 + 时间直方图） | 本轮不吸收 | 需要目录详情页与新的交互面；当前报告没有对应消费方，先不做无人用的功能 |
| `04 §8` | 设计系统、CJK 字重补偿、页面微光 | 只参考，不复制 | 本工程是功能型巡检台，沿用既有设计系统；不复制对方字体/配色/品牌 |
| `04 §9` | Claude Code 会话解析、孤儿会话、留存窗口 | 部分吸收（元数据） | 只统计 `.claude/projects/**/*.jsonl` 的**数量、大小、mtime** 与超龄；**不读 JSONL 正文**，因此不做 cwd 孤儿判定。这是本工程 README「不读凭据与会话内容」的直接约束 |
| `04 §10` | Go 构建缓存 66 字符物理形状 | 本轮不吸收 | 没有 Go 缓存目标或选择性 trim 动作；通用 `fsmeasure` 已能测其大小 |
| `04 §11` | 全局热键低级钩子录制 | 不吸收 | 本工具没有全局热键/快捷键录制 |
| `04 §12` | 防休眠会话、电池 ≤20% 暂停 | 不吸收 | 本工具没有 KeepAwake 功能；电池只做健康读数 |
| `04 §13` | 硬件槽位动态分配 | 不吸收 | 纯 Status 页布局；本工具硬件页结构不同 |
| `04 §14` | 安装包冗余构件负结论 | 不吸收 | 结论本身已闭环；无代码可落 |
| `05` | 未转化内容盘点/优先级 | 作为选型依据 | 选 P0 的 AI 数据治理与 Status 电池进入 3.3；其余按本表取舍 |
| `06` | AI 数据治理：21 工具根、5 版本根、路径形状、版本治理、留存、恢复、阈值 | **吸收** | `src/rules/aiData.js`（纯函数）+ `src/collectors/aiData.js`（只读元数据）；见 §2 |
| `07` | 托盘/菜单/热键/图标/更新/主窗外壳/Delivery Optimization | 不吸收（DO 留作候选） | 无托盘、无全局热键、无自更新；DO 的 WMI 只读枚举可做，但本轮没有清理动作与消费方，先不引入新的 PowerShell 依赖面 |
| `08 §1–§6` | Status 采样、指标模型、进程表、进程解释/保护/结束 | 不吸收 | 本工具是快照巡检，不结束进程、不做实时采样；进程解释需要读命令行/服务链，与「运行中进程命令行不落盘」的边界冲突 |
| `08 §7` | 电池模型：容量健康、功率流向、状态词、充电/充满判定 | **吸收** | `src/rules/battery.js` + `health.battery`（新增只读 PS 步骤）；见 §3 |
| `08 §8` | 健康分/判决 | 不吸收 | 本工具用发现分级表达健康，不引入对方的综合评分 |
| `09` | UI 视图/控件清单 | 只参考 | 94 类型的清单用于理解对方产品；不复制控件、图标、行星、诗句 |
| `10` | 六族 ViewModel 状态机、OperationGate、WindowFit、LogLadder 等 | 只参考 | 服务端已有单任务互斥；本工程无 WinUI 的 Viewbox/日志淡出需求 |
| `11` | AppSettings/Hotkey/ByteSize/Price | 只参考 | `util.writeJsonAtomic` 已是原子写；没有快捷键与地区定价；既有 GiB/MiB 口径不需要换 |
| `12` | 资产/本地化/PRI/覆盖率 | 不吸收 | 第三方品牌资产与本地化字符串不复制；本工具单语言、中文报告 |
| `13` | 9 个 XBF 的 801 节点视觉树 | 只参考 | 无 XAML 重建计划；不复制第三方界面结构 |
| `14` | 12 个 code-built 视图、211 节点、布局常量 | 只参考 | 同上；布局常量不套到 Web 巡检台（产品形态不同） |

## 2. AI 数据治理（本轮主功能）

### 2.1 吸收了什么

- **21 个工具数据根**：`AIPresence` 的 21 个 `Tool × KnownFolder × Relative` 路径事实，落成 `TOOL_ROOTS`（Codex、Claude Code、Claude、Cursor、ChatGPT、Gemini CLI、Antigravity、GitHub Copilot CLI、Ollama、opencode、Devin、LM Studio、Kimi、CodeBuddy、WorkBuddy）。只做存在性与顶层条目探测，不复制对方的 232 行清理规则表。
- **5 个版本根**：`codex-standalone`、`codex-app-server`、`claude-code`、`devin`、`cursor-agent`。保留 `current-link` / `launcher-identity` / `launcher-script` / `PathEntriesPin` 的语义；`planKeep` 保留 current、上一版、比 current 新的版本与无法解析的目录。
- **路径形状**：Codex rollout、Codex visualizations、Claude transcript/companion、opencode 会话库、Agent worktree、Ollama manifest。用于把"AI 数据"与普通目录区分开。
- **拒绝表**：容器根本身、用户目录之外、密钥/凭据存储、`skills`/`WindowsApps`、`.claude.json`、`.claude\history.jsonl`、`.claude\projects\<slug>\memory`。判定顺序对齐 `AIPathPolicy.Accepts`：规范化 → 缓存规则 → 拒绝 → 形状 → 重定向 → 固定盘 → 云同步根 → 云占位。
- **留存口径**：Codex 120 天、其他 90 天、可选 `[15,30,90,120]`，来自 `AIRetention` 与 FieldRVA 常量；`config.ai.retentionDays` 可覆盖。
- **版本比较**：数字段逐段比较、预发布低于正式版；Codex 的 `0.163.0-x86_64-pc-windows-msvc` 与 Cursor 的 `2026.09.02-c22c1a3` 都能排序。17 个瞬态扩展名用于判断版本载荷文件。

### 2.2 没有吸收什么

- **清理/恢复动作**：`AIDataCleaner`、`AIRecoveryProtocol`、`AIRecoveryStore`、SQLite compaction。这些是变更链；本工具没有 AI 清理动作，也不写恢复副本。旧版本/超龄会话在 3.3 只作为只读发现，不提供批量删除入口；3.4 起旧版本可逐根隔离（仍不删会话）。
- **会话正文解析**：对方读 Claude transcript 的 cwd/首句/时间；本工具**只读文件元数据**，不打开 JSONL。因此没有孤儿会话判定，只统计超龄文件。这是有意的隐私边界，不是遗漏。
- **`AIReleaseGate` / `AIThresholds` 未解码常量**：没有可验证语义，不猜。

### 2.3 安全口径（实现里强制）

- 当前版本**未确认**（launcher identity 不读 PE 版本、启动脚本没有 `versions\...` 引用、current 链接缺失）时：`oldCount = 0`，不判定任何旧版本，并写 `ai-pin-unknown` 只读发现。
- 正在运行的版本（`processes.data.procs[].exePath` 落在版本目录）一律 `keep`，即使文件名看起来旧。
- 旧版本大小在时间预算内测不完时 `oldBytes = null` / `oldLowerBound = true`，不记 0。
- 会话文件只按 `mtime` 判定超龄；读不到目录时 `denied` 计数并让统计不完整，不记成"0 个文件"。
- 工具根 `lstat` 的权限失败记 `exists: null` + `error`，不记 `false`。

## 3. 电池健康（本轮第二功能）

- `src/rules/battery.js` 是纯函数：`capacityHealth = min(100, round(full*100/design))`、`healthPercent = reported ?? capacityHealth`、`powerFlow`（null/unknown、>0 charging、0 idle、<0 discharging）、`isActivelyCharging`、`isCharged`、`powerWatts`、`batteryTime`、状态词 1–9、循环次数/健康度分级。
- `health` 采集新增一个只读 PS 步骤：`Get-CimInstance Win32_Battery` + `root\wmi BatteryFullChargedCapacity/BatteryCycleCount/BatteryStatus`。`present=false` 是"台式机没有电池"的事实；查询失败是 `present=null` + limit。
- 哨兵：`EstimatedRunTime=71582788` 与 UInt32 最大值不当真实读数；`0 mW` 不当作有功率读数。
- 发现：健康度 <60 高、<80 中；循环 ≥1000 低（不覆盖更高等级）；未接电且 ≤20% 给低电量提示。台式机无电池不产生发现。
- 边界：这是巡检时刻的单次读数，不是耗电趋势；不据此暂停任何任务、不修改电源计划。

## 4. 未整合但值得下一轮看的

1. **Delivery Optimization 只读枚举**（`07 §10`）：`MSFT_DeliveryOptimizationFile` 的 FileId/Size/Status/IsPinned + ExtendedConfig 工作目录。可做成空间页的一个只读事实；本轮因没有清理动作与测试注入缝，未引入。
2. **Go 构建缓存形状**（`04 §10`）：若要给 `%LOCALAPPDATA%\go-build` 单独建目标，再用 66 字符文件名谓词做选择性统计。
3. **文件夹时空洞察**（`04 §7`）：需要目录详情页；若以后加"大目录详情"，可复用 Top 14 + 时间直方图口径。
4. **`07` 的更新服务/托盘**：与本产品形态不符，不建议跟进。

## 5. 证据与复现

```powershell
cd E:\cc\compter_manager
node --test "tests/*.test.js"          # 285 例（3.2 的 267 + 3.3 新增 18）
node --check src/rules/aiData.js
node --check src/rules/battery.js
node --check src/collectors/aiData.js
node src/cli.js scan --phases processes,agents
```

真机只读探针（2026-10-18，本机）：

- 21 个工具根中 17 个存在；Codex standalone 9 个版本目录，current `0.163.0-x86_64-pc-windows-msvc`，旧版本 7 个、约 2.93 GiB（3.15 GB，保留 current + 上一版 + 比 current 新的版本）。
- Codex app-server 2 个版本，current 与上一版均保留，旧版本 0。
- Claude Code 版本根存在但为空；`~/.local/bin/claude.exe` 的载荷版本未读，因此不判定旧版本。
- Cursor Agent 只有 1 个版本目录，启动脚本没有 `versions\...` 引用，当前版本未确认；不判定旧版本。
- Claude 会话 63 个 JSONL / 约 187 MiB，超龄 0；Codex 33 个 rollout / 约 270 MiB，超龄 0；opencode 主库约 125 MiB。均只 lstat/readdir，未读正文。

## 6. 版权与边界

`E:\cc\Mole` 的 `data/*.tsv` 是对方（第三方商业应用）自行整理的规则数据，含其厂商工单号；本项目**没有复制这些表**。`src/rules/aiData.js` 只保留工具数据位置、版本根与形状谓词这类机制事实，并注明来源；`src/rules/cleanRules.js` 仍是本项目自证的 19 条。界面结构、行星/小人资产、图标与本地化字符串一律不复制。
