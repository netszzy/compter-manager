'use strict';
// 删除/改名前置守卫（语义取自 Mole 0.14.0 的 Mole.Core.Safety.PathGuard 静态逆向，见 E:\cc\Mole）。
// 原则与既有 guard.js 一致：拿不准就拒绝；但这里的判定是纯函数，不碰磁盘、不提权。
// code 保留被观测到的英文字面量以便回溯，reason 是给人看的中文。

const U = require('../util');

const REASONS = {
  unsupported_path_form: '路径形态无法解析或不在该盘符根下',
  user_profile_outside_users_root: '用户目录不在用户根目录下',
  protected_system_store: '命中受保护的系统存储目录',
  packaged_app_data: '这是 UWP/MSIX 包自己的数据目录',
  outside_cache_roots: '不在四个缓存根之内',
  not_a_top_level_entry: '不是回收站顶层条目',
  not_a_recycle_bin_entry: '不是 $R/$I 回收站配对条目',
  outside_recycle_bin_roots: '不在任何卷的 $Recycle.Bin\\<SID> 之下',
  not_an_administrators_clean_folder: '不在管理员清理容器白名单内',
  outside_administrators_clean_folders: '不在管理员清理目录白名单内',
  no_usable_documents_folder: '拿不到可用的"文档"目录',
  documents_outside_user_profile: '"文档"目录被重定向到用户目录之外',
  outside_documents: '不在"文档"目录之内',
  not_a_known_personal_folder: '不是已知的个人目录',
  windows_folder: '目标是 Windows 目录本身或其根级系统目录',
  outside_leftover_roots: '不在遗留物可清理的根之内',
  only_shortcut_on_desktop: '桌面只允许删除直接放在桌面上的 .lnk 快捷方式',
  shared_folder: '公共/共享目录不作为遗留物删除',
  start_menu_entry: '开始菜单程序项目录不删',
  not_a_package_family: '不是合法的包家族名',
  not_this_packages_data: '不是该包自己的数据目录',
  not_a_scoop_root: '不是 scoop 根目录',
  not_a_scoop_app: '不在 scoop 的 apps 之下',
  outside_scoops_apps: '不在 scoop 的 apps 目录内',
  app_own_folder: '这是应用自己的安装目录',
  not_an_app_scoop_may_clean: '不是 scoop 可以代清的应用目录',
  outside_scoops_download_cache: '不在 scoop 下载缓存内',
  not_this_apps_persisted_data: '不是该应用声明的 persist 数据',
  the_version_in_use: '这是 scoop 正在使用的 current 版本目录',
  outside_stems_shader_caches: '不在 Steam 的 shadercache 之下',
  not_a_games_shader_cache: '不是某个游戏的 shader 缓存目录',
  not_an_external_cache: '外部缓存种类未通过判定',
  not_this_users_registry: '注册表坐标不属于当前用户视图',
  not_a_protocol_key: '不是协议键（协议名\\shell\\open 形态）',
  not_a_scheme_name: '协议名形态不合法',
  shared_scheme: '系统共享协议名，禁止删除',
  not_a_classes_key: '不在 SOFTWARE\\Classes 之下',
  not_a_classes_registration: '不是可归属的 Classes 注册项',
  shared_container: '命中共享容器键',
  not_an_open_with_entry: '不是 Open with 类注册项',
  not_a_class_id: '不是合法 CLSID',
  not_a_native_host_key: '不是 NativeMessagingHosts 下的宿主键',
  not_a_host_name: '宿主名形态不合法',
  not_a_view_windows_lists: '注册表视图与 Windows 实际列举不一致',
  outside_the_uninstall_key: '不在 Uninstall 键之下',
  not_one_entry: '不是 Uninstall 下的单个子项',
  redirected: '路径经过 reparse/junction 重定向',
  secret_store: '命中密钥/凭据存储目录',
};

