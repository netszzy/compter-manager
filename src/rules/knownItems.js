'use strict';
// 已知大资产分类器：逆向自 Mole.Core.Analyze.AnalyzeKnownItems（Mole 0.14.0）。
// 本层只回答"这是什么"，不回答"能不能清"：可清性归属仍是 spaceTargets/tier 与 assessDeletion，
// 这里不参与任何放行或否决，避免与既有归类形成双头判定。

const U = require('../core/paths');

const KIND = {
  WslDisk: 0,
  DockerDisk: 1,
  PhoneBackup: 2,
  AiModels: 3,
  HibernationFile: 4,
  PagingFile: 5,
  WindowsOld: 6,
  VirtualBoxVm: 7,
  HyperVDisk: 8,
};

// 标签只描述身份；marker 用来判断"这条说明是否已经讲过同一件事"，避免重复缀语。
const INFO = {
  [KIND.WslDisk]: { label: 'WSL 发行版数据', marker: 'WSL' },
  [KIND.DockerDisk]: { label: 'Docker WSL 磁盘', marker: 'Docker' },
  [KIND.PhoneBackup]: { label: '手机备份', marker: '备份' },
  [KIND.AiModels]: { label: '本地 AI 模型权重', marker: '模型' },
  [KIND.HibernationFile]: { label: '休眠文件', marker: '休眠' },
  [KIND.PagingFile]: { label: '分页文件', marker: '分页' },
  [KIND.WindowsOld]: { label: '系统升级备份 Windows.old', marker: 'Windows.old' },
  [KIND.VirtualBoxVm]: { label: 'VirtualBox 虚拟机', marker: '虚拟机' },
  [KIND.HyperVDisk]: { label: 'Hyper-V 虚拟硬盘', marker: 'Hyper-V' },
};

const SYSTEM_PAGE_FILES = new Set(['hiberfil.sys', 'pagefile.sys', 'swapfile.sys']);
const VIRTUAL_DISK_EXTS = new Set(['.vhdx', '.avhdx', '.vhd', '.vdi']);

const lower = s => (typeof s === 'string' ? s.toLowerCase() : null);
const baseOf = p => p.slice(p.lastIndexOf('\\') + 1);
const parentOf = p => p.slice(0, p.lastIndexOf('\\'));
const extOf = p => { const b = baseOf(p); const i = b.lastIndexOf('.'); return i > 0 ? b.slice(i).toLowerCase() : ''; };
const rootOf = p => { const m = /^([a-z]:\\)/i.exec(p); return m ? m[1].toLowerCase() : null; };
const underAny = (p, list) => list.some(x => x && (p === x || p.startsWith(x + '\\')));
/** 按"路径段"匹配连续片段：子串匹配会把 `…\docker\wsl-archive\` 也说成 Docker 的 WSL 数据区。 */
function hasSegments(p, segs) {
  const parts = String(p).split('\\');
  return parts.some((s, i) => s === segs[0] && segs.every((x, j) => parts[i + j] === x));
}
/** 同一处数据的两种说法：p 就是它/在它下面，或它就在 p 下不超过两层（容器）。
 *  层数限制是为了不把 C:\Users 这种高层目录也说成 WSL 数据。 */
function sameOrNear(p, r, maxDepth = 2) {
  if (!r) return false;
  if (p === r || p.startsWith(r + '\\')) return true;
  if (!r.startsWith(p + '\\')) return false;
  return r.slice(p.length + 1).split('\\').length <= maxDepth;
}

/** 分类所需的目录上下文：目录取 pathguard.knownFolders（缺失即 null，不猜），可用 extra 注入登记表实测值。 */
function context(env = process.env, extra = {}) {
  const f = require('./knownFolders').knownFolders(env);
  const pub = extra.public || (f.publicDesktop ? f.publicDesktop.replace(/\\desktop$/, '') : null);
  const ctx = {
    userHome: f.userProfile,
    roamingAppData: f.roamingAppData,
    localAppData: f.localAppData,
    phoneBackup: [
      f.roamingAppData ? f.roamingAppData + '\\apple computer\\mobilesync\\backup' : null,
      f.userProfile ? f.userProfile + '\\apple\\mobilesync\\backup' : null,
    ].filter(Boolean),
    aiModels: [
      f.userProfile ? f.userProfile + '\\.ollama\\models' : null,
      f.userProfile ? f.userProfile + '\\.lmstudio\\models' : null,
      f.userProfile ? f.userProfile + '\\.cache\\lm-studio\\models' : null,
      f.userProfile ? f.userProfile + '\\.cache\\huggingface' : null,
    ].filter(Boolean),
    hyperV: [
      pub ? pub + '\\documents\\hyper-v\\virtual hard disks' : null,
      f.programData ? f.programData + '\\microsoft\\windows\\virtual hard disks' : null,
    ].filter(Boolean),
    dockerWsl: f.localAppData ? [f.localAppData + '\\docker\\wsl'] : [],
    // 商店版发行版的默认落点，加上注册表登记的发行版数据目录（由调用方注入）。
    wslDataPaths: [f.localAppData ? f.localAppData + '\\wsl' : null].filter(Boolean),
  };
  for (const k of ['phoneBackup', 'aiModels', 'hyperV', 'dockerWsl', 'wslDataPaths']) {
    if (Array.isArray(extra[k])) ctx[k] = [...ctx[k], ...extra[k].map(U.norm).filter(Boolean)];
  }
  for (const k of ['userHome', 'roamingAppData', 'localAppData']) if (extra[k]) ctx[k] = U.norm(extra[k]);
  return ctx;
}

