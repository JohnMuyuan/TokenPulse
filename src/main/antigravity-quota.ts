import fs from "fs";
import path from "path";
import {
  antigravityConversationFiles,
  antigravityDirs,
  antigravityHub,
  fetchAntigravityLocalSession,
  fetchAntigravityStatus,
  modelFamily,
  splitModelLabel,
  type AgyCredits,
  type AgyLocalSession,
  type AgyModelQuotaItem,
  type AgyQuotaGroup,
  type AgyStatus,
  type AgyWindowQuota,
} from "../core/antigravity";
import {
  agyAccountIdOf,
  agyDisplayNames,
  agyRefFromIdentity,
  normalizeAgyEmail,
  normalizeShareMode,
  readAgyAccountStore,
  readAgyLoginTimeline,
  recordAgyLocalLogin,
  rememberAgyAccount,
  resolveAgyLocalOwner,
  visibleAgyAccounts,
  type AgyShareMode,
  type StoredAgyAccount,
} from "../core/antigravity-accounts";
import { errorText, log } from "../core/app-log";
import { loadKnowledge, type PriceRule } from "../core/knowledge";
import { comboKey } from "../core/model-catalog";
import { estimateCost, priceOf } from "../core/model-pricing";
import { speedSeriesOf, type SpeedSeries } from "../core/pass-speed";
import { dataFile, readJson, writeJson } from "../core/paths";
import type { PetAccount, PetQuotaPool, PetQuotaWindow } from "../core/desk-pet-model";
import { robustRecencyEstimate, weightedMedian } from "../core/quota-monitor";
import { pressureRule, readPressurePrefs, type PressurePrefs, type PressureRule } from "../core/quota-pressure";
import { clearRequestLogCaches, queryRequests, requestsDirStamp, type RequestRow } from "../core/request-log";

export { robustRecencyEstimate, weightedMedian } from "../core/quota-monitor";

/**
 * Google Antigravity 的本机实时额度监控、按账号独立留存历史与家庭组防偏移分析。
 *
 * 额度来源（单账号实时模式）：
 * - 仅从本机运行中的 Antigravity language server（`GetUserStatus` + `RetrieveUserQuotaSummary`）读取当前正在登录账号的额度，
 *   不再对已保存的多账号发 Google Cloud Code 云端直连查询；
 * - 每个登录过的账号都在 `stored.accounts[id]` 中独立保留各自的最后快照、历史采样与整窗容量估算：
 *   切换账号时界面替换为新账号的数据，切回原账号时无缝继续展示其保留记录；
 * - 已保存的多账号列表（`antigravity-accounts.json`）继续用于一键切换本机 Antigravity 登录，
 *   登录时间线（`antigravity-logins.json`）继续用于用量明细的逐条账号归属。
 *
 * 针对 Google One 家庭组共享额度导致的估算偏移，内置四重防偏移机制：
 * - 区间级干净归因（`cleanAgyWindow`）：剥离本机无请求时段由家庭成员或其他设备产生的额度上涨（`offPoints`）；
 * - 同期多人并发防偏移滤波（`coUsedPoints`）：当同一采样区间内本机与家庭成员同时使用、导致单点表观容量异常坍缩时，
 *   按近期独享基准剥离并发外部涨幅，防止整窗容量与模型换算被拉低数倍；
 * - 多账号同家庭组共享池自动指纹识别（`detectFamilyLinks`）：识别同秒级重置时间与同步消耗比例的账号，
 *   避免多账号余量重复计池，并自动合并本机同家庭组成员的对话记录参与同一共享池校准；
 * - 双速率用尽预测：拆分「本机消耗速率」与「家庭组/他端速率」，外部突发停止后不再按峰值线性误报耗尽时间。
 */

export type AgyGroupState = AgyQuotaGroup & { key: string };
export type AgyLast = {
  at: number;
  ok: boolean;
  error?: string;
  plan?: string;
  tier?: string;
  groups: AgyGroupState[];
  models?: AgyModelQuotaItem[];
  credits?: AgyCredits;
};
export type AgySampleGroup = {
  key: string;
  used: number;
  resetAt?: string;
  weekUsed?: number;
  weekResetAt?: string;
};
export type AgySample = { at: number; groups: AgySampleGroup[] };

export type AgyUsageSummary = {
  tokens: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  costUsd: number;
  requests: number;
};

export type AgyResetStyle = "moved" | "kept";

export type AgyWindowSegment = {
  startAt: number;
  endAt: number;
  resetAt: number;
  points: { at: number; used: number }[];
  startedByReset?: AgyResetStyle;
  endedByReset?: AgyResetStyle;
};

export type AgyWindowCapacity = {
  fullTokens: number | null;
  fullCostUsd: number | null;
  remainingTokens: number | null;
  remainingCostUsd: number | null;
  basis: "measured" | "current" | null;
  confidence: "medium" | "low" | "current" | "insufficient";
  points: number;
  intervals: number;
  /** 稳态底池折算锚定的主力模型展示名（如 Gemini 4 Neon），切换其他模型或缓存波动时保持主口径稳定。 */
  basisModel?: string;
};

export type AgyOffInterval = {
  from: number;
  to: number;
  points: number;
  kind: "off" | "co-used";
};

export type AgySharedBreakdown = {
  mode: AgyShareMode;
  familyShared: boolean;
  familyPeers: string[];
  localUsedPct: number;
  externalUsedPct: number;
  offPoints: number;
  coUsedPoints: number;
  localRatePerHour: number | null;
  externalRatePerHour: number | null;
  /** 仅本机独享模式下，近 30 天仍观测到明显的本机无请求外部额度涨幅（用于界面提示切换自动防偏移）。 */
  soloObservedOffPoints?: number;
};

export type AgyWindowInsight = {
  window: "five" | "week";
  used: number;
  remaining: number;
  resetAt?: string;
  startAt: number;
  endAt: number;
  ended: boolean;
  startedByReset?: AgyResetStyle;
  ratePerHour: number | null;
  recentRatePerHour: number | null;
  ratePerDay: number | null;
  projected: number | null;
  etaAt: number | null;
  local: AgyUsageSummary;
  capacity: AgyWindowCapacity;
  shared: AgySharedBreakdown;
};

export type AgyGroupModelItem = {
  label: string;
  family: string;
  model: string;
  effort?: string;
  used: number;
  remaining: number;
  resetAt?: string;
  weekUsed?: number;
  weekRemaining?: number;
  weekResetAt?: string;
  d7: AgyUsageSummary;
  d30: AgyUsageSummary;
};

export type AgyCapacityPoint = {
  at: number;
  startAt: number;
  endAt: number;
  resetAt: number;
  usedPct: number;
  /** 剔除前的窗口总涨幅（用于浮层对比说明）。 */
  rawUsedPct?: number;
  /** 该窗口内被剔除的家庭组 / 其他设备涨幅（offPoints + coUsedPoints）。 */
  excludedPct?: number;
  tokens: number;
  costUsd: number;
  fullTokens: number;
  fullCostUsd: number;
  startedByReset?: AgyResetStyle;
  endedByReset?: AgyResetStyle;
};

export type AgyGroupInsight = {
  key: string;
  title: string;
  models: string[];
  five: AgyWindowInsight;
  week: AgyWindowInsight | null;
  items: AgyGroupModelItem[];
  capacityHistory: {
    five: AgyCapacityPoint[];
    week: AgyCapacityPoint[];
  };
};

export type AgyModelCapacityRow = {
  key: string;
  model: string;
  family: string;
  effort: string;
  groupKey: string;
  groupTitle: string;
  listPrice: { input: number; output: number; cacheRead: number; cacheWrite: number; note: string } | null;
  usdPerMTokens: number | null;
  tokensPerCall: number | null;
  mixBasis: "model" | "group" | "default";
  recentTokens: number;
  recentCalls: number;
  recentCostUsd: number;
  fiveTokens: number | null;
  fiveCalls: number | null;
  fiveRemainingTokens: number | null;
  weekTokens: number | null;
  weekCalls: number | null;
  weekRemainingTokens: number | null;
  relative: number | null;
  /** 是否属于当前官方额度列表中的活跃型号（false 表示仅从历史记录扫到的旧型号或后台内部型号）。 */
  inCatalog?: boolean;
};

export type AgyRecentRequest = {
  id: string;
  at: number;
  model: string;
  effort?: string;
  requested?: string;
  returned?: string;
  tokens: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  costUsd: number;
  priced: boolean;
  cwd?: string;
  verify: { status: string; label: string; channel: string; reasons: string[] };
  timing?: { ms?: number; firstTokenMs?: number; tokensPerSec?: number; stream?: boolean; provider?: string };
};

export type AgyInsight = {
  now: number;
  conversations: number;
  sampleCount: number;
  groups: AgyGroupInsight[];
  localUsage: {
    today: AgyUsageSummary;
    d7: AgyUsageSummary;
    d30: AgyUsageSummary;
    lastAt: number | null;
    hourly: { hour: number; tokens: number; costUsd: number; requests: number; byModel: Record<string, number> }[];
    models: {
      model: string;
      effort?: string;
      tokens: number;
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      costUsd: number;
      requests: number;
      avgSpeed: number | null;
      avgFirstMs: number | null;
      lastAt: number;
    }[];
    recentRequests: AgyRecentRequest[];
    verifySummary: { match: number; mismatch: number; suspect: number; unverified: number; total: number };
  };
  modelCapacities: AgyModelCapacityRow[];
  priceSource: { version: string | number; updatedAt: string };
};

export type AgySwitchAccountItem = {
  id: string;
  displayName: string;
  email: string;
  alias: string;
  inLocal: boolean;
  canSwitch: boolean;
  needsLogin: boolean;
};

export type AgyAccountQuotaState = {
  id: string;
  displayName: string;
  accountHint: string;
  inLocal: boolean;
  /** 仅本机实时读取模式下恒为 false，保留字段用于前端兼容。 */
  cloudAuth: boolean;
  usable: boolean;
  autoRenew: boolean;
  waitLocal: boolean;
  needsLogin: boolean;
  shareMode: AgyShareMode;
  familyGroupId?: string;
  familyShared: boolean;
  familyPeers: string[];
  loading: boolean;
  last?: AgyLast;
  history: AgySample[];
  insight?: AgyInsight;
};

export type AgyQuotaState = {
  /** 本机装了 Antigravity 或已登录 Antigravity 账号。 */
  installed: boolean;
  /** 上一次查的时候本机 Antigravity 开着。 */
  running: boolean;
  loading: boolean;
  conversations?: number;
  /** 兼容单账号结构：指向当前本机活跃账号状态。 */
  last?: AgyLast;
  history: AgySample[];
  insight?: AgyInsight;
  /** 当前展示的本机活跃账号 ID（零配置尚未读到邮箱时为空）。 */
  activeAccountId?: string;
  /** 已登记的可见账号数量（用于多账号一键切换）。 */
  registeredCount: number;
  /** 仅读取当前运行中账号的额度，不再展示多账号额度列表。 */
  multiAccount: boolean;
  /** 仅包含当前本机活跃的单个账号（无账号身份时为空数组）。 */
  accounts: AgyAccountQuotaState[];
  /** 已登记的可见账号清单，供额度详情页顶部快捷切换账号使用（不查其额度）。 */
  switchAccounts?: AgySwitchAccountItem[];
  /** 全部已知历史 Antigravity 账号 ID → 显示名，供用量明细筛选回退展示。 */
  accountLabels?: Record<string, string>;
};

type LocalTierCatalog = {
  at: number;
  groups: { pool: string; title?: string; models: string[] }[];
  models: AgyModelQuotaItem[];
};
type AccountSlot = { last?: AgyLast; history: AgySample[]; notified: Record<string, number> };
type Stored = AccountSlot & {
  accounts?: Record<string, AccountSlot>;
  localCatalogs?: Record<string, LocalTierCatalog>;
};

const HOUR = 3_600_000;
const DAY = 86_400_000;
const FIVE_MS = 5 * HOUR;
const WEEK_MS = 7 * DAY;
const KEEP_MS = 30 * DAY;
const SHOW_MS = 7 * DAY;
const SAMPLE_EVERY_MS = 10 * 60_000;
const SAME_WINDOW_MS = 15 * 60_000;
const LAG_MS = 5 * 60_000;
/** 采样点之后的时钟偏差容忍（1 分钟）：采样时刻之后几分钟才发出的本机请求不可能导致该采样点已出现的涨幅。 */
const NEAR_AFTER_MS = 60_000;
/** 连续两次采样超过 6 小时且期间涨了点：视作长离线缺口，不混入容量分母，但在有独享基准时仍按本机费用剥离外部消耗。 */
const MAX_INTERVAL_GAP_MS = 6 * HOUR;

const DEFAULT_MIX = { input: 1_000_000, cacheRead: 850_000, cacheWrite: 0, output: 30_000 };
const EFFORT_SCALE: Record<string, number> = { minimal: 0.45, low: 0.62, medium: 1, high: 1.55, xhigh: 2.4, max: 3.6 };

export const groupKey = (models: string[]) => [...models].sort().join("|");

export function quotaPoolId(modelsOrKey: string[] | string, title?: string): string {
  const text = Array.isArray(modelsOrKey) ? modelsOrKey.join("|") : String(modelsOrKey || "");
  const hasGemini = /gemini|orchestrator/i.test(text) || /gemini/i.test(title || "");
  const has3p = /claude|gpt|openai|anthropic/i.test(text) || /claude|gpt|3p/i.test(title || "");
  if (hasGemini && !has3p) return "pool:gemini";
  if (has3p && !hasGemini) return "pool:3p";
  return Array.isArray(modelsOrKey) ? groupKey(modelsOrKey) : text;
}

export function pickPoolSampleGroup(
  groups: AgySampleGroup[],
  targetKey: string,
  targetTitle?: string,
): AgySampleGroup | null {
  if (!Array.isArray(groups) || !groups.length) return null;
  const exact = groups.find((g) => g.key === targetKey);
  if (exact) return exact;
  const pool = quotaPoolId(targetKey, targetTitle);
  const matches = groups.filter((g) => quotaPoolId(g.key) === pool);
  if (!matches.length) return null;
  if (matches.length === 1) return matches[0];
  return [...matches].sort(
    (a, b) => Number(b.weekUsed != null) - Number(a.weekUsed != null) || b.key.length - a.key.length,
  )[0];
}

function isMixedPoolModels(modelsOrKey: string[] | string): boolean {
  const text = Array.isArray(modelsOrKey) ? modelsOrKey.join("|") : String(modelsOrKey || "");
  return /gemini|orchestrator/i.test(text) && /claude|gpt/i.test(text);
}

function cleanMixedGroup(g: AgyGroupState): AgyGroupState | null {
  if (!isMixedPoolModels(g.models)) return g;
  const title = g.title || "";
  if (/claude|gpt|3p|anthropic|openai/i.test(title) && !/gemini/i.test(title)) {
    const models = g.models.filter((m) => /claude|gpt|anthropic|openai/i.test(m));
    if (models.length) return { ...g, models, key: groupKey(models) };
  }
  if (/gemini|orchestrator/i.test(title) && !/claude|gpt/i.test(title)) {
    const models = g.models.filter((m) => /gemini|orchestrator/i.test(m));
    if (models.length) return { ...g, models, key: groupKey(models) };
  }
  return null;
}

function sanitizeSlotHistoryAndNotified(raw: Partial<AccountSlot> | null | undefined): AccountSlot {
  const history = (Array.isArray(raw?.history) ? raw!.history : [])
    .map((sample) => ({
      ...sample,
      groups: Array.isArray(sample.groups) ? sample.groups.filter((g) => !isMixedPoolModels(g.key)) : [],
    }))
    .filter((sample) => sample.groups.length > 0);
  const rawNotified = raw?.notified && typeof raw.notified === "object" ? raw.notified : {};
  const notified: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawNotified)) {
    if (!isMixedPoolModels(k)) notified[k] = v;
  }
  return { ...(raw?.last ? { last: raw.last } : {}), history, notified };
}

function sanitizeSlotLast(slot: AccountSlot): AccountSlot {
  const rawLast = slot.last;
  if (!rawLast || !Array.isArray(rawLast.groups)) return slot;
  if (!rawLast.groups.some((g) => isMixedPoolModels(g.models))) return slot;
  const cleanGroups = rawLast.groups
    .map((g) => cleanMixedGroup(g))
    .filter((g): g is AgyGroupState => Boolean(g));
  if (cleanGroups.length) {
    return { ...slot, last: { ...rawLast, groups: cleanGroups } };
  }
  if (slot.history.length) {
    const prev = slot.history[slot.history.length - 1];
    return {
      ...slot,
      last: {
        ...rawLast,
        groups: prev.groups.map((g) => ({
          key: g.key,
          models: g.key.split("|").filter(Boolean),
          used: g.used,
          ...(g.resetAt ? { resetAt: g.resetAt } : {}),
          ...(g.weekUsed != null ? { week: { used: g.weekUsed, ...(g.weekResetAt ? { resetAt: g.weekResetAt } : {}) } } : {}),
        })),
      },
    };
  }
  // 即使分组暂时缺失也保留 tier / plan / at，避免升级或重开后套餐信息与账号状态一同清空
  return {
    ...slot,
    last: {
      ...rawLast,
      ok: false,
      groups: [],
      error: rawLast.error || "等待重新拉取分组额度",
    },
  };
}

function mergeSampleLists(lists: AgySample[][]): AgySample[] {
  const byAt = new Map<number, AgySample>();
  for (const list of lists) {
    for (const s of list) {
      if (s && Number.isFinite(s.at) && Array.isArray(s.groups) && s.groups.length) {
        byAt.set(s.at, s);
      }
    }
  }
  return [...byAt.values()].sort((a, b) => a.at - b.at).slice(-5000);
}

function reconcileLegacyHistory(base: AccountSlot, accounts: Record<string, AccountSlot>): void {
  const store = readAgyAccountStore();
  if (!store.accounts.length) return;
  const spans = readAgyLoginTimeline();
  const ownerId = spans[0]?.id;
  if (!ownerId || !accounts[ownerId]) return;

  const accById = new Map(store.accounts.map((a) => [a.id, a]));
  const earliestCreated = Math.min(...store.accounts.map((a) => a.createdAt || Infinity));
  if (!Number.isFinite(earliestCreated)) return;

  const ownerSlot = accounts[ownerId];
  const ownerHasPreHistory = ownerSlot.history.some((s) => s.at < earliestCreated - 60_000);
  if (ownerHasPreHistory) return;

  const rescued: AgySample[] = [];
  let movedFromAny = false;
  for (const [id, slot] of Object.entries(accounts)) {
    if (id === ownerId) continue;
    const acc = accById.get(id);
    if (!acc?.createdAt) continue;
    const cutoff = acc.createdAt - 60_000;
    const pre = slot.history.filter((s) => s.at < cutoff);
    if (!pre.length) continue;
    movedFromAny = true;
    rescued.push(...pre);
    slot.history = slot.history.filter((s) => s.at >= cutoff);
    if (slot.last && slot.last.at < cutoff) {
      slot.last = { ...slot.last, ok: false, groups: [], error: slot.last.error || "等待刷新该账号最新额度" };
    }
  }

  const basePre = base.history.filter((s) => s.at < earliestCreated - 60_000);
  if (!movedFromAny && !basePre.length) return;
  rescued.push(...basePre);
  ownerSlot.history = mergeSampleLists([rescued, ownerSlot.history]);
}

const LEGACY_CLOUD_MODEL_RE = /^(?:gemini 2\.5 pro|gemini 3 flash|gemini 3\.1 flash (?:image|lite)|gemini 3\.5 flash lite)$/i;

function tierCatalogKey(tier?: string, plan?: string): string {
  const rawTier = (tier || "").trim().toLowerCase();
  if (rawTier) return rawTier;
  const rawPlan = (plan || "").trim().toLowerCase();
  if (/ultra/.test(rawPlan)) return "google ai ultra";
  if (/pro/.test(rawPlan)) return "google ai pro";
  return rawPlan;
}

function hasModernGeminiRoster(models: { family?: string; label?: string; model?: string }[] | string[]): boolean {
  for (const item of models) {
    const text = typeof item === "string" ? item : `${item.family || ""} ${item.label || ""} ${item.model || ""}`;
    if (/gemini[- ]?4|orchestrator/i.test(text)) return true;
  }
  return false;
}

function hasLegacyCloudModels(models: { family?: string; label?: string }[] | string[]): boolean {
  for (const item of models) {
    const text = typeof item === "string" ? item : modelFamily(item.label || item.family || "");
    if (LEGACY_CLOUD_MODEL_RE.test(text.trim())) return true;
  }
  return false;
}

function extractTierCatalog(
  source: { groups: { title?: string; models: string[] }[]; models?: AgyModelQuotaItem[] },
  at: number,
): LocalTierCatalog | null {
  if (!source.groups.length || !source.models?.length) return null;
  const groups = source.groups.map((g) => ({
    pool: quotaPoolId(g.models, g.title),
    ...(g.title ? { title: g.title } : {}),
    models: [...g.models],
  }));
  const models = source.models.map((m) => ({
    label: m.label,
    family: m.family,
    model: m.model,
    ...(m.effort ? { effort: m.effort } : {}),
    ...(m.modelEnum ? { modelEnum: m.modelEnum } : {}),
    used: 0,
  }));
  return { at, groups, models };
}

