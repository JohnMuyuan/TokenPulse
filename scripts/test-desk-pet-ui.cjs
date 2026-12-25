/*
 * 桌宠（0.3.61）：真的把应用跑起来，打开桌宠。
 * 临时数据目录和临时主目录（里面放几份假的 Claude Code / Codex 会话），不碰真实的 ~/.tokenpulse、~/.claude、~/.codex；
 * 宠物和对话气泡窗口放到屏幕外面（TOKENPULSE_DESK_PET_OFFSCREEN），测试时不在用户眼前闪。
 */
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { app, BrowserWindow, dialog, powerMonitor, screen } = require('electron');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-desk-pet-ui-'));
assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
const home = path.join(root, 'home');
process.env.AGENT_SWITCH_HOME = process.env.HOME = process.env.USERPROFILE = home; process.env.TOKENPULSE_DATA_DIR = path.join(root, 'data');
process.env.TOKENPULSE_DESK_PET_OFFSCREEN = '1';
for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GROK_HOME']) delete process.env[key];
app.setPath('userData', path.join(root, 'electron')); app.commandLine.appendSwitch('lang', 'zh-CN'); process.argv.push('--hidden');
// 窗口放在屏幕外，Windows 有时把它算成被挡住（visibilityState = hidden），宠物页面就停下动画不走帧；测试里关掉遮挡计算
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
const appRoot = process.env.TOKENPULSE_TEST_APP || path.resolve(__dirname, '..');
fs.mkdirSync(path.join(root, 'data'), { recursive: true });
fs.writeFileSync(path.join(root, 'data', 'prefs.json'), JSON.stringify({ autoLaunch: false, autoUpdate: false, closeToTray: true, startMinimized: true, language: 'zh', notifyAt: 0, notifyMismatch: false, ccSwitch: false, seenVersion: require(path.join(appRoot, 'package.json')).version, onboarding: 'done', theme: 'light', deskPet: true }));
require(path.join(appRoot, 'build/core/quota.js')).fetchOfficialQuota = async () => ({});