const zh = code => REASONS[code] || code;
const allow = extra => ({ allowed: true, code: null, reason: null, ...extra });
const reject = (code, extra) => ({ allowed: false, code, reason: zh(code), ...extra });

const isAbsoluteDrive = p => /^[A-Za-z]:[\\/]/.test(String(p || ''));
/** 归一化：必须是盘符绝对路径，去掉尾部分隔符；返回 {ok, path}。 */
function normalizePath(p) {
  if (typeof p !== 'string' || !p.trim()) return { ok: false, path: null };
  if (p.includes('\0') || p.includes('..')) return { ok: false, path: null };
  if (!isAbsoluteDrive(p)) return { ok: false, path: null };
  return { ok: true, path: U.norm(p) };
}

/** child 是否严格在 parent 之下（不含相等）。 */
function strictlyUnder(child, parent) {
  const c = normalizePath(child), p = normalizePath(parent);
  if (!c.ok || !p.ok) return false;
  return c.path.length > p.path.length && c.path.startsWith(p.path + '\\');
}
const sameOrUnder = (child, parent) => U.isInside(parent, child);

/** 已知目录（大小写与真实值都取环境，缺失即为 null，判定端不得当作"不存在所以安全"）。
 *  overrides 用于注入被重定向的目录（OneDrive、域策略等），键名与返回值同名。 */
function knownFolders(env = process.env, overrides = {}) {
  const get = n => {
    const k = Object.keys(env).find(x => x.toLowerCase() === n.toLowerCase());
    return k && env[k] ? U.norm(env[k]) : null;
  };
  const home = get('userprofile') || (require('os').homedir ? U.norm(require('os').homedir()) : null);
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
  for (const [k, v] of Object.entries(overrides || {})) if (v) base[k] = U.norm(v);
  return base;
}
const nf = f => { const o = {}; for (const [k, v] of Object.entries(f || {})) o[k] = typeof v === 'string' ? U.norm(v) : v; return o; };
const CACHE_ROOTS = f => [f.localAppData, f.roamingAppData, f.localLow, f.userTemp].filter(Boolean);

/** 打包应用 WebView 缓存形态：…\Packages\<pfn>\LocalCache\… 允许按缓存处理。 */
function isPackagedWebViewCache(p, raw) {
  const f = nf(raw);
  if (!f.localAppData) return false;
  const np = U.norm(p);
  return np.startsWith(f.localAppData + '\\packages\\') && np.includes('\\localcache\\');
}

/** 缓存类路径：必须在用户目录内、不在 Packages 下（除 WebView 缓存形态）、且严格位于四根之一。 */
function validateCachePath(p, folders = knownFolders()) {
  folders = nf(folders);
  const n = normalizePath(p);
  if (!n.ok) return reject('unsupported_path_form');
  // 配置自洽性：用户目录本身必须落在用户根之下，否则整套判定不可信（拿不准就拒）。
  if (folders.usersRoot && folders.userProfile && !sameOrUnder(folders.userProfile, folders.usersRoot)) return reject('user_profile_outside_users_root');
  if (folders.localAppData && n.path.startsWith(folders.localAppData + '\\packages\\') && !isPackagedWebViewCache(n.path, folders)) {
    return reject('packaged_app_data');
  }
  const inRoot = CACHE_ROOTS(folders).some(r => strictlyUnder(n.path, r) || n.path === r);
  if (!inRoot) return reject('outside_cache_roots');
  if (!folders.userProfile || !sameOrUnder(n.path, folders.userProfile)) return reject('outside_cache_roots');
  // U.norm 已折叠重复分隔符并去掉尾分隔符，所以每条都写成"名字 + (\\|$)"；
  // 之前 `windows\logs\` 带尾分隔符使整条分支永不可达，Logs 目录树形同没有保护。
  if (/\\(microsoft\\windows\\defender|system32|syswow64|windows\\servicing|windows\\logs|microsoft\\windows\\edp)(\\|$)/.test(n.path)) return reject('protected_system_store');
  return allow({ path: n.path });
}

