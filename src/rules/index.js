'use strict';
// 规则层入口：路径守卫（纯函数）+ 清理目录（数据）+ 只读评估。
// 本层不执行任何变更；动作层若要用它，必须在执行前再跑一次 assessDeletion（最后一道判断）。

const PG = require('./pathguard');
const CR = require('./cleanRules');
const AS = require('./assess');
const AI = require('./aiData');
const BAT = require('./battery');
const U = require('../util');

/** 通用否决项（与既有 staticCheck 的 hits 同形状）。只收录"任何机器上都不该整块搬走/删掉"的形态，
 *  不做肯定式放行：判定范围之外的路径一律不加命中，避免误伤普通项目目录。
 *  kind 故意不放进 guard 的 BYPASSABLE，要放宽必须显式改代码，而不是动作里塞一句 allow。 */
function ruleVetoes(p, { folders = PG.knownFolders() } = {}) {
  const np = U.norm(p);
  const hits = [];
  const local = folders.localAppData;
  if (local) {
    const pre = local + '\\packages\\';
    if (np === local + '\\packages') {
      hits.push({ kind: 'packaged', reason: '这是 UWP/MSIX 包数据容器本身，只能清包内子项，不能整块搬走/删除' });
    } else if (np.startsWith(pre)) {
      const rest = np.slice(pre.length);
      if (rest && !rest.includes('\\')) hits.push({ kind: 'packaged', reason: `这是包的数据根目录 ${rest}，只能清包内子项，不能整包搬走/删除` });
    }
  }
  if (/\\scoop\\apps\\[^\\]+\\current$/.test(np)) hits.push({ kind: 'scoopCurrent', reason: '这是 scoop 正在使用的 current 版本目录（动它会让在用版本变孤儿）' });
  if (/\\steamapps$/.test(np)) hits.push({ kind: 'steamLibrary', reason: '这是 Steam 库根 steamapps，只允许动其下 shadercache 等具体子项' });
  if (PG.isSecretStore(np)) hits.push({ kind: 'secret', reason: '路径命中密钥/凭据存储目录，改名、移动、删除一律不做' });
  return hits;
}

module.exports = {
  ...PG,
  RULES: CR.RULES, SECTIONS: CR.SECTIONS, ROOTS: CR.ROOTS, SAFETY: CR.SAFETY,
  validateCatalog: CR.validate, byId: CR.byId,
  assess: AS.assess, assessAll: AS.assessAll,
  ruleVetoes,
  AI, BAT,
};

