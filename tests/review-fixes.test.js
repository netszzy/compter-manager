'use strict';
// 全量审阅修复的回归用例：每条都对应一个曾被实测确认的失效，防止改回去。
// 全部只用纯判定、桩化外部程序，或只读真实盘上的既有路径；不执行任何变更动作。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const U = require('../src/util');
const R = require('../src/rules');
const PG = require('../src/rules/pathguard');
const guard = require('../src/actions/guard');
const occupancy = require('../src/probes/occupancy');
const catalog = require('../src/actions/catalog');
const A = require('../src/autofix');

// ---------- 授权链 ----------

test('一键修复执行必须带预演清单（缺 expect 不得执行任何动作）', async () => {
  const calls = [];
  const scanner = { runScan: async () => ({ id: 'FAKE', analysis: { findings: [], suggestions: [{ id: 's', title: 't', recommended: true, actions: [{ actionId: 'build.quarantine', params: { path: 'E:/fake/dist' }, available: true }] }] }, sections: {} }) };
  const actions = {
    createPlan: async (id, p) => ({ planId: 'p1', actionId: id, params: p, blocked: false, confirmPhrase: '隔离构建目录', targets: [{ path: p.path }], prechecks: [], summary: '' }),
    executePlan: async (id, confirmText) => { calls.push(confirmText); return { id: 'e1', status: 'succeeded', verify: { ok: true, checks: [] }, summary: 'ok', undo: null }; },
    rollback: async () => ({ ok: true, summary: 'rb' }),
  };
  const opts = { dryRun: false, confirmText: '执行标准修复', io: { log: () => {} }, scanner, actions, reportsDir: U.DIRS.tmp };
  await assert.rejects(() => A.runFix('standard', opts), e => e.code === 'NO_EXPECT');
  assert.equal(calls.length, 0, '没有预演清单时一次都不该执行');
  // 确认短语的校验仍先于清单校验（顺序是既有契约）
  await assert.rejects(() => A.runFix('standard', { ...opts, confirmText: '执行安全修复' }), e => e.code === 'CONFIRM_MISMATCH');
  assert.equal(calls.length, 0);
});

test('变更型动作必须有确认短语定义（注册层不收 fail-open 默认）', async () => {
  const mutatingKinds = new Set(['quarantine', 'install', 'uninstall', 'cleanup', 'purge', 'env', 'registry', 'service']);
  const missing = catalog.DEFS.filter(d => mutatingKinds.has(d.kind) && typeof d.confirm !== 'function');
  assert.deepEqual(missing.map(d => d.id), [], '存在没有确认短语的变更型动作');
});

test('「是否变更型」只有一个真源：动作目录的 kind 与 id 前缀推导不得漂移', () => {
  const kindSaysNonMutating = d => d.kind === 'launch' || d.kind === 'export';
  const prefixSaysNonMutating = d => /^(launch|open|export|pane)\./.test(d.id);
  const drifted = catalog.DEFS.filter(d => kindSaysNonMutating(d) !== prefixSaysNonMutating(d));
  assert.deepEqual(drifted.map(d => `${d.id}:${d.kind}`), [], 'kind 口径与 id 前缀口径已不一致，服务端互斥判定会漂移');
});

// ---------- 保护闸门 ----------

test('密钥/凭据存储：末段本身也要命中，且 allow 豁免不掉', async () => {
  const roaming = process.env.APPDATA || path.join(U.ROOT, '..');
  const cases = [path.join(roaming, '.aws', 'credentials'), path.join(roaming, '.aws'), path.join(roaming, 'Mozilla', 'Firefox', 'Profiles', 'x', 'logins.json')];
  for (const p of cases) {
    assert.equal(PG.isSecretStore(p), true, `应识别为凭据存储：${p}`);
    await assert.rejects(() => guard.assertMutable(p, { config: U.loadConfig(), scan: null, allow: ['protected', 'shallow'] }),
      e => e.kind === 'secret', `闸门应拒绝：${p}`);
  }
  // 不能因此误伤普通缓存目录
  assert.equal(PG.isSecretStore(path.join(process.env.LOCALAPPDATA || roaming, 'pnpm', 'store', 'v3', 'files', 'a', 'b')), false);
});

