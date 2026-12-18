import { randomBytes } from "crypto";
import { execFile, execFileSync, spawn, spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { antigravityDir, antigravityHub, clearAntigravityHubCache, fetchAntigravityLocalSession } from "./antigravity";
import {
  agyAccountIdOf,
  agyRefFromIdentity,
  listAgyAccountStatus,
  normalizeAgyEmail,
  readAgyAccountStore,
  recordAgyLocalLogin,
  refreshAgyCredential,
  rememberAgyAccount,
  renewAgyCredentials,
  writeAgyAccountStore,
  type AgyCredential,
  type AgyOAuthStatus,
  type StoredAgyAccount,
} from "./antigravity-accounts";
import { errorText, log } from "./app-log";
import { writeAtomic } from "./cli-switch";
import { isExpired } from "./credentials";
import { dataDir } from "./paths";
import { getRawFs } from "./raw-fs";

/**
 * 一键切换本机 Antigravity（桌面端 2.x 与 agy CLI）的登录账号。
 *
 * 机制（对着 Antigravity 2.35.0 及 2.42.0 实机核过）：
 * 1. 凭据存储在系统凭据管理器（Windows Credential Manager / macOS Keychain / Linux Secret Service）：
 *    - 传统槽：服务名 `gemini`、账号名 `antigravity`（Windows TargetName = `gemini:antigravity`）；
 *    - 2.42+ Unified 槽：服务名 `gemini`、账号名 `antigravity-unified`（Windows TargetName = `gemini:antigravity-unified`，
 *      JSON 含 `"unified": true`），并由 `~/.gemini/antigravity-unified-session` 空标记文件决定 `slottedTokenStorage` 激活哪个槽；
 * 2. 桌面端界面状态在 `%APPDATA%/Antigravity/app_storage.json` 记有 `agy.onboarding.lastLoginUsername`；
 * 3. 切换流程：核对目标账号凭据并按 legacy/unified 自动续期 → 抢救换下账号当前活跃槽凭据（保留 unified 标记）→
 *    如桌面端正在运行则优雅关闭并等待退出与锁释放 → 备份双凭据槽、unified 标记与 `app_storage.json`（保留最近 10 份，0o600）→
 *    写入目标槽、清理对侧旧槽并同步标记文件 → 读回双槽与标记严格核验 → 更新 `app_storage.json` 与时间线 →
 *    原运行中则自动重启 Antigravity。任何一步失败均完整回滚双槽、标记与配置文件。
 *
 * 安全约束：所有凭据只通过子进程 stdin 管道传输，绝不经命令行参数暴露，也绝不写入日志或返回给渲染进程。
 */

export const AGY_KEYRING_SERVICE = "gemini";
export const AGY_KEYRING_ACCOUNT = "antigravity";
export const AGY_WIN_TARGET = `${AGY_KEYRING_SERVICE}:${AGY_KEYRING_ACCOUNT}`;
export const AGY_UNIFIED_KEYRING_ACCOUNT = "antigravity-unified";
export const AGY_UNIFIED_WIN_TARGET = `${AGY_KEYRING_SERVICE}:${AGY_UNIFIED_KEYRING_ACCOUNT}`;

export type AgyKeyringAccount = typeof AGY_KEYRING_ACCOUNT | typeof AGY_UNIFIED_KEYRING_ACCOUNT;

export type AgyKeyringPayload = {
  token: {
    access_token: string;
    token_type: string;
    refresh_token: string;
    expiry: string;
    expires_in?: number;
  };
  auth_method: string;
  unified?: boolean;
  id_token_email: string;
  writer_id: string;
};

export type AgyRunningProcess = {
  pid: number;
  name: string;
  executablePath: string;
  isDesktop: boolean;
};

export type AgySwitchResult = {
  ok: true;
  message: string;
  accountId: string;
  email: string;
  restarted: boolean;
  alreadyActive?: boolean;
  status: AgyOAuthStatus;
};

export type AgySwitchDeps = {
  now?: () => number;
  platform?: NodeJS.Platform;
  home?: string;
  geminiDir?: string;
  appDataDir?: string;
  localAppDataDir?: string;
  readKeyring?: () => string | null | Promise<string | null>;
  writeKeyring?: (rawUtf8: string) => void | Promise<void>;
  deleteKeyring?: () => void | Promise<void>;
  readUnifiedKeyring?: () => string | null | Promise<string | null>;
  writeUnifiedKeyring?: (rawUtf8: string) => void | Promise<void>;
  deleteUnifiedKeyring?: () => void | Promise<void>;
  listProcesses?: () => AgyRunningProcess[] | Promise<AgyRunningProcess[]>;
  stopProcesses?: (procs: AgyRunningProcess[]) => Promise<void>;
  findDesktopExe?: (procs: AgyRunningProcess[]) => string | null;
  launchDesktop?: (exePath: string) => void;
  fetchLocalEmail?: () => Promise<string>;
  renewAll?: (now: number) => Promise<number>;
  refreshOne?: (cred: AgyCredential, now: number) => ReturnType<typeof refreshAgyCredential>;
  listStatus?: (now: number, localEmail?: string) => Promise<AgyOAuthStatus>;
  sleep?: (ms: number) => Promise<void>;
};

const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isMockKeyringMode(): string {
  return (process.env.TOKENPULSE_AGY_KEYRING_FILE || "").trim();
}

function readMockKeyring(file: string): string | null {
  try {
    if (!fs.existsSync(file)) return null;
    const text = fs.readFileSync(file, "utf8");
    return text.trim() ? text : null;
  } catch {
    return null;
  }
}

function writeMockKeyring(file: string, rawUtf8: string): void {
  writeAtomic(file, rawUtf8);
}

function deleteMockKeyring(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch { /* ignore */ }
}

/* ---------------- 系统凭据管理器读写 ---------------- */

const WIN_CRED_CSHARP = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class TpWinCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredRead(string target, uint type, uint flags, out IntPtr credPtr);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredWrite(ref CREDENTIAL userCredential, uint flags);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredDelete(string target, uint type, uint flags);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern void CredFree(IntPtr buffer);
  public static string ReadUtf8(string target) {
    IntPtr ptr;
    if (!CredRead(target, 1, 0, out ptr)) {
      int err = Marshal.GetLastWin32Error();
      if (err == 1168) return null;
      throw new Exception("CredRead failed (Win32 " + err + ")");
    }
    try {
      var c = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
      byte[] blob = new byte[c.CredentialBlobSize];
      if (c.CredentialBlobSize > 0) Marshal.Copy(c.CredentialBlob, blob, 0, (int)c.CredentialBlobSize);
      return Encoding.UTF8.GetString(blob);
    } finally {
      CredFree(ptr);
    }
  }
  public static void WriteUtf8(string target, string userName, string payload) {
    byte[] blob = Encoding.UTF8.GetBytes(payload);
    if (blob.Length > 2560) throw new Exception("Credential blob exceeds Windows 2560-byte limit (" + blob.Length + ")");
    IntPtr blobPtr = Marshal.AllocHGlobal(blob.Length);
    try {
      Marshal.Copy(blob, 0, blobPtr, blob.Length);
      var c = new CREDENTIAL {
        Flags = 0,
        Type = 1,
        TargetName = target,
        Comment = null,
        CredentialBlobSize = (uint)blob.Length,
        CredentialBlob = blobPtr,
        Persist = 2,
        AttributeCount = 0,
        Attributes = IntPtr.Zero,
        TargetAlias = null,
        UserName = userName
      };
      if (!CredWrite(ref c, 0)) throw new Exception("CredWrite failed (Win32 " + Marshal.GetLastWin32Error() + ")");
    } finally {
      Marshal.FreeHGlobal(blobPtr);
    }
  }
  public static void DeleteTarget(string target) {
    if (!CredDelete(target, 1, 0)) {
      int err = Marshal.GetLastWin32Error();
      if (err != 1168) throw new Exception("CredDelete failed (Win32 " + err + ")");
    }
  }
}
"@
`;

function runWinPowerShellAsync(script: string, stdin?: string): Promise<string> {
  const full = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    script,
  ].join("\n");
  const encoded = Buffer.from(full, "utf16le").toString("base64");
  return new Promise((resolve, reject) => {
    const child = execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { encoding: "utf8", windowsHide: true, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) reject(new Error(stderr?.trim() || error.message));
        else resolve(String(stdout ?? ""));
      },
    );
    // 子进程先退出（15 秒超时被杀、启动失败）时写 stdin 会抛 EPIPE：不接住就是未捕获异常，原因走上面的回调
    child.stdin?.on("error", () => undefined);
    if (stdin !== undefined && child.stdin) {
      child.stdin.end(stdin, "utf8");
    } else {
      child.stdin?.end();
    }
  });
}

function execFileAsync(file: string, args: string[], stdin?: string, timeout = 10_000, failOnStderrPattern?: RegExp): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { encoding: "utf8", windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr?.trim() || error.message));
      else if (failOnStderrPattern && failOnStderrPattern.test(String(stderr ?? ""))) reject(new Error(String(stderr).trim()));
      else resolve(String(stdout ?? ""));
    });
    child.stdin?.on("error", () => undefined);
    if (stdin !== undefined && child.stdin) {
      child.stdin.end(stdin, "utf8");
    } else {
      child.stdin?.end();
    }
  });
}

/** macOS `security find-generic-password -w` 遇到换行或非 ASCII 字节会自动输出十六进制字符串：识别并还原为 UTF-8 JSON。 */
export function decodeDarwinKeyringOutput(raw: string): string | null {
  const trimmed = raw.replace(/\r?\n$/, "");
  if (!trimmed) return null;
  if (!trimmed.trimStart().startsWith("{") && trimmed.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(trimmed)) {
    const decoded = Buffer.from(trimmed, "hex").toString("utf8");
    if (decoded.trimStart().startsWith("{")) return decoded;
  }
  return trimmed;
}

let cachedKeyringEmail: { at: number; email: string } | null = null;
let keyringEmailCacheEpoch = 0;
export function clearAgyKeyringEmailCache(): void {
  keyringEmailCacheEpoch += 1;
  cachedKeyringEmail = null;
}

function safeKeyringAccount(account: string): AgyKeyringAccount {
  return account === AGY_UNIFIED_KEYRING_ACCOUNT ? AGY_UNIFIED_KEYRING_ACCOUNT : AGY_KEYRING_ACCOUNT;
}

function winTargetFor(account: AgyKeyringAccount): string {
  return `${AGY_KEYRING_SERVICE}:${account}`;
}

export async function readAgyKeyringRawAsync(
  platform: NodeJS.Platform = process.platform,
  account: AgyKeyringAccount = AGY_KEYRING_ACCOUNT,
): Promise<string | null> {
  const safeAcc = safeKeyringAccount(account);
  const target = winTargetFor(safeAcc);
  const mock = isMockKeyringMode();
  if (mock) return safeAcc === AGY_KEYRING_ACCOUNT ? readMockKeyring(mock) : null;
  if (platform === "win32") {
    const out = await runWinPowerShellAsync(`
