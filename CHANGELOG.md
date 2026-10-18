# 变更记录

## 3.1.0（2026-10-18）

新增只读规则层 `src/rules/`，把对 Mole 0.14.0 的静态逆向结论落成可复用的判定与目录（分析报告与数据见 `E:\cc\Mole`）。

- `pathguard.js`：纯函数删除守卫，语义取自对方 `Mole.Core.Safety.PathGuard` 的 20 个校验器（缓存四根、回收站 `$R/$I` 顶层配对、管理员白名单、个人目录/桌面 `.lnk`、MSIX 包家族、scoop `current` 与 Steam shadercache、协议/Classes/NativeMessagingHosts/Uninstall 注册表坐标、密钥存储）。默认拒绝，每条拒绝带英文 `code`（回溯用）与中文 `reason`；不碰磁盘、不提权。
- `cleanRules.js`：19 字段清理目录（`Id/Section/Label/Root/Pattern/…/MinAgeDays/BlockingProcesses/Safety/FilePatterns/KeepDirectories/OwnerLock/RequiresAdmin/ExternalRoot/Trim/WholeChildren/KeepChildren/QuitTargetsAreOneApp`），枚举取值经对对方元数据 Constant 表实测证实为声明序；目录内容为本项目自有判断，未复制第三方策展表。`validate()` 自检枚举合法性、pattern 形态与「需提权者必须 ReviewOnly」。
- `assess.js`：只读评估。通配单层展开、`keepDirectories` 保留、`minAgeDays` 只计超龄内容、`filePatterns` 白名单；结果标注为下界并聚合限制（层级/条目数上限、跳过链接、不可读计数），不把未知记成 0。
- 磁盘低容量告警改为**迟滞双阈值**（`src/rules/diskPolicy.js`，语义取自 Mole `DiskSpaceAlertPolicy`）：告警线沿用配置的 15% / 60 GiB 不变，新增恢复线 = 告警线 × `thresholds.diskFreeRecoverFactor`（缺省 1.5）；上次已告警的盘必须越过恢复线才解除，消除临界抖动导致的提示闪烁。"上次状态"由既有 `runs/history.jsonl` 的 volumes 按同一阈值重算，不新增落盘状态；历史里没有这块盘按未知处理。`held` 为真时告警文案说明"已回到告警线之上但未到恢复线"；把 `diskFreeRecoverFactor` 设为 1 即退回旧的一次性判定。本机 8 块盘新旧判定逐盘比对一致。
- 执行前硬闸：`src/actions/guard.js` 的 `staticCheck()` 接入 `ruleVetoes()`，新增四类不可被 `allow` 豁免的拒绝 kind —— `packaged`（包数据根）、`scoopCurrent`（scoop 在用版本）、`steamLibrary`（`steamapps` 库根）、`secret`（密钥/凭据存储）。判定为纯路径函数，只否决不放行，普通项目目录零命中；`tests/rules-veto.test.js` 7 例含"allow 也绕不过"的断言。
- `node src/cli.js rules [--scan ID] [--admin]` 输出各规则状态、字节与阻塞原因；进程占用取自既有 `processes.top[].name`（不含命令行）。无巡检记录时明确记为「未做占用判定」而非放行。
- `src/collectors/processes.js` 的 `startup` 补齐 4 类启动源（`runOnce` HKCU/HKLM/HKLM32、`policyRun` 策略托管项单独成组、`winlogon` 的 Userinit/Shell、`packagedTasks` 走 AppModel Repository + AppxManifest 的 startupTask 扩展 + SystemAppData 的 State），并给每项加 `source`，取值严格对齐 Mole 的 15 个 `StartupSource` 枚举名；`StartupApproved` 扩到 RunOnce 且新增 `startupApprovedOpened`，只有确认键存在才允许「无记录=启用」。策略项与 Winlogon 没有禁用标志 → `enabled` 恒 `null` 并记限制，绝不当作"禁用"或"没有"。全程只读（`OpenSubKey(...,$false)`，区分 AccessDenied 与键不存在）。
- 修复分类层 `src/rules/skipReasons.js`：动作 traits（`writesDisk / needsIdle / requiresAdmin`）+ 稳定跳过码（`notNeeded|busy|requiresAdmin|restartPending|recentlyDone|manual|levelHigher|unavailable|…`）。`fix` 的 `items[]`/`deferred[]` 各带 `skip`，结果新增 `skips` 聚合，报告新增「为什么没做（按原因归类）」，`--policy` 标注写盘与待空闲；`config.autoFix.recentGraceHours` 缺省 0，不接数据源时与 3.0 行为一致。
- `src/rules/knownItems.js`（已知大资产标签，语义取自 Mole `AnalyzeKnownItems` 九类）：只回答"这是什么"，不改 `tier`、不给 `actionId`、不进 `ruleVetoes`。接线仅两处文字——清理分级条目的 `knownItem` 与说明尾部 `；识别为X`，勿动清单里的 `（识别为X）`；`%LOCALAPPDATA%\wsl` 与登记发行版目录的一层容器都能认出，向上超过两层不算容器，避免把 `C:\Users` 说成 WSL 数据。`isDirectory` 未知时只走不依赖形态或名字唯一的分支，缺 `.vbox` 子项清单就不判定。
- `src/rules/presence.js` + `system` 区块 `presence` 字段（只读在场事实，语义取自 Mole `DisplayPresence`）：新增 `Get-Process -Name LogonUI` 与 `root\wmi WmiMonitorBasicDisplayParams.Active` 两步独立只读查询；`sessionLocked/displayOn/away` 三值，未知不等于未锁屏、不等于熄屏，来源没上报与查询失败各自只说一遍。**不据此暂停任何任务、不降级任何发现**（巡检在进程外触发，服务内没有可暂停的采样循环）；报告系统表新增「在场状态（只读）」一行，旧巡检无该字段显示「未采集」。
- 未改动 `scan.json`（仍 schema 2）、动作闸门与执行链；`tests/rules.test.js` 17 例覆盖归一化、四类根、回收站、scoop/Steam/MSIX、注册表坐标、密钥存储、目录自检与 7 种评估状态，全部使用假 fs；`tests/rules-known-items.test.js` 7 例、`tests/rules-presence.test.js` 6 例（含"导出面没有严重度/暂停/动作"的权限断言）、`tests/collectors-sys.test.js` 5 例在场采集与 `tests/report.test.js` 1 例，`node --test "tests/*.test.js"` 245/245。