/** 缓存"容器"（整目录处置）比单文件多一道限制：用户临时目录本身不可当容器删。 */
function validateCacheContainer(p, folders = knownFolders()) {
  folders = nf(folders);
  const base = validateCachePath(p, folders);
  if (!base.allowed) return base;
  if (folders.userTemp && base.path === folders.userTemp) return reject('outside_cache_roots');
  return base;
}

/** 回收站条目：只接受 $R/$I 顶层配对，且必须严格在某卷的 $Recycle.Bin\<SID> 下。 */
function validateRecycleEntry(p, { sidPattern = /^s-1-/i } = {}) {
  const n = normalizePath(p);
  if (!n.ok) return reject('unsupported_path_form');
  const parts = n.path.split('\\');
  const bin = parts.lastIndexOf('$recycle.bin');
  if (bin < 0) return reject('outside_recycle_bin_roots');
  const sid = parts[bin + 1];
  if (!sid || !sidPattern.test(sid)) return reject('outside_recycle_bin_roots');
  const tail = parts[bin + 2] || '';
  if (!/^(\$r|\$i)/i.test(tail)) return reject('not_a_recycle_bin_entry');
  if (parts.length !== bin + 3) return reject('not_a_top_level_entry');
  return allow({ path: n.path, volumeRoot: parts.slice(0, bin).join('\\'), sid });
}

/** 管理员清理：必须命中显式白名单（空数组 = 一律拒绝，非"没有例外"）。 */
function validateAdminPath(p, allowList = []) {
  const n = normalizePath(p);
  if (!n.ok) return reject('unsupported_path_form');
  const list = allowList.map(x => U.norm(x));
  if (!list.some(r => n.path === r)) return reject("not_an_administrators_clean_folder");
  return allow({ path: n.path });
}
function validateAdminCachePath(p, allowList = []) {
  const n = normalizePath(p);
  if (!n.ok) return reject('unsupported_path_form');
  const list = allowList.map(x => U.norm(x));
  if (!list.some(r => strictlyUnder(n.path, r))) return reject("outside_administrators_clean_folders");
  return allow({ path: n.path });
}

/** 个人目录遗留物：拒绝"文档"被重定向到用户目录外的形态。 */
function validatePersonalLeftover(p, folders = knownFolders()) {
  folders = nf(folders);
  const n = normalizePath(p);
  if (!n.ok) return reject('unsupported_path_form');
  if (!folders.documents) return reject('no_usable_documents_folder');
  if (folders.usersRoot && !sameOrUnder(folders.userProfile, folders.usersRoot)) return reject('user_profile_outside_users_root');
  if (folders.userProfile && !sameOrUnder(folders.documents, folders.userProfile)) return reject('documents_outside_user_profile');
  if (!strictlyUnder(n.path, folders.documents)) return reject('outside_documents');
  return allow({ path: n.path });
}

/** 通用遗留物总闸：拒绝系统根、公共目录、开始菜单，桌面只允许直接放着的 .lnk。 */
function validateLeftover(p, folders = knownFolders(), { desktop = null } = {}) {
  folders = nf(folders);
  const n = normalizePath(p);
  if (!n.ok) return reject('unsupported_path_form');
  const sysRoots = [folders.windows, folders.programFiles, folders.programFilesX86, folders.programData].filter(Boolean);
  if (sysRoots.some(r => n.path === r || n.path === require('path').resolve(r).toLowerCase())) return reject('windows_folder');
  if (folders.publicDesktop && sameOrUnder(n.path, folders.publicDesktop)) return reject('shared_folder');
  if (folders.commonStartMenuPrograms && strictlyUnder(n.path, folders.commonStartMenuPrograms)) return reject('start_menu_entry');
  if (desktop) {
    const dn = U.norm(desktop);
    if (sameOrUnder(n.path, dn)) {
      const rel = n.path.slice(dn.length + 1);
      if (rel.includes('\\') || !rel.endsWith('.lnk')) return reject('only_shortcut_on_desktop');
    }
  }
  const roots = [folders.roamingAppData, folders.localAppData, folders.localLow, folders.userProfile].filter(Boolean);
  if (!roots.some(r => strictlyUnder(n.path, r))) return reject('outside_leftover_roots');
  return allow({ path: n.path });
}

