'use strict';
// 只读包管理器忙碌探针（Phase 2 自 actions/guard.js 迁出）：判断 npm/pnpm/pip/uv/winget/msiexec 是否在跑。
// 规则只在 PowerShell 进程里对命令行做匹配，返回值只有 pid 与进程名。

const { psFill } = require('../core/ps');
const U = require('../util');

// 规则文本按 kind 注入 PowerShell 脚本；内容固定，不接受外部输入。
const BUSY_RULES = {
  npm: "($n -eq 'node.exe' -and $c -match 'npm-cli\\.js')",
  // pnpm 自带的 node.EXE 位于 pnpm\bin，下面跑的多是普通程序，所以只认 pnpm 自身的入口脚本。
  pnpm: "($n -eq 'pnpm.exe') -or ($n -eq 'node.exe' -and $c -match '[\\\\/]pnpm[\\\\/](bin[\\\\/])?pnpm\\.(c|m)?js')",
  pip: "($n -match '^pip[0-9.]*\\.exe$') -or ($n -match '^(python|pythonw|py)[0-9.]*\\.exe$' -and $c -match '-m\\s+pip\\b|[\\\\/]pip[0-9.]*(\\.exe)?[\"\\s]|[\\\\/]pip[\\\\/]__main__')",
  uv: "($n -eq 'uv.exe' -or $n -eq 'uvx.exe' -or $n -eq 'uvw.exe')",
  go: "($n -eq 'go.exe')",
  cargo: "($n -in @('cargo.exe', 'cargo-cache.exe', 'rustc.exe', 'rustup.exe'))",
  winget: "($n -eq 'winget.exe' -or $n -eq 'appinstallercli.exe')",
  msiexec: "($n -eq 'consent.exe') -or ($n -eq 'msiexec.exe' -and -not ($c -match '(?i)msiexec(\\.exe)?\"?\\s+/v\\s*$'))",
};

function busyScript(kind) {
  return psFill('manager-busy', { RULE: BUSY_RULES[kind] });
}

/**
 * @param {'npm'|'pip'|'uv'|'pnpm'|'go'|'cargo'|'winget'|'msiexec'} kind
 * @returns {Promise<{busy:boolean|null, pids:number[], procs:{pid:number,name:string}[], error:string|null}>}
 *   busy=null 表示查询失败（调用方应按「无法确认」处理）。
 */
async function managerBusy(kind, opts = {}) {
  if (!BUSY_RULES[kind]) throw new Error(`未知的包管理器类型：${kind}`);
  const pwshJson = opts.pwshJson || U.pwshJson;
  const r = await pwshJson(busyScript(kind), {
    timeoutMs: 60000,
    env: { ...process.env, CM_SELF_PID: String(process.pid) },
  });
  if (!r.ok || !r.data) return { busy: null, pids: [], procs: [], error: r.error || '查询失败' };
  const procs = (Array.isArray(r.data.procs) ? r.data.procs : []).filter(p => p && Number.isInteger(p.pid));
  return { busy: procs.length > 0, pids: procs.map(p => p.pid), procs, error: null };
}

module.exports = { managerBusy, BUSY_RULES };
