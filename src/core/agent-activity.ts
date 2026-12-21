import fs from "node:fs/promises";
import path from "node:path";
import { cliDir } from "./credentials";
import { dshRoot, piSessionsDir } from "./paths";
import { antigravityCliDir, antigravityDir, isAntigravityActivityPartial, readAntigravityActivity } from "./antigravity";
import { claudeUserText, codexUserText } from "./sessions";
import { zstdFrames } from "./zstd-frames";

/**
 * 桌宠用的「本机 Agent 现在在干什么」（0.3.61）。只读会话文件，不改任何 CLI 的配置。
 *
 * | CLI | 一轮开始 | 在跑工具 | 一轮结束 |
 * |-----|---------|---------|---------|
 * | Claude Code | user 行里真正的提问 | assistant 行有 tool_use（stop_reason=tool_use），之后还没有 tool_result | assistant stop_reason=end_turn，或 system 行 turn_duration / stop_hook_summary；用户中断 |
 * | Codex | event_msg task_started | response_item function_call / custom_tool_call 还没有对应的 *_output | event_msg task_complete / turn_aborted |
 * | Grok Build | user_message_chunk | tool_call 还没有 status=completed/failed 的 tool_call_update | turn_completed（stop_reason end_turn / cancelled / error） |
 * | DeepSeek Harness | turn/start | tool/call 还没有 tool/result；approval/asked 没有 approval/decided 就是在等你批准 | turn/end |
 * | pi | message role=user | assistant stopReason=toolUse，还没有 toolResult | assistant stopReason=stop / length / error / aborted |
 *
 * 只读文件开头（会话 id、工作目录、是不是子会话、第一句提问）和结尾（最近的状态、Claude 的 ai-title），各 64 KB。
 * DeepSeek 的会话文件是一帧帧追加的 zstd，没法只读结尾，变了就整份解开（文件不大）。
 * 目录 30 秒全扫一次，记下两小时内动过的文件；之间每次只 stat 这些文件，变了才重读。
 * 子代理（Claude 的 subagents/、isSidechain；Codex 带 parent_thread_id 的子会话；Grok summary.json 里 session_kind=subagent 的；
 * DeepSeek delegationDepth > 0 的）不算单独的任务。
 * Claude 的子代理记在主会话旁边的 <会话 id>/subagents/agent-*.jsonl；Grok 的子代理是同一工作目录下的另一个会话，
 * 主会话里 subagent_spawned 写着它的 id（subagent_finished 之后就不算了）。没结束、SUB_STALE_MS 内动过的算在跑，
 * 记到主会话的 subagents 上（桌宠按它换「同时忙好几件」的姿势）。子代理在跑时主文件可能很久不动，主会话按两边最近的动静算，
 * 不会被当成「可能在等你」或过期；主会话这一轮已经结束、后台子代理还在跑的，也算在跑。
 *
 * 在问你（askOf）：Claude 的 AskUserQuestion（选择题）、ExitPlanMode（计划等你批准），Codex 的 request_user_input，
 * Grok 与 DeepSeek Harness 的 ask_user_question / exit_plan_mode，调用已经写进会话文件、还没有结果，就是在等你回答。只拿来显示，回答还是在终端里。
 */

export type TaskStatus = "thinking" | "tool" | "waiting" | "done";
export type TaskKind = "claude" | "codex" | "grok" | "deepseek" | "pi" | "antigravity";
export type SubagentStatus = "working" | "waiting" | "idle";
export type SubagentBrief = {
  key: string;
  id: string;
  name: string;
  status: SubagentStatus;
  tool?: string;
  since: number;
  updatedAt: number;
  ask?: string;
  swarm?: boolean;
};
export type AskQuestion = { header: string; question: string; options: { label: string; description: string }[]; multi: boolean };
/** 一个等你回答的提问。id 是那次工具调用的 id，回答了（有了结果）就没了。from：来自子代理时的角色名。 */
export type AgentAsk = { id: string; tool: string; at: number; questions: AskQuestion[]; plan?: string; from?: string; swarm?: boolean };
/** subagents：这个会话下正在跑的子代理个数（没有就不写）；children：活跃（及 swarm）子代理明细。 */
export type AgentTask = {
  key: string; kind: TaskKind; agent: string; id: string; title: string; project: string;
  status: TaskStatus; tool?: string; since: number; updatedAt: number; doneAt?: number;
  ask?: AgentAsk; subagents?: number; children?: SubagentBrief[]; swarm?: boolean; swarmTitle?: string;
};
/** 一轮是怎么结束的：正常做完、用户自己中断、出错（API 报错之类）。 */
export type TurnEnd = "ok" | "interrupted" | "error";
/**
 * 和上一次看相比的变化（第一次扫描都不算，免得一启动就庆祝、响提示音）：
 * finished 正常做完的任务（桌宠庆祝一下）；failed 出错结束的；needsYou 刚变成「可能在等你」的；asked 刚问了你新问题的（不再算进 needsYou）。
 * 用户自己中断的哪边都不算。
 */
export type ActivityState = { at: number; running: AgentTask[]; recent: AgentTask[]; finished: string[]; failed: string[]; needsYou: string[]; asked: string[] };
/** children：Grok 这一轮开出去、还没结束的子代理会话 id。status=waiting 只有 DeepSeek 在等你批准时直接给。 */
export type Inferred = { status: TaskStatus; since: number; at: number; tool?: string; doneAt?: number; ended?: TurnEnd; ask?: AgentAsk; children?: string[] };

/** 一轮没结束、文件却这么久没动：多半是终端关了或者进程崩了，不再算在跑。 */
export const STALE_MS = 10 * 60_000;
/** 工具调用发出去这么久还没结果：可能在等用户确认，也可能只是工具跑得久，界面上写「可能在等你」。 */
export const WAITING_MS = 90_000;
/** 问了你问题、文件这么久没动还算在等（人可能走开了一会儿）；再久就当终端关了。 */
export const ASK_STALE_MS = 60 * 60_000;
/** 任务列表里「刚完成」保留多久。 */
export const RECENT_MS = 10 * 60_000;
/** 子代理没结束、文件却这么久没动：多半是被停掉了（停掉的子代理不写结束行），不再算在跑。 */
export const SUB_STALE_MS = STALE_MS;
/** Antigravity 摘要库明确标着 RUNNING / not_fully_idle=1 时的长任务过期上限（避免 10 分钟以上长命令/长子代理被误判空闲）。 */
export const AGY_LONG_STALE_MS = 60 * 60_000;
/** Antigravity Swarm 阶段交接稳定期：worker 或协调器刚停时等这段时间确认没有下一阶段被唤醒，才算整个 Swarm 目标完成。 */
export const SWARM_SETTLE_MS = 8_000;
/** 非 Swarm Antigravity 子代理交接稳定期：子代理刚完成、父会话尚未唤醒时短暂等待，避免提前弹完成提示音。 */
export const SUBAGENT_HANDOFF_MS = 5_000;
/** Antigravity 脚本/工具交接稳定期：工具刚结束或后台脚本完成通知刚送达、模型尚未开始下一轮回复时短暂等待，避免仅脚本跑完就误响任务完成音。 */
export const AGY_SCRIPT_HANDOFF_MS = 5_000;
/** 若脚本交接稳定期超时静默收尾后，短时间内对话库落盘了最终文本回复（pendingContinuation 转为 false），补发一次完成事件。 */
const AGY_LATE_FLUSH_MS = 30_000;
const FULL_SCAN_MS = 30_000;
const KEEP_MS = 2 * 60 * 60_000;
const CHUNK = 64 * 1024;
const MAX_TAIL_CHUNK = 8 * 1024 * 1024;
const AGENT: Record<TaskKind, string> = { claude: "Claude Code", codex: "Codex", grok: "Grok Build", deepseek: "DeepSeek Harness", pi: "pi", antigravity: "Antigravity" };

type Row = Record<string, any>;
function rows(lines: string[]): Row[] {
  const out: Row[] = [];
  for (const line of lines) {
    if (!line || line[0] !== "{") continue;
    try { const value = JSON.parse(line); if (value && typeof value === "object") out.push(value); } catch { /* 截断的行跳过 */ }
  }
  return out;
}
function stamp(value: unknown): number {
  // Grok 的 timestamp 是秒
  const at = typeof value === "number" ? (value < 10_000_000_000 ? value * 1000 : value) : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : 0;
}
const str = (value: unknown) => (typeof value === "string" ? value : "");
const DONE_STOPS = new Set(["end_turn", "max_tokens", "stop_sequence", "refusal"]);

const ASK_LIMITS = { questions: 4, options: 6, header: 40, question: 300, label: 80, description: 160, plan: 1200 };
const cut = (value: unknown, max: number) => { const text = str(value).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim(); return text.length > max ? text.slice(0, max - 1) + "…" : text; };
/** 工具调用是不是在问你；是的话收成要显示的样子（字数、个数都有上限）。不是返回 null。 */
export function askOf(name: string, input: unknown, id: string, at: number): AgentAsk | null {
  // Grok / Antigravity 的同名工具按 Claude 的样子显示
  const tool = name === "exit_plan_mode" ? "ExitPlanMode" : name === "ask_user_question" || name === "ask_question" ? "AskUserQuestion" : name;
  let value = input;
  if (typeof value === "string") { try { value = JSON.parse(value); } catch { return null; } }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Row;
  if (tool === "ExitPlanMode") return { id, tool, at, questions: [], plan: cut(raw.plan, ASK_LIMITS.plan) };
  if (tool !== "AskUserQuestion" && tool !== "request_user_input") return null;
  const questions: AskQuestion[] = [];
  for (const item of (Array.isArray(raw.questions) ? raw.questions.slice(0, ASK_LIMITS.questions) : []) as Row[]) {
    if (!item || typeof item !== "object") continue;
    const question = cut(item.question, ASK_LIMITS.question);
    if (!question) continue;
    const options = ((Array.isArray(item.options) ? item.options.slice(0, ASK_LIMITS.options) : []) as unknown[])
      .map((option) => typeof option === "string"
        ? { label: cut(option, ASK_LIMITS.label), description: "" }
        : { label: cut((option as Row)?.label, ASK_LIMITS.label), description: cut((option as Row)?.description, ASK_LIMITS.description) })
      .filter((option) => option.label);
    questions.push({ header: cut(item.header, ASK_LIMITS.header), question, options, multi: item.multiSelect === true || item.is_multi_select === true });
  }
  return questions.length ? { id, tool, at, questions } : null;
}