## 3.0.0（2026-10-18）

把一次性巡检窗口升级为可重复、可增量、可对照历史的本机治理运行时；保留只读采集、127.0.0.1、空闲退出与既有动作闸门。

- `scan.json` 契约升为 schema 2；schema 1 只在内存迁移、不回写；未知 schema 明确报错，不按 `toolVersion` 猜测。
- 默认空间增量要求本 tick 实测 system、卷可用空间变化小于阈值、每单元 `measuredAt` 未过 TTL、`configHash` 相同；`pnpm-store-e` 的 time-budget 下界可复用；`buildScan` 按配置根复用/重扫。`--full` 保留完整重测，未实测 system 时 `--phases space` 不跳过。
- 对本 tick 重测的 A/B 目标和构建目录增加有界占用采集，walk 与 Restart Manager 共用 30 秒预算；进程返回值只留 PID/名称，不持久化命令行；沿用结果不发射过期锁定发现。
- 历史写 schema 2 指标与空间新鲜度；新增卷空间下降、磁盘错误、异常盘、脏仓库跳变 `trend-*` 发现，历史高/中/低计数排除趋势项。
- `analysis.backupIdentity` 与保护清单按实时物理盘映射生成；映射缺失时明确回退，不再把盘符组写死。
- 普通健康采集不再夹带可靠性查询。管理员用仓库 `reliability.ps1` 进程内 `-File/-OutFile` 读取；非管理员只有在新巡检逐字确认后才走 SHA-256 锁定脚本、单次 UAC 与隔离临时 JSON。取消/失败保持计数未知且不改变 `isAdmin`。
- `playbook safe` 成为 `runFix('safe')` 兼容别名，接受两句安全确认；移除窗口独立预案面板和新建 `*-optimize-safe.md`，CLI JSON 改用 fix 结果形状。
- 窗口展示阶段/目标/构建根新鲜度与两档真实墙钟副文案；`pc-audit` 强制 `--full --trigger pc-audit`。服务 `/api/state` 显示 `apiVersion: 2`、`scanSchema: 2`，`/api/ping` 明确保持无 token。

## 2.0.8（2026-10-17）

七个阶段页和总览用同一套发现。从总览点进某一页，先看到本节结论，再看到表格。

