> 历史文档：3.x 的「优化预案」入口已在 4.0 移除（D3）。现在等价用法是 `fix --level safe`；
> 分级表也只剩 off/safe/standard，`aggressive` 已删除（D2）。以下内容仅用于理解旧记录。

# 优化预案：按巡检结果落地优化（兼容入口）

本文件固化 2026-10-15 第一次「根据检测结果落地优化」的做法，以后每次都按这里重复，不必重新判断一遍。

**本质约束**：只有「可回滚、低风险、按现场重新核对过」的改动可以批量自动做；凡是会删除数据、卸载或安装软件、改系统设置、永久释放空间的，一律只给出计划和默认建议，由你逐项确认。

**3.0 兼容契约**：`playbook safe` 不再有独立执行器，单一调用链为 `runPlaybook` → `runFix('safe')`。窗口移除独立优化预案面板，只保留「一键修复」。API / CLI 保留 `playbook safe`，两句确认均可用：`执行安全优化`、`执行安全修复`；内部统一传给 `fix` 的安全级确认短语。CLI JSON 采用 `kind: 'fix'` 形状，不再含 `resolved`、`appeared`、`remaining`；新报告写 `*-fix-safe.md`，不再写 `*-optimize-safe.md`。旧优化记录保留为历史文件。

**3.4 补充**：`process.end` / `process.force-end` 与 `ai.quarantine-old` 永远是逐项确认，不进入任何自动级别。进程结束不可回滚，AI 旧版本隔离可回滚；两者都不会被 `playbook` / `fix --level` 批量执行。

## 一、怎么跑

| 入口 | 预演（只读） | 执行 |
|---|---|---|
| 窗口 | 「下一步建议」页「一键修复」预演 | 兼容预案面板已移除；统一使用一键修复 |
| 命令行 | `node src/cli.js playbook safe --dry-run` | `node src/cli.js playbook safe --confirm 执行安全优化 [--expect '<预演清单 JSON>']`，也接受 `执行安全修复` |
| Claude Code | 工作流 `pc-optimize`，参数 `{ "dryRun": true }` | 工作流 `pc-optimize`（默认执行安全预案并独立复核） |

所有扫描、候选选择、确认、执行、复扫、自愈回滚与报告都由 `runFix('safe')` 负责；候选选择必须与 `fix:safe` 一致。`--expect` 仍可限制只执行预演展示过的动作；不带 `--expect` 的 CLI playbook 依 fix CLI 契约处理。

预演会对 `devenv`、`agents`、`git` 做现场复扫，但这次结果仅在内存使用：不写 `runs/`、不追加 `history.jsonl`、不触发 `keepRuns` 轮换；预演计划也不注册为可执行计划或写入计划文件。确认执行时会重新持久化复扫并重新生成计划，`--expect` 仍只放行预演展示过的动作。

### 2.0 起：一键修复（分级自动修复 + 自愈）

`playbook safe` 仍可用；2.0 起推荐用分级的「一键修复」，它在预案基础上加了**级别**与**每项执行后的复扫自愈**。

| 入口 | 预演（只读） | 执行 |
|---|---|---|
| 窗口 | 「下一步建议」页「一键修复」→ 选级别点「预演」 | 预演抽屉里核对条目、级别、回滚方式，逐字输入该级别的确认短语 |
| 命令行 | `node src/cli.js fix --level safe\|standard --dry-run` | `node src/cli.js fix --level <级别> --confirm <短语> --expect '<预演清单 JSON>'`（预演输出的 `next` 字段就是这条命令） |
| 分级表 | `node src/cli.js fix --policy` | |
| Claude Code | 工作流 `pc-optimize`，`{ "dryRun": true }`；标准级需显式 `{ "level": "standard" }` | |

级别（`config/audit.config.json` 的 `autoFix.level`，默认 `safe`；`off` 只能预演）：

| 级别 | 确认短语 | 自动执行的范围 |
|---|---|---|
| 关闭 off | （只能预演） | 无 |
| 安全 safe | `执行安全修复` | 推荐建议里的 safe 级动作 |
| 标准 standard | `执行标准修复` | safe 级 + 完全可回滚的中风险隔离（不要求推荐；Next.js 的 `.next` 除外） |
| 激进 aggressive | `执行激进修复` | 同 standard，safe 级也不要求推荐；**仍然不含任何 manual 动作** |

