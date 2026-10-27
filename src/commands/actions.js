'use strict';
const U = require('../util');
const scanner = require('../scan');
const { opt, out, io, planView } = require('./_shared');

async function run(cmd, arg) {
  const actions = require('../actions');
  if (cmd === 'actions') {
    const res = await actions.listActions(await scanner.latestScan(), U.loadConfig());
    for (const a of res.actions) {
      const inst = (a.instances || []).filter(i => i.available && i.available.ok !== false);
      out(`${a.available && a.available.ok ? '可用' : '不可用'}  ${a.id}  [${a.risk}/${a.kind}]  ${a.title}${inst.length ? `  实例：${inst.map(i => JSON.stringify(i.params)).join(' ')}` : ''}${a.available && !a.available.ok ? `  （${a.available.reason}）` : ''}`);
    }
    return;
  }
  if (cmd === 'plan' || cmd === 'do') {
    const planId = opt('--plan');
    if (cmd === 'do' && planId) {
      if (arg) throw Object.assign(new Error('do 只执行已展示的计划：给 <动作> 是生成计划，用 --plan <计划ID> 是执行它，二者不能同时给'), { code: 'BAD_PARAMS' });
      if (!/^[0-9a-f]{16}$/.test(planId)) throw Object.assign(new Error('--plan 需要 plan 命令输出的 16 位十六进制计划 ID'), { code: 'BAD_PARAMS' });
      // 执行的是用户此前用 plan 看过的那一份（执行前仍会占锁重查现场并比对指纹）。
      const rec = await actions.executePlan(planId, opt('--confirm') || '', io);
      out({ execId: rec.id, status: rec.status, summary: rec.summary, verify: rec.verify, undo: !!rec.undo });
      process.exit(rec.status === 'succeeded' ? 0 : 4);
    }
    if (!arg) throw Object.assign(new Error(`用法：node src/cli.js ${cmd} <动作> [--params JSON]`), { code: 'BAD_PARAMS' });
    const raw = opt('--params');
    let params;
    if (raw) {
      try { params = JSON.parse(raw); } catch (e) {
        throw Object.assign(new Error(`--params 不是合法 JSON：${e.message}`), { code: 'BAD_PARAMS' });
      }
    } else {
      // 没给 --params 时用动作自己公布的实例：只有一个就直接用，多个要求显式指定，
      // 一个都没有就说明这个动作必须带参数（例如 open.folder）。
      const res = await actions.listActions(await scanner.latestScan(), U.loadConfig());
      const def = res.actions.find(a => a.id === arg);
      if (!def) throw Object.assign(new Error(`未知动作：${arg}`), { code: 'UNKNOWN_ACTION' });
      const inst = (def.instances || []).filter(i => i.available && i.available.ok !== false);
      if (inst.length === 1) params = inst[0].params;
      else if (!inst.length) throw Object.assign(new Error(`动作 ${arg} 必须带 --params（当前没有可用实例）`), { code: 'BAD_PARAMS' });
      else throw Object.assign(new Error(`动作 ${arg} 有 ${inst.length} 个实例，请用 --params 指定其一：${inst.map(i => JSON.stringify(i.params)).join(' 或 ')}`), { code: 'BAD_PARAMS' });
    }
    const plan = await actions.createPlan(arg, params);
    out(planView(plan));
    if (cmd === 'plan') return;
    // do <动作> 只生成并展示计划：确认短语在命令里、计划在输出里，用户不可能在确认前看过它。
    // 执行必须用 do --plan <计划ID>，保证确认的是已经展示过的那一份。
    if (plan.blocked) { process.stderr.write('计划有阻断项，未执行。\n'); process.exit(3); }
    process.stderr.write(`计划 ${plan.planId} 已展示在上方，未执行。确认无误后运行：node src/cli.js do --plan ${plan.planId} --confirm ${JSON.stringify(plan.confirmPhrase || '')}\n`);
    process.exit(2);
  }
  if (cmd === 'history') {
    for (const r of await actions.history()) out(`${r.startedAt}  ${r.id}  ${r.status}  ${r.actionId}  ${r.summary || ''}${r.rolledBack ? '  （已回滚）' : ''}`);
    return;
  }
  if (cmd === 'rollback') {
    if (!arg) throw Object.assign(new Error('用法：node src/cli.js rollback <执行ID> --confirm "回滚 <ID前6位>"'), { code: 'BAD_PARAMS' });
    const r = await actions.rollback(arg, opt('--confirm') || '', io);
    out(r);
    process.exit(r && r.ok ? 0 : 4);
  }
}

module.exports = { run };
