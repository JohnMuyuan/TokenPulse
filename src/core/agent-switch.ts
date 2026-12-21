/**
 * 供应商切换。
 *
 * 每家工具同时只有一个当前供应商。切换只改配置里的地址、密钥和模型，
 * 插件、Hook、MCP 和注释留在原处。本地路由打开时，配置里写成 127.0.0.1 和占位密钥，
 * 真实密钥由路由在转发时注入。退出 TokenPulse 时把配置写回直连，下次启动再接回路由。
 */
import crypto from "crypto";
import { configureConfigFiles, configRead, configWrite, configTransaction, recoverConfig, configAllowRestore, configPreviewing } from "./agent-config";
import { listOriginals, readHistory } from "./agent-history";
import { catalogVerdict, probeCodexCatalog } from "./codex-probe";
import { parseToml, stringifyToml, headerName, tableName, upsertKey, readKey, readValue, replaceTable, setTableKey, quote, unquote, restoreToml, dropEmptyTable, type Block } from "./agent-toml";
import { appendRoute, appendRouteLog } from "./route-ledger";
import fs from "fs";
import os from "os";
import path from "path";
import { ccSwitchDbPath } from "./cc-switch";
import { fetchUpstreamModels, probeUrl, startAgentProxy, type ProxyLog } from "./agent-proxy";
import { canonicalLevels, claudeRoleEnv, desktopModelMap, desktopProfile, desktopRouteModels, DESKTOP_PROFILE_ID, DESKTOP_PROFILE_NAME, emptySlot, loadCodexCatalogLookup, parseSlots, codexCatalogEntry, patchCodexCatalog, type DesktopMode, type ModelSlot, type ThinkingFlags } from "./agent-models";
import { AGENT_APPS, AGENT_LABEL, NATIVE_UPSTREAM, POOL_KEY, POOL_OFFICIAL, POOL_STRATEGIES, PROXY_MANAGED, isAgentApp, isUpstream, type AgentApp, type PoolConfig, type PoolMember, type PoolStrategy, type ProxyTarget, type Upstream } from "./agent-types";
import { accountQuota, leftOf, LIMIT_HOLD_MS, orderPool, planPool, poolWeekRate, spent, type MemberQuota } from "./pool-order";
import type { PoolDef } from "./pool-insight";
import { readOfficialAccountStore, resolveAccountCredential } from "./accounts";
import { isCursorGrokAuthEntry } from "./credentials";
import { dataDir, dataFile, piDir, readJson, writeJson } from "./paths";

type Endpoint = { baseUrl: string; apiKey: string; model: string; upstream: Upstream };

type Provider = {
  id: string;
  app: AgentApp;
  name: string;
  official: boolean;
  locked: boolean;
  notes: string;
  sort: number;
  failover: boolean;
  createdAt: number;
  endpoint: Endpoint | null;
  apiKeyField: "ANTHROPIC_API_KEY" | "ANTHROPIC_AUTH_TOKEN";
  extra: Record<string, string | number | boolean>;
  slots: ModelSlot[];
  desktopMode: DesktopMode;
  contextWindow: number | null;
  thinking: ThinkingFlags;
  /** 是否声明支持图片输入（pi 的 models.json 写入 input: ["text", "image"]；默认 true）。 */
  supportsImage: boolean;
  websiteUrl: string;
  category: string;
  icon: string;
  iconColor: string;
  endpointAutoSelect: boolean;
  commonConfigEnabled: boolean;
  isFullUrl: boolean;
  promptCacheKey: string;
  promptCacheRouting: "auto" | "enabled" | "disabled";
  codexFastMode: boolean;
  dailyLimitUsd: number | null;
  monthlyLimitUsd: number | null;
  envOverrides: Record<string, string>;
  requestHeaders: Record<string, string>;
  requestBody: Record<string, unknown>;
  /** 自定义头像（data:image/… 小图）。预设头像记在 icon 里。 */
  avatar: string;
  /** 号池（null = 普通供应商）。 */
  pool: PoolConfig | null;
};

type FileSnapshot = Record<string, string | null>;
type Store = {
  version: 1;
  providers: Provider[];
  direct: Partial<Record<AgentApp, string>>;
  owned: Partial<Record<AgentApp, FileSnapshot>>;
  restore: Partial<Record<AgentApp, FileSnapshot>>;
  proxyWritten: Partial<Record<AgentApp, FileSnapshot>>;
  route: Partial<Record<AgentApp, string>>;
  exclusive: Partial<Record<AgentApp, Record<string, string | number | boolean>>>;
  piDefaults?: { provider?: unknown; model?: unknown };
  proxy: { port: number; apps: Record<AgentApp, boolean> };
  /** 透明转发（见下面 setAppPass）：哪些工具开着；before / written 是开之前和我们写完之后那一个配置文件的内容，关的时候原样放回去。 */
  pass: { apps: Partial<Record<AgentApp, boolean>>; before: Partial<Record<AgentApp, string | null>>; written: Partial<Record<AgentApp, string | null>> };
};

export type PassView = { on: boolean; connected: boolean; blocked: string };
export type ProviderView = {
  id: string;
  app: AgentApp;
  name: string;
  official: boolean;
  locked: boolean;
  notes: string;
  sort: number;
  failover: boolean;
  active: boolean;
  direct: boolean;
  cross: boolean;
  baseUrl: string;
  model: string;
  upstream: Upstream | "";
  hasKey: boolean;
  keyHint: string;
  /** Claude Code 写密钥用的变量（编辑时要原样带回去，否则一保存就被改成默认的 AUTH_TOKEN）。 */
  apiKeyField: "ANTHROPIC_API_KEY" | "ANTHROPIC_AUTH_TOKEN";
  slots: ModelSlot[];
  desktopMode: DesktopMode;
  contextWindow: number | null;
  thinking: ThinkingFlags;
  supportsImage: boolean;
  websiteUrl: string; category: string; icon: string; iconColor: string;
  endpointAutoSelect: boolean; commonConfigEnabled: boolean; isFullUrl: boolean;
  promptCacheKey: string; promptCacheRouting: "auto" | "enabled" | "disabled"; codexFastMode: boolean;
  dailyLimitUsd: number | null; monthlyLimitUsd: number | null;
  envOverrides: Record<string, string>; requestHeaders: Record<string, string>; requestBody: Record<string, unknown>;
  avatar: string;
  pool: (PoolConfig & { members: PoolMemberView[]; /** 按额度排的号池：下一个请求先交给谁（成员 id）。 */ next?: string }) | null;
};
type PoolMemberView = PoolMember & {
  name: string; usable: boolean; requests: number; ok: number; lastAt: number; lastStatus: number; health: "ok" | "degraded" | "open";
  /** 账号 / 供应商已经删掉了，号池里只剩 id：下次保存号池时移出。 */
  missing?: boolean;
  /** 官方账号成员的最近一次额度（剩余百分比、重置时间），没查到是 null。 */
  quota?: { fiveLeft: number | null; fiveResetAt: number | null; weekLeft: number | null; weekResetAt: number | null; left: number | null; at: number; limited: boolean } | null;
};

export type GrokResidualModel = { table: string; id: string; baseUrl: string; hasApiKey: boolean; hasEnvKey: boolean };
export type GrokCliAuthState = "ok" | "missing" | "expired" | "uninstalled";
export type GrokDiagnostic = { residualModels: GrokResidualModel[]; cliAuth: GrokCliAuthState };

export type AgentView = {
  providers: ProviderView[];
  notice?: string;
  proxy: { running: boolean; port: number; host: string; apps: Record<AgentApp, boolean>; requests: number; ok: number; active: number; startedAt: number };
  health: Record<string, "ok" | "degraded" | "open">;
  logs: ProxyLog[];
  /** 透明转发：on = 开关开着；connected = 工具配置现在确实指着本机；blocked = 现在不能开的原因（能开是空的）。 */
  pass: Record<PassApp, PassView>;
  /** Grok 官方登录模式下的配置与 CLI 登录诊断（残留第三方模型表、auth.json 缺失/过期）。 */
  grokDiagnostic: GrokDiagnostic;
};

const CLAUDE_TOP = ["apiKeyHelper", "apiBaseUrl", "primaryModel", "smallFastModel", "apiKey", "model", "fallbackModel", "modelOverrides", "advisorModel", "awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh"];
const CLAUDE_PROTOCOL = new Set(["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_GATEWAY", "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD"]);
const CLAUDE_KEYS = new Set(["CLAUDE_CODE_SUBAGENT_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL_FORCE", "CLOUD_ML_REGION", "GOOGLE_APPLICATION_CREDENTIALS", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "CLAUDE_CODE_OAUTH_SCOPES", "CLAUDE_CODE_API_KEY_HELPER_TTL_MS"]);
const CLAUDE_EXCLUSIVE = new Set(["CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", "CLAUDE_CODE_DISABLE_ARTIFACT", "ENABLE_TOOL_SEARCH", "CLAUDE_CODE_DISABLE_THINKING", "DISABLE_INTERLEAVED_THINKING", "CLAUDE_CODE_ALWAYS_ENABLE_EFFORT", "CLAUDE_CODE_EXTRA_BODY", "CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING", "CLAUDE_CODE_MAX_CONTEXT_TOKENS", "CLAUDE_CODE_AUTO_COMPACT_WINDOW", "CLAUDE_CODE_MAX_OUTPUT_TOKENS", "CLAUDE_CODE_DISABLE_1M_CONTEXT", "CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT"]);
const CODEX_TOP = ["model_provider", "openai_base_url", "model", "model_reasoning_effort", "model_catalog_json", "experimental_bearer_token", "base_url", "wire_api"];
const CODEX_EXCLUSIVE = ["web_search", "model_context_window", "model_auto_compact_token_limit", "model_auto_compact_token_limit_scope", "model_supports_reasoning_summaries", "model_reasoning_summary", "model_verbosity", "service_tier", "review_model", "plan_mode_reasoning_effort", "disable_response_storage"];
const GROK_TABLE = "tokenpulse_route";
const SECRET = /TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL/i;
const ADVANCED_DEFAULTS = { supportsImage: true, websiteUrl: "", category: "custom", icon: "", iconColor: "", endpointAutoSelect: false, commonConfigEnabled: false, isFullUrl: false, promptCacheKey: "", promptCacheRouting: "auto" as const, codexFastMode: false, dailyLimitUsd: null as number | null, monthlyLimitUsd: null as number | null, envOverrides: {} as Record<string,string>, requestHeaders: {} as Record<string,string>, requestBody: {} as Record<string,unknown>, avatar: "", pool: null as PoolConfig | null };
/** 头像：只收小图的 data URL（img 标签里的 SVG 不会执行脚本）。 */
const AVATAR = /^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/;
const AVATAR_MAX = 400_000;
function avatarOf(value: unknown) { const text = typeof value === "string" ? value.trim() : ""; return text.length <= AVATAR_MAX && AVATAR.test(text) ? text : ""; }
/** Grok 官方目录里出现过的思考等级。 */
const GROK_EFFORTS = ["low", "medium", "high", "xhigh"];
function poolOf(app: AgentApp, value: unknown): PoolConfig | null {
  // DeepSeek Harness 没有官方账号可进号池，只收 API Key 供应商。桌面端仍然没有号池。
  if (!value || typeof value !== "object" || (!POOL_OFFICIAL[app] && app !== "deepseek")) return null;
  const raw = value as { strategy?: unknown; members?: unknown; reasoningEffort?: unknown };
  const seen = new Set<string>();
  const members = (Array.isArray(raw.members) ? raw.members : []).flatMap((item): PoolMember[] => {
    const member = item as { type?: unknown; id?: unknown };
    if ((member?.type !== "account" && member?.type !== "provider") || typeof member.id !== "string" || !member.id || member.id.length > 200) return [];
    const key = member.type + ":" + member.id;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ type: member.type, id: member.id }];
  }).slice(0, 40);
  const effort = app === "grok" && typeof raw.reasoningEffort === "string" && GROK_EFFORTS.includes(raw.reasoningEffort) ? raw.reasoningEffort : "";
  const kept = app === "deepseek" ? members.filter((member) => member.type === "provider") : members;
  return { strategy: POOL_STRATEGIES.includes(raw.strategy as PoolStrategy) ? raw.strategy as PoolStrategy : "round-robin", members: kept, ...(effort ? { reasoningEffort: effort } : {}) };
}
/** 号池轮到第几个：每个号池一个游标，每来一个请求往后挪一格。 */
const poolCursor = new Map<string, number>();
/** 按额度排的号池（pool-order.ts）：每个号池上一次成功用的成员（目标 id），分数差得不多就继续用它。 */
const poolCurrent = new Map<string, string>();
/** 回过 429 的官方账号成员（目标 id → 时间）：下一次查到它的额度之前先排后面。 */
const poolLimited = new Map<string, number>();
/** 号池成员的转发统计（只在内存里，重启清零）。键是成员的目标 id。 */
const memberStats = new Map<string, { requests: number; ok: number; lastAt: number; lastStatus: number }>();


let runtime: ReturnType<typeof startAgentProxy> | null = null;
let runtimePort = 0;
const circuits = new Map<string, { fails: number; until: number }>();
let logs: ProxyLog[] = [];

export function agentHome() {
  return process.env.AGENT_SWITCH_HOME || os.homedir();
}

function claudeFloor(key: string) {
  return key.startsWith("ANTHROPIC_") || key.startsWith("AWS_") || key.startsWith("VERTEX_REGION_") || CLAUDE_PROTOCOL.has(key) || CLAUDE_KEYS.has(key) || (key.startsWith("CLAUDE_CODE_SKIP_") && key.endsWith("_AUTH"));
}
function secretKey(key: string) {
  return SECRET.test(key);
}

function emptyStore(): Store {
  return {
    version: 1,
    providers: [],
    direct: {}, owned: {}, restore: {}, proxyWritten: {},
    route: {},
    exclusive: {},
    proxy: { port: 17621, apps: { claude: false, desktop: false, codex: false, grok: false, deepseek: false, pi: false } },
    pass: { apps: {}, before: {}, written: {} },
  };
}

function seedOfficials(store: Store) {
  const rows: [AgentApp, string][] = [["claude", "Claude 官方"], ["desktop", "Claude 桌面端官方"], ["codex", "OpenAI 官方"], ["grok", "Grok 官方"], ["deepseek", "DeepSeek 官方"], ["pi", "pi 原有配置"]];
  rows.forEach(([app, name], sort) => {
    if (store.providers.some((item) => item.id === `official-${app}`)) return;
    store.providers.push(officialSeed(app, name, sort));
  });
}

function officialSeed(app: AgentApp, name: string, sort: number): Provider {
  return { id: `official-${app}`, app, name, official: true, locked: false, notes: "使用这个工具自己的官方登录。", sort, failover: false, createdAt: 0, endpoint: null, apiKeyField: "ANTHROPIC_AUTH_TOKEN", extra: {}, slots: [], desktopMode: "direct", contextWindow: null, thinking: { supportsThinking: false, supportsEffort: false }, ...ADVANCED_DEFAULTS };
}

function normalize(raw: Store): Store {
  const store = emptyStore();
  store.providers = Array.isArray(raw.providers) ? raw.providers.map(normalizeProvider).filter((item): item is Provider => !!item) : [];
  // 旧数据里可能有 gemini 的键（0.3.9 草稿支持过 Gemini CLI），只留现在支持的三家
  const known = <T>(value: Partial<Record<string, T>> | undefined) => Object.fromEntries(Object.entries(value || {}).filter(([app]) => isAgentApp(app))) as Partial<Record<AgentApp, T>>;
  store.direct = known(raw.direct);
  store.owned = known(raw.owned); store.restore = known(raw.restore); store.proxyWritten = known(raw.proxyWritten);
  store.route = known(raw.route);
  store.exclusive = known(raw.exclusive);
  if (raw.piDefaults && typeof raw.piDefaults === "object") store.piDefaults = raw.piDefaults;
  store.proxy.port = Number(raw.proxy?.port) || 17621;
  for (const app of AGENT_APPS) store.proxy.apps[app] = raw.proxy?.apps?.[app] === true;
  for (const app of PASS_APPS) {
    if (raw.pass?.apps?.[app] !== true) continue;
    store.pass.apps[app] = true;
    for (const part of ["before", "written"] as const) { const kept = raw.pass?.[part]; if (kept && Object.hasOwn(kept, app) && (kept[app] === null || typeof kept[app] === "string")) store.pass[part][app] = kept[app]; }
  }
  seedOfficials(store);
  return store;
}

function normalizeProvider(value: Partial<Provider>): Provider | null {
  if (!value || !isAgentApp(value.app) || typeof value.id !== "string" || typeof value.name !== "string") return null;
  const endpoint = value.endpoint;
  // 上游是已经不支持的协议（旧的 Gemini）：整条丢掉，不留一个没有地址的空壳
  if (!value.official && endpoint && !isUpstream(endpoint.upstream)) return null;
  const validEndpoint = endpoint && typeof endpoint.baseUrl === "string" && isUpstream(endpoint.upstream)
    ? { baseUrl: endpoint.baseUrl, apiKey: String(endpoint.apiKey || ""), model: String(endpoint.model || ""), upstream: endpoint.upstream }
    : null;
  return {
    id: value.id,
    app: value.app,
    name: value.name.slice(0, 80),
    official: value.official === true,
    locked: value.locked === true,
    notes: String(value.notes || "").slice(0, 400),
    sort: Number(value.sort) || 0,
    failover: value.failover === true,
    createdAt: Number(value.createdAt) || 0,
    endpoint: value.official ? null : validEndpoint,
    apiKeyField: value.apiKeyField === "ANTHROPIC_API_KEY" ? "ANTHROPIC_API_KEY" : "ANTHROPIC_AUTH_TOKEN",
    extra: normalizeExtra(value.app, value.extra),
    slots: parseSlots(value.slots),
    desktopMode: value.desktopMode === "map" ? "map" : "direct",
    contextWindow: Number.isInteger(Number(value.contextWindow)) && Number(value.contextWindow) > 0 ? Number(value.contextWindow) : null,
    thinking: { supportsThinking: value.thinking?.supportsThinking === true, supportsEffort: value.thinking?.supportsEffort === true },
    supportsImage: value.supportsImage !== false,
    websiteUrl: String(value.websiteUrl || "").slice(0, 300), category: String(value.category || "custom").slice(0, 60), icon: String(value.icon || "").slice(0, 40), iconColor: String(value.iconColor || "").slice(0, 20),
    endpointAutoSelect: value.endpointAutoSelect === true, commonConfigEnabled: value.commonConfigEnabled === true, isFullUrl: value.isFullUrl === true,
    promptCacheKey: String(value.promptCacheKey || "").slice(0, 200), promptCacheRouting: value.promptCacheRouting === "enabled" || value.promptCacheRouting === "disabled" ? value.promptCacheRouting : "auto", codexFastMode: value.codexFastMode === true,
    dailyLimitUsd: positiveNumber(value.dailyLimitUsd), monthlyLimitUsd: positiveNumber(value.monthlyLimitUsd),
    envOverrides: stringMap(value.envOverrides, 80), requestHeaders: stringMap(value.requestHeaders, 40), requestBody: objectMap(value.requestBody),
    avatar: avatarOf(value.avatar), pool: value.official ? null : poolOf(value.app, value.pool),
  };
}

function storeFile() {
  return dataFile("agent-switch.json");
}

