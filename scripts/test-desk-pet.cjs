'use strict';
/*
 * 桌宠（0.3.61）里不依赖窗口的部分：
 * - core/agent-activity.ts：从 Claude Code / Codex / Grok Build / DeepSeek Harness / pi 会话文件推断任务状态，扫描器找最近的会话、发现「刚做完」；
 * - core/desk-pet-model.ts：设置项的收口、宠物跟的额度、睡觉判断、宠物和对话气泡放在哪；
 * - core/pet-pack.ts：自定义宠物文件夹的校验、导入、列表、删除。
 * 宠物窗口和对话气泡的界面在 test-desk-pet-ui.cjs（Electron）。全部在临时目录里跑，不碰真实的 ~/.claude、~/.codex、~/.tokenpulse。
 */
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), zlib = require('node:zlib');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-desk-pet-'));
assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
process.env.TOKENPULSE_DATA_DIR = path.join(root, 'data');
// Antigravity 的目录默认跟着用户目录走，这里没隔离用户目录：单独指到临时目录，不读真实的 ~/.gemini/antigravity
process.env.TOKENPULSE_ANTIGRAVITY_DIR = path.join(root, 'antigravity');
const activity = require('../build/core/agent-activity');
const model = require('../build/core/desk-pet-model');
const packs = require('../build/core/pet-pack');
const { readPrefs } = require('../build/main/prefs');

const T0 = Date.parse('2026-10-22T10:00:00Z');
const at = s => new Date(T0 + s * 1000).toISOString();
const line = value => JSON.stringify(value);
const claudeUser = (s, text, extra = {}) => line({ type: 'user', timestamp: at(s), sessionId: 'c-1', cwd: 'D:\\work\\demo-app', message: { role: 'user', content: text }, ...extra });
const claudeAsst = (s, blocks, stop, extra = {}) => line({ type: 'assistant', timestamp: at(s), message: { role: 'assistant', stop_reason: stop, content: blocks }, ...extra });
const toolResult = s => line({ type: 'user', timestamp: at(s), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });

let failed = false;
const check = (name, fn) => { try { fn(); console.log('PASS', name); } catch (error) { failed = true; console.error('FAIL', name, '\n', error.stack || error.message); } };
const checkAsync = async (name, fn) => { try { await fn(); console.log('PASS', name); } catch (error) { failed = true; console.error('FAIL', name, '\n', error.stack || error.message); } };

check('desk pet: Claude Code turn states from the session tail', () => {
  const prompt = claudeUser(0, '把额度卡片改成分级提示');
  assert.deepEqual(activity.inferClaude([prompt]), { status: 'thinking', since: T0, at: T0, tool: undefined, doneAt: undefined });
  const tool = claudeAsst(5, [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }], 'tool_use');
  const tool2 = claudeAsst(6, [{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: 'a.ts' } }], 'tool_use');
  const toolResult2 = s => line({ type: 'user', timestamp: at(s), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }] } });
  assert.equal(activity.inferClaude([prompt, claudeAsst(3, [{ type: 'thinking', thinking: '…' }], 'tool_use'), tool]).status, 'tool');
  assert.equal(activity.inferClaude([prompt, tool]).tool, 'Bash');
  assert.deepEqual([activity.inferClaude([prompt, tool, tool2, toolResult2(7)]).status, activity.inferClaude([prompt, tool, tool2, toolResult2(7)]).tool], ['tool', 'Bash'], '并行工具调用：先回来一个，另一个还在跑');
  assert.equal(activity.inferClaude([prompt, tool, toolResult(9)]).status, 'thinking', '工具有结果了：模型接着想');
  const done = activity.inferClaude([prompt, tool, toolResult(9), claudeAsst(20, [{ type: 'text', text: '改好了' }], 'end_turn')]);
  assert.equal(done.status, 'done'); assert.equal(done.doneAt, T0 + 20000); assert.equal(done.since, T0);
  // stop_hook_summary / turn_duration 也算这一轮结束（有的版本 end_turn 行在读到的范围之前）
  assert.equal(activity.inferClaude([prompt, tool, toolResult(9), line({ type: 'system', subtype: 'turn_duration', timestamp: at(30) })]).status, 'done');
  // 用户中断
  assert.equal(activity.inferClaude([prompt, tool, claudeUser(12, '[Request interrupted by user for tool use]')]).status, 'done');
  // 斜杠命令、CLI 自己塞进来的东西不算新一轮
  assert.equal(activity.inferClaude([prompt, claudeAsst(4, [{ type: 'text', text: 'hi' }], 'end_turn'), claudeUser(8, '<command-name>/clear</command-name>'), claudeUser(9, '<local-command-stdout></local-command-stdout>')]).status, 'done');
  // 子代理、meta 行不影响主会话
  assert.equal(activity.inferClaude([prompt, claudeAsst(4, [{ type: 'text', text: 'x' }], 'end_turn'), claudeUser(6, 'sub task', { isSidechain: true }), claudeAsst(7, [{ type: 'tool_use', name: 'Read' }], 'tool_use', { isSidechain: true })]).status, 'done');
  // 读到的尾巴从一轮中间开始：以第一条回复为准
  // 读子代理自己的文件：每行都是 isSidechain，要照常推
  const sub = [claudeUser(6, 'sub task', { isSidechain: true }), claudeAsst(7, [{ type: 'tool_use', name: 'Read' }], 'tool_use', { isSidechain: true })];
  assert.equal(activity.inferClaude(sub), null, '平时跳过子代理的行');
  assert.equal(activity.inferClaude(sub, { sidechain: true }).status, 'tool');
  const ended = line({ type: 'user', timestamp: at(9), isSidechain: true, toolEndsTurn: true, message: { content: [{ type: 'tool_result', tool_use_id: 't9', content: 'final' }] } });
  assert.deepEqual([activity.inferClaude([...sub, ended], { sidechain: true }).status, activity.inferClaude([...sub, ended], { sidechain: true }).ended], ['done', 'ok'], '交了结果这一轮就结束的工具（toolEndsTurn）');
  const mid = activity.inferClaude([toolResult(1), claudeAsst(2, [{ type: 'tool_use', name: 'Edit' }], 'tool_use')]);
  assert.equal(mid.status, 'tool'); assert.equal(mid.since, T0 + 1000);
  assert.equal(activity.inferClaude(['not json', '{"broken"', line({ type: 'mode' })]), null, '没有对话行');
  // 下一轮开始：since 换成新的提问时间
  const next = activity.inferClaude([prompt, claudeAsst(4, [{ type: 'text', text: 'a' }], 'end_turn'), claudeUser(60, '再加个测试')]);
  assert.equal(next.status, 'thinking'); assert.equal(next.since, T0 + 60000); assert.equal(next.doneAt, undefined);
  assert.equal(next.ended, undefined, '还在跑：没有结束方式');
  // 这一轮怎么结束的：做完、用户中断、API 报错（提示音按这个分）
  assert.equal(done.ended, 'ok');
  assert.equal(activity.inferClaude([prompt, tool, claudeUser(12, '[Request interrupted by user for tool use]')]).ended, 'interrupted');
  const apiError = activity.inferClaude([prompt, tool, toolResult(9), claudeAsst(10, [{ type: 'text', text: 'API Error: 529 overloaded' }], 'stop_sequence', { isApiErrorMessage: true })]);
  assert.deepEqual([apiError.status, apiError.ended, apiError.doneAt], ['done', 'error', T0 + 10000]);
  assert.equal(activity.inferClaude([prompt, claudeAsst(10, [], 'stop_sequence', { isApiErrorMessage: true }), claudeUser(30, '重试一下')]).ended, undefined, '出错后又问了一轮：重新算');
  // Claude Code 2.1+ 大段 attachment 把 user 挤出 64KB 尾巴，只剩 api-request-blob / api-request；以及后台任务通知、自动压缩继续
  assert.deepEqual([activity.inferClaude([line({ type: 'api-request-blob' }), line({ type: 'api-request', timestamp: at(15) })]).status, activity.inferClaude([line({ type: 'api-request-blob' }), line({ type: 'api-request', timestamp: at(15) })]).since], ['thinking', T0 + 15000]);
  const endLine = claudeAsst(20, [{ type: 'text', text: '改好了' }], 'end_turn');
  assert.equal(activity.inferClaude([endLine, claudeUser(50, '<task-notification>\n<task-id>b1</task-id>\n</task-notification>')]).status, 'thinking', '后台任务完成唤醒主会话');
  assert.equal(activity.inferClaude([endLine, claudeUser(55, 'This session is being continued from a previous conversation that ran out of context.')]).status, 'thinking', '上下文自动压缩后继续');
  assert.equal(activity.inferClaude([line({ type: 'system', subtype: 'turn_duration', timestamp: at(30) })]).status, 'done', '尾巴里只有 turn_duration 也算结束');
});

check('desk pet: Codex turn states from task_started / task_complete and pending tool calls', () => {
  const ev = (s, type) => line({ type: 'event_msg', timestamp: at(s), payload: { type } });
  const item = (s, payload) => line({ type: 'response_item', timestamp: at(s), payload });
  const started = ev(0, 'task_started');
  assert.equal(activity.inferCodex([started]).status, 'thinking');
  const call = (s, id, name) => item(s, { type: 'function_call', call_id: id, name, arguments: '{}' });
  const out = (s, id) => item(s, { type: 'function_call_output', call_id: id, output: 'ok' });
  assert.deepEqual(activity.inferCodex([started, call(2, 'a', 'shell')]), { status: 'tool', since: T0, at: T0 + 2000, tool: 'shell', doneAt: undefined });
  assert.equal(activity.inferCodex([started, call(2, 'a', 'shell'), call(3, 'b', 'apply_patch'), out(4, 'b')]).tool, 'shell', '并行调用：还有没回来的就仍在跑工具');
  assert.equal(activity.inferCodex([started, call(2, 'a', 'shell'), out(4, 'a')]).status, 'thinking');
  assert.equal(activity.inferCodex([started, call(2, 'a', 'shell'), out(4, 'a'), ev(9, 'task_complete')]).status, 'done');
  assert.equal(activity.inferCodex([started, ev(5, 'turn_aborted')]).doneAt, T0 + 5000);
  assert.equal(activity.inferCodex([started, ev(5, 'task_complete'), item(6, { type: 'message', role: 'assistant', content: [] })]).status, 'done', '结束之后的零碎行不重新算在跑');
  assert.equal(activity.inferCodex([item(1, { type: 'reasoning' })]).status, 'thinking', '尾巴从一轮中间开始');
  assert.equal(activity.inferCodex([ev(2, 'item_completed'), ev(3, 'token_count')]).status, 'thinking', '大图或大工具输出把 task_started 挤出 64KB 尾巴，只剩中间事件也算在跑');
  assert.equal(activity.inferCodex([line({ type: 'token_usage_record', timestamp: at(4) })]).status, 'thinking');
  assert.equal(activity.inferCodex([line({ type: 'session_meta', payload: {} })]), null);
  // 结束方式：做完、中断、出错（出错后跟着的 task_complete 仍算出错；stream_error 只是在重试）
  assert.equal(activity.inferCodex([started, ev(9, 'task_complete')]).ended, 'ok');
  assert.equal(activity.inferCodex([started, ev(5, 'turn_aborted')]).ended, 'interrupted');
  const failed = activity.inferCodex([started, call(2, 'a', 'shell'), ev(4, 'error'), ev(5, 'task_complete')]);
  assert.deepEqual([failed.status, failed.ended, failed.doneAt], ['done', 'error', T0 + 4000]);
  assert.equal(activity.inferCodex([started, ev(3, 'stream_error'), call(4, 'a', 'shell')]).status, 'tool', 'stream_error 不算结束');
  assert.equal(activity.inferCodex([started, ev(4, 'error'), ev(5, 'task_complete'), ev(9, 'task_started')]).ended, undefined, '下一轮开始：重新算');
});

check('desk pet: live status — stale turns drop out, long tool calls may be waiting for the user', () => {
  const now = T0 + 3600_000;
  assert.equal(activity.liveStatus({ status: 'thinking', since: 0, at: 0 }, now - 5000, now), 'thinking');
  assert.equal(activity.liveStatus({ status: 'tool', since: 0, at: 0 }, now - 60_000, now), 'tool');
  assert.equal(activity.liveStatus({ status: 'tool', since: 0, at: 0 }, now - activity.WAITING_MS - 1, now), 'waiting');
  assert.equal(activity.liveStatus({ status: 'thinking', since: 0, at: 0 }, now - activity.STALE_MS - 1, now), null, '一轮没结束却 10 分钟没动：多半退出了');
  assert.equal(activity.liveStatus({ status: 'done', since: 0, at: 0 }, now - 86400_000, now), 'done');
});

check('desk pet: session heads give the title, project and subagent flag', () => {
  const head = activity.claudeHead([line({ type: 'ai-title', aiTitle: '额度卡片分级' }), claudeUser(0, '<system-reminder>x</system-reminder>帮我改额度卡片')]);
  assert.deepEqual(head, { id: 'c-1', cwd: 'D:\\work\\demo-app', title: '额度卡片分级', prompt: '帮我改额度卡片', side: false });
  assert.equal(activity.claudeHead([claudeUser(0, 'x', { isSidechain: true })]).side, true);
  const codex = activity.codexHead([line({ type: 'session_meta', payload: { id: 'x-9', cwd: '/home/me/proj' } }), line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>env</environment_context>' }, { type: 'input_text', text: '补单元测试' }] } })]);
  assert.deepEqual(codex, { id: 'x-9', cwd: '/home/me/proj', prompt: '补单元测试', side: false });
  assert.equal(activity.codexHead([line({ type: 'session_meta', payload: { id: 's', parent_thread_id: 'p' } })]).side, true);
});

check('desk pet: questions the agent is waiting on — Claude AskUserQuestion / ExitPlanMode, Codex request_user_input', () => {
  const prompt = claudeUser(0, '额度卡片怎么提示');
  const question = { question: '用哪种方式提示？', header: '方案', multiSelect: false, options: [{ label: '分级颜色', description: '按剩余额度变色' }, { label: '弹通知', description: '' }] };
  const asking = claudeAsst(5, [{ type: 'text', text: '先确认一下' }, { type: 'tool_use', id: 'ask-1', name: 'AskUserQuestion', input: { questions: [question] } }], 'tool_use');
  const pending = activity.inferClaude([prompt, asking]);
  assert.equal(pending.status, 'tool');
  assert.deepEqual(pending.ask, { id: 'ask-1', tool: 'AskUserQuestion', at: T0 + 5000, questions: [{ header: '方案', question: '用哪种方式提示？', multi: false, options: [{ label: '分级颜色', description: '按剩余额度变色' }, { label: '弹通知', description: '' }] }] });
  const answered = line({ type: 'user', timestamp: at(30), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ask-1', content: '用户选了分级颜色' }] } });
  assert.equal(activity.inferClaude([prompt, asking, answered]).ask, undefined, '回答了就不算在问');
  assert.equal(activity.inferClaude([prompt, asking, toolResult(9)]).ask?.id, 'ask-1', '别的工具的结果不算回答');
  assert.equal(activity.inferClaude([prompt, asking, claudeUser(12, '[Request interrupted by user for tool use]')]).ask, undefined, '中断了：这一轮结束');
  assert.equal(activity.inferClaude([prompt, asking, claudeUser(40, '换个问题')]).ask, undefined, '新的一轮');
  const plan = activity.inferClaude([prompt, claudeAsst(6, [{ type: 'tool_use', id: 'plan-1', name: 'ExitPlanMode', input: { plan: '# 计划\n1. 改卡片\n2. 补测试' } }], 'tool_use')]);
  assert.deepEqual([plan.ask.tool, plan.ask.plan, plan.ask.questions], ['ExitPlanMode', '# 计划\n1. 改卡片\n2. 补测试', []]);
  assert.equal(activity.inferClaude([prompt, claudeAsst(6, [{ type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'ls' } }], 'tool_use')]).ask, undefined, '普通工具不是提问');
  // 不像样的输入不算提问；长文字截短、个数有上限
  assert.equal(activity.askOf('AskUserQuestion', { questions: [{ header: 'x' }] }, 'a', 0), null);
  assert.equal(activity.askOf('request_user_input', '{not json', 'a', 0), null);
  const big = activity.askOf('AskUserQuestion', { questions: Array(9).fill({ question: '问'.repeat(500), multiSelect: true, options: Array(12).fill({ label: '选\u0007项' }) }) }, 'a', 0);
  assert.deepEqual([big.questions.length, big.questions[0].question.length, big.questions[0].options.length, big.questions[0].options[0].label, big.questions[0].multi], [4, 300, 6, '选项', true]);
  // Codex：request_user_input 的参数是 JSON 字符串；有了 output 就回答了
  const ev = (s, type) => line({ type: 'event_msg', timestamp: at(s), payload: { type } });
  const call = line({ type: 'response_item', timestamp: at(3), payload: { type: 'function_call', call_id: 'q1', name: 'request_user_input', arguments: JSON.stringify({ questions: [{ id: 'mode', header: '模式', question: '先做哪个？', options: [{ label: '前端', description: '先改界面' }] }] }) } });
  const codexAsk = activity.inferCodex([ev(0, 'task_started'), call]);
  assert.deepEqual([codexAsk.ask.id, codexAsk.ask.tool, codexAsk.ask.questions[0].question, codexAsk.ask.questions[0].options[0].label], ['q1', 'request_user_input', '先做哪个？', '前端']);
  assert.equal(activity.inferCodex([ev(0, 'task_started'), call, line({ type: 'response_item', timestamp: at(9), payload: { type: 'function_call_output', call_id: 'q1', output: '{}' } })]).ask, undefined);
  // 在问你：马上算「在等你」；文件一小时没动才当终端关了
  const now = T0 + 3600_000;
  assert.equal(activity.liveStatus({ status: 'tool', since: 0, at: 0, ask: pending.ask }, now - 5000, now), 'waiting');
  assert.equal(activity.liveStatus({ status: 'tool', since: 0, at: 0, ask: pending.ask }, now - activity.STALE_MS - 1, now), 'waiting', '人走开一会儿：还在等');
  assert.equal(activity.liveStatus({ status: 'tool', since: 0, at: 0, ask: pending.ask }, now - activity.ASK_STALE_MS - 1, now), null);
});

(async () => {
  await checkAsync('desk pet: scanner finds recent sessions, skips subagents and old files, reports turns that just finished', async () => {
    const home = path.join(root, 'home'), claude = path.join(home, '.claude', 'projects'), codex = path.join(home, '.codex', 'sessions');
    const now = new Date();
    const day = path.join(codex, String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
    fs.mkdirSync(path.join(claude, 'D--work-demo-app'), { recursive: true }); fs.mkdirSync(day, { recursive: true });
    const recent = s => new Date(Date.now() - s * 1000).toISOString();
    const running = path.join(claude, 'D--work-demo-app', 'c-1.jsonl');
    fs.writeFileSync(running, [line({ type: 'ai-title', aiTitle: '额度卡片分级' }), line({ type: 'user', timestamp: recent(120), sessionId: 'c-1', cwd: 'D:\\work\\demo-app', message: { content: '改额度卡片' } }), line({ type: 'assistant', timestamp: recent(5), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash' }] } })].join('\n') + '\n');
    const finished = path.join(claude, 'D--work-demo-app', 'c-2.jsonl');
    fs.writeFileSync(finished, [line({ type: 'user', timestamp: recent(200), sessionId: 'c-2', cwd: 'D:\\work\\demo-app', message: { content: '写说明' } }), line({ type: 'assistant', timestamp: recent(100), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } })].join('\n') + '\n');
    const old = path.join(claude, 'D--work-demo-app', 'c-old.jsonl');
    fs.writeFileSync(old, line({ type: 'user', timestamp: recent(9000), sessionId: 'c-old', message: { content: '很久以前' } }) + '\n');
    const longAgo = new Date(Date.now() - 3 * 3600_000); fs.utimesSync(old, longAgo, longAgo);
    // 子代理文件在 <会话>/subagents/ 下：不算单独的任务（已经做完的这个也不算在跑的子代理）
    fs.mkdirSync(path.join(claude, 'D--work-demo-app', 'c-1', 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(claude, 'D--work-demo-app', 'c-1', 'subagents', 'agent-a.jsonl'), [line({ type: 'user', timestamp: recent(3), isSidechain: true, message: { content: 'sub' } }), line({ type: 'assistant', timestamp: recent(2), isSidechain: true, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] } })].join('\n') + '\n');
    const codexFile = path.join(day, 'rollout-2026-10-22T10-00-00-x-1.jsonl');
    fs.writeFileSync(codexFile, [line({ type: 'session_meta', timestamp: recent(60), payload: { id: 'x-1', cwd: '/home/me/tokenpulse' } }), line({ type: 'event_msg', timestamp: recent(60), payload: { type: 'task_started' } }), line({ type: 'response_item', timestamp: recent(50), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '补单元测试' }] } })].join('\n') + '\n');
    fs.writeFileSync(path.join(day, 'rollout-2026-10-22T10-00-01-x-2.jsonl'), [line({ type: 'session_meta', payload: { id: 'x-2', parent_thread_id: 'x-1' } }), line({ type: 'event_msg', timestamp: recent(5), payload: { type: 'task_started' } })].join('\n') + '\n');
    fs.writeFileSync(path.join(home, '.codex', 'session_index.jsonl'), line({ id: 'x-1', thread_name: '会话解析单元测试' }) + '\n');

    const scanner = new activity.ActivityScanner({ claude, codex, codexIndex: path.join(home, '.codex', 'session_index.jsonl') });
    const first = await scanner.scan();
    assert.deepEqual(first.running.map(t => [t.key, t.status, t.title, t.project, t.tool ?? '']).sort(), [['claude:c-1', 'tool', '额度卡片分级', 'demo-app', 'Bash'], ['codex:x-1', 'thinking', '会话解析单元测试', 'tokenpulse', '']]);
    assert.deepEqual(first.recent.map(t => t.key), ['claude:c-2'], '十分钟内做完的放在「刚完成」');
    assert.deepEqual(first.finished, [], '第一次扫描不算刚做完，免得一启动就庆祝');
    // c-1 这一轮结束：下一次扫描报出来
    fs.appendFileSync(running, line({ type: 'assistant', timestamp: new Date().toISOString(), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '好了' }] } }) + '\n');
    const second = await scanner.scan();
    assert.deepEqual(second.finished, ['claude:c-1']);
    assert.deepEqual(second.running.map(t => t.key), ['codex:x-1']);
    assert.deepEqual(second.recent.map(t => t.key), ['claude:c-1', 'claude:c-2'], '最近做完的在前');
    const third = await scanner.scan();
    assert.deepEqual(third.finished, [], '只报一次');
    assert.deepEqual([third.failed, third.needsYou], [[], []]);
    // Codex 这一轮出错停下：报在 failed 里，不算做完（不庆祝）
    fs.appendFileSync(codexFile, line({ type: 'event_msg', timestamp: new Date().toISOString(), payload: { type: 'error', message: 'stream disconnected' } }) + '\n');
    const fourth = await scanner.scan();
    assert.deepEqual([fourth.finished, fourth.failed], [[], ['codex:x-1']]);
    assert.deepEqual((await scanner.scan()).failed, [], '出错也只报一次');
    // 大文件只读两头：标题在开头、状态在结尾
    const big = path.join(claude, 'D--work-demo-app', 'c-3.jsonl');
    const filler = line({ type: 'progress', data: 'x'.repeat(2000) });
    fs.writeFileSync(big, [line({ type: 'user', timestamp: recent(30), sessionId: 'c-3', cwd: '/w/big', message: { content: '很长的会话' } }), ...Array(200).fill(filler), line({ type: 'assistant', timestamp: recent(1), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Grep' }] } })].join('\n') + '\n');
    let clockOffset = 0;
    const fresh = new activity.ActivityScanner({ claude, codex, codexIndex: path.join(home, '.codex', 'session_index.jsonl') }, () => Date.now() + clockOffset);
    const scanned = await fresh.scan();
    const bigTask = scanned.running.find(t => t.key === 'claude:c-3');
    assert.ok(bigTask, '大文件也认出来'); assert.equal(bigTask.title, '很长的会话'); assert.equal(bigTask.tool, 'Grep');
    // 工具跑的过程中连续写了超 64 KB 的 progress / attachment 行，readEnds 自动往前扩，仍能认出正在跑的工具
    fs.appendFileSync(big, Array(80).fill(filler).join('\n') + '\n');
    assert.equal((await fresh.scan()).running.find(t => t.key === 'claude:c-3')?.tool, 'Grep', '尾巴里全是 progress 时自动往前扩');
    // 工具调用卡了 90 秒以上：刚变成「可能在等你」报一次
    // 时间真实流逝且文件不再增长；单改 mtime 不能覆盖更新的事件时间或已观察到的写入。
    clockOffset = activity.WAITING_MS + 10_000;
    const waiting = await fresh.scan();
    assert.deepEqual(waiting.needsYou, ['claude:c-3']);
    assert.equal(waiting.running.find(t => t.key === 'claude:c-3').status, 'waiting');
    assert.deepEqual((await fresh.scan()).needsYou, [], '只报一次');
    // 问你问题：刚问的报在 asked 里（不在 needsYou 里）、任务带着问题；同一个问题只报一次；回答了问题就没了
    fs.appendFileSync(big, line({ type: 'assistant', timestamp: new Date().toISOString(), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'ask-9', name: 'AskUserQuestion', input: { questions: [{ question: '要不要顺便补测试？', options: [{ label: '要' }, { label: '不要' }] }] } }] } }) + '\n');
    const asked = await fresh.scan();
    assert.deepEqual([asked.asked, asked.needsYou], [['claude:c-3'], []]);
    const askTask = asked.running.find(t => t.key === 'claude:c-3');
    assert.deepEqual([askTask.status, askTask.ask.id, askTask.ask.questions[0].question], ['waiting', 'ask-9', '要不要顺便补测试？']);
    assert.deepEqual((await fresh.scan()).asked, [], '只报一次');
    fs.appendFileSync(big, line({ type: 'user', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'ask-9', content: '要' }] } }) + '\n');
    const replied = await fresh.scan();
    assert.equal(replied.running.find(t => t.key === 'claude:c-3').ask, undefined);
    assert.equal(replied.running.find(t => t.key === 'claude:c-3').status, 'thinking');
    // 启动时已经在问的：第一次扫描不报（不一启动就响），但任务上带着问题（卡片照样弹）
    const restart = await new activity.ActivityScanner({ claude, codex, codexIndex: path.join(home, '.codex', 'session_index.jsonl') }).scan();
    assert.deepEqual(restart.asked, []);
    // 目录不存在不报错
    assert.deepEqual((await new activity.ActivityScanner({ claude: path.join(root, 'none'), codex: path.join(root, 'none'), codexIndex: path.join(root, 'none.jsonl') }).scan()).running, []);
  });

  await checkAsync('desk pet: running Claude subagents count on their session and keep it from looking stuck', async () => {
    const home = path.join(root, 'home-sub'), claude = path.join(home, '.claude', 'projects'), project = path.join(claude, 'D--work-sub');
    const subDir = path.join(project, 's-1', 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    const recent = s => new Date(Date.now() - s * 1000).toISOString();
    const ago = (file, s) => { const t = new Date(Date.now() - s * 1000); fs.utimesSync(file, t, t); };
    const main = path.join(project, 's-1.jsonl');
    // 主会话派了个子代理（Agent 调用还没结果），主文件三分钟没动
    fs.writeFileSync(main, [line({ type: 'user', timestamp: recent(300), sessionId: 's-1', cwd: 'D:\\work\\sub', message: { content: '查一下全仓库' } }), line({ type: 'assistant', timestamp: recent(180), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'ag-1', name: 'Agent', input: {} }] } })].join('\n') + '\n');
    ago(main, 180);
    const subA = path.join(subDir, 'agent-a.jsonl');
    fs.writeFileSync(subA, [line({ type: 'user', timestamp: recent(170), isSidechain: true, message: { content: '找用法' } }), line({ type: 'assistant', timestamp: recent(2), isSidechain: true, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Grep' }] } })].join('\n') + '\n');
    // 早就停掉的子代理（没有结束行，但十分钟没动了）不算
    const dead = path.join(subDir, 'agent-dead.jsonl');
    fs.writeFileSync(dead, line({ type: 'user', timestamp: recent(700), isSidechain: true, message: { content: 'old' } }) + '\n');
    ago(dead, 700);
    const scanner = new activity.ActivityScanner({ claude, codex: path.join(home, 'none'), codexIndex: path.join(home, 'none.jsonl') });
    const first = await scanner.scan();
    assert.deepEqual(first.running.map(t => [t.key, t.status, t.tool, t.subagents]), [['claude:s-1', 'tool', 'Agent', 1]], '子代理在动：不是「可能在等你」');
    assert.ok(Date.now() - first.running[0].updatedAt < 60_000, '最近的动静按子代理算');
    // 子代理做完了（交了结果这一轮结束）：主会话又只看自己，三分钟没动的工具调用是「可能在等你」
    fs.appendFileSync(subA, line({ type: 'user', timestamp: new Date().toISOString(), isSidechain: true, toolEndsTurn: true, message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: 'done' }] } }) + '\n');
    const second = await scanner.scan();
    assert.deepEqual(second.running.map(t => [t.status, t.subagents]), [['waiting', undefined]]);
    // 这一轮结束了，但又开了一个后台子代理：照样算在跑（新文件要先重扫目录，poke 之后下一次就找到）
    fs.appendFileSync(main, [line({ type: 'user', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'ag-1', content: 'ok' }] } }), line({ type: 'assistant', timestamp: new Date().toISOString(), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '后台在查' }] } })].join('\n') + '\n');
    const subB = path.join(subDir, 'agent-b.jsonl');
    fs.writeFileSync(subB, line({ type: 'user', timestamp: new Date().toISOString(), isSidechain: true, message: { content: '后台任务' } }) + '\n');
    scanner.poke();
    const fourth = await scanner.scan();
    assert.deepEqual(fourth.running.map(t => [t.key, t.status, t.tool, t.subagents]), [['claude:s-1', 'tool', 'Agent', 1]], '后台子代理还在跑');
    fs.appendFileSync(subB, line({ type: 'assistant', timestamp: new Date().toISOString(), isSidechain: true, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '查完了' }] } }) + '\n');
    const fifth = await scanner.scan();
    assert.deepEqual([fifth.running.length, fifth.finished], [0, ['claude:s-1']], '后台子代理也做完了：这时才算做完');
    assert.deepEqual(scanner.watchRoots(), [claude, path.join(home, 'none')]);
  });

  check('desk pet: Grok Build / DeepSeek Harness / pi turn states', () => {
    const sec = s => Math.floor(T0 / 1000) + s;
    const grok = (s, update) => line({ timestamp: sec(s), method: 'session/update', params: { sessionId: 'g-1', update } });
    const call = (s, id, name, rawInput = {}) => grok(s, { sessionUpdate: 'tool_call', toolCallId: id, title: name, rawInput, _meta: { 'x.ai/tool': { name } } });
    const result = (s, id, status = 'completed') => grok(s, { sessionUpdate: 'tool_call_update', toolCallId: id, status });
    const ask = { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '修一下' } };
    const turnEnd = (s, stop_reason) => grok(s, { sessionUpdate: 'turn_completed', stop_reason });
    // Grok 的时间戳是秒
    assert.deepEqual(activity.inferGrok([grok(0, ask), grok(1, ask)]), { status: 'thinking', since: T0, at: T0 + 1000, tool: undefined, doneAt: undefined }, '连着的分块算一条');
    const running = [grok(0, ask), grok(2, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '…' } }), call(3, 't1', 'run_terminal_command'), grok(3, { sessionUpdate: 'tool_call_update', toolCallId: 't1', kind: 'execute' })];
    assert.deepEqual([activity.inferGrok(running).status, activity.inferGrok(running).tool], ['tool', 'run_terminal_command'], '没有 status 的 tool_call_update 只是进度');
    assert.equal(activity.inferGrok([...running, result(5, 't1')]).status, 'thinking');
    assert.equal(activity.inferGrok([...running, call(4, 't2', 'read_file'), result(5, 't2')]).tool, 'run_terminal_command', '并行的工具还有一个没完');
    const ended = stop => { const r = activity.inferGrok([...running, result(5, 't1'), turnEnd(9, stop)]); return [r.status, r.ended, r.doneAt]; };
    assert.deepEqual([ended('end_turn'), ended('cancelled'), ended('error')], [['done', 'ok', T0 + 9000], ['done', 'interrupted', T0 + 9000], ['done', 'error', T0 + 9000]]);
    // 读到的尾巴从一轮中间开始：以第一条回复为准；就算尾巴里只有刚跑完的超大工具结果或进度行、自动压缩行，也不会漏判成没在跑
    assert.deepEqual([activity.inferGrok([result(1, 'x'), call(2, 't3', 'grep')]).status, activity.inferGrok([result(1, 'x'), call(2, 't3', 'grep')]).since], ['tool', T0 + 2000]);
    assert.deepEqual([activity.inferGrok([result(5, 'x')]).status, activity.inferGrok([result(5, 'x')]).since], ['thinking', T0 + 5000], '超大工具输出把前面的提问挤出 64KB 尾巴时，工具刚跑完仍在思考');
    assert.deepEqual([activity.inferGrok([grok(3, { sessionUpdate: 'tool_call_update', toolCallId: 't9', title: 'write_file' })]).status, activity.inferGrok([grok(3, { sessionUpdate: 'tool_call_update', toolCallId: 't9', title: 'write_file' })]).tool], ['tool', 'write_file']);
    assert.equal(activity.inferGrok([grok(4, { sessionUpdate: 'auto_compact_started' })]).status, 'thinking');
    assert.equal(activity.inferGrok([grok(0, { sessionUpdate: 'hook_execution', event_name: 'session_start' })]), null);
    // 问你：ask_user_question 按 AskUserQuestion 显示，回答了就没了；exit_plan_mode 是计划等批准
    const question = call(4, 'q1', 'ask_user_question', { questions: [{ question: '用哪种？', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] }] });
    const asking = activity.inferGrok([grok(0, ask), question]);
    assert.deepEqual([asking.ask.tool, asking.ask.id, asking.ask.questions[0].options.map(o => o.label)], ['AskUserQuestion', 'q1', ['A', 'B']]);
    assert.equal(activity.inferGrok([grok(0, ask), question, result(8, 'q1')]).ask, undefined);
    assert.deepEqual(activity.inferGrok([grok(0, ask), call(4, 'p1', 'exit_plan_mode')]).ask, { id: 'p1', tool: 'ExitPlanMode', at: T0 + 4000, questions: [], plan: '' });
    // 子代理：开出去还没结束的记下来（这一轮结束了也留着）
    const spawn = (s, child) => grok(s, { sessionUpdate: 'subagent_spawned', child_session_id: child });
    const subs = activity.inferGrok([grok(0, ask), spawn(1, 'k1'), spawn(1, 'k2'), grok(5, { sessionUpdate: 'subagent_finished', child_session_id: 'k1' }), turnEnd(6, 'end_turn')]);
    assert.deepEqual([subs.status, subs.children], ['done', ['k2']]);

    // DeepSeek：turn/start 到 turn/end；approval/asked 没决定就是在等你批准
    const ds = (s, type, data = {}) => line({ type, seq: s, time: T0 + s * 1000, data });
    const dsRun = [ds(0, 'turn/start', { turn: 1 }), ds(1, 'user/message', { content: [{ type: 'text', text: 'hi' }] }), ds(2, 'assistant/message', {}), ds(3, 'tool/call', { callId: 'c1', name: 'shell' })];
    assert.deepEqual([activity.inferDeepseek(dsRun).status, activity.inferDeepseek(dsRun).tool, activity.inferDeepseek(dsRun).since], ['tool', 'shell', T0]);
    const approval = [...dsRun, ds(4, 'approval/asked', { id: 'a1', toolName: 'shell', callId: 'c1' })];
    assert.equal(activity.inferDeepseek(approval).status, 'waiting');
    assert.equal(activity.inferDeepseek([...approval, ds(5, 'approval/decided', { id: 'a1', outcome: 'allowed-once' })]).status, 'tool');
    assert.equal(activity.inferDeepseek([...dsRun, ds(6, 'tool/result', { message: { toolCallId: 'c1' } })]).status, 'thinking');
    const dsEnd = kind => { const r = activity.inferDeepseek([...dsRun, ds(9, 'turn/end', { turn: 1, reason: { kind } })]); return [r.status, r.ended]; };
    assert.deepEqual([dsEnd('completed'), dsEnd('cancelled'), dsEnd('error')], [['done', 'ok'], ['done', 'interrupted'], ['done', 'error']]);
    assert.equal(activity.liveStatus({ status: 'waiting', since: 0, at: 0 }, Date.now() - activity.STALE_MS - 1, Date.now()), 'waiting', '等你批准不按十分钟算过期');
    const dsAskCall = ds(4, 'tool/call', { callId: 'dq1', name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ id: 'next', header: '下一步', question: '接下来干什么？', options: [{ label: '继续写', description: '按原定大纲' }, { label: '先改大纲', description: '' }] }] }) });
    const dsAsking = activity.inferDeepseek([ds(0, 'turn/start', { turn: 1 }), dsAskCall]);
    assert.deepEqual([dsAsking.status, dsAsking.ask.tool, dsAsking.ask.id, dsAsking.ask.questions[0].header, dsAsking.ask.questions[0].options.map(o => o.label)], ['tool', 'AskUserQuestion', 'dq1', '下一步', ['继续写', '先改大纲']], 'DeepSeek Harness 的 ask_user_question 也弹问题卡片');
    assert.equal(activity.inferDeepseek([ds(0, 'turn/start', { turn: 1 }), dsAskCall, ds(5, 'tool/result', { message: { toolCallId: 'dq1' } })]).ask, undefined, '回答后收起');
    assert.deepEqual(activity.inferDeepseek([ds(0, 'turn/start', { turn: 1 }), ds(4, 'tool/call', { callId: 'dp1', name: 'exit_plan_mode', arguments: JSON.stringify({ plan: '1. 查问题\n2. 修代码' }) })]).ask, { id: 'dp1', tool: 'ExitPlanMode', at: T0 + 4000, questions: [], plan: '1. 查问题\n2. 修代码' });

    // pi：stopReason=toolUse 去跑工具，stop / error / aborted 这一轮结束
    const pi = (s, message) => line({ type: 'message', id: 'm' + s, timestamp: at(s), message });
    const piRun = [pi(0, { role: 'user', content: [{ type: 'text', text: '看看' }] }), pi(2, { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'p1', name: 'read' }, { type: 'toolCall', id: 'p2', name: 'bash' }] })];
    assert.deepEqual([activity.inferPi(piRun).status, activity.inferPi(piRun).tool, activity.inferPi(piRun).since], ['tool', 'bash', T0]);
    assert.equal(activity.inferPi([...piRun, pi(3, { role: 'toolResult', toolCallId: 'p2' })]).tool, 'read');
    assert.equal(activity.inferPi([...piRun, pi(3, { role: 'toolResult', toolCallId: 'p2' }), pi(3, { role: 'toolResult', toolCallId: 'p1' })]).status, 'thinking');
    const piEnd = stopReason => { const r = activity.inferPi([...piRun, pi(9, { role: 'assistant', stopReason, content: [] })]); return [r.status, r.ended]; };
    assert.deepEqual([piEnd('stop'), piEnd('aborted'), piEnd('error')], [['done', 'ok'], ['done', 'interrupted'], ['done', 'error']]);
    assert.equal(activity.inferPi([line({ type: 'session', id: 'p', cwd: '/w' })]), null);
  });

  await checkAsync('desk pet: scanner reads Grok Build / DeepSeek Harness / pi sessions, Grok subagents count on their parent', async () => {
    const home = path.join(root, 'home-third');
    const grokRoot = path.join(home, '.grok', 'sessions'), dsRoot = path.join(home, '.dsh', 'sessions'), piRoot = path.join(home, '.pi', 'agent', 'sessions');
    const sec = () => Math.floor(Date.now() / 1000);
    const grok = update => line({ timestamp: sec(), method: 'session/update', params: { sessionId: 'x', update } });
    const project = path.join(grokRoot, encodeURIComponent('D:\\work\\grok-app'));
    const session = (id, summary, rows) => { fs.mkdirSync(path.join(project, id), { recursive: true }); if (summary) fs.writeFileSync(path.join(project, id, 'summary.json'), JSON.stringify(summary)); fs.writeFileSync(path.join(project, id, 'updates.jsonl'), rows.join('\n') + '\n'); return path.join(project, id, 'updates.jsonl'); };
    const parent = session('g-main', { generated_title: 'Grok 修登录页', info: { cwd: 'D:\\work\\grok-app' } }, [grok({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '修登录页' } }), grok({ sessionUpdate: 'tool_call', toolCallId: 's1', title: 'spawn_subagent', _meta: { 'x.ai/tool': { name: 'spawn_subagent' } } }), grok({ sessionUpdate: 'subagent_spawned', child_session_id: 'g-child' })]);
    const child = session('g-child', { session_kind: 'subagent' }, [grok({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '子任务' } }), grok({ sessionUpdate: 'tool_call', toolCallId: 'r1', title: 'read_file', _meta: { 'x.ai/tool': { name: 'read_file' } } })]);
    // 没有 summary.json 的：标题用第一句话，项目名用目录
    session('g-plain', null, [grok({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '第一句' } }), grok({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '话' } }), grok({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好' } }), grok({ sessionUpdate: 'turn_completed', stop_reason: 'end_turn' })]);
    const dsDir = path.join(dsRoot, '--D-work-ds--', 'session-d-1');
    fs.mkdirSync(dsDir, { recursive: true });
    const dsRow = (type, data = {}) => ({ type, seq: 1, time: Date.now(), data });
    const dsFile = path.join(dsDir, 'session.v4.jsonl.zstd');
    const frame = list => zlib.zstdCompressSync(Buffer.from(list.map(row => JSON.stringify(row)).join('\n') + '\n'));
    fs.writeFileSync(dsFile, Buffer.concat([frame([{ type: 'session', id: 'd-1', cwd: 'D:\\work\\ds', delegationDepth: 0 }, dsRow('turn/start'), dsRow('user/message', { content: [{ type: 'text', text: '整理文档' }] })]), frame([dsRow('session/title', { title: 'DeepSeek 整理文档' }), dsRow('tool/call', { callId: 'c1', name: 'shell' })])]));
    const dsSub = path.join(dsRoot, '--D-work-ds--', 'session-d-2');
    fs.mkdirSync(dsSub, { recursive: true });
    fs.writeFileSync(path.join(dsSub, 'session.v4.jsonl.zstd'), frame([{ type: 'session', id: 'd-2', cwd: 'D:\\work\\ds', delegationDepth: 1 }, dsRow('turn/start')]));
    fs.mkdirSync(path.join(piRoot, '--D--work-pi--'), { recursive: true });
    const piFile = path.join(piRoot, '--D--work-pi--', '2026-10-30T01-00-00-000Z_p-1.jsonl');
    fs.writeFileSync(piFile, [line({ type: 'session', id: 'p-1', cwd: 'D:\\work\\pi', timestamp: new Date().toISOString() }), line({ type: 'message', timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'text', text: '跑测试' }] } }), line({ type: 'message', timestamp: new Date().toISOString(), message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 't', name: 'bash' }] } }), line({ type: 'session_info', name: 'pi 跑测试' })].join('\n') + '\n');

    const none = path.join(home, 'none');
    const scanner = new activity.ActivityScanner({ claude: none, codex: none, codexIndex: path.join(home, 'none.jsonl'), grok: grokRoot, deepseek: dsRoot, pi: piRoot });
    assert.deepEqual(scanner.watchRoots(), [none, none, grokRoot, dsRoot, piRoot]);
    const first = await scanner.scan();
    assert.deepEqual(first.running.map(t => [t.key, t.agent, t.status, t.title, t.project, t.tool ?? '']).sort(), [
      ['deepseek:d-1', 'DeepSeek Harness', 'tool', 'DeepSeek 整理文档', 'ds', 'shell'],
      ['grok:g-main', 'Grok Build', 'tool', 'Grok 修登录页', 'grok-app', 'spawn_subagent'],
      ['pi:p-1', 'pi', 'tool', 'pi 跑测试', 'pi', 'bash'],
    ], '子会话（Grok session_kind=subagent、DeepSeek delegationDepth>0）不算单独的任务');
    assert.deepEqual(first.recent.map(t => [t.key, t.title, t.project]), [['grok:g-plain', '第一句话', 'grok-app']]);
    // 子代理是下一次扫描才挂上的（读了主会话才知道它的 id）
    const second = await scanner.scan();
    assert.equal(second.running.find(t => t.key === 'grok:g-main').subagents, 1);
    // 主会话三分钟没动，子代理还在动：不算「可能在等你」
    const ago = new Date(Date.now() - 180_000); fs.utimesSync(parent, ago, ago);
    fs.appendFileSync(child, grok({ sessionUpdate: 'tool_call_update', toolCallId: 'r1', status: 'completed' }) + '\n');
    const third = await scanner.scan();
    assert.deepEqual(third.running.filter(t => t.kind === 'grok').map(t => [t.status, t.subagents]), [['tool', 1]]);
    // 子代理做完、主会话这一轮也结束：庆祝
    fs.appendFileSync(child, grok({ sessionUpdate: 'turn_completed', stop_reason: 'end_turn' }) + '\n');
    fs.appendFileSync(parent, [grok({ sessionUpdate: 'subagent_finished', child_session_id: 'g-child' }), grok({ sessionUpdate: 'tool_call_update', toolCallId: 's1', status: 'completed' }), grok({ sessionUpdate: 'turn_completed', stop_reason: 'end_turn' })].join('\n') + '\n');
    // DeepSeek 要你批准：直接是在等你（报在 needsYou）；pi 用户中断不庆祝
    fs.appendFileSync(dsFile, frame([dsRow('approval/asked', { id: 'a1', callId: 'c1' })]));
    fs.appendFileSync(piFile, line({ type: 'message', timestamp: new Date().toISOString(), message: { role: 'assistant', stopReason: 'aborted', content: [] } }) + '\n');
    const fourth = await scanner.scan();
    assert.deepEqual([fourth.finished, fourth.needsYou, fourth.failed], [['grok:g-main'], ['deepseek:d-1'], []]);
    assert.deepEqual(fourth.running.map(t => [t.key, t.status]), [['deepseek:d-1', 'waiting']]);
  });

  await checkAsync('desk pet: scanner reads Antigravity conversations from its summary database (thinking, tool, waiting for approval, done, error); subagents skipped', async () => {
    // Antigravity 的数据：conversation_summaries.db 的运行状态 + 对话库最后几步（步骤状态编号见 antigravity.ts 的 STEP）
    const { DatabaseSync } = require('node:sqlite');
    const agy = path.join(root, 'antigravity-pet');
    fs.mkdirSync(path.join(agy, 'conversations'), { recursive: true });
    const stamp = ms => new Date(ms).toISOString().replace('T', ' ').replace('Z', '0000+00:00');
    const sum = new DatabaseSync(path.join(agy, 'conversation_summaries.db'));
    sum.exec('create table conversation_summaries (conversation_id text primary key, title text, workspace_uris text, status text, nesting_depth integer, killed numeric, last_modified_time datetime, last_user_input_time datetime)');
    const put = (id, title, status, nesting = 0) => sum.prepare('insert or replace into conversation_summaries values (?, ?, ?, ?, ?, 0, ?, ?)').run(id, title, JSON.stringify([require('node:url').pathToFileURL(path.join(root, 'agy-app')).href]), status, nesting, stamp(Date.now()), stamp(Date.now() - 30000));
    const steps = (id, list) => {
      const db = new DatabaseSync(path.join(agy, 'conversations', id + '.db'));
      db.exec('create table if not exists steps (idx integer primary key, step_type integer, status integer, metadata blob); delete from steps;');
      list.forEach(([type, status], idx) => db.prepare('insert into steps (idx, step_type, status) values (?, ?, ?)').run(idx, type, status));
      db.close();
    };
    const A = 'aaaaaaaa-1111-4000-8000-000000000001', B = 'bbbbbbbb-1111-4000-8000-000000000002', C = 'cccccccc-1111-4000-8000-000000000003';
    put(A, '修首页的额度卡片', 'CASCADE_RUN_STATUS_RUNNING'); steps(A, [[14, 3], [15, 8]]);
    put(B, '跑测试', 'CASCADE_RUN_STATUS_RUNNING'); steps(B, [[14, 3], [15, 3], [132, 2]]);
    put(C, '子代理', 'CASCADE_RUN_STATUS_RUNNING', 1); steps(C, [[15, 8]]);
    const scanner = new activity.ActivityScanner({ claude: path.join(root, 'none'), codex: path.join(root, 'none'), codexIndex: path.join(root, 'none.jsonl'), antigravity: agy });
    assert.ok(scanner.watchRoots().includes(agy));
    const first = await scanner.scan();
    assert.deepEqual(first.running.map(t => [t.key, t.status, t.agent, t.project]).sort(), [[`antigravity:${A}`, 'thinking', 'Antigravity', 'agy-app'], [`antigravity:${B}`, 'tool', 'Antigravity', 'agy-app']], '子代理不单独算');
    assert.equal(first.running.find(t => t.id === A).title, '修首页的额度卡片');
    // A 要你批准一个命令；B 做完了
    steps(A, [[14, 3], [15, 3], [132, 9]]);
    put(B, '跑测试', 'CASCADE_RUN_STATUS_IDLE'); steps(B, [[14, 3], [15, 3], [132, 3], [15, 3]]);
    const second = await scanner.scan();
    assert.deepEqual([second.finished, second.needsYou, second.running.map(t => [t.id, t.status])], [[`antigravity:${B}`], [`antigravity:${A}`], [[A, 'waiting']]]);
    assert.deepEqual(second.recent.map(t => t.id), [B], '刚做完的在「刚完成」里');
    // A 出错停下：报 failed，不庆祝
    put(A, '修首页的额度卡片', 'CASCADE_RUN_STATUS_IDLE'); steps(A, [[14, 3], [15, 3], [132, 3], [15, 7]]);
    const third = await scanner.scan();
    assert.deepEqual([third.failed, third.finished, third.running], [[`antigravity:${A}`], [], []]);
    // 摘要库 last_modified_time 超过 12 分钟没刷新、但对话库仍在写，或 not_fully_idle=1 / 子代理在跑：不会漏识别
    sum.exec('alter table conversation_summaries add column not_fully_idle integer default 0; alter table conversation_summaries add column parent_conversation_id text;');
    sum.prepare('update conversation_summaries set status = ?, last_modified_time = ? where conversation_id = ?').run('CASCADE_RUN_STATUS_RUNNING', stamp(Date.now() - 12 * 60_000), A);
    steps(A, [[14, 3], [15, 3], [132, 2]]);
    sum.prepare('update conversation_summaries set status = ?, not_fully_idle = 0, last_modified_time = ? where conversation_id = ?').run('CASCADE_RUN_STATUS_IDLE', stamp(Date.now() - 120_000), B);
    sum.prepare('update conversation_summaries set status = ?, parent_conversation_id = ?, last_modified_time = ? where conversation_id = ?').run('CASCADE_RUN_STATUS_RUNNING', B, stamp(Date.now()), C);
    steps(C, [[15, 8]]);
    const fourth = await scanner.scan();
    assert.deepEqual(fourth.running.map(t => [t.id, t.status, t.subagents]).sort((x, y) => x[0].localeCompare(y[0])), [[A, 'tool', undefined], [B, 'tool', 1]], '长回合按对话库实时改动时间算在跑，后台子代理归入主对话');
    // Antigravity CLI 目录（antigravityCli）与 ask_question 提问卡片提取
    const agyCli = path.join(root, 'antigravity-cli-pet');
    fs.mkdirSync(path.join(agyCli, 'conversations'), { recursive: true });
    const varint = n => { const out = []; let v = BigInt(n); do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b); } while (v); return Buffer.from(out); };
    const bytes = (no, buf) => Buffer.concat([varint(no * 8 + 2), varint(buf.length), buf]);
    const pStr = (no, s) => bytes(no, Buffer.from(s, 'utf8'));
    const pMsg = (no, ...parts) => bytes(no, Buffer.concat(parts));
    const D = 'dddddddd-1111-4000-8000-000000000004';
    const cliSum = new DatabaseSync(path.join(agyCli, 'conversation_summaries.db'));
    cliSum.exec('create table conversation_summaries (conversation_id text primary key, title text, workspace_uris text, status text, nesting_depth integer, killed numeric, last_modified_time datetime, last_user_input_time datetime)');
    cliSum.prepare('insert into conversation_summaries values (?, ?, ?, ?, ?, 0, ?, ?)').run(D, 'CLI 架构确认', JSON.stringify([require('node:url').pathToFileURL(path.join(root, 'cli-app')).href]), 'CASCADE_RUN_STATUS_RUNNING', 0, '0001-01-01 00:00:00+00:00', '0001-01-01 00:00:00+00:00');
    const cliDb = new DatabaseSync(path.join(agyCli, 'conversations', D + '.db'));
    cliDb.exec('create table steps (idx integer primary key, step_type integer, status integer, metadata blob);');
    const askMeta = pMsg(4, pStr(1, 'call_ask_1'), pStr(2, 'ask_question'), pStr(3, JSON.stringify({ questions: [{ question: '使用哪种存储方案？', options: ['SQLite', 'JSONL'], is_multi_select: false }] })));
    cliDb.prepare('insert into steps (idx, step_type, status, metadata) values (?, ?, ?, ?)').run(0, 14, 3, null);
    cliDb.prepare('insert into steps (idx, step_type, status, metadata) values (?, ?, ?, ?)').run(1, 132, 9, askMeta);
    cliDb.close();
    cliSum.close();
    const cliScanner = new activity.ActivityScanner({ claude: path.join(root, 'none'), codex: path.join(root, 'none'), codexIndex: path.join(root, 'none.jsonl'), antigravity: agy, antigravityCli: agyCli });
    assert.ok(cliScanner.watchRoots().includes(agyCli));
    const fifth = await cliScanner.scan();
    const cliTask = fifth.running.find(t => t.id === D);
    assert.ok(cliTask, '扫描到 antigravityCli 目录的会话');
    assert.equal(cliTask.tool, 'ask_question');
    assert.deepEqual(cliTask.ask?.questions, [{ header: '', question: '使用哪种存储方案？', options: [{ label: 'SQLite', description: '' }, { label: 'JSONL', description: '' }], multi: false }]);
    sum.close();
  });

  check('desk pet: settings are normalized, defaults keep the pet off', () => {
    const prefs = readPrefs();
    assert.equal(prefs.deskPet, false, '默认关闭');
    assert.deepEqual([prefs.deskPetKind, prefs.deskPetScale, prefs.deskPetOpacity, prefs.deskPetOnTop, prefs.deskPetAccount, prefs.deskPetFidget, prefs.deskPetBadge, prefs.deskPetPos], ['squirrel', 2, 100, true, '', true, true, null]);
    assert.deepEqual(model.normalizeDeskPet({ deskPet: 'yes', deskPetKind: '../evil', deskPetScale: 9, deskPetOpacity: 5, deskPetOnTop: 0, deskPetAccount: 42, deskPetFidget: false, deskPetBadge: undefined, deskPetPos: { x: 'a', y: 1 } }),
      { deskPet: false, deskPetKind: 'squirrel', deskPetScale: 2, deskPetOpacity: 30, deskPetOnTop: true, deskPetAccount: '', deskPetFidget: false, deskPetBadge: true, deskPetPos: null });
    assert.deepEqual(model.normalizeDeskPet({ deskPetKind: 'pet-0a1b2c3d', deskPetScale: '3', deskPetOpacity: 85.4, deskPetPos: { x: 100.6, y: -200.2 } }), { deskPetKind: 'pet-0a1b2c3d', deskPetScale: 3, deskPetOpacity: 85, deskPetPos: { x: 101, y: -200 } });
    // 连续滑块缩放：1～8，按 0.25 步进对齐；越界或非法值回退默认 2
    assert.deepEqual([1, 1.25, 3.5, 3.6, '4.75', 6, 8, 8.25, 0.5, -1, true, '', null, 'big'].map(v => model.normalizeDeskPet({ deskPetScale: v }).deskPetScale),
      [1, 1.25, 3.5, 3.5, 4.75, 6, 8, 2, 2, 2, 2, 2, 2, 2]);
    assert.deepEqual(model.normalizeDeskPet({ theme: 'dark' }), {}, '不认识的字段不动');
    // 动画帧率：默认 30，只认 30 / 60 / 120
    assert.equal(prefs.deskPetFps, 30, '帧率默认 30');
    assert.deepEqual([30, 60, 120, '60', 300, 0, 'fast', null].map(v => model.normalizeDeskPet({ deskPetFps: v }).deskPetFps), [30, 60, 120, 60, 30, 30, 30, 30]);
    assert.equal(prefs.deskPetMini, false, '极简模式默认关');
    assert.equal(prefs.deskPetSound, true, '提示音默认开');
    assert.deepEqual(model.normalizeDeskPet({ deskPetSound: 0 }), { deskPetSound: true }, '只有明确的 false 才算关');
    assert.deepEqual(model.normalizeDeskPet({ deskPetSound: false }), { deskPetSound: false });
    assert.deepEqual(model.normalizeDeskPet({ deskPetMini: 'true' }), { deskPetMini: false });
    assert.deepEqual(model.normalizeDeskPet({ deskPetMini: true }), { deskPetMini: true });
    // 音量、单独关掉的提示音、问题卡片
    assert.deepEqual([prefs.deskPetVolume, prefs.deskPetMute, prefs.deskPetAsk], [70, [], true]);
    assert.deepEqual(model.normalizeDeskPet({ deskPetVolume: 140, deskPetMute: ['ask', 'nope', 'done', 'ask'], deskPetAsk: 0 }), { deskPetVolume: 100, deskPetMute: ['done', 'ask'], deskPetAsk: true });
    assert.deepEqual(model.normalizeDeskPet({ deskPetVolume: 'x', deskPetMute: 'done', deskPetAsk: false }), { deskPetVolume: 70, deskPetMute: [], deskPetAsk: false });
    assert.deepEqual(model.normalizeDeskPet({ deskPetVolume: -3.4 }), { deskPetVolume: 0 });
  });

  check('desk pet: the question card sits in the bottom-right corner and steps around the pet', () => {
    const work = { x: 0, y: 0, width: 1920, height: 1040 }, box = { width: 332, height: 200 };
    assert.deepEqual([1032, 720, 200].map(height => model.askMaxHeight({ x: 0, y: 0, width: 1200, height })), [640, 504, 200], '卡片最高占屏幕可用高度七成、不超过 640');
    assert.deepEqual(model.askBounds(box, work, null), { x: 1576, y: 828, width: 332, height: 200 }, '右下角，留 12 像素');
    assert.deepEqual(model.askBounds(box, work, { x: 100, y: 900, width: 144, height: 112 }), { x: 1576, y: 828, width: 332, height: 200 }, '宠物在别处：不动');
    // 宠物就在右下角：挪到它头顶
    assert.deepEqual(model.askBounds(box, work, { x: 1700, y: 900, width: 144, height: 112 }), { x: 1576, y: 692, width: 332, height: 200 });
    // 头顶放不下（卡片很高）：放到宠物左边
    assert.deepEqual(model.askBounds({ width: 332, height: 990 }, work, { x: 1700, y: 300, width: 144, height: 112 }), { x: 1360, y: 38, width: 332, height: 990 });
    // 副屏、卡片比屏幕还大：收进屏幕
    assert.deepEqual(model.askBounds({ width: 900, height: 900 }, { x: 1920, y: 0, width: 800, height: 600 }, null), { x: 1932, y: 12, width: 776, height: 576 });
  });

  check('desk pet: custom sounds — audio files are recognized by their header, copied in, listed and removed', () => {
    const sounds = require('../build/core/pet-sound-file');
    const hex = text => Buffer.from(text, 'hex');
    assert.equal(sounds.audioType(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1')), 'wav');
    assert.equal(sounds.audioType(Buffer.from('ID3\x04\x00', 'latin1')), 'mp3');
    assert.equal(sounds.audioType(hex('fffb9064')), 'mp3', '没有 ID3 的 MP3 帧');
    assert.equal(sounds.audioType(Buffer.from('OggS\x00\x02', 'latin1')), 'ogg');
    assert.equal(sounds.audioType(Buffer.from('fLaC\x00\x00', 'latin1')), 'flac');
    assert.equal(sounds.audioType(Buffer.from('\x00\x00\x00\x20ftypM4A \x00', 'latin1')), 'm4a');
    assert.equal(sounds.audioType(Buffer.from('<html><script>', 'latin1')), null);
    assert.equal(sounds.audioType(hex('89504e470d0a1a0a')), null, '图片不算');
    const dir = path.join(root, 'sound-src'); fs.mkdirSync(dir, { recursive: true });
    const wav = path.join(dir, 'ding.wav'), fake = path.join(dir, 'fake.mp3'), huge = path.join(dir, 'huge.wav');
    fs.writeFileSync(wav, Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1'), Buffer.alloc(64)]));
    fs.writeFileSync(fake, 'not audio at all');
    fs.writeFileSync(huge, Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVE', 'latin1'), Buffer.alloc(sounds.SOUND_FILE_MAX)]));
    assert.deepEqual(sounds.SOUND_KINDS, ['done', 'ask', 'waiting', 'error', 'empty']);
    assert.deepEqual(sounds.listPetSounds(), {});
    assert.throws(() => sounds.importPetSound('done', fake), /不是 WAV、MP3、OGG、FLAC 或 M4A 音频/);
    assert.throws(() => sounds.importPetSound('done', huge), /超过 2 MB/);
    assert.throws(() => sounds.importPetSound('../x', wav), /不认识的提示音/);
    assert.throws(() => sounds.importPetSound('done', dir), /不是普通文件/);
    const item = sounds.importPetSound('ask', wav);
    assert.deepEqual([item.name, item.type, item.size], ['ding.wav', 'wav', 80]);
    fs.rmSync(wav);
    const data = sounds.petSoundData('ask');
    assert.equal(data.type, 'audio/wav'); assert.equal(data.data.length, 80, '用的是复制进来的那份，原文件删了也能放');
    assert.deepEqual(Object.keys(sounds.listPetSounds()), ['ask']);
    assert.ok(fs.existsSync(path.join(process.env.TOKENPULSE_DATA_DIR, 'pet-sounds', 'ask.wav')));
    // 同一种换成别的格式：旧文件删掉
    const ogg = path.join(dir, 'b.ogg'); fs.writeFileSync(ogg, Buffer.from('OggS\x00\x02rest', 'latin1'));
    assert.equal(sounds.importPetSound('ask', ogg).type, 'ogg');
    assert.equal(fs.existsSync(path.join(process.env.TOKENPULSE_DATA_DIR, 'pet-sounds', 'ask.wav')), false);
    assert.equal(sounds.petSoundData('done'), null, '没换过的');
    assert.equal(sounds.petSoundData('nope'), null);
    assert.equal(sounds.removePetSound('ask'), true);
    assert.equal(sounds.removePetSound('ask'), false);
    assert.deepEqual(sounds.listPetSounds(), {});
  });

  check('desk pet: read-only source files (zip, cloud drive, shared folder) can still be replaced and reset to default', () => {
    // Windows 上 copyFile 会把只读属性带进数据目录，以前「恢复默认」报 EPERM、界面却说「演示模式下不能更改」
    const sounds = require('../build/core/pet-sound-file');
    const packs = require('../build/core/pet-pack');
    const writable = file => { try { fs.accessSync(file, fs.constants.W_OK); return true; } catch { return false; } };
    const dir = path.join(root, 'readonly-src'); fs.mkdirSync(dir, { recursive: true });
    const mp3 = path.join(dir, 'bell.mp3'), mp3b = path.join(dir, 'bell2.mp3');
    fs.writeFileSync(mp3, Buffer.from('ID3\x04\x00 first', 'latin1')); fs.writeFileSync(mp3b, Buffer.from('ID3\x04\x00 second', 'latin1'));
    fs.chmodSync(mp3, 0o444); fs.chmodSync(mp3b, 0o444);
    const copy = path.join(process.env.TOKENPULSE_DATA_DIR, 'pet-sounds', 'done.mp3');
    sounds.importPetSound('done', mp3);
    assert.equal(writable(copy), true, '复制进来的副本是可写的');
    // 旧版本留下的只读副本：同格式再换一个能覆盖，恢复默认能删
    fs.chmodSync(copy, 0o444);
    sounds.importPetSound('done', mp3b);
    assert.equal(fs.readFileSync(copy, 'latin1').endsWith('second'), true);
    fs.chmodSync(copy, 0o444);
    assert.equal(sounds.removePetSound('done'), true);
    assert.equal(fs.existsSync(copy), false);
    assert.deepEqual(sounds.listPetSounds(), {});
    // 五种提示音都一样：旧版本留下的只读副本，升级后直接「恢复默认」或换成别的格式就行，不用用户先去改文件属性
    const wav = path.join(dir, 'bell.wav'); fs.writeFileSync(wav, Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1'), Buffer.alloc(16)]));
    for (const kind of sounds.SOUND_KINDS) {
      sounds.importPetSound(kind, mp3);
      fs.chmodSync(path.join(process.env.TOKENPULSE_DATA_DIR, 'pet-sounds', `${kind}.mp3`), 0o444);
    }
    for (const kind of ['done', 'ask', 'waiting']) assert.equal(sounds.removePetSound(kind), true, kind);
    for (const kind of ['error', 'empty']) assert.equal(sounds.importPetSound(kind, wav).type, 'wav', kind);
    assert.deepEqual(fs.readdirSync(path.join(process.env.TOKENPULSE_DATA_DIR, 'pet-sounds')).sort(), ['empty.wav', 'error.wav', 'sounds.json'], '只读的 mp3 副本都删掉了');
    for (const kind of ['error', 'empty']) sounds.removePetSound(kind);
    assert.deepEqual(sounds.listPetSounds(), {});
    // 自定义宠物同理：只读的图片导入后能删掉
    const folder = path.join(root, 'readonly-pet'); fs.mkdirSync(folder, { recursive: true });
    const idle = path.join(folder, 'idle.png');
    fs.writeFileSync(idle, Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(32)]));
    fs.writeFileSync(path.join(folder, 'pet.json'), JSON.stringify({ name: '只读的猫', states: { idle: 'idle.png' } }));
    fs.chmodSync(idle, 0o444);
    const pack = packs.importPetPack(folder);
    const stored = path.join(packs.petsDir(), pack.id, 'idle.png');
    assert.equal(writable(stored), true);
    fs.chmodSync(stored, 0o444); // 旧版本导入的
    assert.equal(packs.removePetPack(pack.id), true);
    assert.equal(fs.existsSync(path.join(packs.petsDir(), pack.id)), false);
    for (const file of [mp3, mp3b, idle]) fs.chmodSync(file, 0o666);
  });

  check('desk pet: flinging, the four-edge mini mode and the jump into it', () => {
    const work = { x: 0, y: 0, width: 1920, height: 1040 }, size = model.petWindowSize(2), sprite = { width: 144, height: 112 };
    // 松手速度：最后一个点和它之前 40～120 毫秒的点
    const trail = [{ x: 0, y: 0, t: 0 }, { x: 40, y: 0, t: 20 }, { x: 100, y: 10, t: 50 }, { x: 160, y: 20, t: 80 }];
    const v = model.releaseVelocity(trail, 90);
    assert.ok(Math.abs(v.x - 2) < 1e-9 && Math.abs(v.y - 1 / 3) < 1e-9, `用 t=80 和 t=20 的点算，实际 ${JSON.stringify(v)}`);
    assert.deepEqual(model.releaseVelocity(trail, 200), { x: 0, y: 0 }, '停了一会儿才松手：只是放下');
    assert.deepEqual(model.releaseVelocity([{ x: 0, y: 0, t: 0 }, { x: 10, y: 0, t: 50 }], 55), { x: 0, y: 0 }, '太慢不算甩');
    assert.deepEqual(model.releaseVelocity([{ x: 0, y: 0, t: 0 }], 5), { x: 0, y: 0 }, '只有一个点');
    const fast = model.releaseVelocity([{ x: 0, y: 0, t: 0 }, { x: 0, y: 1000, t: 50 }], 50);
    assert.ok(Math.abs(Math.hypot(fast.x, fast.y) - 4) < 1e-9, '太快的按上限算');
    // 甩出去：越来越慢、停在屏幕里；轻轻碰边弹回来；用力撞哪条边就停在那条边
    const box = { minX: 0, maxX: work.width - size.width, minY: 0, maxY: work.height - size.height };
    const slide = model.flingPath({ x: 500, y: 400 }, { x: 1, y: 0 }, box);
    assert.equal(slide.edge, null);
    assert.ok(slide.points.length > 5 && slide.points.length <= 150);
    const steps = slide.points.map((p, i) => p.x - (i ? slide.points[i - 1].x : 500));
    for (let i = 1; i < steps.length; i++) assert.ok(steps[i] <= steps[i - 1] + 1, '一帧比一帧慢（取整差一像素）');
    assert.ok(steps[steps.length - 1] < steps[0] / 4, '最后慢下来');
    const bounce = model.flingPath({ x: 20, y: 400 }, { x: -0.65, y: 0 }, box);
    assert.ok(bounce.points.some(p => p.x === 0), '碰到左边');
    assert.ok(bounce.points[bounce.points.length - 1].x > 0, '弹回来一点');
    assert.equal(bounce.edge, null, '撞上时已经慢了：不贴边');
    for (const p of model.flingPath({ x: 900, y: 500 }, { x: 0.5, y: 3 }, box).points) assert.ok(p.y >= box.minY && p.y <= box.maxY, '一直在屏幕里');
    const hit = model.flingPath({ x: 1500, y: 400 }, { x: 3, y: 0 }, box);
    assert.equal(hit.edge, 'right'); assert.equal(hit.points[hit.points.length - 1].x, box.maxX);
    const last = r => r.points[r.points.length - 1];
    const left = model.flingPath({ x: 300, y: 400 }, { x: -3, y: 0 }, box), up = model.flingPath({ x: 900, y: 300 }, { x: 0, y: -3 }, box), down = model.flingPath({ x: 900, y: 600 }, { x: 0.2, y: 3 }, box);
    assert.deepEqual([left.edge, last(left).x], ['left', box.minX]);
    assert.deepEqual([up.edge, last(up).y], ['top', box.minY]);
    assert.deepEqual([down.edge, last(down).y], ['bottom', box.maxY]);
    assert.equal(model.flingPath({ x: 1200, y: 400 }, { x: 0, y: 0 }, box).points.length, 0, '没有速度不动');
    // 极简模式：窗口贴屏幕右边（整个窗口还在这块屏幕里），高度跟着原来的位置
    const mini = model.miniBounds({ x: 500, y: 600 }, size, work);
    assert.deepEqual(mini, { x: 1920 - 240, y: 600 - 142, width: 240, height: 142 });
    assert.equal(model.miniBounds(null, size, work).x, 1680);
    // 左边贴左边、高度不变；上下边贴着边、横着的位置不变（整个窗口都还在屏幕里）
    assert.deepEqual(model.miniBounds({ x: 500, y: 600 }, size, work, 'left'), { x: 0, y: 600 - 142, width: 240, height: 142 });
    assert.deepEqual(model.miniBounds({ x: 500, y: 600 }, size, work, 'top'), { x: 500 - 120, y: 0, width: 240, height: 142 });
    assert.deepEqual(model.miniBounds({ x: 500, y: 600 }, size, work, 'bottom'), { x: 500 - 120, y: 1040 - 142, width: 240, height: 142 });
    assert.equal(model.miniBounds({ x: 5, y: 600 }, size, work, 'top').x, 0, '横着也不出屏幕');
    // 气泡、问题卡片按露出来的那截估：左右边露出大约半个画面宽
    const win = model.miniBounds({ x: 500, y: 600 }, size, work);
    const right = model.miniSpriteBox('right', win, work, sprite), leftBox = model.miniSpriteBox('left', model.miniBounds({ x: 500, y: 600 }, size, work, 'left'), work, sprite);
    assert.equal(right.x + right.width / 2, 1920 - 36, '气泡对着探出来的那截');
    assert.equal(leftBox.x + leftBox.width / 2, 36);
    assert.equal(right.y + right.height, win.y + win.height);
    const bottomBox = model.miniSpriteBox('bottom', model.miniBounds({ x: 500, y: 600 }, size, work, 'bottom'), work, sprite);
    assert.ok(bottomBox.x + bottomBox.width / 2 === 500 && bottomBox.y < 1040 && bottomBox.y + bottomBox.height > 1040, '下边：画面一截在屏幕底边下面');
    const topBox = model.miniSpriteBox('top', model.miniBounds({ x: 500, y: 600 }, size, work, 'top'), work, sprite);
    assert.ok(topBox.x + topBox.width / 2 === 500 && topBox.y >= 0 && topBox.y < 112, '上边：倒挂着的头在屏幕顶边下面');
    const { tuck, peek } = model.MINI_POSE;
    assert.ok(tuck.show < peek.show && peek.show < 1, '平时只探出头，鼠标移上来探出更多，但不整个出来');
    assert.ok(tuck.tilt > peek.tilt && peek.tilt > 0, '躲着的时候歪得多（只有头探出来），探出来时身子直一些');
    assert.deepEqual(model.miniPose('left'), { edge: 'left', ...model.MINI_POSE });
    for (const edge of ['top', 'bottom']) {
      const pose = model.miniPose(edge);
      assert.equal(pose.edge, edge);
      assert.ok(pose.tuck.show < pose.peek.show && pose.peek.show < 1 && pose.tuck.tilt === 0, `${edge}：不歪，露出的身高探头时多一些`);
    }
    // 松手时伸出了哪条边
    const at = (x, y) => ({ x, y, width: 240, height: 142 });
    assert.equal(model.edgeReached(model.petBounds(null, size, work), sprite, work), null, '默认位置（站在屏幕右下角）不算贴边');
    assert.equal(model.edgeReached(at(1920 - 240 + 40, 300), sprite, work), 'right', '拖得伸出屏幕右边：贴边');
    assert.equal(model.edgeReached(at(1920 - 240 + 4, 300), sprite, work), null, '离右边还远');
    assert.equal(model.edgeReached(at(-40, 300), sprite, work), 'left');
    assert.equal(model.edgeReached(at(0, 300), sprite, work), null, '贴着左边放下（宠物离边还有一截）不算');
    assert.equal(model.edgeReached(at(800, -30), sprite, work), 'top', '宠物头顶拖过屏幕顶边');
    assert.equal(model.edgeReached(at(800, 0), sprite, work), null, '窗口顶着屏幕顶边（宠物下面还有提示条的空）不算');
    assert.equal(model.edgeReached(at(800, 1040 - 142), sprite, work), null, '站在屏幕底边上不算');
    assert.equal(model.edgeReached(at(800, 1040 - 142 + 20), sprite, work), null, '往下沉一点点也不算');
    assert.equal(model.edgeReached(at(800, 1040 - 142 + 40), sprite, work), 'bottom', '沉进去四分之一个身高：贴下边');
    assert.equal(model.edgeReached(at(1920 - 240 + 80, 1040 - 142 + 30), sprite, work), 'right', '角上：取伸出去多的那条边');
    assert.deepEqual(model.normalizeDeskPet({ deskPetEdge: 'top' }), { deskPetEdge: 'top' });
    assert.deepEqual(model.normalizeDeskPet({ deskPetEdge: 'middle' }), { deskPetEdge: 'right' }, '不认识的边按右边');
    // 跳过去：两头准、中间高
    const from = { x: 100, y: 500 }, to = { x: 400, y: 500 };
    assert.deepEqual(model.jumpPoint(from, to, 0, 80), from); assert.deepEqual(model.jumpPoint(from, to, 1, 80), to);
    assert.deepEqual(model.jumpPoint(from, to, 0.5, 80), { x: 250, y: 420 }, '最高处比两头高 arc');
    assert.deepEqual(model.jumpPoint(from, to, 3, 80), to, 'u 超出范围按 1 算');
  });

  check('desk pet: which quota the pet shows, and when it sleeps', () => {
    const title = a => 'T-' + a.kind;
    const snapshot = { accounts: [
      { kind: 'claude', key: 'acc-a', five: { used: 30, pressure: 'none' }, week: { used: 62, pressure: 'none' } },
      { kind: 'chatgpt', key: 'acc-b', five: { used: 5, pressure: 'high' }, week: { used: 20, pressure: 'none' } },
      { kind: 'grok', key: 'acc-c', five: null, week: { used: 140 } },
      { kind: 'claude', key: 'acc-d', five: null, week: null },
    ] };
    assert.deepEqual(model.petQuota(snapshot, '', title), { quota: 38, mood: 'ok', account: 'T-claude', accountId: 'acc-a', windows: [{ id: 'five', left: 70, mood: 'ok' }, { id: 'week', left: 38, mood: 'ok' }] }, '默认第一个账号；剩余按用得多的那个窗口');
    assert.deepEqual(model.petQuota(snapshot, 'acc-b', title), { quota: 80, mood: 'tight', account: 'T-chatgpt', accountId: 'acc-b', windows: [{ id: 'five', left: 95, mood: 'tight' }, { id: 'week', left: 80, mood: 'ok' }] }, '压力高就紧张，哪怕还剩很多');
    assert.equal(model.petQuota(snapshot, 'acc-c', title).mood, 'empty');
    assert.equal(model.petQuota(snapshot, 'acc-c', title).quota, 0, '超过 100% 按 100 算');
    assert.deepEqual(model.petQuota(snapshot, 'acc-c', title).windows, [{ id: 'week', left: 0, mood: 'empty' }], '没有 5 小时窗口的账号只给周额度');
    assert.equal(model.petQuota(snapshot, 'acc-d', title).accountId, 'acc-a', '指定的账号没有额度数据：回到第一个');
    assert.deepEqual(model.petQuota({ accounts: [{ kind: 'claude', week: { used: 88, pressure: 'none' } }] }, '', title).mood, 'tight', '剩不到 15% 也算紧张');
    assert.deepEqual(model.petQuota(null, '', title), { quota: null, mood: 'ok', account: '', accountId: '' });
    // 没指定账号：跟着正在用的——有任务在跑的那家、它的 CLI 当前登录的账号
    const many = { accounts: [
      { kind: 'claude', key: 'k-c1', accountId: 'claude:one', five: { used: 10 }, week: { used: 10 } },
      { kind: 'claude', key: 'k-c2', accountId: 'claude:two', five: { used: 50 }, week: { used: 20 } },
      { kind: 'chatgpt', key: 'k-g1', accountId: 'chatgpt:one', five: { used: 70 }, week: { used: 30 } },
      { kind: 'chatgpt', key: 'k-g2', accountId: 'chatgpt:two', five: null, week: null },
    ] };
    const pick = (pickId, using) => model.pickPetAccount(many.accounts, pickId, using)?.key;
    assert.equal(pick('', { kinds: ['claude'], current: { claude: 'claude:two' } }), 'k-c2', 'Claude Code 在跑：用 Claude 当前登录的账号');
    assert.equal(pick('', { kinds: ['chatgpt', 'claude'], current: { claude: 'claude:two', chatgpt: 'chatgpt:one' } }), 'k-g1', 'Codex 最近有动静：用 ChatGPT 当前登录的');
    assert.equal(pick('', { kinds: ['chatgpt'], current: { chatgpt: 'chatgpt:two' } }), 'k-g1', '当前登录的那个没有额度数据：用那家第一个有数据的');
    assert.equal(pick('', { kinds: ['chatgpt'], current: {} }), 'k-g1', '不知道谁登录着：用那家第一个');
    assert.equal(pick('', { kinds: [], current: { claude: 'claude:two' } }), 'k-c2', '没有任务：排第一的那家，优先它当前登录的');
    assert.equal(pick('', undefined), 'k-c1', '什么都不知道：排第一的账号');
    assert.equal(pick('k-g1', { kinds: ['claude'], current: { claude: 'claude:two' } }), 'k-g1', '手动指定的优先');
    assert.equal(pick('k-g2', { kinds: ['claude'], current: { claude: 'claude:two' } }), 'k-c2', '指定的没有额度数据：回到跟着正在用的');
    assert.equal(model.petQuota(many, '', title, { kinds: ['chatgpt'], current: { chatgpt: 'chatgpt:one' } }).accountId, 'k-g1');
    assert.equal(model.pickPetAccount([], '', { kinds: ['claude'], current: {} }), undefined);
    const busy = { running: [{}], recent: [], finished: [], at: 0 };
    assert.equal(model.petMode(busy, 9999), 'work', '有任务在跑就干活，不睡');
    assert.equal(model.petMode(null, model.SLEEP_AFTER_SECONDS - 1), 'idle');
    assert.equal(model.petMode({ running: [], recent: [], finished: [], at: 0 }, model.SLEEP_AFTER_SECONDS), 'sleep');
  });

  check('desk pet: window placement keeps the pet on screen; the speech bubble sits above it (or beside it at the top edge)', () => {
    assert.deepEqual(model.petWindowSize(2), { width: 240, height: 142 });
    assert.deepEqual(model.petWindowSize(3), { width: 240, height: 198 });
    assert.deepEqual(model.petWindowSize(1), { width: 240, height: 86 });
    assert.deepEqual(model.petWindowSize(3.5), { width: 276, height: 226 });
    assert.deepEqual(model.petWindowSize(4), { width: 312, height: 254 });
    assert.deepEqual(model.petWindowSize(8), { width: 600, height: 478 });
    const work = { x: 0, y: 0, width: 1920, height: 1040 }, size = model.petWindowSize(2);
    const home = model.petBounds(null, size, work);
    assert.deepEqual(home, { x: 1920 - 240 - 12, y: 1040 - 142 - 4, width: 240, height: 142 }, '默认右下角');
    assert.deepEqual(model.anchorOf(model.petBounds({ x: 500, y: 600 }, size, work)), { x: 500, y: 600 }, '脚下中点放回原处');
    assert.deepEqual(model.petBounds({ x: 99999, y: -50 }, size, work), { x: 1680, y: 0, width: 240, height: 142 }, '拖出屏幕外的拉回来');
    assert.deepEqual(model.petBounds({ x: -1000, y: 500 }, size, { x: -1920, y: 0, width: 1920, height: 1080 }), { x: -1120, y: 358, width: 240, height: 142 }, '左边的副屏是负坐标');
    // dragging: where the cursor sits in the window when the pet asks to be held by a grip point (stage fractions)
    assert.deepEqual(model.gripOffset(size, { width: 144, height: 112 }, { x: 0.5, y: 7 / 224 }), { dx: 120, dy: 34 }, '拎着后领：光标在窗口里的位置');
    assert.deepEqual(model.parseGrip({ x: 0.5, y: 0.03 }), { x: 0.5, y: 0.03 });
    for (const bad of [null, 1, [0.5, 0.1], { x: '0.5', y: 0 }, { x: NaN, y: 0 }, { x: 0.5, y: 9 }]) assert.equal(model.parseGrip(bad), null, `不合法的 grip：${JSON.stringify(bad)}`);
    const sprite = { width: 144, height: 112 }, box = { width: 236, height: 130 };
    // 气泡外沿每边 6 像素（描边和投影），尾巴那一边再加 12
    assert.deepEqual(model.bubbleBounds(home, sprite, box, work), { x: 1664, y: 787, width: 248, height: 154, side: 'down', at: 124 }, '默认在宠物头顶，尾巴朝下指着宠物中间');
    // 知道头顶在哪：尾巴尖（窗口底边往上 6 像素）停在头顶上方 3 像素；头比平时的位置低就还放原处
    const head = model.bubbleBounds(home, sprite, box, work, { x: 1790, y: home.y + 34 });
    assert.deepEqual([head.side, head.y + head.height - model.BUBBLE_EDGE, head.x + head.at], ['down', home.y + 34 - 3, 1790], '尾巴停在头顶上方、对着头');
    assert.equal(model.bubbleBounds(home, sprite, box, work, { x: 1788, y: home.y + 90 }).y, 787, '头低的宠物不往下挪');
    const edge = model.bubbleBounds({ x: 1680, y: 600, width: 240, height: 142 }, sprite, box, work);
    assert.deepEqual([edge.x, edge.side, edge.at], [1668, 'down', 132], '贴着屏幕右边：气泡收进屏幕，尾巴还是对着宠物');
    const top = model.bubbleBounds({ x: 900, y: 0, width: 240, height: 142 }, sprite, box, work);
    assert.deepEqual(top, { x: 1078, y: 4, width: 260, height: 142, side: 'left', at: 65 }, '贴着屏幕顶：放到宠物右边，尾巴在气泡左边');
    const corner = model.bubbleBounds({ x: 1680, y: 0, width: 240, height: 142 }, sprite, box, work);
    assert.deepEqual([corner.x, corner.side], [1482, 'right'], '右上角：放到左边，尾巴在气泡右边');
    assert.ok(model.bubbleBounds(home, sprite, { width: 236, height: 5000 }, work).height <= 1040 - 8, '比屏幕还高就收在可用区域里');
  });

  check('desk pet: custom pet folders are validated, imported as copies, listed and removed', () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4a00000000049454e44ae426082', 'hex');
    const gif = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');
    const folder = path.join(root, 'my-cat');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'idle.png'), png); fs.writeFileSync(path.join(folder, 'work.gif'), gif);
    const write = manifest => fs.writeFileSync(path.join(folder, 'pet.json'), JSON.stringify(manifest));
    assert.equal(packs.imageType(png), 'png'); assert.equal(packs.imageType(gif), 'gif');
    assert.equal(packs.imageType(Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1')), 'webp'); assert.equal(packs.imageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpeg');
    assert.equal(packs.imageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">')), null);
    assert.throws(() => packs.readPetFolder(path.join(root, 'nothing')), /没有 pet\.json/);
    write({ name: '我的猫', states: { work: 'work.gif' } }); assert.throws(() => packs.readPetFolder(folder), /至少要有 idle/);
    write({ name: '', states: { idle: 'idle.png' } }); assert.throws(() => packs.readPetFolder(folder), /名字/);
    write({ name: '我的猫', states: { idle: '../idle.png' } }); assert.throws(() => packs.readPetFolder(folder), /同一个文件夹/);
    write({ name: '我的猫', states: { idle: 'missing.png' } }); assert.throws(() => packs.readPetFolder(folder), /找不到/);
    fs.writeFileSync(path.join(folder, 'evil.png'), '<svg onload="alert(1)"></svg>');
    write({ name: '我的猫', states: { idle: 'evil.png' } }); assert.throws(() => packs.readPetFolder(folder), /不是 PNG、GIF、WebP 或 JPEG/, '扩展名是 png 也要看文件头');
    fs.writeFileSync(path.join(folder, 'huge.png'), Buffer.concat([png, Buffer.alloc(packs.PET_FILE_MAX)]));
    write({ name: '我的猫', states: { idle: 'huge.png' } }); assert.throws(() => packs.readPetFolder(folder), /超过 5 MB/);
    fs.writeFileSync(path.join(folder, 'pet.json'), '{nope'); assert.throws(() => packs.readPetFolder(folder), /不是有效的 JSON/);
    // 记事本等编辑器保存的 UTF-8 文件开头带 BOM：和 theme.json、desk.json 一样要能读
    fs.writeFileSync(path.join(folder, 'pet.json'), '﻿' + JSON.stringify({ name: '带 BOM 的猫', states: { idle: 'idle.png' } }));
    assert.equal(packs.readPetFolder(folder).name, '带 BOM 的猫', 'pet.json 带 UTF-8 BOM 也能导入');
    write({ name: '我的猫', author: '小明', states: { idle: 'idle.png', work: 'work.gif', dance: 'idle.png' } });
    const pack = packs.importPetPack(folder);
    assert.match(pack.id, /^pet-[a-f0-9]{8}$/);
    assert.deepEqual([pack.name, pack.author, pack.states], ['我的猫', '小明', { idle: 'idle.png', work: 'work.gif' }], '不认识的状态不收');
    assert.ok(path.resolve(packs.petsDir()).startsWith(path.resolve(root)), '复制到数据目录里');
    fs.rmSync(folder, { recursive: true, force: true });
    assert.deepEqual(packs.listPetPacks().map(p => p.id), [pack.id], '原文件夹删了照样能用');
    const images = packs.petPackImages(pack.id);
    assert.equal(images.name, '我的猫'); assert.match(images.images.idle, /^data:image\/png;base64,/); assert.match(images.images.work, /^data:image\/gif;base64,/);
    assert.equal(packs.petPackImages('../../etc'), null); assert.equal(packs.removePetPack('../data'), false); assert.equal(packs.removePetPack('pet-ffffffff'), false);
    assert.equal(packs.removePetPack(pack.id), true); assert.deepEqual(packs.listPetPacks(), []);
  });

  check('desk pet: when quota is tight the pets only sweat now and then, not all the time', () => {
    require('../renderer/pet-engine.js');
    const Pet = globalThis.PulsePet;
    const sweaty = g => g.c.includes('#9AD8FF');
    // 每秒 10 帧跑两分钟，记下每一段紧张的开始和长度
    const run = (name, ctx, ms = 120_000) => {
      const ctl = new Pet.Controller(name), spans = [];
      let on = null, frames = 0, sweatFrames = 0;
      for (let now = 1_000_000; now < 1_000_000 + ms; now += 100) {
        ctl.tick({ ...ctx, fidget: false }, now);
        const n = ctl.nervous;
        if (n && !on) on = { from: now }; else if (!n && on) { spans.push({ from: on.from, ms: now - on.from }); on = null; }
        frames++; if (sweaty(ctl.frame({ ...ctx, fidget: false }))) sweatFrames++;
      }
      return { spans, share: sweatFrames / frames };
    };
    for (const name of ['squirrel', 'hamster', 'octopus']) for (const state of ['idle', 'work']) {
      const ctx = { state, quota: 20, mood: 'tight', tasks: state === 'work' ? 1 : 0 };
      const { spans, share } = run(name, ctx);
      assert.ok(spans.length >= 3 && spans.length <= 6, `${name}/${state}：两分钟里紧张 3～6 次，实际 ${spans.length}`);
      assert.ok(spans[0].from - 1_000_000 <= 2600, '刚变紧张时很快来一次，让人看得出来');
      for (const span of spans) assert.ok(span.ms >= 2000 && span.ms <= 3100, `每次 2～3 秒，实际 ${span.ms}`);
      for (let i = 1; i < spans.length; i++) assert.ok(spans[i].from - spans[i - 1].from >= 22_000, '两次之间至少隔 20 秒');
      assert.ok(share > 0.03 && share < 0.16, `${name}/${state}：冒汗的帧只占一小部分，实际 ${(share * 100).toFixed(1)}%`);
      // 不紧张的时候：皱眉，但不冒汗
      const calm = new Pet.Controller(name);
      assert.equal(sweaty(calm.frame({ ...ctx, t: 0, nervous: false })), false, `${name}/${state} 平时不冒汗`);
      assert.equal(sweaty(calm.frame({ ...ctx, t: 0, nervous: true })), true, `${name}/${state} 紧张时冒汗`);
    }
    const low = run('squirrel', { state: 'idle', quota: 6, mood: 'tight', tasks: 0 }, 300_000).spans;
    for (let i = 1; i < low.length; i++) assert.ok(low[i].from - low[i - 1].from <= 28_100, '剩不到 10%：隔 15～25 秒一次');
    assert.ok(low.length >= 10, '剩不到 10% 更频繁一些');
    assert.equal(run('squirrel', { state: 'idle', quota: 60, mood: 'ok', tasks: 0 }).spans.length, 0, '额度够用：不紧张');
    assert.equal(run('squirrel', { state: 'sleep', quota: 20, mood: 'tight', tasks: 0 }).spans.length, 0, '睡觉时不紧张');
    assert.equal(run('squirrel', { state: 'idle', quota: 0, mood: 'empty', tasks: 0 }).share, 0, '额度用完：累趴着，不冒汗');
  });

  check('desk pet: sleep sequence (yawn, doze, flop) and waking up', () => {
    const Pet = globalThis.PulsePet;
    const ctx = { state: 'idle', quota: 70, mood: 'ok', tasks: 0, fidget: false };
    const play = (ctl, frames, now, c = ctx) => { for (let i = 0; i < frames; i++) ctl.tick(c, now + i * 100); };
    const ctl = new Pet.Controller('squirrel');
    ctl.setMode('idle'); ctl.idle(5);
    play(ctl, 5, 0);
    assert.equal(ctl.action, null); assert.equal(ctl.stateOf(ctx), 'idle');
    ctl.idle(Pet.DOZE_AFTER);
    ctl.tick(ctx, 1000);
    assert.equal(ctl.action, 'yawn', '一分钟没人动：打哈欠'); assert.equal(ctl.stateOf(ctx), 'doze');
    play(ctl, 30, 1100);
    assert.equal(ctl.action, null, '哈欠打完接着打盹'); assert.equal(ctl.stateOf(ctx), 'doze');
    ctl.idle(Pet.DOZE_AFTER + 20); ctl.tick(ctx, 1000 + Pet.DOZE_MS - 100);
    assert.equal(ctl.stateOf(ctx), 'doze', '打盹还没满半分钟');
    ctl.idle(Pet.DOZE_AFTER + 30); ctl.tick(ctx, 1000 + Pet.DOZE_MS);
    assert.equal(ctl.action, 'flop', '一头栽倒'); assert.equal(ctl.stateOf(ctx), 'sleep');
    play(ctl, 20, 40_000);
    assert.equal(ctl.action, null); assert.equal(ctl.stateOf(ctx), 'sleep', '主进程还说 idle，宠物自己已经睡着了');
    ctl.idle(0);
    assert.equal(ctl.action, 'startle', '睡熟了被吵醒：先吓一跳');
    play(ctl, Pet.durOf('squirrel', 'startle'), 50_000);
    assert.equal(ctl.action, 'wake', '然后揉眼睛'); assert.equal(ctl.stateOf(ctx), 'idle');
    // 打盹时有人动：揉揉眼睛就醒
    const doze = new Pet.Controller('hamster');
    doze.setMode('idle'); doze.idle(70); doze.tick(ctx, 0);
    assert.equal(doze.stateOf(ctx), 'doze');
    doze.idle(2);
    assert.equal(doze.action, 'wake'); assert.equal(doze.stateOf(ctx), 'idle');
    // 有任务在跑、极简模式贴边时不犯困
    const busy = new Pet.Controller('octopus'), work = { ...ctx, state: 'work', tasks: 1 };
    busy.setMode('work'); busy.idle(200); play(busy, 50, 0, work);
    assert.equal(busy.stateOf(work), 'work'); assert.notEqual(busy.action, 'yawn');
    const edge = new Pet.Controller('squirrel'), mini = { ...ctx, mini: true };
    edge.setMode('idle'); edge.idle(200); play(edge, 50, 0, mini);
    assert.equal(edge.stateOf(mini), 'idle');
    // 主进程说睡了（5 分钟没人动）：没睡的先打哈欠；醒来吓一跳
    const main = new Pet.Controller('squirrel');
    main.setMode('idle'); main.setMode('sleep');
    assert.equal(main.action, 'yawn'); assert.equal(main.stateOf({ ...ctx, state: 'sleep' }), 'sleep');
    main.setMode('idle');
    assert.equal(main.action, 'startle');
    // 打开窗口时已经在睡：直接睡着，不打哈欠
    const late = new Pet.Controller('squirrel');
    late.setMode('sleep');
    assert.equal(late.action, null); assert.equal(late.drowse, 'asleep');
  });

  check('desk pet: alert sounds are short synthesized tunes, each kind with its own notes', () => {
    // 假的 Web Audio：记下每个音的频率、开始和停止时间
    const notes = [];
    class FakeContext {
      constructor() { this.currentTime = 10; this.state = 'running'; this.destination = {}; }
      createGain() { return { gain: { value: 1, setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
      createOscillator() { const o = { type: '', frequency: { value: 0 }, connect() {}, start(at) { o.at = at; }, stop(end) { o.end = end; notes.push(o); } }; return o; }
    }
    const saved = globalThis.AudioContext;
    globalThis.AudioContext = FakeContext;
    try {
      delete require.cache[require.resolve('../renderer/pet-sound.js')];
      require('../renderer/pet-sound.js');
      const Sound = globalThis.PulsePetSound;
      assert.deepEqual(Sound.KINDS, ['done', 'ask', 'waiting', 'error', 'empty']);
      const tune = kind => { notes.length = 0; assert.equal(Sound.play(kind), true); return notes.map(n => [Math.round(n.frequency.value), n.type]); };
      const done = tune('done');
      assert.ok(done.length >= 3 && done.filter(n => n[1] === 'sine').length === done.length, '做完：正弦波小铃铛');
      const base = done.filter((_, i) => i % 2 === 0).map(n => n[0]);
      assert.deepEqual(base, [...base].sort((a, b) => a - b), '做完：往上走');
      const error = tune('error').map(n => n[0]);
      assert.ok(error[0] > error[1], '出错：往下走');
      assert.ok(Math.max(...notes.map(n => n.end)) - 10 < 0.8, '都很短');
      assert.notDeepEqual(tune('waiting'), tune('empty'));
      const ask = tune('ask').filter((_, i) => i % 2 === 0).map(n => n[0]);
      assert.ok(ask.length === 2 && ask[0] < ask[1], '在问你：一低一高');
      assert.notDeepEqual(tune('ask'), tune('waiting'));
      assert.equal(Sound.play('nope'), false, '不认识的不响');
      globalThis.AudioContext = undefined;
      delete require.cache[require.resolve('../renderer/pet-sound.js')];
      require('../renderer/pet-sound.js');
      assert.equal(globalThis.PulsePetSound.play('done'), false, '没有 Web Audio：不响也不报错');
    } finally { globalThis.AudioContext = saved; }
  });

  await checkAsync('desk pet: a custom sound plays instead of the tune, at the chosen volume, cut off with a fade after 5 seconds', async () => {
    const played = [];
    class FakeContext {
      constructor() { this.currentTime = 10; this.state = 'running'; this.destination = {}; }
      createGain() { const g = { ramps: [], gain: { value: 1, setValueAtTime(v, t) { g.ramps.push(['set', v, t]); }, linearRampToValueAtTime(v, t) { g.ramps.push(['ramp', v, t]); }, exponentialRampToValueAtTime() {} }, connect() {} }; return g; }
      createOscillator() { const o = { frequency: {}, connect() {}, start() {}, stop() { played.push('tone'); } }; return o; }
      createBufferSource() { const s = { connect: out => { s.out = out; }, start(at) { s.at = at; }, stop(end) { s.end = end; played.push(s); } }; return s; }
      async decodeAudioData(buffer) { const bytes = new Uint8Array(buffer); if (bytes[0] !== 0x52) throw new Error('bad'); return { duration: bytes[1] }; }
    }
    const saved = globalThis.AudioContext;
    globalThis.AudioContext = FakeContext;
    try {
      delete require.cache[require.resolve('../renderer/pet-sound.js')];
      require('../renderer/pet-sound.js');
      const Sound = globalThis.PulsePetSound;
      const bytes = new Uint8Array([0x52, 2, 0, 0]);
      assert.equal(await Sound.setCustom('ask', bytes), true);
      assert.equal(bytes.length, 4, '交进去的字节不被占用');
      assert.equal(Sound.hasCustom('ask'), true);
      assert.equal(Sound.play('ask', 0.5), true);
      const short = played.pop();
      assert.equal(typeof short, 'object', '放的是自己的音频，不是合成的调子');
      assert.deepEqual([short.end - short.at, short.out.ramps], [2, [['set', 0.5, short.at]]], '短的原样放完、按音量');
      await Sound.setCustom('done', new Uint8Array([0x52, 9]));
      Sound.play('done', 1);
      const long = played.pop();
      assert.equal(Math.round((long.end - long.at) * 10) / 10, Sound.CUSTOM_MAX_S, '太长的只放 5 秒');
      assert.deepEqual(long.out.ramps.at(-1)[0], 'ramp', '最后淡出');
      assert.equal(await Sound.setCustom('error', new Uint8Array([1, 2])), false, '解不出来：返回 false');
      Sound.play('error'); assert.equal(played.pop(), 'tone', '仍用默认的');
      await Sound.setCustom('ask', null);
      Sound.play('ask'); assert.equal(played.pop(), 'tone', '恢复默认');
      assert.equal(await Sound.setCustom('nope', bytes), false);
    } finally { globalThis.AudioContext = saved; delete require.cache[require.resolve('../renderer/pet-sound.js')]; }
  });

  check('desk pet: clicks — one opens the bubble after the double-click gap, two pokes, four look around', () => {
    const Pet = globalThis.PulsePet;
    const clicks = new Pet.Clicks(300);
    assert.equal(clicks.press(1000), 1);
    assert.equal(clicks.settle(1200), 0, '还没过 300 毫秒：可能是双击');
    assert.equal(clicks.settle(1301), 1, '单击');
    assert.equal(clicks.settle(1400), 0, '读过就清零');
    assert.equal(clicks.press(2000), 1); assert.equal(clicks.press(2250), 2, '双击');
    assert.equal(clicks.settle(2400), 0); assert.equal(clicks.settle(2600), 2);
    for (const [t, n] of [[3000, 1], [3200, 2], [3400, 3], [3600, 4]]) assert.equal(clicks.press(t), n);
    assert.equal(clicks.settle(4000), 4);
    assert.equal(clicks.press(5000), 1); assert.equal(clicks.press(5400), 1, '隔太久：重新数');
  });

  check('desk pet: the new actions and states draw for every built-in pet', () => {
    const Pet = globalThis.PulsePet;
    const base = { quota: 70, mood: 'ok', tasks: 0, t: 5, look: { x: 0, y: 0 }, from: 0 };
    for (const name of ['squirrel', 'hamster', 'octopus']) {
      const key = g => g.c.join(',');
      const idle = key(Pet.drawPet(name, { ...base, state: 'idle', action: null, at: 0 }));
      assert.notEqual(key(Pet.drawPet(name, { ...base, state: 'doze', action: null, at: 0 })), idle, `${name} 打盹和平时不一样`);
      for (const action of ['poke', 'lookaround', 'flop', 'wave']) {
        const frames = new Set();
        for (let at = 0; at < Pet.durOf(name, action); at += 3) frames.add(key(Pet.drawPet(name, { ...base, state: action === 'flop' ? 'sleep' : 'idle', action, at, t: at })));
        assert.ok(frames.size >= 2, `${name}/${action} 是会动的`);
        assert.ok(![...frames].includes(idle), `${name}/${action} 看得出在做动作`);
        assert.ok(Pet.LABELS[action], `${name}/${action} 有名字`);
      }
      // 影子：平时有，被拎着、贴边时没有
      assert.notEqual(key(Pet.drawPet(name, { ...base, state: 'idle', action: null, at: 0, mini: true })), idle, `${name} 贴边时不画影子`);
    }
  });

  /* ---------- 主题包（Clawd on Desk 格式）：消毒、导入、画法 ---------- */
  const sanitize = require('../build/core/svg-sanitize');
  const themes = require('../build/core/pet-theme');

  check('desk pet themes: SVG sanitizer keeps the drawing and drops scripts, handlers, external links and DOCTYPE', () => {
    const clean = sanitize.sanitizeSvg('<?xml version="1.0"?>\n<!-- hi --><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="500" onload="alert(1)" xmlns:inkscape="x" inkscape:label="l">'
      + '<defs><style>.a { fill: red; animation: b 1s infinite } @import url(http://x/y.css); .c { background: url("http://evil/x.png") } .d { fill: url(#g) } :host { display: none } @keyframes b { to { opacity: .5 } }</style>'
      + '<linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient></defs>'
      + '<script>alert(1)</script><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>'
      + '<g id="eyes-js" class="a" style="fill: blue; background-image: url(http://evil)"><rect x="1" y="1" width="2" height="2" onclick="x()"/></g>'
      + '<a href="http://evil"><rect width="1" height="1"/></a>'
      + '<use href="#g"/><use xlink:href="http://evil/#x"/><image href="data:image/png;base64,AAAA"/><image href="http://evil/a.png"/><image href="data:text/html;base64,AAAA"/>'
      + '<rect fill="url(http://evil/#x)" width="3" height="3"/><rect filter="url(#g)" width="1" height="1"/>'
      + '<animate attributeName="href" values="javascript:alert(1)"/><set attributeName="onclick" to="alert(1)"/><animate attributeName="opacity" values="0;1" dur="1s"/>'
      + '<text>a &amp; b &lt; c &#106;</text><![CDATA[ x ]]></svg>');
    assert.match(clean, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" xmlns:xlink="http:\/\/www\.w3\.org\/1999\/xlink" viewBox="0 0 10 10" width="500">/);
    for (const bad of [/onload|onclick/, /<script/i, /foreignObject|xhtml/, /evil/, /<a[\s>]/, /@import/, /javascript/i, /inkscape/, /:host/, /data:text/]) assert.doesNotMatch(clean, bad);
    assert.match(clean, /<g id="eyes-js" class="a" style="fill: blue; background-image: none">/, 'style 属性里的外部地址换成 none');
    assert.match(clean, /\.d \{ fill: url\(#g\) \}/); assert.match(clean, /@keyframes b/);
    assert.match(clean, /<use href="#g"><\/use>/); assert.match(clean, /<image href="data:image\/png;base64,AAAA"><\/image>/);
    assert.equal((clean.match(/<image/g) || []).length, 3, '外部图片的 href 去掉了（元素本身留着也什么都不画）');
    assert.match(clean, /<rect filter="url\(#g\)"/); assert.doesNotMatch(clean, /fill="url\(http/);
    assert.equal((clean.match(/<animate|<set/g) || []).length, 1, '改 href / 事件属性的动画整个不要');
    assert.match(clean, /<text>a &amp; b &lt; c j<\/text>/, '实体解开再转义');
    assert.equal(sanitize.sanitizeSvg(clean), clean, '消毒过的再消毒不变');
    assert.throws(() => sanitize.sanitizeSvg('<!DOCTYPE svg [<!ENTITY x "y">]><svg/>'), /DOCTYPE/);
    assert.throws(() => sanitize.sanitizeSvg('<html><svg/></html>'), /不是 SVG/);
    assert.throws(() => sanitize.sanitizeSvg('<svg><g></svg>'), /写坏了/);
    assert.throws(() => sanitize.sanitizeSvg('<svg></svg><svg></svg>'), /一个根元素/);
    assert.throws(() => sanitize.sanitizeSvg('x'.repeat(sanitize.SVG_FILE_MAX + 1)), /2 MB/);
    assert.match(sanitize.sanitizeSvg('﻿<svg/>'), /^<svg xmlns=[^>]+><\/svg>$/);
    assert.equal(sanitize.sanitizeCss('a{b:u\\72l(http://x)}'), 'a{b:u72l(http://x)}', '反斜杠去掉，转义拼不出 url(');
  });

  // 测试用的小主题：自己画的方块小人（不是任何别人的素材）
  const box = (body, eyes = '', extra = '') => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-10 -10 40 40"><defs><style>#eyes-js { transition: transform .2s }</style></defs>${extra}<g id="shadow-js"><rect x="2" y="18" width="16" height="1" opacity=".4"/></g><g id="body-js"><rect x="2" y="6" width="16" height="12" fill="${body}"/>${eyes}</g></svg>`;
  const eyes = '<g id="eyes-js"><rect x="6" y="10" width="2" height="2"/><rect x="12" y="10" width="2" height="2"/></g>';
  const makeTheme = (dir, theme, files) => {
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name.endsWith('.png') ? name : path.join('assets', name)), content);
    fs.writeFileSync(path.join(dir, 'theme.json'), JSON.stringify(theme));
  };
  const testTheme = {
    schemaVersion: 1, name: '方块', author: 'QA', viewBox: { x: -10, y: -10, width: 40, height: 40 },
    layout: { contentBox: { x: 0, y: 4, width: 20, height: 16 }, centerX: 10, baselineY: 19 },
    eyeTracking: { enabled: true, states: ['idle'], maxOffset: 2, bodyScale: 0.5, shadowStretch: 0.2, shadowShift: 0.5, ids: { eyes: 'eyes-js', body: 'body-js', shadow: 'shadow-js' } },
    states: { idle: ['idle.svg'], thinking: ['think.svg'], working: ['work.svg'], notification: ['ask.svg'], attention: ['happy.svg'], error: ['oops.svg'], dizzy: ['dizzy.svg'], sleeping: ['sleep.png'], roam: ['roam.svg'], bogus: ['x.svg'] },
    workingTiers: [{ minSessions: 2, file: 'busy.svg' }, { minSessions: 1, files: ['work.svg'] }],
    reactions: { drag: { file: 'drag.svg' }, double: { files: ['poke.svg', 'missing.svg'], duration: 2500 }, clickLeft: { file: '../evil.svg', duration: 1000 } },
    timings: { autoReturn: { dizzy: 3000, attention: 2000 } },
    hitBoxes: { default: { x: 2, y: 6, w: 16, h: 12 } }, fileHitBoxes: { 'work.svg': { x: 0, y: 0, w: 20, h: 20 } },
    miniMode: { supported: true, states: { 'mini-idle': ['idle.svg'] } }, petTint: true, idleEasterEggs: [{ file: 'egg.svg' }],
  };
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4a00000000049454e44ae426082', 'hex');
  const themeFolder = path.join(root, 'cube-theme');
  makeTheme(themeFolder, testTheme, {
    'idle.svg': box('#e9a', eyes), 'think.svg': box('#9ae', eyes), 'work.svg': box('#9e9'), 'busy.svg': box('#ee9'), 'ask.svg': box('#fc6'), 'happy.svg': box('#fd6'),
    'oops.svg': box('#f66', '', '<script>alert(1)</script>'), 'dizzy.svg': box('#c9f'), 'drag.svg': box('#aaa'), 'poke.svg': box('#f9c'), 'sleep.png': png,
  });

  check('desk pet themes: theme.json is read into the fields TokenPulse uses; unknown ones are dropped', () => {
    const t = themes.normalizeTheme(testTheme);
    assert.deepEqual(Object.keys(t.states), ['idle', 'thinking', 'working', 'error', 'attention', 'notification', 'sleeping', 'dizzy'], '不认识的状态（roam、bogus）不要');
    assert.deepEqual(t.workingTiers, [{ minSessions: 2, files: ['busy.svg'] }, { minSessions: 1, files: ['work.svg'] }], 'file / files 都认，按会话数从多到少');
    assert.deepEqual(t.reactions, { drag: { files: ['drag.svg'], duration: 0 }, double: { files: ['poke.svg', 'missing.svg'], duration: 2500 } }, '带路径的文件名不收');
    assert.equal(t.eyeTracking.maxOffset, 2); assert.equal(t.eyeTracking.ids.dozeEyes, 'eyes-doze', '没写的用默认');
    assert.deepEqual(t.miniMode, { states: { 'mini-idle': ['idle.svg'] }, offsetRatio: 0.5, peek: { offsetRatio: 0.12 }, timings: { autoReturn: {} } });
    assert.equal('petTint' in t || 'idleEasterEggs' in t, false);
    assert.deepEqual(themes.normalizeTheme(t), t, '收过的再收一次不变');
    assert.throws(() => themes.normalizeTheme({ states: { working: ['a.svg'] } }), /至少要有 idle/);
    assert.equal(themes.normalizeTheme({ states: { idle: 'a.svg' }, eyeTracking: { enabled: false } }).eyeTracking, null);
  });

  check('desk pet themes: importing a theme folder copies sanitized SVGs, skips missing files and lists it', () => {
    const pack = packs.importPetPack(themeFolder);
    assert.equal(pack.kind, 'theme'); assert.equal(pack.name, '方块'); assert.equal(pack.author, 'QA');
    assert.match(pack.warning, /1 个动画文件没找到/, 'missing.svg 没找到：提醒一下');
    const dir = path.join(packs.petsDir(), pack.id);
    assert.equal(fs.readFileSync(path.join(dir, 'oops.svg'), 'utf8').includes('script'), false, '存的是消毒后的');
    assert.ok(fs.readFileSync(path.join(dir, 'sleep.png')).equals(png), '位图原样复制（在文件夹根上也找得到）');
    assert.equal(fs.existsSync(path.join(dir, 'missing.svg')), false);
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'pet.json'), 'utf8'));
    assert.equal(stored.kind, 'theme'); assert.deepEqual(stored.theme.reactions.double.files, ['poke.svg'], '没找到的从反应里去掉');
    assert.deepEqual(packs.listPetPacks().find(p => p.id === pack.id), { id: pack.id, name: '方块', author: 'QA', states: { idle: 'idle.svg' }, kind: 'theme' });
    const data = packs.petPackImages(pack.id);
    assert.equal(data.kind, 'theme'); assert.match(data.images.idle, /^data:image\/svg\+xml;base64,/, '设置页预览用 idle');
    assert.match(data.files['idle.svg'].svg, /id="eyes-js"/); assert.match(data.files['sleep.png'].src, /^data:image\/png;base64,/);
    assert.equal(Object.keys(data.files).length, 11);
    // 数据目录里的文件被人改了：读的时候再消毒一遍
    fs.writeFileSync(path.join(dir, 'happy.svg'), box('#fd6', '', '<script>bad()</script><rect onclick="x()" width="1" height="1"/>'));
    assert.doesNotMatch(packs.petPackImages(pack.id).files['happy.svg'].svg, /script|onclick/);
    fs.writeFileSync(path.join(dir, 'idle.svg'), '<html></html>');
    assert.equal(packs.petPackImages(pack.id), null, 'idle 坏了：整个读不出来');
    assert.equal(packs.removePetPack(pack.id), true);
  });

  check('desk pet themes: bad theme folders are refused with a reason', () => {
    const bad = path.join(root, 'bad-theme');
    const reset = () => fs.rmSync(bad, { recursive: true, force: true });
    reset(); fs.mkdirSync(bad); assert.throws(() => packs.importPetPack(bad), /没有 pet\.json、theme\.json 或 \.model3\.json/);
    reset(); makeTheme(bad, { states: { idle: ['gone.svg'] } }, {}); assert.throws(() => packs.importPetPack(bad), /找不到 idle/);
    reset(); makeTheme(bad, { states: { idle: ['idle.svg'] } }, { 'idle.svg': '<!DOCTYPE svg><svg/>' }); assert.throws(() => packs.importPetPack(bad), /idle\.svg」SVG 里不能有 DOCTYPE/);
    reset(); makeTheme(bad, { states: { idle: ['idle.png'] } }, { 'idle.png': 'not a png' }); assert.throws(() => packs.importPetPack(bad), /不是 SVG、PNG/);
    reset(); fs.mkdirSync(bad); fs.writeFileSync(path.join(bad, 'theme.json'), '{nope'); assert.throws(() => packs.importPetPack(bad), /theme\.json 不是有效的 JSON/);
    reset(); makeTheme(bad, { schemaVersion: 2, states: { idle: ['idle.svg'] } }, { 'idle.svg': box('#fff') });
    const newer = packs.importPetPack(bad);
    assert.match(newer.warning, /格式比 TokenPulse 认识的新/); assert.equal(newer.name, 'bad-theme', '没写名字用文件夹名');
    packs.removePetPack(newer.id);
    assert.equal(fs.readdirSync(packs.petsDir()).length, 0, '导入失败不留半截文件夹');
    reset();
  });

  check('desk pet themes: which animation shows for each action and state, and theme timings', () => {
    require('../renderer/pet-theme.js');
    const PT = globalThis.PulsePetTheme, t = themes.normalizeTheme(testTheme);
    const v = s => PT.visualOf(t, { serial: 0, state: 'idle', mode: 'idle', phase: null, asking: 0, tasks: 0, ...s }).file;
    assert.equal(v({}), 'idle.svg');
    assert.equal(v({ mode: 'work', state: 'work', phase: 'thinking', tasks: 1 }), 'think.svg', '在想');
    assert.equal(v({ mode: 'work', state: 'work', phase: 'tool', tasks: 1 }), 'work.svg', '跑工具：一个任务');
    assert.equal(v({ mode: 'work', state: 'work', phase: 'tool', tasks: 3 }), 'busy.svg', '两个以上换更忙的姿势');
    assert.equal(v({ mode: 'work', state: 'work', phase: 'waiting', tasks: 1 }), 'work.svg', '「可能在等你」不算明确在问');
    assert.equal(v({ mode: 'work', state: 'work', phase: 'waiting', tasks: 1, asking: 1 }), 'ask.svg', '明确在问你');
    assert.equal(v({ action: 'dizzy' }), 'dizzy.svg'); assert.equal(v({ action: 'error' }), 'oops.svg'); assert.equal(v({ action: 'celebrate' }), 'happy.svg');
    assert.equal(v({ action: 'drag' }), 'drag.svg'); assert.equal(v({ action: 'poke' }), 'poke.svg');
    assert.equal(v({ action: 'wave' }), 'ask.svg', '挥手叫你 = notification');
    assert.equal(v({ action: 'tapLeft' }), 'idle.svg', '主题没有的反应退回 idle');
    assert.equal(v({ state: 'sleep' }), 'sleep.png'); assert.equal(v({ state: 'doze' }), 'sleep.png', '没有打盹用睡觉');
    assert.equal(PT.visualOf(t, { action: 'poke', serial: 3 }).once, true, '一次性的要从头放');
    assert.deepEqual(PT.durations(t), { poke: 25, dizzy: 30, celebrate: 20, miniEnter: 15 }, '毫秒换成帧（每秒 10 帧）');
  });

  check('desk pet themes (phase 2): theme fields for idle animations, mini mode and timings are kept', () => {
    const t = themes.normalizeTheme({
      states: { idle: ['idle.svg'] },
      idleAnimations: [{ file: 'look.svg', duration: 6500 }, { file: 'bubble.svg', duration: 13500, mirrorOnRightSide: true }, { file: '../x.svg' }],
      timings: { mouseIdleTimeout: 15000 },
      miniMode: { supported: true, offsetRatio: 0.486, peek: { offsetRatio: 0.2 }, timings: { autoReturn: { 'mini-alert': 4000, 'mini-peek': 1500 } }, states: { 'mini-idle': ['mi.svg'], 'mini-peek-hold': ['mph.svg'], 'mini-sleep-peek': ['msp.svg'], 'mini-bogus': ['b.svg'] } },
    });
    assert.deepEqual(t.idleAnimations, [{ file: 'look.svg', duration: 6500 }, { file: 'bubble.svg', duration: 13500, mirrorOnRightSide: true }]);
    assert.equal(t.timings.mouseIdleTimeout, 15000);
    assert.deepEqual(t.miniMode, { states: { 'mini-idle': ['mi.svg'], 'mini-peek-hold': ['mph.svg'], 'mini-sleep-peek': ['msp.svg'] }, offsetRatio: 0.486, peek: { offsetRatio: 0.2 }, timings: { autoReturn: { 'mini-alert': 4000, 'mini-peek': 1500 } } });
    assert.deepEqual(themes.normalizeTheme(t), t, '收过一次的再收一次不变');
    assert.equal(themes.normalizeTheme({ states: { idle: ['i.svg'] } }).timings.mouseIdleTimeout, 20000, '没写按 20 秒');
    assert.equal(themes.normalizeTheme({ states: { idle: ['i.svg'] }, miniMode: { states: { 'mini-alert': ['a.svg'] } } }).miniMode, null, '没有 mini-idle 不算支持极简');
    assert.equal(themes.normalizeTheme({ states: { idle: ['i.svg'] }, timings: { mouseIdleTimeout: 10 } }).timings.mouseIdleTimeout, 3000, '太短的按 3 秒');
  });

  check('desk pet themes (phase 2): session tiers, subagents, random idle animations and mini mode pick the right animation', () => {
    const PT = globalThis.PulsePetTheme;
    const t = themes.normalizeTheme({
      states: { idle: ['idle.svg'], thinking: ['think.svg'], working: ['work.svg'], juggling: ['juggle.svg'], notification: ['ask.svg'], attention: ['happy.svg'], sleeping: ['sleep.svg'] },
      workingTiers: [{ minSessions: 3, files: ['build-a.svg', 'build-b.svg'] }, { minSessions: 2, file: 'phones.svg' }, { minSessions: 1, file: 'type.svg' }],
      jugglingTiers: [{ minSessions: 2, file: 'juggle2.svg' }, { minSessions: 1, file: 'juggle1.svg' }],
      idleAnimations: [{ file: 'look.svg', duration: 6500 }, { file: 'bubble.svg', duration: 13500, mirrorOnRightSide: true }],
      miniMode: { offsetRatio: 0.486, timings: { autoReturn: { 'mini-enter': 2500 } }, states: { 'mini-idle': ['mi.svg'], 'mini-alert': ['ma.svg'], 'mini-happy': ['mh.svg'], 'mini-enter': ['me.svg'], 'mini-peek': ['mp.svg'], 'mini-sleep': ['ms.svg'], 'mini-enter-sleep': ['mes.svg'] } },
    });
    const pick = s => PT.visualOf(t, { serial: 0, state: 'idle', mode: 'idle', phase: null, asking: 0, tasks: 0, subagents: 0, seed: 0, ...s });
    const v = s => pick(s).file;
    const work = s => v({ mode: 'work', state: 'work', phase: 'tool', ...s });
    assert.deepEqual([work({ tasks: 1 }), work({ tasks: 2 }), work({ tasks: 5 })], ['type.svg', 'phones.svg', 'build-a.svg'], '按任务数换档');
    assert.equal(work({ tasks: 3, seed: 1 }), 'build-b.svg', '一档有好几个：按 seed 挑');
    assert.equal(work({ tasks: 3, seed: 1, serial: 7 }), 'build-b.svg', '同一段干活里做别的动作不换');
    assert.equal(work({ tasks: 1, phase: 'thinking' }), 'think.svg');
    assert.deepEqual([work({ tasks: 1, subagents: 1 }), work({ tasks: 1, subagents: 4, phase: 'thinking' })], ['juggle1.svg', 'juggle2.svg'], '有子代理：同时忙好几件，比思考优先');
    assert.equal(work({ tasks: 1, subagents: 2, asking: 1 }), 'ask.svg', '在问你最优先');
    const noJuggleTiers = themes.normalizeTheme({ states: { idle: ['idle.svg'], juggling: ['juggle.svg'], working: ['work.svg'] } });
    assert.equal(PT.visualOf(noJuggleTiers, { mode: 'work', state: 'work', tasks: 1, subagents: 1 }).file, 'juggle.svg', '没写 jugglingTiers 用 states.juggling');
    assert.equal(PT.visualOf(noJuggleTiers, { mode: 'work', state: 'work', tasks: 1, subagents: 0 }).file, 'work.svg');
    // 随机待机：idle:N 是第几个；写了 mirrorOnRightSide 的在屏幕右半边翻过来
    assert.deepEqual(pick({ action: 'idle:0' }), { file: 'look.svg', once: true, mirror: false });
    assert.deepEqual(pick({ action: 'idle:1', right: true }), { file: 'bubble.svg', once: true, mirror: true });
    assert.deepEqual(pick({ action: 'idle:1', right: false }).mirror, false);
    assert.equal(v({ action: 'idle:9' }), 'idle.svg', '没有这一个：待着');
    const d = PT.durations(t);
    assert.deepEqual([d['idle:0'], d['idle:1'], d.miniEnter], [65, 135, 25]);
    // 极简模式
    const mini = s => v({ mini: true, ...s });
    assert.equal(mini({}), 'mi.svg');
    assert.equal(mini({ action: 'miniEnter' }), 'me.svg');
    assert.equal(mini({ action: 'miniEnter', state: 'sleep' }), 'mes.svg', '睡着进来');
    assert.deepEqual([mini({ action: 'celebrate' }), mini({ action: 'wave' }), mini({ action: 'error' })], ['mh.svg', 'ma.svg', 'ma.svg']);
    assert.equal(mini({ peek: true }), 'mp.svg');
    assert.equal(mini({ peek: true, peekHold: true }), 'mi.svg', '没有 mini-peek-hold：探头放完回 mini-idle');
    assert.equal(mini({ state: 'sleep' }), 'ms.svg'); assert.equal(mini({ state: 'sleep', peek: true }), 'ms.svg', '没有 mini-sleep-peek 用 mini-sleep');
    assert.equal(mini({ mode: 'work', state: 'work', tasks: 2 }), 'mi.svg', '没有 mini-working 用 mini-idle');
    assert.equal(mini({ action: 'idle:0' }), 'mi.svg', '极简模式不放随机待机');
    assert.equal(PT.visualOf(noJuggleTiers, { mini: true, state: 'idle', mode: 'idle' }).file, 'idle.svg', '主题没有极简动画：照平时的挑');
    assert.equal(PT.peekHoldMs(t), 2000);
  });

  check('desk pet: the controller can take a theme\'s idle animations as its fidgets, only after the mouse rests', () => {
    const Pet = globalThis.PulsePet, c = new Pet.Controller('squirrel');
    c.fidgets = ['idle:0', 'idle:1']; c.fidgetGap = [3, 3]; c.fidgetIn = 2; c.fidgetIdx = 0; c.dur = { 'idle:0': 4, 'idle:1': 4 };
    const ctx = { state: 'idle', quota: 80, mood: 'ok', tasks: 0, mini: false, fidget: true, fidgetAfter: 20000 };
    c.aim(10, 10, 1000);
    for (let i = 0; i < 10; i++) c.tick(ctx, 2000 + i * 100);
    assert.equal(c.action, null, '鼠标刚动过：不放');
    c.tick(ctx, 21000); c.tick(ctx, 21100);
    assert.equal(c.action, 'idle:0', '鼠标 20 秒没动：开始轮着放');
    for (let i = 0; i < 4; i++) c.tick(ctx, 21200 + i * 100);
    assert.equal(c.action, null, '按主题写的时长放完');
    for (let i = 0; i < 3; i++) c.tick(ctx, 21700 + i * 100);
    assert.equal(c.action, 'idle:1', '下一个');
    const plain = new Pet.Controller('squirrel'); plain.fidgetIn = 1;
    plain.tick({ ...ctx, fidgetAfter: 0 }, 5000);
    assert.ok(Pet.FIDGETS.squirrel.includes(plain.action), '内置宠物照旧');
  });

  check('desk pet: circling the mouse twice the same way makes it dizzy; wiggling, pauses and the cooldown do not', () => {
    const Pet = globalThis.PulsePet;
    const around = (spin, turns, from = 0, step = Math.PI / 8, r = 60, t0 = 0, dt = 40, dir = 1) => {
      let hit = false, t = t0;
      for (let a = 0; a <= turns * 2 * Math.PI + 1e-9; a += step) { t += dt; hit = spin.add(Math.cos(from + dir * a) * r, Math.sin(from + dir * a) * r, t) || hit; }
      return { hit, t };
    };
    let spin = new Pet.Spin();
    assert.equal(around(spin, 1.8).hit, false, '不到两圈不晕');
    spin = new Pet.Spin();
    assert.equal(around(spin, 2.05).hit, true, '两圈晕');
    spin = new Pet.Spin();
    assert.equal(around(spin, 2.05, 0, Math.PI / 8, 60, 0, 40, -1).hit, true, '反方向转也晕');
    // 左右来回晃：一会儿顺时针一会儿逆时针，加起来抵消
    spin = new Pet.Spin(); let t = 0, wiggle = false;
    for (let k = 0; k < 80; k++) { t += 40; const a = Math.sin(k / 2) * 1.2; wiggle = spin.add(Math.cos(a) * 60, Math.sin(a) * 60, t) || wiggle; }
    assert.equal(wiggle, false, '左右晃不晕');
    // 中间停了超过半秒：从头算
    spin = new Pet.Spin(); const first = around(spin, 1.2); assert.equal(around(spin, 1.2, 0, Math.PI / 8, 60, first.t + 800).hit, false, '停顿后重来');
    // 离得太近（角度乱跳）不算
    spin = new Pet.Spin(); assert.equal(around(spin, 3, 0, Math.PI / 8, 10).hit, false, '贴着身体中心转不算');
    // 晕过 12 秒内不再晕
    spin = new Pet.Spin(); const once = around(spin, 2.05); assert.equal(once.hit, true);
    assert.equal(around(spin, 2.05, 0, Math.PI / 8, 60, once.t).hit, false, '冷却中');
    assert.equal(around(spin, 2.05, 0, Math.PI / 8, 60, once.t + 13000).hit, true, '冷却过了又能晕');
  });

  check('desk pet: built-in pets draw a dizzy pose and a thought bubble while the agent is thinking', () => {
    const Pet = globalThis.PulsePet;
    const base = { quota: 70, mood: 'ok', tasks: 1, t: 5, look: { x: 0, y: 0 }, from: 0, at: 0 };
    const key = g => g.c.join(',');
    for (const name of ['squirrel', 'hamster', 'octopus']) {
      const idle = key(Pet.drawPet(name, { ...base, state: 'idle', action: null }));
      const frames = new Set();
      for (let at = 0; at < Pet.durOf(name, 'dizzy'); at += 4) frames.add(key(Pet.drawPet(name, { ...base, state: 'idle', action: 'dizzy', at, t: at })));
      assert.ok(frames.size >= 3 && !frames.has(idle), `${name} 晕的时候会动、和平时不一样`);
      const work = Pet.drawPet(name, { ...base, state: 'work', phase: 'tool', action: null }), think = Pet.drawPet(name, { ...base, state: 'work', phase: 'thinking', action: null });
      assert.equal(work.c[2 * Pet.W + 63], null, `${name} 跑工具时右上角空着`);
      assert.equal(think.c[2 * Pet.W + 63], '#FFFFFF', `${name} 在想：右上角有个想法泡泡`);
      assert.equal(Pet.drawPet(name, { ...base, state: 'work', phase: 'thinking', action: 'celebrate', at: 3 }).c[2 * Pet.W + 63] === '#FFFFFF', false, `${name} 做动作时不画泡泡`);
    }
    // 主题写的动作时长：Controller 按它算
    const ctl = new Pet.Controller('squirrel'); ctl.dur = { poke: 3 };
    ctl.trigger('poke'); const serial = ctl.serial;
    for (let i = 0; i < 3; i++) ctl.tick({ state: 'idle', quota: 50, fidget: false });
    assert.equal(ctl.action, null, '按主题的时长做完'); assert.equal(serial, 1);
    // 眼睛跟鼠标：鼠标一动直接看过去，不等下一帧慢慢挪；鼠标几秒不动后的东张西望才是慢慢转的
    const eye = new Pet.Controller('squirrel'), now = Date.now();
    eye.aim(400, -300, now);
    assert.deepEqual(eye.look, { x: 2, y: -1.5 }, '立刻看向鼠标');
    eye.aim(-55, 0, now + 16);
    assert.deepEqual(eye.look, { x: -0.5, y: 0 });
    eye.target = { x: 1.5, y: 0 };
    eye.tick({ state: 'idle', quota: 50, fidget: false }, now + 5000);
    assert.ok(eye.look.x > -0.5 && eye.look.x < 1.5, `自己东张西望是慢慢转的 ${eye.look.x}`);
  });

  check('desk pet: Antigravity active login and multi-account quota adapter', () => {
    const { agyQuotaAccounts } = require('../build/main/antigravity-quota');
    const now = Date.now();
    const agyList = agyQuotaAccounts({
      installed: true, running: true, loading: false, history: [], registeredCount: 2, multiAccount: true,
      accounts: [
        { id: 'antigravity:a1', displayName: 'Alice', accountHint: '', inLocal: false, cloudAuth: true, usable: true, autoRenew: true, waitLocal: false, needsLogin: false, shareMode: 'auto', familyShared: false, familyPeers: [], loading: false, history: [],
          last: { at: now, ok: true, tier: 'Ultra', groups: [{ key: 'claude', title: 'Claude', models: ['claude'], used: 20, remaining: 80, resetAt: new Date(now + 3600e3).toISOString() }] } },
        { id: 'antigravity:a2', displayName: 'Bob', accountHint: '', inLocal: true, cloudAuth: true, usable: true, autoRenew: true, waitLocal: false, needsLogin: false, shareMode: 'auto', familyShared: false, familyPeers: [], loading: false, history: [],
          last: { at: now, ok: true, tier: 'Pro', groups: [{ key: 'gemini', title: 'Gemini', models: ['gemini'], used: 65, remaining: 35, resetAt: new Date(now + 3600e3).toISOString(), week: { used: 88, remaining: 12, resetAt: new Date(now + 86400e3).toISOString() } }] } },
      ],
    }, now, { week: 'default', five: 'relaxed' });
    const mixed = { accounts: [{ kind: 'claude', key: 'claude:one', accountId: 'claude:one', five: { used: 10 }, week: null }, ...agyList] };
    assert.equal(model.pickPetAccount(mixed.accounts, '', { kinds: ['antigravity', 'claude'], current: { antigravity: 'antigravity:a2' } })?.accountId, 'antigravity:a2', '在跑 Antigravity 任务时优先跟本机当前登录的 Antigravity 账号');
    const pq = model.petQuota(mixed, '', a => a.displayName ? `Antigravity · ${a.displayName}` : a.kind, { kinds: ['antigravity'], current: { antigravity: 'antigravity:a2' } });
    assert.deepEqual(pq, { quota: 12, mood: 'tight', account: 'Antigravity · Bob', accountId: 'antigravity:a2', windows: [{ id: 'five', left: 35, mood: 'ok' }, { id: 'week', left: 12, mood: 'tight' }] });
    // 零配置单账号兼容：不暴露邮箱，title 为空 displayName
    const single = agyQuotaAccounts({
      installed: true, running: true, loading: false, history: [], registeredCount: 0, multiAccount: false, accounts: [],
      last: { at: now, ok: true, plan: 'Pro', groups: [{ key: 'gemini', title: 'Gemini', models: ['gemini'], used: 15, remaining: 85 }] },
    }, now, { week: 'default', five: 'relaxed' });
    assert.equal(single.length, 1);
    assert.deepEqual([single[0].accountId, single[0].displayName, single[0].plan], ['antigravity', '', 'Pro']);
    assert.equal(single[0].pools, undefined, '单池账号不额外附带 pools');

    // Antigravity 双独立额度池（Claude / GPT 用完 0%，Gemini 仍剩 85%）：保留双池且不误判整体为 0% / empty
    const dualAgy = agyQuotaAccounts({
      installed: true, running: true, loading: false, history: [], registeredCount: 1, multiAccount: false,
      accounts: [{
        id: 'antigravity:dual', displayName: 'Ultra号', accountHint: '', inLocal: true, cloudAuth: false, usable: true, autoRenew: false, waitLocal: false, needsLogin: false, shareMode: 'auto', familyShared: false, familyPeers: [], loading: false, history: [],
        last: {
          at: now, ok: true, tier: 'Ultra',
          groups: [
            { key: 'claude-sonnet|gpt-oss', title: 'Claude / GPT', models: ['claude-sonnet', 'gpt-oss'], used: 100, remaining: 0, resetAt: new Date(now + 1800e3).toISOString(), week: { used: 100, remaining: 0, resetAt: new Date(now + 3 * 86400e3).toISOString() } },
            { key: 'gemini-4-carbon', title: 'Gemini', models: ['gemini-4-carbon'], used: 10, remaining: 90, resetAt: new Date(now + 4 * 3600e3).toISOString(), week: { used: 15, remaining: 85, resetAt: new Date(now + 5 * 86400e3).toISOString() } },
          ],
        },
      }],
    }, now, { week: 'default', five: 'relaxed' });
    assert.equal(dualAgy.length, 1);
    assert.deepEqual(dualAgy[0].pools?.map(p => [p.id, p.label, p.five?.used, p.week?.used]), [
      ['pool:gemini', 'Gemini', 10, 15],
      ['pool:3p', 'Claude / GPT', 100, 100],
    ], '双池按 Gemini 在前、Claude / GPT 在后独立保留');
    const dualPet = model.petQuota({ accounts: dualAgy }, '', a => a.displayName ? `Antigravity · ${a.displayName}` : 'Antigravity');
    assert.deepEqual(dualPet, {
      quota: 85,
      mood: 'ok',
      account: 'Antigravity · Ultra号',
      accountId: 'antigravity:dual',
      pools: [
        { id: 'pool:gemini', label: 'Gemini', quota: 85, mood: 'ok', windows: [{ id: 'five', left: 90, mood: 'ok' }, { id: 'week', left: 85, mood: 'ok' }] },
        { id: 'pool:3p', label: 'Claude / GPT', quota: 0, mood: 'empty', windows: [{ id: 'five', left: 0, mood: 'empty' }, { id: 'week', left: 0, mood: 'empty' }] },
      ],
    }, 'Claude / GPT 用完但 Gemini 还有 85% 时桌宠整体不误判为 0% / empty');
    // Gemini 也偏紧（10%）且 Claude / GPT 用完（0%）→ 整体 tight
    const tightPet = model.petQuota({
      accounts: [{
        kind: 'antigravity', accountId: 'antigravity:dual', key: 'antigravity:dual',
        five: { used: 100 }, week: { used: 100 },
        pools: [
          { id: 'pool:gemini', label: 'Gemini', five: { used: 90 }, week: { used: 40 } },
          { id: 'pool:3p', label: 'Claude / GPT', five: { used: 100 }, week: { used: 100 } },
        ],
      }],
    }, '', () => 'Antigravity');
    assert.deepEqual([tightPet.quota, tightPet.mood], [10, 'tight']);
    // 所有池子都用完 → 整体 empty
    const emptyPet = model.petQuota({
      accounts: [{
        kind: 'antigravity', accountId: 'antigravity:dual', key: 'antigravity:dual',
        five: { used: 100 }, week: { used: 100 },
        pools: [
          { id: 'pool:gemini', label: 'Gemini', five: { used: 100 }, week: { used: 50 } },
          { id: 'pool:3p', label: 'Claude / GPT', five: { used: 100 }, week: { used: 100 } },
        ],
      }],
    }, '', () => 'Antigravity');
    assert.deepEqual([emptyPet.quota, emptyPet.mood], [0, 'empty']);
    // 窗口已过重置时间（resetAt <= now）：不再停留在过期 100%
    const resetAgy = agyQuotaAccounts({
      installed: true, running: true, loading: false, history: [], registeredCount: 1, multiAccount: false,
      accounts: [{
        id: 'antigravity:reset', displayName: 'Reset', accountHint: '', inLocal: true, cloudAuth: false, usable: true, autoRenew: false, waitLocal: false, needsLogin: false, shareMode: 'auto', familyShared: false, familyPeers: [], loading: false, history: [],
        last: {
          at: now - 3600e3, ok: true, tier: 'Pro',
          groups: [{ key: 'claude', title: 'Claude', models: ['claude'], used: 100, remaining: 0, resetAt: new Date(now - 60e3).toISOString() }],
        },
      }],
    }, now, { week: 'default', five: 'relaxed' });
    assert.equal(resetAgy[0].five?.used, 0, '已过重置时间的窗口按 0% 已用处理');
  });

  check('desk pet: phase — tool beats thinking beats waiting', () => {
    const task = status => ({ status });
    assert.equal(model.petPhase(null), null);
    assert.equal(model.petPhase({ running: [task('waiting'), task('thinking')] }), 'thinking');
    assert.equal(model.petPhase({ running: [task('thinking'), task('tool')] }), 'tool');
    assert.equal(model.petPhase({ running: [task('waiting')] }), 'waiting');
  });

  await checkAsync('desk pet: Antigravity Swarm children, worker ask bubbling, and nested fallback', async () => {
    const agyMod = require('../build/core/antigravity');
    const origRead = agyMod.readAntigravityActivity;
    const now = Date.now();
    let clock = now;
    let payload = [
      {
        id: 'sw-root',
        title: 'TokenPulse 多代理改造',
        workspace: 'D:\\work\\TokenPulse',
        running: false,
        phase: 'thinking',
        nested: false,
        since: now - 120_000,
        at: now - 30_000,
        swarm: true,
        swarmTitle: 'Subagent Swarm',
        children: [
          { id: 'sw-w1', name: 'audit-pet', status: 'working', running: true, phase: 'tool', tool: 'grep_search', updatedAt: now - 3000, swarm: true },
          { id: 'sw-w2', name: 'core-sessions', status: 'waiting', running: true, phase: 'waiting', ask: '确认是否合并接口？', updatedAt: now - 1000, swarm: true },
          { id: 'sw-w3', name: 'verifier', status: 'idle', running: false, updatedAt: now - 20_000, swarm: true },
        ],
      },
      {
        id: 'fb-root',
        title: 'Fallback 主会话',
        workspace: 'D:\\work\\Fallback',
        running: true,
        phase: 'thinking',
        nested: false,
        since: now - 60_000,
        at: now - 10_000,
      },
      {
        id: 'fb-child',
        title: 'Fallback 子任务',
        agentName: 'worker-fb',
        workspace: 'D:\\work\\Fallback',
        running: true,
        phase: 'tool',
        tool: 'run_command',
        nested: true,
        parentId: 'fb-root',
        since: now - 15_000,
        at: now - 2000,
      },
    ];
    agyMod.readAntigravityActivity = () => payload;
    try {
      const none = path.join(root, 'none');
      const scanner = new activity.ActivityScanner({ claude: none, codex: none, codexIndex: path.join(root, 'none.jsonl'), antigravity: path.join(root, 'agy-swarm-mock') }, () => clock);
      const first = await scanner.scan();
      assert.deepEqual(first.running.map(t => t.key).sort(), ['antigravity:fb-root', 'antigravity:sw-root'], '嵌套子会话不单独列为顶层任务');
      const sw = first.running.find(t => t.key === 'antigravity:sw-root');
      assert.equal(sw.swarm, true);
      assert.equal(sw.swarmTitle, 'Subagent Swarm');
      assert.equal(sw.subagents, 2, '只计活跃 worker，不计 idle');
      assert.equal(sw.status, 'waiting', 'worker 在问人时主任务升为 waiting');
      assert.equal(sw.ask?.from, 'core-sessions');
      assert.equal(sw.ask?.swarm, true);
      assert.equal(sw.ask?.questions?.[0]?.question, '确认是否合并接口？');
      assert.deepEqual(sw.children.map(c => [c.key, c.name, c.status, c.tool ?? '', !!c.swarm]), [
        ['antigravity:sw-w2', 'core-sessions', 'waiting', '', true],
        ['antigravity:sw-w1', 'audit-pet', 'working', 'grep_search', true],
        ['antigravity:sw-w3', 'verifier', 'idle', '', true],
      ], 'children 按 waiting > working > idle 排序');

      const fb = first.running.find(t => t.key === 'antigravity:fb-root');
      assert.equal(fb.subagents, 1, 'nested + parentId 兜底归入父会话');
      assert.equal(fb.status, 'tool');
      assert.equal(fb.tool, 'run_command');
      assert.deepEqual(fb.children.map(c => [c.key, c.name, c.status, c.tool]), [['antigravity:fb-child', 'worker-fb', 'working', 'run_command']]);

      // 结构化 ask 对象也能从 worker 冒泡到父任务
      clock += 1000;
      payload = [
        {
          id: 'sw-root', title: 'TokenPulse 多代理改造', workspace: 'D:\\work\\TokenPulse', running: false, phase: 'thinking', nested: false, since: now - 120_000, at: clock, swarm: true,
          children: [
            { id: 'sw-w1', name: 'audit-pet', status: 'waiting', running: true, phase: 'waiting', ask: { id: 'call_sub_1', name: 'ask_question', args: JSON.stringify({ questions: [{ question: '选方案？', options: ['A', 'B'] }] }), at: clock }, updatedAt: clock, swarm: true },
          ],
        },
      ];
      const second = await scanner.scan();
      const sw2 = second.running.find(t => t.key === 'antigravity:sw-root');
      assert.deepEqual(second.asked, ['antigravity:sw-root'], '新冒泡出的 worker 提问记进 asked');
      assert.equal(sw2.ask?.from, 'audit-pet');
      assert.deepEqual(sw2.ask?.questions?.[0]?.options?.map(o => o.label), ['A', 'B']);

      // core-sessions 契约形态：root.ask 携带结构化问题，同时 child.ask 传工具名 'ask_question' → 自动补上 from/swarm
      clock += 1000;
      payload = [
        {
          id: 'sw-root', title: 'TokenPulse 多代理改造', workspace: 'D:\\work\\TokenPulse', running: true, phase: 'waiting', nested: false, since: now - 120_000, at: clock, swarm: true,
          ask: { id: 'call_bubbled_2', name: 'ask_question', args: JSON.stringify({ questions: [{ question: '需要清理缓存吗？', options: ['是', '否'] }] }), at: clock },
          children: [
            { id: 'sw-w1', name: 'audit-pet', status: 'waiting', running: true, phase: 'waiting', ask: 'ask_question', updatedAt: clock, swarm: true },
          ],
        },
      ];
      const bubbled = await scanner.scan();
      const swB = bubbled.running.find(t => t.key === 'antigravity:sw-root');
      assert.equal(swB.ask?.from, 'audit-pet');
      assert.equal(swB.ask?.swarm, true);
      assert.equal(swB.ask?.questions?.[0]?.question, '需要清理缓存吗？');

      // 所有 worker 都空闲后，先经过交接稳定期（避免阶段切换误响完成音），确认无新阶段唤醒后报完成一次
      clock += 2000;
      payload = [
        {
          id: 'sw-root', title: 'TokenPulse 多代理改造', workspace: 'D:\\work\\TokenPulse', running: false, phase: 'thinking', nested: false, since: now - 120_000, at: clock, ended: 'ok', swarm: true,
          children: [{ id: 'sw-w1', name: 'audit-pet', status: 'idle', running: false, updatedAt: clock, swarm: true }],
        },
      ];
      const settling = await scanner.scan();
      assert.deepEqual([settling.running.length, settling.finished], [1, []], 'Swarm 刚静默先进入交接稳定期，不立刻弹完成提示音');
      clock += activity.SWARM_SETTLE_MS;
      const third = await scanner.scan();
      assert.deepEqual([third.running.length, third.finished], [0, ['antigravity:sw-root']], '稳定期后无新阶段唤醒，主会话正常完成一次');
    } finally {
      agyMod.readAntigravityActivity = origRead;
    }
  });

  await checkAsync('desk pet: Antigravity Swarm worker stage completions, handoff gaps, and swarm_wait do not trigger premature finished chimes', async () => {
    const agyMod = require('../build/core/antigravity');
    const origRead = agyMod.readAntigravityActivity;
    const T = Date.now();
    let clock = T;
    let payload = [];
    agyMod.readAntigravityActivity = () => payload;
    try {
      const none = path.join(root, 'none');
      const scanner = new activity.ActivityScanner({ claude: none, codex: none, codexIndex: path.join(root, 'none.jsonl'), antigravity: path.join(root, 'agy-swarm-life') }, () => clock);
      const base = (extra = {}) => ({
        id: 'sw-life',
        title: '多阶段 Swarm 任务',
        workspace: 'D:\\work\\TokenPulse',
        nested: false,
        since: T,
        at: clock,
        swarm: true,
        swarmTitle: 'Multi-Stage Swarm',
        swarmAliveWorkers: 2,
        ...extra,
      });

      // 阶段 1：协调器启动 -> 调用 swarm_wait 休眠 -> 2s 交接空窗 -> worker-1 运行 -> worker-1 完成阶段 1 休眠 -> 3s 交接空窗（全过程零完成音）
      payload = [base({ running: true, ownRunning: true, phase: 'tool', tool: 'swarm' })];
      assert.deepEqual((await scanner.scan()).finished, []);

      clock += 2000;
      payload = [base({ running: false, ownRunning: false, swarmWaiting: true, ended: 'ok' })];
      const waitGap = await scanner.scan();
      assert.deepEqual([waitGap.running.length, waitGap.finished], [1, []], '协调器刚调 swarm_wait 等待 worker 启动时不响完成音');

      clock += 2000;
      payload = [base({
        running: true, ownRunning: false, swarmWaiting: true, phase: 'tool', tool: 'run_command',
        children: [{ id: 'w1', name: 'stage-1', status: 'working', running: true, phase: 'tool', tool: 'run_command', updatedAt: clock, swarm: true }],
      })];
      assert.deepEqual((await scanner.scan()).finished, []);

      clock += 60_000;
      // worker-1 完成阶段 1 并休眠，协调器还没被唤醒（实测 1.5~3s 空窗）
      payload = [base({ running: false, ownRunning: false, swarmWaiting: true, ended: 'ok', children: [] })];
      assert.deepEqual((await scanner.scan()).finished, [], 'worker-1 刚完成阶段 1 不响完成音');
      clock += 3000;
      assert.deepEqual((await scanner.scan()).finished, [], '阶段交接 3s 空窗内仍不响完成音');
      clock += activity.SWARM_SETTLE_MS;
      const stalledWait = await scanner.scan();
      assert.deepEqual([stalledWait.running.length, stalledWait.finished], [0, []], '即便 swarm_wait 超过稳定期也静默回空闲，绝不误报完成');

      // 阶段 2：协调器醒来，未调 swarm_wait 而是发完说明后停下，4s 后 worker-2 才醒 -> worker-2 跑完阶段 2 停下（全过程零完成音）
      clock += 2000;
      payload = [base({ running: true, ownRunning: true, swarmWaiting: false, phase: 'tool', tool: 'post_message' })];
      assert.deepEqual((await scanner.scan()).finished, []);

      clock += 5000;
      payload = [base({ running: false, ownRunning: false, swarmWaiting: false, ended: 'ok' })];
      assert.deepEqual((await scanner.scan()).finished, [], '协调器刚派完阶段 2 任务、worker-2 尚未醒来时不提前响完成音');

      clock += 4000;
      payload = [base({
        running: true, ownRunning: false, swarmWaiting: false, phase: 'tool', tool: 'edit_file',
        children: [{ id: 'w2', name: 'stage-2', status: 'working', running: true, phase: 'tool', tool: 'edit_file', updatedAt: clock, swarm: true }],
      })];
      assert.deepEqual((await scanner.scan()).finished, []);

      clock += 50_000;
      payload = [base({ running: false, ownRunning: false, swarmWaiting: false, ended: 'ok', children: [] })];
      assert.deepEqual((await scanner.scan()).finished, [], '仅 worker-2 完成阶段 2 时不响完成音');
      clock += activity.SWARM_SETTLE_MS + 1000;
      const workerOnlyDone = await scanner.scan();
      assert.deepEqual([workerOnlyDone.running.length, workerOnlyDone.finished], [0, []], '协调器尚未亲自回复用户，仅 worker 结束即使超过稳定期也不响完成音');

      // 阶段 3（收尾）：协调器醒来汇总并答复用户，不再有新 worker 唤醒 -> 稳定期后只响一次完成音
      clock += 2000;
      payload = [base({ running: true, ownRunning: true, swarmWaiting: false, phase: 'thinking' })];
      assert.deepEqual((await scanner.scan()).finished, []);

      clock += 8000;
      payload = [base({ running: false, ownRunning: false, swarmWaiting: false, ended: 'ok' })];
      assert.deepEqual((await scanner.scan()).finished, [], '最终回复后先等交接稳定期');
      clock += activity.SWARM_SETTLE_MS;
      const finalDone = await scanner.scan();
      assert.deepEqual([finalDone.running.length, finalDone.finished], [0, ['antigravity:sw-life']], 'Swarm 总目标真正完成后准确响一次完成音');
      clock += 4000;
      assert.deepEqual((await scanner.scan()).finished, [], '完成音只触发一次');

      // 阶段 4：历史 Swarm（所有工作 worker 已 kill，swarmAliveWorkers=0）后续普通对话 + 非 Swarm 普通对话均立刻完成无额外延迟
      clock += 10_000;
      payload = [
        base({ running: true, ownRunning: true, swarmWaiting: false, swarmAliveWorkers: 0, phase: 'thinking' }),
        { id: 'plain-1', title: '普通对话', workspace: 'D:\\work\\TokenPulse', running: true, ownRunning: true, phase: 'thinking', nested: false, since: clock, at: clock },
      ];
      assert.deepEqual((await scanner.scan()).finished, []);
      clock += 5000;
      payload = [
        base({ running: false, ownRunning: false, swarmWaiting: false, swarmAliveWorkers: 0, ended: 'ok' }),
        { id: 'plain-1', title: '普通对话', workspace: 'D:\\work\\TokenPulse', running: false, ownRunning: false, phase: 'thinking', nested: false, since: clock - 5000, at: clock, ended: 'ok' },
      ];
      const immediate = await scanner.scan();
      assert.deepEqual(immediate.finished.sort(), ['antigravity:plain-1', 'antigravity:sw-life'], '无存活 worker 的历史 Swarm 后续对话与普通对话立刻报完成');

      // 阶段 5：非 Swarm Antigravity 子代理交接空窗（< SUBAGENT_HANDOFF_MS）不提前响完成音，父会话醒来答复后才响一次
      clock += 10_000;
      payload = [{
        id: 'sub-parent', title: '普通子代理会话', workspace: 'D:\\work\\TokenPulse',
        running: true, ownRunning: false, phase: 'tool', tool: 'grep_search', nested: false, since: clock, at: clock,
        children: [{ id: 'sub-1', name: 'research', status: 'working', running: true, phase: 'tool', tool: 'grep_search', updatedAt: clock }],
      }];
      assert.deepEqual((await scanner.scan()).finished, []);
      clock += 10_000;
      payload = [{
        id: 'sub-parent', title: '普通子代理会话', workspace: 'D:\\work\\TokenPulse',
        running: false, ownRunning: false, phase: 'thinking', nested: false, since: clock - 10_000, at: clock, ended: 'ok', children: [],
      }];
      assert.deepEqual((await scanner.scan()).finished, [], '非 Swarm 子代理刚结束、父会话尚未唤醒时不提前弹完成音');
      clock += 3000;
      payload = [{
        id: 'sub-parent', title: '普通子代理会话', workspace: 'D:\\work\\TokenPulse',
        running: true, ownRunning: true, phase: 'thinking', nested: false, since: clock - 13_000, at: clock,
      }];
      assert.deepEqual((await scanner.scan()).finished, [], '父会话 3s 后醒来继续处理，取消交接等待');
      clock += 4000;
      payload = [{
        id: 'sub-parent', title: '普通子代理会话', workspace: 'D:\\work\\TokenPulse',
        running: false, ownRunning: false, phase: 'thinking', nested: false, since: clock - 17_000, at: clock, ended: 'ok',
      }];
      assert.deepEqual((await scanner.scan()).finished, ['antigravity:sub-parent'], '父会话答复完成后立即报完成一次');

      // 场景 5：Antigravity 普通会话里跑的脚本刚结束（pendingContinuation=true），但整个任务还没结束 -> 绝不提前响完成提示音；模型续跑并产出最终回复才响一次
      clock += 20_000;
      payload = [{
        id: 'script-conv', title: '跑脚本后继续修 bug', workspace: 'D:\\work\\TokenPulse',
        running: true, ownRunning: true, phase: 'tool', tool: 'run_command', nested: false, since: clock - 4000, at: clock,
      }];
      assert.deepEqual((await scanner.scan()).finished, [], '脚本正在跑');
      clock += 2000;
      payload = [{
        id: 'script-conv', title: '跑脚本后继续修 bug', workspace: 'D:\\work\\TokenPulse',
        running: false, ownRunning: false, pendingContinuation: true, phase: 'thinking', nested: false, since: clock - 6000, at: clock, ended: 'ok',
      }];
      const gap1 = await scanner.scan();
      assert.deepEqual(gap1.finished, [], '仅脚本刚结束（pendingContinuation=true）绝不误报完成音');
      assert.equal(gap1.running.some(t => t.key === 'antigravity:script-conv'), true, '交接稳定期内保持在跑，不闪烁');
      clock += 2500;
      payload = [{
        id: 'script-conv', title: '跑脚本后继续修 bug', workspace: 'D:\\work\\TokenPulse',
        running: true, ownRunning: true, phase: 'thinking', nested: false, since: clock - 8500, at: clock,
      }];
      assert.deepEqual((await scanner.scan()).finished, [], '模型接着处理脚本输出，继续执行任务');
      // 即使脚本跑完后超过 AGY_SCRIPT_HANDOFF_MS 仍停在 pendingContinuation=true，也只静默退出，绝不响任务完成音
      clock += 2000;
      payload = [{
        id: 'script-conv', title: '跑脚本后继续修 bug', workspace: 'D:\\work\\TokenPulse',
        running: false, ownRunning: false, pendingContinuation: true, phase: 'thinking', nested: false, since: clock - 10_500, at: clock, ended: 'ok',
      }];
      assert.deepEqual((await scanner.scan()).finished, [], '再次进入脚本交接稳定期');
      clock += activity.AGY_SCRIPT_HANDOFF_MS + 500;
      assert.deepEqual((await scanner.scan()).finished, [], '超时后仍停在 pendingContinuation 时静默结束，不误响完成音');
      // 下一轮跑完脚本后模型给出最终文字回复（pendingContinuation=false）：立刻报完成一次
      clock += 1000;
      payload = [{
        id: 'script-conv', title: '跑脚本后继续修 bug', workspace: 'D:\\work\\TokenPulse',
        running: true, ownRunning: true, phase: 'thinking', nested: false, since: clock - 1000, at: clock,
      }];
      assert.deepEqual((await scanner.scan()).finished, [], '模型生成最终回复');
      clock += 1500;
      payload = [{
        id: 'script-conv', title: '跑脚本后继续修 bug', workspace: 'D:\\work\\TokenPulse',
        running: false, ownRunning: false, phase: 'thinking', nested: false, since: clock - 2500, at: clock, ended: 'ok',
      }];
      assert.deepEqual((await scanner.scan()).finished, ['antigravity:script-conv'], '真正产出最终回复时才报一次完成音');

      // 场景 6：摘要库先变 IDLE、但对话库最终文本回复晚于 AGY_SCRIPT_HANDOFF_MS 才落盘（pendingContinuation 延迟转 false）→ 补报一次完成音且不重复
      clock += 10_000;
      payload = [{
        id: 'late-flush', title: '大库延迟落盘', workspace: 'D:\\work\\TokenPulse',
        running: true, ownRunning: true, phase: 'tool', tool: 'run_command', nested: false, since: clock - 2000, at: clock,
      }];
      assert.deepEqual((await scanner.scan()).finished, []);
      clock += 1500;
      payload = [{
        id: 'late-flush', title: '大库延迟落盘', workspace: 'D:\\work\\TokenPulse',
        running: false, ownRunning: false, pendingContinuation: true, phase: 'thinking', nested: false, since: clock - 3500, at: clock, ended: 'ok',
      }];
      assert.deepEqual((await scanner.scan()).finished, [], '摘要先变 IDLE 但尚无最终回复时先静默等待');
      clock += activity.AGY_SCRIPT_HANDOFF_MS + 500;
      assert.deepEqual((await scanner.scan()).finished, [], '超过 5s 仍停在 pendingContinuation 时不误报');
      clock += 2000;
      payload = [{
        id: 'late-flush', title: '大库延迟落盘', workspace: 'D:\\work\\TokenPulse',
        running: false, ownRunning: false, pendingContinuation: false, phase: 'thinking', nested: false, since: clock - 11_000, at: clock, ended: 'ok',
      }];
      assert.deepEqual((await scanner.scan()).finished, ['antigravity:late-flush'], '最终回复晚落盘后补报一次完成事件');
      clock += 2000;
      assert.deepEqual((await scanner.scan()).finished, [], '晚落盘补报只响一次，不重复');
    } finally {
      agyMod.readAntigravityActivity = origRead;
    }
  });

  await checkAsync('desk pet: Claude, Codex, DeepSeek, and Grok subagent enrichment, ask bubbling, and DeepSeek user-fork exclusion', async () => {
    // 1) codexHead / deepseekHead 元数据解析
    const cxSpawn = activity.codexHead([
      line({ type: 'session_meta', payload: { id: 'cx-sub-1', cwd: '/w/p', source: { subagent: { thread_spawn: { parent_thread_id: 'cx-root-1', agent_nickname: 'parser', agent_role: 'worker' } } } } }),
    ]);
    assert.deepEqual(cxSpawn, { id: 'cx-sub-1', cwd: '/w/p', prompt: '', side: true, parentId: 'cx-root-1', agentName: 'parser' });
    const dsSubHead = activity.deepseekHead([
      line({ type: 'session', id: 'ds-sub-h', cwd: '/w/ds', origin: 'subagent', delegationDepth: 0, parentSession: 'ds-p', agentPreset: 'researcher' }),
    ]);
    assert.deepEqual(dsSubHead, { id: 'ds-sub-h', cwd: '/w/ds', title: '', prompt: '', side: true, parentId: 'ds-p', agentName: 'researcher' });
    const dsForkHead = activity.deepseekHead([
      line({ type: 'session', id: 'ds-fork-h', cwd: '/w/ds', isSeeded: true, delegationDepth: 0, parentSession: 'ds-p' }),
    ]);
    assert.equal(dsForkHead.side, false, 'DeepSeek 用户 fork（isSeeded=true, delegationDepth=0）不算子代理');

    const home = path.join(root, 'home-multi-sub');
    const claudeRoot = path.join(home, '.claude', 'projects');
    const claudeProj = path.join(claudeRoot, 'D--work-multi');
    const claudeSubDir = path.join(claudeProj, 'cl-main', 'subagents');
    const nowDate = new Date();
    const codexRoot = path.join(home, '.codex', 'sessions');
    const codexDay = path.join(codexRoot, String(nowDate.getFullYear()), String(nowDate.getMonth() + 1).padStart(2, '0'), String(nowDate.getDate()).padStart(2, '0'));
    const grokRoot = path.join(home, '.grok', 'sessions');
    const grokProj = path.join(grokRoot, encodeURIComponent('D:\\work\\grok-multi'));
    const dsRoot = path.join(home, '.dsh', 'sessions');
    fs.mkdirSync(claudeSubDir, { recursive: true });
    fs.mkdirSync(codexDay, { recursive: true });
    fs.mkdirSync(grokProj, { recursive: true });

    const recent = s => new Date(Date.now() - s * 1000).toISOString();
    const sec = () => Math.floor(Date.now() / 1000);
    const grok = update => line({ timestamp: sec(), method: 'session/update', params: { sessionId: 'g', update } });
    const dsRow = (type, data = {}) => ({ type, seq: 1, time: Date.now(), data });
    const zframe = list => zlib.zstdCompressSync(Buffer.from(list.map(row => JSON.stringify(row)).join('\n') + '\n'));

    // 2) Claude Code: .meta.json (description + agentType fallback) + 子代理 AskUserQuestion 冒泡
    fs.writeFileSync(path.join(claudeProj, 'cl-main.jsonl'), [
      line({ type: 'user', timestamp: recent(120), sessionId: 'cl-main', cwd: 'D:\\work\\multi', message: { content: '主任务' } }),
      line({ type: 'assistant', timestamp: recent(60), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'ag1', name: 'Agent', input: {} }] } }),
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(claudeSubDir, 'agent-abc.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Inspect auth flow' }));
    fs.writeFileSync(path.join(claudeSubDir, 'agent-abc.jsonl'), [
      line({ type: 'user', timestamp: recent(20), isSidechain: true, message: { content: 'check auth' } }),
      line({ type: 'assistant', timestamp: recent(2), isSidechain: true, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'sub-q1', name: 'AskUserQuestion', input: { questions: [{ question: '要保留旧 token 吗？', options: [{ label: '保留' }] }] } }] } }),
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(claudeSubDir, 'agent-def.meta.json'), JSON.stringify({ agentType: 'Plan' }));
    fs.writeFileSync(path.join(claudeSubDir, 'agent-def.jsonl'), [
      line({ type: 'user', timestamp: recent(15), isSidechain: true, message: { content: 'plan it' } }),
      line({ type: 'assistant', timestamp: recent(3), isSidechain: true, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't2', name: 'Read', input: {} }] } }),
    ].join('\n') + '\n');

    // 3) Codex CLI: parent 已完成但 thread_spawn 子代理在跑 + request_user_input 冒泡
    fs.writeFileSync(path.join(codexDay, 'rollout-cx-main.jsonl'), [
      line({ type: 'session_meta', timestamp: recent(90), payload: { id: 'cx-main', cwd: '/w/codex-app' } }),
      line({ type: 'event_msg', timestamp: recent(90), payload: { type: 'task_started' } }),
      line({ type: 'response_item', timestamp: recent(89), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '重构解析器' }] } }),
      line({ type: 'event_msg', timestamp: recent(50), payload: { type: 'task_complete' } }),
    ].join('\n') + '\n');
    const codexSubFile = path.join(codexDay, 'rollout-cx-sub.jsonl');
    fs.writeFileSync(codexSubFile, [
      line({ type: 'session_meta', timestamp: recent(40), payload: { id: 'cx-sub', cwd: '/w/codex-app', source: { subagent: { thread_spawn: { parent_thread_id: 'cx-main', agent_nickname: 'parser', agent_role: 'worker' } } } } }),
      line({ type: 'event_msg', timestamp: recent(40), payload: { type: 'task_started' } }),
      line({ type: 'response_item', timestamp: recent(5), payload: { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{}' } }),
    ].join('\n') + '\n');

    // 4) DeepSeek Harness: origin=subagent 归入父会话，isSeeded=true&delegationDepth=0 作为独立主任务保留
    const dsMainDir = path.join(dsRoot, '--D-work-ds--', 'session-ds-main');
    const dsSubDir = path.join(dsRoot, '--D-work-ds--', 'session-ds-sub');
    const dsForkDir = path.join(dsRoot, '--D-work-ds--', 'session-ds-fork');
    for (const d of [dsMainDir, dsSubDir, dsForkDir]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(dsMainDir, 'session.v4.jsonl.zstd'), zframe([
      { type: 'session', id: 'ds-main', cwd: 'D:\\work\\ds', delegationDepth: 0 },
      dsRow('turn/start'), dsRow('user/message', { content: [{ type: 'text', text: '主会话' }] }),
      dsRow('turn/end', { reason: { kind: 'completed' } }),
    ]));
    const dsSubFile = path.join(dsSubDir, 'session.v4.jsonl.zstd');
    fs.writeFileSync(dsSubFile, zframe([
      { type: 'session', id: 'ds-sub', cwd: 'D:\\work\\ds', origin: 'subagent', delegationDepth: 1, parentSession: 'ds-main', agentPreset: 'coder' },
      dsRow('turn/start'), dsRow('tool/call', { callId: 'c1', name: 'edit_file' }),
    ]));
    fs.writeFileSync(path.join(dsForkDir, 'session.v4.jsonl.zstd'), zframe([
      { type: 'session', id: 'ds-fork', cwd: 'D:\\work\\ds', isSeeded: true, delegationDepth: 0, parentSession: 'ds-main' },
      dsRow('turn/start'), dsRow('user/message', { content: [{ type: 'text', text: '用户分支会话' }] }),
    ]));

    // 5) Grok Build: 超过 64KB 追加写入后仍保留 subagent_spawned 关联，且 events.jsonl 触发 waiting
    const grMainDir = path.join(grokProj, 'gr-main');
    const grSubDir = path.join(grokProj, 'gr-sub');
    fs.mkdirSync(grMainDir, { recursive: true }); fs.mkdirSync(grSubDir, { recursive: true });
    fs.writeFileSync(path.join(grMainDir, 'summary.json'), JSON.stringify({ generated_title: 'Grok 审计', info: { cwd: 'D:\\work\\grok-multi' } }));
    const grMainFile = path.join(grMainDir, 'updates.jsonl');
    fs.writeFileSync(grMainFile, [
      grok({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '审计 API' } }),
      grok({ sessionUpdate: 'subagent_spawned', child_session_id: 'gr-sub', description: 'Audit API' }),
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(grSubDir, 'summary.json'), JSON.stringify({ session_kind: 'subagent', agent_name: 'explorer' }));
    fs.writeFileSync(path.join(grSubDir, 'updates.jsonl'), [
      grok({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'scan endpoints' } }),
      grok({ sessionUpdate: 'tool_call', toolCallId: 'r1', title: 'bash', _meta: { 'x.ai/tool': { name: 'bash' } } }),
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(grSubDir, 'events.jsonl'), line({ timestamp: sec(), type: 'permission_requested', tool: 'bash' }) + '\n');

    const scanner = new activity.ActivityScanner({
      claude: claudeRoot, codex: codexRoot, codexIndex: path.join(home, '.codex', 'session_index.jsonl'),
      grok: grokRoot, deepseek: dsRoot,
    });
    const first = await scanner.scan();
    assert.deepEqual(first.running.map(t => t.key).sort(), [
      'claude:cl-main', 'codex:cx-main', 'deepseek:ds-fork', 'deepseek:ds-main', 'grok:gr-main',
    ], '子代理不单独列为主任务；DeepSeek 用户 fork 保留为独立主任务');

    const cl = first.running.find(t => t.key === 'claude:cl-main');
    assert.equal(cl.subagents, 2);
    assert.equal(cl.status, 'waiting');
    assert.equal(cl.ask?.from, 'Inspect auth flow');
    assert.deepEqual(cl.children.map(c => [c.key, c.name, c.status]), [
      ['claude:agent-abc', 'Inspect auth flow', 'waiting'],
      ['claude:agent-def', 'Plan', 'working'],
    ]);

    const cx = first.running.find(t => t.key === 'codex:cx-main');
    assert.equal(cx.subagents, 1);
    assert.equal(cx.status, 'tool');
    assert.equal(cx.tool, 'shell');
    assert.deepEqual(cx.children.map(c => [c.key, c.name, c.status, c.tool]), [['codex:cx-sub', 'parser', 'working', 'shell']]);

    const ds = first.running.find(t => t.key === 'deepseek:ds-main');
    assert.equal(ds.subagents, 1);
    assert.deepEqual(ds.children.map(c => [c.key, c.name, c.status, c.tool]), [['deepseek:ds-sub', 'coder', 'working', 'edit_file']]);
    const dsFork = first.running.find(t => t.key === 'deepseek:ds-fork');
    assert.equal(dsFork.subagents, undefined);

    const gr = first.running.find(t => t.key === 'grok:gr-main');
    assert.equal(gr.subagents, 1);
    assert.equal(gr.children?.[0]?.key, 'grok:gr-sub');
    assert.equal(gr.children?.[0]?.status, 'waiting', 'Grok 子代理 events.jsonl permission_requested 标为 waiting');
    assert.equal(gr.children?.[0]?.name, 'explorer', 'Grok 子代理优先用 summary.json 的 agent_name');

    // 第二轮变动：Codex 子代理发 request_user_input；DeepSeek 子代理发 approval/asked；Grok 主文件追加 >70KB 滚过 64KB 尾巴
    fs.appendFileSync(codexSubFile, line({
      type: 'response_item', timestamp: new Date().toISOString(),
      payload: { type: 'function_call', call_id: 'cx-q1', name: 'request_user_input', arguments: JSON.stringify({ questions: [{ question: '要改接口签名吗？', options: [{ label: '是' }, { label: '否' }] }] }) },
    }) + '\n');
    fs.appendFileSync(dsSubFile, zframe([dsRow('approval/asked', { id: 'a9', callId: 'c1' })]));
    const bigThought = grok({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 't'.repeat(2000) } });
    fs.appendFileSync(grMainFile, Array(40).fill(bigThought).join('\n') + '\n');

    const second = await scanner.scan();
    assert.ok(second.asked.includes('codex:cx-main'), 'Codex 子代理新提问冒泡到主任务 asked');
    const cx2 = second.running.find(t => t.key === 'codex:cx-main');
    assert.equal(cx2.status, 'waiting');
    assert.equal(cx2.ask?.from, 'parser');
    const ds2 = second.running.find(t => t.key === 'deepseek:ds-main');
    assert.equal(ds2.children?.[0]?.status, 'waiting', 'DeepSeek 子代理 approval/asked 置为 waiting');
    const gr2 = second.running.find(t => t.key === 'grok:gr-main');
    assert.equal(gr2.subagents, 1, 'Grok 主会话追加超过 64KB 后仍保持已知子代理关联');
    assert.equal(gr2.children?.[0]?.key, 'grok:gr-sub');
  });

  check('desk pet: built-in pets react visually to active subagents', () => {
    const Pet = globalThis.PulsePet;
    const base = { quota: 70, mood: 'ok', state: 'work', phase: 'tool', action: null, look: { x: 0, y: 0 }, from: 0, at: 0 };
    const key = g => g.c.join(',');
    for (const name of ['squirrel', 'hamster', 'octopus']) {
      let differs = false;
      for (let t = 0; t <= 20; t++) {
        const solo = key(Pet.drawPet(name, { ...base, tasks: 1, subagents: 0, t }));
        const withSubs = key(Pet.drawPet(name, { ...base, tasks: 1, subagents: 2, t }));
        const threeTasks = key(Pet.drawPet(name, { ...base, tasks: 3, subagents: 0, t }));
        assert.equal(withSubs, threeTasks, `${name} t=${t}: tasks=1 + subagents=2 等效于忙碌度 3`);
        if (withSubs !== solo) differs = true;
      }
      assert.ok(differs, `${name} 有活跃子代理时干活动画应有可见变化`);
    }
  });

  check('desk pet: interactive desk prefs, key/mouse parser, mirrored mouse, floating keys, Clawd claw palette, and password eye-cover', () => {
    // 1. 偏好默认值与归一化
    assert.equal(model.DESK_PET_DEFAULTS.deskPetDesk, true, '键鼠互动桌面默认开启');
    assert.equal(model.DESK_PET_DEFAULTS.deskPetPrivacy, false, '手动隐私捂眼默认关闭');
    assert.deepEqual(model.normalizeDeskPet({ deskPetDesk: false, deskPetPrivacy: true }), { deskPetDesk: false, deskPetPrivacy: true });
    assert.deepEqual(model.normalizeDeskPet({ deskPetDesk: 'yes', deskPetPrivacy: 'yes' }), { deskPetDesk: true, deskPetPrivacy: false });
    assert.equal(model.DESK_PET_DEFAULTS.deskPetAdminInput, false, '管理员监听默认关闭');
    assert.deepEqual(model.normalizeDeskPet({ deskPetAdminInput: 'yes' }), { deskPetAdminInput: false });

    // 2. Windows 辅助进程事件解析与键位映射
    const input = require('../build/main/desk-pet-input');
    assert.deepEqual(input.keyLayoutOf(0x41), { key: 'A', row: 1, col: 0, hand: 'left' });
    assert.deepEqual(input.keyLayoutOf(0x4b), { key: 'K', row: 1, col: 7, hand: 'right' });
    assert.deepEqual(input.keyLayoutOf(0x0d), { key: '↵', row: 1, col: 8, hand: 'right' });
    assert.deepEqual(input.keyLayoutOf(0x20), { key: '␣', row: 3, col: 4, hand: 'left' });
    assert.deepEqual(input.keyLayoutOf(0xa0), { key: '⇧', row: 2, col: 0, hand: 'left' });
    assert.deepEqual(input.keyLayoutOf(0xa2), { key: 'Ctrl', row: 3, col: 0, hand: 'left' });
    assert.deepEqual(input.keyLayoutOf(0x70), { key: 'F1', row: 0, col: 0, hand: 'left' });
    assert.deepEqual(input.parseHelperLine('{"t":"k","vk":65}'), { type: 'key', key: 'A', row: 1, col: 0, hand: 'left' });
    assert.deepEqual(input.parseHelperLine('{"t":"k","vk":65,"h":1}'), { type: 'key', key: 'A', row: 1, col: 0, hand: 'left', hold: true });
    assert.deepEqual(input.parseHelperLine('{"t":"ku","vk":65}'), { type: 'keyup', key: 'A', row: 1, col: 0, hand: 'left' });
    assert.deepEqual(input.parseHelperLine('{"t":"m","l":1,"r":0}'), { type: 'mouse', left: true, right: false });
    assert.deepEqual(input.parseHelperLine('{"t":"md","dx":24,"dy":-12}'), { type: 'mousedelta', dx: 24, dy: -12 });
    assert.equal(input.parseHelperLine('{"t":"md","dx":0,"dy":0}'), null);
    assert.deepEqual(input.parseHelperLine('{"t":"pw","v":true}'), { type: 'password', active: true });
    assert.equal(input.parseHelperLine('not json'), null);
    const nativeSrc = input.buildNativeHelperSource();
    assert.ok(nativeSrc.includes('ProcessPriorityClass.AboveNormal'), '原生辅助进程提升至 AboveNormal 优先级');
    assert.ok(nativeSrc.includes('RegisterRawInputDevices') && nativeSrc.includes('RIDEV_INPUTSINK'), '原生辅助进程启用硬件级 Raw Input 监听');
    assert.ok(nativeSrc.includes('SetWinEventHook') && nativeSrc.includes('SetWindowPos') && nativeSrc.includes('SWP_ASYNCWINDOWPOS'), '原生辅助进程启用前景事件与异步 Win32 强制置顶保活');

    // 3. 极简键鼠桌面状态机：右移=右移、按键飘字、密码框捂眼清空并屏蔽飘字、Clawd 珊瑚橙小钳子识别
    require('../renderer/pet-desk.js');
    const Desk = globalThis.PulsePetDesk;
    const st = new Desk.DeskState();
    const t0 = 100_000;
    st.onMouseMove(0.1, 0.2, t0);
    const leftPos = st.mousePos();
    st.onMouseMove(0.95, 0.85, t0 + 50);
    for (let i = 1; i <= 15; i++) st.step(t0 + 50 + i * 20);
    const rightPos = st.mousePos();
    assert.ok(rightPos.x >= leftPos.x + 10 && rightPos.y > leftPos.y, `鼠标右移/下移在加宽鼠标垫内大幅同向移动：${JSON.stringify([leftPos, rightPos])}`);
    assert.equal(st.isUserActive(t0 + 100), true);
    assert.equal(st.bodyTransform(2, t0 + 350).deg, 0, '移动鼠标时保持脑袋端正不歪斜');
    // 鼠标在左侧（desk.mouseSide = 'left'）：鼠标以键盘中线镜像到画面左边，由画面左手握；用鼠标时另一只手打全键盘
    {
      const sl = new Desk.DeskState();
      sl.mouseSide = 'left';
      const sr = new Desk.DeskState();
      const pl = sl.mousePos(), pr = sr.mousePos();
      assert.equal(pl.x, 120 * 2 - pr.x, '左侧鼠标与右侧鼠标关于键盘中线对称');
      assert.equal(pl.y, pr.y);
      sl.onMouseMove(0.2, 0.5, t0); sl.onMouseMove(0.8, 0.5, t0 + 30);
      for (let i = 1; i <= 15; i++) sl.step(t0 + 30 + i * 16);
      assert.ok(sl.mousePos().x > pl.x + 5, '左侧鼠标仍然是右移 = 右移');
      assert.ok(Math.abs(sl.leftPaw.tx - (sl.mousePos().x + 1)) < 1e-9, '画面左手搭在鼠标上');
      assert.ok(Math.abs(sl.rightPaw.tx - (186 + sl.bodyShiftX * 1.6)) < 1e-9, '画面右手回到静止位');
      assert.ok(sl.bodyShiftTarget < 0, '用鼠标时身体朝左侧鼠标那边侧移');
      sl.onKey({ key: 'P', row: 0, col: 8, hand: 'right' }, t0 + 300);
      assert.ok(sl.rightTap && !sl.leftTap, '握着鼠标时画面左边的键改由画面右手代敲');
      assert.ok(sl.rightTap.x < 122, '画面右手可以伸到键盘左半边');
      sl.onMouseButton(true, false, t0 + 320);
      const badge = sl.mouseBadges[sl.mouseBadges.length - 1];
      assert.ok(badge.label === 'LMB' && badge.side === 'left' && badge.x > sl.mousePos().x, '镜像鼠标的左键在画面右半边');
      assert.ok(Number.isFinite(badge.mx) && Number.isFinite(badge.my), '鼠标点击微标记录点击时刻鼠标中心');
    }
    // 180° 面向宠物反转键盘：空格排(row=3)最靠近宠物在最上方，数字排(row=0)在最下方，Enter(col=8) 在宠物右手/观众左侧
    assert.ok(Desk.keyRect(3, 4).cy < Desk.keyRect(0, 0).cy, '反转键盘后空格键排在最靠近宠物的上方');
    assert.ok(Desk.keyRect(1, 8).cx < Desk.keyRect(1, 0).cx, '反转键盘后 Enter 落在观众左侧（宠物右手侧）');
    // 全白极简键盘：取消橙色 Enter 键帽与灰色修饰键
    assert.equal(Desk.deskPalette('light').keyTop, '#ffffff');
    assert.equal(Desk.deskPalette('light').keyEnter, undefined, '不再有橙色回车方块，键盘键帽全白');
    assert.equal(Desk.deskPalette('dark').keyEnter, undefined, '深色主题同样无橙色方块');

    // 键鼠双线并行：刚移动完鼠标（< 820ms）期间敲右侧键，右手稳握鼠标、左手代敲，不鬼畜闪现
    assert.equal(st.onKey({ key: 'W', row: 0, col: 1, hand: 'right' }, t0 + 200), true);
    assert.ok(st.leftTap && !st.rightTap, '刚动完鼠标时右手稳握鼠标、左手敲键盘');
    // 鼠标停稳后纯打字：左右手分别负责左右键区
    assert.equal(st.onKey({ key: 'A', row: 1, col: 0, hand: 'left' }, t0 + 1200), true);
    assert.equal(st.onKey({ key: 'K', row: 1, col: 7, hand: 'right' }, t0 + 1220), true);
    assert.deepEqual(st.floats.map(f => f.key), ['W', 'A', 'K'], '打字生成对应按键飘字');
    assert.ok(st.leftTap && st.rightTap, '纯打字时左右手分别触发对应爪子拍键');

    // 进入密码框：立刻清空在途飘字与按下的键帽，且新按键绝不再生成飘字
    assert.equal(st.setPassword(true, t0 + 1260), true);
    assert.equal(st.covering, true);
    assert.deepEqual(st.floats, [], '进入密码框立即清空在途飘字');
    assert.equal(st.onKey({ key: 'P', row: 0, col: 8, hand: 'right' }, t0 + 1280), false, '密码框内按键完全屏蔽');
    assert.deepEqual(st.floats, []);
    for (let i = 1; i <= 12; i++) st.step(t0 + 1280 + i * 30);
    assert.ok(st.coverT > 0.9, '双爪抬起捂眼动画到位');
    st.setPassword(false, t0 + 1800);
    assert.equal(st.covering, false);

    // resetInput() 完整清零键盘/鼠标活跃时间戳、身体侧移/倾角与捂眼进度，退出贴边不再误弹键盘
    {
      const sr = new Desk.DeskState();
      sr.onMouseMove(0.2, 0.2, 400); sr.onMouseMove(0.9, 0.6, 420);
      sr.onMouseButton(true, false, 430);
      sr.onKey({ key: 'F', row: 1, col: 3, hand: 'left' }, 440);
      sr.setPassword(true, 450);
      for (let i = 1; i <= 8; i++) sr.step(450 + i * 25);
      sr.bodyShiftX = 3.5; sr.bodyShiftTarget = 4; sr.bodyTilt = 0.2; sr.bodyTiltTarget = 0.2; sr.bodyBob = 1; sr.kbBounce = 0.5;
      assert.ok(sr.lastKeyAt > 0 && sr.lastMouseActiveAt > 0 && sr.coverT > 0.5, '前提：输入与捂眼状态非零');
      sr.resetInput(500);
      assert.deepEqual([
        sr.lastKeyAt, sr.lastMouseActiveAt, sr.mouseClickAt,
        sr.bodyShiftX, sr.bodyShiftTarget, sr.bodyTilt, sr.bodyTiltTarget, sr.bodyBob, sr.kbBounce, sr.coverT,
      ], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 'resetInput 彻底清零活跃时间戳、倾身偏移与捂眼进度');
      assert.equal(sr.covering, false);
      assert.equal(sr.isUserActive(500), false, 'resetInput 后即使小时间戳下 isUserActive 也为 false');
    }
    // resolveDeskSlide 连续退场曲线与 NaN 防护
    assert.deepEqual(Desk.resolveDeskSlide(0), { t: 0, alpha: 0, dropY: 34 });
    assert.deepEqual(Desk.resolveDeskSlide(1), { t: 1, alpha: 1, dropY: 0 });
    assert.deepEqual(Desk.resolveDeskSlide(NaN), { t: 1, alpha: 1, dropY: 0 });
    const midSlide = Desk.resolveDeskSlide(0.5);
    assert.ok(midSlide.alpha > 0.55 && midSlide.alpha < 0.65 && Math.abs(midSlide.dropY - 8.5) < 0.1, `deskSlide=0.5 连续渐隐下落：${JSON.stringify(midSlide)}`);
    // selectCustomHands 尊重 mouseSide='left'：左手握鼠/点击、右手留在键盘
    {
      const slh = new Desk.DeskState();
      slh.mouseSide = 'left';
      slh.onMouseMove(0.2, 0.5, 6000); slh.onMouseMove(0.8, 0.5, 6030);
      slh.onMouseButton(true, false, 6040);
      const handsCfg = {
        leftIdle: 'li.png', leftTap: 'lt.png', leftMouse: 'lm.png', leftClick: 'lc.png',
        rightIdle: 'ri.png', rightTap: 'rt.png', rightMouse: 'rm.png', rightClick: 'rc.png',
      };
      const picked = Desk.selectCustomHands(slh, { images: handsCfg, mouseSide: 'left' }, 6060, false, 0.75);
      assert.equal(picked.left.slot, 'leftClick', 'mouseSide=left 握鼠点击时左手选用 leftClick');
      assert.equal(picked.right.slot, 'rightIdle', 'mouseSide=left 握鼠时右手保持在键盘静止位');
    }

    // 预设原生手部配色校验：Clawd 珊瑚橙、仓鼠粉爪、章鱼珊瑚粉触手
    const clawdPal = Desk.pawPalette('pet-f62c2c82', 'ok', '#de886d', true);
    assert.equal(clawdPal.crab, true, 'Clawd 小螃蟹识别成功');
    assert.equal(Desk.pawPalette('hamster', 'ok', '', false).fill, '#F59AAA', '仓鼠复用原生粉嫩小爪配色');
    const octPal = Desk.pawPalette('octopus', 'ok', '', false);
    assert.equal(octPal.tentacle, true, '章鱼启用原生触手造型');
    assert.equal(octPal.fill, '#F27D90', '章鱼触手与本体同色');

    // 输入保活与随机待机打断：打字立即打断 idle:* / 内置小动作、不打断 poke/celebrate，并把下次待机至少延后 12 秒
    const Pet = globalThis.PulsePet;
    const themeCtl = new Pet.Controller('squirrel');
    themeCtl.fidgets = ['idle:0'];
    themeCtl.dur = { 'idle:0': 30 };
    themeCtl.fidgetIn = 1;
    themeCtl.tick({ state: 'idle', quota: 80, mood: 'ok', tasks: 0, mini: false, fidget: true, fidgetAfter: 3000 }, t0 + 10_000);
    assert.equal(themeCtl.action, 'idle:0', '空闲超时后触发主题随机待机');
    assert.equal(themeCtl.isFidgetAction(), true);
    themeCtl.noteInput(t0 + 10_500);
    assert.equal(themeCtl.action, null, '一打字立即打断随机待机动画，切回站姿');
    assert.ok(themeCtl.fidgetIn >= 120, '至少停手 12 秒后才允许再次触发随机待机');
    // 持续每秒打字超过 mouseIdleTimeout 期间绝不会切出随机待机
    for (let s = 1; s <= 15; s++) {
      const nowTick = t0 + 10_500 + s * 1000;
      themeCtl.noteInput(nowTick);
      for (let f = 0; f < 10; f++) {
        themeCtl.tick({ state: 'idle', quota: 80, mood: 'ok', tasks: 0, mini: false, fidget: false, fidgetAfter: 3000 }, nowTick + f * 100);
      }
      assert.equal(themeCtl.action, null, `持续打字第 ${s} 秒绝不切出待机动画`);
    }
    // 非随机待机反应（如双击 poke / 庆祝）不被 noteInput 强行打断
    themeCtl.trigger('poke');
    assert.equal(themeCtl.isFidgetAction(), false);
    themeCtl.noteInput(t0 + 30_000);
    assert.equal(themeCtl.action, 'poke', 'poke 反应保留播放，由前景层隐藏接管手避让');
    // 内置松鼠随机小动作（nibble）同样会被打字立即打断
    const sqCtl = new Pet.Controller('squirrel');
    sqCtl.trigger('nibble');
    assert.equal(sqCtl.isFidgetAction(), true);
    sqCtl.noteInput(t0 + 31_000);
    assert.equal(sqCtl.action, null, '内置宠物随机小动作同样在打字时立即打断');
  });

  check('desk pet: key-hold stays pressed without spamming bubbles, 5 built-in desk styles, and custom desk.json packs', () => {
    // 1. 样式偏好默认值与归一化
    assert.equal(model.DESK_PET_DEFAULTS.deskPetDeskStyle, 'white', '键鼠样式默认极简纯白');
    for (const s of ['white', 'obsidian', 'esports', 'apple', 'cyber', 'desk-1234abcd']) {
      assert.deepEqual(model.normalizeDeskPet({ deskPetDeskStyle: s }), { deskPetDeskStyle: s });
    }
    assert.deepEqual(model.normalizeDeskPet({ deskPetDeskStyle: '../evil' }), { deskPetDeskStyle: 'white' });
    assert.deepEqual(model.normalizeDeskPet({ deskPetDeskStyle: 'unknown-style' }), { deskPetDeskStyle: 'white' });

    // 2. 长按按键状态机（按下 → 持续按住不狂弹气泡 → 抬起平滑释放；密码框自动清空长按态）
    const Desk = globalThis.PulsePetDesk;
    const st = new Desk.DeskState();
    const t0 = 500_000;
    assert.equal(st.onKey({ key: 'W', row: 0, col: 1, hand: 'left', hold: true }, t0), true);
    assert.deepEqual(st.floats.map(f => f.key), ['W'], '首次按下只弹 1 个气泡');
    assert.equal(st.heldKeys.size, 1);
    // 重复收到同键 hold 事件不追加气泡
    assert.equal(st.onKey({ key: 'W', row: 0, col: 1, hand: 'left', hold: true }, t0 + 120), false);
    assert.deepEqual(st.floats.map(f => f.key), ['W'], '长按期间绝不重复刷气泡');
    // 持续按住 3 秒：气泡自然飘完消失，键帽仍保持按压态 (1) 且保持活跃不触发待机，稳定后 step 返回 false 零空转
    for (let i = 1; i <= 150; i++) st.step(t0 + i * 20);
    assert.equal(st.floats.length, 0, '单次气泡已飘完');
    assert.equal(st.keyPress.get('0:1'), 1, '长按期间键帽持续保持下沉高亮');
    assert.equal(st.isUserActive(t0 + 3000), true, '长按期间始终保持用户活跃状态');
    assert.equal(st.step(t0 + 3020), false, '按住稳态后不空转重绘');
    // 松开按键：平滑回弹、清空按压态
    assert.equal(st.onKeyUp({ key: 'W', row: 0, col: 1, hand: 'left' }, t0 + 3100), true);
    assert.equal(st.heldKeys.size, 0);
    for (let i = 1; i <= 25; i++) st.step(t0 + 3100 + i * 25);
    assert.equal(st.keyPress.has('0:1'), false, '抬起后键帽平滑回弹熄灭');
    // 进入密码框立刻清除按住态
    st.onKey({ key: 'S', row: 1, col: 1, hand: 'left', hold: true }, t0 + 4000);
    assert.equal(st.heldKeys.size, 1);
    st.setPassword(true, t0 + 4050);
    assert.equal(st.heldKeys.size, 0, '进入密码框立即清空长按状态');

    // 3. 5 款内置键鼠样式解析与动效标记
    assert.deepEqual(Desk.DESK_STYLES.map(s => s.id), ['white', 'obsidian', 'esports', 'apple', 'cyber']);
    assert.equal(Desk.resolveStyle('obsidian').dp.keyActive, '#38bdf8');
    assert.equal(Desk.resolveStyle('esports').effects.rgbBorder, true);
    assert.equal(Desk.isAnimatedStyle('esports'), true);
    assert.equal(Desk.resolveStyle('apple').effects.magicMouse, true);
    assert.equal(Desk.resolveStyle('apple').effects.slimKeys, true);
    assert.equal(Desk.isAnimatedStyle('apple'), false);
    assert.equal(Desk.resolveStyle('cyber').effects.hoverFloat, true);
    assert.equal(Desk.resolveStyle('cyber').effects.holoGrid, true);
    assert.equal(Desk.isAnimatedStyle('cyber'), true);
    assert.equal(Desk.isAnimatedStyle('white'), false);

    // 4. 自定义键盘样式包导入、校验、读取与删除
    const deskPacks = require('../build/core/desk-pack');
    assert.deepEqual(deskPacks.listDeskPacks(), []);
    const validDir = path.join(root, 'desk-sakura');
    fs.mkdirSync(validDir, { recursive: true });
    const tinyPng = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082', 'hex');
    fs.writeFileSync(path.join(validDir, 'kb.png'), tinyPng);
    fs.writeFileSync(path.join(validDir, 'desk.json'), '\uFEFF' + JSON.stringify({
      name: '霓虹樱花',
      author: 'TokenPulse QA',
      base: 'cyber',
      colors: { kbStroke: '#ff6ec7', keyActive: 'rgba(255, 110, 199, 0.95)', glow: '#ff6ec7' },
      effects: { hoverFloat: true, holoGrid: true, glow: 0.9 },
      images: { keyboard: 'kb.png' },
    }));
    const imported = deskPacks.importDeskPack(validDir);
    assert.match(imported.id, /^desk-[a-f0-9]{8}$/);
    assert.equal(imported.name, '霓虹樱花');
    assert.equal(imported.base, 'cyber');
    assert.equal(imported.images.keyboard, 'keyboard.png');
    assert.equal(deskPacks.listDeskPacks().length, 1);
    const data = deskPacks.deskPackData(imported.id);
    assert.ok(data && data.images.keyboard.startsWith('data:image/png;base64,'));
    const resolvedCustom = Desk.resolveStyle(imported.id, data, 'light');
    assert.equal(resolvedCustom.dp.kbStroke, '#ff6ec7');
    assert.equal(resolvedCustom.effects.hoverFloat, true);
    assert.equal(deskPacks.removeDeskPack(imported.id), true);
    assert.deepEqual(deskPacks.listDeskPacks(), []);

    // 非法样式校验拦截（缺 desk.json / 非法颜色 / 路径穿越 / 伪造图片）
    const badDir = path.join(root, 'desk-bad');
    fs.mkdirSync(badDir, { recursive: true });
    assert.throws(() => deskPacks.importDeskPack(badDir), /没有 desk\.json/);
    fs.writeFileSync(path.join(badDir, 'desk.json'), JSON.stringify({ name: '坏配色', colors: { keyTop: 'javascript:alert(1)' } }));
    assert.throws(() => deskPacks.importDeskPack(badDir), /必须是有效的颜色值/);
    fs.writeFileSync(path.join(badDir, 'desk.json'), JSON.stringify({ name: '穿越', images: { keyboard: '../secret.png' } }));
    assert.throws(() => deskPacks.importDeskPack(badDir), /同一个文件夹里的文件名/);
    fs.writeFileSync(path.join(badDir, 'fake.png'), 'not an image');
    fs.writeFileSync(path.join(badDir, 'desk.json'), JSON.stringify({ name: '假图', images: { keyboard: 'fake.png' } }));
    assert.throws(() => deskPacks.importDeskPack(badDir), /不是 PNG、GIF、WebP 或 JPEG 图片/);

    // 5. 自定义图片宠物 pet.json 的可选 desk 分层接口（校验、导入、读取、坐标变换与左右手独立选帧）
    const layeredDir = path.join(root, 'pet-layered');
    fs.mkdirSync(layeredDir, { recursive: true });
    for (const f of ['idle.png', 'body.png', 'l-idle.png', 'l-tap.png', 'r-idle.png', 'r-tap.png', 'r-mouse.png', 'r-click.png', 'priv.png']) {
      fs.writeFileSync(path.join(layeredDir, f), tinyPng);
    }
    fs.writeFileSync(path.join(layeredDir, 'pet.json'), '\uFEFF' + JSON.stringify({
      name: '分层小熊',
      author: 'QA',
      states: { idle: 'idle.png' },
      desk: {
        hands: 'auto',
        offsetX: 120,
        offsetY: -4,
        scale: 0.9,
        track: 0.4,
        pawColor: '#1f1d23',
        eyeBox: { cx: 143, cy: 55.5, halfSpan: 17 },
        images: {
          body: 'body.png',
          leftIdle: 'l-idle.png',
          leftTap: 'l-tap.png',
          rightIdle: 'r-idle.png',
          rightTap: 'r-tap.png',
          rightMouse: 'r-mouse.png',
          rightClick: 'r-click.png',
          privacy: 'priv.png',
        },
      },
    }));
    const layeredPack = packs.importPetPack(layeredDir);
    assert.equal(layeredPack.desk.offsetX, 64, 'desk.offsetX 越界时裁剪到 64');
    assert.equal(layeredPack.desk.offsetY, -4);
    assert.equal(layeredPack.desk.scale, 0.9);
    assert.equal(layeredPack.desk.track, 0.4);
    assert.equal(layeredPack.desk.pawColor, '#1f1d23');
    assert.equal(layeredPack.desk.mouseSide, undefined, '没写 desk.mouseSide 时不带这个字段（默认右侧）');
    assert.deepEqual(layeredPack.desk.eyeBox, { cx: 143, cy: 55.5, halfSpan: 17 });
    assert.equal(layeredPack.desk.images.body, 'desk-body.png');
    assert.equal(layeredPack.desk.images.rightMouse, 'desk-rightMouse.png');
    const listedLayered = packs.listPetPacks().find(p => p.id === layeredPack.id);
    assert.equal(listedLayered.desk.images.privacy, 'desk-privacy.png');
    const layeredData = packs.petPackImages(layeredPack.id);
    assert.match(layeredData.desk.images.body, /^data:image\/png;base64,/);
    assert.match(layeredData.desk.images.leftTap, /^data:image\/png;base64,/);
    assert.equal(Desk.hasCustomHandImages(layeredData.desk), true);
    assert.equal(Desk.hasCustomHandImages({ images: { body: 'x', privacy: 'y' } }), false);
    assert.equal(packs.removePetPack(layeredPack.id), true);

    // 非法 pet.json desk 字段拦截（hands 枚举、pawColor 注入、路径穿越、伪造图片）
    const badPetDesk = path.join(root, 'pet-bad-desk');
    fs.mkdirSync(badPetDesk, { recursive: true });
    fs.writeFileSync(path.join(badPetDesk, 'idle.png'), tinyPng);
    fs.writeFileSync(path.join(badPetDesk, 'pet.json'), JSON.stringify({ name: '坏手', states: { idle: 'idle.png' }, desk: { hands: 'robot' } }));
    assert.throws(() => packs.readPetFolder(badPetDesk), /desk\.hands/);
    fs.writeFileSync(path.join(badPetDesk, 'pet.json'), JSON.stringify({ name: '坏色', states: { idle: 'idle.png' }, desk: { pawColor: 'url(x)' } }));
    assert.throws(() => packs.readPetFolder(badPetDesk), /desk\.pawColor/);
    fs.writeFileSync(path.join(badPetDesk, 'pet.json'), JSON.stringify({ name: '穿越', states: { idle: 'idle.png' }, desk: { images: { leftTap: '../idle.png' } } }));
    assert.throws(() => packs.readPetFolder(badPetDesk), /同一个文件夹里的文件名/);
    fs.writeFileSync(path.join(badPetDesk, 'bad.png'), 'not-img');
    fs.writeFileSync(path.join(badPetDesk, 'pet.json'), JSON.stringify({ name: '假图', states: { idle: 'idle.png' }, desk: { images: { body: 'bad.png' } } }));
    assert.throws(() => packs.readPetFolder(badPetDesk), /不是 PNG、GIF、WebP 或 JPEG 图片/);

    // desk.mouseSide：只接受 left / right
    const sideDir = path.join(root, 'pet-mouse-left');
    fs.mkdirSync(sideDir, { recursive: true });
    fs.writeFileSync(path.join(sideDir, 'idle.png'), tinyPng);
    fs.writeFileSync(path.join(sideDir, 'pet.json'), JSON.stringify({ name: '左手鼠标', states: { idle: 'idle.png' }, desk: { mouseSide: 'left' } }));
    assert.equal(packs.readPetFolder(sideDir).desk.mouseSide, 'left', 'desk.mouseSide = left 被保留');
    fs.writeFileSync(path.join(sideDir, 'pet.json'), JSON.stringify({ name: '左手鼠标', states: { idle: 'idle.png' }, desk: { mouseSide: 'middle' } }));
    assert.throws(() => packs.readPetFolder(sideDir), /desk\.mouseSide 只能是 left \/ right/);

    // deskLayoutTransform / deskHitBox 裁剪与坐标变换
    assert.deepEqual(Desk.deskLayoutTransform({ offsetY: -200, scale: 5 }), { offsetX: 0, offsetY: -96, scale: 1.25 });
    assert.deepEqual(Desk.deskLayoutTransform({ offsetX: 300, offsetY: 3, scale: 0.82 }), { offsetX: 64, offsetY: 3, scale: 0.82 });
    assert.deepEqual(Desk.deskLayoutTransform({ offsetX: -300 }), { offsetX: -64, offsetY: 0, scale: 1 });
    // 关节模型的桌面必须容纳完整键盘底座和移动到最下角的鼠标（含投影及弹跳）。
    for (const mouseSide of ['left', 'right']) {
      const spec = { offsetX: 28, offsetY: 12, scale: 0.78, mouseSide, mouseOffsetX: 6 };
      const fitted = Desk.fitArticulatedDesk(spec);
      assert.deepEqual(Desk.fitArticulatedDesk(fitted), fitted);
      assert.equal(fitted.scale, spec.scale);
      const mouse = new Desk.DeskState();
      mouse.mouseSide = mouseSide;
      mouse.mouseOffsetX = fitted.mouseOffsetX;
      mouse.smy = 1;
      for (const x of [0, 1]) {
        mouse.smx = x;
        const pt = mouse.mousePos();
        assert.ok(Desk.mapDeskPoint(fitted, pt.x, pt.y + 26.6).y < Desk.LH);
        assert.ok(Desk.mapDeskPoint(fitted, pt.x - 18, pt.y).x > 0);
        assert.ok(Desk.mapDeskPoint(fitted, pt.x + 18, pt.y).x < Desk.LW);
      }
      assert.ok(Desk.mapDeskPoint(fitted, 120, 228.5).y < Desk.LH);
    }
    assert.deepEqual(Desk.deskHitBox(null), Desk.DESK_HIT_BOX);
    const shiftedHit = Desk.deskHitBox({ offsetY: -40, scale: 1 });
    assert.equal(shiftedHit[1], Desk.DESK_HIT_BOX[1] - 10);
    assert.equal(shiftedHit[3], Desk.DESK_HIT_BOX[3] - 10);
    // offsetX：键鼠整体右移（键盘中心对准躯干中线），命中框与键帽映射同步平移
    const sideHit = Desk.deskHitBox({ offsetX: 16, scale: 1 });
    assert.equal(sideHit[0], Desk.DESK_HIT_BOX[0] + 4);
    assert.equal(sideHit[2], Desk.DESK_HIT_BOX[2] + 4);
    assert.equal(sideHit[1], Desk.DESK_HIT_BOX[1]);
    // 鼠标在左侧：命中框以键盘中线（120 / 4 = 30 格）为轴镜像
    const mirHit = Desk.deskHitBox({ mouseSide: 'left' });
    assert.deepEqual(mirHit, [60 - Desk.DESK_HIT_BOX[2], Desk.DESK_HIT_BOX[1], 60 - Desk.DESK_HIT_BOX[0], Desk.DESK_HIT_BOX[3]]);
    assert.deepEqual(Desk.deskHitBox({ mouseSide: 'right' }), Desk.DESK_HIT_BOX);
    assert.equal(Desk.normMouseSide('left'), 'left');
    assert.equal(Desk.normMouseSide('???'), 'right');
    assert.deepEqual(Desk.mapDeskPoint(null, 53.1, 206), { x: 53.1, y: 206 });
    const kbMid = Desk.mapDeskPoint({ offsetX: 16, offsetY: 3, scale: 0.82 }, 120, 194);
    assert.ok(Math.abs(kbMid.x - (144 + 16 - 24 * 0.82)) < 1e-9 && Math.abs(kbMid.y - 197) < 1e-9, '键盘中心按 offsetX/offsetY/scale 映射');
    const qStage = Desk.mapDeskPoint({ offsetX: 16, offsetY: 3, scale: 0.82 }, Desk.keyRect(0, 8).cx, Desk.keyRect(0, 8).cy);
    assert.ok(Math.abs(qStage.x - (160 + (Desk.keyRect(0, 8).cx - 144) * 0.82)) < 1e-9, 'Q 键帽中心随 offsetX 平移');

    // selectCustomHands：静止偏移严格为 0、左手拍键 + 右手滑鼠/点击独立组合、track=0 零偏移、隐私态清空
    const hs = new Desk.DeskState();
    const tBase = 5_000_000;
    for (let i = 0; i < 40; i++) hs.step(tBase + i * 25);
    const mockDesk = {
      track: 0.35,
      images: {
        leftIdle: 'data:li', leftTap: 'data:lt',
        rightIdle: 'data:ri', rightTap: 'data:rt',
        rightMouse: 'data:rm', rightClick: 'data:rc',
      },
    };
    const restSel = Desk.selectCustomHands(hs, mockDesk, tBase + 1000, false, 1);
    assert.deepEqual(restSel.left, { slot: 'leftIdle', src: 'data:li', dx: 0, dy: 0 });
    assert.deepEqual(restSel.right, { slot: 'rightIdle', src: 'data:ri', dx: 0, dy: 0 });
    hs.onMouseMove(0.5, 0.5, tBase + 1100);
    hs.onMouseMove(0.95, 0.8, tBase + 1120);
    hs.onKey({ key: 'W', row: 0, col: 1, hand: 'left', hold: true }, tBase + 1130);
    hs.step(tBase + 1170);
    const comboSel = Desk.selectCustomHands(hs, mockDesk, tBase + 1170, false, 1);
    assert.equal(comboSel.left.slot, 'leftTap', '左手按住 W 时显示 leftTap');
    assert.equal(comboSel.right.slot, 'rightMouse', '右手同时滑鼠标时独立显示 rightMouse');
    assert.ok(comboSel.right.dx > 0 && comboSel.right.dy > 0, '右手握鼠随鼠标向右下移动');
    hs.onMouseButton(true, false, tBase + 1180);
    hs.step(tBase + 1200);
    assert.equal(Desk.selectCustomHands(hs, mockDesk, tBase + 1200, false, 1).right.slot, 'rightClick', '鼠标按下切到 rightClick');
    const noClickDesk = { track: 0.35, images: { leftIdle: 'data:li', rightMouse: 'data:rm' } };
    assert.equal(Desk.selectCustomHands(hs, noClickDesk, tBase + 1200, false, 1).right.slot, 'rightMouse', '缺 rightClick 时回退 rightMouse');
    const stillSel = Desk.selectCustomHands(hs, { ...mockDesk, track: 0 }, tBase + 1200, false, 1);
    assert.equal(stillSel.right.dx, 0, 'track=0 时右手握鼠不水平偏移');
    const reducedSel = Desk.selectCustomHands(hs, mockDesk, tBase + 1200, true, 1);
    assert.equal(reducedSel.left.dx, 0); assert.equal(reducedSel.left.dy, 0);
    assert.equal(reducedSel.right.dx, 0); assert.equal(reducedSel.right.dy, 0);
    hs.setPassword(true, tBase + 1250);
    assert.deepEqual(Desk.selectCustomHands(hs, mockDesk, tBase + 1250, false, 1), { left: null, right: null }, '密码捂眼态不画键盘前景手');

    // 6. 轻量 2D 骨骼/物理人偶引擎（pet.json desk.rig 校验、2-Bone IK 解析精度、肘轴同步、弹簧物理、眨眼与 mouseBlend 过渡）
    require('../renderer/pet-puppet.js');
    const Puppet = globalThis.PulsePetPuppet;
    const puppetDir = path.join(root, 'pet-puppet-rig');
    fs.mkdirSync(puppetDir, { recursive: true });
    for (const f of ['idle.png', 'torso.png', 'lu.png', 'ru.png', 'head.png', 'eyes.png', 'lids.png', 'el.png', 'er.png', 'fh.png', 'li.png', 'lt.png', 'ri.png', 'rm.png', 'priv.png']) {
      fs.writeFileSync(path.join(puppetDir, f), tinyPng);
    }
    fs.writeFileSync(path.join(puppetDir, 'pet.json'), JSON.stringify({
      name: '骨骼人偶QA',
      states: { idle: 'idle.png' },
      desk: {
        offsetY: -4,
        scale: 1,
        track: 0.6,
        rig: {
          neck: { x: 143, y: 82 },
          earLeft: { x: 118, y: 38 },
          earRight: { x: 168, y: 38 },
          frontHair: { x: 143, y: 36 },
          eyeRange: { x: 2.6, y: 1.4 },
          headDeg: 6,
          headShift: 2.5,
          breath: 1,
          physics: 1,
          blink: true,
          leftArm: { shoulder: { x: 102, y: 102 }, elbow: { x: 84, y: 143 }, tip: { x: 97, y: 184 }, maxDeg: 28, bend: -1 },
          rightArm: { shoulder: { x: 184, y: 102 }, elbow: { x: 190, y: 145 }, tip: { x: 158, y: 184 }, mouseElbow: { x: 190, y: 145 }, mouseTip: { x: 234, y: 189 }, maxDeg: 30, bend: 1 },
        },
        images: {
          torso: 'torso.png', leftUpper: 'lu.png', rightUpper: 'ru.png',
          head: 'head.png', eyes: 'eyes.png', eyelids: 'lids.png',
          earLeft: 'el.png', earRight: 'er.png', frontHair: 'fh.png',
          leftIdle: 'li.png', leftTap: 'lt.png', rightIdle: 'ri.png', rightMouse: 'rm.png', privacy: 'priv.png',
        },
      },
    }));
    const pPack = packs.importPetPack(puppetDir);
    assert.deepEqual(pPack.desk.rig.leftArm.shoulder, { x: 102, y: 102 });
    assert.equal(pPack.desk.rig.rightArm.bend, 1);
    assert.equal(pPack.desk.images.torso, 'desk-torso.png');
    assert.equal(pPack.desk.images.leftUpper, 'desk-leftUpper.png');
    const pData = packs.petPackImages(pPack.id);
    assert.equal(Puppet.hasPuppetBody(pData.desk), true);
    assert.equal(Puppet.hasRiggedArms(pData.desk), true);
    assert.equal(packs.removePetPack(pPack.id), true);

    // 非法 desk.rig 拦截
    fs.writeFileSync(path.join(badPetDesk, 'pet.json'), JSON.stringify({ name: '坏骨', states: { idle: 'idle.png' }, desk: { rig: { leftArm: { elbow: { x: 1, y: 2 } } } } }));
    assert.throws(() => packs.readPetFolder(badPetDesk), /elbow 与 tip/);
    fs.writeFileSync(path.join(badPetDesk, 'pet.json'), JSON.stringify({ name: '坏点', states: { idle: 'idle.png' }, desk: { rig: { neck: { x: 'bad', y: 1 } } } }));
    assert.throws(() => packs.readPetFolder(badPetDesk), /有效数字/);

    // 2-Bone IK 解析长度守恒（零脱节）与软拉伸保护
    const ikOk = Puppet.solveTwoBoneIK({ x: 100, y: 100 }, { x: 100, y: 180 }, 50, 50, -1, 1.15);
    assert.ok(Math.abs(Math.hypot(ikOk.elbow.x - 100, ikOk.elbow.y - 100) - 50) < 1e-6, '上臂长度精确守恒');
    assert.ok(Math.abs(Math.hypot(ikOk.end.x - ikOk.elbow.x, ikOk.end.y - ikOk.elbow.y) - 50) < 1e-6, '前臂长度精确守恒');
    assert.ok(ikOk.elbow.x < 100, 'bend=-1 时左臂肘部向外左侧(-x)弯出');
    const ikRight = Puppet.solveTwoBoneIK({ x: 100, y: 100 }, { x: 100, y: 180 }, 50, 50, 1, 1.15);
    assert.ok(ikRight.elbow.x > 100, 'bend=1 时右臂肘部向外右侧(+x)弯出');
    const ikFar = Puppet.solveTwoBoneIK({ x: 100, y: 100 }, { x: 100, y: 400 }, 50, 50, 1, 1.12);
    assert.ok(Math.abs(Math.hypot(ikFar.end.x - 100, ikFar.end.y - 100) - 112) < 1e-4, '超距目标平滑软拉伸至 maxStretch');

    // PuppetState：眼球跟踪、弹簧回弹、mouseBlend 平滑过渡、双骨肩肘首尾相连、减弱动态归零
    const ps = new Puppet.PuppetState();
    const ds = new Desk.DeskState();
    const tp0 = 8_000_000;
    for (let i = 0; i < 30; i++) ds.step(tp0 + i * 20);
    const pose0 = ps.step(tp0 + 600, ds, pData.desk, { look: { x: 2, y: -1.5 }, kbOffsetY: -4, kbScale: 1 });
    assert.equal(pose0.left.useTwoBone, true);
    assert.equal(pose0.right.useTwoBone, true);
    assert.deepEqual(pose0.left.upper.t1, pose0.left.kb.p1, '2-Bone IK 上臂末端与前臂肘支点严格同点零缝隙');
    for (let i = 1; i <= 25; i++) ps.step(tp0 + 600 + i * 20, ds, pData.desk, { look: { x: 2, y: -1.5 }, kbOffsetY: -4, kbScale: 1 });
    assert.ok(ps.lookX > 0.8 && ps.lookY < -0.7, '眼球平滑追向右上光标');
    assert.ok(ps.headRot.x > 2, '头部随光标平滑右偏');
    ds.onKey({ key: 'A', row: 1, col: 0, hand: 'left' }, tp0 + 1120);
    ps.step(tp0 + 1140, ds, pData.desk, { look: { x: 0, y: 0 }, kbOffsetY: -4, kbScale: 1 });
    assert.ok(Math.abs(ps.earL.v) > 5, '敲键触发熊耳弹簧脉冲');
    ds.onMouseMove(0.5, 0.5, tp0 + 1500);
    ds.onMouseMove(0.95, 0.7, tp0 + 1520);
    ds.step(tp0 + 1540);
    ps.step(tp0 + 1540, ds, pData.desk, { look: { x: 1, y: 0 }, kbOffsetY: -4, kbScale: 1 });
    assert.ok(ps.mouseBlend > 0 && ps.mouseBlend < 1, '键盘→鼠标平滑交叉过渡而非瞬移');
    ps.step(tp0 + 1600, ds, pData.desk, { reducedMotion: true, look: { x: 2, y: 1 }, kbOffsetY: -4, kbScale: 1 });
    assert.equal(ps.lookX, 0); assert.equal(ps.headRot.x, 0); assert.equal(ps.blinkT, 0);
  });

  check('live2d core store + standalone & hybrid .model3.json packs + controller/physics/motion/expression', () => {
    const Live2d = require('../renderer/pet-live2d.js');
    require('../renderer/pet-desk.js');
    const Desk = globalThis.PulsePetDesk;
    const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=', 'base64');
    const fakeMoc3 = Buffer.concat([Buffer.from('MOC3', 'ascii'), Buffer.from([4, 0, 0, 0, 1, 2, 3, 4])]);
    const mockCoreJs = 'window.Live2DCubismCore = { Version: { csmGetVersion: () => 0x050000 }, Moc: { fromArrayBuffer: () => ({}) }, Model: { fromMoc: () => ({}) } };\n';

    // 1. 本地 Live2D Cubism Core 校验、导入、优先读取与移除
    assert.equal(packs.live2dCoreStatus().installed, false);
    const badTxt = path.join(root, 'not-js.txt');
    fs.writeFileSync(badTxt, mockCoreJs);
    assert.throws(() => packs.importLive2dCore(badTxt), /live2dcubismcore\.min\.js/);
    const badJs = path.join(root, 'random.js');
    fs.writeFileSync(badJs, 'console.log("hello");');
    assert.throws(() => packs.importLive2dCore(badJs), /Live2DCubismCore/);
    const nulJs = path.join(root, 'bin.js');
    fs.writeFileSync(nulJs, Buffer.from([0x4c, 0x00, 0x41]));
    assert.throws(() => packs.importLive2dCore(nulJs), /文本脚本/);

    const coreFile = path.join(root, 'live2dcubismcore.min.js');
    fs.writeFileSync(coreFile, mockCoreJs);
    const st = packs.importLive2dCore(coreFile);
    assert.equal(st.installed, true);
    assert.equal(st.sha256.length, 64);
    assert.equal(packs.live2dCoreStatus().sha256, st.sha256);
    assert.equal(packs.petLive2dCoreScript().source, 'global');
    assert.equal(packs.removeLive2dCore(), true);
    assert.equal(packs.live2dCoreStatus().installed, false);

    // 1b. Live2D 文件/整包体积上限（40 MB 单文件 / 2048 MB 整包 / 1024 动作与过渡片段 / 1200 文件）：支持 506+ 过渡大模型包并拦截超限
    {
      const live2dCore = require('../build/core/pet-live2d.js');
      assert.equal(live2dCore.LIVE2D_FILE_MAX, 40 * 1024 * 1024, 'Live2D 单文件上限为 40 MB');
      assert.equal(live2dCore.LIVE2D_PACK_MAX, 2048 * 1024 * 1024, 'Live2D 整包上限为 2048 MB');
      assert.equal(live2dCore.LIVE2D_ACTION_CLIPS_MAX, 1024, 'Live2D actionClips 上限为 1024 条');
      assert.equal(live2dCore.LIVE2D_ACTION_TRANSITIONS_MAX, 1024, 'Live2D actionTransitions 上限为 1024 条');
      assert.equal(live2dCore.LIVE2D_FILES_MAX, 1200, 'Live2D 单包文件数上限为 1200 个');
      const limDir = path.join(root, 'l2d-limit');
      fs.mkdirSync(limDir, { recursive: true });
      const texNames = [];
      for (let i = 0; i < 8; i++) {
        const tn = `tex${i}.png`;
        texNames.push(tn);
        fs.writeFileSync(path.join(limDir, tn), tinyPng);
      }
      fs.writeFileSync(path.join(limDir, 'big.model3.json'), JSON.stringify({
        Version: 3,
        FileReferences: { Moc: 'big.moc3', Textures: ['tex0.png'] },
      }));
      const mocPath = path.join(limDir, 'big.moc3');
      fs.writeFileSync(mocPath, fakeMoc3);
      fs.truncateSync(mocPath, 22 * 1024 * 1024);
      const ok22 = live2dCore.readLive2dModel(limDir, 'big.model3.json');
      assert.equal(ok22.totalBytes, 22 * 1024 * 1024 + tinyPng.length + fs.statSync(path.join(limDir, 'big.model3.json')).size, '22 MB .moc3 可正常读取');
      fs.truncateSync(mocPath, 40 * 1024 * 1024 + 1);
      assert.throws(() => live2dCore.readLive2dModel(limDir, 'big.model3.json'), /超过 40 MB/, '单文件超 40 MB 明确拦截');
      fs.truncateSync(mocPath, 38 * 1024 * 1024);
      for (const tn of texNames) fs.truncateSync(path.join(limDir, tn), 38 * 1024 * 1024);
      fs.writeFileSync(path.join(limDir, 'big.model3.json'), JSON.stringify({
        Version: 3,
        FileReferences: { Moc: 'big.moc3', Textures: texNames },
      }));
      const ok342 = live2dCore.readLive2dModel(limDir, 'big.model3.json');
      assert.ok(ok342.totalBytes > 300 * 1024 * 1024 && ok342.totalBytes < live2dCore.LIVE2D_PACK_MAX, '超过旧 250 MB 的 342 MB 大包在 2048 MB 上限内正常放行');
      assert.throws(
        () => live2dCore.readLive2dModel(limDir, 'big.model3.json', undefined, { baseBytes: live2dCore.LIVE2D_PACK_MAX - 1024 }),
        /超过 2048 MB/,
        '整包超 2048 MB 明确拦截',
      );
      fs.rmSync(limDir, { recursive: true, force: true });
    }

    // 2. 独立 .model3.json 文件夹导入（嵌套 1 层子目录 + 缺可选动作仅告警 + 未装核心告警）
    const soloDir = path.join(root, 'l2d-solo');
    const sub = path.join(soloDir, 'nested');
    fs.mkdirSync(path.join(sub, 'textures'), { recursive: true });
    fs.mkdirSync(path.join(sub, 'expressions'), { recursive: true });
    fs.mkdirSync(path.join(sub, 'motions'), { recursive: true });
    fs.writeFileSync(path.join(sub, 'demo.moc3'), fakeMoc3);
    fs.writeFileSync(path.join(sub, 'textures', 'atlas_00.png'), tinyPng);
    fs.writeFileSync(path.join(sub, 'preview.png'), tinyPng);
    fs.writeFileSync(path.join(sub, 'demo.physics3.json'), JSON.stringify({
      Version: 3,
      Meta: { EffectiveForces: { Gravity: { X: 0, Y: -1 }, Wind: { X: 0, Y: 0 } } },
      PhysicsSettings: [{
        Id: 'PhysicsHair',
        Input: [{ Source: { Target: 'Parameter', Id: 'ParamAngleX' }, Weight: 100, Type: 'X', Reflect: false }],
        Output: [{ Destination: { Target: 'Parameter', Id: 'ParamHairFront' }, VertexIndex: 1, Scale: 15, Weight: 100, Type: 'Angle', Reflect: false }],
        Vertices: [
          { Position: { X: 0, Y: 0 }, Mobility: 1, Delay: 1, Acceleration: 1, Radius: 0 },
          { Position: { X: 0, Y: 5 }, Mobility: 0.9, Delay: 0.8, Acceleration: 1.5, Radius: 5 },
          { Position: { X: 0, Y: 10 }, Mobility: 0.85, Delay: 0.85, Acceleration: 1.2, Radius: 5 },
        ],
        Normalization: { Position: { Minimum: -10, Default: 0, Maximum: 10 }, Angle: { Minimum: -10, Default: 0, Maximum: 10 } },
      }],
    }));
    fs.writeFileSync(path.join(sub, 'demo.pose3.json'), JSON.stringify({
      Type: 'Live2D Pose',
      FadeInTime: 0.2,
      Groups: [[{ Id: 'PartArmA', Link: [] }, { Id: 'PartArmB', Link: [] }]],
    }));
    fs.writeFileSync(path.join(sub, 'expressions', 'privacy.exp3.json'), JSON.stringify({
      Type: 'Live2D Expression',
      FadeInTime: 0.1,
      FadeOutTime: 0.1,
      Parameters: [{ Id: 'ParamPrivacy', Value: 1, Blend: 'Overwrite' }, { Id: 'ParamAngleY', Value: -5, Blend: 'Add' }],
    }));
    fs.writeFileSync(path.join(sub, 'motions', 'idle.motion3.json'), JSON.stringify({
      Version: 3,
      Meta: { Duration: 1, Loop: true, FadeInTime: 0.1, FadeOutTime: 0.1 },
      Curves: [{ Target: 'Parameter', Id: 'ParamBodyAngleY', Segments: [0, 0, 0, 1, 5] }],
    }));
    fs.writeFileSync(path.join(sub, 'demo.model3.json'), JSON.stringify({
      Version: 3,
      FileReferences: {
        Moc: 'demo.moc3',
        Textures: ['textures/atlas_00.png'],
        Physics: 'demo.physics3.json',
        Pose: 'demo.pose3.json',
        Expressions: [{ Name: 'privacy', File: 'expressions/privacy.exp3.json' }],
        Motions: { Idle: [{ File: 'motions/idle.motion3.json' }, { File: 'motions/missing.motion3.json' }] },
      },
      Groups: [{ Target: 'Parameter', Name: 'EyeBlink', Ids: ['ParamEyeLOpen', 'ParamEyeROpen'] }],
    }));

    const soloPack = packs.importPetPack(soloDir);
    assert.equal(soloPack.kind, 'live2d');
    assert.equal(soloPack.name, 'demo');
    assert.equal(soloPack.live2d.mode, 'full');
    assert.match(soloPack.warning || '', /可选动作\/表情/);
    assert.match(soloPack.warning || '', /live2dcubismcore\.min\.js/);
    const soloMeta = packs.petPackImages(soloPack.id);
    assert.equal(soloMeta.kind, 'live2d');
    assert.ok(soloMeta.images.idle.startsWith('data:image/png;base64,'));
    assert.equal(soloMeta.moc3, undefined, 'petPackImages 不回传二进制 moc3');
    const soloBundle = packs.petLive2dData(soloPack.id);
    assert.ok(soloBundle && soloBundle.moc3 instanceof Uint8Array && soloBundle.moc3.length === fakeMoc3.length);
    assert.equal(soloBundle.textures.length, 1);
    assert.ok(soloBundle.physics && soloBundle.pose && soloBundle.expressions.privacy);

    // 3. 安全拦截：非法 moc3 魔数、路径穿越
    const badMocDir = path.join(root, 'l2d-bad-moc');
    fs.mkdirSync(badMocDir, { recursive: true });
    fs.writeFileSync(path.join(badMocDir, 'x.moc3'), Buffer.from('NOT_MOC3'));
    fs.writeFileSync(path.join(badMocDir, 't.png'), tinyPng);
    fs.writeFileSync(path.join(badMocDir, 'x.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Moc: 'x.moc3', Textures: ['t.png'] } }));
    assert.throws(() => packs.importPetPack(badMocDir), /\.moc3/);

    const travDir = path.join(root, 'l2d-trav');
    fs.mkdirSync(travDir, { recursive: true });
    fs.writeFileSync(path.join(travDir, 'x.moc3'), fakeMoc3);
    fs.writeFileSync(path.join(travDir, 'x.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Moc: 'x.moc3', Textures: ['../escape.png'] } }));
    assert.throws(() => packs.importPetPack(travDir), /上级目录/);

    // 4. 混合模式 pet.json（15 状态图片 + desk 模式 Live2D + 附带本地 core 兜底 + 无 idle 禁 desk）
    const noIdleDesk = path.join(root, 'l2d-no-idle-desk');
    fs.mkdirSync(noIdleDesk, { recursive: true });
    fs.writeFileSync(path.join(noIdleDesk, 'm.moc3'), fakeMoc3);
    fs.writeFileSync(path.join(noIdleDesk, 't.png'), tinyPng);
    fs.writeFileSync(path.join(noIdleDesk, 'm.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Moc: 'm.moc3', Textures: ['t.png'] } }));
    fs.writeFileSync(path.join(noIdleDesk, 'pet.json'), JSON.stringify({ name: 'BadDesk', live2d: { model: 'm.model3.json', mode: 'desk' } }));
    assert.throws(() => packs.importPetPack(noIdleDesk), /idle/);

    const hybDir = path.join(root, 'l2d-hybrid');
    fs.mkdirSync(hybDir, { recursive: true });
    fs.writeFileSync(path.join(hybDir, 'idle.png'), tinyPng);
    fs.writeFileSync(path.join(hybDir, 'work.png'), tinyPng);
    fs.writeFileSync(path.join(hybDir, 'm.moc3'), fakeMoc3);
    fs.writeFileSync(path.join(hybDir, 't.png'), tinyPng);
    fs.writeFileSync(path.join(hybDir, 'live2dcubismcore.min.js'), mockCoreJs);
    fs.writeFileSync(path.join(hybDir, 'm.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Moc: 'm.moc3', Textures: ['t.png'] } }));
    fs.writeFileSync(path.join(hybDir, 'pet.json'), JSON.stringify({
      name: 'HybridPet',
      states: { idle: 'idle.png', work: 'work.png' },
      live2d: {
        model: 'm.model3.json',
        frontParts: ['PartArm*'],
        groundParts: ['DrawShadow', 'bad id!', 7],
        paramMap: { leftHandDown: 'CustomLeftTap' },
      },
    }));
    const hybPack = packs.importPetPack(hybDir);
    assert.equal(hybPack.kind, undefined);
    assert.equal(hybPack.live2d.mode, 'desk');
    assert.deepEqual(hybPack.live2d.groundParts, ['DrawShadow'], 'groundParts 只保留合法的字符串 ID');
    assert.equal(hybPack.live2d.hasLocalCore, true);
    assert.match(hybPack.warning || '', /官方 SDK/);
    assert.equal(packs.petLive2dCoreScript(hybPack.id).source, 'pack');
    packs.importLive2dCore(coreFile);
    assert.equal(packs.petLive2dCoreScript(hybPack.id).source, 'global', '全局核心优先于模型包内副本');
    assert.ok(packs.listPetPacks().some(p => p.id === soloPack.id && p.kind === 'live2d'));
    assert.ok(packs.listPetPacks().some(p => p.id === hybPack.id && p.live2d?.mode === 'desk'));

    // 5. 纯引擎数学：参数映射、BongoCat 自动隐藏内置桌面、frontParts 继承链、运动曲线、物理与控制器
    assert.equal(Live2d.mapSignedParam(-1, -30, 30, 0), -30);
    assert.equal(Live2d.mapSignedParam(0.5, -30, 30, 0), 15);
    assert.equal(Live2d.mapSignedParam(0, 0, 1, 0.5), 0.5);
    assert.equal(Live2d.shouldHideBuiltInDesk({ hideDesk: 'auto' }, ['CatParamLeftHandDown']), true);
    assert.equal(Live2d.shouldHideBuiltInDesk({ hideDesk: 'auto', frontParts: ['PartArm*'] }, ['CatParamLeftHandDown']), false);
    assert.equal(Live2d.shouldHideBuiltInDesk({ hideDesk: 'auto' }, ['CatParamLeftHandDown'], { offsetY: -4 }), false);
    assert.equal(Live2d.shouldHideBuiltInDesk({ hideDesk: false }, ['CatParamLeftHandDown']), false);
    assert.equal(Live2d.shouldHideBuiltInDesk({ hideDesk: true }, ['ParamAngleX']), true);

    assert.equal(Live2d.evalMotionCurve([0, 0, 0, 2, 10], 1), 5);
    assert.equal(Live2d.evalMotionCurve([0, 1, 2, 2, 9], 1.5), 1);
    assert.equal(Live2d.evalMotionCurve([0, 1, 3, 2, 9], 0.5), 9);
    const bez = Live2d.evalMotionCurve([0, 0, 1, 0.5, 0, 0.5, 1, 1, 1], 0.5);
    assert.ok(Math.abs(bez - 0.5) < 0.02, `Bezier midpoint expected ~0.5, got ${bez}`);

    const pIds = [
      'ParamAngleX', 'ParamAngleY', 'ParamAngleZ', 'ParamBodyAngleX', 'ParamBodyAngleY',
      'ParamEyeBallX', 'ParamEyeBallY', 'ParamEyeLOpen', 'ParamEyeROpen', 'ParamBreath',
      'CustomLeftTap', 'CatParamRightHandDown', 'ParamMouseX', 'ParamMouseY', 'ParamMouseLeftDown',
      'ParamMouseActive', 'ParamPrivacy', 'ParamHairFront',
    ];
    const pMins = Float32Array.from([-30, -30, -30, -10, -10, -1, -1, 0, 0, 0, 0, 0, -30, -30, 0, 0, 0, -30]);
    const pMaxs = Float32Array.from([30, 30, 30, 10, 10, 1, 1, 1, 1, 1, 1, 1, 30, 30, 1, 1, 1, 30]);
    const pDefs = Float32Array.from([0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const pVals = new Float32Array(pDefs);
    let updated = 0;
    const fakeModel = {
      parameters: { count: pIds.length, ids: pIds, minimumValues: pMins, maximumValues: pMaxs, defaultValues: pDefs, values: pVals },
      parts: { count: 4, ids: ['PartRoot', 'PartArms', 'PartArmA', 'PartArmB'], parentIndices: Int32Array.from([-1, 0, 1, 0]), opacities: Float32Array.from([1, 1, 1, 1]) },
      drawables: { count: 3, ids: ['DrawBody', 'DrawHandChild', 'DrawDirect'], parentPartIndices: Int32Array.from([0, 2, 0]) },
      update() { updated++; },
    };
    const fMask = Live2d.buildFrontMask(fakeModel, ['PartArms', 'DrawDir*']);
    assert.deepEqual(Array.from(fMask), [0, 1, 1], 'frontParts 支持父级 Part 继承链与 * 前缀通配');

    const ctrl = new Live2d.Live2dController(fakeModel, {
      ...soloBundle,
      config: { ...soloBundle.config, paramMap: { leftHandDown: 'CustomLeftTap' }, frontParts: ['PartArms'] },
    });
    const ds = new Desk.DeskState();
    const valOf = (id) => pVals[pIds.indexOf(id)];
    const t0 = 5000;
    ds.onMouseMove(0.95, 0.1, t0);
    ds.onMouseButton(true, false, t0);
    ds.onKey({ key: 'A', row: 1, col: 0, hand: 'left', hold: true }, t0);
    for (let i = 1; i <= 12; i++) {
      ds.step(t0 + i * 16);
      ctrl.step(t0 + i * 16, { desk: ds, look: { x: 2, y: -1.5 }, state: 'idle' });
    }
    assert.ok(updated >= 12);
    assert.ok(valOf('ParamEyeBallX') > 0.6 && valOf('ParamEyeBallY') > 0.4, 'Live2D +Y 朝上眼球追踪');
    assert.ok(valOf('ParamAngleX') > 12, '头部随光标右偏');
    assert.ok(valOf('CustomLeftTap') > 0.5, '自定义 paramMap 驱动左手拍键');
    assert.ok(valOf('ParamMouseX') > 12 && valOf('ParamMouseLeftDown') > 0.7, '鼠标位置与左键映射到参数自身量程');
    assert.ok(Number.isFinite(valOf('ParamHairFront')) && Math.abs(valOf('ParamHairFront')) > 0.01, '.physics3.json 钟摆物理产生有效摆动');
    assert.ok(ctrl.physicsRig.rigs[0].vertices[2].y > 5, '重力方向向下：多节发束不得倒立飘起');
    assert.ok(fakeModel.parts.opacities[2] === 1 && fakeModel.parts.opacities[3] < 0.2, '.pose3.json 互斥组淡出同组部件');

    // 回中静止 5 秒（混合 15 FPS 空闲步长）：头发必须保持自然下垂并彻底回稳到 0
    for (let i = 1; i <= 90; i++) {
      ctrl.step(t0 + 192 + i * 60, { desk: null, look: { x: 0, y: 0 }, state: 'idle' });
      assert.ok(ctrl.physicsRig.rigs[0].vertices[2].y > 4, '静止回稳全程不得出现反重力上翻');
    }
    assert.ok(Math.abs(valOf('ParamHairFront')) < 0.05, '回中静止后发丝物理平滑归零');

    const tPriv = t0 + 5800;
    ds.setPassword(true, tPriv);
    for (let i = 1; i <= 25; i++) {
      ds.step(tPriv + i * 20);
      ctrl.step(tPriv + i * 20, { desk: ds, look: { x: 2, y: 0 }, state: 'idle' });
    }
    assert.ok(valOf('ParamPrivacy') > 0.9, '隐私态激活 privacy 表情与 ParamPrivacy');
    assert.ok(valOf('ParamEyeLOpen') < 0.05 && valOf('ParamEyeROpen') < 0.05, '隐私态平滑闭眼');

    ctrl.step(tPriv + 600, { desk: ds, look: { x: 2, y: 0 }, state: 'idle', reducedMotion: true });
    assert.equal(valOf('ParamEyeLOpen'), 0);

    // 6. BongoCat 伴生 resources/（background.png、cover.png 自动封面、left-keys/right-keys 叠图与瞬切爪子）
    const bcOuter = path.join(root, 'bc-wrap');
    const bcDir = path.join(bcOuter, 'MiniPad Standard');
    fs.mkdirSync(path.join(bcDir, 'demomodel.1024'), { recursive: true });
    fs.mkdirSync(path.join(bcDir, 'resources', 'left-keys'), { recursive: true });
    fs.mkdirSync(path.join(bcDir, 'resources', 'right-keys'), { recursive: true });
    fs.writeFileSync(path.join(bcDir, 'cat.model3.json'), JSON.stringify({
      Version: 3,
      FileReferences: { Moc: 'demomodel.moc3', Textures: ['demomodel.1024/texture_00.png'] },
    }));
    fs.writeFileSync(path.join(bcDir, 'demomodel.moc3'), Buffer.from('MOC3\x00\x00\x00\x04test'));
    fs.writeFileSync(path.join(bcDir, 'demomodel.1024', 'texture_00.png'), tinyPng);
    fs.writeFileSync(path.join(bcDir, 'resources', 'background.png'), tinyPng);
    fs.writeFileSync(path.join(bcDir, 'resources', 'cover.png'), tinyPng);
    fs.writeFileSync(path.join(bcDir, 'resources', 'left-keys', 'KeyA.png'), tinyPng);
    fs.writeFileSync(path.join(bcDir, 'resources', 'left-keys', 'Control.png'), tinyPng);
    fs.writeFileSync(path.join(bcDir, 'resources', 'left-keys', 'Return.png'), tinyPng);
    fs.writeFileSync(path.join(bcDir, 'resources', 'right-keys', 'UpArrow.png'), tinyPng);
    const bcPack = packs.importPetPack(bcOuter);
    assert.equal(bcPack.name, 'MiniPad Standard', 'cat.model3.json 应回退使用所在模型文件夹名');
    assert.ok(bcPack.live2d.preview && packs.petPackImages(bcPack.id).images.idle.startsWith('data:image/png;base64,'), '自动识别 resources/cover.png 为预览图');
    const bcBundle = packs.petLive2dData(bcPack.id);
    assert.ok(bcBundle.resources?.background?.data instanceof Uint8Array, '读取 resources/background.png');
    assert.deepEqual(Object.keys(bcBundle.resources.leftKeys).sort(), ['Control', 'KeyA', 'Return']);
    assert.deepEqual(Object.keys(bcBundle.resources.rightKeys), ['UpArrow']);
    assert.equal(Live2d.shouldHideBuiltInDesk({ hideDesk: 'auto' }, ['ParamAngleX'], null, true), true, '自带 background.png 时自动隐藏内置键鼠');

    assert.deepEqual(Live2d.bongoKeyCandidates('Alt', 'right'), ['AltRight', 'AltGr', 'Alt']);
    assert.ok(Live2d.bongoKeyCandidates('↵', 'right').includes('Return'));
    assert.ok(Live2d.bongoKeyCandidates('F5', 'left').includes('Fn'));
    const tallBounds = Live2d.legacyKeyOverlayBounds({ minX: -1, maxX: 1, minY: -2, maxY: 2 }, 100, 200);
    assert.ok(Math.abs(tallBounds.minX - (-2)) < 1e-6 && Math.abs(tallBounds.maxX - 0) < 1e-6, '竖版旧按键图向左对齐边距');
    const wideBounds = Live2d.legacyKeyOverlayBounds({ minX: -1, maxX: 1, minY: -0.5, maxY: 0.5 }, 612, 354);
    assert.equal(wideBounds.minX, -1, '宽版按键图与模型画布完全重合');

    const bcIds = ['CatParamLeftHandDown', 'CatParamRightHandDown'];
    const bcVals = new Float32Array([0, 0]);
    const bcModel = {
      parameters: { count: 2, ids: bcIds, minimumValues: new Float32Array([0, 0]), maximumValues: new Float32Array([1, 1]), defaultValues: new Float32Array([0, 0]), values: bcVals },
      parts: { count: 0, ids: [], parentIndices: new Int32Array(), opacities: new Float32Array() },
      drawables: { count: 0, ids: [], parentPartIndices: new Int32Array() },
      update() {},
    };
    const bcCtrl = new Live2d.Live2dController(bcModel, bcBundle);
    const bcDesk = new Desk.DeskState();
    assert.equal(bcCtrl.hasBackgroundAsset(), true);
    assert.equal(bcCtrl.hasKeyOverlays(), true);
    // 按下无贴图键 J：绝不把爪子隐藏成空手
    bcDesk.onKey({ key: 'J', row: 1, col: 6, hand: 'right', hold: true }, 1000);
    bcCtrl.step(1016, { desk: bcDesk, state: 'idle' });
    assert.equal(bcCtrl.activeLeftKey, null);
    assert.equal(bcCtrl.activeRightKey, null);
    assert.equal(bcVals[0], 0);
    assert.equal(bcVals[1], 0);
    // 按下 Enter（右手区标签 ↵），自动回落命中 left-keys/Return.png 且瞬切为 1（无渐变重影）
    bcDesk.onKey({ key: '↵', row: 1, col: 8, hand: 'right', hold: true }, 1020);
    bcCtrl.step(1024, { desk: bcDesk, state: 'idle' });
    assert.equal(bcCtrl.activeLeftKey, 'Return');
    assert.equal(bcVals[0], 1, '带按键叠图时 CatParamLeftHandDown 应瞬切为 1');
    // 同时按下 Ctrl（共享族名 Control.png）与方向键上（right-keys/UpArrow.png）：左手切最新键、右手独立亮起
    bcDesk.onKey({ key: 'Ctrl', row: 3, col: 0, hand: 'left', hold: true }, 1030);
    bcDesk.onKey({ key: '↑', row: 3, col: 8, hand: 'right', hold: true }, 1030);
    bcCtrl.step(1034, { desk: bcDesk, state: 'idle' });
    assert.equal(bcCtrl.activeLeftKey, 'Control');
    assert.equal(bcCtrl.activeRightKey, 'UpArrow');
    assert.equal(bcVals[0], 1);
    assert.equal(bcVals[1], 1);
    // 隐私态立即清空按键叠图与落爪
    bcDesk.setPassword(true, 1050);
    bcCtrl.step(1060, { desk: bcDesk, state: 'idle' });
    assert.equal(bcCtrl.activeLeftKey, null);
    assert.equal(bcCtrl.activeRightKey, null);
    assert.equal(bcVals[0], 0);
    assert.equal(bcVals[1], 0);
    packs.removePetPack(bcPack.id);

    // 2-Bone 刚性 IK、逐键精准坐标、idleDeskMs 自动收起与多任务雷达/打击器状态验证
    const { normalizeLive2dConfig } = require(path.join(__dirname, '..', 'build', 'core', 'pet-live2d.js'));
    const normIk = normalizeLive2dConfig({
      mode: 'full',
      idleDeskMs: 3500,
      armIk: {
        left: { shoulder: [98, 116], elbow: [52, 152], tip: [84, 190], bend: -1, sign: 1, wristFollow: 0.65 },
        right: { shoulder: [190, 116], elbow: [236, 152], tip: [164, 190], bend: 1, sign: 1, wristFollow: 0.65 },
      },
    }, 'character.model3.json');
    assert.equal(normIk.idleDeskMs, 3500);
    assert.deepEqual(normIk.armIk.left.shoulder, [98, 116]);

    // 验证静止位 0° 误差，以及键盘四角与鼠标点全部 0 拉伸刚性命中（骨骼长度恒定不变形）
    const armCfgL = normIk.armIk.left;
    const L1 = Math.hypot(52 - 98, 152 - 116);
    const L2 = Math.hypot(84 - 52, 190 - 152);
    const restSol = Live2d.solveLive2dArmIK(armCfgL, { x: 84, y: 190 }, 0);
    assert.ok(Math.abs(restSol.shoulderDeg) < 1e-6 && Math.abs(restSol.elbowDeg) < 1e-6, '静止位关节转角严格为 0');
    for (const [r, c] of [[0, 8], [1, 7], [2, 5], [3, 1]]) {
      const kr = Desk.keyRect(r, c);
      const sol = Live2d.solveLive2dArmIK(armCfgL, { x: kr.cx, y: kr.cy }, 8);
      const len1 = Math.hypot(sol.elbow.x - 98, sol.elbow.y - 116);
      const len2 = Math.hypot(sol.end.x - sol.elbow.x, sol.end.y - sol.elbow.y);
      assert.ok(Math.abs(len1 - L1) < 1e-5 && Math.abs(len2 - L2) < 1e-5, '大臂与小臂长度恒定，零史莱姆拉伸');
      assert.ok(Math.hypot(sol.end.x - kr.cx, sol.end.y - kr.cy) < 0.5, `指尖应精准命中键帽 (${r},${c})`);
    }

    const ikIds = [
      'ParamDeskMode', 'ParamSleepMode', 'ParamWorkMode', 'ParamWorkBeat', 'ParamRadarSweep',
      'ParamMouseActive', 'ParamMouseX',
      'ParamArmLShoulder', 'ParamArmLElbow', 'ParamArmLWrist',
      'ParamArmRShoulder', 'ParamArmRElbow', 'ParamArmRWrist',
    ];
    const ikMins = new Float32Array([0, 0, 0, 0, 0, 0, -30, -90, -90, -60, -90, -90, -60]);
    const ikMaxs = new Float32Array([1, 1, 2, 1, 1, 1, 30, 90, 90, 60, 90, 90, 60]);
    const ikDefs = new Float32Array(ikIds.length);
    const ikVals = new Float32Array(ikIds.length);
    const ikModel = {
      parameters: { count: ikIds.length, ids: ikIds, minimumValues: ikMins, maximumValues: ikMaxs, defaultValues: ikDefs, values: ikVals },
      parts: { count: 0, ids: [], parentIndices: new Int32Array(), opacities: new Float32Array() },
      drawables: { count: 0, ids: [], parentPartIndices: new Int32Array() },
      update() {},
    };
    const ikCtrl = new Live2d.Live2dController(ikModel, { ...soloBundle, config: normIk });
    const ikDesk = new Desk.DeskState();
    ikDesk.mx = ikDesk.smx = 0.9; // 光标停在右侧但未激活鼠标
    ikDesk.onKey({ key: 'Q', row: 0, col: 8, hand: 'left', hold: true }, 2000);
    assert.equal(ikDesk.isUserActive(5200, 3500), true, '3.5s 内保持键鼠桌面活跃');
    assert.equal(ikDesk.isUserActive(5600, 3500), true, '长按未松开时保持活跃');
    ikDesk.onKeyUp({ key: 'Q', row: 0, col: 8 }, 2100);
    assert.equal(ikDesk.isUserActive(5200, 3500), true, '松键后 3.5s 内仍保持桌面');
    assert.equal(ikDesk.isUserActive(5600, 3500), false, '超过 3.5s 自动退出活跃回到常态全身');

    // 打字态（桌面显示）：ParamDeskMode=1，未动鼠标时 ParamMouseX 被门控为 0 不拉扯右臂，左臂精准解算到 Q 键
    ikDesk.onKey({ key: 'Q', row: 0, col: 8, hand: 'left', hold: true }, 6000);
    ikCtrl.step(6030, { desk: ikDesk, state: 'idle', reducedMotion: true });
    assert.equal(ikVals[0], 1, '桌面显示时 ParamDeskMode=1');
    assert.equal(ikVals[5], 0, '打字未碰鼠标时 ParamMouseActive=0');
    assert.equal(ikVals[6], 0, '未握鼠时 ParamMouseX 严格归零防漂移');
    const qRect = Desk.keyRect(0, 8);
    const qExpected = Live2d.solveLive2dArmIK(armCfgL, { x: qRect.cx, y: qRect.cy + 1.2 }, 8);
    assert.ok(Math.abs(ikVals[7] - qExpected.shoulderDeg) < 0.05 && Math.abs(ikVals[8] - qExpected.elbowDeg) < 0.05, 'Live2dController 精确写入左臂双骨骼 IK 转角');

    // 常态全身单任务干活（desk=null, tasks=1）→ ParamDeskMode=0, ParamWorkMode=1（打击器）
    ikCtrl.step(6100, { desk: null, state: 'work', phase: 'tool', tasks: 1, subagents: 0 });
    assert.equal(ikVals[0], 0, '收起键盘后切回全身 ParamDeskMode=0');
    assert.equal(ikVals[2], 1, '单任务工作启用打击器 ParamWorkMode=1');

    // 常态全身多任务/子代理干活（desk=null, tasks=1, subagents=2）→ ParamWorkMode=2（左手雷达屏+右手打击器）
    ikCtrl.step(6200, { desk: null, state: 'work', phase: 'tool', tasks: 1, subagents: 2 });
    assert.equal(ikVals[2], 2, '多任务/子代理启用雷达+打击器 ParamWorkMode=2');
    assert.ok(ikVals[4] > 0, '雷达扫描参数连续推进');

    // 常态深度趴睡（desk=null, state='sleep'）→ ParamSleepMode=1
    ikCtrl.step(6300, { desk: null, state: 'sleep' });
    assert.equal(ikVals[1], 1, '深度睡眠切入蜷身趴睡姿态 ParamSleepMode=1');

    // ---- v3.2：机位缓动、姿态交叉淡化、offsetX 键位映射、透视缩短前臂、捂眼偷看 ----
    const mkModel = (spec) => {
      const ids = spec.map((x) => x[0]);
      const vals = new Float32Array(ids.length);
      return {
        vals,
        idx: (id) => ids.indexOf(id),
        model: {
          parameters: {
            count: ids.length, ids,
            minimumValues: new Float32Array(spec.map((x) => x[1])),
            maximumValues: new Float32Array(spec.map((x) => x[2])),
            defaultValues: new Float32Array(ids.length),
            values: vals,
          },
          parts: { count: 0, ids: [], parentIndices: new Int32Array(), opacities: new Float32Array() },
          drawables: { count: 0, ids: [], parentPartIndices: new Int32Array() },
          update() {},
        },
      };
    };
    const v32Spec = [
      ['ParamDeskMode', 0, 1], ['ParamDeskBlend', 0, 1], ['ParamSleepMode', 0, 1], ['ParamWorkMode', 0, 2],
      ['ParamPrivacy', 0, 1], ['ParamPrivacyPeek', 0, 1], ['ParamEyeLOpen', 0, 2], ['ParamEyeROpen', 0, 2],
      ['ParamMouseActive', 0, 1], ['ParamArmLForm', 0, 2], ['ParamArmRForm', 0, 2],
      ['ParamArmLShoulder', -180, 180], ['ParamArmLElbow', -180, 180], ['ParamArmLWrist', -90, 90],
      ['ParamArmRShoulder', -180, 180], ['ParamArmRElbow', -180, 180], ['ParamArmRWrist', -90, 90],
    ];
    const v32Arm = {
      left: { shoulder: [96, 110], elbow: [82, 152], tip: [92, 206], bend: -1, sign: 1, wristFollow: 0.6, short: { tip: [97, 190], reach: 88 } },
      right: { shoulder: [192, 110], elbow: [206, 152], tip: [196, 206], bend: 1, sign: 1, wristFollow: 0.6, short: { tip: [191, 190], reach: 88 } },
    };
    const v32Cfg = normalizeLive2dConfig({ mode: 'full', idleDeskMs: 3500, armIk: v32Arm }, 'character.model3.json');
    // live2d.hang: grip height + hanging scale, clamped; a missing / bad gripY is refused
    assert.deepEqual(normalizeLive2dConfig({ hang: { gripY: -5, scale: 0.93 } }, 'a.model3.json').hang, { gripY: -5, scale: 0.93 });
    assert.deepEqual(normalizeLive2dConfig({ hang: { gripY: -99, scale: 0.2 } }, 'a.model3.json').hang, { gripY: -40, scale: 0.8 }, 'hang 超范围的夹回来');
    assert.deepEqual(normalizeLive2dConfig({ hang: { gripY: 42, scale: 0.88, topY: 24 } }, 'a.model3.json').hang, { gripY: 42, scale: 0.88, topY: 24 }, '横趴拎起支持正 gripY 与自定义 topY');
    assert.deepEqual(normalizeLive2dConfig({ hang: { gripY: 999, scale: 1, topY: 150, gripX: 999 } }, 'a.model3.json').hang, { gripY: 120, scale: 1, topY: 80, gripX: 216 }, 'hang 上限夹回');
    assert.deepEqual(normalizeLive2dConfig({ hang: { gripY: 39.5, scale: 1, topY: 39.5, gripX: 143.77 } }, 'a.model3.json').hang, { gripY: 39.5, scale: 1, topY: 39.5, gripX: 143.77 }, 'hang 支持自定义 gripX');
    assert.deepEqual(normalizeLive2dConfig({ hang: { gripY: 10, gripX: 10 } }, 'a.model3.json').hang, { gripY: 10, scale: 1, gripX: 72 }, 'hang.gripX 下限夹回');
    assert.throws(() => normalizeLive2dConfig({ hang: { gripY: 10, topY: 'bad' } }, 'a.model3.json'), /hang\.topY/);
    assert.throws(() => normalizeLive2dConfig({ hang: { gripY: 10, gripX: 'bad' } }, 'a.model3.json'), /hang\.gripX/);
    assert.deepEqual(normalizeLive2dConfig({ hang: { gripY: 3 } }, 'a.model3.json').hang, { gripY: 3, scale: 1 }, '没写 scale 就不缩');
    assert.throws(() => normalizeLive2dConfig({ hang: { scale: 0.9 } }, 'a.model3.json'), /hang\.gripY/);
    assert.throws(() => normalizeLive2dConfig({ hang: [1, 2] }, 'a.model3.json'), /live2d\.hang/);
    assert.equal(normalizeLive2dConfig({}, 'a.model3.json').hang, undefined);
    assert.deepEqual(v32Cfg.armIk.left.short, { tip: [97, 190], reach: 88 }, 'armIk.short 规范化保留');
    assert.throws(() => normalizeLive2dConfig({ mode: 'full', armIk: { left: { ...v32Arm.left, short: { tip: [1, 2], reach: -3 } } } }, 'a.model3.json'), /short\.reach/);
    const petDeskV32 = { offsetX: 16, offsetY: 3, scale: 0.82 };

    // 1) 机位缓动：浮现 220ms 到位、收起 280ms 到位，ParamDeskBlend 在中点干脆切换避免四臂半透明重影
    {
      const m = mkModel(v32Spec);
      const c = new Live2d.Live2dController(m.model, { ...soloBundle, config: v32Cfg });
      const d = new Desk.DeskState();
      c.step(10000, { desk: null, state: 'idle', petDesk: petDeskV32 });
      assert.equal(c.deskBlend, 0, '首帧直达全身机位');
      d.onKey({ key: 'Q', row: 0, col: 8, hand: 'left' }, 10010);
      c.step(10016, { desk: d, state: 'idle', petDesk: petDeskV32 });
      c.step(10120, { desk: d, state: 'idle', petDesk: petDeskV32 });
      assert.ok(c.deskBlend > 0.2 && c.deskBlend < 0.95, `浮现过程中机位渐进（${c.deskBlend.toFixed(3)}）`);
      c.step(10260, { desk: d, state: 'idle', petDesk: petDeskV32 });
      assert.equal(c.deskBlend, 1, '220ms 后桌前近景到位');
      assert.equal(m.vals[m.idx('ParamDeskMode')], 1);
      assert.equal(m.vals[m.idx('ParamDeskBlend')], 1, '桌前姿态完全显现');
      // 收起：ParamDeskMode 立即为 0，机位 280ms 单调回落，ParamDeskBlend 在缩放中点干脆切 1->0 杜绝四臂叠影
      let prev = 1;
      const seen = [];
      for (let t = 10280; t <= 10620; t += 20) {
        c.step(t, { desk: null, state: 'idle', petDesk: petDeskV32 });
        assert.equal(m.vals[m.idx('ParamDeskMode')], 0, '收起后 ParamDeskMode 立即为 0');
        assert.ok(c.deskBlend <= prev + 1e-9, '收起机位单调回落');
        prev = c.deskBlend;
        seen.push(m.vals[m.idx('ParamDeskBlend')]);
      }
      assert.ok(seen.every((v) => v === 0 || v === 1) && seen.includes(1) && seen.includes(0), `收起过程中 ParamDeskBlend 干脆切换无半透明四臂重影：${seen.join(',')}`);
      assert.equal(c.deskBlend, 0, '280ms 后回到全身机位');
      assert.equal(m.vals[m.idx('ParamDeskBlend')], 0);
    }

    // 2) 切到全身工作整绘姿态时首帧同步归零 deskBlend 与 ParamDeskBlend（零镜头滞后、零四臂重影）
    {
      const m = mkModel(v32Spec);
      const c = new Live2d.Live2dController(m.model, { ...soloBundle, config: v32Cfg });
      const d = new Desk.DeskState();
      d.onKey({ key: 'Q', row: 0, col: 8, hand: 'left' }, 20000);
      c.step(20010, { desk: d, state: 'idle', petDesk: petDeskV32 });
      c.step(20060, { desk: null, state: 'work', phase: 'tool', tasks: 1 });
      assert.equal(m.vals[m.idx('ParamWorkMode')], 1);
      assert.equal(m.vals[m.idx('ParamDeskBlend')], 0, '工作整绘态立即隐藏桌前身体');
      assert.equal(c.deskBlend, 0, 'desk->work1 首帧同步归零 deskBlend，无 520ms 镜头缩放滞后');
      c.step(20200, { desk: null, state: 'work', phase: 'tool', tasks: 1 });
      assert.equal(m.vals[m.idx('ParamDeskBlend')], 0);
      assert.equal(c.deskBlend, 0);
    }

    // 3) desk.offsetX 进入 IK 键位映射；近排键切透视缩短前臂、远排键用伸展前臂；捂眼/握鼠时隐藏打字臂
    {
      const m = mkModel(v32Spec);
      const c = new Live2d.Live2dController(m.model, { ...soloBundle, config: v32Cfg });
      const d = new Desk.DeskState();
      d.onKey({ key: 'Q', row: 0, col: 8, hand: 'left', hold: true }, 30000);
      c.step(30030, { desk: d, state: 'idle', petDesk: petDeskV32, reducedMotion: true });
      const q = Desk.keyRect(0, 8);
      const qPt = Desk.mapDeskPoint(petDeskV32, q.cx, q.cy);
      const solQ = Live2d.solveLive2dArmIK(v32Cfg.armIk.left, { x: qPt.x, y: qPt.y + 1.2 }, 8);
      assert.ok(Math.abs(m.vals[m.idx('ParamArmLShoulder')] - solQ.shoulderDeg) < 0.05, 'IK 目标使用 offsetX 平移后的 Q 键帽');
      assert.equal(m.vals[m.idx('ParamArmLForm')], 0, '远排 Q 键使用伸展前臂');
      d.onKeyUp({ key: 'Q', row: 0, col: 8 }, 30040);
      d.onKey({ key: 'Alt', row: 3, col: 7, hand: 'left', hold: true }, 30100);
      c.step(30130, { desk: d, state: 'idle', petDesk: petDeskV32, reducedMotion: true });
      const held = [...d.heldKeys.values()].find((it) => it.key === 'Alt');
      const armSide = held.hand === 'left' ? v32Cfg.armIk.left : v32Cfg.armIk.right;
      const kPt = Desk.mapDeskPoint(petDeskV32, held.kx, held.ky);
      assert.equal(Live2d.pickArmForm(armSide, { x: kPt.x, y: kPt.y + 1.2 }), 1, '测试前提：近排键在 short.reach 内');
      assert.equal(m.vals[m.idx(held.hand === 'left' ? 'ParamArmLForm' : 'ParamArmRForm')], 1, '近排键切换透视缩短前臂');
      d.setPassword(true, 30200);
      d.coverT = 1;
      c.step(30230, { desk: d, state: 'idle', petDesk: petDeskV32, reducedMotion: true });
      assert.equal(m.vals[m.idx('ParamArmLForm')], 2, '捂眼时隐藏打字臂（左）');
      assert.equal(m.vals[m.idx('ParamArmRForm')], 2, '捂眼时隐藏打字臂（右）');
    }
    // pickArmForm 滞回：边界附近不来回闪切
    assert.equal(Live2d.pickArmForm(v32Arm.left, { x: 96, y: 110 + 88 }, 0), 0, '刚好等于 reach 时保持伸展（需越过 -2.5 滞回）');
    assert.equal(Live2d.pickArmForm(v32Arm.left, { x: 96, y: 110 + 88 }, 1), 1, '已是缩短形态时在 +2.5 滞回内保持');
    assert.equal(Live2d.pickArmForm(v32Arm.left, { x: 96, y: 110 + 80 }, 0), 1);
    assert.equal(Live2d.pickArmForm({ shoulder: [0, 0], elbow: [0, 1], tip: [0, 2] }, { x: 0, y: 1 }, 0), 0, '未配置 short 时恒为伸展前臂');
    assert.equal(Live2d.shortArmChain(v32Arm.left).tip, v32Arm.left.short.tip);

    // 带腕关节转轴时：迭代补偿腕部旋转，最终指尖（腕转之后）精准命中键帽
    {
      const armW = { ...v32Cfg.armIk.left, wrist: [99.5, 176.7], tip: [114, 203.4], elbow: [75.9, 148.6], shoulder: [91.4, 115.3], wristFollow: 0.62 };
      for (const [r, c] of [[0, 8], [1, 6], [2, 5], [3, 7]]) {
        const kr = Desk.keyRect(r, c);
        const kp = Desk.mapDeskPoint(petDeskV32, kr.cx, kr.cy);
        const sol = Live2d.solveLive2dArmIK(armW, kp, 8);
        assert.ok(Math.hypot(sol.end.x - kp.x, sol.end.y - kp.y) < 0.3, `腕转补偿后指尖命中 (${r},${c})：误差 ${Math.hypot(sol.end.x - kp.x, sol.end.y - kp.y).toFixed(2)}`);
      }
      const rest = Live2d.solveLive2dArmIK(armW, { x: 114, y: 203.4 }, 0);
      assert.ok(Math.abs(rest.shoulderDeg) < 1e-6 && Math.abs(rest.elbowDeg) < 1e-6 && Math.abs(rest.wristDeg) < 1e-6, '静止位仍为零转角');
    }

    // Cubism Core 6 blendModes 平面布局：颜色混合取 [i]，不能按 [i * 2] 交错读取
    {
      const drw = { count: 3, blendModes: new Int32Array([0, 1, 0, 0, 0, 0]) };
      assert.equal(Live2d.colorBlendOf(drw, 0), 0);
      assert.equal(Live2d.colorBlendOf(drw, 1), 1, '第 1 个图层的颜色混合在 blendModes[1]');
      assert.equal(Live2d.colorBlendOf(drw, 2), 0, '第 2 个图层不会误读到 blendModes[4]/别层的叠加模式');
      assert.equal(Live2d.colorBlendOf({ count: 2 }, 0), -1, 'Core 5 无 blendModes 时回退 -1');
      assert.equal(Live2d.colorBlendOf(drw, 3), -1, '越界返回 -1');
    }

    // 4) 捂眼偷看：固定节奏悄悄挪开一只手，同侧（角色左眼）睁开
    assert.equal(Live2d.privacyPeekAt(0), 0);
    assert.equal(Live2d.privacyPeekAt(1000), 0);
    assert.ok(Live2d.privacyPeekAt(2300 + 600) > 0.99, '偷看保持段完全挪开');
    assert.ok(Live2d.privacyPeekAt(2300 + 100) > 0 && Live2d.privacyPeekAt(2300 + 100) < 1, '偷看缓入');
    assert.equal(Live2d.privacyPeekAt(4200 + 1000), 0, '周期循环');
    {
      const m = mkModel(v32Spec);
      const c = new Live2d.Live2dController(m.model, { ...soloBundle, config: v32Cfg });
      const d = new Desk.DeskState();
      d.setPassword(true, 40000);
      d.coverT = 1;
      for (let t = 40000; t <= 41000; t += 20) c.step(t, { desk: d, state: 'idle', petDesk: petDeskV32 });
      assert.equal(m.vals[m.idx('ParamPrivacyPeek')], 0, '刚捂眼时不偷看');
      assert.ok(m.vals[m.idx('ParamEyeLOpen')] < 0.2, '捂眼时双眼闭合');
      for (let t = 41020; t <= 42950; t += 20) c.step(t, { desk: d, state: 'idle', petDesk: petDeskV32 });
      assert.ok(m.vals[m.idx('ParamPrivacyPeek')] > 0.95, '约 2.3s 后悄悄挪手偷看');
      assert.ok(m.vals[m.idx('ParamEyeLOpen')] > 0.95 && m.vals[m.idx('ParamEyeLOpen')] <= 1.0001, '偷看时同侧眼睛正常睁开（不瞪成 2.0 惊讶大眼）');
      assert.ok(m.vals[m.idx('ParamEyeROpen')] < 0.2, '另一只眼仍闭着');
      c.step(42970, { desk: d, state: 'idle', petDesk: petDeskV32, reducedMotion: true });
      assert.equal(m.vals[m.idx('ParamPrivacyPeek')], 0, '减少动态效果时不偷看');
    }

    // 5) 连续满宽曲线袖（ParamHandLX/Y & ParamHandRX/Y）：直接输出含偏移/缩放的精确舞台坐标，鼠标态掌心自然下移
    {
      const splineSpec = [
        ['ParamHandLX', 52, 176, 78], ['ParamHandLY', 172, 218, 201],
        ['ParamHandRX', 126, 256, 198], ['ParamHandRY', 172, 218, 201],
        ['ParamDeskMode', 0, 1, 0], ['ParamDeskBlend', 0, 1, 0], ['ParamMouseActive', 0, 1, 0],
      ];
      const spCfg = {
        ...v32Cfg,
        armIk: {
          left: { shoulder: [96, 108], elbow: [72, 154], wrist: [78, 180], tip: [78, 201], bend: -1, sign: 1, wristFollow: 0.8 },
          right: { shoulder: [192, 108], elbow: [216, 154], wrist: [198, 180], tip: [198, 201], bend: 1, sign: 1, wristFollow: 0.8 },
        },
      };
      const spDesk = { offsetX: 12, offsetY: 5, scale: 0.9 };
      const m = mkModel(splineSpec);
      const c = new Live2d.Live2dController(m.model, { ...soloBundle, config: spCfg });
      const d = new Desk.DeskState();
      c.step(50000, { desk: d, state: 'idle', petDesk: spDesk, reducedMotion: true });
      assert.equal(m.vals[m.idx('ParamHandLX')], 78, '静止态左手 X 停在 rest tip');
      assert.equal(m.vals[m.idx('ParamHandRX')], 198, '静止态右手 X 停在 rest tip');
      d.onKey({ key: 'F', row: 1, col: 6, hand: 'left', hold: true }, 50050);
      c.step(50080, { desk: d, state: 'idle', petDesk: spDesk, reducedMotion: true });
      const fKr = Desk.keyRect(1, 6);
      const fPt = Desk.mapDeskPoint(spDesk, fKr.cx, fKr.cy);
      assert.ok(Math.abs(m.vals[m.idx('ParamHandLX')] - fPt.x) < 0.05, '左手 ParamHandLX 精确命中映射后键帽 X');
      assert.ok(Math.abs(m.vals[m.idx('ParamHandLY')] - (fPt.y + 1.2)) < 0.05, '左手 ParamHandLY 精确命中映射后按压 Y');
      d.onMouseMove(0.2, 0.2, 50120);
      d.onMouseMove(0.5, 0.5, 50200);
      d.smx = 0.5; d.smy = 0.5;
      c.step(50220, { desk: d, state: 'idle', petDesk: spDesk, reducedMotion: true });
      const mp = d.mousePos();
      const mPt = Desk.mapDeskPoint(spDesk, mp.x, mp.y + 7);
      assert.ok(Math.abs(m.vals[m.idx('ParamHandRX')] - mPt.x) < 0.05, '右手握鼠沿同一坐标轴平滑滑到鼠标 X');
      assert.ok(Math.abs(m.vals[m.idx('ParamHandRY')] - mPt.y) < 0.05, '无 armRShoulder 时鼠标 Y 自然下移覆盖按键');

      // 5c) 可选 deskLean：按中区 B 键时身体向左倾身侧移，同时经逆变换保持指尖精确落在真实 B 键帽上；按 H 键向右倾身；reducedMotion 归零
      const lCfg = {
        ...spCfg,
        deskLean: { shiftX: 14, tiltDeg: 6.5, bounceY: 2.2, follow: 0.42, mouseShiftX: 9, anchorRest: 0.72, pivotY: 236 },
      };
      const ml = mkModel(splineSpec);
      const cl = new Live2d.Live2dController(ml.model, { ...soloBundle, config: lCfg });
      const dl = new Desk.DeskState();
      dl.onKey({ key: 'B', row: 2, col: 4, hand: 'left', hold: true }, 54000);
      for (let i = 1; i <= 40; i++) cl.step(54000 + i * 16, { desk: dl, state: 'idle', petDesk: spDesk });
      assert.ok(cl.deskLeanX < -10 && cl.deskLeanRad < -0.07, `按 B 键应明显向左倾身侧移，实得 x=${cl.deskLeanX}, rad=${cl.deskLeanRad}`);
      const bLocalX = ml.vals[ml.idx('ParamHandRX')];
      const bLocalY = ml.vals[ml.idx('ParamHandRY')];
      assert.ok(bLocalX > 150, `倾身补偿后右手局部 X 应显著收回减少拉扯，实得 ${bLocalX}`);
      const cL = Math.cos(cl.deskLeanRad), sL = Math.sin(cl.deskLeanRad);
      const wxB = 144 + cl.deskLeanX + (bLocalX - 144) * cL - (bLocalY - 236) * sL;
      const wyB = 236 + cl.deskLeanY + (bLocalX - 144) * sL + (bLocalY - 236) * cL;
      const bKr = Desk.keyRect(2, 4);
      const bWorld = Desk.mapDeskPoint(spDesk, bKr.cx, bKr.cy);
      assert.ok(Math.abs(wxB - bWorld.x) < 0.35 && Math.abs(wyB - (bWorld.y + 1.2)) < 0.35, `正变换回世界坐标应精准落在 B 键帽 (${bWorld.x.toFixed(1)},${(bWorld.y+1.2).toFixed(1)})，实得 (${wxB.toFixed(1)},${wyB.toFixed(1)})`);
      dl.onKeyUp({ key: 'B', row: 2, col: 4 }, 55000);
      dl.onKey({ key: 'H', row: 1, col: 5, hand: 'right', hold: true }, 55020);
      for (let i = 1; i <= 45; i++) cl.step(55020 + i * 16, { desk: dl, state: 'idle', petDesk: spDesk });
      assert.ok(cl.deskLeanX > 8 && cl.deskLeanRad > 0.05, `按 H 键左手右探应向右倾身，实得 x=${cl.deskLeanX}, rad=${cl.deskLeanRad}`);
      cl.step(56000, { desk: dl, state: 'idle', petDesk: spDesk, reducedMotion: true });
      assert.equal(cl.deskLeanX, 0, 'reducedMotion 下 deskLeanX 归零');
      assert.equal(cl.deskLeanRad, 0, 'reducedMotion 下 deskLeanRad 归零');

      // 双手交替往中间够（G 区 ↔ H 区，每秒 4 键）：两手贡献相互抵消，身体不随每个键左右来回摇
      {
        const ma = mkModel(splineSpec);
        const ca = new Live2d.Live2dController(ma.model, { ...soloBundle, config: lCfg });
        const da = new Desk.DeskState();
        let t = 60000, next = t, k = 0, lo = Infinity, hi = -Infinity;
        for (let i = 0; i < 300; i++) {
          t += 8;
          if (t >= next) { da.onKey({ key: `K${k}`, row: 1, col: k % 2 ? 5 : 3, hand: k % 2 ? 'right' : 'left' }, t); k++; next += 250; }
          ca.step(t, { desk: da, state: 'idle', petDesk: spDesk });
          if (i > 150) { lo = Math.min(lo, ca.deskLeanX); hi = Math.max(hi, ca.deskLeanX); }
        }
        assert.ok(hi - lo < 6, `双手交替跨中区敲击时侧移峰峰值应 < 6px，实得 ${(hi - lo).toFixed(2)}`);
      }
      // 握鼠时画面左手代敲最右侧 Esc：局部目标超出 ParamHandLX 上限时身体多侧移一点，指尖仍落在键帽上
      {
        const mm = mkModel(splineSpec);
        const cm = new Live2d.Live2dController(mm.model, { ...soloBundle, config: lCfg });
        const dm = new Desk.DeskState();
        const t = 70000;
        dm.onMouseMove(0.2, 0.5, t); dm.onMouseMove(0.8, 0.5, t + 30); dm.smx = 0.8; dm.smy = 0.5;
        cm.step(t + 40, { desk: dm, state: 'idle', petDesk: spDesk });
        dm.onKey({ key: 'Esc', row: 0, col: 0, hand: 'left', hold: true }, t + 60);
        for (let i = 1; i <= 60; i++) cm.step(t + 60 + i * 16, { desk: dm, state: 'idle', petDesk: spDesk });
        const ex = mm.vals[mm.idx('ParamHandLX')], ey = mm.vals[mm.idx('ParamHandLY')];
        assert.ok(ex < 175.9, `Esc 局部目标应被倾身送回 ParamHandLX 范围内，实得 ${ex}`);
        const r = cm.deskLeanRad * cm.deskBlend, cE = Math.cos(r), sE = Math.sin(r);
        const wx = 144 + cm.deskLeanX * cm.deskBlend + (ex - 144) * cE - (ey - 236) * sE;
        const eKr = Desk.keyRect(0, 0);
        const eWorld = Desk.mapDeskPoint(spDesk, eKr.cx, eKr.cy);
        assert.ok(Math.abs(wx - eWorld.x) < 0.8, `握鼠代敲 Esc 指尖应落在键帽上 (${eWorld.x.toFixed(1)})，实得 ${wx.toFixed(1)}`);
      }

      // 5d) 可选五指盲打 armIk.*.fingers：按指法选手指（ParamFingerL/R），手部锚点 + 手指偏移精确落在键帽上；
      //     静止时手停在 home 基准键排；握鼠/捂眼回到 0；单指敲击贴图（CatParam*HandDown）保持隐藏
      {
        const fSpec = [...splineSpec, ['ParamFingerL', 0, 6, 0], ['ParamFingerR', 0, 6, 0], ['CatParamLeftHandDown', 0, 1, 0], ['CatParamRightHandDown', 0, 1, 0], ['ParamPrivacy', 0, 1, 0]];
        const fL = { index: [8.69, 9.52], middle: [-2.52, 11.84], ring: [-3.9, 12.1], pinky: [-11.32, 11.93], thumb: [16.02, 9.43], bounce: 0.3, home: [93.7, 194.3] };
        const fR = { index: [-8.69, 9.52], middle: [2.52, 11.84], ring: [3.9, 12.1], pinky: [11.32, 11.93], thumb: [-16.02, 9.43], bounce: 0.3, home: [174.1, 194.3] };
        const norm = normalizeLive2dConfig({
          mode: 'full', idleDeskMs: 3500,
          armIk: { left: { ...spCfg.armIk.left, fingers: fL }, right: { ...spCfg.armIk.right, fingers: fR } },
        }, 'character.model3.json');
        assert.deepEqual(norm.armIk.right.fingers.home, [174.1, 194.3], 'fingers.home 通过配置校验');
        assert.deepEqual(norm.armIk.left.fingers.index, [8.69, 9.52], 'fingers.index 通过配置校验');
        const fCfg = { ...spCfg, armIk: norm.armIk };
        const press = (ev, extra = {}) => {
          const mf = mkModel(fSpec);
          const cf = new Live2d.Live2dController(mf.model, { ...soloBundle, config: fCfg });
          const df = new Desk.DeskState();
          const t0 = 80000;
          if (extra.mouse) { df.onMouseMove(0.2, 0.5, t0); df.onMouseMove(0.8, 0.5, t0 + 30); df.smx = 0.8; df.smy = 0.5; }
          if (ev) df.onKey({ ...ev, hold: true }, t0 + 40);
          for (let i = 1; i <= 40; i++) cf.step(t0 + 40 + i * 16, { desk: df, state: 'idle', petDesk: spDesk, reducedMotion: true });
          const v = (id) => mf.vals[mf.idx(id)];
          return { v, cf };
        };
        const rest = press(null);
        assert.ok(Math.abs(rest.v('ParamHandRX') - 174.1) < 1e-3, '五指模式静止时右手停在 home 基准键排');
        assert.equal(rest.v('ParamFingerR'), 1, '静止为悬停手势');
        const cases = [
          [{ key: 'A', row: 1, col: 0, hand: 'left' }, 'R', 5, fR.pinky],
          [{ key: 'S', row: 1, col: 1, hand: 'left' }, 'R', 4, fR.ring],
          [{ key: 'D', row: 1, col: 2, hand: 'left' }, 'R', 3, fR.middle],
          [{ key: 'F', row: 1, col: 3, hand: 'left' }, 'R', 2, fR.index],
          [{ key: 'J', row: 1, col: 6, hand: 'right' }, 'L', 2, fL.index],
          [{ key: 'K', row: 1, col: 7, hand: 'right' }, 'L', 3, fL.middle],
          [{ key: 'L', row: 1, col: 8, hand: 'right' }, 'L', 4, fL.ring],
          [{ key: '↵', row: 1, col: 8, hand: 'right' }, 'L', 5, fL.pinky],
        ];
        for (const [ev, side, code, off] of cases) {
          const { v } = press(ev);
          assert.equal(v(`ParamFinger${side}`), code, `${ev.key} 应用手指编码 ${code}`);
          const kr = Desk.keyRect(ev.row, ev.col);
          const kw = Desk.mapDeskPoint(spDesk, kr.cx, kr.cy);
          const tipX = v(`ParamHand${side}X`) + off[0];
          const tipY = v(`ParamHand${side}Y`) + off[1];
          assert.ok(Math.abs(tipX - kw.x) < 0.05 && Math.abs(tipY - (kw.y + 1.2 * 0.3)) < 0.05,
            `${ev.key} 指尖应落在键帽上 (${kw.x.toFixed(1)},${kw.y.toFixed(1)})，实得 (${tipX.toFixed(1)},${tipY.toFixed(1)})`);
          assert.equal(v('CatParamLeftHandDown'), 0, '五指模式下旧单指敲击贴图保持隐藏（左）');
          assert.equal(v('CatParamRightHandDown'), 0, '五指模式下旧单指敲击贴图保持隐藏（右）');
        }
        const sp = press({ key: '␣', row: 3, col: 4, hand: 'left' });
        assert.ok(sp.v('ParamFingerL') === 6 || sp.v('ParamFingerR') === 6, '空格用拇指');
        const mb = press({ key: 'A', row: 1, col: 0, hand: 'left' }, { mouse: true });
        assert.equal(mb.v('ParamFingerR'), 1, '握鼠时右手五指悬停在鼠标上');
        assert.equal(mb.v('ParamFingerL'), 2, '握鼠时左手单手代敲另一半区用食指');

        // 鼠标点击：左键食指、右键中指，指尖落在桌面鼠标对应按键上；旧握鼠贴图的按键反光参数保持 0
        const fSpecM = [...fSpec, ['ParamMouseLeftDown', 0, 1, 0], ['ParamMouseRightDown', 0, 1, 0]];
        const click = (left, right) => {
          const mf = mkModel(fSpecM);
          const cf = new Live2d.Live2dController(mf.model, { ...soloBundle, config: fCfg });
          const df = new Desk.DeskState();
          const t0 = 90000;
          df.onMouseMove(0.2, 0.5, t0); df.onMouseMove(0.7, 0.5, t0 + 30); df.smx = 0.7; df.smy = 0.5;
          df.onMouseButton(left, right, t0 + 40);
          for (let i = 1; i <= 40; i++) cf.step(t0 + 40 + i * 16, { desk: df, state: 'idle', petDesk: spDesk, reducedMotion: true });
          const v = (id) => mf.vals[mf.idx(id)];
          const mp = df.mousePos();
          return { v, mp };
        };
        for (const [left, right, code, off, dx] of [[true, false, 2, fR.index, -6.8], [false, true, 3, fR.middle, 6.8]]) {
          const { v, mp } = click(left, right);
          assert.equal(v('ParamFingerR'), code, `鼠标${left ? '左' : '右'}键用${left ? '食' : '中'}指`);
          const bw = Desk.mapDeskPoint(spDesk, mp.x + dx, mp.y + 4.5);
          const tipX = v('ParamHandRX') + off[0];
          const tipY = v('ParamHandRY') + off[1];
          assert.ok(Math.abs(tipX - bw.x) < 0.05 && Math.abs(tipY - (bw.y + 0.4)) < 0.05,
            `鼠标按键指尖应落在按键上 (${bw.x.toFixed(1)},${bw.y.toFixed(1)})，实得 (${tipX.toFixed(1)},${tipY.toFixed(1)})`);
          assert.equal(v('ParamMouseLeftDown') + v('ParamMouseRightDown'), 0, '五指模式不叠旧握鼠按键反光');
        }

        // 鼠标在画面左侧：画面左手握鼠标（左键食指在画面右半边、右键中指在左半边），画面右手留在静止位
        const spDeskL = { ...spDesk, offsetX: 40, mouseSide: 'left' }; // 键盘右移，鼠标落在画面左手可达范围内
        const clickL = (left, right) => {
          const mf = mkModel(fSpecM);
          const cf = new Live2d.Live2dController(mf.model, { ...soloBundle, config: fCfg });
          const df = new Desk.DeskState();
          df.mouseSide = 'left';
          const t0 = 92000;
          df.onMouseMove(0.2, 0.5, t0); df.onMouseMove(0.7, 0.5, t0 + 30); df.smx = 0.7; df.smy = 0.5;
          df.onMouseButton(left, right, t0 + 40);
          for (let i = 1; i <= 40; i++) cf.step(t0 + 40 + i * 16, { desk: df, state: 'idle', petDesk: spDeskL, reducedMotion: true });
          return { v: (id) => mf.vals[mf.idx(id)], mp: df.mousePos() };
        };
        for (const [left, right, code, off, dx] of [[true, false, 2, fL.index, 6.8], [false, true, 3, fL.middle, -6.8]]) {
          const { v, mp } = clickL(left, right);
          assert.equal(v('ParamFingerL'), code, `左侧鼠标${left ? '左' : '右'}键用画面左手${left ? '食' : '中'}指`);
          const bw = Desk.mapDeskPoint(spDeskL, mp.x + dx, mp.y + 4.5);
          const tipX = v('ParamHandLX') + off[0];
          const tipY = v('ParamHandLY') + off[1];
          assert.ok(Math.abs(tipX - bw.x) < 0.05 && Math.abs(tipY - (bw.y + 0.4)) < 0.05,
            `左侧鼠标按键指尖应落在按键上 (${bw.x.toFixed(1)},${bw.y.toFixed(1)})，实得 (${tipX.toFixed(1)},${tipY.toFixed(1)})`);
          assert.equal(v('ParamFingerR'), 1, '画面右手不去握鼠标，保持悬停');
          assert.ok(Math.abs(v('ParamHandRX') - fR.home[0]) < 0.05, '画面右手停在自己的基准键位');
        }

        // 组合键：同一只手小指按住 Shift/Ctrl，再用食指/中指/无名指按键 → 7/8/9，按键手指仍精确落在键帽上
        const fC = { ...fR, pinkyIndex: [-9.73, 11.67], pinkyMiddle: [1.14, 10.72], pinkyRing: [3.56, 11.15] };
        const normC = normalizeLive2dConfig({ mode: 'full', armIk: { left: { ...spCfg.armIk.left, fingers: fL }, right: { ...spCfg.armIk.right, fingers: fC } } }, 'character.model3.json');
        assert.deepEqual(normC.armIk.right.fingers.pinkyMiddle, [1.14, 10.72], '组合手势偏移通过配置校验');
        const comboCfg = { ...spCfg, armIk: normC.armIk };
        const fSpec9 = fSpec.map((x) => (x[0] === 'ParamFingerL' || x[0] === 'ParamFingerR' ? [x[0], 0, 9, 0] : x));
        const combo = (mod, ev) => {
          const mf = mkModel(fSpec9);
          const cf = new Live2d.Live2dController(mf.model, { ...soloBundle, config: comboCfg });
          const df = new Desk.DeskState();
          const t0 = 95000;
          df.onKey({ ...mod, hold: true }, t0);
          df.onKey({ ...ev, hold: true }, t0 + 120);
          for (let i = 1; i <= 40; i++) cf.step(t0 + 120 + i * 16, { desk: df, state: 'idle', petDesk: spDesk, reducedMotion: true });
          return (id) => mf.vals[mf.idx(id)];
        };
        const shift = { key: '⇧', row: 2, col: 0, hand: 'left' };
        for (const [ev, code, off] of [
          [{ key: 'F', row: 1, col: 3, hand: 'left' }, 7, fC.pinkyIndex],
          [{ key: 'C', row: 2, col: 2, hand: 'left' }, 8, fC.pinkyMiddle],
          [{ key: 'X', row: 2, col: 1, hand: 'left' }, 9, fC.pinkyRing],
        ]) {
          const v = combo(shift, ev);
          assert.equal(v('ParamFingerR'), code, `Shift+${ev.key} 用组合手势 ${code}`);
          const kr = Desk.keyRect(ev.row, ev.col);
          const kw = Desk.mapDeskPoint(spDesk, kr.cx, kr.cy);
          assert.ok(Math.abs(v('ParamHandRX') + off[0] - kw.x) < 0.05, `Shift+${ev.key} 按键手指落在键帽上`);
        }
        assert.equal(combo({ key: 'Ctrl', row: 3, col: 0, hand: 'left' }, { key: 'C', row: 2, col: 2, hand: 'left' })('ParamFingerR'), 8, 'Ctrl+C 同样用组合手势');
        assert.equal(combo(shift, { key: 'A', row: 1, col: 0, hand: 'left' })('ParamFingerR'), 5, 'Shift+A（同为小指）保持单小指');
        assert.equal(combo(shift, { key: 'J', row: 1, col: 6, hand: 'right' })('ParamFingerL'), 2, '另一只手按 J 不受这只手的 Shift 影响');
      }

      // 5e) 桌前小生活（非减弱动效）：连续退格皱眉、回车点头、视线跟手、打字节奏、停手后的待机小动作；减弱动效时全部关闭
      {
        const fSpecL = [...splineSpec, ['ParamFingerL', 0, 9, 0], ['ParamFingerR', 0, 9, 0], ['ParamAngleY', -30, 30, 0], ['ParamEyeBallX', -1, 1, 0]];
        const fL = { index: [8.69, 9.52], middle: [-0.32, 13.05], ring: [-2.69, 13.22], pinky: [-11.32, 11.93], thumb: [16.02, 9.43], home: [93.7, 194.3] };
        const fR = { index: [-8.69, 9.52], middle: [0.32, 13.05], ring: [2.69, 13.22], pinky: [11.32, 11.93], thumb: [-16.02, 9.43], home: [174.1, 194.3] };
        const lifeCfg = { ...spCfg, armIk: normalizeLive2dConfig({ mode: 'full', armIk: { left: { ...spCfg.armIk.left, fingers: fL }, right: { ...spCfg.armIk.right, fingers: fR } } }, 'character.model3.json').armIk };
        const mkLife = (reducedMotion = false) => {
          const mf = mkModel(fSpecL);
          const cf = new Live2d.Live2dController(mf.model, { ...soloBundle, config: lifeCfg });
          const df = new Desk.DeskState();
          let t = 200000;
          const run = (ms, fn) => { const end = t + ms; while (t < end) { t += 16; if (fn) fn(t); cf.step(t, { desk: df, state: 'idle', petDesk: spDesk, reducedMotion }); } };
          const key = (ev) => { df.onKey(ev, t); };
          run(100);
          return { mf, cf, df, run, key, v: (id) => mf.vals[mf.idx(id)] };
        };
        const bs = { key: '⌫', row: 0, col: 8, hand: 'right' };
        {
          const s = mkLife();
          for (let i = 0; i < 3; i++) { s.key(bs); s.run(150); }
          s.run(300);
          assert.ok(s.cf.life.frown > 0.5, `连续退格三次应皱眉（frown=${s.cf.life.frown.toFixed(2)}）`);
          s.run(2500);
          assert.ok(s.cf.life.frown < 0.1, '停止退格后眉头舒展');
        }
        {
          const s = mkLife();
          s.run(200);
          const base = s.v('ParamAngleY');
          s.key({ key: '↵', row: 1, col: 8, hand: 'right' });
          s.run(260);
          assert.ok(s.cf.life.nod > 0.5 && s.v('ParamAngleY') < base - 2, `回车时点头（nod=${s.cf.life.nod.toFixed(2)}, angleY ${base.toFixed(1)}→${s.v('ParamAngleY').toFixed(1)}）`);
          s.run(700);
          assert.equal(s.cf.life.nod, 0, '点头 0.5 秒内收回');
        }
        {
          // 眼睛先扫到键位、头随后慢慢跟过去（双手交替快打时头停在中间）
          const s = mkLife();
          for (let i = 0; i < 6; i++) { s.key({ key: 'A', row: 1, col: 0, hand: 'left' }); s.run(300); }
          const headRight = s.cf.lookX;
          s.key({ key: 'L', row: 1, col: 8, hand: 'right' });
          s.run(200);
          const eyeLeft = s.v('ParamEyeBallX');
          const headStill = s.cf.lookX;
          for (let i = 0; i < 6; i++) { s.key({ key: 'L', row: 1, col: 8, hand: 'right' }); s.run(300); }
          const headLeft = s.cf.lookX;
          assert.ok(headRight > 0.2 && headLeft < -0.2, `头随按键区域转向（A 区 ${headRight.toFixed(2)}，L 区 ${headLeft.toFixed(2)}）`);
          assert.ok(eyeLeft < headStill - 0.2, `眼睛比头先扫到新键位（眼 ${eyeLeft.toFixed(2)}，头 ${headStill.toFixed(2)}）`);
        }
        {
          const s = mkLife();
          for (let i = 0; i < 12; i++) { s.key({ key: i % 2 ? 'J' : 'F', row: 1, col: i % 2 ? 6 : 3, hand: i % 2 ? 'right' : 'left' }); s.run(80); }
          assert.ok(s.cf.life.liftScale < 0.8, `快打抬手幅度变小（${s.cf.life.liftScale.toFixed(2)}）`);
          s.run(1500);
          for (let i = 0; i < 6; i++) { s.key({ key: 'F', row: 1, col: 3, hand: 'left' }); s.run(450); }
          assert.ok(s.cf.life.liftScale > 1.3, `慢打抬手幅度变大（${s.cf.life.liftScale.toFixed(2)}）`);
        }
        {
          const rnd = Math.random;
          Math.random = () => 0.01; // 固定选到“手指轮流轻点”
          try {
            const s = mkLife();
            s.key({ key: 'F', row: 1, col: 3, hand: 'left' });
            s.run(1000);
            assert.equal(s.cf.life.fidget, null, '刚停手时不做小动作');
            const seen = new Set();
            s.run(2600, () => { seen.add(s.v('ParamFingerL')); seen.add(s.v('ParamFingerR')); });
            assert.ok(seen.has(5) && seen.has(4) && seen.has(3) && seen.has(2), `停手后手指轮流轻点（出现过 ${[...seen].sort().join(',')}）`);
            s.key({ key: 'J', row: 1, col: 6, hand: 'right' });
            s.run(32);
            assert.equal(s.cf.life.fidget, null, '一按键立刻打断小动作');
          } finally {
            Math.random = rnd;
          }
        }
        {
          const s = mkLife(true);
          for (let i = 0; i < 3; i++) { s.key(bs); s.run(150); }
          s.key({ key: '↵', row: 1, col: 8, hand: 'right' });
          s.run(3500);
          assert.ok(!s.cf.life.live && s.cf.life.frown === 0 && s.cf.life.nod === 0 && s.cf.life.fidget === null, '减弱动效时桌前小生活全部关闭');
        }
      }
    }

    // 6) 深睡循环参数 ParamSleepCycle：深睡推进 [0,1)、减少动态效果固定展示 0.52、清醒归零
    {
      const slpSpec = [['ParamSleepMode', 0, 1, 0], ['ParamSleepCycle', 0, 1, 0], ['ParamBreath', 0, 1, 0]];
      const m = mkModel(slpSpec);
      const c = new Live2d.Live2dController(m.model, { ...soloBundle, config: v32Cfg });
      c.step(60000, { desk: null, state: 'idle' });
      assert.equal(m.vals[m.idx('ParamSleepMode')], 0);
      assert.equal(m.vals[m.idx('ParamSleepCycle')], 0, '清醒态 ParamSleepCycle 为 0');
      for (let i = 1; i <= 20; i++) c.step(60000 + i * 50, { desk: null, state: 'sleep' });
      assert.equal(m.vals[m.idx('ParamSleepMode')], 1);
      const c1 = m.vals[m.idx('ParamSleepCycle')];
      assert.ok(c1 > 0.1 && c1 < 0.9, `深睡态 ParamSleepCycle 应随时间推进，实得 ${c1}`);
      c.step(61500, { desk: null, state: 'sleep', reducedMotion: true });
      assert.ok(Math.abs(m.vals[m.idx('ParamSleepCycle')] - 0.52) < 0.001, '减少动态效果时定格展示完整 z z Z');
      c.step(61600, { desk: null, state: 'idle' });
      assert.equal(m.vals[m.idx('ParamSleepCycle')], 0, '醒来后 ParamSleepCycle 归零');
    }

    // 7) 纯 Live2D 包支持可选按状态图片覆盖（无 idle 仍保持 kind="live2d"，preview 兜底 idle）
    {
      const ovDir = path.join(root, 'l2d-state-override');
      fs.mkdirSync(ovDir, { recursive: true });
      fs.writeFileSync(path.join(ovDir, 'm.moc3'), fakeMoc3);
      fs.writeFileSync(path.join(ovDir, 't.png'), tinyPng);
      fs.writeFileSync(path.join(ovDir, 'preview.png'), tinyPng);
      fs.writeFileSync(path.join(ovDir, 'think.png'), tinyPng);
      fs.writeFileSync(path.join(ovDir, 'wave.png'), tinyPng);
      fs.writeFileSync(path.join(ovDir, 'm.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Moc: 'm.moc3', Textures: ['t.png'] } }));
      fs.writeFileSync(path.join(ovDir, 'pet.json'), JSON.stringify({
        name: 'OverrideLive2D',
        states: { think: 'think.png', wave: 'wave.png' },
        live2d: { model: 'm.model3.json', mode: 'full', preview: 'preview.png' },
      }));
      const ovPack = packs.importPetPack(ovDir);
      assert.equal(ovPack.kind, 'live2d', '无 states.idle 时保持 kind=live2d');
      assert.deepEqual(ovPack.states, { think: 'think.png', wave: 'wave.png' });
      const listed = packs.listPetPacks().find((x) => x.id === ovPack.id);
      assert.deepEqual(listed.states, { think: 'think.png', wave: 'wave.png' }, 'listPetPacks 保留按状态覆盖表');
      const imgs = packs.petPackImages(ovPack.id);
      assert.equal(imgs.kind, 'live2d');
      assert.ok(imgs.images.idle?.startsWith('data:image/png;base64,'), 'preview.png 继续兜底 images.idle');
      assert.ok(imgs.images.think?.startsWith('data:image/png;base64,'), 'petPackImages 返回 think 覆盖图');
      assert.ok(imgs.images.wave?.startsWith('data:image/png;base64,'), 'petPackImages 返回 wave 覆盖图');
      assert.equal(imgs.images.work, undefined, '未配置的状态不注入图片，交给 Live2D 渲染');
      packs.removePetPack(ovPack.id);
    }

    // 8) Live2D actionClips（透明 WebM VP9+Alpha / 动图片段）：魔数校验、安全路径与体积上限、懒加载与损坏拦截
    {
      const live2dCore = require('../build/core/pet-live2d.js');
      const fakeWebm = Buffer.concat([
        Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84]),
        Buffer.from('webm', 'ascii'),
        Buffer.alloc(32),
      ]);
      const fakeMkv = Buffer.concat([
        Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88]),
        Buffer.from('matroska', 'ascii'),
        Buffer.alloc(16),
      ]);
      assert.equal(live2dCore.detectClipMime(fakeWebm), 'video/webm', 'EBML+webm 识别为 video/webm');
      assert.equal(live2dCore.detectClipMime(fakeMkv), null, '非 webm DocType 的 EBML 容器被拦截');
      assert.equal(live2dCore.detectClipMime(tinyPng), 'image/png', 'PNG 动图支持作为 actionClip');
      assert.equal(live2dCore.detectClipMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), null, '无透明通道的 JPEG 不作为透明动作片段接收');
      assert.equal(live2dCore.detectClipMime(Buffer.from('<script>alert(1)</script>')), null, '脚本/HTML 内容被拦截');
      assert.equal(live2dCore.LIVE2D_CLIP_MAX, 20 * 1024 * 1024, '单动作片段上限为 20 MB');

      const clipDir = path.join(root, 'l2d-action-clips');
      fs.mkdirSync(path.join(clipDir, 'clips'), { recursive: true });
      fs.mkdirSync(path.join(clipDir, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(clipDir, 'm.moc3'), fakeMoc3);
      fs.writeFileSync(path.join(clipDir, 't.png'), tinyPng);
      fs.writeFileSync(path.join(clipDir, 'preview.png'), tinyPng);
      fs.writeFileSync(path.join(clipDir, 'assets', 'work_laptop_overlay.png'), tinyPng);
      fs.writeFileSync(path.join(clipDir, 'clips', 'celebrate.webm'), fakeWebm);
      fs.writeFileSync(path.join(clipDir, 'clips', 'restock.webm'), fakeWebm);
      fs.writeFileSync(path.join(clipDir, 'clips', 'work1.webm'), fakeWebm);
      fs.writeFileSync(path.join(clipDir, 'm.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Moc: 'm.moc3', Textures: ['t.png'] } }));
      fs.writeFileSync(path.join(clipDir, 'pet.json'), JSON.stringify({
        name: 'ClipLive2D',
        kind: 'live2d',
        live2d: {
          model: 'm.model3.json',
          mode: 'full',
          preview: 'preview.png',
          workLaptopOverlay: 'assets/work_laptop_overlay.png',
          actionClips: {
            celebrate: { file: 'clips/celebrate.webm', durationMs: 8833, stillMs: 4500 },
            restock: 'clips/restock.webm',
            work1: { file: 'clips/work1.webm', durationMs: 6000, stillMs: 2375, loop: true, bottomShow: 0.615 },
          },
          actionTransitions: {
            'work1->celebrate': { file: 'clips/celebrate.webm', durationMs: 1393, stillMs: 0, endsAt: 'peak', bottomShow: 0.587, keepsWorkLaptop: true },
            'celebrate->restock': { file: 'clips/restock.webm', durationMs: 1393, stillMs: 0, endsAt: 'peak', softExit: true },
          },
        },
      }));
      const clipPack = packs.importPetPack(clipDir);
      assert.equal(clipPack.kind, 'live2d');
      assert.equal(clipPack.live2d.workLaptopOverlay, 'assets/work_laptop_overlay.png', 'workLaptopOverlay 路径规范化并保留');
      assert.equal(clipPack.live2d.actionTransitions['work1->celebrate'].keepsWorkLaptop, true, '保留 keepsWorkLaptop 标记');
      assert.equal(clipPack.live2d.actionTransitions['celebrate->restock'].softExit, true, '保留 softExit 标记');
      assert.deepEqual(clipPack.live2d.actionClips, {
        celebrate: { file: 'clips/celebrate.webm', durationMs: 8833, stillMs: 4500 },
        restock: { file: 'clips/restock.webm' },
        work1: { file: 'clips/work1.webm', durationMs: 6000, stillMs: 2375, loop: true, bottomShow: 0.615 },
      });
      const clipMeta = packs.petPackImages(clipPack.id);
      assert.equal(clipMeta.live2d.actionClips.celebrate.durationMs, 8833, 'petPackImages 保留轻量 actionClips 元数据');
      assert.equal(clipMeta.live2d.actionClips.work1.loop, true, 'petPackImages 保留 loop 标记');
      assert.equal(clipMeta.live2d.actionClips.work1.bottomShow, 0.615, 'petPackImages 保留 bottomShow 对齐系数');
      assert.equal(clipMeta.actionClips, undefined, 'petPackImages 不携带二进制视频数据');
      const clipBundle = packs.petLive2dData(clipPack.id);
      assert.ok(clipBundle && clipBundle.actionClips && clipBundle.actionClips.celebrate && clipBundle.actionClips.restock && clipBundle.actionClips.work1, 'petLive2dData 按需返回 actionClips 资产');
      assert.ok(clipBundle.workLaptopOverlay && clipBundle.workLaptopOverlay.mime === 'image/png' && Buffer.from(clipBundle.workLaptopOverlay.data).equals(tinyPng), 'petLive2dData 返回 workLaptopOverlay 透明叠图资产');
      assert.equal(clipBundle.actionTransitions['work1->celebrate'].keepsWorkLaptop, true, 'bundle 保留 keepsWorkLaptop');
      assert.equal(clipBundle.actionTransitions['celebrate->restock'].softExit, true, 'bundle 保留 softExit');
      assert.equal(clipBundle.actionClips.celebrate.mime, 'video/webm');
      assert.equal(clipBundle.actionClips.celebrate.durationMs, 8833);
      assert.equal(clipBundle.actionClips.celebrate.stillMs, 4500);
      assert.equal(clipBundle.actionClips.work1.loop, true);
      assert.equal(clipBundle.actionClips.work1.bottomShow, 0.615);
      assert.ok(clipBundle.actionClips.celebrate.data instanceof Uint8Array && Buffer.from(clipBundle.actionClips.celebrate.data).equals(fakeWebm));
      assert.equal(clipBundle.actionClips.restock.mime, 'video/webm');
      assert.ok(packs.listPetPacks().some((p) => p.id === clipPack.id && p.live2d?.actionClips?.celebrate?.file === 'clips/celebrate.webm'), 'listPetPacks 校验并保留 actionClips');

      // 篡改已存储片段魔数 → verifyStoredLive2d / listPetPacks / petLive2dData 全部安全拦截
      const storedClip = path.join(packs.petsDir(), clipPack.id, 'live2d', 'clips', 'celebrate.webm');
      fs.writeFileSync(storedClip, Buffer.from('CORRUPTED_CLIP_DATA'));
      assert.equal(packs.petLive2dData(clipPack.id), null, '已存储动作片段被破坏时 petLive2dData 返回 null');
      assert.equal(packs.listPetPacks().some((p) => p.id === clipPack.id), false, '已存储动作片段被破坏时 listPetPacks 自动跳过');
      packs.removePetPack(clipPack.id);

      // 安全拦截：路径穿越、非法魔数、单片段超 20 MB
      const badClipDir = path.join(root, 'l2d-bad-clip');
      fs.mkdirSync(badClipDir, { recursive: true });
      fs.writeFileSync(path.join(badClipDir, 'm.moc3'), fakeMoc3);
      fs.writeFileSync(path.join(badClipDir, 't.png'), tinyPng);
      fs.writeFileSync(path.join(badClipDir, 'bad.webm'), Buffer.from('NOT_A_WEBM'));
      fs.writeFileSync(path.join(badClipDir, 'm.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Moc: 'm.moc3', Textures: ['t.png'] } }));
      fs.writeFileSync(path.join(badClipDir, 'pet.json'), JSON.stringify({ name: 'BadClip', live2d: { model: 'm.model3.json', actionClips: { celebrate: '../escape.webm' } } }));
      assert.throws(() => packs.importPetPack(badClipDir), /上级目录/, 'actionClips 禁止路径穿越');
      fs.writeFileSync(path.join(badClipDir, 'pet.json'), JSON.stringify({ name: 'BadClip', live2d: { model: 'm.model3.json', actionClips: { celebrate: 'bad.webm' } } }));
      assert.throws(() => packs.importPetPack(badClipDir), /WebM/, 'actionClips 拦截非法文件头');
      fs.writeFileSync(path.join(badClipDir, 'huge.webm'), fakeWebm);
      fs.truncateSync(path.join(badClipDir, 'huge.webm'), 20 * 1024 * 1024 + 1);
      fs.writeFileSync(path.join(badClipDir, 'pet.json'), JSON.stringify({ name: 'HugeClip', live2d: { model: 'm.model3.json', actionClips: { celebrate: 'huge.webm' } } }));
      assert.throws(() => packs.importPetPack(badClipDir), /超过 20 MB/, 'actionClips 拦截超过 20 MB 的单片段');
      fs.writeFileSync(path.join(badClipDir, 'ok.webm'), fakeWebm);
      fs.writeFileSync(path.join(badClipDir, 'pet.json'), JSON.stringify({ name: 'BadBottomShow', live2d: { model: 'm.model3.json', actionClips: { work1: { file: 'ok.webm', loop: true, bottomShow: 0.2 } } } }));
      assert.throws(() => packs.importPetPack(badClipDir), /bottomShow 必须是 0\.3 到 1/, 'actionClips 拦截越界 bottomShow');
      fs.writeFileSync(path.join(badClipDir, 'pet.json'), JSON.stringify({ name: 'BadBottomShow2', live2d: { model: 'm.model3.json', actionClips: { work1: { file: 'ok.webm', loop: true, bottomShow: 1.5 } } } }));
      assert.throws(() => packs.importPetPack(badClipDir), /bottomShow 必须是 0\.3 到 1/, 'actionClips 拦截大于 1 的 bottomShow');
      // 支持 506+ 过渡大包（>64 KB pet.json + 506 条独立 actionTransitions 文件 + petLive2dClip 白名单按需读取 + 1024 上限）；clipBreathAnchor 合法往返与越界拦截
      const manyMap = {};
      for (let i = 1; i <= 66; i++) manyMap[`act${i}`] = { file: 'ok.webm', durationMs: 1200 };
      const transDir = path.join(badClipDir, 'clips', 'transitions');
      fs.mkdirSync(transDir, { recursive: true });
      const transMap = {};
      const nodes23 = Array.from({ length: 23 }, (_, i) => `node${String(i + 1).padStart(2, '0')}`);
      for (const a of nodes23) {
        for (const b of nodes23) {
          if (a === b) continue;
          const rel = `clips/transitions/${a}__to__${b}.webm`;
          fs.writeFileSync(path.join(badClipDir, rel), fakeWebm);
          const key = (a === 'node01' && b === 'node02') ? `${a}__to__${b}` : `${a}->${b}`;
          transMap[key] = { file: rel, durationMs: 2600, stillMs: 1300, ...(a === 'node01' && b === 'node03' ? { endsAt: 'idle' } : {}) };
        }
      }
      transMap['node01->node01'] = 'ok.webm'; // 同节点自环自动忽略
      const manifestJson = JSON.stringify({
        name: 'Full506Pack',
        live2d: { model: 'm.model3.json', clipBreathAnchor: 0.3, actionClips: manyMap, actionTransitions: transMap },
      }, null, 2);
      assert.ok(Buffer.byteLength(manifestJson, 'utf8') > 64 * 1024, '506 条过渡清单超过旧 64 KB pet.json 上限');
      fs.writeFileSync(path.join(badClipDir, 'pet.json'), manifestJson);
      const manyImp = packs.importPetPack(badClipDir);
      assert.equal(Object.keys(manyImp.live2d.actionClips || {}).length, 66, 'actionClips 支持超过旧 64 条上限完整导入');
      assert.equal(Object.keys(manyImp.live2d.actionTransitions || {}).length, 506, '506 条有向 A→B 过渡全部校验并复制导入');
      assert.equal(manyImp.live2d.actionTransitions['node01->node02'].file, 'clips/transitions/node01__to__node02.webm', '__to__ 键名规范化为 ->');
      assert.equal(manyImp.live2d.actionTransitions['node01->node03'].endsAt, 'idle', '保留 endsAt=idle 标记');
      assert.equal(manyImp.live2d.actionTransitions['node01->node01'], undefined, '自环过渡自动忽略');
      const manyBnd = packs.petLive2dData(manyImp.id);
      assert.equal(Object.keys(manyBnd.actionClips || {}).length, 66);
      assert.equal(Object.keys(manyBnd.actionTransitions || {}).length, 506);
      const fetchedTr = packs.petLive2dClip(manyImp.id, 'clips/transitions/node01__to__node02.webm');
      assert.ok(fetchedTr && fetchedTr.mime === 'video/webm' && Buffer.from(fetchedTr.data).equals(fakeWebm), 'petLive2dClip 按需读取已声明过渡片段');
      assert.equal(packs.petLive2dClip(manyImp.id, '../pet.json'), null, 'petLive2dClip 拦截路径穿越');
      assert.equal(packs.petLive2dClip(manyImp.id, 'm.moc3'), null, 'petLive2dClip 拦截未在 actionClips/actionTransitions 声明的文件');
      assert.equal(manyImp.live2d.clipBreathAnchor, 0.3, 'clipBreathAnchor 合法值往返保留');
      packs.removePetPack(manyImp.id);
      fs.writeFileSync(path.join(badClipDir, 'pet.json'), JSON.stringify({ name: 'BadEndsAt', live2d: { model: 'm.model3.json', actionTransitions: { 'a->b': { file: 'ok.webm', endsAt: 'invalid' } } } }));
      assert.throws(() => packs.importPetPack(badClipDir), /endsAt/, 'actionTransitions 拦截非法 endsAt');
      fs.writeFileSync(path.join(badClipDir, 'pet.json'), JSON.stringify({ name: 'BadTrEscape', live2d: { model: 'm.model3.json', actionTransitions: { 'a->b': '../escape.webm' } } }));
      assert.throws(() => packs.importPetPack(badClipDir), /上级目录/, 'actionTransitions 禁止路径穿越');
      fs.writeFileSync(path.join(badClipDir, 'pet.json'), JSON.stringify({ name: 'BadBreathAnchor', live2d: { model: 'm.model3.json', clipBreathAnchor: 1.5, actionClips: { act1: 'ok.webm' } } }));
      assert.throws(() => packs.importPetPack(badClipDir), /clipBreathAnchor/, 'clipBreathAnchor 拦截越界值');
      fs.rmSync(clipDir, { recursive: true, force: true });
      fs.rmSync(badClipDir, { recursive: true, force: true });
    }

    // 9) 任意播中 A → B 直达过渡路由（actionTransitions 与 tr_A_to_B 均支持；peak 直切 B 峰值收尾、idle 完结不重播 B、缺失平滑回落）
    {
      assert.deepEqual(Live2d.parseDirectTransitionKey('warmup->headPat'), { from: 'warmup', to: 'headPat' });
      assert.deepEqual(Live2d.parseDirectTransitionKey('warmup__to__headPat'), { from: 'warmup', to: 'headPat' });
      assert.deepEqual(Live2d.parseDirectTransitionKey('tr_warmup_to_headPat'), { from: 'warmup', to: 'headPat' });
      assert.equal(Live2d.parseDirectTransitionKey('warmup->warmup'), null);

      const makeMockClip = (key, durationMs, stillMs, extra = {}) => ({
        key,
        path: `clips/${key}.webm`,
        relUrl: '',
        mime: 'video/webm',
        url: '',
        video: { readyState: 4, videoWidth: 1152, videoHeight: 896, seeking: false, paused: false, ended: false, currentTime: 0, duration: durationMs / 1000, playbackRate: 1, loop: Boolean(extra.loop), play() { this.paused = false; }, pause() { this.paused = true; } },
        img: null,
        tex: {},
        durationMs,
        stillMs,
        naturalDurationMs: durationMs,
        loop: Boolean(extra.loop),
        bottomShow: 0,
        endsAt: extra.endsAt || 'peak',
        isTransition: Boolean(extra.isTransition),
        lazy: false,
        loading: false,
        ready: true,
        failed: false,
        lastFrameTime: 0,
        uploaded: true,
        hasFrame: true,
        lastW: 1152,
        lastH: 896,
      });

      const view = new Live2d.Live2dView(null);
      view.status = 'ready';
      view.model = {};
      view.gl = {};
      view.ctrl = { deskBlend: 0, deskPose: 0, lookX: 0, lookY: 0, lastAt: 0, step() {} };
      const clipA = makeMockClip('warmup', 3600, 1600);
      const clipB = makeMockClip('headPat', 3200, 1200);
      const clipC = makeMockClip('shoulderR', 3000, 1400);
      const clipTrAB = makeMockClip('tr:warmup->headPat', 2000, 1000, { isTransition: true, endsAt: 'peak' });
      const clipTrBC = makeMockClip('tr_headPat_to_shoulderR', 1800, 900, { isTransition: false, endsAt: 'idle' });
      view.actionClips.set('warmup', clipA);
      view.actionClips.set('headPat', clipB);
      view.actionClips.set('shoulderR', clipC);
      view.actionClips.set('tr_headPat_to_shoulderR', clipTrBC);
      view._transitionClipsByKey.set('tr:warmup->headPat', clipTrAB);
      view.actionTransitions.set('warmup->headPat', clipTrAB);
      view.actionTransitions.set('headPat->shoulderR', clipTrBC);

      assert.equal(view.hasDirectTransition('warmup', 'headPat'), true);
      assert.equal(view.hasDirectTransition('headPat', 'shoulderR'), true);
      assert.equal(view.hasDirectTransition('warmup', 'shoulderR'), false);

      // (a) warmup 播至 1500ms（峰值附近）时触发 headPat → 零 windDown 直接播 tr:warmup->headPat
      let t = 10000;
      view.step(t, { state: 'idle', action: 'warmup', actionSerial: 1 });
      t += 1500;
      view.step(t, { state: 'idle', action: 'warmup', actionSerial: 1 });
      assert.equal(view.activeClipInfo().action, 'warmup');
      t += 16;
      view.step(t, { state: 'idle', action: 'headPat', actionSerial: 2 });
      const mid = view.activeClipInfo();
      assert.equal(mid.action, 'tr:warmup->headPat', '播中触发 headPat 直接切入 warmup->headPat 过渡桥');
      assert.equal(mid.bridge, true);
      assert.equal(mid.directTransition, true);
      assert.equal(mid.windDown, false, '不触发退回待机的 windDown');
      assert.equal(view.isClipPending(), true, '直达过渡桥期间挂起控制器倒计时');

      // (b) 过渡桥播完 → 无缝接续 headPat 并直接从峰值 stillMs (1200ms) 起播恢复段，不回待机从 0ms 重播
      t += 2000;
      view.step(t, { state: 'idle', action: 'headPat', actionSerial: 2 });
      const after = view.activeClipInfo();
      assert.equal(after.action, 'headPat', '过渡桥结束后接续目标动作 headPat');
      assert.equal(after.bridge, false);
      assert.equal(after.seekStartMs, 1200, '目标动作从峰值 stillMs (1200ms) 无缝续播恢复段');
      assert.equal(view._clipPlay.directSwap, true, '直达无缝切换保持满不透明度不闪待机');

      // (c) endsAt='idle' 的过渡（headPat->shoulderR via tr_headPat_to_shoulderR）：播完直接回待机不重播 shoulderR
      t += 400;
      view.step(t, { state: 'idle', action: 'headPat', actionSerial: 2 });
      t += 16;
      view.step(t, { state: 'idle', action: 'shoulderR', actionSerial: 3 });
      assert.equal(view.activeClipInfo().action, 'tr_headPat_to_shoulderR');
      t += 1820;
      view.step(t, { state: 'idle', action: 'shoulderR', actionSerial: 3 });
      assert.equal(view.activeClipInfo(), null, 'endsAt=idle 过渡播完直接回待机，不重播 shoulderR');

      // (d) 缺失直达过渡（warmup -> shoulderR）：优雅回落到原有 windDown 逻辑，不崩溃不卡死
      t += 100;
      view.step(t, { state: 'idle', action: 'warmup', actionSerial: 4 });
      t += 800;
      view.step(t, { state: 'idle', action: 'warmup', actionSerial: 4 });
      t += 16;
      view.step(t, { state: 'idle', action: 'shoulderR', actionSerial: 5 });
      assert.equal(view.activeClipInfo().windDown, true, '无直达过渡时回落原有 windDown');

      // (e) 工作态常驻悬空笔记本信号（keepsWorkLaptop）+ 状态保留软叠化（softExit）
      const wView = new Live2d.Live2dView(null);
      wView.status = 'ready';
      wView.model = {};
      wView.gl = {};
      wView.workLaptopTex = { tex: {}, w: 1152, h: 896 };
      wView.ctrl = { deskBlend: 0, deskPose: 0, lookX: 0, lookY: 0, lastAt: 0, step() {} };
      const cWork1 = makeMockClip('work1', 6000, 2375, { loop: true });
      cWork1.bottomShow = 0.587;
      const cWorkIn = makeMockClip('workIn', 1500, 750);
      const cWorkOut = makeMockClip('workOut', 1500, 750);
      const cHeadPat = makeMockClip('headPat', 3200, 1200);
      const cShoulderL = makeMockClip('shoulderL', 2800, 1100);
      const cFlex = makeMockClip('flexBicep', 3000, 1400);
      const cKneeL = makeMockClip('kneeDropL', 3000, 1300);
      const cTrWorkPat = makeMockClip('tr:work1->headPat', 1393, 0, { isTransition: true, endsAt: 'peak' });
      cTrWorkPat.keepsWorkLaptop = true;
      cTrWorkPat.bottomShow = 0.587;
      const cTrFlexKnee = makeMockClip('tr:flexBicep->kneeDropL', 1393, 0, { isTransition: true, endsAt: 'peak' });
      cTrFlexKnee.softExit = true;
      for (const c of [cWork1, cWorkIn, cWorkOut, cHeadPat, cShoulderL, cFlex, cKneeL]) wView.actionClips.set(c.key, c);
      wView._transitionClipsByKey.set(cTrWorkPat.key, cTrWorkPat);
      wView.actionTransitions.set('work1->headPat', cTrWorkPat);
      wView._transitionClipsByKey.set(cTrFlexKnee.key, cTrFlexKnee);
      wView.actionTransitions.set('flexBicep->kneeDropL', cTrFlexKnee);

      // e1) work1 中触发 headPat → 播 work1->headPat(keepsWorkLaptop) → 接续 headPat 恢复段（前景笔电常驻，bottomShow=0.587）→ 工作仍在进行时直接回 work1 不插 workIn
      let wt = 20000;
      wView._poseAnchor = '07';
      wView.step(wt, { state: 'work', action: '', actionSerial: 0 });
      assert.equal(wView.activeClipInfo().action, 'work1');
      wt += 400;
      wView.step(wt, { state: 'work', action: 'headPat', actionSerial: 10 });
      assert.equal(wView.activeClipInfo().action, 'tr:work1->headPat', 'work1 触发 headPat 走 keepsWorkLaptop 直达过渡');
      assert.equal(wView.isWorkLaptopActive(), true, '过渡期间保持工作态笔记本激活标记');
      assert.equal(wView.workClipBottomShow({ state: 'work', action: 'headPat' }), 0.587, '贴底边锁定笔电齐平任务栏高度');
      wt += 1400;
      wView.step(wt, { state: 'work', action: 'headPat', actionSerial: 10 });
      assert.equal(wView.activeClipInfo().action, 'headPat', '过渡完无缝续播 headPat 恢复段');
      assert.equal(wView.activeClipInfo().workLaptopOverlay, true, '恢复段期间开启前景悬空笔电叠图');
      assert.equal(wView.isWorkLaptopActive(), true);
      wt += 2100;
      wView.step(wt, { state: 'work', action: 'headPat', actionSerial: 10 });
      wt += 20;
      wView.step(wt, { state: 'work', action: '', actionSerial: 10 });
      assert.equal(wView.activeClipInfo().action, 'work1', '工作仍在进行时直接无缝回 work1，绝不插播 workIn 重复召出笔电');
      assert.equal(wView.activeClipInfo().workLaptopOverlay, false, '回到 work1 原生视频后自动关闭前景叠图避免重影');

      // e2) work1 中触发无直达过渡的 shoulderL（依赖 workLaptopTex 回落）→ 互动期间跳过 workOut 保持笔电常驻；随后工作结束(state=idle)时自然走 workOut 收起笔电
      wt += 300;
      wView.step(wt, { state: 'work', action: 'shoulderL', actionSerial: 11 });
      assert.equal(wView.activeClipInfo().action, 'shoulderL', '缺省 work1->shoulderL 时直接切入 shoulderL 并保持笔电叠图，不先走 workOut');
      assert.equal(wView.activeClipInfo().workLaptopOverlay, true);
      wt += 2900;
      wView.step(wt, { state: 'idle', action: 'shoulderL', actionSerial: 11 });
      wt += 20;
      wView.step(wt, { state: 'idle', action: '', actionSerial: 11 });
      assert.equal(wView.activeClipInfo().action, 'workOut', '互动结束后若工作已结束，自然走 workOut 将笔电收起回待机');

      // e3) softExit=true 的状态保留受击过渡（flexBicep -> kneeDropL）在进入 kneeDropL 恢复段时启用 120ms 柔和叠化
      wView.resetTransitions();
      wt += 500;
      wView.step(wt, { state: 'idle', action: 'flexBicep', actionSerial: 12 });
      wt += 1400;
      wView.step(wt, { state: 'idle', action: 'flexBicep', actionSerial: 12 });
      wt += 16;
      wView.step(wt, { state: 'idle', action: 'kneeDropL', actionSerial: 13 });
      assert.equal(wView.activeClipInfo().action, 'tr:flexBicep->kneeDropL');
      cTrFlexKnee.hasFrame = true; // 模拟 WebGL 已绘制过渡桥帧到纹理
      wt += 1400;
      wView.step(wt, { state: 'idle', action: 'kneeDropL', actionSerial: 13 });
      assert.equal(wView.activeClipInfo().action, 'kneeDropL');
      assert.equal(wView.activeClipInfo().softBlendMs, 120, 'softExit=true 启用 120ms 柔和峰值交接叠化');
      assert.equal(wView._clipPlay.holdAction, 'tr:flexBicep->kneeDropL', '叠化窗口内保持尾帧纹理防硬切');

      // e4) 无缝衔接防跳帧回归：早点点击自动 2.0-3.2x 追峰、重播异步 seek 锁 holdAction 防闪旧帧、就绪后 85ms 叠化、晚段回站不拉回峰值
      {
        const sView = new Live2d.Live2dView(null);
        sView.status = 'ready';
        sView.model = {};
        sView.gl = {};
        sView.ctrl = { deskBlend: 0, deskPose: 0, lookX: 0, lookY: 0, lastAt: 0, step() {} };
        const makeAsyncSeekClip = (key, durationMs, stillMs, extra = {}) => {
          const c = makeMockClip(key, durationMs, stillMs, extra);
          let curT = extra.initialTime || 0;
          Object.defineProperty(c.video, 'currentTime', {
            get() { return curT; },
            set(v) { curT = v; if (extra.asyncSeek) this.seeking = true; },
          });
          if (extra.initialEnded) c.video.ended = true;
          return c;
        };
        const cKL = makeAsyncSeekClip('kneeDropL', 5536, 2250);
        const cKR = makeAsyncSeekClip('kneeDropR', 5071, 2107);
        const cKLA = makeAsyncSeekClip('kneeDropLToApologize', 2607, 1786, { initialTime: 2.6, initialEnded: true, asyncSeek: true });
        const cKA = makeAsyncSeekClip('kneelApologize', 4979, 1950, { loop: true, initialTime: 3.1, asyncSeek: true });
        const cTrLR = makeAsyncSeekClip('tr:kneeDropL->kneeDropR', 1179, 590, { isTransition: true, endsAt: 'peak' });
        for (const c of [cKL, cKR, cKLA, cKA]) sView.actionClips.set(c.key, c);
        sView._transitionClipsByKey.set(cTrLR.key, cTrLR);
        sView.actionTransitions.set('kneeDropL->kneeDropR', cTrLR);

        // 1) 早点点击（200ms 尚未跪稳）不硬切瞬移，先顺滑追峰至 peakEntryMs (675ms) 再切入 kneeDropLToApologize
        let st = 40000;
        sView.step(st, { state: 'idle', action: 'kneeDropL', actionSerial: 30 });
        st += 200;
        sView.step(st, { state: 'idle', action: 'kneeDropL', actionSerial: 30 });
        cKL.hasFrame = true;
        st += 16;
        sView.step(st, { state: 'idle', action: 'kneelApologize', actionSerial: 31 });
        assert.equal(sView.activeClipInfo().action, 'kneeDropL', '早点追击不半途硬切，先顺滑追峰');
        assert.ok(sView._peakCatchup && cKL.video.playbackRate >= 2.0 && cKL.video.playbackRate <= 3.2, '追峰阶段以 2.0x-3.2x 顺滑加速入跪');
        assert.equal(sView.isClipPending(), true, '追峰期间挂起控制器倒计时');
        st += 200;
        sView.step(st, { state: 'idle', action: 'kneelApologize', actionSerial: 31 });
        assert.equal(sView.activeClipInfo().action, 'kneeDropLToApologize', '追到跪地峰值后无缝切入 kneeDropLToApologize 桥梁');
        // 2) 重播异步 seek 期间锁死 holdAction & 冻结 mediaMs，绝不先释放 holdAction 闪出 2.6s 旧末帧
        assert.equal(cKLA.video.seeking, true, '重播旧末帧片段先发出 currentTime=0 异步 seek');
        assert.equal(cKLA.ready, false, '异步 seek 完成前禁止标记 ready');
        assert.equal(sView._clipPlay.holdAction, 'kneeDropL', 'seek 期间死锁上一段纹理防闪旧帧');
        assert.equal(sView._clipPlay.readyAt, -1);
        st += 60;
        sView.step(st, { state: 'idle', action: 'kneelApologize', actionSerial: 31 });
        assert.equal(sView._clipPlay.mediaMs, 0, 'seek 等待期间冻结 mediaMs=0 防二次跳帧');
        // 模拟 seek 完成：解锁 ready，从 readyAt 起算 85ms 预乘微叠化
        cKLA.video.seeking = false;
        cKLA.video.ended = false;
        st += 20;
        sView.step(st, { state: 'idle', action: 'kneelApologize', actionSerial: 31 });
        assert.equal(cKLA.ready, true, 'seek 落地后立即标记 ready');
        assert.equal(sView._clipPlay.readyAt, st, '微叠化计时锚定于真实就绪时刻 readyAt');
        assert.equal(sView.activeClipInfo().softBlendMs, 85, '桥梁交接启用 85ms 预乘平滑微叠化');
        assert.equal(sView._clipPlay.holdAction, 'kneeDropL', '85ms 叠化窗内保持前段纹理');
        st += 100;
        sView.step(st, { state: 'idle', action: 'kneelApologize', actionSerial: 31 });
        assert.equal(sView._clipPlay.holdAction, '', '超过 85ms 叠化窗后干净释放 holdAction');

        // 3) 晚段已起身回站（4200ms = 76% > maxDirectRatio 65.6%）触发 kneeDropR：走平滑 accel 收束回 01，不反向瞬移回跪姿峰值
        sView.resetTransitions();
        st += 100;
        sView.step(st, { state: 'idle', action: 'kneeDropL', actionSerial: 32 });
        st += 4200;
        sView.step(st, { state: 'idle', action: 'kneeDropL', actionSerial: 32 });
        st += 16;
        sView.step(st, { state: 'idle', action: 'kneeDropR', actionSerial: 33 });
        assert.equal(sView.activeClipInfo().action, 'kneeDropL', '晚段已在起身时不反向拉回峰值');
        assert.equal(sView.activeClipInfo().windDown, true, '晚段切新动作优雅走 accel windDown 落稳 01');
      }

      // (f) 左右屏边贴边完整工作态：左右边均启用 work1/work2/think/workError/workWait + 前景笔电常驻，切回 idle 自动 workOut 归还贴边探头
      const cWork2 = makeMockClip('work2', 4058, 1096, { loop: true });
      const cThink = makeMockClip('think', 4324, 971, { loop: true });
      const cWorkToThink = makeMockClip('workToThink', 1200, 600);
      const cThinkToWork = makeMockClip('thinkToWork', 1200, 600);
      const cWorkErr = makeMockClip('workError', 2400, 1000);
      const cWorkWait = makeMockClip('workWait', 2400, 1000);
      for (const c of [cWork2, cThink, cWorkToThink, cThinkToWork, cWorkErr, cWorkWait]) wView.actionClips.set(c.key, c);
      for (const edge of ['left', 'right']) {
        wView.resetTransitions();
        wt += 100;
        wView.step(wt, { state: 'idle', miniEdge: edge });
        assert.equal(wView.activeClipInfo(), null, `贴${edge}边空闲不播视频，保持原生探头`);
        wt += 100;
        wView.step(wt, { state: 'work', phase: 'tool', tasks: 1, miniEdge: edge });
        assert.equal(wView.activeClipInfo()?.action, 'workIn', `贴${edge}边进入工作先播 workIn 展开笔电`);
        wt += 1600;
        wView.step(wt, { state: 'work', phase: 'tool', tasks: 1, miniEdge: edge });
        assert.equal(wView.activeClipInfo()?.action, 'work1', `贴${edge}边单任务工作态播放 work1`);
        wt += 200;
        wView.step(wt, { state: 'work', phase: 'tool', tasks: 2, subagents: 1, miniEdge: edge });
        assert.equal(wView.activeClipInfo()?.action, 'work2', `贴${edge}边多任务/子代理并发切换 work2`);
        wt += 200;
        wView.step(wt, { state: 'work', phase: 'thinking', tasks: 1, miniEdge: edge });
        assert.equal(wView.activeClipInfo()?.action, 'workToThink', `贴${edge}边工作切思考先走 workToThink 桥梁`);
        wt += 1250;
        wView.step(wt, { state: 'work', phase: 'thinking', tasks: 1, miniEdge: edge });
        assert.equal(wView.activeClipInfo()?.action, 'think', `贴${edge}边思考态切换 think`);
        wt += 200;
        wView.step(wt, { state: 'work', phase: 'tool', tasks: 1, miniEdge: edge });
        assert.equal(wView.activeClipInfo()?.action, 'thinkToWork', `贴${edge}边思考回工作先走 thinkToWork 桥梁`);
        wt += 1250;
        wView.step(wt, { state: 'work', phase: 'tool', tasks: 1, miniEdge: edge });
        assert.equal(wView.activeClipInfo()?.action, 'work1', `贴${edge}边 thinkToWork 完成后恢复 work1`);
        wt += 200;
        wView.step(wt, { state: 'work', phase: 'tool', tasks: 1, action: 'workError', actionSerial: 20 + (edge === 'right' ? 10 : 0), miniEdge: edge });
        assert.equal(wView.activeClipInfo()?.action, 'workError', `贴${edge}边出错告警切换 workError 红叉牌`);
        wt += 200;
        wView.step(wt, { state: 'work', phase: 'tool', tasks: 1, action: 'workWait', actionSerial: 21 + (edge === 'right' ? 10 : 0), miniEdge: edge });
        assert.equal(wView.activeClipInfo()?.action, 'workWait', `贴${edge}边等待确认切换 workWait 黄问号牌`);
        wt += 200;
        wView.step(wt, { state: 'work', phase: 'tool', tasks: 1, miniEdge: edge });
        assert.equal(wView.activeClipInfo()?.action, 'work1', `贴${edge}边告警后回到 work1`);
        wt += 300;
        const patSerial = 22 + (edge === 'right' ? 10 : 0);
        wView.step(wt, { state: 'work', phase: 'tool', tasks: 1, action: 'headPat', actionSerial: patSerial, miniEdge: edge });
        assert.equal(wView.activeClipInfo()?.action, 'tr:work1->headPat', `贴${edge}边工作态摸头直走 keepsWorkLaptop 过渡桥`);
        assert.equal(wView.isWorkLaptopActive(), true, `贴${edge}边工作态过渡期间保持笔电常驻`);
        wt += 1450;
        wView.step(wt, { state: 'work', phase: 'tool', tasks: 1, action: 'headPat', actionSerial: patSerial, miniEdge: edge });
        assert.equal(wView.activeClipInfo()?.action, 'headPat', `贴${edge}边过渡桥后接续 headPat 恢复段`);
        assert.equal(wView.activeClipInfo()?.workLaptopOverlay, true, `贴${edge}边恢复段持续叠放前景悬空笔电`);
        wt += 2200;
        wView.step(wt, { state: 'work', phase: 'tool', tasks: 1, action: 'headPat', actionSerial: patSerial, miniEdge: edge });
        wt += 20;
        wView.step(wt, { state: 'work', phase: 'tool', tasks: 1, action: '', actionSerial: patSerial, miniEdge: edge });
        assert.equal(wView.activeClipInfo()?.action, 'work1', `贴${edge}边摸头结束且仍在工作时直接回 work1`);
        wt += 200;
        wView.step(wt, { state: 'idle', action: '', miniEdge: edge });
        assert.equal(wView.activeClipInfo()?.action, 'workOut', `贴${edge}边退出工作态自动播 workOut 收笔电`);
        wt += 1600;
        wView.step(wt, { state: 'idle', action: '', miniEdge: edge });
        assert.equal(wView.activeClipInfo(), null, `贴${edge}边 workOut 收完笔电后干净归还门框探头`);
      }
    }

    packs.removePetPack(soloPack.id);
    packs.removePetPack(hybPack.id);
    packs.removeLive2dCore();
  });

  check('#5f pet-frames: animated action images — native frame timing, in-place crossfade only for subtle changes, big moves cut', () => {
    require('../renderer/pet-frames.js');
    const Frames = globalThis.PulsePetFrames;
    assert.ok(Frames && typeof Frames.decode === 'function', 'PulsePetFrames 挂到全局');
    assert.equal(Frames.estimateShift, undefined, '不再估算 / 补位移（补出来的弹跳像果冻）');
    // 帧时长：和 Chromium 一致，缺省 / ≤10ms 按 100ms
    assert.equal(Frames.frameMs(95000), 95);
    assert.equal(Frames.frameMs(0), 100);
    assert.equal(Frames.frameMs(10000), 100);
    assert.equal(Frames.frameMs(undefined), 100);
    // 轮廓差：完全相同为 0，一块“身体”多伸出一只“手”就有差
    const W = 40, H = 40;
    const blob = (arm = false) => {
      const m = new Float32Array(W * H);
      for (let y = 14; y < 24; y++) for (let x = 17; x < 23; x++) m[y * W + x] = 1;
      if (arm) for (let y = 12; y < 15; y++) for (let x = 23; x < 27; x++) m[y * W + x] = 1;
      return m;
    };
    assert.equal(Frames.maskDiff(blob(), blob(), W, H, 0, 0), 0);
    assert.ok(Frames.maskDiff(blob(), blob(true), W, H, 0, 0) > 0.1);
    // 时间轴：三帧 100/100/200ms；0→1 几乎一样（淡化），1→2 大动作（直接切），2→0 轮廓差刚过门槛（直接切）
    const track = Frames.buildTrack([100, 100, 200], [0.01, 0.3, Frames.BLEND_MAX_DIFF + 0.001]);
    assert.equal(track.total, 400);
    assert.deepEqual(track.start, [0, 100, 200]);
    assert.ok(track.xf[0] > 0.4 && track.xf[0] <= 0.5, '轮廓差小：帧尾淡化');
    assert.deepEqual([track.xf[1], track.xf[2]], [0, 0], '大动作不淡化');
    assert.equal(track.pos, undefined, '没有位置轨迹');
    // 帧开头 / 中间：原帧；帧尾：原地淡入下一帧
    assert.deepEqual(Frames.sampleTrack(track, 0), { i: 0, j: 1, mix: 0 });
    assert.equal(Frames.sampleTrack(track, 30).mix, 0);
    const tail = Frames.sampleTrack(track, 95);
    assert.ok(tail.j === 1 && tail.mix > 0.5 && tail.mix < 1, '帧尾淡入：' + tail.mix);
    // 大动作帧：整帧都是原图，到点直接换下一帧
    assert.deepEqual(Frames.sampleTrack(track, 199), { i: 1, j: 1, mix: 0 });
    assert.deepEqual(Frames.sampleTrack(track, 200), { i: 2, j: 2, mix: 0 });
    // 循环取样
    assert.equal(Frames.sampleTrack(track, 400).i, 0);
    assert.equal(Frames.sampleTrack(track, -100).i, 2);
    // 减弱动效：只按原帧切
    assert.deepEqual(Frames.sampleTrack(track, 95, false), { i: 0, j: 0, mix: 0 });
    // 轮廓差缺失按大动作处理
    assert.deepEqual(Frames.buildTrack([100, 100], []).xf, [0, 0]);
  });

  check('#5g Live2D native full-body actions (ParamActPose/Cycle/Phase + 60fps whole-body transform)', () => {
    const L2D = require('../renderer/pet-live2d.js');
    assert.ok(L2D.ACT_POSE && L2D.ACT_POSE.startle === 6 && L2D.ACT_POSE.celebrate === 8 && L2D.ACT_POSE.drag === 9 && L2D.ACT_POSE.peek === 11);
    const makeModel = (withAct = true, poseMax = 11, extra = []) => {
      const specs = [
        ['ParamAngleX', -30, 30, 0], ['ParamAngleY', -30, 30, 0], ['ParamAngleZ', -30, 30, 0],
        ['ParamBodyAngleX', -10, 10, 0], ['ParamBodyAngleY', -10, 10, 0], ['ParamBodyAngleZ', -10, 10, 0],
        ['ParamEyeBallX', -1, 1, 0], ['ParamEyeBallY', -1, 1, 0],
        ['ParamEyeLOpen', 0, 1, 1], ['ParamEyeROpen', 0, 1, 1],
        ['ParamBreath', 0, 1, 0], ['ParamDeskMode', 0, 1, 0], ['ParamDeskBlend', 0, 1, 0],
        ['ParamSleepMode', 0, 1, 0], ['ParamWorkMode', 0, 2, 0], ['ParamWorkGaze', 0, 1, 0],
      ];
      if (withAct) specs.push(['ParamActPose', 0, poseMax, 0], ['ParamActCycle', 0, 1, 0], ['ParamActPhase', 0, 1, 0]);
      specs.push(...extra);
      const vals = new Float32Array(specs.map((s) => s[3]));
      const ids = specs.map((s) => s[0]);
      const idx = (id) => ids.indexOf(id);
      return {
        idx, vals,
        parameters: {
          count: specs.length, ids,
          minimumValues: new Float32Array(specs.map((s) => s[1])),
          maximumValues: new Float32Array(specs.map((s) => s[2])),
          defaultValues: new Float32Array(specs.map((s) => s[3])),
          values: vals,
        },
        parts: { count: 0, ids: [], opacities: new Float32Array(0) },
        drawables: { count: 0, ids: [], opacities: new Float32Array(0) },
        update() {},
      };
    };

    const m = makeModel(true);
    const ctrl = new L2D.Live2dController(m, { FileReferences: {} }, { scale: 1, eyeBlink: false }, { expressions: {}, motions: {} });
    assert.equal(ctrl.hasNativeActions(), true);
    // 1) startle: ParamActPose=6, boots stay grounded (actTy=0, actSy=1), recoil comes from upper body (ParamBodyAngleY / ParamAngleY)
    ctrl.step(1000, { state: 'idle', action: 'startle', actionSerial: 1 });
    assert.equal(m.vals[m.idx('ParamActPose')], 6, '惊吓切到 ParamActPose=6');
    ctrl.step(1170, { state: 'idle', action: 'startle', actionSerial: 1 });
    assert.ok(Math.abs(ctrl.actTy) < 1e-6 && Math.abs(ctrl.actSy - 1) < 1e-6 && Math.abs(ctrl.actRad) < 1e-6, `惊吓双脚稳贴地面不飘起，实得 ty=${ctrl.actTy} sy=${ctrl.actSy} rad=${ctrl.actRad}`);
    assert.ok(m.vals[m.idx('ParamBodyAngleY')] > 4 && m.vals[m.idx('ParamAngleY')] > 12, `惊吓由上半身抽气耸肩与抬头表现，实得 bodyY=${m.vals[m.idx('ParamBodyAngleY')]} angleY=${m.vals[m.idx('ParamAngleY')]}`);
    ctrl.step(1600, { state: 'idle', action: 'startle', actionSerial: 1 });
    assert.ok(Math.abs(ctrl.actTy) < 1e-6 && Math.abs(ctrl.actSy - 1) < 1e-6, '惊吓结束后稳停且靴子零浮动');

    // 2) wave / celebrate: smile closed-eye arc (eyeOpen=0), pose=1 / 8
    ctrl.step(2000, { state: 'idle', action: 'wave', actionSerial: 2 });
    assert.equal(m.vals[m.idx('ParamActPose')], 1, '挥手切到 ParamActPose=1');
    assert.equal(m.vals[m.idx('ParamEyeLOpen')], 0, '挥手闭眼笑弧');
    ctrl.step(2500, { state: 'idle', action: 'celebrate', actionSerial: 3 });
    ctrl.step(2860, { state: 'idle', action: 'celebrate', actionSerial: 3 });
    assert.equal(m.vals[m.idx('ParamActPose')], 8, '庆祝切到 ParamActPose=8');
    assert.ok(ctrl.actTy <= -5 && ctrl.actTy >= -9, `庆祝应有 60fps 起跳高度且不裁耳，实得 ty=${ctrl.actTy}`);

    // 3) drag: pose=9, hood pivot near top, pendulum rotation
    ctrl.step(4000, { state: 'idle', action: 'drag', actionSerial: 4 });
    ctrl.step(4230, { state: 'idle', action: 'drag', actionSerial: 4 });
    assert.equal(m.vals[m.idx('ParamActPose')], 9, '拎起切到 ParamActPose=9');
    assert.ok(ctrl.actPivotY <= 30 && Math.abs(ctrl.actRad) > 0.05, '拎起绕头顶支点摆动');

    // 4) mood tight only activates tight pose when nervous=true; empty=4; think=2; doze=10; dizzy=7
    ctrl.step(5000, { state: 'idle', mood: 'tight', nervous: false });
    assert.equal(m.vals[m.idx('ParamActPose')], 0, '非紧张间隔时保持站姿');
    ctrl.step(5100, { state: 'idle', mood: 'tight', nervous: true });
    assert.equal(m.vals[m.idx('ParamActPose')], 3, '紧张间隔切到 ParamActPose=3');
    ctrl.step(5200, { state: 'idle', mood: 'empty' });
    assert.equal(m.vals[m.idx('ParamActPose')], 4, '额度见底切到 ParamActPose=4');
    ctrl.step(5300, { state: 'work', phase: 'thinking', tasks: 1 });
    assert.equal(m.vals[m.idx('ParamActPose')], 2, '思考阶段切到 ParamActPose=2');
    ctrl.step(5400, { state: 'doze' });
    assert.equal(m.vals[m.idx('ParamActPose')], 10, '打盹切到 ParamActPose=10');
    ctrl.step(5500, { state: 'idle', action: 'dizzy', actionSerial: 5 });
    assert.equal(m.vals[m.idx('ParamActPose')], 7, '眩晕切到 ParamActPose=7');

    // 4b) mini mode on a side edge: native peek pose 11; a model whose ParamActPose stops at 10 stays in the idle pose
    ctrl.step(5700, { state: 'idle', miniEdge: 'left' });
    assert.equal(m.vals[m.idx('ParamActPose')], 11, '极简贴边探头切到 ParamActPose=11');
    const m10 = makeModel(true, 10);
    const c10 = new L2D.Live2dController(m10, { FileReferences: {} }, { scale: 1, eyeBlink: false }, { expressions: {}, motions: {} });
    c10.step(1000, { state: 'idle', miniEdge: 'right' });
    assert.equal(m10.vals[m10.idx('ParamActPose')], 0, '没有探头姿势的模型贴边时保持站姿（不被 clamp 成打盹）');
    ctrl.step(5800, { state: 'idle', miniEdge: 'right' });
    assert.equal(m.vals[m.idx('ParamActPose')], 11, '只有一个探头姿势（上限 11）的模型贴右边也用 11');
    const m12 = makeModel(true, 12);
    const c12 = new L2D.Live2dController(m12, { FileReferences: {} }, { scale: 1, eyeBlink: false }, { expressions: {}, motions: {} });
    c12.step(1000, { state: 'idle', miniEdge: 'right' });
    assert.equal(m12.vals[m12.idx('ParamActPose')], 12, '有镜像探头姿势的模型贴右边切到 ParamActPose=12');
    c12.step(1100, { state: 'idle', miniEdge: 'left' });
    assert.equal(m12.vals[m12.idx('ParamActPose')], 11, '贴左边仍是 11');

    // 4c) dizzy + standing grounded states: boots stay planted (actTy=0, actRad=0); dizzy sways upper body via ParamBodyAngleZ while head keeps hand glued; tight shivers horizontally only
    const md = makeModel(true, 12);
    const cd = new L2D.Live2dController(md, { FileReferences: {} }, { scale: 1, eyeBlink: false }, { expressions: {}, motions: {} });
    let maxAx = 0, maxRad = 0, maxTy = 0, maxBz = 0;
    for (let k = 0; k <= 120; k++) {
      cd.step(1000 + k * 16, { state: 'idle', action: 'dizzy', actionSerial: 1 });
      maxAx = Math.max(maxAx, Math.abs(md.vals[md.idx('ParamAngleX')]));
      maxRad = Math.max(maxRad, Math.abs(cd.actRad));
      maxTy = Math.max(maxTy, Math.abs(cd.actTy));
      maxBz = Math.max(maxBz, Math.abs(md.vals[md.idx('ParamBodyAngleZ')]));
    }
    assert.ok(maxAx < 4, `眩晕时头自己只轻晃不离手（ParamAngleX 最大 ${maxAx.toFixed(2)}）`);
    assert.ok(maxRad < 1e-6 && maxTy < 1e-6 && maxBz >= 4.0 && maxBz <= 5.8, `眩晕双脚钉地、仅上半身收敛摇晃（rad=${maxRad} ty=${maxTy} bz=${maxBz.toFixed(2)}）`);
    for (const [label, opts] of [
      ['think', { state: 'work', phase: 'thinking', tasks: 1 }],
      ['doze', { state: 'doze' }],
      ['wave', { state: 'idle', action: 'wave', actionSerial: 10 }],
      ['poke', { state: 'idle', action: 'poke', actionSerial: 11 }],
      ['yawn', { state: 'idle', action: 'yawn', actionSerial: 12 }],
      ['wake', { state: 'idle', action: 'wake', actionSerial: 13 }],
    ]) {
      const mg = makeModel(true, 12);
      const cg = new L2D.Live2dController(mg, { FileReferences: {} }, { scale: 1, eyeBlink: false }, { expressions: {}, motions: {} });
      let gMaxTx = 0, gMaxTy = 0, gMaxRad = 0, gMaxBody = 0;
      for (let k = 0; k <= 90; k++) {
        cg.step(1000 + k * 16, opts);
        gMaxTx = Math.max(gMaxTx, Math.abs(cg.actTx));
        gMaxTy = Math.max(gMaxTy, Math.abs(cg.actTy));
        gMaxRad = Math.max(gMaxRad, Math.abs(cg.actRad));
        gMaxBody = Math.max(gMaxBody, Math.abs(mg.vals[mg.idx('ParamBodyAngleZ')]), Math.abs(mg.vals[mg.idx('ParamBodyAngleY')]));
      }
      assert.ok(gMaxTx < 1e-6 && gMaxTy < 1e-6 && gMaxRad < 1e-6, `${label} 靴子严禁漂浮或板状摇摆（tx=${gMaxTx} ty=${gMaxTy} rad=${gMaxRad}）`);
      assert.ok(gMaxBody > 1.2, `${label} 应由上半身躯干驱动动态（maxBody=${gMaxBody.toFixed(2)}）`);
    }
    const mt = makeModel(true, 12);
    const ct = new L2D.Live2dController(mt, { FileReferences: {} }, { scale: 1, eyeBlink: false }, { expressions: {}, motions: {} });
    let tMaxTx = 0, tMaxTy = 0, tMaxRad = 0;
    for (let k = 0; k <= 60; k++) {
      ct.step(1000 + k * 16, { state: 'idle', mood: 'tight', nervous: true });
      tMaxTx = Math.max(tMaxTx, Math.abs(ct.actTx));
      tMaxTy = Math.max(tMaxTy, Math.abs(ct.actTy));
      tMaxRad = Math.max(tMaxRad, Math.abs(ct.actRad));
    }
    assert.ok(tMaxTx > 0.2 && tMaxTy < 1e-6 && tMaxRad < 1e-6, `tight 仅轻微左右抖动、零上下漂浮（tx=${tMaxTx.toFixed(2)} ty=${tMaxTy} rad=${tMaxRad}）`);

    // 4d) hanging from the pinched hood (live2d.hang + leg / pull params): the pinch goes to the top of the stage, the body
    //     is a pendulum driven by the window's movement (trails behind, then swings back and settles) and kicks now and then
    const HANG_PARAMS = [['ParamLegL', -1, 1, 0], ['ParamLegR', -1, 1, 0], ['ParamKickL', 0, 1, 0], ['ParamKickR', 0, 1, 0], ['ParamDragPull', 0, 1, 0]];
    const hangCfg = { model: '', mode: 'full', eyeBlink: false, hang: { gripY: -5, scale: 0.93 } };
    const mh = makeModel(true, 12, HANG_PARAMS);
    const ch = new L2D.Live2dController(mh, { config: hangCfg });
    assert.equal(ch._hangs(), true, '写了 hang 且有腿和帽兜参数的模型能被拎着悬空');
    const hv = (id) => mh.vals[mh.idx(id)];
    let at = 1000, wx = 0;
    const dragStep = (ms, dx = 0) => { for (let k = 0; k < ms / 16; k++) { wx += dx; at += 16; ch.step(at, { state: 'idle', action: 'drag', actionSerial: 7, dragAt: { x: wx, y: 0 } }); } };
    dragStep(320);
    assert.equal(hv('ParamActPose'), 9);
    assert.equal(ch.actPivotY, -5, '绕捏住的帽兜（gripY）摆');
    assert.ok(Math.abs(ch.actTy - 12) < 1e-6 && Math.abs(ch.actSx - 0.93) < 1e-6, `捏住处挪到舞台顶上、悬空时缩小一点，实得 ty=${ch.actTy} sx=${ch.actSx}`);
    assert.equal(hv('ParamDragPull'), 1, '帽兜被扯长');
    assert.ok(Math.abs(ch.actRad) < 0.02, '拎着不动时基本垂直');
    dragStep(240, 14); // 窗口往右拖
    assert.ok(ch.actRad > 0.12, `往右拖时身体落在后面往左甩（rad > 0），实得 ${ch.actRad}`);
    let minRad = 0, maxAbs = 0, kicked = 0;
    for (let k = 0; k < 150; k++) {
      dragStep(16);
      minRad = Math.min(minRad, ch.actRad);
      maxAbs = Math.max(maxAbs, Math.abs(ch.actRad));
      kicked = Math.max(kicked, hv('ParamKickL'), hv('ParamKickR'));
    }
    assert.ok(minRad < -0.08, `停下来后往回荡过头（rad < 0），实得最小 ${minRad}`);
    assert.ok(maxAbs <= 0.43, `摆角有上限，实得 ${maxAbs}`);
    assert.ok(kicked > 0.5, '拎着一会儿就蹬两下腿');
    dragStep(3000);
    assert.ok(Math.abs(ch.actRad) < 0.1, `不动了慢慢停住，实得 ${ch.actRad}`);
    // let go: keeps the hanging look for a moment while dropping, then lands in the standing pose at full size
    at += 16; ch.step(at, { state: 'idle', action: 'land', actionSerial: 8 });
    assert.equal(hv('ParamActPose'), 9, '松手先保持悬空的样子往下掉');
    assert.equal(ch.actPivotY, -5);
    for (let k = 0; k < 40; k++) { at += 16; ch.step(at, { state: 'idle', action: 'land', actionSerial: 8 }); }
    assert.equal(hv('ParamActPose'), 0, '落地后回到站姿');
    assert.ok(Math.abs(ch.actSx - 1) < 0.01 && Math.abs(ch.actRad) < 0.01, '落地后恢复原大小、不再歪');
    // reduced motion: hangs still, no swing, no kicks
    const mr = makeModel(true, 12, HANG_PARAMS);
    const cr = new L2D.Live2dController(mr, { config: hangCfg });
    let rmMax = 0;
    for (let k = 0; k < 200; k++) {
      cr.step(1000 + k * 16, { state: 'idle', action: 'drag', actionSerial: 1, reducedMotion: true, dragAt: { x: k * 10, y: 0 } });
      rmMax = Math.max(rmMax, Math.abs(cr.actRad), mr.vals[mr.idx('ParamKickL')], mr.vals[mr.idx('ParamKickR')]);
    }
    assert.equal(rmMax, 0, '减弱动效：拎着不晃、不蹬腿');
    // no hang config (or no leg params): the old swing about the head top, nothing new
    const mo = makeModel(true, 12, HANG_PARAMS);
    const co = new L2D.Live2dController(mo, { FileReferences: {} }, { scale: 1, eyeBlink: false }, { expressions: {}, motions: {} });
    co.step(1000, { state: 'idle', action: 'drag', actionSerial: 1 });
    co.step(1230, { state: 'idle', action: 'drag', actionSerial: 1 });
    assert.equal(co._hangs(), false);
    assert.equal(co.actPivotY, 22, '没写 hang 的模型照旧绕头顶摆');
    const mn = makeModel(true, 12);
    assert.equal(new L2D.Live2dController(mn, { config: hangCfg })._hangs(), false, '写了 hang 但模型没有腿和帽兜参数：不悬空');

    // 4e) horizontal prone hang (v4.5): ParamDragMode + ParamDragArmL/R + custom topY + 0.6s startled -> resigned expression
    const PRONE_PARAMS = [...HANG_PARAMS, ['ParamDragMode', 0, 1, 0], ['ParamDragArmL', -1, 1, 0], ['ParamDragArmR', -1, 1, 0]];
    const mp = makeModel(true, 12, PRONE_PARAMS);
    const cp = new L2D.Live2dController(mp, {
      config: {
        model: '', mode: 'full', eyeBlink: false,
        hang: { gripY: 42, scale: 0.88, topY: 24 },
        expressions: { drag: 'Surprised', dragHold: 'Resigned' },
      },
      expressions: {
        Surprised: { FadeInTime: 0.1, FadeOutTime: 0.1, Parameters: [{ Id: 'ParamEyeLOpen', Value: 1, Blend: 'Overwrite' }] },
        Resigned:  { FadeInTime: 0.1, FadeOutTime: 0.1, Parameters: [{ Id: 'ParamEyeLOpen', Value: 0.62, Blend: 'Multiply' }] },
      },
    });
    const pv = (id) => mp.vals[mp.idx(id)];
    assert.equal(cp._hangTop(), 24, '自定义 topY 生效');
    let pt = 2000;
    for (let k = 0; k < 20; k++) { pt += 16; cp.step(pt, { state: 'idle', action: 'drag', actionSerial: 10, dragAt: { x: k * 8, y: 0 } }); }
    assert.equal(pv('ParamDragMode'), 1, '横趴悬空时打开 ParamDragMode');
    assert.equal(cp.activeExprKey, 'Surprised', '刚拎起 0.3s 仍为惊慌表情');
    assert.ok(Math.abs(cp.actTy - (24 - 42)) < 0.05, `自定义 topY 下 ty 对齐到 topY - gripY，实得 ${cp.actTy}`);
    assert.ok(Math.abs(pv('ParamDragArmL')) > 0.02, `拖曳时双臂跟随惯性摆动，实得 ${pv('ParamDragArmL')}`);
    for (let k = 0; k < 35; k++) { pt += 16; cp.step(pt, { state: 'idle', action: 'drag', actionSerial: 10, dragAt: { x: 160, y: 0 } }); }
    assert.equal(cp.activeExprKey, 'Resigned', '拎起超过 0.6s 自动切换为无奈认命表情');
    // 往左急拽使右侧头部抬起（actRad < -0.15）时，头做顺时针反向补偿（ParamAngleZ > 0）避免顶住鼠标/盖住后背揪起处
    let px = 160, minRadP = 0, azAtMinRad = 0;
    for (let k = 0; k < 20; k++) {
      pt += 16; px -= 24;
      cp.step(pt, { state: 'idle', action: 'drag', actionSerial: 10, dragAt: { x: px, y: 0 } });
      if (cp.actRad < minRadP) { minRadP = cp.actRad; azAtMinRad = pv('ParamAngleZ'); }
    }
    assert.ok(minRadP < -0.15 && azAtMinRad > 2, `往回甩时头做顺时针反向补偿，实得 minRad=${minRadP.toFixed(3)} az=${azAtMinRad.toFixed(2)}`);
    pt += 16; cp.step(pt, { state: 'idle', action: 'land', actionSerial: 11 });
    assert.equal(pv('ParamDragMode'), 1, '松手下坠 0.12s 内保持横趴头位');
    for (let k = 0; k < 20; k++) { pt += 16; cp.step(pt, { state: 'idle', action: 'land', actionSerial: 11 }); }
    assert.equal(pv('ParamDragMode'), 0, '落地后恢复站姿头位');

    // 4f) state-switch safety (v4.5): desk -> drag / desk -> sleep / desk -> actions / drag -> desk never mix ParamDragMode with desk torso
    {
      require(path.join(__dirname, '..', 'renderer', 'pet-desk.js'));
      const DeskMod = globalThis.PulsePetDesk;
      const dState = new DeskMod.DeskState();
      const petDeskSm = { offsetX: 24, offsetY: 10, scale: 0.64, mouseSide: 'left' };
      dState.mouseSide = 'left';
      const mt = makeModel(true, 12, PRONE_PARAMS);
      const ct = new L2D.Live2dController(mt, {
        config: {
          model: '', mode: 'full', eyeBlink: false, deskScale: 1.38, deskOffsetY: 80,
          hang: { gripY: 34.5, scale: 0.88, topY: 32 },
        },
      });
      const tv = (id) => mt.vals[mt.idx(id)];
      let tt = 5000;
      for (let k = 0; k < 30; k++) { tt += 16; ct.step(tt, { state: 'idle', desk: dState, petDesk: petDeskSm }); }
      assert.equal(ct.deskBlend, 1, '前提：桌前就绪 deskBlend=1');
      assert.equal(tv('ParamDeskBlend'), 1, '前提：桌前上身显现');
      // desk -> drag：首帧立刻退出桌前上身与放大机位，绝不出现“桌前上身 + 偏头”
      tt += 16; ct.step(tt, { state: 'idle', desk: null, petDesk: petDeskSm, action: 'drag', actionSerial: 50, dragAt: { x: 100, y: 100 } });
      assert.equal(ct.deskBlend, 0, 'desk->drag 首帧 deskBlend 立刻归 0');
      assert.equal(tv('ParamDeskBlend'), 0, 'desk->drag 首帧 ParamDeskBlend 立刻归 0');
      assert.equal(tv('ParamActPose'), 9, 'desk->drag 首帧切到横趴躯干');
      assert.equal(tv('ParamDragMode'), 1, 'desk->drag 首帧开启横趴头位');
      // drag -> desk：立即清零 ParamDragMode 与 hangExit，后续 land 也不会复活旧横趴头位
      tt += 16; ct.step(tt, { state: 'idle', desk: dState, petDesk: petDeskSm });
      assert.equal(tv('ParamDragMode'), 0, 'drag->desk 立刻关闭 ParamDragMode');
      assert.equal(ct.hangExit, null, 'drag->desk 清空陈旧 hangExit');
      tt += 16; ct.step(tt, { state: 'idle', desk: null, petDesk: petDeskSm, action: 'land', actionSerial: 51 });
      assert.equal(tv('ParamDragMode'), 0, '清空 hangExit 后 land 不会复活横趴头位');
      // desk -> poke / startle / wave / celebrate / dizzy / work1 / sleep / miniEdge：首帧同步归零 deskBlend 与 ParamDeskBlend，零镜头缩放滞后
      for (const tc of [
        { name: 'poke', opts: { state: 'idle', action: 'poke', actionSerial: 52 } },
        { name: 'startle', opts: { state: 'idle', action: 'startle', actionSerial: 53 } },
        { name: 'wave', opts: { state: 'idle', action: 'wave', actionSerial: 54 } },
        { name: 'celebrate', opts: { state: 'idle', action: 'celebrate', actionSerial: 55 } },
        { name: 'dizzy', opts: { state: 'idle', action: 'dizzy', actionSerial: 56 } },
        { name: 'work1', opts: { state: 'work', phase: 'tool', tasks: 1 } },
        { name: 'sleep', opts: { state: 'sleep' } },
        { name: 'miniLeft', opts: { state: 'idle', miniEdge: 'left' } },
      ]) {
        for (let k = 0; k < 30; k++) { tt += 16; ct.step(tt, { state: 'idle', desk: dState, petDesk: petDeskSm }); }
        assert.equal(ct.deskBlend, 1, `进入 ${tc.name} 前 deskBlend=1`);
        tt += 16; ct.step(tt, { desk: null, petDesk: petDeskSm, ...tc.opts });
        assert.equal(ct.deskBlend, 0, `desk->${tc.name} 首帧立刻归零 deskBlend，无 520ms 镜头缩放滞后`);
        assert.equal(tv('ParamDeskBlend'), 0, `desk->${tc.name} 首帧立刻隐藏桌前上身`);
        assert.equal(tv('ParamDragMode'), 0, `desk->${tc.name} 绝不误开 ParamDragMode`);
      }
      // sleep -> drag（睡着时直接被拎起）：覆盖动作优先，不再卡在蜷睡态
      tt += 16; ct.step(tt, { state: 'sleep', desk: null, petDesk: petDeskSm });
      assert.equal(tv('ParamSleepMode'), 1, '前提：处于蜷睡态');
      tt += 16; ct.step(tt, { state: 'sleep', desk: null, petDesk: petDeskSm, action: 'drag', actionSerial: 57, dragAt: { x: 100, y: 100 } });
      assert.equal(tv('ParamSleepMode'), 0, 'sleep->drag 退出蜷睡态');
      assert.equal(tv('ParamActPose'), 9, 'sleep->drag 切到横趴躯干');
      assert.equal(tv('ParamDragMode'), 1, 'sleep->drag 开启横趴头位');

      // 4g) scaled petDesk (scale=0.64 / 0.75, mouseSide='left'/'right'): 飘字与鼠标 LMB/RMB 同步跟随缩放并精确对齐对应键帽与左右按键正上方
      const dBub = new DeskMod.DeskState();
      dBub.mouseSide = 'left';
      const nowB = 80000;
      dBub.onKey({ key: '⌫', row: 0, col: 8, hand: 'right' }, nowB);
      dBub.onKey({ key: 'Q', row: 0, col: 0, hand: 'left' }, nowB);
      dBub.onMouseButton(true, false, nowB);
      dBub.onMouseButton(false, true, nowB);
      const captureDraws = (petDeskCfg, deskInst = dBub, styleName = 'white', themeName = 'light') => {
        const stack = [{ tx: 0, ty: 0, sx: 1, sy: 1 }];
        const hits = [];
        const noop = () => {};
        const grad = { addColorStop: noop };
        let lastFill = '';
        let lastPillBg = '';
        const fakeCtx = {
          get fillStyle() { return lastFill; },
          set fillStyle(v) { lastFill = String(v); },
          save() { stack.push({ ...stack[stack.length - 1] }); },
          restore() { if (stack.length > 1) stack.pop(); },
          setTransform() { stack[stack.length - 1] = { tx: 0, ty: 0, sx: 1, sy: 1 }; },
          translate(x, y) { const cur = stack[stack.length - 1]; cur.tx += x * cur.sx; cur.ty += y * cur.sy; },
          scale(sx, sy) { const cur = stack[stack.length - 1]; cur.sx *= sx; cur.sy *= sy; },
          rotate: noop, clearRect: noop, fillRect: noop, strokeRect: noop, beginPath: noop, closePath: noop,
          moveTo: noop, lineTo: noop, arcTo: noop, quadraticCurveTo: noop, ellipse: noop, arc: noop,
          fill() { if (lastFill && !lastFill.startsWith('rgba(12, 18, 30')) lastPillBg = lastFill; },
          stroke: noop, clip: noop, drawImage: noop,
          createLinearGradient: () => grad, createRadialGradient: () => grad,
          measureText: (s) => ({ width: String(s).length * 7 }),
          fillText(text) {
            const cur = stack[stack.length - 1];
            hits.push({ text: String(text), x: cur.tx, y: cur.ty, sx: cur.sx, bg: lastPillBg });
          },
        };
        const fakeCanvas = { width: 288, height: 224, getContext: () => fakeCtx };
        DeskMod.paintDesk(fakeCanvas, deskInst, {
          theme: themeName, style: styleName, petDesk: petDeskCfg,
          live2dView: { ready: true }, live2dSplit: false, hideDesk: true, hideBubbles: false,
          showHands: false, now: nowB + 120, reducedMotion: false,
        });
        return hits;
      };
      const smHits = captureDraws(petDeskSm);
      const optCHits = captureDraws({ offsetX: 18, offsetY: 6, scale: 0.75, mouseSide: 'left' });
      const fullHits = captureDraws({ offsetX: 0, offsetY: 0, scale: 1, mouseSide: 'left' });
      const findHit = (arr, label) => arr.find((h) => h.text === label);
      const bsSm = findHit(smHits, '⌫'), qSm = findHit(smHits, 'Q');
      const lmbSm = findHit(smHits, 'LMB'), rmbSm = findHit(smHits, 'RMB');
      const lmbC = findHit(optCHits, 'LMB'), rmbC = findHit(optCHits, 'RMB');
      const bsFull = findHit(fullHits, '⌫');
      assert.ok(bsSm && qSm && lmbSm && rmbSm && lmbC && rmbC && bsFull, '所有飘字与鼠标微标均已绘制');
      const mouseCenter = DeskMod.mapDeskPoint(petDeskSm, dBub.mousePos().x, dBub.mousePos().y);
      const mouseCenterC = DeskMod.mapDeskPoint({ offsetX: 18, offsetY: 6, scale: 0.75, mouseSide: 'left' }, dBub.mousePos().x, dBub.mousePos().y);
      const expBs = DeskMod.mapDeskPoint(petDeskSm, DeskMod.keyRect(0, 8).cx, 162);
      const expQ = DeskMod.mapDeskPoint(petDeskSm, DeskMod.keyRect(0, 0).cx, 162);
      assert.ok(Math.abs(bsSm.x - expBs.x) < 0.5, `⌫ 飘字对齐缩放后键帽 x=${expBs.x.toFixed(1)}，实得 ${bsSm.x.toFixed(1)}`);
      assert.ok(Math.abs(bsSm.x - mouseCenter.x) > 25, `⌫ 飘字远离鼠标中心（鼠标 ${mouseCenter.x.toFixed(1)}，⌫ ${bsSm.x.toFixed(1)}）`);
      assert.ok(Math.abs(qSm.x - expQ.x) < 0.5, `Q 飘字对齐缩放后键帽 x=${expQ.x.toFixed(1)}，实得 ${qSm.x.toFixed(1)}`);
      // LMB / RMB 对齐缩放后镜像鼠标左右按键正上方（左侧镜像鼠标：左键 LMB 在右侧、右键 RMB 在左侧），不向鼠标外侧偏移，且左右键异色
      const mpRaw = dBub.mousePos();
      const expLmbSm = DeskMod.mapDeskPoint(petDeskSm, mpRaw.x + 8, mpRaw.y - 24);
      const expRmbSm = DeskMod.mapDeskPoint(petDeskSm, mpRaw.x - 8, mpRaw.y - 24);
      const expLmbC = DeskMod.mapDeskPoint({ offsetX: 18, offsetY: 6, scale: 0.75, mouseSide: 'left' }, mpRaw.x + 8, mpRaw.y - 24);
      const expRmbC = DeskMod.mapDeskPoint({ offsetX: 18, offsetY: 6, scale: 0.75, mouseSide: 'left' }, mpRaw.x - 8, mpRaw.y - 24);
      assert.ok(Math.abs(lmbSm.x - expLmbSm.x) < 0.5 && Math.abs(rmbSm.x - expRmbSm.x) < 0.5, `0.64x 左侧鼠标 LMB/RMB 对齐对应按键正上方（期望 ${expLmbSm.x.toFixed(1)}/${expRmbSm.x.toFixed(1)}，实得 ${lmbSm.x.toFixed(1)}/${rmbSm.x.toFixed(1)}）`);
      assert.ok(Math.abs(lmbC.x - expLmbC.x) < 0.5 && Math.abs(rmbC.x - expRmbC.x) < 0.5, `0.75x 左侧鼠标 LMB/RMB 对齐对应按键正上方（期望 ${expLmbC.x.toFixed(1)}/${expRmbC.x.toFixed(1)}，实得 ${lmbC.x.toFixed(1)}/${rmbC.x.toFixed(1)}）`);
      assert.ok(lmbSm.x > mouseCenter.x && rmbSm.x < mouseCenter.x, `左侧镜像鼠标 LMB 在右半、RMB 在左半（鼠标 ${mouseCenter.x.toFixed(1)}，LMB ${lmbSm.x.toFixed(1)}，RMB ${rmbSm.x.toFixed(1)}）`);
      assert.notEqual(lmbSm.bg, rmbSm.bg, `LMB(${lmbSm.bg}) 与 RMB(${rmbSm.bg}) 使用不同强调色`);
      assert.equal(lmbSm.bg, DeskMod.resolveStyle('white', 'light').dp.mouseLeft, 'LMB 对应 mouseLeft 配色');
      assert.equal(rmbSm.bg, DeskMod.resolveStyle('white', 'light').dp.mouseRight, 'RMB 对应 mouseRight 配色');
      // 右侧鼠标 LMB 对齐左半边按键正上方
      const dBubR = new DeskMod.DeskState();
      dBubR.onMouseButton(true, false, nowB);
      const rCfg = { offsetX: -18, offsetY: 6, scale: 0.75, mouseSide: 'right' };
      const rHits = captureDraws(rCfg, dBubR);
      const lmbR = findHit(rHits, 'LMB');
      const rMouseCenter = DeskMod.mapDeskPoint(rCfg, dBubR.mousePos().x, dBubR.mousePos().y);
      const expLmbR = DeskMod.mapDeskPoint(rCfg, dBubR.mousePos().x - 8, dBubR.mousePos().y - 24);
      assert.ok(lmbR && Math.abs(lmbR.x - expLmbR.x) < 0.5 && lmbR.x < rMouseCenter.x, `右侧鼠标 LMB 对齐左键正上方（期望 ${expLmbR.x.toFixed(1)}，实得 ${lmbR?.x?.toFixed(1)}）`);
      assert.ok(bsSm.sx < bsFull.sx * 0.9, `缩小键盘后飘字同步缩小（0.64x=${bsSm.sx.toFixed(3)} < 1.0x=${bsFull.sx.toFixed(3)}）`);
      assert.equal(DeskMod.FLOAT_MS, 1080, '打字飘字停留时长适当加长至 1080ms');

      // 4h) 快打五指滚奏（ParamFingerL/R 10..16）+ 独立手腕压腕/旋腕（ParamHandLTilt/RTilt）+ 0.64x 键盘 deskLean 缩放适配
      const fastFingL = {
        index: [8.32, 8.76], middle: [0.32, 9.73], ring: [-2.12, 9.89], pinky: [-9.81, 8.31], thumb: [15.62, 7.9],
        pinkyIndex: [9.13, 8.21], pinkyMiddle: [-1.0, 7.36], pinkyRing: [-2.75, 7.71],
        indexMiddle: [6.54, 8.38], middleRing: [-1.44, 11.04], indexRing: [6.42, 9.45], thumbIndex: [6.91, 11.59],
        activeArch: [5.37, 6.38], chordWave: [-1.05, 8.73], recoilLift: [0.94, 2.36],
        bounce: 0.85, home: [114.0, 199.0],
      };
      const fastFingR = {
        index: [-8.32, 8.76], middle: [-0.32, 9.73], ring: [2.12, 9.89], pinky: [9.81, 8.31], thumb: [-15.62, 7.9],
        pinkyIndex: [-9.13, 8.21], pinkyMiddle: [1.0, 7.36], pinkyRing: [2.75, 7.71],
        indexMiddle: [-6.54, 8.38], middleRing: [1.44, 11.04], indexRing: [-6.42, 9.45], thumbIndex: [-6.91, 11.59],
        activeArch: [-5.37, 6.38], chordWave: [1.05, 8.73], recoilLift: [-0.94, 2.36],
        bounce: 0.85, home: [180.0, 199.0],
      };
      const { normalizeLive2dConfig } = require('../build/core/pet-live2d.js');
      const fastNorm = normalizeLive2dConfig({
        mode: 'full',
        frontParts: Array.from({ length: 48 }, (_, i) => `ArtMeshLayer${25 + i}`),
        deskLean: { shiftX: 11.5, tiltDeg: 5.5, bounceY: 2.0, follow: 0.42, mouseShiftX: 7.5, anchorRest: 0.72, pivotY: 236 },
        armIk: {
          left: { shoulder: [96, 108], elbow: [72, 154], wrist: [78, 180], tip: [78, 201], bend: -1, sign: 1, wristFollow: 0.8, fingers: fastFingL },
          right: { shoulder: [192, 108], elbow: [216, 154], wrist: [198, 180], tip: [198, 201], bend: 1, sign: 1, wristFollow: 0.8, fingers: fastFingR },
        },
      }, 'character.model3.json');
      assert.equal(fastNorm.frontParts.length, 48, 'frontParts 不应被 32 项上限截断（实得 ' + fastNorm.frontParts.length + '）');
      assert.equal(fastNorm.frontParts[47], 'ArtMeshLayer72', 'frontParts 尾项完整保留');
      assert.deepEqual(fastNorm.armIk.right.fingers.indexMiddle, [-6.54, 8.38], 'indexMiddle 配置校验通过');
      assert.deepEqual(fastNorm.armIk.right.fingers.chordWave, [1.05, 8.73], 'chordWave 配置校验通过');
      assert.equal(fastNorm.armIk.right.fingers.bounce, 0.85, 'fingers.bounce=0.85 配置校验通过');
      const mfFast = makeModel(true, 12, [
        ['ParamHandLX', 30, 176, 78], ['ParamHandLY', 172, 218, 201],
        ['ParamHandRX', 90, 256, 198], ['ParamHandRY', 172, 218, 201],
        ['ParamHandLTilt', -18, 18, 0], ['ParamHandRTilt', -18, 18, 0],
        ['ParamFingerL', 0, 16, 0], ['ParamFingerR', 0, 16, 0],
        ['ParamPrivacy', 0, 1, 0], ['CatParamLeftHandDown', 0, 1, 0], ['CatParamRightHandDown', 0, 1, 0],
      ]);
      const cfFast = new L2D.Live2dController(mfFast, { config: fastNorm, modelJson: { FileReferences: {} }, expressions: {}, motions: {} });
      const fv = (id) => mfFast.vals[mfFast.idx(id)];
      const dfFast = new DeskMod.DeskState();
      dfFast.mouseSide = 'left';
      let tf = 120000;
      for (let k = 0; k < 30; k++) { tf += 16; cfFast.step(tf, { state: 'idle', desk: dfFast, petDesk: petDeskSm }); }
      const seenR = new Set(), seenL = new Set();
      let maxTiltR = 0, minTiltR = 0, maxTiltL = 0, minTiltL = 0, maxLeanAbs = 0;
      const burst = [
        { dt: 0, key: 'A', row: 1, col: 0, hand: 'left' },
        { dt: 80, key: 'S', row: 1, col: 1, hand: 'left' },
        { dt: 160, key: 'D', row: 1, col: 2, hand: 'left' },
        { dt: 240, key: 'F', row: 1, col: 3, hand: 'left' },
        { dt: 320, key: '␣', row: 3, col: 4, hand: 'left' },
        { dt: 400, key: 'J', row: 1, col: 6, hand: 'right' },
        { dt: 480, key: 'K', row: 1, col: 7, hand: 'right' },
        { dt: 560, key: 'L', row: 1, col: 8, hand: 'right' },
        { dt: 640, key: '⌫', row: 0, col: 8, hand: 'right' },
      ];
      const t0f = tf;
      let bi = 0;
      for (let ms = 16; ms <= 1000; ms += 16) {
        tf = t0f + ms;
        while (bi < burst.length && ms >= burst[bi].dt) { dfFast.onKey(burst[bi], tf); bi++; }
        dfFast.step(tf, false);
        cfFast.step(tf, { state: 'idle', desk: dfFast, petDesk: petDeskSm });
        seenR.add(fv('ParamFingerR'));
        seenL.add(fv('ParamFingerL'));
        maxTiltR = Math.max(maxTiltR, fv('ParamHandRTilt'));
        minTiltR = Math.min(minTiltR, fv('ParamHandRTilt'));
        maxTiltL = Math.max(maxTiltL, fv('ParamHandLTilt'));
        minTiltL = Math.min(minTiltL, fv('ParamHandLTilt'));
        maxLeanAbs = Math.max(maxLeanAbs, Math.abs(cfFast.deskLeanX));
      }
      assert.ok(!seenR.has(16), `掌稳多指打字不再每键预闪回撤手势 16（R=${[...seenR].sort((a,b)=>a-b)}）`);
      assert.ok(seenR.has(15) || seenL.has(15), `三指连打应触发三指波浪 15（R=${[...seenR]}, L=${[...seenL]}）`);
      assert.ok(seenR.has(14) || seenL.has(14), `持续高速盲打间歇可触发轻蓄势 14（R=${[...seenR]}, L=${[...seenL]}）`);
      assert.ok(seenR.has(10) || seenR.has(11) || seenR.has(13) || seenR.has(9), `连打应触发双指滚奏（R=${[...seenR]}）`);
      assert.ok(maxTiltR - minTiltR >= 2.0 && maxTiltR - minTiltR <= 10.5, `右手腕保持自然克制微旋 2°..10.5°（实得 ${minTiltR.toFixed(1)}..${maxTiltR.toFixed(1)}）`);
      assert.ok(maxTiltL - minTiltL >= 1.5 && maxTiltL - minTiltL <= 10.5, `左手腕保持自然克制微旋 1.5°..10.5°（实得 ${minTiltL.toFixed(1)}..${maxTiltL.toFixed(1)}）`);
      assert.ok(maxLeanAbs < 2.0, `0.64x 五指紧凑键盘正常快打应保持上半身沉稳不晃动（maxLeanAbs=${maxLeanAbs.toFixed(2)}）`);
      // 跨区远探仍保留克制微倾
      dfFast.onKey({ key: 'Esc', row: 0, col: 0, hand: 'right', hold: true }, tf + 16);
      for (let k = 1; k <= 30; k++) { tf += 16; dfFast.step(tf, false); cfFast.step(tf, { state: 'idle', desk: dfFast, petDesk: petDeskSm }); }
      assert.ok(Math.abs(cfFast.deskLeanX) > 1.0, `跨区远探 Esc 仍保留柔和重心微倾（leanX=${cfFast.deskLeanX.toFixed(2)}）`);
      dfFast.onKeyUp({ key: 'Esc', row: 0, col: 0 }, tf + 8);
      cfFast.step(tf + 16, { state: 'idle', desk: dfFast, petDesk: petDeskSm, reducedMotion: true });
      assert.equal(fv('ParamHandLTilt'), 0, 'reducedMotion 下手腕压腕角归零（左）');
      assert.equal(fv('ParamHandRTilt'), 0, 'reducedMotion 下手腕压腕角归零（右）');

      // 4h-2) 游戏 WASD 多指同按 + 掌稳指动回归（真实 Windows Raw Input hold:true + keyup，验证 W+A / W+D / A+D / Shift+W / Shift+A / D+Space / Shift+W+D 与手掌稳幅）
      {
        const mg = makeModel(true, 12, [
          ['ParamHandLX', 30, 176, 78], ['ParamHandLY', 172, 218, 201],
          ['ParamHandRX', 90, 256, 198], ['ParamHandRY', 172, 218, 201],
          ['ParamHandLTilt', -18, 18, 0], ['ParamHandRTilt', -18, 18, 0],
          ['ParamFingerL', 0, 16, 0], ['ParamFingerR', 0, 16, 0],
          ['ParamPrivacy', 0, 1, 0], ['CatParamLeftHandDown', 0, 1, 0], ['CatParamRightHandDown', 0, 1, 0],
        ]);
        const cg = new L2D.Live2dController(mg, { config: fastNorm, modelJson: { FileReferences: {} }, expressions: {}, motions: {} });
        const gv = (id) => mg.vals[mg.idx(id)];
        const dg = new DeskMod.DeskState();
        dg.mouseSide = 'left';
        let tg = 150000;
        const stepFor = (ms) => {
          for (let e = 0; e < ms; e += 16) {
            tg += 16;
            dg.step(tg, false);
            cg.step(tg, { state: 'idle', desk: dg, petDesk: petDeskSm });
          }
        };
        stepFor(320);
        // 两次短击间隔 96 ms，抬指必须发生在下一次按下之前。
        const kF = { key: 'F', row: 1, col: 3, hand: 'left', hold: true };
        const indexPress = () => cg.artHands.right.fingers.index.press;
        dg.onKey(kF, tg);
        stepFor(48);
        assert.ok(indexPress() > 0.8, '第一次 F 落指');
        dg.onKeyUp(kF, tg);
        stepFor(48);
        assert.ok(indexPress() < 0.3, '连敲 F 之间食指离开键帽');
        dg.onKey(kF, tg);
        stepFor(48);
        assert.ok(indexPress() > 0.8, '第二次 F 独立落指');
        dg.onKeyUp(kF, tg);
        stepFor(400);
        const homeKeys = [3, 2, 1, 0].map(col => ({ ...kF, key: 'ASDF'[col], col }));
        for (const key of homeKeys) {
          dg.onKey(key, tg);
          stepFor(80);
        }
        const hand = cg.artHands.right;
        assert.equal(hand.gameMode, false, '无鼠标的 F/D/S/A 滚奏沿用盲打指法');
        assert.deepEqual(['index', 'middle', 'ring', 'pinky'].map(f => hand.fingers[f].key), ['F', 'D', 'S', 'A']);
        for (const key of homeKeys) {
          if (key.key !== 'D') dg.onKeyUp(key, tg);
        }
        stepFor(96);
        assert.equal(hand.fingers.middle.key, 'D', '滚奏只剩 D 时仍由中指按住');
        dg.onKeyUp(homeKeys[1], tg);
        stepFor(400);
        // 模拟游戏中移动鼠标（画面左手握鼠）并操作 WASD 多指同按
        dg.onMouseMove(0.3, 0.5, tg);
        dg.onMouseMove(0.65, 0.45, tg + 16);
        const kW = { key: 'W', row: 0, col: 1, hand: 'left' };
        const kA = { key: 'A', row: 1, col: 0, hand: 'left' };
        const kD = { key: 'D', row: 1, col: 2, hand: 'left' };
        const kShift = { key: '⇧', row: 2, col: 0, hand: 'left' };
        const kSpace = { key: '␣', row: 3, col: 4, hand: 'left' };
        const rxSamples = [];
        const sample = () => { rxSamples.push(gv('ParamHandRX')); };

        dg.onKey({ ...kW, hold: true }, tg); stepFor(80); sample();
        assert.equal(gv('ParamFingerR'), 3, '游戏手位单按 W 用中指 (3)');
        assert.ok(cg.artHands.right.fingers.middle.press > 0.7 && cg.artHands.right.fingers.ring.press < 0.25, '真 10 指关节态单按 W 仅中指按下');

        dg.onKey({ ...kA, hold: true }, tg); dg.onMouseButton(true, false, tg); stepFor(100); sample();
        assert.equal(gv('ParamFingerR'), 11, '游戏手位 W+A 同按映射为 middleRing (11)');
        assert.ok(
          cg.artHands.right.fingers.middle.press > 0.7 && cg.artHands.right.fingers.ring.press > 0.7 && cg.artHands.right.fingers.index.press < 0.25,
          '真 10 指关节态 W+A 仅中指与无名指独立同按',
        );
        assert.ok(
          cg.artHands.left.mode === 'mouse' && cg.artHands.left.fingers.index.press > 0.7 && cg.artHands.left.fingers.middle.press < 0.25,
          '鼠标手左键点击仅食指独立下压',
        );

        dg.onKeyUp(kA, tg); dg.onMouseButton(false, false, tg); stepFor(120); sample();
        assert.equal(gv('ParamFingerR'), 3, '松开 A 仍按住 W 时平滑回落中指 (3)');
        assert.ok(cg.artHands.right.fingers.middle.press > 0.7 && cg.artHands.right.fingers.ring.press < 0.25, '松开 A 后仅无名指回弹、中指仍稳压 W');

        dg.onKey({ ...kD, hold: true }, tg); dg.onMouseButton(false, true, tg); stepFor(100); sample();
        assert.equal(gv('ParamFingerR'), 10, '游戏手位 W+D 同按映射为 indexMiddle (10)');
        assert.ok(
          cg.artHands.left.fingers.middle.press > 0.7 && cg.artHands.left.fingers.index.press < 0.25,
          '鼠标手右键点击仅中指独立下压',
        );
        dg.onMouseButton(false, false, tg);

        dg.onKey({ ...kShift, hold: true }, tg); stepFor(100); sample();
        assert.equal(gv('ParamFingerR'), 15, '游戏手位 Shift+W+D 三指同按映射为 chordWave (15)');
        assert.ok(
          cg.artHands.right.fingers.pinky.press > 0.7 && cg.artHands.right.fingers.middle.press > 0.7 && cg.artHands.right.fingers.index.press > 0.7,
          '真 10 指关节态 Shift+W+D 三指同时独立按下',
        );

        dg.onKey({ ...kSpace, hold: true }, tg); stepFor(100); sample();
        assert.ok(
          cg.artHands.right.fingers.thumb.press > 0.7 && cg.artHands.right.fingers.pinky.press > 0.7
            && cg.artHands.right.fingers.middle.press > 0.7 && cg.artHands.right.fingers.index.press > 0.7
            && cg.artHands.right.fingers.ring.press < 0.25,
          '真 10 指关节态 Shift+W+D+Space 四指同时独立按下，无名指保持悬停',
        );
        dg.onKeyUp(kSpace, tg);

        dg.onKeyUp(kD, tg); stepFor(80); sample();
        assert.equal(gv('ParamFingerR'), 8, '松开 D 保持 Shift+W 映射为 pinkyMiddle (8)');

        dg.onKeyUp(kW, tg); dg.onKey({ ...kA, hold: true }, tg); stepFor(80); sample();
        assert.equal(gv('ParamFingerR'), 9, '游戏手位 Shift+A（小指+无名指）映射为 pinkyRing (9)');

        dg.onKeyUp(kShift, tg); dg.onKeyUp(kA, tg);
        dg.onKey({ ...kD, hold: true }, tg); dg.onKey({ ...kSpace, hold: true }, tg); stepFor(80); sample();
        assert.equal(gv('ParamFingerR'), 13, '游戏手位 D+Space 同按映射为 thumbIndex (13)');

        // 全松手后干净回 hover (1)，不误触 post 弹手或 re-press 残留
        dg.onKeyUp(kD, tg); dg.onKeyUp(kSpace, tg); stepFor(220); sample();
        assert.equal(gv('ParamFingerR'), 1, '游戏长按全部松开后干净回到悬停 hover (1)');
        assert.ok(
          ['thumb', 'index', 'middle', 'ring', 'pinky'].every((f) => cg.artHands.right.fingers[f].press < 0.15),
          '全松手后真 10 指全部平滑回弹悬停',
        );

        const rxSpan = Math.max(...rxSamples) - Math.min(...rxSamples);
        assert.ok(rxSpan < 14, `0.64x 小键盘游戏全套 WASD/Shift/Space 操作手掌横移保持稳幅 <14px（实得 ${rxSpan.toFixed(1)}px）`);
      }

      // 4i) v4.5 R3: drag/hang entry lift-in, landing squash-rebound, bidirectional swing head comp
      {
        const mhl = makeModel(true, 12, PRONE_PARAMS);
        const chl = new L2D.Live2dController(mhl, {
          config: { model: '', mode: 'full', eyeBlink: false, hang: { gripY: 53.25, scale: 0.92, topY: 36 } },
        });
        const hlv = (id) => mhl.vals[mhl.idx(id)];
        let tl = 10000;
        chl.step(tl, { state: 'idle', action: 'drag', actionSerial: 70, dragAt: { x: 0, y: 0 } });
        tl += 32; chl.step(tl, { state: 'idle', action: 'drag', actionSerial: 70, dragAt: { x: 0, y: 0 } });
        assert.ok(chl.actSy > 1.0 && chl.actSx < 0.92, `拎起入场前 32ms 纵向轻拉伸（sx=${chl.actSx.toFixed(3)}, sy=${chl.actSy.toFixed(3)}）`);
        assert.ok(hlv('ParamDragPull') > 0 && hlv('ParamDragPull') < 1, `ParamDragPull 渐进拉起（${hlv('ParamDragPull').toFixed(3)}）`);
        for (let k = 0; k < 16; k++) { tl += 16; chl.step(tl, { state: 'idle', action: 'drag', actionSerial: 70, dragAt: { x: 0, y: 0 } }); }
        assert.equal(hlv('ParamDragPull'), 1, '0.22s 后 ParamDragPull 到位');
        assert.ok(Math.abs(chl.actSx - 0.92) < 1e-4 && Math.abs(chl.actSy - 0.92) < 1e-4 && Math.abs(chl.actTy - (36 - 53.25)) < 1e-4, '0.22s 后稳态缩放与提拉精确到位');
        // 正向摆动（往右拖 rad > 0.15）也有适度反向护头与低头
        let hx = 0, maxRadPos = 0, azAtPos = 0, ayAtPos = 0;
        for (let k = 0; k < 16; k++) {
          tl += 16; hx += 24;
          chl.step(tl, { state: 'idle', action: 'drag', actionSerial: 70, dragAt: { x: hx, y: 0 } });
          if (chl.actRad > maxRadPos) { maxRadPos = chl.actRad; azAtPos = hlv('ParamAngleZ'); ayAtPos = hlv('ParamAngleY'); }
        }
        assert.ok(maxRadPos > 0.15 && azAtPos < -1 && ayAtPos < 0, `正向甩动（rad=${maxRadPos.toFixed(3)}）头部反向护头 az=${azAtPos.toFixed(2)} ay=${ayAtPos.toFixed(2)}`);
        // 松手下坠 0.095s 预拉伸 -> 触地瞬间挤压（sy<=0.91, sx>=1.07）-> 弹性回弹（sy>1.005）-> 站稳
        let seenDropPreStretch = false, minLandSy = 2, maxLandSx = 0, maxReboundSy = 0, touchedDown = false;
        for (let ms = 16; ms <= 480; ms += 16) {
          tl += 16; chl.step(tl, { state: 'idle', action: 'land', actionSerial: 71 });
          if (ms <= 80 && hlv('ParamDragMode') === 1 && chl.actSy > 0.92) seenDropPreStretch = true;
          if (ms > 95 && hlv('ParamDragMode') === 0) {
            touchedDown = true;
            minLandSy = Math.min(minLandSy, chl.actSy);
            maxLandSx = Math.max(maxLandSx, chl.actSx);
            if (minLandSy < 0.92) maxReboundSy = Math.max(maxReboundSy, chl.actSy);
          }
        }
        assert.equal(seenDropPreStretch, true, '松手下坠 95ms 内带纵向预拉伸');
        assert.ok(touchedDown && minLandSy <= 0.91 && maxLandSx >= 1.07, `触地产生明显挤压（minSy=${minLandSy.toFixed(3)}, maxSx=${maxLandSx.toFixed(3)}）`);
        assert.ok(maxReboundSy > 1.005 && maxReboundSy <= 1.04, `挤压后安全回弹且不裁耳（maxReboundSy=${maxReboundSy.toFixed(3)}）`);
        assert.ok(Math.abs(chl.actSy - 1) < 0.01 && Math.abs(chl.actSx - 1) < 0.01, '落地结束恢复 1:1');
      }

      // 4j) v4.5 R3: privacyParamOf 零四臂叠影带 + mouseShiftX 等比倾角缩放 + supportsNativePeek/不镜像左右探头 + 顶边头发重力反转
      {
        assert.equal(L2D.privacyParamOf(0), 0);
        assert.equal(L2D.privacyParamOf(1), 1);
        for (let i = 0; i <= 50; i++) {
          const v = L2D.privacyParamOf(i / 50);
          assert.ok(v <= 0.3501 || v >= 0.6499, `privacyParamOf(${(i / 50).toFixed(2)})=${v.toFixed(3)} 不落入四臂重影带 (0.35, 0.65)`);
        }
        // mouseShiftX 等比倾角缩放 + smx ∈ [0..1] 单调平滑
        const measureMouseLean = (mouseShiftX, smx) => {
          const mm = makeModel(true, 12, [
            ['ParamHandLX', 30, 176, 78], ['ParamHandLY', 172, 218, 201],
            ['ParamHandRX', 90, 256, 198], ['ParamHandRY', 172, 218, 201],
            ['ParamMouseActive', 0, 1, 0],
          ]);
          const cfg = normalizeLive2dConfig({
            mode: 'full',
            deskLean: { shiftX: 11.5, tiltDeg: 5.5, bounceY: 2.0, follow: 0.42, mouseShiftX, anchorRest: 0.72, pivotY: 236 },
            armIk: {
              left: { shoulder: [96, 108], elbow: [72, 154], wrist: [78, 180], tip: [78, 201], bend: -1, sign: 1, wristFollow: 0.8 },
              right: { shoulder: [192, 108], elbow: [216, 154], wrist: [198, 180], tip: [198, 201], bend: 1, sign: 1, wristFollow: 0.8 },
            },
          }, 'character.model3.json');
          const cm = new L2D.Live2dController(mm, { config: cfg, modelJson: { FileReferences: {} }, expressions: {}, motions: {} });
          const dm = new DeskMod.DeskState();
          dm.mouseSide = 'left';
          const optC = { offsetX: 18, offsetY: 6, scale: 0.75, mouseSide: 'left' };
          dm.onMouseMove(0.1, 0.5, 20000); dm.onMouseMove(smx, 0.5, 20020);
          dm.smx = smx; dm.smy = 0.5;
          for (let k = 1; k <= 50; k++) cm.step(20020 + k * 16, { state: 'idle', desk: dm, petDesk: optC });
          return { x: cm.deskLeanX, rad: cm.deskLeanRad };
        };
        const lean0 = measureMouseLean(0, 0.5);
        const lean3L = measureMouseLean(3.0, 0.0), lean3M = measureMouseLean(3.0, 0.5), lean3R = measureMouseLean(3.0, 1.0);
        const lean75M = measureMouseLean(7.5, 0.5);
        assert.ok(Math.abs(lean0.x) < 1e-4 && Math.abs(lean0.rad) < 1e-4, `mouseShiftX=0 时倾角同步归零（rad=${lean0.rad}）`);
        assert.ok(Math.abs(lean3M.rad) > 0 && Math.abs(lean3M.rad) < Math.abs(lean75M.rad) * 0.55, `mouseShiftX=3.0 倾角显著小于 7.5（3.0=${lean3M.rad.toFixed(4)}, 7.5=${lean75M.rad.toFixed(4)}）`);
        assert.ok(lean3L.x < lean3M.x && lean3M.x < lean3R.x, `左鼠 smx 0->0.5->1 倾身严格单调（${lean3L.x.toFixed(2)}, ${lean3M.x.toFixed(2)}, ${lean3R.x.toFixed(2)}）`);

        // supportsNativePeek + 左右不镜像探头视线/peeking 标志 + 顶边 PhysicsRig 重力反转
        assert.equal(c10.supportsNativePeek(), false, '上限 10 不支持原生双侧探头');
        assert.equal(ctrl.supportsNativePeek(), false, '上限 11 不支持原生双侧探头');
        assert.equal(c12.supportsNativePeek(), true, '上限 12 支持原生双侧探头');
        const physJson = {
          PhysicsSettings: [{
            Id: 'HairTest',
            Input: [{ Source: { Id: 'ParamAngleX' }, Weight: 60, Type: 'X', Reflect: false }],
            Output: [{ Destination: { Id: 'ParamHairFront' }, VertexIndex: 1, Scale: 10, Weight: 100, Type: 'Angle', Reflect: false }],
            Vertices: [
              { Position: { X: 0, Y: 0 }, Mobility: 1, Delay: 1, Acceleration: 1, Radius: 0 },
              { Position: { X: 0, Y: 10 }, Mobility: 0.9, Delay: 0.9, Acceleration: 1.2, Radius: 10 },
            ],
            Normalization: { Position: { Minimum: -10, Default: 0, Maximum: 10 }, Angle: { Minimum: -10, Default: 0, Maximum: 10 } },
          }],
        };
        const mpk = makeModel(true, 12, [['ParamHairFront', -30, 30, 0]]);
        const cpk = new L2D.Live2dController(mpk, {
          config: { model: '', mode: 'full', eyeBlink: false, expressions: { peek: 'PeekSmile', wave: 'WaveSmile' } },
          physics: physJson,
          expressions: {
            PeekSmile: { FadeInTime: 0.1, FadeOutTime: 0.1, Parameters: [{ Id: 'ParamEyeLOpen', Value: 0.5, Blend: 'Overwrite' }] },
            WaveSmile: { FadeInTime: 0.1, FadeOutTime: 0.1, Parameters: [{ Id: 'ParamEyeLOpen', Value: 0, Blend: 'Overwrite' }] },
          },
        });
        const pkv = (id) => mpk.vals[mpk.idx(id)];
        for (let k = 1; k <= 20; k++) cpk.step(30000 + k * 16, { state: 'idle', miniEdge: 'left', peeking: false });
        assert.equal(pkv('ParamActPose'), 11, '左贴边使用原生 pose=11');
        assert.ok(pkv('ParamAngleX') > 5 && pkv('ParamEyeBallX') > 0.2, `左贴边向屏内（右）注视 ax=${pkv('ParamAngleX').toFixed(1)} ex=${pkv('ParamEyeBallX').toFixed(2)}`);
        for (let k = 1; k <= 20; k++) cpk.step(30400 + k * 16, { state: 'idle', miniEdge: 'left', peeking: true });
        assert.equal(cpk.activeExprKey, 'PeekSmile', '悬停探头激活 peek 表情');
        assert.ok(cpk.actTx > 1.5, `左贴边 peeking=true 向右微探（actTx=${cpk.actTx.toFixed(2)}）`);
        for (let k = 1; k <= 20; k++) cpk.step(30800 + k * 16, { state: 'idle', miniEdge: 'right', peeking: true });
        assert.equal(pkv('ParamActPose'), 12, '右贴边使用原生 pose=12');
        assert.ok(pkv('ParamAngleX') < -5 && pkv('ParamEyeBallX') < -0.2 && cpk.actTx < -1.5, `右贴边向左注视微探 ax=${pkv('ParamAngleX').toFixed(1)} tx=${cpk.actTx.toFixed(2)}`);
        for (let k = 1; k <= 40; k++) cpk.step(31200 + k * 25, { state: 'idle', miniEdge: 'top' });
        assert.equal(cpk.physicsRig.gravitySign, -1, '顶边倒挂时 PhysicsRig 重力反转');
        assert.ok(cpk.physicsRig.rigs[0].vertices[1].y < -4, `顶边倒挂发丝受反重力自然下垂（local y=${cpk.physicsRig.rigs[0].vertices[1].y.toFixed(2)}）`);
        for (let k = 1; k <= 40; k++) cpk.step(32300 + k * 25, { state: 'idle', miniEdge: null });
        assert.equal(cpk.physicsRig.gravitySign, 1, '退出顶边恢复正常向下重力');
        assert.ok(cpk.physicsRig.rigs[0].vertices[1].y > 4, `恢复正向后发丝向下（local y=${cpk.physicsRig.rigs[0].vertices[1].y.toFixed(2)}）`);
      }

      // 4k) v4.5 R3: flop/restock/peek 表情映射与回退 + _stepMotion 在 desired === null 时清除旧循环动作
      {
        const workMotion = {
          Version: 3,
          Meta: { Duration: 1.0, Fps: 30, Loop: true },
          Curves: [{ Target: 'Parameter', Id: 'ParamBodyAngleZ', Segments: [0, 0, 0, 1, 5] }],
        };
        const mem = makeModel(true, 12);
        const cem = new L2D.Live2dController(mem, {
          modelJson: { FileReferences: { Motions: { WorkLoop: [{ File: 'work.motion3.json' }] } } },
          config: {
            model: '', mode: 'full', eyeBlink: false,
            expressions: { sleep: 'ExpSleep', celebrate: 'ExpCel', peek: 'ExpPeek', flop: 'ExpFlop', restock: 'ExpRestock' },
            motions: { work: 'WorkLoop' },
          },
          expressions: {
            ExpSleep: { FadeInTime: 0.1, FadeOutTime: 0.1, Parameters: [] },
            ExpCel: { FadeInTime: 0.1, FadeOutTime: 0.1, Parameters: [] },
            ExpPeek: { FadeInTime: 0.1, FadeOutTime: 0.1, Parameters: [] },
            ExpFlop: { FadeInTime: 0.1, FadeOutTime: 0.1, Parameters: [] },
            ExpRestock: { FadeInTime: 0.1, FadeOutTime: 0.1, Parameters: [] },
          },
          motions: { 'work.motion3.json': workMotion },
        });
        cem.step(40000, { state: 'idle', action: 'flop', actionSerial: 1 });
        assert.equal(cem.activeExprKey, 'ExpFlop', 'flop 优先命中独立 flop 表情');
        cem.step(40100, { state: 'idle', action: 'restock', actionSerial: 2 });
        assert.equal(cem.activeExprKey, 'ExpRestock', 'restock 优先命中独立 restock 表情');
        cem.step(40200, { state: 'idle', miniEdge: 'left', peeking: true });
        assert.equal(cem.activeExprKey, 'ExpPeek', 'miniEdge+peeking 命中 peek 表情');
        // 无独立 flop/restock/peek 键时回退到 sleep/celebrate/wave
        const cfb = new L2D.Live2dController(makeModel(true, 12), {
          config: { model: '', mode: 'full', eyeBlink: false, expressions: { sleep: 'ExpSleep', celebrate: 'ExpCel', wave: 'ExpWave' } },
          expressions: {
            ExpSleep: { FadeInTime: 0.1, FadeOutTime: 0.1, Parameters: [] },
            ExpCel: { FadeInTime: 0.1, FadeOutTime: 0.1, Parameters: [] },
            ExpWave: { FadeInTime: 0.1, FadeOutTime: 0.1, Parameters: [] },
          },
        });
        cfb.step(41000, { state: 'idle', action: 'flop', actionSerial: 1 });
        assert.equal(cfb.activeExprKey, 'ExpSleep', '无 flop 键时回退 sleep 表情');
        cfb.step(41100, { state: 'idle', action: 'restock', actionSerial: 2 });
        assert.equal(cfb.activeExprKey, 'ExpCel', '无 restock 键时回退 celebrate 表情');
        cfb.step(41200, { state: 'idle', miniEdge: 'right', peeking: true });
        assert.equal(cfb.activeExprKey, 'ExpWave', '无 peek 键时回退 wave 表情');
        // 循环动作清理：进入 work 播放 WorkLoop，切到无映射的 idle/poke 后立即清零，不残留无限续播
        cem.step(42000, { state: 'work', phase: 'tool', tasks: 1 });
        assert.ok(cem.motion && cem.motion.group === 'WorkLoop', '工作态启动循环动作 WorkLoop');
        cem.step(42100, { state: 'idle', action: 'poke', actionSerial: 3 });
        assert.equal(cem.motion, null, 'desired === null 时立即清除残留循环动作');
        assert.equal(cem.activeMotionKey, '', 'desired === null 时清空 activeMotionKey');
      }

      // 4l) 键盘飘字恢复原版起漂锚点（贴对应键帽起漂、MAX_FLOATS=14）、clearBubbles、收桌零滞空飘字（hideDesk+deskSlide=0）与 reducedMotion 静态化
      {
        assert.equal(DeskMod.MAX_FLOATS, 14, '同时飘字上限恢复原版 14');
        const dr4 = new DeskMod.DeskState();
        dr4.mouseSide = 'left';
        const tBase = 90000;
        const keys = ['Q', 'W', 'E', 'R', 'T', 'Y', 'U', 'I', 'O', 'P'];
        keys.forEach((k, i) => dr4.onKey({ key: k, row: 0, col: i % 9, hand: i < 5 ? 'left' : 'right' }, tBase + i * 25));
        assert.equal(dr4.floats.length, 10, `连打 10 键保留全部 10 枚在途飘字，实得 ${dr4.floats.length}`);
        const drawR4 = (extraOpts, atNow = tBase + 260) => {
          const stack = [{ tx: 0, ty: 0, sx: 1, sy: 1 }];
          const hits = [];
          const noop = () => {};
          const grad = { addColorStop: noop };
          const fakeCtx = {
            globalAlpha: 1,
            save() { stack.push({ ...stack[stack.length - 1] }); },
            restore() { if (stack.length > 1) stack.pop(); },
            setTransform() { stack[stack.length - 1] = { tx: 0, ty: 0, sx: 1, sy: 1 }; },
            translate(x, y) { const cur = stack[stack.length - 1]; cur.tx += x * cur.sx; cur.ty += y * cur.sy; },
            scale(sx, sy) { const cur = stack[stack.length - 1]; cur.sx *= sx; cur.sy *= sy; },
            rotate: noop, clearRect: noop, fillRect: noop, strokeRect: noop, beginPath: noop, closePath: noop,
            moveTo: noop, lineTo: noop, arcTo: noop, quadraticCurveTo: noop, ellipse: noop, arc: noop,
            fill: noop, stroke: noop, clip: noop, drawImage: noop,
            createLinearGradient: () => grad, createRadialGradient: () => grad,
            measureText: (s) => ({ width: String(s).length * 7 }),
            fillText(text) {
              const cur = stack[stack.length - 1];
              hits.push({ text: String(text), x: cur.tx, y: cur.ty });
            },
          };
          const fakeCanvas = { width: 288, height: 224, getContext: () => fakeCtx };
          DeskMod.paintDesk(fakeCanvas, dr4, {
            theme: 'light', style: 'white', petDesk: { offsetX: 18, offsetY: 6, scale: 0.75, mouseSide: 'left' },
            live2dView: { ready: true }, live2dSplit: false, showHands: false, now: atNow, reducedMotion: false,
            ...extraOpts,
          });
          return hits;
        };
        const hiddenHits = drawR4({ hideDesk: true, hideBubbles: false, deskSlide: 0 });
        assert.equal(hiddenHits.length, 0, `hideDesk=true 且 deskSlide=0 时零滞空飘字，实得 ${hiddenHits.length}`);
        const bongoHits = drawR4({ hideDesk: true, hideBubbles: false, deskSlide: 1 });
        assert.equal(bongoHits.length, 10, `BongoCat hideDesk=true 且 deskSlide=1 时完整保留在途飘字，实得 ${bongoHits.length}`);
        const petCfgR4 = { offsetX: 18, offsetY: 6, scale: 0.75, mouseSide: 'left' };
        const baseY = DeskMod.mapDeskPoint(petCfgR4, DeskMod.keyRect(0, 0).cx, 162).y;
        const pHit = bongoHits[bongoHits.length - 1];
        const pExp = DeskMod.mapDeskPoint(petCfgR4, DeskMod.keyRect(0, 9 % 9).cx, 162);
        assert.ok(Math.abs(pHit.x - pExp.x) < 0.5, `最新按键从对应键帽正上方起漂（期望 x=${pExp.x.toFixed(1)}，实得 ${pHit.x.toFixed(1)}）`);
        assert.ok(pHit.y <= baseY && pHit.y > baseY - 12, `最新按键贴着键盘起漂（baseY=${baseY.toFixed(1)}，实得 y=${pHit.y.toFixed(1)}）`);
        for (const h of bongoHits) {
          assert.ok(h.y >= baseY - 30 && h.y <= baseY + 0.5, `compact 飘字从键盘上沿平滑上升（${h.text} y=${h.y.toFixed(1)}, baseY=${baseY.toFixed(1)}）`);
        }
        // reducedMotion: 飘字不上下漂移、键盘零弹跳
        const rmA = drawR4({ hideDesk: true, hideBubbles: false, deskSlide: 1, reducedMotion: true }, tBase + 260);
        const rmB = drawR4({ hideDesk: true, hideBubbles: false, deskSlide: 1, reducedMotion: true }, tBase + 420);
        assert.ok(rmA.length > 0 && rmB.length > 0 && Math.abs(rmA[0].y - rmB[0].y) < 1e-6, 'reducedMotion 下飘字无垂直漂移');
        dr4.step(tBase + 280, true);
        assert.equal(dr4.kbBounce, 0, 'reducedMotion 下键盘零弹跳');
        dr4.onMouseButton(true, false, tBase + 290);
        dr4.clearBubbles();
        assert.equal(dr4.floats.length + dr4.mouseBadges.length, 0, 'clearBubbles 清空全部飘字与鼠标微标');
      }

      // 4m) v4.5 R4: 连续状态机（ACT_POSE 13..16、380ms 两段入桌、ParamDragStage 0..5 + 零果冻缩放 + 护耳垂头、ParamSleepStage/ParamPrivacyStage + R4 指缝偷看、reducedMotion 0 漂移）
      {
        assert.deepEqual([L2D.ACT_POSE.restock, L2D.ACT_POSE.yawn, L2D.ACT_POSE.wake, L2D.ACT_POSE.lookaround], [13, 14, 15, 16], 'R4 独立动作编码 13..16');
        assert.ok(L2D.privacyPeekAtR4(0) === 0 && L2D.privacyPeekAtR4(900) > 0.9, 'R4 捂眼指缝偷看提前至 650ms 触发');
        const R4_EXTRA = [
          ...PRONE_PARAMS,
          ['ParamStandBodyVis', 0, 1, 1], ['ParamIdleArmsVis', 0, 1, 1],
          ['ParamIdleArmL', -25, 45, 0], ['ParamIdleArmR', -25, 45, 0],
          ['ParamBreathChest', 0, 1, 0.5], ['ParamCrouch', 0, 1, 0],
          ['ParamActBlend', 0, 1, 0], ['ParamActStage', 0, 3, 0], ['ParamVfxPhase', 0, 1, 0],
          ['ParamIdleMicro', 0, 5, 0], ['ParamIdleMicroBlend', 0, 1, 0],
          ['ParamSleepStage', 0, 3, 0], ['ParamSleepBreath', 0, 1, 0], ['ParamSleepShift', 0, 1, 0],
          ['ParamDragStage', 0, 5, 0], ['ParamDragHeadDroop', 0, 1, 0],
          ['ParamWorkBlend', 0, 1, 0], ['ParamWorkSub', 0, 2, 0],
          ['ParamPrivacy', 0, 1, 0], ['ParamPrivacyStage', 0, 3, 0], ['ParamPrivacyPeek', 0, 1, 0],
          ['ParamAccelX', -1, 1, 0], ['ParamAccelY', -1, 1, 0], ['ParamGravityTilt', -1, 1, 0],
        ];
        const mr4 = makeModel(true, 16, R4_EXTRA);
        const cr4 = new L2D.Live2dController(mr4, {
          config: {
            model: '', mode: 'full', eyeBlink: false, deskScale: 1.38, deskOffsetY: 80,
            hang: { gripX: 143.77, gripY: 39.5, scale: 1.0, topY: 39.5 },
          },
        });
        const r4v = (id) => mr4.vals[mr4.idx(id)];
        // 独立动作编码 13..16（restock 不复用 celebrate=8）
        let tr = 10000;
        for (const [act, expPose] of [['restock', 13], ['yawn', 14], ['wake', 15], ['lookaround', 16]]) {
          for (let k = 0; k < 15; k++) { tr += 16; cr4.step(tr, { state: 'idle', action: act, actionSerial: expPose }); }
          assert.equal(r4v('ParamActPose'), expPose, `R4 ${act} 命中独立 ParamActPose=${expPose}`);
        }
        // R4 两段式入桌（DESK_IN_R4_MS = 380ms：前 60ms 轻倾落位 + 320ms 平滑拉近）
        const dr4Desk = new DeskMod.DeskState();
        tr += 16; cr4.step(tr, { state: 'idle', desk: null, reducedMotion: true });
        tr += 16; cr4.step(tr, { state: 'idle', desk: null });
        const tDesk0 = tr + 16;
        cr4.step(tDesk0, { state: 'idle', desk: dr4Desk });
        cr4.step(tDesk0 + 48, { state: 'idle', desk: dr4Desk });
        assert.ok(cr4.deskBlend <= 0.05, `R4 入桌前 48ms 仍在轻倾落位段（deskBlend=${cr4.deskBlend.toFixed(3)}）`);
        cr4.step(tDesk0 + 200, { state: 'idle', desk: dr4Desk });
        assert.ok(cr4.deskBlend > 0.2 && cr4.deskBlend < 0.9, `R4 入桌 200ms 处于缓动拉近段（deskBlend=${cr4.deskBlend.toFixed(3)}）`);
        cr4.step(tDesk0 + 400, { state: 'idle', desk: dr4Desk });
        assert.equal(cr4.deskBlend, 1, 'R4 入桌 380ms 后拉近到位');
        // R4 多阶段捂眼 ParamPrivacyStage 0 -> 3 + 提前指缝偷看
        dr4Desk.setPassword(true, tDesk0 + 416);
        let maxPrivStage = 0, maxPrivPeek = 0;
        for (let ms = 16; ms <= 1200; ms += 16) {
          cr4.step(tDesk0 + 416 + ms, { state: 'idle', desk: dr4Desk });
          maxPrivStage = Math.max(maxPrivStage, r4v('ParamPrivacyStage'));
          maxPrivPeek = Math.max(maxPrivPeek, r4v('ParamPrivacyPeek'));
        }
        assert.ok(maxPrivStage >= 2.95 && maxPrivPeek > 0.8, `R4 捂眼升至 stage=${maxPrivStage.toFixed(2)} 并触发指缝偷看 peek=${maxPrivPeek.toFixed(2)}`);
        dr4Desk.setPassword(false, tDesk0 + 1640);
        // R4 拎起 ParamDragStage 0..5（单驱动头位 ParamDragMode=0、零果冻缩放 sx/sy=1、左甩护耳 ParamDragHeadDroop>0）
        tr = tDesk0 + 2000;
        let seenDragMid = false, maxScaleDev = 0, maxDroop = 0, wx = 100;
        for (let k = 0; k < 35; k++) {
          tr += 16;
          if (k >= 16) wx -= 24; // 左拽触发反摆护耳
          cr4.step(tr, { state: 'idle', action: 'drag', actionSerial: 90, dragAt: { x: wx, y: 0 } });
          if (r4v('ParamDragStage') > 0.5 && r4v('ParamDragStage') < 2.8) seenDragMid = true;
          maxScaleDev = Math.max(maxScaleDev, Math.abs(cr4.actSx - 1), Math.abs(cr4.actSy - 1));
          maxDroop = Math.max(maxDroop, r4v('ParamDragHeadDroop'));
          assert.equal(r4v('ParamDragMode'), 0, 'R4 单驱动 ParamDragStage 时保持 ParamDragMode=0');
        }
        assert.equal(seenDragMid, true, 'R4 拎起平滑经过中间过渡阶段 ParamDragStage 1..2');
        assert.ok(Math.abs(r4v('ParamDragStage') - 3) < 0.05, `R4 拎起稳态落到 ParamDragStage=3，实得 ${r4v('ParamDragStage').toFixed(2)}`);
        assert.ok(maxScaleDev < 1e-4, `R4 拎起全程零果冻缩放（maxScaleDev=${maxScaleDev}）`);
        assert.ok(maxDroop > 0.25, `R4 反摆触发护耳垂头 ParamDragHeadDroop=${maxDroop.toFixed(2)}`);
        let seenCrouch = false;
        for (let k = 0; k < 45; k++) {
          tr += 16; cr4.step(tr, { state: 'idle', action: 'land', actionSerial: 91 });
          if (r4v('ParamDragStage') > 3.5 && r4v('ParamDragStage') < 4.5) seenCrouch = true;
        }
        assert.equal(seenCrouch, true, 'R4 落地经过下蹲过渡阶段 ParamDragStage=4');
        assert.ok(r4v('ParamDragStage') < 0.05 || r4v('ParamDragStage') > 4.95, `R4 落地后归位站姿（stage=${r4v('ParamDragStage').toFixed(2)}）`);
        // R4 睡眠连续入睡链 ParamSleepStage 0 -> 3 + 实时呼吸
        let seenSleepMid = false, minSleepBr = 2, maxSleepBr = -1;
        for (let k = 0; k < 80; k++) {
          tr += 16; cr4.step(tr, { state: 'sleep' });
          const ss = r4v('ParamSleepStage');
          if (ss > 0.5 && ss < 2.5) seenSleepMid = true;
          if (ss > 2.9) { minSleepBr = Math.min(minSleepBr, r4v('ParamSleepBreath')); maxSleepBr = Math.max(maxSleepBr, r4v('ParamSleepBreath')); }
        }
        assert.ok(seenSleepMid && r4v('ParamSleepStage') >= 2.95, `R4 入睡连续经过过渡链到达蜷睡（stage=${r4v('ParamSleepStage').toFixed(2)}）`);
        assert.ok(maxSleepBr - minSleepBr > 0.2, `R4 蜷睡可见呼吸起伏（${minSleepBr.toFixed(2)}..${maxSleepBr.toFixed(2)}）`);
        // R4 reducedMotion 零漂移：连续 10 帧所有参数与舞台变换比特级恒定
        tr += 16; cr4.step(tr, { state: 'idle', action: 'celebrate', actionSerial: 92, reducedMotion: true });
        const snapVals = Array.from(mr4.vals);
        const snapTf = [cr4.actTx, cr4.actTy, cr4.actRad, cr4.actSx, cr4.actSy];
        for (let k = 1; k <= 10; k++) {
          tr += 32; cr4.step(tr, { state: 'idle', action: 'celebrate', actionSerial: 92, reducedMotion: true });
          assert.deepEqual(Array.from(mr4.vals), snapVals, `R4 reducedMotion 第 ${k} 帧模型参数零漂移`);
          assert.deepEqual([cr4.actTx, cr4.actTy, cr4.actRad, cr4.actSx, cr4.actSy], snapTf, `R4 reducedMotion 第 ${k} 帧舞台变换零漂移`);
        }
      }

      // 4n) v4.5 R5 Stage 2: 共享 3-DOF 关节站姿臂、st_work3 内收快打（无指挥家宽臂）、doze 提刘海、错峰隐私、R5 6 段拎起与 4 段睡眠、平滑隐私幕布
      {
        const R5_EXTRA = [
          ...PRONE_PARAMS,
          ['ParamStandBodyVis', 0, 1, 1], ['ParamIdleArmsVis', 0, 1, 1],
          ['ParamIdleArmL', -25, 45, 0], ['ParamIdleArmR', -25, 45, 0],
          ['ParamBreathChest', 0, 1, 0.5], ['ParamCrouch', 0, 1, 0],
          ['ParamActBlend', 0, 1, 0], ['ParamActStage', 0, 3, 0], ['ParamVfxPhase', 0, 1, 0],
          ['ParamIdleMicro', 0, 5, 0], ['ParamIdleMicroBlend', 0, 1, 0],
          ['ParamSleepStage', 0, 4, 0], ['ParamSleepBreath', 0, 1, 0], ['ParamSleepShift', 0, 1, 0],
          ['ParamSleepRise', 0, 1, 0], ['ParamSleepBridgeRot', -90, 90, 0],
          ['ParamDragStage', 0, 6, 0], ['ParamDragHeadDroop', 0, 1, 0], ['ParamDragBridgeRot', -90, 90, 0],
          ['ParamWorkBlend', 0, 1, 0], ['ParamWorkSub', 0, 2, 0],
          ['ParamPrivacy', 0, 1, 0], ['ParamPrivacyStage', 0, 3, 0], ['ParamPrivacyPeek', 0, 1, 0],
          ['ParamArmRShoulder', -90, 165, 0], ['ParamArmRElbow', -135, 145, 0], ['ParamArmRWrist', -60, 60, 0],
          ['ParamArmRHand', 0, 5, 0], ['ParamArmRFrontZ', 0, 1, 0],
          ['ParamArmLShoulder', -90, 165, 0], ['ParamArmLElbow', -135, 145, 0], ['ParamArmLWrist', -60, 60, 0],
          ['ParamArmLHand', 0, 5, 0], ['ParamArmLFrontZ', 0, 1, 0],
          ['ParamTorsoBend', -1, 1, 0], ['ParamTorsoCrouch', 0, 1, 0], ['ParamLegStance', 0, 1, 0],
          ['ParamPropKeypad', 0, 1, 0], ['ParamEyeCloseStyle', 0, 1, 0], ['ParamBangLift', 0, 1, 0],
          ['ParamAccelX', -1, 1, 0], ['ParamAccelY', -1, 1, 0], ['ParamGravityTilt', -1, 1, 0],
        ];
        const mr5 = makeModel(true, 16, R5_EXTRA);
        const cr5 = new L2D.Live2dController(mr5, {
          config: {
            model: '', mode: 'full', eyeBlink: false, deskScale: 1.38, deskOffsetY: 80,
            hang: { gripX: 143.9, gripY: 39.5, scale: 1.0, topY: 39.5 },
          },
        });
        const r5v = (id) => mr5.vals[mr5.idx(id)];
        let t5 = 50000;
        // st_work3：双臂内收在胸前键盘区域快打（|shoulder| <= 35°），绝不外展成指挥家宽臂
        let maxAbsWork3Sh = 0, maxKeypad = 0;
        for (let ms = 16; ms <= 4000; ms += 16) {
          t5 += 16; cr5.step(t5, { state: 'work', phase: 'tool', tasks: 2, subagents: 1 });
          maxAbsWork3Sh = Math.max(maxAbsWork3Sh, Math.abs(r5v('ParamArmRShoulder')), Math.abs(r5v('ParamArmLShoulder')));
          maxKeypad = Math.max(maxKeypad, r5v('ParamPropKeypad'));
        }
        assert.ok(maxAbsWork3Sh <= 35.1, `R5 st_work3 双臂内收快打 |shoulder|<=35°，实得 ${maxAbsWork3Sh.toFixed(1)}°`);
        assert.ok(maxKeypad > 0.5, `R5 st_work3 展示手持键盘道具（ParamPropKeypad=${maxKeypad.toFixed(2)}）`);
        // doze：抬起刘海露眼（ParamBangLift > 0.4）
        let maxBang = 0;
        for (let k = 0; k < 40; k++) { t5 += 16; cr5.step(t5, { state: 'doze' }); maxBang = Math.max(maxBang, r5v('ParamBangLift')); }
        assert.ok(maxBang > 0.4, `R5 doze 抬起刘海保证闭眼清晰可读（ParamBangLift=${maxBang.toFixed(2)}）`);
        // R5 错峰隐私 ParamPrivacyStage（0->3 避开 0.50 与 1.05 切缝带）+ pet-desk.js 340ms 平滑隐私幕布
        const dr5 = new DeskMod.DeskState();
        for (let k = 0; k < 70; k++) { t5 += 16; cr5.step(t5, { state: 'idle', desk: dr5 }); }
        dr5.setPassword(true, t5);
        dr5.step(t5 + 16, false);
        assert.ok(dr5.coverT > 0 && dr5.coverT < 0.08, `R5 隐私幕布首帧平滑缓入（coverT=${dr5.coverT.toFixed(3)}）`);
        let maxPrivR5 = 0;
        for (let ms = 16; ms <= 1200; ms += 16) {
          t5 += 16; dr5.step(t5, false); cr5.step(t5, { state: 'idle', desk: dr5 });
          const ps = r5v('ParamPrivacyStage');
          assert.ok(Math.abs(ps - 0.50) >= 0.0149 && Math.abs(ps - 1.05) >= 0.0149, `R5 ParamPrivacyStage=${ps.toFixed(4)} 严格避开 0.50/1.05 切缝带`);
          maxPrivR5 = Math.max(maxPrivR5, ps);
        }
        assert.ok(maxPrivR5 >= 2.95 && dr5.coverT === 1, `R5 隐私态平滑到位（stage=${maxPrivR5.toFixed(2)}, coverT=${dr5.coverT}）`);
        dr5.setPassword(false, t5 + 16);
        // R5 拎起 ParamDragStage 0..6：464ms 升至 3.0，保持 ParamDragBridgeRot=0 / ParamTorsoCrouch=0 / 零果冻缩放
        t5 += 100;
        let maxR5DragScaleDev = 0;
        for (let ms = 16; ms <= 480; ms += 16) {
          t5 += 16; cr5.step(t5, { state: 'idle', action: 'drag', actionSerial: 95, dragAt: { x: 100, y: 0 } });
          assert.equal(r5v('ParamDragBridgeRot'), 0, 'R5 拎起保持 ParamDragBridgeRot=0');
          assert.equal(r5v('ParamTorsoCrouch'), 0, 'R5 拎起保持 ParamTorsoCrouch=0');
          maxR5DragScaleDev = Math.max(maxR5DragScaleDev, Math.abs(cr5.actSx - 1), Math.abs(cr5.actSy - 1));
        }
        assert.ok(Math.abs(r5v('ParamDragStage') - 3) < 0.02, `R5 拎起 480ms 内稳定到达 ParamDragStage=3，实得 ${r5v('ParamDragStage').toFixed(3)}`);
        assert.ok(maxR5DragScaleDev < 1e-4, `R5 拎起零果冻缩放（maxDev=${maxR5DragScaleDev}）`);
        for (let ms = 16; ms <= 900; ms += 16) {
          t5 += 16; cr5.step(t5, { state: 'idle', action: 'land', actionSerial: 96 });
          assert.equal(r5v('ParamTorsoCrouch'), 0, 'R5 落地保持 ParamTorsoCrouch=0');
        }
        assert.ok(r5v('ParamDragStage') < 0.05 || r5v('ParamDragStage') > 5.95, `R5 落地后归位站姿（stage=${r5v('ParamDragStage').toFixed(2)}）`);
        // R5 睡眠 ParamSleepStage 0..4 + 非对称起身 ParamSleepRise
        let seenRise = false;
        for (let k = 0; k < 70; k++) {
          t5 += 16; cr5.step(t5, { state: 'sleep' });
          assert.equal(r5v('ParamSleepBridgeRot'), 0, 'R5 入睡保持 ParamSleepBridgeRot=0');
        }
        assert.ok(r5v('ParamSleepStage') >= 3.95, `R5 入睡到达 ParamSleepStage=4，实得 ${r5v('ParamSleepStage').toFixed(2)}`);
        for (let k = 0; k < 70; k++) {
          t5 += 16; cr5.step(t5, { state: 'idle' });
          if (r5v('ParamSleepRise') > 0.5) seenRise = true;
        }
        assert.equal(seenRise, true, 'R5 醒来启用非对称起身通道 ParamSleepRise=1');
        assert.ok(r5v('ParamSleepStage') < 0.05, `R5 醒来后归位站姿（stage=${r5v('ParamSleepStage').toFixed(2)}）`);
        assert.equal(cr5._isR5ArmFixRig(), false, '纯 S2 关节臂模型不触发 Arm-Fix 路径');

        // 4o) v4.5 R5 Arm-Fix: 粗壮手绘定格库（_isR5ArmFixRig / ParamArmPose / ParamArmMorph / st_work3 背光键盘 + reach_l/r + PhysicsRig.applyOutputs 冻结重放）
        {
          const AF_EXTRA = [
            ...R5_EXTRA,
            ['ParamArmPose', 0, 38, 0], ['ParamArmMorph', -1, 1, 0],
            ['ParamIdleEntryId', 0, 16, 0], ['ParamIdleEntryT', 0, 1, 0],
            ['ParamHairFront', -30, 30, 0],
          ];
          const afPhys = {
            PhysicsSettings: [{
              Id: 'AfHair',
              Input: [{ Source: { Id: 'ParamAngleX' }, Weight: 80, Type: 'X', Reflect: false }],
              Output: [{ Destination: { Id: 'ParamHairFront' }, VertexIndex: 1, Scale: 12, Weight: 100, Type: 'Angle', Reflect: false }],
              Vertices: [
                { Position: { X: 0, Y: 0 }, Mobility: 1, Delay: 1, Acceleration: 1, Radius: 0 },
                { Position: { X: 0, Y: 10 }, Mobility: 0.9, Delay: 0.9, Acceleration: 1.2, Radius: 10 },
              ],
              Normalization: { Position: { Minimum: -10, Default: 0, Maximum: 10 }, Angle: { Minimum: -10, Default: 0, Maximum: 10 } },
            }],
          };
          const maf = makeModel(true, 16, AF_EXTRA);
          const caf = new L2D.Live2dController(maf, {
            config: {
              model: '', mode: 'full', eyeBlink: false, deskScale: 1.38, deskOffsetY: 80,
              hang: { gripX: 143.9, gripY: 39.5, scale: 1.0, topY: 39.5 },
            },
            physics: afPhys,
          });
          const afv = (id) => maf.vals[maf.idx(id)];
          assert.equal(caf._isR5ArmFixRig(), true, '含 ParamArmPose/ArmMorph/IdleEntryId/IdleEntryT 时识别为 Arm-Fix 模型');
          let taf = 60000;
          const seenWork3Poses = new Set();
          let maxAfKeypad = 0;
          for (let ms = 16; ms <= 3600; ms += 16) {
            taf += 16; caf.step(taf, { state: 'work', phase: 'tool', tasks: 2, subagents: 1 });
            if (Math.abs(afv('ParamArmMorph')) < 1e-3) seenWork3Poses.add(Math.round(afv('ParamArmPose')));
            maxAfKeypad = Math.max(maxAfKeypad, afv('ParamPropKeypad'));
          }
          assert.ok(seenWork3Poses.size >= 2, `Arm-Fix st_work3 覆盖多组手绘定格（键盘 + reach_l/r），实得 ${[...seenWork3Poses]}`);
          assert.ok(maxAfKeypad > 0.5, `Arm-Fix st_work3 启用背光键盘 ParamPropKeypad=${maxAfKeypad.toFixed(2)}`);
          // reducedMotion：直接落到目标手绘定格且 ParamArmMorph===0、零漂移
          const seenRmPoses = new Set();
          for (const [act, serial] of [['wave', 101], ['poke', 102], ['startle', 103], ['celebrate', 104], ['dizzy', 105]]) {
            taf += 32; caf.step(taf, { state: 'idle', action: act, actionSerial: serial, reducedMotion: true });
            const p0 = afv('ParamArmPose');
            assert.ok(p0 > 0, `Arm-Fix reducedMotion ${act} 命中独立定格 pose=${p0}`);
            assert.equal(afv('ParamArmMorph'), 0, `Arm-Fix reducedMotion ${act} 严格保持 ParamArmMorph=0`);
            seenRmPoses.add(p0);
            const snapAf = Array.from(maf.vals);
            taf += 32; caf.step(taf, { state: 'idle', action: act, actionSerial: serial, reducedMotion: true });
            assert.deepEqual(Array.from(maf.vals), snapAf, `Arm-Fix reducedMotion ${act} 零漂移`);
          }
          assert.equal(seenRmPoses.size, 5, '5 个重点动作各有独立手绘定格编码');
          // PhysicsRig.applyOutputs：切层冻结帧保持上一帧发丝输出不归零、不跳变
          for (let k = 0; k < 15; k++) { taf += 16; caf.step(taf, { state: 'idle', look: { x: 2, y: 0 } }); }
          const hairBefore = afv('ParamHairFront');
          assert.ok(Math.abs(hairBefore) > 0.1, `前提：物理摆动非零（${hairBefore.toFixed(3)}）`);
          maf.vals[maf.idx('ParamHairFront')] = 0;
          caf.physicsRig.applyOutputs(maf.parameters);
          const hairAfter = afv('ParamHairFront');
          assert.ok(Math.abs(hairAfter - hairBefore) < 1e-4, `applyOutputs 冻结重放保持发丝输出不归零（before=${hairBefore.toFixed(4)}, after=${hairAfter.toFixed(4)}）`);
        }
      }

      // 4p) v4.5 Fix7: 3D 站姿零反相揉捏、empty/lookaround/celebrate/restock 0px 钉地、yawn 独立无 doze Z、
      //     专属 0° 贴边活头探头（默认 A 抓边 + 偶发 B 挥手 + 活头追踪 + 零 31px 滑动）、四边隐藏 groundParts、1.00x 拎起缩放、Fix6 向下兼容
      {
        const FIX7_EXTRA = [
          ...PRONE_PARAMS,
          ['ParamRestockVfx', 0, 1, 0],
          ['ParamEarPhysL', -1, 1, 0], ['ParamEarPhysR', -1, 1, 0], ['ParamEarBounce', -1, 1, 0],
          ['ParamStrPhysL', -1, 1, 0], ['ParamStrPhysR', -1, 1, 0], ['ParamZipPhys', -1, 1, 0],
        ];
        const mf7 = makeModel(true, 20, FIX7_EXTRA);
        mf7.drawables = {
          count: 3,
          ids: ['ArtMeshLayer0', 'ArtMeshLayer6', 'ArtMeshLayer101'],
          opacities: new Float32Array([1, 1, 1]),
        };
        const cf7 = new L2D.Live2dController(mf7, {
          config: {
            model: '', mode: 'full', eyeBlink: false, deskScale: 1.38, deskOffsetY: 80,
            groundParts: ['ArtMeshLayer101', 'ArtMeshLayer6'],
            hang: { gripY: 34.5, scale: 1.0, topY: 32.0 },
            expressions: {
              celebrate: 'Smile', restock: 'Smile', wave: 'Smile',
              drag: 'Surprised', dragHold: 'Resigned', yawn: 'Sleepy', doze: 'Sleepy',
            },
          },
          expressions: {
            Smile: {
              FadeInTime: 0.2, FadeOutTime: 0.2,
              Parameters: [
                { Id: 'ParamEyeLOpen', Value: 0.75, Blend: 'Multiply' },
                { Id: 'ParamEyeROpen', Value: 0.75, Blend: 'Multiply' },
              ],
            },
            Surprised: { FadeInTime: 0.1, FadeOutTime: 0.1, Parameters: [{ Id: 'ParamEyeLOpen', Value: 1, Blend: 'Overwrite' }] },
            Resigned: { FadeInTime: 0.1, FadeOutTime: 0.1, Parameters: [{ Id: 'ParamEyeLOpen', Value: 0.5, Blend: 'Multiply' }] },
            Sleepy: { FadeInTime: 0.1, FadeOutTime: 0.1, Parameters: [{ Id: 'ParamEyeLOpen', Value: 0.4, Blend: 'Multiply' }] },
          },
        });
        const f7v = (id) => mf7.vals[mf7.idx(id)];

        // 检测隔离：Fix7 开启专属能力，Fix6 (poseMax=12 无 ParamRestockVfx) 保持关闭并向下兼容
        assert.equal(cf7._isFix7Rig(), true, 'Fix7 含 ParamRestockVfx 且 ParamActPose 上限 >= 20 正确识别');
        assert.equal(cf7.supportsBespokeEdgePeek(), true, 'Fix7 开启专属 0° 贴边探头');
        assert.equal(cf7.supportsNativePeek(), true, 'Fix7 同时兼容原生双侧探头标志');
        const ep = cf7.edgePeekLayout();
        assert.ok(ep && ep.bespoke === true && ep.tiltDeg === 0, 'Fix7 edgePeekLayout 声明 0° 垂直贴边');
        assert.ok(Math.abs(ep.leftContactFrac - 85 / 288) < 1e-6 && Math.abs(ep.rightContactFrac - 203 / 288) < 1e-6, 'Fix7 左右抓边接触线与画布 X=340/812 一致');
        assert.equal(c12._isFix7Rig(), false, 'Fix6 模型不误判为 Fix7');
        assert.equal(c12.supportsBespokeEdgePeek(), false, 'Fix6 模型保持旧贴边兼容路径');
        assert.equal(c12.edgePeekLayout(), null, 'Fix6 edgePeekLayout 返回 null');

        // 1) wake：零反相 bx/bz 揉捏（全程 bx * bz >= 0，|bx|<=1.5, |bz|<=1.5），双靴 0px 漂移
        let tf7 = 70000;
        let wakeMaxBx = 0, wakeMaxBz = 0, wakeMaxShift = 0;
        for (let ms = 0; ms <= 1400; ms += 16) {
          tf7 += 16;
          cf7.step(tf7, { state: 'idle', action: 'wake', actionSerial: 201 });
          const bx = f7v('ParamBodyAngleX'), bz = f7v('ParamBodyAngleZ');
          assert.ok(bx * bz >= -1e-4, `wake t=${ms}ms 禁止 bx/bz 反相揉捏（bx=${bx.toFixed(3)}, bz=${bz.toFixed(3)}）`);
          wakeMaxBx = Math.max(wakeMaxBx, Math.abs(bx));
          wakeMaxBz = Math.max(wakeMaxBz, Math.abs(bz));
          wakeMaxShift = Math.max(wakeMaxShift, Math.abs(cf7.actTx), Math.abs(cf7.actTy), Math.abs(cf7.actRad), Math.abs(cf7.actSx - 1), Math.abs(cf7.actSy - 1));
        }
        assert.ok(wakeMaxBx <= 1.55 && wakeMaxBz <= 1.55, `wake 躯干收敛无过度错切（maxBx=${wakeMaxBx.toFixed(2)}, maxBz=${wakeMaxBz.toFixed(2)}）`);
        assert.ok(wakeMaxShift < 1e-6, `wake 靴子零漂移（maxShift=${wakeMaxShift}）`);

        // 2) empty & lookaround：修复 Fix5 遗留靴漂，全程 actTx=actTy=actRad=0 且 actSx=actSy=1
        for (const [label, opts, durMs] of [
          ['empty', { state: 'idle', mood: 'empty' }, 2200],
          ['lookaround', { state: 'idle', action: 'lookaround', actionSerial: 202 }, 3200],
        ]) {
          let maxShift = 0, maxBody = 0;
          for (let ms = 0; ms <= durMs; ms += 16) {
            tf7 += 16;
            cf7.step(tf7, opts);
            maxShift = Math.max(maxShift, Math.abs(cf7.actTx), Math.abs(cf7.actTy), Math.abs(cf7.actRad), Math.abs(cf7.actSx - 1), Math.abs(cf7.actSy - 1));
            maxBody = Math.max(maxBody, Math.abs(f7v('ParamBodyAngleX')), Math.abs(f7v('ParamBodyAngleY')), Math.abs(f7v('ParamBodyAngleZ')));
          }
          assert.ok(maxShift < 1e-6, `Fix7 ${label} 双靴 0px 漂移（maxShift=${maxShift}）`);
          assert.ok(maxBody > 2.0, `Fix7 ${label} 由上半身骨骼表达动态（maxBody=${maxBody.toFixed(2)}）`);
        }

        // 3) yawn：Fix7 使用独立 ParamActPose=14（绝不回退 doze=10 冒 Z 字）；Fix6 保持回退 10 兼容
        tf7 += 100;
        cf7.step(tf7, { state: 'idle', action: 'yawn', actionSerial: 203 });
        assert.equal(f7v('ParamActPose'), 14, 'Fix7 yawn 命中独立 pose=14（无 vfx_doze_z）');
        assert.equal(cf7.actTy, 0, 'Fix7 yawn 靴子零漂移');
        c12.step(9000, { state: 'idle', action: 'yawn', actionSerial: 203 });
        assert.equal(m12.vals[m12.idx('ParamActPose')], 10, 'Fix6 (max=12) yawn 向下兼容回退 doze=10');

        // 4) celebrate：冷静 3 拍（Beat 1 背手拿取 17 -> Beat 2 举对勾牌 8 睁眼渐暖为纯黑 Smile 闭眼 -> Beat 3 冷静收回 17），全程 0px 靴漂、零跳跃
        tf7 += 100;
        const celStart = tf7;
        let celSeenBeat1 = false, celSeenOpenHold = false, celSeenSmileClosed = false, celSeenBeat3 = false, celMaxShift = 0;
        for (let ms = 0; ms <= 3550; ms += 16) {
          tf7 = celStart + ms;
          cf7.step(tf7, { state: 'idle', action: 'celebrate', actionSerial: 204 });
          const pose = f7v('ParamActPose'), eyeL = f7v('ParamEyeLOpen');
          if (ms >= 80 && ms <= 400 && pose === 17 && eyeL > 0.95) celSeenBeat1 = true;
          if (ms >= 550 && ms <= 850 && pose === 8 && eyeL > 0.7) celSeenOpenHold = true;
          if (ms >= 1300 && ms <= 2600 && pose === 8 && eyeL === 0 && cf7.activeExprKey === 'Smile') celSeenSmileClosed = true;
          if (ms >= 3150 && ms <= 3500 && pose === 17 && eyeL > 0.95) celSeenBeat3 = true;
          celMaxShift = Math.max(celMaxShift, Math.abs(cf7.actTx), Math.abs(cf7.actTy), Math.abs(cf7.actRad), Math.abs(cf7.actSx - 1), Math.abs(cf7.actSy - 1));
        }
        assert.equal(celSeenBeat1, true, 'Fix7 celebrate Beat 1 冷静背手拿取（pose=17 睁眼）');
        assert.equal(celSeenOpenHold, true, 'Fix7 celebrate Beat 2 初举对勾牌保持亮睁眼（pose=8）');
        assert.equal(celSeenSmileClosed, true, 'Fix7 celebrate Beat 2 暖入纯黑 Smile 闭眼（pose=8, eyeL=0）');
        assert.equal(celSeenBeat3, true, 'Fix7 celebrate Beat 3 冷静收回对勾牌（pose=17 睁眼）');
        assert.ok(celMaxShift < 1e-6, `Fix7 celebrate 全程 0px 靴漂、无跳跃（maxShift=${celMaxShift}）`);
        tf7 += 32;
        cf7.step(tf7, { state: 'idle', action: 'celebrate', actionSerial: 205, reducedMotion: true });
        assert.equal(f7v('ParamActPose'), 8, 'Fix7 celebrate reducedMotion 定格举牌 Beat 2');
        assert.equal(f7v('ParamEyeLOpen'), 0, 'Fix7 celebrate reducedMotion 定格纯黑 Smile 闭眼');
        assert.equal(cf7.actTy, 0, 'Fix7 celebrate reducedMotion 零垂漂');

        // 5) restock：冷静 3 拍医疗包治愈（Beat 1 背手 18 -> Beat 2 贴胸 13 + 持续上升绿十字 ParamRestockVfx + 睁眼暖入 Smile 闭眼 -> Beat 3 收回 18），0px 靴漂
        tf7 += 100;
        const rstStart = tf7;
        let rstSeenBeat1 = false, rstSeenOpenHeal = false, rstSeenSmileHeal = false, rstSeenBeat3 = false;
        let rstMaxVfx = 0, rstMaxShift = 0;
        const rstCycles = new Set();
        for (let ms = 0; ms <= 3950; ms += 16) {
          tf7 = rstStart + ms;
          cf7.step(tf7, { state: 'idle', action: 'restock', actionSerial: 206 });
          const pose = f7v('ParamActPose'), vfx = f7v('ParamRestockVfx'), eyeL = f7v('ParamEyeLOpen');
          rstMaxVfx = Math.max(rstMaxVfx, vfx);
          if (ms >= 80 && ms <= 440 && pose === 18 && vfx === 0 && eyeL > 0.95) rstSeenBeat1 = true;
          if (ms >= 650 && ms <= 1150 && pose === 13 && vfx > 0.3 && eyeL > 0.7) rstSeenOpenHeal = true;
          if (ms >= 1600 && ms <= 2900 && pose === 13 && vfx > 0.9 && eyeL === 0 && cf7.activeExprKey === 'Smile') {
            rstSeenSmileHeal = true;
            rstCycles.add(Math.floor(f7v('ParamActCycle') * 10));
          }
          if (ms >= 3480 && ms <= 3900 && pose === 18 && vfx === 0 && eyeL > 0.95) rstSeenBeat3 = true;
          rstMaxShift = Math.max(rstMaxShift, Math.abs(cf7.actTx), Math.abs(cf7.actTy), Math.abs(cf7.actRad), Math.abs(cf7.actSx - 1), Math.abs(cf7.actSy - 1));
        }
        assert.equal(rstSeenBeat1, true, 'Fix7 restock Beat 1 冷静背手拿医疗包（pose=18, vfx=0）');
        assert.equal(rstSeenOpenHeal, true, 'Fix7 restock Beat 2 初按胸口睁眼启动治愈 VFX（pose=13）');
        assert.equal(rstSeenSmileHeal, true, 'Fix7 restock Beat 2 暖入纯黑 Smile 闭眼持续治愈（pose=13, vfx>0.9, eyeL=0）');
        assert.ok(rstCycles.size >= 5, `Fix7 restock Beat 2 ParamActCycle 持续推进上升绿十字动画（buckets=${rstCycles.size}）`);
        assert.equal(rstSeenBeat3, true, 'Fix7 restock Beat 3 冷静收回医疗包（pose=18, vfx=0）');
        assert.ok(rstMaxShift < 1e-6, `Fix7 restock 全程 0px 靴漂（maxShift=${rstMaxShift}）`);
        tf7 += 32;
        cf7.step(tf7, { state: 'idle', action: 'restock', actionSerial: 207, reducedMotion: true });
        assert.equal(f7v('ParamActPose'), 13, 'Fix7 restock reducedMotion 定格治愈 Beat 2');
        assert.equal(f7v('ParamRestockVfx'), 1, 'Fix7 restock reducedMotion 保持治愈光晕与绿十字可见');
        assert.equal(f7v('ParamEyeLOpen'), 0, 'Fix7 restock reducedMotion 定格 Smile 闭眼');

        // 6) 专属贴边活头探头：四边隐藏 groundParts、零 31px shader 滑动、默认选项 A (11/12) + 偶发选项 B 挥手 (19/20) + 活头鼠标追踪
        for (const ed of ['left', 'right', 'top', 'bottom']) {
          tf7 += 32;
          cf7.step(tf7, { state: 'idle', miniEdge: ed, peeking: false });
          assert.equal(cf7.shouldHideGroundParts(), true, `贴边 ${ed} 时强制隐藏 groundParts（fb_shadow）`);
        }
        tf7 += 32;
        cf7.step(tf7, { state: 'idle', miniEdge: '' });
        assert.equal(cf7.shouldHideGroundParts(), false, '离边居中时恢复 groundParts 显示');

        // 左贴边：初始默认选项 A (11)，零 shader 滑动
        tf7 += 100;
        cf7.step(tf7, { state: 'idle', miniEdge: 'left', peeking: false });
        assert.equal(f7v('ParamActPose'), 11, 'Fix7 左贴边半藏默认选项 A 抓边（pose=11）');
        assert.equal(cf7.peekVariantActive, 'A', 'Fix7 左贴边默认 peekVariantActive=A');
        assert.ok(Math.abs(cf7.actTx) < 1e-6 && Math.abs(cf7.actTy) < 1e-6 && Math.abs(cf7.actRad) < 1e-6, 'Fix7 贴边零 31px shader 滑动');
        // 悬停 tuck -> peek 触发偶发选项 B 挥手彩蛋（pose=19），2.2s 后自动回落选项 A（pose=11）
        tf7 += 32;
        cf7.step(tf7, { state: 'idle', miniEdge: 'left', peeking: true });
        assert.equal(f7v('ParamActPose'), 19, 'Fix7 左贴边悬停问候偶发切入选项 B 挥手（pose=19）');
        assert.equal(cf7.peekVariantActive, 'B', 'Fix7 左贴边偶发挥手标记 peekVariantActive=B');
        assert.ok(Math.abs(cf7.actTx) < 1e-6 && Math.abs(cf7.actRad) < 1e-6, 'Fix7 左贴边挥手仍保持零 shader 滑动');
        for (let ms = 0; ms < 2400; ms += 32) {
          tf7 += 32;
          cf7.step(tf7, { state: 'idle', miniEdge: 'left', peeking: true });
        }
        assert.equal(f7v('ParamActPose'), 11, 'Fix7 左贴边 2.2s 挥手彩蛋结束后平稳回落默认选项 A（pose=11）');
        assert.equal(cf7.peekVariantActive, 'A');
        // 显式指定 peekVariant='B' / 'A' 覆盖（预览页与 QA 按需检验）+ 右贴边独立编码 12/20 + 活头鼠标追踪生效
        tf7 += 32;
        cf7.step(tf7, { state: 'idle', miniEdge: 'right', peeking: true, peekVariant: 'A', look: { x: 1.8, y: 1.0 } });
        assert.equal(f7v('ParamActPose'), 12, 'Fix7 右贴边选项 A 使用独立不镜像 pose=12');
        const axLookPos = f7v('ParamAngleX'), exLookPos = f7v('ParamEyeBallX');
        for (let k = 0; k < 25; k++) {
          tf7 += 16;
          cf7.step(tf7, { state: 'idle', miniEdge: 'right', peeking: true, peekVariant: 'B', look: { x: -1.8, y: -1.0 } });
        }
        assert.equal(f7v('ParamActPose'), 20, 'Fix7 右贴边选项 B 使用独立不镜像挥手 pose=20');
        assert.ok(f7v('ParamAngleX') < axLookPos - 10 && f7v('ParamEyeBallX') < exLookPos - 0.5, `Fix7 贴边探头保留活头实时鼠标追踪（ax ${axLookPos.toFixed(1)}->${f7v('ParamAngleX').toFixed(1)}）`);
        assert.ok(f7v('ParamEyeLOpen') > 0.5, `Fix7 贴边探头保持活眼睁开与自动眨眼（eyeL=${f7v('ParamEyeLOpen').toFixed(2)}）`);
        assert.ok(Math.abs(cf7.actTx) < 1e-6 && Math.abs(cf7.actTy) < 1e-6 && Math.abs(cf7.actRad) < 1e-6, 'Fix7 右贴边零 shader 滑动');

        // 7) 1.00x 统一缩放拎起（hang.scale=1.0）：入场无剧烈上窜裁顶，稳态严格 1.00x
        tf7 += 100;
        cf7.step(tf7, { state: 'idle', action: 'drag', actionSerial: 208, dragAt: { x: 0, y: 0 } });
        let minDragTy = 1e9, maxDragSy = 0;
        for (let ms = 16; ms <= 320; ms += 16) {
          tf7 += 16;
          cf7.step(tf7, { state: 'idle', action: 'drag', actionSerial: 208, dragAt: { x: 0, y: 0 } });
          minDragTy = Math.min(minDragTy, cf7.actTy);
          maxDragSy = Math.max(maxDragSy, cf7.actSy);
        }
        assert.ok(minDragTy > -8.0 && maxDragSy <= 1.06, `Fix7 1.00x 拎起入场顶边安全不裁顶（minTy=${minDragTy.toFixed(2)}, maxSy=${maxDragSy.toFixed(3)}）`);
        assert.ok(Math.abs(cf7.actSx - 1.0) < 1e-4 && Math.abs(cf7.actSy - 1.0) < 1e-4, `Fix7 拎起稳态严格保持 1.00x 缩放（sx=${cf7.actSx}, sy=${cf7.actSy}）`);
        assert.ok(Math.abs(cf7.actTy - (32.0 - 34.5)) < 1e-4, `Fix7 拎起稳态精准对齐 topY-gripY（ty=${cf7.actTy.toFixed(3)}）`);
        assert.equal(f7v('ParamDragMode'), 1, 'Fix7 拎起激活横趴头位 ParamDragMode=1');

        // 8) renderer/desk-pet.js 专属 0° 贴边源码契约检查
        const deskPetSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'desk-pet.js'), 'utf8');
        assert.ok(deskPetSrc.includes('usesBespokeLive2dEdgePeek') && deskPetSrc.includes('edgePeekLayout'), 'desk-pet.js 接入专属 0° 贴边活头布局');
      }

      // 4q) v4.5 Fix8: celebrate & restock 流畅 7 拍过渡（17->21->22->8->22->21->17 与 18->23->24->13->24->23->18）、
      //     全程 0px 靴漂、VFX 无 1 帧突现，且 Fix7 (max=20) 自动保持 3 拍向下兼容
      {
        assert.deepEqual(
          [L2D.ACT_POSE.celebrateMid1, L2D.ACT_POSE.celebrateMid2, L2D.ACT_POSE.restockMid1, L2D.ACT_POSE.restockMid2],
          [21, 22, 23, 24],
          'Fix8 过渡衔接帧编码 21..24 完整定义',
        );
        const FIX8_EXTRA = [
          ...PRONE_PARAMS,
          ['ParamRestockVfx', 0, 1, 0],
          ['ParamEarPhysL', -1, 1, 0], ['ParamEarPhysR', -1, 1, 0], ['ParamEarBounce', -1, 1, 0],
          ['ParamStrPhysL', -1, 1, 0], ['ParamStrPhysR', -1, 1, 0], ['ParamZipPhys', -1, 1, 0],
        ];
        const mf8 = makeModel(true, 24, FIX8_EXTRA);
        const cf8 = new L2D.Live2dController(mf8, {
          config: {
            model: '', mode: 'full', eyeBlink: false, deskScale: 1.38, deskOffsetY: 80,
            hang: { gripY: 34.5, scale: 1.0, topY: 32.0 },
            expressions: { celebrate: 'Smile', restock: 'Smile', wave: 'Smile' },
          },
          expressions: {
            Smile: {
              FadeInTime: 0.2, FadeOutTime: 0.2,
              Parameters: [
                { Id: 'ParamEyeLOpen', Value: 0.75, Blend: 'Multiply' },
                { Id: 'ParamEyeROpen', Value: 0.75, Blend: 'Multiply' },
              ],
            },
          },
        });
        const f8v = (id) => mf8.vals[mf8.idx(id)];
        assert.equal(cf8._isFix7Rig(), true, 'Fix8 兼容 _isFix7Rig');
        assert.equal(cf8._hasFix8MidPoses(), true, 'Fix8 (max=24) 开启 7 拍过渡检测');

        // 1) Fix8 celebrate 7 拍往返序列：17 -> 21 -> 22 -> 8 -> 22 -> 21 -> 17
        let tf8 = 90000;
        const celSeq = [];
        let cel8MaxShift = 0, cel8SeenSmile = false;
        for (let ms = 0; ms <= 3550; ms += 16) {
          cf8.step(tf8 + ms, { state: 'idle', action: 'celebrate', actionSerial: 301 });
          const p = f8v('ParamActPose');
          if (!celSeq.length || celSeq[celSeq.length - 1] !== p) celSeq.push(p);
          if (ms >= 1300 && ms <= 2450 && p === 8 && f8v('ParamEyeLOpen') === 0 && cf8.activeExprKey === 'Smile') cel8SeenSmile = true;
          cel8MaxShift = Math.max(cel8MaxShift, Math.abs(cf8.actTx), Math.abs(cf8.actTy), Math.abs(cf8.actRad), Math.abs(cf8.actSx - 1), Math.abs(cf8.actSy - 1));
        }
        assert.deepEqual(celSeq, [17, 21, 22, 8, 22, 21, 17], `Fix8 celebrate 严格走完 7 拍往返序列（got ${JSON.stringify(celSeq)}）`);
        assert.equal(cel8SeenSmile, true, 'Fix8 celebrate 举牌稳态保持纯黑 Smile 闭眼');
        assert.ok(cel8MaxShift < 1e-6, `Fix8 celebrate 7 拍全程 0px 靴漂（maxShift=${cel8MaxShift}）`);
        cf8.step(tf8 + 3700, { state: 'idle', action: 'celebrate', actionSerial: 302, reducedMotion: true });
        assert.equal(f8v('ParamActPose'), 8, 'Fix8 celebrate reducedMotion 定格举牌 pose=8');

        // 2) Fix8 restock 7 拍往返序列：18 -> 23 -> 24 -> 13 -> 24 -> 23 -> 18，且 VFX 仅在 pose=13 从 0 平滑起落
        tf8 += 4000;
        const rstSeq = [];
        let rst8MaxShift = 0, rst8SeenSmile = false, rst8MaxVfx = 0, rst8MidVfxLeak = 0;
        for (let ms = 0; ms <= 3950; ms += 16) {
          cf8.step(tf8 + ms, { state: 'idle', action: 'restock', actionSerial: 303 });
          const p = f8v('ParamActPose'), vfx = f8v('ParamRestockVfx');
          if (!rstSeq.length || rstSeq[rstSeq.length - 1] !== p) rstSeq.push(p);
          if (p !== 13) rst8MidVfxLeak = Math.max(rst8MidVfxLeak, vfx);
          rst8MaxVfx = Math.max(rst8MaxVfx, vfx);
          if (ms >= 1500 && ms <= 2750 && p === 13 && vfx > 0.9 && f8v('ParamEyeLOpen') === 0 && cf8.activeExprKey === 'Smile') rst8SeenSmile = true;
          rst8MaxShift = Math.max(rst8MaxShift, Math.abs(cf8.actTx), Math.abs(cf8.actTy), Math.abs(cf8.actRad), Math.abs(cf8.actSx - 1), Math.abs(cf8.actSy - 1));
        }
        assert.deepEqual(rstSeq, [18, 23, 24, 13, 24, 23, 18], `Fix8 restock 严格走完 7 拍往返序列（got ${JSON.stringify(rstSeq)}）`);
        assert.equal(rst8SeenSmile, true, 'Fix8 restock 贴胸治愈保持纯黑 Smile 闭眼与满幅绿十字 VFX');
        assert.ok(rst8MaxVfx > 0.99 && rst8MidVfxLeak === 0, `Fix8 restock VFX 仅在 pose=13 平滑起落（max=${rst8MaxVfx.toFixed(3)}, leak=${rst8MidVfxLeak}）`);
        assert.ok(rst8MaxShift < 1e-6, `Fix8 restock 7 拍全程 0px 靴漂（maxShift=${rst8MaxShift}）`);
        cf8.step(tf8 + 4100, { state: 'idle', action: 'restock', actionSerial: 304, reducedMotion: true });
        assert.equal(f8v('ParamActPose'), 13, 'Fix8 restock reducedMotion 定格贴胸 pose=13');
        assert.equal(f8v('ParamRestockVfx'), 1, 'Fix8 restock reducedMotion 保持绿十字 VFX 可见');
      }

      // 4r) v4.5 Fix9: 真 60 FPS 骨骼关节链 celebrate (ParamCelAnim 0..2.1) & 单手先取药包 restock (ParamRstAnim 0..2.0)、
      //     门框探头布局 FIX9_PEEK_LAYOUT (120/288, 168/288)、全程 0px 靴漂，且 Fix7/Fix8 保持 100% 向下兼容
      {
        const FIX9_EXTRA = [
          ...PRONE_PARAMS,
          ['ParamRestockVfx', 0, 1, 0],
          ['ParamCelAnim', 0, 2.1, 0],
          ['ParamRstAnim', 0, 2.0, 0],
          ['ParamCelSignPhys', -1, 1, 0], ['ParamRstMedPhys', -1, 1, 0],
          ['ParamEarPhysL', -1, 1, 0], ['ParamEarPhysR', -1, 1, 0], ['ParamEarBounce', -1, 1, 0],
          ['ParamStrPhysL', -1, 1, 0], ['ParamStrPhysR', -1, 1, 0], ['ParamZipPhys', -1, 1, 0],
        ];
        const mf9 = makeModel(true, 20, FIX9_EXTRA);
        const cf9 = new L2D.Live2dController(mf9, {
          config: {
            model: '', mode: 'full', eyeBlink: false, physics: true, deskScale: 1.38, deskOffsetY: 80,
            hang: { gripY: 34.5, scale: 1.0, topY: 32.0 },
            expressions: { celebrate: 'Smile', restock: 'Smile', wave: 'Smile' },
          },
          physics: {
            Meta: { Fps: 60, EffectiveForces: { Gravity: { X: 0, Y: -1 }, Wind: { X: 0, Y: 0 } } },
            PhysicsSettings: [
              {
                Id: 'PhysicsCelSign',
                Input: [{ Source: { Id: 'ParamCelAnim' }, Weight: 54, Type: 'X', Reflect: true }],
                Output: [{ Destination: { Id: 'ParamCelSignPhys' }, VertexIndex: 2, Scale: 1.25, Weight: 100, Type: 'Angle', Reflect: false }],
                Vertices: [
                  { Position: { X: 0, Y: 0 }, Mobility: 1, Delay: 1, Acceleration: 1, Radius: 0 },
                  { Position: { X: 0, Y: 2.8 }, Mobility: 0.88, Delay: 0.72, Acceleration: 1.55, Radius: 2.8 },
                  { Position: { X: 0, Y: 5.8 }, Mobility: 0.86, Delay: 0.82, Acceleration: 1.60, Radius: 3.0 },
                ],
                Normalization: { Position: { Minimum: -10, Default: 0, Maximum: 10 }, Angle: { Minimum: -30, Default: 0, Maximum: 30 } },
              },
              {
                Id: 'PhysicsRstMedkit',
                Input: [{ Source: { Id: 'ParamRstAnim' }, Weight: 48, Type: 'X', Reflect: true }],
                Output: [{ Destination: { Id: 'ParamRstMedPhys' }, VertexIndex: 2, Scale: 1.12, Weight: 100, Type: 'Angle', Reflect: false }],
                Vertices: [
                  { Position: { X: 0, Y: 0 }, Mobility: 1, Delay: 1, Acceleration: 1, Radius: 0 },
                  { Position: { X: 0, Y: 3.2 }, Mobility: 0.85, Delay: 0.76, Acceleration: 1.45, Radius: 3.2 },
                  { Position: { X: 0, Y: 6.6 }, Mobility: 0.82, Delay: 0.86, Acceleration: 1.50, Radius: 3.4 },
                ],
                Normalization: { Position: { Minimum: -10, Default: 0, Maximum: 10 }, Angle: { Minimum: -30, Default: 0, Maximum: 30 } },
              },
            ],
          },
          expressions: {
            Smile: {
              FadeInTime: 0.2, FadeOutTime: 0.2,
              Parameters: [
                { Id: 'ParamEyeLOpen', Value: 0.75, Blend: 'Multiply' },
                { Id: 'ParamEyeROpen', Value: 0.75, Blend: 'Multiply' },
              ],
            },
          },
        });
        const f9v = (id) => mf9.vals[mf9.idx(id)];
        assert.equal(cf9._isFix9Rig(), true, 'Fix9 (含 ParamCelAnim/ParamRstAnim) 正确识别');
        const ep9 = cf9.edgePeekLayout();
        assert.ok(ep9 && Math.abs(ep9.leftContactFrac - 120 / 288) < 1e-6 && Math.abs(ep9.rightContactFrac - 163 / 288) < 1e-6 && ep9.tiltDeg === 0,
          'Fix9 门框探头布局锁齐 X=480/652 且 0° 垂直贴边');
        assert.ok(Math.abs(ep9.tuckFracLeft - 11 / 288) < 1e-6 && Math.abs(ep9.tuckFracRight - 19.5 / 288) < 1e-6 && ep9.tuckFracLeft < ep9.tuckFracRight,
          'Fix9 左半藏独立校准为 11/288（避免遮眼），右半藏保持 19.5/288 不变');
        const dpSrc9 = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'desk-pet.js'), 'utf8');
        assert.ok(dpSrc9.includes('tuckFracLeft') && dpSrc9.includes('tuckFracRight'), 'desk-pet.js 按左右独立读取 tuckFracLeft / tuckFracRight');

        // 0) 模块级 evalHermite 与深度冻结关键帧表 FIX10_CEL_KEYS / FIX10_RST_KEYS 单元、边界与零内联防回归断言
        assert.equal(typeof L2D.evalHermite, 'function', 'evalHermite 已提取至模块级并导出');
        assert.ok(Array.isArray(L2D.FIX10_CEL_KEYS) && Object.isFrozen(L2D.FIX10_CEL_KEYS) && L2D.FIX10_CEL_KEYS.every((k) => Object.isFrozen(k)),
          'FIX10_CEL_KEYS 深度冻结');
        assert.ok(Array.isArray(L2D.FIX10_RST_KEYS) && Object.isFrozen(L2D.FIX10_RST_KEYS) && L2D.FIX10_RST_KEYS.every((k) => Object.isFrozen(k)),
          'FIX10_RST_KEYS 深度冻结');
        assert.equal(L2D.evalHermite(null, 0.5), 0, 'evalHermite(null) 安全返回 0');
        assert.equal(L2D.evalHermite(undefined, 0.5), 0, 'evalHermite(undefined) 安全返回 0');
        assert.equal(L2D.evalHermite([], 0.5), 0, 'evalHermite([]) 安全返回 0');
        assert.deepEqual(
          [L2D.evalHermite([[0.5, 1.5, 0]], 0), L2D.evalHermite([[0.5, 1.5, 0]], 0.5), L2D.evalHermite([[0.5, 1.5, 0]], 1), L2D.evalHermite([[0.5, 1.5, 0]], NaN)],
          [1.5, 1.5, 1.5, 1.5],
          'evalHermite 单节点表全输入稳定返回该节点值',
        );
        const hermiteSample = [[0, 0, 0], [1, 10, 0]];
        assert.equal(L2D.evalHermite(hermiteSample, NaN), 0, 'evalHermite(NaN) 守卫返回首节点安全值而非误落尾节点');
        assert.equal(L2D.evalHermite(hermiteSample, -Infinity), 0, 'evalHermite(-Infinity) 夹紧首节点');
        assert.equal(L2D.evalHermite(hermiteSample, Infinity), 10, 'evalHermite(+Infinity) 夹紧尾节点');
        assert.equal(L2D.evalHermite(hermiteSample, -1), 0, 'evalHermite 低于首节点夹紧');
        assert.equal(L2D.evalHermite(hermiteSample, 2), 10, 'evalHermite 高于尾节点夹紧');
        for (const [label, tbl] of [['FIX10_CEL_KEYS', L2D.FIX10_CEL_KEYS], ['FIX10_RST_KEYS', L2D.FIX10_RST_KEYS]]) {
          const eps = 1e-6;
          for (let i = 0; i < tbl.length; i++) {
            const [kt, kv, ks] = tbl[i];
            if (i > 0) assert.ok(kt > tbl[i - 1][0], `${label}[${i}] 时间戳严格单调递增`);
            assert.ok(Math.abs(L2D.evalHermite(tbl, kt) - kv) < 1e-12, `${label}[${i}] 节点值精确命中`);
            if (i > 0) {
              const sL = (L2D.evalHermite(tbl, kt) - L2D.evalHermite(tbl, kt - eps)) / eps;
              assert.ok(Math.abs(sL - ks) < 1e-4, `${label}[${i}] 左导数 C1 连续 (got=${sL}, exp=${ks})`);
            }
            if (i < tbl.length - 1) {
              const sR = (L2D.evalHermite(tbl, kt + eps) - L2D.evalHermite(tbl, kt)) / eps;
              assert.ok(Math.abs(sR - ks) < 1e-4, `${label}[${i}] 右导数 C1 连续 (got=${sR}, exp=${ks})`);
            }
          }
        }
        const l2dSrc9 = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'pet-live2d.js'), 'utf8');
        assert.equal((l2dSrc9.match(/function evalHermite\s*\(/g) || []).length, 1, 'pet-live2d.js 模块级仅定义一次 evalHermite');
        assert.ok(!/const\s+(?:evalHermite|celKeys|rstKeys)\s*=/.test(l2dSrc9), 'pet-live2d.js 热路径无内联 evalHermite/celKeys/rstKeys 重复分配');

        // 1) Fix9/Fix10 celebrate: 全程锁定 pose=8（原躯干零换图），ParamCelAnim 真 C1 Hermite 连续 60fps 起落 + PhysicsCelSign 物理滞后弹性 + 眼神追随 + 0px 靴漂
        let tf9 = 110000;
        let celMax = 0, celMaxStep = 0, celMaxAccel = 0, celPrev = 0, celPrevStep = 0, celMaxShift = 0, celSmile = false, celPhysPeak = 0, celGazePeak = 0;
        let celPrevBreath = null, celMaxBreathJump = 0;
        const celPoses = new Set();
        for (let ms = 0; ms <= 3584; ms += 16) {
          cf9.step(tf9 + ms, { state: 'idle', action: 'celebrate', actionSerial: 401 });
          const p = f9v('ParamActPose'), cv = f9v('ParamCelAnim'), br = f9v('ParamBreath');
          celPoses.add(p);
          if (ms > 0) {
            const st = cv - celPrev;
            celMaxStep = Math.max(celMaxStep, Math.abs(st));
            if (ms > 16) celMaxAccel = Math.max(celMaxAccel, Math.abs(st - celPrevStep));
            celPrevStep = st;
            if (celPrevBreath != null) celMaxBreathJump = Math.max(celMaxBreathJump, Math.abs(br - celPrevBreath));
          }
          celPrev = cv;
          celPrevBreath = br;
          celMax = Math.max(celMax, cv);
          celPhysPeak = Math.max(celPhysPeak, Math.abs(f9v('ParamCelSignPhys')));
          if (ms >= 200 && ms <= 500) celGazePeak = Math.max(celGazePeak, f9v('ParamEyeBallX'));
          if (ms >= 1500 && ms <= 2350 && cv >= 1.95 && f9v('ParamEyeLOpen') === 0 && cf9.activeExprKey === 'Smile') celSmile = true;
          celMaxShift = Math.max(celMaxShift, Math.abs(cf9.actTx), Math.abs(cf9.actTy), Math.abs(cf9.actRad), Math.abs(cf9.actSx - 1), Math.abs(cf9.actSy - 1));
        }
        assert.deepEqual(Array.from(celPoses), [8], 'Fix9/Fix10 celebrate 全程保持 pose=8（零躯干换图跳跃）');
        assert.ok(celMax >= 2.0 && celPrev < 0.05 && celMaxStep < 0.09 && celMaxAccel < 0.025, `Fix9/Fix10 celebrate ParamCelAnim 真 C1 连续平滑起落（max=${celMax.toFixed(2)}, end=${celPrev.toFixed(3)}, maxStep=${celMaxStep.toFixed(3)}, maxAccel=${celMaxAccel.toFixed(4)}）`);
        assert.ok(celMaxBreathJump < 0.02, `Fix10 celebrate 呼吸曲线全程 C0 连续无跳变（maxBreathJump=${celMaxBreathJump.toFixed(4)}）`);
        assert.ok(celPhysPeak > 0.02, `Fix10 celebrate PhysicsCelSign 原生手腕弹性物理生效（peak=${celPhysPeak.toFixed(3)}）`);
        assert.ok(celGazePeak > 0.10, `Fix10 celebrate 举牌前视线自然微追随右臂（gazeX=${celGazePeak.toFixed(3)}）`);
        assert.equal(celSmile, true, 'Fix9/Fix10 celebrate 稳举期保持纯黑 Smile 闭眼');
        assert.ok(celMaxShift < 1e-6, `Fix9/Fix10 celebrate 全程 0px 靴漂（maxShift=${celMaxShift}）`);
        cf9.step(tf9 + 3700, { state: 'idle', action: 'celebrate', actionSerial: 402, reducedMotion: true });
        assert.equal(f9v('ParamCelAnim'), 2.0, 'Fix9/Fix10 celebrate reducedMotion 定格举牌 ParamCelAnim=2.0');

        // 2) Fix9/Fix10 restock: 全程锁定 pose=13（原躯干零换图），ParamRstAnim 真 C1 Hermite 连续 60fps 0 -> 2.0 -> 0，PhysicsRstMedkit 提手重力摆生效且稳态贴胸收敛不脱手，VFX 仅在贴胸稳态起落
        tf9 += 4000;
        let rstMax = 0, rstMaxStep = 0, rstMaxAccel = 0, rstPrev = 0, rstPrevStep = 0, rstMaxShift = 0, rstSmile = false, rstMaxVfx = 0, rstEarlyVfx = 0, rstPhysPeak = 0, rstPhysHoldMax = 0, rstGazePeak = 0;
        let rstPrevBreath = null, rstMaxBreathJump = 0;
        const rstPoses = new Set();
        for (let ms = 0; ms <= 3984; ms += 16) {
          cf9.step(tf9 + ms, { state: 'idle', action: 'restock', actionSerial: 403 });
          const p = f9v('ParamActPose'), rv = f9v('ParamRstAnim'), vfx = f9v('ParamRestockVfx'), br = f9v('ParamBreath');
          rstPoses.add(p);
          if (ms > 0) {
            const st = rv - rstPrev;
            rstMaxStep = Math.max(rstMaxStep, Math.abs(st));
            if (ms > 16) rstMaxAccel = Math.max(rstMaxAccel, Math.abs(st - rstPrevStep));
            rstPrevStep = st;
            if (rstPrevBreath != null) rstMaxBreathJump = Math.max(rstMaxBreathJump, Math.abs(br - rstPrevBreath));
          }
          rstPrev = rv;
          rstPrevBreath = br;
          rstMax = Math.max(rstMax, rv);
          rstMaxVfx = Math.max(rstMaxVfx, vfx);
          const mp = Math.abs(f9v('ParamRstMedPhys'));
          rstPhysPeak = Math.max(rstPhysPeak, mp);
          if (ms >= 2100 && ms <= 2650) rstPhysHoldMax = Math.max(rstPhysHoldMax, mp);
          if (ms >= 400 && ms <= 900) rstGazePeak = Math.max(rstGazePeak, f9v('ParamEyeBallX'));
          if (rv < 1.90) rstEarlyVfx = Math.max(rstEarlyVfx, vfx);
          if (ms >= 1800 && ms <= 2550 && rv >= 1.95 && vfx > 0.9 && f9v('ParamEyeLOpen') === 0 && cf9.activeExprKey === 'Smile') rstSmile = true;
          rstMaxShift = Math.max(rstMaxShift, Math.abs(cf9.actTx), Math.abs(cf9.actTy), Math.abs(cf9.actRad), Math.abs(cf9.actSx - 1), Math.abs(cf9.actSy - 1));
        }
        assert.deepEqual(Array.from(rstPoses), [13], 'Fix9/Fix10 restock 全程保持 pose=13（零躯干换图跳跃）');
        assert.ok(rstMax >= 1.99 && rstPrev < 0.05 && rstMaxStep < 0.08 && rstMaxAccel < 0.025, `Fix9/Fix10 restock ParamRstAnim 真 C1 连续平滑起落（max=${rstMax.toFixed(2)}, end=${rstPrev.toFixed(3)}, maxStep=${rstMaxStep.toFixed(3)}, maxAccel=${rstMaxAccel.toFixed(4)}）`);
        assert.ok(rstMaxBreathJump < 0.025, `Fix10 restock 呼吸曲线全程 C0 连续无跳变（maxBreathJump=${rstMaxBreathJump.toFixed(4)}）`);
        assert.ok(rstPhysPeak > 0.02, `Fix10 restock PhysicsRstMedkit 原生提手重力物理生效（peak=${rstPhysPeak.toFixed(3)}）`);
        assert.ok(rstPhysHoldMax < 0.03, `Fix10 restock 双手贴胸稳态时药包物理收敛防滑脱（holdMax=${rstPhysHoldMax.toFixed(4)}）`);
        assert.ok(rstGazePeak > 0.15, `Fix10 restock 单手取出阶段视线自然追随药包（gazeX=${rstGazePeak.toFixed(3)}）`);
        assert.ok(rstMaxVfx > 0.99 && rstEarlyVfx === 0, `Fix9/Fix10 restock VFX 仅在贴胸就位后平滑起落（max=${rstMaxVfx.toFixed(3)}, early=${rstEarlyVfx}）`);
        assert.equal(rstSmile, true, 'Fix9/Fix10 restock 贴胸治愈保持纯黑 Smile 闭眼');
        assert.ok(rstMaxShift < 1e-6, `Fix9/Fix10 restock 全程 0px 靴漂（maxShift=${rstMaxShift}）`);
        cf9.step(tf9 + 4100, { state: 'idle', action: 'restock', actionSerial: 404, reducedMotion: true });
        assert.equal(f9v('ParamRstAnim'), 2.0, 'Fix9/Fix10 restock reducedMotion 定格贴胸 ParamRstAnim=2.0');
        assert.equal(f9v('ParamRestockVfx'), 1, 'Fix9/Fix10 restock reducedMotion 保持绿十字 VFX 可见');

        // 3) Live2dView actionClips 调度逻辑：桌面居中启用片段并锁齐中立待机（零重影）、贴边 miniEdge 100% 保留门框探头、
        //    桌前 deskBlend>0.03 先退回中立全身再播片段、片段失败自动无感回落 Fix10 原生动画
        const fakeCanvas = { width: 1152, height: 896 };
        const clipView = new L2D.Live2dView(fakeCanvas);
        clipView.gl = { isContextLost: () => false };
        clipView.model = mf9;
        clipView.ctrl = cf9;
        clipView.status = 'ready';
        const makeMockVideo = (durSec) => {
          const v = {
            muted: true, playsInline: true, loop: false, paused: true, ended: false, seeking: false,
            readyState: 4, videoWidth: 1152, videoHeight: 896, duration: durSec, currentTime: 0, playbackRate: 1,
            playCalls: 0, pauseCalls: 0,
            play() { this.paused = false; this.playCalls++; return Promise.resolve(); },
            pause() { this.paused = true; this.pauseCalls++; },
            removeAttribute() {}, load() {},
          };
          return v;
        };
        const vCel = makeMockVideo(8.833);
        const vRst = makeMockVideo(9.708);
        clipView.actionClips.set('celebrate', { key: 'celebrate', mime: 'video/webm', url: '', video: vCel, img: null, tex: null, durationMs: 8833, stillMs: 4500, naturalDurationMs: 8833, ready: true, failed: false, lastFrameTime: -1, uploaded: false });
        clipView.actionClips.set('restock', { key: 'restock', mime: 'video/webm', url: '', video: vRst, img: null, tex: null, durationMs: 9708, stillMs: 5800, naturalDurationMs: 9708, ready: true, failed: false, lastFrameTime: -1, uploaded: false });
        assert.equal(clipView.hasActionClip('celebrate'), true);
        assert.deepEqual(clipView.actionClipDurations(), { celebrate: 8833, restock: 9708 });

        // 桌面居中触发 celebrate：启动视频播放、entry 80ms 平滑淡入、peak mix=1、exit 120ms 平滑淡出、Live2D 保持 pose=0 中立
        let tc = 200000;
        clipView.step(tc, { state: 'idle', action: 'celebrate', actionSerial: 501 });
        assert.equal(vCel.playCalls, 1, 'celebrate 片段触发播放');
        assert.equal(f9v('ParamActPose'), 0, '片段期间 Live2D 保持中立待机 pose=0，不与原生手臂重影');
        clipView.step(tc + 40, { state: 'idle', action: 'celebrate', actionSerial: 501 });
        const midEnter = clipView.activeClipInfo();
        assert.ok(midEnter && midEnter.mix > 0.3 && midEnter.mix < 0.7, `entry 40ms 处于平滑叠化（mix=${midEnter?.mix}）`);
        clipView.step(tc + 2000, { state: 'idle', action: 'celebrate', actionSerial: 501 });
        assert.equal(clipView.activeClipInfo().mix, 1, '中段完全切换至透明视频片段');
        clipView.step(tc + 8773, { state: 'idle', action: 'celebrate', actionSerial: 501 });
        const midExit = clipView.activeClipInfo();
        assert.ok(midExit && midExit.mix > 0.2 && midExit.mix < 0.8, `exit 最后 120ms 平滑叠化回 Live2D（mix=${midExit?.mix}）`);

        // reducedMotion 定格到 stillMs（4.5s）并暂停视频
        clipView.step(tc + 2100, { state: 'idle', action: 'celebrate', actionSerial: 501, reducedMotion: true });
        assert.equal(vCel.paused, true, 'reducedMotion 暂停视频');
        assert.ok(Math.abs(vCel.currentTime - 4.5) < 0.01, `reducedMotion 定格 stillMs=4.5s（实得 ${vCel.currentTime}）`);
        assert.equal(clipView.activeClipInfo().mix, 1);

        // 极简贴边（left/right）期间绝不劫持门框探头：自动暂停片段并交给 Live2D 原生贴边
        clipView.step(tc + 2200, { state: 'idle', action: 'celebrate', actionSerial: 502, miniEdge: 'left', peeking: false });
        assert.equal(clipView.activeClipInfo(), null, '左贴边半藏不启用居中全身视频片段');
        assert.equal(vCel.paused, true, '切入贴边时立即暂停视频');

        // 从桌前近景（deskTarget=1, deskBlend=0.8 及原 0.02 死区）触发 restock：先以中立待机收回镜头并上报 isClipPending()，不触发原生 pose=13 闪现
        cf9.deskTarget = 1;
        cf9.deskBlend = 0.8;
        cf9.deskPose = 1;
        cf9.deskTween = null;
        clipView.step(tc + 2300, { state: 'idle', action: 'restock', actionSerial: 503 });
        assert.equal(clipView.activeClipInfo(), null, 'deskBlend>0.01 尚未切入视频');
        assert.equal(clipView.isClipPending(), true, 'deskBlend 收回期间 isClipPending() 为 true，防止提前消耗动作时长');
        assert.equal(f9v('ParamActPose'), 0, '桌前收回过渡帧保持 pose=0 不闪现原生药包');
        // 模拟接近尾声（0.02 处于原 0.02..0.03 死区）
        cf9.deskTween = { from: 0.02, to: 0, start: tc + 2350, dur: 100, leadMs: 0 };
        cf9.deskBlend = 0.02;
        cf9.deskPose = 0;
        clipView.step(tc + 2350, { state: 'idle', action: 'restock', actionSerial: 503 });
        assert.equal(clipView.activeClipInfo(), null, 'deskBlend=0.02 与双通道阈值对齐，不落入离屏丢帧死区');
        assert.equal(clipView.isClipPending(), true, 'deskBlend=0.02 期间维持 isClipPending()');
        // 超过 1500ms 安全上限自动释放 pending，防异常模型永久挂起
        cf9.deskTween = { from: 0.5, to: 0, start: tc + 3900, dur: 1000, leadMs: 0 };
        cf9.deskBlend = 0.5;
        clipView.step(tc + 3900, { state: 'idle', action: 'restock', actionSerial: 503 });
        assert.equal(clipView.isClipPending(), false, '超过 1500ms 安全上限自动解除 pending');
        cf9.deskTween = null;
        cf9.deskTarget = 0;
        cf9.deskBlend = 0;
        cf9.deskPose = 0;
        clipView.step(tc + 3950, { state: 'idle', action: 'restock', actionSerial: 503 });
        assert.equal(clipView.activeClipInfo()?.action, 'restock', '镜头收回后立即切入 restock 视频片段');
        assert.equal(clipView.isClipPending(), false, '切入视频后 isClipPending() 归 false');

        // 视线极度偏移（AX≈±23°）切入片段：快速柔和回中，48ms 内 |lookX| < 0.15 消除 80ms 叠化双头重影
        cf9.lookX = 1.0;
        cf9.lookY = 0.5;
        cf9.lastAt = tc + 4000;
        for (const dtStep of [16, 32, 48]) {
          clipView.step(tc + 4000 + dtStep, { state: 'idle', action: 'celebrate', actionSerial: 505, look: { x: 2, y: 1 } });
        }
        assert.ok(Math.abs(cf9.lookX) < 0.15 && Math.abs(cf9.lookY) < 0.1, `偏头切入片段 48ms 内迅速回中防双头重影（lookX=${cf9.lookX.toFixed(3)}, lookY=${cf9.lookY.toFixed(3)}）`);

        // 重复触发 + readyState=0 延迟就绪 + video.ended=true 恢复重播
        vCel.ended = true;
        vCel.paused = true;
        vCel.currentTime = 8.833;
        vCel.readyState = 0;
        vCel.playCalls = 0;
        clipView.step(tc + 5000, { state: 'idle', action: 'celebrate', actionSerial: 506 });
        assert.equal(vCel.playCalls, 0, 'readyState=0 时不提前标记 startedPlay');
        vCel.readyState = 4;
        clipView.step(tc + 5030, { state: 'idle', action: 'celebrate', actionSerial: 506 });
        assert.equal(vCel.playCalls, 1, 'readyState 就绪后自动复位并起播');
        assert.ok(vCel.currentTime < 0.1, `重播复位 currentTime（实得 ${vCel.currentTime}）`);
        assert.equal(vCel.paused, false, '重播后处于播放态');
        vCel.ended = true;
        vCel.paused = true;
        vCel.currentTime = 8.833;
        clipView.step(tc + 5200, { state: 'idle', action: 'celebrate', actionSerial: 506 });
        assert.equal(vCel.playCalls, 2, '播至 ended 后仍可自动复位并续播');
        assert.ok(Math.abs(vCel.currentTime - 0.2) < 0.05, `ended 恢复后精确对齐目标时间（实得 ${vCel.currentTime}）`);

        // 页面隐藏/恢复（setPageHidden）：隐藏期间暂停解码并冻结片段时钟，恢复后从断点续播不跳帧
        clipView.setPageHidden(true, tc + 5500);
        assert.equal(vCel.paused, true, '窗口隐藏时暂停视频解码');
        clipView.setPageHidden(false, tc + 10500);
        clipView.step(tc + 10550, { state: 'idle', action: 'celebrate', actionSerial: 506 });
        const afterHide = clipView.activeClipInfo();
        assert.ok(afterHide && afterHide.elapsedMs >= 500 && afterHide.elapsedMs < 700, `隐藏 5s 后恢复不跳时（elapsedMs=${afterHide?.elapsedMs}）`);

        // WebGL context lost 保护：立即暂停活跃片段、清空失效 GL 句柄并回调 onStatus；_releaseModelResources 释放 Blob URL
        const lostListeners = {};
        let statusLog = null;
        const lostView = new L2D.Live2dView({ width: 1152, height: 896, addEventListener: (e, fn) => { lostListeners[e] = fn; }, removeEventListener() {} });
        lostView.gl = { isContextLost: () => false, deleteTexture() {}, deleteBuffer() {} };
        lostView.mainProg = {};
        lostView.posBuf = {};
        lostView.model = mf9;
        lostView.ctrl = cf9;
        lostView.status = 'ready';
        lostView._onStatus = (st, err) => { statusLog = { st, err }; };
        const vLost = makeMockVideo(8.833);
        lostView.actionClips.set('celebrate', { key: 'celebrate', mime: 'video/webm', url: 'blob:mock-clip-1', video: vLost, img: null, tex: {}, durationMs: 8833, stillMs: 4500, naturalDurationMs: 8833, ready: true, failed: false, lastFrameTime: -1, uploaded: false });
        lostView.step(tc + 11000, { state: 'idle', action: 'celebrate', actionSerial: 507 });
        assert.equal(vLost.paused, false);
        let prevented = false;
        lostListeners.webglcontextlost({ preventDefault() { prevented = true; } });
        assert.equal(prevented, true, 'webglcontextlost 调用 preventDefault 允许后续恢复');
        assert.equal(vLost.paused, true, 'WebGL 上下文丢失立即暂停活跃视频片段');
        assert.equal(lostView.gl, null, 'WebGL 上下文丢失清空失效 gl/shader/buffer 句柄，确保恢复时完整重建');
        assert.equal(lostView.mainProg, null);
        assert.equal(statusLog?.st, 'error');
        const origRevoke = globalThis.URL?.revokeObjectURL;
        const revokedUrls = [];
        if (globalThis.URL) globalThis.URL.revokeObjectURL = (u) => revokedUrls.push(u);
        try {
          lostView._releaseModelResources();
          assert.deepEqual(revokedUrls, ['blob:mock-clip-1'], '_releaseModelResources 完整撤销 Blob URL 防内存泄漏');
        } finally {
          if (globalThis.URL && origRevoke) globalThis.URL.revokeObjectURL = origRevoke;
        }

        // 片段解码失败（failed=true）时自动无感回落 Fix10 原生 Hermite 动画
        clipView.actionClips.get('restock').failed = true;
        clipView.step(tc + 12000, { state: 'idle', action: 'restock', actionSerial: 504 });
        assert.equal(clipView.activeClipInfo(), null, '片段失败后 activeClipInfo 归空');
        assert.equal(f9v('ParamActPose'), 13, '片段失败后自动回落 Fix10 原生 restock 动作');

        // desk-pet.js 接线回归：退场余量 Math.ceil+1、isClipPending 保时、overrideImageKey 不抢占 actionClips、visibilitychange 暂停片段、胸口两段式交互与待机小动作池
        const dpSrcClip = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'desk-pet.js'), 'utf8');
        assert.ok(dpSrcClip.includes('Math.ceil(ms / 100) + 1'), 'desk-pet.js 使用 Math.ceil+1 保全退场叠化不提前硬切');
        assert.ok(dpSrcClip.includes('live2dView.isClipPending?.()'), 'desk-pet.js 在桌前收回期间保留动作时长');
        assert.ok(dpSrcClip.includes('live2dView.hasActionClip?.(action)'), 'desk-pet.js overrideImageKey 不覆盖 Live2D actionClips');
        assert.ok(dpSrcClip.includes('live2dView?.setPageHidden?.'), 'desk-pet.js visibilitychange 同步暂停/恢复片段');
        assert.ok(dpSrcClip.includes("const LIVE2D_FIDGET_CLIPS = ['warmup', 'armsCrossedPeek', 'sneakPhone', 'flexBicep']"), 'desk-pet.js 注册 4 条自主待机动作片段（含 flexBicep）');
        assert.ok(dpSrcClip.includes('function triggerChestTouch') && dpSrcClip.includes('function inChestZone'), 'desk-pet.js 具备两段式胸口点击交互与胸口热区判定');
        assert.ok(dpSrcClip.includes('live2dView.workClipBottomShow(') && dpSrcClip.includes('bottomWorkBadgeLeft'), 'desk-pet.js 支持贴底边工作笔电齐平任务栏与左侧胶囊避让');
        assert.ok(dpSrcClip.includes('!edgeWorkClip') && dpSrcClip.includes('wantBottomWork !== bottomWorkBadgeLeft') && dpSrcClip.includes('wantSideWork !== sideWorkLayoutActive'), 'desk-pet.js 保护底边与左右屏边工作笔电不被悬停挥手打断并在动作结束后恢复布局');
        assert.ok(dpSrcClip.includes("if (edgeOf() !== 'bottom') peek(true)") && dpSrcClip.includes("edgeOf() === 'bottom' || !hovering"), 'desk-pet.js 贴底边悬停路过不自动蹦出探头，关闭气泡时即时缩回');
        assert.ok(dpSrcClip.includes('if (customProfile?.length)') && dpSrcClip.includes('const [bx0, by0, bx1, by1] = bodyBox();'), 'desk-pet.js 自定义/Live2D 命中判定收紧至真实身体轮廓，透明空边透传不误触发');

        // 悬空电脑三段循环工作片段（work1 / work2 / think）：桌面与贴底边播放、directSwap 无闪屏切换、贴左边保门框探头、reducedMotion 定格
        const vWork1 = makeMockVideo(6.0);
        const vWork2 = makeMockVideo(4.058);
        const vThink = makeMockVideo(4.324);
        clipView.actionClips.set('work1', { key: 'work1', mime: 'video/webm', url: '', video: vWork1, img: null, tex: null, durationMs: 6000, stillMs: 2375, naturalDurationMs: 6000, loop: true, bottomShow: 0.615, ready: true, failed: false, lastFrameTime: -1, uploaded: false });
        clipView.actionClips.set('work2', { key: 'work2', mime: 'video/webm', url: '', video: vWork2, img: null, tex: null, durationMs: 4058, stillMs: 1096, naturalDurationMs: 4058, loop: true, bottomShow: 0.615, ready: true, failed: false, lastFrameTime: -1, uploaded: false });
        clipView.actionClips.set('think', { key: 'think', mime: 'video/webm', url: '', video: vThink, img: null, tex: null, durationMs: 4324, stillMs: 971, naturalDurationMs: 4324, loop: true, bottomShow: 0.615, ready: true, failed: false, lastFrameTime: -1, uploaded: false });
        assert.equal(clipView.hasWorkStateClip(), true, '注册 work1/work2/think 后 hasWorkStateClip 为 true');
        assert.equal(clipView.workClipBottomShow({ phase: 'thinking', tasks: 1 }), 0.615);
        assert.equal(clipView.workClipBottomShow({ phase: 'tool', tasks: 1 }), 0.615);
        assert.equal(clipView.workClipBottomShow({ phase: 'tool', tasks: 2, subagents: 1 }), 0.615);
        clipView.step(tc + 15000, { state: 'work', phase: 'tool', tasks: 1 });
        clipView.step(tc + 15100, { state: 'work', phase: 'tool', tasks: 1 });
        assert.equal(clipView.activeClipInfo()?.action, 'work1', '单任务工作态播放 work1 循环片段');
        assert.equal(vWork1.loop, true, 'work1 开启原生循环播放');
        assert.equal(clipView.activeClipInfo()?.mix, 1, 'work1 100ms 进场满不透明度');
        assert.equal(f9v('ParamActPose'), 0, 'work1 播放时底层锁中立站姿');
        assert.equal(f9v('ParamWorkMode'), 0, 'work1 播放时不闪现旧打击垫');
        // 模拟循环结尾回卷 seek 瞬间 readyState 从 4 跌到 1（且 seeking=true）：保留已上传 GPU 纹理，mix 恒保持 1 绝不闪回无电脑待机
        const w1Entry = clipView.actionClips.get('work1');
        w1Entry.tex = { mock: 'w1Tex' };
        w1Entry.hasFrame = true;
        w1Entry.uploaded = true;
        vWork1.readyState = 1;
        vWork1.seeking = true;
        clipView.step(tc + 15150, { state: 'work', phase: 'tool', tasks: 1 });
        assert.equal(clipView.activeClipInfo()?.mix, 1, '循环回卷 seek 期间 readyState 跌至 1 仍保持 mix=1 不闪回待机');
        assert.equal(w1Entry.ready, true, '循环片段保留已上传 GPU 纹理缓存 ready=true');
        vWork1.readyState = 4;
        vWork1.seeking = false;
        // work1 -> work2 首次直切若 work2 尚未解码首帧（readyState=1）：holdAction 兜底继续展示 work1 纹理，mix=1 不闪烁
        vWork2.readyState = 1;
        vWork2.seeking = true;
        clipView.step(tc + 15200, { state: 'work', phase: 'tool', tasks: 2, subagents: 1 });
        assert.equal(clipView.activeClipInfo()?.action, 'work2', '多任务切到 work2');
        assert.equal(clipView.activeClipInfo()?.mix, 1, 'work1 -> work2 目标未首帧就绪时 holdAction 兜底维持 mix=1 不闪烁');
        assert.equal(clipView._clipPlay.holdAction, 'work1', '目标首帧未就绪时 holdAction 锁定旧工作片段纹理');
        vWork2.readyState = 4;
        vWork2.seeking = false;
        clipView.step(tc + 15220, { state: 'work', phase: 'tool', tasks: 2, subagents: 1 });
        assert.equal(clipView._clipPlay.holdAction, '', 'work2 首帧就绪后释放 holdAction');
        assert.equal(vWork1.paused, true, '切走 work1 时自动暂停旧视频');
        assert.equal(vWork2.loop, true, 'work2 开启原生循环播放');
        clipView.step(tc + 15300, { state: 'work', phase: 'thinking', tasks: 1 });
        assert.equal(clipView.activeClipInfo()?.action, 'think', '思考态切到 think');
        assert.equal(clipView.activeClipInfo()?.mix, 1, 'work2 -> think 走 directSwap 首帧满不透明度');
        // 贴底边（任务栏）与贴左右屏边均启用完整工作循环片段（播片段时底层锁中立防探头重影）；空闲贴左右边仍保护原生门框探头，贴顶边仍隔离
        clipView.step(tc + 15400, { state: 'work', phase: 'tool', tasks: 1, miniEdge: 'bottom' });
        assert.equal(clipView.activeClipInfo()?.action, 'work1', '贴底边任务栏模式继续播放悬空电脑工作循环');
        clipView.step(tc + 15450, { state: 'work', phase: 'tool', tasks: 1, miniEdge: 'left' });
        assert.equal(clipView.activeClipInfo()?.action, 'work1', '贴左边工作态完整启用悬空电脑 work1 循环');
        assert.equal(f9v('ParamActPose'), 0, '贴左边播放 work1 片段时底层锁中立站姿零探头重影');
        clipView.step(tc + 15475, { state: 'work', phase: 'thinking', tasks: 1, miniEdge: 'right' });
        assert.equal(clipView.activeClipInfo()?.action, 'think', '贴右边思考态完整启用 think 循环');
        assert.equal(f9v('ParamActPose'), 0, '贴右边播放 think 片段时底层锁中立站姿');
        clipView.step(tc + 15500, { state: 'idle', miniEdge: 'left' });
        assert.equal(clipView.activeClipInfo(), null, '贴左边回到空闲自动退出工作视频');
        assert.equal(f9v('ParamActPose'), 11, '贴左边空闲仍保持原生左门框探头 11');
        clipView.step(tc + 15525, { state: 'idle', miniEdge: 'right' });
        assert.equal(clipView.activeClipInfo(), null, '贴右边回到空闲不播视频');
        assert.equal(f9v('ParamActPose'), 12, '贴右边空闲仍保持原生右门框探头 12');
        clipView.step(tc + 15550, { state: 'work', phase: 'tool', tasks: 1, miniEdge: 'top' });
        assert.equal(clipView.activeClipInfo(), null, '贴顶边仍保持倒挂极简隔离，不播工作视频');
        // reducedMotion 停在 think stillMs
        clipView.step(tc + 15600, { state: 'work', phase: 'thinking', tasks: 1, reducedMotion: true });
        assert.equal(clipView.activeClipInfo()?.action, 'think');
        assert.equal(clipView.activeClipInfo()?.mix, 1);
        assert.ok(Math.abs(vThink.currentTime - 0.971) < 0.05, 'reducedMotion 定格 think 峰值帧');
        clipView.step(tc + 15700, { state: 'idle' });
        assert.equal(clipView.activeClipInfo(), null, '切回 idle 后干净退出工作循环');

        // 新增 5 条自定义动作片段（胸口两段式 + 3 条待机小动作）在 Controller + Live2dView 的播放、队列续排与键鼠打断回归
        const vChestG = makeMockVideo(3.5);
        const vChestE = makeMockVideo(3.333);
        const vWarm = makeMockVideo(3.567);
        clipView.actionClips.set('chestGuard', { key: 'chestGuard', mime: 'video/webm', url: '', video: vChestG, img: null, tex: null, durationMs: 3500, stillMs: 2096, naturalDurationMs: 3500, ready: true, failed: false, lastFrameTime: -1, uploaded: false });
        clipView.actionClips.set('chestEndure', { key: 'chestEndure', mime: 'video/webm', url: '', video: vChestE, img: null, tex: null, durationMs: 3333, stillMs: 1633, naturalDurationMs: 3333, ready: true, failed: false, lastFrameTime: -1, uploaded: false });
        clipView.actionClips.set('warmup', { key: 'warmup', mime: 'video/webm', url: '', video: vWarm, img: null, tex: null, durationMs: 3567, stillMs: 1617, naturalDurationMs: 3567, ready: true, failed: false, lastFrameTime: -1, uploaded: false });
        const dursAll = clipView.actionClipDurations();
        assert.equal(dursAll.chestGuard, 3500);
        assert.equal(dursAll.chestEndure, 3333);
        assert.equal(dursAll.warmup, 3567);
        clipView.step(tc + 13000, { state: 'idle', action: 'chestGuard', actionSerial: 601 });
        clipView.step(tc + 13100, { state: 'idle', action: 'chestGuard', actionSerial: 601 });
        assert.equal(clipView.activeClipInfo()?.action, 'chestGuard', 'Live2dView 正常播放自定义 chestGuard 动作片段');
        assert.equal(clipView.activeClipInfo()?.mix, 1, 'chestGuard 100ms 进入满不透明度');

        const Pet = globalThis.PulsePet;
        const cChest = new Pet.Controller('squirrel');
        cChest.dur = { chestGuard: 36, chestEndure: 35, warmup: 37, armsCrossedPeek: 40, sneakPhone: 42 };
        cChest.fidgets = ['warmup', 'armsCrossedPeek', 'sneakPhone', 'lookaround', 'wave'];
        cChest.trigger('warmup');
        assert.equal(cChest.isFidgetAction('warmup'), true, 'warmup 属于随机待机小动作');
        cChest.noteInput(tc + 14000);
        assert.equal(cChest.action, null, '真实键鼠输入立即打断待机动作片段 warmup');
        cChest.trigger('chestGuard');
        cChest.queue.push('chestEndure');
        cChest.noteInput(tc + 14100);
        assert.equal(cChest.action, 'chestGuard', '显式点击触发的 chestGuard 不被键鼠输入误打断');
        for (let i = 0; i < 36; i++) cChest.tick({ state: 'idle', quota: 80, mood: 'ok', tasks: 0, mini: false, fidget: false }, tc + 14200 + i * 100);
        assert.equal(cChest.action, 'chestEndure', 'chestGuard 播完后队列顺滑衔接到 chestEndure，不回零帧打断');

        // Batch-6A 互动扩展：贴底边解锁点胸与左右肩推背（贴左边仍保护门框探头）、双膝 QTE 连续直切、最高优先级跪地认错压制工作态与原谅起身
        const vShL = makeMockVideo(2.5);
        const vKneeL = makeMockVideo(3.0);
        const vKneelApol = makeMockVideo(5.25);
        const vKneelForg = makeMockVideo(3.0);
        clipView.actionClips.set('shoulderL', { key: 'shoulderL', mime: 'video/webm', url: '', video: vShL, img: null, tex: null, durationMs: 2500, stillMs: 1000, naturalDurationMs: 2500, ready: true, failed: false, lastFrameTime: -1, uploaded: false });
        clipView.actionClips.set('kneeDropL', { key: 'kneeDropL', mime: 'video/webm', url: '', video: vKneeL, img: null, tex: null, durationMs: 3000, stillMs: 1200, naturalDurationMs: 3000, ready: true, failed: false, lastFrameTime: -1, uploaded: false });
        clipView.actionClips.set('kneelApologize', { key: 'kneelApologize', mime: 'video/webm', url: '', video: vKneelApol, img: null, tex: null, durationMs: 5250, stillMs: 2000, naturalDurationMs: 5250, loop: true, ready: true, failed: false, lastFrameTime: -1, uploaded: false });
        clipView.actionClips.set('kneelForgive', { key: 'kneelForgive', mime: 'video/webm', url: '', video: vKneelForg, img: null, tex: null, durationMs: 3000, stillMs: 1200, naturalDurationMs: 3000, ready: true, failed: false, lastFrameTime: -1, uploaded: false });
        assert.equal(clipView.allowsBottomActionClip('chestGuard'), true, '贴底边放行 chestGuard');
        assert.equal(clipView.allowsBottomActionClip('shoulderL'), true, '贴底边放行 shoulderL');
        assert.equal(clipView.allowsBottomActionClip('kneelApologize'), false, '贴底边不放行全身跪地动作');
        clipView.step(tc + 16000, { state: 'work', phase: 'tool', tasks: 1, action: 'chestGuard', actionSerial: 701, miniEdge: 'bottom' });
        clipView.step(tc + 16100, { state: 'work', phase: 'tool', tasks: 1, action: 'chestGuard', actionSerial: 701, miniEdge: 'bottom' });
        assert.equal(clipView.activeClipInfo()?.action, 'chestGuard', '贴底边任务栏模式可直接触发点胸动作');
        clipView.step(tc + 16200, { state: 'idle', action: 'shoulderL', actionSerial: 702, miniEdge: 'bottom' });
        clipView.step(tc + 16300, { state: 'idle', action: 'shoulderL', actionSerial: 702, miniEdge: 'bottom' });
        assert.equal(clipView.activeClipInfo()?.action, 'shoulderL', '贴底边任务栏模式可直接触发左肩推背动作');
        clipView.step(tc + 16400, { state: 'idle', action: 'shoulderL', actionSerial: 702, miniEdge: 'left' });
        assert.equal(clipView.activeClipInfo(), null, '贴左边门框模式不播左肩动作片段');
        assert.equal(f9v('ParamActPose'), 11, '贴左边门框模式保持原生探头');
        // 单膝跪地 -> 2 秒追击直切双膝跪地最高优先级循环（压制多任务工作态）-> 点头顶原谅直切 kneelForgive 起身
        clipView.step(tc + 17000, { state: 'idle', action: 'kneeDropL', actionSerial: 703 });
        clipView.step(tc + 17100, { state: 'idle', action: 'kneeDropL', actionSerial: 703 });
        const klEntry = clipView.actionClips.get('kneeDropL');
        klEntry.tex = { mock: 'klTex' };
        klEntry.hasFrame = true;
        vKneelApol.readyState = 1;
        vKneelApol.seeking = true;
        clipView.step(tc + 17200, { state: 'work', phase: 'tool', tasks: 2, subagents: 1, action: 'kneelApologize', actionSerial: 704 });
        assert.equal(clipView.activeClipInfo()?.action, 'kneelApologize', '双膝跪地认错压制多任务工作态（最高播放优先级）');
        assert.equal(clipView.activeClipInfo()?.mix, 1, 'kneeDropL -> kneelApologize 走 directSwap + holdAction 首帧满不透明度不闪站姿');
        assert.equal(clipView._clipPlay.holdAction, 'kneeDropL', '目标首帧未就绪时保持 kneeDropL 纹理');
        vKneelApol.readyState = 4;
        vKneelApol.seeking = false;
        clipView.step(tc + 17250, { state: 'work', phase: 'tool', tasks: 2, subagents: 1, action: 'kneelApologize', actionSerial: 704 });
        assert.equal(vKneelApol.loop, true, 'kneelApologize 开启原生无限循环');
        assert.equal(clipView._clipPlay.holdAction, '', 'kneelApologize 首帧就绪后释放 holdAction');
        const kaEntry = clipView.actionClips.get('kneelApologize');
        kaEntry.tex = { mock: 'kaTex' };
        kaEntry.hasFrame = true;
        clipView.step(tc + 17300, { state: 'work', phase: 'tool', tasks: 2, action: 'kneelForgive', actionSerial: 705 });
        assert.equal(clipView.activeClipInfo()?.action, 'kneelForgive', '原谅后直切 kneelForgive 松气起身');
        assert.equal(clipView.activeClipInfo()?.mix, 1, 'kneelApologize -> kneelForgive 首帧 directSwap 满不透明度无闪回');
        clipView.step(tc + 20240, { state: 'idle', action: 'kneelForgive', actionSerial: 705 });
        assert.ok(clipView.activeClipInfo().mix < 0.8 && clipView.activeClipInfo().mix > 0.1, 'kneelForgive 结尾 120ms 保持平滑退场叠化融入待机');

        // Controller 无限时长双膝跪地永不自动过期校验 + desk-pet.js 源码关键接线断言
        const cKneel = new Pet.Controller('squirrel');
        cKneel.dur = { kneelApologize: Infinity, kneelForgive: 31 };
        cKneel.trigger('kneelApologize');
        for (let i = 0; i < 200; i++) cKneel.tick({ state: 'work', quota: 80, mood: 'ok', tasks: 2, mini: false, fidget: true }, tc + 21000 + i * 100);
        assert.equal(cKneel.action, 'kneelApologize', 'kneelApologize 设为 Infinity 后永不自动过期，持续锁定直到原谅');
        assert.ok(Pet.LABELS.kneelApologize && Pet.LABELS.kneelForgive && Pet.LABELS.shoulderL && Pet.LABELS.groinGuard && Pet.LABELS.kneeDropL, 'pet-engine.js LABELS 补齐 Batch-6A 动作中文标签');
        const dpSrcBatch6 = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'desk-pet.js'), 'utf8');
        assert.ok(dpSrcBatch6.includes('function enterKneelApologize') && dpSrcBatch6.includes('function forgiveKneel') && dpSrcBatch6.includes('function inKneelHeadZone'), 'desk-pet.js 具备双膝跪地最高优先级锁定与低位头顶原谅起身');
        assert.ok(dpSrcBatch6.includes('function triggerKneeDoubleClick') && dpSrcBatch6.includes('function inKneeZone') && dpSrcBatch6.includes('KNEE_QTE_MS'), 'desk-pet.js 具备左右膝盖独立双击 2 秒追击 QTE');
        assert.ok(dpSrcBatch6.includes('function inShoulderZone') && dpSrcBatch6.includes('function inGroinZone') && dpSrcBatch6.includes('BOTTOM_INTERACT_CLIPS'), 'desk-pet.js 具备左右肩推背、护裆拒绝热区与贴底边上半身互动解锁');

        // Stage A 引擎级无缝衔接回归：呼吸相位对齐 0.30 + 零跳变续播 + Hub-and-Spoke 声明式桥梁路由 + 苹果级中途打断 + 状态级片段 + 拉链/摸头/工作三联接线
        const brModel = makeModel(true, 20, FIX9_EXTRA);
        const brCtrl = new L2D.Live2dController(brModel, { config: { model: '', mode: 'full', eyeBlink: true, breath: true }, expressions: {}, motions: {} });
        const brVal = (id) => brModel.vals[brModel.idx(id)];
        const brView = new L2D.Live2dView(fakeCanvas);
        brView.gl = { isContextLost: () => false };
        brView.model = brModel;
        brView.ctrl = brCtrl;
        brView.status = 'ready';
        const mkClip = (key, durMs, extra = {}) => ({
          key, mime: 'video/webm', url: '', video: makeMockVideo(durMs / 1000), img: null, tex: { mock: key },
          durationMs: durMs, stillMs: Math.round(durMs * 0.5), naturalDurationMs: durMs,
          ready: true, failed: false, lastFrameTime: -1, uploaded: true, hasFrame: true, ...extra,
        });
        for (const [k, d, ex] of [
          ['celebrate', 2600, {}],
          ['warmup', 3567, {}],
          ['shoulderL', 2500, {}],
          ['work1', 6000, { loop: true, bottomShow: 0.587 }],
          ['work2', 4058, { loop: true, bottomShow: 0.587 }],
          ['think', 4324, { loop: true, bottomShow: 0.587 }],
          ['workIn', 1400, { bottomShow: 0.587 }],
          ['workOut', 1400, { bottomShow: 0.587 }],
          ['workToThink', 1200, { bottomShow: 0.587 }],
          ['thinkToWork', 1200, { bottomShow: 0.587 }],
          ['thinkOut', 1400, { bottomShow: 0.587 }],
          ['workError', 3400, { bottomShow: 0.587 }],
          ['workWait', 3400, { bottomShow: 0.587 }],
          ['kneeDropL', 3000, {}],
          ['kneeDropLToApologize', 1200, {}],
          ['kneelApologize', 5250, { loop: true }],
          ['kneelForgive', 3000, {}],
          ['chestGuard', 3500, {}],
          ['chestGuardToEndure', 2000, {}],
          ['chestEndure', 3300, {}],
          ['zipperResist', 3000, {}],
          ['zipperResistToReveal', 2000, {}],
          ['zipperReveal', 3400, {}],
          ['headPat', 2800, {}],
          ['sleepIn', 2000, {}],
          ['sleepOut', 2000, {}],
          ['tight', 3000, { loop: true }],
          ['empty', 3000, { loop: true }],
          ['doze', 3000, { loop: true }],
        ]) brView.actionClips.set(k, mkClip(k, d, ex));

        // 1) 呼吸相位对齐：从吸气高点（ParamBreath > 0.85）切入 celebrate，片段期间锁死 0.30 且保持睁眼，退回 idle 首帧平滑延续 0.30 无垂直跳变
        let tb = 300000;
        for (let i = 0; i <= 50; i++) { tb += 16; brView.step(tb, { state: 'idle' }); }
        assert.ok(brVal('ParamBreath') > 0.8, `预热 800ms 处于吸气高点（实得 ${brVal('ParamBreath').toFixed(3)}）`);
        brCtrl.eyeOpen = 0.2;
        tb += 16; brView.step(tb, { state: 'idle', action: 'celebrate', actionSerial: 901 });
        for (let i = 0; i < 8; i++) { tb += 16; brView.step(tb, { state: 'idle', action: 'celebrate', actionSerial: 901 }); }
        assert.ok(Math.abs(brVal('ParamBreath') - 0.30) < 0.01, `动作片段期间底层呼吸精确锁定至 0.30 锚点（实得 ${brVal('ParamBreath').toFixed(4)}）`);
        assert.equal(brCtrl.eyeOpen, 1, '动作片段期间保持睁眼防止 120ms 退场叠化与随机眨眼重影');
        tb += 2380; brView.step(tb, { state: 'idle', action: 'celebrate', actionSerial: 901 });
        assert.ok(Math.abs(brVal('ParamBreath') - 0.30) < 0.005, '退场叠化窗口底层呼吸稳锁 0.30');
        tb += 200; brView.step(tb, { state: 'idle' });
        assert.ok(Math.abs(brVal('ParamBreath') - 0.30) < 0.03, `退场回 Live2D idle 首帧无缝从 0.30 延续自然呼吸无跳变（实得 ${brVal('ParamBreath').toFixed(4)}）`);

        // 2) Hub-and-Spoke 工作桥梁队列：idle -> [workIn] -> work1 -> [workToThink] -> think -> [thinkToWork] -> work1 -> [workOut 1.6x] -> shoulderL -> [workIn] -> work1
        tb += 32; brView.step(tb, { state: 'work', phase: 'tool', tasks: 1 });
        assert.equal(brView.activeClipInfo()?.action, 'workIn', 'idle -> work1 自动注入 workIn 掏电脑桥梁');
        assert.equal(brView.activeClipInfo()?.bridge, true);
        assert.equal(brView.isClipPending(), true, '桥梁播放期间 isClipPending 为 true');
        tb += 1300; brView.step(tb, { state: 'work', phase: 'tool', tasks: 1 });
        assert.equal(brView.activeClipInfo()?.mix, 1, 'workIn 末尾衔接 work1 不淡出到无电脑待机');
        tb += 120; brView.step(tb, { state: 'work', phase: 'tool', tasks: 1 });
        assert.equal(brView.activeClipInfo()?.action, 'work1', 'workIn 结束后直切 work1 循环');
        assert.equal(brView.activeClipInfo()?.mix, 1);

        tb += 500; brView.step(tb, { state: 'work', phase: 'thinking', tasks: 1 });
        assert.equal(brView.activeClipInfo()?.action, 'workToThink', 'work1 -> think 自动注入 workToThink 桥梁');
        tb += 1250; brView.step(tb, { state: 'work', phase: 'thinking', tasks: 1 });
        assert.equal(brView.activeClipInfo()?.action, 'think', 'workToThink 结束后直切 think');

        tb += 400; brView.step(tb, { state: 'work', phase: 'tool', tasks: 1 });
        assert.equal(brView.activeClipInfo()?.action, 'thinkToWork', 'think -> work1 自动注入 thinkToWork 桥梁');
        tb += 1250; brView.step(tb, { state: 'work', phase: 'tool', tasks: 1 });
        assert.equal(brView.activeClipInfo()?.action, 'work1', 'thinkToWork 结束后直切 work1');

        // 工作位直接切 workError / workWait（同锚点 07 零桥梁直切）且支持底边 bottomShow=0.587
        tb += 200; brView.step(tb, { state: 'work', phase: 'tool', tasks: 1, action: 'workError', actionSerial: 902 });
        assert.equal(brView.activeClipInfo()?.action, 'workError', 'work1 -> workError 同锚点 07 零桥梁直切');
        assert.equal(brView.activeClipInfo()?.mix, 1);
        assert.equal(brView.workClipBottomShow({ action: 'workError' }), 0.587);
        assert.equal(brView.allowsBottomActionClip('workError'), true);
        assert.equal(brView.allowsBottomActionClip('workWait'), true);
        assert.equal(brView.allowsBottomActionClip('headPat'), true);
        assert.equal(brView.allowsBottomActionClip('zipperResistToReveal'), true);
        tb += 200; brView.step(tb, { state: 'work', phase: 'tool', tasks: 1 });
        assert.equal(brView.activeClipInfo()?.action, 'work1', 'workError 结束后平滑回 work1');

        // 工作态中途被推肩打断：自动 1.6x 快播 workOut 收电脑回 01 -> 直切 shoulderL -> 结束后若仍在工作自动播 workIn 回 work1
        tb += 300; brView.step(tb, { state: 'work', phase: 'tool', tasks: 1, action: 'shoulderL', actionSerial: 903 });
        assert.equal(brView.activeClipInfo()?.action, 'workOut', '工作态点击推肩自动先播 workOut 收起笔电');
        assert.equal(brView.actionClips.get('workOut').video.playbackRate, 1.6, '打断收电脑自动以 1.6x 干脆快播');
        assert.equal(brView.isClipPending(), true, '收电脑桥梁期间保住 shoulderL 动作时长');
        tb += 900; brView.step(tb, { state: 'work', phase: 'tool', tasks: 1, action: 'shoulderL', actionSerial: 903 });
        assert.equal(brView.activeClipInfo()?.action, 'shoulderL', 'workOut 1.6x 播完后直切 shoulderL');
        assert.equal(brView.activeClipInfo()?.mix, 1, 'workOut -> shoulderL 零闪回直切');

        // 3) 苹果级中途打断机制：前半程短程平滑淡回 01（55..90ms）；后半程最高 3.2x 加速收束至末帧 01
        tb += 100; brView.step(tb, { state: 'idle' }); // reset cleanly
        brView._poseAnchor = '01'; brView._clearTransitions(); brView._pauseActiveClip();
        tb += 100; brView.step(tb, { state: 'idle', action: 'warmup', actionSerial: 910 });
        tb += 600; brView.step(tb, { state: 'idle', action: 'warmup', actionSerial: 910 }); // 17% 前半程
        tb += 16; brView.step(tb, { state: 'idle', action: 'shoulderL', actionSerial: 911 });
        assert.equal(brView.activeClipInfo()?.action, 'warmup', '前半程中途打断不瞬切，先短程平滑回 01');
        assert.equal(brView.activeClipInfo()?.windDown, true);
        assert.equal(brView.isClipPending(), true);
        tb += 100; brView.step(tb, { state: 'idle', action: 'shoulderL', actionSerial: 911 });
        assert.equal(brView.activeClipInfo()?.action, 'shoulderL', '短程回正完成后立即启动新动作 shoulderL');

        brView._poseAnchor = '01'; brView._clearTransitions(); brView._pauseActiveClip();
        tb += 100; brView.step(tb, { state: 'idle', action: 'warmup', actionSerial: 912 });
        tb += 2800; brView.step(tb, { state: 'idle', action: 'warmup', actionSerial: 912 }); // 78% 后半程，余 767ms
        tb += 16; brView.step(tb, { state: 'idle', action: 'shoulderL', actionSerial: 913 });
        assert.equal(brView.activeClipInfo()?.action, 'warmup', '后半程中途打断加速收束至末帧 01');
        assert.equal(brView.activeClipInfo()?.windDown, true);
        assert.ok(brView.actionClips.get('warmup').video.playbackRate >= 1.8 && brView.actionClips.get('warmup').video.playbackRate <= 3.2, '后半程收束倍率落在 1.8x..3.2x');
        tb += 320; brView.step(tb, { state: 'idle', action: 'shoulderL', actionSerial: 913 });
        assert.equal(brView.activeClipInfo()?.action, 'shoulderL', '后半程加速落稳 01 后无缝衔接 shoulderL');

        // 4) 站姿 <-> 趴地深睡桥梁（sleepIn / sleepOut）底层同步切换 Live2D sleep 姿态 + Stage C 状态级片段路由（tight/empty/doze）
        brView._poseAnchor = '01'; brView._clearTransitions(); brView._pauseActiveClip();
        tb += 100; brView.step(tb, { state: 'sleep' });
        assert.equal(brView.activeClipInfo()?.action, 'sleepIn', '进入深睡自动注入 sleepIn 桥梁');
        tb += 1900; brView.step(tb, { state: 'sleep' });
        assert.equal(brVal('ParamSleepMode'), 1, 'sleepIn 退场最后 140ms 底层 Live2D 已切入趴地深睡防站姿闪回');
        tb += 150; brView.step(tb, { state: 'sleep' });
        assert.equal(brView.activeClipInfo(), null, 'sleepIn 完成后落稳 Live2D 真实深睡');
        assert.equal(brView._poseAnchor, '18');
        tb += 200; brView.step(tb, { state: 'idle' });
        assert.equal(brView.activeClipInfo()?.action, 'sleepOut', '离睡自动注入 sleepOut 爬起桥梁');
        assert.equal(brVal('ParamSleepMode'), 1, 'sleepOut 入场首 100ms 底层保持深睡无缝叠化');
        tb += 1920; brView.step(tb, { state: 'idle' });
        assert.equal(brVal('ParamSleepMode'), 0, 'sleepOut 退场窗底层回站姿并锁呼吸 0.30');
        assert.ok(Math.abs(brVal('ParamBreath') - 0.30) < 0.01);
        tb += 150; brView.step(tb, { state: 'idle' });
        assert.equal(brView._poseAnchor, '01');

        assert.equal(brView._resolveStateClipKey({ state: 'doze' }), 'doze', 'Stage C 支持状态级 doze 透明片段');
        assert.equal(brView._resolveStateClipKey({ state: 'idle', mood: 'empty' }), 'empty', 'Stage C 支持状态级 empty 透明片段');
        assert.equal(brView._resolveStateClipKey({ state: 'idle', mood: 'tight', nervous: true }), 'tight', 'Stage C 支持状态级 tight 透明片段');

        // 4b) flop / wake 原生动作持续吸收（含 wake 跨过 45% 不自毁 + 真实 Controller.rouse() 唤醒走 sleepOut 不跳站姿）
        brView.resetTransitions();
        tb += 100; brView.step(tb, { state: 'idle', action: 'flop', actionSerial: 915 });
        assert.equal(brView.activeClipInfo()?.action, 'sleepIn', 'flop 触发时无感吸收为 sleepIn 桥梁');
        tb += 650; brView.step(tb, { state: 'sleep', action: '' });
        assert.equal(brView.activeClipInfo()?.action, 'sleepIn', 'flop 到期转 sleep 持续续播 sleepIn 不重启');
        assert.ok((brView.activeClipInfo()?.elapsedMs || 0) >= 600, 'sleepIn 进度连续未重置');
        tb += 1400; brView.step(tb, { state: 'sleep' });
        assert.equal(brView._poseAnchor, '18');
        // 真实 App 中 isClipPending() 会让 wake 在整个 sleepOut 期间保持激活（跨过 45% / 900ms 绝不可中途自毁）
        tb += 100; brView.step(tb, { state: 'idle', action: 'wake', actionSerial: 916 });
        assert.equal(brView.activeClipInfo()?.action, 'sleepOut', '深睡 wake 无感吸收为 sleepOut 桥梁');
        tb += 1000; brView.step(tb, { state: 'idle', action: 'wake', actionSerial: 916 });
        assert.equal(brView.activeClipInfo()?.action, 'sleepOut', 'wake 持续激活跨过 45% 锚点更新后仍持续播完 sleepOut 不中途自毁');
        tb += 1050; brView.step(tb, { state: 'idle', action: 'wake', actionSerial: 916 });
        assert.equal(brView.activeClipInfo(), null, 'sleepOut 完成后同 serial wake 静默落回 idle 不重播原生揉眼');
        assert.equal(brView._poseAnchor, '01');

        // 真实 Controller.rouse() 在无 startle 片段时从 18 唤醒也会先播 sleepOut（绝不因 reqAction && !actionClip 硬切）
        brView.resetTransitions();
        tb += 100; brView.step(tb, { state: 'sleep' });
        tb += 2050; brView.step(tb, { state: 'sleep' });
        assert.equal(brView._poseAnchor, '18');
        const cRouse = new Pet.Controller('squirrel');
        cRouse.drowse = 'asleep';
        cRouse.rouse();
        assert.equal(cRouse.action, 'startle');
        tb += 16; brView.step(tb, { state: cRouse.stateOf({ state: 'idle' }), action: cRouse.action, actionSerial: cRouse.serial });
        assert.equal(brView.activeClipInfo()?.action, 'sleepOut', '无 startle 片段时从深睡惊醒仍先播 sleepOut 爬起不硬切');

        // 4c) 工作态被无片段原生动作（poke）打断仍先播 1.6x workOut 收笔电；待机片段被 noteInput(action='') 打断也走苹果式平滑收束
        brView.resetTransitions();
        tb += 100; brView.step(tb, { state: 'work', phase: 'tool', tasks: 1 });
        tb += 1450; brView.step(tb, { state: 'work', phase: 'tool', tasks: 1 });
        assert.equal(brView.activeClipInfo()?.action, 'work1');
        tb += 100; brView.step(tb, { state: 'work', phase: 'tool', tasks: 1, action: 'poke', actionSerial: 918 });
        assert.equal(brView.activeClipInfo()?.action, 'workOut', '工作态被原生 poke 打断也先 1.6x 收起笔电，不硬切横跳');
        assert.equal(brView.actionClips.get('workOut').video.playbackRate, 1.6);

        brView.resetTransitions();
        tb += 100; brView.step(tb, { state: 'idle', action: 'warmup', actionSerial: 919 });
        tb += 1000; brView.step(tb, { state: 'idle', action: 'warmup', actionSerial: 919 });
        tb += 16; brView.step(tb, { state: 'idle', action: '' });
        assert.equal(brView.activeClipInfo()?.action, 'warmup', '待机小动作中途被 noteInput 清空时走苹果式平滑回正不 1 帧硬切');
        assert.equal(brView.activeClipInfo()?.windDown, true);

        // 4d) 多步桥梁尾队列变更即时裁切（idle->think 中途改 work1 不再多余播 workToThink）+ 起步早打断 01 桥梁 55-85ms 瞬收不白等 2.2s
        brView.resetTransitions();
        tb += 100; brView.step(tb, { state: 'work', phase: 'thinking', tasks: 1 });
        assert.equal(brView.activeClipInfo()?.action, 'workIn');
        assert.equal(brView._bridgeQueue.length, 2, 'idle -> think 初始排入 [workIn, workToThink]');
        tb += 500; brView.step(tb, { state: 'work', phase: 'tool', tasks: 1 });
        assert.equal(brView._bridgeQueue.length, 1, '中途目标改为 work1 立即裁掉过期尾桥 workToThink');
        tb += 950; brView.step(tb, { state: 'work', phase: 'tool', tasks: 1 });
        assert.equal(brView.activeClipInfo()?.action, 'work1', 'workIn 完成后直接进入 work1，不再多播 workToThink');

        brView.resetTransitions();
        tb += 100; brView.step(tb, { state: 'work', phase: 'tool', tasks: 1 });
        tb += 150; brView.step(tb, { state: 'work', phase: 'tool', tasks: 1, action: 'shoulderL', actionSerial: 924 });
        assert.equal(brView.activeClipInfo()?.windDown, true, 'workIn 起步 150ms 被 shoulderL 打断直接转短程淡回 01，不等 2.2s');
        assert.equal(brView._bridgeQueue.length, 0);
        tb += 100; brView.step(tb, { state: 'work', phase: 'tool', tasks: 1, action: 'shoulderL', actionSerial: 924 });
        assert.equal(brView.activeClipInfo()?.action, 'shoulderL', '起步早打断 ~100ms 内即无缝启动 shoulderL');

        // 4e) 后半程 accel windDown 末尾平滑叠化（不 1.0 -> 0.0 硬断）
        brView.resetTransitions();
        tb += 100; brView.step(tb, { state: 'idle', action: 'warmup', actionSerial: 925 });
        tb += 2800; brView.step(tb, { state: 'idle', action: 'warmup', actionSerial: 925 });
        tb += 16; brView.step(tb, { state: 'idle', action: 'shoulderL', actionSerial: 926 });
        assert.equal(brView.activeClipInfo()?.windDown, true);
        tb += 215; brView.step(tb, { state: 'idle', action: 'shoulderL', actionSerial: 926 });
        const accTailMix = brView.activeClipInfo()?.mix ?? 1;
        assert.ok(accTailMix < 0.95 && accTailMix > 0.01, `后半程 accel 收束末尾平滑叠化（实得 mix=${accTailMix}）`);

        // hardBypass（拖拽）立即清空进行中的桥梁队列不阻塞交互
        brView.resetTransitions();
        tb += 100; brView.step(tb, { state: 'work', phase: 'tool', tasks: 1 });
        assert.equal(brView.activeClipInfo()?.action, 'workIn');
        tb += 200; brView.step(tb, { state: 'work', action: 'drag', actionSerial: 917 });
        assert.equal(brView.activeClipInfo(), null, 'drag hardBypass 立即打断并清空工作桥梁');
        assert.equal(brView._bridgeQueue.length, 0);

        // 旧包无桥梁片段时 100% 向下兼容（resolveBridgeSequence 返回空数组）
        const legacyView = new L2D.Live2dView(fakeCanvas);
        legacyView.actionClips.set('work1', mkClip('work1', 6000, { loop: true }));
        assert.deepEqual(legacyView.resolveBridgeSequence('01', '07'), []);
        assert.deepEqual(legacyView.resolveBridgeSequence('07', '01'), []);
        assert.deepEqual(legacyView.resolveBridgeSequence('01', '18'), []);

        // 4f) 片段切换不突变：旧画面定格到新片段首帧就绪再叠化；淡入从就绪算起；放不了片段的贴边动作按原生时长
        {
          const fv = new L2D.Live2dView(null);
          fv.canvas = { width: 288, height: 224 };
          let copies = 0;
          fv.gl = new Proxy({ isContextLost: () => false, copyTexImage2D: () => { copies++; }, createTexture: () => ({}) }, { get: (t, k) => (k in t ? t[k] : () => undefined) });
          fv.model = brModel;
          fv.ctrl = new L2D.Live2dController(brModel, { config: { model: '', mode: 'full', eyeBlink: true, breath: true }, expressions: {}, motions: {} });
          fv.status = 'ready';
          const captured = [];
          fv._renderPass = () => { captured.push({ clip: fv._clipPlay?.action || '', laptop: fv._workLaptopActive }); return true; };
          fv._drawFade = () => undefined;
          for (const [k, d, ex] of [['think', 4324, { loop: true }], ['thinkOut', 1400, {}], ['celebrate', 2600, {}], ['warmup', 3567, {}]]) fv.actionClips.set(k, mkClip(k, d, ex));
          let tf = 9e6;
          const go = (ms, o) => { tf += ms; fv.step(tf, o); fv.render('all'); };
          const slow = (k) => { const c = fv.actionClips.get(k); c.video.readyState = 1; c.ready = false; c.tex = null; c.hasFrame = false; return c; };

          // think 还没解出首帧就结束思考：没有旧纹理可垫，仍要定格旧画面，不能露出站姿底模
          fv._poseAnchor = '08';
          go(0, { state: 'work', phase: 'thinking', tasks: 1 });
          Object.assign(fv.actionClips.get('think'), { tex: null, hasFrame: false });
          const out = slow('thinkOut');
          copies = 0; captured.length = 0;
          go(16, { state: 'idle' });
          assert.equal(fv.activeClipInfo()?.action, 'thinkOut');
          assert.equal(copies, 1, '切换时拷一次旧画面');
          assert.equal(captured[0].clip, 'think', '拷的是切换前的画面');
          assert.equal(fv._fade.at, -1, '新片段没就绪：旧画面保持不透明');
          go(400, { state: 'idle' });
          assert.equal(fv._fade.at, -1);
          assert.equal(copies, 1, '等待期间不重复拷');
          assert.equal(fv.isClipPending(), true, '片段加载期间动作计时不走');
          out.video.readyState = 4;
          go(16, { state: 'idle' });
          assert.equal(fv._fade.at, tf, '首帧就绪才开始淡出');
          assert.equal(fv.isBlending(), true, '叠化期间不降帧');
          go(150, { state: 'idle' });
          assert.equal(fv._fade, null, '叠化结束即释放');

          // 从站姿入场的片段加载了 300ms：淡入从就绪算起，不从 0 直接跳到 1
          fv.resetTransitions(); go(600, { state: 'idle' });
          const wu = slow('warmup');
          go(16, { state: 'idle', action: 'warmup', actionSerial: 41 });
          go(300, { state: 'idle', action: 'warmup', actionSerial: 41 });
          assert.equal(fv.activeClipInfo().mix, 0);
          wu.video.readyState = 4;
          go(16, { state: 'idle', action: 'warmup', actionSerial: 41 });
          assert.ok(fv.activeClipInfo().mix < 0.1, '就绪第一帧从接近 0 开始淡入');
          go(40, { state: 'idle', action: 'warmup', actionSerial: 41 });
          assert.ok(fv.activeClipInfo().mix > 0.2 && fv.activeClipInfo().mix < 0.8);
          go(60, { state: 'idle', action: 'warmup', actionSerial: 41 });
          assert.equal(fv.activeClipInfo().mix, 1);

          // 拖起来：片段正满屏，切回底模前也要拷旧画面
          copies = 0;
          go(16, { state: 'idle', action: 'drag', actionSerial: 42 });
          assert.equal(fv.activeClipInfo(), null);
          assert.equal(copies, 1);
          // 减少动态效果：不叠化
          fv._fade = null; copies = 0;
          go(16, { state: 'idle', action: 'warmup', actionSerial: 43, reducedMotion: true });
          go(16, { state: 'idle', reducedMotion: true });
          assert.equal(copies, 0);

          // 左右屏边的工作态：反应片段放完、动作还没清掉时，底模保持正面，不提前切回门框探头
          fv.resetTransitions(); fv._workLaptopActive = true;
          fv.actionClips.set('work1', mkClip('work1', 6000, { loop: true }));
          const side = { state: 'work', phase: 'tool', tasks: 1, miniEdge: 'left', action: 'celebrate', actionSerial: 44 };
          go(100, side); go(2700, side); go(16, side);
          assert.equal(fv.activeClipInfo()?.exited, true);
          assert.equal(fv.ctrl.miniEdge, '', '放完后不闪门框姿势');

          assert.equal(fv.playsActionClip('celebrate', '', false), true);
          assert.equal(fv.playsActionClip('celebrate', 'bottom', true), false, '贴底边的庆祝走原生动作');
          assert.equal(fv.playsActionClip('celebrate', 'left', true), true);
          fv._workLaptopActive = false;
          assert.equal(fv.playsActionClip('celebrate', 'left', false), false);
          assert.equal(fv.playsActionClip('celebrate', 'top', true), false);
        }

        // 5) 双膝追击/摸胸/拉链自动桥梁 & desk-pet / pet-engine 新接线断言
        brView._poseAnchor = '01'; brView._clearTransitions(); brView._pauseActiveClip();
        tb += 100; brView.step(tb, { state: 'idle', action: 'kneeDropL', actionSerial: 920 });
        tb += 500; brView.step(tb, { state: 'idle', action: 'kneelApologize', actionSerial: 921 });
        assert.equal(brView.activeClipInfo()?.action, 'kneeDropLToApologize', 'kneeDropL -> kneelApologize 自动路由 11->09 专用过渡桥梁');
        tb += 1250; brView.step(tb, { state: 'idle', action: 'kneelApologize', actionSerial: 921 });
        assert.equal(brView.activeClipInfo()?.action, 'kneelApologize', '桥梁完成后零闪回直切 kneelApologize');

        // 拉链锚点契约（与 chestGuard/chestGuardToEndure/chestEndure 对称）：
        // 1) 播中二击（<=72%）：zipperResist (01->13->01) 峰值 13 直切 zipperResistToReveal (13->14->01) 零闪回；
        // 2) 窗口内延迟二击：从站姿 01 触发独立 zipperReveal (01->14->01) 平滑叠化入场无硬切，且中途可平滑打断。
        assert.deepEqual(L2D.CLIP_ANCHORS.zipperResist, { start: '01', end: '01', mid: '13', group: 'zipper' });
        assert.deepEqual(L2D.CLIP_ANCHORS.zipperResistToReveal, { start: '13', end: '01', group: 'zipper', bridge: true });
        assert.deepEqual(L2D.CLIP_ANCHORS.zipperReveal, { start: '01', end: '01', mid: '14', group: 'zipper' });
        assert.equal(L2D.CLIP_BRIDGES['13->14'], undefined, '13->14 已由单一拼接桥 zipperResistToReveal (13->01) 承担，移除冗余路由');

        brView._poseAnchor = '01'; brView._clearTransitions(); brView._pauseActiveClip();
        tb += 100; brView.step(tb, { state: 'idle', action: 'zipperResist', actionSerial: 922 });
        tb += 500; brView.step(tb, { state: 'idle', action: 'zipperResist', actionSerial: 922 });
        tb += 16; brView.step(tb, { state: 'idle', action: 'zipperResistToReveal', actionSerial: 923 });
        assert.equal(brView.activeClipInfo()?.action, 'zipperResistToReveal', '播中二击从 zipperResist 峰值 13 直切 zipperResistToReveal (13->01)');
        assert.equal(brView.activeClipInfo()?.mix, 1, '同组 directSwap 零闪回直切 zipperResistToReveal');
        assert.equal(brView._bridgeQueue.length, 0, '单一拼接桥直播无需再排额外桥梁');
        tb += 1000; brView.step(tb, { state: 'idle', action: 'zipperResistToReveal', actionSerial: 923 });
        assert.equal(brView._poseAnchor, '01', 'zipperResistToReveal 过半后落稳 01 锚点');
        tb += 940; brView.step(tb, { state: 'idle', action: 'zipperResistToReveal', actionSerial: 923 });
        const zrExitMix = brView.activeClipInfo()?.mix ?? 1;
        assert.ok(zrExitMix < 0.99 && zrExitMix > 0, `zipperResistToReveal 末 120ms 平滑退回站姿 01（实得 mix=${zrExitMix}）`);
        tb += 120; brView.step(tb, { state: 'idle', action: '' });
        assert.equal(brView.activeClipInfo(), null, 'zipperResistToReveal 完成后干净落回 Live2D 01');
        assert.equal(brView._poseAnchor, '01');

        // 延迟二击（12s 窗口内回到 01 后再点拉链）：独立播放 zipperReveal (01->14->01) 无硬切
        tb += 200; brView.step(tb, { state: 'idle', action: 'zipperReveal', actionSerial: 924 });
        assert.equal(brView.activeClipInfo()?.action, 'zipperReveal', '站姿 01 延迟二击直接播独立 zipperReveal (01->01)');
        assert.equal(brView._bridgeQueue.length, 0, '01 -> zipperReveal 锚点一致不注入冗余桥梁');
        assert.equal(brView.activeClipInfo()?.mix, 0, '从站姿 01 入场走 80ms 平滑叠化而非硬切');
        tb += 100; brView.step(tb, { state: 'idle', action: 'zipperReveal', actionSerial: 924 });
        assert.equal(brView.activeClipInfo()?.action, 'zipperReveal');
        assert.equal(brView.activeClipInfo()?.mix, 1, 'zipperReveal 100ms 后进入满不透明度');
        tb += 400; brView.step(tb, { state: 'idle', action: 'zipperReveal', actionSerial: 924 });
        tb += 16; brView.step(tb, { state: 'idle', action: 'shoulderL', actionSerial: 925 });
        assert.equal(brView.activeClipInfo()?.action, 'zipperReveal', 'zipperReveal (01->01) 前半程被打断同样走苹果式平滑退场');
        assert.equal(brView.activeClipInfo()?.windDown, true);

        // 晚段续排：
        // (a) 若在前段尚未退至 mix=0 时直切（例如 2900ms 尾窗），保持 directSwap mix=1；
        brView.resetTransitions();
        tb += 100; brView.step(tb, { state: 'idle', action: 'zipperResist', actionSerial: 926 });
        tb += 2900; brView.step(tb, { state: 'idle', action: 'zipperResist', actionSerial: 926 });
        tb += 120; brView.step(tb, { state: 'idle', action: 'zipperReveal', actionSerial: 927 });
        assert.equal(brView.activeClipInfo()?.action, 'zipperReveal', 'zipperResist 晚段收尾续排直接进入 zipperReveal');
        assert.equal(brView.activeClipInfo()?.mix, 1);

        // (b) 真实 60fps + 10Hz Controller 时序：zipperResist 播满 3000ms 退至 mix=0（clipExited=true 回站姿 01）后 100ms 才出队 zipperReveal，
        // 必须走 80ms 平滑淡入而非从 mix=0 一帧硬跳 mix=1，且不残留旧纹理 holdAction
        brView.resetTransitions();
        tb += 100; brView.step(tb, { state: 'idle', action: 'zipperResist', actionSerial: 928 });
        tb += 3020; brView.step(tb, { state: 'idle', action: 'zipperResist', actionSerial: 928 });
        assert.equal(brView.activeClipInfo()?.mix, 0, 'zipperResist 满时长后已平滑退至 mix=0 回到站姿 01');
        tb += 80; brView.step(tb, { state: 'idle', action: 'zipperReveal', actionSerial: 929 });
        assert.equal(brView.activeClipInfo()?.action, 'zipperReveal', '已退场后队列切入 zipperReveal');
        assert.equal(brView.activeClipInfo()?.mix, 0, 'clipExited 后切入 zipperReveal 走 80ms 平滑淡入，禁止 0->1 单帧硬跳');
        assert.equal(brView._clipPlay?.directSwap, false);
        assert.equal(brView._clipPlay?.holdAction, '');
        tb += 100; brView.step(tb, { state: 'idle', action: 'zipperReveal', actionSerial: 929 });
        assert.equal(brView.activeClipInfo()?.mix, 1, 'zipperReveal 100ms 后达满不透明度');

        // 桥梁直切片段（zipperResistToReveal 13->01 / chestGuardToEndure 19->01）前半程（含 <160ms 起手与 25% 中段）被其他动作或 noteInput(action='') 打断：
        // 必须走苹果式平滑退场 windDown 而非 1 帧硬断回站姿 01
        for (const [startAct, bridgeAct, s1, s2, s3] of [
          ['zipperResist', 'zipperResistToReveal', 930, 931, 932],
          ['chestGuard', 'chestGuardToEndure', 933, 934, 935],
        ]) {
          brView.resetTransitions();
          tb += 100; brView.step(tb, { state: 'idle', action: startAct, actionSerial: s1 });
          tb += 500; brView.step(tb, { state: 'idle', action: startAct, actionSerial: s1 });
          tb += 16; brView.step(tb, { state: 'idle', action: bridgeAct, actionSerial: s2 });
          tb += 500; brView.step(tb, { state: 'idle', action: bridgeAct, actionSerial: s2 }); // 25% < 45%
          tb += 16; brView.step(tb, { state: 'idle', action: 'shoulderL', actionSerial: s3 });
          assert.equal(brView.activeClipInfo()?.action, bridgeAct, `${bridgeAct} 前半程(25%)被 shoulderL 打断先平滑 windDown 不 1 帧硬切`);
          assert.equal(brView.activeClipInfo()?.windDown, true);
          tb += 100; brView.step(tb, { state: 'idle', action: 'shoulderL', actionSerial: s3 });
          assert.equal(brView.activeClipInfo()?.action, 'shoulderL', `${bridgeAct} windDown 完成后无缝衔接 shoulderL`);

          // 起手 50ms（<160ms）被 noteInput(action='') 打断同样走 fade windDown
          brView.resetTransitions();
          tb += 100; brView.step(tb, { state: 'idle', action: startAct, actionSerial: s1 + 10 });
          tb += 500; brView.step(tb, { state: 'idle', action: startAct, actionSerial: s1 + 10 });
          tb += 16; brView.step(tb, { state: 'idle', action: bridgeAct, actionSerial: s2 + 10 });
          tb += 50; brView.step(tb, { state: 'idle', action: bridgeAct, actionSerial: s2 + 10 });
          tb += 16; brView.step(tb, { state: 'idle', action: '' });
          assert.equal(brView.activeClipInfo()?.action, bridgeAct, `${bridgeAct} 起手 50ms 被清空动作时走 fade windDown 不 1 帧闪失`);
          assert.equal(brView.activeClipInfo()?.windDown, true);
        }

        // 真实执行 renderer/desk-pet.js 中的 triggerZipperTouch / triggerChestTouch（接真实 Controller + Live2dView）：
        // 覆盖：首击/播中<=72%直切/三击续排/12s窗口延迟二击/超窗复位/>72%晚段续排/workOut未播完时连点防 01->13/19 硬切/残缺片段包降级
        const extractFnSrc = (src, name) => {
          const start = src.indexOf(`function ${name}(`);
          assert.ok(start >= 0, `desk-pet.js 缺少 ${name}`);
          let depth = 0, i = src.indexOf('{', start);
          for (; i < src.length; i++) {
            if (src[i] === '{') depth++;
            else if (src[i] === '}') { if (--depth === 0) return src.slice(start, i + 1); }
          }
          throw new Error(`无法解析 ${name} 函数体`);
        };
        const vm = require('node:vm');
        const makeTouchHarness = (viewInst) => {
          const c = new Pet.Controller('squirrel');
          c.dur = {};
          for (const [k, ms] of Object.entries(viewInst.actionClipDurations())) {
            c.dur[k] = Math.max(6, Math.ceil(ms / 100) + 1);
          }
          const sandbox = {
            live2dView: viewInst,
            ctl: c,
            ZIPPER_YIELD_MS: 12000,
            CHEST_YIELD_MS: 15000,
            zipperYieldUntil: 0,
            chestYieldUntil: 0,
            canZipperTouch: () => Boolean(viewInst.hasActionClip('zipperResist') || viewInst.hasActionClip('zipperReveal')),
            canChestTouch: () => Boolean(viewInst.hasActionClip('chestGuard')),
            Math,
            Date,
          };
          const code = [
            extractFnSrc(dpSrcBatch6, 'triggerZipperTouch'),
            extractFnSrc(dpSrcBatch6, 'triggerChestTouch'),
            '({ triggerZipperTouch, triggerChestTouch, getZipperUntil: () => zipperYieldUntil, getChestUntil: () => chestYieldUntil, resetYields: () => { zipperYieldUntil = 0; chestYieldUntil = 0; } })',
          ].join('\n');
          return { ctl: c, ...vm.runInNewContext(code, sandbox) };
        };

        const hFull = makeTouchHarness(brView);
        const stepHarness = (stateOpts, nowMs) => brView.step(nowMs, { ...stateOpts, action: hFull.ctl.action || '', actionSerial: hFull.ctl.serial });
        brView.resetTransitions();
        let tz = 600000;
        // (1) 首击 -> zipperResist
        assert.equal(hFull.triggerZipperTouch(tz), true);
        assert.equal(hFull.ctl.action, 'zipperResist', '真实 triggerZipperTouch 首击触发 zipperResist');
        stepHarness({ state: 'idle' }, tz);
        tz += 500; stepHarness({ state: 'idle' }, tz);
        // (2) 播中 <=72% 二击 -> 直切 zipperResistToReveal (13->01)
        assert.equal(hFull.triggerZipperTouch(tz), true);
        assert.equal(hFull.ctl.action, 'zipperResistToReveal', '真实 triggerZipperTouch 播中二击直切 zipperResistToReveal');
        assert.deepEqual([...hFull.ctl.queue], []);
        stepHarness({ state: 'idle' }, tz);
        assert.equal(brView.activeClipInfo()?.action, 'zipperResistToReveal');
        assert.equal(brView.activeClipInfo()?.mix, 1);
        // (3) 播中三击（在 zipperResistToReveal 期间）-> 续排 zipperReveal，yield 窗口覆盖剩余时长 + reveal + 12s
        tz += 400; stepHarness({ state: 'idle' }, tz);
        assert.equal(hFull.triggerZipperTouch(tz), true);
        assert.deepEqual([...hFull.ctl.queue], ['zipperReveal'], 'zipperResistToReveal 期间三击续排 zipperReveal');
        assert.ok(hFull.getZipperUntil() >= tz + 1600 + 3400 + 12000 - 20, '三击 yield 窗口包含桥梁剩余时长');
        // 播完桥梁退至 mix=0，再由 Controller 出队 zipperReveal -> 平滑 0->1 入场
        tz += 1650; stepHarness({ state: 'idle' }, tz);
        assert.equal(brView.activeClipInfo()?.mix, 0);
        for (let i = 0; i < 22 && hFull.ctl.action === 'zipperResistToReveal'; i++) {
          hFull.ctl.tick({ state: 'idle', quota: 80, mood: 'ok', tasks: 0, mini: false, fidget: false }, tz + i * 100);
        }
        assert.equal(hFull.ctl.action, 'zipperReveal', '桥梁到期后 Controller 自动出队 zipperReveal');
        tz += 50; stepHarness({ state: 'idle' }, tz);
        assert.equal(brView.activeClipInfo()?.action, 'zipperReveal');
        assert.equal(brView.activeClipInfo()?.mix, 0, '桥梁退场后出队 zipperReveal 走 80ms 平滑入场');
        // (4) 播完回到空闲 01，在 12s 窗口内延迟再点 -> 直接播独立 zipperReveal (01->01)
        hFull.ctl.action = null; hFull.ctl.queue = [];
        tz += 4000; brView.resetTransitions(); stepHarness({ state: 'idle' }, tz);
        assert.equal(hFull.triggerZipperTouch(tz), true);
        assert.equal(hFull.ctl.action, 'zipperReveal', '12s 窗口内回站姿 01 后延迟点击触发独立 zipperReveal');
        stepHarness({ state: 'idle' }, tz);
        assert.equal(brView._bridgeQueue.length, 0);
        assert.equal(brView.activeClipInfo()?.mix, 0);
        // (5) 超过 12s 窗口后点击 -> 复位回首段 zipperResist
        hFull.ctl.action = null; hFull.ctl.queue = [];
        tz = hFull.getZipperUntil() + 100; brView.resetTransitions(); stepHarness({ state: 'idle' }, tz);
        assert.equal(hFull.triggerZipperTouch(tz), true);
        assert.equal(hFull.ctl.action, 'zipperResist', '超过 12s 窗口后点击复位回首段 zipperResist');
        stepHarness({ state: 'idle' }, tz);
        // (6) 晚段 >72% 点击 zipperResist -> 不直切桥梁，队列续排 zipperReveal
        tz += 2500; stepHarness({ state: 'idle' }, tz); // 83% > 72%
        assert.equal(hFull.triggerZipperTouch(tz), true);
        assert.equal(hFull.ctl.action, 'zipperResist', '>72% 晚段不打断 zipperResist');
        assert.deepEqual([...hFull.ctl.queue], ['zipperReveal'], '>72% 晚段队列续排 zipperReveal');
        // (7) 工作态 workOut 桥梁尚未收完时连点两次拉链 / 摸胸：绝不可抢切 zipperResistToReveal (13) 或 chestGuardToEndure (19) 导致 01->13/19 硬跳！
        hFull.ctl.action = null; hFull.ctl.queue = []; hFull.resetYields();
        brView.resetTransitions();
        tz += 100; stepHarness({ state: 'work', phase: 'tool', tasks: 1 }, tz);
        tz += 1450; stepHarness({ state: 'work', phase: 'tool', tasks: 1 }, tz);
        assert.equal(brView.activeClipInfo()?.action, 'work1');
        tz += 100;
        assert.equal(hFull.triggerZipperTouch(tz), true);
        assert.equal(hFull.ctl.action, 'zipperResist');
        stepHarness({ state: 'work', phase: 'tool', tasks: 1 }, tz);
        assert.equal(brView.activeClipInfo()?.action, 'workOut', '工作态首击拉链先播 workOut 收电脑');
        tz += 150; stepHarness({ state: 'work', phase: 'tool', tasks: 1 }, tz);
        assert.equal(hFull.triggerZipperTouch(tz), true);
        assert.equal(hFull.ctl.action, 'zipperResist', 'workOut 期间二次点击绝不可在 01 之前抢切 zipperResistToReveal');
        assert.deepEqual([...hFull.ctl.queue], ['zipperReveal'], 'workOut 期间二次点击安全排队 zipperReveal');
        tz += 800; stepHarness({ state: 'work', phase: 'tool', tasks: 1 }, tz);
        assert.equal(brView.activeClipInfo()?.action, 'zipperResist', 'workOut 回到 01 后先正常播 zipperResist（零 01->13 硬跳）');

        hFull.ctl.action = null; hFull.ctl.queue = []; hFull.resetYields();
        brView.resetTransitions();
        tz += 100; stepHarness({ state: 'work', phase: 'tool', tasks: 1 }, tz);
        tz += 1450; stepHarness({ state: 'work', phase: 'tool', tasks: 1 }, tz);
        tz += 100;
        assert.equal(hFull.triggerChestTouch(tz), true);
        stepHarness({ state: 'work', phase: 'tool', tasks: 1 }, tz);
        assert.equal(brView.activeClipInfo()?.action, 'workOut');
        tz += 150; stepHarness({ state: 'work', phase: 'tool', tasks: 1 }, tz);
        assert.equal(hFull.triggerChestTouch(tz), true);
        assert.equal(hFull.ctl.action, 'chestGuard', 'workOut 期间二次点胸绝不可抢切 chestGuardToEndure 导致 01->19 硬跳');
        assert.deepEqual([...hFull.ctl.queue], ['chestEndure']);

        // (8) 残缺片段包组合兼容：仅 zipperReveal / 无桥梁包 / 无 zipperReveal 包
        const partialView = new L2D.Live2dView(fakeCanvas);
        partialView.gl = { isContextLost: () => false };
        partialView.model = brModel;
        partialView.ctrl = brCtrl;
        partialView.status = 'ready';
        partialView.actionClips.set('zipperReveal', mkClip('zipperReveal', 3400, {}));
        const hRevealOnly = makeTouchHarness(partialView);
        assert.equal(hRevealOnly.triggerZipperTouch(700000), true);
        assert.equal(hRevealOnly.ctl.action, 'zipperReveal', '仅挂载 zipperReveal 时首击直出 zipperReveal');
        partialView.actionClips.set('zipperResist', mkClip('zipperResist', 3000, {}));
        const hNoBridge = makeTouchHarness(partialView);
        assert.equal(hNoBridge.triggerZipperTouch(710000), true);
        assert.equal(hNoBridge.ctl.action, 'zipperResist');
        partialView.step(710000, { state: 'idle', action: 'zipperResist', actionSerial: hNoBridge.ctl.serial });
        partialView.step(710500, { state: 'idle', action: 'zipperResist', actionSerial: hNoBridge.ctl.serial });
        assert.equal(hNoBridge.triggerZipperTouch(710500), true);
        assert.equal(hNoBridge.ctl.action, 'zipperResist', '无桥梁包播中再点不中断 zipperResist');
        assert.deepEqual([...hNoBridge.ctl.queue], ['zipperReveal'], '无桥梁包播中再点自动排队 zipperReveal');

        assert.ok(Pet.LABELS.workIn && Pet.LABELS.workOut && Pet.LABELS.workError && Pet.LABELS.workWait && Pet.LABELS.headPat && Pet.LABELS.flexBicep && Pet.LABELS.sleepIn && Pet.LABELS.sleepOut && Pet.LABELS.zipperResistToReveal, 'pet-engine.js LABELS 补齐全部新动作与桥梁中文标签');
        assert.ok(dpSrcBatch6.includes('function inHeadPatZone') && dpSrcBatch6.includes('function inZipperZone') && dpSrcBatch6.includes('function triggerZipperTouch'), 'desk-pet.js 具备摸头与中线拉链两段式单击热区');
        assert.ok(dpSrcBatch6.includes("ctl.trigger('zipperResistToReveal')") && !dpSrcBatch6.includes("ctl.trigger(hasReveal ? 'zipperReveal' : 'zipperResistToReveal')"), 'desk-pet.js 播中拉链二击直切 zipperResistToReveal 过渡桥梁');
        assert.ok(dpSrcBatch6.includes("live2dView.hasActionClip?.('workError')") && dpSrcBatch6.includes("live2dView.hasActionClip?.('workWait')"), 'desk-pet.js 接入 workError 红叉牌与 workWait 黄问号牌告警');
        assert.ok(dpSrcBatch6.includes('kneeDropLToApologize') && dpSrcBatch6.includes('chestGuardToEndure'), 'desk-pet.js 接入双膝追击与两段摸胸专用过渡桥梁');
        assert.ok(dpSrcBatch6.includes('function wantsBottomWorkLayout') && dpSrcBatch6.includes('function wantsSideWorkLayout') && dpSrcBatch6.includes("'work1', 'work2', 'think'") && dpSrcBatch6.includes('function runWithSleepOutWake'), 'desk-pet.js 具备底边与左右屏边工作态布局切换及深睡唤醒无缝 sleepOut 接线');
        // 贴边滑动和叠化期间按设置的帧率；放原生动作时不套用片段时长
        {
          const tuneBox = { view: { pet: 'p', mode: 'work', mini: { edge: 'bottom' } }, ctl: {}, pack: { live2d: {}, kind: 'live2d' }, themeView: { ready: false }, live2dView: { ready: true, hasActionClip: () => false, actionClipDurations: () => ({ celebrate: 2600, headPat: 3500, chestEndure: 3300 }), playsActionClip: (k) => k === 'headPat' }, edgeOf: () => tuneBox.view.mini?.edge || '', custom: () => true, reduced: { matches: false }, Pet: globalThis.PulsePet || Pet, LIVE2D_FIDGET_CLIPS: [], NATIVE_REACTIONS: [], Theme: {}, Number, Object, Math, Infinity, Boolean };
          require('node:vm').runInNewContext(extractFnSrc(dpSrcBatch6, 'tune') + '\ntune();', tuneBox);
          assert.deepEqual(Object.keys(tuneBox.ctl.dur).sort(), ['chestEndure', 'headPat'], '没有内置时长的动作仍用片段时长，否则动作不会结束');
          tuneBox.view.mini = null;
          require('node:vm').runInNewContext('tune();', tuneBox);
          assert.equal(tuneBox.ctl.dur.celebrate, 27, '离开屏边恢复片段时长');
          const fpsBox = { view: { mini: { edge: 'bottom' } }, ctl: { stateOf: () => 'idle' }, dragging: false, press: null, hovering: false, peeking: false, glideUntil: 1000, cursorAt: -1e9, CURSOR_ACTIVE_MS: 1500, petFps: 60, REST_FPS: 15, SLEEP_FPS: 10, MINI_WORK_FPS: 24, WORK_PASSIVE_FPS: 30, desk: null, live2dView: { isBlending: () => false }, ctx: () => ({}), Math, Date };
          require('node:vm').runInNewContext(extractFnSrc(dpSrcBatch6, 'wantFps') + '\nr = [wantFps(900), wantFps(1100)]; live2dView.isBlending = () => true; r.push(wantFps(1100));', fpsBox);
          assert.deepEqual([...fpsBox.r], [60, 15, 60]);
        }
        assert.ok(dpSrcBatch6.includes('function workFidgetCandidates') && dpSrcBatch6.includes('function stepWorkFidget'), 'desk-pet.js 具备持续工作态摸鱼彩蛋候选筛选与调度函数');

        // 方案 A：持续工作态摸鱼彩蛋（work1/work2/think + keepsWorkLaptop=true 直达过渡，45~90s 低频轮换触发并全程保留悬空笔电）
        {
          const wfView = new L2D.Live2dView(fakeCanvas);
          wfView.gl = { isContextLost: () => false };
          wfView.model = brModel;
          wfView.ctrl = brCtrl;
          wfView.status = 'ready';
          wfView.workLaptopTex = { tex: {}, w: 720, h: 1280 };
          wfView.actionClips.set('work1', mkClip('work1', 4000, { loop: true, bottomShow: 0.587 }));
          wfView.actionClips.set('work2', mkClip('work2', 4000, { loop: true, bottomShow: 0.587 }));
          wfView.actionClips.set('think', mkClip('think', 4000, { loop: true, bottomShow: 0.587 }));
          wfView.actionClips.set('workIn', mkClip('workIn', 1400, { bottomShow: 0.587 }));
          wfView.actionClips.set('workOut', mkClip('workOut', 1400, { bottomShow: 0.587 }));
          wfView.actionClips.set('sneakPhone', mkClip('sneakPhone', 3000, { stillMs: 1400 }));
          wfView.actionClips.set('armsCrossedPeek', mkClip('armsCrossedPeek', 2800, { stillMs: 1400 }));
          wfView.actionClips.set('warmup', mkClip('warmup', 2900, { stillMs: 1450 }));
          wfView.actionClips.set('flexBicep', mkClip('flexBicep', 3000, { stillMs: 1500 }));
          for (const [pair, extra] of [
            ['work1->sneakPhone', { keepsWorkLaptop: true }],
            ['work1->armsCrossedPeek', { keepsWorkLaptop: true }],
            ['work1->warmup', { keepsWorkLaptop: false }],
            ['work2->flexBicep', { keepsWorkLaptop: true }],
          ]) {
            const tr = mkClip(`tr:${pair}`, 1200, { isTransition: true, ...extra });
            wfView._transitionClipsByKey.set(tr.key, tr);
            wfView.actionTransitions.set(pair, tr);
          }

          const wfCtl = new Pet.Controller('squirrel');
          wfCtl.dur = {};
          for (const [k, ms] of Object.entries(wfView.actionClipDurations())) {
            wfCtl.dur[k] = Math.max(6, Math.ceil(ms / 100) + 1);
          }
          const wfState = {
            view: { mode: 'work', asking: 0, fidget: true, mini: null },
            reduced: { matches: false },
            kneelLocked: false,
            hovering: false,
            dragging: false,
            press: null,
            sideWork: false,
          };
          const wfSandbox = {
            WORK_FIDGET_CLIPS: ['sneakPhone', 'armsCrossedPeek', 'warmup', 'flexBicep'],
            WORK_FIDGET_BASE_CLIPS: new Set(['work1', 'work2', 'think']),
            WORK_FIDGET_MIN_MS: 45000,
            WORK_FIDGET_MAX_MS: 90000,
            workFidgetNextAt: 0,
            workFidgetIdx: 0,
            live2dView: wfView,
            ctl: wfCtl,
            get view() { return wfState.view; },
            get reduced() { return wfState.reduced; },
            get kneelLocked() { return wfState.kneelLocked; },
            get hovering() { return wfState.hovering; },
            get dragging() { return wfState.dragging; },
            get press() { return wfState.press; },
            custom: () => true,
            themed: () => false,
            edgeOf: () => (wfState.view?.mini ? wfState.view.mini.edge || 'right' : ''),
            wantsSideWorkLayout: () => wfState.sideWork,
            Math: { floor: Math.floor, random: () => 0.5 },
          };
          const wfHarness = vm.runInNewContext([
            extractFnSrc(dpSrcBatch6, 'workFidgetCandidates'),
            extractFnSrc(dpSrcBatch6, 'stepWorkFidget'),
            '({ workFidgetCandidates, stepWorkFidget, getNextAt: () => workFidgetNextAt, reset: () => { workFidgetNextAt = 0; workFidgetIdx = 0; } })',
          ].join('\n'), wfSandbox);

          // 1) 候选筛选：严格只保留 keepsWorkLaptop=true 的直达过渡目标
          assert.deepEqual([...wfHarness.workFidgetCandidates('work1')], ['sneakPhone', 'armsCrossedPeek'], 'work1 仅纳入 keepsWorkLaptop=true 的摸鱼彩蛋候选（排除非保笔电 warmup）');
          assert.deepEqual([...wfHarness.workFidgetCandidates('work2')], ['flexBicep'], 'work2 精确筛选 flexBicep');
          assert.deepEqual([...wfHarness.workFidgetCandidates('think')], [], '无 keepsWorkLaptop=true 直达过渡的 think 返回空候选');

          // 2) 进入 work1 稳态循环 -> 45~90s 内不触发，到期触发 sneakPhone -> 全程保持悬空笔电 -> 无缝返回 work1
          let tw = 800000;
          wfView.step(tw, { state: 'work', phase: 'tool', tasks: 1, action: '', actionSerial: 0 });
          tw += 1450; wfView.step(tw, { state: 'work', phase: 'tool', tasks: 1, action: '', actionSerial: 0 });
          assert.equal(wfView.activeClipInfo()?.action, 'work1', '先稳态进入 work1 循环');
          assert.equal(wfHarness.stepWorkFidget(tw, false), '', '首次进入持续工作只排程不立即触发');
          const scheduledAt = wfHarness.getNextAt();
          assert.ok(scheduledAt >= tw + 45000 && scheduledAt <= tw + 90000, `workFidgetNextAt 落在 45~90s 区间内（实得 ${scheduledAt - tw}ms）`);
          assert.equal(wfHarness.stepWorkFidget(scheduledAt - 1000, false), '', '未到 45~90s 排程点前不触发');
          assert.equal(wfHarness.stepWorkFidget(scheduledAt, false), 'sneakPhone', '到期触发首个 Rule 1 摸鱼彩蛋 sneakPhone');
          assert.equal(wfCtl.action, 'sneakPhone');
          assert.equal(wfHarness.getNextAt(), 0, '触发后清零下次计时，待回到稳态工作再重新计时');

          tw = scheduledAt;
          wfView.step(tw, { state: 'work', phase: 'tool', tasks: 1, action: wfCtl.action, actionSerial: wfCtl.serial });
          assert.equal(wfView.activeClipInfo()?.action, 'tr:work1->sneakPhone', '切入 work1->sneakPhone 直达过渡桥而非 workOut');
          assert.equal(wfView.activeClipInfo()?.directTransition, true);
          assert.equal(wfView.activeClipInfo()?.keepsWorkLaptop, true);
          assert.equal(wfView.isWorkLaptopActive(), true, '直达过渡桥期间保持悬空笔电激活');
          tw += 1250; wfView.step(tw, { state: 'work', phase: 'tool', tasks: 1, action: wfCtl.action, actionSerial: wfCtl.serial });
          assert.equal(wfView.activeClipInfo()?.action, 'sneakPhone', '直达过渡结束后无缝接入 sneakPhone 峰值收尾');
          assert.equal(wfView.activeClipInfo()?.seekStartMs, 1400, '从 sneakPhone 峰值 stillMs 起播收尾');
          assert.equal(wfView.isWorkLaptopActive(), true, 'sneakPhone 收尾期间全程保留悬空笔电叠图');
          assert.equal(wfView.activeClipInfo()?.workLaptopOverlay, true);
          tw += 1700; wfView.step(tw, { state: 'work', phase: 'tool', tasks: 1, action: wfCtl.action, actionSerial: wfCtl.serial });
          assert.equal(wfView.activeClipInfo()?.exited, true, 'sneakPhone 收尾自然播完');
          wfCtl.action = null; wfCtl.at = 0;
          tw += 16; wfView.step(tw, { state: 'work', phase: 'tool', tasks: 1, action: '', actionSerial: wfCtl.serial });
          assert.equal(wfView.activeClipInfo()?.action, 'work1', '摸鱼结束后不走 workIn 直接无缝切回 work1');
          assert.equal(wfView.isWorkLaptopActive(), false, '回到自带笔电的 work1 后自动撤销独立笔电叠图');

          // 3) 下一轮稳态工作按轮询切换 armsCrossedPeek（不连播同一彩蛋）
          assert.equal(wfHarness.stepWorkFidget(tw, false), '');
          const nextScheduled = wfHarness.getNextAt();
          assert.equal(wfHarness.stepWorkFidget(nextScheduled, false), 'armsCrossedPeek', '第二轮稳态工作轮换触发 armsCrossedPeek');
          wfCtl.action = null; wfCtl.at = 0;

          // 4) 安全守卫：底边任务栏 / 顶边 / 关闭 fidget / 悬停 / 键鼠忙碌 / 跪地锁定 / 有提问均禁止并重置计时；左右贴边工作态放行
          wfHarness.stepWorkFidget(tw + 100, false);
          assert.ok(wfHarness.getNextAt() > 0);
          wfState.view.mini = { edge: 'bottom' };
          assert.equal(wfHarness.stepWorkFidget(tw + 999999, false), '', '贴底边任务栏不触发全身摸鱼彩蛋');
          assert.equal(wfHarness.getNextAt(), 0, '底边模式静默重置计时');
          wfState.view.mini = { edge: 'right' }; wfState.sideWork = true;
          assert.equal(wfHarness.stepWorkFidget(tw + 200, false), '', '贴右边完整工作态允许排程摸鱼彩蛋');
          assert.ok(wfHarness.getNextAt() > 0);
          wfState.hovering = true;
          assert.equal(wfHarness.stepWorkFidget(tw + 999999, false), '', '鼠标悬停时静默重置不打扰用户');
          assert.equal(wfHarness.getNextAt(), 0);
          wfState.hovering = false; wfState.view.mini = null; wfState.sideWork = false;
          wfHarness.stepWorkFidget(tw + 300, false);
          assert.equal(wfHarness.stepWorkFidget(tw + 999999, true), '', '用户正在打字/键鼠互动时静默重置不抢戏');
          assert.equal(wfHarness.getNextAt(), 0);
          wfState.view.fidget = false;
          assert.equal(wfHarness.stepWorkFidget(tw + 400, false), '', '用户关闭随机小动作时永不排程');
          assert.equal(wfHarness.getNextAt(), 0);
        }
      }
    }

    // 5) reducedMotion: zero body transform, frozen pose visible
    ctrl.step(6000, { state: 'idle', action: 'celebrate', actionSerial: 6, reducedMotion: true });
    assert.equal(m.vals[m.idx('ParamActPose')], 8);
    assert.equal(ctrl.actTx, 0);
    assert.equal(ctrl.actTy, 0);
    assert.equal(ctrl.actRad, 0);
    assert.equal(ctrl.actSx, 1);
    assert.equal(ctrl.actSy, 1);

    // 6) legacy model without ParamActPose: completely unaffected (hasNativeActions=false, zero transform)
    const legacy = makeModel(false);
    const lctrl = new L2D.Live2dController(legacy, { FileReferences: {} }, { scale: 1, eyeBlink: false }, { expressions: {}, motions: {} });
    assert.equal(lctrl.hasNativeActions(), false);
    lctrl.step(1000, { state: 'idle', action: 'startle', actionSerial: 1 });
    lctrl.step(1170, { state: 'idle', action: 'startle', actionSerial: 1 });
    assert.equal(lctrl.actTy, 0, '无 ParamActPose 的旧模型不叠加全身位移动画');
  });

  await checkAsync('desk pet: generic Live2D outfits CRUD, normalization, clipPolicy, caching, and handStyle', async () => {
    const live2dCore = require('../build/core/pet-live2d.js');
    const L2D = require('../renderer/pet-live2d.js');
    // 0) 功能总开关默认关闭（暂缓上线；恢复时改 src/core/desk-pet-model.ts 中 DESK_PET_OUTFITS_ENABLED = true 并同步此处断言）
    assert.equal(model.DESK_PET_OUTFITS_ENABLED, false);
    // 1) normalizeDeskPet for deskPetOutfits
    assert.deepEqual(model.DESK_PET_DEFAULTS.deskPetOutfits, {});
    const norm = model.normalizeDeskPet({
      deskPetOutfits: {
        'pet-a1b2c3d4': 'sport_tank_01',
        'pet-00000001': '',
        'pet-00000002': '../bad',
        'squirrel': 'sport_tank_01',
        'pet-ZZZZZZZZ': 'ok',
        'pet-11223344': 'outfit-deadbeef',
      },
    });
    assert.deepEqual(norm.deskPetOutfits, {
      'pet-a1b2c3d4': 'sport_tank_01',
      'pet-11223344': 'outfit-deadbeef',
    });

    // 2) Prepare base Live2D pet pack with 2 clips
    const png1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const png2 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const moc3 = Buffer.concat([Buffer.from('MOC3', 'ascii'), Buffer.alloc(64)]);
    const moc3Alt = Buffer.concat([Buffer.from('MOC3', 'ascii'), Buffer.from([1, 2, 3, 4]), Buffer.alloc(60)]);
    const webmBase = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84]), Buffer.from('webm', 'ascii'), Buffer.alloc(24)]);
    const webmOutfit = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84]), Buffer.from('webm', 'ascii'), Buffer.from('OUTFIT'), Buffer.alloc(18)]);

    const baseDir = path.join(root, 'outfit-base-pet');
    fs.mkdirSync(path.join(baseDir, 'clips'), { recursive: true });
    fs.writeFileSync(path.join(baseDir, 'c.moc3'), moc3);
    fs.writeFileSync(path.join(baseDir, 'tex.png'), png1);
    fs.writeFileSync(path.join(baseDir, 'preview.png'), png1);
    fs.writeFileSync(path.join(baseDir, 'clips', 'wave.webm'), webmBase);
    fs.writeFileSync(path.join(baseDir, 'clips', 'zipperResist.webm'), webmBase);
    fs.writeFileSync(path.join(baseDir, 'c.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Moc: 'c.moc3', Textures: ['tex.png'] } }));
    fs.writeFileSync(path.join(baseDir, 'pet.json'), JSON.stringify({
      name: 'OutfitHost',
      desk: { scale: 0.8, offsetX: 10 },
      live2d: {
        model: 'c.model3.json',
        scale: 1,
        actionClips: { wave: 'clips/wave.webm', zipperResist: 'clips/zipperResist.webm' },
      },
    }));
    const host = packs.importPetPack(baseDir);
    assert.equal(packs.listPetPacks().find(p => p.id === host.id).outfits, undefined, '无服装宠物不附加 outfits 字段');
    assert.deepEqual(packs.listPetOutfits(host.id), []);

    // Non-Live2D pet rejection
    const imgPetDir = path.join(root, 'outfit-img-pet');
    fs.mkdirSync(imgPetDir, { recursive: true });
    fs.writeFileSync(path.join(imgPetDir, 'idle.png'), png1);
    fs.writeFileSync(path.join(imgPetDir, 'pet.json'), JSON.stringify({ name: 'ImgOnly', states: { idle: 'idle.png' } }));
    const imgPet = packs.importPetPack(imgPetDir);
    const badDir = path.join(root, 'outfit-bad');
    fs.mkdirSync(badDir, { recursive: true });
    assert.throws(() => packs.importPetOutfit(imgPet.id, badDir), /Live2D/);
    assert.throws(() => packs.importPetOutfit(host.id, badDir), /outfit\.json/);

    // Path traversal & invalid field rejections
    fs.writeFileSync(path.join(badDir, 'outfit.json'), JSON.stringify({ name: 'Bad', type: 'model', model: '../escape.model3.json' }));
    assert.throws(() => packs.importPetOutfit(host.id, badDir), /上级目录/);
    fs.writeFileSync(path.join(badDir, 'outfit.json'), JSON.stringify({ name: 'Bad', type: 'textures', textures: ['../escape.png'] }));
    assert.throws(() => packs.importPetOutfit(host.id, badDir), /上级目录/);
    fs.writeFileSync(path.join(badDir, 'outfit.json'), JSON.stringify({ name: 'Bad', type: 'toggle', handStyle: { mode: 'invalid' } }));
    assert.throws(() => packs.importPetOutfit(host.id, badDir), /handStyle\.mode/);
    fs.writeFileSync(path.join(badDir, 'outfit.json'), JSON.stringify({ name: 'Bad', type: 'toggle', handStyle: { mode: 'bare', palette: { skin: 'url(x)' } } }));
    assert.throws(() => packs.importPetOutfit(host.id, badDir), /颜色值/);
    fs.writeFileSync(path.join(badDir, 'outfit.json'), JSON.stringify({ id: '../evil', name: 'Bad', type: 'toggle' }));
    assert.throws(() => packs.importPetOutfit(host.id, badDir), /id/);

    // 3) Import model outfit (native-only + fingerless handStyle + desk override)
    const mDir = path.join(root, 'outfit-model-src');
    fs.mkdirSync(mDir, { recursive: true });
    fs.writeFileSync(path.join(mDir, 'o.moc3'), moc3Alt);
    fs.writeFileSync(path.join(mDir, 'otex.png'), png2);
    fs.writeFileSync(path.join(mDir, 'preview.png'), png2);
    fs.writeFileSync(path.join(mDir, 'o.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Moc: 'o.moc3', Textures: ['otex.png'] } }));
    fs.writeFileSync(path.join(mDir, 'outfit.json'), JSON.stringify({
      id: 'sport_tank',
      name: 'Sport Tank',
      type: 'model',
      model: 'o.model3.json',
      preview: 'preview.png',
      clipPolicy: 'native-only',
      disabledActions: ['zipperResist'],
      desk: { offsetY: 14 },
      live2dOverrides: { deskScale: 1.3 },
      handStyle: {
        mode: 'fingerless',
        palette: { skin: '#fce1ca', accent: '#2563eb' },
        wristBand: { color: '#111827', accent: '#2563eb', height: 3.5 },
        cuffWidthRange: [10, 22],
        overlapY: 4,
      },
    }));
    const mOut = packs.importPetOutfit(host.id, mDir);
    assert.equal(mOut.id, 'sport_tank');
    assert.equal(mOut.type, 'model');
    assert.ok(mOut.previewDataUrl && mOut.previewDataUrl.startsWith('data:image/png;base64,'));
    // Duplicate id generates fresh outfit-xxxxxxxx
    const mDup = packs.importPetOutfit(host.id, mDir);
    assert.match(mDup.id, /^outfit-[a-f0-9]{8}$/);
    assert.equal(packs.removePetOutfit(host.id, mDup.id), true);

    const mBundle = packs.petLive2dData(host.id, 'sport_tank');
    assert.ok(mBundle && Buffer.from(mBundle.moc3).equals(moc3Alt));
    assert.equal(mBundle.outfitId, 'sport_tank');
    assert.equal(mBundle.outfitType, 'model');
    assert.equal(mBundle.actionClips, undefined, 'native-only 不下发基础动作视频');
    assert.equal(mBundle.config.deskScale, 1.3);
    assert.equal(mBundle.config.handStyle.mode, 'fingerless');
    assert.equal(packs.petLive2dClip(host.id, 'clips/wave.webm', 'sport_tank'), null, 'native-only 禁止懒加载基础视频');

    // 4) Import toggle outfit (inherit + skipBaseModel/skipBaseClips)
    const tDir = path.join(root, 'outfit-toggle-src');
    fs.mkdirSync(tDir, { recursive: true });
    fs.writeFileSync(path.join(tDir, 'outfit.json'), JSON.stringify({
      id: 'no_jacket',
      name: 'No Jacket',
      type: 'toggle',
      clipPolicy: 'inherit',
      partOpacities: { 'PartJacket*': 0 },
      params: { ParamCoat: 0 },
    }));
    packs.importPetOutfit(host.id, tDir);
    const tBundle = packs.petLive2dData(host.id, 'no_jacket', { skipBaseModel: true, skipBaseClips: true });
    assert.equal(tBundle.reuseBaseModel, true);
    assert.equal(tBundle.keepBaseClips, true);
    assert.equal(tBundle.moc3.byteLength, 0);
    assert.equal(tBundle.actionClips, undefined);

    // 5) Import textures outfit (override-or-disable + outfit clip)
    const xDir = path.join(root, 'outfit-tex-src');
    fs.mkdirSync(path.join(xDir, 'clips'), { recursive: true });
    fs.writeFileSync(path.join(xDir, 'alt.png'), png2);
    fs.writeFileSync(path.join(xDir, 'clips', 'wave.webm'), webmOutfit);
    fs.writeFileSync(path.join(xDir, 'outfit.json'), JSON.stringify({
      id: 'recolor',
      name: 'Recolor',
      type: 'textures',
      textures: ['alt.png'],
      clipPolicy: 'override-or-disable',
      actionClips: { wave: 'clips/wave.webm' },
    }));
    packs.importPetOutfit(host.id, xDir);
    const xBundle = packs.petLive2dData(host.id, 'recolor', { skipBaseModel: true });
    assert.equal(xBundle.reuseBaseModel, true);
    assert.equal(xBundle.textures.length, 1);
    assert.ok(Buffer.from(xBundle.textures[0].data).equals(png2));
    assert.deepEqual(Object.keys(xBundle.actionClips), ['wave']);
    assert.equal(xBundle.actionClips.wave.source, 'outfit');
    const fetchedOutClip = packs.petLive2dClip(host.id, 'clips/wave.webm', 'recolor');
    assert.ok(fetchedOutClip && Buffer.from(fetchedOutClip.data).equals(webmOutfit));
    assert.equal(packs.petLive2dClip(host.id, 'clips/zipperResist.webm', 'recolor'), null, 'override-or-disable 拦截未覆盖的基础视频');

    // 6) petLive2dClip cache avoids scanning unrelated clips + pet.json re-reads
    const hostDir = path.join(packs.petsDir(), host.id);
    assert.ok(live2dCore.readStoredLive2dConfigFast(hostDir));
    const origOpen = fs.openSync;
    let openCalls = 0;
    fs.openSync = function (...args) { openCalls++; return origOpen.apply(this, args); };
    try {
      const c = packs.petLive2dClip(host.id, 'clips/wave.webm');
      assert.ok(c && Buffer.from(c.data).equals(webmBase));
    } finally {
      fs.openSync = origOpen;
    }
    assert.ok(openCalls <= 1, `petLive2dClip 命中清单缓存后不应扫描其余文件（openCalls=${openCalls}）`);

    // 7) Live2dController persistent partOpacities + restore & Live2dView handStyle modes
    const pIds = ['ParamAngleX', 'ParamCoat'];
    const mockModel = {
      parameters: { count: 2, ids: pIds, values: new Float32Array([0, 1]), defaultValues: new Float32Array([0, 1]), minimumValues: new Float32Array([-30, 0]), maximumValues: new Float32Array([30, 1]) },
      parts: { count: 2, ids: ['PartJacketA', 'PartHead'], opacities: new Float32Array([1, 1]) },
      drawables: { count: 0, ids: [], opacities: new Float32Array(0) },
      update() {},
    };
    const oCtrl = new L2D.Live2dController(mockModel, { modelJson: { FileReferences: {} }, config: { eyeBlink: false, breath: false }, expressions: {}, motions: {} });
    oCtrl.applyOutfitConfig({ eyeBlink: false, breath: false, partOpacities: { 'PartJacket*': 0 }, params: { ParamCoat: 0 } });
    assert.equal(mockModel.parts.opacities[0], 0);
    assert.equal(mockModel.parts.opacities[1], 1);
    assert.equal(mockModel.parameters.values[1], 0);
    oCtrl.applyOutfitConfig({ eyeBlink: false, breath: false });
    assert.equal(mockModel.parts.opacities[0], 1, '切回默认服装后恢复被覆盖的部件不透明度');
    const oCtrl2 = new L2D.Live2dController(mockModel, { modelJson: { FileReferences: {} }, config: {}, expressions: {}, motions: {} });
    oCtrl.deskBlend = 0.85; oCtrl.lookX = 0.4;
    oCtrl2.copyContinuityFrom(oCtrl);
    assert.equal(oCtrl2.deskBlend, 0.85);
    assert.equal(oCtrl2.lookX, 0.4);

    // Live2dView disabledActions + paintArticulatedHands across all 4 modes
    const view = new L2D.Live2dView(null);
    view.status = 'ready'; view.model = mockModel; view.ctrl = oCtrl; view.gl = { isContextLost: () => false };
    view.actionClips.set('wave', { key: 'wave', failed: false, durationMs: 1000 });
    view.actionClips.set('zipperResist', { key: 'zipperResist', failed: false, durationMs: 1000 });
    view.disabledActions = new Set(['zipperResist']);
    assert.equal(view.hasActionClip('wave'), true);
    assert.equal(view.hasActionClip('zipperResist'), false);
    assert.deepEqual(Object.keys(view.actionClipDurations()), ['wave']);
    const noop = () => {};
    const fills = [];
    const mockCtx = {
      globalAlpha: 1, lineJoin: '', lineCap: '', lineWidth: 1, strokeStyle: '',
      set fillStyle(v) { fills.push(v); }, get fillStyle() { return fills[fills.length - 1]; },
      save: noop, restore: noop, beginPath: noop, closePath: noop, moveTo: noop, lineTo: noop,
      quadraticCurveTo: noop, arc: noop, ellipse: noop, rect: noop, roundRect: noop,
      fill: noop, stroke: noop, fillRect: noop, clip: noop, translate: noop, rotate: noop, scale: noop,
      createLinearGradient: () => ({ addColorStop: noop }),
    };
    const mkJoint = () => ({ kx: 100, ky: 180, pipX: 100, pipY: 184, dipX: 100, dipY: 188, tipX: 100, tipY: 192, bw: 4, tw: 3.2, press: 0.6, rawPress: 0.6 });
    const mkHand = () => ({
      sideSign: -1, isMouse: false, anc: { alpha: 1 }, wx: 100, wy: 175, palmW: 20, palmH: 8, wristHalfW: 8,
      palmCx: 100, palmBaseY: 175, palmCy: 179, tiltRad: 0,
      mcp: { index: { x: 96, y: 182 }, middle: { x: 99, y: 183 }, ring: { x: 102, y: 182 }, pinky: { x: 105, y: 180 } },
      joints: { thumb: mkJoint(), index: mkJoint(), middle: mkJoint(), ring: mkJoint(), pinky: mkJoint() },
    });
    view._articulatedHandsReady = true; oCtrl.deskBlend = 1;
    view._artFrameCache = { now: 123, hs: 1, left: mkHand(), right: mkHand() };
    // 捂眼：键盘保持原样不写字，手臂有抬起过程，不一帧换掉
    {
      const deskSrc = fs.readFileSync(path.join(__dirname, '../renderer/pet-desk.js'), 'utf8');
      assert.ok(!/隐私保护中|Privacy Mode/.test(deskSrc), '键盘上不写字');
      let prevLift = L2D.coverLift(0);
      assert.deepEqual([prevLift.hands, prevLift.cover, prevLift.under], [1, 0, 1]);
      for (let k = 1; k <= 20; k++) {
        const c = L2D.coverLift(k / 20);
        assert.ok(Math.max(c.under, c.cover, c.hands) > 0.99, '任何时候都有一组完整的手臂');
        assert.ok(c.scaleY >= prevLift.scaleY && Math.abs(c.cover - prevLift.cover) < 0.35 && Math.abs(c.hands - prevLift.hands) < 0.35);
        prevLift = c;
      }
      assert.deepEqual([prevLift.hands, prevLift.cover, prevLift.under, prevLift.scaleY], [0, 1, 0, 1]);

      // 图层识别：拳头贴图不算手臂；捂眼手臂画在 cover 通道，不进 front
      const ids = ['body', 'deskL', 'deskR', 'fist', 'hover', 'coverL', 'coverR'];
      const vals = { fingerL: 0, fingerR: 0, privacy: 0 };
      const box = (lo, hi) => new Float32Array([0, lo, 1, hi]);
      const d = { count: 7, opacities: new Float32Array(7), vertexPositions: [box(0, 9), box(2, 6), box(2, 6), box(0, 2), box(0, 2), box(-1, 8), box(1, 8)] };
      const cv = new L2D.Live2dView(null);
      cv.model = { drawables: d, update() { const p = vals.privacy >= 0.5, h = vals.fingerL > 0; d.opacities.set([1, p ? 0 : 1, p ? 0 : 1, p || h ? 0 : 1, !p && h ? 1 : 0, p ? 1 : 0, p ? 1 : 0]); } };
      cv.ctrl = { slots: { privacy: [0] }, frontMask: new Uint8Array([0, 1, 1, 1, 1, 1, 1]), privacy: 0, deskPose: 1, _setRaw: (k, v) => { vals[k] = v; } };
      cv._fingerStickerMask = new Uint8Array([0, 0, 0, 0, 1, 0, 0]);
      cv._detectCoverArms();
      assert.deepEqual(ids.filter((_, i) => cv._coverArms.kind[i] === 1), ['coverL', 'coverR']);
      assert.deepEqual(ids.filter((_, i) => cv._coverArms.kind[i] === 2), ['deskL', 'deskR']);
      assert.equal(cv._coverArms.elbow, 1, '手肘取较高的底边，不被连着的衣摆带低');
      assert.equal(cv.ctrl.coverArms, true);
      assert.equal(cv._coverState(), null, '没捂眼时不介入');
      cv.ctrl.privacy = 0.5;
      assert.ok(cv._coverState());
      cv.ready || Object.defineProperty(cv, 'ready', { value: true });
      cv.hasArticulatedHands = () => false;
      assert.equal(cv.resolveKeyContacts(null, null).keys.size, 0, '手没放回键盘前不亮键');
      cv.ctrl.deskPose = 0;
      assert.equal(cv._coverState(), null, '站着时不叠出桌前的手臂');

      const runCover = (coverArms) => {
        const c = new L2D.Live2dController(makeCoverModel(), { config: { model: '', mode: 'full', eyeBlink: false }, expressions: {}, motions: {} });
        c.coverArms = coverArms;
        return c;
      };
      function makeCoverModel() {
        const pids = ['ParamPrivacy', 'ParamAngleX', 'ParamDeskMode', 'ParamDeskBlend'];
        return { parameters: { count: 4, ids: pids, values: new Float32Array(4), minimumValues: new Float32Array([0, -30, 0, 0]), maximumValues: new Float32Array([1, 30, 1, 1]), defaultValues: new Float32Array(4) }, parts: { count: 0, ids: [], opacities: new Float32Array(0) }, drawables: { count: 0, ids: [] }, update() {} };
      }
      const dk = new globalThis.PulsePetDesk.DeskState();
      const c = runCover(true);
      let tc = 5e6;
      const go = (n) => { const out = []; for (let i = 0; i < n; i++) { tc += 16; dk.step(tc, false); c.step(tc, { state: 'idle', desk: dk }); out.push(c.privacy); } return out; };
      go(80);
      assert.ok(c.deskPose >= 0.5, '前提：已经坐到桌前');
      dk.setPassword(true, tc);
      const up = go(24);
      assert.ok(up.every((v, i) => v - (i ? up[i - 1] : 0) <= 0.06), '抬手逐帧推进');
      assert.equal(up.at(-1), 1);
      dk.setPassword(false, tc);
      const down = go(18);
      assert.ok(down.every((v, i) => (i ? down[i - 1] : 1) - v <= 0.08));
      assert.equal(down.at(-1), 0);
    }

    // 打字时手指不能像被拉长：五指待命时半伸展，单指按下只多伸一点；修饰键组合才放宽
    {
      const lay = new L2D.Live2dView(null);
      lay.hasArticulatedHands = () => true;
      lay._renderTransform = () => ({});
      lay._sampleWristAnchor = () => ({ wx: 200, wy: 180, cuffW: 18, alpha: 1 });
      lay.config = { deskScale: 1.38 };
      const names = ['thumb', 'index', 'middle', 'ring', 'pinky'];
      const lengths = (pressed, key = '', gameMode = false) => {
        const fingers = Object.fromEntries(names.map(n => [n, { press: pressed.includes(n) ? 1 : 0, sympathy: 0, hasTip: true, tipX: 200, tipY: pressed.includes(n) ? 230 : 195, key: n === 'pinky' ? key : '' }]));
        lay.ctrl = { config: {}, artHands: { right: { active: true, mode: 'kb', gameMode, mousePt: null, fingers } } };
        const j = lay._computeArtHandLayout({ now: 1, reducedMotion: true }).right.joints;
        return Object.fromEntries(names.map(n => [n, Math.hypot(j[n].tipX - j[n].kx, j[n].tipY - j[n].ky)]));
      };
      const rest = lengths([]);
      for (const n of names) {
        for (const game of [false, true]) {
          const down = lengths([n], '', game);
          assert.ok(down[n] / rest[n] <= 1.2, `${n} 单按只略伸（实得 ${(down[n] / rest[n]).toFixed(2)} 倍）`);
          if (n === 'middle') assert.ok(down.ring < rest.ring && down.index < rest.index, '旁边的手指略抬');
        }
      }
      assert.ok(Math.min(rest.index, rest.middle, rest.ring) > 7, '待命时手指展开，不蜷成拳头');
      assert.ok(lengths(['pinky', 'middle'], '⇧').middle > lengths(['middle']).middle + 0.5, 'Shift 组合要跨排，放宽伸展');
      assert.ok(lengths(['ring', 'middle'], '', true).middle > lengths(['middle'], '', true).middle + 0.5, '游戏多键同按放宽伸展');

      // 握鼠标时手顺着前臂向外斜，鼠标转同样角度，按键照样点得准；离鼠标远了不斜
      for (const [side, sign] of [['left', 1], ['right', -1]]) {
        const mouseHand = (dx, press, grip = 1) => {
          const pt = { x: 150, y: 195 };
          lay._sampleWristAnchor = () => ({ wx: pt.x + dx, wy: 186, cuffW: 18, alpha: 1 });
          const fingers = Object.fromEntries(names.map(n => [n, { press: n === press ? 1 : 0, sympathy: 0, hasTip: true, tipX: 150, tipY: 200, key: '' }]));
          lay.ctrl = { config: {}, artHands: { [side]: { active: true, mode: 'mouse', gameMode: false, mousePt: pt, gripPt: pt, grip, fingers } } };
          const opts = { now: 1, reducedMotion: true, mouse: { angle: sign * L2D.MOUSE_GRIP_RAD, rx: 17, ry: 20.5 } };
          return { h: lay._computeArtHandLayout(opts)[side], c: lay.resolveKeyContacts(null, null, opts) };
        };
        assert.ok(Math.abs(mouseHand(0, '').h.gripAngle - sign * L2D.MOUSE_GRIP_RAD) < 1e-9, `${side} 手向外斜，和鼠标同角度`);
        assert.deepEqual([mouseHand(0, 'index').c.mouseLeft, mouseHand(0, 'index').c.mouseRight], [1, 0], '食指点左键');
        assert.deepEqual([mouseHand(0, 'middle').c.mouseLeft, mouseHand(0, 'middle').c.mouseRight], [0, 1], '中指点右键');
        assert.equal(Math.abs(mouseHand(40, '').h.gripAngle), 0, '离鼠标远时不斜');
        assert.equal(mouseHand(0, '', 0).h.gripAngle, 0, '刚切过来从 0 开始过渡');
      }
    }

    for (const mode of ['glove', 'fingerless', 'bare', 'paw']) {
      fills.length = 0;
      view.config = { handStyle: { mode, wristBand: { color: '#111827', accent: '#2563eb' }, palette: { skin: '#fce1ca', pad: '#f4a6b8' } } };
      assert.equal(view.paintArticulatedHands(mockCtx, { now: 123 }), true, `handStyle ${mode} 绘制成功`);
      assert.ok(fills.length > 0);
    }

    // 8) Cleanup & tamper check
    assert.equal(packs.removePetOutfit(host.id, 'recolor'), true);
    assert.equal(packs.listPetOutfits(host.id).length, 2);
    assert.equal(packs.listPetPacks().find(p => p.id === host.id).outfits.length, 2);
    assert.equal(packs.petPackImages(host.id).outfits.length, 2);
    packs.removePetPack(host.id);
    packs.removePetPack(imgPet.id);
  });

  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 临时目录删不掉不影响结果 */ }
  if (failed) process.exit(1);
  process.exit(0);
})();