/**
 * Claude Code：按文件结尾的若干行推出这一轮的状态。读不出任何对话行返回 null。
 * sidechain：读的是子代理的文件（每行都带 isSidechain），不跳过这些行。
 */
export function inferClaude(lines: string[], options: { sidechain?: boolean } = {}): Inferred | null {
  let status = null as TaskStatus | null, since = 0, at = 0, first = 0, tool: string | undefined, doneAt: number | undefined, ended: TurnEnd | undefined, ask: AgentAsk | undefined;
  const pending = new Map<string, string>();
  const start = (t: number) => { status = "thinking"; since = t; tool = undefined; doneAt = undefined; ended = undefined; ask = undefined; pending.clear(); };
  for (const row of rows(lines)) {
    if ((row.isSidechain && !options.sidechain) || row.isMeta) continue;
    const t = stamp(row.timestamp) || at;
    if (t) { at = t; first ||= t; }
    if (row.type === "system") {
      if ((row.subtype === "turn_duration" || row.subtype === "stop_hook_summary") && status !== "done") {
        status = "done"; doneAt = t; tool = undefined; ended ||= "ok"; ask = undefined; pending.clear();
      }
      continue;
    }
    // Claude Code 2.1+ 在发请求前会先写大段 attachment、api-request-shape、api-request-blob、api-request（常超 64 KB）
    if (row.type === "api-request" || row.type === "api-request-blob" || row.type === "api-request-shape") {
      if (status === null || status === "done") start(t);
      else since ||= t;
      continue;
    }
    if (row.type === "tools-used") {
      if (status === null) start(t);
      continue;
    }
    if (row.type !== "user" && row.type !== "assistant") continue;
    const message = (row.message ?? {}) as Row;
    const content = message.content ?? row.content;
    const blocks = (Array.isArray(content) ? content : [{ type: "text", text: str(content) }]) as Row[];
    if (row.type === "user") {
      if (blocks.some((block) => block?.type === "tool_result")) {
        for (const block of blocks) {
          if (block?.type !== "tool_result") continue;
          const id = str(block.tool_use_id);
          if (!pending.delete(id)) pending.delete("");
          if (ask && ask.id === id) ask = undefined;
        }
        // 有的工具交了结果这一轮就结束（子代理交最终结果那种），这一行带 toolEndsTurn
        if (row.toolEndsTurn === true && status !== "done") { status = "done"; doneAt = t; tool = undefined; ended = "ok"; pending.clear(); continue; }
        if (status === null || status === "done") { since = t; doneAt = undefined; ended = undefined; }
        ({ status, tool } = settle(pending));
        continue;
      }
      for (const block of blocks) {
        if (block?.type !== "text") continue;
        const raw = str(block.text);
        const cleaned = claudeUserText(raw);
        if (cleaned.event === "已中断") { status = "done"; doneAt = t; tool = undefined; ended = "interrupted"; ask = undefined; pending.clear(); }
        else if (cleaned.text || cleaned.event === "上下文已压缩，从摘要继续" || raw.includes("<task-notification>")) start(t);
      }
      continue;
    }
    // API 报错（限流、过载、额度用完……）：Claude Code 写一条 isApiErrorMessage 的回复，这一轮就停了
    if (row.isApiErrorMessage === true) { status = "done"; doneAt = t; tool = undefined; ended = "error"; ask = undefined; pending.clear(); continue; }
    if (DONE_STOPS.has(str(message.stop_reason))) { status = "done"; doneAt = t; tool = undefined; ended = "ok"; ask = undefined; pending.clear(); continue; }
    // 这一轮的提问在读到的范围之前：以第一条回复为准
    if (status === null || status === "done") start(t);
    else since ||= t;
    const uses = blocks.filter((block) => block?.type === "tool_use");
    for (const block of uses) {
      pending.set(str(block.id), str(block.name));
      ask = askOf(str(block.name), block.input, str(block.id), t) ?? ask;
    }
    if (uses.length || pending.size) ({ status, tool } = settle(pending));
    else status = "thinking";
  }
  if (!status) return null;
  return { status, since: since || first, at, tool, doneAt, ...(status === "done" && ended ? { ended } : {}), ...(status !== "done" && ask ? { ask } : {}) };
}

/** Codex：task_started / task_complete 之间算在跑；有没回结果的工具调用就是在跑工具。 */
export function inferCodex(lines: string[]): Inferred | null {
  let status: TaskStatus | null = null, since = 0, at = 0, first = 0, tool: string | undefined, doneAt: number | undefined, ended: TurnEnd | undefined, ask: AgentAsk | undefined;
  const pending = new Map<string, string>();
  for (const row of rows(lines)) {
    const t = stamp(row.timestamp) || at;
    if (t) { at = t; first ||= t; }
    const payload = (row.payload ?? {}) as Row;
    if (row.type === "event_msg") {
      if (payload.type === "task_started") { status = "thinking"; since = t; tool = undefined; doneAt = undefined; ended = undefined; ask = undefined; pending.clear(); }
      // error 是这一轮出错停下（stream_error 只是在重试，不算）；出错后可能还会跟一条 task_complete，仍算出错
      else if (payload.type === "error" && status !== "done") { status = "done"; doneAt = t; tool = undefined; ended = "error"; pending.clear(); }
      else if (payload.type === "task_complete" || payload.type === "turn_aborted") {
        if (status !== "done" || ended !== "error") ended = payload.type === "turn_aborted" ? "interrupted" : "ok";
        status = "done"; doneAt ||= t; tool = undefined; pending.clear();
      } else if (status === null && payload.type) {
        status = "thinking";
      }
      continue;
    }
    if (row.type === "token_usage_record" || row.type === "world_state" || row.type === "turn_context") {
      if (status === null) status = "thinking";
      continue;
    }
    if (row.type !== "response_item" || status === "done") continue;
    if (status === null) status = "thinking";
    if (payload.type === "function_call" || payload.type === "custom_tool_call") {
      pending.set(str(payload.call_id), str(payload.name));
      status = "tool"; tool = str(payload.name) || undefined;
      ask = askOf(str(payload.name), payload.arguments, str(payload.call_id), t) ?? ask;
    } else if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
      pending.delete(str(payload.call_id));
      if (ask && ask.id === str(payload.call_id)) ask = undefined;
      if (!pending.size) { status = "thinking"; tool = undefined; }
      else { status = "tool"; tool = [...pending.values()].at(-1) || undefined; }
    }
  }
  if (!status) return null;
  return { status, since: since || first, at, tool, doneAt, ...(status === "done" && ended ? { ended } : {}), ...(status !== "done" && ask ? { ask } : {}) };
}

/** 工具调用都有结果了回到思考，否则显示最后一个还在跑的。 */
function settle(pending: Map<string, string>) {
  return pending.size ? { status: "tool" as const, tool: [...pending.values()].at(-1) || undefined } : { status: "thinking" as const, tool: undefined };
}

/** Grok Build：updates.jsonl 里的 session/update。用户的话、回复都是一小块一小块的，连着的几块算一条。 */
export function inferGrok(lines: string[]): Inferred | null {
  let status: TaskStatus | null = null, since = 0, at = 0, first = 0, tool: string | undefined, doneAt: number | undefined, ended: TurnEnd | undefined, ask: AgentAsk | undefined;
  const pending = new Map<string, string>(), children = new Set<string>();
  const start = (t: number) => { status = "thinking"; since = t; tool = undefined; doneAt = undefined; ended = undefined; ask = undefined; pending.clear(); };
  for (const row of rows(lines)) {
    const t = stamp(row.timestamp) || at;
    if (t) { at = t; first ||= t; }
    const update = (row.params?.update ?? {}) as Row;
    const kind = str(update.sessionUpdate);
    if (kind === "subagent_spawned") children.add(str(update.child_session_id));
    else if (kind === "subagent_finished") children.delete(str(update.child_session_id));
    else if (kind === "user_message_chunk") { if (status === null || status === "done") start(t); }
    else if (kind === "turn_completed") {
      const stop = str(update.stop_reason);
      status = "done"; doneAt = t; tool = undefined; ask = undefined; pending.clear();
      ended = stop === "cancelled" ? "interrupted" : stop === "error" ? "error" : "ok";
    } else if (kind === "agent_message_chunk" || kind === "agent_thought_chunk" || kind === "tool_call") {
      // 这一轮的提问在读到的范围之前：以第一条回复为准
      if (status === null || status === "done") start(t);
      else since ||= t;
      if (kind !== "tool_call") continue;
      const id = str(update.toolCallId), name = str(update._meta?.["x.ai/tool"]?.name) || str(update.title);
      pending.set(id, name);
      ({ status, tool } = settle(pending));
      ask = askOf(name, update.rawInput, id, t) ?? ask;
    } else if (kind === "tool_call_update" && status !== "done") {
      const id = str(update.toolCallId), name = str(update._meta?.["x.ai/tool"]?.name) || str(update.title);
      if (update.status === "completed" || update.status === "failed") {
        pending.delete(id);
        if (ask && ask.id === id) ask = undefined;
        ({ status, tool } = settle(pending));
      } else if (id) {
        if (!pending.has(id) || name) pending.set(id, name || pending.get(id) || "");
        ({ status, tool } = settle(pending));
      }
    } else if ((kind === "retry_state" || kind === "auto_compact_started" || kind === "compaction_checkpoint" || kind === "auto_compact_completed" || kind === "task_backgrounded" || kind === "task_completed") && status === null) {
      status = "thinking";
    }
  }
  if (!status) return null;
  const done = status === "done";
  return { status, since: since || first, at, tool, doneAt, ...(done && ended ? { ended } : {}), ...(!done && ask ? { ask } : {}), ...(children.size ? { children: [...children].filter(Boolean) } : {}) };
}

