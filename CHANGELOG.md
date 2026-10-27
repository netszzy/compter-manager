# 变更记录

## 5.2.1（2026-10-27）

**全量审阅修复**：修掉 11 项高优先级与 12 项中优先级问题，核心是两条不变量——**用户确认的对象必须与实际操作的对象一致**，以及**失败/并发时不能覆盖数据、不能把未知报成成功**。不新增功能入口。

- 确认绑定：一键修复的预演清单必须携带 `planFingerprint`，复扫后目标集合变化（例如旧版本 A 之外又发现 B）时该项拒绝执行；CLI `do <动作>` 不再直接执行，改为 `do --plan <计划ID> --confirm <短语>` 执行已展示的计划。窗口、dry-run 的 `next` 命令已自动带上指纹。
- 信任链：agents 的 `--version` 只执行落在已知安装基内的入口，且整条转发链逐跳校验；不可信目录里的包装器不再因为「目标在可信目录」而放行——改为直接执行可信目标、跳过包装器。`root\wmi` 显示器 `Active` 不再被当作电源状态/在场依据。
- 提权：不再把可被替换的临时脚本交给 UAC；提权进程自己按哈希重新读取仓库脚本，校验后用同一份内存字节执行（失配退出 91）。
- 执行锁：新增 `src/core/lockfile.js`，用「按代际命名的 wx 接管票」串行化陈旧锁接管，消除两个进程同时接管、互相删掉新锁的窗口；actions / 台账 / 历史追加共用。
- 隔离/回滚：Windows 上改用原子不覆盖移动（目录走 .NET `Directory.Move`，文件用硬链接占名）；隔离记录带对象指纹，回滚按身份核验，不再把「原位置已有别的对象」当成已恢复；永久删除中途异常也返回已删除列表并写回源记录。
- 回滚绑定原 npm prefix：重装后重新读取实际全局前缀并记录，核对与 `npm uninstall` 都带 `--prefix`；没有记录就拒绝自动卸载。
- 采集完整性：git 发现被拒绝访问/截断时，仓库的「不再发现」与发现的增减都降级为未测量，台账不转 `resolved`；物理盘没有 `diskNumbers` 时盘号记未知、不猜盘符；电池剩余时间按分钟→秒换算；Codex 运行中版本从 Symbol 进程表读取；只读评估在下界且无内容时状态为 `unknown` 而不是 `empty`。
- 其它：磁盘迟滞按历史逐轮重放；`summary` CLI 修正 `(cmd, arg)` 签名；包管理器命令行读不到时返回未知并阻断清理；巡检编号用 `mkdir` 原子占号；工作流不再把预演数据拼进 shell（改 `--expect-b64`）；A/B 级下界不再相减成确定变化，「新增至少 N」改为「N 个条目无法归类」。

**契约变化**：`do <动作>` 只展示不执行；非 export 动作的 `--expect` 条目必须带 `planFingerprint`；`managerBusy` 可能返回 `busy:null`；评估状态新增 `unknown`；在场 `displayOn` 保持未知；旧隔离记录缺少指纹时模糊状态失败关闭。

**验证**：`node --test "tests/*.test.js"` **468/468 通过**（新增 20 条安全不变量回归）；`node --check` 205/205、PowerShell AST 22/22、JSON 4/4；`golden-replay check` 47 个文件逐字节一致；真实只读预演 `fix --level safe --dry-run` 输出带指纹的计划。未验证真实 UAC、GUI、SMB 与真实清理/回滚执行。详见 [本轮记录](docs/iteration-2026-10-27.md)。

---

## 5.2.0（2026-10-23）

**变化下钻**：把「自上次相比」从计数扩展到具体工作副本与空间目标。只读，不新增任何删除入口。

- `diff.json` 新增 `repos`：新增/不再发现的工作副本、新增变脏与变干净、分支/提交/上游领先落后/冲突/stash/Worktree 变化、状态未知；`counts` 同时给出 `discoveredDirty` 与 `removedDirty`。最多列 200 条，超出标 `truncated`。
- 新增 `spaceTargets`：逐目标的缓存/构建目标实际占用变化，最多 30 条；正数表示增长。只有双方都完整测量时才给差值，否则保持 `null` 并写 `limits`。
- 不可比区块、发现截断（`git.discovery.truncated`）或 `summary.unchecked>0` 时，新增/不再发现只按「至少」计数，不把漏发现写成仓库消失；状态未知的仓库不当作变干净。
- 摘要报告新增「新增变脏：…」清单（最多 5 条）；`handoff.json` 的 `diff` 新增 `repos` / `spaceTargets`（路径最多 50 条，空间目标最多 20 条）；CLI `diff` 输出同样的仓库与空间目标明细。
- 窗口：执行记录页新增「仓库变化」「空间目标变化」表；总览新增「新变脏仓库 / 变干净仓库」芯片、前 3 个空间目标变化，并链接到完整差异。差异字段只增不改，`diff.json` 仍为 schema 1。
- 补齐 5.1.1 交接记录 [docs/iteration-2026-10-23.md](docs/iteration-2026-10-23.md)；本版记录见 [docs/iteration-5.2-2026-10-23.md](docs/iteration-5.2-2026-10-23.md)。

**验证**：

- `node --test "tests/*.test.js"`：**432/432 通过，0 失败 0 跳过**
- `npm run smoke`：界面冒烟 11 路由 0 错误
- 用一对可比较的临时巡检验证「仓库变化 / 空间目标变化」在真实 Edge 中渲染
- `npm run golden -- check`：刷新本地基线后逐字节一致；5.1.1 的版本号/文案漂移已登记在前一条记录

---

## 5.1.1（2026-10-23）

- 修复 5.1 两项缓存动作的巡检结构与调用契约：统一读取 `scan.sections.*.data`，遵循 `plan(env, params)`、`execute(env, plan, io)`、`verify(env, plan, result)`，返回正式的 `ok/summary/checks` 字段。
- DO：完整现场清单与 FileId 纳入计划指纹，固定文件保留，收益上限使用 `FileSizeInCache`；非管理员、未知字段、清单不全均阻断，不自动提权。CIM 删除按类方法传入明确 `fileId` 与 `deletePinned=false`，校验返回码；删除前整体重查，核验按计划 ID 是否消失判断，不解析中文结果字符串、不把局部失败记成功。
- Cargo：补齐 Cargo / cargo-cache 只读检测、注册表缓存目标、动作映射与 Rust 忙碌检测；绑定可信 helper 与 `CARGO_HOME`，拒绝目标不一致、链接及未完成测量；逐项核验 `index/cache/src`，保留安装程序、Git 依赖、项目产物及根标记文件。
- 界面冒烟：台账期望值改为当前巡检的唯一发现集合，同时核对页面和落盘，不再写死 29；拒绝占用端口，使用本次 Edge 配置目录发布的随机调试端口，显式关闭测试浏览器并核对端口释放，避免 Edge 自重启后残留及串用上次测试实例。
- 新增动作端到端隔离测试及 PowerShell 提供程序打桩测试；不运行真实清理命令。验证明细、黄金回放的既有版本漂移与边界见 [本轮记录](docs/iteration-2026-10-23.md)。

## 5.1.0（2026-10-21）

**修复能力扩展**：

- 新增 `cache.do-clean`：清理 Delivery Optimization 缓存（调用 WMI Delete 方法删除传递优化文件，B 级、manual）
- 新增 `cache.cargo-clean`：清理 Cargo 注册表缓存（执行 `cargo cache --remove-dir registry`，B 级、manual，需安装 cargo-cache 子命令）
- 动作总数：29 → 31