动作 → 级别 → 回滚（代码硬规则：install/uninstall/cleanup/purge/env/注册表/服务类、高风险、没有回滚的动作一律「逐项确认」，改配置也提不上来）：

| 动作 | 级别 | 复扫核验 | 回滚 |
|---|---|---|---|
| `export.protect-list` / `export.report` | 安全 | 无（只写 reports/） | 无需回滚 |
| `entry.quarantine-wrapper` | 安全 | agents | 改回原名；原名被占用则拒绝 |
| `entry.quarantine-shadowed` | 安全 | agents | 改回原名；原名被占用则拒绝 |
| `build.quarantine`（Rust `target` 等） | 标准 | git | 从 `<盘符>:\.cm-quarantine\<时间>\<编码路径>` 移回原位置；原位置被占用则拒绝 |
| `build.quarantine`（Next.js `.next`） | **逐项确认**（任何级别） | git | 同上；计划会查命令行引用该项目的进程，有服务在用则阻断 |
| `codex.quarantine-old` | 标准 | agents | 从 `<root>\.cm-quarantine\<时间>` 移回原位置 |
| `git.quarantine-marker` | 标准 | git | `.git.cm-quarantine-*` 改回 `.git`；原位置有新 `.git` 则拒绝 |
| `entry.reinstall`、`entry.remove-duplicate` | 逐项确认 | | 卸载/重装靠重新下载 |
| `cache.*` | 逐项确认 | | 缓存可重新下载，不能逐字节恢复 |
| `quarantine.purge` | 逐项确认 | | 不可回滚 |
| `path.user-clean` | 逐项确认 | | 写回备份的原值；期间被改过则拒绝 |
| `tools.install-*` | 逐项确认 | | 卸载 |

每一项执行后：动作自身核验失败，或复扫该动作的区块失败/出现新的发现（新出现、级别升高、新增对象；本动作改名产生的路径和「已停用包装器」提示除外）→ **自动回滚这一项**并记原因（自愈），继续下一项；自动回滚本身失败 → 停止本批其余动作。修复报告写在 `reports/<时间>-fix-<级别>.md`（含已执行、自愈原因、需要你决定的项目和单独执行命令、回滚命令）。

## 二、发现 → 处理方式对照表

| 巡检发现 | 动作 | 风险 | 预案自动做？ | 默认建议 |
|---|---|---|---|---|
| 命令包装器目标已不存在（如 Gemini） | `entry.quarantine-wrapper`：原地改名 `.disabled-by-compter-manager` | 低 | 是 | 隔离；之后由你决定是否 `entry.reinstall` |
| 旧版本入口被首选入口遮蔽（如 Kimi pnpm\bin 下 0.22.1） | `entry.quarantine-shadowed`：只改名包装器，包文件不动；版本必须**严格低于**首选，且没被首选或其他存活入口（转发/回退 shim）引用 | 低 | 是 | 隔离，让 PATH 上只剩首选入口 |
| 被遮蔽的那份比首选更新 | 不处理（不是旧入口） | — | 否 | 你决定是否改用新版作为首选 |
| 同版本并存的兜底入口（如 dsh 的 npm 版） | 不处理；登记在 `config.entryPolicy.keepShadowed` | — | 否 | 刻意保留，见 MACHINE.md |
| 失效入口已隔离、命令现已缺失 | `entry.reinstall`（npm install -g） | 中 | 否 | 需要这个 CLI 再恢复安装 |
| 非首选的重复安装包（npm prefix / pnpm 全局） | `entry.remove-duplicate`（npm uninstall -g --prefix / pnpm remove -g） | 中 | 否 | 暂缓；入口已唯一时保留旧包也不影响使用 |
| Git 不认的 `.git` 标记（`E:\codex`、`E:\zcode`、`E:\gmcli` 一类孤立 gitdir 文件） | `git.quarantine-marker`：只把 `.git` 改名为 `.git.cm-quarantine-<时间>`，目录内容不动；上层有 `.git`、经过 junction、现场 Git 已能识别、是主仓库 worktree list 登记的路径都拒绝 | 中 | 标准级 | 确认这些目录不是你在用的仓库后隔离 |
| 失效包装器（目标已不存在） | 先 `entry.quarantine-wrapper`，再按需 `entry.reinstall`（修复报告给出单独执行的 plan 命令） | 低 / 中 | 隔离是；重装否 | 需要这个 CLI 再重装 |
| 用户级 PATH 有不存在或重复的目录 | `path.user-clean`：只改 HKCU，先导出备份到 reports/，含变量/移动盘/无法确认的条目保留 | 中 | 否（改注册表） | 不影响命令解析时可以不处理 |
| `code` 等命令指向其他 IDE | 无自动动作（需改系统 PATH，要管理员） | — | 否 | 你决定 `code` 应该指向谁 |
| 有改动的仓库 / 附加 Worktree | `export.protect-list` | 无 | 是 | 只保护、不清理 |
| A 级缓存（npm `_cacache`、pip） | `cache.npm-clean`、`cache.pip-purge` | 中 | 否 | 缓存所在盘有空间压力时才清理 |
| B 级（构建目录、旧 Codex、uv/pnpm prune） | `build.quarantine`、`codex.quarantine-old`、`cache.*-prune` | 中 | 否 | 需要空间时先隔离、观察，再单独永久删除 |
| 隔离目录观察无误 | `quarantine.purge` | 高 | 否 | 只在执行记录页单独确认 |
| 诊断工具缺失（WizTree） | `tools.install-wiztree` | 中 | 否 | 需要可视化盘点时再装 |
| Pane 未安装 | `pane.trial-checklist` | 无 | 否 | 只在无敏感数据的测试仓库试点 |

