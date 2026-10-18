'use strict';
// 已知大资产分类：只回答"这是什么"。断言分三块——分类正确、不误伤、接线后 tier/actionId 不变。

const test = require('node:test');
const assert = require('node:assert');
const KI = require('../src/rules/knownItems');
const A = require('../src/analysis');

const ENV = {
  USERPROFILE: 'C:\\Users\\tester',
  APPDATA: 'C:\\Users\\tester\\AppData\\Roaming',
  LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
  PUBLIC: 'C:\\Users\\Public',
  PROGRAMDATA: 'C:\\ProgramData',
};
const ctx = extra => KI.context(ENV, extra || {});
const c = (p, o = {}) => KI.classify(p, Object.assign({ context: ctx() }, o));

test('九类已知大资产各自命中', () => {
  const k = ctx();
  const cases = [
    ['C:\\hiberfil.sys', { isDirectory: false }, KI.KIND.HibernationFile],
    ['C:\\pagefile.sys', { isDirectory: false }, KI.KIND.PagingFile],
    ['C:\\swapfile.sys', { isDirectory: false }, KI.KIND.PagingFile],
    ['C:\\Windows.old', { isDirectory: true }, KI.KIND.WindowsOld],
    ['C:\\Users\\tester\\AppData\\Local\\Docker\\wsl\\data\\docker-desktop.vhdx', { isDirectory: false }, KI.KIND.DockerDisk],
    ['C:\\wsl\\Ubuntu\\ext4.vhdx', { isDirectory: false }, KI.KIND.WslDisk],
    ['C:\\Users\\Public\\Documents\\Hyper-V\\Virtual Hard Disks\\vm1.vhdx', { isDirectory: false }, KI.KIND.HyperVDisk],
    ['D:\\VirtualBox VMs\\U22', { isDirectory: true, dirEntries: ['U22.vbox', 'U22.vdi'] }, KI.KIND.VirtualBoxVm],
    ['C:\\Users\\tester\\AppData\\Roaming\\Apple Computer\\MobileSync\\Backup\\00008030', { isDirectory: true }, KI.KIND.PhoneBackup],
    ['C:\\Users\\tester\\.ollama\\models\\manifests', { isDirectory: true }, KI.KIND.AiModels],
    ['C:\\Users\\tester\\.cache\\huggingface\\hub', { isDirectory: true }, KI.KIND.AiModels],
  ];
  for (const [p, o, want] of cases) {
    assert.equal(KI.classify(p, Object.assign({ context: k }, o)).kind, want, p);
  }
  assert.equal(Object.keys(KI.INFO).length, 9, '枚举与标签表一一对应');
  for (const v of Object.values(KI.KIND)) assert.ok(KI.INFO[v].label && KI.INFO[v].marker, `标签缺失：${v}`);
});

test('形态未知时只走不依赖形态的分支', () => {
  assert.equal(c('C:\\Windows.old', { isDirectory: null }).kind, KI.KIND.WindowsOld, 'Windows.old 名字唯一，可按名判定');
  assert.equal(c('C:\\wsl\\Ubuntu\\ext4.vhdx', { isDirectory: null }).kind, KI.KIND.WslDisk, 'ext4.vhdx 只可能是文件');
  assert.equal(c('C:\\wsl\\Ubuntu\\ext4.vhdx', { isDirectory: true }).kind, null, '同名的目录不当成发行版磁盘');
  assert.equal(c('C:\\hiberfil.sys', { isDirectory: true }).kind, null, '同名的目录不当成休眠文件');
  assert.equal(c('D:\\VirtualBox VMs\\U22', { isDirectory: true }).kind, null, '没有子项清单就不判定 VirtualBox');
  assert.equal(c('D:\\VirtualBox VMs\\U22', { isDirectory: null, dirEntries: ['u22.vbox'] }).kind, KI.KIND.VirtualBoxVm);
});

test('不误伤普通路径、高层目录与异常输入', () => {
  const k = ctx({ wslDataPaths: ['C:\\Users\\tester\\wsl\\ubuntu'] });
  const cl = p => KI.classify(p, { context: k });
  assert.equal(cl('C:\\Users').kind, null, '登记路径向上超过两层不算它的容器');
  assert.equal(cl('C:\\Users\\tester\\AppData\\Local\\npm-cache\\_cacache').kind, null);
  assert.equal(cl('C:\\Users\\tester\\AppData\\Local\\pnpm\\store\\v10').kind, null);
  assert.equal(cl('C:\\Users\\tester\\Documents\\models.xlsx').kind, null, '名字里有 model 不算模型权重');
  assert.equal(cl('C:\\Program Files\\X\\pagefile.sys').kind, null, '只有驱动器根的才是分页文件');
  assert.equal(cl('E:\\cc\\compter_manager\\src\\rules').kind, null);
  for (const bad of [null, undefined, '', 0, {}]) assert.equal(KI.classify(bad, { context: k }).kind, null, `异常输入不判定：${bad}`);
});

