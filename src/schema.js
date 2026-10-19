'use strict';

// Scan contract migrations are read-only: callers may use the returned view, but
// migration must never write back to an older run directory.

const SCAN_SCHEMA = 2;

function migrateScan(scan) {
  if (!scan || typeof scan !== 'object' || Array.isArray(scan)) {
    return { loadError: 'scan.json 不是对象', analysis: { error: 'scan.json 不是对象' } };
  }
  if (scan.schema === SCAN_SCHEMA) return scan;

  const legacySchema = scan.schema === 1 || (scan.schema == null && scan.id && scan.sections);
  if (legacySchema && scan.id && scan.sections && typeof scan.sections === 'object') {
    const sections = Object.fromEntries(Object.entries(scan.sections).map(([id, section]) => {
      if (!section || typeof section !== 'object') return [id, section];
      // 迁移出来的 skipped/error 区块没有本次实测数据，不能标成 measured（下游会把 unknown 当结论）。
      const notMeasured = section.status === 'skipped' || section.status === 'error';
      return [id, {
        ...section,
        freshness: notMeasured ? 'unknown' : section.reusedFrom ? 'user-reuse' : 'measured',
        ...(id === 'space' && section.data && typeof section.data === 'object'
          ? { data: { ...section.data, configHash: null, buildDiscovery: null } }
          : {}),
      }];
    }));
    if (!sections.health) {
      sections.health = {
        status: 'skipped', data: null, evidence: [], errors: [],
        limits: ['schema 1 无 health'], freshness: 'unknown',
      };
    }
    return {
      ...scan,
      schema: SCAN_SCHEMA,
      schemaMigratedFrom: 1,
      options: { ...(scan.options || {}), incremental: false, elevatedReliability: false, trigger: scan.options && scan.options.trigger || 'cli' },
      sections,
    };
  }

  const message = `不支持的 scan schema：${scan.schema == null ? '缺失' : scan.schema}`;
  return { ...scan, loadError: message, analysis: { error: message } };
}

module.exports = { SCAN_SCHEMA, migrateScan };
