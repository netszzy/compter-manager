'use strict';
// 规则层：路径守卫（纯函数）、清理目录数据自校验、只读评估（假 fs，绝不触达真实磁盘）。
// 约定：测试内路径一律用正斜杠，由 util.norm/path.resolve 归一为 Windows 反斜杠。

const test = require('node:test');
const assert = require('node:assert');
const R = require('../src/rules');
const { assess } = require('../src/rules/assess');
const { F, RULES, validate } = require('../src/rules/cleanRules');

const FOLDERS = {
  localAppData: 'C:/Users/u/AppData/Local',
  roamingAppData: 'C:/Users/u/AppData/Roaming',
  localLow: 'C:/Users/u/AppData/LocalLow',
  userTemp: 'C:/Users/u/AppData/Local/Temp',
  userProfile: 'C:/Users/u',
  usersRoot: 'C:/Users',
  windows: 'C:/Windows',
  programFiles: 'C:/Program Files',
  programFilesX86: 'C:/Program Files (x86)',
  programData: 'C:/ProgramData',
  documents: 'C:/Users/u/Documents',
  desktop: 'C:/Users/u/Desktop',
  publicDesktop: 'C:/Users/Public/Desktop',
  commonStartMenuPrograms: 'C:/ProgramData/Microsoft/Windows/Start Menu/Programs',
};

const code = (kind, p, opts = {}) => {
  const v = R.assessDeletion(kind, p, { folders: FOLDERS, allowList: [FOLDERS.windows, FOLDERS.programData], ...opts });
  return v.allowed ? 'OK' : v.code;
};

test('归一化：相对路径、空、含 .. 一律拒绝', () => {
  assert.equal(R.normalizePath('relative/path').ok, false);
  assert.equal(R.normalizePath('').ok, false);
  assert.equal(R.normalizePath('C:/Users/u/../u/Docs').ok, false);
  assert.equal(R.normalizePath('C:/Users/u').ok, true);
  assert.equal(code('cache', 'C:/Other/u/cache'), 'outside_cache_roots');
});

test('缓存路径：四个根内放行，包数据与系统存储拒绝', () => {
  assert.equal(code('cache', 'C:/Users/u/AppData/Local/Google/Chrome/User Data/Default/Cache'), 'OK');
  assert.equal(code('cache', 'C:/Users/u/AppData/Roaming/Code/Cache'), 'OK');
  assert.equal(code('cache', 'C:/Users/u/AppData/Local/Packages/SomeApp_1.2.3.0_x64__abc/Locals'), 'packaged_app_data');
  // 打包应用的 WebView 缓存形态放行（与 LocalCache 一致）
  assert.equal(code('cache', 'C:/Users/u/AppData/Local/Packages/SomeApp_1.2.3.0_x64__abc/LocalCache/Roaming/Caches'), 'OK');
  assert.equal(code('cache', 'C:/Windows/Temp/x'), 'outside_cache_roots'); // 不在四个缓存根内
  assert.equal(code('cache', 'C:/Users/u/AppData/Local/Microsoft/Windows/Defender/Cache'), 'protected_system_store');
  // 容器判定额外拒绝把临时目录根本身当容器
  assert.equal(code('cacheContainer', 'C:/Users/u/AppData/Local/Temp'), 'outside_cache_roots');
  assert.equal(code('cacheContainer', 'C:/Users/u/AppData/Local/Temp/sub'), 'OK');
});

test('回收站：只认 $R/$I 顶层配对，越深或前缀不符都拒', () => {
  const ok = R.assessDeletion('recycle', 'E:/$Recycle.Bin/S-1-5-21-1/$rdabc123', { folders: FOLDERS });
  assert.equal(ok.allowed, true);
  assert.equal(ok.volumeRoot.replace(/\\/g, '/'), 'e:');
  assert.equal(ok.sid, 's-1-5-21-1');
  assert.equal(code('recycle', 'E:/$Recycle.Bin/S-1-5-21-1/$rdabc123/inner.txt'), 'not_a_top_level_entry');
  assert.equal(code('recycle', 'E:/$Recycle.Bin/S-1-5-21-1/notes.txt'), 'not_a_recycle_bin_entry');
  assert.equal(code('recycle', 'C:/Users/u/AppData/Local/Temp/x'), 'outside_recycle_bin_roots');
});

