# 源规格：2026-10-15 人工只读巡检报告（原文存档）

> 本文件是本工具要固化的「巡检过程」的原始规格，由用户提供。工具的采集项、口径、分级、
> 建议和回滚原则都以此为准。数字是 2026-10-15 10:57—11:27 的快照，不代表当前状态。

已继续完成本轮本机巡检。**没有安装、卸载、删除、停止进程、修改系统设置或改变 Git 状态。** 为遵守"严格只读"，报告和交接说明直接交付在聊天中，没有另建报告文件或新聊天。

**核心建议：先复用你已经拥有的管理工具，修正失效入口、保护未提交工作；不要先做全局清理，也不必立即安装 Pane。**

# Windows 11 原生多 AI Agent 只读巡检报告

**检查时间：2026 年 10 月 15 日，约 10:57—11:27，新加坡时间。**
容量统一使用 GiB／MiB。进程和空间数字是检查期间的快照，不代表持续监控结果。

## 一、结论先看

1. **没有紧迫的磁盘空间压力。** C 盘剩余约 **1,351 GiB**，E 盘剩余约 **1,443 GiB**；J 盘相对更满，但仍剩约 **259 GiB**。
2. **现有工具已经能覆盖大半需求。** 本机已有 Agent 版本中心、OrcaTerm 1.6.3、CC Switch 4.0.10、Windows Terminal，以及正在使用的 AI 用量面板。没有必要先叠加另一套统一管理器。
3. **最需要防范的是误删工作成果。** 去重后检查到 **74 个独立 Git 工作副本：44 个有未提交修改或未跟踪条目，30 个干净**。其中 4 个 VPN 附加 Worktree 全部有改动。
4. **最明确的第一轮清理候选约为 43.11 GiB：** npm 内容缓存约 16.91 GiB，pip 缓存约 26.20 GiB。它们仍需批准、占用检查和恢复条件确认，不能直接视为已可回收空间。
5. **确实存在入口维护问题。** Gemini 的命令包装器仍在，但目标程序已不存在；Kimi 有新旧两套入口。Codex 独立 CLI 与桌面内置后端版本不同，则不能简单当作"重复垃圾"删除。

---

## 二、系统、磁盘与运行环境

### 1. 系统和硬件

| 项目 | 本次结果 |
|---|---|
| Windows | Windows 11 Pro，26H2 |
| 系统版本 | 10.0.26300，Build **26300.9711** |
| CPU | AMD Ryzen 7 5800X，8 核／16 线程 |
| 内存 | 32 GiB，2 × 16 GiB，配置频率 3600 MHz |
| 首轮可用内存 | 约 16.29 GiB；后续采样约 20.66 GiB |
| PowerShell | 7.6.6 |
| 本次启动时间 | 2026-10-15 09:15 左右 |

**判断：本次没有看到必须通过强制结束 Agent 来缓解的内存危机。** 可用内存变化说明应用状态会随用户操作变化，不宜用单次快照判断长期泄漏。

### 2. 磁盘容量

| 盘符 | 总容量 GiB | 可用 GiB | 可用比例 |
|---|---:|---:|---:|
| C: | 1,861.97 | **1,351.45** | 72.6% |
| D: | 300.08 | 294.95 | 98.3% |
| E: | 1,772.77 | **1,443.07** | 81.4% |
| F: | 1,953.12 | 1,047.33 | 53.6% |
| G: | 1,863.00 | 1,019.68 | 54.7% |
| H: | 111.79 | 78.21 | 70.0% |
| J: | 953.85 | **258.68** | 27.1% |
| K: | 1,562.50 | 925.76 | 59.2% |

本次确认是 **6 块物理盘、8 个卷**：

- C: 位于 Samsung 990 PRO 2TB NVMe。
- J: 位于 GLOWAY 1TB NVMe。
- **E: 与 F: 是同一块 WD 4TB 机械硬盘的两个分区。**
- **D: 与 K: 是同一块 WD 2TB 机械硬盘的两个分区。**
- G: 位于 ST2000DX002。
- H: 位于 Samsung SSD 840。

