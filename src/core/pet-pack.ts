import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { copyIntoData, dataFile, removeFromData, writeJson } from "./paths";
import { copyLive2dFiles, findStandaloneModel3, importLive2dCore, live2dCoreStatus, live2dImportWarnings, LIVE2D_PACK_MAX, readLive2dCoreScript, readLive2dModel, readStoredLive2dBundle, readStoredLive2dClip, readStoredLive2dPreview, removeLive2dCore, verifyStoredLive2d, type Live2dBundle, type Live2dConfig, type Live2dCoreStatus, type Live2dReadPlan } from "./pet-live2d";
import { normalizeTheme, readThemeFolder, THEME_FILE, themeFiles, themeFileType, type PetTheme } from "./pet-theme";
import { sanitizeSvg, SVG_FILE_MAX } from "./svg-sanitize";

export { importLive2dCore, live2dCoreStatus, removeLive2dCore, type Live2dBundle, type Live2dConfig, type Live2dCoreStatus };

/**
 * 自定义桌宠（0.3.61）：用户选一个文件夹，里面有 pet.json 和各个状态的图片。
 *
 * ```json
 * { "name": "我的猫", "author": "可选", "states": { "idle": "idle.gif", "work": "work.gif", "sleep": "sleep.png" } }
 * ```
 *
 * - 只有 idle 是必须的，缺的状态用 idle 代替；
 * - 只收图片：PNG / GIF / WebP / JPEG，按文件头认，不看扩展名；SVG、HTML、脚本一律不收；
 * - 文件名只能是同一个文件夹里的文件（不能带路径、不能是链接）；单张 5 MB、整套 20 MB 以内；
 * - 导入时复制到 ~/.tokenpulse/pets/<id>/，之后只用这份副本，原文件夹删了改了都不影响。
 *
 * 也收 Clawd on Desk 格式的主题包（文件夹里是 theme.json，见 pet-theme.ts）：存成 pet.json 里 kind = "theme"、
 * theme 是收过的主题，动画文件平铺在同一个文件夹里（SVG 存消毒后的）。
 */

