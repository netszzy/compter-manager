'use strict';
// 报告层测试：九节结构、关键数字与路径、按工具实测切换第七节、缺失区块不抛异常、交接说明各段。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const U = require('../src/util');
const A = require('../src/analysis');
const R = require('../src/report');

const sample = () => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'scan.sample.json'), 'utf8'));
const config = U.loadConfig();
const EM_DASH = '\u2014';

function chapter(md, i) {
  const start = md.indexOf(`## ${R.CHAPTERS[i]}`);
  const next = i + 1 < R.CHAPTERS.length ? md.indexOf(`## ${R.CHAPTERS[i + 1]}`) : md.length;
  return md.slice(start, next);
}

test('报告包含九个章节且顺序与源报告一致', () => {
  const md = R.renderMarkdown(sample(), config);
  assert.equal(R.CHAPTERS.length, 9);
  let last = -1;
  for (const t of R.CHAPTERS) {
    const i = md.indexOf(`## ${t}`);
    assert.ok(i > last, `章节缺失或乱序：${t}`);
    last = i;
  }
  for (const t of ['一、结论先看', '二、系统、磁盘与运行环境', '三、Agent 安装与实际入口', '四、进程、父子关系与启动项', '五、项目、Git 与 Worktree',
    '六、缓存、日志及可释放空间', '七、图形化管理方案', '八、风险排序、清理等级与回滚', '九、证据与未验证范围']) {
    assert.ok(md.includes(`## ${t}`), t);
  }
  assert.ok(!md.includes(EM_DASH), '不得出现 em dash');
  assert.ok(!md.includes('本节生成出错'));
});

test('关键数字（GiB/MiB 两位小数、千分位）与路径都出现在报告里', () => {
  const md = R.renderMarkdown(sample(), config);
  for (const s of ['44.85 GiB', '20.02 GiB', '64.87 GiB', '17.52 GiB', '2.51 GiB', '22.66 MiB', '16.91 GiB', '26.20 GiB',
    '1,351.45', '1,443.07', '258.68', '26300.9711', '2,415.70', '至少 9.62 GiB', '至少 8.74 GiB',
    '74 个独立工作副本', '44 个有改动或未跟踪条目', '明细中 10 个有已跟踪改动', '另有 34 个只在汇总里', '0.162.0-alpha.17.2']) {
    assert.ok(md.includes(s), `缺少 ${s}`);
  }
  for (const p of ['E:\\codex\\vpn-wt-mode-heal', 'C:\\Users\\netsz\\.codex\\worktrees\\vpn-review-hardening\\vpn', 'E:\\知识库',
    'C:\\Users\\netsz\\AppData\\Local\\pnpm\\bin\\gemini.cmd', 'E:\\zcode\\pic\\lap-src\\src-tauri\\target', 'E:\\cc\\bin\\procexp64.exe',
    'C:\\Users\\netsz\\AppData\\Local\\npm-cache\\_cacache']) {
    assert.ok(md.includes('`' + p), `路径应以行内代码出现：${p}`);
  }
  assert.match(chapter(md, 1), /\*\*E: 与 F: 是同一块 WD 4TB HDD 的 2 个分区。\*\*/);
  assert.match(chapter(md, 1), /D\/K 同理/);
  assert.match(chapter(md, 5), /Windows Temp \| `C:\\Windows\\Temp` \| 未知/);
  assert.match(chapter(md, 3), /Clash Verge\.lnk`，任务管理器中已禁用/);
  assert.match(chapter(md, 3), /GameViewer`，任务管理器中启用/);
  assert.match(chapter(md, 3), /非 Microsoft 计划任务 4 个：未禁用 2 个，已禁用 2 个/);
  assert.match(chapter(md, 3), /计划任务 `ClaudeQuotaWidget`：已禁用/);
  assert.match(chapter(md, 3), /计划任务 `tyj-daily-update`：就绪/);
  assert.doesNotMatch(chapter(md, 3), /计划任务 `ClaudeQuotaWidget`：Disabled/);
  // 结论首句加粗后要留空格，标准 Markdown 才能闭合
  for (const line of chapter(md, 0).split('\n').filter(l => /^\d\. /.test(l))) assert.match(line, /^\d\. \*\*[^*]+\*\*( |$)/, line);
});

