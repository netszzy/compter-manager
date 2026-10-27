# 多 Agent 巡检台（compter_manager）

把「Windows 11 原生多 AI Agent 巡检」固化成一个本机窗口工具：一键只读巡检，分级给出下一步建议；你可以逐项确认后执行隔离、缓存清理或结束一个已确认身份的进程；隔离可回滚，缓存与进程结束会明确标注不可回滚，全程留痕。

- 技术栈：Node 24 标准库 + PowerShell 7 + 系统自带 Edge（应用窗口模式）。零第三方依赖。
- 版本 5.2.1（契约 schema 2、apiVersion 4；变更见 [CHANGELOG.md](CHANGELOG.md)）。5.2.1 是一轮全量审阅修复：确认绑定到计划指纹、CLI 只执行已展示的计划、提权执行绑定校验过的字节、陈旧锁按代际接管、隔离/回滚改用原子不覆盖移动并核验对象指纹，未知值不再被报成成功。5.2 的变化下钻、5.1 的 DO / Cargo 缓存清理与 5.0 的治理台账、基线、报告分层保持不变。
- 流程说明：[docs/WORKFLOW.md](docs/WORKFLOW.md)；模块契约：[docs/CONTRACT.md](docs/CONTRACT.md)；架构与不变量：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)；5.0 规划：[docs/plan-5.0.md](docs/plan-5.0.md)；源规格：[docs/history/source-report-2026-10-15.md](docs/history/source-report-2026-10-15.md)。

## 启动

双击项目根目录的 `start.bat`（或桌面快捷方式「多 Agent 巡检台」）。脚本会：

1. 用 PowerShell 7 探测端口 18086（备用 18087/18186/28086），已在运行就直接开窗口；
2. 否则在后台启动 `node src/server.js --auto-exit`（只监听 127.0.0.1）；
3. 用独立配置目录的 Edge 应用窗口打开界面。窗口关闭约 2.5 分钟后服务自动退出。

无界面用法：

```bash
node src/cli.js scan
```

CLI 与窗口默认增量巡检。`--full` 强制完整测量（空间阶段可能需约 9–10 分钟，另有最多 30 秒占用检查）；当 E: 卷静默、C: 仍活动时，默认会沿用 E: 长尾结果、重测 C: 快目标并重新发现 C: Codex 根，整次约 1 分钟。C: 日常活动不会单独触发 E: 上长尾重测。只选 `--phases space` 而未实采 `system` 时不允许跳过，并会明确提示按完整测量执行。

```bash
node src/cli.js scan --full
```

```bash
node src/cli.js report
```

`scan` 支持 `--phases system,agents` 只跑部分阶段，`--trigger pc-audit` 标记审计工作流来源；另有 `list`、`report`（摘要）、`evidence`（完整证据）、`handoff`、`summary`、`trend`（历史趋势，`--limit N`）、`ledger`（台账）、`diff`（巡检差异）、`baseline`（固定基线）。

硬件健康的物理盘状态、事件与 GPU 查询不提权。非管理员如需额外读取可靠性计数，必须对**新巡检**逐字确认：

```bash
node src/cli.js scan --phases health --elevated-reliability --confirm 采集磁盘可靠性计数
```

窗口硬件健康页有同一确认入口。UAC 取消或失败不会改变系统设置；已是管理员时工具直接运行受版本控制的 `-File/-OutFile` 只读脚本，不弹 UAC。

一键修复（2.0，分级 + 每项执行后复扫自愈，详见 [docs/CONTRACT.md](docs/CONTRACT.md) 第 6.1 节）：

```bash
node src/cli.js fix --level safe --dry-run
```

```bash
node src/cli.js fix --level standard --dry-run
```

预演输出的 `next` 字段就是确认后执行的命令（`--confirm 执行安全修复|执行标准修复 --expect '<预演清单>'`）；`fix --policy` 打印动作→级别→回滚的分级表。默认级别见 `config/audit.config.json` 的 `autoFix.level`（`safe`）。

