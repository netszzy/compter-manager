# 4.0 重构规划：单一事实源与分层

- 日期：2026-10-18
- 基线：提交 `ef5a203`（3.4.0），叠加工作区里**尚未提交**的 3.5.0 前端重设计（`web/*`、`README.md`、`CHANGELOG.md`、`src/analysis.js` 两处文案、`src/util.js` 版本号）
- 状态：D1–D6 已确认（见第 9 节）；Phase 0–6 已完成（有两项登记为未做，见第 10 节）
- 范围：后端（`src/`）、前端（`web/`）、接口、测试与文档。采集口径、动作安全链、`scan.json` schema 2 不在重写之列
- 文中 `文件:行号` 均以 2026-10-18 当前工作区（含未提交的 3.5 改动）为准

---

## 0. 一句话结论

这个项目的安全机制（只读采集、计划→逐字确认→指纹复核→闸门→执行→核验→回滚、未知不记 0）已经做得扎实，**不需要重写**；真正拖慢迭代、并在过去几轮反复制造缺陷的，是同一条知识在多处各写一份（单一事实源被破坏）和层次倒置。4.0 的重构目标就一件事：**让每个事实、口径和策略只定义一次，并让依赖只朝下走**。做法是渐进式拆分加黄金回放比对，每一步都可单独提交、全量测试通过、行为不变（或只有登记过的预期变化）。

---

## 1. 第一性原理：这个工具到底要保证什么

**用户与场景**：一个人、一台 Windows 11 开发机，上面同时装着十几个 AI Agent CLI / 桌面应用、多个包管理器、几十个仓库和大量缓存。用户打开工具时要回答三个问题：

1. 我的机器现在有什么要紧事？（发现与结论）
2. 我该做什么？先做什么？（建议与分级）
3. 做了安全吗？出了问题能不能退回？（计划、确认、核验、回滚、留痕）

由此推出四条不变量。前三条是工具存在的理由，第四条是让前三条**长期**成立的工程前提：

| 编号 | 不变量 | 现状 |
|---|---|---|
| I1 | **采集零副作用**：巡检不安装、不删除、不改注册表/Git 状态，命令行不落盘 | 做得好：Git 白名单 + filter 中和、pwsh 只读、写入只限 `runs/logs/reports/.tmp` |
| I2 | **每次变更 = 用户看过的确切计划 ∧ 执行时现场未变 ∧ 结果可核验**（可回滚，或明示不可回滚） | 做得好：`src/actions/index.js` 的生命周期、指纹复核、跨进程锁（带 PID 复用核对）、`guard.js` 闸门 |
| I3 | **未知 ≠ 0**：测不到、读不全、超时都必须如实标为未知或下界 | 做得好，且被 3.2 的全量审阅专门加固过 |
| I4 | **单一事实源**：每个口径、标签、策略、动作元数据只在一处定义，其余地方推导 | **被破坏**：见 2.3-A，多处靠「同步测试」补救 |

设计判据：本规划里的每一项改动都要回答「它让哪条不变量更难被破坏？」。答不上来的改动不做。

---

## 2. 现状评估

### 2.1 规模与基线（2026-10-18 实测）

| 项 | 数值 |
|---|---|
| 后端 `src/` | 约 1.5 万行 JS，另有约 800 行 PowerShell 以 `String.raw` 内嵌在 20 处 |
| 前端 `web/` | `app.js` 2037 行（单个 IIFE）、`styles.css` 1024 行、`index.html` |
| 测试 | 29 个测试文件 + 3 个 fixture，`node --test "tests/*.test.js"` → **289/289 通过，约 4.2 秒**（Node v24.20.0） |
| 前端测试 | **0**（没有任何测试触及 `web/`）；3.5 的界面验证靠手动 headless Edge + CDP |
| 单次巡检产物 | `scan.json` 约 351 KB，`report.md` 约 88 KB，`handoff.md` 约 16 KB |
| 文档 | `docs/` + `CHANGELOG.md` 约 230 KB；`CONTRACT.md` 58 KB 手工维护 |
| 第三方依赖 | 0（也没有 `package.json`） |

最大的几个文件：`actions/catalog.js` 2069、`web/app.js` 2037、`analysis.js` 1923、`report.js` 1201、`collectors/processes.js` 951、`collectors/agents.js` 871。

### 2.2 做对了、必须原样保留的

- **动作协议**：`{available → plan → execute → verify → rollback}` 加上 `normalize/instances/confirm/paramsSpec`，所有变更走 `src/actions/index.js` 唯一入口。变更型动作缺确认短语直接拒绝生成计划（fail-closed）。
- **执行锁**：进程内标记 + `logs/actions/.lock`，用进程启动时间识别 PID 复用，删除陈旧锁前二次核对。
- **只读外部调用底座**：`util.run` 永不 reject、超时杀进程树；`runShim` 参数白名单 + `/d /v:off`；`pwsh` 走 `-EncodedCommand` 且 `-NoProfile`；`git()` 白名单子命令并中和 filter。
- **增量复用谓词**集中在 `src/incremental.js`，是纯函数。
- **一键修复的硬规则**：`MANUAL_KINDS` 与高风险动作在代码层强制逐项确认，登记表不能把它们「声明」进自动批次；执行必须带预演清单。
- **本地服务安全**：只听 127.0.0.1、Host 校验、随机 token、POST 同源 + JSON、CSP。
- **测试**：快（4 秒）、覆盖动作与闸门的大量边界，是这次重构的安全网。
- **零依赖**：Node 24 标准库 + pwsh 7 + 系统 Edge。

### 2.3 问题清单（按根因归类）

#### A. 单一事实源被破坏（I4）——主要病灶

| # | 同一条知识 | 出现位置 | 后果 |
|---|---|---|---|
| A1 | **每个动作的元数据**（风险、是否变更型、自动修复级别/理由/回滚说明/复扫阶段、写盘与待空闲特征、界面动词、是否快捷执行、可否永久删除） | `actions/catalog.js` 的 def；`analysis.js:23 ACTION_RISK`；`analysis.js:35 TARGET_ACTION`；`autofix.js:32 POLICY`；`rules/skipReasons.js` 的 TRAITS；`actions/index.js:13` 与 `server.js:62` 两份 `NON_MUTATING_KINDS`（`server.js:63 isMutating` 另有按前缀推断的兜底）；`web/app.js:757 QUICK`、`:758 RESCAN_HINT`、`actionButtonLabel`、`FALLBACK_QUAR` | 新增一个动作要改 6～7 处。目前靠 `tests/actions.test.js:189` 等同步断言兜住，现在 28/28 一致，但这是一笔持续的「税」；`maxRisk()` 对漏登记的动作默认按 `none` 计，属于失效即放行的潜在形态 |
| A2 | **动作可用性** | 分析层 `analysis.js:109 act(..., available)` 自己算一遍；动作层 `catalog.js:2061 checkAvailable` 再算一遍；前端 `web/app.js:1365` 把两者合并 | 两个判断可能不一致：建议页显示可用、生成计划却被拒，或反之 |
| A3 | **字节格式化** | 9 处实现：`analysis.js:60-61`、`report.js:39-44,408`、`history.js:246`、`actions/_util.js:39`、`collectors/space.js:23`、`web/app.js:45` 等，进位规则各不相同（只用 GiB／100 MiB 切换／1 GiB 切换／带 KiB） | 同一个数在界面、报告、CLI 趋势里写法不同 |
| A4 | **状态与严重度标签** | `report.js:24-25`、`web/app.js:87-90,980,1036`、`analysis.js:303`、`autofix.js:20` | 已经不一致：`skipped` 在报告里是「已跳过」，在界面里是「未运行」 |
| A5 | **「能清理什么」的目录** | `config.spaceTargets`（12 项，带 A/B/C 级，驱动巡检/分析/动作）；`rules/cleanRules.js` RULES（18 项，Mole 形态，只供 `cli.js rules`）；`config.ai` + `rules/aiData.js` 的 21 个工具数据根（`AiData.tools[].spaceTargetId` 字段本身就承认了重叠） | npm/pip/uv/pnpm/temp 等在两三处各定义一遍，判断口径（最短保留天数、阻塞进程、安全级）不能互相受益 |
| A6 | **目录遍历测量** | `collectors/fsmeasure.js:55 measure` 与 `actions/_measure.js:16 walk`，口径相同（`blocks*512`、`dev:ino` 去重、不跟随链接、超时标下界） | I3 的核心口径有两份实现，修一处忘一处的风险 |
| A7 | **口径与边界声明文案**（「本工具只读」「不批量删除」「未知不记 0」等） | 分析层生成的结论与发现、`report.js`、`web/app.js` 的 callout、README | 3.4 定位一变，3.5 的未提交改动里还在补 `analysis.js` 的「本工具只读」措辞——这就是症状 |
| A8 | **其它小副本** | `.cmd` 安全参数正则：`util.js:103 SAFE_ARG` 与 `actions/_util.js:9 SHIM_SAFE_ARG`；趋势指标：`history.js:211 ROWS` 与 `web/app.js:996 TREND_ROWS`；提权确认短语：`scan.js` 的 `ELEVATED_CONFIRM` 与 `web/app.js:733`；可回滚状态：`actions/index.js ROLLBACKABLE` 与 `web/app.js:1925`；预演清单清洗：`server.js:344` 与 `:372` 逐字重复，CLI 另有 `parseExpect` | 每一处单看都小，合起来是同一种结构性问题 |