function enrichGroupsAndModelsWithCatalog<G extends { title?: string; models: string[]; used: number; resetAt?: string; week?: AgyWindowQuota }>(
  groups: G[],
  models: AgyModelQuotaItem[] | undefined,
  catalog: LocalTierCatalog | undefined,
  withKey: boolean,
): { groups: G[]; models: AgyModelQuotaItem[] | undefined; changed: boolean } {
  if (!catalog || !groups.length) return { groups, models, changed: false };
  const currentModels = models ? [...models] : [];
  let changed = false;
  const nextModels: AgyModelQuotaItem[] = [];
  const replacedPools = new Set<string>();

  const nextGroups = groups.map((g) => {
    const pool = quotaPoolId(g.models, g.title);
    const catGroup = catalog.groups.find((cg) => cg.pool === pool);
    if (!catGroup || !catGroup.models.length) return g;
    const catPoolModels = catalog.models.filter((m) => quotaPoolId(m.family || m.label) === pool);
    if (!catPoolModels.length) return g;

    const shouldUpgradeGemini =
      pool === "pool:gemini" &&
      hasModernGeminiRoster(catGroup.models) &&
      (!hasModernGeminiRoster(g.models) || hasLegacyCloudModels(g.models));
    const shouldUpgrade3p =
      pool === "pool:3p" &&
      g.models.every((m) => /^claude and gpt models$/i.test(m.trim())) &&
      catGroup.models.some((m) => !/^claude and gpt models$/i.test(m.trim()));

    if (!shouldUpgradeGemini && !shouldUpgrade3p) return g;
    changed = true;
    replacedPools.add(pool);
    for (const cm of catPoolModels) {
      nextModels.push({
        ...cm,
        used: g.used,
        ...(g.resetAt ? { resetAt: g.resetAt } : {}),
        ...(g.week ? { weekUsed: g.week.used, ...(g.week.resetAt ? { weekResetAt: g.week.resetAt } : {}) } : {}),
      });
    }
    return {
      ...g,
      models: [...catGroup.models],
      ...(withKey ? { key: groupKey(catGroup.models) } : {}),
    };
  });

  if (!changed) return { groups, models, changed: false };

  for (const m of currentModels) {
    const pool = quotaPoolId(m.family || m.label);
    if (!replacedPools.has(pool)) nextModels.push(m);
  }
  return { groups: nextGroups, models: nextModels, changed: true };
}

function sanitizeStored(raw: Partial<Stored> | null): Stored {
  const base = sanitizeSlotHistoryAndNotified(raw);
  const accounts: Record<string, AccountSlot> = {};
  if (raw?.accounts && typeof raw.accounts === "object") {
    for (const [id, slot] of Object.entries(raw.accounts)) {
      if (typeof id === "string" && id.startsWith("antigravity:")) {
        accounts[id] = sanitizeSlotHistoryAndNotified(slot);
      }
    }
  }
  if (Object.keys(accounts).length) {
    reconcileLegacyHistory(base, accounts);
    for (const [id, slot] of Object.entries(accounts)) {
      accounts[id] = sanitizeSlotLast(slot);
    }
  }
  const cleanBase = sanitizeSlotLast(base);
  const localCatalogs =
    raw?.localCatalogs && typeof raw.localCatalogs === "object"
      ? (raw.localCatalogs as Record<string, LocalTierCatalog>)
      : undefined;
  return {
    ...cleanBase,
    ...(Object.keys(accounts).length ? { accounts } : {}),
    ...(localCatalogs ? { localCatalogs } : {}),
  };
}

function dayStr(at: number) {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function startOfDay(at: number) {
  const d = new Date(at);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function shiftDay(at: number, days: number) {
  const d = new Date(at);
  d.setDate(d.getDate() + days);
  return d.getTime();
}

function summarizeRows(rows: RequestRow[]): AgyUsageSummary {
  let tokens = 0, input = 0, output = 0, cacheRead = 0, cacheWrite = 0, reasoning = 0, costUsd = 0, requests = 0;
  for (const r of rows) {
    tokens += r.tokens || 0;
    input += r.input || 0;
    output += r.output || 0;
    cacheRead += r.cacheRead || 0;
    cacheWrite += r.cacheWrite || 0;
    reasoning += r.reasoning || 0;
    costUsd += r.costUsd || 0;
    requests += r.calls || 1;
  }
  return { tokens, input, output, cacheRead, cacheWrite, reasoning, costUsd: Math.round(costUsd * 10000) / 10000, requests };
}

function rowEffectiveCost(r: RequestRow): number {
  if (r.costUsd && r.costUsd > 0) return r.costUsd;
  return estimateCost(r.model, {
    input: r.input || 0,
    output: r.output || 0,
    cacheRead: r.cacheRead || 0,
    cacheWrite: r.cacheWrite || 0,
  }, { requests: r.calls ?? 1 });
}

function groupMatchesModel(group: { models: string[]; title?: string }, model: string): boolean {
  const norm = model.toLowerCase().trim();
  for (const family of group.models) {
    const id = splitModelLabel(family).model;
    if (norm === id || norm.startsWith(id + "-")) return true;
  }
  const isGeminiGroup = group.models.some((m) => /gemini|orchestrator/i.test(m)) || /gemini/i.test(group.title || "");
  if (isGeminiGroup && /gemini|orchestrator/i.test(norm)) return true;
  const is3pGroup = group.models.some((m) => /claude|gpt/i.test(m)) || /claude|gpt|3p/i.test(group.title || "");
  if (is3pGroup && /claude|gpt|o[134]/i.test(norm)) return true;
  return false;
}

const MIN_CAPACITY_PCT = 2;
const RECENT_CAPACITY_FIVE = 6;
const RECENT_CAPACITY_WEEK = 3;

/** 加权分位数（q ∈ [0,1]）：在存在家庭组并发下拉噪声时，用偏高分位锚定纯本机独享成本基准。 */
function weightedQuantile(pairs: [number, number][], q: number): number {
  const list = pairs.filter(([value, weight]) => Number.isFinite(value) && weight > 0).sort((a, b) => a[0] - b[0]);
  if (!list.length) return 0;
  const target = list.reduce((sum, [, weight]) => sum + weight, 0) * Math.min(1, Math.max(0, q));
  let acc = 0;
  for (let i = 0; i < list.length; i++) {
    acc += list[i][1];
    if (acc >= target) return list[i][0];
  }
  return list[list.length - 1][0];
}

/**
 * 自动识别处于同一 Google One 家庭组共享池的多账号：
 * 当两个账号在同一额度池上已有实际消耗（>= 0.5%），且 5 小时或周窗口的官方 resetAt 秒级一致（相差 <= 10 秒）、
 * 已用百分比同步（相差 <= 1.2%），即可确认它们背后连接的是同一个家庭组共享配额桶。
 */
export function detectFamilyLinks(
  items: { id: string; shareMode: AgyShareMode; last?: AgyLast }[],
): Map<string, { familyGroupId?: string; peers: string[]; detected: boolean }> {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let cur = x;
    while (parent.get(cur) && parent.get(cur) !== cur) cur = parent.get(cur)!;
    return cur;
  };
  const union = (a: string, b: string) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };
  for (const item of items) parent.set(item.id, item.id);

  const sameBucket = (
    a: { used?: number; resetAt?: string } | undefined,
    b: { used?: number; resetAt?: string } | undefined,
  ): boolean => {
    if (!a || !b || !a.resetAt || !b.resetAt) return false;
    const ua = Number(a.used ?? 0), ub = Number(b.used ?? 0);
    if (ua < 0.5 && ub < 0.5) return false;
    const ta = Date.parse(a.resetAt), tb = Date.parse(b.resetAt);
    if (!Number.isFinite(ta) || !Number.isFinite(tb)) return false;
    return Math.abs(ta - tb) <= 10_000 && Math.abs(ua - ub) <= 1.2;
  };

  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    if (a.shareMode === "solo" || !a.last?.ok) continue;
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j];
      if (b.shareMode === "solo" || !b.last?.ok) continue;
      if (Math.abs((a.last.at || 0) - (b.last.at || 0)) > 20 * 60_000) continue;
      let shared = false;
      for (const ga of a.last.groups) {
        const pool = quotaPoolId(ga.models, ga.title);
        const gb = b.last.groups.find((g) => quotaPoolId(g.models, g.title) === pool);
        if (!gb) continue;
        if (sameBucket(ga, gb) || sameBucket(ga.week, gb.week)) {
          shared = true;
          break;
        }
      }
      if (shared) union(a.id, b.id);
    }
  }

  const byRoot = new Map<string, string[]>();
  for (const item of items) {
    const r = find(item.id);
    const list = byRoot.get(r) ?? [];
    list.push(item.id);
    byRoot.set(r, list);
  }

  const out = new Map<string, { familyGroupId?: string; peers: string[]; detected: boolean }>();
  let seq = 0;
  const rootGroupId = new Map<string, string>();
  for (const [root, members] of byRoot) {
    if (members.length > 1) {
      seq += 1;
      rootGroupId.set(root, `family:${seq}`);
    }
  }
  for (const item of items) {
    const r = find(item.id);
    const members = byRoot.get(r) ?? [item.id];
    const peers = members.filter((id) => id !== item.id);
    out.set(item.id, {
      ...(rootGroupId.has(r) ? { familyGroupId: rootGroupId.get(r) } : {}),
      peers,
      detected: peers.length > 0,
    });
  }
  return out;
}

export function agyWindowSegments(
  windowKind: "five" | "week",
  groupKeyStr: string,
  history: AgySample[],
  currentQuota: AgyWindowQuota,
  now: number,
  groupTitle?: string,
): AgyWindowSegment[] {
  const periodMs = windowKind === "five" ? FIVE_MS : WEEK_MS;
  const pickSample = (item: AgySampleGroup) =>
    windowKind === "five"
      ? { used: item.used, resetAt: item.resetAt }
      : item.weekUsed != null
        ? { used: item.weekUsed, resetAt: item.weekResetAt }
        : null;

  const rawPoints: { at: number; used: number; resetAt: number }[] = [];
  for (const sample of history) {
    if (!Number.isFinite(sample.at) || sample.at > now) continue;
    const item = pickPoolSampleGroup(sample.groups, groupKeyStr, groupTitle);
    if (!item) continue;
    const picked = pickSample(item);
    if (!picked || !Number.isFinite(picked.used)) continue;
    const rMs = picked.resetAt ? Date.parse(picked.resetAt) || 0 : 0;
    if (rMs > 0 && sample.at > rMs) continue;
    rawPoints.push({
      at: sample.at,
      used: Math.min(100, Math.max(0, Number(picked.used) || 0)),
      resetAt: rMs > 0 ? rMs : Math.floor(sample.at / periodMs) * periodMs + periodMs,
    });
  }

  const currentResetMs = currentQuota.resetAt ? Date.parse(currentQuota.resetAt) || 0 : 0;
  const currentEnded = Boolean(currentResetMs && currentResetMs <= now);
  const currentUsed = currentEnded ? 0 : Math.min(100, Math.max(0, Number(currentQuota.used) || 0));
  if (!currentEnded && currentResetMs > 0) {
    const lastPt = rawPoints[rawPoints.length - 1];
    if (
      !lastPt ||
      Math.abs(lastPt.resetAt - currentResetMs) >= SAME_WINDOW_MS ||
      Math.abs(lastPt.used - currentUsed) >= 0.05
    ) {
      rawPoints.push({ at: now, used: currentUsed, resetAt: currentResetMs });
    }
  }

  rawPoints.sort((a, b) => a.at - b.at);

  const GLITCH_SPAN_MS = 45 * 60_000;
  const groups: { resetAt: number; startAt: number; firstAt: number; list: { at: number; used: number }[] }[] = [];
  for (const pt of rawPoints) {
    const last = groups[groups.length - 1];
    if (last && Math.abs(last.resetAt - pt.resetAt) < SAME_WINDOW_MS) {
      last.resetAt = pt.resetAt;
      last.startAt = pt.resetAt - periodMs;
      last.list.push({ at: pt.at, used: pt.used });
      continue;
    }
    // 仅合并 0% 空闲等待期向前顺滑推进的 resetAt（严格要求 pt.resetAt >= last.resetAt，防止把回跳到旧窗口的正常点吸附进瞬时 0% 脏点）
    if (last && last.list.every((p) => p.used <= 0) && pt.resetAt >= last.resetAt && pt.resetAt - last.resetAt < periodMs) {
      last.resetAt = pt.resetAt;
      last.startAt = pt.resetAt - periodMs;
      last.list = [...last.list.filter((p) => p.at >= last.startAt - SAME_WINDOW_MS), { at: pt.at, used: pt.used }];
      continue;
    }
    groups.push({
      resetAt: pt.resetAt,
      startAt: pt.resetAt - periodMs,
      firstAt: pt.at,
      list: [{ at: pt.at, used: pt.used }],
    });
  }

  // 剔除夹在同一个窗口（或连续 0% 空闲期）之间的短暂瞬时脏组（如备用端点闪回 0%/旧缓存 1~3 帧后立刻恢复），
  // 防止单次接口抖动把进行中的窗口拦腰切出「窗口已提前重置」假提示并炸毁消耗速度预测。
  const cleanedGroups: typeof groups = [];
  for (let i = 0; i < groups.length; i += 1) {
    const group = groups[i];
    const prev = cleanedGroups[cleanedGroups.length - 1];
    const next = groups[i + 1];
    const spanMs = group.list[group.list.length - 1].at - group.list[0].at;
    const isShortGlitch = group.list.length <= 3 && spanMs < GLITCH_SPAN_MS;
    const isLowTransient = spanMs < 4 * HOUR && group.list.every((p) => p.used <= 1.5);
    const nextSameReset = prev
      ? groups
          .slice(i + 1, i + 4)
          .find((g) => Math.abs(prev.resetAt - g.resetAt) < SAME_WINDOW_MS && (g.list.some((p) => p.used > 0) || g === next))
      : undefined;
    // 前后回到同一个 resetAt 时，中间夹着的瞬时短抖动或持续数小时内的 0%/极低值脏组都不可能是真实重置，直接跳过合并
    if (prev && nextSameReset && (isShortGlitch || (isLowTransient && prev.list.some((p) => p.used > 0)))) {
      continue;
    }
    if (
      prev &&
      next &&
      prev.list.every((p) => p.used <= 0) &&
      next.list.every((p) => p.used <= 0) &&
      next.resetAt >= prev.resetAt &&
      next.resetAt - prev.resetAt < periodMs &&
      group.list.length <= 2 &&
      spanMs < 15 * 60_000 &&
      Math.max(...group.list.map((p) => p.used)) < 1
    ) {
      continue;
    }
    if (prev && Math.abs(prev.resetAt - group.resetAt) < SAME_WINDOW_MS) {
      prev.resetAt = group.resetAt;
      prev.startAt = group.resetAt - periodMs;
      prev.list.push(...group.list);
      continue;
    }
    if (
      prev &&
      prev.list.every((p) => p.used <= 0) &&
      group.resetAt >= prev.resetAt &&
      group.resetAt - prev.resetAt < periodMs
    ) {
      prev.resetAt = group.resetAt;
      prev.startAt = group.resetAt - periodMs;
      prev.list = [...prev.list.filter((p) => p.at >= prev.startAt - SAME_WINDOW_MS), ...group.list];
      continue;
    }
    cleanedGroups.push(group);
  }

  const segments: AgyWindowSegment[] = [];
  for (const group of cleanedGroups) {
    const previous = segments[segments.length - 1];
    const firstListAt = group.list[0]?.at ?? group.firstAt;
    let startAt = Math.max(group.startAt - SAME_WINDOW_MS, Math.min(group.startAt, firstListAt));
    let startedByReset: AgyResetStyle | undefined;
    if (previous) {
      const prevLastAt = previous.points[previous.points.length - 1].at;
      const prevHasUsage = previous.points.some((p) => p.used > 0);
      const currAllZero = group.list.every((p) => p.used <= 0);
      if (prevHasUsage && !(currAllZero && previous.points.length <= 1) && group.firstAt < previous.endAt - SAME_WINDOW_MS) {
        const cutAt = group.startAt >= prevLastAt ? Math.min(group.startAt, group.firstAt) : group.firstAt;
        previous.endAt = Math.max(prevLastAt, Math.min(previous.endAt, cutAt));
        previous.endedByReset = "moved";
        startedByReset = "moved";
        startAt = Math.max(startAt, previous.endAt);
      } else {
        startAt = Math.max(startAt, prevLastAt);
      }
    }

    let part: { at: number; used: number }[] = [];
    let partStart = startAt;
    let partStarted = startedByReset;
    for (let i = 0; i < group.list.length; i += 1) {
      const point = group.list[i];
      const prev = part[part.length - 1];
      if (prev) {
        const isInPlaceReset =
          (prev.used >= 2 && point.used <= 1 && prev.used - point.used >= 1.5) ||
          point.used < prev.used - 3;
        if (isInPlaceReset) {
          const rebound = group.list
            .slice(i + 1, i + 3)
            .some((p) => p.at - point.at < 30 * 60_000 && p.used >= prev.used - 1.5);
          if (rebound) continue;
          const cut = prev.at;
          segments.push({
            startAt: partStart,
            endAt: cut,
            resetAt: group.resetAt,
            points: part,
            endedByReset: "kept",
            ...(partStarted ? { startedByReset: partStarted } : {}),
          });
          part = [];
          partStart = cut;
          partStarted = "kept";
        }
      }
      part.push(point);
    }
    segments.push({
      startAt: partStart,
      endAt: group.resetAt,
      resetAt: group.resetAt,
      points: part,
      ...(partStarted ? { startedByReset: partStarted } : {}),
    });
  }
  return segments;
}

type LocalIntervalSample = {
  from: number;
  to: number;
  deltaPct: number;
  tokens: number;
  costUsd: number;
  effectiveCostUsd: number;
  costByModel: Record<string, number>;
};

type UncertainIntervalSample = {
  from: number;
  to: number;
  points: number;
  deltaPct: number;
  tokens: number;
  costUsd: number;
  effectiveCostUsd: number;
  costByModel: Record<string, number>;
  kind: "gap" | "near";
};

function accumulateCostByModel(target: Record<string, number>, rows: RequestRow[]) {
  for (const r of rows) {
    const c = rowEffectiveCost(r);
    if (c > 0 && r.model) target[r.model] = (target[r.model] ?? 0) + c;
  }
}

function mergeCostByModel(target: Record<string, number>, source: Record<string, number>) {
  for (const [m, c] of Object.entries(source)) {
    if (c > 0) target[m] = (target[m] ?? 0) + c;
  }
}

function normalizedCostOfMap(
  costByModel: Record<string, number> | undefined,
  fallbackCost: number,
  weights?: Record<string, number>,
): number {
  if (!weights || !costByModel) return fallbackCost;
  let hasCustom = false;
  for (const k in weights) {
    if (weights[k] !== 1) {
      hasCustom = true;
      break;
    }
  }
  if (!hasCustom) return fallbackCost;
  let total = 0;
  let rawSum = 0;
  for (const [m, c] of Object.entries(costByModel)) {
    rawSum += c;
    total += c * (weights[m] ?? 1);
  }
  return rawSum > 0 ? total : fallbackCost;
}

function normalizedCostOfRows(rows: RequestRow[], weights?: Record<string, number>): number {
  let total = 0;
  for (const r of rows) {
    const c = rowEffectiveCost(r);
    if (c > 0) total += c * (weights?.[r.model] ?? 1);
  }
  return total;
}

function robustWeightedMean(pairs: [number, number][], centerQuantile = 0.5): number {
  const valid = pairs.filter(([v, w]) => Number.isFinite(v) && v > 0 && Number.isFinite(w) && w > 0);
  if (!valid.length) return 0;
  if (valid.length === 1) return valid[0][0];
  const center = weightedQuantile(valid, centerQuantile);
  if (!(center > 0)) return 0;
  const inliers = valid.filter(([v]) => v >= center * 0.55 && v <= center * 1.85);
  const use = inliers.length ? inliers : valid;
  const sumW = use.reduce((s, [, w]) => s + w, 0);
  return sumW > 0 ? use.reduce((s, [v, w]) => s + v * w, 0) / sumW : center;
}

type SegmentAttribution = {
  localIntervals: LocalIntervalSample[];
  offIntervals: AgyOffInterval[];
  uncertainIntervals: UncertainIntervalSample[];
  rawUsedPct: number;
  offPoints: number;
};

/**
 * 对单个窗口段按相邻采样切分出「本机活跃区间」与「家庭组/他端无本机请求区间（offIntervals）」。
 * 支持服务端配额计数延迟吸附：若当前区间无请求但前 5 分钟内刚结束过本机请求，将滞后的点数并回上一段本机区间。
 */
