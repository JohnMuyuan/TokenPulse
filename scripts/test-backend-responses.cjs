/** Backend response regressions: synthetic fixtures and loopback servers only. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-backend-responses-'));
process.env.TOKENPULSE_DATA_DIR = path.join(root, 'data');
process.env.HOME = process.env.USERPROFILE = process.env.AGENT_SWITCH_HOME = path.join(root, 'home');
for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) delete process.env[key];
process.env.NO_PROXY = '127.0.0.1,localhost';
const { convertRequest, convertJsonResponse, StreamBridge, hasResponseError } = require('../build/core/agent-convert.js');
const { startAgentProxy } = require('../build/core/agent-proxy.js');
const tests = [];
const check = (name, run) => tests.push([name, run]);
const frame = data => 'data: ' + JSON.stringify(data) + '\n\n';
const events = text => text.split('\n').filter(line => line.startsWith('data: ') && line !== 'data: [DONE]').map(line => JSON.parse(line.slice(6)));
const chatReply = { choices: [{ message: { content: 'synthetic reply' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } };
check('separate converted JSON responses have unique IDs', () => {
  for (const client of ['anthropic', 'openai-chat', 'openai-responses']) {
    const a = convertJsonResponse(client, 'openai-chat', chatReply, 'test-model');
    const b = convertJsonResponse(client, 'openai-chat', chatReply, 'test-model');
    assert.notEqual(a.id, b.id, client + ' response IDs must not collapse independent requests');
  }
});
check('SSE response IDs are stable within a stream and unique between streams', () => {
  const run = () => {
    const bridge = new StreamBridge('anthropic', 'openai-chat', 'test-model');
    return events(bridge.push(frame({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'first' } })) +
      bridge.push(frame({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'second' } })) + bridge.end()).map(row => row.id);
  };
  const a = run(), b = run();
  assert.equal(new Set(a).size, 1);
  assert.notEqual(a[0], b[0]);
});
check('Responses incomplete JSON stays truncated when converted to Chat or Anthropic', () => {
  const payload = { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [{ type: 'message', content: [{ type: 'output_text', text: 'partial' }] }] };
  assert.equal(convertJsonResponse('openai-chat', 'openai-responses', payload, 'm').choices[0].finish_reason, 'length');
  assert.equal(convertJsonResponse('anthropic', 'openai-responses', payload, 'm').stop_reason, 'max_tokens');
});
check('Chat length limit converts to Responses incomplete JSON and SSE', () => {
  const truncated = { choices: [{ message: { content: 'partial' }, finish_reason: 'length' }] };
  const json = convertJsonResponse('openai-responses', 'openai-chat', truncated, 'm');
  assert.equal(json.status, 'incomplete');
  assert.equal(json.incomplete_details.reason, 'max_output_tokens');
  const bridge = new StreamBridge('openai-chat', 'openai-responses', 'm');
  const out = bridge.push(frame({ choices: [{ delta: { content: 'partial' }, finish_reason: 'length' }] })) + bridge.end();
  assert(!out.includes('response.completed'));
  assert.equal(events(out).at(-1).type, 'response.incomplete');
});
check('truncated tool arguments do not override the length-limit stop reason', () => {
  const payload = { choices: [{ message: { tool_calls: [{ id: 'call_partial', function: { name: 'search', arguments: '{"q":' } }] }, finish_reason: 'length' }] };
  assert.equal(convertJsonResponse('anthropic', 'openai-chat', payload, 'm').stop_reason, 'max_tokens');
  assert.equal(convertJsonResponse('openai-chat', 'openai-chat', payload, 'm').choices[0].finish_reason, 'length');
});
function parallelTools(client) {
  const bridge = new StreamBridge('openai-chat', client, 'm');
  let out = bridge.push(frame({ choices: [{ delta: { tool_calls: [
    { index: 0, id: 'call_a', function: { name: 'first', arguments: '' } },
    { index: 1, id: 'call_b', function: { name: 'second', arguments: '' } }
  ] } }] }));
  for (const [index, args] of [[0, '{"a":'], [1, '{"b":'], [0, '1}'], [1, '2}']]) {
    out += bridge.push(frame({ choices: [{ delta: { tool_calls: [{ index, function: { arguments: args } }] } }] }));
  }
  out += bridge.push(frame({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })) + bridge.end();
  return events(out);
}
check('interleaved Chat tool arguments reach the correct Anthropic content blocks', () => {
  const blocks = new Map();
  for (const e of parallelTools('anthropic')) {
    if (e.type === 'content_block_start') blocks.set(e.index, { id: e.content_block.id, args: '', closed: false });
    if (e.type === 'content_block_delta' && e.delta.type === 'input_json_delta') {
      const block = blocks.get(e.index);
      assert(block && !block.closed, 'arguments must reference an open content block');
      block.args += e.delta.partial_json;
    }
    if (e.type === 'content_block_stop') blocks.get(e.index).closed = true;
  }
  assert.deepEqual([...blocks.values()].map(b => [b.id, b.args]), [['call_a', '{"a":1}'], ['call_b', '{"b":2}']]);
});
check('Responses tool argument deltas include the corresponding item identity', () => {
  const items = new Map();
  for (const e of parallelTools('openai-responses')) {
    if (e.type === 'response.output_item.added') {
      assert.equal(typeof e.output_index, 'number');
      assert.equal(typeof e.item.id, 'string');
      items.set(e.output_index, { id: e.item.id, args: '' });
    }
    if (e.type === 'response.function_call_arguments.delta') {
      assert.equal(e.item_id, items.get(e.output_index)?.id);
      items.get(e.output_index).args += e.delta;
    }
  }
  assert.deepEqual([...items.values()].map(i => i.args), ['{"a":1}', '{"b":2}']);
});
async function exchange(upstreamProtocol, body, contentType, work, mode = "converted", keepOpen = false) {
  let onUpstreamClosed;
  const upstreamClosed = new Promise(resolve => { onUpstreamClosed = resolve; });
  const upstream = http.createServer((req, res) => {
    req.resume(); res.once('close', onUpstreamClosed);
    res.writeHead(200, { 'content-type': contentType });
    if (keepOpen) res.write(body); else res.end(body);
  });
  let proxy;
  const logs = [], successes = [], failures = [];
  try {
    await new Promise(r => upstream.listen(0, '127.0.0.1', r));
    proxy = startAgentProxy({ host: '127.0.0.1', port: 0,
      targets: () => [{ id: 'qa', name: 'qa', upstream: upstreamProtocol, apiKey: 'synthetic-key', model: 'test-model', baseUrl: 'http://127.0.0.1:' + upstream.address().port }],
      open: () => false, log: e => logs.push(e), succeed: id => successes.push(id), fail: id => failures.push(id),
      pass: () => 'http://127.0.0.1:' + upstream.address().port });
    const port = await proxy.listen();
    const native = upstreamProtocol === 'anthropic' ? '/claude/v1/messages' : upstreamProtocol === 'openai-chat' ? '/deepseek/v1/chat/completions' : '/codex/v1/responses';
    const clientPath = mode === 'pass' ? '/pass' + native : mode === 'native' ? native : upstreamProtocol === 'anthropic' ? '/codex/v1/responses' : '/claude/v1/messages';
    const got = await new Promise((resolve, reject) => {
      let timer;
      const req = http.request({ host: '127.0.0.1', port, path: clientPath, method: 'POST', headers: { 'content-type': 'application/json' } }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; });
        res.on('error', e => { clearTimeout(timer); reject(e); });
        res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode, body: text }); });
      });
      timer = setTimeout(() => req.destroy(new Error('request timed out')), 2000);
      req.on('error', e => { clearTimeout(timer); reject(e); });
      req.end(JSON.stringify({ model: 'm', stream: contentType.includes('event-stream'), input: 'synthetic input', messages: [{ role: 'user', content: 'synthetic input' }] }));
    });
    await new Promise(r => setImmediate(r));
    await work({ got, logs, successes, failures, proxy, upstreamClosed });
  } finally {
    if (proxy) await proxy.close();
    upstream.closeAllConnections();
    await new Promise(r => upstream.close(r));
  }
}
for (const upstream of ['openai-chat', 'openai-responses', 'anthropic']) {
  check(upstream + ' in-stream error stays a failure instead of successful empty output', async () => {
    const error = { message: 'synthetic-private-error', type: 'overloaded_error', code: 'server_error' };
    const payload = upstream === 'openai-responses' ? { type: 'response.failed', response: { status: 'failed', error } } : { type: 'error', error };
    await exchange(upstream, frame(payload), 'text/event-stream', ({ got, logs, successes, failures, proxy }) => {
      assert.match(got.body, /synthetic-private-error/);
      assert(!/message_stop|response.completed|\[DONE\]/.test(got.body), 'failed streams must not emit success endings');
      assert.equal(successes.length, 0);
      assert.equal(failures.length, 1);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].status, 502);
      assert(!JSON.stringify(logs).includes('synthetic-private-error'), 'upstream error text must not enter persistent logs');
      assert.equal(proxy.stats().active, 0);
    });
  });
}
check('HTTP 200 JSON error envelopes cannot become successful converted replies', async () => {
  await exchange('openai-chat', JSON.stringify({ error: { message: 'synthetic-private-error' } }), 'application/json', ({ got, successes, logs }) => {
    assert.equal(got.status, 502);
    assert.equal(successes.length, 0);
    assert.equal(logs[0].status, 502);
  });
});

for (const mode of ['native', 'pass']) {
  for (const protocol of mode === 'pass' ? ['anthropic', 'openai-responses'] : ['anthropic', 'openai-chat', 'openai-responses']) {
    check(mode + ' ' + protocol + ' error envelopes must not increment success statistics', async () => {
      const error = { message: 'synthetic-private-error' };
      const payload = protocol === 'openai-responses' ? { type: 'response.failed', response: { status: 'failed', error } } : { type: 'error', error };
      const body = frame(payload);
      await exchange(protocol, body, 'text/event-stream', ({ got, logs, proxy }) => {
        assert.equal(got.body, body, 'native relay must preserve the upstream wire response');
        assert.equal(proxy.stats().ok, 0);
        assert.equal(logs.length, 1);
        assert(logs[0].error);
        assert(!JSON.stringify(logs).includes('synthetic-private-error'));
      }, mode);
    });
  }
}
check('converted errors after partial output, including a trailing frame, never emit success', async () => {
  const partial = frame({ choices: [{ delta: { content: 'partial text' } }] });
  const error = frame({ error: { message: 'synthetic-private-error' } }).trimEnd();
  await exchange('openai-chat', partial + error, 'text/event-stream', ({ got, logs, successes }) => {
    assert.match(got.body, /partial text/);
    assert.match(got.body, /synthetic-private-error/);
    assert(!got.body.includes('message_stop'));
    assert.equal(successes.length, 0);
    assert.equal(logs[0].status, 502);
  });
});
check('converted SSE errors release an upstream that never finishes its stream', async () => {
  await exchange('openai-chat', frame({ error: { message: 'synthetic-private-error' } }), 'text/event-stream', async ({ got, logs, proxy, upstreamClosed }) => {
    assert.match(got.body, /synthetic-private-error/);
    assert.equal(logs[0].status, 502);
    assert.equal(proxy.stats().active, 0);
    let timer;
    try {
      assert(await Promise.race([upstreamClosed.then(() => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), 1000); })]), 'upstream connection must close before test teardown');
    } finally { clearTimeout(timer); }
  }, 'converted', true);
});
check('error detection ignores quoted errors and incomplete samples', () => {
  assert.equal(hasResponseError(frame({ choices: [{ delta: { content: 'event: error\\n {"error":{"message":"example"}}' } }] })), false);
  assert.equal(hasResponseError('data: {"error":'), false);
  assert.equal(hasResponseError('event: error\n' + frame({ message: 'synthetic failure' })), true);
});
check('Responses text and tools share consistent indexes, IDs, and terminal output', () => {
  const bridge = new StreamBridge('openai-chat', 'openai-responses', 'm');
  let out = bridge.push(frame({ choices: [{ delta: { content: 'hello' } }] }));
  out += bridge.push(frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'search', arguments: '{"q":1}' } }] }, finish_reason: 'tool_calls' }] }));
  out += bridge.end();
  const all = events(out), created = all.find(e => e.type === 'response.created');
  const terminal = all.at(-1);
  assert.equal(terminal.type, 'response.completed');
  assert.equal(terminal.response.status, 'completed');
  assert.equal(created.response.id, terminal.response.id);
  assert.deepEqual(all.map(e => e.sequence_number), all.map((_, i) => i));
  const added = all.filter(e => e.type === 'response.output_item.added');
  const done = all.filter(e => e.type === 'response.output_item.done');
  assert.deepEqual(added.map(e => e.item.id), terminal.response.output.map(i => i.id));
  assert.deepEqual(done.map(e => e.item), terminal.response.output);
  for (const event of all.filter(e => e.item_id)) assert.equal(event.item_id, terminal.response.output[event.output_index].id);
});


check('OpenAI protocol conversion preserves the requested service tier', () => {
  for (const tier of ['default', 'auto', 'flex', 'priority', 'fast', 'ultrafast']) {
    const request = { model: 'synthetic-model', service_tier: tier, input: 'synthetic input', messages: [{ role: 'user', content: 'synthetic input' }] };
    assert.equal(convertRequest('openai-responses', 'openai-chat', JSON.stringify(request), 'm').json.service_tier, tier);
    assert.equal(convertRequest('openai-chat', 'openai-responses', JSON.stringify(request), 'm').json.service_tier, tier);
  }
});
check('service tier conversion leaves absent or invalid tiers out and does not inject OpenAI fields into Anthropic', () => {
  for (const service_tier of [undefined, null, {}, 123]) {
    const json = convertRequest('openai-responses', 'openai-chat', JSON.stringify({ input: 'synthetic input', service_tier }), 'm').json;
    assert(!Object.hasOwn(json, 'service_tier'));
  }
  assert(!Object.hasOwn(convertRequest('openai-responses', 'anthropic', JSON.stringify({ input: 'synthetic input', service_tier: 'ultrafast' }), 'm').json, 'service_tier'));
});
check('local Codex routing forwards Ultrafast and allows provider request-body overrides', async () => {
  const received = [];
  const upstream = http.createServer((req, res) => {
    let body = ''; req.setEncoding('utf8'); req.on('data', chunk => { body += chunk; });
    req.on('end', () => { received.push(JSON.parse(body)); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(chatReply)); });
  });
  let proxy, requestBody;
  try {
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    proxy = startAgentProxy({ host: '127.0.0.1', port: 0, targets: () => [{ id: 'qa', name: 'qa', baseUrl: 'http://127.0.0.1:' + upstream.address().port, upstream: 'openai-chat', apiKey: 'synthetic-key', model: 'm', requestBody }], open: () => false, succeed: () => {}, fail: () => {}, log: () => {} });
    const port = await proxy.listen();
    for (const override of [undefined, { service_tier: 'ultrafast' }, { service_tier: 'default' }]) {
      requestBody = override;
      await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: '/codex/v1/responses', method: 'POST', headers: { 'content-type': 'application/json' } }, res => {
          res.resume(); res.on('end', resolve); res.on('error', reject);
        });
        req.setTimeout(2000, () => req.destroy(new Error('tier forwarding timed out')));
        req.on('error', reject);
        req.end(JSON.stringify({ model: 'm', input: 'synthetic input', service_tier: override ? 'priority' : 'ultrafast' }));
      });
    }
    assert.deepEqual(received.map(row => row.service_tier), ['ultrafast', 'ultrafast', 'default']);
  } finally {
    if (proxy) await proxy.close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  }
});
check('converted Responses JSON and SSE include usage.total_tokens for strict Codex parsers', () => {
  const json = convertJsonResponse('openai-responses', 'openai-chat', chatReply, 'm');
  assert.equal(json.usage.input_tokens, 10);
  assert.equal(json.usage.output_tokens, 5);
  assert.equal(json.usage.total_tokens, 15);
  const bridge = new StreamBridge('openai-chat', 'openai-responses', 'm');
  const sse = bridge.push(
    'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n'
    + 'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":4}}\n\n'
    + 'data: [DONE]\n\n'
  ) + bridge.end();
  const completed = events(sse).find(f => f.type === 'response.completed');
  assert.ok(completed, 'should emit response.completed');
  assert.equal(completed.response.usage.total_tokens, 11);
});

(async () => {
  let failed = 0;
  try {
    for (const [name, run] of tests) {
      try { await run(); console.log('PASS ' + name); }
      catch (e) { failed++; console.error('FAIL ' + name + ': ' + e.message); }
    }
  } finally {
    assert(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log((tests.length - failed) + '/' + tests.length + ' backend response checks passed');
  process.exitCode = failed ? 1 : 0;
})().catch(e => { console.error(e); process.exitCode = 1; });