改动这张表 = 改 `src/autofix.js` 的 `POLICY`、`levelOf`、`itemOverride` 与 `src/analysis.js` 的建议推荐逻辑，并同步本文件；`risks/kinds` 仅供 API 展示，不能决定执行权限。

## 三、为什么这样划线

- **改名隔离 vs 卸载**：改名是同目录、瞬时、文件内容不变，一键改回；卸载要靠重新下载原版本回滚，网络和发布源都可能变。入口问题的本质是「PATH 解析到了不该用的那份」，改名就能解决，不需要删包。
- **同版本并存不动**：两份安装版本相同时多半是刻意兜底（本机 dsh 就是），隔离没有收益。
- **缓存不自动清**：缓存可重新下载，但不能逐字节恢复；磁盘宽裕时为几十 GiB 冒险不划算。磁盘真有压力时，分析层会把第一轮缓存清理改为推荐，但仍要你逐项确认。
- **一次确认的边界**：预案的总确认只覆盖风险为无/低的隔离与导出；中/高风险动作即使将来被推荐，也永远走单独的计划与确认短语。

## 四、回滚

- 窗口「执行记录」里对应条目点「回滚」，输入「回滚 <执行 ID 前 6 位>」。
- 命令行：`node src/cli.js rollback <执行ID> --confirm "回滚 <ID前6位>"`。
- 若原名已被新文件占用，回滚会拒绝而不是覆盖。

## 五、2026-10-15 首次落地记录（摘要）

| 时间 | 动作 | 执行 ID | 结果 | 回滚 |
|---|---|---|---|---|
| 22:12 | 隔离 Gemini 失效入口（3 个包装器），在窗口内由用户执行 | `20ed2d165c2cfe51` | 核验通过，`gemini` 已无入口 | `node src/cli.js rollback 20ed2d165c2cfe51 --confirm "回滚 20ed2d"` |
| 22:26 | 安全预案：隔离 Kimi 旧版 0.22.1 入口（3 个包装器） | `4a9959749e5be604` | 核验通过；新开 pwsh 复核 `Get-Command kimi -All` 只剩 `~\.kimi-code\bin\kimi.exe`，`kimi --version` = 0.36.0 | `node src/cli.js rollback 4a9959749e5be604 --confirm "回滚 4a9959"` |
| 22:26 | 安全预案：导出必须保留清单 | `e39c97542945d790` | `reports/20261015-222626-protect.md` | 无需回滚 |

完整记录：`reports/20261015-222644-optimize-safe.md`。未执行、留给你决定的 15 项及默认建议见该记录「需要你决定」。