**验证**：

- `node --test "tests/*.test.js"`：**377/377 通过，0 失败 0 跳过**
- `npm run golden -- check`：黄金回放已更新基线（新增两个清理动作）
- `npm run smoke`：界面冒烟 0 错误

---

## 5.0.0（2026-10-19）

**全量审阅修复**（在 5.0 功能基础上的边界加固）：

- 保护闸门：真实路径也必须是本地盘符路径；权限/IO 错误不再被当作「没有 .git」；无效 `.git` 标记只接受 Git 明确返回「不是仓库」，dubious ownership/权限失败一律拒绝。
- AI 版本：进程清单以内存 Symbol 传给 AI 采集，运行中版本强制保留；隔离旧版本时进程路径读不到按未定阻断。
- npm 缓存：`npm cache clean --force` 实际删除整个缓存根（含 `_npx`），计划、分级与保留项改为如实覆盖；`_npx` 与 `_cacache` 共用同一动作。
- 未知值：分析失败不写历史 0；差异/台账不把未测或分析失败当成「消失」；清理分级在空间未采集时合计为未知而不是 0；趋势空间变化不再二次换算。
- 存储与回滚：轮换在引用来源读失败时中止；执行记录/永久删除写失败时保留旁路文件；半途回滚可重试；计划文件校验过期时间并在占锁后重读。
- 采集边界：注册表 PATH 的 UNC 项不传给子进程；agents 不再继承 `NODE_OPTIONS`；增量复用拒绝无权限/类型变化的目标；构建目录未遍历完不当作「没有嵌套 .git」。
- 服务与界面：HTTP body 必须是 JSON 对象、畸形 URL 返回 404、`--port`/空闲参数校验、ping 仅 GET；前端增加请求超时与切换巡检竞态保护，固定基线真正参与差异，未知值不再画成 0。
- 报告：保护清单的 `dirty:null` 写「未知」；Markdown 行内代码去除换行；工程目录/构建目录未知大小与 `_npx` 说明统一。
- agents 包索引：npm/pnpm 全局目录下的包链接先解析真实路径，只有仍落在安装基内才读取 package.json；越界/UNC/无法确认的链接不跟随并记 limit。
- PowerShell 权限错误：启动项 Run 键、启动文件夹、卸载登记、命令解析、快捷方式引用、Docker 服务与目录查询改为区分关键错误与正常不存在，权限/IO 错误写入 errors/limits，不再静默变成空列表。
- 报告纯函数：`renderMarkdown/renderSummary/renderHandoff/renderHandoffJson` 省略 config 时使用空对象，不再自行读取磁盘配置；配置加载只留在 CLI/服务/编排层。
- 安装/卸载回滚：winget 安装后记录版本，npm 重装后记录版本；回滚前重新查询当前版本，版本不同（可能被用户升级）或无法核对时拒绝卸载/覆盖；重复安装回滚只允许在未安装时恢复原版本。

---

规划见 [docs/plan-5.0.md](docs/plan-5.0.md)，架构见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。5.0 同时做「治理台账」与「修复面扩展」；`scan.json` 仍为 schema 2，`apiVersion` 4，新增记录均为独立 schema 1。

**治理台账**

- 新增 `src/rules/findingKeys.js`、`src/governance/ledger.js`、`src/ledgerStore.js` 与 `state/`：发现状态 `new/known/planned/accepted/resolved/reopened`；下一次仍存在且未处理的 `new` 自动转 `known`；只有所属区块本次实测成功时消失才转 `resolved`，复用/跳过/部分完成只记「未重测」。
- 接受必须有原因与复核日期；高风险最远 30 天、中 90、低/提示 365；路径摘要或严重度变化置 `needsReview`，到期显示 `reviewDue`。页首始终显示已接受高风险计数，报告附录保留。
- 新增 `ledger list|init|set|reopen`、`GET/POST /api/ledger*` 与「治理队列」界面；首次运行可把当前发现初始化为已知。
- 新增不变量 I5：台账只影响呈现，不改变动作可用性、保护闸门、一键修复挑选、勿动清单或采集口径；有专门的安全不变性测试。
- 台账损坏时备份为 `ledger.corrupt-<stamp>.json` 后以空台账恢复；台账写失败不阻塞巡检。

**差异与基线**

- 新增 `src/governance/diff.js`：`diffScans(from,to)` 输出新增/消失/变化/未判定发现、卷可用空间、清理分级、Git/入口/AI/健康指标；不可比区块只进 `notMeasured`，不产生假消失。
- 每次持久化巡检写 `runs/<id>/diff.json`；新增 `diff [--from|--to|--baseline|--json]`、`GET /api/diff`。
- 新增 `state/baseline.json`、`baseline set|show|clear`、`GET/POST/DELETE /api/baseline`；基线只做对比参照，不是清理授权；`runs.referencedRunIds` 会保留基线巡检，轮换不删除。
- 总览新增「自上次相比」，执行记录页新增巡检差异与基线操作。

**报告分层与机器交接**

- `report.md` 收敛为 ≤20 KB 决策摘要；完整证据移到 `evidence.md`；新增 `handoff.json`（schema 1，字段只增不改，不嵌 HTML/凭据/命令行）。
- `renderSummary` / `renderEvidence` / `renderHandoffJson` 为纯函数；`export.report` 一次写四件套：`<id>-report.md`、`-evidence.md`、`-handoff.md`、`-handoff.json`。
- 报告页改为「报告摘要 / 证据附录 / 交接说明 / 交接 JSON」；新增 `GET /api/scans/:id/evidence.md` 与 `handoff.json`；CLI 增加 `evidence` 与 `handoff --json`。
- `pc-audit` 工作流增加台账与差异读取，明确区分新增/已知与 `notMeasured`。
- 界面冒烟新增真实交互：在临时数据目录点击「初始化台账」、输入确认短语并确认，断言页面出现 29 条已知。

**修复面扩展**

- 新增 `cache.go-clean`：Go 构建缓存（`%LOCALAPPDATA%\go-build`，B 级、manual）；计划用 `go env GOCACHE` 复核目录，执行 `go clean -cache`，不动 GOMODCACHE；缓存清理仍永远不进自动批次。
- 进程结束计划新增只读「为什么在这里」：父链、进程组、启动项/计划任务/服务匹配与保护原因；只使用巡检已有证据，不读取命令行。
- 空间采集新增传递优化只读枚举：`MSFT_DeliveryOptimizationFile` 的数量/合计/固定状态/前 50 条明细；不收集含签名参数的 SourceURL，查询失败记未知而不是 0；**5.0 不提供 DO 删除**。
- `devenv` 新增 Go 工具检测；`managerBusy` 支持 `go`；空间页新增 Go/DO 卡片，证据报告新增 DO 只读小节。

**结构与接口收尾**

- `server.js` 拆为 `src/http/{routes,jobs,static,security}.js`；`cli.js` 拆为 `src/commands/*` 命令表；`web/js/main.js` 抽出 `core/store.js` 与 `ui/confirm.js`。
- 新增 `state/` 数据目录（`CM_DATA_DIR` 可整体改道）与 `config.ledger`（复核期限、路径样本上限）。
- `apiVersion` 3 → 4；`scan.json` schema 仍为 2，新增字段只增不改。

**验证**

