# 2026-10-19 验收、全功能联调与代码审阅修复交接

- 版本：4.0.0（契约 schema 2）
- 触发：按真实使用做完整验收 → 全功能与前后端联动测试 → 第一性原则全量代码审阅 → 全量修复
- 结论：审阅发现与联调发现均已修复；测试、黄金回放、界面冒烟与真实巡检全部通过。

## 1. 本轮完成的工作

### 1.1 真实使用验收

- CLI：`scan / list / report / handoff / summary / actions / plan / do / history / rollback / fix / trend` 全链路，覆盖正常参数与错误边界。
- 动作生命周期：计划 → 逐字确认 → 现场指纹复核 → 保护闸门 → 全局锁 → 执行 → 核验 → 持久记录 → 回滚/永久删除。
- 隔离与回滚：同卷改名、构建目录、Codex 旧版本、AI 旧版本、启动项包装器；跨卷与 junction 拒绝。
- 服务端与窗口：本地 HTTP 服务、11 个路由、任务轮询与取消、历史快照、报告渲染、动作计划抽屉。

### 1.2 全功能联调发现并修复

- CLI 找不到巡检/执行记录、缺参数、非法 `--limit/--phases/--trigger/--level` 时只给一行中文原因并以 2/1 退出，不再吐堆栈。
- `POST /api/scans` 对未知阶段返回 400；已结束任务再次取消返回 400。
- 被取消的巡检在记录选择器、顶部元信息与建议页明确标记，并提示重新巡检；中断结果不作为基线。
- 历史快照下「打开 reports 文件夹」「永久删除隔离目录」按横幅口径禁用，切回最新巡检恢复。
- 断线操作失败提示改为中文连接失败说明。
- 视图拆分漏注入 `RISK_LABEL`（next）与 `TASK_STATE_LABEL`（processes）导致带数据页面崩溃，已补齐 ctx 注入。
- 冒烟脚本增加真实断言：首屏后清空导航噪声、用 body 背景色判断 CSS 生效；新增 `--with-data` 带真实巡检的 11 路由检查。
- README/CHANGELOG/CONTRACT/WORKFLOW/历史文档的版本、路径与已删除兼容入口同步到 4.0。

### 1.3 全量代码审阅（OCR 委托模式）

- `ocr delegate preview`：160 个可审文件，59 个排除（16 文档不支持、37 测试默认路径、6 删除）。
- 按安全边界、编排、采集器、规则/分析/报告、服务/CLI/前端、测试覆盖六组逐文件审阅。
- 发现 5 高、8 中、5 低；全部修复并补回归，未留下已知高危项。

## 2. 审阅修复清单（按主题）

### 2.1 安全边界

- `devenv` 只执行通过路径信任判定的工具：本地盘、已知安装根或用户点目录；拒绝 UNC、junction/重解析点与 `..` 越过。
- 代理包装器目标与 PATH 目录拒绝 UNC/重解析点后再 `stat`，避免 SMB 认证与任意路径进入。
- Git worktree 登记路径逐段 `lstat`：junction/符号链接只列出、不进入；本地越界路径仍只读跟随并标 `outsideRoots`。
- 被取消或读取失败的巡检不能作为未选阶段的复用基线（`usablePrevious`）。

### 2.2 增量复用

- 上次测量的目标已消失、记录为不存在、变成目录链接，或路径 `mtime/birthtime` 与基准不符时重测。
- 空间测量开始写入 `pathMtimeMs/pathBirthtimeMs`，原先永不命中的路径变化保护真正生效。
- buildScan 根沿用仍逐条复核构建目录存在性，消失的目录按不存在计。

### 2.3 分析、规则与报告的真实性

- schema 1 迁移：skipped/error 区块标为 `freshness: unknown`，不再伪装成本次实测。
- AI 超龄会话：统计缺失或存在拒绝项时给出下界；两个工具都未知时 `counts.aiStaleFiles = null`，并新增 `aiStaleLowerBound`。会话完整性计入 `denied` 与 opencode 数据库状态。
- Git `status` 失败的仓库单列 `summary.unchecked`；结论、报告与界面不再得出「全部干净」，干净筛选只接受 `dirty === false`。
- 勿动名单按脱敏/截断前的原始启动项文本匹配（`matchIndex`），口令值被 `***` 替换后仍能命中。
- 报告 B 级合计把 `ai.quarantine-old` 计入，与 `analysis.cleanup` 的 `totalBytes` 口径一致；第六节括号同步显示 AI 旧版本。