function analyzeSegmentIntervals(
  segment: AgyWindowSegment,
  sortedGroupRows: RequestRow[],
  now: number,
): SegmentAttribution {
  const out: SegmentAttribution = {
    localIntervals: [],
    offIntervals: [],
    uncertainIntervals: [],
    rawUsedPct: 0,
    offPoints: 0,
  };
  if (!segment.points.length) return out;

  const upper = (at: number) => {
    let low = 0, high = sortedGroupRows.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (sortedGroupRows[mid].at <= at) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  const sliceRows = (fromExcl: number, toIncl: number) =>
    toIncl > fromExcl ? sortedGroupRows.slice(upper(fromExcl), upper(toIncl)) : [];

  const first = segment.points[0];
  const preRows = first.at > segment.startAt ? sliceRows(segment.startAt - 1, first.at) : [];
  const hasOrigin = first.at > segment.startAt && (first.used < 1.5 || preRows.length > 0);
  const pts = hasOrigin ? [{ at: segment.startAt, used: 0 }, ...segment.points] : [...segment.points];

  let anchor = pts[0];
  let prev = pts[0];
  let peakUsed = anchor.used;
  // 单调消费游标：保证每一条本机请求至多被归入一次本机区间（绝不因尾包吸附或回落等待而重复累加 Token）
  let consumedRowAt = segment.startAt - 1;

  for (let i = 1; i < pts.length; i++) {
    const pt = pts[i];
    if (pt.at <= anchor.at) continue;
    const stepMs = pt.at - prev.at;
    const stepDelta = pt.used - prev.used;
    // 同一窗口未发生真正重置时，后端多副本/滚动窗口可能小幅回落再回弹（如 3.1% → 2.6% → 3.1%）。
    // 使用单调高水位 peakUsed 兜底，仅对真正突破高水位的净涨幅记账，防止把抖动回弹重复累计成本机或家庭组消耗。
    const delta = pt.used - peakUsed;
    prev = pt;

    // 超过 6 小时未采样且期间净涨了点（例如电脑关机一整晚期间家人用过）：不混入容量分母；
    // 无本机请求直接记 offPoints，有少量本机请求记入 uncertainIntervals("gap") 以便后续按独享基准剥离外部占比。
    if (stepMs > MAX_INTERVAL_GAP_MS && delta >= 0.5 && stepDelta >= 0.5) {
      const gapRows = sliceRows(Math.max(anchor.at, consumedRowAt), pt.at);
      if (!gapRows.length) {
        out.offPoints += delta;
        out.offIntervals.push({ from: anchor.at, to: pt.at, points: Math.round(delta * 10) / 10, kind: "off" });
      } else {
        const sum = summarizeRows(gapRows);
        const effCost = gapRows.reduce((s, r) => s + rowEffectiveCost(r), 0);
        const costByModel: Record<string, number> = {};
        accumulateCostByModel(costByModel, gapRows);
        out.uncertainIntervals.push({
          from: anchor.at,
          to: pt.at,
          points: Math.round(delta * 10) / 10,
          deltaPct: delta,
          tokens: sum.tokens,
          costUsd: sum.costUsd,
          effectiveCostUsd: effCost,
          costByModel,
          kind: "gap",
        });
      }
      consumedRowAt = Math.max(consumedRowAt, pt.at);
      peakUsed = pt.used;
      anchor = { at: pt.at, used: peakUsed };
      continue;
    }

    const isLast = i === pts.length - 1;
    if (delta <= 0.05) {
      if (isLast) {
        // 末尾尚未再创高点但可能有刚产生的本地请求：若有上一条紧邻本机区间则吸附未消费过的尾包 Token
        const tailFrom = Math.max(anchor.at, consumedRowAt);
        const tailTo = Math.min(segment.endAt, pt.at + 60_000, now);
        const tailRows = sliceRows(tailFrom, tailTo);
        const lastLocal = out.localIntervals.at(-1);
        if (tailRows.length && lastLocal && anchor.at >= lastLocal.to - LAG_MS && anchor.at - lastLocal.to <= LAG_MS) {
          const sum = summarizeRows(tailRows);
          lastLocal.to = Math.max(lastLocal.to, pt.at);
          lastLocal.tokens += sum.tokens;
          lastLocal.costUsd += sum.costUsd;
          lastLocal.effectiveCostUsd += tailRows.reduce((s, r) => s + rowEffectiveCost(r), 0);
          accumulateCostByModel(lastLocal.costByModel, tailRows);
          consumedRowAt = Math.max(consumedRowAt, tailTo);
        }
      } else if (pt.at - anchor.at > LAG_MS) {
        // 平稳或短暂回落且超过延迟窗口：仅消费一次紧挨上一轮采样的尾包，且仅在闲置时推进时间锚点，绝不拉低高水位 peakUsed
        const trailFrom = Math.max(anchor.at, consumedRowAt);
        const trailTo = anchor.at + LAG_MS;
        const lastLocal = out.localIntervals.at(-1);
        if (lastLocal && lastLocal.to <= anchor.at && anchor.at - lastLocal.to <= LAG_MS && trailTo > trailFrom) {
          const trailing = sliceRows(trailFrom, trailTo);
          if (trailing.length) {
            const sum = summarizeRows(trailing);
            lastLocal.to = trailTo;
            lastLocal.tokens += sum.tokens;
            lastLocal.costUsd += sum.costUsd;
            lastLocal.effectiveCostUsd += trailing.reduce((s, r) => s + rowEffectiveCost(r), 0);
            accumulateCostByModel(lastLocal.costByModel, trailing);
            consumedRowAt = Math.max(consumedRowAt, trailTo);
          }
        }
        if (!sliceRows(Math.max(anchor.at + LAG_MS, consumedRowAt), pt.at).length) {
          anchor = { at: pt.at, used: peakUsed };
        }
      }
      continue;
    }
    // 微小正向抖动（0.05% < delta < 0.4%）先累积到下一次采样
    if (delta < 0.4 && !isLast) continue;

    const from = anchor.at;
    const to = pt.at;
    const baseFrom = anchor === pts[0] && hasOrigin ? segment.startAt - 1 : from;
    const rowFrom = Math.max(baseFrom, consumedRowAt);
    const rowTo = isLast ? Math.min(segment.endAt, to + 60_000, now) : to;
    const part = sliceRows(rowFrom, rowTo);
    peakUsed = pt.used;
    anchor = { at: pt.at, used: peakUsed };
    out.rawUsedPct += delta;

    if (part.length > 0) {
      const sum = summarizeRows(part);
      const effCost = part.reduce((s, r) => s + rowEffectiveCost(r), 0);
      const costByModel: Record<string, number> = {};
      accumulateCostByModel(costByModel, part);
      consumedRowAt = Math.max(consumedRowAt, rowTo);
      out.localIntervals.push({
        from,
        to,
        deltaPct: delta,
        tokens: sum.tokens,
        costUsd: sum.costUsd,
        effectiveCostUsd: effCost,
        costByModel,
      });
      continue;
    }

    // 当前区间 (from, to] 内没有本机请求：检查是否属于前一段本机请求的配额滞后刷新
    const nearBefore = sliceRows(from - LAG_MS, from);
    const lastLocal = out.localIntervals.at(-1);
    if (nearBefore.length > 0 && lastLocal && from - lastLocal.to <= LAG_MS) {
      lastLocal.to = to;
      lastLocal.deltaPct += delta;
      continue;
    }

    const nearAfter = sliceRows(to, Math.min(to + NEAR_AFTER_MS, now));
    if (!nearBefore.length && !nearAfter.length) {
      out.offPoints += delta;
      const prevOff = out.offIntervals.at(-1);
      if (prevOff && prevOff.kind === "off" && from - prevOff.to <= 30 * 60_000 && !sliceRows(prevOff.to, from).length) {
        prevOff.to = to;
        prevOff.points = Math.round((prevOff.points + delta) * 10) / 10;
      } else {
        out.offIntervals.push({ from, to, points: Math.round(delta * 10) / 10, kind: "off" });
      }
    } else {
      out.uncertainIntervals.push({
        from,
        to,
        points: Math.round(delta * 10) / 10,
        deltaPct: delta,
        tokens: 0,
        costUsd: 0,
        effectiveCostUsd: 0,
        costByModel: {},
        kind: "near",
      });
    }
  }

  return out;
}

type ShareContext = {
  mode: AgyShareMode;
  familyShared: boolean;
  familyPeers: string[];
};

const DEFAULT_SHARE_CONTEXT: ShareContext = {
  mode: "auto",
  familyShared: false,
  familyPeers: [],
};

export type AgyPoolSteadyBasis = {
  anchorModel: string | null;
  anchorLabel: string | null;
  steadyUsdPerToken: number | null;
  modelWeights: Record<string, number>;
};

const STEADY_WINDOW_MS = 14 * DAY;

/**
 * 为单个 Antigravity 额度池建立「稳态底池」折算基准：
 * - 选出近 14 天（不足则 30 天）池内主力交互模型作为展示与折算锚点；
 * - 计算主力模型的稳态聚合单价（$/Token），避免单次会话缓存命中率骤变导致整窗 Token 剧烈跳动；
 * - 从近 14 天无外部跳跃的干净 5h 窗口中拟合其他模型相对主力模型的后端配额消耗倍率（如 Carbon ≈ 2× Neon），
 *   把不同模型窗口归算到同一底池，切换模型不再导致整窗额度忽大忽小。
 */
export function buildPoolSteadyBasis(
  groupRows: RequestRow[],
  fiveSegments: AgyWindowSegment[],
  lastModels: AgyModelQuotaItem[] | undefined,
  groupModels: string[],
  now: number,
  _isFamily = false,
  precomputedFiveAnalyses?: { segment: AgyWindowSegment; attr: SegmentAttribution | null }[],
): AgyPoolSteadyBasis {
  const empty: AgyPoolSteadyBasis = { anchorModel: null, anchorLabel: null, steadyUsdPerToken: null, modelWeights: {} };
  const pricedRows = groupRows.filter((r) => r.tokens > 0 && rowEffectiveCost(r) > 0 && Boolean(r.model));
  if (!pricedRows.length) return empty;

  const interactive = pricedRows.filter((r) => Boolean(r.effort && EFFORT_SCALE[r.effort]));
  const basisAll = interactive.length >= 3 ? interactive : pricedRows;
  const recent14 = basisAll.filter((r) => r.at >= now - STEADY_WINDOW_MS);
  const anchorSource =
    recent14.length >= 10 || (recent14.length >= 3 && recent14.length * 2 >= basisAll.length)
      ? recent14
      : basisAll;

  const catalogIds = new Set<string>();
  for (const m of lastModels ?? []) if (m.model) catalogIds.add(m.model);
  for (const fam of groupModels) {
    const id = splitModelLabel(fam).model;
    if (id) catalogIds.add(id);
  }

  const stats = new Map<string, { tokens: number; cost: number; calls: number; score: number; inCatalog: boolean }>();
  for (const r of anchorSource) {
    const rec = stats.get(r.model) ?? { tokens: 0, cost: 0, calls: 0, score: 0, inCatalog: catalogIds.has(r.model) };
    rec.tokens += r.tokens;
    rec.cost += rowEffectiveCost(r);
    rec.calls += r.calls || 1;
    stats.set(r.model, rec);
  }
  let totalScore = 0;
  for (const rec of stats.values()) {
    rec.score = Math.sqrt(Math.max(0, rec.tokens) * Math.max(0, rec.cost));
    totalScore += rec.score;
  }
  const ranked = [...stats.entries()].sort((a, b) => b[1].score - a[1].score || b[1].calls - a[1].calls);
  const catalogRanked = ranked.filter(([, v]) => v.inCatalog);
  const useCatalog = catalogRanked.length > 0 && totalScore > 0 && catalogRanked[0][1].score >= totalScore * 0.2;
  const anchorModel = (useCatalog ? catalogRanked[0] : ranked[0])?.[0] ?? null;
  if (!anchorModel) return empty;

  const matchedLast = (lastModels ?? []).find((m) => m.model === anchorModel);
  const matchedGroupFam = groupModels.find((f) => splitModelLabel(f).model === anchorModel);
  const anchorLabel =
    matchedLast?.family ||
    (matchedGroupFam ? matchedGroupFam.replace(/\s*\([^)]*\)\s*$/, "").trim() : "") ||
    modelFamily(anchorModel);

  const anchorAll = basisAll.filter((r) => r.model === anchorModel);
  const anchor14 = anchorAll.filter((r) => r.at >= now - STEADY_WINDOW_MS);
  const rateRows =
    anchor14.length >= 10 || (anchor14.length >= 3 && anchor14.length * 2 >= anchorAll.length)
      ? anchor14
      : anchorAll;
  let steadyUsdPerToken: number | null = null;
  if (rateRows.length >= 3) {
    let sumTok = 0;
    let sumCost = 0;
    for (const r of rateRows) {
      sumTok += r.tokens;
      sumCost += rowEffectiveCost(r);
    }
    if (sumTok > 0 && sumCost > 0) {
      steadyUsdPerToken = sumCost / sumTok;
    }
  }

  const modelWeights: Record<string, number> = {};
  const sortedRows = [...groupRows].sort((a, b) => a.at - b.at);
  type CleanSeg = {
    ageDays: number;
    usedPct: number;
    totalCost: number;
    costByModel: Record<string, number>;
    dominantModel: string;
    dominantShare: number;
  };
  const cleanSegs: CleanSeg[] = [];
  for (let i = 0; i < fiveSegments.length; i++) {
    const seg = fiveSegments[i];
    if (seg.endAt < now - STEADY_WINDOW_MS || seg.points.length < 2) continue;
    const pre = precomputedFiveAnalyses?.[i];
    const attr = pre && pre.segment === seg && pre.attr ? pre.attr : analyzeSegmentIntervals(seg, sortedRows, now);
    const hasGap = attr.uncertainIntervals.some((u) => u.kind === "gap");
    const nearPts = attr.uncertainIntervals.reduce((s, u) => s + (u.kind === "near" ? u.deltaPct : 0), 0);
    if (attr.offPoints >= 1 || hasGap || nearPts >= 2) continue;
    let usedPct = 0;
    let totalCost = 0;
    const costByModel: Record<string, number> = {};
    for (const iv of attr.localIntervals) {
      usedPct += iv.deltaPct;
      totalCost += iv.effectiveCostUsd;
      mergeCostByModel(costByModel, iv.costByModel);
    }
    if (usedPct < 3 || totalCost <= 0) continue;
    let topModel = "";
    let topCost = 0;
    for (const [m, c] of Object.entries(costByModel)) {
      if (c > topCost) {
        topModel = m;
        topCost = c;
      }
    }
    if (!topModel) continue;
    cleanSegs.push({
      ageDays: Math.max(0, (now - seg.endAt) / DAY),
      usedPct,
      totalCost,
      costByModel,
      dominantModel: topModel,
      dominantShare: topCost / totalCost,
    });
  }

  const domSegsOf = (model: string, minShare = 0.65) =>
    cleanSegs.filter((s) => s.dominantModel === model && s.dominantShare >= minShare);
  const hasSolidEvidence = (list: CleanSeg[]) => {
    if (!list.length) return false;
    const sumPct = list.reduce((s, x) => s + x.usedPct, 0);
    return (list.length >= 2 && sumPct >= 10) || list.some((x) => x.usedPct >= 15);
  };

  const pureAnchorSegs = domSegsOf(anchorModel, 0.8);
  const anchorSegs = hasSolidEvidence(pureAnchorSegs) ? pureAnchorSegs : domSegsOf(anchorModel, 0.65);
  if (hasSolidEvidence(anchorSegs)) {
    const otherModels = [...new Set(cleanSegs.map((s) => s.dominantModel))].filter(
      (m) => m !== anchorModel && hasSolidEvidence(domSegsOf(m)),
    );
    if (otherModels.length > 0) {
      const segWeight = (s: CleanSeg) => Math.min(s.usedPct, 20) * Math.pow(0.5, s.ageDays / 5);
      const weights: Record<string, number> = { [anchorModel]: 1 };
      for (let iter = 0; iter < 2; iter++) {
        const anchorBudget = robustWeightedMean(
          anchorSegs.map((s) => {
            const normC = normalizedCostOfMap(s.costByModel, s.totalCost, weights);
            return [(normC / s.usedPct) * 100, segWeight(s)] as [number, number];
          }),
          0.5,
        );
        if (!(anchorBudget > 0)) break;
        for (const m of otherModels) {
          const pureM = domSegsOf(m, 0.8);
          const mSegs = hasSolidEvidence(pureM) ? pureM : domSegsOf(m, 0.65);
          const impliedPairs: [number, number][] = [];
          for (const s of mSegs) {
            const mCost = s.costByModel[m] ?? 0;
            if (!(mCost > 0)) continue;
            let otherCost = 0;
            for (const [k, c] of Object.entries(s.costByModel)) {
              if (k !== m) otherCost += c * (weights[k] ?? 1);
            }
            const implied = (anchorBudget * (s.usedPct / 100) - otherCost) / mCost;
            if (Number.isFinite(implied) && implied > 0.2 && implied < 4.5) {
              impliedPairs.push([implied, segWeight(s)]);
            }
          }
          if (impliedPairs.length) {
            const fitted = Math.min(2.5, Math.max(0.5, robustWeightedMean(impliedPairs, 0.5)));
            weights[m] = Math.abs(fitted - 1) < 0.15 ? 1 : Math.round(fitted * 100) / 100;
          }
        }
      }
      for (const [m, w] of Object.entries(weights)) {
        if (m !== anchorModel && w !== 1) modelWeights[m] = w;
      }
    }
  }

  return { anchorModel, anchorLabel, steadyUsdPerToken, modelWeights };
}

/**
 * 从同一额度池近 30 天配额历史中实测「5 小时涨幅 ÷ 周涨幅」稳态倍率（典型约 4.0×）。
 * 仅在至少 3 个显著活跃 5h 段观测到稳定倍率（2.0×–6.5×）时返回，避免误用于 1:1 模拟数据或无周池场景。
 */
export function observeWeekToFiveRatio(
  history: AgySample[],
  groupKeyStr: string,
  groupTitle: string | undefined,
  now: number,
): { ratio: number; count: number } | null {
  const byReset = new Map<string, { minAt: number; maxAt: number; f0: number; f1: number; w0: number; w1: number }>();
  for (const s of history) {
    if (s.at < now - KEEP_MS || s.at > now + 60_000) continue;
    const g = pickPoolSampleGroup(s.groups, groupKeyStr, groupTitle);
    if (!g || g.weekUsed == null || !g.resetAt || !g.weekResetAt) continue;
    const key = `${g.resetAt}|${g.weekResetAt}`;
    const rec = byReset.get(key);
    if (!rec) {
      byReset.set(key, { minAt: s.at, maxAt: s.at, f0: g.used, f1: g.used, w0: g.weekUsed, w1: g.weekUsed });
    } else {
      if (s.at < rec.minAt) {
        rec.minAt = s.at;
        rec.f0 = g.used;
        rec.w0 = g.weekUsed;
      }
      if (s.at > rec.maxAt) {
        rec.maxAt = s.at;
        rec.f1 = g.used;
        rec.w1 = g.weekUsed;
      }
    }
  }
  const pairs: [number, number][] = [];
  for (const rec of byReset.values()) {
    const df = rec.f1 - rec.f0;
    const dw = rec.w1 - rec.w0;
    if (df >= 5 && dw >= 1) {
      const r = df / dw;
      if (r >= 2.0 && r <= 6.5) {
        pairs.push([r, Math.min(df, 25)]);
      }
    }
  }
  if (pairs.length < 3) return null;
  const ratio = robustWeightedMean(pairs, 0.5);
  if (!(ratio >= 2.0 && ratio <= 6.5)) return null;
  return { ratio: Math.round(ratio * 100) / 100, count: pairs.length };
}

/**
 * 单个容量历史点的估算权重：
 * - 单窗权重封顶 20%（与 quota-offmachine 一致），防止一个高消耗旧窗长期碾压近期新窗；
 * - 若该窗剔除了显著外部/并发消耗（excludedPct >= 0.5%），按干净占比平方降权，降低残留轻度并发对整窗折算的下拉。
 */
function capacityPointWeight(point: AgyCapacityPoint): number {
  const capped = Math.min(Math.max(0, point.usedPct), 20);
  const excl = point.excludedPct ?? 0;
  if (excl < 0.5) return capped;
  const cleanShare = point.usedPct / Math.max(point.usedPct + excl, 0.1);
  return capped * cleanShare * cleanShare;
}

/**
 * 从近期容量历史点稳健估算整窗容量（Tokens 与等值费用）：
 * - 先以封顶权重 + 干净占比加权做近期稳健估算；
 * - 上行体制切换/旧污染保护：外部共用只会把单窗折算拉低，不可能凭空把本机真实消耗拉高。
 *   当最新连续相容尾部累计已用达到足够比例（5h ≥ 5% / 周 ≥ 2%），且最新窗口的 Token 与等值费用折算同时显著高于旧锚点时，
 *   改用与最新体制相容的窗口子集重新估算，避免旧污染窗口或旧模型档位把最新健康窗口当成离群点丢弃。
 */
