'use strict';
// 子进程底座：不经 shell 运行外部程序，永不 reject；超时杀进程树。

const { spawn } = require('child_process');

function killTree(pid) {
  return new Promise(resolve => {
    if (!pid) return resolve();
    const k = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    // taskkill 也可能卡住（目标处于不可中断等待）；给它一个上限，避免调用方永远挂着。
    const timer = setTimeout(() => { try { k.kill(); } catch { /* ignore */ } resolve(); }, 5000);
    k.on('error', () => { clearTimeout(timer); resolve(); });
    k.on('close', () => { clearTimeout(timer); resolve(); });
  });
}

// 'auto'：大量 NUL 字节视为 UTF-16LE（wsl.exe 等），否则 UTF-8；去掉 BOM。
function decode(buf, encoding = 'auto') {
  if (!buf || !buf.length) return '';
  let enc = encoding;
  if (enc === 'auto') {
    let nul = 0;
    const n = Math.min(buf.length, 512);
    for (let i = 1; i < n; i += 2) if (buf[i] === 0) nul++;
    enc = nul > n / 4 ? 'utf16le' : 'utf8';
  }
  let s = buf.toString(enc);
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  return s;
}

/**
 * 运行外部程序（不经 shell）。永不 reject。
 * @returns {Promise<{code:number, stdout:string, stderr:string, error:string|null, timedOut:boolean, truncated:boolean, ms:number}>}
 */
function run(file, args = [], opts = {}) {
  const {
    timeoutMs = 30000, cwd, env, input, maxBytes = 16 * 1024 * 1024,
    windowsVerbatimArguments = false, encoding = 'auto', signal,
  } = opts;
  const started = Date.now();
  return new Promise(resolve => {
    if (signal && signal.aborted) {
      return resolve({ code: -1, stdout: '', stderr: '', error: 'aborted before start', timedOut: true, truncated: false, ms: 0 });
    }
    let child;
    try {
      child = spawn(file, args, {
        cwd, env: env || process.env, windowsHide: true, windowsVerbatimArguments,
        stdio: [input != null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      return resolve({ code: -1, stdout: '', stderr: '', error: e.message, timedOut: false, truncated: false, ms: 0 });
    }
    const out = [], err = [];
    let outLen = 0, errLen = 0, truncated = false, timedOut = false, done = false, hardTimer = null;
    child.stdout.on('data', d => { if (outLen < maxBytes) { out.push(d); outLen += d.length; } else truncated = true; });
    child.stderr.on('data', d => { if (errLen < maxBytes) { err.push(d); errLen += d.length; } else truncated = true; });
    if (input != null) { child.stdin.on('error', () => {}); child.stdin.end(input); }
    const stop = () => {
      if (timedOut) return;
      timedOut = true;
      Promise.resolve(killTree(child.pid)).then(() => {
        // 杀进程树失败/子进程处于不可中断等待时，close 可能永远不来；到点后按超时收尾，避免调用方永久挂起。
        if (!done) hardTimer = setTimeout(() => finish(-1, `timeout/aborted; process did not exit after kill (${Date.now() - started} ms)`), 5000);
      });
    };
    const timer = setTimeout(stop, timeoutMs);
    const onAbort = () => stop();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const finish = (code, error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (hardTimer) clearTimeout(hardTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({
        code: timedOut ? -1 : code,
        stdout: decode(Buffer.concat(out), encoding),
        stderr: decode(Buffer.concat(err), encoding),
        error: error || (timedOut ? `timeout/aborted after ${Date.now() - started} ms` : null),
        timedOut, truncated, ms: Date.now() - started,
      });
    };
    child.on('error', e => finish(-1, e.message));
    child.on('close', code => finish(code == null ? -1 : code, null));
  });
}

// .cmd/.bat 只能经 cmd.exe 运行。参数只允许安全字符，杜绝注入。
const SAFE_ARG = /^[A-Za-z0-9_.:=\/\\@+,-]+$/;
function runShim(shimPath, args = [], opts = {}) {
  for (const a of args) if (!SAFE_ARG.test(a)) throw new Error(`unsafe shim argument: ${a}`);
  if (/["%^&|<>!]/.test(shimPath)) throw new Error(`unsafe shim path: ${shimPath}`);
  const line = [`"${shimPath}"`, ...args].join(' ');
  // /d 跳过 AutoRun，/v:off 关闭延迟展开（防 !var! 被替换）
  return run(process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe', ['/d', '/v:off', '/s', '/c', `"${line}"`],
    { ...opts, windowsVerbatimArguments: true });
}

// 并发限制器
function pLimit(n) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= n || !queue.length) return;
    active++;
    const { fn, res, rej } = queue.shift();
    Promise.resolve().then(fn).then(res, rej).finally(() => { active--; next(); });
  };
  return fn => new Promise((res, rej) => { queue.push({ fn, res, rej }); next(); });
}

module.exports = { run, runShim, SAFE_ARG, killTree, decode, pLimit };