test('第七节按管理工具实测情况生成不同步骤', () => {
  const s = sample();
  const md = R.renderMarkdown(s, config);
  const ch7 = chapter(md, 6);
  assert.match(ch7, /WizTree：适合补充，但尚未发现已安装/);
  assert.match(ch7, /批准安装后：从官方入口取得/);
  assert.match(ch7, /Process Explorer：已安装，适合诊断/);
  assert.match(ch7, /E:\\cc\\bin\\procexp64\.exe/);
  assert.match(ch7, /http:\/\/127\.0\.0\.1:18080\//);
  assert.match(ch7, /本机未安装，不必立即安装/);
  assert.ok(ch7.includes(config.managementTools.find(t => t.id === 'pane').release));

  const t = sample();
  const tools = t.sections.agents.data.managementTools;
  Object.assign(tools.find(x => x.id === 'wiztree'), { installed: true, path: 'C:\\Program Files\\WizTree\\WizTree64.exe', version: '4.25' });
  Object.assign(tools.find(x => x.id === 'procexp'), { installed: false, path: null, version: null });
  const md2 = R.renderMarkdown(t, config);
  const ch7b = chapter(md2, 6);
  assert.match(ch7b, /WizTree：已安装，用于可视化盘点/);
  assert.match(ch7b, /批准后：从微软 Sysinternals 官方页面取得/);
  // 建议同步切换动作
  assert.match(chapter(md2, 7), /打开 WizTree/);
  assert.match(chapter(md2, 7), /安装 Process Explorer/);
});

test('Git status 失败的仓库在报告里单列未知，不显示为干净', () => {
  const s = sample();
  const g = s.sections.git.data;
  g.repos = (g.repos || []).map(r => ({ ...r, dirty: false }));
  g.repos.push({ path: 'E:\\unknown-repo', dirty: null, isLinkedWorktree: false });
  g.summary = { ...g.summary, total: g.repos.length, dirty: 0, clean: g.repos.length - 1 };
  const md = R.renderMarkdown(s, config);
  assert.match(chapter(md, 4), /1 个状态未知（git status 失败，既不算干净也不算有改动）/);
  assert.match(chapter(md, 4), /14 个干净/);
});

test('B 级合计把 AI 旧版本计入，第六节括号与总数一致', () => {
  const s = sample();
  s.sections.agents.data.ai = {
    tools: [],
    versions: {
      roots: [{ id: 'codex-app-server', tool: 'Codex', root: 'C:\\Users\\netsz\\.codex\\packages\\app-server-daemon\\releases',
        exists: true, pinVerified: true, current: '0.163.0-x', currentSource: 'current-link',
        oldCount: 2, oldBytes: U.GiB, oldLowerBound: false, oldUnknown: 0, versions: [] }],
      oldCount: 2, oldBytes: U.GiB, oldLowerBound: false, oldUnknown: 0, pinUnknown: [],
    },
    sessions: {
      claude: { files: 0, bytes: 0, staleFiles: 0, staleBytes: 0, retentionDays: 90, truncated: false },
      codex: { files: 0, bytes: 0, staleFiles: 0, staleBytes: 0, retentionDays: 120, complete: true },
    },
  };
  const a = A.analyze(s, config);
  const ai = a.cleanup.tiers[1].items.find(i => i.id === 'ai-old:codex-app-server');
  assert.equal(ai.bytes, U.GiB);
  const md = R.renderMarkdown({ ...s, analysis: a }, config);
  assert.match(chapter(md, 5), /Codex 旧版本（2 个） 1\.00/);
  assert.match(chapter(md, 7), /\*\*B 级：需项目级确认后处理\*\*（计入合计约 21\.02 GiB）/);
});

test('第八节分级来自 analysis.cleanup，第九节列出证据与覆盖限制', () => {
  const s = sample();
  const md = R.renderMarkdown(s, config);
  const ch8 = chapter(md, 7);
  assert.match(ch8, /\*\*A 级：可先申请批准\*\*（计入合计约 44\.85 GiB）/);
  assert.match(ch8, /\*\*B 级：需项目级确认后处理\*\*（计入合计约 20\.02 GiB）/);
  assert.match(ch8, /\*\*C 级：默认不动\*\*/);
  for (const id of ['cache.npm-clean', 'cache.pip-purge', 'build.quarantine', 'codex.quarantine-old']) assert.ok(ch8.includes('`' + id + '`'), id);
  assert.match(ch8, /#### 1\. 入口治理（交接 B，推荐/);
  assert.match(ch8, /#### \d+\. Pane 无敏感数据试点（交接 D/);
  const ch9 = chapter(md, 8);
  assert.match(ch9, /git --no-optional-locks/);
  assert.match(ch9, /退出码 0/);
  for (const l of s.sections.space.limits) assert.ok(ch9.includes(l), l);
});

test('scan.analysis 为空时内部先分析；已有分析时直接使用', () => {
  const s = sample();
  assert.equal(s.analysis, null);
  const md = R.renderMarkdown(s, config);
  assert.match(md, /核心建议：先复用你已经拥有的管理工具/);

  const t = sample();
  t.analysis = A.analyze(t, config);
  t.analysis.headline = '测试用核心建议';
  assert.match(R.renderMarkdown(t, config), /核心建议：测试用核心建议/);
  assert.match(R.renderHandoff(t, config), /入口治理/);

  // 编排器在分析失败时会写入 { error }，这种情况要重新分析而不是崩溃
  const u = sample();
  u.analysis = { error: 'boom' };
  assert.match(R.renderMarkdown(u, config), /核心建议：先复用/);
  // 不传 config 也能渲染（退回读取工具自己的配置）
  assert.doesNotThrow(() => R.renderMarkdown(sample()));
});

test('报告层省略 config 时是纯函数：不读取磁盘配置', () => {
  const U = require('../src/util');
  const original = U.loadConfig;
  U.loadConfig = () => { throw new Error('报告层不应读取配置'); };
  try {
    assert.doesNotThrow(() => R.renderMarkdown(sample()));
    assert.doesNotThrow(() => R.renderSummary(sample()));
    assert.doesNotThrow(() => R.renderHandoff(sample()));
    assert.doesNotThrow(() => R.renderHandoffJson(sample()));
  } finally {
    U.loadConfig = original;
  }
});

test('未知 scan schema 的报告只返回读取错误，不解释未知结构中的指标', () => {
  const s = sample();
  s.loadError = '不支持的 scan schema：9';
  s.analysis = { error: s.loadError };
  const md = R.renderMarkdown(s, config);
  assert.match(md, /不支持的 scan schema：9/);
  assert.doesNotMatch(md, /SAMPLE-PC|核心建议：/);
  assert.match(R.renderHandoff(s, config), /原始 scan\.json 未被修改/);
});

test('缺失或失败的区块写「本次未采集」，不抛异常', () => {
  const s = sample();
  delete s.sections.git;
  s.sections.space = { status: 'error', data: null, evidence: [], limits: [], errors: [{ step: 'collector', message: 'disk gone' }] };
  const md = R.renderMarkdown(s, config);
  assert.match(chapter(md, 4), /本次未采集（区块缺失）/);
  assert.match(chapter(md, 4), /视为必须保留/);
  assert.match(chapter(md, 5), /本次未采集（采集失败：disk gone）/);
  for (const t of R.CHAPTERS) assert.ok(md.includes(`## ${t}`), t);
  assert.ok(!md.includes('本节生成出错'));

  for (const bad of [null, undefined, {}, { sections: {} }]) {
    const m = R.renderMarkdown(bad, config);
    for (const t of R.CHAPTERS) assert.ok(m.includes(`## ${t}`), t);
    const h = R.renderHandoff(bad, config);
    assert.match(h, /【授权边界】/);
    assert.match(h, /本次未采集/);
  }
});

test('AI 数据治理小节与电池行：只读口径、旧版本/未确认版本/会话分开写', () => {
  const s = sample();
  s.sections.agents.data.ai = {
    tools: [{ id: 'codex-home', tool: 'Codex', path: 'C:\\Users\\netsz\\.codex', exists: true, entries: 9, spaceTargetId: 'codex-home', spaceCoverage: 'full' }],
    versions: {
      roots: [
        { id: 'codex-standalone', tool: 'Codex', root: 'C:\\Users\\netsz\\.codex\\packages\\standalone\\releases', exists: true,
          pinVerified: true, current: '0.163.0-x', currentSource: 'current-link', oldCount: 3, oldBytes: 2 * U.GiB, oldLowerBound: false, oldUnknown: 0, versions: [{}, {}, {}] },
        { id: 'claude-code', tool: 'Claude Code', root: 'C:\\Users\\netsz\\.local\\share\\claude\\versions', exists: true,
          pinVerified: false, current: null, pinReason: 'launcher identity 未验证', oldCount: 0, oldBytes: null, versions: [{}] },
      ],
      oldCount: 3, oldBytes: 2 * U.GiB, oldLowerBound: false, oldUnknown: 0,
      pinUnknown: [{ id: 'claude-code', tool: 'Claude Code', root: 'C:\\Users\\netsz\\.local\\share\\claude\\versions', reason: 'launcher identity 未验证' }],
    },
    sessions: {
      claude: { root: 'C:\\Users\\netsz\\.claude\\projects', files: 20, bytes: 3 * U.GiB, staleFiles: 4, staleBytes: 2.5 * U.GiB, retentionDays: 90, truncated: false },
      codex: { root: 'C:\\Users\\netsz\\.codex\\sessions', files: 12, bytes: 2 * U.GiB, staleFiles: 2, staleBytes: 1.5 * U.GiB, retentionDays: 120, complete: true },
      opencode: { root: 'C:\\Users\\netsz\\.local\\share\\opencode', exists: true, dbBytes: 1000 },
    },
  };
  s.sections.health.data.battery = {
    present: true, name: 'Test Battery', percent: 100, statusLabel: '接交流电', healthPct: 83,
    designCapacityMilliwattHours: 60000, fullChargeCapacityMilliwattHours: 50000, cycleCount: 320,
    onAc: true, powerFlow: 'idle', powerWatts: null,
  };
  const md = R.renderMarkdown(s, config);
  const ch3 = chapter(md, 2);
  assert.match(ch3, /### 5\. AI 数据治理（只读）/);
  assert.match(ch3, /旧版本合计 \*\*3\*\* 个/);
  assert.match(ch3, /当前版本未确认，不判定旧版本/);
  assert.match(ch3, /Claude Code \| .* \| 20 \| 3\.00 GiB \| 4 \| 2\.50 GiB \| 90 天 \| 完成/);
  assert.match(ch3, /不读 JSONL\/SQLite 正文/);
  const ch2 = chapter(md, 1);
  assert.match(ch2, /\*\*电池：\*\* 电量 100%，接交流电，健康度约 83%/);
  assert.match(ch2, /设计 60\.0 Wh／满充 50\.0 Wh/);

  const t = JSON.parse(JSON.stringify(s));
  t.sections.agents.data.ai.complete = false;
  t.sections.agents.data.ai.versions.roots.push({ id: 'unchecked', tool: 'Unchecked', root: 'C:\\Users\\netsz\\.unchecked', exists: null, pinReason: 'time-budget', pinVerified: false, versions: [], oldCount: 0, oldBytes: null });
  const md2 = R.renderMarkdown(t, config);
  assert.match(chapter(md2, 2), /个版本根未完成检查/);
  assert.match(chapter(md2, 2), /旧版本数量是未知，不是 0/);
});

test('交接说明：授权边界、本机基线、必须保留、空间候选与 A/B/C/D 下一步', () => {
  const s = sample();
  const h = R.renderHandoff(s, config);
  for (const k of ['【授权边界】', '【本机基线】', '【必须保留】', '【空间候选（不是删除授权）】', '【下一步】']) assert.ok(h.includes(k), k);
  assert.match(h, /用户说「继续\/goon」不扩大以上授权/);
  assert.match(h, /Build 26300\.9711/);
  assert.match(h, /E:\/F:、D:\/K:，同盘分区不能互为备份/);
  assert.match(h, /Gemini CLI（入口失效）/);
  for (const p of ['E:\\codex\\vpn-wt-mode-heal', 'C:\\Users\\netsz\\.codex\\worktrees\\google-gemini-routing\\vpn', 'J:\\ai-media\\studio']) {
    assert.ok(h.includes(p), p);
  }
  assert.match(h, /A 级，计入约 44\.85 GiB/);
  assert.match(h, /B 级，计入约 20\.02 GiB/);
  assert.match(h, /不是保证释放量/);
  for (const l of ['A. 第一轮缓存清理', 'B. 入口治理（推荐）', 'C. 补充诊断工具', 'D. Pane 无敏感数据试点']) assert.ok(h.includes(l), l);
  assert.match(h, /\*\*建议下一步先选「入口治理」，而不是清理磁盘。\*\*/);
  assert.match(h, /第二轮条件性候选（暂不推荐）：.*需单独批准/);
  assert.ok(!h.includes(EM_DASH));
});

test('分析层文案中的路径包成行内代码，避免反斜杠被当成转义', () => {
  assert.equal(R.mdText('首选入口：C:\\Program Files\\Qoder CN IDE\\bin\\code.cmd；其他'),
    '首选入口：`C:\\Program Files\\Qoder CN IDE\\bin\\code.cmd`；其他');
  assert.equal(R.mdText('C:\\Users\\x\\kimi.exe 为 0.36.0'), '`C:\\Users\\x\\kimi.exe` 为 0.36.0');
  assert.equal(R.mdText('C:\\Program Files (x86)'), '`C:\\Program Files (x86)`');
  assert.equal(R.mdText('已有 `C:\\x` 不再处理'), '已有 `C:\\x` 不再处理');
  assert.equal(R.mdText(null), '');
});

test('在场状态行：只陈述事实，未采集与已采集分开表达', () => {
  const md1 = chapter(R.renderMarkdown(sample(), config), 1);
  assert.match(md1, /在场状态（只读）/);
  assert.match(md1, /未采集；只作事实记录，不据此暂停任务或降级结论/);

  const s = sample();
  s.sections.system.data.presence = { away: true, sessionLocked: true, displayOn: false, limits: [] };
  const md2 = chapter(R.renderMarkdown(s, config), 1);
  assert.match(md2, /锁屏（推断），熄屏；判定为不在场/);

  s.sections.system.data.presence = { away: null, sessionLocked: null, displayOn: null, limits: ['x'] };
  assert.match(chapter(R.renderMarkdown(s, config), 1), /锁屏状态未知，亮屏状态未知；是否在场未知/);
});
