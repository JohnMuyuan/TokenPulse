import type { Snapshot } from "./report";
import type { WindowReport } from "./quota-monitor";
import type { ActivityState } from "./agent-activity";
import { SOUND_KINDS, type SoundKind } from "./pet-sound-file";

/*
 * 桌宠（0.3.61）里不碰窗口的部分：设置项、宠物跟哪份额度、该干活还是睡觉、窗口和对话气泡放在哪。
 * 窗口本身在 main/desk-pet.ts。
 */

type Rect = { x: number; y: number; width: number; height: number };

export const PET_KINDS = ["squirrel", "hamster", "octopus"] as const;
export const PET_SCALES = [1, 2, 3] as const;
export const PET_SCALE_MIN = 1;
export const PET_SCALE_MAX = 8;
export const PET_SCALE_STEP = 0.25;
export const PET_EDGES = ["left", "right", "top", "bottom"] as const;
export const DESK_STYLES = ["white", "obsidian", "esports", "apple", "cyber"] as const;
export type DeskStyle = typeof DESK_STYLES[number];
export type PetEdge = typeof PET_EDGES[number];
export type DeskPetPrefs = {
  /** 显示桌宠。默认关。 */
  deskPet: boolean;
  /** squirrel / hamster / octopus，或导入的自定义宠物 id（pet-xxxxxxxx）。 */
  deskPetKind: string;
  /** 显示放大倍数：1 到 8（步进 0.25，默认 2，对应 144 × 112）。 */
  deskPetScale: number;
  /** 不透明度，30 到 100。 */
  deskPetOpacity: number;
  deskPetOnTop: boolean;
  /** 额度跟哪个账号；空 = 跟着正在用的账号（见 pickPetAccount）。 */
  deskPetAccount: string;
  /** 空闲时随机做小动作。 */
  deskPetFidget: boolean;
  /** 自定义宠物旁边显示额度和任务数的小标签。 */
  deskPetBadge: boolean;
  /** 宠物脚下中点的屏幕坐标；null = 主屏右下角。 */
  deskPetPos: { x: number; y: number } | null;
  /** 极简模式：躲在屏幕边后面探头（贴左右边时位置只看 deskPetPos 的高度，贴上下边时只看横向位置）。 */
  deskPetMini: boolean;
  /** 极简模式贴哪条边：left / right / top（倒挂着）/ bottom。 */
  deskPetEdge: PetEdge;
  /** 任务做完、在问你、出错停下、可能在等你、额度用完时响一声提示音。 */
  deskPetSound: boolean;
  /** 提示音音量，0 到 100。 */
  deskPetVolume: number;
  /** 单独关掉的几种提示音（SOUND_KINDS 里的）。 */
  deskPetMute: SoundKind[];
  /** Agent 问你问题（选择题、计划等你批准）时，在屏幕右下角弹出问题卡片。 */
  deskPetAsk: boolean;
  /**
   * 动画帧率上限（每秒几帧）：30 / 60 / 120。主题宠物的 CSS 动画不限帧时跟着显示器刷新率画，
   * 高刷屏（300 Hz）上透明置顶窗口每秒重画几百次，鼠标会一顿一顿的（2026-11-09）。默认 30。
   */
  deskPetFps: number;
  /** 键鼠互动桌面：在宠物面前显示极简像素键盘与鼠标，跟随打字飘字母、鼠标同向移动，输入密码时自动捂眼。默认开。 */
  deskPetDesk: boolean;
  /** 键鼠样式：white / obsidian / esports / apple / cyber，或导入的自定义样式 id（desk-xxxxxxxx）。 */
  deskPetDeskStyle: string;
  /** 隐私捂眼模式：手动让桌宠捂住眼睛、不显示真实按键字母（兜底终端等系统未标记为密码框的场景）。默认关。 */
  deskPetPrivacy: boolean;
  /** 前台是管理员权限的程序（原神等）时也响应键鼠：监听进程以管理员身份运行。默认关。 */
  deskPetAdminInput: boolean;
  /** 每只自定义宠物当前穿戴的服装 ID 映射（pet-xxxxxxxx -> outfitId）；缺省或空表示默认外观。 */
  deskPetOutfits: Record<string, string>;
};
export const PET_FPS = [30, 60, 120] as const;
export const DESK_PET_DEFAULTS: DeskPetPrefs = { deskPet: false, deskPetKind: "squirrel", deskPetScale: 2, deskPetOpacity: 100, deskPetOnTop: true, deskPetAccount: "", deskPetFidget: true, deskPetBadge: true, deskPetPos: null, deskPetMini: false, deskPetEdge: "right", deskPetSound: true, deskPetVolume: 70, deskPetMute: [], deskPetAsk: true, deskPetFps: 30, deskPetDesk: true, deskPetDeskStyle: "white", deskPetPrivacy: false, deskPetAdminInput: false, deskPetOutfits: {} };

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
export const PACK_ID = /^pet-[a-f0-9]{8}$/;
export const DESK_PACK_ID = /^desk-[a-f0-9]{8}$/;
export const OUTFIT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
/**
 * 多重换装功能总开关（暂缓上线，默认关闭）。
 * 关闭时：隐藏设置页服装区与右键「服装」菜单，主进程 IPC 拒绝读写服装并始终按默认外观下发，
 * 保留既有 config.json 中的 deskPetOutfits 归一化与底层校验/存储/热换装代码及单测。
 * 后续恢复时仅需改为 true（并同步更新 scripts/test-desk-pet.cjs 断言），设计说明见 HANDOFF.md。
 */
