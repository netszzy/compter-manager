# 5.0 升级规划：治理台账与修复面扩展

- 日期：2026-10-19
- 基线：`66821d7`（4.0.0，含 4.0 全量审阅修复）
- 状态：D1–D2 已确认；D3 采用推荐值；D4–D10 为方案默认；P0–P5 已实施（2026-10-19）
- 范围：`src/`、`web/`、`config/`、`tests/`、`docs/`。不重写动作安全链，不改 `scan.json` schema 2，不引入第三方依赖

---

## 0. 一句话结论

4.0 已经解决了「采集可信、变更安全、事实单源」；5.0 解决「巡检没有记忆」：让每个发现都有状态，让每次变化都能解释，让报告直接服务决策。同时把修复面向前推进一小步：进程结束能解释「为什么在这里」，Go 构建缓存可测量、可清理，Delivery Optimization 先做只读枚举；不把不可逆的系统维护硬塞进本版。

---

## 1. 第一性原理

用户打开这个工具时要回答五个问题：

1. 我的机器现在有什么要紧事？
2. 这次和上次/我认可的基线相比，变了什么？
3. 哪些是新问题，哪些是我早就知道并接受的？
4. 我该做什么，先做什么？
5. 做了安全吗，出了问题能不能退回？

4.0 的答案集中在 1、4、5；2、3 基本没有。5.0 的主线就是把 2、3 补上。

沿用 4.0 的四条不变量，并新增一条：

| 编号 | 不变量 | 5.0 的要求 |
|---|---|---|
| I1 | 采集零副作用 | 台账只写本工具自己的 `state/`，采集仍只读 |
| I2 | 每次变更 = 看过的计划 ∧ 现场未变 ∧ 可核验 | 动作链一行不改；新增动作仍走完整生命周期 |
| I3 | 未知 ≠ 0 | 复用、跳过、取消、部分完成的区块不得被台账当成「已解决」 |
| I4 | 每个事实只定义一次 | 状态标签、复核期限、差异口径只在一处定义 |
| **I5** | **决策只影响呈现，不影响安全** | 接受/忽略/已知不得改变动作可用性、保护闸门、一键修复挑选与勿动清单 |

设计判据：任何一项改动必须让上述不变量更难被破坏，或直接回答用户的一个问题；答不上来就不做。

---

## 2. 现状评估

### 2.1 4.0 已经做对的

- 动作生命周期 `available → plan → confirm → fingerprint → guard → execute → verify → rollback` 是唯一入口。
- 分层与架构棘轮、单一事实源、黄金回放、契约形状测试、界面冒烟都已落地。
- 保护闸门对 PID 复用、junction、跨卷、`.git`、受保护路径、占用不可判等边界有实测沉淀。
- 零依赖、本机 127.0.0.1、随机 token、Host/同源/CSP 的威胁模型明确。
- 4.0 文档里「`actions/catalog.js` 未拆」的记录已过时；当前 `catalog.js` 只有 77 行，28 个动作已按族在 `src/actions/defs/`。5.0 不再重复拆它。

### 2.2 最新巡检的实测证据

以 `runs/20261019-092721` 为例：

| 指标 | 数值 |
|---|---|
| 发现总数 | 29 条（高 2、中 2、低 6、提示 19） |
| 有未提交改动的仓库 | 44 个（共 75 个工作副本） |
| A 级缓存候选 | 约 43.98 GiB（npm `_cacache` 17.78 + pip 26.20） |
| B 级构建目录 | 约 17.51 GiB（3 个） |
| 旧 Codex 版本 | 7 个旧版，约 2.93 GiB |
| 报告大小 | `report.md` 约 83 KB |
| 真实执行记录 | 18 条（隔离、PATH 清理、旧版本隔离、重装、导出等） |

这些数字说明两件事：

1. **扫描与修复链路是能用的**，用户已经执行过多类真实动作。
2. **常驻发现会淹没新问题**：44 个仓库、几十 GiB 缓存、旧版本目录每次都以同样的方式出现，用户无法一眼看出「这次到底发生了什么」。

### 2.3 当前缺口

| 编号 | 缺口 | 后果 |
|---|---|---|
| G1 | 发现没有生命周期 | 每次都是全新的 29 条；分不清新增、已知、已解决、重新出现 |
| G2 | 没有差异与基线 | 历史只有聚合指标；无法回答「与上次/正常状态相比变了什么」 |
| G3 | 报告过长、交接不机器可读 | 83 KB 全文需要人读；其他 Agent 只能读 Markdown 或自己解析 `scan.json` |
| G4 | 修复面停在 4.0 边界 | 进程结束没有「为什么在这里」；Go 缓存没进入空间口径；DO 只有 ReviewOnly |
| G5 | 入口层仍有结构债 | `server.js`、`cli.js` 仍是分支式；`web/js/main.js` 仍有 store/confirm 内联；没有 `state/` 目录 |

### 2.4 做对了、不要改的