// 两份正在跑的会话：Claude Code 在跑工具，Codex 刚开始一轮
const line = value => JSON.stringify(value), ago = s => new Date(Date.now() - s * 1000).toISOString();
const claudeDir = path.join(home, '.claude', 'projects', 'D--work-demo-app');
fs.mkdirSync(claudeDir, { recursive: true });
fs.writeFileSync(path.join(claudeDir, 'c-1.jsonl'), [line({ type: 'ai-title', aiTitle: '额度卡片分级提示' }), line({ type: 'user', timestamp: ago(300), sessionId: 'c-1', cwd: 'D:\\work\\demo-app', message: { content: '把额度卡片改成分级提示' } }), line({ type: 'assistant', timestamp: ago(2), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash' }] } })].join('\n') + '\n');
const now = new Date(), day = path.join(home, '.codex', 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
fs.mkdirSync(day, { recursive: true });
fs.writeFileSync(path.join(day, 'rollout-x-1.jsonl'), [line({ type: 'session_meta', timestamp: ago(60), payload: { id: 'x-1', cwd: '/home/me/tokenpulse' } }), line({ type: 'event_msg', timestamp: ago(60), payload: { type: 'task_started' } }), line({ type: 'response_item', timestamp: ago(59), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '补齐会话解析的单元测试' }] } })].join('\n') + '\n');
// 自定义宠物：一张 1×1 的 PNG 当 idle，一张 GIF 当 work
const petFolder = path.join(root, 'my-cat');
fs.mkdirSync(petFolder, { recursive: true });
fs.writeFileSync(path.join(petFolder, 'idle.png'), Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4a00000000049454e44ae426082', 'hex'));
fs.writeFileSync(path.join(petFolder, 'work.gif'), Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1'));
// tight 用一张两帧的 1×1 动图 GIF（黑 → 白，各 100ms，无限循环）：动图走补帧画布 #dp-anim，静态图仍是 <img>
fs.writeFileSync(path.join(petFolder, 'tight.gif'), Buffer.from('47494638396101000100800000000000ffffff21ff0b4e45545343415045322e30030100000021f904000a0000002c000000000100010000020244010021f904000a0000002c00000000010001000002024c01003b', 'hex'));
fs.writeFileSync(path.join(petFolder, 'pet.json'), JSON.stringify({ name: '测试猫', author: 'QA', states: { idle: 'idle.png', work: 'work.gif', tight: 'tight.gif' } }));
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [petFolder] });

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (probe, label, ms = 10000) => { const end = Date.now() + ms; for (;;) { const value = await probe(); if (value) return value; if (Date.now() > end) throw new Error('等不到：' + label); await delay(60); } };
const live = () => BrowserWindow.getAllWindows().filter(w => !w.isDestroyed());
const petOf = () => live().find(w => w.webContents.getURL().includes('desk-pet.html'));
const bubbleOf = () => live().find(w => w.webContents.getURL().includes('desk-pet-bubble.html'));
const mainOf = () => live().find(w => w.webContents.getURL().includes('index.html'));
setTimeout(() => { console.error('FAIL desk pet UI timed out'); app.exit(1); }, 200000);

app.whenReady().then(async () => {
  let failed = false;
  try {
    const pet = await until(() => { const w = petOf(); return w && w.isVisible() ? w : null; }, '宠物窗口');
    const js = code => pet.webContents.executeJavaScript(code);
    assert.equal(pet.isFocusable(), false, '宠物不抢焦点');
    assert.deepEqual([pet.getBounds().width, pet.getBounds().height], [240, 142], '中等大小');
    await until(() => js("document.getElementById('dp-stage').dataset.pet === 'squirrel'"), '默认松鼠');
    const painted = () => js("(() => { const c = document.getElementById('dp-canvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i]) n++; return n; })()");
    assert.ok(await painted() > 1000, '画出来了');
    assert.deepEqual(await js("['dp-img', 'dp-badge'].map(id => getComputedStyle(document.getElementById(id)).display)"), ['none', 'none'], '内置宠物不显示图片框和额度标签（这个窗口不加载 app.css，hidden 要自己管）');
    assert.equal(await js("Math.round(document.getElementById('dp-stage').getBoundingClientRect().bottom) === innerHeight"), true, '宠物贴着窗口底边');
    await until(() => js("document.getElementById('dp-stage').dataset.mode === 'work'"), '有任务在跑：干活');
    assert.match(await js("document.getElementById('dp-hint').textContent"), /^2 个任务进行中 · 还没有额度数据$/);
    console.log('PASS desk pet UI: the pet window opens when enabled, does not take focus, draws the squirrel and starts working on running sessions');

    // 鼠标在宠物身上才算悬停（透明的地方不接鼠标）
    const hover = (x, y) => js(`document.dispatchEvent(new MouseEvent('mousemove', { clientX: ${x}, clientY: ${y}, bubbles: true })), document.body.classList.contains('hover')`);
    // 找一个真的画了东西的像素（干活时松鼠侧着身来回跑，不在正中间）
    const petPixel = () => js(`(() => { const c = document.getElementById('dp-canvas'), r = c.getBoundingClientRect(), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      for (let i = Math.floor(d.length / 8) * 4 + 3; i < d.length; i += 4) if (d[i]) { const p = (i - 3) / 4; return { x: r.left + (p % c.width + 0.5) * r.width / c.width, y: r.top + (Math.floor(p / c.width) + 0.5) * r.height / c.height }; } })()`);
    const box = await petPixel();
    assert.equal(await hover(box.x, box.y), true, '宠物身上');
    assert.equal(await hover(2, 2), false, '透明的角落');
    console.log('PASS desk pet UI: hover only counts on the pet itself, not the transparent corners');

    // 点击穿透时窗口收不到 mousemove（不再用 forward 的全局鼠标钩子，它会让主进程一忙整台电脑的鼠标就卡）：
    // 靠主进程 16 毫秒的光标轮询把窗口内坐标发过去判断。光标是假的，按窗口位置换算成屏幕坐标
    {
      const realPoint = screen.getCursorScreenPoint, b = pet.getBounds();
      let at = { x: b.x + 2, y: b.y + 2 };
      screen.getCursorScreenPoint = () => ({ ...at });
      try {
        const hovering = () => js("document.body.classList.contains('hover')");
        await until(async () => !(await hovering()), '透明角落：穿透');
        const hit1 = await petPixel();
        at = { x: Math.round(b.x + hit1.x), y: Math.round(b.y + hit1.y) };
        await until(hovering, '轮询到光标在宠物身上：接鼠标');
        at = { x: b.x + 2, y: b.y + 3 };
        await until(async () => !(await hovering()), '回到透明角落：穿透');
        const hit2 = await petPixel();
        at = { x: Math.round(b.x + hit2.x), y: Math.round(b.y + hit2.y) };
        await until(hovering, '又回到宠物身上');
        at = { x: b.x - 400, y: b.y - 400 };
        await until(async () => !(await hovering()), '光标出了窗口：补上漏掉的离开');
      } finally { screen.getCursorScreenPoint = realPoint; }
      console.log('PASS desk pet UI: without the forwarding mouse hook, the main-process cursor poll still tells pet pixels from transparent ones');
    }

    // 锁屏后没收到解锁事件（远程控制之后锁屏再解开）：光标没动时照样暂停，光标一动就恢复，宠物重新抓得住
    {
      const realPoint = screen.getCursorScreenPoint, b = pet.getBounds();
      let at = { x: 0, y: 0 };
      screen.getCursorScreenPoint = () => ({ ...at });
      try {
        const hovering = () => js("document.body.classList.contains('hover')");
        powerMonitor.emit('lock-screen');
        await delay(2200);
        const spot = await petPixel(), on = { x: Math.round(b.x + spot.x), y: Math.round(b.y + spot.y) };
        at = on;
        await delay(700);
        assert.equal(await hovering(), false, '锁屏中、光标没在动：保持暂停');
        at = { x: on.x + 1, y: on.y };
        await until(hovering, '没有解锁事件，光标一动就恢复、能抓住宠物', 3000);
        at = { x: b.x - 400, y: b.y - 400 };
        await until(async () => !(await hovering()), '恢复后照常判断离开');
      } finally { screen.getCursorScreenPoint = realPoint; powerMonitor.emit('unlock-screen'); }
      console.log('PASS desk pet UI: after a lock whose unlock event never arrives, cursor movement brings the pet back so it can be grabbed again');
    }

    // 按住鼠标时抖出宠物轮廓不得切回点击穿透；即使松手事件被其他窗口吞掉，移动光标或收到硬件左键松开后也能自愈
    {
      const realPoint = screen.getCursorScreenPoint, b = pet.getBounds();
      const spot = await petPixel();
      let at = { x: Math.round(b.x + spot.x), y: Math.round(b.y + spot.y) };
      screen.getCursorScreenPoint = () => ({ ...at });
      try {
        const hovering = () => js("document.body.classList.contains('hover')");
        await until(hovering, '先移到宠物身上');
        await js(`(() => { const s = document.getElementById('dp-stage'); s.dispatchEvent(new PointerEvent('pointerdown', { clientX: ${spot.x}, clientY: ${spot.y}, screenX: ${at.x}, screenY: ${at.y}, button: 0, buttons: 1, pointerId: 31, bubbles: true })); document.dispatchEvent(new MouseEvent('mousemove', { clientX: 2, clientY: 2, buttons: 1, bubbles: true })); })()`);
        assert.equal(await hovering(), true, '按住左键移出轮廓时不得切回点击穿透');
        // 故意不派发 pointerup（模拟全屏窗口吞掉松手）：主进程光标轮询发现已远离按下点且未拖起，应自动清掉残留 press
        at = { x: b.x - 120, y: b.y - 120 };
        await until(async () => !(await hovering()), '漏掉松手后光标移远：自动清掉残留 press 并恢复透明穿透', 2000);
        const spot2 = await petPixel();
        at = { x: Math.round(b.x + spot2.x), y: Math.round(b.y + spot2.y) };
        await until(hovering, '自愈后再移回宠物身上：照常可抓住', 2000);
        // 硬件左键松开（desk-pet-input）同样可兜底释放未收到 pointerup 的残留 press
        await js(`(() => { const s = document.getElementById('dp-stage'); s.dispatchEvent(new PointerEvent('pointerdown', { clientX: ${spot2.x}, clientY: ${spot2.y}, screenX: ${at.x}, screenY: ${at.y}, button: 0, buttons: 1, pointerId: 32, bubbles: true })); })()`);
        pet.webContents.send('desk-pet-input', { type: 'mouse', left: false, right: false });
        await delay(200);
        assert.equal(await hover(2, 2), false, '硬件左键松开兜底释放后，移到透明角落恢复穿透');
      } finally { screen.getCursorScreenPoint = realPoint; }
      console.log('PASS desk pet UI: holding the mouse near the pet edge never locks click-through, and a swallowed pointerup self-heals on cursor move or hardware mouse-up');
    }

    // 拖动：光标停住、鼠标没松开时，宠物也要停住。屏幕缩放 150% 时反复 setBounds(getBounds()) 窗口会一像素一像素长大，
    // 宠物画在底边中间，看起来就是自己在漂。光标是假的（测试时不动真鼠标），位置挑在屏幕外
    const realCursor = screen.getCursorScreenPoint;
    const size = [pet.getBounds().width, pet.getBounds().height];
    let cursor = { x: -19000, y: -19000 };
    screen.getCursorScreenPoint = () => ({ ...cursor });
    try {
      await js("window.tokenpulse.deskPet.drag('start')");
      await delay(80);
      const grabbed = pet.getBounds();
      cursor = { x: -19000 + 137, y: -19000 + 91 };
      await until(() => pet.getBounds().x === grabbed.x + 137 && pet.getBounds().y === grabbed.y + 91, '跟着光标走');
      const held = pet.getBounds();
      await delay(900);
      assert.deepEqual(pet.getBounds(), held, '光标不动，宠物不漂、窗口不变大');
      assert.ok(Math.abs(held.width - size[0]) <= 1 && Math.abs(held.height - size[1]) <= 1, '拖动不改窗口大小（非整数倍缩放下换算可能差一像素，但不会越来越大）');
      cursor = { x: -19000 + 40, y: -19000 + 12 };
      await until(() => pet.getBounds().x === grabbed.x + 40, '再动一下');
      await js("window.tokenpulse.deskPet.drag('end')");
      await until(() => { const pos = JSON.parse(fs.readFileSync(path.join(root, 'data', 'prefs.json'), 'utf8')).deskPetPos; return pos && pos.x === grabbed.x + 40 + size[0] / 2 && pos.y === grabbed.y + 12 + size[1]; }, '松手记住脚下中点');
    } finally { screen.getCursorScreenPoint = realCursor; }
    console.log('PASS desk pet UI: dragging follows the cursor, stays put while the cursor holds still and saves where it was dropped');

    // 点一下：冒出对话气泡。还没有官方账号：宠物说没拿到额度，下面一行任务摘要；宠物的悬停提示让开
    await js('window.tokenpulse.deskPet.click()');
    // 气泡窗口隐藏一段时间后会被主进程销毁、再次打开时重建，因此用 let 保存并在重开时重新获取
    let bubble = await until(() => { const w = bubbleOf(); return w && w.isVisible() ? w : null; }, '气泡');
    const bjs = code => bubble.webContents.executeJavaScript(code);
    await until(() => bjs("!!document.querySelector('.bb-say')"), '气泡画出来');
    assert.match(await bjs("document.querySelector('.bb-say').textContent"), /^(还没拿到额度数据呢|额度数据还在路上～)$/);
    assert.equal(await bjs("document.querySelectorAll('.bb-note').length"), 1, '没有官方账号时给一句说明');
    await until(() => bjs("document.querySelector('.bb-line')?.textContent === '2 个任务在跑›'"), '一行任务摘要');
    assert.equal(await bjs("document.querySelectorAll('#bb-tail rect').length"), 21, '像素尾巴');
    assert.equal(bubble.isFocusable(), true, '气泡接焦点（失焦收起、Esc 收起）');
    await until(() => js("document.body.classList.contains('talking')"), '宠物的悬停提示让开');
    // 尾巴朝下时高度多 12，在侧边时宽度多 12（测试时宠物在屏幕外，上面放不下，尾巴在侧边）
    const fits = async () => { const [w, h, side] = await bjs("[document.getElementById('bb').offsetWidth, document.getElementById('bb').offsetHeight, document.body.dataset.side]"), b = bubble.getBounds(); const down = side === 'down'; return Math.abs(b.width - (w + 12 + (down ? 0 : 12))) <= 1 && Math.abs(b.height - (h + 12 + (down ? 12 : 0))) <= 1; };
    await until(fits, '窗口大小 = 气泡 + 描边 + 尾巴');
    // 点那一行：气泡收起，主窗口打开会话管理
    let asked = new Promise(resolve => { const contents = mainOf().webContents, send = contents.send.bind(contents); contents.send = (channel, ...args) => { if (channel === 'open-page') { contents.send = send; resolve(args[0]); } return send(channel, ...args); }; });
    await bjs("document.querySelector('button.bb-line').click()");
    assert.deepEqual(await asked, { page: 'sessions' });
    await until(() => !bubble.isVisible() && mainOf().isVisible(), '气泡收起、主窗口出来');
    await until(() => js("!document.body.classList.contains('talking')"), '悬停提示回来');
    mainOf().hide();
    console.log('PASS desk pet UI: clicking the pet pops a pixel speech bubble with the quota and a one-line task summary that opens Sessions');

    // 右键「查看任务」：同一个气泡换成任务列表，两个任务；点一条打开会话管理
    const deskPetMain = require(path.join(appRoot, 'build/main/desk-pet.js'));
    deskPetMain.openDeskPetBubble('tasks');
    await until(() => bubble.isVisible(), '气泡又出来');
    await until(() => bjs("document.querySelectorAll('.bb-task').length === 2"), '两个任务');
    const rows = await bjs("[...document.querySelectorAll('.bb-task')].map(r => [r.dataset.key, r.querySelector('b').textContent, r.querySelector('small').textContent, r.querySelector('.bb-chip').textContent])");
    const byKey = Object.fromEntries(rows.map(r => [r[0], r.slice(1)]));
    assert.equal(byKey['claude:c-1'][0], '额度卡片分级提示'); assert.match(byKey['claude:c-1'][1], /^Claude Code · demo-app · 已运行 \d+ 分钟$/); assert.equal(byKey['claude:c-1'][2], '执行工具');
    assert.equal(byKey['codex:x-1'][0], '补齐会话解析的单元测试'); assert.match(byKey['codex:x-1'][1], /^Codex · tokenpulse · 已运行 (1|不到 1) 分钟$/); assert.equal(byKey['codex:x-1'][2], '思考中');
    assert.equal(await bjs("document.querySelector('.bb-say').textContent"), '2 个任务在跑～');
    assert.equal(await bjs("document.getElementById('bb').classList.contains('tasks')"), true, '任务列表宽一些');
    asked = new Promise(resolve => { const contents = mainOf().webContents, send = contents.send.bind(contents); contents.send = (channel, ...args) => { if (channel === 'open-page') { contents.send = send; resolve(args[0]); } return send(channel, ...args); }; });
    const firstTaskKey = await bjs("document.querySelector('.bb-task').dataset.key");
    await bjs("document.querySelector('.bb-task').click()");
    assert.deepEqual(await asked, { page: 'sessions', pick: firstTaskKey });
    await until(() => !bubble.isVisible(), '点任务后收起');
    mainOf().hide();
    // 主窗口藏起来以后 Windows 还会把焦点挪一下：等它落定再开气泡，免得气泡一出来就失焦收起
    await delay(500);
    console.log('PASS desk pet UI: "Show tasks" turns the bubble into the running task list; picking a task opens Sessions with pick');

    // 有额度时怎么画：主进程送来的数据直接喂给气泡（挑哪个账号在 test-desk-pet.cjs 里测）
    deskPetMain.openDeskPetBubble('quota');
    await until(() => bubble.isVisible(), '气泡再出来');
    const base = { now: Date.now(), theme: 'light', view: 'quota', opened: 1000, place: { side: 'down', at: 120 }, scanned: true, tasks: { running: [], recent: [] } };
    const send = data => bubble.webContents.send('desk-pet-bubble', { ...base, ...data });
    send({ quota: 10, mood: 'tight', account: { kind: 'claude', name: 'Claude · ada', plan: 'Max', checkedAt: Date.now(), five: { used: 38, resetAt: Date.now() + 2 * 3600e3 + 13 * 60e3, high: false }, week: { used: 90, resetAt: Date.now() + 3 * 86400e3, high: true } } });
    await until(() => bjs("document.querySelector('.bb-acc b')?.textContent === 'Claude · ada'"), '账号名');
    assert.deepEqual(await bjs("[...document.querySelectorAll('.bb-meter')].map(m => [m.dataset.window, m.querySelector('.bb-label').textContent, m.querySelectorAll('i.on').length, m.querySelector('.bb-cells').className, m.querySelector('.bb-pct').textContent])"),
      [['five', '5 小时', 6, 'bb-cells ok', '62%'], ['week', '周', 1, 'bb-cells tight', '10%']], '剩多少亮多少格；压力高的那个窗口变黄');
    assert.match(await bjs("document.querySelector('.bb-reset').textContent"), /^2 小时 1[23] 分后重置$/);
    assert.equal(await bjs("document.querySelector('.bb-say').className"), 'bb-say tight');
    assert.equal(await bjs("document.querySelector('.bb-plan').textContent"), 'Max');
    assert.equal(await bjs("document.querySelector('.bb-line').textContent"), '没有任务在跑');
    send({ quota: 0, mood: 'empty', opened: 1001, account: { kind: 'chatgpt', name: 'ChatGPT', plan: '', checkedAt: Date.now() - 3600e3, five: { used: 100, resetAt: Date.now() + 40 * 60e3, high: true }, week: { used: 70, resetAt: Date.now() + 86400e3, high: false } } });
    await until(() => bjs("document.querySelector('.bb-say').textContent === '额度用完啦，40 分钟后恢复'"), '用完了说什么时候恢复');
    assert.equal(await bjs("document.querySelectorAll('.bb-meter')[0].querySelectorAll('i.on').length"), 0, '用完了一格都不亮');
    assert.equal(await bjs("document.querySelector('.bb-note').textContent"), '额度超过 30 分钟没有更新');
    // 宠物贴着屏幕顶时尾巴在侧边：气泡让出左边 12 像素
    send({ quota: 80, mood: 'ok', opened: 1002, place: { side: 'left', at: 50 }, account: { kind: 'claude', name: 'Claude', plan: '', checkedAt: Date.now(), five: { used: 20, resetAt: 0, high: false }, week: null } });
    await until(() => bjs("document.getElementById('bb').offsetLeft === 18"), '尾巴在左边');
    assert.equal(await bjs("Math.min(...[...document.querySelectorAll('#bb-tail rect')].map(r => +r.getAttribute('x')))"), 6, '尾巴尖在左边外沿');
    assert.match(await bjs("document.querySelector('.bb-say').textContent"), /^(额度还很充足～|还剩 80%，放心用！)$/);
    // Antigravity 账号气泡：带上 Antigravity 品牌色标识
    send({ quota: 75, mood: 'ok', opened: 1003, place: { side: 'down', at: 120 }, account: { kind: 'antigravity', name: 'Antigravity · QA', plan: 'Pro', checkedAt: Date.now(), five: { used: 25, resetAt: 0, high: false }, week: { used: 10, resetAt: 0, high: false } } });
    await until(() => bjs("document.querySelector('.bb-kind.antigravity') && document.querySelector('.bb-acc b')?.textContent === 'Antigravity · QA'"), 'Antigravity 气泡');
    assert.equal(await bjs("getComputedStyle(document.querySelector('.bb-kind.antigravity')).backgroundColor"), 'rgb(49, 134, 255)');
    // Antigravity 双池气泡：Claude / GPT 用完 0%，Gemini 还剩 85% → 分别展示两个额度池进度条且不报全部用完
    const nowDual = Date.now();
    send({
      quota: 85, mood: 'ok', opened: 10031, place: { side: 'down', at: 120 },
      account: {
        kind: 'antigravity', name: 'Antigravity · Ultra', plan: 'Ultra', checkedAt: nowDual,
        five: { used: 100, resetAt: nowDual + 40 * 60e3, high: true },
        week: { used: 100, resetAt: nowDual + 3 * 86400e3, high: true },
        pools: [
          { id: 'pool:gemini', label: 'Gemini', quota: 85, mood: 'ok', five: { used: 10, resetAt: nowDual + 3 * 3600e3, high: false }, week: { used: 15, resetAt: nowDual + 5 * 86400e3, high: false } },
          { id: 'pool:3p', label: 'Claude / GPT', quota: 0, mood: 'empty', five: { used: 100, resetAt: nowDual + 40 * 60e3, high: true }, week: { used: 100, resetAt: nowDual + 3 * 86400e3, high: true } },
        ],
      },
    });
    await until(() => bjs("document.querySelectorAll('.bb-pool').length === 2"), '双池气泡渲染两个独立额度池');
    assert.equal(await bjs("document.querySelector('.bb-say').textContent"), 'Gemini 还剩 85%，Claude / GPT 已用完');
    assert.equal(await bjs("document.querySelector('.bb-say').classList.contains('empty')"), false, '有池可用时不标红 empty');
    assert.deepEqual(await bjs("[...document.querySelectorAll('.bb-pool')].map(p => [p.dataset.pool, p.querySelector('.bb-pool-name').textContent, p.querySelector('.bb-pool-tag')?.textContent || '', [...p.querySelectorAll('.bb-pct')].map(n => n.textContent)])"), [
      ['pool:gemini', 'Gemini', '', ['90%', '85%']],
      ['pool:3p', 'Claude / GPT', '已用完', ['0%', '0%']],
    ], '气泡内 Gemini 与 Claude / GPT 各自独立展示 5h 与周额度条');
    assert.equal(await bjs("document.getElementById('bb').scrollWidth <= document.getElementById('bb').clientWidth + 1"), true, '双池气泡不横向溢出');
    // 全部池子都耗尽时：取最早恢复的那组重置时间
    send({
      quota: 0, mood: 'empty', opened: 10032, place: { side: 'down', at: 120 },
      account: {
        kind: 'antigravity', name: 'Antigravity · Ultra', plan: 'Ultra', checkedAt: nowDual,
        five: { used: 100, resetAt: nowDual + 25 * 60e3, high: true }, week: { used: 100, resetAt: nowDual + 3 * 86400e3, high: true },
        pools: [
          { id: 'pool:gemini', label: 'Gemini', quota: 0, mood: 'empty', five: { used: 100, resetAt: nowDual + 25 * 60e3, high: true }, week: { used: 40, resetAt: nowDual + 5 * 86400e3, high: false } },
          { id: 'pool:3p', label: 'Claude / GPT', quota: 0, mood: 'empty', five: { used: 100, resetAt: nowDual + 40 * 60e3, high: true }, week: { used: 100, resetAt: nowDual + 3 * 86400e3, high: true } },
        ],
      },
    });
    await until(() => bjs("document.querySelector('.bb-say').classList.contains('empty') && document.querySelector('.bb-say').textContent.includes('25 分钟后恢复')"), '双池均用完时提示最早恢复池子的重置时间');
    // Antigravity Swarm + 多子代理气泡（quota 摘要 + dark 模式任务列表 + 超过 4 个折叠 + 点击子代理定位到会话）
    const swarmChildren = [
      { key: 'antigravity:sw-1', name: 'audit-pet', status: 'waiting', asking: true, swarm: true },
      { key: 'antigravity:sw-2', name: 'core-sessions', status: 'working', tool: 'grep_search', swarm: true },
      { key: 'antigravity:sw-3', name: 'ui-sessions', status: 'working', tool: 'edit_file', swarm: true },
      { key: 'antigravity:sw-4', name: 'verifier', status: 'working', tool: 'run_command', swarm: true },
      { key: 'antigravity:sw-5', name: 'monitor', status: 'working', swarm: true },
    ];
    const swarmTasks = {
      running: [
        { key: 'antigravity:sw-root', kind: 'antigravity', agent: 'Antigravity', title: 'Swarm 改造', project: 'TokenPulse', status: 'waiting', since: Date.now() - 120_000, asking: true, subagents: 5, swarm: true, children: swarmChildren },
        { key: 'claude:c-solo', kind: 'claude', agent: 'Claude Code', title: '单任务无子代理', project: 'demo', status: 'thinking', since: Date.now() - 60_000 },
      ],
      recent: [],
    };
    send({ view: 'quota', theme: 'light', opened: 1004, quota: 75, mood: 'ok', tasks: swarmTasks, account: { kind: 'antigravity', name: 'Antigravity · QA', plan: 'Pro', checkedAt: Date.now(), five: { used: 25, resetAt: 0, high: false }, week: null } });
    await until(() => bjs("document.querySelector('.bb-line')?.textContent === '2 个任务在跑 · 5 个子代理 · 1 个在问你›'"), '额度气泡显示子代理数');
    assert.deepEqual(await bjs("[document.querySelector('.bb-ask').dataset.key, document.querySelector('.bb-ask b').textContent, [...document.querySelectorAll('.bb-run')].map(r => r.dataset.key), document.querySelector('.bb-fresh').textContent]"),
      ['antigravity:sw-root', 'Antigravity 在问你', ['claude:c-solo'], '额度刚刚更新'], '最上面写着谁在问你，其余任务各一行');
    send({ view: 'tasks', theme: 'dark', opened: 1005, tasks: swarmTasks });
    await until(() => bjs("document.documentElement.dataset.theme === 'dark' && document.querySelectorAll('.bb-subtask').length === 4"), '深色任务列表与 4 条子代理行');
    assert.equal(await bjs("document.querySelector('.bb-say').textContent"), '2 个任务在跑（含 5 个子代理）～');
    assert.equal(await bjs("document.querySelector('.bb-task[data-key=\"antigravity:sw-root\"] .bb-sub-tag.swarm')?.textContent"), 'Swarm · 5');
    assert.equal(await bjs("document.querySelector('.bb-task[data-key=\"claude:c-solo\"] .bb-sub-tag')"), null, '无子代理任务不显示子代理标签');
    assert.deepEqual(await bjs("[...document.querySelectorAll('.bb-sublist[data-parent=\"antigravity:sw-root\"] .bb-subtask')].map(r => [r.dataset.key, r.querySelector('.bb-sub-name').textContent, r.querySelector('.bb-sub-chip').textContent])"), [
      ['antigravity:sw-1', 'audit-pet', '在问你'],
      ['antigravity:sw-2', 'core-sessions', 'grep_search'],
      ['antigravity:sw-3', 'ui-sessions', 'edit_file'],
      ['antigravity:sw-4', 'verifier', 'run_command'],
    ]);
    assert.equal(await bjs("document.querySelector('.bb-sub-more')?.textContent"), '+1 更多');
    asked = new Promise(resolve => { const contents = mainOf().webContents, sendFn = contents.send.bind(contents); contents.send = (channel, ...args) => { if (channel === 'open-page') { contents.send = sendFn; resolve(args[0]); } return sendFn(channel, ...args); }; });
    await bjs("document.querySelector('.bb-subtask[data-key=\"antigravity:sw-1\"]').click()");
    assert.deepEqual(await asked, { page: 'sessions', pick: 'antigravity:sw-1' }, '点子代理行直接定位到子代理会话');
    await until(() => !bubble.isVisible(), '点子代理后气泡收起');
    mainOf().hide();
    await delay(500);
    // 重新打开气泡并测 Esc 收起
    deskPetMain.openDeskPetBubble('quota');
    await until(() => bubble.isVisible(), '气泡再出来');
    assert.equal(bubble.isVisible(), true, 'Esc 之前气泡还开着');
    await bjs("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await until(() => !bubble.isVisible(), 'Esc 收起');
    console.log('PASS desk pet UI: the bubble draws 10-cell meters per window, Antigravity Swarm subagent rows (light & dark, +M overflow, child pick), flags stale quota, moves the tail aside and closes on Esc');

    // 鼠标不在上面：8 秒后自己收起
    await js('window.tokenpulse.deskPet.click()');
    await until(() => bubble.isVisible(), '再点开');
    const shownAt = Date.now();
    await until(() => !bubble.isVisible(), '8 秒后自己收起', 12000);
    assert.ok(Date.now() - shownAt >= 7500, '不会太早收起');
    console.log('PASS desk pet UI: the bubble closes by itself after 8 seconds without the mouse on it');

    // 主进程发来的事件和状态
    pet.webContents.send('desk-pet-event', { type: 'celebrate' });
    await until(() => js("document.getElementById('dp-stage').dataset.action === 'celebrate'"), '庆祝');
    pet.webContents.send('desk-pet-state', { pet: 'squirrel', scale: 2, theme: 'dark', fidget: true, badge: true, quota: 0, mood: 'empty', account: 'Claude · A', mode: 'idle', tasks: 0, waiting: 0 });
    await until(() => js("document.getElementById('dp-stage').dataset.mode === 'idle'"), '空闲');
    assert.equal(await js("document.getElementById('dp-hint').textContent"), '额度用完了 · Claude · A');
    assert.equal(await js('document.documentElement.dataset.theme'), 'dark');
    // 活跃子代理提示（仅 subagents > 0 时出现，subagents = 0 保持原文案）
    pet.webContents.send('desk-pet-state', { pet: 'squirrel', scale: 2, theme: 'dark', fidget: true, badge: true, quota: 60, mood: 'ok', account: 'Antigravity', mode: 'work', tasks: 1, waiting: 0, subagents: 2 });
    await until(() => js("document.getElementById('dp-stage').dataset.subagents === '2'"), '子代理数同步到 stage');
    assert.equal(await js("document.getElementById('dp-hint').textContent"), '1 个任务进行中（含 2 个子代理） · Antigravity 剩余 60%');
    pet.webContents.send('desk-pet-state', { pet: 'squirrel', scale: 2, theme: 'dark', fidget: true, badge: true, quota: 60, mood: 'ok', account: 'Antigravity', mode: 'work', tasks: 1, waiting: 0, subagents: 0 });
    await until(() => js("document.getElementById('dp-stage').dataset.subagents === '0'"), '无子代理同步到 stage');
    assert.equal(await js("document.getElementById('dp-hint').textContent"), '1 个任务进行中 · Antigravity 剩余 60%');
    pet.webContents.send('desk-pet-state', { pet: 'squirrel', scale: 2, theme: 'light', fidget: true, badge: true, quota: 40, mood: 'ok', account: '', mode: 'sleep', tasks: 0, waiting: 0 });
    await until(() => js("document.getElementById('dp-stage').dataset.action === 'yawn'"), '睡前打哈欠');
    console.log('PASS desk pet UI: celebrate event, quota-empty hint, theme and the yawn before sleeping');

    // 双击戳一下，不开气泡；连点四下东张西望
    const awake = { pet: 'squirrel', scale: 2, theme: 'light', fidget: false, badge: true, quota: 60, mood: 'ok', account: '', mode: 'idle', tasks: 0, waiting: 0, mini: null };
    pet.webContents.send('desk-pet-state', awake);
    await until(() => js("document.getElementById('dp-stage').dataset.mode === 'idle'"), '醒过来');
    const spot = () => js(`(() => { const c = document.getElementById('dp-canvas'), r = c.getBoundingClientRect(), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      for (let i = Math.floor(d.length / 2 / 4) * 4 + 3; i < d.length; i += 4) if (d[i]) { const p = (i - 3) / 4, x = r.left + (p % c.width + 0.5) * r.width / c.width; if (x > 2 && x < innerWidth - 2) return { x, y: r.top + (Math.floor(p / c.width) + 0.5) * r.height / c.height }; } })()`);
    const tap = async () => { const at = await spot(); await js(`(() => { const s = document.getElementById('dp-stage'), o = { clientX: ${at.x}, clientY: ${at.y}, screenX: 0, screenY: 0, button: 0, buttons: 1, pointerId: 7, bubbles: true }; s.dispatchEvent(new PointerEvent('pointerdown', o)); s.dispatchEvent(new PointerEvent('pointerup', { ...o, buttons: 0 })); })()`); };
    await tap(); await delay(80); await tap();
    await until(() => js("document.getElementById('dp-stage').dataset.action === 'poke'"), '双击：戳一下');
    await delay(600);
    assert.equal(!!bubbleOf()?.isVisible(), false, '双击不开气泡');
    await delay(900);
    for (let i = 0; i < 4; i++) { await tap(); await delay(60); }
    await until(() => js("document.getElementById('dp-stage').dataset.action === 'lookaround'"), '连点四下：东张西望');
    await delay(600);
    assert.equal(!!bubbleOf()?.isVisible(), false, '连点不开气泡');
    console.log('PASS desk pet UI: a double click pokes the pet and four clicks make it look around, without opening the bubble');

    // 电脑一分钟没人动：打哈欠、打盹；有人动了醒过来
    pet.webContents.send('desk-pet-idle', 5);
    await until(() => js("!document.getElementById('dp-stage').dataset.action"), '东张西望做完', 6000);
    pet.webContents.send('desk-pet-idle', 70);
    await until(() => js("document.getElementById('dp-stage').dataset.action === 'yawn' && document.getElementById('dp-stage').dataset.state === 'doze'"), '打哈欠、打盹');
    await until(() => js("document.getElementById('dp-hint').textContent.startsWith('在打盹')"), '提示写在打盹');
    pet.webContents.send('desk-pet-idle', 0);
    await until(() => js("document.getElementById('dp-stage').dataset.action === 'wake' && document.getElementById('dp-stage').dataset.state === 'idle'"), '有人动了：揉眼睛醒来');
    console.log('PASS desk pet UI: after a minute without input the pet yawns and dozes, and wakes when the user is back');

    // 提示音：做完、出错、可能在等你各响各的；挨得太近只响一声；设置里关掉就不响（动作照做）。测试里不真的放声音，记下要放哪个
    await js("window.__sounds = []; window.PulsePetSound.play = kind => (window.__sounds.push(kind), true); true");
    const sounds = () => js('window.__sounds.slice()');
    pet.webContents.send('desk-pet-state', { ...awake, sound: true });
    await until(() => js("!document.getElementById('dp-stage').dataset.action"), '先把手上的动作做完', 6000);
    pet.webContents.send('desk-pet-event', { type: 'alert', kind: 'error' });
    await until(async () => (await sounds()).join() === 'error', '出错：响一声');
    assert.equal(await js("document.getElementById('dp-stage').dataset.action"), 'startle', '出错：吓一跳');
    pet.webContents.send('desk-pet-event', { type: 'celebrate' });
    await delay(300);
    assert.deepEqual(await sounds(), ['error'], '挨得太近：只响一声');
    await delay(1400);
    pet.webContents.send('desk-pet-event', { type: 'celebrate' });
    await until(async () => (await sounds()).join() === 'error,done', '做完：响做完的调子');
    await delay(1600);
    pet.webContents.send('desk-pet-event', { type: 'alert', kind: 'waiting' });
    await until(async () => (await sounds()).join() === 'error,done,waiting', '可能在等你');
    assert.equal(await js("document.getElementById('dp-stage').dataset.action"), 'wave', '在等你：挥手叫你');
    await delay(1600);
    pet.webContents.send('desk-pet-state', { ...awake, sound: false });
    await delay(100);
    pet.webContents.send('desk-pet-event', { type: 'alert', kind: 'error' });
    await until(() => js("document.getElementById('dp-stage').dataset.action === 'startle'"), '关了提示音动作照做');
    await delay(300);
    assert.deepEqual(await sounds(), ['error', 'done', 'waiting'], '关了就不响');
    assert.equal(await js("typeof window.PulsePetSound === 'object' && document.querySelector('script[src=\"pet-sound.js\"]') !== null"), true);
    console.log('PASS desk pet UI: finished, failed and waiting tasks play their own short sounds, close calls play once, and turning sounds off keeps the moves but stays quiet');

    // 单独关掉一种：动作照做、不响；音量按设置
    await js("window.__sounds = []; window.PulsePetSound.play = (kind, volume) => (window.__sounds.push(kind + '@' + volume), true); true");
    await delay(1600);
    pet.webContents.send('desk-pet-state', { ...awake, sound: true, volume: 40, mute: ['ask'] });
    await delay(100);
    pet.webContents.send('desk-pet-event', { type: 'alert', kind: 'ask' });
    await until(() => js("document.getElementById('dp-stage').dataset.action === 'wave'"), '在问你：挥手叫你');
    await delay(300);
    assert.deepEqual(await sounds(), [], '关掉的那种不响');
    await delay(1600);
    pet.webContents.send('desk-pet-state', { ...awake, sound: true, volume: 40, mute: ['done'] });
    await delay(100);
    pet.webContents.send('desk-pet-event', { type: 'alert', kind: 'ask' });
    await until(async () => (await sounds()).join() === 'ask@0.4', '在问你：响「嗯？」，按音量');
    console.log('PASS desk pet UI: each sound can be muted on its own (the pet still waves) and plays at the chosen volume');

    // 问题卡片：会话里写进一个还没回答的 AskUserQuestion → 屏幕右下角弹卡片（测试时在屏幕外），写着问题和选项，不抢焦点
    const askOf = () => live().find(w => w.webContents.getURL().includes('desk-pet-ask.html'));
    const c1 = path.join(claudeDir, 'c-1.jsonl');
    await delay(1600);
    await js('window.__sounds = []');
    fs.appendFileSync(c1, line({ type: 'assistant', timestamp: ago(0), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'ask-1', name: 'AskUserQuestion', input: { questions: [{ header: '方案', question: '额度紧张时用哪种提示？', multiSelect: true, options: [{ label: '分级颜色', description: '按剩余额度变色' }, { label: '弹通知', description: '' }] }] } }] } }) + '\n');
    const askWin = await until(() => { const w = askOf(); return w && w.isVisible() ? w : null; }, '问题卡片', 15000);
    const ajs = code => askWin.webContents.executeJavaScript(code);
    assert.equal(askWin.isFocusable(), false, '卡片不抢焦点');
    await until(() => ajs("document.querySelectorAll('.ak-card').length === 1"), '卡片画出来');
    assert.deepEqual(await ajs("[document.querySelector('.ak-head b').textContent, document.querySelector('.ak-where').textContent, document.querySelector('.ak-say').textContent, document.querySelector('.ak-question').textContent, [...document.querySelectorAll('.ak-opts li')].map(li => li.textContent), document.querySelector('.ak-multi').textContent, document.querySelector('.ak-foot small').textContent]"),
      ['Claude Code', 'demo-app · 额度卡片分级提示', '有个问题想问你', '额度紧张时用哪种提示？', ['1分级颜色按剩余额度变色', '2弹通知'], '可以多选', '回到终端里回答']);
    await until(() => { const b = askWin.getBounds(); return b.width === 332 && b.height > 100; }, '窗口大小 = 卡片 + 描边投影');
    assert.deepEqual(await ajs(`(() => {
      document.querySelector('.ak-where').textContent = 'Claude · Minecraft Fabric 随机附魔怪物组队生存模组完整重构方案';
      document.querySelector('.ak-question').textContent = '1.0.2 在屏幕左上角加了一行「保护 X 点 减伤 Y%」。你在游戏里看到的是哪种情况？';
      document.querySelector('.ak-opts small').textContent = '只显示了普通保护，想把火焰保护、爆炸保护、弹射物保护、摔落缓冲、荆棘这些防御附魔也全部列出来，每种写清楚减伤多少。';
      const card = document.querySelector('.ak-card'), x = document.querySelector('.ak-x').getBoundingClientRect(), ok = document.querySelector('.ak-btn').getBoundingClientRect();
      return [card.offsetWidth, Math.round(card.getBoundingClientRect().right) <= 326, Math.round(x.right) <= 320, Math.round(ok.right) <= 320];
    })()`), [320, true, true, true], '长标题、长问题和长选项说明不会把卡片撑出 320px 宽的窗口，右上角关闭键与右下角按钮完整显示');
    await until(async () => (await sounds()).some(item => item.startsWith('ask@')), '主进程发来「在问你」：响一声').catch(async error => { console.error('heard', await sounds()); throw error; });
    await until(() => js("/1 个在问你/.test(document.getElementById('dp-hint').textContent)"), '悬停提示写着在问你');
    // 点「知道了」：卡片收起；同一个问题不会再弹
    await ajs("document.querySelector('.ak-btn').click()");
    await until(() => !askOf(), '知道了：收起');
    await delay(4500);
    assert.equal(askOf(), undefined, '同一个问题不再弹');
    // 回答了，接着又写好计划等你批准：新卡片
    fs.appendFileSync(c1, [line({ type: 'user', timestamp: ago(0), message: { content: [{ type: 'tool_result', tool_use_id: 'ask-1', content: '分级颜色' }] } }), line({ type: 'assistant', timestamp: ago(0), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'plan-1', name: 'ExitPlanMode', input: { plan: '# 计划\n1. 改额度卡片\n2. 补测试' } }] } })].join('\n') + '\n');
    const planWin = await until(() => { const w = askOf(); return w && w.isVisible() ? w : null; }, '计划卡片', 15000);
    const pjs = code => planWin.webContents.executeJavaScript(code);
    await until(() => pjs("document.querySelector('.ak-card')?.dataset.tool === 'ExitPlanMode'"), '计划卡片画出来');
    assert.deepEqual(await pjs("[document.querySelector('.ak-say').textContent, document.querySelector('.ak-plan').textContent, document.querySelector('.ak-foot small').textContent]"), ['计划写好了，等你批准', '计划1. 改额度卡片2. 补测试', '回到终端里批准或修改']);
    // Antigravity Swarm 子代理提问卡片（深色模式、品牌色、超长 worker 名不撑破 320px）
    planWin.webContents.send('desk-pet-ask', {
      now: Date.now(), theme: 'dark', more: 0,
      cards: [{
        key: 'antigravity:sw-root', kind: 'antigravity', agent: 'Antigravity', title: 'Swarm 改造', project: 'TokenPulse',
        ask: { id: 'sub-ask-1', tool: 'AskUserQuestion', at: Date.now(), from: 'audit-pet-very-long-worker-name-check', swarm: true, questions: [{ header: '确认', question: '是否合入分支？', multi: false, options: [{ label: '合入', description: '' }] }] },
      }],
    });
    await until(() => pjs("document.documentElement.dataset.theme === 'dark' && !!document.querySelector('.ak-head .bb-sub-tag.swarm')"), 'Swarm 子代理提问卡片');
    assert.deepEqual(await pjs(`(() => {
      const card = document.querySelector('.ak-card'), x = document.querySelector('.ak-x').getBoundingClientRect();
      return [
        getComputedStyle(document.querySelector('.bb-kind.antigravity')).backgroundColor,
        document.querySelector('.ak-head .bb-sub-tag.swarm').textContent,
        card.offsetWidth,
        Math.round(x.right) <= 320,
      ];
    })()`), ['rgb(122, 174, 255)', 'Swarm · audit-pet-very-long-worker-name-check', 320, true]);
    // 几个 Agent 一起问、问题又多又长：窗口不出滚动条、不裁边；最新的展开，更早的收成一行，「知道了」一直看得见
    const longOptions = Array.from({ length: 4 }, (_, i) => ({ label: '选项 ' + i, description: '说明文字'.repeat(20) }));
    const askCard = (id, count) => ({ key: 'claude:' + id, kind: 'claude', agent: 'Claude Code', title: '标题', project: 'demo', ask: { id, tool: 'AskUserQuestion', at: Date.now(), questions: Array.from({ length: count }, (_, i) => ({ header: '题' + i, question: '**问题** ' + i, multi: false, options: longOptions })) } });
    planWin.webContents.send('desk-pet-ask', { now: Date.now(), theme: 'light', more: 1, maxHeight: 500, cards: [askCard('new', 4), askCard('old-1', 1), askCard('old-2', 1)] });
    await until(() => pjs("document.querySelectorAll('.ak-card').length === 3"), '三张卡片');
    await until(() => Math.abs(planWin.getBounds().height - 500) <= 1, '窗口停在最大高度（屏幕缩放时差 1 像素）');
    await until(() => pjs("innerHeight >= 499 && document.getAnimations().every(a => a.playState === 'finished')"), '弹出动画播完');
    const fold = () => pjs(`(() => {
      const body = document.querySelector('.ak-content'), ok = document.querySelector('.ak-foot .ak-btn').getBoundingClientRect(), card = document.querySelector('.ak-card:not(.folded)');
      return [[...document.querySelectorAll('.ak-card.folded')].length, card.dataset.key, document.querySelector('.ak-question').textContent, document.querySelector('.ak-more span').textContent,
        document.body.scrollWidth <= innerWidth && document.body.scrollHeight <= innerHeight, ok.bottom <= innerHeight - 6 && ok.right <= 320, body.scrollHeight > body.clientHeight && body.classList.contains('more')];
    })()`);
    assert.deepEqual(await fold(), [2, 'claude:new|new', '问题 0', '4 个提问在等你', true, true, true]);
    await pjs("document.querySelector('.ak-card[data-key=\"claude:old-1|old-1\"] .ak-open').click()");
    assert.equal((await fold())[1], 'claude:old-1|old-1', '点收起的那行换它展开');
    // 在终端里批准了（有了结果）：卡片自己收起
    fs.appendFileSync(c1, line({ type: 'user', timestamp: ago(0), message: { content: [{ type: 'tool_result', tool_use_id: 'plan-1', content: 'approved' }] } }) + '\n');
    await until(() => !askOf(), '回答了：卡片自己收起', 15000);
    console.log('PASS desk pet UI: a pending question pops a card with the question and options (without taking focus), "Got it" puts it away, a plan waiting for approval gets its own card and answering in the terminal closes it');

    // 极简模式：躲在屏幕右边后面探头（以脚为轴往左歪），鼠标移上去探得更出来、打招呼；从边上拖出来恢复
    const prefsNow = () => JSON.parse(fs.readFileSync(path.join(root, 'data', 'prefs.json'), 'utf8'));
    deskPetMain.setDeskPetMini(true);
    assert.equal(prefsNow().deskPetMini, true, '记住极简模式');
    await until(() => js("document.body.classList.contains('mini') && document.getElementById('dp-stage').dataset.mini === 'tuck'"), '贴边藏着');
    const angle = () => js("(() => { const m = new DOMMatrix(getComputedStyle(document.getElementById('dp-stage')).transform); return Math.round(Math.atan2(m.b, m.a) * 180 / Math.PI); })()");
    // 画面上宠物从屏幕右边探出来多宽（CSS 像素）：截窗口，找最左边一列有颜色的（藏起提示条与贴边胶囊，只量宠物像素）
    const outWidth = async () => {
      await js("document.getElementById('dp-hint').style.visibility = 'hidden'; document.getElementById('dp-badge').style.visibility = 'hidden'");
      const image = await pet.webContents.capturePage(), { width, height } = image.getSize(), bits = image.toBitmap(), k = width / (await js('innerWidth'));
      await js("document.getElementById('dp-hint').style.visibility = ''; document.getElementById('dp-badge').style.visibility = ''");
      for (let x = 0; x < width; x++) for (let y = Math.round(34 * k); y < height; y++) if (bits[(y * width + x) * 4 + 3] > 40) return Math.round((width - x) / k);
      return 0;
    };
    await until(async () => await angle() === -18, '平时歪 18 度，只有头探出来');
    const tucked = await outWidth();
    // 测试用的是松鼠：身体 42 格宽，放大两倍是 84 像素；平时探出 62%
    assert.ok(tucked > 84 * 0.45 && tucked < 84 * 0.85, `平时探出一点，实际 ${tucked}`);
    await until(() => js("getComputedStyle(document.getElementById('dp-stage')).transitionDuration !== '0s'"), '探出来有过渡');
    await until(() => js("!document.getElementById('dp-stage').dataset.action"), '揉完眼睛、落地做完', 6000);
    // 从屏幕边往里一格一格移鼠标，碰到宠物就算悬停上了（歪着的宠物要按转回去的位置判断）
    const edge = await js(`(() => { for (let y = innerHeight - 4; y > 40; y -= 4) for (let x = innerWidth - 2; x > innerWidth - 90; x -= 3) {
      document.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y, bubbles: true }));
      if (document.body.classList.contains('hover')) return { x, y }; } return null; })()`);
    assert.ok(edge, '探出来的头能悬停');
    assert.equal(await hover(2, 2), false, '透明的地方不算');
    await hover(edge.x, edge.y);
    await until(() => js("document.getElementById('dp-stage').dataset.mini === 'peek'"), '探出来');
    await until(async () => await angle() === -10, '探出来时身子直一些');
    await until(async () => await outWidth() > tucked + 8, '探得更出来');
    assert.equal(await js("document.getElementById('dp-stage').dataset.action"), 'wave', '打招呼');
    assert.equal(await hover(2, 2), false);
    await until(() => js("document.getElementById('dp-stage').dataset.mini === 'tuck'"), '鼠标移开缩回去');
    deskPetMain.setDeskPetMini(false);
    assert.equal(prefsNow().deskPetMini, false);
    await until(() => js("!document.body.classList.contains('mini') && document.getElementById('dp-stage').dataset.mini === ''"), '退出极简模式');
    deskPetMain.setDeskPetMini(true);
    await until(() => js("document.body.classList.contains('mini')"), '再进极简模式');
    screen.getCursorScreenPoint = () => ({ x: -19000, y: -19000 });
    try {
      await js("window.tokenpulse.deskPet.drag('start')");
      assert.equal(prefsNow().deskPetMini, false, '从边上拽出来：退出极简模式');
      await until(() => js("!document.body.classList.contains('mini')"), '宠物回到窗口中间');
      await js("window.tokenpulse.deskPet.drag('end')");
      await until(() => js("document.getElementById('dp-stage').dataset.action === 'land'"), '落地');
    } finally { screen.getCursorScreenPoint = realCursor; }
    assert.equal(prefsNow().deskPetMini, false, '测试时不按屏幕边自动贴边');
    console.log('PASS desk pet UI: mini mode tucks the pet at the right edge, peeks out with a wave on hover, and dragging it out leaves mini mode');

    // 另外三条边：左边是右边左右翻过来；下边从屏幕底边冒出上半身；上边倒挂着荡秋千。量画面上有颜色的范围（先把提示条与胶囊藏起来）
    const extent = async () => {
      await js("document.getElementById('dp-hint').style.visibility = 'hidden'; document.getElementById('dp-badge').style.visibility = 'hidden'");
      const image = await pet.webContents.capturePage(), { width, height } = image.getSize(), bits = image.toBitmap(), k = width / (await js('innerWidth'));
      await js("document.getElementById('dp-hint').style.visibility = ''; document.getElementById('dp-badge').style.visibility = ''");
      let x0 = width, y0 = height, x1 = -1, y1 = -1;
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (bits[(y * width + x) * 4 + 3] > 40) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      assert.ok(x1 >= 0, '画面上有宠物');
      return { x0: x0 / k, y0: y0 / k, x1: (x1 + 1) / k, y1: (y1 + 1) / k, left: Math.round(x0 / k), top: Math.round(y0 / k), right: Math.round((width - 1 - x1) / k), bottom: Math.round((height - 1 - y1) / k), width: Math.round((x1 - x0 + 1) / k), height: Math.round((y1 - y0 + 1) / k) };
    };
    const badgeMetrics = () => js(`(() => {
      const b = document.getElementById('dp-badge');
      const r = b.getBoundingClientRect();
      const m = new DOMMatrix(getComputedStyle(b).transform);
      return { hidden: b.hidden, inBody: b.parentElement === document.body, a: Math.round(m.a * 100) / 100, b: Math.round(m.b * 100) / 100, left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: innerWidth, h: innerHeight };
    })()`);
    // 在画面范围里一格一格移鼠标，碰到宠物就算悬停上了（翻着、倒着的要按变回去的位置判断）
    const hoverIn = e => js(`(() => { for (let y = ${Math.floor(e.y0)}; y < ${Math.ceil(e.y1)}; y += 3) for (let x = ${Math.floor(e.x0)}; x < ${Math.ceil(e.x1)}; x += 3) {
      document.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y, bubbles: true }));
      if (document.body.classList.contains('hover')) return { x, y }; } return null; })()`);
    const matrix = () => js("(() => { const m = new DOMMatrix(getComputedStyle(document.getElementById('dp-stage')).transform); return { a: Math.round(m.a * 100) / 100, d: Math.round(m.d * 100) / 100 }; })()");
    // 松鼠身体 42 × 48 格，放大两倍是 84 × 96 像素。干活时侧着身跑来跑去、露出多少不固定：量的时候换成空闲的样子
    // （主进程的状态没变就不重发，这份留得住）
    const petModel = require(path.join(appRoot, 'build/core/desk-pet-model.js')), widths = {};
    const edges = {
      right: { away: [2, 2], touches: e => e.right === 0, size: e => e.width, tucked: [84 * 0.45, 84 * 0.85] },
      left: { away: [236, 2], touches: e => e.left === 0, size: e => e.width, tucked: [84 * 0.45, 84 * 0.85] },
      top: { away: [2, 140], touches: e => e.top === 0, size: e => e.height, tucked: [96 * 0.6 * 0.6, 96 * 0.6 * 1.25] },
      bottom: { away: [2, 2], touches: e => e.bottom === 0, size: e => e.height, tucked: [96 * 0.55 * 0.45, 96 * 0.55 * 1.25] },
    };
    for (const [edge, want] of Object.entries(edges)) {
      deskPetMain.setDeskPetMini(true, edge);
      assert.deepEqual([prefsNow().deskPetMini, prefsNow().deskPetEdge], [true, edge], `记住贴${edge}`);
      await until(() => js(`document.body.dataset.edge === '${edge}' && document.getElementById('dp-stage').dataset.mini === 'tuck'`), `贴 ${edge} 藏着`);
      pet.webContents.send('desk-pet-state', { ...awake, mini: petModel.miniPose(edge) });
      await until(() => js("document.getElementById('dp-stage').dataset.mode === 'idle' && !document.getElementById('dp-stage').dataset.action"), '空闲、落地做完', 6000);
      await delay(450);
      const m = await matrix();
      if (edge === 'left') assert.ok(m.a < 0, `左边是翻过来的，实际 ${JSON.stringify(m)}`);
      if (edge === 'top') {
        assert.deepEqual(m, { a: -1, d: -1 }, '上边倒过来');
        assert.equal(await js("getComputedStyle(document.getElementById('dp-stage')).animationName"), 'dp-swing', '倒挂着荡来荡去');
        assert.equal(await js("document.getElementById('dp-hint').style.bottom"), '2px', '提示条放到倒挂着的头下面');
      }
      if (edge === 'bottom') assert.deepEqual(m, { a: 1, d: 1 }, '下边不歪不翻');
      const tucked = await extent();
      assert.ok(want.touches(tucked), `${edge}：宠物从窗口（屏幕）边上露出来，实际 ${JSON.stringify(tucked)}`);
      assert.ok(want.size(tucked) > want.tucked[0] && want.size(tucked) < want.tucked[1], `${edge}：平时只露出一截，实际 ${want.size(tucked)}`);
      widths[edge] = want.size(tucked);
      const spot = await hoverIn(tucked);
      assert.ok(spot, `${edge}：露出来的那截能悬停`);
      if (edge === 'bottom') {
        // 贴底边（任务栏）鼠标路过/悬停绝不自动蹦出或挥手，点击开气泡才探头、关气泡即使仍在悬停也自动缩回
        await delay(280);
        assert.equal(await js("document.getElementById('dp-stage').dataset.mini"), 'tuck', 'bottom：鼠标悬停路过保持稳坐不蹦出');
        assert.equal(await js("document.getElementById('dp-stage').dataset.action"), '', 'bottom：鼠标悬停不误触挥手');
        pet.webContents.send('desk-pet-event', { type: 'bubble', open: true });
        await until(() => js("document.getElementById('dp-stage').dataset.mini === 'peek'"), 'bottom 开气泡正常探出来');
        await delay(450);
        const peeked = await extent();
        assert.ok(want.touches(peeked) && want.size(peeked) > want.size(tucked) + 8, `bottom：开气泡探得更出来，${want.size(tucked)} → ${want.size(peeked)}`);
        pet.webContents.send('desk-pet-event', { type: 'bubble', open: false });
        await until(() => js("document.getElementById('dp-stage').dataset.mini === 'tuck'"), 'bottom 关气泡即使光标未移开也缩回');
        assert.equal(await hover(...want.away), false, '离宠物远的地方不算');
      } else {
        await until(() => js("document.getElementById('dp-stage').dataset.mini === 'peek'"), `${edge} 探出来`);
        await delay(450);
        const peeked = await extent();
        assert.ok(want.touches(peeked) && want.size(peeked) > want.size(tucked) + 8, `${edge}：探得更出来，${want.size(tucked)} → ${want.size(peeked)}`);
        assert.equal(await hover(...want.away), false, '离宠物远的地方不算');
        await until(() => js("document.getElementById('dp-stage').dataset.mini === 'tuck'"), `${edge} 鼠标移开缩回去`);
      }
      deskPetMain.setDeskPetMini(false);
      assert.equal(prefsNow().deskPetMini, false);
      await until(() => js("!document.body.classList.contains('mini') && document.body.dataset.edge === '' && getComputedStyle(document.getElementById('dp-stage')).animationName === 'none'"), `${edge} 退出极简模式`);
    }
    // 位置一样是镜像算的；屏幕缩放 150% 这类非整数倍时，歪着的像素画两边落到物理像素上不一样，差一两个宠物像素
    assert.ok(Math.abs(widths.left - widths.right) <= 4, `左边和右边露出的差不多：${widths.left} / ${widths.right}`);
    assert.equal(await js("Math.round(document.getElementById('dp-stage').getBoundingClientRect().bottom) === innerHeight"), true, '出来以后宠物回到窗口底边');
    // 会话扫描与问答卡片测试已结束：收尾两条临时模拟会话，防止 ~90s 后触发 WAITING_MS 后台事件撞入后段 Live2D 贴边合成测试
    fs.appendFileSync(c1, line({ type: 'assistant', timestamp: ago(0), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } }) + '\n');
    fs.appendFileSync(path.join(day, 'rollout-x-1.jsonl'), line({ type: 'event_msg', timestamp: ago(0), payload: { type: 'task_complete' } }) + '\n');
    assert.equal(pet.isAlwaysOnTop(), true, '一直置顶');
    console.log('PASS desk pet UI: mini mode also works at the left edge (mirrored), the bottom edge (pops up) and the top edge (hangs upside down and swings)');

    // 设置从主窗口改：大小、宠物、透明度都落到宠物窗口上
    const main = mainOf(), mjs = code => main.webContents.executeJavaScript(code);
    await until(() => mjs('typeof window.PulseDeskPet === "object"'), '主窗口加载好');
    await mjs("window.tokenpulse.writePrefs({ deskPetScale: 3, deskPetKind: 'hamster', deskPetOpacity: 70 })");
    await until(() => pet.getBounds().height === 198, '变大');
    await until(() => js("document.getElementById('dp-stage').dataset.pet === 'hamster'"), '换成仓鼠');
    assert.ok(Math.abs(pet.getOpacity() - 0.7) < 0.02, '半透明');
    console.log('PASS desk pet UI: size, pet and opacity follow the settings');

    // 「桌宠」页：总开关、三只内置 + 导入卡、选章鱼、导入自定义宠物
    await mjs("navigate('pet', { force: true })");
    await until(() => mjs("document.querySelectorAll('#page-pet .dps-choice').length === 4"), '三只宠物和导入卡');
    assert.equal(await mjs("document.getElementById('dps-toggle').getAttribute('aria-checked')"), 'true');
    assert.equal(await mjs("document.querySelector('.dps-choice.on').dataset.kind"), 'hamster', '正在用的标出来');
    assert.equal(await mjs("document.getElementById('page-pet').textContent.includes('null')"), false, '没有把空值写成「null」');
    assert.ok(await mjs("document.querySelectorAll('#page-pet canvas').length") >= 4, '有会动的预览');
    // 大小滑块：1×–8×（步进 0.25），拖动实时保存并保持焦点与 DOM 节点不销毁，支持放大到超过旧 3× 上限
    assert.deepEqual(
      await mjs("(() => { const s = document.getElementById('dps-scale'); return [s.type, s.min, s.max, s.step, s.value, document.getElementById('dps-scale-value').textContent]; })()"),
      ['range', '1', '8', '0.25', '3', '3× · 216 × 168'],
      '大小滑块范围与初始读数正确',
    );
    await mjs("(() => { const s = document.getElementById('dps-scale'); window.__scaleNode = s; s.focus(); s.value = '4.5'; s.dispatchEvent(new Event('input', { bubbles: true })); s.dispatchEvent(new Event('change', { bubbles: true })); })()");
    assert.equal(await mjs("document.getElementById('dps-scale-value').textContent"), '4.5× · 324 × 252', '滑块读数实时更新');
    await until(() => JSON.parse(fs.readFileSync(path.join(root, 'data', 'prefs.json'), 'utf8')).deskPetScale === 4.5, '滑块小数倍率写入 prefs.json');
    await until(() => { const b = pet.getBounds(); return b.width === 348 && b.height === 282; }, '窗口宽高随滑块实时放大到 4.5×');
    assert.equal(await mjs("document.getElementById('dps-scale') === window.__scaleNode && document.activeElement === window.__scaleNode"), true, '拖动滑块不重建 DOM、不丢焦点');
    await mjs("window.tokenpulse.writePrefs({ deskPetScale: 3 })");
    await until(() => { const b = pet.getBounds(); return b.width === 240 && b.height === 198; }, '恢复 3× 供后续用例');
    // 提示音开关：关掉存下来；打开时试听一下（测试里记下要放哪个，不真放）
    await mjs("window.__played = []; window.PulsePetSound.play = kind => (window.__played.push(kind), true); true");
    const pickSound = label => mjs(`(async () => { document.getElementById('dps-sound').click(); await new Promise(r => setTimeout(r, 50));
      const item = [...document.querySelectorAll('#option-menu .option-item')].find(b => b.textContent.trim().startsWith('${label}')); item.click(); })()`);
    assert.match(await mjs("document.getElementById('dps-sound').textContent"), /^开/);
    await pickSound('关');
    await until(() => JSON.parse(fs.readFileSync(path.join(root, 'data', 'prefs.json'), 'utf8')).deskPetSound === false, '关掉提示音存下来');
    assert.deepEqual(await mjs('window.__played'), [], '关的时候不试听');
    await pickSound('开');
    await until(() => JSON.parse(fs.readFileSync(path.join(root, 'data', 'prefs.json'), 'utf8')).deskPetSound === true, '打开提示音存下来');
    assert.deepEqual(await mjs('window.__played'), ['done'], '打开时试听一下');
    // 问题卡片开关、音量、每种提示音单独关掉 / 换成自己的音频 / 恢复默认
    const prefsFile = () => JSON.parse(fs.readFileSync(path.join(root, 'data', 'prefs.json'), 'utf8'));
    const pickOption = (id, label) => mjs(`(async () => { document.getElementById('${id}').click(); await new Promise(r => setTimeout(r, 50));
      const item = [...document.querySelectorAll('#option-menu .option-item')].find(b => b.textContent.trim().startsWith('${label}')); item.click(); })()`);
    await pickOption('dps-ask', '不弹');
    await until(() => prefsFile().deskPetAsk === false, '不弹问题卡片存下来');
    await pickOption('dps-ask', '弹出卡片');
    await until(() => prefsFile().deskPetAsk === true, '弹问题卡片存下来');
    // 管理员监听：默认关，能开能关（屏幕外测试不启动监听进程，不会弹授权）
    assert.match(await mjs("document.getElementById('dps-admin-input').textContent"), /^关闭/);
    await pickOption('dps-admin-input', '开启');
    await until(() => prefsFile().deskPetAdminInput === true, '管理员监听存下来');
    await pickOption('dps-admin-input', '关闭');
    await until(() => prefsFile().deskPetAdminInput === false, '关掉管理员监听');
    assert.equal(await mjs("(() => { const r = document.getElementById('dps-admin-input').closest('.setting-block'); return r.scrollWidth <= r.clientWidth + 1; })()"), true, '这一行不溢出');
    // 动画帧率：默认 30，选 120 存下来并送到宠物窗口，再改回 30
    assert.match(await mjs("document.getElementById('dps-fps').textContent"), /^30 帧/);
    await pickOption('dps-fps', '120 帧');
    await until(() => prefsFile().deskPetFps === 120, '120 帧存下来');
    await until(() => js('window.__petFrameCap.fps === 120'), '宠物窗口换成 120 帧上限');
    await pickOption('dps-fps', '30 帧');
    await until(() => prefsFile().deskPetFps === 30, '改回 30 帧');
    await until(() => js('window.__petFrameCap.fps === 30'), '宠物窗口回到 30 帧上限');
    await pickOption('dps-volume', '50%');
    await until(() => prefsFile().deskPetVolume === 50, '音量存下来');
    assert.deepEqual(await mjs("[...document.querySelectorAll('.dps-sound')].map(row => row.dataset.kind)"), ['done', 'ask', 'waiting', 'error', 'empty']);
    await mjs("document.querySelector('[data-mute=waiting]').click()");
    await until(() => prefsFile().deskPetMute?.join() === 'waiting', '单独关掉「可能在等你」');
    await until(() => mjs("document.querySelector('.dps-sound[data-kind=waiting]').classList.contains('muted') && document.querySelector('[data-play=waiting]').disabled"), '关掉的那一行变灰、不能试听');
    // 换成自己的音频：一段 0.1 秒的 WAV（Chromium 解得出来）
    const wavFile = path.join(root, 'ding.wav'), samples = 800, wav = Buffer.alloc(44 + samples * 2);
    wav.write('RIFF', 0, 'latin1'); wav.writeUInt32LE(36 + samples * 2, 4); wav.write('WAVEfmt ', 8, 'latin1'); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36, 'latin1'); wav.writeUInt32LE(samples * 2, 40);
    for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(Math.sin(i / 4) * 8000), 44 + i * 2);
    fs.writeFileSync(wavFile, wav);
    const pickFolder = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [wavFile] });
    try {
      await mjs("window.__played = []; document.querySelector('[data-pick=done]').click()");
      await until(() => mjs("document.querySelector('.dps-sound[data-kind=done] small.mine')?.textContent === '自己的音频：ding.wav'"), '换成自己的音频');
      await until(() => mjs("window.PulsePetSound.hasCustom('done') && window.__played.join() === 'done'"), '设置页解码好、试听一下');
      assert.ok(fs.existsSync(path.join(root, 'data', 'pet-sounds', 'done.wav')), '复制到数据目录');
      await until(() => js("window.PulsePetSound.hasCustom('done')"), '桌宠窗口也换上了');
    } finally { dialog.showOpenDialog = pickFolder; }
    await mjs("document.querySelector('[data-reset=done]').click()");
    await until(() => mjs("!document.querySelector('[data-reset=done]') && !window.PulsePetSound.hasCustom('done')"), '恢复默认');
    await until(() => js("!window.PulsePetSound.hasCustom('done')"), '桌宠窗口也恢复默认');
    assert.equal(fs.existsSync(path.join(root, 'data', 'pet-sounds', 'done.wav')), false);
    assert.equal(await mjs("document.getElementById('page-title').textContent"), '额度和任务，看一眼桌面就知道');
    await mjs("document.querySelector('.dps-choice[data-kind=octopus] .dps-pick').click()");
    await until(() => js("document.getElementById('dp-stage').dataset.pet === 'octopus'"), '换成章鱼');
    await mjs("document.getElementById('dps-import').click()");
    await until(() => mjs("document.querySelectorAll('.dps-choice[data-kind^=pet-]').length === 1"), '导入的宠物出现在列表里');
    await until(() => js("document.getElementById('dp-stage').dataset.pet.startsWith('pet-') && !document.getElementById('dp-img').hidden && document.getElementById('dp-img').src.startsWith('data:image/')"), '桌宠换成自定义的图');
    await until(() => js("document.getElementById('dp-badge').hidden === false && document.getElementById('dp-canvas').hidden"), '自定义宠物有额度标签');
    // 额度紧张：自定义宠物和内置的一样，平时用 idle 图，隔一阵紧张一下才换 tight 图（以前一直放 tight 图，看着一直在冒汗）
    const custom = await js("document.getElementById('dp-stage').dataset.pet");
    pet.webContents.send('desk-pet-state', { pet: custom, scale: 3, theme: 'light', fidget: false, badge: true, sound: false, quota: 60, mood: 'ok', account: '', mode: 'work', tasks: 1, waiting: 0, subagents: 2, mini: null });
    await until(() => js("document.getElementById('dp-badge').textContent === '60% · 1+2'"), '自定义宠物徽章显示活跃子代理数');
    pet.webContents.send('desk-pet-state', { pet: custom, scale: 3, theme: 'light', fidget: false, badge: true, sound: false, quota: 60, mood: 'ok', account: '', mode: 'work', tasks: 1, waiting: 0, subagents: 0, mini: null });
    await until(() => js("document.getElementById('dp-badge').textContent === '60% · 1'"), '无子代理时自定义宠物徽章保持原文案');
    // 自定义宠物双额度池徽章：两条原生 <progress> 进度条（Gemini 85% + Claude 0%）+ 任务数 + 双池悬停提示
    pet.webContents.send('desk-pet-state', {
      pet: custom, scale: 3, theme: 'light', fidget: false, badge: true, sound: false,
      quota: 85, mood: 'ok', account: 'Antigravity', mode: 'work', tasks: 1, waiting: 0, subagents: 2, mini: null,
      pools: [
        { id: 'pool:gemini', label: 'Gemini', quota: 85, mood: 'ok' },
        { id: 'pool:3p', label: 'Claude / GPT', quota: 0, mood: 'empty' },
      ],
    });
    await until(() => js("document.getElementById('dp-badge').classList.contains('multi') && document.querySelectorAll('#dp-badge .dp-pool-row').length === 2"), '自定义宠物双池徽章渲染两条额度条');
    assert.deepEqual(await js("[...document.querySelectorAll('#dp-badge .dp-pool-row')].map(r => [r.dataset.pool, r.querySelector('.dp-pool-name').textContent, r.querySelector('progress.dp-bar').value, r.querySelector('.dp-pool-pct').textContent, r.classList.contains('empty')])"), [
      ['pool:gemini', 'Gemini', 85, '85%', false],
      ['pool:3p', 'Claude', 0, '0%', true],
    ], '双池徽章展示 Gemini 85% 与 Claude 0% 两条独立进度条');
    assert.equal(await js("document.querySelector('#dp-badge .dp-pool-tasks')?.textContent"), '1+2');
    assert.equal(await js("document.getElementById('dp-hint').textContent"), '1 个任务进行中（含 2 个子代理） · Antigravity Gemini 85% · Claude / GPT 0%');
    pet.webContents.send('desk-pet-state', { pet: custom, scale: 3, theme: 'light', fidget: false, badge: true, sound: false, quota: 12, mood: 'tight', account: '', mode: 'idle', tasks: 0, waiting: 0, mini: null });
    await until(() => js("document.getElementById('dp-stage').dataset.image === 'idle'"), '紧张时平时照常待着');
    await until(() => js("document.getElementById('dp-stage').dataset.image === 'tight'"), '隔一阵紧张一下', 5000);
    // 动图 tight：解码后由动作图画布放（<img> 收起）；状态切换不做淡入淡出，没有快照层
    await until(() => js("document.getElementById('dp-stage').dataset.image === 'tight' && !document.getElementById('dp-anim').hidden && document.getElementById('dp-img').hidden && document.getElementById('dp-anim').width > 0"), '动图改用动作图画布播放', 3000);
    assert.equal(await js("document.getElementById('dp-xfade')"), null, '不再有切换淡出快照层');
    assert.equal(await js("getComputedStyle(document.getElementById('dp-anim')).pointerEvents"), 'none', '补帧画布不拦鼠标');
    await until(() => js("document.getElementById('dp-stage').dataset.image === 'idle'"), '两三秒后恢复平静', 5000);
    await until(() => js("document.getElementById('dp-anim').hidden && !document.getElementById('dp-img').hidden"), '静态 idle 回到 <img>');
    deskPetMain.pushDeskPet(true);
    // 自定义宠物是 <img>：浏览器不能把图片拖走（以前按住一拖是拖出一张图片的虚影），按住拖动拖的是宠物窗口
    assert.deepEqual(await js("(() => { const i = document.getElementById('dp-img'), s = getComputedStyle(i), e = new DragEvent('dragstart', { bubbles: true, cancelable: true }); i.dispatchEvent(e); return [i.draggable, s.pointerEvents, s.webkitUserDrag, e.defaultPrevented]; })()"), [false, 'none', 'none', true]);
    let pointer = { x: -19000, y: -19000 };
    screen.getCursorScreenPoint = () => ({ ...pointer });
    try {
      const before = pet.getBounds();
      await js(`(() => { const s = document.getElementById('dp-stage'), r = s.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
        const at = el => document.elementFromPoint(x, y) === el;
        if (!at(s)) throw new Error('图片中间点下去应当落在 stage 上');
        s.dispatchEvent(new PointerEvent('pointerdown', { clientX: x, clientY: y, screenX: 100, screenY: 100, button: 0, buttons: 1, pointerId: 9, bubbles: true }));
        s.dispatchEvent(new PointerEvent('pointermove', { clientX: x + 30, clientY: y + 10, screenX: 130, screenY: 110, buttons: 1, pointerId: 9, bubbles: true })); })()`);
      await until(() => js("document.body.classList.contains('dragging') && document.getElementById('dp-stage').dataset.action === 'drag'"), '自定义宠物拖得动');
      pointer = { x: -19000 + 60, y: -19000 + 20 };
      await until(() => { const b = pet.getBounds(); return b.x !== before.x || b.y !== before.y; }, '窗口跟着光标走');
      await js("document.getElementById('dp-stage').dispatchEvent(new PointerEvent('pointerup', { pointerId: 9, bubbles: true }))");
      await until(() => js("!document.body.classList.contains('dragging')"), '松手');
    } finally { screen.getCursorScreenPoint = realCursor; }
    assert.match(await mjs("document.querySelector('.dps-choice[data-kind^=pet-] b').textContent"), /^测试猫$/);
    // 删除要点两下；删掉正在用的那只，回到松鼠
    await mjs("document.querySelector('.dps-remove').click()");
    assert.equal(await mjs("document.querySelector('.dps-remove').textContent"), '再点一次删除');
    await mjs("document.querySelector('.dps-remove').click()");
    await until(() => mjs("document.querySelectorAll('.dps-choice[data-kind^=pet-]').length === 0"), '删掉了');
    await until(() => js("document.getElementById('dp-stage').dataset.pet === 'squirrel'"), '回到松鼠');
    console.log('PASS desk pet UI: the Desk pet page toggles, previews and switches pets, imports a custom pet (shown with a quota badge) and deletes it with a double click');

    // 主题包（Clawd on Desk 格式）：用自己画的方块小人测试。导入后 SVG 画在 Shadow DOM 里，动画自带的 CSS 生效；
    // 眼睛跟着鼠标、思考和跑工具分开、多任务换姿势、在问你、绕两圈转晕、双击、出错都换对应的动画
    const themeDir = path.join(root, 'cube-theme');
    fs.mkdirSync(path.join(themeDir, 'assets'), { recursive: true });
    const cube = (color, extra = '') => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-10 -10 40 40" width="500" height="500"><defs><style>#eyes-js, #body-js { transition: transform 0.2s ease-out; } .bob { animation: bob 1s infinite; } @keyframes bob { 50% { transform: translateY(1px); } }</style></defs>${extra}<g id="shadow-js"><rect x="2" y="18" width="16" height="1" opacity=".4"/></g><g id="body-js"><g class="bob"><rect x="2" y="6" width="16" height="12" fill="${color}"/><g id="eyes-js"><rect x="6" y="10" width="2" height="2"/><rect x="12" y="10" width="2" height="2"/></g></g></g></svg>`;
    const cubeFiles = { 'idle.svg': cube('#e9a'), 'think.svg': cube('#9ae'), 'work.svg': cube('#9e9'), 'busy.svg': cube('#ee9'), 'ask.svg': cube('#fc6'), 'oops.svg': cube('#f66', '<script>window.__hacked = 1</script><rect onclick="window.__hacked = 2" width="1" height="1"/>'), 'dizzy.svg': cube('#c9f'), 'poke.svg': cube('#f9c'), 'drag.svg': cube('#aaa'),
      'juggle.svg': cube('#6cf'), 'look.svg': cube('#cf6'), 'mi.svg': cube('#e9a'), 'me.svg': cube('#9cc'), 'mp.svg': cube('#c9c') };
    for (const [name, content] of Object.entries(cubeFiles)) fs.writeFileSync(path.join(themeDir, 'assets', name), content);
    fs.writeFileSync(path.join(themeDir, 'theme.json'), JSON.stringify({
      schemaVersion: 1, name: '方块', author: 'QA', viewBox: { x: -10, y: -10, width: 40, height: 40 }, layout: { contentBox: { x: 0, y: 4, width: 20, height: 16 }, centerX: 10, baselineY: 19 },
      eyeTracking: { enabled: true, states: ['idle', 'mini-idle'], maxOffset: 2, bodyScale: 0.5, shadowStretch: 0.2, shadowShift: 0.5, ids: { eyes: 'eyes-js', body: 'body-js', shadow: 'shadow-js' } },
      states: { idle: ['idle.svg'], thinking: ['think.svg'], working: ['work.svg'], notification: ['ask.svg'], error: ['oops.svg'], dizzy: ['dizzy.svg'] },
      workingTiers: [{ minSessions: 2, file: 'busy.svg' }], jugglingTiers: [{ minSessions: 1, file: 'juggle.svg' }], reactions: { drag: { file: 'drag.svg' }, double: { files: ['poke.svg'], duration: 2000 } },
      idleAnimations: [{ file: 'look.svg', duration: 1500 }],
      timings: { autoReturn: { dizzy: 2500, error: 2000 }, mouseIdleTimeout: 3000 }, hitBoxes: { default: { x: 2, y: 6, w: 16, h: 12 } },
      miniMode: { supported: true, offsetRatio: 0.5, peek: { offsetRatio: 0.25 }, timings: { autoReturn: { 'mini-enter': 800, 'mini-peek': 700 } }, states: { 'mini-idle': ['mi.svg'], 'mini-enter': ['me.svg'], 'mini-peek': ['mp.svg'] } },
    }));
    // 真鼠标别来捣乱：主进程看到的光标固定住（不变就不发），鼠标位置全由测试发
    screen.getCursorScreenPoint = () => ({ x: -19000, y: -19000 });
    const pickTheme = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [themeDir] });
    try {
      await mjs("document.getElementById('dps-import').click()");
      await until(() => mjs("document.querySelectorAll('.dps-choice[data-kind^=pet-]').length === 1"), '主题包出现在列表里');
    } finally { dialog.showOpenDialog = pickTheme; }
    assert.match(await mjs("document.querySelector('.dps-choice[data-kind^=pet-] small').textContent"), /^作者：QA$/);
    assert.match(await mjs("document.querySelector('.dps-choice[data-kind^=pet-] img').src"), /^data:image\/svg\+xml;base64,/, '设置页预览用 idle');
    const themeId = await mjs("document.querySelector('.dps-choice[data-kind^=pet-]').dataset.kind");
    const sroot = "document.getElementById('dp-svg').shadowRoot";
    await until(() => js(`document.getElementById('dp-stage').dataset.pet === '${themeId}' && !document.getElementById('dp-svg').hidden && !!${sroot}.querySelector('svg')`), '桌宠换成主题包，SVG 画在 Shadow DOM 里');
    assert.deepEqual(await js("['dp-canvas', 'dp-img'].map(id => document.getElementById(id).hidden)"), [true, true]);
    const idleView = { pet: themeId, scale: 3, theme: 'light', fidget: false, badge: false, sound: false, quota: 60, mood: 'ok', account: '', mode: 'idle', phase: null, tasks: 0, waiting: 0, asking: 0, mini: null };
    pet.webContents.send('desk-pet-state', idleView);
    await until(() => js("document.getElementById('dp-stage').dataset.image === 'idle.svg'"), '待机动画');
    assert.equal(await js(`getComputedStyle(${sroot}.querySelector('.bob')).animationName`), 'bob', '动画自带的 CSS 生效（只在 Shadow DOM 里）');
    // 限帧：主题 SVG 的无限动画被接管（暂停、手动推进），不跟着显示器刷新率（用户的 300 Hz 屏）每秒重画几百次
    const measureCap = () => js(`new Promise(resolve => {
      const bob = ${sroot}.querySelector('.bob').getAnimations()[0];
      if (!bob) return resolve(null);
      const seen = new Set(), from = performance.now();
      const tick = () => { seen.add(bob.currentTime); if (performance.now() - from < 1000) requestAnimationFrame(tick); else resolve({ state: bob.playState, steps: seen.size, fps: window.__petFrameCap.fps, running: window.__petFrameCap.running }); };
      setTimeout(() => requestAnimationFrame(tick), 100);
    })`);
    // 空闲降帧（0.4.7）：待机、鼠标 1.5 秒没动时只按 15 帧推进（上限仍是设置的 30）
    await until(() => js('window.__petFrameCap.running === 15'), '待机且鼠标不动：降到 15 帧');
    const cap = await measureCap();
    assert.ok(cap, '主题的无限动画存在');
    assert.equal(cap.state, 'paused', '动画已被接管（暂停后手动推进）');
    assert.equal(cap.fps, 30);
    assert.equal(cap.running, 15, '待机时按空闲帧率推进');
    assert.ok(cap.steps >= 8 && cap.steps <= 22, `待机 1 秒里动画时间只推进了约 15 次（实际 ${cap.steps} 次），动画仍在走、但不按刷新率重画`);
    // 鼠标一动：眼睛要跟着转，马上回到设置的 30 帧；停下 1.5 秒后再降回 15 帧
    pet.webContents.send('desk-pet-cursor', { x: 60, y: -10 });
    await until(() => js('window.__petFrameCap.running === 30'), '鼠标在动：回到设置的 30 帧');
    await until(() => js('window.__petFrameCap.running === 15'), '鼠标停下：降回空闲 15 帧', 5000);
    // 干活时不降帧
    pet.webContents.send('desk-pet-state', { ...idleView, mode: 'work', tasks: 1 });
    await until(() => js('window.__petFrameCap.running === 30'), '干活时按设置的 30 帧');
    pet.webContents.send('desk-pet-state', idleView);
    await until(() => js("document.getElementById('dp-stage').dataset.image === 'idle.svg'"), '回到待机动画');
    // 设置里改成 60 帧：状态里带上 fps，宠物窗口跟着换上限；改回 30
    pet.webContents.send('desk-pet-state', { ...idleView, fps: 60 });
    await until(() => js('window.__petFrameCap.fps === 60'), '帧率上限换成 60');
    pet.webContents.send('desk-pet-state', { ...idleView, fps: 999 });
    await until(() => js('window.__petFrameCap.fps === 30'), '不认识的帧率回到 30');
    assert.equal(await js(`getComputedStyle(${sroot}.getElementById('eyes-js')).transitionDuration`), '0.06s', '跟随用的元素：自带的 0.2 秒过渡换成很短的，不拖尾');
    assert.equal(await js("getComputedStyle(document.body).transitionDuration"), '0s', '不影响外面');
    // 身体画在舞台底边中间附近、大小按身体框放大（先让它看正前方：身体会跟着眼睛挪）
    pet.webContents.send('desk-pet-cursor', { x: 0, y: 0 });
    // 跟随有 60 毫秒的过渡：等它走完再量
    await delay(150);
    const bodyRect = await js(`(() => { const r = ${sroot}.querySelector('svg rect[fill]').getBoundingClientRect(), s = document.getElementById('dp-stage').getBoundingClientRect(); return { w: r.width, h: r.height, cx: r.left + r.width / 2 - s.left - s.width / 2, bottom: s.bottom - r.bottom, x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    assert.ok(Math.abs(bodyRect.w - 16 * 8.64) < 3 && Math.abs(bodyRect.cx) < 2 && bodyRect.bottom > 0 && bodyRect.bottom < 20, `身体的位置和大小 ${JSON.stringify(bodyRect)}`);
    assert.equal(await hover(bodyRect.x, bodyRect.y), true, '身体上算悬停');
    assert.equal(await hover(2, 2), false, '透明的地方不算');
    // 眼睛跟着鼠标：鼠标在右边远处，眼睛挪满 maxOffset（2），身体跟着挪一半，影子往右拉长。
    // 收到位置就画好，不等下一帧慢慢挪：紧跟着的这次检查（同一条 IPC 通道，排在后面）就已经到位
    pet.webContents.send('desk-pet-cursor', { x: 400, y: 0 });
    assert.equal(await js(`${sroot}.getElementById('eyes-js').style.transform`), 'translate(2px, 0px)', '眼睛立刻往右看');
    assert.equal(await js(`${sroot}.getElementById('body-js').style.transform`), 'translate(1px, 0px)');
    assert.match(await js(`${sroot}.getElementById('shadow-js').style.transform`), /^translate\(1px, 0px\) scaleX\(1\.2\)$/);
    pet.webContents.send('desk-pet-cursor', { x: -400, y: 300 });
    assert.equal(await js(`${sroot}.getElementById('eyes-js').style.transform`), 'translate(-2px, 1px)', '眼睛立刻往左下看（竖着只挪一半）');
    // 思考、跑工具、多任务、在问你
    pet.webContents.send('desk-pet-state', { ...idleView, mode: 'work', phase: 'thinking', tasks: 1 });
    await until(() => js("document.getElementById('dp-stage').dataset.image === 'think.svg' && document.getElementById('dp-stage').dataset.phase === 'thinking'"), '在想');
    assert.equal(await js(`${sroot}.getElementById('eyes-js').style.transform`), '', '不是待机动画：眼睛不跟');
    pet.webContents.send('desk-pet-state', { ...idleView, mode: 'work', phase: 'tool', tasks: 1 });
    await until(() => js("document.getElementById('dp-stage').dataset.image === 'work.svg'"), '跑工具');
    pet.webContents.send('desk-pet-state', { ...idleView, mode: 'work', phase: 'tool', tasks: 2 });
    await until(() => js("document.getElementById('dp-stage').dataset.image === 'busy.svg'"), '两个任务：更忙的姿势');
    pet.webContents.send('desk-pet-state', { ...idleView, mode: 'work', phase: 'waiting', tasks: 1, waiting: 1, asking: 1 });
    await until(() => js("document.getElementById('dp-stage').dataset.image === 'ask.svg'"), '在问你');
    // 出错：换出错的动画；SVG 里的脚本、事件属性早在导入时去掉了
    pet.webContents.send('desk-pet-state', idleView);
    await until(() => js("document.getElementById('dp-stage').dataset.image === 'idle.svg'"), '回到待机');
    pet.webContents.send('desk-pet-event', { type: 'alert', kind: 'error' });
    await until(() => js("document.getElementById('dp-stage').dataset.action === 'error' && document.getElementById('dp-stage').dataset.image === 'oops.svg'"), '出错的动画');
    assert.deepEqual(await js(`[!!${sroot}.querySelector('script'), !!${sroot}.querySelector('[onclick]'), window.__hacked ?? null]`), [false, false, null], '没有脚本');
    await until(() => js("!document.getElementById('dp-stage').dataset.action"), '出错的动画按主题写的 2 秒放完', 4000);
    // 鼠标绕着转两圈：晕
    for (let k = 0; k <= 36; k++) { const a = k * Math.PI / 8; pet.webContents.send('desk-pet-cursor', { x: Math.round(Math.cos(a) * 110), y: Math.round(Math.sin(a) * 110) }); await delay(30); }
    await until(() => js("document.getElementById('dp-stage').dataset.action === 'dizzy' && document.getElementById('dp-stage').dataset.image === 'dizzy.svg'"), '转晕了');
    await until(() => js("!document.getElementById('dp-stage').dataset.action"), '晕 2.5 秒后恢复', 5000);
    // 双击：主题的双击反应
    const tapAt = async () => { await js(`(() => { const s = document.getElementById('dp-stage'), o = { clientX: ${bodyRect.x}, clientY: ${bodyRect.y}, screenX: 0, screenY: 0, button: 0, buttons: 1, pointerId: 11, bubbles: true }; s.dispatchEvent(new PointerEvent('pointerdown', o)); s.dispatchEvent(new PointerEvent('pointerup', { ...o, buttons: 0 })); })()`); };
    await tapAt(); await delay(80); await tapAt();
    await until(() => js("document.getElementById('dp-stage').dataset.action === 'poke' && document.getElementById('dp-stage').dataset.image === 'poke.svg'"), '双击反应');
    console.log('PASS desk pet UI: a Clawd on Desk format theme imports, draws its sanitized SVG in a shadow root with its own CSS, follows the mouse with its eyes, separates thinking from tool work, gets dizzy from circling and plays its reactions');

    // 第二期：子代理在跑换「同时忙好几件」；鼠标不动一阵放随机待机；极简模式用主题自己的探头动画
    await until(() => js("!document.getElementById('dp-stage').dataset.action"), '双击反应放完', 4000);
    pet.webContents.send('desk-pet-state', { ...idleView, mode: 'work', phase: 'thinking', tasks: 1, subagents: 2 });
    await until(() => js("document.getElementById('dp-stage').dataset.image === 'juggle.svg'"), '有子代理在跑');
    pet.webContents.send('desk-pet-state', { ...idleView, fidget: true });
    await until(() => js("document.getElementById('dp-stage').dataset.image === 'idle.svg'"), '回到待机');
    await until(() => js("document.getElementById('dp-stage').dataset.action === 'idle:0' && document.getElementById('dp-stage').dataset.image === 'look.svg'"), '鼠标 3 秒没动：随机待机', 25000);
    await until(() => js("document.getElementById('dp-stage').dataset.image === 'idle.svg'"), '按主题写的 1.5 秒放完', 4000);
    pet.webContents.send('desk-pet-state', { ...idleView, fidget: true, mini: { tuck: { tilt: 30, show: 0.55 }, peek: { tilt: 20, show: 0.75 } } });
    await until(() => js("document.getElementById('dp-stage').dataset.action === 'miniEnter' && document.getElementById('dp-stage').dataset.image === 'me.svg'"), '钻进屏幕边：mini-enter');
    await until(() => js("document.getElementById('dp-stage').dataset.image === 'mi.svg'"), '放完换 mini-idle', 4000);
    assert.equal(await js("document.getElementById('dp-stage').style.transform"), 'none', '主题自己画了探头的样子：不歪');
    // 画面宽度的一半（offsetRatio）藏在窗口右边外面
    const svgBox = () => js(`(() => { const r = ${sroot}.querySelector('svg').getBoundingClientRect(); return { left: r.left, top: r.top, w: r.width, h: r.height, edge: innerWidth }; })()`);
    await delay(400);
    const tuckBox = await svgBox();
    assert.ok(Math.abs(tuckBox.left + tuckBox.w / 2 - tuckBox.edge) < 2, `藏一半 ${JSON.stringify(tuckBox)}`);
    pet.webContents.send('desk-pet-cursor', { x: -300, y: 0 });
    assert.equal(await js(`${sroot}.getElementById('eyes-js').style.transform`), 'translate(-2px, 0px)', 'mini-idle 写在 eyeTracking.states 里：眼睛跟着');
    // 鼠标移到露出来的身子上：探出来（mini-peek），往外滑画面宽度的 25%；放够 0.7 秒没有 mini-peek-hold 回 mini-idle
    assert.equal(await hover(tuckBox.left + (6 + 10) / 40 * tuckBox.w, tuckBox.top + (12 + 10) / 40 * tuckBox.h), true, '露出来的身子能悬停');
    await until(() => js("document.getElementById('dp-stage').dataset.mini === 'peek' && document.getElementById('dp-stage').dataset.image === 'mp.svg'"), '探头 mini-peek');
    assert.notEqual(await js("document.getElementById('dp-stage').dataset.action"), 'wave', '主题的探头动画自己会打招呼，不另外挥手');
    await delay(450);
    const peekBox = await svgBox();
    assert.ok(Math.abs(tuckBox.left - peekBox.left - 0.25 * tuckBox.w) < 2, `往外滑 25% ${JSON.stringify([tuckBox, peekBox])}`);
    await until(() => js("document.getElementById('dp-stage').dataset.image === 'mi.svg'"), '探头放完回 mini-idle', 3000);
    assert.equal(await hover(2, 2), false);
    await until(() => js("document.getElementById('dp-stage').dataset.mini === 'tuck'"), '鼠标移开缩回去');
    pet.webContents.send('desk-pet-state', idleView);
    await until(() => js("document.getElementById('dp-stage').dataset.image === 'idle.svg' && !document.body.classList.contains('mini')"), '退出极简模式');
    console.log('PASS desk pet UI: theme phase 2 — subagents switch to the juggling pose, a resting mouse plays the theme\'s idle animations, and mini mode uses the theme\'s own enter / idle / peek animations at its own offsets');

    // 键鼠互动桌面 + 方案 A 融合 + 输密码捂眼 + 开关控制（用主题包验证 Clawd 同款适配）
    {
      const deskIdle = { ...idleView, desk: true, privacy: false };
      pet.webContents.send('desk-pet-state', deskIdle);
      await until(() => js("window.__petDesk.state().visible === true && document.getElementById('dp-stage').dataset.desk === 'idle'"), '开启键鼠桌面后空闲态显示极简桌面');
      // 额度/任务角标居中浮在舞台正上方留白区，零像素遮挡宠物五官、耳朵、头发与键鼠桌面，且完整留在窗口内不裁切
      pet.webContents.send('desk-pet-state', { ...deskIdle, badge: true });
      await until(() => js("!document.getElementById('dp-badge').hidden && document.getElementById('dp-badge').getBoundingClientRect().height > 0"), '单池额度角标可见');
      const badgeCheck = await js(`(() => {
        const sr = document.getElementById('dp-stage').getBoundingClientRect();
        const br = document.getElementById('dp-badge').getBoundingClientRect();
        return {
          top: Math.round(br.top),
          bottom: Math.round(br.bottom),
          stageTop: Math.round(sr.top),
          left: Math.round(br.left),
          right: Math.round(br.right),
          winW: window.innerWidth,
          width: Math.round(br.width),
          height: Math.round(br.height),
        };
      })()`);
      assert.ok(
        badgeCheck.width > 0 && badgeCheck.height > 0 && badgeCheck.height <= 26 && badgeCheck.bottom <= badgeCheck.stageTop && badgeCheck.top >= 0 && badgeCheck.left >= 0 && badgeCheck.right <= badgeCheck.winW,
        `额度标签应位于舞台上方留白区且不裁切：${JSON.stringify(badgeCheck)}`,
      );
      // 双池 + 任务数角标在 240px 窗口宽下同样单行居中不越界、零遮挡
      pet.webContents.send('desk-pet-state', {
        ...deskIdle,
        badge: true,
        tasks: 1,
        subagents: 2,
        pools: [
          { id: 'pool:gemini', label: 'Gemini', quota: 63, mood: 'ok' },
          { id: 'pool:3p', label: 'Claude / GPT', quota: 100, mood: 'ok' },
        ],
      });
      await until(() => js("!document.getElementById('dp-badge').hidden && document.getElementById('dp-badge').classList.contains('multi') && document.getElementById('dp-badge').classList.contains('has-tasks')"), '双池带任务角标就绪');
      const multiCheck = await js(`(() => {
        const sr = document.getElementById('dp-stage').getBoundingClientRect();
        const br = document.getElementById('dp-badge').getBoundingClientRect();
        return { top: Math.round(br.top), bottom: Math.round(br.bottom), stageTop: Math.round(sr.top), left: Math.round(br.left), right: Math.round(br.right), winW: window.innerWidth, width: Math.round(br.width), height: Math.round(br.height) };
      })()`);
      assert.ok(
        multiCheck.width > 0 && multiCheck.height > 0 && multiCheck.height <= 26 && multiCheck.bottom <= multiCheck.stageTop && multiCheck.top >= 0 && multiCheck.left >= 0 && multiCheck.right <= multiCheck.winW,
        `双池带任务角标应单行浮在宠物头顶上方且不裁切：${JSON.stringify(multiCheck)}`,
      );
      pet.webContents.send('desk-pet-state', deskIdle);
      await until(() => js("document.getElementById('dp-badge').hidden"), '恢复隐藏角标');
      // 主题包播放随机待机动画期间：按方案 A 保留桌前键鼠、隐藏前景接管手、绝不出现悬空手；用户一打字立刻打断待机动画回到站姿
      pet.webContents.send('desk-pet-state', { ...deskIdle, fidget: true });
      await until(() => js("document.getElementById('dp-stage').dataset.action === 'idle:0' && document.getElementById('dp-stage').dataset.image === 'look.svg'"), '空闲超时播随机待机', 36000);
      const fidgetDesk = await js('window.__petDesk.state()');
      assert.equal(fidgetDesk.visible, true, '随机待机期间按方案 A 保留桌前键鼠');
      assert.equal(fidgetDesk.hands, false, '随机待机期间隐去前景接管手，绝不出现悬空手');
      assert.equal(fidgetDesk.hiddenThemeHands, 0, '随机待机期间原画手已完整还原');
      pet.webContents.send('desk-pet-input', { type: 'key', key: 'K', row: 1, col: 7, hand: 'right' });
      await until(() => js("document.getElementById('dp-stage').dataset.action === '' && document.getElementById('dp-stage').dataset.image === 'idle.svg' && window.__petDesk.state().floats.includes('K')"), '打字瞬间打断随机待机动画并切回站姿飘字');
      // 切回无随机待机后继续测试 AI 干活融合
      pet.webContents.send('desk-pet-state', deskIdle);
      // AI 在干活且用户未操作键鼠：方案 A 展示原生工作动画、隐藏桌面
      pet.webContents.send('desk-pet-state', { ...deskIdle, mode: 'work', phase: 'tool', tasks: 1 });
      await until(() => js("document.getElementById('dp-stage').dataset.image === 'work.svg' && window.__petDesk.state().visible === false"), 'AI 干活且未打字时显示原生工作动画');
      // 用户打字：立刻进入方案 A 融合态（本体切清爽 idle + 右上角 AI 忙碌微标 + 键盘高亮飘字）
      pet.webContents.send('desk-pet-input', { type: 'key', key: 'A', row: 1, col: 0, hand: 'left' });
      pet.webContents.send('desk-pet-input', { type: 'key', key: 'S', row: 1, col: 1, hand: 'left' });
      await until(() => js("document.getElementById('dp-stage').dataset.image === 'idle.svg' && window.__petDesk.state().visible === true && window.__petDesk.state().floats.includes('A') && window.__petDesk.state().floats.includes('S')"), '打字触发方案 A 融合与按键飘字');
      // 鼠标镜像右移与左键点击
      assert.equal(pet.webContents.getBackgroundThrottling(), false, '桌宠窗口关闭 Chromium 后台/遮挡节流，避免全屏游戏下冻结动画');
      pet.webContents.send('desk-pet-cursor', { x: -200, y: 0, mx: 0.05, my: 0.2 });
      await delay(180);
      const mLeft = await js('window.__petDesk.state().mouse.x');
      pet.webContents.send('desk-pet-cursor', { x: 200, y: 0, mx: 0.95, my: 0.8 });
      pet.webContents.send('desk-pet-input', { type: 'mouse', left: true, right: false });
      await until(async () => (await js('window.__petDesk.state().mouse.x')) > mLeft + 3 && (await js('window.__petDesk.state().mouseLeft === true')), '鼠标同向右移与左键按下联动');
      pet.webContents.send('desk-pet-input', { type: 'mouse', left: false, right: false });
      // 防回归：鼠标悬停在桌宠身上停顿超过 120ms 时，收到 Raw Input mousedelta 或 raw:true 光标消息绝不能把桌宠误切回点击穿透（否则拖不动）
      const { deskPetInjectInput } = require(path.join(appRoot, 'build/main/desk-pet.js'));
      const hoverSpot = await js("(() => { const r = document.getElementById('dp-stage').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()");
      pet.webContents.send('desk-pet-cursor', { x: 0, y: 0, cx: hoverSpot.x, cy: hoverSpot.y, mx: 0.5, my: 0.5 });
      await until(() => js("document.body.classList.contains('hover')"), '鼠标落在桌宠上进入可拖拽悬停态');
      await delay(150);
      deskPetInjectInput({ type: 'mousedelta', dx: 18, dy: -6 });
      pet.webContents.send('desk-pet-cursor', { x: 20, y: -10, mx: 0.55, my: 0.45, raw: true });
      await delay(80);
      assert.equal(await js("document.body.classList.contains('hover')"), true, '悬停期间收到 Raw Input mousedelta 不得误清 hover/切回点击穿透');
      // 鼠标移出桌宠后，模拟 3D/FPS 全屏游戏锁光标在中心：超过 120ms 未变绝对坐标时，Raw Input 相对位移驱动小鼠标向反方向移动
      pet.webContents.send('desk-pet-cursor', { x: 200, y: 0, mx: 0.95, my: 0.8 });
      await until(() => js("!document.body.classList.contains('hover')"), '鼠标离开桌宠恢复穿透');
      const beforeRawX = await js('window.__petDesk.state().mouse.x');
      await delay(150);
      deskPetInjectInput({ type: 'mousedelta', dx: -420, dy: -160 });
      await until(async () => (await js('window.__petDesk.state().mouse.x')) < beforeRawX - 3, '锁光标场景下 Raw Input 相对位移驱动小鼠标移动');
      // 自动检测密码框：立刻双爪捂眼、清空飘字且屏蔽新按键
      pet.webContents.send('desk-pet-input', { type: 'password', active: true });
      await until(() => js("window.__petDesk.state().covering === true && document.getElementById('dp-stage').dataset.desk === 'privacy' && window.__petDesk.state().floats.length === 0"), '输入密码自动捂眼并清空飘字');
      pet.webContents.send('desk-pet-input', { type: 'key', key: 'X', row: 2, col: 1, hand: 'left' });
      await delay(80);
      assert.deepEqual(await js('window.__petDesk.state().floats'), [], '密码框期间绝不飘任何字母');
      pet.webContents.send('desk-pet-input', { type: 'password', active: false });
      await until(() => js("window.__petDesk.state().covering === false"), '离开密码框放手恢复');
      // 停手超过 ACTIVE_HOLD_MS：AI 仍在干活则无缝切回原生工作动画
      await until(() => js("document.getElementById('dp-stage').dataset.image === 'work.svg' && window.__petDesk.state().visible === false"), '停手后切回原生工作动画', 4500);
      // 设置页开关切换：关闭「键鼠互动桌面」立刻恢复原样并落盘
      await pickOption('dps-desk', '关闭');
      await until(() => prefsFile().deskPetDesk === false, '关闭键鼠互动桌面存下来');
      await until(() => js("window.__petDesk.state().visible === false"), '关闭后桌宠恢复原样');
      assert.equal(await mjs("document.getElementById('dps-privacy')"), null, '关闭键鼠桌面后隐私捂眼子项隐藏');
      assert.equal(await mjs("document.querySelectorAll('.dps-desk-card[data-desk-style]').length"), 0, '关闭键鼠桌面后键鼠样式卡片隐藏');
      await pickOption('dps-desk', '开启');
      await until(() => prefsFile().deskPetDesk === true, '重新开启键鼠互动桌面存下来');
      await until(() => mjs("!!document.getElementById('dps-privacy') && document.querySelectorAll('.dps-desk-card[data-desk-style]').length === 5"), '重新开启后隐私捂眼与 5 款内置键鼠样式卡片出现');
      // 切换内置键盘样式（esports / apple / cyber）落盘并实时推送至桌宠窗口
      await mjs("document.querySelector('.dps-desk-card[data-desk-style=\"esports\"] .dps-pick').click()");
      await until(() => prefsFile().deskPetDeskStyle === 'esports', '切换电竞 RGB 样式落盘');
      await until(() => js("window.__petDesk.state().style === 'esports'"), '桌宠窗口同步切至电竞 RGB 样式');
      await mjs("document.querySelector('.dps-desk-card[data-desk-style=\"cyber\"] .dps-pick').click()");
      await until(() => prefsFile().deskPetDeskStyle === 'cyber' && js("window.__petDesk.state().style === 'cyber'"), '桌宠窗口同步切至未来悬浮样式');
      // 长按按键端到端：按下只弹 1 个气泡、保持 heldKeys=1，抬起后清零
      pet.webContents.send('desk-pet-state', { ...deskIdle, deskStyle: 'cyber' });
      await until(() => js("window.__petDesk.state().visible === true"), '切回空闲态验证长按');
      pet.webContents.send('desk-pet-input', { type: 'key', key: 'Q', row: 0, col: 0, hand: 'left', hold: true });
      pet.webContents.send('desk-pet-input', { type: 'key', key: 'Q', row: 0, col: 0, hand: 'left', hold: true });
      await until(() => js("window.__petDesk.state().heldKeys === 1 && window.__petDesk.state().floats.filter(k => k === 'Q').length === 1"), '长按 Q 仅弹 1 个气泡且进入按住态');
      pet.webContents.send('desk-pet-input', { type: 'keyup', key: 'Q', row: 0, col: 0, hand: 'left' });
      await until(() => js("window.__petDesk.state().heldKeys === 0"), '松开 Q 后退出按住态');
      // 导入自定义键盘样式（desk.json）→ 自动选中并同步至桌宠 → 双击删除自动回退至极简纯白
      const customDeskDir = path.join(root, 'my-desk-style');
      fs.mkdirSync(customDeskDir, { recursive: true });
      fs.writeFileSync(path.join(customDeskDir, 'desk.json'), JSON.stringify({
        name: '测试霓虹键盘',
        author: 'QA',
        base: 'obsidian',
        colors: { keyActive: '#ff6ec7', glow: '#ff6ec7' },
        effects: { hoverFloat: true },
      }));
      const realShowOpen = dialog.showOpenDialog;
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [customDeskDir] });
      try {
        await mjs("document.getElementById('dps-import-desk').click()");
        await until(() => /^desk-[a-f0-9]{8}$/.test(prefsFile().deskPetDeskStyle || ''), '导入自定义键盘样式并自动选中');
        const customId = prefsFile().deskPetDeskStyle;
        await until(() => js(`window.__petDesk.state().style === '${customId}' && window.__petDesk.state().deskPackId === '${customId}'`), '桌宠窗口收到自定义键盘样式包');
        // 最下方制作指南与模板复制按钮可见
        assert.equal(await mjs("Boolean(document.getElementById('dps-desk-guide') && document.getElementById('dps-copy-desk-template'))"), true, '页面最下方渲染自定义键盘制作指南与复制模板按钮');
        // 双击删除自定义键盘样式，自动回退到 white
        await mjs(`document.querySelector('[data-remove-desk="${customId}"]').click()`);
        await mjs(`document.querySelector('[data-remove-desk="${customId}"]').click()`);
        await until(() => prefsFile().deskPetDeskStyle === 'white', '删除正在用的自定义键盘样式后自动回退极简纯白');
        await until(() => js("window.__petDesk.state().style === 'white' && window.__petDesk.state().deskPackId === ''"), '桌宠窗口同步回退极简纯白');
      } finally { dialog.showOpenDialog = realShowOpen; }
      console.log('PASS desk pet UI: minimalist pixel desk, 5 built-in styles + custom desk.json import/delete + guide, key-hold press/release, floating keys, mirrored mouse, password eye-cover, Scheme A work fusion, and settings toggle');
    }

    deskPetMain.pushDeskPet(true);
    await mjs("document.querySelector('.dps-remove').click()"); await mjs("document.querySelector('.dps-remove').click()");
    await until(() => js("document.getElementById('dp-stage').dataset.pet === 'squirrel' && document.getElementById('dp-svg').hidden && !document.getElementById('dp-canvas').hidden"), '删掉后回到松鼠');

    // 自定义图片宠物键鼠适配回归：旧包默认不强画假爪（消除四只手）；带 desk 分层图时坐桌后本体、专属左右手、AI 干活打字优先切换、poke 隐手与专属 privacy 捂眼全链路生效
    {
      const tinyPng = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082', 'hex');
      const tapStage = () => js("(() => { const s = document.getElementById('dp-stage'), r = s.getBoundingClientRect(), o = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, screenX: 0, screenY: 0, button: 0, buttons: 1, pointerId: 12, bubbles: true }; s.dispatchEvent(new PointerEvent('pointerdown', o)); s.dispatchEvent(new PointerEvent('pointerup', { ...o, buttons: 0 })); })()");
      const legacyDir = path.join(root, 'legacy-img-pet');
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(path.join(legacyDir, 'idle.png'), tinyPng);
      fs.writeFileSync(path.join(legacyDir, 'pet.json'), JSON.stringify({ name: '无手图宠物', states: { idle: 'idle.png' } }));
      const origOpen = dialog.showOpenDialog;
      let legacyId = '', ocId = '';
      try {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [legacyDir] });
        await mjs("document.getElementById('dps-import').click()");
        await until(() => mjs("document.querySelectorAll('.dps-choice[data-kind^=pet-]').length === 1"), '导入旧图片宠物');
        legacyId = await mjs("document.querySelector('.dps-choice[data-kind^=pet-]').dataset.kind");
        pet.webContents.send('desk-pet-state', { pet: legacyId, scale: 2, theme: 'light', fidget: false, badge: false, sound: false, quota: 80, mood: 'ok', account: '', mode: 'idle', phase: null, tasks: 0, waiting: 0, asking: 0, mini: null, desk: true, privacy: false });
        await until(() => js("window.__petDesk.state().visible === true && window.__petDesk.state().image === 'idle'"), '旧图片宠物开启桌面显示 idle');
        assert.equal(await js('window.__petDesk.state().hands'), false, '未提供手图的自定义图片宠物默认不画游离假爪');
        assert.equal(await js('window.__petDesk.state().customHands'), false);
        // 自定义宠物开启键鼠桌面时，点在人物轮廓外缘的桌面区域（deskHitBox）也应命中，不能被 customProfile 提前 return false 截断
        assert.equal(await js(`(() => {
          const s = document.getElementById('dp-stage').getBoundingClientRect();
          const x = s.left + 6 * 2, y = s.top + 48 * 2;
          document.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y, bubbles: true }));
          return document.body.classList.contains('hover');
        })()`), true, '自定义宠物开启桌面时点击桌面边缘区域也能命中');

        const ocDir = path.join(root, 'oc-layered-pet');
        fs.mkdirSync(ocDir, { recursive: true });
        for (const f of ['idle.png', 'work.png', 'poke.png', 'desk-body.png', 'desk-li.png', 'desk-lt.png', 'desk-ri.png', 'desk-rm.png', 'desk-priv.png']) {
          fs.writeFileSync(path.join(ocDir, f), tinyPng);
        }
        fs.writeFileSync(path.join(ocDir, 'pet.json'), JSON.stringify({
          name: '分层OC测试',
          states: { idle: 'idle.png', work: 'work.png', poke: 'poke.png' },
          desk: {
            offsetY: -4,
            scale: 1,
            track: 0.35,
            eyeBox: { cx: 143, cy: 56, halfSpan: 17 },
            images: {
              body: 'desk-body.png',
              leftIdle: 'desk-li.png',
              leftTap: 'desk-lt.png',
              rightIdle: 'desk-ri.png',
              rightMouse: 'desk-rm.png',
              privacy: 'desk-priv.png',
            },
          },
        }));
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [ocDir] });
        await mjs("document.getElementById('dps-import').click()");
        await until(() => mjs("document.querySelectorAll('.dps-choice[data-kind^=pet-]').length === 2"), '导入分层 OC 宠物');
        ocId = await mjs("Array.from(document.querySelectorAll('.dps-choice[data-kind^=pet-]')).map(n => n.dataset.kind).find(id => id !== '" + legacyId + "')");
        const ocIdle = { pet: ocId, scale: 2, theme: 'light', fidget: false, badge: false, sound: false, quota: 80, mood: 'ok', account: '', mode: 'idle', phase: null, tasks: 0, waiting: 0, asking: 0, mini: null, desk: true, privacy: false };
        pet.webContents.send('desk-pet-state', ocIdle);
        await until(() => js("window.__petDesk.state().visible === true && window.__petDesk.state().image === 'desk:body' && window.__petDesk.state().hands === true && window.__petDesk.state().customHands === true"), '分层图片宠物空闲时展示桌后 body 与自定义前景手');
        // 双击 poke 切全身反应图并隐去前景手
        await tapStage(); await delay(80); await tapStage();
        await until(() => js("document.getElementById('dp-stage').dataset.action === 'poke' && window.__petDesk.state().image === 'poke' && window.__petDesk.state().hands === false && window.__petDesk.state().customHands === false"), 'poke 期间切回全身图且隐藏前景手');
        await until(() => js("!document.getElementById('dp-stage').dataset.action && window.__petDesk.state().image === 'desk:body' && window.__petDesk.state().customHands === true"), 'poke 结束后恢复 desk:body 与自定义手', 4000);
        // AI 干活且未打字时显示 work；一打字立刻优先切到 desk:body + 自定义手
        pet.webContents.send('desk-pet-state', { ...ocIdle, mode: 'work', phase: 'tool', tasks: 1 });
        await until(() => js("window.__petDesk.state().visible === false && window.__petDesk.state().image === 'work'"), 'AI 干活未打字显示 work');
        pet.webContents.send('desk-pet-input', { type: 'key', key: 'J', row: 1, col: 6, hand: 'right' });
        await until(() => js("window.__petDesk.state().visible === true && window.__petDesk.state().image === 'desk:body' && window.__petDesk.state().customHands === true && window.__petDesk.state().floats.includes('J')"), 'AI 干活时打字优先切至 desk:body 并使用自定义手');
        // 密码框切专属 privacy 整图并隐藏前景手
        pet.webContents.send('desk-pet-input', { type: 'password', active: true });
        await until(() => js("window.__petDesk.state().image === 'desk:privacy' && window.__petDesk.state().hands === false && window.__petDesk.state().floats.length === 0"), '密码框切至专属 privacy 图且不叠假爪');
        pet.webContents.send('desk-pet-input', { type: 'password', active: false });
        // 关闭键鼠桌面回 idle
        pet.webContents.send('desk-pet-state', { ...ocIdle, desk: false });
        await until(() => js("window.__petDesk.state().visible === false && window.__petDesk.state().image === 'idle'"), '关闭键鼠桌面恢复 idle 全身图');

        // 轻量 2D 骨骼人偶（torso/head/eyes/eyelids/earLeft/earRight/frontHair + leftUpper/rightUpper + desk.rig）同帧合成回归
        const rigDir = path.join(root, 'oc-puppet-pet');
        fs.mkdirSync(rigDir, { recursive: true });
        for (const f of ['idle.png', 'poke.png', 'torso.png', 'head.png', 'eyes.png', 'lids.png', 'el.png', 'er.png', 'fh.png', 'lu.png', 'ru.png', 'li.png', 'ri.png', 'rm.png', 'priv.png']) {
          fs.writeFileSync(path.join(rigDir, f), tinyPng);
        }
        fs.writeFileSync(path.join(rigDir, 'pet.json'), JSON.stringify({
          name: '骨骼人偶UI',
          states: { idle: 'idle.png', poke: 'poke.png' },
          desk: {
            offsetY: -4,
            track: 0.6,
            rig: {
              neck: { x: 143, y: 82 },
              leftArm: { shoulder: { x: 102, y: 102 }, elbow: { x: 84, y: 143 }, tip: { x: 97, y: 184 }, bend: -1 },
              rightArm: { shoulder: { x: 184, y: 102 }, elbow: { x: 190, y: 145 }, tip: { x: 158, y: 184 }, mouseTip: { x: 234, y: 189 }, bend: 1 },
            },
            images: {
              torso: 'torso.png', head: 'head.png', eyes: 'eyes.png', eyelids: 'lids.png',
              earLeft: 'el.png', earRight: 'er.png', frontHair: 'fh.png',
              leftUpper: 'lu.png', rightUpper: 'ru.png',
              leftIdle: 'li.png', rightIdle: 'ri.png', rightMouse: 'rm.png', privacy: 'priv.png',
            },
          },
        }));
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [rigDir] });
        await mjs("document.getElementById('dps-import').click()");
        await until(() => mjs("document.querySelectorAll('.dps-choice[data-kind^=pet-]').length === 3"), '导入骨骼人偶宠物');
        const rigId = await mjs("Array.from(document.querySelectorAll('.dps-choice[data-kind^=pet-]')).map(n => n.dataset.kind).find(id => id !== '" + legacyId + "' && id !== '" + ocId + "')");
        const rigIdle = { pet: rigId, scale: 2, theme: 'light', fidget: false, badge: false, sound: false, quota: 80, mood: 'ok', account: '', mode: 'idle', phase: null, tasks: 0, waiting: 0, asking: 0, mini: null, desk: true, privacy: false };
        pet.webContents.send('desk-pet-state', rigIdle);
        await until(() => js("window.__petDesk.state().puppet === true && window.__petDesk.state().riggedArms === true && window.__petDesk.state().image === 'desk:puppet' && document.getElementById('dp-img').hidden === true"), '骨骼人偶由 Canvas 同帧绘制且隐藏重复 #dp-img');
        pet.webContents.send('desk-pet-input', { type: 'password', active: true });
        await until(() => js("window.__petDesk.state().puppet === false && window.__petDesk.state().image === 'desk:privacy' && document.getElementById('dp-img').hidden === false"), '密码框切回专属 privacy 整图');
        pet.webContents.send('desk-pet-input', { type: 'password', active: false });
        await until(() => js("window.__petDesk.state().puppet === true && window.__petDesk.state().image === 'desk:puppet'"), '离开密码框恢复骨骼人偶');

        // 清理三个测试自定义宠物
        for (let k = 0; k < 3; k++) {
          await mjs("document.querySelector('.dps-remove').click()");
          await mjs("document.querySelector('.dps-remove').click()");
          await until(() => mjs(`document.querySelectorAll('.dps-choice[data-kind^=pet-]').length === ${2 - k}`), '清理测试自定义宠物');
        }
        await until(() => js("document.getElementById('dp-stage').dataset.pet === 'squirrel' && !document.getElementById('dp-canvas').hidden"), '清理后回到松鼠');

        // 4. Live2D（.model3.json）双模式 + 本地核心热加载 + 真实 WebGL 双通道合成端到端
        const fakeMoc3 = Buffer.concat([Buffer.from('MOC3', 'ascii'), Buffer.from([4, 0, 0, 0, 9, 8, 7, 6])]);
        const fakeMoc3Full = Buffer.concat([fakeMoc3, Buffer.from([1])]);
        const mockCorePath = path.join(root, 'live2dcubismcore.min.js');
        // 模拟官方 Cubism Core 6：WASM 异步就绪（前 2 次 csmGetVersion 抛异常）+ renderOrders 挂在 model 而非 drawables + blendModes
        fs.writeFileSync(mockCorePath, `
          (() => {
            let wasmReadyAt = Date.now() + 25;
            window.Live2DCubismCore = {
              ColorBlendType_Normal: 0,
              ColorBlendType_Add: 1,
              ColorBlendType_Multiply: 4,
              ColorBlendType_Screen: 8,
              Version: {
                csmGetVersion: () => {
                  if (Date.now() < wasmReadyAt) throw new TypeError("Cannot read properties of undefined (reading 'apply')");
                  return 0x06000001;
                },
              },
              Utils: {
                hasBlendAdditiveBit: f => (f & 1) !== 0,
                hasBlendMultiplicativeBit: f => (f & 2) !== 0,
                hasIsDoubleSidedBit: f => (f & 4) !== 0,
                hasIsInvertedMaskBit: f => (f & 8) !== 0,
                hasIsVisibleBit: f => (f & 1) !== 0,
              },
              Moc: {
                fromArrayBuffer: ab => {
                  if (Date.now() < wasmReadyAt) throw new TypeError("Cannot read properties of undefined (reading 'apply')");
                  return { bytes: ab.byteLength, _release() {} };
                },
              },
              Model: {
                fromMoc: (moc) => {
                  const isFull = moc && moc.bytes === ${fakeMoc3Full.length};
                  const ids = ['ParamAngleX', 'ParamAngleY', 'ParamEyeBallX', 'ParamEyeBallY', 'ParamEyeLOpen', 'ParamEyeROpen', 'ParamBreath', 'CatParamLeftHandDown', 'CatParamRightHandDown', 'ParamMouseX', 'ParamMouseY', 'ParamMouseLeftDown', 'ParamDeskMode', 'ParamWorkMode', 'ParamArmLShoulder', 'ParamArmLElbow'];
                  const values = [0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
                  const mins = [-30, -30, -1, -1, 0, 0, 0, 0, 0, -30, -30, 0, 0, 0, -90, -90];
                  const maxs = [30, 30, 1, 1, 1, 1, 1, 1, 1, 30, 30, 1, 1, 2, 90, 90];
                  if (isFull) {
                    ids.push('ParamActPose', 'ParamActCycle', 'ParamActPhase');
                    values.push(0, 0, 0);
                    mins.push(0, 0, 0);
                    maxs.push(12, 1, 1);
                  }
                  const valsArr = new Float32Array(values);
                  const minsArr = new Float32Array(mins);
                  const maxsArr = new Float32Array(maxs);
                  const defsArr = new Float32Array(valsArr);
                  const quad = (x0, y0, x1, y1) => new Float32Array([x0, y0, x1, y0, x1, y1, x0, y1]);
                  const uv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
                  const idx = new Uint16Array([0, 1, 2, 0, 2, 3]);
                  const m = {
                    canvasinfo: { CanvasWidth: 500, CanvasHeight: 500, CanvasOriginX: 250, CanvasOriginY: 250, PixelsPerUnit: 250 },
                    parameters: { count: ids.length, ids, values: valsArr, minimumValues: minsArr, maximumValues: maxsArr, defaultValues: defsArr },
                    parts: { count: 2, ids: ['PartBody', 'PartArmL'], parentIndices: new Int32Array([-1, 0]), opacities: new Float32Array([1, 1]) },
                    renderOrders: new Int32Array([0, 1, 2]),
                    drawables: {
                      count: 3,
                      ids: ['DrawMask', 'DrawBody', 'DrawArmL'],
                      parentPartIndices: new Int32Array([0, 0, 1]),
                      constantFlags: new Uint8Array([4, 4, 4]),
                      dynamicFlags: new Uint8Array([1, 1, 1]),
                      blendModes: new Int32Array([0, 0, 0, 0, 0, 0]),
                      textureIndices: new Int32Array([0, 0, 0]),
                      drawOrders: new Int32Array([0, 1, 2]),
                      opacities: new Float32Array([1, 1, 1]),
                      maskCounts: new Int32Array([0, 1, 0]),
                      masks: [new Int32Array([]), new Int32Array([0]), new Int32Array([])],
                      vertexCounts: new Int32Array([4, 4, 4]),
                      vertexPositions: [quad(-0.6, -0.6, 0.6, 0.6), quad(-0.5, -0.5, 0.5, 0.5), quad(-0.2, -0.4, 0.2, 0.1)],
                      vertexUvs: [uv, uv, uv],
                      indexCounts: new Int32Array([6, 6, 6]),
                      indices: [idx, idx, idx],
                      resetDynamicFlags() {},
                    },
                    update() { window.__lastL2dParams = Object.fromEntries(ids.map((k, i) => [k, Number(valsArr[i].toFixed(3))])); },
                    release() {},
                  };
                  return m;
                },
              },
            };
          })();
        `);
        const l2dSoloDir = path.join(root, 'l2d-ui-solo');
        fs.mkdirSync(l2dSoloDir, { recursive: true });
        fs.writeFileSync(path.join(l2dSoloDir, 'bongo.moc3'), fakeMoc3);
        fs.writeFileSync(path.join(l2dSoloDir, 'tex.png'), tinyPng);
        fs.writeFileSync(path.join(l2dSoloDir, 'bongo.model3.json'), JSON.stringify({
          Version: 3,
          FileReferences: { Moc: 'bongo.moc3', Textures: ['tex.png'] },
        }));
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [l2dSoloDir] });
        await mjs("document.getElementById('dps-import').click()");
        await until(() => mjs("document.querySelectorAll('.dps-choice[data-kind^=pet-]').length === 1 && !!document.querySelector('.dps-live2d-placeholder')"), '未装核心时导入裸 .model3.json 并显示 Live2D 占位徽标');
        const soloId = await mjs("document.querySelector('.dps-choice[data-kind^=pet-]').dataset.kind");
        await until(() => js("window.__petDesk.state().live2d?.status === 'missing-core' && window.__petDesk.state().visible === true"), '未装核心时桌宠报 missing-core 并保留提示层');

        // 设置页一键导入本地 live2dcubismcore.min.js → 桌宠窗口即时热加载并启用 WebGL 渲染
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [mockCorePath] });
        await mjs("document.getElementById('dps-import-live2d-core').click()");
        await until(() => mjs("!!document.getElementById('dps-remove-live2d-core')"), '设置页显示已导入核心与移除按钮');
        await until(() => js("window.__petDesk.state().live2d?.status === 'ready' && window.__petDesk.state().live2d?.active === true && window.__petDesk.state().live2d?.hideDesk === true && window.__petDesk.state().image === 'live2d' && !document.getElementById('dp-live2d').hidden"), '导入核心后 BongoCat Live2D 即时热加载且自动隐藏内置键鼠');
        pet.webContents.send('desk-pet-input', { type: 'key', key: 'Z', row: 2, col: 8, hand: 'left', hold: true });
        await until(() => js("window.__petDesk.state().floats.includes('Z') && (window.__lastL2dParams?.CatParamLeftHandDown ?? 0) > 0.1"), 'hideDesk 时仍保留键帽飘字且实时驱动 Live2D 左手参数');
        pet.webContents.send('desk-pet-input', { type: 'keyup', key: 'Z', row: 2, col: 8, hand: 'left' });

        // 导入混合模式 pet.json（mode: desk + frontParts 双通道合成）
        const l2dHybDir = path.join(root, 'l2d-ui-hybrid');
        fs.mkdirSync(l2dHybDir, { recursive: true });
        fs.writeFileSync(path.join(l2dHybDir, 'idle.png'), tinyPng);
        fs.writeFileSync(path.join(l2dHybDir, 'work.png'), tinyPng);
        fs.writeFileSync(path.join(l2dHybDir, 'hyb.moc3'), fakeMoc3);
        fs.writeFileSync(path.join(l2dHybDir, 'tex.png'), tinyPng);
        fs.writeFileSync(path.join(l2dHybDir, 'hyb.model3.json'), JSON.stringify({
          Version: 3,
          FileReferences: { Moc: 'hyb.moc3', Textures: ['tex.png'] },
        }));
        fs.writeFileSync(path.join(l2dHybDir, 'pet.json'), JSON.stringify({
          name: 'HybridLive2D',
          states: { idle: 'idle.png', work: 'work.png' },
          live2d: { model: 'hyb.model3.json', mode: 'desk', frontParts: ['PartArm*'] },
        }));
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [l2dHybDir] });
        await mjs("document.getElementById('dps-import').click()");
        await until(() => mjs("document.querySelectorAll('.dps-choice[data-kind^=pet-]').length === 2"), '导入混合 Live2D 宠物');
        const hybId = await mjs("Array.from(document.querySelectorAll('.dps-choice[data-kind^=pet-]')).map(n => n.dataset.kind).find(id => id !== '" + soloId + "')");
        const hybView = { pet: hybId, scale: 2, theme: 'light', fidget: false, badge: false, sound: false, quota: 80, mood: 'ok', account: '', mode: 'idle', phase: null, tasks: 0, waiting: 0, asking: 0, mini: null, desk: true, privacy: false };
        pet.webContents.send('desk-pet-state', hybView);
        await until(() => js("window.__petDesk.state().live2d?.active === true && window.__petDesk.state().live2d?.split === true && window.__petDesk.state().live2d?.hideDesk === false && document.getElementById('dp-live2d').classList.contains('is-offscreen')"), '混合 Live2D 桌面态启用 frontParts 双通道合成');
        // AI 干活且无键鼠输入 → 无缝切回全身 work.png；打字 → 立即切回 Live2D 键鼠态
        pet.webContents.send('desk-pet-state', { ...hybView, mode: 'work', phase: 'tool', tasks: 1 });
        await until(() => js("window.__petDesk.state().live2d?.active === false && window.__petDesk.state().image === 'work' && !document.getElementById('dp-img').hidden"), 'AI 干活无输入时混合 Live2D 回退全身工作图', 4500);
        pet.webContents.send('desk-pet-input', { type: 'key', key: 'F', row: 1, col: 3, hand: 'left' });
        await until(() => js("window.__petDesk.state().live2d?.active === true && window.__petDesk.state().image === 'live2d'"), 'AI 干活期间打字立即切入 Live2D 键鼠互动');

        // 双姿态全身 Live2D（idleDeskMs 自动收起键盘 + 2-Bone IK 逐键驱动 + 多任务 ParamWorkMode=2 + 绕圈眩晕）
        const l2dFullDir = path.join(root, 'l2d-ui-full-ik');
        fs.mkdirSync(l2dFullDir, { recursive: true });
        fs.writeFileSync(path.join(l2dFullDir, 'full.moc3'), fakeMoc3Full);
        fs.writeFileSync(path.join(l2dFullDir, 'tex.png'), tinyPng);
        fs.writeFileSync(path.join(l2dFullDir, 'angry.exp3.json'), JSON.stringify({ Type: 'Live2D Expression', Parameters: [] }));
        fs.writeFileSync(path.join(l2dFullDir, 'full.model3.json'), JSON.stringify({
          Version: 3,
          FileReferences: {
            Moc: 'full.moc3',
            Textures: ['tex.png'],
            Expressions: [{ Name: 'Angry', File: 'angry.exp3.json' }],
          },
        }));
        fs.mkdirSync(path.join(l2dFullDir, 'clips'), { recursive: true });
        // 791 B 真实 6 帧 16×16 VP9+Alpha (yuva420p) WebM 测试片段，用于端到端验证 CSP media-src、WebGL texImage2D(video) 与贴边隔离
        const tinyAlphaWebm = Buffer.from(
          'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHNTbuMU6uEElTDZ1OsggEe7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmpyrXsYMPQkBNgI1MYXZmNjIuMTIuMTAyV0GNTGF2ZjYyLjEyLjEwMhZUrmvMrgEAAAAAAABD14EBc8WIoyQYPioYYnCcgQAitZyDdW5kiIEAhoVWX1ZQOYOBASPjg4QE95DV4JSwgRC6gRCagQJTwIEBVbCEVbmBARJUw2fcc3OgY8CAZ8iaRaOHRU5DT0RFUkSHjUxhdmY2Mi4xMi4xMDJzc7ZjwItjxYijJBg+KhhicGfIpUWjh0VOQ09ERVJEh5hMYXZjNjIuMjguMTAyIGxpYnZweC12cDkfQ7Z1QWLngQCg3qGwgQAAAIJJg0IAAPAA9gA4JBwYXgAAICAAWDr/+AB///+Rr3//8uNK///uVr3HkpMAdaGppqfugQGlooJJg0IAAPAA9gA4JBwYXgAAICAAV0f///CHH///84mnFwCgsaGTgQBTAIYAQJKcAFGAAAMgAABCQHWhlqaU7oEBpY+GAECSnABRgAADIAAAQkD7ga2gsaGTgQCnAIYAQJKcAFBgAAMgAABCQHWhlqaU7oEBpY+GAECSnABQYAADIAAAQkD7gaygsaGTgQD6AIYAQJKcAFGAAAMgAABCQHWhlqaU7oEBpY+GAECSnABRgAADIAAAQkD7ga2gsaGTgQFNAIYAQJKcAE8AAAMgAABCQHWhlqaU7oEBpY+GAECSnABPAAADIAAAQkD7ga2gsaGTgQGhAIYAQJKcAFGAAAMgAABCQHWhlqaU7oEBpY+GAECSnABRgAADIAAAQkD7gaw=',
          'base64',
        );
        fs.writeFileSync(path.join(l2dFullDir, 'clips', 'celebrate.webm'), tinyAlphaWebm);
        fs.writeFileSync(path.join(l2dFullDir, 'clips', 'restock.webm'), tinyAlphaWebm);
        fs.mkdirSync(path.join(l2dFullDir, 'clips', 'transitions'), { recursive: true });
        fs.writeFileSync(path.join(l2dFullDir, 'clips', 'transitions', 'celebrate__to__restock.webm'), tinyAlphaWebm);
        fs.writeFileSync(path.join(l2dFullDir, 'pet.json'), JSON.stringify({
          name: 'DualPoseLive2D',
          kind: 'live2d',
          live2d: {
            model: 'full.model3.json',
            mode: 'full',
            hideDesk: false,
            idleDeskMs: 650,
            deskScale: 1.56,
            deskOffsetY: 128,
            frontParts: ['PartArm*'],
            armIk: {
              left: { shoulder: [100, 118], elbow: [58, 158], tip: [88, 194], bend: -1 },
            },
            expressions: { dizzy: 'Angry' },
            actionClips: {
              celebrate: { file: 'clips/celebrate.webm', durationMs: 1200, stillMs: 250 },
              restock: { file: 'clips/restock.webm', durationMs: 1200, stillMs: 250 },
            },
            actionTransitions: {
              'celebrate->restock': { file: 'clips/transitions/celebrate__to__restock.webm', durationMs: 700, stillMs: 350 },
            },
          },
        }));
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [l2dFullDir] });
        await mjs("document.getElementById('dps-import').click()");
        await until(() => mjs("document.querySelectorAll('.dps-choice[data-kind^=pet-]').length === 3"), '导入双姿态 IK Live2D 宠物');
        const fullIkId = await mjs("Array.from(document.querySelectorAll('.dps-choice[data-kind^=pet-]')).map(n => n.dataset.kind).find(id => id !== '" + soloId + "' && id !== '" + hybId + "')");
        await delay(720);
        const fullView = { pet: fullIkId, scale: 2, theme: 'light', fidget: false, badge: false, sound: false, quota: 80, mood: 'ok', account: '', mode: 'idle', phase: null, tasks: 0, waiting: 0, asking: 0, mini: null, desk: true, privacy: false };
        pet.webContents.send('desk-pet-state', fullView);
        await until(() => js("window.__petDesk.state().visible === false && window.__lastL2dParams?.ParamDeskMode === 0"), '无键鼠输入时自动收起桌面进入常态全身站姿', 2500);
        pet.webContents.send('desk-pet-input', { type: 'key', key: 'Q', row: 0, col: 8, hand: 'left' });
        await until(() => js("window.__petDesk.state().visible === true && window.__lastL2dParams?.ParamDeskMode === 1 && (Math.abs(window.__lastL2dParams?.ParamArmLShoulder || 0) + Math.abs(window.__lastL2dParams?.ParamArmLElbow || 0)) > 20"), '敲击 Q 键立即浮现键鼠并驱动刚性 2-Bone IK 转角');
        await until(() => js("window.__petDesk.state().visible === false && window.__lastL2dParams?.ParamDeskMode === 0"), '停手超过 idleDeskMs 后自动收起键盘恢复全身站姿', 2500);
        pet.webContents.send('desk-pet-state', { ...fullView, mode: 'work', phase: 'tool', tasks: 2, subagents: 1 });
        await until(() => js("window.__lastL2dParams?.ParamWorkMode === 2"), '多任务/子代理并发驱动 ParamWorkMode=2');
        pet.webContents.send('desk-pet-state', fullView);
        await until(() => js("document.getElementById('dp-stage').dataset.state === 'idle'"), '切回空闲测绕圈眩晕');
        for (let step = 0; step <= 20; step++) {
          const ang = (step / 20) * Math.PI * 4.4;
          pet.webContents.send('desk-pet-cursor', { x: Math.round(Math.cos(ang) * 80), y: Math.round(Math.sin(ang) * 80) });
          await delay(18);
        }
        await until(() => js("document.getElementById('dp-stage').dataset.action === 'dizzy'"), 'Live2D 宠物支持鼠标绕圈眩晕');

        // Live2D actionClips & actionTransitions：桌面居中触发 celebrate 中途切 restock 走直达过渡桥并保持 Live2D 舞台零闪切
        assert.deepEqual(
          await js("window.__petDesk.state().live2d?.actionClips?.slice().sort()"),
          ['celebrate', 'restock'],
          'Live2D 挂载 celebrate / restock 动作片段列表',
        );
        assert.deepEqual(
          await js("window.__petDesk.state().live2d?.actionTransitions?.slice().sort()"),
          ['celebrate->restock'],
          'Live2D 挂载 celebrate->restock 直达过渡片段列表',
        );
        pet.webContents.send('desk-pet-event', { type: 'celebrate' });
        await until(() => js("window.__petDesk.state().live2d?.activeClip?.action === 'celebrate' && window.__petDesk.state().live2d?.activeClip?.ready === true && window.__petDesk.state().image === 'live2d'"), 'celebrate 事件激活真实 VP9+Alpha WebM 片段且无需切离 Live2D 画布', 3500);
        await delay(220);
        pet.webContents.send('desk-pet-event', { type: 'restock', from: 20 });
        await until(() => js("window.__petDesk.state().live2d?.activeClip?.action === 'tr:celebrate->restock' && window.__petDesk.state().live2d?.activeClip?.directTransition === true && window.__petDesk.state().live2d?.activeClip?.windDown === false"), 'celebrate 播中触发 restock 直接切入 celebrate->restock 过渡桥而非退回待机', 3500);
        await until(() => js("window.__petDesk.state().live2d?.activeClip?.action === 'restock' && window.__petDesk.state().live2d?.activeClip?.seekStartMs === 250"), '过渡桥播完无缝接续 restock 峰值恢复段（seekStartMs=250）', 3500);
        await until(() => js("!document.getElementById('dp-stage').dataset.action && window.__petDesk.state().live2d?.activeClip === null"), 'restock 片段播完自动归还 Live2D 常态待机', 3500);

        // 桌前打字期间触发 celebrate → 先退桌再播片段；片段中段被拎起（fly → landed）立刻中断片段交回 Live2D
        pet.webContents.send('desk-pet-input', { type: 'key', key: 'A', row: 1, col: 0, hand: 'left' });
        await until(() => js("window.__petDesk.state().visible === true && window.__lastL2dParams?.ParamDeskMode === 1"), '打字进入桌前近景以测试退桌切片段');
        pet.webContents.send('desk-pet-event', { type: 'celebrate' });
        await until(() => js("window.__petDesk.state().visible === false && window.__petDesk.state().live2d?.activeClip?.action === 'celebrate' && window.__petDesk.state().live2d?.activeClip?.ready === true"), '桌前打字期间触发 celebrate 平滑退桌并切入 VP9+Alpha 片段', 3500);
        pet.webContents.send('desk-pet-event', { type: 'fly' });
        await until(() => js("document.getElementById('dp-stage').dataset.action === 'drag' && window.__petDesk.state().live2d?.activeClip === null"), '片段播放中被拎起立即暂停视频并切回 Live2D 拎起态', 2500);
        pet.webContents.send('desk-pet-event', { type: 'landed' });
        await until(() => js("!document.getElementById('dp-stage').dataset.action && window.__petDesk.state().live2d?.activeClip === null"), '落地结束干净回到 Live2D 待机', 2500);

        // Live2D 原生贴边：左贴边不 CSS 镜像 (no scaleX(-1))、向屏内注视、悬停探头不切站姿 wave、状态胶囊水平 0° 不裁边；1x 顶/底贴边在 240×86 视口内清晰可见
        deskPetMain.setDeskPetMini(true, 'left');
        pet.webContents.send('desk-pet-state', { ...fullView, badge: true, mini: petModel.miniPose('left') });
        await until(() => js("document.body.dataset.edge === 'left' && document.getElementById('dp-stage').dataset.mini === 'tuck' && window.__lastL2dParams?.ParamActPose === 11"), 'Live2D 左贴边进入原生探头姿态 11');
        // 贴边期间触发 celebrate 绝不劫持原生门框探头
        pet.webContents.send('desk-pet-event', { type: 'celebrate' });
        await delay(180);
        assert.equal(await js("window.__petDesk.state().live2d?.activeClip"), null, '贴边极简模式下 celebrate 不启用居中全身片段，保护贴边校准');
        await until(() => js("!document.getElementById('dp-stage').dataset.action && document.getElementById('dp-stage').dataset.mini === 'tuck'"), '贴边 celebrate 提示结束回到左半藏', 5500);
        await until(async () => await angle() === 18, 'Live2D 原生左贴边正向顺时针轻倾 +18°', 2500);
        const l2dLeftM = await matrix();
        assert.ok(l2dLeftM.a > 0, `Live2D 原生左贴边绝不镜像翻转（m.a > 0），实得 ${JSON.stringify(l2dLeftM)}`);
        assert.ok(await js("(window.__lastL2dParams?.ParamAngleX || 0) > 5 && (window.__lastL2dParams?.ParamEyeBallX || 0) > 0.2"), 'Live2D 左贴边向屏内（右）注视');
        const l2dLeftBadge = await badgeMetrics();
        assert.ok(!l2dLeftBadge.hidden && l2dLeftBadge.inBody && l2dLeftBadge.a === 1 && l2dLeftBadge.b === 0, `Live2D 左贴边状态胶囊水平 0°：${JSON.stringify(l2dLeftBadge)}`);
        assert.ok(l2dLeftBadge.left >= 3 && l2dLeftBadge.right <= l2dLeftBadge.w - 3 && l2dLeftBadge.top >= 1 && l2dLeftBadge.bottom <= l2dLeftBadge.h - 1, `Live2D 左贴边状态胶囊不裁边：${JSON.stringify(l2dLeftBadge)}`);
        const l2dLeftExt = await extent();
        const l2dSpot = await hoverIn(l2dLeftExt);
        assert.ok(l2dSpot, 'Live2D 左贴边探出的身体能正常悬停');
        await until(() => js("document.getElementById('dp-stage').dataset.mini === 'peek'"), 'Live2D 左贴边悬停触发 peek');
        await until(async () => await angle() === 10, 'Live2D 左贴边悬停探头轻倾 +10°', 2500);
        assert.notEqual(await js("document.getElementById('dp-stage').dataset.action"), 'wave', 'Live2D 左贴边悬停不切回站姿 wave');
        assert.equal(await hover(236, 2), false, '移开鼠标取消悬停');
        await until(() => js("document.getElementById('dp-stage').dataset.mini === 'tuck'"), 'Live2D 左贴边移开缩回 tuck');

        // Live2D 原生右贴边：同样不 CSS 镜像（m.a > 0）、反向轻倾 -18°、使用独立 pose=12 且向左注视
        deskPetMain.setDeskPetMini(true, 'right');
        pet.webContents.send('desk-pet-state', { ...fullView, badge: true, mini: petModel.miniPose('right') });
        await until(() => js("document.body.dataset.edge === 'right' && document.getElementById('dp-stage').dataset.mini === 'tuck' && window.__lastL2dParams?.ParamActPose === 12"), 'Live2D 右贴边进入原生不镜像探头姿态 12');
        await until(async () => await angle() === -18, 'Live2D 原生右贴边逆时针轻倾 -18°', 2500);
        const l2dRightM = await matrix();
        assert.ok(l2dRightM.a > 0, `Live2D 原生右贴边绝不镜像翻转（m.a > 0），实得 ${JSON.stringify(l2dRightM)}`);
        assert.ok(await js("(window.__lastL2dParams?.ParamAngleX || 0) < -5 && (window.__lastL2dParams?.ParamEyeBallX || 0) < -0.2"), 'Live2D 右贴边向屏内（左）注视');
        const l2dRightBadge = await badgeMetrics();
        assert.ok(!l2dRightBadge.hidden && l2dRightBadge.inBody && l2dRightBadge.a === 1 && l2dRightBadge.b === 0, `Live2D 右贴边状态胶囊水平 0°：${JSON.stringify(l2dRightBadge)}`);
        assert.ok(l2dRightBadge.left >= 3 && l2dRightBadge.right <= l2dRightBadge.w - 3 && l2dRightBadge.top >= 1 && l2dRightBadge.bottom <= l2dRightBadge.h - 1, `Live2D 右贴边状态胶囊不裁边：${JSON.stringify(l2dRightBadge)}`);

        // 1×（240×86）顶边与底边贴边：角色像素必须在视口内可见（>0 像素）且状态胶囊水平不裁边
        await mjs("window.tokenpulse.writePrefs({ deskPetScale: 1 })");
        await until(() => { const b = pet.getBounds(); return b.width === 240 && b.height === 86; }, '切换到 1× 窗口 240×86');
        const countPetPixels = async () => {
          await js("document.getElementById('dp-hint').style.visibility = 'hidden'; document.getElementById('dp-badge').style.visibility = 'hidden'");
          const image = await pet.webContents.capturePage(), { width, height } = image.getSize(), bits = image.toBitmap();
          await js("document.getElementById('dp-hint').style.visibility = ''; document.getElementById('dp-badge').style.visibility = ''");
          let count = 0;
          for (let i = 3; i < bits.length; i += 4) if (bits[i] > 40) count++;
          return count;
        };
        for (const edge of ['top', 'bottom']) {
          deskPetMain.setDeskPetMini(true, edge);
          pet.webContents.send('desk-pet-state', { ...fullView, scale: 1, badge: true, mini: petModel.miniPose(edge) });
          await until(() => js(`document.body.dataset.edge === '${edge}' && document.getElementById('dp-stage').dataset.mini === 'tuck'`), `1× Live2D 贴 ${edge} 边`);
          await delay(380);
          const visPx = await countPetPixels();
          assert.ok(visPx > 100, `1× 240×86 贴 ${edge} 边角色必须在窗口内清晰可见（实得 ${visPx} 像素）`);
          const bm1x = await badgeMetrics();
          assert.ok(!bm1x.hidden && bm1x.inBody && bm1x.a === 1 && bm1x.b === 0, `1× 贴 ${edge} 边胶囊水平 0°：${JSON.stringify(bm1x)}`);
          assert.ok(bm1x.left >= 2 && bm1x.right <= 238 && bm1x.top >= 1 && bm1x.bottom <= 85, `1× 贴 ${edge} 边胶囊完全收在 240×86 内：${JSON.stringify(bm1x)}`);
        }
        deskPetMain.setDeskPetMini(false);
        await until(() => js("!document.body.classList.contains('mini')"), '退出 Live2D 极简模式');
        await mjs("window.tokenpulse.writePrefs({ deskPetScale: 2 })");
        await until(() => { const b = pet.getBounds(); return b.width === 240 && b.height === 142; }, '恢复 2× 窗口');

        // 左右屏边完整工作态（work1/work2/think/workError/workWait + 悬空电脑常驻互动 + 零裁边零镜像 + 退回空闲还原门框探头）
        const l2dSideWorkDir = path.join(root, 'l2d-ui-side-work');
        fs.mkdirSync(path.join(l2dSideWorkDir, 'clips', 'transitions'), { recursive: true });
        fs.mkdirSync(path.join(l2dSideWorkDir, 'assets'), { recursive: true });
        fs.writeFileSync(path.join(l2dSideWorkDir, 'full.moc3'), fakeMoc3Full);
        fs.writeFileSync(path.join(l2dSideWorkDir, 'tex.png'), tinyPng);
        fs.writeFileSync(path.join(l2dSideWorkDir, 'assets', 'work_laptop_overlay.png'), tinyPng);
        fs.writeFileSync(path.join(l2dSideWorkDir, 'full.model3.json'), JSON.stringify({
          Version: 3,
          FileReferences: { Moc: 'full.moc3', Textures: ['tex.png'] },
        }));
        for (const clipName of ['work1', 'work2', 'think', 'workIn', 'workOut', 'workToThink', 'thinkToWork', 'workError', 'workWait', 'headPat']) {
          fs.writeFileSync(path.join(l2dSideWorkDir, 'clips', `${clipName}.webm`), tinyAlphaWebm);
        }
        fs.writeFileSync(path.join(l2dSideWorkDir, 'clips', 'transitions', 'work1__to__headPat.webm'), tinyAlphaWebm);
        fs.writeFileSync(path.join(l2dSideWorkDir, 'pet.json'), JSON.stringify({
          name: 'SideWorkLive2D',
          kind: 'live2d',
          live2d: {
            model: 'full.model3.json',
            mode: 'full',
            workLaptopOverlay: 'assets/work_laptop_overlay.png',
            actionClips: {
              work1: { file: 'clips/work1.webm', durationMs: 1200, stillMs: 400, loop: true, bottomShow: 0.587 },
              work2: { file: 'clips/work2.webm', durationMs: 1200, stillMs: 400, loop: true, bottomShow: 0.587 },
              think: { file: 'clips/think.webm', durationMs: 1200, stillMs: 400, loop: true, bottomShow: 0.587 },
              workIn: { file: 'clips/workIn.webm', durationMs: 320, stillMs: 160, bottomShow: 0.587 },
              workOut: { file: 'clips/workOut.webm', durationMs: 320, stillMs: 160, bottomShow: 0.587 },
              workToThink: { file: 'clips/workToThink.webm', durationMs: 260, stillMs: 130, bottomShow: 0.587 },
              thinkToWork: { file: 'clips/thinkToWork.webm', durationMs: 260, stillMs: 130, bottomShow: 0.587 },
              workError: { file: 'clips/workError.webm', durationMs: 550, stillMs: 220, bottomShow: 0.587 },
              workWait: { file: 'clips/workWait.webm', durationMs: 550, stillMs: 220, bottomShow: 0.587 },
              headPat: { file: 'clips/headPat.webm', durationMs: 700, stillMs: 240 },
            },
            actionTransitions: {
              'work1->headPat': {
                file: 'clips/transitions/work1__to__headPat.webm',
                durationMs: 360,
                stillMs: 0,
                endsAt: 'peak',
                keepsWorkLaptop: true,
                bottomShow: 0.587,
              },
            },
          },
        }));
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [l2dSideWorkDir] });
        await mjs("document.getElementById('dps-import').click()");
        await until(() => mjs("document.querySelectorAll('.dps-choice[data-kind^=pet-]').length === 4"), '导入左右边工作态测试 Live2D 宠物');
        const sideWorkId = await mjs("Array.from(document.querySelectorAll('.dps-choice[data-kind^=pet-]')).map(n => n.dataset.kind).find(id => id !== '" + soloId + "' && id !== '" + hybId + "' && id !== '" + fullIkId + "')");
        await delay(420);
        const sideBase = { ...fullView, pet: sideWorkId, badge: true };
        const stageBounds = () => js("(() => { const r = document.getElementById('dp-stage').getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: window.innerWidth, h: window.innerHeight }; })()");
        for (const edge of ['left', 'right']) {
          const idlePose = edge === 'left' ? 11 : 12;
          deskPetMain.setDeskPetMini(true, edge);
          await until(() => js("document.body.classList.contains('mini')"), `进入贴${edge}边极简模式`, 2500);
          await delay(650);
          pet.webContents.send('desk-pet-state', { ...sideBase, mode: 'idle', phase: null, tasks: 0, subagents: 0, mini: petModel.miniPose(edge) });
          await until(() => js(`document.body.dataset.edge === '${edge}' && document.getElementById('dp-stage').dataset.sideWork === '' && window.__lastL2dParams?.ParamActPose === ${idlePose} && window.__petDesk.state().live2d?.activeClip === null`), `贴${edge}边空闲保持原生探头 ${idlePose}`, 3500);

          // 进入工作态：完整展开 0° 不镜像舞台 + work1 循环 + 零裁边 + 胶囊居上不压画面
          pet.webContents.send('desk-pet-state', { ...sideBase, mode: 'work', phase: 'tool', tasks: 1, subagents: 0, mini: petModel.miniPose(edge) });
          await until(() => js("window.__petDesk.state().live2d?.activeClip?.action === 'work1' && window.__petDesk.state().live2d?.sideWorkLayoutActive === true && document.getElementById('dp-stage').dataset.sideWork === '1'"), `贴${edge}边工作态自动展开并播 work1`, 4000);
          await delay(360);
          const swMat = await matrix();
          assert.equal(swMat.a, 1, `贴${edge}边工作态不镜像不缩放（m.a=1），实得 ${JSON.stringify(swMat)}`);
          assert.equal(await angle(), 0, `贴${edge}边工作态 0° 正立不歪斜`);
          const swRect = await stageBounds();
          assert.ok(swRect.left >= -0.5 && swRect.right <= swRect.w + 0.5 && swRect.top >= -0.5 && swRect.bottom <= swRect.h + 0.5, `贴${edge}边工作态 72×56 完整舞台（含右侧悬空电脑）100% 落在窗口内零裁边：${JSON.stringify(swRect)}`);
          const swBadge = await badgeMetrics();
          assert.ok(!swBadge.hidden && swBadge.inBody && swBadge.a === 1 && swBadge.b === 0, `贴${edge}边工作态胶囊 0° 水平可见：${JSON.stringify(swBadge)}`);
          assert.ok(swBadge.left >= 3 && swBadge.right <= swBadge.w - 3 && swBadge.top >= 1 && swBadge.bottom <= swBadge.h - 1 && swBadge.bottom <= swRect.top + 2, `贴${edge}边工作态胶囊稳居舞台上方零遮挡零裁边：badge=${JSON.stringify(swBadge)} stage=${JSON.stringify(swRect)}`);

          // 双额度池 + 两个窗口：标签横成一行留在舞台上方，不能竖排压到头；悬停时让给提示条
          const win = (five, week) => [{ id: 'five', left: five, mood: 'ok' }, { id: 'week', left: week, mood: 'ok' }];
          const poolView = { ...sideBase, mode: 'work', phase: 'tool', tasks: 1, subagents: 0, mini: petModel.miniPose(edge), pools: [{ id: 'pool:gemini', label: 'Gemini', quota: 85, mood: 'ok', windows: win(100, 85) }, { id: 'pool:3p', label: 'Claude / GPT', quota: 96, mood: 'ok', windows: win(100, 96) }] };
          for (const scale of [4, 2]) {
            await mjs(`window.tokenpulse.writePrefs({ deskPetScale: ${scale} })`);
            const want = petModel.petWindowSize(scale);
            await until(() => { const b = pet.getBounds(); return b.width === want.width && b.height === want.height; }, `贴${edge}边切换到 ${scale}×`);
            pet.webContents.send('desk-pet-state', { ...poolView, scale });
            await until(() => js("document.getElementById('dp-stage').dataset.sideWork === '1' && document.querySelectorAll('#dp-badge [data-pool]').length === 2"), `贴${edge}边 ${scale}× 双额度标签`);
            await delay(360);
            const poolRect = await stageBounds(), poolBadge = await badgeMetrics();
            assert.ok(poolBadge.bottom <= poolRect.top && poolBadge.top >= 1 && poolBadge.left >= 3 && poolBadge.right <= poolBadge.w - 3, `贴${edge}边 ${scale}× 双额度标签在头顶上方、不裁边：badge=${JSON.stringify(poolBadge)} stage=${JSON.stringify(poolRect)}`);
            await js("document.body.classList.add('hover')");
            await until(() => js("getComputedStyle(document.getElementById('dp-badge')).opacity === '0'"), `贴${edge}边悬停时标签让给提示条`, 2000);
            await js("document.body.classList.remove('hover')");
          }

          // 多任务 work2 与思考 think
          pet.webContents.send('desk-pet-state', { ...sideBase, mode: 'work', phase: 'tool', tasks: 2, subagents: 1, mini: petModel.miniPose(edge) });
          await until(() => js("window.__petDesk.state().live2d?.activeClip?.action === 'work2' && window.__petDesk.state().live2d?.sideWorkLayoutActive === true"), `贴${edge}边多任务切入 work2`, 3000);
          pet.webContents.send('desk-pet-state', { ...sideBase, mode: 'work', phase: 'thinking', tasks: 1, subagents: 0, mini: petModel.miniPose(edge) });
          await until(() => js("window.__petDesk.state().live2d?.activeClip?.action === 'think' && window.__petDesk.state().live2d?.sideWorkLayoutActive === true"), `贴${edge}边思考态切入 think`, 3000);

          // 出错红叉牌 workError 与等待确认黄问号牌 workWait
          pet.webContents.send('desk-pet-state', { ...sideBase, mode: 'work', phase: 'tool', tasks: 1, subagents: 0, mini: petModel.miniPose(edge) });
          await until(() => js("window.__petDesk.state().live2d?.activeClip?.action === 'work1'"), `贴${edge}边回到 work1 测告警举牌`, 3000);
          pet.webContents.send('desk-pet-event', { type: 'alert', kind: 'error' });
          await until(() => js("window.__petDesk.state().live2d?.activeClip?.action === 'workError' && window.__petDesk.state().live2d?.sideWorkLayoutActive === true"), `贴${edge}边出错告警举红叉牌 workError`, 3000);
          pet.webContents.send('desk-pet-event', { type: 'alert', kind: 'waiting' });
          await until(() => js("window.__petDesk.state().live2d?.activeClip?.action === 'workWait' && window.__petDesk.state().live2d?.sideWorkLayoutActive === true"), `贴${edge}边等待确认举黄问号牌 workWait`, 3000);
          await until(() => js("window.__petDesk.state().live2d?.activeClip?.action === 'work1'"), `贴${edge}边 workWait 结束自动恢复 work1`, 3500);

          // 工作态点击头顶摸摸头热区：走 work1->headPat 直达过渡 + 前景悬空笔电常驻，播完直接回 work1
          const clickPt = await js("(() => { const r = document.getElementById('dp-stage').getBoundingClientRect(); return { x: Math.round(r.left + 36 * 2), y: Math.round(r.top + 8 * 2) }; })()");
          pet.webContents.sendInputEvent({ type: 'mouseDown', x: clickPt.x, y: clickPt.y, button: 'left', clickCount: 1 });
          pet.webContents.sendInputEvent({ type: 'mouseUp', x: clickPt.x, y: clickPt.y, button: 'left', clickCount: 1 });
          await until(() => js("window.__petDesk.state().live2d?.activeClip?.action === 'tr:work1->headPat' && window.__petDesk.state().live2d?.workLaptopActive === true && window.__petDesk.state().live2d?.sideWorkLayoutActive === true"), `贴${edge}边工作态点击头顶触发 work1->headPat 过渡桥`, 3000);
          await until(() => js("window.__petDesk.state().live2d?.activeClip?.action === 'headPat' && window.__petDesk.state().live2d?.activeClip?.workLaptopOverlay === true && window.__petDesk.state().live2d?.sideWorkLayoutActive === true"), `贴${edge}边 headPat 恢复段期间持续叠放前景悬空笔电且零裁边`, 3500);
          await until(() => js("window.__petDesk.state().live2d?.activeClip?.action === 'work1' && window.__petDesk.state().live2d?.activeClip?.workLaptopOverlay === false"), `贴${edge}边摸头结束后无缝回到 work1 且关闭前景笔电叠图`, 3500);

          // 切回空闲：播完 workOut 自动缩回原生门框探头
          pet.webContents.send('desk-pet-state', { ...sideBase, mode: 'idle', phase: null, tasks: 0, subagents: 0, mini: petModel.miniPose(edge) });
          await until(() => js(`window.__petDesk.state().live2d?.activeClip === null && window.__petDesk.state().live2d?.sideWorkLayoutActive === false && document.getElementById('dp-stage').dataset.sideWork === '' && window.__lastL2dParams?.ParamActPose === ${idlePose}`), `贴${edge}边退出工作态后播完 workOut 自动归还原生门框探头 ${idlePose}`, 4000);
        }
        deskPetMain.setDeskPetMini(false);
        await until(() => js("!document.body.classList.contains('mini')"), '退出左右边工作态极简模式');

        // 切回裸 Live2D 后在设置页移除核心 → 立即回落 missing-core
        await mjs(`document.querySelector('.dps-choice[data-kind="${soloId}"] .dps-pick').click()`);
        await until(() => js("window.__petDesk.state().live2d?.status === 'ready'"), '切回独立 Live2D');
        await mjs("document.getElementById('dps-remove-live2d-core').click()");
        await until(() => mjs("!document.getElementById('dps-remove-live2d-core')"), '设置页移除 Live2D 核心');
        await until(() => js("window.__petDesk.state().live2d?.status === 'missing-core'"), '移除核心后桌宠立即回落 missing-core');

        for (let k = 0; k < 4; k++) {
          await mjs("document.querySelector('.dps-remove').click()");
          await mjs("document.querySelector('.dps-remove').click()");
          await until(() => mjs(`document.querySelectorAll('.dps-choice[data-kind^=pet-]').length === ${3 - k}`), '清理 Live2D 测试宠物');
        }
        await until(() => js("document.getElementById('dp-stage').dataset.pet === 'squirrel' && !document.getElementById('dp-canvas').hidden"), '清理 Live2D 后回到松鼠');
        console.log('PASS desk pet UI: Live2D supports standalone & hybrid desk/full modes, live core import/removal, WebGL clipping masks, BongoCat auto-hideDesk, and frontParts two-pass compositing');
      } finally { dialog.showOpenDialog = origOpen; }
      console.log('PASS desk pet UI: legacy custom image pets suppress fallback paws, while layered pet.json desk packs switch body, custom hands, work-mode typing, poke isolation and privacy art');
    }
    // 内置宠物（松鼠）开启键鼠桌面时：站姿接管双手（hands=true），双击戳一下（poke）期间保留键鼠但自动隐去前景手，结束后恢复接管
    deskPetMain.deskPetInjectInput({ type: 'mousedelta', dx: 0, dy: 0 });
    pet.webContents.send('desk-pet-idle', 0);
    pet.webContents.send('desk-pet-state', { ...awake, desk: true, privacy: false });
    await until(() => js("window.__petDesk.state().visible === true && window.__petDesk.state().hands === true"), '松鼠空闲站姿接管双手');
    await tap(); await delay(80); await tap();
    await until(() => js("document.getElementById('dp-stage').dataset.action === 'poke' && window.__petDesk.state().visible === true && window.__petDesk.state().hands === false"), '松鼠 poke 反应期间保留键鼠但隐藏接管手，无悬空手');
    await until(() => js("!document.getElementById('dp-stage').dataset.action && window.__petDesk.state().hands === true"), 'poke 结束后无缝恢复双手接管', 4000);
    screen.getCursorScreenPoint = realCursor;

    // 英文模式自查：桌宠提示、对话气泡（quota + tasks + Swarm 子代理行与折叠）均无中文残留
    deskPetMain.openDeskPetBubble('tasks');
    bubble = await until(() => { const w = bubbleOf(); return w && w.isVisible() ? w : null; }, '英文模式测试打开气泡');
    const waitLoad = wc => new Promise(resolve => wc.once('did-finish-load', resolve));
    await bjs("localStorage.setItem('tokenpulse-lang', 'en')");
    const bLoaded = waitLoad(bubble.webContents), pLoaded = waitLoad(pet.webContents);
    bubble.webContents.reload();
    pet.webContents.reload();
    await Promise.all([bLoaded, pLoaded]);
    pet.webContents.send('desk-pet-state', { pet: 'squirrel', scale: 2, theme: 'light', fidget: false, badge: false, sound: false, quota: 75, mood: 'ok', account: 'Antigravity', mode: 'work', tasks: 1, waiting: 0, subagents: 2, mini: null });
    await until(() => js("document.getElementById('dp-hint').textContent === '1 task running (+2 subagents) · Antigravity 75% left'"), '英文模式桌宠提示');
    send({ view: 'quota', theme: 'light', opened: 2001, quota: 75, mood: 'ok', tasks: swarmTasks, account: { kind: 'antigravity', name: 'Antigravity · QA', plan: 'Pro', checkedAt: Date.now(), five: { used: 25, resetAt: 0, high: false }, week: null } });
    await until(() => bjs("document.querySelector('.bb-line')?.textContent === '2 tasks running · 5 subagents · 1 asking you›'"), '英文模式额度气泡任务摘要');
    send({ view: 'tasks', theme: 'dark', opened: 2002, tasks: { running: [{ key: 'antigravity:sw-root', kind: 'antigravity', agent: 'Antigravity', title: 'Swarm Upgrade', project: 'TokenPulse', status: 'waiting', since: Date.now() - 120_000, asking: true, subagents: 5, swarm: true, children: swarmChildren }, { key: 'claude:c-sub', kind: 'claude', agent: 'Claude Code', title: 'Audit', project: 'demo', status: 'tool', since: Date.now() - 60_000, subagents: 1, children: [{ key: 'claude:agent-1', name: 'Explore', status: 'working' }] }], recent: [] } });
    await until(() => bjs("document.querySelector('.bb-say')?.textContent === '2 tasks running (+6 subagents)~'"), '英文模式任务气泡标题');
    const enBubbleText = await bjs("document.getElementById('bb').textContent");
    assert.equal(/[\u4e00-\u9fff]/.test(enBubbleText), false, `英文模式气泡不应出现中文：${enBubbleText}`);
    assert.equal(await bjs("document.querySelector('.bb-sub-more')?.textContent"), '+1 more');
    assert.equal(await bjs("document.querySelector('.bb-task[data-key=\"claude:c-sub\"] .bb-sub-tag')?.textContent"), '+1 sub');
    assert.equal(await bjs("document.querySelector('.bb-sublist[data-parent=\"claude:c-sub\"] .bb-sub-chip')?.textContent"), 'Working');
    await bjs("localStorage.removeItem('tokenpulse-lang')");
    console.log('PASS desk pet UI: English mode renders subagent counts, Swarm tags, child rows and tooltip with no Chinese fallback');

    // 关掉：宠物窗口没了
    await mjs("document.getElementById('dps-toggle').click()");
    await until(() => !petOf() && !bubbleOf(), '关掉后窗口销毁');
    await until(() => mjs("document.getElementById('dps-toggle').getAttribute('aria-checked') === 'false' && document.getElementById('dps-reset').disabled"), '开关显示为关、「放回右下角」不可点');
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'data', 'prefs.json'), 'utf8')).deskPet, false);
    console.log('PASS desk pet UI: turning it off destroys the pet window and saves the setting');
  } catch (error) { failed = true; console.error('FAIL', error.stack || error.message); }
  finally { setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 临时目录删不掉不影响结果 */ } app.exit(failed ? 1 : 0); }, 300); }
});
require(path.join(appRoot, 'build/main/index.js'));
