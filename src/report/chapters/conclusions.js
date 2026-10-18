'use strict';
const { CHAPTERS, boldLead, fmtInt, objs, strs } = require('../util.js');

// ---------- 一、结论先看 ----------

function chConclusions(scan, a) {
  const out = [`## ${CHAPTERS[0]}`, ''];
  if (!a) return out.concat(['分析层本次不可用，无法给出结论；请查看第九节的覆盖说明。', '']);
  strs(a.conclusions).forEach((c, i) => out.push(`${i + 1}. ${boldLead(c)}`));
  out.push('');
  const c = a.counts || {};
  out.push(`本次共 ${fmtInt(objs(a.findings).length)} 条发现：高 ${fmtInt(c.findingsHigh || 0)} 条、中 ${fmtInt(c.findingsMedium || 0)} 条，明细见第八节。`, '');
  return out;
}

module.exports = { chConclusions };