因此，**把 E 盘内容复制到 F 盘不能作为抵御物理盘故障的备份**；D/K 同理。

### 3. 开发环境

| 项目 | 本次证据 |
|---|---|
| Git | 主入口 `C:\Program Files\Git\cmd\git.exe`，文件版本 2.55.0.windows.5 |
| Node.js | 主入口 `C:\Program Files\nodejs\node.exe`，24.20.0 |
| Python | 主入口 `C:\Users\netsz\AppData\Local\Programs\Python\Python311\python.exe`，3.11.9；另有其他 Python 安装 |
| npm | 主安装包 11.19.0；pnpm 全局区域另有 npm 12.0.2 |
| pnpm | 已安装，包元数据为 11.2.2 |
| uv | 实际执行 `--version` 返回 0.11.19 |
| Corepack | 已安装，包元数据 0.35.0 |
| winget | 命令入口存在，App Installer 包版本 1.29.380.0 |
| Scoop／Chocolatey | 在 PATH 和检查的常见安装位置未发现 |
| WSL | 已安装，Ubuntu 使用 WSL2；查询时为 **Stopped** |
| Docker | 未在 PATH、已检查的安装项、服务和常见数据目录中发现 Windows Docker 安装证据 |

**边界：没有启动 Ubuntu，也没有检查 WSL 内部是否安装 Docker。** 因而结论是"没有发现 Windows 侧 Docker"，不是"整台机器绝对没有 Docker"。

---

## 三、Agent 安装与实际入口

以下"来源"指本机安装布局、包元数据或 Windows 登记证据，不代表已验证所有安装包的下载来源和签名。

### 1. 核心命令行 Agent

| Agent | 已核实版本 | 实际入口／程序 | 安装形态 |
|---|---|---|---|
| Claude Code | **2.1.299** | `C:\Users\netsz\AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe` | npm 全局包 |
| Codex 独立 CLI | **0.162.1** | `C:\Users\netsz\AppData\Local\Programs\OpenAI\Codex\bin\codex.exe` | 独立安装，目录链接到版本化 releases |
| Codex 桌面内置后端 | **0.162.0-alpha.17.2** | `C:\Users\netsz\AppData\Local\OpenAI\Codex\bin\9614f1d9b40d9c4f\codex.exe` | 桌面应用配套后端 |
| OpenCode CLI | **1.19.0** | `C:\Users\netsz\AppData\Roaming\npm\node_modules\opencode-ai\bin\opencode.exe` | npm 全局包 |
| Grok CLI | **1.0.52 stable** | `C:\Users\netsz\.grok\bin\grok.exe` | 用户目录原生程序 |
| Kimi CLI | **0.36.0** | `C:\Users\netsz\.kimi-code\bin\kimi.exe` | 用户目录原生程序 |
| Qwen Code | **0.25.1，包元数据** | `C:\Users\netsz\AppData\Roaming\npm\node_modules\@qwen-code\qwen-code\cli-entry.js` | npm 全局包 |
| Gemini CLI | **未能确认可运行版本** | `C:\Users\netsz\AppData\Local\pnpm\bin\gemini.cmd` | 包装器存在，但目标文件缺失 |

前六项版本来自实际 `--version` 查询，均退出码 0。Qwen 使用包元数据，没有启动实际会话。

### 2. 需要处理的入口问题

**A. Gemini：已确认失效入口**

包装器指向：`C:\Users\netsz\AppData\Local\pnpm\bin\node_modules\@google\gemini-cli\bundle\gemini.js`

该文件及对应包目录均不存在。后续应让用户选择"恢复安装"还是"仅移除失效包装器"；本轮没有执行任何一种。

**B. Kimi：两套入口并存**

- 当前优先入口：原生版 0.36.0。
- pnpm 包装器仍指向另一份 **0.22.1**。

不要直接删除旧目录：应先检查快捷方式和启动配置是否仍引用旧版。

