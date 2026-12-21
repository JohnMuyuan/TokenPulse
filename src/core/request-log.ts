import fs from "fs";
import path from "path";
import { StringDecoder } from "node:string_decoder";
import { threadId } from "worker_threads";
import { contextWindowOf, estimateCost, priceOf } from "./model-pricing";
import { analyzeCache, type CacheAnalysis } from "./cache-analysis";
import { dataFile, readJson } from "./paths";
import { STATUS_LABELS, verifyRequest, type VerifyStatus } from "./request-verify";
import { ccSwitchEnabled, coverKey, readCcSwitch, type CcRequest } from "./cc-switch";
import { routeEvents, routeLogDir, routeReturned, type RouteTiming } from "./route-ledger";
import { accountLabels, ACCOUNT_KIND_OF_SOURCE, KIND_OF_SOURCE, readLoginTimeline, resolveAccount, routedAccount, type AccountLabels, type LoginTimeline, type RequestAccount } from "./login-timeline";
import { readAgyLoginTimeline, type AgyLoginSpan } from "./antigravity-accounts";
import {
  buildOfficialAccountIndex,
  isPiProviderOfficialAt,
  piOfficialKindOf,
  readPiLoginStore,
  resolvePiAccount,
  type OfficialAccountIndex,
  type PiLoginStore,
} from "./pi-accounts";
import { quotaAttribution } from "./quota-attribution";
import { readQuotaHistory } from "./quota-history";
import { windowSegments } from "./quota-monitor";

/**
 * 每一次请求的流水：`~/.tokenpulse/requests/<年-月>.jsonl`，一行一次。
 *
 * 为什么不塞进 usage-rollups.json：那份账本每分钟整份重写，本机两个月就有六千多次请求，
 * 放进去每分钟要多写好几 MB。流水只追加、按月分文件，查的时候只读涉及的月份。
 *
 * 只记元数据（时间、型号、token、ID、工作目录），**不记会话正文**。
 * 核验结论不落盘，查询时用 request-verify.ts 现算 —— 规则改了不用重扫。
 */

/** cc-switch：从 CC Switch 导入的（TokenPulse 自己那天没有这个工具的记录，或者是它不扫的工具）。 */
export type RequestKind = "claude-code" | "codex" | "grok-build" | "deepseek-harness" | "pi" | "antigravity" | "cc-switch";

export type RequestRecord = {
  /** 去重键，同一家 CLI 内唯一：Claude 的 requestId、Codex 的 response_id、Grok 的 prompt_id + 型号。 */
  id: string;
  at: number;
  kind: RequestKind;
  /** 会话文件。查归属（官方 / 中转）和显示会话用。 */
  file: string;
  /** 工作目录。 */
  cwd?: string;
  /** 统计用的型号（= 返回型号，Codex 没有就用请求型号）。 */
  model: string;
  /** 日志明确记录的思考等级；缺失时保持未知，不使用当前设置回填历史。 */
  effort?: string;
  /** 等级来源只保存元数据字段路径，不保存正文。 */
  effortSource?: string;
  /** 客户端请求的型号。 */
  requested?: string;
  /** 上游返回的型号。Codex 不记。 */
  returned?: string;
  responseId?: string;
  requestId?: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  /** 自报花费（只有 Grok 有）。 */
  costUsd: number;
  /** 这一条里含几次模型调用。Claude / Codex 一条就是一次；Grok 一轮会调好几次。 */
  calls: number;
  /** 同一条用户指令下无人工介入的第几次自动模型调用（>= 2 时记录）。 */
  autoStep?: number;
  /** cc-switch 的来源名（OpenCode、Claude Code…）。 */
  source?: string;
  /** 可选的供应商标识（如 pi 的 google-ai-plan、tokenpulse_route）。 */
  provider?: string;
  /** cc-switch：是不是走它本地代理的请求（型号是从上游响应里读的）。 */
  viaProxy?: boolean;
  /** 会话里直接记下的账号（Claude Code 部分会话与子代理有）。 */
  accountRef?: string;
  accountEmail?: string;
  accountAt?: number;
  accountOrg?: string;
  accountOrgAt?: number;
  /** 经 TokenPulse 号池发出去的：扫描时按路由账本对上的号池成员（官方账号 id）。记在流水里，账本过期清掉之后仍然知道。 */
  routedAccount?: string;
  /** 新归属已用共同响应 ID 核验；旧的时间猜测不能继续当成确证。 */
  routedAccountBasis?: "response-id" | "route-window";
  /** 这条是从转发记录的哪一次拆出来的。同一轮还没写完时，查询会按这个 id 避免和当场补上的那条算两次。 */
  routeEventId?: string;
  /** 压缩上下文那一次调用：CLI 没写 usage，按压缩前的上下文和摘要长度估的（见 usage-scan.ts）。 */
  compaction?: boolean;
  /** 查询时附上的：同一次请求在代理里的记录——TokenPulse 自己转发时读到的（见 withRoute），或 CC Switch 代理的（见 matchProxy）。不落盘。 */
  proxy?: { requested?: string; returned: string; declared?: string; via?: "tokenpulse" };
  /** 查询时附上的：经 TokenPulse 转发时量到的延迟和速度（见 withRoute）。不落盘。 */
  timing?: RouteTiming;
  /** 按会话日志的时间戳估算的用时和速度（0.3.53，见 usage-scan.ts 的 estimateOf）。比真实出字速度偏慢，界面上标「≈」。 */
  estimate?: { ms: number; tokensPerSec: number };
};

const SOURCE_NAMES: Record<RequestKind, string> = { "claude-code": "Claude Code", codex: "Codex CLI", "grok-build": "Grok Build", "deepseek-harness": "DeepSeek Harness", pi: "pi", antigravity: "Antigravity", "cc-switch": "CC Switch" };
const sourceOf = (record: RequestRecord) => record.source ?? SOURCE_NAMES[record.kind] ?? record.kind;

export function requestDir() {
  return dataFile("requests");
}

