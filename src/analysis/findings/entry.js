'use strict';
const { MANAGER_LABEL, SEVERITIES } = require('../constants.js');
const { arr, inside, objs, samePath, str, uniq } = require('../lib.js');
const { preferredInstall } = require('../facts.js');

function shadowedWrapperPaths(a) {
  if (!a || a.status !== 'ok' || !a.primary || !a.version) return [];
  const installs = objs(a.installs);
  const own = p => installs.find(i => i.root && p && inside(i.root, p)) || null;
  const pr = objs(a.resolutions).find(r => samePath(r.path, a.primary));
  const prim = own(a.primary) || (pr && pr.wrapperTarget ? own(pr.wrapperTarget) : null);
  return objs(a.resolutions).filter(r => {
    if (r.kind !== 'wrapper' || r.targetExists !== true || !r.wrapperTarget || samePath(r.path, a.primary)) return false;
    if (prim && inside(prim.root, r.wrapperTarget)) return false;
    const inst = own(r.wrapperTarget);
    return !!inst && require('../../version').isOlder(inst.version, a.version); // 只算严格更旧；同版本多半是刻意兜底，更新的不当旧入口
  }).map(r => r.path);
}

function installText(i) {
  const label = i.manager === 'npm' && i.npmPrefix ? `npm 全局包（prefix ${i.npmPrefix}）` : (MANAGER_LABEL[i.manager] || i.manager || '未知来源');
  return `${label} ${i.version || '版本未知'}${i.packageName ? `（${i.packageName}）` : ''}`;
}

// 能由本工具移除的重复安装：pnpm 全局包，或以非默认 prefix 安装的 npm 包
const removableDup = i => i.manager === 'pnpm' || (i.manager === 'npm' && !!i.npmPrefix);
const removeCmdText = (i, pkg) => i.manager === 'pnpm' ? `pnpm remove -g ${pkg}` : `npm uninstall -g --prefix ${i.npmPrefix} ${pkg}`;

function entryFindings(e, add) {
  if (!e) return;
  for (const { agent: a, issues } of e.broken) {
    const brokenRes = objs(a.resolutions).filter(r => r.targetExists === false);
    const targets = uniq(brokenRes.map(r => r.wrapperTarget));
    add({
      id: `entry-broken-${a.id}`, severity: 'medium', category: 'entry', section: 'agents',
      title: brokenRes.length || issues.length
        ? `${a.name} 入口失效：包装器仍在，但目标程序已不存在`
        : `${a.name} 入口失效`,
      detail: [issues.map(i => i.detail).filter(Boolean).join('；'),
        targets.length && !issues.some(i => targets.some(t => str(i.detail).includes(t))) ? `包装器指向：${targets.join('、')}` : '',
        '后续由用户选择「恢复安装」还是「仅隔离失效包装器」；本工具不会自动执行任何一种。']
        .filter(Boolean).join('。').replace(/。。/g, '。'),
      paths: uniq([...issues.flatMap(i => arr(i.paths)), ...brokenRes.map(r => r.path)]),
    });
  }
  for (const { agent: a, issues, severity } of e.multi) {
    const installs = objs(a.installs);
    const pref = preferredInstall(a);
    const others = installs.filter(i => i !== pref);
    const n = Math.max(installs.length, 2);
    const offPathOnly = others.length > 0 && others.every(i => i.onPath === false);
    add({
      id: `entry-multi-${a.id}`, severity, category: 'entry', section: 'agents',
      title: offPathOnly ? `${a.name} 另有 ${others.length} 份不在 PATH 上的安装` : `${a.name} 有 ${n} 套入口并存`,
      detail: [
        pref ? `当前优先入口：${installText(pref)}${a.primary ? `，${a.primary}` : ''}` : (a.primary ? `当前优先入口：${a.primary}` : ''),
        others.length ? `另有 ${others.map(i => installText(i) + (i.onPath === false ? '，无 PATH 入口指向' : '')).join('、')}` : issues.map(i => i.detail).filter(Boolean).join('；'),
        '不要直接删除旧目录：先检查快捷方式和启动配置是否仍引用旧版',
      ].filter(Boolean).join('；') + '。',
      paths: uniq([...issues.flatMap(i => arr(i.paths)), ...others.map(i => i.root)]),
    });
  }
  for (const { agent: a, issues } of e.disabled) {
    const offPath = objs(a.installs).filter(i => i.onPath === false);
    add({
      id: `entry-disabled-${a.id}`, severity: 'info', category: 'entry', section: 'agents',
      title: `${a.name} 有已停用的包装器`,
      detail: [issues.map(i => i.detail).filter(Boolean).join('；'),
        offPath.length ? `另有不在 PATH 上的安装：${offPath.map(installText).join('、')}` : '',
        '属于入口与用途需要厘清，不是自动卸载依据'].filter(Boolean).join('；') + '。',
      paths: uniq(issues.flatMap(i => arr(i.paths))),
    });
  }
  for (const { agent: a, code, issues } of e.other) {
    add({
      id: `entry-${code}-${a.id}`, severity: SEVERITIES.includes(issues[0].severity) ? issues[0].severity : 'low',
      category: 'entry', section: 'agents',
      title: code === 'shadowed' ? `${a.name} 的入口被同名命令遮蔽` : `${a.name} 版本查询失败`,
      detail: issues.map(i => i.detail).filter(Boolean).join('；') || '需要人工核对实际入口。',
      paths: uniq(issues.flatMap(i => arr(i.paths))),
    });
  }
  for (const c of e.mismatches) {
    const expected = objs(c.resolutions).filter(r => !samePath(r.path, c.primary)).map(r => r.path);
    add({
      id: `${c.id}-command-mismatch`, severity: 'low', category: 'entry', section: 'agents',
      title: `${c.command || c.id} 命令优先解析到 ${c.resolvesTo || c.primary || '未知程序'}，而不是 ${c.expect || '预期程序'}`,
      detail: `首选入口：${c.primary || '未知'}${expected.length ? `；其他同名入口：${expected.slice(0, 3).join('、')}` : ''}。这是入口与用途需要厘清，不是自动卸载依据。`,
      paths: uniq([c.primary, ...expected]),
    });
  }
  if (e.codexDiffers) {
    const bv = uniq(e.backends.map(b => b.version));
    add({
      id: 'codex-backend-differs', severity: 'info', category: 'entry', section: 'agents',
      title: `Codex 独立 CLI ${e.codexCli.version} 与桌面内置后端 ${bv.join('、')} 版本不同`,
      detail: '两者用途不同：独立 CLI 供终端使用，桌面后端随桌面应用更新。不能简单当作「重复垃圾」删除。',
      paths: uniq([e.codexCli.primary, ...e.backends.map(b => b.path)]),
    });
  }
}