/** MSIX 包数据：Packages 下一级必须是合法包家族，且只能动自己那一家。 */
function validatePackageData(p, { familyName, folders = knownFolders() } = {}) {
  folders = nf(folders);
  const n = normalizePath(p);
  if (!n.ok) return reject('unsupported_path_form');
  if (!folders.localAppData) return reject('outside_cache_roots');
  const pkgRoot = folders.localAppData + '\\packages\\';
  if (!n.path.startsWith(pkgRoot)) return reject('not_a_package_family');
  const fam = n.path.slice(pkgRoot.length).split('\\')[0];
    if (!/^[A-Za-z0-9._-]+_[A-Za-z0-9._-]+(_[A-Za-z0-9._-]{2,})?$/.test(fam)) return reject('not_a_package_family');
  if (familyName && U.norm(familyName) !== fam) return reject('not_this_packages_data');
  return allow({ path: n.path, familyName: fam });
}

const scoopRootOf = p => {
  const m = U.norm(p).match(/^(.*\\scoop)\\(?:apps|portable|persist|cache)/);
  return m ? m[1] : null;
};
function validateScoopCache(p, { scoopRoot } = {}) {
  const n = normalizePath(p);
  if (!n.ok) return reject('unsupported_path_form');
  const root = scoopRoot ? U.norm(scoopRoot) : scoopRootOf(n.path);
  if (!root) return reject('not_a_scoop_root');
  if (!strictlyUnder(n.path, root + '\\cache')) return reject('outside_scoops_download_cache');
  return allow({ path: n.path, scoopRoot: root });
}
/** 关键护栏：scoop 正在使用的 current 版本目录永不删。 */
function validateScoopOldVersion(p, { scoopRoot, keepCurrent = true } = {}) {
  const n = normalizePath(p);
  if (!n.ok) return reject('unsupported_path_form');
  const root = scoopRoot ? U.norm(scoopRoot) : scoopRootOf(n.path);
  if (!root) return reject('not_a_scoop_root');
  if (!strictlyUnder(n.path, root + '\\apps')) return reject('outside_scoops_apps');
  const rel = n.path.slice((root + '\\apps\\').length).split('\\');
  if (rel.length < 2) return reject('app_own_folder');
  if (keepCurrent && rel[1] === 'current') return reject('the_version_in_use');
  return allow({ path: n.path, app: rel[0], version: rel[1] });
}
function validateScoopPersist(p, { scoopRoot, app } = {}) {
  const n = normalizePath(p);
  if (!n.ok) return reject('unsupported_path_form');
  const root = scoopRoot ? U.norm(scoopRoot) : scoopRootOf(n.path);
  if (!root) return reject('not_a_scoop_root');
  if (!strictlyUnder(n.path, root + '\\apps')) return reject('not_a_scoop_app');
  if (!n.path.includes('\\persist\\')) return reject("not_this_apps_persisted_data");
  if (app && U.norm(n.path).indexOf('\\' + U.norm(app) + '\\') < 0) return reject("not_this_apps_persisted_data");
  return allow({ path: n.path });
}
function validateSteamShaderCache(p, folders = knownFolders()) {
  folders = nf(folders);
  const n = normalizePath(p);
  if (!n.ok) return reject('unsupported_path_form');
  if (folders.windows && sameOrUnder(n.path, folders.windows)) return reject('windows_folder');
  const idx = n.path.indexOf('\\steamapps\\shadercache\\');
  if (idx < 0) return reject("outside_stems_shader_caches");
  const rest = n.path.slice(idx + '\\steamapps\\shadercache\\'.length);
  if (!rest || rest.includes('\\') === false && !rest) return reject("not_a_games_shader_cache");
  if (!rest.split('\\')[0]) return reject("not_a_games_shader_cache");
  return allow({ path: n.path, game: rest.split('\\')[0] });
}
function validateExternalCache(p, kind, opts = {}) {
  if (kind === 'ScoopCache') return validateScoopCache(p, opts);
  if (kind === 'ScoopOldVersion') return validateScoopOldVersion(p, opts);
  if (kind === 'SteamShaderCache') return validateSteamShaderCache(p, opts.folders || knownFolders());
  return reject('not_an_external_cache');
}