- `node --test "tests/*.test.js"`：**368/368 通过，0 失败 0 跳过**（新增台账/差异/基线/报告拆分/API/Go/DO/进程解释用例）。
- 黄金回放：5 个输入 × 47 个文件（新增 `evidence.md`、`handoff.json`，`report.md` 改为摘要），已登记并更新基线。
- 界面冒烟：`npm run smoke` 空数据与 `--with-data` 均 0 console 错误 / 异常；11 个路由有内容。
- 真机：连续两次巡检第二次 **0 新增 / 29 已知**；`diff.json` 正确把未重测区块标为 `notMeasured`；真实空间采集枚举 DO 15 个文件/5.47 GiB；Go 动作在夹具上完成计划/执行/核验。
- 明确留到 5.1：DO 删除、Windows Update/组件存储维护、AI 会话归档；本版不提供这些不可逆入口。

## 4.0.0（2026-10-19）

规划见 [docs/refactor-4.0-plan.md](docs/refactor-4.0-plan.md)，架构见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。已确认的决定：4.0 移除 `aggressive` 修复级别与 `playbook` 兼容入口，报告拆分暂缓，导航只做视觉分组，各阶段串行。

**Phase 5 前端模块化**

- `web/app.js`（2008 行）→ `web/js/main.js`（1212 行）+ `web/js/views/` 11 个视图工厂；视图之间不互相调用，依赖经 `ctx` 注入，视图正文未改。`index.html` 改为 `<script type="module" src="js/main.js">`。
- `web/styles.css`（1024 行）→ `styles/{tokens,layout,content,overlays}.css` 四个文件，`styles.css` 只剩 `@import`（顺序即层叠顺序）。
- 新增 `scripts/smoke-ui.js`（`npm run smoke`）：起本地服务 + Edge headless（CDP，Node 内置 WebSocket，零依赖），逐个访问 11 个路由，检查 console 错误/异常/渲染失败。首轮就抓到视图实例化早于 `VIEWS` 定义导致的 TDZ，已修。
- `tests/shared.test.js` 的前端导入检查改为扫描 `web/js/` 全部模块。
- 未做：`store` 与 `confirm` 组件仍未拆成独立模块（仍在 `main.js`）；视图抽出后 `main.js` 仍有 1212 行。

**Phase 6 接口收口**

- 移除 `aggressive` 修复级别（D2）：`LEVELS = off | safe | standard`，`admits()` 不再有 aggressive 例外，界面与共享标签/短语同步删除。
- 移除 `playbook` 兼容入口（D3）：删除 `src/playbook.js`、CLI 子命令分支、`/api/playbooks*` 与对应测试；`node src/cli.js playbook` 现在提示改用 `fix --level safe` 并以退出码 2 结束。
- `apiVersion` 2 → 3；版本号 4.0.0。
- 新增 `docs/ARCHITECTURE.md`（四条不变量、分层表、数据流、加东西的清单、威胁模型、验证手段）。
- 文档归位：`upgrade-3.0.md`、`MOLE-3.3.md`、`MOLE-3.4-repair.md`、`source-report-2026-10-15.md` 移到 `docs/history/`；`PLAYBOOK.md` 归档为 `docs/history/PLAYBOOK-3.x.md`；`CONTRACT.md`、`README.md`、`WORKFLOW.md` 同步移除 4.0 已删的兼容面。
- 未做：`http/routes.js` 路由表、`http/jobs.js` 任务运行器、`commands/*.js` CLI 命令表（`server.js` 与 `cli.js` 仍是分支式实现）。

**代码审阅修复（2026-10-19，open-code-review 委托模式）**

- 高：视图拆分漏注入两个标签表——`next.js` 的 `RISK_LABEL` 与 `processes.js` 的 `TASK_STATE_LABEL`。空数据下不触发，带真实巡检时整页渲染失败（被 `render()` 的 try/catch 折成错误提示）。已补齐 ctx 注入，并把「带数据冒烟」变成常规能力（`node scripts/smoke-ui.js --with-data`）。
- 中：`scripts/smoke-ui.js` 增加两项真实断言——首屏后清空导航噪声、用 body 背景色判断 CSS 是否生效（`@import` 的样式表不出现在 `document.styleSheets` 里，按表数量断言会误报）。
- 低：删除拆分后两处未使用的 require（`catalog.js`、`paneChecklist.js`）；`autofix.js` 的跳过理由仍提「激进级」，改为当前的两级说明；`dropPlan` 增加 16 位十六进制 id 校验（避免成为路径拼接入口）；`engineVersion` 的版本读取提到模块顶部。
- 审阅同时核对了四处巨石的完整性：按顶层名字集合比对拆分前后（catalog 93 个、report 80 个、analysis 98 个、processes 40 个），除 Phase 1 已删的 `ACTION_RISK` 等与脚本正文噪声外无丢失。

**全功能联调修复（2026-10-19）**

- 服务端：`POST /api/scans` 对未知阶段返回 400，不再静默过滤后退化成全量巡检；已结束的任务再次取消返回 400，不再追加取消日志。
- CLI：找不到巡检/执行记录、缺参数、非法 `--limit`、`--phases/--trigger/--level` 缺值时只给一行中文原因并以 2/1 退出，不再吐堆栈；只有一个可用实例的动作可省略 `--params`。
- 窗口：被取消的巡检在记录选择器、顶部元信息与建议页明确标记「已取消」，并提示重新巡检，避免把中断结果当正常基线。
- 窗口：历史快照下「打开 reports 文件夹」与「永久删除隔离目录」按横幅口径禁用，切回最新巡检后恢复；断线时操作失败提示改为中文连接失败说明。
- 文档/配置：README 版本、目录树与链接对齐 4.0；`config.autoFix.levels` 去掉已删除的 `aggressive`；导出计划里的报告来源改为 `src/report/index.js`；CONTRACT/WORKFLOW 修正计划持久化语义与模块路径。
- 验证：`node --test "tests/*.test.js"`（322 例）、`npm run golden -- check`（37/37）、`npm run smoke`（空/带数据）、API 联动 10 组、UI 全功能 14 组、逐按钮联动 7 组、22 个可用动作的只读计划响应、断线横幅与失败提示。

**代码审阅全量修复（2026-10-19，第二轮）**

- 安全边界：`devenv` 只执行经路径信任判定的工具（本地盘、已知安装根或用户点目录，拒绝 junction/UNC）；`agents` 的包装器目标与 PATH 目录拒绝 UNC/重解析点后再 stat；`git` 的 worktree 登记路径逐段 lstat，junction 只列出不进入；被取消或读取失败的巡检不再作为未选阶段的复用基线。
- 增量复用：上次测量后目标消失、记录为不存在、被替换成目录链接或路径 mtime/birthtime 变化时重测；空间测量开始写入 `pathMtimeMs/pathBirthtimeMs`，保护逻辑不再空转。
- 数据完整性：schema 1 迁移的 skipped/error 区块标为 `unknown`；AI 超龄会话在统计缺失/有拒绝项时给下界或 `null`（新增 `counts.aiStaleLowerBound`），会话完整性计入 denied 与 opencode；Git status 失败的仓库单列 `summary.unchecked`，结论不再说“全部干净”；勿动名单按脱敏前的原始启动项文本匹配；报告 B 级合计与 AI 旧版本 `ai.quarantine-old` 对齐。
- 未知值：system/health 的缺失或非法容量、可用空间、内存容量保留为 `null`，不再折成 0。
- 计划与防护：变更型动作的空确认短语拒绝生成计划；计划以盘上文件为准，另一进程消费后内存缓存不得复活；`listRuns` 只认规范编号并核对 summary 自述 id，损坏的最新巡检回退到更早的有效巡检；缓存容器守卫拒绝四个缓存根本身，回收站只认卷根下四段式 `$R/$I<id>`；包装器只读前 64 KiB。
- 下一步建议：本巡检之后成功执行且未回滚的动作标为「已执行（执行 ID）」，页首给一条最近执行摘要（打开窗口/设置不算修复）；执行导出或隔离后不再看起来像完全没处理。冒烟 `--with-data` 同时复制执行记录，并断言「已执行」标记真实渲染。
- 验证：`node --test "tests/*.test.js"`（344 例）、`npm run golden -- check`（37/37，基线已按 schema 1 skipped 区块的 `unknown` 口径更新）、`npm run smoke`（空/带数据）、真实全量巡检 + 增量巡检（路径时间戳命中后部分目标复用，UV 等活跃目录按变化重测）。