export const DESK_PET_OUTFITS_ENABLED = false;

/** 设置页送来的值收成合法的；不认识的字段不动。 */
export function normalizeDeskPet(patch: Record<string, unknown>): Partial<DeskPetPrefs> {
  const out: Partial<DeskPetPrefs> = {};
  if ("deskPet" in patch) out.deskPet = patch.deskPet === true;
  if ("deskPetKind" in patch) { const kind = patch.deskPetKind; out.deskPetKind = typeof kind === "string" && ((PET_KINDS as readonly string[]).includes(kind) || PACK_ID.test(kind)) ? kind : DESK_PET_DEFAULTS.deskPetKind; }
  if ("deskPetScale" in patch) {
    const raw = typeof patch.deskPetScale === "boolean" || patch.deskPetScale === null || patch.deskPetScale === "" ? NaN : Number(patch.deskPetScale);
    out.deskPetScale = Number.isFinite(raw) && raw >= PET_SCALE_MIN && raw <= PET_SCALE_MAX
      ? Math.round(raw / PET_SCALE_STEP) * PET_SCALE_STEP
      : DESK_PET_DEFAULTS.deskPetScale;
  }
  if ("deskPetOpacity" in patch) { const value = Math.round(Number(patch.deskPetOpacity)); out.deskPetOpacity = Number.isFinite(value) ? clamp(value, 30, 100) : 100; }
  if ("deskPetOnTop" in patch) out.deskPetOnTop = patch.deskPetOnTop !== false;
  if ("deskPetAccount" in patch) out.deskPetAccount = typeof patch.deskPetAccount === "string" && patch.deskPetAccount.length <= 400 ? patch.deskPetAccount : "";
  if ("deskPetFidget" in patch) out.deskPetFidget = patch.deskPetFidget !== false;
  if ("deskPetBadge" in patch) out.deskPetBadge = patch.deskPetBadge !== false;
  if ("deskPetMini" in patch) out.deskPetMini = patch.deskPetMini === true;
  if ("deskPetEdge" in patch) out.deskPetEdge = (PET_EDGES as readonly unknown[]).includes(patch.deskPetEdge) ? patch.deskPetEdge as PetEdge : DESK_PET_DEFAULTS.deskPetEdge;
  if ("deskPetSound" in patch) out.deskPetSound = patch.deskPetSound !== false;
  if ("deskPetVolume" in patch) { const value = Math.round(Number(patch.deskPetVolume)); out.deskPetVolume = Number.isFinite(value) ? clamp(value, 0, 100) : DESK_PET_DEFAULTS.deskPetVolume; }
  if ("deskPetMute" in patch) out.deskPetMute = Array.isArray(patch.deskPetMute) ? SOUND_KINDS.filter((kind) => (patch.deskPetMute as unknown[]).includes(kind)) : [];
  if ("deskPetAsk" in patch) out.deskPetAsk = patch.deskPetAsk !== false;
  if ("deskPetFps" in patch) { const fps = Number(patch.deskPetFps); out.deskPetFps = (PET_FPS as readonly number[]).includes(fps) ? fps : DESK_PET_DEFAULTS.deskPetFps; }
  if ("deskPetDesk" in patch) out.deskPetDesk = patch.deskPetDesk !== false;
  if ("deskPetDeskStyle" in patch) { const style = patch.deskPetDeskStyle; out.deskPetDeskStyle = typeof style === "string" && ((DESK_STYLES as readonly string[]).includes(style) || DESK_PACK_ID.test(style)) ? style : DESK_PET_DEFAULTS.deskPetDeskStyle; }
  if ("deskPetPrivacy" in patch) out.deskPetPrivacy = patch.deskPetPrivacy === true;
  if ("deskPetAdminInput" in patch) out.deskPetAdminInput = patch.deskPetAdminInput === true;
  if ("deskPetOutfits" in patch) {
    const raw = patch.deskPetOutfits && typeof patch.deskPetOutfits === "object" && !Array.isArray(patch.deskPetOutfits)
      ? patch.deskPetOutfits as Record<string, unknown>
      : {};
    const map: Record<string, string> = {};
    let count = 0;
    for (const [petId, outfitId] of Object.entries(raw)) {
      if (count >= 64 || !PACK_ID.test(petId)) continue;
      if (typeof outfitId === "string" && OUTFIT_ID.test(outfitId)) {
        map[petId] = outfitId;
        count++;
      }
    }
    out.deskPetOutfits = map;
  }
  if ("deskPetPos" in patch) {
    const pos = patch.deskPetPos as { x?: unknown; y?: unknown } | null;
    const x = Number(pos?.x), y = Number(pos?.y);
    out.deskPetPos = pos && Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) < 100_000 && Math.abs(y) < 100_000 ? { x: Math.round(x), y: Math.round(y) } : null;
  }
  return out;
}

