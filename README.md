# 多 Agent 巡检台（compter_manager）

把「Windows 11 原生多 AI Agent 只读巡检」固化成一个本机窗口工具：一键只读巡检，分级给出下一步建议，
你在窗口里确认计划后才执行变更，并且隔离优先、可回滚、全程留痕。

- 技术栈：Node 24 标准库 + PowerShell 7 + 系统自带 Edge（应用窗口模式）。零第三方依赖。
- 版本 2.0.0（变更见 [CHANGELOG.md](CHANGELOG.md)）。
- 流程说明：[docs/WORKFLOW.md](docs/WORKFLOW.md)；模块契约：[docs/CONTRACT.md](docs/CONTRACT.md)；源规格：[docs/source-report-2026-10-15.md](docs/source-report-2026-10-15.md)。

## 启动

双击项目根目录的 `start.bat`（或桌面快捷方式「多 Agent 巡检台」）。脚本会：

1. 用 PowerShell 7 探测端口 18086（备用 18087/18186/28086），已在运行就直接开窗口；
2. 否则在后台启动 `node src/server.js --auto-exit`（只监听 127.0.0.1）；
3. 用独立配置目录的 Edge 应用窗口打开界面。窗口关闭约 2.5 分钟后服务自动退出。

无界面用法：

```bash
node src/cli.js scan
```

```bash
node src/cli.js report
```

`scan` 支持 `--phases system,agents` 只跑部分阶段（`--phases health` 只看硬件健康；可靠性计数多数需要管理员终端）；另有 `list`、`handoff`、`summary`、`trend`（历史趋势，`--limit N`）。

一键修复（2.0，分级 + 每项执行后复扫自愈，详见 [docs/PLAYBOOK.md](docs/PLAYBOOK.md)）：

```bash
node src/cli.js fix --level safe --dry-run
```

```bash
node src/cli.js fix --level standard --dry-run
```

预演输出的 `next` 字段就是确认后执行的命令（`--confirm 执行安全修复|执行标准修复 --expect '<预演清单>'`）；`fix --policy` 打印动作→级别→回滚的分级表。默认级别见 `config/audit.config.json` 的 `autoFix.level`（`safe`）。

落地优化（1.x 的安全预案，仍可用）：

```bash
node src/cli.js playbook safe --dry-run
```

```bash
node src/cli.js playbook safe --confirm 执行安全优化
```

单个动作：`actions` 列出可用动作，`plan <动作> --params <JSON>` 只生成计划，`do <动作> --params <JSON> --confirm <短语>` 生成并执行，`history` 看执行记录，`rollback <执行ID> --confirm "回滚 <ID前6位>"` 回滚。

在本目录打开 Claude Code 时，还可以运行两个工作流：

- `pc-audit`（`.claude/workflows/pc-audit.js`）：只读巡检，再从入口、数据风险、空间口径三个视角独立复核，最后交付中文报告与交接说明。
- `pc-optimize`（`.claude/workflows/pc-optimize.js`）：预演并执行一键修复（默认 `fix --level safe`，传 `{ "level": "standard" }` 才跑标准级），由独立复核员用全新进程核对每个改动，最后列出需要你决定的事项与默认建议；传 `{ "dryRun": true }` 只预演。

## 界面

| 页 | 内容 |
|---|---|
| 总览 | 核心建议、关键指标、与上次巡检相比的变化、结论先看、按风险排序的发现、各阶段状态 |
| 下一步建议 | 一键修复（按级别预演、看条目/风险/回滚方式、逐字确认）、入口治理 / 保护未提交工作 / 复用现有工具 / A 级缓存 / B 级候选 / 诊断工具 / Pane 试点，每个动作可生成计划 |
| 系统与磁盘 … 硬件健康 | 七个采集阶段的明细、证据（命令/退出码/耗时）与覆盖限制 |
| 执行记录 | 每次动作的计划快照、日志、核验结果，回滚与「观察后永久删除」入口 |
| 报告与交接 | 中文巡检报告与可直接转交的交接说明，复制或导出到 `reports/` |

## 安全边界

- 巡检严格只读：不安装、不删除、不停止进程、不改注册表/计划任务/服务/PATH、不改 Git 状态；Git 只允许白名单查询子命令并带 `--no-optional-locks`；不读凭据与会话数据库内容；进程命令行不落盘。
- 变更只能经「生成计划 → 逐字确认 → 服务端复核指纹 → 保护闸门 → 执行 → 核验」，文件与目录先同卷改名隔离，永久删除需单独确认。
- 一键修复只批量执行可回滚的隔离与导出；卸载、安装、清理缓存、永久删除、改 PATH/注册表/服务在代码层固定为逐项确认，任何级别都不会自动执行。
- 本地服务：仅 127.0.0.1，随机 token、Host 校验、同源与 JSON 校验、CSP。

## 目录

```
config/audit.config.json   可调配置（Agent 列表、项目根、缓存目标、保护路径、阈值）
src/collectors/            七个只读采集器（含 health 硬件健康）+ fsmeasure（实际占用测量）
src/analysis.js            发现、分级、下一步建议
src/report.js              报告与交接说明
src/actions/               动作目录、计划/执行/回滚生命周期、保护闸门、隔离
src/autofix.js             一键修复：级别、挑选、执行后复扫与自愈回滚、修复报告
src/history.js             runs/history.jsonl 历史趋势
src/server.js  web/        本地服务与窗口前端
runs/  logs/  reports/     巡检产物、执行日志、导出（运行时生成）
tests/                     node --test "tests/*.test.js"
```
