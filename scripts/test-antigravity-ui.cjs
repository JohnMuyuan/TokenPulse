/*
 * Google Antigravity 的额度界面（renderer/antigravity-quota.js、main/antigravity-quota.ts）。
 * 本机 language server 用假的 http 服务器代替（daemon/hub_*.json 指过去），对话库用 node:sqlite 造；
 * 一次性的 HOME / 数据目录 / Antigravity 目录，不碰真实的 ~/.gemini 和 ~/.tokenpulse。截图用 TP_SHOTS（只有测试数据）。
 * 跑法：npx electron --lang=zh-CN scripts/test-antigravity-ui.cjs（先 npm run compile）
 */
const assert = require('node:assert/strict'), fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-agy-ui-'));
const agy = path.join(root, 'antigravity');
Object.assign(process.env, { TOKENPULSE_DATA_DIR: path.join(root, 'data'), TOKENPULSE_ANTIGRAVITY_DIR: agy, TOKENPULSE_AGY_KEYRING_FILE: path.join(root, 'mock-keyring.json'), AGENT_SWITCH_HOME: path.join(root, 'home'), HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), PI_CODING_AGENT_DIR: path.join(root, 'pi'), TOKENPULSE_DSH_HOME: path.join(root, 'dsh'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'), GROK_HOME: path.join(root, 'grok'), AGENT_SWITCH_CC_DB: path.join(root, 'missing.db') });
for (const dir of ['data', 'home', 'antigravity/conversations', 'antigravity/daemon']) fs.mkdirSync(path.join(root, dir), { recursive: true });
// 提醒线关掉：测试里不弹真的系统通知
fs.writeFileSync(path.join(root, 'data', 'prefs.json'), JSON.stringify({ autoLaunch: false, autoUpdate: false, closeToTray: true, startMinimized: true, language: 'zh', notifyAt: 0, notifyMismatch: false, ccSwitch: false, seenVersion: require('../package.json').version, onboarding: 'done' }));
const NOW = Date.now(), H = 3600000, iso = at => new Date(at).toISOString();
const RESET_A = Math.floor((NOW + 3 * H) / 1000) * 1000, RESET_B = Math.floor((NOW + 4.5 * H) / 1000) * 1000;
const RESET_A_WEEK = Math.floor((NOW + 120 * H) / 1000) * 1000, RESET_B_WEEK = Math.floor((NOW + 144 * H) / 1000) * 1000;
// 包含上一周期（模拟组内模型新增前后的同池旧 key，触发周窗口提前重置顺延说明、容量趋势双点折线与 7 天跨 key 串联）和当前窗口的三次采样
const KEY_A_OLD = 'Gemini 3.8 Flash', KEY_A = 'Gemini 3.8 Flash|Gemini 4 Argon', KEY_B = 'Claude Opus 5.5|GPT-OSS 120B';
fs.writeFileSync(path.join(root, 'data', 'antigravity-quota.json'), JSON.stringify({
  history: [
    {
      at: NOW - 6 * H,
      groups: [
        { key: KEY_A_OLD, used: 25, resetAt: iso(RESET_A - 5 * H), weekUsed: 15, weekResetAt: iso(RESET_A_WEEK - 24 * H) },
        { key: KEY_B, used: 5, resetAt: iso(RESET_B - 5 * H), weekUsed: 10, weekResetAt: iso(RESET_B_WEEK) },
      ],
    },
    ...[2, 1].map(ago => ({
      at: NOW - ago * H,
      groups: [
        { key: KEY_A, used: 30 - ago * 10, resetAt: iso(RESET_A), weekUsed: 20 - ago * 2, weekResetAt: iso(RESET_A_WEEK) },
        { key: KEY_B, used: 0, resetAt: iso(RESET_B), weekUsed: 10, weekResetAt: iso(RESET_B_WEEK) },
      ],
    })),
  ],
  notified: {},
}));

/* ---------- 对话库：上一周期一次生成 + 当前窗口两次生成 ---------- */
const { DatabaseSync } = require('node:sqlite');
const varint = n => { const out = []; let x = BigInt(n); do { let b = Number(x & 0x7fn); x >>= 7n; if (x) b |= 0x80; out.push(b); } while (x); return Buffer.from(out); };
const num = (no, n) => Buffer.concat([varint(no * 8), varint(n)]);
const bytes = (no, buf) => Buffer.concat([varint(no * 8 + 2), varint(buf.length), buf]);
const str = (no, s) => bytes(no, Buffer.from(s, 'utf8'));
const msg = (no, ...parts) => bytes(no, Buffer.concat(parts));
const time = (no, ms) => msg(no, num(1, Math.floor(ms / 1000)), num(2, 0));
const step = (start, input, output, gen) => Buffer.concat([time(1, start), time(6, start + 3000), msg(9, num(1, 1417), num(2, input), num(3, output), num(5, 50000), num(9, 20), num(10, output - 20), str(11, 'resp-' + gen)), num(11, 1417), msg(20, num(3, gen))]);
{
  const db = new DatabaseSync(path.join(agy, 'conversations', 'cccccccc-0000-4000-8000-000000000003.db'));
  db.exec('create table steps (idx integer primary key, step_type integer, status integer, metadata blob, step_payload blob); create table gen_metadata (idx integer primary key, data blob, size integer);');
  // 会话页用的内容：用户的话（14：19.2）、回复（15：20.1 正文、20.7 工具调用）、工具执行（132：5.4 调用、140.2.1 输出）
  const payload = (type, at, ...rest) => Buffer.concat([num(1, type), num(4, 3), msg(5, time(1, at), num(11, 1417), msg(20, num(3, 0))), ...rest]);
  const put = db.prepare('insert into steps values (?, ?, ?, ?, ?)');
  put.run(0, 14, 3, null, payload(14, NOW - 6.5 * H, msg(19, str(2, '先检查一下之前的额度数据'))));
  put.run(1, 15, 3, step(NOW - 6.2 * H, 1500, 500, 0), payload(15, NOW - 6.2 * H, msg(20, str(1, '上一周期记录正常。'))));
  put.run(2, 14, 3, null, payload(14, NOW - 2 * H - 5000, msg(19, str(2, '把首页的额度卡片改成分组显示'))));
  put.run(3, 15, 3, step(NOW - 2 * H, 1000, 400, 1), payload(15, NOW - 2 * H, msg(20, msg(7, str(1, 'call_1'), str(2, 'view_file'), str(3, JSON.stringify({ AbsolutePath: 'D:\\demo\\card.js' }))))));
  put.run(4, 132, 3, null, Buffer.concat([num(1, 132), num(4, 3), msg(5, time(1, NOW - 2 * H + 1000), msg(4, str(1, 'call_1'), str(2, 'view_file'), str(3, '{}'))), msg(140, msg(2, str(1, 'function card() {}')))]));
  put.run(5, 15, 3, step(NOW - H, 2000, 600, 2), payload(15, NOW - H, msg(20, str(1, '改好了：两组额度各占一行。'))));
  const gen = Buffer.concat([msg(1, str(19, 'gemini-4-argon-b'), msg(20, str(1, 'model_enum'), str(2, 'MODEL_PLACEHOLDER_M417')))]);
  for (const gIdx of [0, 1, 2]) db.prepare('insert into gen_metadata values (?, ?, ?)').run(gIdx, gen, gen.length);
  db.close();
  const sum = new DatabaseSync(path.join(agy, 'conversation_summaries.db'));
  sum.exec('create table conversation_summaries (conversation_id text primary key, title text, workspace_uris text, status text, nesting_depth integer, killed numeric, last_modified_time datetime, last_user_input_time datetime)');
  sum.prepare('insert into conversation_summaries values (?, ?, ?, ?, 0, 0, ?, ?)').run('cccccccc-0000-4000-8000-000000000003', '额度卡片分组', JSON.stringify([require('node:url').pathToFileURL(path.join(root, 'demo-app')).href]), 'CASCADE_RUN_STATUS_IDLE', new Date(NOW - H).toISOString().replace('T', ' ').replace('Z', '0000+00:00'), new Date(NOW - 2 * H).toISOString().replace('T', ' ').replace('Z', '0000+00:00'));
  sum.close();
}

/* ---------- 假的 language server ---------- */
const CSRF = 'csrf-ui-' + 'x'.repeat(20);
let mode = 'normal';
const status = () => ({ userStatus: { name: 'QA', email: 'qa-agy@example.com', planStatus: { planInfo: { planName: 'Pro', monthlyPromptCredits: 50000, monthlyFlowCredits: 150000 }, availablePromptCredits: 48000, availableFlowCredits: 149500 }, userTier: { name: 'Google AI Ultra' }, cascadeModelConfigData: { clientModelConfigs: [
  ...['Gemini 4 Argon (High)', 'Gemini 4 Argon (Low)', 'Gemini 3.8 Flash (Medium)'].map((label, i) => ({ label, modelOrAlias: { model: ['MODEL_PLACEHOLDER_M417', 'MODEL_PLACEHOLDER_M419', 'MODEL_PLACEHOLDER_M319'][i] }, quotaInfo: { remainingFraction: 0.7, resetTime: iso(RESET_A) } })),
  ...['Claude Opus 5.5 (Low)', 'GPT-OSS 120B (Medium)'].map((label, i) => ({ label, modelOrAlias: { model: ['MODEL_PLACEHOLDER_M400', 'MODEL_OPENAI_GPT_OSS_120B_MEDIUM'][i] }, quotaInfo: mode === 'out' ? { resetTime: iso(RESET_B) } : { remainingFraction: 1, resetTime: iso(RESET_B) } })),
] } } });
const summary = () => ({ groups: [
  { title: 'Gemini Models', buckets: [{ id: 'gemini_5h', window: '5h', remainingFraction: 0.7, resetTime: iso(RESET_A) }, { id: 'gemini_weekly', window: 'weekly', remainingFraction: 0.8, resetTime: iso(RESET_A_WEEK) }] },
  { title: 'Claude and GPT models', buckets: [{ id: '3p_5h', window: '5h', remainingFraction: mode === 'out' ? 0 : 1, resetTime: iso(RESET_B) }, { id: '3p_weekly', window: 'weekly', remainingFraction: 0.9, resetTime: iso(RESET_B_WEEK) }] },
] });
const hits = [];
const server = http.createServer((req, res) => {
  let body = ''; req.on('data', c => body += c); req.on('end', () => {
    hits.push({ url: req.url, csrf: req.headers['x-codeium-csrf-token'] });
    if (req.headers['x-codeium-csrf-token'] !== CSRF) { res.writeHead(403).end('{}'); return; }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(req.url.endsWith('/RetrieveUserQuotaSummary') ? summary() : status()));
  });
});

app.setPath('userData', path.join(root, 'electron')); app.commandLine.appendSwitch('lang', 'zh-CN'); process.argv.push('--hidden');
require('../build/core/quota.js').fetchOfficialQuota = async () => ({});
const watchdog = setTimeout(() => { console.error('FAIL antigravity UI timed out'); app.exit(1); }, 90000);
let checks = 0;
const pass = name => { checks++; console.log('PASS ' + name); };
const cspErrors = [];
app.on('web-contents-created', (_event, wc) => {
  wc.on('console-message', (ev) => {
    const message = typeof ev?.message === 'string' ? ev.message : '';
    if (/Content Security Policy|style-src/i.test(message)) cspErrors.push(message);
  });
  wc.once('did-finish-load', async () => {
  const e = code => wc.executeJavaScript(code).catch(error => { throw new Error(error.message + ' ← ' + String(code).slice(0, 160)); });
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const until = async (code, ms = 15000) => { const end = Date.now() + ms; while (!await e(`Promise.resolve(${code}).then(v => !!v)`)) { assert.ok(Date.now() < end, 'Timed out: ' + code); await pause(60); } };
  const text = sel => e(`document.querySelector(${JSON.stringify(sel)})?.textContent.replace(/\\s+/g, ' ').trim() ?? null`);
  const shot = async name => { if (!process.env.TP_SHOTS) return; fs.mkdirSync(process.env.TP_SHOTS, { recursive: true }); const win = BrowserWindow.fromWebContents(wc); if (!win.isVisible()) { win.setSize(1440, 900); win.showInactive(); } await pause(800); fs.writeFileSync(path.join(process.env.TP_SHOTS, name + '.png'), (await wc.capturePage()).toPNG()); };
  try {
    // 总览：一张 Antigravity 卡片，两组额度
    await until("typeof navigate === 'function' && document.querySelector('#quota-cards [data-antigravity] .agy-mini')");
    const card = '#quota-cards [data-antigravity]';
    assert.equal(await e(`document.querySelectorAll('${card} .agy-mini').length`), 2);
    assert.match(await text(card), /Antigravity[\s\S]*Google AI Ultra[\s\S]*节奏正常/);
    assert.match(await text(`${card} .agy-mini[data-group="${KEY_A}"]`), /Gemini[\s\S]*已用 30\.0%[\s\S]*后重置[\s\S]*周额度[\s\S]*周已用 20\.0%/);
    assert.equal(await text(`${card} .agy-mini[data-group="${KEY_A}"] .agy-group-name`), 'Gemini', 'Gemini 池用简短标题，不再把一长串型号全拼上去');
    assert.match(await e(`document.querySelector('${card} .agy-mini[data-group="${KEY_A}"] .agy-group-name')?.title || ''`), /Gemini 4 Argon · Gemini 3\.8 Flash/, '悬停提示保留完整模型列表');
    assert.equal(await text(`${card} .agy-mini[data-group="${KEY_B}"] .agy-group-name`), 'Claude / GPT', 'Claude 与 GPT 池显示简短名称');
    assert.equal(await text(`${card} .quota-remaining`), '70.0%', '大数字是剩得最少的那一组');
    assert.equal(await e(`document.querySelectorAll('${card} .agy-mini .track').length`), 4, '两组各含 5 小时与周额度精密双轨');
    assert.ok(hits.some(h => h.url === '/exa.language_server_pb.LanguageServerService/GetUserStatus') && hits.some(h => h.url === '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary'));
    await shot('agy-overview');
    // 工具图标（2026-11-10 从 lobe-icons 补齐）：Antigravity 用自己的 logo，CC Switch 导入的工具有图标，认不出的还是首字母
    const logos = await e(`['Antigravity', 'Gemini CLI', 'OpenCode', 'Hermes', 'Copilot CLI', '没见过的工具'].map(s => { const n = sourceLogo(s); return { s, paths: n.querySelectorAll('svg path').length, letter: n.querySelector('.letter-mark')?.textContent || '' }; })`);
    for (const row of logos.slice(0, 5)) assert.ok(row.paths > 0 && !row.letter, `${row.s} 有图标（${JSON.stringify(row)}）`);
    assert.deepEqual(logos[5], { s: '没见过的工具', paths: 0, letter: '没' }, '认不出的工具用首字母');
    assert.equal(await e("window.PulseBrand.antigravity.paths[0].d.startsWith('M21.751')"), true, 'Antigravity 用自己的 logo，不再借 Gemini 的四角星');
    if (process.env.TP_SHOTS) {
      await e(`(() => { const box = document.createElement('div'); box.id = 'logo-check'; box.style.cssText = 'position:fixed;left:40px;top:40px;z-index:99999;display:flex;gap:18px;padding:18px;background:var(--surface);border:1px solid var(--line);border-radius:12px';
        for (const s of ['Antigravity', 'Gemini CLI', 'OpenCode', 'Hermes', 'Copilot CLI', '没见过的工具']) { const n = sourceLogo(s); n.style.cssText = 'width:56px;height:56px'; const svgEl = n.querySelector('svg'); if (svgEl) svgEl.style.cssText = 'width:34px;height:34px'; box.append(n); }
        document.body.append(box); })()`);
      await shot('logos-check');
      await e("document.getElementById('logo-check').remove()");
    }
    pass('antigravity UI: the overview has an Antigravity card with one row per quota group and a double ring');

    // 额度详情：Antigravity 的标签，两组各一张窗口卡、预测、走势图；没有官方账号那两块
    await e("navigate('quota')");
    await until("document.querySelector('#account-tabs button[data-antigravity]')");
    await e("document.querySelector('#account-tabs button[data-antigravity]').click()");
    await until("document.querySelectorAll('#quota-detail .agy-group').length === 2");
    assert.equal(await e("document.getElementById('page-quota').classList.contains('agy-mode')"), true);
    assert.equal(await e("getComputedStyle(document.getElementById('quota-model-study')).display"), 'none');
    assert.match(await text('#quota-detail .agy-context'), /Google Antigravity[\s\S]*Google AI Ultra · Pro/);
    assert.match(await text(`#quota-detail .agy-group[data-group="${KEY_A}"]`), /剩余额度[\s\S]*已用 30\.0%[\s\S]*按最近的速度，重置时大约用到 60\.0%[\s\S]*周额度窗口[\s\S]*80\.0%[\s\S]*周已用 20\.0%[\s\S]*Token 与费用[\s\S]*10\.00/);
    assert.match(await text(`#quota-detail .agy-group[data-group="${KEY_B}"]`), /100\.0%[\s\S]*这个窗口里还没有新增用量[\s\S]*周额度窗口[\s\S]*90\.0%/);
    assert.equal(await e("[...document.querySelectorAll('#quota-detail .agy-tier-list')].every(n => !/\\bnull\\b/.test(n.textContent || ''))"), true, '组内模型档位不应渲染出 null 文本节点');
    assert.equal(await e("document.querySelectorAll('#quota-detail .agy-chart .agy-line').length"), 2, '走势图每组一条线');
    assert.equal(await e("document.querySelectorAll('#quota-detail .agy-chart .agy-line-week').length"), 2, '周额度走势虚线每组一条');
    assert.ok(await e("!!document.querySelector('#quota-detail .agy-capacity') && !!document.querySelector('#quota-detail .agy-model-study') && !!document.querySelector('#quota-detail .agy-requests')"), '容量趋势、模型换算与账号请求面板齐全');
    // 严格核验 CSP 与实际计算样式：7 天折线与容量趋势折线绝不能因 style-src 'self' 变成无描边隐形线或空灰条，两组颜色区分鲜明
    await until("document.querySelectorAll('#quota-detail .agy-capacity .agy-cap-dot').length >= 2", 20000);
    const chartFacts = await e(`(() => {
      const detail = document.getElementById('quota-detail').getBoundingClientRect();
      const histPanel = document.querySelector('#quota-detail > .agy-history')?.getBoundingClientRect();
      const localPanel = document.querySelector('#quota-detail > .agy-local')?.getBoundingClientRect();
      const chartBox = document.querySelector('#quota-detail .agy-history .agy-chart')?.getBoundingClientRect();
      const legendBox = document.querySelector('#quota-detail .agy-history .agy-legend')?.getBoundingClientRect();
      const lines5 = [...document.querySelectorAll('#quota-detail .agy-chart .agy-line')];
      const linesW = [...document.querySelectorAll('#quota-detail .agy-chart .agy-line-week')];
      const groupDots = [...document.querySelectorAll('#quota-detail .agy-group .agy-dot')].map(d => getComputedStyle(d).backgroundColor);
      const capLine = document.querySelector('#quota-detail .agy-capacity .agy-cap-line');
      const capDots = [...document.querySelectorAll('#quota-detail .agy-capacity .agy-cap-dot')];
      const capCards = [...document.querySelectorAll('#quota-detail .agy-capacity .agy-cap-card')];
      return {
        detailWidth: Math.round(detail.width),
        histWidth: histPanel ? Math.round(histPanel.width) : 0,
        histHeight: histPanel ? Math.round(histPanel.height) : 0,
        histBottomSlack: histPanel && legendBox ? Math.round(histPanel.bottom - legendBox.bottom) : 999,
        chartWidth: chartBox ? Math.round(chartBox.width) : 0,
        localWidth: localPanel ? Math.round(localPanel.width) : 0,
        strokes5: lines5.map(l => getComputedStyle(l).stroke),
        widths5: lines5.map(l => Math.round(l.getBoundingClientRect().width)),
        d5: lines5.map(l => l.getAttribute('d') || ''),
        strokesW: linesW.map(l => getComputedStyle(l).stroke),
        groupDots,
        capStroke: capLine ? getComputedStyle(capLine).stroke : 'none',
        capWidth: capLine ? Math.round(capLine.getBoundingClientRect().width) : 0,
        capDotCount: capDots.length,
        capCardDots: capCards.map(c => getComputedStyle(c.querySelector('.agy-dot')).backgroundColor),
      };
    })()`);
    assert.ok(Math.abs(chartFacts.histWidth - chartFacts.detailWidth) <= 4 && Math.abs(chartFacts.localWidth - chartFacts.detailWidth) <= 4, '最近 7 天额度与 24 小时本机用量均占满整行宽度，不被挤压成窄列: ' + JSON.stringify(chartFacts));
    const sectionOrder = await e("[...document.querySelectorAll('#quota-detail > [data-layout]')].map(n => n.dataset.layout)");
    assert.deepEqual(sectionOrder, ['quota:agy-groups', 'quota:agy-capacity', 'quota:agy-history', 'quota:agy-local', 'quota:timeline', 'quota:speed', 'quota:agy-models', 'quota:agy-requests'], '额度详情各卡片按自然顺序排列，时间线不因残留 layoutNatural 插队: ' + JSON.stringify(sectionOrder));
    assert.ok(chartFacts.histHeight <= 360 && chartFacts.histBottomSlack <= 36, '最近 7 天额度卡片高度紧凑，图例下方无多余空白拉伸: ' + JSON.stringify(chartFacts));
    assert.ok(chartFacts.chartWidth > chartFacts.histWidth * 0.88, '7 天 SVG 画布铺满卡片内宽无黑边缩放: ' + JSON.stringify(chartFacts));
    assert.ok(chartFacts.strokes5.every(s => s && s !== 'none' && s !== 'rgba(0, 0, 0, 0)'), '7 天 5 小时走势折线有可见描边: ' + JSON.stringify(chartFacts.strokes5));
    assert.notEqual(chartFacts.strokes5[0], chartFacts.strokes5[1], 'Gemini 组与 Claude/GPT 组折线颜色区分');
    assert.ok(chartFacts.widths5.every(w => w > chartFacts.chartWidth * 0.75), '7 天折线串联跨 key 采样且铺满水平坐标轴: ' + JSON.stringify(chartFacts));
    assert.ok((chartFacts.d5[0].match(/L/g) || []).length >= 3, 'Gemini 组串联了旧 key 与当前 key 共 4 个采样点: ' + chartFacts.d5[0]);
    assert.ok(chartFacts.strokesW.every(s => s && s !== 'none'), '7 天周额度虚线有可见描边');
    assert.notEqual(chartFacts.groupDots[0], chartFacts.groupDots[1], '详情分组卡片圆点颜色经 CSSOM 生效区分');
    assert.ok(chartFacts.capStroke !== 'none' && chartFacts.capWidth > 40 && chartFacts.capDotCount >= 2, '额度容量趋势绘制出真实 SVG 历史容量折线与采样点: ' + JSON.stringify(chartFacts));
    assert.notEqual(chartFacts.capCardDots[0], chartFacts.capCardDots[1], '容量趋势双池卡片各自保持池主题色');
    // 核验「换一种模型，整窗能用多少」进度条为彩色实条（不再是透明/纯灰槽），且「组内模型档位」按型号家族紧凑聚合
    const studyBarCheck = await e(`(() => {
      const fills = [...document.querySelectorAll('#quota-detail .agy-model-study .ms-meter .full')];
      const lefts = [...document.querySelectorAll('#quota-detail .agy-model-study .ms-meter .left')];
      const tiers = [...document.querySelectorAll('#quota-detail .agy-tier-row .agy-tier-family')].map(n => n.textContent);
      return {
        fillCount: fills.length,
        leftCount: lefts.length,
        fillBgs: fills.map(f => getComputedStyle(f).backgroundColor),
        leftBgs: lefts.map(l => getComputedStyle(l).backgroundColor),
        tiers,
      };
    })()`);
    assert.ok(studyBarCheck.fillCount >= 3, '模型换算表渲染进度条: ' + JSON.stringify(studyBarCheck));
    assert.ok(studyBarCheck.fillBgs.every(bg => bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent'), '模型换算进度条不再透明成纯灰槽: ' + JSON.stringify(studyBarCheck.fillBgs));
    assert.ok(studyBarCheck.leftCount >= 1 && studyBarCheck.leftBgs.every(bg => bg && bg !== 'rgba(0, 0, 0, 0)'), '存在剩余可用彩色实条: ' + JSON.stringify(studyBarCheck.leftBgs));
    assert.equal(studyBarCheck.tiers.filter(t => t === 'Gemini 4 Argon').length, 1, '同型号多思考档位聚合为一行，不刷屏重复: ' + JSON.stringify(studyBarCheck.tiers));
    assert.deepEqual(cspErrors, [], '页面全程无 CSP 违规报错');
    await e("document.querySelector('#quota-detail .agy-capacity').scrollIntoView({ block: 'start' })");
    await shot('agy-capacity-and-history-light');
    await e("setThemeMode('dark')"); await pause(250);
    await shot('agy-capacity-and-history-dark');
    await e("setThemeMode('light')"); await pause(150);
    // 周额度二级窗口：进度条底槽与背景区分，且提前重置说明与上方预测条之间留有合理间距（不重叠或贴边）
    const weekBoxLayout = await e(`(() => {
      const box = document.querySelector('#quota-detail .agy-group[data-group="${KEY_A}"] .agy-week-box');
      const track = box?.querySelector('.track');
      const pred = box?.querySelector('.agy-week-pred');
      const note = box?.querySelector('.reset-card-note');
      if (!box || !track || !pred || !note) return null;
      return {
        boxBg: getComputedStyle(box).backgroundColor,
        trackBg: getComputedStyle(track).backgroundColor,
        gap: Math.round(note.getBoundingClientRect().top - pred.getBoundingClientRect().bottom),
      };
    })()`);
    assert.ok(weekBoxLayout, '周额度窗口包含进度条、预测条和提前重置说明');
    assert.notEqual(weekBoxLayout.trackBg, weekBoxLayout.boxBg, '周额度进度条轨道背景与卡片底色明显区分');
    assert.ok(weekBoxLayout.gap >= 6, `周额度提前重置说明与上方预测条不重叠（实际间距 ${weekBoxLayout.gap}px）`);
    // 模型与思考等级 · 时间线：切换历史周期不会丢失 extra 账号变成「还没有带账号标识的官方额度周期」
    await until("document.querySelector('#quota-model-timeline .ms-cycle.five .ms-cycle-pos')?.textContent?.includes('/ 2')");
    assert.equal(await text('#quota-model-timeline .ms-cycle.five .ms-cycle-pos'), '1 / 2');
    await e("document.querySelector('#quota-model-timeline .ms-cycle.five .ms-step').click()");
    await until("document.querySelector('#quota-model-timeline .ms-cycle.five .ms-cycle-pos')?.textContent === '2 / 2'");
    assert.ok(!(await text('#quota-model-timeline')).includes('还没有带账号标识的官方额度周期'), '切换历史周期后正常显示 Antigravity 时间线');
    await e("document.querySelectorAll('#quota-model-timeline .ms-cycle.five .ms-step')[1].click()");
    await until("document.querySelector('#quota-model-timeline .ms-cycle.five .ms-cycle-pos')?.textContent === '1 / 2'");
    // 两个额度池各有一张 5 小时、一张周额度卡：周期按各自的重置时间，曲线是各自的已用百分比
    const pools = await e(`[...document.querySelectorAll('#quota-model-timeline .ms-cycle')].map(c => ({ w: c.dataset.window, group: c.dataset.group, kind: c.classList.contains('five') ? 'five' : 'week', title: c.querySelector('.ms-cycle-title b')?.textContent, range: c.querySelector('.ms-range')?.textContent }))`);
    assert.deepEqual(pools.map(p => p.w), ['g0-five', 'g0-week', 'g1-five', 'g1-week'], 'Antigravity 每个额度池各一对 5 小时 / 周额度卡');
    assert.deepEqual(pools.map(p => p.kind), ['five', 'week', 'five', 'week']);
    assert.deepEqual(pools.map(p => p.group), [KEY_A, KEY_A, KEY_B, KEY_B]);
    assert.deepEqual(pools.map(p => p.title), ['Gemini Models · 5 小时', 'Gemini Models · 周额度', 'Claude and GPT models · 5 小时', 'Claude and GPT models · 周额度']);
    assert.notEqual(pools[0].range, pools[2].range, '两个池的 5 小时周期按各自的重置时间切，不共用一个窗口');
    await e("document.querySelector('#quota-model-timeline').scrollIntoView({ block: 'start' })");
    await shot('agy-timeline-pools');
    // 只翻 Claude / GPT 那张 5 小时卡：Gemini 的卡不动
    const geminiPos = await text('#quota-model-timeline .ms-cycle[data-window="g0-five"] .ms-cycle-pos');
    const claudeTotal = (await text('#quota-model-timeline .ms-cycle[data-window="g1-five"] .ms-cycle-pos')).split('/ ')[1];
    if (Number(claudeTotal) > 1) {
      await e(`document.querySelector('#quota-model-timeline .ms-cycle[data-window="g1-five"] .ms-step').click()`);
      await until(`document.querySelector('#quota-model-timeline .ms-cycle[data-window="g1-five"] .ms-cycle-pos')?.textContent?.startsWith('2 /')`);
      assert.equal(await text('#quota-model-timeline .ms-cycle[data-window="g0-five"] .ms-cycle-pos'), geminiPos, '翻一个池的周期不影响另一个池');
      await e(`document.querySelectorAll('#quota-model-timeline .ms-cycle[data-window="g1-five"] .ms-step')[1].click()`);
      await until(`document.querySelector('#quota-model-timeline .ms-cycle[data-window="g1-five"] .ms-cycle-pos')?.textContent?.startsWith('1 /')`);
    }
    pass('antigravity UI: the quota page shows each group with remaining, reset, pace forecast and a 7-day chart, without the official-account sections');

    // 本机用量：扫到的 Antigravity 对话；型号按额度接口的标签显示，且 24 小时柱状图按实测宽度铺满整卡
    await until("/Gemini|gemini/.test(document.querySelector('#quota-detail .agy-local')?.textContent || '') && document.querySelector('#quota-detail .agy-model')?.textContent === 'gemini-4-argon'", 30000);
    assert.match(await text('#quota-detail .agy-local'), /今天[\s\S]*Tokens[\s\S]*[23] 次请求/);
    const localChartGeo = await e(`(() => {
      const localBox = document.querySelector('#quota-detail > .agy-local')?.getBoundingClientRect();
      const gridBox = document.querySelector('#quota-detail .agy-local .agy-hourly-chart svg .grid')?.getBoundingClientRect();
      return { localW: localBox ? Math.round(localBox.width) : 0, gridW: gridBox ? Math.round(gridBox.width) : 0 };
    })()`);
    assert.ok(localChartGeo.gridW > localChartGeo.localW * 0.8, '24 小时本机用量柱状图铺满整行卡片宽度，不退回 280px 窄图: ' + JSON.stringify(localChartGeo));
    await e("document.querySelector('#quota-detail .agy-history').scrollIntoView({ block: 'start' })");
    await shot('agy-history-and-local-light');
    await e("document.querySelector('#quota-detail [data-action=agy-usage]').click()");
    await until("document.body.dataset.page === 'usage'");
    assert.equal(await e("document.getElementById('source-filter').value"), 'Antigravity', '用量明细的工具筛选跟着切到 Antigravity');
    await shot('agy-usage');
    pass('antigravity UI: local usage from Antigravity conversations, with a link that opens Usage filtered to Antigravity');

    // 会话管理：Antigravity 的对话列出来、能看；支持 Antigravity CLI 的「回复对话」「在终端里继续」「复制继续命令」
    const KEY = 'antigravity:cccccccc-0000-4000-8000-000000000003';
    await e("navigate('sessions')");
    await until(`document.querySelector('.sw-item[data-key="${KEY}"]')`, 20000);
    assert.ok(await e("!!document.querySelector('.sw-kinds button[data-kind=antigravity]')"), '筛选里有 Antigravity');
    await e(`document.querySelector('.sw-item[data-key="${KEY}"]').click()`);
    await until("/改好了：两组额度各占一行/.test(document.querySelector('.sw-messages')?.textContent || '')");
    const thread = await text('.sw-messages');
    assert.match(thread, /把首页的额度卡片改成分组显示[\s\S]*view_file[\s\S]*改好了：两组额度各占一行/);
    assert.match(await text('.sw-head'), /额度卡片分组[\s\S]*demo-app/);
    assert.ok(await e(`!!document.querySelector('.sw-item[data-key="${KEY}"] .sw-item-usage')`), '会话列表显示 Token 与费用徽标');
    assert.match(await text('.sw-usage-bar'), /总 Token[\s\S]*缓存命中[\s\S]*API 等价/);
    await e("document.querySelector('.sw-usage-toggle').click()");
    assert.equal(await e("document.querySelector('.sw-usage-panel').hidden"), false, '点击展开会话用量详情');
    assert.match(await text('.sw-usage-panel'), /总 Token 消耗[\s\S]*缓存命中率[\s\S]*API 等价花费[\s\S]*模型占比分布[\s\S]*gemini-4-argon/);
    assert.equal(await e("[...document.querySelectorAll('.sw-actions button')].some(b => b.textContent.includes('回复对话'))"), false, '已移除应用内回复对话按钮');
    assert.equal(await e("document.querySelector('.sw-composer')"), null, '已移除底部回复输入框');
    await e("document.querySelector('.sw-actions button[aria-haspopup=menu]').click()");
    await until("!document.getElementById('option-menu').hidden");
    const menu = await text('#option-menu');
    assert.ok(menu.includes('在终端里继续') && menu.includes('复制继续命令') && menu.includes('agy.exe --conversation cccccccc-0000-4000-8000-000000000003') && menu.includes('删除对话'), menu);
    await e("document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await shot('agy-sessions');
    pass('antigravity UI: sessions lists and shows Antigravity conversations, with CLI reply and terminal resume actions');

    // 有一组用完：刷新后卡片变红
    mode = 'out';
    await e("navigate('overview')");
    await until(`document.querySelector('${card} [data-action=agy-refresh]')`);
    await e(`document.querySelector('${card} [data-action=agy-refresh]').click()`);
    await until(`document.querySelector('${card} .badge')?.textContent === '有一组用完了'`);
    assert.match(await text(`${card} .agy-mini[data-group="${KEY_B}"]`), /已用 100\.0%/);
    pass('antigravity UI: an exhausted group (no remainingFraction) turns the card red after a refresh');

    // Antigravity 关掉了：留着上一次的数，写明没开着
    await new Promise(resolve => server.close(resolve));
    for (const name of fs.readdirSync(path.join(agy, 'daemon'))) fs.rmSync(path.join(agy, 'daemon', name));
    await e(`document.querySelector('${card} [data-action=agy-refresh]').click()`);
    await until(`document.querySelector('${card} .badge')?.textContent === '没有开着'`);
    assert.equal(await e(`document.querySelectorAll('${card} .agy-mini').length`), 2, '上一次的额度还在');
    await e("navigate('quota')");
    await until("document.querySelector('#quota-detail .agy-note')");
    assert.match(await text('#quota-detail .agy-note'), /Antigravity 现在没有开着|没有打开/);
    assert.equal(await e(`document.documentElement.outerHTML.includes(${JSON.stringify(CSRF)})`), false, '界面里没有 CSRF 令牌');
    assert.equal(await e(`(document.getElementById('quota-cards').outerHTML + document.getElementById('quota-detail').outerHTML).includes('qa-agy@example.com')`), false, '单账号额度卡片与详情不暴露原始邮箱');
    pass('antigravity UI: when Antigravity is closed the last quota stays with a note; no token or email reaches the page');

    // 夜间没有默认黑字；900px 不横向溢出；英文
    await e("setThemeMode('dark')"); await pause(200);
    assert.deepEqual(await e("[...document.querySelectorAll('#quota-detail *, #quota-cards [data-antigravity] *')].filter(n => [...n.childNodes].some(c => c.nodeType === 3 && c.nodeValue.trim()) && getComputedStyle(n).color === 'rgb(0, 0, 0)').map(n => n.className)"), []);
    await e("setThemeMode('light')");
    BrowserWindow.fromWebContents(wc).setSize(900, 800); await pause(300);
    assert.equal(await e("document.getElementById('page-quota').scrollWidth <= document.getElementById('page-quota').clientWidth + 1"), true);
    await e("localStorage.setItem('tokenpulse-lang', 'en'); location.reload()");
    await until("document.documentElement.lang.startsWith('en') && typeof navigate === 'function' && document.querySelector('#quota-cards [data-antigravity] .agy-mini')");
    await pause(400);
    const en = await text('#quota-cards [data-antigravity]');
    assert.ok(!/[一-鿿]/.test(en), en);
    await e("state.account = 'antigravity'; navigate('quota')");
    await until("document.querySelector('#quota-detail .agy-group')");
    await pause(400);
    const enPage = await text('#quota-detail');
    assert.ok(!/[一-鿿]/.test(enPage), enPage.match(/.{0,40}[一-鿿].{0,40}/)?.[0]);
    // 按额度池分开的时间线卡片标题、曲线名也要翻完
    await until("document.querySelector('#quota-model-timeline .ms-cycle[data-window=\"g1-week\"]')");
    await pause(300);
    const enTitles = await e(`[...document.querySelectorAll('#quota-model-timeline .ms-cycle-title b, #quota-model-timeline .ms-lane-name')].map(n => n.textContent).join(' | ')`);
    assert.ok(!/[一-鿿]/.test(enTitles), enTitles);
    assert.match(enTitles, /Gemini Models · 5-hour[\s\S]*Claude and GPT models · Weekly/);
    assert.match(enTitles, /This pool used/);
    await e(`PulseSessions.open(${JSON.stringify(KEY)})`);
    await until("document.querySelector('.sw-usage-bar')");
    await e("if (document.querySelector('.sw-usage-panel')?.hidden) document.querySelector('.sw-usage-toggle').click()");
    await pause(300);
    const enUsage = (await text('.sw-usage-bar')) + ' ' + (await text('.sw-usage-panel'));
    assert.ok(!/[一-鿿]/.test(enUsage), enUsage);
    const enSubToggle = await e("(() => { const b = document.querySelector('.sw-sub-toggle'); return b ? [b.textContent, b.title, b.getAttribute('aria-label')].filter(Boolean).join(' ') : ''; })()");
    assert.ok(enSubToggle && !/[一-鿿]/.test(enSubToggle), 'Sessions subagent toggle translated in EN: ' + enSubToggle);
    pass('antigravity UI: dark mode has no default black text, 900px does not overflow, English is fully translated');

    // 8. 多账号登录管理 + Google One 家庭组共享额度防偏移归因（中英双语 + 深色 + 900px 不溢出 + 无凭据泄漏）
    const accMod = require('../build/core/antigravity-accounts');
    const quotaMod = require('../build/main/antigravity-quota');
    accMod.writeAgyAccountStore({ version: 1, accounts: [] });
    fs.rmSync(path.join(root, 'data', 'antigravity-logins.json'), { force: true });
    const idAlpha = accMod.rememberAgyAccount(
      { email: 'fam-alpha@example.com', credential: { token: 'tp_mock_secret_alpha_tok', refreshToken: 'tp_mock_secret_alpha_ref', expiresAt: NOW + 2 * H } },
      true,
      NOW,
    );
    const idBeta = accMod.rememberAgyAccount(
      { email: 'fam-beta@example.com', credential: { token: 'tp_mock_secret_beta_tok', refreshToken: 'tp_mock_secret_beta_ref', expiresAt: NOW + 2 * H } },
      true,
      NOW,
    );
    const idSolo = accMod.rememberAgyAccount(
      { email: 'work-solo@example.com', credential: { token: 'tp_mock_secret_solo_tok', refreshToken: 'tp_mock_secret_solo_ref', expiresAt: NOW + 2 * H } },
      true,
      NOW,
    );
    accMod.recordAgyLocalLogin('fam-alpha@example.com', NOW - 3 * H);
    const sharedGroups = [
      { key: KEY_A, title: 'Gemini Models', models: ['Gemini 4 Argon', 'Gemini 3.8 Flash'], used: 55, resetAt: iso(RESET_A), week: { used: 32, resetAt: iso(RESET_A_WEEK) } },
      { key: KEY_B, title: 'Claude and GPT models', models: ['Claude Opus 5.5', 'GPT-OSS 120B'], used: 15, resetAt: iso(RESET_B), week: { used: 10, resetAt: iso(RESET_B_WEEK) } },
    ];
    const sharedHistory = [
      // [-2h, -1h] 本机有请求，涨了 20%（0% → 20%）；[-1h, -0.5h] 静默 0%；[-0.5h, -0.1h] 本机空闲，家庭成员用掉 +35%（20% → 55%）
      { at: NOW - 2 * H, groups: [{ key: KEY_A, used: 0, resetAt: iso(RESET_A), weekUsed: 18, weekResetAt: iso(RESET_A_WEEK) }, { key: KEY_B, used: 15, resetAt: iso(RESET_B), weekUsed: 10, weekResetAt: iso(RESET_B_WEEK) }] },
      { at: NOW - H, groups: [{ key: KEY_A, used: 20, resetAt: iso(RESET_A), weekUsed: 20, weekResetAt: iso(RESET_A_WEEK) }, { key: KEY_B, used: 15, resetAt: iso(RESET_B), weekUsed: 10, weekResetAt: iso(RESET_B_WEEK) }] },
      { at: NOW - 30 * 60000, groups: [{ key: KEY_A, used: 20, resetAt: iso(RESET_A), weekUsed: 20, weekResetAt: iso(RESET_A_WEEK) }, { key: KEY_B, used: 15, resetAt: iso(RESET_B), weekUsed: 10, weekResetAt: iso(RESET_B_WEEK) }] },
      { at: NOW - 6 * 60000, groups: [{ key: KEY_A, used: 55, resetAt: iso(RESET_A), weekUsed: 32, weekResetAt: iso(RESET_A_WEEK) }, { key: KEY_B, used: 15, resetAt: iso(RESET_B), weekUsed: 10, weekResetAt: iso(RESET_B_WEEK) }] },
    ];
    const soloGroups = [
      { key: KEY_A, title: 'Gemini Models', models: ['Gemini 4 Argon', 'Gemini 3.8 Flash'], used: 12, resetAt: iso(RESET_A + 45 * 60000), week: { used: 8, resetAt: iso(RESET_A_WEEK + 24 * H) } },
    ];
    fs.writeFileSync(path.join(root, 'data', 'antigravity-quota.json'), JSON.stringify({
      accounts: {
        [idAlpha]: { last: { at: NOW - 60000, ok: true, tier: 'Google AI Pro', plan: 'Pro', groups: sharedGroups }, history: sharedHistory, notified: {} },
        [idBeta]: { last: { at: NOW - 60000, ok: true, tier: 'Google AI Pro', plan: 'Pro', groups: sharedGroups }, history: sharedHistory, notified: {} },
        [idSolo]: { last: { at: NOW - 60000, ok: true, tier: 'Google AI Ultra', plan: 'Ultra', groups: soloGroups }, history: [], notified: {} },
      },
    }));
    let activeTestEmail = 'fam-alpha@example.com';
    let mockAgyRunning = true;
    const switchedIds = [];
    const origWcSend = wc.send.bind(wc);
    // 屏蔽前序单账号阶段主进程实例在 api.refresh()/定时刷新时推回旧 qa-agy 状态，避免覆盖 multiMgr
    wc.send = (channel, ...args) => {
      if (channel === 'antigravity-quota-state') return;
      return origWcSend(channel, ...args);
    };
    const multiMgr = new quotaMod.AntigravityQuota({
      now: () => NOW,
      publish: (s) => { if (!wc.isDestroyed()) origWcSend('antigravity-quota-state', s); },
      localSessionFetcher: async () => {
        if (!mockAgyRunning) return null;
        const isSolo = activeTestEmail === 'work-solo@example.com';
        return {
          email: activeTestEmail,
          name: activeTestEmail,
          status: {
            tier: isSolo ? 'Google AI Ultra' : 'Google AI Pro',
            plan: isSolo ? 'Ultra' : 'Pro',
            groups: isSolo ? soloGroups : sharedGroups,
            labels: {},
          },
        };
      },
    });
    for (const ch of ['antigravity-quota:state', 'antigravity-quota:refresh', 'antigravity-quota:timeline', 'antigravity-accounts:list', 'antigravity-accounts:manage', 'antigravity-accounts:switch-local']) ipcMain.removeHandler(ch);
    ipcMain.handle('antigravity-quota:state', () => multiMgr.state());
    ipcMain.handle('antigravity-quota:refresh', () => multiMgr.refresh(true));
    ipcMain.handle('antigravity-quota:timeline', (_ev, q) => multiMgr.timeline(q));
    ipcMain.handle('antigravity-accounts:list', async () => ({ ...(await accMod.listAgyAccountStatus(NOW, activeTestEmail)), running: mockAgyRunning }));
    ipcMain.handle('antigravity-accounts:manage', async (_ev, act, id, val) => {
      const res = await accMod.manageAgyAccount(act, id, val, NOW);
      multiMgr.publish();
      return { ...res, running: mockAgyRunning };
    });
    ipcMain.handle('antigravity-accounts:switch-local', async (_ev, id) => {
      switchedIds.push(id);
      const target = accMod.readAgyAccountStore().accounts.find(a => a.id === id);
      assert.ok(target, 'switch target must exist');
      activeTestEmail = target.email;
      multiMgr.onAccountSwitched(target.email, mockAgyRunning);
      const st = { ...(await accMod.listAgyAccountStatus(NOW, activeTestEmail)), running: mockAgyRunning };
      return {
        ok: true,
        accountId: target.id,
        email: target.email,
        restarted: mockAgyRunning,
        message: `已把 Antigravity（桌面端与 CLI）切换到 ${target.alias || target.email}，正在自动重启 Antigravity。`,
        status: st,
      };
    });

    await multiMgr.syncLocalLogin();
    await e("localStorage.setItem('tokenpulse-lang', 'zh'); location.reload()");
    await until("typeof navigate === 'function' && document.querySelector('#quota-cards [data-antigravity] .plan.who')?.textContent.includes('fam-alpha')");
    await pause(300);

    // 总览卡片：仅展示当前运行中的单个账号，不再显示多账号「其他账号」队列
    assert.equal(await e("Boolean(document.querySelector('#quota-cards [data-antigravity] .pool-queue'))"), false, '总览卡片不再展示多账号队列');
    assert.match(await text(`${card}`), /fam-alpha[\s\S]*Google AI Pro/);

    // 额度详情页：仅 1 个 Antigravity 标签、无多账号概览横条、有顶部快捷「切换账号」菜单、仍保留家庭组共享池徽标与防偏移归因
    await e("state.account = 'antigravity'; navigate('quota')");
    await until("document.querySelectorAll('#account-tabs button[data-antigravity]').length === 1 && document.querySelector('#quota-detail .agy-shared-box')");
    assert.equal(await e("Boolean(document.querySelector('#quota-detail .agy-account-strip'))"), false, '详情页不再展示多账号概览横条');
    assert.equal(await e("Boolean(document.getElementById('agy-quick-switch-trigger'))"), true, '详情页顶部有快捷切换账号按钮');
    assert.match(await text('#quota-detail .agy-family-pill'), /家庭组共享池[\s\S]*与 fam-beta 共用/);
    assert.match(await text('#quota-detail .agy-shared-box'), /家庭组共享归因[\s\S]*已防偏移校准[\s\S]*家庭组\/他端约 35\.0%/);
    await until("document.querySelector('#quota-model-timeline .ms-off-lane')");
    assert.match(await text('#quota-model-timeline'), /家庭组 \/ 他端/);

    // 测试详情页顶部快捷「切换账号」：切到 work-solo 立刻替换展示其保留数据，再切回 fam-alpha 恢复原历史与家庭组归因
    await e("document.getElementById('agy-quick-switch-trigger').click()");
    await until("document.getElementById('agy-quick-switch-menu').matches(':popover-open') || !document.getElementById('agy-quick-switch-menu').hidden");
    assert.match(await text('#agy-quick-switch-menu'), /fam-alpha[\s\S]*当前登录[\s\S]*fam-beta[\s\S]*可切换[\s\S]*work-solo[\s\S]*管理账号/);
    await e(`document.querySelector('#agy-quick-switch-menu [data-agy-switch-id="${idSolo}"]').click()`);
    await until("!document.getElementById('agy-switch-modal').hidden");
    assert.match(await text('#agy-switch-modal'), /work-solo@example\.com/);
    await e("document.getElementById('agy-switch-confirm').click()");
    await until("document.getElementById('agy-switch-modal').hidden && document.querySelector('#quota-detail .context-who')?.textContent.includes('work-solo')");
    assert.deepEqual(switchedIds, [idSolo], '从详情页顶部快捷菜单成功触发切号');
    assert.match(await text('#quota-detail .agy-context'), /work-solo[\s\S]*Google AI Ultra/);
    assert.equal(await e("Boolean(document.querySelector('#quota-detail .agy-family-pill'))"), false, '切到独立工作号后不显示家庭组徽标');
    // 切回 fam-alpha，确认原先留存的家庭组历史与归因完整恢复
    await e("document.getElementById('agy-quick-switch-trigger').click()");
    await until("document.getElementById('agy-quick-switch-menu').matches(':popover-open') || !document.getElementById('agy-quick-switch-menu').hidden");
    await e(`document.querySelector('#agy-quick-switch-menu [data-agy-switch-id="${idAlpha}"]').click()`);
    await until("!document.getElementById('agy-switch-modal').hidden");
    await e("document.getElementById('agy-switch-confirm').click()");
    await until("document.getElementById('agy-switch-modal').hidden && document.querySelector('#quota-detail .context-who')?.textContent.includes('fam-alpha') && Boolean(document.querySelector('#quota-detail .agy-shared-box'))");
    assert.deepEqual(switchedIds, [idSolo, idAlpha]);
    switchedIds.length = 0;

    // 切换到「仅本机独享」时关闭归因扣除，切回「自动防偏移」恢复
    await e("document.querySelector('.agy-share-seg button[data-agy-share=\"solo\"]').click()");
    await until("!document.querySelector('#quota-detail .agy-shared-box')");
    assert.equal(await e("document.querySelector('.agy-share-seg button[data-agy-share=\"solo\"]').getAttribute('aria-pressed')"), 'true');
    await e("document.querySelector('.agy-share-seg button[data-agy-share=\"auto\"]').click()");
    await until("Boolean(document.querySelector('#quota-detail .agy-shared-box'))");

    // 从该账号额度详情跳转「在请求记录里查看全部」→ 自动选中该账号并显示真实账号名（不再是「账号未知」）
    await e("document.querySelector('#quota-detail .agy-requests [data-action=\"agy-requests-all\"]').click()");
    await until("document.body.dataset.page === 'usage' && document.querySelector('#request-rows .account-line')");
    assert.equal(await e("state.reqAccount"), idAlpha, '从账号详情跳转请求记录时自动筛选当前 Antigravity 账号');
    const agyUsageAccounts = await e("[...document.querySelectorAll('#request-rows .account-line')].map(n => n.textContent.trim())");
    assert.ok(agyUsageAccounts.length > 0 && agyUsageAccounts.every((t) => !t.includes('账号未知') && t.includes('fam-alpha@example.com')), '多账号用量明细显示具体账号，不再显示账号未知: ' + JSON.stringify(agyUsageAccounts));
    await e("state.reqAccount = ''; navigate('quota')");

    // 设置 → 官方账号：#official-accounts 仍保持 3 张卡片，#antigravity-accounts 展示 3 个可切换账号且不泄漏任何真实 token
    await e("openSettings('accounts')");
    await until("document.querySelectorAll('#antigravity-accounts .oauth-account').length === 3");
    assert.equal(await e("document.querySelectorAll('#official-accounts .oauth-card').length"), 3, '保持原有三家 CLI 卡片数量不变');
    assert.match(await text('#antigravity-accounts'), /3 个已保存账号 · 仅查本机运行中账号额度[\s\S]*fam-alpha@example\.com[\s\S]*切换登录后读取额度/);
    assert.doesNotMatch(await e("document.documentElement.outerHTML"), /secret_alpha_tok|secret_alpha_ref|secret_beta_tok|secret_solo_tok/);
    // 验证一键切换 Antigravity 账号确认对话框（先弹出确认、Esc 只关确认框不关设置页、点确认后触发 IPC 并刷新状态）
    assert.equal(await e(`!!document.querySelector('#antigravity-accounts [data-account-row="${idAlpha}"] [data-account-action="switch-agy"]')`), false, '当前本机登录的账号不显示切换按钮');
    assert.equal(await e(`!!document.querySelector('#antigravity-accounts [data-account-row="${idBeta}"] [data-account-action="switch-agy"]')`), true, '已授权的非当前账号显示切换登录按钮');
    await e(`document.querySelector('#antigravity-accounts [data-account-row="${idBeta}"] [data-account-action="switch-agy"]').click()`);
    await until("!document.getElementById('agy-switch-modal').hidden");
    assert.match(await text('#agy-switch-modal'), /切换 Antigravity 登录账号[\s\S]*fam-beta@example\.com[\s\S]*桌面端 \+ agy CLI 同步切换[\s\S]*确认切换并重启/);
    await shot('agy-switch-confirm');
    await e("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await until("document.getElementById('agy-switch-modal').hidden");
    assert.equal(await e("document.getElementById('settings').hidden"), false, 'Esc 关闭切换确认框时保持设置对话框打开');
    assert.equal(switchedIds.length, 0, '取消确认时不得触发切换 IPC');
    await e(`document.querySelector('#antigravity-accounts [data-account-row="${idBeta}"] [data-account-action="switch-agy"]').click()`);
    await until("!document.getElementById('agy-switch-modal').hidden");
    await e("document.getElementById('agy-switch-confirm').click()");
    await until(`document.getElementById('agy-switch-modal').hidden && !document.querySelector('#antigravity-accounts [data-account-row="${idBeta}"] [data-account-action="switch-agy"]')`);
    assert.deepEqual(switchedIds, [idBeta], '点击确认后触发 antigravity-accounts:switch-local');
    assert.equal(await e(`!!document.querySelector('#antigravity-accounts [data-account-row="${idBeta}"] [data-account-action="switch-agy"]')`), false, '切换后新活跃账号不再显示切换按钮');
    assert.equal(await e(`!!document.querySelector('#antigravity-accounts [data-account-row="${idAlpha}"] [data-account-action="switch-agy"]')`), true, '被换下的已授权账号出现切换登录按钮');
    assert.match(await text('#toast-stack'), /fam-beta@example\.com/);
    await e("document.getElementById('settings-close').click()");

    // 切到英文模式验证单账号实时额度、快捷切换菜单、设置页与切号确认框零残留中文、深色模式无默认黑字、900px 不溢出、零 CSP 报错
    await e("localStorage.setItem('tokenpulse-lang', 'en'); location.reload()");
    await until("document.documentElement.lang.startsWith('en') && document.querySelector('#quota-cards [data-antigravity] .plan.who')");
    await pause(400);
    const enMultiCard = await text('#quota-cards [data-antigravity]');
    assert.ok(!/[一-鿿]/.test(enMultiCard), enMultiCard);
    await e("state.account = 'antigravity'; navigate('quota')");
    await until("document.querySelector('#quota-detail .agy-shared-box') && document.querySelector('#quota-model-timeline .ms-off-lane')");
    await e("document.getElementById('agy-quick-switch-trigger').click()");
    await until("document.getElementById('agy-quick-switch-menu').matches(':popover-open') || !document.getElementById('agy-quick-switch-menu').hidden");
    await pause(300);
    const enQuickMenu = await text('#agy-quick-switch-menu');
    assert.ok(!/[一-鿿]/.test(enQuickMenu), enQuickMenu.match(/.{0,40}[一-鿿].{0,40}/)?.[0]);
    await e("document.getElementById('agy-quick-switch-menu').hidePopover?.()");
    const enMultiDetail = (await text('#quota-detail')) + ' | ' + (await text('#quota-model-timeline'));
    assert.ok(!/[一-鿿]/.test(enMultiDetail), enMultiDetail.match(/.{0,40}[一-鿿].{0,40}/)?.[0]);
    await e("openSettings('accounts')");
    await until("document.querySelectorAll('#antigravity-accounts .oauth-account').length === 3");
    await pause(300);
    const enMultiSettings = await text('#antigravity-accounts');
    assert.ok(!/[一-鿿]/.test(enMultiSettings), enMultiSettings.match(/.{0,40}[一-鿿].{0,40}/)?.[0]);
    await e("document.querySelector('#antigravity-accounts [data-account-action=\"switch-agy\"]').click()");
    await until("!document.getElementById('agy-switch-modal').hidden");
    await pause(150);
    const enSwitchModal = await text('#agy-switch-modal');
    assert.ok(!/[一-鿿]/.test(enSwitchModal), enSwitchModal.match(/.{0,40}[一-鿿].{0,40}/)?.[0]);
    await e("document.getElementById('agy-switch-cancel').click()");
    await until("document.getElementById('agy-switch-modal').hidden");
    await e("document.getElementById('settings-close').click()");
    await e("setThemeMode('dark')"); await pause(200);
    assert.deepEqual(await e("[...document.querySelectorAll('#quota-detail *, #quota-cards [data-antigravity] *')].filter(n => [...n.childNodes].some(c => c.nodeType === 3 && c.nodeValue.trim()) && getComputedStyle(n).color === 'rgb(0, 0, 0)').map(n => n.className)"), []);
    BrowserWindow.fromWebContents(wc).setSize(900, 800); await pause(250);
    assert.equal(await e("document.getElementById('page-quota').scrollWidth <= document.getElementById('page-quota').clientWidth + 1"), true);
    assert.deepEqual(cspErrors, [], '全程无 CSP 样式报错');
    multiMgr.stop();
    wc.send = origWcSend;
    pass('antigravity UI: local-only single-account quota, top quick-switcher, preserved per-account history, usage attribution, and settings switch work in zh/en/dark/900px');

    console.log(`${checks}/${checks} antigravity UI checks passed`);
    clearTimeout(watchdog); app.exit(0);
  } catch (error) { console.error('FAIL antigravity UI', error); clearTimeout(watchdog); app.exit(1); }
  });
});
app.on('quit', () => { try { server.close(); } catch { /* 已经关了 */ } try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 句柄没放完就留给系统清理 */ } });
server.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(path.join(agy, 'daemon', 'hub_1.json'), JSON.stringify({ pid: process.pid, httpsPort: 1, httpPort: server.address().port, lsVersion: '2.29.0', csrfToken: CSRF }));
  require('../build/main/index.js');
});
