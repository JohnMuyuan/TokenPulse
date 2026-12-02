/**
 * 本地路由的协议转换。
 *
 * 客户端协议和供应商协议相同时不经过这里，原样流式转发。
 * 不同时，先收成同一种对话（文本 + 函数调用），再写成上游的请求，响应再写回客户端的协议。
 */
import { randomUUID } from "crypto";
import type { Upstream } from "./agent-types";

type ToolDef = { name: string; description: string; schema: unknown };
type ToolCall = { id: string; name: string; args: string };
type ImagePart =
  | { kind: "base64"; mediaType: string; data: string; detail?: string }
  | { kind: "url"; url: string; detail?: string };
type Turn = { role: "user" | "assistant" | "tool"; text: string; images?: ImagePart[]; calls?: ToolCall[]; callId?: string };
type Norm = { system: string; turns: Turn[]; tools: ToolDef[]; stream: boolean; maxTokens: number };

export type Delta =
  | { kind: "text"; text: string }
  /** index：OpenAI Chat / Responses 流式工具调用的序号；itemId：Responses 的 item.id（参数分片带 item_id 而非 call_id）。 */
  | { kind: "tool-start"; id: string; name: string; index?: number; itemId?: string }
  | { kind: "tool-args"; id: string; args: string; index?: number }
  | { kind: "stop"; reason: string }
  | { kind: "usage"; input: number; output: number };

type Obj = Record<string, unknown>;

const asObj = (value: unknown): Obj => (value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : {});
const asArr = (value: unknown) => (Array.isArray(value) ? value : []);
const textOf = (value: unknown) => (typeof value === "string" ? value : "");

function textBlocks(value: unknown) {
  if (typeof value === "string") return value;
  return asArr(value)
    .map((block) => {
      const item = asObj(block);
      return textOf(item.text) || textOf(item.content);
    })
    .filter(Boolean)
    .join("");
}

function parseImageUrl(rawUrl: string, detail?: string): ImagePart | null {
  const url = rawUrl.trim();
  if (!url) return null;
  const match = url.match(/^data:([^;,]+);base64,(.+)$/is);
  if (match) {
    const mediaType = match[1].trim().toLowerCase() || "image/png";
    const data = match[2].replace(/\s+/g, "");
    if (!data) return null;
    return { kind: "base64", mediaType, data, ...(detail ? { detail } : {}) };
  }
  return { kind: "url", url, ...(detail ? { detail } : {}) };
}

function toImageUrl(image: ImagePart): string {
  return image.kind === "base64" ? `data:${image.mediaType};base64,${image.data}` : image.url;
}

function toAnthropicImage(image: ImagePart): Obj {
  return image.kind === "base64"
    ? { type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } }
    : { type: "image", source: { type: "url", url: image.url } };
}

function toChatImage(image: ImagePart): Obj {
  return { type: "image_url", image_url: { url: toImageUrl(image), ...(image.detail ? { detail: image.detail } : {}) } };
}

function toResponsesImage(image: ImagePart): Obj {
  return { type: "input_image", image_url: toImageUrl(image), ...(image.detail ? { detail: image.detail } : {}) };
}

function extractImages(value: unknown): ImagePart[] {
  const out: ImagePart[] = [];
  for (const block of asArr(value)) {
    const part = asObj(block);
    if (part.type === "image_url") {
      const raw = typeof part.image_url === "string" ? part.image_url : textOf(asObj(part.image_url).url);
      const detail = typeof part.image_url === "object" ? textOf(asObj(part.image_url).detail) : "";
      const parsed = parseImageUrl(raw, detail || undefined);
      if (parsed) out.push(parsed);
    } else if (part.type === "input_image") {
      const parsed = parseImageUrl(textOf(part.image_url), textOf(part.detail) || undefined);
      if (parsed) out.push(parsed);
    } else if (part.type === "image") {
      const source = asObj(part.source);
      if (source.type === "base64" && typeof source.data === "string" && source.data) {
        out.push({ kind: "base64", mediaType: textOf(source.media_type) || "image/png", data: source.data });
      } else if (source.type === "url" && typeof source.url === "string" && source.url) {
        out.push({ kind: "url", url: source.url });
      }
    }
  }
  return out;
}