- 动作协议、保护闸门、隔离/回滚、进程结束的 PID + CreationDate 核对、PATH 备份、执行锁。
- `scan.json` schema 2 与「只增不改」的字段策略。
- 分析层纯函数、不得触 I/O；`web/shared/` 前后端单一来源。
- 本地服务只监听 127.0.0.1；不引入框架、构建器、数据库、遥测。
- 报告里的「未知不记 0」「同盘分区不算备份」「缓存不是备份」等边界声明。

### 2.5 看起来像问题、但 5.0 不改的

- `scan.json` 约 340 KB 整份下发：本机回环，不是瓶颈。
- 任务进度 700 ms 轮询：单用户本机，比 SSE/WebSocket 更简单。
- token 写在 `index.html`：单用户开发机的既定边界，5.0 不扩大也不假装解决。
- 门禁清单与启动项仍只读：新增「禁用启动项」不在本版范围。
- `targets.js` 统一目标表仍不是唯一数据源：它不影响 5.0 的台账与差异，留到 5.1 与新增目标一起收口。

---

## 3. 目标与非目标

### 3.1 目标

| 编号 | 目标 | 可验证的完成标准 |
|---|---|---|
| G1 | 发现台账 | 同一台机器连续两次无变化巡检，第二次显示 0 条新增、29 条已知；修复后自动解决，回归后重新出现 |
| G2 | 差异与基线 | 任意两次巡检可对比；能回答新增/消失/变化的发现与关键指标；复用区块不产生假「已解决」 |
| G3 | 报告分层 | `report.md` ≤ 20 KB；`evidence.md` 保留全部事实；`handoff.json` 通过契约测试 |
| G4 | 修复面扩展 | 进程计划显示来源与保护原因；Go 缓存进入空间口径并可手动清理；DO 只读枚举可见，不可读时记未知 |
| G5 | 结构收尾 | `server.js` 路由/任务、`cli.js` 命令表、`main.js` store/confirm 拆出；新增 `state/` 数据目录 |

### 3.2 非目标

- 除 Go 缓存清理外，不加新的不可逆系统维护动作（Windows Update 缓存删除、DISM 修复、服务控制、启动项禁用等）。Go 缓存属于可重建的缓存清理，仍按缓存动作的 `manual` 规则逐项确认。
- 不做定时/后台巡检、托盘、通知、自启动。
- 不做多机/远程、账号体系、数据库、TypeScript/前端框架/打包器。
- 不删除 AI 会话、数据库、模型；不读取 JSONL/SQLite 正文。
- 不改变 `scan.json` schema 2；不迁移历史 `runs/`。
- 不把 DO 删除硬塞进 5.0；先只读枚举，看到真实占用后再在 5.1 评估。
- 不为了「大版本」放宽任何确认、闸门或高风险动作的逐项确认。

---

## 4. 设计

### 4.1 发现身份（Finding Identity）

台账的最小单位是「一次分析中的一个发现」。当前发现结构为：

```js
{ id, severity, category, title, detail, paths: [], section }
```

稳定键：

```
findingKey = `${section}:${id}`
```

- `id` 已包含 agent/路径哈希等区分信息（如 `entry-multi-dsh`、`occupancy-unknown-build-<hash>`），在同一口径下稳定。
- 聚合型发现（`dirty-repos`、`build-dirs`、`invalid-git-markers`）只有一个 id、多个 `paths`。台账不按路径拆成多条记录，而是记录：
  - `pathCount`：规范化后的路径数量；
  - `pathsDigest`：规范化路径排序后的 SHA-256 前 16 位；
  - `pathsSample`：最多 20 条，供界面快速展示。
- 路径增删、数量变化由 `diff` 计算；台账用摘要判断「同一发现的对象范围是否变了」。
- 如果 `pathsDigest` 变化且当前状态是 `accepted` 或 `known`，标记 `needsReview=true`；高风险/数据风险会回到默认视图，提示「范围变化，需复核」。
- 新增测试：同一 fixture 连续分析两次，findingKey 集合完全一致；动态哈希 id 在同一路径下稳定；路径大小写/斜杠差异归一后不产生假变化。

不做「按路径逐条接受」：5.0 先做发现级状态，避免把 44 个仓库变成 44 个待决策项。路径级差异只用于提醒和证据。

### 4.2 台账状态机

状态集合：

| 状态 | 含义 | 默认视图 | 进入方式 |
|---|---|---|---|
| `new` | 首次出现，尚未处理 | 展开 | 自动 |
| `known` | 已确认，继续保留 | 折叠/按严重度显示 | 用户标记 |
| `planned` | 计划处理 | 置顶 | 用户标记 |
| `accepted` | 接受现状，到期复核 | 默认隐藏 | 用户接受（必须填原因与复核日期） |
| `resolved` | 已消失 | 已解决区 | 自动或用户标记 |
| `reopened` | 解决/接受后再次出现 | 展开 | 自动 |

派生标记（不单独存状态）：

- `needsReview`：范围/严重度变化、复核到期、或曾接受后重新出现；
- `reviewDue`：`reviewAt` 已到期；
- `changed`：与上次扫描相比，标题、严重度或路径摘要变化。

