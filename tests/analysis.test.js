'use strict';
// 分析层测试：样例巡检（数字取自 2026-10-15 人工巡检报告）的主路径 + 降级与边界。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const U = require('../src/util');
const A = require('../src/analysis');

const SAMPLE = path.join(__dirname, 'fixtures', 'scan.sample.json');
const sample = () => JSON.parse(fs.readFileSync(SAMPLE, 'utf8'));
const config = U.loadConfig();
const byId = (a, id) => a.findings.find(f => f.id === id);
const sug = (a, id) => a.suggestions.find(s => s.id === id);
const acts = (a, id) => sug(a, id).actions.map(x => [x.actionId, x.params]);

test('样例巡检符合 scan.json schema 的基本形状', () => {
  const s = sample();
  assert.equal(s.schema, 2);
  assert.equal(s.analysis, null);
  for (const id of A.SECTION_IDS) {
    const sec = s.sections[id];
    for (const k of ['status', 'data', 'evidence', 'limits', 'errors']) assert.ok(k in sec, `${id}.${k}`);
    assert.ok(Array.isArray(sec.evidence) && sec.evidence.length > 0, `${id} evidence`);
  }
  assert.deepEqual(s.sections.system.data.sharedDiskGroups, [['E:', 'F:'], ['D:', 'K:']]);
  assert.equal(s.sections.system.data.volumes.length, 8);
  assert.equal(s.sections.git.data.summary.total, 74);
  assert.equal(s.sections.git.data.summary.dirty, 44);
  assert.equal(s.sections.space.data.codexStandalone.versions.length, 8);
  assert.equal(s.sections.space.data.buildDirs.length, 3);
});

test('backupIdentity 按硬件采集的物理盘映射盘符；映射缺失时明确回退', () => {
  const s = sample();
  const a = A.analyze(s, config);
  assert.deepEqual(a.backupIdentity.groups.find(g => g.diskNumber === 2).letters, ['E:', 'F:']);
  assert.deepEqual(a.backupIdentity.groups.find(g => g.diskNumber === 3).letters, ['D:', 'K:']);
  s.sections.health = { status: 'skipped', data: null, evidence: [], limits: [], errors: [] };
  const fallback = A.analyze(s, config);
  assert.deepEqual(fallback.backupIdentity.groups, []);
  assert.ok(fallback.coverage.some(x => x.includes('partitions-fallback')));
});

test('history tail 把达到阈值的历史变化提升为 trend-* findings，首次与双重沿用不报警', () => {
  const s = sample();
  s.id = '20261018-040000';
  const priorVolumes = s.sections.system.data.volumes.map(v => ({ letter: v.letter,
    freeBytes: v.freeBytes + (v.letter === 'C:' ? 30 * U.GiB : 0), sizeBytes: v.sizeBytes }));
  s.sections.system.data.volumes[0].freeBytes -= 30 * U.GiB;
  s.sections.health.data.events.errors = 1;
  s.sections.health.data.disks[0].healthStatus = 'Warning';
  s.sections.git.data.summary.dirty += 15;
  const previous = {
    id: '20261018-035000', volumes: priorVolumes, dirtyRepos: 20,
    health: { diskEventErrors: 0, unhealthyDisks: 0 },
    freshness: { system: 'measured', health: 'measured', git: 'measured' },
  };
  const a = A.analyze(s, config, [previous]);
  assert.deepEqual(a.trend.map(f => f.id).sort(), [
    'trend-dirty-repos', 'trend-disk-errors', 'trend-unhealthy-disks', 'trend-volume-drop-C:',
  ].sort());
  assert.ok(a.findings.some(f => f.id === 'trend-disk-errors' && f.severity === 'high'));
  const counts = require('../src/history').metricsOf({ ...s, analysis: a }).findings;
  assert.equal(counts.high, a.findings.filter(f => f.severity === 'high' && !f.id.startsWith('trend-')).length);
  assert.deepEqual(A.analyze(s, config).trend, [], 'first scan has no comparison');

  for (const id of ['system', 'health', 'git']) s.sections[id].freshness = 'user-reuse';
  previous.freshness = { system: 'user-reuse', health: 'user-reuse', git: 'user-reuse' };
  assert.deepEqual(A.analyze(s, config, [previous]).trend, [], 'same section reused in both scans suppresses trend');
});

test('occupancy findings 只反映本 tick 实测对象；复用的旧锁定快照不报警', () => {
  const s = sample();
  const target = s.sections.space.data.targets[0];
  target.freshness = 'volume-stable-reuse';
  target.occupancy = { ok: true, lockers: [{ pid: 12, name: 'node.exe' }], processes: [], error: null };
  assert.ok(!A.analyze(s, config).findings.some(f => f.id.startsWith('occupancy-locked-')));
  target.freshness = 'measured';
  const analysis = A.analyze(s, config);
  assert.ok(analysis.findings.some(f => f.id === `occupancy-locked-${target.id}`));
});