- 高、中风险展开标题和说明。只有低风险和提示时，标题列表默认展开。两者都有时，其余收在「其余 N 条」。
- 本节没有发现时写明「本节没有单独的发现」，不留一块空白。
- 硬件健康页不再把同一条发现用提示条再画一遍。非管理员读不到计数这件事，发现和覆盖限制里已经写了。

## 2.0.7（2026-10-17）

窗口总览收成一张简报。报告九节和交接说明不删内容。

- 总览只留一句话、关键指标、变化、先做、高/中风险。低风险和提示收进「其余」，采集状态收进折叠。路径明细留在各阶段页，总览不再把每条发现的路径再列一遍。
- 「结论先看」仍由报告第一节完整写出，总览不再复述同一段。
- 下一步页先展开建议先做的项。暂缓项和勿动清单折叠，条目都还在。

## 2.0.6（2026-10-17）

用户级 PATH 的问题写明是哪一条。不改注册表。

- `user-path-stale` 的说明列出失效目录和重复目录。末尾被「另有 N 个路径」截掉的那条也能看见。清理动作仍然只删失效和重复，不动仍然存在的目录。
- 新增 `user-path-drive-root`：`H:\` 这类盘符根会让命令查找扫整盘根目录。它不是失效目录，不进「清理用户级 PATH」。
- 入口页的 PATH 表给后出现的重复项标「重复」，给盘符根标「盘符根」。

## 2.0.5（2026-10-17）

把「健康状态」和「可靠性计数」分开说。不提权，不改采集命令。

- `Get-PhysicalDisk` 的健康状态不需要管理员。温度、通电时间与读写错误计数才需要。计数读不到时，如果状态是 Healthy，发现标题写明 Healthy，不再只说「读不到」。
- 没有健康状态时界面显示「未知」，不再标成不健康。`Warning` 用中等色，其他非 Healthy 状态仍用高风险色。

## 2.0.4（2026-10-17）

非 Microsoft 计划任务把 Windows 的 `Disabled` 译成「已禁用」，并单独标出来。不改计划任务。

- `state` 仍是枚举名（`Disabled` / `Ready` / `Running` / `Queued`）。界面和报告显示中文；不认识的值原样保留。
- info 发现 `tasks-disabled`：已禁用的到点不会运行。这不是删除许可。若其中有勿动清单上的任务，点名写出，即使已禁用也不要删除。
- 任务表默认把会运行的排在已禁用前面。

## 2.0.3（2026-10-17）

有改动的工作副本按改动类型分开计数。汇总数字不变，保护范围不变。

- 明细里区分「有已跟踪改动」和「只有未跟踪条目」。`trackedChanges` 不是数字时记为类型未知，不当成 0。汇总多于明细时，多出来的只说类型未知。
- 只有未跟踪条目的副本同样默认保护，发现、报告和保留清单都写明不能据此清理。
- 重点例子、保留清单和仓库表默认按已跟踪改动从多到少排。窗口可筛「已跟踪」「仅未跟踪」。

## 2.0.2（2026-10-17）

启动项区分任务管理器里已禁用的登记。只读读取 `StartupApproved` 的首字节，不改注册表。

- `startupFolder` / `runKeys` 增加 `enabled`：`02`/`06` 为启用，`01`/`03`/`07` 为禁用；没有对应记录且该键可读时视为启用（Windows 默认）；键读不到或首字节不在已知集合时为 `null`。
- 读成功后不再写「未区分 StartupApproved」这条覆盖限制。部分键读不到，或首字节未知，才单独说明。
- 界面「进程与启动项」、报告第四节和一条 info 发现（`startup-disabled`）标出已禁用项。已禁用只说明登录时不会启动，不是删除许可。

## 2.0.1（2026-10-16）

核查 2.0 后的三处修复。

- **版本库**：新增 `.gitignore`，`.edge-profile/`（Edge 应用窗口配置，含 Cookies、Login Data、History）、`runs/`、`logs/`、`reports/`、`.tmp/`、`.claude/usage-meter/` 移出版本库（只取消跟踪，磁盘文件保留；`logs/actions` 仍是回滚依据）。baseline 提交的历史里仍有这些文件，彻底清除需改写历史。
- **构建目录隔离到仓库外**：`build.quarantine` 不再在仓库里原地改名（`target.cm-quarantine-*` 会逃出 `.gitignore`，例如 `E:\codex\abtop` 会多出 4.75 GiB 未跟踪内容，且自愈复扫察觉不到），改为移到同卷盘符根的 `<盘符>:\.cm-quarantine\<时间>\<编码后的原路径>`。计划阶段新增阻断：容器在 Git 仓库里、跨卷；核验新增「隔离目录不在任何 Git 仓库里」。测试用 `CM_QUARANTINE_ROOT` 把容器限制在夹具目录。
- **Next.js `.next` 逐项确认**：自动修复按条目例外，`.next` 在任何级别都不进自动批次（服务的 node.exe 不在 `.next` 里，「没有进程从该目录运行」看不到它）；逐项确认的计划新增阻断「有进程的命令行引用这个项目」（只返回 pid 与进程名）。分级表单列这一行。

## 2.0.0（2026-10-15）

重点：自动修复分级 + 执行后复扫自愈；不放宽任何安全边界。

### 新增

- **一键修复**（`src/autofix.js`）
  - 级别 `off / safe / standard / aggressive`（`config.autoFix.level`，默认 `safe`）；每个动作标明级别、理由和回滚方式（`node src/cli.js fix --policy`）。
  - 代码硬规则：install / uninstall / cleanup / purge / env（改 PATH）/ 注册表 / 服务类、高风险、没有回滚的动作永远是「逐项确认」，不进任何自动批次，改配置也提不上来。
  - 闭环：每项执行后按该动作的区块复扫；动作自身核验失败、复扫失败或出现意外的新发现 → 自动回滚该项并记录原因（自愈）；自动回滚失败 → 停止本批其余动作。整批写 `reports/<时间>-fix-<级别>.md` / `.json`。
  - CLI `node src/cli.js fix --level safe|standard [--dry-run] [--confirm 短语 --expect JSON]`；窗口「下一步建议 → 一键修复」（预演抽屉显示条目、级别、风险、对象与回滚方式，逐字确认）；API `GET /api/fix`、`POST /api/fix/run`。
- **新动作**（同样走 计划 → 确认 → 指纹 → 闸门 → 执行 → 核验 → 回滚）
  - `git.quarantine-marker`（标准级）：把 Git 不认的 `.git` 标记原地改名为 `.git.cm-quarantine-<时间>`。专用闸门 `assertInvalidGitMarker` 只放行巡检登记、现场 Git 仍不认的那一个标记，拒绝 junction、上层有 `.git`、worktree list 登记的路径。
  - `path.user-clean`（逐项确认）：只清理用户级 PATH（HKCU）的空条目、重复条目和确实不存在的目录；先导出备份到 `reports/`，写入前复读比对，回滚写回原值，期间被改过则拒绝。
  - 失效包装器：修复报告为暂缓的 `entry.reinstall` 等项目给出单独执行的 `plan` 命令（重装本身仍逐项确认）。
- **硬件健康采集**（`src/collectors/health.js`，只读）：物理盘健康与可靠性计数（非管理员如实记入覆盖限制并提示用管理员运行一次）、近 7 天 System 日志 disk / Ntfs / stornvme / storahci 错误与警告、`nvidia-smi` GPU（找不到则跳过）。新发现：磁盘不健康/不可纠正错误/日志错误（高）、老机械盘通电时间高（中，建议备份）、温度偏高（中）。窗口「硬件健康」页、报告第二节「4. 硬件健康」。
- **历史趋势**（`src/history.js`）：每次巡检向 `runs/history.jsonl` 追加关键指标（不参与 20 次轮换）；`node src/cli.js trend`；总览页显示与上次相比的变化。
- 分析层新建议「可回滚的修复」（`repair`，B，order 3.6，不推荐、按需）；新发现 `user-path-stale`。

### 变更

- `pc-optimize` 工作流改用 `fix --level`（默认 safe，显式 `{ "level": "standard" }` 才跑标准级）。
- 测试命令统一为 `node --test "tests/*.test.js"`。
- 文档：README、WORKFLOW、CONTRACT（HealthData、自动修复、历史、新动作与闸门）、PLAYBOOK（级别表）。

### 未改变

- 巡检严格只读、零第三方依赖；`playbook safe` 保留。

## 1.0.0（2026-10-15）

- 首个版本：六阶段只读巡检、分析分级、下一步建议、动作生命周期与保护闸门、安全优化预案、本地窗口。
