// 执行记录 → 巡检建议的对应关系（纯函数，前后端共用）。
// 只回答「这条巡检之后，哪些动作成功执行过」；不判断该不该执行、也不改任何建议内容。
// 匹配口径：
//   - 只认 succeeded 且未被回滚的记录；失败/自愈回滚不算完成。
//   - 记录若绑定巡检（record.scanId 或 params.scanId），必须与当前巡检一致。
//   - 执行时间必须不早于当前巡检的完成时间；早于巡检的动作，巡检结果已经反映其现场。
//   - 同一动作+参数多次执行时保留最后一次。

/** JSON 值的稳定表示：对象键排序，数组保序。参数是纯 JSON，不处理循环引用。 */
export function stableValue(v) {
  if (Array.isArray(v)) return v.map(stableValue);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().map(k => [k, stableValue(v[k])]));
  }
  return v;
}

/** 动作 + 参数的匹配键；建议与执行记录的参数写法不同但语义相同时仍能对齐。 */
export function actionKey(actionId, params) {
  return `${String(actionId || '')}:${JSON.stringify(stableValue(params || {}))}`;
}

/**
 * @param {Array<object>} history 执行记录（/api/executions）
 * @param {{id?: string, finishedAt?: string, startedAt?: string}|null} scan 当前巡检
 * @returns {Map<string, {record: object, at: number}>} 匹配键 → 最后一次成功执行
 */
export function executedSinceScan(history, scan) {
  const out = new Map();
  if (!scan || !scan.id) return out;
  const since = Date.parse(scan.finishedAt || scan.startedAt || '');
  if (!Number.isFinite(since)) return out;
  for (const rec of Array.isArray(history) ? history : []) {
    if (!rec || rec.status !== 'succeeded' || rec.rolledBack === true) continue;
    if (rec.scanId && rec.scanId !== scan.id) continue;
    const boundScan = rec.params && rec.params.scanId;
    if (boundScan && boundScan !== scan.id) continue;
    const at = Date.parse(rec.finishedAt || rec.startedAt || '');
    if (!Number.isFinite(at) || at < since) continue;
    const key = actionKey(rec.actionId, rec.params);
    const prev = out.get(key);
    if (!prev || at > prev.at) out.set(key, { record: rec, at });
  }
  return out;
}
