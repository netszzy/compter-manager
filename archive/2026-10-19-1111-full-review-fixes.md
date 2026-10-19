# 2026-10-19 全量审阅与修复交接

## 目标

用 OCR 委派模式审阅全量代码并修复确认问题。审阅范围是 OCR 列出的 187 个可审文件（测试文件由 OCR 默认排除），覆盖 `src/`、`web/`、`scripts/`、`config/` 与 `.claude/workflows/`。按 core/http、actions、analysis/rules、collectors/ps、report/governance、web 六路并行审阅，再由主线逐条复核、修复并回归。

## 修复摘要

### 保护闸门与回滚

- `src/actions/guard.js`
  - 真实路径也必须是本地盘符绝对路径，阻止 junction/symlink 把目标带到 UNC。
  - realpath 遇权限/IO 错误返回未定并拒绝，不再回退成「最近存在祖先」。
  - `.git` 与祖先目录的读取错误不再当作「没有 .git」；`git rev-parse` 只有明确「不是仓库」才允许无效标记流程。
  - 无效 `.git` 标记闸门拒绝 dubious ownership、权限失败与未知退出码。
- `src/core/git.js`、`src/collectors/git.js`、`src/actions/defs/git.js`
  - 新增统一的 `isNotRepoError()`；采集、计划与核验共用。
  - `git status` / `git ls-files` 输出截断时计数按未知处理。
- `src/actions/index.js`
  - 计划占锁后从盘上重读；`expiresAt` 必须可解析且在最大 TTL 内。
  - 盘上计划重新 `normalize(params)`，模式参数以动作定义为准。
  - 最终执行记录写失败时写旁路结果文件；执行记录读取会合并旁路结果与删除标记。
- `src/actions/quarantine.js`
  - 回滚幂等：已恢复项跳过，半途失败后可重试。
  - `CM_QUARANTINE_ROOT` 拒绝与系统目录相等的情况。
- `src/actions/defs/quarantine.js`
  - 永久删除后源记录更新失败时写 `<execId>.purged.json`，回滚闸门仍能识别「已删除」。

### AI 版本与进程

- `src/collectors/processes/index.js`、`constants.js`
  - 完整进程清单通过 Symbol 键只在内存传递，不进入 `scan.json`。
- `src/collectors/agents.js`
  - 把进程清单传给 AI 数据采集；运行中的版本恢复 `keep=true`。
  - 不再继承 `NODE_OPTIONS`；PATH 中的 UNC/设备路径不传给子进程。
  - 无扩展名但已确认是二进制的入口允许执行 `--version`。
- `src/actions/defs/ai.js`、`codex.js`
  - 运行中/保留窗口内的版本不再被重新算成旧版本。
  - 进程路径读不到时按未定阻断隔离。

### npm 缓存范围

- `npm cache clean --force` 实际删除整个缓存根（含 `_npx`），原计划只展示 `_cacache`。
- 已改为如实覆盖：动作目标为 `npm-cache`，`_npx` 与 `_cacache` 共用 `cache.npm-clean`，计划/保留项明确说明 `_npx` 也会被清空。
- 涉及 `src/actions/defs/cache.js`、`config/audit.config.json`、`src/rules/targets.js`、`src/analysis/suggestions.js`。

### 未知值语义

- `src/history.js`：分析失败的巡检不追加趋势；`metricsOf()` 的发现计数写 `null`。
- `src/governance/diff.js`：分析失败的一侧所有区块不可比，不再产出假 `removed`。
- `src/governance/ledger.js`：`data:null` / `freshness:unknown` 不转 `resolved`；复核日期严格校验；严重度升高后收敛复核上限。
- `src/runs.js`：引用来源读失败时中止轮换；`latestScan()` 跳过已取消巡检。
- `src/analysis/cleanup.js`：空间未采集时 A/B 合计为 `null` 并标下界；有未知项即 `lowerBound=true`。
- `src/analysis/trend.js`：空间下降量不再二次换算；阈值为 0/负数时不再产生无意义发现。
- `src/analysis/findings/path-health.js`：不可纠正错误计数部分未知时保留下界语义；物理盘号未知时 finding id 仍唯一。
- `src/rules/battery.js`：未知状态码不再猜成「未充电」。

### 采集边界

- 注册表 PATH 的 UNC/非本地项不进入子进程 PATH 或 `Get-Command`（`agents`、`devenv`）。
- `distrosUnconfirmed` 覆盖「Lxss 有登记但 wsl.exe 清单为空/不全」。
- 增量复用拒绝无权限、类型变化的目标；构建目录的 denied 参与阈值与完整性。
- 构建目录遍历未完成或有拒绝访问时，不再宣称「没有嵌套 .git」。
- 启动项：HKLM32 RunOnce 使用正确的 StartupApproved 键；`lookupEnabled()` 尊重 `opened`。
- 占用检查保留 PowerShell 实际检查数，不再把 0 回落成「全部检查过」。
- 配置加载校验 `app.port`、`idleExitSeconds`、勿动名单正则与分组正则。

### 服务与前端

- HTTP：body 必须是 JSON 对象；畸形 URL 返回 404；端口参数校验；`/api/ping` 仅 GET。
- 子进程超时：taskkill 失败或子进程不退出时，硬超时收尾，避免任务永久挂起。
- `web/js/main.js`：请求 30 秒超时；切换巡检竞态保护；报告缓存按巡检区分；固定基线参与差异计算。
- 未知值不再画成 0；`freshness` 缺失显示未知；执行/回滚失败后按钮可重试；`drawerBusy` 改为实时 getter。
- 报告：保护清单 `dirty:null` 显示未知；Markdown 行内代码去除换行；构建目录/会话大小统一三态。

### 测试与文档

- 更新受行为变化影响的测试与夹具。
- `tests/review-fixes.test.js` 新增：分析失败历史/差异、空间缺失清理合计、UWP Packages 容器、文件版本与电池状态码。
- `CHANGELOG.md` 增加「未发布（2026-10-19 全量审阅修复）」。

## 验证

- `npm test`：372/372 通过。
- 黄金回放：47/47 文件与基线逐字节一致（行为变化已登记并重生成基线）。
- 架构检查：4/4 通过。
- 界面冒烟（`npm run smoke -- --with-data`）：11 个路由，0 个 console 错误。

## 行为变化提示

- 最新巡检指针会跳过 `aborted` 巡检；取消的巡检仍可在列表中选择查看。
- 空间/构建目录/健康等区块在失败或无数据时新鲜度不再默认为 `measured`。
- `cache.npm-clean` 会清空整个 npm 缓存，包括 `_npx`。
- 执行记录目录可能出现旁路文件 `<execId>.result.json` 或 `<execId>.purged.json`，它们是记录写失败时的恢复依据。

## 仍建议后续处理

- agents 包索引仍会跟随已知安装基内的 symlink/junction，需要按真实路径校验来源。
- 部分 PowerShell 步骤仍用 `SilentlyContinue`，权限错误未完整转成 limit。
- 报告函数省略 `config` 时仍会读磁盘，与「报告层纯函数」契约有偏差。
- 安装/卸载回滚能阻止卸载安装前已存在的包，但还不能识别安装后被用户升级的版本。
- 台账/历史锁仍以 15 秒 mtime 判断陈旧，未复用动作层的 PID+启动时间校验。