转换规则：

- 用户可把 `new/known/reopened` 标为 `known/planned/accepted`；`planned` 可回到 `known`；`accepted` 可重新打开为 `known`。
- 自动解决只发生在「本次巡检实际测量了该发现所属数据源，且该数据源没有报错/跳过/复用」时：
  - `new/known/planned/reopened` 消失 → `resolved`；
  - `accepted` 消失 → `resolved`；
  - 区块 `partial` 时，只有能确认「缺失部分不含该发现」才允许解决；拿不准就保持原状态并标 `notMeasured`。
- 已 `resolved` 的发现再次出现 → `reopened`；用户可重新决定。
- `accepted` 的 `reviewAt` 到期后状态仍是 `accepted`，但 `reviewDue=true`，默认视图重新显示；用户可续期或改状态。
- 高风险/数据风险发现被接受时：
  - 必须有 `reason`（1–500 字）和 `reviewAt`；
  - `reviewAt` 最远 30 天；中风险 90 天；低/提示 365 天；
  - 总览始终显示「已接受高风险 N 项，最近复核日期」；报告附录始终保留；
  - 路径摘要变化或严重度升高时 `needsReview=true`，回到默认视图。
- `known` 不会隐藏发现，只把它从「新增」里移除；高风险仍然在默认视图里，只是不再算新增。

**I5 的代码级保证**：

`src/scan.js` 先算 `analysis`，再应用台账 overlay。台账只参与：
- `/api/ledger` 与界面呈现；
- 报告摘要/交接 JSON 的计数与排序；
- 「治理队列」的默认过滤。

台账不得参与：
- `actions.checkAvailable`；
- `autofix.select` / `levelOf` / `admits`；
- `guard`；
- `keep`；
- `coverage`。

测试：对同一巡检分别用空台账和「全部 accepted」台账跑 `listActions`、`fix-select-safe/standard`、`keep`，输出必须逐字节一致。

### 4.3 差异与基线

纯函数 `diffScans(from, to)`，输出独立 `diff.json`（schema 1）：

```js
{
  schema: 1,
  from: "20261019-092721",
  to: "20261020-090000",
  generatedAt: "...",
  comparable: { system: true, git: true, space: false, ... },
  findings: {
    added: [{ key, severity, title, pathsNew: [] }],
    removed: [],
    changed: [{ key, changes: ["severity", "paths"] }],
    notMeasured: []
  },
  metrics: {
    volumes: [...],
    cleanup: { tierA: { bytes, delta }, tierB: {...} },
    dirtyRepos: { before, after, delta },
    entries: { broken, multi, shadowed },
    ai: { oldVersions, oldBytes, staleFiles },
    health: {...}
  },
  limits: ["space 在 to 中未重测，未判定变化"]
}
```

规则：

- `comparable[section]` 由 `to` 的 `freshness` 与 `status` 决定：
  - `measured` 且 `ok/partial` 才算可比；
  - `reusedFrom`、`user-reuse`、`skipped`、`aborted`、`error` 一律不可比；
  - 不可比区块只输出 `notMeasured`，不输出 added/removed。
- 发现增减按 `findingKey`；路径增减按规范化路径集合。
- 指标差异保留 `null` 语义：任一测点为 `null` 时输出 `null`，不折成 0。
- 输出规模有上限：每个列表最多 50 条，完整数据回查两次 `scan.json`。
- 差异只读，不触发新采集。

基线：

- `state/baseline.json`：`{ scanId, label, at, note }`。
- 基线必须是一条存在且未取消的巡检；建议使用完整巡检。部分区块未测量的巡检可以设为基线，但差异只比较双方都可比的区块，并在界面标注。
- `runs.pruneRuns` 把基线 scanId 加入 `referencedRunIds`，基线巡检及其报告不会被 20 次轮换删除。
- 基线只是对比参照，不是「已确认安全/可清理」的授权；界面与文档都写明这一点。
- 基线损坏/被删时，界面提示「基线不可用，请重新设置」，不自动回退到别的巡检。

界面：

- 总览增加「自上次 / 自基线」变化卡：新增发现数（按严重度）、已解决数、新 dirty 仓库数、磁盘变化、入口变化。
- 历史页增加「对比」区：可选起止巡检，默认「上次 → 本次」；基线开关；只读表格。
- 不新增顶级导航。

CLI：

```text
node src/cli.js diff [--from <id>] [--to <id>] [--baseline] [--json]
node src/cli.js baseline set <id> [--label "..."] [--note "..."]
node src/cli.js baseline show
node src/cli.js baseline clear
```

### 4.4 报告分层与机器交接

产物：

