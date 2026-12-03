'use strict';
const api = window.tokenpulse;
const D = window.PulseData;
const BRAND = window.PulseBrand;
const $ = id => document.getElementById(id);
/** 日期格式跟着界面语言走。 */
function dateLocale() { return window.PulseI18n?.lang() === 'en' ? 'en-US' : 'zh-CN'; }
const META = {
  chatgpt: { name: 'ChatGPT', brand: 'openai', source: 'Codex CLI' },
  claude: { name: 'Claude', brand: 'claude', source: 'Claude Code' },
  grok: { name: 'Grok', brand: 'grok', source: 'Grok Build' }
};
const OAUTH_META = {
  chatgpt: { name: 'ChatGPT', brand: 'openai' },
  claude: { name: 'Claude', brand: 'claude' },
  grok: { name: 'Grok', brand: 'grok' },
  antigravity: { name: 'Antigravity', brand: 'antigravity' },
  pi: { name: 'pi', brand: 'pi' }
};
const PI_FALLBACK_ACCOUNT_LABELS = new Set([
  'Google AI Plan 账号',
  'Anthropic 账号',
  'OpenAI Codex 账号',
  'OpenAI ChatGPT 账号',
  'xAI 账号',
  'GitHub Copilot 账号',
  'Kimi Code 账号',
  'Meta 账号',
]);
const BRAND_OF_SOURCE = { 'Claude Code': 'claude', 'Codex CLI': 'openai', 'Grok Build': 'grok', 'DeepSeek Harness': 'deepseek', pi: 'pi', Antigravity: 'antigravity',
  // CC Switch 导入的工具（core/cc-switch.ts 的 CC_SOURCES），图标来自 lobe-icons；认不出的还是首字母
  'Gemini CLI': 'geminicli', OpenCode: 'opencode', Hermes: 'hermes', 'Copilot CLI': 'githubcopilot' };
const HEALTH = { good: '节奏正常', warning: '用量偏高', serious: '重置前压力较高', critical: '当前窗口紧张', unknown: '暂无数据' };
const state = { page: 'overview', days: 30, follow: false, capWindow: 'week', capMetric: 'tokens', source: 'all', metric: 'tokens', chartStyle: 'bar', account: 'chatgpt', from: '', to: '', fromTime: '00:00', toTime: '23:59', since: undefined, until: undefined, search: '', sort: 'day', tablePage: 0, reqStatus: 'all', reqSearch: '', reqSort: 'time', reqPage: 0, reqAccount: '', reqSession: '', reqSessionLabel: '', models: [], project: '', channel: 'all', usageView: 'requests' };
const RING = 2 * Math.PI * 44;
const INNER_RING = 2 * Math.PI * 34;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
let current = null;
let analysis = null;
let filteredRecords = [];
let lastFocus = null;
/** 外观模式：light / dark / system。存模式而不是最终颜色 —— 选「跟随系统」后，Windows 一切换深浅这边就要跟着变。 */
const THEME_KEY = 'tokenpulse-theme';
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
let themeMode = 'light';
try { const stored = localStorage.getItem(THEME_KEY); if (['light', 'dark', 'system'].includes(stored)) themeMode = stored; } catch {}
const SIDEBAR_KEY = 'tokenpulse-sidebar';
const narrowSidebar = window.matchMedia('(max-width: 1100px)');
let sidebarMode = '';
try { const stored = localStorage.getItem(SIDEBAR_KEY); if (['collapsed', 'expanded'].includes(stored)) sidebarMode = stored; } catch {}
function applySidebar() {
  const collapsed = sidebarMode ? sidebarMode === 'collapsed' : narrowSidebar.matches;
  document.documentElement.dataset.sidebar = collapsed ? 'collapsed' : 'expanded';
  const button = $('sidebar-toggle'), label = collapsed ? '展开侧栏' : '收起侧栏';
  button.setAttribute('aria-expanded', String(!collapsed));
  button.setAttribute('aria-label', label);
  button.title = label;
  button.querySelector('.nav-label').textContent = label;
  button.querySelector('use').setAttribute('href', collapsed ? '#i-sidebar-expand' : '#i-sidebar-collapse');
  requestAnimationFrame(() => { moveIndicator(); syncSegs(); layoutAccountTabBar(); });
}

// FLIP translations preserve readable text; the background alone scales.
// Read the current visual positions before cancelling so a reversal stays continuous.
const sidebarAnimations = new Set();
const sidebarGhosts = new Set();
function stopSidebarMotion() {
  for (const animation of sidebarAnimations) animation.cancel();
  sidebarAnimations.clear();
  for (const ghost of sidebarGhosts) ghost.remove();
  sidebarGhosts.clear();
}
function transitionSidebar(animate) {
  const sidebar = $('sidebar'), workspace = document.querySelector('.workspace');
  const moving = [workspace, ...sidebar.querySelectorAll('.brand-mark, .nav-item > .icon')];
  const positions = moving.map(node => node.getBoundingClientRect());
  const surfaces = [sidebar, document.querySelector('.titlebar')];
  const transforms = surfaces.map(node => getComputedStyle(node, '::before').transform);
  const labels = [...document.querySelectorAll('.brand-text, .nav-caption, .nav-label, .version, .titlebar-name, .layout-edit-label')];
  const visibleLabels = labels.filter(node => node.getClientRects().length).map(node => ({
    node, rect: node.getBoundingClientRect(), font: getComputedStyle(node).font,
    color: getComputedStyle(node).color, opacity: getComputedStyle(node).opacity
  }));
  stopSidebarMotion();
  keepScroll(applySidebar);
  if (!animate || reducedMotion.matches) return;
  const options = { duration: 220, easing: getComputedStyle(document.documentElement).getPropertyValue('--ease').trim() };
  const run = (node, frames, extra = {}, cleanup = () => {}) => {
    const animation = node.animate(frames, { ...options, ...extra });
    sidebarAnimations.add(animation);
    animation.finished.catch(() => {}).finally(() => { sidebarAnimations.delete(animation); cleanup(); });
  };
  moving.forEach((node, i) => {
    const rect = node.getBoundingClientRect(), dx = positions[i].left - rect.left, dy = positions[i].top - rect.top;
    if (dx || dy) run(node, [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }]);
  });
  surfaces.forEach((node, i) => run(node, [
    { transform: transforms[i] }, { transform: getComputedStyle(node, '::before').transform }
  ], { pseudoElement: '::before' }));
  for (const node of labels.filter(node => node.getClientRects().length)) {
    const before = visibleLabels.find(item => item.node === node);
    run(node, [{ opacity: before?.opacity || 0 }, { opacity: 1 }]);
  }
  for (const { node, rect, font, color, opacity } of visibleLabels) {
    if (node.getClientRects().length) continue;
    const ghost = node.cloneNode(true);
    const originalChildren = node.querySelectorAll('*');
    ghost.querySelectorAll('*').forEach((child, i) => {
      const style = getComputedStyle(originalChildren[i]);
      Object.assign(child.style, { font: style.font, color: style.color, display: style.display, marginTop: style.marginTop });
    });
    ghost.removeAttribute('id');
    ghost.querySelectorAll('[id]').forEach(child => child.removeAttribute('id'));
    ghost.className = 'sidebar-label-ghost';
    ghost.setAttribute('aria-hidden', 'true');
    ghost.inert = true;
    Object.assign(ghost.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`, margin: '0', font, color });
    document.body.append(ghost); sidebarGhosts.add(ghost);
    run(ghost, [{ opacity }, { opacity: 0 }], { duration: 160 }, () => { ghost.remove(); sidebarGhosts.delete(ghost); });
  }
}
reducedMotion.addEventListener('change', stopSidebarMotion);
window.addEventListener('pagehide', stopSidebarMotion);

/* ---------------- DOM 小工具 ---------------- */

function applyInlineStyle(node, value) {
  if (value == null) return;
  if (typeof value === 'object') {
    for (const [prop, val] of Object.entries(value)) {
      if (val == null || val === '') continue;
      if (prop.startsWith('--') || prop.includes('-')) node.style.setProperty(prop, String(val));
      else node.style[prop] = String(val);
    }
    return;
  }
  for (const part of String(value).split(';')) {
    const colon = part.indexOf(':');
    if (colon <= 0) continue;
    const prop = part.slice(0, colon).trim();
    const val = part.slice(colon + 1).trim();
    if (prop && val) node.style.setProperty(prop, val);
  }
}
function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null) continue;
    if (key === 'text') node.textContent = value;
    else if (key === 'class') node.className = value;
    else if (key === 'style') applyInlineStyle(node, value);
    else node.setAttribute(key, String(value));
  }
  for (const child of [].concat(children)) if (child != null) node.append(child);
  return node;
}
function svg(tag, attrs = {}) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null) continue;
    if (key === 'style') applyInlineStyle(node, value);
    else node.setAttribute(key, String(value));
  }
  return node;
}
function icon(name, cls = 'icon') {
  const node = svg('svg', { class: cls, 'aria-hidden': 'true' });
  node.append(svg('use', { href: '#i-' + name }));
  return node;
}
/**
 * 带圆圈问号 / 感叹号的说明（iconName = 'notice' | 'help'）：平时只占一个小图标，鼠标悬停、聚焦或点击时弹出说明。
 * 浮层打开时挂到 body 上、用 fixed 定位（卡片的 overflow / 后面面板的层级都挡不住它），关上再放回图标旁边。
 * 遵循 WCAG 1.4.13（可悬停、可按 Esc 关、焦点移开自动关闭、不把焦点强行拉进浮层）。
 */
function infoTip(content, label = '说明', cls = '', iconName = 'notice') {
  const body = typeof content === 'string'
    ? content.split('\n').filter(Boolean).map(line => el('span', { class: 'info-tip-line', text: line }))
    : content;
  const pop = el('span', { class: 'info-tip-pop', role: 'tooltip' }, body);
  const kindCls = iconName === 'help' ? 'is-help' : 'is-notice';
  const button = el('button', { type: 'button', class: `info-tip-btn ${kindCls}`, 'aria-label': label, 'aria-expanded': 'false' }, [icon(iconName)]);
  const tip = el('span', { class: ('info-tip ' + kindCls + ' ' + cls).trim() }, [button, pop]);
  let timer = 0, watch = null, pinned = false;
  const place = () => {
    const r = button.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight, gap = 8;
    const left = Math.min(Math.max(12, r.left + r.width / 2 - w / 2), window.innerWidth - w - 12);
    const below = r.bottom + gap + h <= window.innerHeight - 12;
    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(below ? r.bottom + gap : r.top - gap - h) + 'px';
  };
  const onDocDown = e => {
    if (!tip.contains(e.target) && !pop.contains(e.target)) { pinned = false; close(); }
  };
  const open = () => {
    clearTimeout(timer);
    if (pop.classList.contains('open') || !tip.isConnected) return;
    document.body.append(pop);
    pop.classList.add('open');
    button.setAttribute('aria-expanded', 'true');
    place();
    window.addEventListener('scroll', close, true);
    document.addEventListener('pointerdown', onDocDown, true);
    // 打开期间定时重画把图标换掉了：浮层跟着收掉，不留在 body 上
    watch = new MutationObserver(() => { if (!tip.isConnected) close(); });
    watch.observe(document.body, { childList: true, subtree: true });
  };
  function close() {
    clearTimeout(timer);
    pinned = false;
    pop.classList.remove('open');
    button.setAttribute('aria-expanded', 'false');
    window.removeEventListener('scroll', close, true);
    document.removeEventListener('pointerdown', onDocDown, true);
    watch?.disconnect(); watch = null;
    if (tip.isConnected) tip.append(pop); else pop.remove();
  }
  const later = () => {
    if (pinned) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!pinned && !tip.matches(':hover') && !pop.matches(':hover') && !tip.contains(document.activeElement) && !pop.contains(document.activeElement)) close();
    }, 140);
  };
  let suppressFocusOpen = false;
  tip.addEventListener('mouseenter', open); tip.addEventListener('mouseleave', later);
  pop.addEventListener('mouseenter', () => clearTimeout(timer)); pop.addEventListener('mouseleave', later);
  button.addEventListener('focus', () => { if (!suppressFocusOpen) open(); });
  button.addEventListener('click', e => {
    e.stopPropagation();
    if (pinned && pop.classList.contains('open')) { close(); }
    else { pinned = true; open(); }
  });
  tip.addEventListener('focusout', later); pop.addEventListener('focusout', later);
  const onKey = e => { if (e.key === 'Escape' && pop.classList.contains('open')) { e.stopPropagation(); suppressFocusOpen = true; close(); button.focus(); suppressFocusOpen = false; } };
  tip.addEventListener('keydown', onKey); pop.addEventListener('keydown', onKey);
  return tip;
}
function hydrateInlineTips(root = document) {
  for (const node of root.querySelectorAll('[data-tip]')) {
    if (node.dataset.tipMounted) continue;
    node.dataset.tipMounted = '1';
    const text = node.dataset.tip;
    if (!text) continue;
    const label = node.dataset.tipLabel || '说明';
    const iconName = node.dataset.tipIcon === 'notice' ? 'notice' : 'help';
    node.append(infoTip(text, label, '', iconName));
  }
}
/** 官方品牌图标：有自带颜色的路径保留原色（Claude 橙），其余跟随 currentColor。 */
function brandSvg(brand) {
  const spec = BRAND[brand];
  const node = svg('svg', { class: 'brand-svg', viewBox: '0 0 24 24', 'aria-hidden': 'true' });
  if (!spec) return node;
  if (spec.rule) node.setAttribute('fill-rule', spec.rule);
  for (const path of spec.paths) node.append(svg('path', path.fill ? { d: path.d, fill: path.fill } : { d: path.d }));
  return node;
}
function avatar(kind, extra = '') {
  const brand = META[kind]?.brand || kind;
  return el('span', { class: `account-avatar ${kind} ${extra}`.trim(), 'aria-hidden': true }, [brandSvg(brand)]);
}
/** 没有官方图标的来源（CC Switch 导入的、BRAND_OF_SOURCE 里没有的工具）用首字母。 */
function letterMark(source) { return el('b', { class: 'letter-mark', text: String(source || '?').trim().charAt(0).toUpperCase() }); }
function sourceLogo(source) {
  const brand = BRAND_OF_SOURCE[source];
  return el('span', { class: 'account-avatar source-logo ' + (brand === 'claude' ? 'claude' : ''), 'aria-hidden': true }, [brand ? brandSvg(brand) : letterMark(source)]);
}
function miniLogo(source) {
  const brand = BRAND_OF_SOURCE[source];
  return el('span', { class: 'mini-logo', 'aria-hidden': true }, [brand ? brandSvg(brand) : letterMark(source)]);
}

function poolOf(kind) { return current?.pools?.find(pool => pool.kind === kind); }
function poolAccountName(account) { return account?.displayName || account?.accountLabel || "未命名账号"; }
function poolQuotaText(account) {
  if (!account) return "";
  if (!account.reporting) return "暂无额度数据";
  if (account.exhausted) return "额度已用完";
  // 0.3.49：同一家登记了几个账号只是一起展示额度，不是号池，不写顺位 / 下一个 / 排队
  return `剩余 ${account.limitingLeft.toFixed(1)}%`;
}
/** 设置页的官方账号列表。数据来自主进程，不含任何凭据。 */
function renderOfficialAccounts(statuses = []) {
  const host = $('official-accounts');
  host.replaceChildren(...statuses.map(status => {
    const meta = OAUTH_META[status.kind] || { name: status.kind };
    const pool = poolOf(status.kind);
    const poolById = new Map((pool?.accounts || []).map(account => [account.accountId, account]));
    const visibleCount = status.accounts.filter(account => !account.hidden).length;
    const poolSummary = visibleCount > 1 ? el('span', { class: 'oauth-pool-summary', text: pool?.week.reporting ? `${visibleCount} 个账号 · 周池剩余 ${pool.week.remainingPoints.toFixed(1)}%` : `${visibleCount} 个账号 · 用完再换` }) : null;
    const add = status.installed
      ? el('button', { class: 'btn btn-accent', 'data-account-action': 'add', 'data-account-kind': status.kind, 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, [icon('plus'), '添加账号'])
      : el('span', { class: 'oauth-card-state', text: '未检测到官方 CLI' });
    const sortable = status.accounts.length > 1;
    const rows = status.accounts.map(account => {
      const email = account.email || account.label;
      const name = account.alias || email;
      const pooled = poolById.get(account.id);
      const quotaText = !account.hidden && pooled ? poolQuotaText(pooled) : "";
      const cliName = { claude: 'Claude Code', chatgpt: 'Codex', grok: 'Grok CLI' }[status.kind] || 'CLI';
      const state = account.hidden ? '已隐藏'
        : account.needsLogin ? '需重新登录'
        : account.waitCli ? '等 CLI 续期'
        : !account.usable ? (account.autoRenew ? '等待自动续期' : '凭据已过期')
        : account.inCli ? 'CLI 当前登录' : '本软件已保存';
      // 0.3.54：说清楚为什么是这个状态（续期被拒的原因只有状态码和错误类型，没有凭据）
      const stateTitle = account.hidden ? ''
        : account.needsLogin ? (account.inCli ? `官方拒绝了续期，请在 ${cliName} 里重新登录` : '官方拒绝了续期，请点「重新授权」') + (account.renewError ? `（${account.renewError}）` : '')
        : account.waitCli ? `登录在 ${cliName} 里，凭据过期了。${cliName} 没在运行时 TokenPulse 会替它续期；正在运行时等它下次发请求自己续上，不用重新登录。`
        : account.renewError ? `上次续期没成功，会继续重试（${account.renewError}）`
        : '';
      const tool = (action, iconName, label, extra = {}) => el('button', {
        type: 'button', class: 'btn icon-only oauth-tool' + (action === 'remove' || action === 'purge' ? ' danger' : ''), 'data-account-action': action, 'data-account-kind': status.kind, 'data-account-id': account.id, title: label, 'aria-label': `${label}：${name}`, ...extra
      }, [icon(iconName)]);
      const actions = account.hidden
        ? [el('button', { type: 'button', class: 'btn oauth-restore', 'data-account-action': 'restore', 'data-account-id': account.id, title: '重新查询并显示这个账号的额度' }, [icon('restore'), '恢复']), tool('reauthorize', 'refresh', '重新授权'), tool('purge', 'trash', '完全删除 TokenPulse 记录')]
        : [
          tool('rename', 'edit', '重命名'),
          tool('reauthorize', 'refresh', '重新授权'),
          // 普通删除对 CLI 账号仍是隐藏；完全删除单独走 purge。
          tool('remove', 'trash', account.inCli ? '隐藏（CLI 还登录着这个账号）' : '删除并保留额度历史', { 'data-in-cli': account.inCli ? '1' : '' }),
          tool('purge', 'trash', '完全删除 TokenPulse 记录')
        ];
      // 拖动的把手：鼠标按住拖；键盘聚焦后用上下方向键
      const grip = sortable ? el('button', { type: 'button', class: 'oauth-grip', 'data-grip': account.id, title: '拖动调整顺序', 'aria-label': `调整顺序：${name}（按住拖动，或用上下方向键）` }, [icon('grip')])
        // 只有一个账号不用排序，但占住把手的位置，和别家的名字对齐
        : el('span', { class: 'oauth-grip placeholder', 'aria-hidden': 'true' });
      return el('div', { class: 'oauth-account' + (account.usable ? '' : ' expired') + (account.hidden ? ' hidden-account' : '') + (sortable ? ' sortable' : ''), 'data-account-row': account.id }, [
        grip,
        el('span', { class: 'oauth-account-who' }, [
          el('span', { class: 'oauth-account-name', text: name, title: name, translate: 'no', 'data-alias': account.alias || '', 'data-email': email }),
          account.alias && email ? el('small', { class: 'oauth-account-email', text: email, title: email, translate: 'no' }) : null,
          quotaText ? el('small', { class: 'oauth-account-quota' + (pooled.exhausted ? ' exhausted' : ''), text: quotaText }) : null
        ]),
        account.autoRenew && !account.hidden ? el('span', { class: 'oauth-renew', text: '自动续期', title: '在过期前自动续期，不用重新登录' }) : null,
        account.hidden ? null : localOnlySwitch(account.id, name),
        el('span', { class: 'oauth-card-state' + (account.hidden ? '' : account.usable ? ' ok' : ' warn'), text: state, ...(stateTitle ? { title: stateTitle } : {}) }),
        // 0.3.49：TokenPulse 存着这个账号能续期的登录，就能一键写进 CLI
        !account.hidden && !account.inCli && account.usable && account.autoRenew
          ? el('button', { type: 'button', class: 'btn oauth-switch', 'data-account-action': 'switch-cli', 'data-account-kind': status.kind, 'data-account-id': account.id, title: `把 ${status.label} CLI 的登录切换到这个账号` }, [icon('terminal'), '切到 CLI'])
          : null,
        el('span', { class: 'oauth-actions' }, actions)
      ]);
    });
    return el('div', { class: 'oauth-card' }, [
      el('div', { class: 'oauth-card-head' }, [avatar(status.kind), el('span', { class: 'oauth-card-title', text: meta.name }), poolSummary, add]),
      visibleCount > 1 && status.installed ? autoSwitchRow(status) : null,
      rows.length ? el('div', { class: 'oauth-account-list', 'data-kind': status.kind }, rows) : el('p', { class: 'oauth-empty', text: status.installed ? '还没有登录的账号' : '安装官方 CLI 后即可添加账号' })
    ]);
  }));
}

/** Google Antigravity 的多账号管理与一键切换卡片（独立挂载在 #antigravity-accounts，保持 #official-accounts 仅放三家 CLI）。 */
function renderAgyAccounts(agyStatus) {
  const host = $('antigravity-accounts');
  if (!host) return;
  if (!agyStatus || typeof agyStatus !== 'object') { host.replaceChildren(); return; }
  const liveState = window.AntigravityQuota?.state?.() || null;
  const liveById = new Map((liveState?.accounts || []).map(item => [item.id, item]));
  const visible = (agyStatus.accounts || []).filter(account => !account.hidden);
  const visibleCount = visible.length;
  const poolSummary = visibleCount > 1
    ? el('span', {
        class: 'oauth-pool-summary',
        text: `${visibleCount} 个已保存账号 · 仅查本机运行中账号额度`,
      })
    : null;
  const add = el('button', {
    type: 'button',
    class: 'btn btn-accent',
    'data-account-action': 'add',
    'data-account-kind': 'antigravity',
    'aria-haspopup': 'menu',
    'aria-expanded': 'false',
    'aria-label': '添加账号：Antigravity',
  }, [icon('plus'), '添加账号']);
  const sortable = (agyStatus.accounts || []).length > 1;
  const rows = (agyStatus.accounts || []).map(account => {
    const email = account.email || account.label;
    const name = account.alias || email;
    const live = liveById.get(account.id);
    const liveLast = live?.last;
    const liveTier = String(liveLast?.tier || '').trim();
    const livePlan = String(liveLast?.plan || '').trim();
    const tierText = !liveTier ? livePlan
      : !livePlan || liveTier.toLowerCase() === livePlan.toLowerCase() || liveTier.toLowerCase().endsWith(' ' + livePlan.toLowerCase()) ? liveTier
      : `${liveTier} · ${livePlan}`;
    const liveGroups = (liveLast?.groups || []).filter(g => !(g?.resetAt && Date.parse(g.resetAt) <= Date.now()) || (g?.week && !(g.week.resetAt && Date.parse(g.week.resetAt) <= Date.now())));
    let quotaText = '';
    let exhausted = false;
    if (!account.hidden && account.inLocal && liveLast?.ok && liveGroups.length) {
      const minLeft = Math.min(...liveGroups.map(g => {
        const u5 = g.resetAt && Date.parse(g.resetAt) <= Date.now() ? 0 : (g.used || 0);
        const uw = g.week && !(g.week.resetAt && Date.parse(g.week.resetAt) <= Date.now()) ? (g.week.used || 0) : 0;
        return Math.max(0, 100 - Math.max(u5, uw));
      }));
      exhausted = minLeft <= 0;
      quotaText = [tierText, exhausted ? '额度已用完' : `剩余 ${minLeft.toFixed(1)}%`].filter(Boolean).join(' · ');
      if (live.familyShared) quotaText += ' · 家庭组共享';
    } else if (!account.hidden && account.inLocal) {
      quotaText = [tierText, agyStatus.running ? '本机运行中' : 'Antigravity 未运行'].filter(Boolean).join(' · ');
    } else if (!account.hidden) {
      quotaText = '切换登录后读取额度';
    }
    const canSwitch = Boolean(account.canSwitch ?? (account.autoRenew && !account.needsLogin));
    const stateText = account.hidden ? '已隐藏'
      : account.needsLogin ? '需重新授权'
      : account.inLocal && canSwitch ? '本机当前 · 已授权'
      : account.inLocal ? '本机当前登录'
      : canSwitch ? '可一键切换' : '仅登记本机';
    const stateTitle = account.hidden ? ''
      : account.needsLogin ? 'Google 拒绝了续期，请点「重新授权」' + (account.renewError ? `（${account.renewError}）` : '')
      : !canSwitch ? '只登记了本机身份，未保存独立 OAuth 凭据；点「重新授权」后即可一键切换登录。'
      : account.renewError ? `上次续期没成功，切换时会自动重试（${account.renewError}）`
      : '';
    const tool = (action, iconName, label, extra = {}) => el('button', {
      type: 'button',
      class: 'btn icon-only oauth-tool' + (action === 'remove' || action === 'purge' ? ' danger' : ''),
      'data-account-action': action,
      'data-account-kind': 'antigravity',
      'data-account-id': account.id,
      title: label,
      'aria-label': `${label}：${name}`,
      ...extra,
    }, [icon(iconName)]);
    const actions = account.hidden
      ? [
          el('button', { type: 'button', class: 'btn oauth-restore', 'data-account-action': 'restore', 'data-account-kind': 'antigravity', 'data-account-id': account.id, title: '恢复在账号列表中的显示' }, [icon('restore'), '恢复']),
          tool('reauthorize', 'refresh', '重新授权'),
          tool('purge', 'trash', '完全删除 TokenPulse 记录'),
        ]
      : [
          tool('rename', 'edit', '重命名'),
          tool('reauthorize', 'refresh', '重新授权'),
          tool('remove', 'trash', account.inLocal ? '隐藏（本机 Antigravity 还登录着这个账号）' : '删除并保留额度历史', { 'data-in-cli': account.inLocal ? '1' : '' }),
          tool('purge', 'trash', '完全删除 TokenPulse 记录'),
        ];
    const shareSelect = account.hidden ? null : el('select', {
      class: 'oauth-auto-at agy-share-select',
      'data-agy-share-mode': account.id,
      'data-prev-mode': account.shareMode || 'auto',
      'aria-label': `额度共享校准：${name}`,
      title: '选择如何处理家庭组共享或其他设备的额度消耗',
    }, [
      ['auto', '自动防偏移'],
      ['family', '家庭组共享'],
      ['solo', '仅本机独享'],
    ].map(([val, text]) => el('option', { value: val, text, ...(val === (account.shareMode || 'auto') ? { selected: '' } : {}) })));
    const grip = sortable
      ? el('button', { type: 'button', class: 'oauth-grip', 'data-grip': account.id, title: '拖动调整顺序', 'aria-label': `调整顺序：${name}（按住拖动，或用上下方向键）` }, [icon('grip')])
      : el('span', { class: 'oauth-grip placeholder', 'aria-hidden': 'true' });
    return el('div', { class: 'oauth-account' + (account.usable ? '' : ' expired') + (account.hidden ? ' hidden-account' : '') + (sortable ? ' sortable' : ''), 'data-account-row': account.id }, [
      grip,
      el('span', { class: 'oauth-account-who' }, [
        el('span', { class: 'oauth-account-name', text: name, title: name, translate: 'no', 'data-alias': account.alias || '', 'data-email': email }),
        account.alias && email ? el('small', { class: 'oauth-account-email', text: email, title: email, translate: 'no' }) : null,
        quotaText ? el('small', { class: 'oauth-account-quota' + (exhausted ? ' exhausted' : ''), text: quotaText }) : null,
      ]),
      shareSelect,
      el('span', { class: 'oauth-card-state' + (account.hidden ? '' : (account.inLocal || canSwitch) ? ' ok' : ' warn'), text: stateText, ...(stateTitle ? { title: stateTitle } : {}) }),
      !account.hidden && !account.inLocal
        ? (canSwitch
            ? el('button', {
                type: 'button',
                class: 'btn oauth-switch',
                'data-account-action': 'switch-agy',
                'data-account-kind': 'antigravity',
                'data-account-id': account.id,
                'data-account-name': name,
                'data-account-email': email,
                'data-agy-running': agyStatus.running ? '1' : '0',
                title: '一键切换本机 Antigravity（桌面端与 CLI）的登录账号，切换时会自动重启 Antigravity',
              }, [icon('refresh'), '切换登录'])
            : el('button', {
                type: 'button',
                class: 'btn oauth-switch agy-switch-need-auth',
                disabled: true,
                title: '此账号尚未在 TokenPulse 完成 OAuth 授权或授权已失效，请先点右侧「重新授权」后再一键切换',
              }, [icon('lock'), '需先授权']))
        : null,
      el('span', { class: 'oauth-actions' }, actions),
    ]);
  });
  const emptyText = agyStatus.running
    ? '额度仅读取本机运行中的 Antigravity；点「添加账号」可保存多个 Google 账号，方便一键切换本机登录并按账号区分历史用量。'
    : '点「添加账号」在浏览器里登录多个 Google 账号后，可一键切换本机 Antigravity 登录；打开 Antigravity 后会自动读取当前账号额度。';
  host.replaceChildren(el('div', { class: 'oauth-card', 'data-agy-oauth-card': '' }, [
    el('div', { class: 'oauth-card-head' }, [avatar('antigravity'), el('span', { class: 'oauth-card-title', text: 'Antigravity' }), poolSummary, add]),
    rows.length ? el('div', { class: 'oauth-account-list', 'data-kind': 'antigravity' }, rows) : el('p', { class: 'oauth-empty', text: emptyText }),
  ]));
}

const PI_LINKED_KIND_BADGE = { claude: '已联动 Claude 额度', chatgpt: '已联动 ChatGPT 额度', grok: '已联动 Grok 额度' };
/** pi 的 OAuth 只读识别卡片（独立挂载在 #pi-accounts，不触碰 ~/.pi/agent/auth.json）。 */
function renderPiAccounts(piStatus) {
  const host = $('pi-accounts');
  if (!host) return;
  if (!piStatus || typeof piStatus !== 'object' || (!piStatus.installed && !(piStatus.accounts || []).length)) {
    host.replaceChildren();
    return;
  }
  const items = piStatus.accounts || [];
  const activeCount = items.filter(a => a.inAuth).length;
  const summaryText = activeCount > 0
    ? `${activeCount} 个活跃登录 · 只读识别`
    : items.length > 0 ? '仅历史记录 · 只读识别' : null;
  const summary = summaryText ? el('span', { class: 'oauth-pool-summary', text: summaryText }) : null;
  const syncBtn = el('button', {
    type: 'button',
    class: 'btn',
    'data-account-action': 'pi-sync',
    'data-account-kind': 'pi',
    title: '只读扫描 ~/.pi/agent/auth.json 并识别邮箱，不改写凭据也不刷新令牌',
  }, [icon('refresh'), '同步识别']);
  const rows = items.map(account => {
    const email = account.email || account.label;
    const name = account.alias || email;
    const isFallbackName = !account.alias && PI_FALLBACK_ACCOUNT_LABELS.has(name);
    const subParts = [account.providerName || account.provider];
    if (account.alias && email) subParts.push(email);
    else if (account.email && account.login && account.label !== account.email) subParts.push(`@${account.login}`);
    const stateText = account.status === 'resolved' ? '当前登录'
      : account.status === 'expired' ? '待 pi 刷新'
      : account.status === 'provisional' ? '待识别邮箱'
      : '已登出（历史）';
    const stateClass = 'oauth-card-state' + (account.status === 'resolved' ? ' ok' : account.status === 'expired' || account.status === 'provisional' ? ' warn' : '');
    const stateTitle = account.status === 'expired'
      ? 'access 令牌已过期，TokenPulse 不触发刷新；等 pi 下次发起请求自动刷新后即可补齐真实邮箱'
      : account.status === 'provisional'
        ? '等待识别真实邮箱，点右上角「同步识别」可立即尝试'
        : '';
    const linkedBadge = account.linkedKind && PI_LINKED_KIND_BADGE[account.linkedKind]
      ? el('span', {
          class: 'oauth-pi-linked',
          text: PI_LINKED_KIND_BADGE[account.linkedKind],
          title: '与本机官方账号同一身份：pi 中发出的请求已自动并入该账号的额度容量与模型研究',
        })
      : null;
    const renameTargetId = account.linkedOfficialId || account.id;
    const renameTargetKind = account.linkedOfficialId ? (account.linkedKind || 'pi') : 'pi';
    const actions = [
      el('button', {
        type: 'button',
        class: 'btn icon-only oauth-tool',
        'data-account-action': 'rename',
        'data-account-kind': renameTargetKind,
        'data-account-id': renameTargetId,
        title: '重命名',
        'aria-label': `重命名：${name}`,
      }, [icon('edit')]),
      el('button', {
        type: 'button',
        class: 'btn icon-only oauth-tool' + (account.inAuth ? '' : ' danger'),
        'data-account-action': account.inAuth ? 'pi-reset' : 'remove',
        'data-account-kind': 'pi',
        'data-account-id': account.id,
        title: account.inAuth ? '清除本地缓存并重新读取 auth.json 识别，不改动 pi 凭据' : '删除历史记录',
        'aria-label': `${account.inAuth ? '重新识别缓存' : '删除历史记录'}：${name}`,
      }, [icon(account.inAuth ? 'refresh' : 'trash')]),
    ];
    return el('div', {
      class: 'oauth-account' + (account.status === 'expired' ? ' expired' : '') + (!account.inAuth ? ' hidden-account' : ''),
      'data-account-row': renameTargetId,
    }, [
      el('span', { class: 'oauth-grip placeholder', 'aria-hidden': 'true' }),
      el('span', { class: 'oauth-account-who' }, [
        el('span', {
          class: 'oauth-account-name',
          text: name,
          title: name,
          translate: isFallbackName ? null : 'no',
          'data-alias': account.alias || '',
          'data-email': email,
        }),
        el('small', { class: 'oauth-account-email', text: subParts.filter(Boolean).join(' · '), translate: 'no' }),
      ]),
      linkedBadge,
      el('span', { class: stateClass, text: stateText, ...(stateTitle ? { title: stateTitle } : {}) }),
      el('span', { class: 'oauth-actions' }, actions),
    ]);
  });
  const emptyText = '当前未在 ~/.pi/agent/auth.json 中检测到 OAuth 订阅登录；在 pi 中运行 /login 后点「同步识别」即可只读识别。';
  host.replaceChildren(el('div', { class: 'oauth-card', 'data-pi-oauth-card': '' }, [
    el('div', { class: 'oauth-card-head' }, [avatar('pi'), el('span', { class: 'oauth-card-title', text: 'pi OAuth 登录' }), summary, syncBtn]),
    rows.length ? el('div', { class: 'oauth-account-list', 'data-kind': 'pi' }, rows) : el('p', { class: 'oauth-empty', text: emptyText }),
  ]));
}

/* ---- 拖拽排序 ----
 * 按住把手上下拖：被拖的那行跟着鼠标走，其余的行让出位置（transform 动画，不改 DOM）；松手时才真的改 DOM 顺序并保存。
 * 用 pointer 事件自己做而不用 HTML5 拖放：原生拖放拖的是一张半透明截图，别的行也不会让位，手感差。
 */
let accountDrag = null;
function rowsOf(list) { return [...list.querySelectorAll(':scope > .oauth-account')]; }
async function saveAccountOrder(list, message = '已调整顺序') {
  const ids = rowsOf(list).map(row => row.dataset.accountRow);
  const kind = list.dataset.kind;
  try {
    if (kind === 'antigravity') {
      renderAgyAccounts(await api.antigravityQuota.reorder(ids));
      api.antigravityQuota.state().then(s => window.AntigravityQuota?.apply?.(s)).catch(() => {});
    } else {
      renderOfficialAccounts(await api.reorderOfficialAccounts(kind, ids));
    }
    settingsDone(message);
  } catch (error) {
    $('prefs-status').textContent = cleanRemoteError(error, '顺序没保存上，请重试');
    loadOfficialAccounts();
  }
}
function cleanRemoteError(error, fallback) {
  return String(error?.message || fallback).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') || fallback;
}
function bindAccountDragList(container) {
  if (!container) return;
  container.addEventListener('pointerdown', event => {
    const grip = event.target.closest('[data-grip]');
    if (!grip || event.button !== 0 || accountDrag) return;
    const row = grip.closest('.oauth-account'), list = row.parentElement, rows = rowsOf(list);
    event.preventDefault();
    grip.setPointerCapture(event.pointerId);
    grip.focus({ preventScroll: true });
    const rects = rows.map(item => item.getBoundingClientRect());
    const from = rows.indexOf(row);
    accountDrag = { container, grip, row, list, rows, rects, from, to: from, startY: event.clientY, moved: false };
    list.classList.add('sorting');
  });
  container.addEventListener('pointermove', event => {
    const d = accountDrag; if (!d || d.container !== container) return;
    const origin = d.rects[d.from];
    const minTop = d.rects[0].top;
    const maxTop = d.rects.at(-1).top + d.rects.at(-1).height - origin.height;
    const dy = Math.max(minTop - origin.top, Math.min(maxTop - origin.top, event.clientY - d.startY));
    if (!d.moved && Math.abs(event.clientY - d.startY) < 3) return;
    if (!d.moved) { d.moved = true; d.row.classList.add('dragging'); }
    d.row.style.transform = `translateY(${dy}px)`;
    const center = origin.top + origin.height / 2 + dy;
    let to = 0;
    for (let i = 0; i < d.rects.length; i++) {
      if (i === d.from) continue;
      if (center > d.rects[i].top + d.rects[i].height / 2) to += 1;
    }
    d.to = to;
    const gap = d.rects.length > 1 ? d.rects[1].top - d.rects[0].bottom : 0;
    const slot = origin.height + gap;
    d.rows.forEach((item, i) => {
      if (item === d.row) return;
      const shift = d.from < d.to && i > d.from && i <= d.to ? -slot : d.from > d.to && i < d.from && i >= d.to ? slot : 0;
      item.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  });
  container.addEventListener('pointerup', () => endAccountDrag(true));
  container.addEventListener('pointercancel', () => endAccountDrag(false));
  container.addEventListener('lostpointercapture', () => endAccountDrag(true));
  container.addEventListener('keydown', event => {
    if (event.key === 'Escape' && accountDrag) { event.preventDefault(); event.stopPropagation(); endAccountDrag(false); return; }
    const grip = event.target.closest('[data-grip]');
    if (!grip || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const row = grip.closest('.oauth-account'), list = row.parentElement, rows = rowsOf(list);
    const at = rows.indexOf(row), to = at + (event.key === 'ArrowUp' ? -1 : 1);
    if (to < 0 || to >= rows.length) return;
    if (to < at) rows[to].before(row); else rows[to].after(row);
    grip.focus();
    saveAccountOrder(list).then(() => container.querySelector(`[data-grip="${CSS.escape(row.dataset.accountRow)}"]`)?.focus());
  });
}
function endAccountDrag(commit) {
  const d = accountDrag; if (!d) return;
  accountDrag = null;
  d.list.classList.remove('sorting');
  d.row.classList.remove('dragging');
  // 先关掉过渡再清 transform、改 DOM 顺序：不然各行会从让位的位置再动画回去，闪一下
  d.list.classList.add('settling');
  for (const item of d.rows) item.style.transform = '';
  const changed = commit && d.moved && d.to !== d.from;
  if (changed) {
    const others = d.rows.filter(item => item !== d.row);
    others.splice(d.to, 0, d.row);
    d.list.append(...others);
  }
  requestAnimationFrame(() => d.list.classList.remove('settling'));
  if (changed) saveAccountOrder(d.list).then(() => d.container.querySelector(`[data-grip="${CSS.escape(d.row.dataset.accountRow)}"]`)?.focus({ preventScroll: true }));
}
bindAccountDragList($('official-accounts'));
bindAccountDragList($('antigravity-accounts'));

/* ---- 重命名：名字原地变成输入框，回车 / 点别处保存，Esc 取消 ---- */
function startRename(button) {
  const row = button.closest('.oauth-account'), label = row.querySelector('.oauth-account-name');
  if (row.querySelector('.oauth-rename')) return;
  const id = button.dataset.accountId, kind = button.dataset.accountKind, email = label.dataset.email;
  const container = kind === 'antigravity' ? $('antigravity-accounts') : (kind === 'pi' || String(id).startsWith('pi:')) ? $('pi-accounts') : $('official-accounts');
  const input = el('input', { class: 'oauth-rename', type: 'text', maxlength: '40', value: label.dataset.alias || '', placeholder: email || '给这个账号起个名字', 'aria-label': '账号名字（留空就显示邮箱）', translate: 'no' });
  label.replaceWith(input);
  input.focus(); input.select();
  $('prefs-status').textContent = '回车保存，Esc 取消；留空就显示邮箱。';
  let done = false;
  const finish = async save => {
    if (done) return; done = true;
    const value = input.value.trim();
    if (!save || value === (label.dataset.alias || '')) { input.replaceWith(label); $('prefs-status').textContent = ''; return; }
    input.disabled = true;
    try {
      if (kind === 'antigravity' || String(id).startsWith('antigravity:')) {
        renderAgyAccounts(await api.antigravityQuota.manage('rename', id, value));
        api.antigravityQuota.state().then(s => window.AntigravityQuota?.apply?.(s)).catch(() => {});
      } else if (kind === 'pi' || String(id).startsWith('pi:')) {
        renderPiAccounts(await api.piAccounts.manage('rename', id, value));
      } else {
        renderOfficialAccounts(await api.manageOfficialAccount('rename', id, value));
        api.piAccounts?.list?.().then(renderPiAccounts).catch(() => {});
      }
      settingsDone(value ? '已改名' : '已去掉名字，显示邮箱');
      container?.querySelector(`[data-account-row="${CSS.escape(id)}"] [data-account-action="rename"]`)?.focus();
    } catch (error) {
      input.replaceWith(label);
      $('prefs-status').textContent = cleanRemoteError(error, '改名失败，请重试');
    }
  };
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); finish(true); }
    // 只取消改名，别把设置窗口也关了
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
}
/**
 * 「只在本机用 Code，不聊天」：打开后这个账号的官方已用百分比就当作全部来自本机 Code，
 * 按「本机用量 ÷ 已用百分比」直接折算整窗容量，额度详情里不再显示共享额度的说明和校准入口。
 */
let localOnly = new Set();
function localOnlySwitch(id, name) {
  const on = localOnly.has(id);
  const button = el('button', { type: 'button', class: 'oauth-localonly' + (on ? ' on' : ''), role: 'switch', 'aria-checked': String(on), 'data-local-only': id,
    title: '打开后：这个账号的已用额度当作全部来自这台电脑的 Code 工具，直接折算整窗能用多少 Token / 费用。在网页、App 或别的电脑上也用这个账号时请保持关闭，否则容量会算小。',
    'aria-label': `只在本机用 Code，不聊天：${name}` }, [el('i', { 'aria-hidden': 'true' }), el('span', { text: '只在本机用 Code' })]);
  return button;
}
/*
 * 额度用满自动切 CLI 登录（0.3.55）：每家一行，开关 + 用到多少切 + 最近一次的结果。
 * 只在这家登记了两个以上账号时出现。偏好整份写回（主进程按家校验）。
 */
const CLI_OF_KIND = { claude: 'Claude Code', chatgpt: 'Codex', grok: 'Grok CLI' };
let autoSwitchRules = {};
function autoSwitchRow(status) {
  const auto = status.autoSwitch || { on: false, at: 95 };
  const cli = CLI_OF_KIND[status.kind] || 'CLI';
  const toggle = el('button', { type: 'button', class: 'oauth-localonly oauth-auto-toggle' + (auto.on ? ' on' : ''), role: 'switch', 'aria-checked': String(auto.on), 'data-auto-switch': status.kind,
    title: `打开后：${cli} 现在登录的账号额度用到设定比例时，自动切到 TokenPulse 托管的、剩余最多的另一个账号，并发通知。只在 ${cli} 用官方登录时起作用。`,
    'aria-label': `额度快用完时自动切换 ${cli} 的登录` }, [el('i', { 'aria-hidden': 'true' }), el('span', { text: '额度快用完时自动切换 CLI 登录' })]);
  const select = el('select', { class: 'oauth-auto-at', 'data-auto-at': status.kind, 'aria-label': '用到多少时切换' },
    [90, 95, 99].map(value => el('option', { value: String(value), text: value === 99 ? '用满时' : `用到 ${value}% 时`, ...(value === auto.at ? { selected: '' } : {}) })));
  select.disabled = !auto.on;
  const time = at => new Date(at).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const note = auto.on && auto.idle ? el('small', { class: 'oauth-auto-note warn', text: auto.idle })
    : auto.last ? el('small', { class: 'oauth-auto-note' + (auto.last.result === 'switched' ? '' : ' warn'), title: auto.last.body }, [el('span', { class: 'num', text: time(auto.last.at) + ' ', translate: 'no' }), el('span', { text: auto.last.title })])
    : auto.on ? el('small', { class: 'oauth-auto-note', text: `已开启：换号时会发通知提醒你；已经开着的 ${cli} 会话，要重新打开才会用新账号` })
    : null;
  return el('div', { class: 'oauth-auto' }, [toggle, select, note]);
}
async function saveAutoSwitch(kind, patch, control) {
  const prevAt = autoSwitchRules[kind]?.at ?? 95;
  const next = { ...autoSwitchRules, [kind]: { on: false, at: 95, ...autoSwitchRules[kind], ...patch } };
  control.disabled = true;
  try {
    const saved = await api.writePrefs({ cliAutoSwitch: next });
    autoSwitchRules = saved?.cliAutoSwitch || next;
    const rule = autoSwitchRules[kind];
    settingsDone(rule.on ? `已开启自动切换：${CLI_OF_KIND[kind]} 的账号${rule.at === 99 ? '用满' : `用到 ${rule.at}%`}时换号` : `已关闭 ${CLI_OF_KIND[kind]} 的自动切换`);
    renderOfficialAccounts(await api.officialAccounts());
  } catch (error) {
    $('prefs-status').textContent = cleanRemoteError(error, '设置没保存上，请重试');
    if (control.tagName === 'SELECT') control.value = String(prevAt);
    control.disabled = false;
  }
}
async function toggleLocalOnly(button) {
  const id = button.dataset.localOnly, next = new Set(localOnly);
  if (next.has(id)) next.delete(id); else next.add(id);
  button.disabled = true;
  try {
    await api.writePrefs({ localOnlyAccounts: [...next] });
    localOnly = next;
    const on = next.has(id);
    button.classList.toggle('on', on); button.setAttribute('aria-checked', String(on));
    settingsDone(on ? '已设为只在本机用 Code：按本机用量直接折算容量' : '已关闭：官方额度按整个账号共享处理');
  } catch (error) { $('prefs-status').textContent = cleanRemoteError(error, '设置没保存上，请重试'); }
  finally { button.disabled = false; }
}
let officialAccountsSeq = 0;
async function loadOfficialAccounts() {
  const seq = ++officialAccountsSeq;
  $('official-accounts').replaceChildren(el('div', { class: 'account-loading', text: '正在读取账号状态…' }));
  $('antigravity-accounts')?.replaceChildren();
  $('pi-accounts')?.replaceChildren();
  try { const prefs = await api.readPrefs(); if (seq !== officialAccountsSeq) return; localOnly = new Set(prefs.localOnlyAccounts || []); autoSwitchRules = prefs.cliAutoSwitch || {}; } catch { /* 读不到就按都没打开显示 */ }
  const agyPromise = api.antigravityQuota?.accounts?.().catch(() => null);
  const piPromise = api.piAccounts?.list?.().catch(() => null);
  try {
    const statuses = await api.officialAccounts();
    if (seq !== officialAccountsSeq) return;
    renderOfficialAccounts(statuses);
  } catch {
    if (seq !== officialAccountsSeq) return;
    $('official-accounts').replaceChildren(el('div', { class: 'account-loading', text: '账号状态读取失败，请重新打开设置。' }));
  }
  const [agyStatus, piStatus] = await Promise.all([agyPromise, piPromise]);
  if (seq !== officialAccountsSeq) return;
  renderAgyAccounts(agyStatus);
  renderPiAccounts(piStatus);
}


/* ---------------- 格式化 ---------------- */

function number(n) { return (Number(n) || 0).toLocaleString('en-US', { maximumFractionDigits: 0 }); }
/** 简写（图表坐标轴、句子里用）。 */
function tokens(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return number(n);
}
/*
 * 数字显示：卡片、表格里的 Token 和请求数默认简写（3.03B），设置里可以换成精确到个位（3,031,245,120）。
 * 中文界面在后面再跟一个小字「≈30.3亿」—— 中文读者对「亿 / 万」比对 B / M 反应快得多。图表坐标轴和句子里仍用简写。
 */
const NUMBER_KEY = 'tokenpulse-number';
let numberMode = 'compact';
try { numberMode = localStorage.getItem(NUMBER_KEY) === 'exact' ? 'exact' : 'compact'; } catch { /* 读不到就用默认 */ }
function amount(n) { return numberMode === 'compact' ? tokens(n) : number(Math.round(n || 0)); }
function cnApprox(n) {
  if (window.PulseI18n?.lang() === 'en' || !Number.isFinite(n) || n < 1e4) return '';
  const [value, unit] = n >= 1e8 ? [n / 1e8, '亿'] : [n / 1e4, '万'];
  const text = value >= 100 ? Math.round(value).toLocaleString('en-US') : String(Number(value.toPrecision(3)));
  return `≈${text}${unit}`;
}
/** 数字 + 中文小字，作为一组节点塞进卡片、表格。 */
function qty(n) {
  const approx = cnApprox(n);
  return [amount(n), approx ? el('small', { class: 'cn-approx', text: approx }) : null];
}
function money(n) { return n > 0 && n < .01 ? '<$0.01' : '$' + (n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function percent(n) { return n == null || !Number.isFinite(n) ? '—' : n.toFixed(1) + '%'; }
function date(at, full = false) {
  if (!at) return '尚未采样';
  return new Date(at).toLocaleString(dateLocale(), { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', ...(full ? { year: 'numeric' } : {}), hour12: false });
}
function duration(ms) {
  if (ms == null || !Number.isFinite(ms)) return '时间未知';
  if (ms <= 0) return '等待重置确认';
  const mins = Math.ceil(ms / 60000), hours = Math.floor(mins / 60);
  if (mins < 60) return `${mins} 分钟`;
  if (hours < 24) return `${hours} 小时 ${mins % 60} 分`;
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
}
function resetShortText(at, waiting = false) {
  if (waiting) return '等待新采样';
  if (!at) return '重置时间未知';
  return at <= Date.now() ? '旧窗口已结束，正在等待新数据' : `${duration(at - Date.now())}后重置`;
}
function resetFullText(at, waiting = false) {
  if (waiting) return '旧窗口已结束，正在等待新数据';
  if (!at) return '接口未提供重置时间';
  return at <= Date.now() ? '旧窗口已结束，正在等待新数据' : `${duration(at - Date.now())}后重置 · ${date(at)}`;
}

/* ---------------- 动效 ---------------- */

let enterTimer = 0;
/** 页面入场：只在切页和首次渲染时打开，定时重绘不会重播。 */
function enter() {
  const main = $('main');
  main.classList.remove('entering');
  void main.offsetWidth;
  main.classList.add('entering');
  clearTimeout(enterTimer);
  enterTimer = setTimeout(() => main.classList.remove('entering'), 1700);
}
function entering() { return $('main').classList.contains('entering'); }

const shown = new Map();
/** 数字从上次显示的值滚到新值；值没变就直接写，不做动画。 */
function countTo(node, key, value, format) {
  const from = shown.get(key);
  shown.set(key, value);
  if (value == null || !Number.isFinite(value) || reducedMotion.matches || from === value || (from == null && !entering())) {
    node.textContent = format(value);
    return;
  }
  const start = performance.now(), origin = Number.isFinite(from) ? from : 0, span = 750;
  const step = now => {
    if (!node.isConnected) return;
    const t = Math.max(0, Math.min(1, (now - start) / span)), eased = 1 - Math.pow(1 - t, 3);
    node.textContent = format(t >= 1 ? value : origin + (value - origin) * eased);
    if (t < 1) requestAnimationFrame(step);
  };
  node.textContent = format(origin);
  requestAnimationFrame(step);
}

/** 分段控件的滑块：移动到当前选中的按钮下面。 */
function syncSeg(group) {
  const thumb = group.querySelector('.seg-thumb');
  const on = group.querySelector('button.on');
  if (!thumb) return;
  if (!on || !on.offsetWidth) { thumb.style.opacity = on ? '' : '0'; return; }
  thumb.style.opacity = '1';
  thumb.style.width = `${on.offsetWidth}px`;
  thumb.style.transform = `translateX(${on.offsetLeft}px)`;
  if (!group.classList.contains('ready')) requestAnimationFrame(() => group.classList.add('ready'));
}
function syncSegs() { for (const group of document.querySelectorAll('.seg')) syncSeg(group); }
function moveIndicator() {
  const active = document.querySelector('#nav .nav-item.active');
  const bar = document.querySelector('.nav-indicator');
  if (!bar) return;
  const slot = active?.closest('.nav-slot');
  if (!active || slot?.hidden) { bar.hidden = true; return; }
  bar.hidden = false;
  bar.style.height = `${active.offsetHeight}px`;
  bar.style.transform = `translateY(${(slot || active).offsetTop}px)`;
}

/* ---------------- 状态 ---------------- */

let statusTimer = 0;
let toastSeq = 0;
function showStatus(message, error = false) {
  const status = $('app-status');
  clearTimeout(statusTimer);
  status.textContent = message;
  status.setAttribute('role', error ? 'alert' : 'status');
  // 0.3.21：出错时以前除了右上角的提示，还把这一条也显示出来，叠成两张报错卡，而且这一条没有关闭按钮、一直挂着。现在只走右上角的提示
  status.hidden = true;
  toast(message, { kind: error ? 'error' : 'success' });
}
/*
 * 右上角提示。kind：success / error / warning / pending（转圈、不自动消失，等同一个 key 的下一条换掉它）。
 * key：同一个 key 的提示原地更新，不叠一串（「正在切换…」→「已切换」）。
 * actions：[{ label, onClick, primary }]，带按钮的提示不自动消失，点了按钮就关。
 * 返回 { close }。
 */
const toastKeys = new Map();
function toast(message, { kind = 'success', key = '', actions = [], cls = '', ms, sticky: keep } = {}) {
  const stack = document.getElementById('toast-stack') || (() => { const node = el('div', { id: 'toast-stack', 'aria-live': 'polite' }); document.body.append(node); return node; })();
  const loud = kind === 'error' || kind === 'warning';
  const old = key ? toastKeys.get(key) : null;
  const replaceNode = old?.node.isConnected ? old.node : null;
  if (old) old.dispose(false);
  const icon = { error: '!', warning: '!', pending: '', success: '✓' }[kind] ?? '✓';
  const node = el('div', { class: `tp-toast ${kind}${actions.length ? ' has-actions' : ''}${cls ? ' ' + cls : ''}`, role: loud || actions.length ? 'alert' : 'status', 'data-toast': String(++toastSeq), 'data-kind': kind }, [
    el('span', { class: 'tp-toast-icon', text: icon, 'aria-hidden': 'true' }),
    el('span', { class: 'tp-toast-message', text: message }),
    el('button', { type: 'button', class: 'tp-toast-close', 'aria-label': '关闭提示', text: '×' }),
    actions.length ? el('div', { class: 'tp-toast-actions' }, actions.map(action => {
      const b = el('button', { type: 'button', class: 'btn' + (action.primary ? ' btn-accent' : ''), text: action.label });
      b.addEventListener('click', () => { close(); action.onClick?.(); });
      return b;
    })) : null,
  ]);
  const sticky = kind === 'pending' || (actions.length > 0 && keep !== false);
  let left = ms ?? (kind === 'error' ? 6500 : kind === 'warning' ? 5000 : 3600), since = Date.now(), timer = sticky ? 0 : setTimeout(() => close(), left);
  function dispose(removeNode = true) { clearTimeout(timer); if (removeNode) node.remove(); if (key && toastKeys.get(key)?.node === node) toastKeys.delete(key); }
  function close() {
    clearTimeout(timer);
    if (key && toastKeys.get(key)?.node === node) toastKeys.delete(key);
    node.classList.add('leaving'); setTimeout(() => node.remove(), reducedMotion.matches ? 0 : 160);
  }
  node.querySelector('.tp-toast-close').addEventListener('click', () => close());
  if (!sticky) {
    // 鼠标停在提示上时不自动消失（进度线同步暂停），移开后按剩下的时间继续
    node.addEventListener('mouseenter', () => { clearTimeout(timer); left -= Date.now() - since; });
    node.addEventListener('mouseleave', () => { since = Date.now(); timer = setTimeout(() => close(), Math.max(800, left)); });
  }
  // 原地替换：新提示放在旧提示的位置，免得跳来跳去
  if (replaceNode) replaceNode.replaceWith(node); else stack.append(node);
  if (old) node.classList.add('visible'); else requestAnimationFrame(() => node.classList.add('visible'));
  if (key) toastKeys.set(key, { node, dispose });
  return { close, node };
}
/** 成功消息一律走右上角的提示，设置页底部那行只留「正在…」和失败原因。 */
function settingsDone(message) { $('prefs-status').textContent = ''; showStatus(message); }
function empty(message) { return el('div', { class: 'empty', text: message }); }
/** 预测压力高才变色；按趋势会提前一点点用完的（watch）只用文字说明。老快照没有 pressure 字段时退回 runsOutBeforeReset。 */
function pressured(win) { return Boolean(win && (win.pressure ? win.pressure === 'high' : win.runsOutBeforeReset)); }
/**
 * Claude 按型号的周额度（目前是 Fable）。主进程只给 Max 及以上的账号带上这一项（Pro 用不了 Fable）。
 * 型号名单独一个不翻译的 span，后面的「周额度」照常翻译。重置时间过了、还没查到新数据时不显示旧百分比。
 */
function modelWeekTitle(row) { return el('span', {}, [el('span', { translate: 'no', text: row.model }), el('span', { text: ' 周额度' })]); }
function modelWeekEnded(row) { return row.resetAt != null && row.resetAt <= Date.now(); }
function modelWeekReset(row) {
  return modelWeekEnded(row) ? '旧窗口已结束，正在等待新数据' : row.resetAt ? `${duration(row.resetAt - Date.now())}后重置 · ${date(row.resetAt)}` : '接口未提供重置时间';
}
function modelWeekMini(row, account = null) {
  const ended = modelWeekEnded(row);
  return el('div', { class: 'quota-mini model-week', 'data-model': row.model }, [
    el('div', { class: 'quota-mini-head' }, [modelWeekTitle(row), el('span', { class: 'mini-used' }, [el('span', { class: 'num', text: ended ? '等待确认' : `已用 ${percent(row.used)}` })])]),
    ended ? el('div', { class: 'track' }) : track(row.used, row.used >= 75, '已用额度', '', row.window && account ? projectedSpec(row.window, account) : null),
    el('div', { class: 'mini-reset' }, [icon('clock'), el('span', { 'data-reset-at': !ended && row.resetAt ? row.resetAt : null, 'data-reset-format': 'full', text: modelWeekReset(row) })])
  ]);
}
/** 周期结束预计消耗比例（仅采样有效、窗口未满、有正斜率且明显高于当前已用时才画延伸段）。 */
function projectedSpec(win, account) {
  if (!win || waitingReset(account, win) || isStale(account) || win.used >= 100 || win.ratePerH === 0) return null;
  const p = win.projectedAtReset;
  if (p == null || !Number.isFinite(p) || p <= win.used + 0.5) return null;
  const warn = pressured(win);
  const tip = warn && p >= 100
    ? `已用 ${percent(win.used)} · 重置时预计使用 ${percent(p)}（预计提前用完）`
    : `已用 ${percent(win.used)} · 重置时预计使用 ${percent(p)}`;
  return { projected: p, warn, tip };
}
function track(pct, warning = false, label = '已用额度', identity = '', extra = null) {
  // identity：双环卡片里进度条用和环一样的身份色（5 小时 / 周），预警改由文字颜色表达；快用完（≥90%）仍然变红。
  const clamped = Math.max(0, Math.min(100, pct));
  const tone = pct >= 90 ? ' critical' : identity ? ` ${identity}` : warning ? ' warning' : '';
  const fill = el('span', { class: 'track-fill' + tone });
  fill.style.width = `${clamped}%`;
  const hasProj = extra && extra.projected != null && Number.isFinite(extra.projected) && clamped < 100 && extra.projected > clamped + 0.5;
  let proj = null;
  if (hasProj) {
    const projTone = pct >= 90 ? ' critical' : extra.warn ? ' warning' : identity ? ` ${identity}` : warning ? ' warning' : '';
    proj = el('span', { class: 'track-proj' + projTone, 'aria-hidden': 'true' });
    proj.style.width = `${Math.max(clamped, Math.min(100, extra.projected))}%`;
  }
  return el('div', { class: 'track', role: 'meter', 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': clamped, title: hasProj && extra.tip ? extra.tip : null }, [proj, fill]);
}
/** 最后一次查询成功的时间。采样历史数值不变时 15 分钟才记一条，不能拿它判断过期。 */
function checkedAt(account) { return account?.lastCheckedAt ?? account?.lastSampleAt; }
/** 采样过期：15 分钟没查到。后台账号（「后台账号少查一点」开着，半小时才查一次）放宽到 45 分钟。 */
function staleAfter(account) { return (account?.quiet ? 45 : 15) * 60000; }
function isStale(account) { return !checkedAt(account) || Date.now() - checkedAt(account) > staleAfter(account); }
function waitingReset(account, window) { return window?.startAt != null && checkedAt(account) < window.startAt; }
function prediction(window, account) {
  if (!window) return '暂无窗口数据';
  if (waitingReset(account, window)) return '窗口已重置，等待新采样确认';
  if (isStale(account)) return '采样已过期，刷新后再判断';
  if (window.used >= 100) return '额度已用完，请等待重置';
  // 只差一点点就用完（pressure = watch）：说清楚只差多少，稍微放慢就能撑到重置，不用警示色。
  if (window.runsOutBeforeReset && window.etaAt) {
    if (window.etaAt <= Date.now()) return '按最近趋势，可能已接近上限，刷新确认';
    return pressured(window) ? `按最近趋势，预计约 ${duration(window.etaAt - Date.now())} 后达到上限` : `按最近趋势，预计约 ${duration(window.etaAt - Date.now())} 后达到上限，距重置只差 ${duration(window.resetAt - window.etaAt)}，稍微放慢即可`;
  }
  if (window.ratePerH === 0) return '近期没有新增用量，暂不估计达到上限的时间';
  if (window.projectedAtReset != null) return `按最近趋势，重置时预计使用 ${percent(window.projectedAtReset)}`;
  return '采样跨度还不够，暂不估计达到上限的时间';
}

/**
 * 按「整窗容量折算」把百分比换成 Token 和费用。容量是倒推出来的估算（已用 Token ÷ 已用百分比），
 * 已用不到 2% 时没有容量，这里也就不给数。超过 100% 的预测按 100% 算：一个窗口最多就用这么多。
 */
function byCapacity(report, pct) {
  const capacity = report?.capacity;
  if (!capacity || pct == null || !Number.isFinite(pct)) return null;
  const share = Math.max(0, Math.min(100, pct)) / 100;
  return { tokens: capacity.tokens * share, costUsd: capacity.costUsd * share };
}
const CONFIDENCE = { low: '可信度较低 · 已用不到 5%', medium: '可信度中等', high: '可信度较高' };

/* ---------------- 总览：额度卡片 ---------------- */

function ring({ five, week, account } = {}) {
  const node = svg('svg', { viewBox: '0 0 100 100', 'aria-hidden': 'true' });
  const both = Boolean(five && week);
  /*
   * 双环时颜色只表示「哪个窗口」（外环 5 小时、内环周），预警交给右上角的状态和「已用」文字；
   * 以前两种含义叠在一起，ChatGPT 两个环都变成橙色，外环 / 内环的图例对不上。快用完（≥90%）仍然变红。
   */
  const tone = (win) => !win || waitingReset(account, win) ? '' : win.used >= 90 ? 'critical' : !both && pressured(win) ? 'warning' : '';
  const add = (name, win, radius, circumference) => {
    const remaining = win && !waitingReset(account, win) ? Math.max(0, 100 - win.used) : null;
    node.append(svg('circle', { class: `ring-track ring-${name}`, cx: 50, cy: 50, r: radius }));
    if (remaining != null) {
      node.append(svg('circle', {
        class: `ring-value ring-${name} ${tone(win)}`,
        cx: 50, cy: 50, r: radius,
        'stroke-dasharray': circumference,
        'stroke-dashoffset': circumference * (1 - remaining / 100),
      }));
    }
  };
  if (both) {
    add('five', five, 44, RING);
    add('week', week, 34, INNER_RING);
  } else {
    add(five ? 'five' : 'week', five || week, 44, RING);
  }
  const wrapper = el('div', { class: 'ring' + (both ? ' double' : ''), title: both ? '外环：5 小时额度　内环：周额度' : null }, [node]);
  return wrapper;
}
/**
 * 额度卡片 / 额度页标签的排法：每个有额度采样的账号一个，按「家 → 设置里的顺序」；
 * 一个账号都没有的家也留一个位置，提示去登录。key 是账号 id（老采样没有 id 时用家名）。
 */
function quotaSlots() {
  return Object.keys(META).flatMap(kind => {
    const reports = current.accounts.filter(a => a.kind === kind);
    return reports.length ? reports.map(account => ({ kind, key: account.key || kind, account })) : [{ kind, key: kind, account: null }];
  });
}
/** 卡片和标签上的短名字。报表里已经处理过别名和重名（见 report.ts 的 displayNames）。 */
function quotaPools() {
  return Object.keys(META).map(kind => poolOf(kind) || { kind, accountCount: 0, exhaustedCount: 0, week: { reporting: 0, remainingPoints: 0 }, five: { reporting: 0, remainingPoints: 0 }, accounts: [] });
}
function poolReport(pool, account) {
  return current?.accounts?.find(report => report.kind === pool.kind && ((account.accountId && report.accountId === account.accountId) || report.key === account.key));
}
function poolRing(pool, account) {
  const report = poolReport(pool, account);
  const windows = [report?.five, report?.week].filter(Boolean).filter(win => !waitingReset(report, win));
  const remaining = windows.length ? Math.min(...windows.map(win => Math.max(0, 100 - win.used))) : null;
  const node = ring(report ? { five: report.five, week: report.week, account: report } : {});
  node.classList.add('pool-ring');
  node.append(el('div', { class: 'ring-center' }, [el('div', { class: 'quota-remaining' + (remaining == null ? ' empty-number' : ''), text: remaining == null ? '—' : remaining.toFixed(1) }, remaining == null ? [] : [el('small', { text: '%' })])]));
  return node;
}function poolWindowText(account) {
  const parts = [];
  if (account.fiveUsed != null) parts.push(`5 小时剩 ${account.fiveLeft.toFixed(1)}%`);
  if (account.weekUsed != null) parts.push(`周剩 ${account.weekLeft.toFixed(1)}%`);
  return parts.join(" · ") || "暂无额度数据";
}
function poolRows(pool, detail = false) {
  return pool.accounts.map((account) => {
    const row = el('button', { type: 'button', class: `pool-account-row${account.exhausted ? ' exhausted' : ''}` }, [
      poolRing(pool, account),
      el('span', { class: 'pool-account-copy' }, [el('b', { text: poolAccountName(account), translate: 'no' }), el('small', { text: poolWindowText(account) })]),
      el('span', { class: 'pool-account-state', text: poolQuotaText(account) })
    ]);
    row.addEventListener('click', () => { state.account = account.key; navigate('quota'); });
    if (detail && state.account === account.key) row.setAttribute('aria-current', 'true');
    return row;
  });
}
/**
 * 号池队列：除了当前顺位以外的账号。小圆环不写数字（太挤），数字在右边。
 * 只列接下来的 2 个：再多，这一家的卡片会比只有一个账号的卡片高出一截，别的卡片下半截一片空白。
 */
const QUEUE_ROWS = 2;
function poolQueue(pool, leadKey) {
  const others = pool.accounts.filter(item => item.key !== leadKey);
  const ready = pool.accounts.filter(item => item.reporting && !item.exhausted).length;
  const open = item => { state.account = item.key; navigate('quota'); };
  const rows = others.slice(0, QUEUE_ROWS).map(item => {
    const report = poolReport(pool, item);
    const mini = ring(report ? { five: report.five, week: report.week, account: report } : {});
    mini.classList.add('pool-mini-ring');
    mini.removeAttribute('title');
    const state = item.exhausted ? '已用完' : !item.reporting ? '暂无数据' : `剩 ${item.limitingLeft.toFixed(1)}%`;
    const row = el('button', { type: 'button', class: 'pool-queue-row' + (item.exhausted ? ' exhausted' : ''), title: item.accountLabel || '' }, [
      mini,
      el('span', { class: 'pool-queue-name', text: poolAccountName(item), translate: 'no' }),
      // 空格子占住标签那一列，右边的百分比才能上下对齐
      el('span', { 'aria-hidden': 'true' }),
      el('span', { class: 'pool-queue-left', text: state })
    ]);
    row.addEventListener('click', () => open(item));
    return row;
  });
  const more = others.length > QUEUE_ROWS ? el('button', { type: 'button', class: 'pool-queue-more' }, [`还有 ${number(others.length - QUEUE_ROWS)} 个账号`, icon('arrow')]) : null;
  more?.addEventListener('click', () => { state.account = leadKey; navigate('quota'); });
  return el('div', { class: 'pool-queue' }, [
    el('div', { class: 'pool-queue-head' }, [el('span', { text: '其他账号' }), el('small', { text: `${number(ready)} / ${number(pool.accountCount)} 个有余量` })]),
    ...rows,
    more
  ]);
}
function poolPanel(pool) {
  return el('article', { class: 'panel quota-pool-panel' }, [
    el('div', { class: 'panel-heading' }, [el('div', {}, [el('h2', { text: `${META[pool.kind].name} 账号池` }), el('p', { class: 'muted', text: '按设置顺序依次使用；当前账号耗尽才提示切到下一个，不会改写 CLI 真实账号配置。' })]), el('span', { class: 'section-tag', text: `${pool.accountCount} 个账号` })]),
    el('div', { class: 'pool-account-list detail' }, poolRows(pool, true))
  ]);
}
function accountWho(account) {
  const name = account?.displayName || '';
  // 「未命名账号」是程序给的占位名，不是用户起的：放进 translate="no" 的元素之前先翻好
  return name === '未命名账号' && window.PulseI18n?.lang() === 'en' ? window.PulseI18n.t(name) : name;
}
/**
 * 首页额度卡片。一家一张：号池里当前顺位的账号用完整的双圆环 + 5 小时 / 周额度两条（和单账号时一模一样），
 * 其余账号在下面排成一个紧凑的队列（小圆环 + 名字 + 剩余），只列接下来的几个，其余的去额度页看。
 * 以前号池版每个账号一行同样大小的圆环，没有主次；单账号的卡片被 6 个账号那张撑得老高，中间一大片空白。
 */
/** 这一家的额度查询被出口 IP 白名单拦下来了：写明原因，点一下去出口监控。 */
function blockNote(kind, wide = false) {
  const block = quotaBlocks[kind];
  if (!block) return null;
  const text = block.reason === 'probe_failed' ? '额度查询已暂停：无法确认出口 IP' : `额度查询已暂停：出口 IP ${block.ip} 不在允许列表`;
  const node = el('button', { type: 'button', class: 'quota-blocked' + (wide ? ' wide' : ''), title: `${date(block.at)} · ${block.host}` }, [icon('alert'), el('span', { text }), el('span', { class: 'quota-blocked-link', text: '出口监控' }), icon('arrow')]);
  node.addEventListener('click', () => navigate('egress'));
  return node;
}
function quotaCard({ kind, key, account }, pool = null) {
  const meta = META[kind];
  const multi = pool?.accountCount > 1;
  const poolAccount = multi ? pool.accounts.find(item => item.key === key) : null;
  const who = multi ? poolAccountName(poolAccount) : accountWho(account);
  const allOut = multi && pool.exhaustedCount === pool.accountCount;
  const stale = account && isStale(account);
  // 首页优先展示剩余最少的有效窗口，让环中心和说明都对应当前压力更高的窗口。
  const windows = [account?.five, account?.week].filter(Boolean);
  const report = windows.filter(win => !waitingReset(account, win)).sort((a, b) => b.used - a.used)[0] || windows[0];
  const waiting = report && waitingReset(account, report);
  const head = el('div', { class: 'account-head' }, [
    avatar(kind),
    el('div', { class: 'account-title' }, [
      el('span', { class: 'account-name', text: meta.name }),
      who ? el('span', { class: 'plan who', title: account?.accountLabel || poolAccount?.accountLabel || '', translate: 'no' }, [who, account?.plan ? el('small', { text: ' · ' + account.plan }) : null])
        : el('span', { class: 'plan', text: account?.plan || meta.source })
    ]),
    allOut ? el('span', { class: 'badge critical', text: '全部用完' })
      : el('span', { class: 'badge ' + (!stale && !waiting ? account?.health.level || '' : ''), text: !account ? '暂无采样' : waiting ? '等待新采样' : stale ? '采样已过期' : HEALTH[account.health.level] })
  ]);
  const body = [head];
  const blocked = blockNote(kind);
  if (blocked) body.push(blocked);
  if (account && (account.five || account.week)) {
    const remainingValues = windows.filter(win => !waitingReset(account, win)).map(win => Math.max(0, 100 - win.used));
    const remainingPct = remainingValues.length ? Math.min(...remainingValues) : null;
    const heroTone = !stale && !waiting && report
      ? (report.used >= 90 ? ' critical' : pressured(report) ? ' warning' : '')
      : '';
    const value = el('div', { class: 'quota-remaining' + (remainingPct == null ? ' empty-number' : heroTone), text: remainingPct == null ? '—' : remainingPct.toFixed(1) }, remainingPct == null ? [] : [el('small', { text: '%' })]);
    const windowLabel = account.five && account.week ? '当前较低窗口' : report === account.week ? '周额度' : '5 小时额度';
    const resetSub = waiting ? '旧窗口已结束' : report?.resetAt ? `${date(report.resetAt)} 重置` : '接口未提供重置时间';
    body.push(el('div', { class: 'quota-hero' }, [
      el('div', { class: 'quota-hero-main' }, [
        value,
        el('span', { class: 'quota-hero-reset', 'data-reset-at': !waiting && report?.resetAt ? report.resetAt : null, 'data-reset-format': 'short', text: resetShortText(report?.resetAt, waiting) }),
      ]),
      el('div', { class: 'quota-hero-sub', text: `${stale ? '上次' : ''}${windowLabel}剩余 · ${resetSub}` }),
    ]));
    const both = Boolean(account.five && account.week);
    const tracks = [];
    for (const [name, label, win] of [['five', '5 小时', account.five], ['week', '周额度', account.week]]) {
      if (!win) continue;
      const pending = waitingReset(account, win);
      const title = both ? el('span', { class: 'mini-label' }, [el('i', { class: `win-dot ${name}`, 'aria-hidden': true }), label]) : el('span', { class: 'mini-label', text: label });
      const usedClass = 'num' + (!pending && win.used < 90 && pressured(win) ? ' warn-text' : '');
      const left = !pending && !stale ? byCapacity(win, 100 - win.used) : null;
      const usedText = el('span', { class: 'mini-used' }, [
        el('span', { class: usedClass, text: pending ? '等待确认' : `已用 ${percent(win.used)}` }),
        left ? el('span', { class: 'mini-left num', text: ` · 剩约 ${tokens(left.tokens)}`, title: `按整窗容量折算：剩余约 ${tokens(left.tokens)} Tokens · ${money(left.costUsd)}` }) : null
      ]);
      tracks.push(el('div', { class: 'quota-mini' }, [
        el('div', { class: 'quota-mini-head' }, [title, usedText]),
        pending ? el('div', { class: 'track' }) : track(win.used, pressured(win), '已用额度', both ? name : '', projectedSpec(win, account)),
        el('div', { class: 'mini-reset' }, [icon('clock'), el('span', { 'data-reset-at': !pending && win.resetAt ? win.resetAt : null, 'data-reset-format': 'full', text: resetFullText(win.resetAt, pending) })])
      ]));
    }
    for (const row of account.modelWeeks || []) tracks.push(modelWeekMini(row, account));
    if (tracks.length) body.push(el('div', { class: 'quota-tracks' }, tracks));
  } else {
    body.push(el('div', { class: 'quota-hero' }, [
      el('div', { class: 'quota-hero-main' }, [
        el('div', { class: 'quota-remaining empty-number', text: '—' }),
        el('span', { class: 'quota-hero-reset', text: '尚未取得官方额度' }),
      ]),
      el('div', { class: 'quota-hero-sub', text: '额度剩余' }),
    ]));
    body.push(el('div', { class: 'quota-missing' }, [el('p', { text: '可能尚未登录、凭据过期或网络未连通。本机用量仍正常记录。' })]));
  }
  if (multi) body.push(poolQueue(pool, key));
  const link = el('button', { class: 'text-btn', 'data-go': 'quota', 'aria-label': `${who ? meta.name + ' ' + who : meta.name} 额度详情` }, ['详情', icon('arrow')]);
  link.hidden = navHidden('quota');
  link.addEventListener('click', () => { state.account = key; navigate('quota'); });
  const forecast = !stale && !waiting && report?.used >= 100 ? '额度已用完，等待重置'
    : !stale && !waiting && report?.etaAt && report.runsOutBeforeReset ? (report.etaAt <= Date.now() ? '可能已接近上限，刷新确认' : `约 ${duration(report.etaAt - Date.now())} 后达到上限`)
    : !stale && !waiting && report?.ratePerH === 0 ? '近期没有新增用量，暂不估计'
    : !stale && !waiting && report?.projectedAtReset != null ? `重置时预计使用 ${percent(report.projectedAtReset)}`
    : `${date(checkedAt(account))} 更新`;
  body.push(el('div', { class: 'quota-card-foot' }, [el('span', { text: account ? forecast : `${meta.source} 本地凭据` }), link]));
  return el('article', { class: 'quota-card ' + kind }, body);
}

/* ---------------- 用量统计 ---------------- */

const PRESET_LABELS = { 1: '今天', '24h': '一天', 7: '7 天', 14: '14 天', 30: '30 天', 90: '90 天', all: '全部' };
function isPreciseRange() {
  return state.days === '24h' || (state.days === 'custom' && D.hasTimePrecision(state.fromTime, state.toTime, state.follow));
}
function formatCustomRangeLabel(precise) {
  const fromDay = state.from.replaceAll('-', '.'), toDay = state.to.replaceAll('-', '.');
  if (!precise) return `${fromDay} — ${toDay}`;
  if (state.follow) return `${fromDay} ${state.fromTime} — 现在`;
  return state.from === state.to ? `${fromDay} ${state.fromTime} — ${state.toTime}` : `${fromDay} ${state.fromTime} — ${toDay} ${state.toTime}`;
}
function formatCustomButtonLabel(precise) {
  const fromShort = state.from.slice(5).replace('-', '/'), toShort = state.to.slice(5).replace('-', '/');
  if (!precise) return `自定义 · ${fromShort} → ${state.follow ? '今天' : toShort}`;
  if (state.follow) return `自定义 · ${fromShort} ${state.fromTime} → 现在`;
  return state.from === state.to ? `自定义 · ${fromShort} ${state.fromTime}–${state.toTime}` : `自定义 · ${fromShort} ${state.fromTime} → ${toShort} ${state.toTime}`;
}
function updateRange() {
  const today = D.dayKey(current.now);
  state.since = undefined;
  state.until = undefined;
  if (state.days === '24h') {
    // 滚动的 24 小时：跨两个自然日，精确的数字从逐条流水里汇总（windowAnalysis）
    state.since = current.now - 86400000;
    state.from = D.dayKey(state.since); state.to = today;
    state.fromTime = D.timeKey(state.since); state.toTime = D.timeKey(current.now);
  } else if (state.days === 'all') {
    // 数据永久保存，「全部」从有记录的第一天算起。
    state.from = (current.usage || []).reduce((min, row) => row.day < min ? row.day : min, today);
    state.to = today;
    state.fromTime = '00:00'; state.toTime = '23:59';
  } else if (state.days !== 'custom') {
    state.to = today; state.from = D.shift(today, 1 - state.days);
    state.fromTime = '00:00'; state.toTime = '23:59';
  } else {
    state.fromTime = D.parseTime(state.fromTime, '00:00');
    state.toTime = D.parseTime(state.toTime, '23:59');
    if (state.follow) state.to = today;
    const bounds = D.rangeBounds(state.from, state.to, state.fromTime, state.toTime, state.follow, current.now);
    if (bounds) {
      state.since = bounds.since;
      state.until = state.follow ? undefined : bounds.until;
    }
  }
  const precise = isPreciseRange();
  $('range-label').textContent = state.days === '24h'
    ? `过去 24 小时 · ${date(state.since)} 起`
    : formatCustomRangeLabel(state.days === 'custom' && precise);
  $('range-button-label').textContent = state.days === 'custom'
    ? formatCustomButtonLabel(precise)
    : PRESET_LABELS[state.days];
  analysis = state.page === 'usage' && hasDetailFilters() ? detailAnalysis() : precise ? windowAnalysis() : D.analyze(current.usage || [], state.from, state.to, state.source);
  // 「今天」只有一天，按天画只有一根柱子：改成按小时（合计仍用按天的账，柱子来自逐条流水）
  if (state.days === 1 && !analysis.hourly) {
    const hours = todayHourly();
    if (hours) analysis.hourly = hours;
  }
}

/** 从 first 开始的 count 个整点小时，没用的小时补 0，图表才连续。 */
function fillHours(hours, first, count) {
  const byHour = new Map((hours || []).map(row => [row.hour, row]));
  return Array.from({ length: Math.max(0, count) }, (_, i) => byHour.get(first + i * 3600000) || { hour: first + i * 3600000, tokens: 0, costUsd: 0, requests: 0, sources: {} });
}
/** 今天零点（本地时间）。 */
function startOfToday(now) { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); }
/** 今天 / 过去 24 小时 / 48 小时以内的精确自定义时段：补齐每个整点小时供柱状图绘制。 */
function rangeHourSeries(hours) {
  if (!hours) return null;
  if (state.days === 1) {
    const first = Math.floor(startOfToday(current.now) / 3600000) * 3600000;
    const last = Math.floor(current.now / 3600000) * 3600000;
    return fillHours(hours, first, Math.floor((last - first) / 3600000) + 1);
  }
  if (state.days === '24h') {
    const first = Math.floor(current.now / 3600000) * 3600000 - 23 * 3600000;
    return fillHours(hours, first, 24);
  }
  if (state.days === 'custom' && state.since != null) {
    const end = state.until ?? current.now;
    if (end - state.since <= 48 * 3600000) {
      const first = Math.floor(state.since / 3600000) * 3600000;
      const last = Math.floor(Math.max(state.since, end) / 3600000) * 3600000;
      return fillHours(hours, first, Math.floor((last - first) / 3600000) + 1);
    }
  }
  return null;
}

/*
 * 「今天」的小时柱子：从逐条流水里按小时汇总（按天记的账切不出小时）。按「快照时间 + 工具」缓存；
 * 新快照（每分钟一次）的结果还没回来时，先用同一天、同一工具上一份结果顶着，别让图表每分钟变回一根柱子再变回来。
 */
const todayCache = new Map();
let lastToday = null;
function todayHourly() {
  const now = current.now, day = D.dayKey(now), start = startOfToday(now), source = state.source;
  const first = Math.floor(start / 3600000) * 3600000, last = Math.floor(now / 3600000) * 3600000;
  const key = `${now}|${source}`;
  if (!todayCache.has(key)) {
    todayCache.set(key, null);
    api.requests({ source, status: 'all', search: '', sort: 'time', page: 0, pageSize: 1, aggregate: true, from: day, to: day, since: start, until: now })
      .then(page => {
        if (!page || !page.aggregate) { todayCache.delete(key); return; }
        todayCache.set(key, page.aggregate.hours);
        lastToday = { day, source, hours: page.aggregate.hours };
        while (todayCache.size > 6) todayCache.delete(todayCache.keys().next().value);
        if (state.days === 1 && state.source === source && current) render(current);
      })
      .catch(() => { todayCache.delete(key); });
  }
  const hours = todayCache.get(key) ?? (lastToday?.day === day && lastToday.source === source ? lastToday.hours : null);
  // 零点到现在这一小时（含），对齐到后端 3600000ms 整点桶
  return hours ? fillHours(hours, first, Math.floor((last - first) / 3600000) + 1) : null;
}

/*
 * 精确到时分的时间范围（「一天」= 过去 24 小时，或自定义了小时/分钟）：按天记的账切不出来，
 * 改由 worker 从逐条流水里汇总当前时段与紧邻的上一段等长时间（算环比）。
 * 结果按「范围 + 工具 + 快照」缓存；还没回来时先用同范围上一份结果顶着，免得定时刷新时闪回 0。
 */
const windowCache = new Map();
let lastWindowData = null;
function windowAnalysis() {
  const curSince = state.since;
  const curUntil = state.until ?? current.now;
  const source = state.source;
  const span = Math.max(60_000, curUntil - curSince + 1);
  const prevUntil = curSince - 1;
  const prevSince = curSince - span;
  const scope = state.days === '24h' ? `24h|${source}` : `custom|${state.from}|${state.to}|${state.fromTime}|${state.toTime}|${state.follow ? 1 : 0}|${source}`;
  const key = `${state.days}|${state.from}|${state.to}|${curSince}|${curUntil}|${source}|${current.scannedAt || ''}`;
  if (!windowCache.has(key)) {
    windowCache.set(key, null);
    const base = { source, status: 'all', search: '', sort: 'time', page: 0, pageSize: 1, aggregate: true };
    Promise.all([
      api.requests({ ...base, from: state.from, to: state.to, since: curSince, until: curUntil }),
      api.requests({ ...base, from: D.dayKey(prevSince), to: D.dayKey(prevUntil), since: prevSince, until: prevUntil })
    ]).then(([cur, prev]) => {
      if (!cur || !prev || !cur.aggregate || !prev.aggregate) { windowCache.delete(key); return; }
      const entry = { cur: cur.aggregate, prev: prev.aggregate };
      windowCache.set(key, entry);
      lastWindowData = { scope, ...entry };
      while (windowCache.size > 8) windowCache.delete(windowCache.keys().next().value);
      if (current && isPreciseRange() && state.source === source && state.since === curSince && (state.until ?? current.now) === curUntil) render(current);
    }).catch(() => {
      windowCache.set(key, { error: true });
      if (current && isPreciseRange() && state.source === source && state.since === curSince && (state.until ?? current.now) === curUntil) {
        render(current);
        showStatus(state.days === '24h' ? '过去 24 小时的数据读取失败，请重试。' : '所选时间段的数据读取失败，请重试。', true);
      }
    });
  }
  const hit = windowCache.get(key);
  const data = hit ?? (lastWindowData?.scope === scope ? lastWindowData : null);
  const result = D.analyze(data?.cur?.rows || [], state.from, state.to, source);
  result.previous = D.sum(D.select(data?.prev?.rows || [], '0000-00-00', '9999-99-99', source));
  const hourly = rangeHourSeries(data?.cur?.hours || []);
  if (hourly) result.hourly = hourly;
  result.loading = !data;
  result.error = Boolean(hit?.error);
  // 分布图（一天中的时段 / 星期）要用的逐小时数据
  result.hours = data?.cur?.hours || null;
  return result;
}
function delta(now, previous) {
  if (!previous) return [now ? '上一时段无记录' : '暂无变化'];
  const pct = ((now - previous) / previous) * 100;
  return [el('span', { class: 'delta ' + (pct >= 0 ? 'up' : 'down'), text: `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%` }), '较上一时段'];
}
function renderStats() {
  if ((state.page === 'usage' || state.page === 'overview') && (analysis.loading || analysis.error)) {
    const labels = ['总 Tokens', '参考费用', state.page === 'usage' ? '模型调用次数' : '请求次数', '缓存读取占比'];
    $('tiles').replaceChildren(...labels.map(label => el('article', { class: 'stat' }, [el('div', { class: 'stat-label', text: label }), el('div', { class: 'stat-value', text: '—' }), el('div', { class: 'stat-sub', text: analysis.error ? '筛选统计读取失败，请重试。' : '正在读取请求记录…' })])));
    return;
  }
  const t = analysis.total, p = analysis.previous;
  const cache = t.input ? t.cacheRead / t.input * 100 : null;
  const offCost = Number(t.officialCostUsd) || 0;
  const apiCost = Number(t.apiCostUsd) || 0;
  const showCostSplit = state.page === 'usage' || offCost > 0 || apiCost > 0;
  const stats = [
    ['tokens', '总 Tokens', t.tokens, amount, delta(t.tokens, p.tokens), '输入 + 输出'],
    ['cost', '参考费用', t.costUsd, money, analysis.unpriced ? [`${number(analysis.unpriced)} 次请求未定价`] : delta(t.costUsd, p.costUsd), 'USD'],
    ['requests', state.page === 'usage' ? '模型调用次数' : '请求次数', t.requests, amount, delta(t.requests, p.requests), '次'],
    ['cache', '缓存读取占比', cache, percent, [`${tokens(t.cacheRead)} 缓存读取 / ${tokens(t.input)} 输入`], '输入口径']
  ];
  $('tiles').replaceChildren(...stats.map(([name, label, value, format, sub, unit]) => {
    const valueNode = el('span', { class: 'num' });
    countTo(valueNode, 'stat:' + name, value, format);
    const approx = format === amount ? cnApprox(value) : '';
    const costSplit = name === 'cost' && showCostSplit
      ? el('div', {
          class: 'stat-cost-split num',
          title: `官方订阅等价：走 Claude / ChatGPT / Grok / Antigravity / pi 官方 OAuth 账号的 API 标价折算（${money(offCost)}）\nAPI 按量实付：走 API Key、中转站、DeepSeek 或 pi 按量计费的估算花费（${money(apiCost)}）`,
        }, [
          el('span', { class: 'cost-pill sub-eq', text: `订阅等价 ${money(offCost)}` }),
          el('span', { class: 'cost-pill api-pay', text: `API 实付 ${money(apiCost)}` }),
        ])
      : null;
    const card = el('article', { class: 'stat' }, [
      el('div', { class: 'stat-label' }, [el('span', { class: 'stat-icon' }, [icon(name)]), el('span', { text: label }), el('span', { class: 'stat-unit', text: unit })]),
      el('div', { class: 'stat-value' + (format === amount && numberMode === 'exact' && value >= 1e9 ? ' long' : ''), title: format === amount ? number(value) : '' }, [valueNode, approx ? el('small', { class: 'cn-approx', text: approx }) : null]),
      costSplit,
      el('div', { class: 'stat-sub' }, sub)
    ].filter(Boolean));
    if (name === 'cache' && state.page === 'overview') {
      card.classList.add('stat-clickable');
      card.setAttribute('role', 'button');
      card.tabIndex = 0;
      const openCache = () => { showUsageView('cache'); navigate('usage'); };
      card.addEventListener('click', event => { if (!event.target.closest('button') && document.documentElement.dataset.layoutEdit !== 'on') openCache(); });
      card.addEventListener('keydown', event => { if ((event.key === 'Enter' || event.key === ' ') && document.documentElement.dataset.layoutEdit !== 'on') { event.preventDefault(); openCache(); } });
    }
    return state.page === 'overview' ? markLayout(card, 'overview:' + name) : card;
  }));
}

/* ---------------- 图表 ---------------- */

function tipAt(text, x, y) {
  const tip = $('tip'); tip.textContent = text; tip.hidden = false;
  tip.style.left = `${Math.max(8, Math.min(x + 14, window.innerWidth - tip.offsetWidth - 12))}px`;
  tip.style.top = `${Math.max(8, Math.min(y + 12, window.innerHeight - tip.offsetHeight - 12))}px`;
}
function playChart(host, animate) {
  if (!animate || reducedMotion.matches) return;
  host.classList.remove('chart-enter'); void host.offsetWidth; host.classList.add('chart-enter');
  clearTimeout(host._enterTimer);
  host._enterTimer = setTimeout(() => host.classList.remove('chart-enter'), 2000);
}
/**
 * 选「全部」或很长的自定义范围时，按天画几百上千根柱子挤成一片：超过 120 天按周合并，超过两年按月合并。
 * 合并后的柱子带 label（悬停提示）和 tick（横轴刻度）。
 */
function groupDaily(daily) {
  if (daily.length <= 120) return { rows: daily, unit: '天' };
  const byMonth = daily.length > 730;
  const today = D.dayKey(Date.now());
  const groups = new Map();
  for (const row of daily) {
    const d = new Date(`${row.day}T12:00:00`);
    const key = byMonth ? row.day.slice(0, 7) : D.shift(row.day, -d.getDay());
    const hit = groups.get(key) || { day: row.day, tokens: 0, costUsd: 0, requests: 0, first: row.day, last: row.day };
    hit.tokens += row.tokens; hit.costUsd += row.costUsd; hit.requests += row.requests; hit.last = row.day;
    groups.set(key, hit);
  }
  const rows = [...groups.values()].map(row => ({
    ...row,
    current: row.first <= today && today <= row.last,
    label: byMonth ? row.first.slice(0, 7).replace('-', ' 年 ') + ' 月' : `${row.first} ~ ${row.last}`,
    tick: byMonth ? row.first.slice(2, 7).replace('-', '/') : row.first.slice(5)
  }));
  return { rows, unit: byMonth ? '月' : '周' };
}
function dailyChart(animate) {
  if (analysis.hourly) {
    $('chart-caption').textContent = state.days === 1 ? '按小时 · 今天' : state.days === '24h' ? '按小时 · 过去 24 小时' : '按小时 · 所选时段';
    chart($('daily-chart'), analysis.hourly, state.metric, true, animate);
    return;
  }
  const { rows, unit } = groupDaily(analysis.daily);
  $('chart-caption').textContent = `按${unit}汇总 · 本机时间`;
  chart($('daily-chart'), rows, state.metric, false, animate);
}
const chartWatchers = new WeakMap();
function watchChartHost(host, draw) {
  if (!host || typeof ResizeObserver !== 'function') return;
  const existing = chartWatchers.get(host);
  if (existing) { existing.draw = draw; return; }
  const entry = { draw, ro: null };
  const ro = new ResizeObserver(() => {
    if (!host.isConnected) { ro.disconnect(); chartWatchers.delete(host); return; }
    const next = Math.round(host.clientWidth);
    const drawn = Number(host.dataset.drawnWidth || 0);
    if (next > 0 && Math.abs(next - drawn) > 2) entry.draw();
  });
  entry.ro = ro;
  ro.observe(host);
  chartWatchers.set(host, entry);
}
function unwatchChartHost(host) {
  const existing = chartWatchers.get(host);
  if (!existing) return;
  existing.ro?.disconnect();
  chartWatchers.delete(host);
}
window.watchChartHost = watchChartHost;
window.unwatchChartHost = unwatchChartHost;
function syncDailyChartWidth(animate = false) {
  const host = $('daily-chart');
  if (!host || !analysis || state.page !== 'overview') return;
  const next = Math.round(host.clientWidth);
  const drawn = Number(host.dataset.drawnWidth || 0);
  if (next > 0 && Math.abs(next - drawn) > 2) dailyChart(animate);
}
let chartGradSeq = 0;
function chart(host, rows, metric = 'tokens', hourly = false, animate = entering()) {
  host.replaceChildren();
  if (!rows.length) { unwatchChartHost(host); host.dataset.drawnWidth = ''; host.append(empty('所选范围暂无记录')); return; }
  const measured = Math.round(host.clientWidth);
  host.dataset.drawnWidth = String(measured);
  const w = Math.max(280, measured || Math.round(host.parentElement?.clientWidth || 0) || 720), h = host.clientHeight || 224, left = 48, right = 8, bottom = 26, top = 16;
  const vals = rows.map(row => row[metric] || 0);
  const peak = Math.max(0, ...vals);
  const max = metric === 'costUsd' ? (peak > 0 ? peak * 1.12 : 1) : Math.max(1, peak * 1.12);
  const avg = vals.reduce((a, b) => a + b, 0) / rows.length;
  const lineMode = host.id === 'daily-chart' && state.chartStyle === 'line' && rows.length > 1;
  const node = svg('svg', { viewBox: `0 0 ${w} ${h}`, role: 'img', 'aria-label': hourly ? (state.days === '24h' ? '最近24小时用量柱状图' : '按小时用量柱状图') : '每日用量柱状图' });
  const gradId = `tp-cg-${++chartGradSeq}`;
  const defs = svg('defs');
  const barGrad = svg('linearGradient', { id: gradId + '-bar', x1: '0', y1: '0', x2: '0', y2: '1' });
  barGrad.append(svg('stop', { offset: '0%', 'stop-color': 'var(--accent)', 'stop-opacity': '0.92' }), svg('stop', { offset: '100%', 'stop-color': 'var(--accent)', 'stop-opacity': '0.32' }));
  const areaGrad = svg('linearGradient', { id: gradId + '-area', x1: '0', y1: '0', x2: '0', y2: '1' });
  areaGrad.append(svg('stop', { offset: '0%', 'stop-color': 'var(--accent)', 'stop-opacity': '0.22' }), svg('stop', { offset: '100%', 'stop-color': 'var(--accent)', 'stop-opacity': '0.01' }));
  defs.append(barGrad, areaGrad);
  node.append(defs);
  const fmt = metric === 'costUsd' ? money : metric === 'requests' ? number : tokens;
  const plotH = h - top - bottom;
  for (let i = 0; i <= 2; i++) {
    const y = top + plotH * i / 2;
    node.append(svg('line', { class: i === 2 ? 'grid base' : 'grid', x1: left, x2: w - right, y1: y, y2: y }));
    const label = svg('text', { class: 'axis', x: left - 9, y: y + 4, 'text-anchor': 'end' });
    label.textContent = metric !== 'costUsd' && max <= 1.2 && i === 1 ? '' : fmt(max * (1 - i / 2)); node.append(label);
  }
  const slot = (w - left - right) / rows.length, barWidth = Math.max(.5, Math.min(slot * .58, 28));
  const step = Math.min(16, 700 / rows.length);
  const today = D.dayKey(Date.now());
  const multiDayHourly = hourly && rows.length > 24 && D.dayKey(rows[0].hour) !== D.dayKey(rows[rows.length - 1].hour);
  const tipFor = (row) => {
    const hourDate = hourly ? new Date(row.hour) : null;
    const label = hourly ? (multiDayHourly ? `${hourDate.getMonth() + 1}/${hourDate.getDate()} ${hourDate.getHours()}:00` : `${hourDate.getHours()}:00`) : row.label || row.day;
    return { label, text: `${hourly ? date(row.hour) : label}\n${tokens(row.tokens)} Tokens\n${money(row.costUsd)} · ${number(row.requests)} 次请求` };
  };
  if (lineMode) {
    const pts = rows.map((row, i) => [left + i * slot + slot / 2, top + (1 - (row[metric] || 0) / max) * plotH]);
    let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
    for (let i = 1; i < pts.length; i++) {
      const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
      const cx = ((x0 + x1) / 2).toFixed(1);
      d += ` C${cx},${y0.toFixed(1)} ${cx},${y1.toFixed(1)} ${x1.toFixed(1)},${y1.toFixed(1)}`;
    }
    const baseY = (h - bottom).toFixed(1);
    const area = svg('path', { class: 'line-area trend-area', d: `${d} L${pts.at(-1)[0].toFixed(1)},${baseY} L${pts[0][0].toFixed(1)},${baseY} Z`, fill: `url(#${gradId}-area)` });
    const line = svg('path', { class: 'line-path trend-line', d, pathLength: 1, 'stroke-dasharray': 1 });
    node.append(area, line);
    rows.forEach((row, i) => {
      const [cx, cy] = pts[i];
      const { label, text } = tipFor(row);
      const hit = svg('rect', { class: 'line-hit', x: left + i * slot, y: top, width: slot, height: plotH, tabindex: 0, 'aria-label': text });
      hit.addEventListener('pointermove', e => tipAt(text, e.clientX, e.clientY));
      hit.addEventListener('pointerleave', () => { $('tip').hidden = true; });
      hit.addEventListener('focus', () => { const box = hit.getBoundingClientRect(); tipAt(text, box.x, box.y); });
      hit.addEventListener('blur', () => { $('tip').hidden = true; });
      node.append(hit);
      if (row.current || row.day === today || (peak > 0 && (row[metric] || 0) === peak)) {
        node.append(svg('circle', { class: 'line-dot trend-dot', cx: cx.toFixed(1), cy: cy.toFixed(1), r: row.current || row.day === today ? 4.5 : 3.5 }));
      }
      if (i % Math.max(1, Math.ceil(rows.length / 7)) === 0 || i === rows.length - 1) {
        const tick = svg('text', { class: 'axis', x: cx.toFixed(1), y: h - 6, 'text-anchor': 'middle' }); tick.textContent = hourly ? label : row.tick || row.day.slice(5); node.append(tick);
      }
    });
  } else {
    rows.forEach((row, i) => {
      const barHeight = Math.max(row[metric] > 0 ? 2 : 0, ((row[metric] || 0) / max) * plotH);
      const x = left + i * slot + (slot - barWidth) / 2;
      const { label, text } = tipFor(row);
      const isToday = Boolean(row.current || row.day === today);
      const rect = svg('rect', { class: 'col' + (isToday ? ' today' : ' has-grad'), x, y: h - bottom - barHeight, width: barWidth, height: barHeight, rx: Math.min(3.5, barWidth / 2), fill: isToday ? null : `url(#${gradId}-bar)`, tabindex: 0, 'aria-label': text });
      rect.style.animationDelay = `${Math.round(i * step)}ms`;
      rect.addEventListener('pointermove', e => tipAt(text, e.clientX, e.clientY));
      rect.addEventListener('pointerleave', () => { $('tip').hidden = true; });
      rect.addEventListener('focus', () => { const box = rect.getBoundingClientRect(); tipAt(text, box.x, box.y); });
      rect.addEventListener('blur', () => { $('tip').hidden = true; });
      node.append(rect);
      if (i % Math.max(1, Math.ceil(rows.length / 7)) === 0 || i === rows.length - 1) {
        const tick = svg('text', { class: 'axis', x: x + barWidth / 2, y: h - 6, 'text-anchor': 'middle' }); tick.textContent = hourly ? label : row.tick || row.day.slice(5); node.append(tick);
      }
    });
  }
  if (avg > 0 && peak > 0) {
    const avgY = top + (1 - avg / max) * plotH;
    node.append(svg('line', { class: 'avg-line', x1: left, x2: w - right, y1: avgY.toFixed(1), y2: avgY.toFixed(1) }));
    const avgLabel = svg('text', { class: 'avg-label', x: w - right, y: Math.max(top + 10, avgY - 6).toFixed(1), 'text-anchor': 'end' });
    avgLabel.textContent = `${hourly ? '时均' : '日均'} ${fmt(avg)}`;
    node.append(avgLabel);
  }
  host.append(node);
  playChart(host, animate);
  const redraw = () => {
    if (host.id === 'daily-chart') { if (analysis && state.page === 'overview') dailyChart(false); }
    else chart(host, rows, metric, hourly, false);
  };
  watchChartHost(host, redraw);
  if (!measured) requestAnimationFrame(() => {
    if (host.isConnected && Math.round(host.clientWidth) > 0 && Number(host.dataset.drawnWidth || 0) === 0) redraw();
  });
}

/* ---------------- 总览 ---------------- */

function renderOverview() {
  $('quota-cards').replaceChildren(...quotaPools().map((pool, i) => {
    // 号池里当前顺位的账号当主角；全部用完就拿第一个
    const lead = pool.accounts.find(item => item.active) || pool.accounts[0];
    const report = lead ? poolReport(pool, lead) : null;
    return markLayout(stagger(quotaCard({ kind: pool.kind, key: lead?.key || pool.kind, account: report || null }, pool), i), 'overview:quota:' + pool.kind);
  }));
  // DeepSeek 按量付费，没有额度窗口：它的卡片（余额、还能用几天）由 deepseek-balance.js 画，和别家并排
  for (const card of window.DeepSeekBalance?.cards() || []) $('quota-cards').append(stagger(card, $('quota-cards').children.length));
  for (const card of window.AntigravityQuota?.cards() || []) $('quota-cards').append(stagger(card, $('quota-cards').children.length));
  dailyChart(entering());
  const t = analysis.total;
  // 过去 24 小时按小时算节奏，其余按天
  const hourly = Boolean(analysis.hourly);
  const slots = hourly ? analysis.hourly : analysis.daily, n = slots.length || 1;
  const peak = [...slots].sort((a, b) => b.tokens - a.tokens)[0];
  const active = hourly ? slots.filter(row => row.requests > 0).length : analysis.activeDays;
  $('chart-summary').replaceChildren(
    el('span', {}, [hourly ? '每小时平均' : '日均', el('b', { text: tokens(t.tokens / n) + ' Tokens' })]),
    el('span', {}, [hourly ? '活跃小时' : '活跃天数', el('b', { text: hourly ? `${active} / ${n} 小时` : `${active} / ${n} 天` })]));
  if ($('rhythm-tag')) $('rhythm-tag').textContent = hourly ? `活跃 ${active} / ${n} 小时` : `活跃 ${active} / ${n} 天`;
  const rhythms = [
    [hourly ? '每小时平均' : '日均消耗', `${tokens(t.tokens / n)} Tokens`, true],
    [hourly ? '每小时平均请求' : '日均请求', `${number(t.requests / n)} 次`],
    ['单次平均用量', t.requests ? `${tokens(t.tokens / t.requests)} Tokens` : '—'],
    [hourly ? '用量最高的一小时' : '用量最高的一天', peak?.tokens ? (hourly ? date(peak.hour) : peak.day.slice(5).replace('-', ' / ')) : '—'],
    ['峰值用量', peak?.tokens ? amount(peak.tokens) : '—']
  ];
  const pulseSlice = slots.slice(-24);
  const pulseMax = Math.max(0, ...pulseSlice.map(row => row.tokens || 0));
  const pulseWrap = pulseSlice.length ? el('div', { class: 'rhythm-pulse-wrap' }, [
    el('div', { class: 'rhythm-pulse-title' }, [
      el('span', { text: hourly ? '小时活跃脉搏' : '近期活跃脉搏' }),
      el('span', { class: 'num', text: peak?.tokens ? tokens(peak.tokens) : '—' }),
    ]),
    el('div', { class: 'rhythm-pulse', role: 'img', 'aria-label': hourly ? '小时活跃脉搏' : '近期活跃脉搏' }, pulseSlice.map(row => {
      const v = row.tokens || 0;
      const pct = pulseMax > 0 ? Math.max(v > 0 ? 14 : 8, Math.round(v / pulseMax * 100)) : 10;
      const bar = el('span', { class: 'rhythm-pulse-bar' + (v === 0 ? ' zero' : pulseMax > 0 && v === pulseMax ? ' peak' : '') });
      bar.style.height = `${pct}%`;
      const when = hourly ? date(row.hour) : (row.day || '');
      const tipText = `${when}\n${tokens(v)} Tokens · ${number(row.requests || 0)} 次请求`;
      bar.addEventListener('pointermove', e => tipAt(tipText, e.clientX, e.clientY));
      bar.addEventListener('pointerleave', () => { $('tip').hidden = true; });
      return bar;
    })),
    el('div', { class: 'rhythm-pulse-axis' }, [
      el('span', { text: hourly ? new Date(pulseSlice[0].hour).getHours() + ':00' : (pulseSlice[0].day || '').slice(5) }),
      el('span', { text: hourly ? new Date(pulseSlice.at(-1).hour).getHours() + ':00' : (pulseSlice.at(-1).day || '').slice(5) }),
    ]),
  ]) : null;
  $('rhythm').replaceChildren(...rhythms.map(([label, value, primary], i) => stagger(el('div', { class: 'rhythm-row' + (primary ? ' primary' : '') }, [el('span', { text: label }), el('b', { text: value })]), i)),
    pulseWrap,
    el('p', { class: 'rhythm-note', text: hourly ? (state.days === 1 ? '今天从零点到现在，按小时统计；平均值按已经过去的小时算，对比昨天全天。' : state.days === '24h' ? '过去 24 小时，按小时统计，对比再往前的 24 小时。' : '所选时段按小时统计，对比紧邻的上一段等长时间。') : '平均值包含没有使用的日期。对比上一段等长时间，今天的记录仍在累积。' }));
  const sources = [...analysis.sources].sort((a, b) => b.tokens - a.tokens);
  if (sources.length) {
    const stack = el('div', { class: 'source-stack', role: 'img', 'aria-label': '工具 token 占比' }, sources.map(row => {
      const share = t.tokens ? row.tokens / t.tokens * 100 : 0;
      const seg = el('span', { class: 'source-stack-seg ' + (BRAND_OF_SOURCE[row.source] || '') });
      seg.style.width = `${Math.max(1, share).toFixed(2)}%`;
      const tipText = `${row.source}\n${percent(share)} · ${tokens(row.tokens)} Tokens\n${number(row.requests)} 次请求 · ${money(row.costUsd)}`;
      seg.addEventListener('pointermove', e => tipAt(tipText, e.clientX, e.clientY));
      seg.addEventListener('pointerleave', () => { $('tip').hidden = true; });
      return seg;
    }));
    $('sources').replaceChildren(stack, ...sources.map((row, i) => {
      const share = t.tokens ? row.tokens / t.tokens * 100 : 0;
      const brand = BRAND_OF_SOURCE[row.source] || '';
      return stagger(el('div', { class: 'source-row ' + brand }, [
        el('span', { class: 'source-dot ' + brand, 'aria-hidden': 'true' }),
        el('div', { class: 'source-main' }, [
          el('div', { class: 'source-top', text: row.source }),
          el('div', { class: 'source-bottom', text: `${number(row.requests)} 次 · ${money(row.costUsd)}` })
        ]),
        el('div', { class: 'source-figures' }, [
          el('span', { class: 'share', text: percent(share) }),
          el('small', { text: amount(row.tokens) })
        ])
      ]), i);
    }));
  } else {
    $('sources').replaceChildren(empty('所选范围还没有工具用量'));
  }
  const models = [...analysis.models].sort((a, b) => b.tokens - a.tokens).slice(0, 5);
  const topModelTokens = models[0]?.tokens || 0;
  $('model-ranking').replaceChildren(...(models.length ? models.map((row, i) => {
    const brand = BRAND_OF_SOURCE[row.source] || '';
    const fill = el('span', { class: 'rank-fill', 'aria-hidden': 'true' });
    fill.style.width = `${topModelTokens ? Math.max(8, Math.round(row.tokens / topModelTokens * 100)) : 0}%`;
    return stagger(el('div', { class: 'rank-row ' + brand }, [
      fill,
      el('span', { class: 'rank-number', text: String(i + 1).padStart(2, '0') }),
      sourceLogo(row.source),
      el('div', { class: 'rank-body' }, [el('div', { class: 'rank-name', text: row.model, title: row.model }), el('div', { class: 'rank-meta', text: row.source })]),
      el('div', { class: 'rank-value', title: number(row.tokens) }, [...qty(row.tokens), el('div', { class: 'rank-meta', text: row.unpriced ? '部分未定价' : money(row.costUsd) })])
    ]), i);
  }) : [empty('所选范围还没有模型用量')]));
}
function stagger(node, i) { node.style.setProperty('--i', i); return node; }

/* ---------------- 额度详情 ---------------- */

/** 一个指标小卡片：灰色小标签、大号数字（带单位）、下面一行补充说明。tone：accent 高亮 / warn 预警。 */
function metric(label, value, { unit, sub, tone, chip, approx } = {}) {
  return el('div', { class: 'metric' + (tone ? ` ${tone}` : '') }, [
    el('span', { class: 'metric-label', text: label }),
    el('div', { class: 'metric-value' }, [el('b', { class: 'num', text: value, title: value }), unit ? el('small', { text: unit }) : null, approx ? el('small', { class: 'cn-approx', text: approx }) : null]),
    sub || chip ? el('div', { class: 'metric-sub' }, [sub ? el('span', { text: sub }) : null, chip ? el('span', { class: `metric-chip ${chip.tone}`, text: chip.text }) : null]) : null
  ]);
}
function metricGroup(title, iconName, cards, layout = '') {
  cards.forEach((card, i) => card.style.setProperty('--i', i));
  return el('section', { class: 'metric-group' }, [el('h3', {}, [icon(iconName), title]), el('div', { class: `metric-grid ${layout}`.trim() }, cards)]);
}
/** Token + 费用的卡片：折算不出来时如实写原因，不编数。 */
function tokenMetric(label, value, extra = {}) {
  if (!value) return metric(label, '—', { sub: extra.missing || '样本不足，暂无法折算' });
  return metric(label, amount(value.tokens), { unit: 'Tokens', sub: money(value.costUsd), approx: cnApprox(value.tokens), ...extra });
}
function windowCapacityMetric(win, waiting) {
  if (waiting) return metric('整窗容量折算', '—', { sub: '等待有效采样' });
  const capacity = win.capacity;
  if (!capacity) {
    const sub = win.capacityReason === 'insufficient-clean' ? '可用于折算的本机样本不足'
      : win.capacityReason === 'unattributed' ? '账号池含其他端，不能按本机日志倒推容量' : '已用不到 2%，暂无法折算';
    return metric('整窗容量折算', '—', { sub });
  }
  const card = tokenMetric('整窗容量折算', byCapacity(win, 100), { chip: { tone: capacity.confidence, text: CONFIDENCE[capacity.confidence] } });
  if (capacity.basis === 'recent') card.title = '按近期有效窗口加权估计';
  return card;
}
/**
 * 按型号的周额度（Fable）也给出和总窗口一样的判断：预测一句话 + 本机用了多少、还能用多少、整窗折合多少、什么时候用完。
 * 数字只算这个型号的请求（见 quota-monitor.ts 的 rowsOfModelFamily）；文案和总窗口共用，判断规则也一样。
 */
function modelWeekDetail(win, account) {
  const unknown = isStale(account) || waitingReset(account, win), waitText = '等待有效采样';
  const caution = pressured(win) || unknown;
  const willRunOut = !unknown && win.used < 100 && win.etaAt && win.runsOutBeforeReset;
  const limit = unknown ? metric('预计达到上限', '—', { sub: waitText })
    : win.used >= 100 ? metric('预计达到上限', '已用完', { sub: '等待重置', tone: 'warn' })
    : willRunOut ? metric('预计达到上限', date(win.etaAt), { sub: win.etaAt <= Date.now() ? '可能已接近上限，刷新确认' : `约 ${duration(win.etaAt - Date.now())}后`, tone: pressured(win) ? 'warn' : '' })
    : metric('预计达到上限', win.ratePerH === 0 ? '暂无新增' : '不会', { sub: win.ratePerH === 0 ? '近期没有新增用量' : '重置前不会达到上限' });
  return el('div', { class: 'model-week-detail' }, [
    el('div', { class: 'prediction-line' + (caution ? ' caution' : '') }, [icon(caution ? 'alert' : 'trend'), prediction(win, account)]),
    el('div', { class: 'metric-grid two' }, [
      metric('本窗口已用（本机）', amount(win.usedTokens), { unit: 'Tokens', approx: cnApprox(win.usedTokens), sub: money(win.usedCostUsd) }),
      unknown ? metric('剩余可用（估算）', '—', { sub: waitText }) : tokenMetric('剩余可用（估算）', byCapacity(win, 100 - win.used), { tone: 'accent' }),
      windowCapacityMetric(win, unknown),
      limit
    ])
  ]);
}
function windowPanel(label, report, account) {
  const tip = infoTip('Token 和费用按「本机已用 ÷ 已用百分比」倒推，仅统计本机记录；其他设备同用该账号时会偏低，并非官方公布上限。', '额度折算说明', '', 'help');
  const panel = el('article', { class: 'panel window-panel' }, [el('div', { class: 'panel-heading' }, [el('div', { class: 'panel-title-with-tip' }, [el('h2', { text: label }), tip]), el('span', { class: 'section-tag', text: '官方额度窗口' })])]);
  if (!report) { panel.append(empty('接口未提供此窗口')); return panel; }
  const pending = waitingReset(account, report), stale = isStale(account), unknown = stale || pending;
  panel.append(el('div', { class: 'window-number' }, [el('strong', { text: pending ? '—' : percent(Math.max(0, 100 - report.used)) }), el('span', { text: stale ? '上次采样剩余' : '剩余额度' })]));
  const proj = projectedSpec(report, account);
  const bar = pending ? el('div', { class: 'track' }) : track(report.used, pressured(report), '已用额度', '', proj); bar.classList.add('window-track'); panel.append(bar);
  const projTone = report.used >= 90 ? ' critical' : proj?.warn || pressured(report) ? ' warning' : '';
  panel.append(el('div', { class: 'window-meta' }, [
    pending ? el('span', { text: '等待采样确认' }) : el('span', { class: 'window-meta-used' }, [
      el('span', { text: `已用 ${percent(report.used)}` }),
      proj ? el('span', { class: 'proj-meta' + (proj.warn ? ' warn' : '') }, [
        el('i', { class: 'proj-swatch' + projTone, 'aria-hidden': 'true' }),
        el('span', { text: `重置时预计使用 ${percent(proj.projected)}` }),
      ]) : null,
    ]),
    el('span', { 'data-reset-at': !pending && report.resetAt ? report.resetAt : null, 'data-reset-format': 'short', text: resetShortText(report.resetAt, pending) }),
  ]));
  const caution = pressured(report) || unknown;
  panel.append(el('div', { class: 'prediction-line' + (caution ? ' caution' : '') }, [icon(caution ? 'alert' : 'trend'), prediction(report, account)]));
  // 周额度窗口里再列按型号单独算的周额度（Claude Max 的 Fable）：和总的周额度分开计，哪个先用完都会被限制
  if (report === account.week && account.modelWeeks?.length) {
    panel.append(el('div', { class: 'model-weeks' }, [
      el('div', { class: 'model-weeks-head' }, [el('b', { text: '按型号的周额度' }), el('small', { text: '单独计算，用完后这个型号要等它自己重置' })]),
      ...account.modelWeeks.map(row => {
        const ended = modelWeekEnded(row);
        return el('div', { class: 'model-week-row', 'data-model': row.model }, [
          el('div', { class: 'model-week-line' }, [modelWeekTitle(row), el('span', { class: 'num', text: ended ? '等待确认' : `剩余 ${percent(Math.max(0, 100 - row.used))}` })]),
          ended ? el('div', { class: 'track' }) : track(row.used, row.used >= 75, '已用额度', '', row.window ? projectedSpec(row.window, account) : null),
          el('div', { class: 'mini-reset' }, [icon('clock'), ...(ended ? [el('span', { text: modelWeekReset(row) })] : [el('span', { text: `已用 ${percent(row.used)}` }), ' · ', el('span', { 'data-reset-at': row.resetAt || null, 'data-reset-format': 'full', text: modelWeekReset(row) })])]),
          ended || !row.window ? null : modelWeekDetail(row.window, account)
        ]);
      })
    ]));
  }
  // 这个窗口是重置卡之后开始的：本窗口用量、容量、平均速度都从重置那一刻算
  if (report.startedByReset && !pending) panel.append(el('p', { class: 'reset-card-note' }, [icon('refresh'), `${RESET_CARD[report.startedByReset]} · 从 ${date(report.startAt)} 起算`]));

  const waitText = '等待有效采样';
  panel.append(metricGroup('Token 与费用', 'tokens', [
    metric('本窗口已用（本机）', amount(report.usedTokens), { unit: 'Tokens', approx: cnApprox(report.usedTokens), sub: money(report.usedCostUsd) }),
    unknown ? metric('剩余可用（估算）', '—', { sub: waitText }) : tokenMetric('剩余可用（估算）', byCapacity(report, 100 - report.used), { tone: 'accent' }),
    windowCapacityMetric(report, unknown)
  ]));

  const willRunOut = !unknown && report.used < 100 && report.etaAt && report.runsOutBeforeReset;
  const limit = unknown ? metric('预计达到上限', '—', { sub: waitText })
    : report.used >= 100 ? metric('预计达到上限', '已用完', { sub: '等待重置', tone: 'warn' })
    : willRunOut ? metric('预计达到上限', date(report.etaAt), { sub: report.etaAt <= Date.now() ? '可能已接近上限，刷新确认' : pressured(report) ? `约 ${duration(report.etaAt - Date.now())}后` : `约 ${duration(report.etaAt - Date.now())}后 · 距重置只差 ${duration(report.resetAt - report.etaAt)}`, tone: pressured(report) ? 'warn' : '' })
    : metric('预计达到上限', report.ratePerH === 0 ? '暂无新增' : '不会', { sub: report.ratePerH === 0 ? '近期没有新增用量' : '重置前不会达到上限' });
  panel.append(metricGroup('预测', 'trend', [
    limit,
    metric('重置时预计使用', unknown || report.projectedAtReset == null ? '—' : percent(report.projectedAtReset), { sub: unknown ? waitText : report.projectedAtReset == null ? '暂无法估计' : '按最近趋势', tone: !unknown && report.projectedAtReset >= 100 && pressured(report) ? 'warn' : '' }),
    unknown || report.projectedAtReset == null ? metric('重置时预计用量', '—', { sub: unknown ? waitText : '暂无法估计' })
      : tokenMetric('重置时预计用量', byCapacity(report, report.projectedAtReset), report.projectedAtReset > 100 ? { chip: { tone: pressured(report) ? 'warn' : 'medium', text: pressured(report) ? '会用满' : '略超' } } : {})
  ]));

  const speed = n => n == null || unknown ? '—' : n.toFixed(2);
  panel.append(metricGroup('速度与时间', 'clock', [
    metric('窗口平均速度', speed(report.averagePerH), { unit: report.averagePerH == null || unknown ? '' : '点 / 时', sub: '整个窗口，含休息时间' }),
    metric(label.startsWith('5') ? '最近 1 小时速度' : '最近 24 小时速度', speed(report.recentPerH), { unit: report.recentPerH == null || unknown ? '' : '点 / 时', sub: '预测主要依据' }),
    metric('窗口开始', report.startAt ? date(report.startAt) : '未知', { sub: report.startAt ? new Date(report.startAt).getFullYear() + ' 年 · 本地时间' : '' }),
    metric('重置时间', report.resetAt ? date(report.resetAt) : '未知', { sub: report.resetAt ? (report.resetAt <= Date.now() ? '旧窗口已结束' : `${duration(report.resetAt - Date.now())}后`) : '' })
  ], 'two'));
  return panel;
}
/** 重置卡的两种表现（见 quota-monitor.ts 的 RESET_STYLE）。 */
const RESET_CARD = { moved: '用过重置卡，重置日期已顺延', kept: '用过重置卡，重置日期不变' };
/** 历史窗口的「整窗容量」折线：看官方给的总额度有没有变。 */
function capacityChart(host, history, windowName, metric, animate) {
  host.replaceChildren();
  host.classList.toggle('week', windowName === 'week');
  const points = history?.points || [];
  if (!points.length) { unwatchChartHost(host); host.dataset.drawnWidth = ''; host.append(empty('还没有能折算的历史窗口：需要窗口已用 ≥ 2%，并且本机在这个窗口里有用量')); return; }
  const value = p => metric === 'costUsd' ? p.capacityCostUsd : p.capacityTokens;
  const fmt = metric === 'costUsd' ? money : tokens;
  const measured = Math.round(host.clientWidth);
  host.dataset.drawnWidth = String(measured);
  const w = Math.max(320, measured || Math.round(host.parentElement?.clientWidth || 0) || 680), h = host.clientHeight || 240, left = 56, right = 24, top = 18, bottom = 30;
  const reference = points.filter(p => !p.current && p.confidence !== 'low').map(value).sort((a, b) => a - b);
  // 真正的中位数：偶数个时取中间两个的平均（以前取偏小的那个，只有两周时直接显示成较小的那周）
  const mid = reference.length >> 1;
  const median = !reference.length ? null : reference.length % 2 ? reference[mid] : (reference[mid - 1] + reference[mid]) / 2;
  const max = Math.max(...points.map(value), median ?? 0) * 1.15 || 1;
  const from = points[0].startAt, span = Math.max(1, points.at(-1).startAt - from);
  // 两头各留 14px：点落在坐标轴上看着像被截了一半
  const x = p => points.length === 1 ? (left + w - right) / 2 : left + 14 + (p.startAt - from) / span * (w - left - right - 28);
  const y = v => top + (1 - v / max) * (h - top - bottom);
  const node = svg('svg', { viewBox: `0 0 ${w} ${h}`, role: 'img', 'aria-label': windowName === 'week' ? '历史周额度容量折线' : '历史 5 小时额度容量折线' });
  for (const f of [0, .5, 1]) {
    const yy = y(max * f); node.append(svg('line', { class: 'grid', x1: left, x2: w - right, y1: yy, y2: yy }));
    const label = svg('text', { class: 'axis', x: left - 9, y: yy + 4, 'text-anchor': 'end' }); label.textContent = f ? fmt(max * f) : '0'; node.append(label);
  }
  // 中位数的数值写在图下方的说明里：写在线尾会和「进行中」的点、标签撞在一起。
  if (median != null) node.append(svg('line', { class: 'cap-median', x1: left, x2: w - right, y1: y(median), y2: y(median) }));
  if (points.length > 1) node.append(svg('path', { class: 'trend-line cap-line', d: points.map((p, i) => `${i ? 'L' : 'M'}${x(p).toFixed(1)},${y(value(p)).toFixed(1)}`).join(' '), pathLength: 1, 'stroke-dasharray': 1 }));
  const dayLabel = at => new Date(at).toLocaleDateString(dateLocale(), { month: '2-digit', day: '2-digit' });
  points.forEach((p, i) => {
    // 被重置卡提前结束的段，结束时间是重置那一刻，不是原来的重置日期
    const resetNote = [p.startedByReset && `从重置卡之后开始（${RESET_CARD[p.startedByReset]}）`, p.endedByReset && `用了重置卡，提前结束（${RESET_CARD[p.endedByReset]}）`].filter(Boolean).join('\n');
    const suspectNote = p.suspectedPoints > 0 ? '\n' + '疑似同期混用的区间已排除' : '';
    const text = `${date(p.startAt)} → ${date(p.endAt ?? p.resetAt)}${p.current ? '（进行中）' : ''}${resetNote ? '\n' + resetNote : ''}\n最后一次采样已用 ${percent(p.pct)}${p.cleanPoints != null ? `\n折算用的区间：官方 +${p.cleanPoints.toFixed(1)}%，同期本机 ${tokens(p.tokens)} Tokens · ${money(p.costUsd)}${p.offPoints || p.markedPoints ? `\n本机以外 +${((p.offPoints || 0) + (p.markedPoints || 0)).toFixed(1)}%（不计入）` : ''}` : `\n本机用量 ${tokens(p.tokens)} Tokens · ${money(p.costUsd)}`}${suspectNote}\n折算整窗约 ${tokens(p.capacityTokens)} Tokens · ${money(p.capacityCostUsd)}\n${CONFIDENCE[p.confidence]}`;
    const dot = svg('circle', { class: `cap-dot ${p.confidence === 'low' ? 'low' : 'solid'}${p.current ? ' current' : ''}`, cx: x(p), cy: y(value(p)), r: p.current ? 6 : 4.5, tabindex: 0, 'aria-label': text });
    dot.style.animationDelay = `${Math.round(600 + i * 60)}ms`;
    dot.addEventListener('pointermove', e => tipAt(text, e.clientX, e.clientY));
    dot.addEventListener('pointerleave', () => { $('tip').hidden = true; });
    dot.addEventListener('focus', () => { const box = dot.getBoundingClientRect(); tipAt(text, box.x, box.y); });
    dot.addEventListener('blur', () => { $('tip').hidden = true; });
    node.append(dot);
    if (p.current) { const tag = svg('text', { class: 'axis cap-current-label', x: x(p), y: y(value(p)) - 12, 'text-anchor': 'middle' }); tag.textContent = '进行中'; node.append(tag); }
    if (i === 0 || i === points.length - 1 || (points.length > 6 && i === Math.floor(points.length / 2))) {
      const tick = svg('text', { class: 'axis', x: x(p), y: h - 8, 'text-anchor': points.length === 1 ? 'middle' : i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle' });
      tick.textContent = dayLabel(p.startAt); node.append(tick);
    }
  });
  host.append(node);
  playChart(host, animate);
  watchChartHost(host, () => capacityChart(host, history, windowName, metric, false));
  if (!measured) requestAnimationFrame(() => {
    if (host.isConnected && Math.round(host.clientWidth) > 0 && Number(host.dataset.drawnWidth || 0) === 0) capacityChart(host, history, windowName, metric, false);
  });
  const last = points.filter(p => !p.current).at(-1);
  return { median: median == null ? null : fmt(median), count: reference.length, last: last ? { text: fmt(value(last)), range: `${date(last.startAt)} → ${date(last.endAt ?? last.resetAt)}`, low: last.confidence === 'low' } : null };
}
function capacityPanel(account) {
  const host = el('div', { class: 'chart capacity-chart' });
  const note = el('p', { class: 'sample-caption' });
  // 没有 5 小时窗口（如 SuperGrok）：容量趋势只有周额度，不给切到空的 5 小时
  if (!account.five && account.week) state.capWindow = 'week';
  const windowSeg = el('div', { class: 'seg compact', 'aria-label': '额度窗口' }, [el('span', { class: 'seg-thumb', 'aria-hidden': true }),
    ...[['week', '周额度'], ['five', '5 小时']].filter(([id]) => id !== 'five' || account.five || !account.week).map(([id, label]) => el('button', { 'data-cap-window': id, class: state.capWindow === id ? 'on' : null, text: label }))]);
  const metricSeg = el('div', { class: 'seg compact', 'aria-label': '单位' }, [el('span', { class: 'seg-thumb', 'aria-hidden': true }),
    ...[['tokens', 'Tokens'], ['costUsd', '费用']].map(([id, label]) => el('button', { 'data-cap-metric': id, class: state.capMetric === id ? 'on' : null, text: label }))]);
  const draw = animate => {
    const history = account.capacityHistory?.[state.capWindow];
    if (history?.unavailableReason === 'unattributed') {
      unwatchChartHost(host);
      host.dataset.drawnWidth = '';
      // 共享额度保护下不折算容量：模块留着，说明为什么空、怎么打开（以前整块改名成「历史容量来源保护」，看起来像被删了）
      const open = el('button', { type: 'button', class: 'btn', text: '在设置里打开「只在本机用 Code」' });
      open.addEventListener('click', () => openSettings('accounts'));
      host.replaceChildren(el('div', { class: 'empty capacity-locked' }, [
        el('p', { text: '这个账号的官方额度按整个账号共享处理（可能包含网页聊天和其他设备），所以不按本机用量折算每周能用多少。' }),
        el('p', { text: '如果这个账号只在这台电脑上用 Code、不聊天，打开「只在本机用 Code」就会显示每个窗口折算出的容量趋势。' }),
        open,
      ]));
      note.textContent = ''; return;
    }
    const summary = capacityChart(host, history, state.capWindow, state.capMetric, animate) || {};
    const { tooLow = 0, noLocal = 0 } = history?.skipped || {};
    const skipped = [tooLow && `${tooLow} 个已用不到 2%`, noLocal && `${noLocal} 个本机没有用量（可能用在别的设备上）`].filter(Boolean);
    note.textContent = `${summary.last ? `上一个窗口（${summary.last.range}）约 ${summary.last.text}${summary.last.low ? '，已用不到 5%，偏差较大' : ''}。` : ''}${summary.median ? `已结束且较可信的 ${summary.count} 个窗口中位数约 ${summary.median}（虚线）。` : ''}${skipped.length ? `未计入 ${tooLow + noLocal} 个窗口：${skipped.join('，')}。` : ''}实心点可信，空心点折算用的区间不到 5 个百分点、偏差较大。${account.capacityBasis === 'clean' ? '只用「额度上涨、同期本机有 Code 请求」的区间折算，本机以外的使用不计入。' : '按本机用量倒推，多设备使用时会偏低。'}`;
  };
  const locked = account.capacityHistory?.week?.unavailableReason === 'unattributed';
  const panel = el('article', { class: 'panel capacity-panel' + (locked ? ' protected' : '') }, [
    el('div', { class: 'panel-heading' }, [
      el('div', {}, [el('h2', { text: '额度容量趋势' }), el('p', { text: locked ? '需要打开「只在本机用 Code」才能折算' : '每个历史窗口折算出的「整窗能用多少」，看官方给的总额度有没有变化' })]),
      locked ? null : el('div', { class: 'capacity-controls' }, [windowSeg, metricSeg])
    ]),
    host, note
  ]);
  panel.addEventListener('click', event => {
    const button = event.target.closest('[data-cap-window], [data-cap-metric]'); if (!button) return;
    if (button.dataset.capWindow) state.capWindow = button.dataset.capWindow; else state.capMetric = button.dataset.capMetric;
    for (const item of panel.querySelectorAll('[data-cap-window]')) item.classList.toggle('on', item.dataset.capWindow === state.capWindow);
    for (const item of panel.querySelectorAll('[data-cap-metric]')) item.classList.toggle('on', item.dataset.capMetric === state.capMetric);
    syncSegs();
    draw(true);
  });
  panel.draw = draw;
  return panel;
}
function trendChart(host, points, animate, account = null) {
  host.replaceChildren();
  if (points.length < 3 || points.at(-1).at - points[0].at < 3600000) { unwatchChartHost(host); host.dataset.drawnWidth = ''; host.append(empty('采样跨度不足 1 小时，继续记录后显示趋势')); return; }
  const measured = Math.round(host.clientWidth);
  host.dataset.drawnWidth = String(measured);
  const w = Math.max(320, measured || Math.round(host.parentElement?.clientWidth || 0) || 460), h = host.clientHeight || 190, left = 38, right = 12, top = 16, bottom = 28;
  const last = points.at(-1), week = account?.week, projSpec = week ? projectedSpec(week, account) : null;
  const hasForecast = Boolean(projSpec && week.resetAt != null && week.resetAt > last.at + 5 * 60000 && week.resetAt - points[0].at <= 10 * 86400000 && last.pct < 100 && projSpec.projected > last.pct + 0.5);
  const from = points[0].at, endAt = hasForecast ? week.resetAt : last.at, span = endAt - from;
  const xAt = at => left + (at - from) / span * (w - left - right);
  const yAt = pct => top + (1 - Math.min(100, pct) / 100) * (h - top - bottom);
  const node = svg('svg', { viewBox: `0 0 ${w} ${h}`, role: 'img', 'aria-label': '当前周窗口的额度已用百分比' });
  for (const pct of [0, 50, 100]) {
    const y = yAt(pct); node.append(svg('line', { class: 'grid', x1: left, x2: w - right, y1: y, y2: y }));
    const text = svg('text', { class: 'axis', x: left - 6, y: y + 4, 'text-anchor': 'end' }); text.textContent = pct + '%'; node.append(text);
  }
  const xy = points.map(p => [xAt(p.at), yAt(p.pct)]);
  const line = xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const baseY = yAt(0).toFixed(1);
  node.append(svg('path', { class: 'trend-area', d: `${line} L${xy.at(-1)[0].toFixed(1)},${baseY} L${xy[0][0].toFixed(1)},${baseY} Z` }));
  if (hasForecast) {
    const lastX = xy.at(-1)[0], lastY = xy.at(-1)[1], endX = xAt(endAt), warn = projSpec.warn ? ' warning' : '';
    node.append(svg('line', { class: 'trend-now', x1: lastX.toFixed(1), x2: lastX.toFixed(1), y1: top, y2: baseY }));
    if (projSpec.projected >= 100) {
      const rawHitAt = week.runsOutBeforeReset && week.etaAt && week.etaAt > last.at && week.etaAt < endAt
        ? week.etaAt
        : last.at + (100 - last.pct) / Math.max(0.5, projSpec.projected - last.pct) * (endAt - last.at);
      const hitAt = Math.max(last.at + 60000, Math.min(endAt, rawHitAt));
      const hitX = xAt(hitAt), hitY = yAt(100);
      node.append(svg('path', { class: 'trend-proj-area' + warn, d: `M${lastX.toFixed(1)},${lastY.toFixed(1)} L${hitX.toFixed(1)},${hitY.toFixed(1)} L${endX.toFixed(1)},${hitY.toFixed(1)} L${endX.toFixed(1)},${baseY} L${lastX.toFixed(1)},${baseY} Z` }));
      node.append(svg('path', { class: 'trend-proj' + warn, d: `M${lastX.toFixed(1)},${lastY.toFixed(1)} L${hitX.toFixed(1)},${hitY.toFixed(1)}` }));
      if (endX - hitX > 3) node.append(svg('path', { class: 'trend-proj-flat' + warn, d: `M${hitX.toFixed(1)},${hitY.toFixed(1)} L${endX.toFixed(1)},${hitY.toFixed(1)}` }));
      node.append(svg('circle', { class: 'trend-proj-dot' + warn, cx: hitX.toFixed(1), cy: hitY.toFixed(1), r: 3.5 }));
      const labelX = Math.max(left + 48, Math.min(w - right - 4, hitX - 4));
      const tag = svg('text', { class: 'trend-proj-label' + warn, x: labelX.toFixed(1), y: (hitY + 15).toFixed(1), 'text-anchor': 'end' });
      tag.textContent = w >= 420 ? `预计 ${date(hitAt)} 触顶` : '预计触顶';
      node.append(tag);
    } else {
      const endY = yAt(projSpec.projected);
      node.append(svg('path', { class: 'trend-proj-area' + warn, d: `M${lastX.toFixed(1)},${lastY.toFixed(1)} L${endX.toFixed(1)},${endY.toFixed(1)} L${endX.toFixed(1)},${baseY} L${lastX.toFixed(1)},${baseY} Z` }));
      node.append(svg('path', { class: 'trend-proj' + warn, d: `M${lastX.toFixed(1)},${lastY.toFixed(1)} L${endX.toFixed(1)},${endY.toFixed(1)}` }));
      node.append(svg('circle', { class: 'trend-proj-dot' + warn, cx: endX.toFixed(1), cy: endY.toFixed(1), r: 3.5 }));
      const labelY = endY < top + 16 ? endY + 15 : endY - 8;
      const tag = svg('text', { class: 'trend-proj-label' + warn, x: (endX - 4).toFixed(1), y: labelY.toFixed(1), 'text-anchor': 'end' });
      tag.textContent = `预计 ${percent(projSpec.projected)}`;
      node.append(tag);
    }
  }
  node.append(svg('path', { class: 'trend-line', d: line, pathLength: 1, 'stroke-dasharray': 1 }));
  node.append(svg('circle', { class: 'trend-dot', cx: xy.at(-1)[0], cy: xy.at(-1)[1], r: 4 }));
  const startLabel = svg('text', { class: 'axis', x: left, y: h - 6, 'text-anchor': 'start' }); startLabel.textContent = date(from); node.append(startLabel);
  if (hasForecast && xy.at(-1)[0] - left > 76 && (w - right) - xy.at(-1)[0] > 96) {
    const nowLabel = svg('text', { class: 'axis', x: xy.at(-1)[0].toFixed(1), y: h - 6, 'text-anchor': 'middle' }); nowLabel.textContent = '现在'; node.append(nowLabel);
  }
  const endLabel = svg('text', { class: 'axis', x: w - right, y: h - 6, 'text-anchor': 'end' }); endLabel.textContent = hasForecast ? `${date(endAt)} 重置` : date(last.at); node.append(endLabel);
  host.append(node);
  playChart(host, animate);
  watchChartHost(host, () => trendChart(host, points, false, account));
  if (!measured) requestAnimationFrame(() => {
    if (host.isConnected && Math.round(host.clientWidth) > 0 && Number(host.dataset.drawnWidth || 0) === 0) trendChart(host, points, false, account);
  });
}
/** 额度页顶上的标签：一个账号一个。账号有变化（新登录、删除、调顺序）才重建，平时只切换选中。 */
/*
 * 标签的排列（0.3.42）：所有账号可以互相拖动，不管是不是同一家。
 * 同一家几个账号之间的先后以账号列表为准（设置里也能调，号池、总览都用它）；这里只另外记「各家怎么穿插」：
 * 存的是拖完之后整行的标签，用的时候只取它的「第几个位置是哪一家」，每一家的位置按账号列表的顺序依次填进去。
 * 新加的账号排在同一家最后一个的后面。只是界面上的排列，存在本机的 localStorage。
 */
const TAB_ORDER_KEY = 'tokenpulse-quota-tabs';
function savedTabOrder() {
  try { const list = JSON.parse(localStorage.getItem(TAB_ORDER_KEY) || '[]'); return Array.isArray(list) ? list.filter(item => typeof item === 'string') : []; } catch { return []; }
}
function orderQuotaTabs(items) {
  const saved = savedTabOrder();
  if (!saved.length) return items;
  const kindOf = new Map(items.map(item => [item.key, item.kind]));
  const queues = new Map();
  for (const item of items) queues.set(item.kind, [...(queues.get(item.kind) || []), item]);
  const out = [];
  for (const key of saved) { const next = queues.get(kindOf.get(key))?.shift(); if (next) out.push(next); }
  for (const queue of queues.values()) for (const item of queue) {
    const at = out.findLastIndex(other => other.kind === item.kind);
    if (at < 0) out.push(item); else out.splice(at + 1, 0, item);
  }
  return out;
}
function drawAccountTabs(slots) {
  const tabs = $('account-tabs');
  // DeepSeek 的账号（按量付费，一个 API Key 一个）默认排在官方账号后面，见 deepseek-balance.js
  const extra = [...(window.AntigravityQuota?.tabs() || []), ...(window.DeepSeekBalance?.tabs() || []), ...(window.PoolQuota?.tabs() || [])];
  const all = orderQuotaTabs([...slots.map(slot => ({ key: slot.key, kind: slot.kind, who: accountWho(slot.account), slot })), ...extra.map(tab => ({ key: tab.key, kind: tab.kind, who: tab.who, tab }))]);
  tabLabels.clear();
  for (const item of all) {
    const displayWho = item.who ? String(item.who).split('|')[0] : '';
    tabLabels.set(item.key, [META[item.kind]?.name || (item.kind === 'antigravity' ? 'Antigravity' : item.kind === 'pool' ? '号池' : item.kind === 'deepseek' ? 'DeepSeek' : item.kind === 'relay' ? '第三方 Key' : ''), displayWho].filter(Boolean).join(' · ') || item.key);
  }
  // 0.3.49：编辑布局里藏起来的标签平时不画，编辑时画成占位
  const items = layoutEdit ? all : all.filter(item => !tabHidden(item.key));
  const signature = items.map(item => `${item.key}:${item.tab?.sig ?? item.who}:${tabHidden(item.key) ? 'h' : ''}`).join('|') + (layoutEdit ? '|edit' : '');
  if (tabs.dataset.signature !== signature) {
    tabs.dataset.signature = signature;
    tabs.replaceChildren(el('span', { class: 'seg-thumb', 'aria-hidden': 'true' }), ...items.map(({ slot, tab, who }) => {
      // 号池（0.3.44）：供应商页建的号池，每个一页，见 pool-quota.js
      if (tab) return tab.kind === 'pool' ? window.PoolQuota.tabButton(tab) : tab.kind === 'antigravity' ? window.AntigravityQuota.tabButton(tab) : window.DeepSeekBalance.tabButton(tab);
      return el('button', { type: 'button', 'data-account': slot.key, 'data-kind': slot.kind, title: slot.account?.accountLabel || null }, [
        el('span', { class: 'brand-glyph' }, [brandSvg(META[slot.kind].brand)]), META[slot.kind].name,
        who ? el('small', { class: 'tab-who', text: who, translate: 'no' }) : null
      ]);
    }));
    if (layoutEdit) for (const button of tabs.querySelectorAll(':scope > button[data-account]')) {
      const key = button.dataset.account, hidden = tabHidden(key), label = tabLabels.get(key) || key;
      button.classList.toggle('tab-ghost', hidden);
      button.append(el('span', { class: 'tab-layout', role: 'button', tabindex: '0', 'data-tab-toggle': key, title: hidden ? `显示「${label}」` : `隐藏「${label}」`, 'aria-label': (hidden ? '显示：' : '隐藏：') + label }, [icon(hidden ? 'plus' : 'close')]));
    }
  }
  for (const button of tabs.querySelectorAll('button')) { button.classList.toggle('on', button.dataset.account === state.account); button.setAttribute('aria-pressed', button.dataset.account === state.account); }
  syncSeg(tabs);
  revealAccountTab();
}
/** 选中的账号如果在滚动区域外面，把它滚进可见范围。只用这一行的 scrollLeft，不带动整页。 */
function revealAccountTab() {
  const tabs = $('account-tabs');
  const on = tabs.querySelector('button.on');
  if (!on || tabs.clientWidth <= 0) { markAccountTabEdges(); return; }
  const pad = 8;
  const left = on.offsetLeft - pad;
  const right = on.offsetLeft + on.offsetWidth + pad;
  if (left < tabs.scrollLeft) tabs.scrollLeft = Math.max(0, left);
  else if (right > tabs.scrollLeft + tabs.clientWidth) tabs.scrollLeft = right - tabs.clientWidth;
  markAccountTabEdges();
}
/** 两端淡出，表示这一侧还有账号。提示只在「能不能滚」变化时写一次，避免和英文翻译来回改 title。 */
function markAccountTabEdges() {
  const tabs = $('account-tabs');
  const max = tabs.scrollWidth - tabs.clientWidth;
  const overflow = max > 2;
  tabs.classList.toggle('overflow-left', overflow && tabs.scrollLeft > 2);
  tabs.classList.toggle('overflow-right', overflow && max - tabs.scrollLeft > 2);
  const canReorder = tabs.querySelectorAll(':scope > button').length > 1;
  const hint = canReorder ? 'reorder' : '';
  if (tabs.dataset.scrollHint !== hint) {
    tabs.dataset.scrollHint = hint;
    tabs.title = canReorder ? '按住账号左右拖动，可以调整顺序' : '';
  }
  layoutAccountTabBar();
}
/** 账号行下面的滚动条。只在装不下时出现，拖滑块看后面的账号，不跟排序抢手势。 */
function layoutAccountTabBar() {
  const tabs = $('account-tabs');
  const bar = $('account-tabs-bar');
  const thumb = bar.firstElementChild;
  const max = Math.max(0, tabs.scrollWidth - tabs.clientWidth);
  bar.hidden = max <= 2;
  if (bar.hidden) return;
  const track = bar.clientWidth;
  const width = Math.max(36, Math.min(track, Math.round(track * tabs.clientWidth / tabs.scrollWidth)));
  const room = Math.max(1, track - width);
  thumb.style.width = `${width}px`;
  thumb.style.transform = `translateX(${Math.round(tabs.scrollLeft / max * room)}px)`;
  bar.setAttribute('aria-valuenow', String(Math.round(tabs.scrollLeft / max * 100)));
}
const TAB_DRAG_SLOP = 10;
/** 按下时只记起点。移动超过 TAB_DRAG_SLOP 才进入拖动，避免点击被当成拖拽。 */
let tabGesture = null;
/** 这次按下已经拖动过：紧跟着的 click 不要再切换账号。下一次按下会清掉，避免漏掉 click 时把下一次点选吃掉。 */
let tabDragged = false;
function accountTabButtons(kind) {
  return [...$('account-tabs').querySelectorAll(':scope > button')].filter(button => button.dataset.kind === kind && button.dataset.account !== button.dataset.kind);
}
function beginTabReorder(gesture, event) {
  const tabs = $('account-tabs');
  // 整行的标签一起排：可以拖到别家的账号前面或后面
  const buttons = [...tabs.querySelectorAll(':scope > button')];
  const from = buttons.indexOf(gesture.button);
  if (from < 0) return;
  gesture.mode = 'reorder';
  gesture.buttons = buttons;
  gesture.from = from;
  gesture.to = from;
  gesture.pointerStart = gesture.x;
  gesture.scrollAtStart = tabs.scrollLeft;
  gesture.originLeft = gesture.button.offsetLeft;
  tabs.classList.add('sorting');
  gesture.button.classList.add('dragging');
  try { tabs.setPointerCapture(gesture.id); } catch { /* 合成事件没有真实指针 */ }
}
function moveTabReorder(gesture, event) {
  const tabs = $('account-tabs');
  const box = tabs.getBoundingClientRect();
  const maxScroll = Math.max(0, tabs.scrollWidth - tabs.clientWidth);
  if (event.clientX < box.left + 36) tabs.scrollLeft = Math.max(0, tabs.scrollLeft - 16);
  else if (event.clientX > box.right - 36) tabs.scrollLeft = Math.min(maxScroll, tabs.scrollLeft + 16);
  const dx = event.clientX - gesture.pointerStart + (tabs.scrollLeft - gesture.scrollAtStart);
  gesture.button.style.transform = `translateX(${dx}px)`;
  const center = gesture.originLeft + gesture.button.offsetWidth / 2 + dx;
  let to = 0;
  for (let i = 0; i < gesture.buttons.length; i++) {
    if (i === gesture.from) continue;
    const mid = gesture.buttons[i].offsetLeft + gesture.buttons[i].offsetWidth / 2;
    if (center > mid) to += 1;
  }
  gesture.to = to;
  const gap = gesture.buttons.length > 1 ? gesture.buttons[1].offsetLeft - (gesture.buttons[0].offsetLeft + gesture.buttons[0].offsetWidth) : 0;
  const slot = gesture.button.offsetWidth + gap;
  gesture.buttons.forEach((item, i) => {
    if (item === gesture.button) return;
    const shift = gesture.from < gesture.to && i > gesture.from && i <= gesture.to ? -slot : gesture.from > gesture.to && i < gesture.from && i >= gesture.to ? slot : 0;
    item.style.transform = shift ? `translateX(${shift}px)` : '';
  });
}
function finishTabReorder(gesture, commit) {
  const tabs = $('account-tabs');
  tabs.classList.remove('sorting');
  gesture.button.classList.remove('dragging');
  tabs.classList.add('settling');
  for (const item of gesture.buttons) item.style.transform = '';
  const changed = commit && gesture.to !== gesture.from;
  let ordered = gesture.buttons;
  if (changed) {
    ordered = gesture.buttons.filter(item => item !== gesture.button);
    ordered.splice(gesture.to, 0, gesture.button);
    const next = gesture.buttons.at(-1).nextSibling;
    for (const button of ordered) tabs.insertBefore(button, next);
    syncSeg(tabs);
    saveTabLayout(gesture, ordered);
  }
  requestAnimationFrame(() => tabs.classList.remove('settling'));
}
/**
 * 拖完之后：整行的排列记在本机（各家怎么穿插）；被拖的那个账号如果越过了同一家的别的账号，
 * 同一家内部的先后也变了，照旧存回账号列表（官方账号 / DeepSeek 各存各的）。
 */
function saveTabLayout(gesture, ordered) {
  try { localStorage.setItem(TAB_ORDER_KEY, JSON.stringify(ordered.map(item => item.dataset.account))); } catch { /* 存不下来：这次的排列到下次重画为止 */ }
  const family = list => list.filter(item => item.dataset.kind === gesture.kind && item.dataset.account !== item.dataset.kind).map(item => item.dataset.account);
  const before = family(gesture.buttons), after = family(ordered);
  if (before.join('|') !== after.join('|')) saveQuotaTabOrder(gesture.kind, after);
  else showStatus('已调整顺序');
}
/** 可见账号的新顺序嵌回完整列表：藏起来的账号不在这一行，仍留在原来的位置。 */
async function saveQuotaTabOrder(kind, visibleIds) {
  // 号池的顺序只记在本机（pool-quota.js），不动供应商页的顺序
  if (kind === 'pool') {
    await window.PoolQuota?.reorder(visibleIds);
    showStatus('已调整顺序');
    if (current) renderQuota();
    return;
  }
  // DeepSeek 的账号不在官方账号列表里，顺序存在它自己那边（deepseek-balance.ts）
  if (kind === 'deepseek' || kind === 'relay') {
    try { await window.DeepSeekBalance.reorder(visibleIds); showStatus('已调整顺序'); }
    catch (error) { showStatus(cleanRemoteError(error, '顺序没保存上，请重试'), true); if (current) renderQuota(); }
    return;
  }
  if (kind === 'antigravity') {
    try {
      const agyStatus = await api.antigravityQuota.accounts();
      const all = (agyStatus?.accounts || []).map(item => item.id);
      const visible = new Set(visibleIds);
      const queue = visibleIds.filter(id => all.includes(id));
      const merged = all.map(id => (visible.has(id) ? queue.shift() : id));
      if (!queue.length && !merged.some(id => !id) && merged.join('|') !== all.join('|')) {
        await api.antigravityQuota.reorder(merged);
      }
      const fresh = await api.antigravityQuota.state();
      window.AntigravityQuota?.apply?.(fresh);
      showStatus('已调整顺序');
    } catch (error) {
      showStatus(cleanRemoteError(error, '顺序没保存上，请重试'), true);
      if (current) renderQuota();
    }
    return;
  }
  try {
    const statuses = await api.officialAccounts();
    const all = (statuses.find(item => item.kind === kind)?.accounts || []).map(item => item.id);
    const visible = new Set(visibleIds);
    const queue = visibleIds.filter(id => all.includes(id));
    const merged = all.map(id => (visible.has(id) ? queue.shift() : id));
    if (queue.length || merged.some(id => !id) || merged.join('|') === all.join('|')) return;
    await api.reorderOfficialAccounts(kind, merged);
    showStatus('已调整顺序');
  } catch (error) {
    showStatus(cleanRemoteError(error, '顺序没保存上，请重试'), true);
    if (current) renderQuota();
  }
}
/** 「模型与思考等级 · 时间线」那一节。它本来排在整页最下面，要滑很久才看得到（0.3.35 挪进账号详情里）。 */
let quotaTimelineNode = null;
function renderQuota() {
  quotaTimelineNode ??= $('quota-model-timeline');
  if (quotaTimelineNode) delete quotaTimelineNode.dataset.layoutNatural;
  const host = $('quota-detail'); host.replaceChildren();
  const slots = quotaSlots();
  if (!layoutEdit) {
    const agyTabs = window.AntigravityQuota?.tabs() || [];
    const keys = orderQuotaTabs([...slots.map(slot => ({ key: slot.key, kind: slot.kind })), ...[...agyTabs, ...(window.DeepSeekBalance?.tabs() || []), ...(window.PoolQuota?.tabs() || [])].map(tab => ({ key: tab.key, kind: tab.kind }))]).map(item => item.key);
    const selected = keys.includes(state.account) ? state.account : slots.find(item => item.kind === state.account)?.key || ((state.account === 'antigravity' || String(state.account).startsWith('antigravity:')) ? agyTabs[0]?.key : undefined);
    const open = keys.filter(key => !tabHidden(key));
    if (selected && tabHidden(selected) && open.length) state.account = open[0];
  }
  // 选中的是 DeepSeek 的账号：按量付费，没有额度窗口，这一页由 deepseek-balance.js 画（余额、消耗、用量、时间线、速度、模型换算）
  const deepseek = Boolean(window.DeepSeekBalance?.owns(state.account));
  // 选中的是 Google Antigravity：额度按型号分组，这一页由 antigravity-quota.js 画
  const agyPage = !deepseek && Boolean(window.AntigravityQuota?.owns(state.account));
  $('page-quota').classList.toggle('agy-mode', agyPage);
  if (agyPage) {
    $('page-quota').classList.remove('ds-mode', 'pool-mode', 'ds-no-timeline');
    state.account = window.AntigravityQuota.renderQuota(host, state.account, quotaTimelineNode);
    drawAccountTabs(slots);
    syncSegs();
    return;
  }
  // 选中的是号池（0.3.44）：这一页由 pool-quota.js 画（总额度、用量、成员分摊、趋势、时间线、速度、模型、请求）
  const poolPage = !deepseek && Boolean(window.PoolQuota?.owns(state.account));
  $('page-quota').classList.toggle('ds-mode', deepseek);
  $('page-quota').classList.toggle('pool-mode', poolPage);
  if (!deepseek) $('page-quota').classList.remove('ds-no-timeline');
  if (poolPage) {
    state.account = window.PoolQuota.renderQuota(host, state.account, quotaTimelineNode);
    drawAccountTabs(slots);
    syncSegs();
    return;
  }
  if (deepseek) {
    state.account = window.DeepSeekBalance.renderQuota(host, state.account, quotaTimelineNode);
    drawAccountTabs(slots);
    syncSegs();
    return;
  }
  // state.account 可能是账号 id，也可能是家名（首页「详情」、老的默认值）：对不上账号就取这一家的第一个
  const slot = slots.find(item => item.key === state.account) || slots.find(item => item.kind === state.account) || slots[0];
  state.account = slot.key;
  drawAccountTabs(slots);
  const { account, kind } = slot, meta = META[kind], who = accountWho(account);
  window.PulseModelStudy?.quota(current, account);
  window.PulseModelStudy?.timeline(current, account?.accountId || '');
  const sessions = current.sessions[kind] || { included: 0, excluded: 0 };
  const pool = poolOf(kind);
  host.append(el('div', { class: 'quota-context' }, [
    avatar(kind),
    el('div', {}, [
      el('h2', {}, [meta.name + (account?.plan ? ' · ' + account.plan : ''), who ? el('span', { class: 'context-who', text: account.accountLabel || who, title: account.accountLabel || who, translate: 'no' }) : null]),
      el('p', { class: 'muted', text: `${(account?.siblings || 1) > 1 ? `这一家共 ${number(sessions.included)} 个官方会话，用量已按账号分开` : `${number(sessions.included)} 个官方会话`} · ${number(sessions.excluded)} 个中转 / API Key 会话未计入额度` })
    ]),
    el('div', { class: 'context-meta', text: account ? `${date(checkedAt(account))} 更新 · ${number(account.sampleCount)} 个采样点` : '尚无额度采样' })
  ]));
  if (account?.quotaScope === 'account_total') {
    const toSettings = el('button', { type: 'button', class: 'text-btn', text: '只在本机用 Code？在设置里打开' });
    toSettings.addEventListener('click', () => openSettings('accounts'));
    // 说明收进标题旁的感叹号：悬停 / 聚焦才显示，不再常驻一大块
    host.querySelector('.quota-context h2')?.append(infoTip([el('span', { text: '官方已用是整个账号的（含网页聊天、其他设备）。额度上涨时本机没有 Code 请求的时段会被识别为「本机以外」，不计入容量折算；可以在下方时间线里标注这些时段用了什么模型。' }), toSettings], '共享额度说明', 'quota-scope-tip'));
  }
  if (!account) {
    host.append(el('article', { class: 'panel empty large' }, [el('h3', { text: '暂时还没有这个账号的额度数据' }), el('p', { text: `确认 ${meta.source} 已登录官方账号，然后点击「刷新数据」。` }), el('p', { text: '凭据过期或网络错误也可能导致采样失败；这不会影响本机用量统计。' })]));
    if (quotaTimelineNode) host.append(quotaTimelineNode);
    return;
  }
  const blocked = blockNote(kind, true);
  if (blocked) host.append(blocked);
  if (isStale(account)) host.append(el('p', { class: 'stale-note' }, [icon('alert'), `最后一次成功查询是 ${date(checkedAt(account), true)}，已超过 ${staleAfter(account) / 60000} 分钟（可能是网络不通或凭据过期）。以下是历史记录，当前剩余额度需刷新确认。`]));
  else if (account.quiet) host.append(el('p', { class: 'quiet-note' }, [icon('info'), `后台账号，每 30 分钟查一次（设置里开了「后台账号少查一点」）。上次查到是 ${date(checkedAt(account), true)}，点「刷新数据」可以马上查。`]));
  // 这家没有 5 小时窗口（如 SuperGrok 只有周额度）：不放「接口未提供此窗口」的空卡，周额度单独占满一行
  const noFive = !account.five && Boolean(account.week);
  host.append(el('div', { class: 'quota-window-grid' + (noFive ? ' single' : '') }, [noFive ? null : markLayout(windowPanel('5 小时窗口', account.five, account), 'quota:five'), markLayout(windowPanel('周额度窗口', account.week, account), 'quota:week')]));
  const capacity = capacityPanel(account);
  host.append(markLayout(capacity, 'quota:capacity'));
  const hourly = el('div', { class: 'chart' });
  const history = el('article', { class: 'panel' }, [el('div', { class: 'panel-heading' }, [el('h2', { text: '最近 24 小时 · 官方会话用量' })]), hourly, el('p', { class: 'sample-caption', text: '仅统计本机归属该官方账号的会话。横轴按本地时间，含当前未结束的小时。' })]);
  const trend = el('div', { class: 'chart quota-trend' });
  const hasTrendForecast = Boolean(account.week && projectedSpec(account.week, account) && account.trend?.length >= 3 && account.trend.at(-1).at - account.trend[0].at >= 3600000 && account.week.resetAt != null && account.week.resetAt > account.trend.at(-1).at + 5 * 60000 && account.week.resetAt - account.trend[0].at <= 10 * 86400000 && account.trend.at(-1).pct < 100 && projectedSpec(account.week, account).projected > account.trend.at(-1).pct + 0.5);
  const trendPanel = el('article', { class: 'panel' }, [el('div', { class: 'panel-heading' }, [el('h2', { text: '本周额度采样' }), hasTrendForecast ? el('span', { class: 'section-tag', text: '实线已采样 · 虚线预计至重置' }) : null]), trend, el('p', { class: 'sample-caption', text: `手动重置次数：${account.resetCredits ?? '接口未提供'} · 活跃时间占比：${account.week?.activeShare == null ? '样本不足' : percent(account.week.activeShare * 100)}` })]);
  host.append(el('div', { class: 'quota-history-grid' }, [markLayout(history, 'quota:hourly'), markLayout(trendPanel, 'quota:samples')]));
  // 时间线紧跟在这两张图下面
  if (quotaTimelineNode) host.append(quotaTimelineNode);
  const speed = speedPanel(account, kind);
  if (speed) host.append(markLayout(speed, 'quota:speed'));
  host.append(markLayout(accountRequestsPanel(account, meta), 'quota:account'));
  const animate = entering();
  chart(hourly, account.hourly, 'tokens', true, animate);
  trendChart(trend, account.trend, animate, account);
  capacity.draw(animate);
  syncSegs();
}

/* ---------------- 模型速度（额度详情，0.3.35） ---------------- */

/*
 * 这个账号各个模型的输出速度走势。数据是请求经过 TokenPulse 时量到的：官方登录开着透明转发（供应商页 → 透明转发），
 * 或者这个账号在号池里（号池本来就走本地路由，0.3.36 起也量）。转发记录永久保存，所以能一直往回看。
 * 一个账号会用好几个模型，画法是「一个模型一行」，所有行共用同一条时间轴。两件事分开画：
 * - 模型之间比快慢：右边的数字（整段时间的中位数）和一条**按同一刻度**画的对比条；
 * - 一个模型自己是变快还是变慢：中间的走势线，**用这一行自己的刻度**（左边标着上下限）。
 *   走势要是也用同一刻度，慢的模型会被快的压成贴底的一条平线，什么都看不出来。
 * 点 = 那段时间的中位数，竖线 = 中间一半请求的范围。模型再多也只是多几行，不用靠颜色分辨。
 */
const SPEED_RANGES = [[1, '24 小时'], [7, '7 天'], [30, '30 天'], [0, '全部']];
const speedCache = new Map();
function speedSeconds(ms) { return (ms >= 10000 ? Math.round(ms / 1000) : Math.round(ms / 100) / 10) + ' 秒'; }
/** 刻度上限取个整：12 → 15，37 → 40，68 → 80，140 → 150。 */
function speedCeil(value) {
  if (!(value > 0)) return 10;
  const base = 10 ** Math.floor(Math.log10(value));
  return [1, 1.5, 2, 3, 4, 5, 6, 8, 10].map(step => step * base).find(step => step >= value * 1.05) || 10 * base;
}
function speedBucketLabel(at, bucketMs) {
  const day = new Date(at), locale = dateLocale();
  if (bucketMs <= 3600000) return day.toLocaleString(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  const text = day.toLocaleDateString(locale, { year: day.getFullYear() === new Date().getFullYear() ? undefined : 'numeric', month: 'numeric', day: 'numeric' });
  return bucketMs > 86400000 ? `${text} 起的一周` : text;
}
/** custom：数据不是从转发记录来的账号（DeepSeek 的速度是 Harness 自己记在日志里的），{ tag, hint, load(days), empty() }。 */
function speedPanel(account, kind, custom = null) {
  state.speedRange ??= 1;
  const panel = el('article', { class: 'panel speed-panel' });
  const body = el('div', { class: 'speed-body' });
  const seg = el('div', { class: 'seg compact', 'aria-label': '时间范围' }, [el('span', { class: 'seg-thumb', 'aria-hidden': true }),
    ...SPEED_RANGES.map(([days, label]) => el('button', { type: 'button', 'data-speed-range': String(days), class: state.speedRange === days ? 'on' : null, text: label }))]);
  panel.append(el('div', { class: 'panel-heading capacity-heading' }, [
    el('div', {}, [el('h2', {}, ['模型速度 ', el('span', { class: 'section-tag', text: custom?.tag || account.accountLabel || META[kind].name + ' 账号' })]), el('p', { text: custom?.hint || '每个模型每秒输出多少 Token。请求经过 TokenPulse 时量出来：开着「透明转发」，或者这个账号在号池里。记录永久保存。' })]),
    seg,
  ]), body);
  const load = () => {
    const key = [kind, account.accountId || '', state.speedRange].join('|');
    if (speedCache.has(key)) drawSpeed(body, speedCache.get(key), kind, custom); else body.replaceChildren(empty('正在读取…'));
    Promise.resolve(custom ? custom.load(state.speedRange) : api.passSpeedAccount?.(kind, account.accountId || '', state.speedRange)).then(data => {
      speedCache.set(key, data || null);
      if (speedCache.size > 24) speedCache.delete(speedCache.keys().next().value);
      if (panel.isConnected && key === [kind, account.accountId || '', state.speedRange].join('|')) keepScroll(() => drawSpeed(body, data, kind, custom));
    }).catch(() => { if (panel.isConnected && key === [kind, account.accountId || '', state.speedRange].join('|')) body.replaceChildren(empty('速度记录读取失败，请重试。')); });
  };
  seg.addEventListener('click', event => {
    const button = event.target.closest('[data-speed-range]');
    if (!button) return;
    state.speedRange = Number(button.dataset.speedRange);
    for (const item of seg.querySelectorAll('button')) item.classList.toggle('on', item === button);
    syncSeg(seg);
    load();
  });
  load();
  return panel;
}
function drawSpeed(body, data, kind, custom = null) {
  if ((!data || !data.models.length) && custom) { body.replaceChildren(custom.empty()); return; }
  if (!data || !data.models.length) {
    const open = el('button', { type: 'button', class: 'btn', text: '去打开透明转发' });
    open.addEventListener('click', () => { navigate('providers'); window.PulseProviders?.open('pass'); });
    body.replaceChildren(el('div', { class: 'empty speed-empty' }, [el('p', { text: '这段时间还没有量到这个账号的速度。在供应商页打开「透明转发」，重新打开工具用一会儿，这里就会有走势；这个账号在号池里使用时也会量到。' }), open]));
    return;
  }
  const max = speedCeil(data.max), bucketMs = data.bucketMs;
  const end = data.from + Math.max(1, Math.ceil((data.to - data.from) / bucketMs)) * bucketMs, span = end - data.from;
  const xOf = bucket => Math.min(100, Math.max(0, (bucket.at + bucketMs / 2 - data.from) / span * 100));
  const tip = el('div', { class: 'tooltip speed-tip', hidden: '' });
  const rows = data.models.map((model, index) => {
    const plot = el('div', { class: 'speed-plot' });
    // 这一行自己的刻度：上下各留一点空，取整
    const lowest = Math.min(...model.buckets.map(bucket => bucket.low)), highest = Math.max(...model.buckets.map(bucket => bucket.high));
    const pad = Math.max((highest - lowest) * 0.18, highest * 0.06, 1);
    const floor = Math.max(0, Math.floor(lowest - pad)), ceil = Math.ceil(highest + pad);
    const yOf = value => 100 - Math.min(100, Math.max(0, (value - floor) / (ceil - floor) * 100));
    const frame = svg('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
    frame.append(svg('line', { class: 'speed-grid', x1: 0, x2: 100, y1: 50, y2: 50 }), svg('line', { class: 'speed-grid base', x1: 0, x2: 100, y1: 100, y2: 100 }));
    const points = model.buckets.map(bucket => [xOf(bucket), yOf(bucket.median), bucket]);
    if (points.length > 1) {
      // 点太少时那片范围只是个歪三角，不画（竖线已经标了范围）
      if (points.length >= 6) frame.append(svg('polygon', { class: 'speed-band', points: [...model.buckets.map(bucket => `${xOf(bucket).toFixed(2)},${yOf(bucket.high).toFixed(2)}`), ...model.buckets.slice().reverse().map(bucket => `${xOf(bucket).toFixed(2)},${yOf(bucket.low).toFixed(2)}`)].join(' ') }));
      frame.append(svg('polyline', { class: 'speed-line', points: points.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' ') }));
    }
    plot.append(frame);
    // 点和竖线用普通元素按百分比摆：图拉宽了它们也不变形。点多了就画小一点，只有最新的那个是大的
    const dense = points.length > 62;
    plot.classList.toggle('many', points.length > 12);
    const marks = points.map(([x, y, bucket]) => {
      const whisker = el('i', { class: 'speed-whisker' }), dot = el('i', { class: 'speed-dot' });
      whisker.style.left = dot.style.left = x + '%';
      whisker.style.top = yOf(bucket.high) + '%'; whisker.style.height = Math.max(0, yOf(bucket.low) - yOf(bucket.high)) + '%';
      dot.style.top = y + '%';
      if (!dense) plot.append(whisker);
      if (bucket === model.buckets.at(-1)) dot.classList.add('last');
      if (!dense || bucket === model.buckets.at(-1)) plot.append(dot);
      return dot;
    });
    const showTip = event => {
      const box = plot.getBoundingClientRect(), at = (event.clientX - box.left) / box.width * 100;
      let nearest = 0;
      points.forEach(([x], i) => { if (Math.abs(x - at) < Math.abs(points[nearest][0] - at)) nearest = i; });
      const bucket = points[nearest][2];
      marks.forEach((dot, i) => dot.classList.toggle('on', i === nearest));
      tip.textContent = [`${model.estimated ? '≈ ' : ''}${model.model}${model.fast ? '（快速）' : ''} · ${speedBucketLabel(bucket.at, bucketMs)}`, `中位 ${model.estimated ? '≈ ' : ''}${bucket.median} Token/秒`, model.estimated ? '按会话日志时间戳估算' : '', bucket.count > 1 ? `中间一半 ${bucket.low} – ${bucket.high}` : '', `${number(bucket.count)} 次请求`, bucket.firstTokenMs == null ? '' : `首字 ${speedSeconds(bucket.firstTokenMs)}`].filter(Boolean).join(String.fromCharCode(10));
      tip.hidden = false;
      const wide = tip.offsetWidth, left = Math.min(window.innerWidth - wide - 12, Math.max(12, event.clientX + 14));
      tip.style.left = left + 'px'; tip.style.top = Math.max(12, event.clientY - tip.offsetHeight - 12) + 'px';
    };
    plot.addEventListener('mousemove', showTip);
    plot.addEventListener('mouseleave', () => { tip.hidden = true; marks.forEach(dot => dot.classList.remove('on')); });
    const fill = el('i');
    fill.style.width = Math.max(2, Math.min(100, model.tokensPerSec / max * 100)) + '%';
    return stagger(el('div', { class: 'speed-row', role: 'row' }, [
      el('div', { class: 'speed-name', role: 'cell' }, [el('b', { title: model.model }, [model.estimated ? el('span', { class: 'speed-est', text: '≈', title: '按会话日志的时间戳估算：从发出请求到回复写进日志的用时，包含首字之前的等待，比真实出字速度偏慢。打开透明转发或走本地路由能量到准确的。' }) : null, el('span', { text: model.model, translate: 'no' }), model.estimated ? el('span', { class: 'section-tag speed-est-tag', text: '估算', title: '按会话日志的时间戳估算：从发出请求到回复写进日志的用时，包含首字之前的等待，比真实出字速度偏慢。打开透明转发或走本地路由能量到准确的。' }) : null, model.fast ? el('span', { class: 'section-tag speed-fast', text: '快速', title: '快速模式的请求（Codex 的 Fast / priority，Claude Code 的 /fast）单独一行，不和普通模式混着算' }) : null]), el('small', { text: `${number(model.count)} 次${model.firstTokenMs == null ? '' : ` · 首字 ${speedSeconds(model.firstTokenMs)}`}` })]),
      el('div', { class: 'speed-scale', 'aria-hidden': 'true', title: `这一行走势的刻度：${floor} – ${ceil} Token/秒` }, [el('span', { text: String(ceil), translate: 'no' }), el('span', { text: String(floor), translate: 'no' })]),
      plot,
      el('div', { class: 'speed-value', role: 'cell', title: model.count > 1 ? `中间一半请求在 ${model.low} – ${model.high} Token/秒` : null }, [el('span', {}, [el('strong', { text: (model.estimated ? '≈ ' : '') + model.tokensPerSec, translate: 'no' }), el('small', { text: 'Token/秒' })]), el('div', { class: 'speed-bar' }, [fill])]),
    ]), index);
  });
  const axis = el('div', { class: 'speed-row speed-axis', 'aria-hidden': 'true' }, [el('span'), el('span'), el('div', { class: 'speed-axis-labels' }, [el('span', { text: speedBucketLabel(data.from, bucketMs === 3600000 ? bucketMs : 86400000) }), el('span', { text: '现在' })]), el('span')]);
  const speedTip = `点是那段时间（${bucketMs <= 3600000 ? '一小时' : bucketMs > 86400000 ? '一周' : '一天'}）的中位数，竖线是中间一半请求的范围。走势线每一行用自己的刻度（左边标着上下限），看的是这个模型自己变快还是变慢；模型之间比快慢看右边：数字是整段时间的中位数，下面的条都按 0 – ${max} Token/秒画。速度 = 输出 Token ÷ 出字用的时间（含思考）。`;
  body.replaceChildren(el('div', { class: 'speed-rows', role: 'table', 'aria-label': '各模型的速度走势' }, [...rows, axis]), tip,
    el('div', { class: 'sample-caption panel-title-with-tip' }, [el('span', { text: `中位输出速度（0 – ${max} Token/秒）` }), infoTip(speedTip, '速度计算说明', '', 'help')]));
}

/* ---------------- 用量明细 ---------------- */

function cacheHitPct(row) {
  const input = Number(row?.input) || 0;
  if (input <= 0) return null;
  const read = Math.max(0, Number(row?.cacheRead) || 0);
  return Math.min(100, (read / input) * 100);
}
function cacheHitText(row) {
  const pct = cacheHitPct(row);
  if (pct == null) return '—';
  if (pct === 0) return '0%';
  return pct >= 99.95 ? '100%' : pct >= 10 ? pct.toFixed(1) + '%' : pct >= 0.1 ? pct.toFixed(1) + '%' : '<0.1%';
}
function contextFillPct(row) {
  const input = Number(row?.input) || 0, limit = Number(row?.contextLimit) || 0;
  if (!(input > 0) || !(limit > 0)) return null;
  return Math.min(100, (input / limit) * 100);
}
function contextFillText(row) {
  const pct = contextFillPct(row);
  if (pct == null) return '';
  return pct >= 10 ? Math.round(pct) + '%' : pct >= 0.1 ? pct.toFixed(1) + '%' : '<0.1%';
}
function inputCell(row) {
  const pct = contextFillPct(row);
  const pctText = contextFillText(row);
  const tone = pct == null ? '' : pct >= 85 ? 'is-high' : pct >= 65 ? 'is-warn' : 'is-ok';
  const title = pct == null
    ? `${number(row.input)}${row.compaction ? ' · 自动压缩调用' : ''}`
    : `输入 ${number(row.input)} / 上下文窗口 ${tokens(row.contextLimit)}（水位 ${pct.toFixed(1)}%）${row.compaction ? ' · 自动压缩调用' : ''}`;
  return el('td', { class: 'n cache-cell', title }, [
    el('span', { class: 'cache-read-val' }, qty(row.input)),
    pct != null ? el('small', { class: `ctx-rate ${tone}`, text: `水位 ${pctText}` }) : null,
  ].filter(Boolean));
}
function reasoningPct(row) {
  const out = Number(row?.output) || 0, rea = Number(row?.reasoning) || 0;
  if (!(out > 0) || !(rea > 0)) return null;
  return Math.min(100, (rea / out) * 100);
}
function reasoningText(row) {
  const pct = reasoningPct(row);
  if (pct == null) return '';
  return pct >= 10 ? Math.round(pct) + '%' : pct >= 0.1 ? pct.toFixed(1) + '%' : '<0.1%';
}
function outputCell(row) {
  const pct = reasoningPct(row);
  const pctText = reasoningText(row);
  const title = pct == null
    ? number(row.output)
    : `输出 ${number(row.output)}（含推理思考 ${number(row.reasoning)}，占输出 ${pct.toFixed(1)}%）`;
  return el('td', { class: 'n cache-cell', title }, [
    el('span', { class: 'cache-read-val' }, qty(row.output)),
    pct != null ? el('small', { class: 'reason-rate' + (pct >= 70 ? ' is-heavy' : ''), text: `思考 ${pctText}` }) : null,
  ].filter(Boolean));
}
function cacheReadCell(row) {
  const pct = cacheHitPct(row);
  const hitText = cacheHitText(row);
  const tone = pct == null ? 'is-empty' : pct >= 60 ? 'is-high' : pct >= 20 ? 'is-mid' : pct > 0 ? 'is-low' : 'is-zero';
  const title = pct == null ? `${number(row.cacheRead)}（无输入）` : `缓存读取 ${number(row.cacheRead)} / 输入 ${number(row.input)}（命中率 ${hitText}）`;
  return el('td', { class: 'n cache-cell', title }, [
    el('span', { class: 'cache-read-val' }, qty(row.cacheRead)),
    el('small', { class: `cache-hit-rate ${tone}`, text: pct == null ? '—' : `命中 ${hitText}` }),
  ]);
}

function renderRecords() {
  // 搜索统一在流水查询中执行，排序不修改汇总原始数组。
  filteredRecords = [...analysis.selected].sort((a, b) => state.sort === 'day' ? b.day.localeCompare(a.day) || b.tokens - a.tokens : b[state.sort] - a[state.sort] || b.day.localeCompare(a.day));
  const pageSize = 15, pages = Math.max(1, Math.ceil(filteredRecords.length / pageSize));
  state.tablePage = Math.min(state.tablePage, pages - 1);
  const visible = filteredRecords.slice(state.tablePage * pageSize, (state.tablePage + 1) * pageSize);
  $('record-count').textContent = `${number(filteredRecords.length)} 条`;
  $('export-csv').disabled = Boolean(analysis.loading || analysis.error) || !filteredRecords.length;
  $('records').replaceChildren(...visible.map((row, i) => stagger(el('tr', {}, [
    el('td', {}, [row.day, el('small', {}, [miniLogo(row.source), row.source])]), el('td', { class: 'model-cell', text: row.model, title: row.model }),
    ...['requests', 'input', 'output'].map(key => el('td', { class: 'n', title: number(row[key]) }, qty(row[key]))),
    cacheReadCell(row),
    el('td', { class: 'n token-strong', title: number(row.tokens) }, qty(row.tokens)),
    el('td', { class: 'n', text: row.priced === false ? '未定价' : money(row.costUsd) })
  ]), i)));
  if (!visible.length) $('records').append(el('tr', {}, [el('td', { colspan: 8, class: 'empty', text: analysis.error ? '筛选统计读取失败，请重试。' : analysis.loading ? '正在读取请求记录…' : '没有匹配的记录，试试其他时间、工具或关键词。' })]));
  $('pagination-label').textContent = `第 ${state.tablePage + 1} / ${pages} 页 · 共 ${number(filteredRecords.length)} 条匹配明细`;
  $('prev-page').disabled = state.tablePage === 0; $('next-page').disabled = state.tablePage >= pages - 1;
  const dailyInput = $('daily-page-input'), dailyGo = $('daily-page-go');
  if (dailyInput && dailyGo) { dailyInput.max = String(pages); dailyInput.value = String(state.tablePage + 1); dailyInput.disabled = pages <= 1; dailyGo.disabled = pages <= 1; }
}
function renderUsage() {
  const t = analysis.total;
  $('token-breakdown').replaceChildren(...[['输入 Tokens', 'input', '含缓存读取与写入'], ['输出 Tokens', 'output', '含推理 Tokens'], ['缓存读取', 'cacheRead', '输入的一部分'], ['缓存写入', 'cacheWrite', '输入的一部分'], ['推理 Tokens', 'reasoning', '输出的一部分']].map(([label, key, note]) => {
    const value = el('span', { class: 'num' });
    if (analysis.loading || analysis.error) value.textContent = '—';
    else countTo(value, 'breakdown:' + key, t[key], amount);
    const approx = analysis.loading || analysis.error ? '' : cnApprox(t[key]);
    return el('div', { class: 'breakdown-item' }, [el('small', { text: label }), el('strong', { title: number(t[key]) }, [value, approx ? el('small', { class: 'cn-approx', text: approx }) : null]), el('span', { text: note })]);
  }));
  window.PulseInsights?.render(analysis, entering());
  window.PulseProjects?.render();
  window.PulseUsageSessions?.render();
  window.PulseCache?.render();
  renderRecords();
  revealDetailResults();
}

/* ---------------- 额度详情：这个账号的请求 ---------------- */

/**
 * 额度是「当前使用」那个账号的，这里把同一个账号发出的请求接在下面：当前 5 小时 / 周窗口里用了多少、
 * 核验结果、最近几次请求，以及这个工具下各账号的分布（多账号时）。
 * 按窗口查流水要走 worker，异步回来；结果按条件缓存，定时刷新时先用缓存画，免得面板一空一满、页面跳。
 */
const accountPanelCache = new Map();
function accountRequestsPanel(account, meta) {
  const panel = el('article', { class: 'panel account-requests' });
  const now = Date.now();
  const weekStart = account.week?.startAt ?? now - 7 * 86400000;
  const fiveStart = account.five?.startAt;
  const key = [account.kind, account.accountId, weekStart, fiveStart, current?.scannedAt].join('|');
  const draw = data => drawAccountRequests(panel, account, meta, data);
  const cached = accountPanelCache.get(key) || [...accountPanelCache.entries()].reverse().find(([k]) => k.startsWith(`${account.kind}|${account.accountId}|`))?.[1];
  draw(cached || null);
  if (accountPanelCache.has(key)) return panel;
  const base = { from: D.dayKey(Math.min(weekStart, fiveStart ?? weekStart)), to: D.dayKey(now), source: meta.source, status: 'all', search: '', sort: 'time', page: 0 };
  Promise.all([
    api.requests({ ...base, since: weekStart, pageSize: 8, account: account.accountId || 'none' }),
    fiveStart ? api.requests({ ...base, since: fiveStart, pageSize: 1, account: account.accountId || 'none' }) : Promise.resolve(null)
  ]).then(([week, five]) => {
    if (!week) return;
    accountPanelCache.set(key, { week, five });
    if (accountPanelCache.size > 12) accountPanelCache.delete(accountPanelCache.keys().next().value);
    if (panel.isConnected) keepScroll(() => draw({ week, five }));
  }).catch(() => { if (panel.isConnected) panel.querySelector('.account-requests-body')?.replaceChildren(empty('请求记录读取失败，请重试。')); });
  return panel;
}
function drawAccountRequests(panel, account, meta, data) {
  const label = account.accountLabel || meta.name + ' 账号';
  const openAll = el('button', { class: 'text-btn' }, ['在请求记录里查看全部', icon('arrow')]);
  openAll.addEventListener('click', () => {
    state.reqAccount = account.accountId || ''; state.reqStatus = 'all'; state.reqPage = 0; $('request-status').value = 'all';
    showUsageView('requests');
    navigate('usage');
  });
  const heading = el('div', { class: 'panel-heading' }, [
    el('div', {}, [el('h2', {}, ['这个账号的请求 ', el('span', { class: 'section-tag', text: label })]), el('p', { text: '本机 CLI 用这个账号发出的请求，按 CLI 当时登录的账号归属。' })]),
    openAll
  ]);
  const body = el('div', { class: 'account-requests-body' });
  panel.replaceChildren(heading, body);
  if (!data) { body.append(el('p', { class: 'muted', text: '正在读取这个账号的请求…' })); return; }
  const { week, five } = data;
  const verdicts = week.counts;
  const inferred = (week.accounts.find(item => item.id === (account.accountId || 'none'))?.inferred) || 0;
  const cards = [
    five ? metric('当前 5 小时窗口', amount(five.tokens), { unit: 'Tokens', approx: cnApprox(five.tokens), sub: `${number(five.counts.all)} 次请求 · ${money(five.costUsd)}` }) : null,
    metric('当前周窗口', amount(week.tokens), { unit: 'Tokens', approx: cnApprox(week.tokens), sub: `${number(verdicts.all)} 次请求 · ${money(week.costUsd)}` }),
    metric('型号核验', number(verdicts.mismatch + verdicts.suspect), {
      unit: '次异常', tone: verdicts.mismatch + verdicts.suspect ? 'warn' : '',
      sub: `${number(verdicts.match)} 次一致 · ${number(verdicts.unverified)} 次无法核验`
    })
  ].filter(Boolean);
  body.append(metricGroup('本周窗口', 'requests', cards, cards.length === 2 ? 'two' : ''));
  if (inferred) body.append(el('p', { class: 'sample-caption', text: `其中 ${number(inferred)} 次是 TokenPulse 开始记录登录之前的请求，按最早记下的账号推断。` }));
  if (week.rows.length) {
    body.append(el('div', { class: 'table-scroll compact-table' }, [el('table', {}, [
      el('thead', {}, [el('tr', {}, ['时间', '项目', '型号', 'Tokens', '参考费用', '核验'].map((text, i) => el('th', { class: i === 3 || i === 4 ? 'n' : '', text })))]),
      el('tbody', {}, week.rows.map(row => { const t = clock(row.at); return el('tr', { class: `request-row ${row.status}` }, [
        el('td', { class: 'request-time', title: t.full }, [el('b', { text: `${t.day} ${t.time}` })]),
        el('td', { class: 'project-cell', text: projectOf(row.cwd), title: row.cwd || '', translate: row.cwd ? 'no' : null }),
        modelCell(row),
        el('td', { class: 'n token-strong', title: number(row.tokens) }, qty(row.tokens)),
        el('td', { class: 'n', text: row.priced ? money(row.costUsd) : '未定价' }),
        el('td', {}, [el('span', { class: 'badge ' + VERIFY_TONE[row.status], text: row.statusLabel, title: row.reasons[0] || '' })])
      ]); }))
    ])]));
  } else {
    body.append(el('p', { class: 'muted account-empty', text: '当前周窗口里还没有从本机发出、归到这个账号的请求。' }));
  }
  // 这个工具下不止一个账号（或者有走中转的）：列出各账号本周的量
  const others = week.accounts.filter(item => item.source === meta.source);
  if (others.length > 1 || (others.length === 1 && others[0].id !== (account.accountId || 'none'))) {
    body.append(el('div', { class: 'account-split' }, [
      el('h3', {}, [icon('user'), `本周 ${meta.source} 各账号`]),
      ...others.map(item => el('div', { class: 'account-split-row' + (item.id === account.accountId ? ' current' : '') }, [
        el('span', { class: 'account-split-name', text: accountName(item), title: accountName(item) }),
        el('span', { text: `${number(item.requests)} 次` }),
        el('span', { text: `${tokens(item.tokens)} Tokens` }),
        el('span', { text: money(item.costUsd) })
      ]))
    ]));
  }
}

/* ---------------- 请求记录与型号核验 ---------------- */

const VERIFY_TONE = { match: 'good', mismatch: 'critical', suspect: 'warning', unverified: 'neutral' };
const REQUEST_COLUMNS = [['time', '时间'], ['source', '工具'], ['provider', '供应商'], ['accountLabel', '账号'], ['accountBasis', '账号依据'], ['project', '项目'], ['cwd', '工作目录'], ['requested', '请求型号'], ['returned', '返回型号'], ['effort', '思考等级'], ['effortSource', '等级来源'], ['statusLabel', '核验'], ['reason', '核验说明'], ['channel', '响应格式'], ['input', '输入 tokens（含缓存）'], ['contextRate', '上下文水位'], ['output', '输出 tokens'], ['reasoningRate', '推理占比'], ['cacheRead', '缓存读取'], ['cacheHitRate', '缓存命中率'], ['cacheWrite', '缓存写入'], ['reasoning', '推理 tokens'], ['autoStepText', '连续自动轮次'], ['tokens', '总 tokens'], ['quotaFive', '5 小时额度占用（估算）'], ['quotaWeek', '周额度占用（估算）'], ['costUsd', '参考费用 USD'], ['responseId', '响应 ID'], ['requestId', '请求 ID'], ['session', '会话'], ['firstTokenMs', '首字延迟（毫秒）'], ['totalMs', '总耗时（毫秒）'], ['tokensPerSec', '输出速度（Token/秒）'], ['routeVia', '经由']];
let requestPage = null, requestSeq = 0, requestKey = '', requestError = false;
const openRequests = new Set();
function projectOf(cwd) { return cwd ? cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || cwd : '—'; }
function clock(at) {
  const d = new Date(at), pad = n => String(n).padStart(2, '0');
  return { day: `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`, time: `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`, full: d.toLocaleString(dateLocale(), { hour12: false }) };
}
function hasDetailFilters() { return state.models.length || state.project || state.channel !== 'all' || state.reqAccount || state.reqSession || state.reqStatus !== 'all' || state.reqSearch.trim(); }
window.filterRequestsBySession = function filterRequestsBySession(session, label = '') {
  state.reqSession = session || '';
  state.reqSessionLabel = session ? (label || session) : '';
  showUsageView('requests');
  requeryRequests();
};
const detailCache = new Map();
function detailAnalysis() {
  const query = requestQuery({ page: 0, pageSize: 1, sort: 'time', aggregate: true, filteredAggregate: true });
  const key = JSON.stringify(query) + '|' + current.now + '|' + current.scannedAt;
  if (!detailCache.has(key)) {
    detailCache.set(key, null);
    const previous = { ...query };
    if (isPreciseRange() && state.since != null) {
      const curUntil = state.until ?? current.now;
      const span = Math.max(60_000, curUntil - state.since + 1);
      previous.since = state.since - span; previous.until = state.since - 1;
      previous.from = D.dayKey(previous.since); previous.to = D.dayKey(previous.until);
    } else {
      const days = D.dayCount(state.from, state.to);
      previous.from = D.shift(state.from, -days); previous.to = D.shift(state.from, -1);
      previous.since = undefined; previous.until = undefined;
    }
    Promise.all([api.requests(query), api.requests(previous)]).then(([cur, prev]) => {
      if (!cur || !prev || !cur.aggregate || !prev.aggregate) { detailCache.delete(key); return; }
      detailCache.set(key, { cur: cur.aggregate, prev: prev.aggregate });
      while (detailCache.size > 8) detailCache.delete(detailCache.keys().next().value);
      if (current && state.page === 'usage' && JSON.stringify(requestQuery({ page: 0, pageSize: 1, sort: 'time', aggregate: true, filteredAggregate: true })) === JSON.stringify(query)) render(current);
    }).catch(() => {
      // 保留失败状态，避免定时重绘反复查询；用户重试或改变条件后再读取。
      detailCache.set(key, { error: true });
      if (current && state.page === 'usage' && JSON.stringify(requestQuery({ page: 0, pageSize: 1, sort: 'time', aggregate: true, filteredAggregate: true })) === JSON.stringify(query)) {
        render(current);
        showStatus('筛选统计读取失败，请重试。', true);
      }
    });
  }
  const data = detailCache.get(key);
  const result = D.analyze(data?.cur?.rows || [], state.from, state.to, state.source);
  result.previous = D.sum(data?.prev?.rows || []);
  result.hours = data?.cur?.hours || null;
  const hourly = data?.cur?.hours ? rangeHourSeries(data.cur.hours) : null;
  if (hourly) result.hourly = hourly;
  result.loading = !data;
  result.error = Boolean(data?.error);
  return result;
}
function buildQuotaWindowHints() {
  const out = [];
  for (const acc of current?.accounts || []) {
    if (!acc.accountId) continue;
    for (const p of acc.capacityHistory?.five?.points || []) {
      if (p.capacityTokens > 0) out.push({ account: acc.accountId, startAt: p.startAt, endAt: p.endAt ?? p.resetAt, fiveTokens: p.capacityTokens });
    }
    for (const p of acc.capacityHistory?.week?.points || []) {
      if (p.capacityTokens > 0) out.push({ account: acc.accountId, startAt: p.startAt, endAt: p.endAt ?? p.resetAt, weekTokens: p.capacityTokens });
    }
  }
  const agy = window.AntigravityQuota?.quotaWindows?.();
  if (Array.isArray(agy) && agy.length) out.push(...agy);
  return out;
}
function requestQuery(extra = {}) {
  const effectiveSort = extra.sort || state.reqSort;
  const quotaWindows = effectiveSort === 'quota' ? buildQuotaWindowHints() : undefined;
  return { from: state.from, to: state.to, since: state.since, until: state.until, source: state.source, status: state.reqStatus, search: state.reqSearch.trim(), sort: state.reqSort, page: state.reqPage, pageSize: 20, account: state.reqAccount || undefined, session: state.reqSession || undefined, models: state.models, project: state.project || undefined, channel: state.channel, ...(quotaWindows?.length ? { quotaWindows } : {}), ...extra };
}
/** 流水在主进程的 worker 里查；同样的条件、账本也没更新时直接用上一次的结果重画。 */
async function loadRequests() {
  const query = requestQuery();
  const key = JSON.stringify(query) + '|' + (current?.scannedAt || '');
  // 相同条件正在读取或已经失败时，不因统计回调重绘再开一个 worker。
  if (key === requestKey) { if (requestPage) { drawRequests(); revealDetailResults(); } return; }
  requestKey = key;
  requestError = false;
  requestPage = null;
  $('export-requests').disabled = true;
  const seq = ++requestSeq;
  if (!requestPage) $('request-rows').replaceChildren(el('tr', {}, [el('td', { colspan: 10, class: 'empty', text: '正在读取请求记录…' })]));
  try {
    const page = await api.requests(query);
    if (seq !== requestSeq) return;
    if (!page) { requestKey = ''; return; }
    requestPage = page; state.reqPage = page.page; syncDetailOptions(page); syncAccountOptions(page);
    // 查询是异步回来的，不在 render() 的滚动锁里；定时刷新时整表重画，同样要锁
    keepScroll(drawRequests);
    revealDetailResults();
    $('retry-detail-query').hidden = !analysis?.error;
  } catch {
    if (seq === requestSeq) {
      requestError = true;
      $('request-rows').replaceChildren(el('tr', {}, [el('td', { colspan: 10, class: 'empty', text: '请求记录读取失败，请重试。' })]));
      $('retry-detail-query').hidden = false;
      showStatus('请求记录读取失败，请重试。', true);
    }
  }
}
/** 核验结论的筛选标签。和上面的用量卡片放一起时四张大卡太重复，改成一排小标签。 */
function verifyChip(status, label, value, extra = '') {
  // 不一致 / 存疑为 0 时不上色，免得一片红黄吓人
  const tone = status === 'all' || (!value && status !== 'match') ? '' : VERIFY_TONE[status];
  return el('button', { class: `verify-chip ${tone}${state.reqStatus === status ? ' on' : ''}`, 'data-verify': status, 'aria-pressed': String(state.reqStatus === status) }, [
    status === 'all' ? null : el('i', { 'aria-hidden': 'true' }),
    el('span', { text: label }), el('b', { text: number(value) }), extra ? el('small', { text: extra }) : null
  ]);
}
/* 延迟：经 TokenPulse 转发（透明转发 / 本地路由）的请求才量得到 */
const secs = ms => { const total = Math.round(ms / 1000); return ms >= 59500 ? `${Math.floor(total / 60)}m ${total % 60}s` : `${(ms / 1000).toFixed(2)}s`; };
function latencyTone(timing) {
  const first = timing.firstTokenMs ?? timing.firstByteMs;
  return first == null ? 'none' : first < 5000 ? 'fast' : first < 15000 ? 'mid' : 'slow';
}
function latencyCell(row) {
  const t = row.timing;
  const allowEstimate = row.source !== 'Antigravity' && row.source !== 'DeepSeek Harness';
  if (!t && allowEstimate && row.estimate) {
    // 0.3.53：没经过 TokenPulse 且没有原生测速的，按会话日志的时间戳估算（标「≈」，没有首字）
    const line = (label, value) => el('span', {}, [el('small', { text: label }), el('b', { translate: 'no', text: value })]);
    return el('td', { class: 'request-latency estimated', title: '按会话日志的时间戳估算：从发出请求到回复写进日志的用时，包含首字之前的等待，比真实出字速度偏慢。打开透明转发或走本地路由能量到准确的。' }, [el('div', {}, [line('用时', '≈ ' + secs(row.estimate.ms)), line('速度', `≈ ${row.estimate.tokensPerSec} t/s`)])]);
  }
  if (!t || (t.ms == null && t.firstByteMs == null && t.firstTokenMs == null)) return el('td', { class: 'request-latency empty', title: '这次请求没有经过 TokenPulse 转发，量不到延迟。打开「供应商 → 透明转发」，或者走本地路由（第三方供应商、号池）的请求会有。', text: '—' });
  const first = t.firstTokenMs ?? t.firstByteMs;
  const line = (label, value) => el('span', {}, [el('small', { text: label }), el('b', { translate: 'no', text: value })]);
  const isAgy = t.provider === 'Antigravity';
  const via = isAgy ? 'Antigravity 本地记录' : t.pass ? '透明转发' : '本地路由';
  const modeText = t.stream === false ? (isAgy ? '整包返回' : '非流式') : '流式';
  const tipParts = [`${via} · ${modeText}`];
  if (t.thinkingMs > 0) tipParts.push(`思考 ${secs(t.thinkingMs)}`);
  if (isAgy && first != null && (t.thinkingMs > 0 || row.reasoning > 0)) tipParts.push('首字含模型思考与首包等待');
  if (t.tokensPerSec == null && t.avgTokensPerSec != null) tipParts.push('速度 ≈ 按总耗时估算，不计入速度走势');
  const speedText = t.tokensPerSec != null ? `${t.tokensPerSec} t/s` : t.avgTokensPerSec != null ? `≈ ${t.avgTokensPerSec} t/s` : '—';
  return el('td', { class: 'request-latency ' + latencyTone(t), title: tipParts.join(' · ') }, [el('div', {}, [
    line('首字', first == null ? '—' : secs(first)), line('总耗时', t.ms == null ? '—' : secs(t.ms)), line('速度', speedText)])]);
}
function modelCell(row) {
  const main = row.returned || row.requested || row.model;
  let sub = null;
  if (row.status === 'mismatch') sub = [icon('alert'), `请求的是 ${row.requested}`];
  else if (!row.returned) sub = ['返回型号未记录'];
  else if (!row.requested) sub = ['请求型号未记录'];
  // [1m] 只是 Claude Code 标的 1M 上下文，响应里本来就没有，不值得单独写一行
  else if (row.requested.replace(/\[[^\]]*\]$/, '') !== row.returned) sub = [`请求 ${row.requested}`];
  const auto = row.autoStep || (row.calls >= 2 ? row.calls : 0);
  const tags = [
    row.effort ? el('span', { class: 'request-tag', translate: 'no', title: '思考等级', text: row.effort }) : null,
    row.timing?.fast ? el('span', { class: 'request-tag', title: '快速模式', text: '快速' }) : null,
    row.compaction ? el('span', { class: 'request-tag compact-tag', title: '上下文快满时触发的自动压缩调用', text: '自动压缩' }) : null,
    auto >= 3 ? el('span', {
      class: 'request-tag ' + (auto >= 8 ? 'auto-runaway' : 'auto-step-tag'),
      title: auto >= 8 ? `无人工介入连续第 ${number(auto)} 步自动调用（注意后台持续消耗额度）` : `同一条用户指令下 Agent 连续第 ${number(auto)} 步自动调用`,
      text: auto >= 8 ? `连续自动 #${number(auto)}` : `自动 #${number(auto)}`,
    }) : null,
  ].filter(Boolean);
  return el('td', { class: 'request-model' }, [el('b', { text: main, title: main }), sub ? el('small', {}, sub) : null, tags.length ? el('div', { class: 'request-tags' }, tags) : null].filter(Boolean));
}
/* 账号 */
const ACCOUNT_BASIS = { session: '会话记录', timeline: '登录时间线', inferred: '推断', route: '号池转发记录', 'route-window': '号池转发记录（按时间）' };
const ACCOUNT_BASIS_HINT = {
  session: '会话文件里直接记下了这个账号',
  timeline: '按请求时间，对上当时 CLI 登录的账号',
  inferred: 'TokenPulse 开始记录登录之前的请求，按最早记下的账号推断',
  route: '经 TokenPulse 的号池发出，按本地路由的记录对上号池里的这个账号',
  'route-window': '这次转发交给了这个账号。Grok 的会话按一整轮汇总，TokenPulse 按转发记录把这一轮拆开，记到每次实际用的账号上'
};
/** 项目和账号放一格：上面项目，下面是发出这次请求的账号。 */
function projectAccountCell(row) {
  const keepAccount = row.account && !PI_FALLBACK_ACCOUNT_LABELS.has(row.account.label);
  const account = row.account
    ? el('small', { class: 'account-line', title: `${row.account.label}\n${ACCOUNT_BASIS_HINT[row.account.basis]}` }, [icon('user'), el('span', { text: row.account.label, translate: keepAccount ? 'no' : null }), row.account.basis === 'inferred' ? el('em', { text: '推断' }) : null])
    : el('small', { class: 'account-line muted', text: row.official === false ? 'API Key / 中转站' : '账号未知' });
  return el('td', { class: 'account-cell' }, [el('span', { class: 'project-name', text: projectOf(row.cwd), title: row.cwd || '', translate: row.cwd ? 'no' : null }), account]);
}

/**
 * 这次请求大约占了多少官方额度：Token ÷ 它所在窗口折算出的整窗容量（capacityHistory，按本机用量倒推）。
 * 只算走官方账号、而且就是 TokenPulse 查额度的那个账号的请求；窗口没折算出容量的（已用不到 2% 等）不编数。
 */
const KIND_OF_SOURCE = { 'Claude Code': 'claude', 'Codex CLI': 'chatgpt', 'Grok Build': 'grok' };
function quotaShare(row) {
  if (row.source === 'Antigravity') return window.AntigravityQuota?.quotaShare?.(row) || null;
  // 同一家可能有好几个账号在查额度：找这条请求所属账号的那份；pi 联动到三家官方账号的同样参与折算
  const kind = KIND_OF_SOURCE[row.source] || (row.account?.id ? row.account.id.split(':')[0] : '');
  if (kind !== 'claude' && kind !== 'chatgpt' && kind !== 'grok') return null;
  const reports = current?.accounts?.filter(item => item.kind === kind) || [];
  const report = reports.find(item => item.accountId && item.accountId === row.account?.id) || (reports.length === 1 && !reports[0].accountId ? reports[0] : null);
  if (!report || !row.account) return null;
  const share = name => {
    const point = report.capacityHistory?.[name]?.points?.find(p => row.at >= p.startAt && row.at < (p.endAt ?? p.resetAt));
    return point?.capacityTokens ? { pct: row.tokens / point.capacityTokens * 100, confidence: point.confidence } : null;
  };
  const week = share('week'), five = share('five');
  return week || five ? { week, five } : null;
}
function sharePct(value) { return value < 0.01 ? '<0.01%' : value < 1 ? value.toFixed(2) + '%' : value.toFixed(1) + '%'; }
function quotaCell(row) {
  const share = quotaShare(row);
  if (!share) return el('td', { class: 'n muted quota-share', text: '—', title: '当前没有可信的单次官方扣额，不按全账号涨幅倒推本机请求占比' });
  const lines = [share.five ? `5 小时 ${sharePct(share.five.pct)}` : null, share.week ? `周 ${sharePct(share.week.pct)}` : null].filter(Boolean);
  const low = [share.five, share.week].some(item => item && item.confidence === 'low');
  return el('td', { class: 'n quota-share' + (low ? ' low' : ''), title: `≈ 这次请求的 Token ÷ 窗口整窗容量（按本机用量倒推的估算）${low ? '\n窗口已用不到 5%，偏差较大' : ''}` },
    lines.map(text => el('span', { text: '≈ ' + text })));
}
function accountName(item) { return item.id === 'none' ? '没对上账号（中转 / API Key 等）' : item.label || item.id; }
/** 账号筛选的选项跟着数据走：当前时间和工具下出现过的账号。 */
function syncAccountOptions(page) {
  const select = $('request-account');
  const items = page.accounts || [];
  const wanted = ['', ...items.map(item => item.id)];
  if (state.reqAccount && !wanted.includes(state.reqAccount)) wanted.push(state.reqAccount);
  const have = [...select.options].map(option => option.value);
  if (wanted.join('\u0000') !== have.join('\u0000')) {
    select.replaceChildren(el('option', { value: '', text: '全部账号' }), ...wanted.slice(1).map(id => {
      const item = items.find(entry => entry.id === id);
      const fallback = !item && id.startsWith('antigravity:') ? window.AntigravityQuota?.accountLabel?.(id) : '';
      return el('option', { value: id, text: item ? `${accountName(item)} · ${item.source}` : (fallback ? `${fallback} · Antigravity` : id) });
    }));
  }
  select.value = state.reqAccount;
}

/** 子代理 / Swarm 紧凑徽章（供逐条请求、按会话排行、缓存分析共用；拆分 span 避免 EN 翻译吞掉动态名）。 */
function subagentTagNode(item, extraClass = '', compact = false) {
  if (!item?.isSubagent) return null;
  const kind = item.subagentKind === 'swarm' ? 'swarm' : item.subagentKind === 'review' ? 'review' : 'subagent';
  const kindLabel = kind === 'swarm' ? 'Swarm' : kind === 'review' ? '审查' : '子代理';
  const parts = [el('span', { text: kindLabel, translate: kind === 'swarm' ? 'no' : null })];
  if (!compact && item.agentName) {
    parts.push(el('span', { class: 'subagent-tag-sep', 'aria-hidden': 'true', text: '·' }));
    parts.push(el('span', { text: item.agentName, translate: 'no' }));
  }
  const tipParts = [
    kind === 'swarm' ? 'Swarm 子代理会话' : '子代理会话',
    item.agentName || '',
    item.swarmTitle || '',
  ].filter(Boolean);
  return el('span', {
    class: `request-tag subagent-tag${kind === 'swarm' ? ' swarm-tag' : ''}${extraClass ? ` ${extraClass}` : ''}`,
    title: tipParts.join(' · '),
  }, parts);
}

/** request-verify.ts 里「问题」排在「说明」前面；说明都以这些开头。 */
const NOTE_PREFIX = /^(这段会话|Codex 会话|这一轮|这次请求接的是|走的是|经 |grok-|来自 CC Switch)/;
function requestDetail(row) {
  const t = clock(row.at);
  const ctxPct = contextFillPct(row);
  const reaPct = reasoningPct(row);
  const auto = row.autoStep || (row.calls >= 2 ? row.calls : 0);
  const fields = [
    ['时间', t.full], ['请求型号', row.requested || '未记录'], ['返回型号', row.returned || '未记录'], ['响应格式', row.channel],
    ...(row.provider ? [['供应商', row.provider, true, null, true]] : []),
    ['账号', row.account ? row.account.label : row.official === false ? 'API Key / 中转站' : '对不上'],
    ['账号依据', row.account ? `${ACCOUNT_BASIS[row.account.basis]}：${ACCOUNT_BASIS_HINT[row.account.basis]}` : '—'],
    ['账号类型', row.official === true ? '官方登录账号' : row.official === false ? 'API Key / 中转站' : '未知'],
    ['额度占用（估算）', (share => share ? [share.five ? `5 小时 ${sharePct(share.five.pct)}` : '', share.week ? `周 ${sharePct(share.week.pct)}` : ''].filter(Boolean).join(' · ') : '—')(quotaShare(row))],
    ['Tokens', number(row.tokens)], ['缓存命中率', cacheHitText(row)],
    ['上下文水位', ctxPct != null ? `${number(row.input)} / ${tokens(row.contextLimit)}（${ctxPct.toFixed(1)}%）${row.compaction ? ' · 自动压缩' : ''}` : `${number(row.input)}${row.compaction ? '（自动压缩）' : '（窗口未知）'}`],
    ['推理占比', reaPct != null ? `${number(row.reasoning)} / ${number(row.output)}（占输出 ${reaPct.toFixed(1)}%）` : number(row.reasoning)],
    ['响应 ID', row.responseId || '—', true], ['请求 ID', row.requestId || '—', true], ['会话', row.sessionTitle ? `${row.sessionTitle} (${row.session})` : row.session, true, subagentTagNode(row, 'detail-sub-tag'), true],
    ['工作目录', row.cwd || '—', false, null, Boolean(row.cwd)], ['缓存写入', number(row.cacheWrite)],
    ...(auto >= 2 ? [['连续自动轮次', `第 ${number(auto)} 步${auto >= 8 ? '（无人工介入长连跑）' : ''}`]] : []),
    ...(row.calls > 1 ? [['模型调用', `${number(row.calls)} 次（Grok 按轮记录）`]] : []),
    ...(row.effort ? [['思考等级', row.effort]] : []),
    ...(row.timing ? [['经由', row.timing.provider === 'Antigravity' ? 'Antigravity 本地记录' : row.timing.pass ? '透明转发（原样转给官方）' : `本地路由 · ${row.timing.provider || '供应商'}`], ['接口', row.timing.path || '—', true], ['类型', row.timing.stream === false ? (row.timing.provider === 'Antigravity' ? '整包返回' : '非流式') : '流式'],
      ['首字节', row.timing.firstByteMs == null ? '—' : secs(row.timing.firstByteMs)],
      ['首段内容', row.timing.firstTokenMs == null ? (row.timing.provider === 'Antigravity' && row.timing.stream === false ? '—（整包返回，无独立首字）' : '—') : secs(row.timing.firstTokenMs)],
      ...(row.timing.thinkingMs > 0 ? [['思考耗时', secs(row.timing.thinkingMs)]] : []),
      ['总耗时', row.timing.ms == null ? '—' : secs(row.timing.ms)],
      ['输出速度', row.timing.tokensPerSec != null ? `${row.timing.tokensPerSec} Token/秒` : row.timing.avgTokensPerSec != null ? `≈ ${row.timing.avgTokensPerSec} Token/秒（按总耗时估算，不计入速度走势）` : '—（输出太少，不算）']] : []),
    ...(!row.timing && row.source !== 'Antigravity' && row.source !== 'DeepSeek Harness' && row.estimate ? [['估算用时', '≈ ' + secs(row.estimate.ms)], ['估算速度', `≈ ${row.estimate.tokensPerSec} Token/秒（按日志时间戳，偏慢）`]] : [])
  ];
  const canFilterSession = Boolean(row.session && row.source !== 'CC Switch');
  const isSameSession = canFilterSession && state.reqSession === row.session;
  const sessionActions = (row.sessionKey || row.parentKey || canFilterSession) ? el('div', { class: 'detail-session-actions' }, [
    row.sessionKey ? (() => {
      const btn = el('button', { type: 'button', class: 'btn detail-jump-btn', 'data-action': 'jump-session' }, [icon('sessions'), '定位到会话']);
      btn.addEventListener('click', event => { event.stopPropagation(); window.PulseSessions?.open(row.sessionKey); });
      return btn;
    })() : null,
    row.parentKey ? (() => {
      const btn = el('button', { type: 'button', class: 'btn detail-jump-btn', 'data-action': 'jump-parent-session', title: '在会话管理中打开主会话' }, [icon('sessions'), '主会话']);
      btn.addEventListener('click', event => { event.stopPropagation(); window.PulseSessions?.open(row.parentKey); });
      return btn;
    })() : null,
    canFilterSession ? (() => {
      const btn = el('button', { type: 'button', class: 'btn detail-jump-btn' + (isSameSession ? ' active' : ''), 'data-action': 'filter-session' }, [icon('search'), isSameSession ? '取消同会话筛选' : '只看同会话请求']);
      btn.addEventListener('click', event => { event.stopPropagation(); window.filterRequestsBySession(isSameSession ? '' : row.session, row.sessionTitle || ''); });
      return btn;
    })() : null,
  ].filter(Boolean)) : null;
  return el('tr', { class: `request-detail ${row.status}` }, [el('td', { colspan: 10 }, [
    sessionActions,
    el('div', { class: 'detail-grid' }, fields.map(([label, value, mono, badge, raw]) => el('div', {}, [
      badge ? el('small', { class: 'detail-label-row' }, [el('span', { text: label }), badge]) : el('small', { text: label }),
      el('span', { class: mono ? 'mono' : '', text: value, title: value, translate: raw || (label === '账号' && row.account && !PI_FALLBACK_ACCOUNT_LABELS.has(row.account.label)) ? 'no' : null })
    ]))),
    row.reasons.length ? el('div', { class: 'detail-reasons' }, row.reasons.map(reason => {
      const problem = (row.status === 'mismatch' || row.status === 'suspect') && !NOTE_PREFIX.test(reason);
      return el('p', { class: problem ? 'problem' : '' }, [icon(problem ? 'alert' : 'info'), reason]);
    })) : null
  ].filter(Boolean))]);
}
function drawRequests() {
  const page = requestPage; if (!page) return;
  const c = page.counts;
  const verifiable = c.match + c.mismatch + c.suspect;
  $('verify-tiles').replaceChildren(
    el('span', { class: 'verify-chips-label', text: '型号核验' }),
    verifyChip('all', '全部请求', c.all),
    verifyChip('match', '型号一致', c.match, verifiable ? `${(Math.floor(c.match / verifiable * 1000) / 10).toFixed(1)}%` : ''),
    verifyChip('mismatch', '型号不一致', c.mismatch),
    verifyChip('suspect', '响应存疑', c.suspect),
    verifyChip('unverified', '无法核验', c.unverified)
  );
  $('request-count').textContent = `${number(page.total)} 条`;
  syncAccountOptions(page);
  $('export-requests').disabled = !page.total;
  const rows = [];
  page.rows.forEach((row, i) => {
    const t = clock(row.at), open = openRequests.has(row.key);
    rows.push(stagger(el('tr', { class: `request-row ${row.status}${open ? ' open' : ''}`, 'data-key': row.key, tabindex: '0', 'aria-expanded': String(open) }, [
      el('td', { class: 'request-time', title: t.full }, [el('b', { text: `${t.day} ${t.time}` }), el('small', {}, [miniLogo(row.source), row.source])]),
      projectAccountCell(row),
      modelCell(row),
      inputCell(row),
      outputCell(row),
      cacheReadCell(row),
      quotaCell(row),
      el('td', { class: 'n', text: row.priced ? money(row.costUsd) : '未定价' }),
      latencyCell(row),
      el('td', {}, [el('span', { class: 'badge ' + VERIFY_TONE[row.status], text: row.statusLabel, title: row.reasons[0] || '' })])
    ]), i));
    if (open) rows.push(requestDetail(row));
  });
  if (!rows.length) rows.push(el('tr', {}, [el('td', { colspan: 10, class: 'empty', text: state.reqSort === 'cache_low' && c.all ? '当前范围内没有大输入请求（输入 ≥ 4,096 Tokens），切换其他排序可查看短请求。' : c.all ? '这个核验结论下没有请求，换一个试试。' : '所选时间和工具下没有请求记录。' })]));
  $('request-rows').replaceChildren(...rows);
  $('request-pagination').textContent = `第 ${page.page + 1} / ${page.pages} 页 · 共 ${number(page.total)} 次请求`;
  $('request-prev').disabled = page.page === 0; $('request-next').disabled = page.page >= page.pages - 1;
  const reqInput = $('request-page-input'), reqGo = $('request-page-go');
  if (reqInput && reqGo) { reqInput.max = String(page.pages); reqInput.value = String(page.page + 1); reqInput.disabled = page.pages <= 1; reqGo.disabled = page.pages <= 1; }
}
/** 看过用量明细之后，比这更早的不一致不再在侧栏标红点。 */
const REQUEST_ALERT_SEEN = 'tokenpulse-request-alert-seen';
function requestAlertSeen() {
  try { const n = Number(localStorage.getItem(REQUEST_ALERT_SEEN)); return Number.isFinite(n) ? n : 0; } catch { return 0; }
}
/** 侧栏上的红点：最近 7 天里、上次看过用量明细之后新出现的型号不一致 / 响应存疑。 */
function renderRequestAlert(snapshot) {
  const flags = snapshot.requestFlags || {};
  const n = flags.flagged || 0;
  const latest = typeof flags.latest === 'number' ? flags.latest : 0;
  const badge = $('nav-request-alert');
  if (state.page === 'usage' && latest > requestAlertSeen()) {
    try { localStorage.setItem(REQUEST_ALERT_SEEN, String(latest)); } catch { /* 记不住就下次再标 */ }
  }
  const fresh = n > 0 && (flags.latest == null || latest > requestAlertSeen());
  badge.hidden = !fresh;
  badge.textContent = n > 99 ? '99+' : String(n || '');
  badge.title = fresh ? `最近 7 天有 ${n} 次请求型号不一致或响应存疑` : '';
}
function requeryRequests(resetPage = true) {
  detailResultsPending = detailPointerMotion && !reducedMotion.matches;
  if (resetPage) state.reqPage = 0;
  openRequests.clear();
  state.tablePage = 0;
  if (current && state.page === 'usage') render(current);
}

/* ---------------- 渲染与导航 ---------------- */

function render(snapshot) {
  const first = !current;
  current = snapshot;
  if (first) enter();
  /*
   * 定时刷新（每分钟推送 + 每 30 秒重绘）会把额度详情、明细表、图表整块清空再重建。
   * 清空那一刻页面变矮，浏览器把滚动位置夹到顶部附近，内容回来后也不会自己滚回去 ——
   * 看起来就是「一刷新就被拉回最上面」。重建期间锁住主区高度，重建完还原滚动位置。
   */
  syncPageVisibility();
  keepScroll(() => renderPage(snapshot));
  // tokens.ci 状态栏：进出演示模式时跟着显示 / 隐藏
  window.PulseTokensCi?.refresh();
  window.DeepSeekBalance?.render();
  applyLayout();
}
/** 重建期间锁住主区高度，重建完还原滚动位置。 */
/** 滚动的是工作区，不是整个窗口（标题栏下面那块，见 app.css 的 .workspace）。 */
const scroller = document.querySelector('.workspace');
function keepScroll(rebuild) {
  const main = $('main');
  scrollGuard.sync();
  main.style.minHeight = `${main.offsetHeight}px`;
  try { rebuild(); }
  finally {
    main.style.minHeight = '';
    scrollGuard.restore();
  }
}
/*
 * 内容变短时页面不往上跳（0.3.16）。
 * 切换用量明细的分类、换筛选、翻周期、列表换成「加载中」……只要新内容比原来短，浏览器就会把滚动位置夹到新的底部，
 * 看起来就是「点一下，界面突然跳到上面去了」。这里统一处理：内容变短、滚动位置被夹住时，在工作区末尾垫一块空白，
 * 把位置放回去；用户自己往上滚，空白跟着缩掉。用户主动滚动、导航换页不受影响。
 */
const scrollGuard = (() => {
  const main = $('main');
  if (!scroller || !main || typeof ResizeObserver !== 'function') return { reset() {}, sync() {}, restore() {} };
  const pad = el('div', { id: 'scroll-floor', 'aria-hidden': 'true' });
  scroller.append(pad);
  let wanted = scroller.scrollTop, height = 0;
  const setPad = value => { const next = value > 0 ? Math.ceil(value) + 1 : 0; if (next !== height) { height = next; pad.style.height = next ? `${next}px` : ''; } };
  /** 不算垫片，内容自己有多高。 */
  const natural = () => scroller.scrollHeight - height;
  const fit = () => setPad(wanted + scroller.clientHeight - natural());
  /*
   * 被夹住的样子：位置比原来小，而且正好贴着新的底部。用户自己往上滚不会正好停在底部，所以两者分得开。
   * 夹住可能发生在两个时刻：下一帧排版时（ResizeObserver 先知道），或者脚本里读了一次布局当场就夹了
   * （这时先来的是 scroll 事件）。两边用同一个判断。
   */
  const settle = () => {
    const top = scroller.scrollTop, limit = scroller.scrollHeight - scroller.clientHeight;
    if (top < wanted - 1 && top >= limit - 1) { fit(); scroller.scrollTo({ top: wanted, behavior: 'instant' }); }
    else { if (top !== wanted && !resizing) wanted = top; fit(); }
  };
  /*
   * 点了「切换类」的控件（分段按钮、筛选芯片、下拉、翻周期）之后，被点的那个控件留在屏幕上原来的位置：
   * 它上面的内容高度变了（比如筛选条多一行）、下面的内容变短了，都不让它从鼠标底下跑掉。
   * 只在内容高度变化时调整，只管点击后的一小段时间；用户一滚动就不管了。
   */
  const SWITCHERS = '.seg button, [data-view], .ms-chip, .ms-step, .ms-zoom-btn, .pager button, select';
  let pinned = null;
  const unpin = () => { pinned = null; };
  main.addEventListener('click', event => {
    const node = event.target.closest?.(SWITCHERS);
    pinned = node ? { node, top: node.getBoundingClientRect().top, until: performance.now() + 1500 } : null;
  }, true);
  // 只有用户自己动了（滚轮、触摸、键盘、拖滚动条）才不再钉着。浏览器自己的「滚动锚定」也会在内容换掉时挪位置，
  // 那不是用户的意思：切换的两种视图高度不同，它能把页面挪走几百像素，正是「点一下界面跳了」的来源之一。
  for (const type of ['wheel', 'touchmove', 'keydown']) scroller.addEventListener(type, unpin, { passive: true });
  scroller.addEventListener('pointerdown', event => { if (event.target === scroller) unpin(); }, { passive: true });
  const keepPinned = () => {
    if (!pinned) return false;
    if (performance.now() > pinned.until || !pinned.node.isConnected) { pinned = null; return false; }
    const delta = pinned.node.getBoundingClientRect().top - pinned.top;
    if (Math.abs(delta) <= 1) return false;
    wanted = Math.max(0, scroller.scrollTop + delta);
    fit(); scroller.scrollTo({ top: wanted, behavior: 'instant' });
    return true;
  };
  let resizing = false;
  new ResizeObserver(() => { resizing = true; try { if (!keepPinned()) settle(); } finally { resizing = false; } }).observe(main);
  scroller.addEventListener('scroll', () => {
    const top = scroller.scrollTop, limit = scroller.scrollHeight - scroller.clientHeight;
    // 被夹住的滚动：按上面的规则放回去
    if (top < wanted - 1 && top >= limit - 1) { if (!keepPinned()) settle(); }
    else settle();
  }, { passive: true });
  return {
    reset() { wanted = scroller.scrollTop; unpin(); fit(); },
    /**
     * 整页重画前后各调一次（keepScroll）。重画前：这一刻的位置要是「被夹住」的（刚藏掉一块内容），就不认它，留着原来想要的位置；
     * 否则记下现在的位置。重画后：把位置（或被点的控件）放回去。不能等 scroll 事件：等它到的时候内容已经重建、又变高了，看不出被夹过。
     */
    sync() {
      const top = scroller.scrollTop, limit = scroller.scrollHeight - scroller.clientHeight;
      if (!(top < wanted - 1 && top >= limit - 1)) wanted = top;
    },
    restore() {
      if (keepPinned()) return;
      fit();
      if (Math.abs(scroller.scrollTop - wanted) > 1) scroller.scrollTo({ top: wanted, behavior: 'instant' });
    },
  };
})();
/*
 * 页面里的二级菜单换了一整块内容（供应商页的「转发记录」→「概览」）：和换页一样回到顶部（0.3.49）。
 * 以前 scrollGuard 把它当成「内容变短」，垫一大块空白留在原来很深的位置，看起来整个画面是白的。
 */
window.PulseScroll = { top() { scroller?.scrollTo({ top: 0, behavior: 'instant' }); scrollGuard.reset(); } };
function renderPage(snapshot) {
  if ($('app-status').getAttribute('role') !== 'alert') $('app-status').hidden = true;
  updateRange(); renderStats();
  $('detail-filters').hidden = state.page !== 'usage';
  if (state.page === 'usage') {
    renderDetailChips();
    $('retry-detail-query').hidden = !analysis.error && !requestError;
  }
  if (state.page === 'overview') renderOverview();
  if (state.page === 'quota') renderQuota();
  if (state.page === 'usage') renderUsage();
  // 会话页自己管数据；只在还没读过或列表放了一阵子时重读，不跟着每分钟的快照整页重画
  if (state.page === 'sessions') window.PulseSessions?.show();
  if (state.page === 'egress') window.PulseEgress?.show();
  if (state.page === 'providers') window.PulseProviders?.show();
  if (state.page === 'usage') loadRequests();
  renderRequestAlert(snapshot);
  syncSourceOptions(snapshot);
  $('today-label').textContent = new Date().toLocaleDateString(dateLocale(), { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
  $('stamp').textContent = snapshot.scannedAt ? `${date(snapshot.scannedAt)} 已更新` : '正在扫描本地会话…';
  $('data-summary').textContent = `${number(snapshot.fileCount || 0)} 个会话文件 · ${number(snapshot.totals.all.requests)} 次历史请求 · 本机时区`;
  syncSegs();
}
/** 逐条请求在用量明细页里，是它的默认视图。 */
function requestsVisible() { return state.page === 'usage' && state.usageView === 'requests'; }
const USAGE_VIEWS = {
  requests: '每一行是一次 API 请求：用了多少 Token、占了多少额度、谁发的、型号对不对。点开看详情',
  daily: '按日期、工具、模型聚合；费用为参考估算',
  projects: '按项目文件夹汇总：多少个 Agent 对话、多少 Token 和额度，由哪些模型和思考等级组成。点开看构成',
  sessions: '按单次 Agent 会话汇总：总消耗、峰值上下文水位、压缩次数与最长连续自动轮次，支持一键定位会话或筛选请求',
  cache: '缓存读取 ÷ 输入（输入含缓存读写）；查看净省下、命中率和缓存断档原因。'
};
function showUsageView(view) {
  state.usageView = USAGE_VIEWS[view] ? view : 'requests';
  const requests = state.usageView === 'requests', daily = state.usageView === 'daily', projects = state.usageView === 'projects', sessions = state.usageView === 'sessions', cache = state.usageView === 'cache';
  $('view-requests').hidden = !requests; $('view-daily').hidden = !daily; $('view-projects').hidden = !projects; if ($('view-sessions')) $('view-sessions').hidden = !sessions; $('view-cache').hidden = !cache;
  $('request-count').hidden = !requests; $('record-count').hidden = !daily; $('project-count').hidden = !projects; if ($('session-rank-count')) $('session-rank-count').hidden = !sessions; $('cache-count').hidden = !cache;
  // 标题栏上的按钮跟着视图换：说明和逐条导出只属于逐条请求，按日导出只属于按日汇总
  $('verify-help').hidden = $('export-requests').hidden = !requests; $('export-csv').hidden = !daily;
  $('detail-caption').textContent = USAGE_VIEWS[state.usageView];
  for (const button of $('usage-view').querySelectorAll('[data-view]')) {
    const on = button.dataset.view === state.usageView;
    button.classList.toggle('on', on);
    button.setAttribute('aria-pressed', String(on));
    if (on) button.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }
  syncSeg($('usage-view'));
}
/**
 * 时间范围按页面各管各的：总览默认 30 天、改了会记住；用量明细每次打开都从「今天」开始（看明细一般是看今天的）。
 */
const overviewRange = { days: 30, from: '', to: '', fromTime: '00:00', toTime: '23:59', follow: false };
/* ---------------- 工作空间布局（0.3.43；0.3.49 重做） ---------------- */
/*
 * 编辑布局。侧栏的每个页面、每一页的每张卡片（总览的官方额度按家拆开）、额度详情顶上的每个账号标签，都能单独隐藏，
 * 卡片和侧栏页面能在同一块区域里拖动换位置。
 * - 编辑时隐藏的东西留在原处，变成一条虚线占位条「已隐藏：xx · 显示」：在哪儿藏的就在哪儿加回来。
 * - 右边的布局面板按「侧栏页面 / 每一页 → 区域」列出全部，带开关、「前往」和「恢复默认」。
 * - 顺序存成每个 key 的名次（ranks）：拖动只在同一个父容器里换，换完把这几个 key 原来占的名次按新顺序重新分给它们。
 * - 很多卡片是异步画的（并发、出口、会话、余额……）：统一由一个 MutationObserver 在下一帧补上工具条、隐藏和顺序。
 * 只记在这台电脑上（localStorage），不影响监控和通知。
 */
const LAYOUT_KEY = 'tokenpulse-layout';
const NAV_PAGES = ['overview', 'quota', 'usage', 'egress', 'sessions', 'providers', 'health', 'pet'];
const NAV_LABELS = { overview: '总览', quota: '额度详情', usage: '用量明细', egress: '出口监控', sessions: '会话管理', providers: '供应商', health: '体检', pet: '桌宠' };
/** [key, 名字, 区域]。区域只给布局面板分组；数组顺序就是默认顺序。 */
const LAYOUT = [
  ['overview:quota:claude', 'Claude', '官方额度'], ['overview:quota:chatgpt', 'ChatGPT', '官方额度'], ['overview:quota:grok', 'Grok', '官方额度'],
  ['overview:quota:deepseek', 'DeepSeek', '官方额度'], ['overview:quota:relay', '第三方 Key 余额', '官方额度'], ['overview:quota:antigravity', 'Antigravity', '官方额度'],
  ['overview:tokens', '总 Tokens', '统计小卡'], ['overview:cost', '参考费用', '统计小卡'], ['overview:requests', '请求次数', '统计小卡'], ['overview:cache', '缓存读取占比', '统计小卡'],
  ['overview:trend', '用量趋势', '图表'], ['overview:rhythm', '使用节奏', '图表'], ['overview:sources', '工具分布', '图表'], ['overview:ranking', '模型用量排行', '图表'],
  ['quota:five', '5 小时窗口', '官方账号'], ['quota:week', '周额度窗口', '官方账号'], ['quota:capacity', '额度容量趋势', '官方账号'],
  ['quota:hourly', '最近 24 小时', '官方账号'], ['quota:samples', '本周额度采样', '官方账号'], ['quota:study', '模型容量排行', '官方账号'],
  ['quota:timeline', '模型与思考等级时间线', '各页通用'], ['quota:speed', '模型速度', '各页通用'], ['quota:account', '这个账号的请求', '官方账号'],
  ['quota:balance', '余额', 'DeepSeek 和第三方 Key'], ['quota:local', '本机用量', 'DeepSeek 和第三方 Key'], ['quota:spend', '消耗趋势', 'DeepSeek 和第三方 Key'],
  ['quota:history', '余额走势', 'DeepSeek 和第三方 Key'], ['quota:models', '模型换算', 'DeepSeek 和第三方 Key'], ['quota:site', '站点上的 Key', 'DeepSeek 和第三方 Key'], ['quota:about', '账号说明', 'DeepSeek 和第三方 Key'],
  ['quota:agy-groups', '额度分组', 'Antigravity'], ['quota:agy-capacity', '额度容量趋势', 'Antigravity'], ['quota:agy-history', '最近 7 天的额度', 'Antigravity'], ['quota:agy-local', '本机用量', 'Antigravity'], ['quota:agy-models', '模型换算', 'Antigravity'], ['quota:agy-requests', '这个账号的请求', 'Antigravity'],
  ['quota:pool-quota', '号池总额度', '号池'], ['quota:pool-plan', '预排', '号池'], ['quota:pool-usage', '号池用量', '号池'], ['quota:pool-survival', '生存分析', '号池'], ['quota:pool-members', '成员分摊', '号池'], ['quota:pool-hourly', '号池最近 24 小时', '号池'],
  ['quota:pool-daily', '号池最近 30 天', '号池'], ['quota:pool-models', '号池用过的模型', '号池'], ['quota:pool-requests', '这个号池的请求', '号池'],
  ['usage:breakdown', 'Token 构成', '卡片'], ['usage:year', '全年活跃度', '卡片'], ['usage:trend', '用量趋势 · 按工具', '卡片'], ['usage:tools', '工具排行', '卡片'], ['usage:hours', '使用时段分布', '卡片'],
  ['usage:models', '模型排行', '卡片'], ['usage:speed', '模型速度走势', '卡片'], ['usage:tokensci', 'tokens.ci 上传', '卡片'], ['usage:records', '用量明细', '卡片'],
  ['egress:chatgpt', 'ChatGPT 出口', '卡片'], ['egress:claude', 'Claude 出口', '卡片'], ['egress:grok', 'Grok 出口', '卡片'], ['egress:history', '变化与告警', '卡片'],
  ['sessions:list', '会话列表', '卡片'], ['sessions:detail', '会话内容', '卡片'],
  ['providers:status', '本地路由状态', '概览'], ['providers:claude', 'Claude Code', '概览'], ['providers:desktop', 'Claude 桌面端', '概览'], ['providers:codex', 'Codex', '概览'], ['providers:grok', 'Grok CLI', '概览'], ['providers:deepseek', 'DeepSeek Harness', '概览'], ['providers:pi', 'pi', '概览'],
];
const LAYOUT_BY_KEY = Object.fromEntries(LAYOUT.map(([key, label]) => [key, label]));
const LAYOUT_INDEX = Object.fromEntries(LAYOUT.map(([key], i) => [key, i]));
/** 会话页左右两栏是固定的列表 + 内容，不拖动换位置（只能藏）。 */
const LAYOUT_FIXED = new Set(['sessions:list', 'sessions:detail']);
const QUOTA_CARDS = LAYOUT.filter(([key]) => key.startsWith('overview:quota:')).map(([key]) => key);
const OVERVIEW_STATS = ['overview:tokens', 'overview:cost', 'overview:requests', 'overview:cache'];
const OVERVIEW_CHARTS = ['overview:trend', 'overview:rhythm', 'overview:sources', 'overview:ranking'];
const OVERVIEW_RANGE = [...OVERVIEW_STATS, ...OVERVIEW_CHARTS];
/** 0.3.43 的旧 id：「官方额度」整块、「统计」四张一起。 */
const LEGACY_CARDS = { quota: QUOTA_CARDS, 'overview:quota': QUOTA_CARDS, stats: OVERVIEW_STATS, trend: ['overview:trend'], rhythm: ['overview:rhythm'], sources: ['overview:sources'], ranking: ['overview:ranking'] };
let layoutEdit = false;
/** 藏起来的：卡片 key、'nav:<页面>'、'tab:<账号标签>'。 */
let layoutHidden = new Set();
/** 拖动排过的名次：key → 数字。没排过的按 LAYOUT 的默认顺序。 */
let layoutRanks = {};
/** 额度详情的账号标签：key → 名字（drawAccountTabs 画的时候记下，给布局面板用）。 */
const tabLabels = new Map();
function navHidden(page) { return layoutHidden.has('nav:' + page); }
function tabHidden(key) { return layoutHidden.has('tab:' + key); }
function expandCardId(id) {
  if (LEGACY_CARDS[id]) return LEGACY_CARDS[id];
  if (LAYOUT_BY_KEY[id]) return [id];
  if (LAYOUT_BY_KEY['overview:' + id]) return ['overview:' + id];
  return id && id.includes(':') ? [id] : [];
}
function cardHidden(id) {
  const keys = expandCardId(id);
  return keys.length > 0 && keys.every(key => layoutHidden.has(key));
}
function layoutLabel(key) {
  if (key.startsWith('nav:')) return NAV_LABELS[key.slice(4)] || key;
  if (key.startsWith('tab:')) return tabLabels.get(key.slice(4)) || '账号标签';
  const label = LAYOUT_BY_KEY[key] || key;
  return key.startsWith('overview:quota:') ? label + ' 额度' : label;
}
function layoutFirstPage() { return NAV_PAGES.find(id => !navHidden(id)) || ''; }
function readLayout() {
  layoutHidden = new Set(); layoutRanks = {};
  try {
    const raw = JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}');
    const keyOk = key => typeof key === 'string' && key.length <= 300;
    if (raw.v === 2) {
      for (const key of Array.isArray(raw.hidden) ? raw.hidden.slice(0, 1000) : []) if (keyOk(key)) layoutHidden.add(key);
      for (const [key, rank] of Object.entries(raw.ranks || {}).slice(0, 1000)) if (keyOk(key) && Number.isFinite(rank)) layoutRanks[key] = rank;
    } else {
      // 0.3.43 的格式：hiddenNav + hiddenCards（「官方额度」整块藏 = 每一家都藏）
      for (const page of Array.isArray(raw.hiddenNav) ? raw.hiddenNav : []) if (NAV_PAGES.includes(page)) layoutHidden.add('nav:' + page);
      for (const id of Array.isArray(raw.hiddenCards) ? raw.hiddenCards : []) for (const key of expandCardId(id)) if (LAYOUT_BY_KEY[key]) layoutHidden.add(key);
    }
  } catch { layoutHidden = new Set(); layoutRanks = {}; }
  // 侧栏至少留一个页面
  if (NAV_PAGES.every(navHidden)) layoutHidden.delete('nav:' + NAV_PAGES[0]);
}
function writeLayout() {
  try { localStorage.setItem(LAYOUT_KEY, JSON.stringify({ v: 2, hidden: [...layoutHidden], ranks: layoutRanks })); } catch { /* 记不住就只对这次生效 */ }
}
function setLayoutEdit(on) {
  layoutEdit = Boolean(on);
  if (!layoutEdit) { layoutDragEnd(null, false); closeOptionMenu(); }
  // 账号标签要重画（编辑时藏起来的标签显示成占位）
  if (current && state.page === 'quota') renderQuota();
  applyLayout();
}
window.exitLayoutEdit = () => { if (layoutEdit) setLayoutEdit(false); };
/** 藏 / 显示一样东西。fromPage：在页面上点的，藏了给一个能撤销的提示。 */
function setLayoutHidden(key, hide, { fromPage = false } = {}) {
  if (hide === layoutHidden.has(key)) return;
  if (hide && key.startsWith('nav:') && NAV_PAGES.filter(page => !navHidden(page)).length <= 1) { toast('侧栏至少要留一个页面', { kind: 'warning', key: 'layout-undo' }); return; }
  if (hide && key.startsWith('tab:') && [...tabLabels.keys()].filter(tab => !tabHidden(tab)).length <= 1) { toast('额度详情至少要留一个账号标签', { kind: 'warning', key: 'layout-undo' }); return; }
  if (hide) layoutHidden.add(key); else layoutHidden.delete(key);
  writeLayout();
  if (key.startsWith('tab:') && current && state.page === 'quota') renderQuota();
  applyLayout();
  if (hide && fromPage) toast(`已隐藏「${layoutLabel(key)}」`, { key: 'layout-undo', sticky: false, ms: 5000, actions: [{ label: '撤销', primary: true, onClick: () => setLayoutHidden(key, false) }] });
}
function resetLayout(page) {
  const before = { hidden: new Set(layoutHidden), ranks: { ...layoutRanks } };
  const mine = key => !page || key.startsWith(page + ':') || (page === 'quota' && key.startsWith('tab:'));
  layoutHidden = new Set([...layoutHidden].filter(key => !mine(key) || (page && key.startsWith('nav:'))));
  if (!page) layoutHidden = new Set();
  for (const key of Object.keys(layoutRanks)) if (mine(key) && (!page || !key.startsWith('nav:'))) delete layoutRanks[key];
  if (!page) layoutRanks = {};
  writeLayout();
  if (current && state.page === 'quota') renderQuota();
  applyLayout();
  toast(page ? `「${NAV_LABELS[page]}」已恢复默认布局` : '已恢复默认布局', { key: 'layout-undo', sticky: false, ms: 5000, actions: [{ label: '撤销', primary: true, onClick: () => { layoutHidden = before.hidden; layoutRanks = before.ranks; writeLayout(); if (current && state.page === 'quota') renderQuota(); applyLayout(); } }] });
}
/* 兼容旧的调用（设置页、通知、测试） */
function hideNav(page) { setLayoutHidden('nav:' + page, true); }
function showNav(page) { setLayoutHidden('nav:' + page, false); }
function hideCard(id) { for (const key of expandCardId(id)) setLayoutHidden(key, true); }
function showCard(id) { for (const key of expandCardId(id)) setLayoutHidden(key, false); }

function rankOf(key, fallback = 0) {
  if (Number.isFinite(layoutRanks[key])) return layoutRanks[key];
  if (key.startsWith('nav:')) return NAV_PAGES.indexOf(key.slice(4)) * 10;
  // 没拖过的卡片照页面画出来的顺序（fallback 是它在容器里的位置）。不能按 LAYOUT 表的顺序：
  // 时间线、模型速度在几种页面里共用，表里排得靠前，DeepSeek / 号池页上会被挪到最上面（0.3.50 修）
  return fallback;
}
const layoutItems = zone => [...zone.children].filter(node => node.dataset?.layout);
/** 按名次把一个容器里的卡片排好。只动卡片占的那几个位置，夹在中间的标题等不动。 */
function sortZone(zone) {
  const cards = layoutItems(zone);
  // 第一次见到时记下它在页面上本来的位置：没拖过（或恢复默认之后）就按这个排，拖动过的 DOM 顺序不算数
  cards.forEach((node, i) => { if (node.dataset.layoutNatural === undefined) node.dataset.layoutNatural = String(i); });
  if (cards.length < 2) return;
  const sorted = cards.map((node, i) => ({ node, rank: rankOf(node.dataset.layout, Number(node.dataset.layoutNatural)), i })).sort((a, b) => a.rank - b.rank || a.i - b.i).map(item => item.node);
  if (sorted.every((node, i) => node === cards[i])) return;
  const marks = cards.map(node => { const mark = document.createComment(''); node.replaceWith(mark); return mark; });
  marks.forEach((mark, i) => mark.replaceWith(sorted[i]));
}
/** 拖完：这个容器里的 key 按新顺序，重新分它们原来占的名次。 */
function saveZoneOrder(zone) {
  const items = layoutItems(zone), keys = items.map(node => node.dataset.layout);
  const slots = items.map((node, i) => rankOf(node.dataset.layout, node.dataset.layoutNatural === undefined ? i : Number(node.dataset.layoutNatural))).sort((a, b) => a - b);
  // 名次有重复（都是没排过的新卡片）时拉开，免得下次排回去
  for (let i = 1; i < slots.length; i++) if (slots[i] <= slots[i - 1]) slots[i] = slots[i - 1] + 0.5;
  keys.forEach((key, i) => { layoutRanks[key] = slots[i]; });
  writeLayout();
}
function layoutTools(key, { nav = false } = {}) {
  const label = layoutLabel(key);
  const tools = el('span', { class: 'layout-tools' + (nav ? ' nav' : '') }, [
    LAYOUT_FIXED.has(key) ? null : el('button', { type: 'button', class: 'layout-grip', 'data-layout-grip': key, title: `拖动调整「${label}」的位置（也可以用方向键）`, 'aria-label': `调整位置：${label}` }, [icon('grip')]),
    nav ? null : el('span', { class: 'layout-name', text: label }),
    el('button', { type: 'button', class: 'layout-hide', 'data-layout-hide': key, title: `隐藏「${label}」`, 'aria-label': `隐藏：${label}` }, [icon('close')]),
  ]);
  const ghost = el('div', { class: 'layout-ghost-bar' + (nav ? ' nav' : '') }, [
    el('span', { class: 'layout-ghost-text', text: `已隐藏：${label}` }),
    el('button', { type: 'button', class: 'layout-show', 'data-layout-show': key, title: `显示「${label}」`, 'aria-label': `显示：${label}` }, [icon('plus'), el('span', { text: '显示' })]),
  ]);
  return [tools, ghost];
}
/** 给一块卡片打上布局标记、放上工具条和占位条。按钮型卡片外包一层，避免按钮里再套按钮。 */
function markLayout(node, key) {
  if (!node || !key) return node;
  let host = node;
  if (node.tagName === 'BUTTON') {
    if (node.parentElement?.dataset.layout === key) host = node.parentElement;
    else {
      host = el('div', { class: 'layout-card layout-wrap', 'data-layout': key });
      if (node.parentNode) node.replaceWith(host);
      host.append(node);
    }
  } else {
    if (!node.classList.contains('layout-card')) node.className = ('layout-card ' + node.className).trim();
    node.dataset.layout = key;
  }
  if (!host.querySelector(':scope > .layout-tools')) host.append(...layoutTools(key));
  syncCard(host);
  return host;
}
window.markLayout = markLayout;
/** 一张卡片现在该怎么显示：正常 / 编辑时的占位条 / 藏起来。 */
function syncCard(node) {
  const key = node.dataset.layout;
  // 总览的四张统计小卡在用量明细页上也用：只在总览上按布局藏
  const hidden = layoutHidden.has(key) && !(OVERVIEW_STATS.includes(key) && state.page !== 'overview');
  const ghost = hidden && layoutEdit;
  node.classList.toggle('layout-ghost', ghost);
  // 工具条压在卡片上沿：卡片自己 overflow: hidden（圆角裁切）的，编辑时放开；能滚动的不动
  if (layoutEdit && !node.classList.contains('layout-overflow') && !node.hidden && getComputedStyle(node).overflow === 'hidden') node.classList.add('layout-overflow');
  if (hidden && !ghost) { node.hidden = true; node.dataset.layoutHidden = '1'; }
  else if (node.dataset.layoutHidden) { node.hidden = false; delete node.dataset.layoutHidden; }
}
let layoutDragging = null;
let layoutSyncing = false;
function syncCards() {
  if (layoutSyncing) return;
  layoutSyncing = true;
  try {
    const zones = new Set();
    for (const node of $('main').querySelectorAll('[data-layout]')) {
      if (!node.querySelector(':scope > .layout-tools')) node.append(...layoutTools(node.dataset.layout));
      syncCard(node);
      if (node.parentElement) zones.add(node.parentElement);
    }
    if (!layoutDragging) for (const zone of zones) sortZone(zone);
  } finally { layoutSyncing = false; layoutObserver?.takeRecords(); }
}
/** 侧栏：每个页面一格，能藏、能拖。 */
function syncNav() {
  const nav = $('nav');
  for (const page of NAV_PAGES) {
    const slot = nav.querySelector(`[data-page="${page}"]`)?.closest('.nav-slot');
    if (!slot) continue;
    const key = 'nav:' + page;
    slot.dataset.layout = key;
    if (!slot.querySelector(':scope > .layout-tools')) slot.append(...layoutTools(key, { nav: true }));
    const hidden = navHidden(page);
    slot.classList.toggle('layout-ghost', hidden && layoutEdit);
    slot.hidden = hidden && !layoutEdit;
  }
  if (!layoutDragging) sortZone(nav);
}
let layoutObserver = null;
function watchLayout() {
  if (layoutObserver || typeof MutationObserver !== 'function') return;
  let queued = false;
  layoutObserver = new MutationObserver(() => {
    if (queued || layoutSyncing) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; syncCards(); });
  });
  layoutObserver.observe($('main'), { childList: true, subtree: true });
}
function showLayoutEmpty() {
  state.page = '';
  document.body.dataset.page = 'empty';
  window.PulseProviders?.hide();
  for (const name of NAV_PAGES) { const node = $('page-' + name); if (node) node.hidden = true; }
  $('overview-analysis').hidden = true;
  $('detail-filters').hidden = true;
  for (const button of document.querySelectorAll('#nav [data-page]')) {
    button.classList.remove('active');
    button.setAttribute('aria-current', 'false');
  }
  $('page-label').textContent = '工作空间';
  $('page-title').textContent = '侧栏是空的';
  $('page-description').textContent = '用不到的页面已经收起来了。编辑布局后可以再加回来。';
  applyLayout();
}
function syncPageVisibility() {
  if (state.page) document.body.dataset.page = state.page;
  const onOverview = state.page === 'overview';
  const onUsage = state.page === 'usage';
  const shown = keys => layoutEdit || keys.some(key => !layoutHidden.has(key));
  const overviewBlock = $('page-overview');
  if (overviewBlock && (state.page === 'overview' || state.page === '')) overviewBlock.hidden = !onOverview || !shown(QUOTA_CARDS);
  const analysisGrid = document.querySelector('#overview-analysis .analysis-grid');
  const splitGrid = document.querySelector('#overview-analysis .split-grid');
  if (analysisGrid) analysisGrid.hidden = !onOverview || !shown(['overview:trend', 'overview:rhythm']);
  if (splitGrid) splitGrid.hidden = !onOverview || !shown(['overview:sources', 'overview:ranking']);
  $('overview-analysis').hidden = state.page !== 'overview' || !shown(OVERVIEW_CHARTS);
  $('usage-filters').hidden = !(onUsage || (onOverview && shown(OVERVIEW_RANGE)));
  $('usage-summary').hidden = !(onUsage || (onOverview && shown(OVERVIEW_STATS)));
}
function applyLayout() {
  if (layoutEdit) document.documentElement.dataset.layoutEdit = 'on';
  else delete document.documentElement.dataset.layoutEdit;
  const editBtn = $('layout-edit');
  const editLabel = layoutEdit ? '完成' : '编辑布局';
  editBtn.setAttribute('aria-pressed', String(layoutEdit));
  editBtn.title = editLabel;
  editBtn.setAttribute('aria-label', editLabel);
  editBtn.querySelector('.layout-edit-label').textContent = editLabel;
  editBtn.querySelector('use').setAttribute('href', layoutEdit ? '#i-check' : '#i-edit');
  syncNav();
  syncPageVisibility();
  syncCards();
  const pageCards = LAYOUT.filter(([key]) => key.startsWith(state.page + ':'));
  $('overview-layout-empty').hidden = layoutEdit || !state.page || !pageCards.length || pageCards.some(([key]) => !layoutHidden.has(key));
  $('layout-hidden-note').hidden = !(state.page && navHidden(state.page));
  $('layout-empty').hidden = state.page !== '';
  for (const button of document.querySelectorAll('[data-go]')) button.hidden = navHidden(button.dataset.go);
  renderLayoutPanel();
  moveIndicator();
  requestAnimationFrame(() => syncDailyChartWidth(false));
}

/* ---------- 拖动 ---------- */
function layoutDragStart(grip, event) {
  const item = grip.closest('[data-layout]');
  const zone = item?.parentElement;
  if (!item || !zone || event.button !== 0) return;
  event.preventDefault();
  const onLost = () => layoutDragEnd(null, false);
  layoutDragging = { item, zone, grip, id: event.pointerId, moved: false, onLost };
  grip.addEventListener('lostpointercapture', onLost);
  grip.setPointerCapture?.(event.pointerId);
  item.classList.add('layout-dragging');
  document.documentElement.classList.add('layout-drag-active');
}
function layoutDragMove(event) {
  const drag = layoutDragging;
  if (!drag || event.pointerId !== drag.id) return;
  const under = document.elementsFromPoint(event.clientX, event.clientY).map(node => node.closest?.('[data-layout]')).find(node => node && node !== drag.item && node.parentElement === drag.zone);
  if (!under) return;
  const rect = under.getBoundingClientRect(), mine = drag.item.getBoundingClientRect();
  // 同一行左右换：看横向过没过中线；不在同一行：看纵向
  const sameRow = Math.abs(rect.top - mine.top) < Math.min(rect.height, mine.height) / 2;
  const before = sameRow ? event.clientX < rect.left + rect.width / 2 : event.clientY < rect.top + rect.height / 2;
  const ref = before ? under : under.nextSibling;
  if (ref === drag.item || drag.item.nextSibling === ref) return;
  drag.zone.insertBefore(drag.item, ref);
  drag.moved = true;
  if (drag.zone.id === 'nav') moveIndicator();
}
function layoutDragEnd(event, commit) {
  const drag = layoutDragging;
  if (!drag || (event && event.pointerId !== drag.id)) return;
  layoutDragging = null;
  drag.grip?.removeEventListener('lostpointercapture', drag.onLost);
  drag.item.classList.remove('layout-dragging');
  document.documentElement.classList.remove('layout-drag-active');
  if (drag.moved && commit && drag.zone.isConnected) saveZoneOrder(drag.zone);
  applyLayout();
}
/** 键盘：把手上按方向键，和前一张 / 后一张换位置。 */
function layoutDragKey(grip, event) {
  const forward = event.key === 'ArrowDown' || event.key === 'ArrowRight';
  if (!forward && event.key !== 'ArrowUp' && event.key !== 'ArrowLeft') return;
  const item = grip.closest('[data-layout]');
  const zone = item?.parentElement;
  if (!zone) return;
  event.preventDefault();
  const list = layoutItems(zone), i = list.indexOf(item), other = list[forward ? i + 1 : i - 1];
  if (!other) return;
  if (forward) zone.insertBefore(other, item); else zone.insertBefore(item, other);
  saveZoneOrder(zone);
  applyLayout();
  item.querySelector(`[data-layout-grip]`)?.focus();
  showStatus(`「${layoutLabel(item.dataset.layout)}」已${forward ? '后移' : '前移'}`);
}

/* ---------- 右边的布局面板 ---------- */
let layoutPanelScroll = 0;
function renderLayoutPanel() {
  let panel = $('layout-panel');
  if (!layoutEdit) { if (panel) panel.hidden = true; document.body.classList.remove('layout-panel-open'); return; }
  if (!panel) {
    panel = el('aside', { id: 'layout-panel', class: 'layout-panel', 'aria-label': '布局面板' });
    document.body.append(panel);
  }
  const body = panel.querySelector('.layout-panel-body');
  if (body) layoutPanelScroll = body.scrollTop;
  panel.hidden = false;
  document.body.classList.add('layout-panel-open');
  const toggle = (key, label, extra = '') => el('div', { class: 'layout-row' + (layoutHidden.has(key) ? ' off' : '') }, [
    el('span', { class: 'layout-row-name', text: label }),
    extra ? el('small', { class: 'layout-row-note', text: extra }) : null,
    el('button', { type: 'button', class: 'layout-switch', role: 'switch', 'aria-checked': String(!layoutHidden.has(key)), 'data-layout-toggle': key, 'aria-label': `显示「${label}」` }, [el('span', { class: 'layout-switch-knob' })]),
  ]);
  const byRank = (keys, prefix = '') => keys.slice().sort((a, b) => rankOf(prefix + a) - rankOf(prefix + b));
  const groups = [];
  groups.push(el('section', { class: 'layout-group' }, [
    el('div', { class: 'layout-group-head' }, [el('h3', { text: '侧栏页面' })]),
    ...byRank(NAV_PAGES, 'nav:').map(page => toggle('nav:' + page, NAV_LABELS[page])),
  ]));
  for (const page of byRank(NAV_PAGES, 'nav:')) {
    const entries = LAYOUT.filter(([key]) => key.startsWith(page + ':'));
    const regions = new Map();
    // 区域按默认顺序；区域里按现在排的先后
    for (const [, , region] of entries) if (!regions.has(region)) regions.set(region, []);
    for (const [key, label, region] of entries.slice().sort((a, b) => rankOf(a[0], LAYOUT_INDEX[a[0]]) - rankOf(b[0], LAYOUT_INDEX[b[0]]))) regions.get(region).push(toggle(key, label));
    if (page === 'quota' && tabLabels.size) regions.set('账号标签', [...tabLabels].map(([tab, label]) => toggle('tab:' + tab, label)));
    const go = el('button', { type: 'button', class: 'text-btn', 'data-layout-go': page, disabled: state.page === page ? '' : null, text: state.page === page ? '当前页' : '前往' });
    const reset = el('button', { type: 'button', class: 'text-btn', 'data-layout-reset': page, text: '恢复默认' });
    groups.push(el('section', { class: 'layout-group' + (state.page === page ? ' current' : '') }, [
      el('div', { class: 'layout-group-head' }, [el('h3', { text: NAV_LABELS[page] }), el('span', { class: 'layout-group-actions' }, [go, reset])]),
      ...[...regions].flatMap(([region, rows]) => [el('div', { class: 'layout-region', text: region }), ...rows]),
    ]));
  }
  panel.replaceChildren(
    el('div', { class: 'layout-panel-head' }, [
      el('div', {}, [el('h2', { text: '编辑布局' }), el('p', { text: '拖动卡片上沿的把手换位置，点 × 隐藏。隐藏的东西在原处留一条虚线，点「显示」加回来。只记在这台电脑上。' })]),
      el('button', { type: 'button', class: 'btn btn-accent', 'data-layout-done': '1' }, [icon('check'), '完成']),
    ]),
    el('div', { class: 'layout-panel-body' }, groups),
    el('div', { class: 'layout-panel-foot' }, [el('button', { type: 'button', class: 'btn', 'data-layout-reset': '' }, [icon('restore'), '全部恢复默认'])]),
  );
  const scroller = panel.querySelector('.layout-panel-body');
  scroller.scrollTop = layoutPanelScroll;
  // 换了页：面板滚到这一页那一组
  if (panel.dataset.page !== state.page) { panel.dataset.page = state.page; const group = panel.querySelector('.layout-group.current'); if (group) scroller.scrollTop = group.offsetTop - scroller.offsetTop - 6; }
}
document.addEventListener('click', event => {
  const target = event.target.closest?.('[data-layout-hide], [data-layout-show], [data-layout-toggle], [data-layout-go], [data-layout-reset], [data-layout-done], [data-tab-toggle]');
  if (!target) return;
  if (target.dataset.layoutDone) { setLayoutEdit(false); return; }
  if (target.dataset.layoutGo) { navigate(target.dataset.layoutGo, { force: true }); return; }
  if (target.dataset.layoutReset !== undefined) { resetLayout(target.dataset.layoutReset || ''); return; }
  event.preventDefault();
  event.stopPropagation();
  if (target.dataset.layoutToggle) { const key = target.dataset.layoutToggle; setLayoutHidden(key, !layoutHidden.has(key)); $('layout-panel')?.querySelector(`[data-layout-toggle="${CSS.escape(key)}"]`)?.focus(); return; }
  if (!layoutEdit) return;
  if (target.dataset.tabToggle) { const key = 'tab:' + target.dataset.tabToggle; setLayoutHidden(key, !layoutHidden.has(key), { fromPage: !layoutHidden.has(key) }); return; }
  if (target.dataset.layoutHide) setLayoutHidden(target.dataset.layoutHide, true, { fromPage: true });
  else setLayoutHidden(target.dataset.layoutShow, false);
}, true);
document.addEventListener('pointerdown', event => {
  if (event.target.closest?.('[data-tab-toggle]')) { event.stopPropagation(); return; }
  const grip = event.target.closest?.('[data-layout-grip]');
  if (grip && layoutEdit) { event.stopPropagation(); layoutDragStart(grip, event); }
}, true);
document.addEventListener('pointermove', layoutDragMove);
document.addEventListener('pointerup', event => layoutDragEnd(event, true));
document.addEventListener('pointercancel', event => layoutDragEnd(event, false));
window.addEventListener('blur', () => layoutDragEnd(null, false));
document.addEventListener('keydown', event => {
  const grip = event.target.closest?.('[data-layout-grip]');
  if (grip && layoutEdit) layoutDragKey(grip, event);
  const tab = event.target.closest?.('[data-tab-toggle]');
  if (tab && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); tab.click(); }
});
// 编辑时点卡片本身（链接、按钮）照常能用；只有侧栏的页面按钮在拖动后不触发跳转
document.addEventListener('click', event => { if (document.documentElement.classList.contains('layout-drag-active')) { event.preventDefault(); event.stopPropagation(); } }, true);
window.layoutHidesPage = page => navHidden(page);
window.layoutHidesCard = id => cardHidden(id);
window.layoutFirstPage = layoutFirstPage;
window.showLayoutEmpty = showLayoutEmpty;

function navigate(page, options = {}) {
  const force = options.force === true;
  // 以前的「请求记录」页并进了用量明细（通知、额度详情的链接还会传 requests 过来）
  if (page === 'requests') { page = 'usage'; showUsageView('requests'); }
  if (!NAV_PAGES.includes(page)) page = 'overview';
  if (!force && navHidden(page)) return;
  const rangePage = state.rangePage || 'overview';
  if (page === 'usage' && state.page !== 'usage') {
    if (rangePage === 'overview') Object.assign(overviewRange, { days: state.days, from: state.from, to: state.to, fromTime: state.fromTime, toTime: state.toTime, follow: state.follow });
    Object.assign(state, { days: 1, fromTime: '00:00', toTime: '23:59', follow: false, tablePage: 0, reqPage: 0 });
  }
  if (page === 'overview' && rangePage === 'usage') Object.assign(state, overviewRange, { tablePage: 0 });
  if (page === 'overview' || page === 'usage') state.rangePage = page;
  state.page = page;
  if (page !== 'providers') window.PulseProviders?.hide();
  if (page !== 'pet') window.PulseDeskPet?.hide();
  if (page !== 'sessions') window.PulseSessions?.hide?.();
  const labels = { pet: ['桌宠', '额度和任务，看一眼桌面就知道', '在桌面上放一只像素小动物：它表现剩余额度，也表现本机的 Agent 有没有在干活；点一下冒出对话气泡，告诉你正在用的账号还剩多少额度。默认关闭。'], health:['体检', '一键检查哪里不对', '检查工具配置、本地路由、官方账号到期状态、网络和出口与数据目录（只读不改配置）。'], overview: ['总览', '今天的用量与额度', '看看还剩多少额度，再安排接下来的工作。'], quota: ['额度详情', '把使用节奏，放在时间里看', '剩余额度、重置时间与达到上限的参考时间，集中在这里。'], usage: ['用量明细', '每一笔用量，每一次请求', '逐条看每一次请求用了多少 Token、占了多少额度、是哪个账号发的、型号对不对；也能按日汇总看整体。'], egress: ['出口监控', '确认连接从哪里出发', '分别检测三家供应商的出口 IP；偏离白名单或地区规则时提醒。'], sessions: ['会话管理', '本机 Agent 的对话历史', '查看对话、复制项目地址，或在终端里继续。'], providers: ['供应商', '一键切换模型供应商', '为 Claude Code、Claude 桌面端、Codex、Grok CLI、DeepSeek Harness 和 pi 切换供应商。每家的模型候选和思考等级分开设置。'] }[page];
  ['page-label', 'page-title', 'page-description'].forEach((id, i) => { $(id).textContent = labels[i]; });
  for (const button of document.querySelectorAll('#nav [data-page]')) { button.classList.toggle('active', button.dataset.page === page); button.setAttribute('aria-current', button.dataset.page === page ? 'page' : 'false'); }
  moveIndicator();
  for (const name of NAV_PAGES) $('page-' + name).hidden = name !== page;
  // 会话页是占满屏幕的工作台：大标题、页脚在那一页收起来（sessions.css）
  document.body.dataset.page = page;
  syncPageVisibility();
  $('tip').hidden = true;
  enter();
  if (current) render(current);
  // 体检（0.3.55）不依赖快照：第一次打开、或者上次体检超过 5 分钟就重新查一遍
  if (page === 'health') window.PulseHealth?.show();
  if (page === 'pet') window.PulseDeskPet?.show();
  applyLayout();
  syncSegs();
  scroller.scrollTo({ top: 0, behavior: 'instant' });
  scrollGuard.reset();
}
let themeTimer = 0;
function resolvedTheme() { return themeMode === 'system' ? (darkQuery.matches ? 'dark' : 'light') : themeMode; }
function applyTheme(animate = false) {
  if (animate && !reducedMotion.matches) {
    document.documentElement.classList.add('theme-anim');
    clearTimeout(themeTimer);
    themeTimer = setTimeout(() => document.documentElement.classList.remove('theme-anim'), 450);
  }
  document.documentElement.dataset.theme = resolvedTheme();
  // 主进程据此设置窗口底色，避免拉伸窗口时露出另一种主题的底。
  api.setTheme?.(resolvedTheme()).catch(() => {});
}
function setThemeMode(mode) {
  themeMode = mode;
  try { localStorage.setItem(THEME_KEY, mode); } catch {}
  applyTheme(true);
}

/* ---------------- 选项选择器（设置页通用，参照 AllAi 的 OptionSelect） ---------------- */

let menuOwner = null;
let menuOpenedAt = 0;
function closeOptionMenu(restoreFocus = false) {
  const menu = $('option-menu');
  if (menu.hidden) return;
  menu.hidden = true;
  menuOwner?.setAttribute('aria-expanded', 'false');
  if (restoreFocus) menuOwner?.focus({ preventScroll: true });
  menuOwner = null;
}
function openOptionMenu(trigger, label, options, value, pick) {
  closeOptionMenu();
  const menu = $('option-menu');
  menu.setAttribute('aria-label', label);
  menu.replaceChildren(el('div', { class: 'option-menu-label', text: label }), ...options.map(option => {
    const selected = option.value === value;
    const item = el('button', { class: `option-item${option.danger ? ' danger' : ''}`, type: 'button', role: 'menuitemradio', 'aria-checked': selected, 'data-value': String(option.value), tabindex: -1 }, [
      el('span', { class: 'option-item-text' }, [el('b', { text: option.label }), option.hint ? el('small', { text: option.hint }) : null]),
      selected ? icon('check', 'icon option-check') : null
    ]);
    item.addEventListener('click', () => { closeOptionMenu(true); if (!selected) pick(option.value); });
    return item;
  }));
  menu.hidden = false;
  menuOwner = trigger;
  menuOpenedAt = performance.now();
  trigger.setAttribute('aria-expanded', 'true');
  // 菜单挂在 body 上、按触发按钮定位：放在设置页的滚动区里会被裁掉。
  const rect = trigger.getBoundingClientRect(), width = Math.min(Math.max(rect.width, 280), window.innerWidth - 24);
  menu.style.width = `${width}px`;
  menu.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))}px`;
  const height = menu.offsetHeight;
  menu.style.top = `${window.innerHeight - rect.bottom - 12 >= height ? rect.bottom + 6 : Math.max(12, rect.top - height - 6)}px`;
  (menu.querySelector('[aria-checked="true"]') || menu.querySelector('.option-item'))?.focus({ preventScroll: true });
}
function optionSelect({ id, label, options, value, onChange }) {
  const text = el('span', { class: 'ui-select-text' });
  const trigger = el('button', { class: 'ui-select', id, type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, [text, icon('chevron', 'icon ui-select-chevron')]);
  const show = next => {
    value = next;
    text.textContent = options.find(option => option.value === next)?.label ?? '未选择';
    trigger.setAttribute('aria-label', `${label}：${text.textContent}`);
  };
  show(value);
  trigger.addEventListener('click', () => {
    if (menuOwner === trigger) { closeOptionMenu(); return; }
    openOptionMenu(trigger, label, options, value, async next => {
      const previous = value;
      show(next);
      // onChange 返回 false 表示没保存成功，界面退回原来的值。
      if (await onChange(next) === false) show(previous);
    });
  });
  return trigger;
}
$('option-menu').addEventListener('keydown', event => {
  const items = [...$('option-menu').querySelectorAll('.option-item')];
  const index = items.indexOf(document.activeElement);
  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeOptionMenu(true); }
  else if (event.key === 'Tab') { event.preventDefault(); closeOptionMenu(true); }
  else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  }
});
document.addEventListener('pointerdown', event => {
  if (menuOwner && !$('option-menu').contains(event.target) && !menuOwner.contains(event.target)) closeOptionMenu();
});
window.addEventListener('scroll', event => { if (!$('option-menu').contains(event.target) && performance.now() - menuOpenedAt > 80) closeOptionMenu(); }, true);

/* ---------------- 设置 ---------------- */

const THEME_OPTIONS = [
  { value: 'light', label: '日间', hint: '一直用浅色' },
  { value: 'dark', label: '夜间', hint: '一直用深色' },
  { value: 'system', label: '跟随系统', hint: '跟着 Windows 的深浅色走，系统一换这边立刻跟着变' }
];
/** 额度预测「达到上限」什么时候变色（core/quota-pressure.ts）；两个窗口默认值不同，默认那项标出来。 */
const PRESSURE_OPTIONS = fallback => [
  { value: 'strict', label: '严格', hint: '按趋势会在重置前用完就变色' },
  { value: 'default', label: '标准', hint: '断档超过剩余时间的 1/4、且已用超过 10% 才变色' },
  { value: 'relaxed', label: '宽松', hint: '断档超过剩余时间的一半、且已用超过 10% 才变色' },
  { value: 'off', label: '不变色', hint: '只有已经用完才变色，其余只用文字说明' }
].map(option => option.value === fallback ? { ...option, hint: option.hint + '（默认）' } : option);
/** 存进 prefs.json 的设置项。外观不在这里：它要在读 prefs 之前就生效，存在 localStorage。 */
/** 后台账号少查一点（见 core/quota-quiet.ts）：放在额度查询间隔下面。 */
const QUIET_ROW = { key: 'quotaQuietBackground', title: '后台账号少查一点', hint: '定时仅高频查在用账号，其余每 30 分钟一次', tip: '在用账号指各家 CLI 当前登录、号池内及桌宠固定的账号。手动刷新照常全查；自动切换前会先查候选账号。只减少请求频次，不保证防止在用账号限流。', options: [
  { value: false, label: '全部账号按间隔查', hint: '默认' },
  { value: true, label: '后台账号每 30 分钟查一次', hint: '少发请求，后台账号的额度会旧一些' }] };
const PREF_ROWS = {
  general: [
    { key: 'closeToTray', title: '关闭窗口时', hint: '关闭主窗口后驻留托盘继续记录', tip: '收进托盘后照常每分钟记录用量并按间隔查额度。彻底退出请右键托盘图标。', type: 'switch', onLabel: '收进托盘', offLabel: '直接退出' },
    { key: 'autoLaunch', title: '开机自启', hint: '登录系统后自动在托盘运行', tip: '仅对安装版和免安装版生效，开发模式不写入开机启动项。', type: 'switch', onLabel: '已开启', offLabel: '已关闭' },
    { key: 'startMinimized', title: '启动时隐藏窗口', hint: '手动打开软件时是否直接进托盘', tip: '开机自启默认直接进托盘；此项仅影响手动打开时的窗口行为。', type: 'switch', onLabel: '直接进托盘', offLabel: '显示窗口' }
  ],
  alerts: [
    { key: 'notifyAt', title: '额度提醒', hint: '任一官方窗口已用达到该比例时推送通知', tip: '覆盖 5 小时和周额度窗口；同一窗口只提醒一次，重置后重新计算。', custom: value => `已用 ${value}% 时提醒`, options: [
      { value: 0, label: '不提醒', hint: '关闭额度通知' },
      { value: 70, label: '已用 70% 时提醒', hint: '留出充足余量' },
      { value: 80, label: '已用 80% 时提醒' },
      { value: 85, label: '已用 85% 时提醒', hint: '默认' },
      { value: 90, label: '已用 90% 时提醒' },
      { value: 95, label: '已用 95% 时提醒', hint: '快用完才提醒' }] },
    { key: 'notifyAccountExpiry', title: '账号过期前提醒', hint: '官方账号凭据距过期不足 24 小时时通知', tip: '提前一天提醒即将失效的官方账号凭据，方便提前重新登录或授权，避免额度监控中断。', type: 'switch', onLabel: '提前一天提醒', offLabel: '不提醒' },
    { key: 'pressureWeek', title: '周额度「达到上限」提示', hint: '控制周额度预测进度条与徽标的变色阈值', tip: '「断档」指按趋势用完后到重置之间的空窗占剩余时间的比例。仅影响颜色和提示语气，预测数值照常显示。', options: PRESSURE_OPTIONS('default') },
    { key: 'pressureFive', title: '5 小时额度「达到上限」提示', hint: '控制 5 小时窗口的变色阈值（默认更宽松）', tip: '5 小时窗口本身常会用满，默认比周额度更宽松，减少不必要的焦虑提示。', options: PRESSURE_OPTIONS('relaxed') },
    { key: 'notifyMismatch', title: '型号核验提醒', hint: '检测到返回型号不一致或响应存疑时通知', tip: '发现上游返回型号与请求不符或响应格式异常时发系统通知，点击直达请求记录。', type: 'switch', onLabel: '发现就提醒', offLabel: '不提醒' },
    { key: 'weeklySummary', title: '每周小结', hint: '每周一上午汇总上周用量并推送周报通知', tip: '每周一 9 点后推送上周用量、环比变化、常用模型和缓存节省；当时未开软件则在本周首次打开时补发。', options: [
      { value: true, label: '每周一提醒', hint: '默认' },
      { value: false, label: '不提醒', hint: '周报仍可以在分享卡片里随时查看' }] }
  ]
};
function prefToggle({ id, label, value, onLabel, offLabel, onChange }) {
  const status = el('span', { class: 'dps-switch-label', text: value ? (onLabel || '开启') : (offLabel || '关闭') });
  const knob = el('span', { class: 'dps-knob' });
  const button = el('button', {
    type: 'button',
    id,
    class: 'dps-switch' + (value ? ' on' : ''),
    role: 'switch',
    'aria-checked': String(Boolean(value)),
    'aria-label': label
  }, [knob]);

  Object.defineProperty(button, 'checked', {
    get() { return this.getAttribute('aria-checked') === 'true'; },
    set(v) {
      const next = Boolean(v);
      this.classList.toggle('on', next);
      this.setAttribute('aria-checked', String(next));
      status.textContent = next ? (onLabel || '开启') : (offLabel || '关闭');
    }
  });

  button.addEventListener('click', async () => {
    if (button.disabled) return;
    const next = button.getAttribute('aria-checked') !== 'true';
    button.checked = next;
    button.disabled = true;
    try {
      if (await onChange(next) === false) button.checked = !next;
    } finally {
      button.disabled = false;
    }
  });

  return el('div', { class: 'dps-switch-control' }, [status, button]);
}
function settingRow(title, hint, control, extra = null) {
  const tip = typeof extra === 'string' ? extra : extra?.tip || '';
  const tipIcon = (typeof extra === 'object' && extra?.tipIcon) || 'help';
  const titleNode = el('div', { class: 'setting-title setting-title-row' }, [
    el('span', { text: title }),
    tip ? infoTip(tip, `${title}说明`, '', tipIcon) : null
  ].filter(Boolean));
  const controlWrap = el('div', { class: 'setting-control' }, [control]);
  return el('div', { class: 'setting-block setting-flex-row' }, [
    el('div', { class: 'setting-label-col' }, [
      titleNode,
      hint ? el('p', { class: 'setting-hint', text: hint }) : null
    ].filter(Boolean)),
    controlWrap
  ]);
}
async function savePref(key, value) {
  $('prefs-status').textContent = '正在保存…';
  try { await api.writePrefs({ [key]: value }); settingsDone('设置已保存'); return true; }
  catch { $('prefs-status').textContent = '保存失败，请检查数据目录权限'; return false; }
}
function prefRow(row, prefs) {
  const value = prefs[row.key];
  const tipOpt = row.tip ? { tip: row.tip, tipIcon: row.tipIcon || 'help' } : null;
  if (row.type === 'switch') {
    return settingRow(row.title, row.hint, prefToggle({
      id: 'pref-' + row.key,
      label: row.title,
      value: Boolean(value),
      onLabel: row.onLabel,
      offLabel: row.offLabel,
      onChange: next => savePref(row.key, next)
    }), tipOpt);
  }
  // 手改过 prefs.json、值不在预设里时，把它当成一个选项显示出来，而不是显示「未选择」。
  const options = row.options.some(option => option.value === value) || !row.custom ? row.options : [...row.options, { value, label: row.custom(value), hint: '当前自定义值' }];
  return settingRow(row.title, row.hint, optionSelect({ id: 'pref-' + row.key, label: row.title, value, options, onChange: next => savePref(row.key, next) }), tipOpt);
}
/* ---------------- 软件更新（关于页 + 应用内更新弹窗） ---------------- */

const RELEASES_URL = 'https://github.com/JohnMuyuan/TokenPulse/releases/latest';
let updateInfo = null;
let snoozedUpdateVersion = '';
let pendingUpdatePrompt = false;
let pendingUpdateTimer = 0;
let lastModalNotesSig = '';

/** 把单行 Markdown（反引号代码、**加粗**、[链接](https://...)）安全转为纯 DOM 节点，绝不走 innerHTML。 */
function renderInlineMarkdown(text) {
  const frag = document.createDocumentFragment();
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\))/g;
  let lastIdx = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > lastIdx) frag.append(document.createTextNode(text.slice(lastIdx, m.index)));
    const token = m[0];
    if (token.startsWith('`')) {
      frag.append(el('code', { class: 'update-md-code', translate: 'no', text: token.slice(1, -1) }));
    } else if (token.startsWith('**')) {
      frag.append(el('strong', { text: token.slice(2, -2) }));
    } else if (m[2] && m[3]) {
      frag.append(el('a', { class: 'update-md-link', href: m[3], target: '_blank', rel: 'noreferrer', text: m[2] }));
    }
    lastIdx = re.lastIndex;
  }
  if (lastIdx < text.length) frag.append(document.createTextNode(text.slice(lastIdx)));
  return frag;
}

/** 安全渲染 GitHub Release Markdown 正文为 DOM 结构（支持标题、多级无序列表与段落）。 */
function renderUpdateMarkdown(body) {
  const frag = document.createDocumentFragment();
  const lines = String(body || '').replace(/\r\n?/g, '\n').split('\n');
  let listNode = null;
  const flushList = () => { if (listNode) { frag.append(listNode); listNode = null; } };
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) { flushList(); continue; }
    const heading = trimmed.match(/^#{1,4}\s+(.+)$/);
    if (heading) {
      flushList();
      frag.append(el('h3', { class: 'update-md-h' }, [renderInlineMarkdown(heading[1].trim())]));
      continue;
    }
    const bullet = rawLine.match(/^(\s*)(?:[-*•]|\d+\.)\s+(.+)$/);
    if (bullet) {
      if (!listNode) listNode = el('ul', { class: 'update-md-list' });
      const isSub = bullet[1].length >= 2;
      listNode.append(el('li', isSub ? { class: 'is-sub' } : {}, [renderInlineMarkdown(bullet[2].trim())]));
      continue;
    }
    flushList();
    frag.append(el('p', { class: 'update-md-p' }, [renderInlineMarkdown(trimmed)]));
  }
  flushList();
  return frag;
}

function formatReleaseDate(iso) {
  const ms = Date.parse(iso || '');
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())}`;
}

function syncUpdateModal(info = updateInfo) {
  const dialog = $('update-modal');
  if (!dialog || !info || !info.version) return;
  const cur = `v${info.currentVersion}`;
  const next = `v${info.version}`;
  const canInstall = info.canInstall !== false;
  const notes = Array.isArray(info.releaseNotes) ? info.releaseNotes : [];
  const count = notes.length || info.skippedCount || 0;

  $('update-modal-title').textContent = `发现新版本 ${next}`;
  $('update-modal-versions').textContent = `${cur} → ${next}`;
  const countNode = $('update-modal-count');
  if (count > 1) {
    countNode.textContent = info.notesTruncated
      ? `已合并最近 ${count} 个版本，更多见 GitHub`
      : `共跨越 ${count} 个版本，已合并更新日志`;
    countNode.hidden = false;
  } else {
    countNode.hidden = true;
  }

  const notesHost = $('update-modal-notes');
  const notesSig = `${info.version}|${canInstall}|${Boolean(info.notesLoading)}|${Boolean(info.notesTruncated)}|${notes.map(n => `${n.version}:${(n.body || '').length}`).join(',')}`;
  if (notesSig !== lastModalNotesSig) {
    lastModalNotesSig = notesSig;
    const blocks = [];
    if (info.notesLoading && !notes.length) {
      blocks.push(el('div', { class: 'update-notes-loading' }, [
        el('span', { text: '正在从 GitHub 汇总跨版本更新日志…' }),
      ]));
    } else if (notes.length) {
      for (const entry of notes) {
        const releaseDate = formatReleaseDate(entry.publishedAt);
        const url = entry.url || info.releaseUrl || RELEASES_URL;
        const bodyNodes = entry.body
          ? [renderUpdateMarkdown(entry.body)]
          : [el('p', { class: 'update-md-p muted', text: '该版本未填写详细更新说明。' })];
        blocks.push(el('section', { class: 'update-release-block', 'data-release-version': entry.version }, [
          el('div', { class: 'update-release-head' }, [
            el('div', { class: 'update-release-head-left' }, [
              el('h2', { class: 'update-release-ver', translate: 'no', text: `v${entry.version}` }),
              releaseDate ? el('span', { class: 'update-release-date', translate: 'no', text: releaseDate }) : null,
            ]),
            el('a', { class: 'update-release-link', href: url, target: '_blank', rel: 'noreferrer' }, [
              el('span', { text: '发布页' }),
              icon('external'),
            ]),
          ]),
          ...bodyNodes,
        ]));
      }
      if (info.notesTruncated) {
        blocks.push(el('div', { class: 'update-notes-truncated' }, [
          el('span', { text: '中间跨越的版本较多，以上为最近的合并记录。' }),
          el('a', { class: 'text-btn', href: info.releaseUrl || RELEASES_URL, target: '_blank', rel: 'noreferrer' }, ['查看全部历史版本', icon('external')]),
        ]));
      }
    } else {
      blocks.push(el('div', { class: 'update-notes-fallback' }, [
        el('span', { text: canInstall ? '未能加载详细更新日志，仍可直接点击下方「下载并更新」。' : '未能加载详细更新日志，请前往 GitHub 查看发布说明并下载。' }),
        el('a', { class: 'text-btn', href: info.releaseUrl || RELEASES_URL, target: '_blank', rel: 'noreferrer' }, ['前往 GitHub 查看完整发布说明', icon('external')]),
      ]));
    }
    notesHost.replaceChildren(...blocks);
  }

  const progressBox = $('update-modal-progress');
  const actionBtn = $('update-modal-action');
  const actionText = $('update-modal-action-text');
  const actionIcon = actionBtn?.querySelector('use');
  const dismissBtn = $('update-modal-dismiss');

  if (canInstall && info.status === 'downloading') {
    const pct = Math.max(0, Math.min(100, Number(info.progress ?? 0)));
    progressBox.className = 'update-modal-progress';
    progressBox.hidden = false;
    progressBox.replaceChildren(
      el('div', { class: 'update-modal-progress-head' }, [
        el('span', { text: `正在下载 ${next}… 完成后将自动安装并重启` }),
        el('strong', { class: 'num', translate: 'no', text: `${pct}%` }),
      ]),
      track(pct, false, '下载进度', 'five'),
    );
    actionBtn.disabled = true;
    actionText.textContent = `正在下载 ${pct}%`;
    actionIcon?.setAttribute('href', '#i-download');
  } else if (canInstall && info.status === 'downloaded') {
    progressBox.className = 'update-modal-progress';
    progressBox.hidden = false;
    progressBox.replaceChildren(
      el('div', { class: 'update-modal-progress-head' }, [
        el('span', { text: `${next} 已下载完成，点击即可立即安装并重启` }),
        el('strong', { class: 'num', translate: 'no', text: '100%' }),
      ]),
      track(100, false, '下载进度', 'five'),
    );
    actionBtn.disabled = false;
    actionText.textContent = '立即安装并重启';
    actionIcon?.setAttribute('href', '#i-update');
  } else if (canInstall && info.status === 'error') {
    progressBox.className = 'update-modal-progress is-error';
    progressBox.hidden = false;
    progressBox.replaceChildren(
      el('div', { class: 'update-modal-progress-head' }, [
        el('span', { text: info.error || '下载失败，请重试' }),
      ]),
    );
    actionBtn.disabled = false;
    actionText.textContent = '重试下载';
    actionIcon?.setAttribute('href', '#i-refresh');
  } else {
    progressBox.hidden = true;
    progressBox.replaceChildren();
    actionBtn.disabled = false;
    if (canInstall) {
      actionText.textContent = '下载并更新';
      actionIcon?.setAttribute('href', '#i-download');
    } else {
      actionText.textContent = '前往 GitHub 下载';
      actionIcon?.setAttribute('href', '#i-external');
    }
  }
  if (dismissBtn) dismissBtn.disabled = Boolean(canInstall && info.status === 'downloading');
}

function shouldAutoPromptUpdate(info) {
  if (!info || !info.version) return false;
  if (info.updateMode === 'auto') return false;
  if (info.status !== 'available' && info.status !== 'downloaded') return false;
  if (info.dismissedVersion && info.dismissedVersion === info.version) return false;
  if (snoozedUpdateVersion && snoozedUpdateVersion === info.version) return false;
  return true;
}

function canShowUpdateModalNow() {
  if (document.hidden) return false;
  if (api.isDemo?.()) return false;
  const boot = $('boot');
  if (boot && !boot.classList.contains('done')) return false;
  if ($('settings') && !$('settings').hidden) return false;
  if ($('agy-switch-modal') && !$('agy-switch-modal').hidden) return false;
  if ($('whatsnew')) return false;
  if (window.PulseIntro?.active?.()) return false;
  if ($('update-modal')?.open) return false;
  return true;
}

function openUpdateModal(info = updateInfo) {
  const dialog = $('update-modal');
  if (!dialog || !info || !info.version) return false;
  pendingUpdatePrompt = false;
  if (pendingUpdateTimer) { clearTimeout(pendingUpdateTimer); pendingUpdateTimer = 0; }
  syncUpdateModal(info);
  if (!dialog.open) dialog.showModal();
  return true;
}
window.openUpdateModal = openUpdateModal;

function maybeShowPendingUpdateModal() {
  if (!pendingUpdatePrompt) return;
  if (!shouldAutoPromptUpdate(updateInfo)) {
    pendingUpdatePrompt = false;
    if (pendingUpdateTimer) { clearTimeout(pendingUpdateTimer); pendingUpdateTimer = 0; }
    return;
  }
  if (canShowUpdateModalNow()) {
    openUpdateModal(updateInfo);
    return;
  }
  if (!pendingUpdateTimer) {
    pendingUpdateTimer = setTimeout(() => {
      pendingUpdateTimer = 0;
      maybeShowPendingUpdateModal();
    }, 800);
  }
}

function snoozeCurrentUpdate() {
  if (!updateInfo?.version) return;
  snoozedUpdateVersion = updateInfo.version;
  if (updateInfo.installAfterDownload) {
    updateInfo = { ...updateInfo, installAfterDownload: false };
    api.snoozeUpdate?.().catch(() => {});
  }
}
$('update-modal')?.addEventListener('cancel', () => {
  snoozeCurrentUpdate();
});
$('update-modal')?.addEventListener('close', () => {
  const dialog = $('update-modal');
  const reason = dialog.returnValue;
  // 按现代 Dialog 规范每次关闭后清空 returnValue，避免 Esc 关闭读到上次残留值
  dialog.returnValue = '';
  if (reason !== 'dismiss') snoozeCurrentUpdate();
});
$('update-modal-close')?.addEventListener('click', () => {
  snoozeCurrentUpdate();
  const dialog = $('update-modal');
  if (dialog?.open) dialog.close('later');
});
$('update-modal-later')?.addEventListener('click', () => {
  snoozeCurrentUpdate();
  const dialog = $('update-modal');
  if (dialog?.open) dialog.close('later');
});
$('update-modal-dismiss')?.addEventListener('click', async () => {
  const dialog = $('update-modal');
  const ver = updateInfo?.version;
  if (ver) {
    snoozedUpdateVersion = ver;
    try {
      const next = await api.dismissUpdate?.(ver);
      if (next) renderUpdate(next);
    } catch { /* 忽略 */ }
  }
  if (dialog?.open) dialog.close('dismiss');
});
$('update-modal-action')?.addEventListener('click', async () => {
  if (!updateInfo?.version) return;
  if (updateInfo.canInstall === false) {
    const url = updateInfo.releaseUrl || RELEASES_URL;
    window.open(url, '_blank', 'noopener,noreferrer');
    snoozedUpdateVersion = updateInfo.version;
    const dialog = $('update-modal');
    if (dialog?.open) dialog.close('external');
    return;
  }
  if (updateInfo.status === 'downloaded') {
    await api.installUpdate?.();
    return;
  }
  try {
    const next = await api.downloadAndInstallUpdate?.();
    if (next) renderUpdate(next);
  } catch { /* 错误状态由主进程推送 */ }
});

/** 更新状态卡片：一个图标 + 一句话 + 一行说明 + 进度 / 按钮。状态由主进程推送（updater.ts）。 */
function renderUpdate(info = updateInfo) {
  updateInfo = info;
  if (!info) return;
  const canInstall = info.canInstall !== false;
  const currentVer = `v${info.currentVersion}`;
  const next = info.version ? `v${info.version}` : '';
  const checked = info.checkedAt ? `上次检查 ${date(info.checkedAt)}` : '';
  const mode = info.updateMode || (info.autoUpdate ? 'auto' : 'prompt');
  const view = {
    unsupported: ['info', `当前版本 ${currentVer}`, info.reason, 'muted'],
    idle: ['update', `当前版本 ${currentVer}`, !canInstall ? (info.reason || '便携版：发现新版本会在软件内弹窗提醒') : mode === 'auto' ? '会在后台自动检查并下载新版本' : '会在后台定期检查新版本并弹窗提醒', ''],
    checking: ['update', '正在检查更新…', '连接 GitHub 发布页', 'busy'],
    latest: ['check', `已是最新版本 ${currentVer}`, checked, 'ok'],
    available: ['download', `发现新版本 ${next}`, !canInstall ? '便携版请前往 GitHub 下载新版本' : '点「查看更新内容」预览更新日志，或直接「下载并更新」', 'accent'],
    downloading: ['download', `正在下载 ${next}`, `${info.progress ?? 0}% · 在后台进行，可以继续使用`, 'busy'],
    downloaded: ['check', `新版本 ${next} 已下载`, mode === 'auto' ? '窗口收进托盘或最小化后会自动安装并重启，也可以现在就更新' : '点「立即重启并更新」完成安装', 'accent'],
    error: ['alert', '检查更新失败', info.error || '稍后会自动重试', 'warn']
  }[info.status] || ['update', `当前版本 ${currentVer}`, '', ''];
  const [iconName, title, sub, tone] = view;
  const actions = [];
  const action = (text, handler, primary = false, iconId) => {
    const button = el('button', { type: 'button', class: 'btn' + (primary ? ' btn-accent' : '') }, [iconId ? icon(iconId) : null, text]);
    button.addEventListener('click', async () => { button.disabled = true; try { const res = await handler(); if (res) renderUpdate(res); } catch { /* 状态由主进程推送 */ } finally { button.disabled = false; } });
    return button;
  };
  if (info.status === 'unsupported') {
    actions.push(el('a', { class: 'btn', href: RELEASES_URL, target: '_blank', rel: 'noreferrer' }, [icon('external'), '前往 GitHub 下载']));
  } else if (info.status === 'downloaded' && canInstall) {
    actions.push(action('立即重启并更新', () => api.installUpdate(), true, 'update'));
  } else if (info.status === 'available') {
    actions.push(action('查看更新内容', () => { closeModal('settings'); openUpdateModal(info); }, false, 'update'));
    if (canInstall) actions.push(action('下载并更新', () => { closeModal('settings'); openUpdateModal(info); return api.downloadAndInstallUpdate(); }, true, 'download'));
    else actions.push(el('a', { class: 'btn btn-accent', href: info.releaseUrl || RELEASES_URL, target: '_blank', rel: 'noreferrer' }, [icon('external'), '前往 GitHub 下载']));
  }
  if (['idle', 'latest', 'error', 'available'].includes(info.status)) {
    actions.push(action(info.status === 'error' ? '重试' : '检查更新', () => api.checkForUpdates(), false, 'refresh'));
  }
  $('update-card').className = `update-card ${tone}`.trim();
  // replaceChildren 会把 null 当成文字「null」渲染出来，先滤掉。只有「检查中」的刷新图标转圈，下载箭头转起来是倒的。
  $('update-card').replaceChildren(...[
    el('span', { class: 'update-icon' + (info.status === 'checking' ? ' spinning' : '') }, [icon(iconName)]),
    el('div', { class: 'update-text' }, [
      el('b', { text: title }),
      sub ? el('span', { text: sub }) : null,
      info.status === 'downloading' ? track(info.progress ?? 0, false, '下载进度', 'five') : null
    ]),
    actions.length ? el('div', { class: 'update-actions' }, actions) : null
  ].filter(Boolean));

  // 同步正在打开的软件内更新弹窗，或按需触发自动弹窗（绝不发系统通知）
  const modal = $('update-modal');
  if (modal?.open) {
    if (info.version) syncUpdateModal(info);
    else modal.close('done');
  } else if (shouldAutoPromptUpdate(info)) {
    pendingUpdatePrompt = true;
    maybeShowPendingUpdateModal();
  }

  // 不支持原地自动安装的版本（便携版 / 免安装版 / 开发模式）不显示静默自动更新开关。
  if (!canInstall || info.status === 'unsupported') { $('update-auto').replaceChildren(); return; }
  if (!$('pref-updateMode')) {
    $('update-auto').replaceChildren(settingRow('更新方式', '决定发现新版本后的提醒与安装策略', optionSelect({
      id: 'pref-updateMode', label: '更新方式', value: mode,
      options: [
        { value: 'prompt', label: '弹窗提醒（推荐）', hint: '发现新版本时在软件内弹窗展示更新日志，点「下载并更新」再安装' },
        { value: 'auto', label: '后台静默更新', hint: '后台自动下载，窗口收进托盘或最小化时静默安装并重启' }
      ],
      onChange: next => savePref('updateMode', next)
    })));
  }
}
function loadUpdateState() {
  api.updateState?.().then(renderUpdate).catch(() => {});
}
api.onUpdateState?.(renderUpdate);

/* ---------------- CC Switch 导入（数据页） ---------------- */

function renderCcSwitch(status = current?.ccSwitch, prefs) {
  if (!status) return;
  let title, sub, tone = '';
  if (!status.enabled) { title = '已关闭导入'; sub = '统计里只有 TokenPulse 自己扫描到的记录'; }
  else if (!status.found) { title = '没有找到 CC Switch'; sub = `本机没有 ${status.path || '~/.cc-switch/cc-switch.db'}，装了 CC Switch 之后会自动导入`; }
  else if (status.error) { title = '读取 CC Switch 失败'; sub = status.error; tone = 'warn'; }
  else {
    const requests = status.sources.reduce((n, item) => n + item.requests, 0);
    title = requests ? `已补入 ${number(requests)} 次请求` : '没有需要补的记录';
    sub = [
      status.sources.length ? status.sources.map(item => `${item.source} ${number(item.requests)}`).join(' · ') : '',
      `${number(status.importedDays)} 个「天 × 工具」来自 CC Switch，${number(status.skippedDays)} 个本机已有、跳过`,
      status.proxyRequests ? `${number(status.proxyRequests)} 次代理请求用于型号核验` : '',
      status.syncedAt ? `${date(status.syncedAt)} 同步` : ''
    ].filter(Boolean).join('；');
    tone = 'ok';
  }
  const sync = el('button', { class: 'btn', id: 'cc-switch-sync' }, [icon('refresh'), '立即同步']);
  sync.disabled = !status.enabled;
  sync.addEventListener('click', async () => {
    sync.disabled = true; sync.classList.add('is-busy');
    try { render(await api.syncCcSwitch()); renderCcSwitch(); }
    catch { $('prefs-status').textContent = '同步失败，请重试'; }
    finally { sync.disabled = false; sync.classList.remove('is-busy'); }
  });
  $('cc-switch-card').className = `update-card ${tone}`.trim();
  $('cc-switch-card').replaceChildren(
    el('span', { class: 'update-icon' }, [icon(status.found && status.enabled && !status.error ? 'check' : 'info')]),
    el('div', { class: 'update-text' }, [el('b', { text: title }), el('span', { text: sub })]),
    el('div', { class: 'update-actions' }, [sync])
  );
  if (prefs) {
    $('cc-switch-pref').replaceChildren(settingRow('自动同步', '检测到 CC Switch 时自动补齐历史用量', optionSelect({
      id: 'pref-ccSwitch', label: '从 CC Switch 导入', value: prefs.ccSwitch !== false,
      options: [
        { value: true, label: '自动导入', hint: '默认。检测到 CC Switch 就补上缺的记录' },
        { value: false, label: '不导入', hint: '只统计 TokenPulse 自己扫描到的' }
      ],
      onChange: async next => {
        if (!await savePref('ccSwitch', next)) return false;
        try { render(await api.refresh()); renderCcSwitch(); } catch { $('prefs-status').textContent = '同步失败，请重试'; }
        return true;
      }
    })));
  }
}

/** 工具筛选的选项跟着数据走：导入了 OpenCode 之类的才会出现。 */
function syncSourceOptions(snapshot) {
  const select = $('source-filter');
  const names = ['Claude Code', 'Codex CLI', 'Grok Build', ...(snapshot.sources || []).map(item => item.source)].filter((name, i, all) => all.indexOf(name) === i);
  const currentNames = [...select.options].slice(1).map(option => option.value);
  if (names.join('\u0000') === currentNames.join('\u0000')) return;
  select.replaceChildren(el('option', { value: 'all', text: '全部工具' }), ...names.map(name => el('option', { value: name, text: name })));
  select.value = names.includes(state.source) ? state.source : 'all';
}

/* ---------------- 模型知识库（关于页） ---------------- */

/** 知识库写的是哪天就显示哪天：按时区换算的话，东八区零点的日期在别的时区会变成前一天。 */
function knowledgeDate(value) {
  const m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12).toLocaleDateString(dateLocale(), { year: 'numeric', month: 'long', day: 'numeric' }) : '—';
}
function renderKnowledge(info) {
  if (!info) return;
  const tone = info.error ? 'warn' : info.updated ? 'accent' : '';
  const sub = [
    `${knowledgeDate(info.updatedAt)} 更新`,
    `${number(info.prices)} 条定价规则 · ${number(info.aliases)} 条型号等价规则`,
    info.source === 'downloaded' ? '已从 GitHub 更新' : '随安装包内置',
    info.error || (info.checkedAt ? `${date(info.checkedAt)} 检查过${info.updated ? '，已更新到最新' : '，已是最新'}` : '')
  ].filter(Boolean).join(' · ');
  const check = el('button', { class: 'btn', id: 'knowledge-check' }, [icon('refresh'), '检查更新']);
  check.addEventListener('click', async () => {
    check.disabled = true; check.classList.add('is-busy');
    try { renderKnowledge(await api.checkKnowledge()); }
    catch { $('prefs-status').textContent = '检查知识库失败，请重试'; }
    finally { check.disabled = false; check.classList.remove('is-busy'); }
  });
  $('knowledge-card').className = `update-card ${tone}`.trim();
  $('knowledge-card').replaceChildren(
    el('span', { class: 'update-icon' }, [icon('cost')]),
    el('div', { class: 'update-text' }, [el('b', { text: `知识库 v${info.version}` }), el('span', { text: sub })]),
    el('div', { class: 'update-actions' }, [check])
  );
  renderKnowledgeGaps();
}
/** 数据里还没有定价的型号：用户一眼就知道知识库缺什么。 */
function renderKnowledgeGaps() {
  const gaps = new Map();
  for (const row of current?.usage || []) if (row.priced === false) gaps.set(row.model, (gaps.get(row.model) || 0) + row.requests);
  const list = [...gaps].sort((a, b) => b[1] - a[1]);
  $('knowledge-gaps').hidden = !list.length;
  $('knowledge-gaps').replaceChildren(
    icon('alert'),
    el('span', { text: `${number(list.length)} 个型号还没有定价：${list.slice(0, 6).map(([model, n]) => `${model}（${number(n)} 次）`).join('、')}${list.length > 6 ? ' 等' : ''}。更新知识库后会自动重算。` })
  );
}
function loadKnowledge() { api.knowledgeState?.().then(renderKnowledge).catch(() => {}); }

const NUMBER_OPTIONS = [
  { value: 'compact', label: '简写', hint: '默认。例如 3.03B、240.3M' },
  { value: 'exact', label: '精确到个位', hint: '例如 3,031,245,120' }
];
function setNumberMode(mode) {
  numberMode = mode === 'exact' ? 'exact' : 'compact';
  try { localStorage.setItem(NUMBER_KEY, numberMode); } catch { /* 存不下就只对这次生效 */ }
  if (current) render(current);
}
const LANGUAGE_OPTIONS = [
  { value: 'system', label: '跟随系统', hint: '跟着 Windows 的显示语言走' },
  { value: 'zh', label: '简体中文' },
  { value: 'en', label: 'English' }
];
function quotaEveryMinutes(seconds) {
  const minutes = Math.round((Number(seconds) || 60) / 60);
  return Math.min(10, Math.max(1, Number.isFinite(minutes) ? minutes : 1));
}
function quotaEveryLabel(seconds) {
  return `每 ${quotaEveryMinutes(seconds)} 分钟`;
}
/** 额度查询间隔：滑块只改整分钟，点保存才写入并让主进程改定时器。 */
function quotaIntervalRow(prefs) {
  let saved = quotaEveryMinutes(prefs.quotaEverySeconds) * 60;
  let draft = saved;
  const value = el('span', { class: 'interval-value num', id: 'pref-quota-every-value' });
  const slider = el('input', { type: 'range', class: 'interval-slider', id: 'pref-quota-every', min: '1', max: '10', step: '1', value: String(saved / 60), 'aria-label': '额度查询间隔' });
  const save = el('button', { type: 'button', class: 'btn btn-accent', id: 'pref-quota-every-save', text: '保存' });
  const paint = () => {
    value.textContent = quotaEveryLabel(draft);
    slider.setAttribute('aria-valuetext', value.textContent);
    save.disabled = draft === saved;
  };
  slider.addEventListener('input', () => {
    draft = quotaEveryMinutes(Number(slider.value) * 60) * 60;
    paint();
  });
  save.addEventListener('click', async () => {
    const next = draft;
    save.disabled = true;
    if (await savePref('quotaEverySeconds', next)) saved = next;
    paint();
  });
  paint();
  return settingRow('额度查询间隔', '官方订阅额度与余额监控的定时查询频率（1 – 10 分钟）', el('div', { class: 'interval-row' }, [
    slider,
    value,
    save,
  ]), 'Claude、ChatGPT、Grok、Antigravity 的订阅额度，以及 DeepSeek 和第三方 Key 的余额共用此间隔。默认 1 分钟；拖动后点保存生效。');
}
function renderDataMetrics(snapshot) {
  if (!$('data-metric-files')) return;
  const files = snapshot?.fileCount || 0;
  const requests = snapshot?.totals?.all?.requests || 0;
  $('data-metric-files').textContent = `${number(files)} 个会话文件`;
  $('data-metric-requests').textContent = `${number(requests)} 条请求记录`;
  const sessionCount = window.PulseSessions?.count?.() || 0;
  if ($('data-metric-sessions')) $('data-metric-sessions').textContent = sessionCount ? `${number(sessionCount)} 个会话` : '40 项分页惰性加载';
}
function renderSettings(prefs) {
  $('settings-general').replaceChildren(
    settingRow('外观', '切换日间、夜间或跟随系统主题', optionSelect({ id: 'pref-theme', label: '外观', value: themeMode, options: THEME_OPTIONS, onChange: setThemeMode })),
    settingRow('数字显示', 'Token 与请求数的展示格式', optionSelect({
      id: 'pref-number', label: '数字显示', value: numberMode, options: NUMBER_OPTIONS, onChange: setNumberMode
    }), '中文界面会在大数字旁附带「≈30.3亿」简读提示；图表坐标轴始终使用简写。'),
    settingRow('语言', '切换界面显示语言（切换后自动重载）', optionSelect({
      id: 'pref-language', label: '语言', value: window.PulseI18n?.mode() || 'system', options: LANGUAGE_OPTIONS,
      // 主进程的托盘菜单和通知也跟着换：先存进 prefs，再重新加载界面
      onChange: async next => { await savePref('language', next); window.PulseI18n?.setMode(next); }
    })),
    quotaIntervalRow(prefs),
    prefRow(QUIET_ROW, prefs),
    ...PREF_ROWS.general.map(row => prefRow(row, prefs)));
  $('settings-alerts').replaceChildren(...PREF_ROWS.alerts.map(row => prefRow(row, prefs)));
  renderCcSwitch(current?.ccSwitch, prefs);
  renderDataMetrics(current);
  hydrateInlineTips($('settings'));
}
function showSettingsTab(tab) {
  closeOptionMenu();
  for (const button of $('settings-tabs').querySelectorAll('button')) {
    button.classList.toggle('on', button.dataset.settingsTab === tab);
    button.setAttribute('aria-selected', button.dataset.settingsTab === tab);
  }
  for (const panel of $('settings').querySelectorAll('.settings-panel')) panel.hidden = panel.dataset.panel !== tab;
  $('settings').querySelector('.settings-body').scrollTop = 0;
  syncSeg($('settings-tabs'));
}
async function openSettings(tab = 'general') {
  let prefs;
  try { prefs = await api.readPrefs(); }
  catch { showStatus('设置读取失败，请重试。', true); return; }
  renderSettings(prefs);
  renderDataMetrics(current);
  $('prefs-status').textContent = '修改后自动保存';
  openModal('settings');
  showSettingsTab(tab);
  // 账号状态要探测 CLI，慢一点；先把设置窗口打开，列表随后填上。
  loadOfficialAccounts();
  $('update-auto').replaceChildren();
  loadUpdateState();
  loadKnowledge();
}
/* ---------------- 事件 ---------------- */

for (const slot of document.querySelectorAll('[data-brand]')) slot.append(brandSvg(slot.dataset.brand));
applyTheme();
applySidebar();
$('sidebar-toggle').addEventListener('click', event => {
  sidebarMode = document.documentElement.dataset.sidebar === 'collapsed' ? 'expanded' : 'collapsed';
  try { localStorage.setItem(SIDEBAR_KEY, sidebarMode); } catch {}
  transitionSidebar(event.detail > 0);
});
narrowSidebar.addEventListener('change', () => { stopSidebarMotion(); if (!sidebarMode) keepScroll(applySidebar); });
darkQuery.addEventListener('change', () => { if (themeMode === 'system') applyTheme(true); });
readLayout();
if (navHidden(state.page)) {
  const next = layoutFirstPage();
  if (next) navigate(next);
  else showLayoutEmpty();
} else applyLayout();
api.version?.().then(version => {
  for (const node of document.querySelectorAll('.app-version')) node.textContent = 'v' + version;
  // 1.0 之前都是预览版
  for (const node of document.querySelectorAll('.preview-tag, .preview-note')) node.hidden = !/^0\./.test(version);
}).catch(() => {});
for (const button of document.querySelectorAll('#nav [data-page], [data-go]')) button.addEventListener('click', () => navigate(button.dataset.page || button.dataset.go));
document.querySelector('.brand').addEventListener('click', e => { e.preventDefault(); navigate('overview'); });
$('layout-edit').addEventListener('click', () => setLayoutEdit(!layoutEdit));
$('layout-empty-edit').addEventListener('click', () => setLayoutEdit(true));
$('layout-restore-page').addEventListener('click', () => { if (state.page) showNav(state.page); });
watchLayout();
const picker = { from: '', to: '', fromTime: '00:00', toTime: '23:59', follow: false, month: '' };
function monthOf(day) { return day.slice(0, 7); }
function shiftMonth(month, n) { const [y, m] = month.split('-').map(Number); const d = new Date(y, m - 1 + n, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; }
function pickerValid() {
  const fromTime = D.parseTime(picker.fromTime, '');
  if (!picker.from || !fromTime) return false;
  if (picker.follow) {
    const now = Date.now(), today = D.dayKey(now);
    const endTime = fromTime === '00:00' ? '23:59' : D.timeKey(now);
    return `${picker.from}T${fromTime}` <= `${today}T${endTime}`;
  }
  const toTime = D.parseTime(picker.toTime, '');
  if (!picker.to || !toTime) return false;
  return `${picker.from}T${fromTime}` <= `${picker.to}T${toTime}`;
}
function renderPicker() {
  const now = Date.now(), today = D.dayKey(now);
  if (picker.follow) picker.to = today;
  const shownToTime = picker.follow ? D.timeKey(now) : picker.toTime;
  if ($('date-from').value !== picker.from) $('date-from').value = picker.from;
  if ($('time-from').value !== picker.fromTime && document.activeElement !== $('time-from')) $('time-from').value = picker.fromTime;
  if ($('date-to').value !== picker.to) $('date-to').value = picker.to;
  if ($('time-to').value !== shownToTime && document.activeElement !== $('time-to')) $('time-to').value = shownToTime;
  $('date-from').max = $('date-to').max = today;
  $('date-to').disabled = picker.follow;
  $('time-to').disabled = picker.follow;
  $('range-follow').checked = picker.follow;
  const valid = pickerValid();
  const showError = Boolean(picker.from && (picker.follow || picker.to)) && !valid;
  $('range-error').hidden = !showError;
  for (const id of ['date-from', 'time-from', 'date-to', 'time-to']) {
    if (showError) $(id).setAttribute('aria-invalid', 'true');
    else $(id).removeAttribute('aria-invalid');
  }
  $('range-apply').disabled = !valid;
  for (const button of $('range-presets').querySelectorAll('button')) button.classList.toggle('on', String(state.days) === button.dataset.days);
  const [y, m] = picker.month.split('-').map(Number);
  $('cal-title').textContent = `${y} 年 ${m} 月`;
  $('cal-next').disabled = picker.month >= monthOf(today);
  const first = new Date(y, m - 1, 1);
  $('cal-grid').replaceChildren(...Array.from({ length: 42 }, (_, i) => {
    const d = new Date(y, m - 1, 1 - first.getDay() + i), key = D.dayKey(d.getTime());
    const outside = d.getMonth() !== m - 1, future = key > today;
    const edge = !outside && (key === picker.from || key === picker.to);
    const inside = !outside && picker.from && picker.to && key > picker.from && key < picker.to;
    const cell = el('button', { type: 'button', class: 'cal-day' + (edge ? ' edge' : inside ? ' inside' : '') + (key === today ? ' today' : ''), 'data-day': key, text: d.getDate() });
    cell.disabled = outside || future;
    return cell;
  }));
}
function openPicker() {
  const now = Date.now(), today = D.dayKey(now);
  picker.from = state.from; picker.to = state.to;
  picker.follow = state.days === 'custom' ? state.follow : state.days === '24h' || (state.days !== 'custom' && state.to === today);
  if (state.days === 'custom') {
    picker.fromTime = D.parseTime(state.fromTime, '00:00');
    picker.toTime = D.parseTime(state.toTime, '23:59');
  } else if (state.days === '24h' && state.since != null) {
    picker.fromTime = D.timeKey(state.since);
    picker.toTime = D.timeKey(current?.now || now);
  } else {
    picker.fromTime = '00:00';
    picker.toTime = '23:59';
  }
  picker.month = monthOf(picker.from || today);
  $('range-popover').hidden = false;
  $('range-button').setAttribute('aria-expanded', 'true');
  renderPicker();
  // 按钮在页面中下部时，浮层往下展开会被窗口底边截掉：滚到能看全为止。
  // 要等弹出动画（从 92% 放大）播完再量，否则量到的高度偏小、滚得不够。
  const reveal = () => {
    const overflow = $('range-popover').getBoundingClientRect().bottom - (window.innerHeight - 16);
    if (overflow > 0) scroller.scrollBy({ top: overflow, behavior: reducedMotion.matches ? 'instant' : 'smooth' });
  };
  if (reducedMotion.matches) reveal(); else $('range-popover').addEventListener('animationend', reveal, { once: true });
}
function closePicker() {
  $('range-popover').hidden = true;
  $('range-button').setAttribute('aria-expanded', 'false');
}
function applyRange(days, from, to, follow = false, fromTime = '00:00', toTime = '23:59') {
  state.days = days; state.tablePage = 0; state.reqPage = 0;
  if (days === 'custom') {
    state.from = from; state.to = to; state.follow = follow;
    state.fromTime = D.parseTime(fromTime, '00:00');
    state.toTime = D.parseTime(toTime, '23:59');
  } else {
    state.follow = false;
    state.fromTime = '00:00';
    state.toTime = '23:59';
  }
  for (const [k, v] of windowCache) if (v?.error) windowCache.delete(k);
  for (const [k, v] of detailCache) if (v?.error) detailCache.delete(k);
  closePicker();
  $('app-status').hidden = true;
  if (current) { render(current); if (state.page === 'overview') playChart($('daily-chart'), true); }
}
$('range-button').addEventListener('click', () => { if ($('range-popover').hidden) openPicker(); else closePicker(); });
$('range-presets').addEventListener('click', event => {
  const button = event.target.closest('[data-days]'); if (!button) return;
  applyRange(['all', '24h'].includes(button.dataset.days) ? button.dataset.days : Number(button.dataset.days));
});
// 点日历：第一下定开始，第二下定结束；第二下早于开始就重新从这一天开始（和 AllAi 一样）。
$('cal-grid').addEventListener('click', event => {
  const key = event.target.closest('[data-day]')?.dataset.day; if (!key) return;
  if (picker.follow) picker.from = key; // 结束时间跟着当前走，点哪天就是从哪天开始
  else if (!picker.from || picker.to || key < picker.from) { picker.from = key; picker.to = ''; }
  else picker.to = key;
  renderPicker();
});
$('cal-prev').addEventListener('click', () => { picker.month = shiftMonth(picker.month, -1); renderPicker(); });
$('cal-next').addEventListener('click', () => { picker.month = shiftMonth(picker.month, 1); renderPicker(); });
$('date-from').addEventListener('change', event => { picker.from = event.target.value; if (picker.from) picker.month = monthOf(picker.from); renderPicker(); });
$('date-to').addEventListener('change', event => { picker.to = event.target.value; if (picker.to) picker.month = monthOf(picker.to); renderPicker(); });
$('time-from').addEventListener('input', event => { if (D.parseTime(event.target.value, '')) { picker.fromTime = event.target.value; renderPicker(); } });
$('time-from').addEventListener('change', event => { picker.fromTime = D.parseTime(event.target.value, '00:00'); $('time-from').value = picker.fromTime; renderPicker(); });
$('time-to').addEventListener('input', event => { if (D.parseTime(event.target.value, '')) { picker.toTime = event.target.value; renderPicker(); } });
$('time-to').addEventListener('change', event => { picker.toTime = D.parseTime(event.target.value, '23:59'); $('time-to').value = picker.toTime; renderPicker(); });
$('range-follow').addEventListener('change', event => { picker.follow = event.target.checked; renderPicker(); });
$('range-cancel').addEventListener('click', closePicker);
$('custom-range').addEventListener('submit', event => {
  event.preventDefault();
  if (!pickerValid()) {
    renderPicker();
    if (!picker.from) $('date-from').focus();
    else if (!picker.follow && !picker.to) $('date-to').focus();
    else $('time-from').focus();
    return;
  }
  applyRange('custom', picker.from, picker.to, picker.follow, picker.fromTime, picker.toTime);
});
document.addEventListener('pointerdown', event => {
  if (!$('range-popover').hidden && !event.target.closest('.range-picker')) closePicker();
});
$('range-popover').addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); closePicker(); $('range-button').focus(); } });

/* ---------------- 标题栏（窗口 frame: false，按钮跟着主题走） ---------------- */

$('win-min').addEventListener('click', () => api.windowMinimize?.());
$('win-max').addEventListener('click', () => api.windowToggleMaximize?.());
$('win-close').addEventListener('click', () => api.windowClose?.());
function showWindowState(maximized) {
  $('win-max').replaceChildren(icon(maximized ? 'win-restore' : 'win-max'));
  $('win-max').setAttribute('aria-label', maximized ? '还原' : '最大化');
  $('win-max').title = maximized ? '还原' : '最大化';
}
api.windowState?.().then(state => showWindowState(state.maximized)).catch(() => {});
api.onWindowState?.(state => showWindowState(state.maximized));

$('source-filter').addEventListener('change', event => { state.source = event.target.value; state.tablePage = 0; state.reqPage = 0; openRequests.clear(); if (current) render(current); });
$('verify-tiles').addEventListener('click', event => {
  const tile = event.target.closest('[data-verify]'); if (!tile) return;
  // 再点一次同一张卡片 = 取消筛选
  state.reqStatus = tile.dataset.verify === state.reqStatus ? 'all' : tile.dataset.verify;
  $('request-status').value = state.reqStatus;
  requeryRequests();
});
$('request-status').addEventListener('change', event => { state.reqStatus = event.target.value; requeryRequests(); });
$('usage-view').addEventListener('click', event => {
  const button = event.target.closest('[data-view]'); if (!button || button.dataset.view === state.usageView) return;
  detailResultsPending = detailPointerMotion && !reducedMotion.matches;
  showUsageView(button.dataset.view);
  if (current) render(current);
});
// 两种视图共用筛选，不让账号/核验在切到按日汇总后变成隐藏条件。
$('detail-search').append($('request-search').closest('label'));
$('detail-more').append($('request-account').closest('label'), $('request-status').closest('label'));
// 筛选浮层：点击外部 / 按 Esc 自动收起，打开其中一个时收起另一个避免重叠
$('model-picker')?.addEventListener('toggle', () => { if ($('model-picker').open && $('more-filters')?.open) $('more-filters').open = false; });
$('more-filters')?.addEventListener('toggle', () => {
  const more = $('more-filters');
  if (!more?.open) return;
  if ($('model-picker')?.open) $('model-picker').open = false;
  const panel = more.querySelector('.more-filters-panel');
  if (panel) panel.classList.toggle('align-left', more.getBoundingClientRect().right < 380);
});
document.addEventListener('pointerdown', event => {
  const picker = $('model-picker');
  if (picker?.open && !event.target.closest('#model-picker')) picker.open = false;
  const more = $('more-filters');
  if (more?.open && !event.target.closest('#more-filters')) more.open = false;
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  const more = $('more-filters');
  if (more?.open) { more.open = false; more.querySelector('summary')?.focus(); }
  const picker = $('model-picker');
  if (picker?.open) { picker.open = false; picker.querySelector('summary')?.focus(); }
});
$('retry-detail-query').addEventListener('click', () => {
  for (const [key, value] of detailCache) if (value?.error) detailCache.delete(key);
  for (const [key, value] of windowCache) if (value?.error) windowCache.delete(key);
  requestError = false; requestKey = '';
  $('app-status').hidden = true;
  requeryRequests();
});
function filterModelOptions() {
  const q = $('model-option-search').value.trim().toLowerCase();
  const labels = [...$('model-options').querySelectorAll('label')];
  for (const label of labels) label.hidden = !label.querySelector('input').value.toLowerCase().includes(q);
  $('model-options-empty').hidden = !labels.length || labels.some(label => !label.hidden);
}
$('model-option-search').addEventListener('input', filterModelOptions);
$('request-project').addEventListener('change', e => { state.project = e.target.value; requeryRequests(); });
$('request-channel').addEventListener('change', e => { state.channel = e.target.value; requeryRequests(); });
$('model-options').addEventListener('change', e => {
  if (!e.target.matches('input[type=checkbox]')) return;
  state.models = [...$('model-options').querySelectorAll('input:checked')].map(input => input.value);
  requeryRequests();
});
function syncDetailOptions(page) {
  const models = [...new Set([...(page.facets?.models || []), ...state.models])].sort();
  const host = $('model-options'), key = JSON.stringify(models);
  if (host.dataset.options !== key) {
    host.dataset.options = key;
    host.replaceChildren(...models.map(model => el('label', {}, [el('input', { type: 'checkbox', value: model }), el('span', { text: model, title: model })])));
    if (!models.length) host.append(el('span', { text: '当前范围没有模型记录' }));
  }
  for (const input of host.querySelectorAll('input')) input.checked = state.models.includes(input.value);
  filterModelOptions();
  const projects = [...new Set([...(page.facets?.projects || []).map(p => p || '__missing__'), ...(state.project ? [state.project] : [])])].sort();
  const select = $('request-project'), projectKey = JSON.stringify(projects);
  if (select.dataset.options !== projectKey) {
    select.dataset.options = projectKey;
    select.replaceChildren(el('option', { value: '', text: '全部项目' }), ...projects.map(p => el('option', { value: p, text: p === '__missing__' ? '项目未知' : p, title: p })));
  }
  select.value = state.project;
}
// 筛选动画只响应用户操作；复用标签节点，快照刷新不重播、不丢焦点。
let detailPointerMotion = true, detailResultsPending = false;
const detailAnimations = new Map();
function stopDetailMotion() {
  for (const animation of detailAnimations.values()) animation.finish();
  detailAnimations.clear();
}
document.addEventListener('pointerdown', () => { detailPointerMotion = true; $('detail-filters').removeAttribute('data-keyboard'); }, true);
document.addEventListener('keydown', () => { detailPointerMotion = false; detailResultsPending = false; $('detail-filters').setAttribute('data-keyboard', ''); stopDetailMotion(); }, true);
reducedMotion.addEventListener('change', event => { if (event.matches) { detailResultsPending = false; stopDetailMotion(); } });
function detailMotion(node, from, to, duration = 160) {
  const previous = detailAnimations.get(node);
  // 快速反向操作从当前画面续接，而非每次从头闪现。
  if (previous) { const style = getComputedStyle(node); from = { opacity: style.opacity, transform: style.transform }; previous.cancel(); }
  if (reducedMotion.matches || !detailPointerMotion) return null;
  const animation = node.animate([from, to], { duration, easing: getComputedStyle(document.documentElement).getPropertyValue('--ease').trim() });
  detailAnimations.set(node, animation);
  animation.finished.then(() => { if (detailAnimations.get(node) === animation) detailAnimations.delete(node); }, () => { if (detailAnimations.get(node) === animation) detailAnimations.delete(node); });
  return animation;
}
function moveDetailChips(before) {
  for (const [node, rect] of before) {
    if (!node.isConnected || node.dataset.leaving) continue;
    const next = node.getBoundingClientRect(), x = rect.left - next.left, y = rect.top - next.top;
    if (Math.abs(x) > 1 || Math.abs(y) > 1) detailMotion(node, { transform: 'translate(' + x + 'px,' + y + 'px)' }, { transform: 'none' });
  }
}
function revealDetailResults() {
  if (!detailResultsPending || state.page !== 'usage' || analysis.loading || analysis.error || !requestPage) return;
  if (requestKey !== JSON.stringify(requestQuery()) + '|' + (current?.scannedAt || '')) return;
  detailResultsPending = false;
  detailMotion($('view-' + state.usageView), { opacity: .65 }, { opacity: 1 });
}
function renderDetailChips() {
  const host = $('detail-filter-chips'), chips = [];
  const existing = new Map([...host.children].map(node => [node.dataset.key, node]));
  function chip(key, text, remove, raw = false) {
    let button = existing.get(key);
    if (!button) button = el('button', { class: 'btn', type: 'button', title: '移除此筛选' });
    if (button.dataset.leaving) { delete button.dataset.leaving; button.disabled = false; detailMotion(button, { opacity: 0, transform: 'scale(.97)' }, { opacity: 1, transform: 'none' }); }
    button.dataset.key = key;
    if (raw) button.setAttribute('translate', 'no'); else button.removeAttribute('translate');
    const label = (!raw && window.PulseI18n?.lang() === 'en' ? window.PulseI18n.t(text) : text) + ' ×';
    if (button.textContent !== label) button.textContent = label;
    button.onclick = () => { remove(); requeryRequests(); };
    chips.push(button);
  }
  for (const model of state.models) chip('model:' + model, model, () => { state.models = state.models.filter(m => m !== model); }, true);
  if (state.project) chip('project', state.project === '__missing__' ? '项目未知' : state.project, () => { state.project = ''; $('request-project').value = ''; }, state.project !== '__missing__');
  if (state.channel !== 'all') chip('channel', { official: '官方订阅', api: 'API Key / 中转站', unknown: '归属未知' }[state.channel], () => { state.channel = 'all'; $('request-channel').value = 'all'; });
  if (state.reqAccount) chip('account', $('request-account').selectedOptions[0]?.textContent || state.reqAccount, () => { state.reqAccount = ''; $('request-account').value = ''; }, true);
  if (state.reqSession) chip('session', (window.PulseI18n?.lang() === 'en' ? 'Session: ' : '会话：') + (state.reqSessionLabel || state.reqSession), () => { state.reqSession = ''; state.reqSessionLabel = ''; }, true);
  if (state.reqStatus !== 'all') chip('status', $('request-status').selectedOptions[0]?.textContent || state.reqStatus, () => { state.reqStatus = 'all'; $('request-status').value = 'all'; });
  if (state.reqSearch.trim()) chip('search', state.reqSearch.trim(), () => { state.reqSearch = ''; $('request-search').value = ''; }, true);
  for (const node of chips) if (!node.isConnected) {
    host.append(node);
    detailMotion(node, { opacity: 0, transform: 'scale(.97)' }, { opacity: 1, transform: 'none' });
  }
  for (const node of existing.values()) if (!chips.includes(node) && !node.dataset.leaving) {
    node.dataset.leaving = 'true'; node.disabled = true;
    if (node === document.activeElement) $('model-picker').querySelector('summary').focus();
    const animation = detailMotion(node, { opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(.97)' }, 125);
    const remove = () => {
      if (!node.dataset.leaving) return;
      const before = new Map([...host.children].filter(n => n !== node && !n.dataset.leaving).map(n => [n, n.getBoundingClientRect()]));
      node.remove(); moveDetailChips(before);
    };
    if (animation) animation.finished.then(remove, () => {}); else remove();
  }
  $('clear-detail-filters').disabled = !hasDetailFilters();
  const moreCount = Number(Boolean(state.project)) + Number(state.channel !== 'all') + Number(Boolean(state.reqAccount)) + Number(state.reqStatus !== 'all');
  const moreBadge = $('more-filters-count');
  if (moreBadge) { moreBadge.hidden = !moreCount; moreBadge.textContent = moreCount ? String(moreCount) : ''; }
  $('more-filters')?.querySelector('summary')?.classList.toggle('has-active', moreCount > 0);
  $('export-csv').disabled = Boolean(analysis?.loading) || !filteredRecords.length;
}
$('clear-detail-filters').addEventListener('click', () => {
  Object.assign(state, { models: [], project: '', channel: 'all', reqAccount: '', reqSession: '', reqSessionLabel: '', reqStatus: 'all', reqSearch: '' });
  $('request-project').value = $('request-account').value = $('request-search').value = $('model-option-search').value = '';
  filterModelOptions();
  $('request-channel').value = $('request-status').value = 'all';
  requeryRequests();
});
$('request-account').addEventListener('change', event => { state.reqAccount = event.target.value; requeryRequests(); });
$('request-sort').addEventListener('change', event => { state.reqSort = event.target.value; requeryRequests(); });
let requestSearchTimer = 0;
$('request-search').addEventListener('input', event => {
  state.reqSearch = event.target.value;
  clearTimeout(requestSearchTimer);
  // 每敲一个字就起一个查询线程太浪费，停下来 250ms 再查
  requestSearchTimer = setTimeout(() => requeryRequests(), 250);
});
$('request-prev').addEventListener('click', () => { state.reqPage--; requeryRequests(false); });
$('request-next').addEventListener('click', () => { state.reqPage++; requeryRequests(false); });
function jumpRequestPage() {
  const pages = Math.max(1, requestPage?.pages || 1);
  const raw = Math.floor(Number($('request-page-input')?.value));
  if (!Number.isFinite(raw)) return;
  const target = Math.min(pages, Math.max(1, raw));
  $('request-page-input').value = String(target);
  if (target - 1 === state.reqPage) return;
  state.reqPage = target - 1;
  requeryRequests(false);
}
$('request-page-go')?.addEventListener('click', jumpRequestPage);
$('request-page-input')?.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); jumpRequestPage(); } });
/**
 * 展开 / 收起只动这一行下面的详情，不整表重画：整表 replaceChildren 时被点的那一行（刚拿到焦点）
 * 被删掉再插回来，Chromium 的滚动锚点跟着丢了，页面会往上跳好几百像素（真实鼠标点击才复现）。
 */
function toggleRequest(row) {
  const key = row.dataset.key;
  const data = requestPage?.rows.find(item => item.key === key); if (!data) return;
  const open = !openRequests.has(key);
  if (open) { openRequests.add(key); row.after(requestDetail(data)); }
  else { openRequests.delete(key); if (row.nextElementSibling?.classList.contains('request-detail')) row.nextElementSibling.remove(); }
  row.classList.toggle('open', open);
  row.setAttribute('aria-expanded', String(open));
}
$('request-rows').addEventListener('click', event => { const row = event.target.closest('.request-row'); if (row) toggleRequest(row); });
$('request-rows').addEventListener('keydown', event => {
  const row = event.target.closest('.request-row');
  if (row && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); toggleRequest(row); }
});
$('verify-help').addEventListener('click', () => {
  const open = $('verify-method').hidden;
  $('verify-method').hidden = !open;
  $('verify-help').setAttribute('aria-expanded', String(open));
});
$('export-requests').addEventListener('click', async () => {
  const button = $('export-requests'); button.disabled = true;
  try {
    const page = await api.requests(requestQuery({ all: true }));
    const rows = page.rows.map(row => ({ ...row, provider: row.provider || '', contextRate: contextFillText(row), reasoningRate: reasoningText(row), autoStepText: (row.autoStep || row.calls) >= 2 ? String(row.autoStep || row.calls) : '', cacheHitRate: cacheHitText(row), firstTokenMs: row.timing?.firstTokenMs ?? row.timing?.firstByteMs ?? '', totalMs: row.timing?.ms ?? '', tokensPerSec: row.timing ? (row.timing.tokensPerSec ?? (row.timing.avgTokensPerSec != null ? '≈' + row.timing.avgTokensPerSec : '')) : (row.estimate && row.source !== 'Antigravity' && row.source !== 'DeepSeek Harness' ? '≈' + row.estimate.tokensPerSec : ''), routeVia: row.timing ? (row.timing.provider === 'Antigravity' ? 'Antigravity 本地记录' : row.timing.pass ? '透明转发' : `本地路由 · ${row.timing.provider || ''}`) : '', time: clock(row.at).full, project: projectOf(row.cwd), reason: row.reasons.join('；'), requested: row.requested || '', returned: row.returned || '', accountLabel: row.account?.label || (row.official === false ? 'API Key / 中转站' : ''), accountBasis: row.account ? ACCOUNT_BASIS[row.account.basis] : '', ...(share => ({ quotaFive: share?.five ? share.five.pct.toFixed(4) + '%' : '', quotaWeek: share?.week ? share.week.pct.toFixed(4) + '%' : '' }))(quotaShare(row)) }));
    if (await api.exportCsv(D.csv(rows, REQUEST_COLUMNS), 'requests')) showStatus(`已导出 ${number(rows.length)} 次请求。`);
  } catch { showStatus('导出失败，请检查保存位置是否可写。', true); }
  finally { button.disabled = !requestPage?.total; }
});
$('chart-style')?.addEventListener('click', event => {
  const button = event.target.closest('[data-chart-style]'); if (!button) return;
  state.chartStyle = button.dataset.chartStyle === 'line' ? 'line' : 'bar';
  for (const item of $('chart-style').querySelectorAll('button')) { item.classList.toggle('on', item === button); item.setAttribute('aria-pressed', String(item === button)); }
  syncSeg($('chart-style'));
  if (analysis) dailyChart(true);
});
$('chart-metric').addEventListener('click', event => {
  const button = event.target.closest('[data-metric]'); if (!button) return;
  state.metric = button.dataset.metric;
  for (const item of $('chart-metric').querySelectorAll('button')) { item.classList.toggle('on', item === button); item.setAttribute('aria-pressed', item === button); }
  syncSeg($('chart-metric'));
  if (analysis) dailyChart(true);
});
$('account-tabs').addEventListener('click', event => {
  if (tabDragged) { tabDragged = false; event.preventDefault(); event.stopPropagation(); return; }
  const button = event.target.closest('[data-account]'); if (!button) return;
  state.account = button.dataset.account;
  if (current) { enter(); renderQuota(); }
});
// 额度详情右上角的「添加账号」（0.3.42）：三种账号的入口放在一起，不用去设置里找
$('quota-add-account').addEventListener('click', event => {
  const trigger = event.currentTarget;
  if (trigger.getAttribute('aria-expanded') === 'true') { closeOptionMenu(true); return; }
  openOptionMenu(trigger, '添加哪一种账号', [
    { value: 'official', label: 'ChatGPT / Claude / Grok 官方账号', hint: '去设置 → 官方账号里登录，或者添加本机 CLI 已经登录的账号' },
    { value: 'deepseek', label: 'DeepSeek', hint: '填 DeepSeek 开放平台的 API Key，监控余额' },
    { value: 'relay', label: '第三方中转站的 Key', hint: '填站点地址和 Key，监控余额和额度（sub2api、new-api）' },
  ], null, value => {
    if (value === 'official') openSettings('accounts');
    else if (!window.DeepSeekBalance?.state()) toast('余额监控还没准备好，请稍后再试', { kind: 'error' });
    else window.DeepSeekBalance.open(null, value);
  });
});
$('account-tabs').addEventListener('pointerdown', event => {
  // 还在「按下未拖动」状态的旧手势（上次在这一行外面松的手，这里收不到 pointerup）直接作废，不能挡住这一次
  if (event.button !== 0 || tabGesture?.mode === 'reorder') return;
  tabGesture = null;
  tabDragged = false;
  const button = event.target.closest('#account-tabs > button');
  if (!button) return;
  tabGesture = {
    mode: 'pending', id: event.pointerId, x: event.clientX, y: event.clientY,
    button, kind: button.dataset.kind, canReorder: $('account-tabs').querySelectorAll(':scope > button').length > 1,
  };
});
$('account-tabs').addEventListener('pointermove', event => {
  const gesture = tabGesture;
  if (!gesture || event.pointerId !== gesture.id) return;
  const dx = event.clientX - gesture.x;
  const dy = event.clientY - gesture.y;
  if (gesture.mode === 'pending') {
    if (!gesture.canReorder || Math.abs(dx) < TAB_DRAG_SLOP || Math.abs(dx) < Math.abs(dy)) return;
    beginTabReorder(gesture, event);
  }
  if (gesture.mode === 'reorder') moveTabReorder(gesture, event);
});
function finishTabGesture(event, commit) {
  const gesture = tabGesture;
  if (!gesture || event.pointerId !== gesture.id) return;
  tabGesture = null;
  if (gesture.mode === 'reorder') { tabDragged = true; finishTabReorder(gesture, commit); }
}
let tabBarDrag = null;
$('account-tabs-bar').addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  const bar = event.currentTarget;
  const tabs = $('account-tabs');
  const thumb = bar.firstElementChild;
  const max = tabs.scrollWidth - tabs.clientWidth;
  if (max <= 1) return;
  const track = bar.getBoundingClientRect();
  const room = Math.max(1, track.width - thumb.offsetWidth);
  if (event.target !== thumb) {
    const left = Math.min(room, Math.max(0, event.clientX - track.left - thumb.offsetWidth / 2));
    tabs.scrollLeft = left / room * max;
  }
  tabBarDrag = { id: event.pointerId, x: event.clientX, scroll: tabs.scrollLeft, room, max };
  bar.classList.add('dragging');
  try { bar.setPointerCapture(event.pointerId); } catch { /* 合成事件没有真实指针 */ }
  event.preventDefault();
});
$('account-tabs-bar').addEventListener('pointermove', event => {
  if (!tabBarDrag || event.pointerId !== tabBarDrag.id) return;
  const tabs = $('account-tabs');
  tabs.scrollLeft = Math.min(tabBarDrag.max, Math.max(0, tabBarDrag.scroll + (event.clientX - tabBarDrag.x) / tabBarDrag.room * tabBarDrag.max));
});
function endTabBarDrag(event) {
  if (!tabBarDrag || event.pointerId !== tabBarDrag.id) return;
  tabBarDrag = null;
  $('account-tabs-bar').classList.remove('dragging');
}
$('account-tabs-bar').addEventListener('pointerup', endTabBarDrag);
$('account-tabs-bar').addEventListener('pointercancel', endTabBarDrag);
$('account-tabs').addEventListener('pointerup', event => finishTabGesture(event, true));
$('account-tabs').addEventListener('pointercancel', event => finishTabGesture(event, false));
// 拖动中指针捕获丢了（切走窗口等）：当作取消，别让这一行停在「排序中」
$('account-tabs').addEventListener('lostpointercapture', event => finishTabGesture(event, false));
// 按下后还没开始拖（没捕获指针）就在别处松手：这一行收不到 pointerup，在窗口上收尾
window.addEventListener('pointerup', event => { if (tabGesture?.mode === 'pending' && event.pointerId === tabGesture.id) tabGesture = null; });
$('account-tabs').addEventListener('scroll', markAccountTabEdges);
// 这一行变宽变窄不一定伴随重画或窗口缩放：编辑布局点「完成」时先重画标签、后关右边的布局面板，
// 量到的是面板还占着位置时的宽度，滚动条就留在了只剩一两个账号的行下面。宽度一变就重算淡出和滚动条。
// 放到下一帧：藏掉滚动条会让页面变矮、整页滚动条跟着消失，这一行又变宽，同一帧里重算会触发 ResizeObserver 的循环警告
if (typeof ResizeObserver === 'function') {
  let tabResizeFrame = 0;
  new ResizeObserver(() => {
    if (tabResizeFrame) return;
    tabResizeFrame = requestAnimationFrame(() => { tabResizeFrame = 0; markAccountTabEdges(); });
  }).observe($('account-tabs'));
}
$('model-search').closest('label').hidden = true;
$('record-sort').addEventListener('change', event => { state.sort = event.target.value; state.tablePage = 0; if (analysis) renderRecords(); });
$('prev-page').addEventListener('click', () => { state.tablePage--; renderRecords(); });
$('next-page').addEventListener('click', () => { state.tablePage++; renderRecords(); });
function jumpDailyPage() {
  const pages = Math.max(1, Math.ceil(filteredRecords.length / 15));
  const raw = Math.floor(Number($('daily-page-input')?.value));
  if (!Number.isFinite(raw)) return;
  const target = Math.min(pages, Math.max(1, raw));
  $('daily-page-input').value = String(target);
  if (target - 1 === state.tablePage) return;
  state.tablePage = target - 1;
  renderRecords();
}
$('daily-page-go')?.addEventListener('click', jumpDailyPage);
$('daily-page-input')?.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); jumpDailyPage(); } });
$('export-csv').addEventListener('click', async () => {
  const button = $('export-csv'); button.disabled = true;
  try { if (await api.exportCsv(D.csv(filteredRecords))) showStatus(`已导出 ${number(filteredRecords.length)} 条明细。`); }
  catch { showStatus('导出失败，请检查保存位置是否可写。', true); }
  finally { button.disabled = !filteredRecords.length; }
});
$('refresh').addEventListener('click', async () => {
  const button = $('refresh'); button.disabled = true; button.classList.add('is-busy'); $('refresh-label').textContent = '正在刷新…'; button.setAttribute('aria-busy', 'true');
  $('app-status').hidden = true;
  try { const snapshot = await api.refresh(); $('app-status').setAttribute('role', 'status'); render(snapshot); }
  catch { showStatus('刷新失败，请重试并检查数据目录是否可写。', true); }
  finally { button.disabled = false; button.classList.remove('is-busy'); $('refresh-label').textContent = '刷新数据'; button.removeAttribute('aria-busy'); }
});

function openModal(id) {
  if (layoutEdit) setLayoutEdit(false);
  if ($(id).hidden) lastFocus = document.activeElement;
  $(id).hidden = false; document.body.classList.add('modal-open');
  document.querySelector('.workspace').inert = document.querySelector('.sidebar').inert = true;
  $(id + '-close').focus();
}
function closeModal(id) {
  closeOptionMenu();
  $(id).hidden = true; document.body.classList.remove('modal-open');
  document.querySelector('.workspace').inert = document.querySelector('.sidebar').inert = false;
  lastFocus?.focus();
}
$('settings-close').addEventListener('click', () => closeModal('settings'));
$('settings').addEventListener('click', event => { if (event.target === $('settings')) closeModal('settings'); });
$('settings-tabs').addEventListener('click', event => { const button = event.target.closest('[data-settings-tab]'); if (button) showSettingsTab(button.dataset.settingsTab); });
$('settings-open').addEventListener('click', () => openSettings());
// 统计口径并进了设置的「数据」页。
$('methodology-open').addEventListener('click', () => openSettings('data'));
// 官方 OAuth 登录由 CLI 打开浏览器完成；界面只拿到成功后的账号列表，不接触 token。
/** 删除 / 完全删除都要点两下：第一下按钮变成确认，不弹系统对话框。 */
let removeArmed = null;
function armRemove(button) {
  clearTimeout(removeArmed?.timer);
  if (removeArmed?.button && removeArmed.button !== button) disarmRemove();
  const permanent = button.dataset.accountAction === 'purge';
  const hide = button.dataset.inCli === '1';
  button.classList.add('armed');
  button.replaceChildren(icon('trash'), permanent ? '确认完全删除' : hide ? '确认隐藏' : '确认删除');
  removeArmed = { button, timer: setTimeout(disarmRemove, 4000) };
  $('prefs-status').textContent = permanent
    ? '将删除 TokenPulse 账号、保存的凭据和该账号额度历史；不会修改 CLI 文件。再点一次确认。'
    : hide
      ? 'CLI 还登录着这个账号，普通删除只会隐藏；需要彻底移除 TokenPulse 记录请用「完全删除」。再点一次确认。'
      : '删除后不再查询这个账号，TokenPulse 保存的凭据会删掉，但额度历史保留。再点一次确认。';
}
function disarmRemove() {
  if (!removeArmed) return;
  clearTimeout(removeArmed.timer);
  const { button } = removeArmed;
  removeArmed = null;
  if (button.isConnected) { button.classList.remove('armed'); button.replaceChildren(icon('trash')); }
}
const ACCOUNT_DONE = { remove: '已删除账号', purge: '已完全删除 TokenPulse 账号', hide: '已隐藏账号，可以随时恢复', restore: '已恢复账号，正在查询额度' };
$('official-accounts').addEventListener('change', event => {
  const select = event.target.closest('[data-auto-at]');
  if (select) saveAutoSwitch(select.dataset.autoAt, { at: Number(select.value) }, select);
});
// 主进程自动切了号（或没有能切的号）：设置开着就刷新账号列表，再弹一条提示
api.onCliAutoSwitch?.(events => {
  if (!$('settings').hidden) loadOfficialAccounts();
  if ((events || []).some(event => event.result === 'switched')) toast('已自动切换 CLI 登录，详情见设置 → 官方账号', { kind: 'success', key: 'cli-auto-switch', ms: 5600 });
});
$('official-accounts').addEventListener('click', async event => {
  const local = event.target.closest('[data-local-only]');
  if (local) { if (!local.disabled) toggleLocalOnly(local); return; }
  const auto = event.target.closest('[data-auto-switch]');
  if (auto) { if (!auto.disabled) saveAutoSwitch(auto.dataset.autoSwitch, { on: auto.getAttribute('aria-checked') !== 'true' }, auto); return; }
  const button = event.target.closest('[data-account-action]');
  if (!button || button.disabled) return;
  const { accountKind: kind, accountId: id } = button.dataset;
  // 0.3.18：添加账号有两种——在 TokenPulse 里登录（保存凭据、自动续期），或者只用本机 CLI 已经登录的那个（不保存凭据）
  if (button.dataset.accountAction === 'add') {
    disarmRemove();
    openOptionMenu(button, '添加账号', [
      { value: 'add-cli', label: '用本机 CLI 已登录的账号', hint: '不在 TokenPulse 里保存凭据：每次读取 CLI 自己的登录，用来查额度和统计用量' },
      { value: 'login', label: '登录一个新账号', hint: '在浏览器里授权，凭据由 TokenPulse 保存并自动续期；可以添加多个' },
    ], null, value => runAccountAction(value, kind, id, button));
    return;
  }
  return runAccountAction(button.dataset.accountAction, kind, id, button);
});
$('antigravity-accounts')?.addEventListener('change', async event => {
  const select = event.target.closest('[data-agy-share-mode]');
  if (!select) return;
  const id = select.dataset.agyShareMode;
  const prevMode = select.dataset.prevMode || 'auto';
  const mode = select.value;
  const modeNames = { auto: '自动防偏移', family: '家庭组共享', solo: '仅本机独享' };
  select.disabled = true;
  try {
    renderAgyAccounts(await api.antigravityQuota.manage('share-mode', id, mode));
    const fresh = await api.antigravityQuota.state();
    window.AntigravityQuota?.apply?.(fresh);
    settingsDone(`已设为「${modeNames[mode] || mode}」`);
  } catch (error) {
    $('prefs-status').textContent = cleanRemoteError(error, '设置没保存上，请重试');
    select.value = prevMode;
    select.disabled = false;
  }
});
let pendingAgySwitch = null;
function openAgySwitchConfirm(info) {
  const modal = $('agy-switch-modal');
  if (!modal) return;
  pendingAgySwitch = info;
  const running = Boolean(info.running);
  $('agy-switch-name').textContent = info.name || info.email || '';
  $('agy-switch-email').textContent = info.name && info.email && info.name !== info.email ? info.email : '';
  $('agy-switch-desc').textContent = running
    ? '确认后将自动关闭并重启 Antigravity，同步切换桌面端与 agy CLI 的登录账号。'
    : '确认后将同步切换本机 Antigravity（桌面端与 agy CLI）的登录凭据。';
  $('agy-switch-note').textContent = running
    ? '提示：正在进行的对话、终端或子代理会被中断。切换前会自动备份原登录凭据，若失败将自动恢复原样。'
    : '提示：当前未检测到运行中的 Antigravity，切换后下次打开客户端或运行 agy 时自动生效。切换前会自动备份原登录凭据。';
  $('agy-switch-confirm-text').textContent = running ? '确认切换并重启' : '确认切换';
  modal.hidden = false;
  $('agy-switch-confirm').focus();
}
window.openAgySwitchConfirm = openAgySwitchConfirm;
function closeAgySwitchConfirm(restoreFocus = true) {
  const modal = $('agy-switch-modal');
  const trigger = pendingAgySwitch?.button;
  pendingAgySwitch = null;
  if (modal) modal.hidden = true;
  if (restoreFocus && trigger?.isConnected) trigger.focus();
}
$('agy-switch-close')?.addEventListener('click', () => closeAgySwitchConfirm(true));
$('agy-switch-cancel')?.addEventListener('click', () => closeAgySwitchConfirm(true));
$('agy-switch-modal')?.addEventListener('click', event => { if (event.target === $('agy-switch-modal')) closeAgySwitchConfirm(true); });
$('agy-switch-confirm')?.addEventListener('click', () => {
  const info = pendingAgySwitch;
  closeAgySwitchConfirm(false);
  if (info) void runAccountAction('switch-agy', 'antigravity', info.id, info.button);
});
$('antigravity-accounts')?.addEventListener('click', event => {
  const button = event.target.closest('[data-account-action]');
  if (!button || button.disabled) return;
  const { accountKind: kind, accountId: id } = button.dataset;
  if (button.dataset.accountAction === 'add') {
    disarmRemove();
    openOptionMenu(button, '添加 Antigravity 账号', [
      { value: 'add-cli', label: '用本机 Antigravity 已登录的账号', hint: '不在 TokenPulse 里保存凭据：直接登记当前打开的 Antigravity 账号（用于区分历史用量）' },
      { value: 'login', label: '登录一个新账号', hint: '在浏览器里完成 Google 授权，保存凭据用于一键切换本机 Antigravity 登录（可添加多个）' },
    ], null, value => runAccountAction(value, kind, id, button));
    return;
  }
  if (button.dataset.accountAction === 'switch-agy') {
    disarmRemove();
    openAgySwitchConfirm({
      id,
      name: button.dataset.accountName || '',
      email: button.dataset.accountEmail || '',
      running: button.dataset.agyRunning === '1',
      button,
    });
    return;
  }
  return runAccountAction(button.dataset.accountAction, kind, id, button);
});
api.piAccounts?.onChanged?.(status => {
  if (!$('settings').hidden) renderPiAccounts(status);
});
$('pi-accounts')?.addEventListener('click', event => {
  const button = event.target.closest('[data-account-action]');
  if (!button || button.disabled) return;
  return runAccountAction(button.dataset.accountAction, button.dataset.accountKind, button.dataset.accountId, button);
});
async function runAccountAction(action, kind, id, button) {
  if (action === 'rename') { disarmRemove(); startRename(button); return; }
  if ((action === 'remove' || action === 'purge') && removeArmed?.button !== button) { armRemove(button); return; }
  const hiding = action === 'remove' && button.dataset.inCli === '1';
  disarmRemove();
  const isPi = kind === 'pi' || String(id || '').startsWith('pi:');
  const isAgy = kind === 'antigravity' || String(id || '').startsWith('antigravity:');
  const inSettings = !$('settings').hidden;
  const buttons = [
    ...$('official-accounts').querySelectorAll('button'),
    ...($('antigravity-accounts')?.querySelectorAll('button') || []),
    ...($('pi-accounts')?.querySelectorAll('button') || []),
    ...(button && !inSettings ? [button] : []),
  ];
  const disabledBefore = new Set(buttons.filter(item => item.disabled));
  buttons.forEach(item => { item.disabled = true; });
  const pendingMsg = action === 'pi-sync'
    ? '正在同步 pi 账号…'
    : action === 'switch-cli'
    ? '正在切换 CLI 的登录…'
    : action === 'switch-agy'
      ? ((button?.dataset?.agyRunning === '1' || window.AntigravityQuota?.state?.()?.running) ? '正在切换 Antigravity 登录并重启客户端…' : '正在切换 Antigravity 登录…')
      : action === 'login' || action === 'reauthorize'
        ? '已在浏览器打开授权页面，完成后会自动返回…'
        : action === 'add-cli'
          ? (isAgy ? '正在读取本机 Antigravity 的登录…' : '正在读取 CLI 的登录…')
          : '正在保存…';
  $('prefs-status').textContent = pendingMsg;
  if (!inSettings && action === 'switch-agy') showStatus(pendingMsg);
  try {
    if (isPi) {
      if (action === 'pi-sync') {
        renderPiAccounts(await api.piAccounts.sync());
        settingsDone('已同步 pi 账号');
      } else if (action === 'pi-reset' || action === 'remove') {
        renderPiAccounts(await api.piAccounts.manage('remove', id));
        settingsDone(action === 'pi-reset' ? '已重置缓存并重新同步 pi 账号' : '已删除 pi 历史账号记录');
      }
    } else if (isAgy) {
      if (action === 'switch-agy') {
        const result = await api.antigravityQuota.switchLocal(id);
        renderAgyAccounts(result.status);
        if (inSettings) settingsDone(result.message);
        else { showStatus(result.message); toast(result.message, { kind: 'ok' }); }
        api.antigravityQuota.state().then(s => window.AntigravityQuota?.apply?.(s)).catch(() => {});
        api.refresh().then(render).catch(() => {});
      } else if (action === 'add-cli') {
        const result = await api.antigravityQuota.addLocal();
        renderAgyAccounts(result.status);
        settingsDone(result.added ? '已添加本机 Antigravity 登录的账号（不保存凭据），正在刷新额度' : '本机 Antigravity 登录的账号已经在列表里了');
        api.antigravityQuota.refresh().then(s => window.AntigravityQuota?.apply?.(s)).catch(() => {});
      } else if (action === 'login' || action === 'reauthorize') {
        const result = await api.antigravityQuota.login(action === 'reauthorize' ? id : undefined);
        if (!result?.ok) throw new Error(result?.error || 'Google OAuth 登录失败');
        let latestStatus = result.status;
        try {
          const fresh = await api.antigravityQuota.state();
          window.AntigravityQuota?.apply?.(fresh);
          latestStatus = await api.antigravityQuota.accounts();
        } catch { /* 登录已经成功 */ }
        renderAgyAccounts(latestStatus);
        settingsDone(action === 'reauthorize' ? '重新授权成功，Antigravity 凭据已更新' : '登录成功，已添加 Antigravity 账号（可用于一键切换）');
      } else {
        renderAgyAccounts(await api.antigravityQuota.manage(action, id));
        const fresh = await api.antigravityQuota.state();
        window.AntigravityQuota?.apply?.(fresh);
        settingsDone(ACCOUNT_DONE[hiding ? 'hide' : action]);
      }
    } else if (action === 'switch-cli') {
      const result = await api.switchCliAccount(id);
      renderOfficialAccounts(result.statuses);
      settingsDone(result.message);
      api.refresh().then(render).catch(() => {});
    } else if (action === 'add-cli') {
      const result = await api.addCliAccount(kind);
      renderOfficialAccounts(result.statuses);
      settingsDone(result.added ? '已添加 CLI 登录的账号（不保存凭据），正在刷新额度' : 'CLI 登录的账号已经在列表里了');
      // 不用等额度查完才告诉用户加好了：查完再把界面换上
      api.refresh().then(render).catch(() => {});
    } else if (action === 'login' || action === 'reauthorize') {
      const result = await api.loginOfficialAccount(kind, action === 'reauthorize' ? id : undefined);
      if (!result?.ok) throw new Error(result?.error || 'OAuth 登录失败');
      // 主进程已经在后台刷新额度；这里等它的结果，好让提示和界面同步，刷新失败不影响登录成功。
      try { render(await api.refresh()); } catch { /* 登录已经成功，额度稍后再刷 */ }
      renderOfficialAccounts(result.statuses);
      settingsDone(action === 'reauthorize' ? '重新授权成功，账号凭据已更新并刷新额度' : '登录成功，已添加账号并刷新额度');
    } else {
      // 删除、完全删除、恢复：主进程会重新汇总并把新快照推过来，这里不用再等一轮额度查询
      renderOfficialAccounts(await api.manageOfficialAccount(action, id));
      settingsDone(ACCOUNT_DONE[hiding ? 'hide' : action]);
    }
  } catch (error) {
    const errText = cleanRemoteError(error, '账号操作失败，请重试');
    $('prefs-status').textContent = errText;
    if (!inSettings && action === 'switch-agy') { showStatus(errText, true); toast(errText, { kind: 'error' }); }
  } finally {
    // 列表重画过的话这些按钮已经不在了；没重画（出错）就恢复原来的可用状态
    for (const item of buttons) if (item.isConnected) item.disabled = disabledBefore.has(item);
  }
}
$('open-data').addEventListener('click', async () => { try { const error = await api.openDataDir(); if (error) $('prefs-status').textContent = '无法打开数据目录：' + error; } catch { $('prefs-status').textContent = '无法打开数据目录'; } });
$('open-log').addEventListener('click', async () => { try { if (!await api.openLog()) $('prefs-status').textContent = '还没有日志：TokenPulse 运行一会儿后才会有'; } catch { $('prefs-status').textContent = '无法打开日志'; } });
$('data-trim-cache')?.addEventListener('click', async () => {
  const btn = $('data-trim-cache');
  if (!btn) return;
  btn.disabled = true;
  try {
    window.PulseSessions?.hide?.();
    filteredRecords = [];
    await api.trimMemory?.();
    if (window.gc) window.gc();
    settingsDone('渲染缓存已清理，内存已释放');
  } catch {
    settingsDone('缓存已清理');
  } finally {
    btn.disabled = false;
  }
});
document.addEventListener('keydown', event => {
  if ($('update-modal')?.open) return;
  if (event.key === 'Escape' && layoutEdit && !menuOwner && $('settings').hidden && $('range-popover').hidden) {
    event.preventDefault();
    setLayoutEdit(false);
    return;
  }
  if ($('agy-switch-modal') && !$('agy-switch-modal').hidden) {
    if (event.key === 'Escape') { event.preventDefault(); closeAgySwitchConfirm(true); }
    if (event.key === 'Tab') {
      const controls = [...$('agy-switch-modal').querySelectorAll('button:not(:disabled)')].filter(item => item.offsetParent);
      if (controls.length) {
        if (!$('agy-switch-modal').contains(document.activeElement)) { event.preventDefault(); (event.shiftKey ? controls.at(-1) : controls[0]).focus(); }
        else if (event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls.at(-1).focus(); }
        else if (!event.shiftKey && document.activeElement === controls.at(-1)) { event.preventDefault(); controls[0].focus(); }
      }
    }
    return;
  }
  const modal = ['settings'].find(id => !$(id).hidden); if (!modal || menuOwner) return;
  if (event.key === 'Escape') { event.preventDefault(); closeModal(modal); }
  if (event.key === 'Tab') {
    const controls = [...$(modal).querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex]:not([tabindex="-1"])')].filter(item => item.offsetParent);
    if (!controls.length) return;
    if (!$(modal).contains(document.activeElement)) { event.preventDefault(); (event.shiftKey ? controls.at(-1) : controls[0]).focus(); }
    else if (event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls.at(-1).focus(); }
    else if (!event.shiftKey && document.activeElement === controls.at(-1)) { event.preventDefault(); controls[0].focus(); }
  }
});
watchChartHost($('daily-chart'), () => syncDailyChartWidth(false));
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    requestAnimationFrame(() => syncDailyChartWidth(false));
    maybeShowPendingUpdateModal();
  }
});
window.addEventListener('resize', () => { moveIndicator(); syncSegs(); layoutAccountTabBar(); closeOptionMenu(); syncDailyChartWidth(false); });
/*
 * 启动页（0.3.38）：第一份能看的数据到之前，窗口里只有图标和「正在扫描中…」，不露出一片空白的界面。
 * 能看 = 扫过一轮（scannedAt）或者已经有统计；第一次用、或者账本重建时，要等这一轮扫描完。
 * 读取 / 扫描出错也收起来，让报错和「刷新数据」露出来。
 */
let booting = true, bootHeld = null;
function finishBoot() {
  if (!booting) return;
  booting = false;
  const boot = $('boot');
  if (!boot) return;
  boot.setAttribute('aria-busy', 'false');
  boot.classList.add('done');
  setTimeout(() => boot.remove(), 400);
}
function receive(snapshot) {
  if (booting && !snapshot?.scannedAt && !snapshot?.usage?.length) { bootHeld = snapshot; return; }
  finishBoot();
  render(snapshot);
  window.PulseShare?.check(snapshot);
}
function bootFailed() {
  if (!booting) return;
  finishBoot();
  if (!current && bootHeld) render(bootHeld);
}
api.onSnapshot(receive);
/*
 * 额度查询被出口 IP 白名单拦下来的那几家（egress-monitor.ts 的 gateQuota）。出口监控每 5 秒推一次状态，
 * 只有拦截情况真的变了才重画，免得首页每 5 秒闪一下。
 */
let quotaBlocks = {};
function syncQuotaBlocks(egress) {
  const next = egress?.quotaBlocks || {};
  if (JSON.stringify(next) === JSON.stringify(quotaBlocks)) return;
  quotaBlocks = next;
  if (current && (state.page === 'overview' || state.page === 'quota')) render(current);
}
api.onEgressState?.(syncQuotaBlocks);
api.egressState?.().then(syncQuotaBlocks).catch(() => {});
api.onOpenPage?.(target => {
  // 0.3.55：自动切换 CLI 登录的通知点开是设置里的官方账号
  if (target?.page === 'settings') { openSettings(target.tab || 'general'); return; }
  if (target?.page === 'share') { window.PulseShare?.open(target.tab || 'month', target.pick || ''); return; }
  if (target?.page === 'sessions' && target?.pick) { window.PulseSessions?.open(target.pick); return; }
  if (target?.status) { state.reqStatus = target.status; $('request-status').value = target.status; state.reqPage = 0; }
  navigate(target?.page || 'overview', { force: true });
});
api.onError(message => { bootFailed(); showStatus(message, true); });
api.onRefreshOk?.(message => { toast(message, { kind: 'success', key: 'refresh-quota', ms: 5600 }); });
api.onRefreshWarn?.(message => { toast(message, { kind: 'warning', key: 'refresh-quota', ms: 5600 }); });
api.onWindowAway?.(away => {
  if (away) {
    window.PulseSessions?.hide?.();
    filteredRecords = [];
    if (window.gc) window.gc();
  } else {
    if (state.page === 'sessions') window.PulseSessions?.show?.();
    requestAnimationFrame(() => syncDailyChartWidth(false));
    maybeShowPendingUpdateModal();
  }
});
api.snapshot().then(receive).catch(() => { bootFailed(); showStatus('本地数据读取失败，请点击刷新重试。', true); });
loadUpdateState();
hydrateInlineTips(document);

function updateRelativeTimes() {
  const now = Date.now();
  if ($('today-label')) {
    $('today-label').textContent = new Date().toLocaleDateString(dateLocale(), { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
  }
  if (current?.scannedAt && $('stamp')) {
    $('stamp').textContent = `${date(current.scannedAt)} 已更新`;
  }
  for (const node of document.querySelectorAll('.time-ago, [data-time-ago]')) {
    const at = Number(node.dataset.timeAgo || node.dataset.at);
    if (at) node.textContent = duration(now - at);
  }
  for (const node of document.querySelectorAll('[data-reset-at]')) {
    const resetAt = Number(node.dataset.resetAt);
    if (!resetAt) continue;
    const isFull = node.dataset.resetFormat === 'full';
    if (resetAt <= now) {
      node.textContent = node.dataset.endedText || '旧窗口已结束，正在等待新数据';
    } else {
      node.textContent = isFull
        ? `${duration(resetAt - now)}后重置 · ${date(resetAt)}`
        : `${duration(resetAt - now)}后重置`;
    }
  }
  for (const node of document.querySelectorAll('[data-eta-at]')) {
    const etaAt = Number(node.dataset.etaAt);
    if (!etaAt) continue;
    if (etaAt > now) {
      node.textContent = `约 ${duration(etaAt - now)} 后达到上限`;
    }
  }
}
setInterval(() => { if (current && !document.hidden) updateRelativeTimes(); }, 30000);