test('主路径：关键发现、级别与稳定 id', () => {
  const a = A.analyze(sample(), config);
  const expect = {
    'dirty-repos': 'high', 'linked-worktrees-dirty': 'high',
    'entry-broken-gemini': 'medium', 'entry-multi-kimi': 'medium',
    'invalid-git-markers': 'low', 'code-command-mismatch': 'low', 'cache-tier-a': 'low', 'build-dirs': 'low', 'codex-old-versions': 'low',
    'shared-disk-E:-F:': 'info', 'shared-disk-D:-K:': 'info', 'entry-disabled-qwen': 'info', 'codex-backend-differs': 'info',
    'windows-temp-unknown': 'info', 'scan-incomplete-pnpm-store-e': 'info', 'scan-incomplete-user-temp': 'info',
    'protected-items': 'info', 'startup-disabled': 'info', 'tasks-disabled': 'info', 'procexp-installed': 'info', 'wiztree-missing': 'info', 'pane-missing': 'info',
    // 2.0 硬件健康：两块老机械盘通电时间高（E:/F: 24301h、D:/K: 37338h），G: 盘读不到可靠性计数，disk 153 警告
    'disk-old-hdd-2': 'medium', 'disk-old-hdd-3': 'medium', 'disk-reliability-unknown': 'info', 'disk-event-warnings': 'low',
  };
  for (const [id, sev] of Object.entries(expect)) {
    const f = byId(a, id);
    assert.ok(f, `缺少发现 ${id}`);
    assert.equal(f.severity, sev, id);
  }
  // 磁盘都宽裕；进程组都低于 3072 MiB；没有冲突
  assert.ok(!a.findings.some(f => /^disk-low-|^process-group-large-|^git-conflicts$/.test(f.id)));
  // 发现按严重度排序
  const order = ['high', 'medium', 'low', 'info'];
  const idx = a.findings.map(f => order.indexOf(f.severity));
  assert.deepEqual(idx, [...idx].sort((x, y) => x - y));
  assert.match(byId(a, 'dirty-repos').title, /44 个.*共 74 个/);
  assert.match(byId(a, 'dirty-repos').detail, /明细里 10 个有已跟踪改动/);
  assert.match(byId(a, 'dirty-repos').detail, /另有 34 个只在汇总里，类型未知/);
  const wt = byId(a, 'linked-worktrees-dirty');
  assert.equal(wt.paths.length, 4);
  assert.ok(wt.paths.includes('E:\\codex\\vpn-wt-mode-heal'));
  assert.match(wt.detail, /22\.66 MiB/);
  assert.match(wt.detail, /detached HEAD/);
  assert.match(byId(a, 'invalid-git-markers').detail, /不是可清理的孤立 Worktree/);
  assert.match(byId(a, 'cache-tier-a').detail, /不等于已可回收空间/);
  assert.match(byId(a, 'codex-backend-differs').detail, /重复垃圾/);
  assert.equal(byId(a, 'windows-temp-unknown').category, 'coverage');
  assert.match(byId(a, 'startup-disabled').detail, /Clash Verge\.lnk/);
  assert.match(byId(a, 'startup-disabled').detail, /不是删除许可/);
  assert.match(byId(a, 'tasks-disabled').title, /2 个计划任务已禁用/);
  assert.match(byId(a, 'tasks-disabled').detail, /ClaudeQuotaWidget、CodexLogGuard/);
  assert.match(byId(a, 'tasks-disabled').detail, /不是删除许可/);
  assert.doesNotMatch(byId(a, 'tasks-disabled').detail, /勿动清单/);
  assert.deepEqual(a.counts, {
    findingsHigh: 2, findingsMedium: 4, dirtyRepos: 44, brokenEntries: 1,
    tierABytes: a.cleanup.tiers[0].totalBytes, tierBBytes: a.cleanup.tiers[1].totalBytes,
    tierALowerBound: false, tierBLowerBound: false,
  });
});

test('用户级 PATH：点名失效与重复；盘符根单独提示且不进清理动作', () => {
  const s = sample();
  s.sections.agents.data.pathDirs = [
    { index: 0, dir: 'C:\\Windows\\System32', scope: 'machine', exists: true },
    { index: 1, dir: 'C:\\Users\\x\\gone', scope: 'user', exists: false },
    { index: 2, dir: 'C:\\Users\\x\\.kimi-code\\bin', scope: 'user', exists: true },
    { index: 3, dir: 'C:\\Users\\x\\.kimi-code\\bin\\', scope: 'user', exists: true },
    { index: 4, dir: 'H:\\', scope: 'user', exists: true },
  ];
  const a = A.analyze(s, config);
  const stale = byId(a, 'user-path-stale');
  assert.match(stale.title, /1 个失效、1 个重复/);
  assert.match(stale.detail, /失效：C:\\Users\\x\\gone/);
  assert.match(stale.detail, /重复：C:\\Users\\x\\.kimi-code\\bin\\/);
  assert.match(stale.detail, /盘符根不会删/);
  assert.deepEqual(stale.paths, ['C:\\Users\\x\\gone', 'C:\\Users\\x\\.kimi-code\\bin\\']);
  const root = byId(a, 'user-path-drive-root');
  assert.equal(root.severity, 'info');
  assert.match(root.detail, /H:\\/);
  assert.match(root.detail, /不会删除仍然存在的目录/);
  assert.ok(acts(a, 'repair').some(x => x[0] === 'path.user-clean'));

  const only = sample();
  only.sections.agents.data.pathDirs = [
    { index: 0, dir: 'C:\\Windows', scope: 'machine', exists: true },
    { index: 1, dir: 'H:\\', scope: 'user', exists: true },
  ];
  const b = A.analyze(only, config);
  assert.ok(byId(b, 'user-path-drive-root'));
  assert.ok(!byId(b, 'user-path-stale'));
  assert.ok(!acts(b, 'repair').some(x => x[0] === 'path.user-clean'));
});

