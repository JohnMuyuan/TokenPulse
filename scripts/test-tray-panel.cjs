'use strict';
/*
 * 托盘小面板（src/main/tray-panel.ts）里不依赖窗口的两块：从快照里挑数据、算面板该放在哪。
 * 面板本身的界面在 test-tray-panel-ui.cjs（Electron）。
 */
const assert = require('node:assert/strict');
const { trayPanelData, panelBounds } = require('../build/main/tray-panel');
const { agyQuotaAccounts } = require('../build/main/antigravity-quota');

const now = Date.now();
const snapshot = {
  totals: { today: { tokens: 1234567, costUsd: 3.5 } },
  accounts: [
    { kind: 'claude', plan: 'max', lastCheckedAt: now - 1000, accountLabel: 'secret@example.com', five: { used: 36.4, resetAt: now + 3600000, etaAt: now + 60000, runsOutBeforeReset: true, pressure: 'high', elapsedH: 4, leftH: 1 }, week: { used: 140, resetAt: now + 86400000, runsOutBeforeReset: false, pressure: 'none' } },
    { kind: 'grok', lastSampleAt: now - 5000, week: { used: -3 } },
    { kind: 'chatgpt' },
  ],
};
const agents = [{ app: 'codex', label: 'Codex', current: 'Relay', readOnly: false, providers: [{ id: 'p1', name: 'Relay', active: true }] }];
const data = trayPanelData(snapshot, 'dark', account => 'T-' + account.kind, agents);
assert.deepEqual(data.agents, agents, '供应商原样带上');
assert.equal(data.theme, 'dark');
assert.deepEqual(data.today, { tokens: 1234567, costUsd: 3.5 });
assert.deepEqual(data.accounts.map(a => a.kind), ['claude', 'grok'], '一个窗口都没有的账号不列');
assert.deepEqual(data.accounts[0], { kind: 'claude', name: 'T-claude', plan: 'max', checkedAt: now - 1000,
  // pace：时间过了 4 / (4 + 1) = 80%；没有起止时间的窗口是 -1
  five: { used: 36.4, resetAt: now + 3600000, etaAt: now + 60000, runsOut: true, pace: 80 }, week: { used: 100, resetAt: now + 86400000, etaAt: 0, runsOut: false, pace: -1 } });
assert.deepEqual(data.accounts[1], { kind: 'grok', name: 'T-grok', plan: '', checkedAt: now - 5000, five: null, week: { used: 0, resetAt: 0, etaAt: 0, runsOut: false, pace: -1 } });
assert.equal(JSON.stringify(data).includes('secret@example.com'), false, '只带名字，不带快照里别的账号字段');
assert.deepEqual(trayPanelData(null, 'light', () => '').accounts, []); assert.deepEqual(trayPanelData(null, 'light', () => '').agents, []);
// 后台账号（「后台账号少查一点」）带上 quiet，面板放宽过期判断；别的账号没有这一项
const quietData = trayPanelData({ ...snapshot, accounts: [{ ...snapshot.accounts[0], quiet: true }, snapshot.accounts[1]] }, 'light', () => '');
assert.equal(quietData.accounts[0].quiet, true); assert.equal('quiet' in quietData.accounts[1], false);
// Antigravity 多账号摘要：取最紧张的 5h 与周窗口合并到托盘面板里，标题只带显示名
const agyExtras = agyQuotaAccounts({
  installed: true, running: true, loading: false, history: [], registeredCount: 2, multiAccount: true,
  accounts: [
    { id: 'antigravity:a1', displayName: '主号', accountHint: '', inLocal: true, cloudAuth: true, usable: true, autoRenew: true, waitLocal: false, needsLogin: false, shareMode: 'auto', familyShared: false, familyPeers: [], loading: false, history: [],
      last: { at: now - 2000, ok: true, tier: 'Pro', groups: [
        { key: 'gemini', title: 'Gemini', models: ['gemini'], used: 15, remaining: 85, resetAt: new Date(now + 2 * 3600e3).toISOString(), week: { used: 12, remaining: 88, resetAt: new Date(now + 5 * 86400e3).toISOString() } },
        { key: 'claude', title: 'Claude', models: ['claude'], used: 72, remaining: 28, resetAt: new Date(now + 1 * 3600e3).toISOString(), week: { used: 45, remaining: 55, resetAt: new Date(now + 4 * 86400e3).toISOString() } },
      ] } },
    { id: 'antigravity:a2', displayName: 'empty', accountHint: '', inLocal: false, cloudAuth: false, usable: false, autoRenew: false, waitLocal: true, needsLogin: false, shareMode: 'auto', familyShared: false, familyPeers: [], loading: false, history: [] },
  ],
}, now, { week: 'default', five: 'relaxed' });
const withAgy = trayPanelData(snapshot, 'dark', a => a.displayName ? `${a.kind} · ${a.displayName}` : a.kind, agents, agyExtras);
const agyCard = withAgy.accounts.find(a => a.kind === 'antigravity');
assert.ok(agyCard, '有分组数据的 Antigravity 账号进入托盘面板');
assert.equal(withAgy.accounts.filter(a => a.kind === 'antigravity').length, 1, '没拉到额度的 Antigravity 账号跳过');
assert.equal(agyCard.name, 'antigravity · 主号');
assert.equal(agyCard.plan, 'Pro');
assert.equal(agyCard.five.used, 72, '5h 选最紧张的分组');
assert.equal(agyCard.week.used, 45, '周窗口选最紧张的分组');
assert.deepEqual(agyCard.pools?.map(p => [p.id, p.label, p.five?.used, p.week?.used]), [
  ['pool:gemini', 'Gemini', 15, 12],
  ['pool:3p', 'Claude', 72, 45],
], '托盘面板保留 Antigravity 各独立额度池的 5h 与周窗口');
// 预计消耗字段提取与边界过滤（仅上升且未满时输出 projected，最高封顶 200）
const projData = trayPanelData({
  totals: { today: { tokens: 0, costUsd: 0 } },
  accounts: [{
    kind: 'claude', plan: 'max', lastCheckedAt: now - 1000,
    five: { used: 38, resetAt: now + 3600000, projectedAtReset: 74.24, ratePerH: 6, pressure: 'none' },
    week: { used: 55, resetAt: now + 86400000, projectedAtReset: 245, ratePerH: 10, pressure: 'high' },
  }, {
    kind: 'chatgpt', plan: 'plus', lastCheckedAt: now - 1000,
    five: { used: 45, resetAt: now + 3600000, projectedAtReset: 45, ratePerH: 0, pressure: 'none' },
    week: { used: 100, resetAt: now + 86400000, projectedAtReset: 130, ratePerH: 5, pressure: 'high' },
  }],
}, 'light', a => a.kind);
assert.equal(projData.accounts[0].five.projected, 74.2);
assert.equal(projData.accounts[0].week.projected, 200);
assert.equal('projected' in projData.accounts[1].five, false, '无新增趋势时不带 projected');
assert.equal('projected' in projData.accounts[1].week, false, '已满 100% 时不带 projected');

