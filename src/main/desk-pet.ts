/*
 * 桌宠（0.3.61）：桌面上一只像素小动物，表现剩余额度和本机 Agent 在不在干活；点一下冒出一个像素对话气泡，写着正在用的账号的额度。
 *
 * - 默认关闭，在「桌宠」页打开。关着的时候不建窗口、不扫会话文件。
 * - 宠物窗口透明、不占任务栏、不抢焦点；只有点在宠物身上才接鼠标，透明的地方点下去落到后面的窗口（setIgnoreMouseEvents）。
 *   不用 { forward: true }：Windows 上它靠一个全系统的低级鼠标钩子（WH_MOUSE_LL）转发鼠标移动，钩子跑在主进程的 UI 线程上，
 *   主进程同步忙一下（扫会话、读 SQLite、写日志），整台电脑的鼠标都会一顿一顿的（2026-11-09 用户反馈「鼠标一抽一抽、不跟手」）。
 *   改成用眼睛跟鼠标那个 16 毫秒的光标轮询：光标进了宠物窗口范围就把窗口内坐标发过去，宠物窗口自己判断是不是在宠物身上。
 * - 置顶：Windows 上置顶窗口之间谁后来谁在上面，别的程序的置顶窗口（视频小窗、截图工具、别的桌宠……）一出来就压住宠物，
 *   而宠物从不抢焦点，自己回不到最上面。所以每隔几秒、电脑醒来 / 解锁、换屏幕后把宠物和它的卡片、气泡重新提到最上面（keepOnTop）。
 * - 任务状态只读会话文件推断（core/agent-activity.ts）：盯着会话目录，有文件变了马上看一次；另外空闲 4 秒、有任务在跑 1 秒兜底看一次。
 *   电脑 5 分钟没人动、也没有任务在跑，宠物去睡觉。
 * - 气泡是单独的透明窗口（desk-pet-bubble.html）：点宠物出来的是额度，右键「查看任务」出来的是任务列表。
 *   失焦、再点宠物、按 Esc 收起，鼠标不在上面 8 秒自己收起（在页面里计时）；收起两分钟后销毁。
 * 位置存的是宠物脚下的中点，换大小、换屏幕后都从这一点放回去，并保证整只在屏幕的可用区域里。
 * - 问题卡片（desk-pet-ask.html）：Agent 在问你（选择题、计划等你批准）时弹在屏幕右下角，写着问题和选项；回答了、点「知道了」就收起。
 *   不抢焦点（你多半正在终端里打字），挡住宠物时挪到宠物头顶。回答还是在终端里：TokenPulse 只读会话文件，不往 CLI 里写东西。
 */
import { BrowserWindow, Menu, powerMonitor, screen } from "electron";
import { log } from "../core/app-log";
import fs from "node:fs";
import path from "node:path";
import type { Snapshot } from "../core/report";
import { ActivityScanner, type ActivityState, type AgentAsk, type AgentTask, type TaskKind } from "../core/agent-activity";
import { invalidateAntigravitySwarmCache, noteAntigravityFileChanged } from "../core/antigravity";
import { listPetSounds } from "../core/pet-sound-file";
import { accountIdOf } from "../core/accounts";
import { authFile, claudeProfileFile, readCliAccounts } from "../core/credentials";
import { anchorOf, askBounds, askMaxHeight, bubbleBounds, DESK_PACK_ID, DESK_PET_OUTFITS_ENABLED, DESK_STYLES, edgeReached, flingPath, GRID, gripOffset, jumpPoint, miniBounds, miniPose, miniSpriteBox, PACK_ID, petBounds, petMode, petPhase, petQuota, petWindowSize, pickPetAccount, releaseVelocity, type BubblePlace, type DeskPetPrefs, type DeskStyle, type DragSample, type PetAccount, type PetAccountKind, type PetEdge, type PetGrip, type PetMood, type PetQuotaPoolSummary, type PetUsing } from "../core/desk-pet-model";
import { deskPackData, listDeskPacks } from "../core/desk-pack";
import { listPetOutfits, live2dCoreStatus, petPackImages } from "../core/pet-pack";
import { DeskPetInputMonitor, type DeskPetInputEvent, type ElevatedInputState } from "./desk-pet-input";
import { tr } from "./i18n";

type Account = PetAccount;
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

type TaskChildBrief = { key: string; name: string; status: string; tool?: string; asking?: boolean; swarm?: boolean };
type TaskBrief = Pick<AgentTask, "key" | "kind" | "agent" | "title" | "project" | "status" | "tool" | "since" | "doneAt" | "subagents" | "swarm" | "swarmTitle"> & { asking: boolean; question?: string; children?: TaskChildBrief[] };
export type AskCard = Pick<AgentTask, "key" | "kind" | "agent" | "title" | "project"> & { ask: AgentAsk };
export type DeskPetAskData = { now: number; theme: "light" | "dark"; cards: AskCard[]; more: number; maxHeight: number };
type BubbleWindow = { used: number; resetAt: number; high: boolean };
type BubblePool = { id: string; label: string; quota: number; mood: PetMood; five: BubbleWindow | null; week: BubbleWindow | null };
export type BubbleView = "quota" | "tasks";
export type DeskPetBubbleData = {
  now: number; theme: "light" | "dark"; view: BubbleView;
  /** 每打开一次加一：页面看到它变了就重新播一次冒出来的动画、重新开始 8 秒计时。 */
  opened: number;
  place: Pick<BubblePlace, "side" | "at">;
  /** quiet：后台账号（「后台账号少查一点」，半小时才查一次），过期的判断放宽。 */
  account: { kind: string; name: string; plan: string; checkedAt: number; quiet?: boolean; five: BubbleWindow | null; week: BubbleWindow | null; pools?: BubblePool[] } | null;
  quota: number | null; mood: PetMood; pools?: PetQuotaPoolSummary[];
  tasks: { running: TaskBrief[]; recent: TaskBrief[] }; scanned: boolean;
};
type Options = {
  preload: string;
  prefs: () => DeskPetPrefs & { theme: "light" | "dark" };
  savePos: (pos: { x: number; y: number } | null) => void;
  /** 进出极简模式；进的时候带上贴哪条边。 */
  saveMini: (on: boolean, edge?: PetEdge) => void;
  /** 保存其他桌宠偏好（右键快捷开关键鼠桌面 / 隐私捂眼）。 */
  savePrefs?: (patch: Partial<DeskPetPrefs>) => void;
  /** 管理员监听的状态变了（设置页要刷新）。 */
  inputChanged?: () => void;
  hide: () => void;
  snapshot: () => Snapshot | null;
  extraAccounts?: () => PetAccount[];
  antigravityLogin?: () => string;
  title: (account: Account) => string;
  openMain: (target?: { page: string; pick?: string }) => void;
  openSettings: () => void;
  refresh: () => void;
};

const OFFSCREEN = () => !!process.env.TOKENPULSE_DESK_PET_OFFSCREEN;
/** 会话文件多久看一次：空闲时 4 秒，有任务在跑 1.5 秒。会话目录有文件变了（fs.watch）另外马上看一次，这两个只是兜底。 */
const SCAN_EVERY_MS = 4000, SCAN_BUSY_MS = 1500;
/** 会话文件变了以后等多久再看（一下子写好几行只看一次）、两次之间至少隔多久。 */
const SCAN_SOON_MS = 500, SCAN_GAP_MS = 900;
const BUBBLE_DESTROY_MS = 2 * 60_000;
/** 多久检查并把宠物重新提到置顶窗口的最上面一次（全屏/无边框游戏切屏时由原生 WinEventHook 即时补位，定时器兜底）。 */
const TOPMOST_EVERY_MS = 1200;
/** 置顶用的最高合法层级：screen-saver 高于任务栏与常规浮窗，再配合 Win32 SetWindowPos(HWND_TOPMOST) 抵抗无边框全屏游戏覆盖。 */
const TOP_LEVEL = "screen-saver";
/** 会话里的工具 → 它用哪家的额度（DeepSeek Harness、pi 没有官方账号额度）。 */
const TASK_ACCOUNT: Partial<Record<TaskKind, PetAccountKind>> = { claude: "claude", codex: "chatgpt", grok: "grok", antigravity: "antigravity" };

