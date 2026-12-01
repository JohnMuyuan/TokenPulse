/**
 * 版本号比较与 GitHub Releases 跨版本更新日志合并（纯逻辑模块，供主进程 updater.ts 与单元测试共用）。
 */

export type RawGithubRelease = {
  tag_name?: unknown;
  name?: unknown;
  body?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  published_at?: unknown;
  created_at?: unknown;
  html_url?: unknown;
};

export type ReleaseNoteEntry = {
  version: string;
  title: string;
  publishedAt: string;
  body: string;
  url: string;
};

export type MergedReleaseNotesResult = {
  latestVersion: string;
  releaseUrl: string;
  entries: ReleaseNoteEntry[];
  truncated: boolean;
};

export type ReleasePageFetcher = (page: number, perPage: number) => Promise<RawGithubRelease[]>;

export const RELEASES_OWNER = "JohnMuyuan";
export const RELEASES_REPO = "TokenPulse";
export const RELEASES_LATEST_URL = `https://github.com/${RELEASES_OWNER}/${RELEASES_REPO}/releases/latest`;
export const RELEASES_TAG_BASE = `https://github.com/${RELEASES_OWNER}/${RELEASES_REPO}/releases/tag/`;
export const RELEASES_API_URL = `https://api.github.com/repos/${RELEASES_OWNER}/${RELEASES_REPO}/releases`;

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const MAX_BODY_CHARS = 12_000;

export function normalizeVersion(raw: string): string {
  return String(raw || "").trim().replace(/^v/i, "");
}

export function isValidSemver(raw: string): boolean {
  return SEMVER_RE.test(String(raw || "").trim());
}

function parseSemver(raw: string): { nums: number[]; pre: string[] } | null {
  const m = String(raw || "").trim().match(SEMVER_RE);
  if (!m) return null;
  const nums = [Number(m[1]), Number(m[2]), Number(m[3]), m[4] != null ? Number(m[4]) : 0];
  const pre = m[5] ? m[5].split(".") : [];
  return { nums, pre };
}

