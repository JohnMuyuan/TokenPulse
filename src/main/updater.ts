import { app, net, type BrowserWindow } from "electron";
import fs from "fs";
import path from "path";
import { autoUpdater, type UpdateInfo } from "electron-updater";
import { errorText, log, logUrl } from "../core/app-log";
import { dataFile, readJson, writeJson } from "../core/paths";
import {
  compareSemver,
  fallbackReleaseNotes,
  fetchMergedReleaseNotes,
  normalizeVersion,
  RELEASES_API_URL,
  RELEASES_LATEST_URL,
  RELEASES_TAG_BASE,
  type RawGithubRelease,
  type ReleaseNoteEntry,
  type ReleasePageFetcher,
} from "../core/update-notes";

/**
 * 软件更新：GitHub Releases（package.json 的 build.publish）+ electron-updater + 跨版本更新日志合并。
 *
 * 两种更新方式：
 * 1. `prompt`（默认，弹窗提醒）：
 *    - 后台定时（启动 15 秒后首查，之后每 4 小时）检查新版本，不静默下载/强装；
 *    - 发现新版本后自动拉取从当前版本到最新版之间所有正式版的 GitHub Releases，合并成一份完整更新日志，
 *      仅在软件主窗口内弹出更新弹窗，提供「下载并更新」「稍后提醒」「本次更新不再提醒」三个选项；
 *    - 安装版点击「下载并更新」后在弹窗内实时显示下载进度，校验完成立即安装并重启；
 *    - 便携版 / 免安装版同样检查 GitHub Releases 并弹出合并日志弹窗，主按钮打开 GitHub 发布页下载。
 * 2. `auto`（后台静默更新，设置页可选）：
 *    - 发现新版本后后台静默下载；窗口收进托盘 / 最小化 20 秒后静默安装（NSIS /S）并自动重启。
 */

export type UpdateMode = "prompt" | "auto";
/** available：发现新版本，等待用户决定下载或前往 GitHub 获取。 */
export type UpdateStatus = "unsupported" | "idle" | "checking" | "available" | "downloading" | "downloaded" | "latest" | "error";
export type UpdateState = {
  status: UpdateStatus;
  currentVersion: string;
  /** 发现的新版本号。 */
  version?: string;
  /** 本机是否支持应用内自动下载并原地安装（NSIS 安装版为 true；便携版 / 免安装版为 false）。 */
  canInstall: boolean;
  /** 下载进度 0–100。 */
  progress?: number;
  /** 最后一次检查完成的时间。 */
  checkedAt?: number;
  error?: string;
  /** 不能应用内原地安装的原因（开发模式 / 便携版 / 免安装版）。 */
  reason?: string;
  /** 更新方式：prompt = 弹窗提醒（默认）；auto = 后台静默更新。 */
  updateMode: UpdateMode;
  /** 兼容字段：等同于 updateMode === "auto"。 */
  autoUpdate: boolean;
  /** 当前版本之后到目标版本之间的合并更新日志（按版本倒序）。 */
  releaseNotes?: ReleaseNoteEntry[];
  /** 是否正在后台拉取合并更新日志。 */
  notesLoading?: boolean;
  /** 跨越的正式版数量。 */
  skippedCount?: number;
  /** 超过拉取页数上限时标 true。 */
  notesTruncated?: boolean;
  /** 目标版本的 GitHub Release 链接。 */
  releaseUrl?: string;
  /** 用户点了「本次更新不再提醒」的版本号。 */
  dismissedVersion?: string;
  /** 用户主动点了「下载并更新」：下载校验完后立即安装并重启。 */
  installAfterDownload?: boolean;
};

const FIRST_CHECK_MS = 15_000;
const CHECK_EVERY_MS = 4 * 60 * 60_000;
/** 下载好之后，窗口收起多久再装：给「刚点了关闭又马上打开」留点余地。 */
const INSTALL_DELAY_MS = 20_000;
const RELAUNCH_FILE = "update-relaunch.json";
const MAX_RELEASE_PAGE_BYTES = 2 * 1024 * 1024;