function monthOf(at: number) {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

// 按 15 分钟槽缓存本地日期（兼容半小时/45分时区偏移与夏令时），避免乱序记录击穿单槽缓存反复调用系统时区转换
const daySlotCache = new Map<number, string>();
function dayOf(at: number) {
  if (!Number.isFinite(at)) return "1970-01-01";
  const slot = Math.floor(at / 900_000);
  const hit = daySlotCache.get(slot);
  if (hit !== undefined) return hit;
  const d = new Date(at);
  const y = d.getFullYear();
  if (!Number.isFinite(y)) return "1970-01-01";
  const str = `${y}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  if (daySlotCache.size >= 4096) daySlotCache.clear();
  daySlotCache.set(slot, str);
  return str;
}

const keyOf = (record: Pick<RequestRecord, "kind" | "id">) => `${record.kind}\u0000${record.id}`;

/** 追加一批，按月落到各自的文件里。 */
export function appendRequests(records: RequestRecord[]) {
  if (!records.length) return;
  const byMonth = new Map<string, string[]>();
  for (const record of records) {
    const month = monthOf(record.at);
    const lines = byMonth.get(month) ?? [];
    lines.push(JSON.stringify(record));
    byMonth.set(month, lines);
  }
  fs.mkdirSync(requestDir(), { recursive: true });
  for (const [month, lines] of byMonth) {
    const fd = fs.openSync(path.join(requestDir(), `${month}.jsonl`), "a+");
    try {
      const size = fs.fstatSync(fd).size;
      const last = Buffer.alloc(1);
      const needsSeparator = size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10;
      // 进程中断留下的半行不能吞掉重放批次的第一条。
      fs.writeFileSync(fd, (needsSeparator ? "\n" : "") + lines.join("\n") + "\n");
    } finally {
      fs.closeSync(fd);
    }
  }
}

function monthFiles() {
  try {
    return fs
      .readdirSync(requestDir())
      .filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name))
      .sort();
  } catch {
    return [];
  }
}

const CAPACITY_KINDS = new Set<RequestKind>(["claude-code", "codex", "grok-build", "pi"]);
const HEAD_HASH_BYTES = 256;
const MONTH_CACHE_MAX = 3;
type MonthCacheEntry = {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  headHex: string;
  byKey: Map<string, RequestRecord>;
  records: RequestRecord[];
  bySource: Map<string, RequestRecord[]>;
  capacityRecords: RequestRecord[];
};
const monthRecordCache = new Map<string, MonthCacheEntry>();
let requestLogCacheGen = 0;

/** 供 report 等调用方检测 clearRequestLogCaches() 是否发生过清理。 */
export function requestLogCacheGeneration(): number {
  return requestLogCacheGen;
}

/** 快速采集 requests/ 目录下各月 JSONL 的 size + mtime + ctime 签名（不读文件内容，耗时 < 0.5ms）。 */
export function requestsDirStamp(): string {
  const dir = requestDir();
  const names = monthFiles();
  if (!names.length) return `${dir}|empty`;
  const parts: string[] = [dir];
  for (const name of names) {
    try {
      const st = fs.statSync(path.join(dir, name));
      parts.push(`${name}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`);
    } catch { /* ignore */ }
  }
  return parts.join("|");
}

function readHeadHex(fd: number, size: number): string {
  const len = Math.min(size, HEAD_HASH_BYTES);
  if (len <= 0) return "";
  const buf = Buffer.allocUnsafe(len);
  const n = fs.readSync(fd, buf, 0, len, 0);
  return n > 0 ? buf.subarray(0, n).toString("hex") : "";
}

function parseRangeIntoMap(fd: number, startOffset: number, byKey: Map<string, RequestRecord>): void {
  const chunk = Buffer.allocUnsafe(256 * 1024);
  const decoder = new StringDecoder("utf8");
  let carry = "";
  let pos = startOffset;
  let n = 0;
  while ((n = fs.readSync(fd, chunk, 0, chunk.length, pos)) > 0) {
    pos += n;
    const text = carry + decoder.write(chunk.subarray(0, n));
    let start = 0;
    let idx = text.indexOf("\n", start);
    while (idx !== -1) {
      const line = text.slice(start, idx);
      start = idx + 1;
      if (line.startsWith("{")) {
        try {
          const rec = JSON.parse(line) as RequestRecord;
          byKey.set(keyOf(rec), rec);
        } catch { /* 跳过半行 */ }
      }
      idx = text.indexOf("\n", start);
    }
    carry = text.slice(start);
  }
  carry += decoder.end();
  if (carry.startsWith("{")) {
    try {
      const rec = JSON.parse(carry) as RequestRecord;
      byKey.set(keyOf(rec), rec);
    } catch { /* 跳过半行 */ }
  }
}

function buildMonthBuckets(byKey: Map<string, RequestRecord>): Pick<MonthCacheEntry, "records" | "bySource" | "capacityRecords"> {
  const records = [...byKey.values()];
  const bySource = new Map<string, RequestRecord[]>();
  const capacityRecords: RequestRecord[] = [];
  for (const rec of records) {
    const src = sourceOf(rec);
    let bucket = bySource.get(src);
    if (!bucket) {
      bucket = [];
      bySource.set(src, bucket);
    }
    bucket.push(rec);
    if (CAPACITY_KINDS.has(rec.kind)) capacityRecords.push(rec);
  }
  return { records, bySource, capacityRecords };
}

/**
 * 读取并按文件 size/mtime/ctime + 头部指纹做增量缓存：
 * - 文件未变：零磁盘 I/O 直接复用去重后的记录与按来源分桶；
 * - 尾部追加（最常见）：仅增量读取新增字节并原地更新去重 Map，毫秒级完成；
 * - 整理重写或首次冷读：全量流式读取；最多保留最近 3 个月防止内存无界增长。
 */
function getMonthEntry(name: string): MonthCacheEntry | null {
  const file = path.join(requestDir(), name);
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    monthRecordCache.delete(file);
    return null;
  }
  const hit = monthRecordCache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs && hit.ctimeMs === st.ctimeMs) {
    monthRecordCache.delete(file);
    monthRecordCache.set(file, hit);
    return hit;
  }
  let fd = -1;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    monthRecordCache.delete(file);
    return null;
  }
  try {
    const headHex = readHeadHex(fd, st.size);
    let byKey: Map<string, RequestRecord>;
    if (hit && st.size >= hit.size && hit.headHex === headHex && hit.size > 0) {
      byKey = hit.byKey;
      if (st.size > hit.size) parseRangeIntoMap(fd, hit.size, byKey);
    } else {
      byKey = new Map<string, RequestRecord>();
      parseRangeIntoMap(fd, 0, byKey);
    }
    const buckets = buildMonthBuckets(byKey);
    const entry: MonthCacheEntry = {
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      headHex,
      byKey,
      ...buckets,
    };
    monthRecordCache.delete(file);
    monthRecordCache.set(file, entry);
    while (monthRecordCache.size > MONTH_CACHE_MAX) {
      const oldest = monthRecordCache.keys().next().value;
      if (oldest === undefined) break;
      monthRecordCache.delete(oldest);
    }
    return entry;
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function* streamMonth(name: string, hint?: string, skipAntigravity = false): Generator<RequestRecord> {
  const file = path.join(requestDir(), name);
  let fd = -1;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return;
  }
  try {
    const chunk = Buffer.allocUnsafe(256 * 1024);
    const decoder = new StringDecoder("utf8");
    let carry = "";
    let n = 0;
    while ((n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      const text = carry + decoder.write(chunk.subarray(0, n));
      let start = 0;
      let idx = text.indexOf("\n", start);
      while (idx !== -1) {
        const line = text.slice(start, idx);
        start = idx + 1;
        if (line.startsWith("{") && (!hint || line.includes(hint)) && (!skipAntigravity || !line.includes('"kind":"antigravity"'))) {
          try {
            yield JSON.parse(line) as RequestRecord;
          } catch {
            // 追加到一半被杀进程留下的半行：跳过，下次整理时会被丢掉
          }
        }
        idx = text.indexOf("\n", start);
      }
      carry = text.slice(start);
    }
    carry += decoder.end();
    if (carry.startsWith("{") && (!hint || carry.includes(hint)) && (!skipAntigravity || !carry.includes('"kind":"antigravity"'))) {
      try {
        yield JSON.parse(carry) as RequestRecord;
      } catch {
        // 追加到一半被杀进程留下的半行：跳过
      }
    }
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
}

function readMonth(name: string) {
  return [...streamMonth(name)];
}

let firstAtCache: { file: string; size: number; mtimeMs: number; firstAt?: number } | null = null;
function readFirstAt(firstName?: string): number | undefined {
  if (!firstName) return undefined;
  const file = path.join(requestDir(), firstName);
  try {
    const st = fs.statSync(file);
    if (firstAtCache && firstAtCache.file === file && firstAtCache.size === st.size && firstAtCache.mtimeMs === st.mtimeMs) {
      return firstAtCache.firstAt;
    }
    let min: number | undefined;
    const cachedMonth = monthRecordCache.get(file);
    if (cachedMonth && cachedMonth.size === st.size && cachedMonth.mtimeMs === st.mtimeMs && cachedMonth.ctimeMs === st.ctimeMs) {
      for (const r of cachedMonth.records) {
        if (Number.isFinite(r.at) && (min == null || r.at < min)) min = r.at;
      }
    } else {
      for (const r of streamMonth(firstName)) {
        if (Number.isFinite(r.at) && (min == null || r.at < min)) min = r.at;
      }
    }
    firstAtCache = { file, size: st.size, mtimeMs: st.mtimeMs, firstAt: min };
    return min;
  } catch {
    return undefined;
  }
}

/**
 * 去重整理。会话文件被重写 / 截断、或者账本结构升级时，那个文件会从头重读，
 * 已经记过的请求会被再追加一遍 —— 这时整理一次，同一个键只留最后一条。
 */
export function compactRequests(replayed: RequestRecord[] = []) {
  const replacements = new Map<string, Set<string>>();
  const groupOf = (id: string) => id.split("~", 1)[0];
  for (const record of replayed) {
    if (record.kind !== "grok-build" || record.compaction) continue;
    const group = groupOf(record.id);
    const keys = replacements.get(group) ?? new Set<string>();
    keys.add(`${monthOf(record.at)}.jsonl\u0000${record.id}`);
    replacements.set(group, keys);
  }
  for (const name of monthFiles()) {
    const records = readMonth(name);
    const unique = new Map<string, RequestRecord>();
    for (const record of records) {
      // 同一轮重分摊后，上一版可能在别的月份或使用了已失效的拆分后缀。
      const keys = record.kind === "grok-build" && !record.compaction ? replacements.get(groupOf(record.id)) : undefined;
      if (!keys || keys.has(`${name}\u0000${record.id}`)) unique.set(keyOf(record), record);
    }
    if (unique.size === records.length) continue;
    const file = path.join(requestDir(), name);
    const tmp = `${file}.${process.pid}.${threadId}.tmp`;
    const sorted = [...unique.values()].sort((a, b) => a.at - b.at);
    try {
      fs.writeFileSync(tmp, sorted.map((record) => JSON.stringify(record)).join("\n") + "\n", { mode: 0o600 });
      for (let attempt = 0; ; attempt++) {
        try {
          fs.renameSync(tmp, file);
          monthRecordCache.delete(file);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 4) {
            if (code !== "EBUSY") {
              try { fs.chmodSync(file, 0o600); } catch { /* 忽略 */ }
            }
            const waitUntil = Date.now() + 15 * (attempt + 1);
            while (Date.now() < waitUntil) { /* short backoff */ }
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* 忽略 */ }
      throw error;
    }
  }
}

/* ---------------- 查询（在 worker 里跑） ---------------- */

export type HourAggregate = { hour: number; tokens: number; costUsd: number; requests: number; sources: Record<string, { tokens: number; costUsd: number; requests: number }> };

export type QuotaWindowHint = {
  account: string;
  models?: string[];
  startAt: number;
  endAt: number;
  fiveTokens?: number;
  weekTokens?: number;
};

export type RequestQuery = {
  /** 本地日期 YYYY-MM-DD，含两端。 */
  from: string;
  to: string;
  /** 「全部」或来源名（Claude Code / Codex CLI / Grok Build）。 */
  source: string;
  status: "all" | VerifyStatus;
  search: string;
  sort: "time" | "tokens" | "cost" | "quota" | "cache_low" | "latency";
  page: number;
  pageSize: number;
  /** 导出用：不分页，返回全部匹配。 */
  all?: boolean;
  /** 只看某个账号的（账号 id；"none" = 没对上账号的，比如走中转的）。 */
  account?: string;
  /** 只看某个会话 ID 的请求（一键「只看同会话请求」）。 */
  session?: string;
  /** 精确到毫秒的时间范围（额度详情里按窗口看、「一天」= 过去 24 小时），和 from / to 同时生效。 */
  since?: number;
  until?: number;
  /**
   * 顺便按「天 × 工具 × 型号」和按小时汇总（不受搜索 / 账号 / 核验筛选影响）。
   * 「一天」跨了两个自然日，按天记的账切不出精确的 24 小时，这时统计卡片、图表都从逐条流水汇总。
   */
  aggregate?: boolean;
  /** 明细页汇总跟随全部筛选；旧额度/总览调用保持原口径。 */
  filteredAggregate?: boolean;
  models?: string[];
  project?: string;
  channel?: "all" | "official" | "api" | "unknown";
  /** 顺便按项目文件夹汇总（跟随全部筛选），给用量明细的「按项目」视图用。 */
  projects?: boolean;
  /** 顺便按会话汇总（跟随全部筛选），给用量明细的「按会话排行」视图用。 */
  sessions?: boolean;
  /** 缓存命中和断档分析（跟随全部查询筛选，不受分页影响）。 */
  cache?: boolean;
  /** 前端传入的窗口折算容量提示（用于按「额度占用」排序时与表格显示保持完全一致）。 */
  quotaWindows?: QuotaWindowHint[];
  /** 内部容量折算快速通道：只读取 Claude / Codex / Grok 的官方账号请求，跳过代理核验与全量分面统计。 */
  capacityOnly?: boolean;
  /** 内部快速通道：调用方不需要会话标题/子代理元信息时跳过读取与缓存 sessions-index.json。 */
  skipSessionMeta?: boolean;
  /** 内部快速预筛：在构造 RequestRow 之前过滤无关记录，避免把数万条其他来源行做完核验/估价再丢弃。 */
  rawFilter?: (record: RequestRecord) => boolean;
};

/** 一个项目里某个「型号 × 思考等级 × 工具」组合的用量。effort 没记录的为 "unknown"。 */
export type ProjectCombo = { model: string; effort: string; source: string; tokens: number; input: number; output: number; cacheRead: number; requests: number; records: number; costUsd: number; priced: boolean };

export type ProjectAggregate = {
  /** 归并用的键（Windows 路径不分大小写、去掉末尾斜杠）；没记录工作目录的是空串。 */
  key: string;
  cwd: string;
  tokens: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  costUsd: number;
  priced: boolean;
  /** 模型调用次数（Grok 一轮算好几次）。 */
  requests: number;
  /** 流水条数。 */
  records: number;
  /** 多少个 Agent 对话（会话文件）碰过这个项目。 */
  sessions: number;
  firstAt: number;
  lastAt: number;
  agents: { source: string; sessions: number; tokens: number; requests: number }[];
  combos: ProjectCombo[];
  /** 其中压缩上下文的估算（见 usage-scan.ts）。 */
  compaction: { count: number; tokens: number };
  /**
   * 周额度占用（官方百分点，跨几周累加）：官方周额度采样里「涨了、同期本机有请求」的区间，
   * 涨幅按区间内各项目的 API 等价费用分摊（见 projectQuota）。同期若在聊天或别的设备上用，会偏高；
   * 同期本机没有请求的涨幅（unmatched / uncertain）不分给任何项目。
   */
  quota: { week: number; officialTokens: number; attributedTokens: number };
};

type OfficialPart = { account: string; at: number; tokens: number; costUsd: number };

/** 按官方周额度采样把涨幅分给各项目，见 ProjectAggregate.quota。accountRows 是同一账号全部官方请求（不受筛选影响），分摊的分母用它。 */
function projectQuota(parts: Map<string, OfficialPart[]>, accountRows: Map<string, RequestRow[]>, now: number) {
  const history = readQuotaHistory();
  const intervalsOf = new Map<string, { from: number; to: number; points: number; cost: number; tokens: number }[]>();
  for (const [account, rows] of accountRows) {
    const kind = account.split(":")[0];
    const samples = (history.accounts[kind] ?? []).filter((sample) => sample.account === account).sort((a, b) => a.at - b.at);
    if (!samples.length) continue;
    const sorted = rows.slice().sort((a, b) => a.at - b.at);
    const upper = (at: number) => { let low = 0, high = sorted.length; while (low < high) { const mid = (low + high) >>> 1; if (sorted[mid].at <= at) low = mid + 1; else high = mid; } return low; };
    const segments = windowSegments(samples, "week", kind === "chatgpt" ? "moves" : "keeps");
    intervalsOf.set(account, quotaAttribution(segments, sorted, now)
      .filter((interval) => interval.kind === "local_present" && interval.points > 0)
      .map((interval) => {
        const inside = sorted.slice(upper(interval.from), upper(interval.to));
        return { from: interval.from, to: interval.to, points: interval.points, cost: inside.reduce((n, r) => n + r.costUsd, 0), tokens: inside.reduce((n, r) => n + r.tokens, 0) };
      })
      .sort((a, b) => a.from - b.from));
  }
  const out = new Map<string, ProjectAggregate["quota"]>();
  for (const [key, list] of parts) {
    const quota = { week: 0, officialTokens: 0, attributedTokens: 0 };
    for (const part of list) {
      quota.officialTokens += part.tokens;
      const intervals = intervalsOf.get(part.account);
      if (!intervals?.length) continue;
      // 区间按起点排好、互不重叠：二分找起点 < at 的最后一个，再看 at 落不落在 (from, to]
      let low = 0, high = intervals.length;
      while (low < high) { const mid = (low + high) >>> 1; if (intervals[mid].from < part.at) low = mid + 1; else high = mid; }
      const interval = intervals[low - 1];
      if (!interval || part.at > interval.to) continue;
      const share = interval.cost > 0 ? part.costUsd / interval.cost : interval.tokens > 0 ? part.tokens / interval.tokens : 0;
      quota.week += interval.points * share;
      quota.attributedTokens += part.tokens;
    }
    out.set(key, quota);
  }
  return out;
}

export function projectKey(cwd?: string) {
  const trimmed = (cwd || "").trim().replace(/[\\/]+$/, "");
  return /^[a-z]:|\\/i.test(trimmed) ? trimmed.replace(/\//g, "\\").toLowerCase() : trimmed;
}

export type SessionAggregate = {
  key: string;
  source: string;
  session: string;
  sessionKey?: string;
  title?: string;
  cwd?: string;
  isSubagent?: boolean;
  parentKey?: string;
  agentName?: string;
  subagentKind?: "swarm" | "subagent" | "review";
  swarmTitle?: string;
  tokens: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  costUsd: number;
  priced: boolean;
  requests: number;
  records: number;
  peakInput: number;
  contextLimit?: number;
  compactions: number;
  maxAutoStep: number;
  firstAt: number;
  lastAt: number;
  models: string[];
  quota: { week: number; officialTokens: number; attributedTokens: number };
};

export type RequestRow = {
  effort?: string;
  effortSource?: string;
  key: string;
  at: number;
  source: string;
  model: string;
  requested?: string;
  returned?: string;
  cwd?: string;
  /** 会话 ID（从文件名来）。 */
  session: string;
  /** 供会话管理一键打开的键（如 claude:uuid）。 */
  sessionKey?: string;
  /** 会话索引里已提取的标题（若有）。 */
  sessionTitle?: string;
  isSubagent?: boolean;
  parentKey?: string;
  agentName?: string;
  subagentKind?: "swarm" | "subagent" | "review";
  swarmTitle?: string;
  responseId?: string;
  requestId?: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  tokens: number;
  /** 模型最大输入上下文窗口（已知型号时返回，用于算上下文水位）。 */
  contextLimit?: number;
  costUsd: number;
  priced: boolean;
  calls: number;
  /** 同一轮无人工介入连续自动调用步数（>= 2 时返回）。 */
  autoStep?: number;
  /** 按额度占用排序时的最大窗口占用百分比（5h 或周窗口取较大者）。 */
  quotaPct?: number;
  /** true = 走官方账号，false = API Key / 中转，undefined = 判断不出来。 */
  official?: boolean;
  /** 可选的供应商标识（如 pi 的 google-ai-plan）。 */
  provider?: string;
  /** 发出这次请求的账号。走中转 / API Key 的、或者对不上的为 null。 */
  account: RequestAccount | null;
  status: VerifyStatus;
  statusLabel: string;
  reasons: string[];
  channel: string;
  /** 压缩上下文的估算行。 */
  compaction?: boolean;
  /** 经 TokenPulse 转发（透明转发 / 本地路由）时量到的延迟和速度；没经过的没有。 */
  timing?: RouteTiming;
  /** 按会话日志时间戳估算的速度（0.3.53）：没有 timing 时界面上显示「≈」。 */
  estimate?: { ms: number; tokensPerSec: number };
};

export type RequestPage = {
  facets: { models: string[]; projects: string[] };
  total: number;
  page: number;
  pages: number;
  rows: RequestRow[];
  /** 当前时间范围内最近一条型号不一致或响应存疑的时间。没有时是 0。 */
  latestFlagAt: number;
  /** 当前时间 / 工具 / 搜索条件下各核验结论的次数（不受「核验」筛选影响，给顶部卡片用）。 */
  counts: Record<"all" | VerifyStatus, number>;
  /** 同上条件下 token 和花费的合计。 */
  tokens: number;
  costUsd: number;
  /** 流水里最早一条的时间：「全部」从这天算起。 */
  firstAt?: number;
  /** aggregate 为 true 时才有。rows 的形状和快照里的 usage 一样，界面上可以直接复用同一套统计。 */
  aggregate?: {
    rows: { day: string; source: string; model: string; input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number; tokens: number; costUsd: number; officialCostUsd: number; apiCostUsd: number; requests: number; priced: boolean }[];
    /** 每个整点小时；sources 是这一小时里各工具各占多少（用量明细的分工具趋势图用）。 */
    hours: HourAggregate[];
  };
  /** 当前时间 / 工具 / 搜索条件下各账号的请求（不受账号和核验筛选影响）。id 为 "none" 的是没对上账号的。 */
  accounts: { id: string; label: string; source: string; requests: number; tokens: number; costUsd: number; lastAt: number; inferred: number }[];
  /** projects 为 true 时才有，按 Token 从多到少。 */
  projects?: ProjectAggregate[];
  /** sessions 为 true 时才有，按 Token 从多到少。 */
  sessions?: SessionAggregate[];
  /** cache 为 true 时才有，基于全部匹配行计算，不受分页影响。 */
  cache?: CacheAnalysis;
};

function sessionOf(record: RequestRecord) {
  if (record.kind === "cc-switch") return record.id;
  const base = path.basename(record.file, ".jsonl");
  // Grok 的文件都叫 updates.jsonl，会话 ID 是上一级目录
  // DeepSeek Harness 的文件都叫 session.v4.jsonl.zstd，会话 ID 也在上一级目录（session-<id>）
  if (record.kind === "deepseek-harness") return path.basename(path.dirname(record.file)).replace(/^session-/, "");
  // pi 的文件名是 <时间>_<会话 ID>.jsonl
  if (record.kind === "pi") return base.replace(/^.*_/, "");
  // Antigravity 的对话库是 <对话 ID>.db
  if (record.kind === "antigravity") return base.replace(/\.db$/i, "");
  return record.kind === "grok-build" ? path.basename(path.dirname(record.file)) : base.replace(/^rollout-[\dT:-]+-/, "");
}

const AGENT_KIND_OF_REQUEST: Partial<Record<RequestKind, string>> = {
  "claude-code": "claude",
  codex: "codex",
  "grok-build": "grok",
  "deepseek-harness": "deepseek",
  pi: "pi",
  antigravity: "antigravity",
};

type SessionMetaEntry = {
  key: string;
  title: string;
  isSubagent?: boolean;
  parentKey?: string;
  agentName?: string;
  subagentKind?: "swarm" | "subagent" | "review";
  swarmTitle?: string;
};
let sessionMetaCache: { size: number; mtimeMs: number; byFile: Map<string, SessionMetaEntry>; byKey: Map<string, SessionMetaEntry> } | null = null;
function sessionMetaIndex() {
  const file = dataFile("sessions-index.json");
  let size = -1;
  let mtimeMs = -1;
  try {
    const st = fs.statSync(file);
    size = st.size;
    mtimeMs = st.mtimeMs;
    if (sessionMetaCache && sessionMetaCache.size === size && sessionMetaCache.mtimeMs === mtimeMs) return sessionMetaCache;
  } catch {
    return { size: -1, mtimeMs: -1, byFile: new Map<string, SessionMetaEntry>(), byKey: new Map<string, SessionMetaEntry>() };
  }
  const byFile = new Map<string, SessionMetaEntry>();
  const byKey = new Map<string, SessionMetaEntry>();
  const parsed = readJson<{
    files?: Record<
      string,
      {
        summary?: {
          key?: string;
          title?: string;
          isSubagent?: boolean;
          parentKey?: string;
          agentName?: string;
          subagentKind?: "swarm" | "subagent" | "review";
          swarmTitle?: string;
        } | null;
      }
    >;
  } | null>(file, null);
  for (const [f, entry] of Object.entries(parsed?.files ?? {})) {
    const s = entry?.summary;
    if (!s?.key) continue;
    const item: SessionMetaEntry = {
      key: s.key,
      title: typeof s.title === "string" ? s.title : "",
      ...(s.isSubagent ? { isSubagent: true } : {}),
      ...(typeof s.parentKey === "string" && s.parentKey ? { parentKey: s.parentKey } : {}),
      ...(typeof s.agentName === "string" && s.agentName ? { agentName: s.agentName } : {}),
      ...(s.subagentKind === "swarm" || s.subagentKind === "subagent" || s.subagentKind === "review" ? { subagentKind: s.subagentKind } : {}),
      ...(typeof s.swarmTitle === "string" && s.swarmTitle ? { swarmTitle: s.swarmTitle } : {}),
    };
    byFile.set(projectKey(f), item);
    byKey.set(s.key, item);
    if (s.key.startsWith("deepseek:session-")) {
      byKey.set(`deepseek:${s.key.slice("deepseek:session-".length)}`, item);
    }
  }
  sessionMetaCache = { size, mtimeMs, byFile, byKey };
  return sessionMetaCache;
}

/** 释放模块级缓存（主进程空闲或窗口隐藏时调用，避免 usage-rollups / sessions-index / 月度流水索引常驻堆内存）。 */
export function clearRequestLogCaches() {
  requestLogCacheGen++;
  attributionCache = null;
  sessionMetaCache = null;
  firstAtCache = null;
  monthRecordCache.clear();
  daySlotCache.clear();
}

/** 对账号要用到的：登录时间线和账号名，一次查询读一次。 */
type AccountContext = {
  timeline: LoginTimeline;
  agyTimeline: AgyLoginSpan[];
  piStore: PiLoginStore;
  officialIndex: OfficialAccountIndex;
  labels: AccountLabels;
  sessions?: ReturnType<typeof sessionMetaIndex>;
  internedAccounts?: Map<string, RequestAccount>;
};
function accountContext(skipSessionMeta = false): AccountContext {
  return {
    timeline: readLoginTimeline(),
    agyTimeline: readAgyLoginTimeline(),
    piStore: readPiLoginStore(),
    officialIndex: buildOfficialAccountIndex(),
    labels: accountLabels(),
    ...(skipSessionMeta ? {} : { sessions: sessionMetaIndex() }),
    internedAccounts: new Map<string, RequestAccount>(),
  };
}

function internAccount(account: RequestAccount, cache?: Map<string, RequestAccount>): RequestAccount {
  if (!cache) return account;
  const key = `${account.id}\u0000${account.basis}\u0000${account.label}`;
  const hit = cache.get(key);
  if (hit) return hit;
  cache.set(key, account);
  return account;
}

const COMPACTION_REASON = "压缩上下文的那次调用：CLI 没写用量，按压缩前的上下文大小和摘要长度估算";
const EMPTY_REASONS: string[] = [];

function toCapacityRow(record: RequestRecord, fileOfficial: boolean | undefined, accounts: AccountContext): RequestRow | null {
  if (record.kind === "pi") {
    const piKind = piOfficialKindOf(record.provider);
    if (!piKind) return null;
    if (isPiProviderOfficialAt(record.provider, record.at, accounts.piStore) !== true) return null;
    const resolved = resolvePiAccount(record.provider, record.at, accounts.piStore, accounts.labels, accounts.officialIndex);
    if (!resolved || !resolved.id.startsWith(`${piKind}:`)) return null;
    const account = internAccount(resolved, accounts.internedAccounts);
    const usage = { input: record.input, output: record.output, cacheRead: record.cacheRead, cacheWrite: record.cacheWrite };
    return {
      key: "",
      at: record.at,
      source: sourceOf(record),
      model: record.model,
      effort: record.effort,
      session: "",
      ...usage,
      reasoning: record.reasoning,
      tokens: record.input + record.output,
      costUsd: record.costUsd || estimateCost(record.model, usage, { requests: record.calls ?? 1 }),
      priced: record.costUsd > 0 || priceOf(record.model) !== null,
      calls: record.calls ?? 1,
      official: true,
      ...(record.provider ? { provider: record.provider } : {}),
      account,
      status: "unverified",
      statusLabel: "",
      reasons: EMPTY_REASONS,
      channel: "",
    };
  }
  const kind = KIND_OF_SOURCE[sourceOf(record)];
  if (!kind) return null;
  const routed: RequestAccount | null =
    record.routedAccount && record.routedAccountBasis === "response-id" && record.responseId
      ? { id: record.routedAccount, label: accounts.labels.get(record.routedAccount) ?? record.routedAccount, basis: "route" }
      : record.routedAccount && record.routedAccountBasis === "route-window"
        ? { id: record.routedAccount, label: accounts.labels.get(record.routedAccount) ?? record.routedAccount, basis: "route-window" }
        : routedAccount(kind, record.at, accounts.labels, record.responseId);
  const official = routed ? true : fileOfficial;
  if (official !== true) return null;
  const resolved = routed ?? resolveAccount(kind, record.at, { ref: record.accountRef, email: record.accountEmail, at: record.accountAt, org: record.accountOrg, orgAt: record.accountOrgAt }, accounts.timeline, accounts.labels);
  if (!resolved) return null;
  const account = internAccount(resolved, accounts.internedAccounts);
  const usage = { input: record.input, output: record.output, cacheRead: record.cacheRead, cacheWrite: record.cacheWrite };
  return {
    key: "",
    at: record.at,
    source: sourceOf(record),
    model: record.model,
    effort: record.effort,
    session: "",
    ...usage,
    reasoning: record.reasoning,
    tokens: record.input + record.output,
    costUsd: record.costUsd || estimateCost(record.model, usage, { requests: record.calls ?? 1 }),
    priced: record.costUsd > 0 || priceOf(record.model) !== null,
    calls: record.calls ?? 1,
    official: true,
    account,
    status: "unverified",
    statusLabel: "",
    reasons: EMPTY_REASONS,
    channel: "",
  };
}

function toRow(record: RequestRecord, fileOfficial: boolean | undefined, accounts: AccountContext = accountContext()): RequestRow {
  // 经 TokenPulse 号池发出去的（0.3.34）：这一条实际用的是号池里的官方账号，按路由账本归到它名下、算官方用量
  const routed: RequestAccount | null = record.kind === "cc-switch" ? null
    : record.routedAccount && record.routedAccountBasis === "response-id" && record.responseId ? { id: record.routedAccount, label: accounts.labels.get(record.routedAccount) ?? record.routedAccount, basis: "route" }
    // Grok：这一轮的请求在转发记录里全部交给了同一个号池账号（见 usage-scan.ts）
    : record.routedAccount && record.routedAccountBasis === "route-window" ? { id: record.routedAccount, label: accounts.labels.get(record.routedAccount) ?? record.routedAccount, basis: "route-window" }
    : routedAccount(KIND_OF_SOURCE[sourceOf(record)], record.at, accounts.labels, record.responseId);
  const piOfficial = record.kind === "pi" ? isPiProviderOfficialAt(record.provider, record.at, accounts.piStore) : undefined;
  const official = routed ? true : record.kind === "antigravity" ? (fileOfficial ?? true) : record.kind === "pi" ? (record.provider ? piOfficial : fileOfficial) : fileOfficial;
  // 走中转 / API Key 的不是官方账号发的；CC Switch 导入的走它代理的也一样
  const resolvedAccount = routed ? routed :
    official === false || (record.kind === "cc-switch" && record.viaProxy)
      ? null
      : record.kind === "pi"
        ? resolvePiAccount(record.provider, record.at, accounts.piStore, accounts.labels, accounts.officialIndex)
        : resolveAccount(ACCOUNT_KIND_OF_SOURCE[sourceOf(record)], record.at, { ref: record.accountRef, email: record.accountEmail, at: record.accountAt, org: record.accountOrg, orgAt: record.accountOrgAt }, accounts.timeline, accounts.labels, accounts.agyTimeline);
  const account = resolvedAccount ? internAccount(resolvedAccount, accounts.internedAccounts) : null;
  const verdict: { status: VerifyStatus; reasons: string[]; channel: string } = record.compaction
    ? { status: "unverified", reasons: [COMPACTION_REASON], channel: "压缩上下文（估算）" }
    : verifyRequest({
    kind: record.kind,
    requested: record.requested,
    returned: record.returned,
    responseId: record.responseId,
    requestId: record.requestId,
    official,
    provider: record.provider,
    viaProxy: record.viaProxy,
    proxy: record.proxy,
  });
  const usage = { input: record.input, output: record.output, cacheRead: record.cacheRead, cacheWrite: record.cacheWrite };
  const session = sessionOf(record);
  const agentKind = AGENT_KIND_OF_REQUEST[record.kind];
  const dshDirName = record.kind === "deepseek-harness" ? path.basename(path.dirname(record.file)) : "";
  const sMeta = record.kind === "cc-switch"
    ? undefined
    : accounts.sessions?.byFile.get(projectKey(record.file))
      ?? (agentKind ? accounts.sessions?.byKey.get(`${agentKind}:${session}`) : undefined)
      ?? (dshDirName ? accounts.sessions?.byKey.get(`deepseek:${dshDirName}`) : undefined);
  const fallbackSession = record.kind === "deepseek-harness" && dshDirName ? dshDirName : session;
  const sessionKey = sMeta?.key ?? (agentKind ? `${agentKind}:${fallbackSession}` : undefined);
  const sessionTitle = sMeta?.title || undefined;
  const requestedModel = record.requested ?? record.proxy?.requested;
  const contextLimit = contextWindowOf(record.model, requestedModel, record.input) ?? undefined;
  const effectiveCalls = record.calls ?? 1;
  const autoStep = record.autoStep && record.autoStep >= 2 ? record.autoStep : effectiveCalls >= 2 ? effectiveCalls : undefined;
  return {
    key: keyOf(record),
    at: record.at,
    source: sourceOf(record),
    model: record.model,
    effort: record.effort,
    effortSource: record.effortSource,
    requested: requestedModel,
    returned: record.returned ?? record.proxy?.returned,
    cwd: record.cwd,
    session,
    ...(sessionKey ? { sessionKey } : {}),
    ...(sessionTitle ? { sessionTitle } : {}),
    ...(sMeta?.isSubagent ? { isSubagent: true } : {}),
    ...(sMeta?.parentKey ? { parentKey: sMeta.parentKey } : {}),
    ...(sMeta?.agentName ? { agentName: sMeta.agentName } : {}),
    ...(sMeta?.subagentKind ? { subagentKind: sMeta.subagentKind } : {}),
    ...(sMeta?.swarmTitle ? { swarmTitle: sMeta.swarmTitle } : {}),
    responseId: record.responseId,
    requestId: record.requestId,
    ...usage,
    reasoning: record.reasoning,
    tokens: record.input + record.output,
    ...(contextLimit ? { contextLimit } : {}),
    costUsd: record.costUsd || estimateCost(record.model, usage, { requests: effectiveCalls }),
    priced: record.costUsd > 0 || priceOf(record.model) !== null,
    calls: effectiveCalls,
    ...(autoStep ? { autoStep } : {}),
    official,
    ...(record.provider ? { provider: record.provider } : {}),
    account,
    status: verdict.status,
    statusLabel: STATUS_LABELS[verdict.status],
    reasons: verdict.reasons,
    channel: verdict.channel,
    ...(record.compaction ? { compaction: true } : {}),
    ...(record.timing ? { timing: record.timing } : {}),
    ...(record.estimate && !record.timing && record.kind !== "antigravity" && record.kind !== "deepseek-harness" ? { estimate: record.estimate } : {}),
  };
}

/** 各会话文件的归属（官方 / 中转），以及 TokenPulse 自己有账的「天 × 工具」，都从用量账本里读。 */
let attributionCache: { size: number; mtimeMs: number; value: Map<string, boolean | undefined> & { covered: Set<string> } } | null = null;
function attribution() {
  const file = dataFile("usage-rollups.json");
  let size = -1;
  let mtimeMs = -1;
  try {
    const st = fs.statSync(file);
    size = st.size;
    mtimeMs = st.mtimeMs;
    if (attributionCache && attributionCache.size === size && attributionCache.mtimeMs === mtimeMs) {
      return attributionCache.value;
    }
  } catch {}
  const rollups = readJson<{ files?: Record<string, { official?: boolean; days?: Record<string, Record<string, Record<string, { requests: number }>>> }> } | null>(
    file,
    null,
  );
  const map = new Map<string, boolean | undefined>();
  const covered = new Set<string>();
  for (const [f, state] of Object.entries(rollups?.files ?? {})) {
    map.set(f, state.official);
    for (const [day, bySource] of Object.entries(state.days ?? {})) {
      for (const [source, byModel] of Object.entries(bySource)) {
        if (Object.values(byModel).some((bucket) => bucket.requests > 0)) covered.add(coverKey(day, source));
      }
    }
  }
  const value = Object.assign(map, { covered });
  if (size >= 0) attributionCache = { size, mtimeMs, value };
  return value;
}

/**
 * CC Switch 那边的请求分两种用法：
 * - TokenPulse 自己那天没有这个工具的账（CLI 清掉的老会话、OpenCode 这类不扫的工具）→ 作为独立的一行显示；
 * - 走它代理的、TokenPulse 自己也记了的 → 不另起一行，作为「同一次请求在代理里的记录」挂到自己那行上，
 *   用它记的上游返回型号来核验（sub2api 的做法；Codex 的会话文件不记返回型号，只有这里能补上）。
 * 对应关系：同一工具、输出 token 相同、时间差 10 分钟以内，一条代理记录只配一次。
 */
function ccSwitchRecords(covered: Set<string>, skip = false) {
  if (skip) return { own: [] as RequestRecord[], matchProxy: (record: RequestRecord) => record };
  const store = ccSwitchEnabled() ? readCcSwitch() : null;
  const own: RequestRecord[] = [];
  const proxies = new Map<string, CcRequest[]>();
  for (const request of store?.found ? store.requests : []) {
    if (request.status < 200 || request.status >= 300) continue;
    if (!covered.has(coverKey(dayOf(request.at), request.source))) {
      own.push({
        id: `cc:${request.id}`,
        at: request.at,
        kind: "cc-switch",
        file: "cc-switch",
        source: request.source,
        model: request.model,
        requested: request.requested,
        returned: request.model,
        requestId: request.id,
        input: request.input,
        output: request.output,
        cacheRead: request.cacheRead,
        cacheWrite: request.cacheWrite,
        reasoning: 0,
        costUsd: request.costUsd,
        calls: 1,
        viaProxy: request.proxy,
      });
    } else if (request.proxy) {
      const proxyKey = `${request.source}\u0000${request.output}`;
      const list = proxies.get(proxyKey) ?? [];
      list.push(request);
      proxies.set(proxyKey, list);
    }
  }
  const used = new Set<string>();
  const matchProxy = (record: RequestRecord) => {
    const list = proxies.get(`${sourceOf(record)}\u0000${record.output}`);
    if (!list) return record;
    const hit = list.find((request) => !used.has(request.id) && Math.abs(request.at - record.at) <= 10 * 60_000);
    if (!hit) return record;
    used.add(hit.id);
    return { ...record, proxy: { requested: hit.requested, returned: hit.model } };
  };
  return { own, matchProxy };
}

/**
 * 这次请求经 TokenPulse 转发过（本地路由 / 透明转发）的话，附上转发时从上游回复里读到的型号（0.3.35）。
 * 靠响应 ID 对应，是同一次请求才对得上；没对上返回 null，再去试 CC Switch 的代理记录。
 */
/**
 * 一轮还没在会话文件里写完时，转发记录里已经有每一次交给了谁。
 * 这些先补进查询，额度详情和时间线不用等到整轮结束。轮次写完并扫进流水之后，同一条转发的 id 已经在 routeEventId 里，这里就不再补。
 */
function pendingGrokPool(seen: Set<string>, query: RequestQuery): RequestRecord[] {
  if (query.source !== "all" && query.source !== SOURCE_NAMES["grok-build"]) return [];
  const from = query.since ?? new Date(`${query.from}T00:00:00`).getTime();
  const to = query.until ?? new Date(`${query.to}T23:59:59.999`).getTime();
  if (!(to >= from)) return [];
  // routeEvents 只读时间范围两头的月份；查询往往横跨很多月，改按目录里真实有的月份逐个查
  const fromName = `${new Date(from).getFullYear()}-${String(new Date(from).getMonth() + 1).padStart(2, "0")}.jsonl`;
  const toName = `${new Date(to).getFullYear()}-${String(new Date(to).getMonth() + 1).padStart(2, "0")}.jsonl`;
  let names: string[] = [];
  try { names = fs.readdirSync(routeLogDir()).filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name) && name >= fromName && name <= toName); } catch { return []; }
  const out: RequestRecord[] = [];
  for (const name of names) {
    const [year, month] = name.slice(0, 7).split("-").map(Number);
    const start = new Date(year, month - 1, 1).getTime();
    const end = new Date(year, month, 1).getTime() - 1;
    for (const event of routeEvents("grok", Math.max(from, start), Math.min(to, end))) {
      if (!event.account || seen.has(event.id) || !/^grok/i.test(event.model)) continue;
      out.push({
        id: `grok-pool:${event.id}`,
        at: event.at,
        kind: "grok-build",
        file: "grok-pool/forward/updates.jsonl",
        model: event.model,
        ...(event.effort ? { effort: event.effort, effortSource: "route-log" } : {}),
        input: event.input,
        output: event.output,
        cacheRead: event.cacheRead,
        cacheWrite: 0,
        reasoning: 0,
        costUsd: 0,
        calls: 1,
        routedAccount: event.account,
        routedAccountBasis: "route-window",
        routeEventId: event.id,
      });
    }
  }
  return out;
}

function withRoute(record: RequestRecord): RequestRecord | null {
  if (record.kind === "cc-switch" || record.kind === "antigravity" || !record.responseId) return null;
  const hit = routeReturned(record.responseId, record.at);
  return hit ? { ...record, ...(hit.returned ? { proxy: { ...(hit.requested ? { requested: hit.requested } : {}), returned: hit.returned, ...(hit.declared ? { declared: hit.declared } : {}), via: "tokenpulse" as const } } : {}), ...(hit.timing ? { timing: hit.timing } : {}) } : null;
}

export function queryRequests(query: RequestQuery): RequestPage {
  const fromMonth = query.from.slice(0, 7);
  const toMonth = query.to.slice(0, 7);
  const names = monthFiles();
  const official = attribution();
  const skipCc = Boolean(query.capacityOnly || query.source === "Antigravity");
  const cc = ccSwitchRecords(official.covered, skipCc);
  const accountCtx = accountContext(Boolean(query.capacityOnly || query.skipSessionMeta));
  const byAccount = new Map<string, RequestPage["accounts"][number]>();
  const groups = new Map<string, NonNullable<RequestPage["aggregate"]>["rows"][number]>();
  const hours = new Map<number, HourAggregate>();
  const aggregateRow = (row: RequestRow, day: string, at: number) => {
    const groupKey = `${day}\u0000${row.source}\u0000${row.model}`;
    const group = groups.get(groupKey) ?? { day, source: row.source, model: row.model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, tokens: 0, costUsd: 0, officialCostUsd: 0, apiCostUsd: 0, requests: 0, priced: true };
    group.input += row.input;
    group.output += row.output;
    group.cacheRead += row.cacheRead;
    group.cacheWrite += row.cacheWrite;
    group.reasoning += row.reasoning;
    group.tokens += row.tokens;
    group.costUsd += row.costUsd;
    if (row.official === true) group.officialCostUsd += row.costUsd;
    else if (row.official === false || row.source === "DeepSeek Harness" || row.source === "pi" || row.key.startsWith("cc-switch\u0000")) group.apiCostUsd += row.costUsd;
    // 和统计页一个口径：请求数算模型调用次数（Grok 一轮会调好几次）
    group.requests += row.calls;
    group.priced &&= row.priced;
    groups.set(groupKey, group);
    const hourAt = Math.floor(row.at / 3_600_000) * 3_600_000;
    const hour = hours.get(hourAt) ?? { hour: hourAt, tokens: 0, costUsd: 0, requests: 0, sources: {} };
    hour.tokens += row.tokens;
    hour.costUsd += row.costUsd;
    hour.requests += row.calls;
    const bySource = (hour.sources[row.source] ??= { tokens: 0, costUsd: 0, requests: 0 });
    bySource.tokens += row.tokens;
    bySource.costUsd += row.costUsd;
    bySource.requests += row.calls;
    hours.set(hourAt, hour);
  };
  const projects = new Map<string, Omit<ProjectAggregate, "quota"> & { sessionSet: Set<string>; agentMap: Map<string, { source: string; sessionSet: Set<string>; tokens: number; requests: number }>; comboMap: Map<string, ProjectCombo> }>();
  const sessions = new Map<string, Omit<SessionAggregate, "quota" | "models"> & { modelTokens: Map<string, number> }>();
  const officialParts = new Map<string, OfficialPart[]>();
  const sessionOfficialParts = new Map<string, OfficialPart[]>();
  const accountRows = new Map<string, RequestRow[]>();
  const sessionRow = (row: RequestRow) => {
    const key = `${row.source}\u0000${row.session}`;
    let sess = sessions.get(key);
    if (!sess) {
      sess = {
        key,
        source: row.source,
        session: row.session,
        ...(row.sessionKey ? { sessionKey: row.sessionKey } : {}),
        ...(row.sessionTitle ? { title: row.sessionTitle } : {}),
        ...(row.cwd ? { cwd: row.cwd } : {}),
        ...(row.isSubagent ? { isSubagent: true } : {}),
        ...(row.parentKey ? { parentKey: row.parentKey } : {}),
        ...(row.agentName ? { agentName: row.agentName } : {}),
        ...(row.subagentKind ? { subagentKind: row.subagentKind } : {}),
        ...(row.swarmTitle ? { swarmTitle: row.swarmTitle } : {}),
        tokens: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        costUsd: 0,
        priced: true,
        requests: 0,
        records: 0,
        peakInput: 0,
        compactions: 0,
        maxAutoStep: 1,
        firstAt: row.at,
        lastAt: row.at,
        modelTokens: new Map<string, number>(),
      };
      sessions.set(key, sess);
    }
    if (!sess.sessionKey && row.sessionKey) sess.sessionKey = row.sessionKey;
    if (!sess.title && row.sessionTitle) sess.title = row.sessionTitle;
    if (!sess.cwd && row.cwd) sess.cwd = row.cwd;
    if (!sess.isSubagent && row.isSubagent) sess.isSubagent = true;
    if (!sess.parentKey && row.parentKey) sess.parentKey = row.parentKey;
    if (!sess.agentName && row.agentName) sess.agentName = row.agentName;
    if (!sess.subagentKind && row.subagentKind) sess.subagentKind = row.subagentKind;
    if (!sess.swarmTitle && row.swarmTitle) sess.swarmTitle = row.swarmTitle;
    sess.tokens += row.tokens;
    sess.input += row.input;
    sess.output += row.output;
    sess.cacheRead += row.cacheRead;
    sess.cacheWrite += row.cacheWrite;
    sess.reasoning += row.reasoning;
    sess.costUsd += row.costUsd;
    sess.priced &&= row.priced;
    sess.requests += row.calls;
    sess.records += 1;
    if (row.input > sess.peakInput) {
      sess.peakInput = row.input;
      if (row.contextLimit) sess.contextLimit = row.contextLimit;
    } else if (!sess.contextLimit && row.contextLimit) {
      sess.contextLimit = row.contextLimit;
    }
    if (row.compaction) sess.compactions += 1;
    const step = row.autoStep ?? row.calls ?? 1;
    if (step > sess.maxAutoStep) sess.maxAutoStep = step;
    sess.firstAt = Math.min(sess.firstAt, row.at);
    sess.lastAt = Math.max(sess.lastAt, row.at);
    if (row.model && row.model !== "未知模型") sess.modelTokens.set(row.model, (sess.modelTokens.get(row.model) ?? 0) + row.tokens);
    if (row.official === true && row.account) {
      const list = sessionOfficialParts.get(key) ?? [];
      list.push({ account: row.account.id, at: row.at, tokens: row.tokens, costUsd: row.costUsd });
      sessionOfficialParts.set(key, list);
    }
  };
  const projectRow = (row: RequestRow) => {
    const key = projectKey(row.cwd);
    let project = projects.get(key);
    if (!project) {
      project = { key, cwd: (row.cwd || "").trim().replace(/[\\/]+$/, "") || "", tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, priced: true, requests: 0, records: 0, sessions: 0, firstAt: row.at, lastAt: row.at, agents: [], combos: [], compaction: { count: 0, tokens: 0 }, sessionSet: new Set(), agentMap: new Map(), comboMap: new Map() };
      projects.set(key, project);
    }
    project.tokens += row.tokens;
    project.input += row.input;
    project.output += row.output;
    project.cacheRead += row.cacheRead;
    project.cacheWrite += row.cacheWrite;
    project.reasoning += row.reasoning;
    project.costUsd += row.costUsd;
    project.priced &&= row.priced;
    project.requests += row.calls;
    project.records += 1;
    project.firstAt = Math.min(project.firstAt, row.at);
    project.lastAt = Math.max(project.lastAt, row.at);
    const session = `${row.source}\u0000${row.session}`;
    project.sessionSet.add(session);
    const agent = project.agentMap.get(row.source) ?? { source: row.source, sessionSet: new Set<string>(), tokens: 0, requests: 0 };
    agent.sessionSet.add(session);
    agent.tokens += row.tokens;
    agent.requests += row.calls;
    project.agentMap.set(row.source, agent);
    const effort = row.effort || "unknown";
    const comboKey = `${row.model}\u0000${effort}\u0000${row.source}`;
    const combo = project.comboMap.get(comboKey) ?? { model: row.model, effort, source: row.source, tokens: 0, input: 0, output: 0, cacheRead: 0, requests: 0, records: 0, costUsd: 0, priced: true };
    combo.tokens += row.tokens;
    combo.input += row.input;
    combo.output += row.output;
    combo.cacheRead += row.cacheRead;
    combo.requests += row.calls;
    combo.records += 1;
    combo.costUsd += row.costUsd;
    combo.priced &&= row.priced;
    project.comboMap.set(comboKey, combo);
    if (row.compaction) {
      project.compaction.count += 1;
      project.compaction.tokens += row.tokens;
    }
    if (row.official === true && row.account) {
      const list = officialParts.get(key) ?? [];
      list.push({ account: row.account.id, at: row.at, tokens: row.tokens, costUsd: row.costUsd });
      officialParts.set(key, list);
    }
  };
  const facets = { models: new Set<string>(), projects: new Set<string>() };
  const q = query.search.trim().toLowerCase();
  const seen = new Set<string>();
  const counts: RequestPage["counts"] = { all: 0, match: 0, mismatch: 0, suspect: 0, unverified: 0 };
  let latestFlagAt = 0;
  let tokens = 0;
  let costUsd = 0;
  const matched: RequestRow[] = [];
  const cacheRows: RequestRow[] = [];
  let firstAt: number | undefined;
  if (!query.capacityOnly) {
    for (const name of names) {
      firstAt = readFirstAt(name);
      if (firstAt !== undefined) break;
    }
  }
  const LARGE_INPUT_MIN = 4096;
  const quotaHintPct = (row: RequestRow): number => {
    const hints = query.quotaWindows;
    if (!hints?.length) return row.quotaPct ?? -1;
    let best = -1;
    for (const w of hints) {
      if (row.at < w.startAt || row.at >= w.endAt) continue;
      if (row.source === "Antigravity") {
        if (!w.account.startsWith("antigravity")) continue;
        if (row.account?.id && w.account !== "antigravity" && w.account !== row.account.id) continue;
      } else {
        if (!row.account || w.account !== row.account.id) continue;
      }
      if (w.models?.length) {
        const lower = row.model.toLowerCase();
        if (!w.models.some((m) => lower.includes(m.toLowerCase().replace(/\s+/g, "-")) || lower.includes(m.toLowerCase()))) continue;
      }
      if (w.fiveTokens && w.fiveTokens > 0) best = Math.max(best, (row.tokens / w.fiveTokens) * 100);
      if (w.weekTokens && w.weekTokens > 0) best = Math.max(best, (row.tokens / w.weekTokens) * 100);
    }
    return best;
  };
  const latencyScore = (row: RequestRow): number => {
    const t = row.timing;
    const ms = Math.max(t?.ms ?? -1, t?.firstTokenMs ?? -1, t?.firstByteMs ?? -1, row.estimate?.ms ?? -1);
    return ms > 0 ? ms : -1;
  };
  const cmp = (a: RequestRow, b: RequestRow) => {
    if (query.sort === "tokens") return b.tokens - a.tokens || b.at - a.at;
    if (query.sort === "cost") return b.costUsd - a.costUsd || b.at - a.at;
    if (query.sort === "quota") {
      const qa = a.quotaPct ?? -1, qb = b.quotaPct ?? -1;
      if ((qa > 0) !== (qb > 0)) return qb > 0 ? 1 : -1;
      if (qa !== qb) return qb - qa;
      return b.tokens - a.tokens || b.at - a.at;
    }
    if (query.sort === "cache_low") {
      const ha = a.input > 0 ? Math.min(1, Math.max(0, a.cacheRead / a.input)) : 1;
      const hb = b.input > 0 ? Math.min(1, Math.max(0, b.cacheRead / b.input)) : 1;
      const qa = Math.round(ha * 10_000);
      const qb = Math.round(hb * 10_000);
      return (qa - qb) || b.input - a.input || b.at - a.at;
    }
    if (query.sort === "latency") {
      const la = latencyScore(a), lb = latencyScore(b);
      if ((la >= 0) !== (lb >= 0)) return lb >= 0 ? 1 : -1;
      if (la !== lb) return lb - la;
      const fa = a.timing?.firstTokenMs ?? a.timing?.firstByteMs ?? -1;
      const fb = b.timing?.firstTokenMs ?? b.timing?.firstByteMs ?? -1;
      return fb - fa || b.at - a.at;
    }
    return b.at - a.at;
  };
  const pageSize = Math.max(1, query.pageSize || 20);
  const needStandaloneQuota = query.sort === "quota" && !query.quotaWindows?.length;
  const needAccountRows = Boolean(query.projects || query.sessions || needStandaloneQuota);
  const keepLimit = query.all || query.cache || needStandaloneQuota ? Infinity : Math.max(64, (Math.max(0, query.page || 0) + 1) * pageSize);
  let totalMatched = 0;
  const hint = query.source === "Antigravity" ? '"antigravity"' : undefined;
  // 按天/时间窗做保守预过滤（留 1 天缓冲防止时区/重放边界误杀），避免 7 天小查询把整月几十 MB 全塞进 dedup Map
  const DAY_PAD_MS = 86_400_000;
  const fromBoundMs = Date.parse(`${query.from}T00:00:00`);
  const toBoundMs = Date.parse(`${query.to}T23:59:59.999`);
  const preMinAt = Math.max(
    query.since != null ? query.since - DAY_PAD_MS : -Infinity,
    Number.isFinite(fromBoundMs) ? fromBoundMs - DAY_PAD_MS : -Infinity,
  );
  const preMaxAt = Math.min(
    query.until != null ? query.until + DAY_PAD_MS : Infinity,
    Number.isFinite(toBoundMs) ? toBoundMs + DAY_PAD_MS : Infinity,
  );

  const inMonths = function* () {
    // 倒序遍历月份：命中增量月缓存时直接按来源/容量分桶迭代，避免每次查询从头全量解析几十 MB JSONL
    for (let i = names.length - 1; i >= 0; i--) {
      const name = names[i];
      const month = name.slice(0, 7);
      if (month < fromMonth || month > toMonth) continue;
      const entry = getMonthEntry(name);
      if (!entry) continue;
      const list = query.source !== "all"
        ? (entry.bySource.get(query.source) ?? [])
        : query.capacityOnly
          ? entry.capacityRecords
          : entry.records;
      for (const raw of list) {
        if (query.capacityOnly && !CAPACITY_KINDS.has(raw.kind)) continue;
        if (raw.at < preMinAt || raw.at > preMaxAt) continue;
        yield raw;
      }
    }
    yield* cc.own;
  };
  const seenRouteEvents = new Set<string>();
  const take = (raw: RequestRecord) => {
      if (raw.routeEventId) seenRouteEvents.add(raw.routeEventId);
      if (query.capacityOnly && raw.kind !== "claude-code" && raw.kind !== "codex" && raw.kind !== "grok-build" && raw.kind !== "pi") return;
      if (query.source !== "all" && sourceOf(raw) !== query.source) return;
      if (query.rawFilter && !query.rawFilter(raw)) return;
      if (query.since != null && raw.at < query.since) return;
      if (query.until != null && raw.at > query.until) return;
      const day = dayOf(raw.at);
      if (day < query.from || day > query.to) return;
      const key = keyOf(raw);
      if (seen.has(key)) return; // 还没整理的重复行
      seen.add(key);
      if (query.capacityOnly) {
        const row = toCapacityRow(raw, official.get(raw.file), accountCtx);
        if (row) {
          totalMatched += 1;
          matched.push(row);
        }
        return;
      }
      const record = raw.kind === "cc-switch" ? raw : withRoute(raw) ?? cc.matchProxy(raw);
      const row = toRow(record, official.get(record.file), accountCtx);
      facets.models.add(row.model);
      facets.projects.add(row.cwd || "");
      // 分摊周额度涨幅的分母：同一账号同期的全部官方请求，不受下面的模型 / 项目 / 搜索筛选影响
      if (needAccountRows && row.official === true && row.account) {
        const list = accountRows.get(row.account.id) ?? [];
        list.push(row);
        accountRows.set(row.account.id, list);
      }
      if (query.aggregate && !query.filteredAggregate) aggregateRow(row, day, raw.at);
      if (query.session) {
        const dshNorm = row.source === "DeepSeek Harness" ? query.session.replace(/^(?:deepseek:)?session-/, "") : "";
        if (row.session !== query.session && row.sessionKey !== query.session && (!dshNorm || row.session !== dshNorm)) return;
      }
      if (query.models?.length && !query.models.includes(row.model)) return;
      if (query.project && (query.project === "__missing__" ? Boolean(row.cwd) : projectKey(row.cwd) !== projectKey(query.project))) return;
      if (query.channel === "official" && row.official !== true) return;
      if (query.channel === "api" && row.official !== false) return;
      if (query.channel === "unknown" && row.official !== undefined) return;
      if (q) {
        const haystack = [row.model, row.effort, row.requested, row.returned, row.source, row.provider, row.cwd, row.session, row.sessionTitle, row.agentName, row.swarmTitle, row.responseId, row.requestId, row.statusLabel, row.channel, row.account?.label]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return;
      }
      const accountId = row.account?.id ?? "none";
      const bucket = byAccount.get(accountId) ?? { id: accountId, label: row.account?.label ?? "", source: row.source, requests: 0, tokens: 0, costUsd: 0, lastAt: 0, inferred: 0 };
      // 同一个三家官方账号既在原 CLI 又在 pi 里出现时，下拉框来源标签优先显示原官方 CLI 名称
      if (bucket.source === "pi" && KIND_OF_SOURCE[row.source]) bucket.source = row.source;
      bucket.requests += 1;
      bucket.tokens += row.tokens;
      bucket.costUsd += row.costUsd;
      bucket.lastAt = Math.max(bucket.lastAt, row.at);
      if (row.account?.basis === "inferred") bucket.inferred += 1;
      byAccount.set(accountId, bucket);
      if (query.account && accountId !== query.account) return;
      counts.all += 1;
      counts[row.status] += 1;
      if ((row.status === "mismatch" || row.status === "suspect") && row.at > latestFlagAt) latestFlagAt = row.at;
      tokens += row.tokens;
      costUsd += row.costUsd;
      if (query.status !== "all" && row.status !== query.status) return;
      if (query.aggregate && query.filteredAggregate) aggregateRow(row, day, raw.at);
      if (query.projects) projectRow(row);
      if (query.sessions) sessionRow(row);
      if (query.cache) cacheRows.push(row);
      if (query.sort === "cache_low" && row.input < LARGE_INPUT_MIN) return;
      if (query.sort === "quota" && query.quotaWindows?.length) {
        const qp = quotaHintPct(row);
        if (qp > 0) row.quotaPct = qp;
      }
      totalMatched += 1;
      matched.push(row);
      if (matched.length >= keepLimit * 2) {
        matched.sort(cmp);
        matched.length = keepLimit;
      }
  };
  for (const raw of inMonths()) take(raw);
  for (const raw of pendingGrokPool(seenRouteEvents, query)) take(raw);

  if (needStandaloneQuota && matched.length) {
    const nowMs = Date.now();
    const history = readQuotaHistory();
    const capIntervals = new Map<string, { from: number; to: number; capTokens: number }[]>();
    for (const [account, rows] of accountRows) {
      const kind = account.split(":")[0];
      const samples = (history.accounts[kind] ?? []).filter((s) => s.account === account).sort((a, b) => a.at - b.at);
      if (!samples.length) continue;
      const sorted = rows.slice().sort((a, b) => a.at - b.at);
      const upper = (at: number) => { let low = 0, high = sorted.length; while (low < high) { const mid = (low + high) >>> 1; if (sorted[mid].at <= at) low = mid + 1; else high = mid; } return low; };
      const list: { from: number; to: number; capTokens: number }[] = [];
      for (const win of ["five", "week"] as const) {
        const segs = windowSegments(samples, win, kind === "chatgpt" ? "moves" : "keeps");
        for (const iv of quotaAttribution(segs, sorted, nowMs)) {
          if (iv.kind !== "local_present" || !(iv.points > 0)) continue;
          const inside = sorted.slice(upper(iv.from), upper(iv.to));
          const tok = inside.reduce((n, r) => n + r.tokens, 0);
          if (tok > 0) list.push({ from: iv.from, to: iv.to, capTokens: tok / (iv.points / 100) });
        }
      }
      if (list.length) capIntervals.set(account, list);
    }
    for (const row of matched) {
      if (row.official !== true || !row.account) continue;
      const list = capIntervals.get(row.account.id);
      if (!list) continue;
      let best = -1;
      for (const iv of list) {
        if (row.at > iv.from && row.at <= iv.to && iv.capTokens > 0) best = Math.max(best, (row.tokens / iv.capTokens) * 100);
      }
      if (best > 0) row.quotaPct = best;
    }
  }

  matched.sort(cmp);
  if (matched.length > keepLimit) matched.length = keepLimit;
  const nowForQuota = Date.now();
  const projectQuotas = query.projects ? projectQuota(officialParts, accountRows, nowForQuota) : null;
  const sessionQuotas = query.sessions ? projectQuota(sessionOfficialParts, accountRows, nowForQuota) : null;
  const cache = query.cache ? analyzeCache(cacheRows) : undefined;
  const pages = Math.max(1, Math.ceil(totalMatched / pageSize));
  const page = Math.min(Math.max(0, query.page || 0), pages - 1);
  return {
    facets: { models: [...facets.models].sort(), projects: [...facets.projects].sort() },
    total: totalMatched,
    page,
    pages,
    rows: query.all ? matched : matched.slice(page * pageSize, (page + 1) * pageSize),
    counts,
    latestFlagAt,
    tokens,
    costUsd,
    firstAt,
    accounts: [...byAccount.values()].sort((a, b) => b.requests - a.requests),
    ...(query.aggregate ? { aggregate: { rows: [...groups.values()], hours: [...hours.values()].sort((a, b) => a.hour - b.hour) } } : {}),
    ...(cache ? { cache } : {}),
    ...(query.projects
      ? {
          projects: [...projects.values()]
            .map(({ sessionSet, agentMap, comboMap, ...project }) => ({
              ...project,
              sessions: sessionSet.size,
              agents: [...agentMap.values()].map(({ sessionSet: set, ...agent }) => ({ ...agent, sessions: set.size })).sort((a, b) => b.tokens - a.tokens),
              combos: [...comboMap.values()].sort((a, b) => b.tokens - a.tokens),
              quota: projectQuotas?.get(project.key) ?? { week: 0, officialTokens: 0, attributedTokens: 0 },
            }))
            .sort((a, b) => b.tokens - a.tokens || b.lastAt - a.lastAt),
        }
      : {}),
    ...(query.sessions
      ? {
          sessions: [...sessions.values()]
            .map(({ modelTokens, ...sess }) => ({
              ...sess,
              models: [...modelTokens.entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m).slice(0, 8),
              quota: sessionQuotas?.get(sess.key) ?? { week: 0, officialTokens: 0, attributedTokens: 0 },
            }))
            .sort((a, b) => b.tokens - a.tokens || b.lastAt - a.lastAt),
        }
      : {}),
  };
}

/**
 * 这一轮新扫到的请求里，最近一段时间内「型号不一致 / 响应存疑」的，给系统通知用。
 * 只看最近的：第一次运行会把历史请求整批补进来，不能对着几个月前的事弹一串通知。
 */
export function recentAlerts(records: RequestRecord[], now = Date.now(), windowMs = 15 * 60_000): RequestRow[] {
  const fresh = records.filter((record) => record.at >= now - windowMs && record.at <= now + 60_000);
  if (!fresh.length) return [];
  const official = attribution();
  const accounts = accountContext();
  return fresh.map((record) => toRow(withRoute(record) ?? record, official.get(record.file), accounts)).filter((row) => row.status === "mismatch" || row.status === "suspect");
}
