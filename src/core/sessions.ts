import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import { cliDir } from "./credentials";
import { dataFile, dshRoot, piSessionsDir, readJson, writeJson } from "./paths";
import { zstdFrames } from "./zstd-frames";
import { displayModel } from "./knowledge";
import { estimateCost } from "./model-pricing";
import {
  antigravityConversationFiles,
  antigravityStamp,
  antigravitySummaries,
  antigravitySwarmMeta,
  readAntigravityConversation,
  readModelLabels,
  resolveModel,
  type AgySummary,
  type AgySwarmMeta,
} from "./antigravity";
import { routeReturned } from "./route-ledger";

/**
 * 会话管理：把本机各家 CLI 的会话文件读成「一段段对话」。
 *
 * 三家的格式（都对着本机真实文件核过）：
 *
 * | CLI | 文件 | 用户 / AI | 工具 | 标题 |
 * |-----|------|-----------|------|------|
 * | Claude Code | `~/.claude/projects/<项目>/<会话>.jsonl` | `type:user/assistant` 的 `message.content` | `tool_use` 块 + 下一条 user 里的 `tool_result` | `ai-title` 行的 `aiTitle` |
 * | Codex | `~/.codex/sessions/<日期>/rollout-*.jsonl` | `response_item` 里 `role:user/assistant` 的 message | `custom_tool_call` / `function_call` + 对应的 `*_output` | `~/.codex/session_index.jsonl` 的 `thread_name` |
 * | Grok Build | `~/.grok/sessions/<工作目录>/<会话>/updates.jsonl` | `user_message_chunk` / `agent_message_chunk`（分块，要拼） | `tool_call` + `tool_call_update` | 同目录 `summary.json` 的 `generated_title` |
 *
 * **CLI 自己塞进对话的东西不能当成用户说的话**（上一版直接拿来当标题，列表里一片 `<environment_context>`）：
 * - Codex：`<environment_context>`、`# AGENTS.md instructions`、`<turn_aborted>` 等；贴了文件的消息，真正的请求在 `## My request for Codex:` 后面；
 *   `developer` 角色整条不要。同一句话 `event_msg` 里还会再记一遍，只认 `response_item`，不然每句话出现两次。
 * - Claude：`isMeta` 行、`<system-reminder>`、`<command-name>`（斜杠命令，改成一条事件）、`<local-command-stdout>`、
 *   压缩后续上的摘要（改成一条事件）；子代理的记录在 `subagents/` 目录里，不算单独的会话。
 *
 * 速度：上一版每次打开列表、每次点开一个会话都把几百个文件全部重读一遍（本机实测列表 7.6 秒、详情 4 秒），
 * 而且在 worker 里做的内存缓存每次都是新进程、根本用不上。现在摘要按「文件大小 + 修改时间」缓存到
 * `~/.tokenpulse/sessions-index.json`，只重读变了的文件；点开详情只读那一个文件。
 *
 * 只读，不改 CLI 的任何文件；唯一的例外是用户确认后的删除对话（deleteLocalSessionFiles）。
 */

export type AgentKind = "claude" | "codex" | "grok" | "deepseek" | "pi" | "antigravity";

export type SessionMessage =
  | {
      id: string;
      role: "user" | "assistant";
      text: string;
      at?: number;
      model?: string;
      durationMs?: number;
      firstTokenMs?: number;
      tokensPerSec?: number;
      latencyEstimated?: boolean;
    }
  /** 工具调用：summary 是一行概要（命令 / 文件路径），input / output 展开后看。 */
  | {
      id: string;
      role: "tool";
      name: string;
      summary: string;
      input?: string;
      output?: string;
      error?: boolean;
      at?: number;
      durationMs?: number;
    }
  /** 斜杠命令、中断、上下文压缩这类不是对话本身的事件。 */
  | { id: string; role: "event"; text: string; at?: number };

export type SessionModelUsage = {
  model: string;
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  tokens: number;
  /** 0-100, 1 decimal place: Math.round((cacheRead / input) * 1000) / 10 when input > 0 else 0 */
  cacheHitRate: number;
  /** Actual API equivalent cost in USD (4 decimal places) */
  costUsd: number;
  /** Hypothetical API cost in USD if cacheRead & cacheWrite were 0 (all input billed at regular input price) */
  uncachedCostUsd: number;
  /** Amount saved by caching in USD: Math.max(0, uncachedCostUsd - costUsd) */
  cacheSavedUsd: number;
  /** Share of total session tokens (0-100, 1 decimal place) */
  tokenShare: number;
  /** Share of total session model requests (0-100, 1 decimal place) */
  requestShare: number;
  /** Share of total session costUsd (0-100, 1 decimal place) */
  costShare: number;
  avgRoundDurationMs?: number;
};

export type SessionUsage = {
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  tokens: number;
  cacheHitRate: number;
  costUsd: number;
  uncachedCostUsd: number;
  cacheSavedUsd: number;
  models: SessionModelUsage[];
  avgRoundDurationMs?: number;
  totalActiveDurationMs?: number;
  avgTokensPerSec?: number;
};

export type SubagentKind = "swarm" | "subagent" | "review";

export type SessionSummary = {
  key: string;
  id: string;
  kind: AgentKind;
  title: string;
  project: string;
  cwd?: string;
  createdAt?: number;
  updatedAt?: number;
  /** 用户说了几句（一问一答算一轮）。 */
  turns: number;
  messageCount: number;
  toolCount: number;
  models: string[];
  preview: string;
  resumeCommand: string;
  resumable?: boolean;
  usage?: SessionUsage;
  avgRoundDurationMs?: number;
  isSubagent?: boolean;
  parentKey?: string;
  rootKey?: string;
  depth?: number;
  subagentKind?: SubagentKind;
  agentName?: string;
  subagentRole?: string;
  swarmTitle?: string;
  hasSwarm?: boolean;
  subagentCount?: number;
  canDelete?: boolean;
  subtreeUsage?: SessionUsage;
};

export type SessionDetail = SessionSummary & { messages: SessionMessage[]; truncated: number };

export type MessageTiming = {
  model?: string;
  durationMs?: number;
  firstTokenMs?: number;
  tokensPerSec?: number;
  latencyEstimated?: boolean;
  responseId?: string;
};

/**
 * 3-Tier Latency Correlation Engine:
 * Tier 1: Direct measured durationMs (latencyEstimated: false)
 * Tier 2: Delta estimated between turn start and completion, with 30-minute sleep guard (latencyEstimated: true)
 * Tier 3: Graceful fallback when timestamps missing or outside sleep guard
 */
export function correlateLatency(options: {
  directDurationMs?: number;
  startAt?: number;
  endAt?: number;
}): { durationMs?: number; latencyEstimated?: boolean } {
  const { directDurationMs, startAt, endAt } = options;
  if (typeof directDurationMs === "number" && Number.isFinite(directDurationMs) && directDurationMs > 0) {
    return { durationMs: Math.round(directDurationMs), latencyEstimated: false };
  }
  if (typeof startAt === "number" && typeof endAt === "number" && Number.isFinite(startAt) && Number.isFinite(endAt)) {
    const delta = endAt - startAt;
    if (delta >= 100 && delta <= 30 * 60 * 1000) {
      return { durationMs: Math.round(delta), latencyEstimated: true };
    }
  }
  return { durationMs: undefined, latencyEstimated: undefined };
}

export function formatLatency(ms: number | undefined | null, estimated = false): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  const prefix = estimated ? "≈" : "";
  if (ms < 1000) return `${prefix}${Math.round(ms)}ms`;
  const sec = (ms / 1000).toFixed(1).replace(/\.0$/, "");
  return `${prefix}${sec}s`;
}

const MAX_TEXT = 40_000;
const MAX_TOOL_TEXT = 6_000;
/** 详情最多带回这么多条（超长会话只给最后这些，前面标出省略了多少）。 */
const MAX_MESSAGES = 4_000;
const INDEX_VERSION = 11;

type SpawnedChildMeta = { id: string; role?: string; description?: string };
type SessionMetaInput = {
  isSubagent?: boolean;
  parentKey?: string;
  rootKey?: string;
  depth?: number;
  subagentKind?: SubagentKind;
  agentName?: string;
  subagentRole?: string;
  swarmTitle?: string;
  hasSwarm?: boolean;
  spawnedChildren?: SpawnedChildMeta[];
};
type Parsed = Omit<SessionDetail, "truncated"> & { file: string; spawnedChildren?: SpawnedChildMeta[] };
type IndexEntry = { size: number; mtimeMs: number; summary: SessionSummary | null; spawnedChildren?: SpawnedChildMeta[] };
type SessionIndex = { version: number; files: Record<string, IndexEntry> };

/* ---------------- 小工具 ---------------- */

function timestamp(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value > 10_000_000_000 ? value : value * 1000;
  if (typeof value === "string") {
    const at = Date.parse(value);
    return Number.isFinite(at) ? at : undefined;
  }
  return undefined;
}

