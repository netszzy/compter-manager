'use strict';
// 动作定义：ai 族（Phase 3 自 catalog.js 按族迁出，正文未改）。
const { def } = require('../registry');
const { AI, H, NO_SCAN, OK, Q, U, aiRootDesc, aiScanRoot, badParams, body, fsCmd, lockCheck, no, path, processCheck, readAiLiveRoot, target, walk } = require('../_shared');
def({
  id: 'ai.quarantine-old', title: '隔离 AI 工具旧版本', suggestion: 'cache-b',
  paramsSpec: { rootId: 'agents.ai.versions.roots[].id（不含 codex-standalone）' },
  normalize: p => {
    const rootId = String((p && p.rootId) || '');
    const desc = aiRootDesc(rootId);
    if (!desc) throw badParams('rootId 不是已知的 AI 版本根');
    if (rootId === 'codex-standalone') throw badParams('Codex 独立版请使用 codex.quarantine-old');
    return { rootId };
  },
  instances: scan => {
    const ai = H.sec(scan, 'agents') && H.sec(scan, 'agents').ai;
    return H.arr(ai && ai.versions && ai.versions.roots)
      .filter(r => r && r.id !== 'codex-standalone' && r.pinVerified === true && Number(r.oldCount) > 0)
      .map(r => ({ rootId: r.id }));
  },
  onDemand: true,
  confirm: p => `隔离 AI 旧版本（${p.rootId}）`,
  available(scan, config, params) {
    if (!scan) return NO_SCAN;
    const r = aiScanRoot(scan, params.rootId);
    if (!r) return no('本次巡检没有这个 AI 版本根');
    if (!r.root) return no('巡检没有记录版本根的绝对路径');
    if (!r.pinVerified) return no('当前版本未确认，不判定旧版本');
    if (!(Number(r.oldCount) > 0)) return no('没有可隔离的旧版本');
    return OK;
  },
  async plan(env, params) {
    const scanRoot = aiScanRoot(env.scan, params.rootId);
    const desc = aiRootDesc(params.rootId);
    const root = desc ? AI.resolveRoot(desc.root, process.env) : null;
    const pre = [
      H.pc('版本根与巡检一致', !!scanRoot && !!root && H.samePath(scanRoot.root, root), scanRoot ? `${scanRoot.root} / ${root || '无法解析'}` : '巡检没有这个版本根'),
      H.pc('版本根存在且不是链接', false, '待检查'),
    ];
    if (!root || !scanRoot || !H.samePath(scanRoot.root, root)) {
      return body({
        summary: `无法隔离 ${params.rootId}：版本根与巡检不一致`,
        targets: [], commands: [], keep: [], impact: [], prechecks: pre,
        facts: { rootId: params.rootId, root, measures: {}, current: null },
      });
    }
    const st = await H.lstatSafe(root);
    const okRoot = !!st && st.isDirectory() && !st.isSymbolicLink();
    pre[1] = H.pc('版本根存在且不是链接', okRoot, okRoot ? root : (st ? '不是目录或是链接' : '目录不存在'));
    const live = okRoot ? await readAiLiveRoot(env, desc, root) : { ok: false, names: [], pin: null, error: '版本根不可用' };
    const pin = live.pin;
    pre.push(H.pc('当前版本可确认', !!live.ok && !!pin && pin.verified === true, live.error || (pin ? (pin.reason || pin.current || '未确认') : '没有 pin 结果')));
    const keepCount = Number(env.config && env.config.ai && env.config.ai.versionKeep) || 2;
    const plan = pin && pin.verified ? AI.planKeep(live.names, pin.current, keepCount) : [];
    // 采集层已把运行中/在保留窗口内的版本标成 keep；现场重算时不能把它们重新算成旧版本。
    const scanProtected = new Set(H.arr(scanRoot && scanRoot.versions)
      .filter(v => v && (v.running === true || v.keep === true))
      .map(v => String(v.name).toLowerCase()));
    const old = plan.filter(v => !v.keep && !v.isCurrent && !scanProtected.has(String(v.name).toLowerCase())).map(v => v.name);
    pre.push(H.pc('有可隔离旧版本', old.length > 0, old.length ? old.join('、') : '没有'));
    const measures = {};
    const samples = [];
    for (const name of old) {
      const p = path.join(root, name);
      const s = await H.lstatSafe(p);
      const ok = !!s && s.isDirectory() && !s.isSymbolicLink();
      pre.push(H.pc(`${name}：可以隔离`, ok, ok ? p : '目录不存在或是链接'));
      if (ok) {
        const w = await walk(p, { budgetMs: 5000, sampleLimit: 100 });
        measures[U.norm(p)] = { files: w.files, allocatedBytes: w.allocatedBytes, complete: w.complete };
        samples.push(...w.samples);
      }
    }
    if (old.length) {
      // 运行中的版本绝不能被隔离；进程路径读不到时按未定阻断（拿不准就拒绝）。
      pre.push(await processCheck(env, old.map(n => path.join(root, n)), '这些旧版本目录', { blockingUnknown: true }));
      pre.push(await lockCheck(env, samples, null));
    }
    const container = path.join(root, Q.QUAR_TAG, '<时间戳>');
    const current = pin && pin.current ? pin.current : null;
    return body({
      summary: `把 ${old.length} 个 ${scanRoot.tool} 旧版本移到同卷 ${container}\\，保留 current 与上一版`,
      targets: old.map(n => target(n, path.join(root, n), measures[U.norm(path.join(root, n))] && measures[U.norm(path.join(root, n))].allocatedBytes, null)),
      commands: old.map(n => fsCmd(`移动 "${path.join(root, n)}" → "${path.join(container, n)}"`)),
      keep: [`当前版本 ${current || '未知'}`, 'current 链接/启动脚本、其他版本根不动'],
      impact: ['隔离后这些旧版本不能再被直接启动；工具仍使用 current 指向的版本', '同卷移动不释放空间；确认无影响后可在执行记录页「永久删除隔离目录」释放空间'],
      expectedGainBytes: 0,
      backup: '同卷移动到隔离区（瞬时、可回滚）',
      rollback: '逐个移回版本根原位置；任一原路径已被占用则整体拒绝',
      prechecks: pre,
      facts: { root, rootId: params.rootId, measures, current },
    });
  },
  async execute(env, plan, io) {
    const r = await Q.quarantineInto(plan.targets.map(t => t.path), plan.facts.root, env.stamp(), plan.facts.measures, io.log);
    return {
      ok: r.ok,
      summary: r.ok ? `已隔离 ${r.moves.length} 个旧版本到 ${r.container}` : `隔离中断：${r.error}（已移动 ${r.moves.length} 个，可回滚）`,
      details: { container: r.container, moves: r.moves, rootId: plan.facts.rootId },
      undo: r.moves.length ? { moves: r.moves } : undefined,
    };
  },
  async verify(env, plan, result) {
    const checks = [];
    for (const m of result.details.moves) {
      const ok = !(await H.lstatSafe(m.from)) && !!(await H.lstatSafe(m.to));
      checks.push({ name: `已隔离 ${path.basename(m.from)}`, ok, detail: ok ? m.to : '移动结果与预期不符' });
    }
    const desc = aiRootDesc(plan.facts.rootId);
    const live = desc ? await readAiLiveRoot(env, desc, plan.facts.root) : { ok: false, pin: null };
    checks.push({
      name: 'current 仍可解析且未被移走',
      ok: !!(live.ok && live.pin && live.pin.verified && live.pin.current === plan.facts.current),
      detail: live.ok && live.pin ? (live.pin.current || live.pin.reason || '未确认') : (live.error || '无法读取'),
    });
    return { ok: checks.every(c => c.ok), checks };
  },
  async rollback(env, record, io) {
    return Q.restoreMoves(record.undo && record.undo.moves, io.log);
  },
});