// Antigravity 携带 insight 预测时透传 projectedAtReset 到托盘窗口
const agyInsightProj = agyQuotaAccounts({
  installed: true, running: true, loading: false, history: [], registeredCount: 1, multiAccount: false,
  accounts: [{
    id: 'antigravity:a1', displayName: '主号', accountHint: '', inLocal: true, cloudAuth: true, usable: true, autoRenew: true, waitLocal: false, needsLogin: false, shareMode: 'auto', familyShared: false, familyPeers: [], loading: false, history: [],
    last: { at: now - 1000, ok: true, tier: 'Ultra', groups: [{ key: 'claude', title: 'Claude', models: ['claude'], used: 40, remaining: 60, resetAt: new Date(now + 2 * 3600e3).toISOString(), week: { used: 58, remaining: 42, resetAt: new Date(now + 3 * 86400e3).toISOString() } }] },
    insight: { groups: [{ key: 'claude', title: 'Claude', models: ['claude'], five: { used: 40, ratePerHour: 12, projected: 86, etaAt: null }, week: { used: 58, ratePerHour: 0.7, projected: 105, etaAt: now + 2 * 86400e3 } }] },
  }],
}, now, { week: 'default', five: 'relaxed' });
const agyProjTray = trayPanelData(null, 'dark', a => a.kind, [], agyInsightProj);
assert.equal(agyProjTray.accounts[0].five.projected, 86);
assert.equal(agyProjTray.accounts[0].week.projected, 105);
console.log('PASS tray panel: data picked from the snapshot, clamped, accounts without quota skipped, background accounts marked, Antigravity multi-account merged');

const size = { width: 340, height: 400 }, work = { x: 0, y: 0, width: 1920, height: 1040 };
// 任务栏在下：面板在图标正上方，贴着可用区域的底边
assert.deepEqual(panelBounds({ x: 1700, y: 1048, width: 24, height: 24 }, work, size), { x: 1542, y: 630, width: 340, height: 400 });
// 图标靠屏幕右边：不超出屏幕
assert.equal(panelBounds({ x: 1900, y: 1048, width: 24, height: 24 }, work, size).x, 1920 - 340 - 10);
// 任务栏在上 / 左 / 右
assert.equal(panelBounds({ x: 900, y: 4, width: 24, height: 24 }, { x: 0, y: 40, width: 1920, height: 1040 }, size).y, 50);
assert.deepEqual(panelBounds({ x: 10, y: 500, width: 24, height: 24 }, { x: 48, y: 0, width: 1872, height: 1080 }, size), { x: 58, y: 312, width: 340, height: 400 });
assert.equal(panelBounds({ x: 1890, y: 500, width: 24, height: 24 }, { x: 0, y: 0, width: 1872, height: 1080 }, size).x, 1872 - 340 - 10);
// 副屏在左边（坐标是负的）、内容比屏幕还高
assert.deepEqual(panelBounds({ x: -300, y: 1048, width: 24, height: 24 }, { x: -1920, y: 0, width: 1920, height: 1040 }, { width: 340, height: 2000 }), { x: -458, y: 10, width: 340, height: 1020 });
console.log('PASS tray panel: placed next to the tray icon on any taskbar edge, kept inside the work area');
process.exit(0);