test('Windows\\Logs 与 EDP 不再是永远打不中的死规则', () => {
  const F = PG.knownFolders();
  for (const rel of ['Microsoft\\Windows\\Logs', 'Microsoft\\Windows\\Logs\\etl', 'Microsoft\\Windows\\EDP\\cache']) {
    const p = path.join(F.localAppData, rel);
    assert.equal(PG.assessDeletion('cache', p, { folders: F }).allowed, false, `应拒绝：${p}`);
  }
  const edge = path.join(F.localAppData, 'Microsoft', 'Edge', 'User Data', 'Default', 'Cache');
  assert.equal(PG.assessDeletion('cache', edge, { folders: F }).allowed, true, '浏览器缓存不该被这条拦住');
});

test('WSL 数据目录未能确认时，涉及 WSL 形态的路径一律拦下', () => {
  const scan = { sections: { devenv: { data: { wsl: { distrosUnconfirmed: true, distros: [{ name: 'Ubuntu', basePath: null }] } } } } };
  const kinds = guard.staticCheck('E:\\wsl\\data\\ext4.vhdx', { config: {}, scan }).map(h => h.kind);
  assert.ok(kinds.includes('wslUnconfirmed'), JSON.stringify(kinds));
  // 确认过 BasePath 的正常路径不该被这条误伤
  const ok = { sections: { devenv: { data: { wsl: { distros: [{ name: 'Ubuntu', basePath: 'D:\\wsl\\Ubuntu' }] } } } } };
  const kinds2 = guard.staticCheck('E:\\proj\\.next', { config: {}, scan: ok }).map(h => h.kind);
  assert.ok(!kinds2.includes('wslUnconfirmed'), JSON.stringify(kinds2));
});

test('占用与进程检查：看不见不等于没有（conclusive）', async () => {
  const many = Array.from({ length: 600 }, (_, i) => `E:\\cache\\f${i}.bin`);
  const stub = { pwshJson: async () => ({ ok: true, data: { lockers: [], checked: 500 }, error: null }) };
  const r = await occupancy.findLockers(many, stub);
  assert.equal(r.sampled, true);
  assert.equal(r.conclusive, false, '抽样检查的结论对未检查部分不成立');

  const procStub = { pwshJson: async () => ({ ok: true, data: { processes: [{ pid: 1, name: 'svchost.exe', exe: null }], self: 2 } }) };
  const p = await occupancy.processesUnder(['E:\\cache'], procStub);
  assert.equal(p.ok, true);
  assert.equal(p.unknownExe, 1);
  assert.equal(p.conclusive, false, '提权进程的程序路径读不到时，应判为未定而不是「没有进程在运行」');
});

// ---------- 采集与判断口径 ----------

test('规则层的占用判定要能匹配采集到的进程名形状（带 .exe）', async () => {
  const rule = R.RULES.find(x => x.id === 'chrome-cache');
  assert.ok(rule && rule.blockingProcesses.includes('chrome'));
  // 采集侧 Win32_Process.Name 给的是映像文件名，规则声明裸名：两侧归一后必须能对上
  for (const names of [['chrome.exe'], ['chrome'], ['C:\\Program Files\\Google\\Chrome\\chrome.exe']]) {
    const v = await R.assess(rule, { processNames: names, folders: PG.knownFolders() });
    assert.equal(v.status, 'blocked', `${names} 应判为被占用`);
    assert.ok(v.reasons.some(s => s.includes('进程占用')), JSON.stringify(v.reasons));
  }
  const idle = await R.assess(rule, { processNames: ['firefox.exe'], folders: PG.knownFolders() });
  assert.notEqual(idle.status, 'blocked', '无关进程不该拦住它');
});

test('procBase 归一：带后缀、带空格、带路径的进程名都能对齐', () => {
  assert.equal(U.procBase('chrome.exe'), 'chrome');
  assert.equal(U.procBase('Qoder CN.exe'), 'qoder cn');
  assert.equal(U.procBase('C:\\x\\node.EXE'), 'node');
  assert.equal(U.procBase('pnpm.cmd'), 'pnpm');
  assert.equal(U.procBase(null), '');
});