#### B. 分层倒置与职责混杂

- **采集层依赖变更层**：`collectors/space.js:10` 引入 `actions/guard`（为了占用查询），`:12` 引入 `actions/_measure`（为了 `PRIORITY_EXT`）。只读层引用变更层模块，方向反了。
- **`actions/guard.js` 一身二任**：既是变更前的路径闸门（纯判断），又是只读系统探针（`findLockers`、`processesUnder`、`processesReferencing`、`managerBusy`）。探针本应是采集层与动作层共用的下层模块。
- **分析层引入了带 I/O 的模块**：`analysis.js:1767` 在趋势发现里 `require('./history')`，而 `history.js` 把纯函数（指标表 `ROWS`、`compare`）和 `history.jsonl` 读写、追加锁放在一起。分析层自称「纯函数、不访问磁盘」，依赖关系却不保证这一点。
- **`scan.js` 一身二任**：巡检编排 + 巡检存储（`listRuns/loadScan/latestScan/pruneRuns/referencedRunIds`）。动作层为了读最新巡检只能 `require('../scan')`（`actions/index.js` 的 `buildEnv`），形成业务层向编排层的反向依赖。
- **`util.js` 是大杂烩**：子进程、pwsh、只读 Git、路径、JSON、时间、哈希、并发、采集上下文都在一起，任何模块都整体引入它。
- **分析结果写死在 `scan.json` 里**：作为「当时看到了什么」的审计快照是对的，但没有分析引擎版本号，界面无法提示「这份结论由旧版分析生成」。

#### C. 巨石文件

`actions/catalog.js` 把 28 个动作（启动、导出、入口、缓存、构建、Codex、AI、进程、永久删除、安装工具、Git 标记、PATH）及其私有辅助函数放在一个 2069 行文件里；`analysis.js` 把事实提取、清理分级、发现、建议、结论、勿动清单、覆盖说明、趋势放在一起；`report.js` 九章一个文件；`collectors/processes.js` 里一个 310 行的内嵌 PowerShell。拆分本身不改变行为，但决定了以后每次改动的审阅成本。

#### D. 前端

- 单个 2037 行 IIFE，全局可变状态 `S`，模块级标志 `drawerBusy`；没有模块边界，也就没法给纯函数写测试。
- 逐字确认框实现了 4 遍（计划、回滚、一键修复、提权采集），状态/标签/格式化与后端重复（见 A3、A4、A8）。
- 后端拥有的知识被硬编码：快捷动作前缀、复扫提示、确认短语、可回滚状态、可永久删除兜底清单。
- 好的一面：`h()` 统一走 `textContent`，没有注入面；进程结束按钮的可用性已经用服务端下发的 `instances`；3.5 已补 `focus-visible`、`prefers-reduced-motion`、`tabular-nums`。

#### E. 接口与兼容面

- `server.js` 是一长串 `if (method && regex)` 路由；`/api/fix/run` 与 `/api/playbooks/:id/run` 两个处理器几乎逐行相同。
- **计划存储语义不一**：可执行计划只认进程内 `Map`（`actions/index.js:22`），同时又落盘 `logs/actions/plans/*.json`；服务端执行时读盘上文件判断是否变更型（`server.js:292`），执行本身却只认内存。服务重启后，15 分钟有效期内的计划就无法执行（失败即拒绝，安全，但语义含混）。
- **兼容面没有消费者**：`playbook` CLI 与 `/api/playbooks*`（3.0 兼容别名，界面早已不用、工作流明令禁止调用）；`aggressive` 修复级别（`pc-optimize` 工作流不开放，界面却作为第三张卡片展示）。
- **巡检 ID 只精确到秒**（`scan.js:148`），同一秒内的两次巡检会写进同一目录。
- `config/audit.config.json` 664 行、20 个顶层键，加载时只做 `JSON.parse`，拼错键名会静默退化。

#### F. 工程化与文档

- 没有 `package.json`：版本号散在 `util.js TOOL_VERSION`、README、CHANGELOG 三处；测试命令要记住带引号的通配写法。
- 约 800 行 PowerShell 内嵌在 JS 字符串里，无法单独做语法检查（经核对 20 段都没有 `${}` 插值，抽成 `.ps1` 文件是机械操作）。
- `CONTRACT.md` 是 58 KB 的手写契约，没有测试校验它与代码一致；历史设计文档（`upgrade-3.0.md` 60 KB、`MOLE-3.x`、源报告）与现行文档混在 `docs/`。
- 没有架构文档说明「新增一个采集器 / 动作 / 发现应该改哪里」。

### 2.4 看起来像问题、其实不用改的

- **轮询任务进度**（700 ms）：本机单用户、日志量小，轮询比 SSE 更简单、断线语义更清楚。保留。
- **`scan.json` 整份下发给前端**：351 KB 走本机回环，没有性能问题。保留。
- **token 写进 `index.html`**：127.0.0.1 对本机所有进程可达（包括其他已登录用户的进程），任何人 GET `/` 都能拿到它，所以它防的是浏览器侧的跨源请求与 DNS 重绑定，不防本机进程。同用户进程本来就能直接改文件，不构成额外风险；**其他不受信任的本机登录用户**则是真实缺口（他们能以你的身份生成计划并执行）。这是单用户开发机，本轮保留现状，在架构文档里写明威胁模型与这条已知限制；加固办法（启动脚本经 URL 片段一次性交付 token，页面不再内嵌）列为可选项，不进本轮。
- **配置里有本机路径**（E:\cc 等）：这是单机工具，配置就是本机清单。不做「默认配置 + 本机覆盖」拆分（YAGNI）。
- **分析层产出中文文案**：见 3.2 的取舍。

---

## 3. 关键取舍（双向钢人）

### 3.1 渐进拆分，还是重写？

- **支持重写的最强理由**：代码只有 1.5 万行，目标结构清楚，重写能一次性消掉所有副本，比逐步迁移的总工作量可能更小。
- **反对重写的最强理由**：这是一台真实工作机上会改名、删除、结束进程的工具。`guard.js`、`quarantine.js`、`process.js`、锁和指纹里沉淀了大量来之不易的边界处理（PID 复用、junction、跨卷、仓库内改名逃出 `.gitignore`、陈旧锁接管竞争……），3.2 的全量审阅又补了一批。重写会以「看起来更干净」为代价丢掉它们，而丢失的代价是用户数据。
- **决定变量**：安全回归的代价远大于多花的迁移工时。
- **判断**：**渐进拆分（strangler）**。结构移动与语义修改分开提交；结构移动用黄金回放（6.1 节）证明输出逐字节不变。

### 3.2 分析层的中文文案怎么处理？

- 方案 A：维持现状。零成本，但口径变化要多处改（A7）。
- 方案 B：分析层只产出 `{code, severity, params}`，文案全部由展示层模板生成。最干净，但要改写 1923 行分析和 568 行分析测试，用户看不到收益；这是单语言工具，不需要国际化。
- 方案 C：分析层继续产出针对本次巡检的中文句子（它们本来就是「对这次事实的表述」），但把**跨处复用的固定文案**（边界声明、标签、口径说明、确认短语）收进共享模块，分析、报告、界面都从那里取；所有发现/建议保持稳定 `id`。
- **判断**：**C**。它解决 A4、A7、A8 的实际痛点，代价有界。

