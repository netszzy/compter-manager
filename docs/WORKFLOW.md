# 标准工作流程：Windows 多 Agent 本机巡检与安全治理

本流程由 2026-10-15 的人工只读巡检（`docs/history/source-report-2026-10-15.md`）固化而来。
工具（窗口 / CLI）把每一步都做成可复现的代码；人只在「确认计划」这一个闸门上做决定。

**本质约束**：巡检零副作用；任何变更都必须经过「只读重查现场 → 列出确切对象与回滚 → 用户逐字确认 → 隔离优先 → 执行后核验」这条链，
而有未提交工作的仓库、会话/凭据/数据库、勿动清单在代码层直接拒绝。

## 总览

```
只读巡检（7 阶段） ─→ 分析分级 ─→ 下一步建议 ─→ 生成计划（只读前置检查）
                                                   │
                                     用户逐字输入确认短语
                                                   ↓
                                   执行（重新核对指纹）─→ 核验 ─→ 记录
                                                   │
                                     回滚（隔离类） / 观察后永久删除（单独确认）

一键修复（2.0）：复扫 ─→ 按级别挑可回滚动作 ─→ 预演 ─→ 级别短语确认 ─→ 逐项：执行 → 复扫核验 →（失败/意外 → 自动回滚）─→ 修复报告
```

## 第一段：只读巡检

| 阶段 | 采集器 | 内容 | 关键口径 |
|---|---|---|---|
| 1 系统与磁盘 | `system` | Windows 版本/Build、CPU、内存、卷、物理盘映射 | 同一物理盘的多个分区互相复制不算备份 |
| 2 进程与启动项 | `processes` | 按程序路径+父子链归组的进程资源、启动文件夹、Run、非 Microsoft 计划任务、服务 | 进程数不等于会话数；工作集含共享页；命令行不落盘；启动文件夹与 Run 按 StartupApproved 区分已禁用项（无记录视为启用）；计划任务 Disabled 译成已禁用，到点不会运行，不是删除许可 |
| 3 开发环境 | `devenv` | Git/Node/Python/npm/pnpm/uv/Corepack/Rust/Cargo/cargo-cache/winget/Scoop/Choco/WSL/Docker | 不启动 WSL 发行版；「未发现 Windows 侧 Docker」不等于整机没有；Cargo 清理需要来源可信的 cargo-cache，本工具不安装 |
| 4 Agent 入口 | `agents` | 每个 CLI 的全部 PATH 命中、包装器目标、版本、各份安装；桌面应用；管理工具；3.3 追加 AI 数据治理（21 个工具数据根、5 个版本根、旧版本与会话文件年龄/大小，只读元数据） | PATH 以注册表为准；版本优先实际 `--version`，失败退包元数据；AI 数据不读 JSONL/SQLite、不执行工具，当前版本未确认时不判定旧版本 |
| 5 项目与 Git | `git` | 有界发现仓库，status/worktree list，冲突、领先落后、stash | `--no-optional-locks`，关闭 fsmonitor/untrackedCache/自动维护；不 fetch；核对索引前后不变 |
| 6 缓存与空间 | `space` | 缓存目标（含 Go/Cargo 构建缓存）、构建目录、旧 Codex 版本、会话目录体积、传递优化文件只读枚举 | 实际分配口径、`dev:ino` 去重、外部硬链接单列、不跟随 junction、超时如实标下界；DO 巡检只读、不输出 SourceURL，删除只在 5.1.1 的逐项确认动作里按 FileId 执行 |
| 7 硬件健康（3.0） | `health` | 物理盘健康、可选可靠性计数（通电时间、温度、读写错误）、近 7 天 System 日志磁盘类错误/警告、NVIDIA GPU、3.3 电池健康（容量/循环/功率） | 健康状态/事件/GPU/电池不提权；非管理员只有新巡检逐字确认 `采集磁盘可靠性计数` 后，才对仓库只读脚本做一次 UAC。已是管理员时用 `-File/-OutFile` 进程内读取。UAC 失败不更改 `isAdmin`；未知不记 0；无电池是事实而不是错误 |

运行方式：窗口右上角「重新巡检」和 CLI `node src/cli.js scan` 默认增量；`node src/cli.js scan --full` 完整重测。E: 静默、C: 活动时沿用 E: 长尾、重测 C: 快目标与 Codex 根，常见整次约 1 分钟；E: 不静默仍可能约 9–10 分钟，另有最多 30 秒占用检查。`--phases space` 未实采 system 时不跳过。`pc-audit` 工作流使用 `scan --full --trigger pc-audit`。
产物：`runs/<id>/scan.json` schema 2、`report.md`（摘要）、`evidence.md`（完整证据）、`handoff.md`、`handoff.json`、`diff.json`（保留最近 20 次；基线巡检不被轮换删除）；旧 schema 1 只在读取时迁移到内存，不回写。每次巡检另向 `runs/history.jsonl` 追加 schema 2 指标行，`node src/cli.js trend` 查看历史差值；达到阈值的变化同时成为 `trend-*` 发现。