**C. 其他多版本现象**

- Qwen 的 npm 当前包为 0.25.1，pnpm 全局区域另有 0.21.3。
- 系统 Node 24.20.0、pnpm 管理的 Node 22.23.0、Codex 自带运行时并存。
- `code` 命令优先解析到了 Qoder CN IDE 的包装器，而不是 VS Code。

这些情况属于**入口与用途需要厘清**，不是自动卸载依据。

### 3. 已核实的桌面应用

| 应用 | 版本 | 实际程序／安装登记 |
|---|---|---|
| Codex／当前 ChatGPT 桌面外壳 | 26.1007.9446.0 | `C:\Program Files\WindowsApps\OpenAI.Codex_26.1007.9446.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe` |
| Claude 桌面 | 2.37337.1.0 | Windows Appx/MSIX 包登记；与 Claude Code CLI 分开 |
| OpenCode 桌面 | 1.19.0 | `C:\Users\netsz\AppData\Local\Programs\@opencode-aidesktop\OpenCode.exe` |
| ZCode | 3.15.3.8237 | `C:\Users\netsz\AppData\Local\Programs\ZCode\ZCode.exe` |
| Cursor | 3.24.18 | `C:\Users\netsz\AppData\Local\Programs\cursor\Cursor.exe` |
| Antigravity | 2.23.0 | `C:\Users\netsz\AppData\Local\Programs\antigravity\Antigravity.exe` |
| Grok Build Desktop | 0.12.0 | `C:\Users\netsz\AppData\Local\Programs\Grok Build Desktop\Grok Build Desktop.exe` |
| Grok Bot | 0.70.2 | `C:\Users\netsz\AppData\Local\Programs\Grok Bot\Grok Bot.exe` |
| Kimi 桌面 | 3.2.15 | `C:\Users\netsz\AppData\Local\Programs\kimi-desktop\Kimi.exe` |
| WorkBuddy | 5.8.2 | `C:\Users\netsz\AppData\Local\Programs\WorkBuddy\WorkBuddy.exe` |
| DeepSeek Harness | 0.2.0-rc.2 | `C:\Users\netsz\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe` |

另发现 CodeBuddy、Qoder、千问、MiMo 等安装证据。部分产品通过启动器跳转到内部版本目录，**不应仅用启动器文件版本判断整个应用版本，也不应绕过原快捷方式启动内部程序**。

---

## 四、进程、父子关系与启动项

### 1. 资源占用快照

11:08 左右，按程序路径和父子关系归组，并排除识别到的本次巡检进程：

| 应用组 | 进程数 | 工作集合计 MiB | 私有提交内存 MiB | 约 3 秒窗口 CPU |
|---|---:|---:|---:|---:|
| Codex | 35 | 2,543.0 | 2,415.7 | 约 0% |
| ZCode | 16 | 2,202.9 | 2,614.0 | 约 0.39% |
| OrcaTerm | 8 | 850.6 | 618.2 | 约 0.13% |
| AI 用量面板 | 6 | 387.6 | 243.8 | 约 0.03% |

说明：

- 这些是**进程数，不是独立 Agent 会话数**。
- 工作集可能包含共享页，不能把各进程工作集简单当成独占物理内存。
- 短窗口低 CPU 不证明长期没有卡顿或泄漏。
- OrcaTerm 在检查期间出现后又退出，属于动态状态；本轮未启动或停止它。

已确认的关系包括：

- Codex 桌面主进程 → `codex.exe app-server` → Node／MCP／Computer Use 等辅助进程。
- ZCode 主进程 → 界面进程 → 多个 app-server／辅助进程。

**没有证据支持"一键结束所有 node.exe/python.exe"。** 这会误伤当前聊天、工具服务和业务程序。

### 2. 启动项和服务

- 用户启动文件夹中存在 `AIUsageDashboardDesktop.lnk`。
- `ClaudeQuotaWidget` 计划任务：Disabled。
- `CodexLogGuard` 计划任务：Disabled。
- `CoworkVMService` 和 Codex 沙箱服务处于运行状态。
- 还存在代理、远控和业务相关启动项／任务。

