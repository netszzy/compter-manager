# 架构：多 Agent 巡检台 5.2

> 读者：要改这个工具的人。想知道「为什么这么分层」「加一个采集器/动作/发现要动哪些文件」看这里；
> 字段级约定看 [CONTRACT.md](CONTRACT.md)，安全边界看 [README.md](../README.md) 与 [CONTRACT.md](CONTRACT.md) 第 7 节。

## 1. 四条不变量（改代码前先读）

1. **只读优先，未知不记 0。** 采集器只读；测不到就是 `null`/`complete:false`，并写进 `limits`/`coverage`，不得用 0 或空数组冒充「检查过、没问题」。
2. **变更必须：计划 → 逐字确认 → 指纹复核 → 闸门 → 执行 → 核验 → 回滚信息。** 任何一步缺失都算 bug，不是「优化」。
3. **拿不准就拒绝。** 保护闸门、WSL/仓库/受保护路径、占用查询的 `conclusive=false`、提权失败，一律按「未定」处理并拒绝变更。
4. **每个事实只定义一次。** 口径、阈值、文案、动作元数据、趋势指标、确认短语各只有一处来源；重复定义视为缺陷。
5. **治理决策只影响呈现。** 台账状态（已知/已接受/已解决等）只影响提醒与默认视图，绝不改变动作可用性、保护闸门、一键修复挑选、勿动清单或采集口径；接受高风险项必须带原因与到期复核日期。

## 2. 分层

层号越小越底层，只能依赖同层或更低层（`tests/architecture.test.js` 静态强制，零豁免）。

| 层 | 目录 | 职责 | 禁止 |
|---|---|---|---|
| L0 | `src/core/*` | 子进程、pwsh、只读 git、文件、纯路径/单位/文本、配置校验、采集上下文 | 依赖任何上层 |
| L1 | `src/rules/`、`src/probes/`、`src/governance/`、`src/schema.js`、`src/version.js`、`src/runs.js`、`src/history.js`、`src/incremental.js`、`src/elevated.js`、`src/ledgerStore.js`、`src/baselineStore.js` | 纯判断（规则、目标表、趋势、台账状态机、差异）、只读探针（遍历/占用/包管理器）、存储与协议 | 依赖编排层 |
| L2 | `src/collectors/`、`src/actions/`、`src/analysis/`、`src/report/` | 采集、变更、分析、渲染 | 采集不得依赖动作/分析/报告；分析不得触到 fs/child_process，也不得依赖采集/动作/报告 |
| L3 | `src/scan.js`、`src/autofix.js` | 编排：巡检流水线与一键修复 | 依赖 L4 |
| L4 | `src/server.js`、`src/cli.js`、`src/input.js`、`src/http/`、`src/commands/`、`src/dev/` | 入口与传输 | — |

共享层 `web/shared/*` 是零依赖 ES 模块（前后端同一份），既不被 `src/` 的分层规则约束，也不得依赖任何 `src/` 模块。

**为什么分析层这么严：** 它要在冻结的巡检数据上重算结论（黄金回放），也要能在没有磁盘访问的环境里跑。允许它 `require('fs')` 就等于允许「结论取决于当前机器状态」，历史对比立刻失真。

## 3. 运行时数据流

```
collectors/*  ──→  scan.sections（原始证据 + limits/errors）
                    │
                    ├─→ analysis/（纯函数）→ scan.analysis（发现、清理分级、建议、覆盖范围）
                    │        ▲
                    │        └─ availability 注入：actions.checkAvailable（唯一闸门）
                    ├─→ governance/ledger（纯函数）+ ledgerStore → state/ledger.json（生命周期）
                    ├─→ governance/diff（纯函数）→ runs/<id>/diff.json
                    ├─→ report/（纯函数）→ report.md（摘要）/ evidence.md / handoff.md / handoff.json
                    └─→ history.jsonl（指标一行，趋势只追加）
actions/defs/* ──→ catalog.js（注册表）→ plan → 确认 → 执行 → 核验 → runs/…/records
```

台账/差异/基线是**独立治理层**：`scan.json` 仍是巡检时刻的纯快照，不回写台账状态；报告摘要与交接 JSON 可以读取治理视图，但动作可用性与闸门完全不读取它们。`diff.json` 在 5.2 增加 `repos` 与 `spaceTargets` 明细，仍只依赖两次巡检的原始区块；截断、状态未知与未完成测量不产生「变干净/消失」结论。

## 4. 目录地图（5.2）