| 文件 | 内容 | 目标大小 |
|---|---|---|
| `report.md` | 决策摘要：结论、台账计数、自上次/基线变化、先做/先看、必须保留摘要、覆盖与未知、证据链接 | ≤ 20 KB |
| `evidence.md` | 原报告的全部证据章节与表格（发现明细、清理分级、Git/入口/空间/硬件/AI 数据、限制） | 约 80 KB |
| `handoff.md` | 给人看的交接说明，保持现有结构 | 约 15 KB |
| `handoff.json` | 给 Agent 的稳定 JSON：scanId、版本、计数、新增/已接受/已解决、建议、勿动清单、基线、差异、覆盖 | schema 1 |
| `summary.json` | 巡检级摘要，保持现有用途；不写台账状态，避免历史快照随决策变化 | 约 1 KB |

关键点：

- `evidence.md` 由现有报告章节原样迁移，事实不丢；`report.md` 只做摘要，不新增/改写事实。
- `handoff.json` 用稳定字段，不嵌 HTML；路径列表有上限，完整列表回查 `scan.json`。
- 报告快照在巡检完成和显式导出时生成；台账决策变更后，界面提示「报告是巡检时快照，可重新导出」，不自动改写历史报告。
- `export.report` 同时写 `report.md`、`evidence.md`、`handoff.md`、`handoff.json`；文件名带巡检编号。
- 更新 `pc-audit` 工作流、`docs/WORKFLOW.md`、`README.md` 的产物说明；`pc-optimize` 不受影响。
- 5.0 不保留旧版 83 KB `report.md` 兼容文件；主版本允许破坏性变更，文档与工作流同步改。

### 4.5 修复面扩展

5.0 的修复面扩展遵循 3.4 台账的顺序：先解释、先只读、先可重建；不可逆删除留到看到真实数据后再做。

#### 4.5.1 进程解释（只读）

在进程页与结束计划中展示：

- 父进程链（来自巡检已有数据）；
- 匹配的启动项/计划任务/服务（来自 `processes.startup` 与 `processes.services`）；
- 是否属于 AI Agent 分组、是否受保护、保护原因；
- 进程创建时间与巡检时间的关系；
- 明确写「未读取命令行」。

不改 `Win32_Process.CommandLine`，不新增采集字段；只把已有事实组织成可读的解释。测试用 fixture 覆盖父链、启动项、服务、保护原因四类。

#### 4.5.2 Go 构建缓存

- 空间口径新增 `go-build-cache` 目标（`%LOCALAPPDATA%\go-build`，B 级，缓存类）；`cleanRules` 同步加规则，`trim` 使用已有的 `GoBuild` 枚举。
- 新动作 `cache.go-clean`：
  - `kind: cleanup`、`risk: medium`、`tier: B`；
  - 解析 Go 入口并执行 `go env GOCACHE` 确认实际路径；只允许配置目标内的路径；
  - 计划阶段检查 Go 进程与包管理器忙碌状态；
  - 执行 `go clean -cache`，核验缓存目录大小；不可回滚，但缓存可重建；
  - 永远 `manual`，不进任何自动批次（沿用「缓存清理不进自动批次」的硬规则）。
- 不新增 `go clean -modcache`（模块缓存涉及已下载依赖，影响面更大）。

#### 4.5.3 Delivery Optimization 只读枚举

- 新增只读 PowerShell 脚本，查询 `MSFT_DeliveryOptimizationFile` 的文件数、总大小、状态、是否 pinned；
- 结果进入空间页的只读卡片与 `scan.json` 的新增字段（只增不改）；
- WMI 不可用、非管理员、查询失败时记 `unknown` + `limits`，不记 0；
- **5.0 不提供删除动作**。删除需要单独的 FileId 复核、服务状态检查和高危确认，留到 5.1。

#### 4.5.4 5.1 候选

- Delivery Optimization 删除（高危、不可回滚、需 FileId 复核）；
- Windows Update 缓存/组件存储只读与清理；
- AI 会话归档（先归档、后永久删除；不读正文）；
- 启动项禁用/服务控制（需要单独的安全模型）。

### 4.6 存储与目录

新增数据目录（同样受 `CM_DATA_DIR` 改道）：

```text
state/
  ledger.json          # 当前台账（原子写）
  ledger.log.jsonl     # 用户决策审计（只追加）
  baseline.json        # 固定基线
  ledger.lock          # 跨进程写锁（短持有）
```

- `core/config.js` 的 `DIRS` 增加 `state`；`.gitignore` 加 `state/`。
- 台账写：`writeJsonAtomic` + `ledger.lock`；锁超过 15 秒视为陈旧，二次核对后清理（沿用 `history.lock` 的模式）。
- 台账写入失败不阻塞巡检：`scan.json`、报告、历史照常；日志与界面提示「台账未更新」。
- 损坏的 `ledger.json` 先备份为 `ledger.corrupt-<stamp>.json`，再以空台账启动；不静默丢失原文件。
- 台账不存秘密：只存 findingKey、状态、原因、日期、路径摘要与样本；原因在界面/报告中转义。
- 首次运行：若台账为空且已有最近巡检，界面显示「初始化台账」卡片；把当前发现全部标为 `known`，并可选把当前巡检设为基线。CLI 用 `ledger init --confirm 初始化巡检台账`。

### 4.7 API 与 CLI