${WIN_CRED_CSHARP}
$val = [TpWinCred]::ReadUtf8('${target}')
if ($null -eq $val) { [Console]::Write('__TP_CRED_MISSING__') } else { [Console]::Write($val) }
`);
    return out === "__TP_CRED_MISSING__" ? null : out;
  }
  if (platform === "darwin") {
    try {
      const out = await execFileAsync("security", ["find-generic-password", "-s", AGY_KEYRING_SERVICE, "-a", safeAcc, "-w"]);
      return decodeDarwinKeyringOutput(out);
    } catch {
      return null;
    }
  }
  try {
    const out = await execFileAsync("secret-tool", ["lookup", "service", AGY_KEYRING_SERVICE, "username", safeAcc]);
    return out.replace(/\r?\n$/, "") || null;
  } catch {
    return null;
  }
}

export async function readAgyKeyringSlotsAsync(
  platform: NodeJS.Platform = process.platform,
): Promise<{ legacy: string | null; unified: string | null }> {
  const mock = isMockKeyringMode();
  if (mock) return { legacy: readMockKeyring(mock), unified: null };
  if (platform === "win32") {
    const out = await runWinPowerShellAsync(`
${WIN_CRED_CSHARP}
$legacy = [TpWinCred]::ReadUtf8('${AGY_WIN_TARGET}')
$unified = [TpWinCred]::ReadUtf8('${AGY_UNIFIED_WIN_TARGET}')
[Console]::Write((ConvertTo-Json -Compress -InputObject @{ legacy = $legacy; unified = $unified }))
`);
    try {
      const parsed = JSON.parse(out) as { legacy?: unknown; unified?: unknown };
      return {
        legacy: typeof parsed.legacy === "string" ? parsed.legacy : null,
        unified: typeof parsed.unified === "string" ? parsed.unified : null,
      };
    } catch {
      return { legacy: null, unified: null };
    }
  }
  const [legacy, unified] = await Promise.all([
    readAgyKeyringRawAsync(platform, AGY_KEYRING_ACCOUNT),
    readAgyKeyringRawAsync(platform, AGY_UNIFIED_KEYRING_ACCOUNT),
  ]);
  return { legacy, unified };
}

export async function writeAgyKeyringRawAsync(
  rawUtf8: string,
  platform: NodeJS.Platform = process.platform,
  account: AgyKeyringAccount = AGY_KEYRING_ACCOUNT,
): Promise<void> {
  clearAgyKeyringEmailCache();
  const safeAcc = safeKeyringAccount(account);
  const target = winTargetFor(safeAcc);
  const mock = isMockKeyringMode();
  if (mock) {
    if (safeAcc === AGY_KEYRING_ACCOUNT) writeMockKeyring(mock, rawUtf8);
    return;
  }
  if (platform === "win32") {
    await runWinPowerShellAsync(
      `