let options: Options | null = null;
let pet: BrowserWindow | null = null;
let bubble: BrowserWindow | null = null;
let askWin: BrowserWindow | null = null;
/** 问题卡片的大小（页面量好告诉主进程）；点了「知道了」的提问（任务 key|调用 id），回答了就从这里清掉。 */
let askBox = { width: 340, height: 180 }, lastAsk = "", askPainted = false, askSized = false;
const dismissed = new Set<string>();
/** 卡片里最多同时摆几个提问，多的写「还有 N 个」。 */
const ASK_CARDS = 3;
let scanner: ActivityScanner | null = null;
let activity: ActivityState | null = null;
let scanTimer: NodeJS.Timeout | null = null, cursorTimer: NodeJS.Timeout | null = null, dragTimer: NodeJS.Timeout | null = null, bubbleTimer: NodeJS.Timeout | null = null, flyTimer: NodeJS.Timeout | null = null, topTimer: NodeJS.Timeout | null = null;
/** menuOpen：右键菜单开着（菜单也是置顶窗口，这时不把宠物提上去盖住菜单）。 */
let listening = false, interactive = false, bubbleShown = false, bubbleReady = false, bubbleWantOpen = false, menuOpen = false;
/** 盯着会话目录的 watcher；soonTimer 是文件变了以后那次扫描；scanGen 每次 stopTimers 加一，旧的扫描循环看到就不再排下一次。 */
let watchers: fs.FSWatcher[] = [], soonTimer: NodeJS.Timeout | null = null, scanGen = 0;
/** 仅针对当前活跃 Antigravity 会话动态挂接的非递归 swarm/subagents 监听器，替代对整个 brain/（数万文件）的递归监听。 */
const activeBrainWatchers = new Map<string, fs.FSWatcher>();
let screenPaused = false;
/** 锁屏后隔这么久才开始看光标（等系统切到锁屏桌面），之后多久看一次。 */
const PAUSE_GRACE_MS = 1500, PAUSE_PROBE_MS = 250;
let pausedAt = 0, probedAt = 0, pausedCursor: { x: number; y: number } | null = null;
/** 宠物头顶在宠物窗口里的位置（宠物窗口摆好后报上来）；倒挂时没有。 */
let petHead: { x: number; y: number } | null = null;
let lastView = "", lastCursor = "", lastQuota: { id: string; quota: number; mood: PetMood } | null = null, lastKind = "", lastDeskStyle = "", lastMode: "idle" | "work" | "sleep" | "" = "";
/** 最近一次有任务的是哪家（任务做完十分钟后不在 activity 里了，靠它记住「最近用的」）。 */
let lastUsedKind: PetAccountKind | null = null;
let bubbleBox = { width: 236, height: 120 }, bubbleView: BubbleView = "quota", bubbleOpened = 0, bubbleHiddenAt = 0;
let bubblePlace: BubblePlace | null = null;
// to / t0：拎着的地方在开头一小段时间里从按下的位置挪到 grip（被拎起来的后领）
let drag: { dx: number; dy: number; to: { dx: number; dy: number } | null; t0: number; size: { width: number; height: number }; at: { x: number; y: number; width: number; height: number }; trail: DragSample[] } | null = null;
/** 上次发给宠物窗口的「电脑多久没人动」（秒）。 */
let lastIdle = -1;
/** 独立的键鼠与置顶守卫监听（Windows 上开启键鼠桌面或置顶时共用单个轻量原生子进程）。 */
let inputMonitor: DeskPetInputMonitor | null = null;
let adminInputState: ElevatedInputState = "off";
let autoPasswordActive = false;
/** 上次从系统读到的绝对光标位置（用于区分普通桌面移动与 FPS/3D 游戏锁光标中心）。 */
let lastScreenCursor = { x: Number.NaN, y: Number.NaN, at: 0 };
let virtualMouse = { mx: 0.5, my: 0.5 };
/** 最近一次收到真实硬件键鼠输入的时间（防止部分全屏游戏下系统空闲计时不刷新导致桌宠误睡）。 */
let lastRawInputAt = 0;

function hwndOf(win: BrowserWindow | null): string | null {
  if (process.platform !== "win32" || !win || win.isDestroyed() || !win.isVisible()) return null;
  try {
    const buf = win.getNativeWindowHandle();
    if (!buf || buf.length < 4) return null;
    const val = buf.length >= 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0));
    return val > 0n ? val.toString() : null;
  } catch { return null; }
}

function handleInputEvent(event: DeskPetInputEvent) {
  if (event.type === "password") autoPasswordActive = event.active;
  if (event.type === "key" || (event.type === "mouse" && (event.left || event.right)) || event.type === "mousedelta") {
    lastRawInputAt = Date.now();
    if (!OFFSCREEN() && pet && !pet.isDestroyed() && lastMode === "sleep") {
      if (lastIdle !== 0) { lastIdle = 0; pet.webContents.send("desk-pet-idle", 0); }
      pushDeskPet(true);
    }
  }
  if (!pet || pet.isDestroyed() || !options) return;
  const prefs = options.prefs();
  if (!prefs.deskPetDesk || prefs.deskPetMini) {
    if (event.type === "password" && !event.active) pet.webContents.send("desk-pet-input", event);
    return;
  }
  if (event.type === "mousedelta") {
    if (drag || interactive) return;
    const now = Date.now();
    if (!OFFSCREEN()) {
      const point = screen.getCursorScreenPoint();
      const bounds = pet.getBounds();
      if (point.x >= bounds.x && point.y >= bounds.y && point.x < bounds.x + bounds.width && point.y < bounds.y + bounds.height) {
        return;
      }
      if (point.x !== lastScreenCursor.x || point.y !== lastScreenCursor.y) {
        // 系统光标确实在动（普通桌面而非锁光标 FPS 游戏）：刷新时间戳避免误触发虚拟位移，保留 x/y 让 cursorTimer 正常同步
        lastScreenCursor.at = now;
        return;
      }
    }
    // 仅在系统光标真实停在同一坐标超过 120ms（如 FPS/3D 全屏游戏锁在屏幕中心）时，用 Raw Input 相对位移驱动小鼠标与视线
    if (now - lastScreenCursor.at < 120) return;
    virtualMouse.mx = clamp(virtualMouse.mx + event.dx / 520, 0.04, 0.96);
    virtualMouse.my = clamp(virtualMouse.my + event.dy / 360, 0.06, 0.94);
    const mx = Math.round(virtualMouse.mx * 100) / 100;
    const my = Math.round(virtualMouse.my * 100) / 100;
    const rel = { x: Math.round((virtualMouse.mx - 0.5) * 320), y: Math.round((virtualMouse.my - 0.5) * 200), mx, my, raw: true };
    const key = `raw:${rel.x},${rel.y}:${mx},${my}`;
    if (key === lastCursor) return;
    lastCursor = key;
    pet.webContents.send("desk-pet-cursor", rel);
    return;
  }
  // 双保险：手动隐私捂眼或自动密码框激活期间，主进程边界绝不向渲染层转发任何按键（含 keyup）
  if ((event.type === "key" || event.type === "keyup") && (prefs.deskPetPrivacy || autoPasswordActive)) return;
  pet.webContents.send("desk-pet-input", event);
}

/** 没拿到授权或没启动成功：把开关拨回去，下次启动不再弹授权窗口。中途断开的保留开关。 */
function handleAdminInput(state: ElevatedInputState) {
  const wasOn = adminInputState === "on";
  adminInputState = state;
  if (state === "denied" || (state === "failed" && !wasOn)) options?.savePrefs?.({ deskPetAdminInput: false });
  options?.inputChanged?.();
}
/** 设置页显示的管理员监听状态；不支持的系统返回 null。 */
export function deskPetAdminInput(): ElevatedInputState | null { return process.platform === "win32" ? adminInputState : null; }

/** 根据当前设置启停独立键鼠与置顶守卫进程（关闭桌宠时立刻停掉、零后台残留）。 */
function syncInputMonitor() {
  const prefs = options?.prefs();
  const alive = Boolean(pet && !pet.isDestroyed() && prefs?.deskPet && !OFFSCREEN() && !process.env.TOKENPULSE_DESK_PET_NO_INPUT);
  const wantInput = alive && Boolean(prefs?.deskPetDesk && !prefs.deskPetMini);
  const wantTopmost = alive && Boolean(prefs?.deskPetOnTop);
  if (wantInput || wantTopmost) {
    if (!inputMonitor) inputMonitor = new DeskPetInputMonitor(handleInputEvent, handleAdminInput);
    inputMonitor.setInputEnabled(wantInput);
    if (!prefs?.deskPetAdminInput) inputMonitor.setElevated(false);
    else if (wantInput) inputMonitor.setElevated(true);
    if (!inputMonitor.active) inputMonitor.start();
    syncTopmostHelper(false);
    if (!wantInput && autoPasswordActive && pet && !pet.isDestroyed()) {
      pet.webContents.send("desk-pet-input", { type: "password", active: false });
      autoPasswordActive = false;
    }
  } else if (inputMonitor) {
    inputMonitor.stop();
    inputMonitor = null;
    if (autoPasswordActive && pet && !pet.isDestroyed()) {
      pet.webContents.send("desk-pet-input", { type: "password", active: false });
    }
    autoPasswordActive = false;
  }
}

/** 测试用：向桌宠窗口注入模拟键鼠/密码框事件（不依赖真实系统按键）。 */
export function deskPetInjectInput(event: DeskPetInputEvent) {
  handleInputEvent(event);
}

export function setupDeskPet(next: Options) {
  options = next;
  if (!listening) {
    listening = true;
    // 拔掉副屏、改分辨率：把宠物放回还在的屏幕里
    const replace = () => { if (pet && !pet.isDestroyed() && !drag) { placePet(); keepOnTop(); } };
    screen.on("display-removed", replace);
    screen.on("display-metrics-changed", replace);
    // 锁屏/休眠时暂停桌宠动画与高频光标轮询，醒来/解锁后立刻恢复并置顶
    powerMonitor.on("lock-screen", () => pauseScreen("锁屏"));
    powerMonitor.on("suspend", () => pauseScreen("休眠"));
    powerMonitor.on("resume", () => resumeScreen("休眠恢复"));
    powerMonitor.on("unlock-screen", () => resumeScreen("解锁"));
  }
  syncDeskPet();
}

