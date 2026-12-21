import type { ModelStudies, ModelStudyQuery } from "../core/model-study";
import type { DeepSeekQuery } from "../core/deepseek-insight";
import type { PoolQuery } from "../core/pool-insight";
import path from "path";
import { Worker } from "worker_threads";
import type { Snapshot } from "../core/report";
import type { RequestPage, RequestQuery, RequestRow } from "../core/request-log";
import type { SessionDetail, SessionSummary } from "../core/sessions";
import type { SearchResult } from "../core/session-search";

/**
 * 扫描与查询隔离执行器：
 *
 * 在 Electron 运行时使用单个短空闲复用的 `utilityProcess`（独立 OS 进程）：
 * - 连续切专区/刷新复用同一进程及其增量月缓存，免去每 3 秒冷启动进程与清零缓存的卡顿；
 * - 默认空闲 90 秒无在途任务自动退出，或由主进程在隐藏到托盘 / 内存修剪时主动调用 releaseScanWorker() 提前回收，
 *   由操作系统 100% 回收全部内存，绝不在主进程残留 V8/原生堆碎片。
 * - 非 Electron 环境（如 Node 单测）回退到一次性 `worker_threads.Worker`。
 */
const DEFAULT_UTILITY_IDLE_MS = 90_000;
function utilityIdleMs(): number {
  const raw = Number(process.env.TOKENPULSE_SCAN_WORKER_IDLE_MS);
  return Number.isFinite(raw) && raw >= 500 ? raw : DEFAULT_UTILITY_IDLE_MS;
}
type PendingTask = { resolve: (value: unknown) => void; reject: (error: Error) => void };
type UtilitySlot = { child: Electron.UtilityProcess; pending: Map<number, PendingTask> };
let utilitySlot: UtilitySlot | null = null;
let utilityEnvSig = "";
let utilityNextId = 1;
let utilityIdleTimer: ReturnType<typeof setTimeout> | null = null;
let utilityQuitHooked = false;
let releaseWhenIdle = false;

function envSignature() {
  return [
    process.env.TOKENPULSE_DATA_DIR || "",
    process.env.HOME || "",
    process.env.USERPROFILE || "",
    process.env.AGENT_SWITCH_HOME || "",
    process.env.TOKENPULSE_ANTIGRAVITY_DIR || "",
    process.env.TOKENPULSE_DSH_HOME || "",
    process.env.PI_CODING_AGENT_DIR || "",
    process.env.PI_CODING_AGENT_SESSION_DIR || "",
    process.env.TZ || "",
  ].join("\u0000");
}

function clearUtilityIdleTimer() {
  if (utilityIdleTimer) {
    clearTimeout(utilityIdleTimer);
    utilityIdleTimer = null;
  }
}

function shutdownUtilityProcess() {
  clearUtilityIdleTimer();
  releaseWhenIdle = false;
  const slot = utilitySlot;
  utilitySlot = null;
  utilityEnvSig = "";
  if (!slot) return;
  try { slot.child.postMessage({ shutdown: true }); } catch { /* ignore */ }
  try { slot.child.kill(); } catch { /* ignore */ }
}

/** 窗口隐藏到托盘或空闲修剪时提前退出空闲扫描进程，100% 归还 OS 内存；若有在途任务则等其完成后立刻退出。 */
export function releaseScanWorker() {
  if (!utilitySlot) return;
  if (utilitySlot.pending.size === 0) {
    shutdownUtilityProcess();
  } else {
    releaseWhenIdle = true;
  }
}

function scheduleUtilityIdleShutdown() {
  clearUtilityIdleTimer();
  if (!utilitySlot || utilitySlot.pending.size > 0) return;
  if (releaseWhenIdle) {
    shutdownUtilityProcess();
    return;
  }
  utilityIdleTimer = setTimeout(() => {
    utilityIdleTimer = null;
    if (utilitySlot && utilitySlot.pending.size === 0) shutdownUtilityProcess();
  }, utilityIdleMs());
  utilityIdleTimer.unref?.();
}

