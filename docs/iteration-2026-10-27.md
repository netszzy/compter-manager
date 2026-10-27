# 迭代记录：5.2.1 全量审阅修复（2026-10-27）

- 起点：用户给出的全量审阅结论（11 项 P1 + 12 项 P2），要求全部修复
- 范围：`src/`、`web/`、`.claude/workflows/`、测试与文档；不新增功能入口
- 版本：5.2.0 → **5.2.1**（`scan.json` schema 仍为 2，`diff.json` 仍为 schema 1）
- 提交：`fix: 全量审阅修复——确认绑定、执行锁与回滚不变量`（本地提交，未 push）

## 1. 修复清单

### P1（11 项）

| 问题 | 落点 | 验证 |
|---|---|---|
| 不可信包装器借可信目标放行 | `src/collectors/agents.js` 的 `entryTrust`：入口本身必须在已知安装基内，转发链逐跳校验；入口不可信、目标可信时直接执行目标、跳过包装器 | `tests/collectors-agents.test.js` 新增 entryTrust 用例 + dsh 夹具断言包装器未被执行 |
| 提权脚本在最后一次哈希检查后仍可被替换 | `src/elevated.js`：不再落暂存脚本；loader 携带 SHA-256，提权进程重新读取、校验后用同一份内存字节执行，失配 `exit 91` | `tests/elevated.test.js`、`tests/review-fixes.test.js` 解出 base64 loader 断言哈希与执行方式 |
| 工作流把预演参数拼进 Bash 命令 | `.claude/workflows/pc-optimize.js` 改用 base64 + `--expect-b64`（`src/commands/_shared.js`） | `tests/cli-commands.test.js` 用含单引号的路径往返 |
| 一键修复的确认只绑定动作参数 | `src/autofix.js`：`expect` 条目必须带 `planFingerprint`，执行前与新建计划指纹复核；不符则跳过该项 | `tests/autofix.test.js` 缺指纹 / 指纹不符两条 |
| CLI `do` 重新生成计划后立即执行 | `src/commands/actions.js`：`do --plan <ID>` 执行已展示计划；`do <动作>` 只展示并退出 2 | `tests/cli-commands.test.js` |
| 重装回滚忽略原 npm prefix | `src/actions/defs/entry.js`：安装后重新读取实际 prefix 并记录；核对/卸载都带 `--prefix`，无记录拒绝自动卸载 | `tests/actions.test.js` 含「安装后前缀被改回」场景 |
| “不覆盖”改名不是原子操作 | `src/actions/quarantine.js`：目录用 .NET `Directory.Move`，文件用硬链接占名后删源；不覆盖、目标存在即失败 | `tests/quarantine-invariants.test.js` 文件与目录两种碰撞 |
| 陈旧锁接管竞争 | 新增 `src/core/lockfile.js`（按代际命名的 wx 接管票）；`src/actions/index.js`、`src/ledgerStore.js`、`src/history.js` 统一接入 | `tests/lockfile.test.js` 并发接管、遗留票回收、等待模式 |
| 永久删除中途异常丢部分结果 | `src/actions/quarantine.js` 的 `purge`：单路径异常也返回 `removed`，调用方照常写 `purgeRemoved` | `tests/quarantine-invariants.test.js` 注入第二个目录 rm 失败 |
| 包管理器忙碌检查把不可读命令行当空闲 | `src/ps/manager-busy.ps1` 新增候选进程与 `unknown`；`src/probes/managers.js` 映射为 `busy:null` | `tests/manager-busy.test.js`（PowerShell 打桩）+ 本机实测返回 unknown |
| 包装器目标可能经重解析点触网 | `src/collectors/_agents-lib.js`：`readdir` Dirent 逐段判断重解析点，只跟随本地盘符目标；读包装器文本前也先检查 | `tests/collectors-agents.test.js` 本地 junction 跟随、UNC junction 返回未知 |

### P2（12 项）

