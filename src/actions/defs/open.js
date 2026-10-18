'use strict';
// 动作定义：open 族（Phase 3 自 catalog.js 按族迁出，正文未改）。
const { def } = require('../registry');
const { H, OK, badParams, localPath, no, path, shellOpenDef, target, urlWhitelist } = require('../_shared');
def(shellOpenDef({
  id: 'open.storage-sense', title: '打开存储感知设置', suggestion: 'reuse',
  paramsSpec: {}, normalize: () => ({}), instances: () => [{}], available: () => OK,
  async resolve() {
    return {
      summary: '打开 Windows 设置 → 系统 → 存储 → 存储感知（只打开页面，不修改设置）',
      targets: [target('设置页面', null, null, 'ms-settings:storagesense')],
      spec: { file: 'ms-settings:storagesense', args: null, cwd: null, hidden: false },
      impact: ['建议：频率选「磁盘空间不足时」；下载文件夹与回收站自动删除设为「从不」；云端文件自动仅联机先不启用', '「临时文件」页逐项检查，不勾选下载内容或旧 Windows 安装；存储感知不负责 E/J 盘项目清理'],
      prechecks: [H.pc('只打开页面', true, '不修改任何设置', false)],
    };
  },
}));
def(shellOpenDef({
  id: 'open.url', title: '打开官方文档或发布页', suggestion: null,
  paramsSpec: { url: '配置中出现过的 doc/release 链接' },
  normalize: p => {
    const url = String((p && p.url) || '');
    if (!/^https:\/\//.test(url)) throw badParams('url 参数无效');
    return { url };
  },
  instances: (scan, config) => urlWhitelist(config).map(url => ({ url })),
  available: (scan, config, params) => (urlWhitelist(config).includes(params.url) ? OK : no('只允许打开配置中登记过的文档或发布页链接')),
  async resolve(env, params) {
    const ok = urlWhitelist(env.config).includes(params.url);
    return {
      summary: `用默认浏览器打开 ${params.url}`,
      targets: [target('链接', null, null, params.url)],
      spec: ok ? { file: params.url, args: null, cwd: null, hidden: false } : null,
      prechecks: [H.pc('链接在白名单中', ok, ok ? '配置中登记过' : '不在配置的 doc/release 链接中')],
    };
  },
}));
def(shellOpenDef({
  id: 'open.folder', title: '在资源管理器中打开', suggestion: null,
  paramsSpec: { path: '已存在的目录或文件（本地绝对路径）' },
  normalize: p => ({ path: localPath(p && p.path, 'path') }),
  instances: () => [],
  onDemand: true,
  available: () => OK,
  async resolve(env, params) {
    const st = await H.lstatSafe(params.path);
    const explorer = path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
    // 文件一律用 /select 只选中，避免资源管理器直接打开（执行）它。
    const spec = !st ? null : st.isDirectory()
      ? { file: explorer, args: `"${params.path}"`, cwd: null, hidden: false }
      : { file: explorer, args: `/select,"${params.path}"`, cwd: null, hidden: false };
    return {
      summary: st ? (st.isDirectory() ? `打开目录 ${params.path}` : `打开所在目录并选中 ${params.path}`) : `路径不存在：${params.path}`,
      targets: [target(st && !st.isDirectory() ? '文件' : '目录', params.path)],
      spec,
      prechecks: [H.pc('路径存在', !!st, st ? params.path : '路径不存在')],
    };
  },
}));