function load(): Store {
  recoverConfig();
  const file = storeFile();
  const text = configRead(file);
  if (text === null) {
    const store = emptyStore();
    seedOfficials(store);
    save(store);
    return store;
  }
  const parsed = JSON.parse(text.replace(/^\uFEFF/, "")) as Store;
  if (!parsed || parsed.version !== 1) throw new Error("供应商数据损坏，已停止写入，请先恢复备份");
  return normalize(parsed);
}

function save(store: Store) {
  const file = storeFile();
  configWrite(file, JSON.stringify(store));
}

function byId(store: Store, id?: string) {
  return store.providers.find((item) => item.id === id);
}

export function agentView(): AgentView {
  const store = load();
  const stats = runtime?.stats() ?? { requests: 0, ok: 0, active: 0, startedAt: 0 };
  return {
    notice: configNotice || undefined,
    providers: store.providers
      .slice()
      .sort((a, b) => a.sort - b.sort || a.createdAt - b.createdAt)
      .map((provider) => {
        const activeId = currentId(store, provider.app);
        const endpoint = provider.endpoint;
        return {
          id: provider.id,
          app: provider.app,
          name: provider.name,
          official: provider.official,
          locked: provider.locked,
          notes: provider.notes,
          sort: provider.sort,
          failover: provider.failover,
          active: provider.id === activeId,
          direct: provider.id === store.direct[provider.app],
          cross: provider.app !== "pi" && provider.app !== "deepseek" && !!endpoint && endpoint.upstream !== NATIVE_UPSTREAM[provider.app],
          baseUrl: endpoint?.baseUrl || "",
          model: endpoint?.model || "",
          upstream: endpoint?.upstream || "",
          hasKey: !!endpoint?.apiKey,
          keyHint: endpoint?.apiKey ? endpoint.apiKey.slice(-4) : "",
          apiKeyField: provider.apiKeyField,
          slots: provider.slots,
          desktopMode: provider.desktopMode,
          contextWindow: provider.contextWindow,
          // Codex 整体上下文（config.toml 顶层的 model_context_window / model_auto_compact_token_limit）
          codexContextWindow: typeof provider.extra.model_context_window === "number" ? provider.extra.model_context_window : null,
          codexAutoCompact: typeof provider.extra.model_auto_compact_token_limit === "number" ? provider.extra.model_auto_compact_token_limit : null,
          thinking: provider.thinking, supportsImage: provider.supportsImage, websiteUrl: provider.websiteUrl, category: provider.category, icon: provider.icon, iconColor: provider.iconColor, endpointAutoSelect: provider.endpointAutoSelect, commonConfigEnabled: provider.commonConfigEnabled, isFullUrl: provider.isFullUrl, promptCacheKey: provider.promptCacheKey, promptCacheRouting: provider.promptCacheRouting, codexFastMode: provider.codexFastMode, dailyLimitUsd: provider.dailyLimitUsd, monthlyLimitUsd: provider.monthlyLimitUsd, envOverrides: provider.envOverrides, requestHeaders: provider.requestHeaders, requestBody: provider.requestBody,
          avatar: provider.avatar,
          pool: provider.pool ? poolView(store, provider) : null,
        };
      }),
    proxy: {
      running: !!runtime,
      port: runtimePort || store.proxy.port,
      host: "127.0.0.1",
      apps: { ...store.proxy.apps },
      requests: stats.requests,
      ok: stats.ok,
      active: stats.active,
      startedAt: stats.startedAt,
    },
    health: Object.fromEntries(store.providers.map((provider) => [provider.id, healthOf(provider.id)])),
    logs: logs.slice(0, 30),
    pass: Object.fromEntries(PASS_APPS.map((app) => {
      const on = store.pass.apps[app] === true;
      let connected = false, blocked = "";
      try { connected = on && passIsOurs(app); blocked = on ? "" : passBlocked(store, app); } catch (error) { blocked = error instanceof Error ? error.message : "读不了工具配置"; }
      return [app, { on, connected, blocked }];
    })) as Record<PassApp, PassView>,
    grokDiagnostic: grokDiagnostic(),
  };
}

/** 号池在界面上的样子。按额度排的两种方式再给出「下一个请求先交给谁」（和转发时用同一套排法，不挪轮询游标）。 */
function poolView(store: Store, provider: Provider) {
  const pool = provider.pool!;
  const members = pool.members.map((member) => poolMemberView(store, provider, member));
  const now = Date.now();
  const accountIds = pool.members.filter((member) => member.type === "account").map((member) => member.id);
  const rate = poolWeekRate(accountIds, now);
  const usable = members.filter((member) => member.usable && healthOf(memberTargetId(provider, member)) !== "open");
  const plan = accountIds.length ? (() => {
    const planned = usable.filter((member) => member.type === "account" && member.quota?.weekLeft != null && member.quota.weekLeft >= 1)
      .map((member) => ({ id: member.id, left: member.quota!.weekLeft!, resetAt: member.quota!.weekResetAt, period: 7 * 24 * 3600_000 }));
    const simulation = planPool(pool.strategy, planned, rate, now);
    return {
      order: [...simulation.order, ...accountIds.filter((id) => !simulation.order.includes(id))],
      members: simulation.members.map(({ id, resetAt, drainAt, waste }) => ({ id, resetAt, drainAt, waste })),
      rate, outAt: simulation.outAt,
    };
  })() : undefined;
  const base = { ...pool, members, ...(plan ? { plan } : {}) };
  if (pool.strategy !== "reset-first" && pool.strategy !== "most-left") return base;
  const order = orderPool(pool.strategy, usable.map((member) => candidateOf(memberTargetId(provider, member), member.type === "account" ? member.id : undefined)), poolCurrent.get(provider.id), now, rate);
  const first = order[0] && usable.find((member) => memberTargetId(provider, member) === order[0].id);
  return { ...base, ...(first ? { next: first.id } : {}) };
}
/** 额度详情的号池页要的号池定义（pool-insight.ts）：名字、工具、轮换方式、成员。不带任何凭据。 */
export function poolDef(id: unknown): PoolDef | null {
  const store = load();
  const provider = typeof id === "string" ? byId(store, id) : undefined;
  if (!provider?.pool) return null;
  return { id: provider.id, name: provider.name, app: provider.app, strategy: provider.pool.strategy, members: provider.pool.members.map((member) => ({ key: memberTargetId(provider, member), type: member.type, id: member.id, name: poolMemberView(store, provider, member).name })) };
}
/** 号池成员在界面上的样子：名字、现在能不能用、转发统计、官方账号的额度。不带任何凭据。 */
function poolMemberView(store: Store, pool: Provider, member: PoolMember): PoolMemberView {
  const targetId = memberTargetId(pool, member);
  const stats = memberStats.get(targetId) ?? { requests: 0, ok: 0, lastAt: 0, lastStatus: 0 };
  if (member.type === "provider") {
    const provider = byId(store, member.id);
    return { ...member, name: provider?.name || "已删除的供应商", usable: !!provider?.endpoint && !provider.official && !provider.pool, ...(provider ? {} : { missing: true }), ...stats, health: healthOf(targetId) };
  }
  const account = readOfficialAccountStore().accounts.find((item) => item.id === member.id);
  const usable = !!account && !account.hidden && !resolveAccountCredential(account).expired;
  return { ...member, name: account ? account.alias || account.email || account.label : "已删除的账号", usable, ...(account ? {} : { missing: true }), ...stats, health: healthOf(targetId), quota: quotaView(accountQuota(member.id), poolLimited.get(targetId)) };
}
function quotaView(quota: MemberQuota | null, limitedAt?: number) {
  if (!quota) return null;
  return { fiveLeft: quota.five?.left ?? null, fiveResetAt: quota.five?.resetAt ?? null, weekLeft: quota.week?.left ?? null, weekResetAt: quota.week?.resetAt ?? null, left: leftOf(quota), at: quota.at, limited: !!limitedAt && quota.at <= limitedAt && Date.now() - limitedAt < LIMIT_HOLD_MS };
}
function memberTargetId(pool: Provider, member: PoolMember) {
  return member.type === "provider" ? member.id : `${pool.id}@${member.id}`;
}

function healthOf(id: string): "ok" | "degraded" | "open" {
  const row = circuits.get(id);
  if (!row || row.fails === 0) return "ok";
  if (row.until > Date.now()) return "open";
  return "degraded";
}

function currentId(store: Store, app: AgentApp) {
  if (store.proxy.apps[app] && store.route[app] && proxyIsOurs(app)) return store.route[app] || "";
  /*
   * 0.3.18：工具配置里没有第三方地址，就是在用它自己的官方登录——当前供应商是「官方登录」那一条。
   * 以前只有「TokenPulse 切换过、之后配置一个字没变」才认；从没在 TokenPulse 里切换过，或者工具自己改过配置文件
   * （Codex 经常改 config.toml），就显示「没有识别到当前供应商」，明明列表里就有官方登录。
   */
  const official = officialOf(store, app).id;
  if (app === 'desktop') {
    if (stillOwned(store, app) && store.direct[app]) return store.direct[app] || '';
    // 桌面端：配置库里没有启用任何网关配置 = 官方登录；启用的是别人的配置就认不出来
    let applied: unknown;
    try { applied = readObject(path.join(desktopDir(), 'configLibrary', '_meta.json')).appliedId; } catch { return ''; }
    return applied ? '' : official;
  }
  const matched = matchLive(store, app);
  if (matched) return matched;
  if (liveMarker(app)) return '';
  return stillOwned(store, app) && store.direct[app] ? store.direct[app] || '' : official;
}

export function saveProvider(input: unknown) { return syncMutation(() => saveProviderImpl(input)); }
function saveProviderImpl(input: unknown) {
  const parsed = parseSave(input);
  const store = load();
  const existing = parsed.id ? byId(store, parsed.id) : undefined;
  if (parsed.id && !existing) throw new Error("找不到这个供应商");
  if (existing?.official || existing?.locked) throw new Error("官方供应商不能改成第三方配置");
  if (existing && existing.app !== parsed.app) throw new Error("不能改变供应商所属工具，请在目标工具下新增");
  if (existing && !!existing.pool !== !!parsed.pool) throw new Error("号池和普通供应商不能互相转换，请新建");
  const needsProxy = !!parsed.pool || (parsed.app !== "pi" && parsed.app !== "deepseek" && parsed.upstream !== NATIVE_UPSTREAM[parsed.app]) || (parsed.app === "desktop" && parsed.desktopMode === "map");
  if (existing && !store.proxy.apps[parsed.app] && currentId(store, parsed.app) === existing.id && needsProxy) {
    throw new Error("当前供应商正在直连。请先开启本地路由，再修改接口格式或模型映射。");
  }
  const apiKey = parsed.pool ? POOL_KEY : parsed.apiKey || (parsed.keepKey ? existing?.endpoint?.apiKey || "" : "");
  if (!apiKey) throw new Error("请填写 API Key");
  if (parsed.pool) {
    // 成员只能是同一工具的普通供应商或同一家的官方账号
    const accounts = readOfficialAccountStore().accounts;
    /*
     * 已经删掉的账号 / 供应商：号池里还留着它的 id，以前保存时报「找不到的官方账号」，号池就再也改不了。
     * 现在保存时直接移出号池（编辑页上标着「已删除，保存时移出」）；还在、但不合格的成员照旧报错。
     */
    const before = parsed.pool.members.length;
    parsed.pool.members = parsed.pool.members.filter((member) => member.type === "provider" ? !!byId(store, member.id) : accounts.some((item) => item.id === member.id));
    if (before && !parsed.pool.members.length) throw new Error("号池里的成员都已删除，请在「成员」里重新选择");
    for (const member of parsed.pool.members) {
      if (member.type === "provider") {
        const target = byId(store, member.id);
        if (!target || target.app !== parsed.app || !target.endpoint || target.official || target.locked || target.pool) throw new Error("号池只能加入同一工具下带地址和密钥的供应商");
      } else if (!accounts.some((item) => item.id === member.id && item.kind === POOL_OFFICIAL[parsed.app]?.kind)) throw new Error("号池里有找不到的官方账号，请刷新后重选");
    }
    if (!parsed.pool.members.length) throw new Error("号池至少要有一个成员");
  }
  const owned = stillOwned(store, parsed.app);
  const endpoint: Endpoint = { baseUrl: parsed.baseUrl, apiKey, model: parsed.model, upstream: parsed.upstream };
  rejectLoopback(endpoint.baseUrl);
  const provider: Provider = existing ?? {
    id: `p${crypto.randomBytes(8).toString("hex")}`,
    app: parsed.app,
    name: parsed.name,
    official: false,
    locked: false,
    notes: "",
    sort: nextSort(store, parsed.app),
    failover: false,
    createdAt: Date.now(),
    endpoint,
    apiKeyField: "ANTHROPIC_AUTH_TOKEN",
    extra: {},
    slots: [],
    desktopMode: "direct",
    contextWindow: null,
    thinking: { supportsThinking: false, supportsEffort: false }, supportsImage: true, websiteUrl: "", category: "official", icon: "", iconColor: "", endpointAutoSelect: false, commonConfigEnabled: false, isFullUrl: false, promptCacheKey: "", promptCacheRouting: "auto", codexFastMode: false, dailyLimitUsd: null, monthlyLimitUsd: null, envOverrides: {}, requestHeaders: {}, requestBody: {}, avatar: "", pool: null,
  };
  provider.app = parsed.app;
  provider.name = parsed.name;
  provider.notes = parsed.notes;
  provider.endpoint = endpoint;
  provider.apiKeyField = parsed.apiKeyField;
  provider.slots = parsed.slots.length ? parsed.slots : [{ ...emptySlot(parsed.app === "codex" ? "catalog" : "sonnet"), model: parsed.model }];
  provider.desktopMode = parsed.desktopMode;
  provider.contextWindow = parsed.contextWindow;
  if (parsed.codexContext) {
    const extra = { ...provider.extra };
    if (parsed.codexContext.window) extra.model_context_window = parsed.codexContext.window; else delete extra.model_context_window;
    if (parsed.codexContext.compact) extra.model_auto_compact_token_limit = parsed.codexContext.compact; else delete extra.model_auto_compact_token_limit;
    provider.extra = extra;
  }
  provider.thinking = parsed.thinking; provider.supportsImage = parsed.supportsImage; provider.websiteUrl = parsed.websiteUrl; provider.category = parsed.category; provider.icon = parsed.icon; provider.iconColor = parsed.iconColor; provider.endpointAutoSelect = parsed.endpointAutoSelect; provider.commonConfigEnabled = parsed.commonConfigEnabled; provider.isFullUrl = parsed.isFullUrl; provider.promptCacheKey = parsed.promptCacheKey; provider.promptCacheRouting = parsed.promptCacheRouting; provider.codexFastMode = parsed.codexFastMode; provider.dailyLimitUsd = parsed.dailyLimitUsd; provider.monthlyLimitUsd = parsed.monthlyLimitUsd; provider.envOverrides = parsed.envOverrides; provider.requestHeaders = parsed.requestHeaders; provider.requestBody = parsed.requestBody;
  provider.avatar = parsed.avatar; provider.pool = parsed.pool;
  if (!existing) store.providers.push(provider);
  save(store);
  const current = store.proxy.apps[provider.app] ? store.route[provider.app] : store.direct[provider.app];
  if (current === provider.id && owned) {
    if (store.proxy.apps[provider.app]) applyProxy(provider.app); else applyDirect(provider);
  } else if (current === provider.id) configNotice = '资料已保存；工具配置已在外部修改，未覆盖。需要切换时请明确点击启用。';
  return provider.id;
}

function parseSave(input: unknown) {
  const body = asObj(input);
  const app = body.app;
  const upstream = body.upstream;
  const poolInput = body.pool && typeof body.pool === "object";
  if (poolInput && isAgentApp(app) && app !== "deepseek" && !POOL_OFFICIAL[app]) throw new Error("Claude 桌面端不支持号池");
  const poolMembers = Array.isArray(asObj(body.pool).members) ? asObj(body.pool).members as unknown[] : [];
  if (app === "deepseek" && poolInput && poolMembers.some((item) => asObj(item).type === "account")) throw new Error("DeepSeek Harness 的号池只能放 API Key 供应商");
  const pool = isAgentApp(app) && poolInput ? poolOf(app, body.pool) : null;
  if (!isAgentApp(app) || (!pool && !isUpstream(upstream))) throw new Error("工具或接口格式不正确");
  const name = str(body.name).trim();
  // 号池不用填地址：官方账号走各家官方接口，API Key 成员走它们自己的地址。这里记官方接口，只是占位
  const baseUrl = pool ? (POOL_OFFICIAL[app]?.baseUrl || "https://api.deepseek.com") : str(body.baseUrl).trim().replace(/\/+$/, "");
  if (!name || name.length > 60) throw new Error("请填写 60 字以内的名称");
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new Error("请求地址需要是 http 或 https 网址"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("请求地址需要是 http 或 https 网址");
  if (Array.isArray(body.slots) && body.slots.length > 24) throw new Error("最多支持 24 个模型，请精简后再保存；未保存任何更改");
  const slots = parseSlots(body.slots);
  const model = str(body.model).trim() || slots.find((slot) => slot.model)?.model || "";
  // 号池可以不指定模型：官方账号按 CLI 自己选的模型发。Grok 的配置表必须写一个模型名
  if ((!model && (!pool || app === "grok" || app === "deepseek")) || model.length > 120) throw new Error("请填写模型名");
  const context = Number(body.contextWindow);
  const thinking = asObj(body.thinking);
  const codexContext = app === "codex" && ("codexContextWindow" in body || "codexAutoCompact" in body) ? parseCodexContext(body.codexContextWindow, body.codexAutoCompact) : null;
  return {
    id: str(body.id),
    app,
    name,
    baseUrl,
    apiKey: str(body.apiKey).trim(),
    model,
    upstream: pool ? NATIVE_UPSTREAM[app] : upstream as Upstream,
    pool,
    avatar: avatarOf(body.avatar),
    notes: str(body.notes).trim().slice(0, 400),
    keepKey: body.keepKey === true,
    apiKeyField: body.apiKeyField === "ANTHROPIC_API_KEY" ? "ANTHROPIC_API_KEY" as const : "ANTHROPIC_AUTH_TOKEN" as const,
    slots,
    desktopMode: body.desktopMode === "map" ? "map" as const : "direct" as const,
    contextWindow: Number.isInteger(context) && context > 0 ? context : null,
    codexContext,
    thinking: { supportsThinking: thinking.supportsThinking === true, supportsEffort: thinking.supportsEffort === true },
    supportsImage: body.supportsImage !== false,
    websiteUrl: str(body.websiteUrl).trim().slice(0, 300), category: str(body.category).trim().slice(0, 60) || "custom", icon: str(body.icon).trim().slice(0, 40), iconColor: str(body.iconColor).trim().slice(0, 20), endpointAutoSelect: body.endpointAutoSelect === true, commonConfigEnabled: body.commonConfigEnabled === true, isFullUrl: body.isFullUrl === true, promptCacheKey: str(body.promptCacheKey).trim().slice(0, 200), promptCacheRouting: (body.promptCacheRouting === "enabled" || body.promptCacheRouting === "disabled" ? body.promptCacheRouting : "auto") as "auto" | "enabled" | "disabled", codexFastMode: body.codexFastMode === true, dailyLimitUsd: positiveNumber(body.dailyLimitUsd), monthlyLimitUsd: positiveNumber(body.monthlyLimitUsd), envOverrides: stringMap(body.envOverrides, 80), requestHeaders: stringMap(body.requestHeaders, 40), requestBody: objectMap(body.requestBody),
  };
}

/**
 * Codex 整体上下文（0.3.9）：和 CC Switch 一样写 config.toml 顶层的 model_context_window 和 model_auto_compact_token_limit。
 * 空 = 不写（跟随 Codex 自己的默认）。上限 1000 万；自动压缩阈值要小于上下文窗口。
 */
function parseCodexContext(windowValue: unknown, compactValue: unknown) {
  const read = (value: unknown, label: string) => {
    if (value == null || (typeof value === "string" && !value.trim())) return null;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1000 || n > 10_000_000) throw new Error(label + "要是 1000 到 10000000 之间的整数");
    return n;
  };
  const window = read(windowValue, "上下文窗口");
  const compact = read(compactValue, "自动压缩阈值");
  if (window && compact && compact >= window) throw new Error("自动压缩阈值要小于上下文窗口");
  return { window, compact };
}

