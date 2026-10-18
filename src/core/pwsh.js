'use strict';
// PowerShell 7 执行底座：统一前导设置、UTF-8 编码与超长脚本转 -File。
// 脚本正文从 src/ps/*.ps1 读取（core/ps.js），这里只负责执行方式，保证与 3.x 完全一致。

const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { DIRS } = require('./config');
const { run } = require('./proc');
const { firstLine } = require('./text');

const PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';

const PS_PRELUDE = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  '$OutputEncoding = [Text.UTF8Encoding]::new($false)',
].join('; ') + '\n';

/** 运行 PowerShell 7 脚本（-NoProfile，避开 PythonRouter 等 Profile 副作用）。 */
async function pwsh(script, opts = {}) {
  const full = PS_PRELUDE + script;
  const encoded = Buffer.from(full, 'utf16le').toString('base64');
  const base = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
  if (encoded.length < 24000) {
    return run(PWSH, [...base, '-EncodedCommand', encoded], { encoding: 'utf8', ...opts });
  }
  // 超长脚本写到工具自己的 .tmp 目录（带 BOM），跑完即删。
  await fs.mkdir(DIRS.tmp, { recursive: true });
  const file = path.join(DIRS.tmp, `ps-${process.pid}-${crypto.randomBytes(6).toString('hex')}.ps1`);
  await fs.writeFile(file, '\ufeff' + full, 'utf8');
  try {
    return await run(PWSH, [...base, '-File', file], { encoding: 'utf8', ...opts });
  } finally {
    fs.unlink(file).catch(() => {});
  }
}

/** 运行以 ConvertTo-Json 结尾的脚本并解析。永不 reject：{ok, data, res, error}。 */
async function pwshJson(script, opts = {}) {
  const res = await pwsh(script, opts);
  const text = res.stdout.trim();
  if (res.code !== 0 || !text) {
    return { ok: false, data: null, res, error: res.error || firstLine(res.stderr) || `exit ${res.code}` };
  }
  try {
    return { ok: true, data: JSON.parse(text), res, error: null };
  } catch (e) {
    return { ok: false, data: null, res, error: `JSON parse failed: ${e.message}` };
  }
}

module.exports = { PWSH, PS_PRELUDE, pwsh, pwshJson };