type Account = Snapshot["accounts"][number];
export type PetAccountKind = Account["kind"] | "antigravity";
export type PetQuotaWindow = Pick<WindowReport, "used" | "resetAt" | "etaAt" | "pressure" | "elapsedH" | "leftH" | "projectedAtReset" | "ratePerH">;
export type PetQuotaPool = {
  /** 额度池标识（如 pool:gemini、pool:3p）。 */
  id: string;
  /** 简洁池名（如 Gemini、Claude / GPT）。 */
  label: string;
  five: PetQuotaWindow | null;
  week: PetQuotaWindow | null;
};
export type PetAccount = {
  kind: PetAccountKind;
  accountId?: string;
  key?: string;
  displayName?: string;
  plan?: string;
  lastCheckedAt?: number;
  lastSampleAt?: number;
  quiet?: boolean;
  five: PetQuotaWindow | null;
  week: PetQuotaWindow | null;
  /** 拥有多个独立额度池的账号（如 Antigravity 的 Gemini 与 Claude / GPT）携带各池独立窗口。 */
  pools?: PetQuotaPool[];
};
export type PetMood = "ok" | "tight" | "empty";
/** 一个额度窗口还剩多少（百分比）和它自己的松紧。 */
export type PetWindowLeft = { id: "five" | "week"; left: number; mood: PetMood };
export type PetQuotaPoolSummary = { id: string; label: string; quota: number; mood: PetMood; windows: PetWindowLeft[] };
export type PetQuota = { quota: number | null; mood: PetMood; account: string; accountId: string; windows?: PetWindowLeft[]; pools?: PetQuotaPoolSummary[] };
export const accountKey = (account: Pick<PetAccount, "key" | "accountId" | "kind">) => account.key || account.accountId || account.kind;