**保留边界：Clash、GameViewer、RayLink、Hyper-V/WSL 及现有业务任务不属于本次清理对象。**

---

## 五、项目、Git 与 Worktree

### 1. 仓库情况

本轮从应用保存的项目路径和常用项目根目录出发，进行有界目录发现，再用 Git 实际查询确认：

- **74 个独立工作副本**
- **44 个有改动或未跟踪条目**
- **30 个干净**
- 未发现 Git 报告的未合并冲突条目

"未跟踪条目"采用 Git normal 模式，目录可能计为一个条目，**不是逐文件总数**。

重点例子：

| 工作副本 | 已跟踪改动 | 未跟踪条目 |
|---|---:|---:|
| `E:\知识库` | 16 | 29 |
| `E:\update` | 5 | 8 |
| `E:\codex\video` | 11 | 26 |
| `E:\cc\fund-selector` | 11 | 5 |
| `E:\codex\claude-codex-usage-dashboard` | 6 | 0 |
| `J:\ai-media\studio` | 42 | 7 |

还发现一些本地分支领先于**本地缓存的上游引用**。本轮没有执行 `fetch`，因此没有把这些数字宣称为远端当前状态。

另外：

- `J:\ai-media\voice` 实际解析到上层仓库 `J:\ai-media`，已经去重。
- `E:\codex` 等三处发现 `.git` 标记／空目录，但不能被 Git 识别为正常仓库；没有把它们误计为可清理的孤立 Worktree，也没有修复它们。

### 2. VPN 的四个附加 Worktree：全部保留

| 路径 | 已跟踪改动 | 未跟踪条目 | 实际占用 MiB |
|---|---:|---:|---:|
| `C:\Users\netsz\.codex\worktrees\google-gemini-routing\vpn` | 7 | 0 | 4.03 |
| `C:\Users\netsz\.codex\worktrees\vpn-reliability-hardening\vpn` | 33 | 7 | 8.63 |
| `C:\Users\netsz\.codex\worktrees\vpn-review-hardening\vpn` | 23 | 3 | 4.25 |
| `E:\codex\vpn-wt-mode-heal` | 223 | 0 | 5.74 |

合计仅约 **22.66 MiB**。

所有已列出的注册路径均存在，没有发现 Git 标记为 `prunable` 的项。一个 Worktree 处于 detached HEAD，**这本身不表示孤立或可删除**。

结论很明确：**这几个 Worktree 的数据风险远高于空间收益。**

### 3. 常用项目目录体积

以下为有界遍历得到的**逻辑文件大小**，用于定位大目录，不直接等于可回收空间：

| 目录 | 逻辑大小 GiB |
|---|---:|
| `E:\cc` | 23.48 |
| `E:\codex` | 45.57 |
| `E:\cursor` | 0.23 |
| `E:\zcode` | 41.89 |
| `E:\gmcli` | 21.77 |
| `E:\知识库` | 1.00 |
| `E:\YouTube_` | 1.66 |
| `E:\quantitative` | 0.31 |
| `C:\Users\netsz\Documents\Codex` | 0.75 |
| `J:\ai-media` | 715.94 |

对 `J:\ai-media` 进一步按文件标识去重、核对分配空间后，已访问文件实际占用约 **693.87 GiB**，其中 ComfyUI 区域约 550.16 GiB、voice 区域约 83.63 GiB。

这些区域包含模型、运行环境和业务产物，**不能归为普通缓存**。目录遍历中有少量拒绝访问项，相关数字不包含这些项。

---

## 六、缓存、日志及可释放空间

### 1. 测量口径

对清理候选使用 Windows 文件分配空间信息，并按卷与文件标识去重；不跟随目录链接／重解析点。

因此：

- 硬链接不会被重复累加。
- 仍被目录外硬链接引用的空间，不视为删除本目录就能回收。
- 不包含不可访问项、目录元数据等所有文件系统开销。
- "占用多少"与"安全可删多少"分开报告。

