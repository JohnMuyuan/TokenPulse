import { execFile } from "child_process";
import { createHash } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { accountIdOf, readOfficialAccountStore, RENEW_BEFORE_MS } from "./accounts";
import { writeAtomic } from "./cli-switch";
import { authFile, cliDir, grokUserOf, isCursorGrokAuthEntry, readCliAccounts, tokenRef } from "./credentials";
import { logRenew } from "./renew-log";
import { refreshCredential } from "./token-refresh";

/**
 * 0.3.54：Claude Code 没在运行时，替它续期 CLI 里登录着的那个账号。
 *
 * 「切到 CLI」之后，那个账号的凭据交给了 Claude Code，TokenPulse 不再自己续期（refresh token 一次一换，两边各留一份迟早互相顶掉）。
 * Claude Code 只在发请求时才续，所以它超过 8 小时没用（晚上、刚开机），TokenPulse 读到的就是过期凭据：
 * 额度查不了、提示「登录已失效」、号池跳过这个号，等 Claude Code 发一条消息又自己好了。
 *
 * 规则：
 * - 只在凭据快过期（RENEW_BEFORE_MS 内）或已过期时动手；
 * - **确认没有 Claude Code 进程**才续：没人同时拿同一个 refresh token 去换，不会互相顶掉。Claude Code 下次启动会直接读到新的；
 *   检查进程失败、或者 Claude Code 自己的续期锁（`.oauth_refresh.lock`）在，就当它在运行，不动；
 * - 续完再读一遍文件，refresh token 被别人改过（期间 Claude Code 启动续了、或者用户重新登录了）就不写；
 * - 只改 `claudeAiOauth` 里的 accessToken / refreshToken / expiresAt（官方给了才写 refreshTokenExpiresAt），其它字段原样保留；
 * - 官方明确拒绝的 refresh token 记住，不反复去试（Claude Code 自己会提示重新登录）。
 */

export type CliRenewState =
  /** CLI 没登录 / 没有 refresh token / 文件不是我们认识的样子。 */
  | "none"
  /** 还新，不用续。 */
  | "fresh"
  /** 续上了，已写回 CLI 的凭据文件。 */
  | "renewed"
  /** 过期了，但 Claude Code 在运行（或查不清楚），等它自己下次请求时续。 */
  | "waiting"
  /** 这次没续上（网络 / 官方拒绝 / 期间文件被改）。 */
  | "failed";

/** dead：官方明确拒绝了这个 refresh token，只能在 Claude Code 里重新登录。 */
export type CliRenewResult = { state: CliRenewState; accountId?: string; error?: string; dead?: boolean };

type Deps = {
  home?: string;
  refresh?: typeof refreshCredential;
  /** Claude Code 是否在运行。查不清楚时要返回 true。 */
  running?: () => Promise<boolean>;
};

export type CliRenewKind = "claude" | "grok";

const dead = new Set<string>();
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const inflight: Partial<Record<CliRenewKind, Promise<CliRenewResult>>> = {};
const cliSwitchDepth: Record<CliRenewKind, number> = { claude: 0, grok: 0 };

/** 供 cli-switch.ts 协调：切换对应 CLI 账号前先等正在进行的 CLI 续期结束，且切换期间不再发起新的 CLI 续期，避免消耗单次 refresh token。 */
export function setCliSwitching(kind: CliRenewKind, active: boolean) {
  cliSwitchDepth[kind] = Math.max(0, cliSwitchDepth[kind] + (active ? 1 : -1));
}
export function setClaudeCliSwitching(active: boolean) {
  setCliSwitching("claude", active);
}
export async function waitCliRenewIdle(kind?: CliRenewKind) {
  const pending = kind ? [inflight[kind]] : [inflight.claude, inflight.grok];
  await Promise.all(pending.filter(Boolean).map((task) => task!.catch(() => undefined)));
}

/** 续期 Claude Code 本机 CLI 登录（Claude Code 没在运行时才动手）。 */
export function renewCliCredential(now = Date.now(), deps: Deps = {}): Promise<CliRenewResult> {
  if (cliSwitchDepth.claude > 0) return Promise.resolve({ state: "waiting" });
  if (!inflight.claude) inflight.claude = runClaude(now, deps).finally(() => { delete inflight.claude; });
  return inflight.claude;
}