/** 限额：没填（null / 空串 / 空白）就是不限，不能被 Number() 变成 0。 */
function positiveNumber(value: unknown) {
  if (value == null || (typeof value === "string" && !value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}
function stringMap(value: unknown, limit: number) { const obj = asObj(value); return Object.fromEntries(Object.entries(obj).slice(0, limit).filter(([k,v]) => /^[A-Za-z0-9_:-]{1,100}$/.test(k) && (typeof v === "string" || typeof v === "number" || typeof v === "boolean")).map(([k,v]) => [k, String(v)])); }
function objectMap(value: unknown) { const obj = asObj(value); return Object.fromEntries(Object.entries(obj).slice(0, 80)); }
function rejectLoopback(baseUrl: string) {
  const url = new URL(baseUrl);
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (local && /^\/(claude|desktop|codex|grok|deepseek|pi)(\/|$)/.test(url.pathname)) throw new Error("这个地址是本地路由自己，不能当作供应商");
}

function nextSort(store: Store, app: AgentApp) {
  return store.providers.filter((item) => item.app === app).reduce((max, item) => Math.max(max, item.sort), 0) + 1;
}

export function deleteProvider(id: string) { return syncMutation(() => deleteProviderImpl(id)); }
function deleteProviderImpl(id: string) {
  const store = load();
  const provider = must(store, id);
  if (provider.official && provider.id.startsWith("official-")) throw new Error("内置的官方供应商保留着，用来切回官方登录");
  if (store.direct[provider.app] === id || (store.proxy.apps[provider.app] && store.route[provider.app] === id) || currentId(store, provider.app) === id) {
    throw new Error("正在使用的供应商要先切换走，才能删除");
  }
  store.providers = store.providers.filter((item) => item.id !== id);
  save(store);
}

export function setFailover(id: string, on: boolean) { return syncMutation(() => setFailoverImpl(id, on)); }
function setFailoverImpl(id: string, on: boolean) {
  const store = load();
  const provider = must(store, id);
  if (provider.official || provider.locked) throw new Error("官方登录不进入备用队列");
  if (provider.pool) throw new Error("号池自己会在成员之间切换，不进入备用队列");
  provider.failover = on;
  save(store);
}

export function reorderProviders(app: AgentApp, ids: string[]) { return syncMutation(() => reorderProvidersImpl(app, ids)); }
function reorderProvidersImpl(app: AgentApp, ids: string[]) {
  const store = load();
  const mine = store.providers.filter((item) => item.app === app);
  if (mine.length !== ids.length || mine.some((item) => !ids.includes(item.id))) throw new Error("排序和当前供应商对不上");
  ids.forEach((id, index) => {
    const provider = must(store, id);
    provider.sort = index + 1;
  });
  save(store);
}

export async function activateProvider(id: string) {
  return asyncMutation(async () => {
    const store = load(), provider = must(store, id), app = provider.app;
    if (provider.locked) throw new Error('该供应商的凭证由原工具管理，请添加 API Key 供应商');
    if (provider.official && store.proxy.apps[app]) throw new Error('请先关闭本地路由，再切回官方登录');
    await precheckCodex(provider);
    // Harness 自己能说这三种协议，直连时按供应商的协议写，不强迫走本地路由。号池和别的工具格式不同时才必须转换。
    const cross = !!provider.endpoint && (!!provider.pool || (app !== "deepseek" && app !== "pi" && provider.endpoint.upstream !== NATIVE_UPSTREAM[app]) || (app === "desktop" && provider.desktopMode === "map"));
    if (cross || store.proxy.apps[app]) {
      await enableProxy(app, id, true);
      return { message: '已启用 ' + provider.name + (provider.pool ? '（号池，经本地路由轮流转发）' : '（本地路由）') + resumeHint(app), restart: app !== 'claude' };
    }
    configTransaction(() => {
      const current = load(); current.direct[app] = id; current.route[app] = id;
      save(current); applyDirect(must(current, id));
    });
    if (routeIdle()) await stopProxy();
    return { message: AGENT_LABEL[app] + ' 已切换到 ' + provider.name + resumeHint(app), restart: app !== 'claude' };
  });
}
async function enableProxy(app: AgentApp, selected?: string, explicit = false) {
  const initial = load();
  const id = selected || [initial.route[app], initial.direct[app]].find(id => { const p = byId(initial, id); return p?.endpoint && !p.official && !p.locked; })
    || initial.providers.find(p => p.app === app && p.endpoint && !p.official && !p.locked && !p.pool)?.id;
  const provider = id ? must(initial, id) : null;
  if (!provider?.endpoint || provider.official || provider.locked) throw new Error('先添加带地址和密钥的供应商');
  // 路由开着、工具配置却被改走了（例如 Grok 继续旧会话时换回了旧模型）：用户明确点「启用」/「切回」时重新接上，
  // 接管前的恢复快照保持不变；启动时的自动恢复不这样做，免得覆盖用户在外面的修改。
  if (initial.proxy.apps[app] && initial.restore[app] && !proxyIsOurs(app) && !explicit) throw new Error('工具连接已在外部修改，请先关闭此路由再明确启用');
  await precheckCodex(provider);
  await ensureProxy();
  try {
    configTransaction(() => {
      const store = load();
      // 本地路由（第三方供应商 / 号池）和透明转发不能同时开：先把透明转发写的那一行拿掉，再记接管快照
      if (isPassApp(app) && store.pass.apps[app]) { removePass(store, app); store.pass.apps[app] = false; save(store); }
      if (!store.proxy.apps[app] || !store.restore[app]) {
        if (proxyIsOurs(app)) throw new Error('当前是缺少接管快照的旧路由配置，请先关闭旧路由再重新启用');
        captureDirect(store, app); store.restore[app] = snapshotFiles(app);
      }
      store.route[app] = id; store.proxy.apps[app] = true; save(store); applyProxy(app);
    });
  } catch (error) { if (routeIdle()) await stopProxy(); throw error; }
}
export async function setAppProxy(app: AgentApp, on: boolean) {
  return asyncMutation(async () => {
    if (on) { await enableProxy(app, undefined, true); return; }
    configAllowRestore(() => configTransaction(() => {
      const store = load(); restoreProxy(store, app); store.proxy.apps[app] = false; save(store);
    }));
    if (routeIdle()) await stopProxy();
  });
}
/** 本地路由和透明转发都没有工具在用：可以停掉本机的监听。 */
function routeIdle() {
  const store = load();
  return !AGENT_APPS.some((app) => store.proxy.apps[app]) && !PASS_APPS.some((app) => store.pass.apps[app]);
}

/*
 * 透明转发（0.3.35）。用户想知道模型有多快，所以让官方 CLI 的请求在本机过一道：原样转发、计时、读回复里的 Token 数
 * （转发本身见 agent-proxy.ts 的 forwardPass / tunnelPass）。这里管开关和工具配置：
 * - 只在工具用它自己的官方登录时能开；按工具分别开，默认关。
 * - 开：只在工具配置里加一行「接口地址 = 本机」，别的一个字不动。
 *   Claude Code：settings.json 的 env.ANTHROPIC_BASE_URL；Codex：config.toml 顶层的 openai_base_url（内置的 openai 供应商不变，
 *   所以对话记录里的供应商名字、登录方式都和直连时一样）。凭据还是工具自己带、自己续期，TokenPulse 不读不存。
 * - 关 / 退出：把那一行拿掉。配置在这期间没被别人动过就整个文件原样放回去。退出时开关留着，下次启动接着开。
 * - 和本地路由（第三方供应商 / 号池）互斥：切到那些时自动关掉。
 * 状态单独放在 store.pass，不混进本地路由的接管快照。
 *
 * Grok（0.3.38）：会话服务的地址是 `[endpoints] cli_chat_proxy_base_url`，但对话请求的地址来自官方 /models 回复里每个型号的
 * base_url（完整的官方地址），只改前者对话还是直连。所以另外给每个官方型号加一行 `[model."<id>"] base_url = 本机`
 * （Grok 文档：覆盖内置型号时只改写了的字段，别的照官方默认）。型号 id 来自 Grok 自己的 models_cache.json；
 * 用户已经给某个型号配了别的地址（第三方）就不动它，那个型号不经过这里。真机核对过：思考等级、用量照常。
 */
export type PassApp = "claude" | "codex" | "grok";
export const PASS_APPS: PassApp[] = ["claude", "codex", "grok"];
const isPassApp = (app: unknown): app is PassApp => app === "claude" || app === "codex" || app === "grok";
const PASS_URL = /^http:\/\/127\.0\.0\.1:\d+\/pass\/(claude|codex|grok)\/?$/;
const isPassUrl = (value: string) => PASS_URL.test(value.trim());
/** 指着透明转发的地址不算「配了第三方地址」：工具还是在用官方登录。 */
const notPass = (value: string) => (isPassUrl(value) ? "" : value);
function passBase(app: PassApp, port: number) { return `http://127.0.0.1:${port}/pass/${app}`; }
function passFile(app: PassApp) { return app === "claude" ? claudeFile() : app === "codex" ? codexFile() : grokFile(); }
/** 工具配置里透明转发会写的那个键现在的值。 */
function passRaw(app: PassApp) {
  if (app === "claude") return str(asObj(readObject(claudeFile()).env).ANTHROPIC_BASE_URL);
  if (app === "grok") return grokEndpoint(parseToml(readText(grokFile())));
  return readKey(parseToml(readText(codexFile()))[0].lines, "openai_base_url") || "";
}
const GROK_PASS_MODELS = ["grok-4.7", "grok-4.7-build-fast", "grok-4.6", "grok-4.5"];
function grokEndpoint(blocks: Block[]) {
  const table = blocks.find((block) => block.header && headerName(block.header) === "endpoints");
  return (table && readKey(table.lines, "cli_chat_proxy_base_url")) || "";
}
/** Grok 的官方型号：读它自己缓存的 /models 结果；读不到用一份已知的。 */
function grokOfficialModels() {
  try {
    const cache = asObj(JSON.parse(fs.readFileSync(path.join(path.dirname(grokFile()), "models_cache.json"), "utf8")));
    const ids = (Array.isArray(cache.models) ? cache.models.map((item) => str(asObj(item).id)) : Object.keys(asObj(cache.models))).filter((id) => /^[A-Za-z0-9._-]{1,80}$/.test(id));
    if (ids.length) return ids;
  } catch { /* 没有缓存或格式变了 */ }
  return GROK_PASS_MODELS;
}
/** 型号表现在的 base_url：没有这张表 / 没写是 null。 */
function grokModelBase(blocks: Block[], id: string) {
  const table = blocks.find((block) => block.header && headerName(block.header) === tableName("model", id));
  return table ? readKey(table.lines, "base_url") : null;
}
/** 每个官方型号都已经指着这个地址（或者用户给它配了别的地址，不归我们管）。 */
function grokPassCovered(url: string) {
  const blocks = parseToml(readText(grokFile()));
  return grokOfficialModels().every((id) => { const base = grokModelBase(blocks, id); return base ? !isPassUrl(base) || normalizeUrl(base) === normalizeUrl(url) : false; });
}
function passIsOurs(app: PassApp) { return normalizeUrl(passRaw(app)) === normalizeUrl(passBase(app, runtimePort || load().proxy.port)); }
/** 现在为什么不能开（能开返回空）：透明转发只对官方登录有意义。 */
function passBlocked(store: Store, app: PassApp) {
  if (store.proxy.apps[app]) return `${AGENT_LABEL[app]} 现在走的是本地路由（第三方供应商或号池），请求已经经过 TokenPulse，速度照样会量，不用再开透明转发。`;
  if (app === "claude") {
    const env = asObj(readObject(claudeFile()).env);
    const set = (key: string) => str(env[key]).trim();
    if (notPass(set("ANTHROPIC_BASE_URL")) || set("ANTHROPIC_AUTH_TOKEN") || set("ANTHROPIC_API_KEY") || [...CLAUDE_PROTOCOL].some(set)) return "Claude Code 现在不是用官方登录（配置里有第三方地址或密钥）。透明转发只对官方登录有效，请先切回官方登录。";
    return "";
  }
  if (app === "grok") {
    const text = readText(grokFile());
    if (notPass(process.env.GROK_CLI_CHAT_PROXY_BASE_URL || "") || notPass(grokEndpoint(parseToml(text)))) return "Grok 已经指定了别的会话服务地址（config.toml 的 [endpoints] cli_chat_proxy_base_url 或环境变量 GROK_CLI_CHAT_PROXY_BASE_URL）。透明转发只对直连官方有效。";
    if (notPass(readRoute(text, "grok").baseUrl)) return "Grok 现在的默认型号用的是第三方地址。透明转发只对官方登录有效，请先切回官方登录。";
    return "";
  }
  const top = parseToml(readText(codexFile()))[0].lines;
  const provider = readKey(top, "model_provider") || "";
  if ((provider && provider !== "openai") || notPass(readKey(top, "openai_base_url") || "")) return "Codex 现在不是用官方登录（配置里选了别的供应商或地址）。透明转发只对官方登录有效，请先切回官方登录。";
  return "";
}
function writePass(app: PassApp, url: string | null) {
  if (app === "claude") {
    const file = claudeFile(), doc = readObject(file);
    if (doc.env !== undefined && (!doc.env || typeof doc.env !== "object" || Array.isArray(doc.env))) throw new Error("Claude env 格式不正确，已停止写入");
    const env = asObj(doc.env);
    if (url) env.ANTHROPIC_BASE_URL = url; else delete env.ANTHROPIC_BASE_URL;
    doc.env = env;
    writeObject(file, doc);
    return;
  }
  if (app === "grok") {
    const blocks = parseToml(readText(grokFile()));
    setTableKey(blocks, "endpoints", "cli_chat_proxy_base_url", url ? quote(url) : null);
    dropEmptyTable(blocks, "endpoints");
    if (url) {
      for (const id of grokOfficialModels()) {
        const base = grokModelBase(blocks, id);
        if (!base || isPassUrl(base)) setTableKey(blocks, tableName("model", id), "base_url", quote(url));
      }
    } else {
      // 只拿掉我们写的那些行；表里只剩我们那一行的，整张表一起删
      for (const block of [...blocks]) {
        const name = block.header ? headerName(block.header) : "";
        if (!name.startsWith("model.") || !isPassUrl(readKey(block.lines, "base_url") || "")) continue;
        upsertKey(block.lines, "base_url", null);
        dropEmptyTable(blocks, name);
      }
    }
    writeText(grokFile(), stringifyToml(blocks));
    return;
  }
  const blocks = parseToml(readText(codexFile()));
  upsertKey(blocks[0].lines, "openai_base_url", url ? quote(url) : null);
  writeText(codexFile(), stringifyToml(blocks));
}
function applyPass(store: Store, app: PassApp) {
  const url = passBase(app, runtimePort || store.proxy.port);
  // Grok：之后官方新出的型号还没指过来的，启动时补上
  if (normalizeUrl(passRaw(app)) === normalizeUrl(url) && Object.hasOwn(store.pass.written, app) && (app !== "grok" || grokPassCovered(url))) return;
  // 配置里留着上次（别的端口）写的地址时，「开之前的样子」沿用上次记的
  if (!isPassUrl(passRaw(app)) || !Object.hasOwn(store.pass.before, app)) store.pass.before[app] = configRead(passFile(app));
  writePass(app, url);
  store.pass.written[app] = configRead(passFile(app));
}
function removePass(store: Store, app: PassApp) {
  const grokLeft = app === "grok" && parseToml(readText(grokFile())).some((block) => block.header && headerName(block.header).startsWith("model.") && isPassUrl(readKey(block.lines, "base_url") || ""));
  if (isPassUrl(passRaw(app)) || grokLeft) {
    const file = passFile(app);
    // 开着的这段时间配置没被别人动过：整个文件原样放回去；动过就只拿掉我们加的那一行
    if (Object.hasOwn(store.pass.written, app) && Object.hasOwn(store.pass.before, app) && configRead(file) === store.pass.written[app]) configWrite(file, store.pass.before[app] ?? null);
    else writePass(app, null);
  }
  delete store.pass.before[app]; delete store.pass.written[app];
}
export async function setAppPass(app: AgentApp, on: boolean) {
  return asyncMutation(async () => {
    if (!isPassApp(app)) throw new Error("这个工具还不支持透明转发");
    if (!on) {
      configAllowRestore(() => configTransaction(() => { const store = load(); removePass(store, app); store.pass.apps[app] = false; save(store); }));
      if (routeIdle()) await stopProxy();
      return { message: `${AGENT_LABEL[app]} 的透明转发已关闭，恢复直连。已经开着的会话要重新打开才生效。`, restart: true };
    }
    const blocked = passBlocked(load(), app);
    if (blocked) throw new Error(blocked);
    await ensureProxy();
    try { configTransaction(() => { const store = load(); applyPass(store, app); store.pass.apps[app] = true; save(store); }); }
    catch (error) { if (routeIdle()) await stopProxy(); throw error; }
    return { message: `${AGENT_LABEL[app]} 的透明转发已打开。重新打开 ${AGENT_LABEL[app]} 的会话后生效。`, restart: true };
  });
}
/** 透明转发把请求转给哪个官方地址；没开返回 null。请求头只用来分辨 Codex 是 ChatGPT 登录还是 API Key。 */
function passUpstream(app: AgentApp, headers: Record<string, unknown>) {
  if (!isPassApp(app) || !load().pass.apps[app]) return null;
  // AGENT_SWITCH_PASS_BASE 只给自动化测试用：把官方接口换成本机假上游
  if (process.env.AGENT_SWITCH_PASS_BASE) return `${process.env.AGENT_SWITCH_PASS_BASE}/${app}`;
  if (app === "claude") return "https://api.anthropic.com";
  if (app === "grok") return "https://cli-chat-proxy.grok.com/v1";
  return headers["chatgpt-account-id"] ? "https://chatgpt.com/backend-api/codex" : "https://api.openai.com/v1";
}
export async function setProxyPort(port: number) {
  return syncMutation(() => {
    if (runtime) throw new Error('先关闭本地路由，再修改端口');
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('端口要在 1024 到 65535 之间');
    const store = load(); store.proxy.port = port; save(store);
  });
}
/*
 * 启动时修复旧版本留下的坏配置（0.3.15）。只动 TokenPulse 自己写的东西，走事务（有备份和历史；只读保护开着就不写、只提示）：
 * - Codex：空的 [model_providers.tokenpulse_route]（当前没在用它时）——Codex 报「provider name must not be empty」；
 * - Codex：tokenpulse-model-catalog.json 缺新版 Codex 要求的字段——Codex 报 failed to parse model_catalog_json；
 * - Grok：空的 [model.tokenpulse_route]。
 * 两种 Codex 的情况桌面端都显示「无法加载登录要求」，进不了界面。
 */
export function repairAgentConfigs(): string[] {
  const fixed: string[] = [];
  const work = () => configTransaction(() => {
    const dropLeftover = (file: string, table: string, inUse: (blocks: Block[]) => boolean) => {
      const text = configRead(file);
      if (!text) return false;
      let blocks: Block[];
      try { blocks = parseToml(text); } catch { return false; } // 本来就解析不了的文件不是这里能修的
      if (inUse(blocks) || !dropEmptyTable(blocks, table)) return false;
      writeText(file, stringifyToml(blocks));
      return true;
    };
    if (dropLeftover(codexFile(), 'model_providers.tokenpulse_route', (blocks) => readKey(blocks[0].lines, 'model_provider') === 'tokenpulse_route')) fixed.push('Codex 配置里留下的空路由表');
    // 0.3.26：TokenPulse 在管 Codex 的配置时，把旧对话用到、配置里又没有的供应商表补上（见 syncCodexLegacyProviders）
    // 没在管 Codex 时也要补 TokenPulse 自己那张（tokenpulse_route）：用它聊过的对话是我们造成的，
    // 之后换成别的工具配置、或者退出时把配置还原了，这些对话照样得能打开
    if (load().owned.codex || codexSessionProviders().includes("tokenpulse_route")) {
      if (ensureCodexLegacyProviders()) fixed.push(CODEX_LEGACY_FIX);
    }
    const catalogFile = path.join(path.dirname(codexFile()), 'tokenpulse-model-catalog.json');
    const catalogText = configRead(catalogFile);
    if (catalogText) {
      try {
        const catalog = JSON.parse(catalogText);
        if (patchCodexCatalog(catalog)) { writeText(catalogFile, `${JSON.stringify(catalog, null, 2)}\n`); fixed.push('Codex 模型目录缺少新版要求的字段'); }
      } catch { /* 不是 JSON：下次切换会重新生成 */ }
    }
    if (dropLeftover(grokFile(), 'model.' + GROK_TABLE, (blocks) => { const models = blocks.find((block) => block.header && headerName(block.header) === 'models'); return !!models && readKey(models.lines, 'default') === GROK_TABLE; })) fixed.push('Grok 配置里留下的空路由表');
    const deepseekText = configRead(deepseekPatchFile());
    if (deepseekText != null && !deepseekText.replace(/#[^\n]*/g, "").trim()) {
      configWrite(deepseekPatchFile(), null);
      fixed.push("DeepSeek Harness 的空补丁文件");
    }
    // 0.4.11：旧版本 writePi 把 input 写死成 ["text"] 导致接入 pi 的模型无法识图；若当前仍由 TokenPulse 管理且未主动关闭识图，自动补齐 "image"
    const piStore = load();
    const piActive = byId(piStore, currentId(piStore, "pi"));
    let piPatched = false;
    if (piStore.owned.pi && piActive && !piActive.official && piActive.supportsImage !== false && stillOwned(piStore, "pi")) {
      const [piModelsFile] = piFiles();
      const piModels = readObject(piModelsFile);
      const piRoute = asObj(asObj(piModels.providers)[PI_PROVIDER]);
      if (Array.isArray(piRoute.models) && piRoute.models.length) {
        let changed = false;
        for (const entry of piRoute.models) {
          const row = asObj(entry);
          if (Array.isArray(row.input) && row.input.length === 1 && row.input[0] === "text") {
            row.input = ["text", "image"];
            changed = true;
          }
        }
        if (changed) {
          writeObject(piModelsFile, piModels);
          piPatched = true;
          fixed.push(PI_IMAGE_FIX);
        }
      }
    }
    // 接管 / 切换时记下的「我们写的样子」跟着更新，免得把这次修复当成外部修改
    if (fixed.length) {
      const store = load();
      for (const app of ['codex', 'grok', 'deepseek'] as AgentApp[]) {
        if (store.owned[app]) store.owned[app] = snapshotFiles(app);
        if (store.proxyWritten[app]) store.proxyWritten[app] = snapshotFiles(app);
      }
      if (piPatched) {
        if (store.owned.pi) store.owned.pi = snapshotFiles("pi");
        if (store.proxyWritten.pi) store.proxyWritten.pi = snapshotFiles("pi");
        const [piModelsFile] = piFiles();
        const savedRestore = store.restore.pi?.[piModelsFile];
        if (typeof savedRestore === "string") {
          try {
            const doc = JSON.parse(savedRestore.replace(/^\uFEFF/, "")) as Record<string, unknown>;
            const route = asObj(asObj(doc.providers)[PI_PROVIDER]);
            if (Array.isArray(route.models)) {
              let restoreChanged = false;
              for (const entry of route.models) {
                const row = asObj(entry);
                if (Array.isArray(row.input) && row.input.length === 1 && row.input[0] === "text") {
                  row.input = ["text", "image"];
                  restoreChanged = true;
                }
              }
              if (restoreChanged && store.restore.pi) store.restore.pi[piModelsFile] = `${JSON.stringify(doc, null, 2)}\n`;
            }
          } catch { /* 旧快照非 JSON 时保留原样 */ }
        }
      }
      save(store);
    }
  });
  try { work(); }
  catch (error) {
    if (!fixed.length) return [];
    // 只读保护开着等原因没写成：告诉用户有什么要修
    configNotice = '发现需要修复的工具配置（' + fixed.join('、') + '），但没有写入：' + (error instanceof Error ? error.message : String(error));
    return [];
  }
  if (fixed.length === 1 && fixed[0] === CODEX_LEGACY_FIX) configNotice = '已自动补上 Codex 旧对话用到的供应商配置：缺了它，打开旧对话会报「Model provider not found」。改动前的内容在「配置保护」的备份里。';
  else if (fixed.length === 1 && fixed[0] === PI_IMAGE_FIX) configNotice = '已自动为 pi 的 tokenpulse_route 模型补齐图片输入支持（input: ["text", "image"]）。改动前的内容在「配置保护」的备份里。';
  else if (fixed.length) configNotice = '已自动修复：' + fixed.join('、') + '。改动前的内容在「配置保护」的备份里。';
  return fixed;
}
export async function resumeAgentProxy() {
  return asyncMutation(async () => {
    recoverConfig();
    repairAgentConfigs();
    await recheckCodexCatalog();
    const repairNote = configNotice;
    for (const app of AGENT_APPS) {
      const store = load(); if (!store.proxy.apps[app]) continue;
      if (store.restore[app] && proxyIsOurs(app)) {
        await ensureProxy();
        // Grok 的同名模型表会把号池填的型号换成另一个。每次启动按当前供应商再写一遍，退出时仍还原接管前的配置。
        if (app === "grok") applyProxy(app);
        continue;
      }
      // 上次没正常退出、期间 Grok 把默认模型换走了：路由表还是我们的，直接接回（把默认模型改回来）
      if (app === 'grok' && store.restore[app] && grokRouteTableOurs()) { await enableProxy(app, undefined, true); continue; }
      if (!stillOwned(store, app)) {
        configTransaction(() => { const current = load(); current.proxy.apps[app] = false; save(current); });
        configNotice = '检测到外部配置变更，未自动接管 ' + AGENT_LABEL[app]; continue;
      }
      await enableProxy(app);
    }
    // 透明转发：上次退出时把那一行拿掉了，开关还开着的接着开；工具已经不是官方登录了就关掉
    for (const app of PASS_APPS) {
      const store = load();
      if (!store.pass.apps[app]) continue;
      try {
        const blocked = passBlocked(store, app);
        if (blocked) throw new Error(blocked);
        await ensureProxy();
        configTransaction(() => { const current = load(); applyPass(current, app); save(current); });
      } catch (error) {
        try { configAllowRestore(() => configTransaction(() => { const current = load(); removePass(current, app); current.pass.apps[app] = false; save(current); })); } catch { /* 连开关都写不了：下次启动再试 */ }
        configNotice = [configNotice, `${AGENT_LABEL[app]} 的透明转发没有恢复，已关闭：${error instanceof Error ? error.message : String(error)}`].filter(Boolean).join(' ');
      }
    }
    if (routeIdle()) await stopProxy();
    // 修复说明别被后面的提示盖掉
    if (repairNote && !configNotice.includes(repairNote)) configNotice = [repairNote, configNotice].filter(Boolean).join(' ');
  });
}
export function releaseAgentSwitch() {
  if (mutationPending) throw new Error('供应商操作尚未完成，请稍后退出');
  configAllowRestore(() => configTransaction(() => {
    const store = load();
    for (const app of AGENT_APPS) if (store.proxy.apps[app]) restoreProxy(store, app);
    // 透明转发：退出后本机没人接了，把那一行拿掉让工具直连；开关留着，下次启动接着开（见 resumeAgentProxy）
    for (const app of PASS_APPS) if (store.pass.apps[app]) removePass(store, app);
    save(store);
  }));
  if (runtime) {
    const closing = runtime; runtime = null; runtimePort = 0;
    closingProxy = closing.close();
  }
}
export async function waitAgentProxyClosed() { await closingProxy; }

/*
 * 还原配置备份（0.3.9）：把历史里某次修改「之前」的内容，或 TokenPulse 接管前的原件写回去。
 * 同样走事务（会再记一条历史，所以还原本身也能撤回）；只读保护下也允许，因为这是把东西放回去。
 * 本地路由开着的工具不许还原：路由退出时要按接管快照恢复，中途改掉会对不上。
 */
export function restoreConfigBackup(kind: 'history' | 'original', id: string) {
  return configAllowRestore(() => syncMutation(() => {
    const targets: Array<{ file: string; content: string | null }> = [];
    if (kind === 'history') {
      const entry = readHistory(id);
      if (!entry) throw new Error('找不到这份备份，可能已经被新的备份挤掉了');
      for (const change of entry.files) targets.push({ file: change.file, content: change.before });
    } else {
      const original = listOriginals().find((item) => item.id === id);
      if (!original) throw new Error('找不到这份原件');
      targets.push({ file: original.file, content: original.content });
    }
    const store = load();
    for (const target of targets) {
      const app = AGENT_APPS.find((item) => filesForApp(item).some((file) => path.resolve(file) === path.resolve(target.file)));
      if (!app) throw new Error('这份备份的文件不在当前的工具配置位置，不能自动还原：' + target.file);
      if (store.proxy.apps[app]) throw new Error(AGENT_LABEL[app] + ' 的本地路由正开着，请先关闭路由再还原');
      if (store.pass.apps[app]) throw new Error(AGENT_LABEL[app] + ' 的透明转发正开着，请先关闭透明转发再还原');
    }
    for (const target of targets) configWrite(target.file, target.content);
    configNotice = '已还原。TokenPulse 会把还原后的配置当作外部修改，不会自动覆盖；需要切换时请明确点击启用。';
    return targets.length;
  }));
}

/*
 * 配置被改走的检测（0.3.10）。
 * TokenPulse 切换过的工具，配置又不再指向 TokenPulse 设好的供应商 / 本地路由时报告出来，由界面提醒用户、给「切回」按钮。
 * 常见原因：Grok 继续旧会话时换回那个会话记住的模型并写回 [models].default；CC Switch 等工具改了配置；用户手动改。
 * 只读，不写任何文件；只比较「现在连的是谁」（地址 / 密钥 / 模型），工具自己改其他设置（权限、主题）不算。
 */
export type AgentDrift = { app: AgentApp; mode: 'route' | 'direct'; expectedId: string; expectedName: string; liveName: string; key: string };
export function agentBusy() { return mutationPending; }
/**
 * 体检（0.3.55）：工具配置还指着 TokenPulse 的本地地址（本地路由或透明转发），这个工具的路由 / 转发却没在跑——
 * 比如 TokenPulse 被强制结束、没来得及还原。工具这时连不上。只检测，不改任何文件。
 */
export function localRouteLeftovers(): { app: AgentApp; kind: "route" | "pass"; url: string }[] {
  const store = load();
  const out: { app: AgentApp; kind: "route" | "pass"; url: string }[] = [];
  for (const app of AGENT_APPS) {
    try {
      const marker = liveMarker(app);
      if (marker?.managed && !(store.proxy.apps[app] && runtime)) out.push({ app, kind: "route", url: marker.base });
    } catch { /* 读不了的配置不报 */ }
  }
  for (const app of PASS_APPS) {
    try {
      const raw = passRaw(app);
      if (raw && isPassUrl(raw) && !(store.pass.apps[app] && runtime)) out.push({ app, kind: "pass", url: raw });
    } catch { /* 读不了的配置不报 */ }
  }
  return out;
}
/** 号池里的官方账号 id（「后台账号少查一点」开着时它们也算在用，号池排序要新的额度）。读不了配置返回空。 */
export function poolAccountIds(): string[] {
  try {
    return load().providers.flatMap((provider) => provider.pool?.members.filter((member) => member.type === "account").map((member) => member.id) ?? []);
  } catch {
    return [];
  }
}
/** 这个工具现在用的是不是它自己的官方登录（直连、透明转发，或者本地路由到官方登录）。第三方供应商 / 号池不算。 */
export function usesOfficialLogin(app: AgentApp) {
  const store = load();
  return byId(store, currentId(store, app))?.official === true;
}
export function agentDrift(): AgentDrift[] {
  if (mutationPending || !fs.existsSync(storeFile())) return [];
  const store = load();
  const out: AgentDrift[] = [];
  for (const app of AGENT_APPS) {
    try {
      const routed = !!store.proxy.apps[app];
      const expectedId = routed ? store.route[app] || '' : store.direct[app] || '';
      const expected = byId(store, expectedId);
      if (!expected || !store.owned[app]) continue; // TokenPulse 没在这个工具上切换过
      let drifted = false;
      if (routed) drifted = !!store.restore[app] && !proxyIsOurs(app);
      else if (app === 'desktop') {
        const applied = readObject(path.join(desktopDir(), 'configLibrary', '_meta.json')).appliedId === DESKTOP_PROFILE_ID;
        drifted = expected.official ? false : !applied;
      } else if (expected.official) drifted = !!endpointFromLive(app)?.baseUrl && !liveMarker(app)?.managed;
      else drifted = matchLive(store, app) !== expected.id;
      if (!drifted) continue;
      const liveId = matchLive(store, app);
      const live = endpointFromLive(app);
      const liveName = byId(store, liveId)?.name
        || (app === 'grok' ? grokDefaultName() : '')
        || (live?.baseUrl ? `${live.model || '未知模型'}（${hostOf(live.baseUrl)}）` : live?.model || '工具自己的配置');
      const key = app + ':' + (routed ? 'route' : 'direct') + ':' + expected.id + ':' + crypto.createHash('sha1').update(filesForApp(app).map((file) => configRead(file) ?? '').join('\u0000')).digest('hex').slice(0, 16);
      out.push({ app, mode: routed ? 'route' : 'direct', expectedId: expected.id, expectedName: expected.name, liveName, key });
    } catch { /* 读不了的配置不报 */ }
  }
  return out;
}
function hostOf(url: string) { try { return new URL(url).host; } catch { return url; } }
function grokDefaultName() {
  const blocks = parseToml(readText(grokFile()));
  const models = blocks.find((block) => block.header && headerName(block.header) === 'models');
  const value = models ? readKey(models.lines, 'default') : null;
  return value || '';
}
/** 切换成功时顺带说明各工具的坑：Grok 继续旧会话会换回旧模型。 */
function resumeHint(app: AgentApp) {
  if (app === "pi") return "。提示：新会话使用新供应商；旧会话请在 /model 中重新选择模型";
  if (app === "grok") return "。提示：Grok 继续旧会话时会换回那个会话记住的模型，请新开会话，或在会话里输入 /model " + GROK_TABLE;
  if (app === "deepseek") return "。提示：只对新会话生效，已经打开的会话仍用它自己记住的模型";
  return "";
}

export async function importCcProviders() { return syncMutation(() => importCcProvidersImpl()); }
function importCcProvidersImpl() {
  const file = process.env.AGENT_SWITCH_CC_DB || ccSwitchDbPath();
  if (!fs.existsSync(file)) return { found: false, added: 0, skipped: 0 };
  const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (file: string, opts?: { readOnly?: boolean }) => { prepare: (sql: string) => { all: () => unknown[] }; close: () => void } };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare("SELECT id, app_type, name, settings_config, category, notes, sort_index, meta FROM providers").all() as Record<string, unknown>[];
    const store = load();
    let added = 0;
    let skipped = 0;
    for (const row of rows) {
      const app = row.app_type === "grokbuild" ? "grok" : row.app_type;
      if (!isAgentApp(app)) { skipped += 1; continue; }
      const id = `cc:${app}:${String(row.id)}`;
      if (byId(store, id)) { skipped += 1; continue; }
      let settings: unknown = {};
      let meta: Record<string, unknown> = {};
      try { settings = JSON.parse(String(row.settings_config || "{}")); } catch { skipped += 1; continue; }
      try { meta = asObj(JSON.parse(String(row.meta || "{}"))); } catch { meta = {}; }
      // 用户不用 Gemini：接口格式是 Gemini 的供应商不导入
      if (str(meta.apiFormat) === "gemini") { skipped += 1; continue; }
      let provider: Provider;
      try {
        provider = providerFromSettings(id, app, String(row.name || "未命名"), settings, meta, String(row.category || ""), String(row.notes || ""));
      } catch {
        skipped += 1;
        continue;
      }
      provider.sort = Number(row.sort_index) || nextSort(store, app);
      store.providers.push(provider);
      added += 1;
    }
    save(store);
    return { found: true, added, skipped };
  } finally {
    db.close();
  }
}

export function importCurrent(app: AgentApp) { return syncMutation(() => importCurrentImpl(app)); }
function importCurrentImpl(app: AgentApp) {
  const store = load();
  const snapped = snapshotLive(app);
  if (!snapped) throw new Error("当前配置里没有可保存的第三方地址。指向本地路由的配置不会当成供应商。");
  const same = store.providers.find((item) => item.app === app && item.endpoint && snapped.endpoint && normalizeUrl(item.endpoint.baseUrl) === normalizeUrl(snapped.endpoint.baseUrl) && item.endpoint.apiKey === snapped.endpoint.apiKey && item.endpoint.model === snapped.endpoint.model);
  if (same) return same.id;
  snapped.sort = nextSort(store, app);
  store.providers.push(snapped);
  save(store);
  return snapped.id;
}

export async function listProviderModels(input: unknown) {
  const body = asObj(input);
  const existing = str(body.id) ? byId(load(), str(body.id)) : undefined;
  const baseUrl = str(body.baseUrl).trim() || existing?.endpoint?.baseUrl || "";
  const apiKey = str(body.apiKey).trim() || existing?.endpoint?.apiKey || "";
  if (!baseUrl) throw new Error("先填写请求地址");
  const models = await fetchUpstreamModels(baseUrl, apiKey);
  if (!models.length) throw new Error("供应商没有返回模型");
  return models;
}

/*
 * 号池的「获取模型」：号池没有自己的地址和密钥，挨个问成员。
 * - API Key 供应商：和供应商编辑页一样问它的 /v1/models；
 * - 官方 Claude 账号：用这个账号的 OAuth 令牌问 Anthropic 的 /v1/models（和本地路由转发时同一把令牌）。
 *   令牌过期就跳过，不替它续期。Codex、Grok 的官方账号没有能用的模型列表接口，跳过并说明。
 * 号池轮换着用成员，所以合并时记下每个模型几个成员能用：全员可用的排前面，只有部分成员有的会在界面上标出来。
 * members 可以是编辑页里还没保存的成员；没传就用已保存号池的。
 */
export type PoolModelReport = {
  models: { id: string; members: number }[];
  members: { name: string; ok: boolean; count?: number; error?: string }[];
  total: number;
};
export async function listPoolModels(input: unknown): Promise<PoolModelReport> {
  const body = asObj(input);
  const store = load();
  const saved = str(body.id) ? byId(store, str(body.id)) : undefined;
  const app = isAgentApp(body.app) ? body.app : saved?.app;
  if (!app) throw new Error("请选择一个工具");
  const raw = Array.isArray(body.members) ? body.members : saved?.pool?.members || [];
  const members = raw.map((item) => asObj(item)).filter((item) => (item.type === "account" || item.type === "provider") && str(item.id)).slice(0, 50);
  if (!members.length) throw new Error("先在「成员」里加入账号或供应商");
  const spec = POOL_OFFICIAL[app];
  const accounts = readOfficialAccountStore().accounts;
  const asks = members.map(async (member): Promise<{ name: string; ok: boolean; models?: string[]; error?: string }> => {
    if (member.type === "provider") {
      const item = byId(store, str(member.id));
      if (!item?.endpoint || item.pool || item.app !== app) return { name: item?.name || "已删除的供应商", ok: false, error: "找不到这个供应商" };
      try { return { name: item.name, ok: true, models: await fetchUpstreamModels(item.endpoint.baseUrl, item.endpoint.apiKey) }; }
      catch (error) { return { name: item.name, ok: false, error: error instanceof Error ? error.message : String(error) }; }
    }
    const account = accounts.find((row) => row.id === str(member.id) && !row.hidden);
    const name = account ? account.alias || account.email || account.label || "官方账号" : "找不到的官方账号";
    if (!account || !spec || account.kind !== spec.kind) return { name, ok: false, error: "找不到这个官方账号" };
    if (spec.auth !== "claude-oauth") return { name, ok: false, error: "这家的官方账号没有可用的模型列表接口" };
    const { credential, expired } = resolveAccountCredential(account);
    if (!credential?.token || expired) return { name, ok: false, error: "登录已过期，先在 Claude Code 里用一次或重新登录" };
    // AGENT_SWITCH_POOL_BASE 只给自动化测试用：和 poolTargets 一样把官方接口换成本机假上游
    const base = process.env.AGENT_SWITCH_POOL_BASE ? `${process.env.AGENT_SWITCH_POOL_BASE}/${app}` : spec.baseUrl;
    try { return { name, ok: true, models: await fetchUpstreamModels(base, credential.token, "claude-oauth") }; }
    catch (error) { return { name, ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  const results = await Promise.all(asks);
  const count = new Map<string, number>();
  for (const result of results) for (const id of new Set(result.models || [])) count.set(id, (count.get(id) || 0) + 1);
  const answered = results.filter((result) => result.ok).length;
  // 一个都没问到也照样返回：界面按成员列出原因
  // 稳定排序：先按几个成员有，同样多的保持上游给的顺序（官方是从新到旧）
  const models = [...count].map(([id, n], index) => ({ id, members: n, index })).sort((a, b) => b.members - a.members || a.index - b.index).map(({ id, members: n }) => ({ id, members: n }));
  return { models, members: results.map((result) => ({ name: result.name, ok: result.ok, ...(result.ok ? { count: result.models?.length || 0 } : { error: result.error }) })), total: answered };
}

export function probeProvider(id: string) {
  const provider = must(load(), id);
  if (!provider.endpoint) return Promise.resolve({ ok: false, error: "官方登录由工具自己连接，这里不探测" });
  if (provider.pool) return Promise.resolve({ ok: false, error: "号池按成员分别转发，请在号池详情里看各成员的状态" });
  return probeUrl(provider.endpoint.baseUrl);
}

export async function resetAgentSwitchForTests() {
  if (!process.env.TOKENPULSE_DATA_DIR) throw new Error("只能在测试数据目录里重置");
  await stopProxy();
  await closingProxy;
  configNotice = "";
  circuits.clear();
  poolCursor.clear();
  memberStats.clear();
  logs = [];
  const file = storeFile();
  if (fs.existsSync(file)) fs.unlinkSync(file);
  const logFile = dataFile("agent-switch-log.json");
  if (fs.existsSync(logFile)) fs.unlinkSync(logFile);
}

function must(store: Store, id: string) {
  const provider = byId(store, id);
  if (!provider) throw new Error("找不到这个供应商");
  return provider;
}

function officialOf(store: Store, app: AgentApp) {
  return store.providers.find((item) => item.app === app && item.official) || {
    id: `official-${app}`, app, name: AGENT_LABEL[app], official: true, locked: false, notes: "", sort: 0, failover: false, createdAt: 0, endpoint: null, apiKeyField: "ANTHROPIC_AUTH_TOKEN" as const, extra: {}, slots: [], desktopMode: "direct" as const, contextWindow: null, thinking: { supportsThinking: false, supportsEffort: false }, supportsImage: true,
  };
}

function captureDirect(store: Store, app: AgentApp) {
  const matched = matchLive(store, app);
  if (matched) { store.direct[app] = matched; return; }
  const snapped = snapshotLive(app);
  if (snapped) { store.providers.push(snapped); store.direct[app] = snapped.id; }
  else store.direct[app] = officialOf(store, app).id;
}
function matchLive(store: Store, app: AgentApp) {
  const endpoint = endpointFromLive(app);
  if (!endpoint || endpoint.apiKey === PROXY_MANAGED) return '';
  const matches = store.providers.filter(p => p.app === app && p.endpoint && normalizeUrl(p.endpoint.baseUrl) === normalizeUrl(endpoint.baseUrl)
    && p.endpoint.apiKey === endpoint.apiKey && p.endpoint.upstream === endpoint.upstream
    && (p.endpoint.model === endpoint.model || p.slots.some(slot => slot.model === endpoint.model.replace(/\s*\[1m\]$/i, ''))));
  return matches.find(p => p.id === store.direct[app])?.id || (matches.length === 1 ? matches[0].id : '');
}
function normalizeUrl(url: string) {
  try { const parsed = new URL(url); parsed.pathname = parsed.pathname.replace(/\/+$/, ''); return parsed.toString().replace(/\/+$/, ''); }
  catch { return url.trim().replace(/\/+$/, ''); }
}

async function ensureProxy() {
  if (runtime) return runtimePort;
  // 预览（只算改动给用户确认）时不真的起本地路由
  if (configPreviewing()) return load().proxy.port;
  await closingProxy;
  const store = load();
  const started = startAgentProxy({
    host: "127.0.0.1",
    port: store.proxy.port,
    targets: targetsFor,
    log: pushLog,
    fail: (id) => {
      const row = circuits.get(id) || { fails: 0, until: 0 };
      row.fails += 1;
      if (row.fails >= 3) row.until = Date.now() + 60_000;
      circuits.set(id, row);
    },
    succeed: (id) => circuits.set(id, { fails: 0, until: 0 }),
    open: (id) => (circuits.get(id)?.until || 0) > Date.now(),
    pass: passUpstream,
  });
  try {
    runtimePort = await started.listen();
  } catch (error) {
    throw new Error(`本地路由没有监听到 ${store.proxy.port}：${error instanceof Error ? error.message : "端口被占用"}`);
  }
  runtime = started;
  return runtimePort;
}

async function stopProxy() {
  if (!runtime || configPreviewing()) return;
  const closing = runtime;
  runtime = null;
  runtimePort = 0;
  await closing.close();
}

function targetsFor(app: AgentApp): ProxyTarget[] {
  const store = load();
  const active = byId(store, store.route[app]);
  const backups = store.providers
    .filter((item) => item.app === app && item.failover && item.id !== active?.id && item.endpoint && !item.official && !item.locked && !item.pool)
    .sort((a, b) => a.sort - b.sort);
  const seen = new Set<string>();
  return [active, ...backups].flatMap((item) => {
    if (!item?.endpoint?.baseUrl || item.official) return [];
    return item.pool ? poolTargets(store, item) : [plainTarget(item)];
  }).filter((target) => !seen.has(target.id) && !!seen.add(target.id));
}
/** Grok 供应商：模型那一行选的默认思考等级，由本地路由在转发时补上。 */
function grokEffort(item: Provider) {
  if (item.app !== "grok") return {};
  const effort = (item.slots.find((slot) => slot.model && slot.defaultReasoningLevel) || item.slots.find((slot) => slot.defaultReasoningLevel))?.defaultReasoningLevel || "";
  return GROK_EFFORTS.includes(effort) ? { reasoningEffort: effort } : {};
}
function plainTarget(item: Provider): ProxyTarget {
  return { ...grokEffort(item), id: item.id, name: item.name, upstream: item.endpoint!.upstream, baseUrl: item.endpoint!.baseUrl, apiKey: item.endpoint!.apiKey, model: item.endpoint!.model, modelMap: item.app === "desktop" ? desktopModelMap(item.slots, "map") : undefined, requestHeaders: item.requestHeaders, requestBody: item.requestBody };
}
/**
 * 号池展开成一串目标：轮询时每个请求从下一个成员开始，其余成员依次排在后面当作这次请求的备选；
 * 用满再换（fill-first）总是从第一个能用的开始。凭据过期 / 找不到的官方账号直接跳过；
 * 连续失败被熔断的成员由路由自己跳过（open）。
 */
function poolTargets(store: Store, pool: Provider): ProxyTarget[] {
  const spec = POOL_OFFICIAL[pool.app];
  if (!pool.pool || (!spec && pool.app !== "deepseek")) return [];
  const accounts = readOfficialAccountStore().accounts;
  const members = pool.pool.members.flatMap((member): ProxyTarget[] => {
    const id = memberTargetId(pool, member);
    if (member.type === "provider") {
      const item = byId(store, member.id);
      if (!item?.endpoint || item.official || item.locked || item.pool || item.app !== pool.app) return [];
      return [{ ...plainTarget(item), id, name: `${pool.name} · ${item.name}`, pool: true, poolId: pool.id, ...(pool.pool?.reasoningEffort ? { reasoningEffort: pool.pool.reasoningEffort } : {}) }];
    }
    if (!spec) return [];
    const account = accounts.find((row) => row.id === member.id && row.kind === spec.kind && !row.hidden);
    if (!account) return [];
    const { credential, expired } = resolveAccountCredential(account);
    if (!credential?.token || expired) return [];
    return [{
      // AGENT_SWITCH_POOL_BASE 只给自动化测试用：把官方接口换成本机假上游
      id, name: `${pool.name} · ${account.alias || account.email || account.label}`, upstream: NATIVE_UPSTREAM[pool.app], baseUrl: process.env.AGENT_SWITCH_POOL_BASE ? `${process.env.AGENT_SWITCH_POOL_BASE}/${pool.app}` : spec.baseUrl, apiKey: credential.token,
      model: "", requestHeaders: pool.requestHeaders, requestBody: pool.requestBody, auth: spec.auth, accountId: credential.accountId, officialAccount: account.id, pool: true, poolId: pool.id, ...(pool.pool?.reasoningEffort ? { reasoningEffort: pool.pool.reasoningEffort } : {}),
    }];
  });
  const strategy = pool.pool.strategy;
  if (!members.length) return members;
  if (strategy === "fill-first") return spentLast(members);
  if (strategy === "reset-first" || strategy === "most-left") {
    const now = Date.now();
    const rate = poolWeekRate(pool.pool.members.filter((member) => member.type === "account").map((member) => member.id), now);
    const order = orderPool(strategy, members.map((target) => candidateOf(target.id, target.officialAccount)), poolCurrent.get(pool.id), now, rate);
    return order.map((item) => members.find((target) => target.id === item.id)!);
  }
  const start = (poolCursor.get(pool.id) ?? 0) % members.length;
  poolCursor.set(pool.id, start + 1);
  return spentLast([...members.slice(start), ...members.slice(0, start)]);
}
/*
 * 轮询和用满再换也跳过已经用完的官方账号（0.3.48）：查到的额度剩不到 1%，或者刚回过 429 / 402（Grok 额度用完回 402）。
 * 只是排到最后、不删：其他成员都不行时还会试它，额度恢复后自动回到轮换里。
 */
function spentLast(members: ProxyTarget[]) {
  const now = Date.now();
  const out = members.filter((target) => !target.officialAccount || !spent(candidateOf(target.id, target.officialAccount), now));
  return [...out, ...members.filter((target) => !out.includes(target))];
}
/** 号池成员在 pool-order.ts 里的样子：官方账号带上最近一次额度，API Key 供应商没有额度。 */
function candidateOf(targetId: string, account?: string) {
  return account
    ? { id: targetId, type: "account" as const, quota: accountQuota(account), limitedAt: poolLimited.get(targetId) }
    : { id: targetId, type: "provider" as const, quota: null };
}

function pushLog(entry: ProxyLog) {
  entry.id = crypto.randomUUID();
  // 号池成功交给了某个官方账号：记进路由账本，统计用量时归到这个账号名下（见 route-ledger.ts）
  if (entry.account && !entry.error && entry.status < 400 && POOL_OFFICIAL[entry.app]) appendRoute({ at: entry.at, kind: POOL_OFFICIAL[entry.app]!.kind, account: entry.account, responseId: entry.responseId });
  // 每一次转发都永久记下来（按月分文件，见 route-ledger.ts）：以后能回头看当时是怎么转发的
  appendRouteLog(entry);
  // 按额度排的号池：记下这次是谁接的；官方账号回 429 就先排到后面，等下一次查到它的额度
  if (entry.poolId && !entry.pass) {
    if (!entry.error && entry.status < 400) { poolCurrent.set(entry.poolId, entry.providerId); poolLimited.delete(entry.providerId); }
    else if ((entry.status === 429 || entry.status === 402) && entry.providerId.startsWith(entry.poolId + "@")) poolLimited.set(entry.providerId, entry.at);
  }
  const stats = memberStats.get(entry.providerId) ?? { requests: 0, ok: 0, lastAt: 0, lastStatus: 0 };
  stats.requests += 1; if (!entry.error) stats.ok += 1; stats.lastAt = entry.at; stats.lastStatus = entry.status;
  memberStats.set(entry.providerId, stats);
  logs = [entry, ...logs].slice(0, 80);
  try { writeJson(dataFile("agent-switch-log.json"), logs); } catch { /* 日志写失败不影响转发 */ }
}

function proxyBase(app: AgentApp, port: number) {
  const host = `http://127.0.0.1:${port}`;
  if (app === "claude" || app === "desktop") return `${host}/${app}`;
  if (app === "codex") return `${host}/codex/v1`;
  return `${host}/${app}/v1`;
}

function applyProxy(app: AgentApp) {
  const store = load();
  const provider = byId(store, store.route[app]);
  if (!provider?.endpoint) throw new Error("本地路由还没有选定供应商");
  if (provider.pool && app !== "deepseek" && !POOL_OFFICIAL[app]) throw new Error("Claude 桌面端不支持号池");
  const port = runtimePort || store.proxy.port;
  if (app === "claude") writeClaude(store, provider, proxyBase(app, port), PROXY_MANAGED, true);
  else if (app === "desktop") writeDesktop(provider, proxyBase(app, port), PROXY_MANAGED, true);
  else if (app === "codex") writeCodex(store, provider, proxyBase(app, port), PROXY_MANAGED, true);
  else if (app === "deepseek") writeDeepseek(provider, proxyBase(app, port), PROXY_MANAGED, true);
  else if (app === "pi") writePi(store, provider, proxyBase(app, port), PROXY_MANAGED, true);
  else writeGrok(provider, proxyBase(app, port), PROXY_MANAGED, true);
  store.owned[app] = snapshotFiles(app); store.proxyWritten[app] = snapshotFiles(app);
  save(store);
}

function applyDirect(provider: Provider) {
  // 号池没有自己的地址和密钥，绝不能直连写进工具配置
  if (provider.pool) throw new Error("号池只能经本地路由使用");
  const store = load();
  // Grok 透明转发写的那几行 writeGrok 不会清，先拿掉（是官方登录的话下面会再加回去）
  if (provider.app === "grok" && store.pass.apps.grok) writePass("grok", null);
  if (provider.app === "claude") writeClaude(store, provider, provider.endpoint?.baseUrl || "", provider.endpoint?.apiKey || "", false);
  else if (provider.app === "desktop") writeDesktop(provider, provider.endpoint?.baseUrl || "", provider.endpoint?.apiKey || "", false);
  else if (provider.app === "codex") writeCodex(store, provider, provider.endpoint?.baseUrl || "", provider.endpoint?.apiKey || "", false);
  else if (provider.app === "deepseek") writeDeepseek(provider, provider.endpoint?.baseUrl || "", provider.endpoint?.apiKey || "", false);
  else if (provider.app === "pi") writePi(store, provider, provider.endpoint?.baseUrl || "", provider.endpoint?.apiKey || "", false);
  else writeGrok(provider, provider.endpoint?.baseUrl || "", provider.endpoint?.apiKey || "", false);
  // 透明转发开着：切到第三方供应商就关掉；重新写了一遍官方登录的配置（把那一行也清掉了）就再加回去
  if (isPassApp(provider.app) && store.pass.apps[provider.app]) {
    delete store.pass.before[provider.app]; delete store.pass.written[provider.app];
    if (provider.official) applyPass(store, provider.app); else store.pass.apps[provider.app] = false;
  }
  store.owned[provider.app] = snapshotFiles(provider.app);
  save(store);
}

const PI_PROVIDER = "tokenpulse_route";
const PI_IMAGE_FIX = "pi 模型缺少图片输入声明";
function piFiles() { return [path.join(piDir(), "models.json"), path.join(piDir(), "settings.json")]; }
function piApi(upstream: Upstream) { return upstream === "anthropic" ? "anthropic-messages" : upstream === "openai-responses" ? "openai-responses" : "openai-completions"; }
// pi 支持 !command 和 $ENV；这里输入的是字面密钥/请求头，不能当命令或环境引用执行。
function piLiteral(value: string) { return value.replace(/\$/g, () => "$$").replace(/^!/, "$!"); }
function writePi(store: Store, provider: Provider, baseUrl: string, apiKey: string, proxy: boolean) {
  const [modelsFile, settingsFile] = piFiles();
  const models = readObject(modelsFile), settings = readObject(settingsFile);
  if (models.providers !== undefined && (!models.providers || typeof models.providers !== "object" || Array.isArray(models.providers))) throw new Error("pi providers 格式不正确，已停止写入");
  const providers = asObj(models.providers);
  if (provider.official) {
    if (!store.piDefaults) return;
    // 只撤销本软件的默认选择，保留用户后来在 pi 中选择的新默认值。
    if (settings.defaultProvider === PI_PROVIDER) {
      for (const [key, value] of [["defaultProvider", store.piDefaults.provider], ["defaultModel", store.piDefaults.model]] as const) {
        if (value === undefined) delete settings[key]; else settings[key] = value;
      }
    }
    delete providers[PI_PROVIDER];
    delete store.piDefaults;
  } else {
    const auth = readJson<Record<string, unknown> | null>(path.join(piDir(), "auth.json"), null);
    if (auth && Object.hasOwn(auth, PI_PROVIDER)) throw new Error("pi 中已有同名 tokenpulse_route 登录，请先改名以免误用凭据");
    if (!store.piDefaults) {
      if (Object.hasOwn(providers, PI_PROVIDER)) throw new Error("pi 中已有同名 tokenpulse_route 供应商，请先改名以免覆盖");
      store.piDefaults = { provider: settings.defaultProvider, model: settings.defaultModel };
    }
    providers[PI_PROVIDER] = {
      baseUrl, api: piApi(proxy ? "openai-chat" : provider.endpoint!.upstream), apiKey: piLiteral(apiKey),
      ...(proxy || !Object.keys(provider.requestHeaders).length ? {} : { headers: Object.fromEntries(Object.entries(provider.requestHeaders).map(([key, value]) => [key, piLiteral(value)])) }),
      models: [{ id: provider.endpoint!.model, name: provider.name, reasoning: provider.thinking.supportsThinking,
        input: provider.supportsImage === false ? ["text"] : ["text", "image"], ...(provider.contextWindow ? { contextWindow: provider.contextWindow } : {}) }],
    };
    settings.defaultProvider = PI_PROVIDER;
    settings.defaultModel = provider.endpoint!.model;
  }
  models.providers = providers;
  writeObject(modelsFile, models);
  writeObject(settingsFile, settings);
}

function writeClaude(store: Store, provider: Provider, baseUrl: string, apiKey: string, proxy: boolean) {
  const file = claudeFile();
  const doc = readObject(file);
  if (doc.env !== undefined && (!doc.env || typeof doc.env !== "object" || Array.isArray(doc.env))) throw new Error("Claude env 格式不正确，已停止写入");
  const env = asObj(doc.env);
  for (const key of Object.keys(env)) if (claudeFloor(key)) delete env[key];
  const previous = store.exclusive.claude || {};
  for (const [key, value] of Object.entries(previous)) if (env[key] === value) delete env[key];
  const exclusive: Record<string, string | number | boolean> = {};
  if (!provider.official) {
    for (const [key, value] of Object.entries(provider.extra)) if (CLAUDE_EXCLUSIVE.has(key)) exclusive[key] = value;
    if (baseUrl) env.ANTHROPIC_BASE_URL = baseUrl;
    if (apiKey) env[provider.apiKeyField] = apiKey;
    Object.assign(env, claudeRoleEnv(provider.slots, provider.endpoint?.model || ""));
    if (proxy) {
      // 本地路由下保留代理写入的地址与占位密钥，避免 envOverrides 把流量绕开本机代理
      for (const [key, value] of Object.entries(provider.envOverrides)) {
        if (key !== "ANTHROPIC_BASE_URL" && key !== "ANTHROPIC_AUTH_TOKEN" && key !== "ANTHROPIC_API_KEY") env[key] = value;
      }
    } else {
      Object.assign(env, provider.envOverrides);
      for (const [key, value] of Object.entries(provider.extra)) if (claudeFloor(key) && !secretKey(key)) env[key] = value;
    }
  }
  Object.assign(env, exclusive);
  doc.env = env;
  for (const key of CLAUDE_TOP) delete doc[key];
  if (!provider.official && provider.endpoint?.model) doc.model = provider.endpoint.model;
  writeObject(file, doc);
  store.exclusive.claude = exclusive;
}

/*
 * 0.3.26：Codex 的每个对话都记着创建时的 model_provider（config.toml 里那张表的名字）。打开旧对话时这张表
 * 不在了，Codex 就报「Model provider 'custom' not found」，对话看不了也接不下去。常见的两种：
 * - 以前用别的工具配的中转站（表名多半是 custom），后来那张表被删了；
 * - 用 TokenPulse 的供应商（表名 tokenpulse_route）聊过，之后切回了官方登录，这张表被清掉了。
 * 这里把本机对话里出现过、配置里又没有的名字补成一张表：正在用 TokenPulse 的供应商时指向同一个地址
 * （旧对话可以接着聊，走的是现在这家）；用官方登录时是一张走官方登录的表。
 * 只管自己补的表（name 是 CODEX_LEGACY_NAME）：每次重写，用不着了就删；别人写的同名表不动。
 */
const CODEX_LEGACY_NAME = "TokenPulse (earlier chats)";
const CODEX_LEGACY_FIX = "Codex 旧对话用到的供应商配置（缺了会打不开旧对话）";
const CODEX_PROVIDER_KEYS = ["name", "base_url", "wire_api", "experimental_bearer_token", "requires_openai_auth", "supports_websockets"];
const CODEX_BUILTIN_PROVIDERS = new Set(["openai", "ollama", "lmstudio", "oss"]);
/** 本机 Codex 对话里出现过的 model_provider。只读每个文件开头 16 KB，并按 size + mtimeMs 缓存，避免重复随机读盘。 */
const codexProviderCache = new Map<string, { size: number; mtimeMs: number; provider: string }>();
function codexSessionProviders(): string[] {
  const names = new Set<string>(), seen = new Set<string>();
  let buffer: Buffer | null = null;
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (depth < 6) walk(file, depth + 1); continue; }
      if (!entry.name.endsWith(".jsonl")) continue;
      seen.add(file);
      let stat: fs.Stats;
      try { stat = fs.statSync(file); } catch { continue; }
      const cached = codexProviderCache.get(file);
      if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
        if (cached.provider) names.add(cached.provider);
        continue;
      }
      let fd: number | null = null;
      let provider = "";
      try {
        buffer ??= Buffer.allocUnsafe(16 * 1024);
        fd = fs.openSync(file, "r");
        const found = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8").match(/"model_provider"\s*:\s*"([^"\\]{1,64})"/);
        if (found) provider = found[1];
      } catch { /* 读不了的文件跳过 */ }
      finally { if (fd != null) try { fs.closeSync(fd); } catch { /* 忽略 */ } }
      codexProviderCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, provider });
      if (provider) names.add(provider);
    }
  };
  const home = path.dirname(codexFile());
  walk(path.join(home, "sessions"), 0); walk(path.join(home, "archived_sessions"), 0);
  const homePrefix = path.resolve(home) + path.sep;
  for (const key of codexProviderCache.keys()) {
    if (key.startsWith(homePrefix) && !seen.has(key)) codexProviderCache.delete(key);
  }
  while (codexProviderCache.size > 10_000) {
    const oldest = codexProviderCache.keys().next();
    if (oldest.done) break;
    codexProviderCache.delete(oldest.value);
  }
  return [...names].sort();
}
/** 返回有没有改动。 */
function syncCodexLegacyProviders(blocks: Block[]) {
  const before = stringifyToml(blocks);
  const header = (name: string) => tableName("model_providers", name);
  for (const block of [...blocks]) {
    if (!block.header || !/^model_providers\./.test(headerName(block.header)) || readKey(block.lines, "name") !== CODEX_LEGACY_NAME) continue;
    replaceTable(blocks, headerName(block.header), null);
  }
  // 照抄「现在生效的那张表」，不管它叫什么、是谁写的（TokenPulse 的 tokenpulse_route，或别的工具写的 custom）。
  // 这样旧对话接着聊时走的就是现在这家。没有生效的表（官方登录）就补一张走官方登录的。
  const activeName = readKey(blocks[0].lines, "model_provider");
  const active = activeName ? blocks.find((block) => block.header && headerName(block.header) === header(activeName)) : undefined;
  const copied = active && readKey(active.lines, "base_url")
    ? active.lines.filter((line) => line.trim() && !line.trim().startsWith("#") && !/^name\s*=/.test(line.trim()))
    : null;
  for (const name of codexSessionProviders()) {
    if (CODEX_BUILTIN_PROVIDERS.has(name) || blocks.some((block) => block.header && headerName(block.header) === header(name))) continue;
    replaceTable(blocks, header(name), [`name = ${quote(CODEX_LEGACY_NAME)}`, ...(copied ?? ['wire_api = "responses"', "requires_openai_auth = true"])]);
  }
  return stringifyToml(blocks) !== before;
}
/** 读当前的 Codex 配置，补上 / 清理旧对话用的表；有改动才写。返回有没有写。 */
function ensureCodexLegacyProviders() {
  const text = configRead(codexFile());
  if (!text) return false;
  let blocks: Block[];
  try { blocks = parseToml(text); } catch { return false; }
  if (!syncCodexLegacyProviders(blocks)) return false;
  writeText(codexFile(), stringifyToml(blocks));
  return true;
}