${WIN_CRED_CSHARP}
$payload = [Console]::In.ReadToEnd()
[TpWinCred]::WriteUtf8('${target}', '${safeAcc}', $payload)
`,
      rawUtf8,
    );
    return;
  }
  if (platform === "darwin") {
    const hex = Buffer.from(rawUtf8, "utf8").toString("hex");
    await execFileAsync("security", ["-i"], `add-generic-password -U -s ${AGY_KEYRING_SERVICE} -a ${safeAcc} -X ${hex}\n`, 10_000, /security:/i);
    return;
  }
  await execFileAsync(
    "secret-tool",
    ["store", `--label=${target}`, "service", AGY_KEYRING_SERVICE, "username", safeAcc],
    rawUtf8,
  );
}

export async function deleteAgyKeyringRawAsync(
  platform: NodeJS.Platform = process.platform,
  account: AgyKeyringAccount = AGY_KEYRING_ACCOUNT,
): Promise<void> {
  clearAgyKeyringEmailCache();
  const safeAcc = safeKeyringAccount(account);
  const target = winTargetFor(safeAcc);
  const mock = isMockKeyringMode();
  if (mock) {
    if (safeAcc === AGY_KEYRING_ACCOUNT) deleteMockKeyring(mock);
    return;
  }
  if (platform === "win32") {
    await runWinPowerShellAsync(`
${WIN_CRED_CSHARP}
[TpWinCred]::DeleteTarget('${target}')
`);
    return;
  }
  if (platform === "darwin") {
    try { await execFileAsync("security", ["delete-generic-password", "-s", AGY_KEYRING_SERVICE, "-a", safeAcc]); } catch { /* ignore */ }
    return;
  }
  try { await execFileAsync("secret-tool", ["clear", "service", AGY_KEYRING_SERVICE, "username", safeAcc]); } catch { /* ignore */ }
}

export function readAgyUnifiedKeyringRawAsync(platform: NodeJS.Platform = process.platform): Promise<string | null> {
  return readAgyKeyringRawAsync(platform, AGY_UNIFIED_KEYRING_ACCOUNT);
}

export function writeAgyUnifiedKeyringRawAsync(rawUtf8: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  return writeAgyKeyringRawAsync(rawUtf8, platform, AGY_UNIFIED_KEYRING_ACCOUNT);
}

export function deleteAgyUnifiedKeyringRawAsync(platform: NodeJS.Platform = process.platform): Promise<void> {
  return deleteAgyKeyringRawAsync(platform, AGY_UNIFIED_KEYRING_ACCOUNT);
}

function runWinPowerShell(script: string, stdin?: string): string {
  const full = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    script,
  ].join("\n");
  const encoded = Buffer.from(full, "utf16le").toString("base64");
  return execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    {
      ...(stdin !== undefined ? { input: stdin } : {}),
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
    },
  );
}

export function readAgyKeyringRaw(
  platform: NodeJS.Platform = process.platform,
  account: AgyKeyringAccount = AGY_KEYRING_ACCOUNT,
): string | null {
  const safeAcc = safeKeyringAccount(account);
  const target = winTargetFor(safeAcc);
  const mock = isMockKeyringMode();
  if (mock) return safeAcc === AGY_KEYRING_ACCOUNT ? readMockKeyring(mock) : null;
  if (platform === "win32") {
    const out = runWinPowerShell(`
${WIN_CRED_CSHARP}
$val = [TpWinCred]::ReadUtf8('${target}')
if ($null -eq $val) { [Console]::Write('__TP_CRED_MISSING__') } else { [Console]::Write($val) }
`);
    return out === "__TP_CRED_MISSING__" ? null : out;
  }
  if (platform === "darwin") {
    try {
      const out = execFileSync(
        "security",
        ["find-generic-password", "-s", AGY_KEYRING_SERVICE, "-a", safeAcc, "-w"],
        { encoding: "utf8", timeout: 10_000 },
      );
      return decodeDarwinKeyringOutput(out);
    } catch {
      return null;
    }
  }
  try {
    const out = execFileSync(
      "secret-tool",
      ["lookup", "service", AGY_KEYRING_SERVICE, "username", safeAcc],
      { encoding: "utf8", timeout: 10_000 },
    );
    return out.replace(/\r?\n$/, "") || null;
  } catch {
    return null;
  }
}

export function readAgyKeyringSlots(platform: NodeJS.Platform = process.platform): { legacy: string | null; unified: string | null } {
  const mock = isMockKeyringMode();
  if (mock) return { legacy: readMockKeyring(mock), unified: null };
  if (platform === "win32") {
    const out = runWinPowerShell(`
${WIN_CRED_CSHARP}
$legacy = [TpWinCred]::ReadUtf8('${AGY_WIN_TARGET}')
$unified = [TpWinCred]::ReadUtf8('${AGY_UNIFIED_WIN_TARGET}')
[Console]::Write((ConvertTo-Json -Compress -InputObject @{ legacy = $legacy; unified = $unified }))
`);
    try {
      const parsed = JSON.parse(out) as { legacy?: unknown; unified?: unknown };
      return {
        legacy: typeof parsed.legacy === "string" ? parsed.legacy : null,
        unified: typeof parsed.unified === "string" ? parsed.unified : null,
      };
    } catch {
      return { legacy: null, unified: null };
    }
  }
  return {
    legacy: readAgyKeyringRaw(platform, AGY_KEYRING_ACCOUNT),
    unified: readAgyKeyringRaw(platform, AGY_UNIFIED_KEYRING_ACCOUNT),
  };
}

export function writeAgyKeyringRaw(
  rawUtf8: string,
  platform: NodeJS.Platform = process.platform,
  account: AgyKeyringAccount = AGY_KEYRING_ACCOUNT,
): void {
  clearAgyKeyringEmailCache();
  const safeAcc = safeKeyringAccount(account);
  const target = winTargetFor(safeAcc);
  const mock = isMockKeyringMode();
  if (mock) {
    if (safeAcc === AGY_KEYRING_ACCOUNT) writeMockKeyring(mock, rawUtf8);
    return;
  }
  if (platform === "win32") {
    runWinPowerShell(
      `
${WIN_CRED_CSHARP}
$payload = [Console]::In.ReadToEnd()
[TpWinCred]::WriteUtf8('${target}', '${safeAcc}', $payload)
`,
      rawUtf8,
    );
    return;
  }
  if (platform === "darwin") {
    const hex = Buffer.from(rawUtf8, "utf8").toString("hex");
    // 通过 interactive stdin 传 hex，避免凭据出现在命令行参数中；security -i 出错时可能仍返回 0，需检查 stderr
    const res = spawnSync("security", ["-i"], {
      input: `add-generic-password -U -s ${AGY_KEYRING_SERVICE} -a ${safeAcc} -X ${hex}\n`,
      encoding: "utf8",
      timeout: 10_000,
    });
    if (res.error) throw res.error;
    const stderr = (res.stderr || "").trim();
    if (res.status !== 0 || /security:/i.test(stderr)) {
      throw new Error(stderr || `security -i exited with code ${res.status ?? "unknown"}`);
    }
    return;
  }
  execFileSync(
    "secret-tool",
    ["store", `--label=${target}`, "service", AGY_KEYRING_SERVICE, "username", safeAcc],
    { input: rawUtf8, encoding: "utf8", timeout: 10_000 },
  );
}

export function deleteAgyKeyringRaw(
  platform: NodeJS.Platform = process.platform,
  account: AgyKeyringAccount = AGY_KEYRING_ACCOUNT,
): void {
  clearAgyKeyringEmailCache();
  const safeAcc = safeKeyringAccount(account);
  const target = winTargetFor(safeAcc);
  const mock = isMockKeyringMode();
  if (mock) {
    if (safeAcc === AGY_KEYRING_ACCOUNT) deleteMockKeyring(mock);
    return;
  }
  if (platform === "win32") {
    runWinPowerShell(`