/**
 * 续期 Grok CLI 本机登录（~/.grok/auth.json）：Grok CLI 的会话令牌约 7 天不用就会失效，
 * 再次启动时被官方拒收（invalid_grant）会导致 Grok CLI 清空 auth.json。
 * 规则与 Claude 相同：仅在没有 grok 进程运行、凭据临近过期或已过期、且未与 TokenPulse 托管库共用同一 refresh token 时动手。
 */
export function renewGrokCliCredential(now = Date.now(), deps: Deps = {}): Promise<CliRenewResult> {
  if (cliSwitchDepth.grok > 0) return Promise.resolve({ state: "waiting" });
  if (!inflight.grok) inflight.grok = runGrok(now, deps).finally(() => { delete inflight.grok; });
  return inflight.grok;
}

async function runClaude(now: number, deps: Deps): Promise<CliRenewResult> {
  if (cliSwitchDepth.claude > 0) return { state: "waiting" };
  const home = deps.home ?? os.homedir();
  const file = authFile("claude", home);
  const before = readText(file);
  const oauth = parse(before)?.claudeAiOauth;
  const refreshToken = typeof oauth?.refreshToken === "string" ? oauth.refreshToken : "";
  if (!oauth || !refreshToken || typeof oauth.accessToken !== "string") return { state: "none" };
  const live = readCliAccounts("claude", home)[0];
  const accountId = live ? accountIdOf("claude", live.ref) : undefined;
  if (typeof oauth.expiresAt !== "number" || oauth.expiresAt - now > RENEW_BEFORE_MS) return { state: "fresh", accountId };
  if (dead.has(hash(refreshToken))) return { state: "failed", accountId, error: "refresh token 已被官方拒绝", dead: true };
  if (fs.existsSync(path.join(cliDir("claude", home), ".oauth_refresh.lock"))) return { state: "waiting", accountId };
  if (await (deps.running ?? claudeCodeRunning)()) return { state: "waiting", accountId };
  // 查进程可能花几百毫秒：再确认一次没开始切号、没被 CLI 加锁、凭据文件没变，避免浪费单次 refresh token
  if (cliSwitchDepth.claude > 0 || fs.existsSync(path.join(cliDir("claude", home), ".oauth_refresh.lock")) || readText(file) !== before) {
    return { state: "waiting", accountId };
  }

  const result = await (deps.refresh ?? refreshCredential)("claude", { token: oauth.accessToken, expiresAt: oauth.expiresAt, refreshToken }, now);
  const log = (ok: boolean, extra: Record<string, unknown> = {}) => logRenew({ at: now, kind: "claude", accountId: accountId ?? "claude:?", source: "cli", ok, ...extra });
  if (!result.ok) {
    if (result.permanent) dead.add(hash(refreshToken));
    log(false, { status: result.status, code: result.code, error: result.error, permanent: result.permanent });
    return { state: "failed", accountId, error: result.error, dead: result.permanent };
  }
  // 走网络这段时间文件变了：Claude Code 启动后自己续过，或者用户重新登录了。以文件为准，不覆盖。
  const latest = readText(file);
  const current = parse(latest);
  if (latest !== before || current?.claudeAiOauth?.refreshToken !== refreshToken) {
    log(true, { note: "续期期间 CLI 凭据被改过，没有写回" });
    return { state: "failed", accountId, error: "续期期间 CLI 凭据被改过" };
  }
  const expiresIn = Number(result.raw?.refresh_token_expires_in);
  current.claudeAiOauth = {
    ...current.claudeAiOauth,
    accessToken: result.credential.token,
    refreshToken: result.credential.refreshToken,
    expiresAt: result.credential.expiresAt,
    ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { refreshTokenExpiresAt: now + expiresIn * 1000 } : {}),
  };
  try {
    writeAtomic(file, before.includes("\n") ? JSON.stringify(current, null, 2) : JSON.stringify(current));
  } catch (error) {
    // 新 refresh token 没写进去，旧的已经作废：只能让用户在 Claude Code 里重新登录。如实记下来。
    const message = error instanceof Error ? error.message : String(error);
    log(true, { note: "续上了但写回 CLI 凭据文件失败", error: message });
    return { state: "failed", accountId, error: "写回 CLI 凭据文件失败：" + message };
  }
  log(true);
  return { state: "renewed", accountId };
}

