'use strict';
// 发现的稳定身份与对象摘要（纯函数）。台账状态按 findingKey 存，路径集合用摘要判断范围是否变化；
// 不使用 path.resolve，避免相对路径被解析成当前工作目录后产生假变化。
const { hash } = require('../core/ids');

function normalizePath(value) {
  let s = String(value == null ? '' : value).trim();
  if (!s) return '';
  s = s.replace(/\//g, '\\').replace(/\\+/g, '\\');
  if (s.length > 3) s = s.replace(/\\+$/, '');
  return s.toLowerCase();
}

const findingKey = finding => `${finding && finding.section ? finding.section : 'unknown'}:${finding && finding.id ? finding.id : 'unknown'}`;

function normalizedPaths(finding) {
  return [...new Set(((finding && finding.paths) || []).map(normalizePath).filter(Boolean))].sort();
}

function pathDigest(paths) {
  return hash((paths || []).map(normalizePath).sort().join('\n')).slice(0, 16);
}

function pathSummary(finding, maxSample = 20) {
  const paths = normalizedPaths(finding);
  return { pathCount: paths.length, pathsDigest: pathDigest(paths), pathsSample: paths.slice(0, maxSample) };
}

module.exports = { normalizePath, findingKey, normalizedPaths, pathDigest, pathSummary };