### 2. 主要占用

| 项目 | 已测实际占用 | 判断 |
|---|---:|---|
| npm 缓存整体 | 18.71 GiB | 其中内容缓存 16.91 GiB；`_npx` 约 1.74 GiB，不宜与内容缓存一起盲删 |
| pip 缓存 | **26.20 GiB** | 第一轮候选 |
| uv 缓存 | **33.21 GiB** | 约 5.41 GiB 存在目录外硬链接引用；不能承诺清理可回收全部 |
| C 盘 pnpm store | **6.44 GiB** | 逻辑大小约 12.45 GiB，存在硬链接复用 |
| E 盘 pnpm store | **至少 9.62 GiB** | 达到有界扫描时限，未遍历完成；这是下界 |
| 用户 Temp | **至少 8.74 GiB** | 3 处访问失败；其中约 2.57 GiB 的文件修改时间超过 30 天，但年龄不是删除许可 |
| Windows Temp | 未知 | 当前权限无法读取，未提权；不能记成 0 |
| Codex 配套运行时缓存 | 2.24 GiB | 包含当前运行时及旧／临时目录，不能整体删除 |
| WSL 目录 | 6.24 GiB | 包括约 5.66 GiB 的 Ubuntu 数据；不是普通缓存 |

主要缓存路径：`C:\Users\netsz\AppData\Local\npm-cache`、`C:\Users\netsz\AppData\Local\pip\Cache`、`C:\Users\netsz\AppData\Local\uv\cache`、`C:\Users\netsz\AppData\Local\pnpm\store`、`E:\.pnpm-store`、`C:\Users\netsz\AppData\Local\Temp`。