/** Grok Build 的 events.jsonl：每行都很短（turn_started / phase_changed / tool_started / permission_requested / turn_ended），做超大工具输出或等权限时的补充。 */
export function inferGrokEvents(lines: string[]): Inferred | null {
  let status: TaskStatus | null = null, since = 0, at = 0, first = 0, tool: string | undefined, doneAt: number | undefined, ended: TurnEnd | undefined;
  let waitingPerm = false;
  const start = (t: number) => { status = "thinking"; since = t; tool = undefined; doneAt = undefined; ended = undefined; waitingPerm = false; };
  for (const row of rows(lines)) {
    const t = stamp(row.ts ?? row.timestamp) || at;
    if (t) { at = t; first ||= t; }
    const type = str(row.type);
    if (type === "turn_started") { start(t); continue; }
    if (type === "turn_ended") {
      const outcome = str(row.outcome);
      status = "done"; doneAt = t; tool = undefined; waitingPerm = false;
      ended = outcome === "cancelled" ? "interrupted" : outcome === "error" ? "error" : "ok";
      continue;
    }
    if (type === "loop_started" || type === "first_token") {
      if (status === null || status === "done") start(t);
    } else if (type === "phase_changed") {
      if (status === null || status === "done") start(t);
      if (row.phase === "permission_prompt") { waitingPerm = true; status = "waiting"; }
      else if (row.phase === "tool_execution") status = waitingPerm ? "waiting" : "tool";
      else if (row.phase === "waiting_for_model" || row.phase === "streaming_reasoning" || row.phase === "streaming_text") {
        if (!waitingPerm && !tool) status = "thinking";
      }
    } else if (type === "tool_started") {
      if (status === null || status === "done") start(t);
      tool = str(row.tool_name) || tool;
      status = waitingPerm ? "waiting" : "tool";
    } else if (type === "permission_requested") {
      if (status === null || status === "done") start(t);
      waitingPerm = true;
      tool = str(row.tool_name) || tool;
      status = "waiting";
    } else if (type === "permission_resolved") {
      waitingPerm = false;
      if (status === "waiting") status = tool ? "tool" : "thinking";
    } else if (type === "tool_completed") {
      if (status === null || status === "done") start(t);
      waitingPerm = false;
      tool = undefined;
      status = "thinking";
    }
  }
  if (!status) return null;
  return { status, since: since || first, at, tool, doneAt, ...(status === "done" && ended ? { ended } : {}) };
}

/** DeepSeek Harness：turn/start 到 turn/end 之间算在跑；要你批准（approval/asked）还没决定或调了 ask_user_question / exit_plan_mode 就是在等你。 */
export function inferDeepseek(lines: string[]): Inferred | null {
  let status: TaskStatus | null = null, since = 0, at = 0, first = 0, tool: string | undefined, doneAt: number | undefined, ended: TurnEnd | undefined, ask: AgentAsk | undefined;
  const pending = new Map<string, string>(), approvals = new Set<string>();
  for (const row of rows(lines)) {
    const t = stamp(row.time) || at;
    if (t) { at = t; first ||= t; }
    const data = (row.data ?? {}) as Row;
    if (row.type === "turn/start") { status = "thinking"; since = t; tool = undefined; doneAt = undefined; ended = undefined; ask = undefined; pending.clear(); approvals.clear(); continue; }
    if (row.type === "turn/end") {
      const reason = str(data.reason?.kind).toLowerCase();
      ended = /cancel|interrupt|abort/.test(reason) ? "interrupted" : /error|fail/.test(reason) ? "error" : "ok";
      status = "done"; doneAt = t; tool = undefined; ask = undefined; pending.clear(); approvals.clear();
      continue;
    }
    if (status === "done") continue;
    if (row.type === "step/start" || row.type === "user/message" || row.type === "assistant/message" || row.type === "tool/call" || row.type === "approval/asked") {
      if (status === null) { status = "thinking"; since = t; }
      else since ||= t;
    }
    if (row.type === "tool/call") {
      const id = str(data.callId), name = str(data.name);
      pending.set(id, name);
      ask = askOf(name, data.arguments ?? data.input, id, t) ?? ask;
    } else if (row.type === "tool/result") {
      const id = str(data.message?.toolCallId ?? data.callId);
      pending.delete(id);
      if (ask && ask.id === id) ask = undefined;
    } else if (row.type === "approval/asked") approvals.add(str(data.id));
    else if (row.type === "approval/decided") approvals.delete(str(data.id));
    else if (row.type !== "step/start" && row.type !== "user/message" && row.type !== "assistant/message") continue;
    if (status === null) continue;
    ({ status, tool } = settle(pending));
    if (approvals.size) { status = "waiting"; tool ||= str(data.toolName) || undefined; }
  }
  if (!status) return null;
  return { status, since: since || first, at, tool, doneAt, ...(status === "done" && ended ? { ended } : {}), ...(status !== "done" && ask ? { ask } : {}) };
}

/** pi：用户说话开始一轮，assistant 的 stopReason 说明这一步之后是去跑工具还是这一轮结束了。 */
export function inferPi(lines: string[]): Inferred | null {
  let status: TaskStatus | null = null, since = 0, at = 0, first = 0, tool: string | undefined, doneAt: number | undefined, ended: TurnEnd | undefined;
  const pending = new Map<string, string>();
  for (const row of rows(lines)) {
    if (row.type !== "message" || !row.message || typeof row.message !== "object") continue;
    const message = row.message as Row, t = stamp(row.timestamp) || stamp(message.timestamp) || at;
    if (t) { at = t; first ||= t; }
    if (message.role === "user") { status = "thinking"; since = t; tool = undefined; doneAt = undefined; ended = undefined; pending.clear(); continue; }
    if (message.role === "toolResult") {
      pending.delete(str(message.toolCallId));
      if (status !== null && status !== "done") ({ status, tool } = settle(pending));
      continue;
    }
    if (message.role !== "assistant") continue;
    const stop = str(message.stopReason);
    if (stop === "toolUse") {
      if (status === null || status === "done") { since = t; doneAt = undefined; ended = undefined; pending.clear(); }
      for (const part of (Array.isArray(message.content) ? message.content : []) as Row[]) if (part?.type === "toolCall") pending.set(str(part.id), str(part.name));
      ({ status, tool } = settle(pending));
    } else if (stop) {
      status = "done"; doneAt = t; tool = undefined; pending.clear();
      ended = stop === "aborted" ? "interrupted" : stop === "error" ? "error" : "ok";
    }
  }
  if (!status) return null;
  return { status, since: since || first, at, tool, doneAt, ...(status === "done" && ended ? { ended } : {}) };
}

/** Windows 持续持有写句柄时 mtime 可能不更新；以可信的事件时间和实际观察到的文件增长补足。 */
function lastActivityAt(inferred: Inferred | null, fileAt: number, now: number) {
  const at = inferred?.at;
  const eventAt = at != null && Number.isFinite(at) && at > 0 && at <= now + 60_000 ? Math.min(at, now) : 0;
  return Math.max(fileAt, eventAt);
}

/** 推出来的状态再看多久没动：太久没动的不算在跑；工具调用卡太久写成「可能在等你」；在问你的马上就是在等你。 */
export function liveStatus(
  inferred: Inferred,
  mtimeMs: number,
  now: number,
  opts?: { staleMs?: number; trustPhase?: boolean },
): TaskStatus | null {
  mtimeMs = lastActivityAt(inferred, mtimeMs, now);
  if (inferred.status === "done") return "done";
  if (inferred.ask || inferred.status === "waiting") return now - mtimeMs > ASK_STALE_MS ? null : "waiting";
  const staleLimit = opts?.staleMs ?? STALE_MS;
  if (now - mtimeMs > staleLimit) return null;
  if (!opts?.trustPhase && inferred.status === "tool" && now - mtimeMs > WAITING_MS) return "waiting";
  return inferred.status;
}

const clip = (text: string, max = 60) => { const one = text.replace(/\s+/g, " ").trim(); return one.length > max ? one.slice(0, max - 1) + "…" : one; };

/** 文件开头：会话 id、工作目录、第一句提问；是不是子代理。Claude 的 ai-title 取开头和结尾里最后出现的那个。 */
export function claudeHead(lines: string[]) {
  let id = "", cwd = "", title = "", prompt = "", side = false;
  for (const row of rows(lines)) {
    if (row.type === "ai-title" && typeof row.aiTitle === "string") title = row.aiTitle;
    if (row.type !== "user" && row.type !== "assistant") continue;
    if (row.isSidechain) side = true;
    if (!id && typeof row.sessionId === "string") id = row.sessionId;
    if (!cwd && typeof row.cwd === "string") cwd = row.cwd;
    if (prompt || row.type !== "user" || row.isMeta) continue;
    const content = row.message?.content ?? row.content;
    for (const block of (Array.isArray(content) ? content : [{ type: "text", text: str(content) }]) as Row[]) {
      if (block?.type === "text" && !prompt) prompt = claudeUserText(str(block.text)).text;
    }
  }
  return { id, cwd, title, prompt, side };
}

export function codexHead(lines: string[]) {
  let id = "", cwd = "", prompt = "", side = false, parentId = "", agentName = "";
  for (const row of rows(lines)) {
    const payload = (row.payload ?? {}) as Row;
    if (row.type === "session_meta") {
      const sub = payload.source && typeof payload.source === "object" ? (payload.source as Row).subagent : undefined;
      if (payload.parent_thread_id || sub !== undefined) {
        side = true;
        const spawn = sub && typeof sub === "object" ? (sub as Row).thread_spawn as Row | undefined : undefined;
        parentId ||= str(payload.parent_thread_id) || str(spawn?.parent_thread_id);
        agentName ||= str(spawn?.agent_nickname) || str(payload.agent_nickname)
          || str(spawn?.agent_role) || str(payload.agent_role)
          || str(payload.thread_source)
          || (typeof sub === "string" ? sub : str((sub as Row | undefined)?.other));
      }
      id ||= str(payload.id) || str(payload.session_id);
      cwd ||= str(payload.cwd);
    }
    if (prompt || row.type !== "response_item" || payload.type !== "message" || payload.role !== "user") continue;
    for (const item of Array.isArray(payload.content) ? payload.content : []) {
      if (item?.type === "input_text" && !prompt) prompt = codexUserText(str(item.text)).text;
    }
  }
  return { id, cwd, prompt, side, ...(parentId ? { parentId } : {}), ...(agentName ? { agentName } : {}) };
}

const textOf = (content: unknown) => typeof content === "string" ? content
  : Array.isArray(content) ? content.map((block) => (block?.type === "text" ? str(block.text) : "")).join("")
  : content && typeof content === "object" ? str((content as Row).text) : "";

/** Grok：updates.jsonl 开头第一句用户的话（分块的，拼到下一条别的更新为止）。 */
export function grokHead(lines: string[]) {
  let prompt = "", reading = false;
  for (const row of rows(lines)) {
    const update = (row.params?.update ?? {}) as Row;
    if (update.sessionUpdate === "user_message_chunk") { reading = true; prompt += textOf(update.content); }
    else if (reading) break;
  }
  return { prompt: prompt.trim() };
}

