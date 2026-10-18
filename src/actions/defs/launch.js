'use strict';
// 动作定义：launch 族（Phase 3 自 catalog.js 按族迁出，正文未改）。
const { def } = require('../registry');
const { H, OK, U, body, exeLaunchDef, launchCommand, no, path, portOpen, startProcess, target } = require('../_shared');
def({
  id: 'launch.version-center', title: '打开 Agent 版本中心', suggestion: 'reuse',
  paramsSpec: {}, normalize: () => ({}), instances: () => [{}],
  available(scan, config) {
    const t = H.configTool(config, 'version-center');
    if (!t || !t.start) return no('配置中没有版本中心的启动脚本');
    const m = H.mgmtTool(scan, 'version-center');
    // 与分析层同一口径：巡检没给出安装状态就当作拿不准，拒绝而不是给出必然失败的按钮。
    if (!m) return no('巡检没有包含 version-center 的安装状态，请先重新巡检');
    if (m.installed !== true) return no('巡检未发现 Agent 版本中心');
    return OK;
  },
  async plan(env) {
    const t = H.configTool(env.config, 'version-center');
    const start = U.expandPath(t.start);
    const st = await H.lstatSafe(start);
    const m = H.mgmtTool(env.scan, 'version-center');
    const port = (m && m.extra && m.extra.port) || t.defaultPort || 18080;
    const spec = { file: start, args: null, cwd: path.dirname(start), hidden: true };
    return body({
      summary: `运行 ${start}，启动版本中心本机服务并打开 http://127.0.0.1:${port}/`,
      targets: [target('启动脚本', start)],
      commands: [launchCommand(spec)],
      keep: ['只启动服务，不触发任何升级；「升级全部 CLI」请在版本中心逐项确认升级对象后再点', '桌面应用继续用原快捷方式启动，不绕过内部启动器'],
      impact: ['在 127.0.0.1 启动版本中心服务（隐藏窗口）', '端口被其他程序占用时版本中心会拒绝启动'],
      rollback: '如需停止，请在版本中心内或任务管理器中正常关闭',
      prechecks: [H.pc('启动脚本存在', !!st && st.isFile(), st ? start : `找不到 ${start}`)],
      facts: { launch: spec, port },
    });
  },
  execute: (env, plan, io) => startProcess(env, plan.facts.launch, io),
  async verify(env, plan) {
    const port = plan.facts.port;
    let up = false;
    for (let i = 0; i < 20 && !up; i++) {
      up = await portOpen(port);
      if (!up) await new Promise(r => setTimeout(r, 1000));
    }
    return { ok: up, checks: [{ name: `端口 ${port} 已监听`, ok: up, detail: up ? `http://127.0.0.1:${port}/ 可连接` : `20 秒内 ${port} 端口没有服务监听` }] };
  },
});
def(exeLaunchDef({
  id: 'launch.orcaterm', title: '打开 OrcaTerm', toolId: 'orcaterm', suggestion: 'reuse',
  keep: ['不启用凭据同步、远程连接或自动启动'],
  impact: ['建议在「通用设置 → 终端设置」把新建 Shell 设为 PowerShell 7（C:\\Program Files\\PowerShell\\7\\pwsh.exe）', '同一个工作副本只安排一个写入者，并行修改用独立 Worktree'],
}));
def(exeLaunchDef({
  id: 'launch.procexp', title: '打开 Process Explorer', toolId: 'procexp', suggestion: 'tools',
  keep: ['不开启向第三方提交程序文件的功能', '优先在应用内正常结束任务，不用 Kill Process Tree'],
  impact: ['普通权限运行：部分系统/提权进程的细节不可见', '文件删不掉时可用「查找句柄」定位占用者'],
}));
def(exeLaunchDef({
  id: 'launch.wiztree', title: '打开 WizTree', toolId: 'wiztree', suggestion: 'tools',
  keep: ['先不启用任何清理动作；不对 .codex、.claude、数据库、模型或项目源码做「看起来很大就删」'],
  impact: ['用 Allocated（实际分配空间）排序；先定位报告列出的缓存目录'],
  uacNote: 'WizTree 可能请求管理员权限（UAC），完整 NTFS 快速扫描需要提权；本工具不会代为提权',
}));