**契约形状测试**

- 新增 `tests/contract.test.js`（4 例）：Scan/Section、Analysis、Action 列表、Plan 的字段与类型；v1 巡检允许缺区块，但已有的必须完整。

**Phase 5/6 验证**

- `node --test "tests/*.test.js"`：**318/318 通过**（删除 3 个 playbook 用例、新增 2 个 Phase 4 验收与 4 个目标表用例后的净数）。
- `npm run smoke`：11 个路由 0 console 错误 / 异常。
- `npm run golden -- check`：37 个文件与基线一致（基线已按登记项更新：`engineVersion` 3.5.0 → 4.0.0）。

**Phase 4 语义收敛**（同版本新增）

- 可用性只判一次：`analyze()` 接收注入的 `availability`，建议里的 `available/reason` 一律取动作注册表；`scan.js` 注入 `actions.checkAvailable`。两个 fixture 上影子比对差异 0。启动类动作在巡检缺少安装状态时按「拿不准就拒绝」处理（与分析层口径一致）。
- 计划存储单一语义：落盘为准、内存只做缓存；服务重启后计划仍可用，确认短语按 def 重算；过期与一次性消费同时删内存与盘上文件。
- 巡检编号冲突：`allocateScanId` 撞号或同秒重复时等到下一秒再取，格式不变。
- 配置校验：20 个顶层键的类型/必填/拼写检查，未知键警告一次（`core/config.js`）。
- 分析结果新增 `engineVersion`（只增不改）。
- 新增 `rules/targets.js` 统一目标表（measure/assess/aiRole/actionId），`TARGET_ACTION` 以这里为准。

### Phase 0–3（4.0.0 的重构记录，按时间顺序）


规划见 [docs/refactor-4.0-plan.md](docs/refactor-4.0-plan.md)；已确认的决定：4.0 移除 `aggressive` 修复级别与 `playbook` 兼容入口，报告拆分暂缓，导航只做视觉分组，各阶段串行。

**Phase 0 基线冻结**（行为不变）

- 新增 `package.json`（无任何依赖、不设 `type`）：`engines.node >=22.12`，`npm test` 等价于 `node --test "tests/*.test.js"`；`util.TOOL_VERSION` 改为读取其中的 `version`，版本号在代码里只剩一处来源。
- 新增 `scripts/golden-replay.js`：在冻结的巡检、配置、历史与时钟上重算分析、报告、交接、保护清单、动作可用性与一键修复挑选，结构重构前后逐字节比较（`npm run golden -- check`）。只写 `.tmp/golden/`。
- 新增 `tests/architecture.test.js`：静态扫描依赖并按分层规则检查，现存 6 条违规登记在棘轮清单里，不许新增；Phase 2 清空。
- `node --test` 289 → 293。

**Phase 1 单一事实源**

- 动作元数据收进单表 `src/rules/actionMeta.js`（类型、风险、清理级、界面动词与是否快捷执行、执行后提示重新巡检的区块、写盘特征、可否永久删除、一键修复策略）。注册表加载时与行为定义按 id 配对自检，不一致就拒绝加载；未登记的动作一律按高风险、变更型、逐项确认处理。删除分析层 `ACTION_RISK`、一键修复 `POLICY`、`skipReasons` 的 `TRAITS`、两份 `NON_MUTATING_KINDS`、前端按 id 前缀的推断与「可永久删除」兜底清单（该清单漏了 `ai.quarantine-old`）。一键修复的代码层硬规则不变。
- 新增前后端共享模块 `web/shared/`（区块表、格式化、测量判定、标签、确认短语、趋势指标、两句逐字复用的边界声明），`web/app.js` 改为 ES 模块；后端经 `require(esm)` 引用，因此需要 Node ≥ 22.12，`util.js` 加载时检查版本并给出中文原因。
- 接口只增不改：`/api/actions` 每个动作新增 `ui: {verb, quick}`、`refresh`；`/api/executions` 每条新增 `canRollback`（与回滚闸门同一判断）。
- 新增 `src/input.js`：CLI 与本地服务共用的预演清单清洗。
- 可见的措辞与写法变化（只改写法，不改事实）：
  - 报告与交接里不限定单位的大小改用与界面相同的自动单位：100 MiB–1 GiB 之间写 MiB（如 `0.99 GiB` → `1,015.81 MiB`），不足 1 MiB 写 KiB/B（如 `0.00 MiB` → `0 B`）；计划与核验文本、CLI `trend` 的大小同样改为两位小数的自动单位（如 `2.5 GiB` → `2.50 GiB`）。分析层结论句与报告 GiB 表格列仍用固定单位。
  - 区块状态「已跳过」统一为「未运行」；界面上区块状态的「正常」改为「完成」（Agent 状态仍是「正常」）。
  - 测量结果在界面上的「未知（无权读取）/未知（未完成）/未知」统一为「未知（当前权限无法读取）/未知（扫描未完成）/本次未采集」。
  - 采集层多份安装说明里的安装来源与分析层统一（如「原生」→「用户目录原生程序」，影响此后新巡检的文字）。
  - 一键修复预演表的逐项状态与修复报告统一用词（如「跳过（阻断）」→「跳过（有阻断项）」）。
  - 「影响离线使用及恢复速度」→「与」。
  - 执行后的「重新巡检」提示显示区块中文名；隔离无效 `.git` 标记后提示重新巡检 Git，清理用户级 PATH 后提示重新巡检 Agent 入口（此前没有提示）。
- `node --test` 293 → 306；黄金回放与 Phase 0 基线的差异全部属于上述登记类别，分析层输出逐字节不变。

**Phase 2 后端分层**（行为不变）