function pauseScreen(why: string) {
  log.info("pet", `桌宠暂停：${why}`);
  screenPaused = true; pausedAt = Date.now(); pausedCursor = null;
  if (pet && !pet.isDestroyed()) pet.webContents.send("desk-pet-paused", true);
}
function resumeScreen(why: string) {
  if (screenPaused) log.info("pet", `桌宠恢复：${why}`);
  screenPaused = false; pausedCursor = null; lastCursor = "";
  if (pet && !pet.isDestroyed()) pet.webContents.send("desk-pet-paused", false);
  keepOnTop();
}
/**
 * 解锁事件不一定收得到（远程控制之后锁屏再解开会这样），只等它的话宠物一直点击穿透、拖不动。
 * 锁着的时候程序读不到光标移动，所以暂停期间看到光标在动，就是已经回到桌面了。
 * 不用 powerMonitor.getSystemIdleState：它和解锁事件是同一个来源，漏了事件会一直报 locked。
 */
function probePaused(now: number) {
  if (now - pausedAt < PAUSE_GRACE_MS || now - probedAt < PAUSE_PROBE_MS) return;
  probedAt = now;
  const point = screen.getCursorScreenPoint();
  // 读不到光标时给的是 (0, 0)
  if (!point.x && !point.y) { pausedCursor = null; return; }
  if (pausedCursor && (pausedCursor.x !== point.x || pausedCursor.y !== point.y)) { resumeScreen("没等到解锁事件，但光标在动"); return; }
  pausedCursor = { x: point.x, y: point.y };
}

function workAreaFor(anchor: { x: number; y: number } | null) {
  return (anchor ? screen.getDisplayNearestPoint(anchor) : screen.getPrimaryDisplay()).workArea;
}
function spriteSize() { const scale = options?.prefs().deskPetScale ?? 2; return { width: Math.round(GRID.width * scale), height: Math.round(GRID.height * scale) }; }

function placePet() {
  if (!options || !pet || pet.isDestroyed()) return;
  if (flyTimer) return;
  const prefs = options.prefs();
  const size = petWindowSize(prefs.deskPetScale);
  const work = workAreaFor(prefs.deskPetPos);
  const bounds = prefs.deskPetMini ? miniBounds(prefs.deskPetPos, size, work, prefs.deskPetEdge) : petBounds(prefs.deskPetPos, size, work);
  pet.setBounds(OFFSCREEN() ? { ...bounds, x: -20000, y: -20000 } : bounds);
  if (bubbleVisible()) placeBubble();
  placeAsk();
}

function createPet() {
  if (!options) return;
  const prefs = options.prefs();
  const size = petWindowSize(prefs.deskPetScale);
  const next = new BrowserWindow({
    ...size, show: false, frame: false, transparent: true, backgroundColor: "#00000000", hasShadow: false,
    resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, focusable: false, alwaysOnTop: prefs.deskPetOnTop, title: "TokenPulse",
    webPreferences: { preload: options.preload, contextIsolation: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false },
  });
  pet = next;
  petHead = null;
  interactive = false;
  menuOpen = false;
  next.setIgnoreMouseEvents(true);
  next.setMenuBarVisibility(false);
  next.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  next.loadFile(path.join(__dirname, "..", "..", "renderer", "desk-pet.html"), { query: { theme: prefs.theme } });
  next.once("ready-to-show", () => { if (next.isDestroyed()) return; placePet(); applyLook(); next.showInactive(); keepOnTop(); });
  next.on("closed", () => {
    if (pet === next) {
      pet = null;
      stopTimers();
      menuOpen = false;
      if (bubbleTimer) { clearTimeout(bubbleTimer); bubbleTimer = null; }
      if (bubble && !bubble.isDestroyed()) bubble.destroy();
      bubble = null; bubblePlace = null; bubbleShown = false; bubbleReady = false; bubbleWantOpen = false;
      closeAsk();
    }
  });
  placePet();
  startTimers();
}

function applyLook() {
  if (!options || !pet || pet.isDestroyed()) return;
  const prefs = options.prefs();
  pet.setOpacity(prefs.deskPetOpacity / 100);
  if (prefs.deskPetOnTop) { pet.setAlwaysOnTop(true, TOP_LEVEL, 1); keepOnTop(); }
  else { pet.setAlwaysOnTop(false); syncTopmostHelper(false); }
}

function canRaisePet(): boolean {
  if (!options || !pet || pet.isDestroyed() || !pet.isVisible() || menuOpen || drag || flyTimer || !options.prefs().deskPetOnTop) return false;
  const own = [pet, askWin, bubble];
  return !BrowserWindow.getAllWindows().some((win) => !own.includes(win) && !win.isDestroyed() && win.isVisible() && win.isAlwaysOnTop());
}

function syncTopmostHelper(nudge = false) {
  if (!inputMonitor) return;
  if (!canRaisePet()) {
    inputMonitor.setTopmostHwnds([]);
    return;
  }
  const hwnds = [pet, askWin, bubbleVisible() ? bubble : null].map(hwndOf).filter((h): h is string => !!h);
  inputMonitor.setTopmostHwnds(hwnds);
  if (nudge) inputMonitor.nudgeTopmost();
}

/**
 * 把宠物重新提到置顶窗口的最上面，再把开着的问题卡片、气泡依次提上去（它们要盖在宠物上面）。
 * 除 Electron screen-saver 层级外，同时通过原生 Win32 SetWindowPos(HWND_TOPMOST, SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS)
 * 避免 Electron 见窗口已置顶而短路跳过重排 Z-order，抵抗全屏/无边框游戏遮挡。
 * 设置里关了置顶、宠物藏着、正在拖拽/滑行、右键菜单开着、TokenPulse 自己别的置顶窗口（托盘面板）开着的时候不动，不去干扰它们。
 */
function keepOnTop(force = true) {
  if (!canRaisePet()) { syncTopmostHelper(false); return; }
  if (pet && !pet.isDestroyed() && pet.isVisible()) pet.setAlwaysOnTop(true, TOP_LEVEL, 1);
  if (askWin && !askWin.isDestroyed() && askWin.isVisible()) askWin.setAlwaysOnTop(true, TOP_LEVEL, 2);
  if (bubbleVisible() && bubble) bubble.setAlwaysOnTop(true, TOP_LEVEL, 2);
  syncTopmostHelper(force);
}

/** 设置变了：开关、大小、透明度、换宠物都在这里落实。 */
export function syncDeskPet() {
  if (!options) return;
  const prefs = options.prefs();
  if (!prefs.deskPet) { destroyDeskPet(); return; }
  if (!pet || pet.isDestroyed()) { createPet(); return; }
  const size = petWindowSize(prefs.deskPetScale), now = pet.getBounds();
  if (now.width !== size.width || now.height !== size.height) placePet();
  applyLook();
  syncInputMonitor();
  pushDeskPet(true);
  if (bubbleVisible()) pushBubble();
  syncAsk(true);
}