export function estimateAgyCapacity(
  recent: AgyCapacityPoint[],
  windowKind: "five" | "week",
  hasCost: boolean,
): { fullTokens: number; fullCostUsd: number | null } {
  const decay = windowKind === "week" ? 0.55 : 0.85;
  const run = (list: AgyCapacityPoint[]) => ({
    fullTokens: robustRecencyEstimate(
      list.map((point) => ({ value: point.fullTokens, weight: capacityPointWeight(point) })),
      decay,
    ),
    fullCostUsd: hasCost
      ? robustRecencyEstimate(
          list.map((point) => ({ value: point.fullCostUsd, weight: capacityPointWeight(point) })),
          decay,
        )
      : 0,
  });

  let est = run(recent);
  const rawLatest = recent[recent.length - 1];
  const prevLatest = recent.length >= 2 ? recent[recent.length - 2] : undefined;
  const solidMinPct = windowKind === "week" ? MIN_CAPACITY_PCT : 5;
  // 若最新窗口才刚起步（如 5h 仅 2% 易受取整抖动偏低），但紧邻前一个实测窗口扎实（≥5%）且折算更高，用前一个扎实窗口作相容锚点
  const latest =
    rawLatest &&
    prevLatest &&
    rawLatest.usedPct < solidMinPct &&
    prevLatest.usedPct >= solidMinPct &&
    (prevLatest.excludedPct ?? 0) < prevLatest.usedPct &&
    prevLatest.fullTokens > rawLatest.fullTokens * 1.2 &&
    (!hasCost || (prevLatest.fullCostUsd > 0 && prevLatest.fullCostUsd > rawLatest.fullCostUsd * 1.2))
      ? prevLatest
      : rawLatest;
  if (
    recent.length >= 2 &&
    latest &&
    latest.fullTokens > 0 &&
    (latest.excludedPct ?? 0) < latest.usedPct &&
    est.fullTokens > 0
  ) {
    const isCompatible = (point: AgyCapacityPoint) => {
      const tokRatio = point.fullTokens / latest.fullTokens;
      if (tokRatio < 0.38 || tokRatio > 2.6) return false;
      if (hasCost && latest.fullCostUsd > 0 && point.fullCostUsd > 0) {
        const costRatio = point.fullCostUsd / latest.fullCostUsd;
        if (costRatio < 0.42 || costRatio > 2.4) return false;
      }
      return true;
    };
    let tailPct = 0;
    for (let i = recent.length - 1; i >= 0; i--) {
      if (!isCompatible(recent[i])) break;
      tailPct += recent[i].usedPct;
    }
    const costShiftedUp =
      !hasCost ||
      (latest.fullCostUsd > 0 && est.fullCostUsd > 0 && latest.fullCostUsd > est.fullCostUsd * 1.8);
    if (tailPct >= solidMinPct && latest.fullTokens > est.fullTokens * 2.0 && costShiftedUp) {
      const cohort = recent.filter(isCompatible);
      if (cohort.length) est = run(cohort);
    } else if (
      tailPct >= solidMinPct &&
      hasCost &&
      latest.fullTokens > est.fullTokens * 2.0 &&
      latest.fullCostUsd > 0 &&
      est.fullCostUsd > 0 &&
      latest.fullCostUsd >= est.fullCostUsd * 1.25
    ) {
      // 最新稳健窗口在费用口径未被剔除（非低价 Flash 单点），仅因型号切换略超 Token 2.5× 阈值被误丢时，保留最新窗口参与 Token 加权
      const weighted = recent
        .map((point, idx) => ({
          point,
          weight: capacityPointWeight(point) * Math.pow(decay, recent.length - 1 - idx),
        }))
        .filter((item) => item.point.fullTokens > 0 && item.weight > 0);
      const anchor = weightedMedian(weighted.map((item) => [item.point.fullTokens, item.weight]));
      const kept = weighted.filter((item) => {
        if (item.point === latest) return true;
        const r = anchor > 0 ? item.point.fullTokens / anchor : 1;
        return r >= 0.4 && r <= 2.5;
      });
      const sumW = kept.reduce((s, item) => s + item.weight, 0);
      if (sumW > 0) {
        est.fullTokens = kept.reduce((s, item) => s + item.point.fullTokens * item.weight, 0) / sumW;
      }
    }
  }

  return {
    fullTokens: Math.round(est.fullTokens),
    fullCostUsd: hasCost && est.fullCostUsd > 0 ? Math.round(est.fullCostUsd * 100) / 100 : null,
  };
}

function buildWindowInsight(
  windowKind: "five" | "week",
  quota: AgyWindowQuota,
  groupKeyStr: string,
  history: AgySample[],
  groupRows: RequestRow[],
  now: number,
  groupTitle?: string,
  shareCtx: ShareContext = DEFAULT_SHARE_CONTEXT,
  externalHints?: { from: number; to: number }[],
  steadyBasis?: AgyPoolSteadyBasis,
  precomputedSegments?: AgyWindowSegment[],
  precomputedAnalyses?: { segment: AgyWindowSegment; attr: SegmentAttribution | null }[],
): {
  insight: AgyWindowInsight;
  capacityHistory: AgyCapacityPoint[];
  currentAttribution?: SegmentAttribution & { coUsedPoints: number; coUsedIntervals: AgyOffInterval[] };
  allExternalIntervals: { from: number; to: number }[];
} {
  const periodMs = windowKind === "five" ? FIVE_MS : WEEK_MS;
  const resetMs = quota.resetAt ? Date.parse(quota.resetAt) || 0 : 0;
  const ended = Boolean(resetMs && resetMs <= now);
  const endAt = resetMs > 0 ? resetMs : now;
  const used = ended ? 0 : Math.min(100, Math.max(0, Number(quota.used) || 0));
  const remaining = ended ? 100 : Math.max(0, Math.round((100 - used) * 10) / 10);

  const sortedRows = [...groupRows].sort((a, b) => a.at - b.at);
  const segments = precomputedSegments ?? agyWindowSegments(windowKind, groupKeyStr, history, quota, now, groupTitle);
  const modelWeights = steadyBasis?.modelWeights;
  const curSeg =
    !ended && resetMs > 0
      ? [...segments].reverse().find((s) => Math.abs(s.resetAt - resetMs) < SAME_WINDOW_MS && !s.endedByReset)
      : !ended && !resetMs
        ? segments[segments.length - 1]
        : undefined;

  const startAt = curSeg ? curSeg.startAt : ended && resetMs > 0 ? resetMs : resetMs > 0 ? resetMs - periodMs : now - periodMs;
  const startedByReset = !ended ? curSeg?.startedByReset : undefined;
  const currentPoints = curSeg ? curSeg.points : [];

  const windowRows = ended ? [] : sortedRows.filter((r) => r.at >= startAt && r.at <= Math.min(endAt, now));
  const local = summarizeRows(windowRows);
  const soloMode = shareCtx.mode === "solo";

  // 第 1 步：对所有窗口段提取区间级归因
  const segAnalyses =
    !soloMode && precomputedAnalyses && precomputedAnalyses.length === segments.length
      ? precomputedAnalyses
      : segments.map((segment) => ({
          segment,
          attr: soloMode ? null : analyzeSegmentIntervals(segment, sortedRows, now),
        }));

  // 仅本机独享模式下不做外部扣除，但仍轻量检查近 30 天是否存在反复的无请求外部涨幅，便于界面温和提醒
  let soloObservedOffPoints: number | undefined;
  if (soloMode) {
    let soloOffTotal = 0;
    let soloOffSegs = 0;
    for (const { segment } of segAnalyses) {
      if (segment.endAt < now - KEEP_MS || segment.points.length < 2) continue;
      const probe = analyzeSegmentIntervals(segment, sortedRows, now);
      if (probe.offPoints >= 2) soloOffSegs += 1;
      soloOffTotal += probe.offPoints;
    }
    if (soloOffSegs >= 2 && soloOffTotal >= 15) {
      soloObservedOffPoints = Math.round(soloOffTotal * 10) / 10;
    }
  }

  // 第 2 步：确定近期独享等效整窗成本基准 B_ref（用于识别「同一时段本机与家庭成员并发使用」导致的单点坍缩）
  const isFamily = shareCtx.familyShared || shareCtx.mode === "family";
  const recentLimit = windowKind === "five" ? RECENT_CAPACITY_FIVE : RECENT_CAPACITY_WEEK;
  const active30Analyses = segAnalyses.filter(
    ({ segment, attr }) =>
      segment.endAt >= now - KEEP_MS &&
      Boolean(attr && (attr.rawUsedPct >= 1 || attr.offPoints >= 1)),
  );
  const narrowCount = Math.max(recentLimit + 2, 4);
  const narrowAnalyses = active30Analyses.slice(-narrowCount);
  const narrowOffSegs = narrowAnalyses.filter(({ attr }) => (attr?.offPoints ?? 0) >= 2).length;
  const narrowOffTotal = narrowAnalyses.reduce((sum, { attr }) => sum + (attr?.offPoints ?? 0), 0);
  // auto 模式下，若近窗内多段出现明确且显著的无本机请求外部涨幅（导致近窗本身被连续污染），自动放宽参考视野到 30 天；
  // 正常独享账号（无外部跳跃，如纯型号切换 Flash → Argon）或仅偶发单段外部跳跃，仍保持近窗视野，不误判。
  const autoExternalHeavy =
    !soloMode &&
    !isFamily &&
    ((narrowOffSegs >= 2 && narrowOffTotal >= 15) ||
      narrowOffSegs >= 3 ||
      (windowKind === "week" && narrowOffSegs >= 1 && (externalHints?.length ?? 0) >= 2));
  const wideRef = isFamily || autoExternalHeavy;
  const refWindowCount = wideRef
    ? (windowKind === "five" ? 30 : 8)
    : narrowCount;
  const recentAnalyses = active30Analyses.slice(-refWindowCount);
  const solidFloor = windowKind === "week" ? 0.8 : 1.5;
  const cleanSolidRates: [number, number][] = [];
  const solidRates: [number, number][] = [];
  const allRates: [number, number][] = [];
  if (!soloMode) {
    for (const { attr } of recentAnalyses) {
      if (!attr) continue;
      const segClean = attr.offPoints < 1;
      for (const iv of attr.localIntervals) {
        const normEffCost = normalizedCostOfMap(iv.costByModel, iv.effectiveCostUsd, modelWeights);
        if (iv.deltaPct >= 0.5 && normEffCost > 0) {
          const pair: [number, number] = [(normEffCost / iv.deltaPct) * 100, Math.min(iv.deltaPct, 15)];
          allRates.push(pair);
          if (iv.deltaPct >= solidFloor) {
            solidRates.push(pair);
            if (segClean) cleanSolidRates.push(pair);
          }
        }
      }
    }
  }
  const useCleanRates = wideRef && cleanSolidRates.length >= 3 && cleanSolidRates.length < solidRates.length * 0.85;
  const candidateCostRates = useCleanRates
    ? cleanSolidRates
    : solidRates.length >= 3
      ? solidRates
      : allRates;
  // 家庭组/他端并发只会向下压低 apparentCostRate（分母多了他端消耗）：
  // - 已按干净窗口段过滤时取 0.60 分位（避免 P80 把干净段顶部波动误当基线导致正常区间被过度扣除）；
  // - 未能按干净段过滤的混合池仍用 P80（家庭组/高外部占比）或 P60（常规 auto）稳健锚定。
  const refQuantile = useCleanRates ? 0.6 : wideRef ? 0.8 : 0.6;
  const soloRefFullCost =
    candidateCostRates.length >= 2
      ? weightedQuantile(candidateCostRates, refQuantile)
      : 0;

  const capacityHistory: AgyCapacityPoint[] = [];
  const normFullCostMap = new WeakMap<AgyCapacityPoint, number>();
  const allExternalIntervals: { from: number; to: number }[] = [];
  let curAttrResult: (SegmentAttribution & { coUsedPoints: number; coUsedIntervals: AgyOffInterval[] }) | undefined;

  for (const { segment, attr } of segAnalyses) {
    if (!segment.points.length) continue;
    const first = segment.points[0];
    const final = segment.points[segment.points.length - 1];
    const maxPt = segment.points.reduce((best, p) => (p.used >= best.used ? p : best), final);
    const targetPt = final.used >= maxPt.used - 0.5 ? final : maxPt;

    if (soloMode || !attr) {
      if (targetPt.used <= 0) continue;
      const endBound = Math.min(segment.endAt, targetPt.at + 60_000, now);
      const preRows =
        first.used >= 1.5 && first.at > segment.startAt
          ? sortedRows.filter((r) => r.at >= segment.startAt && r.at < first.at)
          : [];
      const useDeltaOnly = first.used >= 1.5 && first.at > segment.startAt && preRows.length === 0;
      const usedPct = useDeltaOnly ? targetPt.used - first.used : targetPt.used;
      if (usedPct < MIN_CAPACITY_PCT) continue;
      const rowStart = useDeltaOnly ? first.at : segment.startAt;
      const cRows = sortedRows.filter((r) => r.at >= rowStart && r.at <= endBound);
      const cSum = summarizeRows(cRows);
      if (cSum.tokens <= 0) continue;
      const segNormCost = normalizedCostOfRows(cRows, modelWeights);
      const pt: AgyCapacityPoint = {
        at: targetPt.at,
        startAt: rowStart,
        endAt: segment.endAt,
        resetAt: segment.resetAt,
        usedPct: Math.round(usedPct * 10) / 10,
        tokens: cSum.tokens,
        costUsd: cSum.costUsd,
        fullTokens: Math.round((cSum.tokens / usedPct) * 100),
        fullCostUsd: Math.round(((cSum.costUsd / usedPct) * 100) * 100) / 100,
        ...(segment.startedByReset ? { startedByReset: segment.startedByReset } : {}),
        ...(segment.endedByReset ? { endedByReset: segment.endedByReset } : {}),
      };
      if (segNormCost > 0) {
        normFullCostMap.set(pt, Math.round(((segNormCost / usedPct) * 100) * 100) / 100);
      }
      capacityHistory.push(pt);
      continue;
    }

    // 共享 / 家庭组防偏移模式：逐个本机区间检验是否存在「同期家庭成员并发高消耗」
    // 周窗口每个采样步长仅为 5 小时窗口的 ~1/4，须使用分窗口阈值并叠加 5h 窗口已确认的并发外部区间提示
    let cleanPct = 0;
    let cleanTokens = 0;
    let cleanCost = 0;
    const cleanCostByModel: Record<string, number> = {};
    let coUsedPoints = 0;
    let extraOffPoints = 0;
    const coUsedIntervals: AgyOffInterval[] = [];
    const extraOffIntervals: AgyOffInterval[] = [];
    const minExcessPct = windowKind === "week" ? 0.25 : isFamily ? 0.25 : 1.0;
    const minKeepExpectedPct = windowKind === "week" ? 0.4 : 1.5;
    const ratioCutoff = isFamily ? 0.55 : 0.45;

    for (const offIv of attr.offIntervals) {
      allExternalIntervals.push({ from: offIv.from, to: offIv.to });
    }

    for (const iv of attr.localIntervals) {
      const normEffCost = normalizedCostOfMap(iv.costByModel, iv.effectiveCostUsd, modelWeights);
      const impliedFullCost = iv.deltaPct > 0 && normEffCost > 0 ? (normEffCost / iv.deltaPct) * 100 : 0;
      const rawExpectedPct = soloRefFullCost > 0 ? (normEffCost / soloRefFullCost) * 100 : 0;
      const overlapsHint =
        windowKind === "week" &&
        Boolean(externalHints?.some((h) => h.from < iv.to && h.to > iv.from));
      const isCoUsedOutlier =
        soloRefFullCost > 0 &&
        impliedFullCost > 0 &&
        (
          (impliedFullCost < soloRefFullCost * ratioCutoff && iv.deltaPct - rawExpectedPct >= minExcessPct) ||
          (overlapsHint && impliedFullCost < soloRefFullCost * 0.72 && iv.deltaPct - rawExpectedPct >= 0.15)
        );

      if (isCoUsedOutlier) {
        const expectedLocalPct = Math.max(0.1, rawExpectedPct);
        const excessPct = Math.max(0, iv.deltaPct - expectedLocalPct);
        coUsedPoints += excessPct;
        coUsedIntervals.push({
          from: iv.from,
          to: iv.to,
          points: Math.round(excessPct * 10) / 10,
          kind: "co-used",
        });
        allExternalIntervals.push({ from: iv.from, to: iv.to });
        // 剥离并发外部涨幅后，若本机自身估计消耗够明显仍可按还原后的净点数温和计入，否则直接跳过污染区间
        if (expectedLocalPct >= minKeepExpectedPct) {
          cleanPct += expectedLocalPct;
          cleanTokens += iv.tokens;
          cleanCost += iv.costUsd;
          mergeCostByModel(cleanCostByModel, iv.costByModel);
        }
      } else {
        cleanPct += iv.deltaPct;
        cleanTokens += iv.tokens;
        cleanCost += iv.costUsd;
        mergeCostByModel(cleanCostByModel, iv.costByModel);
      }
    }

    // 处理不确定区间（不混入容量分母，但不再因倒减公式把长离线缺口或零请求边界区误扣给本机）：
    // - kind === "gap"（>6h 长离线缺口且含少量本机请求）：按 soloRefFullCost 估算本机理论占比，明显超额部分剥离为并发外部消耗
    // - kind === "near"（区间内本机 0 请求且未被上一段本机区间吸附）：在家庭组/已确认存在外部消耗的池子里归入外部消耗
    const hasObservedExternal = isFamily || attr.offPoints > 0 || coUsedPoints > 0;
    for (const unc of attr.uncertainIntervals) {
      if (unc.kind === "gap") {
        if (soloRefFullCost > 0) {
          const uncNormCost = normalizedCostOfMap(unc.costByModel, unc.effectiveCostUsd, modelWeights);
          const expectedLocalPct = (uncNormCost / soloRefFullCost) * 100;
          const impliedFullCost = unc.deltaPct > 0 && uncNormCost > 0 ? (uncNormCost / unc.deltaPct) * 100 : 0;
          if ((impliedFullCost === 0 || impliedFullCost < soloRefFullCost * 0.85) && unc.deltaPct - expectedLocalPct >= 0.15) {
            const excessPct = Math.max(0, unc.deltaPct - expectedLocalPct);
            coUsedPoints += excessPct;
            coUsedIntervals.push({
              from: unc.from,
              to: unc.to,
              points: Math.round(excessPct * 10) / 10,
              kind: "co-used",
            });
            allExternalIntervals.push({ from: unc.from, to: unc.to });
          }
        }
      } else if (unc.kind === "near") {
        const overlapsHint =
          windowKind === "week" &&
          Boolean(externalHints?.some((h) => h.from < unc.to && h.to > unc.from));
        if (hasObservedExternal || overlapsHint) {
          extraOffPoints += unc.deltaPct;
          extraOffIntervals.push({
            from: unc.from,
            to: unc.to,
            points: Math.round(unc.deltaPct * 10) / 10,
            kind: "off",
          });
          allExternalIntervals.push({ from: unc.from, to: unc.to });
        }
      }
    }

    const segOffPoints = attr.offPoints + extraOffPoints;
    const segOffIntervals = extraOffIntervals.length ? [...attr.offIntervals, ...extraOffIntervals] : attr.offIntervals;

    if (segment === curSeg) {
      curAttrResult = { ...attr, offPoints: segOffPoints, offIntervals: segOffIntervals, coUsedPoints, coUsedIntervals };
    }

    // 若只有单次采样（尚无相邻采样点差值），且未产出污染/异常区间、窗口起始本机就有完整记录，退回整段观察值
    if (
      cleanPct < MIN_CAPACITY_PCT &&
      segment.points.length === 1 &&
      targetPt.used >= MIN_CAPACITY_PCT &&
      attr.localIntervals.length === 0 &&
      segOffPoints === 0 &&
      coUsedPoints === 0
    ) {
      const endBound = Math.min(segment.endAt, targetPt.at + 60_000, now);
      const cRows = sortedRows.filter((r) => r.at >= segment.startAt && r.at <= endBound);
      const cSum = summarizeRows(cRows);
      if (cSum.tokens > 0 && (first.used < 1.5 || sortedRows.some((r) => r.at >= segment.startAt && r.at < first.at))) {
        cleanPct = targetPt.used;
        cleanTokens = cSum.tokens;
        cleanCost = cSum.costUsd;
        accumulateCostByModel(cleanCostByModel, cRows);
      }
    }

    if (cleanPct < MIN_CAPACITY_PCT || cleanTokens <= 0) continue;
    const excludedPct = Math.round((segOffPoints + coUsedPoints) * 10) / 10;
    const rawUsedPct = Math.round(Math.max(cleanPct + excludedPct, targetPt.used) * 10) / 10;
    const segNormCost = normalizedCostOfMap(cleanCostByModel, cleanCost, modelWeights);
    const pt: AgyCapacityPoint = {
      at: targetPt.at,
      startAt: segment.startAt,
      endAt: segment.endAt,
      resetAt: segment.resetAt,
      usedPct: Math.round(cleanPct * 10) / 10,
      ...(excludedPct >= 0.5 ? { rawUsedPct, excludedPct } : {}),
      tokens: cleanTokens,
      costUsd: Math.round(cleanCost * 10000) / 10000,
      fullTokens: Math.round((cleanTokens / cleanPct) * 100),
      fullCostUsd: Math.round(((cleanCost / cleanPct) * 100) * 100) / 100,
      ...(segment.startedByReset ? { startedByReset: segment.startedByReset } : {}),
      ...(segment.endedByReset ? { endedByReset: segment.endedByReset } : {}),
    };
    if (segNormCost > 0) {
      normFullCostMap.set(pt, Math.round(((segNormCost / cleanPct) * 100) * 100) / 100);
    }
    capacityHistory.push(pt);
  }

  const recent = capacityHistory.slice(windowKind === "five" ? -RECENT_CAPACITY_FIVE : -RECENT_CAPACITY_WEEK);
  let sumPoints = recent.reduce((sum, point) => sum + point.usedPct, 0);
  const sumTokens = recent.reduce((sum, point) => sum + point.tokens, 0);
  const sumCost = recent.reduce((sum, point) => sum + point.costUsd, 0);
  let intervals = recent.length;

  let fullTokens: number | null = null;
  let fullCostUsd: number | null = null;
  let basis: AgyWindowCapacity["basis"] = null;
  let confidence: AgyWindowCapacity["confidence"] = "insufficient";

  // 若窗口半途才开始采样且前序无本机记录，采样前的初始已用同样计入外部/历史已用，不扣在本机头上
  const preInitialExt =
    !ended && !soloMode && curSeg && curSeg.points.length > 0 && curSeg.points[0].used >= 1.5 &&
    !windowRows.some((r) => r.at < curSeg.points[0].at)
      ? curSeg.points[0].used
      : 0;

  let basisModel: string | undefined;
  const steadyRate = steadyBasis?.steadyUsdPerToken ?? null;
  if (sumPoints >= MIN_CAPACITY_PCT && sumTokens > 0) {
    const estPoints =
      sumCost > 0
        ? recent.map((point) => {
            const normCost = normFullCostMap.get(point) ?? point.fullCostUsd;
            const normTok = steadyRate && steadyRate > 0 && normCost > 0
              ? Math.round(normCost / steadyRate)
              : point.fullTokens;
            return normCost === point.fullCostUsd && normTok === point.fullTokens
              ? point
              : { ...point, fullCostUsd: normCost, fullTokens: normTok };
          })
        : recent;
    const est = estimateAgyCapacity(estPoints, windowKind, sumCost > 0);
    fullCostUsd = est.fullCostUsd;
    if (steadyRate && steadyRate > 0 && fullCostUsd != null && fullCostUsd > 0) {
      fullTokens = Math.round(fullCostUsd / steadyRate);
      basisModel = steadyBasis?.anchorLabel ?? undefined;
    } else {
      fullTokens = est.fullTokens;
    }
    basis = intervals >= 2 && sumPoints >= 5 ? "measured" : "current";
    confidence = intervals >= 3 && sumPoints >= 15 ? "medium" : sumPoints >= 5 ? "low" : "current";
  } else if (!ended && used >= MIN_CAPACITY_PCT && local.tokens > 0) {
    const extNow = !soloMode ? preInitialExt + (curAttrResult ? curAttrResult.offPoints + curAttrResult.coUsedPoints : 0) : 0;
    const netUsed = Math.max(0, used - extNow);
    if (netUsed >= MIN_CAPACITY_PCT) {
      const normLocalCost = normalizedCostOfRows(windowRows, modelWeights);
      fullCostUsd = normLocalCost > 0
        ? Math.round(((normLocalCost / netUsed) * 100) * 100) / 100
        : local.costUsd > 0
          ? Math.round(((local.costUsd / netUsed) * 100) * 100) / 100
          : null;
      if (steadyRate && steadyRate > 0 && fullCostUsd != null && fullCostUsd > 0) {
        fullTokens = Math.round(fullCostUsd / steadyRate);
        basisModel = steadyBasis?.anchorLabel ?? undefined;
      } else {
        fullTokens = Math.round((local.tokens / netUsed) * 100);
      }
      basis = "current";
      confidence = "current";
      sumPoints = netUsed;
      intervals = 1;
    }
  }

  // 第 3 步：计算当前窗口的本机 vs 家庭组/他端占比与双速率预测
  let ratePerHour: number | null = null;
  let recentRatePerHour: number | null = null;
  let localRatePerHour: number | null = null;
  let externalRatePerHour: number | null = null;
  let projected: number | null = null;
  let etaAt: number | null = null;

  const rawOffPoints = !ended && !soloMode && curAttrResult ? curAttrResult.offPoints : 0;
  let rawCoUsedPoints = !ended && !soloMode && curAttrResult ? curAttrResult.coUsedPoints : 0;
  // 家庭组整窗费用一致性校准：当已有多窗口实测满额基准且本窗口已直接观测到家庭组外部消耗时，
  // 若按区间累加后本机占比仍明显高于「本机窗口等效费用 ÷ 满额基准」（轻度并发漏网），将超额部分并入 coUsedPoints。
  if (
    !ended &&
    !soloMode &&
    isFamily &&
    fullCostUsd != null &&
    fullCostUsd > 0 &&
    basis === "measured" &&
    intervals >= 2 &&
    rawOffPoints + rawCoUsedPoints >= 1 &&
    local.tokens > 0
  ) {
    const localEffCost = normalizedCostOfRows(windowRows, modelWeights);
    if (localEffCost > 0) {
      const costImpliedLocalPct = Math.min(used, (localEffCost / fullCostUsd) * 100);
      const preCalExt = Math.min(used, preInitialExt + rawOffPoints + rawCoUsedPoints);
      const preCalLocal = Math.max(0, used - preCalExt);
      if (preCalLocal > costImpliedLocalPct * 1.25 && preCalLocal - costImpliedLocalPct >= 0.5) {
        rawCoUsedPoints += preCalLocal - costImpliedLocalPct;
      }
    }
  }
  const externalUsedPct = ended
    ? 0
    : Math.min(used, Math.round((preInitialExt + rawOffPoints + rawCoUsedPoints) * 10) / 10);
  const localUsedPct = ended
    ? 0
    : local.tokens <= 0 && !soloMode
      ? 0
      : Math.max(0, Math.round((used - externalUsedPct) * 10) / 10);

  if (!ended && currentPoints.length >= 2) {
    const first = currentPoints[0];
    const lastPt = currentPoints[currentPoints.length - 1];
    const hours = (lastPt.at - first.at) / HOUR;
    if (hours >= 1 / 6) {
      ratePerHour = Math.max(0, (lastPt.used - first.used) / hours);
      const extSpanPct = Math.min(Math.max(0, lastPt.used - first.used), rawOffPoints + rawCoUsedPoints);
      const locSpanPct = Math.max(0, lastPt.used - first.used - extSpanPct);
      localRatePerHour = Math.round((locSpanPct / hours) * 100) / 100;
      externalRatePerHour = Math.round((extSpanPct / hours) * 100) / 100;
    }
    const recentAnchor =
      [...currentPoints].reverse().find((p) => lastPt.at - p.at >= 15 * 60_000 && lastPt.at - p.at <= 2 * HOUR) ?? first;
    const recentH = (lastPt.at - recentAnchor.at) / HOUR;
    if (recentH >= 1 / 6) {
      recentRatePerHour = Math.max(0, (lastPt.used - recentAnchor.used) / recentH);
    }

    if (ratePerHour != null) {
      // 防预测偏移：若早些时候有家庭成员突发消耗，但最近 >= 20 分钟已回落平稳，优先按近期稳态速率预测剩余时长
      const allExtIntervals = curAttrResult ? [...curAttrResult.offIntervals, ...curAttrResult.coUsedIntervals] : [];
      const lastExtAt = allExtIntervals.reduce((m, iv) => Math.max(m, iv.to), 0);
      const extBurstQuieted =
        !soloMode &&
        rawOffPoints + rawCoUsedPoints >= 3 &&
        lastExtAt > 0 &&
        now - lastExtAt >= 20 * 60_000 &&
        recentRatePerHour != null &&
        recentRatePerHour < ratePerHour * 0.75;
      const forecastRate = extBurstQuieted ? recentRatePerHour! : ratePerHour;
      const leftHours = Math.max(0, (endAt - now) / HOUR);
      projected = Math.min(200, used + forecastRate * leftHours);
      const rawEta = forecastRate > 0 ? now + ((100 - used) / forecastRate) * HOUR : null;
      etaAt = rawEta && rawEta < endAt ? Math.round(rawEta) : null;
      if (extBurstQuieted) {
        ratePerHour = forecastRate;
      }
    }
  }

  const remainingShare = Math.max(0, 100 - used) / 100;
  const capacity: AgyWindowCapacity = {
    fullTokens,
    fullCostUsd,
    remainingTokens: fullTokens != null ? Math.round(fullTokens * remainingShare) : null,
    remainingCostUsd: fullCostUsd != null ? Math.round(fullCostUsd * remainingShare * 100) / 100 : null,
    basis,
    confidence,
    points: Math.round(sumPoints * 10) / 10,
    intervals,
    ...(basisModel ? { basisModel } : {}),
  };

  const shared: AgySharedBreakdown = {
    mode: shareCtx.mode,
    familyShared: shareCtx.familyShared || shareCtx.mode === "family",
    familyPeers: shareCtx.familyPeers,
    localUsedPct,
    externalUsedPct,
    offPoints: Math.round(rawOffPoints * 10) / 10,
    coUsedPoints: Math.round(rawCoUsedPoints * 10) / 10,
    localRatePerHour,
    externalRatePerHour,
    ...(soloObservedOffPoints != null ? { soloObservedOffPoints } : {}),
  };

  return {
    insight: {
      window: windowKind,
      used,
      remaining,
      ...(quota.resetAt ? { resetAt: quota.resetAt } : {}),
      startAt,
      endAt,
      ended,
      ...(startedByReset ? { startedByReset } : {}),
      ratePerHour: ratePerHour != null ? Math.round(ratePerHour * 100) / 100 : null,
      recentRatePerHour: recentRatePerHour != null ? Math.round(recentRatePerHour * 100) / 100 : null,
      ratePerDay: ratePerHour != null ? Math.round(ratePerHour * 24 * 100) / 100 : null,
      projected: projected != null ? Math.round(projected * 10) / 10 : null,
      etaAt,
      local,
      capacity,
      shared,
    },
    capacityHistory: capacityHistory.slice(-30),
    ...(curAttrResult ? { currentAttribution: curAttrResult } : {}),
    allExternalIntervals,
  };
}