async function runGrok(now: number, deps: Deps): Promise<CliRenewResult> {
  if (cliSwitchDepth.grok > 0) return { state: "waiting" };
  const home = deps.home ?? os.homedir();
  const file = authFile("grok", home);
  const before = readText(file);
  const parsed = parse(before);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { state: "none" };
  const hit = Object.entries<any>(parsed).find(
    ([scopeKey, row]) =>
      !isCursorGrokAuthEntry(scopeKey, row) &&
      row &&
      typeof row === "object" &&
      typeof row.key === "string" &&
      row.key &&
      typeof row.refresh_token === "string" &&
      row.refresh_token &&
      typeof row.oidc_issuer === "string" &&
      row.oidc_issuer &&
      typeof row.oidc_client_id === "string" &&
      row.oidc_client_id,
  );
  if (!hit) return { state: "none" };
  const [rowKey, row] = hit;
  const refreshToken = String(row.refresh_token);
  const ref = grokUserOf(row.key, row.user_id) || tokenRef(refreshToken || row.key);
  const accountId = accountIdOf("grok", ref);
  const expiresAt = Date.parse(typeof row.expires_at === "string" ? row.expires_at : "");
  if (!Number.isFinite(expiresAt) || expiresAt - now > RENEW_BEFORE_MS) return { state: "fresh", accountId };
  if (dead.has(hash(refreshToken))) return { state: "failed", accountId, error: "refresh token 已被官方拒绝", dead: true };
  // 防止与 TokenPulse 托管账号库双主竞争消费同一个 refresh token
  try {
    if (readOfficialAccountStore().accounts.some((item) => item.kind === "grok" && !item.hidden && item.credential?.refreshToken === refreshToken)) {
      return { state: "waiting", accountId };
    }
  } catch { /* 读不到账号库不影响继续检查进程 */ }
  // 注意：Grok CLI 的 auth.json.lock / auth.json.commit.lock 是常驻 flock 文件，空闲时也不会删除，因此不能以文件存在判忙，只看进程。
  if (await (deps.running ?? grokCliRunning)()) return { state: "waiting", accountId };
  if (cliSwitchDepth.grok > 0 || readText(file) !== before) return { state: "waiting", accountId };

  const result = await (deps.refresh ?? refreshCredential)(
    "grok",
    { token: row.key, expiresAt, refreshToken, issuer: row.oidc_issuer, clientId: row.oidc_client_id },
    now,
  );
  const log = (ok: boolean, extra: Record<string, unknown> = {}) =>
    logRenew({ at: now, kind: "grok", accountId, source: "cli", ok, ...extra });
  if (!result.ok) {
    if (result.permanent) dead.add(hash(refreshToken));
    log(false, { status: result.status, code: result.code, error: result.error, permanent: result.permanent });
    return { state: "failed", accountId, error: result.error, dead: result.permanent };
  }
  // 走网络这段时间文件变了：Grok CLI 启动后自己续过，或者用户重新登录了。以文件为准，不覆盖。
  const latest = readText(file);
  const current = parse(latest);
  if (latest !== before || current?.[rowKey]?.refresh_token !== refreshToken) {
    log(true, { note: "续期期间 CLI 凭据被改过，没有写回" });
    return { state: "failed", accountId, error: "续期期间 CLI 凭据被改过" };
  }
  current[rowKey] = {
    ...current[rowKey],
    key: result.credential.token,
    refresh_token: result.credential.refreshToken ?? refreshToken,
    ...(result.credential.expiresAt != null ? { expires_at: new Date(result.credential.expiresAt).toISOString() } : {}),
  };
  try {
    writeAtomic(file, before.includes("\n") ? JSON.stringify(current, null, 2) : JSON.stringify(current));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(true, { note: "续上了但写回 CLI 凭据文件失败", error: message });
    return { state: "failed", accountId, error: "写回 CLI 凭据文件失败：" + message };
  }
  log(true);
  return { state: "renewed", accountId };
}