export const PET_STATES = ["idle", "work", "think", "sleep", "celebrate", "tight", "empty", "drag", "startle", "poke", "doze", "look", "wave", "peek", "dizzy"] as const;
export type PetState = (typeof PET_STATES)[number];
export const PET_DESK_IMAGES = [
  "body",
  "torso",
  "leftUpper",
  "rightUpper",
  "backHair",
  "earLeft",
  "earRight",
  "head",
  "eyes",
  "eyelids",
  "frontHair",
  "acc",
  "leftIdle",
  "leftTap",
  "rightIdle",
  "rightTap",
  "rightMouse",
  "rightClick",
  "privacy",
] as const;
export type PetDeskImageSlot = (typeof PET_DESK_IMAGES)[number];
export const PET_DESK_HANDS = ["auto", "custom", "paw", "none"] as const;
export type PetDeskHandsMode = (typeof PET_DESK_HANDS)[number];
export type PetDeskEyeBox = { cx: number; cy: number; halfSpan: number };
export type PetDeskPt = { x: number; y: number };
export type PetDeskArmRig = {
  shoulder?: PetDeskPt;
  elbow: PetDeskPt;
  tip: PetDeskPt;
  mouseElbow?: PetDeskPt;
  mouseTip?: PetDeskPt;
  maxDeg?: number;
  minScale?: number;
  maxScale?: number;
  bend?: -1 | 1;
};
export type PetDeskRig = {
  neck?: PetDeskPt;
  earLeft?: PetDeskPt;
  earRight?: PetDeskPt;
  frontHair?: PetDeskPt;
  acc?: PetDeskPt;
  eyeRange?: { x: number; y: number };
  headDeg?: number;
  headShift?: number;
  breath?: number;
  physics?: number;
  blink?: boolean;
  leftArm?: PetDeskArmRig;
  rightArm?: PetDeskArmRig;
};
export type PetDeskConfig = {
  hands?: PetDeskHandsMode;
  /** 键鼠整体水平平移（288×224 逻辑坐标，正值向右）；用于把键盘中心对准角色躯干中线。 */
  offsetX?: number;
  offsetY?: number;
  scale?: number;
  track?: number;
  /** 鼠标放在画面哪一侧（默认 right）。left：画面左侧、画面左手握——面朝观众的角色用自己的右手用鼠标。 */
  mouseSide?: "left" | "right";
  /** 鼠标相对默认位置的额外水平微调（288×224 本地坐标，正值向右），用于收紧鼠标与键盘间距防止拉臂。 */
  mouseOffsetX?: number;
  pawColor?: string;
  eyeBox?: PetDeskEyeBox;
  rig?: PetDeskRig;
  images?: Partial<Record<PetDeskImageSlot, string>>;
};
export type PetPack = { id: string; name: string; author: string; states: Partial<Record<PetState, string>>; desk?: PetDeskConfig; live2d?: Live2dConfig; kind?: "theme" | "live2d" };
type ImageType = "png" | "gif" | "webp" | "jpeg";
const SAFE_COLOR = /^(?:#[0-9a-f]{3}|#[0-9a-f]{6}|#[0-9a-f]{8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\))$/i;
const clampNum = (v: number, lo: number, hi: number, digits: number) => {
  const f = 10 ** digits;
  return Math.round(Math.max(lo, Math.min(hi, v)) * f) / f;
};

export const PET_FILE_MAX = 5 * 1024 * 1024;
export const PET_PACK_MAX = 20 * 1024 * 1024;
export const PET_MANIFEST_MAX = 1024 * 1024;
export const PET_PACKS_MAX = 20;
const MIME: Record<ImageType, string> = { png: "image/png", gif: "image/gif", webp: "image/webp", jpeg: "image/jpeg" };
const ID = /^pet-[a-f0-9]{8}$/;

export function petsDir() { return dataFile("pets"); }

/** 按文件头认图片格式；不是这四种返回 null。 */
export function imageType(head: Buffer): ImageType | null {
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (head.length >= 6 && /^GIF8[79]a$/.test(head.subarray(0, 6).toString("latin1"))) return "gif";
  if (head.length >= 12 && head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpeg";
  return null;
}

function readHead(file: string) {
  const fd = fs.openSync(file, "r");
  try { const buffer = Buffer.alloc(16); const n = fs.readSync(fd, buffer, 0, 16, 0); return buffer.subarray(0, n); } finally { fs.closeSync(fd); }
}

/** 读并校验一个宠物文件夹。出错时抛出给用户看的中文说明。 */
export function readPetFolder(dir: string, opts?: { stored?: boolean }): {
  name: string;
  author: string;
  files: Partial<Record<PetState, { file: string; type: ImageType }>>;
  desk?: Omit<PetDeskConfig, "images">;
  deskFiles?: Partial<Record<PetDeskImageSlot, { file: string; type: ImageType }>>;
  live2dPlan?: Live2dReadPlan;
  live2d?: Live2dConfig;
} {
  const manifest = path.join(dir, "pet.json");
  let stat: fs.Stats;
  try { stat = fs.lstatSync(manifest); } catch { throw new Error("这个文件夹里没有 pet.json"); }
  if (!stat.isFile() || stat.size > PET_MANIFEST_MAX) throw new Error("pet.json 不是普通文件，或者太大了");
  let raw: Record<string, unknown>;
  // 手写的清单：记事本等编辑器存的 UTF-8 文件开头可能带 BOM（theme.json、desk.json 也是这样处理）
  try { raw = JSON.parse(fs.readFileSync(manifest, "utf8").replace(/^\uFEFF/, "")); } catch { throw new Error("pet.json 不是有效的 JSON"); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("pet.json 不是有效的 JSON");
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > 40) throw new Error("pet.json 里要写名字（name），最多 40 个字");
  const author = typeof raw.author === "string" ? raw.author.trim().slice(0, 40) : "";
  const hasLive2d = raw.live2d != null;
  const states = raw.states && typeof raw.states === "object" && !Array.isArray(raw.states) ? raw.states as Record<string, unknown> : null;
  const hasIdle = Boolean(states && typeof states.idle === "string" && states.idle.trim());
  if (!hasIdle && !hasLive2d) throw new Error("pet.json 的 states 里至少要有 idle（空闲时的图片）");
  const files: Partial<Record<PetState, { file: string; type: ImageType }>> = {};
  let total = 0;
  const readImageSlot = (label: string, value: unknown): { file: string; type: ImageType } => {
    if (typeof value !== "string" || !value || value.length > 100 || /[\\/]/.test(value) || value === "." || value === "..") throw new Error(`「${label}」的图片要写成同一个文件夹里的文件名`);
    const file = path.join(dir, value);
    let info: fs.Stats;
    try { info = fs.lstatSync(file); } catch { throw new Error(`找不到「${label}」的图片：${value}`); }
    if (!info.isFile()) throw new Error(`「${label}」的图片不是普通文件：${value}`);
    if (info.size > PET_FILE_MAX) throw new Error(`「${label}」的图片超过 5 MB：${value}`);
    const type = imageType(readHead(file));
    if (!type) throw new Error(`「${label}」不是 PNG、GIF、WebP 或 JPEG 图片：${value}`);
    total += info.size;
    return { file, type };
  };
  if (states) {
    for (const state of PET_STATES) {
      const value = states[state];
      if (value == null) continue;
      files[state] = readImageSlot(state, value);
    }
  }
  const desk: Omit<PetDeskConfig, "images"> = {};
  const deskFiles: Partial<Record<PetDeskImageSlot, { file: string; type: ImageType }>> = {};
  if (raw.desk != null) {
    if (typeof raw.desk !== "object" || Array.isArray(raw.desk)) throw new Error("pet.json 的 desk 必须是对象");
    const d = raw.desk as Record<string, unknown>;
    if (d.hands != null) {
      if (typeof d.hands !== "string" || !(PET_DESK_HANDS as readonly string[]).includes(d.hands)) {
        throw new Error(`desk.hands 只能是 ${PET_DESK_HANDS.join(" / ")}`);
      }
      desk.hands = d.hands as PetDeskHandsMode;
    }
    if (d.offsetX != null) {
      const n = Number(d.offsetX);
      if (Number.isFinite(n)) desk.offsetX = clampNum(n, -64, 64, 1);
    }
    if (d.offsetY != null) {
      const n = Number(d.offsetY);
      if (Number.isFinite(n)) desk.offsetY = clampNum(n, -96, 24, 1);
    }
    if (d.scale != null) {
      const n = Number(d.scale);
      if (Number.isFinite(n)) desk.scale = clampNum(n, 0.5, 1.25, 2);
    }
    if (d.track != null) {
      const n = Number(d.track);
      if (Number.isFinite(n)) desk.track = clampNum(n, 0, 1, 2);
    }
    if (d.mouseSide != null) {
      if (d.mouseSide !== "left" && d.mouseSide !== "right") throw new Error("desk.mouseSide 只能是 left / right");
      desk.mouseSide = d.mouseSide;
    }
    if (d.mouseOffsetX != null) {
      const n = Number(d.mouseOffsetX);
      if (Number.isFinite(n)) desk.mouseOffsetX = clampNum(n, -36, 36, 1);
    }
    if (d.pawColor != null && d.pawColor !== "") {
      if (typeof d.pawColor !== "string" || d.pawColor.trim().length > 48 || !SAFE_COLOR.test(d.pawColor.trim())) {
        throw new Error("desk.pawColor 必须是有效的颜色值（如 #1f1d23 或 rgba(31,29,35,0.95)）");
      }
      desk.pawColor = d.pawColor.trim();
    }
    if (d.eyeBox != null) {
      if (typeof d.eyeBox !== "object" || Array.isArray(d.eyeBox)) throw new Error("desk.eyeBox 必须是对象");
      const eb = d.eyeBox as Record<string, unknown>;
      const cx = Number(eb.cx), cy = Number(eb.cy), halfSpan = Number(eb.halfSpan);
      if (Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(halfSpan)) {
        desk.eyeBox = { cx: clampNum(cx, 0, 288, 1), cy: clampNum(cy, 0, 224, 1), halfSpan: clampNum(halfSpan, 4, 80, 1) };
      }
    }
    if (d.rig != null) {
      if (typeof d.rig !== "object" || Array.isArray(d.rig)) throw new Error("desk.rig 必须是对象");
      const r = d.rig as Record<string, unknown>;
      const readPt = (val: unknown, label: string): PetDeskPt | null => {
        if (val == null) return null;
        if (typeof val !== "object" || Array.isArray(val)) throw new Error(`${label} 必须是 { x, y } 坐标对象`);
        const o = val as Record<string, unknown>;
        const x = Number(o.x), y = Number(o.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`${label} 的 x / y 必须是有效数字`);
        return { x: clampNum(x, -64, 352, 1), y: clampNum(y, -64, 288, 1) };
      };
      const readArm = (val: unknown, label: string, defBend: -1 | 1): PetDeskArmRig | null => {
        if (val == null) return null;
        if (typeof val !== "object" || Array.isArray(val)) throw new Error(`${label} 必须是对象`);
        const a = val as Record<string, unknown>;
        const elbow = readPt(a.elbow, `${label}.elbow`);
        const tip = readPt(a.tip, `${label}.tip`);
        if (!elbow || !tip) throw new Error(`${label} 需要包含 elbow 与 tip 坐标`);
        const out: PetDeskArmRig = { elbow, tip };
        const shoulder = readPt(a.shoulder, `${label}.shoulder`);
        if (shoulder) out.shoulder = shoulder;
        const mouseElbow = readPt(a.mouseElbow, `${label}.mouseElbow`);
        if (mouseElbow) out.mouseElbow = mouseElbow;
        const mouseTip = readPt(a.mouseTip, `${label}.mouseTip`);
        if (mouseTip) out.mouseTip = mouseTip;
        if (a.maxDeg != null) { const n = Number(a.maxDeg); if (Number.isFinite(n)) out.maxDeg = clampNum(n, 0, 75, 1); }
        if (a.minScale != null) { const n = Number(a.minScale); if (Number.isFinite(n)) out.minScale = clampNum(n, 0.6, 1, 2); }
        if (a.maxScale != null) { const n = Number(a.maxScale); if (Number.isFinite(n)) out.maxScale = clampNum(n, 1, 1.5, 2); }
        if (a.bend === -1 || a.bend === 1) out.bend = a.bend;
        else if (a.bend != null) out.bend = Number(a.bend) < 0 ? -1 : (Number(a.bend) > 0 ? 1 : defBend);
        return out;
      };
      const rig: PetDeskRig = {};
      const neck = readPt(r.neck, "desk.rig.neck"); if (neck) rig.neck = neck;
      const earLeft = readPt(r.earLeft, "desk.rig.earLeft"); if (earLeft) rig.earLeft = earLeft;
      const earRight = readPt(r.earRight, "desk.rig.earRight"); if (earRight) rig.earRight = earRight;
      const frontHair = readPt(r.frontHair, "desk.rig.frontHair"); if (frontHair) rig.frontHair = frontHair;
      const acc = readPt(r.acc, "desk.rig.acc"); if (acc) rig.acc = acc;
      if (r.eyeRange != null) {
        if (typeof r.eyeRange !== "object" || Array.isArray(r.eyeRange)) throw new Error("desk.rig.eyeRange 必须是对象");
        const er = r.eyeRange as Record<string, unknown>;
        const x = Number(er.x), y = Number(er.y);
        if (Number.isFinite(x) && Number.isFinite(y)) rig.eyeRange = { x: clampNum(x, 0, 16, 1), y: clampNum(y, 0, 16, 1) };
      }
      if (r.headDeg != null) { const n = Number(r.headDeg); if (Number.isFinite(n)) rig.headDeg = clampNum(n, 0, 25, 1); }
      if (r.headShift != null) { const n = Number(r.headShift); if (Number.isFinite(n)) rig.headShift = clampNum(n, 0, 12, 1); }
      if (r.breath != null) { const n = Number(r.breath); if (Number.isFinite(n)) rig.breath = clampNum(n, 0, 2, 2); }
      if (r.physics != null) { const n = Number(r.physics); if (Number.isFinite(n)) rig.physics = clampNum(n, 0, 2, 2); }
      if (typeof r.blink === "boolean") rig.blink = r.blink;
      const leftArm = readArm(r.leftArm, "desk.rig.leftArm", -1); if (leftArm) rig.leftArm = leftArm;
      const rightArm = readArm(r.rightArm, "desk.rig.rightArm", 1); if (rightArm) rig.rightArm = rightArm;
      if (Object.keys(rig).length > 0) desk.rig = rig;
    }
    if (d.images != null) {
      if (typeof d.images !== "object" || Array.isArray(d.images)) throw new Error("desk.images 必须是对象");
      const imgObj = d.images as Record<string, unknown>;
      for (const slot of PET_DESK_IMAGES) {
        const value = imgObj[slot];
        if (value == null || value === "") continue;
        deskFiles[slot] = readImageSlot(`desk.${slot}`, value);
      }
    }
  }
  if (total > PET_PACK_MAX) throw new Error("整套图片超过 20 MB");
  let live2dPlan: Live2dReadPlan | undefined;
  let live2d: Live2dConfig | undefined;
  if (hasLive2d) {
    if (typeof raw.live2d !== "object" || Array.isArray(raw.live2d)) throw new Error("pet.json 的 live2d 必须是对象");
    const l2dRaw = raw.live2d as Record<string, unknown>;
    const defaultMode = hasIdle ? "desk" : "full";
    if (!hasIdle && l2dRaw.mode === "desk") {
      throw new Error("live2d.mode 为 desk 时，pet.json 的 states 里至少要有 idle 图片");
    }
    if (opts?.stored) {
      live2d = verifyStoredLive2d(dir, l2dRaw, defaultMode);
    } else {
      if (typeof l2dRaw.model !== "string" || !l2dRaw.model.trim()) {
        throw new Error("pet.json 的 live2d.model 需要指向 .model3.json 文件");
      }
      live2dPlan = readLive2dModel(dir, l2dRaw.model, l2dRaw, { defaultMode, baseBytes: total });
      if (live2dPlan.totalBytes > LIVE2D_PACK_MAX) throw new Error(`整套 Live2D 模型超过 ${Math.round(LIVE2D_PACK_MAX / (1024 * 1024))} MB 上限`);
      live2d = live2dPlan.config;
    }
  }
  const hasDesk = Object.keys(desk).length > 0;
  const hasDeskFiles = Object.keys(deskFiles).length > 0;
  return {
    name,
    author,
    files,
    ...(hasDesk ? { desk } : {}),
    ...(hasDeskFiles ? { deskFiles } : {}),
    ...(live2dPlan ? { live2dPlan } : {}),
    ...(live2d ? { live2d } : {}),
  };
}

/** 存下来的主题（kind = "theme" 的 pet.json）。data：连动画内容一起读（SVG 再消毒一遍）；不要的话只核对 idle 在不在。 */
function readStoredTheme(dir: string, raw: Record<string, unknown>, data: boolean) {
  const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 40) : "";
  if (!name) throw new Error("pet.json 里要写名字（name）");
  const theme = normalizeTheme(raw.theme);
  const files: Record<string, { svg: string } | { src: string }> = {};
  let total = 0;
  for (const file of data ? themeFiles(theme) : [theme.states.idle![0]]) {
    if (!THEME_FILE.test(file)) throw new Error("文件名不对");
    const full = path.join(dir, file), info = fs.lstatSync(full);
    if (!info.isFile()) throw new Error(`不是普通文件：${file}`);
    const type = themeFileType(readHead(full), file);
    if (!type || info.size > (type === "svg" ? SVG_FILE_MAX : PET_FILE_MAX)) throw new Error(`文件不对：${file}`);
    total += info.size;
    if (total > PET_PACK_MAX) throw new Error("整套动画超过 20 MB");
    if (data) files[file] = type === "svg" ? { svg: sanitizeSvg(fs.readFileSync(full, "utf8")) } : { src: `data:${MIME[type]};base64,${fs.readFileSync(full).toString("base64")}` };
  }
  return { name, author: typeof raw.author === "string" ? raw.author.trim().slice(0, 40) : "", theme, files };
}

/** 读文件夹里的 pet.json：主题包返回 kind = "theme" 的那份，独立 Live2D 返回 kind = "live2d"，图片/混合宠物返回 null。 */
function storedKind(dir: string): Record<string, unknown> | null {
  const manifest = path.join(dir, "pet.json");
  let stat: fs.Stats;
  try { stat = fs.lstatSync(manifest); } catch { return null; }
  if (!stat.isFile() || stat.size > PET_MANIFEST_MAX) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(manifest, "utf8"));
    return raw && typeof raw === "object" && (raw.kind === "theme" || raw.kind === "live2d") ? raw : null;
  } catch { return null; }
}