function startTimers() {
  stopTimers();
  scanner ??= new ActivityScanner();
  const gen = scanGen;
  let lastScan = 0, again = false, scanning = false;
  const scan = async () => {
    const current = scanner;
    if (!current || gen !== scanGen) return;
    // 正在看：看完再来一次（这次的变化可能没赶上）
    if (scanning) { again = true; return; }
    scanning = true; lastScan = Date.now();
    try {
      const before = activity;
      const nextActivity = await current.scan();
      if (gen !== scanGen) return;
      activity = nextActivity;
      lastUsedKind = usingKinds()[0] ?? lastUsedKind;
      // 和上一次比：做完了庆祝；出错停下、刚变成「可能在等你」的提醒一下（宠物窗口按设置响提示音）
      if (before && activity.finished.length) sendEvent({ type: "celebrate" });
      if (before && activity.failed.length) sendEvent({ type: "alert", kind: "error" });
      if (before && activity.asked.length) sendEvent({ type: "alert", kind: "ask" });
      if (before && activity.needsYou.length) sendEvent({ type: "alert", kind: "waiting" });
      pushDeskPet();
      if (bubbleVisible()) pushBubble(true);
      syncAsk();
      syncActiveBrainWatchers(current, activity, soon);
    } catch (error) { console.error("[TokenPulse] 桌宠读取会话状态失败", error); }
    finally { scanning = false; if (again && gen === scanGen) { again = false; soon(); } }
  };
  const soon = () => {
    if (soonTimer || gen !== scanGen) return;
    soonTimer = setTimeout(() => { soonTimer = null; void scan(); }, Math.max(SCAN_SOON_MS, SCAN_GAP_MS - (Date.now() - lastScan)));
  };
  // 兜底的定时扫描：有任务在跑看得勤一点
  const loop = () => {
    if (gen !== scanGen) return;
    scanTimer = setTimeout(() => { void scan().finally(loop); }, activity?.running.length ? SCAN_BUSY_MS : SCAN_EVERY_MS);
  };
  void scan().finally(loop);
  topTimer = setInterval(() => { if (!screenPaused) keepOnTop(false); }, TOPMOST_EVERY_MS);
  // 会话目录有 .jsonl（DeepSeek 是 .jsonl.zstd、Antigravity 是对话列表库与对话库）变了：马上看一次（新文件或未跟踪的老会话先把目录重扫一遍）。建不起来（目录不存在之类）就只靠定时扫描
  for (const { dir, recursive } of scanner.watchSpecs()) {
    const isBrainRoot = !recursive && path.basename(dir).toLowerCase() === "brain";
    try {
      const watcher = fs.watch(dir, { recursive, persistent: false }, (event, name) => {
        const rel = String(name || "");
        if (isBrainRoot) {
          if (event === "rename" && rel) { invalidateAntigravitySwarmCache(); soon(); }
          return;
        }
        // Antigravity 的对话状态在 conversation_summaries.db、conversations/<id>.db（WAL 模式，先写 -wal / -shm）
        if (!rel || !/\.jsonl(\.zstd)?$|\.db(-(wal|shm))?$|members\.json$|subagents[\\/][^\\/]+\.json$/.test(rel)) return;
        if (/members\.json$|subagents[\\/][^\\/]+\.json$/.test(rel)) invalidateAntigravitySwarmCache();
        else if (/\.db(-(wal|shm))?$/.test(rel)) noteAntigravityFileChanged(path.join(dir, rel));
        if (event === "rename" || (!/\.db(-(wal|shm))?$/.test(rel) && !rel.endsWith("members.json") && !scanner?.knows(path.join(dir, rel)))) scanner?.poke();
        soon();
      });
      watcher.on("error", () => { watcher.close(); watchers = watchers.filter((item) => item !== watcher); });
      watchers.push(watcher);
    } catch { /* 目录不在：等定时扫描 */ }
  }
  // 眼睛跟着鼠标：只发宠物身体中心到鼠标的相对位置，变了才发。
  // 光标在窗口外停住 >400ms 降频至 ~48ms，停住 >2s 进一步降频至 ~128ms，静止且未到空闲秒检时跳过窗口几何与屏幕查询。
  let tick = 0, movedAt = 0, idleAt = 0, lastInside = false;
  cursorTimer = setInterval(() => {
    const now = Date.now();
    if (screenPaused) { probePaused(now); return; }
    if (!pet || pet.isDestroyed() || !pet.isVisible() || drag) return;
    if (!lastInside) {
      const stillMs = now - movedAt;
      if (stillMs > 2000 && ++tick % 8) return;
      if (stillMs > 400 && stillMs <= 2000 && ++tick % 3) return;
    }
    const point = screen.getCursorScreenPoint();
    const hadCursor = Number.isFinite(lastScreenCursor.x) && Number.isFinite(lastScreenCursor.y);
    const cursorMoved = point.x !== lastScreenCursor.x || point.y !== lastScreenCursor.y;
    if (cursorMoved) lastScreenCursor = { x: point.x, y: point.y, at: now };
    // 睡眠序列要知道电脑多久没人动（键盘鼠标都算）；一秒看一次，变了才发。测试时（屏幕外）由测试自己发。
    // 若当前处于 sleep 且用户刚动回来（idle 归零或回落），立刻 pushDeskPet(true) 让 view.mode 离睡，避免醒后等待 scanTimer 期间闪回睡觉。
    const wakeCheck = lastMode === "sleep" && hadCursor && cursorMoved;
    if (!OFFSCREEN() && (now - idleAt >= 1000 || wakeCheck)) {
      if (now - idleAt >= 1000) idleAt = now;
      const idle = effectiveIdleSeconds(now);
      const prevIdle = lastIdle;
      if (idle !== lastIdle) { lastIdle = idle; pet.webContents.send("desk-pet-idle", idle); }
      if (lastMode === "sleep" && (idle === 0 || (prevIdle >= 0 && idle < prevIdle))) pushDeskPet(true);
    }
    if (hadCursor && !cursorMoved && !lastInside) return;
    const bounds = pet.getBounds(), sprite = spriteSize();
    const rel: { x: number; y: number; cx?: number; cy?: number; mx?: number; my?: number } = { x: Math.round(point.x - (bounds.x + bounds.width / 2)), y: Math.round(point.y - (bounds.y + bounds.height - sprite.height * 0.55)) };
    // 键鼠互动桌面开着时，把光标在当前屏幕上的归一化坐标（0~1，右移增大）顺路带给宠物窗口，驱动小鼠标同向移动
    const prefsNow = options?.prefs();
    if (prefsNow?.deskPetDesk && !prefsNow.deskPetMini) {
      const disp = screen.getDisplayNearestPoint(point).bounds;
      rel.mx = Math.round(clamp((point.x - disp.x) / Math.max(1, disp.width), 0, 1) * 100) / 100;
      rel.my = Math.round(clamp((point.y - disp.y) / Math.max(1, disp.height), 0, 1) * 100) / 100;
      if (cursorMoved) virtualMouse = { mx: rel.mx, my: rel.my };
    }
    // 光标在宠物窗口范围里：带上窗口内坐标，宠物窗口拿它判断是不是点在宠物身上（见文件开头：不用 forward 的鼠标钩子）。
    // 这时按像素比较，进出宠物身子不会晚一格
    const cx = point.x - bounds.x, cy = point.y - bounds.y;
    const inside = cx >= 0 && cy >= 0 && cx < bounds.width && cy < bounds.height;
    lastInside = inside;
    if (inside) { rel.cx = cx; rel.cy = cy; }
    // 光标停在屏幕某点超过 45ms 且最近正由 Raw Input 相对位移驱动时，不拿静止的中心坐标覆盖虚拟小鼠标
    if (!cursorMoved && !inside && lastCursor.startsWith("raw:") && now - lastRawInputAt < 800) return;
    const key = inside ? `in:${cx},${cy}:${rel.mx ?? ""},${rel.my ?? ""}` : `${Math.round(rel.x / 4)},${Math.round(rel.y / 4)}:${rel.mx ?? ""},${rel.my ?? ""}`;
    if (key === lastCursor) return;
    lastCursor = key; movedAt = now;
    pet.webContents.send("desk-pet-cursor", rel);
  }, 16);
  syncInputMonitor();
}

function syncActiveBrainWatchers(current: ActivityScanner, state: ActivityState, onChange: () => void) {
  const roots = current.antigravityRoots();
  if (!roots.length) return;
  const wanted = new Map<string, "sys" | "sub">();
  const agyIds = new Set<string>();
  const addId = (id?: string) => {
    if (!id || agyIds.size >= 16) return;
    agyIds.add(id);
  };
  for (const task of [...state.running, ...state.recent]) {
    if (task.kind !== "antigravity") continue;
    addId(task.id);
    for (const ch of task.children ?? []) addId(ch.id);
    if (agyIds.size >= 16) break;
  }
  for (const root of roots) {
    for (const id of agyIds) {
      const sysDir = path.join(root, "brain", id, ".system_generated");
      if (fs.existsSync(sysDir)) wanted.set(sysDir, "sys");
      for (const sub of ["swarm", "subagents"]) {
        const target = path.join(sysDir, sub);
        if (fs.existsSync(target)) wanted.set(target, "sub");
      }
    }
  }
  for (const [dir, w] of [...activeBrainWatchers.entries()]) {
    if (!wanted.has(dir)) {
      try { w.close(); } catch { /* ignore */ }
      activeBrainWatchers.delete(dir);
    }
  }
  for (const [dir, kind] of wanted) {
    if (activeBrainWatchers.has(dir)) continue;
    try {
      const w = fs.watch(dir, { recursive: false, persistent: false }, (_event, name) => {
        const rel = String(name || "");
        if (kind === "sys") {
          if (rel && !/^(swarm|subagents)$/i.test(rel)) return;
        } else if (rel && !rel.endsWith(".json")) {
          return;
        }
        invalidateAntigravitySwarmCache();
        onChange();
      });
      w.on("error", () => {
        try { w.close(); } catch { /* ignore */ }
        if (activeBrainWatchers.get(dir) === w) activeBrainWatchers.delete(dir);
      });
      activeBrainWatchers.set(dir, w);
    } catch { /* 目录可能刚消失 */ }
  }
}

function stopTimers() {
  scanGen++;
  for (const timer of [scanTimer, cursorTimer, dragTimer, flyTimer, soonTimer, topTimer]) if (timer) clearInterval(timer);
  scanTimer = cursorTimer = dragTimer = flyTimer = soonTimer = topTimer = null;
  for (const watcher of watchers) watcher.close();
  watchers = [];
  for (const watcher of activeBrainWatchers.values()) { try { watcher.close(); } catch { /* ignore */ } }
  activeBrainWatchers.clear();
  if (inputMonitor) { inputMonitor.stop(); inputMonitor = null; }
  autoPasswordActive = false;
  lastScreenCursor = { x: Number.NaN, y: Number.NaN, at: 0 };
  virtualMouse = { mx: 0.5, my: 0.5 };
  lastRawInputAt = 0;
  drag = null; lastIdle = -1; lastMode = "";
}