### 5.0–5.2：治理台账、差异、基线与变化下钻

- **台账**：每次完成的持久化巡检后，`state/ledger.json` 记录每个发现的 `new/known/planned/accepted/resolved/reopened`；下一次仍存在且未处理的 `new` 自动转 `known`；只有所属区块本次实测成功时，「消失」才会转 `resolved`；复用/跳过/部分完成只记「未重测」。
- **决策**：窗口「治理队列」或 `node src/cli.js ledger set <findingKey> --status ...`；接受必须有原因与复核日期（高风险最远 30 天）。`ledger init --confirm 初始化巡检台账` 把首次运行时的当前发现标为已知。
- **差异**：`node src/cli.js diff [--from ID] [--to ID] [--baseline] [--json]`；窗口总览显示「自上次相比」，执行记录页显示完整差异。不可比区块只记 `notMeasured`，不产生假消失。5.2 起差异下钻到工作副本与空间目标：新增/不再发现、新增变脏/变干净、分支与提交变化、各缓存目标增长与缩小；发现截断、状态未知或测量未完成时只写「未判定」，不猜。
- **交接 JSON**：`node src/cli.js handoff <巡检ID> --json`；也可从窗口「报告与交接 → 交接 JSON」复制或导出。
- **基线**：`node src/cli.js baseline set <巡检ID> [--label ...]`；基线只是对比参照，不是清理/删除授权；基线巡检会被轮换保护。
- **边界**：台账只影响呈现与提醒，不改变动作可用性、保护闸门、一键修复挑选或勿动清单。

## 第二段：分析分级（`src/analysis/`）

- **发现**按 高/中/低/提示 排序：数据风险（有改动的仓库与附加 Worktree、冲突）> 入口问题（失效包装器、多份安装、`code` 指向其他 IDE）> 空间 > 工具与覆盖限制。有改动的仓库在明细里再分成「有已跟踪改动」和「只有未跟踪条目」；后者同样默认保护，不能据此清理。
- 3.3 追加：AI 数据（`ai-old-versions`/`ai-pin-unknown`/`ai-stale-sessions`）与电池（`battery-health`/`battery-low`）只在发现层表达；旧版本与超龄会话**不进入** A/B/C 清理分级，也不产生动作。
- **清理分级**：
  - A 级（可先申请批准）：npm 内容缓存 `_cacache`、pip 缓存。
  - B 级（项目级确认）：构建目录、旧 Codex 独立版、uv/pnpm 未引用缓存。
  - C 级（默认不动）：会话/认证/配置、Worktree 与未提交代码、`.git`、数据库、模型、WSL、代理/远控/沙箱/业务服务。
- **收益**只把 A 级与 B 级里可确认的部分相加；uv、pnpm、Temp、运行时写进「不计入收益」并说明原因。

## 第三段：下一步建议（默认顺序）

1. **入口治理**（交接说明 B，建议先做）：隔离失效包装器 → 隔离被遮蔽的旧版本入口（只改名包装器，包不动）→ 视需要重装 → 回版本中心核对。卸载重复安装单列为暂缓项「移除重复安装」。
2. **保护未提交工作**：导出保护清单（有改动的仓库/Worktree、会话目录）。
3. **复用现有工具**：Agent 版本中心、OrcaTerm、Process Explorer、存储感知。
3.6 **可回滚的修复**（2.0，不推荐、按需）：隔离 Git 不认的 `.git` 标记（标准级可自动）；清理用户级 PATH 的失效/重复条目（只改 HKCU，逐项确认）。
4. **第一轮缓存清理**（A）：磁盘宽裕时不推荐。
5. **第二轮条件性候选**（B）：构建目录隔离、旧 Codex 隔离、uv/pnpm prune。
6. **补充诊断工具**（C）：WizTree / Process Explorer。
7. **Pane 试点**（D）：只生成安全试点清单并打开发布页，不接正式项目。

## 第四段：执行闸门（`src/actions/`）

每个动作固定走同一条链，没有绕过的入口：

