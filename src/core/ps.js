'use strict';
// PowerShell 脚本加载器：脚本正文在 src/ps/*.ps1，便于单独做语法检查；执行方式仍由 core/pwsh 负责。
// 少数脚本需要按运行期参数生成正文（进程号、包管理器规则），用 {{NAME}} 占位符替换，
// 替换后的正文与拆分前逐字一致，避免改变 PowerShell 侧的解析与报错位置。

const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'ps');
const cache = new Map();

/** 读取脚本正文（带缓存）。 */
function ps(name) {
  if (!cache.has(name)) cache.set(name, fs.readFileSync(path.join(DIR, `${name}.ps1`), 'utf8'));
  return cache.get(name);
}

/** 读取脚本并按占位符替换；未提供的占位符保持原样（便于测试发现漏传）。 */
function psFill(name, vars = {}) {
  let s = ps(name);
  for (const [k, v] of Object.entries(vars)) s = s.split(`{{${k}}}`).join(String(v));
  return s;
}

/** 全部脚本文件名（供语法检查测试遍历）。 */
function psFiles() {
  return fs.readdirSync(DIR).filter(n => n.toLowerCase().endsWith('.ps1')).sort();
}

module.exports = { PS_DIR: DIR, ps, psFill, psFiles };