### 3.3 前端：原生 JS 还是引入框架？

- **支持框架的最强理由**：组件化、响应式状态，抽屉/表格/确认流程更易复用。
- **反对的最强理由**：项目约定零依赖、零构建；CSP 是 `'self'`，离线运行，引入框架就得把它 vendor 进仓库，等于加依赖；界面约 2000 行、数据量小，整页重绘足够快。
- **决定变量**：界面复杂度的增长速度。目前它主要是「表格 + 抽屉 + 确认」的重复，模块化就能消化。
- **判断**：**原生 ES 模块，不加框架、不加构建**。CSP `script-src 'self'` 天然允许同源 `type="module"`。

### 3.4 前后端共享代码放哪？

- 选项一：前后端各写一份，再用测试断言两边相等（现在的做法）。
- 选项二：一份 ESM 模块放在 `web/shared/`，浏览器直接 `import`，后端（CommonJS）用 `require()` 引入。
- **已验证**：在 Node v24.20.0 上，给 `web/` 放一个 `{"type":"module"}` 的 `package.json`，CommonJS 文件 `require('./web/shared/format.js')` 可以同步拿到 ESM 导出，无警告（`require(esm)` 自 Node 22.12 起默认可用）；同一实验确认全局 `WebSocket`、`fetch` 可用。服务端静态白名单不含 `.json`，`web/package.json` 不会被下发。
- **判断**：**选项二**。前提是启动时检查 Node ≥ 22.12，否则给出中文报错（见 7 节 R2）。

---

## 4. 目标架构

### 4.1 分层与依赖规则

```
  L4 入口        src/server.js  src/cli.js（路径不变，只做装配）  src/dev/*
                 src/http/*     src/commands/*     src/input.js（CLI 与 HTTP 共用的入参校验）
  ───────────────────────────────────────────────────────────────
  L3 编排        src/scan.js（巡检编排）  src/autofix.js（一键修复）  src/playbook.js（4.0 移除）
  ───────────────────────────────────────────────────────────────
  L2 业务        src/collectors/*（只读采集）  src/analysis/*（纯函数）
                 src/report/*（纯渲染：报告、交接、保护清单）  src/actions/*（唯一变更入口）
  ───────────────────────────────────────────────────────────────
  L1 领域/探针/存储
                 src/rules/*（纯判断与数据目录：保护路径、目标目录、已知项、电池、在场、趋势指标表与比较…）
                 src/probes/*（只读系统探针：唯一的目录遍历器、占用进程、目录内进程、包管理器忙碌）
                 src/elevated.js（唯一的只读 UAC 路径）  src/incremental.js  src/schema.js  src/version.js
                 src/runs.js（巡检存储，自 scan.js 拆出）  src/history.js（只剩 history.jsonl 读写）
  ───────────────────────────────────────────────────────────────
  L0 底座        src/core/*（子进程、pwsh、只读 git、路径、JSON 原子写、ID/哈希、配置加载与校验、采集上下文）
                 src/ps/*.ps1（从 JS 抽出的 PowerShell，按原方式加载执行）
  共享（前后端） web/shared/*（格式化、度量状态、标签、固定文案、确认短语）     浏览器端 web/js/*
```

报告渲染放在 L2 而不是最上层：它是 `(scan, config) → markdown` 的纯函数，`scan.js` 写产物、`export.report` 动作导出都要调用它。存储放在 L1：动作层生成计划时要读最新巡检，存储若在编排层之上就成了向上依赖（Phase 0 实测 `actions/index.js → scan.js` 正是这种情况）。

依赖规则（由 `tests/architecture.test.js` 静态扫描 `require/import` 强制）：

1. 只能依赖同层或更低层；`web/shared` 任何层都可依赖，它自己不依赖任何东西（不引用 Node 内置模块、不使用顶层 `await`——后者会让 `require(esm)` 失败）。
2. 同层内：`collectors/*` 不得依赖 `actions/*`、`analysis/*`、`report/*`；`analysis/*` 不得依赖 `actions/*`、`collectors/*`、`report/*`。
3. `analysis/*` 不得做 I/O：不引入 `fs`、`child_process`，也不引入带 I/O 的模块（`history.js`、`runs.js`、`util.js` 整体、`core/proc` 等），只能用纯模块。
4. 只有 `actions/*` 可以引入写操作原语（改名、删除、写注册表的 PowerShell）；`autofix.js` 只能经 `actions/index.js` 执行。
5. `web/js/*` 不硬编码动作 id 前缀、确认短语、状态集合——这些只能来自 `/api/*` 或 `web/shared`。

### 4.2 目标目录（原则：拆分不改名，入口路径不变）

```
src/
  server.js  cli.js  scan.js  autofix.js  history.js  incremental.js  schema.js  version.js  elevated.js   保留原路径
  runs.js                       新：巡检存储（自 scan.js 拆出，scan.js 过渡期 re-export）
  util.js                       过渡期改为 re-export core/*，Phase 6 删除
  core/   proc.js pwsh.js git.js fs.js ids.js config.js context.js
  ps/     *.ps1                 （约 800 行，逐段抽出，无插值，执行方式不变）
  probes/ fswalk.js occupancy.js managers.js
  rules/  （保留现有文件）+ targets.js（统一目标目录）+ trend.js（趋势指标表与 compare，自 history.js 拆出）
          skipReasons.js 只剩跳过码；TRAITS 并入动作定义
  collectors/ processes/{sampling,startup,index}.js  其余保持
  analysis/   index.js facts/*.js findings/*.js cleanup.js suggestions.js summary.js trend.js
  actions/    index.js（生命周期，不改名）catalog.js（变为注册表：聚合 defs/*、加载时自检）
              lock.js plans.js guard.js（只剩闸门）quarantine.js process.js
              defs/{launch,export,entry,cache,build,codex,ai,process,purge,tools,git,path}.js
  report/     index.js chapters/*.js handoff.js protectList.js
  http/       routes.js jobs.js static.js
  commands/   *.js
  input.js
web/
  index.html  package.json({"type":"module"})
  shared/  format.js measure.js labels.js copy.js phrases.js
  js/      main.js  core/{dom,api,store,router,jobs}.js  ui/{table,chip,callout,drawer,toast,confirm,markdown}.js
           flows/{plan,rollback,fix,elevate}.js  views/*.js（11 个视图各一个文件）
  styles/  tokens.css base.css components.css views.css
```

Node 的模块解析会把 `require('./analysis')` 从 `analysis.js` 自动落到 `analysis/index.js`，所以 `analysis.js → analysis/`、`report.js → report/` 这类拆分不需要改调用方；`actions/catalog.js` 保留文件名、变成聚合 `defs/*` 的注册表，`require('./actions/catalog')` 的调用方同样不动。`start.ps1`、README、`.claude/workflows/*.js`、`pc-audit`/`pc-optimize` 技能引用的 `node src/cli.js …`、`node src/server.js` 路径全部不变。

### 4.3 动作注册表：元数据单表 + 行为定义，按 id 配对（Phase 1 已落地）

实施中修正了初稿的两处设计（初稿写的是「每个 def 自带完整元数据」与一个兼管两件事的 `affects` 字段）：

1. **元数据放在 L1 的纯数据表 `src/rules/actionMeta.js`，不放进行为定义。** 分析层（L2）要用动作风险推导建议的风险，按规则 2 它不能依赖 `actions/`；把元数据下沉到 L1，分析层、一键修复、服务端都能直接读，还得到一张可以整体审阅的策略表。行为（可用性、计划、执行、核验、回滚）仍在 `actions/catalog.js`。注册表加载时按 id 配对：缺一边、行为定义里重复写元数据字段、变更型缺确认短语、进自动批次的隔离不可回滚，都拒绝加载（fail-closed）。
2. **「刷新阶段」与「核验复扫」是两件事，分成两个字段。** `refresh` 是动作会改变哪些区块的数据，界面执行后据此提示「重新巡检」；`autofix.rescan` 是一键修复逐项执行后为发现副作用而复扫的区块，要选便宜又能暴露回归的。以隔离构建目录为例：界面提示复扫 `space`（看到空间变化），一键修复复扫 `git`（确认没带走已跟踪文件，空间重测要几分钟）。合成一个字段会让一键修复每项多花几分钟。

