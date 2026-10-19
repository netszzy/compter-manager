'use strict';
const BAT = require('../../rules/battery');
const { arr, fmtInt, fmtNum, isNum, objs, str, uniq } = require('../lib.js');

// ---------- 2.0：用户级 PATH 与硬件健康 ----------

function pathKey(dir) {
  return str(dir).trim().replace(/[\\/]+$/, '').toLowerCase();
}
const isDriveRoot = dir => /^[a-z]:$/i.test(pathKey(dir));

/** 用户级 PATH：不存在的目录、与前面重复的条目、盘符根（H:\ 这类）。盘符根不是失效目录。 */
function userPathFacts(agents) {
  if (!agents) return null;
  const seen = new Set();
  const missing = [], dup = [], driveRoots = [];
  for (const p of objs(agents.pathDirs)) {
    const key = pathKey(p.dir);
    if (!key) continue;
    if (p.scope === 'user' && isDriveRoot(p.dir)) driveRoots.push(p.dir);
    if (p.scope === 'user' && seen.has(key)) dup.push(p.dir);
    else if (p.scope === 'user' && p.exists === false && /^[a-z]:\\/.test(key)) missing.push(p.dir);
    seen.add(key);
  }
  return { missing, dup, driveRoots };
}

function userPathFindings(u, add) {
  if (!u) return;
  if (u.missing.length || u.dup.length) {
    const bits = [];
    if (u.missing.length) bits.push(`失效：${u.missing.join('、')}`);
    if (u.dup.length) bits.push(`重复：${u.dup.join('、')}`);
    add({
      id: 'user-path-stale', severity: 'low', category: 'entry', section: 'agents',
      title: `用户级 PATH 有 ${u.missing.length} 个失效、${u.dup.length} 个重复条目`,
      detail: `${bits.join('。')}。失效条目会拖慢命令查找，重复条目让入口判断更难读。可用「清理用户级 PATH」处理：只动 HKCU，先导出备份，可写回原值；仍然存在的目录和盘符根不会删。属于改注册表，必须单独确认，不进自动修复批次。`,
      paths: [...u.missing, ...u.dup],
    });
  }
  if (u.driveRoots.length) {
    add({
      id: 'user-path-drive-root', severity: 'info', category: 'entry', section: 'agents',
      title: `用户级 PATH 含 ${fmtInt(u.driveRoots.length)} 个盘符根`,
      detail: `${u.driveRoots.join('、')}。解析命令时会搜索该盘根目录下的程序，可能挡住后面的同名命令。这不是失效目录，「清理用户级 PATH」不会删除仍然存在的目录；要拿掉需单独决定。`,
      paths: u.driveRoots.slice(),
    });
  }
}

const HDD_MODEL_RE = /^(WDC\s+)?WD\d{2,}[A-Z]|^ST\d{3,}(DM|DX|VN|NM|VX|LM)|^HGST\s|^HDS\d|^HUS\d|^TOSHIBA\s+(DT|MG|HDW|MD)|^HITACHI\s/i;

function healthFacts(h, th) {
  if (!h) return null;
  const disks = objs(h.disks).map(d => {
    const r = d.reliability && typeof d.reliability === 'object' ? d.reliability : null;
    // MediaType 报 Unspecified 的老 SATA 盘（本机 WD20EARX 就是）按常见机械盘型号前缀兜底判断；判断不了就不当机械盘
    const hdd = /hdd/i.test(str(d.mediaType)) || (!d.mediaType && HDD_MODEL_RE.test(str(d.model)));
    const name = `${isNum(d.number) ? `${d.number} 号盘 ` : ''}${d.model || '未知型号'}${arr(d.letters).length ? `（${d.letters.join('/')}）` : ''}`;
    return {
      d, r, hdd, name,
      unhealthy: !!d.healthStatus && !/^healthy$/i.test(str(d.healthStatus)),
      // 已知一项就相加已知部分（用于触发发现）；缺一项时合计是下界，不能当成完整值。
      uncorrectedKnown: !!(r && (isNum(r.readErrorsUncorrected) || isNum(r.writeErrorsUncorrected))),
      uncorrectedComplete: !!(r && isNum(r.readErrorsUncorrected) && isNum(r.writeErrorsUncorrected)),
      uncorrected: r && (isNum(r.readErrorsUncorrected) || isNum(r.writeErrorsUncorrected))
        ? (isNum(r.readErrorsUncorrected) ? r.readErrorsUncorrected : 0)
          + (isNum(r.writeErrorsUncorrected) ? r.writeErrorsUncorrected : 0)
        : null,
      oldHdd: hdd && r && isNum(r.powerOnHours) && r.powerOnHours >= th.hddPowerOnWarnHours,
      hot: r && isNum(r.temperatureC) && r.temperatureC >= (hdd ? th.hddTempWarnC : th.ssdTempWarnC),
    };
  });
  return { raw: h, disks, events: h.events || null, gpus: objs(h.gpus), isAdmin: h.isAdmin, elevatedReliability: h.elevatedReliability || null,
    battery: h.battery && typeof h.battery === 'object' ? h.battery : null };
}

