'use strict';
// fsmeasure / git / space 采集器测试。夹具只建在 .tmp/test-gitspace/ 下，结束即清理。
// Git 夹具用手写的 .git 目录结构（不执行任何 git 写命令），只跑只读查询。

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const U = require('../src/util');
const { measure } = require('../src/probes/fswalk');
const git = require('../src/collectors/git');
const space = require('../src/collectors/space');
const { PROCS } = require('../src/collectors/processes/constants.js');

const FX = path.join(U.DIRS.tmp, 'test-gitspace', `fx-${process.pid}-${U.randomId(3)}`);
const alloc = p => { const s = fs.lstatSync(p, { bigint: true }); return Number(s.blocks * 512n); };
const write = (p, data) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); return p; };

function fakeRepo(dir, { branch = 'main', gitignore } = {}) {
  const g = path.join(dir, '.git');
  for (const d of ['objects', 'refs/heads', 'refs/tags']) fs.mkdirSync(path.join(g, d), { recursive: true });
  fs.writeFileSync(path.join(g, 'HEAD'), `ref: refs/heads/${branch}\n`);
  fs.writeFileSync(path.join(g, 'config'), '[core]\n\trepositoryformatversion = 0\n\tbare = false\n');
  if (gitignore) fs.writeFileSync(path.join(dir, '.gitignore'), gitignore);
}