```
src/
  core/          config(含 DIRS/校验) proc pwsh git fs ps paths units text ids time context
  rules/         actionMeta cleanRules targets knownItems knownFolders pathguard assess battery
                 diskPolicy presence skipReasons aiData trend findingKeys
  governance/    ledger（台账状态机/overlay）diff（巡检差异）
  probes/        fswalk（唯一目录遍历）occupancy（占用/进程）managers（包管理器忙碌）
  collectors/    system processes/（index+sampling+startup+…）devenv agents aiData git space health
  actions/       registry catalog _shared defs/（14 族） guard process quarantine index
  analysis/      index constants lib facts cleanup suggestions summary trend pure findings/
  report/        index util summary handoff handoff-json protectList paneChecklist chapters/（9 章）
  http/          routes jobs static security
  commands/      scan list report summary actions fix trend rules ledger diff baseline
  ps/            22 段 PowerShell（core/ps.js 读取；含 collect-do 只读枚举与 clean-do 清理）
  ledgerStore.js baselineStore.js
  runs.js history.js scan.js autofix.js server.js cli.js input.js schema.js version.js elevated.js
web/
  index.html styles.css（@import → styles/4 个）
  js/main.js js/core/store.js js/ui/confirm.js js/views/（11 个视图工厂）
  shared/        sections format measure labels phrases metrics copy
state/           ledger.json ledger.log.jsonl baseline.json（运行时生成，不进版本库）
```

## 5. 加东西要动哪些文件

**新采集器**
1. `web/shared/sections.js` 加 `{id,title}`（顺序即执行顺序）。
2. 新建 `src/collectors/<id>.js`，导出 `run(ctx)`；局部失败用 `ctx.addError`，未知量用 `null` + `ctx.addLimit`。
3. 若需要测量目录：`probes/fswalk.measure`；需要进程/占用：`probes/occupancy`。
4. 分析层要读它：`analysis/facts.js` 加提取函数，`findings/` 里加发现；报告要显示：`report/chapters/`。
5. 测试：`tests/collectors-*.test.js` 用打桩 runner，不触达真实外部程序。

**新动作**
1. `src/rules/actionMeta.js` 登记元数据（kind/risk/tier/refresh/traits/autofix/purgeable）。
2. `src/actions/defs/<族>.js` 写 `def({...})`：`normalize` 校验参数、`available` 纯函数、`plan` 只读重查现场、`execute` 经 `env`、`verify` 复核、需要时 `rollback`。变更型必须给 `confirm`。
3. 需要新脚本：写 `src/ps/*.ps1`，用 `ps('名字')` 读取；带参用 `{{NAME}}` + `psFill`。
4. 测试：`tests/actions.test.js` 用打桩 runner 与 `.tmp` 夹具；注册表自检会拒绝缺确认短语的动作。

**新发现 / 新建议**
- 发现：`analysis/findings/*.js`，稳定 id、`severity/category/section`、`paths`；任何数字缺失都不要补 0。
- 建议：`analysis/suggestions.js` 的 `act()` 只表达意图（actionId/params/label），**不要**在这里判可用性——`analyze()` 会用注入的 `availability` 覆盖。

**新目标目录（缓存/会话/工具数据）**
- 采集：`config/audit.config.json` 的 `spaceTargets`（本机路径）；动作映射与统一视图：`src/rules/targets.js`。
- 只读评估：`src/rules/cleanRules.js`；两侧 id 要对齐，`tests/targets.test.js` 会检查。

## 6. 威胁模型（摘要）

- 只监听 `127.0.0.1`，随机 token 注入 `index.html` 的 `<meta>`，除 `/api/ping` 外全部校验 `X-CM-Token`；校验 `Host` 防 DNS rebinding；写操作校验同源与 Content-Type。
- 命令一律不经 shell（`core/proc.run` 直接 spawn）；`.cmd` 只经 `runShim` 且参数过白名单。
- Git 只读子命令白名单 + `--no-optional-locks` + 中和仓库配置的 filter；不 fetch。
- PowerShell 用 `-NoProfile -NonInteractive`；脚本正文在 `src/ps/`，运行期不改写；带参脚本用占位符替换，值经过数值/枚举校验。
- 已知限制：本机 token 存在 `index.html` 里，能读该文件的同机进程可调用 API；这是「单人本机工具」的既定边界，不承诺多用户隔离。
- 治理状态（`state/`）只存状态、原因、复核日期与路径摘要，不存凭据；同用户进程可以修改它，因此台账不是安全边界，保护闸门也不读取它。

## 7. 验证

| 手段 | 命令 | 覆盖 |
|---|---|---|
| 单元/集成 | `npm test` | 采集器打桩、动作计划/执行、分析与报告、台账/差异/基线、存储、配置校验 |
| 架构棘轮 | `node --test tests/architecture.test.js` | 分层依赖、未归层文件、require 可解析 |
| 黄金回放 | `npm run golden -- check` | 冻结输入上的分析/摘要/证据/交接 JSON/保护清单/动作可用性逐字节比对（47 个文件） |
| 脚本语法 | `node --test tests/ps-scripts.test.js` | 一次 pwsh 调用解析全部 `src/ps/*.ps1` |
| 界面冒烟 | `npm run smoke` | Edge headless 跑 11 个路由，0 console 错误；`--with-data` 覆盖带数据分支 |
| 安全不变性 | `node --test tests/ledger.test.js` | 台账状态不改变 scan 分析与动作判断 |

黄金基线更新只在「登记过的预期变化」时执行：`node scripts/golden-replay.js run baseline`，并在 CHANGELOG 写明差异原因。
