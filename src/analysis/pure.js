'use strict';
// 分析层允许使用的纯函数集合：core/* 里不做 I/O 的部分。
// 单独成模块，避免每个分析子模块各写一份，也避免它们去 require util.js（那会间接带上 fs）。
module.exports = {
  ...require('../core/units'),
  ...require('../core/paths'),
  ...require('../core/time'),
  ...require('../core/ids'),
};