function runInUtilityProcess<T>(workerPath: string, workerData: Record<string, unknown>): Promise<T> | null {
  if (!process.versions.electron || process.env.TOKENPULSE_USE_WORKER_THREADS === "1") return null;
  let electronMod: typeof import("electron") | null = null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    electronMod = require("electron") as typeof import("electron");
  } catch {
    return null;
  }
  if (!electronMod?.app?.isReady?.() || !electronMod.utilityProcess?.fork) return null;
  if (!utilityQuitHooked) {
    utilityQuitHooked = true;
    electronMod.app.once("before-quit", shutdownUtilityProcess);
  }

  const sig = envSignature();
  if (utilitySlot && utilityEnvSig !== sig && utilitySlot.pending.size === 0) {
    shutdownUtilityProcess();
  }
  clearUtilityIdleTimer();
  releaseWhenIdle = false;

  if (!utilitySlot) {
    const child = electronMod.utilityProcess.fork(workerPath, [], {
      env: { ...process.env },
      serviceName: "TokenPulse Scan Worker",
    });
    const slot: UtilitySlot = { child, pending: new Map<number, PendingTask>() };
    utilitySlot = slot;
    utilityEnvSig = sig;
    child.on("message", (msg: unknown) => {
      const packet = msg as { id?: number; ok?: boolean; result?: unknown; error?: string } | null;
      if (!packet || typeof packet !== "object" || typeof packet.id !== "number") return;
      const task = slot.pending.get(packet.id);
      if (!task) return;
      slot.pending.delete(packet.id);
      if (packet.ok) task.resolve(packet.result);
      else task.reject(new Error(packet.error || "统计进程执行失败"));
      if (utilitySlot === slot && slot.pending.size === 0) scheduleUtilityIdleShutdown();
    });
    child.once("exit", (code) => {
      if (utilitySlot === slot) {
        clearUtilityIdleTimer();
        utilitySlot = null;
        utilityEnvSig = "";
      }
      if (slot.pending.size > 0) {
        const err = new Error(`统计进程提前退出 (${code})`);
        for (const task of slot.pending.values()) task.reject(err);
        slot.pending.clear();
      }
    });
  }

  const activeSlot = utilitySlot!;
  return new Promise<T>((resolve, reject) => {
    const id = utilityNextId++;
    activeSlot.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
    try {
      activeSlot.child.postMessage({ id, data: workerData });
    } catch (error) {
      activeSlot.pending.delete(id);
      if (utilitySlot === activeSlot) shutdownUtilityProcess();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function runWorker<T>(workerData: Record<string, unknown>): Promise<T> {
  const workerPath = path.join(__dirname, "..", "core", "report-worker.js");
  const isolated = runInUtilityProcess<T>(workerPath, workerData);
  if (isolated) return isolated;

  return new Promise((resolve, reject) => {
    const worker = new Worker(workerPath, { workerData });
    let settled = false;

    const cleanup = () => {
      if (!settled) settled = true;
      worker.terminate().catch(() => {});
    };

    worker.once("message", (result: T) => {
      cleanup();
      resolve(result);
    });
    worker.once("error", (err) => {
      cleanup();
      reject(err);
    });
    worker.once("exit", (code) => {
      const wasSettled = settled;
      cleanup();
      if (!wasSettled) reject(new Error(`统计线程提前退出 (${code})`));
    });
  });
}

/** ccSwitch：不管 10 分钟的间隔，立刻重读一次 CC Switch 的库（设置里点了「立即同步」）。 */
export function loadSnapshot(scan: boolean, ccSwitch = false): Promise<Snapshot> {
  return runWorker<Snapshot>({ scan, ccSwitch });
}

/** 请求流水查询。流水按月分文件，读几个月的量在主线程上会卡界面。 */
export function loadRequests(query: RequestQuery): Promise<RequestPage> {
  return runWorker<RequestPage>({ query });
}

/** 会话列表和详情也放到 worker，读取几十个 Agent 会话文件时不阻塞窗口。 */
export function loadSessions(): Promise<SessionSummary[]> {
  return runWorker<SessionSummary[]>({ sessions: "list" });
}

export function loadSessionDetail(kind: string, id: string): Promise<SessionDetail | null> {
  return runWorker<SessionDetail | null>({ sessions: "detail", kind, id });
}

/** 会话全文搜索（0.3.55）：第一次要把所有会话抽成文字，可能要几秒。 */
export function searchSessionText(query: string, kind: string): Promise<SearchResult> {
  return runWorker<SearchResult>({ sessions: "search", query, kind });
}

/** DeepSeek 账号页的分析：读余额历史和 DeepSeek Harness 的流水，同样放在 worker 里。 */
export function loadDeepSeek<T = unknown>(query: DeepSeekQuery): Promise<T> {
  return runWorker<T>({ deepseek: query });
}

/** 额度详情的号池页（0.3.44）：读转发记录和额度采样，放在 worker 里。 */
export function loadPool<T = unknown>(query: PoolQuery): Promise<T> {
  return runWorker<T>({ pool: query });
}

/** 模型容量校准和周期时间轴在 worker 计算，不占用窗口事件循环。 */
export function loadModelStudy(query: ModelStudyQuery): Promise<ModelStudies> {
  return runWorker<ModelStudies>({ modelStudy: query });
}

/** Antigravity 额度分析所需的最近请求流水放到扫描 worker 读取，避免在 Electron 主线程同步扫几十 MB JSONL 造成整窗冻结。 */
export function loadAgyRecentRows(query: { from: string; to: string; since: number; until: number }): Promise<RequestRow[]> {
  return runWorker<RequestRow[]>({ agyRows: query });
}
