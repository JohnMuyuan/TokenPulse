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

export type Live2dConfig = {
  /** 相对于存储包内 live2d/ 目录的 POSIX 路径（例如 "character.model3.json"）。 */
  model: string;
  /** full：全状态由 Live2D 驱动；desk：仅键鼠互动桌面时启用 Live2D，其余状态沿用 pet.json 图片动画。 */
  mode: Live2dMode;
  /** auto：检测到 BongoCat 风格按键参数且未自定义 desk 布局时自动隐藏内置键鼠；true/false 强制覆盖。 */
  hideDesk?: Live2dHideDesk;
  scale?: number;
  offsetX?: number;
  offsetY?: number;
  eyeBlink?: boolean;
  breath?: boolean;
  physics?: boolean;
  paramMap?: Record<string, string | string[]>;
  expressions?: Record<string, string>;
  motions?: Record<string, string>;
  /** 可选：需要渲染在 TokenPulse 内置键鼠前方（前景通道）的 Part / Drawable ID（支持末尾 * 前缀通配）。 */
  frontParts?: string[];
  /** 可选：包根目录下的预览图文件名（如 "live2d-preview.png"），供设置页轻量展示。 */
  preview?: string;
  /** 模型包目录内是否附带了经过标记校验的 live2dcubismcore.min.js。 */
  hasLocalCore?: boolean;
};

export type Live2dCoreStatus = {
  installed: boolean;
  name?: string;
  size?: number;
  sha256?: string;
  at?: number;
};