function toolFindings(e, add) {
  if (!e) return;
  const t = e.tools;
  const ver = x => (x && x.version ? ` ${x.version}` : '');
  if (t.procexp) {
    add(t.procexp.installed ? {
      id: 'procexp-installed', severity: 'info', category: 'tooling', section: 'agents',
      title: `Process Explorer${ver(t.procexp)} 已安装，可直接用于诊断`,
      detail: '先普通权限运行；显示进程树并增加 PID、CPU、Private Bytes、Working Set 等列；文件删不掉时用句柄搜索定位占用者；优先在应用内正常结束任务，不用 Kill Process Tree。',
      paths: [t.procexp.path],
    } : {
      id: 'procexp-missing', severity: 'info', category: 'tooling', section: 'agents',
      title: 'Process Explorer 未安装（进程与占用诊断可另行批准安装）',
      detail: '批准后从微软 Sysinternals 官方页面取得，先普通权限运行，不当「加速器」。',
      paths: [],
    });
  }
  if (t.wiztree) {
    add(t.wiztree.installed ? {
      id: 'wiztree-installed', severity: 'info', category: 'tooling', section: 'agents',
      title: `WizTree${ver(t.wiztree)} 已安装，可用于磁盘可视化盘点`,
      detail: '用 Allocated／实际分配空间排序，先定位报告列出的缓存目录；不启用任何清理动作，不对会话、数据库、模型或源码执行「看起来很大就删」。',
      paths: [t.wiztree.path],
    } : {
      id: 'wiztree-missing', severity: 'info', category: 'tooling', section: 'agents',
      title: 'WizTree 未安装（磁盘可视化盘点可另行批准安装）',
      detail: '批准安装后从官方入口取得，先不启用任何清理动作，用 Allocated／实际分配空间排序。',
      paths: [],
    });
  }
  if (t.pane) {
    add(t.pane.installed ? {
      id: 'pane-installed', severity: 'info', category: 'tooling', section: 'agents',
      title: 'Pane 已安装：只用于无敏感数据试点，不直接接管正式项目',
      detail: '先核查自动复制密钥文件、跨机器访问、删除会话时清理 Worktree 等行为的实际开关。',
      paths: [t.pane.path],
    } : {
      id: 'pane-missing', severity: 'info', category: 'tooling', section: 'agents',
      title: 'Pane 未安装，仅建议无敏感数据试点',
      detail: 'README 描述了自动复制项目密钥文件、跨机器访问、删除会话时清理 Worktree 等行为，需先验证边界；不必立即安装。',
      paths: [],
    });
  }
}

module.exports = { shadowedWrapperPaths, installText, removableDup, removeCmdText, entryFindings, toolFindings };