function writeCodex(store: Store, provider: Provider, baseUrl: string, apiKey: string, proxy: boolean) {
  const file = codexFile();
  const blocks = parseToml(readText(file));
  const root = blocks[0];
  for (const key of CODEX_TOP) upsertKey(root.lines, key, null);
  const previous = store.exclusive.codex || {};
  for (const key of CODEX_EXCLUSIVE) {
    if (previous[key] !== undefined && readValue(root.lines, key) === previous[key]) upsertKey(root.lines, key, null);
  }
  const tpBlock = blocks.find((block) => block.header && headerName(block.header) === "model_providers.tokenpulse_route");
  if (tpBlock && readKey(tpBlock.lines, "name") === CODEX_LEGACY_NAME) {
    replaceTable(blocks, "model_providers.tokenpulse_route", null);
  }
  for (const key of CODEX_PROVIDER_KEYS) setTableKey(blocks, 'model_providers.tokenpulse_route', key, null);
  const exclusive: Record<string, string | number | boolean> = {};
  if (!provider.official && baseUrl) {
    upsertKey(root.lines, "model_provider", '"tokenpulse_route"');
    const primary = provider.slots.find((slot) => slot.model) || null;
    const modelName = primary?.model || provider.endpoint?.model || "";
    if (modelName) upsertKey(root.lines, "model", quote(modelName));
    const primaryLevels = canonicalLevels(primary?.reasoningLevels || []);
    const effort = primary?.defaultReasoningLevel || primaryLevels[primaryLevels.length - 1];
    if (provider.extra.model_reasoning_effort !== undefined) upsertKey(root.lines, "model_reasoning_effort", quote(provider.extra.model_reasoning_effort));
    if (effort) upsertKey(root.lines, "model_reasoning_effort", quote(effort));
    // 0.3.15：本机的 Codex 试读过这份目录、明确读不了，就不写目录（写了 Codex 整份配置都读取失败，进不了界面）
    // 号池不写单模型目录，避免把官方账号自带的多模型列表和能力覆盖掉
    const catalogJson = provider.pool ? "" : codexCatalogJson(provider);
    if (catalogJson && catalogVerdict(catalogJson) === "rejected") configNotice = CATALOG_REJECTED;
    else if (catalogJson) upsertKey(root.lines, "model_catalog_json", quote(writeCodexCatalog(catalogJson)));
    for (const key of CODEX_EXCLUSIVE) if (provider.extra[key] !== undefined) {
      exclusive[key] = provider.extra[key];
      upsertKey(root.lines, key, quote(provider.extra[key]));
    }
    if (provider.codexFastMode) {
      exclusive.service_tier = "fast";
      upsertKey(root.lines, "service_tier", '"fast"');
    }
    // Codex 已经不支持 wire_api = "chat"（写了整份配置读取失败）。Chat 格式的上游只能经本地路由转换，这里一律写 responses。
    // 本地路由当前仅转发 /pass/... 的 WebSocket，/codex/... 不支持 upgrade；proxy 下显式关闭 supports_websockets 避免先撞 404。
    for (const [key, value] of Object.entries({ name: 'TokenPulse', base_url: baseUrl, wire_api: 'responses', experimental_bearer_token: apiKey, requires_openai_auth: false, ...(proxy ? { supports_websockets: false } : {}) })) {
      setTableKey(blocks, 'model_providers.tokenpulse_route', key, quote(value));
    }
  } else {
    // 切回官方 / 关掉路由时 tokenpulse_route 已清掉 name；若表里仍残留扩展键或外部复制键，留着无 name 的表会让 Codex 报「provider name must not be empty」
    const leftover = blocks.find((block) => block.header && headerName(block.header) === "model_providers.tokenpulse_route");
    if (leftover && readKey(leftover.lines, "name") === null) replaceTable(blocks, "model_providers.tokenpulse_route", null);
  }
  // 切回官方 / 关掉路由后表里一个键都不剩：整张表删掉。空表会让 Codex 报「provider name must not be empty」，进不了界面
  dropEmptyTable(blocks, 'model_providers.tokenpulse_route');
  syncCodexLegacyProviders(blocks);
  writeText(file, stringifyToml(blocks));
  store.exclusive.codex = exclusive;
}

