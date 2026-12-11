/*
 * Antigravity 整窗容量折算（main/antigravity-quota.ts 的 buildWindowInsight / weightedMedian）。
 * 1% 额度对应多少 Token 随用的型号变化很大：早几天主要用便宜的 Flash（同样 1% 多十几倍 Token），
 * 最近只用 Argon。容量只看最近几个窗口、取按百分比加权的中位数，不能被早先的窗口或个别窗口带偏。
 * 一次性数据目录，不碰真实的 ~/.tokenpulse。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-agy-capacity-'));
Object.assign(process.env, { TOKENPULSE_DATA_DIR: path.join(root, 'data'), TOKENPULSE_ANTIGRAVITY_DIR: path.join(root, 'antigravity') });
fs.mkdirSync(path.join(root, 'data'), { recursive: true });

const H = 3_600_000;
const now = Date.UTC(2026, 10, 10, 12, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const KEY = 'Gemini 3.8 Flash|Gemini 4 Argon';
// 10 个首尾相接的 5 小时窗口，最后一个还在进行中。每个窗口用到 10%；
// 前 4 个（早几天）每 1% 约 3000 万 Token（Flash 为主），后 6 个每 1% 200 万（Argon），其中第 8 个混进一个 Flash 窗口
const tokensPerPct = [30e6, 30e6, 30e6, 30e6, 2e6, 2e6, 2e6, 30e6, 2e6, 2e6];
const firstStart = now - 9 * 5 * H - 2 * H;
const windows = tokensPerPct.map((perPct, i) => ({ start: firstStart + i * 5 * H, reset: firstStart + (i + 1) * 5 * H, perPct }));
const history = [], rows = [];
for (const w of windows) {
  for (const [offset, used] of [[10 * 60_000, 0], [2 * H, 5], [4 * H, 10]]) {
    if (w.start + offset > now) continue;
    history.push({ at: w.start + offset, groups: [{ key: KEY, used, resetAt: iso(w.reset), weekUsed: 5, weekResetAt: iso(now + 4 * 24 * H) }] });
  }
  // 窗口里的本机请求：10% 对应的 Token 分两次
  for (const at of [w.start + H, w.start + 3 * H]) if (at <= now) rows.push({ at, model: 'gemini-4-argon', effort: 'high', tokens: w.perPct * 5, costUsd: w.perPct * 5 / 1e6, calls: 1, input: w.perPct * 5, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 1, source: 'Antigravity', kind: 'antigravity' });
}
const current = windows.at(-1);
const used = 5; // 当前窗口采样到的 2 小时那一刻
fs.writeFileSync(path.join(root, 'data', 'antigravity-quota.json'), JSON.stringify({
  last: { at: now - 60_000, ok: true, plan: 'Pro', groups: [{ key: KEY, title: 'Gemini Models', models: ['Gemini 4 Argon', 'Gemini 3.8 Flash'], used, resetAt: iso(current.reset), week: { used: 5, resetAt: iso(now + 4 * 24 * H) } }] },
  history, notified: {},
}));

const mod = require('../build/main/antigravity-quota');
let checks = 0;
const pass = (name) => { checks++; console.log('PASS ' + name); };
try {
  assert.equal(mod.weightedMedian([[1, 1], [2, 1], [100, 1]]), 2, '中位数不受极端值影响');
  assert.equal(mod.weightedMedian([[1, 1], [3, 1]]), 2, '正好一半时取两边平均');
  assert.equal(mod.weightedMedian([[10, 1], [20, 5]]), 20, '按权重');
  assert.equal(mod.weightedMedian([]), 0);
  pass('weightedMedian picks the value where cumulative weight passes half');

  const q = new mod.AntigravityQuota({ now: () => now, fetcher: async () => null });
  q.recentRows = () => rows;
  const five = q.buildInsight(now).groups[0].five;
  const history5 = q.buildInsight(now).groups[0].capacityHistory.five;
  assert.ok(history5.length >= 9, `每个窗口都折算出一个点（${history5.length}）`);
  // 现在的用法：每 1% 200 万 → 整窗约 2 亿。旧算法（30 天全部窗口、总 Token ÷ 总百分比）会得到十几亿
  const full = five.capacity.fullTokens;
  assert.ok(full >= 150e6 && full <= 250e6, `整窗容量跟着最近的用法（约 2 亿），实际 ${full}`);
  const pooled = history5.reduce((s, p) => s + p.tokens, 0) / history5.reduce((s, p) => s + p.usedPct, 0) * 100;
  assert.ok(pooled > 5 * full, `对照：全部窗口合起来平均会被早先的用法带偏好几倍（${Math.round(pooled)}）`);
  assert.equal(five.capacity.intervals, 6, '只用最近 6 个 5 小时窗口');
  assert.equal(five.capacity.remainingTokens, Math.round(full * (100 - used) / 100), '剩余可用按同一个容量算');
  pass('5-hour capacity follows the recent windows and ignores older or one-off different-usage windows');

  // 组内型号随 Google 上下线变化（如新增 Carbon / Hydrogen / Orchestrator 或移除 GPT-OSS 120B）时，同池历史采样与容量趋势不断裂；无标签内部模型不伪造 medium 等级
  const evolvedKeys = [
    'Gemini 3.8 Flash|Gemini 4 Argon',
    'Gemini 3.8 Flash|Gemini 4 Argon|Gemini 4 Carbon',
    'Gemini 3.8 Flash|Gemini 4 Argon|Gemini 4 Carbon|Gemini 4 Hydrogen',
    'Gemini 3.8 Flash|Gemini 4 Argon|Gemini 4 Carbon|Gemini 4 Hydrogen|Orchestrator',
  ];
  const evolvedHistory = history.map((s, idx) => ({
    at: s.at,
    groups: [
      { ...s.groups[0], key: evolvedKeys[Math.min(evolvedKeys.length - 1, Math.floor(idx / 7))] },
      { key: idx < 14 ? 'Claude Opus 5.5|Claude Sonnet 5.5|GPT-OSS 120B' : 'Claude Opus 5.5|Claude Sonnet 5.5', used: 8, resetAt: iso(current.reset), weekUsed: 12, weekResetAt: iso(now + 4 * 24 * H) },
    ],
  }));
  const latestGeminiKey = evolvedKeys[evolvedKeys.length - 1];
  const latest3pKey = 'Claude Opus 5.5|Claude Sonnet 5.5';
  let notifyCount = 0;
  fs.writeFileSync(path.join(root, 'data', 'antigravity-quota.json'), JSON.stringify({
    last: {
      at: now - 60_000, ok: true, plan: 'Pro',
      groups: [
        { key: latestGeminiKey, title: 'Gemini Models', models: latestGeminiKey.split('|'), used, resetAt: iso(current.reset), week: { used: 5, resetAt: iso(now + 4 * 24 * H) } },
        { key: latest3pKey, title: 'Claude models', models: latest3pKey.split('|'), used: 85, resetAt: iso(current.reset), week: { used: 12, resetAt: iso(now + 4 * 24 * H) } },
      ],
    },
    history: evolvedHistory,
    notified: { 'Claude Opus 5.5|Claude Sonnet 5.5|GPT-OSS 120B': Date.parse(iso(current.reset)) },
  }));
  const qEvolved = new mod.AntigravityQuota({
    now: () => now,
    notifyAt: () => 80,
    notify: () => { notifyCount += 1; },
    fetcher: async () => null,
  });
  qEvolved.recentRows = () => [
    ...rows,
    { at: now - 30 * 60_000, model: 'gemini-3.8-flash-tiered', tokens: 50000, costUsd: 0.025, calls: 3, input: 48000, output: 2000, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 3, source: 'Antigravity', kind: 'antigravity' },
    { at: now - 40 * 60_000, model: 'claude-opus-5-5', effort: 'high', tokens: 800000, costUsd: 4.0, calls: 2, input: 750000, output: 50000, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 2, source: 'Antigravity', kind: 'antigravity' },
  ];
  const insEvolved = qEvolved.buildInsight(now);
  assert.equal(insEvolved.groups[0].capacityHistory.five.length, history5.length, 'Gemini 组增补型号后保留完整历史容量点');
  assert.ok(insEvolved.groups[1].capacityHistory.five.length >= 1, 'Claude 组移除 GPT-OSS 后仍串联同池采样');
  const tieredRow = insEvolved.modelCapacities.find((m) => m.model === 'gemini-3.8-flash-tiered');
  assert.ok(tieredRow && tieredRow.effort === '' && tieredRow.recentCalls === 3, '无标签内部模型不伪造 medium 思考等级');
  qEvolved.check(qEvolved.state().last.groups);
  assert.equal(notifyCount, 1, '首次切到 pool 标识写入提醒记录，之后同窗口换 key 不重复弹通知');
  qEvolved.check([{ key: 'Claude Opus 5.5', title: 'Claude models', models: ['Claude Opus 5.5'], used: 90, resetAt: iso(current.reset) }]);
  assert.equal(notifyCount, 1, '同一重置窗口内型号再变也不会重复通知');
  pass('pool identity bridges model additions/removals and unlabeled internal models keep empty effort');

  // 4. 家庭组共享额度防偏移（情形 A）：本机无请求时段由家庭成员产生的 +35% 额度激增自动归入 offPoints，整窗容量保持 ~2 亿不坍缩
  const famNow = current.start + 3 * H + 10 * 60_000;
  const famHistory = [
    ...history.filter((s) => s.at < current.start),
    { at: current.start + 10 * 60_000, groups: [{ key: KEY, used: 0, resetAt: iso(current.reset), weekUsed: 5, weekResetAt: iso(now + 4 * 24 * H) }] },
    { at: current.start + H, groups: [{ key: KEY, used: 5, resetAt: iso(current.reset), weekUsed: 7, weekResetAt: iso(now + 4 * 24 * H) }] },
    // [H, 2H] 本机完全空闲，家庭组成员用掉 +35%（5% → 40%）
    { at: current.start + 2 * H, groups: [{ key: KEY, used: 40, resetAt: iso(current.reset), weekUsed: 15, weekResetAt: iso(now + 4 * 24 * H) }] },
    // [2H, 3H] 家庭成员停手，本机也空闲（40% → 40%）
    { at: current.start + 3 * H, groups: [{ key: KEY, used: 40, resetAt: iso(current.reset), weekUsed: 15, weekResetAt: iso(now + 4 * 24 * H) }] },
  ];
  const famRows = [
    ...rows.filter((r) => r.at < current.start),
    // 当前窗口本机只在前半小时用了 5% 对应的 1000 万 Token（独享基准每 1% = 200 万，整窗 = 2 亿）
    { at: current.start + 30 * 60_000, model: 'gemini-4-argon', effort: 'high', tokens: 10e6, costUsd: 10, calls: 1, input: 10e6, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 1, source: 'Antigravity', kind: 'antigravity' },
  ];
  fs.writeFileSync(path.join(root, 'data', 'antigravity-quota.json'), JSON.stringify({
    last: {
      at: famNow - 60_000, ok: true, plan: 'Pro',
      groups: [{ key: KEY, title: 'Gemini Models', models: ['Gemini 4 Argon', 'Gemini 3.8 Flash'], used: 40, resetAt: iso(current.reset), week: { used: 15, resetAt: iso(now + 4 * 24 * H) } }],
    },
    history: famHistory,
    notified: {},
  }));
  const qFamIdle = new mod.AntigravityQuota({ now: () => famNow, fetcher: async () => null });
  qFamIdle.recentRows = () => famRows;
  const insFamIdle = qFamIdle.buildInsight(famNow);
  const gFamIdle = insFamIdle.groups[0].five;
  // 若不剔除家庭组涨幅，10M / 40% * 100 只有 25M（缩水 8 倍）；剔除后整窗容量稳在 ~200M
  assert.equal(gFamIdle.shared.offPoints, 35, '本机空闲时段的 +35% 被准确识别为外部消耗');
  assert.equal(gFamIdle.shared.localUsedPct, 5);
  assert.equal(gFamIdle.shared.externalUsedPct, 35);
  assert.ok(gFamIdle.capacity.fullTokens >= 180e6 && gFamIdle.capacity.fullTokens <= 220e6, `整窗容量零偏移（实际 ${gFamIdle.capacity.fullTokens}）`);
  const curCapPt = insFamIdle.groups[0].capacityHistory.five.at(-1);
  assert.ok(curCapPt.fullTokens >= 180e6 && curCapPt.fullTokens <= 220e6, `当前窗口点本身也按净本机 +5% 折算（实际 ${curCapPt.fullTokens}）`);
  assert.equal(curCapPt.excludedPct, 35);
  assert.equal(gFamIdle.etaAt, null, '家庭成员突发停止后不再按峰值速度误报耗尽');
  const tlFam = qFamIdle.timeline();
  assert.equal(tlFam['g0-five'].offMachine.points, 35, '时间线输出家庭组/他端区间供橙色条渲染');
  pass('family group idle spike (+35%) is stripped as offPoints with zero capacity or ETA drift');

  // 5. 家庭组共享额度防偏移（情形 B）：同一采样区间内本机与家庭成员同时使用，coUsedPoints 并发滤波防止单窗口容量坍缩；solo 模式可手动关闭扣除
  const coHistory = [
    ...history.filter((s) => s.at < current.start),
    { at: current.start + 10 * 60_000, groups: [{ key: KEY, used: 0, resetAt: iso(current.reset), weekUsed: 5, weekResetAt: iso(now + 4 * 24 * H) }] },
    // 同一区间本机只用了 1000 万 Token（$10，按历史独享基准约值 5%），但家庭成员同时猛刷了 +35%，合计跳到 40%
    { at: current.start + 2 * H, groups: [{ key: KEY, used: 40, resetAt: iso(current.reset), weekUsed: 15, weekResetAt: iso(now + 4 * 24 * H) }] },
  ];
  const coRows = [
    ...rows.filter((r) => r.at < current.start),
    { at: current.start + H, model: 'gemini-4-argon', effort: 'high', tokens: 10e6, costUsd: 10, calls: 1, input: 10e6, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 1, source: 'Antigravity', kind: 'antigravity' },
  ];
  fs.writeFileSync(path.join(root, 'data', 'antigravity-quota.json'), JSON.stringify({
    last: {
      at: current.start + 2 * H, ok: true, plan: 'Pro',
      groups: [{ key: KEY, title: 'Gemini Models', models: ['Gemini 4 Argon', 'Gemini 3.8 Flash'], used: 40, resetAt: iso(current.reset), week: { used: 15, resetAt: iso(now + 4 * 24 * H) } }],
    },
    history: coHistory,
    notified: {},
  }));
  const qCo = new mod.AntigravityQuota({ now: () => current.start + 2 * H + 60_000, fetcher: async () => null });
  qCo.recentRows = () => coRows;
  const insCo = qCo.buildInsight(current.start + 2 * H + 60_000);
  const gCo = insCo.groups[0].five;
  assert.ok(gCo.shared.coUsedPoints >= 30, `同期多人共用的外部涨幅被识别剥离（coUsedPoints=${gCo.shared.coUsedPoints}）`);
  const coCurPt = insCo.groups[0].capacityHistory.five.at(-1);
  assert.ok(coCurPt.fullTokens >= 150e6 && coCurPt.fullTokens <= 250e6, `并发区间容量点未坍缩到 25M（实际 ${coCurPt.fullTokens}）`);
  pass('simultaneous family co-usage spike is caught by coUsedPoints outlier guard without collapsing capacity');

  // 6. 多账号家庭组共享池自动指纹识别（detectFamilyLinks）：同秒级重置 + 同步消耗的两个家庭号自动关联，独立工作号互不干扰
  const accMod = require('../build/core/antigravity-accounts');
  const idFamA = accMod.rememberAgyAccount({ email: 'member-a@family.test', credential: { token: 't-a', refreshToken: 'r-a', expiresAt: famNow + 3600_000 } }, true, famNow);
  const idFamB = accMod.rememberAgyAccount({ email: 'member-b@family.test', credential: { token: 't-b', refreshToken: 'r-b', expiresAt: famNow + 3600_000 } }, true, famNow);
  const idWork = accMod.rememberAgyAccount({ email: 'engineer@work.test', credential: { token: 't-w', refreshToken: 'r-w', expiresAt: famNow + 3600_000 } }, true, famNow);

  const sharedGroup = [{ key: KEY, title: 'Gemini Models', models: ['Gemini 4 Argon', 'Gemini 3.8 Flash'], used: 42, resetAt: iso(current.reset), week: { used: 18, resetAt: iso(now + 4 * 24 * H) } }];
  const workGroup = [{ key: KEY, title: 'Gemini Models', models: ['Gemini 4 Argon', 'Gemini 3.8 Flash'], used: 12, resetAt: iso(current.reset + 90 * 60_000), week: { used: 4, resetAt: iso(now + 5 * 24 * H) } }];
  fs.writeFileSync(path.join(root, 'data', 'antigravity-quota.json'), JSON.stringify({
    accounts: {
      [idFamA]: { last: { at: famNow, ok: true, plan: 'Pro', groups: sharedGroup }, history: [], notified: {} },
      [idFamB]: { last: { at: famNow, ok: true, plan: 'Pro', groups: sharedGroup }, history: [], notified: {} },
      [idWork]: { last: { at: famNow, ok: true, plan: 'Ultra', groups: workGroup }, history: [], notified: {} },
    },
  }));
  const qMulti = new mod.AntigravityQuota({ now: () => famNow, fetcher: async () => null });
  qMulti.recentRows = () => [];
  const multiState = qMulti.state();
  assert.equal(multiState.multiAccount, false, '仅展示当前本机活跃的单个账号');
  assert.equal(multiState.accounts.length, 1);
  assert.equal(multiState.switchAccounts.length, 3);
  const stA = multiState.accounts[0];
  assert.equal(stA.id, idFamA);
  assert.equal(stA.familyShared, true, '家庭号 A 自动识别为共享池');
  assert.deepEqual(stA.familyPeers, ['member-b']);
  qMulti.onAccountSwitched('member-b@family.test', false);
  const stB = qMulti.state().accounts[0];
  assert.equal(stB.id, idFamB);
  assert.equal(stB.familyShared, true, '切到家庭号 B 时仍识别为同一共享池');
  assert.equal(stA.familyGroupId, stB.familyGroupId, '两个家庭号归入同一个 familyGroupId');
  assert.deepEqual(stB.familyPeers, ['member-a']);
  qMulti.onAccountSwitched('engineer@work.test', false);
  const stW = qMulti.state().accounts[0];
  assert.equal(stW.id, idWork);
  assert.equal(stW.familyShared, false, '独立工作号不会被误判进家庭组');
  assert.equal(stW.familyGroupId, undefined);
  qMulti.stop();
  pass('detectFamilyLinks links shared family accounts across preserved snapshots while showing only the active local account');

  // 7. 误归属历史自动追回与非破坏性混组清洗（即使先添加了别的账号、原本地账号后补登记，也不丢失老采样和套餐等级）
  const repairRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-agy-repair-'));
  const prevDataDir = process.env.TOKENPULSE_DATA_DIR;
  process.env.TOKENPULSE_DATA_DIR = repairRoot;
  try {
    const idAlt = accMod.rememberAgyAccount(
      { email: 'alt@example.com', credential: { token: 't-alt', refreshToken: 'r-alt', expiresAt: famNow + 3600_000 } },
      true,
      now - 10 * 60_000,
    );
    const idOrig = accMod.rememberAgyAccount(
      { email: 'orig-local@example.com', credential: { token: 't-orig', refreshToken: 'r-orig', expiresAt: famNow + 3600_000 } },
      true,
      now - 9 * 60_000,
    );
    fs.writeFileSync(path.join(repairRoot, 'antigravity-logins.json'), JSON.stringify({
      version: 1,
      spans: [{ from: now - 3 * 24 * H, id: idOrig }],
    }));
    const oldSamples = [
      { at: now - 48 * H, groups: [{ key: KEY, used: 12, resetAt: iso(now - 45 * H), weekUsed: 5, weekResetAt: iso(now + 4 * 24 * H) }] },
      { at: now - 24 * H, groups: [{ key: KEY, used: 24, resetAt: iso(now - 21 * H), weekUsed: 10, weekResetAt: iso(now + 4 * 24 * H) }] },
    ];
    const mixedGroup = {
      title: 'Claude and GPT models',
      models: ['Claude Opus 5.5', 'Claude Sonnet 5.5', 'GPT-OSS 120B', 'Gemini 3 Flash'],
      used: 0,
      resetAt: iso(now + 4 * H),
      week: { used: 1, resetAt: iso(now + 5 * 24 * H) },
      key: 'Claude Opus 5.5|Claude Sonnet 5.5|GPT-OSS 120B|Gemini 3 Flash',
    };
    fs.writeFileSync(path.join(repairRoot, 'antigravity-quota.json'), JSON.stringify({
      last: { at: now - 30_000, ok: true, tier: 'Google AI Ultra', plan: 'Ultra Lite', groups: [mixedGroup] },
      history: oldSamples,
      accounts: {
        [idAlt]: { last: { at: now - 30_000, ok: true, tier: 'Google AI Ultra', plan: 'Ultra Lite', groups: [mixedGroup] }, history: [...oldSamples], notified: {} },
        [idOrig]: { last: { at: now - 20_000, ok: true, tier: 'Google AI Ultra', plan: 'Ultra', groups: [mixedGroup] }, history: [{ at: now - 20_000, groups: [mixedGroup] }], notified: {} },
      },
    }));
    const qRepaired = new mod.AntigravityQuota({ now: () => now, fetcher: async () => null });
    const repairedState = qRepaired.state();
    assert.equal(repairedState.accounts.length, 1);
    const origState = repairedState.accounts[0];
    assert.equal(origState.id, idOrig);
    assert.equal(origState.history.length, 2, '原本机账号完整找回迁移前的历史采样');
    assert.equal(origState.last.tier, 'Google AI Ultra', '混组清洗后不抹除套餐等级');
    assert.equal(origState.last.plan, 'Ultra');
    assert.equal(origState.last.groups.length, 1);
    assert.equal(origState.last.groups[0].models.some((m) => /Gemini/i.test(m)), false, '残余混组中的跨池 Gemini 已剔除，保留干净的 Claude/GPT 组');
    qRepaired.onAccountSwitched('alt@example.com', false);
    const altState = qRepaired.state().accounts[0];
    assert.equal(altState.id, idAlt);
    assert.equal(altState.history.length, 0, '先加的副号不再占位原本机账号的老历史采样');
    qRepaired.stop();
    pass('reconcileLegacyHistory restores pre-migration history to original local account without wiping tier/plan');
  } finally {
    process.env.TOKENPULSE_DATA_DIR = prevDataDir;
    try { fs.rmSync(repairRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  // 8. 锯齿抖动抗重复计数（单调高水位 + 请求单调游标）与周额度平滑跟进（不再因权重未过半锁死在旧周）
  {
    const jNow = Date.UTC(2026, 10, 19, 12, 0, 0);
    const w1Reset = jNow - 14 * 24 * H;
    const w2Reset = jNow - 7 * 24 * H;
    const w3Reset = jNow + 5 * 24 * H;
    const w3Start = w3Reset - 7 * 24 * H;
    const jHistory = [
      // 前两周：分别折算出 1.2B 和 1.0B（权重 25 和 15）
      { at: w1Reset - 3 * 24 * H, groups: [{ key: KEY, used: 0, resetAt: iso(w1Reset - 3 * 24 * H + 5 * H), weekUsed: 0, weekResetAt: iso(w1Reset) }] },
      { at: w1Reset - 2 * 24 * H, groups: [{ key: KEY, used: 0, resetAt: iso(w1Reset - 2 * 24 * H + 5 * H), weekUsed: 25, weekResetAt: iso(w1Reset) }] },
      { at: w2Reset - 3 * 24 * H, groups: [{ key: KEY, used: 0, resetAt: iso(w2Reset - 3 * 24 * H + 5 * H), weekUsed: 0, weekResetAt: iso(w2Reset) }] },
      { at: w2Reset - 2 * 24 * H, groups: [{ key: KEY, used: 0, resetAt: iso(w2Reset - 2 * 24 * H + 5 * H), weekUsed: 15, weekResetAt: iso(w2Reset) }] },
      // 本周：先上升到 10%，随后反复锯齿抖动（闲时与活跃时都有回落再回弹），最终到 20%
      { at: w3Start + 1 * H, groups: [{ key: KEY, used: 0, resetAt: iso(w3Start + 6 * H), weekUsed: 0, weekResetAt: iso(w3Reset) }] },
      { at: w3Start + 2 * H, groups: [{ key: KEY, used: 10, resetAt: iso(w3Start + 6 * H), weekUsed: 10, weekResetAt: iso(w3Reset) }] },
      // 闲时锯齿抖动 3 次（10 -> 9.2 -> 10 -> 9.0 -> 10 -> 9.3 -> 10）：不应记为外部消耗或重复本机消耗
      { at: w3Start + 2 * H + 10 * 60_000, groups: [{ key: KEY, used: 9.2, resetAt: iso(w3Start + 6 * H), weekUsed: 9.2, weekResetAt: iso(w3Reset) }] },
      { at: w3Start + 2 * H + 20 * 60_000, groups: [{ key: KEY, used: 10, resetAt: iso(w3Start + 6 * H), weekUsed: 10, weekResetAt: iso(w3Reset) }] },
      { at: w3Start + 2 * H + 30 * 60_000, groups: [{ key: KEY, used: 9.0, resetAt: iso(w3Start + 6 * H), weekUsed: 9.0, weekResetAt: iso(w3Reset) }] },
      { at: w3Start + 2 * H + 40 * 60_000, groups: [{ key: KEY, used: 10, resetAt: iso(w3Start + 6 * H), weekUsed: 10, weekResetAt: iso(w3Reset) }] },
      { at: w3Start + 2 * H + 50 * 60_000, groups: [{ key: KEY, used: 9.3, resetAt: iso(w3Start + 6 * H), weekUsed: 9.3, weekResetAt: iso(w3Reset) }] },
      // 活跃期短暂回落后继续净涨到 20%（再回落至 19.5% 收尾）
      { at: w3Start + 4 * H, groups: [{ key: KEY, used: 9.5, resetAt: iso(w3Start + 6 * H), weekUsed: 9.5, weekResetAt: iso(w3Reset) }] },
      { at: w3Start + 4 * H + 10 * 60_000, groups: [{ key: KEY, used: 9.6, resetAt: iso(w3Start + 6 * H), weekUsed: 9.6, weekResetAt: iso(w3Reset) }] },
      { at: w3Start + 4 * H + 20 * 60_000, groups: [{ key: KEY, used: 20, resetAt: iso(w3Start + 6 * H), weekUsed: 20, weekResetAt: iso(w3Reset) }] },
      { at: w3Start + 4 * H + 30 * 60_000, groups: [{ key: KEY, used: 19.5, resetAt: iso(w3Start + 6 * H), weekUsed: 19.5, weekResetAt: iso(w3Reset) }] },
    ];
    const mkRow = (at, tok) => ({ at, model: 'gemini-4-argon', effort: 'high', tokens: tok, costUsd: tok / 1e6, calls: 1, input: tok, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 1, source: 'Antigravity', kind: 'antigravity' });
    const baseRows = [
      mkRow(w1Reset - 2.5 * 24 * H, 300e6), // 300M / 25% = 1.2B
      mkRow(w2Reset - 2.5 * 24 * H, 150e6), // 150M / 15% = 1.0B
      mkRow(w3Start + 1.5 * H, 80e6),
      mkRow(w3Start + 4 * H + 3 * 60_000, 30e6),
      mkRow(w3Start + 4 * H + 15 * 60_000, 50e6),
    ];
    fs.writeFileSync(path.join(root, 'data', 'antigravity-quota.json'), JSON.stringify({
      last: { at: jNow - 60_000, ok: true, plan: 'Ultra', groups: [{ key: KEY, title: 'Gemini Models', models: ['Gemini 4 Argon', 'Gemini 3.8 Flash'], used: 19.5, resetAt: iso(w3Start + 6 * H), week: { used: 19.5, resetAt: iso(w3Reset) } }] },
      history: jHistory, notified: {},
    }));
    const qJ = new mod.AntigravityQuota({ now: () => jNow, fetcher: async () => null });
    qJ.recentRows = () => baseRows;
    const wIns1 = qJ.buildInsight(jNow).groups[0];
    const wPt1 = wIns1.capacityHistory.week.at(-1);
    assert.equal(wIns1.week.shared.offPoints, 0, '闲时锯齿抖动回弹不再被误判成家庭组/他端消耗');
    assert.ok(wPt1.usedPct <= 20.1, `本周有效点数不超过高水位 20%（实际 ${wPt1.usedPct}）`);
    assert.ok(wPt1.tokens <= 160e6, `单调游标保证本机 Token 不被重复累加（实际 ${wPt1.tokens}）`);
    // 本周进一步消耗（20% -> 28%，Token 从 160M 增至 196M → 本周折算从 800M 降到 700M），周额度整窗折算必须实时变化而非钉死在 1.0B
    const cap1 = wIns1.week.capacity.fullTokens;
    assert.ok(cap1 < 980e6, `周额度折算平滑吸收本周 800M 变化，不再锁死在旧周 1.0B（实际 ${cap1}）`);
    jHistory.push({ at: w3Start + 5 * H, groups: [{ key: KEY, used: 28, resetAt: iso(w3Start + 6 * H), weekUsed: 28, weekResetAt: iso(w3Reset) }] });
    fs.writeFileSync(path.join(root, 'data', 'antigravity-quota.json'), JSON.stringify({
      last: { at: jNow - 30_000, ok: true, plan: 'Ultra', groups: [{ key: KEY, title: 'Gemini Models', models: ['Gemini 4 Argon', 'Gemini 3.8 Flash'], used: 28, resetAt: iso(w3Start + 6 * H), week: { used: 28, resetAt: iso(w3Reset) } }] },
      history: jHistory, notified: {},
    }));
    const qJ2 = new mod.AntigravityQuota({ now: () => jNow, fetcher: async () => null });
    qJ2.recentRows = () => [...baseRows, mkRow(w3Start + 4.8 * H, 36e6)];
    const cap2 = qJ2.buildInsight(jNow).groups[0].week.capacity.fullTokens;
    assert.ok(cap2 < cap1 - 20e6, `本周继续消耗并改变折算率时，周额度整窗折算持续响应变化（${cap1} -> ${cap2}）`);
    // 极端离群旧周（如 10 倍 Flash 窗口）仍被稳健剔除
    const robust = mod.robustRecencyEstimate([{ value: 10000, weight: 20 }, { value: 900, weight: 15 }, { value: 800, weight: 25 }], 0.55);
    assert.ok(robust >= 780 && robust <= 900, `稳健近期加权剔除 10 倍离群旧周（实际 ${robust}）`);
    pass('monotonic peakUsed + row cursor prevent jitter double-counting and weekly capacity updates smoothly');
  }

  // 9. 同档位本地 Ultra 目录自动补齐云端旧版模型列表 + 整窗换算单调性、不跨池混比、防 2 次冷启动调用数爆炸
  {
    const uRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-agy-ultra-'));
    const prevDir = process.env.TOKENPULSE_DATA_DIR;
    process.env.TOKENPULSE_DATA_DIR = uRoot;
    try {
      const accMod = require('../build/core/antigravity-accounts');
      const uNow = Date.UTC(2026, 10, 21, 12, 0, 0);
      const idCloud = accMod.rememberAgyAccount({ email: 'ultra-cloud@example.com', credential: { token: 't1', refreshToken: 'r1', expiresAt: uNow + 3600_000 } }, true, uNow);
      const idLocal = accMod.rememberAgyAccount({ email: 'ultra-local@example.com', credential: { token: 't2', refreshToken: 'r2', expiresAt: uNow + 3600_000 } }, true, uNow);
      const localModels = [
        { label: 'Gemini 4 Neon (High)', family: 'Gemini 4 Neon', model: 'gemini-4-neon', effort: 'high', used: 20, resetAt: iso(uNow + 3 * H) },
        { label: 'Gemini 4 Neon (XHigh)', family: 'Gemini 4 Neon', model: 'gemini-4-neon', effort: 'xhigh', used: 20, resetAt: iso(uNow + 3 * H) },
        { label: 'Gemini 4 Neon (Medium)', family: 'Gemini 4 Neon', model: 'gemini-4-neon', effort: 'medium', used: 20, resetAt: iso(uNow + 3 * H) },
        { label: 'Gemini 4 Neon (Low)', family: 'Gemini 4 Neon', model: 'gemini-4-neon', effort: 'low', used: 20, resetAt: iso(uNow + 3 * H) },
        { label: 'Orchestrator (Neon)', family: 'Orchestrator (Neon)', model: 'orchestrator-neon', used: 20, resetAt: iso(uNow + 3 * H) },
        { label: 'Gemini 3.8 Flash (High)', family: 'Gemini 3.8 Flash', model: 'gemini-3.8-flash', effort: 'high', used: 20, resetAt: iso(uNow + 3 * H) },
        { label: 'Claude Opus 5.5 (Low)', family: 'Claude Opus 5.5', model: 'claude-opus-5-5', effort: 'low', used: 0, resetAt: iso(uNow + 4 * H) },
        { label: 'Claude Opus 5.5 (Medium)', family: 'Claude Opus 5.5', model: 'claude-opus-5-5', effort: 'medium', used: 0, resetAt: iso(uNow + 4 * H) },
        { label: 'Claude Opus 5.5 (High)', family: 'Claude Opus 5.5', model: 'claude-opus-5-5', effort: 'high', used: 0, resetAt: iso(uNow + 4 * H) },
      ];
      fs.writeFileSync(path.join(uRoot, 'antigravity-quota.json'), JSON.stringify({
        accounts: {
          [idCloud]: {
            last: {
              at: uNow - 10_000, ok: true, plan: 'Ultra', tier: 'Google AI Ultra',
              groups: [
                { key: 'Gemini 2.5 Pro|Gemini 3 Flash|Gemini 3.8 Flash', title: 'Gemini Models', models: ['Gemini 3.8 Flash', 'Gemini 2.5 Pro', 'Gemini 3 Flash'], used: 12.5, resetAt: iso(uNow + 2 * H), week: { used: 4, resetAt: iso(uNow + 5 * 24 * H) } },
                { key: 'Claude Opus 5.5', title: 'Claude and GPT models', models: ['Claude Opus 5.5'], used: 0, resetAt: iso(uNow + 4 * H) },
              ],
              models: [
                { label: 'Gemini 3.8 Flash (High)', family: 'Gemini 3.8 Flash', model: 'gemini-3.8-flash', effort: 'high', used: 12.5, resetAt: iso(uNow + 2 * H) },
                { label: 'Gemini 2.5 Pro', family: 'Gemini 2.5 Pro', model: 'gemini-2.5-pro', used: 12.5, resetAt: iso(uNow + 2 * H) },
                { label: 'Claude Opus 5.5 (Low)', family: 'Claude Opus 5.5', model: 'claude-opus-5-5', effort: 'low', used: 0, resetAt: iso(uNow + 4 * H) },
                { label: 'Claude Opus 5.5 (Medium)', family: 'Claude Opus 5.5', model: 'claude-opus-5-5', effort: 'medium', used: 0, resetAt: iso(uNow + 4 * H) },
                { label: 'Claude Opus 5.5 (High)', family: 'Claude Opus 5.5', model: 'claude-opus-5-5', effort: 'high', used: 0, resetAt: iso(uNow + 4 * H) },
              ],
            },
            history: [
              { at: uNow - 2 * H, groups: [{ key: 'Gemini 3.8 Flash', used: 0, resetAt: iso(uNow + 2 * H) }] },
              { at: uNow - 10_000, groups: [{ key: 'Gemini 3.8 Flash', used: 12.5, resetAt: iso(uNow + 2 * H) }] },
            ],
            notified: {},
          },
          [idLocal]: {
            last: {
              at: uNow - 5_000, ok: true, plan: 'Ultra Lite', tier: 'Google AI Ultra',
              groups: [
                { key: 'Gemini 3.8 Flash|Gemini 4 Neon|Orchestrator', title: 'Gemini Models', models: ['Gemini 4 Neon', 'Orchestrator', 'Gemini 3.8 Flash'], used: 20, resetAt: iso(uNow + 3 * H) },
                { key: 'Claude Opus 5.5', title: 'Claude and GPT models', models: ['Claude Opus 5.5'], used: 0, resetAt: iso(uNow + 4 * H) },
              ],
              models: localModels,
            },
            history: [],
            notified: {},
          },
        },
      }));
      fs.writeFileSync(path.join(uRoot, 'antigravity-logins.json'), JSON.stringify({ version: 1, spans: [{ from: uNow - 5 * 24 * H, id: idCloud }] }));
      const qU = new mod.AntigravityQuota({ now: () => uNow, fetcher: async () => null });
      const mkAgy = (at, model, effort, inp, out, cr, usd) => ({ at, model, effort, tokens: inp + out, input: inp, output: out, cacheRead: cr, cacheWrite: 0, reasoning: 0, costUsd: usd, calls: 1, requests: 1, source: 'Antigravity', kind: 'antigravity' });
      const uRows = [];
      for (let i = 0; i < 40; i++) uRows.push(mkAgy(uNow - H + i * 60_000, 'gemini-4-neon', 'high', 200_000, 2_000, 170_000, 0.11));
      // 2 条极短冷启动 low 请求：绝不能把 low 档调用数拉爆
      uRows.push(mkAgy(uNow - 30 * 60_000, 'gemini-4-neon', 'low', 10_000, 200, 0, 0.015));
      uRows.push(mkAgy(uNow - 29 * 60_000, 'gemini-4-neon', 'low', 10_000, 200, 0, 0.015));
      qU.recentRows = () => uRows;
      const uSt = qU.state();
      const cloudAcc = uSt.accounts.find((a) => a.id === idCloud);
      assert.ok(cloudAcc.last.groups[0].models.includes('Gemini 4 Neon') && !cloudAcc.last.groups[0].models.includes('Gemini 2.5 Pro'), '云端 Ultra 账号自动同步本机最新 Ultra 型号目录，剔除旧版 2.5 Pro');
      assert.equal(cloudAcc.last.groups[0].used, 12.5, '同步型号目录绝不覆盖该账号自己的已用百分比');
      const caps = cloudAcc.insight.modelCapacities;
      const by = (m, ef) => caps.find((r) => r.model === m && r.effort === ef);
      assert.ok(by('gemini-4-neon', 'low').fiveTokens > by('gemini-4-neon', 'medium').fiveTokens);
      assert.ok(by('gemini-4-neon', 'medium').fiveTokens > by('gemini-4-neon', 'high').fiveTokens);
      assert.ok(by('gemini-4-neon', 'high').fiveTokens > by('gemini-4-neon', 'xhigh').fiveTokens);
      assert.ok(by('gemini-4-neon', 'low').fiveCalls < by('gemini-4-neon', 'high').fiveCalls * 1.5, '2 次冷启动请求不再把 low 档调用次数拉爆到几十倍');
      const opusMed = by('claude-opus-5-5', 'medium');
      assert.equal(opusMed.relative, 1, 'Claude 池相对比例在池内独立归一化，不与 Gemini 池混比');
      pass('same-tier Ultra catalog enrichment, monotonic capacity estimates, cold-start guard, and per-pool relative scaling');
    } finally {
      process.env.TOKENPULSE_DATA_DIR = prevDir;
      try { fs.rmSync(uRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // 10. 持续 1–2 小时、带 0%–0.3% 噪声的远端假重置抖动：前后回到同一个 weekResetAt 时必须合并成同一周，不劈裂周段
  {
    const gNow = Date.UTC(2026, 10, 18, 12, 0, 0);
    const wReset = iso(Date.UTC(2026, 10, 21, 1, 53, 7));
    const fakeReset = iso(Date.UTC(2026, 10, 23, 10, 8, 32));
    const gHistory = [
      { at: Date.UTC(2026, 10, 14, 2, 0, 0), groups: [{ key: KEY, used: 0, resetAt: iso(Date.UTC(2026, 10, 14, 7, 0, 0)), weekUsed: 0, weekResetAt: wReset }] },
      { at: Date.UTC(2026, 10, 16, 10, 5, 0), groups: [{ key: KEY, used: 0, resetAt: iso(Date.UTC(2026, 10, 16, 15, 0, 0)), weekUsed: 17.2, weekResetAt: wReset }] },
      // 持续 78 分钟、8 条含 0%/0.3% 噪声的假重置脏组
      ...[8, 11, 23, 35, 41, 53, 65, 77].map((m, idx) => ({
        at: Date.UTC(2026, 10, 16, 10, 0, 0) + m * 60_000,
        groups: [{ key: KEY, used: idx % 3 === 1 ? 1 : 0, resetAt: iso(Date.UTC(2026, 10, 16, 15, 0, 0)), weekUsed: idx % 3 === 1 ? 0.3 : 0, weekResetAt: fakeReset }],
      })),
      // 回到同一个 wReset 且延续 17.2% -> 27%
      { at: Date.UTC(2026, 10, 16, 11, 26, 0), groups: [{ key: KEY, used: 0, resetAt: iso(Date.UTC(2026, 10, 16, 16, 0, 0)), weekUsed: 17.2, weekResetAt: wReset }] },
      { at: Date.UTC(2026, 10, 17, 12, 37, 0), groups: [{ key: KEY, used: 0, resetAt: iso(Date.UTC(2026, 10, 17, 17, 0, 0)), weekUsed: 27, weekResetAt: wReset }] },
    ];
    const segs = mod.agyWindowSegments('week', KEY, gHistory, { used: 27, resetAt: wReset }, gNow, 'Gemini Models');
    assert.equal(segs.length, 1, `78 分钟 0%/0.3% 抖动夹在同一个 weekResetAt 中间应合并成 1 段（实际 ${segs.length}）`);
    assert.equal(segs[0].points.at(-1).used, 27);
    pass('multi-sample 78-minute 0%/0.3% glitch between identical weekResetAt merges into a single unbroken week');
  }

  // 11. 家庭组周额度小步长并发去噪（0.4%–1.3%/步）+ 5h 跨窗口外部区间联动 + 连续多段并发不压垮 soloRefFullCost
  {
    const fRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-agy-famweek-'));
    const prevDir = process.env.TOKENPULSE_DATA_DIR;
    process.env.TOKENPULSE_DATA_DIR = fRoot;
    try {
      const fNow = Date.UTC(2026, 10, 29, 15, 0, 0);
      const w1Reset = fNow - 7 * 24 * H;
      const w2Reset = fNow + 4 * 24 * H;
      const w2Start = w2Reset - 7 * 24 * H;
      const mkHist = (at, five, fReset, wk, wRes) => ({ at, groups: [{ key: KEY, used: five, resetAt: iso(fReset), weekUsed: wk, weekResetAt: iso(wRes) }] });
      const mkG = (at, cost) => ({ at, model: 'gemini-4-neon', effort: 'high', tokens: Math.round(cost * 2e6), input: Math.round(cost * 1.98e6), output: Math.round(cost * 2e4), cacheRead: Math.round(cost * 1.8e6), cacheWrite: 0, reasoning: 0, costUsd: cost, calls: 10, requests: 10, source: 'Antigravity', kind: 'antigravity' });
      const fHist = [];
      const fRows = [];
      // 10 个干净独享的 5h 窗口（每 5h ≈ $500，周 ≈ $2000）
      for (let i = 0; i < 10; i++) {
        const s = w1Reset - (12 - i) * 6 * H;
        const r = s + 5 * H;
        fHist.push(mkHist(s + 5 * 60_000, 0, r, i * 2.5, w1Reset));
        fHist.push(mkHist(s + 2 * H, 10, r, i * 2.5 + 2.5, w1Reset));
        fRows.push(mkG(s + H, 50)); // $50 / 10% = $500 (5h), $50 / 2.5% = $2000 (week)
      }
      // 随后 5 个连续被家庭组重度合用的 5h 窗口（本机只花 $1.5–$2，但 5h 涨 5–10%，周涨 0.8–1.2% / 步）
      let wkCur = 0;
      for (let i = 0; i < 5; i++) {
        const s = w2Start + (i + 1) * 6 * H;
        const r = s + 5 * H;
        fHist.push(mkHist(s + 5 * 60_000, 0, r, wkCur, w2Reset));
        // 4 个小步（每步 5h +1.0%，wk +0.8%，本机只花 $0.5 → 远低于 soloRef）
        for (let step = 1; step <= 4; step++) {
          wkCur = Math.round((wkCur + 0.8) * 10) / 10;
          fHist.push(mkHist(s + step * 30 * 60_000, step * 2.0, r, wkCur, w2Reset));
          fRows.push(mkG(s + step * 30 * 60_000 - 10 * 60_000, 0.5));
        }
      }
      fs.writeFileSync(path.join(fRoot, 'antigravity-quota.json'), JSON.stringify({
        last: { at: fNow - 60_000, ok: true, plan: 'Ultra', groups: [{ key: KEY, title: 'Gemini Models', models: ['Gemini 4 Neon', 'Gemini 4 Carbon'], used: 8, resetAt: iso(w2Start + 5 * 6 * H + 5 * H), week: { used: wkCur, resetAt: iso(w2Reset) } }] },
        history: fHist,
        notified: {},
      }));
      const qF = new mod.AntigravityQuota({ now: () => fNow, fetcher: async () => null });
      qF.recentRows = () => fRows;
      const insF = qF.buildInsight(fNow, 'antigravity', undefined, fRows, { mode: 'family', familyShared: true, familyPeers: [] });
      const gemF = insF.groups[0];
      assert.ok(gemF.week.shared.coUsedPoints >= 10, `周窗口小步长并发被准确剥离（coUsedPoints=${gemF.week.shared.coUsedPoints}）`);
      assert.ok(gemF.week.capacity.fullCostUsd >= 1700 && gemF.week.capacity.fullCostUsd <= 2300, `周额度不被并发家庭组拉垮到 $300（实际 $${gemF.week.capacity.fullCostUsd}）`);
      assert.ok(gemF.five.capacity.fullCostUsd >= 400 && gemF.five.capacity.fullCostUsd <= 600, `连续 5 段并发不压垮 5h 独享基准（实际 $${gemF.five.capacity.fullCostUsd}）`);
      pass('family-mode weekly small-step co-usage filter and 30d solo baseline protect 5h & week capacity from collapse');
    } finally {
      process.env.TOKENPULSE_DATA_DIR = prevDir;
      try { fs.rmSync(fRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // 12. Gemini 4 官方定价区分（Carbon/Argon $4/$20, Neon $3/$15, Hydrogen $1.5/$7.5, 3.8 Flash $0.75/$3.75）及 >200K 长上下文阶梯计费（聚合桶不误触发）
  {
    const pricing = require('../build/core/model-pricing');
    assert.deepEqual([pricing.priceOf('gemini-4-carbon').input, pricing.priceOf('gemini-4-carbon').output, pricing.priceOf('gemini-4-carbon').cacheRead], [4, 20, 0.2]);
    assert.deepEqual([pricing.priceOf('gemini-4-argon').input, pricing.priceOf('gemini-4-argon').output, pricing.priceOf('gemini-4-argon').cacheRead], [4, 20, 0.2]);
    assert.deepEqual([pricing.priceOf('gemini-4-neon').input, pricing.priceOf('gemini-4-neon').output, pricing.priceOf('gemini-4-neon').cacheRead], [3, 15, 0.15]);
    assert.deepEqual([pricing.priceOf('gemini-4-hydrogen').input, pricing.priceOf('gemini-4-hydrogen').output, pricing.priceOf('gemini-4-hydrogen').cacheRead], [1.5, 7.5, 0.075]);
    assert.deepEqual([pricing.priceOf('gemini-3.8-flash-tiered').input, pricing.priceOf('gemini-3.8-flash-tiered').output, pricing.priceOf('gemini-3.8-flash-tiered').cacheRead], [0.75, 3.75, 0.075]);
    const shortPro = pricing.estimateCost('gemini-3.1-pro-preview', { input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0 }, { perRequest: true });
    const longPro = pricing.estimateCost('gemini-3.1-pro-preview', { input: 300_000, output: 10_000, cacheRead: 0, cacheWrite: 0 }, { perRequest: true });
    const aggSmallPro = pricing.estimateCost('gemini-3.1-pro-preview', { input: 10_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 }, { requests: 500 });
    assert.ok(Math.abs(shortPro - (0.1 * 2 + 0.01 * 12)) < 1e-6, `<=200K 按标准价算（${shortPro}）`);
    assert.ok(Math.abs(longPro - (0.3 * 4 + 0.01 * 18)) < 1e-6, `>200K 单次请求按翻倍长上下文价算（${longPro}）`);
    assert.ok(Math.abs(aggSmallPro - (10 * 2 + 1 * 12)) < 1e-6, `500 条 20K 小请求汇总不误触 >200K 档（${aggSmallPro}）`);
    pass('Gemini 4 per-model pricing and >200K tiered long-context pricing (without false triggers on aggregated buckets)');
  }

  // 13. 家庭组归因准确性回归：>6h 长离线缺口按费用剥离（真离线独享不误扣）、零请求边界区（含采样后 3 分钟请求）不倒扣给本机、轻度并发整窗校准
  {
    const aRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-agy-attr-'));
    const prevDir = process.env.TOKENPULSE_DATA_DIR;
    process.env.TOKENPULSE_DATA_DIR = aRoot;
    try {
      const aNow = Date.UTC(2026, 11, 2, 12, 0, 0);
      const w1Reset = aNow - 14 * 24 * H;
      const w2Reset = aNow - 7 * 24 * H;
      const w3Reset = aNow + 5 * 24 * H;
      const w3Start = w3Reset - 7 * 24 * H;
      const mkHist = (at, five, fReset, wk, wRes) => ({ at, groups: [{ key: KEY, used: five, resetAt: iso(fReset), weekUsed: wk, weekResetAt: iso(wRes) }] });
      const mkG = (at, cost) => ({ at, model: 'gemini-4-neon', effort: 'high', tokens: Math.round(cost * 2e6), input: Math.round(cost * 1.98e6), output: Math.round(cost * 2e4), cacheRead: Math.round(cost * 1.8e6), cacheWrite: 0, reasoning: 0, costUsd: cost, calls: 5, requests: 5, source: 'Antigravity', kind: 'antigravity' });
      const aHist = [];
      const aRows = [];
      // 前两周干净独享样本（满周 = $2,000）
      for (const wRes of [w1Reset, w2Reset]) {
        for (let i = 0; i < 4; i++) {
          const s = wRes - (5 - i) * 24 * H;
          aHist.push(mkHist(s, 0, s + 5 * H, i * 5, wRes));
          aHist.push(mkHist(s + 2 * H, 20, s + 5 * H, (i + 1) * 5, wRes));
          aRows.push(mkG(s + H, 100)); // $100 / 5% = $2,000
        }
      }
      // 本周：
      // (a) 0 -> 1.0%：本机 + 家庭轻度并发（本机花 $10 ≈ 0.5%，家人同时用 0.5%）
      // (b) 1.0 -> 1.6%（本机 0 请求，采样后 3 分钟本机才发请求 → 不可能逆时导致已观测涨幅，必须归 offPoints）
      // (c) 1.6 -> 6.0%（9 小时过夜缺口 +4.4%，本机仅有 $0.70 ≈ 0.035% 请求 → 绝不能把 +4.4% 倒扣给本机）
      // (d) 6.0 -> 10.0%（本机离线真花了 $80 ≈ 4.0%，耗时 7 小时缺口 → 应完整保留给本机不被误扣）
      const t0 = w3Start + 2 * H;
      aHist.push(mkHist(t0, 0, t0 + 5 * H, 0, w3Reset));
      aHist.push(mkHist(t0 + 20 * 60_000, 4, t0 + 5 * H, 1.0, w3Reset));
      aRows.push(mkG(t0 + 10 * 60_000, 10)); // 0.5%
      // 区间 (t0+20m, t0+40m] 内 0 请求，但 t0+43m 有请求（3 分钟后）
      aHist.push(mkHist(t0 + 40 * 60_000, 6.4, t0 + 5 * H, 1.6, w3Reset));
      aRows.push(mkG(t0 + 43 * 60_000, 1)); // 0.05%
      aHist.push(mkHist(t0 + 50 * 60_000, 6.6, t0 + 5 * H, 1.65, w3Reset));
      // 9 小时过夜缺口：1.65 -> 6.05 (+4.4%)，本机只花 $0.70
      const tGap1 = t0 + 50 * 60_000 + 9 * H;
      aRows.push(mkG(t0 + 50 * 60_000 + 30 * 60_000, 0.7));
      aHist.push(mkHist(tGap1, 18, tGap1 + 5 * H, 6.05, w3Reset));
      // 7 小时离线真独享缺口：6.05 -> 10.05 (+4.0%)，本机真花 $80
      const tGap2 = tGap1 + 7 * H;
      aRows.push(mkG(tGap1 + 2 * H, 80));
      aHist.push(mkHist(tGap2, 16, tGap2 + 5 * H, 10.05, w3Reset));

      fs.writeFileSync(path.join(aRoot, 'antigravity-quota.json'), JSON.stringify({
        last: { at: tGap2, ok: true, plan: 'Ultra', groups: [{ key: KEY, title: 'Gemini Models', models: ['Gemini 4 Neon'], used: 16, resetAt: iso(tGap2 + 5 * H), week: { used: 10.05, resetAt: iso(w3Reset) } }] },
        history: aHist,
        notified: {},
      }));
      const qA = new mod.AntigravityQuota({ now: () => tGap2 + 60_000, fetcher: async () => null });
      qA.recentRows = () => aRows;
      // 本机总花 $10 + $1 + $0.70 + $80 = $91.70，满周 $2,000 → 真实本机占比约 4.6%，家庭组约 5.5%
      const wkFam = qA.buildInsight(tGap2 + 60_000, 'antigravity', undefined, aRows, { mode: 'family', familyShared: true, familyPeers: [] }).groups[0].week;
      assert.ok(wkFam.shared.offPoints >= 0.5, `采样 3 分钟后的请求不再掩盖零请求外部区间（offPoints=${wkFam.shared.offPoints}）`);
      assert.ok(wkFam.shared.coUsedPoints >= 4.0, `9 小时过夜缺口中的家庭消耗被准确剥离（coUsedPoints=${wkFam.shared.coUsedPoints}）`);
      assert.ok(wkFam.shared.localUsedPct >= 4.2 && wkFam.shared.localUsedPct <= 5.2, `本机占比收敛到真实 ~4.6% 且离线独享 $80 未被误扣（实际 ${wkFam.shared.localUsedPct}%）`);
      assert.ok(wkFam.shared.externalUsedPct >= 4.9 && wkFam.shared.externalUsedPct <= 5.9, `家庭组占比收敛到真实 ~5.5%（实际 ${wkFam.shared.externalUsedPct}%）`);
      // solo 模式不受家庭组校准影响
      const wkSolo = qA.buildInsight(tGap2 + 60_000, 'antigravity', undefined, aRows, { mode: 'solo', familyShared: false, familyPeers: [] }).groups[0].week;
      assert.equal(wkSolo.shared.externalUsedPct, 0);
      assert.equal(wkSolo.shared.localUsedPct, 10.1);
      pass('family attribution strips overnight gap excess, post-sample zero-request intervals, and mild co-usage without harming offline solo spend');
    } finally {
      process.env.TOKENPULSE_DATA_DIR = prevDir;
      try { fs.rmSync(aRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // 14. 上行体制切换/旧高占比污染防丢最新窗 + Token/费用口径一致 + 低价 Flash 单点与微小噪声防误触
  {
    const pt = (usedPct, fullTokens, fullCostUsd, excludedPct) => ({
      at: now, startAt: now - H, endAt: now, resetAt: now,
      usedPct,
      tokens: Math.round(fullTokens * usedPct / 100),
      costUsd: Math.round(fullCostUsd * usedPct) / 100,
      fullTokens,
      fullCostUsd,
      ...(excludedPct ? { excludedPct } : {}),
    });

    // 14a. 周额度：旧两周被外部消耗压低（100% -> 938M/$510、84% -> 547M/$305），本周干净使用 3% -> 3.84B/$1614 不得被当离群点丢弃
    const wkEst = mod.estimateAgyCapacity([
      pt(100, 938e6, 510),
      pt(84.1, 547e6, 305),
      pt(3.0, 3842e6, 1614),
    ], 'week', true);
    assert.ok(wkEst.fullTokens >= 3400e6 && wkEst.fullTokens <= 4000e6, `本周干净 3% 窗口不被旧污染周丢弃（实际 ${wkEst.fullTokens}）`);
    assert.ok(wkEst.fullCostUsd >= 1450 && wkEst.fullCostUsd <= 1700, `本周费用折算同步恢复到 ~$1614（实际 $${wkEst.fullCostUsd}）`);

    // 14b. 5h 窗口：前 4 段旧污染低窗 + 最新 2 段干净高窗（424M/$217 与 910M/$380）不再被拉垮到 126M
    const fiveEst = mod.estimateAgyCapacity([
      pt(35.9, 81e6, 47),
      pt(6.9, 112e6, 178),
      pt(56.1, 123e6, 79),
      pt(45.0, 153e6, 104),
      pt(23.2, 424e6, 217),
      pt(12.2, 910e6, 380),
    ], 'five', true);
    assert.ok(fiveEst.fullTokens >= 550e6, `5h 干净新窗口不被 4 段旧污染窗口钉死在 126M（实际 ${fiveEst.fullTokens}）`);
    assert.ok(fiveEst.fullCostUsd >= 250, `5h 费用折算不再坍缩到 $110（实际 $${fiveEst.fullCostUsd}）`);

    // 14c. 负向护栏 1：5 个 200M/$120 稳定窗后出现 1 个 2.1% 微小噪声窗（900M/$380），累计不足 5% 不误触体制切换
    const noisyBlip = mod.estimateAgyCapacity([
      pt(20, 200e6, 120),
      pt(20, 200e6, 120),
      pt(20, 200e6, 120),
      pt(20, 200e6, 120),
      pt(20, 200e6, 120),
      pt(2.1, 900e6, 380),
    ], 'five', true);
    assert.ok(noisyBlip.fullTokens <= 260e6, `2.1% 单个小样本波动不误触上行切换（实际 ${noisyBlip.fullTokens}）`);

    // 14d. 负向护栏 2：5 个 Argon 窗（200M/$200）后出现 1 个低价 Flash 窗（3000M/$200，费用不变），不误判成扩容
    const flashSpike = mod.estimateAgyCapacity([
      pt(15, 200e6, 200),
      pt(15, 200e6, 200),
      pt(15, 200e6, 200),
      pt(15, 200e6, 200),
      pt(15, 200e6, 200),
      pt(8, 3000e6, 200),
    ], 'five', true);
    assert.ok(flashSpike.fullTokens <= 260e6, `单次低价 Flash Token 飙升（等值费用不变）不误触上行体制切换（实际 ${flashSpike.fullTokens}）`);

    // 14e. Token/费用口径一致：最新稳健窗口费用已保留（$458 vs $235），仅因 1143/457=2.501 略超 Token 2.5x 时不得被解耦丢弃
    const coupled = mod.estimateAgyCapacity([
      pt(2.3, 341e6, 185, 28.6),
      pt(3.2, 163e6, 281, 2.4),
      pt(6.3, 251e6, 181, 36.7),
      pt(14.9, 284e6, 208, 23.9),
      pt(19.6, 457e6, 235, 2.0),
      pt(9.8, 1143e6, 458, 1.2),
    ], 'five', true);
    assert.ok(coupled.fullTokens >= 600e6, `费用已保留的最新窗口不会因略超 2.5x 阈值而在 Token 口径被单独丢弃（实际 ${coupled.fullTokens}）`);
    assert.ok(coupled.fullCostUsd >= 280, `费用折算保持一致（实际 $${coupled.fullCostUsd}）`);
    pass('estimateAgyCapacity guards upward regime shifts, downweights heavily excluded windows, and keeps token/cost retention consistent');
  }

  // 15. auto 模式多段连续外部消耗自动放宽 30 天干净基线 + solo 模式检测显著无请求外部涨幅提示
  {
    const mRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-agy-autowide-'));
    const prevDir = process.env.TOKENPULSE_DATA_DIR;
    process.env.TOKENPULSE_DATA_DIR = mRoot;
    try {
      const mNow = Date.UTC(2026, 11, 6, 12, 0, 0);
      const w1Reset = mNow - 7 * 24 * H;
      const w2Reset = mNow - 24 * H;
      const w3Reset = mNow + 6 * 24 * H;
      const mkH = (at, five, fRes, wk, wRes) => ({ at, groups: [{ key: KEY, used: five, resetAt: iso(fRes), weekUsed: wk, weekResetAt: iso(wRes) }] });
      const mkN = (at, cost) => ({ at, model: 'gemini-4-neon', effort: 'xhigh', tokens: Math.round(cost * 2.2e6), input: Math.round(cost * 2.18e6), output: Math.round(cost * 2e4), cacheRead: Math.round(cost * 1.9e6), cacheWrite: 0, reasoning: 0, costUsd: cost, calls: 10, requests: 10, source: 'Antigravity', kind: 'antigravity' });
      const mHist = [];
      const mRows = [];
      // 早期 8 个干净独享 5h 窗（每 5h ≈ $400 / 880M，周 ≈ $1,600 / 3.52B）
      for (let i = 0; i < 8; i++) {
        const s = w1Reset - (10 - i) * 6 * H;
        const r = s + 5 * H;
        mHist.push(mkH(s + 5 * 60_000, 0, r, i * 2.5, w1Reset));
        mHist.push(mkH(s + 2 * H, 10, r, (i + 1) * 2.5, w1Reset));
        mRows.push(mkN(s + H, 40)); // $40 / 10% = $400 (5h), $40 / 2.5% = $1,600 (week)
      }
      // 随后连续 5 个重度外部共享 5h 窗：每窗既有本机空闲 +14% 无请求跳跃，又有并发低成本区间（$10 换 +15%）
      let wk2 = 0;
      for (let i = 0; i < 5; i++) {
        const s = w2Reset - (6 - i) * 6 * H;
        const r = s + 5 * H;
        mHist.push(mkH(s + 5 * 60_000, 0, r, wk2, w2Reset));
        wk2 += 3.5;
        mHist.push(mkH(s + H, 14, r, wk2, w2Reset)); // 本机 0 请求，外部空闲跳 +14%
        mRows.push(mkN(s + 2 * H, 10)); // 本机仅花 $10 (约 2.5%)，但同期并发涨 +15%
        wk2 += 4.0;
        mHist.push(mkH(s + 3 * H, 29, r, wk2, w2Reset));
      }
      // 最新一个干净独享 5h 窗 + 新周（5h 12% = $48 / 105.6M => $400 / 880M；周 3% => $1,600 / 3.52B）
      const curStart = mNow - 4 * H;
      const curReset = curStart + 5 * H;
      mHist.push(mkH(curStart + 5 * 60_000, 0, curReset, 0, w3Reset));
      mRows.push(mkN(curStart + 2 * H, 48));
      mHist.push(mkH(curStart + 3 * H, 12, curReset, 3, w3Reset));

      fs.writeFileSync(path.join(mRoot, 'antigravity-quota.json'), JSON.stringify({
        last: { at: mNow - 60_000, ok: true, plan: 'Ultra', groups: [{ key: KEY, title: 'Gemini Models', models: ['Gemini 4 Neon'], used: 12, resetAt: iso(curReset), week: { used: 3, resetAt: iso(w3Reset) } }] },
        history: mHist,
        notified: {},
      }));
      const qM = new mod.AntigravityQuota({ now: () => mNow, fetcher: async () => null });
      qM.recentRows = () => mRows;

      const autoGem = qM.buildInsight(mNow, 'antigravity', undefined, mRows, { mode: 'auto', familyShared: false, familyPeers: [] }).groups[0];
      assert.ok(autoGem.five.capacity.fullTokens >= 600e6 && autoGem.five.capacity.fullTokens <= 1100e6, `auto 模式连续污染后自动放宽干净基线，5h 容量稳在 ~880M（实际 ${autoGem.five.capacity.fullTokens}）`);
      assert.ok(autoGem.five.capacity.fullCostUsd >= 280 && autoGem.five.capacity.fullCostUsd <= 480, `auto 5h 费用折算稳在 ~$400（实际 $${autoGem.five.capacity.fullCostUsd}）`);
      assert.ok(autoGem.week.capacity.fullTokens >= 2800e6 && autoGem.week.capacity.fullTokens <= 4200e6, `auto 周容量稳在 ~3.5B（实际 ${autoGem.week.capacity.fullTokens}）`);
      assert.equal(autoGem.capacityHistory.five.at(-1).excludedPct || 0, 0, '最新干净 12% 窗口不被误扣');

      const soloGem = qM.buildInsight(mNow, 'antigravity', undefined, mRows, { mode: 'solo', familyShared: false, familyPeers: [] }).groups[0];
      assert.equal(soloGem.five.shared.externalUsedPct, 0, 'solo 模式保持不做外部扣除');
      assert.ok(soloGem.five.shared.soloObservedOffPoints >= 50, `solo 模式上报反复外部无请求涨幅提示（soloObservedOffPoints=${soloGem.five.shared.soloObservedOffPoints}）`);
      assert.ok(soloGem.five.capacity.fullTokens >= 600e6, `solo 模式最新干净窗口也不再被旧污染窗口钉死（实际 ${soloGem.five.capacity.fullTokens}）`);
      assert.ok(soloGem.week.capacity.fullTokens >= 3000e6, `solo 模式本周干净 3% 窗口不再被旧污染周丢弃（实际 ${soloGem.week.capacity.fullTokens}）`);

      // 纯净独享账号（无外部跳跃）在 solo 模式下不触发 soloObservedOffPoints 提示
      const cleanSolo = q.buildInsight(now, 'antigravity', undefined, rows, { mode: 'solo', familyShared: false, familyPeers: [] }).groups[0];
      assert.equal(cleanSolo.five.shared.soloObservedOffPoints, undefined, '真正无外部跳跃的 solo 账号不误报提示');
      pass('auto mode widens clean baseline after repeated external jumps and solo mode preserves clean regime while surfacing off-machine hint');
    } finally {
      process.env.TOKENPULSE_DATA_DIR = prevDir;
      try { fs.rmSync(mRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // 16. 稳态底池折算：Neon / Carbon 2× 消耗倍率归一化（换模型不跳水、不误判家庭并发）、单窗低缓存不拉垮 Token、模型表同步体现倍率、小额度账号不虚高
  {
    const sRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-agy-steady-'));
    const prevDir = process.env.TOKENPULSE_DATA_DIR;
    process.env.TOKENPULSE_DATA_DIR = sRoot;
    try {
      const sNow = Date.UTC(2026, 11, 6, 12, 0, 0);
      const w1Reset = sNow - 3 * 24 * H;
      const w2Reset = sNow + 4 * 24 * H;
      const KEY_NC = 'Gemini 4 Neon|Gemini 4 Carbon|Gemini 3.8 Flash';
      const mkH = (at, five, fRes, wk, wRes) => ({
        at,
        groups: [{ key: KEY_NC, used: five, resetAt: iso(fRes), weekUsed: wk, weekResetAt: iso(wRes) }],
      });
      const mkRow = (at, model, tok, usd, calls = 10) => ({
        at,
        model,
        effort: 'high',
        tokens: tok,
        input: Math.round(tok * 0.98),
        output: Math.round(tok * 0.02),
        cacheRead: Math.round(tok * 0.92),
        cacheWrite: 0,
        reasoning: 0,
        costUsd: usd,
        calls,
        requests: calls,
        source: 'Antigravity',
        kind: 'antigravity',
      });
      const sHist = [];
      const sRows = [];
      // 4 个干净 Neon 5h 窗（每 10% = $40 / 100M -> 满 5h = $400 / 1.0B，周 2.5% -> 满周 = $1,600 / 4.0B）
      for (let i = 0; i < 4; i++) {
        const s = w1Reset - (6 - i) * 8 * H;
        const r = s + 5 * H;
        sHist.push(mkH(s + 5 * 60_000, 0, r, i * 2.5, w1Reset));
        sHist.push(mkH(s + 2 * H, 10, r, (i + 1) * 2.5, w1Reset));
        sRows.push(mkRow(s + H, 'gemini-4-neon', 100e6, 40));
      }
      // 2 个干净 Carbon 5h 窗（后端配额消耗是标价的 2×：每 20% 仅花 $40 / 45M -> 原始满 5h 仅 $200 / 225M）
      let wk2 = 0;
      for (let i = 0; i < 2; i++) {
        const s = sNow - (3 - i) * 12 * H;
        const r = s + 5 * H;
        sHist.push(mkH(s + 5 * 60_000, 0, r, wk2, w2Reset));
        wk2 += 5;
        sHist.push(mkH(s + 2 * H, 20, r, wk2, w2Reset));
        sRows.push(mkRow(s + H, 'gemini-4-carbon', 45e6, 40));
      }
      // 当前窗口：先跑一个低缓存 Neon 窗（同样 $40 / 10%，但缓存低仅 35M Token -> 原始 Token 仅 350M）
      const curS = sNow - 3 * H;
      const curR = curS + 5 * H;
      sHist.push(mkH(curS + 5 * 60_000, 0, curR, wk2, w2Reset));
      sRows.push(mkRow(curS + H, 'gemini-4-neon', 35e6, 40, 10));
      wk2 += 2.5;
      sHist.push(mkH(curS + 2 * H, 10, curR, wk2, w2Reset));

      fs.writeFileSync(path.join(sRoot, 'antigravity-quota.json'), JSON.stringify({
        last: {
          at: sNow - 60_000, ok: true, plan: 'Ultra',
          groups: [{ key: KEY_NC, title: 'Gemini Models', models: ['Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 3.8 Flash'], used: 10, resetAt: iso(curR), week: { used: wk2, resetAt: iso(w2Reset) } }],
          models: [
            { label: 'Gemini 4 Neon (High)', family: 'Gemini 4 Neon', model: 'gemini-4-neon', effort: 'high', used: 10, resetAt: iso(curR) },
            { label: 'Gemini 4 Carbon (High)', family: 'Gemini 4 Carbon', model: 'gemini-4-carbon', effort: 'high', used: 10, resetAt: iso(curR) },
          ],
        },
        history: sHist,
        notified: {},
      }));
      const qS = new mod.AntigravityQuota({ now: () => sNow, fetcher: async () => null });
      qS.recentRows = () => sRows;
      const insS = qS.buildInsight(sNow);
      const gemS = insS.groups[0];
      assert.equal(gemS.five.capacity.basisModel, 'Gemini 4 Neon', '标注稳态底池折算锚定的主力模型');
      assert.ok(gemS.five.capacity.fullCostUsd >= 370 && gemS.five.capacity.fullCostUsd <= 430, `切到 Carbon 后 5h 底池仍稳在 ~$400（实际 $${gemS.five.capacity.fullCostUsd}）`);
      assert.ok(gemS.week.capacity.fullCostUsd >= 1480 && gemS.week.capacity.fullCostUsd <= 1720, `周底池稳在 ~$1,600（实际 $${gemS.week.capacity.fullCostUsd}）`);
      const wkFiveRatio = gemS.week.capacity.fullCostUsd / gemS.five.capacity.fullCostUsd;
      assert.ok(wkFiveRatio >= 3.9 && wkFiveRatio <= 4.1, `5h 与周容量严格对齐实测 4× 倍率（实际 ${wkFiveRatio.toFixed(2)}×）`);
      assert.ok(gemS.five.capacity.fullTokens >= 750e6 && gemS.five.capacity.fullTokens <= 1050e6, `低缓存单窗不再把 5h Token 拉垮到 350M（实际 ${gemS.five.capacity.fullTokens}）`);
      assert.equal(gemS.capacityHistory.five.slice(-3, -1).every((p) => (p.excludedPct || 0) === 0), true, '纯 Carbon 2× 消耗窗口不被误判成家庭组并发');
      const neonRow = insS.modelCapacities.find((m) => m.model === 'gemini-4-neon' && m.effort === 'high');
      const carbonRow = insS.modelCapacities.find((m) => m.model === 'gemini-4-carbon' && m.effort === 'high');
      assert.ok(neonRow && carbonRow && carbonRow.fiveTokens < neonRow.fiveTokens * 0.5, `模型换算表体现 Carbon 更高后端配额消耗（neon=${neonRow?.fiveTokens}, carbon=${carbonRow?.fiveTokens}）`);

      // 验证 observeWeekToFiveRatio 负向护栏：1:1 模拟数据不误触发跨窗口联动
      const oneToOne = [1, 2, 3, 4].flatMap((i) => [
        { at: sNow - (5 - i) * 6 * H, groups: [{ key: KEY_NC, used: 0, resetAt: iso(sNow - (5 - i) * 6 * H + 5 * H), weekUsed: i * 10, weekResetAt: iso(w2Reset) }] },
        { at: sNow - (5 - i) * 6 * H + 2 * H, groups: [{ key: KEY_NC, used: 10, resetAt: iso(sNow - (5 - i) * 6 * H + 5 * H), weekUsed: (i + 1) * 10, weekResetAt: iso(w2Reset) }] },
      ]);
      assert.equal(mod.observeWeekToFiveRatio(oneToOne, KEY_NC, 'Gemini Models', sNow), null, '1:1 非周池倍率不触发 5h↔周联动');
      const fourToOne = mod.observeWeekToFiveRatio(sHist, KEY_NC, 'Gemini Models', sNow);
      assert.ok(fourToOne && Math.abs(fourToOne.ratio - 4) < 0.05, `实测 4:1 历史准确识别（ratio=${fourToOne?.ratio}）`);
      pass('steady-pool basis normalizes Neon/Carbon burn weights, shields tokens from cache dips, aligns 5h/week ratio, and respects 1:1 guardrail');
    } finally {
      process.env.TOKENPULSE_DATA_DIR = prevDir;
      try { fs.rmSync(sRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 忽略 */ }
}
console.log(`\n${checks}/16 antigravity capacity & family-group checks`);
