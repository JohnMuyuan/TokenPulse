import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { copyIntoData, dataFile, removeFromData, writeJson } from "./paths";

/**
 * Live2D Cubism 4/5（.model3.json）桌宠包与本地闭源核心（live2dcubismcore.min.js）管理。
 *
 * 合规边界：
 * - Live2D 官方 Cubism Core（live2dcubismcore.min.js）属闭源专有许可，绝不随仓库分发；
 * - 由用户从 Live2D 官方 SDK 下载后，在设置页手动导入一次并保存在 ~/.tokenpulse/live2d-core/，
 *   或放在模型文件夹根目录随模型一起使用（全局核心优先，零联网请求）。
 */

export type Live2dImageType = "png" | "gif" | "webp" | "jpeg";
export type Live2dMode = "full" | "desk";
export type Live2dHideDesk = "auto" | boolean;
export type Live2dOutfitType = "model" | "toggle" | "textures";
export type Live2dClipPolicy = "inherit" | "override-or-disable" | "native-only";
export type Live2dHandStyleMode = "glove" | "fingerless" | "bare" | "paw";

export const LIVE2D_HAND_PALETTE_KEYS = [
  "gloveBase", "gloveLight", "gloveDark", "gloveMid", "gloveTip",
  "seam", "accent", "ink",
  "skin", "skinLight", "skinShadow",
  "highlight", "pressGlow", "pad",
] as const;
export type Live2dHandPaletteKey = (typeof LIVE2D_HAND_PALETTE_KEYS)[number];
export type Live2dHandPalette = Partial<Record<Live2dHandPaletteKey, string>>;
export type Live2dHandWristBand = { color: string; accent?: string; height?: number };
export type Live2dHandStyle = {
  mode: Live2dHandStyleMode;
  palette?: Live2dHandPalette;
  wristBand?: Live2dHandWristBand;
  wristAnchorL?: [number, number];
  wristAnchorR?: [number, number];
  cuffWidthRange?: [number, number];
  overlapY?: number;
};

export type Live2dArmIk = {
  shoulder: [number, number];
  elbow: [number, number];
  wrist?: [number, number];
  tip: [number, number];
  bend?: -1 | 1;
  sign?: -1 | 1;
  wristFollow?: number;
  /** 可选透视缩短前臂：同一肩肘下更短的前臂静止指尖位；目标离肩 ≤ reach 时切换（驱动 ParamArmL/RForm = 1）。 */
  short?: { tip: [number, number]; wrist?: [number, number]; reach: number };
  /**
   * 可选五指盲打：各手指“按下”姿势的指尖相对手部锚点（ParamHandX/Y 目标点）的偏移（逻辑舞台 px）。
   * 配置后引擎按标准指法选手指，只把手移动到“让该手指落在键帽上”的位置，并驱动 ParamFingerL/R
   * （0 = 旧拳头/握鼠贴图，1 = 悬停，2 = 食指，3 = 中指，4 = 无名指，5 = 小指，6 = 拇指；
   * 可选组合键 7/8/9 = 小指按住 Shift/Ctrl 的同时食指/中指/无名指按键）。握鼠时悬停在鼠标上，左键食指、右键中指。
   */
  fingers?: Live2dFingers;
};

export type Live2dFingerName =
  | "index" | "middle" | "ring" | "pinky" | "thumb"
  | "pinkyIndex" | "pinkyMiddle" | "pinkyRing"
  | "indexMiddle" | "middleRing" | "indexRing" | "thumbIndex"
  | "activeArch" | "chordWave" | "recoilLift";

export type Live2dFingers = Partial<Record<Live2dFingerName, [number, number]>> & {
  /** 整只手随每次敲键的上下起伏倍率（0..1.5，默认 0.3；快打盲打可调高到 0.75..1.05）。 */
  bounce?: number;
  /** 盲打静止位（悬停时手部锚点的舞台坐标，让手指自然搭在基准键排上）；缺省用 armIk 的 tip。 */
  home?: [number, number];
};

export type Live2dHang = { gripY: number; scale: number; topY?: number; gripX?: number };

export type Live2dDeskLean = {
  /** 最大水平侧移（逻辑舞台 px，0..36）。 */
  shiftX?: number;
  /** 最大绕腰部支点倾身角（度，0..18）。 */
  tiltDeg?: number;
  /** 敲键下压弹跳（逻辑舞台 px，0..10）。 */
  bounceY?: number;
  /** 2.5D 头/身/视线跟随倍率（0..1.5）。 */
  follow?: number;
  /** 握鼠滑行时的最大水平侧移（逻辑舞台 px，0..28）。 */
  mouseShiftX?: number;
  /** 倾身时另一只空闲手贴稳键盘原位的权重（0..1）。 */
  anchorRest?: number;
  /** 倾身旋转支点 Y（288×224 舞台坐标，默认 236）。 */
  pivotY?: number;
};

export type Live2dConfig = {
  /** 相对于存储包内 live2d/ 目录的 POSIX 路径（例如 "character.model3.json"）。 */
  model: string;
  /** full：全状态由 Live2D 驱动；desk：仅键鼠互动桌面时启用 Live2D，其余状态沿用 pet.json 图片动画。 */
  mode: Live2dMode;
  /** auto：检测到 BongoCat 风格按键参数且未自定义 desk 布局时自动隐藏内置键鼠；true/false 强制覆盖。 */
  hideDesk?: Live2dHideDesk;
  /** 可选：停手超过该毫秒数后自动收起键鼠桌面切回常态全身姿（0 或未设表示空闲态常驻）。 */
  idleDeskMs?: number;
  scale?: number;
  offsetX?: number;
  offsetY?: number;
  /** 可选：进入键鼠互动桌面态（onDesk=true）时的专属镜头缩放与偏移，便于全身模型无缝拉近为桌前近景。 */
  deskScale?: number;
  deskOffsetX?: number;
  deskOffsetY?: number;
  /** 可选：敲键/握鼠时的动态倾身与侧移（配合逆变换保持指尖精准落键，缓解跨区伸臂拉扯）。 */
  deskLean?: Live2dDeskLean;
  eyeBlink?: boolean;
  breath?: boolean;
  physics?: boolean;
  paramMap?: Record<string, string | string[]>;
  expressions?: Record<string, string>;
  motions?: Record<string, string>;
  /** 可选：288×224 逻辑舞台下的刚性双骨骼手臂 IK 标定参数（解析驱动肩/肘/腕转角精准落键）。 */
  armIk?: { left?: Live2dArmIk; right?: Live2dArmIk };
  /** 可选：需要渲染在 TokenPulse 内置键鼠前方（前景通道）的 Part / Drawable ID（支持末尾 * 前缀通配）。 */
  frontParts?: string[];
  /** 可选：贴地的 Part / Drawable ID（如地面影子），动作的整体位移、摇摆和挤压不作用在它们身上。 */
  groundParts?: string[];
  /** 可选：拖动时拎着哪里（模型画了被捏起来的后领 / 后背时才写）。gripY：捏住处在 288×224 舞台里的 Y（-40..120），
   *  拖动时它对准鼠标；scale：悬空时整体缩放（0.8..1）；topY：捏住处对准舞台的 Y（0..80，默认 7）；gripX：捏住处的 X（72..216，默认 144）。 */
  hang?: Live2dHang;
  /** 可选：包根目录下的预览图文件名（如 "live2d-preview.png"），供设置页轻量展示。 */
  preview?: string;
  /** 可选：与 Live2D 同舞台坐标系对齐的透明动作视频/动图片段（如 celebrate / restock 的 WebM VP9+Alpha）。 */
  actionClips?: Record<string, Live2dActionClipConfig>;
  /** 可选：任意动作 A → B 直达过渡片段映射（键形如 "warmup->headPat" 或 "warmup__to__headPat"），播中打断时无需退回待机直接过渡。 */
  actionTransitions?: Record<string, Live2dActionTransitionConfig>;
  /** 可选：动作片段与 Live2D 待机交接时的呼吸相位对齐基准（0..1，缺省 0.30）。 */
  clipBreathAnchor?: number;
  /** 可选：工作态悬空笔记本前景透明叠图相对路径（与动作片段同舞台坐标系，工作态受打断互动期间保持笔电常驻不消失）。 */
  workLaptopOverlay?: string;
  /** 模型包目录内是否附带了经过标记校验的 live2dcubismcore.min.js。 */
  hasLocalCore?: boolean;
  /** 可选：程序化 10 指关节手部的渲染样式（缺省为 tactical glove，兼容既有模型）。 */
  handStyle?: Live2dHandStyle;
  /** 可选：服装/模型的动作视频策略。 */
  clipPolicy?: Live2dClipPolicy;
  /** 可选：需要禁用的动作键（同步关闭对应点击热区与过渡）。 */
  disabledActions?: string[];
  /** 可选：每帧动作/互斥之后持久覆盖的 Part 不透明度（支持末尾 * 通配，0..1）。 */
  partOpacities?: Record<string, number>;
  /** 可选：每帧动作之后持久覆盖的参数值。 */
  params?: Record<string, number>;
  /** 可选：每帧持久叠加的表情名。 */
  expression?: string;
};

export type Live2dOutfitOverrides = Partial<Pick<
  Live2dConfig,
  "scale" | "offsetX" | "offsetY" | "deskScale" | "deskOffsetX" | "deskOffsetY" | "idleDeskMs" | "deskLean" | "hideDesk" | "eyeBlink" | "breath" | "physics"
>>;

export type Live2dOutfitConfig = {
  id: string;
  name: string;
  author?: string;
  type: Live2dOutfitType;
  preview?: string;
  model?: string;
  textures?: string[];
  frontParts?: string[];
  groundParts?: string[];
  armIk?: { left?: Live2dArmIk; right?: Live2dArmIk };
  hang?: Live2dHang;
  desk?: Record<string, unknown>;
  live2dOverrides?: Live2dOutfitOverrides;
  handStyle?: Live2dHandStyle;
  partOpacities?: Record<string, number>;
  params?: Record<string, number>;
  expression?: string;
  clipPolicy?: Live2dClipPolicy;
  disabledActions?: string[];
  actionClips?: Record<string, Live2dActionClipConfig>;
  actionTransitions?: Record<string, Live2dActionTransitionConfig>;
  workLaptopOverlay?: string;
};

export type Live2dOutfitSummary = {
  id: string;
  name: string;
  author?: string;
  type: Live2dOutfitType;
  preview?: string;
  previewDataUrl?: string;
  clipPolicy?: Live2dClipPolicy;
  disabledActions?: string[];
  desk?: Record<string, unknown>;
  live2dOverrides?: Live2dOutfitOverrides;
  handStyle?: Live2dHandStyle;
};

export type Live2dActionClipConfig = {
  file: string;
  /** 动作总时长（毫秒，可选；缺省时由视频元数据决定）。 */
  durationMs?: number;
  /** 减弱动效（prefers-reduced-motion）时的定格时间点（毫秒，可选）。 */
  stillMs?: number;
  /** 可选：是否为状态级无限循环片段（如 work1 / work2 / think 悬空电脑工作循环）。 */
  loop?: boolean;
  /** 可选：贴底边（任务栏）播放该状态片段时露出的身高比例（0.3..1.0，用于将笔电底面精准齐平任务栏上沿）。 */
  bottomShow?: number;
};

export type Live2dActionTransitionEnd = "peak" | "idle";

export type Live2dActionTransitionConfig = Live2dActionClipConfig & {
  /** 可选：过渡片段尾帧落点。"peak"（默认）表示落到目标动作峰值并无缝接续其恢复/循环；"idle" 表示过渡已自带回待机收尾。 */
  endsAt?: Live2dActionTransitionEnd;
  /** 可选：工作态受打断过渡（work* -> 非工作互动）尾帧保持悬空笔记本常驻，后续恢复段由客户端叠加前景笔电并无缝回工作态。 */
  keepsWorkLaptop?: boolean;
  /** 可选：保留前态道具/衣着状态的被动受击 I2V 过渡在交接目标恢复段时启用柔和叠化（~120ms），避免硬切弹跳。 */
  softExit?: boolean;
};

export type Live2dActionClipAsset = {
  path: string;
  mime: string;
  data?: Uint8Array;
  lazy?: boolean;
  source?: "base" | "outfit";
  durationMs?: number;
  stillMs?: number;
  loop?: boolean;
  bottomShow?: number;
};

export type Live2dActionTransitionAsset = {
  path: string;
  mime: string;
  data?: Uint8Array;
  lazy?: boolean;
  source?: "base" | "outfit";
  durationMs?: number;
  stillMs?: number;
  bottomShow?: number;
  endsAt?: Live2dActionTransitionEnd;
  keepsWorkLaptop?: boolean;
  softExit?: boolean;
};

export type Live2dCoreStatus = {
  installed: boolean;
  name?: string;
  size?: number;
  sha256?: string;
  at?: number;
};

export type Live2dImageAsset = {
  mime: string;
  data: Uint8Array;
};

export type Live2dBongoResources = {
  background?: Live2dImageAsset;
  leftKeys: Record<string, Live2dImageAsset>;
  rightKeys: Record<string, Live2dImageAsset>;
};