${WIN_CRED_CSHARP}
[TpWinCred]::DeleteTarget('${target}')
`);
    return;
  }
  if (platform === "darwin") {
    try {
      execFileSync("security", ["delete-generic-password", "-s", AGY_KEYRING_SERVICE, "-a", safeAcc], {
        encoding: "utf8",
        timeout: 10_000,
      });
    } catch { /* ignore */ }
    return;
  }
  try {
    execFileSync("secret-tool", ["clear", "service", AGY_KEYRING_SERVICE, "username", safeAcc], {
      encoding: "utf8",
      timeout: 10_000,
    });
  } catch { /* ignore */ }
}

export function parseAgyKeyringPayload(raw: string | null): AgyKeyringPayload | null {
  if (!raw || !raw.trim().startsWith("{")) return null;
  try {
    const obj = JSON.parse(raw) as Partial<AgyKeyringPayload>;
    if (!obj || typeof obj !== "object" || !obj.token || typeof obj.token !== "object") return null;
    if (typeof obj.token.access_token !== "string" && typeof obj.token.refresh_token !== "string") return null;
    const isUnified = obj.unified === true;
    return {
      token: {
        access_token: typeof obj.token.access_token === "string" ? obj.token.access_token : "",
        token_type: typeof obj.token.token_type === "string" && obj.token.token_type ? obj.token.token_type : "Bearer",
        refresh_token: typeof obj.token.refresh_token === "string" ? obj.token.refresh_token : "",
        expiry: typeof obj.token.expiry === "string" ? obj.token.expiry : "",
        ...(typeof obj.token.expires_in === "number" && Number.isFinite(obj.token.expires_in)
          ? { expires_in: obj.token.expires_in }
          : isUnified
            ? {}
            : { expires_in: 3599 }),
      },
      auth_method: typeof obj.auth_method === "string" && obj.auth_method ? obj.auth_method : "consumer",
      ...(isUnified ? { unified: true } : {}),
      id_token_email: typeof obj.id_token_email === "string" ? obj.id_token_email : "",
      writer_id: typeof obj.writer_id === "string" ? obj.writer_id : "",
    };
  } catch {
    return null;
  }
}

export function pickActiveKeyringPayload(
  legacyRaw: string | null,
  unifiedRaw: string | null,
  hasUnifiedFlag: boolean,
): { payload: AgyKeyringPayload | null; isUnified: boolean } {
  const legacy = parseAgyKeyringPayload(legacyRaw);
  const unified = parseAgyKeyringPayload(unifiedRaw);
  if (hasUnifiedFlag) {
    if (unified) return { payload: unified, isUnified: true };
    return { payload: legacy, isUnified: false };
  }
  if (legacy) return { payload: legacy, isUnified: false };
  if (unified) return { payload: unified, isUnified: true };
  return { payload: null, isUnified: false };
}

/** 从系统凭据槽读取当前 Antigravity 登录邮箱（只返回邮箱，不返回 token）。出错返回空串。 */
export function readAgyKeyringEmail(readKeyring?: () => string | null): string {
  try {
    if (readKeyring || isMockKeyringMode()) {
      const parsed = parseAgyKeyringPayload((readKeyring ?? readAgyKeyringRaw)());
      return parsed?.id_token_email ? parsed.id_token_email.trim() : "";
    }
    const slots = readAgyKeyringSlots();
    const { payload } = pickActiveKeyringPayload(slots.legacy, slots.unified, fs.existsSync(agyUnifiedFlagFile()));
    return payload?.id_token_email ? payload.id_token_email.trim() : "";
  } catch {
    return "";
  }
}

/** 异步非阻塞读取系统凭据槽中当前 Antigravity 登录邮箱（供 Electron 主进程使用，绝不阻塞事件循环）。 */
export async function readAgyKeyringEmailAsync(platform: NodeJS.Platform = process.platform): Promise<string> {
  if (!isMockKeyringMode() && readAgyAccountStore().accounts.length === 0) return "";
  const now = Date.now();
  if (!isMockKeyringMode() && cachedKeyringEmail && now - cachedKeyringEmail.at < 15_000) {
    return cachedKeyringEmail.email;
  }
  const epoch = keyringEmailCacheEpoch;
  try {
    const slots = await readAgyKeyringSlotsAsync(platform);
    const hasUnifiedFlag = !isMockKeyringMode() && fs.existsSync(agyUnifiedFlagFile());
    const { payload } = pickActiveKeyringPayload(slots.legacy, slots.unified, hasUnifiedFlag);
    const email = payload?.id_token_email ? payload.id_token_email.trim() : "";
    if (!isMockKeyringMode() && epoch === keyringEmailCacheEpoch) cachedKeyringEmail = { at: Date.now(), email };
    return email;
  } catch {
    return "";
  }
}

export function buildAgyKeyringPayload(
  account: Pick<StoredAgyAccount, "email">,
  credential: AgyCredential,
  now = Date.now(),
): AgyKeyringPayload {
  const expiresAt = typeof credential.expiresAt === "number" && credential.expiresAt > now + 60_000
    ? credential.expiresAt
    : now + 3599 * 1000;
  const expiresIn = Math.max(60, Math.round((expiresAt - now) / 1000));
  const authMethod = credential.authMethod?.trim() || "consumer";
  if (credential.unified) {
    return {
      token: {
        access_token: credential.token,
        token_type: "Bearer",
        refresh_token: credential.refreshToken || "",
        expiry: new Date(expiresAt).toISOString(),
      },
      auth_method: authMethod,
      unified: true,
      id_token_email: account.email,
      writer_id: randomBytes(32).toString("base64url"),
    };
  }
  return {
    token: {
      access_token: credential.token,
      token_type: "Bearer",
      refresh_token: credential.refreshToken || "",
      expiry: new Date(expiresAt).toISOString(),
      expires_in: expiresIn,
    },
    auth_method: authMethod,
    id_token_email: account.email,
    writer_id: randomBytes(32).toString("base64url"),
  };
}

/* ---------------- Antigravity 安装目录与进程管理 ---------------- */

function defaultAppDataDir(platform: NodeJS.Platform, home: string): string {
  if (platform === "win32") return process.env.APPDATA || path.join(home, "AppData", "Roaming");
  if (platform === "darwin") return path.join(home, "Library", "Application Support");
  return process.env.XDG_CONFIG_HOME || path.join(home, ".config");
}

function defaultLocalAppDataDir(home: string): string {
  return process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
}

export function agyAppStorageFile(platform: NodeJS.Platform = process.platform, home = os.homedir(), appDataDir?: string): string {
  const base = appDataDir || defaultAppDataDir(platform, home);
  return path.join(base, "Antigravity", "app_storage.json");
}

/** Antigravity 2.42+ Unified Google Login 槽切换标记文件（存在时 slottedTokenStorage 优先读取 `gemini:antigravity-unified`）。 */
export function agyUnifiedFlagFile(home = os.homedir(), geminiDir?: string): string {
  const base = geminiDir || (process.env.TOKENPULSE_ANTIGRAVITY_DIR ? path.dirname(antigravityDir()) : path.join(home, ".gemini"));
  return path.join(base, "antigravity-unified-session");
}

function setUnifiedFlagFile(flagPath: string, enabled: boolean): void {
  if (enabled) {
    fs.mkdirSync(path.dirname(flagPath), { recursive: true });
    fs.writeFileSync(flagPath, "", { mode: 0o600 });
  } else {
    fs.rmSync(flagPath, { force: true });
  }
}

export function findAntigravityDesktopExe(
  procs: AgyRunningProcess[] = [],
  platform: NodeJS.Platform = process.platform,
  home = os.homedir(),
  appDataDir?: string,
  localAppDataDir?: string,
): string | null {
  const rawFs = getRawFs();
  for (const proc of procs) {
    if (proc.isDesktop && proc.executablePath) {
      if (platform === "darwin") {
        const bundle = proc.executablePath.match(/^(.*\.app)\/Contents\/MacOS\/[^/]+$/i)?.[1];
        if (bundle && rawFs.existsSync(bundle)) return bundle;
      }
      if (rawFs.existsSync(proc.executablePath)) return proc.executablePath;
    }
  }
  const envExe = (process.env.TOKENPULSE_AGY_DESKTOP_EXE || "").trim();
  if (envExe && rawFs.existsSync(envExe)) return envExe;

  if (platform === "win32") {
    const roaming = appDataDir || defaultAppDataDir(platform, home);
    const local = localAppDataDir || defaultLocalAppDataDir(home);
    const pf = process.env.PROGRAMFILES || "C:\\Program Files";
    const cmdWrapper = path.join(roaming, "Antigravity", "bin", "agy.cmd");
    try {
      if (rawFs.existsSync(cmdWrapper)) {
        const text = rawFs.readFileSync(cmdWrapper, "utf8");
        const m = text.match(/"([^"]+Antigravity\.exe)"/i);
        if (m?.[1] && rawFs.existsSync(m[1])) return m[1];
      }
    } catch { /* ignore */ }
    const candidates = [
      path.join(local, "Programs", "antigravity", "Antigravity.exe"),
      path.join(pf, "Antigravity", "Antigravity.exe"),
    ];
    for (const c of candidates) if (rawFs.existsSync(c)) return c;
    return null;
  }

  if (platform === "darwin") {
    for (const c of ["/Applications/Antigravity.app", path.join(home, "Applications", "Antigravity.app")]) {
      if (rawFs.existsSync(c)) return c;
    }
    return null;
  }

  for (const c of ["/usr/share/antigravity/antigravity", "/opt/Antigravity/antigravity", "/usr/bin/antigravity"]) {
    if (rawFs.existsSync(c)) return c;
  }
  return null;
}

/** 解析 Unix `ps -eo pid=,args=` 输出，兼容 macOS 路径中含空格（例如 `/Users/Jane Doe/Applications/Antigravity.app/...`）。 */
export function parseUnixAntigravityProcesses(out: string): AgyRunningProcess[] {
  const res: AgyRunningProcess[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const args = m[2];
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || /tokenpulse/i.test(args)) continue;
    const appMatch = args.match(/^(\/[^\n]*?\.app\/Contents\/MacOS\/Antigravity)(?:\s|$)/i);
    const appExe = appMatch && !/\s(?:\/|-)/.test(appMatch[1]) ? appMatch[1] : "";
    const firstToken = args.split(/\s+/)[0] || "";
    const isDesktop = Boolean(appExe) || /(?:^|\/)antigravity$/i.test(firstToken);
    const langMatch = args.match(/^((?:\/[^\n]*?\/)?language_server[^\s/]*)(?:\s|$)/i);
    const langExe = langMatch && !/\s(?:\/|-)/.test(langMatch[1]) ? langMatch[1] : "";
    const isLangSrv = !isDesktop && Boolean(langExe) && /antigravity/i.test(args);
    if (isDesktop || isLangSrv) {
      const executablePath = isDesktop ? (appExe || firstToken) : langExe;
      const name = path.posix.basename(executablePath) || firstToken;
      res.push({ pid, name, executablePath, isDesktop });
    }
  }
  return res;
}

export function listRunningAntigravityProcesses(platform: NodeJS.Platform = process.platform): AgyRunningProcess[] {
  if (platform === "win32") {
    try {
      const out = runWinPowerShell(`
