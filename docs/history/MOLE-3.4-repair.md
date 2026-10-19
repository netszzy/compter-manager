# Mole 0.14.0 可修复机制再梳理（compter_manager 3.4）

- 生成时间：2026-10-18
- 触发：项目定位从「只读巡检」调整为「只读巡检 + 分级修复」；用户选择首批范围 **A：进程结束 + AI 旧版本隔离**。
- 参照：`E:\cc\Mole` findings 04–14 与 `data/*.tsv`（静态逆向，未执行目标）。
- 本文只列**可变更/可修复**机制；只读事实的整合见 `docs/history/MOLE-3.3.md`。

## 0. 新的安全模型

定位变化不等于放开边界。所有修复仍走同一条链：

```
只读巡检 → 分析/分级 → 生成计划（只读重查现场）→ 用户逐字确认
         → 服务端复核指纹 → 保护闸门 → 执行 → 核验 → 留痕
```

新增的硬约束：

- **进程结束**：只按 PID + CreationDate 确认身份；只允许 `config.processEndRoots` / `config.projectRoots` / 用户目录内的程序；系统关键进程、系统目录、勿动名单、自身/父进程/子进程一律拒绝；温和结束没有主窗口就失败，必须另生成「强制结束」计划；不可回滚，不提供 undo。
- **AI 旧版本隔离**：只隔离 `agents.ai.versions.roots` 中 **current/pin 已确认** 且没有进程从旧目录运行的版本；保留 current 与上一版；同卷移动到 `<root>\.cm-quarantine\<时间戳>`，可回滚；永久删除仍需单独的 `quarantine.purge` 确认。
- **不进入自动批次**：进程动作风险 high，AI 隔离未登记自动策略；两者都只能逐项计划、逐字确认。`autofix` 不会批量结束进程或隔离 AI 版本。
- **不留新秘密**：进程动作不读命令行；进程解释仍只使用巡检已有的名称/路径/父子关系/启动项/服务证据，不请求 `Win32_Process.CommandLine`。

## 1. 逐项处置

| 来源 | 可修复机制 | 处置 | 说明 |
|---|---|---|---|
| `06` | AI 旧版本（`AIOldVersions` + `AIVersionRoot`） | **已实现** | `ai.quarantine-old`，按版本根逐个隔离，保留 current/上一版，可回滚；Codex 仍用已有 `codex.quarantine-old` |
| `06` | AI 数据清理 `AIDataCleaner` / 恢复 `AIRecoveryProtocol` / SQLite compaction | 不实现 | 删除面太大；先把「旧版本隔离」做好，会话/数据库仍只读 |
| `06` | `AIPathPolicy` 拒绝表、固定盘/云同步/云占位判定 | 已用于只读采集 | `src/rules/aiData.js`；未作为执行许可 |
| `08` | 进程结束 `ProcessService` / `WindowsProcessEnder` | **已实现（首批）** | `process.end`（温和）与 `process.force-end`（强制）；PID 复用、系统/勿动保护、逐字确认、不可回滚 |
| `08` | 进程保护 `ProcessProtection` | **部分实现** | 保护 PID≤4、自身/父进程/子进程、读不到路径、系统目录、系统关键名、`config.protectedNames`、巡检 `protectedHits`；对方的 `rootPath` 语义换成本项目允许根 |
| `08` | 进程结束回执 `ProcessEndReceipts` | 部分实现 | 复用既有执行记录（执行 ID、计划快照、核验、日志）；没有另造账本 |
| `08` | 进程解释 `ProcessExplanationLayout` | 未实现 | 需要服务/启动项/父链的展示层；先保证结束动作保护足够，下一批再做「为什么在这里」 |
| `08` | 服务控制/重启、任务管理器式批量结束 | 不实现 | 超出「结束一个已确认进程」的范围；不停止/启动服务 |
| `08` | `BatteryMetrics`/`BatteryReadingFilter` | 只读已实现 | 见 3.3；不参与修复 |
| `07` | Delivery Optimization 删除 | 下一批候选 | WMI `MSFT_DeliveryOptimizationFile.Delete` 是不可逆的文件缓存删除；需要单独的高危确认、FileId 复核与测试 |
| `07` | 托盘/热键/自更新/图标/主窗外壳 | 不实现 | 产品形态不符；无托盘、无自更新 |
| `04 §4` | 虚拟磁盘/光驱/USB 安全弹出 | 不实现 | 硬件/外设操作，不是本工具的「修复」范围 |
| `04 §7` | 文件夹时空洞察 | 不实现 | 需要目录详情页；没有消费方 |
| `04 §10` | Go 构建缓存选择性裁剪 | 下一批候选 | 先加 `%LOCALAPPDATA%\go-build` 只读目标，再考虑 `go clean -cache` 或形状裁剪 |
| `04 §11` | 快捷键录制 | 不实现 | 本工具无全局热键 |
| `04 §12` | 防休眠会话/电池低电暂停 | 不实现 | 本工具不做 KeepAwake |
| `04 §13`/`09`/`13`/`14` | UI 布局、XAML/视觉树、行星/小人 | 只参考 | 不复制第三方界面与品牌资产 |
| `10` | ViewModel 状态机/OperationGate | 只参考 | 服务端已有单任务互斥；不引入 WinUI 状态机 |
| `11` | 设置/热键/价格格式化 | 不实现 | 无快捷键/地区定价；原子 JSON 已有 |
| `12` | 资源/本地化 | 不实现 | 单语言、无第三方资产 |
| `05` | 未转化盘点 | 选型依据 | 用于确认 06/08 是最高价值缺口 |

