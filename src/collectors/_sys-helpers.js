'use strict';
// system / processes / devenv 三个采集器共用的私有小工具。

const arr = v => (v == null ? [] : Array.isArray(v) ? v : [v]);

const round = (n, d = 2) => (n == null || !Number.isFinite(Number(n)) ? null : Math.round(Number(n) * 10 ** d) / 10 ** d);

const nonEmpty = s => {
  if (s == null) return null;
  const t = String(s).trim();
  return t ? t : null;
};

const truncate = (s, n) => {
  const t = String(s == null ? '' : s);
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

// 统一成 JS toISOString 格式（.NET 'o' 带 7 位小数）。
const isoNorm = s => {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

const psQuote = s => `'${String(s).replace(/'/g, "''")}'`;

// 启动项/计划任务的参数可能带密钥：落盘前把常见凭据形态替换为 ***（保留参数名便于辨认用途）。
const SECRET_FLAG = /((?:^|\s)(?:--?|\/)(?:token|api[-_]?key|apikey|key|secret|client[-_]?secret|password|passwd|pwd|auth|access[-_]?token|bearer)(?:[=:]|\s+))("[^"]*"|'[^']*'|[^\s"']+)/gi;
const SECRET_TOKEN = /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|github_pat|glpat|xox[abpr])[-_][A-Za-z0-9_-]{8,}/g;
function redactSecrets(s) {
  if (s == null) return s;
  return String(s)
    .replace(SECRET_FLAG, '$1***')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/gi, '$1 ***')
    .replace(/(:\/\/)[^\/\s:@]+:[^\/\s@]+@/g, '$1***@')
    .replace(/([?&](?:token|key|apikey|api_key|secret|sig|signature|password|access_token)=)[^&\s"']+/gi, '$1***')
    .replace(SECRET_TOKEN, '***');
}

// PowerShell 分步框架：每步独立 try/catch，结果进 $out.steps，JS 侧据此逐步记证据和覆盖限制，
// 某一步失败不影响其余字段。
const PS_STEP_FRAME = String.raw`
$out = [ordered]@{ steps = [System.Collections.Generic.List[object]]::new() }
function Step([string]$name, [string]$cmd, [scriptblock]$sb) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $err = $null
  try { & $sb } catch { $err = "$($_.Exception.Message)" }
  $out.steps.Add([ordered]@{ name = $name; command = $cmd; ok = ($null -eq $err); ms = [long]$sw.ElapsedMilliseconds; error = $err })
}
function Iso($d) {
  if ($null -eq $d) { return $null }
  return ([datetime]$d).ToUniversalTime().ToString('o')
}
`;

function stepMap(raw) {
  const m = new Map();
  for (const s of arr(raw && raw.steps)) m.set(s.name, s);
  return m;
}

/** 把 PowerShell 分步结果记为证据。子步骤没有独立进程退出码，exitCode 记 null，结果写在 note。 */
function recordSteps(ctx, steps, prefix = '') {
  for (const s of arr(steps)) {
    ctx.addEvidence(`${prefix}${s.name}`, { ms: s.ms }, {
      command: s.command || null,
      note: s.ok ? '成功（同一 pwsh 进程内的步骤）' : `失败：${s.error}`,
    });
  }
}

module.exports = { arr, round, nonEmpty, truncate, isoNorm, psQuote, redactSecrets, PS_STEP_FRAME, stepMap, recordSteps };