export type Live2dBundle = {
  modelPath: string;
  modelJson: Record<string, unknown>;
  moc3: Uint8Array;
  textures: Array<{ path: string; mime: string; data: Uint8Array }>;
  resources?: Live2dBongoResources;
  physics?: Record<string, unknown>;
  pose?: Record<string, unknown>;
  displayInfo?: Record<string, unknown>;
  expressions: Record<string, Record<string, unknown>>;
  motions: Record<string, Record<string, unknown>>;
  actionClips?: Record<string, Live2dActionClipAsset>;
  actionTransitions?: Record<string, Live2dActionTransitionAsset>;
  workLaptopOverlay?: Live2dImageAsset;
  config: Live2dConfig;
  hasLocalCore: boolean;
  hasGlobalCore: boolean;
  outfitId?: string;
  outfitType?: Live2dOutfitType;
  reuseBaseModel?: boolean;
  keepBaseClips?: boolean;
  keepWorkLaptop?: boolean;
};

export type Live2dReadPlan = {
  suggestedName: string;
  config: Live2dConfig;
  /** key: 存到 pack/live2d/<rel> 的 POSIX 相对路径；value: 源文件绝对路径。 */
  files: Map<string, string>;
  totalBytes: number;
  preview?: { file: string; type: Live2dImageType };
  localCoreFile?: string;
  missing: string[];
};

export const LIVE2D_CORE_FILE = "live2dcubismcore.min.js";
export const LIVE2D_CORE_MAX = 4 * 1024 * 1024;
export const LIVE2D_JSON_MAX = 8 * 1024 * 1024;
export const LIVE2D_CLIP_MAX = 20 * 1024 * 1024;
export const LIVE2D_FILE_MAX = 40 * 1024 * 1024;
export const LIVE2D_PACK_MAX = 2048 * 1024 * 1024;
export const LIVE2D_ACTION_CLIPS_MAX = 1024;
export const LIVE2D_ACTION_TRANSITIONS_MAX = 1024;
export const LIVE2D_FILES_MAX = 1200;
export const LIVE2D_EAGER_CLIPS_MAX_BYTES = 4 * 1024 * 1024;
export const LIVE2D_EAGER_TRANSITIONS_MAX_BYTES = 2 * 1024 * 1024;
export const LIVE2D_OUTFITS_MAX = 40;
export const LIVE2D_OUTFIT_MANIFEST_MAX = 1024 * 1024;
export const LIVE2D_OUTFIT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;

const SAFE_COLOR = /^(?:#[0-9a-f]{3}|#[0-9a-f]{6}|#[0-9a-f]{8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\))$/i;
const IMAGE_MIME: Record<Live2dImageType, string> = {
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  jpeg: "image/jpeg",
};
const PREVIEW_NAMES = ["preview", "icon", "thumb", "thumbnail"];
const PREVIEW_EXTS = [".png", ".webp", ".jpg", ".jpeg", ".gif"];
const BONGO_IMG_EXTS = [".png", ".webp", ".jpg", ".jpeg"];
const SAFE_KEY_STEM = /^[A-Za-z0-9_.\- ]{1,60}$/;
const MOC3_MAGIC = Buffer.from("MOC3", "ascii");
const SAFE_PARAM_ID = /^[A-Za-z0-9_.:/\- ]{1,80}$/;
const SAFE_PART_PATTERN = /^[A-Za-z0-9_.:/\- ]{1,80}\*?$/;
const SAFE_SLOT_KEY = /^[A-Za-z0-9_-]{1,80}$/;
const SAFE_TRANSITION_KEY = /^([A-Za-z0-9_-]{1,40})(?:->|__to__)([A-Za-z0-9_-]{1,40})$/;

const FILE_HEADER_CACHE_MAX = 4096;
const MANIFEST_CACHE_MAX = 128;
const fileHeaderCache = new Map<string, { sig: string; value: string | boolean | null }>();
const manifestConfigCache = new Map<string, { sig: string; config: Live2dConfig }>();

function statSig(st: fs.Stats): string {
  return `${st.mtimeMs}|${st.ctimeMs}|${st.size}|${st.ino}`;
}

function cacheSet<V>(map: Map<string, V>, key: string, value: V, max: number) {
  if (map.size >= max && !map.has(key)) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
  map.set(key, value);
}

/** 清理已存储 Live2D 文件头与清单校验缓存（删除包/服装或测试篡改时调用）。 */
export function clearStoredLive2dCache(dirPrefix?: string) {
  if (!dirPrefix) {
    fileHeaderCache.clear();
    manifestConfigCache.clear();
    return;
  }
  const norm = path.resolve(dirPrefix).toLowerCase();
  const normSep = norm.endsWith(path.sep) ? norm : norm + path.sep;
  const match = (k: string) => {
    const kl = k.replace(/^(?:clip|img|moc|outfit):/, "").toLowerCase();
    return kl === norm || kl.startsWith(normSep);
  };
  for (const k of Array.from(fileHeaderCache.keys())) if (match(k)) fileHeaderCache.delete(k);
  for (const k of Array.from(manifestConfigCache.keys())) if (match(k)) manifestConfigCache.delete(k);
}

function cachedClipMime(full: string, st: fs.Stats): string | null {
  const key = `clip:${full}`;
  const sig = statSig(st);
  const hit = fileHeaderCache.get(key);
  if (hit && hit.sig === sig) return hit.value as string | null;
  const val = detectClipMime(readHead(full, 128));
  cacheSet(fileHeaderCache, key, { sig, value: val }, FILE_HEADER_CACHE_MAX);
  return val;
}

function cachedImageType(full: string, st: fs.Stats): Live2dImageType | null {
  const key = `img:${full}`;
  const sig = statSig(st);
  const hit = fileHeaderCache.get(key);
  if (hit && hit.sig === sig) return hit.value as Live2dImageType | null;
  const val = detectImageType(readHead(full));
  cacheSet(fileHeaderCache, key, { sig, value: val }, FILE_HEADER_CACHE_MAX);
  return val;
}

function cachedIsMoc3(full: string, st: fs.Stats): boolean {
  const key = `moc:${full}`;
  const sig = statSig(st);
  const hit = fileHeaderCache.get(key);
  if (hit && hit.sig === sig) return hit.value === true;
  const val = isMoc3Head(readHead(full, 8));
  cacheSet(fileHeaderCache, key, { sig, value: val }, FILE_HEADER_CACHE_MAX);
  return val;
}

export function isSafeLive2dColor(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 48 && SAFE_COLOR.test(value.trim());
}

const clampNum = (v: number, lo: number, hi: number, digits: number) => {
  const f = 10 ** digits;
  return Math.round(Math.max(lo, Math.min(hi, v)) * f) / f;
};

function detectImageType(head: Buffer): Live2dImageType | null {
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (head.length >= 6 && /^GIF8[79]a$/.test(head.subarray(0, 6).toString("latin1"))) return "gif";
  if (head.length >= 12 && head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpeg";
  return null;
}

/** 校验动作片段文件头：支持 WebM（EBML + webm DocType）及 PNG/GIF/WebP 动图。 */
export function detectClipMime(head: Buffer): string | null {
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
    if (head.subarray(0, Math.min(head.length, 128)).includes(Buffer.from("webm", "ascii"))) return "video/webm";
    return null;
  }
  const img = detectImageType(head);
  if (img && img !== "jpeg") return IMAGE_MIME[img];
  return null;
}

function readHead(file: string, len = 16): Buffer {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, 0);
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

export function isMoc3Head(head: Buffer): boolean {
  return head.length >= 4 && head.subarray(0, 4).equals(MOC3_MAGIC);
}

/** 校验并规范化包内相对路径（禁止绝对路径、盘符、..、控制字符）。 */
export function safeRelPath(raw: unknown, label: string): string {
  if (typeof raw !== "string") throw new Error(`「${label}」路径无效`);
  const s = raw.trim().replace(/\\/g, "/");
  if (!s || s.length > 240 || s.startsWith("/") || /^[A-Za-z]:/.test(s) || /[\x00-\x1f]/.test(s)) {
    throw new Error(`「${label}」必须是模型目录内的相对路径`);
  }
  const parts = s.split("/");
  const clean: string[] = [];
  for (const part of parts) {
    if (!part || part === "." || part === "..") {
      throw new Error(`「${label}」路径不能包含上级目录或空段：${raw}`);
    }
    clean.push(part);
  }
  return clean.join("/");
}

function joinRel(baseDir: string, ref: unknown, label: string): string {
  const norm = safeRelPath(ref, label);
  return baseDir ? safeRelPath(`${baseDir}/${norm}`, label) : norm;
}

/** 逐段 lstat 检查，杜绝符号链接越界读取。 */
function resolveSafeFile(root: string, rel: string, label: string): { full: string; stat: fs.Stats } {
  const resolvedRoot = path.resolve(root);
  const segs = rel.split("/");
  let cur = resolvedRoot;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = path.join(cur, segs[i]);
    let st: fs.Stats;
    try { st = fs.lstatSync(cur); } catch { throw new Error(`找不到「${label}」：${rel}`); }
    if (!st.isDirectory()) throw new Error(`「${label}」目录包含不允许的链接或文件：${rel}`);
  }
  const full = path.join(cur, segs[segs.length - 1]);
  const back = path.relative(resolvedRoot, full);
  if (!back || back.startsWith("..") || path.isAbsolute(back)) {
    throw new Error(`「${label}」路径超出了模型目录：${rel}`);
  }
  let stat: fs.Stats;
  try { stat = fs.lstatSync(full); } catch { throw new Error(`找不到「${label}」：${rel}`); }
  if (!stat.isFile()) throw new Error(`「${label}」不是普通文件：${rel}`);
  return { full, stat };
}

function readJsonFile(full: string, stat: fs.Stats, label: string): Record<string, unknown> {
  if (stat.size > LIVE2D_JSON_MAX) throw new Error(`「${label}」超过 8 MB`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(full, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(`「${label}」不是有效的 JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`「${label}」JSON 根必须是对象`);
  }
  return parsed as Record<string, unknown>;
}

/* ---------- 全局本地 Live2D Cubism Core 管理 ---------- */

export function live2dCoreDir() {
  return dataFile("live2d-core");
}

function coreScriptPath() {
  return path.join(live2dCoreDir(), LIVE2D_CORE_FILE);
}

function coreMetaPath() {
  return path.join(live2dCoreDir(), "meta.json");
}

/** 校验用户提供的 live2dcubismcore.min.js（仅接受普通 UTF-8 JS 文件且含官方命名空间标记）。 */
export function validateLive2dCoreFile(filePath: string): { code: string; name: string; size: number; sha256: string } {
  if (typeof filePath !== "string" || !filePath.trim()) throw new Error("没有选择文件");
  const full = path.resolve(filePath);
  const name = path.basename(full);
  if (!/\.js$/i.test(name)) throw new Error("请选择 Live2D 官方 SDK 中的 live2dcubismcore.min.js 文件");
  let stat: fs.Stats;
  try { stat = fs.lstatSync(full); } catch { throw new Error("找不到选中的核心文件"); }
  if (!stat.isFile()) throw new Error("核心文件必须是普通文件");
  if (stat.size <= 0 || stat.size > LIVE2D_CORE_MAX) throw new Error("核心文件大小异常（需在 4 MB 以内）");
  const buf = fs.readFileSync(full);
  if (buf.includes(0)) throw new Error("该文件不是有效的 live2dcubismcore.min.js 文本脚本");
  const code = buf.toString("utf8");
  if (!code.includes("Live2DCubismCore") || (!code.includes("fromArrayBuffer") && !code.includes("csmGetVersion"))) {
    throw new Error("未检测到 Live2DCubismCore 标记，请确认选择的是 Live2D Cubism SDK for Web 中的 live2dcubismcore.min.js");
  }
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  return { code, name: name.slice(0, 120), size: buf.length, sha256 };
}

export function live2dCoreStatus(): Live2dCoreStatus {
  const file = coreScriptPath();
  let stat: fs.Stats;
  try { stat = fs.lstatSync(file); } catch { return { installed: false }; }
  if (!stat.isFile() || stat.size <= 0 || stat.size > LIVE2D_CORE_MAX) return { installed: false };
  try {
    const raw = JSON.parse(fs.readFileSync(coreMetaPath(), "utf8")) as Partial<Live2dCoreStatus>;
    return {
      installed: true,
      name: typeof raw.name === "string" && raw.name ? raw.name.slice(0, 120) : LIVE2D_CORE_FILE,
      size: stat.size,
      sha256: typeof raw.sha256 === "string" ? raw.sha256.slice(0, 64) : undefined,
      at: Number(raw.at) || stat.mtimeMs,
    };
  } catch {
    return { installed: true, name: LIVE2D_CORE_FILE, size: stat.size, at: stat.mtimeMs };
  }
}

export function importLive2dCore(filePath: string): Live2dCoreStatus {
  const checked = validateLive2dCoreFile(filePath);
  const dir = live2dCoreDir();
  fs.mkdirSync(dir, { recursive: true });
  const dst = coreScriptPath();
  const tmp = `${dst}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, checked.code, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, dst);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 清理尽力而为 */ }
    throw err;
  }
  const at = Date.now();
  const meta = { name: checked.name, size: checked.size, sha256: checked.sha256, at };
  writeJson(coreMetaPath(), meta);
  return { installed: true, ...meta };
}