4.0 已移除 `playbook` 兼容入口：旧命令会提示改用 `fix --level safe`，并以退出码 2 结束；不再有 `resolved/appeared/remaining` 形状。新报告统一是 `*-fix-safe.md` 或 `*-fix-standard.md`，历史 `*-optimize-safe.md` 保留。

治理台账、差异、基线与变化下钻（5.0–5.2，只写本工具 `state/`）：

```bash
node src/cli.js ledger list
node src/cli.js ledger init --confirm 初始化巡检台账
node src/cli.js ledger set git:dirty-repos --status accepted --reason "常驻工作区，已确认" --review-at 2026-11-01
node src/cli.js diff --baseline
node src/cli.js baseline set 20261019-092721 --label "正常状态"
node src/cli.js handoff 20261019-092721 --json
```

5.2 起 `diff` 同时给出仓库级与空间目标级明细：新增/不再发现的工作副本、新增变脏与变干净、分支与提交变化，以及各缓存/构建目标的增长与缩小。发现截断、状态未知或测量未完成时不猜测，只在 `limits` 里写明「未判定」。窗口「执行记录 → 巡检差异」与总览「自上次相比」显示同一份数据；`--json` 输出完整明细。

也支持清理目录的只读评估（不删除任何东西，逐条给出能不能清、大概多少、被什么挡住）：

```bash
node src/cli.js rules
```

单个动作：`actions` 列出可用动作，`plan <动作> [--params <JSON>]` 只生成计划（只有一个可用实例时可省略参数），`do --plan <计划ID> --confirm <短语>` 执行此前展示过的计划（`do <动作>` 只生成并展示计划，不执行），`history` 看执行记录，`rollback <执行ID> --confirm "回滚 <ID前6位>"` 回滚。

AI 数据治理（3.3 起只读采集，3.4 起可逐根隔离旧版本，随 `agents` 阶段执行）：统计 21 个工具数据根、5 个版本根、旧版本与 Claude/Codex 会话文件的年龄和大小。只 `readdir`/`lstat`/读启动脚本，**不读 JSONL/SQLite 正文、不执行任何工具**。当前版本未确认（launcher identity 未读 PE 版本、启动脚本没有版本引用、current 链接缺失）时**不判定旧版本**；正在运行的版本即使目录看起来旧也保留。旧版本可由你逐根生成隔离计划（保留 current 与上一版、同卷可回滚）；超龄会话仍只作为只读发现，不提供删除入口。

进程结束（3.4）：`process.end` 只请求关闭主窗口，`process.force-end` 才会强制结束。两者都只针对巡检前 25 个进程中的已确认 PID，先核对创建时间防 PID 复用，拒绝系统关键进程、系统目录、勿动名单、本工具自身/父进程/子进程（允许根 = `config.processEndRoots`，有值时替换默认用户目录，`projectRoots` 始终允许）；每项都需要生成计划并逐字确认，**不可回滚**，不会批量执行。

在本目录打开 Claude Code 时，还可以运行两个工作流：

- `pc-audit`（`.claude/workflows/pc-audit.js`）：只读巡检，再从入口、数据风险、空间口径三个视角独立复核，最后交付中文报告与交接说明。
- `pc-optimize`（`.claude/workflows/pc-optimize.js`）：先只读预演，默认**到此为止**；要真正执行，必须由你本人核对清单后把级别短语与该 `expect` 清单一起回传（`{ "level": "standard" }` 才纳入标准级）。执行后由独立复核员用全新进程核对每个改动，最后列出需要你决定的事项与默认建议。`{ "dryRun": true }` 强制只预演。

## 界面

