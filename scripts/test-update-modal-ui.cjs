/*
 * 应用内新版本更新弹窗（原生 <dialog id="update-modal">）端到端 UI 测试。
 * 覆盖：跨版本合并日志安全渲染（防 XSS / CSP 零报错）、三个按钮（「下载并更新」「稍后提醒」「本次更新不再提醒」）、
 * 更高版本重新弹窗、下载实时进度与失败重试、便携版前往 GitHub 下载、静默模式不打扰、中英文零漏翻、深色模式与 900px 不溢出。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-update-modal-ui-'));
const home = path.join(root, 'home');
const dataDir = path.join(root, 'data');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
Object.assign(process.env, {
  TOKENPULSE_DATA_DIR: dataDir,
  AGENT_SWITCH_HOME: home,
  HOME: home,
  USERPROFILE: home,
  TOKENPULSE_CLAUDE_DIR: path.join(home, '.claude'),
  TOKENPULSE_CODEX_DIR: path.join(home, '.codex'),
  TOKENPULSE_GROK_DIR: path.join(home, '.grok'),
  TOKENPULSE_DEEPSEEK_DIR: path.join(home, '.deepseek'),
  TOKENPULSE_PI_DIR: path.join(home, '.pi', 'agent'),
  TOKENPULSE_ANTIGRAVITY_DIR: path.join(home, '.gemini', 'antigravity'),
  TOKENPULSE_DISABLE_PET: '1',
});
for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GROK_HOME']) delete process.env[key];
app.setPath('userData', path.join(root, 'electron'));
require('../build/core/quota.js').fetchOfficialQuota = async () => ({});

const pkgVersion = require('../package.json').version;
fs.writeFileSync(path.join(dataDir, 'prefs.json'), JSON.stringify({
  seenVersion: pkgVersion,
  onboarding: 'done',
  updateMode: 'prompt',
  autoUpdate: false,
  dismissedUpdateVersion: '',
}));

const watchdog = setTimeout(() => { console.error('FAIL update-modal UI: timed out'); app.exit(1); }, 90_000);
let checks = 0;
const pass = (name) => { checks += 1; console.log('PASS ' + name); };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

app.on('browser-window-created', (_ev, win) => {
  if (win.getTitle() === 'TokenPulse-Pet') return;
  const wc = win.webContents;
  const cspErrors = [];
  wc.on('console-message', (_e, level, msg) => {
    if (level >= 2 && /Content Security Policy|Refused to apply inline style/i.test(msg)) cspErrors.push(msg);
  });
  let ran = false;
  wc.on('did-finish-load', async () => {
    if (ran) return;
    ran = true;
    const e = (code) => wc.executeJavaScript(code, true);
    const text = (sel) => e(`document.querySelector(${JSON.stringify(sel)})?.textContent || ''`);
    const until = async (expr, ms = 12_000) => {
      const deadline = Date.now() + ms;
      while (!(await e(`Boolean(${expr})`))) {
        if (Date.now() > deadline) throw new Error('Timed out: ' + expr);
        await pause(60);
      }
    };

    try {
      await until("(!document.getElementById('boot') || document.getElementById('boot').classList.contains('done')) && typeof openUpdateModal === 'function'");

      let dismissedVer = '';
      let downloadAndInstallCalls = 0;
      let installCalls = 0;
      let snoozeCalls = 0;
      let mockState = {
        status: 'idle',
        currentVersion: '0.4.8',
        canInstall: true,
        updateMode: 'prompt',
        autoUpdate: false,
      };
      const pushState = (next) => {
        mockState = { ...mockState, ...next };
        wc.send('update-state', mockState);
      };

      for (const ch of ['update:state', 'update:check', 'update:download', 'update:download-and-install', 'update:snooze', 'update:dismiss', 'update:install']) {
        ipcMain.removeHandler(ch);
      }
      ipcMain.handle('update:state', () => mockState);
      ipcMain.handle('update:check', () => mockState);
      ipcMain.handle('update:download', () => mockState);
      ipcMain.handle('update:download-and-install', () => {
        downloadAndInstallCalls += 1;
        pushState({ status: 'downloading', progress: 45, installAfterDownload: true });
        return mockState;
      });
      ipcMain.handle('update:snooze', () => {
        snoozeCalls += 1;
        pushState({ installAfterDownload: false });
        return mockState;
      });
      ipcMain.handle('update:dismiss', (_ev, ver) => {
        dismissedVer = ver || mockState.version || '';
        pushState({ dismissedVersion: dismissedVer, installAfterDownload: false });
        return mockState;
      });
      ipcMain.handle('update:install', () => {
        installCalls += 1;
      });

      // 1. 推送跨 3 个版本的可用更新（含 XSS 恶意载荷测试）→ 软件内原生 <dialog> 自动弹出并安全合并渲染
      const mergedNotes = [
        { version: '0.4.11', title: 'TokenPulse v0.4.11', publishedAt: '2026-12-06T08:00:00Z', url: 'https://github.com/JohnMuyuan/TokenPulse/releases/tag/v0.4.11', body: '### 新功能\n- 支持 **应用内更新弹窗** 与 `semver` 合并\n  - 二级列表条目\n- <img src=x onerror="window.__xss=1"> 安全转义检查' },
        { version: '0.4.10', title: 'TokenPulse v0.4.10', publishedAt: '2026-12-03T08:00:00Z', url: 'https://github.com/JohnMuyuan/TokenPulse/releases/tag/v0.4.10', body: '- 修复 0.4.10 问题' },
        { version: '0.4.9', title: 'TokenPulse v0.4.9', publishedAt: '2026-12-01T08:00:00Z', url: 'https://github.com/JohnMuyuan/TokenPulse/releases/tag/v0.4.9', body: '- 改为仅读本机 Antigravity 额度' },
      ];
      pushState({
        status: 'available',
        version: '0.4.11',
        canInstall: true,
        updateMode: 'prompt',
        autoUpdate: false,
        releaseNotes: mergedNotes,
        skippedCount: 3,
        notesLoading: false,
        releaseUrl: 'https://github.com/JohnMuyuan/TokenPulse/releases/tag/v0.4.11',
      });
      await until("document.getElementById('update-modal')?.open === true");
      assert.equal(await e("Boolean(window.__xss)"), false, 'Markdown 渲染绝不执行内联 HTML/XSS');
      assert.equal(await e("document.querySelectorAll('#update-modal .update-release-block').length"), 3, '合并展示全部 3 个跨越版本');
      assert.match(await text('#update-modal'), /发现新版本 v0\.4\.11[\s\S]*v0\.4\.8 → v0\.4\.11[\s\S]*共跨越 3 个版本，已合并更新日志[\s\S]*v0\.4\.11[\s\S]*v0\.4\.10[\s\S]*v0\.4\.9[\s\S]*本次更新不再提醒[\s\S]*稍后提醒[\s\S]*下载并更新/);
      assert.equal(await e("document.getElementById('update-modal').getAttribute('role')"), null, '原生 <dialog> 不重复加 role="dialog"');
      pass('update modal auto-opens in-app with 3 merged release notes, 3 buttons, and safe DOM markdown rendering');

      // 2. 点击「稍后提醒」：关闭弹窗，本轮不再自动弹出，也不写入永久忽略
      await e("document.getElementById('update-modal-later').click()");
      await until("document.getElementById('update-modal')?.open === false");
      assert.equal(dismissedVer, '', '稍后提醒不应持久化忽略');
      pushState({ checkedAt: Date.now() });
      await pause(250);
      assert.equal(await e("document.getElementById('update-modal')?.open"), false, '同一版本稍后提醒后本轮不重复弹窗');
      pass('remind-later snoozes current session without persisting dismissal');

      // 3. 从设置 → 关于手动打开「查看更新内容」，点「下载并更新」看实时进度 → 下载完成 → 安装重启
      await e("openSettings('about')");
      await until("document.querySelector('#update-card .update-actions button')");
      assert.match(await text('#update-card'), /发现新版本 v0\.4\.11[\s\S]*查看更新内容[\s\S]*下载并更新/);
      await e("[...document.querySelectorAll('#update-card button')].find(b => b.textContent.includes('查看更新内容')).click()");
      await until("document.getElementById('update-modal')?.open === true");
      await e("document.getElementById('update-modal-action').click()");
      await until("document.getElementById('update-modal-progress')?.hidden === false");
      assert.equal(downloadAndInstallCalls, 1);
      assert.match(await text('#update-modal-progress'), /正在下载 v0\.4\.11[\s\S]*45%/);
      assert.equal(await e("document.getElementById('update-modal-action').disabled"), true);
      // 模拟下载完成
      pushState({ status: 'downloaded', progress: 100 });
      await until("document.getElementById('update-modal-action-text')?.textContent.includes('立即安装并重启')");
      await e("document.getElementById('update-modal-action').click()");
      await pause(100);
      assert.equal(installCalls, 1);
      // 模拟下载失败 → 显示重试按钮
      pushState({ status: 'error', error: '网络不通，稍后会自动重试' });
      await until("document.getElementById('update-modal-action-text')?.textContent.includes('重试下载')");
      assert.match(await text('#update-modal-progress'), /网络不通/);
      pass('download-and-update shows live progress, install-ready state, and error retry inside modal');

      // 4. 点击「本次更新不再提醒」：持久化版本号 0.4.11；同版本不再弹，新版本 0.4.12 再次自动弹出
      pushState({ status: 'available', version: '0.4.11' });
      await e("document.getElementById('update-modal-dismiss').click()");
      await until("document.getElementById('update-modal')?.open === false");
      assert.equal(dismissedVer, '0.4.11', '本次更新不再提醒持久化 0.4.11');
      pushState({ status: 'available', version: '0.4.11', checkedAt: Date.now() + 1000 });
      await pause(250);
      assert.equal(await e("document.getElementById('update-modal')?.open"), false, '已忽略的 0.4.11 不再弹窗');
      pushState({
        status: 'available',
        version: '0.4.12',
        releaseNotes: [{ version: '0.4.12', title: 'TokenPulse v0.4.12', publishedAt: '2026-12-08T08:00:00Z', url: 'https://github.com/JohnMuyuan/TokenPulse/releases/tag/v0.4.12', body: '- 更高版本 0.4.12' }, ...mergedNotes],
        skippedCount: 4,
        releaseUrl: 'https://github.com/JohnMuyuan/TokenPulse/releases/tag/v0.4.12',
      });
      await until("document.getElementById('update-modal')?.open === true && document.getElementById('update-modal-title')?.textContent.includes('0.4.12')");
      assert.equal(await e("document.querySelectorAll('#update-modal .update-release-block').length"), 4);
      pass('skip-this-version suppresses 0.4.11 permanently while newer 0.4.12 auto-prompts again');

      // 5. 便携版（canInstall: false）：同样弹出合并更新日志，主按钮为「前往 GitHub 下载」
      await e("document.getElementById('update-modal-later').click()");
      await until("document.getElementById('update-modal')?.open === false");
      await e("window.__openedUrls = []; window.open = (u) => { window.__openedUrls.push(u); return null; }; void 0;");
      pushState({
        status: 'available',
        version: '0.4.13',
        canInstall: false,
        reason: '便携版不支持自动更新，请到 GitHub 下载新版本',
        releaseNotes: [
          { version: '0.4.13', title: 'TokenPulse v0.4.13', publishedAt: '2026-12-09T08:00:00Z', url: 'https://github.com/JohnMuyuan/TokenPulse/releases/tag/v0.4.13', body: '- 便携版测试' },
          ...mergedNotes,
        ],
        skippedCount: 4,
        releaseUrl: 'https://github.com/JohnMuyuan/TokenPulse/releases/tag/v0.4.13',
      });
      await until("document.getElementById('update-modal')?.open === true");
      assert.equal(await text('#update-modal-action-text'), '前往 GitHub 下载');
      await e("document.getElementById('update-modal-action').click()");
      await until("document.getElementById('update-modal')?.open === false");
      assert.deepEqual(await e("window.__openedUrls"), ['https://github.com/JohnMuyuan/TokenPulse/releases/tag/v0.4.13']);
      assert.equal(downloadAndInstallCalls, 1, '便携版点击前往 GitHub 下载不调用原地下载 IPC');
      pass('portable build pops merged update modal with GitHub download button');

      // 6. 静默自动更新模式（updateMode: auto）不自动打扰弹窗
      pushState({ status: 'available', version: '0.4.14', canInstall: true, updateMode: 'auto', autoUpdate: true });
      await pause(300);
      assert.equal(await e("document.getElementById('update-modal')?.open"), false, '后台静默模式不弹更新弹窗');
      pass('auto silent update mode does not auto-open the update dialog');

      // 7. 英文翻译零漏翻、深色模式无默认黑字、900px 不溢出、零 CSP 报错
      await e("localStorage.setItem('tokenpulse-lang', 'en'); location.reload()");
      await until("document.documentElement.lang.startsWith('en') && (!document.getElementById('boot') || document.getElementById('boot').classList.contains('done'))");
      pushState({
        status: 'available',
        version: '0.4.15',
        canInstall: true,
        updateMode: 'prompt',
        autoUpdate: false,
        releaseNotes: [
          { version: '0.4.15', title: 'TokenPulse v0.4.15', publishedAt: '2026-12-10T08:00:00Z', url: 'https://github.com/JohnMuyuan/TokenPulse/releases/tag/v0.4.15', body: '- English release item' },
          { version: '0.4.14', title: 'TokenPulse v0.4.14', publishedAt: '2026-12-09T08:00:00Z', url: 'https://github.com/JohnMuyuan/TokenPulse/releases/tag/v0.4.14', body: '- Previous release item' },
        ],
        skippedCount: 2,
        notesTruncated: false,
        releaseUrl: 'https://github.com/JohnMuyuan/TokenPulse/releases/tag/v0.4.15',
      });
      await until("document.getElementById('update-modal')?.open === true");
      await pause(350);
      const enModal = await text('#update-modal');
      assert.ok(!/[一-鿿]/.test(enModal), '英文更新弹窗零残留中文: ' + enModal.match(/.{0,40}[一-鿿].{0,40}/)?.[0]);
      await e("setThemeMode('dark')");
      await pause(200);
      assert.deepEqual(
        await e("[...document.querySelectorAll('#update-modal *')].filter(n => [...n.childNodes].some(c => c.nodeType === 3 && c.nodeValue.trim()) && getComputedStyle(n).color === 'rgb(0, 0, 0)').map(n => n.className)"),
        [],
      );
      BrowserWindow.fromWebContents(wc).setSize(900, 800);
      await pause(200);
      assert.equal(await e("document.getElementById('update-modal').scrollWidth <= document.getElementById('update-modal').clientWidth + 1"), true);
      assert.deepEqual(cspErrors, [], '全程无 CSP 报错');
      pass('update modal passes English zero-miss, dark mode, 900px responsive, and CSP checks');

      console.log(`${checks}/${checks} update-modal UI checks passed`);
      clearTimeout(watchdog);
      app.exit(0);
    } catch (err) {
      console.error('FAIL update-modal UI', err);
      clearTimeout(watchdog);
      app.exit(1);
    }
  });
});

app.on('quit', () => {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
});
require('../build/main/index.js');
