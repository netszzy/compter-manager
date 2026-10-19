'use strict';
// 动作定义：path 族（Phase 3 自 catalog.js 按族迁出，正文未改）。
const { def } = require('../registry');
const { H, NO_SCAN, OK, U, body, fsp, no, path, planUserPath, probePaths, readUserPath, target, userPathIssues, writeUserPath } = require('../_shared');
def({
  id: 'path.user-clean', title: '清理用户级 PATH 的失效与重复条目', suggestion: 'repair',
  paramsSpec: {}, normalize: () => ({}),
  instances: scan => (userPathIssues(scan).length ? [{}] : []),
  confirm: () => '清理用户级 PATH',
  available(scan) {
    if (!scan) return NO_SCAN;
    if (!H.sec(scan, 'agents')) return no('本次巡检没有 Agent 区块（PATH 来源）');
    return userPathIssues(scan).length ? OK : no('巡检没有发现用户级 PATH 中的失效或重复条目');
  },
  async plan(env) {
    const cur = await readUserPath(env);
    const pre = [H.pc('读取 HKCU\\Environment\\Path', cur.ok && cur.raw != null, cur.ok ? (cur.raw == null ? '用户级 PATH 不存在' : `类型 ${cur.kind}，${cur.raw.split(';').filter(Boolean).length} 个条目`) : cur.error)];
    let plan = { value: '', removed: [], kept: [], notes: [] };
    if (cur.ok && cur.raw != null) {
      pre.push(H.pc('值类型是字符串（REG_SZ / REG_EXPAND_SZ）', ['String', 'ExpandString'].includes(cur.kind), cur.kind || '未知'));
      plan = planUserPath({ raw: cur.raw, machine: cur.machine, envMap: process.env, probe: await probePaths(cur.raw, process.env) });
      pre.push(H.pc('有可清理的条目', plan.removed.length > 0, plan.removed.length ? `${plan.removed.length} 个` : '现场没有（可能已处理）'));
      pre.push(H.pc('清理后仍保留有效条目', plan.value.length > 0, plan.value ? `保留 ${plan.value.split(';').length} 个` : '清理后为空，拒绝'));
    }
    const rawHash = cur.ok && cur.raw != null ? U.hash(cur.raw).slice(0, 12) : 'none';
    return body({
      summary: `从用户级 PATH 删除 ${plan.removed.length} 个失效或重复条目（只动 HKCU，不动系统级；先导出备份）`,
      targets: plan.removed.map(r => target(r.entry || '（空条目）', null, null, r.reason)),
      commands: [
        { display: `导出备份到 reports\\<时间>-user-path-backup.json`, file: 'node:fs', args: [] },
        { display: `写入 HKCU\\Environment\\Path（${cur.kind || '?'}，原值指纹 ${rawHash}）并广播 WM_SETTINGCHANGE`, file: 'pwsh', args: [] },
      ],
      keep: ['系统级 PATH（HKLM）不动', ...plan.kept.map(k => `保留 ${k.entry}（${k.reason}）`)],
      impact: [
        '新开的终端/程序才会看到新 PATH；已打开的窗口保留旧值',
        '只删除不存在的目录和重复项，命令解析结果不应改变',
        ...(plan.notes.includes('末尾分号') ? ['原 PATH 末尾的多余分号会在写入的新值中去掉——纯格式差异，不改变任何条目的解析结果'] : []),
      ],
      backup: '执行前把原值与类型导出到 reports/<时间>-user-path-backup.json',
      rollback: '写回原值与原类型；若期间 PATH 又被其他程序改过则拒绝回滚（不覆盖）',
      prechecks: pre,
      facts: { raw: cur.ok ? cur.raw : null, kind: cur.ok ? cur.kind : null, value: plan.value, removed: plan.removed },
    });
  },
  async execute(env, plan, io) {
    const f = plan.facts;
    // 同一秒内可能执行多次（例如回滚后重做），文件名带随机后缀；wx 保证绝不覆盖已有备份
    const file = path.join(env.dirs.reports, `${env.stamp()}-${U.randomId(3)}-user-path-backup.json`);
    await fsp.mkdir(env.dirs.reports, { recursive: true });
    await fsp.writeFile(file, JSON.stringify({ key: 'HKCU\\Environment\\Path', kind: f.kind, value: f.raw, newValue: f.value, removed: f.removed, at: new Date(env.nowMs()).toISOString() }, null, 2), { encoding: 'utf8', flag: 'wx' });
    io.log(`已导出备份：${file}`);
    const w = await writeUserPath(env, f.raw, f.value, f.kind);
    if (!w.ok) {
      // SetValue 之后还有 Add-Type 与广播步骤：它们报错会让整次调用看起来"失败"，而注册表其实已经改过。
      // 回读现场确认：已生效就必须登记 undo，否则记录说没改、现场却改了，界面也拿不到回滚入口。
      const after = await readUserPath(env);
      if (after.ok && after.raw === f.value) {
        io.log(`PATH 已改为新值，但收尾步骤报错（${w.reason}）`);
        return {
          ok: false, summary: `${w.reason}；PATH 实际已改为新值，可回滚`, details: { backup: file, written: true },
          undo: { userPath: { kind: f.kind, value: f.raw, written: f.value, backup: file } },
        };
      }
      if (!after.ok) {
        // 写入结果不确定：备份已在盘上，登记 undo 让用户至少能把原值写回。
        io.log(`无法回读 PATH 确认写入结果（${after.error || '未知'}）；按「可能已写入」登记回滚信息`);
        return {
          ok: false, summary: `${w.reason}；无法回读确认是否已写入，已保留原值备份与回滚入口`, details: { backup: file, written: null },
          undo: { userPath: { kind: f.kind, value: f.raw, written: f.value, backup: file } },
        };
      }
      return { ok: false, summary: w.reason, details: { backup: file } };
    }
    io.log(`已写入用户级 PATH，删除 ${f.removed.length} 个条目${w.broadcast === false ? '（广播 WM_SETTINGCHANGE 未成功：新开的程序仍会拿到新值，已打开的窗口要重开才看得到）' : ''}`);
    return { ok: true, summary: `已从用户级 PATH 删除 ${f.removed.length} 个条目，备份 ${file}`, details: { backup: file }, undo: { userPath: { kind: f.kind, value: f.raw, written: f.value, backup: file } } };
  },
  async verify(env, plan) {
    const cur = await readUserPath(env);
    const ok = cur.ok && cur.raw === plan.facts.value;
    return { ok, checks: [{ name: '用户级 PATH 已是计划中的新值', ok, detail: cur.ok ? (ok ? '一致' : '与计划不一致') : cur.error }] };
  },
  async rollback(env, record, io) {
    const u = record.undo && record.undo.userPath;
    if (!u || typeof u.value !== 'string') return { ok: false, summary: '记录中没有原值' };
    const w = await writeUserPath(env, u.written, u.value, u.kind);
    if (!w.ok) return { ok: false, summary: w.reason === '写入前发现 PATH 已被其他程序修改，未写入' ? '执行后 PATH 又被改过，拒绝回滚（不覆盖）；原值见备份文件' : w.reason };
    io.log('已写回原用户级 PATH');
    return { ok: true, summary: '已恢复原用户级 PATH' };
  },
});
