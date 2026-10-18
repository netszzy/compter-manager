// 前后端共享（浏览器直接 import，后端 require）：不得引用任何模块，不得使用顶层 await。
// 在多处逐字复用的边界声明。只收「整句原样复用」的；嵌在不同句子里、随语境变化的说法留在各自的位置
// （见 docs/refactor-4.0-plan.md 3.2 节：不做全量文案模板化）。

export const SAME_DISK_NOT_BACKUP = '同盘分区互相复制不能抵御物理盘故障';
export const CACHE_NOT_BACKUP = '缓存不是备份；清理后可能需要重新下载，影响离线使用与恢复速度';