const DS_BEGIN = "# >>> TokenPulse（自动生成，切回官方登录时删除）";
const DS_END = "# <<< TokenPulse";
const DS_REF = "TOKENPULSE_ROUTE";
function deepseekDir() { return path.join(agentHome(), ".dsh"); }
function deepseekPatchFile() { return path.join(deepseekDir(), "cordis.patch.yml"); }
function deepseekCredFile() { return path.join(deepseekDir(), ".credentials.yaml"); }
function deepseekDesktopPatch() { return path.join(deepseekDir(), "profiles", "desktop", "cordis.patch.yml"); }
function yamlQuote(value: string) {
  if (/[\r\n\0-\x1f\x7f]/.test(value)) return JSON.stringify(value);
  if (
    /^[A-Za-z0-9._:/+-]+$/.test(value)
    && !value.endsWith(":")
    && !/^[-+.]/.test(value)
    && !/^(?:true|false|null|yes|no|on|off|y|n|~|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[+-]?\.(?:inf|nan))$/i.test(value)
  ) return value;
  return "'" + value.replace(/'/g, "''") + "'";
}
function yamlUnquote(value: string) {
  const text = value.trim();
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) return text.slice(1, -1).replace(/''/g, "'");
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    try { return String(JSON.parse(text)); } catch { return text.slice(1, -1).replace(/\\"/g, '"'); }
  }
  return text;
}
function deepseekNewline(text: string) { return text.includes("\r\n") ? "\r\n" : "\n"; }
/** 只替换标记之间的那段。标记以外的原文按字节留着。没有标记、又要删时，原文不动。 */
function spliceMarked(text: string, block: string | null) {
  const nl = deepseekNewline(text);
  const start = text.indexOf(DS_BEGIN);
  const end = text.indexOf(DS_END);
  if (start >= 0 && end > start) {
    const before = text.slice(0, start).replace(new RegExp(`(?:${nl === "\r\n" ? "\\r\\n" : "\\n"})+$`), "");
    const after = text.slice(end + DS_END.length).replace(new RegExp(`^(?:${nl === "\r\n" ? "\\r\\n" : "\\n"})+`), "");
    if (!block) {
      if (!before && !after) return "";
      if (!after) return before + nl;
      return before + nl + nl + after.replace(new RegExp(`(?:${nl === "\r\n" ? "\\r\\n" : "\\n"})+$`), "") + nl;
    }
    const parts = [before, block.replace(/\s*$/, "").replace(/\r?\n/g, nl), after].filter((part) => part.length);
    return parts.join(nl + nl).replace(new RegExp(`(?:${nl === "\r\n" ? "\\r\\n" : "\\n"})+$`), "") + nl;
  }
  if (!block) return text;
  if (!text.trim()) return block.endsWith("\n") ? block.replace(/\n/g, nl) : block.replace(/\n/g, nl) + nl;
  const base = text.replace(new RegExp(`(?:${nl === "\r\n" ? "\\r\\n" : "\\n"})+$`), "");
  return base + nl + nl + block.replace(/\n/g, nl).replace(new RegExp(`(?:${nl === "\r\n" ? "\\r\\n" : "\\n"})+$`), "") + nl;
}
function deepseekApi(upstream: Upstream, proxy: boolean) {
  if (proxy || upstream === "openai-chat") return "openai-completions";
  if (upstream === "openai-responses") return "openai-responses";
  return "anthropic-messages";
}
function deepseekBlock(provider: Provider, baseUrl: string, proxy: boolean) {
  const models = [...new Set([...provider.slots.map((slot) => slot.model), provider.endpoint?.model || ""].filter(Boolean))].slice(0, 24);
  if (!models.length || !baseUrl) throw new Error("DeepSeek Harness 的路由需要地址和至少一个模型");
  const api = deepseekApi(provider.endpoint?.upstream || "openai-chat", proxy);
  const lines = [
    DS_BEGIN,
    "- id: llm-pi-ai",
    "  name: '@deepseek-ai/dsh-llm-pi-ai'",
    "  config:",
    "    providers:",
    "      tokenpulse:",
    "        displayName: " + yamlQuote("TokenPulse · " + provider.name.replace(/[\r\n]/g, " ").slice(0, 80)),
    "        api: " + api,
    "        baseURL: " + yamlQuote(baseUrl),
    "        apiKeyEnv: " + DS_REF,
    "        models:",
  ];
  for (const id of models) {
    lines.push("          - id: " + yamlQuote(id), "            name: " + yamlQuote(id));
    if (provider.contextWindow) lines.push("            contextWindow: " + provider.contextWindow);
  }
  lines.push("- id: agent-default-model", "  name: '@deepseek-ai/dsh-agent-default-model'", "  config:", "    provider: tokenpulse", "    model: " + yamlQuote(models[0]), DS_END);
  return lines.join("\n") + "\n";
}
function credentialTopKeys(text: string) {
  const keys: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#") || /^[ \t]/.test(line)) continue;
    const key = /^([A-Za-z_][A-Za-z0-9_-]*):/.exec(line);
    if (key) keys.push(key[1]);
  }
  return keys;
}
/** 在 refs 里写或删 TOKENPULSE_ROUTE。别的行保持原样。重复的顶层键、空的这一行都不落盘。 */
function editCredentialRef(text: string, value: string | null) {
  text = text.replace(/^\uFEFF/, "");
  const nl = deepseekNewline(text);
  const lines = text.length ? text.split(/\r?\n/) : [];
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const keys = credentialTopKeys(lines.join("\n"));
  if (new Set(keys).size !== keys.length) throw new Error("DeepSeek 的凭据文件有重复的顶层键，已停止写入");
  const refsAt = lines.findIndex((line) => /^refs\s*:(?:\s*\{\s*\})?\s*(?:#.*)?$/.test(line));
  const refsEnd = (start: number) => {
    let end = start + 1;
    while (end < lines.length && (!lines[end].trim() || lines[end].trim().startsWith("#") || /^[ \t]/.test(lines[end]))) end++;
    return end;
  };
  if (value == null) {
    if (refsAt >= 0) {
      const end = refsEnd(refsAt);
      const kept = lines.slice(refsAt + 1, end).filter((line) => !/^\s*TOKENPULSE_ROUTE\s*:/.test(line));
      if (kept.some((line) => line.trim() && !line.trim().startsWith("#"))) lines.splice(refsAt + 1, end - refsAt - 1, ...kept);
      else {
        const dropBlank = refsAt > 0 && lines[refsAt - 1] === "";
        lines.splice(dropBlank ? refsAt - 1 : refsAt, end - refsAt + (dropBlank ? 1 : 0));
      }
    }
  } else {
    if (!value.trim()) throw new Error("DeepSeek 的路由密钥不能是空的");
    if (refsAt < 0) {
      if (lines.length) lines.push("");
      lines.push("refs:", "  " + DS_REF + ": " + yamlQuote(value));
    } else {
      if (/^refs\s*:\s*\{\s*\}\s*(?:#.*)?$/.test(lines[refsAt])) lines[refsAt] = "refs:";
      const end = refsEnd(refsAt);
      const body = lines.slice(refsAt + 1, end);
      const existingIndent = body.map((line) => /^([ \t]+)(?!#)[^\s]/.exec(line)?.[1]).find(Boolean) || "  ";
      const row = existingIndent + DS_REF + ": " + yamlQuote(value);
      const next = body.filter((line) => !/^\s*TOKENPULSE_ROUTE\s*:/.test(line));
      next.push(row);
      lines.splice(refsAt + 1, end - refsAt - 1, ...next);
    }
  }
  const out = lines.join(nl);
  const written = credentialTopKeys(out);
  if (new Set(written).size !== written.length) throw new Error("DeepSeek 的凭据文件有重复的顶层键，已停止写入");
  return out ? out.replace(new RegExp(`(?:${nl === "\r\n" ? "\\r\\n" : "\\n"})+$`), "") + nl : "";
}
function deepseekDesktopHasProviders() {
  // 只读用户自己的桌面补丁，用来提醒会不会被盖住。不把它加进可写文件，也就不会改它。
  try {
    return /^- id:\s*llm-pi-ai\s*$/m.test(fs.readFileSync(deepseekDesktopPatch(), "utf8"));
  } catch {
    return false;
  }
}
function writeDeepseek(provider: Provider, baseUrl: string, apiKey: string, proxy: boolean) {
  const official = provider.official || !baseUrl;
  const patch = spliceMarked(readText(deepseekPatchFile()), official ? null : deepseekBlock(provider, baseUrl, proxy));
  const cred = editCredentialRef(readText(deepseekCredFile()), official ? null : apiKey);
  if (!official && (!patch.includes(DS_BEGIN) || !patch.includes("baseURL:") || !patch.includes("model:"))) throw new Error("DeepSeek Harness 的配置没有写完整，已停止写入");
  if (!official && deepseekDesktopHasProviders()) configNotice = [configNotice, "DeepSeek Harness 的桌面配置里已经有自己的供应商。TokenPulse 这一层会盖住它们，切回官方登录后恢复。"].filter(Boolean).join(" ");
  configWrite(deepseekPatchFile(), patch.trim() ? patch : null);
  configWrite(deepseekCredFile(), cred.trim() ? cred : null);
}
function readDeepseekLive(): { baseUrl: string; apiKey: string; model: string; upstream: Upstream } {
  const text = readText(deepseekPatchFile());
  const start = text.indexOf(DS_BEGIN), end = text.indexOf(DS_END);
  const block = start >= 0 && end > start ? text.slice(start, end) : "";
  const field = (name: string) => { const found = new RegExp("^ *" + name + ": *(.+)$", "m").exec(block); return found ? yamlUnquote(found[1]) : ""; };
  const api = field("api");
  const cred = /^[ \t]*TOKENPULSE_ROUTE\s*:\s*(.+)$/m.exec(readText(deepseekCredFile()));
  return {
    baseUrl: field("baseURL"),
    apiKey: cred ? yamlUnquote(cred[1]) : "",
    model: field("model"),
    upstream: api === "openai-responses" ? "openai-responses" : api === "anthropic-messages" ? "anthropic" : "openai-chat",
  };
}

function writeGrok(provider: Provider, baseUrl: string, apiKey: string, _proxy: boolean) {
  const file = grokFile();
  const blocks = parseToml(readText(file));
  for (const key of ['name', 'model', 'base_url', 'api_key', 'api_backend', 'context_window']) setTableKey(blocks, 'model.' + GROK_TABLE, key, null);
  if (provider.official || !baseUrl) {
    const models = blocks.find((block) => block.header && headerName(block.header) === "models");
    if (models && readKey(models.lines, "default") === GROK_TABLE) upsertKey(models.lines, "default", null);
  } else {
    setTableKey(blocks, "models", "default", quote(GROK_TABLE));
    const model = provider.endpoint?.model || "grok";
    for (const [key, value] of Object.entries({ name: 'TokenPulse · ' + provider.name, model, base_url: baseUrl, api_key: apiKey, api_backend: 'responses', ...(provider.contextWindow ? { context_window: provider.contextWindow } : {}) })) {
      setTableKey(blocks, 'model.' + GROK_TABLE, key, quote(value));
    }
    // 同名的自定义表如果把这个 id 换成了另一个型号，Grok 选它时发出去的就是那一个。接管期间让这个 id 表示它自己，退出时还原。
    const own = "model." + tableName(model);
    const foreign = blocks.find((block) => block.header && headerName(block.header) === own);
    const declared = foreign ? (readKey(foreign.lines, "model") || "").trim() : "";
    if (foreign && declared && declared !== model) setTableKey(blocks, own, "model", quote(model));
  }
  dropEmptyTable(blocks, 'model.' + GROK_TABLE);
  const next = stringifyToml(blocks);
  writeText(file, next);
  if (provider.official || !baseUrl) {
    const residuals = grokResidualModels(next);
    if (residuals.length) {
      configNotice = [
        configNotice,
        `检测到 Grok 配置里还有残留的第三方模型表（${residuals.map((item) => item.id).join("、")}），可能劫持对应型号或导致第三方工具误判为 API Key 登录；可在「Grok CLI」页一键清理。`,
      ].filter(Boolean).join(" ");
    }
  }
  if (!provider.official && baseUrl && !configPreviewing()) dismissGrokCampaigns();
}

/**
 * 检测 ~/.grok/config.toml 中残留的非 tokenpulse_route 第三方 [model.*] 表：
 * 只要表里带有 api_key / env_key（会触发 Grok CLI ACP 误判为 xai.api_key 认证）
 * 或非透明转发的第三方 base_url（会劫持内置官方型号），就列出来供界面与体检提示或一键清理。
 */
export function grokResidualModels(text?: string): GrokResidualModel[] {
  const source = text ?? readText(grokFile());
  if (!source.trim()) return [];
  let blocks: Block[];
  try { blocks = parseToml(source); } catch { return []; }
  const out: GrokResidualModel[] = [];
  for (const block of blocks) {
    if (!block.header) continue;
    let name: string;
    try { name = headerName(block.header); } catch { continue; }
    if (!name.startsWith("model.") || name === "model." + GROK_TABLE) continue;
    const raw = name.slice("model.".length);
    const id = raw.startsWith('"') ? unquote(raw) : raw;
    if (!id || tableName("model", id) !== name) continue;
    const baseUrl = notPass(readKey(block.lines, "base_url") || "").trim();
    const hasApiKey = Boolean((readKey(block.lines, "api_key") || "").trim());
    const envVal = readValue(block.lines, "env_key");
    const hasEnvKey = typeof envVal === "string"
      ? Boolean(envVal.trim())
      : Array.isArray(envVal)
        ? envVal.some((item) => typeof item === "string" && Boolean(item.trim()))
        : false;
    if (baseUrl || hasApiKey || hasEnvKey) out.push({ table: name, id, baseUrl, hasApiKey, hasEnvKey });
  }
  return out;
}

/** 只读检查本机 Grok CLI 凭据文件（~/.grok/auth.json）状态，口径与 grokFile() 目录保持一致。 */
export function grokCliAuthState(now = Date.now()): GrokCliAuthState {
  const dir = path.dirname(grokFile());
  if (!fs.existsSync(dir)) return "uninstalled";
  const file = path.join(dir, "auth.json");
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch { return "missing"; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "missing";
  const rows = Object.entries(parsed as Record<string, unknown>)
    .filter(([scopeKey, row]) => !isCursorGrokAuthEntry(scopeKey, row))
    .map(([, row]) => row)
    .filter((row): row is Record<string, unknown> => {
      if (!row || typeof row !== "object") return false;
      const key = (row as Record<string, unknown>).key;
      return typeof key === "string" && Boolean(key.trim());
    });
  if (!rows.length) return "missing";
  const fresh = rows.some((row) => {
    const exp = Date.parse(typeof row.expires_at === "string" ? row.expires_at : "");
    return !Number.isFinite(exp) || exp >= now + 30_000;
  });
  return fresh ? "ok" : "expired";
}

function grokDiagnostic(): GrokDiagnostic {
  try {
    return { residualModels: grokResidualModels(), cliAuth: grokCliAuthState() };
  } catch {
    return { residualModels: [], cliAuth: "uninstalled" };
  }
}

/** 删除一个 TOML 表块，保留紧贴在下一张表上方的注释行。 */
function removeTomlBlock(blocks: Block[], index: number) {
  const [removed] = blocks.splice(index, 1);
  const firstComment = removed.lines.findIndex((line) => line.trim().startsWith("#"));
  if (firstComment >= 0 && index > 0) {
    const trailing = removed.lines.slice(firstComment);
    if (trailing.every((line) => !line.trim() || line.trim().startsWith("#"))) {
      const prev = blocks[index - 1];
      if (prev.lines.length && prev.lines[prev.lines.length - 1] !== "") prev.lines.push("");
      prev.lines.push(...trailing);
    }
  }
}

/** 一键清理 ~/.grok/config.toml 里残留的第三方 [model.*] 表（走配置事务与备份；若 [models].default 指着被删的表也一并清掉）。 */
export function cleanGrokResidualModels() {
  return syncMutation(() => {
    const file = grokFile();
    const text = readText(file);
    const residuals = grokResidualModels(text);
    if (!residuals.length) return { removed: [] as string[], message: "Grok 配置里没有残留的第三方模型表。" };
    const store = load();
    const wasOwned = stillOwned(store, "grok");
    const blocks = parseToml(text);
    const removeTables = new Set(residuals.map((item) => item.table));
    const removePrefixes = residuals.map((item) => item.table + ".");
    const removeIds = new Set(residuals.map((item) => item.id));
    for (let i = blocks.length - 1; i >= 0; i--) {
      const header = blocks[i].header;
      if (!header) continue;
      let name: string;
      try { name = headerName(header); } catch { continue; }
      if (removeTables.has(name) || removePrefixes.some((prefix) => name.startsWith(prefix))) {
        removeTomlBlock(blocks, i);
      }
    }
    const models = blocks.find((block) => block.header && headerName(block.header) === "models");
    if (models) {
      const def = readKey(models.lines, "default");
      if (def && removeIds.has(def)) {
        upsertKey(models.lines, "default", null);
        dropEmptyTable(blocks, "models");
      }
    }
    writeText(file, stringifyToml(blocks));
    if (wasOwned) {
      store.owned.grok = snapshotFiles("grok");
      save(store);
    }
    const ids = residuals.map((item) => item.id);
    return {
      removed: ids,
      message: `已清理 Grok 残留模型表（${ids.join("、")}）。请重新打开 Grok 或第三方工具让配置生效。`,
      restart: true,
    };
  });
}

const CATALOG_REJECTED = '本机的 Codex 读不了 TokenPulse 生成的模型目录（多半是 Codex 更新后格式变了），这次没有写入模型目录：Codex 能正常使用，模型列表和思考等级用它自带的。请更新 TokenPulse。';
const codexCatalogFile = () => path.join(path.dirname(codexFile()), "tokenpulse-model-catalog.json");
/** 这个供应商的 Codex 模型目录（没有填模型就是空串）。 */
function codexCatalogJson(provider: Provider) {
  if (provider.pool) return "";
  const rows = provider.slots.filter((slot) => slot.model);
  if (!rows.length) return "";
  const lookup = loadCodexCatalogLookup(path.dirname(codexFile()));
  return `${JSON.stringify({ models: rows.map((slot, index) => codexCatalogEntry(slot, lookup(slot.model), index, { fastMode: provider.codexFastMode })) }, null, 2)}\n`;
}
function writeCodexCatalog(json: string) {
  const file = codexCatalogFile();
  writeText(file, json);
  return file;
}
/** 写 Codex 配置之前：让本机的 Codex 试读一遍要写的目录（异步，结果记下来给 writeCodex 用）。 */
async function precheckCodex(provider: Provider | null | undefined) {
  if (!provider || provider.app !== "codex" || provider.official) return;
  const json = codexCatalogJson(provider);
  if (json) await probeCodexCatalog(json);
}
/**
 * 启动时：config.toml 正引用着 TokenPulse 的目录，而本机的 Codex（可能刚更新过）读不了它 → 把这条引用去掉，让 Codex 能进界面。
 * 走事务（有备份和历史；只读保护开着就不写、只提示）。
 */
async function recheckCodexCatalog() {
  let json = "";
  try {
    const blocks = parseToml(readText(codexFile()));
    const ref = readKey(blocks[0].lines, "model_catalog_json");
    if (!ref || path.resolve(ref) !== path.resolve(codexCatalogFile())) return;
    json = configRead(codexCatalogFile()) || "";
  } catch { return; }
  if (!json || await probeCodexCatalog(json) !== "rejected") return;
  try {
    configTransaction(() => {
      const blocks = parseToml(readText(codexFile()));
      upsertKey(blocks[0].lines, "model_catalog_json", null);
      writeText(codexFile(), stringifyToml(blocks));
      const store = load();
      if (store.owned.codex) store.owned.codex = snapshotFiles("codex");
      if (store.proxyWritten.codex) store.proxyWritten.codex = snapshotFiles("codex");
      save(store);
    });
    configNotice = [configNotice, '已自动修复：本机的 Codex 读不了 TokenPulse 之前写的模型目录（多半是 Codex 更新后格式变了），已经从 Codex 配置里去掉这份目录，Codex 能正常使用。请更新 TokenPulse。'].filter(Boolean).join(' ');
  } catch (error) {
    configNotice = [configNotice, '发现需要修复的工具配置（本机的 Codex 读不了 TokenPulse 写的模型目录），但没有写入：' + (error instanceof Error ? error.message : String(error))].filter(Boolean).join(' ');
  }
}

function writeDesktop(provider: Provider, baseUrl: string, apiKey: string, proxy: boolean) {
  const dir = desktopDir();
  const library = path.join(dir, "configLibrary");
  const profileFile = path.join(library, `${DESKTOP_PROFILE_ID}.json`);
  const metaFile = path.join(library, "_meta.json");
  if (provider.official || !baseUrl) {
    configWrite(profileFile, null);
    const meta = readObject(metaFile);
    const entries = Array.isArray(meta.entries) ? meta.entries.filter((item) => asObj(item).id !== DESKTOP_PROFILE_ID) : [];
    if (meta.appliedId === DESKTOP_PROFILE_ID) delete meta.appliedId;
    meta.entries = entries;
    if (fs.existsSync(metaFile) || entries.length) writeObject(metaFile, meta);
    return;
  }
  const mode = proxy || provider.desktopMode === "map" ? "map" : provider.desktopMode;
  const models = desktopRouteModels(provider.slots, mode).map((row) => ({ name: row.name, label: row.label, oneM: row.oneM }));
  if (!configPreviewing()) fs.mkdirSync(library, { recursive: true });
  writeObject(profileFile, desktopProfile(baseUrl, apiKey, models));
  const meta = readObject(metaFile);
  const entries = Array.isArray(meta.entries) ? meta.entries.filter((item) => asObj(item).id !== DESKTOP_PROFILE_ID) : [];
  entries.push({ id: DESKTOP_PROFILE_ID, name: DESKTOP_PROFILE_NAME });
  meta.entries = entries;
  meta.appliedId = DESKTOP_PROFILE_ID;
  writeObject(metaFile, meta);
}

function desktopDir() {
  if (process.env.AGENT_SWITCH_HOME) return path.join(process.env.AGENT_SWITCH_HOME, "Claude-3p");
  return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Claude-3p");
}

function providerFromSettings(id: string, app: AgentApp, name: string, settings: unknown, meta: Record<string, unknown>, category: string, notes: string): Provider {
  const providerType = str(meta.providerType);
  const locked = providerType === "github_copilot" || providerType === "codex_oauth" || providerType === "xai_oauth";
  const official = category === "official";
  const endpoint = official || locked ? null : extractEndpoint(app, settings, meta);
  return {
    id,
    app,
    name: name.slice(0, 80) || "未命名",
    official,
    locked,
    notes: notes.slice(0, 400),
    sort: 0,
    failover: false,
    createdAt: Date.now(),
    endpoint,
    apiKeyField: meta.apiKeyField === "ANTHROPIC_API_KEY" ? "ANTHROPIC_API_KEY" : "ANTHROPIC_AUTH_TOKEN",
    extra: extractExtra(app, settings),
    slots: slotsFromImport(app, settings),
    desktopMode: "direct",
    contextWindow: null,
    thinking: { supportsThinking: false, supportsEffort: false }, ...ADVANCED_DEFAULTS,
  };
}

function extractEndpoint(app: AgentApp, settings: unknown, meta: Record<string, unknown>): Endpoint | null {
  const root = asObj(settings);
  if (app === "claude") {
    const env = asObj(root.env);
    const baseUrl = str(env.ANTHROPIC_BASE_URL);
    const apiKey = str(env.ANTHROPIC_AUTH_TOKEN) || str(env.ANTHROPIC_API_KEY);
    const model = str(env.ANTHROPIC_MODEL) || str(root.model);
    const upstream = upstreamOf(meta, app, null);
    if (!baseUrl || apiKey === PROXY_MANAGED || !upstream) return null;
    return { baseUrl, apiKey, model, upstream };
  }
  if (app === "codex" || app === "grok") {
    const read = readRoute(str(root.config), app);
    const upstream = upstreamOf(meta, app, read.wire);
    if (!read.baseUrl || read.apiKey === PROXY_MANAGED || !upstream) return null;
    return { baseUrl: read.baseUrl, apiKey: read.apiKey || (app === "codex" ? str(asObj(root.auth).OPENAI_API_KEY) : ""), model: read.model, upstream };
  }
  return null;
}

function extractExtra(app: AgentApp, settings: unknown) {
  const extra: Record<string, string | number | boolean> = {};
  if (app === "claude") {
    const env = asObj(asObj(settings).env);
    for (const [key, value] of Object.entries(env)) if (CLAUDE_EXCLUSIVE.has(key)) extra[key] = str(value);
  }
  if (app === "codex") {
    const blocks = parseToml(str(asObj(settings).config));
    for (const key of ["model_reasoning_effort", ...CODEX_EXCLUSIVE]) {
      const value = readValue(blocks[0].lines, key);
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") extra[key] = value;
    }
  }
  return extra;
}

function upstreamOf(meta: Record<string, unknown>, app: AgentApp, wire: string | null): Upstream | null {
  const format = str(meta.apiFormat);
  if (format === "openai_chat" || wire === "chat") return "openai-chat";
  if (format === "openai_responses" || wire === "responses") return "openai-responses";
  if (format === "gemini") return null;
  if (format === "anthropic") return "anthropic";
  return NATIVE_UPSTREAM[app];
}

function snapshotLive(app: AgentApp): Provider | null {
  const marker = liveMarker(app);
  if (!marker || marker.managed || !marker.base) return null;
  const endpoint = endpointFromLive(app);
  if (!endpoint?.baseUrl || !endpoint.apiKey || endpoint.apiKey === PROXY_MANAGED) return null;
  return {
    id: `snap${crypto.randomBytes(6).toString("hex")}`,
    app,
    name: "切换前的配置",
    official: false,
    locked: false,
    notes: "打开本地路由之前，从工具配置里收下的地址。",
    sort: 0,
    failover: false,
    createdAt: Date.now(),
    endpoint,
    apiKeyField: app === 'claude' && asObj(readObject(claudeFile()).env).ANTHROPIC_API_KEY && !asObj(readObject(claudeFile()).env).ANTHROPIC_AUTH_TOKEN ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN',
    extra: app === "pi" ? {} : extractExtra(app, app === "claude" ? readObject(claudeFile()) : { config: readText(app === "codex" ? codexFile() : app === "deepseek" ? deepseekPatchFile() : grokFile()) }),
    slots: app === 'claude' ? slotsFromImport(app, readObject(claudeFile())) : [],
    desktopMode: 'direct', contextWindow: null,
    thinking: { supportsThinking: false, supportsEffort: false }, ...ADVANCED_DEFAULTS,
  };
}

function slotsFromImport(app: AgentApp, settings: unknown): ModelSlot[] {
  if (app !== "claude" && app !== "desktop") {
    const catalog = asObj(asObj(settings).modelCatalog).models;
    return parseSlots(catalog).map((slot) => ({ ...slot, role: slot.role || "catalog" }));
  }
  const env = asObj(asObj(settings).env);
  return ["sonnet", "opus", "fable", "haiku", "subagent"].flatMap((role) => {
    const key = role === "subagent" ? "CLAUDE_CODE_SUBAGENT_MODEL" : `ANTHROPIC_DEFAULT_${role.toUpperCase()}_MODEL`;
    const model = str(env[key]);
    if (!model || model === PROXY_MANAGED) return [];
    return [{ ...emptySlot(role), model: model.replace(/\s*\[1m\]\s*$/i, ""), displayName: str(env[`${key}_NAME`]), oneM: /\[1m\]\s*$/i.test(model) }];
  });
}

function endpointFromLive(app: AgentApp): Endpoint | null {
  if (app === "desktop") return null;
  if (app === "pi") {
    const [modelsFile, settingsFile] = piFiles();
    const settings = readObject(settingsFile);
    // 只识别本软件管理的供应商，不读取或执行 pi 的 auth / 环境变量 / !command 凭据。
    if (settings.defaultProvider !== PI_PROVIDER) return null;
    const p = asObj(asObj(readObject(modelsFile).providers)[PI_PROVIDER]);
    const upstream = p.api === "anthropic-messages" ? "anthropic" : p.api === "openai-responses" ? "openai-responses" : "openai-chat";
    return { baseUrl: str(p.baseUrl), apiKey: str(p.apiKey).replace(/^\$!/, "!").replace(/\$\$/g, "$"), model: str(settings.defaultModel), upstream };
  }
  if (app === "deepseek") {
    const read = readDeepseekLive();
    return { baseUrl: notPass(read.baseUrl), apiKey: read.apiKey, model: read.model, upstream: read.upstream };
  }
  if (app === "claude") {
    const env = asObj(readObject(claudeFile()).env);
    return { baseUrl: notPass(str(env.ANTHROPIC_BASE_URL)), apiKey: str(env.ANTHROPIC_AUTH_TOKEN) || str(env.ANTHROPIC_API_KEY), model: str(env.ANTHROPIC_MODEL) || str(readObject(claudeFile()).model) || str(env.ANTHROPIC_DEFAULT_SONNET_MODEL), upstream: "anthropic" };
  }
  const file = app === "codex" ? codexFile() : grokFile();
  const read = readRoute(readText(file), app);
  return { baseUrl: notPass(read.baseUrl), apiKey: read.apiKey, model: read.model, upstream: read.wire === "chat" ? "openai-chat" : NATIVE_UPSTREAM[app] };
}

function liveMarker(app: AgentApp) {
  try {
    if (app === "desktop") {
      const dir = path.join(desktopDir(), "configLibrary");
      if (readObject(path.join(dir, "_meta.json")).appliedId !== DESKTOP_PROFILE_ID) return null;
      const profile = readObject(path.join(dir, DESKTOP_PROFILE_ID + ".json"));
      const base = str(profile.inferenceGatewayBaseUrl);
      if (!base) return null;
      return { base, managed: profile.inferenceGatewayApiKey === PROXY_MANAGED || /127\.0\.0\.1:\d+\/desktop(\/|$)/.test(base) };
    }
    const endpoint = endpointFromLive(app);
    if (!endpoint?.baseUrl) return null;
    return { base: endpoint.baseUrl, managed: endpoint.apiKey === PROXY_MANAGED || /127\.0\.0\.1:\d+\/(claude|desktop|codex|grok|deepseek|pi)(\/|$)/.test(endpoint.baseUrl) };
  } catch {
    return null;
  }
}

function readRoute(text: string, app: AgentApp) {
  const blocks = parseToml(text);
  if (app === "grok") {
    const models = blocks.find((block) => block.header && headerName(block.header) === "models");
    const name = models ? readKey(models.lines, "default") || GROK_TABLE : GROK_TABLE;
    const table = blocks.find((block) => block.header && headerName(block.header) === tableName("model", name));
    return { baseUrl: table ? readKey(table.lines, "base_url") || "" : "", apiKey: table ? readKey(table.lines, "api_key") || "" : "", model: table ? readKey(table.lines, "model") || "" : "", wire: table ? readKey(table.lines, "api_backend") : null };
  }
  const providerName = readKey(blocks[0].lines, "model_provider") || "custom";
  const table = blocks.find((block) => block.header && headerName(block.header) === tableName("model_providers", providerName));
  return {
    baseUrl: (table && readKey(table.lines, "base_url")) || readKey(blocks[0].lines, "openai_base_url") || "",
    apiKey: (table && readKey(table.lines, "experimental_bearer_token")) || "",
    model: readKey(blocks[0].lines, "model") || "",
    wire: table ? readKey(table.lines, "wire_api") : null,
  };
}

function claudeFile() {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(agentHome(), ".claude");
  const modern = path.join(dir, "settings.json");
  const legacy = path.join(dir, "claude.json");
  return fs.existsSync(modern) || !fs.existsSync(legacy) ? modern : legacy;
}
function codexFile() {
  return path.join(process.env.CODEX_HOME || path.join(agentHome(), ".codex"), "config.toml");
}
function grokFile() {
  return path.join(process.env.GROK_HOME || path.join(agentHome(), ".grok"), "config.toml");
}
/*
 * Grok 自己会改 [models].default（0.3.48 排查）：继续旧会话时换回那个会话的模型、/model 切换时存成默认。
 * 以前这一行一变，TokenPulse 就当作「外部改了配置」：退出时放弃接管、下次启动不再接回本地路由，
 * 用户在 TokenPulse 里设好的供应商就这样丢了。现在只差这一行时仍算我们的，接回时把它改回来。
 */
function withoutGrokDefault(text: string | null) {
  if (text === null) return null;
  try {
    const blocks = parseToml(text);
    const models = blocks.find((block) => block.header && headerName(block.header) === "models");
    if (models) upsertKey(models.lines, "default", null);
    return stringifyToml(blocks);
  } catch { return text; }
}
/** 本地路由写的那张 [model.tokenpulse_route] 还在（地址是本机、密钥是占位），只是默认模型被 Grok 换走了。 */
function grokRouteTableOurs() {
  const blocks = parseToml(readText(grokFile()));
  const table = blocks.find((block) => block.header && headerName(block.header) === tableName("model", GROK_TABLE));
  return !!table && readKey(table.lines, "api_key") === PROXY_MANAGED
    && normalizeUrl(readKey(table.lines, "base_url") || "") === normalizeUrl(proxyBase("grok", runtimePort || load().proxy.port));
}
/*
 * Grok 的「上新活动」（远程下发的 campaigns，例如 grok-4.7-launch）会把新会话的默认模型临时换成官方新型号，
 * 优先级高于 config.toml 的 [models].default；只有用户在 Grok 里自己改过默认模型，Grok 才把这个活动记成已关闭。
 * TokenPulse 切到第三方供应商 / 号池时，替用户把当前改默认模型的活动记成已关闭（只往 dismissed_ids 里加，不删别的）。
 */
function dismissGrokCampaigns() {
  const dir = path.dirname(grokFile());
  const ids = new Set<string>();
  try {
    const walk = (value: unknown, depth: number) => {
      if (!value || typeof value !== "object" || depth > 8) return;
      if (Array.isArray(value)) { for (const item of value) walk(item, depth + 1); return; }
      const obj = value as Record<string, unknown>;
      if (Array.isArray(obj.campaigns)) for (const item of obj.campaigns) {
        const campaign = asObj(item);
        if (typeof campaign.id === "string" && campaign.id && asObj(campaign.models).default) ids.add(campaign.id);
      }
      for (const child of Object.values(obj)) walk(typeof child === "string" && /^[[{]/.test(child.trim()) ? safeJson(child) : child, depth + 1);
    };
    walk(JSON.parse(fs.readFileSync(path.join(dir, "settings_cache.json"), "utf8")), 0);
  } catch { return; }
  if (!ids.size) return;
  const file = path.join(dir, "campaigns_state.json");
  let state: Record<string, unknown> = {};
  try { state = asObj(JSON.parse(fs.readFileSync(file, "utf8"))); } catch (error) { if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return; }
  const dismissed = Array.isArray(state.dismissed_ids) ? state.dismissed_ids.filter((id): id is string => typeof id === "string") : [];
  const added = [...ids].filter((id) => !dismissed.includes(id));
  if (!added.length) return;
  try {
    const tmp = file + ".tokenpulse.tmp";
    fs.writeFileSync(tmp, JSON.stringify({ ...state, dismissed_ids: [...dismissed, ...added] }));
    fs.renameSync(tmp, file);
  } catch { /* 写不了就算了：Grok 照样能用，只是新会话可能先用活动的型号 */ }
}
function safeJson(text: string) { try { return JSON.parse(text) as unknown; } catch { return null; } }

function quoteEnv(value: string) {
  return /[\s#"'`]/.test(value) ? quote(value) : value;
}

function readText(file: string) { return configRead(file) || ''; }
function readObject(file: string) {
  const text = configRead(file); if (text === null) return {} as Record<string, unknown>;
  const value = JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('配置文件不是 JSON 对象');
  return value as Record<string, unknown>;
}
function writeText(file: string, text: string) { configWrite(file, text); }
function writeObject(file: string, value: unknown) {
  // 按第一层键的缩进来（嵌套层总会有 4 空格的行，不能拿来判断）；没有就用 2
  const first = /^\{\r?\n([ \t]+)"/.exec(configRead(file) || '');
  const indent = first ? first[1] : 2;
  writeText(file, JSON.stringify(value, null, indent) + '\n');
}
function envMap(text: string) {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match || line.trim().startsWith("#")) continue;
    out[match[1]] = unquote(match[2].trim());
  }
  return out;
}
function setPath(root: Record<string, unknown>, keys: string[], value: string | undefined) {
  let cursor: Record<string, unknown> = root;
  for (const key of keys.slice(0, -1)) {
    const next = cursor[key];
    if (!next || typeof next !== "object" || Array.isArray(next)) cursor[key] = {};
    cursor = cursor[key] as Record<string, unknown>;
  }
  const leaf = keys[keys.length - 1];
  if (value == null) delete cursor[leaf];
  else cursor[leaf] = value;
}
function asObj(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function str(value: unknown) {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

let mutationPending = false;
let closingProxy: Promise<void> = Promise.resolve();
let configNotice = '';
function syncMutation<T>(work: () => T) {
  if (mutationPending) throw new Error('供应商操作正在进行，请稍后重试');
  configNotice = ''; return configTransaction(work);
}
async function asyncMutation<T>(work: () => Promise<T>) {
  if (mutationPending) throw new Error('供应商操作正在进行，请稍后重试');
  mutationPending = true; configNotice = '';
  try { return await work(); } finally { mutationPending = false; }
}
function filesForApp(app: AgentApp) {
  if (app === 'claude') return [claudeFile()];
  if (app === 'codex') return [codexFile(), path.join(path.dirname(codexFile()), 'tokenpulse-model-catalog.json')];
  if (app === 'grok') return [grokFile()];
  if (app === 'deepseek') return [deepseekPatchFile(), deepseekCredFile()];
  if (app === 'pi') return piFiles();
  return [path.join(desktopDir(), 'configLibrary', DESKTOP_PROFILE_ID + '.json'), path.join(desktopDir(), 'configLibrary', '_meta.json')];
}
configureConfigFiles(() => [storeFile(), ...AGENT_APPS.flatMap(filesForApp)]);
function snapshotFiles(app: AgentApp): FileSnapshot { return Object.fromEntries(filesForApp(app).map(file => [file, configRead(file)])); }
function stillOwned(store: Store, app: AgentApp) {
  const owned = store.owned[app];
  return !!owned && filesForApp(app).every(file => Object.hasOwn(owned, file)
    && (configRead(file) === owned[file] || (app === 'grok' && withoutGrokDefault(configRead(file)) === withoutGrokDefault(owned[file]))));
}
function proxyIsOurs(app: AgentApp) {
  if (app === 'desktop') {
    const dir = path.join(desktopDir(), 'configLibrary');
    const profile = readObject(path.join(dir, DESKTOP_PROFILE_ID + '.json'));
    return readObject(path.join(dir, '_meta.json')).appliedId === DESKTOP_PROFILE_ID
      && profile.inferenceGatewayApiKey === PROXY_MANAGED
      && normalizeUrl(str(profile.inferenceGatewayBaseUrl)) === normalizeUrl(proxyBase(app, runtimePort || load().proxy.port));
  }
  const endpoint = endpointFromLive(app);
  if (!endpoint || endpoint.apiKey !== PROXY_MANAGED) return false;
  return normalizeUrl(endpoint.baseUrl) === normalizeUrl(proxyBase(app, runtimePort || load().proxy.port));
}
function reverseJson(current: unknown, before: unknown, after: unknown): unknown {
  if (JSON.stringify(before) === JSON.stringify(after)) return current;
  const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
  if (object(current) && object(after) && (before === undefined || object(before))) {
    for (const key of new Set([...Object.keys(asObj(before)), ...Object.keys(after)])) {
      const restored = reverseJson(current[key], asObj(before)[key], after[key]);
      if (restored === undefined) delete current[key];
      else Object.defineProperty(current, key, { value: restored, writable: true, enumerable: true, configurable: true });
    }
    return before === undefined && !Object.keys(current).length ? undefined : current;
  }
  return JSON.stringify(current) === JSON.stringify(after) ? before : current;
}
function restoreProxy(store: Store, app: AgentApp) {
  const before = store.restore[app], written = store.proxyWritten[app];
  if (!before || !written) {
    if (proxyIsOurs(app)) throw new Error('旧路由缺少恢复快照，请先备份并在原工具恢复直连配置后再关闭');
    return;
  }
  // Grok 只是自己换了默认模型、路由表还是我们的：照常还原，路由开关留着，下次启动接回来
  if (!proxyIsOurs(app) && !(app === 'grok' && grokRouteTableOurs())) {
    delete store.restore[app]; delete store.proxyWritten[app]; delete store.owned[app];
    if (app === 'pi') delete store.piDefaults;
    store.proxy.apps[app] = false;
    if (app === 'codex') ensureCodexLegacyProviders();
    configNotice = '连接已在外部修改，保留外部配置，未自动覆盖。'; return;
  }
  const parseJson = (text: string) => JSON.parse(text.replace(/^\uFEFF/, ""));
  for (const file of filesForApp(app)) {
    if (!Object.hasOwn(before, file) || !Object.hasOwn(written, file)) throw new Error('接管恢复快照不完整，已停止写入');
    const live = configRead(file), original = before[file], ours = written[file];
    if (live === ours) { configWrite(file, original); continue; }
    if (live === null || ours === null) continue;
    if (file.endsWith('.toml')) configWrite(file, restoreToml(live, original || '', ours));
    else if (app === "deepseek") {
      const restoreBlock = (src: string | null) => {
        if (!src) return null;
        const s = src.indexOf(DS_BEGIN), e = src.indexOf(DS_END);
        return s >= 0 && e > s ? src.slice(s, e + DS_END.length) : null;
      };
      const restoreRef = (src: string | null) => {
        if (!src) return null;
        const ls = src.replace(/^\uFEFF/, "").split(/\r?\n/);
        const at = ls.findIndex((line) => /^refs\s*:(?:\s*\{\s*\})?\s*(?:#.*)?$/.test(line));
        if (at < 0) return null;
        for (let k = at + 1; k < ls.length; k++) {
          const line = ls[k];
          if (line.trim() && !line.trim().startsWith("#") && !/^[ \t]/.test(line)) break;
          const m = /^\s*TOKENPULSE_ROUTE\s*:\s*(.+?)\s*$/.exec(line);
          if (m) return yamlUnquote(m[1]);
        }
        return null;
      };
      const stripped = file.endsWith(".credentials.yaml")
        ? editCredentialRef(live, restoreRef(original))
        : spliceMarked(live, restoreBlock(original));
      configWrite(file, stripped.trim() ? stripped : null);
    }
    else if (file.endsWith('settings.json') || file.endsWith('claude.json') || app === 'pi') {
      const restored = reverseJson(parseJson(live), original === null ? undefined : parseJson(original), parseJson(ours));
      configWrite(file, restored === undefined ? null : JSON.stringify(restored, null, 2) + '\n');
    } else if (app === 'desktop' && file.endsWith('_meta.json')) {
      const meta = parseJson(live), old = original === null ? {} : parseJson(original);
      if (meta.appliedId === DESKTOP_PROFILE_ID) { if (old.appliedId === undefined) delete meta.appliedId; else meta.appliedId = old.appliedId; }
      if (Array.isArray(meta.entries)) { meta.entries = meta.entries.filter((item: { id?: string }) => item.id !== DESKTOP_PROFILE_ID); const previous = old.entries?.find((item: { id?: string }) => item.id === DESKTOP_PROFILE_ID); if (previous) meta.entries.push(previous); }
      configWrite(file, JSON.stringify(meta, null, 2) + '\n');
    }
  }
  // 还原之后 tokenpulse_route 那张表没了，用它聊过的对话在 Codex 桌面端会打不开，补上
  if (app === 'codex') ensureCodexLegacyProviders();
  if (app === 'pi') {
    try {
      const models = readObject(piFiles()[0]);
      if (!Object.hasOwn(asObj(models.providers), PI_PROVIDER)) delete store.piDefaults;
    } catch { delete store.piDefaults; }
  }
  delete store.restore[app]; delete store.proxyWritten[app]; store.owned[app] = snapshotFiles(app);
}

function normalizeExtra(app: AgentApp, value: unknown): Record<string, string | number | boolean> {
  return Object.fromEntries(Object.entries(asObj(value)).map(([key, raw]) => {
    let item = typeof raw === 'number' || typeof raw === 'boolean' ? raw : String(raw);
    if (app === 'codex' && typeof item === 'string') {
      if (['disable_response_storage', 'model_supports_reasoning_summaries'].includes(key) && /^(true|false)$/.test(item)) item = item === 'true';
      if (typeof item === 'string' && ['model_context_window', 'model_auto_compact_token_limit'].includes(key) && /^\d+$/.test(item) && Number.isSafeInteger(Number(item))) item = Number(item);
    }
    return [key, item];
  }));
}