/**
 * 判定单个路径属于哪一类已知大资产。
 * isDirectory 传 null（形态未知）时，只走与形态无关或"名字本身就是该类文件"的分支：
 * 未知一律不猜成目录或文件，宁可返回未识别。
 */
function classify(target, opts = {}) {
  const ctx = opts.context || context();
  const isDir = opts.isDirectory === true || opts.isDirectory === false ? opts.isDirectory : null;
  const entries = (Array.isArray(opts.dirEntries) ? opts.dirEntries : []).map(lower).filter(Boolean);
  if (typeof target !== 'string' || !target) return { kind: null, label: null };
  const p = U.norm(target);
  const name = baseOf(p);
  const fileBranch = isDir !== true;
  const dirBranch = isDir !== false;

  // 1. 驱动器根的系统级大文件与升级目录（顺序与厂商实现一致）
  const parent = parentOf(p);
  if (rootOf(p) && U.norm(parent) === rootOf(p).replace(/\\$/, '')) {
    if (fileBranch && SYSTEM_PAGE_FILES.has(name)) {
      return info(name === 'hiberfil.sys' ? KIND.HibernationFile : KIND.PagingFile);
    }
    if (dirBranch && name === 'windows.old') return info(KIND.WindowsOld);
  }

  // 2. 容器与发行版磁盘：先看 Docker 的 WSL 数据区，再看 WSL 默认的 ext4.vhdx
  if (fileBranch && VIRTUAL_DISK_EXTS.has(extOf(p))) {
    if (underAny(parent, ctx.dockerWsl) || hasSegments(p, ['docker', 'wsl'])) return info(KIND.DockerDisk);
    if (name === 'ext4.vhdx') return info(KIND.WslDisk);
  }
  // 本工程的补充：WSL 数据既可能是登记的发行版目录本身，也可能是装它们的容器目录。
  if (ctx.wslDataPaths.some(r => sameOrNear(p, r))) return info(KIND.WslDisk);

  // 3. Hyper-V 虚拟硬盘目录下的任何虚拟磁盘文件
  if (fileBranch && VIRTUAL_DISK_EXTS.has(extOf(p)) && underAny(parent, ctx.hyperV)) return info(KIND.HyperVDisk);

  // 4. VirtualBox 虚拟机目录：必须有子项清单且其中含 .vbox，缺清单时不判定
  if (dirBranch && p.includes('virtualbox vms') && entries.some(e => e.endsWith('.vbox'))) return info(KIND.VirtualBoxVm);

  // 5. 手机备份、6. 本地模型权重：按目录前缀，与叶子形态无关
  if (underAny(p, ctx.phoneBackup)) return info(KIND.PhoneBackup);
  if (underAny(p, ctx.aiModels)) return info(KIND.AiModels);

  return { kind: null, label: null };
}

const info = k => ({ kind: k, label: INFO[k].label, marker: INFO[k].marker });

/** 只要标签：给"这条路径是什么"提供一个词，未识别时返回 null。 */
function labelOf(target, ctx = context(), opts = {}) {
  return classify(target, Object.assign({ context: ctx }, opts)).label;
}

/** 把标签并入既有说明：同一件事已经讲过就不再重复缀语。 */
function noteWith(note, known) {
  const text = String(note || '');
  if (!known || !known.label) return text;
  if (text.includes(known.marker) || text.includes(known.label)) return text;
  return text ? `${text}；识别为${known.label}` : `识别为${known.label}`;
}

module.exports = { KIND, INFO, context, classify, labelOf, noteWith };