function normFrom(client: Upstream, raw: unknown): Norm {
  const body = asObj(raw);
  const norm: Norm = { system: "", turns: [], tools: [], stream: body.stream === true, maxTokens: 8192 };
  const max = Number(body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens);
  if (Number.isFinite(max) && max > 0) norm.maxTokens = max;

  if (client === "anthropic") {
    norm.system = textBlocks(body.system);
    for (const message of asArr(body.messages)) {
      const item = asObj(message);
      const role = item.role === "assistant" ? "assistant" : "user";
      const calls: ToolCall[] = [];
      const texts: string[] = [];
      const images: ImagePart[] = [];
      const tools: Turn[] = [];
      if (typeof item.content === "string") texts.push(item.content);
      for (const block of asArr(item.content)) {
        const part = asObj(block);
        if (part.type === "text") texts.push(textOf(part.text));
        else if (part.type === "image") images.push(...extractImages([part]));
        else if (part.type === "tool_use") calls.push({ id: textOf(part.id) || "tool", name: textOf(part.name), args: JSON.stringify(part.input ?? {}) });
        else if (part.type === "tool_result") {
          const toolImages = extractImages(part.content);
          tools.push({ role: "tool", text: textBlocks(part.content), ...(toolImages.length ? { images: toolImages } : {}), callId: textOf(part.tool_use_id) });
        }
      }
      // 工具结果必须紧跟在上一条 assistant 消息（带 tool_calls）后面：OpenAI 系接口发现中间夹了别的消息会直接 400。
      // Claude Code 常在同一条 user 消息里 tool_result 之外再带一段文本（system-reminder 之类），文本只能排在结果之后。
      norm.turns.push(...tools);
      if (texts.join("").trim() || images.length || calls.length) norm.turns.push({ role, text: texts.join(""), ...(images.length ? { images } : {}), calls });
    }
    norm.tools = asArr(body.tools).map((tool) => {
      const item = asObj(tool);
      return { name: textOf(item.name), description: textOf(item.description), schema: item.input_schema ?? { type: "object", properties: {} } };
    });
    return norm;
  }

  if (client === "openai-chat") {
    for (const message of asArr(body.messages)) {
      const item = asObj(message);
      // system / developer 都是给模型的指令：多条要合在一起，不能让后一条把前一条覆盖掉
      if (item.role === "system" || item.role === "developer") {
        norm.system = [norm.system, textBlocks(item.content)].filter(Boolean).join("\n\n");
        continue;
      }
      const calls = asArr(item.tool_calls).map((call) => {
        const row = asObj(call);
        const fn = asObj(row.function);
        return { id: textOf(row.id) || "tool", name: textOf(fn.name), args: textOf(fn.arguments) || "{}" };
      });
      const role = item.role === "assistant" ? "assistant" : item.role === "tool" ? "tool" : "user";
      const images = extractImages(item.content);
      norm.turns.push({ role, text: textBlocks(item.content), ...(images.length ? { images } : {}), calls, callId: textOf(item.tool_call_id) });
    }
    norm.tools = asArr(body.tools).map((tool) => {
      const fn = asObj(asObj(tool).function);
      return { name: textOf(fn.name), description: textOf(fn.description), schema: fn.parameters ?? { type: "object", properties: {} } };
    });
    return norm;
  }

  if (client === "openai-responses") {
    norm.system = textOf(body.instructions);
    const input = body.input;
    if (typeof input === "string") norm.turns.push({ role: "user", text: input });
    for (const item of asArr(input)) {
      const row = asObj(item);
      if (row.type === "function_call") {
        const call: ToolCall = { id: textOf(row.call_id) || "tool", name: textOf(row.name), args: textOf(row.arguments) || "{}" };
        const prev = norm.turns[norm.turns.length - 1];
        // Responses API 把同一轮的并行工具调用拆成多条独立 function_call：合进同一条 assistant 消息，避免转 Chat / Anthropic 后报 400
        if (prev && prev.role === "assistant") (prev.calls ??= []).push(call);
        else norm.turns.push({ role: "assistant", text: "", calls: [call] });
      } else if (row.type === "function_call_output") {
        const toolImages = extractImages(row.output);
        norm.turns.push({ role: "tool", text: textBlocks(row.output), ...(toolImages.length ? { images: toolImages } : {}), callId: textOf(row.call_id) });
      } else if (row.role === "system" || row.role === "developer") {
        norm.system = [norm.system, textBlocks(row.content) || textOf(row.text)].filter(Boolean).join("\n\n");
      } else if (row.role === "user" || row.role === "assistant" || row.type === "message") {
        // 忽略 reasoning / item_reference 等无 role 的非消息项，避免凭空插入空 user 消息
        const role = row.role === "assistant" ? "assistant" : "user";
        const text = textBlocks(row.content) || textOf(row.text);
        const images = role === "user" ? extractImages(row.content) : [];
        if (role === "assistant" && norm.turns[norm.turns.length - 1]?.role === "assistant") {
          const prev = norm.turns[norm.turns.length - 1];
          if (text) prev.text = prev.text ? `${prev.text}\n\n${text}` : text;
        } else {
          norm.turns.push({ role, text, ...(images.length ? { images } : {}) });
        }
      }
    }
    norm.tools = asArr(body.tools)
      .map((tool) => asObj(tool))
      .filter((tool) => tool.type === "function" || tool.name)
      .map((tool) => ({ name: textOf(tool.name), description: textOf(tool.description), schema: tool.parameters ?? { type: "object", properties: {} } }));
    return norm;
  }

  return norm;
}

