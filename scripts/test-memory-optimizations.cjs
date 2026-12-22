const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

test('desk-pet-input compiles and runs lightweight native C# COM helper on Windows', async () => {
  if (process.platform !== 'win32') return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-mem-input-'));
  const prev = process.env.TOKENPULSE_DATA_DIR;
  process.env.TOKENPULSE_DATA_DIR = dir;
  try {
    const mod = require('../build/main/desk-pet-input.js');
    const exe1 = await mod.ensureNativeHelperExe();
    assert.ok(exe1 && fs.existsSync(exe1), '应成功编译并缓存原生 C# COM 监听程序');
    assert.ok(exe1.startsWith(path.join(dir, 'bin')), '缓存位置应在数据目录 bin/ 下');
    const t0 = Date.now();
    const exe2 = await mod.ensureNativeHelperExe();
    assert.equal(exe2, exe1, '第二次调用应直接命中缓存');
    assert.ok(Date.now() - t0 < 200, '命中缓存应瞬时返回');

    const events = [];
    const monitor = new mod.DeskPetInputMonitor((ev) => events.push(ev));
    monitor.start();
    try {
      const deadline = Date.now() + 8000;
      while (!monitor.ready && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(monitor.ready, true, '原生监听进程应输出 ready 握手');
      assert.equal(monitor.rawInput, true, '原生监听进程应成功注册 Windows Raw Input (RIDEV_INPUTSINK)');
      assert.equal(monitor.active, true);
      monitor.setInputEnabled(false);
      monitor.setTopmostHwnds(['0', 'bad']);
      monitor.setInputEnabled(true);
      monitor.nudgeTopmost();
      // 模拟异常中断：外部结束辅助进程后应自动退避重连恢复 ready + rawInput
      const prevChild = monitor.child;
      assert.ok(prevChild && prevChild.pid, '应持有活动子进程句柄');
      prevChild.kill();
      const recoverDeadline = Date.now() + 6000;
      while ((!monitor.ready || monitor.child === prevChild) && Date.now() < recoverDeadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(monitor.ready, true, '辅助进程异常退出后应自动重新拉起并就绪');
      assert.equal(monitor.rawInput, true, '重连后 Raw Input 应继续生效');
    } finally {
      monitor.stop();
    }
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(monitor.active, false, 'stop() 后监听进程应立即退出并重置状态');
  } finally {
    if (prev === undefined) delete process.env.TOKENPULSE_DATA_DIR;
    else process.env.TOKENPULSE_DATA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('elevated input helper: verified install, pipe handshake, takeover and fallback', async () => {
  if (process.platform !== 'win32') return;
  const { execFile } = require('node:child_process');
  const crypto = require('node:crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tokenpulse-admin-input'-"));
  const prev = process.env.TOKENPULSE_DATA_DIR;
  process.env.TOKENPULSE_DATA_DIR = dir;
  const mod = require('../build/main/desk-pet-input.js');
  const until = async (probe, label, ms = 15000) => { const end = Date.now() + ms; while (!probe()) { if (Date.now() > end) throw new Error('等不到：' + label); await new Promise(r => setTimeout(r, 30)); } };
  const monitors = [];
  const make = (launch, events = []) => { const states = []; const m = new mod.DeskPetInputMonitor(e => events.push(e), s => states.push(s), launch); monitors.push(m); return { m, states }; };
  const runScript = script => new Promise(resolve => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true }, err => resolve(err ? err.code : 0)));
  try {
    const source = mod.buildNativeHelperSource(), sha256 = crypto.createHash('sha256').update(source).digest('hex');
    const sourceFile = path.join(dir, 'src.cs'), safe = path.join(dir, 'safe'), exeName = 'tp-pet-input-abc.exe';
    fs.writeFileSync(sourceFile, source);

    // 源码被换过：哈希对不上，不安装
    assert.equal(await runScript(mod.buildElevatedInstallScript({ sourceFile, sha256: '0'.repeat(64), exeName, args: ['1'], dir: safe })), 3);
    assert.equal(fs.existsSync(path.join(safe, exeName)), false);

    // 除了授权弹窗，整条链路照真的走：安装、启动、连管道、接替普通监听
    const { m, states } = make(async args => (await runScript(mod.buildElevatedInstallScript({ sourceFile, sha256, exeName, args, dir: safe }))) === 0 ? 'ok' : 'failed');
    m.start();
    await until(() => m.ready, '普通监听就绪');
    m.setTopmostHwnds(['12345']);
    m.setElevated(true);
    assert.equal(m.elevatedState, 'starting');
    assert.ok(m.child, '等授权期间普通监听照常');
    await until(() => m.elevatedState === 'on', '管理员监听接替');
    assert.deepEqual(states, ['starting', 'on']);
    assert.equal(m.child, null, '同一时间只有一个监听进程，按键不会重复');
    assert.ok(m.ready && m.rawInput && m.active);
    assert.deepEqual(fs.readdirSync(safe), [exeName], '安装目录里不留源码');

    // 中途断开：退回普通监听
    m.socket.destroy();
    await until(() => m.child && m.ready, '退回普通监听');
    assert.equal(m.elevatedState, 'failed');
    m.setElevated(false); m.setElevated(true);
    await until(() => m.elevatedState === 'on', '关掉再开能重试');
    m.setElevated(false);
    assert.equal(m.elevatedState, 'off');
    await until(() => m.child && m.ready, '关掉开关回到普通监听');
    m.stop();

    // 拒绝授权
    const denied = make(async () => 'denied');
    denied.m.start(); denied.m.setElevated(true);
    await until(() => denied.m.elevatedState === 'denied', '拒绝授权');
    await until(() => denied.m.ready, '拒绝后普通监听照常');
    denied.m.setElevated(false);
    assert.equal(denied.m.elevatedState, 'denied', '结果留给设置页显示');
    denied.m.stop();

    // 口令不对的连接进不来
    const events = [];
    const bad = make(async args => {
      const s = require('node:net').connect('\\\\.\\pipe\\' + args[2]);
      s.on('error', () => undefined);
      s.write('wrong\n{"t":"ready","raw":1}\n{"t":"k","vk":65}\n');
      await new Promise(r => s.on('close', r));
      return 'failed';
    }, events);
    bad.m.setInputEnabled(false);
    bad.m.start(); bad.m.setElevated(true);
    await until(() => bad.m.elevatedState === 'failed', '假连接被拒');
    assert.equal(events.some(e => e.type === 'key'), false);
    bad.m.stop();

    // 监听程序也核对管道是不是主程序开的：进程号不符就退出
    const net = require('node:net'), name = 'tokenpulse-test-' + crypto.randomBytes(8).toString('hex');
    let got = '';
    const fake = net.createServer(c => { c.on('data', d => { got += d; }); c.on('error', () => undefined); });
    await new Promise(r => fake.listen('\\\\.\\pipe\\' + name, r));
    await new Promise(r => execFile(path.join(safe, exeName), [String(process.ppid), '65', name, 'tok'], { windowsHide: true, timeout: 10000 }, r));
    fake.close();
    assert.equal(got, '', '管道主人不对时不报口令');
  } finally {
    for (const m of monitors) m.stop();
    if (prev === undefined) delete process.env.TOKENPULSE_DATA_DIR; else process.env.TOKENPULSE_DATA_DIR = prev;
    await new Promise(r => setTimeout(r, 1200));
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* 临时目录 */ }
  }
});

test('request-log pre-filtering, skipSessionMeta and clearRequestLogCaches preserve exact query results', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-mem-req-'));
  const prev = process.env.TOKENPULSE_DATA_DIR;
  process.env.TOKENPULSE_DATA_DIR = dir;
  try {
    const reqDir = path.join(dir, 'requests');
    fs.mkdirSync(reqDir, { recursive: true });
    const tOld = new Date(2026, 10, 2, 12, 0, 0).getTime();
    const tNew = new Date(2026, 10, 25, 12, 0, 0).getTime();
    fs.writeFileSync(
      path.join(dir, 'usage-rollups.json'),
      JSON.stringify({
        version: 1,
        files: {
          'f-claude': { kind: 'claude-code', official: true, days: {} },
          'f-agy': { kind: 'antigravity', official: true, days: {} },
        },
      }),
    );
    fs.writeFileSync(
      path.join(reqDir, '2026-11.jsonl'),
      [
        { id: 'c-old', at: tOld, kind: 'claude-code', file: 'f-claude', model: 'claude-sonnet-4-6', input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0.01, calls: 1 },
        { id: 'c-new', at: tNew, kind: 'claude-code', file: 'f-claude', model: 'claude-sonnet-4-6', input: 200, output: 30, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0.02, calls: 1 },
        // 重放覆盖同一键：只应保留后写值
        { id: 'c-new', at: tNew, kind: 'claude-code', file: 'f-claude', model: 'claude-sonnet-4-6', input: 500, output: 50, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0.05, calls: 1 },
        { id: 'a-new', at: tNew, kind: 'antigravity', file: 'f-agy', model: 'gemini-3-pro', input: 300, output: 40, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0.03, calls: 1 },
      ].map((r) => JSON.stringify(r)).join('\n') + '\n',
    );
    const { queryRequests, clearRequestLogCaches } = require('../build/core/request-log.js');
    clearRequestLogCaches();

    const agyRes = queryRequests({
      from: '2026-11-20',
      to: '2026-11-26',
      source: 'Antigravity',
      status: 'all',
      search: '',
      sort: 'time',
      page: 0,
      pageSize: 10,
      all: true,
      skipSessionMeta: true,
    });
    assert.equal(agyRes.rows.length, 1);
    assert.equal(agyRes.rows[0].model, 'gemini-3-pro');

    const weekRes = queryRequests({
      from: '2026-11-20',
      to: '2026-11-26',
      source: 'all',
      status: 'all',
      search: '',
      sort: 'time',
      page: 0,
      pageSize: 10,
      skipSessionMeta: true,
    });
    assert.equal(weekRes.total, 2);
    const claudeRow = weekRes.rows.find((r) => r.source === 'Claude Code');
    assert.equal(claudeRow.input, 500, '同月重放记录应保留后写值');
    clearRequestLogCaches();
  } finally {
    if (prev === undefined) delete process.env.TOKENPULSE_DATA_DIR;
    else process.env.TOKENPULSE_DATA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AntigravityQuota lightPetAccounts, trimMemory and background hasListener skip full JSONL scan', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-mem-agy-'));
  const agyDir = path.join(dir, 'agy');
  fs.mkdirSync(agyDir, { recursive: true });
  const prevData = process.env.TOKENPULSE_DATA_DIR;
  const prevAgy = process.env.TOKENPULSE_ANTIGRAVITY_DIR;
  process.env.TOKENPULSE_DATA_DIR = dir;
  process.env.TOKENPULSE_ANTIGRAVITY_DIR = agyDir;
  try {
    const now = Date.now();
    const resetIso = new Date(now + 3 * 3600_000).toISOString();
    const weekIso = new Date(now + 4 * 86400_000).toISOString();
    fs.writeFileSync(
      path.join(dir, 'antigravity-quota.json'),
      JSON.stringify({
        last: {
          at: now - 60_000,
          ok: true,
          plan: 'Pro',
          groups: [
            { key: 'gemini-3-pro', title: 'Gemini', models: ['gemini-3-pro'], used: 42, resetAt: resetIso, week: { used: 18, resetAt: weekIso } },
          ],
        },
        history: [],
        notified: {},
      }),
    );

    const { AntigravityQuota } = require('../build/main/antigravity-quota.js');
    let publishCalls = 0;
    let bgCalls = 0;
    let visible = false;
    const q = new AntigravityQuota({
      hasListener: () => visible,
      publish: () => { publishCalls++; },
      onBackgroundUpdated: () => { bgCalls++; },
      fetcher: async () => ({
        plan: 'Pro',
        groups: [{ title: 'Gemini', models: ['gemini-3-pro'], used: 55, resetAt: resetIso, week: { used: 22, resetAt: weekIso } }],
      }),
    });

    let recentRowsCalls = 0;
    const origRecentRows = q.recentRows.bind(q);
    q.recentRows = (...args) => { recentRowsCalls++; return origRecentRows(...args); };

    // lightPetAccounts 与 localAccountId 都不应触发 recentRows JSONL 扫描
    const light = q.lightPetAccounts();
    assert.equal(light.length, 1);
    assert.equal(light[0].five.used, 42);
    assert.equal(light[0].week.used, 18);
    assert.equal(typeof q.localAccountId(), 'string');
    assert.equal(recentRowsCalls, 0, '轻量托盘/桌宠查询不应扫描请求流水');

    // 窗口不可见时的后台定时刷新应走 onBackgroundUpdated，不触发 full state() 与 recentRows()
    await q.refresh(false);
    assert.equal(bgCalls, 1);
    assert.equal(publishCalls, 0);
    assert.equal(recentRowsCalls, 0, '后台不可见刷新不应同步扫描 30 天流水');
    assert.equal(q.lightPetAccounts()[0].five.used, 55);

    // 窗口可见后手动刷新才走完整 state() + publish
    visible = true;
    await q.refresh(true);
    assert.ok(publishCalls >= 1);
    assert.ok(recentRowsCalls >= 1);

    q.trimMemory();
    q.stop();
  } finally {
    if (prevData === undefined) delete process.env.TOKENPULSE_DATA_DIR;
    else process.env.TOKENPULSE_DATA_DIR = prevData;
    if (prevAgy === undefined) delete process.env.TOKENPULSE_ANTIGRAVITY_DIR;
    else process.env.TOKENPULSE_ANTIGRAVITY_DIR = prevAgy;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pet-sound auto-closes idle AudioContext and lazily re-decodes custom audio on next play', async () => {
  const code = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'pet-sound.js'), 'utf8');
  let created = 0;
  let closed = 0;
  let decoded = 0;
  let playedBuffers = 0;
  class MockAudioContext {
    constructor() {
      created++;
      this.state = 'running';
      this.currentTime = 0;
      this.destination = {};
    }
    createGain() {
      return {
        gain: { value: 1, setValueAtTime() {}, exponentialRampToValueAtTime() {}, linearRampToValueAtTime() {} },
        connect() {},
      };
    }
    createOscillator() {
      return { type: 'sine', frequency: { value: 440 }, connect() {}, start() {}, stop() {} };
    }
    createBufferSource() {
      return { buffer: null, connect() {}, start() { playedBuffers++; }, stop() {} };
    }
    async decodeAudioData(buf) {
      decoded++;
      assert.ok(buf.byteLength > 0);
      return { duration: 0.4 };
    }
    async close() {
      this.state = 'closed';
      closed++;
    }
  }
  const sandbox = { AudioContext: MockAudioContext, setTimeout, clearTimeout };
  vm.runInNewContext(code, sandbox);
  const sound = sandbox.PulsePetSound;

  const ok = await sound.setCustom('done', new Uint8Array([1, 2, 3, 4]));
  assert.equal(ok, true);
  assert.equal(sound.hasCustom('done'), true);
  assert.equal(created, 1);
  assert.equal(decoded, 1);

  // 空闲关闭 AudioContext 后仍保留 hasCustom 状态
  sound.closeIdle();
  assert.equal(closed, 1, '应关闭空闲 AudioContext 释放 AudioService 进程');
  assert.equal(sound.hasCustom('done'), true, '关闭 AudioContext 后仍应保留自定义音频标记');

  // 再次播放时按需重建 AudioContext 并从原始字节解码播放
  assert.equal(sound.play('done', 0.6), true);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(created, 2, '再次播放应按需重建 AudioContext');
  assert.equal(decoded, 2, '应按需重新解码自定义音频');
  assert.equal(playedBuffers, 1, '重建后应正常播放自定义音频');
  sound.closeIdle();
});