test('scoop：正在使用的 current 版本目录永不删', () => {
  assert.equal(code('external', 'C:/Users/u/scoop/apps/git/current', { kind: 'ScoopOldVersion' }), 'the_version_in_use');
  assert.equal(code('external', 'C:/Users/u/scoop/apps/git/2.40.0', { kind: 'ScoopOldVersion' }), 'OK');
  assert.equal(code('external', 'C:/Users/u/scoop/apps/git', { kind: 'ScoopOldVersion' }), 'app_own_folder');
  assert.equal(code('external', 'C:/Users/u/scoop/parts/git', { kind: 'ScoopOldVersion' }), 'not_a_scoop_root');
  assert.equal(code('external', 'C:/Users/u/scoop/cache/git.zip', { kind: 'ScoopOldVersion' }), 'outside_scoops_apps');
  assert.equal(code('external', 'C:/Users/u/scoop/cache/git.zip', { kind: 'ScoopCache' }), 'OK');
  assert.equal(code('external', 'C:/Users/u/AppData/Local/anything', { kind: 'ScoopCache' }), 'not_a_scoop_root');
  assert.equal(code('external', 'D:/Games/steamapps/shadercache/570', { kind: 'SteamShaderCache' }), 'OK');
  assert.equal(code('external', 'D:/Games/steamapps/common/Portal', { kind: 'SteamShaderCache' }), 'outside_stems_shader_caches');
});

test('Steam 库根与 Windows 目录不会被当成 shader 缓存', () => {
  assert.equal(code('external', 'C:/Windows/steamapps/shadercache/570', { kind: 'SteamShaderCache' }), 'windows_folder');
});

test('MSIX 包数据：包家族形态与归属都必须匹配', () => {
  assert.equal(code('package', 'C:/Users/u/AppData/Local/Packages/Microsoft.OutlookForWindows_8wekyb3d8bbwe/Settings', { folders: FOLDERS }), 'OK');
  assert.equal(code('package', 'C:/Users/u/AppData/Local/Packages/NotAFamilyName/Roaming', { folders: FOLDERS }), 'not_a_package_family');
  assert.equal(code('package', 'C:/Users/u/AppData/Local/Packages/A_B_c/LocalCache', { folders: FOLDERS, familyName: 'Other_B_c' }), 'not_this_packages_data');
});

test('个人遗留物与桌面：只允许直接放在桌面的 .lnk', () => {
  assert.equal(code('leftover', 'C:/Users/u/AppData/Roaming/Adobe/Foo', { folders: FOLDERS, desktop: FOLDERS.desktop }), 'OK');
  assert.equal(code('leftover', 'C:/Users/u/Desktop/Report.pdf', { folders: FOLDERS, desktop: FOLDERS.desktop }), 'only_shortcut_on_desktop');
  assert.equal(code('leftover', 'C:/Users/u/Desktop/Tools/Notes.lnk', { folders: FOLDERS, desktop: FOLDERS.desktop }), 'only_shortcut_on_desktop');
  assert.equal(code('leftover', 'C:/Users/u/Desktop/WezTerm.lnk', { folders: FOLDERS, desktop: FOLDERS.desktop }), 'OK');
  assert.equal(code('leftover', 'C:/Users/Public/Desktop/X.lnk', { folders: FOLDERS }), 'shared_folder');
  assert.equal(code('leftover', 'C:/ProgramData/Microsoft/Windows/Start Menu/Programs/App.lnk', { folders: FOLDERS }), 'start_menu_entry');
  assert.equal(code('personal', 'C:/Users/u/Documents/Work/OldProj', { folders: FOLDERS }), 'OK');
  assert.equal(code('personal', 'C:/Users/u/Pictures/Old', { folders: FOLDERS }), 'outside_documents');
});