function idleSeconds() { try { return powerMonitor.getSystemIdleTime(); } catch { return 0; } }
function effectiveIdleSeconds(now = Date.now()) {
  const sys = idleSeconds();
  return lastRawInputAt ? Math.min(sys, Math.max(0, Math.floor((now - lastRawInputAt) / 1000))) : sys;
}

/* ---------------- 正在用的账号 ---------------- */

/** 现在在用哪家：有任务在跑的（最近有动静的在前），然后是刚做完的，再然后是之前记住的。 */
function usingKinds(): PetAccountKind[] {
  const out: PetAccountKind[] = [];
  const add = (kind: PetAccountKind | null | undefined) => { if (kind && !out.includes(kind)) out.push(kind); };
  for (const task of [...(activity?.running ?? [])].sort((a, b) => b.updatedAt - a.updatedAt)) add(TASK_ACCOUNT[task.kind]);
  for (const task of [...(activity?.recent ?? [])].sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0))) add(TASK_ACCOUNT[task.kind]);
  add(lastUsedKind);
  return out;
}

/** 各家 CLI 当前登录的账号 id。登录文件没变就不重读（~/.claude.json 可能有好几 MB）。 */
const loginCache = new Map<string, { stamp: string; id: string }>();
function currentLogin(kind: "claude" | "chatgpt") {
  const files = kind === "claude" ? [authFile("claude"), claudeProfileFile()] : [authFile("chatgpt")];
  const stamp = files.map((file) => { try { const stat = fs.statSync(file); return `${stat.mtimeMs}:${stat.size}`; } catch { return "-"; } }).join("|");
  const hit = loginCache.get(kind);
  if (hit && hit.stamp === stamp) return hit.id;
  let id = "";
  try { const ref = readCliAccounts(kind)[0]?.ref; if (ref) id = accountIdOf(kind, ref); } catch { /* 读不出来：当作不知道 */ }
  loginCache.set(kind, { stamp, id });
  return id;
}
function petUsing(): PetUsing {
  const current: PetUsing["current"] = {};
  for (const kind of ["claude", "chatgpt"] as const) { const id = currentLogin(kind); if (id) current[kind] = id; }
  const agyId = options?.antigravityLogin?.();
  if (agyId) current.antigravity = agyId;
  return { kinds: usingKinds(), current };
}
function allPetAccounts(): PetAccount[] {
  if (!options) return [];
  return [...(options.snapshot()?.accounts ?? []), ...(options.extraAccounts?.() ?? [])];
}

/** 宠物要画的状态。和上次一样就不发（force：设置变了，照样发一次）。 */
export function deskPetView() {
  if (!options) return null;
  const prefs = options.prefs();
  const quota = petQuota({ accounts: allPetAccounts() }, prefs.deskPetAccount, options.title, prefs.deskPetAccount ? undefined : petUsing());
  const running = activity?.running ?? [];
  return {
    pet: prefs.deskPetKind, outfit: DESK_PET_OUTFITS_ENABLED && PACK_ID.test(prefs.deskPetKind) ? (prefs.deskPetOutfits?.[prefs.deskPetKind] || "") : "", outfitsEnabled: DESK_PET_OUTFITS_ENABLED, scale: prefs.deskPetScale, theme: prefs.theme, fidget: prefs.deskPetFidget, badge: prefs.deskPetBadge, fps: prefs.deskPetFps,
    desk: prefs.deskPetDesk !== false, deskStyle: prefs.deskPetDeskStyle || "white", privacy: prefs.deskPetPrivacy === true,
    sound: prefs.deskPetSound, volume: prefs.deskPetVolume, mute: prefs.deskPetMute,
    // 换成自己音频的提示音：种类 → 导入时间（变了宠物窗口重新要一次数据）
    sounds: Object.fromEntries(Object.entries(listPetSounds()).map(([kind, item]) => [kind, item!.at])),
    mini: prefs.deskPetMini ? miniPose(prefs.deskPetEdge) : null,
    quota: quota.quota, mood: quota.mood, account: quota.account, ...(quota.windows ? { windows: quota.windows } : {}), ...(quota.pools ? { pools: quota.pools } : {}),
    mode: petMode(activity, effectiveIdleSeconds()), phase: petPhase(activity), tasks: running.length, waiting: running.filter((task) => task.status === "waiting").length, asking: running.filter((task) => task.ask).length,
    // 在跑的子代理一共几个（主题包宠物按它换「同时忙好几件」的姿势）
    subagents: running.reduce((sum, task) => sum + (task.subagents ?? 0), 0),
  };
}

export function pushDeskPet(force = false) {
  if (!pet || pet.isDestroyed() || !options) return;
  const view = deskPetView();
  if (!view) return;
  // 额度一下子多了 30 个点以上：窗口重置了，补满一下
  if (view.quota != null) {
    const id = options.prefs().deskPetAccount + "|" + view.account;
    if (lastQuota && lastQuota.id === id && view.quota - lastQuota.quota >= 30) sendEvent({ type: "restock", from: lastQuota.quota });
    // 同一个账号的额度刚用完：提醒一下
    if (lastQuota && lastQuota.id === id && view.mood === "empty" && lastQuota.mood !== "empty") sendEvent({ type: "alert", kind: "empty" });
    lastQuota = { id, quota: view.quota, mood: view.mood };
  }
  if (view.pet !== lastKind) {
    lastKind = view.pet;
    const nextPack = PACK_ID.test(view.pet) ? petPackImages(view.pet) : null;
    pet.webContents.send("desk-pet-pack", packForRenderer(nextPack, view.outfit));
  }
  if (view.deskStyle !== lastDeskStyle || (force && DESK_PACK_ID.test(view.deskStyle))) {
    lastDeskStyle = view.deskStyle;
    pet.webContents.send("desk-pet-desk-pack", DESK_PACK_ID.test(view.deskStyle) ? deskPackData(view.deskStyle) : null);
  }
  const json = JSON.stringify(view);
  lastMode = view.mode;
  if (!force && json === lastView) return;
  lastView = json;
  pet.webContents.send("desk-pet-state", view);
}

export type PetAlert = "error" | "ask" | "waiting" | "empty";
function sendEvent(event: { type: "celebrate" } | { type: "restock"; from: number } | { type: "bubble"; open: boolean } | { type: "fly" } | { type: "landed" } | { type: "alert"; kind: PetAlert }) {
  if (pet && !pet.isDestroyed()) pet.webContents.send("desk-pet-event", event);
}

function packForRenderer(raw: ReturnType<typeof petPackImages>, activeOutfit: string) {
  if (!raw) return null;
  if (DESK_PET_OUTFITS_ENABLED) return { ...raw, activeOutfit };
  const copy = { ...raw } as Record<string, unknown>;
  delete copy.outfits;
  return { ...copy, activeOutfit: "" };
}

/** 宠物窗口加载好了来要第一份数据。 */
export function deskPetReady() {
  lastView = "";
  const view = deskPetView();
  lastKind = view?.pet ?? "";
  lastDeskStyle = view?.deskStyle ?? "";
  lastMode = view?.mode ?? "";
  if (view) lastView = JSON.stringify(view);
  return {
    view,
    pack: packForRenderer(view && PACK_ID.test(view.pet) ? petPackImages(view.pet) : null, view?.outfit || ""),
    deskPack: view && DESK_PACK_ID.test(view.deskStyle) ? deskPackData(view.deskStyle) : null,
  };
}

/** 设置页导入或移除 Live2D 核心文件后，通知桌宠窗口即时重载当前模型。 */
export function notifyDeskPetLive2dCore() {
  if (pet && !pet.isDestroyed()) pet.webContents.send("desk-pet-live2d-core", live2dCoreStatus());
}

/** 导入或删除服装后，若当前桌宠正显示该宠物，推送最新包元数据（含 outfits 列表）。 */
export function notifyDeskPetPack(petId?: string) {
  if (!DESK_PET_OUTFITS_ENABLED || !pet || pet.isDestroyed() || !options) return;
  const prefs = options.prefs();
  if (!PACK_ID.test(prefs.deskPetKind)) return;
  if (petId && prefs.deskPetKind !== petId) return;
  const nextPack = petPackImages(prefs.deskPetKind);
  if (nextPack) {
    pet.webContents.send("desk-pet-pack", { ...nextPack, activeOutfit: prefs.deskPetOutfits?.[prefs.deskPetKind] || "" });
  }
}

/** 鼠标在不在宠物身上：在的时候接鼠标，不在的时候点击穿透到后面。 */
export function deskPetHit(on: boolean) {
  if (!pet || pet.isDestroyed() || drag || on === interactive) return;
  interactive = on;
  pet.setIgnoreMouseEvents(!on);
}

/** 宠物窗口摆好后报头顶在窗口里的位置，气泡的尾巴照它停在头顶上方。 */
export function deskPetHead(x: unknown, y: unknown) {
  petHead = typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
  if (bubbleVisible() && !drag && !flyTimer) placeBubble();
}

const GRIP_MS = 180;