test('已禁用的计划任务：勿动清单上的即使已禁用也不要删除', () => {
  const s = sample();
  const task = s.sections.processes.data.startup.scheduledTasks.find(t => t.name === 'tyj-daily-update');
  task.state = 'Disabled';
  const detail = A.analyze(s, config).findings.find(f => f.id === 'tasks-disabled').detail;
  assert.match(detail, /tyj-daily-update/);
  assert.match(detail, /属于勿动清单，即使已禁用也不要删除/);
  assert.equal(A.taskStateLabel('Ready'), '就绪');
  assert.equal(A.taskStateLabel('Disabled'), '已禁用');
  assert.equal(A.taskStateLabel('Mystery'), '状态 Mystery');
  assert.equal(A.taskStateLabel(''), '状态未知');
});

test('有改动的仓库：已跟踪改动与仅未跟踪分开，仅未跟踪同样保护', () => {
  const s = sample();
  const repos = s.sections.git.data.repos;
  const main = repos.find(r => r.dirty && !r.isLinkedWorktree);
  main.trackedChanges = 0;
  main.untrackedEntries = 4;
  s.sections.git.data.summary.dirty = repos.filter(r => r.dirty).length;
  const a = A.analyze(s, config);
  const f = byId(a, 'dirty-repos');
  assert.match(f.detail, /只有未跟踪条目/);
  assert.match(f.detail, /同样默认保护，不能据此清理/);
  assert.equal(A.classifyDirty(repos).untrackedOnly.length, 1);
  const keep = a.keep.find(k => k.title === '有改动的仓库与 Worktree');
  assert.ok(keep.items.some(x => x.includes(main.path) && x.includes('仅未跟踪')));
  assert.ok(keep.items.some(x => x.includes('有已跟踪改动')));
});

test('清理分级：A 约 44.85 GiB，B 约 20.02 GiB，uv/pnpm/Temp/运行时不相加', () => {
  const a = A.analyze(sample(), config);
  const [T_A, T_B, T_C] = a.cleanup.tiers;
  assert.deepEqual(a.cleanup.tiers.map(t => t.tier), ['A', 'B', 'C']);
  assert.equal(U.toGiB(T_A.totalBytes), 44.85);
  assert.equal(U.toGiB(T_B.totalBytes), 20.02);
  assert.equal(U.toGiB(T_A.totalBytes + T_B.totalBytes), 64.87);
  assert.deepEqual(T_A.items.map(i => [i.id, i.actionId]), [['npm-cacache', 'cache.npm-clean'], ['npm-npx', 'cache.npm-clean'], ['pip-cache', 'cache.pip-purge']]);
  const bAct = T_B.items.map(i => i.actionId);
  assert.equal(bAct.filter(x => x === 'build.quarantine').length, 3);
  for (const id of ['codex.quarantine-old', 'cache.uv-prune', 'cache.pnpm-prune']) assert.ok(bAct.includes(id), id);
  assert.equal(T_A.items.find(i => i.id === 'npm-npx').actionId, 'cache.npm-clean', '_npx 与 _cacache 共用 npm cache clean');
  assert.ok(T_C.items.length > 0 && T_C.items.every(i => i.actionId === null), 'C 级一律无动作');
  for (const p of ['C:\\Users\\netsz\\.codex', 'E:\\codex\\vpn-wt-mode-heal', 'C:\\Windows\\Temp']) {
    assert.ok(T_C.items.some(i => i.path === p), `C 级应包含 ${p}`);
  }
  const notAdded = a.cleanup.notAdded.join('\n');
  for (const k of ['uv 缓存', 'C 盘 pnpm store', 'E 盘 pnpm store 至少', '用户 Temp 至少', 'Windows Temp 大小未知', 'Codex 桌面配套运行时', 'node_modules']) {
    assert.ok(notAdded.includes(k), `notAdded 应说明 ${k}`);
  }
  assert.match(notAdded, /硬链接/);
});