1. **生成计划（只读）**：重查现场，给出确切对象、将运行的命令、保留项、影响、预计收益、备份/隔离方式、回滚方式、前置检查（阻断项不过不能执行）。
2. **确认**：中/高风险动作必须逐字输入确认短语（例如「清理 npm 内容缓存」）；计划 15 分钟过期。
3. **执行前复核**：服务端重新生成计划并比对指纹，现场变化即拒绝；保护闸门拒绝盘根、用户目录根、受保护路径、含 `.git` 的目录、有改动的仓库；全局互斥，同一时刻只有一个变更。
4. **执行**：缓存只走官方管理命令（`npm cache clean --force`、`pip cache purge`、`uv cache prune`、`pnpm store prune`）；文件与目录一律先**同卷隔离**、不直接删除：包装器原地改名 `.disabled-by-compter-manager`；构建目录移到同卷、仓库外的 `<盘符>:\.cm-quarantine\<时间>\`（不能在仓库里原地改名，否则新名字逃出 `.gitignore` 变成未跟踪内容）；无效 `.git` 标记改名 `.git.cm-quarantine-<时间>`。
5. **核验与记录**：执行后重新测量/解析入口，结果和日志写入 `logs/actions/<execId>.json`。
6. **回滚 / 永久删除**：隔离类可一键回滚（确认短语「回滚 <ID 前 6 位>」）；观察无误后才能在「执行记录」里单独申请永久删除（确认短语「永久删除隔离目录」）。

恢复能力的差异必须如实对待：缓存可重新下载但不能逐字节恢复；构建目录能重建的前提是源码、锁文件和工具链都在；同盘改名隔离不释放空间。

### 3.4 新增：进程结束与 AI 旧版本隔离

- **进程结束**（`process.end` / `process.force-end`）：只针对巡检 top 25 中的进程；计划阶段用 `Get-CimInstance Win32_Process` 复核 PID、`CreationDate`、名称与路径，执行前再核对一次（±2 秒）防 PID 复用。只允许用户目录与 `config.projectRoots` 内的程序；PID≤4、本工具自身/子进程、系统目录、系统关键进程、勿动名单一律拒绝。温和结束只调用 `CloseMainWindow()`，没有主窗口或 5 秒未退出即失败；强制结束才 `Kill()`。两者都逐字确认，**不可回滚**，不批量执行，不做服务控制。
- **AI 旧版本隔离**（`ai.quarantine-old`）：只处理 `agents.ai.versions.roots` 中 `pinVerified=true` 且 `oldCount>0` 的非 Codex 根；计划阶段重读 current/pin、`planKeep`、`processesUnder`、占用检查；只移动旧版本（保留 current 与上一版）到 `<root>\.cm-quarantine\<时间戳>`，可回滚。没有 current/pin 证据的根不出现按钮；永久删除仍需 `quarantine.purge` 单独确认。
- 仍然只读的部分：启动项、计划任务、服务、注册表、PATH、AI 会话正文/SQLite、电池；进程结束不会读取或持久化命令行。

## 第五段：落地优化（分级一键修复）

巡检之后要真正动手时，统一使用分级**一键修复**（`src/autofix.js`，级别表见 [docs/CONTRACT.md](CONTRACT.md) 第 6.1 节；3.x 的历史说明见 [docs/history/PLAYBOOK-3.x.md](history/PLAYBOOK-3.x.md)）：

1. `node src/cli.js fix --level safe --dry-run`（或 `--level standard`）只读预演：列出每项的级别、风险、对象和回滚方式。
2. 窗口「下一步建议 → 一键修复」或命令行 `--confirm <级别短语> --expect '<预演清单>'`（工作流用 `--expect-b64` 传 base64，避免把清单拼进 shell）执行；只执行预演里出现过的项目。预演清单里的 `planFingerprint` 会在执行前复核，复扫后目标集合变化时该项不执行。窗口不再有独立优化预案面板。
3. 每项执行后自动复扫相关区块；动作核验失败、复扫失败或出现意外的新发现 → 自动回滚该项并记原因；自动回滚失败 → 停止本批。
4. 修复报告 `reports/<时间>-fix-<级别>.md`。卸载、安装、清理缓存、永久删除、改 PATH/注册表/服务永远是「逐项确认」，不进任何级别的自动批次。

Claude Code 工作流 `pc-optimize` 默认跑 `fix --level safe`，只有显式参数 `{ "level": "standard" }` 才跑标准级。

4.0 已移除 `playbook` 兼容入口：`node src/cli.js playbook` 会提示改用 `fix --level safe` 并以退出码 2 结束，`/api/playbooks*` 不再存在。

## 第六段：交接

「报告与交接」页分「报告摘要 / 证据附录 / 交接说明 / 交接 JSON」；导出会在 `reports/` 写四件套（`<巡检ID>-report.md`、`-evidence.md`、`-handoff.md`、`-handoff.json`）。交接说明写明授权边界、本机基线、必须保留项、空间候选（注明不是删除授权）与 A/B/C/D 下一步，可直接贴给另一个 Agent；交接 JSON 供程序读取。

## 维护

- 调整 Agent 列表、项目根目录、缓存目标、保护路径：改 `config/audit.config.json`。
- 改 schema：先改 `docs/CONTRACT.md`，再改采集器、`tests/fixtures/scan.sample.json` 和消费方。
- 测试：`node --test "tests/*.test.js"`（带引号的通配；本机 Node 下 `node --test tests/` 会报错），或 `npm test`。
- 4.0 重构期间，每次结构改动后跑 `npm run golden -- check`（黄金回放，与 `.tmp/golden/out/baseline` 逐字节比较），见 [refactor-4.0-plan.md](refactor-4.0-plan.md) 第 6.1 节。
- 版本记录：`CHANGELOG.md`。