/** 注册表坐标（hive 数字沿用被观测编码：0=HKLM，1=HKCU；view 0=64 位，1=32 位）。 */
const UNINSTALL_PATH = 'software\\microsoft\\windows\\currentversion\\uninstall';
function registryGuardBase({ hive, view }, folders) {
  if (hive !== 0 && hive !== 1) return reject('not_this_users_registry');
  if (view !== 0 && view !== 1) return reject('not_a_view_windows_lists');
  return allow({ hive, view });
}
function validateUninstallEntry({ hive, view, path: keyPath }) {
  const base = registryGuardBase({ hive, view });
  if (!base.allowed) return base;
  const kp = String(keyPath || '').toLowerCase().replace(/^[\\/]+/, '');
  if (!kp.startsWith(UNINSTALL_PATH + '\\')) return reject('outside_the_uninstall_key');
  const rel = kp.slice(UNINSTALL_PATH.length + 1);
  if (!rel || rel.includes('\\')) return reject('not_one_entry');
  return allow({ path: kp, entry: rel });
}
const SHARED_SCHEMES = ['ms-', 'microsoft', 'windows', 'search-'];
function validateProtocolKey({ hive, view, path: keyPath }) {
  const base = registryGuardBase({ hive, view });
  if (!base.allowed) return base;
  const kp = String(keyPath || '').toLowerCase().replace(/^[\\/]+/, '');
  if (!kp.startsWith('software\\classes\\')) return reject('not_a_classes_key');
  const rel = kp.slice('software\\classes\\'.length);
  const scheme = rel.split('\\')[0];
  if (!scheme) return reject('not_a_protocol_key');
  if (SHARED_SCHEMES.some(s => scheme.startsWith(s))) return reject('shared_scheme');
  if (!/^[a-z][a-z0-9+.-]*$/i.test(scheme)) return reject('not_a_scheme_name');
  if (!/\\shell\\open(\\|$)/.test('\\' + rel)) return reject('not_a_protocol_key');
  return allow({ path: kp, scheme });
}
function validateClassesRegistration({ hive, view, path: keyPath }) {
  const base = registryGuardBase({ hive, view });
  if (!base.allowed) return base;
  const kp = String(keyPath || '').toLowerCase().replace(/^[\\/]+/, '');
  if (!kp.startsWith('software\\classes\\')) return reject('not_a_classes_key');
  const rel = kp.slice('software\\classes\\'.length);
  const first = rel.split('\\')[0];
  if (!first) return reject('not_a_classes_registration');
  if (first === 'applications' || first === 'clsid' || first === 'directory' || first === '*') return reject('shared_container');
  if (first === '.exe') return reject('not_an_open_with_entry');
  if (/^\{[0-9a-f-]{36}\}$/.test(first)) return reject('not_a_class_id');
  if (!/\\shell\\/.test('\\' + rel)) return reject('not_a_classes_registration');
  return allow({ path: kp, progId: first });
}
function validateNativeHostKey({ hive, view, path: keyPath }) {
  const base = registryGuardBase({ hive, view });
  if (!base.allowed) return base;
  const kp = String(keyPath || '').toLowerCase().replace(/^[\\/]+/, '');
  // 避免正则转义歧义：直接按分隔符定位宿主键段（NativeMessagingHosts 下只能再有一级）。
  if (!kp.startsWith('software\\')) return reject('not_a_native_host_key');
  const marker = 'nativemessaginghosts\\';
  const at = kp.toLowerCase().indexOf(marker);
  if (at < 0) return reject('not_a_native_host_key');
  const host = kp.slice(at + marker.length);
  if (!host || host.includes('\\')) return reject('not_a_native_host_key');
  if (!/^[a-z0-9_.-]+$/i.test(host)) return reject('not_a_host_name');
  return allow({ path: kp, host });
}