test('登记的发行版目录与装它的容器都算 WSL 数据', () => {
  const k = ctx({ wslDataPaths: ['C:\\Users\\tester\\wsl-distros\\ubuntu'] });
  assert.equal(KI.classify('C:\\Users\\tester\\wsl-distros\\ubuntu', { context: k }).kind, KI.KIND.WslDisk);
  assert.equal(KI.classify('C:\\Users\\tester\\wsl-distros\\ubuntu\\ext4.vhdx', { context: k }).kind, KI.KIND.WslDisk);
  assert.equal(KI.classify('C:\\Users\\tester\\wsl-distros', { context: k }).kind, KI.KIND.WslDisk, '容器目录本身也说清楚');
  const k2 = ctx();
  assert.equal(KI.classify('C:\\Users\\tester\\AppData\\Local\\wsl\\Ubuntu\\ext4.vhdx', { context: k2 }).kind, KI.KIND.WslDisk, '商店版默认落点不依赖登记表');
});

test('noteWith 只补标签，同一件事不重复说', () => {
  const known = c('C:\\wsl\\Ubuntu\\ext4.vhdx', { isDirectory: false });
  assert.equal(KI.noteWith('WSL 虚拟磁盘，不是普通缓存', known), 'WSL 虚拟磁盘，不是普通缓存');
  assert.equal(KI.noteWith('默认不动', known), '默认不动；识别为WSL 发行版数据');
  assert.equal(KI.noteWith('', c('C:\\hiberfil.sys', { isDirectory: false })), '识别为休眠文件');
  assert.equal(KI.noteWith('需项目级确认', c('E:\\cc\\doctrine', { isDirectory: true })), '需项目级确认');
});

// ---------- 接线：analyze 只加标签，不改归类 ----------

const scanWithWsl = () => ({
  schema: 2, id: 'x', sections: {
    system: { status: 'ok', data: { volumes: [], physicalDisks: [], sharedDiskGroups: [] } },
    devenv: { status: 'ok', data: { tools: [], wsl: { installed: true, distros: [{ name: 'Ubuntu', state: 'Stopped', version: 2, basePath: 'C:\\Users\\tester\\wsl-distros\\ubuntu' }] } } },
    space: {
      status: 'ok',
      data: {
        targets: [{ id: 'wsl', name: 'WSL 数据', category: 'wsl', tier: 'C', path: 'C:\\Users\\tester\\wsl-distros', exists: true, allocatedBytes: 1000, complete: true, denied: 0 }],
        buildDirs: [], buildSummary: [], codexStandalone: { versions: [] },
      },
    },
  },
});

test('analyze：已知项标签写进条目，但 tier、actionId 与可清性判定都不动', () => {
  const a = A.analyze(scanWithWsl(), { protectedPaths: ['C:\\Users\\tester\\wsl-distros'] });
  const item = a.cleanup.tiers[2].items.find(i => i.id === 'wsl');
  assert.ok(item, 'C 级仍按原路径归类');
  assert.equal(item.knownItem, KI.KIND.WslDisk);
  assert.equal(item.actionId, null, '标签不给它带来任何动作');
  assert.equal(item.bytes, 1000, '测量口径不变');
  assert.ok(!/识别为/.test(item.note), '原说明已讲清 WSL，不重复缀语');
  const keep = a.keep.find(k => /其他保护路径/.test(k.title));
  assert.deepEqual(keep.items, ['C:\\Users\\tester\\wsl-distros（识别为 WSL 发行版数据）']);
});

test('analyze：不认识的大目录不带字段也不加话', () => {
  const a = A.analyze(scanWithWsl(), {});
  const item = a.cleanup.tiers[2].items.find(i => i.id === 'wsl');
  assert.equal(item.knownItem, KI.KIND.WslDisk, '登记的发行版目录仍然认识（不依赖 config）');
  const none = a.cleanup.tiers.flatMap(t => t.items).filter(i => i.knownItem === undefined);
  assert.ok(none.length > 0, '未识别条目不写 knownItem');
  assert.ok(none.every(i => !/识别为/.test(String(i.note || ''))));
});