test('下一步建议：顺序、推荐与动作参数与源报告一致', () => {
  const s = sample();
  const a = A.analyze(s, config);
  assert.deepEqual(a.suggestions.map(x => [x.id, x.letter, x.order]), [
    ['entry', 'B', 1], ['protect', null, 2], ['reuse', null, 3], ['entry-dup', 'B', 3.5], ['repair', 'B', 3.6], ['cache-a', 'A', 4], ['cache-b', null, 5], ['tools', 'C', 6], ['pane', 'D', 7],
  ]);
  assert.deepEqual(a.suggestions.map(x => x.recommended), [true, true, true, false, false, false, false, false, false]);
  // 2.0 可回滚的修复：三处 Git 不认的 .git 标记逐个给出隔离动作；样例用户级 PATH 没有失效或重复，不出 PATH 清理
  assert.deepEqual(acts(a, 'repair'), s.sections.git.data.invalidMarkers.map(m => ['git.quarantine-marker', { path: m.path }]));
  assert.match(sug(a, 'cache-a').rationale, /磁盘宽裕，不必为几十 GiB 冒险/);
  assert.deepEqual(acts(a, 'entry'), [
    ['entry.quarantine-wrapper', { command: 'gemini' }],
    ['entry.reinstall', { command: 'gemini' }],
    // Kimi 旧版入口（0.22.1）被原生 0.36.0 遮蔽：原地改名即可，属于推荐的安全动作
    ['entry.quarantine-shadowed', { command: 'kimi' }],
    ['launch.version-center', {}],
  ]);
  // 卸载类动作不随推荐的入口治理出现，单列为暂缓项；Kimi 旧副本是 npm 以 pnpm 目录为 prefix 装的
  assert.deepEqual(acts(a, 'entry-dup'), [
    ['entry.remove-duplicate', { command: 'kimi', manager: 'npm', packageName: '@moonshot-ai/kimi-code' }],
  ]);
  assert.equal(sug(a, 'entry-dup').recommended, false);
  assert.deepEqual(acts(a, 'protect'), [['export.protect-list', { scanId: s.id }]]);
  assert.deepEqual(acts(a, 'reuse').map(x => x[0]), ['launch.version-center', 'launch.orcaterm', 'launch.procexp', 'open.storage-sense']);
  assert.deepEqual(acts(a, 'cache-a').map(x => x[0]), ['cache.npm-clean', 'cache.pip-purge']);
  assert.deepEqual(acts(a, 'cache-b'), [
    ...s.sections.space.data.buildDirs.map(b => ['build.quarantine', { path: b.path }]),
    ['codex.quarantine-old', {}], ['cache.uv-prune', {}], ['cache.go-clean', {}], ['cache.pnpm-prune', { store: 'c' }], ['cache.pnpm-prune', { store: 'e' }],
  ]);
  // WizTree 未装 -> 安装；Process Explorer 已装 -> 直接打开
  assert.deepEqual(acts(a, 'tools').map(x => x[0]), ['tools.install-wiztree', 'launch.procexp']);
  const paneUrl = config.managementTools.find(t => t.id === 'pane').release;
  assert.deepEqual(acts(a, 'pane'), [['pane.trial-checklist', {}], ['open.url', { url: paneUrl }]]);
  // 样例采集于 5.0 之前，没有 Go 构建缓存目标；新增动作按「未发现缓存」显示不可用，其余目标都应可用。
  assert.ok(a.suggestions.every(x => x.actions.every(y => y.available === true || y.actionId === 'cache.go-clean')), '除新增 Go 缓存外，样例里所有目标都存在，动作都应可用');
  assert.equal(a.headline, '先复用你已经拥有的管理工具，修正失效入口、保护未提交工作；不要先做全局清理，也不必立即安装 Pane。');
  assert.ok(a.conclusions.length >= 3 && a.conclusions.length <= 6);
  assert.match(a.conclusions[0], /^没有紧迫的磁盘空间压力。C 盘剩余约 1,351 GiB/);
  assert.ok(a.conclusions.some(c => c.includes('44.85 GiB')));
});

test('建议里的动作 id 与参数必须被动作目录接受，可用性判断一致', () => {
  const C = require('../src/actions/catalog');
  const s = sample();
  const a = A.analyze(s, config);
  for (const x of a.suggestions.flatMap(y => y.actions)) {
    const def = C.get(x.actionId);
    assert.ok(def, `动作目录里没有 ${x.actionId}`);
    assert.doesNotThrow(() => def.normalize(x.params), `${x.actionId} 参数 ${JSON.stringify(x.params)}`);
    assert.equal(C.checkAvailable(x.actionId, x.params, s, config).ok, x.available, `${x.actionId} 可用性不一致`);
  }
  // 建议的整体风险 = 其动作在注册表里的最高风险（没有动作时为 none）
  const RISKS = ['none', 'low', 'medium', 'high'];
  for (const sug of a.suggestions) {
    const max = (sug.actions || []).reduce((r, x) => Math.max(r, RISKS.indexOf(C.get(x.actionId).risk)), 0);
    assert.equal(sug.risk, RISKS[max], `${sug.id} 的风险`);
  }
});

test('coverage 汇总所有区块限制并去重，分析是纯函数', () => {
  const s = sample();
  const before = JSON.stringify(s);
  const a = A.analyze(s, config);
  assert.equal(JSON.stringify(s), before, '不得修改输入');
  for (const id of A.SECTION_IDS) for (const l of s.sections[id].limits) assert.ok(a.coverage.includes(l), l);
  assert.equal(new Set(a.coverage).size, a.coverage.length);
  assert.ok(a.coverage.some(c => /Git 明细列出 14 个工作副本/.test(c)));
  const b = A.analyze(s, config);
  delete a.generatedAt; delete b.generatedAt;
  assert.deepEqual(a, b, '同一输入结果一致');
  assert.ok(a.keep.some(k => k.items.some(i => i.includes('E:\\codex\\vpn-wt-mode-heal'))));
});

