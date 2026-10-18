'use strict';
// 时间与巡检编号（纯函数）。巡检 ID 格式固定为 YYYYMMDD-HHmmss，历史数据与所有正则都依赖它。

const pad = n => String(n).padStart(2, '0');
function stamp(d = new Date()) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
const nowIso = () => new Date().toISOString();

module.exports = { pad, stamp, nowIso };
