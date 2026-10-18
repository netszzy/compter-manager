'use strict';
// 文件系统小工具：存在性、真实路径、JSON 读写（原子替换）。所有写入都走临时文件再改名。

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

async function exists(p) {
  try { await fsp.lstat(p); return true; } catch { return false; }
}

async function realpathSafe(p) {
  try { return await fsp.realpath(p); } catch { return null; }
}

async function readJson(file, fallback = null) {
  try {
    let s = await fsp.readFile(file, 'utf8');
    if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    return JSON.parse(s);
  } catch { return fallback; }
}

async function writeJsonAtomic(file, obj) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(obj, null, 2), 'utf8');
  await fsp.rename(tmp, file);
}

module.exports = { fsp, exists, realpathSafe, readJson, writeJsonAtomic };
