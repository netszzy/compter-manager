'use strict';
const H = require('../_sys-helpers');
const { COMMAND_MAX } = require('./startup-meta.js');

// ---------- 落盘前的脱敏（调用侧补救） ----------
// _sys-helpers.js 的 redactSecrets 是黑名单式，实测漏掉短口令标志与 KEY=值 / 头字段形态。
// 这里在调用侧补上；补不全的部分靠 show() 的口径说明写进报告，不假装已彻底脱敏。
const SECRET_SHORT_FLAG = /((?:^|\s)(?:-{1,2}|\/)(?:p|pass|password|pwd|pw)(?:[=:]\s*|\s+))("[^"]*"|'[^']*'|[^\s"']+)/gi;
const SECRET_KV = /(^|[\s"'(])([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[-_]?key|credential|authorization|access[-_]?key)[A-Za-z0-9_.-]*)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s"']+)/gi;

function redactExtra(s) {
  if (s == null) return s;
  return String(s)
    .replace(SECRET_SHORT_FLAG, '$1***')
    .replace(SECRET_KV, '$1$2$3***');
}

/** 落盘口径：redactSecrets + 本文件补充形态，再截断。链式调用只在这里出现一次，避免各处漏一步。 */
function show(s, max = COMMAND_MAX) {
  return H.truncate(H.redactSecrets(redactExtra(s)), max);
}

// 环境变量大小写无关读取（Windows 上 SystemRoot / systemroot 都可能出现）。
function envGet(env, name) {
  const key = Object.keys(env || {}).find(k => k.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

module.exports = { SECRET_SHORT_FLAG, SECRET_KV, redactExtra, show, envGet };
