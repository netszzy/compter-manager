'use strict';
// 动作定义：tools 族（Phase 3 自 catalog.js 按族迁出，正文未改）。
const { def } = require('../registry');
const { installDef } = require('../_shared');
def(installDef({ id: 'tools.install-wiztree', toolId: 'wiztree', name: 'WizTree', wingetId: 'AntibodySoftware.WizTree', extraKeep: ['安装后先不启用任何清理动作'] }));
def(installDef({ id: 'tools.install-procexp', toolId: 'procexp', name: 'Process Explorer', wingetId: 'Microsoft.Sysinternals.ProcessExplorer', extraKeep: ['先普通权限运行，不开启向第三方提交程序文件的功能'] }));