新增 API（沿用 token、Host、同源、JSON、CSP 校验）：

```text
GET    /api/ledger                     -> { schema, updatedAt, summary, entries }
POST   /api/ledger/decision            { key, status, reason?, reviewAt? }
POST   /api/ledger/init                { confirmText }
GET    /api/diff?from=<id>&to=<id>     -> diff.json
GET    /api/baseline                   -> { scanId, label, at, note } | null
POST   /api/baseline                   { scanId, label?, note? }
DELETE /api/baseline
GET    /api/scans/:id/evidence.md
GET    /api/scans/:id/handoff.md
GET    /api/scans/:id/handoff.json
```

校验：

- `key` 必须存在于最新巡检的 findings；
- `status` 只能是六种之一；
- `accepted` 必须有原因和复核日期；高风险/数据风险最远 30 天；
- 禁止任意文件路径/键拼接；原因长度 ≤ 500；
- `baseline` 的 scanId 必须是规范编号且巡检存在、未取消。

CLI：

```text
node src/cli.js ledger list [--status ...] [--json]
node src/cli.js ledger set <key> --status known|planned|accepted|resolved --reason "..." [--review-at YYYY-MM-DD]
node src/cli.js ledger init --confirm 初始化巡检台账
node src/cli.js ledger reopen <key>
```

退出码沿用：0 成功、2 用法错误、3 被拒绝、4 自检失败。CLI 与 HTTP 共用 `src/input.js` 的校验，最终把关仍在服务端/存储层。

`/api/state` 增加 `ledger` 摘要与 `apiVersion: 4`；`/api/scans/:id/report.md` 保持现有 Markdown 快照，新增 evidence/handoff 端点。

### 4.8 界面

不新增顶级模块，保持 11 个编号路由：

- **总览**：增加「新增/已知/已接受/已解决」计数与「自上次/自基线」变化卡；高风险已接受项始终显示计数与最近复核日期。
- **下一步建议 → 治理队列**：默认显示 `new/reopened/planned/needsReview`；`known` 折叠；`accepted` 进入「已接受」标签；`resolved` 进入「已解决」标签。每条发现提供「标记已知 / 计划处理 / 接受并复核 / 重新打开」，接受需要原因与日期。
- **历史**：增加对比区与基线设置；复用区块显示「未重测」，不显示为变化。
- **报告与交接**：摘要 / 证据 / 交接三个标签；导出包含四个文件。
- **进程页**：结束计划展示「为什么在这里」与保护原因。
- **空间页**：显示 Go 缓存与 DO 只读卡片；DO 不可读时显示未知与限制。
- 首次运行卡片：初始化台账；说明「台账只影响呈现，不影响安全」。

状态标签、颜色、复核期限提示统一放 `web/shared/labels.js` / `web/shared/phrases.js`，不在视图里硬编码。

### 4.9 工程收尾

5.0 的必要结构收尾（不做 `actions/catalog.js`，它已经拆完）：

- `src/server.js` → `src/http/routes.js`、`src/http/jobs.js`、`src/http/static.js`；服务端只做装配。
- `src/cli.js` → `src/commands/*.js` + 命令表；统一用法输出与退出码。
- `web/js/main.js` 的 store 与 confirm 流程抽出（`web/js/core/store.js`、`web/js/ui/confirm.js`），视图依赖经 ctx 注入。
- `core/config.js` 增加 `state` 目录与 `ledger` 配置键。
- 架构测试更新：新模块归层；`analysis` 仍不得触 I/O；`governance`/`diff` 保持纯函数。

`rules/targets.js` 的唯一数据源收口不在 5.0；留到 5.1 与新增目标一起做，避免把台账和空间重构交叉。

### 4.10 配置

`config/audit.config.json` 新增：

```json
"ledger": {
  "enabled": true,
  "acceptedReviewDays": { "high": 30, "medium": 90, "low": 365, "info": 365 },
  "maxPathsSample": 20
}
```

- `core/config.js` 的 `TOP_LEVEL` 登记 `ledger`，做类型与值域校验；
- 老配置缺少该键时给出明确错误（主版本允许），README/配置示例同步；
- `spaceTargets` 新增 `go-build-cache`；
- `cleanRules` 新增 Go 构建缓存规则；
- 不新增任何秘密、账号、远程配置。

---

## 5. 阶段路线

每个阶段可单独提交；`npm test`、`npm run golden -- check`、`npm run smoke` 必须绿；结构阶段零行为变化；语义阶段差异逐条登记。

### P0 结构收尾（S/M）

- 拆 `server.js` 路由/任务/静态；拆 `cli.js` 命令表；抽 `main.js` 的 store/confirm。
- 增加 `state/` 目录、`ledger` 配置键、`.gitignore`、`CM_DATA_DIR` 覆盖。
- 更新架构测试与文件地图；不改变任何 API/CLI 行为。
- 验收：全量测试数不减少；黄金回放 37 个文件逐字节一致；11 路由冒烟 0 错误。

### P1 治理台账（L）