$rows = Get-CimInstance Win32_Process | Where-Object {
  $_.ProcessId -ne ${process.pid} -and (
    $_.Name -ieq 'Antigravity.exe' -or
    (
      ($_.Name -ilike 'language_server*.exe' -or $_.Name -ieq 'agy.exe') -and
      $_.ExecutablePath -and
      ($_.ExecutablePath -ilike '*\\antigravity\\*' -or $_.ExecutablePath -ilike '*\\.gemini\\antigravity*')
    )
  )
} | Select-Object @{N='pid';E={[int]$_.ProcessId}},@{N='name';E={[string]$_.Name}},@{N='executablePath';E={[string]$_.ExecutablePath}}
if ($null -eq $rows) { '[]' } else { ConvertTo-Json -InputObject @($rows) -Compress }
`).trim();
      const parsed = JSON.parse(out || "[]") as { pid: number; name: string; executablePath: string }[];
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((p) => Number.isInteger(p.pid) && p.pid > 0 && p.pid !== process.pid && !/tokenpulse/i.test(p.executablePath || ""))
        .map((p) => ({
          pid: p.pid,
          name: String(p.name || ""),
          executablePath: String(p.executablePath || ""),
          isDesktop: /^antigravity\.exe$/i.test(String(p.name || "")),
        }));
    } catch {
      return [];
    }
  }
  if (platform === "darwin" || platform === "linux") {
    try {
      const out = execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8", timeout: 5_000 });
      return parseUnixAntigravityProcesses(out);
    } catch {
      return [];
    }
  }
  return [];
}

export async function listRunningAntigravityProcessesAsync(platform: NodeJS.Platform = process.platform): Promise<AgyRunningProcess[]> {
  if (platform === "win32") {
    try {
      const out = (await runWinPowerShellAsync(`
