/**
 * 型号单价（美元 / 每百万 token），用来给没有自报花费的记录估一个价。
 *
 * 谁报价谁说了算：
 * - Grok Build 在会话文件里自己报了 `costUsdTicks`，直接用它，不查这张表；
 * - CC Switch 导进来的历史带着它自己算好的 `total_cost_usd`，也直接用；
 * - Claude Code / Codex 的会话文件**只有 token、没有钱**，才落到这张表上。
 *
 * 所以这张表算出来的一律是**估算**，界面上要标出来。定价随时会变，而且第三方中转站
 * 的价格和官方也不一样 —— 它只是让「这个月大概花了多少」有个量级，别当账单。
 *
 * 匹配从上往下，第一条命中生效，所以具体的要排在笼统的前面（`claude.*haiku` 必须在 `claude` 前面）。
 * 表本身在 `knowledge/models.json`，能在线更新（knowledge.ts）。
 */

import { priceRules } from "./knowledge";

export type LongContextTier = {
  threshold: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

export type ModelPrice = {
  /** 每百万 token 多少美元。 */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  note: string;
  longContext?: LongContextTier;
};

export type EstimateCostOptions = {
  /** true 表示传入的是单次请求（直接拿 tokens.input 和 longContext.threshold 比较）。 */
  perRequest?: boolean;
  /** 聚合桶时的请求条数（按平均每次请求输入 tokens.input / requests 判定，避免 500 条小请求汇总后误触 >200K）。 */
  requests?: number;
};

const priceMemoByRules = new WeakMap<ReturnType<typeof priceRules>, Map<string, ModelPrice | null>>();
const PRICE_MEMO_MAX = 2048;

/** 单价表在 knowledge/models.json 里（见 knowledge.ts），这里只负责匹配并按规则集引用做记忆化。 */
export function priceOf(modelId: string): ModelPrice | null {
  const id = (modelId || "").trim();
  if (!id) return null;
  const rules = priceRules();
  let memo = priceMemoByRules.get(rules);
  if (memo) {
    const hit = memo.get(id);
    if (hit !== undefined) return hit;
  } else {
    memo = new Map<string, ModelPrice | null>();
    priceMemoByRules.set(rules, memo);
  }
  let found: ModelPrice | null = null;
  const grokBuildBase = /^(?:[\w.-]+\/)?(?:[a-z]{2}\.)?(?:xai\.)?(grok-[\d.]+)-build(?=$|\[)/i.test(id)
    ? id.replace(/(grok-[\d.]+)-build(?=$|\[)/i, "$1")
    : "";
  if (grokBuildBase) {
    for (const row of rules) {
      if (row.test.test(id) && row.price.match !== "grok.*(code|build)" && row.price.match !== "grok") { found = row.price; break; }
    }
    if (!found) {
      for (const row of rules) if (row.test.test(grokBuildBase)) { found = row.price; break; }
    }
  }
  if (!found) {
    for (const row of rules) if (row.test.test(id)) { found = row.price; break; }
  }
  if (!found && /orchestrator/i.test(id)) {
    for (const row of rules) if (row.test.test("gemini-pro")) { found = row.price; break; }
  }
  if (memo.size >= PRICE_MEMO_MAX) memo.clear();
  memo.set(id, found);
  return found;
}

export type TokenCounts = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

function activePriceTier(price: ModelPrice, input: number, opts?: EstimateCostOptions) {
  if (!price.longContext) return price;
  const perReqInput =
    opts?.requests && opts.requests > 0
      ? input / opts.requests
      : opts?.perRequest
        ? input
        : 0;
  return perReqInput > price.longContext.threshold ? price.longContext : price;
}

/** 相比全部按输入价计费，缓存读写净省下的美元；未知型号不估价。 */
export function cacheSavings(modelId: string, tokens: TokenCounts, opts?: EstimateCostOptions): number | null {
  const price = priceOf(modelId);
  if (!price) return null;
  const tier = activePriceTier(price, tokens.input, opts);
  const writePrice = tier.cacheWrite > 0 ? tier.cacheWrite : tier.input;
  return (
    tokens.cacheRead * (tier.input - tier.cacheRead) -
    tokens.cacheWrite * (writePrice - tier.input)
  ) / 1_000_000;
}

/**
 * 估一笔花费。认不出型号就返回 0（界面上显示「—」，别编一个数出来）。
 *
 * 注意口径：`input` 一律含缓存读和缓存写（Codex / Grok 本来就含，Claude 在扫描时补齐），
 * 所以要先把这两部分扣掉再按全价算，否则那几十万缓存 token 会被当成全价输入。
 */
export function estimateCost(modelId: string, tokens: TokenCounts, opts?: EstimateCostOptions): number {
  const price = priceOf(modelId);
  if (!price) return 0;
  const tier = activePriceTier(price, tokens.input, opts);
  // `input` 含缓存读和缓存写（见 electron/usage-scan.ts 的口径说明），两个都要扣掉再按全价算。
  const fresh = Math.max(0, tokens.input - tokens.cacheRead - tokens.cacheWrite);
  /*
   * 表里 cacheWrite 为 0 的意思是「这家没有单独的缓存写入价」（OpenAI / xAI / DeepSeek 都这样），
   * 写缓存的 token 照常按输入价收，**不是免费**。以前按 0 算，平时没事 —— Codex 一直报 0 条缓存写入；
   * 2026-09-24 起新版 Codex（gpt-5.6-sol-excel）开始报 `cache_write_input_tokens`，
   * 实测一条 78,824 输入、56,692 缓存写入的请求只算了 $0.0115（应为约 $0.29），当天 Codex 费用少算一大截。
   */
  const writePrice = tier.cacheWrite > 0 ? tier.cacheWrite : tier.input;
  return (
    (fresh * tier.input +
      tokens.output * tier.output +
      tokens.cacheRead * tier.cacheRead +
      tokens.cacheWrite * writePrice) /
    1_000_000
  );
}

/**
 * 常见模型的最大输入上下文窗口（Token 数），用于计算单次请求的上下文水位百分比与自动压缩预警。
 * - 若客户端请求型号明确带有 `[1m]` / `[2m]` 标记（如 Claude Code 1M 模式），直接采用该窗口；
 * - 若实际观测输入已超过基础档位（如未带 `[1m]` 后缀但已运行在 1M 上下文的会话），自动上调到对应长窗口档位，避免出现 >100% 假溢出；
 * - 完全未知的第三方自定义型号返回 null，界面不强行编造百分比。
 */
const contextBaseMemo = new Map<string, { base: number | null; isClaude: boolean }>();
const CONTEXT_MEMO_MAX = 2048;

export function contextWindowOf(modelId: string, requestedId?: string, observedInput = 0): number | null {
  const memoKey = requestedId ? `${requestedId}\u0000${modelId || ""}` : (modelId || "");
  let entry = contextBaseMemo.get(memoKey);
  if (!entry) {
    const combined = `${requestedId || ""} ${modelId || ""}`.toLowerCase();
    const id = (modelId || requestedId || "").trim().toLowerCase();
    let base: number | null = null;
    if (id && id !== "未知模型" && id !== "unknown") {
      if (/\[2m\]|(?:^|[\s\-_:/])2m(?:$|[\s\-_[\]])/.test(combined)) base = 2_000_000;
      else if (/\[1m\]|(?:^|[\s\-_:/])1m(?:$|[\s\-_[\]])/.test(combined)) base = 1_000_000;
      else if (/gemini-[234]|orchestrator/.test(id)) base = 1_000_000;
      else if (/claude-/.test(id)) base = 200_000;
      else if (/gpt-4\.1/.test(id)) base = 1_000_000;
      else if (/gpt-[56]|codex/.test(id)) base = 400_000;
      else if (/(?:^|\/)o[134](?:[-_]|$)/.test(id)) base = 200_000;
      else if (/gpt-4o|gpt-oss/.test(id)) base = 128_000;
      else if (/grok-4[\w.-]*fast/.test(id)) base = 2_000_000;
      else if (/grok-4/.test(id)) base = 256_000;
      else if (/grok-[23]/.test(id)) base = 131_072;
      else if (/deepseek/.test(id)) base = 128_000;
      else if (/kimi-k2/.test(id)) base = 256_000;
      else if (/minimax/.test(id)) base = 1_000_000;
      else if (/qwen3|glm-4|glm-5/.test(id)) base = 128_000;
    }
    entry = { base, isClaude: base !== null && /claude-/.test(id) };
    if (contextBaseMemo.size >= CONTEXT_MEMO_MAX) contextBaseMemo.clear();
    contextBaseMemo.set(memoKey, entry);
  }
  const base = entry.base;
  if (base == null) return null;
  if (observedInput > base) {
    // Claude 长上下文只有 1M 档（没有 256K / 400K 中间档），超过 200K 直接升到 1M
    if (entry.isClaude && observedInput <= 1_000_000) return 1_000_000;
    for (const tier of [200_000, 256_000, 400_000, 1_000_000, 2_000_000]) {
      if (tier >= observedInput) return tier;
    }
    return Math.ceil(observedInput / 100_000) * 100_000;
  }
  return base;
}