export function deskPetDrag(phase: "start" | "end", grip: PetGrip | null = null) {
  if (!pet || pet.isDestroyed() || !options) return;
  if (phase === "start") {
    if (drag) return;
    hideBubble();
    stopFlying();
    const point = screen.getCursorScreenPoint(), bounds = pet.getBounds();
    // 大小用算出来的，不用 getBounds()：屏幕缩放 150% 这类非整数倍时，把读回来的大小再设回去，窗口每次会大一像素，
    // 宠物画在底边中间，光标停着不动也会一直漂。光标没动就不碰窗口
    const size = petWindowSize(options.prefs().deskPetScale);
    let dx = point.x - bounds.x, dy = point.y - bounds.y;
    // 从屏幕边上拽出来：退出极简模式，宠物回到窗口底边中间，抓着的就是它的身子中间
    const prefs = options.prefs();
    if (prefs.deskPetMini) {
      options.saveMini(false); pushDeskPet(true);
      if (prefs.deskPetEdge === "left" || prefs.deskPetEdge === "right") dx = Math.round(size.width / 2);
      else dy = size.height - Math.round(spriteSize().height * 0.4);
    }
    const to = grip ? gripOffset(size, spriteSize(), grip) : null;
    drag = { dx, dy, to, t0: Date.now(), size, at: { x: bounds.x, y: bounds.y, ...size }, trail: [{ x: bounds.x, y: bounds.y, t: Date.now() }] };
    syncTopmostHelper(false);
    pet.setIgnoreMouseEvents(false); interactive = true;
    dragTimer = setInterval(() => {
      if (!pet || pet.isDestroyed() || !drag) return;
      const point = screen.getCursorScreenPoint();
      let { dx, dy } = drag;
      if (drag.to) {
        const k = Math.min(1, (Date.now() - drag.t0) / GRIP_MS), e = 1 - (1 - k) ** 3;
        dx = Math.round(drag.dx + (drag.to.dx - drag.dx) * e);
        dy = Math.round(drag.dy + (drag.to.dy - drag.dy) * e);
        if (k >= 1) { drag.dx = drag.to.dx; drag.dy = drag.to.dy; drag.to = null; }
      }
      const x = point.x - dx, y = point.y - dy;
      if (x === drag.at.x && y === drag.at.y) return;
      drag.at = { x, y, ...drag.size };
      drag.trail.push({ x, y, t: Date.now() });
      if (drag.trail.length > 12) drag.trail.shift();
      pet.setBounds(drag.at);
    }, 16);
    return;
  }
  if (!drag) return;
  if (dragTimer) clearInterval(dragTimer);
  const dropped = drag.at, trail = drag.trail;
  dragTimer = null; drag = null;
  const velocity = OFFSCREEN() ? { x: 0, y: 0 } : releaseVelocity(trail, Date.now());
  if (!velocity.x && !velocity.y) { settle(dropped, null); return; }
  // 甩出去：按速度滑一段，碰边弹回来；用力甩到哪条边就贴着那条边藏起来
  const work = screen.getDisplayNearestPoint(anchorOf(dropped)).workArea;
  const { points, edge } = flingPath(dropped, velocity, { minX: work.x, maxX: work.x + work.width - dropped.width, minY: work.y, maxY: work.y + work.height - dropped.height });
  let i = 0;
  flyTimer = setInterval(() => {
    if (!pet || pet.isDestroyed()) { stopFlying(); return; }
    const point = points[i++];
    if (point) pet.setBounds({ x: point.x, y: point.y, width: dropped.width, height: dropped.height });
    if (i >= points.length) { stopFlying(); settle({ ...dropped, ...(points[points.length - 1] ?? dropped) }, edge); }
  }, 16);
}

function stopFlying() {
  if (flyTimer) clearInterval(flyTimer);
  flyTimer = null;
}

/** 停下来了：记住位置；宠物到了（或伸出了）屏幕哪条边就贴着那条边藏起来（下边要沉进去一截才算）。宠物窗口收到 landed 播落地。 */
function settle(at: { x: number; y: number; width: number; height: number }, toEdge: PetEdge | null) {
  if (!options) return;
  const work = screen.getDisplayNearestPoint(anchorOf(at)).workArea;
  options.savePos(anchorOf(at));
  const edge = toEdge ?? (OFFSCREEN() ? null : edgeReached(at, spriteSize(), work));
  if (edge) options.saveMini(true, edge);
  else sendEvent({ type: "landed" });
  placePet();
  syncInputMonitor();
  keepOnTop(false);
  pushDeskPet(true);
}

/** 从贴着 edge 的极简模式出来，宠物落在哪（脚下中点）：往屏幕里跳一段；贴下边的原地蹦一下，倒挂着的松手掉下来。 */
function leaveAnchor(edge: PetEdge, at: { x: number; y: number }, work: { x: number; y: number; width: number; height: number }) {
  const sprite = spriteSize(), { x: center, y: feet } = at, away = Math.round(sprite.width * 1.4);
  if (edge === "left") return { x: work.x + away, y: feet };
  if (edge === "top") return { x: center, y: feet + Math.round(sprite.height * 0.8) };
  if (edge === "bottom") return { x: center, y: work.y + work.height };
  return { x: work.x + work.width - away, y: feet };
}

/**
 * 右键菜单进出极简模式：抛物线跳过去。进的时候跳到那条边贴好再藏；出的时候先探出来，往屏幕里跳一段落地。
 * edge：贴哪条边（不给用上次的）。贴上边、从上边出来不往上跳（直接挂上去 / 掉下来）。测试时（屏幕外）不跳，直接换。
 */
export function setDeskPetMini(on: boolean, edge?: PetEdge) {
  if (!pet || pet.isDestroyed() || !options || drag) return;
  const o = options, prefs = o.prefs(), side = on ? edge ?? prefs.deskPetEdge : prefs.deskPetEdge;
  if (prefs.deskPetMini === on) return;
  hideBubble();
  stopFlying();
  const size = petWindowSize(prefs.deskPetScale), from = pet.getBounds(), work = screen.getDisplayMatching(from).workArea;
  const at = prefs.deskPetPos ?? anchorOf(from);
  const to = on ? miniBounds(at, size, work, side) : petBounds(leaveAnchor(side, at, work), size, work);
  if (!on) { o.saveMini(false); pushDeskPet(true); }
  const done = () => { o.savePos(anchorOf(to)); if (on) o.saveMini(true, side); else sendEvent({ type: "landed" }); placePet(); syncInputMonitor(); pushDeskPet(true); };
  if (OFFSCREEN()) { done(); return; }
  sendEvent({ type: "fly" });
  const start = Date.now(), ms = 520, arc = side === "top" ? 0 : Math.round(size.height * 0.6);
  flyTimer = setInterval(() => {
    if (!pet || pet.isDestroyed()) { stopFlying(); return; }
    const u = Math.min(1, (Date.now() - start) / ms), point = jumpPoint(from, to, u, arc);
    pet.setBounds({ ...point, width: size.width, height: size.height });
    if (u >= 1) { stopFlying(); done(); }
  }, 16);
}

export function deskPetClick() { toggleBubble("quota"); }