// 版本号从 package.json 读：开发时从别的入口启动，app.getVersion() 拿到的是 Electron 自己的版本
// eslint-disable-next-line @typescript-eslint/no-require-imports
const packageVersion = (require("../../package.json") as { version: string }).version;
let state: UpdateState = { status: "idle", currentVersion: packageVersion, canInstall: true, updateMode: "prompt", autoUpdate: false };
let getWindow: () => BrowserWindow | null = () => null;
let onPersistDismiss: ((version: string) => void) | null = null;
let releaseFetcher: ReleasePageFetcher | null = null;
let installTimer: NodeJS.Timeout | null = null;
let firstCheckTimer: NodeJS.Timeout | null = null;
let repeatCheckTimer: NodeJS.Timeout | null = null;
let checking: Promise<UpdateState> | null = null;
let notesSeq = 0;
let initializedUpdaterListeners = false;

function publish(patch: Partial<UpdateState>) {
  state = { ...state, ...patch };
  // 退出途中窗口已销毁，下载 / 校验的事件还可能回来，send 会抛 "Object has been destroyed"
  const win = getWindow();
  if (win && !win.isDestroyed()) win.webContents.send("update-state", state);
  return state;
}

/** 为什么不能自动更新；能的话返回空。 */
export function unsupportedReason(env = process.env, execPath = process.execPath, packaged = app.isPackaged) {
  if (!packaged) return "开发模式不检查更新";
  if (env.PORTABLE_EXECUTABLE_FILE) return "便携版不支持自动更新，请到 GitHub 下载新版本";
  // NSIS 安装版在程序旁边放了卸载程序；免安装目录版（win-unpacked）没有，装上去会多出一份安装版。
  const dir = path.dirname(execPath);
  const installed = fs.existsSync(dir) && fs.readdirSync(dir).some((name) => /^Uninstall .*\.exe$/i.test(name));
  if (!installed) return "免安装版不支持自动更新，请到 GitHub 下载新版本";
  return "";
}

/** 默认通过 Electron net.fetch（自动走系统代理）按页拉取 GitHub Releases 列表，带 2 MiB 响应体上限与 15 秒超时。 */
async function defaultFetchReleasePage(page: number, perPage: number): Promise<RawGithubRelease[]> {
  const url = `${RELEASES_API_URL}?per_page=${perPage}&page=${page}`;
  const started = Date.now();
  const response = await net.fetch(url, {
    signal: AbortSignal.timeout(15_000),
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": `TokenPulse/${state.currentVersion}`,
      "Cache-Control": "no-cache",
    },
  });
  log[response.ok ? "info" : "warn"]("net", `GET ${logUrl(url)} → ${response.status}（更新日志，${Date.now() - started} ms）`);
  if (!response.ok) {
    throw new Error(`GitHub Releases HTTP ${response.status}`);
  }
  const cl = Number(response.headers.get("content-length") || 0);
  if (Number.isFinite(cl) && cl > MAX_RELEASE_PAGE_BYTES) throw new Error("更新日志响应过大");
  let body: string;
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_RELEASE_PAGE_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new Error("更新日志响应过大");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    body = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
  } else {
    body = await response.text();
    if (Buffer.byteLength(body, "utf8") > MAX_RELEASE_PAGE_BYTES) throw new Error("更新日志响应过大");
  }
  const parsed = JSON.parse(body);
  return Array.isArray(parsed) ? (parsed as RawGithubRelease[]) : [];
}

async function enrichReleaseNotes(targetVersion: string, fallbackRaw?: unknown) {
  const seq = ++notesSeq;
  const cleanTarget = normalizeVersion(targetVersion);
  const fetcher = releaseFetcher ?? defaultFetchReleasePage;
  try {
    const merged = await fetchMergedReleaseNotes({
      currentVersion: state.currentVersion,
      targetVersion: cleanTarget,
      fetchPage: fetcher,
    });
    if (seq !== notesSeq || normalizeVersion(state.version || "") !== cleanTarget) return;
    const entries = merged.entries.length
      ? merged.entries
      : fallbackReleaseNotes(fallbackRaw, cleanTarget, merged.releaseUrl);
    publish({
      releaseNotes: entries,
      skippedCount: entries.length,
      notesTruncated: merged.truncated,
      releaseUrl: merged.releaseUrl,
      notesLoading: false,
    });
  } catch (error) {
    if (seq !== notesSeq || normalizeVersion(state.version || "") !== cleanTarget) return;
    log.warn("update", `拉取合并更新日志失败（已保留基础提示）：${errorText(error)}`);
    const fallback = fallbackReleaseNotes(fallbackRaw, cleanTarget);
    publish({
      releaseNotes: fallback,
      skippedCount: fallback.length,
      notesTruncated: false,
      releaseUrl: `${RELEASES_TAG_BASE}v${cleanTarget}`,
      notesLoading: false,
    });
  }
}

