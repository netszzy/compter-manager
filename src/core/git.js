'use strict';
// 只读 Git：白名单子命令、禁用可选锁与自动维护、中和仓库配置里的 filter 驱动。

const { run } = require('./proc');

const GIT_READONLY_ARGS = [
  '--no-optional-locks',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false',
  '-c', 'maintenance.auto=false',
  '-c', 'gc.auto=0',
  '-c', 'core.quotePath=false',
  '-c', 'color.ui=false',
];
const GIT_ENV = () => ({ ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', PAGER: 'cat' });

// 只有这些输出才说明「这个目录确实不是 Git 仓库/标记无效」。
// dubious ownership、权限拒绝、配置损坏等失败都意味着查询没完成，不能据此隔离 .git。
const NOT_REPO_RE = /not a git repository|does not appear to be a git repository|not a gitdir|invalid gitfile format|bad gitdir/i;
const isNotRepoError = text => NOT_REPO_RE.test(String(text || ''));

// 只允许实际用到的查询类子命令（没用到就不放行）；任何写操作在这里就被拒绝。
// log/diff/show 会执行 textconv、外部 diff，故不在白名单内。
const GIT_READONLY_SUBCOMMANDS = new Set([
  'status', 'rev-parse', 'worktree', 'ls-files', 'check-ignore', 'rev-list', 'config', 'version',
]);
const GIT_CONFIG_READ = new Set(['--get', '--get-all', '--get-regexp', '--list', '-l']);
// 这些子命令可能为比对内容而运行 clean/process filter（例如 git-lfs filter-process），需先中和
const GIT_FILTER_SENSITIVE = new Set(['status']);

// 读出该仓库（含 system/global/local）配置的全部 filter 驱动名，生成「空命令 + 非必需」覆盖。
// git 对空的 clean/process 命令不执行，required=false 让它直接按原始内容比对。
async function gitFilterOverrides(dir, opts) {
  const exec = typeof opts.run === 'function' ? opts.run : run;
  const res = await exec('git', [...GIT_READONLY_ARGS, '-C', dir, 'config', '--get-regexp', '^filter\\.'],
    { timeoutMs: 20000, env: GIT_ENV(), encoding: 'utf8', signal: opts && opts.signal });
  const names = new Set();
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = line.match(/^filter\.(.+)\.(clean|smudge|process|required)\s/i);
    if (m) names.add(m[1]);
  }
  const out = [];
  for (const n of names) out.push('-c', `filter.${n}.clean=`, '-c', `filter.${n}.process=`, '-c', `filter.${n}.required=false`);
  return { args: out, names: [...names], ok: res.code === 0 || (res.code === 1 && !res.stdout.trim()) };
}

function git(dir, args, opts = {}) {
  const sub = args[0];
  // opts.run 只为测试注入实参断言而存在（默认仍是本模块的 run），生产调用路径不变。
  const exec = typeof opts.run === 'function' ? opts.run : run;
  const { run: _ignoredRun, ...runOpts0 } = opts;
  if (!GIT_READONLY_SUBCOMMANDS.has(sub)) throw new Error(`git ${sub} is not allowed (read-only)`);
  if (sub === 'worktree' && args[1] !== 'list') throw new Error('only `git worktree list` is allowed');
  if (sub === 'config' && !args.slice(1).some(a => GIT_CONFIG_READ.has(a))) {
    throw new Error('only read-only git config queries are allowed');
  }
  if (args.slice(1).some(a => /^--(output|ext-diff|textconv|exec)\b/.test(a))) throw new Error('git option not allowed (read-only)');
  const base = [...GIT_READONLY_ARGS, '-C', dir];
  const runOpts = { timeoutMs: 60000, env: GIT_ENV(), encoding: 'utf8', ...runOpts0 };
  if (!GIT_FILTER_SENSITIVE.has(sub)) return exec('git', [...base, ...args], runOpts);
  return gitFilterOverrides(dir, { ...opts, run: exec }).then(f => {
    if (!f.ok) {
      // 读不出驱动名就不冒险运行可能触发 filter 的命令
      return { code: -1, stdout: '', stderr: '', error: '无法读取 filter 配置，已跳过以免执行仓库配置的外部 filter', timedOut: false, truncated: false, ms: 0 };
    }
    return exec('git', [...base, ...f.args, ...args], runOpts).then(r => Object.assign(r, { filtersNeutralized: f.names }));
  });
}

module.exports = { git, GIT_READONLY_ARGS, GIT_READONLY_SUBCOMMANDS, gitFilterOverrides, NOT_REPO_RE, isNotRepoError };