function healthFindings(hf, th, add) {
  if (!hf) return;
  for (const [diskIdx, x] of hf.disks.entries()) {
    // 物理盘号读不到时不能都生成 ...-null，否则多块盘会互相覆盖台账键。
    const diskKey = x.d.number != null ? x.d.number : (arr(x.d.letters)[0] || `idx${diskIdx}`);
    if (x.unhealthy || (isNum(x.uncorrected) && x.uncorrected > 0)) {
      add({
        id: `disk-unhealthy-${diskKey}`, severity: 'high', category: 'hardware', section: 'health',
        title: `${x.name} ${x.unhealthy ? `健康状态为 ${x.d.healthStatus}` : ''}${x.unhealthy && x.uncorrected ? '，且' : ''}${x.uncorrected ? `有 ${fmtInt(x.uncorrected)} 次不可纠正读写错误` : ''}`,
        detail: '先把这块盘上的重要数据复制到另一块物理盘（同盘分区不算备份），再考虑更换；在此之前不要在这块盘上做大批量清理或整理。',
        paths: arr(x.d.letters).map(l => `${l}\\`),
      });
    }
    if (x.oldHdd) {
      const yrs = Math.round(x.r.powerOnHours / 8760 * 10) / 10;
      add({
        id: `disk-old-hdd-${diskKey}`, severity: 'medium', category: 'hardware', section: 'health',
        title: `${x.name} 通电约 ${fmtInt(x.r.powerOnHours)} 小时（约 ${yrs} 年），建议确认重要数据有备份`,
        detail: `机械盘通电时间超过 ${fmtInt(th.hddPowerOnWarnHours)} 小时后故障率明显上升；${isNum(x.r.loadUnloadCycles) ? `磁头停靠 ${fmtInt(x.r.loadUnloadCycles)} 次、` : ''}${isNum(x.r.startStopCycles) ? `启停 ${fmtInt(x.r.startStopCycles)} 次。` : ''}不能只靠同盘的另一个分区做备份。`,
        paths: arr(x.d.letters).map(l => `${l}\\`),
      });
    }
    if (x.hot) {
      add({
        id: `disk-hot-${diskKey}`, severity: 'medium', category: 'hardware', section: 'health',
        title: `${x.name} 温度 ${x.r.temperatureC}°C 偏高`,
        detail: `${x.hdd ? '机械盘' : '固态盘'}长期高于 ${x.hdd ? th.hddTempWarnC : th.ssdTempWarnC}°C 会缩短寿命；检查机箱风道与散热。`,
        paths: [],
      });
    }
  }
  const noRel = hf.disks.filter(x => !x.r || !x.uncorrectedComplete);
  if (noRel.length) {
    const withStatus = noRel.filter(x => str(x.d.healthStatus));
    const healthyN = withStatus.filter(x => /^healthy$/i.test(str(x.d.healthStatus))).length;
    const allHealthy = withStatus.length === noRel.length && healthyN === noRel.length;
    const allMissing = noRel.every(x => !x.r);
    const readErrors = uniq(noRel.map(x => str(x.d.reliabilityError)).filter(x => x && !/控制器没有提供可靠性计数|没有返回这块盘的可靠性计数/.test(x)));
    const reason = allMissing ? '读不到温度、通电时间与读写错误计数' : '可靠性计数不完整（温度/通电时间/读写错误至少一项读不到）';
    const title = allHealthy
      ? `${fmtInt(noRel.length)} 块盘健康状态为 Healthy，但${reason}`
      : `${fmtInt(noRel.length)} 块盘${reason}`;
    const elev = hf.elevatedReliability;
    let detail = hf.isAdmin === false && elev && elev.attempted && !elev.ok
      ? `本次提权采集${elev.error === 'cancelled' ? '已取消' : '失败'}，计数仍未知。健康状态来自 Get-PhysicalDisk，不需要管理员。`
      : hf.isAdmin === false
        ? '健康状态来自 Get-PhysicalDisk，不需要管理员。温度、通电时间与读写错误计数通常需要管理员。可用硬件健康页的「采集可靠性计数」按钮，或运行 node src/cli.js scan --phases health --elevated-reliability --confirm 采集磁盘可靠性计数（只读）。'
        : hf.isAdmin === true && readErrors.length
          ? `管理员进程内采集可靠性计数失败（${readErrors.join('；')}），不能据此判断控制器不支持；可重试只读采集。`
          : hf.isAdmin === true
            ? `读不到计数的盘：${noRel.map(x => x.name).join('、')}。控制器或驱动不提供这些计数时，可用厂商工具或 CrystalDiskInfo 只读查看 SMART。`
          : '管理员身份未能确认，可靠性计数没有尝试；健康状态与事件数据仍按各自结果报告。';
    if (!allHealthy && withStatus.length) {
      detail = `已读到的健康状态：${withStatus.map(x => `${x.name} ${x.d.healthStatus}`).join('、')}。` + detail;
    }
    add({
      id: 'disk-reliability-unknown', severity: 'info', category: 'hardware', section: 'health',
      title, detail, paths: [],
    });
  }
  const ev = hf.events;
  if (ev && ev.errors > 0) {
    const top = objs(ev.groups).filter(g => g.level !== 'warning').slice(0, 4).map(g => `${g.provider} ${g.id}×${g.count}`);
    add({
      id: 'disk-event-errors', severity: 'high', category: 'hardware', section: 'health',
      title: `近 ${ev.days} 天 System 日志有 ${fmtInt(ev.errors)} 条磁盘/文件系统错误`,
      detail: `${top.join('、')}。磁盘或 NTFS 报错常是坏道、线缆或供电问题的早期信号：先备份受影响盘上的重要数据，再查看事件查看器里的详细信息。`,
      paths: [],
    });
  } else if (ev && ev.warnings > 0) {
    const top = objs(ev.groups).filter(g => g.level === 'warning').slice(0, 4).map(g => `${g.provider} ${g.id}×${g.count}`);
    add({
      id: 'disk-event-warnings', severity: 'low', category: 'hardware', section: 'health',
      title: `近 ${ev.days} 天 System 日志有 ${fmtInt(ev.warnings)} 条磁盘/文件系统警告`,
      detail: `${top.join('、')}。偶发警告（如 disk 153 重试）多与休眠唤醒或线缆有关；持续增加时请先备份再排查。`,
      paths: [],
    });
  }
  const bat = hf.battery;
  if (bat && bat.present === true) {
    const sev = BAT.severity(bat.healthPct, bat.cycleCount);
    if (sev) {
      const bits = [];
      if (isNum(bat.healthPct)) bits.push(`健康度约 ${fmtInt(bat.healthPct)}%`);
      if (isNum(bat.designCapacityMilliwattHours) && isNum(bat.fullChargeCapacityMilliwattHours)) {
        bits.push(`设计 ${fmtNum(bat.designCapacityMilliwattHours / 1000, 1)} Wh，满充 ${fmtNum(bat.fullChargeCapacityMilliwattHours / 1000, 1)} Wh`);
      }
      if (isNum(bat.cycleCount)) bits.push(`循环 ${fmtInt(bat.cycleCount)} 次`);
      add({
        id: 'battery-health', severity: sev, category: 'hardware', section: 'health',
        title: `${bat.name || '电池'}${bits.length ? ` ${bits.join('，')}` : ''}`,
        detail: `容量健康按满充/设计容量计算；${isNum(bat.cycleCount) && bat.cycleCount >= 1000 ? '循环次数较高；' : ''}电池衰减是化学老化，软件优化不能恢复容量。经常移动使用可考虑更换；长期接电使用影响较小，不必仅为数字更换。`,
        paths: [],
      });
    }
    if (isNum(bat.percent) && bat.percent <= 20 && bat.onAc === false) {
      add({
        id: 'battery-low', severity: bat.percent <= 10 ? 'medium' : 'low', category: 'hardware', section: 'health',
        title: `电池电量 ${fmtInt(bat.percent)}%，当前未接交流电`,
        detail: '这是巡检时刻的单次读数，不是耗电趋势；先接上电源或保存工作，再判断电池是否需要校准或更换。',
        paths: [],
      });
    }
  } else if (bat && bat.present === null) {
    add({
      id: 'battery-unknown', severity: 'info', category: 'coverage', section: 'health',
      title: '电池信息读取失败，健康度与充放电状态未知',
      detail: `${bat.error || 'WMI 查询失败'}。未知不等于没有电池或电池健康；需要时可用厂商工具或 Windows 电池报告核对。`,
      paths: [],
    });
  }

  for (const [i, g] of hf.gpus.entries()) {
    if (isNum(g.temperatureC) && g.temperatureC >= th.gpuTempWarnC) {
      add({
        id: `gpu-hot-${i}`, severity: 'medium', category: 'hardware', section: 'health',
        title: `${g.name || 'GPU'} 温度 ${g.temperatureC}°C 偏高`,
        detail: '巡检时刻的单次读数；若空闲时也很高，检查风扇与散热。',
        paths: [],
      });
    }
  }
}

module.exports = { pathKey, isDriveRoot, userPathFacts, userPathFindings, HDD_MODEL_RE, healthFacts, healthFindings };