| 页 | 内容 |
|---|---|
| 总览 | 一句话建议、关键指标、与上次相比的变化、先做的动作、高/中风险发现。低风险、提示和采集状态收在折叠里。完整结论仍在报告第一节 |
| 治理队列 | 台账状态（新发现/已知/计划处理/已接受/已解决/重新出现）；逐条标记、接受并设复核日期；首次运行可把当前发现初始化为已知。先做的建议与暂缓项仍在这里 |
| Agent 入口 | CLI 的全部 PATH 命中、包装器目标、版本与各份安装；桌面应用；管理工具；AI 数据治理（工具数据根、版本根/旧版本、会话文件超龄）；确认 current/pin 后可逐根隔离旧版本 |
| 进程与启动项 | 前 25 个私有内存进程；结束计划展示父链、启动项/服务匹配与保护原因（不读命令行）；允许结束的进程显示「结束/强制」按钮，计划与逐字确认后才执行；启动项、计划任务与服务仍只读 |
| 系统与磁盘 … 硬件健康 | 页首是本节发现（高、中风险展开，其余折叠），下面才是明细、证据与覆盖限制；空间页新增 Go 构建缓存与传递优化只读卡片；硬件健康页在物理盘之后显示电池健康（有电池时） |
| 执行记录 | 每次动作的计划快照、日志、核验结果，回滚与「观察后永久删除」入口；页首显示与上次巡检的差异与固定基线 |
| 报告与交接 | 摘要 / 证据附录 / 交接说明 / 交接 JSON；可复制或导出四件套到 `reports/` |

## 安全边界

- **采集层严格只读**：不安装、不删除、不改注册表/计划任务/服务/PATH、不改 Git 状态；Git 只允许白名单查询子命令并带 `--no-optional-locks`；不读凭据与会话数据库内容。进程枚举不请求 `Win32_Process.CommandLine`，因此**运行中进程的命令行不落盘**；但登录项、计划任务与快捷方式自身的命令（含参数）是巡检证据的一部分，会落 `runs/`，写入前按已知凭据形态脱敏——脱敏是黑名单式的，仍可能有残留，敏感启动项请自行核对。超时或取消时只强杀本工具自己派生的子进程树。可选可靠性计数必须通过新巡检的独立确认，使用仓库脚本和临时 JSON 文件。
- **修复层不是只读，但每个动作仍按计划执行**：进程结束、AI 旧版本隔离、隔离目录永久删除都必须由你逐项生成计划并逐字确认；进程结束不可回滚，且不会批量执行。采集阶段仍然不会在后台自动结束任何进程。
- AI 数据治理只读文件的**元数据**：`readdir`/`lstat`/读启动脚本（≤64KB），不解析 JSONL、不打开 SQLite、不执行 Agent 工具。旧版本可以逐根隔离（保留 current 与上一版、同卷可回滚）；超龄会话只报告，不提供删除入口；当前版本无法静态确认时不判定旧版本。
- 进程结束只按巡检前 25 个进程中的 PID + 创建时间确认身份；拒绝 PID≤4、本工具自身/父进程/子进程、读不到程序路径、Windows/Program Files/ProgramData 内进程、系统关键进程、`config.protectedNames` 与巡检勿动名单。温和结束没有主窗口就失败，必须另生成「强制结束」计划；每项都要逐字确认，**不可回滚**。
- 电池只读 `Win32_Battery` 与 `root\wmi` 的三个 `Battery*` 类；不退电、不改电源计划、不据此暂停任务。
- 治理台账只写本工具 `state/`：状态、原因、复核日期与路径摘要。**台账只影响呈现与提醒，不改变动作可用性、保护闸门、一键修复挑选或勿动清单**；接受高风险项必须填原因与 30 天内的复核日期，页首始终计数、报告附录保留。
- 传递优化采集仍只读，不收集含签名参数的 SourceURL。清理计划会重新枚举完整清单，按 `FileSizeInCache` 估算上限，只绑定未固定文件的 `FileId`；执行前再次复核，只向系统提供程序提交这些 ID，保留固定文件与计划外文件。非管理员计划会阻断，**不自动提权、不停止服务**；删除或核验失败不会报成功。
- Cargo 清理需要已安装且来源可信的 `cargo-cache.exe`，本工具不自动安装。默认采集 `%USERPROFILE%\.cargo\registry`；自定义 `CARGO_HOME` 时，需把 `spaceTargets` 中 `cargo-registry.path` 配成同一位置后重新巡检，否则计划阻断。执行绑定该 `CARGO_HOME`，只清注册表 `index/cache/src`，不动 `bin`、Git 依赖与项目 `target/`；忙碌、链接、未知状态会阻断，核验确认三个子目录确实清空。
- Go 构建缓存只执行 `go clean -cache`，不动模块缓存。DO、Cargo 和 Go 缓存清理均不可回滚，始终逐项确认，不进入自动修复批次。
- 变更只能经「生成计划 → 逐字确认 → 服务端复核指纹 → 保护闸门 → 执行 → 核验」，文件与目录先同卷改名隔离，永久删除需单独确认。
- 一键修复只批量执行可回滚的隔离与导出；卸载、安装、清理缓存、永久删除、改 PATH/注册表/服务在代码层固定为逐项确认，任何级别都不会自动执行。批量执行以「预演清单」为门票：命令行、窗口与 Claude 工作流都必须在执行前拿到 `--expect` 清单，缺省只能预演（`runFix` 单一收口，不在各入口重复判断）。
- Claude 工作流 `pc-optimize` 默认只到预演为止；要真正执行，必须由你本人核对清单后把级别短语与该 `expect` 清单一起作为入参回传，工作流不再代填短语、也不再自行从预演拼清单。
- 为读取 Agent 版本，巡检会对 PATH 上解析到的入口执行一次 `--version`（`.cmd/.bat` 经 cmd.exe、`.exe` 直接运行、`.ps1` 经 pwsh）。3.2 起这一步要求入口**或其解析出的包装目标**落在已知安装基（npm/pnpm 前缀、独立安装目录、`Programs`、Codex 后端目录、用户目录点目录）之内，否则不执行并记「来源未验证」；版本查询的 cwd 是工具自己的 `.tmp`，不是本项目目录，避免第三方 CLI 在仓库里留痕。
- 本地服务：仅 127.0.0.1，随机 token、Host 校验、同源与 JSON 校验、CSP。

