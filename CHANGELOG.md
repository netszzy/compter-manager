# 变更记录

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