/**
 * 现在在用哪个工具、各家 CLI / 本地客户端当前登录的是哪个账号（账号 id，和额度报告的 accountId 对得上）。
 * kinds 按优先顺序：有任务在跑的工具在前，然后是刚做完任务的、再之前用过的。
 */
export type PetUsing = { kinds: PetAccountKind[]; current: Partial<Record<PetAccountKind, string>> };

/**
 * 宠物跟哪个账号：指定了就用指定的；没指定（或指定的没有额度数据）跟着正在用的——
 * 按 kinds 的顺序找那家当前登录的账号，没登录的取那家第一个；都不知道就用排第一的账号（也优先它那家当前登录的）。
 */
export function pickPetAccount(accounts: PetAccount[], pick: string, using: PetUsing = { kinds: [], current: {} }): PetAccount | undefined {
  const list = accounts.filter((account) => account.five || account.week || account.pools?.some((pool) => pool.five || pool.week));
  const chosen = pick ? list.find((item) => accountKey(item) === pick) : undefined;
  if (chosen) return chosen;
  const ofKind = (kind: PetAccountKind) => list.find((item) => item.kind === kind && !!using.current[kind] && item.accountId === using.current[kind]) ?? list.find((item) => item.kind === kind);
  for (const kind of using.kinds) { const hit = ofKind(kind); if (hit) return hit; }
  return list[0] ? ofKind(list[0].kind) : undefined;
}

/** 5 小时、周额度各剩多少；账号没有的那个窗口不出现。 */
function windowsLeft(five: PetQuotaWindow | null, week: PetQuotaWindow | null): PetWindowLeft[] {
  const out: PetWindowLeft[] = [];
  for (const [id, item] of [["five", five], ["week", week]] as const) {
    if (!item) continue;
    const left = Math.round(100 - clamp(item.used, 0, 100));
    out.push({ id, left, mood: left <= 0 ? "empty" : item.pressure === "high" || left < 15 ? "tight" : "ok" });
  }
  return out;
}

function summarizeWindows(five: PetQuotaWindow | null, week: PetQuotaWindow | null): { quota: number; mood: PetMood } | null {
  const windows = [five, week].filter((item): item is NonNullable<typeof item> => !!item);
  if (!windows.length) return null;
  const quota = Math.round(100 - Math.max(...windows.map((item) => clamp(item.used, 0, 100))));
  const mood: PetMood = quota <= 0 ? "empty" : windows.some((item) => item.pressure === "high") || quota < 15 ? "tight" : "ok";
  return { quota, mood };
}

/**
 * 宠物跟的额度。单池账号取两个窗口里用得多的那个；多独立额度池账号（如 Antigravity 的 Gemini 与 Claude / GPT）
 * 各自保留独立剩余与状态，整体剩余取可用最多的池子，仅所有池子均耗尽时才判 empty。
 */