- 新增 `src/rules/findingKeys.js`（纯身份/摘要）、`src/governance/ledger.js`（纯状态机）、`src/ledgerStore.js`（存储/锁/审计）。
- `scan.js` 在分析后应用台账、写 `state/`；构建 `governance` 视图；不写回 `scan.json`。
- CLI `ledger list/set/init/reopen`；API `GET/POST /api/ledger*`；界面「治理队列」。
- 首次运行初始化卡片。
- 测试：身份稳定、状态转换、自动解决/重开、未测量不解决、接受期限、路径摘要变化、损坏台账、锁竞争、I5 安全不变性。
- 验收：连续两次无变化巡检 → 第二次 0 新增；修复后 → 已解决；回归 → 重新出现；接受高风险 → 默认折叠但计数/附录保留。

**最小可验证切片**：先只做 `findingKeys + ledger 状态机 + ledgerStore + CLI`，用真实巡检跑出「第二次 0 新增」，不碰 UI 与报告；验证成立后再做界面。

### P2 差异与基线（L）

- 新增纯函数 `src/diff/index.js`；`scan.js` 生成 `runs/<id>/diff.json`；`/api/diff` 与 CLI `diff`。
- `state/baseline.json`、`runs.referencedRunIds` 保护基线、基线设置/清除。
- 总览变化卡、历史对比区。
- 测试：不可比区块不产生假增减、路径差异、null 语义、基线轮换保护、任意两次对比、确定性输出。
- 验收：只跑 `agents` 的巡检不会把 git/space 报告为「已解决」；基线在 20 次轮换后仍可读；差异可被 CLI JSON 消费。

### P3 报告分层（M）

- `renderSummary` / `renderEvidence` / `renderHandoffJson`；`export.report` 写四个文件；界面报告三标签。
- 更新 `pc-audit`、`docs/WORKFLOW.md`、README、`docs/CONTRACT.md`。
- 黄金回放更新：`report.md` 拆分、`evidence.md`、`handoff.json`；差异逐条登记。
- 测试：summary ≤ 20 KB、evidence 事实完整、handoff JSON 契约、旧工作流可读新产物。
- 验收：同一巡检的事实条目在 evidence 中不缺失；交接 JSON 能被独立脚本解析；报告页可切换摘要/证据/交接。

### P4 修复面扩展（M，可与 P2/P3 并行）

- 进程解释（只读）接入进程页与计划抽屉；
- Go 缓存目标、cleanRules 规则、`cache.go-clean` 动作、测试；
- DO 只读枚举、空间页卡片、未知/限制处理、PS 语法测试；
- 不新增 DO 删除/系统维护动作。
- 验收：进程计划显示来源与保护原因且不含命令行；Go 缓存计划/执行/核验通过；DO 不可读时是未知不是 0；动作元数据表自检通过。

### P5 发布 5.0（M）

- `version 5.0.0`、`apiVersion 4`、`engineVersion 5.0.0`；`scan.json` schema 保持 2。
- 文档：本规划、ARCHITECTURE（I5、新层）、CONTRACT（ledger/diff/handoff）、WORKFLOW、README、CHANGELOG。
- 真机验证：两次巡检 + 初始化 + 接受 + 修复/解决 + 基线对比 + 报告四件套 + 进程解释 + Go 缓存预演 + DO 只读。
- 验收：全量测试、黄金回放、空/带数据冒烟、CLI/API 契约、真机只读/受控执行全部通过；无安全链回归。

### 依赖

```text
P0 → P1 → P2 → P3 → P5
        └→ P4（只读/空间/动作，和 P2/P3 文件不重叠，可并行）→ P5
```

P1 是 P2/P3 的前置；P4 可以在 P1 后并行，但发布前必须合并验证。

---

## 6. 验证策略

### 6.1 现有手段

- `npm test`：单元/集成、采集器打桩、动作计划/执行、分析/报告、存储、配置。
- `tests/architecture.test.js`：分层与未归层文件；零豁免。
- `npm run golden -- check`：冻结输入上的分析/报告/保护清单/动作可用性逐字节比对。
- `tests/ps-scripts.test.js`：全部 `src/ps/*.ps1` 语法。
- `npm run smoke`：Edge headless 11 路由，空/带数据。

### 6.2 新增测试

| 测试 | 覆盖 |
|---|---|
| `tests/finding-keys.test.js` | 身份稳定、动态 hash、路径归一、摘要变化 |
| `tests/ledger.test.js` | 状态转换、接受期限、自动解决/重开、未测量不解决、部分完成 |
| `tests/ledger-store.test.js` | 原子写、锁、损坏恢复、审计日志、并发 |
| `tests/governance-safety.test.js` | 台账不影响 actions/autofix/guard/keep/coverage |
| `tests/diff.test.js` | 不可比区块、路径差异、null、确定性、上限 |
| `tests/baseline.test.js` | 设置/清除、轮换保护、损坏基线 |
| `tests/report-split.test.js` | summary/evidence/handoff JSON 契约、事实完整 |
| `tests/repair-expansion.test.js` | 进程解释、Go 动作、DO 只读未知语义 |
| `tests/server.test.js` / `tests/cli.test.js` | 新端点/命令、校验、退出码 |

