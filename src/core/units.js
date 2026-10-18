'use strict';
// 字节单位换算（纯函数）。展示用的写法在 web/shared/format.js，这里只有数值换算。

const GiB = 2 ** 30, MiB = 2 ** 20;
const round = (v, digits) => Math.round(v * 10 ** digits) / 10 ** digits;
const toGiB = (b, digits = 2) => b == null ? null : round(Number(b) / GiB, digits);
const toMiB = (b, digits = 2) => b == null ? null : round(Number(b) / MiB, digits);

module.exports = { GiB, MiB, toGiB, toMiB };