function anthropicBody(norm: Norm, model: string) {
  const messages: Obj[] = [];
  const pushMsg = (role: "user" | "assistant", blocks: Obj[]) => {
    if (!blocks.length) return;
    const prev = messages[messages.length - 1];
    // Anthropic 要求并行 tool_result 放在同一条 user 消息里，且不允许相邻同角色消息
    if (prev && prev.role === role && Array.isArray(prev.content)) {
      (prev.content as Obj[]).push(...blocks);
      return;
    }
    messages.push({ role, content: blocks });
  };
  for (const turn of norm.turns) {
    if (turn.role === "tool") {
      const resultContent: unknown = turn.images?.length
        ? [...(turn.text ? [{ type: "text", text: turn.text }] : []), ...turn.images.map(toAnthropicImage)]
        : turn.text;
      pushMsg("user", [{ type: "tool_result", tool_use_id: turn.callId || "tool", content: resultContent }]);
      continue;
    }
    const content: Obj[] = [];
    if (turn.text) content.push({ type: "text", text: turn.text });
    for (const img of turn.images ?? []) content.push(toAnthropicImage(img));
    for (const call of turn.calls ?? []) {
      let input: unknown = {};
      try { input = JSON.parse(call.args || "{}"); } catch { input = { raw: call.args }; }
      content.push({ type: "tool_use", id: call.id, name: call.name, input });
    }
    pushMsg(turn.role === "assistant" ? "assistant" : "user", content);
  }
  if (!messages.length) messages.push({ role: "user", content: [{ type: "text", text: " " }] });
  const body: Obj = { model, max_tokens: norm.maxTokens, messages, stream: norm.stream };
  if (norm.system) body.system = norm.system;
  if (norm.tools.length) body.tools = norm.tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.schema }));
  return body;
}

function chatBody(norm: Norm, model: string) {
  const messages: Obj[] = [];
  if (norm.system) messages.push({ role: "system", content: norm.system });
  // 严格兼容的 Chat Completions 接口不允许 role=tool 携带 image_url，也不允许在连续 tool 消息之间插入 user 消息：
  // 暂存工具返回的图片，等连续 tool 段结束后紧接在下一条 user 消息里附上。
  let pendingToolImages: ImagePart[] = [];
  const flushToolImages = () => {
    if (!pendingToolImages.length) return;
    messages.push({ role: "user", content: [{ type: "text", text: "Tool output image(s):" }, ...pendingToolImages.map(toChatImage)] });
    pendingToolImages = [];
  };
  for (const turn of norm.turns) {
    if (turn.role === "tool") {
      if (turn.images?.length) pendingToolImages.push(...turn.images);
      messages.push({ role: "tool", tool_call_id: turn.callId || "tool", content: turn.text || (turn.images?.length ? "[image]" : "") });
      continue;
    }
    if (pendingToolImages.length && turn.role === "user") {
      const mergedImages = [...pendingToolImages, ...(turn.images ?? [])];
      pendingToolImages = [];
      const parts: Obj[] = [];
      if (turn.text) parts.push({ type: "text", text: turn.text });
      for (const img of mergedImages) parts.push(toChatImage(img));
      messages.push({ role: "user", content: parts });
      continue;
    }
    flushToolImages();
    const content: unknown = turn.role === "user" && turn.images?.length
      ? [...(turn.text ? [{ type: "text", text: turn.text }] : []), ...turn.images.map(toChatImage)]
      : turn.text || "";
    const message: Obj = { role: turn.role, content };
    if (turn.calls?.length) {
      message.tool_calls = turn.calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.args || "{}" } }));
    }
    messages.push(message);
  }
  flushToolImages();
  const body: Obj = { model, messages, stream: norm.stream };
  if (norm.tools.length) body.tools = norm.tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.schema } }));
  return body;
}

function responsesBody(norm: Norm, model: string) {
  const input: Obj[] = [];
  for (const turn of norm.turns) {
    if (turn.role === "tool") {
      const output: unknown = turn.images?.length
        ? [...(turn.text ? [{ type: "input_text", text: turn.text }] : []), ...turn.images.map(toResponsesImage)]
        : turn.text;
      input.push({ type: "function_call_output", call_id: turn.callId || "tool", output });
    } else if (turn.calls?.length) {
      if (turn.text) input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: turn.text }] });
      for (const call of turn.calls) input.push({ type: "function_call", call_id: call.id, name: call.name, arguments: call.args || "{}" });
    } else {
      const assistant = turn.role === "assistant";
      const content: Obj[] = [];
      if (turn.text || assistant || !turn.images?.length) content.push({ type: assistant ? "output_text" : "input_text", text: turn.text });
      if (!assistant) for (const img of turn.images ?? []) content.push(toResponsesImage(img));
      input.push({ type: "message", role: assistant ? "assistant" : "user", content });
    }
  }
  const body: Obj = { model, input, stream: norm.stream, max_output_tokens: norm.maxTokens };
  if (norm.system) body.instructions = norm.system;
  if (norm.tools.length) body.tools = norm.tools.map((tool) => ({ type: "function", name: tool.name, description: tool.description, parameters: tool.schema }));
  return body;
}