- `util.js` 拆成 `src/core/*`：`config`（含 `DIRS`、`CONFIG_PATH`、版本）、`proc`、`pwsh`、`git`、`fs`、`ps`、`paths`、`units`、`text`、`ids`、`time`、`context`。`util.js` 只剩聚合 re-export（Phase 6 删除），所有调用方路径不变。数据目录（`runs/logs/reports/.tmp`）支持用环境变量 `CM_DATA_DIR` 整体改道，配置与前端资源仍在仓库内。
- 趋势指标表与 `compare/previousOf` 从 `history.js` 拆到纯模块 `src/rules/trend.js`；`history.js` 只保留 `history.jsonl` 读写与渲染。
- 新增 `src/probes/`（L1 只读探针）：`fswalk.js` 把采集层的 `fsmeasure.measure` 与动作层的 `_measure.walk` 合并为同一套目录遍历实现，两个入口保留原有选项与返回字段（`measure` 仍是 Measure 形状，`walk` 仍是动作层形状）；`occupancy.js` 收 Restart Manager 占用、目录内进程、命令行引用；`managers.js` 收包管理器忙碌判定。`actions/guard.js` 只剩保护闸门，`collectors/space.js` 不再依赖变更层。
- 巡检存储（`listRuns/loadScan/latestScan/pruneRuns/referencedRunIds`）从 `scan.js` 迁到 `src/runs.js`，`scan.js` 过渡期 re-export；动作层改依赖 `runs.js`，不再向上引用编排层。
- 20 段内嵌 PowerShell 抽到 `src/ps/*.ps1`，经 `src/core/ps.js` 读取后仍由 `core/pwsh` 以原方式执行。带运行期参数的 4 段用 `{{NAME}}` 占位符替换（替换后正文与拆分前一致）。另有 2 条只含一行、带运行期变量的命令保留在 JS 中。
- 新增 `tests/ps-scripts.test.js`（3 例）：一次 `pwsh` 调用 `Parser::ParseFile` 校验全部脚本语法；统计代码里引用的脚本名必须存在；`psFill` 漏传占位符时原样保留。
- `tests/architecture.test.js` 的已知违规清单清空（6 条全部消除），棘轮改为零豁免。
- 验证：`node --test` 306 → 309 全过；`npm run golden -- check` 与 Phase 1 基线 37 个文件逐字节一致；`system`、`processes` 采集器真实运行 0 错误；`CM_DATA_DIR` 覆盖生效。
- 等价性与两处偏差（已核对，均不影响结论）：新旧遍历器在 5 组 `measure` 选项 × 3 类目标与 2 组 `walk` 选项 × 3 类目标上逐字段一致（忽略 `ms`）；`samples` 集合相同、顺序随遍历顺序（消费方本就按扩展名重排后再取样）；`walk` 在 0ms 预算下此前依赖「同一毫秒内跑完」的竞态，现在确定性返回下界（`complete=false`、`truncatedReason=time-budget`）。抽取的脚本与拆分前逐字符一致（仅换行随工作区统一为 CRLF）。

**Phase 3 拆分巨石（进行中）**

- `src/report.js`（1202 行）→ `src/report/{index,util,handoff}.js` + `chapters/` 9 个章节文件。
- `src/analysis.js`（1897 行）→ `src/analysis/{index,constants,lib,facts,cleanup,suggestions,summary,trend,pure}.js` + `findings/` 4 个分组文件。
- `knownFolders` 从 `rules/pathguard.js`（带 I/O）抽到纯模块 `rules/knownFolders.js`，分析层引用它不再触到 `util.js`。
- `src/collectors/processes.js`（614 行）→ `src/collectors/processes/{index,constants,redact,startup-meta,sampling,startup}.js`。
- 全部为纯移动：`node --test` 309/309，`npm run golden -- check` 37 个文件与 Phase 2 基线逐字节一致。
- 尚未拆分：`src/actions/catalog.js`（2056 行）。28 个动作定义与共享辅助函数交错，直接搬会形成 catalog↔defs 的循环依赖；需先把注册表与辅助函数抽成注入上下文，再按族迁移。

## 3.5.0（2026-10-18）

**前端重设计：机检工作台**

- 外壳从左侧栏改为顶部 masthead + 编号模块带（01–11），页面头显示模块编号、页名、巡检元数据 chips 与可折叠的「巡检口径」。
- 视觉改为暖纸/暖炭黑双主题、单一赭红信号色、Bahnschrift + Cascadia Mono、细线数据表与等宽读数；去掉通用 Fluent 卡片与蓝紫渐变。
- 总览改为「读数条 + 主副双栏」：「先做 / 先看」在主栏，趋势与采集状态在副栏；空状态、风险行、紧凑发现行分别收敛。
- 一键修复的三个级别改为并列卡片（安全/标准/激进），保留原按钮、预演与确认流程；分级表仍在折叠里。
- 进程页、Agent 页、空间页、执行记录与报告沿用原功能，统一新表格/标签/抽屉样式；抽屉打开时回到计划顶部，不再被确认输入框自动滚到底部；小屏下模块带横向滚动、KPI 两列、级别卡片单列。
- 后端 API、采集器、动作协议、配置与测试断言未改；`node --test "tests/*.test.js"` 仍为 289/289。
- 验证：headless Edge + CDP 覆盖 11 个路由的渲染与 console/exception（0 错误），亮/暗色、760px 小屏、计划抽屉和批量修复抽屉截图核对。

## 3.4.0（2026-10-18）

项目定位从「只读巡检」调整为「只读巡检 + 分级修复」。采集层仍严格只读；新增的变更仍只能经计划、逐字确认、指纹复核、保护闸门、执行与核验。可修复机制的全量再梳理见 [docs/history/MOLE-3.4-repair.md](docs/history/MOLE-3.4-repair.md)。

**进程结束（首批，高风险、逐项确认、不可回滚）**

- 新增 `src/actions/process.js`：进程保护、候选筛选、PID + `CreationDate` 身份核对、温和/强制结束。`process.end` 只调用 `CloseMainWindow()`；没有主窗口或 5 秒未退出就失败，不自动升级为强制。`process.force-end` 才调用 `Kill()`。
- 保护规则：PID≤4、本工具自身/父进程/子进程、读不到程序路径、Windows/Program Files/ProgramData、`config.processEndRoots`/`projectRoots`/用户目录之外、系统关键进程、`config.protectedNames`、巡检 `protectedHits` 一律拒绝；不读取/不持久化命令行，不做服务控制、不批量执行。
- 动作目录新增 `process.end`/`process.force-end`（`kind:'process'`、high risk、`params {pid,name,createdAt}`）；目标 `path:null`，不进入路径闸门；无 `undo`/`rollback`；核验只把「进程不存在」或「PID 已被不同 CreationDate 复用」视为原进程已退出。
- 进程采集 `processes.top[]` 新增 `createdAt`（`Win32_Process.CreationDate`，Unix ms），用于防 PID 复用；其余采集保持只读。

**AI 旧版本隔离（可回滚）**

- 新增 `ai.quarantine-old`：只处理 `agents.ai.versions.roots` 中 `pinVerified=true && oldCount>0` 的非 `codex-standalone` 根；计划阶段重读 current/pin、`planKeep`、`processesUnder`、占用检查；只移动旧版本（保留 current 与上一版）到 `<root>\.cm-quarantine\<时间戳>`；`PURGEABLE` 已纳入，永久删除仍需 `quarantine.purge` 单独确认。
- 分析层新增 B 级 AI 旧版本条目与「第二轮条件性候选」动作；`ACTION_RISK`、`skipReasons` 同步。没有 current/pin 证据的根不出现按钮。
- 窗口：进程页前 25 行对允许结束的进程显示「结束/强制」；Agent 页版本根在有旧版本且 current 已确认时显示「隔离旧版本」。

**文档与验证**

- 新增 `docs/history/MOLE-3.4-repair.md`（Mole 可修复机制逐项处置、下一批候选、明确不做）；README/CONTRACT/WORKFLOW/CHANGELOG 与版本 3.4.0 同步；状态栏文案改为「巡检与分级修复」。
- 新增 3 个动作层测试：进程结束的 PID/创建时间核对、确认短语、核验退出、不可回滚；进程保护；AI 旧版本保留 current/上一版、隔离与回滚。`listActions` 由 25 个动作更新为 28 个，`PURGEABLE` 一致性测试同步。
- 真机受控验证：用本项目派生的 `node.exe` 子进程实测 `P.inspect`/`P.end`：错误创建时间被拒（「PID 已被复用，拒绝结束」），正确创建时间强制结束后进程不存在；未在真实业务进程上执行结束动作。
- `node --test "tests/*.test.js"`：**289/289** 通过，0 失败 0 跳过；全部 JS `node --check` 通过。

