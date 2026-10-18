'use strict';
// 文本清洗（纯函数）：命令行输出、版本号、ANSI 控制符。

function firstLine(s) {
  return String(s || '').trim().split(/\r?\n/)[0] || '';
}

const stripAnsi = s => String(s || '')
  .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');

const VERSION_RE = /\d+\.\d+\.\d+(?:[-.+][0-9A-Za-z.-]+)?/;
const matchVersion = s => { const m = stripAnsi(s).match(VERSION_RE); return m ? m[0] : null; };

module.exports = { firstLine, stripAnsi, VERSION_RE, matchVersion };