## 目录

```
config/audit.config.json   可调配置（Agent 列表、项目根、缓存目标、保护路径、阈值、AI 数据治理、台账复核期限）
src/schema.js              schema 1 内存迁移；不回写旧 runs
src/incremental.js         卷静默 / TTL / configHash 复用谓词
src/collectors/            七个只读采集器（含 health、AI 数据元数据 aiData、Go/DO 口径）+ fsmeasure
src/rules/                 只读规则层：pathguard/cleanRules/assess、diskPolicy、knownItems、presence、aiData、battery、
                          actionMeta（动作元数据单表）、findingKeys（发现身份）
src/governance/            纯函数：ledger 状态机、diff 差异计算
src/ledgerStore.js         台账存储/锁/审计；src/baselineStore.js 固定基线
src/elevated.js            单一只读 UAC 路径（仅 reliability.ps1）
src/analysis/              发现、分级、下一步建议
src/report/                摘要、证据、交接说明、交接 JSON（renderSummary/renderEvidence/renderHandoff/renderHandoffJson）
src/actions/               动作目录、计划/执行/回滚生命周期、保护闸门、隔离、进程结束（process.js）
src/autofix.js             一键修复：级别、挑选、执行后复扫与自愈回滚、修复报告
src/history.js             runs/history.jsonl 历史趋势
src/http/                  routes/jobs/static/security（server.js 只做装配）
src/commands/              CLI 命令表（scan/fix/ledger/diff/baseline/report…）
src/server.js  web/        本地服务与窗口前端（web/js/main.js 为 ES 模块入口）
web/shared/                前后端共用的格式、测量判定、标签、确认短语、趋势指标与区块表（单一来源）
web/js/core/store.js       前端状态容器；web/js/ui/confirm.js 共用逐字确认框
src/input.js               CLI 与本地服务共用的入参清洗
（零第三方依赖；仅 Node 24 标准库 + PowerShell 7 + 系统 Edge）
docs/history/MOLE-3.3.md           Mole 0.14.0 findings 04–14 的只读整合台账与取舍
docs/history/MOLE-3.4-repair.md    Mole 可修复机制再梳理、进程结束与 AI 旧版本隔离的边界
docs/plan-5.0.md                   5.0 升级规划与阶段验收
state/                     台账、基线与审计（运行时生成，不进版本库）
runs/  logs/  reports/     巡检产物、执行日志、导出（运行时生成）
tests/                     node --test "tests/*.test.js"
```