/** DeepSeek：session 行里的 id、工作目录、是不是委派出去的子会话；session/title 取最后一个。用户 fork（isSeeded=true 且 delegationDepth=0）不算子会话。 */
export function deepseekHead(lines: string[]) {
  let id = "", cwd = "", title = "", prompt = "", side = false, parentId = "", agentName = "";
  for (const row of rows(lines)) {
    if (row.type === "session") {
      id ||= str(row.id);
      cwd ||= str(row.cwd);
      const depth = Number(row.delegationDepth);
      const isSub = row.origin === "subagent" || (Number.isFinite(depth) && depth > 0);
      if (isSub) {
        side = true;
        parentId ||= str(row.parentSession);
        agentName ||= str(row.agentPreset) || str(row.agentName);
      }
    } else if (row.type === "session/title" && typeof row.data?.title === "string") title = row.data.title;
    else if (row.type === "user/message" && !prompt) prompt = textOf(row.data?.content);
  }
  return { id, cwd, title, prompt, side, ...(parentId ? { parentId } : {}), ...(agentName ? { agentName } : {}) };
}

/** pi：session 行里的 id、工作目录；session_info 里的名字取最后一个。 */
export function piHead(lines: string[]) {
  let id = "", cwd = "", title = "", prompt = "";
  for (const row of rows(lines)) {
    if (row.type === "session") { id ||= str(row.id); cwd ||= str(row.cwd); }
    else if (row.type === "session_info" && typeof row.name === "string") title = row.name;
    else if (row.type === "message" && row.message?.role === "user" && !prompt) prompt = textOf(row.message.content);
  }
  return { id, cwd, title, prompt };
}

type Entry = {
  file: string; kind: TaskKind; size: number; mtimeMs: number; ctimeMs?: number; changedAt?: number; auxSize?: number; auxMtimeMs?: number; auxCtimeMs?: number;
  task: AgentTask | null; inferred: Inferred | null; read: boolean; last?: TaskStatus | null; lastAsk?: string;
  knownChildren?: Set<string>; finishedChildren?: Set<string>; childNames?: Map<string, string>;
};
/** 子代理的会话文件（Claude / Codex / Grok / DeepSeek）；parent 为主会话文件路径，parentKey 为主会话 key。 */
type SubEntry = {
  file: string; kind: "claude" | "codex" | "grok" | "deepseek"; id: string; key: string;
  parent?: string; parentKey?: string; name: string;
  size: number; mtimeMs: number; ctimeMs?: number; changedAt?: number; auxSize?: number; auxMtimeMs?: number; auxCtimeMs?: number; inferred: Inferred | null; read: boolean;
};
type SubBucket = { count: number; at: number; children: SubagentBrief[]; ask?: AgentAsk };
type AgyChildLike = {
  id: string; name?: string; status?: string; running?: boolean;
  phase?: "thinking" | "tool" | "waiting"; tool?: string;
  ask?: string | { id: string; name: string; args: string; at: number };
  updatedAt?: number; since?: number; swarm?: boolean;
};
type AgyActivityLike = Omit<ReturnType<typeof readAntigravityActivity>[number], "children"> & {
  agentName?: string; parentId?: string; swarm?: boolean; swarmTitle?: string;
  ownRunning?: boolean; summaryActive?: boolean; swarmWaiting?: boolean; pendingContinuation?: boolean; swarmAliveWorkers?: number;
  children?: AgyChildLike[];
};
type AgySettle = {
  since: number;
  notify: boolean;
  ended?: TurnEnd;
  taskSince: number;
  seenAt: number;
};
type AgyHolder = {
  last?: TaskStatus | null;
  lastAsk?: string;
  /** 本轮活跃周期里，主协调器自身是否真正跑过（用于区分「仅 Swarm worker 跑完一阶段」与「协调器亲自汇总回复用户」）。 */
  coordRan?: boolean;
  /** 协调器自身从运行变为静止的时间戳（用于判断子代理是短暂收尾还是新一轮独立阶段）。 */
  coordIdleAt?: number;
  /** 上一次扫描时该会话是否存在活跃子代理。 */
  hadActiveSubs?: boolean;
  /** 上一次扫描时主会话是否正在跑脚本/工具（避免后台脚本刚结束、下一轮唤醒前 1~4 秒误弹完成音）。 */
  hadToolPhase?: boolean;
  /** 上一次扫描是否为 Swarm 会话。 */
  wasSwarm?: boolean;
  /** Swarm / 子代理 / 脚本交接稳定期状态。 */
  settle?: AgySettle;
  /** 非 Swarm 对话因 pendingContinuation 超过稳定期静默收尾的时间，用于最终回复晚落盘时补报一次完成。 */
  suppressedPendingAt?: number;
};
const SUB_ORDER: Record<SubagentStatus, number> = { waiting: 0, working: 1, idle: 2 };
function sortChildren(list: SubagentBrief[]): SubagentBrief[] {
  return [...list].sort((a, b) => SUB_ORDER[a.status] - SUB_ORDER[b.status] || b.updatedAt - a.updatedAt);
}
function askSummary(ask: AgentAsk | undefined): string | undefined {
  if (!ask) return undefined;
  const text = ask.questions[0]?.question || (ask.tool === "ExitPlanMode" ? "等待批准计划" : ask.tool);
  return text ? clip(text, 120) : undefined;
}
function grokChildEvents(lines: string[]) {
  const spawned = new Map<string, string>();
  const finished = new Set<string>();
  for (const row of rows(lines)) {
    const update = (row.params?.update ?? {}) as Row;
    const kind = str(update.sessionUpdate);
    const child = str(update.child_session_id);
    if (!child) continue;
    if (kind === "subagent_spawned") {
      finished.delete(child);
      const label = str(update.description) || str(update.subagent_type) || str(update.agent_name);
      if (label || !spawned.has(child)) spawned.set(child, label);
    } else if (kind === "subagent_finished") {
      spawned.delete(child);
      finished.add(child);
    }
  }
  return { spawned, finished };
}
/** grok / deepseek / pi / antigravity 不给就不扫（测试只给前三个）。antigravity 是 ~/.gemini/antigravity 本身。 */
export type ActivityRoots = { claude: string; codex: string; codexIndex: string; grok?: string; deepseek?: string; pi?: string; antigravity?: string; antigravityCli?: string };
export function defaultRoots(): ActivityRoots {
  return {
    claude: path.join(cliDir("claude"), "projects"), codex: path.join(cliDir("chatgpt"), "sessions"), codexIndex: path.join(cliDir("chatgpt"), "session_index.jsonl"),
    grok: path.join(cliDir("grok"), "sessions"), deepseek: path.join(dshRoot(), "sessions"), pi: piSessionsDir(),
    antigravity: antigravityDir(), antigravityCli: antigravityCliDir(),
  };
}
const DEEPSEEK_FILE = "session.v4.jsonl.zstd";

async function readEnds(file: string, size: number, check?: (tail: string[]) => unknown) {
  const handle = await fs.open(file, "r");
  try {
    const part = async (start: number, length: number) => { const buffer = Buffer.allocUnsafe(length); const { bytesRead } = await handle.read(buffer, 0, length, start); return buffer.subarray(0, bytesRead).toString("utf8"); };
    if (size <= CHUNK * 2) { const all = (await part(0, size)).split(/\r?\n/); return { head: all, tail: all }; }
    const head = (await part(0, CHUNK)).split(/\r?\n/).slice(0, -1);
    let tailLen = CHUNK;
    let tail = (await part(size - tailLen, tailLen)).split(/\r?\n/).slice(1);
    // 有的工具返回超大单行或连续写入超 64 KB 的附件/进度块（如 Grok 的大 tool_call_update、Claude 的大 attachment、Codex 的大图消息），64 KB 尾巴里还没有能推出状态的行：逐步往前扩到能推出状态为止
    while ((check ? !check(tail) : !tail.some((line) => line.startsWith("{"))) && tailLen < size && tailLen < MAX_TAIL_CHUNK) {
      tailLen = Math.min(size, tailLen * 4, MAX_TAIL_CHUNK);
      const raw = (await part(size - tailLen, tailLen)).split(/\r?\n/);
      tail = size > tailLen ? raw.slice(1) : raw;
    }
    return { head, tail };
  } finally { await handle.close(); }
}

async function list(dir: string) { try { return await fs.readdir(dir, { withFileTypes: true }); } catch { return []; } }

export class ActivityScanner {
  private entries = new Map<string, Entry>();
  private subs = new Map<string, SubEntry>();
  private finishedGrokChildren = new Set<string>();
  private lastFull = 0;
  private titles = { mtimeMs: -1, map: new Map<string, string>() };
  /** Antigravity 的对话：上一次的状态（和上面 entries 的 last / lastAsk 一个意思，另记 Swarm 阶段交接状态）。 */
  private agy = new Map<string, AgyHolder>();
  /** 超过 KEEP_MS 的旧父会话下仍有活跃子代理（Codex / Grok / DeepSeek）时的兜底跟踪槽。 */
  private orphanSubs = new Map<string, { last?: TaskStatus | null; lastAsk?: string }>();
  constructor(private roots: ActivityRoots = defaultRoots(), private now: () => number = Date.now) {}