test('注册表坐标：Uninstall 单级、协议共享名、Classes 共享容器、宿主名', () => {
  const U1 = { hive: 1, view: 0 };
  assert.equal(R.validateUninstallEntry({ ...U1, path: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\AppId_1' }).allowed, true);
  assert.equal(R.validateUninstallEntry({ ...U1, path: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall' }).code, 'outside_the_uninstall_key');
  assert.equal(R.validateUninstallEntry({ ...U1, path: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\A\\B' }).code, 'not_one_entry');
  assert.equal(R.validateUninstallEntry({ ...U1, path: 'SOFTWARE\\Classes\\x' }).code, 'outside_the_uninstall_key');
  assert.equal(R.validateProtocolKey({ ...U1, path: 'SOFTWARE\\Classes\\myapp\\shell\\open\\command' }).allowed, true);
  assert.equal(R.validateProtocolKey({ ...U1, path: 'SOFTWARE\\Classes\\ms-settings\\shell\\open\\command' }).code, 'shared_scheme');
  assert.equal(R.validateProtocolKey({ ...U1, path: 'SOFTWARE\\Classes\\myapp\\shell' }).code, 'not_a_protocol_key');
  assert.equal(R.validateClassesRegistration({ ...U1, path: 'SOFTWARE\\Classes\\CLSID\\{11111111-1111-1111-1111-111111111111}\\shell' }).code, 'shared_container');
  assert.equal(R.validateClassesRegistration({ ...U1, path: 'SOFTWARE\\Classes\\Foxit.Reader.Document\\shell\\open\\command' }).allowed, true);
  assert.equal(R.validateNativeHostKey({ ...U1, path: 'SOFTWARE\\Google\\Chrome\\NativeMessagingHosts\\com.example.host' }).allowed, true);
  assert.equal(R.validateNativeHostKey({ ...U1, path: 'SOFTWARE\\Google\\Chrome\\Policies' }).code, 'not_a_native_host_key');
  // 视图与 Windows 列举不一致 / hive 非法 → 拒
  assert.equal(R.validateUninstallEntry({ hive: 1, view: 9, path: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\X' }).code, 'not_a_view_windows_lists');
  assert.equal(R.validateUninstallEntry({ hive: 7, view: 0, path: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\X' }).code, 'not_this_users_registry');
});

test('未知守卫种类与密钥存储：默认拒绝', () => {
  assert.equal(R.assessDeletion('whatever', 'C:/Users/u/x').allowed, false);
  assert.equal(R.assessDeletion('whatever', 'C:/Users/u/x').code, 'unknown_kind');
  assert.equal(code('cache', 'C:/Users/u/AppData/Local/SomeApp/keys/private'), 'secret_store');
  // 受保护名正好是最后一段时也要命中：旧实现要求尾随分隔符，`.aws\credentials` 这类路径会躲过去
  assert.equal(R.isSecretStore('C:/Users/u/AppData/Roaming/Mozilla/Profiles/x/cookies.sqlite'), true);
  assert.equal(R.isSecretStore('C:/Users/u/AppData/Roaming/.aws/credentials'), true);
  assert.equal(R.isSecretStore('C:/Users/u/AppData/Local/pnpm/store/v3/files/a/b'), false, '普通内容缓存不该被误判为凭据存储');
});

test('清理目录自校验：枚举合法、需提权者必须 ReviewOnly', () => {
  assert.deepEqual(validate(), []);
  const bad = F({ id: 'x1', root: 'Nope', safety: 'AutoClean', requiresAdmin: true });
  const issues = validate([bad]);
  assert.ok(issues.some(i => /root 取值非法/.test(i.issue)), JSON.stringify(issues));
  assert.ok(issues.some(i => i.issue.includes('必须 ReviewOnly')));
  // 缺 id 的规则必须被自检抓到（原来写成 `|| true`，这条什么都没测）
  const noId = F({ id: null, label: '没有 id 的规则', root: 'LocalAppData', safety: 'AutoClean' });
  assert.ok(validate([noId]).some(i => i.issue === '缺少 id'), JSON.stringify(validate([noId])));
});

// ---- 只读评估：假 fs ----
const stats = ({ dir = false, size = 0, mtimeMs = 0 } = {}) => ({
  isDirectory: () => dir, isSymbolicLink: () => false,
  size: BigInt(size), blocks: BigInt(Math.ceil(size / 512)), mtimeMs: BigInt(mtimeMs),
});
// 真机 Windows 路径大小写不敏感；夹具统一按小写键存取，避免大小写造成的假阴性。
const fakeFs = raw => {
  const tree = Object.fromEntries(Object.entries(raw).map(([k, v]) =>
    [k.toLowerCase(), Object.fromEntries(Object.entries(v).map(([kk, vv]) => [kk.toLowerCase(), vv]))]));
  const key = p => String(p).replace(/\\/g, '/').toLowerCase();
  return {
    readdir: async p => {
      if (!(key(p) in tree)) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
      return Object.keys(tree[key(p)]).map(n => n.split('/').pop());
    },
    lstat: async p => {
      const k = key(p);
      if (k in tree) return stats({ dir: true });          // 有子表即为目录
      for (const v of Object.values(tree)) if (v && v[k]) return v[k];
      const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
    },
  };
};
const NOW = Date.parse('2026-10-18T00:00:00.000Z');

test('评估：有内容且有年龄阈值得到 ready 与下界字节', async () => {
  const root = 'c:/users/u/appdata/local/temp';
  const tree = {
    [root]: { [root + '/a.log']: stats({ size: 1000, mtimeMs: NOW - 8 * 86400000 }) },
  };
  const r = await assess(F({ id: 'user-temp', root: 'UserTemp', pattern: null, minAgeDays: 7 }),
    { folders: FOLDERS, now: NOW, fsx: fakeFs(tree), isAdmin: true });
  assert.equal(r.status, 'ready', JSON.stringify(r));
  assert.equal(r.bytes, 1000);
  assert.equal(r.files, 1);
});

test('评估：太新的文件不计入，结果为 empty', async () => {
  const root = 'c:/users/u/appdata/local/temp';
  const tree = { [root]: { [root + '/fresh.log']: stats({ size: 500, mtimeMs: NOW - 60000 }) } };
  const r = await assess(F({ id: 'user-temp', root: 'UserTemp', minAgeDays: 7 }),
    { folders: FOLDERS, now: NOW, fsx: fakeFs(tree), isAdmin: true });
  assert.equal(r.status, 'empty');
  assert.equal(r.bytes, 0);
});

test('评估：进程占用与非管理员分别降级并给中文原因', async () => {
  const cache = 'c:/users/u/appdata/local/google/chrome/user data/default/cache';
  const tree = { [cache]: { [cache + '/data_1']: stats({ size: 4096, mtimeMs: NOW }) } };
  const rule = F({ id: 'chrome-cache', root: 'LocalAppData', pattern: 'Google\\Chrome\\User Data\\Default\\Cache', blockingProcesses: ['chrome'] });
  const busy = await assess(rule, { folders: FOLDERS, now: NOW, fsx: fakeFs(tree), processNames: ['chrome'] });
  assert.equal(busy.status, 'blocked');
  assert.ok(busy.reasons.some(x => x.includes('进程占用')), JSON.stringify(busy.reasons));
  const adminRule = F({ id: 'delivery-optimization', root: 'Windows', pattern: 'SoftwareDistribution\\DeliveryOptimization', requiresAdmin: true, safety: 'ReviewOnly' });
  const noAdmin = await assess(adminRule, { folders: FOLDERS, now: NOW, fsx: fakeFs({}), isAdmin: false });
  assert.equal(noAdmin.status, 'blocked');
  assert.ok(noAdmin.reasons.some(x => x.includes('管理员')));
});

test('评估：ReviewOnly 规则即使有内容也只到 review', async () => {
  const cache = 'c:/users/u/appdata/local/pnpm-store';
  const tree = { [cache]: { [cache + '/x']: stats({ size: 10, mtimeMs: NOW }) } };
  const r = await assess(F({ id: 'pnpm-store', root: 'LocalAppData', pattern: 'pnpm-store', safety: 'ReviewOnly' }),
    { folders: FOLDERS, now: NOW, fsx: fakeFs(tree), isAdmin: true });
  assert.equal(r.status, 'review', JSON.stringify(r));
});

test('评估：keepDirectories 保留低完整性子目录', async () => {
  const t = 'c:/users/u/appdata/local/temp';
  const tree = {
    [t]: { [t + '/Low']: stats({ dir: true }), [t + '/a.bin']: stats({ size: 700, mtimeMs: NOW - 9 * 86400000 }) },
    [t + '/Low']: { [t + '/Low/secret.bin']: stats({ size: 99999, mtimeMs: NOW - 9 * 86400000 }) },
  };
  const r = await assess(F({ id: 'user-temp', root: 'UserTemp', minAgeDays: 7, keepDirectories: ['Low'] }),
    { folders: FOLDERS, now: NOW, fsx: fakeFs(tree), isAdmin: true });
  assert.equal(r.status, 'ready', JSON.stringify(r));
  assert.equal(r.bytes, 700, JSON.stringify(r));   // Low 子树 99999 必须被保留、不计入
});

test('评估：单段通配展开多个匹配目录', async () => {
  const base = 'c:/users/u/appdata/local/jetbrains';
  const tree = {
    [base]: { [base + '/IntelliJ2026.1']: stats({ dir: true }), [base + '/GoLand2026.1']: stats({ dir: true }) },
    [base + '/IntelliJ2026.1']: { [base + '/IntelliJ2026.1/log']: stats({ dir: true }) },
    [base + '/IntelliJ2026.1/log']: { [base + '/IntelliJ2026.1/log/a.log']: stats({ size: 123, mtimeMs: NOW - 8 * 86400000 }) },
  };
  const r = await assess(F({ id: 'jetbrains-log', root: 'LocalAppData', pattern: 'JetBrains\\*\\log', filePatterns: ['*.log'], minAgeDays: 7 }),
    { folders: FOLDERS, now: NOW, fsx: fakeFs(tree), isAdmin: true });
  assert.equal(r.status, 'ready');
  assert.equal(r.bytes, 123);
  assert.equal(r.candidates.length, 1);
});

test('目录可被评估层枚举（回归：不抛异常）', async () => {
  const rows = await require('../src/rules/assess').assessAll(RULES, {
    folders: FOLDERS, now: NOW, isAdmin: false, processNames: [],
    fsx: fakeFs({}),
  });
  assert.equal(rows.length, RULES.length);
  assert.ok(rows.every(r => ['ready', 'review', 'blocked', 'empty', 'unknown'].includes(r.status)), JSON.stringify(rows.map(r => [r.id, r.status])));
});

test('评估：根目录读不到（EACCES）是未知，不是确认空', async () => {
  const fsx = {
    lstat: async () => { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; },
    readdir: async () => { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; },
  };
  const r = await assess(F({ id: 'user-temp', root: 'UserTemp', pattern: null, minAgeDays: 7 }), { folders: FOLDERS, now: NOW, fsx, isAdmin: true });
  assert.equal(r.status, 'unknown', JSON.stringify(r));
  assert.equal(r.bytes, 0);
  assert.equal(r.lowerBound, true);
  assert.ok(r.reasons.some(x => /下界/.test(x)));
});