/** 便携版 / 免安装版（不能原地 NSIS 升级）通过 GitHub Releases 检查最新版本并合并跨版本更新日志。 */
async function checkViaGitHubReleases(manual: boolean): Promise<UpdateState> {
  publish({ status: "checking", error: undefined });
  const checkedAt = Date.now();
  try {
    const fetcher = releaseFetcher ?? defaultFetchReleasePage;
    const merged = await fetchMergedReleaseNotes({
      currentVersion: state.currentVersion,
      fetchPage: fetcher,
    });
    if (!merged.latestVersion || compareSemver(merged.latestVersion, state.currentVersion) <= 0) {
      return publish({
        status: "latest",
        version: undefined,
        releaseNotes: undefined,
        skippedCount: 0,
        notesTruncated: false,
        notesLoading: false,
        checkedAt,
        error: undefined,
      });
    }
    log.info("update", `便携/免安装版发现新版本 ${merged.latestVersion}（合并 ${merged.entries.length} 个版本日志）`);
    return publish({
      status: "available",
      version: merged.latestVersion,
      releaseNotes: merged.entries,
      skippedCount: merged.entries.length,
      notesTruncated: merged.truncated,
      notesLoading: false,
      releaseUrl: merged.releaseUrl || RELEASES_LATEST_URL,
      checkedAt,
      error: undefined,
    });
  } catch (error) {
    log.warn("update", `便携/免安装版检查更新失败：${errorText(error)}`);
    if (!manual) {
      return publish({ status: state.version ? "available" : "idle", checkedAt });
    }
    return publish({ status: "error", error: friendlyError(error as Error), checkedAt });
  }
}

/** 上次是「在托盘里」被更新重启的：这次也别弹窗口。读过就删。 */
export function consumeRelaunchHidden(now = Date.now()) {
  const file = dataFile(RELAUNCH_FILE);
  const marker = readJson<{ hidden?: boolean; at?: number } | null>(file, null);
  if (!marker) return false;
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // 删不掉最多下次启动再被读一次；有 10 分钟的时效兜着
  }
  return Boolean(marker.hidden) && typeof marker.at === "number" && now - marker.at < 10 * 60_000;
}

function windowAway(win: BrowserWindow | null) {
  return !win || win.isDestroyed() || !win.isVisible() || win.isMinimized();
}

/** 静默安装并重启。窗口原本收着的，重启后也收着。 */
function installNow() {
  if (state.status !== "downloaded") return;
  const win = getWindow();
  try {
    writeJson(dataFile(RELAUNCH_FILE), { hidden: windowAway(win), at: Date.now() });
  } catch {
    // 写不进去最多就是重启后弹一下窗口
  }
  // isSilent：NSIS 不弹安装界面；isForceRunAfter：装完自动启动。before-quit 会把托盘程序的 quitting 置上。
  autoUpdater.quitAndInstall(true, true);
}

/** 下载好了：用户不在看窗口就装，否则等窗口收起来。 */
function scheduleInstall() {
  if (!state.autoUpdate || state.status !== "downloaded") return;
  if (installTimer) clearTimeout(installTimer);
  installTimer = null;
  if (windowAway(getWindow())) installTimer = setTimeout(() => (windowAway(getWindow()) ? installNow() : undefined), INSTALL_DELAY_MS);
}