export function petQuota(snapshot: { accounts?: PetAccount[] } | null, pick: string, title: (account: PetAccount) => string, using?: PetUsing): PetQuota {
  const account = pickPetAccount(snapshot?.accounts ?? [], pick, using);
  if (!account) return { quota: null, mood: "ok", account: "", accountId: "" };
  const rawPools = Array.isArray(account.pools) ? account.pools : [];
  if (rawPools.length > 1) {
    const pools: PetQuotaPoolSummary[] = [];
    for (const pool of rawPools) {
      const summary = summarizeWindows(pool.five, pool.week);
      if (summary) pools.push({ id: pool.id, label: pool.label, quota: summary.quota, mood: summary.mood, windows: windowsLeft(pool.five, pool.week) });
    }
    if (pools.length > 1) {
      const quota = Math.max(...pools.map((item) => item.quota));
      const mood: PetMood = pools.every((item) => item.mood === "empty")
        ? "empty"
        : pools.some((item) => item.mood === "ok")
          ? "ok"
          : "tight";
      return { quota, mood, account: title(account), accountId: accountKey(account), pools };
    }
  }
  const summary = summarizeWindows(account.five, account.week);
  if (!summary) return { quota: null, mood: "ok", account: "", accountId: "" };
  return { quota: summary.quota, mood: summary.mood, account: title(account), accountId: accountKey(account), windows: windowsLeft(account.five, account.week) };
}

/** 电脑这么久没人动、也没有任务在跑：宠物去睡觉。 */
export const SLEEP_AFTER_SECONDS = 5 * 60;
export function petMode(activity: ActivityState | null, idleSeconds: number): "idle" | "work" | "sleep" {
  if (activity?.running.length) return "work";
  return idleSeconds >= SLEEP_AFTER_SECONDS ? "sleep" : "idle";
}

/**
 * 在跑的任务这会儿在干嘛（宠物分开表现）：有一个在跑工具就算 tool（打字），都在想就是 thinking，剩下的都在等你就是 waiting。
 * 没有任务在跑返回 null。
 */
export function petPhase(activity: ActivityState | null): "thinking" | "tool" | "waiting" | null {
  const running = activity?.running ?? [];
  for (const status of ["tool", "thinking", "waiting"] as const) if (running.some((task) => task.status === status)) return status;
  return null;
}

export const GRID = { width: 72, height: 56 };
/** 宠物上方留给悬停提示的高度。 */
const HINT_SPACE = 30;
export function petWindowSize(scale: number) {
  return { width: Math.max(Math.round(GRID.width * scale) + 24, 240), height: Math.round(GRID.height * scale) + HINT_SPACE };
}
/** 拖动时想被拎着的地方：舞台（宠物画在窗口底边中间，sprite 大小）里的比例坐标，允许略超出舞台（-0.5..1.5）。 */
export type PetGrip = { x: number; y: number };
export function parseGrip(raw: unknown): PetGrip | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { x, y } = raw as Record<string, unknown>;
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (x < -0.5 || x > 1.5 || y < -0.5 || y > 1.5) return null;
  return { x, y };
}
/** grip 在窗口里的位置（光标相对窗口左上角的偏移）：舞台贴着窗口底边、水平居中。 */
export function gripOffset(size: { width: number; height: number }, sprite: { width: number; height: number }, grip: PetGrip) {
  return {
    dx: Math.round((size.width - sprite.width) / 2 + grip.x * sprite.width),
    dy: Math.round(size.height - sprite.height + grip.y * sprite.height),
  };
}
/** anchor 是宠物脚下的中点；返回窗口的位置，整个窗口留在这块屏幕的可用区域里。没有 anchor 放在右下角。 */
export function petBounds(anchor: { x: number; y: number } | null, size: { width: number; height: number }, work: Rect): Rect {
  const at = anchor ?? { x: work.x + work.width - Math.round(size.width / 2) - 12, y: work.y + work.height - 4 };
  return {
    x: clamp(Math.round(at.x - size.width / 2), work.x, work.x + work.width - size.width),
    y: clamp(Math.round(at.y - size.height), work.y, work.y + work.height - size.height),
    width: size.width, height: size.height,
  };
}
export const anchorOf = (bounds: Rect) => ({ x: Math.round(bounds.x + bounds.width / 2), y: bounds.y + bounds.height });