## 3.3.0（2026-10-18）

对照 `E:\cc\Mole` 0.14.0 逆向成果包的 findings 04–14，把适用机制吸收进巡检台的只读边界。逐项取舍见 [docs/history/MOLE-3.3.md](docs/history/MOLE-3.3.md)。

**AI 数据治理（只读，Agent 阶段新增子步骤）**

- `src/rules/aiData.js`：21 个工具数据根（Codex / Claude Code / Claude / Cursor / ChatGPT / Gemini CLI / Antigravity / GitHub Copilot CLI / Ollama / opencode / Devin / LM Studio / Kimi / CodeBuddy / WorkBuddy）、5 个版本根（codex-standalone / codex-app-server / claude-code / devin / cursor-agent）、路径形状（Codex rollout/visualization、Claude transcript/companion、opencode 会话库、Agent worktree、Ollama manifest）、拒绝表（容器根、密钥存储、skills/dev/WindowsApps、`.claude.json`、`memory` 等）、`AIPathPolicy.Accepts` 顺序、版本比较/保留计划、启动脚本版本引用、留存口径（Codex 120 天，其他 90 天，可选 15/30/90/120）。
- `src/collectors/aiData.js`：只读元数据采集。工具根只 `lstat`/`readdir`；版本根读 `current` 链接 / 启动脚本 / 运行进程，逐版本 `fsmeasure`；会话只统计文件数、大小、mtime，**不解析 JSONL、不打开 SQLite**。当前版本未确认（launcher identity 不读 PE 版本、启动脚本无版本引用、current 缺失）时 `oldCount=0` 并记 `ai-pin-unknown`；运行中版本强制保留；时间预算耗尽记下界/未知，不记 0。
- 采集接线：`agents` 阶段在安装入口盘点后执行 AI 数据子步骤（进度 92→100）；`createContext` 新增 `sections`，AI 采集可读本轮 `processes.data.procs[].exePath` 判定运行中版本。`config.ai` 新增 `scanBudgetSec/versionKeep/retentionDays/sessionMaxFiles/sessionMaxDirs`。
- 分析：`facts.ai`、`ai-old-versions`（旧版本，≥1 GiB 中风险）、`ai-pin-unknown`（当前版本未确认）、`ai-stale-sessions`（超龄会话，只读）、`ai-sessions-partial`（会话统计下界）、`ai-versions-partial`（版本根未检查，不能据此说没有旧版本）；`counts` 在 AI 数据存在时新增 `aiOldVersions/aiOldBytes/aiStaleFiles`；勿动清单新增「AI 工具版本根与当前版本」。旧版本与超龄会话**不进入** A/B/C 清理分级，也不产生动作。
- 报告与界面：报告第三章新增「5. AI 数据治理（只读）」；Agent 页新增工具数据根、版本根/旧版本、会话文件三张表；旧巡检无该字段时显示「旧巡检没有该字段」。
- 安全边界：README 明确 AI 数据只读元数据、不读会话正文、不执行工具；`tests/rules-ai-data.test.js` 6 例 + `tests/ai-data.test.js` 3 例钉住路径形状、拒绝表、版本比较/保留、运行中排除、未确认不判定与预算下界。

**电池健康（只读）**

- `src/rules/battery.js`：容量健康 `min(100, round(full*100/design))`、`HealthPercent = reported ?? capacityHealth`、功率流向（充电/空闲/放电/未知）、`IsActivelyCharging`/`IsCharged`、`powerWatts`、`batteryTime`、Win32_Battery 状态词、健康度/循环分级。
- `health` 采集新增只读 PS 步骤：`Get-CimInstance Win32_Battery` + `root\wmi BatteryFullChargedCapacity/BatteryCycleCount/BatteryStatus`。`present=false` 是「没有电池」的事实；查询失败是 `present=null` + error/limit；`EstimatedRunTime=71582788`、UInt32 最大值与 `0 mW` 不当真实读数。
- 分析：电池健康度 <60 高、<80 中；循环 ≥1000 低；未接电且 ≤20% 给低电量提示；电池信息读取失败记 info。无电池不产生发现。报告第二节与硬件健康页新增电池卡片/行。
- `tests/rules-battery.test.js` 4 例 + `tests/health.test.js` 1 例（含哨兵与旧巡检无字段）。

**文档与验证**

- 新增 `docs/history/MOLE-3.3.md`（findings 04–14 逐项处置、未整合项与隐私边界）；`README.md`、`docs/CONTRACT.md`、`docs/WORKFLOW.md` 同步；版本 3.3.0。
- `node --test "tests/*.test.js"`：285/285（3.2 的 267 + 新增 18），0 失败 0 跳过；全部 JS `node --check` 通过。
- 真机端到端：`node src/cli.js scan --phases processes,agents` 在 `runs/20261018-214612` 生成 AI 数据（21 个工具根、17 个存在；Codex standalone 9 个版本、current 0.163.0、旧版本 7 个约 2.93 GiB；Claude 63 个会话文件、Codex 33 个 rollout，均无超龄；Cursor Agent 当前版本未确认，未判定旧版本）。

## 3.2.0（2026-10-18）

按第一性原则做一次全量代码审阅（86 个受控文件、76 个代码文件送 `ocr delegate rule` 取规则组；工作区干净，`preview` 为空，故自建全量清单而非只看 diff），并落实其中确认的 48 项。审阅方法：`open-code-review` 委托模式，`ocr` 只做选文件与配规则，判断由 agent 完成；每条 critical/high 都用真实入口或生产数据复跑取证。四条怀疑经实测证伪，未改（见文末）。

**授权链（3 条 critical）**

- `runFix` 非预演执行现在强制要求预演清单：缺 `--expect` 直接 `NO_EXPECT` 抛出，且校验发生在复扫之前，所以拒绝时不产生任何 run 或 history 行。原来只有服务端 `POST /api/fix/run` 强制，CLI 与 `playbook` 可以绕过——即"没给用户看过计划的动作被批量执行"。收口放在唯一入口，不在各调用方重复判断；`cli.js` 另加 `parseExpect()` 把命令行形态说清楚（非法 JSON、非数组、缺参都是退出码 2）。
- `.claude/workflows/pc-optimize.js` 不再自证：原来默认 `dryRun=false`、自己从预演拼 `expect`、再用模板把 `--confirm <级别短语>` 填进要执行的命令，整条"逐字确认"链上没有任何人。现在必须由调用方把级别短语与该 `expect` 清单一起回传（`args.confirm` + `args.expect`），不满足就停在预演并返回可直接核对的 `howToExecute`。
- `.claude/workflows/pc-audit.js` 的 `args.phases` 改为按 7 个阶段名白名单校验后才拼进给 agent 执行的命令行（原样字符串可越出 `--phases` 语义，既能注入命令也能捎带 `--elevated-reliability`）；`scanId` 增加 `^\d{8}-\d{6}$` 形态校验后才用于拼文件路径。
- `--elevated-reliability` 的确认改由编排层把守：`runScan({ elevatedReliability: true })` 必须同时给出 `elevatedConfirm`，否则抛 `CONFIRM_MISMATCH`。此前短语只在 CLI 与服务端各校验一遍，任何其它调用方直接 `runScan` 就能弹出 UAC。短语常量 `ELEVATED_CONFIRM` 现在唯一定义在 `scan.js`，两个入口改为引用它；拒绝发生在复扫之前，不产生任何 run 或 history。
- `createPlan` 现在拒绝为"变更型但没有确认短语定义"的动作生成计划（`NO_CONFIRM_PHRASE`）。此前是否需要确认完全取决于每个 def 自己有没有写 `confirm`，属 fail-open 默认值。当前 25 个动作里 15 个变更型全部带短语，已用回归测试钉住。
- `server.js` 的"是否变更型"改由动作目录的 `kind` 推导（与 `src/actions/index.js` 的 `NON_MUTATING_KINDS` 同一口径），不再用 id 前缀另推一遍；两套定义漂移会让新动作绕过界面互斥提示。