```js
// src/rules/actionMeta.js 每行
'build.quarantine': { kind: 'quarantine', risk: 'medium', tier: 'B', ui: PLAN, refresh: ['space'], purgeable: true,
  traits: { writesDisk: true },
  autofix: { level: 'standard', why: '…', rollback: '…', rescan: ['git'] } },
```

- 表自检（`validate`）：类型/风险/清理级合法；`ui.quick` 只允许 launch/export（快捷动作在界面上跳过计划抽屉）；`refresh`、`autofix.rescan` 只能是已知区块；可永久删除只允许隔离类；进自动批次的只能是隔离或导出、且不能是高风险；逐项确认的动作不带 `rescan`。
- 未登记动作一律按最坏情况：`riskOf` → high，`isMutating` → true，一键修复 → manual。
- **硬规则仍留在 `autofix.js`**：`MANUAL_KINDS` 与 `risk === 'high'` → 一律逐项确认；即使有人绕过表自检把 `def.autofix` 改成 safe 也不会进自动批次（`tests/autofix.test.js` 有篡改用例）。这是纵深防御，不随元数据迁移而削弱。
- 已删除：`analysis.js` 的 `ACTION_RISK`、`autofix.js` 的 `POLICY`（17 项）、`skipReasons.js` 的 `TRAITS`（16 项）、`server.js` 与 `actions/index.js` 的两份 `NON_MUTATING_KINDS` 与前缀兜底、`catalog.js` 的 `PURGEABLE` 手写清单、前端 `QUICK`/`RESCAN_HINT`/`actionButtonLabel` 前缀推断与 `FALLBACK_QUAR`。`TARGET_ACTION` 留到 Phase 4 随统一目标目录处理。
- `/api/actions` 在现有字段上增加 `ui`、`refresh`；`purgeable` 改为由表推导。

### 4.4 可用性只判一次

- 分析层的建议只表达**意图**：`{actionId, params, label, hint?}`。`hint` 是给人看的说明（如「由你决定：…」），不是闸门。
- 布尔闸门 `available/reason` 只来自 `registry.checkAvailable(id, params, scan, config)`。`analyze()` 接收一个注入的 `availability` 函数（默认由 `scan.js` 提供），保持分析层纯函数、且不依赖 `actions/`。
- 迁移方法：先**影子比对**——两套判断并行计算，测试与黄金回放里报告所有不一致，逐条确认后再切换到单一判断。

### 4.5 统一目标目录（`rules/targets.js`）

把「机器上我们认识的位置」收成一张表，三类用途共用：

| 字段 | 说明 |
|---|---|
| `id, label, owner` | 稳定 id，沿用现有 spaceTargets 的 id，避免历史数据失联 |
| `root + pattern` 或 `path` | 与 `cleanRules` 的 ROOTS/通配语法一致；本机特有路径（E:\.pnpm-store、项目根）仍在 `config` 里追加 |
| `category, tier` | cache/temp/runtime/wsl/session/build/ai…；A/B/C |
| `measure` | 是否进入 space 采集，及 `breakdown/hardlinkCheck/oldDays` |
| `assess` | 是否进入只读清理评估（原 `cli.js rules`），带 `minAgeDays/blockingProcesses/safety/requiresAdmin` |
| `aiRole` | 是否属于 AI 工具数据根（session/runtime/app/models/package） |
| `actionId` | 对应动作（npm-cacache → `cache.npm-clean` …），`_npx` 等故意没有 |

`cli.js rules` 变成这张表的一个视图；space 采集与 AI 数据治理读同一张表。代价：`configHash` 变化会让增量复用失效一次，下一次巡检完整重测（约 9–10 分钟），需要在 CHANGELOG 写明。

### 4.6 存储

- `src/runs.js`：`listRuns/loadScan/latestScan/pruneRuns/referencedRunIds`，从 `scan.js` 原样迁出；**巡检 ID 冲突**时等到下一秒再取号（不改 `\d{8}-\d{6}` 格式，所有正则与历史数据不受影响）。
- `src/history.js` 只保留 `history.jsonl` 的读写与追加锁；指标表 `ROWS` 与 `compare` 移到纯模块 `rules/trend.js`，分析层改依赖它。该表是唯一的趋势指标定义（取代前端 `TREND_ROWS`，经 `/api/history` 一并下发标签与单位）。
- 数据目录：`core` 的 `DIRS` 支持环境变量 `CM_DATA_DIR` 覆盖 `runs/logs/reports/.tmp` 的位置（默认不变），供冒烟测试与 fixture 使用。
- `actions/plans.js`：**单一语义**——落盘为准、内存只做缓存；一次性消费（开始执行即作废）；15 分钟有效期；从盘上恢复时**按 def 重新计算确认短语**，不信任文件里的短语。执行前照旧重新生成计划并比对指纹，所以计划能跨服务重启存活不会削弱 I2。
- `analysis` 增加 `engineVersion` 字段（只增不改，schema 仍为 2）；界面在旧快照上提示「此结论由 x.y 版分析生成」。

### 4.7 服务端与 CLI

- **路由表**：`[{method, path, handler, mutating}]`，鉴权、同源、Content-Type 检查在表外统一做。
- **任务运行器**（`http/jobs.js`）：创建、日志、完成、取消、互斥一处实现；一键修复只有一个处理器。
- **入参校验共用**（`src/input.js`）：阶段列表、`expect` 预演清单、确认短语的形态检查，CLI 与 HTTP 调同一组函数；最终把关仍在 `runFix`/`runScan`/`executePlan` 内部（不能只靠入口）。
- **`/api/state` 扩充** `phrases`（提权采集短语、各修复级别短语）与 `analysisEngineVersion`，前端不再硬编码。
- **CLI 命令表**：每个子命令一个文件，统一用法输出与退出码（0 成功 / 2 用法错误 / 3 计划被拒 / 4 自检失败），README 列出。
- **4.0 移除兼容面**（待你确认，见 D2、D3）：`playbook` 子命令、`/api/playbooks*`、`src/playbook.js`；`aggressive` 级别。`apiVersion` 2 → 3。
- **启动前检查**（已在 Phase 1 随 `require(esm)` 依赖一起落地）：`util.js` 开头检查 Node ≥ 22.12，否则抛出中文原因；它是服务、CLI、测试与回放脚本最先加载的内部模块，一处覆盖全部入口。服务起不来时 `start.ps1` 会把 stderr 尾部显示在错误弹窗里。
- **配置校验**：`core/config.js` 对 20 个顶层键做类型与必填检查，未知键给出警告；手写约百行校验，不引依赖。

### 4.8 共享层（`web/shared/`）

Phase 1 已落地，实际模块如下（与初稿的出入在「说明」列）：

| 模块 | 内容 | 取代 | 说明 |
|---|---|---|---|
| `sections.js` | 七个区块的 id、标题与顺序 | `scan.js PHASES` 标题、`analysis.SECTION_IDS/TITLES` | 初稿未列；动作元数据表校验 `refresh` 也要用它 |
| `format.js` | `formatBytes`（自动单位）、`formatGiB/formatMiB`（固定单位）、`formatNumber/Int/Pct/Duration` | A3 的 9 处实现 | 初稿写「一套进位规则」。实测测试里有 70 多处断言写死固定单位文案，分析层结论句与报告 GiB 列也刻意用固定单位便于横向比较，所以改为「每种写法一个实现」：自动单位一个、固定单位一个。本地时间仍留在界面（只有界面用） |
| `measure.js` | `measureState`（已知/下界/未知/不存在/未采集）与 `measureText(m, 写法)` | `analysis.measureState` 与前端 `measureView` | 判定与写法分离，分析层用固定 GiB、界面用自动单位，判定只有一份 |
| `labels.js` | 严重度、风险、**按语境分表**的状态词（区块/Agent/任务/修复逐项）、修复级别、计划任务状态、安装来源、构建目录类型 | A4 的标签表、采集层与分析层两套安装来源名 | 初稿漏了「同一状态值在不同语境含义不同」：前端原来一张表混用，区块完成显示成了 Agent 语境的「正常」 |
| `phrases.js` | 提权采集、修复级别的固定确认短语，`rollbackPhrase` | `scan.js`、`autofix.js`、`actions/index.js` 与前端的副本 | 回滚短语的拼法原来前后端各写一遍 |
| `metrics.js` | 趋势指标表（含 `upIsBad`、`panel`） | `history.js ROWS` 与前端 `TREND_ROWS` | 初稿放在 A8 由 `/api/history` 下发；改为共享模块，接口不变 |
| `copy.js` | 只收逐字复用的两句（同盘分区不算备份、缓存不是备份） | — | 初稿设想收齐边界声明。实测其余说法都嵌在不同句子里、随语境变化，硬抽成常量就是 3.2 节否决的全模板化，所以只收整句原样复用的 |