/*
 * 极简模式：窗口贴着屏幕可用区域的一条边，宠物像躲在屏幕边后面探头，其余在窗口（也就是屏幕边）外看不见。
 * 平时是 tuck，鼠标移上来换成 peek（桌宠窗口 desk-pet.js 照这个摆）。
 * - 右边：以脚底中点为轴往左歪 tilt 度，探出屏幕的宽度是身宽的 show 倍；左边是右边左右翻过来。
 * - 下边：从屏幕底边冒出上半身，露出身高的 show 倍。
 * - 上边：倒挂金钩，脚勾在屏幕顶边外、头朝下，露出身高的 show 倍，轻轻荡来荡去。
 * 窗口本身一直完整地在这块屏幕里：旁边如果还接着一块屏幕，也不会露到那块屏幕上去。
 */
export const MINI_POSE = { tuck: { tilt: 18, show: 0.62 }, peek: { tilt: 10, show: 0.85 } } as const;
const MINI_POSE_UPDOWN = { top: { tuck: { tilt: 0, show: 0.6 }, peek: { tilt: 0, show: 0.85 } }, bottom: { tuck: { tilt: 0, show: 0.55 }, peek: { tilt: 0, show: 0.8 } } } as const;
/** 贴 edge 这条边时的姿势（发给宠物窗口的 view.mini）。 */
export function miniPose(edge: PetEdge) {
  return { edge, ...(edge === "top" || edge === "bottom" ? MINI_POSE_UPDOWN[edge] : MINI_POSE) };
}
/** 松手时宠物离屏幕左、右、上边不到这么多（或者已经伸出去了）就贴边藏起来。 */
export const MINI_SNAP = 8;
/** 下边不一样：宠物平时就站在屏幕底边上，要往下沉进去身高的这么多才算。 */
export const MINI_SINK = 0.25;
export function miniBounds(anchor: { x: number; y: number } | null, size: { width: number; height: number }, work: Rect, edge: PetEdge = "right"): Rect {
  const normal = petBounds(anchor, size, work);
  if (edge === "left") return { ...normal, x: work.x };
  if (edge === "top") return { ...normal, y: work.y };
  if (edge === "bottom") return { ...normal, y: work.y + work.height - size.height };
  return { ...normal, x: work.x + work.width - size.width };
}
/**
 * 极简模式下宠物画面（sprite 那么大的格子）大约在哪：对话气泡对着它，问题卡片躲着它。按探出来（peek）的样子估：
 * 左右边露出大约半个画面宽；下边露出上半截；上边倒挂着，头在屏幕顶边下面一点。win 是宠物窗口。
 */
export function miniSpriteBox(edge: PetEdge, win: Rect, work: Rect, sprite: { width: number; height: number }): Rect {
  const { width, height } = sprite, middle = Math.round(win.x + (win.width - width) / 2);
  if (edge === "left") return { x: Math.round(work.x - width / 4), y: win.y + win.height - height, width, height };
  if (edge === "bottom") return { x: middle, y: Math.round(work.y + work.height - height * 0.7), width, height };
  if (edge === "top") return { x: middle, y: Math.round(work.y + height * 0.15), width, height };
  return { x: Math.round(work.x + work.width - width * 3 / 4), y: win.y + win.height - height, width, height };
}
/** 窗口放在 bounds 时，宠物伸出（或贴到）了屏幕的哪条边；好几条都是的取伸出去最多的，都没有返回 null。 */
export function edgeReached(bounds: Rect, sprite: { width: number; height: number }, work: Rect): PetEdge | null {
  const center = bounds.x + bounds.width / 2, bottom = bounds.y + bounds.height, top = bottom - sprite.height;
  const over: [PetEdge, number][] = [
    ["right", center + sprite.width / 2 - (work.x + work.width - MINI_SNAP)],
    ["left", work.x + MINI_SNAP - (center - sprite.width / 2)],
    ["top", work.y + MINI_SNAP - top],
    ["bottom", bottom - (work.y + work.height + Math.round(sprite.height * MINI_SINK))],
  ];
  let best: PetEdge | null = null, most = -1;
  for (const [edge, value] of over) if (value >= 0 && value > most) { best = edge; most = value; }
  return best;
}

