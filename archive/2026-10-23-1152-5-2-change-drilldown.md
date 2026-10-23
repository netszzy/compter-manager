# 存档：5.2 变化下钻与 5.1.1 收口

- 存档时间：2026-10-23 11:52 (UTC+8)
- 工作区：`E:\cc\compter_manager`
- 版本：5.1.0 → **5.2.0**（`apiVersion` 4，`scan.json` schema 仍为 2，`diff.json` 仍为 schema 1）
- 提交：`feat: 5.2 变化下钻——仓库与空间目标级差异`（本地提交，未 push）
- 本轮记录：[5.1.1](../docs/iteration-2026-10-23.md)、[5.2](../docs/iteration-5.2-2026-10-23.md)

> 本次提交同时包含上一会话未入库的 **5.1.1** 缓存动作修复，以及本轮 **5.2.0** 变化下钻。`package.json` 在提交前为 5.1.0，因此版本跨度记为 5.1.0 → 5.2.0。

---

## 1. 本次目标与决定

用户要求「迭代更新升级一版」。结合 5.0 的差异只到计数、5.1 已补齐 DO/Cargo 两项缓存动作，本轮选择：

- **主线：变化下钻**——把「自上次相比」从「多了几个发现」下钻到具体工作副本与空间目标；
- **不做新删除入口**：不新增清理动作，不改动作闸门、台账、基线或保护规则；
- **同时收口 5.1.1**：补齐缺失的交接收录，刷新黄金基线，确保 DO/Cargo 修复可追溯；
- **未知优先**：发现截断、仓库状态未知、空间测量未完成时只写「未判定」，不产生「变干净 / 消失 / 已缩小」的假结论。

## 2. 已完成内容

### 2.1 5.1.1 收口（本次一并提交）

- DO / Cargo 动作统一 `plan(env, params)` / `execute(env, plan, io)` / `verify(env, plan, result)`，返回 `ok/summary/checks`；从 `scan.sections.*.data` 读取现场。
- DO：计划阶段完整重查（不受巡检前 50 条限制），按 `FileSizeInCache` 估收益，`FileId` 与字节进入指纹；只删除未固定、计划内文件，`deletePinned=false`，校验提供程序返回码；核验按计划 ID 是否全部消失判断。
- Cargo：绑定可信 `cargo-cache.exe` 与 `CARGO_HOME`，拒绝目标不一致、链接、未完成测量；只清注册表 `index/cache/src`，保留 `bin`、Git 依赖与项目 `target/`；零字节残留或部分失败不报成功。
- 界面冒烟：台账期望值改为当前巡检的唯一发现集合；拒绝占用端口；使用本次 Edge 配置目录的随机调试端口，显式关闭并核对释放。
- 新增 `tests/cache-do-script.test.js`、`tests/cache-safety.test.js`、`tests/smoke-harness.test.js`，不运行真实清理命令。
- 补齐 [docs/iteration-2026-10-23.md](../docs/iteration-2026-10-23.md)。

### 2.2 5.2.0 变化下钻

- `src/governance/diff.js` 新增 `repos`：
  - 新增/不再发现的工作副本；
  - 新增变脏、变干净、新发现即脏、不再发现前有改动；
  - 分支、提交、上游、领先/落后、冲突、stash、Worktree 标记变化；
  - 状态未知单列；发现截断或 `summary.unchecked>0` 时，新增/不再发现只按「至少」计数。
  - 变化/新增/不再发现每类最多 200 条，未知最多 100 条。
- 新增 `spaceTargets`：
  - 逐目标的实际占用变化，最多 30 条；正数表示增长；
  - 只有双方 `complete:true` 且字节非空时才计算差值，否则 `delta:null` 并写 `limits`；
  - 目标新增/移除单独列出。