function fakeLinkedWorktree(mainDir, wtDir, name, branch) {
  const admin = path.join(mainDir, '.git', 'worktrees', name);
  fs.mkdirSync(admin, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });
  fs.writeFileSync(path.join(admin, 'HEAD'), `ref: refs/heads/${branch}\n`);
  fs.writeFileSync(path.join(admin, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(admin, 'gitdir'), `${path.join(wtDir, '.git').replace(/\\/g, '/')}\n`);
  fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${admin.replace(/\\/g, '/')}\n`);
}

let savedCeiling;
before(() => {
  fs.mkdirSync(FX, { recursive: true });
  // 防止夹具里的无效 .git 标记让 Git 向上找到夹具外的仓库。
  savedCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = FX.replace(/\\/g, '/');
});
after(() => {
  if (savedCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
  else process.env.GIT_CEILING_DIRECTORIES = savedCeiling;
  fs.rmSync(FX, { recursive: true, force: true });
  try { fs.rmdirSync(path.dirname(FX)); } catch { /* 并行运行的其他夹具还在时保留目录 */ }
});

// ---------- fsmeasure ----------

describe('fsmeasure.measure', () => {
  let root, outside, big, small, inner, link2, extBig;
  before(() => {
    root = path.join(FX, 'm', 'target');
    outside = path.join(FX, 'm', 'outside');
    big = write(path.join(root, 'a', 'big.bin'), Buffer.alloc(300000, 1));
    small = write(path.join(root, 'a', 'small.txt'), 'hello');
    inner = write(path.join(root, 'b', 'inner.bin'), Buffer.alloc(200000, 2));
    link2 = path.join(root, 'b', 'inner-link.bin');
    fs.linkSync(inner, link2);                                  // 目标内部的两个名字：只算一次
    extBig = write(path.join(root, 'c.bin'), Buffer.alloc(150000, 3));
    fs.mkdirSync(outside, { recursive: true });
    fs.linkSync(extBig, path.join(outside, 'c-ext.bin'));       // 目标外仍有引用
    write(path.join(outside, 'huge', 'x.bin'), Buffer.alloc(500000, 4));
    fs.symlinkSync(path.join(outside, 'huge'), path.join(root, 'jn'), 'junction');
  });

  test('主路径：blocks*512 口径、目录内硬链接去重、junction 不跟随', async () => {
    assert.equal(fs.lstatSync(path.join(root, 'jn')).isSymbolicLink(), true, 'Windows junction 应报告为 symlink');
    const m = await measure(root, { concurrency: 4, timeBudgetMs: 30000 });
    const expectAlloc = alloc(big) + alloc(small) + alloc(inner) + alloc(extBig);
    assert.equal(m.exists, true);
    assert.equal(m.complete, true);
    assert.equal(m.truncatedReason, null);
    assert.equal(m.allocatedBytes, expectAlloc);
    assert.equal(m.logicalBytes, 300000 + 5 + 200000 * 2 + 150000);   // 逻辑大小按目录项计
    assert.equal(m.files, 5);
    assert.equal(m.dirs, 2);
    assert.equal(m.reparseSkipped, 1);
    assert.equal(m.denied, 0);
    assert.equal(m.externalHardlinkBytes, null);
    assert.equal(m.oldBytes, null);
  });

  test('hardlinkCheck：只把目录外仍有引用的文件计入 externalHardlinkBytes', async () => {
    const m = await measure(root, { hardlinkCheck: true, timeBudgetMs: 30000 });
    assert.equal(m.externalHardlinkBytes, alloc(extBig));
  });

  test('topLevel：一级子项合计等于总数，按占用降序，文件也是子项', async () => {
    const m = await measure(root, { topLevel: true, timeBudgetMs: 30000 });
    const names = m.children.map(c => c.name);
    assert.deepEqual([...names].sort(), ['a', 'b', 'c.bin', 'jn']);
    assert.equal(m.children.reduce((s, c) => s + c.allocatedBytes, 0), m.allocatedBytes);
    for (let i = 1; i < m.children.length; i++) assert.ok(m.children[i - 1].allocatedBytes >= m.children[i].allocatedBytes);
    const a = m.children.find(c => c.name === 'a');
    assert.equal(a.allocatedBytes, alloc(big) + alloc(small));
    assert.equal(a.complete, true);
    assert.equal(m.children.find(c => c.name === 'jn').reparseSkipped, 1);
  });

  test('oldDays：mtime 早于 N 天的文件计入 oldBytes', async () => {
    const old = new Date(Date.now() - 40 * 86400000);
    fs.utimesSync(small, old, old);
    fs.utimesSync(big, old, old);
    const m = await measure(root, { oldDays: 30, timeBudgetMs: 30000 });
    assert.equal(m.oldDays, 30);
    assert.equal(m.oldBytes, alloc(big) + alloc(small));
  });

  test('边界：时间预算为 0 时如实标记未完成，数字是下界', async () => {
    const m = await measure(root, { timeBudgetMs: 0 });
    assert.equal(m.complete, false);
    assert.equal(m.truncatedReason, 'time-budget');
    assert.ok(m.allocatedBytes < alloc(big) + alloc(small) + alloc(inner) + alloc(extBig));
  });

  test('边界：已中止的 signal 标记为 aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const m = await measure(root, { signal: ac.signal, timeBudgetMs: 30000 });
    assert.equal(m.complete, false);
    assert.equal(m.truncatedReason, 'aborted');
  });

  test('边界：路径不存在时 exists=false 且不算未完成', async () => {
    const m = await measure(path.join(FX, 'no-such-dir'));
    assert.equal(m.exists, false);
    assert.equal(m.complete, true);
    assert.equal(m.allocatedBytes, 0);
  });

  test('边界：根目录拒绝访问时 exists=true、complete=false；子目录拒绝只计 denied', async () => {
    const orig = fs.promises.readdir;
    const deniedSub = path.join(root, 'b');
    fs.promises.readdir = async (p, o) => {
      if (path.resolve(p) === path.resolve(deniedSub)) { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; }
      return orig.call(fs.promises, p, o);
    };
    try {
      const sub = await measure(root, { timeBudgetMs: 30000 });
      assert.equal(sub.complete, true);
      assert.equal(sub.denied, 1);
      assert.deepEqual(sub.deniedSamples, [deniedSub]);
      assert.equal(sub.allocatedBytes, alloc(big) + alloc(small) + alloc(extBig));
      const r = await measure(deniedSub, { timeBudgetMs: 30000 });
      assert.equal(r.exists, true);
      assert.equal(r.complete, false);
      assert.equal(r.truncatedReason, null);
      assert.equal(r.denied, 1);
    } finally {
      fs.promises.readdir = orig;
    }
  });
});

// ---------- git ----------

describe('git 解析', () => {
  test('parseStatusV2：分支头、ahead/behind、各类条目；-z 重命名的原路径字段不能被误计', () => {
    const recs = [
      '# branch.oid 1111111111111111111111111111111111111111',
      '# branch.head feature/x',
      '# branch.upstream origin/feature/x',
      '# branch.ab +3 -1',
      '1 .M N... 100644 100644 100644 aaa bbb src/a.js',
      '2 R. N... 100644 100644 100644 aaa bbb R100 new name.js',
      '? looks-untracked.txt',              // 这是上一条重命名的原路径
      'u UU N... 100644 100644 100644 100644 a b c conflict.txt',
      '? new-dir/',
      '? other.txt',
    ];
    const r = git.parseStatusV2(recs.join('\0') + '\0');
    assert.equal(r.oid, '1111111111111111111111111111111111111111');
    assert.equal(r.head, 'feature/x');
    assert.equal(r.upstream, 'origin/feature/x');
    assert.equal(r.ahead, 3);
    assert.equal(r.behind, 1);
    assert.equal(r.trackedChanges, 2);
    assert.equal(r.untrackedEntries, 2);
    assert.equal(r.conflicts, 1);
  });

  test('parseStatusV2：detached 与 (initial)，无上游时 ahead 为 null', () => {
    const r = git.parseStatusV2('# branch.oid (initial)\0# branch.head (detached)\0');
    assert.equal(r.oid, null);
    assert.equal(r.head, '(detached)');
    assert.equal(r.ahead, null);
    assert.equal(r.trackedChanges + r.untrackedEntries + r.conflicts, 0);
  });

  test('parseWorktreeList：-z 记录、detached/locked/prunable', () => {
    const out = [
      'worktree E:/x/main', 'HEAD aaa', 'branch refs/heads/main', '',
      'worktree C:/wt/one', 'HEAD bbb', 'detached', 'locked reason here', '',
      'worktree C:/wt/two', 'HEAD ccc', 'branch refs/heads/feat', 'prunable gitdir file points to non-existent location', '',
    ].join('\0');
    const l = git.parseWorktreeList(out);
    assert.equal(l.length, 3);
    assert.equal(l[0].path, path.resolve('E:/x/main'));
    assert.equal(l[0].branch, 'main');
    assert.equal(l[1].detached, true);
    assert.equal(l[1].locked, true);
    assert.equal(l[1].branch, null);
    assert.equal(l[2].prunable, true);
    assert.equal(l[2].branch, 'feat');
  });
});

describe('git 采集器（手写 .git 夹具，只读查询）', () => {
  let groot, data, ctx;
  before(async () => {
    groot = path.join(FX, 'g');
    const main = path.join(groot, 'main');
    fakeRepo(main);
    write(path.join(main, 'a.txt'), 'untracked');
    fs.mkdirSync(path.join(main, 'sub', '.git'), { recursive: true });        // 无效标记：解析到上层 main，应去重
    write(path.join(main, 'sub', 's.txt'), 'x');
    fakeLinkedWorktree(main, path.join(FX, 'elsewhere', 'wt1'), 'wt1', 'feature');   // 不在发现根下，靠 worktree list 补入
    write(path.join(FX, 'elsewhere', 'wt1', 'b.txt'), Buffer.alloc(9000, 1));
    fakeRepo(path.join(groot, 'clean'));
    fs.mkdirSync(path.join(groot, 'broken', '.git'), { recursive: true });     // Git 不认的标记
    fakeRepo(path.join(groot, 'proj', 'node_modules', 'dep'));                  // 跳过目录里的仓库不发现
    fakeRepo(path.join(groot, 'deep', 'l2', 'l3', 'tooDeep'));                  // 超过 depth 不发现

    ctx = U.createContext({
      config: { projectRoots: [{ path: groot, depth: 3 }, { path: path.join(FX, 'missing-root'), depth: 2 }], discoverySkipDirs: ['node_modules'] },
      phase: 'git',
    });
    data = await git.run(ctx);
  });

  test('主路径：发现、去重、linked worktree 补入与 summary', () => {
    const paths = data.repos.map(r => path.basename(r.path)).sort();
    assert.deepEqual(paths, ['clean', 'main', 'wt1']);
    assert.equal(data.summary.total, 3);
    assert.equal(data.summary.dirty, 2);
    assert.equal(data.summary.clean, 1);
    assert.equal(data.summary.unchecked, 0, 'status 失败的仓库必须单列，不能混进 clean');
    assert.equal(data.summary.linkedWorktrees, 1);
    assert.equal(data.summary.linkedDirty, 1);
    assert.equal(data.summary.conflicts, 0);
    assert.equal(ctx.errors.length, 0);

    const main = data.repos.find(r => path.basename(r.path) === 'main');
    assert.equal(main.isLinkedWorktree, false);
    assert.equal(main.branch, 'main');
    assert.equal(main.head, null);
    assert.equal(main.untrackedEntries, 2);   // a.txt 与 sub/
    assert.equal(main.stashCount, 0);         // 没有 refs/stash 是 0，不是 null
    // 与 git worktree list 一致：第一项是主 worktree 自己，其后是 linked worktree
    assert.equal(main.worktrees.length, 2);
    assert.equal(U.norm(main.worktrees[0].path), U.norm(main.path));
    assert.equal(main.worktrees[0].branch, 'main');
    assert.equal(path.basename(main.worktrees[1].path), 'wt1');
    assert.equal(main.worktrees[1].branch, 'feature');
    assert.equal(main.worktrees[1].exists, true);
    assert.equal(main.worktrees[1].prunable, false);
    assert.ok(!('bare' in main.worktrees[1]));
    assert.deepEqual(data.repos.find(r => path.basename(r.path) === 'clean').worktrees, []);   // 没有 linked worktree 时留空
    assert.equal(main.allocatedBytes, null);

    const wt = data.repos.find(r => path.basename(r.path) === 'wt1');
    assert.equal(wt.isLinkedWorktree, true);
    assert.equal(U.norm(wt.mainWorktree), U.norm(main.path));
    assert.equal(wt.branch, 'feature');
    assert.equal(wt.dirty, true);
    assert.equal(wt.worktrees.length, 0);
    assert.ok(wt.allocatedBytes >= alloc(path.join(FX, 'elsewhere', 'wt1', 'b.txt')));
  });

  test('边界：stashCount 区分「无 stash」(0) 与「查询出错」(null)', async () => {
    const errs = [];
    assert.equal(await git.stashCount(path.join(groot, 'clean'), {}, git.makeStats(), errs), 0);
    assert.deepEqual(errs, []);
    assert.equal(await git.stashCount(path.join(groot, 'broken'), {}, git.makeStats(), errs), null);
    assert.equal(errs.length, 1);
    assert.match(errs[0], /^stash 查询失败/);
  });

  test('边界：Git 不认的 .git 标记进 invalidMarkers，上层仓库内的无效标记只去重', () => {
    const inv = data.invalidMarkers.map(m => path.relative(groot, m.path));
    assert.deepEqual(inv, ['broken']);
    assert.match(data.invalidMarkers[0].reason, /^存在 \.git 标记，但 Git 不能识别为仓库（空目录）：/);
    assert.ok(!data.repos.some(r => /tooDeep|dep$/.test(r.path)));
    assert.equal(data.roots.find(r => r.path.endsWith('missing-root')).exists, false);
    assert.ok(ctx.limits.some(l => l.includes('missing-root')));
  });
});

// ---------- space ----------

describe('space：Codex 独立版保留规则', () => {
  test('按版本号排序，保留 current 与上一版及更新的版本，其余可审', () => {
    const names = ['0.160.0-x86_64-pc-windows-msvc', '0.9.0-x86_64-pc-windows-msvc', '0.162.1-x86_64-pc-windows-msvc',
      '0.162.0-alpha.17.2-x86_64-pc-windows-msvc', '0.162.0-x86_64-pc-windows-msvc', '0.163.0-x86_64-pc-windows-msvc', 'weird'];
    const plan = space.planKeep(names, '0.162.1-x86_64-pc-windows-msvc', 2);
    assert.deepEqual(plan.map(p => p.name), ['weird', '0.9.0-x86_64-pc-windows-msvc', '0.160.0-x86_64-pc-windows-msvc',
      '0.162.0-alpha.17.2-x86_64-pc-windows-msvc', '0.162.0-x86_64-pc-windows-msvc', '0.162.1-x86_64-pc-windows-msvc', '0.163.0-x86_64-pc-windows-msvc']);
    const keep = Object.fromEntries(plan.map(p => [p.name, p.keep]));
    assert.equal(keep['0.162.1-x86_64-pc-windows-msvc'], true);
    assert.equal(keep['0.162.0-x86_64-pc-windows-msvc'], true);
    assert.equal(keep['0.163.0-x86_64-pc-windows-msvc'], true);   // 比 current 新：可能是待切换的更新
    assert.equal(keep.weird, true);                               // 认不出版本号的不建议删
    assert.equal(keep['0.162.0-alpha.17.2-x86_64-pc-windows-msvc'], false);
    assert.equal(keep['0.9.0-x86_64-pc-windows-msvc'], false);
    assert.equal(plan.filter(p => p.isCurrent).length, 1);
  });

  test('边界：没有 current 时保留最新的 keep 个', () => {
    const plan = space.planKeep(['1.0.0', '1.2.0', '1.10.0'], null, 2);
    assert.deepEqual(plan.filter(p => p.keep).map(p => p.name), ['1.2.0', '1.10.0']);
    assert.equal(plan.some(p => p.isCurrent), false);
  });
});

describe('space 采集器（夹具）', () => {
  let sroot, data, ctx;
  const cargoTarget = () => path.join(sroot, 'build', 'rust', 'target', 'debug', 'app.exe');
  before(async () => {
    sroot = path.join(FX, 's');
    // 缓存目标：A 级分项 + B 级分项
    write(path.join(sroot, 'cache', 'contentA', 'x.bin'), Buffer.alloc(120000, 1));
    write(path.join(sroot, 'cache', 'npxB', 'y.bin'), Buffer.alloc(60000, 1));
    write(path.join(sroot, 'cache', 'loose.txt'), 'z');
    write(path.join(sroot, 'pip', 'p.bin'), Buffer.alloc(80000, 1));
    fs.mkdirSync(path.join(sroot, 'wintemp'), { recursive: true });
    fs.symlinkSync(path.join(sroot, 'pip'), path.join(sroot, 'pip-link'), 'junction');        // 目标根本身是 junction
    // 构建目录
    const rust = path.join(sroot, 'build', 'rust');
    fakeRepo(rust, { gitignore: 'target/\n' });
    write(path.join(rust, 'Cargo.toml'), '[package]\n');
    write(cargoTarget(), Buffer.alloc(70000, 1));
    write(path.join(sroot, 'build', 'noCargo', 'target', 'z.bin'), Buffer.alloc(5000, 1));   // 无 Cargo.toml，不是候选
    const web = path.join(sroot, 'build', 'web');
    write(path.join(web, 'package.json'), '{}');
    write(path.join(web, 'node_modules', 'dep', 'index.js'), Buffer.alloc(3000, 1));
    write(path.join(web, 'node_modules', 'dep', 'node_modules', 'inner', 'i.js'), Buffer.alloc(3000, 1));
    write(path.join(sroot, 'build', 'py', '.venv', 'pyvenv.cfg'), 'home = x\n');
    write(path.join(sroot, 'build', 'py2', '.venv', 'lib.txt'), 'no cfg');                    // 缺 pyvenv.cfg，不是 venv
    fs.symlinkSync(rust, path.join(sroot, 'build', 'rust-link'), 'junction');                 // 不跟随，不重复计
    write(path.join(sroot, 'build', 'a', 'b', 'c', 'd', 'Cargo.toml'), '');
    write(path.join(sroot, 'build', 'a', 'b', 'c', 'd', 'target', 'deep.bin'), 'x');          // 超过 depth
    // Codex 独立版
    const rel = path.join(sroot, 'standalone', 'releases');
    for (const v of ['0.1.0-x', '0.2.0-x', '0.3.0-x']) write(path.join(rel, v, 'bin', 'codex.exe'), Buffer.alloc(40000, 1));
    fs.symlinkSync(path.join(rel, '0.3.0-x'), path.join(sroot, 'standalone', 'current'), 'junction');

    const config = {
      thresholds: { buildDirMinBytes: 1 },
      spaceDefaults: { timeBudgetSec: 30, concurrency: 8 },
      discoverySkipDirs: ['node_modules', '.venv', 'target'],
      spaceTargets: [
        { id: 'c', name: '测试缓存', path: path.join(sroot, 'cache'), category: 'cache', tier: 'A', breakdown: true,
          parts: [{ id: 'ca', name: 'A 分项', rel: 'contentA', tier: 'A' }, { id: 'cb', name: 'B 分项', rel: 'npxB', tier: 'B' }, { id: 'cm', name: '缺失分项', rel: 'nope', tier: 'A' }] },
        { id: 'p', name: '测试 pip', path: path.join(sroot, 'pip'), category: 'cache', tier: 'A' },
        { id: 'w', name: 'Windows Temp', path: path.join(sroot, 'wintemp'), category: 'temp', tier: 'C' },
        { id: 'gone', name: '不存在的目录', path: path.join(sroot, 'gone'), category: 'wsl', tier: 'C', protected: true },
        { id: 'jl', name: '链接根', path: path.join(sroot, 'pip-link'), category: 'cache', tier: 'C' },
      ],
      buildScan: {
        roots: [path.join(sroot, 'build')], depth: 4, timeBudgetSec: 30,
        kinds: [
          { kind: 'cargo-target', dirName: 'target', sibling: 'Cargo.toml' },
          { kind: 'next-build', dirName: '.next', sibling: 'package.json' },
          { kind: 'node-modules', dirName: 'node_modules', sibling: 'package.json', summaryOnly: true },
          { kind: 'python-venv', dirName: '.venv', sibling: 'pyvenv.cfg', siblingInside: true, summaryOnly: true },
        ],
      },
      codexStandalone: { root: path.join(sroot, 'standalone'), keep: 2 },
    };
    ctx = U.createContext({ config, phase: 'space' });
    // 进程表通过 Symbol 键传递（不会写进 scan.json）：最旧的版本正在运行，必须保留。
    ctx.sections = { processes: { status: 'ok', data: { [PROCS]: [{ pid: 4242, name: 'codex.exe', exePath: path.join(sroot, 'standalone', 'releases', '0.1.0-x', 'bin', 'codex.exe') }] } } };
    const orig = fs.promises.readdir;
    const denied = path.resolve(path.join(sroot, 'wintemp'));
    fs.promises.readdir = async (p, o) => {
      if (path.resolve(p) === denied) { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; }
      return orig.call(fs.promises, p, o);
    };
    try { data = await space.run(ctx); } finally { fs.promises.readdir = orig; }
  });

  test('主路径：targets/parts/children 与 tier 汇总', () => {
    assert.equal(ctx.errors.length, 0);
    assert.deepEqual(data.method, { allocated: 'lstat.blocks*512', dedup: 'dev:ino', followReparse: false });
    const c = data.targets.find(t => t.id === 'c');
    assert.equal(c.exists, true);
    assert.equal(c.complete, true);
    const pa = c.parts.find(p => p.id === 'ca'), pb = c.parts.find(p => p.id === 'cb'), pm = c.parts.find(p => p.id === 'cm');
    assert.equal(pa.allocatedBytes, alloc(path.join(sroot, 'cache', 'contentA', 'x.bin')));
    assert.equal(pa.tier, 'A');
    assert.equal(pb.tier, 'B');
    assert.equal(pm.exists, false);
    assert.equal(pm.allocatedBytes, 0);
    assert.deepEqual(c.children.map(k => k.name), ['contentA', 'npxB', 'loose.txt']);
    assert.deepEqual(Object.keys(c.children[0]).sort(), ['allocatedBytes', 'name']);

    const p = data.targets.find(t => t.id === 'p');
    assert.deepEqual(p.parts, []);
    assert.deepEqual(p.children, []);
    assert.equal(data.summary.tierABytes, pa.allocatedBytes + p.allocatedBytes);   // B 分项不计入 A

    const rust = data.buildDirs.find(b => b.kind === 'cargo-target');
    const old = data.codexStandalone.versions.filter(v => !v.keep);
    assert.equal(data.summary.tierBBytes, rust.allocatedBytes + old.reduce((s, v) => s + v.allocatedBytes, 0));
  });

  test('构建目录：kind/sibling 识别、不下钻、不跟随 junction、depth 边界、Git 检查', () => {
    assert.equal(data.buildDirs.length, 1);
    const b = data.buildDirs[0];
    assert.equal(U.norm(b.path), U.norm(path.join(sroot, 'build', 'rust', 'target')));
    assert.equal(b.allocatedBytes, alloc(cargoTarget()));
    assert.equal(U.norm(b.repo), U.norm(path.join(sroot, 'build', 'rust')));
    assert.equal(b.trackedFiles, 0);
    assert.equal(b.ignored, true);
    const nm = data.buildSummary.find(s => s.kind === 'node-modules');
    const venv = data.buildSummary.find(s => s.kind === 'python-venv');
    assert.equal(nm.count, 1);              // 嵌套的 node_modules 不单独计
    assert.equal(nm.logicalBytes, 6000);
    assert.equal(nm.complete, true);
    assert.equal(venv.count, 1);
    assert.deepEqual(data.buildSummary.map(s => s.kind), ['node-modules', 'python-venv']);
  });

  test('边界：无权限目录不能记成 0、不存在的目录写明未测量；Codex 版本 keep', () => {
    const w = data.targets.find(t => t.id === 'w');
    assert.equal(w.exists, true);
    assert.equal(w.complete, false);
    assert.ok(ctx.limits.includes('Windows Temp 当前权限无法读取，未提权，不能记成 0'));
    const jl = data.targets.find(t => t.id === 'jl');
    assert.equal(jl.exists, true);
    assert.equal(jl.allocatedBytes, 0);
    assert.equal(jl.complete, false);                // 不跟随链接得到的 0 不是「已知为 0」
    assert.equal(jl.reparseSkipped, 1);
    assert.ok(ctx.limits.some(l => l.startsWith('链接根 本身是目录链接')));
    const gone = data.targets.find(t => t.id === 'gone');
    assert.equal(gone.exists, false);
    assert.equal(gone.protected, true);
    assert.ok(ctx.limits.some(l => l.startsWith('不存在的目录 路径不存在')));

    const cs = data.codexStandalone;
    assert.equal(path.basename(cs.current), '0.3.0-x');
    assert.deepEqual(cs.versions.map(v => [v.name, v.isCurrent, v.keep, v.running]),
      [['0.3.0-x', true, true, false], ['0.2.0-x', false, true, false], ['0.1.0-x', false, true, true]],
      '运行中的旧版本必须保留（进程表来自 Symbol 键）');
    assert.ok(cs.versions.every(v => v.allocatedBytes > 0));
  });
});