test('降级：任一区块 error/skipped/缺失时仍能产出并在 coverage 写明', () => {
  for (const id of A.SECTION_IDS) {
    for (const mode of ['error', 'skipped', 'missing']) {
      const s = sample();
      if (mode === 'missing') delete s.sections[id];
      else s.sections[id] = { status: mode, data: mode === 'error' ? { junk: true } : null, evidence: [], limits: [], errors: [{ step: 'collector', message: 'boom' }] };
      const a = A.analyze(s, config);
      // Agent 区块缺失时没有重复安装可列，少一个暂缓项（「可回滚的修复」总是在列）
      assert.equal(a.suggestions.length, id === 'agents' ? 8 : 9, `${id}/${mode}`);
      assert.ok(a.conclusions.length >= 3 && a.conclusions.length <= 6, `${id}/${mode}`);
      assert.ok(a.coverage.some(c => c.includes(`「${A.SECTION_TITLES[id]}」本次未采集`)), `${id}/${mode} coverage`);
    }
  }
  const s = sample();
  s.sections.agents = { status: 'error', data: null, evidence: [], limits: [], errors: [{ step: 'collector', message: 'boom' }] };
  const a = A.analyze(s, config);
  assert.equal(a.counts.brokenEntries, null);
  assert.equal(sug(a, 'entry').recommended, false);
  assert.ok(byId(a, 'dirty-repos'), '其他区块的发现不受影响');
  assert.ok(a.coverage.some(c => c.includes('采集失败：boom')));

  const t = sample();
  t.sections.space = { status: 'skipped', data: null, evidence: [], limits: [], errors: [] };
  const b = A.analyze(t, config);
  assert.equal(b.counts.tierABytes, null, '未采集不能记成 0');
  assert.ok(sug(b, 'cache-a').actions.every(x => !x.available && /未采集/.test(x.reason)));

  for (const bad of [null, undefined, {}, { sections: null }, 'x']) {
    const c = A.analyze(bad, config);
    assert.equal(c.suggestions.length, 8); // 2.0 起「可回滚的修复」总是在列
    assert.ok(sug(c, 'repair').actions.length === 0, '没有数据时不给修复动作');
    assert.ok(c.coverage.length >= 6);
  }
  assert.doesNotThrow(() => A.analyze(sample(), undefined));
});

test('边界：部分完成、未知大小、下界与脏数据', () => {
  const s = sample();
  s.sections.git.status = 'partial';
  s.sections.git.errors = [{ step: 'status E:\\x', message: 'timeout' }];
  const a = A.analyze(s, config);
  assert.ok(a.coverage.some(c => /「项目、Git 与 Worktree」部分完成/.test(c)));

  // 所有空间统计都未知：A 级不能说成 0
  const u = sample();
  for (const t of u.sections.space.data.targets) {
    t.allocatedBytes = null; t.complete = false;
    for (const p of t.parts) { p.allocatedBytes = null; p.complete = false; }
  }
  const b = A.analyze(u, config);
  assert.match(sug(b, 'cache-a').summary, /合计大小未知/);
  assert.doesNotMatch(byId(b, 'cache-tier-a').title, /0\.00 GiB/);

  // npm 内容缓存扫描未完成：只能说「至少」
  const l = sample();
  const npm = l.sections.space.data.targets.find(t => t.id === 'npm-cache');
  npm.complete = false; npm.parts[0].complete = false; npm.parts[0].truncatedReason = 'time-budget';
  const c = A.analyze(l, config);
  assert.match(byId(c, 'cache-tier-a').title, /至少 44\.85 GiB/);
  assert.ok(byId(c, 'scan-incomplete-npm-cache'));

  // 脏数据不抛异常
  const g = sample();
  g.sections.system.data = { volumes: 'x', sharedDiskGroups: [['E:'], null] };
  g.sections.agents.data = { cli: {}, managementTools: [null, { id: 'pane' }] };
  g.sections.space.data = { targets: [null, 1, { id: 'pip-cache', tier: 'A', parts: 'x' }], buildDirs: [{}], codexStandalone: { versions: [null] } };
  assert.doesNotThrow(() => A.analyze(g, config));
});