### 2.4 未知值不折成 0

- system/health 的缺失或非法容量、可用空间、内存容量保留 `null`；容量未知时不计算可用比例。
- 相关契约已标为 `number|null`。

### 2.5 计划、存储与防护

- 变更型动作的确认短语为空时拒绝生成计划；`loadPlan` 对旧文件同样拒绝。
- 计划以盘上文件为唯一事实源：另一进程执行并删除计划文件后，内存缓存不能让计划复活。
- `runs.listRuns` 只认 `YYYYMMDD-HHmmss` 目录并核对 summary 自述 id；损坏/不支持 schema 的最新巡检回退到更早的有效巡检。
- `pathguard`：四个缓存根本身不可整目录处置；回收站只认 `<卷>:\$Recycle.Bin\<SID>\$R/$I<id>` 四段顶层形态。
- `devenv.packageFromShim` 只读包装器前 64 KiB，不再整份读入。

## 3. 验证记录

| 项目 | 结果 |
|---|---|
| `npm test` | 341/341 通过（6 个 suite） |
| `npm run golden -- check` | 37/37 文件逐字节一致（基线按 schema 1 skipped → unknown 的预期行为更新） |
| `npm run smoke` | 11 路由，0 console 错误/异常 |
| `node scripts/smoke-ui.js --with-data` | 11 路由，0 错误，报告正文 50,691 字符 |
| 真实全量巡检 | `20261019-091008`，全部区块 ok/partial，产物写入 `runs/` |
| 真实增量巡检 | `20261019-091207`，npm/pip/pnpm/codex 等按时间戳命中复用，UV/Temp 等活跃目录按变化重测 |
| 真实数据核对 | 8 个卷容量/可用空间均为有限值；空间目标写入 `pathMtimeMs/pathBirthtimeMs`；`git.summary.unchecked = 0`；AI 会话完整；`matchIndex` 未进入 scan.json |

说明：`npm test` 的 341 例包含本轮新增的增量时间戳、AI 三态、Git 未知状态、计划一次性、runs 回退、pathguard、64 KiB 读取、原始文本匹配等回归。

## 4. 已知边界与未做

- 巡检编号只在本进程与已有目录范围内防冲突；两个进程同一秒启动且都未写目录时仍可能撞号，已在 `src/runs.js` 注释与 CHANGELOG 记录。服务端扫描串行，CLI 无锁。
- 真实提权可靠性采集（UAC）本轮未触发；其确认短语文档与测试已覆盖，UAC 行为沿用既有实现。
- UI 验证以 headless Edge 的 11 路由冒烟与带数据渲染为主；未做录屏式逐按钮回放，交互契约由 API/server 测试与前端纯函数测试覆盖。
- 所有变更只在工作区提交，不 push；`runs/`、`logs/`、`reports/`、`.tmp/` 为运行时产物，不进版本库。

## 5. 关键文件

- 编排与存储：`src/scan.js`、`src/runs.js`、`src/schema.js`、`src/incremental.js`
- 采集器：`src/collectors/system.js`、`health.js`、`devenv.js`、`agents.js`、`_agents-lib.js`、`git.js`、`space.js`、`processes/startup.js`
- 分析与报告：`src/analysis/facts.js`、`summary.js`、`index.js`、`findings/*`、`src/report/util.js`、`chapters/*`
- 计划与防护：`src/actions/index.js`、`src/rules/pathguard.js`
- 界面：`web/js/main.js`、`web/js/views/git.js`、`next.js`、`history.js`、`report.js`
- 文档：`CHANGELOG.md`、`docs/CONTRACT.md`、`README.md`、`docs/WORKFLOW.md`
- 测试：`tests/incremental.test.js`、`analysis.test.js`、`report.test.js`、`collectors-sys.test.js`、`collectors-agents.test.js`、`collectors-gitspace.test.js`、`actions.test.js`、`schema.test.js`、`review-fixes.test.js`