const dataUrl = (item: { svg: string } | { src: string }) => ("svg" in item ? `data:image/svg+xml;base64,${Buffer.from(item.svg, "utf8").toString("base64")}` : item.src);

/** 导入 Clawd on Desk 格式的主题包。warning：有引用的文件没找到、格式版本比认识的新。 */
function importTheme(dir: string, target: string): PetPack & { warning?: string } {
  const folder = readThemeFolder(dir, { file: PET_FILE_MAX, total: PET_PACK_MAX });
  for (const [name, item] of folder.files) {
    if (item.svg) fs.writeFileSync(path.join(target, name), item.svg, "utf8");
    else copyIntoData(item.file, path.join(target, name));
  }
  writeJson(path.join(target, "pet.json"), { name: folder.name, author: folder.author, kind: "theme", theme: folder.theme });
  const notes = [folder.missing.length ? `有 ${folder.missing.length} 个动画文件没找到，用到它们的地方会换成别的动画` : "", folder.theme.schemaVersion > 1 ? "这个主题的格式比 TokenPulse 认识的新，有些动作可能显示不出来" : ""].filter(Boolean);
  return { id: path.basename(target), name: folder.name, author: folder.author, states: { idle: folder.theme.states.idle![0] }, kind: "theme", ...(notes.length ? { warning: notes.join("；") } : {}) };
}