- `renderSummary` 增加「新增变脏」清单（最多 5 条）与前 3 个空间目标变化。
- `handoff.json` 的 `diff` 增加 `repos` / `spaceTargets`（路径 50、目标 20），字段只增不改。
- CLI `diff` 输出仓库与空间目标明细。
- 执行记录页新增「仓库变化」「空间目标变化（正数表示增长）」表；总览新增「新变脏仓库 / 变干净仓库」芯片、前 3 个空间目标变化和「仓库与空间明细」跳转。
- 文档：`docs/CONTRACT.md` 8.6、`docs/WORKFLOW.md`、`docs/ARCHITECTURE.md`、`README.md`、`CHANGELOG.md` 同步；新增 [docs/iteration-5.2-2026-10-23.md](../docs/iteration-5.2-2026-10-23.md)。

### 2.3 未改变的部分

- `scan.json` schema 2、`apiVersion` 4、`diff.json` schema 1。
- 动作协议、保护闸门、确认短语、隔离/回滚、永久删除、台账 I5 不变量均未修改。
- 未新增定时/后台巡检、服务控制、启动项禁用、Windows Update 清理或 AI 会话删除入口。

## 3. 验证证据

```powershell
cd E:\cc\compter_manager
npm test                              # 432/432 通过，0 失败 0 跳过
npm run golden -- check               # 47/47 文件逐字节一致（基线已刷新）
npm run smoke                         # 11 路由，空数据 0 console 错误
npm run smoke -- --with-data --port 18987  # 11 路由 + 台账初始化，0 console 错误
node src/cli.js diff --from 20261019-113620 --to 20261019-134011  # 仓库级明细正常
```

差异下钻界面另用一对可比较的临时巡检验证（真实服务 + 独立 headless Edge）：

- 构造：一个仓库由干净变脏、一个仓库换分支、npm 缓存 +5 GiB、pip 缓存 −2 GiB；
- 断言：执行记录页出现「仓库变化」「空间目标变化（正数表示增长）」，总览出现「新变脏仓库」芯片与「仓库与空间明细」链接；
- 结果：0 console 错误/异常。

黄金回放说明：5.1.1 遗留漂移仅为 `engineVersion`（analysis/handoff）与两处缓存不可用文案（actions）；5.2 自身只改 `engineVersion` 到 `5.2.0`。刷新本地基线后 47/47 一致；`.tmp/golden` 不进版本库。

## 4. 已知边界

- 差异只比较双方都实测的区块；增量巡检复用 `git` / `space` 时，`repos` / `spaceTargets` 会显示 `comparable:false`，这是有意保守。
- 仓库身份按归一化路径判断；同一路径删除后重建会显示为「变化」，不是「新增」。
- 空间目标只到目标级，不下钻到 `parts` 或单个文件；配置新增/移除目标会以 `added/removed` 出现，不代表清理收益。
- 本版没有执行任何真实 DO/Cargo 清理；DO 需要管理员权限，Cargo 需要已安装且来源可信的 `cargo-cache.exe`，本工具都不自动提权或安装。
- 未跟踪的 `screenshot.png` 是会话前已有文件，未纳入本次提交。
- 本地提交，未 push。

## 5. 关键文件

```text
src/governance/diff.js
src/report/{summary.js,handoff-json.js}
src/commands/diff.js
web/js/views/{history,overview}.js   web/js/main.js
src/actions/defs/cache.js
src/ps/{collect-do,clean-do}.ps1
scripts/smoke-ui.js
tests/{diff,report-split,cache-do-script,cache-safety,smoke-harness}.test.js
docs/{iteration-2026-10-23.md,iteration-5.2-2026-10-23.md,CONTRACT.md,WORKFLOW.md,ARCHITECTURE.md}
CHANGELOG.md  README.md  package.json
```

## 6. 下一版候选

- Windows Update 缓存 / 组件存储只读盘点（清理需要单独的服务模型）。
- AI 会话归档（先归档、核验后再讨论删除；不读正文）。
- 启动项禁用 / 服务控制（需要独立安全模型）。
- 空间目标 `parts` 级差异；仅在确有需要、且能控制 `diff.json` 体积时再做。
- 仍不做：定时/后台巡检、多机/远程、数据库、框架、自动更新。
