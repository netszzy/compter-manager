'use strict';

// Narrow UAC launcher for the repository-owned read-only reliability collector.
const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const U = require('./util');

const RELIABILITY_PS1 = path.join(__dirname, 'collectors', 'reliability.ps1');
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
const psLiteral = value => `'${String(value).replace(/'/g, "''")}'`;
const psArgument = value => psLiteral(`"${String(value).replace(/"/g, '""')}"`);
const cancelled = (code, stdout, stderr) => Number(code) === 1223 || /canceled by the user|cancelled by the user|被用户取消/i.test(`${stdout || ''}\n${stderr || ''}`);

async function runElevated({ ps1Path, outFile, scanId, signal, timeoutMs = 300000, spawnFn = spawn, fsx = require('fs').promises } = {}) {
  if (!ps1Path || path.resolve(ps1Path) !== path.resolve(RELIABILITY_PS1)) return { ok: false, cancelled: false, error: '拒绝运行非仓库 reliability.ps1' };
  if (!outFile || !U.isInside(U.DIRS.tmp, path.resolve(outFile))) return { ok: false, cancelled: false, error: 'OutFile 必须位于本工具 .tmp 目录' };
  if (signal && signal.aborted) return { ok: false, cancelled: false, error: 'aborted before UAC start', timedOut: true };
  try {
    const source = await fsx.readFile(ps1Path);
    const sourceHash = sha256(source);
    // 不落暂存脚本：提权进程自己按「这份哈希」重新读仓库脚本，并把校验通过的同一份字节
    // 交给 ScriptBlock 执行。校验之后没有任何可被别人替换的文件中间态。
    const loader = [
      "$ErrorActionPreference = 'Stop'",
      `$src = ${psLiteral(path.resolve(ps1Path))}`,
      `$out = ${psLiteral(path.resolve(outFile))}`,
      `$expect = '${sourceHash}'`,
      '$bytes = [System.IO.File]::ReadAllBytes($src)',
      "$hash = [System.BitConverter]::ToString([System.Security.Cryptography.SHA256]::HashData($bytes)).Replace('-','').ToLowerInvariant()",
      "if ($hash -ne $expect) { Write-Error '可靠性脚本 SHA-256 与校验值不符，已中止'; exit 91 }",
      '$text = [System.Text.Encoding]::UTF8.GetString($bytes)',
      '& ([ScriptBlock]::Create($text)) -OutFile $out',
    ].join('\n');
    const encoded = Buffer.from(loader, 'utf16le').toString('base64');
    // Start-Process joins -ArgumentList values into a command line; base64 only contains [A-Za-z0-9+/=],
    // so it survives the join without quoting tricks.
    const command = `Start-Process -FilePath ${psLiteral(U.PWSH)} -Verb RunAs -Wait -PassThru -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}') | Select-Object -ExpandProperty ExitCode`;
    if (signal && signal.aborted) return { ok: false, cancelled: false, error: 'aborted before UAC start', timedOut: true };

    const result = await new Promise(resolve => {
      const started = Date.now();
      let child, timer, hardTimer, onAbort, stdout = '', stderr = '', timedOut = false, done = false;
      const finish = (code, error = null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (hardTimer) clearTimeout(hardTimer);
        if (signal) signal.removeEventListener('abort', onAbort);
        const inner = /^\s*\d+\s*$/.test(stdout) ? Number(stdout.trim()) : null;
        const exitCode = inner == null ? (code == null ? -1 : code) : inner;
        const wasCancelled = cancelled(exitCode, stdout, stderr);
        resolve({
          ok: !timedOut && !error && !wasCancelled && code === 0 && inner === 0,
          cancelled: wasCancelled,
          code: exitCode,
          stdout, stderr, error: error || (timedOut ? 'UAC 可靠性采集超时或已取消' : wasCancelled ? 'cancelled'
            : exitCode === 0 ? null
              : exitCode === 91 ? '可靠性脚本在读取时与校验值不符（可能被替换），已中止，未执行'
                : `可靠性提权进程退出 ${exitCode}`),
          timedOut, ms: Date.now() - started,
        });
      };
      const stop = () => {
        if (timedOut) return;
        timedOut = true;
        Promise.resolve(U.killTree(child && child.pid)).then(() => {
          // UAC 包装进程结束后，提权子进程仍可能存活；close 永远不来时按超时收尾，别让巡检挂死。
          if (!done) hardTimer = setTimeout(() => finish(-1, '提权可靠性采集未在杀进程后结束'), 5000);
        });
      };
      onAbort = () => stop();
      try {
        child = spawnFn(U.PWSH, ['-NoProfile', '-NonInteractive', '-Command', command], {
          windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e) { finish(-1, e.message || String(e)); return; }
      child.stdout && child.stdout.on('data', d => { if (stdout.length < 65536) stdout += String(d); });
      child.stderr && child.stderr.on('data', d => { if (stderr.length < 65536) stderr += String(d); });
      timer = setTimeout(stop, timeoutMs);
      if (signal) {
        if (signal.aborted) { stop(); }
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      child.on('error', e => finish(-1, e.message || String(e)));
      child.on('close', code => finish(code));
    });
    return result;
  } catch (e) {
    return { ok: false, cancelled: false, error: e.message || String(e), code: -1, timedOut: false };
  }
}

module.exports = { runElevated, psLiteral, psArgument, cancelled, RELIABILITY_PS1 };