export function deskPetMenu() {
  if (!pet || pet.isDestroyed() || !options) return;
  const o = options;
  const edges: [PetEdge, string][] = [["left", tr("贴到屏幕左边")], ["right", tr("贴到屏幕右边")], ["top", tr("倒挂在屏幕上边")], ["bottom", tr("藏到屏幕下边")]];
  const prefs = o.prefs();
  const builtInStyleLabels: Record<DeskStyle, string> = {
    white: tr("极简纯白"),
    obsidian: tr("曜石黑"),
    esports: tr("电竞 RGB"),
    apple: tr("苹果银白"),
    cyber: tr("未来悬浮"),
  };
  const customDeskStyles = prefs.deskPetDesk !== false ? listDeskPacks() : [];
  const styleSubmenu = [
    ...DESK_STYLES.map((styleId) => ({
      label: builtInStyleLabels[styleId],
      type: "radio" as const,
      checked: (prefs.deskPetDeskStyle || "white") === styleId,
      click: () => o.savePrefs?.({ deskPetDeskStyle: styleId }),
    })),
    ...(customDeskStyles.length ? [
      { type: "separator" as const },
      ...customDeskStyles.map((item) => ({
        label: item.name,
        type: "radio" as const,
        checked: prefs.deskPetDeskStyle === item.id,
        click: () => o.savePrefs?.({ deskPetDeskStyle: item.id }),
      })),
    ] : []),
  ];
  const petOutfits = DESK_PET_OUTFITS_ENABLED && PACK_ID.test(prefs.deskPetKind) ? listPetOutfits(prefs.deskPetKind) : [];
  const activeOutfit = DESK_PET_OUTFITS_ENABLED && PACK_ID.test(prefs.deskPetKind) ? (prefs.deskPetOutfits?.[prefs.deskPetKind] || "") : "";
  const pickOutfit = (outfitId: string) => {
    const next = { ...(o.prefs().deskPetOutfits || {}) };
    if (outfitId) next[prefs.deskPetKind] = outfitId;
    else delete next[prefs.deskPetKind];
    o.savePrefs?.({ deskPetOutfits: next });
  };
  const outfitSubmenu = [
    { label: tr("默认"), type: "radio" as const, checked: !activeOutfit, click: () => pickOutfit("") },
    ...(petOutfits.length ? [
      { type: "separator" as const },
      ...petOutfits.map((item) => ({
        label: item.name,
        type: "radio" as const,
        checked: activeOutfit === item.id,
        click: () => pickOutfit(item.id),
      })),
    ] : []),
  ];
  const menu = Menu.buildFromTemplate([
    { label: tr("查看额度"), click: () => openDeskPetBubble("quota") },
    { label: tr("查看任务"), click: () => openDeskPetBubble("tasks") },
    { label: tr("立即刷新"), click: () => o.refresh() },
    { type: "separator" },
    ...(o.savePrefs ? [
      { label: tr("键鼠互动桌面"), type: "checkbox" as const, checked: prefs.deskPetDesk !== false, click: () => o.savePrefs?.({ deskPetDesk: prefs.deskPetDesk === false }) },
      ...(prefs.deskPetDesk !== false ? [
        { label: tr("键鼠样式"), submenu: styleSubmenu },
        ...(petOutfits.length ? [{ label: tr("服装"), submenu: outfitSubmenu }] : []),
        { label: tr("隐私捂眼"), type: "checkbox" as const, checked: prefs.deskPetPrivacy === true, click: () => o.savePrefs?.({ deskPetPrivacy: !prefs.deskPetPrivacy }) },
      ] : (petOutfits.length ? [{ label: tr("服装"), submenu: outfitSubmenu }] : [])),
      { type: "separator" as const },
    ] : []),
    prefs.deskPetMini
      ? { label: tr("退出极简模式"), click: () => setDeskPetMini(false) }
      : { label: tr("极简模式"), submenu: edges.map(([edge, label]) => ({ label, click: () => setDeskPetMini(true, edge) })) },
    { label: tr("桌宠设置"), click: () => o.openSettings() },
    { label: tr("打开 TokenPulse"), click: () => o.openMain() },
    { type: "separator" },
    { label: tr("隐藏桌宠"), click: () => o.hide() },
  ]);
  menuOpen = true;
  syncTopmostHelper(false);
  menu.popup({ window: pet, callback: () => { menuOpen = false; keepOnTop(); } });
}

/** 把宠物放回主屏右下角（找不到宠物的时候用）。 */
export function resetDeskPetPosition() {
  if (!options) return;
  stopFlying();
  options.savePos(null);
  if (options.prefs().deskPetMini) options.saveMini(false);
  placePet();
  syncInputMonitor();
  pushDeskPet(true);
}

/* ---------------- 对话气泡 ---------------- */

function bubbleVisible() { return !!bubble && !bubble.isDestroyed() && bubble.isVisible(); }

function placeBubble() {
  if (!bubble || bubble.isDestroyed() || !pet || pet.isDestroyed()) return;
  const real = pet.getBounds(), work = screen.getDisplayMatching(real).workArea, sprite = spriteSize(), prefs = options?.prefs();
  // 极简模式：宠物只露出一截，气泡对着露出来的那截（气泡按「宠物画在 bounds 的底边中间」摆）
  const box = prefs?.deskPetMini ? miniSpriteBox(prefs.deskPetEdge, real, work, sprite) : null;
  const bounds = box ? { x: box.x + Math.round((box.width - real.width) / 2), y: box.y + box.height - real.height, width: real.width, height: real.height } : real;
  const place = bubbleBounds(bounds, sprite, bubbleBox, work, petHead && { x: real.x + petHead.x, y: real.y + petHead.y });
  const moved = !bubblePlace || bubblePlace.side !== place.side || bubblePlace.at !== place.at;
  bubblePlace = place;
  bubble.setBounds(OFFSCREEN() ? { x: -20000, y: -21000, width: place.width, height: place.height } : { x: place.x, y: place.y, width: place.width, height: place.height });
  if (moved) pushBubble();
}

const BUBBLE_CHILDREN_MAX = 16;
function brief(task: AgentTask): TaskBrief {
  const children = (task.children ?? [])
    .filter((child) => child.status !== "idle")
    .slice(0, BUBBLE_CHILDREN_MAX)
    .map((child): TaskChildBrief => ({
      key: child.key,
      name: child.name,
      status: child.status,
      ...(child.tool ? { tool: child.tool } : {}),
      ...(child.ask ? { asking: true } : {}),
      ...(child.swarm ? { swarm: true } : {}),
    }));
  return {
    key: task.key, kind: task.kind, agent: task.agent, title: task.title, project: task.project,
    status: task.status, tool: task.tool, since: task.since, doneAt: task.doneAt, asking: !!task.ask,
    ...(task.ask?.questions[0]?.question ? { question: task.ask.questions[0].question } : {}),
    ...(task.subagents ? { subagents: task.subagents } : {}),
    ...(task.swarm ? { swarm: true } : {}),
    ...(task.swarmTitle ? { swarmTitle: task.swarmTitle } : {}),
    ...(children.length ? { children } : {}),
  };
}
function bubbleWindow(window: Account["five"]): BubbleWindow | null {
  return window ? { used: clamp(window.used, 0, 100), resetAt: window.resetAt ?? 0, high: window.pressure === "high" } : null;
}
function bubblePools(account: Account | undefined, summaries: PetQuotaPoolSummary[] | undefined): BubblePool[] | undefined {
  if (!account?.pools || account.pools.length <= 1) return undefined;
  const byId = new Map((summaries ?? []).map((item) => [item.id, item]));
  const list: BubblePool[] = [];
  for (const pool of account.pools) {
    const five = bubbleWindow(pool.five);
    const week = bubbleWindow(pool.week);
    if (!five && !week) continue;
    const sum = byId.get(pool.id);
    const usedMax = Math.max(five?.used ?? 0, week?.used ?? 0);
    const left = sum ? sum.quota : Math.round(100 - usedMax);
    const mood: PetMood = sum ? sum.mood : left <= 0 ? "empty" : (five?.high || week?.high || left < 15) ? "tight" : "ok";
    list.push({ id: pool.id, label: pool.label, quota: left, mood, five, week });
  }
  return list.length > 1 ? list : undefined;
}
export function deskPetBubbleData(): DeskPetBubbleData | null {
  if (!options) return null;
  const prefs = options.prefs();
  const accounts = allPetAccounts();
  const using = prefs.deskPetAccount ? undefined : petUsing();
  const account = pickPetAccount(accounts, prefs.deskPetAccount, using);
  const quota = petQuota({ accounts }, prefs.deskPetAccount, options.title, using);
  const pools = bubblePools(account, quota.pools);
  return {
    now: Date.now(), theme: prefs.theme, view: bubbleView, opened: bubbleOpened,
    place: { side: bubblePlace?.side ?? "down", at: bubblePlace?.at ?? Math.round(bubbleBox.width / 2) },
    account: account ? { kind: account.kind, name: options.title(account), plan: account.plan ?? "", checkedAt: account.lastCheckedAt ?? account.lastSampleAt ?? 0, ...(account.quiet ? { quiet: true } : {}), five: bubbleWindow(account.five), week: bubbleWindow(account.week), ...(pools ? { pools } : {}) } : null,
    quota: quota.quota, mood: quota.mood, ...(quota.pools ? { pools: quota.pools } : {}),
    tasks: { running: (activity?.running ?? []).map(brief), recent: (activity?.recent ?? []).map(brief) }, scanned: !!activity,
  };
}
let bubbleSent = { json: "", at: 0 };
/** 把气泡要画的东西发过去。changedOnly：扫描完顺手更新的，内容没变、离上次不到 4 秒就不发（扫描现在可能一秒一次）。 */
function pushBubble(changedOnly = false) {
  if (!bubble || bubble.isDestroyed() || bubble.webContents.isDestroyed()) return;
  const data = deskPetBubbleData(), json = JSON.stringify({ ...data, now: 0 }), now = Date.now();
  if (changedOnly && json === bubbleSent.json && now - bubbleSent.at < SCAN_EVERY_MS) return;
  bubbleSent = { json, at: now };
  bubble.webContents.send("desk-pet-bubble", data);
}

/** 右键菜单「查看额度」「查看任务」：打开气泡，开着就换到那一页。 */
export function openDeskPetBubble(view: BubbleView) { toggleBubble(view, true); }