test('边界：磁盘压力只在第一轮缓存所在盘偏低时才推荐清理', () => {
  const j = sample();
  const vj = j.sections.system.data.volumes.find(v => v.letter === 'J:');
  vj.freeBytes = 20 * U.GiB; vj.freePct = 2.1;
  const a = A.analyze(j, config);
  // 程度不同级别应不同：J: 只剩 2.1%（跌破告警线 15% 的一半）升 high
  assert.equal(byId(a, 'disk-low-J:').severity, 'high');
  assert.equal(sug(a, 'cache-a').recommended, false, '缓存在 C 盘，清理缓解不了 J 盘');
  assert.doesNotMatch(sug(a, 'cache-a').rationale, /磁盘宽裕/);

  // 刚跌破告警线（10% 高于 7.5% 的半线）仍应是 medium
  const mj = sample();
  const vmj = mj.sections.system.data.volumes.find(v => v.letter === 'J:');
  vmj.freeBytes = 100 * U.GiB; vmj.freePct = 10;
  assert.equal(byId(A.analyze(mj, config), 'disk-low-J:').severity, 'medium');

  const c = sample();
  const vc = c.sections.system.data.volumes.find(v => v.letter === 'C:');
  vc.freeBytes = 30 * U.GiB; vc.freePct = 1.6;
  const b = A.analyze(c, config);
  assert.ok(byId(b, 'disk-low-C:'));
  assert.equal(sug(b, 'cache-a').recommended, true);
  assert.match(b.headline, /磁盘空间偏低/);
});

test('边界：入口无问题时不推荐治理；采集层标为 low 的多份安装沿用 low', () => {
  const s = sample();
  for (const a of s.sections.agents.data.cli) {
    a.issues = a.issues.filter(i => i.code !== 'broken-wrapper' && i.code !== 'multiple-installs');
    if (a.status === 'broken') a.status = 'ok';
  }
  s.sections.agents.data.extraCommands = [];
  const a = A.analyze(s, config);
  const e = sug(a, 'entry');
  assert.equal(e.recommended, false);
  assert.match(e.summary, /无需处理/);
  assert.ok(!e.actions.some(x => x.actionId.startsWith('entry.')));

  const t = sample();
  t.sections.agents.data.cli.find(x => x.id === 'kimi').issues[0].severity = 'low';
  const b = A.analyze(t, config);
  assert.equal(byId(b, 'entry-multi-kimi').severity, 'low');
  // 另有 2 条硬件健康的中风险发现（老机械盘通电时间高），与入口无关
  assert.equal(b.counts.findingsMedium, 3);
  assert.equal(b.findings.filter(f => f.severity === 'medium' && f.section !== 'health').length, 1);
  // 仍为可移除的重复安装生成移除动作（在暂缓项里）
  assert.ok(sug(b, 'entry-dup').actions.some(x => x.actionId === 'entry.remove-duplicate' && x.params.packageName === '@moonshot-ai/kimi-code'));

  // 只剩 low 级旧版残留：给出动作但不推荐，核心建议不说「修正失效入口」
  const u = sample();
  for (const a2 of u.sections.agents.data.cli) {
    a2.issues = a2.issues.filter(i => i.code !== 'broken-wrapper');
    if (a2.status === 'broken') a2.status = 'ok';
  }
  u.sections.agents.data.extraCommands = [];
  u.sections.agents.data.cli.find(x => x.id === 'kimi').issues[0].severity = 'low';
  const c = A.analyze(u, config);
  assert.equal(sug(c, 'entry').recommended, false);
  assert.match(sug(c, 'entry').summary, /另有多份安装/);
  assert.doesNotMatch(c.headline, /修正失效入口|厘清重复入口/);
});

test('边界：进程组超过阈值给 info，Worktree 未全部有改动时措辞不同', () => {
  const s = sample();
  s.sections.processes.data.groups[0].privateBytes = 4096 * U.MiB;
  const a = A.analyze(s, config);
  const f = byId(a, 'process-group-large-codex');
  assert.equal(f.severity, 'info');
  assert.equal(f.category, 'process');

  const t = sample();
  t.sections.git.data.summary.linkedWorktrees = 6;
  const b = A.analyze(t, config);
  assert.doesNotMatch(byId(b, 'linked-worktrees-dirty').title, /全部/);
});

test('分级合计：下界与未知不能显示成精确值或 0', () => {
  const R = require('../src/report');
  // pip 无权读取：A 级只剩 npm 已知，合计是下界
  const s = sample();
  const pip = s.sections.space.data.targets.find(t => t.id === 'pip-cache');
  Object.assign(pip, { complete: false, denied: 1, allocatedBytes: 0 });
  const a = A.analyze(s, config);
  const [TA] = a.cleanup.tiers;
  assert.equal(a.counts.tierALowerBound, true);
  assert.ok(TA.items.find(i => i.id === 'pip-cache').unknown);
  assert.ok(a.counts.tierABytes > 0);
  assert.match(R.renderMarkdown({ ...s, analysis: a }, config), /第一轮候选：至少 /);

  // npm 与 pip 都未知：合计为 null（未知），不是 0
  const t = sample();
  for (const x of t.sections.space.data.targets) {
    if (x.id === 'pip-cache') Object.assign(x, { complete: false, denied: 1, allocatedBytes: 0 });
    if (x.id === 'npm-cache') for (const p of x.parts) Object.assign(p, { complete: false, denied: 1, allocatedBytes: 0 });
  }
  const b = A.analyze(t, config);
  assert.equal(b.counts.tierABytes, null);
  assert.match(R.renderMarkdown({ ...t, analysis: b }, config), /第一轮候选：合计大小未知/);

  // 旧 Codex 有一个版本大小未知：B 级合计只能是下界
  const u = sample();
  const old = u.sections.space.data.codexStandalone.versions.find(v => !v.keep);
  old.allocatedBytes = null;
  const c = A.analyze(u, config);
  assert.equal(c.counts.tierBLowerBound, true);
  assert.equal(c.cleanup.tiers[1].items.find(i => i.id === 'codex-old-versions').lowerBound, true);
  assert.match(R.renderMarkdown({ ...u, analysis: c }, config), /第二轮条件性候选：至少 /);
});

