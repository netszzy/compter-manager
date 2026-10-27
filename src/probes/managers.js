'use strict';
// 只读包管理器忙碌探针（Phase 2 自 actions/guard.js 迁出）：判断 npm/pnpm/pip/uv/winget/msiexec 是否在跑。
// 规则只在 PowerShell 进程里对命令行做匹配，返回值只有 pid 与进程名。

const { psFill } = require('../core/ps');
const U = require('../util');

// 规则文本按 kind 注入 PowerShell 脚本；内容固定，不接受外部输入。
// candidates：名称上可能是该管理器的进程。它们的命令行读不到时不能算"空闲"——提权进程的
// CommandLine 常常是 null，直接过滤掉会让清理与安装并发。
const BUSY_RULES = {
  npm: {
    rule: "($n -eq 'node.exe' -and $c -match 'npm-cli\\.js')",
    candidates: "($n -eq 'node.exe')",
  },
  // pnpm 自带的 node.EXE 位于 pnpm\bin，下面跑的多是普通程序，所以只认 pnpm 自身的入口脚本。
  pnpm: {
    rule: "($n -eq 'pnpm.exe') -or ($n -eq 'node.exe' -and $c -match '[\\\\/]pnpm[\\\\/](bin[\\\\/])?pnpm\\.(c|m)?js')",
    candidates: "($n -eq 'pnpm.exe') -or ($n -eq 'node.exe')",
  },
  pip: {
    rule: "($n -match '^pip[0-9.]*\\.exe$') -or ($n -match '^(python|pythonw|py)[0-9.]*\\.exe$' -and $c -match '-m\\s+pip\\b|[\\\\/]pip[0-9.]*(\\.exe)?[\"\\s]|[\\\\/]pip[\\\\/]__main__')",
    candidates: "($n -match '^pip[0-9.]*\\.exe$') -or ($n -match '^(python|pythonw|py)[0-9.]*\\.exe$')",
  },
  uv: { rule: "($n -eq 'uv.exe' -or $n -eq 'uvx.exe' -or $n -eq 'uvw.exe')", candidates: "($n -in @('uv.exe', 'uvx.exe', 'uvw.exe'))" },
  go: { rule: "($n -eq 'go.exe')", candidates: "($n -eq 'go.exe')" },
  cargo: { rule: "($n -in @('cargo.exe', 'cargo-cache.exe', 'rustc.exe', 'rustup.exe'))", candidates: "($n -in @('cargo.exe', 'cargo-cache.exe', 'rustc.exe', 'rustup.exe'))" },
  winget: { rule: "($n -eq 'winget.exe' -or $n -eq 'appinstallercli.exe')", candidates: "($n -eq 'winget.exe' -or $n -eq 'appinstallercli.exe')" },
  msiexec: {
    rule: "($n -eq 'consent.exe') -or ($n -eq 'msiexec.exe' -and -not ($c -match '(?i)msiexec(\\.exe)?\"?\\s+/v\\s*$'))",
    candidates: "($n -eq 'msiexec.exe') -or ($n -eq 'consent.exe')",
  },
};

function busyScript(kind) {
  const r = BUSY_RULES[kind];
  return psFill('manager-busy', { RULE: r.rule, CANDIDATE: r.candidates });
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
  if (!r.ok || !r.data) return { busy: null, pids: [], procs: [], unknown: [], error: r.error || '查询失败' };
  // ConvertTo-Json 会把单元素数组写成对象；两种形态都收。
  const asArr = v => (Array.isArray(v) ? v : (v && typeof v === 'object' ? [v] : []));
  const procs = asArr(r.data.procs).filter(p => p && Number.isInteger(p.pid));
  const unknown = asArr(r.data.unknown).filter(p => p && Number.isInteger(p.pid));
  if (procs.length) return { busy: true, pids: procs.map(p => p.pid), procs, unknown, error: null };
  // 有候选进程但命令行读不到：无法判定它是不是包管理器，按「未知」返回，调用方会阻断相关清理。
  if (unknown.length) {
    return { busy: null, pids: [], procs: [], unknown,
      error: `有 ${unknown.length} 个候选进程的命令行无法读取（${unknown.map(p => `${p.name}(${p.pid})`).join('、')}），无法确认它们是否在运行包管理器` };
  }
  return { busy: false, pids: [], procs: [], unknown: [], error: null };
}

module.exports = { managerBusy, BUSY_RULES };
