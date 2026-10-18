'use strict';
// 目录与配置常量。数据目录（runs/logs/reports/.tmp）可用环境变量 CM_DATA_DIR 整体改道，
// 供冒烟测试与 fixture 使用；配置与前端资源始终留在仓库内。

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const DATA_DIR = process.env.CM_DATA_DIR ? path.resolve(process.env.CM_DATA_DIR) : ROOT;
const DIRS = {
  root: ROOT,
  data: DATA_DIR,
  config: path.join(ROOT, 'config'),
  runs: path.join(DATA_DIR, 'runs'),
  logs: path.join(DATA_DIR, 'logs'),
  actions: path.join(DATA_DIR, 'logs', 'actions'),
  reports: path.join(DATA_DIR, 'reports'),
  web: path.join(ROOT, 'web'),
  tmp: path.join(DATA_DIR, '.tmp'),
};
const CONFIG_PATH = path.join(DIRS.config, 'audit.config.json');
// 版本号唯一来源是仓库根目录的 package.json（不含任何依赖，只承载版本与脚本）。
const TOOL_VERSION = require('../../package.json').version;

function loadConfig() {
  let s = fs.readFileSync(CONFIG_PATH, 'utf8');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  return JSON.parse(s);
}

module.exports = { ROOT, DATA_DIR, DIRS, CONFIG_PATH, TOOL_VERSION, loadConfig };
