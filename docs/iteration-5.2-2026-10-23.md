# 5.2.0 迭代记录：变化下钻（2026-10-23）

## 主题

5.0 的差异回答「多了/少了几个发现」，5.1 扩展了可清理的缓存动作；但用户看到「有改动仓库 43 个」时，仍要自己翻 Git 页找是哪一个变了。5.2 把差异下钻到具体对象：

- 哪个工作副本刚变脏、哪个变干净、哪个换了分支/提交；
- 哪个缓存或构建目标变大/变小，变化多少；
- 哪些仓库是新发现的、哪些不再发现；
- 哪些因为发现截断、状态未知或测量未完成而**不能下结论**。

全程只读，不新增删除入口，也不改变动作闸门。`diff.json` 仍为 schema 1，只新增字段。

## 语义

### 仓库级

- 身份：`findingKeys.normalizePath(path)`（反斜杠、去尾分隔、小写），与台账/发现同一套路径归一。
- `changed[].changes`：
  - `dirty`：干净 ↔ 有改动；
  - `tracked` / `untracked` / `conflicts` / `stash`：数值变化；
  - `branch` / `head`：分支或提交变化；
  - `upstream` / `ahead` / `behind`：上游引用或领先落后变化；
  - `worktree`：附加 Worktree 标记变化。
- 新增/不再发现：只有双方 `discovery.truncated=false` 且 `summary.unchecked=0` 才列明细；否则只记 `notMeasuredAdded/notMeasuredRemoved`，文案明确写「至少」。
- `statusOk:false`（或 `dirty:null`）进入 `unknown[]`，不计入「变干净」「不再发现」。
- 兼容更早的巡检：没有 `statusOk` 字段但有布尔 `dirty` 时视为状态成功；不把旧数据整批误判为未知。

### 空间目标级

- 逐目标比较 `space.data.targets[].allocatedBytes`，使用与巡检相同的实际占用口径。
- 只有双方 `complete:true` 且字节非空时才给 `delta`；下界、未知或未完成测量保持 `null`，并写 `limits`。
- `delta > 0` 表示目标增长（对磁盘不利），`delta < 0` 表示缩小；不存在 → 存在/存在 → 不存在也会列出。
- 只做目标级（如 npm-cache 整体），不下钻到 `parts` 或单个文件，避免把大量无意义路径塞进差异。

### 输出与界面

- `diff.json`：`repos`（最多 200 条变化/新增/不再发现，未知最多 100）与 `spaceTargets`（最多 30 条）。
- `handoff.json`：`diff.repos` / `diff.spaceTargets` 为裁剪版（路径 50、目标 20），字段只增不改；旧 `diff.json` 没有这两项时仍可渲染。
- 摘要报告：新增「新发现/不再发现/新增变脏/变干净/状态未知」计数，以及最多 5 条「新增变脏」路径和前 3 个空间目标变化。
- 执行记录页：新增「仓库变化」「空间目标变化（正数表示增长）」表；超过 12 条折叠。
- 总览：芯片标出「新变脏仓库 / 变干净仓库」，指标表列出前 3 个空间目标变化，并提供「仓库与空间明细」跳转。

## 改了哪些文件

- `src/governance/diff.js`：新增 `repos` / `spaceTargets` 纯函数计算、条数上限、未知与截断语义。
- `src/report/summary.js`、`src/report/handoff-json.js`：摘要与机器交接。
- `src/commands/diff.js`：CLI 明细输出。
- `web/js/views/history.js`、`web/js/views/overview.js`、`web/js/main.js`：差异表格、芯片与 `pathText` 注入。
- `tests/diff.test.js`、`tests/report-split.test.js`：新增 6 组边界测试。
- `docs/CONTRACT.md` 8.6、`docs/WORKFLOW.md`、`docs/ARCHITECTURE.md`、`README.md`、`CHANGELOG.md`、`package.json`。

## 验证

- `node --test "tests/*.test.js"`：**432/432 通过，0 失败 0 跳过**。
- `npm run smoke`：11 个路由，0 console 错误/异常，测试浏览器与调试端口正常释放。
- 差异下钻界面：用一对可比较的临时巡检（基于真实巡检改写一个仓库变脏、一个分支变化、npm 缓存 +5 GiB、pip 缓存 −2 GiB）启动真实服务 + 独立 headless Edge，确认执行记录页出现「仓库变化」「空间目标变化（正数表示增长）」、总览出现「新变脏仓库」芯片与「仓库与空间明细」链接，且无 console 错误。
- 黄金回放：刷新本地基线后 `check` 逐字节一致。5.1.1 遗留的漂移只有 `engineVersion`（analysis/handoff）与两处缓存不可用文案（actions），已在 [iteration-2026-10-23.md](iteration-2026-10-23.md) 登记；5.2 自身只改 `engineVersion` 到 `5.2.0`，不改报告/证据/保护清单。

## 边界与已知限制

- 差异只比较双方都实测的区块；增量巡检复用 `git` / `space` 时，这两个下钻对象会显示 `comparable:false`，这是有意保守，不是功能缺失。
- 仓库身份按路径归一；同一仓库在同一路径被删除后重建，会显示为「变化」而不是「新增」。
- 仓库列表受项目发现时间预算影响；截断时只给「至少」计数，不列新增/不再发现明细。
- 空间目标只比较巡检配置里的目标；配置新增/移除目标会以 `added/removed` 出现，属于配置变化，不是清理收益。
- 界面表格默认显示前 12 条，其余折叠；完整内容看 `diff.json` 或 API。
- 本版没有新增或修改任何清理/删除动作，也没有改变台账、基线、协议与保护闸门。
