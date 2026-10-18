// 前后端共享（浏览器直接 import，后端 require）：不得引用任何模块，不得使用顶层 await。
// 历史趋势指标表：runs/history.jsonl 每行的这些字段参与「与上次相比」。
//   unit    count | bytes
//   upIsBad 数值变大是否是坏事（界面上色用）
//   panel   是否出现在总览的「与上次相比」面板（CLI trend 与趋势发现使用全部指标）

export const TREND_METRICS = Object.freeze([
  { key: 'findings.high', label: '高风险发现', unit: 'count', upIsBad: true, panel: true },
  { key: 'findings.medium', label: '中风险发现', unit: 'count', upIsBad: true, panel: true },
  { key: 'findings.low', label: '低风险发现', unit: 'count', upIsBad: true, panel: false },
  { key: 'dirtyRepos', label: '有改动的仓库', unit: 'count', upIsBad: true, panel: true },
  { key: 'brokenEntries', label: '失效或重复入口', unit: 'count', upIsBad: true, panel: true },
  { key: 'tierABytes', label: 'A 级清理候选', unit: 'bytes', upIsBad: false, panel: true },
  { key: 'tierBBytes', label: 'B 级清理候选', unit: 'bytes', upIsBad: false, panel: false },
  { key: 'memFreeBytes', label: '可用内存', unit: 'bytes', upIsBad: false, panel: false },
  { key: 'health.diskEventErrors', label: '近 7 天磁盘类错误', unit: 'count', upIsBad: true, panel: true },
  { key: 'health.diskEventWarnings', label: '近 7 天磁盘类警告', unit: 'count', upIsBad: true, panel: false },
  { key: 'health.unhealthyDisks', label: '健康异常的物理盘', unit: 'count', upIsBad: true, panel: true },
  { key: 'health.maxHddPowerOnHours', label: '机械盘最长通电小时', unit: 'count', upIsBad: true, panel: false },
  { key: 'health.maxDiskTempC', label: '最高盘温 °C', unit: 'count', upIsBad: true, panel: true },
  { key: 'health.maxGpuTempC', label: 'GPU 温度 °C', unit: 'count', upIsBad: true, panel: false },
].map(m => Object.freeze(m)));