后端对确认短语的校验逻辑不变，只是短语的「字面」从同一处取。共享模块零依赖、无顶层 `await`，前端 `app.js` 改为 `<script type="module">` 直接 `import`。

### 4.9 前端架构

**Design Read**：Windows 本机运维工作台，数据密集、以「看结论 → 做决定 → 核对证据 → 留痕」为主线；沿用 3.5 已定的暖纸/暖炭黑双主题、单一赭红信号色、等宽读数与编号模块带，这一轮**只做结构，不改视觉语言**。

- **模块化**：按 4.2 的 `web/js/` 结构拆成原生 ES 模块，`index.html` 改为 `<script type="module" src="js/main.js">`。
- **状态**：单一 store（`state` + `update(patch)` + 下一帧合并重绘），`drawerBusy`、展开项、排序、滚动位置都进 store；整页按路由重绘的策略保留。
- **流程组件**：一个 `confirm` 组件（逐字输入、回车提交、过期提示、错误回显）供计划、回滚、一键修复、提权采集、永久删除共用；一个 `jobs` 跟踪器（已存在，迁入模块）。
- **数据来源**：动作的动词、是否快捷执行、复扫阶段、可回滚、可永久删除全部取 `/api/actions`；趋势指标表取 `/api/history`；短语取 `/api/state`。
- **状态完整性**（对照界面改造审阅清单的缺口）：每个视图都要有加载骨架、空状态、错误状态三态；加一个「跳到正文」链接；`z-index` 收成令牌（目前 20/30/31/40 散写）；长任务期间按钮禁用并说明原因。
- **信息架构**（见 D5）：默认保留 3.5 的 11 个编号模块，但在模块带上做视觉分组「01 总览 · 02 建议 ｜ 03–09 明细 ｜ 10 记录 · 11 报告」，路由与快捷入口不变；更激进的「5 个入口 + 明细二级标签」作为可选项。

### 4.10 契约与文档

- **契约形状测试**：`tests/contract.test.js` 用约百行手写的形状校验，检查对外边界对象——Scan 外壳、Section、Analysis、Plan、ExecutionRecord、FixResult——在 fixture 与黄金回放产物上满足 `CONTRACT.md` 声明的字段与类型。采集器 `data` 内部细节不在此列（成本高、收益低）。
- **新增 `docs/ARCHITECTURE.md`**：四条不变量、分层图、依赖规则、威胁模型（含 2.4 所述 token 的已知限制）、「新增一个采集器 / 动作 / 发现 / 目标要改哪些文件」的清单。
- **文档归位**：`upgrade-3.0.md`、`MOLE-3.3.md`、`MOLE-3.4-repair.md`、`source-report-2026-10-15.md` 移到 `docs/history/`；`WORKFLOW.md` 与 `PLAYBOOK.md` 去掉与 README 重复的段落；README 只留用法、安全边界和链接。
- **`package.json`**（不含任何依赖）：`private`、`version`（唯一版本号来源，`util.TOOL_VERSION` 改为读它）、`engines.node >=22.12`、`scripts.test/smoke/golden`。

---

## 5. 分阶段实施路线

每个阶段都满足：可单独提交；`node --test "tests/*.test.js"` 全绿且用例数不少于基线（为移除的兼容功能删除的测试需注明）；`node --check` 全部 JS；`git diff --check` 干净；结构阶段黄金回放零差异。规模用 S/M/L 表示相对工作量。

### Phase 0 基线冻结（S）

- 决定 3.5 未提交改动的去留（见 D1，建议独立提交为 3.5.0）。
- 新增 `scripts/golden-replay.js`（6.1 节）并对最近 3 次真实巡检 + 两个 fixture（`scan.sample.json`、`scan.v1.sample.json`）生成基线快照到 `.tmp/golden/out/baseline/`。
- 新增 `tests/architecture.test.js`，以**棘轮模式**运行：现有违规登记在已知清单里（注明由哪个阶段消除），测试断言「实际违规 ⊆ 已知清单」——不许新增，已消除的必须从清单删掉。Phase 0 实测已知违规 6 条：`collectors/space.js → actions/guard.js`、`collectors/space.js → actions/_measure.js`、`analysis.js → history.js`、`analysis.js → util.js`（整体引入带 I/O 的底座）、`analysis.js → rules/knownItems.js`（它只为一个纯函数 `U.norm` 引入整个 `util.js`，使分析层间接带上 I/O）、`actions/index.js → scan.js`（向上读存储），全部由 Phase 2 消除，届时清单必须为空。
- 加 `package.json`（无依赖）。
- **验收**：289/289；黄金基线生成成功；架构测试输出与本文 2.3-B 一致。

### Phase 1 单一事实源（M）——收益最大，先做

- 建 `web/shared/{format,measure,labels,copy,phrases}.js`；后端 `analysis/report/history/actions/_util` 与前端逐一改用。
- 动作 def 补齐 `affects/autofix/traits/ui/purgeable`，在 `actions/catalog.js` 上建立注册表接口与加载时自检；删除 A1 列出的全部副本；`/api/actions`、`/api/state`、`/api/history` 增加相应字段。
- 合并 A8 的小副本（`SAFE_ARG`、预演清单清洗、可回滚状态、趋势指标表）。
- **预期可见变化**（需在 CHANGELOG 列明）：报告/界面/CLI 的字节写法统一；`skipped` 等标签统一用词。
- **验收**：黄金回放差异只出现在登记过的格式与标签上；`tests/actions.test.js:189`、`tests/analysis.test.js:267` 这类「两份副本必须相等」的同步断言随副本一起删除，换成注册表自检的正反用例（缺确认短语、把 cleanup 声明成 safe、未知 `affects` 都必须让加载失败），用例总数不减。

### Phase 2 后端分层（M）

- `util.js` 拆到 `core/*`（`util.js` 暂留为 re-export）；`DIRS` 支持 `CM_DATA_DIR`。
- `history.js` 的 `ROWS/compare` 拆到 `rules/trend.js`，分析层改依赖纯模块。
- 新建 `probes/`：唯一的 `fswalk.js`（合并 `fsmeasure.measure` 与 `_measure.walk`，保留两者的全部选项与返回字段）、`occupancy.js`、`managers.js`；`guard.js` 只剩闸门；`collectors/space.js` 改依赖 `probes/`。
- 巡检存储函数从 `scan.js` 迁到 `src/runs.js`（`scan.js` 过渡期 re-export）。
- 20 段内嵌 PowerShell 抽到 `src/ps/*.ps1`，读入后仍经 `util.pwsh()` 原样执行（前导设置、编码与超长转 `-File` 的逻辑都不变）；新增测试用一次 `pwsh` 调用 `[System.Management.Automation.Language.Parser]::ParseFile` 检查全部脚本语法。
- 巡检存储迁到 `src/runs.js` 后，`actions/index.js` 改依赖它；分析层只引用纯模块。
- 架构测试的已知违规清单清空。
- **验收**：黄金回放零差异；两个遍历器合并的等价性由现有 `collectors-gitspace`/`actions` 测试加一组新对照用例覆盖（同一临时目录树上新旧实现逐字段相等，合并完成后删除旧实现）。

### Phase 3 拆分巨石（L，但纯移动）

- `actions/catalog.js` 的 28 个动作按族迁到 `actions/defs/*.js`，`catalog.js` 只剩注册表；私有辅助函数随族迁移，跨族共用的进 `actions/_util.js`。
- `analysis.js` → `analysis/`（facts、findings、cleanup、suggestions、summary、trend，单文件尽量 ≤ 300 行）。
- `report.js` → `report/`（九章各一个文件，`handoff.js`，原 `actions/_render.js` 的保护清单并入 `protectList.js`）。
- `collectors/processes.js` → `processes/{sampling,startup,index}.js`。
- **约束**：本阶段**禁止**任何语义修改，哪怕看到 bug 也只记下来，留到 Phase 4。
- **验收**：黄金回放零差异；全部测试不改断言（只允许改 `require` 路径）。