test('worktree 路径闸门：UNC 与非常规形态一律不触碰，本地越界路径只读跟随并标注', () => {
  const G = require('../src/collectors/git');
  const roots = ['E:\\cc'];
  for (const bad of ['\\\\\\\\attacker\\\\share\\\\wt', '\\\\\\\\?\\\\E:\\\\wt', 'relative/wt', '', '   ']) {
    assert.equal(G.worktreeTrust(bad, roots).ok, false, `应拒绝：${bad}`);
  }
  const inside = G.worktreeTrust('E:\\\\cc\\\\repo\\\\.wt', roots);
  assert.equal(inside.ok, true);
  assert.equal(inside.outsideRoots, false);
  const out = G.worktreeTrust('E:\\\\elsewhere\\\\wt1', roots);
  assert.equal(out.ok, true, '真机上 linked worktree 常在发现根之外，保护闸门需要它出现在清单里');
  assert.equal(out.outsideRoots, true);
});

test('worktree 本地 junction 在 lstat 阶段被拒绝，不进入目标', async t => {
  const G = require('../src/collectors/git');
  const base = path.join(U.DIRS.tmp, 'review-git-reparse', `run-${process.pid}-${U.randomId(3)}`);
  const target = path.join(base, 'target');
  const link = path.join(base, 'link');
  fs.mkdirSync(target, { recursive: true });
  try { fs.symlinkSync(target, link, 'junction'); } catch (e) { t.skip(`无法创建 junction：${e.code}`); return; }
  try {
    assert.equal((await G.pathHasReparse(link)).reparse, true);
    assert.equal((await G.pathHasReparse(target)).reparse, false);
  } finally {
    try { fs.rmdirSync(link); } catch { /* 已不存在 */ }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('AI codex-app-server 旧版本根可通过保护闸门，其他 .codex 子目录仍拒绝', async () => {
  const cfg = U.loadConfig();
  const releases = U.expandPath('%USERPROFILE%\\.codex\\packages\\app-server-daemon\\releases\\1.0.0');
  await guard.assertMutable(releases, { config: cfg, scan: null });
  const other = U.expandPath('%USERPROFILE%\\.codex\\packages\\other\\1.0.0');
  await assert.rejects(() => guard.assertMutable(other, { config: cfg, scan: null }), e => e.code === 'GUARD_REJECTED');
});

test('提权可靠性采集的确认由编排层把守，不只是各入口自己校验', async () => {
  const fsx = require('fs');
  const scanner = require('../src/scan');
  const before = fsx.readdirSync(U.DIRS.runs).length;
  await assert.rejects(() => scanner.runScan({ phases: ['health'], elevatedReliability: true }), e => e.code === 'CONFIRM_MISMATCH');
  await assert.rejects(() => scanner.runScan({ phases: ['health'], elevatedReliability: true, elevatedConfirm: '随便写的短语' }), e => e.code === 'CONFIRM_MISMATCH');
  assert.equal(fsx.readdirSync(U.DIRS.runs).length, before, '被拒绝的提权请求不得产生任何巡检产物');
});

test('被取消或读取失败的巡检不能作为未选阶段的复用基线', () => {
  const scanner = require('../src/scan');
  assert.equal(scanner.usablePrevious(null), null);
  assert.equal(scanner.usablePrevious({ loadError: 'corrupt scan.json' }), null);
  assert.equal(scanner.usablePrevious({ aborted: true, sections: {} }), null);
  const ok = { id: '20261019-000000', sections: {} };
  assert.equal(scanner.usablePrevious(ok), ok);
});

test('pathguard：四个缓存根本身不可整目录处置；回收站只认卷根下的顶层 $R/$I 条目', () => {
  const PG = require('../src/rules/pathguard');
  const folders = PG.knownFolders({ USERPROFILE: 'C:\\Users\\u', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
    APPDATA: 'C:\\Users\\u\\AppData\\Roaming', TEMP: 'C:\\Users\\u\\AppData\\Local\\Temp' }, {
    localLow: 'C:\\Users\\u\\AppData\\LocalLow',
  });
  for (const root of [folders.localAppData, folders.roamingAppData, folders.localLow, folders.userTemp].filter(Boolean)) {
    assert.equal(PG.validateCacheContainer(root, folders).allowed, false, `缓存根不可整目录删除：${root}`);
    assert.equal(PG.assessDeletion('cacheContainer', root, { folders }).allowed, false);
  }
  assert.equal(PG.validateCacheContainer(path.join(folders.userTemp, 'sub'), folders).allowed, true);

  const ok = PG.validateRecycleEntry('C:\\$Recycle.Bin\\S-1-5-21-1\\$RAB12.cmd');
  assert.equal(ok.allowed, true);
  assert.deepEqual([ok.volumeRoot, ok.sid, ok.kind, ok.entryKey], ['c:', 's-1-5-21-1', 'R', 'ab12.cmd']);
  for (const bad of [
    'C:\\$Recycle.Bin\\S-1-5-21-1\\$R',
    'C:\\$Recycle.Bin\\S-1-5-21-1\\$X1',
    'C:\\foo\\$Recycle.Bin\\S-1-5-21-1\\$R1',
    'C:\\$Recycle.Bin\\S-1-5-21-1\\sub\\$R1',
  ]) assert.equal(PG.validateRecycleEntry(bad).allowed, false, bad);
});

test('runs 只认规范编号；损坏或自述不一致的最新巡检不挡住更早的有效巡检', async () => {
  const runs = require('../src/runs');
  const dir = path.join(U.DIRS.tmp, `runs-list-${process.pid}-${U.randomId(3)}`);
  const original = U.DIRS.runs;
  const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  fs.mkdirSync(dir, { recursive: true });
  U.DIRS.runs = dir;
  try {
    write('20261019-010000/summary.json', JSON.stringify({ id: '20261019-010000' }));
    write('20261019-010000/scan.json', JSON.stringify({ schema: 2, id: '20261019-010000', sections: {} }));
    write('20261019-020000/summary.json', JSON.stringify({ id: '20261019-020000' }));
    write('20261019-020000/scan.json', '{broken');
    write('not-a-run/summary.json', JSON.stringify({ id: 'not-a-run' }));
    write('20261019-030000/summary.json', JSON.stringify({ id: '20261019-999999' }));
    write('20261019-030000/scan.json', JSON.stringify({ schema: 2, id: '20261019-999999', sections: {} }));
    const list = await runs.listRuns();
    assert.deepEqual(list.map(x => x.id), ['20261019-020000', '20261019-010000']);
    assert.equal(await runs.loadScan('not-a-run'), null);
    assert.equal(await runs.loadScan('20261019-030000'), null, '目录名与内容自述不一致时不能当作这条巡检');
    const latest = await runs.latestScan();
    assert.equal(latest.id, '20261019-010000', '损坏的最新巡检应回退到更早的有效巡检');
  } finally {
    U.DIRS.runs = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('configHash 必须覆盖所有会影响空间测量的配置面（漏一键即改配置不失效）', () => {
  const I = require('../src/incremental');
  const subset = I.spaceConfigSubset(U.loadConfig());
  for (const k of ['spaceTargets', 'spaceDefaults', 'buildScan', 'codexStandalone', 'discoverySkipDirs']) {
    assert.ok(Object.prototype.hasOwnProperty.call(subset, k), `spaceConfigSubset 未纳入 ${k}`);
  }
  for (const k of ['buildDirMinBytes', 'incrementalVolumeQuietGiB', 'incrementalSystemVolumeQuietGiB', 'incrementalMaxAgeHours']) {
    assert.ok(Object.prototype.hasOwnProperty.call(subset.thresholds || {}, k), `thresholds.${k} 未纳入`);
  }
});

test('15 个 StartupSource 枚举名在测试里独立钉住，不得取自被测模块自身', () => {
  const EXPECTED = ['UserRun', 'MachineRun', 'MachineRun32', 'UserStartupFolder', 'CommonStartupFolder',
    'PackagedTask', 'ScheduledTask', 'Service', 'UserRunOnce', 'MachineRunOnce', 'MachineRunOnce32',
    'UserPolicyRun', 'MachinePolicyRun', 'UserWinlogon', 'MachineWinlogon'];
  const P = require('../src/collectors/processes');
  assert.equal(P.MOLE_STARTUP_SOURCES.length, 15);
  assert.deepEqual([...P.MOLE_STARTUP_SOURCES].sort(), [...EXPECTED].sort(), '枚举名集合与观察值不一致');
});

test('永久删除入口由动作目录下发，界面不再自己抄清单', async () => {
  const A = require('../src/actions');
  const catalog = require('../src/actions/catalog');
  const list = await A.listActions(null, U.loadConfig());
  const purgeable = list.actions.filter(a => a.purgeable === true).map(a => a.id).sort();
  assert.deepEqual(purgeable, [...catalog.PURGEABLE].sort(), '/api/actions 的 purgeable 必须与动作目录的 PURGEABLE 一致');
  assert.deepEqual(purgeable, ['ai.quarantine-old', 'build.quarantine', 'codex.quarantine-old']);
});

test('提权路径：脚本读不到时不启动 UAC；启动命令把校验值交给提权进程自行核验', async () => {
  const E = require('../src/elevated');
  const crypto = require('crypto');
  const fs = require('fs');
  const { EventEmitter } = require('events');
  const src = fs.readFileSync(E.RELIABILITY_PS1);
  let spawned = 0;
  const base = { ps1Path: E.RELIABILITY_PS1, outFile: path.join(U.DIRS.tmp, 'cm-elev-test.json'), scanId: 't', spawnFn: () => { spawned++; throw new Error('不该启动'); } };
  const unreadable = await E.runElevated({ ...base, fsx: { readFile: async () => { throw Object.assign(new Error('EACCES: 读不到脚本'), { code: 'EACCES' }); } } });
  assert.equal(unreadable.ok, false);
  assert.match(String(unreadable.error), /EACCES|读不到/);
  assert.equal(spawned, 0, '读不到脚本时不得启动提权进程');

  // 正常路径：命令里编码的 loader 必须带真实哈希、先校验再用同一份字节执行，且不再传 -File
  let command = null;
  const spawnFn = (file, args) => {
    command = args.at(-1);
    const child = new EventEmitter();
    child.pid = 1;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => { child.stdout.emit('data', Buffer.from('0')); child.emit('close', 0); });
    return child;
  };
  const ok = await E.runElevated({ ...base, spawnFn, timeoutMs: 2000 });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.doesNotMatch(command, /'-File'|'-OutFile'/);
  const encoded = command.match(/-EncodedCommand','([A-Za-z0-9+/=]+)'/);
  assert.ok(encoded, command);
  const loader = Buffer.from(encoded[1], 'base64').toString('utf16le');
  const expected = crypto.createHash('sha256').update(src).digest('hex');
  assert.ok(loader.includes(expected), 'loader 必须携带实际字节的 SHA-256');
  assert.match(loader, /exit 91/);
  assert.match(loader, /ScriptBlock\]::Create/);
});

test('磁盘迟滞阈值非法时不得静默关掉告警，恢复系数不得反转方向', () => {  const DP = require('../src/rules/diskPolicy');
  const noted = (L, key) => (L.notes || []).some(n => String(n).includes(key));
  for (const th of [{ diskFreeWarnPct: null, diskFreeWarnGiB: null, diskFreeRecoverFactor: 1.5 }, {}, { diskFreeWarnPct: 'abc', diskFreeWarnGiB: 'abc' }]) {
    const L = DP.lines(th);
    // 合格形态只有两种：回退成正阈值，或显式记下"这个阈值非法/已关闭"。静默置 0 会让告警整条消失。
    assert.ok(L.warnPct > 0 || noted(L, 'diskFreeWarnPct'), `warnPct 静默失守：${JSON.stringify(L)}`);
    assert.ok(L.warnGiB > 0 || noted(L, 'diskFreeGiB'), `warnGiB 静默失守：${JSON.stringify(L)}`);
  }
  assert.equal(DP.lines({ diskFreeWarnPct: 15, diskFreeGiB: 60, diskFreeRecoverFactor: 0.5 }).factor, 1, '恢复线不得低于告警线');
  const th2 = { diskFreeWarnPct: 15, diskFreeGiB: 60, diskFreeRecoverFactor: 1.5 };
  assert.equal(DP.isLow({ sizeBytes: 100 * U.GiB, freeBytes: 10 * U.GiB }, th2), true);
  assert.equal(DP.hasRecovered({ sizeBytes: 100 * U.GiB, freeBytes: 10 * U.GiB }, th2), false);
});

// ---------- 实现有、断言无的四条安全不变量 ----------

test('任何 Git 调用都强制带 --no-optional-locks 与只读兜底（实参断言，不是报告文本断言）', async () => {
  const seen = [];
  const fakeRun = async (file, args, opts) => {
    seen.push({ file, args, env: opts && opts.env });
    return { code: 0, stdout: '', stderr: '', error: null, timedOut: false, truncated: false, ms: 1 };
  };
  await U.git('E:/some/repo', ['rev-parse', '--show-toplevel'], { run: fakeRun });
  await U.git('E:/some/repo', ['status', '--porcelain'], { run: fakeRun });
  assert.equal(seen.length >= 2, true, 'status 还应多一次 filter 驱动读取');
  for (const s of seen) {
    assert.equal(s.file, 'git');
    assert.ok(s.args.includes('--no-optional-locks'), `缺少 --no-optional-locks：${s.args.join(' ')}`);
    assert.ok(s.args.includes('-c') && s.args.join(' ').includes('core.fsmonitor=false'), `未中和 fsmonitor：${s.args.join(' ')}`);
    assert.equal(s.env.GIT_OPTIONAL_LOCKS, '0');
    assert.equal(s.env.GIT_TERMINAL_PROMPT, '0');
  }
  // 写操作在入口就被同步拒绝，根本不该走到执行层
  assert.throws(() => U.git('E:/some/repo', ['commit', '-m', 'x'], { run: fakeRun }), /not allowed/);
  assert.equal(seen.length, 3, '被拒绝的写命令不应落到执行层');
});

test('隔离拒绝跨卷：改名在不同卷上等于复制+删除，回滚语义不成立', async () => {
  const fsp = require('fs').promises;
  const Q = require('../src/actions/quarantine');
  const src = await fsp.mkdtemp(path.join(U.DIRS.tmp, 'cm-xvol-'));
  const otherVolumeRoot = path.join(require('os').tmpdir(), 'cm-xvol-container');
  let rejected = null;
  const prev = process.env.CM_QUARANTINE_ROOT;
  if (path.parse(src).root !== path.parse(otherVolumeRoot).root) {
    process.env.CM_QUARANTINE_ROOT = otherVolumeRoot;
    try {
      await Q.quarantineOutside(src, 'TEST', null, () => {});
    } catch (e) {
      rejected = e.message;
    } finally {
      if (prev === undefined) delete process.env.CM_QUARANTINE_ROOT;
      else process.env.CM_QUARANTINE_ROOT = prev;
    }
    assert.ok(/不在同一卷/.test(String(rejected)), `应拒绝跨卷移动，实际：${rejected}`);
    assert.ok(await fsp.stat(src).then(() => true, () => false), '被拒后源目录必须原样还在');
  }
  await fsp.rm(src, { recursive: true, force: true });
  await fsp.rm(otherVolumeRoot, { recursive: true, force: true });
});

test('本地服务只绑回环地址（README 的四条边界之一）', () => {
  const text = require('fs').readFileSync(path.join(U.ROOT, 'src/server.js'), 'utf8');
  const listen = text.match(/server\.listen\(([^)]*)\)/);
  assert.ok(listen, '找不到 server.listen 调用');
  const args = listen[1].split(',').map(s => s.trim());
  assert.equal(args[1], "'127.0.0.1'", `listen 的第二个参数必须是 127.0.0.1，实际：${args[1]}`);
});

test('采集器不得读取凭据与会话数据库内容（源码层绊线）', () => {
  const fsx = require('fs');
  const dir = path.join(U.ROOT, 'src/collectors');
  const bad = /Get-Content|Select-String|readFileSync|readFile\s*\(|createReadStream|Open-File|Import-Csv/i;
  const artifact = /Login\s+Data|cookies\.sqlite|key[34]\.db|logins\.json|sessions?[^a-z]*(\.json|\.db|\.sqlite)|\.env\b|credentials\b|token/i;
  const hits = [];
  for (const f of fsx.readdirSync(dir)) {
    if (!/\.(js|ps1)$/.test(f)) continue;
    const text = fsx.readFileSync(path.join(dir, f), 'utf8');
    text.split(/\r?\n/).forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, '').replace(/#.*$/, '');
      if (bad.test(code) && artifact.test(code)) hits.push(`${f}:${i + 1} ${code.trim().slice(0, 90)}`);
    });
  }
  assert.deepEqual(hits, [], `采集器出现读取凭据/会话产物内容的代码：\n${hits.join('\n')}`);
});

test('未知不记 0：分析失败的历史行四项计数为 null，差异不把旧发现写成消失', () => {
  const H = require('../src/history');
  const D = require('../src/governance/diff');
  const base = { schema: 2, id: '20261019-000001', finishedAt: '2026-10-19T00:00:00.000Z', options: { phases: [] }, sections: { git: { status: 'ok', data: {}, freshness: 'measured' } } };
  const broken = { ...base, analysis: { error: 'boom' } };
  const row = H.metricsOf(broken);
  assert.deepEqual(row.findings, { high: null, medium: null, low: null, total: null });
  const good = { ...base, id: '20261019-000002', analysis: { findings: [{ id: 'x', severity: 'high', section: 'git', title: 'x', paths: [] }], counts: {}, cleanup: { tiers: [] } } };
  const d = D.diffScans(broken, good);
  assert.deepEqual(d.findings.removed, [], '分析失败的一侧不能产出 removed');
  assert.ok(d.limits.some(x => x.includes('分析未完成')));
});

test('空间区块缺失时清理分级合计是未知而不是 0', () => {
  const { buildCleanup } = require('../src/analysis/cleanup');
  const c = buildCleanup({ space: null, git: null, ai: null, proc: null }, { protectedPaths: [] });
  for (const t of c.tiers) {
    assert.equal(t.totalBytes, null, `${t.tier} 级不得写成 0`);
    assert.equal(t.lowerBound, true, `${t.tier} 级应标记为未知/下界`);
  }
});

test('UWP Packages 容器本身与包根本身都不能整块处置', () => {
  const folders = {
    localAppData: 'c:\\users\\u\\appdata\\local', roamingAppData: 'c:\\users\\u\\appdata\\roaming',
    localLow: 'c:\\users\\u\\appdata\\locallow', userTemp: 'c:\\users\\u\\appdata\\local\\temp',
    userProfile: 'c:\\users\\u', usersRoot: 'c:\\users',
  };
  assert.equal(PG.validateCacheContainer('C:/Users/u/AppData/Local/Packages', folders).code, 'packaged_app_data');
  assert.equal(PG.validatePackageData('C:/Users/u/AppData/Local/Packages/A_B_c', { folders, familyName: 'A_B_c' }).code, 'packaged_app_data');
  assert.equal(PG.validatePackageData('C:/Users/u/AppData/Local/Packages/A_B_c/LocalCache', { folders, familyName: 'A_B_c' }).allowed, true);
  assert.equal(PG.validatePackageData('C:/Users/u/AppData/Local/Packages/A_B_c/LocalCache', { folders, familyName: 'Other_B_c' }).code, 'not_this_packages_data');
});

test('文件版本 10.0.0.0 是有效版本，未知状态码不猜成未充电', () => {
  const L = require('../src/collectors/_agents-lib');
  assert.equal(L.pickExeVersion('10.0.0.0', '10.0.0.0'), '10.0.0');
  const B = require('../src/rules/battery');
  assert.equal(B.statusCharging(10), null);
  assert.equal(B.statusCharging(99), null);
  assert.equal(B.statusCharging(6), true);
});

test('启动项脱敏要覆盖短标志、等号形式、环境变量式赋值与请求头，且不误伤普通路径参数', () => {
  const H = require('../src/collectors/_sys-helpers');
  const red = H.redactSecrets;
  for (const [src, mustNotContain] of [
    ['a.exe -p MyS3cret!', 'MyS3cret!'],
    ['db.exe --password=abc123def', 'abc123def'],
    ['svc.exe TOKEN=abcdefghijkl', 'abcdefghijkl'],
    ['curl -H "X-Api-Key: abcdefghijkl"', 'abcdefghijkl'],
    ['app --header Authorization: Bearer abcdefgh12345', 'abcdefgh12345'],
    ['app https://user:passwd@host/path', 'passwd@'],
  ]) {
    const out = red(src);
    assert.equal(out.includes(mustNotContain), false, `未脱敏：${src} -> ${out}`);
  }
  // 本机真实启动项形态不得被改动（过度脱敏会让巡检证据失去用途）
  const plain = [
    '"C:/Program Files/PowerShell/7/pwsh.exe" -NoProfile -ExecutionPolicy Bypass -File "J:/ai-media/_logs/cleanup-runtime.ps1" -Apply',
    'C:/Windows/System32/wscript.exe "E:/codex/run.vbs"',
    'app.exe --path C:/Users/netsz/Public/data',
  ];
  for (const s of plain) assert.equal(red(s), s, `被误伤：${red(s)}`);
});