### 6.3 真机验收场景

1. 连续两次无变化巡检：第二次 0 新增，已解决不误报。
2. 只跑 `agents`：git/space 保持已知，不产生「已解决」。
3. 初始化台账：29 条全部 known；总览不再把它们算新增。
4. 接受 `dirty-repos` 30 天：默认视图折叠，页首显示「已接受高风险 1 项」，报告附录保留；新增一个 dirty 仓库后 `needsReview` 回到默认视图。
5. 执行一个可回滚动作（fixture 或真实隔离）：对应发现自动 resolved；回滚/回归后 reopened。
6. 设基线 → 改一个目标 → diff 显示新增/变化；基线巡检在轮换后仍可读。
7. 导出四件套：summary ≤ 20 KB、evidence 完整、handoff.json 可解析。
8. 进程计划显示父链/启动项/服务/保护原因，无命令行。
9. Go 缓存：空间页可见、计划可用、忙碌时阻断、执行后核验；不执行 `-modcache`。
10. DO 只读：可读时显示数量/大小；不可读时 unknown + limit，绝不显示 0。

### 6.4 安全回归

- 动作协议、保护闸门、隔离/回滚、进程结束、PATH 备份、执行锁的代码路径不得被台账/差异改动。
- 台账全部 accepted 与空台账的 `actions.json`、`fix-select-*.json`、`keep` 输出逐字节一致。
- 新增动作（Go）走同一生命周期；缓存清理固定 manual，不进自动批次。
- 新增 API 全部经过 token/Host/同源/JSON 校验；不接受任意路径。
- 新增 PS 脚本只读（DO 枚举）；Go 动作只调用 `go clean -cache`，不经 shell。

---

## 7. 风险与缓解

| 编号 | 风险 | 缓解 |
|---|---|---|
| R1 | 台账变成「静音按钮」 | 高风险接受必须有期限/原因；总览计数与报告附录不消失；I5 测试；路径/严重度变化自动 needsReview |
| R2 | 复用/跳过区块被误判为已解决 | `freshness/status` 门控；partial 保守；不可比区块只记 notMeasured |
| R3 | 报告拆分破坏工作流/交接习惯 | 更新 `pc-audit`、WORKFLOW、README；evidence 保留全部事实；手写 JSON 契约测试 |
| R4 | 台账状态损坏/并发写 | 原子写 + 锁 + 审计日志 + 损坏备份；写失败不阻塞巡检 |
| R5 | Go 缓存清理影响正在构建 | 检查 Go 进程/包管理器忙碌；只清 `GOCACHE`；`-modcache` 不做 |
| R6 | DO WMI 不可读被当成 0 | 明确 unknown + limits；只读；不提供删除 |
| R7 | 范围膨胀 | 5.0 不做 DO 删除/系统维护/定时/多机/AI 会话删除；5.1 再评估 |
| R8 | 黄金基线大改 | 每个阶段单独登记差异；结构阶段零差异；报告拆分单独提交 |
| R9 | 新增界面复杂 | 不新增顶级导航；复用现有表格/抽屉/标签；冒烟覆盖空/带数据 |

---

## 8. 明确不做

- 不做 DO 删除、Windows Update 缓存删除、DISM、TRIM、服务控制、启动项禁用、关机/重启。
- 不做定时/后台巡检、托盘、通知、自启动、自动更新。
- 不做多机/远程、账号、数据库、框架、TypeScript、构建器。
- 不删除 AI 会话/数据库/模型，不读 JSONL/SQLite 正文。
- 不改变 `scan.json` schema 2；不迁移历史 `runs/`。
- 不把台账状态写进 `scan.json` 或 `summary.json` 作为事实；台账是独立治理层。
- 不为了减少提醒而放宽任何保护/确认/审计。

---

## 9. 决定记录

D1–D3 由用户确认（D3 用户无偏好，采用推荐值）；D4–D10 是本方案的默认值，实施前可调整。

| 编号 | 问题 | 决定 | 理由 |
|---|---|---|---|
| D1 | 5.0 主线 | **治理台账 + 修复面扩展（1+2）** | 用户确认；台账解决发现疲劳，修复面解决可解释与覆盖率 |
| D2 | 报告是否拆分 | **摘要 + 证据拆分** | 用户确认；83 KB 全文不适合决策与交接 |
| D3 | 高风险是否允许接受 | **允许，30 天到期复核**（用户无偏好，采用推荐值） | 用户是唯一决策人；但计数/附录/安全闸门不受影响 |
| D4 | 是否做定时/后台巡检 | **不做** | 工具手动触发；避免常驻资源与自动变更面 |
| D5 | 是否新增顶级导航 | **不新增** | 治理队列替换「下一步建议」，差异放总览/历史 |
| D6 | 版本/契约 | **5.0.0、apiVersion 4、scan schema 2** | 治理/差异/交接是独立产物，无需迁移旧巡检 |
| D7 | 修复面范围 | **进程解释 + Go 缓存 + DO 只读**；DO 删除/系统维护留 5.1 | 遵循 3.4 台账「先只读、再讨论删除」的顺序 |
| D8 | 台账存储 | **`state/`，受 `CM_DATA_DIR` 覆盖** | 与 runs/logs/reports 分离；不进版本库 |
| D9 | 首次运行 | **显式初始化，把当前发现标为 known** | 避免 5.0 首扫出现 29 条「新发现」 |
| D10 | 发布门槛 | 全量测试 + 黄金 + 空/带数据冒烟 + 真机 10 场景 + I5 安全回归 | 与 4.0 发布标准一致 |

