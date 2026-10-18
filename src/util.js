'use strict';
// 过渡层（4.0 Phase 2）：所有实现已拆到 core/*，这里只做聚合 re-export，调用方路径不变。
// Phase 6 删除本文件，届时调用方直接引用 core/*。

// web/shared/ 是 ES 模块，后端经 require(esm) 引用，需要 Node 22.12 起的版本；更低版本只会报费解的
// ERR_REQUIRE_ESM。本模块是服务、CLI、测试与回放脚本最先加载的内部模块，在这里给出明确原因。
{
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 12)) {
    throw new Error(`需要 Node.js 22.12 或更高版本（当前 ${process.versions.node}）：web/shared 共享模块经 require(esm) 加载。`);
  }
}

module.exports = {
  ...require('./core/config'),
  ...require('./core/proc'),
  ...require('./core/pwsh'),
  ...require('./core/git'),
  ...require('./core/fs'),
  ...require('./core/ps'),
  ...require('./core/paths'),
  ...require('./core/units'),
  ...require('./core/text'),
  ...require('./core/ids'),
  ...require('./core/time'),
  ...require('./core/context'),
};