test('i18n skips building EN dictionary and regex patterns in Chinese mode until needed', () => {
  const code = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'i18n.js'), 'utf8');
  const zhSandbox = {
    localStorage: { getItem: () => 'zh' },
    navigator: { language: 'zh-CN' },
    document: { body: { hasAttribute: () => false }, documentElement: {} },
  };
  zhSandbox.window = zhSandbox;
  vm.runInNewContext(code, zhSandbox);
  assert.equal(zhSandbox.PulseI18n.lang(), 'zh');
  assert.equal(zhSandbox.PulseI18n._loaded(), false, '中文模式下不应预构建 4000+ 条英文词典和正则表');

  // 显式翻译时再懒构建
  assert.equal(zhSandbox.PulseI18n.t('总览'), 'Overview');
  assert.equal(zhSandbox.PulseI18n._loaded(), true);
});

test('antigravitySwarmMeta skips re-statting settled historical brain subagents and daemon hub cache avoids re-reading', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-perf-agy-'));
  const agyDir = path.join(dir, 'agy');
  const oldSubDir = path.join(agyDir, 'brain', 'old-conv', '.system_generated', 'subagents');
  const hotSubDir = path.join(agyDir, 'brain', 'hot-conv', '.system_generated', 'subagents');
  const daemonDir = path.join(agyDir, 'daemon');
  fs.mkdirSync(oldSubDir, { recursive: true });
  fs.mkdirSync(hotSubDir, { recursive: true });
  fs.mkdirSync(daemonDir, { recursive: true });
  try {
    const oldTime = new Date(Date.now() - 2 * 3600_000);
    for (let i = 0; i < 20; i++) {
      const f = path.join(oldSubDir, `old-sub-${i}.json`);
      fs.writeFileSync(f, JSON.stringify({ conversationId: `old-sub-${i}`, state: 'COMPLETED', subagentDescriptor: { typeName: 'research' } }));
      fs.utimesSync(f, oldTime, oldTime);
    }
    fs.utimesSync(oldSubDir, oldTime, oldTime);
    fs.writeFileSync(path.join(hotSubDir, 'hot-sub-1.json'), JSON.stringify({ conversationId: 'hot-sub-1', state: 'RUNNING', subagentDescriptor: { typeName: 'research' } }));

    for (let i = 0; i < 10; i++) {
      fs.writeFileSync(path.join(daemonDir, `hub_${10000 + i}.json`), JSON.stringify({ pid: 999990 + i, httpPort: 10000 + i, csrfToken: 'tok' }));
    }

    const agy = require('../build/core/antigravity.js');
    agy.invalidateAntigravitySwarmCache();
    agy.clearAntigravityHubCache();

    // Cold scan populates caches
    const meta1 = agy.antigravitySwarmMeta([agyDir]);
    assert.equal(meta1.descriptorsById.size, 21);

    // Warm scan must skip statSync on the 20 settled historical subagents
    const origStat = fs.statSync;
    const origReaddir = fs.readdirSync;
    const origRead = fs.readFileSync;
    let statCalls = 0;
    let readdirCalls = 0;
    let readCalls = 0;
    fs.statSync = function (...a) { statCalls++; return origStat.apply(this, a); };
    fs.readdirSync = function (...a) { readdirCalls++; return origReaddir.apply(this, a); };
    fs.readFileSync = function (...a) { readCalls++; return origRead.apply(this, a); };
    try {
      const meta2 = agy.antigravitySwarmMeta([agyDir]);
      assert.equal(meta2.descriptorsById.size, 21);
      assert.ok(statCalls < 10, `历史空闲 brain 应跳过子文件 statSync，实际 statCalls=${statCalls}`);
      assert.equal(readdirCalls, 0, '历史与未变动 subagents 目录不应重复 readdirSync');
      assert.equal(readCalls, 0);

      // Hub cache: first call reads 10 files, second call reads 0 files
      agy.antigravityHub([agyDir], new Set());
      readCalls = 0;
      statCalls = 0;
      agy.antigravityHub([agyDir], new Set());
      assert.equal(readCalls, 0, 'daemon/hub_*.json 命中目录缓存时不应重复 readFileSync');
      assert.ok(statCalls <= 2, `daemon 目录缓存命中时不应逐文件 statSync，实际 statCalls=${statCalls}`);
    } finally {
      fs.statSync = origStat;
      fs.readdirSync = origReaddir;
      fs.readFileSync = origRead;
    }
    agy.invalidateAntigravitySwarmCache();
    agy.clearAntigravityHubCache();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('request-log incremental month cache handles tail appends, compaction rewrites, and rawFilter', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-perf-req-'));
  const prev = process.env.TOKENPULSE_DATA_DIR;
  process.env.TOKENPULSE_DATA_DIR = dir;
  try {
    const reqDir = path.join(dir, 'requests');
    fs.mkdirSync(reqDir, { recursive: true });
    const t1 = new Date(2026, 10, 10, 12, 0, 0).getTime();
    const t2 = new Date(2026, 10, 11, 12, 0, 0).getTime();
    const file = path.join(reqDir, '2026-11.jsonl');
    fs.writeFileSync(
      file,
      [
        { id: 'r1', at: t1, kind: 'claude-code', file: 'f1', model: 'claude-sonnet-4-6', input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0.01, calls: 1 },
        { id: 'r2', at: t1, kind: 'antigravity', file: 'f2', model: 'gemini-3-pro', input: 200, output: 30, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0.02, calls: 1 },
      ].map((r) => JSON.stringify(r)).join('\n') + '\n',
    );
    const { queryRequests, appendRequests, compactRequests, clearRequestLogCaches } = require('../build/core/request-log.js');
    clearRequestLogCaches();

    const q1 = queryRequests({ from: '2026-11-01', to: '2026-11-30', source: 'all', status: 'all', search: '', sort: 'time', page: 0, pageSize: 10, all: true, skipSessionMeta: true });
    assert.equal(q1.total, 2);

    // Tail append should be picked up incrementally
    appendRequests([
      { id: 'r3', at: t2, kind: 'deepseek-harness', file: 'f3', model: 'deepseek-chat', input: 300, output: 40, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0.01, calls: 1 },
      { id: 'r1', at: t1, kind: 'claude-code', file: 'f1', model: 'claude-sonnet-4-6', input: 999, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0.05, calls: 1 },
    ]);
    const q2 = queryRequests({ from: '2026-11-01', to: '2026-11-30', source: 'all', status: 'all', search: '', sort: 'time', page: 0, pageSize: 10, all: true, skipSessionMeta: true });
    assert.equal(q2.total, 3);
    assert.equal(q2.rows.find((r) => r.key === 'claude-code\u0000r1').input, 999, '增量尾读应覆盖重复键为最新记录');

    // rawFilter skips unrelated rows before toRow()
    const qDs = queryRequests({
      from: '2026-11-01', to: '2026-11-30', source: 'all', status: 'all', search: '', sort: 'time', page: 0, pageSize: 10, all: true, skipSessionMeta: true,
      rawFilter: (raw) => raw.kind === 'deepseek-harness',
    });
    assert.equal(qDs.total, 1);
    assert.equal(qDs.rows[0].model, 'deepseek-chat');

    // compactRequests rewrites file cleanly and invalidates stale head/size cache
    compactRequests();
    const q3 = queryRequests({ from: '2026-11-01', to: '2026-11-30', source: 'all', status: 'all', search: '', sort: 'time', page: 0, pageSize: 10, all: true, skipSessionMeta: true });
    assert.equal(q3.total, 3);
    assert.equal(q3.rows.find((r) => r.key === 'claude-code\u0000r1').input, 999);
    clearRequestLogCaches();
  } finally {
    if (prev === undefined) delete process.env.TOKENPULSE_DATA_DIR;
    else process.env.TOKENPULSE_DATA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AntigravityQuota offloads 30d JSONL scan via loadRows, deduplicates concurrent calls, and caches by stamp', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-perf-agy-offload-'));
  const agyDir = path.join(dir, 'agy');
  fs.mkdirSync(agyDir, { recursive: true });
  const prevData = process.env.TOKENPULSE_DATA_DIR;
  const prevAgy = process.env.TOKENPULSE_ANTIGRAVITY_DIR;
  process.env.TOKENPULSE_DATA_DIR = dir;
  process.env.TOKENPULSE_ANTIGRAVITY_DIR = agyDir;
  try {
    const { AntigravityQuota } = require('../build/main/antigravity-quota.js');
    let loadRowsCalls = 0;
    let syncRecentCalls = 0;
    const q = new AntigravityQuota({
      loadRows: async () => {
        loadRowsCalls++;
        await new Promise((r) => setTimeout(r, 15));
        return [];
      },
    });
    const origRecent = q.recentRows.bind(q);
    q.recentRows = (...args) => { syncRecentCalls++; return origRecent(...args); };

    // Concurrent stateAsync + timelineAsync + speedAsync should coalesce into 1 worker call and 0 sync scans on main
    await Promise.all([q.stateAsync(), q.timelineAsync({ days: 7 }), q.speedAsync(7)]);
    assert.equal(loadRowsCalls, 1, '并发异步查询应合并为单次 worker 加载');
    // Subsequent call within 5 min with unchanged files hits cache (0 extra worker calls)
    await q.stateAsync();
    assert.equal(loadRowsCalls, 1, '文件未变化时应命中 5 分钟签名缓存');
    // sync recentRows is called inside state() ONLY after rowCache is already warm (so it returns immediately without scanning)
    assert.ok(syncRecentCalls >= 1);
    q.trimMemory();
    await q.stateAsync();
    assert.equal(loadRowsCalls, 2, 'trimMemory 清空缓存后下次应重新通过 worker 加载');
    q.stop();
  } finally {
    if (prevData === undefined) delete process.env.TOKENPULSE_DATA_DIR;
    else process.env.TOKENPULSE_DATA_DIR = prevData;
    if (prevAgy === undefined) delete process.env.TOKENPULSE_ANTIGRAVITY_DIR;
    else process.env.TOKENPULSE_ANTIGRAVITY_DIR = prevAgy;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Live2D actionClips switch to lazy mode above budget and skip redundant GPU uploads on identical video frames', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-perf-l2d-'));
  try {
    const live2dDir = path.join(dir, 'live2d');
    const clipsDir = path.join(live2dDir, 'clips');
    fs.mkdirSync(clipsDir, { recursive: true });
    fs.writeFileSync(path.join(live2dDir, 'm.moc3'), Buffer.concat([Buffer.from('MOC3'), Buffer.alloc(16)]));
    fs.writeFileSync(path.join(live2dDir, 'tex.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
    fs.writeFileSync(path.join(live2dDir, 'm.model3.json'), JSON.stringify({
      Version: 3,
      FileReferences: { Moc: 'm.moc3', Textures: ['tex.png'] },
    }));
    // Create 3 clips totaling > LIVE2D_EAGER_CLIPS_MAX_BYTES (4 MB)
    const webmHead = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84]), Buffer.from('webm')]);
    const bigClip = Buffer.concat([webmHead, Buffer.alloc(2 * 1024 * 1024)]);
    for (const name of ['a.webm', 'b.webm', 'c.webm']) fs.writeFileSync(path.join(clipsDir, name), bigClip);
    const { readStoredLive2dBundle, LIVE2D_EAGER_CLIPS_MAX_BYTES } = require('../build/core/pet-live2d.js');
    assert.equal(LIVE2D_EAGER_CLIPS_MAX_BYTES, 4 * 1024 * 1024);
    const bundle = readStoredLive2dBundle(dir, {
      model: 'm.model3.json',
      actionClips: {
        a: { file: 'clips/a.webm', durationMs: 1000 },
        b: { file: 'clips/b.webm', durationMs: 1000 },
        c: { file: 'clips/c.webm', durationMs: 1000 },
      },
    });
    assert.equal(bundle.actionClips.a.lazy, true, '超过 4 MB 预算的动作视频应改为按需懒加载');
    assert.equal(bundle.actionClips.a.data, undefined, '懒加载动作视频启动时不应携带全量字节');

    // Verify _clipNeedsTexUpload returns false when video is playing but frame has not advanced
    const live2dCode = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'pet-live2d.js'), 'utf8');
    const sb = { window: {}, console, performance, Math, Date, Set, Map, Float32Array, Uint8Array, Uint16Array, Array, Object, Number, String, Boolean, Promise, RegExp, Error, JSON, isFinite, isNaN };
    sb.window = sb;
    vm.runInNewContext(live2dCode, sb);
    const view = new sb.PulsePetLive2d.Live2dView({ width: 100, height: 100, getContext: () => null });
    const fakeClip = {
      failed: false,
      uploaded: true,
      lastFrameTime: 1.25,
      presentedFrames: 10,
      uploadedFrame: 10,
      rvfcActive: true,
      video: { readyState: 4, videoWidth: 200, seeking: false, paused: false, currentTime: 1.25 },
    };
    assert.equal(view._clipNeedsTexUpload(fakeClip), false, '视频未换帧时不应重复 texImage2D 上传');
    fakeClip.presentedFrames = 11;
    assert.equal(view._clipNeedsTexUpload(fakeClip), true, '视频真实推进到下一帧时应触发上传');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