  /** 两小时内变化的会话文件。日期目录是创建时间，Codex 恢复旧会话时必须检查旧日期；ctime 只用于发现，不作为活跃证据。 */
  private async discover(now: number) {
    const found: { file: string; kind: TaskKind }[] = [];
    for (const project of await list(this.roots.claude)) {
      if (!project.isDirectory()) continue;
      const dir = path.join(this.roots.claude, project.name);
      for (const item of await list(dir)) if (item.isFile() && item.name.endsWith(".jsonl")) found.push({ file: path.join(dir, item.name), kind: "claude" });
    }
    for (const year of await list(this.roots.codex)) {
      if (!year.isDirectory() || !/^\d{4}$/.test(year.name)) continue;
      for (const month of await list(path.join(this.roots.codex, year.name))) {
        if (!month.isDirectory() || !/^\d{2}$/.test(month.name)) continue;
        for (const day of await list(path.join(this.roots.codex, year.name, month.name))) {
          if (!day.isDirectory() || !/^\d{2}$/.test(day.name)) continue;
          const dir = path.join(this.roots.codex, year.name, month.name, day.name);
          for (const item of await list(dir)) if (item.isFile() && item.name.endsWith(".jsonl")) found.push({ file: path.join(dir, item.name), kind: "codex" });
        }
      }
    }
    // Grok：sessions/<工作目录>/<会话 id>/updates.jsonl；DeepSeek：sessions/<项目>/session-<id>/session.v4.jsonl.zstd；pi：sessions/<项目>/*.jsonl
    const nested = async (root: string | undefined, kind: TaskKind, name: string) => {
      if (!root) return;
      for (const project of await list(root)) {
        if (!project.isDirectory()) continue;
        for (const session of await list(path.join(root, project.name))) if (session.isDirectory()) found.push({ file: path.join(root, project.name, session.name, name), kind });
      }
    };
    await nested(this.roots.grok, "grok", "updates.jsonl");
    await nested(this.roots.deepseek, "deepseek", DEEPSEEK_FILE);
    if (this.roots.pi) {
      for (const project of await list(this.roots.pi)) {
        if (!project.isDirectory()) continue;
        const dir = path.join(this.roots.pi, project.name);
        for (const item of await list(dir)) if (item.isFile() && item.name.endsWith(".jsonl")) found.push({ file: path.join(dir, item.name), kind: "pi" });
      }
    }
    for (const { file, kind } of found) {
      if (this.entries.has(file)) continue;
      try {
        const stat = await fs.stat(file);
        let changed = Math.max(stat.mtimeMs, stat.ctimeMs);
        if (kind === "grok") {
          try { const aux = await fs.stat(path.join(path.dirname(file), "events.jsonl")); changed = Math.max(changed, aux.mtimeMs, aux.ctimeMs); } catch { /* 没有旁路事件 */ }
        }
        if (now - changed <= KEEP_MS) this.entries.set(file, { file, kind, size: -1, mtimeMs: stat.mtimeMs, task: null, inferred: null, read: false });
      } catch { /* 刚好被删了 */ }
    }
    // 子代理：Claude 主会话旁边的 <会话 id>/subagents/（即使主文件已超过 KEEP_MS 未写，只要子代理仍在动也要发现并拉起主会话）
    const claudeSubDirs = new Map<string, string>();
    for (const entry of this.entries.values()) {
      if (entry.kind === "claude") claudeSubDirs.set(path.join(entry.file.slice(0, -".jsonl".length), "subagents"), entry.file);
    }
    for (const project of await list(this.roots.claude)) {
      if (!project.isDirectory()) continue;
      const pDir = path.join(this.roots.claude, project.name);
      for (const item of await list(pDir)) {
        if (!item.isDirectory()) continue;
        const subDir = path.join(pDir, item.name, "subagents");
        if (!claudeSubDirs.has(subDir)) claudeSubDirs.set(subDir, path.join(pDir, item.name + ".jsonl"));
      }
    }
    for (const [dir, parentFile] of claudeSubDirs) {
      let hasActiveSub = false;
      for (const item of await list(dir)) {
        if (!item.isFile() || !item.name.endsWith(".jsonl")) continue;
        const file = path.join(dir, item.name);
        if (this.subs.has(file)) { hasActiveSub = true; continue; }
        try {
          const stat = await fs.stat(file);
          if (now - Math.max(stat.mtimeMs, stat.ctimeMs) <= KEEP_MS) {
            const id = path.basename(file, ".jsonl");
            this.subs.set(file, { file, kind: "claude", id, key: `claude:${id}`, parent: parentFile, name: "", size: -1, mtimeMs: stat.mtimeMs, inferred: null, read: false });
            hasActiveSub = true;
          }
        } catch { /* 刚好被删了 */ }
      }
      if (hasActiveSub && !this.entries.has(parentFile)) {
        try {
          const pStat = await fs.stat(parentFile);
          this.entries.set(parentFile, { file: parentFile, kind: "claude", size: -1, mtimeMs: pStat.mtimeMs, task: null, inferred: null, read: false });
        } catch { /* 主文件不存在时跳过 */ }
      }
    }
  }

  /** 下一次 scan 先把目录全扫一遍（会话目录里有文件变了：可能是新会话、新子代理）。 */
  poke() { this.lastFull = 0; }
  /** 这个文件是不是已经在跟踪列表里了（不在的话说明是新会话或旧会话刚恢复，需要 poke 重扫目录）。 */
  knows(file: string) {
    if (this.entries.has(file) || this.subs.has(file)) return true;
    if (file.endsWith("events.jsonl")) {
      const updates = path.join(path.dirname(file), "updates.jsonl");
      return this.entries.has(updates) || this.subs.has(updates);
    }
    return false;
  }
  /** 值得盯着的目录（里面的 .jsonl 变了就该看一次）。 */
  watchRoots() { return [this.roots.claude, this.roots.codex, this.roots.grok, this.roots.deepseek, this.roots.pi, this.roots.antigravity, this.roots.antigravityCli].filter((dir): dir is string => !!dir); }
  /**
   * 精细化的文件监听范围：Antigravity 根目录仅监听顶层（conversation_summaries.db*），
   * conversations/ 仅监听顶层（<uuid>.db*），brain/ 也仅监听顶层目录增删（避免递归订阅上万个 scratch/日志/产物文件引发 ReadDirectoryChangesW 风暴；
   * 活跃会话的 swarm/ 与 subagents/ 由 desk-pet 按需做非递归精确监听）。
   */
  watchSpecs(): { dir: string; recursive: boolean }[] {
    const specs: { dir: string; recursive: boolean }[] = [];
    for (const dir of [this.roots.claude, this.roots.codex, this.roots.grok, this.roots.deepseek, this.roots.pi]) {
      if (dir) specs.push({ dir, recursive: true });
    }
    for (const root of [this.roots.antigravity, this.roots.antigravityCli]) {
      if (!root) continue;
      specs.push(
        { dir: root, recursive: false },
        { dir: path.join(root, "conversations"), recursive: false },
        { dir: path.join(root, "brain"), recursive: false },
      );
    }
    return specs;
  }

  /** 返回 Antigravity 与 Antigravity CLI 的根目录列表，供桌宠按活跃会话精准挂接非递归 swarm/subagents 监听。 */
  antigravityRoots(): string[] {
    return [this.roots.antigravity, this.roots.antigravityCli].filter((dir): dir is string => !!dir);
  }

  private async readClaudeSubMeta(file: string): Promise<string> {
    try {
      const metaFile = file.slice(0, -".jsonl".length) + ".meta.json";
      const meta = JSON.parse(await fs.readFile(metaFile, "utf8")) as Row;
      return str(meta?.description) || str(meta?.agentType) || "";
    } catch { return ""; }
  }