function dominantEffortOf(rows: RequestRow[]): string | null {
  const weights = new Map<string, number>();
  for (const r of rows) {
    if (!r.effort || !EFFORT_SCALE[r.effort]) continue;
    weights.set(r.effort, (weights.get(r.effort) ?? 0) + (r.output || 0) + 1);
  }
  return [...weights.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

function buildModelCapacities(
  groupInsights: AgyGroupInsight[],
  lastModels: AgyModelQuotaItem[] | undefined,
  rows30: RequestRow[],
  now = Date.now(),
  poolWeights?: Map<string, Record<string, number>>,
): AgyModelCapacityRow[] {
  type Candidate = { model: string; family: string; effort: string; group: AgyGroupInsight; inCatalog: boolean };
  const candidates = new Map<string, Candidate>();

  const defaultGroup = groupInsights[0];
  const isEffortless = (model: string) => /orchestrator|^gemini-flash$/i.test(model);
  const findGroup = (family: string, model: string): AgyGroupInsight | undefined =>
    groupInsights.find((g) => groupMatchesModel(g, model) || groupMatchesModel(g, family)) ?? defaultGroup;

  for (const item of lastModels ?? []) {
    const effort = item.effort || (isEffortless(item.model) ? "" : "medium");
    const g = findGroup(item.family, item.model);
    if (!g) continue;
    const key = comboKey(item.model, effort || "default");
    if (!candidates.has(key)) {
      candidates.set(key, { model: item.model, family: item.family, effort, group: g, inCatalog: true });
    }
  }

  for (const g of groupInsights) {
    for (const family of g.models) {
      const { model } = splitModelLabel(family);
      const hasAny = [...candidates.values()].some((c) => c.model === model || c.model.startsWith(model + "-"));
      if (!hasAny) {
        const defaultEfforts = /gemini-4-argon/i.test(model)
          ? ["high", "low"]
          : isEffortless(model)
            ? [""]
            : /gemini.*flash/i.test(model)
              ? ["high", "medium"]
              : /claude/i.test(model)
                ? ["high", "low"]
                : ["medium"];
        for (const effort of defaultEfforts) {
          const key = comboKey(model, effort || "default");
          if (!candidates.has(key)) candidates.set(key, { model, family, effort, group: g, inCatalog: true });
        }
      }
    }
  }

  for (const row of rows30) {
    const hasKnownEffort = Boolean(row.effort && row.effort !== "unknown");
    if (!hasKnownEffort && [...candidates.values()].some((c) => c.model === row.model)) continue;
    const effort = hasKnownEffort ? row.effort! : "";
    const key = comboKey(row.model, effort || "default");
    if (!candidates.has(key)) {
      const g = findGroup(row.model, row.model);
      if (g) candidates.set(key, { model: row.model, family: row.model, effort, group: g, inCatalog: false });
    }
  }

  // 按额度池构建统一的基线 Token 结构：优先用近期（7 天）带思考档位的交互请求，
  // 排除无档位后台内部模型（如 gemini-3.8-flash-tiered）与极少次冷启动请求的干扰，确保各型号 / 思考档位横向可比且与整窗实测一致。
  type PoolBaseline = {
    anchorEffort: string;
    mix: AgyUsageSummary;
    hasOwn: boolean;
    totalCalls: number;
  };
  const d7Start = now - 7 * DAY;
  const poolBaselines = new Map<string, PoolBaseline>();
  for (const g of groupInsights) {
    const gRows = rows30.filter((r) => groupMatchesModel(g, r.model));
    const interactive = gRows.filter((r) => Boolean(r.effort && EFFORT_SCALE[r.effort]));
    const recentInteractive = interactive.filter((r) => r.at >= d7Start);
    const poolSource = recentInteractive.length >= 15
      ? recentInteractive
      : interactive.length >= 3
        ? interactive
        : gRows;
    const hasOwnPool = poolSource.length >= 3;
    const anchorEffort = hasOwnPool ? (dominantEffortOf(poolSource) ?? "medium") : "medium";
    const anchorRows = hasOwnPool ? poolSource.filter((r) => (r.effort || "medium") === anchorEffort) : [];
    const effectiveRows = anchorRows.length >= 5 ? anchorRows : poolSource;
    const hasOwn = effectiveRows.length >= 3;
    const mix = hasOwn
      ? summarizeRows(effectiveRows)
      : { ...DEFAULT_MIX, tokens: DEFAULT_MIX.input + DEFAULT_MIX.output, reasoning: 0, costUsd: 0, requests: 22 };
    const totalCalls = gRows.reduce((s, r) => s + (r.calls || 1), 0);
    poolBaselines.set(g.key, { anchorEffort, mix, hasOwn, totalCalls });
  }

  const MIN_OWN_COMBO_CALLS = 30;
  const out: AgyModelCapacityRow[] = [];
  for (const [key, cand] of candidates) {
    const modelRows = rows30.filter((r) => r.model === cand.model);
    const comboRows = cand.effort
      ? modelRows.filter((r) => (r.effort || "medium") === cand.effort)
      : modelRows.filter((r) => !r.effort || r.effort === "unknown");

    const rule = priceOf(cand.model) as PriceRule | null;
    const listPrice = rule
      ? { input: rule.input, output: rule.output, cacheRead: rule.cacheRead, cacheWrite: rule.cacheWrite, note: rule.note || "" }
      : null;

    const baseline = poolBaselines.get(cand.group.key) ?? {
      anchorEffort: "medium",
      mix: { ...DEFAULT_MIX, tokens: DEFAULT_MIX.input + DEFAULT_MIX.output, reasoning: 0, costUsd: 0, requests: 22 },
      hasOwn: false,
      totalCalls: 0,
    };

    const comboSum = summarizeRows(comboRows);
    const modelSum = summarizeRows(modelRows);
    const modelCalls = modelSum.requests;
    const isOwnEffortless = !cand.effort && comboSum.requests >= MIN_OWN_COMBO_CALLS;
    const baseSummary = isOwnEffortless ? comboSum : baseline.mix;
    const mixBasis: AgyModelCapacityRow["mixBasis"] = isOwnEffortless
      ? "model"
      : baseline.hasOwn
        ? (modelCalls >= MIN_OWN_COMBO_CALLS ? "model" : "group")
        : "default";

    const ratio = isOwnEffortless || !cand.effort || !EFFORT_SCALE[cand.effort]
      ? 1
      : EFFORT_SCALE[cand.effort] / (EFFORT_SCALE[baseline.anchorEffort] ?? 1);
    const scaledMix = {
      input: baseSummary.input,
      output: Math.round(baseSummary.output * ratio),
      cacheRead: baseSummary.cacheRead,
      cacheWrite: baseSummary.cacheWrite,
    };
    const scaledTotal = scaledMix.input + scaledMix.output;
    const costForMix = scaledTotal > 0 ? estimateCost(cand.model, scaledMix, { requests: baseSummary.requests > 0 ? baseSummary.requests : 1 }) : 0;
    const usdPerMTokens = costForMix > 0 && scaledTotal > 0 ? Math.round(((costForMix / scaledTotal) * 1e6) * 1000) / 1000 : null;

    // 单次调用大小：优先同一型号自身的代表性基线（按思考档位等比折算，确保同型号不同档位单调一致），否则回退到同池基线
    let tokensPerCall: number;
    if (isOwnEffortless && comboSum.tokens > 0) {
      tokensPerCall = Math.round(comboSum.tokens / comboSum.requests);
    } else if (modelCalls >= MIN_OWN_COMBO_CALLS && modelSum.tokens > 0) {
      const mAnchor = dominantEffortOf(modelRows) ?? "medium";
      const mAnchorRows = modelRows.filter((r) => (r.effort || "medium") === mAnchor);
      const mBase = mAnchorRows.length >= 10 ? summarizeRows(mAnchorRows) : modelSum;
      const mRatio = cand.effort && EFFORT_SCALE[cand.effort]
        ? EFFORT_SCALE[cand.effort] / (EFFORT_SCALE[mAnchor] ?? 1)
        : 1;
      tokensPerCall = Math.round((mBase.input + mBase.output * mRatio) / Math.max(1, mBase.requests));
    } else {
      tokensPerCall = baseSummary.requests > 0 ? Math.round(scaledTotal / baseSummary.requests) : 45_000;
    }

    const burnWeight = poolWeights?.get(cand.group.key)?.[cand.model] ?? 1;
    const effectiveUsdPerMTokens = usdPerMTokens ? usdPerMTokens * burnWeight : null;
    const fiveBudgetUsd = cand.group.five.capacity.fullCostUsd;
    const fiveDirectTokens = cand.group.five.capacity.fullTokens;
    const fiveTokens = fiveBudgetUsd != null && effectiveUsdPerMTokens
      ? Math.round((fiveBudgetUsd / effectiveUsdPerMTokens) * 1e6)
      : fiveDirectTokens != null && modelRows.length > 0
        ? Math.round(fiveDirectTokens / ratio)
        : null;
    const fiveCalls = fiveTokens != null && tokensPerCall > 0 ? Math.max(1, Math.round(fiveTokens / tokensPerCall)) : null;
    const fiveRemainingTokens = fiveTokens != null ? Math.round((fiveTokens * cand.group.five.remaining) / 100) : null;

    const weekCap = cand.group.week?.capacity;
    const weekBudgetUsd = weekCap?.fullCostUsd ?? null;
    const weekDirectTokens = weekCap?.fullTokens ?? null;
    const weekTokens = weekBudgetUsd != null && effectiveUsdPerMTokens
      ? Math.round((weekBudgetUsd / effectiveUsdPerMTokens) * 1e6)
      : weekDirectTokens != null && modelRows.length > 0
        ? Math.round(weekDirectTokens / ratio)
        : null;
    const weekCalls = weekTokens != null && tokensPerCall > 0 ? Math.max(1, Math.round(weekTokens / tokensPerCall)) : null;
    const weekRemainingTokens = weekTokens != null && cand.group.week ? Math.round((weekTokens * cand.group.week.remaining) / 100) : null;

    out.push({
      key,
      model: cand.model,
      family: cand.family,
      effort: cand.effort,
      groupKey: cand.group.key,
      groupTitle: cand.group.title,
      listPrice,
      usdPerMTokens,
      tokensPerCall,
      mixBasis,
      recentTokens: comboSum.tokens,
      recentCalls: comboSum.requests,
      recentCostUsd: comboSum.costUsd,
      fiveTokens,
      fiveCalls,
      fiveRemainingTokens,
      weekTokens,
      weekCalls,
      weekRemainingTokens,
      relative: null,
      inCatalog: cand.inCatalog,
    });
  }

  // 相对比例按各自额度池单独计算（优先以池内目录型号为 1.00× 基准），不跨池混比
  for (const g of groupInsights) {
    const poolRows = out.filter((r) => r.groupKey === g.key && r.usdPerMTokens && r.usdPerMTokens > 0);
    const catalogPoolRows = poolRows.filter((r) => r.inCatalog !== false);
    const refPool = catalogPoolRows.length ? catalogPoolRows : poolRows;
    // 相对比例按各自额度池单独计算（有本地用量时以最常用目录型号为 1.00×，无用量时以首个目录主力型号为 1.00×），不跨池混比
    const hasRecent = refPool.some((r) => r.recentTokens > 0);
    const ref = hasRecent
      ? [...refPool].sort((a, b) => b.recentTokens - a.recentTokens || a.usdPerMTokens! - b.usdPerMTokens!)[0]
      : refPool.find((r) => r.effort === "medium" || r.effort === "high") ?? refPool[0];
    if (ref?.usdPerMTokens) {
      const weights = poolWeights?.get(g.key);
      const refEff = ref.usdPerMTokens * (weights?.[ref.model] ?? 1);
      for (const row of poolRows) {
        const rowEff = row.usdPerMTokens! * (weights?.[row.model] ?? 1);
        row.relative = Math.round((refEff / rowEff) * 100) / 100;
      }
    }
  }

  return out;
}

type Cycle = { id: string; startAt: number; endAt: number; resetAt: number; used: number; sampleAt: number; active: boolean; resetCard: boolean };

function buildTimelineWindow(
  windowKind: "five" | "week",
  cycleId: string | undefined,
  accountId: string,
  last: AgyLast | undefined,
  group: AgyGroupState | undefined,
  history: AgySample[],
  rows: RequestRow[],
  now: number,
  soloMode = false,
) {
  const periodMs = windowKind === "five" ? FIVE_MS : WEEK_MS;
  const cycles: Cycle[] = [];
  const groups = group ? [group] : (last?.groups ?? []);
  const usedOf = (g: AgyGroupState) => (windowKind === "five" ? g.used : (g.week?.used ?? g.used)) || 0;
  const currentUsed = () => Math.max(0, ...groups.map(usedOf));

  const primaryGroup = group ?? groups.find((g) => usedOf(g) > 0) ?? groups[0];
  const primaryQuota = primaryGroup
    ? windowKind === "five"
      ? { used: primaryGroup.used, resetAt: primaryGroup.resetAt }
      : primaryGroup.week ?? { used: primaryGroup.used, resetAt: primaryGroup.resetAt }
    : { used: 0 };
  const segments = primaryGroup ? agyWindowSegments(windowKind, primaryGroup.key, history, primaryQuota, now, primaryGroup.title) : [];

  for (let idx = segments.length - 1; idx >= 0; idx--) {
    const seg = segments[idx];
    const start = Math.round(seg.startAt);
    const end = Math.round(seg.endAt);
    if (end <= now - KEEP_MS || end <= start) continue;
    const active = idx === segments.length - 1 && !seg.endedByReset && end > now;
    const lastPt = seg.points[seg.points.length - 1];
    const used = active ? currentUsed() : lastPt?.used ?? 0;
    cycles.push({
      id: `${start}:${end}`,
      startAt: start,
      endAt: end,
      resetAt: Math.round(seg.resetAt),
      used,
      sampleAt: lastPt?.at ?? last?.at ?? now,
      active,
      resetCard: Boolean(seg.startedByReset || seg.endedByReset),
    });
  }

  const activeResetIso = windowKind === "five" ? primaryGroup?.resetAt : (primaryGroup?.week?.resetAt ?? primaryGroup?.resetAt);
  const activeResetMs = activeResetIso ? Date.parse(activeResetIso) || 0 : 0;
  const earliestStart = cycles.length
    ? cycles[cycles.length - 1].startAt
    : activeResetMs > now
      ? activeResetMs
      : windowKind === "five"
        ? Math.ceil(now / HOUR) * HOUR
        : shiftDay(startOfDay(now), 1);

  for (let i = 0; i < 36; i++) {
    const end = Math.round(earliestStart - i * periodMs);
    const start = Math.round(end - periodMs);
    if (end <= now - KEEP_MS) break;
    if (cycles.some((c) => Math.abs(c.startAt - start) < SAME_WINDOW_MS || (start < c.endAt && end > c.startAt + SAME_WINDOW_MS))) continue;
    const active = cycles.length === 0 && i === 0 && now >= start && now <= end;
    const hasRows = rows.some((r) => r.at >= start && r.at < end);
    const hasSamples = history.some((s) => s.at >= start && s.at <= end);
    if (!active && !hasRows && !hasSamples) continue;
    const used = active ? currentUsed() : 0;
    cycles.push({
      id: `${start}:${end}`,
      startAt: start,
      endAt: end,
      resetAt: end,
      used,
      sampleAt: last?.at ?? now,
      active,
      resetCard: false,
    });
  }

  const selected = (cycleId ? cycles.find((c) => c.id === cycleId) : null) ?? cycles[0] ?? null;
  const sortedRows = [...rows].sort((a, b) => a.at - b.at);
  const observed = selected ? sortedRows.filter((r) => r.at >= selected.startAt && r.at < selected.endAt && r.at <= now) : [];
  const binMs = 60_000;
  const bins = new Map<string, { key: string; model: string; effort: string; startAt: number; endAt: number; firstAt: number; lastAt: number; count: number; calls: number; tokens: number; costUsd: number | null }>();
  for (const row of observed) {
    const effort = row.effort || "unknown";
    const key = comboKey(row.model, effort);
    const start = selected!.startAt + Math.floor((row.at - selected!.startAt) / binMs) * binMs;
    const id = `${key}|${start}`;
    const bin = bins.get(id) ?? {
      key,
      model: row.model,
      effort,
      startAt: start,
      endAt: Math.min(start + binMs, selected!.endAt),
      firstAt: row.at,
      lastAt: row.at,
      count: 0,
      calls: 0,
      tokens: 0,
      costUsd: 0,
    };
    bin.firstAt = Math.min(bin.firstAt, row.at);
    bin.lastAt = Math.max(bin.lastAt, row.at);
    bin.count += 1;
    bin.calls += row.calls || 1;
    bin.tokens += row.tokens;
    bin.costUsd = (bin.costUsd ?? 0) + (row.costUsd || 0);
    bins.set(id, bin);
  }

  const pickPct = (s: AgySample) => {
    if (group) {
      const matched = pickPoolSampleGroup(s.groups, group.key, group.title);
      if (!matched) return null;
      const v = windowKind === "five" ? matched.used : matched.weekUsed;
      return typeof v === "number" && Number.isFinite(v) ? v : null;
    }
    const vals = s.groups
      .map((g) => (windowKind === "five" ? g.used : g.weekUsed))
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    return vals.length ? Math.max(...vals) : null;
  };
  const track: { at: number; pct: number }[] = [];
  if (selected) {
    for (const s of history) {
      if (s.at > selected.endAt) break;
      const pct = pickPct(s);
      if (pct == null) continue;
      if (s.at < selected.startAt) {
        track.length = 0;
        track.push({ at: s.at, pct });
        continue;
      }
      track.push({ at: s.at, pct });
    }
    if (selected.active && last && groups.length) {
      if (!track.length || track[track.length - 1].at < (last.at || now)) {
        track.push({ at: last.at || now, pct: currentUsed() });
      }
    }
  }

  // 把选中周期内「家庭组其他成员 / 本机以外」的上涨区间传给时间线渲染橙色带与轨道
  const matchedSeg = selected
    ? segments.find((s) => Math.round(s.startAt) === selected.startAt && Math.round(s.endAt) === selected.endAt)
    : undefined;
  const segAttr = matchedSeg && !soloMode ? analyzeSegmentIntervals(matchedSeg, sortedRows, now) : null;
  const attributionIntervals = segAttr
    ? [
        ...segAttr.offIntervals.map((iv) => ({ from: iv.from, to: iv.to, points: iv.points, kind: "unmatched" as const })),
        ...segAttr.uncertainIntervals.map((iv) => ({ from: iv.from, to: iv.to, points: iv.points, kind: "uncertain" as const })),
      ].sort((a, b) => a.from - b.from)
    : [];
  const offDetected = segAttr
    ? segAttr.offIntervals.map((iv) => ({ from: iv.from, to: iv.to, points: iv.points }))
    : [];

  const curveLabel = windowKind === "five" ? "5 小时额度已用" : "周额度已用";
  const unknown = (r: RequestRow) => !r.effort || r.effort === "unknown";
  return {
    query: { kind: "antigravity", accountId, window: windowKind, cycle: cycleId },
    brand: "antigravity",
    source: "Antigravity",
    now,
    cycles,
    selected,
    quotaStale: false,
    timeline: [...bins.values()].sort((a, b) => a.startAt - b.startAt),
    binMs,
    track,
    curve: { label: group ? `${group.title || "这一组"} · ${curveLabel}` : `${curveLabel}（最高组）` },
    ...(group ? { group: { key: group.key, title: group.title || "", models: group.models } } : {}),
    attribution: { intervals: attributionIntervals },
    offMachine: {
      points: segAttr ? Math.round(segAttr.offPoints * 10) / 10 : 0,
      markedPoints: 0,
      detected: offDetected,
      marks: [] as never[],
    },
    totals: {
      tokens: observed.reduce((s, r) => s + r.tokens, 0),
      calls: observed.reduce((s, r) => s + (r.calls || 1), 0),
      records: observed.length,
      unknownEffort: observed.filter(unknown).length,
    },
  };
}

type ResolvedActiveAccount = {
  id: string;
  email: string;
  stored?: StoredAgyAccount;
  displayName: string;
  accountHint: string;
};

export class AntigravityQuota {
  private stored: Stored;
  private loading = false;
  private running = false;
  private activeLocalEmail = "";
  private activeLocalAccountId = "";
  private pending?: { manual: boolean; promise: Promise<AgyQuotaState> };
  private timer?: ReturnType<typeof setInterval>;
  private switchTimers = new Set<ReturnType<typeof setTimeout>>();
  private stopped = false;
  private readonly file = dataFile("antigravity-quota.json");
  private readonly fetcher: () => Promise<AgyStatus | null>;
  private readonly localSessionFetcher?: () => Promise<AgyLocalSession | null>;
  private readonly now: () => number;
  private rowCache?: { stamp: string; at: number; rows: RequestRow[] };
  private rowCacheTimer?: ReturnType<typeof setTimeout>;
  private rowsInflight?: { stamp: string; promise: Promise<RequestRow[]> };
  private insightCache = new Map<string, { stamp: string; at: number; insight: AgyInsight }>();

  constructor(
    private options: {
      publish?: (state: AgyQuotaState) => void;
      /** 是否存在需要完整分析面板（insight/history）的可见主窗口；为 false 时后台定时刷新跳过全量流水扫描。 */
      hasListener?: () => boolean;
      /** 后台静默刷新完成且主窗口不可见时回调，用于轻量更新托盘提示/面板与桌宠。 */
      onBackgroundUpdated?: () => void;
      notify?: (models: string[], used: number, resetAt?: string, accountLabel?: string) => void;
      notifyAt?: () => number;
      fetcher?: () => Promise<AgyStatus | null>;
      localSessionFetcher?: () => Promise<AgyLocalSession | null>;
      /** 可选的异进程加载器（Electron utilityProcess）：用于避免在主线程同步扫描几十 MB 请求流水造成界面卡死。 */
      loadRows?: (query: { from: string; to: string; since: number; until: number }) => Promise<RequestRow[]>;
      now?: () => number;
    } = {},
  ) {
    this.fetcher = options.fetcher ?? fetchAntigravityStatus;
    this.localSessionFetcher = options.localSessionFetcher;
    this.now = options.now ?? Date.now;
    const raw = readJson<Partial<Stored> | null>(this.file, null);
    this.stored = sanitizeStored(raw);
    this.running = Boolean(antigravityHub());
    const lastSpan = readAgyLoginTimeline().at(-1);
    if (lastSpan?.id) {
      this.activeLocalAccountId = lastSpan.id;
      if (lastSpan.email) this.activeLocalEmail = normalizeAgyEmail(lastSpan.email);
    }
  }

  installed() {
    return (
      antigravityDirs().some((dir) => fs.existsSync(dir)) ||
      Boolean(this.stored.last) ||
      visibleAgyAccounts().length > 0
    );
  }

  /** 判断零配置时期积攒的顶层历史采样真正属于哪个账号，防止先添加了另一个账号后被误继承。 */
  private legacyOwnerId(visible: StoredAgyAccount[]): string {
    const spans = readAgyLoginTimeline();
    const visibleIds = new Set(visible.map((a) => a.id));
    const spanOwner = (visibleIds.size ? spans.find((s) => visibleIds.has(s.id))?.id : undefined) || spans[0]?.id || "";
    if (spanOwner) return spanOwner;
    if (this.activeLocalEmail) {
      const localId = agyAccountIdOf(agyRefFromIdentity(this.activeLocalEmail));
      if (localId) return localId;
    }
    if (this.activeLocalAccountId) return this.activeLocalAccountId;
    return visible.length === 1 ? visible[0].id : "";
  }

  /** 获取或初始化某个登记账号的存储槽；仅把零配置时期的顶层历史精确继承给它的原主账号。 */
  private slotOf(accountId?: string, allowSeedFromLegacy = false): AccountSlot {
    if (!accountId || accountId === "antigravity") return this.stored;
    this.stored.accounts ??= {};
    let slot = this.stored.accounts[accountId];
    if (!slot) {
      const hasLegacyData = this.stored.history.length > 0 || Boolean(this.stored.last);
      const canSeedHere = allowSeedFromLegacy && !Object.values(this.stored.accounts).some((s) => s.history.length > 0);
      if (canSeedHere && hasLegacyData) {
        slot = {
          ...(this.stored.last ? { last: JSON.parse(JSON.stringify(this.stored.last)) } : {}),
          history: JSON.parse(JSON.stringify(this.stored.history)),
          notified: { ...this.stored.notified },
        };
      } else {
        slot = { history: [], notified: {} };
      }
      this.stored.accounts[accountId] = slot;
    }
    return slot;
  }

  forgetAccount(accountId: string) {
    const hadSlot = Boolean(this.stored.accounts?.[accountId]);
    if (hadSlot) delete this.stored.accounts![accountId];
    this.insightCache.delete(accountId);
    this.insightCache.delete("antigravity");
    // 同步清理或重绑顶层兼容槽，防止彻底删除账号后旧 last/history 留在顶层被新添加的无关账号继承
    const remaining = visibleAgyAccounts();
    const first = remaining[0];
    if (first && this.stored.accounts?.[first.id]) {
      const slot = this.stored.accounts[first.id];
      this.stored.last = slot.last;
      this.stored.history = slot.history;
      this.stored.notified = { ...slot.notified };
    } else if (!remaining.length || hadSlot) {
      delete this.stored.last;
      this.stored.history = [];
      this.stored.notified = {};
    }
    if (hadSlot || !remaining.length) {
      this.save();
      this.publish();
    }
  }

  private static readonly ROW_CACHE_TTL_MS = 5 * 60_000;

  private scheduleRowCacheEvict() {
    if (this.rowCacheTimer) clearTimeout(this.rowCacheTimer);
    this.rowCacheTimer = setTimeout(() => {
      this.rowCacheTimer = undefined;
      this.rowCache = undefined;
    }, AntigravityQuota.ROW_CACHE_TTL_MS);
    this.rowCacheTimer.unref?.();
  }

  /** 主动释放 30 天原始请求行缓存与分析缓存（窗口收进托盘或空闲修剪时调用）。 */
  trimMemory() {
    if (this.rowCacheTimer) {
      clearTimeout(this.rowCacheTimer);
      this.rowCacheTimer = undefined;
    }
    this.rowCache = undefined;
    this.rowsInflight = undefined;
    this.insightCache.clear();
    clearRequestLogCaches();
  }

  private rowsStamp(): string {
    const fileSig = (name: string) => {
      try {
        const st = fs.statSync(dataFile(name));
        return `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
      } catch {
        return "0";
      }
    };
    return `${requestsDirStamp()}|${fileSig("usage-rollups.json")}|${fileSig("antigravity-logins.json")}`;
  }

  private hasFreshRowCache(now = this.now()): boolean {
    if (!this.rowCache) return false;
    return this.rowCache.stamp === this.rowsStamp() && now - this.rowCache.at < AntigravityQuota.ROW_CACHE_TTL_MS;
  }

  /** 确定当前本机活跃的单个 Antigravity 账号（优先正在运行的本机登录，其次最近一次本机登录时间线）。 */
  private resolveActiveAccount(visible: StoredAgyAccount[]): ResolvedActiveAccount | null {
    const allStored = readAgyAccountStore().accounts;
    const spans = readAgyLoginTimeline();
    const names = agyDisplayNames(visible);

    let id = "";
    let email = "";
    let stored: StoredAgyAccount | undefined;

    if (this.activeLocalEmail) {
      stored =
        visible.find((a) => normalizeAgyEmail(a.email) === this.activeLocalEmail) ??
        allStored.find((a) => normalizeAgyEmail(a.email) === this.activeLocalEmail);
      id = stored?.id || this.activeLocalAccountId || agyAccountIdOf(agyRefFromIdentity(this.activeLocalEmail));
      email = stored?.email || this.activeLocalEmail;
    } else if (this.activeLocalAccountId) {
      stored =
        visible.find((a) => a.id === this.activeLocalAccountId) ??
        allStored.find((a) => a.id === this.activeLocalAccountId);
      const span = [...spans].reverse().find((s) => s.id === this.activeLocalAccountId);
      id = stored?.id || this.activeLocalAccountId;
      email = stored?.email || span?.email || "";
    } else if (spans.length > 0) {
      const lastSpan = spans[spans.length - 1];
      if (lastSpan?.id) {
        stored = visible.find((a) => a.id === lastSpan.id) ?? allStored.find((a) => a.id === lastSpan.id);
        id = stored?.id || lastSpan.id;
        email = stored?.email || lastSpan.email || "";
      }
    }

    if (!id && visible.length > 0) {
      stored = visible[0];
      id = stored.id;
      email = stored.email || "";
    }
    if (!id) return null;

    const visIdx = visible.findIndex((a) => a.id === id);
    let displayName = "";
    let accountHint = "";
    if (visIdx >= 0) {
      const acc = visible[visIdx];
      displayName = names[visIdx] || "";
      accountHint = acc.alias || (visible.length > 1 ? acc.email || acc.label : "");
    } else if (stored) {
      displayName = stored.alias || (email ? email.replace(/@.*$/, "").trim() : "");
      accountHint = stored.alias || email || stored.label || "";
    } else if (email) {
      const distinctIds = new Set(spans.map((s) => s.id).filter(Boolean));
      const show = distinctIds.size > 1 || visible.length > 0;
      displayName = show ? email.replace(/@.*$/, "").trim() : "";
      accountHint = show ? email : "";
    }

    return { id, email, stored, displayName, accountHint };
  }

  private buildAccountLabels(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const span of readAgyLoginTimeline()) {
      if (span.id && span.email) out[span.id] = span.email;
    }
    for (const acc of readAgyAccountStore().accounts) {
      out[acc.id] = acc.alias || acc.email || acc.label || acc.id;
    }
    return out;
  }

  private buildSwitchAccounts(visible: StoredAgyAccount[], active: ResolvedActiveAccount | null): AgySwitchAccountItem[] {
    const names = agyDisplayNames(visible);
    const activeEmailNorm = normalizeAgyEmail(active?.email || this.activeLocalEmail || "");
    const activeId = active?.id || this.activeLocalAccountId || "";
    return visible.map((acc, index) => {
      const inLocal = activeEmailNorm
        ? normalizeAgyEmail(acc.email) === activeEmailNorm
        : Boolean(activeId && acc.id === activeId);
      const canSwitch = Boolean(acc.credential?.refreshToken) && !acc.renewFailed;
      const needsLogin = Boolean(acc.renewFailed);
      return {
        id: acc.id,
        displayName: acc.alias || names[index] || acc.email || acc.label || "未命名账号",
        email: acc.email || "",
        alias: acc.alias || "",
        inLocal,
        canSwitch,
        needsLogin,
      };
    });
  }

  /** 轻量获取当前本机活跃 Antigravity 账号 ID（不触发 30 天 JSONL 流水扫描）。 */
  localAccountId(): string {
    const visible = visibleAgyAccounts();
    const active = this.resolveActiveAccount(visible);
    return active?.id || resolveAgyLocalOwner(this.now()) || visible[0]?.id || "antigravity";
  }

  /**
   * 托盘提示、托盘小面板与桌宠专用的轻量账号摘要：
   * 仅返回当前本机活跃的单个 Antigravity 账号，绝不触发几十 MB 请求流水文件的同步扫描。
   */
  lightPetAccounts(now = this.now(), pressurePrefs = readPressurePrefs()): PetAccount[] {
    const visible = visibleAgyAccounts();
    const active = this.resolveActiveAccount(visible);
    if (!active) {
      const effLast = this.effectiveLastOf(this.stored.last);
      const cached = this.insightCache.get("antigravity")?.insight;
      const single = slotToPetAccount("antigravity", "", effLast, cached, now, pressurePrefs);
      return single ? [single] : [];
    }
    const legacyOwner = this.legacyOwnerId(visible);
    const slot = this.slotOf(active.id, active.id === legacyOwner);
    const effLast = this.effectiveLastOf(slot.last);
    const cached = this.insightCache.get(active.id)?.insight;
    const single = slotToPetAccount(active.id, active.displayName, effLast, cached, now, pressurePrefs);
    return single ? [single] : [];
  }

  recentRows(now = this.now()): RequestRow[] {
    const stamp = this.rowsStamp();
    if (this.rowCache && this.rowCache.stamp === stamp && now - this.rowCache.at < AntigravityQuota.ROW_CACHE_TTL_MS) {
      return this.rowCache.rows;
    }
    const since = now - KEEP_MS;
    try {
      const res = queryRequests({
        from: dayStr(since),
        to: dayStr(now),
        since,
        until: now + 60_000,
        source: "Antigravity",
        status: "all",
        search: "",
        sort: "time",
        page: 0,
        pageSize: 1,
        all: true,
        skipSessionMeta: true,
      });
      const rows = [...res.rows].sort((a, b) => a.at - b.at);
      this.rowCache = { stamp, at: now, rows };
      this.scheduleRowCacheEvict();
      return rows;
    } catch {
      return [];
    }
  }

  /** 优先在独立扫描进程里加载最近 30 天 Antigravity 请求（并发去重 + 按文件签名缓存 5 分钟），杜绝主线程同步扫盘冻结。 */
  async ensureRecentRows(now = this.now()): Promise<RequestRow[]> {
    const stamp = this.rowsStamp();
    if (this.rowCache && this.rowCache.stamp === stamp && now - this.rowCache.at < AntigravityQuota.ROW_CACHE_TTL_MS) {
      return this.rowCache.rows;
    }
    if (!this.options.loadRows) {
      return this.recentRows(now);
    }
    if (this.rowsInflight && this.rowsInflight.stamp === stamp) {
      return this.rowsInflight.promise;
    }
    const since = now - KEEP_MS;
    const loader = this.options.loadRows;
    const promise = loader({
      from: dayStr(since),
      to: dayStr(now),
      since,
      until: now + 60_000,
    })
      .then((rows) => {
        const sorted = Array.isArray(rows) ? rows : [];
        if (!this.stopped) {
          this.rowCache = { stamp, at: this.now(), rows: sorted };
          this.scheduleRowCacheEvict();
        }
        return sorted;
      })
      .catch(() => this.rowCache?.rows ?? [])
      .finally(() => {
        if (this.rowsInflight?.promise === promise) this.rowsInflight = undefined;
      });
    this.rowsInflight = { stamp, promise };
    return promise;
  }

  /**
   * 筛选归属于目标账号（或本机同一家庭组关联账号）的本地 Antigravity 请求记录：
   * - 零配置单槽或仅登记了 1 个账号且无切换记录：全部本机 Antigravity 请求归它；
   * - 多账号模式：按 `antigravity-logins.json` 时间线切分；若目标账号与其它本机账号同属一个家庭组共享池，
   *   它们在这台电脑上的消耗共同扣减同一份配额，合并计入以保证容量折算准确。
   */
  private rowsForAccount(
    allRows: RequestRow[],
    accountId: string | undefined,
    visibleCount: number,
    familyMemberIds: Set<string>,
    inLocal: boolean,
  ): RequestRow[] {
    if (!accountId || accountId === "antigravity") return allRows;
    const spans = readAgyLoginTimeline();
    if (!spans.length) {
      if (visibleCount <= 1 || inLocal) return allRows;
      return [];
    }
    const accepted = new Set<string>([accountId, ...familyMemberIds]);
    return allRows.filter((row) => {
      const owner = resolveAgyLocalOwner(row.at, spans);
      return owner ? accepted.has(owner) : inLocal;
    });
  }

  private recordLocalCatalog(status: AgyStatus, at: number) {
    const key = tierCatalogKey(status.tier, status.plan);
    if (!key) return;
    const cat = extractTierCatalog(status, at);
    if (!cat) return;
    this.stored.localCatalogs ??= {};
    this.stored.localCatalogs[key] = cat;
  }

  private findLocalCatalogForTier(tier?: string, plan?: string): LocalTierCatalog | undefined {
    const key = tierCatalogKey(tier, plan);
    if (!key) return undefined;
    const cached = this.stored.localCatalogs?.[key];
    if (cached && cached.models.length) return cached;
    // 若尚无持久化目录（刚升级首次打开），从已保存的其他同档位本地槽位提取最新 Cascade 型号目录
    const slots: AccountSlot[] = [
      ...Object.values(this.stored.accounts ?? {}),
      this.stored,
    ];
    let best: LocalTierCatalog | undefined;
    for (const s of slots) {
      if (!s.last?.models?.length) continue;
      if (tierCatalogKey(s.last.tier, s.last.plan) !== key) continue;
      if (!hasModernGeminiRoster(s.last.models)) continue;
      const candidate = extractTierCatalog(s.last, s.last.at || 0);
      if (candidate && (!best || candidate.at >= best.at)) best = candidate;
    }
    return best;
  }

  private effectiveLastOf(last: AgyLast | undefined): AgyLast | undefined {
    if (!last || !last.groups?.length) return last;
    const catalog = this.findLocalCatalogForTier(last.tier, last.plan);
    if (!catalog) return last;
    const enriched = enrichGroupsAndModelsWithCatalog(last.groups, last.models, catalog, true);
    if (!enriched.changed) return last;
    return {
      ...last,
      groups: enriched.groups,
      ...(enriched.models?.length ? { models: enriched.models } : {}),
    };
  }

  buildInsight(
    now = this.now(),
    accountId = "antigravity",
    slot: AccountSlot = this.slotOf(accountId),
    scopedRows?: RequestRow[],
    shareCtx: ShareContext = DEFAULT_SHARE_CONTEXT,
  ): AgyInsight {
    let rollupMtime = 0;
    try {
      rollupMtime = fs.statSync(dataFile("usage-rollups.json")).mtimeMs;
    } catch { /* 还没生成账本 */ }
    const effLast = this.effectiveLastOf(slot.last);
    const rows30 = scopedRows ?? this.recentRows(now);
    const stamp = [
      accountId,
      rollupMtime,
      rows30.length,
      rows30.at(-1)?.at ?? 0,
      effLast?.at ?? 0,
      slot.history.length,
      shareCtx.mode,
      shareCtx.familyShared ? 1 : 0,
      shareCtx.familyPeers.join(","),
      (effLast?.groups ?? []).map((g) => `${g.key}:${g.used}:${g.week?.used ?? ""}`).join(","),
      (effLast?.models ?? []).length,
    ].join("|");

    const cached = this.insightCache.get(accountId);
    if (cached && cached.stamp === stamp && now >= cached.at && now - cached.at < 15_000) {
      return cached.insight;
    }

    const todayStart = startOfDay(now);
    const d7Start = now - 7 * DAY;
    const rowsToday = rows30.filter((r) => r.at >= todayStart);
    const rows7 = rows30.filter((r) => r.at >= d7Start);

    const thisHour = Math.floor(now / HOUR) * HOUR;
    const hourly = Array.from({ length: 24 }, (_, i) => {
      const hour = thisHour - (23 - i) * HOUR;
      const list = rows30.filter((r) => r.at >= hour && r.at < hour + HOUR);
      const byModel: Record<string, number> = {};
      let tokens = 0, costUsd = 0;
      for (const r of list) {
        tokens += r.tokens || 0;
        costUsd += r.costUsd || 0;
        byModel[r.model] = (byModel[r.model] || 0) + (r.tokens || 0);
      }
      return { hour, tokens, costUsd: Math.round(costUsd * 10000) / 10000, requests: list.length, byModel };
    });

    const activeRows = rows7.length ? rows7 : rows30;
    const byModelMap = new Map<string, RequestRow[]>();
    for (const r of activeRows) {
      const list = byModelMap.get(r.model) ?? [];
      list.push(r);
      byModelMap.set(r.model, list);
    }
    const models = [...byModelMap.entries()]
      .map(([model, list]) => {
        const sum = summarizeRows(list);
        const speeds = list.map((r) => r.timing?.tokensPerSec || 0).filter((v) => v > 0);
        const firsts = list.map((r) => r.timing?.firstTokenMs || 0).filter((v) => v > 0);
        const avgSpeed = speeds.length ? Math.round((speeds.reduce((a, b) => a + b, 0) / speeds.length) * 10) / 10 : null;
        const avgFirstMs = firsts.length ? Math.round(firsts.reduce((a, b) => a + b, 0) / firsts.length) : null;
        const lastEffort = [...list].reverse().find((r) => r.effort && r.effort !== "unknown")?.effort;
        return {
          model,
          ...(lastEffort ? { effort: lastEffort } : {}),
          ...sum,
          avgSpeed,
          avgFirstMs,
          lastAt: list[list.length - 1]?.at ?? 0,
        };
      })
      .sort((a, b) => b.tokens - a.tokens || b.lastAt - a.lastAt);

    const verifySummary = { match: 0, mismatch: 0, suspect: 0, unverified: 0, total: rows30.length };
    for (const r of rows30) {
      const st = r.status;
      if (st === "match") verifySummary.match++;
      else if (st === "mismatch") verifySummary.mismatch++;
      else if (st === "suspect") verifySummary.suspect++;
      else verifySummary.unverified++;
    }
    const recentRequests: AgyRecentRequest[] = rows30
      .slice(-25)
      .reverse()
      .map((r) => ({
        id: r.key,
        at: r.at,
        model: r.model,
        ...(r.effort ? { effort: r.effort } : {}),
        ...(r.requested ? { requested: r.requested } : {}),
        ...(r.returned ? { returned: r.returned } : {}),
        tokens: r.tokens,
        input: r.input,
        output: r.output,
        cacheRead: r.cacheRead,
        cacheWrite: r.cacheWrite || 0,
        reasoning: r.reasoning,
        costUsd: r.costUsd,
        priced: r.priced,
        ...(r.cwd ? { cwd: r.cwd } : {}),
        verify: { status: r.status, label: r.statusLabel, reasons: r.reasons, channel: r.channel },
        ...(r.timing ? { timing: r.timing } : {}),
      }));

    const lastGroups = effLast?.groups ?? [];
    const lastModels = (effLast?.models ?? []).map((m) => {
      if (!m.label) return m;
      const split = splitModelLabel(m.label);
      const { effort: _oldEffort, ...rest } = m;
      return {
        ...rest,
        family: split.family,
        model: split.model,
        ...(split.effort ? { effort: split.effort } : {}),
      };
    });

    const poolWeights = new Map<string, Record<string, number>>();
    const isFamilyCtx = shareCtx.familyShared || shareCtx.mode === "family";
    const groups: AgyGroupInsight[] = lastGroups.map((group) => {
      const gRows = rows30.filter((r) => groupMatchesModel(group, r.model));
      const fiveQuota: AgyWindowQuota = { used: group.used, resetAt: group.resetAt };
      const fiveSegments = agyWindowSegments("five", group.key, slot.history, fiveQuota, now, group.title);
      const sortedGroupRows = [...gRows].sort((a, b) => a.at - b.at);
      const fiveAnalyses =
        shareCtx.mode === "solo"
          ? undefined
          : fiveSegments.map((segment) => ({
              segment,
              attr: analyzeSegmentIntervals(segment, sortedGroupRows, now),
            }));
      const steadyBasis = buildPoolSteadyBasis(gRows, fiveSegments, lastModels, group.models, now, isFamilyCtx, fiveAnalyses);
      if (Object.keys(steadyBasis.modelWeights).length > 0) {
        poolWeights.set(group.key, steadyBasis.modelWeights);
      }
      const fiveRes = buildWindowInsight(
        "five",
        fiveQuota,
        group.key,
        slot.history,
        gRows,
        now,
        group.title,
        shareCtx,
        undefined,
        steadyBasis,
        fiveSegments,
        fiveAnalyses,
      );
      const weekQuota =
        group.week ??
        (() => {
          for (let i = slot.history.length - 1; i >= 0; i--) {
            const matched = pickPoolSampleGroup(slot.history[i].groups, group.key, group.title);
            if (matched && matched.weekUsed != null) {
              return { used: matched.weekUsed, resetAt: matched.weekResetAt };
            }
          }
          return undefined;
        })();
      const weekRes = weekQuota
        ? buildWindowInsight("week", weekQuota, group.key, slot.history, gRows, now, group.title, shareCtx, fiveRes.allExternalIntervals, steadyBasis)
        : null;

      // 5h ↔ 周跨窗口稳态联动：当历史实测出稳定的「周/5h 倍率」（如 4.0×）且两边均有效时，按各自干净证据权重统一底池，
      // 避免刚开新窗口或切换模型过渡期出现 5h 与周额度互相矛盾。
      if (weekRes && fiveRes.insight.capacity.fullCostUsd && weekRes.insight.capacity.fullCostUsd) {
        const ratioObs = observeWeekToFiveRatio(slot.history, group.key, group.title, now);
        if (ratioObs) {
          const fUsd = fiveRes.insight.capacity.fullCostUsd;
          const wUsd = weekRes.insight.capacity.fullCostUsd;
          const impliedFiveFromWeek = wUsd / ratioObs.ratio;
          const spread = Math.max(fUsd / impliedFiveFromWeek, impliedFiveFromWeek / fUsd);
          if (spread <= 2.5) {
            const recentFive = fiveRes.capacityHistory.slice(-RECENT_CAPACITY_FIVE);
            const recentWeek = weekRes.capacityHistory.slice(-RECENT_CAPACITY_WEEK);
            const fiveEvidence = recentFive.reduce((s, p) => s + capacityPointWeight(p), 0) || fiveRes.insight.capacity.points;
            const weekScale = Math.min(ratioObs.ratio, 4);
            const weekEvidence =
              recentWeek.reduce((s, p) => s + Math.min(capacityPointWeight(p) * weekScale, 40), 0) ||
              weekRes.insight.capacity.points * weekScale;
            if (fiveEvidence + weekEvidence > 0) {
              const steadyFiveUsd = Math.round(((fUsd * fiveEvidence + impliedFiveFromWeek * weekEvidence) / (fiveEvidence + weekEvidence)) * 100) / 100;
              const steadyWeekUsd = Math.round(steadyFiveUsd * ratioObs.ratio * 100) / 100;
              const applyAligned = (win: AgyWindowInsight, alignedUsd: number, origUsd: number) => {
                const cap = win.capacity;
                const remShare = Math.max(0, 100 - win.used) / 100;
                cap.fullCostUsd = alignedUsd;
                cap.remainingCostUsd = Math.round(alignedUsd * remShare * 100) / 100;
                if (steadyBasis.steadyUsdPerToken && steadyBasis.steadyUsdPerToken > 0) {
                  cap.fullTokens = Math.round(alignedUsd / steadyBasis.steadyUsdPerToken);
                  cap.remainingTokens = Math.round(cap.fullTokens * remShare);
                  if (steadyBasis.anchorLabel) cap.basisModel = steadyBasis.anchorLabel;
                } else if (cap.fullTokens != null && origUsd > 0) {
                  cap.fullTokens = Math.round(cap.fullTokens * (alignedUsd / origUsd));
                  cap.remainingTokens = Math.round(cap.fullTokens * remShare);
                }
              };
              applyAligned(fiveRes.insight, steadyFiveUsd, fUsd);
              applyAligned(weekRes.insight, steadyWeekUsd, wUsd);
            }
          }
        }
      }

      const rawItems = lastModels.filter(
        (m) => group.models.includes(m.family) || group.models.includes(modelFamily(m.label || m.family)),
      );
      const itemSource: AgyModelQuotaItem[] = rawItems.length
        ? rawItems
        : group.models.map((family) => {
            const { model, effort } = splitModelLabel(family);
            return {
              label: family,
              family,
              model,
              ...(effort ? { effort } : {}),
              used: group.used,
              resetAt: group.resetAt,
              ...(weekQuota ? { weekUsed: weekQuota.used, weekResetAt: weekQuota.resetAt } : {}),
            };
          });

      const items: AgyGroupModelItem[] = itemSource.map((item) => {
        const matchRow = (r: RequestRow) =>
          r.model === item.model && (!item.effort || !r.effort || r.effort === "unknown" || r.effort === item.effort);
        const itemRows30 = gRows.filter(matchRow);
        const itemRows7 = itemRows30.filter((r) => r.at >= d7Start);
        const wUsed = item.weekUsed ?? weekQuota?.used;
        return {
          label: item.label,
          family: item.family,
          model: item.model,
          ...(item.effort ? { effort: item.effort } : {}),
          used: item.used,
          remaining: Math.max(0, Math.round((100 - item.used) * 10) / 10),
          ...(item.resetAt ? { resetAt: item.resetAt } : {}),
          ...(wUsed != null ? { weekUsed: wUsed, weekRemaining: Math.max(0, Math.round((100 - wUsed) * 10) / 10) } : {}),
          ...(item.weekResetAt || weekQuota?.resetAt ? { weekResetAt: item.weekResetAt ?? weekQuota?.resetAt } : {}),
          d7: summarizeRows(itemRows7),
          d30: summarizeRows(itemRows30),
        };
      });

      const defaultTitle = group.models.some((m) => /gemini|orchestrator/i.test(m)) ? "Gemini Models" : "Claude and GPT models";
      return {
        key: group.key,
        title: group.title || defaultTitle,
        models: group.models,
        five: fiveRes.insight,
        week: weekRes ? weekRes.insight : null,
        items,
        capacityHistory: {
          five: fiveRes.capacityHistory,
          week: weekRes ? weekRes.capacityHistory : [],
        },
      };
    });

    const kb = loadKnowledge();
    const modelCapacities = buildModelCapacities(groups, lastModels, rows30, now, poolWeights);

    const insight: AgyInsight = {
      now,
      conversations: antigravityConversationFiles().length,
      sampleCount: slot.history.length,
      groups,
      localUsage: {
        today: summarizeRows(rowsToday),
        d7: summarizeRows(rows7),
        d30: summarizeRows(rows30),
        lastAt: rows30.at(-1)?.at ?? null,
        hourly,
        models,
        recentRequests,
        verifySummary,
      },
      modelCapacities,
      priceSource: { version: kb.knowledge.version, updatedAt: kb.knowledge.updatedAt },
    };
    this.insightCache.set(accountId, { stamp, at: now, insight });
    return insight;
  }

  state(): AgyQuotaState {
    const now = this.now();
    const since = now - SHOW_MS;
    const allRows = this.recentRows(now);
    const visible = visibleAgyAccounts();
    const active = this.resolveActiveAccount(visible);
    const switchAccounts = this.buildSwitchAccounts(visible, active);
    const accountLabels = this.buildAccountLabels();

    if (!active) {
      const effLast = this.effectiveLastOf(this.stored.last);
      const insight = this.buildInsight(now, "antigravity", this.stored, allRows, DEFAULT_SHARE_CONTEXT);
      return {
        installed: this.installed(),
        running: this.running,
        loading: this.loading,
        conversations: insight.conversations,
        ...(effLast ? { last: effLast } : {}),
        history: this.stored.history.filter((sample) => sample.at >= since),
        insight,
        registeredCount: visible.length,
        multiAccount: false,
        accounts: [],
        switchAccounts,
        accountLabels,
      };
    }

    const legacyOwner = this.legacyOwnerId(visible);
    const names = agyDisplayNames(visible);
    const slot = this.slotOf(active.id, active.id === legacyOwner);

    // 仍基于已留存的各账号最近快照做家庭组共享池识别，以便当前运行账号的容量防偏移校准与同池请求归并保持准确
    const linkCandidates = visible.some((a) => a.id === active.id)
      ? visible
      : [
          ...visible,
          {
            id: active.id,
            ref: active.id.replace(/^antigravity:/, ""),
            email: active.email,
            label: active.email || active.displayName || "账号",
            shareMode: active.stored?.shareMode ?? "auto",
            createdAt: 0,
            lastSeenAt: 0,
          } as StoredAgyAccount,
        ];
    const linkInput = linkCandidates.map((acc) => ({
      id: acc.id,
      shareMode: normalizeShareMode(acc.shareMode),
      last: this.stored.accounts?.[acc.id]?.last ?? (acc.id === legacyOwner ? this.stored.last : undefined),
    }));
    const familyLinks = detectFamilyLinks(linkInput);
    const nameById = new Map<string, string>();
    visible.forEach((acc, i) => {
      nameById.set(acc.id, names[i] || acc.alias || acc.email.replace(/@.*$/, "") || "账号");
    });

    const shareMode = normalizeShareMode(active.stored?.shareMode);
    const link = familyLinks.get(active.id);
    const peerIds = link?.peers ?? [];
    const peerNames = peerIds.map((id) => nameById.get(id) || id);
    const familyShared = shareMode === "family" || Boolean(link?.detected);
    const scopedRows = this.rowsForAccount(allRows, active.id, Math.max(visible.length, 1), new Set(peerIds), true);
    const shareCtx: ShareContext = {
      mode: shareMode,
      familyShared,
      familyPeers: peerNames,
    };
    const effLast = this.effectiveLastOf(slot.last);
    const insight = this.buildInsight(now, active.id, slot, scopedRows, shareCtx);
    const history = slot.history.filter((sample) => sample.at >= since);

    const activeState: AgyAccountQuotaState = {
      id: active.id,
      displayName: active.displayName,
      accountHint: active.accountHint,
      inLocal: true,
      cloudAuth: false,
      usable: this.running,
      autoRenew: Boolean(active.stored?.credential?.refreshToken) && !active.stored?.renewFailed,
      waitLocal: false,
      needsLogin: false,
      shareMode,
      ...(link?.familyGroupId ? { familyGroupId: link.familyGroupId } : {}),
      familyShared,
      familyPeers: peerNames,
      loading: this.loading,
      ...(effLast ? { last: effLast } : {}),
      history,
      insight,
    };

    return {
      installed: this.installed(),
      running: this.running,
      loading: this.loading,
      conversations: insight.conversations,
      ...(effLast ? { last: effLast } : {}),
      history,
      insight,
      activeAccountId: active.id,
      registeredCount: visible.length,
      multiAccount: false,
      accounts: [activeState],
      switchAccounts,
      accountLabels,
    };
  }

  timeline(query?: unknown) {
    const now = this.now();
    const q = (query && typeof query === "object" ? query : {}) as {
      accountId?: unknown;
      cycles?: Record<string, unknown>;
    };
    const cycles = q.cycles && typeof q.cycles === "object" ? q.cycles : {};
    const cycle = (id: string) => {
      const v = cycles[id];
      return typeof v === "string" && /^\d{1,16}:\d{1,16}$/.test(v) ? v : undefined;
    };

    const visible = visibleAgyAccounts();
    const active = this.resolveActiveAccount(visible);
    const rawAccountId = typeof q.accountId === "string" && q.accountId ? q.accountId : "antigravity";
    const explicit = rawAccountId.startsWith("antigravity:") ? rawAccountId : "";
    const matchedAcc = explicit ? visible.find((a) => a.id === explicit) : undefined;
    const effectiveId = explicit || active?.id || "antigravity";
    const targetAcc = matchedAcc ?? (effectiveId === active?.id ? active?.stored : visible.find((a) => a.id === effectiveId));
    const legacyOwner = this.legacyOwnerId(visible);
    const slot = effectiveId !== "antigravity" ? this.slotOf(effectiveId, effectiveId === legacyOwner) : this.stored;
    const soloMode = targetAcc ? normalizeShareMode(targetAcc.shareMode) === "solo" : false;

    const allRows = this.recentRows(now);
    let rows = allRows;
    if (effectiveId !== "antigravity") {
      const linkInput = visible.map((acc) => ({
        id: acc.id,
        shareMode: normalizeShareMode(acc.shareMode),
        last: this.stored.accounts?.[acc.id]?.last ?? (acc.id === legacyOwner ? this.stored.last : undefined),
      }));
      const links = detectFamilyLinks(linkInput).get(effectiveId);
      const inLocal = Boolean(active && effectiveId === active.id);
      rows = this.rowsForAccount(allRows, effectiveId, Math.max(visible.length, 1), new Set(links?.peers ?? []), inLocal);
    }

    const last = slot.last;
    const history = slot.history;
    const groups = last?.groups ?? [];
    const outAccountId = rawAccountId.startsWith("antigravity:") ? rawAccountId : "antigravity";

    if (!groups.length) {
      return {
        kind: "antigravity",
        accountId: outAccountId,
        labels: { five: "5 小时", week: "周额度" },
        windows: [
          { id: "five", kind: "five", label: "5 小时" },
          { id: "week", kind: "week", label: "周额度" },
        ],
        five: buildTimelineWindow("five", cycle("five"), outAccountId, last, undefined, history, rows, now, soloMode),
        week: buildTimelineWindow("week", cycle("week"), outAccountId, last, undefined, history, rows, now, soloMode),
      };
    }

    const owner = new Map<RequestRow, number>();
    for (const row of rows) {
      const index = groups.findIndex((g) => groupMatchesModel(g, row.model || ""));
      owner.set(row, index < 0 ? 0 : index);
    }
    const out: Record<string, unknown> = { kind: "antigravity", accountId: outAccountId, labels: {} };
    const windows: { id: string; kind: "five" | "week"; label: string; group: string }[] = [];
    groups.forEach((group, index) => {
      const groupRows = rows.filter((row) => owner.get(row) === index);
      const title = group.title || group.models.join(" / ") || `第 ${index + 1} 组`;
      const kinds: ("five" | "week")[] = ["five", ...(group.week ? (["week"] as const) : [])];
      for (const kind of kinds) {
        const id = `g${index}-${kind}`;
        const label = `${title} · ${kind === "five" ? "5 小时" : "周额度"}`;
        windows.push({ id, kind, label, group: group.key });
        (out.labels as Record<string, string>)[id] = label;
        out[id] = buildTimelineWindow(kind, cycle(id), outAccountId, last, group, history, groupRows, now, soloMode);
      }
    });
    out.windows = windows;
    return out;
  }

  async stateAsync(): Promise<AgyQuotaState> {
    await this.ensureRecentRows(this.now());
    return this.state();
  }

  async timelineAsync(query?: unknown) {
    await this.ensureRecentRows(this.now());
    return this.timeline(query);
  }

  async speedAsync(days: number, accountId?: string): Promise<SpeedSeries> {
    const now = this.now();
    if (days > 0 && days <= 30) {
      await this.ensureRecentRows(now);
      return this.speed(days, accountId);
    }
    if (!this.options.loadRows) return this.speed(days, accountId);
    const since = days > 0 ? now - days * DAY : 0;
    const baseRows = await this.options.loadRows({
      from: dayStr(since || now - 365 * DAY),
      to: dayStr(now),
      since,
      until: now + 60_000,
    }).catch(() => this.ensureRecentRows(now));
    return this.computeSpeed(days, accountId, baseRows, now);
  }

  speed(days: number, accountId?: string): SpeedSeries {
    const now = this.now();
    const since = days > 0 ? now - days * DAY : 0;
    const baseRows =
      days > 0 && days <= 30
        ? this.recentRows(now)
        : (() => {
            try {
              return queryRequests({
                from: dayStr(since || now - 365 * DAY),
                to: dayStr(now),
                since,
                until: now + 60_000,
                source: "Antigravity",
                status: "all",
                search: "",
                sort: "time",
                page: 0,
                pageSize: 1,
                all: true,
                skipSessionMeta: true,
              }).rows;
            } catch {
              return this.recentRows(now);
            }
          })();
    return this.computeSpeed(days, accountId, baseRows, now);
  }

  private computeSpeed(days: number, accountId: string | undefined, baseRows: RequestRow[], now: number): SpeedSeries {
    const since = days > 0 ? now - days * DAY : 0;

    const visible = visibleAgyAccounts();
    const active = this.resolveActiveAccount(visible);
    const effectiveId = accountId && accountId.startsWith("antigravity:") ? accountId : active?.id;
    let rows = baseRows;
    if (effectiveId && effectiveId.startsWith("antigravity:")) {
      const inLocal = Boolean(active && effectiveId === active.id);
      const legacyOwner = this.legacyOwnerId(visible);
      const links = detectFamilyLinks(
        visible.map((acc) => ({
          id: acc.id,
          shareMode: normalizeShareMode(acc.shareMode),
          last: this.stored.accounts?.[acc.id]?.last ?? (acc.id === legacyOwner ? this.stored.last : undefined),
        })),
      ).get(effectiveId);
      rows = this.rowsForAccount(baseRows, effectiveId, Math.max(visible.length, 1), new Set(links?.peers ?? []), inLocal);
    }

    const measured = rows
      .filter((row) => row.at >= since && row.at <= now && row.timing && (row.timing.tokensPerSec || row.timing.firstTokenMs))
      .map((row) => ({
        at: row.at,
        model: row.model,
        fast: false,
        speed: row.timing!.tokensPerSec || 0,
        first: row.timing!.firstTokenMs || 0,
        output: row.output,
      }));
    return speedSeriesOf(measured, since, now);
  }

  start() {
    this.stopped = false;
  }
  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const t of this.switchTimers) clearTimeout(t);
    this.switchTimers.clear();
    if (this.rowCacheTimer) clearTimeout(this.rowCacheTimer);
    this.rowCacheTimer = undefined;
    this.rowCache = undefined;
  }
  reschedule(everyMs: number) {
    if (this.timer) clearInterval(this.timer);
    const ms = Math.max(30_000, everyMs);
    this.timer = setInterval(() => {
      void this.refresh(false);
    }, ms);
    this.timer.unref?.();
  }

  publish() {
    if (this.stopped || !this.options.publish) return;
    if (this.options.loadRows && !this.hasFreshRowCache(this.now())) {
      void this.publishAsync();
      return;
    }
    this.options.publish(this.state());
  }
  async publishAsync() {
    if (this.stopped || !this.options.publish) return;
    const next = await this.stateAsync();
    if (!this.stopped) this.options.publish?.(next);
  }
  private save() {
    try {
      writeJson(this.file, this.stored);
    } catch { /* 存不下来：这次的结果还在内存里 */ }
  }

  /** 切换本机 Antigravity 账号后立刻同步当前活跃身份（界面立即替换到目标账号并展示其留存记录），重启就绪后补刷实时额度。 */
  onAccountSwitched(email: string, restarted: boolean) {
    const norm = normalizeAgyEmail(email);
    const at = this.now();
    if (norm) {
      this.activeLocalEmail = norm;
      this.activeLocalAccountId = recordAgyLocalLogin(email, at);
    }
    this.running = Boolean(restarted);
    this.publish();
    if (restarted && !this.stopped) {
      for (const delay of [5_000, 12_000]) {
        const t = setTimeout(() => {
          this.switchTimers.delete(t);
          if (this.stopped) return;
          void this.syncLocalLogin()
            .then(() => this.refresh(false))
            .catch(() => {});
        }, delay);
        t.unref?.();
        this.switchTimers.add(t);
      }
    }
  }

  /** 快速同步本机正在运行的 Antigravity IDE 登录态到时间线（供刷新前调用，Antigravity 未开时零开销）。 */
  async syncLocalLogin(): Promise<void> {
    if (this.options.fetcher && !this.localSessionFetcher) return;
    if (!this.localSessionFetcher && !antigravityHub()) return;
    const sess = await (this.localSessionFetcher ? this.localSessionFetcher() : fetchAntigravityLocalSession()).catch(() => null);
    if (!sess) return;
    this.running = true;
    const at = this.now();
    if (sess.email) {
      this.activeLocalEmail = normalizeAgyEmail(sess.email);
      this.activeLocalAccountId = recordAgyLocalLogin(sess.email, at);
      if (readAgyAccountStore().accounts.length > 0) {
        try {
          rememberAgyAccount({ email: sess.email, label: sess.email || sess.name }, false, at);
        } catch { /* 尊重 removed / hidden */ }
      }
    }
  }

  refresh(manual: boolean, _targetAccountId?: string): Promise<AgyQuotaState> {
    if (this.pending) {
      const pending = this.pending;
      if (manual ? pending.manual : true) return pending.promise;
      const rerun = () => this.refresh(manual);
      return pending.promise.then(rerun, rerun);
    }
    if (!manual && !this.localSessionFetcher && !this.options.fetcher && !antigravityHub() && !antigravityDirs().some((dir) => fs.existsSync(dir))) {
      if (this.options.hasListener && !this.options.hasListener()) {
        return Promise.resolve({ installed: this.installed(), running: this.running, loading: false, history: [], registeredCount: visibleAgyAccounts().length, multiAccount: false, accounts: [] });
      }
      return Promise.resolve(this.state());
    }
    const promise = Promise.resolve().then(() => this.refreshNow(manual)).finally(() => {
      this.pending = undefined;
    });
    this.pending = { manual, promise };
    return promise;
  }

  private applyStatusToSlot(slot: AccountSlot, status: AgyStatus, at: number, accountLabel?: string) {
    const groups = status.groups.map((group) => ({ ...group, key: groupKey(group.models) }));
    slot.last = {
      at,
      ok: true,
      plan: status.plan || undefined,
      tier: status.tier,
      groups,
      ...(status.models?.length ? { models: status.models } : {}),
      ...(status.credits ? { credits: status.credits } : {}),
    };
    this.record(at, groups, slot);
    this.check(groups, slot, accountLabel);
  }

  private async refreshNow(manual: boolean): Promise<AgyQuotaState> {
    this.loading = true;
    if (manual) this.publish();
    const at = this.now();
    let nextState!: AgyQuotaState;

    try {
      let localSession: AgyLocalSession | null = null;
      if (this.localSessionFetcher) {
        localSession = await this.localSessionFetcher();
      } else if (this.options.fetcher) {
        const st = await this.fetcher();
        if (st) localSession = { status: st, email: this.activeLocalEmail, name: "" };
      } else {
        localSession = await fetchAntigravityLocalSession().catch(() => null);
      }

      this.running = Boolean(localSession);
      if (localSession) {
        if (localSession.email) {
          this.activeLocalEmail = normalizeAgyEmail(localSession.email);
          this.activeLocalAccountId = recordAgyLocalLogin(localSession.email, at);
          if (readAgyAccountStore().accounts.length > 0) {
            try {
              rememberAgyAccount({ email: localSession.email, label: localSession.email || localSession.name }, false, at);
            } catch { /* 尊重 removed / hidden */ }
          }
        }
        const visible = visibleAgyAccounts();
        const legacyOwner = this.legacyOwnerId(visible);
        const active = this.resolveActiveAccount(visible);
        const slot = active ? this.slotOf(active.id, active.id === legacyOwner) : this.stored;
        this.recordLocalCatalog(localSession.status, at);
        this.applyStatusToSlot(slot, localSession.status, at, active?.displayName || undefined);
      } else if (manual) {
        const visible = visibleAgyAccounts();
        const legacyOwner = this.legacyOwnerId(visible);
        const active = this.resolveActiveAccount(visible);
        const slot = active ? this.slotOf(active.id, active.id === legacyOwner) : this.stored;
        slot.last = {
          ...(slot.last ?? { groups: [] }),
          at: slot.last?.at ?? at,
          ok: slot.last?.ok ?? false,
          error: "Antigravity 没有在运行，打开它之后才能查到额度",
        };
      }
    } catch (error) {
      this.running = Boolean(antigravityHub());
      log.warn("antigravity", "额度查询失败：" + errorText(error));
      const visible = visibleAgyAccounts();
      const legacyOwner = this.legacyOwnerId(visible);
      const active = this.resolveActiveAccount(visible);
      const slot = active ? this.slotOf(active.id, active.id === legacyOwner) : this.stored;
      slot.last = {
        ...(slot.last ?? { groups: [] }),
        at: slot.last?.ok ? slot.last.at : at,
        ok: false,
        error: error instanceof Error ? error.message : "查询失败",
      };
    } finally {
      this.loading = false;
      this.save();
      const skipFull = !manual && Boolean(this.options.hasListener && !this.options.hasListener());
      if (skipFull) {
        const visibleNow = visibleAgyAccounts();
        nextState = {
          installed: this.installed(),
          running: this.running,
          loading: false,
          history: [],
          registeredCount: visibleNow.length,
          multiAccount: false,
          accounts: [],
        };
        if (!this.stopped) this.options.onBackgroundUpdated?.();
      } else {
        await this.ensureRecentRows(this.now());
        nextState = this.state();
        if (!this.stopped) this.options.publish?.(nextState);
      }
    }
    return nextState;
  }

  private record(at: number, groups: AgyGroupState[], slot: AccountSlot = this.stored) {
    const sample: AgySample = {
      at,
      groups: groups.map((group) => ({
        key: group.key,
        used: group.used,
        ...(group.resetAt ? { resetAt: group.resetAt } : {}),
        ...(group.week
          ? {
              weekUsed: group.week.used,
              ...(group.week.resetAt ? { weekResetAt: group.week.resetAt } : {}),
            }
          : {}),
      })),
    };
    const previous = slot.history.at(-1);
    const same =
      previous &&
      JSON.stringify(previous.groups.map((g) => [g.key, g.used, g.weekUsed ?? null])) ===
        JSON.stringify(sample.groups.map((g) => [g.key, g.used, g.weekUsed ?? null]));
    if (same && at - previous.at < SAMPLE_EVERY_MS) return;
    slot.history.push(sample);
    const since = at - KEEP_MS;
    slot.history = slot.history.filter((item) => item.at >= since).slice(-5000);
  }

  /** 一组过了提醒线：每个窗口提醒一次（兼容测试直接调用 q.check(groups)）。 */
  check(groups: AgyGroupState[], slot: AccountSlot = this.stored, accountLabel?: string) {
    const limit = this.options.notifyAt?.() ?? 0;
    if (!limit) return;
    for (const group of groups) {
      const poolKey = quotaPoolId(group.models, group.title);
      if (group.used >= limit) {
        const resetAt = group.resetAt ? Date.parse(group.resetAt) || 0 : 0;
        const previous = slot.notified[poolKey] ?? slot.notified[group.key];
        if (previous == null || Math.abs(resetAt - previous) >= SAME_WINDOW_MS) {
          slot.notified[poolKey] = resetAt;
          slot.notified[group.key] = resetAt;
          this.options.notify?.(group.models, group.used, group.resetAt, accountLabel);
        }
      }
      if (group.week && group.week.used >= limit) {
        const weekPoolKey = `${poolKey}:week`;
        const weekKey = `${group.key}:week`;
        const resetAt = group.week.resetAt ? Date.parse(group.week.resetAt) || 0 : 0;
        const previous = slot.notified[weekPoolKey] ?? slot.notified[weekKey];
        if (previous == null || Math.abs(resetAt - previous) >= SAME_WINDOW_MS) {
          slot.notified[weekPoolKey] = resetAt;
          slot.notified[weekKey] = resetAt;
          this.options.notify?.(group.models, group.week.used, group.week.resetAt, accountLabel);
        }
      }
    }
  }
}

export const antigravityQuotaFile = () => path.join(dataFile("antigravity-quota.json"));

function calcAgyPressure(
  used: number,
  etaAt: number | null | undefined,
  resetAt: number | undefined,
  now: number,
  rule: PressureRule,
): "none" | "watch" | "high" {
  if (used >= 100) return "high";
  if (!etaAt || !resetAt || etaAt >= resetAt) return "none";
  if (used < rule.minUsed) return "watch";
  const remaining = Math.max(1, resetAt - now);
  return (resetAt - etaAt) / remaining >= rule.lockoutShare ? "high" : "watch";
}

function clampPct(value: number) {
  return Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
}

function parseIsoMs(iso?: string): number | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function agyPoolTitle(group: Pick<AgyGroupState, "key" | "title" | "models">): string {
  const pool = quotaPoolId(group.models, group.title);
  if (pool === "pool:gemini") return "Gemini";
  if (pool === "pool:3p") {
    const models = Array.isArray(group.models) ? group.models : [];
    const hasClaude = models.some((m) => /claude/i.test(m)) || /claude/i.test(group.title || "");
    const hasGpt = models.some((m) => /gpt/i.test(m)) || /gpt/i.test(group.title || "");
    if (hasClaude && hasGpt) return "Claude / GPT";
    if (hasClaude) return "Claude";
    if (hasGpt) return "GPT";
    return "Claude / GPT";
  }
  const rawTitle = String(group.title || "").trim();
  if (rawTitle) return rawTitle;
  const models = Array.isArray(group.models) ? group.models : [];
  return models.length > 2 ? `${models.slice(0, 2).join(" · ")} +${models.length - 2}` : models.join(" · ") || group.key;
}

function poolSortRank(poolId: string): number {
  if (poolId === "pool:gemini") return 0;
  if (poolId === "pool:3p") return 1;
  return 2;
}

function buildPetWindow(
  rawUsed: number,
  resetAt: number | undefined,
  etaAt: number | undefined,
  startAtRaw: number | undefined,
  endAtRaw: number | undefined,
  kind: "five" | "week",
  now: number,
  prefs: PressurePrefs,
  projectedRaw?: number,
  ratePerHRaw?: number,
): PetQuotaWindow {
  const expired = resetAt != null && resetAt <= now;
  const used = expired ? 0 : clampPct(rawUsed);
  const effEta = expired ? undefined : etaAt;
  const hasProj = !expired && projectedRaw != null && Number.isFinite(projectedRaw) && (ratePerHRaw == null || ratePerHRaw > 0);
  const spanMs = kind === "five" ? FIVE_MS : WEEK_MS;
  const endAt = endAtRaw ?? resetAt;
  const startAt = startAtRaw ?? (endAt != null ? endAt - spanMs : undefined);
  const rule = pressureRule(kind === "five" ? prefs.five : prefs.week, kind === "five" ? "relaxed" : "default");
  return {
    used,
    ...(resetAt != null ? { resetAt } : {}),
    ...(effEta != null ? { etaAt: effEta } : {}),
    ...(hasProj ? { projectedAtReset: Math.max(0, Math.min(200, projectedRaw!)) } : {}),
    ...(ratePerHRaw != null && Number.isFinite(ratePerHRaw) ? { ratePerH: ratePerHRaw } : {}),
    ...(startAt != null && endAt != null && endAt > startAt
      ? {
          elapsedH: Math.max(0, Math.min(now, endAt) - startAt) / HOUR,
          leftH: Math.max(0, endAt - now) / HOUR,
        }
      : {}),
    pressure: expired ? "none" : calcAgyPressure(used, effEta, resetAt, now, rule),
  };
}

function slotToPetAccount(
  id: string,
  displayName: string,
  last: AgyLast | undefined,
  insight: AgyInsight | undefined,
  now: number,
  prefs: PressurePrefs,
): PetAccount | null {
  const groups = last?.groups ?? [];
  if (!groups.length) return null;
  const insightGroups = insight?.groups ?? [];
  const findInsight = (group: AgyGroupState) =>
    insightGroups.find((item) => item.key === group.key) ??
    insightGroups.find((item) => quotaPoolId(item.models, item.title) === quotaPoolId(group.models, group.title));

  const pickWorst = (list: (PetQuotaWindow | null)[]): PetQuotaWindow | null => {
    const valid = list.filter((item): item is PetQuotaWindow => item !== null);
    if (!valid.length) return null;
    valid.sort((a, b) => b.used - a.used || (a.resetAt ?? Infinity) - (b.resetAt ?? Infinity));
    return valid[0];
  };

  const poolMap = new Map<string, PetQuotaPool>();
  for (const group of groups) {
    const ig = findInsight(group);
    const fiveWin = buildPetWindow(
      ig?.five?.used ?? group.used,
      parseIsoMs(group.resetAt),
      ig?.five?.etaAt ?? undefined,
      ig?.five?.startAt,
      ig?.five?.endAt ?? parseIsoMs(group.resetAt),
      "five",
      now,
      prefs,
      ig?.five?.projected ?? undefined,
      ig?.five?.ratePerHour ?? undefined,
    );
    const weekWin = group.week
      ? buildPetWindow(
          ig?.week?.used ?? group.week.used,
          parseIsoMs(group.week.resetAt),
          ig?.week?.etaAt ?? undefined,
          ig?.week?.startAt,
          ig?.week?.endAt ?? parseIsoMs(group.week.resetAt),
          "week",
          now,
          prefs,
          ig?.week?.projected ?? undefined,
          ig?.week?.ratePerHour ?? undefined,
        )
      : null;
    const poolId = quotaPoolId(group.models, group.title) || group.key;
    const prev = poolMap.get(poolId);
    if (!prev) {
      poolMap.set(poolId, { id: poolId, label: agyPoolTitle(group), five: fiveWin, week: weekWin });
    } else {
      prev.five = pickWorst([prev.five, fiveWin]);
      prev.week = pickWorst([prev.week, weekWin]);
    }
  }

  const pools = [...poolMap.values()].sort((a, b) => poolSortRank(a.id) - poolSortRank(b.id));
  const five = pickWorst(pools.map((p) => p.five));
  const week = pickWorst(pools.map((p) => p.week));
  if (!five && !week) return null;
  return {
    kind: "antigravity",
    accountId: id,
    key: id,
    displayName,
    plan: last?.tier || last?.plan || "",
    lastCheckedAt: last?.at ?? 0,
    five,
    week,
    ...(pools.length > 1 ? { pools } : {}),
  };
}

/** 把 Antigravity 额度状态转换成托盘面板、托盘悬停提示与桌宠共用的轻量账号摘要。 */
export function agyQuotaAccounts(
  state: AgyQuotaState,
  now = Date.now(),
  pressurePrefs = readPressurePrefs(),
): PetAccount[] {
  if (state.accounts.length) {
    return state.accounts
      .map((acc) => slotToPetAccount(acc.id, acc.displayName, acc.last, acc.insight, now, pressurePrefs))
      .filter((item): item is PetAccount => item !== null);
  }
  const single = slotToPetAccount("antigravity", "", state.last, state.insight, now, pressurePrefs);
  return single ? [single] : [];
}
