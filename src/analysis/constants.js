'use strict';
const L = require('../../web/shared/labels.js');

const DEFAULT_THRESHOLDS = {
  diskFreeWarnPct: 15, diskFreeWarnGiB: 60, diskFreeRecoverFactor: 1.5, processGroupWarnMiB: 3072,
  hddPowerOnWarnHours: 20000, hddTempWarnC: 55, ssdTempWarnC: 70, gpuTempWarnC: 85,
};
const SEVERITIES = L.SEVERITY_ORDER;
const RISKS = L.RISK_ORDER;

// spaceTargets / parts 的 id 到动作的映射（_npx 故意没有动作）。
const TARGET_ACTION = {
  'npm-cacache': 'cache.npm-clean', 'pip-cache': 'cache.pip-purge', 'uv-cache': 'cache.uv-prune',
  'pnpm-store-c': 'cache.pnpm-prune', 'pnpm-store-e': 'cache.pnpm-prune',
};
const PNPM_STORE = { 'pnpm-store-c': 'c', 'pnpm-store-e': 'e' };
const { BUILD_KIND_LABEL, MANAGER_LABEL, taskStateLabel } = L;
module.exports = { DEFAULT_THRESHOLDS, SEVERITIES, RISKS, TARGET_ACTION, PNPM_STORE, BUILD_KIND_LABEL, MANAGER_LABEL, taskStateLabel };
