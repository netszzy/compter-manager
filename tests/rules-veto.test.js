'use strict';
// 规则层否决项接进动作闸门：验证「该拒的拒、普通项目目录不误伤、且不能被 allow 豁免」。
// 全部用纯路径判定 + 不存在的路径，不触真实磁盘内容。

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const R = require('../src/rules');
const guard = require('../src/actions/guard');

const F = R.knownFolders();
const VETO = new Set(['packaged', 'scoopCurrent', 'steamLibrary', 'secret']);
const kindsOf = p => guard.staticCheck(p, { config: {}, scan: null }).map(h => h.kind);

test('包数据根被否决，包内子项不被这一条否决', () => {
  const root = path.join(F.localAppData, 'Packages', 'Foo.Bar_1.2.3.0_x64__abcdefghij123');
  assert.ok(kindsOf(root).includes('packaged'), JSON.stringify(kindsOf(root)));
  const inner = path.join(root, 'LocalCache', 'Roaming', 'Cache');
  assert.ok(!kindsOf(inner).includes('packaged'), JSON.stringify(kindsOf(inner)));
});

test('scoop 在用的 current 目录被否决，旧版本目录不被这一条否决', () => {
  const cur = path.join(F.userProfile, 'scoop', 'apps', 'git', 'current');
  assert.ok(kindsOf(cur).includes('scoopCurrent'));
  assert.ok(!kindsOf(path.join(F.userProfile, 'scoop', 'apps', 'git', '2.40.2')).includes('scoopCurrent'));
});

test('Steam 库根被否决，shadercache 子项不被这一条否决', () => {
  assert.ok(kindsOf('E:/Steam/steamapps').includes('steamLibrary'));
  assert.ok(!kindsOf('E:/Steam/steamapps/shadercache/570').includes('steamLibrary'));
});

test('密钥/凭据存储被否决', () => {
  assert.ok(kindsOf('C:/Users/u/AppData/Local/Microsoft/Credentials/RoamingCache').includes('secret'));
});

test('普通项目目录不会被规则层误伤', () => {
  for (const p of ['E:/cc/9router/.next', 'E:/cc/compter_manager/runs/20261018-055918', 'D:/work/repo/dist']) {
    const hit = kindsOf(p).filter(k => VETO.has(k));
    assert.deepEqual(hit, [], `${p} 不该命中规则层否决：${JSON.stringify(hit)}`);
  }
});

test('否决项不可被动作的 allow 豁免（只有 shallow/protected 可豁免）', async () => {
  const pkgRoot = path.join(F.localAppData, 'Packages', 'Foo.Bar_1.2.3.0_x64__abcdefghij123');
  await assert.rejects(() => guard.assertMutable(pkgRoot, { config: {}, scan: null, allow: [] }),
    (e) => e.code === 'GUARD_REJECTED' && e.kind === 'packaged');
  await assert.rejects(() => guard.assertMutable(pkgRoot, { config: {}, scan: null, allow: ['protected', 'shallow'] }),
    (e) => e.kind === 'packaged', 'allow 列表不应放行规则层否决');
  const cur = path.join(F.userProfile, 'scoop', 'apps', 'git', 'current');
  await assert.rejects(() => guard.assertMutable(cur, { config: {}, scan: null, allow: ['protected', 'shallow'] }),
    (e) => e.kind === 'scoopCurrent');
});

test('ruleVetoes 只输出否决，不含放行语义', () => {
  assert.deepEqual(R.ruleVetoes('E:/cc/9router/.next'), []);
  const rows = R.ruleVetoes('D:/Games/steam/steamapps');
  assert.equal(rows.length, 1);
  assert.ok(rows[0].reason.length > 0 && typeof rows[0].kind === 'string');
});