test('AI 数据：旧版本/未确认版本/超龄会话的只读发现与勿动清单', () => {
  const s = sample();
  s.sections.agents.data.ai = {
    tools: [
      { id: 'codex-home', tool: 'Codex', path: 'C:\\Users\\netsz\\.codex', exists: true, entries: 9, spaceTargetId: 'codex-home', spaceCoverage: 'full' },
      { id: 'claude-code-home', tool: 'Claude Code', path: 'C:\\Users\\netsz\\.claude', exists: true, entries: 2 },
    ],
    versions: {
      roots: [
        { id: 'codex-standalone', tool: 'Codex', root: 'C:\\Users\\netsz\\.codex\\packages\\standalone\\releases', exists: true,
          pinVerified: true, current: '0.163.0-x', currentSource: 'current-link', oldCount: 3, oldBytes: 2 * U.GiB, oldLowerBound: false, oldUnknown: 0, versions: [] },
        { id: 'claude-code', tool: 'Claude Code', root: 'C:\\Users\\netsz\\.local\\share\\claude\\versions', exists: true,
          pinVerified: false, current: null, pinReason: 'launcher identity 未验证', oldCount: 0, oldBytes: null, versions: [] },
      ],
      oldCount: 3, oldBytes: 2 * U.GiB, oldLowerBound: false, oldUnknown: 0,
      pinUnknown: [{ id: 'claude-code', tool: 'Claude Code', root: 'C:\\Users\\netsz\\.local\\share\\claude\\versions', reason: 'launcher identity 未验证' }],
    },
    sessions: {
      claude: { root: 'C:\\Users\\netsz\\.claude\\projects', files: 20, bytes: 3 * U.GiB, staleFiles: 4, staleBytes: 2.5 * U.GiB, retentionDays: 90, truncated: false },
      codex: { root: 'C:\\Users\\netsz\\.codex\\sessions', files: 12, bytes: 2 * U.GiB, staleFiles: 2, staleBytes: 1.5 * U.GiB, retentionDays: 120, complete: true },
      opencode: { root: 'C:\\Users\\netsz\\.local\\share\\opencode', exists: true, dbBytes: 1000 },
    },
  };
  const a = A.analyze(s, config);
  const old = byId(a, 'ai-old-versions');
  assert.equal(old.severity, 'medium');
  assert.match(old.title, /3 个/);
  assert.match(old.detail, /current/);
  assert.match(old.detail, /不批量删除/);
  const pin = byId(a, 'ai-pin-unknown');
  assert.equal(pin.severity, 'info');
  assert.match(pin.title, /1 个/);
  const stale = byId(a, 'ai-stale-sessions');
  assert.equal(stale.severity, 'low');
  assert.match(stale.detail, /未读 JSONL\/SQLite 正文/);
  assert.ok(a.keep.some(k => k.title === 'AI 工具版本根与当前版本'));
  assert.equal(a.counts.aiOldVersions, 3);
  assert.equal(a.counts.aiStaleFiles, 6);
  // 只读观察不进入清理分级：B 级里不应出现这两个目录
  assert.ok(!a.cleanup.tiers.some(t => t.items.some(i => /claude\\versions|standalone\\releases/.test(String(i.path || '')) && i.actionId)));

  const t = sample();
  const ai2 = JSON.parse(JSON.stringify(s.sections.agents.data.ai));
  ai2.complete = false;
  ai2.versions.roots.push({ id: 'unchecked', tool: 'Unchecked', root: 'C:\\Users\\netsz\\.unchecked', exists: null, pinReason: 'time-budget', pinVerified: false, versions: [], oldCount: 0, oldBytes: null });
  t.sections.agents.data.ai = ai2;
  const partial = A.analyze(t, config);
  assert.equal(byId(partial, 'ai-versions-partial').severity, 'info');
  assert.match(byId(partial, 'ai-versions-partial').detail, /未知，不是 0/);
});

test('Git status 失败的仓库不能算干净，结论必须说状态未知', () => {
  const s = sample();
  const g = s.sections.git.data;
  g.repos = (g.repos || []).map(r => ({ ...r, dirty: false, trackedChanges: 0, untrackedEntries: 0, conflicts: 0 }));
  g.repos.push({ path: 'E:\\unknown-repo', dirty: null, trackedChanges: null, untrackedEntries: null, conflicts: null, isLinkedWorktree: false });
  g.summary = { total: g.repos.length, dirty: 0, clean: g.repos.length - 1, linkedWorktrees: 0, linkedDirty: 0, conflicts: 0 };
  delete g.summary.unchecked;
  const a = A.analyze(s, config);
  assert.ok(a.conclusions.some(c => /状态未知/.test(c) && /不能据此说全部干净/.test(c)), a.conclusions.join('\n'));
  const f = byId(a, 'git-status-unknown');
  assert.ok(f);
  assert.equal(f.severity, 'info');
  assert.match(f.title, /1 个/);
});

