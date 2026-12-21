/**
 * 体检（0.3.55）：把散在各页的状态集中检查一遍，告诉用户哪里不对、怎么修。
 *
 * 这里只做判断和文案（纯函数，好测）；读状态、连网络在 main/health.ts。体检本身不改任何配置：
 * 发现问题给出「去哪一页处理」的按钮，修复动作仍走原来那一页（有确认、有备份）。
 *
 * 四组：工具配置、官方账号、网络、数据。每一项 level：
 * - ok：正常；info：提示一下，不用处理；warn：建议看看；bad：现在就有东西用不了。
 */

export type HealthLevel = "ok" | "info" | "warn" | "bad";
export type HealthGroup = "tools" | "accounts" | "network" | "data";
export type HealthAction = { label: string; page?: string; settings?: string };
export type HealthItem = { id: string; group: HealthGroup; level: HealthLevel; title: string; detail?: string; lines?: string[]; action?: HealthAction };
export type HealthReport = { at: number; ms: number; items: HealthItem[]; summary: Record<HealthLevel, number> };

export type HealthInputs = {
  now: number;
  /** 被改走的工具配置（agent-switch.ts 的 agentDrift）。 */
  drift: { appName: string; expectedName: string; liveName: string }[];
  /** 还指着本地地址、但路由 / 转发没在跑的工具（localRouteLeftovers）。 */
  leftovers: { appName: string; kind: "route" | "pass"; url: string }[];
  /** Grok 官方登录下 config.toml 中残留的第三方 [model.*] 表。 */
  grokResiduals?: { id: string; baseUrl: string; hasApiKey: boolean; hasEnvKey: boolean }[];
  /** Grok 官方登录下本机 ~/.grok/auth.json 的登录状态。 */
  grokCliAuth?: "ok" | "missing" | "expired" | "uninstalled";
  /** 本地路由：有没有工具要走它、在不在跑、端口能不能连上（没在跑时 listening 是 null）。 */
  route: { port: number; running: boolean; listening: boolean | null; users: string[] };
  readOnly: boolean;
  accounts: { kindLabel: string; name: string; inCli: boolean; usable: boolean; autoRenew?: boolean; expiresAt?: number; needsLogin: boolean; waitCli: boolean; waitLocal?: boolean; renewError?: string; hidden: boolean }[];
  /** 开着自动切换、这会儿却不起作用的原因。 */
  autoSwitchIdle: { cli: string; reason: string }[];
  /** 已废弃，保留可选以兼容旧调用。 */
  renewLog?: { at: number; kindLabel: string; name: string; source: "stored" | "cli"; ok: boolean; status?: number; code?: string; error?: string; permanent?: boolean }[];
  egress: { enabled: boolean; providers: { name: string; ip?: string; region?: string; error?: string; blocked?: "ip_mismatch" | "probe_failed" }[] };
  /** 访问官方用的代理：环境变量 / 系统代理 / 直连。 */
  proxy: { mode: "env" | "system" | "direct"; address?: string };
  /** 三家官方地址连不连得上（不带账号，只看网络）。skipped：出口不在允许列表，没去测。 */
  reach: { name: string; host: string; ok: boolean; status?: number; error?: string; ms?: number; skipped?: boolean }[];
  data: { dir: string; writable: boolean; error?: string; freeBytes?: number; tmpFiles: number; tmpBytes: number };
};

const LOW_DISK = 1024 ** 3;
export const EXPIRING_SOON_MS = 24 * 60 * 60_000;

/** 判断账号凭据是否将在 24 小时内过期且需要提醒（未开启自动续期，或自动续期已报错）。 */
export function isAccountExpiringSoon(
  account: { usable: boolean; needsLogin?: boolean; hidden?: boolean; autoRenew?: boolean; expiresAt?: number; renewError?: string },
  now: number,
): boolean {
  if (account.hidden || !account.usable || account.needsLogin) return false;
  if (typeof account.expiresAt !== "number" || !Number.isFinite(account.expiresAt)) return false;
  const remain = account.expiresAt - now;
  if (remain <= 0 || remain > EXPIRING_SOON_MS) return false;
  return !account.autoRenew || Boolean(account.renewError);
}

export function formatRemainingDuration(ms: number): string {
  const mins = Math.max(1, Math.round(ms / 60_000));
  if (mins < 60) return `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${hours} 小时 ${rem} 分钟` : `${hours} 小时`;
}