export function removeLive2dCore(): boolean {
  const dir = live2dCoreDir();
  if (!fs.existsSync(dir)) return false;
  removeFromData(dir);
  return true;
}

export function readLive2dCoreScript(packDir?: string): { code: string; source: "global" | "pack"; sha256: string } | null {
  try {
    const g = validateLive2dCoreFile(coreScriptPath());
    return { code: g.code, source: "global", sha256: g.sha256 };
  } catch { /* 全局未安装则尝试模型目录 */ }
  if (packDir) {
    try {
      const p = validateLive2dCoreFile(path.join(packDir, LIVE2D_CORE_FILE));
      return { code: p.code, source: "pack", sha256: p.sha256 };
    } catch { /* 忽略无效副本 */ }
  }
  return null;
}

/* ---------- Live2D 配置归一化与目录发现 ---------- */

export function normalizeLive2dConfig(
  raw: unknown,
  modelRel: string,
  defaultMode: Live2dMode = "full",
): Live2dConfig {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  let mode: Live2dMode = defaultMode;
  if (obj.mode != null) {
    if (obj.mode !== "full" && obj.mode !== "desk") {
      throw new Error("live2d.mode 只能是 full 或 desk");
    }
    mode = obj.mode;
  }
  const out: Live2dConfig = { model: modelRel, mode };
  if (obj.hideDesk != null) {
    if (obj.hideDesk === "auto" || typeof obj.hideDesk === "boolean") out.hideDesk = obj.hideDesk;
    else throw new Error("live2d.hideDesk 只能是 auto、true 或 false");
  }
  if (obj.idleDeskMs != null) {
    const n = Number(obj.idleDeskMs);
    if (Number.isFinite(n) && n >= 0) out.idleDeskMs = Math.round(Math.min(60000, Math.max(0, n)));
  }
  if (obj.scale != null) {
    const n = Number(obj.scale);
    if (Number.isFinite(n)) out.scale = clampNum(n, 0.25, 4, 2);
  }
  if (obj.offsetX != null) {
    const n = Number(obj.offsetX);
    if (Number.isFinite(n)) out.offsetX = clampNum(n, -400, 400, 1);
  }
  if (obj.offsetY != null) {
    const n = Number(obj.offsetY);
    if (Number.isFinite(n)) out.offsetY = clampNum(n, -400, 400, 1);
  }
  if (obj.deskScale != null) {
    const n = Number(obj.deskScale);
    if (Number.isFinite(n)) out.deskScale = clampNum(n, 0.25, 4, 2);
  }
  if (obj.deskOffsetX != null) {
    const n = Number(obj.deskOffsetX);
    if (Number.isFinite(n)) out.deskOffsetX = clampNum(n, -400, 400, 1);
  }
  if (obj.deskOffsetY != null) {
    const n = Number(obj.deskOffsetY);
    if (Number.isFinite(n)) out.deskOffsetY = clampNum(n, -400, 400, 1);
  }
  if (obj.deskLean != null) {
    if (typeof obj.deskLean !== "object" || Array.isArray(obj.deskLean)) throw new Error("live2d.deskLean 必须是对象");
    const dl = obj.deskLean as Record<string, unknown>;
    const lean: Live2dDeskLean = {};
    const readL = (key: keyof Live2dDeskLean, lo: number, hi: number, digits: number) => {
      if (dl[key] == null) return;
      const n = Number(dl[key]);
      if (!Number.isFinite(n)) throw new Error(`live2d.deskLean.${key} 必须是有效数字`);
      lean[key] = clampNum(n, lo, hi, digits);
    };
    readL("shiftX", 0, 36, 2);
    readL("tiltDeg", 0, 18, 2);
    readL("bounceY", 0, 10, 2);
    readL("follow", 0, 1.5, 2);
    readL("mouseShiftX", 0, 28, 2);
    readL("anchorRest", 0, 1, 2);
    readL("pivotY", 140, 360, 1);
    if (Object.keys(lean).length > 0) out.deskLean = lean;
  }
  if (typeof obj.eyeBlink === "boolean") out.eyeBlink = obj.eyeBlink;
  if (typeof obj.breath === "boolean") out.breath = obj.breath;
  if (typeof obj.physics === "boolean") out.physics = obj.physics;
  if (obj.paramMap != null) {
    if (typeof obj.paramMap !== "object" || Array.isArray(obj.paramMap)) throw new Error("live2d.paramMap 必须是对象");
    const pm: Record<string, string | string[]> = {};
    let count = 0;
    for (const [k, v] of Object.entries(obj.paramMap as Record<string, unknown>)) {
      if (!SAFE_SLOT_KEY.test(k) || count >= 120) continue;
      if (typeof v === "string" && SAFE_PARAM_ID.test(v.trim())) {
        pm[k] = v.trim();
        count++;
      } else if (Array.isArray(v)) {
        const list = v.filter((x): x is string => typeof x === "string" && SAFE_PARAM_ID.test(x.trim())).map((x) => x.trim()).slice(0, 8);
        if (list.length) { pm[k] = list; count++; }
      }
    }
    if (count > 0) out.paramMap = pm;
  }
  const readNameMap = (val: unknown, label: string): Record<string, string> | undefined => {
    if (val == null) return undefined;
    if (typeof val !== "object" || Array.isArray(val)) throw new Error(`${label} 必须是对象`);
    const map: Record<string, string> = {};
    let count = 0;
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (!SAFE_SLOT_KEY.test(k) || count >= 120) continue;
      if (typeof v === "string") {
        const t = v.trim();
        if (t && t.length <= 80 && !/[\x00-\x1f]/.test(t)) { map[k] = t; count++; }
      }
    }
    return count > 0 ? map : undefined;
  };
  const expressions = readNameMap(obj.expressions, "live2d.expressions");
  if (expressions) out.expressions = expressions;
  const motions = readNameMap(obj.motions, "live2d.motions");
  if (motions) out.motions = motions;
  if (obj.armIk != null) {
    if (typeof obj.armIk !== "object" || Array.isArray(obj.armIk)) throw new Error("live2d.armIk 必须是对象");
    const readPt2 = (v: unknown, label: string): [number, number] | null => {
      if (!Array.isArray(v) || v.length !== 2) throw new Error(`${label} 必须是 [x, y] 数组`);
      const x = Number(v[0]), y = Number(v[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`${label} 坐标必须是有效数字`);
      return [clampNum(x, -128, 416, 2), clampNum(y, -128, 352, 2)];
    };
    const readIkSide = (v: unknown, label: string, defBend: -1 | 1): Live2dArmIk | undefined => {
      if (v == null) return undefined;
      if (typeof v !== "object" || Array.isArray(v)) throw new Error(`${label} 必须是对象`);
      const s = v as Record<string, unknown>;
      const shoulder = readPt2(s.shoulder, `${label}.shoulder`);
      const elbow = readPt2(s.elbow, `${label}.elbow`);
      const tip = readPt2(s.tip, `${label}.tip`);
      if (!shoulder || !elbow || !tip) return undefined;
      const side: Live2dArmIk = { shoulder, elbow, tip, bend: s.bend === -1 ? -1 : s.bend === 1 ? 1 : defBend };
      if (s.wrist != null) {
        const w = readPt2(s.wrist, `${label}.wrist`);
        if (w) side.wrist = w;
      }
      if (s.sign === -1 || s.sign === 1) side.sign = s.sign;
      if (s.wristFollow != null && Number.isFinite(Number(s.wristFollow))) {
        side.wristFollow = clampNum(Number(s.wristFollow), 0, 1.5, 2);
      }
      if (s.short != null) {
        if (typeof s.short !== "object" || Array.isArray(s.short)) throw new Error(`${label}.short 必须是对象`);
        const sh = s.short as Record<string, unknown>;
        const sTip = readPt2(sh.tip, `${label}.short.tip`);
        const reach = Number(sh.reach);
        if (!Number.isFinite(reach) || reach <= 0) throw new Error(`${label}.short.reach 必须是正数`);
        if (sTip) {
          side.short = { tip: sTip, reach: clampNum(reach, 1, 400, 2) };
          if (sh.wrist != null) {
            const sw = readPt2(sh.wrist, `${label}.short.wrist`);
            if (sw) side.short.wrist = sw;
          }
        }
      }
      if (s.fingers != null) {
        if (typeof s.fingers !== "object" || Array.isArray(s.fingers)) throw new Error(`${label}.fingers 必须是对象`);
        const fr = s.fingers as Record<string, unknown>;
        const fingers: Live2dFingers = {};
        const fingerNames: readonly Live2dFingerName[] = [
          "index", "middle", "ring", "pinky", "thumb",
          "pinkyIndex", "pinkyMiddle", "pinkyRing",
          "indexMiddle", "middleRing", "indexRing", "thumbIndex",
          "activeArch", "chordWave", "recoilLift",
        ];
        for (const name of fingerNames) {
          if (fr[name] == null) continue;
          const v2 = fr[name];
          if (!Array.isArray(v2) || v2.length !== 2) throw new Error(`${label}.fingers.${name} 必须是 [dx, dy] 数组`);
          const dx = Number(v2[0]), dy = Number(v2[1]);
          if (!Number.isFinite(dx) || !Number.isFinite(dy)) throw new Error(`${label}.fingers.${name} 必须是有效数字`);
          fingers[name] = [clampNum(dx, -80, 80, 2), clampNum(dy, -80, 80, 2)];
        }
        if (fr.bounce != null) {
          const b = Number(fr.bounce);
          if (!Number.isFinite(b)) throw new Error(`${label}.fingers.bounce 必须是有效数字`);
          fingers.bounce = clampNum(b, 0, 1.5, 3);
        }
        if (fr.home != null) {
          const hm = readPt2(fr.home, `${label}.fingers.home`);
          if (hm) fingers.home = hm;
        }
        if (fingers.index) side.fingers = fingers;
      }
      return side;
    };
    const rawIk = obj.armIk as Record<string, unknown>;
    const left = readIkSide(rawIk.left, "live2d.armIk.left", -1);
    const right = readIkSide(rawIk.right, "live2d.armIk.right", 1);
    if (left || right) out.armIk = { ...(left ? { left } : {}), ...(right ? { right } : {}) };
  }
  if (obj.frontParts != null) {
    if (!Array.isArray(obj.frontParts)) throw new Error("live2d.frontParts 必须是字符串数组");
    const parts = obj.frontParts
      .filter((x): x is string => typeof x === "string" && SAFE_PART_PATTERN.test(x.trim()))
      .map((x) => x.trim())
      .slice(0, 128);
    if (parts.length) out.frontParts = parts;
  }
  if (obj.groundParts != null) {
    if (!Array.isArray(obj.groundParts)) throw new Error("live2d.groundParts 必须是字符串数组");
    const parts = obj.groundParts
      .filter((x): x is string => typeof x === "string" && SAFE_PART_PATTERN.test(x.trim()))
      .map((x) => x.trim())
      .slice(0, 128);
    if (parts.length) out.groundParts = parts;
  }
  if (obj.hang != null) {
    if (typeof obj.hang !== "object" || Array.isArray(obj.hang)) throw new Error("live2d.hang 必须是对象");
    const h = obj.hang as Record<string, unknown>;
    const gripY = Number(h.gripY), scale = h.scale == null ? 1 : Number(h.scale);
    if (h.gripY == null || !Number.isFinite(gripY)) throw new Error("live2d.hang.gripY 必须是有效数字");
    if (!Number.isFinite(scale)) throw new Error("live2d.hang.scale 必须是有效数字");
    const hang: Live2dHang = { gripY: Math.min(120, Math.max(-40, gripY)), scale: Math.min(1, Math.max(0.8, scale)) };
    if (h.topY != null) {
      const topY = Number(h.topY);
      if (!Number.isFinite(topY)) throw new Error("live2d.hang.topY 必须是有效数字");
      hang.topY = Math.min(80, Math.max(0, topY));
    }
    if (h.gripX != null) {
      const gripX = Number(h.gripX);
      if (!Number.isFinite(gripX)) throw new Error("live2d.hang.gripX 必须是有效数字");
      hang.gripX = Math.min(216, Math.max(72, gripX));
    }
    out.hang = hang;
  }
  const parseClipEntry = (v: unknown, label: string, allowEndsAt: boolean): Live2dActionTransitionConfig => {
    if (typeof v === "string") {
      return { file: safeRelPath(v, label) };
    }
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const co = v as Record<string, unknown>;
      const rel = safeRelPath(co.file, `${label}.file`);
      const entry: Live2dActionTransitionConfig = { file: rel };
      if (co.durationMs != null) {
        const d = Number(co.durationMs);
        if (!Number.isFinite(d) || d < 200) throw new Error(`${label}.durationMs 必须是有效正数`);
        entry.durationMs = Math.round(Math.min(30000, Math.max(200, d)));
      }
      if (co.stillMs != null) {
        const s = Number(co.stillMs);
        if (!Number.isFinite(s) || s < 0) throw new Error(`${label}.stillMs 必须是有效非负数`);
        entry.stillMs = Math.round(Math.min(30000, Math.max(0, s)));
      }
      if (!allowEndsAt && co.loop === true) {
        entry.loop = true;
      }
      if (co.bottomShow != null) {
        const bs = Number(co.bottomShow);
        if (!Number.isFinite(bs) || bs < 0.3 || bs > 1) throw new Error(`${label}.bottomShow 必须是 0.3 到 1 之间的有效数字`);
        entry.bottomShow = Math.round(bs * 10000) / 10000;
      }
      if (allowEndsAt && co.endsAt != null) {
        if (co.endsAt !== "peak" && co.endsAt !== "idle") {
          throw new Error(`${label}.endsAt 只能是 peak 或 idle`);
        }
        entry.endsAt = co.endsAt;
      }
      if (allowEndsAt && co.keepsWorkLaptop === true) {
        entry.keepsWorkLaptop = true;
      }
      if (allowEndsAt && co.softExit === true) {
        entry.softExit = true;
      }
      return entry;
    }
    throw new Error(`${label} 必须是相对路径字符串或配置对象`);
  };
  if (obj.actionClips != null) {
    if (typeof obj.actionClips !== "object" || Array.isArray(obj.actionClips)) throw new Error("live2d.actionClips 必须是对象");
    const clips: Record<string, Live2dActionClipConfig> = {};
    let count = 0;
    for (const [k, v] of Object.entries(obj.actionClips as Record<string, unknown>)) {
      if (!SAFE_SLOT_KEY.test(k) || count >= LIVE2D_ACTION_CLIPS_MAX) continue;
      clips[k] = parseClipEntry(v, `live2d.actionClips.${k}`, false);
      count++;
    }
    if (count > 0) out.actionClips = clips;
  }
  if (obj.actionTransitions != null) {
    if (typeof obj.actionTransitions !== "object" || Array.isArray(obj.actionTransitions)) {
      throw new Error("live2d.actionTransitions 必须是对象");
    }
    const transitions: Record<string, Live2dActionTransitionConfig> = {};
    let count = 0;
    for (const [rawKey, v] of Object.entries(obj.actionTransitions as Record<string, unknown>)) {
      if (count >= LIVE2D_ACTION_TRANSITIONS_MAX) continue;
      const m = SAFE_TRANSITION_KEY.exec(rawKey);
      if (!m || m[1] === m[2]) continue;
      const canonical = `${m[1]}->${m[2]}`;
      if (canonical in transitions) continue;
      transitions[canonical] = parseClipEntry(v, `live2d.actionTransitions.${canonical}`, true);
      count++;
    }
    if (count > 0) out.actionTransitions = transitions;
  }
  if (obj.clipBreathAnchor != null) {
    const ba = Number(obj.clipBreathAnchor);
    if (!Number.isFinite(ba) || ba < 0 || ba > 1) throw new Error("live2d.clipBreathAnchor 必须是 0 到 1 之间的有效数字");
    out.clipBreathAnchor = Math.round(ba * 1000) / 1000;
  }
  if (obj.workLaptopOverlay != null) {
    out.workLaptopOverlay = safeRelPath(obj.workLaptopOverlay, "live2d.workLaptopOverlay");
  }
  if (typeof obj.preview === "string" && obj.preview && !/[\\/]/.test(obj.preview) && obj.preview.length <= 100) {
    out.preview = obj.preview;
  }
  if (obj.hasLocalCore === true) out.hasLocalCore = true;
  if (obj.handStyle != null) {
    out.handStyle = normalizeHandStyle(obj.handStyle, "live2d.handStyle");
  }
  if (obj.clipPolicy != null) {
    if (obj.clipPolicy !== "inherit" && obj.clipPolicy !== "override-or-disable" && obj.clipPolicy !== "native-only") {
      throw new Error("live2d.clipPolicy 只能是 inherit、override-or-disable 或 native-only");
    }
    out.clipPolicy = obj.clipPolicy;
  }
  if (obj.disabledActions != null) {
    if (!Array.isArray(obj.disabledActions)) throw new Error("live2d.disabledActions 必须是字符串数组");
    const list = [...new Set(obj.disabledActions.filter((x): x is string => typeof x === "string" && SAFE_SLOT_KEY.test(x.trim())).map((x) => x.trim()))].slice(0, 256);
    if (list.length) out.disabledActions = list;
  }
  if (obj.partOpacities != null) {
    if (typeof obj.partOpacities !== "object" || Array.isArray(obj.partOpacities)) throw new Error("live2d.partOpacities 必须是对象");
    const map: Record<string, number> = {};
    let count = 0;
    for (const [k, v] of Object.entries(obj.partOpacities as Record<string, unknown>)) {
      if (count >= 256 || !SAFE_PART_PATTERN.test(k.trim())) continue;
      const n = Number(v);
      if (Number.isFinite(n)) { map[k.trim()] = clampNum(n, 0, 1, 3); count++; }
    }
    if (count > 0) out.partOpacities = map;
  }
  if (obj.params != null) {
    if (typeof obj.params !== "object" || Array.isArray(obj.params)) throw new Error("live2d.params 必须是对象");
    const map: Record<string, number> = {};
    let count = 0;
    for (const [k, v] of Object.entries(obj.params as Record<string, unknown>)) {
      if (count >= 256 || !SAFE_PARAM_ID.test(k.trim())) continue;
      const n = Number(v);
      if (Number.isFinite(n)) { map[k.trim()] = clampNum(n, -1000, 1000, 4); count++; }
    }
    if (count > 0) out.params = map;
  }
  if (typeof obj.expression === "string") {
    const ex = obj.expression.trim();
    if (ex && ex.length <= 80 && !/[\x00-\x1f]/.test(ex)) out.expression = ex;
  }
  return out;
}

