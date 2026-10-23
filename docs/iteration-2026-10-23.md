# 5.1.1 修复记录（2026-10-23）

本记录对应 5.1 两项缓存动作的修复，以及随后 5.2 变化下钻上线前的收口。5.2 的功能说明见 [iteration-5.2-2026-10-23.md](iteration-5.2-2026-10-23.md)。

## 修了什么

- **调用契约**：`cache.do-clean` / `cache.cargo-clean` 统一从 `scan.sections.*.data` 读取现场，遵循 `plan(env, params)`、`execute(env, plan, io)`、`verify(env, plan, result)`，返回 `ok/summary/checks`，不再依赖旧式 `scan.space` 与自由形状返回值。
- **DO（传递优化）**：
  - 巡检只读最多 50 条；计划阶段用 `CM_DO_FULL=1` 重新枚举完整清单，把未固定且缓存字节大于 0 的 `FileId` 与字节写入计划指纹。
  - `expectedGainBytes` 使用 `FileSizeInCache` 合计，不把原始下载大小当释放量；固定文件、计划外文件保留。
  - 非管理员、字段未知、清单不全、ID 重复或含控制字符一律阻断；不自动提权、不停止服务。
  - 执行脚本先整体校验确认集合，再调用 `MSFT_DeliveryOptimizationFile.Delete(fileId, deletePinned=false)`；校验提供程序返回码，局部失败不记成功。
  - 核验完整重新枚举，按计划 `FileId` 是否全部消失判断；不解析中文结果字符串，也不因计划外的新文件误判失败。
- **Cargo**：
  - 补齐 `cargo` / `cargo-cache` 只读检测、注册表缓存目标、动作映射与 Rust 忙碌检测。
  - 计划绑定可信 helper 与当前 `CARGO_HOME`，拒绝目标不一致、链接/重解析点、未完成测量；目录身份、文件数、实测字节与 helper 身份参与指纹。
  - 执行直接调用已验证的 `cargo-cache.exe --remove-dir registry`，显式传入计划的 `CARGO_HOME`，不借助可漂移的子命令解析，不自动安装 helper。
  - 核验 `index/cache/src` 均不存在或完整测得文件数为 0；零字节残留、权限错误、遍历未完、链接均不报成功。保留 `bin`、Git 依赖、项目 `target/` 与 registry 根标记文件。
- **界面冒烟**：台账期望值改为当前巡检的唯一发现集合，不再写死 29；拒绝占用端口；使用本次 Edge 配置目录发布的随机调试端口，显式关闭测试浏览器并核对端口释放。
- **配置与目标表**：`spaceTargets` 新增 `cargo-registry`，`targets.js` 的动作映射同步补齐。

## 验证

- `node --test "tests/*.test.js"`：5.1.1 范围 **426/426 通过**；5.2 增加差异下钻测试后为 **432/432 通过，0 失败 0 跳过**。
- 新增测试：
  - `tests/cache-do-script.test.js`：用 PowerShell 打桩提供程序验证 DO 脚本只按确认 ID 删除、`deletePinned=false`、非零返回码记为失败、完整快照不输出 URL。
  - `tests/cache-safety.test.js`：覆盖两项动作的可用性、计划指纹失效、非管理员/未知/不完整测量阻断、Cargo helper 与 `CARGO_HOME` 绑定、链接与残留核验；**不运行真实清理命令**。
  - `tests/smoke-harness.test.js`：冒烟拒绝占用端口与非法端口，不启动浏览器。
- `npm run smoke`：11 个路由，**0 个 console 错误/异常**，测试浏览器关闭且调试端口释放。
- 黄金回放 `npm run golden -- check`：15/47 个文件有差异，全部可解释：
  - 每个输入（3 次巡检 + 2 个 fixture）的 `analysis.json` 与 `handoff.json` 的 `engineVersion` 从 `5.0.0` 变为 `5.1.1`；
  - 每个输入的 `actions.json` 中两处缓存不可用原因文案随新动作更新；
  - `report.md`、`evidence.md`、`protect-list.md`、`fix-select-*` 与 `policy.json` 无差异。
  该漂移在 5.2 收口时统一刷新本地基线（`.tmp/golden` 不进版本库）。

## 边界

- 本轮没有在真机执行 DO 或 Cargo 清理；DO 需要管理员权限，Cargo 需要已安装的 `cargo-cache.exe`，本工具都不自动提权或安装。
- 两项动作仍是 B 级、`manual`、不可回滚，永远不进自动修复批次；缓存清理不构成删除授权。
- 黄金基线位于本机 `.tmp/golden/`，不随仓库分发；其他机器首次运行需要重新 `freeze` + `run baseline`。