uv 官方明确不建议直接手工修改缓存内部结构，应走其缓存管理机制；pnpm 也提供清理未引用包的管理命令。**这些命令本轮均未执行。** [uv 缓存说明](https://docs.astral.sh/uv/concepts/cache/)、[pnpm store 说明](https://pnpm.io/cli/store)

### 3. 构建目录：另有约 17.52 GiB 的条件性候选

| 目录 | 实际占用 GiB | Git 检查 |
|---|---:|---|
| `E:\zcode\pic\lap-src\src-tauri\target` | 11.77 | 无已跟踪文件，命中忽略规则 |
| `E:\codex\abtop\target` | 4.75 | 无已跟踪文件，命中忽略规则 |
| `E:\cc\9router\.next` | 0.99 | 无已跟踪文件，命中忽略规则 |

**命中忽略规则不等于可以立即删除。** 尤其 `.next` 可能是运行服务依赖的构建产物；Rust 构建目录也可能包含正在使用的程序。删除前仍需检查文件占用和重建条件。本轮没有全面枚举打开的文件句柄。

在扫描范围内还发现：36 个 `node_modules` 目录，逻辑大小合计约 8.45 GiB；Python 虚拟环境类目录逻辑大小合计约 46.57 GiB。这些统计包含不同项目及部分备份中的副本，**不加入承诺释放量**。

### 4. Agent 会话与配置：只统计，默认保护

| 位置 | 实际占用约 | 处理原则 |
|---|---:|---|
| `C:\Users\netsz\.codex` | 10.17 GiB | 不整体清理 |
| 其中 Codex sessions | 2.58 GiB | 保留会话历史 |
| 其中 `thread_history_1.sqlite` | 1.60 GiB | 保留历史数据库 |
| `C:\Users\netsz\.claude` | 0.21 GiB | 保留配置、项目历史及插件 |
| `C:\Users\netsz\.local\share\opencode` | 0.13 GiB | 保留数据库、认证和快照 |

认证文件、配置文件及数据库仅检查是否存在和大小，**没有读取正文、数据库记录或凭据值**。

Codex 独立 CLI 保留了 8 个版本目录。如果未来确认无引用、并保留当前版与上一版，另外 6 个旧版占约 **2.51 GiB**。这是待审候选，不是当前授权的删除清单。

### 5. 收益分层

- **第一轮候选：约 43.11 GiB**（npm 内容缓存 16.91 + pip 缓存 26.20）。
- **第二轮条件性候选：约 20.02 GiB**（三个构建目录 17.52 + 部分旧 Codex 独立版 2.51）。
- **两轮账面候选合计约 63.13 GiB**，但不是保证释放量。
- uv、pnpm、Temp、运行时缓存不再直接相加，避免把未确认安全性、硬链接引用或不完整扫描当成收益。

缓存不是备份；清理后可能需要重新下载，影响离线使用及恢复速度。npm 官方也说明其缓存通常无需为"修复问题"而定期清空。 [npm 缓存说明](https://docs.npmjs.com/cli/v11/commands/npm-cache/)、[pip 缓存说明](https://pip.pypa.io/en/stable/cli/pip_cache/)

---

## 七、针对本机的图形化管理方案

### 推荐分工：统一入口，不强行合并所有历史

| 管理对象 | 本机建议 |
|---|---|
| 软件版本、启动入口 | 复用 **Agent 版本中心** |
| 多个 CLI 终端 | 复用 **OrcaTerm**；Windows Terminal 作备用 |
| Codex 会话与其 Worktree | 用 Codex 自身项目／聊天／Worktree 功能 |
| Claude、OpenCode 等历史 | 保留各自原生历史管理，不迁移数据库 |
| 账号／供应商配置 | CC Switch 仅在明确需要时使用，不承担清理职责 |
| 进程和占用诊断 | 待批准后补充 **Process Explorer** |
| 磁盘可视化盘点 | 待批准后补充 **WizTree** |
| Windows 临时文件 | 谨慎设置 **存储感知** |
| 跨 Agent Worktree 编排 | **Pane 暂列试点，不直接接管正式项目** |

### 1. Agent 版本中心：已经存在，优先复用

快捷方式 `C:\Users\netsz\Desktop\Agent 版本中心.lnk` 指向 `E:\update\start.bat`。当前源代码默认监听本机 **18080** 端口；检查时该端口没有服务监听。

后续步骤：使用现有快捷方式 → 打开 http://127.0.0.1:18080/ → 先「刷新」查看 CLI 与桌面两个分区 → 优先核对 Gemini、Kimi、Qwen 的入口和实际版本 → 不点击「升级全部 CLI」，先逐项确认升级对象和安装来源 → 桌面应用继续用原快捷方式启动，不绕过内部启动器。

### 2. OrcaTerm：已安装，可以先承担终端整理

实际程序 `C:\Users\netsz\AppData\Local\OrcaTerm\OrcaTerm.exe`，版本 1.6.3（OrcaTerm 终端产品，不要与同名 Orca Agent 管理器混淆）。

建议：「通用设置 → 终端设置 → 新建 Shell 连接类型」选 PowerShell 7；确认 Shell 为 `C:\Program Files\PowerShell\7\pwsh.exe`；每个项目单独打开终端、先确认工作目录；标签名统一成「项目｜Agent｜任务」；同一个工作副本只安排一个写入者，并行修改用独立 Worktree；暂不启用凭据同步、远程连接或自动启动。 [OrcaTerm 桌面文档](https://orcaterm.ai/doc/quickstart/desktop)

### 3. Codex：保留原生 Worktree 管理，不用资源管理器直接删

先检查 Worktree 根目录和自动清理策略；重要工作对应聊天先固定；清理前确认提交、未跟踪文件、忽略文件和业务数据；用原生归档／恢复机制，不手工删目录。**注意：归档关联聊天可能触发受管理 Worktree 清理，并不只是隐藏侧栏。**

### 4. WizTree：适合补充，但尚未发现已安装

批准安装后：从官方入口取得、先不启用任何清理动作；先扫 C:，再看 E:、J:；用 **Allocated／实际分配空间** 排序；先定位本报告列出的缓存目录；对大目录用「打开所在位置」检查归属，不直接批量删除；不对 `.codex`、`.claude`、数据库、模型或项目源码执行「看起来很大就删」。WizTree 支持硬链接去重；完整 NTFS 快速扫描若要求管理员权限，应另行批准。 [WizTree 官网](https://diskanalyzer.com/)、[使用指南](https://diskanalyzer.com/guide)

### 5. Process Explorer：适合诊断，不当「加速器」

批准后：从微软 Sysinternals 官方页面取得；先普通权限运行；显示进程树，增加 PID、CPU、Private Bytes、Working Set、启动时间等列；分别展开 Codex、ZCode、OrcaTerm；文件删不掉时用句柄搜索定位占用者；优先在应用内正常结束任务，不用 Kill Process Tree；不开启向第三方提交程序文件的功能。 [Process Explorer](https://learn.microsoft.com/en-us/sysinternals/downloads/process-explorer)

### 6. Windows 存储感知：只管系统临时文件

建议人工核对：设置 → 系统 → 存储 → 存储感知；频率选「磁盘空间不足时」；下载文件夹自动删除设为「从不」；第一阶段回收站自动删除也设为「从不」；云端文件自动仅联机先不启用；「临时文件」页逐项检查，不勾选下载内容或旧 Windows 安装；不把存储感知当成 E/J 盘项目清理器。 [存储感知说明](https://support.microsoft.com/en-us/windows/experience/storage-filemanagement/manage-drive-space-with-storage-sense)

### 7. Pane：Windows 原生支持已核实，但仅建议试点

官方最新发布 **v2.4.180**，有 Windows x64/ARM64 安装包，本机为 x64；本机未安装。 [发布页](https://github.com/greenfield-inc/Pane/releases/tag/v2.4.180)、[仓库说明](https://github.com/greenfield-inc/Pane)

README 描述了自动复制项目密钥文件、跨机器访问、删除会话时清理 Worktree 等行为，需先验证边界。安全试点：另行批准安装、用正式发布包、不绕过 SmartScreen；只加入一个无密钥、无真实业务数据的测试仓库；不启用 Remote Access；核查自动密钥复制和 Workspaces 的实际开关；测试创建/关闭/恢复/删除会话对工作目录的影响；验证未提交、未跟踪、忽略文件的保留行为；通过后再讨论少量正式项目迁入，不批量导入、不搬迁历史数据库。

---

## 八、风险排序、清理等级与回滚

### 风险优先级

| 优先级 | 风险 | 建议 |
|---|---|---|
| 高 | 删除有改动的 Worktree／仓库，清空会话数据库 | 默认保护；先确认成果保存和恢复路径 |
| 高 | 终止共享 Node／Python／MCP 进程，误禁代理远控 | 禁止按进程名或「后台很多」批量处理 |
| 中 | Gemini 失效、Kimi/Qwen 多入口、`code` 指向不同 IDE | 单独做入口治理，不混入缓存删除 |
| 中 | uv/pnpm 硬链接、运行时与缓存混放 | 用原管理器处理，按实际占用复核 |
| 中 | 新管理器复制密钥、自动清理或开启跨机访问 | 先无敏感数据试点 |
| 低 | 普通包下载缓存累积 | 可以后续有序清理，但目前不紧急 |

### 清理分级

**A 级：可先申请批准** — npm 内容缓存；pip 缓存；明确无占用、用途已确认的临时安装残留。

**B 级：需项目级确认后处理** — 三个构建目录；不再使用项目的 `node_modules`；旧 Codex 独立版本；uv／pnpm 未引用缓存；旧运行时安装临时目录。

**C 级：默认不动** — 全部 Agent 会话、认证和配置目录；Worktree 与未提交代码；`.git`、数据库及 WAL／SHM；模型、虚拟环境、业务数据、原始素材和交付文件；WSL 虚拟磁盘；代理、远控、沙箱和业务服务。

### 回滚计划

每一批实际清理都单独执行：

1. **列明确切路径和保留项。** 核对解析后的真实路径、链接关系和所属应用。
2. **取得针对这一批的批准。** 安装、停止应用、删除和修改设置分别说明后果。
3. **建立可恢复副本。** 重要内容保存在另一块物理盘，并核对文件数量、大小和必要的哈希。
4. **先小批处理，再验证。** 检查 Agent 版本入口、会话可见性、项目运行和 Git 状态。
5. **观察后再删除备份。** 同盘改名隔离不会释放该盘空间；跨盘转移也不等于全机总占用减少。
6. **明确恢复能力的差异：** 缓存可重新下载，不等于能逐字节恢复原缓存；构建目录能重建的前提是源码、锁文件、工具链和所需下载仍可用；关闭存储感知只能阻止以后清理，不能恢复已删除文件；运行中的 SQLite 不能只复制主数据库文件就宣称获得一致备份。

---

## 九、证据与未验证范围

### 本轮关键验证

- 系统／硬件／磁盘：`Get-CimInstance`、`Get-Disk`、`Get-Partition`，查询退出码 0。
- Agent 版本：对实际 EXE 执行 `--version`，六项核心 Agent 及 uv 查询均退出码 0。
- WSL：`wsl.exe --list --verbose`，退出码 0，Ubuntu／Stopped／2。
- Git：使用 `--no-optional-locks`，并关闭本次查询的 fsmonitor、untracked cache 和自动维护选项；只查询 status 与 worktree list，没有 fetch、checkout、prune、reset 或 clean。
- 有既存索引的 74 次成功检查，检查前后索引大小和修改时间未发生变化。
- 构建候选：`ls-files` 返回 0 个已跟踪文件，`check-ignore` 返回命中。
- 空间统计：仅读目录项和文件元数据，不读缓存、会话、凭据或数据库正文。

### 未验证／覆盖限制

- 项目发现是已知根目录下的有界扫描，不是所有磁盘的无限递归搜索。
- E 盘 pnpm store 扫描未完成，只能报告至少 9.62 GiB。
- Windows Temp 和少数项目子目录因权限未纳入。
- 未扫描 WSL 内部、未验证 Docker 内部空间。
- 未验证每个应用登录、真实模型调用、完整 GUI 设置或新版本兼容性。
- 未确认所有候选文件的打开句柄。

**本轮结论：只读盘点已经足以支持下一步决策；实际清理、入口修复、安装工具和设置修改均尚未执行。**

## 交接说明（原文要点）

【授权边界】默认严格只读。可以查询系统、安装登记、程序版本、进程资源、项目路径、Git 状态及文件元数据；不读取凭据、敏感配置正文或会话数据库内容。不得安装、卸载、停止进程、删除文件、修改系统设置或 Git 状态。用户说「继续/goon」不扩大以上授权。任何变更先给出确切对象、影响、预计收益、保留项和回滚方式，再取得批准。

【下一步】根据用户选择，仅推进一种明确范围：
A. 第一轮缓存清理预案；
B. Gemini/Kimi/Qwen 入口治理；
C. WizTree/Process Explorer 安装及只读设置；
D. Pane 无敏感数据试点。

优先复用现有版本中心和 OrcaTerm，不新造管理器，不强行合并各 Agent 历史。Pane 接正式项目前必须核查密钥自动复制、跨机器访问、会话删除与 Worktree 清理行为。实际清理前执行 list → 经批准的备份 → 小批处理 → 验证；不得把「已有备份」当成删除授权。

**建议下一步先选「入口治理」，而不是清理磁盘。** Gemini 失效、Kimi 多入口是已经确认的问题；磁盘目前足够宽裕，没必要为了几十 GiB 冒险触碰正在使用的环境。

## 巡检后的已知变化（工具实现时核实）

- 2026-10-15 10:47：Process Explorer 17.14 已以便携版装到 `E:\cc\bin\procexp64.exe`（见 `E:\cc\doctrine\MACHINE.md` §6），工具应以实时检测为准。