/** 点宠物：开着就收起，收着就打开。从右键菜单来的（open）只打开；开着别的那页就换过去。 */
function toggleBubble(view: BubbleView, open = false) {
  if (!options || !pet || pet.isDestroyed()) return;
  if (bubbleVisible()) {
    if (open && bubbleView !== view) { bubbleView = view; bubbleOpened++; pushBubble(); }
    else if (!open) hideBubble();
    return;
  }
  if (!open && Date.now() - bubbleHiddenAt < 300) return;
  if (bubbleTimer) { clearTimeout(bubbleTimer); bubbleTimer = null; }
  bubbleView = view; bubbleOpened++;
  const fresh = !bubble || bubble.isDestroyed();
  if (!fresh && !bubbleReady) {
    if (!open && bubbleWantOpen) { hideBubble(); return; }
    bubbleWantOpen = true;
    return;
  }
  bubbleWantOpen = true;
  if (fresh) {
    const next = new BrowserWindow({
      width: bubbleBox.width, height: bubbleBox.height, show: false, frame: false, transparent: true, backgroundColor: "#00000000", hasShadow: false,
      resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, alwaysOnTop: true, title: "TokenPulse",
      webPreferences: { preload: options.preload, contextIsolation: true, nodeIntegration: false, spellcheck: false },
    });
    next.setMenuBarVisibility(false);
    next.loadFile(path.join(__dirname, "..", "..", "renderer", "desk-pet-bubble.html"), { query: { theme: options.prefs().theme } });
    next.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    // 点宠物会先让气泡失焦：记下时间，紧接着的那一下点击是要关，不是再打开
    // 自己 hide() 也会触发 blur，而且在 Windows 上会晚一点到、那时 isVisible() 还是 true：按自己记的「开着」判断
    next.on("blur", () => { if (bubbleShown) { bubbleHiddenAt = Date.now(); hideBubble(); } });
    next.on("closed", () => { if (bubble === next) { bubble = null; bubblePlace = null; bubbleShown = false; bubbleReady = false; bubbleWantOpen = false; } });
    bubble = next;
    bubbleReady = false;
  }
  const target = bubble!;
  const show = () => {
    if (target.isDestroyed() || bubble !== target) return;
    bubbleReady = true;
    if (!bubbleWantOpen || drag || flyTimer) return;
    placeBubble(); pushBubble();
    target.setAlwaysOnTop(true, TOP_LEVEL, 2);
    target.show(); target.focus(); bubbleShown = true;
    syncTopmostHelper(false);
    sendEvent({ type: "bubble", open: true });
  };
  if (fresh) target.once("ready-to-show", show); else show();
}

export function hideBubble() {
  bubbleWantOpen = false;
  if (!bubble || bubble.isDestroyed()) return;
  if (!bubble.isVisible()) {
    bubbleShown = false;
    return;
  }
  bubbleShown = false;
  bubble.hide();
  syncTopmostHelper(false);
  sendEvent({ type: "bubble", open: false });
  if (bubbleTimer) clearTimeout(bubbleTimer);
  bubbleTimer = setTimeout(() => { if (bubble && !bubble.isDestroyed() && !bubble.isVisible()) bubble.destroy(); }, BUBBLE_DESTROY_MS);
}

/** 页面量好的气泡大小（不含描边和尾巴）。 */
export function resizeDeskPetBubble(width: number, height: number) {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return;
  const next = { width: clamp(Math.round(width), 120, 420), height: clamp(Math.round(height), 40, 700) };
  if (next.width === bubbleBox.width && next.height === bubbleBox.height) return;
  bubbleBox = next;
  if (bubble && !bubble.isDestroyed()) placeBubble();
}

export function deskPetBubbleAction(action: unknown, value?: unknown) {
  if (!options) return;
  if (action === "close") hideBubble();
  else if (action === "sessions" && (value == null || (typeof value === "string" && value.length < 300))) {
    hideBubble();
    const pick = typeof value === "string" && value.trim() ? value.trim() : "";
    options.openMain(pick ? { page: "sessions", pick } : { page: "sessions" });
  }
}

/** 快照更新时：宠物和开着的气泡都跟着更新。 */
export function deskPetSnapshotChanged() {
  pushDeskPet();
  if (bubbleVisible()) pushBubble();
}

/* ---------------- 问题卡片 ---------------- */

const askKey = (task: AgentTask) => `${task.key}|${task.ask?.id ?? ""}`;
function asking() { return (activity?.running ?? []).filter((task) => task.ask).sort((a, b) => b.ask!.at - a.ask!.at); }

const askWork = () => (pet && !pet.isDestroyed() ? screen.getDisplayMatching(pet.getBounds()) : screen.getPrimaryDisplay()).workArea;

export function deskPetAskData(): DeskPetAskData | null {
  if (!options) return null;
  const list = asking().filter((task) => !dismissed.has(askKey(task)));
  return {
    now: Date.now(), theme: options.prefs().theme, more: Math.max(0, list.length - ASK_CARDS), maxHeight: askMaxHeight(askWork()),
    cards: list.slice(0, ASK_CARDS).map((task) => ({ key: task.key, kind: task.kind, agent: task.agent, title: task.title, project: task.project, ask: task.ask! })),
  };
}

/** 卡片挨着宠物所在的屏幕右下角；宠物（画出来的那块，极简模式下是露出来的那截附近）在那儿就让开。 */
function placeAsk() {
  if (!askWin || askWin.isDestroyed() || !pet || pet.isDestroyed()) return;
  if (OFFSCREEN()) { askWin.setBounds({ x: -20000, y: -22000, ...askBox }); return; }
  const real = pet.getBounds(), work = screen.getDisplayMatching(real).workArea, sprite = spriteSize(), prefs = options?.prefs();
  // 从窗口顶边算起：头顶的额度标签也让开
  const avoid = prefs?.deskPetMini ? miniSpriteBox(prefs.deskPetEdge, real, work, sprite)
    : { x: Math.round(real.x + (real.width - sprite.width) / 2), y: real.y, width: sprite.width, height: real.height };
  askWin.setBounds(askBounds(askBox, work, avoid));
}

/** 扫描、设置变了：有没回答的提问就开卡片、更新内容；都回答了（或都点了知道了）就关掉。 */
function syncAsk(force = false) {
  if (!options || !pet || pet.isDestroyed()) return;
  // 回答过的提问不会再回来：「知道了」只记还在等的
  const live = new Set(asking().map(askKey));
  for (const key of dismissed) if (!live.has(key)) dismissed.delete(key);
  const data = options.prefs().deskPetAsk ? deskPetAskData() : null;
  if (!data || !data.cards.length) { closeAsk(); return; }
  const json = JSON.stringify({ ...data, now: 0 });
  if (askWin && !askWin.isDestroyed()) {
    if (force || json !== lastAsk) { lastAsk = json; askWin.webContents.send("desk-pet-ask", data); }
    return;
  }
  lastAsk = json;
  const next = new BrowserWindow({
    ...askBox, show: false, frame: false, transparent: true, backgroundColor: "#00000000", hasShadow: false,
    resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, focusable: false, alwaysOnTop: true, title: "TokenPulse",
    webPreferences: { preload: options.preload, contextIsolation: true, nodeIntegration: false, spellcheck: false },
  });
  askWin = next; askPainted = askSized = false;
  next.setMenuBarVisibility(false);
  next.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  next.loadFile(path.join(__dirname, "..", "..", "renderer", "desk-pet-ask.html"), { query: { theme: options.prefs().theme } });
  next.once("ready-to-show", () => { if (askWin !== next) return; askPainted = true; showAsk(); });
  next.on("closed", () => { if (askWin === next) { askWin = null; lastAsk = ""; syncTopmostHelper(false); } });
  placeAsk();
}

/** 页面画好、量好大小以后才显示：先显示再改大小会闪一下没画全的卡片。 */
function showAsk() {
  if (!askWin || askWin.isDestroyed() || askWin.isVisible() || !askPainted || !askSized) return;
  placeAsk(); askWin.setAlwaysOnTop(true, TOP_LEVEL, 2); askWin.showInactive(); syncTopmostHelper(true);
}

function closeAsk() {
  if (askWin && !askWin.isDestroyed()) askWin.destroy();
  askWin = null; lastAsk = "";
}

/** 页面量好的卡片大小（含投影）。 */
export function resizeDeskPetAsk(width: number, height: number) {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return;
  const next = { width: clamp(Math.round(width), 200, 420), height: clamp(Math.round(height), 40, askMaxHeight(askWork())) };
  askSized = true;
  if (next.width !== askBox.width || next.height !== askBox.height) { askBox = next; placeAsk(); }
  showAsk();
}

/** 卡片上的按钮：dismiss 收起一个提问（value = 任务 key|调用 id），dismiss-all 全部收起，sessions 打开会话管理。 */
export function deskPetAskAction(action: unknown, value?: unknown) {
  if (!options) return;
  if (action === "dismiss" && typeof value === "string" && value.length < 600) { dismissed.add(value); syncAsk(true); }
  else if (action === "dismiss-all") { for (const task of asking()) dismissed.add(askKey(task)); syncAsk(true); }
  else if (action === "sessions") options.openMain({ page: "sessions" });
}

export function destroyDeskPet() {
  stopTimers();
  if (bubbleTimer) { clearTimeout(bubbleTimer); bubbleTimer = null; }
  if (bubble && !bubble.isDestroyed()) bubble.destroy();
  if (pet && !pet.isDestroyed()) pet.destroy();
  closeAsk(); dismissed.clear();
  bubble = pet = null; bubbleShown = false; bubbleReady = false; bubbleWantOpen = false; menuOpen = false;
  activity = null; scanner = null; lastView = ""; lastCursor = ""; lastQuota = null; lastKind = ""; lastDeskStyle = ""; interactive = false; bubblePlace = null; bubbleSent = { json: "", at: 0 };
}

export function deskPetWindows() { return { pet, bubble, ask: askWin }; }