/** force 只给测试用：跳过「只有安装版能更新」的判断，好在开发环境里把整条流程跑一遍（见 scripts/test-updater.cjs）。 */
export function initUpdater(options: {
  window: () => BrowserWindow | null;
  autoUpdate: boolean;
  updateMode?: UpdateMode;
  dismissedVersion?: string;
  force?: boolean;
  /** 仅给测试用：模拟便携版 / 免安装版（不能原地安装但走 GitHub Releases 弹窗提醒）。 */
  portable?: boolean;
  /** 仅给测试用：覆盖当前版本号。 */
  currentVersion?: string;
  /** 仅给测试用：注入自定义 GitHub Releases 拉取函数，不发真实外网请求。 */
  releaseFetcher?: ReleasePageFetcher | null;
  /** 持久化「本次更新不再提醒」版本号到 prefs.json。 */
  persistDismiss?: (version: string) => void;
}) {
  getWindow = options.window;
  onPersistDismiss = options.persistDismiss ?? null;
  releaseFetcher = options.releaseFetcher ?? null;
  if (firstCheckTimer) { clearTimeout(firstCheckTimer); firstCheckTimer = null; }
  if (repeatCheckTimer) { clearInterval(repeatCheckTimer); repeatCheckTimer = null; }
  cancelPendingInstall();
  checking = null;
  notesSeq += 1;

  const mode: UpdateMode = options.updateMode ?? (options.autoUpdate ? "auto" : "prompt");
  const curVer = options.currentVersion || packageVersion;
  const dismissed = typeof options.dismissedVersion === "string" ? normalizeVersion(options.dismissedVersion) : "";
  const reason = options.portable
    ? "便携版不支持自动更新，请到 GitHub 下载新版本"
    : options.force
      ? ""
      : unsupportedReason();
  const isDevOnly = !options.force && !options.portable && !app.isPackaged;
  const canInstall = !reason;

  state = {
    status: isDevOnly ? "unsupported" : "idle",
    currentVersion: curVer,
    canInstall,
    updateMode: canInstall ? mode : "prompt",
    autoUpdate: canInstall && mode === "auto",
    ...(reason ? { reason } : {}),
    ...(dismissed ? { dismissedVersion: dismissed } : {}),
  };

  if (isDevOnly) return;

  if (!canInstall) {
    // 便携版 / 免安装版：不启用 electron-updater 原地安装，但同样定期通过 GitHub Releases 检查更新并弹窗提示
    if (!options.force && !options.portable) {
      firstCheckTimer = setTimeout(() => void checkForUpdates(false), FIRST_CHECK_MS);
      firstCheckTimer.unref?.();
      repeatCheckTimer = setInterval(() => void checkForUpdates(false), CHECK_EVERY_MS);
      repeatCheckTimer.unref?.();
    }
    return;
  }

  autoUpdater.autoDownload = mode === "auto";
  autoUpdater.autoInstallOnAppQuit = mode === "auto";
  autoUpdater.allowPrerelease = false;
  autoUpdater.logger = null;

  if (!initializedUpdaterListeners) {
    initializedUpdaterListeners = true;
    autoUpdater.on("checking-for-update", () => { log.info("update", "检查更新"); publish({ status: "checking", error: undefined }); });
    autoUpdater.on("update-available", (info: UpdateInfo) => {
      log.info("update", `有新版本 ${info.version}`);
      const cleanVer = normalizeVersion(info.version);
      const releaseUrl = `${RELEASES_TAG_BASE}v${cleanVer}`;
      const immediateNotes = fallbackReleaseNotes(info.releaseNotes, cleanVer, releaseUrl);
      publish({
        status: state.autoUpdate ? "downloading" : "available",
        version: cleanVer,
        progress: 0,
        releaseUrl,
        releaseNotes: immediateNotes,
        skippedCount: immediateNotes.length,
        notesTruncated: false,
        notesLoading: true,
        checkedAt: Date.now(),
        error: undefined,
      });
      void enrichReleaseNotes(cleanVer, info.releaseNotes);
    });
    autoUpdater.on("update-not-available", () => {
      log.info("update", "已是最新版");
      publish({
        status: "latest",
        version: undefined,
        releaseNotes: undefined,
        skippedCount: 0,
        notesTruncated: false,
        notesLoading: false,
        installAfterDownload: false,
        checkedAt: Date.now(),
      });
    });
    autoUpdater.on("download-progress", (p) => publish({ status: "downloading", progress: Math.round(p.percent) }));
    autoUpdater.on("update-downloaded", (info: UpdateInfo) => {
      log.info("update", `新版本 ${info.version} 下载好了`);
      const shouldInstallNow = Boolean(state.installAfterDownload);
      publish({
        status: "downloaded",
        version: normalizeVersion(info.version),
        progress: 100,
        installAfterDownload: false,
        checkedAt: Date.now(),
      });
      if (shouldInstallNow) installNow();
      else scheduleInstall();
    });
    autoUpdater.on("error", (error: Error) => {
      log.warn("update", `更新出错：${errorText(error)}`);
      publish({ status: "error", error: friendlyError(error), installAfterDownload: false, checkedAt: Date.now() });
    });
  }

  if (options.force) return;
  firstCheckTimer = setTimeout(() => void checkForUpdates(false), FIRST_CHECK_MS);
  firstCheckTimer.unref?.();
  repeatCheckTimer = setInterval(() => void checkForUpdates(false), CHECK_EVERY_MS);
  repeatCheckTimer.unref?.();
}