const str = (value: unknown) => (typeof value === "string" ? value : "");
const num = (value: unknown) => {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 0;
};
const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max)}…（已截断 ${value.length - max} 个字符）` : value);

function clean(value: string) {
  return value.replace(/\u0000/g, "").replace(/\r\n/g, "\n").trim();
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join("\n");
  if (!value || typeof value !== "object") return "";
  const item = value as Record<string, unknown>;
  for (const key of ["text", "output_text", "input_text", "content", "output", "message"]) {
    const text = textOf(item[key]);
    if (text) return text;
  }
  return "";
}

function stringify(value: unknown) {
  if (value == null || value === "") return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** 工具调用的一行概要：命令、文件路径、搜索词…… 认不出就取第一个字符串参数。 */
function toolSummary(name: string, input: unknown) {
  let args: Record<string, unknown> = {};
  if (typeof input === "string") {
    try {
      const parsed = JSON.parse(input);
      if (parsed && typeof parsed === "object") args = parsed as Record<string, unknown>;
      else return input.split("\n")[0].slice(0, 160);
    } catch {
      return input.split("\n")[0].slice(0, 160);
    }
  } else if (input && typeof input === "object") args = input as Record<string, unknown>;
  for (const key of ["command", "cmd", "CommandLine", "file_path", "path", "filePath", "AbsolutePath", "Path", "pattern", "query", "Query", "url", "description", "Role", "prompt", "Prompt", "toolSummary", "skill"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.replace(/\s+/g, " ").trim().slice(0, 160);
    if (Array.isArray(value) && value.length) return value.map(String).join(" ").slice(0, 160);
  }
  const first = Object.values(args).find((value) => typeof value === "string" && value.trim());
  return typeof first === "string" ? first.replace(/\s+/g, " ").slice(0, 160) : name;
}

function projectName(cwd: string | undefined, fallback: string) {
  if (!cwd) return fallback;
  return path.basename(cwd.replace(/[\\/]+$/, "")) || cwd;
}

function commandOf(kind: AgentKind, id: string) {
  if (kind === "deepseek") return "";
  if (kind === "antigravity") return `agy.exe --conversation ${id}`;
  if (kind === "pi") return `pi --session ${id}`;
  return kind === "codex" ? `codex resume ${id}` : `${kind === "claude" ? "claude" : "grok"} --resume ${id}`;
}

const AGENT_NAMES: Record<AgentKind, string> = { claude: "Claude Code", codex: "Codex CLI", grok: "Grok Build", deepseek: "DeepSeek Harness", pi: "pi", antigravity: "Antigravity" };

class ReadTransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReadTransientError";
  }
}

function readLines(file: string) {
  try {
    return fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw new ReadTransientError(`read failed: ${code || String(error)}`);
  }
}

function parseLine(line: string): Record<string, any> | null {
  if (!line || line[0] !== "{") return null;
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

type RawModelUsage = {
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  reportedCostUsd: number;
  unreportedEstCostUsd: number;
};

/** 收消息：同一个角色连着的文字（同一条回复被拆成几块）合并；工具结果按 id 挂回调用上。 */
class Builder {
  messages: SessionMessage[] = [];
  private tools = new Map<string, Extract<SessionMessage, { role: "tool" }>>();
  models = new Set<string>();
  private usageByModel = new Map<string, RawModelUsage>();
  private extraDurations: { model?: string; durationMs: number }[] = [];
  extraUpdatedAt = 0;
  private seq = 0;

  // Turn tracking state
  private currentTurnStartAt: number | undefined = undefined;
  private currentTurnUserIndex: number = -1;
  private currentTurnAssistantIndices: number[] = [];

  addDuration(model: string, durationMs?: number) {
    if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 100) {
      this.extraDurations.push({ model: model || undefined, durationMs: Math.round(durationMs) });
    }
  }

  touchAt(at?: number) {
    if (typeof at === "number" && Number.isFinite(at) && at > this.extraUpdatedAt) {
      this.extraUpdatedAt = at;
    }
  }

  addUsage(
    model: string,
    u: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      reasoning?: number;
      costUsd?: number;
      requests?: number;
    },
  ) {
    const input = Math.max(0, Math.round(u.input || 0));
    const output = Math.max(0, Math.round(u.output || 0));
    const cacheRead = Math.max(0, Math.round(u.cacheRead || 0));
    const cacheWrite = Math.max(0, Math.round(u.cacheWrite || 0));
    const reasoning = Math.max(0, Math.round(u.reasoning || 0));
    const costUsd = typeof u.costUsd === "number" && Number.isFinite(u.costUsd) && u.costUsd > 0 ? u.costUsd : 0;
    const requests = Math.max(1, Math.round(u.requests || 1));
    if (input <= 0 && output <= 0 && cacheRead <= 0 && cacheWrite <= 0 && reasoning <= 0 && costUsd <= 0) return;
    const key = (model || "").trim() || "未知模型";
    const entry = this.usageByModel.get(key) ?? {
      requests: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      reportedCostUsd: 0,
      unreportedEstCostUsd: 0,
    };
    entry.requests += requests;
    entry.input += input;
    entry.output += output;
    entry.cacheRead += cacheRead;
    entry.cacheWrite += cacheWrite;
    entry.reasoning += reasoning;
    if (costUsd > 0) {
      entry.reportedCostUsd += costUsd;
    } else {
      entry.unreportedEstCostUsd += estimateCost(key, { input, output, cacheRead, cacheWrite }, { requests: requests > 0 ? requests : 1 });
    }
    this.usageByModel.set(key, entry);
  }

  buildUsage(): SessionUsage | undefined {
    if (!this.usageByModel.size) return undefined;
    const pct1 = (part: number, total: number) => (total > 0 ? Math.round((part / total) * 1000) / 10 : 0);
    const round4 = (n: number) => Math.round(n * 10000) / 10000;
    const computed = [...this.usageByModel.entries()].map(([model, b]) => {
      const tokens = b.input + b.output;
      const cacheHitRate = pct1(b.cacheRead, b.input);
      const estCost = estimateCost(model, {
        input: b.input,
        output: b.output,
        cacheRead: b.cacheRead,
        cacheWrite: b.cacheWrite,
      }, { requests: b.requests });
      const actualCost = b.reportedCostUsd > 0 ? b.reportedCostUsd + b.unreportedEstCostUsd : estCost;
      const uncachedEst = estimateCost(model, {
        input: b.input,
        output: b.output,
        cacheRead: 0,
        cacheWrite: 0,
      }, { requests: b.requests });
      const uncachedCost = Math.max(actualCost, uncachedEst);
      const cacheSaved = Math.max(0, uncachedCost - actualCost);
      return {
        model,
        requests: b.requests,
        input: b.input,
        output: b.output,
        cacheRead: b.cacheRead,
        cacheWrite: b.cacheWrite,
        reasoning: b.reasoning,
        tokens,
        cacheHitRate,
        rawCost: actualCost,
        rawUncachedCost: uncachedCost,
        costUsd: round4(actualCost),
        uncachedCostUsd: round4(uncachedCost),
        cacheSavedUsd: round4(cacheSaved),
      };
    });
    computed.sort((a, b) => b.tokens - a.tokens || b.requests - a.requests || a.model.localeCompare(b.model));
    const totalRequests = computed.reduce((s, m) => s + m.requests, 0);
    const totalInput = computed.reduce((s, m) => s + m.input, 0);
    const totalOutput = computed.reduce((s, m) => s + m.output, 0);
    if (totalRequests <= 0 || (totalInput <= 0 && totalOutput <= 0)) return undefined;
    const totalCacheRead = computed.reduce((s, m) => s + m.cacheRead, 0);
    const totalCacheWrite = computed.reduce((s, m) => s + m.cacheWrite, 0);
    const totalReasoning = computed.reduce((s, m) => s + m.reasoning, 0);
    const totalTokens = totalInput + totalOutput;
    const totalRawCost = computed.reduce((s, m) => s + m.rawCost, 0);
    const totalRawUncached = computed.reduce((s, m) => s + m.rawUncachedCost, 0);
    const totalRawSaved = Math.max(0, totalRawUncached - totalRawCost);

    // Collect all valid assistant round durations
    const roundDurations: number[] = [];
    const modelDurations = new Map<string, number[]>();

    for (const msg of this.messages) {
      if (msg.role === "assistant" && typeof msg.durationMs === "number" && msg.durationMs >= 100) {
        roundDurations.push(msg.durationMs);
        if (msg.model) {
          const list = modelDurations.get(msg.model) ?? [];
          list.push(msg.durationMs);
          modelDurations.set(msg.model, list);
        }
      }
    }
    for (const extra of this.extraDurations) {
      if (extra.durationMs >= 100) {
        roundDurations.push(extra.durationMs);
        if (extra.model) {
          const list = modelDurations.get(extra.model) ?? [];
          list.push(extra.durationMs);
          modelDurations.set(extra.model, list);
        }
      }
    }

    const totalActiveDurationMs = roundDurations.length
      ? Math.round(roundDurations.reduce((sum, d) => sum + d, 0))
      : undefined;
    const avgRoundDurationMs = roundDurations.length && totalActiveDurationMs != null
      ? Math.round(totalActiveDurationMs / roundDurations.length)
      : undefined;

    const avgTokensPerSec = totalActiveDurationMs && totalActiveDurationMs >= 200 && totalOutput > 0
      ? Math.round((totalOutput / (totalActiveDurationMs / 1000)) * 10) / 10
      : undefined;

    const models: SessionModelUsage[] = computed.map((m) => {
      const specificDurations = modelDurations.get(m.model) ?? (computed.length === 1 ? roundDurations : []);
      const modelAvgRoundDurationMs = specificDurations.length
        ? Math.round(specificDurations.reduce((s, d) => s + d, 0) / specificDurations.length)
        : undefined;

      return {
        model: m.model,
        requests: m.requests,
        input: m.input,
        output: m.output,
        cacheRead: m.cacheRead,
        cacheWrite: m.cacheWrite,
        reasoning: m.reasoning,
        tokens: m.tokens,
        cacheHitRate: m.cacheHitRate,
        costUsd: m.costUsd,
        uncachedCostUsd: m.uncachedCostUsd,
        cacheSavedUsd: m.cacheSavedUsd,
        tokenShare: pct1(m.tokens, totalTokens),
        requestShare: pct1(m.requests, totalRequests),
        costShare: pct1(m.rawCost, totalRawCost),
        ...(modelAvgRoundDurationMs != null ? { avgRoundDurationMs: modelAvgRoundDurationMs } : {}),
      };
    });

    return {
      requests: totalRequests,
      input: totalInput,
      output: totalOutput,
      cacheRead: totalCacheRead,
      cacheWrite: totalCacheWrite,
      reasoning: totalReasoning,
      tokens: totalTokens,
      cacheHitRate: pct1(totalCacheRead, totalInput),
      costUsd: round4(totalRawCost),
      uncachedCostUsd: round4(totalRawUncached),
      cacheSavedUsd: round4(totalRawSaved),
      models,
      ...(avgRoundDurationMs != null ? { avgRoundDurationMs } : {}),
      ...(totalActiveDurationMs != null ? { totalActiveDurationMs } : {}),
      ...(avgTokensPerSec != null ? { avgTokensPerSec } : {}),
    };
  }

  text(
    role: "user" | "assistant",
    raw: string,
    at?: number,
    mergeKeyOrTiming?: string | MessageTiming,
    timing?: MessageTiming,
  ) {
    this.close();
    const text = clean(raw);
    if (!text) return;

    let mergeKey: string | undefined;
    let t: MessageTiming | undefined;
    if (typeof mergeKeyOrTiming === "string") {
      mergeKey = mergeKeyOrTiming;
      t = timing;
    } else if (mergeKeyOrTiming && typeof mergeKeyOrTiming === "object") {
      t = mergeKeyOrTiming;
      mergeKey = undefined;
    } else if (timing) {
      t = timing;
    }

    const last = this.messages.at(-1);
    if (mergeKey && last && last.role === role && (last as { mergeKey?: string }).mergeKey === mergeKey) {
      (last as { text: string }).text = clip(`${(last as { text: string }).text}\n\n${text}`, MAX_TEXT);
      if (at != null) last.at = at;
      if (t) {
        const target = last as Extract<SessionMessage, { role: "user" | "assistant" }>;
        if (t.model && !target.model) target.model = t.model;
        if (t.durationMs != null && target.durationMs == null) {
          target.durationMs = t.durationMs;
          target.latencyEstimated = t.latencyEstimated;
        }
        if (t.firstTokenMs != null && target.firstTokenMs == null) target.firstTokenMs = t.firstTokenMs;
        if (t.tokensPerSec != null && target.tokensPerSec == null) target.tokensPerSec = t.tokensPerSec;
        if (t.responseId && !(target as any).responseId) (target as any).responseId = t.responseId;
      }
      return;
    }

    const idx = this.messages.length;
    const message = {
      id: `m${this.seq++}`,
      role,
      text: clip(text, MAX_TEXT),
      at,
      ...(t?.model ? { model: t.model } : {}),
      ...(t?.durationMs != null ? { durationMs: t.durationMs, latencyEstimated: t.latencyEstimated } : {}),
      ...(t?.firstTokenMs != null ? { firstTokenMs: t.firstTokenMs } : {}),
      ...(t?.tokensPerSec != null ? { tokensPerSec: t.tokensPerSec } : {}),
    } as SessionMessage & { mergeKey?: string; responseId?: string };

    if (mergeKey) message.mergeKey = mergeKey;
    if (t?.responseId) (message as any).responseId = t.responseId;

    this.messages.push(message);

    if (role === "user") {
      this.closeTurn();
      this.currentTurnStartAt = at;
      this.currentTurnUserIndex = idx;
      this.currentTurnAssistantIndices = [];
    } else if (role === "assistant") {
      this.currentTurnAssistantIndices.push(idx);
    }
  }

  /** Grok 的消息是一小块一小块流出来的，直接接在后面，不加空行。 */
  chunk(role: "user" | "assistant", raw: string, at?: number, timing?: MessageTiming) {
    if (!raw) return;
    const last = this.messages.at(-1) as (SessionMessage & { open?: boolean; clipped?: number }) | undefined;
    if (last && last.role === role && last.open) {
      const current = (last as { text: string }).text;
      const remaining = Math.max(0, MAX_TEXT - current.length);
      if (remaining > 0) (last as { text: string }).text = current + raw.slice(0, remaining);
      if (raw.length > remaining) last.clipped = (last.clipped ?? 0) + (raw.length - remaining);
      if (at != null) last.at = at;
      if (timing?.model && !(last as any).model) (last as any).model = timing.model;
      return;
    }
    this.close();
    const idx = this.messages.length;
    const clipped = raw.length > MAX_TEXT ? raw.length - MAX_TEXT : 0;
    const message = {
      id: `m${this.seq++}`,
      role,
      text: clipped ? raw.slice(0, MAX_TEXT) : raw,
      at,
      open: true,
      ...(clipped ? { clipped } : {}),
      ...(timing?.model ? { model: timing.model } : {}),
      ...(timing?.durationMs != null ? { durationMs: timing.durationMs, latencyEstimated: timing.latencyEstimated } : {}),
    } as SessionMessage & { open?: boolean; clipped?: number; responseId?: string };

    this.messages.push(message);

    if (role === "user") {
      this.closeTurn();
      this.currentTurnStartAt = at;
      this.currentTurnUserIndex = idx;
      this.currentTurnAssistantIndices = [];
    } else if (role === "assistant") {
      this.currentTurnAssistantIndices.push(idx);
    }
  }

  /** 将稍后出现的 response_id 回填到本轮最近一条尚未带 responseId 的 assistant 消息。 */
  attachResponseId(responseId: string): boolean {
    if (!responseId || !this.currentTurnAssistantIndices.length) return false;
    const idx = this.currentTurnAssistantIndices.at(-1)!;
    const target = this.messages[idx] as (SessionMessage & { responseId?: string }) | undefined;
    if (!target || target.role !== "assistant" || target.responseId) return false;
    target.responseId = responseId;
    return true;
  }

  private closeTurn() {
    if (this.currentTurnStartAt == null || !this.currentTurnAssistantIndices.length) return;

    const lastAssistantIdx = this.currentTurnAssistantIndices.at(-1)!;
    const lastAssistant = this.messages[lastAssistantIdx] as Extract<SessionMessage, { role: "user" | "assistant" }>;
    if (!lastAssistant) return;

    // Check Tier 1 proxy timing if responseId is available and not already measured
    const responseId = (lastAssistant as any).responseId;
    if (lastAssistant.durationMs == null && responseId && lastAssistant.at) {
      const routed = routeReturned(responseId, lastAssistant.at);
      if (routed?.timing?.ms) {
        lastAssistant.durationMs = Math.round(routed.timing.ms);
        lastAssistant.latencyEstimated = false;
        if (routed.timing.firstTokenMs) lastAssistant.firstTokenMs = Math.round(routed.timing.firstTokenMs);
        if (routed.timing.tokensPerSec) lastAssistant.tokensPerSec = routed.timing.tokensPerSec;
      }
    }

    // Tier 2: Adjacent turn delta with Sleep Guard
    if (lastAssistant.durationMs == null && lastAssistant.at != null && this.currentTurnStartAt != null) {
      const correlated = correlateLatency({
        startAt: this.currentTurnStartAt,
        endAt: lastAssistant.at,
      });
      if (correlated.durationMs != null) {
        lastAssistant.durationMs = correlated.durationMs;
        lastAssistant.latencyEstimated = correlated.latencyEstimated;
      }
    }
  }

  close() {
    const last = this.messages.at(-1) as { open?: boolean; clipped?: number; text?: string } | undefined;
    if (last?.open) {
      const clipped = last.clipped ?? 0;
      delete last.open;
      delete last.clipped;
      if (typeof last.text === "string") {
        const cleaned = clean(last.text);
        last.text = clipped > 0 ? `${cleaned}…（已截断 ${clipped} 个字符）` : cleaned;
      }
    }
  }

  tool(callId: string, name: string, input: unknown, at?: number) {
    this.close();
    const message: Extract<SessionMessage, { role: "tool" }> = {
      id: `m${this.seq++}`,
      role: "tool",
      name: name || "工具",
      summary: toolSummary(name, input),
      input: clip(stringify(input), MAX_TOOL_TEXT) || undefined,
      at,
    };
    this.messages.push(message);
    if (callId) this.tools.set(callId, message);
  }

  toolResult(callId: string, output: unknown, error = false) {
    const hit = this.tools.get(callId);
    if (!hit) return;
    const text = clean(textOf(output) || stringify(output));
    if (text) hit.output = clip(text, MAX_TOOL_TEXT);
    if (error) hit.error = true;
  }

  event(text: string, at?: number) {
    this.close();
    const last = this.messages.at(-1);
    if (last?.role === "event" && last.text === text) return;
    this.messages.push({ id: `m${this.seq++}`, role: "event", text, at });
  }

  finish() {
    this.close();
    this.closeTurn();
    for (const message of this.messages) {
      delete (message as { mergeKey?: string }).mergeKey;
      delete (message as { open?: boolean }).open;
      delete (message as { clipped?: number }).clipped;
      delete (message as { responseId?: string }).responseId;
      if (message.role !== "tool" && !message.text) message.text = "";
    }
    return this.messages.filter((message) => message.role === "tool" || message.text);
  }
}

/* ---------------- Claude Code ---------------- */

/** 用户那条里 CLI 自己加的东西去掉；整条都是 CLI 加的返回空。 */
export function claudeUserText(raw: string): { text: string; event?: string } {
  let text = raw;
  const command = text.match(/<command-name>([^<]*)<\/command-name>/);
  if (command) {
    const args = text.match(/<command-args>([^<]*)<\/command-args>/)?.[1]?.trim();
    return { text: "", event: `命令 ${command[1].trim()}${args ? ` ${args}` : ""}` };
  }
  if (/^\s*<local-command-(stdout|stderr|caveat)>/.test(text) || /^\s*Caveat: The messages below/.test(text)) return { text: "" };
  if (/^\s*This session is being continued from a previous conversation/.test(text)) return { text: "", event: "上下文已压缩，从摘要继续" };
  if (/^\s*\[Request interrupted by user/.test(text)) return { text: "", event: "已中断" };
  text = text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<(task-notification|user-prompt-submit-hook|bash-stdout|bash-stderr)>[\s\S]*?<\/\1>/g, "")
    .replace(/<bash-input>([\s\S]*?)<\/bash-input>/g, "! $1");
  return { text: text.trim() };
}

function claudeParentDirId(file: string): string {
  const parts = file.split(/[\\/]+/);
  const idx = parts.lastIndexOf("subagents");
  return idx > 0 ? parts[idx - 1] : "";
}

function parseClaude(file: string): Parsed | null {
  const b = new Builder();
  const fileId = path.basename(file, ".jsonl");
  const inSubagentsDir = /(?:^|[\\/])subagents[\\/]/i.test(file);
  const isSubagentFile = inSubagentsDir || /^agent-/i.test(fileId);
  const parentDirId = inSubagentsDir ? claudeParentDirId(file) : "";
  const subMeta = isSubagentFile
    ? readJson<Record<string, unknown> | null>(file.replace(/\.jsonl$/i, ".meta.json"), null)
    : null;
  let cwd: string | undefined;
  let id = fileId;
  let parentSessionId = parentDirId;
  let title = isSubagentFile ? str(subMeta?.description) : "";
  let agentId = "";
  let lastUsageKey = "";
  for (const line of readLines(file)) {
    const row = parseLine(line);
    if (!row) continue;
    if (row.type === "ai-title" && typeof row.aiTitle === "string") title = row.aiTitle;
    if (row.type !== "user" && row.type !== "assistant") continue;
    if ((!isSubagentFile && row.isSidechain) || row.isMeta) continue;
    const at = timestamp(row.timestamp);
    if (typeof row.sessionId === "string" && row.sessionId) {
      if (isSubagentFile) {
        if (!parentSessionId && row.sessionId !== fileId) parentSessionId = row.sessionId;
      } else {
        id = row.sessionId;
      }
    }
    if (isSubagentFile && typeof row.agentId === "string" && row.agentId && !agentId) agentId = row.agentId;
    if (typeof row.cwd === "string" && row.cwd) cwd = row.cwd;
    const message = (row.message ?? {}) as Record<string, unknown>;
    const content = message.content ?? row.content;
    if (row.type === "user") {
      if (row.isCompactSummary) {
        b.event("上下文已压缩，从摘要继续", at);
        continue;
      }
      const blocks = Array.isArray(content) ? content : [{ type: "text", text: str(content) }];
      for (const block of blocks as Record<string, unknown>[]) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "tool_result") b.toolResult(str(block.tool_use_id), block.content, block.is_error === true);
        else if (block.type === "image") b.text("user", "[图片]", at, str(row.uuid));
        else if (block.type === "text") {
          const cleaned = claudeUserText(str(block.text));
          if (cleaned.event) b.event(cleaned.event, at);
          if (cleaned.text) b.text("user", cleaned.text, at, str(row.promptId) || str(row.uuid));
        }
      }
    } else {
      if (typeof message.model === "string" && message.model !== "<synthetic>") b.models.add(message.model);
      const usage = message.usage as Record<string, unknown> | undefined;
      if (usage && typeof usage === "object" && message.model !== "<synthetic>") {
        const usageKey = str(row.requestId) || str(message.id);
        if (!usageKey || usageKey !== lastUsageKey) {
          const cacheRead = num(usage.cache_read_input_tokens);
          const cacheWrite = num(usage.cache_creation_input_tokens);
          const input = num(usage.input_tokens) + cacheRead + cacheWrite;
          const output = num(usage.output_tokens);
          const details = usage.output_tokens_details as Record<string, unknown> | undefined;
          const reasoning = num(details?.thinking_tokens);
          if (input > 0 || output > 0) {
            if (usageKey) lastUsageKey = usageKey;
            const modelName = typeof message.model === "string" && message.model ? message.model : "未知模型";
            b.addUsage(modelName, { input, output, cacheRead, cacheWrite, reasoning });
          }
        }
      }
      // 一次回复被拆成多行写（每行一个块），同一个 message.id 的文字拼回一条
      const mergeKey = str(message.id) || str(row.requestId) || str(row.uuid);
      const modelName = typeof message.model === "string" && message.model && message.model !== "<synthetic>" ? message.model : undefined;
      const timing: MessageTiming = {
        model: modelName,
        responseId: str(message.id) || str(row.requestId) || undefined,
      };
      for (const block of (Array.isArray(content) ? content : [{ type: "text", text: str(content) }]) as Record<string, unknown>[]) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "text") b.text("assistant", str(block.text), at, mergeKey, timing);
        else if (block.type === "tool_use") b.tool(str(block.id), str(block.name), block.input, at);
      }
    }
  }
  if (isSubagentFile) {
    const agentType = str(subMeta?.agentType).trim();
    const spawnDepth = num(subMeta?.spawnDepth);
    return summarize("claude", id, b, cwd, title, file, {
      isSubagent: true,
      parentKey: parentSessionId ? `claude:${parentSessionId}` : undefined,
      depth: spawnDepth || 1,
      subagentKind: "subagent",
      agentName: agentType || agentId || id,
      subagentRole: agentType || undefined,
    });
  }
  return summarize("claude", id, b, cwd, title, file);
}

/* ---------------- Codex ---------------- */

/** Codex 塞进 user 角色的环境、指令、中断标记。 */
export function codexUserText(raw: string): { text: string; event?: string } {
  const text = raw.trim();
  if (/^<turn_aborted>/.test(text)) return { text: "", event: "已中断" };
  if (/^# AGENTS\.md instructions/.test(text)) return { text: "" };
  // AllAi 拿 Codex 当聊天后端时，把自己的系统提示和历史拼在用户这句话前面（electron/chat-run.ts）
  if (/^You are a helpful chat assistant/.test(text)) {
    const now = text.split("【以上是历史。用户此刻的问题】");
    const next = (now.length > 1 ? now.at(-1)! : text.replace(/^[^\n]*\n+/, "")).trim();
    if (!next || next === text) return { text };
    return codexUserText(next);
  }
  // `<environment_context>…</environment_context>`、`<recommended_plugins>…`、`<image …>` 这类：
  // 开头一个或几个成对的标签块都是 Codex 自己加的，剥掉；剩下的才是用户写的（通常什么都不剩）
  const stripped = text.replace(/^(\s*<([a-z_]+)(\s[^>]*)?>[\s\S]*?<\/\2>\s*)+/i, "").replace(/^\s*<\/?[a-z_]+(\s[^>]*)?>\s*$/i, "").trim();
  if (stripped !== text) return codexUserText(stripped);
  // 贴了文件的消息：前面是文件清单，真正的请求在这句后面
  const request = text.split(/^## My request for Codex:\s*$/m);
  if (request.length > 1) return { text: request.at(-1)!.trim() };
  return { text };
}

let codexTitlesCache: { file: string; mtimeMs: number; size: number; map: Map<string, string> } | null = null;
function codexTitle(id: string) {
  const idxFile = path.join(cliDir("chatgpt"), "session_index.jsonl");
  let mtimeMs = -1;
  let size = -1;
  try {
    const st = fs.statSync(idxFile);
    mtimeMs = st.mtimeMs;
    size = st.size;
  } catch {
    return "";
  }
  if (!codexTitlesCache || codexTitlesCache.file !== idxFile || codexTitlesCache.mtimeMs !== mtimeMs || codexTitlesCache.size !== size) {
    const map = new Map<string, string>();
    for (const line of readLines(idxFile)) {
      const row = parseLine(line);
      if (row && typeof row.id === "string" && typeof row.thread_name === "string") map.set(row.id, row.thread_name);
    }
    codexTitlesCache = { file: idxFile, mtimeMs, size, map };
  }
  return codexTitlesCache.map.get(id) ?? "";
}

function parseCodex(file: string): Parsed | null {
  const b = new Builder();
  let cwd: string | undefined;
  let id = "";
  let currentModel = "";
  let lastResponseId = "";
  let hasTokenRecords = false;
  let lastTokenCount = "";
  let subMeta: SessionMetaInput | undefined;
  for (const line of readLines(file)) {
    const row = parseLine(line);
    if (!row) continue;
    const at = timestamp(row.timestamp);
    const payload = (row.payload ?? {}) as Record<string, any>;
    if (row.type === "session_meta") {
      id = str(payload.id) || str(payload.session_id) || id;
      if (typeof payload.cwd === "string") cwd = payload.cwd;
      const sourceSub = payload.source && typeof payload.source === "object" && "subagent" in payload.source
        ? payload.source.subagent
        : undefined;
      const threadSpawn = sourceSub && typeof sourceSub === "object" && !Array.isArray(sourceSub)
        ? (sourceSub.thread_spawn as Record<string, unknown> | undefined)
        : undefined;
      const otherSub = sourceSub && typeof sourceSub === "object" && !Array.isArray(sourceSub)
        ? str(sourceSub.other)
        : "";
      const parentThreadId = str(payload.parent_thread_id) || str(threadSpawn?.parent_thread_id);
      if (parentThreadId || sourceSub !== undefined) {
        const threadSource = str(payload.thread_source);
        const rawRole = str(payload.agent_role) || str(threadSpawn?.agent_role) || (typeof sourceSub === "string" ? sourceSub : otherSub) || threadSource;
        const nickname = str(payload.agent_nickname) || str(threadSpawn?.agent_nickname);
        const subagentKind: SubagentKind = /review|guardian/i.test(`${rawRole} ${threadSource}`) ? "review" : "subagent";
        subMeta = {
          isSubagent: true,
          parentKey: parentThreadId ? `codex:${parentThreadId}` : undefined,
          depth: num(threadSpawn?.depth) || 1,
          subagentKind,
          agentName: nickname || rawRole || "subagent",
          subagentRole: rawRole || undefined,
        };
      }
      continue;
    }
    if (row.type === "turn_context" && typeof payload.model === "string" && payload.model) {
      currentModel = payload.model;
      b.models.add(payload.model);
    }
    if (payload.type === "thread_settings_applied") {
      const m = str(payload.thread_settings?.model);
      if (m) {
        currentModel = m;
        b.models.add(m);
      }
    }
    if (row.type === "token_usage_record" && payload.usage && typeof payload.usage === "object") {
      hasTokenRecords = true;
      if (typeof payload.response_id === "string" && payload.response_id) {
        if (!b.attachResponseId(payload.response_id)) lastResponseId = payload.response_id;
      }
      const u = payload.usage as Record<string, unknown>;
      b.addUsage(currentModel || "未知模型", {
        input: num(u.input_tokens),
        output: num(u.output_tokens),
        cacheRead: num(u.cached_input_tokens),
        cacheWrite: num(u.cache_write_input_tokens),
        reasoning: num(u.reasoning_output_tokens),
      });
      continue;
    }
    if (!hasTokenRecords && row.type === "event_msg" && payload.type === "token_count") {
      const info = payload.info as Record<string, unknown> | null | undefined;
      const last = info?.last_token_usage as Record<string, unknown> | undefined;
      if (last && typeof last === "object") {
        const signature = JSON.stringify([info?.total_token_usage ?? null, last]);
        if (signature !== lastTokenCount) {
          lastTokenCount = signature;
          b.addUsage(currentModel || "未知模型", {
            input: num(last.input_tokens),
            output: num(last.output_tokens),
            cacheRead: num(last.cached_input_tokens),
            cacheWrite: num(last.cache_write_input_tokens),
            reasoning: num(last.reasoning_output_tokens),
          });
        }
      }
      continue;
    }
    if (row.type === "compacted") b.event("上下文已压缩", at);
    if (row.type !== "response_item") continue;
    if (payload.type === "message") {
      if (payload.role === "user") {
        const parts: string[] = [];
        for (const item of Array.isArray(payload.content) ? payload.content : []) {
          if (item?.type === "input_image") parts.push("[图片]");
          if (item?.type !== "input_text") continue;
          const cleaned = codexUserText(str(item.text));
          if (cleaned.event) b.event(cleaned.event, at);
          if (cleaned.text) parts.push(cleaned.text);
        }
        const text = parts.join("\n\n").trim();
        if (text && text !== "[图片]") {
          lastResponseId = "";
          b.text("user", text, at);
        }
      } else if (payload.role === "assistant") {
        const rid = lastResponseId;
        lastResponseId = "";
        b.text("assistant", textOf(payload.content), at, undefined, {
          model: currentModel || undefined,
          responseId: rid || undefined,
        });
      }
    } else if (payload.type === "function_call" || payload.type === "custom_tool_call") {
      b.tool(str(payload.call_id), str(payload.name), payload.arguments ?? payload.input, at);
    } else if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
      b.toolResult(str(payload.call_id), payload.output);
    }
  }
  if (!id) id = path.basename(file, ".jsonl").replace(/^rollout-[\dT:-]+-/, "");
  return summarize("codex", id, b, cwd, codexTitle(id), file, subMeta);
}

/* ---------------- Grok Build ---------------- */

function parseGrok(file: string): Parsed | null {
  const b = new Builder();
  const sessionDir = path.dirname(file);
  const id = path.basename(sessionDir);
  let cwd: string | undefined;
  try {
    cwd = decodeURIComponent(path.basename(path.dirname(sessionDir)));
  } catch {
    cwd = undefined;
  }
  const summary = readJson<Record<string, unknown> | null>(path.join(sessionDir, "summary.json"), null);
  const isSub = summary?.session_kind === "subagent";
  const agentName = isSub ? (str(summary?.agent_name).trim() || undefined) : undefined;
  const spawnedMap = new Map<string, SpawnedChildMeta>();
  let currentModel = typeof summary?.current_model_id === "string" ? summary.current_model_id : "";
  if (currentModel) b.models.add(currentModel);
  let at: number | undefined;
  for (const line of readLines(file)) {
    const row = parseLine(line);
    if (!row) continue;
    at = timestamp(row.timestamp) ?? at;
    const update = (row.params?.update ?? {}) as Record<string, any>;
    const kind = str(update.sessionUpdate);
    if (kind === "subagent_spawned") {
      const childId = str(update.child_session_id).trim();
      if (childId && childId !== id) {
        const role = str(update.subagent_type).trim() || undefined;
        const description = str(update.description).trim() || undefined;
        spawnedMap.set(childId, { id: childId, ...(role ? { role } : {}), ...(description ? { description } : {}) });
      }
    } else if (kind === "user_message_chunk") {
      if (typeof update._meta?.modelId === "string" && update._meta.modelId) {
        currentModel = update._meta.modelId;
        b.models.add(currentModel);
      }
      b.chunk("user", textOf(update.content), at);
    } else if (kind === "agent_message_chunk") b.chunk("assistant", textOf(update.content), at, { model: currentModel || undefined });
    else if (kind === "tool_call") b.tool(str(update.toolCallId), str(update.title) || str(update.kind), update.rawInput, at);
    else if (kind === "tool_call_update" && (update.status === "completed" || update.status === "failed")) {
      b.toolResult(str(update.toolCallId), update.rawOutput ?? update.content, update.status === "failed");
    } else if (kind === "turn_completed") {
      b.close();
      const usage = update.usage as Record<string, unknown> | undefined;
      if (usage && typeof usage === "object") {
        const perModel = usage.modelUsage as Record<string, Record<string, unknown>> | undefined;
        const entries: [string, Record<string, unknown>][] =
          perModel && typeof perModel === "object" && Object.keys(perModel).length
            ? Object.entries(perModel)
            : [[currentModel || "未知模型", usage]];
        for (const [m, u] of entries) {
          if (!u || typeof u !== "object") continue;
          const modelName = m || currentModel || "未知模型";
          if (modelName !== "未知模型") b.models.add(modelName);
          b.addUsage(modelName, {
            input: num(u.inputTokens),
            output: num(u.outputTokens),
            cacheRead: num(u.cachedReadTokens),
            cacheWrite: num(u.cacheCreationTokens),
            reasoning: num(u.reasoningTokens),
            costUsd: num(u.costUsdTicks) / 1e9,
            requests: num(u.modelCalls) || 1,
          });
        }
      }
    }
  }
  const spawnedChildren = spawnedMap.size ? [...spawnedMap.values()] : undefined;
  const meta: SessionMetaInput | undefined = isSub || spawnedChildren
    ? {
        ...(isSub
          ? {
              isSubagent: true,
              depth: 1,
              subagentKind: "subagent" as const,
              ...(agentName ? { agentName, subagentRole: agentName } : { agentName: "subagent" }),
            }
          : {}),
        ...(spawnedChildren ? { spawnedChildren } : {}),
      }
    : undefined;
  return summarize("grok", id, b, cwd, str(summary?.generated_title), file, meta);
}

/* ---------------- DeepSeek Harness ---------------- */

/** 测试把会话目录指到临时文件夹。正式运行读用户主目录下的 .dsh。 */

function blockText(content: unknown, keep: (type: string) => boolean) {
  if (!Array.isArray(content)) return "";
  return content.flatMap((block) => {
    if (!block || typeof block !== "object") return [];
    const row = block as Record<string, unknown>;
    return keep(str(row.type)) && typeof row.text === "string" ? [row.text] : [];
  }).join("\n");
}

function parseDeepseek(file: string): Parsed | null {
  let raw: Buffer;
  try {
    raw = fs.readFileSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw new ReadTransientError(`read failed: ${code || String(error)}`);
  }
  const b = new Builder();
  let id = path.basename(path.dirname(file)).replace(/^session-/, "");
  let cwd: string | undefined;
  let createdAt: number | undefined;
  let title = "";
  let model = "";
  let subMeta: SessionMetaInput | undefined;
  let stepStartAt: number | undefined;
  for (const line of zstdFrames(raw).text.split(/\n/)) {
    const row = parseLine(line);
    if (!row) continue;
    const at = timestamp(row.time) ?? timestamp(row.createdAt);
    const data = (row.data ?? {}) as Record<string, any>;
    if (row.type === "session") {
      if (typeof row.id === "string" && row.id) id = row.id;
      if (typeof row.cwd === "string" && row.cwd) cwd = row.cwd;
      createdAt = timestamp(row.createdAt) ?? createdAt;
      const origin = str(row.origin);
      const delegationDepth = num(row.delegationDepth);
      const parentSession = str(row.parentSession);
      // 分叉会话带 parentSession + isSeeded: true 但 origin !== "subagent" 且 delegationDepth === 0，不算子代理
      if (origin === "subagent" || delegationDepth > 0) {
        const preset = str(row.agentPreset).trim();
        subMeta = {
          isSubagent: true,
          parentKey: parentSession ? `deepseek:${parentSession}` : undefined,
          depth: delegationDepth || 1,
          subagentKind: "subagent",
          agentName: preset && preset !== "standard" ? preset : "subagent",
          ...(preset ? { subagentRole: preset } : {}),
        };
      }
    } else if (row.type === "session/title" && typeof data.title === "string") title = data.title;
    else if (row.type === "model/selection" && typeof data.model === "string") { model = data.model; b.models.add(data.model); }
    else if (row.type === "step/start") { stepStartAt = at ?? stepStartAt; }
    else if (row.type === "user/message") b.text("user", blockText(data.content, (type) => type === "text"), at);
    else if (row.type === "assistant/message") {
      const message = data.message ?? {};
      if (typeof message?.source?.model === "string") b.models.add(message.source.model);
      let streamDurationMs: number | undefined;
      let firstTokenMs: number | undefined;
      if (Array.isArray(data.stream) && data.stream.length >= 1) {
        const first = Number(data.stream[0]?.time);
        const last = Number(data.stream[data.stream.length - 1]?.time);
        if (first > 0) {
          if (data.stream.length >= 2 && last >= first) streamDurationMs = last - first;
          const originAt = stepStartAt ?? at;
          if (originAt != null && first > originAt && first - originAt < 600_000) firstTokenMs = first - originAt;
        }
      }
      stepStartAt = undefined;
      const modelName = displayModel(str(message?.source?.model) || model || "deepseek-chat");
      b.text("assistant", blockText(message.content, (type) => type === "text"), at, undefined, {
        model: modelName !== "未知模型" ? modelName : undefined,
        durationMs: streamDurationMs,
        firstTokenMs,
        latencyEstimated: streamDurationMs != null ? false : undefined,
      });
      const usage = data.usage as Record<string, unknown> | undefined;
      if (usage && typeof usage === "object") {
        const cacheRead = num(usage.cacheReadTokens);
        const cacheWrite = num(usage.cacheWriteTokens);
        const input = num(usage.inputTokens) + cacheRead + cacheWrite;
        const output = num(usage.outputTokens);
        b.addUsage(modelName, { input, output, cacheRead, cacheWrite });
      }
    } else if (row.type === "tool/call") b.tool(str(data.callId), str(data.name), data.arguments, at);
    else if (row.type === "tool/result") b.toolResult(str(data.message?.toolCallId), blockText(data.message?.content, () => true), data.message?.isError === true);
    else if (row.type === "command/run") b.event(`命令 ${str(data.name)}`.trim(), at);
  }
  if (model) b.models.add(model);
  const parsed = summarize("deepseek", id, b, cwd, title, file, subMeta);
  if (parsed && createdAt && !parsed.createdAt) parsed.createdAt = createdAt;
  return parsed;
}

/* ---------------- pi ---------------- */

function parsePi(file: string): Parsed | null {
  const rows = readLines(file).map(parseLine).filter((row): row is Record<string, any> => !!row);
  const header = rows.find(row => row.type === "session");
  if (!header || !str(header.id)) return null;
  const b = new Builder();
  let title = "";
  // pi 用 parentId 保存分支；从末尾的叶节点回溯，避免把废弃分支串成一段对话。
  const entries = rows.filter(row => row.type !== "session");
  const byId = new Map(entries.filter(row => str(row.id)).map(row => [row.id, row]));
  const branch: Record<string, any>[] = [];
  const seen = new Set<string>();
  let leaf = entries.at(-1);
  if (leaf && str(leaf.id)) {
    while (leaf && !seen.has(leaf.id)) {
      seen.add(leaf.id); branch.push(leaf);
      leaf = leaf.parentId ? byId.get(leaf.parentId) : undefined;
    }
    branch.reverse();
  } else branch.push(...entries); // v1 会话尚未引入树结构。
  let currentModel = "";
  for (const row of entries) {
    if (row.type === "session_info" && typeof row.name === "string") title = row.name;
    if (row.type === "model_change" && str(row.modelId)) currentModel = str(row.modelId);
    const m = row.type === "message" && row.message && typeof row.message === "object" ? (row.message as Record<string, any>) : undefined;
    if (m?.role === "assistant" && str(m.model)) currentModel = str(m.model);
    const usage = (m
      ? (m.role === "assistant" || m.role === "toolResult" ? m.usage : undefined)
      : (row.type === "usage" || row.type === "compaction" || row.type === "branch_summary" ? row.usage : undefined)) as Record<string, any> | undefined;
    if (usage && typeof usage === "object") {
      const cacheRead = num(usage.cacheRead);
      const cacheWrite = num(usage.cacheWrite);
      const input = num(usage.input) + cacheRead + cacheWrite;
      const output = num(usage.output);
      const reasoning = num(usage.reasoning);
      const costUsd = Number(usage.cost?.total) || 0;
      const modelName = displayModel(str(m?.model ?? row.model) || currentModel || "未知模型");
      b.addUsage(modelName, { input, output, cacheRead, cacheWrite, reasoning, costUsd });
    }
  }
  for (const row of branch) {
    const at = timestamp(row.timestamp);
    if (row.type === "model_change") { if (str(row.modelId)) b.models.add(row.modelId); }
    else if (row.type === "compaction" || row.type === "branch_summary") b.event(`${row.type === "compaction" ? "上下文压缩" : "分支摘要"}：${clip(str(row.summary), MAX_TEXT)}`, at);
    else if (row.type === "message") {
      const m = row.message;
      if (!m || typeof m !== "object") continue;
      if (m.role === "user") b.text("user", textOf(m.content), at);
      else if (m.role === "assistant") {
        if (str(m.model)) b.models.add(m.model);
        const rawPiDuration = typeof m.durationMs === "number" ? m.durationMs : typeof row.durationMs === "number" ? row.durationMs : undefined;
        const piDuration = typeof rawPiDuration === "number" && Number.isFinite(rawPiDuration) && rawPiDuration > 0 ? Math.round(rawPiDuration) : undefined;
        const modelName = displayModel(str(m.model) || currentModel || "未知模型");
        b.text("assistant", typeof m.content === "string" ? m.content : blockText(m.content, type => type === "text"), at, undefined, {
          model: modelName !== "未知模型" ? modelName : undefined,
          durationMs: piDuration,
          latencyEstimated: piDuration != null ? false : undefined,
        });
        for (const part of Array.isArray(m.content) ? m.content : []) {
          if (part?.type === "toolCall") b.tool(str(part.id), str(part.name), part.arguments, at);
        }
      } else if (m.role === "toolResult") b.toolResult(str(m.toolCallId), m.content, m.isError === true);
    }
  }
  return summarize("pi", header.id, b, str(header.cwd) || undefined, title, file);
}

/* ---------------- Antigravity ---------------- */

/*
 * 每个对话一个 SQLite（~/.gemini/antigravity/conversations/<id>.db），步骤怎么读见 antigravity.ts 的 readAntigravityConversation。
 * 标题和工作区在对话列表库里；已删对话不列出来，子代理与 Swarm worker 按父子关系归入索引。
 * 型号用额度接口的显示名（gemini-4-argon 之类），和用量明细一致。
 */
function readModelLabelsMtime() {
  try { return fs.statSync(dataFile("antigravity-models.json")).mtimeMs; } catch { return 0; }
}

/** 对话库 + -wal + 型号标签文件的大小和时间：不混入公共 conversation_summaries.db 或子代库，避免无关对话更新时失效。 */
function antigravityListStamp(file: string, labelsMtime = readModelLabelsMtime()) {
  const own = antigravityStamp(file);
  if (!own) throw new Error("gone");
  return { size: own.size, mtimeMs: Math.max(own.mtimeMs, labelsMtime) };
}

function cleanAgyBriefTitle(raw: string): string {
  return raw
    .replace(/^You have just started\.\s*Your assignment(?:\s*\([^)]*\))?:\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseAntigravity(
  file: string,
  preloadedSummary?: AgySummary | null,
  preloadedLabels?: Record<string, string>,
  preloadedSwarmMeta?: AgySwarmMeta | null,
): Parsed | null {
  const id = path.basename(file, ".db");
  const idLower = id.toLowerCase();
  const swarmMeta = preloadedSwarmMeta !== undefined ? preloadedSwarmMeta : antigravitySwarmMeta();
  const allSummaries = preloadedSummary !== undefined ? null : antigravitySummaries();
  let summary = preloadedSummary !== undefined ? preloadedSummary : allSummaries?.get(id);
  const swarmWorker = swarmMeta?.workerById.get(idLower);
  const swarmCoord = swarmMeta?.swarmsByCoordinator.get(idLower);
  const descriptor = swarmMeta?.descriptorsById.get(idLower);
  if (!summary && swarmWorker && allSummaries) {
    const coordSummary = allSummaries.get(swarmWorker.coordinatorId);
    if (coordSummary) {
      summary = {
        id,
        title: "",
        workspace: coordSummary.workspace,
        nested: true,
        parentId: swarmWorker.coordinatorId,
        nestingDepth: 1,
        agentName: swarmWorker.member.name,
        at: 0,
      };
    }
  }
  if (!summary) return null;
  const isSub = Boolean(summary.nested || swarmWorker);
  let read: ReturnType<typeof readAntigravityConversation>;
  try {
    read = readAntigravityConversation(file, { includeIncoming: isSub });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw new ReadTransientError(`sqlite read failed: ${code || String(error)}`);
  }
  const labels = preloadedLabels ?? readModelLabels();
  const b = new Builder();

  let turnActiveMs = 0;
  let turnFirstTokenMs: number | undefined;
  let turnOutputTokens = 0;
  let turnStreamWeightedRate = 0;
  let turnStreamTokens = 0;
  let turnHasMeasured = false;
  let firstBriefText = "";

  for (const step of read.steps) {
    if (step.kind === "user") {
      b.text("user", step.text, step.at);
      turnActiveMs = 0;
      turnFirstTokenMs = undefined;
      turnOutputTokens = 0;
      turnStreamWeightedRate = 0;
      turnStreamTokens = 0;
      turnHasMeasured = false;
    } else if (step.kind === "incoming") {
      if (/^\s*\[swarm\]/i.test(step.text)) {
        b.event(step.text, step.at);
      } else {
        if (!firstBriefText) firstBriefText = cleanAgyBriefTitle(step.text);
        b.text("user", step.text, step.at);
        turnActiveMs = 0;
        turnFirstTokenMs = undefined;
        turnOutputTokens = 0;
        turnStreamWeightedRate = 0;
        turnStreamTokens = 0;
        turnHasMeasured = false;
      }
    } else if (step.kind === "reply") {
      const model = resolveModel(step.genModel ?? read.models[step.modelId], labels);
      const modelName = model.model !== "未知模型" ? model.model : "";
      if (modelName) b.models.add(modelName);
      if (step.usage) b.addUsage(modelName || "未知模型", step.usage);

      if (step.durationMs) {
        turnActiveMs += step.durationMs;
        if (step.isMeasured) turnHasMeasured = true;
      }
      if (step.firstTokenMs != null && turnFirstTokenMs == null) turnFirstTokenMs = step.firstTokenMs;
      if (step.usage?.output) turnOutputTokens += step.usage.output;
      if (step.tokensPerSec != null && step.tokensPerSec > 0) {
        const w = Math.max(1, step.usage?.output ?? 1);
        turnStreamWeightedRate += step.tokensPerSec * w;
        turnStreamTokens += w;
      }

      if (step.text.trim()) {
        const measured = step.isMeasured || turnHasMeasured;
        const durationMs = step.durationMs || (turnActiveMs > 0 ? turnActiveMs : undefined);
        const firstTokenMs = step.firstTokenMs ?? turnFirstTokenMs;
        const turnStreamTps = turnStreamTokens > 0 ? Math.round((turnStreamWeightedRate / turnStreamTokens) * 10) / 10 : undefined;
        const tokensPerSec =
          step.tokensPerSec ??
          turnStreamTps ??
          step.avgTokensPerSec ??
          (!measured && durationMs && durationMs >= 200 && turnOutputTokens > 0
            ? Math.round((turnOutputTokens / (durationMs / 1000)) * 10) / 10
            : undefined);

        b.text("assistant", step.text, step.at, undefined, {
          model: modelName || undefined,
          durationMs,
          firstTokenMs,
          tokensPerSec,
          latencyEstimated: measured ? false : undefined,
        });
      }
      for (const tool of step.tools) b.tool(tool.id, tool.name, tool.args, step.at);
    } else {
      b.toolResult(step.id, step.output, step.error);
    }
  }

  let meta: SessionMetaInput | undefined;
  let resolvedTitle = summary.title;
  if (isSub) {
    const parentId = summary.parentId || swarmWorker?.coordinatorId || descriptor?.parentId;
    const isSwarmWorker = Boolean(swarmWorker);
    const agentName = summary.agentName || swarmWorker?.member.name || descriptor?.typeName || undefined;
    const subagentRole = (isSwarmWorker ? swarmWorker?.member.role : descriptor?.typeName) || undefined;
    const swarmTitle = swarmWorker?.swarmTitle || undefined;
    meta = {
      isSubagent: true,
      parentKey: parentId ? `antigravity:${parentId}` : undefined,
      depth: summary.nestingDepth || 1,
      subagentKind: isSwarmWorker ? "swarm" : "subagent",
      ...(agentName ? { agentName } : {}),
      ...(subagentRole ? { subagentRole } : {}),
      ...(swarmTitle ? { swarmTitle } : {}),
    };
    if (!resolvedTitle.trim()) {
      const briefPart = firstBriefText.slice(0, 64);
      resolvedTitle = agentName && briefPart
        ? `${agentName} · ${briefPart}`
        : agentName && swarmTitle
          ? `${agentName} · ${swarmTitle}`
          : agentName || briefPart || "";
    }
  } else if (swarmCoord) {
    meta = {
      hasSwarm: true,
      ...(swarmCoord.title ? { swarmTitle: swarmCoord.title } : {}),
    };
  }

  return summarize("antigravity", id, b, summary.workspace, resolvedTitle, file, meta);
}

/* ---------------- 汇总 ---------------- */

function mergeSessionUsages(usages: (SessionUsage | undefined)[]): SessionUsage | undefined {
  const valid = usages.filter((u): u is SessionUsage => Boolean(u && u.requests > 0));
  if (!valid.length) return undefined;
  const pct1 = (part: number, total: number) => (total > 0 ? Math.round((part / total) * 1000) / 10 : 0);
  const round4 = (n: number) => Math.round(n * 10000) / 10000;

  const byModel = new Map<string, {
    requests: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning: number;
    rawCost: number;
    rawUncachedCost: number;
    durWeighted: number;
    durWeight: number;
  }>();

  let totalActiveDurationMs = 0;
  let totalRoundWeighted = 0;
  let totalRoundCount = 0;

  for (const u of valid) {
    if (u.totalActiveDurationMs && u.totalActiveDurationMs > 0) {
      totalActiveDurationMs += u.totalActiveDurationMs;
      if (u.avgRoundDurationMs && u.avgRoundDurationMs > 0) {
        const rounds = Math.max(1, Math.round(u.totalActiveDurationMs / u.avgRoundDurationMs));
        totalRoundWeighted += u.totalActiveDurationMs;
        totalRoundCount += rounds;
      }
    }
    for (const m of u.models) {
      const entry = byModel.get(m.model) ?? {
        requests: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        rawCost: 0,
        rawUncachedCost: 0,
        durWeighted: 0,
        durWeight: 0,
      };
      entry.requests += m.requests;
      entry.input += m.input;
      entry.output += m.output;
      entry.cacheRead += m.cacheRead;
      entry.cacheWrite += m.cacheWrite;
      entry.reasoning += m.reasoning;
      entry.rawCost += m.costUsd;
      entry.rawUncachedCost += m.uncachedCostUsd;
      if (m.avgRoundDurationMs && m.avgRoundDurationMs > 0) {
        entry.durWeighted += m.avgRoundDurationMs * m.requests;
        entry.durWeight += m.requests;
      }
      byModel.set(m.model, entry);
    }
  }

  const computed = [...byModel.entries()]
    .map(([model, m]) => {
      const tokens = m.input + m.output;
      const rawUncached = Math.max(m.rawCost, m.rawUncachedCost);
      const rawSaved = Math.max(0, rawUncached - m.rawCost);
      return {
        model,
        requests: m.requests,
        input: m.input,
        output: m.output,
        cacheRead: m.cacheRead,
        cacheWrite: m.cacheWrite,
        reasoning: m.reasoning,
        tokens,
        cacheHitRate: pct1(m.cacheRead, m.input),
        rawCost: m.rawCost,
        rawUncached,
        costUsd: round4(m.rawCost),
        uncachedCostUsd: round4(rawUncached),
        cacheSavedUsd: round4(rawSaved),
        avgRoundDurationMs: m.durWeight > 0 ? Math.round(m.durWeighted / m.durWeight) : undefined,
      };
    })
    .sort((a, b) => b.tokens - a.tokens || b.requests - a.requests || a.model.localeCompare(b.model));

  const totalRequests = computed.reduce((s, m) => s + m.requests, 0);
  const totalInput = computed.reduce((s, m) => s + m.input, 0);
  const totalOutput = computed.reduce((s, m) => s + m.output, 0);
  if (totalRequests <= 0 || (totalInput <= 0 && totalOutput <= 0)) return undefined;
  const totalCacheRead = computed.reduce((s, m) => s + m.cacheRead, 0);
  const totalCacheWrite = computed.reduce((s, m) => s + m.cacheWrite, 0);
  const totalReasoning = computed.reduce((s, m) => s + m.reasoning, 0);
  const totalTokens = totalInput + totalOutput;
  const totalRawCost = computed.reduce((s, m) => s + m.rawCost, 0);
  const totalRawUncached = computed.reduce((s, m) => s + m.rawUncached, 0);
  const totalRawSaved = Math.max(0, totalRawUncached - totalRawCost);
  const avgRoundDurationMs = totalRoundCount > 0 ? Math.round(totalRoundWeighted / totalRoundCount) : undefined;
  const activeMs = totalActiveDurationMs > 0 ? Math.round(totalActiveDurationMs) : undefined;
  const avgTokensPerSec = activeMs && activeMs >= 200 && totalOutput > 0
    ? Math.round((totalOutput / (activeMs / 1000)) * 10) / 10
    : undefined;

  return {
    requests: totalRequests,
    input: totalInput,
    output: totalOutput,
    cacheRead: totalCacheRead,
    cacheWrite: totalCacheWrite,
    reasoning: totalReasoning,
    tokens: totalTokens,
    cacheHitRate: pct1(totalCacheRead, totalInput),
    costUsd: round4(totalRawCost),
    uncachedCostUsd: round4(totalRawUncached),
    cacheSavedUsd: round4(totalRawSaved),
    models: computed.map((m) => ({
      model: m.model,
      requests: m.requests,
      input: m.input,
      output: m.output,
      cacheRead: m.cacheRead,
      cacheWrite: m.cacheWrite,
      reasoning: m.reasoning,
      tokens: m.tokens,
      cacheHitRate: m.cacheHitRate,
      costUsd: m.costUsd,
      uncachedCostUsd: m.uncachedCostUsd,
      cacheSavedUsd: m.cacheSavedUsd,
      tokenShare: pct1(m.tokens, totalTokens),
      requestShare: pct1(m.requests, totalRequests),
      costShare: pct1(m.rawCost, totalRawCost),
      ...(m.avgRoundDurationMs != null ? { avgRoundDurationMs: m.avgRoundDurationMs } : {}),
    })),
    ...(avgRoundDurationMs != null ? { avgRoundDurationMs } : {}),
    ...(activeMs != null ? { totalActiveDurationMs: activeMs } : {}),
    ...(avgTokensPerSec != null ? { avgTokensPerSec } : {}),
  };
}

function summarize(
  kind: AgentKind,
  id: string,
  b: Builder,
  cwd: string | undefined,
  cliTitle: string,
  file: string,
  meta?: SessionMetaInput,
): Parsed | null {
  const messages = b.finish();
  const talk = messages.filter((message) => message.role === "user" || message.role === "assistant");
  const toolCount = messages.filter((message) => message.role === "tool").length;
  const usage = b.buildUsage();
  const isSubagent = Boolean(meta?.isSubagent);
  if (!talk.length && !(isSubagent && (toolCount > 0 || Boolean(usage)))) return null;
  const firstUser = messages.find((message) => message.role === "user") as { text: string } | undefined;
  const firstTool = messages.find((message) => message.role === "tool") as Extract<SessionMessage, { role: "tool" }> | undefined;
  const firstEvent = messages.find((message) => message.role === "event") as { text: string } | undefined;
  const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
  const project = projectName(cwd, AGENT_NAMES[kind]);
  const fallbackTitle = firstUser
    ? oneLine(firstUser.text).slice(0, 80)
    : isSubagent && meta?.agentName
      ? meta.agentName
      : `${project} · ${AGENT_NAMES[kind]}`;
  const title = oneLine(cliTitle) || fallbackTitle;
  const times = messages.map((message) => message.at).filter((at): at is number => typeof at === "number");
  let updatedAt = times.length ? times.reduce((max, t) => (t > max ? t : max), -Infinity) : undefined;
  if (b.extraUpdatedAt > 0) updatedAt = Math.max(updatedAt ?? 0, b.extraUpdatedAt);
  try {
    // 会话文件最后写入的时间比最后一条消息的时间更准（Grok 的分块没有时间戳）
    updatedAt = Math.max(updatedAt ?? 0, fs.statSync(file).mtimeMs);
  } catch {
    // 用消息时间
  }
  const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant") as { text: string } | undefined;
  const previewRaw = (lastAssistant ?? firstUser)?.text
    ?? (firstTool ? `${firstTool.name}: ${firstTool.summary}` : firstEvent?.text ?? "");
  const resumeCommand = isSubagent ? "" : commandOf(kind, id);
  const tokensByModel = new Map<string, number>();
  for (const m of usage?.models ?? []) tokensByModel.set(m.model, m.tokens);
  const scoreOf = (m: string) => tokensByModel.get(m) ?? tokensByModel.get(displayModel(m)) ?? -1;
  const orderedModels = [...b.models]
    .filter((m) => m && m !== "未知模型")
    .sort((a, c) => scoreOf(c) - scoreOf(a));
  return {
    key: `${kind}:${id}`,
    id,
    kind,
    title,
    project,
    cwd,
    createdAt: times.length ? times.reduce((min, t) => (t < min ? t : min), Infinity) : undefined,
    updatedAt,
    turns: messages.filter((message) => message.role === "user").length,
    messageCount: talk.length,
    toolCount,
    models: orderedModels.slice(0, 6),
    preview: oneLine(previewRaw).slice(0, 140),
    resumeCommand,
    resumable: isSubagent ? false : Boolean(resumeCommand),
    ...(isSubagent ? { isSubagent: true, canDelete: false } : {}),
    ...(meta?.parentKey ? { parentKey: meta.parentKey } : {}),
    ...(meta?.rootKey ? { rootKey: meta.rootKey } : {}),
    ...(meta?.depth && meta.depth > 0 ? { depth: meta.depth } : {}),
    ...(meta?.subagentKind ? { subagentKind: meta.subagentKind } : {}),
    ...(meta?.agentName ? { agentName: meta.agentName } : {}),
    ...(meta?.subagentRole ? { subagentRole: meta.subagentRole } : {}),
    ...(meta?.swarmTitle ? { swarmTitle: meta.swarmTitle } : {}),
    ...(meta?.hasSwarm ? { hasSwarm: true } : {}),
    ...(usage ? { usage } : {}),
    ...(usage?.avgRoundDurationMs != null ? { avgRoundDurationMs: usage.avgRoundDurationMs } : {}),
    messages,
    file,
    ...(meta?.spawnedChildren?.length ? { spawnedChildren: meta.spawnedChildren } : {}),
  };
}

/* ---------------- 找文件、索引 ---------------- */

function walk(dir: string, match: (file: string) => boolean, out: string[] = [], depth = 0): string[] {
  if (depth > 8) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, match, out, depth + 1);
    } else if (entry.isFile() && match(full)) out.push(full);
  }
  return out;
}

function sources(): { kind: AgentKind; files: string[] }[] {
  return [
    { kind: "claude", files: walk(path.join(cliDir("claude"), "projects"), (file) => file.endsWith(".jsonl")) },
    { kind: "codex", files: walk(path.join(cliDir("chatgpt"), "sessions"), (file) => file.endsWith(".jsonl")) },
    { kind: "grok", files: walk(path.join(cliDir("grok"), "sessions"), (file) => path.basename(file) === "updates.jsonl") },
    { kind: "deepseek", files: walk(path.join(dshRoot(), "sessions"), (file) => path.basename(file) === "session.v4.jsonl.zstd") },
    { kind: "pi", files: walk(piSessionsDir(), file => file.endsWith(".jsonl")) },
    { kind: "antigravity", files: antigravityConversationFiles() },
  ];
}

function parseFile(kind: AgentKind, file: string) {
  return kind === "claude" ? parseClaude(file) : kind === "codex" ? parseCodex(file) : kind === "deepseek" ? parseDeepseek(file) : kind === "pi" ? parsePi(file) : kind === "antigravity" ? parseAntigravity(file) : parseGrok(file);
}

/**
 * 全文搜索的文字缓存（0.3.55）：每个会话文件抽出的纯文字放在 `~/.tokenpulse/session-text/<文件路径哈希>.txt`。
 * 定义在这里，是为了删除对话时能一起删掉（session-search.ts 也用它）。
 */
export function sessionTextFile(file: string) {
  return dataFile(path.join("session-text", createHash("sha256").update(path.resolve(file).toLowerCase()).digest("hex").slice(0, 24) + ".txt"));
}

/** 全文搜索（0.3.55，session-search.ts）用：解析一个会话文件，消息 id 和详情里的一致。 */
export function parseSessionFile(kind: AgentKind, file: string) {
  try {
    return parseFile(kind, file);
  } catch (error) {
    if (error instanceof ReadTransientError) return null;
    throw error;
  }
}

/** 全文搜索用：先刷新列表索引，再给出每个会话文件和它的摘要（同一个会话可能有几份文件）。 */
export function sessionFiles(): { file: string; size: number; mtimeMs: number; summary: SessionSummary }[] {
  listSessions();
  const index = readJson<SessionIndex | null>(indexFile(), null);
  return Object.entries(index?.files ?? {}).flatMap(([file, entry]) => (entry.summary ? [{ file, size: entry.size, mtimeMs: entry.mtimeMs, summary: entry.summary }] : []));
}

function stripFile(parsed: Parsed): SessionSummary {
  const { file: _file, messages: _messages, spawnedChildren: _spawned, ...summary } = parsed;
  return summary;
}

function fileStamp(kind: AgentKind, file: string, agyLabelsMtime: number): { size: number; mtimeMs: number } {
  if (kind === "antigravity") return antigravityListStamp(file, agyLabelsMtime);
  const st = fs.statSync(file);
  let size = st.size;
  let mtimeMs = st.mtimeMs;
  if (kind === "claude" && (/(?:^|[\\/])subagents[\\/]/i.test(file) || /^agent-/i.test(path.basename(file, ".jsonl")))) {
    let ms: fs.Stats | undefined;
    try { ms = fs.statSync(file.replace(/\.jsonl$/i, ".meta.json"), { throwIfNoEntry: false }); } catch { ms = undefined; }
    if (ms) {
      size += ms.size;
      mtimeMs = Math.max(mtimeMs, ms.mtimeMs);
    }
  } else if (kind === "grok") {
    let ss: fs.Stats | undefined;
    try { ss = fs.statSync(path.join(path.dirname(file), "summary.json"), { throwIfNoEntry: false }); } catch { ss = undefined; }
    if (ss) {
      size += ss.size;
      mtimeMs = Math.max(mtimeMs, ss.mtimeMs);
    }
  }
  return { size, mtimeMs };
}

function indexFile() {
  return dataFile("sessions-index.json");
}

let cachedSessionIndex: { file: string; size: number; mtimeMs: number; ctimeMs: number; data: SessionIndex | null } | null = null;
function readSessionIndex(): SessionIndex | null {
  const file = indexFile();
  let st: fs.Stats | undefined;
  try { st = fs.statSync(file, { throwIfNoEntry: false }); } catch { st = undefined; }
  if (!st) {
    cachedSessionIndex = null;
    return null;
  }
  if (
    cachedSessionIndex &&
    cachedSessionIndex.file === file &&
    cachedSessionIndex.size === st.size &&
    cachedSessionIndex.mtimeMs === st.mtimeMs &&
    cachedSessionIndex.ctimeMs === st.ctimeMs
  ) {
    return cachedSessionIndex.data;
  }
  const data = readJson<SessionIndex | null>(file, null);
  cachedSessionIndex = { file, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, data };
  return data;
}

/** 索引文件是否已是当前版本（后台扫描仅在尚未建索引或版本升级时预热，避免每分钟全量重扫活跃会话）。 */
export function hasCurrentSessionIndex(): boolean {
  const stored = readSessionIndex();
  return stored?.version === INDEX_VERSION;
}

/** 列表。只重读大小或修改时间变了的会话文件，并统一做父子层级、Swarm 关联与子树用量归集。 */
export function listSessions(): SessionSummary[] {
  const stored = readSessionIndex();
  const previous = stored?.version === INDEX_VERSION ? stored.files : {};
  const next: SessionIndex = { version: INDEX_VERSION, files: {} };
  let changed = !stored || stored.version !== INDEX_VERSION;
  const agySummaries = antigravitySummaries();
  const agySwarmMeta = antigravitySwarmMeta();
  const agyLabelsMtime = readModelLabelsMtime();
  const allSources = sources();
  let agyLabels: Record<string, string> | undefined;

  for (const { kind, files } of allSources) {
    for (const file of files) {
      let agySummary: AgySummary | null | undefined;
      if (kind === "antigravity") {
        const id = path.basename(file, ".db");
        agySummary = agySummaries ? agySummaries.get(id) ?? null : undefined;
        if (agySummary === null) {
          const worker = agySwarmMeta.workerById.get(id.toLowerCase());
          const coordSummary = worker && agySummaries ? agySummaries.get(worker.coordinatorId) : undefined;
          if (worker && coordSummary) {
            agySummary = {
              id,
              title: "",
              workspace: coordSummary.workspace,
              nested: true,
              parentId: worker.coordinatorId,
              nestingDepth: 1,
              agentName: worker.member.name,
              at: 0,
            };
          } else {
            continue;
          }
        }
      }
      let stat: { size: number; mtimeMs: number };
      try {
        stat = fileStamp(kind, file, agyLabelsMtime);
      } catch {
        continue;
      }
      const hit = previous[file];
      if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) {
        const entry: IndexEntry = {
          size: hit.size,
          mtimeMs: hit.mtimeMs,
          summary: hit.summary ? { ...hit.summary } : null,
          ...(hit.spawnedChildren?.length ? { spawnedChildren: hit.spawnedChildren } : {}),
        };
        if (kind === "antigravity" && entry.summary && agySummary) {
          const idLower = entry.summary.id.toLowerCase();
          const swarmWorker = agySwarmMeta.workerById.get(idLower);
          const swarmCoord = agySwarmMeta.swarmsByCoordinator.get(idLower);
          const nextTitle = agySummary.title.replace(/\s+/g, " ").trim();
          const nextCwd = agySummary.workspace;
          const nextProject = projectName(nextCwd, AGENT_NAMES.antigravity);
          if (nextTitle) entry.summary.title = nextTitle;
          entry.summary.cwd = nextCwd;
          entry.summary.project = nextProject;
          if (swarmCoord) {
            entry.summary.hasSwarm = true;
            if (swarmCoord.title) entry.summary.swarmTitle = swarmCoord.title;
          }
          if (swarmWorker) {
            entry.summary.isSubagent = true;
            entry.summary.subagentKind = "swarm";
            entry.summary.resumable = false;
            entry.summary.resumeCommand = "";
            entry.summary.canDelete = false;
            if (!entry.summary.parentKey) entry.summary.parentKey = `antigravity:${swarmWorker.coordinatorId}`;
            if (swarmWorker.member.name) entry.summary.agentName = swarmWorker.member.name;
            if (swarmWorker.swarmTitle) entry.summary.swarmTitle = swarmWorker.swarmTitle;
          }
        }
        next.files[file] = entry;
        continue;
      }
      if (kind === "antigravity" && agySummaries === null) {
        // Antigravity SQLite 汇总临时读取失败：保留旧缓存条目，未缓存的不写入 summary: null，下次扫描重试
        if (hit) next.files[file] = { ...hit, summary: hit.summary ? { ...hit.summary } : null };
        continue;
      }
      if (kind === "antigravity" && !agyLabels) agyLabels = readModelLabels();
      let parsed: Parsed | null;
      try {
        parsed = kind === "antigravity" ? parseAntigravity(file, agySummary, agyLabels, agySwarmMeta) : parseFile(kind, file);
      } catch (error) {
        if (error instanceof ReadTransientError) {
          if (hit) next.files[file] = { ...hit, summary: hit.summary ? { ...hit.summary } : null };
          continue;
        }
        throw error;
      }
      next.files[file] = {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        summary: parsed ? stripFile(parsed) : null,
        ...(parsed?.spawnedChildren?.length ? { spawnedChildren: parsed.spawnedChildren } : {}),
      };
      changed = true;
    }
  }

  // 后处理：归并重复会话键（保留最新文件），统一补齐 Grok 父子链接、rootKey、depth、hasSwarm、subagentCount 与 subtreeUsage。
  const grokParentByChild = new Map<string, { parentKey: string; role?: string; description?: string }>();
  for (const entry of Object.values(next.files)) {
    if (entry.summary?.kind === "grok" && entry.spawnedChildren?.length) {
      for (const child of entry.spawnedChildren) {
        if (!grokParentByChild.has(child.id)) {
          grokParentByChild.set(child.id, { parentKey: entry.summary.key, role: child.role, description: child.description });
        }
      }
    }
  }

  // 先重置派生的后处理汇总字段，确保索引完全幂等
  for (const entry of Object.values(next.files)) {
    const s = entry.summary;
    if (!s) continue;
    delete s.subagentCount;
    delete s.subtreeUsage;
    delete s.rootKey;
    if (s.kind === "grok" && s.isSubagent) {
      const link = grokParentByChild.get(s.id);
      if (link) {
        s.parentKey = link.parentKey;
        if (link.role && !s.subagentRole) s.subagentRole = link.role;
        if (link.role && (!s.agentName || s.agentName === "subagent")) s.agentName = link.role;
      } else {
        delete s.parentKey;
      }
    }
  }

  // 同一个会话被拆到多个文件里（Codex 续过的会话）：留最近那份
  const byKey = new Map<string, SessionSummary>();
  for (const entry of Object.values(next.files)) {
    const summary = entry.summary;
    if (!summary) continue;
    const other = byKey.get(summary.key);
    if (!other || (summary.updatedAt ?? 0) > (other.updatedAt ?? 0)) byKey.set(summary.key, summary);
  }

  const resolveChain = (start: SessionSummary): { rootKey?: string; depth: number } => {
    if (!start.parentKey) return { depth: start.depth || 1 };
    let curKey = start.parentKey;
    const seen = new Set<string>([start.key]);
    let hops = 1;
    for (let i = 0; i < 8; i++) {
      if (seen.has(curKey)) break;
      seen.add(curKey);
      const parent = byKey.get(curKey);
      if (!parent || !parent.parentKey || seen.has(parent.parentKey)) break;
      curKey = parent.parentKey;
      hops += 1;
    }
    return { rootKey: curKey, depth: Math.max(start.depth || 0, hops) };
  };

  const descendantsByRoot = new Map<string, SessionSummary[]>();
  for (const s of byKey.values()) {
    if (!s.isSubagent) continue;
    const { rootKey, depth } = resolveChain(s);
    s.depth = depth;
    if (rootKey) {
      s.rootKey = rootKey;
      const list = descendantsByRoot.get(rootKey) ?? [];
      list.push(s);
      descendantsByRoot.set(rootKey, list);
      const root = byKey.get(rootKey);
      if (root?.swarmTitle && s.subagentKind === "swarm" && !s.swarmTitle) s.swarmTitle = root.swarmTitle;
    }
  }

  for (const [rootKey, children] of descendantsByRoot) {
    const root = byKey.get(rootKey);
    if (!root) continue;
    root.subagentCount = children.length;
    if (children.some((c) => c.subagentKind === "swarm")) root.hasSwarm = true;
    const merged = mergeSessionUsages([root.usage, ...children.map((c) => c.usage)]);
    if (merged) root.subtreeUsage = merged;
  }

  // 把最新会话键的后处理字段回写给同 key 的索引条目，保证 sessions-index.json 与 listSessions() 一致
  for (const [file, entry] of Object.entries(next.files)) {
    if (entry.summary) {
      const canonical = byKey.get(entry.summary.key);
      if (canonical && canonical !== entry.summary) {
        entry.summary = {
          ...entry.summary,
          ...(canonical.parentKey ? { parentKey: canonical.parentKey } : {}),
          ...(canonical.rootKey ? { rootKey: canonical.rootKey } : {}),
          ...(canonical.depth ? { depth: canonical.depth } : {}),
          ...(canonical.swarmTitle ? { swarmTitle: canonical.swarmTitle } : {}),
          ...(canonical.hasSwarm ? { hasSwarm: true } : {}),
          ...(canonical.subagentCount ? { subagentCount: canonical.subagentCount } : {}),
          ...(canonical.subtreeUsage ? { subtreeUsage: canonical.subtreeUsage } : {}),
        };
      }
    }
    if (!changed && JSON.stringify(entry) !== JSON.stringify(previous[file])) changed = true;
  }
  if (!changed && Object.keys(previous).some((file) => !(file in next.files))) changed = true;
  if (changed) {
    const file = indexFile();
    writeJson(file, next);
    try {
      const st = fs.statSync(file);
      cachedSessionIndex = { file, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, data: next };
    } catch {
      cachedSessionIndex = null;
    }
  }

  return [...byKey.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

function filesOf(kind: AgentKind, id: string) {
  const index = readSessionIndex();
  if (index?.version !== INDEX_VERSION) return [];
  return Object.entries(index.files ?? {})
    .filter(([, entry]) => entry.summary?.kind === kind && entry.summary.id === id)
    .sort((a, b) => (b[1].summary?.updatedAt ?? 0) - (a[1].summary?.updatedAt ?? 0))
    .map(([file]) => file);
}

function fileOf(kind: AgentKind, id: string) {
  return filesOf(kind, id)[0];
}

function isInside(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}

/** 这个文件确实属于这段会话时，给出删除它要带走的路径；对不上（索引过期）给空，不删。 */
function removalPaths(kind: AgentKind, id: string, file: string): string[] {
  const target = path.resolve(file);
  if (kind === "claude") {
    const root = path.resolve(path.join(cliDir("claude"), "projects"));
    if (!isInside(root, target) || path.basename(target) !== `${id}.jsonl`) return [];
    if (path.basename(path.dirname(target)) === "subagents") return [];
    const sidecar = path.resolve(path.dirname(target), id);
    return isInside(root, sidecar) ? [target, sidecar] : [target];
  }
  if (kind === "pi") {
    // pi 自己在 /resume 里删除时也只删这一个文件。文件名可能被改过，以第一行 header 里的会话 id 为准
    if (!isInside(path.resolve(piSessionsDir()), target)) return [];
    let firstLine = "";
    try { firstLine = readLines(target)[0] ?? ""; } catch { return []; }
    const header = parseLine(firstLine);
    return header?.type === "session" && header.id === id ? [target] : [];
  }
  if (kind === "deepseek") {
    const dir = path.dirname(target);
    return isInside(path.resolve(path.join(dshRoot(), "sessions")), dir) && path.basename(dir) === id ? [dir] : [];
  }
  return [];
}

/** DeepSeek 的子代理各占一个和主会话平级的目录，header 里写着 origin=subagent 和 parentSession；子代理还能再派子代理。 */
function deepseekSubagents(id: string) {
  const children = new Map<string, { id: string; file: string }[]>();
  for (const file of walk(path.join(dshRoot(), "sessions"), (candidate) => path.basename(candidate) === "session.v4.jsonl.zstd")) {
    let header: Record<string, any> | null = null;
    try { header = parseLine(zstdFrames(fs.readFileSync(file)).text.split("\n", 1)[0]); } catch { continue; }
    if (header?.origin !== "subagent" || !str(header.id) || !str(header.parentSession)) continue;
    children.set(header.parentSession, [...(children.get(header.parentSession) ?? []), { id: header.id, file }]);
  }
  const found: { id: string; file: string }[] = [];
  const seen = new Set([id]);
  const queue = [id];
  for (const parent of queue) {
    for (const child of children.get(parent) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      queue.push(child.id);
      found.push(child);
    }
  }
  return found;
}

/**
 * DeepSeek Harness 没有删除功能（只有归档），它记着会话 ID 的地方要自己清：
 * `storages/session_projcache/sessions/<id>.json` 是列表缓存，`storages/workspace.json` 里有工作区成员、置顶和归档。
 * Harness 开着时状态在它内存里，写回去会把 ID 带回来；找不到记录的 ID 它只是过滤掉不显示，所以这里失败不影响删除。
 */
function forgetDeepseekSessions(ids: string[]) {
  const storages = path.join(dshRoot(), "storages");
  try {
    for (const id of ids) fs.rmSync(path.join(storages, "session_projcache", "sessions", `${id}.json`), { force: true });
    const file = path.join(storages, "workspace.json");
    const workspace = readJson<Record<string, any> | null>(file, null);
    if (!workspace) return;
    let changed = false;
    const without = (owner: Record<string, any> | undefined, key: string) => {
      const list = owner?.[key];
      if (!owner || !Array.isArray(list) || !list.some((id) => ids.includes(id))) return;
      owner[key] = list.filter((id) => !ids.includes(id));
      changed = true;
    };
    without(workspace.global, "archivedSessionIds");
    without(workspace.global, "pinnedSessionIds");
    for (const row of Object.values(workspace.tables?.workspaces ?? {})) without(row as Record<string, any>, "sessionIds");
    if (changed) writeJson(file, workspace);
  } catch {
    // 会话本身已经删掉了
  }
}

/**
 * Claude Code、pi、DeepSeek Harness 没有能在后台调用的删除命令：直接删本机的会话记录，并同步移出索引和全文搜索缓存。
 * Claude 连同名附属目录（含 subagents/），DeepSeek 连整个会话目录和它派出的子代理；不允许单独删子代理。
 */
export function deleteLocalSessionFiles(kind: AgentKind, id: string) {
  if (!id || id.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(id)) return false;
  let files = filesOf(kind, id);
  if (!files.length) {
    listSessions();
    files = filesOf(kind, id);
  }
  const indexBefore = readJson<SessionIndex | null>(indexFile(), null);
  if (files.some((file) => indexBefore?.files?.[file]?.summary?.isSubagent)) return false;
  const targets = files.map((file) => ({ file, paths: removalPaths(kind, id, file) })).filter((target) => target.paths.length);
  if (!targets.length) return false;
  const ids = [id];
  if (kind === "deepseek") {
    for (const child of deepseekSubagents(id)) {
      const paths = removalPaths(kind, child.id, child.file);
      if (!paths.length) continue;
      targets.push({ file: child.file, paths });
      ids.push(child.id);
    }
  }
  for (const { file, paths } of targets) {
    for (const target of paths) fs.rmSync(target, { recursive: true, force: true });
    fs.rmSync(sessionTextFile(file), { force: true });
  }
  if (kind === "deepseek") forgetDeepseekSessions(ids);
  const index = readJson<SessionIndex | null>(indexFile(), null);
  if (index?.version === INDEX_VERSION) {
    const rootKey = `${kind}:${id}`;
    for (const { file } of targets) delete index.files[file];
    for (const [file, entry] of Object.entries(index.files)) {
      const s = entry.summary;
      if (s && (s.rootKey === rootKey || s.parentKey === rootKey)) {
        fs.rmSync(sessionTextFile(file), { force: true });
        delete index.files[file];
      }
    }
    writeJson(indexFile(), index);
  }
  return true;
}

/** 工具自己删掉了这段对话（Antigravity）：只把 TokenPulse 的索引和全文搜索缓存（含子代）清掉，不碰工具的文件。 */
export function forgetSession(kind: AgentKind, id: string) {
  const rootKey = `${kind}:${id}`;
  const index = readJson<SessionIndex | null>(indexFile(), null);
  const files = new Set<string>(filesOf(kind, id));
  if (index?.version === INDEX_VERSION) {
    for (const [file, entry] of Object.entries(index.files)) {
      const s = entry.summary;
      if (s && (s.rootKey === rootKey || s.parentKey === rootKey)) files.add(file);
    }
  }
  for (const file of files) fs.rmSync(sessionTextFile(file), { force: true });
  if (index?.version === INDEX_VERSION && files.size) {
    for (const file of files) delete index.files[file];
    writeJson(indexFile(), index);
  }
}

/** 详情：只读这一个会话文件，并合入索引中的父子层级与子树用量。索引里没有（新会话）就先刷新一遍列表。 */
export function getSession(kind: unknown, id: unknown): SessionDetail | null {
  if ((kind !== "claude" && kind !== "codex" && kind !== "grok" && kind !== "deepseek" && kind !== "pi" && kind !== "antigravity") || typeof id !== "string" || !id || id.length > 200) return null;
  let file = fileOf(kind, id);
  if (!file || !fs.existsSync(file)) {
    listSessions();
    file = fileOf(kind, id);
  }
  if (!file) return null;
  let parsed: Parsed | null;
  try {
    parsed = parseFile(kind, file);
  } catch (error) {
    if (error instanceof ReadTransientError) return null;
    throw error;
  }
  if (!parsed) return null;
  const { file: _file, spawnedChildren: _spawned, ...detail } = parsed;
  const index = readJson<SessionIndex | null>(indexFile(), null);
  const indexed = index?.version === INDEX_VERSION ? index.files?.[file]?.summary : null;
  if (indexed) {
    if (!detail.parentKey && indexed.parentKey) detail.parentKey = indexed.parentKey;
    if (!detail.rootKey && indexed.rootKey) detail.rootKey = indexed.rootKey;
    if (indexed.depth && (!detail.depth || indexed.depth > detail.depth)) detail.depth = indexed.depth;
    if (!detail.swarmTitle && indexed.swarmTitle) detail.swarmTitle = indexed.swarmTitle;
    if (indexed.hasSwarm) detail.hasSwarm = true;
    if (indexed.subagentCount) detail.subagentCount = indexed.subagentCount;
    if (indexed.subagentRole && !detail.subagentRole) detail.subagentRole = indexed.subagentRole;
    if (indexed.agentName && (!detail.agentName || detail.agentName === "subagent")) detail.agentName = indexed.agentName;
    if (indexed.subagentKind && !detail.subagentKind) detail.subagentKind = indexed.subagentKind;
    if (indexed.subagentCount && indexed.subagentCount > 0) {
      const childUsages: (SessionUsage | undefined)[] = [];
      const seenKeys = new Set<string>();
      for (const entry of Object.values(index?.files ?? {})) {
        const s = entry.summary;
        if (!s || !s.isSubagent || s.rootKey !== detail.key || seenKeys.has(s.key)) continue;
        seenKeys.add(s.key);
        childUsages.push(s.usage);
      }
      const merged = mergeSessionUsages([detail.usage, ...childUsages]);
      if (merged) detail.subtreeUsage = merged;
      else if (indexed.subtreeUsage) detail.subtreeUsage = indexed.subtreeUsage;
    } else if (indexed.subtreeUsage) {
      detail.subtreeUsage = indexed.subtreeUsage;
    }
  }
  const truncated = Math.max(0, detail.messages.length - MAX_MESSAGES);
  return { ...detail, messages: truncated ? detail.messages.slice(-MAX_MESSAGES) : detail.messages, truncated };
}

export function sessionCommand(kind: AgentKind, id: string) {
  return commandOf(kind, id);
}