/** 拖动时记下的窗口位置（t 毫秒）。 */
export type DragSample = { x: number; y: number; t: number };
const FLING_MIN = 0.6, FLING_MAX = 4;
/**
 * 松手那一刻的速度（像素 / 毫秒）：用最后一个点和它之前 40～120 毫秒的那个点算。
 * 松手前已经停了一会儿（最后一次移动离松手超过 80 毫秒）算 0：只是放下，不是甩。速度不到 FLING_MIN 也算 0。
 */
export function releaseVelocity(trail: DragSample[], now: number): { x: number; y: number } {
  const last = trail[trail.length - 1];
  if (!last || now - last.t > 80) return { x: 0, y: 0 };
  const base = [...trail].reverse().find((item) => last.t - item.t >= 40 && last.t - item.t <= 120);
  if (!base) return { x: 0, y: 0 };
  let vx = (last.x - base.x) / (last.t - base.t), vy = (last.y - base.y) / (last.t - base.t);
  const speed = Math.hypot(vx, vy);
  if (speed < FLING_MIN) return { x: 0, y: 0 };
  if (speed > FLING_MAX) { vx *= FLING_MAX / speed; vy *= FLING_MAX / speed; }
  return { x: vx, y: vy };
}
/**
 * 甩出去之后每一帧窗口在哪：每帧乘 0.9 减速，碰到屏幕可用区域的边弹回来（速度剩 45%），慢到 0.05 像素 / 毫秒停下。
 * 用力甩到哪条边（撞上时朝那边还有 0.6 像素 / 毫秒以上）：停在那条边，edge 是哪条（接着贴边藏起来）。
 * box 是窗口左上角能去的范围。
 */
export function flingPath(start: { x: number; y: number }, velocity: { x: number; y: number }, box: { minX: number; maxX: number; minY: number; maxY: number }, frameMs = 16) {
  const points: { x: number; y: number }[] = [];
  let x = clamp(start.x, box.minX, box.maxX), y = clamp(start.y, box.minY, box.maxY), vx = velocity.x, vy = velocity.y, edge: PetEdge | null = null;
  for (let i = 0; i < 150 && Math.hypot(vx, vy) >= 0.05; i++) {
    x += vx * frameMs; y += vy * frameMs;
    if (x >= box.maxX) { x = box.maxX; if (vx > 0.6) edge = "right"; vx = -vx * 0.45; }
    if (x <= box.minX) { x = box.minX; if (vx < -0.6) edge = "left"; vx = -vx * 0.45; }
    if (y >= box.maxY) { y = box.maxY; if (vy > 0.6) edge ??= "bottom"; vy = -vy * 0.45; }
    if (y <= box.minY) { y = box.minY; if (vy < -0.6) edge ??= "top"; vy = -vy * 0.45; }
    vx *= 0.9; vy *= 0.9;
    points.push({ x: Math.round(x), y: Math.round(y) });
    if (edge) break;
  }
  return { points, edge };
}
/** 进出极简模式的抛物线跳：u 从 0 到 1，中间最高处比两头的连线高 arc 像素。 */
export function jumpPoint(from: { x: number; y: number }, to: { x: number; y: number }, u: number, arc: number) {
  const k = clamp(u, 0, 1);
  return { x: Math.round(from.x + (to.x - from.x) * k), y: Math.round(from.y + (to.y - from.y) * k - arc * 4 * k * (1 - k)) };
}
/** 对话气泡外沿留给像素描边和投影的宽度、尾巴的长度（都是 CSS 像素，desk-pet-bubble.css 照这个画）。 */
export const BUBBLE_EDGE = 6, BUBBLE_TAIL = 12;
export type BubblePlace = Rect & { side: "down" | "left" | "right"; at: number };
/**
 * 对话气泡放在哪：box 是气泡本身（不含描边、尾巴）的大小。默认在宠物头顶，尾巴朝下指着宠物；
 * 上面放不下（宠物贴着屏幕顶）就放到右边，右边也放不下放左边，尾巴朝宠物。
 * head 是宠物头顶在屏幕上的位置（宠物窗口报的）：有的话尾巴停在头顶上方，不压到头发、耳朵。
 * side 是尾巴长在气泡的哪条边上（气泡在宠物右边时尾巴在左边）；at 是尾巴在窗口里的位置（down 时是 x，left / right 时是 y）。
 */
