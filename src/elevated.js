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

async function runElevated({ ps1Path, outFile, scanId, signal, timeoutMs = 300000, spawnFn = spawn, tmpDir = U.DIRS.tmp, fsx = require('fs').promises } = {}) {
  if (!ps1Path || path.resolve(ps1Path) !== path.resolve(RELIABILITY_PS1)) return { ok: false, cancelled: false, error: '拒绝运行非仓库 reliability.ps1' };
  if (!outFile || !U.isInside(U.DIRS.tmp, path.resolve(outFile))) return { ok: false, cancelled: false, error: 'OutFile 必须位于本工具 .tmp 目录' };
  if (!tmpDir || !U.isInside(U.DIRS.tmp, path.resolve(tmpDir))) return { ok: false, cancelled: false, error: '脚本暂存目录必须位于本工具 .tmp 目录' };
  if (signal && signal.aborted) return { ok: false, cancelled: false, error: 'aborted before UAC start', timedOut: true };
  const safeId = String(scanId || process.pid).replace(/[^A-Za-z0-9_-]/g, '_');
  const stagedPs1 = path.join(tmpDir, `health-rel-${safeId}.ps1`);
  let staged = false;
  try {
    const source = await fsx.readFile(ps1Path);
    await fsx.mkdir(tmpDir, { recursive: true });
    await fsx.writeFile(stagedPs1, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), source]));
    staged = true;
    const expectedHash = sha256(await fsx.readFile(stagedPs1));
    const sourceHash = sha256(source);
    if (sha256((await fsx.readFile(stagedPs1)).subarray(3)) !== sourceHash || expectedHash !== sha256(await fsx.readFile(stagedPs1))) {
      return { ok: false, cancelled: false, error: '可靠性脚本复制后 SHA-256 校验失败' };
    }

    // Start-Process joins -ArgumentList values into a command line. Quote file
    // paths inside each value, while every PowerShell literal remains single-quoted.
    const args = [
      psLiteral('-NoProfile'), psLiteral('-ExecutionPolicy'), psLiteral('Bypass'),
      psLiteral('-File'), psArgument(stagedPs1), psLiteral('-OutFile'), psArgument(outFile),
    ].join(',');
    const command = `Start-Process -FilePath ${psLiteral(U.PWSH)} -Verb RunAs -Wait -PassThru -ArgumentList @(${args}) | Select-Object -ExpandProperty ExitCode`;
    if (sha256((await fsx.readFile(stagedPs1)).subarray(3)) !== sourceHash) {
      return { ok: false, cancelled: false, error: '启动 UAC 前可靠性脚本 SHA-256 已变化' };
    }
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
          stdout, stderr, error: error || (timedOut ? 'UAC 可靠性采集超时或已取消' : wasCancelled ? 'cancelled' : exitCode === 0 ? null : `可靠性提权进程退出 ${exitCode}`),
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
  } finally {
    if (staged) await fsx.unlink(stagedPs1).catch(() => {});
  }
}

module.exports = { runElevated, psLiteral, psArgument, cancelled, RELIABILITY_PS1 };