/** 把客户端请求写成上游的 JSON，并给出要拼到供应商地址后面的路径。 */
export function convertRequest(client: Upstream, upstream: Upstream, raw: string, model: string): { path: string; json: Obj } {
  const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown;
  const norm = normFrom(client, parsed);
  if (upstream === "anthropic") return { path: "/v1/messages", json: anthropicBody(norm, model) };
  const json = upstream === "openai-chat" ? chatBody(norm, model) : responsesBody(norm, model);
  const tier = asObj(parsed).service_tier;
  // OpenAI 两种协议共用服务档位；转换不能把用户选的 Fast/Ultrafast 静默降回默认档。
  if (client !== "anthropic" && typeof tier === "string" && tier) json.service_tier = tier;
  return { path: upstream === "openai-chat" ? "/v1/chat/completions" : "/v1/responses", json };
}

function stopOf(value: string) {
  if (value === "tool_calls" || value === "tool_use") return "tool_use";
  if (value === "length" || value === "max_tokens") return "max_tokens";
  return "end_turn";
}

/** 原始错误只回给发起请求的客户端，代理日志使用固定错误摘要。 */
export class UpstreamResponseError extends Error {}

function responseError(payload: unknown, event = ""): string | null {
  const body = asObj(payload), response = asObj(body.response);
  const type = textOf(body.type) || event;
  if (!body.error && !response.error && type !== "error" && type !== "response.failed" && body.status !== "failed") return null;
  const error = body.error || response.error;
  return textOf(asObj(error).message) || textOf(body.message) || textOf(error) || "上游响应失败";
}

/** 透明转发旁路检查已有的首尾采样；只解析完整 JSON/SSE 帧，避免把正文里的错误字样误认为失败。 */
export function hasResponseError(text: string): boolean {
  try { return responseError(JSON.parse(text)) !== null; } catch { /* SSE 或截断的采样 */ }
  const buffer = new SseBuffer();
  for (const frame of [...buffer.push(text), ...buffer.flush()]) {
    try { if (responseError(JSON.parse(frame.data), frame.event)) return true; } catch { /* 跳过不完整帧 */ }
  }
  return false;
}

