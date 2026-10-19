# 2026-10-19 遗留加固与二次审阅交接

## 目标

处理上一轮全量审阅遗留的四项中低风险问题，并对新增代码再做一次 OCR 委派审阅：

1. agents 包索引跟随安装基内 symlink/junction，需按真实路径校验来源。
2. 部分 PowerShell 查询使用 `SilentlyContinue`，权限错误未完整转为 limit。
3. 报告函数省略 config 时仍会读磁盘，与「报告层纯函数」契约偏差。
4. 安装/卸载回滚无法识别安装后被用户升级的版本。

## 实现摘要

### agents 包索引真实路径校验

- `src/collectors/agents.js`
  - 新增 `safeRealPath()`：逐段 `lstat` + `readlink`，遇到链接只在目标仍是本地盘符路径时继续，避免 junction 指向 UNC 时 `realpath`/`lstat` 触发 SMB。
  - npm/pnpm 安装基、node_modules 根、`@scope`、包目录、pnpm global 版本目录与哈希目录都先解析真实路径，再判断是否仍在安装基内。
  - 越界链接、非本地目标、无法确认路径不跟随，汇总成「包安装索引」limit 并带示例。
  - 修正 `package.json` 的 `bin` 为字符串时的命令名：应取包名（去 scope），不是脚本文件名。
  - `package.json` 是链接或超过 2 MiB 时不读取。
- `src/collectors/_agents-lib.js`
  - `pathHasReparse()` 区分「确实不存在」与权限/IO 错误，并标记非本地路径，供 `safeRealPath` 失败关闭。

### PowerShell 权限错误转 errors/limits

- `src/ps/collect-startup.ps1`
  - 启动文件夹逐目录 `-ErrorAction Stop`，新增 `startupFolderErrors`。
  - Run 键改用 `Registry.OpenSubKey`，新增 `runKeysErrors`。
- `src/ps/collect-agents-inventory.ps1`
  - 卸载登记、启动项、命令解析逐个捕获；监听端口区分「未监听」与「查询失败」。
- `src/ps/collect-devenv.ps1`
  - 命令解析、Docker 服务、卸载登记根捕获错误；服务不存在用 `CategoryInfo.Category=ObjectNotFound` 识别。
- `src/ps/action-refs.ps1`
  - 不再用 `Test-Path` 过滤快捷方式目录（访问被拒会返回 false）；目录/快捷方式读取失败写入 `shortcutErrors`，引用关系不确定时阻断动作。
- `src/ps/action-resolve.ps1`
  - 命令解析失败返回 `error`，JS 侧按查询失败处理。
- `src/ps/collect-health-events.ps1`
  - `nvidia-smi` 查找失败区分未安装与权限错误。
- JS 消费侧：`agents`、`devenv`、`processes` 将新增字段转成 coverage limit；启动项 Run/文件夹错误进入 `startupLimits`。

### 报告层纯函数

- `src/report/util.js` 删除 `loadConfigSafe()`。
- `renderMarkdown/renderSummary/renderHandoff/renderHandoffJson` 省略 config 时使用 `{}`，不再读写磁盘。
- 配置加载只保留在 CLI、服务、编排层。

### 安装/卸载回滚版本核对

- `src/actions/_shared.js`
  - 新增 `queryManagerVersion()`（npm/pnpm）与 `queryWingetVersion()`。
  - winget 安装成功后记录版本；回滚前重新查询，版本不同、未记录或无法核对时拒绝卸载。
  - npm 重装成功后记录版本；回滚前同样核对。
  - 版本查询区分「包未安装」与「查询失败」；非 0/1 退出码、权限/网络错误不当作未安装。
  - winget 输出剥 ANSI，优先按表格列解析。
- `src/actions/defs/entry.js`
  - `entry.reinstall` 记录安装后版本；回滚版本不符拒绝卸载。
  - `entry.remove-duplicate` 回滚前核对当前安装：未安装才恢复；同版本跳过；不同版本拒绝覆盖；旧记录从 `addArgs --prefix` 恢复查询位置。

## 二次审阅发现并修复

OCR 工作区预览 17 个可审文件，全部审阅；5 个测试/文档文件被默认排除，已人工复核。

- 高：string `bin` 命令名回归（已修复并加夹具）。
- 高：包索引在真实路径解析前访问基目录/global，UNC junction 可能触网（已改为 `safeRealPath` 并解析根/global）。
- 中：reinstall 版本查询传 `--prefix` 给 `.cmd` shim，路径含空格时无法记录版本（已改为不传）。
- 中：remove-duplicate 旧记录缺 `undo.prefix` 可能查错前缀并覆盖（已从 `--prefix` 恢复，无法恢复则拒绝）。
- 中：版本查询把权限/网络失败误判为未安装（已校验退出码与错误特征）。
- 中：PowerShell 服务/CIM 端口错误的本地化分类不可靠（已统一使用 `CategoryInfo.Category/FullyQualifiedErrorId`）。
- 中：action-refs 的 `Test-Path` 吞掉目录权限错误（已改为 `Get-Item` + `shortcutErrors`）。
- 低：winget 输出未剥 ANSI/ID 边界不严（已修复）。

## 验证

- `npm test`：377/377 通过。
- 黄金回放：47/47 文件与基线逐字节一致。
- 界面冒烟 `--with-data`：11 个路由，0 console 错误（18787 被无关应用占用，使用 18987）。
- 真机只读局部巡检：`20261019-112953`（agents）、`20261019-113010`（devenv）等；新增字段正常组装，无假 limit。
- PowerShell 实跑：`collect-startup`、`collect-agents-inventory`、`action-refs`、`action-resolve`。

## 行为变化与兼容性

- 包索引不再跟随安装基外的链接，相关安装可能从索引中消失，并写 limit 说明。
- 服务不存在、端口未监听等「确认没有」不再产生错误 limit；权限/IO 错误会保留。
- 旧执行记录若没有安装版本/`undo.prefix`，自动回滚会拒绝并要求人工核对；这是安全侧的失败关闭。
- 报告函数缺省 config 时按默认阈值重算，不再读取本机配置。

## 仍保留的低风险项

- 包内 `package.json` 是符号链接或超过 2 MiB 时仍静默跳过，只影响索引完整性，不影响安全。
- 卸载登记按 hive 整体读取，某个子键权限失败会使该 hive 结果整体缺失（但有 limit），没有做到逐子键隔离。
- OCR 默认排除测试文件，测试改动用全量测试回归而非逐文件 OCR 覆盖。
