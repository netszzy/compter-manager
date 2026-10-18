'use strict';
const L = require('../../web/shared/labels.js');

const DEFAULT_THRESHOLDS = {
  diskFreeWarnPct: 15, diskFreeWarnGiB: 60, diskFreeRecoverFactor: 1.5, processGroupWarnMiB: 3072,
  hddPowerOnWarnHours: 20000, hddTempWarnC: 55, ssdTempWarnC: 70, gpuTempWarnC: 85,
};
const SEVERITIES = L.SEVERITY_ORDER;
const RISKS = L.RISK_ORDER;

// 目标 id 到动作的映射以 rules/targets.js 为准（4.5 单一目标目录），这里只转出给分析层用。
const { TARGET_ACTION, PNPM_STORE } = require('../rules/targets');
const { BUILD_KIND_LABEL, MANAGER_LABEL, taskStateLabel } = L;
module.exports = { DEFAULT_THRESHOLDS, SEVERITIES, RISKS, TARGET_ACTION, PNPM_STORE, BUILD_KIND_LABEL, MANAGER_LABEL, taskStateLabel };