/** 从上游的一条 JSON 里取出增量。非流式的整段响应也走这里。 */
export function deltasOf(upstream: Upstream, event: string, payload: unknown): Delta[] {
  const body = asObj(payload);
  const type = textOf(body.type) || event;
  const error = responseError(body, event);
  if (error) throw new UpstreamResponseError(error);
  const out: Delta[] = [];
  if (upstream === "openai-chat") {
    const choice = asObj(asArr(body.choices)[0]);
    const message = asObj(choice.delta ?? choice.message);
    if (typeof message.content === "string" && message.content) out.push({ kind: "text", text: message.content });
    asArr(message.tool_calls).forEach((call, position) => {
      const row = asObj(call);
      const fn = asObj(row.function);
      // index 是数字（textOf 只认字符串，以前没 id 的调用全都成了 call_0）；整段响应里没有 index 时按数组位置
      const index = typeof row.index === "number" && Number.isInteger(row.index) ? row.index : position;
      const own = textOf(row.id);
      if (fn.name) out.push({ kind: "tool-start", id: own || `call_${index}`, name: textOf(fn.name), index });
      // 参数分片多半只带 index：id 留空，由 Emitter 按 index 找回这次调用
      if (typeof fn.arguments === "string" && fn.arguments) out.push({ kind: "tool-args", id: own, args: fn.arguments, index });
    });
    if (typeof choice.finish_reason === "string") out.push({ kind: "stop", reason: stopOf(choice.finish_reason) });
    const usage = asObj(body.usage);
    if (Object.keys(usage).length) out.push({ kind: "usage", input: Number(usage.prompt_tokens) || 0, output: Number(usage.completion_tokens) || 0 });
    return out;
  }
  if (upstream === "openai-responses") {
    if (type === "response.output_text.delta") out.push({ kind: "text", text: textOf(body.delta) });
    const item = asObj(body.item);
    const outIdx = typeof body.output_index === "number" && Number.isInteger(body.output_index) ? body.output_index : undefined;
    if (type === "response.output_item.added" && item.type === "function_call") {
      const itemId = textOf(item.id);
      out.push({ kind: "tool-start", id: textOf(item.call_id) || itemId || "tool", name: textOf(item.name), ...(outIdx != null ? { index: outIdx } : {}), ...(itemId ? { itemId } : {}) });
    }
    if (type === "response.function_call_arguments.delta") {
      out.push({ kind: "tool-args", id: textOf(body.item_id) || textOf(item.call_id) || "", args: textOf(body.delta), ...(outIdx != null ? { index: outIdx } : {}) });
    }
    if (Array.isArray(body.output)) {
      for (const part of asArr(body.output)) {
        const row = asObj(part);
        if (row.type === "function_call") out.push({ kind: "tool-start", id: textOf(row.call_id) || "tool", name: textOf(row.name) }, { kind: "tool-args", id: textOf(row.call_id) || "tool", args: textOf(row.arguments) });
        else {
          const text = textBlocks(row.content);
          if (text) out.push({ kind: "text", text });
        }
      }
      out.push({ kind: "stop", reason: body.status === "incomplete" ? "max_tokens" : "end_turn" });
      const usage = asObj(body.usage);
      if (Object.keys(usage).length) out.push({ kind: "usage", input: Number(usage.input_tokens) || 0, output: Number(usage.output_tokens) || 0 });
      return out;
    }
    if (type === "response.completed" || type === "response.incomplete") {
      const resp = asObj(body.response);
      const usage = asObj(resp.usage);
      const incomplete = type === "response.incomplete" || resp.status === "incomplete";
      out.push({ kind: "stop", reason: incomplete ? "max_tokens" : "end_turn" });
      if (Object.keys(usage).length) out.push({ kind: "usage", input: Number(usage.input_tokens) || 0, output: Number(usage.output_tokens) || 0 });
    }
    return out.filter((delta) => delta.kind !== "text" || delta.text);
  }
  if (type === "message_start") {
    const usage = asObj(asObj(body.message).usage);
    if (Object.keys(usage).length) out.push({ kind: "usage", input: Number(usage.input_tokens) || 0, output: Number(usage.output_tokens) || 0 });
  } else if (type === "content_block_start" && asObj(body.content_block).type === "tool_use") {
    const block = asObj(body.content_block);
    out.push({ kind: "tool-start", id: textOf(block.id) || "tool", name: textOf(block.name) });
  } else if (type === "content_block_delta") {
    const delta = asObj(body.delta);
    if (delta.type === "text_delta") out.push({ kind: "text", text: textOf(delta.text) });
    if (delta.type === "input_json_delta") out.push({ kind: "tool-args", id: "", args: textOf(delta.partial_json) });
  } else if (type === "message_delta") {
    out.push({ kind: "stop", reason: stopOf(textOf(asObj(body.delta).stop_reason) || "end_turn") });
    const usage = asObj(body.usage);
    if (Object.keys(usage).length) out.push({ kind: "usage", input: Number(usage.input_tokens) || 0, output: Number(usage.output_tokens) || 0 });
  } else if (type === "message" || Array.isArray(body.content)) {
    for (const block of asArr(body.content)) {
      const row = asObj(block);
      if (row.type === "text") out.push({ kind: "text", text: textOf(row.text) });
      if (row.type === "tool_use") out.push({ kind: "tool-start", id: textOf(row.id) || "tool", name: textOf(row.name) }, { kind: "tool-args", id: textOf(row.id) || "tool", args: JSON.stringify(row.input ?? {}) });
    }
    if (body.stop_reason) out.push({ kind: "stop", reason: stopOf(textOf(body.stop_reason)) });
    const usage = asObj(body.usage);
    if (Object.keys(usage).length) out.push({ kind: "usage", input: Number(usage.input_tokens) || 0, output: Number(usage.output_tokens) || 0 });
  }
  return out;
}

class Emitter {
  private started = false;
  private index = -1;
  private open: "text" | "tool" | null = null;
  private text = "";
  private calls: { id: string; itemId: string; name: string; args: string }[] = [];
  readonly responseId: string;
  private readonly textId = "msg_" + randomUUID().replace(/-/g, "");
  private readonly responseOrder: ("text" | number)[] = [];
  private sequence = 0;
  private usage = { input: 0, output: 0 };
  private stop = "end_turn";
  private currentId = "";
  private activeCallIndex = 0;
  /** OpenAI Chat / Responses 流式工具调用的 index → 这次调用的 id。 */
  private byIndex = new Map<number, string>();
  /** Responses 流式的 item.id → call_id（参数分片带的是 item_id）。 */
  private byItemId = new Map<string, string>();

  constructor(private readonly client: Upstream, private readonly model: string) {
    const prefix = client === "anthropic" ? "msg" : client === "openai-chat" ? "chatcmpl" : "resp";
    this.responseId = prefix + "_" + randomUUID().replace(/-/g, "");
  }

