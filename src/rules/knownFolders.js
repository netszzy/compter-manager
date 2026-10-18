'use strict';
// 已知用户/系统目录（纯函数：只读进程环境变量与 os.homedir，不碰磁盘）。
// 单独成模块是为了让分析层能引用而不必经 pathguard → util 间接带上 I/O。

const os = require('os');
const { norm } = require('../core/paths');

function knownFolders(env = process.env, overrides = {}) {
  const get = n => {
    const k = Object.keys(env).find(x => x.toLowerCase() === n.toLowerCase());
    return k && env[k] ? norm(env[k]) : null;
  };
  const home = get('userprofile') || (os.homedir ? norm(os.homedir()) : null);
  const local = get('localappdata') || (home ? home + '\\appdata\\local' : null);
  const roaming = get('appdata') || (home ? home + '\\appdata\\roaming' : null);
  const systemRoot = get('systemroot') || get('windir');
  const base = {
    localAppData: local,
    roamingAppData: roaming,
    localLow: get('locallow') || (home ? home + '\\appdata\\locallow' : null),
    userTemp: get('temp') || (local ? local + '\\temp' : null),
    userProfile: home,
    usersRoot: home ? home.replace(/\\[^\\]+$/, '') : null,
    windows: systemRoot,
    programFiles: get('programfiles'),
    programFilesX86: get('programfiles(x86)') || get('programw6432'),
    programData: get('programdata'),
    documents: home ? home + '\\documents' : null,
    desktop: home ? home + '\\desktop' : null,
    startMenuPrograms: local ? local + '\\microsoft\\windows\\start menu\\programs' : null,
    publicDesktop: get('public') ? get('public') + '\\desktop' : null,
    commonStartMenuPrograms: get('programdata') ? get('programdata') + '\\microsoft\\windows\\start menu\\programs' : null,
  };
  for (const [k, v] of Object.entries(overrides || {})) if (v) base[k] = norm(v);
  return base;
}

module.exports = { knownFolders };
