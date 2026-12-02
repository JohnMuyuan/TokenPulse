/** Request timing joins: synthetic logs and loopback upstreams only. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-request-timing-'));
const home = path.join(root, 'home');
process.env.HOME = process.env.USERPROFILE = process.env.AGENT_SWITCH_HOME = home;
process.env.TOKENPULSE_DATA_DIR = path.join(root, 'data');
process.env.TOKENPULSE_ANTIGRAVITY_DIR = path.join(root, 'agy');
process.env.TOKENPULSE_DSH_HOME = path.join(root, 'dsh');
process.env.PI_CODING_AGENT_DIR = path.join(root, 'pi');
for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GROK_HOME']) delete process.env[key];
process.env.NO_PROXY = '127.0.0.1,localhost';
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(process.env.TOKENPULSE_DATA_DIR, { recursive: true });
const { startAgentProxy } = require('../build/core/agent-proxy.js');
const ledger = require('../build/core/route-ledger.js');
const requests = require('../build/core/request-log.js');
const frame = data => 'data: ' + JSON.stringify(data) + '\n\n';
const checks = [];
const check = (name, fn) => checks.push([name, fn]);
function usageRow(id, at = Date.now(), extra = {}) {
  return { kind: 'codex', id, responseId: id, at, file: path.join(home, '.codex', 'sessions', id + '.jsonl'), model: 'gpt-6-astra', requested: 'gpt-6-astra', input: 100, output: 120, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, calls: 1, ...extra };
}
function query(id) {
  return requests.queryRequests({ from: '2020-01-01', to: '2099-12-31', source: 'all', status: 'all', search: '', sort: 'time', page: 0, pageSize: 100, all: true, skipSessionMeta: true }).rows.find(row => row.responseId === id);
}
async function fixture({ stream, upstreamProtocol = 'openai-chat', model = 'gpt-6-sol' }, work) {
  const logs = [], timers = new Set();
  const rawId = 'resp_synthetic_' + Math.random().toString(36).slice(2);
  const modelPart = model ? { model } : {};
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' });
      if (!stream) { res.end(JSON.stringify({ id: rawId, ...modelPart, choices: [{ message: { content: 'synthetic reply' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 120 } })); return; }
      const first = upstreamProtocol === 'openai-chat'
        ? { id: rawId, ...modelPart, choices: [{ delta: { content: 'synthetic reply' } }] }
        : { type: 'response.output_text.delta', response_id: rawId, delta: 'synthetic reply' };
      if (upstreamProtocol === 'openai-responses') res.write(frame({ type: 'response.created', response: { id: rawId, ...modelPart } }));
      res.write(frame(first));
      const timer = setTimeout(() => {
        timers.delete(timer);
        const last = upstreamProtocol === 'openai-chat'
          ? { id: rawId, ...modelPart, choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 120 } }
          : { type: 'response.completed', response: { id: rawId, ...modelPart, usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 120 } } };
        res.end(frame(last));
      }, 250);
      timers.add(timer);
      res.once('close', () => { clearTimeout(timer); timers.delete(timer); });
    });
  });
  let proxy;
  try {
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    proxy = startAgentProxy({ host: '127.0.0.1', port: 0, targets: () => [{ id: 'qa', name: 'synthetic-provider', baseUrl: 'http://127.0.0.1:' + upstream.address().port, upstream: upstreamProtocol, apiKey: 'synthetic-key', model: 'gpt-6-astra' }], open: () => false, fail: () => {}, succeed: () => {}, log: row => { logs.push(row); ledger.appendRouteLog(row); } });
    const port = await proxy.listen();
    const body = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/codex/v1/responses', method: 'POST', headers: { 'content-type': 'application/json' } }, res => {
        let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; }); res.on('end', () => resolve(text)); res.on('error', reject);
      });
      req.setTimeout(2000, () => req.destroy(new Error('timing fixture timed out')));
      req.on('error', reject);
      req.end(JSON.stringify({ model: 'gpt-6-astra', input: 'synthetic input', stream }));
    });
    await new Promise(resolve => setImmediate(resolve));
    const response = stream ? body.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))).find(event => event.type === 'response.completed').response : JSON.parse(body);
    await work({ response, logs, rawId, proxy });
  } finally {
    for (const timer of timers) clearTimeout(timer);
    if (proxy) await proxy.close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  }
}
for (const stream of [true, false]) {
  check('converted ' + (stream ? 'SSE' : 'JSON') + ' timing joins to usage by the client response ID', async () => {
    await fixture({ stream }, ({ response, logs, rawId }) => {
      assert.equal(logs.length, 1);
      assert.notEqual(response.id, rawId);
      assert.equal(logs[0].responseId, response.id, 'log must use the response ID received by Codex');
      assert.equal(logs[0].returnedModel, 'gpt-6-sol', 'model verification must use the raw upstream model, not the converted label');
      assert(Number.isFinite(logs[0].firstByteMs), 'converted JSON replies need timing too');
      requests.appendRequests([usageRow(response.id, logs[0].at)]);
      const row = query(response.id);
      assert(row?.timing);
      assert.equal(row.timing.ms, logs[0].ms);
      assert.equal(row.status, 'mismatch');
      if (stream) {
        assert(Number.isFinite(row.timing.firstTokenMs));
        assert(row.timing.tokensPerSec > 0);
      }
    });
  });
}
for (const upstreamProtocol of ['openai-chat', 'openai-responses']) {
  check(upstreamProtocol + ' replies without a model still expose measured timing', async () => {
    await fixture({ stream: true, upstreamProtocol, model: null }, ({ response, logs }) => {
      assert.equal(logs[0].responseId, response.id);
      assert.equal(logs[0].returnedModel, undefined);
      requests.appendRequests([usageRow(response.id, logs[0].at)]);
      const row = query(response.id);
      assert(row?.timing, 'timing must not depend on returnedModel');
      assert(row.timing.tokensPerSec > 0);
      assert.equal(row.returned, undefined, 'unknown upstream model must stay unknown');
      assert.notEqual(row.status, 'match');
    });
  });
}
check('existing timing-only route logs can enrich historical requests on query', () => {
  const id = 'resp_synthetic_timing_history', at = Date.now();
  ledger.appendRouteLog({ at, app: 'codex', responseId: id, status: 200, ms: 4000, firstTokenMs: 750, tokensPerSec: 60, provider: 'synthetic-provider' });
  requests.appendRequests([usageRow(id, at)]);
  const row = query(id);
  assert.equal(row?.timing?.firstTokenMs, 750);
  assert.equal(row.timing.ms, 4000);
  assert.equal(row.timing.tokensPerSec, 60);
  assert.equal(row.returned, undefined);
});
check('model-only route metadata must not suppress a valid duration estimate', () => {
  const id = 'resp_synthetic_no_measured_timing', at = Date.now();
  ledger.appendRouteLog({ at, app: 'codex', responseId: id, returnedModel: 'gpt-6-astra', status: 200, provider: 'synthetic-provider' });
  requests.appendRequests([usageRow(id, at, { estimate: { ms: 3000, tokensPerSec: 40 } })]);
  const row = query(id);
  assert.equal(row.timing, undefined);
  assert.deepEqual(row.estimate, { ms: 3000, tokensPerSec: 40 });
});
check('direct requests keep estimates without inventing measured first-token latency', () => {
  const id = 'resp_synthetic_direct', at = Date.now();
  requests.appendRequests([usageRow(id, at, { estimate: { ms: 3000, tokensPerSec: 40 } })]);
  const row = query(id);
  assert.equal(row.timing, undefined);
  assert.deepEqual(row.estimate, { ms: 3000, tokensPerSec: 40 });
});
(async () => {
  let failed = 0;
  try {
    for (const [name, fn] of checks) { try { await fn(); console.log('PASS ' + name); } catch (e) { failed++; console.error('FAIL ' + name + ': ' + e.message); } }
  } finally {
    assert(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log((checks.length - failed) + '/' + checks.length + ' request timing checks passed');
  process.exitCode = failed ? 1 : 0;
})().catch(e => { console.error(e); process.exitCode = 1; });