/** 密钥/凭据存储：命中即拒（清单可在 config 覆盖）。
 *  标记分两类：带分隔符的按子串命中；末段名单列一份，否则 `…\.aws\credentials`
 *  这种"受保护名正好是最后一段"的路径会躲过 `\credentials\` 的尾分隔符要求。 */
const SECRET_MARKERS = ['\\keys\\', '\\credentials\\', '\\tokenstore\\', '\\session token', '.keychain', '\\crypto\\keys'];
const SECRET_SEGMENTS = ['keys', 'credentials', 'credential', 'tokenstore', 'secrets', 'secret',
  '.aws', '.ssh', '.gnupg', '.azure', '.kube', 'logins.json', 'signons.sqlite', 'key3.db', 'key4.db', 'cookies.sqlite'];
function isSecretStore(p, extra = []) {
  const np = U.norm(p);
  const marks = SECRET_MARKERS.concat(extra.map(x => U.norm(x)));
  if (marks.some(m => np.includes(m) || np.endsWith(m))) return true;
  const segs = np.split(/[\\/]+/).filter(Boolean);
  return segs.some(s => SECRET_SEGMENTS.includes(s));
}

const DISPATCH = {
  cache: (p, o) => validateCachePath(p, o.folders || knownFolders()),
  cacheContainer: (p, o) => validateCacheContainer(p, o.folders || knownFolders()),
  recycle: (p, o) => validateRecycleEntry(p, o),
  admin: (p, o) => validateAdminPath(p, o.allowList || []),
  adminCache: (p, o) => validateAdminCachePath(p, o.allowList || []),
  personal: (p, o) => validatePersonalLeftover(p, o.folders || knownFolders()),
  leftover: (p, o) => validateLeftover(p, o.folders || knownFolders(), o),
  package: (p, o) => validatePackageData(p, o),
  external: (p, o) => validateExternalCache(p, o.kind, { ...(o.opts || {}), folders: o.folders }),
  registryUninstall: (p, o) => validateUninstallEntry(o),
  registryProtocol: (p, o) => validateProtocolKey(o),
  registryClasses: (p, o) => validateClassesRegistration(o),
  registryNativeHost: (p, o) => validateNativeHostKey(o),
};

/** 统一入口：kind + 目标 + 选项 → {allowed, code, reason}。未知 kind 一律拒绝（默认拒绝）。 */
function assessDeletion(kind, target, opts = {}) {
  const fn = DISPATCH[kind];
  if (!fn) return { allowed: false, code: 'unknown_kind', reason: `未知守卫种类：${kind}` };
  const v = fn(target, opts);
  if (v.allowed && isSecretStore(target, opts.secretMarkers)) {
    return { ...reject('secret_store'), kind };
  }
  return v.allowed ? { ...v, kind } : { ...v, kind, target };
}

module.exports = {
  REASONS, normalizePath, strictlyUnder, sameOrUnder, knownFolders, CACHE_ROOTS,
  isPackagedWebViewCache, validateCachePath, validateCacheContainer, validateRecycleEntry,
  validateAdminPath, validateAdminCachePath, validatePersonalLeftover, validateLeftover,
  validatePackageData, validateScoopCache, validateScoopOldVersion, validateScoopPersist,
  validateSteamShaderCache, validateExternalCache, validateUninstallEntry, validateProtocolKey,
  validateClassesRegistration, validateNativeHostKey, isSecretStore, assessDeletion,
};