### Phase 4 语义收敛（M）

- 可用性单一判定（4.4）：先影子比对、逐条确认不一致，再切换。
- 统一目标目录（4.5）：`rules/targets.js` 落地，`config.spaceTargets` 迁为本机追加项，`cli.js rules` 改为视图。
- 计划存储单一语义（4.6）、巡检 ID 冲突处理、配置校验、`analysis.engineVersion`。
- 处理 Phase 3 期间记下的问题。
- **验收**：黄金回放差异逐条登记并解释；新增用例覆盖：服务重启后在有效期内执行计划、同秒两次巡检、拼错配置键的报错。

### Phase 5 前端模块化（L）

- 按 4.9 拆模块、建 store 与 `confirm` 组件，`styles.css` 拆成 4 个文件（选择器与视觉不变）。
- 补齐三态、跳到正文、z-index 令牌。
- 新增前端纯函数测试（`node --test` 直接 `import web/js/core/*.js`、`web/shared/*.js`）。
- 新增 `scripts/smoke-ui.js`（6.3 节）。
- 可选：模块带视觉分组（D5）。
- **验收**：smoke-ui 在 11 个路由与 5 类抽屉上 0 个 console 错误/异常；亮、暗、760 px 小屏截图与 3.5 基线目视一致；纯函数测试通过。

### Phase 6 接口收口，发布 4.0（M）

- 路由表、任务运行器、`src/input.js`、CLI 命令表与退出码。
- 按 D2/D3 的决定移除兼容面，`apiVersion` → 3；删除 `util.js` 过渡层。
- 文档：`ARCHITECTURE.md`、`docs/history/` 归位、README/WORKFLOW/PLAYBOOK 去重、`CONTRACT.md` 与契约形状测试对齐；CHANGELOG 4.0.0。
- 同步 `.claude/workflows/pc-audit.js`、`pc-optimize.js` 与 `pc-audit`/`pc-optimize` 技能里引用的命令与 JSON 字段（若有变化）。
- **验收**：全量测试 + 黄金回放 + smoke-ui；`pc-optimize` 以 `dryRun: true` 跑通一次预演（只读）。

### 依赖与并行

```
Phase 0 → Phase 1 → Phase 2 → Phase 3 → Phase 4 → Phase 6
                 └──────→ Phase 5（只动 web/，可与 2–4 并行）──┘
```

Phase 5 依赖 Phase 1 的 `web/shared` 与 API 新字段；之后它只改 `web/`，与 Phase 2–4（只改 `src/`）文件不重叠，技术上可以并行。按 D6 决定**串行执行**：Phase 5 排在 Phase 4 之后。

---

## 6. 验证策略

### 6.1 黄金回放（结构阶段的主安全网）

`scripts/golden-replay.js`（`freeze` 冻结输入 → `run <标签>` 重算 → `diff <A> <B>`；日常用 `check`，即重算到 `current` 再与 `baseline` 比较）：把选定巡检的 `scan.json`、配置、历史与时刻复制到 `.tmp/golden/inputs/`，此后在**固定的配置快照、历史快照与时钟**下重新运行：

- `analyze(scan, config, historyTail)`；
- `report.renderMarkdown`、`report.renderHandoff`、保护清单渲染；
- `autofix.select(level, analysis, defsMap, scan)`（safe 与 standard）；
- `/api/actions` 的可用性结果（`listActions(scan, config)`）。

把 `generatedAt` 等易变字段归一后写盘，和基线逐字节 `diff`。全部是纯计算，不改动本机，不需要重新巡检。三点前提：趋势发现用的历史尾部（`historyTail`）取冻结快照中早于该巡检的行（模拟当时的调用），而不是现在的 `history.jsonl`；时钟固定为冻结时刻，超龄、天数、`generatedAt` 都不随日期漂移；在同一台机器上运行（可用性与保护判断会读用户目录等环境变量）。`scan.json` 复制进输入目录，所以 `runs/` 轮换删掉旧巡检也不影响基线。这是让「拆分 2000 行文件」变得可证明安全的关键。

### 6.2 架构测试

`tests/architecture.test.js` 静态解析 `src/**/*.js`、`web/**/*.js` 的 `require/import`，按 4.1 的规则断言。新增模块放错层会立刻失败。

### 6.3 界面冒烟（零依赖）

`scripts/smoke-ui.js`：用 `CM_DATA_DIR`（Phase 2 引入）指向 fixture 数据目录启动服务到随机端口；以 `--headless --remote-debugging-port` 启动系统 Edge；用 Node 内置 `WebSocket` 走 CDP 依次打开 11 个路由，打开计划抽屉（只对 `export.*` 这类非变更动作生成计划，**从不执行**）、回滚抽屉（fixture 执行记录）、一键修复预演抽屉的渲染态，收集 console 错误与未捕获异常并截图。不进默认 `node --test`（依赖 Edge），作为 `npm run smoke`。

### 6.4 既有测试

保持全部 289 个用例；结构阶段只允许改 `require` 路径，不允许改断言。

---

## 7. 风险与回退

| 编号 | 风险 | 缓解 |
|---|---|---|
| R1 | 重构触及安全关键代码（闸门、隔离、进程结束、锁） | 这些文件在 Phase 2/3 只移动不改写；语义修改集中在 Phase 4，单独提交、单独审阅；每阶段黄金回放 + 全量测试；任何阶段可 `git revert` 整段回退 |
| R2 | `require(esm)` 依赖 Node ≥ 22.12；`start.ps1` 用的是 PATH 上的 `node` | 已缓解（Phase 1）：`util.js` 开头版本检查并给出中文原因（伪造 22.11 已验证会触发）；`package.json` 声明 `engines`；本机为 24.20.0 |
| R3 | 统一目标目录导致 `configHash` 变化 | 下一次巡检完整重测一次（约 9–10 分钟），CHANGELOG 写明；不影响历史数据读取 |
| R4 | 格式与标签统一改变报告措辞，交接给其他 Agent 的文本略有变化 | 只改写法不改事实；CHANGELOG 列出对照 |
| R5 | 移除 `playbook`/`aggressive` 影响外部脚本 | 仓库内工作流已不使用；移除前全仓 `grep`；若你另有脚本依赖，改为保留到 4.1 |
| R6 | 前端重组后低频流程（回滚、永久删除、提权采集）回归 | smoke-ui 覆盖这些抽屉的渲染；`confirm` 组件有纯函数测试；执行类流程仍由服务端全链把关 |
| R7 | 两个遍历器合并后口径漂移（I3） | 合并前写对照用例，新旧实现在同一目录树上逐字段相等后才删旧实现 |

---

## 8. 明确不做

- 不重写动作安全链，不放宽任何闸门、确认或硬规则。
- 不引入框架、打包器、TypeScript 工具链或任何第三方依赖。
- 不换存储（JSON 文件照旧），不做数据库。
- 不改 `scan.json` schema（保持 2，只做只增字段）；不迁移历史 `runs/`。
- 不做 SSE/WebSocket 推送；不做国际化；不做多机/远程模式。
- 不在本轮扩展新的修复能力（3.4 存档里列的 Delivery Optimization、系统维护等仍按原台账，等 4.0 落地后再做——统一目标目录正好为它们铺路）。
- 不改 3.5 的视觉语言。

---

## 9. 决定记录（2026-10-18 已确认）