function readText(file: string) {
  try { return fs.readFileSync(file, "utf8"); } catch { return ""; }
}
function parse(text: string): any {
  try { return JSON.parse(text.replace(/^\uFEFF/, "")); } catch { return undefined; }
}

/**
 * 有没有 Claude Code 在跑：原生版是 claude.exe（Claude 桌面版的主程序也叫 claude.exe，按安装位置排除），
 * npm 装的是 node 跑 @anthropic-ai/claude-code。桌面版自带的 Claude Code 也算在运行（宁可不续）。
 * 命令行只在内存里匹配，不记录。
 */
export async function claudeCodeRunning(): Promise<boolean> {
  try {
    if (process.platform === "win32") {
      const script = "Get-CimInstance Win32_Process -Filter \"Name='claude.exe' or Name='node.exe' or Name='bun.exe'\" | ForEach-Object { [string]$_.Name + [char]9 + [string]$_.ExecutablePath + [char]9 + [string]$_.CommandLine }";
      const out = await execText("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
      return out.split(/\r?\n/).some((line) => {
        const [name = "", exe = "", ...rest] = line.split("\t");
        return isClaudeCodeProcess(name, exe, rest.join("\t"));
      });
    }
    const out = await execText("ps", ["-axo", "args="]);
    return out.split("\n").some((line) => {
      if (/Claude\.app\/Contents\/MacOS\/Claude(\s|$)/.test(line)) return false;
      return /(^|\/)claude(\s|$)/.test(line.trim()) || /claude-code|@anthropic-ai\/claude/.test(line);
    });
  } catch {
    return true;
  }
}

/** Windows 上的一个进程是不是 Claude Code。路径为空（查不到，比如管理员权限的进程）的 claude.exe 也算。 */
export function isClaudeCodeProcess(name: string, exe: string, cmd: string) {
  if (/^claude\.exe$/i.test(name)) return !/\\WindowsApps\\Claude_|\\AnthropicClaude\\/i.test(exe);
  return /claude-code|@anthropic-ai[\\/]claude/i.test(cmd);
}

/** 有没有 Grok CLI（含 ACP agent / gork / ~/.grok/bin/agent）在跑。查不清楚时返回 true（宁可不续）。 */
export async function grokCliRunning(): Promise<boolean> {
  try {
    if (process.platform === "win32") {
      const script = "Get-CimInstance Win32_Process -Filter \"Name='grok.exe' or Name='gork.exe' or Name='agent.exe' or Name='node.exe' or Name='bun.exe'\" | ForEach-Object { [string]$_.Name + [char]9 + [string]$_.ExecutablePath + [char]9 + [string]$_.CommandLine }";
      const out = await execText("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
      return out.split(/\r?\n/).some((line) => {
        const [name = "", exe = "", ...rest] = line.split("\t");
        return isGrokCliProcess(name, exe, rest.join("\t"));
      });
    }
    const out = await execText("ps", ["-axo", "args="]);
    return out.split("\n").some((line) => {
      const trimmed = line.trim();
      return /(^|\/)(grok|gork)(\s|$)/.test(trimmed) || /\.grok\/bin\/agent(\s|$)/.test(trimmed) || /@xai-official\/grok/.test(trimmed);
    });
  } catch {
    return true;
  }
}

/** Windows 上的一个进程是不是 Grok CLI。路径为空（查不到权限）的 grok.exe / gork.exe / agent.exe 保守按在运行处理。 */
export function isGrokCliProcess(name: string, exe: string, cmd: string) {
  if (/^(grok|gork)\.exe$/i.test(name)) return true;
  if (/^agent\.exe$/i.test(name)) return !exe || /[\\/]\.grok[\\/]/i.test(exe);
  return /@xai-official[\\/]grok|[\\/]\.grok[\\/]bin[\\/](grok|gork|agent)/i.test(cmd);
}

function execText(cmd: string, args: string[]) {
  return new Promise<string>((resolve, reject) =>
    execFile(cmd, args, { windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout)))),
  );
}