/** 退出前取消待执行的静默安装定时器，避免在关机/退出途中撞上 quitAndInstall。 */
export function cancelPendingInstall() {
  if (installTimer) {
    clearTimeout(installTimer);
    installTimer = null;
  }
}

/** 窗口收起来 / 最小化时调：下载好了就趁这个时候装。 */
export function onWindowAway() {
  scheduleInstall();
}

export function updateState() {
  return state;
}

export function friendlyError(error: Error) {
  const text = String(error?.message || error);
  if (/latest\.yml|Cannot find .*\.yml|404/i.test(text)) return "发布页上还没有可用的更新信息";
  if (/ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|net::|network|socket|abort|timeout/i.test(text)) return "网络不通，稍后会自动重试";
  if (/rate limit|403/i.test(text)) return "GitHub 访问太频繁，稍后会自动重试";
  return "检查更新失败，稍后会自动重试";
}

/** manual：用户点了「检查更新」。prompt 与 auto 两种模式都支持定时检查；prompt 只弹窗提醒不静默下载。 */
export function checkForUpdates(manual: boolean): Promise<UpdateState> {
  if (state.status === "unsupported") return Promise.resolve(state);
  if (state.status === "downloading" || state.status === "downloaded") return Promise.resolve(state);
  if (!checking) {
    checking = (!state.canInstall
      ? checkViaGitHubReleases(manual)
      : autoUpdater
          .checkForUpdates()
          .then((result) => {
            result?.downloadPromise?.catch(() => undefined);
            return state;
          })
          .catch((error) => publish({ status: "error", error: friendlyError(error), checkedAt: Date.now() }))
    ).finally(() => {
      checking = null;
    });
  }
  return checking;
}

/** 手动下载（只下载，不强制立即重启）。 */
export function downloadUpdate() {
  if (!state.canInstall || state.status === "unsupported" || !state.version || state.status === "checking" || state.status === "downloading" || state.status === "downloaded") return Promise.resolve(state);
  publish({ status: "downloading", progress: 0, error: undefined });
  return autoUpdater
    .downloadUpdate()
    .then(() => state)
    .catch((error) => publish({ status: "error", error: friendlyError(error), installAfterDownload: false }));
}

/** 用户在更新弹窗点了「下载并更新」：下载进度实时反馈，校验通过后立刻安装并重启。 */
export function downloadAndInstallUpdate() {
  if (!state.canInstall || state.status === "unsupported" || !state.version) return Promise.resolve(state);
  if (state.status === "downloaded") {
    installNow();
    return Promise.resolve(state);
  }
  if (state.status === "downloading") {
    return Promise.resolve(publish({ installAfterDownload: true }));
  }
  publish({ installAfterDownload: true, error: undefined });
  return downloadUpdate();
}

/** 用户点了「稍后提醒」：若正在下载则取消下载完成后的立即重启，避免打断工作。 */
export function snoozeUpdate() {
  if (state.installAfterDownload) {
    publish({ installAfterDownload: false });
  }
  return state;
}

/** 用户点了「本次更新不再提醒」：记住当前版本号；等未来发布更新的版本会自动重新提醒。 */
export function dismissUpdate(version?: string) {
  const clean = normalizeVersion(version || state.version || "");
  if (!clean) return state;
  cancelPendingInstall();
  try {
    onPersistDismiss?.(clean);
  } catch { /* 写不进 prefs 仍在本轮生效 */ }
  return publish({ dismissedVersion: clean, installAfterDownload: false });
}

/** 用户点「立即重启并更新」。 */
export function installUpdate() {
  installNow();
}

export function setUpdateMode(mode: UpdateMode) {
  const normalized: UpdateMode = mode === "auto" ? "auto" : "prompt";
  const on = state.canInstall && normalized === "auto";
  publish({ updateMode: state.canInstall ? normalized : "prompt", autoUpdate: on });
  if (!state.canInstall || state.status === "unsupported") return;
  autoUpdater.autoDownload = on;
  autoUpdater.autoInstallOnAppQuit = on;
  if (on) {
    if (state.status === "downloaded") scheduleInstall();
    else if (state.status === "available") void downloadUpdate();
    else void checkForUpdates(false);
  } else {
    cancelPendingInstall();
  }
}

export function setAutoUpdate(on: boolean) {
  setUpdateMode(on ? "auto" : "prompt");
}