| 编号 | 问题 | 决定 | 理由 |
|---|---|---|---|
| D1 | 3.5 前端重设计是否先独立提交为重构基线？ | **已提交**为 `7e964cd`（3.5.0） | 重构 diff 不与视觉改动混在一起 |
| D2 | 移除 `aggressive` 修复级别？ | **4.0 移除**（Phase 6） | 它把「动作风险等级」和「建议是否推荐」两个维度混成一个级别；工作流已不开放，界面第三张卡片只增加误用面 |
| D3 | 移除 `playbook` 兼容入口（CLI 与 `/api/playbooks*`）？ | **4.0 移除**（Phase 6） | 界面与工作流都不用它，3.0 起只是转发 |
| D4 | `report.md`（约 88 KB）是否分层为「摘要报告 + 证据附录」？ | **暂缓**，4.0 之后单独评估 | 它改变产物形态，影响 `pc-audit` 与交接习惯，不该混进结构重构 |
| D5 | 导航：保留 11 个模块还是收敛为 5 个入口？ | **只做视觉分组，不改路由**（Phase 5） | 若用了一段时间发现很少直达明细页，再收敛 |
| D6 | Phase 5 是否与 Phase 2–4 并行？ | **串行** | 审阅更轻；Phase 5 排在 Phase 4 之后 |

按 D6，第 5 节的执行顺序为 Phase 0 → 1 → 2 → 3 → 4 → 5 → 6。

---

## 10. 进度

### Phase 0 基线冻结（2026-10-18 完成）

| 项 | 结果 |
|---|---|
| 3.5.0 独立提交 | `7e964cd feat: 3.5 前端重设计——机检工作台` |
| `package.json` | 新增，无任何依赖、不设 `type`（`.js` 仍按 CommonJS）；`engines.node >=22.12`；`npm test`、`npm run golden`。`util.TOOL_VERSION` 改为读取它，代码里版本号只剩一处来源 |
| 黄金回放 | `scripts/golden-replay.js`；输入冻结于 `7e964cd`、时刻 `2026-10-18T15:41:48.347Z`：`run-20261018-223602`、`run-20261018-214612`、`run-20261018-213937`、`fixture-sample`、`fixture-v1`；每个输入产出 `analysis.json`、`report.md`、`handoff.md`、`protect-list.md`、`actions.json`、`fix-select-safe/standard.json`，另有共享的 `policy.json`、`pane-checklist.md`，共 37 个文件，无出错项 |
| 回放可信度 | 连续两次重算逐字节一致；产物中的 `generatedAt` 全部等于冻结时刻；回放出的 `run-20261018-223602/report.md` 与该次巡检当时落盘的 88 KB `report.md` 只差 2 行，分别对应巡检之后的 3.5 措辞调整与 3.4 新增的 AI 旧版本隔离说明 |
| 架构测试 | `tests/architecture.test.js` 棘轮模式，4 个用例；已知违规 6 条（见 Phase 0 说明）；变异检查：临时加入 `collectors → actions` 的依赖与一个未归层文件，三项断言均按预期失败并点名对象，临时文件已删除 |
| 测试总数 | 289 → 293（新增 4 个架构用例） |

### Phase 1 单一事实源（2026-10-19 完成）

| 项 | 结果 |
|---|---|
| 动作元数据 | 新增 `src/rules/actionMeta.js`（28 行）；注册表配对自检；删除 A1 的全部副本（见 4.3 节「已删除」）；`/api/actions` 增加 `ui`、`refresh` |
| 共享层 | 新增 `web/shared/` 7 个模块与 `web/package.json`（`type: module`）；后端 `analysis/report/history/autofix/scan/actions/_agents-lib` 与前端改用；`app.js` 改为 ES 模块 |
| 小副本 | `SAFE_ARG` 合一；预演清单清洗收进 `src/input.js`（服务端两份、CLI 一份）；可回滚判断收成 `rollbackBlocker`，`/api/executions` 每条附 `canRollback` |
| 测试 | 293 → 306：新增 `tests/action-meta.test.js`（5 例，含注册表与元数据表的反例）、`tests/shared.test.js`（8 例，含「前端导入名必须存在」）；两条「两份副本必须相等」的同步断言随副本删除，改为单一来源断言；`autofix` 的篡改用例改为篡改 `def.autofix`；`collectors-agents` 一条断言随安装来源标签统一而更新 |
| 变异检查 | 把前端一个导入名改错，测试点名报错；恢复后忽略行尾逐字一致 |
| 黄金回放 | 与 Phase 0 基线相比 14/37 个文件有差异，全部属于登记类别（逐行归一化核对：39 行文本变化 + 5 个 `actions.json` 只新增 `ui/refresh`，无法解释的 0 行）：报告/交接里自动单位处统一为共享写法（如 `0.99 GiB` → `1,015.81 MiB`、`0.00 MiB` → `0 B`）；区块状态「已跳过」→「未运行」；「影响离线使用及恢复速度」→「与」。分析层输出逐字节不变 |
| 界面验证 | 预览服务 + 内置浏览器：11 个路由全部渲染、控制台 0 错误、服务端 0 错误；6 个共享模块在 CSP `'self'` 下以 200 加载；区块状态显示「完成」、Agent 状态「正常」；执行记录页「回滚」按钮与后端 `canRollback` 逐条一致（3 条）；建议页按钮动词来自元数据 |
| 新基线 | 原基线改名为 `baseline-p0` 保留；以 Phase 1 结果重新生成 `baseline`，Phase 2 起要求与之逐字节一致 |

过程记录：这个 shell 环境里 heredoc 会吞掉反斜杠，`sed -i` 会把 CRLF 文件改成 LF，`grep -c $'\r$'` 统计行尾不可靠。含反斜杠的修改改用编辑工具或写成脚本文件；行尾核对用逐字节计数。仓库 `core.autocrlf=true`，提交内容不受工作区行尾影响；逐字节核对，本阶段改动与新增的文件里没有混合换行（被 `sed -i` 改成 LF 的 `web/app.js` 与出现混合的 `tests/autofix.test.js` 已统一回 CRLF，其余文件保持各自原有行尾）。

### Phase 2 后端分层（2026-10-19 完成）

| 项 | 结果 |
|---|---|
| `util.js` | 拆成 `src/core/{config,proc,pwsh,git,fs,ps,paths,units,text,ids,time,context}.js`；`util.js` 只剩 re-export（Phase 6 删除）。`DIRS` 支持 `CM_DATA_DIR` 覆盖 `runs/logs/reports/.tmp`（实测生效） |
| 趋势与存储 | `rules/trend.js` 承接指标表与 `compare/previousOf`；`runs.js` 承接巡检存储，`scan.js` re-export；`actions/index.js` 改依赖 `runs.js` |
| 探针 | 新增 `probes/fswalk.js`（合并两个遍历器）、`probes/occupancy.js`、`probes/managers.js`；`actions/guard.js` 只剩闸门；删除 `collectors/fsmeasure.js` 与 `actions/_measure.js` |
| 分析层纯度 | `analysis.js` 只引用 `core/{units,paths,time,ids}` 与 `rules/trend`；`rules/knownItems.js` 改引用 `core/paths` |
| PowerShell | 20 段抽到 `src/ps/*.ps1`，`core/ps.js` 读取（带缓存）；4 段带参脚本用 `{{NAME}}` 占位符，替换后正文与拆分前逐字符一致（归一换行后核对）；另 2 条单行动态命令保留在 JS |
| 架构棘轮 | 6 条已知违规全部消除，`KNOWN` 清空；`ps/` 无 `.js`，无需新增分层登记 |
| 测试 | 306 → 309：新增 `tests/ps-scripts.test.js`（3 例）。全量 309/309 通过 |
| 黄金回放 | `npm run golden -- check`：37 个文件与 Phase 1 基线逐字节一致 |
| 等价性对照 | 新旧遍历器：`measure` 5 组选项 × 3 类目标、`walk` 2 组选项 × 3 类目标逐字段一致（忽略 `ms`）；`samples` 集合相同、顺序随遍历顺序；`walk` 的 0ms 预算从「同毫秒竞态」变为确定性下界 |
| 真实采集冒烟 | `node src/dev/run-collector.js system`（2.6s，0 错误，CPU 型号正确）、`processes`（6.7s，0 错误，277 进程 / 25 计划任务） |