/** 导入：校验后复制到数据目录，返回新宠物。支持 pet.json（图片 / 混合 Live2D / 自定义 Live2D）、theme.json 与裸 .model3.json 目录。 */
export function importPetPack(dir: string): PetPack & { warning?: string } {
  if (typeof dir !== "string" || !dir) throw new Error("没有选文件夹");
  const source = path.resolve(dir);
  const hasPet = fs.existsSync(path.join(source, "pet.json"));
  const theme = !hasPet && fs.existsSync(path.join(source, "theme.json"));
  const standaloneModel3 = !hasPet && !theme ? findStandaloneModel3(source) : null;
  if (!hasPet && !theme && !standaloneModel3) throw new Error("这个文件夹里没有 pet.json、theme.json 或 .model3.json");
  const folder = hasPet ? readPetFolder(source) : null;
  const standalonePlan = standaloneModel3 ? readLive2dModel(source, standaloneModel3, undefined, { defaultMode: "full" }) : null;
  if (listPetPacks().length >= PET_PACKS_MAX) throw new Error(`最多导入 ${PET_PACKS_MAX} 个自定义宠物，先删掉几个不用的`);
  const id = `pet-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  const target = path.join(petsDir(), id);
  fs.mkdirSync(target, { recursive: true });
  if (theme) {
    try { return importTheme(source, target); } catch (error) { try { removeFromData(target); } catch { /* 清不掉也报原来的错 */ } throw error; }
  }
  if (standalonePlan) {
    try {
      copyLive2dFiles(standalonePlan, target);
      writeJson(path.join(target, "pet.json"), { name: standalonePlan.suggestedName, author: "", kind: "live2d", live2d: standalonePlan.config });
      const notes = live2dImportWarnings(standalonePlan);
      return { id, name: standalonePlan.suggestedName, author: "", states: {}, kind: "live2d", live2d: standalonePlan.config, ...(notes.length ? { warning: notes.join("；") } : {}) };
    } catch (error) {
      try { removeFromData(target); } catch { /* 清不掉也报原来的错 */ }
      throw error;
    }
  }
  const f = folder!;
  const states: Partial<Record<PetState, string>> = {};
  const deskImages: Partial<Record<PetDeskImageSlot, string>> = {};
  let desk: PetDeskConfig | undefined;
  const pureLive2d = Boolean(f.live2dPlan && !f.files.idle);
  try {
    for (const [state, item] of Object.entries(f.files) as [PetState, { file: string; type: ImageType }][]) {
      const name = `${state}.${item.type === "jpeg" ? "jpg" : item.type}`;
      copyIntoData(item.file, path.join(target, name));
      states[state] = name;
    }
    if (f.deskFiles) {
      for (const [slot, item] of Object.entries(f.deskFiles) as [PetDeskImageSlot, { file: string; type: ImageType }][]) {
        const name = `desk-${slot}.${item.type === "jpeg" ? "jpg" : item.type}`;
        copyIntoData(item.file, path.join(target, name));
        deskImages[slot] = name;
      }
    }
    if (f.desk || Object.keys(deskImages).length) {
      desk = { ...(f.desk || {}), ...(Object.keys(deskImages).length ? { images: deskImages } : {}) };
    }
    if (f.live2dPlan) {
      copyLive2dFiles(f.live2dPlan, target);
    }
    writeJson(path.join(target, "pet.json"), {
      name: f.name,
      author: f.author,
      ...(pureLive2d ? { kind: "live2d" as const } : {}),
      ...(!pureLive2d || Object.keys(states).length ? { states } : {}),
      ...(desk ? { desk } : {}),
      ...(f.live2dPlan ? { live2d: f.live2dPlan.config } : {}),
    });
  } catch (error) {
    try { removeFromData(target); } catch { /* 清不掉也报原来的错 */ }
    throw error;
  }
  const notes = f.live2dPlan ? live2dImportWarnings(f.live2dPlan) : [];
  return {
    id,
    name: f.name,
    author: f.author,
    states,
    ...(pureLive2d ? { kind: "live2d" as const } : {}),
    ...(desk ? { desk } : {}),
    ...(f.live2dPlan ? { live2d: f.live2dPlan.config } : {}),
    ...(notes.length ? { warning: notes.join("；") } : {}),
  };
}

/** 已导入的自定义宠物。坏掉的（被手动改坏）跳过。 */
export function listPetPacks(): PetPack[] {
  let names: string[] = [];
  try { names = fs.readdirSync(petsDir()).filter((name) => ID.test(name)).sort(); } catch { return []; }
  const packs: PetPack[] = [];
  for (const id of names) {
    try {
      const dir = path.join(petsDir(), id);
      const stored = storedKind(dir);
      if (stored?.kind === "theme") {
        const item = readStoredTheme(dir, stored, false);
        packs.push({ id, name: item.name, author: item.author, states: { idle: item.theme.states.idle![0] }, kind: "theme" });
        continue;
      }
      if (stored?.kind === "live2d") {
        const folder = readPetFolder(dir, { stored: true });
        if (!folder.live2d) continue;
        const statesMap = Object.fromEntries(Object.entries(folder.files).map(([state, item]) => [state, path.basename(item!.file)]));
        packs.push({ id, name: folder.name, author: folder.author, states: statesMap, kind: "live2d", live2d: folder.live2d, ...(folder.desk ? { desk: folder.desk } : {}) });
        continue;
      }
      const folder = readPetFolder(dir, { stored: true });
      const deskImages = folder.deskFiles ? Object.fromEntries(Object.entries(folder.deskFiles).map(([slot, item]) => [slot, path.basename(item!.file)])) : null;
      const desk: PetDeskConfig | undefined = folder.desk || deskImages ? { ...(folder.desk || {}), ...(deskImages ? { images: deskImages } : {}) } : undefined;
      packs.push({
        id,
        name: folder.name,
        author: folder.author,
        states: Object.fromEntries(Object.entries(folder.files).map(([state, item]) => [state, path.basename(item!.file)])),
        ...(desk ? { desk } : {}),
        ...(folder.live2d ? { live2d: folder.live2d } : {}),
      });
    } catch { /* 跳过 */ }
  }
  return packs;
}

export function removePetPack(id: unknown): boolean {
  if (typeof id !== "string" || !ID.test(id)) return false;
  const target = path.join(petsDir(), id);
  if (!fs.existsSync(target)) return false;
  removeFromData(target);
  return true;
}

export type ThemePackData = { name: string; kind: "theme"; images: { idle: string }; theme: PetTheme; files: Record<string, { svg: string } | { src: string }> };
export type Live2dPackMeta = { id: string; name: string; kind: "live2d"; images: Partial<Record<PetState, string>>; live2d: Live2dConfig; desk?: PetDeskConfig };

/**
 * 桌宠窗口要的图片：data URL（窗口的内容安全策略不允许读数据目录里的文件）。
 * 主题包另外给 theme 和每个动画；Live2D 包这里只回传轻量配置与预览图，二进制 .moc3 / 贴图由 petLive2dData() 按需读取。
 */
export function petPackImages(id: unknown): { id?: string; name: string; images: Partial<Record<PetState, string>>; desk?: PetDeskConfig; live2d?: Live2dConfig } | ThemePackData | Live2dPackMeta | null {
  if (typeof id !== "string" || !ID.test(id)) return null;
  try {
    const dir = path.join(petsDir(), id);
    const stored = storedKind(dir);
    if (stored?.kind === "theme") {
      const item = readStoredTheme(dir, stored, true);
      return { name: item.name, kind: "theme", images: { idle: dataUrl(item.files[item.theme.states.idle![0]]) }, theme: item.theme, files: item.files };
    }
    const folder = readPetFolder(dir, { stored: true });
    if (stored?.kind === "live2d" && folder.live2d) {
      const images: Partial<Record<PetState, string>> = {};
      for (const [state, item] of Object.entries(folder.files) as [PetState, { file: string; type: ImageType }][]) {
        images[state] = `data:${MIME[item.type]};base64,${fs.readFileSync(item.file).toString("base64")}`;
      }
      const preview = readStoredLive2dPreview(dir, folder.live2d);
      if (!images.idle && preview) images.idle = preview;
      return { id, name: folder.name, kind: "live2d", images, live2d: folder.live2d, ...(folder.desk ? { desk: folder.desk } : {}) };
    }
    const images: Partial<Record<PetState, string>> = {};
    for (const [state, item] of Object.entries(folder.files) as [PetState, { file: string; type: ImageType }][]) images[state] = `data:${MIME[item.type]};base64,${fs.readFileSync(item.file).toString("base64")}`;
    let desk: PetDeskConfig | undefined;
    if (folder.desk || folder.deskFiles) {
      const deskImages: Partial<Record<PetDeskImageSlot, string>> = {};
      if (folder.deskFiles) {
        for (const [slot, item] of Object.entries(folder.deskFiles) as [PetDeskImageSlot, { file: string; type: ImageType }][]) {
          deskImages[slot] = `data:${MIME[item.type]};base64,${fs.readFileSync(item.file).toString("base64")}`;
        }
      }
      desk = { ...(folder.desk || {}), ...(Object.keys(deskImages).length ? { images: deskImages } : {}) };
    }
    return {
      ...(folder.live2d ? { id, live2d: folder.live2d } : {}),
      name: folder.name,
      images,
      ...(desk ? { desk } : {}),
    };
  } catch { return null; }
}

/** 按需读取已导入宠物的 Live2D 完整数据包（.moc3、贴图、物理/表情/动作 JSON）。 */
export function petLive2dData(id: unknown): Live2dBundle | null {
  if (typeof id !== "string" || !ID.test(id)) return null;
  try {
    const dir = path.join(petsDir(), id);
    const folder = readPetFolder(dir, { stored: true });
    if (!folder.live2d) return null;
    return readStoredLive2dBundle(dir, folder.live2d);
  } catch {
    return null;
  }
}

/** 按需读取已导入宠物的单个 Live2D 动作/过渡片段（用于 500+ 过渡包懒加载）。 */
export function petLive2dClip(id: unknown, relPath: unknown): { path: string; mime: string; data: Uint8Array } | null {
  if (typeof id !== "string" || !ID.test(id)) return null;
  try {
    const dir = path.join(petsDir(), id);
    const folder = readPetFolder(dir, { stored: true });
    if (!folder.live2d) return null;
    return readStoredLive2dClip(dir, folder.live2d, relPath);
  } catch {
    return null;
  }
}

/** 读取本地 Live2D Cubism Core 脚本文本（全局优先，其次为该模型包内附带副本）。 */
export function petLive2dCoreScript(id?: unknown): { code: string; source: "global" | "pack"; sha256: string } | null {
  const packDir = typeof id === "string" && ID.test(id) ? path.join(petsDir(), id) : undefined;
  return readLive2dCoreScript(packDir);
}