test('AI 会话统计：拒绝访问与未完成不得当成精确的超龄数量', () => {
  const s = sample();
  s.sections.agents.data.ai = {
    tools: [],
    versions: { roots: [], oldCount: 0, oldBytes: null, oldLowerBound: false, oldUnknown: 0, pinUnknown: [] },
    sessions: {
      claude: { files: 3, bytes: 10, staleFiles: 1, staleBytes: 5, retentionDays: 90, truncated: false, denied: 2 },
      codex: { files: 1, bytes: 2, staleFiles: 0, staleBytes: 0, retentionDays: 120, complete: false, denied: 0 },
    },
  };
  const a = A.analyze(s, config);
  assert.equal(a.counts.aiStaleFiles, 1);
  assert.equal(a.counts.aiStaleLowerBound, true);
  const stale = byId(a, 'ai-stale-sessions');
  assert.match(stale.title, /至少 1 个/);
  assert.match(stale.detail, /只是下界/);
  assert.ok(byId(a, 'ai-sessions-partial'));
});

test('AI 会话统计完全缺失时超龄数量是未知，不写成 0', () => {
  const s = sample();
  s.sections.agents.data.ai = {
    tools: [],
    versions: { roots: [], oldCount: 0, oldBytes: null, oldLowerBound: false, oldUnknown: 0, pinUnknown: [] },
    sessions: { claude: null, codex: null, opencode: null },
  };
  const a = A.analyze(s, config);
  assert.equal(a.counts.aiStaleFiles, null);
  assert.equal(a.counts.aiStaleLowerBound, true);
  assert.equal(byId(a, 'ai-stale-sessions'), undefined);
  assert.ok(byId(a, 'ai-sessions-partial'));
});

test('AI 旧版本进入 B 级并给出 ai.quarantine-old 动作（Codex 独立版仍走自己的动作）', () => {
  const s = sample();
  s.sections.agents.data.ai = {
    tools: [],
    versions: {
      roots: [
        { id: 'codex-app-server', tool: 'Codex', root: 'C:\\Users\\netsz\\.codex\\packages\\app-server-daemon\\releases', exists: true,
          pinVerified: true, current: '0.163.0-x', currentSource: 'current-link', oldCount: 2, oldBytes: U.GiB, oldLowerBound: false, oldUnknown: 0, versions: [] },
      ],
      oldCount: 2, oldBytes: U.GiB, oldLowerBound: false, oldUnknown: 0, pinUnknown: [],
    },
    sessions: { claude: { files: 0, bytes: 0, staleFiles: 0, staleBytes: 0, retentionDays: 90, truncated: false },
      codex: { files: 0, bytes: 0, staleFiles: 0, staleBytes: 0, retentionDays: 120, complete: true } },
  };
  const a = A.analyze(s, config);
  const item = a.cleanup.tiers[1].items.find(i => i.id === 'ai-old:codex-app-server');
  assert.ok(item, 'AI 旧版本应进入 B 级');
  assert.equal(item.actionId, 'ai.quarantine-old');
  assert.equal(item.bytes, U.GiB);
  assert.ok(!a.cleanup.tiers[1].items.some(i => i.id === 'ai-old:codex-standalone'), '不重复 Codex 独立版');
  const cb = sug(a, 'cache-b');
  assert.ok(cb.actions.some(x => x.actionId === 'ai.quarantine-old' && x.params.rootId === 'codex-app-server'));
  assert.equal(byId(a, 'ai-old-versions').severity, 'medium');
});

test('电池：健康度/循环次数与低电量产生发现；未检测到电池不产生发现', () => {
  const s = sample();
  s.sections.health.data.battery = {
    present: true, name: 'Test Battery', percent: 100, status: 2, statusLabel: '接交流电',
    healthPct: 55, designCapacityMilliwattHours: 60000, fullChargeCapacityMilliwattHours: 33000,
    cycleCount: 1200, onAc: true, powerFlow: 'idle', powerWatts: null,
  };
  const a = A.analyze(s, config);
  const f = byId(a, 'battery-health');
  assert.equal(f.severity, 'high');
  assert.match(f.title, /55%/);
  assert.match(f.title, /1,200 次/);

  const t = sample();
  t.sections.health.data.battery = { present: true, name: 'B', percent: 8, status: 1, statusLabel: '放电中', onAc: false, powerFlow: 'discharging', powerWatts: 12 };
  const b = A.analyze(t, config);
  assert.equal(byId(b, 'battery-low').severity, 'medium');

  const no = sample();
  no.sections.health.data.battery = { present: false };
  const c = A.analyze(no, config);
  assert.equal(byId(c, 'battery-health'), undefined);
  assert.equal(byId(c, 'battery-low'), undefined);

  const bad = sample();
  bad.sections.health.data.battery = { present: null, error: 'WMI 失败' };
  const d = A.analyze(bad, config);
  assert.equal(byId(d, 'battery-unknown').severity, 'info');
  assert.match(byId(d, 'battery-unknown').detail, /WMI 失败/);
});