过程记录：抽取 PowerShell 时踩到两类坑——（1）模板字面量里 PowerShell 用反引号转义，按「反引号 + 分号」找结尾会截断正文；（2）`String.raw` 后的 `${...}` 内可能再嵌模板。最终改用能识别 `\` 转义与 `${}` 嵌套的扫描器，并把 `.ps1` 与 `HEAD` 原文归一换行后逐字符核对。两次误改的源文件已用 `git checkout -- <file>` 回滚，只涉及本阶段自己引入的改动。

下一步：Phase 3 拆分巨石（`actions/catalog.js`、`analysis.js`、`report.js`、`collectors/processes.js`），纯移动、不改语义，黄金回放必须零差异。

### Phase 3 拆分巨石（进行中，2026-10-19）

| 项 | 结果 |
|---|---|
| `report.js` | 1202 行 → `report/{index,util,handoff}.js` + `chapters/` 9 章；`require('./report')` 仍解析到目录 index |
| `analysis.js` | 1897 行 → `analysis/{index,constants,lib,facts,cleanup,suggestions,summary,trend,pure}.js` + `findings/` 4 组；新增 `pure.js` 统一提供纯函数（拆分后各子模块曾缺 `U`，已由全量测试暴露并修复） |
| `knownFolders` | 从 `pathguard`（带 I/O）抽到 `rules/knownFolders.js`，分析层引用它不再被判为规则 3 违规 |
| `collectors/processes.js` | 614 行 → `processes/{index,constants,redact,startup-meta,sampling,startup}.js` |
| `actions/catalog.js` | **未拆**（2056 行）：28 个 def 与共享辅助函数交错，直接按族搬会形成 catalog↔defs 循环依赖；需要先把 `def()` 注册表与辅助函数抽成注入上下文（`defs/*.js` 导出 `R => {…}`，catalog 末尾按原顺序调用），才能保证 `DEFS` 顺序与 `/api/actions` 输出不变 |
| 验证 | 每拆分一处都跑：`node --test` 309/309、`npm run golden -- check` 37 文件逐字节一致；三次提交分别为 `247f2a1`、`b559d63` |

拆分方法（可复用）：按行范围切分 + 自动推导跨模块引用；切片工具只在本机 `.tmp/` 里，产物进仓库。两处踩坑记录：（1）子模块缺 `U` 时 `node --test` 与 `node -e` 表现不同（前者 21 条发现、后者 26 条），根因是异常被分析层按区块吞掉——**不要只用手工脚本验证分析层**；（2）`const { a } = AN` 这类解构声明也算模块提供的名字，切分工具必须识别，否则被搬走的章节会拿到 undefined。



### Phase 4 语义收敛（2026-10-19 完成）

| 项 | 结果 |
|---|---|
| 可用性只判一次（4.4） | `analyze(scan, config, history, availability)`；`scan.js` 注入 `actions.checkAvailable`；建议里的 `available/reason` 由注册表覆盖。影子比对：`scan.sample` 26 个动作、`scan.v1.sample` 16 个动作，差异 0 |
| 启动类口径收紧 | 巡检缺少安装状态（旧 schema/区块未采集）时不再乐观放行，改为「拿不准就拒绝」；这是本轮唯一的行为变化，已登记进黄金基线 |
| 计划存储（4.6） | `loadPlan` 落盘为准、内存缓存；重启后可用，短语按 def 重算；`dropPlan` 同时删内存与盘上文件（过期/一次消费/现场漂移三处） |
| 巡检编号 | `allocateScanId`：撞已有目录或同秒重复时等到下一秒，格式不变 |
| 配置校验（4.7） | `configIssues()`：20 个顶层键的类型/必填/空数组/拼写；`loadConfig()` 坏配置直接抛中文原因，未知键只警告一次 |
| engineVersion | 分析结果新增，只增不改；黄金基线按登记项更新（3.5.0 → 4.0.0） |
| 统一目标表（4.5） | `rules/targets.js`：measure（spaceTargets）/assess（cleanRules）/aiRole/actionId 合成一张表；`TARGET_ACTION` 迁到这里；`tests/targets.test.js` 检查两侧不漂移 |
| 未做 | 空间采集与清理评估仍各自读原模块（表是统一视图，不是唯一数据源）。真要「只读一张表」需要把 cleanRules 的 root/pattern 展开逻辑并进采集，属于下一轮 |

### Phase 5 前端模块化（2026-10-19 完成，含登记缺口）

| 项 | 结果 |
|---|---|
| 视图模块化 | `web/app.js` 2008 行 → `web/js/main.js` 1212 行 + `web/js/views/` 11 个工厂（视图间无互相调用，依赖经 ctx 注入，正文未改） |
| 入口 | `index.html` → `js/main.js`；`tests/shared.test.js` 改为扫描全部前端模块 |
| 样式 | `styles.css` 1024 行 → `styles/{tokens,layout,content,overlays}.css`，入口只剩 `@import` |
| 冒烟 | 新增 `scripts/smoke-ui.js`（零依赖）：本地服务 + Edge headless + CDP（Node 内置 WebSocket），11 路由检查 console/异常/渲染失败；首轮即抓到视图实例化早于 `VIEWS` 的 TDZ |
| 未做 | `store` 与 `confirm` 组件仍在 `main.js`；`main.js` 仍有 1212 行；未做视觉分组的模块带（D5 可选项） |

### Phase 6 接口收口（2026-10-19 完成，含登记缺口）

| 项 | 结果 |
|---|---|
| 移除 `aggressive`（D2） | `LEVELS = off|safe|standard`；`admits` 去掉例外；共享标签/短语、界面 chip、测试同步 |
| 移除 `playbook`（D3） | 删除 `src/playbook.js`、CLI 分支、`/api/playbooks*`、`tests/playbook.test.js`；CLI 给出替代提示并以 2 退出；`PLAYBOOK.md` 归档到 `docs/history/PLAYBOOK-3.x.md` |
| 契约版本 | `apiVersion` 3、`version` 4.0.0 |
| 文档 | 新增 `docs/ARCHITECTURE.md` 与 `tests/contract.test.js`（Scan/Section/Analysis/Action/Plan 的形状）；`upgrade-3.0/MOLE-3.3/MOLE-3.4/source-report` 移入 `docs/history/`；`CONTRACT/README/WORKFLOW` 去掉已删兼容面 |
| 验证 | 318/318（含 4 例契约形状测试）；黄金 37 文件一致；`npm run smoke` 连跑 3 次 0 错误 |
| 未做 | `http/routes.js` 路由表、`http/jobs.js` 任务运行器、`commands/*.js` CLI 命令表——`server.js` 与 `cli.js` 仍是分支式实现。这三项是纯结构调整，留作 4.1 的第一批 |

## 附录 A：问题 → 阶段对照

| 问题 | 阶段 |
|---|---|
| A1 动作元数据副本 | Phase 1 |
| A2 可用性两次判断 | Phase 4（影子比对后切换） |
| A3 格式化 9 处 / A4 标签不一致 / A7 文案散落 / A8 小副本 | Phase 1 |
| A5 三套目标目录 | Phase 4 |
| A6 两个遍历器 | Phase 2 |
| B 分层倒置（采集→动作、分析→带 I/O 的 history）、guard/scan/util 职责混杂 | Phase 2 |
| B 分析结果无引擎版本 | Phase 4 |
| C 巨石文件 | Phase 3 |
| D 前端单文件、确认框 4 份、硬编码后端知识 | Phase 1（数据来源）+ Phase 5（结构） |
| E 路由链、修复处理器重复、`/api/state` 缺短语 | Phase 6 |
| E 计划存储双语义、巡检 ID 冲突、配置不校验 | Phase 4 |
| E 兼容面 | Phase 6（按 D2/D3） |
| F `package.json`、内嵌 PowerShell | Phase 0 / Phase 2 |
| F 契约无校验、文档混杂、缺架构文档 | Phase 6 |

## 附录 B：新增一个动作，前后对比

**现在**：写 def（`catalog.js`）→ `analysis.js ACTION_RISK` 加一行 →（若对应空间目标）`TARGET_ACTION` 加一行 → `autofix.js POLICY` 加一行 → `rules/skipReasons.js` TRAITS 视情况加 → 前端 `QUICK`/`RESCAN_HINT`/`actionButtonLabel` 视前缀改 →（若可永久删除）`PURGEABLE` 与前端兜底清单各加一处 → 依赖同步测试发现遗漏。

**Phase 1 之后**：在 `src/rules/actionMeta.js` 加一行元数据（类型、风险、清理级、`ui`、`refresh`、`traits`、`autofix`、`purgeable`）+ 在动作目录写行为定义（Phase 3 后是 `actions/defs/<族>.js`）→ 注册表加载时配对自检 → 分析层建议里引用 `actionId`。其余全部推导，漏写任何一边服务都起不来。
