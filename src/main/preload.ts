import { contextBridge, ipcRenderer } from "electron";

/**
 * 渲染进程唯一的对外口子。只暴露这几个方法 —— 没有 nodeIntegration，
 * 界面碰不到文件系统，也就不用担心图表库之类的东西乱来。
 */
/*
 * 新手引导的演示模式：打开后，读数据的几个方法（快照、模型换算、请求流水）改走演示进程（main/demo.ts），
 * 主进程推过来的真实快照先不交给界面；会改数据的操作一律拒绝。关掉后界面重新读一次真实快照。
 */
let demo = false;
const blocked = () => Promise.reject(new Error("演示数据不能修改"));
const mutate = (channel: string, ...args: unknown[]) => (demo ? blocked() : ipcRenderer.invoke(channel, ...args));

contextBridge.exposeInMainWorld("tokenpulse", {
  /** 打开演示模式并返回演示快照；关掉时结束演示进程。 */
  demo: (on: boolean) => {
    const next = Boolean(on);
    demo = next;
    if (!next) return ipcRenderer.invoke("demo:end");
    return ipcRenderer.invoke("demo:snapshot").catch((error) => {
      demo = false;
      throw error;
    });
  },
  isDemo: () => demo,
  /** DeepSeek 余额监控（0.3.42）。API Key 只往主进程送，不会再读回来。 */
  deepseekBalance: {
    state: () => ipcRenderer.invoke("deepseek-balance:state"),
    add: (value: unknown) => mutate("deepseek-balance:add", value),
    update: (id: string, value: unknown) => mutate("deepseek-balance:update", id, value),
    remove: (id: string) => mutate("deepseek-balance:remove", id),
    refresh: (id: string) => mutate("deepseek-balance:refresh", id),
    refreshAll: () => mutate("deepseek-balance:refresh-all"),
    reorder: (ids: string[]) => mutate("deepseek-balance:reorder", ids),
    /** 账号页的分析：消耗、预测、模型换算；时间线和速度各一个。 */
    insight: (id: string) => ipcRenderer.invoke("deepseek-balance:insight", id),
    timeline: (query: unknown) => ipcRenderer.invoke("deepseek-balance:timeline", query),
    speed: (days: number) => ipcRenderer.invoke("deepseek-balance:speed", days),
    mark: (value: unknown) => mutate("deepseek-balance:mark", value),
    onState: (handler: (state: unknown) => void) => {
      const listener = (_event: unknown, state: unknown) => { if (!demo) handler(state); };
      ipcRenderer.on("deepseek-balance-state", listener);
      return () => ipcRenderer.off("deepseek-balance-state", listener);
    },
  },
  /** Google Antigravity 的多账号与本机额度监控，见 main/antigravity-quota.ts。凭据不传到渲染进程。 */
  antigravityQuota: {
    state: () => ipcRenderer.invoke("antigravity-quota:state"),
    refresh: (accountId?: string) => mutate("antigravity-quota:refresh", accountId),
    timeline: (query?: unknown) => ipcRenderer.invoke("antigravity-quota:timeline", query),
    speed: (days: number, accountId?: string) => ipcRenderer.invoke("antigravity-quota:speed", days, accountId),
    accounts: () => ipcRenderer.invoke("antigravity-accounts:list"),
    login: (replaceId?: string) => mutate("antigravity-accounts:login", replaceId),
    addLocal: () => mutate("antigravity-accounts:add-local"),
    switchLocal: (id: string) => mutate("antigravity-accounts:switch-local", id),
    manage: (action: "remove" | "purge" | "restore" | "rename" | "share-mode", id: string, value?: string) =>
      mutate("antigravity-accounts:manage", action, id, value),
    reorder: (ids: string[]) => mutate("antigravity-accounts:reorder", ids),
    onState: (handler: (state: unknown) => void) => {
      const listener = (_event: unknown, state: unknown) => { if (!demo) handler(state); };
      ipcRenderer.on("antigravity-quota-state", listener);
      return () => ipcRenderer.off("antigravity-quota-state", listener);
    },
  },
  /** pi OAuth 账号只读识别与本地别名管理（绝不改写 ~/.pi/agent/auth.json，也不暴露任何凭据）。 */
  piAccounts: {
    list: () => ipcRenderer.invoke("pi-accounts:list"),
    sync: () => mutate("pi-accounts:sync"),
    manage: (action: "rename" | "remove", id: string, value?: string) => mutate("pi-accounts:manage", action, id, value),
    onChanged: (handler: (status: unknown) => void) => {
      const listener = (_event: unknown, status: unknown) => { if (!demo) handler(status); };
      ipcRenderer.on("pi-accounts-changed", listener);
      return () => ipcRenderer.off("pi-accounts-changed", listener);
    },
  },
  /** 额度详情的号池页（0.3.44）：汇总、时间线、速度。只读。 */
  poolInsight: {
    summary: (id: string) => ipcRenderer.invoke("pool-insight:summary", id),
    timeline: (query: unknown) => ipcRenderer.invoke("pool-insight:timeline", query),
    speed: (id: string, days: number) => ipcRenderer.invoke("pool-insight:speed", id, days),
  },
  /** tokens.ci 自动上传（0.3.38）。演示模式下会改东西的操作一律拒绝。 */
  tokensCi: {
    state: () => ipcRenderer.invoke("tokens-ci:state"),
    save: (value: unknown) => mutate("tokens-ci:save", value),
    check: () => mutate("tokens-ci:check"),
    useLatest: () => mutate("tokens-ci:use-latest"),
    upload: () => mutate("tokens-ci:upload"),
    preview: () => mutate("tokens-ci:preview"),
    login: (privacy: string) => mutate("tokens-ci:login", privacy),
    cancel: () => mutate("tokens-ci:cancel"),
    clearLogin: () => mutate("tokens-ci:clear-login"),
    clearPreview: () => mutate("tokens-ci:clear-preview"),
    resume: () => mutate("tokens-ci:resume"),
    open: (url: string) => ipcRenderer.invoke("tokens-ci:open", url),
    onState: (handler: (state: unknown) => void) => {
      const listener = (_event: unknown, state: unknown) => { if (!demo) handler(state); };
      ipcRenderer.on("tokens-ci-state", listener);
      return () => ipcRenderer.off("tokens-ci-state", listener);
    },
  },
  egressState: () => ipcRenderer.invoke("egress:state"),
  saveEgress: (config: unknown) => mutate("egress:save", config),
  checkEgress: () => mutate("egress:check"),
  clearEgressHistory: () => mutate("egress:clear"),
  /** 出口 IP 的归属 / 风险重新查一次（同一个 IP 一分钟一次）。 */
  refreshEgressIntel: (ip: string) => mutate("egress:intel", ip),
  onEgressState: (handler: (state: unknown) => void) => {
    const listener = (_event: unknown, state: unknown) => { if (!demo) handler(state); };
    ipcRenderer.on("egress-state", listener);
    return () => ipcRenderer.off("egress-state", listener);
  },
  snapshot: () => ipcRenderer.invoke(demo ? "demo:snapshot" : "snapshot"),
  refresh: () => ipcRenderer.invoke(demo ? "demo:snapshot" : "refresh"),
  readPrefs: () => ipcRenderer.invoke("prefs:read"),
  writePrefs: (patch: Record<string, unknown>) => ipcRenderer.invoke("prefs:write", patch),
  officialAccounts: () => ipcRenderer.invoke("accounts:list"),
  loginOfficialAccount: (kind: string, replaceId?: string) => mutate("accounts:login", kind, replaceId),
  /** 添加本机 CLI 已经登录的账号（0.3.18）：不保存凭据，每次现读 CLI 的登录。 */
  addCliAccount: (kind: string) => mutate("accounts:add-cli", kind),
  /** 账号管理：remove 隐藏 / 普通删除，purge 完全删除 TokenPulse 记录，restore 恢复，rename 改名。 */
  manageOfficialAccount: (action: "remove" | "purge" | "restore" | "rename", id: string, alias?: string) => mutate("accounts:manage", action, id, alias),
  /** 分享卡片（0.3.51）：月报 / 周报 / 里程碑的数据，画成 PNG（data URL），保存、复制。 */
  share: {
    month: (month?: string) => demo ? blocked() : ipcRenderer.invoke("share:month", month),
    week: (week?: string) => demo ? blocked() : ipcRenderer.invoke("share:week", week),
    milestones: () => demo ? blocked() : ipcRenderer.invoke("share:milestones"),
    render: (kind: "month" | "week" | "milestone", data: unknown, options?: Record<string, unknown>) => demo ? blocked() : ipcRenderer.invoke("share:render", kind, data, options),
    save: (dataUrl: string, name: string) => demo ? blocked() : ipcRenderer.invoke("share:save", dataUrl, name),
    copy: (dataUrl: string) => demo ? blocked() : ipcRenderer.invoke("share:copy", dataUrl),
  },
  /** 一键把 CLI 的登录切到这个账号（0.3.49）。 */
  switchCliAccount: (id: string) => mutate("accounts:switch-cli", id),
  /** 拖拽排序：这一家账号的新顺序。 */
  reorderOfficialAccounts: (kind: string, ids: string[]) => mutate("accounts:reorder", kind, ids),
  openDataDir: () => ipcRenderer.invoke("open-data-dir"),
  /** 统一运行日志（logs/tokenpulse.log，含登录过程）：在文件夹里选中它；还没有日志时打开数据目录、返回 false。 */
  openLog: () => ipcRenderer.invoke("open-log"),
  /** 版本号从 package.json 来，界面上不再手写（以前每次发版都要记得改 index.html）。 */
  version: () => ipcRenderer.invoke("app:version"),
  agentOpenRouteLog: () => ipcRenderer.invoke("agent:open-route-log"),
  agentRouteLog: (query: { limit?: number; before?: number; cursor?: string; total?: boolean }) => ipcRenderer.invoke("agent:route-log", query),
  /* 托盘小面板（tray-panel.html） */
  trayPanelData: () => ipcRenderer.invoke("tray-panel:data"),
  trayPanelSize: (height: number) => ipcRenderer.send("tray-panel:size", height),
  trayPanelAction: (action: "open" | "refresh" | "quit" | "close") => ipcRenderer.send("tray-panel:action", action),
  trayPanelActivate: (id: string) => ipcRenderer.send("tray-panel:activate", id),
  onTrayPanel: (handler: (data: unknown) => void) => {
    const listener = (_event: unknown, data: unknown) => handler(data);
    ipcRenderer.on("tray-panel", listener);
    return () => ipcRenderer.off("tray-panel", listener);
  },
  /** 桌宠（0.3.61）：宠物窗口（desk-pet.html）、点开的对话气泡（desk-pet-bubble.html）和「桌宠」设置页。 */
  deskPet: {
    ready: () => ipcRenderer.invoke("desk-pet:ready"),
    hit: (on: boolean) => ipcRenderer.send("desk-pet:hit", on === true),
    /** grip：拖动开始时宠物想被拎着的地方（舞台里的比例坐标 0..1，可略超出），没有就按住哪里拎哪里。 */
    drag: (phase: "start" | "end", grip?: { x: number; y: number } | null) => ipcRenderer.send("desk-pet:drag", phase, grip ?? null),
    head: (x: number | null, y: number | null) => ipcRenderer.send("desk-pet:head", x, y),
    click: () => ipcRenderer.send("desk-pet:click"),
    menu: () => ipcRenderer.send("desk-pet:menu"),
    onState: (handler: (view: unknown) => void) => { const listener = (_event: unknown, view: unknown) => handler(view); ipcRenderer.on("desk-pet-state", listener); return () => ipcRenderer.off("desk-pet-state", listener); },
    onEvent: (handler: (event: unknown) => void) => { const listener = (_event: unknown, value: unknown) => handler(value); ipcRenderer.on("desk-pet-event", listener); return () => ipcRenderer.off("desk-pet-event", listener); },
    onPack: (handler: (pack: unknown) => void) => { const listener = (_event: unknown, pack: unknown) => handler(pack); ipcRenderer.on("desk-pet-pack", listener); return () => ipcRenderer.off("desk-pet-pack", listener); },
    onDeskPack: (handler: (deskPack: unknown) => void) => { const listener = (_event: unknown, deskPack: unknown) => handler(deskPack); ipcRenderer.on("desk-pet-desk-pack", listener); return () => ipcRenderer.off("desk-pet-desk-pack", listener); },
    onIdle: (handler: (seconds: number) => void) => { const listener = (_event: unknown, seconds: number) => handler(Number(seconds) || 0); ipcRenderer.on("desk-pet-idle", listener); return () => ipcRenderer.off("desk-pet-idle", listener); },
    onCursor: (handler: (rel: { x: number; y: number; cx?: number; cy?: number; mx?: number; my?: number }) => void) => { const listener = (_event: unknown, rel: { x: number; y: number; cx?: number; cy?: number; mx?: number; my?: number }) => handler(rel); ipcRenderer.on("desk-pet-cursor", listener); return () => ipcRenderer.off("desk-pet-cursor", listener); },
    onInput: (handler: (input: unknown) => void) => { const listener = (_event: unknown, input: unknown) => handler(input); ipcRenderer.on("desk-pet-input", listener); return () => ipcRenderer.off("desk-pet-input", listener); },
    onPaused: (handler: (paused: boolean) => void) => { const listener = (_event: unknown, paused: unknown) => handler(paused === true); ipcRenderer.on("desk-pet-paused", listener); return () => ipcRenderer.off("desk-pet-paused", listener); },
    bubbleData: () => ipcRenderer.invoke("desk-pet:bubble-data"),
    bubbleSize: (width: number, height: number) => ipcRenderer.send("desk-pet:bubble-size", width, height),
    bubbleAction: (action: "close" | "sessions", value?: string) => ipcRenderer.send("desk-pet:bubble-action", action, value),
    onBubble: (handler: (data: unknown) => void) => { const listener = (_event: unknown, data: unknown) => handler(data); ipcRenderer.on("desk-pet-bubble", listener); return () => ipcRenderer.off("desk-pet-bubble", listener); },
    status: () => ipcRenderer.invoke("desk-pet:status"),
    accounts: () => ipcRenderer.invoke("desk-pet:accounts"),
    packs: () => ipcRenderer.invoke("desk-pet:packs"),
    packImages: (id: string) => ipcRenderer.invoke("desk-pet:pack-images", id),
    importPack: () => (demo ? blocked() : ipcRenderer.invoke("desk-pet:import-pack")),
    removePack: (id: string) => (demo ? blocked() : ipcRenderer.invoke("desk-pet:remove-pack", id)),
    live2dData: (id: string, outfitId?: string, opts?: unknown) => ipcRenderer.invoke("desk-pet:live2d-data", id, outfitId, opts),
    live2dClip: (id: string, relPath: string, outfitId?: string) => ipcRenderer.invoke("desk-pet:live2d-clip", id, relPath, outfitId),
    outfits: (petId: string) => ipcRenderer.invoke("desk-pet:outfits", petId),
    importOutfit: (petId: string) => (demo ? blocked() : ipcRenderer.invoke("desk-pet:import-outfit", petId)),
    removeOutfit: (petId: string, outfitId: string) => (demo ? blocked() : ipcRenderer.invoke("desk-pet:remove-outfit", petId, outfitId)),
    live2dCoreStatus: () => ipcRenderer.invoke("desk-pet:live2d-core-status"),
    live2dCoreScript: (id?: string) => ipcRenderer.invoke("desk-pet:live2d-core-script", id),
    importLive2dCore: () => (demo ? blocked() : ipcRenderer.invoke("desk-pet:import-live2d-core")),
    removeLive2dCore: () => (demo ? blocked() : ipcRenderer.invoke("desk-pet:remove-live2d-core")),
    onLive2dCore: (handler: (status: unknown) => void) => { const listener = (_event: unknown, status: unknown) => handler(status); ipcRenderer.on("desk-pet-live2d-core", listener); return () => ipcRenderer.off("desk-pet-live2d-core", listener); },
    deskPacks: () => ipcRenderer.invoke("desk-pet:desk-packs"),
    deskPackData: (id: string) => ipcRenderer.invoke("desk-pet:desk-pack-data", id),
    importDeskPack: () => (demo ? blocked() : ipcRenderer.invoke("desk-pet:import-desk-pack")),
    removeDeskPack: (id: string) => (demo ? blocked() : ipcRenderer.invoke("desk-pet:remove-desk-pack", id)),
    resetPosition: () => mutate("desk-pet:reset-position"),
    /** 问题卡片（desk-pet-ask.html）：Agent 在问你的问题和选项。 */
    askData: () => ipcRenderer.invoke("desk-pet:ask-data"),
    askSize: (width: number, height: number) => ipcRenderer.send("desk-pet:ask-size", width, height),
    askAction: (action: "dismiss" | "dismiss-all" | "sessions", value?: string) => ipcRenderer.send("desk-pet:ask-action", action, value),
    onAsk: (handler: (data: unknown) => void) => { const listener = (_event: unknown, data: unknown) => handler(data); ipcRenderer.on("desk-pet-ask", listener); return () => ipcRenderer.off("desk-pet-ask", listener); },
    /** 换成自己音频的提示音。 */
    sounds: () => ipcRenderer.invoke("desk-pet:sounds"),
    soundData: (kind: string) => ipcRenderer.invoke("desk-pet:sound-data", kind),
    importSound: (kind: string) => (demo ? blocked() : ipcRenderer.invoke("desk-pet:import-sound", kind)),
    removeSound: (kind: string) => (demo ? blocked() : ipcRenderer.invoke("desk-pet:remove-sound", kind)),
    onChanged: (handler: () => void) => { const listener = () => handler(); ipcRenderer.on("desk-pet-changed", listener); return () => ipcRenderer.off("desk-pet-changed", listener); },
  },
  updateState: () => ipcRenderer.invoke("update:state"),
  checkForUpdates: () => ipcRenderer.invoke("update:check"),
  downloadUpdate: () => ipcRenderer.invoke("update:download"),
  downloadAndInstallUpdate: () => ipcRenderer.invoke("update:download-and-install"),
  snoozeUpdate: () => ipcRenderer.invoke("update:snooze"),
  dismissUpdate: (version?: string) => ipcRenderer.invoke("update:dismiss", version),
  installUpdate: () => ipcRenderer.invoke("update:install"),
  onUpdateState: (handler: (state: unknown) => void) => {
    const listener = (_event: unknown, state: unknown) => handler(state);
    ipcRenderer.on("update-state", listener);
    return () => ipcRenderer.off("update-state", listener);
  },
  /** 自绘标题栏的三个按钮（窗口是 frame: false）。 */
  windowMinimize: () => ipcRenderer.invoke("window:minimize"),
  windowToggleMaximize: () => ipcRenderer.invoke("window:toggle-maximize"),
  windowClose: () => ipcRenderer.invoke("window:close"),
  windowState: () => ipcRenderer.invoke("window:state"),
  onWindowState: (handler: (state: { maximized: boolean }) => void) => {
    const listener = (_event: unknown, state: { maximized: boolean }) => handler(state);
    ipcRenderer.on("window-state", listener);
    return () => ipcRenderer.off("window-state", listener);
  },
  onWindowAway: (handler: (away: boolean) => void) => {
    const listener = (_event: unknown, away: boolean) => handler(Boolean(away));
    ipcRenderer.on("window-away", listener);
    return () => ipcRenderer.off("window-away", listener);
  },
  trimMemory: () => ipcRenderer.invoke("memory:trim"),
  setTheme: (theme: "light" | "dark") => ipcRenderer.invoke("theme", theme),
  exportCsv: (content: string, kind?: "requests") => (demo ? blocked() : ipcRenderer.invoke("export-csv", content, kind)),
  /** 请求流水：按时间 / 工具 / 核验结论 / 关键词查询，分页返回，核验结论现算。 */
  modelCalibration: (query: unknown) => mutate("models:calibration", query),
  /** 「添加模型」的候选（知识库里这一家有单价的型号，带已知的思考等级）。 */
  modelCandidates: (kind: string) => ipcRenderer.invoke("models:candidates", kind),
  modelStudy: (query: unknown) => ipcRenderer.invoke(demo ? "demo:study" : "models:study", query),
  modelOffMachine: (value: unknown) => (demo ? blocked() : ipcRenderer.invoke("models:offmachine", value)),
  requests: (query: Record<string, unknown>) => ipcRenderer.invoke(demo ? "demo:requests" : "requests:query", query),
  /** 会话管理：列表、详情（只读本机 CLI 的会话文件）。 */
  sessions: () => ipcRenderer.invoke("sessions:list"),
  /** 0.3.55：体检。演示模式里不读真实状态。 */
  runHealthCheck: () => (demo ? Promise.resolve({ at: Date.now(), ms: 0, items: [], summary: { ok: 0, info: 0, warn: 0, bad: 0 } }) : ipcRenderer.invoke("health:run")),
  /** 0.3.55：会话全文搜索。 */
  searchSessions: (query: string, kind: string) => (demo ? Promise.resolve({ query, terms: [], hits: [], ms: 0, indexed: 0 }) : ipcRenderer.invoke("sessions:search", query, kind)),
  sessionDetail: (kind: string, id: string) => ipcRenderer.invoke("sessions:detail", kind, id),
  copySessionProject: (kind: string, id: string) => ipcRenderer.invoke("sessions:copy-project", kind, id),
  copyText: (text: string) => ipcRenderer.invoke("sessions:copy-text", text),
  openSessionTerminal: (kind: string, id: string) => mutate("sessions:terminal", kind, id),
  /** 复制继续命令前的准备（Antigravity 桌面端对话导入 CLI）。 */
  prepareSessionResume: (kind: string, id: string) => mutate("sessions:prepare-resume", kind, id),
  /** 新对话 / 新项目（0.3.16）：装了哪些 CLI、选文件夹、在文件夹里用某个 CLI 开新对话。 */
  sessionClis: () => ipcRenderer.invoke("sessions:clis"),
  pickProjectFolder: (start?: string) => (demo ? Promise.resolve(null) : ipcRenderer.invoke("sessions:pick-folder", start)),
  startSession: (kind: string, folder: string) => (demo ? blocked() : ipcRenderer.invoke("sessions:new", kind, folder)),
  deleteSession: (kind: string, id: string) => mutate("sessions:delete", kind, id),
  /** 模型知识库（型号单价和等价规则）：当前版本、上次检查；手动检查更新。 */
  knowledgeState: () => ipcRenderer.invoke("knowledge:state"),
  checkKnowledge: () => mutate("knowledge:check"),
  /** 立刻从 CC Switch 的库同步一次，返回新快照。 */
  syncCcSwitch: () => mutate("ccswitch:sync"),
  /** 供应商切换和本地路由。列表里的密钥已打码。 */
  /** Prism 桥（0.3.19）：随软件带的 Prism Bridge，装环境、登录、启动 / 停止、加成 Codex 供应商。 */
  prismState: () => ipcRenderer.invoke("prism:state"),
  prismInstall: () => mutate("prism:install"),
  prismLogin: () => mutate("prism:login"),
  prismStart: () => mutate("prism:start"),
  prismStop: () => mutate("prism:stop"),
  prismAutoStart: (on: boolean) => mutate("prism:auto-start", on),
  prismProvider: () => mutate("prism:provider"),
  prismFixProxy: () => mutate("prism:fix-proxy"),
  prismOpenLog: () => ipcRenderer.invoke("prism:open-log"),
  prismUsage: () => ipcRenderer.invoke("prism:usage"),
  prismRemove: () => mutate("prism:remove"),
  onPrism: (handler: (state: unknown) => void) => {
    const listener = (_event: unknown, state: unknown) => { if (!demo) handler(state); };
    ipcRenderer.on("prism-bridge", listener);
    return () => ipcRenderer.off("prism-bridge", listener);
  },
  agentState: () => ipcRenderer.invoke("agent:state"),
  agentSave: (input: unknown) => mutate("agent:save", input),
  agentDelete: (id: string) => mutate("agent:delete", id),
  agentActivate: (id: string) => mutate("agent:activate", id),
  agentProxy: (app: string, on: boolean) => mutate("agent:proxy", app, on),
  agentPass: (app: string, on: boolean) => mutate("agent:pass", app, on),
  agentPassSpeed: (days?: number) => ipcRenderer.invoke("agent:pass-speed", days),
  passSpeedAccount: (kind: string, account: string, days: number) => ipcRenderer.invoke("pass-speed:account", kind, account, days),
  passSpeedSeries: (days: number) => ipcRenderer.invoke("pass-speed:series", days),
  agentPort: (port: number) => mutate("agent:port", port),
  agentFailover: (id: string, on: boolean) => mutate("agent:failover", id, on),
  agentReorder: (app: string, ids: string[]) => mutate("agent:reorder", app, ids),
  agentImportCc: () => mutate("agent:import-cc"),
  agentImportLive: (app: string) => mutate("agent:import-live", app),
  agentCleanGrokResiduals: () => mutate("agent:clean-grok-residuals"),
  agentProbe: (id: string) => ipcRenderer.invoke("agent:probe", id),
  agentModels: (input: unknown) => ipcRenderer.invoke("agent:models", input),
  agentPoolModels: (input: unknown) => ipcRenderer.invoke("agent:pool-models", input),
  /** 确认预览过的改动（agentSave / agentActivate 等返回 confirm 时）。 */
  agentConfirm: (token: string) => mutate("agent:confirm", token),
  agentBackups: () => ipcRenderer.invoke("agent:backups"),
  agentRestore: (kind: "history" | "original", id: string) => mutate("agent:restore", kind, id),
  agentReadOnly: (on: boolean) => mutate("agent:readonly", on),
  /** 工具配置被改走了（0.3.10）：现在的情况，和之后新出现的。 */
  agentDriftNow: () => ipcRenderer.invoke("agent:drift"),
  /** 启动时自动修复了什么（0.3.15）：只返回一次。 */
  agentStartupNotice: () => (demo ? Promise.resolve("") : ipcRenderer.invoke("agent:startup-notice")),
  onAgentDrift: (handler: (drifts: unknown) => void) => {
    const listener = (_event: unknown, drifts: unknown) => { if (!demo) handler(drifts); };
    ipcRenderer.on("agent-drift", listener);
    return () => ipcRenderer.off("agent-drift", listener);
  },
  /** 托盘里点了切换：交给供应商页走确认流程。 */
  onAgentActivateRequest: (handler: (id: string) => void) => {
    const listener = (_event: unknown, id: string) => handler(id);
    ipcRenderer.on("agent-activate-request", listener);
    return () => ipcRenderer.off("agent-activate-request", listener);
  },
  onAgentSwitch: (handler: (state: unknown) => void) => {
    const listener = (_event: unknown, state: unknown) => { if (!demo) handler(state); };
    ipcRenderer.on("agent-switch", listener);
    return () => ipcRenderer.off("agent-switch", listener);
  },
  /** 主进程让界面跳到某一页（点了型号不一致的通知）。 */
  onOpenPage: (handler: (target: { page: string; status?: string; tab?: string; pick?: string }) => void) => {
    const listener = (_event: unknown, target: { page: string; status?: string; tab?: string; pick?: string }) => handler(target);
    ipcRenderer.on("open-page", listener);
    return () => ipcRenderer.off("open-page", listener);
  },
  /** 0.3.55：自动切换了 CLI 登录（或者没有能切的号）。设置开着时刷新账号列表。 */
  onCliAutoSwitch: (handler: (events: unknown) => void) => {
    const listener = (_event: unknown, events: unknown) => { if (!demo) handler(events); };
    ipcRenderer.on("cli-auto-switch", listener);
    return () => ipcRenderer.off("cli-auto-switch", listener);
  },
  onError: (handler: (message: string) => void) => {
    const listener = (_event: unknown, message: string) => handler(message);
    ipcRenderer.on("refresh-error", listener);
    return () => ipcRenderer.off("refresh-error", listener);
  },
  /** 手动刷新成功：本机用量已更新，并说明官方额度变了什么。 */
  onRefreshOk: (handler: (message: string) => void) => {
    const listener = (_event: unknown, message: string) => handler(message);
    ipcRenderer.on("refresh-ok", listener);
    return () => ipcRenderer.off("refresh-ok", listener);
  },
  /** 额度这次没问到（还不是登录失效）：黄色提醒，不是红色。 */
  onRefreshWarn: (handler: (message: string) => void) => {
    const listener = (_event: unknown, message: string) => handler(message);
    ipcRenderer.on("refresh-warn", listener);
    return () => ipcRenderer.off("refresh-warn", listener);
  },
  /** 主进程每轮刷新完会主动推一份，界面不用自己轮询。 */
  onSnapshot: (handler: (snapshot: unknown) => void) => {
    // 演示期间真实快照不交给界面（演示结束后界面会自己重读一次）
    const listener = (_event: unknown, snapshot: unknown) => { if (!demo) handler(snapshot); };
    ipcRenderer.on("snapshot", listener);
    return () => ipcRenderer.off("snapshot", listener);
  },
});