export type Live2dBundle = {
  modelPath: string;
  modelJson: Record<string, unknown>;
  moc3: Uint8Array;
  textures: Array<{ path: string; mime: string; data: Uint8Array }>;
  physics?: Record<string, unknown>;
  pose?: Record<string, unknown>;
  displayInfo?: Record<string, unknown>;
  expressions: Record<string, Record<string, unknown>>;
  motions: Record<string, Record<string, unknown>>;
  config: Live2dConfig;
  hasLocalCore: boolean;
  hasGlobalCore: boolean;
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
export const LIVE2D_FILE_MAX = 20 * 1024 * 1024;
export const LIVE2D_PACK_MAX = 60 * 1024 * 1024;
export const LIVE2D_FILES_MAX = 120;

const IMAGE_MIME: Record<Live2dImageType, string> = {
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  jpeg: "image/jpeg",
};
const PREVIEW_NAMES = ["preview", "icon", "thumb", "thumbnail"];
const PREVIEW_EXTS = [".png", ".webp", ".jpg", ".jpeg", ".gif"];
const MOC3_MAGIC = Buffer.from("MOC3", "ascii");
const SAFE_PARAM_ID = /^[A-Za-z0-9_.:/\- ]{1,80}$/;
const SAFE_PART_PATTERN = /^[A-Za-z0-9_.:/\- ]{1,80}\*?$/;
const SAFE_SLOT_KEY = /^[A-Za-z0-9_-]{1,40}$/;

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
  if (obj.scale != null) {
    const n = Number(obj.scale);
    if (Number.isFinite(n)) out.scale = clampNum(n, 0.25, 4, 2);
  }
  if (obj.offsetX != null) {
    const n = Number(obj.offsetX);
    if (Number.isFinite(n)) out.offsetX = clampNum(n, -200, 200, 1);
  }
  if (obj.offsetY != null) {
    const n = Number(obj.offsetY);
    if (Number.isFinite(n)) out.offsetY = clampNum(n, -200, 200, 1);
  }
  if (typeof obj.eyeBlink === "boolean") out.eyeBlink = obj.eyeBlink;
  if (typeof obj.breath === "boolean") out.breath = obj.breath;
  if (typeof obj.physics === "boolean") out.physics = obj.physics;
  if (obj.paramMap != null) {
    if (typeof obj.paramMap !== "object" || Array.isArray(obj.paramMap)) throw new Error("live2d.paramMap 必须是对象");
    const pm: Record<string, string | string[]> = {};
    let count = 0;
    for (const [k, v] of Object.entries(obj.paramMap as Record<string, unknown>)) {
      if (!SAFE_SLOT_KEY.test(k) || count >= 40) continue;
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
      if (!SAFE_SLOT_KEY.test(k) || count >= 30) continue;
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
  if (obj.frontParts != null) {
    if (!Array.isArray(obj.frontParts)) throw new Error("live2d.frontParts 必须是字符串数组");
    const parts = obj.frontParts
      .filter((x): x is string => typeof x === "string" && SAFE_PART_PATTERN.test(x.trim()))
      .map((x) => x.trim())
      .slice(0, 32);
    if (parts.length) out.frontParts = parts;
  }
  if (typeof obj.preview === "string" && obj.preview && !/[\\/]/.test(obj.preview) && obj.preview.length <= 100) {
    out.preview = obj.preview;
  }
  if (obj.hasLocalCore === true) out.hasLocalCore = true;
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
  }
  return undefined;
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

  const trackFile = (rel: string, full: string, size: number, label: string) => {
    if (size > LIVE2D_FILE_MAX) throw new Error(`「${label}」超过 20 MB：${rel}`);
    if (files.has(rel)) return;
    if (files.size >= LIVE2D_FILES_MAX) throw new Error(`Live2D 模型文件超过 ${LIVE2D_FILES_MAX} 个上限`);
    totalBytes += size;
    if (totalBytes > LIVE2D_PACK_MAX) throw new Error("整套 Live2D 模型超过 60 MB 上限");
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

  const rawObj = rawCfg && typeof rawCfg === "object" && !Array.isArray(rawCfg) ? (rawCfg as Record<string, unknown>) : undefined;
  const preview = findAutoPreview(rootDir, modelDirRel, rawObj?.preview);
  if (preview) {
    const st = fs.lstatSync(preview.file);
    totalBytes += st.size;
    if (totalBytes > LIVE2D_PACK_MAX) throw new Error("整套 Live2D 模型超过 60 MB 上限");
  }
  const localCoreFile = findBundledCore(rootDir, modelDirRel);

  const config = normalizeLive2dConfig(rawObj, modelRel, opts?.defaultMode ?? "full");
  if (preview) config.preview = `live2d-preview.${preview.type === "jpeg" ? "jpg" : preview.type}`;
  else delete config.preview;
  if (localCoreFile) config.hasLocalCore = true;
  else delete config.hasLocalCore;

  const modelStem = path.posix.basename(modelRel).replace(/\.model3\.json$/i, "").trim();
  const folderStem = path.basename(path.resolve(rootDir)).trim();
  const rawName = (modelStem && !/^model$/i.test(modelStem) ? modelStem : folderStem || modelStem || "Live2D").slice(0, 40);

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
  if (!isMoc3Head(readHead(mocInfo.full, 8))) throw new Error("Moc 文件已损坏");
  if (!Array.isArray(fr.Textures) || fr.Textures.length === 0) throw new Error("缺少贴图");
  const firstTexRel = joinRel(modelDirRel, fr.Textures[0], "Textures[0]");
  resolveSafeFile(root, firstTexRel, "Textures[0]");
  const localCore = path.join(packDir, LIVE2D_CORE_FILE);
  try {
    config.hasLocalCore = fs.lstatSync(localCore).isFile();
  } catch {
    delete config.hasLocalCore;
  }
  return config;
}

/** 读取已存储 Live2D 模型的完整数据包（仅在桌宠窗口实际挂载该模型时调用）。 */
export function readStoredLive2dBundle(packDir: string, config: Live2dConfig): Live2dBundle {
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

  let hasLocalCore = false;
  try {
    validateLive2dCoreFile(path.join(packDir, LIVE2D_CORE_FILE));
    hasLocalCore = true;
  } catch { /* absent */ }

  return {
    modelPath: modelRel,
    modelJson,
    moc3: new Uint8Array(mocBuf.buffer, mocBuf.byteOffset, mocBuf.byteLength),
    textures,
    ...(physics ? { physics } : {}),
    ...(pose ? { pose } : {}),
    ...(displayInfo ? { displayInfo } : {}),
    expressions,
    motions,
    config: { ...config, ...(hasLocalCore ? { hasLocalCore: true } : {}) },
    hasLocalCore,
    hasGlobalCore: live2dCoreStatus().installed,
  };
}
