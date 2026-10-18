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

// 盘符归一化：'c'、'c:'、'C:' -> 'C:'；非法返回 null（system / health 共用）。
const normLetter = l => {
  const m = /^([A-Za-z]):?$/.exec(String(l || '').trim());
  return m ? `${m[1].toUpperCase()}:` : null;
};

const psQuote = s => `'${String(s).replace(/'/g, "''")}'`;

// 启动项/计划任务的参数可能带密钥：落盘前把常见凭据形态替换为 ***（保留参数名便于辨认用途）。
// 这是黑名单式的尽力而为：短标志、位置参数与环境变量式赋值都要覆盖到，仍可能漏，调用侧要在覆盖限制里写明。
const SECRET_FLAG = /((?:^|\s)(?:--?|\/)(?:token|api[-_]?key|apikey|secret|client[-_]?secret|password|passwd|pass|pwd|p|key|auth|access[-_]?token|bearer|header)(?:[=:]|\s+))("[^"]*"|'[^']*'|[^\s"']+)/gi;
const SECRET_ENVASSIGN = /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|AUTH_KEY)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s"']+)/gi;
// 请求头形态的值若已是 `Bearer/Basic <token>`，交给下面的 Bearer 规则处理，避免打成 `*** ***` 这种双码。
const SECRET_HEADER = /\b(X-Api-Key|X-API-Key|Authorization|Proxy-Authorization)\s*:\s(?!Bearer\s|Basic\s)("[^"]*"|[^\s";]+)/gi;
const SECRET_TOKEN = /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|github_pat|glpat|xox[abpr])[-_][A-Za-z0-9_-]{8,}/g;
function redactSecrets(s) {
  if (s == null) return s;
  return String(s)
    .replace(SECRET_FLAG, '$1***')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/gi, '$1 ***')
    .replace(/(:\/\/)[^\/\s:@]+:[^\/\s@]+@/g, '$1***@')
    .replace(/([?&](?:token|key|apikey|api_key|secret|sig|signature|password|access_token)=)[^&\s"']+/gi, '$1***')
    .replace(SECRET_ENVASSIGN, '$1=***')
    .replace(SECRET_HEADER, '$1: ***')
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

// 盘符 -> 物理盘号 的分区步骤：system.js 与 health.js 逐字复用，避免两处口径漂移。
const PS_PARTITIONS_STEP = String.raw`Step 'partitions' 'Get-Partition（DriveLetter -> DiskNumber）' {
  $out.partitions = @(Get-Partition | Where-Object { "$($_.DriveLetter)" -match '^[A-Za-z]$' } | ForEach-Object {
    [ordered]@{ letter = "$($_.DriveLetter):"; disk = [int]$_.DiskNumber }
  })
}`;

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

module.exports = { arr, round, nonEmpty, truncate, isoNorm, normLetter, psQuote, redactSecrets, PS_STEP_FRAME, PS_PARTITIONS_STEP, stepMap, recordSteps };
