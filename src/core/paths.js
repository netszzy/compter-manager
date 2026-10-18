'use strict';
// 路径与进程名归一（纯函数，不做任何 I/O）：分析层、规则层与探针共用同一套口径。
// 这里不引入 fs，也不读取文件，因此 L2 的分析层可以直接依赖。

const path = require('path');
const os = require('os');

function expandPath(p) {
  if (!p) return p;
  const s = String(p).replace(/%([^%]+)%/g, (m, name) => {
    const key = Object.keys(process.env).find(k => k.toLowerCase() === name.toLowerCase());
    return key ? process.env[key] : m;
  });
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) return path.normalize(path.join(os.homedir(), s.slice(1)));
  return path.normalize(s);
}

// 采集到的进程名是 Win32_Process.Name（带 .exe、可能含空格），规则声明的是裸名，
// 两侧都归一再比较，否则占用判定永不命中。
const norm = p => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
const procBase = name => String(name == null ? '' : name)
  .split(/[\\/]/).pop()
  .replace(/\.(exe|cmd|bat|com)$/i, '')
  .trim()
  .toLowerCase();

function isInside(base, target) {
  const b = norm(base), t = norm(target);
  return t === b || t.startsWith(b + '\\');
}

/** 盘符之后的层级数（C:\a\b -> 2）。 */
const depthOf = p => path.resolve(p).slice(3).split(/[\\/]+/).filter(Boolean).length;

module.exports = { expandPath, norm, procBase, isInside, depthOf };
