'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');

const Q = require('../src/actions/quarantine');

const ROOT = path.join(os.tmpdir(), `cm-quarantine-invariants-${process.pid}-${Date.now()}`);
fs.mkdirSync(ROOT, { recursive: true });
let seq = 0;
const caseDir = () => { const d = path.join(ROOT, `c${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };

test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

test('renameNoReplace：目标已存在时文件不被覆盖（源与目标都保留）', async () => {
  const d = caseDir();
  const from = path.join(d, 'a.txt');
  const to = path.join(d, 'b.txt');
  fs.writeFileSync(from, 'A');
  fs.writeFileSync(to, 'B');
  await assert.rejects(Q.renameNoReplace(from, to), /目标已存在/);
  assert.equal(fs.readFileSync(to, 'utf8'), 'B', '目标内容不得被覆盖');
  assert.equal(fs.readFileSync(from, 'utf8'), 'A', '源文件应保持原样');
});

test('renameNoReplace：目录不会被盖到同名文件上', async () => {
  const d = caseDir();
  const from = path.join(d, 'dir');
  const to = path.join(d, 'target');
  fs.mkdirSync(from);
  fs.writeFileSync(path.join(from, 'inner.txt'), 'inside');
  fs.writeFileSync(to, 'file-at-target');
  await assert.rejects(Q.renameNoReplace(from, to), /目标已存在/);
  assert.equal(fs.readFileSync(to, 'utf8'), 'file-at-target', '同名文件不得被目录覆盖');
  assert.equal(fs.readFileSync(path.join(from, 'inner.txt'), 'utf8'), 'inside');
});

test('renameNoReplace：目标不存在时目录与文件都能移动', async () => {
  const d = caseDir();
  const dirFrom = path.join(d, 'd1');
  fs.mkdirSync(dirFrom);
  fs.writeFileSync(path.join(dirFrom, 'x.txt'), 'x');
  await Q.renameNoReplace(dirFrom, path.join(d, 'd2'));
  assert.equal(fs.readFileSync(path.join(d, 'd2', 'x.txt'), 'utf8'), 'x');
  const fileFrom = path.join(d, 'f1');
  fs.writeFileSync(fileFrom, 'F');
  await Q.renameNoReplace(fileFrom, path.join(d, 'f2'));
  assert.equal(fs.readFileSync(path.join(d, 'f2'), 'utf8'), 'F');
  assert.equal(fs.existsSync(fileFrom), false);
});

test('回滚：隔离对象已被替换时不报告成功；无指纹的旧记录按失败处理', async () => {
  const d = caseDir();
  const target = path.join(d, 'build');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'out.bin'), 'old');
  const m = await Q.quarantineInPlace(target, '20260101-000000', { files: 1, allocatedBytes: 3, complete: true });
  assert.ok(m.id && Number.isFinite(m.id.ino), '隔离记录必须带对象指纹');

  // 模拟「已经恢复过，但原位置后来被别的对象占用」：不能当成已恢复
  fs.renameSync(m.to, m.from);
  fs.rmSync(m.from, { recursive: true, force: true });
  fs.mkdirSync(m.from);
  fs.writeFileSync(path.join(m.from, 'new.bin'), 'new');
  const r1 = await Q.restoreMoves([m]);
  assert.equal(r1.ok, false);
  assert.match(r1.summary, /不是当初隔离的那一份/);
  assert.equal(fs.readFileSync(path.join(m.from, 'new.bin'), 'utf8'), 'new', '不得动新对象');

  // 旧记录没有指纹：隔离位置和原路径只剩一边时无法核实，报失败而不是「此前已恢复」
  fs.rmSync(m.from, { recursive: true, force: true });
  fs.mkdirSync(m.from);
  const legacy = { from: m.from, to: m.to };
  const r2 = await Q.restoreMoves([legacy]);
  assert.equal(r2.ok, false);
  assert.match(r2.summary, /没有对象指纹/);
});

test('回滚：隔离位置上的对象被替换时拒绝', async () => {
  const d = caseDir();
  const target = path.join(d, 'site');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'a.txt'), 'a');
  const m = await Q.quarantineInPlace(target, '20260101-000001', { files: 1, allocatedBytes: 1, complete: true });
  fs.rmSync(m.to, { recursive: true, force: true });
  fs.mkdirSync(m.to);
  fs.writeFileSync(path.join(m.to, 'imposter.txt'), 'x');
  const r = await Q.restoreMoves([m]);
  assert.equal(r.ok, false);
  assert.match(r.summary, /与记录不符/);
  assert.equal(fs.existsSync(path.join(m.from, 'imposter.txt')), false);
});

test('回滚：正常路径仍可恢复，并核验恢复后的对象身份', async () => {
  const d = caseDir();
  const target = path.join(d, 'ok-build');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'f.txt'), 'v');
  const m = await Q.quarantineInPlace(target, '20260101-000002', { files: 1, allocatedBytes: 1, complete: true });
  const r = await Q.restoreMoves([m]);
  assert.equal(r.ok, true, r.summary);
  assert.equal(fs.readFileSync(path.join(target, 'f.txt'), 'utf8'), 'v');
});

test('入口文件回滚：原名被替换时拒绝，正常时恢复', async () => {
  const d = caseDir();
  const bin = path.join(d, 'bin');
  fs.mkdirSync(bin);
  const file = path.join(bin, 'tool.cmd');
  fs.writeFileSync(file, '@echo off\r\n');
  const r1 = await Q.disableFiles([file]);
  assert.equal(r1.ok, true, r1.error);
  const rn = r1.renames[0];
  assert.ok(rn.id, '改名记录必须带对象指纹');

  // 隔离文件被替换
  fs.unlinkSync(rn.to);
  fs.writeFileSync(rn.to, 'imposter');
  const back = await Q.restoreRenames([rn]);
  assert.equal(back.ok, false);
  assert.match(back.summary, /与记录不符/);
  assert.equal(fs.existsSync(rn.from), false);

  // 正常恢复
  fs.unlinkSync(rn.to);
  fs.writeFileSync(rn.to, '@echo off\r\n');
  const rn2 = { ...rn, id: null };
  const ok = await Q.restoreRenames([rn2]);
  assert.equal(ok.ok, true, ok.summary);
  assert.equal(fs.readFileSync(file, 'utf8'), '@echo off\r\n');
});

test('永久删除中途异常：保留此前已删除的条目（部分结果）', async () => {
  const d = caseDir();
  const q1 = path.join(d, 'one.cm-quarantine-1');
  const q2 = path.join(d, 'two.cm-quarantine-2');
  fs.mkdirSync(q1); fs.writeFileSync(path.join(q1, 'a'), 'a');
  fs.mkdirSync(q2); fs.writeFileSync(path.join(q2, 'b'), 'b');
  // 受控注入：模拟第二个目录在 rm 时被占用（Windows 上真实复现需要外部进程锁）
  const orig = fsp.rm;
  fsp.rm = async (p, o) => {
    if (String(p).includes('two.cm-quarantine-2')) throw Object.assign(new Error('EACCES: 模拟文件被占用'), { code: 'EACCES' });
    return orig.call(fsp, p, o);
  };
  let r;
  try {
    r = await Q.purge([q1, q2], [q1, q2]);
  } finally {
    fsp.rm = orig;
  }
  assert.equal(r.ok, false);
  assert.match(r.summary, /永久删除中断/);
  assert.deepEqual(r.removed, [q1], '已删除的第一项必须返回，供源记录写入删除标记');
  assert.equal(fs.existsSync(q1), false);
  assert.equal(fs.existsSync(q2), true, '失败的那一项应保留，便于重试');
  fs.rmSync(q2, { recursive: true, force: true });
});