  push(delta: Delta): string {
    if (delta.kind === "usage") {
      // Anthropic 的 input_tokens 在 message_start，output_tokens 在 message_delta：分别合入，避免被 0 盖掉
      if (delta.input > 0) this.usage.input = delta.input;
      if (delta.output > 0) this.usage.output = delta.output;
      return "";
    }
    if (delta.kind === "stop") {
      this.stop = delta.reason;
      return "";
    }
    if (delta.kind === "text") this.text += delta.text;
    if (delta.kind === "tool-start") {
      this.currentId = delta.id || `tool_${this.calls.length}`;
      // 上游给的 id 重复了（或都没给）：后来的换个不重名的，否则客户端下一轮带回的 tool_result 对不上
      if (this.calls.some((call) => call.id === this.currentId)) this.currentId = `${this.currentId}_${this.calls.length}`;
      this.calls.push({ id: this.currentId, itemId: "fc_" + randomUUID().replace(/-/g, ""), name: delta.name, args: "" });
      this.activeCallIndex = this.calls.length - 1;
      if (delta.index != null) this.byIndex.set(delta.index, this.currentId);
      if (delta.itemId) this.byItemId.set(delta.itemId, this.currentId);
    }
    if (delta.kind === "tool-args") {
      const id =
        (delta.index != null ? this.byIndex.get(delta.index) : undefined) ||
        (delta.id ? this.byItemId.get(delta.id) : undefined) ||
        delta.id ||
        this.currentId;
      let callIndex = -1;
      for (let k = this.calls.length - 1; k >= 0; k--) {
        if (this.calls[k].id === id) { callIndex = k; break; }
      }
      if (callIndex < 0) callIndex = this.calls.length - 1;
      if (callIndex >= 0) {
        this.activeCallIndex = callIndex;
        this.calls[callIndex].args += delta.args;
      }
    }
    if (this.client === "anthropic") return this.anthropic(delta);
    if (this.client === "openai-responses") return this.responses(delta);
    return this.chat(delta);
  }

  end(): string {
    if (this.client === "anthropic") return this.anthropicEnd();
    if (this.client === "openai-responses") return this.responsesEnd();
    return this.chatEnd();
  }

  fail(message: string) {
    if (this.client === "openai-responses") return this.responseEvent("error", { code: "server_error", message, param: null });
    const error = clientError(this.client, message);
    return this.client === "anthropic" ? this.sse("error", error) : `data: ${JSON.stringify(error)}\n\n`;
  }

  readUsage() {
    return { input: this.usage.input, output: this.usage.output };
  }