## 2. 首批实现细节

### 2.1 `process.end` / `process.force-end`

- 动作目录：`src/actions/catalog.js`；进程保护/PowerShell 执行：`src/actions/process.js`。
- 实例来自 `processes.top`（按私有内存前 25）；`createdAt` 由 `Win32_Process.CreationDate` 采集，用于防 PID 复用。
- 计划阶段**只读**：`Get-CimInstance Win32_Process` 复核 PID、CreationDate、名称、路径；任一不一致或受保护都阻断。
- 执行阶段再次核对 CreationDate（±2 秒），然后：
  - `process.end`：`Process.CloseMainWindow()`；返回 false 或 5 秒未退出就失败，不自动升级为强制。
  - `process.force-end`：`Process.Kill()`；5 秒未退出报错。
- 核验：进程不存在，或 PID 已被其他 CreationDate 的进程复用 → 原进程已退出；查询失败不算通过。
- 无 `undo`/`rollback`；记录 `kind:'process'`、high risk、逐字短语 `结束进程 <name> (<pid>)` 或 `强制结束进程 <name> (<pid>)`。
- 允许根：`config.processEndRoots` + `config.projectRoots` + 默认用户目录；`processEndRoots` 有值时替换默认用户目录（不是追加），`projectRoots` 始终允许。系统目录、WindowsApps、系统关键进程、勿动名单拒绝。

### 2.2 `ai.quarantine-old`

- 动作目录：`src/actions/catalog.js`；复用 `Q.quarantineInto` 的同卷移动与 `Q.restoreMoves` 回滚。
- 实例：`agents.ai.versions.roots` 中 `pinVerified=true`、`oldCount>0`、且不是 `codex-standalone` 的根。
- 计划阶段重读版本根、current 链接/启动脚本、`planKeep`；旧版本必须仍在版本根下、不是 current/上一版；`processesUnder` 检查没有进程从旧目录运行；`lockCheck` 检查占用。
- 执行：移动到 `<root>\.cm-quarantine\<stamp>\`；不释放空间。
- 核验：旧目录不在原位置、隔离目录存在、current 仍可解析且未改变。
- 回滚：`Q.restoreMoves`；原位置被占用则整体拒绝。
- 永久删除：`quarantine.purge` 已把 `ai.quarantine-old` 加入 `PURGEABLE`；仍需「永久删除隔离目录」单独确认。

## 3. 下一批建议

1. **进程解释（只读）**：在结束计划里展示「父链/启动项/服务/是否受保护」；不读命令行，降低误结束。
2. **Delivery Optimization 只读枚举**，先只展示文件数与占用，再讨论删除动作。
3. **系统维护类**（Windows Update 缓存、TRIM、DISM 镜像检查、WinGet 修复）：每个都要单独确认；TRIM/DISM 需管理员，不能进自动批次。
4. **AI 清理扩展**：只有在恢复副本、SQLite 一致性、按工具退出/占用全部做完后才考虑；否则保持隔离旧版本。

## 4. 明确不做

- 不批量结束进程；不做服务控制、关机/重启、外设弹出、防休眠。
- 不删除 AI 会话/数据库；不读 JSONL/SQLite 正文。
- 不复制 Mole 的 232 行清理规则表、UI/品牌资产、许可实现。
- 不把「旧版本」自动等同可删；没有 current/pin 证据的根不出现隔离按钮。

## 5. 验证

```powershell
cd E:\cc\compter_manager
node --test "tests/*.test.js"     # 289/289
```

首批新增测试：

- `tests/actions.test.js`：`process.end/force-end` 的 PID/创建时间核对、确认短语、核验退出、不可回滚；进程保护（系统关键名、系统目录、勿动、自身）；`ai.quarantine-old` 的 current/上一版保留、隔离与回滚。
- 既有 `tests/actions.test.js` 的 28 个动作一致性检查、`tests/review-fixes.test.js` 的 `PURGEABLE` 一致性检查同步更新。

## 6. 关联

- 只读整合台账：`docs/history/MOLE-3.3.md`
- 变更记录：`CHANGELOG.md` 3.4.0
- 动作契约：`docs/CONTRACT.md` §5、§6.8、§6.9