---

## 10. 进度

| 阶段 | 状态 | 备注 |
|---|---|---|
| P0 结构收尾 | 完成 | `http/{routes,jobs,static,security}`、`commands/*`、`core/store.js`、`ui/confirm.js`、`state/`；黄金 37 文件零差异 |
| P1 治理台账 | 完成 | 状态机/存储/CLI/API/治理队列；真实两次巡检第二次 0 新增 / 29 已知 |
| P2 差异与基线 | 完成 | `diffScans`、`diff.json`、`baselineStore`、轮换保护、总览/执行记录差异面板 |
| P3 报告分层 | 完成 | 摘要 4.0 KB、证据 83 KB、`handoff.json` 40 KB；导出四件套已实测 |
| P4 修复面扩展 | 完成 | Go 缓存动作、进程解释、DO 只读枚举（真机 15 文件/5.47 GiB）；DO 删除留 5.1 |
| P5 发布 5.0 | 完成 | 5.0.0、apiVersion 4、368 测试、黄金 47 文件、空/带数据冒烟、真机验收 |

已知边界：DO 删除、Windows Update/组件存储维护、AI 会话归档仍在 5.1 候选；本版没有新增这些不可逆入口。台账写失败不阻塞巡检；台账不是安全边界，保护闸门不读取它。

---

## 附录 A：新增/修改文件地图

```text
src/
  rules/findingKeys.js         新：稳定键、路径归一、摘要
  governance/ledger.js         新：纯状态机、overlay、摘要（L2 纯函数）
  governance/diff.js           新：纯差异计算（L2 纯函数）
  ledgerStore.js               新：state 读写、锁、审计、损坏恢复（L1）
  diff.js                      新：scan 级 diff 包装（或并入 governance/）
  ps/collect-do.ps1            新：DO 只读枚举
  actions/defs/cache.js        改：cache.go-clean
  collectors/space.js          改：DO 只读卡片/目标
  config.js                    改：DIRS.state、ledger 校验
  scan.js                      改：分析后应用台账、写 diff
  report/                      改：summary/evidence/handoff JSON
  server.js                    改：新端点（P0 拆 http/）
  cli.js                       改：ledger/diff/baseline（P0 拆 commands/）
web/
  js/views/next.js             改：治理队列
  js/views/overview.js         改：变化卡
  js/views/history.js          改：对比/基线
  js/views/report.js           改：三标签
  js/views/processes.js        改：进程解释
  js/views/space.js            改：Go/DO 卡片
  js/core/store.js, ui/confirm.js  新（P0）
  shared/labels.js, phrases.js 改：台账状态/期限
config/
  audit.config.json            改：ledger、go-build-cache
tests/
  finding-keys / ledger / ledger-store / governance-safety / diff / baseline /
  report-split / repair-expansion / server / cli
```

## 附录 B：台账状态与界面文案

| 状态 | 界面文案 | 默认视图 |
|---|---|---|
| new | 新发现 | 展开 |
| known | 已知 | 折叠 |
| planned | 计划处理 | 置顶 |
| accepted | 已接受（到期复核） | 默认隐藏，页首计数 |
| resolved | 已解决 | 已解决区 |
| reopened | 重新出现 | 展开 |

派生提示：

- 「范围变化，需复核」：路径摘要或严重度变化；
- 「复核到期」：`reviewAt` 已过；
- 「未重测」：所属区块本次复用/跳过/取消；
- 「来自上次巡检」：区块 `reusedFrom` 非空。

## 附录 C：验收清单

- [ ] 第二次无变化巡检：0 新增，已知数稳定。
- [ ] 只跑部分阶段：未测区块不产生假解决。
- [ ] 修复后自动解决；回滚/回归后重新出现。
- [ ] 接受高风险：30 天到期、计数/附录保留、路径变化需复核。
- [ ] 基线设置/轮换保护/对比正确。
- [ ] 报告 summary ≤ 20 KB，evidence 事实完整，handoff.json 通过契约。
- [ ] 进程解释不含命令行。
- [ ] Go 缓存只读/计划/执行/核验；忙碌阻断；不进自动批次。
- [ ] DO 只读 unknown 语义正确，无删除入口。
- [ ] 台账不影响 actions/autofix/guard/keep/coverage。
- [ ] 全量测试、黄金回放、空/带数据冒烟、真机 10 场景通过。