**保护闸门**

- `pathguard.isSecretStore()` 新增末段与目录段匹配：原标记全部要求尾随分隔符（`\credentials\`），因此"受保护名正好是最后一段"的路径不受保护。用生产入口 `assertMutable(真实 config + 最新 scan)` 实测，修复前 `%APPDATA%\.aws`、`%APPDATA%\.aws\credentials`、Firefox `logins.json` 都返回 MUTABLE-OK，现均为不可豁免的 `secret` 拒绝。
- `protected_system_store` 里 `windows\logs\` 那条分支此前**永远不可达**（`norm()` 已折叠分隔符并去尾），实测 `%LOCALAPPDATA%\Microsoft\Windows\Logs` 与 `\Logs\etl` 都 MISS，等于该目录树从未被这条规则拦住；现改为可达形态并补 `microsoft\windows\edp`。
- `guard.processesUnder()` / `findLockers()` 新增 `conclusive`：普通用户读不到提权进程的程序路径，这些进程可能正从目标目录运行；抽样占用检查也只覆盖前 500 个高优先级文件。动作层据此把"没有进程在运行 / 没有文件被占用"降级成一条**非阻断警告**，不再把"看不见"说成"没有"。
- `staticCheck()` 在 WSL 发行版数据目录无法确认时（`devenv` 读不到 Lxss 登记 → `basePath` 全空）对 WSL 形态路径给出不可豁免的 `wslUnconfirmed` 命中；此前 `if (!dd.basePath) continue` 会让这条保护静默消失且不留痕迹。`config.protectedPaths` 仍覆盖两个常见位置，所以影响面限于非默认安装路径。
- `assertInvalidGitMarker()` 不再用中文理由文本判定"末段就是 .git 标记本身"，改读 `staticCheck` 命中上的结构化 `atMarker`。
- 隔离容器落点：`CM_QUARANTINE_ROOT` 覆盖必须是本地盘符路径且不得落在系统目录，否则回退盘符根并显式提示；跨卷移动仍由 `assertSameVolume` 拒绝，并补了回归用例。

**采集层**

- `git.js` 不再把仓库自述的 worktree 路径当作可信输入：UNC 与 `\\?\` 形态一律不 lstat/realpath/rev-parse/measure（登记 `\\attacker\share` 可让"只读巡检"向外发起 SMB 认证，属 NTLM 外泄面）。本地越界路径仍然只读跟随并标 `outsideRoots`——保护闸门依赖完整 worktree 清单，把它降级为"不跟随"会削弱保护而非加强。同时修回一处改动引入的回归：`exists` 因解构顺序被从落盘条目里丢弃。
- `devenv.js` 的 Lxss 步骤改为区分"键不存在"与"访问被拒"，并在有发行版清单却读不到任何 `BasePath` 时记覆盖限制、置 `distrosUnconfirmed`。
- `processes.js`：勿动名单改用**脱敏与截断之前**的原始串匹配，并把 `runKey.command`、`scheduledTask.actions` 一并纳入（此前只按名字匹配，命令里带标识的自启项进不了勿动清单）。`_sys-helpers.redactSecrets()` 扩到短标志（`-p`）、`NAME=value` 环境变量式赋值与 `X-Api-Key/Authorization` 请求头形态，且实测不误伤本机四类真实启动项。README 相应改写边界描述：运行中进程的命令行确实不落盘，但自启项与计划任务自身的带参数命令行是巡检证据，脱敏是黑名单式、仍可能残留。
- `agents.js` 执行 `--version` 前校验入口来源：入口或其解析出的包装目标必须落在已知安装基内（判定用"目标"而非"shim 文件本身"，否则会误伤 `%LOCALAPPDATA%\Programs` 这类桌面捆绑安装，实测 dsh 用例即如此）。坏包装、无扩展名入口、来源未验证都显式记为未执行并给出原因，不再折叠成"版本未知、状态 ok"。
- `agents.js` 配置不完整（`version-center` 缺 `root`）不再让异常穿透整个 agents 阶段；`scanNodeModules` 的 `truncated/denied` 与 `Test-Path` 拒绝访问都改为三态或显式限制，未知不再等于"未安装"。
- 物理盘关联改在 PowerShell 侧成对输出（`Get-PhysicalDisk | Get-Disk`）：此前用 `Get-Disk.Number` 去查由 `Get-PhysicalDisk.DeviceId` 建的表，两个命名空间在 Storage Spaces / 多命名空间 NVMe 下会错位，可能把 A 盘的介质类型与 SMART 计数安到 B 盘；配不上时置未知并记限制。SMART 计数字段按位宽过滤 65535 / 4294967295 哨兵，避免"温度 65535℃"这类假高危。
- 第三方 CLI 的版本查询不再以本仓库根当 cwd（改为工具自己的 `.tmp`）——任何在当前目录留痕的 CLI 都会污染巡检仓库。
- `incremental.js` 的卷静默谓词补一道廉价的 `lstat` 时间戳校验，堵住"同卷等量删写导致净差过小、陈旧测量冒充最新"；`fsmeasure` 的默认值缓存改按 config mtime 失效。`scripts/start.ps1` 把日志目录定义提到最前（原来配置读取失败时 `Show-Failure` 因 `$logDir` 为空而二次抛错，最需要留痕的场景反而写不出日志），并校验 `windowSize` 与端口形态。

**判断与报告**

- 规则层的进程占用判定此前**永不触发**：目录声明 `chrome/codex/node`，采集到的是 `chrome.exe/codex.exe`，精确比较下 8 条规则全部不匹配，`codex-cache` 在 Codex 正在运行时判 `ready`。两侧改走 `util.procBase()` 归一（取 basename、去 `.exe/.cmd/.bat/.com`、小写），端到端跑 `node src/cli.js rules` 现在如实给出 `blocked｜进程占用：codex`。
- `assess` 的候选粒度与统计口径对齐：带 `minAgeDays/filePatterns` 的规则不再裸报"整目录可清"，明确写出"统计与候选只覆盖匹配子集"；`user-temp` 等整目录处置改走 `cacheContainer`，与 `pathguard` 的"临时目录本身不可当容器删"不再互相矛盾；遍历加目录访问数上限，超限如实标下界。`guardKindFor` 的永不命中分支与失实注释删除；`npm-cache` 规则收紧到 `_cacache`（契约里 `_npx` 是 B 级）。
- `diskPolicy.lines()` 不再用 `Number(x) || 0`：键缺失、`null`、`"abc"` 都会把告警线变成 0 从而**静默关闭整条磁盘告警**，现在回退默认并产出 `notes`（`Number(null) === 0` 这类"没设值被当成显式设 0"的形态单独排除）。恢复系数强制 `>= 1`，此前 `0.5` 会让刚触发的告警下一轮立即解除，把迟滞反转成抖动放大器。告警级别随程度升级（跌破告警线一半升 high），`held` 文案的"或"改为与实现一致的"且"。
- 未采集不再渲染成正面结论：`diskFacts` 收集容量不全的卷并产出一条发现（"未判定不等于没有压力"）；入口治理建议的 rationale 补"磁盘状态本次未采集"分支（此前 `facts.disk === null` 时断言"磁盘目前足够宽裕"）。
- 报告：空间未测时不再输出"合计至少 0.00 GiB"而是"合计大小未知"；`Process Explorer / WizTree` 等行改用三态渲染，不再把未采集说成"待批准后补充（即未安装）"；报告与交接说明现在打印来源 trigger，`autofix-rescan` 的复扫不再声称"本轮没有执行任何修复"；本机硬编码的"先扫 C:，再看 E:、J:"改为按本次卷清单生成。
- 留痕：被取消的巡检写入 `aborted` 标记且不再追加 `history.jsonl`；`pruneRuns` 先收集被引用集合（历史行、执行记录的 `scanId`/`plan.scanId`/参数、修复项的复扫 id）再删除——此前它删掉过被执行记录引用的 run。`history.renderTrend` 对缺 `findings` 的旧行不再抛栈让整个 `trend` 命令失效，追加写补末行换行校验。
- `scan`/`fix` 的 `--phases` 在 CLI 侧按阶段白名单校验（服务端早已有），手误不再产出一条全部"沿用上次"的伪巡检。

**动作层测量口径**

- `cacheDef.verify()` 不再把"读不到"当成"已清空"：根 `lstat` 抛非 ENOENT 时判为无法确认（此前直接算成功并报告"目录已不存在"）；释放量只在遍历完整且无拒绝访问时给数，否则 `freedBytes: null` 并说明是下界；非 strict 的 prune 那条恒真检查改为信息项，不再冒充核验。`_measure.walk()` 的 `denied > 0` 现在使 `complete = false`。
- `path.user-clean` 补上一条真实半成品状态：脚本在 `SetValue` 之后还要 `Add-Type` 与广播，二者报错会让整次调用判为失败、不登记 undo，而注册表其实已经改过。现在广播失败在脚本内被吸收并回传 `broadcast`，Node 侧失败时回读现场，已生效就照常登记回滚依据（新回归用例覆盖"写入成功但收尾报错"这条路径）。
- 安装类核验里"程序位于配置的位置"改为如实的信息项；`cacheDef.available` 区分"未测得"与"测得 0"；用户 PATH 末尾多余分号的去除进入计划影响说明，使逐字确认清单与真实改动一致。

**空间采集**

- 目标根本身是 junction 时不再把它的每个分项写成"该子项不存在、已知为 0"（补救此前发生在分项循环之后）。
- A/B 级账面区分"已知/下界/未知"，一个单元都没测成时区块新鲜度为 `unknown` 而不是 `measured`；不存在的路径不再进入占用检查从而产出"占用状态未知"的假发现；下界数字改用向下取整，避免"至少 X"被四舍五入抬高。
- 复用结果补 `reusedFrom`，使 `autofix` 的"拒绝把复用当核验"在整块复用时也成立。

**前端**

- markdown 与巡检数据里的链接在**渲染时**就限定 `http(s)`，非该形态按纯文本渲染：原全局 click 兜底只处理左键，中键、拖拽、右键复制仍能触发 `file://`。
- 任务结束路径改回 `updatePhaseLabel()`，取消勾选全部阶段后不再让"重新巡检"重新可点（那会以 `phases: []` 静默发起全量）；`runQuick` 补与抽屉动作的互斥。无法机器核验的检查项渲染为中性态而非绿色通过；清理未使用的图标与样式；`PURGEABLE` 的本地副本注明来源真源。