export function bubbleBounds(pet: Rect, sprite: { width: number; height: number }, box: { width: number; height: number }, work: Rect, head: { x: number; y: number } | null = null): BubblePlace {
  const M = 4;
  const left = pet.x + (pet.width - sprite.width) / 2, right = left + sprite.width, top = pet.y + pet.height - sprite.height, center = head ? head.x : left + sprite.width / 2;
  const width = Math.min(box.width + BUBBLE_EDGE * 2, work.width - M * 2), height = Math.min(box.height + BUBBLE_EDGE * 2 + BUBBLE_TAIL, work.height - M * 2);
  // 窗口底边在尾巴尖下面 BUBBLE_EDGE 像素；尾巴尖离头顶留 3 像素
  const usual = top + Math.round(sprite.height * 0.15), tipY = head ? Math.min(usual, Math.round(head.y) + BUBBLE_EDGE - 3) : usual;
  if (tipY - height >= work.y + M) {
    const x = Math.round(clamp(center - width / 2, work.x + M, work.x + work.width - width - M));
    return { x, y: Math.round(tipY - height), width, height, side: "down", at: Math.round(clamp(center - x, BUBBLE_EDGE + 12, width - BUBBLE_EDGE - 12)) };
  }
  const sideWidth = Math.min(box.width + BUBBLE_EDGE * 2 + BUBBLE_TAIL, work.width - M * 2), sideHeight = Math.min(box.height + BUBBLE_EDGE * 2, work.height - M * 2);
  const headY = top + sprite.height * 0.35;
  const y = Math.round(clamp(headY - sideHeight / 2, work.y + M, work.y + work.height - sideHeight - M));
  const at = Math.round(clamp(headY - y, BUBBLE_EDGE + 10, sideHeight - BUBBLE_EDGE - 10));
  const toRight = right - sprite.width * 0.1;
  if (toRight + sideWidth <= work.x + work.width - M) return { x: Math.round(toRight), y, width: sideWidth, height: sideHeight, side: "left", at };
  const x = Math.round(clamp(left + sprite.width * 0.1 - sideWidth, work.x + M, work.x + work.width - sideWidth - M));
  return { x, y, width: sideWidth, height: sideHeight, side: "right", at };
}

/** 问题卡片窗口最高多少：屏幕可用高度的七成，最多 640。再长就在卡片里滚动。 */
export const askMaxHeight = (work: Rect) => Math.max(200, Math.min(640, Math.round(work.height * 0.7)));

/**
 * 问题卡片（Agent 在问你）放在哪：屏幕可用区域的右下角。会挡住宠物（avoid，宠物画出来的那块）就挪到宠物头顶，
 * 头顶放不下放到宠物左边。box 是卡片窗口的大小。
 */
export function askBounds(box: { width: number; height: number }, work: Rect, avoid: Rect | null): Rect {
  const M = 12, GAP = 8;
  const width = Math.min(box.width, work.width - M * 2), height = Math.min(box.height, work.height - M * 2);
  let x = work.x + work.width - width - M, y = work.y + work.height - height - M;
  const hits = (ax: number, ay: number) => !!avoid && ax < avoid.x + avoid.width && ax + width > avoid.x && ay < avoid.y + avoid.height && ay + height > avoid.y;
  if (hits(x, y)) {
    if (avoid!.y - GAP - height >= work.y + M) y = avoid!.y - GAP - height;
    else x = Math.max(work.x + M, avoid!.x - GAP - width);
  }
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}