function mb(bytes: number) {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(0.1, bytes / 1024 ** 2).toFixed(1)} MB`;
}
function hm(at: number) {
  const d = new Date(at);
  return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function buildHealthReport(input: HealthInputs, ms = 0): HealthReport {
  const items: HealthItem[] = [];
  const add = (item: HealthItem) => items.push(item);
  const providers: HealthAction = { label: "去供应商页", page: "providers" };
  const accountsPage: HealthAction = { label: "去设置 → 官方账号", settings: "accounts" };

  /* ---- 工具配置 ---- */
  for (const [i, d] of input.drift.entries()) {
    add({ id: `drift-${i}`, group: "tools", level: "warn", title: `${d.appName} 没在用 TokenPulse 设好的供应商`, detail: `现在连的是「${d.liveName}」，TokenPulse 里设的是「${d.expectedName}」。可能是工具自己改了配置，或者你在别处切换过。`, action: providers });
  }
  if (!input.drift.length) add({ id: "drift", group: "tools", level: "ok", title: "工具配置和 TokenPulse 设的一致" });

  for (const [i, left] of input.leftovers.entries()) {
    add({ id: `leftover-${i}`, group: "tools", level: "bad", title: `${left.appName} 的配置还指向 TokenPulse 的${left.kind === "pass" ? "透明转发" : "本地路由"}，但它没在运行`, detail: `配置里的地址是 ${left.url}，现在这个工具连不上。常见原因是 TokenPulse 上次被强制结束，没来得及把配置改回去。到供应商页重新打开${left.kind === "pass" ? "透明转发" : "本地路由"}，或者切回官方登录。`, action: providers });
  }
  if (input.grokResiduals?.length) {
    const names = input.grokResiduals.map((item) => item.id).join("、");
    const hasKey = input.grokResiduals.some((item) => item.hasApiKey || item.hasEnvKey);
    add({
      id: "grok-residuals",
      group: "tools",
      level: "warn",
      title: "Grok 配置里残留了第三方模型表",
      detail: hasKey
        ? `config.toml 里还有第三方表（${names}）带有 API Key，会劫持对应型号并导致第三方工具误判为 API Key 登录、拉不到官方模型列表。可在供应商 → Grok CLI 页一键清理。`
        : `config.toml 里还有第三方表（${names}），会劫持对应官方型号。可在供应商 → Grok CLI 页一键清理。`,
      action: providers,
    });
  }

  const route = input.route;
  if (route.users.length) {
    if (!route.running) add({ id: "route", group: "tools", level: "bad", title: "本地路由没在运行", detail: `${route.users.join("、")} 设成了走本地路由，现在连不上。`, action: providers });
    else if (route.listening === false) add({ id: "route", group: "tools", level: "bad", title: `本地路由的端口 ${route.port} 连不上`, detail: `${route.users.join("、")} 走的是 127.0.0.1:${route.port}。可能被别的程序占用，或者被安全软件拦了。`, action: providers });
    else add({ id: "route", group: "tools", level: "ok", title: `本地路由正常（127.0.0.1:${route.port}）`, detail: `走它的：${route.users.join("、")}` });
  } else add({ id: "route", group: "tools", level: "info", title: "没有工具走本地路由", detail: "需要号池、第三方供应商协议转换或透明转发时，在供应商页打开。" });

  if (input.readOnly) add({ id: "readonly", group: "tools", level: "info", title: "供应商「只读保护」开着", detail: "TokenPulse 不会改动工具的配置文件（切换供应商、自动切换 CLI 登录都不会生效）。", action: providers });

  /* ---- 官方账号 ---- */
  const visible = input.accounts.filter((account) => !account.hidden);
  let healthy = 0;
  const expiringSoon: typeof visible = [];
  for (const [i, account] of visible.entries()) {
    const who = `${account.kindLabel} 的 ${account.name}`;
    if (account.needsLogin) add({ id: `account-${i}`, group: "accounts", level: "bad", title: `${who} 需要重新登录`, detail: `登录凭据已失效${account.renewError ? `（${account.renewError}）` : ""}。${account.inCli ? "请在 CLI 里重新登录。" : "在设置里点「重新授权」。"}`, action: accountsPage });
    else if (account.waitCli) add({ id: `account-${i}`, group: "accounts", level: "info", title: `${who} 的凭据已过期，等 CLI 刷新`, detail: "该账号登录在 CLI 中，下次运行 CLI 会自动更新凭据。" });
    else if (account.waitLocal) add({ id: `account-${i}`, group: "accounts", level: "info", title: `${who} 仅登记了本机登录`, detail: "未保存独立凭据；打开 Antigravity 切到该账号或点「重新授权」即可直连查询。", action: accountsPage });
    else if (!account.usable) add({ id: `account-${i}`, group: "accounts", level: "warn", title: `${who} 的凭据已过期`, detail: "请检查网络或在账号设置里重新授权。", action: accountsPage });
    else if (isAccountExpiringSoon(account, input.now)) expiringSoon.push(account);
    else healthy += 1;
  }
  if (expiringSoon.length) {
    add({
      id: "accounts-expiring",
      group: "accounts",
      level: "warn",
      title: `${expiringSoon.length} 个官方账号将在 24 小时内过期`,
      detail: "建议提前重新登录或重新授权，避免到期后额度监控中断。",
      lines: expiringSoon.map((account) => `${account.kindLabel} · ${account.name}：还剩约 ${formatRemainingDuration(account.expiresAt! - input.now)}（${hm(account.expiresAt!)} 到期）`),
      action: accountsPage,
    });
  }
  if (!visible.length) add({ id: "accounts", group: "accounts", level: "info", title: "还没有登记官方账号", detail: "在设置 → 官方账号里添加后即可查看额度。", action: accountsPage });
  else if (healthy === visible.length) add({ id: "accounts", group: "accounts", level: "ok", title: `${visible.length} 个官方账号的凭据都正常` });
  else if (healthy) add({ id: "accounts", group: "accounts", level: "ok", title: `另外 ${healthy} 个官方账号的凭据正常` });

  for (const [i, idle] of input.autoSwitchIdle.entries()) add({ id: `auto-switch-${i}`, group: "accounts", level: "info", title: `${idle.cli} 的自动切换暂时不起作用`, detail: idle.reason, action: accountsPage });
  if (input.grokCliAuth === "missing") {
    add({
      id: "grok-cli-missing",
      group: "accounts",
      level: "warn",
      title: "Grok CLI 本机未登录",
      detail: "供应商里选的是「Grok 官方」，但本机 ~/.grok/auth.json 为空，第三方工具和 CLI 会拉不到官方模型。可在设置 → 官方账号里一键切换 CLI 登录，或在终端运行 grok login。",
      action: accountsPage,
    });
  } else if (input.grokCliAuth === "expired") {
    add({
      id: "grok-cli-expired",
      group: "accounts",
      level: "warn",
      title: "Grok CLI 本机登录已过期",
      detail: "供应商里选的是「Grok 官方」，但本机 ~/.grok/auth.json 里的凭据已过期。请先在终端运行一次 grok，或在设置 → 官方账号里一键切换 CLI 登录。",
      action: accountsPage,
    });
  }

  /* ---- 网络 ---- */
  const proxy = input.proxy;
  add({ id: "proxy", group: "network", level: "info", title: proxy.mode === "env" ? `访问官方走环境变量里的代理（${proxy.address}）` : proxy.mode === "system" ? `访问官方走系统代理（${proxy.address}）` : "访问官方没有走代理（直连）", detail: proxy.mode === "direct" ? "需要代理的话，请打开系统代理或设置 HTTPS_PROXY 环境变量后重启 TokenPulse。" : undefined });
  for (const site of input.reach) {
    if (site.skipped) add({ id: `reach-${site.host}`, group: "network", level: "info", title: `没测 ${site.name}`, detail: "这一家设了出口 IP 白名单，现在的出口不在里面，不去连官方。", action: { label: "去出口监控", page: "egress" } });
    else if (site.ok) add({ id: `reach-${site.host}`, group: "network", level: "ok", title: `连得上 ${site.name}（${site.host}）`, detail: site.ms != null ? `用了 ${site.ms} 毫秒` : undefined });
    else add({ id: `reach-${site.host}`, group: "network", level: "bad", title: `连不上 ${site.name}（${site.host}）`, detail: `${site.error || "没有响应"}。额度查询、续期和走这一家的请求都会失败，检查一下代理。` });
  }
  const egress = input.egress;
  const blocked = egress.providers.filter((item) => item.blocked);
  for (const [i, item] of blocked.entries()) {
    add({ id: `egress-${i}`, group: "network", level: "warn", title: `${item.name} 的额度查询被出口规则拦下了`, detail: item.blocked === "probe_failed" ? "确认不了出口 IP，按规则没去问官方。" : `现在的出口 ${item.ip || ""}${item.region ? `（${item.region}）` : ""} 不在允许列表里。`, action: { label: "去出口监控", page: "egress" } });
  }
  if (!egress.enabled) add({ id: "egress", group: "network", level: "info", title: "出口监控没开", detail: "想确认请求从哪个 IP、哪个地区出去，可以在出口监控里打开。", action: { label: "去出口监控", page: "egress" } });
  else if (!blocked.length) {
    const seen = egress.providers.filter((item) => item.ip).map((item) => `${item.name} ${item.ip}${item.region ? `（${item.region}）` : ""}`);
    add({ id: "egress", group: "network", level: "ok", title: "出口符合你设的规则", detail: seen.length ? seen.join("；") : undefined });
  }

  /* ---- 数据 ---- */
  const data = input.data;
  if (!data.writable) add({ id: "data-write", group: "data", level: "bad", title: "数据目录写不进去", detail: `${data.dir}：${data.error || "没有写入权限"}。用量、额度历史和设置都存不下来。` });
  else add({ id: "data-write", group: "data", level: "ok", title: "数据目录可以正常写入", detail: data.dir });
  if (data.freeBytes != null && data.freeBytes < LOW_DISK) add({ id: "disk", group: "data", level: "warn", title: `数据目录所在的磁盘只剩 ${mb(data.freeBytes)}`, detail: "空间不够时用量记录可能写坏，建议清理一下。" });
  if (data.tmpFiles) add({ id: "tmp", group: "data", level: "info", title: `数据目录里有 ${data.tmpFiles} 个没清掉的临时文件（共 ${mb(data.tmpBytes)}）`, detail: "是以前写文件时中断留下的，不影响使用，可以手动删掉（文件名以 .tmp 结尾）。" });

  const summary: Record<HealthLevel, number> = { ok: 0, info: 0, warn: 0, bad: 0 };
  for (const item of items) summary[item.level] += 1;
  return { at: input.now, ms, items, summary };
}