export function normalizeHandStyle(raw: unknown, label = "handStyle"): Live2dHandStyle {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${label} 必须是对象`);
  const obj = raw as Record<string, unknown>;
  const modeRaw = obj.mode == null ? "glove" : obj.mode;
  if (modeRaw !== "glove" && modeRaw !== "fingerless" && modeRaw !== "bare" && modeRaw !== "paw") {
    throw new Error(`${label}.mode 只能是 glove、fingerless、bare 或 paw`);
  }
  const out: Live2dHandStyle = { mode: modeRaw };
  if (obj.palette != null) {
    if (typeof obj.palette !== "object" || Array.isArray(obj.palette)) throw new Error(`${label}.palette 必须是对象`);
    const pal: Live2dHandPalette = {};
    const po = obj.palette as Record<string, unknown>;
    for (const key of LIVE2D_HAND_PALETTE_KEYS) {
      const v = po[key];
      if (v == null || v === "") continue;
      if (!isSafeLive2dColor(v)) throw new Error(`${label}.palette.${key} 必须是有效的颜色值`);
      pal[key] = v.trim();
    }
    if (Object.keys(pal).length) out.palette = pal;
  }
  if (obj.wristBand != null) {
    if (typeof obj.wristBand !== "object" || Array.isArray(obj.wristBand)) throw new Error(`${label}.wristBand 必须是对象`);
    const wb = obj.wristBand as Record<string, unknown>;
    if (!isSafeLive2dColor(wb.color)) throw new Error(`${label}.wristBand.color 必须是有效的颜色值`);
    const band: Live2dHandWristBand = { color: wb.color.trim() };
    if (wb.accent != null && wb.accent !== "") {
      if (!isSafeLive2dColor(wb.accent)) throw new Error(`${label}.wristBand.accent 必须是有效的颜色值`);
      band.accent = wb.accent.trim();
    }
    if (wb.height != null) {
      const h = Number(wb.height);
      if (Number.isFinite(h)) band.height = clampNum(h, 1, 16, 2);
    }
    out.wristBand = band;
  }
  const readAnchor = (v: unknown, aLabel: string): [number, number] | undefined => {
    if (v == null) return undefined;
    if (!Array.isArray(v) || v.length !== 2) throw new Error(`${aLabel} 必须是 [x, y] 数组`);
    const x = Number(v[0]), y = Number(v[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`${aLabel} 坐标必须是有效数字`);
    return [clampNum(x, -128, 416, 2), clampNum(y, -128, 352, 2)];
  };
  const al = readAnchor(obj.wristAnchorL, `${label}.wristAnchorL`);
  if (al) out.wristAnchorL = al;
  const ar = readAnchor(obj.wristAnchorR, `${label}.wristAnchorR`);
  if (ar) out.wristAnchorR = ar;
  if (obj.cuffWidthRange != null) {
    if (!Array.isArray(obj.cuffWidthRange) || obj.cuffWidthRange.length !== 2) throw new Error(`${label}.cuffWidthRange 必须是 [min, max] 数组`);
    const lo = Number(obj.cuffWidthRange[0]), hi = Number(obj.cuffWidthRange[1]);
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) throw new Error(`${label}.cuffWidthRange 必须是有效数字`);
    const cLo = clampNum(lo, 4, 48, 2);
    const cHi = clampNum(Math.max(cLo, hi), 4, 48, 2);
    out.cuffWidthRange = [cLo, cHi];
  }
  if (obj.overlapY != null) {
    const oy = Number(obj.overlapY);
    if (Number.isFinite(oy)) out.overlapY = clampNum(oy, -4, 24, 2);
  }
  return out;
}

/** 在目录根层（或仅一层直接子目录）查找 *.model3.json。 */
export function findStandaloneModel3(dir: string): string | null {
  let entries: string[];
  try { entries = fs.readdirSync(dir).sort(); } catch { return null; }
  for (const name of entries) {
    if (!/\.model3\.json$/i.test(name)) continue;
    try {
      if (fs.lstatSync(path.join(dir, name)).isFile()) return name;
    } catch { /* skip */ }
  }
  const nested: string[] = [];
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const sub = path.join(dir, name);
    try {
      if (!fs.lstatSync(sub).isDirectory()) continue;
      for (const child of fs.readdirSync(sub).sort()) {
        if (!/\.model3\.json$/i.test(child)) continue;
        if (fs.lstatSync(path.join(sub, child)).isFile()) nested.push(`${name}/${child}`);
      }
    } catch { /* skip */ }
  }
  return nested.length ? nested[0] : null;
}

function findAutoPreview(rootDir: string, modelDirRel: string, explicit?: unknown): { file: string; type: Live2dImageType } | undefined {
  if (typeof explicit === "string" && explicit.trim()) {
    const rel = safeRelPath(explicit, "live2d.preview");
    const { full, stat } = resolveSafeFile(rootDir, rel, "live2d.preview");
    if (stat.size > 5 * 1024 * 1024) throw new Error("live2d.preview 预览图不能超过 5 MB");
    const type = detectImageType(readHead(full));
    if (!type) throw new Error("live2d.preview 不是 PNG、GIF、WebP 或 JPEG 图片");
    return { file: full, type };
  }
  const searchDirs = modelDirRel ? [rootDir, path.join(rootDir, ...modelDirRel.split("/"))] : [rootDir];
  for (const d of searchDirs) {
    for (const base of PREVIEW_NAMES) {
      for (const ext of PREVIEW_EXTS) {
        const candidate = path.join(d, base + ext);
        try {
          const st = fs.lstatSync(candidate);
          if (!st.isFile() || st.size > 5 * 1024 * 1024) continue;
          const type = detectImageType(readHead(candidate));
          if (type) return { file: candidate, type };
        } catch { /* skip */ }
      }
    }
    const resDir = path.join(d, "resources");
    try {
      if (fs.lstatSync(resDir).isDirectory()) {
        for (const ext of PREVIEW_EXTS) {
          const candidate = path.join(resDir, `cover${ext}`);
          try {
            const st = fs.lstatSync(candidate);
            if (!st.isFile() || st.size > 5 * 1024 * 1024) continue;
            const type = detectImageType(readHead(candidate));
            if (type) return { file: candidate, type };
          } catch { /* skip */ }
        }
      }
    } catch { /* skip */ }
  }
  return undefined;
}

function listBongoCompanionImages(rootDir: string, modelDirRel: string): {
  background?: { rel: string; full: string; size: number };
  leftKeys: Array<{ stem: string; rel: string; full: string; size: number }>;
  rightKeys: Array<{ stem: string; rel: string; full: string; size: number }>;
} {
  const empty = { leftKeys: [], rightKeys: [] };
  const resRel = modelDirRel ? `${modelDirRel}/resources` : "resources";
  const resFull = path.join(rootDir, ...resRel.split("/"));
  try {
    if (!fs.lstatSync(resFull).isDirectory()) return empty;
  } catch {
    return empty;
  }
  let background: { rel: string; full: string; size: number } | undefined;
  for (const ext of BONGO_IMG_EXTS) {
    const rel = `${resRel}/background${ext}`;
    try {
      const info = resolveSafeFile(rootDir, rel, "resources/background");
      if (detectImageType(readHead(info.full))) {
        background = { rel, full: info.full, size: info.stat.size };
        break;
      }
    } catch { /* absent or unsafe */ }
  }
  const scanKeys = (sub: "left-keys" | "right-keys") => {
    const subRel = `${resRel}/${sub}`;
    const subFull = path.join(rootDir, ...subRel.split("/"));
    const items: Array<{ stem: string; rel: string; full: string; size: number }> = [];
    let entries: string[];
    try {
      if (!fs.lstatSync(subFull).isDirectory()) return items;
      entries = fs.readdirSync(subFull).sort();
    } catch {
      return items;
    }
    const seen = new Set<string>();
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const ext = path.extname(name).toLowerCase();
      if (!BONGO_IMG_EXTS.includes(ext)) continue;
      const stem = name.slice(0, -ext.length).trim();
      if (!stem || !SAFE_KEY_STEM.test(stem)) continue;
      const keyLower = stem.toLowerCase();
      if (seen.has(keyLower)) continue;
      const rel = `${subRel}/${name}`;
      try {
        const info = resolveSafeFile(rootDir, rel, `resources/${sub}/${name}`);
        if (!detectImageType(readHead(info.full))) continue;
        seen.add(keyLower);
        items.push({ stem, rel, full: info.full, size: info.stat.size });
      } catch { /* skip symlink or unreadable */ }
    }
    return items;
  };
  return {
    ...(background ? { background } : {}),
    leftKeys: scanKeys("left-keys"),
    rightKeys: scanKeys("right-keys"),
  };
}

function findBundledCore(rootDir: string, modelDirRel: string): string | undefined {
  const dirs = modelDirRel ? [rootDir, path.join(rootDir, ...modelDirRel.split("/"))] : [rootDir];
  for (const d of dirs) {
    const candidate = path.join(d, LIVE2D_CORE_FILE);
    try {
      if (!fs.lstatSync(candidate).isFile()) continue;
      validateLive2dCoreFile(candidate);
      return candidate;
    } catch { /* skip invalid */ }
  }
  return undefined;
}

/** 校验并规划要复制的 Live2D 模型文件集合。 */
export function readLive2dModel(
  rootDir: string,
  modelRef: string,
  rawCfg?: unknown,
  opts?: { defaultMode?: Live2dMode; baseBytes?: number },
): Live2dReadPlan {
  const modelRel = safeRelPath(modelRef, "live2d.model");
  if (!/\.model3\.json$/i.test(modelRel)) throw new Error("live2d.model 必须指向 .model3.json 文件");
  const modelDirRel = path.posix.dirname(modelRel) === "." ? "" : path.posix.dirname(modelRel);
  const files = new Map<string, string>();
  const missing: string[] = [];
  let totalBytes = opts?.baseBytes ?? 0;

  const fileMaxMb = Math.round(LIVE2D_FILE_MAX / (1024 * 1024));
  const packMaxMb = Math.round(LIVE2D_PACK_MAX / (1024 * 1024));
  const trackFile = (rel: string, full: string, size: number, label: string) => {
    if (size > LIVE2D_FILE_MAX) throw new Error(`「${label}」超过 ${fileMaxMb} MB：${rel}`);
    if (files.has(rel)) return;
    if (files.size >= LIVE2D_FILES_MAX) throw new Error(`Live2D 模型文件超过 ${LIVE2D_FILES_MAX} 个上限`);
    totalBytes += size;
    if (totalBytes > LIVE2D_PACK_MAX) throw new Error(`整套 Live2D 模型超过 ${packMaxMb} MB 上限`);
    files.set(rel, full);
  };

  const mInfo = resolveSafeFile(rootDir, modelRel, "model3.json");
  const modelJson = readJsonFile(mInfo.full, mInfo.stat, modelRel);
  trackFile(modelRel, mInfo.full, mInfo.stat.size, "model3.json");

  const refs = modelJson.FileReferences;
  if (!refs || typeof refs !== "object" || Array.isArray(refs)) {
    throw new Error("model3.json 缺少 FileReferences 字段");
  }
  const fr = refs as Record<string, unknown>;

  // 必填：.moc3
  if (typeof fr.Moc !== "string" || !fr.Moc.trim()) throw new Error("model3.json 缺少 FileReferences.Moc（.moc3 文件）");
  const mocRel = joinRel(modelDirRel, fr.Moc, "Moc");
  const mocInfo = resolveSafeFile(rootDir, mocRel, "Moc");
  if (!isMoc3Head(readHead(mocInfo.full, 8))) throw new Error(`Moc 不是有效的 Live2D Cubism .moc3 文件：${mocRel}`);
  trackFile(mocRel, mocInfo.full, mocInfo.stat.size, "Moc");

  // 必填：至少一张有效贴图
  if (!Array.isArray(fr.Textures) || fr.Textures.length === 0) {
    throw new Error("model3.json 缺少 FileReferences.Textures 贴图列表");
  }
  for (let i = 0; i < fr.Textures.length; i++) {
    const texRel = joinRel(modelDirRel, fr.Textures[i], `Textures[${i}]`);
    const texInfo = resolveSafeFile(rootDir, texRel, `Textures[${i}]`);
    if (!detectImageType(readHead(texInfo.full))) {
      throw new Error(`Live2D 贴图不是 PNG、WebP、JPEG 或 GIF：${texRel}`);
    }
    trackFile(texRel, texInfo.full, texInfo.stat.size, `Textures[${i}]`);
  }

  // 可选 JSON 辅助文件（缺文件记入 missing 提示，不阻断导入）
  const addOptionalJson = (ref: unknown, label: string) => {
    if (typeof ref !== "string" || !ref.trim()) return;
    const rel = joinRel(modelDirRel, ref, label);
    let info: { full: string; stat: fs.Stats };
    try { info = resolveSafeFile(rootDir, rel, label); } catch { missing.push(rel); return; }
    readJsonFile(info.full, info.stat, rel);
    trackFile(rel, info.full, info.stat.size, label);
  };

  addOptionalJson(fr.Physics, "Physics");
  addOptionalJson(fr.Pose, "Pose");
  addOptionalJson(fr.DisplayInfo, "DisplayInfo");

  if (Array.isArray(fr.Expressions)) {
    for (let i = 0; i < fr.Expressions.length; i++) {
      const item = fr.Expressions[i];
      if (item && typeof item === "object" && !Array.isArray(item)) {
        addOptionalJson((item as Record<string, unknown>).File, `Expressions[${i}]`);
      }
    }
  }
  if (fr.Motions && typeof fr.Motions === "object" && !Array.isArray(fr.Motions)) {
    for (const [group, list] of Object.entries(fr.Motions as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (item && typeof item === "object" && !Array.isArray(item)) {
          addOptionalJson((item as Record<string, unknown>).File, `Motions.${group}[${i}]`);
        }
      }
    }
  }

  // 可选 BongoCat 伴生资源（resources/background.png、resources/left-keys/*.png、resources/right-keys/*.png）
  const companion = listBongoCompanionImages(rootDir, modelDirRel);
  if (companion.background) {
    trackFile(companion.background.rel, companion.background.full, companion.background.size, "resources/background");
  }
  for (const item of companion.leftKeys) {
    trackFile(item.rel, item.full, item.size, `resources/left-keys/${item.stem}`);
  }
  for (const item of companion.rightKeys) {
    trackFile(item.rel, item.full, item.size, `resources/right-keys/${item.stem}`);
  }

  const rawObj = rawCfg && typeof rawCfg === "object" && !Array.isArray(rawCfg) ? (rawCfg as Record<string, unknown>) : undefined;
  const preview = findAutoPreview(rootDir, modelDirRel, rawObj?.preview);
  if (preview) {
    const st = fs.lstatSync(preview.file);
    totalBytes += st.size;
    if (totalBytes > LIVE2D_PACK_MAX) throw new Error(`整套 Live2D 模型超过 ${packMaxMb} MB 上限`);
  }
  const localCoreFile = findBundledCore(rootDir, modelDirRel);

  const config = normalizeLive2dConfig(rawObj, modelRel, opts?.defaultMode ?? "full");
  if (config.actionClips) {
    const clipMaxMb = Math.round(LIVE2D_CLIP_MAX / (1024 * 1024));
    for (const [key, clip] of Object.entries(config.actionClips)) {
      const label = `actionClips.${key}`;
      const info = resolveSafeFile(rootDir, clip.file, label);
      if (info.stat.size > LIVE2D_CLIP_MAX) throw new Error(`「${label}」超过 ${clipMaxMb} MB：${clip.file}`);
      if (!detectClipMime(readHead(info.full, 128))) {
        throw new Error(`「${label}」不是有效的 WebM 视频或 PNG/GIF/WebP 动图：${clip.file}`);
      }
      trackFile(clip.file, info.full, info.stat.size, label);
    }
  }
  if (config.actionTransitions) {
    const clipMaxMb = Math.round(LIVE2D_CLIP_MAX / (1024 * 1024));
    for (const [key, clip] of Object.entries(config.actionTransitions)) {
      const label = `actionTransitions.${key}`;
      const info = resolveSafeFile(rootDir, clip.file, label);
      if (info.stat.size > LIVE2D_CLIP_MAX) throw new Error(`「${label}」超过 ${clipMaxMb} MB：${clip.file}`);
      if (!detectClipMime(readHead(info.full, 128))) {
        throw new Error(`「${label}」不是有效的 WebM 视频或 PNG/GIF/WebP 动图：${clip.file}`);
      }
      trackFile(clip.file, info.full, info.stat.size, label);
    }
  }
  if (config.workLaptopOverlay) {
    const label = "live2d.workLaptopOverlay";
    const info = resolveSafeFile(rootDir, config.workLaptopOverlay, label);
    if (info.stat.size > 5 * 1024 * 1024) throw new Error("「live2d.workLaptopOverlay」超过 5 MB");
    const type = detectImageType(readHead(info.full));
    if (!type || type === "jpeg") throw new Error(`「${label}」必须是 PNG、WebP 或 GIF 透明图：${config.workLaptopOverlay}`);
    trackFile(config.workLaptopOverlay, info.full, info.stat.size, label);
  }
  if (preview) config.preview = `live2d-preview.${preview.type === "jpeg" ? "jpg" : preview.type}`;
  else delete config.preview;
  if (localCoreFile) config.hasLocalCore = true;
  else delete config.hasLocalCore;

  const modelStem = path.posix.basename(modelRel).replace(/\.model3\.json$/i, "").trim();
  const dirStem = modelDirRel ? path.posix.basename(modelDirRel).trim() : "";
  const folderStem = dirStem || path.basename(path.resolve(rootDir)).trim();
  const rawName = (modelStem && !/^(model|cat)$/i.test(modelStem) ? modelStem : folderStem || modelStem || "Live2D").slice(0, 40);

  return { suggestedName: rawName, config, files, totalBytes, preview, localCoreFile, missing };
}

export function copyLive2dFiles(plan: Live2dReadPlan, targetPackDir: string) {
  const base = path.join(targetPackDir, "live2d");
  for (const [rel, src] of plan.files) {
    const dst = path.join(base, ...rel.split("/"));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    copyIntoData(src, dst);
  }
  if (plan.preview && plan.config.preview) {
    copyIntoData(plan.preview.file, path.join(targetPackDir, plan.config.preview));
  }
  if (plan.localCoreFile) {
    copyIntoData(plan.localCoreFile, path.join(targetPackDir, LIVE2D_CORE_FILE));
  }
}

export function live2dImportWarnings(plan: Live2dReadPlan): string[] {
  const notes: string[] = [];
  if (plan.missing.length) {
    notes.push(`有 ${plan.missing.length} 个可选动作/表情文件未找到，已自动跳过`);
  }
  if (plan.localCoreFile) {
    notes.push("已检测到模型附带的 live2dcubismcore.min.js，请确认其来自 Live2D 官方 SDK");
  } else if (!live2dCoreStatus().installed) {
    notes.push("尚未导入 Live2D 核心文件（live2dcubismcore.min.js），请在「桌宠」设置页导入一次后即可显示");
  }
  return notes;
}

export function readStoredLive2dPreview(packDir: string, config: Live2dConfig): string | null {
  if (!config.preview || /[\\/]/.test(config.preview)) return null;
  const full = path.join(packDir, config.preview);
  try {
    const st = fs.lstatSync(full);
    if (!st.isFile() || st.size > 5 * 1024 * 1024) return null;
    const type = detectImageType(readHead(full));
    if (!type) return null;
    return `data:${IMAGE_MIME[type]};base64,${fs.readFileSync(full).toString("base64")}`;
  } catch {
    return null;
  }
}

/** 轻量校验已存储的 Live2D 模型是否存在（供 listPetPacks 使用，不加载二进制贴图）。 */
export function verifyStoredLive2d(packDir: string, rawConfig: unknown, defaultMode: Live2dMode = "full"): Live2dConfig {
  if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
    throw new Error("live2d 配置缺失");
  }
  const modelRel = safeRelPath((rawConfig as Record<string, unknown>).model, "live2d.model");
  const config = normalizeLive2dConfig(rawConfig, modelRel, defaultMode);
  const root = path.join(packDir, "live2d");
  const mInfo = resolveSafeFile(root, modelRel, "model3.json");
  const modelJson = readJsonFile(mInfo.full, mInfo.stat, modelRel);
  const fr = (modelJson.FileReferences || {}) as Record<string, unknown>;
  const modelDirRel = path.posix.dirname(modelRel) === "." ? "" : path.posix.dirname(modelRel);
  const mocRel = joinRel(modelDirRel, fr.Moc, "Moc");
  const mocInfo = resolveSafeFile(root, mocRel, "Moc");
  if (!cachedIsMoc3(mocInfo.full, mocInfo.stat)) throw new Error("Moc 文件已损坏");
  if (!Array.isArray(fr.Textures) || fr.Textures.length === 0) throw new Error("缺少贴图");
  const firstTexRel = joinRel(modelDirRel, fr.Textures[0], "Textures[0]");
  resolveSafeFile(root, firstTexRel, "Textures[0]");
  if (config.actionClips) {
    for (const [key, clip] of Object.entries(config.actionClips)) {
      const info = resolveSafeFile(root, clip.file, `actionClips.${key}`);
      if (info.stat.size > LIVE2D_CLIP_MAX || !cachedClipMime(info.full, info.stat)) {
        throw new Error(`动作片段已损坏：${clip.file}`);
      }
    }
  }
  if (config.actionTransitions) {
    for (const [key, clip] of Object.entries(config.actionTransitions)) {
      const info = resolveSafeFile(root, clip.file, `actionTransitions.${key}`);
      if (info.stat.size > LIVE2D_CLIP_MAX || !cachedClipMime(info.full, info.stat)) {
        throw new Error(`动作过渡片段已损坏：${clip.file}`);
      }
    }
  }
  if (config.workLaptopOverlay) {
    const info = resolveSafeFile(root, config.workLaptopOverlay, "live2d.workLaptopOverlay");
    const type = cachedImageType(info.full, info.stat);
    if (info.stat.size > 5 * 1024 * 1024 || !type || type === "jpeg") {
      throw new Error(`工作态笔记本叠图已损坏：${config.workLaptopOverlay}`);
    }
  }
  const localCore = path.join(packDir, LIVE2D_CORE_FILE);
  try {
    config.hasLocalCore = fs.lstatSync(localCore).isFile();
  } catch {
    delete config.hasLocalCore;
  }
  return config;
}

export type ReadStoredBundleOpts = {
  includeClips?: boolean;
  includeTransitions?: boolean;
  includeWorkLaptop?: boolean;
  localCoreDir?: string;
  clipSource?: "base" | "outfit";
};

/** 快速读取并按 manifest mtime/size 缓存已存储宠物的 live2d 配置（避免每次按需拉取单个片段时全目录扫描 500+ 文件）。 */
export function readStoredLive2dConfigFast(packDir: string): Live2dConfig | null {
  const manifest = path.resolve(packDir, "pet.json");
  let st: fs.Stats;
  try { st = fs.lstatSync(manifest); } catch { return null; }
  if (!st.isFile() || st.size > LIVE2D_JSON_MAX) return null;
  const sig = statSig(st);
  const hit = manifestConfigCache.get(manifest);
  if (hit && hit.sig === sig) return hit.config;
  try {
    const raw = JSON.parse(fs.readFileSync(manifest, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || !raw.live2d || typeof raw.live2d !== "object") return null;
    const l2d = raw.live2d as Record<string, unknown>;
    const modelRel = safeRelPath(l2d.model, "live2d.model");
    const states = raw.states && typeof raw.states === "object" && !Array.isArray(raw.states) ? raw.states as Record<string, unknown> : null;
    const hasIdle = Boolean(states && typeof states.idle === "string" && states.idle.trim());
    const config = normalizeLive2dConfig(l2d, modelRel, hasIdle ? "desk" : "full");
    cacheSet(manifestConfigCache, manifest, { sig, config }, MANIFEST_CACHE_MAX);
    return config;
  } catch {
    return null;
  }
}

/** 读取已存储 Live2D 模型的完整数据包（仅在桌宠窗口实际挂载该模型时调用）。 */
export function readStoredLive2dBundle(packDir: string, config: Live2dConfig, opts?: ReadStoredBundleOpts): Live2dBundle {
  const includeClips = opts?.includeClips !== false;
  const includeTransitions = opts?.includeTransitions !== false;
  const includeWorkLaptop = opts?.includeWorkLaptop !== false;
  const clipSource = opts?.clipSource;
  const coreDir = opts?.localCoreDir || packDir;
  const root = path.join(packDir, "live2d");
  const modelRel = safeRelPath(config.model, "live2d.model");
  const modelDirRel = path.posix.dirname(modelRel) === "." ? "" : path.posix.dirname(modelRel);
  const mInfo = resolveSafeFile(root, modelRel, "model3.json");
  const modelJson = readJsonFile(mInfo.full, mInfo.stat, modelRel);
  const fr = (modelJson.FileReferences || {}) as Record<string, unknown>;

  let total = mInfo.stat.size;
  const checkBudget = (size: number) => {
    if (size > LIVE2D_FILE_MAX) throw new Error("模型文件超出大小限制");
    total += size;
    if (total > LIVE2D_PACK_MAX) throw new Error("模型总大小超出限制");
  };

  const mocRel = joinRel(modelDirRel, fr.Moc, "Moc");
  const mocInfo = resolveSafeFile(root, mocRel, "Moc");
  checkBudget(mocInfo.stat.size);
  const mocBuf = fs.readFileSync(mocInfo.full);
  if (!isMoc3Head(mocBuf)) throw new Error("Moc 文件无效");

  if (!Array.isArray(fr.Textures) || fr.Textures.length === 0) throw new Error("缺少贴图");
  const textures: Array<{ path: string; mime: string; data: Uint8Array }> = [];
  for (let i = 0; i < fr.Textures.length; i++) {
    const texRel = joinRel(modelDirRel, fr.Textures[i], `Textures[${i}]`);
    const texInfo = resolveSafeFile(root, texRel, `Textures[${i}]`);
    checkBudget(texInfo.stat.size);
    const buf = fs.readFileSync(texInfo.full);
    const type = detectImageType(buf);
    if (!type) throw new Error(`贴图格式无效：${texRel}`);
    textures.push({ path: texRel, mime: IMAGE_MIME[type], data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) });
  }

  const readOptJson = (ref: unknown, label: string): Record<string, unknown> | undefined => {
    if (typeof ref !== "string" || !ref.trim()) return undefined;
    try {
      const rel = joinRel(modelDirRel, ref, label);
      const info = resolveSafeFile(root, rel, label);
      checkBudget(info.stat.size);
      return readJsonFile(info.full, info.stat, rel);
    } catch {
      return undefined;
    }
  };

  const physics = readOptJson(fr.Physics, "Physics");
  const pose = readOptJson(fr.Pose, "Pose");
  const displayInfo = readOptJson(fr.DisplayInfo, "DisplayInfo");

  const expressions: Record<string, Record<string, unknown>> = {};
  if (Array.isArray(fr.Expressions)) {
    for (const item of fr.Expressions) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      if (typeof obj.File !== "string" || !obj.File.trim()) continue;
      const key = typeof obj.Name === "string" && obj.Name.trim()
        ? obj.Name.trim()
        : path.posix.basename(obj.File).replace(/\.exp3\.json$/i, "");
      const parsed = readOptJson(obj.File, `Expression.${key}`);
      if (parsed) expressions[key] = parsed;
    }
  }

  const motions: Record<string, Record<string, unknown>> = {};
  if (fr.Motions && typeof fr.Motions === "object" && !Array.isArray(fr.Motions)) {
    for (const list of Object.values(fr.Motions as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const file = (item as Record<string, unknown>).File;
        if (typeof file !== "string" || !file.trim() || motions[file]) continue;
        const parsed = readOptJson(file, `Motion.${file}`);
        if (parsed) motions[file] = parsed;
      }
    }
  }

  const companion = listBongoCompanionImages(root, modelDirRel);
  const readImageAsset = (item: { full: string; size: number }): Live2dImageAsset | undefined => {
    checkBudget(item.size);
    const buf = fs.readFileSync(item.full);
    const type = detectImageType(buf);
    if (!type) return undefined;
    return { mime: IMAGE_MIME[type], data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
  };
  let resources: Live2dBongoResources | undefined;
  if (companion.background || companion.leftKeys.length || companion.rightKeys.length) {
    const background = companion.background ? readImageAsset(companion.background) : undefined;
    const leftKeys: Record<string, Live2dImageAsset> = {};
    for (const item of companion.leftKeys) {
      const asset = readImageAsset(item);
      if (asset) leftKeys[item.stem] = asset;
    }
    const rightKeys: Record<string, Live2dImageAsset> = {};
    for (const item of companion.rightKeys) {
      const asset = readImageAsset(item);
      if (asset) rightKeys[item.stem] = asset;
    }
    if (background || Object.keys(leftKeys).length || Object.keys(rightKeys).length) {
      resources = { ...(background ? { background } : {}), leftKeys, rightKeys };
    }
  }

  let actionClips: Record<string, Live2dActionClipAsset> | undefined;
  if (includeClips && config.actionClips) {
    const entries: Array<{ key: string; clip: Live2dActionClipConfig; full: string; size: number; mime: string }> = [];
    let clipBytes = 0;
    for (const [key, clip] of Object.entries(config.actionClips)) {
      const info = resolveSafeFile(root, clip.file, `actionClips.${key}`);
      if (info.stat.size > LIVE2D_CLIP_MAX) throw new Error("动作片段超出大小限制");
      checkBudget(info.stat.size);
      const mime = detectClipMime(readHead(info.full, 128));
      if (!mime) throw new Error(`动作片段格式无效：${clip.file}`);
      clipBytes += info.stat.size;
      entries.push({ key, clip, full: info.full, size: info.stat.size, mime });
    }
    const eager = clipBytes <= LIVE2D_EAGER_CLIPS_MAX_BYTES;
    const map: Record<string, Live2dActionClipAsset> = {};
    for (const item of entries) {
      let data: Uint8Array | undefined;
      if (eager) {
        const buf = fs.readFileSync(item.full);
        data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      }
      map[item.key] = {
        path: item.clip.file,
        mime: item.mime,
        ...(data ? { data } : { lazy: true }),
        ...(clipSource ? { source: clipSource } : {}),
        ...(item.clip.durationMs != null ? { durationMs: item.clip.durationMs } : {}),
        ...(item.clip.stillMs != null ? { stillMs: item.clip.stillMs } : {}),
        ...(item.clip.loop ? { loop: true } : {}),
        ...(item.clip.bottomShow != null ? { bottomShow: item.clip.bottomShow } : {}),
      };
    }
    if (Object.keys(map).length) actionClips = map;
  }

  let actionTransitions: Record<string, Live2dActionTransitionAsset> | undefined;
  if (includeTransitions && config.actionTransitions) {
    const entries: Array<{ key: string; clip: Live2dActionTransitionConfig; full: string; size: number; mime: string }> = [];
    let transitionBytes = 0;
    for (const [key, clip] of Object.entries(config.actionTransitions)) {
      const info = resolveSafeFile(root, clip.file, `actionTransitions.${key}`);
      if (info.stat.size > LIVE2D_CLIP_MAX) throw new Error("动作过渡片段超出大小限制");
      checkBudget(info.stat.size);
      const mime = detectClipMime(readHead(info.full, 128));
      if (!mime) throw new Error(`动作过渡片段格式无效：${clip.file}`);
      transitionBytes += info.stat.size;
      entries.push({ key, clip, full: info.full, size: info.stat.size, mime });
    }
    const eager = transitionBytes <= LIVE2D_EAGER_TRANSITIONS_MAX_BYTES;
    const map: Record<string, Live2dActionTransitionAsset> = {};
    for (const item of entries) {
      let data: Uint8Array | undefined;
      if (eager) {
        const buf = fs.readFileSync(item.full);
        data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      }
      map[item.key] = {
        path: item.clip.file,
        mime: item.mime,
        ...(data ? { data } : { lazy: true }),
        ...(clipSource ? { source: clipSource } : {}),
        ...(item.clip.durationMs != null ? { durationMs: item.clip.durationMs } : {}),
        ...(item.clip.stillMs != null ? { stillMs: item.clip.stillMs } : {}),
        ...(item.clip.bottomShow != null ? { bottomShow: item.clip.bottomShow } : {}),
        ...(item.clip.endsAt ? { endsAt: item.clip.endsAt } : {}),
        ...(item.clip.keepsWorkLaptop ? { keepsWorkLaptop: true } : {}),
        ...(item.clip.softExit ? { softExit: true } : {}),
      };
    }
    if (Object.keys(map).length) actionTransitions = map;
  }

  let workLaptopOverlay: Live2dImageAsset | undefined;
  if (includeWorkLaptop && config.workLaptopOverlay) {
    const info = resolveSafeFile(root, config.workLaptopOverlay, "live2d.workLaptopOverlay");
    if (info.stat.size > 5 * 1024 * 1024) throw new Error("工作态笔记本叠图超出大小限制");
    checkBudget(info.stat.size);
    const buf = fs.readFileSync(info.full);
    const type = detectImageType(buf);
    if (!type || type === "jpeg") throw new Error(`工作态笔记本叠图格式无效：${config.workLaptopOverlay}`);
    workLaptopOverlay = { mime: IMAGE_MIME[type], data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
  }

  let hasLocalCore = false;
  try {
    validateLive2dCoreFile(path.join(coreDir, LIVE2D_CORE_FILE));
    hasLocalCore = true;
  } catch { /* absent */ }

  return {
    modelPath: modelRel,
    modelJson,
    moc3: new Uint8Array(mocBuf.buffer, mocBuf.byteOffset, mocBuf.byteLength),
    textures,
    ...(resources ? { resources } : {}),
    ...(physics ? { physics } : {}),
    ...(pose ? { pose } : {}),
    ...(displayInfo ? { displayInfo } : {}),
    expressions,
    motions,
    ...(actionClips ? { actionClips } : {}),
    ...(actionTransitions ? { actionTransitions } : {}),
    ...(workLaptopOverlay ? { workLaptopOverlay } : {}),
    config: { ...config, ...(hasLocalCore ? { hasLocalCore: true } : {}) },
    hasLocalCore,
    hasGlobalCore: live2dCoreStatus().installed,
  };
}

/** 按需读取单个已声明的 Live2D 动作/过渡片段（用于 500+ 过渡包懒加载，严格白名单校验）。 */
export function readStoredLive2dClip(
  packDir: string,
  config: Pick<Live2dConfig, "actionClips" | "actionTransitions">,
  relPath: unknown,
): { path: string; mime: string; data: Uint8Array } | null {
  let norm: string;
  try { norm = safeRelPath(relPath, "live2d.clip"); } catch { return null; }
  const declared = new Set<string>();
  if (config.actionClips) {
    for (const c of Object.values(config.actionClips)) declared.add(c.file);
  }
  if (config.actionTransitions) {
    for (const c of Object.values(config.actionTransitions)) declared.add(c.file);
  }
  if (!declared.has(norm)) return null;
  try {
    const root = path.join(packDir, "live2d");
    const info = resolveSafeFile(root, norm, "live2d.clip");
    if (info.stat.size > LIVE2D_CLIP_MAX) return null;
    const buf = fs.readFileSync(info.full);
    const mime = detectClipMime(buf);
    if (!mime) return null;
    return { path: norm, mime, data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
  } catch {
    return null;
  }
}

export type Live2dOutfitReadPlan = {
  config: Live2dOutfitConfig;
  files: Map<string, string>;
  totalBytes: number;
  preview?: { file: string; type: Live2dImageType };
  missing: string[];
};

const OUTFIT_OVERRIDE_KEYS: readonly (keyof Live2dOutfitOverrides)[] = [
  "scale", "offsetX", "offsetY", "deskScale", "deskOffsetX", "deskOffsetY",
  "idleDeskMs", "deskLean", "hideDesk", "eyeBlink", "breath", "physics",
];

function normalizeOutfitManifest(
  raw: Record<string, unknown>,
  fallbackId: string,
  normalizeDesk?: (rawDesk: unknown) => Record<string, unknown> | undefined,
): Live2dOutfitConfig {
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > 40) throw new Error("outfit.json 里要写名字（name），最多 40 个字");
  const author = typeof raw.author === "string" ? raw.author.trim().slice(0, 40) : "";
  let id = fallbackId;
  if (typeof raw.id === "string" && raw.id.trim()) {
    const candidate = raw.id.trim();
    if (!LIVE2D_OUTFIT_ID.test(candidate)) throw new Error("outfit.json 的 id 只能包含字母、数字、下划线或短横线，且以字母或数字开头");
    id = candidate;
  }
  let type: Live2dOutfitType;
  if (raw.type != null) {
    if (raw.type !== "model" && raw.type !== "toggle" && raw.type !== "textures") {
      throw new Error("outfit.json 的 type 只能是 model、toggle 或 textures");
    }
    type = raw.type;
  } else if (typeof raw.model === "string" && raw.model.trim()) {
    type = "model";
  } else if (Array.isArray(raw.textures) && raw.textures.length > 0) {
    type = "textures";
  } else if (raw.partOpacities != null || raw.params != null || raw.expression != null) {
    type = "toggle";
  } else {
    throw new Error("outfit.json 需要指定 type（model / toggle / textures）或对应的模型/贴图/部件字段");
  }

  let modelRel: string | undefined;
  if (type === "model") {
    if (typeof raw.model !== "string" || !raw.model.trim()) throw new Error("outfit.json 的 type 为 model 时必须填写 model（.model3.json）");
    modelRel = safeRelPath(raw.model, "outfit.model");
    if (!/\.model3\.json$/i.test(modelRel)) throw new Error("outfit.model 必须指向 .model3.json 文件");
  }

  let textures: string[] | undefined;
  if (type === "textures") {
    if (!Array.isArray(raw.textures) || raw.textures.length === 0 || raw.textures.length > 32) {
      throw new Error("outfit.json 的 type 为 textures 时必须填写 1～32 张 textures 贴图路径");
    }
    textures = raw.textures.map((t, i) => safeRelPath(t, `outfit.textures[${i}]`));
  }

  const ovRaw = raw.live2dOverrides != null ? raw.live2dOverrides : undefined;
  if (ovRaw != null && (typeof ovRaw !== "object" || Array.isArray(ovRaw))) {
    throw new Error("outfit.json 的 live2dOverrides 必须是对象");
  }
  const mergedForNorm: Record<string, unknown> = {
    ...(ovRaw as Record<string, unknown> | undefined),
    ...(raw.frontParts != null ? { frontParts: raw.frontParts } : {}),
    ...(raw.groundParts != null ? { groundParts: raw.groundParts } : {}),
    ...(raw.armIk != null ? { armIk: raw.armIk } : {}),
    ...(raw.hang != null ? { hang: raw.hang } : {}),
    ...(raw.handStyle != null ? { handStyle: raw.handStyle } : {}),
    ...(raw.clipPolicy != null ? { clipPolicy: raw.clipPolicy } : {}),
    ...(raw.disabledActions != null ? { disabledActions: raw.disabledActions } : {}),
    ...(raw.partOpacities != null ? { partOpacities: raw.partOpacities } : {}),
    ...(raw.params != null ? { params: raw.params } : {}),
    ...(raw.expression != null ? { expression: raw.expression } : {}),
    ...(raw.actionClips != null ? { actionClips: raw.actionClips } : {}),
    ...(raw.actionTransitions != null ? { actionTransitions: raw.actionTransitions } : {}),
    ...(raw.workLaptopOverlay != null ? { workLaptopOverlay: raw.workLaptopOverlay } : {}),
  };
  const norm = normalizeLive2dConfig(mergedForNorm, modelRel || "outfit.model3.json", "full");
  const live2dOverrides: Live2dOutfitOverrides = {};
  if (ovRaw) {
    for (const k of OUTFIT_OVERRIDE_KEYS) {
      if (k in (ovRaw as Record<string, unknown>) && norm[k] !== undefined) {
        (live2dOverrides as Record<string, unknown>)[k] = norm[k];
      }
    }
  }
  const desk = raw.desk != null && normalizeDesk ? normalizeDesk(raw.desk) : undefined;
  const preview = typeof raw.preview === "string" && raw.preview.trim() && !/[\\/]/.test(raw.preview.trim()) && raw.preview.trim().length <= 100
    ? raw.preview.trim()
    : undefined;

  return {
    id,
    name,
    ...(author ? { author } : {}),
    type,
    ...(preview ? { preview } : {}),
    ...(modelRel ? { model: modelRel } : {}),
    ...(textures ? { textures } : {}),
    ...(norm.frontParts ? { frontParts: norm.frontParts } : {}),
    ...(norm.groundParts ? { groundParts: norm.groundParts } : {}),
    ...(norm.armIk ? { armIk: norm.armIk } : {}),
    ...(norm.hang ? { hang: norm.hang } : {}),
    ...(desk && Object.keys(desk).length ? { desk } : {}),
    ...(Object.keys(live2dOverrides).length ? { live2dOverrides } : {}),
    ...(norm.handStyle ? { handStyle: norm.handStyle } : {}),
    ...(norm.partOpacities ? { partOpacities: norm.partOpacities } : {}),
    ...(norm.params ? { params: norm.params } : {}),
    ...(norm.expression ? { expression: norm.expression } : {}),
    ...(norm.clipPolicy ? { clipPolicy: norm.clipPolicy } : {}),
    ...(norm.disabledActions ? { disabledActions: norm.disabledActions } : {}),
    ...(norm.actionClips ? { actionClips: norm.actionClips } : {}),
    ...(norm.actionTransitions ? { actionTransitions: norm.actionTransitions } : {}),
    ...(norm.workLaptopOverlay ? { workLaptopOverlay: norm.workLaptopOverlay } : {}),
  };
}

/** 校验并规划待导入的服装文件夹（每套服装独立享有 LIVE2D_FILES_MAX / LIVE2D_PACK_MAX 预算）。 */
export function readLive2dOutfitFolder(
  dir: string,
  normalizeDesk?: (rawDesk: unknown) => Record<string, unknown> | undefined,
): Live2dOutfitReadPlan {
  const manifest = path.join(dir, "outfit.json");
  let stat: fs.Stats;
  try { stat = fs.lstatSync(manifest); } catch { throw new Error("这个文件夹里没有 outfit.json"); }
  if (!stat.isFile() || stat.size > LIVE2D_OUTFIT_MANIFEST_MAX) throw new Error("outfit.json 不是普通文件，或者太大了");
  const raw = readJsonFile(manifest, stat, "outfit.json");
  const config = normalizeOutfitManifest(raw, "outfit-pending", normalizeDesk);
  const files = new Map<string, string>();
  const missing: string[] = [];
  let totalBytes = 0;
  const fileMaxMb = Math.round(LIVE2D_FILE_MAX / (1024 * 1024));
  const packMaxMb = Math.round(LIVE2D_PACK_MAX / (1024 * 1024));
  const track = (rel: string, full: string, size: number, label: string) => {
    if (size > LIVE2D_FILE_MAX) throw new Error(`「${label}」超过 ${fileMaxMb} MB：${rel}`);
    if (files.has(rel)) return;
    if (files.size >= LIVE2D_FILES_MAX) throw new Error(`单套服装文件超过 ${LIVE2D_FILES_MAX} 个上限`);
    totalBytes += size;
    if (totalBytes > LIVE2D_PACK_MAX) throw new Error(`单套服装超过 ${packMaxMb} MB 上限`);
    files.set(rel, full);
  };

  let modelDirRel = "";
  if (config.type === "model" && config.model) {
    const plan = readLive2dModel(dir, config.model, undefined, { defaultMode: "full" });
    modelDirRel = path.posix.dirname(config.model) === "." ? "" : path.posix.dirname(config.model);
    for (const [rel, src] of plan.files) files.set(rel, src);
    totalBytes = plan.totalBytes;
    missing.push(...plan.missing);
  } else if (config.type === "textures" && config.textures) {
    for (let i = 0; i < config.textures.length; i++) {
      const rel = config.textures[i];
      const info = resolveSafeFile(dir, rel, `outfit.textures[${i}]`);
      if (!detectImageType(readHead(info.full))) throw new Error(`服装贴图不是 PNG、WebP、JPEG 或 GIF：${rel}`);
      track(rel, info.full, info.stat.size, `outfit.textures[${i}]`);
    }
  }

  const clipMaxMb = Math.round(LIVE2D_CLIP_MAX / (1024 * 1024));
  if (config.actionClips) {
    for (const [k, clip] of Object.entries(config.actionClips)) {
      const info = resolveSafeFile(dir, clip.file, `actionClips.${k}`);
      if (info.stat.size > LIVE2D_CLIP_MAX) throw new Error(`「actionClips.${k}」超过 ${clipMaxMb} MB：${clip.file}`);
      if (!detectClipMime(readHead(info.full, 128))) throw new Error(`「actionClips.${k}」不是有效的 WebM 或动图：${clip.file}`);
      track(clip.file, info.full, info.stat.size, `actionClips.${k}`);
    }
  }
  if (config.actionTransitions) {
    for (const [k, clip] of Object.entries(config.actionTransitions)) {
      const info = resolveSafeFile(dir, clip.file, `actionTransitions.${k}`);
      if (info.stat.size > LIVE2D_CLIP_MAX) throw new Error(`「actionTransitions.${k}」超过 ${clipMaxMb} MB：${clip.file}`);
      if (!detectClipMime(readHead(info.full, 128))) throw new Error(`「actionTransitions.${k}」不是有效的 WebM 或动图：${clip.file}`);
      track(clip.file, info.full, info.stat.size, `actionTransitions.${k}`);
    }
  }
  if (config.workLaptopOverlay) {
    const info = resolveSafeFile(dir, config.workLaptopOverlay, "outfit.workLaptopOverlay");
    if (info.stat.size > 5 * 1024 * 1024) throw new Error("「outfit.workLaptopOverlay」超过 5 MB");
    const type = detectImageType(readHead(info.full));
    if (!type || type === "jpeg") throw new Error(`「outfit.workLaptopOverlay」必须是 PNG、WebP 或 GIF 透明图：${config.workLaptopOverlay}`);
    track(config.workLaptopOverlay, info.full, info.stat.size, "outfit.workLaptopOverlay");
  }

  const preview = findAutoPreview(dir, modelDirRel, raw.preview);
  if (preview) {
    const st = fs.lstatSync(preview.file);
    totalBytes += st.size;
    if (totalBytes > LIVE2D_PACK_MAX) throw new Error(`单套服装超过 ${packMaxMb} MB 上限`);
    config.preview = `outfit-preview.${preview.type === "jpeg" ? "jpg" : preview.type}`;
  } else {
    delete config.preview;
  }

  return { config, files, totalBytes, preview, missing };
}

export function copyLive2dOutfitFiles(plan: Live2dOutfitReadPlan, targetOutfitDir: string) {
  const base = path.join(targetOutfitDir, "live2d");
  for (const [rel, src] of plan.files) {
    const dst = path.join(base, ...rel.split("/"));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    copyIntoData(src, dst);
  }
  if (plan.preview && plan.config.preview) {
    copyIntoData(plan.preview.file, path.join(targetOutfitDir, plan.config.preview));
  }
}

/** 校验并读取已存储的单套服装配置（按文件头 stat 签名缓存，避免重复全盘读取）。 */
export function verifyStoredLive2dOutfit(
  outfitDir: string,
  outfitId: string,
  normalizeDesk?: (rawDesk: unknown) => Record<string, unknown> | undefined,
): Live2dOutfitConfig {
  const manifest = path.join(outfitDir, "outfit.json");
  let st: fs.Stats;
  try { st = fs.lstatSync(manifest); } catch { throw new Error("缺少 outfit.json"); }
  if (!st.isFile() || st.size > LIVE2D_OUTFIT_MANIFEST_MAX) throw new Error("outfit.json 无效");
  const raw = readJsonFile(manifest, st, "outfit.json");
  const config = normalizeOutfitManifest({ ...raw, id: outfitId }, outfitId, normalizeDesk);
  const root = path.join(outfitDir, "live2d");
  if (config.type === "model" && config.model) {
    verifyStoredLive2d(outfitDir, { model: config.model, mode: "full" }, "full");
  } else if (config.type === "textures" && config.textures) {
    for (let i = 0; i < config.textures.length; i++) {
      const info = resolveSafeFile(root, config.textures[i], `outfit.textures[${i}]`);
      if (info.stat.size > LIVE2D_FILE_MAX || !cachedImageType(info.full, info.stat)) {
        throw new Error(`服装贴图已损坏：${config.textures[i]}`);
      }
    }
  }
  if (config.actionClips) {
    for (const [k, clip] of Object.entries(config.actionClips)) {
      const info = resolveSafeFile(root, clip.file, `actionClips.${k}`);
      if (info.stat.size > LIVE2D_CLIP_MAX || !cachedClipMime(info.full, info.stat)) {
        throw new Error(`服装动作片段已损坏：${clip.file}`);
      }
    }
  }
  if (config.actionTransitions) {
    for (const [k, clip] of Object.entries(config.actionTransitions)) {
      const info = resolveSafeFile(root, clip.file, `actionTransitions.${k}`);
      if (info.stat.size > LIVE2D_CLIP_MAX || !cachedClipMime(info.full, info.stat)) {
        throw new Error(`服装过渡片段已损坏：${clip.file}`);
      }
    }
  }
  if (config.workLaptopOverlay) {
    const info = resolveSafeFile(root, config.workLaptopOverlay, "outfit.workLaptopOverlay");
    const type = cachedImageType(info.full, info.stat);
    if (info.stat.size > 5 * 1024 * 1024 || !type || type === "jpeg") {
      throw new Error(`服装工作态叠图已损坏：${config.workLaptopOverlay}`);
    }
  }
  return config;
}

export function readStoredOutfitPreview(outfitDir: string, preview?: string): string | null {
  if (!preview || /[\\/]/.test(preview)) return null;
  const full = path.join(outfitDir, preview);
  try {
    const st = fs.lstatSync(full);
    if (!st.isFile() || st.size > 5 * 1024 * 1024) return null;
    const type = detectImageType(readHead(full));
    if (!type) return null;
    return `data:${IMAGE_MIME[type]};base64,${fs.readFileSync(full).toString("base64")}`;
  } catch {
    return null;
  }
}

export function readStoredOutfitTextures(
  outfitDir: string,
  rels: string[],
): Array<{ path: string; mime: string; data: Uint8Array }> {
  const root = path.join(outfitDir, "live2d");
  const out: Array<{ path: string; mime: string; data: Uint8Array }> = [];
  let total = 0;
  for (let i = 0; i < rels.length; i++) {
    const rel = safeRelPath(rels[i], `outfit.textures[${i}]`);
    const info = resolveSafeFile(root, rel, `outfit.textures[${i}]`);
    if (info.stat.size > LIVE2D_FILE_MAX) throw new Error("服装贴图超出大小限制");
    total += info.stat.size;
    if (total > LIVE2D_PACK_MAX) throw new Error("服装贴图总大小超出限制");
    const buf = fs.readFileSync(info.full);
    const type = detectImageType(buf);
    if (!type) throw new Error(`服装贴图格式无效：${rel}`);
    out.push({ path: rel, mime: IMAGE_MIME[type], data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) });
  }
  return out;
}

/** 快速按 manifest stat 缓存读取已存储服装配置（用于按需拉取单个片段，避免重复扫全目录）。 */
export function readStoredOutfitConfigFast(outfitDir: string, outfitId: string): Live2dOutfitConfig | null {
  const manifest = path.resolve(outfitDir, "outfit.json");
  let st: fs.Stats;
  try { st = fs.lstatSync(manifest); } catch { return null; }
  if (!st.isFile() || st.size > LIVE2D_OUTFIT_MANIFEST_MAX) return null;
  const sig = statSig(st);
  const key = `outfit:${manifest}`;
  const hit = manifestConfigCache.get(key) as unknown as { sig: string; config: Live2dOutfitConfig } | undefined;
  if (hit && hit.sig === sig) return hit.config;
  try {
    const raw = readJsonFile(manifest, st, "outfit.json");
    const config = normalizeOutfitManifest({ ...raw, id: outfitId }, outfitId);
    cacheSet(manifestConfigCache as unknown as Map<string, { sig: string; config: Live2dOutfitConfig }>, key, { sig, config }, MANIFEST_CACHE_MAX);
    return config;
  } catch {
    return null;
  }
}

/** 读取指定包/服装目录下的动作片段、过渡片段与工作态笔电叠图（不要求目录含 model3.json）。 */
export function readStoredLive2dMedia(
  packDir: string,
  config: Pick<Live2dConfig, "actionClips" | "actionTransitions" | "workLaptopOverlay">,
  source: "base" | "outfit",
  opts?: { disabledActions?: Set<string>; includeClips?: boolean; includeTransitions?: boolean; includeWorkLaptop?: boolean },
): {
  actionClips?: Record<string, Live2dActionClipAsset>;
  actionTransitions?: Record<string, Live2dActionTransitionAsset>;
  workLaptopOverlay?: Live2dImageAsset;
} {
  const root = path.join(packDir, "live2d");
  const disabled = opts?.disabledActions;
  const includeClips = opts?.includeClips !== false;
  const includeTransitions = opts?.includeTransitions !== false;
  const includeWorkLaptop = opts?.includeWorkLaptop !== false;
  let total = 0;
  const checkBudget = (size: number) => {
    if (size > LIVE2D_FILE_MAX) throw new Error("模型文件超出大小限制");
    total += size;
    if (total > LIVE2D_PACK_MAX) throw new Error("模型总大小超出限制");
  };
  let actionClips: Record<string, Live2dActionClipAsset> | undefined;
  if (includeClips && config.actionClips) {
    const entries: Array<{ key: string; clip: Live2dActionClipConfig; full: string; size: number; mime: string }> = [];
    let clipBytes = 0;
    for (const [key, clip] of Object.entries(config.actionClips)) {
      if (disabled?.has(key)) continue;
      const info = resolveSafeFile(root, clip.file, `actionClips.${key}`);
      if (info.stat.size > LIVE2D_CLIP_MAX) throw new Error("动作片段超出大小限制");
      checkBudget(info.stat.size);
      const mime = detectClipMime(readHead(info.full, 128));
      if (!mime) throw new Error(`动作片段格式无效：${clip.file}`);
      clipBytes += info.stat.size;
      entries.push({ key, clip, full: info.full, size: info.stat.size, mime });
    }
    const eager = clipBytes <= LIVE2D_EAGER_CLIPS_MAX_BYTES;
    const map: Record<string, Live2dActionClipAsset> = {};
    for (const item of entries) {
      let data: Uint8Array | undefined;
      if (eager) {
        const buf = fs.readFileSync(item.full);
        data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      }
      map[item.key] = {
        path: item.clip.file,
        mime: item.mime,
        ...(data ? { data } : { lazy: true }),
        source,
        ...(item.clip.durationMs != null ? { durationMs: item.clip.durationMs } : {}),
        ...(item.clip.stillMs != null ? { stillMs: item.clip.stillMs } : {}),
        ...(item.clip.loop ? { loop: true } : {}),
        ...(item.clip.bottomShow != null ? { bottomShow: item.clip.bottomShow } : {}),
      };
    }
    if (Object.keys(map).length) actionClips = map;
  }
  let actionTransitions: Record<string, Live2dActionTransitionAsset> | undefined;
  if (includeTransitions && config.actionTransitions) {
    const entries: Array<{ key: string; clip: Live2dActionTransitionConfig; full: string; size: number; mime: string }> = [];
    let transitionBytes = 0;
    for (const [key, clip] of Object.entries(config.actionTransitions)) {
      const m = SAFE_TRANSITION_KEY.exec(key);
      if (disabled && m && (disabled.has(m[1]) || disabled.has(m[2]))) continue;
      const info = resolveSafeFile(root, clip.file, `actionTransitions.${key}`);
      if (info.stat.size > LIVE2D_CLIP_MAX) throw new Error("动作过渡片段超出大小限制");
      checkBudget(info.stat.size);
      const mime = detectClipMime(readHead(info.full, 128));
      if (!mime) throw new Error(`动作过渡片段格式无效：${clip.file}`);
      transitionBytes += info.stat.size;
      entries.push({ key, clip, full: info.full, size: info.stat.size, mime });
    }
    const eager = transitionBytes <= LIVE2D_EAGER_TRANSITIONS_MAX_BYTES;
    const map: Record<string, Live2dActionTransitionAsset> = {};
    for (const item of entries) {
      let data: Uint8Array | undefined;
      if (eager) {
        const buf = fs.readFileSync(item.full);
        data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      }
      map[item.key] = {
        path: item.clip.file,
        mime: item.mime,
        ...(data ? { data } : { lazy: true }),
        source,
        ...(item.clip.durationMs != null ? { durationMs: item.clip.durationMs } : {}),
        ...(item.clip.stillMs != null ? { stillMs: item.clip.stillMs } : {}),
        ...(item.clip.bottomShow != null ? { bottomShow: item.clip.bottomShow } : {}),
        ...(item.clip.endsAt ? { endsAt: item.clip.endsAt } : {}),
        ...(item.clip.keepsWorkLaptop ? { keepsWorkLaptop: true } : {}),
        ...(item.clip.softExit ? { softExit: true } : {}),
      };
    }
    if (Object.keys(map).length) actionTransitions = map;
  }
  let workLaptopOverlay: Live2dImageAsset | undefined;
  if (includeWorkLaptop && config.workLaptopOverlay) {
    const info = resolveSafeFile(root, config.workLaptopOverlay, "live2d.workLaptopOverlay");
    if (info.stat.size > 5 * 1024 * 1024) throw new Error("工作态笔记本叠图超出大小限制");
    checkBudget(info.stat.size);
    const buf = fs.readFileSync(info.full);
    const type = detectImageType(buf);
    if (!type || type === "jpeg") throw new Error(`工作态笔记本叠图格式无效：${config.workLaptopOverlay}`);
    workLaptopOverlay = { mime: IMAGE_MIME[type], data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
  }
  return { ...(actionClips ? { actionClips } : {}), ...(actionTransitions ? { actionTransitions } : {}), ...(workLaptopOverlay ? { workLaptopOverlay } : {}) };
}

export function checkLive2dLocalCore(packDir: string): boolean {
  try {
    validateLive2dCoreFile(path.join(packDir, LIVE2D_CORE_FILE));
    return true;
  } catch {
    return false;
  }
}