  /** 各主会话下正在跑的子代理：按主会话文件路径和主会话 key 分别归集（支持 Claude / Codex / Grok / DeepSeek）。 */
  private async scanSubs(now: number) {
    const byFile = new Map<string, SubBucket>();
    const byKey = new Map<string, SubBucket>();
    const pushBucket = (map: Map<string, SubBucket>, k: string, brief: SubagentBrief, ask?: AgentAsk) => {
      const hit = map.get(k) ?? { count: 0, at: 0, children: [] };
      if (!hit.children.some((c) => c.key === brief.key)) {
        hit.children.push(brief);
        if (brief.status !== "idle") hit.count += 1;
      }
      hit.at = Math.max(hit.at, brief.updatedAt);
      if (ask && (!hit.ask || ask.at >= hit.ask.at)) hit.ask = ask;
      map.set(k, hit);
    };
    const subParentByKey = new Map<string, { parent?: string; parentKey?: string }>();
    for (const cand of this.subs.values()) {
      if (cand.parent || cand.parentKey) subParentByKey.set(cand.key, { parent: cand.parent, parentKey: cand.parentKey });
    }
    for (const sub of [...this.subs.values()]) {
      let stat;
      try { stat = await fs.stat(sub.file); } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") this.subs.delete(sub.file);
        continue;
      }
      let auxSize = sub.auxSize, auxMtimeMs = sub.auxMtimeMs, auxCtimeMs = sub.auxCtimeMs;
      if (sub.kind === "grok") {
        try {
          const evStat = await fs.stat(path.join(path.dirname(sub.file), "events.jsonl"));
          auxSize = evStat.size; auxMtimeMs = evStat.mtimeMs; auxCtimeMs = evStat.ctimeMs;
        } catch { auxSize = undefined; auxMtimeMs = undefined; auxCtimeMs = undefined; }
      }
      const mtimeMs = Math.max(stat.mtimeMs, auxMtimeMs ?? 0);
      if (!sub.read || stat.size !== sub.size || mtimeMs !== sub.mtimeMs || stat.ctimeMs !== sub.ctimeMs || auxSize !== sub.auxSize || auxCtimeMs !== sub.auxCtimeMs) {
        if (sub.size >= 0 && (stat.size !== sub.size || auxSize !== sub.auxSize)) sub.changedAt = now;
        sub.size = stat.size; sub.mtimeMs = mtimeMs; sub.ctimeMs = stat.ctimeMs; sub.auxSize = auxSize; sub.auxMtimeMs = auxMtimeMs; sub.auxCtimeMs = auxCtimeMs; sub.read = true;
        try {
          if (sub.kind === "deepseek") {
            const lines = zstdFrames(await fs.readFile(sub.file)).text.split("\n");
            const top = deepseekHead(lines);
            sub.name ||= clip(top.agentName || top.title || top.prompt || sub.id.slice(0, 12), 36);
            sub.inferred = inferDeepseek(lines);
          } else if (sub.kind === "claude") {
            const infer = (lines: string[]) => inferClaude(lines, { sidechain: true });
            const { head, tail } = await readEnds(sub.file, sub.size, infer);
            sub.inferred = infer(tail);
            if (!sub.name) {
              const metaName = await this.readClaudeSubMeta(sub.file);
              const top = claudeHead(head);
              sub.name = clip(metaName || top.title || top.prompt || sub.id.replace(/^agent-/, ""), 36);
            }
          } else if (sub.kind === "codex") {
            const { head, tail } = await readEnds(sub.file, sub.size, inferCodex);
            sub.inferred = inferCodex(tail);
            if (!sub.name) {
              const top = codexHead(head);
              sub.name = clip(top.agentName || (await this.codexTitle(sub.id)) || top.prompt || sub.id.slice(0, 12), 36);
            }
          } else {
            const { head, tail } = await readEnds(sub.file, sub.size, inferGrok);
            let inferred = inferGrok(tail);
            const dir = path.dirname(sub.file);
            try {
              const summary = JSON.parse(await fs.readFile(path.join(dir, "summary.json"), "utf8")) as Row;
              const label = str(summary?.generated_title) || str(summary?.agent_name);
              if (label) sub.name = clip(label, 36);
              if (!sub.parentKey && str(summary?.parent_session_id)) sub.parentKey = `grok:${str(summary.parent_session_id)}`;
            } catch { /* summary.json 可能尚未生成 */ }
            if (!sub.name) sub.name = clip(grokHead(head).prompt || sub.id.slice(0, 12), 36);
            try {
              const evFile = path.join(dir, "events.jsonl");
              const evStat = await fs.stat(evFile);
              if (!inferred || Math.max(evStat.mtimeMs, evStat.ctimeMs) >= sub.mtimeMs - 2000) {
                const evInferred = inferGrokEvents((await readEnds(evFile, evStat.size, inferGrokEvents)).tail);
                if (!inferred) inferred = evInferred;
                else if (evInferred && evInferred.at >= inferred.at) {
                  inferred = { ...inferred, at: evInferred.at };
                  if (inferred.status !== "done" && evInferred.status === "waiting") inferred = { ...inferred, status: "waiting", tool: evInferred.tool ?? inferred.tool };
                }
              }
            } catch { /* 没有 events.jsonl */ }
            sub.inferred = inferred;
          }
        } catch { sub.read = false; }
      }
      const seenAt = lastActivityAt(sub.inferred, Math.max(sub.mtimeMs, sub.changedAt ?? 0), now);
      if (now - seenAt > KEEP_MS) { this.subs.delete(sub.file); continue; }
      const staleLimit = sub.inferred?.ask ? ASK_STALE_MS : SUB_STALE_MS;
      if (now - seenAt > staleLimit) continue;
      const subLive = sub.inferred ? liveStatus(sub.inferred, seenAt, now) : null;
      if (!subLive || subLive === "done") continue;
      const displayName = clip(sub.name || sub.id.slice(0, 12), 36);
      const subAsk = sub.inferred?.ask ? { ...sub.inferred.ask, from: displayName } : undefined;
      const askText = askSummary(subAsk);
      const brief: SubagentBrief = {
        key: sub.key,
        id: sub.id,
        name: displayName,
        status: subLive === "waiting" ? "waiting" : "working",
        ...(sub.inferred?.tool ? { tool: sub.inferred.tool } : {}),
        since: sub.inferred?.since || seenAt,
        updatedAt: seenAt,
        ...(askText ? { ask: askText } : {}),
      };
      // 多级嵌套子代理（A → B → C）：沿 parentKey 向上归集到顶层主会话，避免孙代理找不到父任务而被丢弃
      let rootParent = sub.parent;
      let rootParentKey = sub.parentKey;
      if (rootParentKey) {
        const seenKeys = new Set<string>([sub.key]);
        for (let depth = 0; depth < 8 && rootParentKey; depth++) {
          if (seenKeys.has(rootParentKey)) break;
          seenKeys.add(rootParentKey);
          const upper = subParentByKey.get(rootParentKey);
          if (!upper || (!upper.parent && !upper.parentKey)) break;
          if (upper.parent) rootParent = upper.parent;
          if (upper.parentKey) rootParentKey = upper.parentKey;
          else break;
        }
      }
      if (rootParent) pushBucket(byFile, rootParent, brief, subAsk);
      if (rootParentKey) pushBucket(byKey, rootParentKey, brief, subAsk);
    }
    return { byFile, byKey };
  }

  private async codexTitle(id: string) {
    try {
      const stat = await fs.stat(this.roots.codexIndex);
      if (stat.mtimeMs !== this.titles.mtimeMs) {
        const map = new Map<string, string>();
        for (const row of rows((await fs.readFile(this.roots.codexIndex, "utf8")).split(/\r?\n/))) if (typeof row.id === "string" && typeof row.thread_name === "string") map.set(row.id, row.thread_name);
        this.titles = { mtimeMs: stat.mtimeMs, map };
      }
    } catch { /* 没有索引就用第一句提问 */ }
    return this.titles.map.get(id) ?? "";
  }

  private async load(entry: Entry) {
    if (entry.kind === "deepseek") {
      const lines = zstdFrames(await fs.readFile(entry.file)).text.split("\n");
      entry.read = true;
      const top = deepseekHead(lines);
      const id = top.id || path.basename(path.dirname(entry.file)).replace(/^session-/, "");
      if (top.side) {
        entry.inferred = null; entry.task = null;
        if (top.parentId) {
          const name = clip(top.agentName || top.title || top.prompt || id.slice(0, 12), 36);
          const existing = this.subs.get(entry.file);
          if (existing) { existing.parentKey = `deepseek:${top.parentId}`; existing.name ||= name; }
          else this.subs.set(entry.file, { file: entry.file, kind: "deepseek", id, key: `deepseek:${id}`, parentKey: `deepseek:${top.parentId}`, name, size: -1, mtimeMs: entry.mtimeMs, inferred: null, read: false });
        }
        return;
      }
      entry.inferred = inferDeepseek(lines);
      entry.task = { key: `deepseek:${id}`, kind: "deepseek", agent: AGENT.deepseek, id, title: clip(top.title || top.prompt || "未命名会话"), project: path.basename(top.cwd), status: "thinking", since: 0, updatedAt: 0 };
      return;
    }
    const infer = entry.kind === "grok" ? inferGrok : entry.kind === "pi" ? inferPi : entry.kind === "claude" ? inferClaude : inferCodex;
    const { head, tail } = await readEnds(entry.file, entry.size, infer);
    entry.read = true;
    if (entry.kind === "grok") {
      const dir = path.dirname(entry.file);
      let summary: Row = {};
      try { summary = JSON.parse(await fs.readFile(path.join(dir, "summary.json"), "utf8")) ?? {}; } catch { /* 刚建的会话还没有 */ }
      const id = path.basename(dir);
      if (summary.session_kind === "subagent") {
        entry.inferred = null; entry.task = null;
        if (this.finishedGrokChildren.has(entry.file)) {
          this.subs.delete(entry.file);
          return;
        }
        const name = clip(str(summary.generated_title) || str(summary.agent_name) || grokHead(head).prompt || id.slice(0, 12), 36);
        const parentId = str(summary.parent_session_id);
        const existing = this.subs.get(entry.file);
        if (existing) {
          if (name) existing.name = name;
          if (parentId && !existing.parentKey) existing.parentKey = `grok:${parentId}`;
        } else if (parentId) {
          this.subs.set(entry.file, { file: entry.file, kind: "grok", id, key: `grok:${id}`, parentKey: `grok:${parentId}`, name, size: -1, mtimeMs: entry.mtimeMs, inferred: null, read: false });
        }
        return;
      }
      let cwd = str(summary.info?.cwd);
      try { cwd ||= decodeURIComponent(path.basename(path.dirname(dir))); } catch { /* 目录名不是编码过的路径 */ }
      let inferred = inferGrok(tail);
      try {
        const evFile = path.join(dir, "events.jsonl");
        const evStat = await fs.stat(evFile);
        if (!inferred || Math.max(evStat.mtimeMs, evStat.ctimeMs) >= entry.mtimeMs - 2000) {
          const evInferred = inferGrokEvents((await readEnds(evFile, evStat.size, inferGrokEvents)).tail);
          if (!inferred) inferred = evInferred;
          else if (evInferred && evInferred.at >= inferred.at) {
            inferred = { ...inferred, at: evInferred.at };
            if (inferred.status !== "done" && evInferred.status === "waiting") inferred = { ...inferred, status: "waiting", tool: evInferred.tool ?? inferred.tool };
          }
        }
      } catch { /* 没有 events.jsonl 时只看 updates.jsonl */ }
      entry.inferred = inferred;
      entry.task = { key: `grok:${id}`, kind: "grok", agent: AGENT.grok, id, title: clip(str(summary.generated_title) || grokHead(head).prompt || "未命名会话"), project: path.basename(cwd), status: "thinking", since: 0, updatedAt: 0 };
      // 子代理是同一工作目录下的另一个会话（保留已见过的子代理直到 subagent_finished，避免父尾巴滚出 64 KB 后丢跟踪）
      entry.knownChildren ??= new Set();
      entry.finishedChildren ??= new Set();
      entry.childNames ??= new Map();
      const ev = grokChildEvents(tail);
      for (const doneChild of ev.finished) {
        entry.knownChildren.delete(doneChild);
        entry.finishedChildren.add(doneChild);
        const doneFile = path.join(path.dirname(dir), doneChild, "updates.jsonl");
        this.finishedGrokChildren.add(doneFile);
        this.subs.delete(doneFile);
      }
      for (const [child, label] of ev.spawned) {
        entry.finishedChildren.delete(child);
        this.finishedGrokChildren.delete(path.join(path.dirname(dir), child, "updates.jsonl"));
        entry.knownChildren.add(child);
        if (label) entry.childNames.set(child, clip(label, 36));
      }
      for (const child of entry.inferred?.children ?? []) {
        if (!entry.finishedChildren.has(child)) entry.knownChildren.add(child);
      }
      for (const child of entry.knownChildren) {
        const file = path.join(path.dirname(dir), child, "updates.jsonl");
        const label = entry.childNames.get(child) || "";
        const existing = this.subs.get(file);
        if (existing) {
          existing.parent = entry.file;
          if (label && !existing.name) existing.name = label;
        } else {
          this.subs.set(file, { file, kind: "grok", id: child, key: `grok:${child}`, parent: entry.file, name: label, size: -1, mtimeMs: 0, inferred: null, read: false });
        }
      }
      return;
    }
    if (entry.kind === "pi") {
      const top = piHead(head), end = piHead(tail);
      const id = top.id || path.basename(entry.file, ".jsonl").replace(/^[\dT:.Z-]+_/, "");
      entry.inferred = inferPi(tail);
      entry.task = { key: `pi:${id}`, kind: "pi", agent: AGENT.pi, id, title: clip(end.title || top.title || top.prompt || "未命名会话"), project: path.basename(top.cwd), status: "thinking", since: 0, updatedAt: 0 };
      return;
    }
    if (entry.kind === "claude") {
      const top = claudeHead(head), end = claudeHead(tail);
      if (top.side) { entry.inferred = null; entry.task = null; return; }
      const id = top.id || end.id || path.basename(entry.file, ".jsonl");
      entry.inferred = inferClaude(tail);
      entry.task = { key: `claude:${id}`, kind: "claude", agent: AGENT.claude, id, title: clip(end.title || top.title || top.prompt || end.prompt || "未命名会话"), project: path.basename(top.cwd || end.cwd || ""), status: "thinking", since: 0, updatedAt: 0 };
    } else {
      const top = codexHead(head);
      const id = top.id || path.basename(entry.file, ".jsonl").replace(/^rollout-[\dT:-]+-/, "");
      if (top.side) {
        entry.inferred = null; entry.task = null;
        if (top.parentId) {
          const name = clip(top.agentName || (await this.codexTitle(id)) || top.prompt || id.slice(0, 12), 36);
          const existing = this.subs.get(entry.file);
          if (existing) { existing.parentKey = `codex:${top.parentId}`; existing.name ||= name; }
          else this.subs.set(entry.file, { file: entry.file, kind: "codex", id, key: `codex:${id}`, parentKey: `codex:${top.parentId}`, name, size: -1, mtimeMs: entry.mtimeMs, inferred: null, read: false });
        }
        return;
      }
      entry.inferred = inferCodex(tail);
      entry.task = { key: `codex:${id}`, kind: "codex", agent: AGENT.codex, id, title: clip((await this.codexTitle(id)) || top.prompt || "未命名会话"), project: path.basename(top.cwd || ""), status: "thinking", since: 0, updatedAt: 0 };
    }
  }

  async scan(): Promise<ActivityState> {
    const now = this.now();
    if (now - this.lastFull >= FULL_SCAN_MS) { this.lastFull = now; await this.discover(now); }
    const running: AgentTask[] = [], recent: AgentTask[] = [], finished: string[] = [], failed: string[] = [], needsYou: string[] = [], asked: string[] = [];
    /** 一个会话这一次的状态：放进在跑 / 刚完成，和上一次比出做完了、出错了、问了你、在等你（holder 记着上一次）。 */
    const consider = (
      holder: { last?: TaskStatus | null; lastAsk?: string },
      base: AgentTask | null,
      inferred: Inferred | null,
      seen: number,
      sub?: { count: number; children?: SubagentBrief[] },
      suppressFinish = false,
      liveOpts?: { staleMs?: number; trustPhase?: boolean },
    ) => {
      const status = inferred ? liveStatus(inferred, seen, now, liveOpts) : null;
      if (base && inferred && status) {
        const ask = status === "done" ? undefined : inferred.ask;
        const kids = status !== "done" && sub?.children?.length ? sortChildren(sub.children) : undefined;
        const count = status !== "done" ? (sub?.count || 0) : 0;
        const task: AgentTask = {
          ...base,
          status,
          tool: status === "done" ? undefined : inferred.tool,
          since: inferred.since,
          updatedAt: seen,
          doneAt: inferred.doneAt,
          ...(ask ? { ask } : {}),
          ...(count > 0 ? { subagents: count } : {}),
          ...(kids ? { children: kids } : {}),
        };
        if (status !== "done") running.push(task);
        else if (task.doneAt && now - task.doneAt <= RECENT_MS) recent.push(task);
        if (status === "done" && holder.last && holder.last !== "done") {
          if (inferred.ended === "error") failed.push(task.key);
          else if (inferred.ended !== "interrupted" && !suppressFinish) finished.push(task.key);
        }
        // 第一次扫描（holder.last 还是 undefined）不算：免得一启动就响
        if (ask && holder.last !== undefined && holder.lastAsk !== ask.id) asked.push(task.key);
        else if (!ask && status === "waiting" && holder.last && holder.last !== "waiting") needsYou.push(task.key);
      }
      holder.last = status;
      holder.lastAsk = status && status !== "done" ? inferred?.ask?.id : undefined;
    };
    // 先加载变动的主/子会话文件（Codex / DeepSeek / Grok 子会话在 load 里挂进 this.subs），再统一扫子代理状态
    for (const entry of [...this.entries.values()]) {
      let stat;
      try { stat = await fs.stat(entry.file); } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") this.entries.delete(entry.file);
        continue;
      }
      let auxSize = entry.auxSize, auxMtimeMs = entry.auxMtimeMs, auxCtimeMs = entry.auxCtimeMs;
      if (entry.kind === "grok") {
        try {
          const evStat = await fs.stat(path.join(path.dirname(entry.file), "events.jsonl"));
          auxSize = evStat.size; auxMtimeMs = evStat.mtimeMs; auxCtimeMs = evStat.ctimeMs;
        } catch { auxSize = undefined; auxMtimeMs = undefined; auxCtimeMs = undefined; }
      }
      const mtimeMs = Math.max(stat.mtimeMs, auxMtimeMs ?? 0);
      if (!entry.read || stat.size !== entry.size || mtimeMs !== entry.mtimeMs || stat.ctimeMs !== entry.ctimeMs || auxSize !== entry.auxSize || auxCtimeMs !== entry.auxCtimeMs) {
        if (entry.size >= 0 && (stat.size !== entry.size || auxSize !== entry.auxSize)) entry.changedAt = now;
        entry.size = stat.size; entry.mtimeMs = mtimeMs; entry.ctimeMs = stat.ctimeMs; entry.auxSize = auxSize; entry.auxMtimeMs = auxMtimeMs; entry.auxCtimeMs = auxCtimeMs;
        try { await this.load(entry); } catch { entry.read = false; }
      }
    }
    const { byFile, byKey } = await this.scanSubs(now);
    const mergeSub = (a?: SubBucket, b?: SubBucket): SubBucket | undefined => {
      if (!a && !b) return undefined;
      if (!a) return b;
      if (!b) return a;
      const children = [...a.children];
      for (const c of b.children) if (!children.some((x) => x.key === c.key)) children.push(c);
      const ask = a.ask && b.ask ? (a.ask.at >= b.ask.at ? a.ask : b.ask) : (a.ask ?? b.ask);
      return { count: children.filter((c) => c.status !== "idle").length, at: Math.max(a.at, b.at), children, ...(ask ? { ask } : {}) };
    };
    const matchedParentKeys = new Set<string>();
    for (const entry of [...this.entries.values()]) {
      if (entry.task) matchedParentKeys.add(entry.task.key);
      const sub = entry.task ? mergeSub(byFile.get(entry.file), byKey.get(entry.task.key)) : undefined;
      const seen = Math.max(lastActivityAt(entry.inferred, Math.max(entry.mtimeMs, entry.changedAt ?? 0), now), sub?.at ?? 0);
      let inferred = entry.inferred;
      // 有子代理在跑：正常结束这一轮的后台子代理算在跑；出错或用户中断的不被子代理掩盖
      if (sub && sub.count > 0 && inferred?.status === "done" && inferred.ended !== "error" && inferred.ended !== "interrupted") {
        const toolName = sub.children.find((c) => c.tool)?.tool || "Agent";
        inferred = { ...inferred, status: sub.ask ? "waiting" : "tool", tool: toolName, doneAt: undefined, ended: undefined, ...(sub.ask ? { ask: sub.ask } : {}) };
      } else if (sub?.ask && inferred && inferred.status !== "done" && !inferred.ask) {
        inferred = { ...inferred, ask: sub.ask };
      }
      consider(entry, entry.task, inferred, seen, sub);
      if (now - seen > KEEP_MS) this.entries.delete(entry.file);
    }
    // 兜底：若长任务的父会话文件超过 KEEP_MS 未更新、不在 entries 中，但仍有活跃子代理在跑，则按父 key 合成活跃任务避免漏检
    const activeOrphanKeys = new Set<string>();
    for (const [parentKey, sub] of byKey) {
      if (matchedParentKeys.has(parentKey) || sub.count <= 0) continue;
      const sep = parentKey.indexOf(":");
      const rawKind = sep > 0 ? parentKey.slice(0, sep) : "";
      const parentId = sep > 0 ? parentKey.slice(sep + 1) : "";
      if (!parentId || !(rawKind in AGENT)) continue;
      const kind = rawKind as TaskKind;
      activeOrphanKeys.add(parentKey);
      const holder = this.orphanSubs.get(parentKey) ?? {};
      this.orphanSubs.set(parentKey, holder);
      const toolName = sub.children.find((c) => c.tool)?.tool || "Agent";
      const firstChild = sub.children[0];
      const baseTask: AgentTask = {
        key: parentKey,
        kind,
        agent: AGENT[kind],
        id: parentId,
        title: clip(firstChild?.name || parentId.slice(0, 12)),
        project: "",
        status: "tool",
        since: firstChild?.since || sub.at,
        updatedAt: sub.at,
      };
      const synthInferred: Inferred = {
        status: sub.ask ? "waiting" : "tool",
        since: firstChild?.since || sub.at,
        at: sub.at,
        tool: toolName,
        ...(sub.ask ? { ask: sub.ask } : {}),
      };
      consider(holder, baseTask, synthInferred, sub.at, sub);
    }
    for (const k of [...this.orphanSubs.keys()]) if (!activeOrphanKeys.has(k)) this.orphanSubs.delete(k);
    // Antigravity：对话状态在它自己的对话列表库里（见 antigravity.ts 的 readAntigravityActivity），子代理 / Swarm worker 归入主对话的 subagents 与 children
    const agyDirs = [this.roots.antigravity, this.roots.antigravityCli].filter((dir): dir is string => !!dir);
    if (agyDirs.length) {
      const alive = new Set<string>();
      const rawItems = readAntigravityActivity(now - KEEP_MS, agyDirs, now) as AgyActivityLike[];
      const partialAgy = isAntigravityActivityPartial(rawItems);
      // 兜底：若有带 parentId 的活跃嵌套项未归入父项的 children，也一并挂到父对话下
      const fallbackKids = new Map<string, AgyActivityLike[]>();
      for (const item of rawItems) {
        if (item.nested && item.running && item.parentId) {
          const listForParent = fallbackKids.get(item.parentId) ?? [];
          listForParent.push(item);
          fallbackKids.set(item.parentId, listForParent);
        }
      }
      for (const item of rawItems) {
        if (item.nested) continue;
        alive.add(item.id);
        const holder = this.agy.get(item.id) ?? {};
        this.agy.set(item.id, holder);
        const children: SubagentBrief[] = [];
        const seenChildIds = new Set<string>();
        let childAsk: AgentAsk | undefined;
        let childAt = 0;
        const addChild = (ch: AgyChildLike) => {
          if (!ch?.id || seenChildIds.has(ch.id)) return;
          seenChildIds.add(ch.id);
          const chUpdated = ch.updatedAt || item.at;
          const chSince = ch.since || chUpdated;
          const chName = clip(ch.name || ch.id.slice(0, 8), 36);
          const chRunning = ch.running !== false && ch.status !== "idle" && ch.status !== "done";
          let chAskText: string | undefined;
          if (chRunning && ch.ask) {
            if (typeof ch.ask === "string") {
              chAskText = clip(ch.ask, 120);
              const bareToolName = /^[a-z0-9_.-]+$/i.test(ch.ask.trim());
              if (!childAsk && !bareToolName) {
                childAsk = {
                  id: `sub:${ch.id}:${ch.ask.slice(0, 24)}`,
                  tool: "AskUserQuestion",
                  at: chUpdated,
                  questions: [{ header: chName, question: clip(ch.ask, ASK_LIMITS.question), options: [], multi: false }],
                  from: chName,
                  ...(ch.swarm ? { swarm: true } : {}),
                };
              }
            } else {
              const parsedAsk = askOf(ch.ask.name, ch.ask.args, ch.ask.id, ch.ask.at || chUpdated);
              if (parsedAsk) {
                chAskText = askSummary(parsedAsk);
                if (!childAsk) childAsk = { ...parsedAsk, from: chName, ...(ch.swarm ? { swarm: true } : {}) };
              }
            }
          }
          const chStatus: SubagentStatus = !chRunning
            ? "idle"
            : (ch.phase === "waiting" || ch.status === "waiting" || !!chAskText)
              ? "waiting"
              : "working";
          if (chStatus !== "idle") childAt = Math.max(childAt, chUpdated);
          children.push({
            key: `antigravity:${ch.id}`,
            id: ch.id,
            name: chName,
            status: chStatus,
            ...(ch.tool ? { tool: ch.tool } : {}),
            since: chSince,
            updatedAt: chUpdated,
            ...(chAskText ? { ask: chAskText } : {}),
            ...(ch.swarm ? { swarm: true } : {}),
          });
        };
        for (const ch of item.children ?? []) addChild(ch);
        for (const fb of fallbackKids.get(item.id) ?? []) {
          addChild({ id: fb.id, name: fb.agentName || fb.title || fb.id.slice(0, 8), status: fb.phase || "working", running: fb.running, phase: fb.phase, tool: fb.tool, ask: fb.ask, updatedAt: fb.at, since: fb.since, swarm: fb.swarm });
        }
        const activeChildren = children.filter((c) => c.status !== "idle");
        const subCount = activeChildren.length || item.subagents || 0;
        const waitingChild = activeChildren.find((c) => c.status === "waiting");
        const rawOwnAsk = item.running && item.ask ? askOf(item.ask.name, item.ask.args, item.ask.id, item.at) ?? undefined : undefined;
        const ownAsk = rawOwnAsk && waitingChild?.ask && (waitingChild.ask === item.ask?.name || waitingChild.ask === rawOwnAsk.tool)
          ? { ...rawOwnAsk, from: waitingChild.name, ...(waitingChild.swarm ? { swarm: true } : {}) }
          : rawOwnAsk;
        const ask = ownAsk ?? childAsk;
        const isRunning = item.running || activeChildren.length > 0;
        const ownRunning = item.ownRunning !== undefined ? item.ownRunning : item.running;
        const hasActiveSubs = activeChildren.length > 0;
        const swarmWaiting = Boolean(item.swarmWaiting);
        const toolChild = activeChildren.find((c) => c.tool);
        const phase = (ask || item.phase === "waiting" || waitingChild) ? "waiting"
          : (item.phase === "tool" || toolChild) ? "tool"
          : (item.phase || "thinking");
        const toolName = item.tool || toolChild?.tool || (phase === "tool" && subCount ? "Agent" : undefined);
        const seenAt = Math.max(item.at, childAt);
        const inferred: Inferred = isRunning
          ? { status: phase, since: item.since, at: seenAt, ...(toolName ? { tool: toolName } : {}), ...(ask ? { ask } : {}) }
          : { status: "done", since: item.since, at: seenAt, doneAt: seenAt, ...(item.ended ? { ended: item.ended } : {}) };
        const isSwarm = Boolean(item.swarm || children.some((c) => c.swarm));
        const task: AgentTask = {
          key: `antigravity:${item.id}`, kind: "antigravity", agent: AGENT.antigravity, id: item.id,
          title: clip(item.title || item.swarmTitle || "未命名会话"), project: path.basename(item.workspace || ""),
          status: "thinking", since: 0, updatedAt: 0,
          ...(isSwarm ? { swarm: true } : {}),
          ...(item.swarmTitle ? { swarmTitle: clip(item.swarmTitle, 60) } : {}),
        };
        if (isRunning) {
          holder.settle = undefined;
          holder.suppressedPendingAt = undefined;
          if (ownRunning) {
            holder.coordRan = true;
            holder.coordIdleAt = undefined;
          } else if (swarmWaiting) {
            holder.coordRan = false;
            holder.coordIdleAt = undefined;
          } else if (holder.coordRan) {
            // 协调器停下后若有新的子代理拉起，或子代理持续运行超过稳定期，则本轮已进入子代理阶段
            if (!holder.hadActiveSubs && hasActiveSubs) {
              holder.coordRan = false;
              holder.coordIdleAt = undefined;
            } else {
              holder.coordIdleAt ??= now;
              if (now - holder.coordIdleAt >= SWARM_SETTLE_MS) holder.coordRan = false;
            }
          }
          holder.hadActiveSubs = hasActiveSubs;
          holder.hadToolPhase = phase === "tool";
          holder.wasSwarm = isSwarm;
          const agyLiveOpts = item.summaryActive ? { staleMs: AGY_LONG_STALE_MS, trustPhase: true } : undefined;
          consider(holder, task, inferred, seenAt, subCount || children.length ? { count: subCount, children } : undefined, false, agyLiveOpts);
        } else {
          const treatAsSwarm = isSwarm || Boolean(holder.wasSwarm);
          const pendingContinuation = Boolean(item.pendingContinuation);
          const hasLiveSwarmContext = treatAsSwarm && (
            swarmWaiting ||
            Boolean(holder.hadActiveSubs) ||
            !holder.coordRan ||
            (item.swarmAliveWorkers ?? 1) > 0
          );
          const subOnlyNonSwarm = !treatAsSwarm && Boolean(holder.hadActiveSubs) && !holder.coordRan;
          // Antigravity 后台脚本/工具刚结束（step_type=132/101/14 或含 tool_call 的 15 尚未产出最终文本回复）：
          // 先进入短交接稳定期，防止仅脚本跑完就误响任务完成音；一旦拿到最终文本回复（pendingContinuation=false）则立刻完成并响一次。
          const scriptHandoff = !treatAsSwarm && pendingContinuation;
          const shouldSettle = Boolean(
            holder.last &&
            holder.last !== "done" &&
            item.ended !== "interrupted" &&
            item.ended !== "error" &&
            (hasLiveSwarmContext || subOnlyNonSwarm || scriptHandoff),
          );
          if (shouldSettle) {
            if (!holder.settle) {
              // Swarm 中只有「协调器自身跑完且未停在 swarm_wait」才允许响完成音；
              // 普通会话若停在 pendingContinuation（仅脚本/工具刚结束或 101 通知刚到，无最终文字回复）绝不误响完成音！
              const notify = treatAsSwarm
                ? Boolean(holder.coordRan) && !swarmWaiting && !pendingContinuation
                : !pendingContinuation;
              holder.settle = { since: now, notify, ended: item.ended, taskSince: item.since, seenAt };
            } else if (swarmWaiting || pendingContinuation) {
              holder.settle.notify = false;
            } else {
              holder.settle.notify = treatAsSwarm ? Boolean(holder.coordRan) : true;
              holder.settle.ended = item.ended ?? holder.settle.ended;
              holder.settle.seenAt = Math.max(holder.settle.seenAt, seenAt);
            }
            const settleMs = treatAsSwarm ? SWARM_SETTLE_MS : (subOnlyNonSwarm ? SUBAGENT_HANDOFF_MS : AGY_SCRIPT_HANDOFF_MS);
            if (now - holder.settle.since < settleMs) {
              consider(holder, task, { status: "thinking", since: holder.settle.taskSince, at: holder.settle.seenAt }, holder.settle.since);
              continue;
            }
            const shouldNotify = holder.settle.notify && !swarmWaiting && !pendingContinuation;
            const settleEnded = holder.settle.ended ?? item.ended;
            const wasCoordRan = Boolean(holder.coordRan);
            holder.settle = undefined;
            holder.coordRan = false;
            holder.coordIdleAt = undefined;
            holder.hadActiveSubs = false;
            holder.hadToolPhase = false;
            holder.wasSwarm = isSwarm;
            holder.suppressedPendingAt = (!shouldNotify && !treatAsSwarm && pendingContinuation && wasCoordRan && settleEnded !== "interrupted" && settleEnded !== "error")
              ? now
              : undefined;
            consider(
              holder,
              task,
              { status: "done", since: item.since, at: seenAt, doneAt: seenAt, ...(settleEnded ? { ended: settleEnded } : {}) },
              seenAt,
              undefined,
              !shouldNotify,
            );
          } else {
            holder.settle = undefined;
            holder.coordRan = false;
            holder.coordIdleAt = undefined;
            holder.hadActiveSubs = false;
            holder.hadToolPhase = false;
            holder.wasSwarm = isSwarm;
            const lateFlush = Boolean(
              holder.suppressedPendingAt &&
              now - holder.suppressedPendingAt <= AGY_LATE_FLUSH_MS &&
              holder.last === "done" &&
              !treatAsSwarm &&
              !swarmWaiting &&
              !pendingContinuation &&
              item.ended !== "interrupted" &&
              item.ended !== "error",
            );
            if (lateFlush) {
              holder.suppressedPendingAt = undefined;
              consider(holder, task, inferred, seenAt, undefined, true);
              finished.push(task.key);
            } else {
              if (holder.suppressedPendingAt && (!pendingContinuation || now - holder.suppressedPendingAt > AGY_LATE_FLUSH_MS || treatAsSwarm || item.ended === "interrupted" || item.ended === "error")) {
                holder.suppressedPendingAt = undefined;
              }
              consider(holder, task, inferred, seenAt, undefined, (treatAsSwarm && swarmWaiting) || pendingContinuation);
            }
          }
        }
      }
      if (!partialAgy) {
        for (const id of [...this.agy.keys()]) if (!alive.has(id)) this.agy.delete(id);
      }
    }
    // 同一个会话可能有几份文件（Claude 续接旧会话）：只留最新的那份
    const unique = (tasks: AgentTask[]) => [...new Map(tasks.sort((a, b) => a.updatedAt - b.updatedAt).map((task) => [task.key, task])).values()];
    const live = unique(running).sort((a, b) => b.updatedAt - a.updatedAt);
    const busy = new Set(live.map((task) => task.key));
    return { at: now, running: live, recent: unique(recent).filter((task) => !busy.has(task.key)).sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0)).slice(0, 3), finished: [...new Set(finished)].filter((key) => !busy.has(key)), failed: [...new Set(failed)].filter((key) => !busy.has(key)), needsYou: [...new Set(needsYou)], asked: [...new Set(asked)] };
  }
}
