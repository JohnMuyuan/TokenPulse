import fs from "fs";
import { estimateCost, priceOf } from "./model-pricing";
import { analyzeAccount, ACCOUNT_KINDS, rowsOfModelFamily, type AccountKind, type AccountReport, type HourRow, type WindowReport } from "./quota-monitor";
import { readQuotaChecks, readQuotaHistory } from "./quota-history";
import { queryRequests, requestLogCacheGeneration, requestsDirStamp, type RequestRow } from "./request-log";
import { accountLabels } from "./login-timeline";
import { readOfficialAccountStore } from "./accounts";
import { localOnlyAccounts } from "./quota-calibration";
import { readPressurePrefs } from "./quota-pressure";
import { accountRows, cleanCapacity, FAMILY, readMarks } from "./quota-offmachine";
import type { QuotaSample } from "./quota-history";
import { ccSwitchBuckets, ccSwitchEnabled, coveredDays, readCcSwitch, type CcSwitchStatus } from "./cc-switch";
import { isPiProviderOfficialAt, readPiLoginStore } from "./pi-accounts";
import { readRollups, emptyBucket, addUsage, type DayBuckets, type UsageBucket } from "./usage-scan";
import { dataFile } from "./paths";

/**
 * 把散落在各个文件状态里的账汇总成界面要的一份快照。
 *
 * 账本是**按文件分开记**的（见 usage-scan.ts），全局合计 = 所有文件相加。
 * 这里做三件事：
 * 1. 合并出「按天 / 按来源 / 按型号」的用量，给统计页；
 * 2. 挑出走官方账号的那部分、按小时摊平，给额度监控当「这个窗口用了多少 token」；
 * 3. 配上官方额度的采样历史，算出每个账号的速度和预测。
 */

const HOUR_MS = 3_600_000;

