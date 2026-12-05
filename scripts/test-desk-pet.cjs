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
    assert.deepEqual(model.normalizeDeskPet({ deskPet: 'yes', deskPetKind: '../evil', deskPetScale: 7, deskPetOpacity: 5, deskPetOnTop: 0, deskPetAccount: 42, deskPetFidget: false, deskPetBadge: undefined, deskPetPos: { x: 'a', y: 1 } }),
      { deskPet: false, deskPetKind: 'squirrel', deskPetScale: 2, deskPetOpacity: 30, deskPetOnTop: true, deskPetAccount: '', deskPetFidget: false, deskPetBadge: true, deskPetPos: null });
    assert.deepEqual(model.normalizeDeskPet({ deskPetKind: 'pet-0a1b2c3d', deskPetScale: '3', deskPetOpacity: 85.4, deskPetPos: { x: 100.6, y: -200.2 } }), { deskPetKind: 'pet-0a1b2c3d', deskPetScale: 3, deskPetOpacity: 85, deskPetPos: { x: 101, y: -200 } });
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
    assert.deepEqual(model.petQuota(snapshot, '', title), { quota: 38, mood: 'ok', account: 'T-claude', accountId: 'acc-a' }, '默认第一个账号；剩余按用得多的那个窗口');
    assert.deepEqual(model.petQuota(snapshot, 'acc-b', title), { quota: 80, mood: 'tight', account: 'T-chatgpt', accountId: 'acc-b' }, '压力高就紧张，哪怕还剩很多');
    assert.equal(model.petQuota(snapshot, 'acc-c', title).mood, 'empty');
    assert.equal(model.petQuota(snapshot, 'acc-c', title).quota, 0, '超过 100% 按 100 算');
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
    const work = { x: 0, y: 0, width: 1920, height: 1040 }, size = model.petWindowSize(2);
    const home = model.petBounds(null, size, work);
    assert.deepEqual(home, { x: 1920 - 240 - 12, y: 1040 - 142 - 4, width: 240, height: 142 }, '默认右下角');
    assert.deepEqual(model.anchorOf(model.petBounds({ x: 500, y: 600 }, size, work)), { x: 500, y: 600 }, '脚下中点放回原处');
    assert.deepEqual(model.petBounds({ x: 99999, y: -50 }, size, work), { x: 1680, y: 0, width: 240, height: 142 }, '拖出屏幕外的拉回来');
    assert.deepEqual(model.petBounds({ x: -1000, y: 500 }, size, { x: -1920, y: 0, width: 1920, height: 1080 }), { x: -1120, y: 358, width: 240, height: 142 }, '左边的副屏是负坐标');
    const sprite = { width: 144, height: 112 }, box = { width: 236, height: 130 };
    // 气泡外沿每边 6 像素（描边和投影），尾巴那一边再加 12
    assert.deepEqual(model.bubbleBounds(home, sprite, box, work), { x: 1664, y: 787, width: 248, height: 154, side: 'down', at: 124 }, '默认在宠物头顶，尾巴朝下指着宠物中间');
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
    assert.deepEqual(pq, { quota: 12, mood: 'tight', account: 'Antigravity · Bob', accountId: 'antigravity:a2' });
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
        { id: 'pool:gemini', label: 'Gemini', quota: 85, mood: 'ok' },
        { id: 'pool:3p', label: 'Claude / GPT', quota: 0, mood: 'empty' },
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
    assert.equal(layeredPack.desk.offsetY, -4);
    assert.equal(layeredPack.desk.scale, 0.9);
    assert.equal(layeredPack.desk.track, 0.4);
    assert.equal(layeredPack.desk.pawColor, '#1f1d23');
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

    // deskLayoutTransform / deskHitBox 裁剪与坐标变换
    assert.deepEqual(Desk.deskLayoutTransform({ offsetY: -200, scale: 5 }), { offsetY: -96, scale: 1.25 });
    assert.deepEqual(Desk.deskHitBox(null), Desk.DESK_HIT_BOX);
    const shiftedHit = Desk.deskHitBox({ offsetY: -40, scale: 1 });
    assert.equal(shiftedHit[1], Desk.DESK_HIT_BOX[1] - 10);
    assert.equal(shiftedHit[3], Desk.DESK_HIT_BOX[3] - 10);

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
        paramMap: { leftHandDown: 'CustomLeftTap' },
      },
    }));
    const hybPack = packs.importPetPack(hybDir);
    assert.equal(hybPack.kind, undefined);
    assert.equal(hybPack.live2d.mode, 'desk');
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

    packs.removePetPack(soloPack.id);
    packs.removePetPack(hybPack.id);
    packs.removeLive2dCore();
  });

  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 临时目录删不掉不影响结果 */ }
  if (failed) process.exit(1);
  process.exit(0);
})();
