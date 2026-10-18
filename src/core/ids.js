'use strict';
// 稳定 JSON、哈希与随机 ID（纯计算，无文件访问）。

const crypto = require('crypto');

function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
}

const hash = v => crypto.createHash('sha256').update(typeof v === 'string' ? v : stableStringify(v)).digest('hex');
const randomId = (bytes = 8) => crypto.randomBytes(bytes).toString('hex');

module.exports = { stableStringify, hash, randomId };
