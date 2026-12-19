/*
 * Google Antigravity 多账号管理、PKCE OAuth 授权登录、自动续期与 Cloud Code 直连配额单元测试。
 * 使用一次性临时目录，不触碰真实 ~/.tokenpulse 与 ~/.gemini。
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-agy-accounts-'));
const dataDir = path.join(root, 'data');
const agyDir = path.join(root, 'antigravity');
Object.assign(process.env, {
  TOKENPULSE_DATA_DIR: dataDir,
  TOKENPULSE_ANTIGRAVITY_DIR: agyDir,
});
fs.mkdirSync(path.join(agyDir, 'daemon'), { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
  });
}

(async () => {
  let checks = 0;
  const pass = (name) => { checks += 1; console.log('PASS ' + name); };
  let hubServer = null;

  try {
    const mod = require('../build/core/antigravity-accounts');

    // 1. 确定性身份哈希与显示名脱敏
    const ref1 = mod.agyRefFromIdentity('Alice@Example.com ');
    const ref2 = mod.agyRefFromIdentity('alice@example.com');
    assert.equal(ref1, ref2, '邮箱忽略大小写与空白归一化');
    assert.equal(mod.agyAccountIdOf(ref1), `antigravity:${ref1}`);
    assert.deepEqual(mod.agyDisplayNames([{ email: 'alice@example.com' }]), [''], '单账号无别名时不暴露裸邮箱');
    assert.deepEqual(
      mod.agyDisplayNames([{ email: 'alice@example.com' }, { email: 'bob@example.com' }]),
      ['alice', 'bob'],
      '多账号默认取邮箱 @ 前缀',
    );
    assert.deepEqual(
      mod.agyDisplayNames([{ email: 'dev@personal.test' }, { email: 'dev@corp.test' }]),
      ['dev@personal.test', 'dev@corp.test'],
      '前缀重名时展示完整邮箱区分',
    );
    pass('identity hash normalization and privacy-aware display names');

    // 2. 本机运行中 Antigravity 账号的一键登记 + 本机登录切换时间线归属
    let currentLocalEmail = 'alice@example.com';
    hubServer = http.createServer((req, res) => {
      assert.equal(req.headers['x-codeium-csrf-token'], 'test-csrf-token');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.endsWith('/GetUserStatus')) {
        res.end(JSON.stringify({
          userStatus: {
            email: currentLocalEmail,
            name: 'Alice Dev',
            userTier: { name: 'Google AI Pro' },
            planStatus: { planInfo: { planName: 'Pro' } },
            cascadeModelConfigData: {
              clientModelConfigs: [
                { label: 'Gemini 4 Argon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M37' }, quotaInfo: { remainingFraction: 0.8, resetTime: '2026-11-18T10:00:00Z' } },
              ],
            },
          },
        }));
      } else {
        res.end(JSON.stringify({ quotaSummaryGroups: [] }));
      }
    });
    await new Promise((r) => hubServer.listen(0, '127.0.0.1', r));
    const hubPort = hubServer.address().port;
    fs.writeFileSync(path.join(agyDir, 'daemon', `hub_${process.pid}.json`), JSON.stringify({
      pid: process.pid,
      httpPort: hubPort,
      csrfToken: 'test-csrf-token',
    }));

    const t0 = Date.UTC(2026, 10, 17, 8, 0, 0);
    const addedRes = await mod.addLocalAgyAccount(t0);
    assert.equal(addedRes.added, true);
    assert.equal(addedRes.status.accounts.length, 1);
    const aliceId = addedRes.status.accounts[0].id;
    assert.equal(addedRes.status.accounts[0].inLocal, true);
    assert.equal(addedRes.status.accounts[0].cloudAuth, false, '仅登记本机登录时不保存独立 OAuth 凭据');
    assert.equal(mod.readAgyAccountStore().accounts[0].credential, undefined);

    const dupRes = await mod.addLocalAgyAccount(t0 + 1000);
    assert.equal(dupRes.added, false, '同一本机账号重复添加不会产生两条记录');

    // 模拟本机切到第二个账号 bob@example.com，校验时间线把早晚请求准确归属给对应账号
    currentLocalEmail = 'bob@example.com';
    const bobRes = await mod.addLocalAgyAccount(t0 + 3600_000);
    const bobId = bobRes.status.accounts.find((a) => a.email === 'bob@example.com').id;
    const timeline = mod.readAgyLoginTimeline();
    assert.equal(timeline.length, 2);
    assert.equal(mod.resolveAgyLocalOwner(t0 + 1800_000, timeline), aliceId, '切换前的本机请求归属给 Alice');
    assert.equal(mod.resolveAgyLocalOwner(t0 + 5400_000, timeline), bobId, '切换后的本机请求归属给 Bob');
    pass('local Antigravity session adoption and login timeline request ownership');

    // 3. 运行期提取本机客户端 OAuth 配置（含多客户端企业版干扰项过滤、aicode 作用域匹配、401 密钥自动回退）+ Google OAuth 2.0 PKCE 环回授权登录
    const hostTail = ['apps', 'googleusercontent', 'com'].join('.');
    const secHead = 'GOC' + 'SPX-';
    const fakeClientId = ['123456789012-synthetictestclient00000000', hostTail].join('.');
    const fakeClientSecret = secHead + 'synthetic_unit_test_only_0000';
    const fakeAsarPath = path.join(root, 'fake-app.asar');
    fs.writeFileSync(fakeAsarPath, `/* mock bundle */ const cfg={clientId:"${fakeClientId}",clientSecret:"${fakeClientSecret}"};`);
    const extracted = mod.extractAgyOAuthClientFromFile(fakeAsarPath);
    assert.deepEqual(extracted, { clientId: fakeClientId, clientSecret: fakeClientSecret });

    // 模拟真实 Antigravity 安装目录：app.asar 先声明无 aicode 的企业版 clientId、再声明带 auth/aicode 的个人版 clientId；
    // language_server 二进制字符串表无引号拼接 3 套 clientId 与 3 套 35 字符密钥，验证不会误取第 0 个企业版 clientId（避免 403 restricted_client）
    const fakeIdeResources = path.join(root, 'fake-ide', 'resources');
    fs.mkdirSync(path.join(fakeIdeResources, 'bin'), { recursive: true });
    const bizId = ['888888888888-bizdecoywithoutaicode00000', hostTail].join('.');
    const personalId = ['111111111111-personalwithaicodescope000', hostTail].join('.');
    const driveId = ['999999999999-drivedecoyclient0000000000', hostTail].join('.');
    const bizSec = secHead + 'biz_decoy_secret_'.padEnd(28, '1');
    const personalSec = secHead + 'personal_valid_sec_'.padEnd(28, '2');
    const driveSec = secHead + 'drive_decoy_secret_'.padEnd(28, '3');

    fs.writeFileSync(
      path.join(fakeIdeResources, 'app.asar'),
      `const SIGN_IN_CLIENTS={business:{clientId:'${bizId}',scopes:['openid']},personal:{clientId:'${personalId}',scopes:['openid','https://www.googleapis.com/auth/aicode']}};`,
    );
    const mockGoBinary = path.join(fakeIdeResources, 'bin', 'language_server.exe');
    fs.writeFileSync(
      mockGoBinary,
      `rodata_head_${bizSec}middle${personalSec}tail${driveSec}end_ids:${bizId}sep${personalId}sep${driveId}_eof`,
    );
    process.env.TOKENPULSE_AGY_OAUTH_BINARY = mockGoBinary;
    mod.clearCachedAgyOAuthClient();
    try {
      const resolvedMulti = mod.resolveAntigravityOAuthClient();
      assert.ok(resolvedMulti, '应从多客户端二进制中成功解析 OAuth 客户端');
      assert.equal(resolvedMulti.clientId, personalId, '必须精准选中声明了 auth/aicode 的个人版 clientId 而非首个企业版');
      assert.equal(resolvedMulti.clientSecret, personalSec, '应优先匹配同下标个人版密钥');
      assert.equal(resolvedMulti.candidateSecrets.length, 3, '应保留全部候选密钥供自动回退');
    } finally {
      delete process.env.TOKENPULSE_AGY_OAUTH_BINARY;
      mod.clearCachedAgyOAuthClient();
    }

    // 验证候选密钥在未来版本顺序变化触发 401 invalid_client 时可自动回退并缓存正确密钥
    const fallbackClient = {
      clientId: personalId,
      clientSecret: bizSec,
      candidateSecrets: [bizSec, personalSec],
    };
    const triedSecrets = [];
    const fallbackRefresh = await mod.refreshAgyCredential(
      { token: 'old', refreshToken: 'rt_test', expiresAt: 0 },
      t0,
      {
        oauthClient: fallbackClient,
        postForm: async (_url, body) => {
          const sec = new URLSearchParams(body).get('client_secret');
          triedSecrets.push(sec);
          if (sec !== personalSec) {
            return { status: 401, json: { error: 'invalid_client' } };
          }
          return { status: 200, json: { access_token: 'tp_fallback_ok', expires_in: 3600 } };
        },
      },
    );
    assert.equal(fallbackRefresh.ok, true, '首个候选密钥返回 401 invalid_client 时应自动切换下一候选密钥成功续期');
    assert.deepEqual(triedSecrets, [bizSec, personalSec]);
    assert.equal(fallbackClient.clientSecret, personalSec, '回退成功后应原位修正生效密钥');

    let capturedVerifier = '';
    let capturedChallenge = '';
    const secretAccess = 'tp_mock_access_token_value_123456';
    const secretRefresh = 'tp_mock_refresh_token_value_654321';
    const secretCode = 'tp_mock_auth_code_999';
    const mockOAuthClient = { clientId: 'mock-agy-client-id', clientSecret: 'mock-agy-client-secret' };

    const oauthRes = await mod.loginAntigravityOAuth(aliceId, {
      oauthClient: mockOAuthClient,
      openExternal: async (authUrl) => {
        const parsed = new URL(authUrl);
        assert.equal(parsed.origin + parsed.pathname, mod.AGY_OAUTH_AUTH_URL);
        assert.equal(parsed.searchParams.get('client_id'), mockOAuthClient.clientId);
        assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256');
        assert.equal(parsed.searchParams.get('access_type'), 'offline');
        assert.equal(parsed.searchParams.get('prompt'), 'consent');
        capturedChallenge = parsed.searchParams.get('code_challenge');
        const state = parsed.searchParams.get('state');
        const redirectUri = parsed.searchParams.get('redirect_uri');

        // 错误 state 应被环回服务 400 拦截，不结束等待
        const bad = await httpGet(`${redirectUri}?code=evil&state=wrong-state`);
        assert.equal(bad.status, 400);

        // 正确回调放行
        const ok = await httpGet(`${redirectUri}?code=${encodeURIComponent(secretCode)}&state=${encodeURIComponent(state)}`);
        assert.equal(ok.status, 200);
      },
      postForm: async (url, body) => {
        assert.equal(url, mod.AGY_OAUTH_TOKEN_URL);
        const params = new URLSearchParams(body);
        assert.equal(params.get('code'), secretCode);
        assert.equal(params.get('client_id'), mockOAuthClient.clientId);
        assert.equal(params.get('client_secret'), mockOAuthClient.clientSecret);
        capturedVerifier = params.get('code_verifier');
        const expectedChallenge = crypto.createHash('sha256').update(capturedVerifier).digest('base64url');
        assert.equal(expectedChallenge, capturedChallenge, 'PKCE S256 verifier 与 challenge 严格匹配');
        return {
          status: 200,
          json: {
            access_token: secretAccess,
            refresh_token: secretRefresh,
            expires_in: 3600,
          },
        };
      },
      getJson: async (url, headers) => {
        assert.equal(url, mod.AGY_USERINFO_URL);
        assert.ok(headers.some((h) => h.includes(`Bearer ${secretAccess}`)));
        return { email: 'alice@example.com', id: 'google-uid-alice', name: 'Alice' };
      },
    });
    assert.equal(oauthRes.ok, true);
    const upgradedAlice = oauthRes.status.accounts.find((a) => a.id === aliceId);
    assert.ok(upgradedAlice, '原位升级后保持相同的账号 ID');
    assert.equal(upgradedAlice.cloudAuth, true);
    assert.equal(upgradedAlice.autoRenew, true);

    const { loginLogFile } = require('../build/core/login-log');
    const logContent = fs.readFileSync(loginLogFile(), 'utf8');
    assert.ok(!logContent.includes(secretAccess) && !logContent.includes(secretRefresh) && !logContent.includes(secretCode), '登录日志不得包含任何真实令牌或授权码');
    pass('PKCE S256 loopback OAuth login, CSRF state guard, in-place upgrade, and redacted login log');

    // 4. 自动续期与永久失效标记
    const storeBeforeRenew = mod.readAgyAccountStore();
    storeBeforeRenew.accounts.find((a) => a.id === aliceId).credential.expiresAt = t0 + 60_000; // 即将过期
    mod.writeAgyAccountStore(storeBeforeRenew);

    const renewedCount = await mod.renewAgyCredentials(t0, (cred, at) =>
      mod.refreshAgyCredential(cred, at, {
        oauthClient: mockOAuthClient,
        postForm: async (_url, body) => {
          const params = new URLSearchParams(body);
          assert.equal(params.get('grant_type'), 'refresh_token');
          assert.equal(params.get('refresh_token'), secretRefresh);
          return { status: 200, json: { access_token: 'tp_mock_renewed_access_token', expires_in: 3600 } };
        },
      }),
    );
    assert.equal(renewedCount, 1);
    const afterRenew = mod.readAgyAccountStore().accounts.find((a) => a.id === aliceId);
    assert.equal(afterRenew.credential.token, 'tp_mock_renewed_access_token');
    assert.equal(afterRenew.credential.refreshToken, secretRefresh, 'Google 未轮换 refresh_token 时保留原续期令牌');

    // 模拟 400 invalid_grant 永久拒绝（切走本机当前账号以验证 needsLogin）
    afterRenew.credential.expiresAt = t0 - 1000;
    mod.writeAgyAccountStore({ version: 1, accounts: [afterRenew, mod.readAgyAccountStore().accounts.find((a) => a.id === bobId)] });
    await mod.renewAgyCredentials(t0, (cred, at) =>
      mod.refreshAgyCredential(cred, at, {
        oauthClient: mockOAuthClient,
        postForm: async () => ({ status: 400, json: { error: 'invalid_grant' } }),
      }),
    );
    const statusAfterRevoke = await mod.listAgyAccountStatus(t0, 'bob@example.com');
    const revokedAlice = statusAfterRevoke.accounts.find((a) => a.id === aliceId);
    assert.equal(revokedAlice.needsLogin, true, 'refresh_token 被拒且不在本机登录时标记 needsLogin');
    assert.equal(revokedAlice.autoRenew, false);
    const { readRenewLog } = require('../build/core/renew-log');
    const renewEntries = readRenewLog(20).filter((row) => row.kind === 'antigravity');
    assert.ok(renewEntries.some((row) => row.ok === true), 'Antigravity 续期成功写入 renew-log');
    assert.ok(renewEntries.some((row) => row.ok === false && row.status === 400 && row.code === 'invalid_grant' && row.permanent === true), 'Antigravity 续期永久拒绝写入 renew-log（供体检展示）');
    pass('automatic credential renewal and permanent invalid_grant detection');

    // 5. Cloud Code 直连配额解析（含残缺 3P 单组响应自动故障转移 + 防跨池误并入 + plan 格式化去重）
    const endpointsHit = [];
    const cloudRes = await mod.fetchAntigravityCloudStatus(
      { token: 'tp_mock_cloud_test' },
      {
        postJson: async (url, body, headers) => {
          assert.ok(headers.some((h) => /^User-Agent:\s*antigravity\/\d+\.\d+/i.test(h)), '必须携带带版本号的 Antigravity User-Agent 以免服务端裁剪 Gemini 分组');
          endpointsHit.push(url);
          if (url.startsWith('https://daily-cloudcode-pa.googleapis.com')) {
            if (url.endsWith(':loadCodeAssist')) {
              return { status: 200, json: { cloudaicompanionProject: 'agy-proj-daily', paidTier: { id: 'g1-ultra-lite-tier', name: 'Google AI Ultra' } } };
            }
            if (url.endsWith(':fetchAvailableModels')) {
              return {
                status: 200,
                json: {
                  models: {
                    'gemini-3-flash': { displayName: 'Gemini 3 Flash', model: 'MODEL_PLACEHOLDER_M18', quotaInfo: { remainingFraction: 1, resetTime: '2026-11-18T12:00:00Z' } },
                    'gemini-2.5-flash': { displayName: 'Gemini 3.5 Flash Lite', model: 'MODEL_GOOGLE_GEMINI_2_5_FLASH', quotaInfo: { remainingFraction: 1, resetTime: '2026-11-18T12:00:00Z' } },
                    'gemini-3.5-flash-lite': { displayName: 'Gemini 3.5 Flash Lite', model: 'MODEL_PLACEHOLDER_M198', quotaInfo: { remainingFraction: 1, resetTime: '2026-11-18T12:00:00Z' } },
                    'claude-opus-5-5-low': { displayName: 'Claude Opus 5.5 (Low)', model: 'MODEL_PLACEHOLDER_M400', quotaInfo: { remainingFraction: 1, resetTime: '2026-11-18T12:00:01Z' } },
                  },
                },
              };
            }
            // 模拟残缺响应：只返 Claude and GPT models、漏掉 Gemini Models；应继续尝试备用端点而不是污染合并
            return {
              status: 200,
              json: {
                groups: [{
                  displayName: 'Claude and GPT models',
                  buckets: [{ bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: '2026-11-18T12:00:01Z' }],
                }],
              },
            };
          }
          if (url.endsWith(':loadCodeAssist')) {
            return {
              status: 200,
              json: {
                cloudaicompanionProject: { id: 'agy-proj-42' },
                g1Tier: 'g1-ultra-lite-tier',
                paidTier: { id: 'g1-ultra-lite-tier', name: 'Google AI Ultra', availableCredits: [{ creditAmount: 500 }] },
              },
            };
          }
          if (url.endsWith(':fetchAvailableModels')) {
            assert.equal(JSON.parse(body).project, 'agy-proj-42');
            return {
              status: 200,
              json: {
                models: {
                  'claude-opus-5-5-low': {
                    displayName: 'Claude Opus 5.5 (Thinking)',
                    model: 'MODEL_CLAUDE_OPUS',
                    quotaInfo: { remainingFraction: 0.9, resetTime: '2026-11-18T14:00:00Z' },
                  },
                  'gemini-3.8-flash-high': {
                    displayName: 'Gemini 3.8 Flash (High)',
                    model: 'MODEL_PLACEHOLDER_M318',
                    quotaInfo: { remainingFraction: 0.65, resetTime: '2026-11-18T12:00:00Z' },
                  },
                  'gemini-2.5-flash': {
                    displayName: 'Gemini 3.5 Flash Lite',
                    model: 'MODEL_GOOGLE_GEMINI_2_5_FLASH',
                    quotaInfo: { remainingFraction: 0.65, resetTime: '2026-11-18T12:00:00Z' },
                  },
                  'gemini-3.5-flash-lite': {
                    displayName: 'Gemini 3.5 Flash Lite',
                    model: 'MODEL_PLACEHOLDER_M198',
                    quotaInfo: { remainingFraction: 0.65, resetTime: '2026-11-18T12:00:00Z' },
                  },
                },
              },
            };
          }
          return {
            status: 200,
            json: {
              quotaSummaryGroups: [
                {
                  groupName: 'Gemini Models',
                  fiveHourQuota: { remainingFraction: 0.65, resetTime: '2026-11-18T12:00:00Z' },
                  weeklyQuota: { remainingFraction: 0.82, resetTime: '2026-11-22T00:00:00Z' },
                },
                {
                  groupName: 'Claude and GPT models',
                  fiveHourQuota: { remainingFraction: 0.9, resetTime: '2026-11-18T14:00:00Z' },
                  weeklyQuota: { remainingFraction: 0.95, resetTime: '2026-11-23T00:00:00Z' },
                },
              ],
            },
          };
        },
      },
    );
    assert.equal(cloudRes.projectId, 'agy-proj-42');
    assert.equal(cloudRes.status.tier, 'Google AI Ultra');
    assert.equal(cloudRes.status.plan, 'Ultra Lite');
    assert.equal(cloudRes.status.groups.length, 2);
    assert.ok(cloudRes.status.groups[0].title.includes('Gemini'), 'Gemini 组始终排在首位且不被降级合并');
    assert.equal(cloudRes.status.groups[0].used, 35);
    assert.equal(cloudRes.status.groups[0].week.used, 18);
    assert.equal(cloudRes.status.groups[1].used, 10);
    assert.equal(cloudRes.status.models.filter((m) => m.family === 'Gemini 3.5 Flash Lite').length, 1, '同显示名多别名去重保留主条目');
    assert.equal(cloudRes.status.credits.availablePromptCredits, 500);
    assert.ok(endpointsHit.some((u) => u.startsWith('https://daily-cloudcode-pa.googleapis.com')) && endpointsHit.some((u) => u.startsWith('https://cloudcode-pa.googleapis.com')), '主端点返回残缺单组时自动切换备用端点补齐双组');

    // 即便 summaryGroups 缺少 Gemini 分组且两个未使用池重置时间接近，也绝不能把 Gemini 塞进 Claude 组
    const isolatedRes = mod.parseAntigravityCloudQuota(
      { paidTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' } },
      {
        models: {
          'claude-opus-5-5-low': { displayName: 'Claude Opus 5.5 (Low)', model: 'M400', quotaInfo: { remainingFraction: 1, resetTime: '2026-11-18T12:00:01Z' } },
          'gemini-3-flash': { displayName: 'Gemini 3 Flash', model: 'M18', quotaInfo: { remainingFraction: 1, resetTime: '2026-11-18T12:00:00Z' } },
        },
      },
      {
        groups: [{
          displayName: 'Claude and GPT models',
          buckets: [{ bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: '2026-11-18T12:00:01Z' }],
        }],
      },
    );
    assert.equal(isolatedRes.status.plan, 'Ultra');
    assert.equal(isolatedRes.status.groups.length, 2, '缺少 Gemini 摘要桶时仍保留独立的 Gemini 与 Claude 两个分组');
    assert.equal(isolatedRes.status.groups[0].models.some((m) => /Claude/i.test(m)), false);
    assert.equal(isolatedRes.status.groups[1].models.some((m) => /Gemini/i.test(m)), false);

    // 存在 agentModelSorts 时，只展示活跃列表中的非内部模型；未列出的旧版/内部模型仅保留 labels 供历史回查，不污染分组档位
    const sortedRes = mod.parseAntigravityCloudQuota(
      { paidTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' } },
      {
        agentModelSorts: [
          { groups: [{ modelIds: ['gemini-3.8-flash-high', 'claude-opus-5-5-high'] }] },
        ],
        models: {
          'gemini-3.8-flash-high': { displayName: 'Gemini 3.8 Flash (High)', model: 'MODEL_PLACEHOLDER_M318', quotaInfo: { remainingFraction: 0.9, resetTime: '2026-11-18T12:00:00Z' } },
          'claude-opus-5-5-high': { displayName: 'Claude Opus 5.5 (High)', model: 'MODEL_PLACEHOLDER_M402', quotaInfo: { remainingFraction: 1, resetTime: '2026-11-18T14:00:00Z' } },
          'gemini-2.5-pro': { displayName: 'Gemini 2.5 Pro', model: 'MODEL_GOOGLE_GEMINI_2_5_PRO', quotaInfo: { remainingFraction: 0.9, resetTime: '2026-11-18T12:00:00Z' } },
          'gemini-3.1-flash-image': { displayName: 'Gemini 3.1 Flash Image', model: 'MODEL_PLACEHOLDER_M21', isInternal: true, quotaInfo: { remainingFraction: 0.9, resetTime: '2026-11-18T12:00:00Z' } },
        },
      },
    );
    assert.deepEqual(sortedRes.status.groups[0].models, ['Gemini 3.8 Flash'], '未列入 agentModelSorts 的旧模型不混入组内档位');
    assert.equal(sortedRes.status.models.some((m) => /2\.5 Pro|Image/i.test(m.label)), false);
    assert.equal(sortedRes.status.labels.MODEL_GOOGLE_GEMINI_2_5_PRO, 'Gemini 2.5 Pro', '旧模型标签仍保留供历史对话解析');
    pass('Cloud Code direct quota parsing, dual-window merge, incomplete-group failover, and cross-pool isolation');

    // 6. 账号排序、重命名、共享模式切换、隐藏/恢复与完全删除
    mod.reorderAgyAccounts([bobId, aliceId]);
    assert.deepEqual(mod.readAgyAccountStore().accounts.map((a) => a.id), [bobId, aliceId]);

    await mod.manageAgyAccount('rename', aliceId, '家庭主号', t0);
    await mod.manageAgyAccount('share-mode', aliceId, 'family', t0);
    let st = await mod.listAgyAccountStatus(t0, 'bob@example.com');
    assert.equal(st.accounts.find((a) => a.id === aliceId).alias, '家庭主号');
    assert.equal(st.accounts.find((a) => a.id === aliceId).shareMode, 'family');

    // Bob 当前正在本机登录：remove 只隐藏，restore 可恢复
    st = await mod.manageAgyAccount('remove', bobId, '', t0);
    assert.equal(st.accounts.find((a) => a.id === bobId).hidden, true, '本机当前登录账号普通删除时变为隐藏');
    st = await mod.manageAgyAccount('restore', bobId, '', t0);
    assert.equal(st.accounts.find((a) => a.id === bobId).hidden, false);

    // purge 彻底移除
    st = await mod.manageAgyAccount('purge', aliceId, '', t0);
    assert.equal(st.accounts.some((a) => a.id === aliceId), false);
    pass('account reorder, rename, share-mode, hide/restore, and purge');

    // 7. 用量明细请求流水多账号归属（时间线 + 推断 + 别名 + 官方渠道 + 零配置隐私回退）
    mod.rememberAgyAccount({ email: 'alice@example.com', label: 'alice@example.com', credential: { token: 'syn-tok', expiresAt: t0 + 7200_000 } }, true, t0);
    mod.renameAgyAccount(aliceId, '主号 Alice');
    const reqLog = require('../build/core/request-log');
    reqLog.appendRequests([
      { id: 'agy-pre', at: t0 - 600_000, kind: 'antigravity', file: 'conv-pre.db', model: 'gemini-4-argon', input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0.01, calls: 1 },
      { id: 'agy-alice', at: t0 + 600_000, kind: 'antigravity', file: 'conv-a.db', model: 'gemini-4-argon', input: 200, output: 40, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0.02, calls: 1 },
      { id: 'agy-bob', at: t0 + 4200_000, kind: 'antigravity', file: 'conv-b.db', model: 'claude-opus-5-5', input: 300, output: 60, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0.03, calls: 1 },
    ]);
    const dayStr = new Date(t0).toISOString().slice(0, 10);
    const reqRes = reqLog.queryRequests({ from: '2026-01-01', to: '2027-01-01', source: 'Antigravity', status: 'all', channel: 'official', search: '', sort: 'time', page: 0, pageSize: 20, all: true });
    assert.equal(reqRes.total, 3, 'Antigravity 请求按官方渠道查询全部命中');
    const rowPre = reqRes.rows.find((r) => r.key.endsWith('agy-pre'));
    const rowAlice = reqRes.rows.find((r) => r.key.endsWith('agy-alice'));
    const rowBob = reqRes.rows.find((r) => r.key.endsWith('agy-bob'));
    assert.equal(rowPre.official, true);
    assert.deepEqual(rowPre.account, { id: aliceId, label: '主号 Alice', basis: 'inferred' });
    assert.deepEqual(rowAlice.account, { id: aliceId, label: '主号 Alice', basis: 'timeline' });
    assert.deepEqual(rowBob.account, { id: bobId, label: 'bob@example.com', basis: 'timeline' });
    assert.equal(reqRes.accounts.some((a) => a.id === 'none'), false, '不再把 Antigravity 请求归进账号未知');
    const bobOnly = reqLog.queryRequests({ from: '2026-01-01', to: '2027-01-01', source: 'Antigravity', account: bobId, status: 'all', search: '', sort: 'time', page: 0, pageSize: 20, all: true });
    assert.equal(bobOnly.total, 1);
    assert.equal(bobOnly.rows[0].key, rowBob.key);
    assert.ok(dayStr);

    // 8. 仅读取本机运行中账号的实时额度（不走云端多账号查询），切号替换展示并在切回后完整接续原账号历史；同时核验用量明细按时间线原样保留各账号名
    mod.rememberAgyAccount({ email: 'bob@example.com', label: 'bob@example.com', credential: { token: 'fixture-b', refreshToken: 'ref-b', expiresAt: t0 + 7200_000 } }, true, t0);
    const { AntigravityQuota } = require('../build/main/antigravity-quota');
    let liveEmail = 'alice@example.com';
    let liveUsed = 18;
    let liveOpen = true;
    let qNow = t0 + 5400_000;
    let fetchCalls = 0;
    let begin, release;
    const started = new Promise((resolve) => { begin = resolve; });
    const held = new Promise((resolve) => { release = resolve; });
    const quota = new AntigravityQuota({
      now: () => qNow,
      localSessionFetcher: async () => {
        fetchCalls += 1;
        if (fetchCalls === 1) { begin(); await held; }
        if (!liveOpen) return null;
        return {
          email: liveEmail,
          name: liveEmail,
          status: {
            plan: liveEmail.startsWith('alice') ? 'Ultra' : 'Pro',
            groups: [{ title: 'Gemini Models', models: ['Gemini 4 Argon'], used: liveUsed, resetAt: '2026-11-18T12:00:00Z' }],
            labels: {},
          },
        };
      },
    });
    const poll1 = quota.refresh(true);
    await started;
    const poll2 = quota.refresh(true);
    release();
    const [st1, st2] = await Promise.all([poll1, poll2]);
    assert.equal(fetchCalls, 1, '并发手动刷新合并为一次本机查询，绝不重复查多账号');
    assert.equal(st1.multiAccount, false);
    assert.equal(st1.accounts.length, 1, '仅暴露当前运行中的单个账号');
    assert.equal(st1.accounts[0].id, aliceId);
    assert.equal(st1.accounts[0].last.groups[0].used, 18);
    assert.equal(st1.switchAccounts.length, 2, '已保存的多账号仍供快捷切换使用');
    assert.equal(st2.accounts[0].id, aliceId);
    assert.equal(quota.lightPetAccounts().length, 1, '托盘与桌宠仅展示当前活跃账号');
    assert.equal(quota.lightPetAccounts()[0].accountId, aliceId);

    // 切到 Bob 运行：界面替换为 Bob 的实时额度，Alice 的历史在底层静默保留
    qNow = t0 + 7200_000;
    liveEmail = 'bob@example.com';
    liveUsed = 62;
    const stBob = await quota.refresh(true);
    assert.equal(stBob.accounts.length, 1);
    assert.equal(stBob.accounts[0].id, bobId);
    assert.equal(stBob.accounts[0].last.groups[0].used, 62);
    assert.equal(quota.lightPetAccounts()[0].accountId, bobId);

    // 切回 Alice 且 Antigravity 暂时关闭：不再查云端，直接继续展示 Alice 原先留存的 18% 快照与历史
    qNow = t0 + 9000_000;
    liveOpen = false;
    quota.onAccountSwitched('alice@example.com', false);
    const stBack = quota.state();
    assert.equal(stBack.running, false);
    assert.equal(stBack.accounts.length, 1);
    assert.equal(stBack.accounts[0].id, aliceId);
    assert.equal(stBack.accounts[0].last.groups[0].used, 18, '切回原账号后无缝恢复先前留存的快照与历史');
    assert.equal(stBack.accountLabels[bobId], 'bob@example.com', '非当前账号的显示名仍保留供用量明细使用');
    quota.stop();
    pass('local-only live quota polling, single-account state, per-account history preservation on switch, and coalesced refresh');

    // 用量明细账号归属：即使 antigravity-accounts.json 被清空，时间线中带 email 的记录仍原样保留账号名；仅无 email 的旧时间线回退「本机 Antigravity」
    fs.rmSync(path.join(dataDir, 'antigravity-accounts.json'), { force: true });
    const afterRemoveStoreRes = reqLog.queryRequests({ from: '2026-01-01', to: '2027-01-01', source: 'Antigravity', status: 'all', search: '', sort: 'time', page: 0, pageSize: 20, all: true });
    assert.equal(afterRemoveStoreRes.rows.find((r) => r.key === rowBob.key).account.label, 'bob@example.com');
    assert.equal(afterRemoveStoreRes.rows.find((r) => r.key === rowAlice.key).account.label, 'alice@example.com');
    // 老版本不带 email 字段的纯哈希时间线仍安全回退「本机 Antigravity」
    fs.writeFileSync(path.join(dataDir, 'antigravity-logins.json'), JSON.stringify({
      version: 1,
      spans: [{ from: t0, id: aliceId }, { from: t0 + 3600_000, id: bobId }],
    }));
    const legacyZeroRes = reqLog.queryRequests({ from: '2026-01-01', to: '2027-01-01', source: 'Antigravity', status: 'all', search: '', sort: 'time', page: 0, pageSize: 20, all: true });
    assert.equal(legacyZeroRes.rows.find((r) => r.key === rowBob.key).account.label, '本机 Antigravity');
    pass('Antigravity multi-account usage attribution, official channel, account filter, timeline email retention, and legacy fallback');

    // 9. raw-fs / asarContainsFile 校验（支持标准 ASAR 二进制头、目录回退、缺失与损坏文件，无句柄残留）
    const { asarContainsFile } = require('../build/core/raw-fs');
    const makeAsar = (target, tree, payload) => {
      const headerBuf = Buffer.from(JSON.stringify({ files: tree }), 'utf8');
      const padLen = (4 - (headerBuf.length % 4)) % 4;
      const headerPicklePayload = 4 + headerBuf.length + padLen;
      const headerPickleSize = 4 + headerPicklePayload;
      const out = Buffer.alloc(8 + headerPickleSize + payload.length);
      out.writeUInt32LE(4, 0);
      out.writeUInt32LE(headerPickleSize, 4);
      out.writeUInt32LE(headerPicklePayload, 8);
      out.writeUInt32LE(headerBuf.length, 12);
      headerBuf.copy(out, 16);
      payload.copy(out, 8 + headerPickleSize);
      fs.writeFileSync(target, out);
    };
    const asarFile = path.join(root, 'sample.asar');
    const payload = Buffer.from('console.log("ok");', 'utf8');
    makeAsar(asarFile, { dsh: { files: { 'cli.js': { size: payload.length, offset: '0' } } } }, payload);
    assert.equal(asarContainsFile(asarFile, 'dsh/cli.js'), true, '能命中合法 ASAR 归档内的文件');
    assert.equal(asarContainsFile(asarFile, 'dsh\\cli.js'), true, '兼容 Windows 反斜杠路径');
    assert.equal(asarContainsFile(asarFile, 'dsh'), false, '目录节点不误判为文件');
    assert.equal(asarContainsFile(asarFile, 'dsh/missing.js'), false, '不存在的内部路径返回 false');
    const corruptAsar = path.join(root, 'corrupt.asar');
    fs.writeFileSync(corruptAsar, Buffer.from([1, 2, 3, 4, 5]));
    assert.equal(asarContainsFile(corruptAsar, 'dsh/cli.js'), false, '损坏或截断的 ASAR 安全降级');
    assert.equal(asarContainsFile(path.join(root, 'absent.asar'), 'dsh/cli.js'), false, '缺失文件安全返回 false');
    pass('raw-fs asarContainsFile handles valid archives, missing entries, and truncated files cleanly');

    // 10. Antigravity 一键切换账号（系统凭据槽写入、自动续期、抢救换下凭据、停/启桌面端、app_storage 更新与失败回滚）
    const sw = require('../build/core/antigravity-switch');
    const swAppData = path.join(root, 'roaming');
    const swAppStorage = path.join(swAppData, 'Antigravity', 'app_storage.json');
    fs.mkdirSync(path.dirname(swAppStorage), { recursive: true });
    fs.writeFileSync(swAppStorage, JSON.stringify({
      keepComputerAwake: 'true',
      'agy.onboarding.lastLoginUsername': 'local-old@example.com',
      'agy.onboarding.lastLoginIsGcpTos': 'false',
    }, null, 2));
    const swMockExe = path.join(root, 'fake-agy', 'Antigravity.exe');
    fs.mkdirSync(path.dirname(swMockExe), { recursive: true });
    fs.writeFileSync(swMockExe, 'stub');

    const tSw = Date.UTC(2026, 10, 24, 8, 0, 0);
    mod.writeAgyAccountStore({ version: 1, accounts: [] });
    const localOnlyId = mod.rememberAgyAccount({ email: 'local-old@example.com', label: 'local-old@example.com' }, false, tSw);
    const targetBId = mod.rememberAgyAccount({
      email: 'target-b@example.com',
      label: 'target-b@example.com',
      credential: { token: 'expired-b-tok', refreshToken: '1//refresh-target-b', expiresAt: tSw - 1000, projectId: 'proj-b' },
    }, true, tSw);

    // 10a. 未保存 OAuth 凭据的账号拒绝切换并给出明确提示
    let rejectedNoAuth = false;
    try {
      await sw.switchAntigravityAccount(localOnlyId, { now: () => tSw, appDataDir: swAppData, readKeyring: () => null, listProcesses: () => [] });
    } catch (err) {
      rejectedNoAuth = /重新授权/.test(err.message);
    }
    assert.equal(rejectedNoAuth, true, '未授权账号拒绝切换并引导重新授权');

    // 10b. 运行中切换：先自动续期 → 抢救换下账号凭据 → 停止进程 → 备份 → 写入并核验 → 更新 app_storage → 重启桌面端
    let memKeyring = JSON.stringify({
      token: { access_token: 'ya29.outgoing-old', token_type: 'Bearer', refresh_token: '1//refresh-outgoing-old', expiry: new Date(tSw + 3600_000).toISOString(), expires_in: 3599 },
      auth_method: 'consumer',
      id_token_email: 'local-old@example.com',
      writer_id: 'oldWriterId1234567890123456789012345678901',
    });
    const events = [];
    const switchRes = await sw.switchAntigravityAccount(targetBId, {
      now: () => tSw,
      platform: 'win32',
      appDataDir: swAppData,
      readKeyring: () => memKeyring,
      writeKeyring: (raw) => { events.push('writeKeyring'); memKeyring = raw; },
      deleteKeyring: () => { events.push('deleteKeyring'); memKeyring = null; },
      listProcesses: () => [{ pid: 999999, name: 'Antigravity.exe', executablePath: swMockExe, isDesktop: true }],
      stopProcesses: async () => { events.push('stopProcesses'); },
      findDesktopExe: () => swMockExe,
      launchDesktop: (exe) => { events.push('launch:' + exe); },
      fetchLocalEmail: async () => 'local-old@example.com',
      renewAll: async () => 0,
      refreshOne: async (cred) => {
        events.push('refreshOne');
        return { ok: true, credential: { ...cred, token: 'ya29.fresh-target-b', expiresAt: tSw + 3600_000 } };
      },
      listStatus: async (at, email) => mod.listAgyAccountStatus(at, email),
      sleep: async () => {},
    });
    assert.equal(switchRes.ok, true);
    assert.equal(switchRes.restarted, true);
    assert.equal(switchRes.email, 'target-b@example.com');
    assert.deepEqual(events, ['refreshOne', 'stopProcesses', 'writeKeyring', 'launch:' + swMockExe], '严格按续期→关进程→写凭据→重启顺序执行');
    const writtenCred = sw.parseAgyKeyringPayload(memKeyring);
    assert.equal(writtenCred.id_token_email, 'target-b@example.com');
    assert.equal(writtenCred.token.access_token, 'ya29.fresh-target-b');
    assert.equal(writtenCred.token.refresh_token, '1//refresh-target-b');
    assert.equal(writtenCred.token.token_type, 'Bearer');
    assert.equal(writtenCred.auth_method, 'consumer');
    assert.equal(writtenCred.writer_id.length, 43);
    const updatedStorage = JSON.parse(fs.readFileSync(swAppStorage, 'utf8'));
    assert.equal(updatedStorage['agy.onboarding.lastLoginUsername'], 'target-b@example.com');
    assert.equal(updatedStorage.keepComputerAwake, 'true', '保留 app_storage.json 其他键');
    const rescuedOld = mod.readAgyAccountStore().accounts.find((a) => a.id === localOnlyId);
    assert.equal(rescuedOld?.credential?.refreshToken, '1//refresh-outgoing-old', '被换下的仅本机账号自动抢救保存其 OAuth 凭据，方便随时切回');
    assert.equal(mod.readAgyLoginTimeline().at(-1)?.id, targetBId, '切换后立刻记录登录时间线边界');
    const backupDirs = fs.readdirSync(path.join(dataDir, 'backups', 'antigravity-switch'));
    assert.ok(backupDirs.length >= 1 && fs.existsSync(path.join(dataDir, 'backups', 'antigravity-switch', backupDirs[0], 'keyring.json')), '切换前生成备份');

    // 10c. 已是当前账号时不重复重启
    const sameEvents = [];
    const alreadyRes = await sw.switchAntigravityAccount(targetBId, {
      now: () => tSw + 1000,
      platform: 'win32',
      appDataDir: swAppData,
      readKeyring: () => memKeyring,
      writeKeyring: () => { sameEvents.push('write'); },
      listProcesses: () => [{ pid: 999999, name: 'Antigravity.exe', executablePath: swMockExe, isDesktop: true }],
      stopProcesses: async () => { sameEvents.push('stop'); },
      launchDesktop: () => { sameEvents.push('launch'); },
      fetchLocalEmail: async () => 'target-b@example.com',
      renewAll: async () => 0,
      listStatus: async (at, email) => mod.listAgyAccountStatus(at, email),
      sleep: async () => {},
    });
    assert.equal(alreadyRes.alreadyActive, true);
    assert.equal(alreadyRes.restarted, false);
    assert.deepEqual(sameEvents, [], '已是目标账号时不关不启不重写');

    // 10d. 写入核对失败时完整回滚系统凭据、app_storage.json 与账号库，并拉回原运行中的桌面端
    const keyringBeforeFail = memKeyring;
    let rollbackRelaunched = false;
    let rollbackThrew = false;
    try {
      await sw.switchAntigravityAccount(localOnlyId, {
        now: () => tSw + 2000,
        platform: 'win32',
        appDataDir: swAppData,
        readKeyring: () => memKeyring,
        writeKeyring: (raw) => {
          // 首次写入故意模拟脏写（验证不通过），回滚写回原串则正常保存
          if (raw === keyringBeforeFail) memKeyring = raw;
          else memKeyring = JSON.stringify({ token: { access_token: 'corrupt', refresh_token: 'wrong' }, id_token_email: 'wrong@example.com' });
        },
        listProcesses: () => [{ pid: 999999, name: 'Antigravity.exe', executablePath: swMockExe, isDesktop: true }],
        stopProcesses: async () => {},
        findDesktopExe: () => swMockExe,
        launchDesktop: () => { rollbackRelaunched = true; },
        fetchLocalEmail: async () => 'target-b@example.com',
        renewAll: async () => 0,
        listStatus: async (at, email) => mod.listAgyAccountStatus(at, email),
        sleep: async () => {},
      });
    } catch (err) {
      rollbackThrew = /已恢复原样/.test(err.message);
    }
    assert.equal(rollbackThrew, true);
    assert.equal(memKeyring, keyringBeforeFail, '失败后系统凭据回滚为原值');
    assert.equal(JSON.parse(fs.readFileSync(swAppStorage, 'utf8'))['agy.onboarding.lastLoginUsername'], 'target-b@example.com', '失败后 app_storage.json 保持原值');
    assert.equal(rollbackRelaunched, true, '失败后自动拉回原本运行中的桌面端');

    // 10e. 隔离 mock keyring 文件模式往返
    const mockKeyringPath = path.join(root, 'mock-keyring.json');
    process.env.TOKENPULSE_AGY_KEYRING_FILE = mockKeyringPath;
    try {
      sw.writeAgyKeyringRaw(keyringBeforeFail);
      assert.equal(sw.readAgyKeyringEmail(), 'target-b@example.com');
      sw.deleteAgyKeyringRaw();
      assert.equal(sw.readAgyKeyringEmail(), '');
    } finally {
      delete process.env.TOKENPULSE_AGY_KEYRING_FILE;
    }
    pass('Antigravity one-click account switch: pre-refresh, outgoing rescue, stop/write/verify/relaunch, already-active no-op, and rollback');

    // 11. Antigravity 2.42+ Unified 凭据槽（gemini:antigravity-unified + ~/.gemini/antigravity-unified-session）
    //     包含：旧槽已是目标号但新槽仍留着旧号的脑裂场景不早退、清理 unified 槽与标记、抢救 unified 账号并按 unified 通道回切、失败完整回滚双槽与标记、unified OAuth 客户端提取
    {
      const swGeminiDir = path.join(root, 'gemini-unified');
      const unifiedFlag = sw.agyUnifiedFlagFile(root, swGeminiDir);
      fs.mkdirSync(swGeminiDir, { recursive: true });
      fs.writeFileSync(unifiedFlag, '');

      const tUni = Date.UTC(2026, 11, 18, 8, 0, 0);
      mod.writeAgyAccountStore({ version: 1, accounts: [] });
      const uniAId = mod.rememberAgyAccount({ email: 'unified-a@example.com', label: 'unified-a@example.com' }, false, tUni);
      const legBId = mod.rememberAgyAccount({
        email: 'legacy-b@example.com',
        label: 'legacy-b@example.com',
        credential: { token: 'ya29.legacy-b', refreshToken: '1//refresh-legacy-b', expiresAt: tUni + 3600_000 },
      }, true, tUni);

      // 11a. 脑裂场景：旧槽 gemini:antigravity 已经是 B，但新槽 gemini:antigravity-unified + 标记文件仍是 A（复现 2.42.0 切换无效问题）
      let slotLegacy = JSON.stringify({
        token: { access_token: 'ya29.legacy-b', token_type: 'Bearer', refresh_token: '1//refresh-legacy-b', expiry: new Date(tUni + 3600_000).toISOString(), expires_in: 3599 },
        auth_method: 'consumer',
        id_token_email: 'legacy-b@example.com',
        writer_id: 'legacyWriter1234567890123456789012345678901',
      });
      let slotUnified = JSON.stringify({
        token: { access_token: 'ya29.unified-a', token_type: 'Bearer', refresh_token: '1//refresh-unified-a', expiry: new Date(tUni + 3600_000).toISOString() },
        auth_method: 'consumer',
        unified: true,
        id_token_email: 'unified-a@example.com',
        writer_id: 'unifiedWriter123456789012345678901234567890',
      });
      assert.equal(sw.pickActiveKeyringPayload(slotLegacy, slotUnified, true).payload.id_token_email, 'unified-a@example.com');
      assert.equal(sw.pickActiveKeyringPayload(slotLegacy, slotUnified, true).isUnified, true);
      assert.equal(sw.pickActiveKeyringPayload(slotLegacy, slotUnified, false).payload.id_token_email, 'legacy-b@example.com');
      assert.equal(sw.pickActiveKeyringPayload(slotLegacy, slotUnified, false).isUnified, false);

      const uniEvents = [];
      const toLegRes = await sw.switchAntigravityAccount(legBId, {
        now: () => tUni,
        platform: 'win32',
        geminiDir: swGeminiDir,
        appDataDir: swAppData,
        readKeyring: () => slotLegacy,
        writeKeyring: (raw) => { uniEvents.push('writeLegacy'); slotLegacy = raw; },
        deleteKeyring: () => { uniEvents.push('deleteLegacy'); slotLegacy = null; },
        readUnifiedKeyring: () => slotUnified,
        writeUnifiedKeyring: (raw) => { uniEvents.push('writeUnified'); slotUnified = raw; },
        deleteUnifiedKeyring: () => { uniEvents.push('deleteUnified'); slotUnified = null; },
        listProcesses: () => [],
        fetchLocalEmail: async () => '',
        renewAll: async () => 0,
        listStatus: async (at, email) => mod.listAgyAccountStatus(at, email),
        sleep: async () => {},
      });
      assert.equal(toLegRes.ok, true);
      assert.equal(Boolean(toLegRes.alreadyActive), false, '新槽仍为旧号时绝不能误判 alreadyActive 早退');
      assert.deepEqual(uniEvents, ['writeLegacy', 'deleteUnified']);
      assert.equal(slotUnified, null, '切到传统槽后必须清掉 gemini:antigravity-unified');
      assert.equal(fs.existsSync(unifiedFlag), false, '切到传统槽后必须删除 antigravity-unified-session 标记');
      assert.equal(sw.parseAgyKeyringPayload(slotLegacy)?.id_token_email, 'legacy-b@example.com');
      const rescuedUni = mod.readAgyAccountStore().accounts.find((a) => a.id === uniAId);
      assert.equal(rescuedUni?.credential?.refreshToken, '1//refresh-unified-a', '自动抢救 unified 槽被换下的账号');
      assert.equal(rescuedUni?.credential?.unified, true, '抢救的 unified 账号必须保留 unified=true 标记');

      // 11b. 切回被抢救的 unified 账号：走 unified 刷新、写 unified 槽并建标记、清旧槽；再次切换时才命中 alreadyActive
      const backEvents = [];
      let refreshedWasUnified = false;
      const toUniRes = await sw.switchAntigravityAccount(uniAId, {
        now: () => tUni + 4000_000,
        platform: 'win32',
        geminiDir: swGeminiDir,
        appDataDir: swAppData,
        readKeyring: () => slotLegacy,
        writeKeyring: (raw) => { backEvents.push('writeLegacy'); slotLegacy = raw; },
        deleteKeyring: () => { backEvents.push('deleteLegacy'); slotLegacy = null; },
        readUnifiedKeyring: () => slotUnified,
        writeUnifiedKeyring: (raw) => { backEvents.push('writeUnified'); slotUnified = raw; },
        deleteUnifiedKeyring: () => { backEvents.push('deleteUnified'); slotUnified = null; },
        listProcesses: () => [],
        fetchLocalEmail: async () => '',
        renewAll: async () => 0,
        refreshOne: async (cred) => {
          refreshedWasUnified = Boolean(cred.unified);
          return { ok: true, credential: { ...cred, token: 'ya29.unified-a-fresh', expiresAt: tUni + 7600_000 } };
        },
        listStatus: async (at, email) => mod.listAgyAccountStatus(at, email),
        sleep: async () => {},
      });
      assert.equal(toUniRes.ok, true);
      assert.equal(refreshedWasUnified, true, 'unified 账号续期透传 unified=true');
      assert.deepEqual(backEvents, ['writeUnified', 'deleteLegacy']);
      assert.equal(slotLegacy, null, '切回 unified 后清理旧槽避免脑裂');
      assert.equal(fs.existsSync(unifiedFlag), true, '切回 unified 后重建 antigravity-unified-session 标记');
      const parsedUni = JSON.parse(slotUnified);
      assert.equal(parsedUni.unified, true);
      assert.equal(parsedUni.id_token_email, 'unified-a@example.com');
      assert.equal('expires_in' in parsedUni.token, false, 'unified 负载结构与 Antigravity 2.42 对齐');

      const alreadyUni = await sw.switchAntigravityAccount(uniAId, {
        now: () => tUni + 4001_000,
        platform: 'win32',
        geminiDir: swGeminiDir,
        appDataDir: swAppData,
        readKeyring: () => slotLegacy,
        readUnifiedKeyring: () => slotUnified,
        listProcesses: () => [],
        fetchLocalEmail: async () => 'unified-a@example.com',
        renewAll: async () => 0,
        listStatus: async (at, email) => mod.listAgyAccountStatus(at, email),
        sleep: async () => {},
      });
      assert.equal(alreadyUni.alreadyActive, true, 'unified 槽与标记均对齐时正常早退');

      // 11c. 清理 unified 槽失败时完整回滚双槽、标记文件与 app_storage.json
      const uniBeforeFail = slotUnified;
      let uniRollbackErr = false;
      try {
        await sw.switchAntigravityAccount(legBId, {
          now: () => tUni + 4002_000,
          platform: 'win32',
          geminiDir: swGeminiDir,
          appDataDir: swAppData,
          readKeyring: () => slotLegacy,
          writeKeyring: (raw) => { slotLegacy = raw; },
          deleteKeyring: () => { slotLegacy = null; },
          readUnifiedKeyring: () => slotUnified,
          writeUnifiedKeyring: (raw) => { slotUnified = raw; },
          // 模拟删除 unified 槽未生效，导致写后核验失败触发回滚
          deleteUnifiedKeyring: () => {},
          listProcesses: () => [],
          fetchLocalEmail: async () => 'unified-a@example.com',
          renewAll: async () => 0,
          refreshOne: async (cred) => ({ ok: true, credential: { ...cred, token: 'ya29.legacy-b-fresh', expiresAt: tUni + 8000_000 } }),
          listStatus: async (at, email) => mod.listAgyAccountStatus(at, email),
          sleep: async () => {},
        });
      } catch (err) {
        uniRollbackErr = /已恢复原样/.test(err.message);
      }
      assert.equal(uniRollbackErr, true, 'unified 槽未清干净时核验失败并回滚');
      assert.equal(slotLegacy, null, '回滚后旧槽恢复为 null');
      assert.equal(slotUnified, uniBeforeFail, '回滚后 unified 槽恢复原值');
      assert.equal(fs.existsSync(unifiedFlag), true, '回滚后恢复 antigravity-unified-session 标记');

      // 11d. 从 2.42+ app.asar 语法中区分提取 personal 与 unified OAuth 客户端
      const mock242Asar = path.join(root, 'fake-242-app.asar');
      const idPersonal = `111111111111-personalclient000000000000.${hostTail}`;
      const secPersonal = `${secHead}personalSecret00000000000000`;
      const idUnified = `222222222222-unifiedclient0000000000000.${hostTail}`;
      const secUnified = `${secHead}unifiedSecret000000000000000`;
      fs.writeFileSync(mock242Asar, `
        const SIGN_IN_CLIENTS = [
          { clientId: "${idPersonal}", clientSecret: "${secPersonal}", scopeSets: [[...LS_GOOGLE_SCOPES, "https://www.googleapis.com/auth/aicode"]] },
          { clientId: "${idUnified}", clientSecret: "${secUnified}", scopeSets: [LS_GOOGLE_SCOPES, LS_UNIFIED_SCOPES] },
        ];
      `);
      assert.equal(mod.extractPersonalClientIdFromFile(mock242Asar), idPersonal);
      assert.equal(mod.extractUnifiedClientIdFromFile(mock242Asar), idUnified);
      const extPersonal = mod.extractAgyOAuthClientFromFile(mock242Asar, idPersonal, 'personal');
      const extUnified = mod.extractAgyOAuthClientFromFile(mock242Asar, idUnified, 'unified');
      assert.equal(extPersonal?.clientId, idPersonal);
      assert.equal(extPersonal?.clientSecret, secPersonal);
      assert.equal(extUnified?.clientId, idUnified);
      assert.equal(extUnified?.clientSecret, secUnified);
    }
    pass('Antigravity 2.42+ unified keyring slot: split-brain recovery, flag sync, unified rescue/refresh, dual-slot rollback, and unified client extraction');

    // 12. Antigravity 2.42+ Unified Google Login（flexible-api）、子 scope 续期回退与未过期旧凭据自动升级收存
    {
      // 12a. 版本特征探测：仅含旧版 business 客户端但无 LS_UNIFIED_SCOPES / flexible-api 时不启用 Unified；2.42+ 自动启用
      const mock235Asar = path.join(root, 'fake-235-app.asar');
      const idPersonalOld = `111111111111-personalold000000000000000.${hostTail}`;
      const secPersonalOld = `${secHead}personalOldSec00000000000000`;
      const idBizOld = `222222222222-businessold000000000000000.${hostTail}`;
      const secBizOld = `${secHead}businessOldSec00000000000000`;
      fs.writeFileSync(mock235Asar, `
        const SIGN_IN_CLIENTS = [
          { clientId: "${idPersonalOld}", clientSecret: "${secPersonalOld}", scopeSets: [[...LS_GOOGLE_SCOPES, "https://www.googleapis.com/auth/aicode"]] },
          { clientId: "${idBizOld}", clientSecret: "${secBizOld}", scopeSets: [LS_GOOGLE_SCOPES] },
        ];
      `);
      const mock242Asar = path.join(root, 'fake-242-app.asar');
      assert.equal(mod.fileSupportsAntigravityUnifiedLogin(mock235Asar), false, 'pre-2.42 无 flexible-api 时不得误启用 Unified');
      assert.equal(mod.fileSupportsAntigravityUnifiedLogin(mock242Asar), true, '2.42+ 含 LS_UNIFIED_SCOPES 时识别支持 Unified');

      const prevBinEnv = process.env.TOKENPULSE_AGY_OAUTH_BINARY;
      try {
        process.env.TOKENPULSE_AGY_OAUTH_BINARY = mock235Asar;
        assert.equal(mod.supportsAntigravityUnifiedLogin(), false, '指向 pre-2.42 二进制时不误落回本机 2.42+');
        process.env.TOKENPULSE_AGY_OAUTH_BINARY = mock242Asar;
        assert.equal(mod.supportsAntigravityUnifiedLogin(), true, '指向 2.42+ 二进制时自动启用 Unified');
      } finally {
        if (prevBinEnv === undefined) delete process.env.TOKENPULSE_AGY_OAUTH_BINARY;
        else process.env.TOKENPULSE_AGY_OAUTH_BINARY = prevBinEnv;
        mod.clearCachedAgyOAuthClient();
      }

      // 12b. Unified 浏览器登录：请求 flexible-api scope，换取令牌后通过 openid/userinfo 子 scope 拿到邮箱，并以 unified=true 入库
      const fakeJwt = (payload) =>
        `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
      const unifiedMockClient = {
        clientId: `222222222222-unifiedlogin0000000000000.${hostTail}`,
        clientSecret: `${secHead}unifiedLoginSec0000000000000`,
      };
      const uniSecretAccess = 'ya29.mock_unified_flex_access';
      const uniSecretRefresh = '1//mock_unified_flex_refresh';
      const uniSecretCode = '4/0mock_unified_auth_code';
      let capturedUnifiedUrl = null;
      const unifiedPostCalls = [];
      const uniLoginRes = await mod.loginAntigravityOAuth(undefined, {
        oauthClient: unifiedMockClient,
        unifiedLogin: true,
        openExternal: async (url) => {
          capturedUnifiedUrl = new URL(url);
          assert.equal(capturedUnifiedUrl.searchParams.get('client_id'), unifiedMockClient.clientId);
          assert.equal(capturedUnifiedUrl.searchParams.get('scope'), 'https://www.googleapis.com/auth/flexible-api');
          assert.equal(capturedUnifiedUrl.searchParams.get('code_challenge_method'), 'S256');
          const redirectUri = capturedUnifiedUrl.searchParams.get('redirect_uri');
          const state = capturedUnifiedUrl.searchParams.get('state');
          const cb = await httpGet(`${redirectUri}?code=${encodeURIComponent(uniSecretCode)}&state=${encodeURIComponent(state)}`);
          assert.equal(cb.status, 200);
        },
        postForm: async (_url, body) => {
          const params = new URLSearchParams(body);
          unifiedPostCalls.push({ grant: params.get('grant_type'), scope: params.get('scope') || '' });
          if (params.get('grant_type') === 'authorization_code') {
            assert.equal(params.get('code'), uniSecretCode);
            assert.equal(params.get('client_id'), unifiedMockClient.clientId);
            // flexible-api 初次换取不含 id_token
            return {
              status: 200,
              json: {
                access_token: uniSecretAccess,
                refresh_token: uniSecretRefresh,
                expires_in: 3599,
                scope: 'https://www.googleapis.com/auth/flexible-api',
              },
            };
          }
          if (params.get('grant_type') === 'refresh_token') {
            assert.equal(params.get('refresh_token'), uniSecretRefresh);
            assert.equal(params.get('scope'), mod.AGY_UNIFIED_IDENTITY_SCOPES.join(' '));
            return {
              status: 200,
              json: {
                access_token: 'ya29.mock_unified_identity_access',
                id_token: fakeJwt({ email: 'workspace-user@corp.example', sub: 'sub-corp-1', name: 'Corp User' }),
                expires_in: 3599,
              },
            };
          }
          throw new Error(`unexpected grant_type: ${params.get('grant_type')}`);
        },
      });
      assert.equal(uniLoginRes.ok, true, 'Unified Google Login 应成功入库');
      assert.deepEqual(unifiedPostCalls, [
        { grant: 'authorization_code', scope: '' },
        { grant: 'refresh_token', scope: mod.AGY_UNIFIED_IDENTITY_SCOPES.join(' ') },
      ]);
      const savedCorp = mod.readAgyAccountStore().accounts.find((a) => a.email === 'workspace-user@corp.example');
      assert.ok(savedCorp, '应通过身份子 scope 正确识别邮箱并保存账号');
      assert.equal(savedCorp.credential?.unified, true, 'Unified 登录保存的凭据必须带 unified=true');
      assert.equal(savedCorp.credential?.refreshToken, uniSecretRefresh);
      const uniLogContent = fs.readFileSync(loginLogFile(), 'utf8');
      assert.ok(!uniLogContent.includes(uniSecretAccess) && !uniLogContent.includes(uniSecretRefresh) && !uniLogContent.includes(uniSecretCode), 'Unified 登录日志不得泄露令牌或授权码');

      // 12c. Unified 续期：遇到 aicode 被组织策略拒收（admin_policy_enforced）时自动降级到 business scopes 成功；invalid_grant 立即终止判永久失效
      const tUniRef = Date.UTC(2026, 11, 18, 12, 0, 0);
      const seenRefreshScopes = [];
      const bizFallbackRes = await mod.refreshAgyCredential(
        { token: 'ya29.old', refreshToken: uniSecretRefresh, unified: true },
        tUniRef,
        {
          oauthClient: unifiedMockClient,
          postForm: async (_url, body) => {
            const scope = new URLSearchParams(body).get('scope') || '';
            seenRefreshScopes.push(scope);
            if (scope.includes('/auth/aicode')) {
              return { status: 400, json: { error: 'admin_policy_enforced', error_description: 'aicode disabled by org' } };
            }
            return { status: 200, json: { access_token: 'ya29.biz_downscoped_ok', expires_in: 3600 } };
          },
        },
      );
      assert.equal(bizFallbackRes.ok, true, '组织账号拒收 aicode scope 时应自动回退到 business scopes 续期成功');
      assert.equal(bizFallbackRes.credential.token, 'ya29.biz_downscoped_ok');
      assert.equal(bizFallbackRes.credential.unified, true);
      assert.deepEqual(seenRefreshScopes, [mod.AGY_OAUTH_SCOPES.join(' '), mod.AGY_BUSINESS_OAUTH_SCOPES.join(' ')]);

      let revokeCalls = 0;
      const revokeRes = await mod.refreshAgyCredential(
        { token: 'ya29.old', refreshToken: uniSecretRefresh, unified: true },
        tUniRef,
        {
          oauthClient: unifiedMockClient,
          postForm: async () => {
            revokeCalls += 1;
            return { status: 400, json: { error: 'invalid_grant' } };
          },
        },
      );
      assert.equal(revokeRes.ok, false);
      assert.equal(revokeRes.permanent, true);
      assert.equal(revokeCalls, 1, 'invalid_grant 必须首次即终止，不得做无意义的 scope 重试');

      // 12d. 换号自动收存升级：账号库已有未过期的旧版非 Unified 凭据，而本机活跃槽已是 Unified（含 auth_method=gcp）时必须自动升级并保留 authMethod
      const swGeminiUp = path.join(root, 'gemini-upgrade');
      const upFlag = sw.agyUnifiedFlagFile(root, swGeminiUp);
      fs.mkdirSync(swGeminiUp, { recursive: true });
      fs.writeFileSync(upFlag, '');
      const upAppData = path.join(root, 'appdata-upgrade');
      const upAppStorage = path.join(upAppData, 'Antigravity', 'app_storage.json');
      fs.mkdirSync(path.dirname(upAppStorage), { recursive: true });
      fs.writeFileSync(upAppStorage, JSON.stringify({ 'agy.onboarding.lastLoginUsername': 'upgrade-me@corp.example', 'agy.onboarding.lastLoginIsGcpTos': 'true' }));

      mod.writeAgyAccountStore({ version: 1, accounts: [] });
      const upId = mod.rememberAgyAccount({
        email: 'upgrade-me@corp.example',
        label: 'upgrade-me@corp.example',
        // 未过期的旧版传统凭据（unified 未设置）
        credential: { token: 'ya29.old-legacy', refreshToken: '1//old-legacy-rt', expiresAt: tUniRef + 3600_000 },
      }, true, tUniRef);
      const otherId = mod.rememberAgyAccount({
        email: 'other-personal@example.com',
        label: 'other-personal@example.com',
        credential: { token: 'ya29.other-uni', refreshToken: '1//other-uni-rt', expiresAt: tUniRef + 3600_000, unified: true },
      }, true, tUniRef);

      let upSlotLegacy = null;
      let upSlotUnified = JSON.stringify({
        token: { access_token: 'ya29.live-gcp-uni', token_type: 'Bearer', refresh_token: '1//live-gcp-uni-rt', expiry: new Date(tUniRef + 3600_000).toISOString() },
        auth_method: 'gcp',
        unified: true,
        id_token_email: 'upgrade-me@corp.example',
        writer_id: 'liveGcpWriter12345678901234567890123456789',
      });

      await sw.switchAntigravityAccount(otherId, {
        now: () => tUniRef,
        platform: 'win32',
        geminiDir: swGeminiUp,
        appDataDir: upAppData,
        readKeyring: () => upSlotLegacy,
        writeKeyring: (raw) => { upSlotLegacy = raw; },
        deleteKeyring: () => { upSlotLegacy = null; },
        readUnifiedKeyring: () => upSlotUnified,
        writeUnifiedKeyring: (raw) => { upSlotUnified = raw; },
        deleteUnifiedKeyring: () => { upSlotUnified = null; },
        listProcesses: () => [],
        fetchLocalEmail: async () => 'upgrade-me@corp.example',
        renewAll: async () => 0,
        listStatus: async (at, email) => mod.listAgyAccountStatus(at, email),
        sleep: async () => {},
      });

      const upgraded = mod.readAgyAccountStore().accounts.find((a) => a.id === upId);
      assert.equal(upgraded?.credential?.unified, true, '未过期的旧版凭据换下时应自动升级为 unified=true');
      assert.equal(upgraded?.credential?.refreshToken, '1//live-gcp-uni-rt', '升级收存应采用本机活跃槽的 Unified refreshToken');
      assert.equal(upgraded?.credential?.authMethod, 'gcp', '升级收存应保留 auth_method=gcp');
      assert.equal(JSON.parse(fs.readFileSync(upAppStorage, 'utf8'))['agy.onboarding.lastLoginIsGcpTos'], 'false', '切到个人号时 lastLoginIsGcpTos 置 false');

      // 再切回升级后的 GCP Unified 账号：写回 auth_method=gcp 且 lastLoginIsGcpTos=true
      await sw.switchAntigravityAccount(upId, {
        now: () => tUniRef + 1000,
        platform: 'win32',
        geminiDir: swGeminiUp,
        appDataDir: upAppData,
        readKeyring: () => upSlotLegacy,
        writeKeyring: (raw) => { upSlotLegacy = raw; },
        deleteKeyring: () => { upSlotLegacy = null; },
        readUnifiedKeyring: () => upSlotUnified,
        writeUnifiedKeyring: (raw) => { upSlotUnified = raw; },
        deleteUnifiedKeyring: () => { upSlotUnified = null; },
        listProcesses: () => [],
        fetchLocalEmail: async () => 'other-personal@example.com',
        renewAll: async () => 0,
        listStatus: async (at, email) => mod.listAgyAccountStatus(at, email),
        sleep: async () => {},
      });
      const writtenGcp = JSON.parse(upSlotUnified);
      assert.equal(writtenGcp.unified, true);
      assert.equal(writtenGcp.auth_method, 'gcp', '切回 GCP Unified 账号必须写回 auth_method=gcp');
      assert.equal(writtenGcp.id_token_email, 'upgrade-me@corp.example');
      assert.equal(JSON.parse(fs.readFileSync(upAppStorage, 'utf8'))['agy.onboarding.lastLoginIsGcpTos'], 'true', '切回 GCP 账号时 lastLoginIsGcpTos 置 true');
    }
    pass('Antigravity 2.42+ Unified Google Login, business scope fallback, and unexpired legacy-to-unified rescue upgrade');

    // 13. OAuth 客户端提取缓存复用与 app.asar 优先（避免重复扫描 ~250 MB language_server）
    {
      const rawFs = require('../build/core/raw-fs').getRawFs();
      const bigDir = path.join(root, 'oauth-priority');
      const binDir = path.join(bigDir, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      const idP = `333333333333-fastpersonal000000000000.${hostTail}`;
      const secP = `${secHead}fastPersonalSec0000000000000`;
      const idU = `444444444444-fastunified0000000000000.${hostTail}`;
      const secU = `${secHead}fastUnifiedSec00000000000000`;
      const asarFile = path.join(bigDir, 'app.asar');
      const lsFile = path.join(binDir, 'language_server.exe');
      fs.writeFileSync(asarFile, `
        const SIGN_IN_CLIENTS = [
          { clientId: "${idP}", clientSecret: "${secP}", scopeSets: [[...LS_GOOGLE_SCOPES, "https://www.googleapis.com/auth/aicode"]] },
          { clientId: "${idU}", clientSecret: "${secU}", scopeSets: [LS_GOOGLE_SCOPES, LS_UNIFIED_SCOPES] },
        ];
      `);
      fs.writeFileSync(lsFile, 'dummy-binary-must-not-be-scanned');

      const opened = [];
      const realOpen = rawFs.openSync;
      rawFs.openSync = (p, ...args) => { opened.push(String(p)); return realOpen(p, ...args); };
      const prevEnv = process.env.TOKENPULSE_AGY_OAUTH_BINARY;
      try {
        mod.clearCachedAgyOAuthClient();
        process.env.TOKENPULSE_AGY_OAUTH_BINARY = lsFile;
        const pClient = mod.resolveAntigravityOAuthClient();
        const uClient = mod.resolveAntigravityUnifiedOAuthClient();
        assert.equal(pClient?.clientId, idP);
        assert.equal(uClient?.clientId, idU);
        assert.equal(opened.some((p) => p === lsFile), false, 'app.asar 已含完整客户端配置时不得读取 language_server');
        assert.equal(opened.filter((p) => p === asarFile).length, 1, 'personal + unified 提取应复用单次文件扫描缓存');
      } finally {
        rawFs.openSync = realOpen;
        if (prevEnv === undefined) delete process.env.TOKENPULSE_AGY_OAUTH_BINARY;
        else process.env.TOKENPULSE_AGY_OAUTH_BINARY = prevEnv;
        mod.clearCachedAgyOAuthClient();
      }
    }
    pass('Antigravity OAuth client extraction prioritizes app.asar and reuses single-pass scan cache');

    console.log(`\n${checks}/13 antigravity multi-account checks passed`);
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    if (hubServer) await new Promise((r) => hubServer.close(() => r()));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }
})();
