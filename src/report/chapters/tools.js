'use strict';
const { CHAPTERS, STORAGE_SENSE_DOC, cfgTool, code, isNum, link, objs, sectionInfo, str, table, toolOf, uniq } = require('../util.js');

// ---------- 七、图形化管理方案 ----------

function chTools(scan, a, cfg) {
  const out = [`## ${CHAPTERS[6]}`, ''];
  const S = sectionInfo(scan, 'agents');
  const ag = S.data;
  const t = id => toolOf(ag, id);
  const has = id => !!(t(id) && t(id).installed);
  const state = id => (!ag ? '（安装情况本次未采集）' : has(id) ? '' : '（本次未发现）');
  // 「本次未发现」是一个已采集的结论；区块没采时只能说未采集，不能说没装。
  const missingText = () => (ag ? '本次未发现' : '安装情况本次未采集');
  const installedPrefix = id => (has(id) ? '已安装，' : `${missingText()}，`);
  const docOf = id => { const c = cfgTool(cfg, id); return c ? c.doc || null : null; };
  // 扫描顺序里的盘符必须来自本次实测：写死历史报告里的本机盘符会让复核员去核不存在的卷。
  const vols = objs(sectionInfo(scan, 'system').data && sectionInfo(scan, 'system').data.volumes);
  const letters = uniq(vols.map(v => str(v.letter).toUpperCase()).filter(x => /^[A-Z]:$/.test(x)));
  const sweep = !letters.length
    ? '先扫系统盘，再看其余卷（本次没有采到卷清单，请按实际盘符核对）'
    : letters.length > 1 ? `先扫 ${letters[0]}，再看 ${letters.slice(1).join('、')}` : `只扫 ${letters[0]}`;

  out.push('### 推荐分工：统一入口，不强行合并所有历史', '');
  out.push(...table(['管理对象', '本机建议'], [
    ['软件版本、启动入口', `复用 **Agent 版本中心**${state('version-center')}`],
    ['多个 CLI 终端', `复用 **OrcaTerm**${state('orcaterm')}；Windows Terminal 作备用`],
    ['Codex 会话与其 Worktree', '用 Codex 自身项目／聊天／Worktree 功能'],
    ['Claude、OpenCode 等历史', '保留各自原生历史管理，不迁移数据库'],
    ['账号／供应商配置', `CC Switch${has('cc-switch') ? '' : state('cc-switch')} 仅在明确需要时使用，不承担清理职责`],
    ['进程和占用诊断', has('procexp') ? '**Process Explorer** 已安装，可直接使用' : `待批准后补充 **Process Explorer**${state('procexp')}`],
    ['磁盘可视化盘点', has('wiztree') ? '**WizTree** 已安装，只看不删' : `待批准后补充 **WizTree**${state('wiztree')}`],
    ['Windows 临时文件', '谨慎设置 **存储感知**'],
    ['跨 Agent Worktree 编排', '**Pane 暂列试点，不直接接管正式项目**'],
  ]), '');

  const vc = t('version-center');
  out.push(`### 1. Agent 版本中心：${has('version-center') ? '已经存在，优先复用' : missingText()}`, '');
  if (has('version-center')) {
    const x = vc.extra || {};
    const port = isNum(x.port) ? x.port : null;
    const listen = x.listening === true ? '有服务监听' : x.listening === false ? '没有服务监听' : '监听状态未知';
    out.push(`${x.shortcut ? `快捷方式 ${code(x.shortcut)}${x.shortcutTarget ? ` 指向 ${code(x.shortcutTarget)}` : ''}。` : `位置 ${code(vc.path)}。`}${port ? `默认监听本机 **${port}** 端口；检查时该端口${listen}。` : ''}`, '');
    out.push(`后续步骤：使用现有快捷方式 → 打开${port ? ` http://127.0.0.1:${port}/` : '版本中心页面'} → 先「刷新」查看 CLI 与桌面两个分区 → 优先核对入口有问题的 Agent 的实际版本 → 不点击「升级全部 CLI」，先逐项确认升级对象和安装来源 → 桌面应用继续用原快捷方式启动，不绕过内部启动器。`, '');
  } else out.push(ag ? '本次没有发现 Agent 版本中心；入口与版本可先在本工具「Agent」页核对。' : 'Agent 区块本次未采集，无法确认。', '');

  const oc = t('orcaterm');
  out.push(`### 2. OrcaTerm：${has('orcaterm') ? '已安装，可以先承担终端整理' : missingText()}`, '');
  if (has('orcaterm')) out.push(`实际程序 ${code(oc.path)}${oc.version ? `，版本 ${oc.version}` : ''}（OrcaTerm 终端产品，不要与同名 Orca Agent 管理器混淆）。`, '');
  out.push(`建议：「通用设置 → 终端设置 → 新建 Shell 连接类型」选 PowerShell 7；确认 Shell 为 \`C:\\Program Files\\PowerShell\\7\\pwsh.exe\`；每个项目单独打开终端、先确认工作目录；标签名统一成「项目｜Agent｜任务」；同一个工作副本只安排一个写入者，并行修改用独立 Worktree；暂不启用凭据同步、远程连接或自动启动。${docOf('orcaterm') ? ` ${link('OrcaTerm 桌面文档', docOf('orcaterm'))}` : ''}`, '');

  out.push('### 3. Codex：保留原生 Worktree 管理，不用资源管理器直接删', '');
  out.push('先检查 Worktree 根目录和自动清理策略；重要工作对应聊天先固定；清理前确认提交、未跟踪文件、忽略文件和业务数据；用原生归档／恢复机制，不手工删目录。**注意：归档关联聊天可能触发受管理 Worktree 清理，并不只是隐藏侧栏。**', '');

  const wz = t('wiztree');
  if (has('wiztree')) {
    out.push('### 4. WizTree：已安装，用于可视化盘点', '');
    out.push(`实际程序 ${code(wz.path)}${wz.version ? `，版本 ${wz.version}` : ''}。不启用任何清理动作；${sweep}；用 **Allocated／实际分配空间** 排序；先定位本报告列出的缓存目录；对大目录用「打开所在位置」检查归属，不直接批量删除；不对 \`.codex\`、\`.claude\`、数据库、模型或项目源码执行「看起来很大就删」。完整 NTFS 快速扫描若要求管理员权限，应另行批准。${docOf('wiztree') ? ` ${link('使用指南', docOf('wiztree'))}` : ''}`, '');
  } else {
    out.push(`### 4. WizTree：适合补充，${ag ? '但尚未发现已安装' : '安装情况本次未采集'}`, '');
    out.push(`批准安装后：从官方入口取得、先不启用任何清理动作；${sweep}；用 **Allocated／实际分配空间** 排序；先定位本报告列出的缓存目录；对大目录用「打开所在位置」检查归属，不直接批量删除；不对 \`.codex\`、\`.claude\`、数据库、模型或项目源码执行「看起来很大就删」。WizTree 支持硬链接去重；完整 NTFS 快速扫描若要求管理员权限，应另行批准。${docOf('wiztree') ? ` ${link('使用指南', docOf('wiztree'))}` : ''}`, '');
  }

  const pe = t('procexp');
  out.push(`### 5. Process Explorer：${installedPrefix('procexp')}适合诊断，不当「加速器」`, '');
  out.push(`${has('procexp') ? `实际程序 ${code(pe.path)}${pe.version ? `，版本 ${pe.version}` : ''}。先普通权限运行` : '批准后：从微软 Sysinternals 官方页面取得；先普通权限运行'}；显示进程树，增加 PID、CPU、Private Bytes、Working Set、启动时间等列；分别展开 Codex、ZCode、OrcaTerm；文件删不掉时用句柄搜索定位占用者；优先在应用内正常结束任务，不用 Kill Process Tree；不开启向第三方提交程序文件的功能。${docOf('procexp') ? ` ${link('Process Explorer', docOf('procexp'))}` : ''}`, '');

  out.push('### 6. Windows 存储感知：只管系统临时文件', '');
  out.push(`建议人工核对：设置 → 系统 → 存储 → 存储感知；频率选「磁盘空间不足时」；下载文件夹自动删除设为「从不」；第一阶段回收站自动删除也设为「从不」；云端文件自动仅联机先不启用；「临时文件」页逐项检查，不勾选下载内容或旧 Windows 安装；不把存储感知当成${letters.length > 1 ? ` ${letters.slice(1).join('/')} 等卷` : '其他卷'}上的项目清理器。 ${link('存储感知说明', STORAGE_SENSE_DOC)}`, '');

  const pc = cfgTool(cfg, 'pane') || {};
  const pn = t('pane');
  out.push(`### 7. Pane：${installedPrefix('pane')}仅建议试点`, '');
  out.push(`${has('pane') ? `本机已安装（${code(pn.path)}${pn.version ? `，${pn.version}` : ''}），先按试点清单核查边界。` : (ag ? '本机未安装，不必立即安装。' : '安装情况本次未采集。')}${[link('发布页', pc.release), link('仓库说明', pc.doc)].filter(Boolean).join('、')}`, '');
  out.push('README 描述了自动复制项目密钥文件、跨机器访问、删除会话时清理 Worktree 等行为，需先验证边界。安全试点：另行批准安装、用正式发布包、不绕过 SmartScreen；只加入一个无密钥、无真实业务数据的测试仓库；不启用 Remote Access；核查自动密钥复制和 Workspaces 的实际开关；测试创建/关闭/恢复/删除会话对工作目录的影响；验证未提交、未跟踪、忽略文件的保留行为；通过后再讨论少量正式项目迁入，不批量导入、不搬迁历史数据库。', '');
  return out;
}

module.exports = { chTools };