**测试与验证**

- 新增 `tests/review-fixes.test.js`，把此前"实现有、断言无"的不变量钉住：Git 调用实参含 `--no-optional-locks` 与中和项、服务 `listen` 第二参数是 `127.0.0.1`、worktree 形态闸门、跨卷隔离拒绝、凭据末段命中且不可 `allow` 豁免、`Windows\Logs` 可达、脱敏覆盖面与不误伤、进程名归一、阈值不静默与迟滞方向、变更型动作必须有确认短语、kind 与 id 前缀不漂移、`configHash` 必须覆盖全部影响空间测量的配置面、15 个 `StartupSource` 枚举名改在测试里独立钉住（不再取自被测模块常量）、提权路径两个 SHA-256 失配分支都必须拒绝启动 UAC、`runScan` 缺提权确认短语时拒绝且不留产物、`/api/actions` 的 `purgeable` 与动作目录 `PURGEABLE` 一致。`tests/repair-actions.test.js` 补"写入生效但收尾失败仍登记 undo"一例。
- 为可测性开两个注入缝：`util.git(dir, args, { run })` 与 `elevated.runElevated({ fsx })`，默认行为完全不变，只为断言实参与模拟校验失配。
- 永久删除入口改为由动作目录下发（`PURGEABLE` 导出 → `describe()` 的 `purgeable` 字段），前端优先用该字段、仅在动作元数据未加载时退回本地兜底清单；两处各抄一份 id 清单的漂移隐患消除。
- `processes.js`：`isAdmin` 查询失败（未知）时也给覆盖限制，不再只在"确认非管理员"时提示；计划任务查询失败时收尾进度文案显示"本次未知"而不是"0 个"。
- 修正两处自证式测试：`rules.test.js` 的 `|| true` 永真断言改为真断言；`isSecretStore(cookies.sqlite)` 的期望从旧的不安全行为（`false`）改为 `true`。
- 文档同步：`README.md` 安全边界重写（提权确认、启动项命令行落盘口径、只强杀自家派生进程、Agent 版本查询会执行 PATH 入口及其安装基校验、一键修复必须带预演清单、`pc-optimize` 默认只预演）；`docs/CONTRACT.md` 修正不存在的 `events.days` 配置键（实为固定 `EVENT_DAYS=7`）、补 `fix` 退出码与 `--expect` 必填口径、新增"3.2 新增字段与口径"一节；`docs/history/upgrade-3.0.md` 里会漂移的行号引用改为按接口定位。版本号升至 3.2.0。
- `node --test "tests/*.test.js"` 267/267 通过，0 失败 0 跳过；全部 65 个 JS 文件 `node --check` 通过；`node src/cli.js rules` 在真实数据上端到端复跑；`node src/cli.js fix --level safe --confirm …`（缺 `--expect`）实测退出码 2 且不产生任何 run 或 history。

**审阅中证伪、因此未改的 4 条**：`reliability.ps1` 的单元素数组序列化（实测 pwsh 7 的 `-InputObject` 仍输出 `[{"a":1}]`）；"junction 被 `lstat` 当目录导致越界计数"（实测 `C:\Documents and Settings` 报 `isSymbolicLink=true`，`assess` 已正确跳过并记限制）；"8.3 短名可绕过 `ruleVetoes`"（`assertMutable` 对给定路径与 `realOf()` 真实路径双跑 `staticCheck`，执行闸门不受影响）；"隔离构建目录所在仓库未被拦"（`staticCheck` 有意只拦"吞掉整个仓库"，子目录由 `build.quarantine` 自己的"未被跟踪 + 已忽略"实测证明兜住，属设计而非漏判）。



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