$rows = Get-CimInstance Win32_Process | Where-Object {
  $_.ProcessId -ne ${process.pid} -and (
    $_.Name -ieq 'Antigravity.exe' -or
    (
      ($_.Name -ilike 'language_server*.exe' -or $_.Name -ieq 'agy.exe') -and
      $_.ExecutablePath -and
      ($_.ExecutablePath -ilike '*\\antigravity\\*' -or $_.ExecutablePath -ilike '*\\.gemini\\antigravity*')
    )
  )
} | Select-Object @{N='pid';E={[int]$_.ProcessId}},@{N='name';E={[string]$_.Name}},@{N='executablePath';E={[string]$_.ExecutablePath}}
if ($null -eq $rows) { '[]' } else { ConvertTo-Json -InputObject @($rows) -Compress }
`)).trim();
      const parsed = JSON.parse(out || "[]") as { pid: number; name: string; executablePath: string }[];
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((p) => Number.isInteger(p.pid) && p.pid > 0 && p.pid !== process.pid && !/tokenpulse/i.test(p.executablePath || ""))
        .map((p) => ({
          pid: p.pid,
          name: String(p.name || ""),
          executablePath: String(p.executablePath || ""),
          isDesktop: /^antigravity\.exe$/i.test(String(p.name || "")),
        }));
    } catch {
      return [];
    }
  }
  if (platform === "darwin" || platform === "linux") {
    try {
      const out = await execFileAsync("ps", ["-eo", "pid=,args="], undefined, 5_000);
      return parseUnixAntigravityProcesses(out);
    } catch {
      return [];
    }
  }
  return [];
}

async function stopAntigravityProcessesDefault(
  procs: AgyRunningProcess[],
  platform: NodeJS.Platform = process.platform,
  listProcs: () => AgyRunningProcess[] | Promise<AgyRunningProcess[]> = () => listRunningAntigravityProcessesAsync(platform),
  sleep: (ms: number) => Promise<void> = sleepMs,
): Promise<void> {
  if (!procs.length) return;
  const hasDesktop = procs.some((p) => p.isDesktop);

  // 1. 先请求优雅退出，让 Antigravity 刷盘 app_storage.json 与 SQLite WAL
  if (platform === "win32") {
    if (hasDesktop) {
      try {
        await execFileAsync("taskkill.exe", ["/IM", "Antigravity.exe"], undefined, 5_000);
      } catch { /* 部分辅助进程无窗口时会返回非 0，继续轮询 */ }
    }
  } else if (platform === "darwin") {
    if (hasDesktop) {
      try {
        await execFileAsync("osascript", ["-e", 'tell application "Antigravity" to quit'], undefined, 5_000);
      } catch { /* ignore */ }
    }
  } else {
    for (const p of procs) {
      try { process.kill(p.pid, "SIGTERM"); } catch { /* ignore */ }
    }
  }

  // 等待最多 4 秒让优雅退出完成
  const gracefulDeadline = Date.now() + 4_000;
  while (Date.now() < gracefulDeadline) {
    if (!(await listProcs()).length) return;
    await sleep(250);
  }

  // 2. 仍存活的仅按校验过的 Antigravity PID 精准结束（绝不误杀其他软件）
  const remaining = await listProcs();
  if (!remaining.length) return;
  if (platform === "win32") {
    for (const p of remaining) {
      if (p.pid === process.pid || /tokenpulse/i.test(p.executablePath)) continue;
      try {
        await execFileAsync("taskkill.exe", ["/PID", String(p.pid), "/T", "/F"], undefined, 5_000);
      } catch { /* 可能已退出 */ }
    }
  } else {
    for (const p of remaining) {
      if (p.pid === process.pid) continue;
      try { process.kill(p.pid, "SIGKILL"); } catch { /* ignore */ }
    }
  }

  const forceDeadline = Date.now() + 4_000;
  while (Date.now() < forceDeadline) {
    if (!(await listProcs()).length) return;
    await sleep(250);
  }
  const still = await listProcs();
  if (still.length) {
    throw new Error("无法关闭正在运行的 Antigravity 进程，请先手动关闭 Antigravity 后再试。");
  }
}

export function launchAntigravityDesktopDefault(exePath: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === "darwin") {
    const bundle = exePath.endsWith(".app")
      ? exePath
      : exePath.match(/^(.*\.app)\/Contents\/MacOS\/[^/]+$/i)?.[1] ?? "";
    if (bundle) {
      const child = spawn("open", ["-a", bundle], { detached: true, stdio: "ignore" });
      // 启动失败（权限、文件刚被卸载）是异步的 error 事件：不接住就是主进程的未捕获异常
      child.on("error", (error) => log.warn("antigravity", "重新启动 Antigravity 失败：" + errorText(error)));
      child.unref();
      return;
    }
  }
  const child = spawn(exePath, [], {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
    cwd: path.dirname(exePath),
  });
  child.on("error", (error) => log.warn("antigravity", "重新启动 Antigravity 失败：" + errorText(error)));
  child.unref();
}

/* ---------------- 备份与 app_storage.json 更新 ---------------- */

function backupAgySwitchState(
  rawLegacyKeyring: string | null,
  rawUnifiedKeyring: string | null,
  hasUnifiedFlag: boolean,
  appStoragePath: string,
): { appStorageText: string | null } {
  const root = path.join(dataDir(), "backups", "antigravity-switch");
  const dir = path.join(root, String(Date.now()));
  fs.mkdirSync(dir, { recursive: true });
  if (rawLegacyKeyring !== null) {
    fs.writeFileSync(path.join(dir, "keyring.json"), rawLegacyKeyring, { mode: 0o600 });
  }
  if (rawUnifiedKeyring !== null) {
    fs.writeFileSync(path.join(dir, "keyring-unified.json"), rawUnifiedKeyring, { mode: 0o600 });
  }
  if (hasUnifiedFlag) {
    fs.writeFileSync(path.join(dir, "unified-session.flag"), "1", { mode: 0o600 });
  }
  let appStorageText: string | null = null;
  try {
    if (fs.existsSync(appStoragePath)) {
      appStorageText = fs.readFileSync(appStoragePath, "utf8");
      fs.writeFileSync(path.join(dir, "app_storage.json"), appStorageText, { mode: 0o600 });
    }
  } catch {
    appStorageText = null;
  }
  try {
    const all = fs.readdirSync(root).sort();
    for (const name of all.slice(0, Math.max(0, all.length - 10))) {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
    }
  } catch { /* 清不掉旧备份不影响切换 */ }
  return { appStorageText };
}

function updateAppStorageLogin(appStoragePath: string, email: string, isGcpTos = false): void {
  if (!email || !fs.existsSync(appStoragePath)) return;
  let parsed: Record<string, unknown>;
  try {
    const raw = fs.readFileSync(appStoragePath, "utf8");
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
    parsed = obj as Record<string, unknown>;
  } catch {
    // 损坏或正在被其他进程占用时不强写
    return;
  }
  parsed["agy.onboarding.lastLoginUsername"] = email;
  if ("agy.onboarding.lastLoginIsGcpTos" in parsed) {
    parsed["agy.onboarding.lastLoginIsGcpTos"] = isGcpTos ? "true" : "false";
  }
  writeAtomic(appStoragePath, JSON.stringify(parsed, null, 2));
}

function rescueOutgoingKeyringAccount(outgoing: AgyKeyringPayload | null, now: number, fromUnified = false): void {
  if (!outgoing?.id_token_email || !outgoing.token.refresh_token) return;
  const email = outgoing.id_token_email.trim();
  const norm = normalizeAgyEmail(email);
  if (!norm) return;
  const store = readAgyAccountStore();
  const existing = store.accounts.find((a) => normalizeAgyEmail(a.email) === norm);
  const outId = existing?.id || agyAccountIdOf(agyRefFromIdentity(norm));
  // 用户明确隐藏或彻底删除过的账号绝不在切号时重新收存复活
  if (existing?.hidden || store.removed?.includes(outId)) return;
  const incomingUnified = Boolean(fromUnified || outgoing.unified);
  const incomingAuthMethod = (outgoing.auth_method || "").trim();
  const existingCred = existing?.credential;
  const existingHealthy = Boolean(
    existingCred?.refreshToken && !existing?.renewFailed && !isExpired(existingCred, now),
  );
  // 若本机活跃槽已升级为 Antigravity 2.42+ Unified 凭据，或 auth_method（consumer <-> gcp）发生变化，
  // 即使账号库内旧凭据尚未过期，也自动升级收存，避免后续切回时覆盖回旧通道
  const needsUpgrade = Boolean(
    existingCred &&
    ((incomingUnified && !existingCred.unified) ||
      (incomingAuthMethod && incomingAuthMethod !== (existingCred.authMethod || "consumer"))),
  );
  if (existingHealthy && !needsUpgrade) return;
  const expiryMs = Date.parse(outgoing.token.expiry);
  const credential: AgyCredential = {
    token: outgoing.token.access_token,
    refreshToken: outgoing.token.refresh_token,
    ...(Number.isFinite(expiryMs) ? { expiresAt: expiryMs } : {}),
    ...(incomingUnified ? { unified: true } : {}),
    ...(incomingAuthMethod && incomingAuthMethod !== "consumer" ? { authMethod: incomingAuthMethod } : {}),
  };
  try {
    rememberAgyAccount({ email, label: email, credential }, true, now);
  } catch {
    /* 不阻塞主切换 */
  }
}

/* ---------------- 主切换入口 ---------------- */

let runningSwitch: Promise<AgySwitchResult> | null = null;

export function switchAntigravityAccount(id: string, deps: AgySwitchDeps = {}): Promise<AgySwitchResult> {
  if (runningSwitch) return Promise.reject(new Error("上一次 Antigravity 切换还没完成，请稍候"));
  runningSwitch = doSwitchAntigravity(id, deps).finally(() => {
    runningSwitch = null;
  });
  return runningSwitch;
}

async function doSwitchAntigravity(id: string, deps: AgySwitchDeps): Promise<AgySwitchResult> {
  const nowFn = deps.now ?? Date.now;
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? os.homedir();
  const hasCustomLegacy = Boolean(deps.readKeyring || deps.writeKeyring || deps.deleteKeyring);
  const readKeyring = deps.readKeyring ?? (() => readAgyKeyringRawAsync(platform, AGY_KEYRING_ACCOUNT));
  const writeKeyring = deps.writeKeyring ?? ((raw) => writeAgyKeyringRawAsync(raw, platform, AGY_KEYRING_ACCOUNT));
  const deleteKeyring = deps.deleteKeyring ?? (() => deleteAgyKeyringRawAsync(platform, AGY_KEYRING_ACCOUNT));
  const readUnifiedKeyring = deps.readUnifiedKeyring ?? (hasCustomLegacy ? () => null : () => readAgyKeyringRawAsync(platform, AGY_UNIFIED_KEYRING_ACCOUNT));
  const writeUnifiedKeyring = deps.writeUnifiedKeyring ?? (hasCustomLegacy ? () => undefined : (raw) => writeAgyKeyringRawAsync(raw, platform, AGY_UNIFIED_KEYRING_ACCOUNT));
  const deleteUnifiedKeyring = deps.deleteUnifiedKeyring ?? (hasCustomLegacy ? () => undefined : () => deleteAgyKeyringRawAsync(platform, AGY_UNIFIED_KEYRING_ACCOUNT));
  const readBothKeyrings = async (): Promise<{ legacy: string | null; unified: string | null }> => {
    if (!hasCustomLegacy && !deps.readUnifiedKeyring) {
      return readAgyKeyringSlotsAsync(platform);
    }
    const [legacy, unified] = await Promise.all([Promise.resolve(readKeyring()), Promise.resolve(readUnifiedKeyring())]);
    return { legacy, unified };
  };
  const listProcs = deps.listProcesses ?? (() => listRunningAntigravityProcessesAsync(platform));
  const sleep = deps.sleep ?? sleepMs;
  const stopProcs = deps.stopProcesses ?? ((procs) => stopAntigravityProcessesDefault(procs, platform, listProcs, sleep));
  const findExe = deps.findDesktopExe ?? ((procs) => findAntigravityDesktopExe(procs, platform, home, deps.appDataDir, deps.localAppDataDir));
  const launchDesktop = deps.launchDesktop ?? ((exe) => launchAntigravityDesktopDefault(exe, platform));
  const fetchLocalEmail = deps.fetchLocalEmail ?? (async () => {
    if (!antigravityHub()) return "";
    const sess = await fetchAntigravityLocalSession().catch(() => null);
    return sess?.email || "";
  });
  const renewAll = deps.renewAll ?? ((t) => renewAgyCredentials(t));
  const refreshOne = deps.refreshOne ?? ((cred, t) => refreshAgyCredential(cred, t));
  const listStatus = deps.listStatus ?? ((t, email) => listAgyAccountStatus(t, email));

  const initialStore = readAgyAccountStore();
  const initialTarget = initialStore.accounts.find((a) => a.id === id);
  if (!initialTarget) throw new Error("找不到这个 Antigravity 账号");
  if (!initialTarget.email) throw new Error("这个 Antigravity 账号缺少邮箱信息，请先点「重新授权」后再切换。");

  // 1. 核对目标账号是否有可用 OAuth 凭据，临近过期或已过期则先续期
  const now = nowFn();
  if (!initialTarget.credential?.refreshToken || initialTarget.renewFailed) {
    throw new Error("TokenPulse 里没有这个账号可用的 OAuth 登录（仅登记了本机身份或授权已失效）。请先点「重新授权」完成浏览器登录，之后即可一键切换。");
  }

  await renewAll(now).catch(() => 0);
  let store = readAgyAccountStore();
  let target = store.accounts.find((a) => a.id === id);
  if (!target?.credential?.refreshToken || target.renewFailed) {
    throw new Error("这个 Antigravity 账号的 OAuth 授权已失效，请先点「重新授权」完成登录后再切换。");
  }
  if (isExpired(target.credential, now + 5 * 60_000)) {
    const refreshed = await refreshOne(target.credential, now);
    if (!refreshed.ok) {
      throw new Error(`目标账号 OAuth 续期失败（${refreshed.error}），请先点「重新授权」后再切换。`);
    }
    store = readAgyAccountStore();
    target = store.accounts.find((a) => a.id === id);
    if (!target || target.hidden) throw new Error("找不到这个 Antigravity 账号");
    target.credential = { ...refreshed.credential, ...(target.credential?.projectId ? { projectId: target.credential.projectId } : {}) };
    delete target.renewFailed;
    delete target.renewTrouble;
    writeAgyAccountStore(store);
  }
  const freshCredential = target.credential!;
  const wantUnified = Boolean(freshCredential.unified);
  const targetEmailNorm = normalizeAgyEmail(target.email);

  // 2. 检测当前状态（双系统凭据槽 + unified 标记 + 运行中进程）
  const unifiedFlagPath = agyUnifiedFlagFile(home, deps.geminiDir);
  const beforeUnifiedFlag = fs.existsSync(unifiedFlagPath);
  const { legacy: beforeLegacyRaw, unified: beforeUnifiedRaw } = await readBothKeyrings();
  const beforeLegacy = parseAgyKeyringPayload(beforeLegacyRaw);
  const beforeUnified = parseAgyKeyringPayload(beforeUnifiedRaw);
  const activeBefore = pickActiveKeyringPayload(beforeLegacyRaw, beforeUnifiedRaw, beforeUnifiedFlag);
  const procsBefore = await listProcs();
  const wasDesktopRunning = procsBefore.some((p) => p.isDesktop);
  const desktopExe = findExe(procsBefore);
  const liveEmail = normalizeAgyEmail((await fetchLocalEmail().catch(() => "")) || activeBefore.payload?.id_token_email || "");

  // 只有目标槽完全对齐且不存在对侧残留槽/错位标记时才早退（防止旧槽已是目标号、新槽仍留着旧号时误判已切换）
  const wantAuthMethod = freshCredential.authMethod?.trim() || "consumer";
  const slotsAligned = wantUnified
    ? Boolean(
        beforeUnifiedFlag &&
        normalizeAgyEmail(beforeUnified?.id_token_email || "") === targetEmailNorm &&
        (beforeUnified?.auth_method || "consumer") === wantAuthMethod &&
        !beforeLegacy,
      )
    : Boolean(
        !beforeUnifiedFlag &&
        !beforeUnified &&
        normalizeAgyEmail(beforeLegacy?.id_token_email || "") === targetEmailNorm &&
        (beforeLegacy?.auth_method || "consumer") === wantAuthMethod,
      );

  if (liveEmail && liveEmail === targetEmailNorm && slotsAligned) {
    const name = target.alias || target.email || target.label;
    return {
      ok: true,
      alreadyActive: true,
      restarted: false,
      accountId: target.id,
      email: target.email,
      message: `Antigravity 当前登录的就是 ${name}。`,
      status: await listStatus(nowFn(), target.email),
    };
  }

  // 3. 记录旧账号登录边界并尝试收存被换下账号当前活跃槽的 OAuth 凭据（方便以后一键切回）
  const beforeStoreJson = JSON.stringify(readAgyAccountStore());
  if (liveEmail) recordAgyLocalLogin(liveEmail, nowFn());
  rescueOutgoingKeyringAccount(activeBefore.payload, nowFn(), activeBefore.isUnified);

  // 4. 如 Antigravity 正在运行，先关闭并等待锁释放（必须在写 app_storage.json 与凭据前完成）
  const appStoragePath = agyAppStorageFile(platform, home, deps.appDataDir);
  if (procsBefore.length > 0) {
    log.info("antigravity", `切换账号前正在关闭运行中的 Antigravity（${procsBefore.length} 个进程）`);
    await stopProcs(procsBefore);
    clearAntigravityHubCache();
    // 稍等 300ms 让 Windows 回收文件锁与命名管道
    await sleep(300);
  }

  // 5. 备份原有双系统凭据槽、unified 标记与 app_storage.json
  const backup = backupAgySwitchState(beforeLegacyRaw, beforeUnifiedRaw, beforeUnifiedFlag, appStoragePath);
  const nextPayload = buildAgyKeyringPayload(target, freshCredential, nowFn());
  const nextRaw = JSON.stringify(nextPayload);

  try {
    if (wantUnified) {
      await writeUnifiedKeyring(nextRaw);
      setUnifiedFlagFile(unifiedFlagPath, true);
      await deleteKeyring();
      const after = await readBothKeyrings();
      const verified = parseAgyKeyringPayload(after.unified);
      if (
        !verified ||
        verified.unified !== true ||
        normalizeAgyEmail(verified.id_token_email) !== targetEmailNorm ||
        verified.token.refresh_token !== nextPayload.token.refresh_token ||
        verified.token.access_token !== nextPayload.token.access_token ||
        after.legacy !== null ||
        !fs.existsSync(unifiedFlagPath)
      ) {
        throw new Error("写入系统凭据后读回核对不一致");
      }
    } else {
      await writeKeyring(nextRaw);
      await deleteUnifiedKeyring();
      setUnifiedFlagFile(unifiedFlagPath, false);
      const after = await readBothKeyrings();
      const verified = parseAgyKeyringPayload(after.legacy);
      if (
        !verified ||
        normalizeAgyEmail(verified.id_token_email) !== targetEmailNorm ||
        verified.token.refresh_token !== nextPayload.token.refresh_token ||
        verified.token.access_token !== nextPayload.token.access_token ||
        after.unified !== null ||
        fs.existsSync(unifiedFlagPath)
      ) {
        throw new Error("写入系统凭据后读回核对不一致");
      }
    }
    updateAppStorageLogin(appStoragePath, target.email, freshCredential.authMethod === "gcp");
    recordAgyLocalLogin(target.email, nowFn());
    clearAgyKeyringEmailCache();
    clearAntigravityHubCache();
  } catch (error) {
    // 完整回滚：恢复双凭据槽、unified 标记、app_storage.json、账号库，并在原本运行中时拉回 Antigravity
    try {
      if (beforeLegacyRaw === null) await deleteKeyring();
      else await writeKeyring(beforeLegacyRaw);
    } catch { /* 尽量恢复 */ }
    try {
      if (beforeUnifiedRaw === null) await deleteUnifiedKeyring();
      else await writeUnifiedKeyring(beforeUnifiedRaw);
    } catch { /* 尽量恢复 */ }
    try {
      setUnifiedFlagFile(unifiedFlagPath, beforeUnifiedFlag);
    } catch { /* 尽量恢复 */ }
    try {
      if (backup.appStorageText !== null) writeAtomic(appStoragePath, backup.appStorageText);
    } catch { /* 尽量恢复 */ }
    try {
      writeAgyAccountStore(JSON.parse(beforeStoreJson));
    } catch { /* 尽量恢复 */ }
    clearAgyKeyringEmailCache();
    clearAntigravityHubCache();
    if (wasDesktopRunning && desktopExe) {
      try { launchDesktop(desktopExe); } catch { /* 尽量拉起 */ }
    }
    const reason = errorText(error);
    log.warn("antigravity", "切换 Antigravity 账号失败并已回滚：" + reason);
    throw new Error("切换失败，Antigravity 的登录已恢复原样：" + reason);
  }

  // 6. 原先在运行则自动重启 Antigravity 桌面端
  let restarted = false;
  if (wasDesktopRunning && desktopExe) {
    try {
      launchDesktop(desktopExe);
      restarted = true;
      log.info("antigravity", `已切换 Antigravity 账号并重新启动桌面端`);
    } catch (error) {
      log.warn("antigravity", "凭据已切换但自动重启 Antigravity 失败：" + errorText(error));
    }
  }

  const name = target.alias || target.email || target.label;
  const status = await listStatus(nowFn(), target.email);
  const message = restarted
    ? `已把 Antigravity（桌面端与 CLI）切换到 ${name}，正在自动重启 Antigravity。`
    : wasDesktopRunning
      ? `已把 Antigravity（桌面端与 CLI）切换到 ${name}，请手动重新打开 Antigravity 生效。`
      : `已把 Antigravity（桌面端与 CLI）切换到 ${name}，下次打开 Antigravity 或运行 agy 时自动生效。`;

  return {
    ok: true,
    message,
    accountId: target.id,
    email: target.email,
    restarted,
    status,
  };
}