- 回滚虚报成功：隔离记录带 `{dev,ino,birthtimeMs}` 指纹，恢复前/后核验身份；旧记录缺指纹时模糊状态失败关闭。
- 不完整缓存核验：`src/actions/_shared.js` 只有遍历完整且无拒绝访问才依据大小判断“已缩小”。
- Git 发现被拒访问仍标已解决：`src/governance/diff.js` 的 `repoComplete` 计入 `denied`；`src/governance/ledger.js` 的 `sectionMeasured` 对不完整 git 发现不转 resolved；发现级的增/减同样降级为未测量。
- 未配对物理盘被猜盘号：`src/collectors/health.js` 只在 `diskNumbers` 存在时给盘号，否则盘号未知、盘符为空。
- 电池剩余时间单位：`EstimatedRunTime` 按分钟读取，输出字段换算成秒。
- 磁盘迟滞只保持一轮：`src/rules/diskPolicy.js` 的 `prevAlertedFrom` 按历史逐轮重放告警状态。
- `summary` CLI 把命令名当巡检 ID：`src/commands/summary.js` 改为 `(cmd, arg)`。
- 不完整数据展示为确定变化：A/B 下界相减得 `delta:null`；“新增至少 N”改为“N 个条目无法归类”。
- 运行中的 Codex 版本：`src/collectors/space.js` 从 `data[PROCS]`（Symbol）读取完整进程表。
- 只读评估把不可访问目标标为空：`src/rules/assess.js` 下界且无内容时 `status='unknown'`，契约同步。
- 显示器 `Active` 当亮屏：`src/rules/presence.js` 不再推导 `displayOn`，保持未知并写明原因。
- 不同进程可分配相同巡检 ID：`src/runs.js` 用 `mkdir` 原子占号；预演不占目录。

## 2. 契约变化

1. `do <动作>` 不再执行；执行用 `do --plan <计划ID> --confirm "<短语>"`。
2. 非 export 动作的 `--expect` 条目必须带 `planFingerprint`（dry-run 的 `next` 和窗口已自动带）。
3. `managerBusy` 在候选进程命令行读不到时返回 `busy:null`，计划侧按“无法确认”阻断。
4. 只读评估状态新增 `unknown`（下界且一个可删单位都没测到）。
5. 在场 `displayOn` 恒为 `null`（没有可靠电源状态来源）；`logonUi` 锁屏推断保留。
6. 旧隔离记录没有对象指纹时，仅“隔离位置已消失、原位置有对象”的模糊状态失败关闭。
7. npm 重装回滚必须绑定记录中的 prefix；安装后取不到实际前缀就不提供自动回滚。

## 3. 验证

- `node --test "tests/*.test.js"`：**468/468 通过，0 失败 0 跳过**（基线 448，新增 20 条）
- `node --check`：205 个 JS 文件全部通过；PowerShell AST：22 个脚本全部通过；JSON：4 个文件可解析
- `node scripts/golden-replay.js check`：刷新基线后 **47 个文件逐字节一致**；刷新前的唯一漂移是版本号 `engineVersion` 5.2.0 → 5.2.1（6 处），属于本次版本升级的预期变化
- 真实只读链路：`node src/cli.js fix --level safe --dry-run` 退出 0，计划条目带 `planFingerprint`；`node src/cli.js summary` 正常输出最新巡检
- 真实环境观测：本机存在命令行不可读的 node 进程，`managerBusy('npm')` 返回 `busy:null` 并在错误里列出候选进程，符合第 10 项预期

## 4. 未验证与残余风险

- **未执行**真实 UAC 提权、真实清理/卸载/回滚/永久删除、真实 GUI 点击链路、工作流实际运行。
- UNC/SMB 行为只用 junction 夹具验证（不触网）；未在真实共享上验证。
- 锁与巡检编号的“跨进程”用同进程并发 + 受控停顿模拟，未开两个真实服务进程对打。
- 工作流 base64 依赖工作流运行时提供 `Buffer`（Claude Code 的 Node 运行时），未实际跑一次工作流。
- `--expect-b64` 仍受 Windows 命令行长度限制；超长清单需要改成文件/stdin 传递（本轮未做）。
- 旧隔离记录（无指纹）在“两边都只剩原路径”的模糊状态下会拒绝回滚，需要人工核对。
- `root\wmi` 只提供 `Active`；要恢复亮屏判断，需要接入事件驱动的显示器电源通知（本轮未做）。

## 5. 误报与判断说明

- “截断列表中的未匹配项被称为新增至少 N”：原实现已用“至少/未测量”计数，但方向词仍在。本轮把文案改为“N 个条目无法归类”，并在 git 发现不完整时把发现级增/减也降级为未测量；结构化字段 `notMeasuredAdded/Removed` 保留不变。
- 评审提到的 `ledgerStore.js` / `history.js` 超时删锁：二者原本就是无条件 `rm`，与 actions 同属一个竞态，本轮一起换成代际票协议，问题成立。
