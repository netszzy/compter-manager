'use strict';
// 动作定义：entry 族（Phase 3 自 catalog.js 按族迁出，正文未改）。
const { def } = require('../registry');
const { H, MIN, NO_SCAN, OK, PKG_RE, Q, U, V, badParams, body, busyCheck, findDupInstall, fsCmd, fsp, home, installOf, keptShadowed, no, path, pickCommand, primaryInstall, quarantineEntry, queryManagerVersion, referenceChecks, referencedByLiveEntries, renameResultChecks, resolveCommand, resolveNpm, resolveTool, scanFreshCheck, shadowedWrappers, target } = require('../_shared');
def({
  id: 'entry.quarantine-wrapper', title: '隔离失效命令入口', suggestion: 'entry',
  paramsSpec: { command: '命令名，如 gemini' },
  normalize: p => ({ command: pickCommand(p) }),
  instances: scan => {
    const d = H.sec(scan, 'agents');
    return H.arr(d && d.cli).filter(a => H.arr(a.resolutions).some(r => r.kind === 'wrapper' && r.targetExists === false))
      .map(a => ({ command: a.command }));
  },
  confirm: p => `隔离 ${p.command} 失效入口`,
  available(scan, config, params) {
    if (!scan) return NO_SCAN;
    const a = H.cliAgent(scan, params.command);
    if (!a) return no('巡检中没有这个命令');
    if (!H.arr(a.resolutions).some(r => r.kind === 'wrapper' && r.targetExists === false)) return no('巡检没有发现这个命令的失效包装器');
    return OK;
  },
  async plan(env, params) {
    const a = H.cliAgent(env.scan, params.command);
    const broken = H.arr(a && a.resolutions).filter(r => r.kind === 'wrapper' && r.targetExists === false);
    const dirs = H.uniqPaths(broken.map(r => r.dir || path.dirname(r.path)));
    // 只处理巡检登记为失效包装器的路径；不能把目录里同名的用户脚本因为「解析出一个缺失目标」就一起改名。
    const allowed = new Set(broken.map(r => U.norm(r.path)));
    const cands = [], skipped = [];
    for (const dir of dirs) {
      let names = [];
      try { names = await fsp.readdir(dir); } catch { skipped.push(`${dir}（无法读取目录）`); continue; }
      for (const name of names.filter(n => H.isWrapperName(n, params.command)).sort()) {
        const file = path.join(dir, name);
        if (a.status === 'ok' && H.samePath(file, a.primary)) { skipped.push(`${file}（首选入口且状态正常，保留）`); continue; }
        const st = await H.lstatSafe(file);
        if (!st || !st.isFile() || st.size > 256 * 1024) { skipped.push(`${file}（不是普通小文件）`); continue; }
        const res = H.arr(a.resolutions).find(r => H.samePath(r.path, file));
        const tgt = res && res.wrapperTarget ? res.wrapperTarget : H.parseWrapperTarget(await fsp.readFile(file, 'utf8'), dir);
        if (!tgt) { skipped.push(`${file}（看不出目标，保留）`); continue; }
        if (await U.exists(tgt)) { skipped.push(`${file}（目标仍存在，保留）`); continue; }
        // 只处理巡检登记为失效包装器的路径；不能把目录里同名的用户脚本因为「解析出一个缺失目标」就一起改名。
        if (!allowed.has(U.norm(file))) { skipped.push(`${file}（不在巡检登记的失效入口中，保留）`); continue; }
        cands.push({ file, size: st.size, mtimeMs: Math.round(st.mtimeMs), target: tgt });
      }
    }
    const wrefs = await referencedByLiveEntries(a, cands.map(c => c.file), cands.map(c => c.file));
    for (const [file, by] of wrefs) skipped.push(`${file}（被 ${by} 引用，保留）`);
    for (let i = cands.length - 1; i >= 0; i--) if (wrefs.has(cands[i].file)) cands.splice(i, 1);
    const pre = [scanFreshCheck(env), H.pc('找到目标缺失的包装器', cands.length > 0, cands.length ? `${cands.length} 个：${cands.map(c => path.basename(c.file)).join('、')}` : '现场没有目标缺失的包装器（可能已修复）')];
    for (const c of cands) {
      const dest = `${c.file}${Q.WRAPPER_TAG}`;
      const taken = await H.lstatSafe(dest);
      pre.push(H.pc(`隔离名可用：${path.basename(dest)}`, !taken, taken ? `${dest} 已存在` : '可用'));
    }
    const others = H.arr(a && a.resolutions).filter(r => !cands.some(c => H.samePath(c.file, r.path)) && r.kind !== 'disabled');
    return body({
      summary: `把 ${params.command} 的 ${cands.length} 个失效包装器原地改名为 *${Q.WRAPPER_TAG}`,
      targets: cands.map(c => target(path.basename(c.file), c.file, c.size, `指向不存在的 ${c.target}`, { mtimeMs: c.mtimeMs })),
      commands: cands.map(c => fsCmd(`重命名 "${c.file}" → "${path.basename(c.file)}${Q.WRAPPER_TAG}"`)),
      keep: [...skipped.map(s => `保留 ${s}`), ...others.map(r => `保留其他入口 ${r.path}`)],
      impact: [
        `之后 ${params.command} 不再解析到这些失效包装器`,
        others.some(r => r.kind === 'native' || r.targetExists) ? '其他可用入口仍会生效' : `若没有其他入口，${params.command} 会提示找不到命令，可再执行「重新安装」`,
      ],
      backup: `原地改名为 <名字>${Q.WRAPPER_TAG}，文件内容不变`,
      rollback: '改回原名；若原名已被新文件占用则拒绝回滚',
      prechecks: pre,
    });
  },
  ...quarantineEntry('失效入口'),
  async verify(env, plan, result) {
    const renames = H.arr(result.details && result.details.renames);
    const checks = await renameResultChecks(renames);
    const cmd = plan.params.command;
    const res = await resolveCommand(env, cmd);
    const still = res.paths.filter(p => renames.some(r => H.samePath(r.from, p)));
    checks.push({ name: `${cmd} 不再解析到失效入口`, ok: res.ok && !still.length, detail: !res.ok ? `无法查询：${res.error}` : (still.length ? `仍解析到 ${still.join('、')}` : (res.paths.length ? `当前解析：${res.paths[0]}` : '当前没有可用入口')) });
    return { ok: checks.every(c => c.ok), checks };
  },
});
def({
  id: 'entry.quarantine-shadowed', title: '隔离被遮蔽的旧入口', suggestion: 'entry',
  paramsSpec: { command: '命令名，如 kimi' },
  normalize: p => ({ command: pickCommand(p) }),
  instances: scan => {
    const d = H.sec(scan, 'agents');
    return H.arr(d && d.cli).filter(a => shadowedWrappers(a).length).map(a => ({ command: a.command }));
  },
  confirm: p => `隔离 ${p.command} 旧入口`,
  available(scan, config, params) {
    if (!scan) return NO_SCAN;
    const a = H.cliAgent(scan, params.command);
    if (!a) return no('巡检中没有这个命令');
    if (a.status !== 'ok') return no('首选入口状态不是 ok，先修好首选入口');
    const kept = keptShadowed(config, params.command);
    if (kept) return no(`配置里登记为刻意保留：${kept.reason || '见 entryPolicy.keepShadowed'}`);
    if (!shadowedWrappers(a).length) return no('巡检没有发现指向更旧版本安装的包装器（同版本、更新或版本无法比较的都保留）');
    return OK;
  },
  async plan(env, params) {
    const a = H.cliAgent(env.scan, params.command);
    const shadow = shadowedWrappers(a);
    const prim = primaryInstall(a);
    const dirs = H.uniqPaths(shadow.map(r => r.dir || path.dirname(r.path)));
    const allowed = new Set(shadow.map(r => U.norm(r.path)));
    const cands = [], skipped = [];
    for (const dir of dirs) {
      let names = [];
      try { names = await fsp.readdir(dir); } catch { skipped.push(`${dir}（无法读取目录）`); continue; }
      for (const name of names.filter(n => H.isWrapperName(n, params.command)).sort()) {
        const file = path.join(dir, name);
        if (!allowed.has(U.norm(file))) { skipped.push(`${file}（不在巡检登记的旧入口中，保留）`); continue; }
        if (H.samePath(file, a.primary)) { skipped.push(`${file}（首选入口，保留）`); continue; }
        const st = await H.lstatSafe(file);
        if (!st || !st.isFile() || st.size > 256 * 1024) { skipped.push(`${file}（不是普通小文件）`); continue; }
        const tgt = H.parseWrapperTarget(await fsp.readFile(file, 'utf8'), dir);
        const inst = tgt ? installOf(a, tgt) : null;
        if (!tgt || !inst) { skipped.push(`${file}（看不出指向哪份安装，保留）`); continue; }
        if (prim && U.isInside(prim.root, tgt)) { skipped.push(`${file}（指向首选安装，保留）`); continue; }
        if (!V.isOlder(inst.version, a.version)) { skipped.push(`${file}（版本 ${inst.version || '未知'} 不低于首选 ${a.version || '未知'} 或无法比较，保留）`); continue; }
        cands.push({ file, size: st.size, mtimeMs: Math.round(st.mtimeMs), target: tgt, inst });
      }
    }
    // 被首选入口或其他存活入口引用（转发/回退目标）的不能动：改名会让那条链路失效
    const refs = await referencedByLiveEntries(a, cands.map(c => c.file), cands.map(c => c.file));
    for (const [file, by] of refs) skipped.push(`${file}（被 ${by} 引用，可能是转发或回退目标，保留）`);
    for (let i = cands.length - 1; i >= 0; i--) if (refs.has(cands[i].file)) cands.splice(i, 1);
    const pst = await H.lstatSafe(a.primary);
    const pre = [
      scanFreshCheck(env),
      H.pc('首选入口仍然存在', !!pst, pst ? `${a.primary}（${a.version || '版本未知'}）` : `${a.primary} 已不存在`),
      H.pc('找到指向更旧安装、且没被其他入口引用的包装器', cands.length > 0, cands.length ? `${cands.length} 个：${cands.map(c => path.basename(c.file)).join('、')}` : '现场没有（可能已处理，或都被保留）'),
    ];
    for (const c of cands) {
      const dest = `${c.file}${Q.WRAPPER_TAG}`;
      const taken = await H.lstatSafe(dest);
      pre.push(H.pc(`隔离名可用：${path.basename(dest)}`, !taken, taken ? `${dest} 已存在` : '可用'));
    }
    pre.push(...await referenceChecks(env, cands.map(c => c.file)));
    const roots = H.uniqPaths(cands.map(c => c.inst.root));
    return body({
      summary: `把 ${params.command} 指向旧安装的 ${cands.length} 个包装器原地改名为 *${Q.WRAPPER_TAG}，保留首选入口 ${a.primary}`,
      targets: cands.map(c => target(path.basename(c.file), c.file, c.size, `指向 ${c.inst.manager} ${c.inst.version || ''} 的 ${c.target}`, { mtimeMs: c.mtimeMs })),
      commands: cands.map(c => fsCmd(`重命名 "${c.file}" → "${path.basename(c.file)}${Q.WRAPPER_TAG}"`)),
      keep: [`首选入口 ${a.primary}（${a.version || '版本未知'}）`, ...roots.map(r => `旧安装的包文件 ${r}（不卸载）`), ...skipped.map(s => `保留 ${s}`)],
      impact: [`之后 PATH 上的 ${params.command} 只剩首选入口`, '直接用完整路径调用这些包装器的脚本会失效（已检查快捷方式、版本中心配置与计划任务）', '旧包本身仍在，是否卸载另行决定'],
      backup: `原地改名为 <名字>${Q.WRAPPER_TAG}，文件内容不变`,
      rollback: '改回原名；若原名已被新文件占用则拒绝回滚',
      prechecks: pre,
      facts: { primary: a.primary },
    });
  },
  ...quarantineEntry('旧入口'),
  async verify(env, plan, result) {
    const renames = H.arr(result.details && result.details.renames);
    const checks = await renameResultChecks(renames);
    const cmd = plan.params.command;
    const res = await resolveCommand(env, cmd);
    const still = res.paths.filter(p => renames.some(r => H.samePath(r.from, p)));
    const primaryFirst = res.ok && res.paths.length > 0 && H.samePath(res.paths[0], plan.facts.primary);
    checks.push({ name: `${cmd} 不再解析到旧入口`, ok: res.ok && !still.length, detail: !res.ok ? `无法查询：${res.error}` : (still.length ? `仍解析到 ${still.join('、')}` : '通过') });
    checks.push({ name: `${cmd} 首选仍是原首选入口`, ok: primaryFirst, detail: res.ok ? (res.paths[0] || '没有解析结果') : `无法查询：${res.error}` });
    return { ok: checks.every(c => c.ok), checks };
  },
});
def({
  id: 'entry.reinstall', title: '重新安装 CLI', suggestion: 'entry',
  paramsSpec: { command: '命令名（仅限配置 cliAgents 中带 reinstall 的命令）' },
  normalize: p => ({ command: pickCommand(p) }),
  instances: (scan, config) => H.arr(config && config.cliAgents).filter(a => a.reinstall).map(a => ({ command: a.command })),
  confirm: p => `重新安装 ${p.command}`,
  available(scan, config, params) {
    const a = H.arr(config && config.cliAgents).find(x => x.command === params.command);
    if (!a || !a.reinstall) return no('配置中没有这个命令的重新安装方式');
    if (a.reinstall.manager !== 'npm' || !PKG_RE.test(String(a.reinstall.package || ''))) return no('目前只支持经 npm 重新安装');
    if (!scan) return NO_SCAN;
    const npm = H.tool(scan, 'npm');
    if (!npm || !npm.found) return no('巡检未找到 npm');
    return OK;
  },
  async plan(env, params) {
    const cfg = H.arr(env.config.cliAgents).find(x => x.command === params.command);
    const pkg = cfg.reinstall.package;
    const npm = await resolveNpm(env);
    const pre = [scanFreshCheck(env), H.pc('找到 npm', !!npm, npm || '未找到 npm.cmd')];
    let prefix = null, installed = null, lsKnown = false;
    if (npm) {
      prefix = await H.query(env, npm, ['prefix', '-g'], { cwd: home() });
      pre.push(H.pc('npm 全局目录可查询', !!prefix, prefix || 'npm prefix -g 失败'));
      const ls = await env.runShim(npm, ['ls', '-g', pkg, '--depth=0', '--json'], { timeoutMs: 60000, cwd: home() });
      try {
        const j = JSON.parse(ls.stdout || '{}');
        // npm ls 在包不存在时也可能返回 {}（或 dependencies:{}）；只有 error 才是查询失败。
        if (j && typeof j === 'object' && !Array.isArray(j) && !j.error) {
          lsKnown = true;
          installed = (j.dependencies && j.dependencies[pkg] && j.dependencies[pkg].version) || null;
        }
      } catch { /* 下面按未知阻断 */ }
      // 安装前状态未知时不能登记「回滚=卸载」：可能把用户原有的包删掉。
      pre.push(H.pc('已确认安装前状态（回滚依据）', lsKnown,
        lsKnown ? (installed ? `已安装 ${pkg}@${installed}（本次为覆盖升级，不提供自动回滚）` : '未安装（回滚时卸载本次新增）')
          : `npm ls 结果无法解析（退出码 ${ls.code}），无法确认是否已安装`));
    }
    const agents = H.sec(env.scan, 'agents');
    const prefixDir = prefix ? H.arr(agents && agents.pathDirs).find(d => H.samePath(d.dir, prefix)) : null;
    const a = H.cliAgent(env.scan, params.command);
    for (const r of H.arr(a && a.resolutions).filter(x => x.kind === 'wrapper' && x.targetExists === false)) {
      const live = !!(await H.lstatSafe(r.path));
      const ahead = !prefixDir || r.pathIndex < prefixDir.index;
      pre.push(H.pc(`失效包装器不会抢在新入口之前：${path.basename(r.path)}`, !(live && ahead),
        !live ? `${r.path} 已不存在` : (ahead
          ? `${r.path} 位于 PATH 第 ${r.pathIndex} 位，${prefixDir ? `排在 npm 全局目录（第 ${prefixDir.index} 位）之前` : 'npm 全局目录不在 PATH 中'}；请先执行「隔离 ${params.command} 失效入口」`
          : '排在 npm 全局目录之后，不影响')));
    }
    if (prefix && !prefixDir) pre.push(H.pc('npm 全局目录在 PATH 中', false, `${prefix} 不在巡检记录的 PATH 中，安装后可能无法直接调用`, false));
    pre.push(await busyCheck(env, 'npm', 'npm'));
    const dest = prefix ? path.join(prefix, 'node_modules', ...pkg.split('/')) : null;
    return body({
      summary: `用 npm 全局安装 ${pkg}，恢复 ${params.command} 命令`,
      targets: [target(`${pkg}（npm 全局）`, dest, null, installed ? `当前已安装 ${installed}` : '当前未安装')],
      commands: npm ? [{ display: `npm install -g ${pkg}`, file: npm, args: ['install', '-g', pkg], cwd: home() }] : [],
      keep: ['不改动 pnpm、其他 npm 全局包与已有配置'],
      impact: [
        '从 npm 注册表下载最新版，需要联网',
        '本机 npm allow-scripts 护栏可能拦截该包的安装脚本；如安装后命令不可用请查看日志',
        prefix ? `会在 ${prefix} 创建 ${params.command} 入口` : '入口位置取决于 npm 全局目录',
      ],
      backup: '无需备份（新增安装）',
      rollback: installed ? '安装前已存在该包：本次相当于覆盖升级，不提供自动回滚' : `npm uninstall -g ${pkg}`,
      prechecks: pre,
      facts: { wasInstalled: !!installed, prefix, pkg },
    });
  },
  async execute(env, plan, io) {
    const res = await H.runCommand(env, plan.commands[0], io, { timeoutMs: 20 * MIN });
    const ok = res.code === 0;
    let installedVersion = null, versionError = null;
    // 回滚必须绑定「这次安装实际落在哪个前缀」，而不是计划时看到的那份：计划到执行之间前缀可能被改。
    let actualPrefix = plan.facts.prefix || null;
    if (ok) {
      const p = await H.query(env, plan.commands[0].file, ['prefix', '-g'], { cwd: home() }).catch(() => null);
      if (p) actualPrefix = p;
      else if (!actualPrefix) versionError = 'npm prefix -g 未返回全局前缀，已放弃自动回滚';
      const q = await queryManagerVersion(env, { manager: 'npm', file: plan.commands[0].file, pkg: plan.facts.pkg, prefix: actualPrefix })
        .catch(e => ({ ok: false, error: e && e.message ? e.message : String(e) }));
      if (q.ok && q.installed) installedVersion = q.version;
      else if (q.ok) versionError = 'npm ls 未列出该包';
      else versionError = q.error;
    }
    return {
      ok, summary: ok ? `已安装 ${plan.facts.pkg}` : `npm install 失败（退出码 ${res.code}）`,
      details: { exitCode: res.code, installedVersion, versionError, prefix: actualPrefix },
      // 没有可核对的前缀就不提供自动回滚：按默认前缀卸载可能动到另一份安装。
      undo: ok && !plan.facts.wasInstalled && actualPrefix
        ? { npm: plan.commands[0].file, uninstall: plan.facts.pkg, prefix: actualPrefix, installedVersion, versionError }
        : undefined,
    };
  },
  async verify(env, plan) {
    const npm = plan.commands[0].file;
    const pkg = plan.facts.pkg;
    const ls = await env.runShim(npm, ['ls', '-g', pkg, '--depth=0', '--json'], { timeoutMs: 60000, cwd: home() });
    let ver = null;
    try { const j = JSON.parse(ls.stdout || '{}'); ver = j.dependencies && j.dependencies[pkg] && j.dependencies[pkg].version; } catch { /* 解析失败按未安装 */ }
    const checks = [{ name: 'npm 全局包已登记', ok: !!ver, detail: ver ? `${pkg}@${ver}` : 'npm ls 未列出该包' }];
    const shim = plan.facts.prefix ? path.join(plan.facts.prefix, `${plan.params.command}.cmd`) : null;
    const hasShim = shim && await U.exists(shim);
    checks.push({ name: '命令入口已创建', ok: !!hasShim, detail: hasShim ? shim : `未找到 ${shim}` });
    if (hasShim) {
      const out = await H.query(env, shim, ['--version'], { cwd: home() });
      checks.push({ name: `${plan.params.command} --version`, ok: !!out, detail: out ? U.firstLine(out) : '版本查询失败' });
    }
    return { ok: checks.every(c => c.ok), checks };
  },
  async rollback(env, record, io) {
    const u = record.undo || {};
    if (!u.uninstall || !PKG_RE.test(u.uninstall)) return { ok: false, summary: '记录中没有可卸载的包' };
    const npm = (u.npm && await U.exists(u.npm)) ? u.npm : await resolveNpm(env);
    if (!npm) return { ok: false, summary: '找不到 npm' };
    // 必须绑定安装时的全局前缀：npm 的默认前缀可能在安装后被改掉，按当前默认前缀卸载会动到另一份安装。
    const prefix = typeof u.prefix === 'string' && u.prefix ? u.prefix : null;
    if (!prefix) return { ok: false, summary: '安装时没有记录 npm 全局前缀，无法确认卸载的是同一份安装，拒绝自动卸载，请人工核对' };
    const q = await queryManagerVersion(env, { manager: 'npm', file: npm, pkg: u.uninstall, prefix })
      .catch(e => ({ ok: false, error: e && e.message ? e.message : String(e) }));
    if (!q.ok) return { ok: false, summary: `无法按原前缀 ${prefix} 核对 ${u.uninstall} 的当前版本（${q.error}），拒绝自动卸载` };
    if (!q.installed) return { ok: true, summary: `${u.uninstall} 已不在原前缀 ${prefix} 的全局列表，无需卸载` };
    if (!u.installedVersion) {
      return { ok: false, summary: `安装时未记录到可核对的版本（当前 ${q.version || '未知'}），拒绝自动卸载，请人工核对` };
    }
    if (q.version !== u.installedVersion) {
      return { ok: false, summary: `原前缀下的当前版本 ${q.version || '未知'} 与安装时 ${u.installedVersion} 不同（可能已被升级），拒绝自动卸载` };
    }
    const args = ['uninstall', '-g', '--prefix', prefix, u.uninstall];
    const res = await H.runCommand(env, { display: `npm uninstall -g --prefix "${prefix}" ${u.uninstall}`, file: npm, args, cwd: home() }, io, { timeoutMs: 10 * MIN });
    return { ok: res.code === 0, summary: res.code === 0 ? `已从 ${prefix} 卸载 ${u.uninstall}` : `卸载失败（退出码 ${res.code}）` };
  },
});
def({
  id: 'entry.remove-duplicate', title: '移除重复安装', suggestion: 'entry-dup',
  paramsSpec: { command: '命令名', manager: 'pnpm 或 npm（仅限以非默认 prefix 安装的 npm 副本）', packageName: '包名' },
  normalize: p => {
    const command = pickCommand(p);
    const manager = String((p && p.manager) || '');
    const packageName = String((p && p.packageName) || '');
    if (manager !== 'pnpm' && manager !== 'npm') throw badParams('manager 只支持 pnpm 或 npm');
    if (!PKG_RE.test(packageName)) throw badParams('packageName 参数无效');
    return { command, manager, packageName };
  },
  instances(scan) {
    const d = H.sec(scan, 'agents');
    const out = [];
    for (const a of H.arr(d && d.cli)) {
      for (const i of H.arr(a.installs)) {
        if (!i.packageName || (a.primary && U.isInside(i.root, a.primary))) continue;
        // npm 默认 prefix 的副本与首选入口同处 %APPDATA%\npm，误删代价高，不提供自动移除
        if (i.manager === 'pnpm' || (i.manager === 'npm' && i.npmPrefix)) {
          out.push({ command: a.command, manager: i.manager, packageName: i.packageName });
        }
      }
    }
    return out;
  },
  confirm: p => `移除 ${p.command} 的 ${p.manager} 副本`,
  available(scan, config, params) {
    if (!scan) return NO_SCAN;
    const a = H.cliAgent(scan, params.command);
    if (!a) return no('巡检中没有这个命令');
    if (a.status !== 'ok') return no('首选入口状态不是 ok，先修好首选入口再处理重复安装');
    const inst = findDupInstall(a, params);
    if (!inst) return no(`巡检中没有这份 ${params.manager} 安装`);
    if (params.manager === 'npm' && !inst.npmPrefix) return no('npm 默认 prefix 下的副本不提供自动移除，请人工核对');
    if (H.arr(a.installs).length < 2) return no('只有一份安装，不是重复安装');
    if (!a.primary) return no('巡检没有确定首选入口');
    if (U.isInside(inst.root, a.primary)) return no('这份安装就是首选入口');
    const pr = H.arr(a.resolutions).find(r => H.samePath(r.path, a.primary));
    if (pr && pr.wrapperTarget && U.isInside(inst.root, pr.wrapperTarget)) return no('首选入口指向这份安装');
    const tool = H.tool(scan, params.manager);
    if (!tool || !tool.found) return no(`巡检未找到 ${params.manager}`);
    return OK;
  },
  async plan(env, params) {
    const a = H.cliAgent(env.scan, params.command);
    const inst = findDupInstall(a, params);
    const mgr = await resolveTool(env, params.manager);
    const pre = [scanFreshCheck(env), H.pc(`找到 ${params.manager}`, !!mgr, mgr || `未找到 ${params.manager} 入口`)];
    const pst = await H.lstatSafe(a.primary);
    pre.push(H.pc('首选入口仍然存在', !!pst, pst ? `${a.primary}（${a.version || '版本未知'}）` : `${a.primary} 已不存在`));
    const pr = H.arr(a.resolutions).find(r => H.samePath(r.path, a.primary));
    if (pr && pr.kind === 'wrapper' && pst) {
      const tgt = H.parseWrapperTarget(await fsp.readFile(a.primary, 'utf8').catch(() => ''), path.dirname(a.primary));
      pre.push(H.pc('首选入口的目标存在且不属于这份安装', !!tgt && await U.exists(tgt) && !U.isInside(inst.root, tgt), tgt ? tgt : '看不出首选包装器的目标'));
    }
    const ist = await H.lstatSafe(inst.root);
    pre.push(H.pc('这份安装仍在', !!ist, ist ? inst.root : `${inst.root} 已不存在`));
    pre.push(H.pc('原版本已知（用于回滚）', !!inst.version, inst.version ? `${params.packageName}@${inst.version}` : '无法确定原版本，回滚不可用'));

    // 命令必须真的作用于计划里展示的那一份安装：用包管理器自己的只读查询核对它的根目录
    let removeArgs, addArgs, scopeDesc;
    if (params.manager === 'pnpm') {
      const root = mgr ? await H.query(env, mgr, ['root', '-g'], { cwd: home() }) : null;
      const inRoot = !!root && U.isInside(root, inst.root);
      pre.push(H.pc('这份安装位于 pnpm 全局根内（pnpm remove -g 只作用于这里）', inRoot,
        root ? `pnpm root -g = ${root}${inRoot ? '' : `；而这份安装在 ${inst.root}`}` : '无法读取 pnpm root -g'));
      removeArgs = ['remove', '-g', params.packageName];
      addArgs = ['add', '-g', `${params.packageName}@${inst.version || 'unknown'}`];
      scopeDesc = 'pnpm 全局';
    } else {
      const prefix = inst.npmPrefix;
      const nm = prefix ? path.join(prefix, 'node_modules') : null;
      const inPrefix = !!nm && U.isInside(nm, inst.root);
      pre.push(H.pc('这份安装位于记录的 npm prefix 下', inPrefix, prefix ? `prefix = ${prefix}` : '巡检没有记录 prefix'));
      pre.push(H.pc('prefix 路径可安全传给 .cmd 入口（不含空格与特殊字符）', !!prefix && H.SHIM_SAFE_ARG.test(prefix), prefix || '无'));
      removeArgs = ['uninstall', '-g', '--prefix', prefix, params.packageName];
      addArgs = ['install', '-g', '--prefix', prefix, `${params.packageName}@${inst.version || 'unknown'}`];
      scopeDesc = `npm（prefix ${prefix}）`;
    }
    const wrappers = H.arr(a.resolutions).filter(r => r.wrapperTarget && U.isInside(inst.root, r.wrapperTarget));
    const needlePaths = [inst.root, await U.realpathSafe(inst.root), ...wrappers.map(r => r.path)];
    pre.push(...await referenceChecks(env, needlePaths));
    pre.push(await busyCheck(env, params.manager, params.manager));
    const pkgSpec = `${params.packageName}@${inst.version || 'unknown'}`;
    const show = args => `${params.manager} ${args.join(' ')}`;
    return body({
      summary: `用 ${scopeDesc} 移除 ${params.command} 的副本 ${pkgSpec}，保留首选入口 ${a.primary}`,
      targets: [target(`${params.command} 的 ${params.manager} 副本`, inst.root, null, pkgSpec),
        ...wrappers.map(r => target('指向这份副本的命令包装器', r.path, null, null))],
      commands: mgr ? [{ display: show(removeArgs), file: mgr, args: removeArgs, cwd: home() }] : [],
      keep: [`首选入口 ${a.primary}（${a.version || '版本未知'}）`, `其他 ${params.manager} 全局包不受影响`],
      impact: [`${params.manager} 会删除这份包及其命令包装器`, '引用这份安装路径的脚本将失效（已检查快捷方式、版本中心配置与计划任务）'],
      backup: `不做文件备份；回滚通过 ${params.manager} 重新安装原版本（需联网，不等于逐字节恢复）`,
      rollback: show(addArgs),
      prechecks: pre,
      facts: { version: inst.version, root: inst.root, primary: a.primary, addArgs, manager: params.manager, prefix: params.manager === 'npm' ? inst.npmPrefix : null },
    });
  },
  async execute(env, plan, io) {
    const res = await H.runCommand(env, plan.commands[0], io, { timeoutMs: 10 * MIN });
    const gone = !(await H.lstatSafe(plan.facts.root));
    const ok = res.code === 0 && gone;
    return {
      ok,
      summary: res.code !== 0 ? `${plan.facts.manager} 卸载失败（退出码 ${res.code}）`
        : gone ? `已移除 ${plan.params.packageName} 的 ${plan.facts.manager} 副本` : `命令退出码 0，但 ${plan.facts.root} 仍在，未做任何回滚登记`,
      details: { exitCode: res.code, rootGone: gone },
      // 以现场为准：命令可能已经删掉目录但退出码非 0（后续步骤失败），仍要留下回滚依据。
      undo: gone && plan.facts.version ? {
        manager: plan.facts.manager, file: plan.commands[0].file, args: plan.facts.addArgs,
        packageName: plan.params.packageName, version: plan.facts.version, prefix: plan.facts.prefix || null,
      } : undefined,
    };
  },
  async verify(env, plan) {
    const gone = !(await H.lstatSafe(plan.facts.root));
    const res = await resolveCommand(env, plan.params.command);
    const primaryFirst = res.ok && res.paths.some(p => H.samePath(p, plan.facts.primary));
    const leaked = res.paths.filter(p => U.isInside(plan.facts.root, p));
    return {
      ok: gone && primaryFirst && !leaked.length,
      checks: [
        { name: '副本目录已移除', ok: gone, detail: gone ? plan.facts.root : `${plan.facts.root} 仍存在` },
        { name: '首选入口仍可解析', ok: primaryFirst, detail: res.ok ? (res.paths.join('；') || '没有解析结果') : `无法查询：${res.error}` },
        { name: '不再解析到被移除的副本', ok: !leaked.length, detail: leaked.length ? leaked.join('；') : '通过' },
      ],
    };
  },
  async rollback(env, record, io) {
    const u = record.undo || {};
    const args = H.arr(u.args).map(String);
    const spec = args[args.length - 1] || '';
    const m = /^(.+)@([0-9][0-9A-Za-z.+-]*)$/.exec(spec);
    if (!m || !PKG_RE.test(m[1]) || (u.manager !== 'pnpm' && u.manager !== 'npm')) return { ok: false, summary: '记录中没有可恢复的原版本' };
    const file = (u.file && await U.exists(u.file)) ? u.file : await resolveTool(env, u.manager);
    if (!file) return { ok: false, summary: `找不到 ${u.manager}` };
    // 用户可能在移除后安装了新版本；回滚只允许在「未安装」时恢复原版本，绝不覆盖已有安装。
    // 旧记录的 undo 没有 prefix 字段，从 addArgs 的 --prefix 恢复，避免查错前缀后误判「未安装」。
    const pi = args.indexOf('--prefix');
    const queryPrefix = u.prefix || (pi >= 0 ? args[pi + 1] : null);
    if (u.manager === 'npm' && !queryPrefix) {
      return { ok: false, summary: '记录中没有 npm prefix，无法核对原安装位置，拒绝自动重装' };
    }
    const q = await queryManagerVersion(env, { manager: u.manager, file, pkg: m[1], prefix: queryPrefix })
      .catch(e => ({ ok: false, error: e && e.message ? e.message : String(e) }));
    if (!q.ok) return { ok: false, summary: `无法核对 ${m[1]} 的当前安装（${q.error}），拒绝自动重装` };
    if (q.installed) {
      if (q.version === m[2]) return { ok: true, summary: `当前已安装同版本 ${m[2]}，无需重装` };
      return { ok: false, summary: `当前已安装 ${q.version || '未知'}，与待恢复的 ${m[2]} 不同（可能已被升级），拒绝覆盖` };
    }
    const res = await H.runCommand(env, { display: `${u.manager} ${args.join(' ')}`, file, args, cwd: home() }, io, { timeoutMs: 10 * MIN });
    return { ok: res.code === 0, summary: res.code === 0 ? `已重新安装 ${spec}` : `重新安装失败（退出码 ${res.code}）` };
  },
});