/** 标准 Semver 比较：a > b 返回 1，a < b 返回 -1，相等返回 0。正式版高于同号预发布版。 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return normalizeVersion(a).localeCompare(normalizeVersion(b));
  if (!pa) return -1;
  if (!pb) return 1;
  for (let i = 0; i < 4; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia) ? Number(ia) : NaN;
    const nb = /^\d+$/.test(ib) ? Number(ib) : NaN;
    if (!Number.isNaN(na) && !Number.isNaN(nb)) {
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (!Number.isNaN(na)) {
      return -1;
    } else if (!Number.isNaN(nb)) {
      return 1;
    } else if (ia !== ib) {
      return ia > ib ? 1 : -1;
    }
  }
  return 0;
}

/** 清理单版 Release Markdown 正文：去掉与版本卡片标题重复的顶行 `# TokenPulse v0.x.y`，并限制异常超长正文。 */
export function cleanReleaseBody(raw: string, version: string): string {
  const normalized = String(raw || "").replace(/\r\n?/g, "\n").trim();
  if (!normalized) return "";
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lines = normalized.split("\n");
  const dupHeading = new RegExp(`^#{1,2}\\s*(?:TokenPulse\\s+)?v?${escaped}\\s*$`, "i");
  let start = 0;
  while (start < lines.length && (!lines[start].trim() || dupHeading.test(lines[start].trim()))) {
    start += 1;
  }
  const body = lines.slice(start).join("\n").trim();
  if (body.length <= MAX_BODY_CHARS) return body;
  return body.slice(0, MAX_BODY_CHARS).trimEnd() + "\n…";
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/\s*(?:p|div|li|h[1-6]|tr)\s*>/gi, "\n")
    .replace(/<\s*li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 从 GitHub Releases 原始列表里筛选出 (currentVersion, targetVersion] 之间的所有正式版并按版本号倒序排列。 */
export function selectIntermediateReleases(
  releases: RawGithubRelease[],
  currentVersion: string,
  targetVersion?: string,
): ReleaseNoteEntry[] {
  const seen = new Set<string>();
  const out: ReleaseNoteEntry[] = [];
  for (const item of releases) {
    if (!item || typeof item !== "object") continue;
    if (item.draft === true || item.prerelease === true) continue;
    const rawTag = typeof item.tag_name === "string" ? item.tag_name.trim() : "";
    const version = normalizeVersion(rawTag);
    if (!isValidSemver(version) || seen.has(version)) continue;
    // 忽略带预发布后缀的 tag（如 v0.5.0-beta.1）
    if (parseSemver(version)?.pre.length) continue;
    if (compareSemver(version, currentVersion) <= 0) continue;
    if (targetVersion && compareSemver(version, targetVersion) > 0) continue;
    seen.add(version);
    const rawName = typeof item.name === "string" ? item.name.trim() : "";
    const publishedAt =
      typeof item.published_at === "string" && item.published_at.trim()
        ? item.published_at.trim()
        : typeof item.created_at === "string"
          ? item.created_at.trim()
          : "";
    const rawUrl = typeof item.html_url === "string" && /^https:\/\/github\.com\//i.test(item.html_url)
      ? item.html_url.trim()
      : `${RELEASES_TAG_BASE}v${version}`;
    const rawBody = typeof item.body === "string" ? item.body : "";
    out.push({
      version,
      title: rawName || `TokenPulse v${version}`,
      publishedAt,
      body: cleanReleaseBody(rawBody, version),
      url: rawUrl,
    });
  }
  out.sort((a, b) => compareSemver(b.version, a.version));
  return out;
}

/** 把 electron-updater 自带的 releaseNotes 转成结构化回退条目（GitHub Releases API 不可用或限流时兜底）。 */
export function fallbackReleaseNotes(rawNotes: unknown, version: string, releaseUrl?: string): ReleaseNoteEntry[] {
  const cleanVer = normalizeVersion(version);
  if (!cleanVer) return [];
  const url = releaseUrl || `${RELEASES_TAG_BASE}v${cleanVer}`;
  if (typeof rawNotes === "string" && rawNotes.trim()) {
    const body = cleanReleaseBody(stripHtmlTags(rawNotes), cleanVer);
    if (body) return [{ version: cleanVer, title: `TokenPulse v${cleanVer}`, publishedAt: "", body, url }];
  }
  if (Array.isArray(rawNotes)) {
    const entries: ReleaseNoteEntry[] = [];
    for (const item of rawNotes) {
      if (!item || typeof item !== "object") continue;
      const v = normalizeVersion(String((item as { version?: unknown }).version || cleanVer)) || cleanVer;
      const note = typeof (item as { note?: unknown }).note === "string" ? (item as { note: string }).note : "";
      const body = cleanReleaseBody(stripHtmlTags(note), v);
      if (body) {
        entries.push({ version: v, title: `TokenPulse v${v}`, publishedAt: "", body, url: `${RELEASES_TAG_BASE}v${v}` });
      }
    }
    if (entries.length) {
      entries.sort((a, b) => compareSemver(b.version, a.version));
      return entries;
    }
  }
  return [];
}

/**
 * 分页拉取 GitHub Releases 并合并 (currentVersion, targetVersion] 之间的全部正式版更新日志。
 * - 自动在遇到 <= currentVersion 的版本后提前停止分页；
 * - 最多拉取 maxPages 页（默认 3 页 × 30 条 = 90 个版本），超出时标记 truncated: true。
 */
export async function fetchMergedReleaseNotes(options: {
  currentVersion: string;
  targetVersion?: string;
  fetchPage: ReleasePageFetcher;
  perPage?: number;
  maxPages?: number;
}): Promise<MergedReleaseNotesResult> {
  const perPage = Math.max(1, Math.min(100, options.perPage ?? 30));
  const maxPages = Math.max(1, Math.min(5, options.maxPages ?? 3));
  const collected: RawGithubRelease[] = [];
  let reachedCurrent = false;
  let truncated = false;

  for (let page = 1; page <= maxPages; page++) {
    const items = await options.fetchPage(page, perPage);
    if (!Array.isArray(items) || items.length === 0) break;
    collected.push(...items);

    let sawOlderOrEqual = false;
    for (const item of items) {
      if (!item || item.draft === true || item.prerelease === true) continue;
      const v = normalizeVersion(typeof item.tag_name === "string" ? item.tag_name : "");
      if (!isValidSemver(v) || parseSemver(v)?.pre.length) continue;
      if (compareSemver(v, options.currentVersion) <= 0) {
        sawOlderOrEqual = true;
        break;
      }
    }
    if (sawOlderOrEqual) {
      reachedCurrent = true;
      break;
    }
    if (items.length < perPage) {
      reachedCurrent = true;
      break;
    }
    if (page === maxPages) {
      truncated = !reachedCurrent;
    }
  }

  const entries = selectIntermediateReleases(collected, options.currentVersion, options.targetVersion);
  const latestVersion = options.targetVersion ? normalizeVersion(options.targetVersion) : (entries[0]?.version || "");
  const releaseUrl = latestVersion ? `${RELEASES_TAG_BASE}v${latestVersion}` : RELEASES_LATEST_URL;
  return { latestVersion, releaseUrl, entries, truncated };
}
