'use strict';
// 内嵌 PowerShell 抽出后的守门测试（Phase 2）：
// 1) src/ps/*.ps1 全部能被 PowerShell 自己的解析器读通（一次 pwsh 调用，避免每段起一个进程）；
// 2) 代码里引用的脚本名都存在（防止改名后到运行期才报错）；
// 3) psFill 未提供的占位符原样保留（提醒调用方漏传参数会被 PS 解析器看见，而不是被悄悄清空）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const U = require('../src/util');

const ROOT = path.resolve(__dirname, '..');
const PS_DIR = path.join(ROOT, 'src', 'ps');

const psFileNames = () => fs.readdirSync(PS_DIR).filter(n => n.toLowerCase().endsWith('.ps1')).sort();

test('src/ps 下的脚本全部通过 PowerShell 语法解析', async () => {
  const files = psFileNames().map(n => path.join(PS_DIR, n));
  assert.ok(files.length >= 20, `脚本数量异常：${files.length}`);
  const script = [
    '$files = @((ConvertFrom-Json $env:CM_PS_FILES))',
    '$bad = @()',
    'foreach ($f in $files) {',
    '  $tokens = $null; $errors = $null',
    "  [System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$tokens, [ref]$errors) | Out-Null",
    '  foreach ($e in $errors) { $bad += [pscustomobject]@{ file = (Split-Path -Leaf $f); message = "$($e.Message)"; line = [int]$e.Extent.StartLineNumber } }',
    '}',
    '[pscustomobject]@{ count = $files.Count; errors = @($bad) } | ConvertTo-Json -Depth 5 -Compress -AsArray',
  ].join('\n');
  const r = await U.pwshJson(script, { timeoutMs: 120000, env: { ...process.env, CM_PS_FILES: JSON.stringify(files) } });
  assert.equal(r.ok, true, `PowerShell 解析调用失败：${r.error}`);
  const data = r.data && (Array.isArray(r.data) ? r.data[0] : r.data);
  assert.equal(data.count, files.length);
  assert.deepEqual([...data.errors], [], `语法错误：\n${JSON.stringify(data.errors, null, 2)}`);
});

test('代码里引用的 ps 脚本都存在', () => {
  const referenced = new Set();
  const walk = dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!e.name.endsWith('.js')) continue;
      const s = fs.readFileSync(p, 'utf8');
      for (const m of s.matchAll(/\b(?:ps|psFill)\(\s*'([a-z0-9-]+)'/g)) referenced.add(m[1]);
    }
  };
  walk(path.join(ROOT, 'src'));
  const have = new Set(fs.readdirSync(PS_DIR).filter(n => n.endsWith('.ps1')).map(n => n.replace(/\.ps1$/, '')));
  const missing = [...referenced].filter(n => !have.has(n)).sort();
  assert.deepEqual(missing, [], `引用了不存在的脚本：${missing.join('、')}`);
  assert.ok(referenced.size >= 18, `引用数量异常：${referenced.size}`);
});

test('psFill：未提供的占位符原样保留，全部提供时逐字替换', () => {
  const filled = U.psFill('action-process-inspect', { PID: 4321 });
  assert.ok(filled.includes('ProcessId=4321'));
  assert.ok(!filled.includes('{{PID}}'));
  const partial = U.psFill('action-process-end', { PID: 1 });
  assert.ok(partial.includes('{{CREATED_AT}}'), '漏传的占位符必须原样留下，便于发现调用方漏参数');
});