let officialRowsCache: { stamp: string; gen: number; rows: RequestRow[] } | null = null;
function statSig(file: string): string {
  try {
    const st = fs.statSync(file);
    return `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return "0";
  }
}
function officialRowsStamp(sinceDay: string, since: number): string {
  return [
    sinceDay,
    Math.floor(since / 60_000),
    requestsDirStamp(),
    statSig(dataFile("usage-rollups.json")),
    statSig(dataFile("login-timeline.json")),
    statSig(dataFile("pi-logins.json")),
    statSig(dataFile("official-accounts.json")),
    statSig(dataFile("route-ledger.jsonl")),
  ].join("|");
}

export type Totals = UsageBucket & { tokens: number };
export type UsageDetail = Totals & { day: string; source: string; model: string; priced: boolean; officialCostUsd?: number; apiCostUsd?: number };
export type PoolWindow = { reporting: number; remainingPoints: number; projectedPoints?: number; earliestEtaAt?: number };
export type AccountPool = {
  kind: AccountKind; accountCount: number; exhaustedCount: number; activeKey?: string; nextKey?: string;
  week: PoolWindow; five: PoolWindow;
  accounts: {
    key: string; accountId?: string; displayName?: string; accountLabel?: string; plan?: string;
    health: AccountReport["health"]; weekUsed?: number; weekLeft: number; fiveUsed?: number; fiveLeft: number;
    limitingLeft: number; forecastAt?: number; forecastWindow?: "week" | "five";
    reporting: boolean; exhausted: boolean; active: boolean; next: boolean;
  }[];
};

export type Snapshot = {
  now: number;
  scannedAt?: number;
  /** 按日 / 工具 / 型号的聚合明细，可筛选、比较和导出；不包含会话正文或路径。 */
  usage: UsageDetail[];
  fileCount: number;
  /** 各时间范围的合计。 */
  totals: { today: Totals; week: Totals; month: Totals; all: Totals };
  /** 最近 60 天，每天一条，最早的在前。 */
  daily: { day: string; tokens: number; costUsd: number; requests: number }[];
  /** 全部历史里各来源的合计。 */
  sources: { source: string; tokens: number; costUsd: number; requests: number }[];
  /** 全部历史里各型号的合计，按花费排序。 */
  models: { model: string; source: string; tokens: number; costUsd: number; requests: number }[];
  /** 官方账号的额度监控。没采到过额度的账号不在里面。 */
  accounts: AccountReport[];
  /** Read-only same-product account pools in configured order. */
  pools: AccountPool[];

  /** 每家算进来 / 因为走中转被排除的会话数，界面上照实说。 */
  sessions: Record<AccountKind, { included: number; excluded: number }>;
  /** 这一轮新扫到、最近 15 分钟内型号不一致或响应存疑的请求（发系统通知用）。 */
  requestAlerts?: RequestRow[];
  /** CC Switch 导入的状态（设置 → 数据）。 */
  ccSwitch: CcSwitchStatus;
  /** 最近 7 天型号不一致 / 响应存疑的次数（侧栏红点）。 */
  requestFlags?: { flagged: number; mismatch: number; suspect: number; /** 这 7 天里最近一条不一致或存疑的时间。侧栏红点看过之后，比这更早的不再标。 */ latest?: number };
};

function toTotals(bucket: UsageBucket): Totals {
  return { ...bucket, tokens: bucket.input + bucket.output };
}

function mergeDays(into: DayBuckets, from: DayBuckets | undefined) {
  if (!from) return;
  for (const [day, bySource] of Object.entries(from)) {
    const target = (into[day] ??= {});
    for (const [source, byModel] of Object.entries(bySource)) {
      const models = (target[source] ??= {});
      for (const [model, bucket] of Object.entries(byModel)) addUsage((models[model] ??= emptyBucket()), bucket);
    }
  }
}

function dayKey(at: number) {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function relativeDay(now: number, offset: number) {
  const d = new Date(now);
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + offset);
  return dayKey(d.getTime());
}

/** 花费：自己报过的优先，没有的按型号估（Claude / Codex 的会话文件里没有钱）；混合桶两段相加。 */
function costOf(model: string, bucket: UsageBucket) {
  if (bucket.costUsd > 0) {
    return bucket.unreported ? bucket.costUsd + estimateCost(model, bucket.unreported, { requests: bucket.requests }) : bucket.costUsd;
  }
  return estimateCost(model, bucket, { requests: bucket.requests });
}

const ACCOUNT_OF_KIND: Record<string, AccountKind> = {
  "claude-code": "claude",
  codex: "chatgpt",
  "grok-build": "grok",
};

/**
 * 卡片和托盘上的短名字。别名优先；没别名且这一家有多个账号时用邮箱 @ 前面那段。
 * 短名字重复就改用完整邮箱，否则 ada@one.com 和 ada@two.com 在首页上是同一行字。
 */
function displayNames(rows: { alias?: string; email?: string; label?: string; multi: boolean }[]) {
  const raw = rows.map((row) => {
    if (row.alias) return row.alias;
    if (!row.multi) return "";
    const source = row.email || row.label || "";
    return source.replace(/@.*$/, "").trim() || "未命名账号";
  });
  const counts = new Map<string, number>();
  for (const name of raw) if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  return raw.map((name, index) => {
    if (!name || (counts.get(name) ?? 0) < 2) return name;
    const full = rows[index].email || rows[index].label || "";
    return full && full !== name ? full : name;
  });
}

/**
 * 一家的额度采样按账号分组，按设置里的账号顺序排。
 * - 设置里删掉 / 藏起来的账号不出现（采样历史还在）；
 * - 没记账号的老采样（0.3 以前）只可能来自 CLI 当时登录的那一个：归给最早出现的那个账号；一个带账号的都没有就单独一组；
 * - 账号库里没有、但历史里有的账号（账号库被删过）排在最后，照样显示。
 */
function samplesByAccount(samples: QuotaSample[], kind: AccountKind, store: ReturnType<typeof readOfficialAccountStore>) {
  const skip = new Set([...(store.removed ?? []), ...store.accounts.filter((item) => item.hidden).map((item) => item.id)]);
  const firstLabelled = samples.filter((sample) => sample.account).sort((a, b) => a.at - b.at)[0]?.account;
  const groups = new Map<string, QuotaSample[]>();
  for (const sample of samples) {
    const id = sample.account || firstLabelled || "";
    let list = groups.get(id);
    if (!list) groups.set(id, (list = []));
    list.push(sample);
  }
  const order = store.accounts.filter((item) => item.kind === kind).map((item) => item.id);
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  return [...groups.entries()]
    .filter(([id]) => !skip.has(id))
    .sort((a, b) => rank(a[0]) - rank(b[0]))
    .map(([id, list]) => ({ id: id || undefined, samples: list }));
}

function accountPools(accounts: AccountReport[], store: ReturnType<typeof readOfficialAccountStore>): AccountPool[] {
  const summarizeWindow = (reports: AccountReport[], pick: (report: AccountReport) => AccountReport["week"]): PoolWindow => {
    const windows = reports.map(pick).filter((window): window is NonNullable<AccountReport["week"]> => Boolean(window));
    const projected = windows.map((window) => window.projectedAtReset).filter((value): value is number => value != null);
    const etas = windows.filter((window) => window.runsOutBeforeReset).map((window) => window.etaAt).filter((value): value is number => value != null);
    return {
      reporting: windows.length,
      remainingPoints: windows.reduce((sum, window) => sum + Math.max(0, 100 - window.used), 0),
      ...(projected.length ? { projectedPoints: projected.reduce((sum, value) => sum + value, 0) } : {}),
      ...(etas.length ? { earliestEtaAt: Math.min(...etas) } : {}),
    };
  };

  return ACCOUNT_KINDS.map((kind) => {
    const reports = accounts.filter((account) => account.kind === kind);
    const byId = new Map(reports.filter((account) => account.accountId).map((account) => [account.accountId!, account]));
    const legacy = reports.find((account) => !account.accountId);
    const removed = new Set(store.removed ?? []);
    const stored = store.accounts.filter((account) => account.kind === kind && !account.hidden && !removed.has(account.id));
    const used = new Set<AccountReport>();
    const sources: { report?: AccountReport; id?: string; alias?: string; email?: string; label?: string }[] = stored.map((account, index) => {
      const report = byId.get(account.id) ?? (index === 0 ? legacy : undefined);
      if (report) used.add(report);
      return { report, id: account.id, alias: account.alias, email: account.email, label: account.label };
    });
    for (const report of reports) if (!used.has(report)) sources.push({ report, id: report.accountId, alias: report.accountAlias, email: undefined, label: report.accountLabel });
    const names = displayNames(sources.map((source) => ({ alias: source.alias, email: source.email, label: source.label, multi: sources.length > 1 })));
    const rows: AccountPool["accounts"] = sources.map((source, index) => {
      const account = source.report;
      const windows = [
        account?.five ? { name: "five" as const, value: account.five } : null,
        account?.week ? { name: "week" as const, value: account.week } : null,
      ].filter((item): item is { name: "five" | "week"; value: NonNullable<AccountReport["week"]> } => Boolean(item));
      const forecast = windows.filter((item) => item.value.runsOutBeforeReset && item.value.etaAt != null).sort((a, b) => a.value.etaAt! - b.value.etaAt!)[0];
      return {
        key: account?.key ?? source.id ?? kind, accountId: account?.accountId ?? source.id, displayName: names[index] || account?.displayName, accountLabel: source.label ?? account?.accountLabel, plan: account?.plan,
        health: account?.health ?? { level: "unknown", reason: "no-data" }, weekUsed: account?.week?.used, weekLeft: account?.week ? Math.max(0, 100 - account.week.used) : 0,
        fiveUsed: account?.five?.used, fiveLeft: account?.five ? Math.max(0, 100 - account.five.used) : 0,
        limitingLeft: windows.length ? Math.min(...windows.map((item) => Math.max(0, 100 - item.value.used))) : 0, forecastAt: forecast?.value.etaAt, forecastWindow: forecast?.name,
        reporting: Boolean(windows.length), exhausted: windows.some((item) => item.value.used >= 100), active: false, next: false,
      };
    });
    const activeIndex = rows.findIndex((account) => account.reporting && !account.exhausted);
    const nextIndex = activeIndex < 0 ? -1 : rows.findIndex((account, index) => index > activeIndex && account.reporting && !account.exhausted);
    if (activeIndex >= 0) rows[activeIndex].active = true;
    if (nextIndex >= 0) rows[nextIndex].next = true;
    return { kind, accountCount: rows.length, exhaustedCount: rows.filter((account) => account.exhausted).length,
      activeKey: activeIndex >= 0 ? rows[activeIndex].key : undefined, nextKey: nextIndex >= 0 ? rows[nextIndex].key : undefined,
      week: summarizeWindow(reports, (account) => account.week), five: summarizeWindow(reports, (account) => account.five), accounts: rows };
  });
}
export function buildSnapshot(now = Date.now()): Snapshot {
  const rollups = readRollups();
  const history = readQuotaHistory();
  const checks = readQuotaChecks();
  const piStore = readPiLoginStore();

  /* ---- 1. 全量：按天 / 来源 / 型号 ---- */
  const days: DayBuckets = {};
  const officialDays: DayBuckets = {};
  const apiDays: DayBuckets = {};
  const SOURCE_BY_KIND: Record<string, string> = {
    "claude-code": "Claude Code",
    codex: "Codex CLI",
    "grok-build": "Grok Build",
    "deepseek-harness": "DeepSeek Harness",
    pi: "pi",
    antigravity: "Antigravity",
  };
  for (const file of Object.values(rollups.files)) {
    mergeDays(days, file.days);
    // pi：有按 provider 拆分的账时逐 provider × 日期精确拆分订阅等价 vs API 实付，避免混合会话全部误落入 API 实付
    if (file.kind === "pi" && file.piByProvider && Object.keys(file.piByProvider).length) {
      for (const [provider, provDays] of Object.entries(file.piByProvider)) {
        for (const [day, bySource] of Object.entries(provDays)) {
          const dayAt = Date.parse(`${day}T12:00:00`) || now;
          const off = isPiProviderOfficialAt(provider || undefined, dayAt, piStore);
          const target = off === true ? officialDays : apiDays;
          const dayBucket = (target[day] ??= {});
          for (const [s, byModel] of Object.entries(bySource)) {
            const models = (dayBucket[s] ??= {});
            for (const [m, b] of Object.entries(byModel)) addUsage((models[m] ??= emptyBucket()), b);
          }
        }
      }
      continue;
    }
    const isOfficialFile = file.official === true || file.kind === "antigravity";
    const isApiFile = file.official === false || file.kind === "deepseek-harness" || file.kind === "pi";
    if (isOfficialFile) {
      mergeDays(officialDays, file.days);
    } else {
      let routedFileDays: DayBuckets | null = null;
      const srcName = file.kind ? SOURCE_BY_KIND[file.kind] : "";
      if (srcName && file.routedHours) {
        for (const hours of Object.values(file.routedHours)) {
          for (const [hourStr, models] of Object.entries(hours)) {
            const h = Number(hourStr);
            if (!Number.isFinite(h)) continue;
            const d = dayKey(h);
            const target = (((routedFileDays ??= {})[d] ??= {})[srcName] ??= {});
            for (const [m, b] of Object.entries(models)) addUsage((target[m] ??= emptyBucket()), b);
          }
        }
      }
      if (routedFileDays) mergeDays(officialDays, routedFileDays);
      if (isApiFile) {
        if (!routedFileDays) {
          mergeDays(apiDays, file.days);
        } else {
          for (const [d, bySource] of Object.entries(file.days ?? {})) {
            for (const [s, byModel] of Object.entries(bySource)) {
              for (const [m, b] of Object.entries(byModel)) {
                const r = routedFileDays[d]?.[s]?.[m];
                const rem: UsageBucket = r
                  ? {
                      input: Math.max(0, b.input - r.input),
                      output: Math.max(0, b.output - r.output),
                      cacheRead: Math.max(0, b.cacheRead - r.cacheRead),
                      cacheWrite: Math.max(0, b.cacheWrite - r.cacheWrite),
                      reasoning: Math.max(0, b.reasoning - r.reasoning),
                      costUsd: Math.max(0, b.costUsd - r.costUsd),
                      requests: Math.max(0, b.requests - r.requests),
                    }
                  : b;
                if (rem.input > 0 || rem.output > 0 || rem.requests > 0) {
                  addUsage((((apiDays[d] ??= {})[s] ??= {})[m] ??= emptyBucket()), rem);
                }
              }
            }
          }
        }
      }
    }
  }
  // CC Switch 只补 TokenPulse 自己没有账的「天 × 工具」（CLI 已经清掉的老会话、OpenCode 这类不扫的工具）
  const ccEnabled = ccSwitchEnabled();
  const ccStore = ccEnabled ? readCcSwitch() : null;
  const cc = ccSwitchBuckets(ccStore, coveredDays(days));
  mergeDays(days, cc.days);
  mergeDays(apiDays, cc.days);
  const ccSwitch: CcSwitchStatus = {
    enabled: ccEnabled,
    found: Boolean(ccStore?.found),
    path: ccStore?.path ?? "",
    syncedAt: ccStore?.syncedAt,
    error: ccStore?.error,
    importedDays: cc.imported,
    skippedDays: cc.skipped,
    sources: [...cc.sources].map(([source, requests]) => ({ source, requests })).sort((a, b) => b.requests - a.requests),
    proxyRequests: ccStore?.requests.filter((request) => request.proxy && request.status >= 200 && request.status < 300).length ?? 0,
  };

  const totals = {
    today: emptyBucket(),
    week: emptyBucket(),
    month: emptyBucket(),
    all: emptyBucket(),
  };
  const bySource = new Map<string, { tokens: number; costUsd: number; requests: number }>();
  const byModel = new Map<string, { model: string; source: string; tokens: number; costUsd: number; requests: number }>();
  const byDay = new Map<string, { tokens: number; costUsd: number; requests: number }>();
  const usage: UsageDetail[] = [];

  const today = dayKey(now);
  const weekFrom = relativeDay(now, -6);
  const monthFrom = relativeDay(now, -29);

  for (const [day, sources] of Object.entries(days)) {
    for (const [source, models] of Object.entries(sources)) {
      for (const [model, bucket] of Object.entries(models)) {
        // 估价一次，后面所有口径共用（已折算 unreported，不再向下传递）。
        const priced: UsageBucket = {
          input: bucket.input,
          output: bucket.output,
          cacheRead: bucket.cacheRead,
          cacheWrite: bucket.cacheWrite,
          reasoning: bucket.reasoning,
          requests: bucket.requests,
          costUsd: costOf(model, bucket),
        };
        const offB = officialDays[day]?.[source]?.[model];
        const apiB = apiDays[day]?.[source]?.[model];
        const officialCostUsd = offB ? Math.min(priced.costUsd, costOf(model, offB)) : 0;
        const apiCostUsd = apiB ? Math.min(Math.max(0, priced.costUsd - officialCostUsd), costOf(model, apiB)) : 0;
        const tokens = priced.input + priced.output;
        usage.push({ day, source, model, ...toTotals(priced), officialCostUsd, apiCostUsd, priced: bucket.costUsd > 0 || priceOf(model) !== null });

        addUsage(totals.all, priced);
        if (day === today) addUsage(totals.today, priced);
        if (day >= weekFrom && day <= today) addUsage(totals.week, priced);
        if (day >= monthFrom && day <= today) addUsage(totals.month, priced);

        const s = bySource.get(source) ?? { tokens: 0, costUsd: 0, requests: 0 };
        s.tokens += tokens;
        s.costUsd += priced.costUsd;
        s.requests += priced.requests;
        bySource.set(source, s);

        const key = `${source}\u0000${model}`;
        const m = byModel.get(key) ?? { model, source, tokens: 0, costUsd: 0, requests: 0 };
        m.tokens += tokens;
        m.costUsd += priced.costUsd;
        m.requests += priced.requests;
        byModel.set(key, m);

        const d = byDay.get(day) ?? { tokens: 0, costUsd: 0, requests: 0 };
        d.tokens += tokens;
        d.costUsd += priced.costUsd;
        d.requests += priced.requests;
        byDay.set(day, d);
      }
    }
  }

  // 最近 60 天补齐空日，折线图才不会把没用的那天跳过去。
  const daily: Snapshot["daily"] = [];
  for (let i = 59; i >= 0; i--) {
    const day = relativeDay(now, -i);
    const hit = byDay.get(day);
    daily.push({ day, tokens: hit?.tokens ?? 0, costUsd: hit?.costUsd ?? 0, requests: hit?.requests ?? 0 });
  }

  /* ---- 2. 官方账号的用量，按小时（全部历史：额度容量的历史折线要用） ---- */
  const rows: Record<AccountKind, HourRow[]> = { claude: [], chatgpt: [], grok: [] };
  const sessions: Snapshot["sessions"] = {
    claude: { included: 0, excluded: 0 },
    chatgpt: { included: 0, excluded: 0 },
    grok: { included: 0, excluded: 0 },
  };
  for (const file of Object.values(rollups.files)) {
    const pushHours = (targetKind: AccountKind, hours: Record<string, Record<string, UsageBucket>> | undefined, accountId?: string) => {
      for (const [key, models] of Object.entries(hours ?? {})) {
        const hour = Number(key);
        if (!Number.isFinite(hour)) continue;
        for (const [model, bucket] of Object.entries(models)) {
          /*
           * 各 CLI 的归属看的是全局配置，但单个进程可能被环境变量或第三方桥接指向别家模型
           *（例如 Claude Code 跑 gpt / grok，或 Codex / Grok 跑 deepseek）。
           * 不属于本家型号族的流量不占官方订阅额度，过滤掉以免把「整窗容量」估大。
           */
          if (!FAMILY[targetKind].test(model)) continue;
          rows[targetKind].push({
            hour,
            model,
            // 口径同统计页：input 已含缓存读写
            tokens: bucket.input + bucket.output,
            costUsd: costOf(model, bucket),
            requests: bucket.requests,
            ...(accountId ? { account: accountId } : {}),
          });
        }
      }
    };
    if (file.kind === "pi") {
      // pi 里已联动到 Claude / ChatGPT / Grok 官方账号的 OAuth 请求，并入对应官方账号的小时账与额度折算
      for (const [accountId, hours] of Object.entries(file.accountHours ?? {})) {
        const targetKind = accountId.split(":")[0] as AccountKind;
        if (targetKind === "claude" || targetKind === "chatgpt" || targetKind === "grok") {
          pushHours(targetKind, hours, accountId);
        }
      }
      continue;
    }
    const account = file.kind ? ACCOUNT_OF_KIND[file.kind] : undefined;
    if (!account) continue;
    const addHours = (hours: Record<string, Record<string, UsageBucket>> | undefined, accountId?: string) => pushHours(account, hours, accountId);
    if (file.official !== true) {
      if (file.official === false) sessions[account].excluded += 1;
      // 文件整体不是官方的（配置里填的是本地路由），但经号池发出去的那部分实际用的是官方账号：算到号池成员名下（0.3.42）
      for (const [accountId, hours] of Object.entries(file.routedHours ?? {})) if (accountId) addHours(hours, accountId);
      continue;
    }
    sessions[account].included += 1;
    // 0.3.3 以后重扫出的小时账按账号拆开；旧账本没有该字段，先保留未标注的兼容行。
    if (file.accountHours && Object.keys(file.accountHours).length) {
      for (const [accountId, hours] of Object.entries(file.accountHours)) addHours(hours, accountId || undefined);
    } else {
      addHours(file.hours);
    }
  }

  /* ---- 3. 额度监控 ---- */
  const labels = accountLabels();
  const store = readOfficialAccountStore();
  // 没采到过额度的账号不显示：没有百分比，就谈不上监控。
  const localOnly = new Set(localOnlyAccounts());
  const pressure = readPressurePrefs();
  /*
   * 共享额度的账号（默认）：用可归属的本机采样区间折算，明显异常的同期涨幅也排除。
   * 要逐条请求的时间，按天的账切不出来，所以读一次全部官方请求流水（在 worker 里，几千条约一百毫秒）。
   */
  let official: RequestRow[] | null = null;
  const officialRows = () => {
    if (!official) {
      try {
        let minSampleAt = Infinity;
        for (const kind of ACCOUNT_KINDS) {
          for (const s of Array.isArray(history.accounts[kind]) ? history.accounts[kind] : []) {
            if (Number.isFinite(s.at) && s.at < minSampleAt) minSampleAt = s.at;
          }
        }
        if (!Number.isFinite(minSampleAt)) {
          official = [];
        } else {
          const since = Math.max(0, minSampleAt - 8 * 86_400_000);
          const sinceDay = dayKey(since);
          const stamp = officialRowsStamp(sinceDay, since);
          const gen = requestLogCacheGeneration();
          if (officialRowsCache && officialRowsCache.stamp === stamp && officialRowsCache.gen === gen) {
            official = officialRowsCache.rows;
          } else {
            official = queryRequests({
              from: sinceDay,
              to: "2999-12-31",
              since,
              source: "all",
              status: "all",
              search: "",
              sort: "time",
              page: 0,
              pageSize: 1,
              all: true,
              channel: "official",
              capacityOnly: true,
            }).rows;
            officialRowsCache = { stamp, gen, rows: official };
          }
        }
      } catch {
        official = [];
      }
    }
    return official;
  };
  const allMarks = readMarks();
  const setCapacity = (window: WindowReport, result: ReturnType<typeof cleanCapacity>) => {
    const measured = result.current;
    if (!measured) { window.capacityReason = "insufficient-clean"; return; }
    if (window.resetAt == null || window.resetAt <= now) return;
    delete window.capacityReason;
    window.capacity = { tokens: measured.tokens, costUsd: measured.costUsd, confidence: measured.confidence, basis: measured.basis };
  };
  const applyClean = (report: AccountReport, kind: AccountKind, samples: QuotaSample[], id: string) => {
    const rowsFor = accountRows(officialRows(), kind, id), marks = allMarks.filter((m) => m.accountId === id);
    const week = cleanCapacity(kind, samples, rowsFor, marks, "week", now), five = cleanCapacity(kind, samples, rowsFor, marks, "five", now);
    report.capacityHistory = { week: week.history, five: five.history };
    if (report.week) setCapacity(report.week, week);
    if (report.five) setCapacity(report.five, five);
    for (const modelWeek of report.modelWeeks ?? []) {
      if (!modelWeek.window) continue;
      const modelSamples = samples.flatMap(sample => {
        const match = sample.models?.find(model => model.model === modelWeek.model);
        return match ? [{ at: sample.at, account: sample.account, plan: sample.plan, week: match.pct, weekReset: match.reset }] : [];
      });
      setCapacity(modelWeek.window, cleanCapacity(kind, modelSamples, rowsOfModelFamily(rowsFor, modelWeek.model), marks, "week", now));
    }
    report.capacityBasis = "clean";
    return report;
  };
  const accounts = ACCOUNT_KINDS.flatMap((kind) => {
    const groups = samplesByAccount(Array.isArray(history.accounts[kind]) ? history.accounts[kind] : [], kind, store);
    const reports = groups
      .map(({ id, samples }) => {
        const checked = id && checks.accounts?.[id] != null ? { at: checks.accounts[id], account: id } : checks[kind]?.account === id ? checks[kind] : undefined;
        const report = analyzeAccount(kind, samples, rows[kind], now, checked, !!id && localOnly.has(id), pressure);
        return id && !localOnly.has(id) ? applyClean(report, kind, samples, id) : report;
      })
      .filter((report) => report.sampleCount > 0)
      .map((report) => ({
        ...report,
        key: report.accountId ?? kind,
        accountLabel: report.accountId ? labels.get(report.accountId) : undefined,
        // 用户起过名字：只有一个账号也要写出来（名字就是为了认它）
        accountAlias: report.accountId ? store.accounts.find((item) => item.id === report.accountId)?.alias : undefined,
      }));
    const names = displayNames(reports.map((report) => {
      const stored = report.accountId ? store.accounts.find((item) => item.id === report.accountId) : undefined;
      return {
        alias: report.accountAlias,
        email: (report.accountId && labels.emails?.get(report.accountId)) || stored?.email || "",
        label: stored?.label || report.accountLabel,
        multi: reports.length > 1,
      };
    }));
    return reports.map((report, index) => ({ ...report, siblings: reports.length, displayName: names[index] || undefined }));
  });

  return {
    now,
    scannedAt: rollups.scannedAt,
    usage: usage.sort((a, b) => b.day.localeCompare(a.day) || b.tokens - a.tokens),
    fileCount: Object.keys(rollups.files).length,
    ccSwitch,
    totals: {
      today: toTotals(totals.today),
      week: toTotals(totals.week),
      month: toTotals(totals.month),
      all: toTotals(totals.all),
    },
    daily,
    sources: [...bySource.entries()]
      .map(([source, value]) => ({ source, ...value }))
      .sort((a, b) => b.tokens - a.tokens),
    models: [...byModel.values()].sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens),
    accounts,
    pools: accountPools(accounts, store),
    sessions,
  };
}