  json(): Obj {
    if (this.client === "anthropic") {
      const content: Obj[] = [];
      if (this.text) content.push({ type: "text", text: this.text });
      for (const call of this.calls) {
        let input: unknown = {};
        try { input = JSON.parse(call.args || "{}"); } catch { input = {}; }
        content.push({ type: "tool_use", id: call.id, name: call.name, input });
      }
      return { id: this.responseId, type: "message", role: "assistant", model: this.model, stop_reason: this.stop === "max_tokens" ? "max_tokens" : this.calls.length ? "tool_use" : this.stop, content, usage: { input_tokens: this.usage.input, output_tokens: this.usage.output } };
    }
    if (this.client === "openai-chat") {
      const message: Obj = { role: "assistant", content: this.text || null };
      if (this.calls.length) message.tool_calls = this.calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.args || "{}" } }));
      return { id: this.responseId, object: "chat.completion", model: this.model, choices: [{ index: 0, message, finish_reason: this.stop === "max_tokens" ? "length" : this.calls.length ? "tool_calls" : "stop" }], usage: { prompt_tokens: this.usage.input, completion_tokens: this.usage.output, total_tokens: this.usage.input + this.usage.output } };
    }
    if (this.client === "openai-responses") {
      const status = this.stop === "max_tokens" ? "incomplete" : "completed";
      const output = this.responseOrder.map((entry): Obj => {
        if (entry === "text") return { id: this.textId, type: "message", role: "assistant", status, content: [{ type: "output_text", text: this.text, annotations: [] }] };
        const call = this.calls[entry];
        return { id: call.itemId, type: "function_call", status, call_id: call.id, name: call.name, arguments: call.args || "{}" };
      });
      return { id: this.responseId, object: "response", model: this.model, status, incomplete_details: status === "incomplete" ? { reason: "max_output_tokens" } : null, output, usage: { input_tokens: this.usage.input, output_tokens: this.usage.output, total_tokens: this.usage.input + this.usage.output } };
    }
    const parts: Obj[] = [];
    if (this.text) parts.push({ text: this.text });
    for (const call of this.calls) {
      let args: unknown = {};
      try { args = JSON.parse(call.args || "{}"); } catch { args = {}; }
      parts.push({ functionCall: { name: call.name, args } });
    }
    return { candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: this.usage.input, candidatesTokenCount: this.usage.output } };
  }

  private sse(event: string, data: unknown) {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  private anthropic(delta: Delta) {
    // Chat/Responses 可交错输出多个工具参数；汇齐后按 Anthropic 的顺序块发送，避免关闭后继续写或串参。
    if (delta.kind === "tool-start" || delta.kind === "tool-args") return "";
    let out = "";
    if (!this.started) {
      this.started = true;
      out += this.sse("message_start", { type: "message_start", message: { id: this.responseId, type: "message", role: "assistant", model: this.model, content: [], stop_reason: null, usage: { input_tokens: this.usage.input, output_tokens: 0 } } });
    }
    if (delta.kind === "text") {
      if (this.open !== "text") {
        if (this.open) out += this.sse("content_block_stop", { type: "content_block_stop", index: this.index });
        this.index += 1;
        this.open = "text";
        out += this.sse("content_block_start", { type: "content_block_start", index: this.index, content_block: { type: "text", text: "" } });
      }
      out += this.sse("content_block_delta", { type: "content_block_delta", index: this.index, delta: { type: "text_delta", text: delta.text } });
    }
    return out;
  }

  private anthropicEnd() {
    if (!this.started) this.started = true;
    let out = this.open ? this.sse("content_block_stop", { type: "content_block_stop", index: Math.max(this.index, 0) }) : "";
    if (!this.open && this.index < 0) {
      out += this.sse("message_start", { type: "message_start", message: { id: this.responseId, type: "message", role: "assistant", model: this.model, content: [], usage: { input_tokens: this.usage.input, output_tokens: 0 } } });
    }
    for (const call of this.calls) {
      this.index += 1;
      out += this.sse("content_block_start", { type: "content_block_start", index: this.index, content_block: { type: "tool_use", id: call.id, name: call.name, input: {} } });
      out += this.sse("content_block_delta", { type: "content_block_delta", index: this.index, delta: { type: "input_json_delta", partial_json: call.args || "{}" } });
      out += this.sse("content_block_stop", { type: "content_block_stop", index: this.index });
    }
    out += this.sse("message_delta", { type: "message_delta", delta: { stop_reason: this.stop === "max_tokens" ? "max_tokens" : this.calls.length ? "tool_use" : this.stop }, usage: { output_tokens: this.usage.output } });
    out += this.sse("message_stop", { type: "message_stop" });
    return out;
  }

  private chat(delta: Delta) {
    if (delta.kind === "text") return `data: ${JSON.stringify({ id: this.responseId, object: "chat.completion.chunk", model: this.model, choices: [{ index: 0, delta: { content: delta.text }, finish_reason: null }] })}\n\n`;
    if (delta.kind === "tool-start") return `data: ${JSON.stringify({ id: this.responseId, object: "chat.completion.chunk", model: this.model, choices: [{ index: 0, delta: { tool_calls: [{ index: this.activeCallIndex, id: this.currentId, type: "function", function: { name: delta.name, arguments: "" } }] }, finish_reason: null }] })}\n\n`;
    if (delta.kind === "tool-args") return `data: ${JSON.stringify({ id: this.responseId, object: "chat.completion.chunk", model: this.model, choices: [{ index: 0, delta: { tool_calls: [{ index: this.activeCallIndex, function: { arguments: delta.args } }] }, finish_reason: null }] })}\n\n`;
    return "";
  }

  private chatEnd() {
    return `data: ${JSON.stringify({ id: this.responseId, object: "chat.completion.chunk", model: this.model, choices: [{ index: 0, delta: {}, finish_reason: this.stop === "max_tokens" ? "length" : this.calls.length ? "tool_calls" : "stop" }], usage: { prompt_tokens: this.usage.input, completion_tokens: this.usage.output } })}\n\ndata: [DONE]\n\n`;
  }

  private responseEvent(type: string, fields: Obj) {
    return this.sse(type, { type, sequence_number: this.sequence++, ...fields });
  }

  private responses(delta: Delta) {
    let out = "";
    if (!this.started) {
      this.started = true;
      out += this.responseEvent("response.created", { response: { ...this.json(), status: "in_progress", incomplete_details: null, output: [], usage: null } });
    }
    if (delta.kind === "text") {
      let index = this.responseOrder.indexOf("text");
      if (index < 0) {
        index = this.responseOrder.length;
        this.responseOrder.push("text");
        out += this.responseEvent("response.output_item.added", { output_index: index, item: { id: this.textId, type: "message", role: "assistant", status: "in_progress", content: [] } });
        out += this.responseEvent("response.content_part.added", { item_id: this.textId, output_index: index, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
      }
      out += this.responseEvent("response.output_text.delta", { item_id: this.textId, output_index: index, content_index: 0, delta: delta.text });
    }
    if (delta.kind === "tool-start") {
      const call = this.calls[this.activeCallIndex];
      const index = this.responseOrder.length;
      this.responseOrder.push(this.activeCallIndex);
      out += this.responseEvent("response.output_item.added", { output_index: index, item: { id: call.itemId, type: "function_call", status: "in_progress", call_id: call.id, name: call.name, arguments: "" } });
    }
    if (delta.kind === "tool-args") {
      const call = this.calls[this.activeCallIndex];
      if (call) out += this.responseEvent("response.function_call_arguments.delta", { item_id: call.itemId, output_index: this.responseOrder.indexOf(this.activeCallIndex), delta: delta.args });
    }
    return out;
  }

  private responsesEnd() {
    const response = this.json();
    let out = "";
    if (!this.started) out += this.responseEvent("response.created", { response: { ...response, status: "in_progress", output: [], usage: null } });
    for (const [index, item] of (response.output as Obj[]).entries()) {
      if (item.type === "function_call") {
        out += this.responseEvent("response.function_call_arguments.done", { item_id: item.id, output_index: index, arguments: item.arguments });
      } else {
        const part = (item.content as Obj[])[0];
        out += this.responseEvent("response.output_text.done", { item_id: item.id, output_index: index, content_index: 0, text: part.text });
        out += this.responseEvent("response.content_part.done", { item_id: item.id, output_index: index, content_index: 0, part });
      }
      out += this.responseEvent("response.output_item.done", { output_index: index, item });
    }
    return out + this.responseEvent(this.stop === "max_tokens" ? "response.incomplete" : "response.completed", { response });
  }
}

/** 把上游的一条完整 JSON 响应写成客户端要的 JSON。 */
export function convertJsonResponse(client: Upstream, upstream: Upstream, payload: unknown, model: string): Obj {
  const emitter = new Emitter(client, model);
  for (const delta of deltasOf(upstream, "", payload)) emitter.push(delta);
  return emitter.json();
}

/**
 * 流式转换。喂上游的 SSE 文本，吐出客户端的 SSE 文本。
 * end() 补上收尾事件。
 */
export class StreamBridge {
  private readonly buffer = new SseBuffer();
  private readonly emitter: Emitter;

  constructor(private readonly upstream: Upstream, client: Upstream, model: string) {
    this.emitter = new Emitter(client, model);
  }

  push(chunk: string): string {
    let out = "";
    for (const frame of this.buffer.push(chunk)) {
      if (frame.data === "[DONE]") continue;
      let payload: unknown = frame.data;
      try { payload = JSON.parse(frame.data); } catch { continue; }
      for (const delta of deltasOf(this.upstream, frame.event, payload)) out += this.emitter.push(delta);
    }
    return out;
  }

  end(): string {
    const tail = this.buffer.flush();
    let out = "";
    for (const frame of tail) {
      if (frame.data === "[DONE]") continue;
      let payload: unknown = frame.data;
      try { payload = JSON.parse(frame.data); } catch { continue; }
      for (const delta of deltasOf(this.upstream, frame.event, payload)) out += this.emitter.push(delta);
    }
    return out + this.emitter.end();
  }

  fail(message: string) {
    return this.emitter.fail(message);
  }

  /** 客户端实际收到的响应 ID，用于关联转发测速与 CLI 用量记录。 */
  get responseId() { return this.emitter.responseId; }

  usage() {
    return this.emitter.readUsage();
  }
}

class SseBuffer {
  private buf = "";

  private parseFrame(raw: string): { event: string; data: string } | null {
    let event = "";
    const data: string[] = [];
    for (const line of raw.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    return data.length ? { event, data: data.join("\n") } : null;
  }

  push(chunk: string) {
    this.buf = (this.buf + chunk).replace(/\r\n/g, "\n");
    const frames: { event: string; data: string }[] = [];
    let split = this.buf.indexOf("\n\n");
    while (split >= 0) {
      const raw = this.buf.slice(0, split);
      this.buf = this.buf.slice(split + 2);
      const parsed = this.parseFrame(raw);
      if (parsed) frames.push(parsed);
      split = this.buf.indexOf("\n\n");
    }
    return frames;
  }

  flush() {
    if (!this.buf.trim()) { this.buf = ""; return []; }
    const raw = this.buf.replace(/\r\n/g, "\n");
    this.buf = "";
    const parsed = this.parseFrame(raw);
    return parsed ? [parsed] : [];
  }
}

/** 按客户端协议包一层错误，让 CLI 能把这句话显示出来。 */
export function clientError(client: Upstream, message: string): Obj {
  if (client === "anthropic") return { type: "error", error: { type: "api_error", message } };
  return { error: { message, type: "api_error" } };
}
