/*
 * Google Antigravity 的额度与深度分析（主进程见 src/main/antigravity-quota.ts）。
 *
 * 和 ChatGPT / Claude / Grok 一样，在总览「官方额度」里占一张卡片、在额度详情顶上占一个标签。
 * Antigravity 的额度按型号分组（例如 Gemini 一组、Claude 与 GPT-OSS 一组），每组同时有「5 小时窗口」和「周额度窗口」两道配额：
 * - GetUserStatus 提供套餐等级、积分（Prompt / Flow）与 5 小时窗口剩余比例；
 * - RetrieveUserQuotaSummary 提供分组的 5 小时与周额度双窗口剩余比例与重置时间；
 * - 本机对话数据库（~/.gemini/antigravity/conversations/*.db）提供每次生成的 Token 明细、内部返回型号、首字延迟与流式出字速度。
 * 用到 app.js 的公共函数（el / svg / icon / ring / track / avatar / duration / date / percent / tokens / amount / money / number / markLayout / navigate / state / chart / speedPanel / stagger / keepScroll / entering / syncSeg），所以在它后面加载。
 */
(function () {
  const api = window.tokenpulse?.antigravityQuota;
  if (!api) return;
  const KEY = 'antigravity';
  const COLORS = ['var(--antigravity)', 'var(--claude)', '#8b5cf6', '#0ea5a4'];
  /** 超过这么久没查到就当作过期（和官方账号一样 15 分钟）。 */
  const STALE_MS = 15 * 60000;
  const EFFORT_LABEL = { minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' };
  const CONFIDENCE_TEXT = { medium: '样本较充分', low: '初步参考', current: '按当前窗口估算', insufficient: '样本不足' };
  const SHARE_MODES = [
    ['auto', '自动防偏移', '自动剥离本机空闲时段与同期多人共用的外部涨幅，防止家庭组共享把整窗容量算小'],
    ['family', '家庭组共享', '明确标记为 Google One 家庭组共享额度池，始终启用家庭组并发防偏移校准'],
    ['solo', '仅本机独享', '这个账号的额度变化全部按这台电脑的使用直接折算整窗容量，不做外部扣除'],
  ];
  const RESET_NOTE = {
    moved: '窗口已提前重置，重置日期已顺延',
    kept: '窗口已提前重置，重置日期不变',
  };
  let quota = null;
  let lastSyncedScanAt = 0;
  let activeId = KEY;
  let studyWindow = 'five';
  let capWindow = 'five';
  let capMetric = 'tokens';
  let detailResizeObs = null;
  let cleanupQuickSwitch = null;
  const tierExpanded = new Map();
  const studyExpanded = new Map();
  const EFFORT_ORDER = { minimal: 0, low: 1, medium: 2, high: 3, xhigh: 4, max: 5 };

  const demo = () => Boolean(window.tokenpulse?.isDemo?.());
  const visible = () => Boolean(quota?.installed) && !demo();
  const accountsList = () => Array.isArray(quota?.accounts) ? quota.accounts : [];
  const switchAccountsList = () => Array.isArray(quota?.switchAccounts) ? quota.switchAccounts : [];
  const resolveAccount = () => accountsList()[0] || null;
  const curAcc = () => resolveAccount();
  const last = (acc = curAcc()) => acc ? acc.last : quota?.last;
  const insight = (acc = curAcc()) => acc ? (acc.insight || null) : (quota?.insight || null);
  const historyOf = (acc = curAcc()) => acc ? (acc.history || []) : (quota?.history || []);
  const groups = (acc = curAcc()) => last(acc)?.groups || [];
  const isBusy = (acc = curAcc()) => Boolean(acc ? acc.loading : quota?.loading);
  const stale = (acc = curAcc()) => !last(acc)?.ok || Date.now() - (last(acc)?.at || 0) > STALE_MS;
  /** 页面启用了 CSP style-src 'self'，行内颜色与尺寸统一经 CSSOM 设置，不走 setAttribute('style')。 */
  const paint = (node, props) => {
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === '') continue;
      if (k.startsWith('--') || k.includes('-')) node.style.setProperty(k, String(v));
      else node.style[k] = String(v);
    }
    return node;
  };
  /** 识别同一官方额度池：组内模型上下线（如新增 Carbon/Hydrogen/Orchestrator 或移除 GPT-OSS）时保持 7 天走势与预测连续。 */
  function poolIdOf(modelsOrKey, title) {
    const text = Array.isArray(modelsOrKey) ? modelsOrKey.join('|') : String(modelsOrKey || '');
    const hasGemini = /gemini|orchestrator/i.test(text) || /gemini/i.test(title || '');
    const has3p = /claude|gpt|openai|anthropic/i.test(text) || /claude|gpt|3p/i.test(title || '');
    if (hasGemini && !has3p) return 'pool:gemini';
    if (has3p && !hasGemini) return 'pool:3p';
    return Array.isArray(modelsOrKey) ? [...modelsOrKey].sort().join('|') : text;
  }
  function pickPoolItem(sampleGroups, group) {
    if (!Array.isArray(sampleGroups) || !sampleGroups.length || !group) return null;
    const exact = sampleGroups.find(item => item.key === group.key);
    if (exact) return exact;
    const pool = poolIdOf(group.models || group.key, group.title);
    const matches = sampleGroups.filter(item => poolIdOf(item.key) === pool);
    if (!matches.length) return null;
    if (matches.length === 1) return matches[0];
    return [...matches].sort((a, b) => Number(b.weekUsed != null) - Number(a.weekUsed != null) || b.key.length - a.key.length)[0];
  }
  /** 额度池短名：优先用官方额度池简称（Gemini / Claude / GPT），完整型号列表留在悬停提示与下方档位明细里。 */
  function groupTitleOf(group) {
    if (!group) return '';
    const pool = poolIdOf(group.models || group.key, group.title);
    if (pool === 'pool:gemini') return 'Gemini';
    if (pool === 'pool:3p') {
      const models = Array.isArray(group.models) ? group.models : [];
      const hasClaude = models.some(m => /claude/i.test(m)) || /claude/i.test(group.title || '');
      const hasGpt = models.some(m => /gpt/i.test(m)) || /gpt/i.test(group.title || '');
      if (hasClaude && hasGpt) return 'Claude / GPT';
      if (hasClaude) return 'Claude';
      if (hasGpt) return 'GPT';
      return 'Claude / GPT';
    }
    const rawTitle = String(group.title || '').trim();
    if (rawTitle) return rawTitle;
    const models = Array.isArray(group.models) ? group.models : [];
    return models.length > 2 ? `${models.slice(0, 2).join(' · ')} +${models.length - 2}` : models.join(' · ');
  }
  const groupName = group => {
    const label = groupTitleOf(group);
    const full = Array.isArray(group?.models) && group.models.length ? group.models.join(' · ') : label;
    return el('span', { class: 'agy-group-name', translate: 'no', text: label, title: full !== label ? `${label}：${full}` : label });
  };
  /** 重置时间已经过了、还没查到新的：不显示旧的百分比。 */
  const ended = item => Boolean(item?.resetAt && Date.parse(item.resetAt) <= Date.now());
  const resetText = item => !item ? '没有重置时间' : ended(item) ? '已经重置，等待下一次查询' : item.resetAt ? `${duration(Date.parse(item.resetAt) - Date.now())}后重置 · ${date(Date.parse(item.resetAt))}` : '没有重置时间';
  const effectiveUsed = group => {
    const fiveUsed = ended(group) ? 0 : (group.used || 0);
    const weekUsed = group.week && !ended(group.week) ? (group.week.used || 0) : 0;
    return Math.max(fiveUsed, weekUsed);
  };
  const levelOf = group => {
    const u = effectiveUsed(group);
    if (ended(group) && (!group.week || ended(group.week))) return '';
    return u >= 100 ? 'critical' : u >= 90 ? 'critical' : u >= 75 ? 'warning' : 'good';
  };
  const planText = (acc = curAcc()) => {
    const t = String(last(acc)?.tier || '').trim();
    const p = String(last(acc)?.plan || '').trim();
    if (!t) return p;
    if (!p) return t;
    const tl = t.toLowerCase();
    const pl = p.toLowerCase();
    if (tl === pl || tl.endsWith(' ' + pl)) return t;
    return `${t} · ${p}`;
  };
  const displayNameOf = acc => {
    const raw = acc?.displayName || '';
    return raw === '未命名账号' && window.PulseI18n?.lang() === 'en' ? window.PulseI18n.t(raw) : raw;
  };
  const updatedText = (acc = curAcc()) => {
    const at = last(acc)?.at;
    if (isBusy(acc)) return '正在查询…';
    if (!at) return '还没查询过';
    return `${date(at)} ${last(acc)?.ok ? '更新' : '查询失败'}`;
  };
  /** 关着、查询失败、过期：说清楚现在看到的是什么（额度仅读取本机运行中的 Antigravity）。 */
  function notes(acc = curAcc()) {
    const out = [];
    if (!quota?.running) out.push(last(acc)?.at ? 'Antigravity 现在没有开着，下面是最后一次查到的额度。打开 Antigravity 后会自动更新。' : '打开 Antigravity 后才能查到额度：额度仅读取本机运行中的 Antigravity。');
    else if (last(acc) && !last(acc).ok) out.push([last(acc).error || '查询失败', '下面是之前查到的额度。']);
    else if (last(acc)?.ok && stale(acc)) out.push('超过 15 分钟没有查到新的额度，数字可能已经变了。');
    if (acc?.shareMode === 'solo') {
      const soloOff = (insight(acc)?.groups || []).reduce(
        (max, g) => Math.max(max, g.five?.shared?.soloObservedOffPoints || 0, g.week?.shared?.soloObservedOffPoints || 0),
        0,
      );
      if (soloOff >= 15) {
        out.push(`检测到近 30 天有约 +${soloOff.toFixed(1)}% 额度在本机无请求时段上涨；当前为「仅本机独享」不会扣除外部涨幅，如有他端或家庭组共用建议切换为「自动防偏移」。`);
      }
    }
    return out;
  }
  const refresh = async targetId => {
    const id = typeof targetId === 'string' && targetId.startsWith('antigravity:') ? targetId : undefined;
    try { apply(await api.refresh(id)); } catch (error) { toast(error?.message || '查询失败', { kind: 'error' }); }
  };
  const refreshButton = (cls = 'btn', targetId = undefined) => {
    const busy = Boolean(quota?.loading);
    const b = el('button', { type: 'button', class: cls + (busy ? ' is-busy' : ''), 'data-action': 'agy-refresh', disabled: busy ? '' : null }, [icon('refresh'), el('span', { text: '刷新' })]);
    b.addEventListener('click', () => refresh(targetId));
    return b;
  };

  /* ---------------- 按窗口采样估速度 ---------------- */

  /** 这一组在当前窗口（同一个重置时间）里的采样：算每小时用掉几个百分点，预测重置时用到多少。 */
  function forecast(group, windowKind = 'five') {
    const target = windowKind === 'week' ? (group?.week || groupInsightOf(group)?.week) : group;
    if (!target?.resetAt || ended(target)) return null;
    const wIns = groupInsightOf(group)?.[windowKind];
    if (wIns && wIns.ratePerHour != null) {
      return {
        ratePerH: wIns.ratePerHour,
        projected: wIns.projected != null ? wIns.projected : target.used,
        etaAt: wIns.etaAt || null,
      };
    }
    const reset = Date.parse(target.resetAt);
    const points = historyOf().flatMap(sample => {
      const item = pickPoolItem(sample.groups, group);
      if (!item) return [];
      const r = windowKind === 'week' ? item.weekResetAt : item.resetAt;
      const u = windowKind === 'week' ? item.weekUsed : item.used;
      return u != null && r && Math.abs(Date.parse(r) - reset) < 15 * 60000 ? [{ at: sample.at, used: u }] : [];
    });
    if (points.length < 2) return null;
    const first = points[0], end = points[points.length - 1];
    const hours = (end.at - first.at) / 3600000;
    if (hours < 1 / 6) return null;
    const ratePerH = Math.max(0, (end.used - first.used) / hours);
    const left = (reset - Date.now()) / 3600000;
    const projected = Math.min(200, target.used + ratePerH * Math.max(0, left));
    const etaAt = ratePerH > 0 ? Date.now() + (100 - target.used) / ratePerH * 3600000 : null;
    return { ratePerH, projected, etaAt: etaAt && etaAt < reset ? etaAt : null };
  }
  function forecastText(group, windowKind = 'five') {
    const target = windowKind === 'week' ? (group?.week || groupInsightOf(group)?.week) : group;
    if (!target) return '暂未获取到这一窗口的数据';
    if (ended(target)) return '已经重置，等待下一次查询';
    if (target.used >= 100) return '这一组已经用完，等待重置';
    const f = forecast(group, windowKind);
    if (!f) return '采样还不够，暂不估计';
    if (f.etaAt) return f.etaAt <= Date.now() ? '按最近的速度，可能已接近用完，刷新确认' : `按最近的速度，约 ${duration(f.etaAt - Date.now())}后用完`;
    if (f.ratePerH === 0) return '这个窗口里还没有新增用量';
    return `按最近的速度，重置时大约用到 ${percent(Math.min(100, f.projected))}`;
  }
  function agyProjSpec(group, windowKind = 'five', acc = undefined) {
    const target = windowKind === 'week' ? (group?.week || groupInsightOf(group)?.week) : group;
    if (!target || ended(target) || stale(acc) || target.used >= 100) return null;
    const f = forecast(group, windowKind);
    if (!f || f.ratePerH === 0 || f.projected == null || !Number.isFinite(f.projected) || f.projected <= target.used + 0.5) return null;
    const shown = Math.min(200, f.projected);
    const warn = Boolean(f.etaAt) || target.used >= 75;
    const prefix = windowKind === 'week' ? '周已用' : '已用';
    const tip = f.etaAt
      ? `${prefix} ${percent(target.used)} · 重置时预计使用 ${percent(shown)}（预计提前用完）`
      : `${prefix} ${percent(target.used)} · 重置时预计使用 ${percent(shown)}`;
    return { projected: shown, warn, tip };
  }

  /* ---------------- 本机用量（扫描到的 Antigravity 对话） ---------------- */

  function localUsage() {
    const ins = insight()?.localUsage;
    if (ins) {
      const any = Boolean(ins.d30?.requests > 0 || ins.today?.requests > 0 || ins.models?.length > 0);
      return {
        today: ins.today || { tokens: 0, requests: 0, costUsd: 0 },
        week: ins.d7 || { tokens: 0, requests: 0, costUsd: 0 },
        d30: ins.d30 || { tokens: 0, requests: 0, costUsd: 0 },
        hourly: ins.hourly || [],
        models: (ins.models || []).slice(0, 8),
        any,
      };
    }
    if (typeof current === 'undefined' || !current?.usage) return null;
    const today = D.dayKey(current.now), week = D.shift(today, -6), d30Key = D.shift(today, -29);
    const rows = current.usage.filter(row => row.source === 'Antigravity');
    const sum = list => list.reduce((out, row) => ({ tokens: out.tokens + (row.tokens || 0), requests: out.requests + (row.requests || 0), costUsd: out.costUsd + (row.costUsd || 0) }), { tokens: 0, requests: 0, costUsd: 0 });
    const recent = rows.filter(row => row.day >= week);
    const byModel = new Map();
    for (const row of recent) {
      const item = byModel.get(row.model) || { model: row.model, tokens: 0, requests: 0, costUsd: 0 };
      item.tokens += row.tokens || 0; item.requests += row.requests || 0; item.costUsd += row.costUsd || 0;
      byModel.set(row.model, item);
    }
    return {
      today: sum(rows.filter(row => row.day === today)),
      week: sum(recent),
      d30: sum(rows.filter(row => row.day >= d30Key)),
      hourly: ins?.hourly || [],
      models: [...byModel.values()].sort((a, b) => b.tokens - a.tokens).slice(0, 8),
      any: rows.length > 0,
    };
  }

  /** 给请求记录列表估算单次请求占所属分组 5 小时 / 周额度的比例（仅针对当前活跃账号，绝不拿当前号容量去套历史别的账号）。 */
  function quotaShare(row) {
    if (!row || row.source !== 'Antigravity' || !(row.tokens > 0)) return null;
    const rowAccId = row.account?.id || row.accountId;
    const active = curAcc();
    if (rowAccId && active?.id && rowAccId !== active.id) return null;
    const gList = (active?.insight || insight())?.groups || [];
    const model = String(row.model || row.requested || '').toLowerCase();
    const g = gList.find(item => item.items?.some(m => m.model === model || model.startsWith(m.model + '-')) || (/gemini|orchestrator/i.test(model) && item.models.some(m => /gemini|orchestrator/i.test(m))) || (/claude|gpt/i.test(model) && item.models.some(m => /claude|gpt/i.test(m))));
    if (!g) return null;
    const fiveCap = g.five?.capacity?.fullTokens;
    const weekCap = g.week?.capacity?.fullTokens;
    const five = fiveCap > 0 ? { pct: row.tokens / fiveCap * 100, confidence: g.five.capacity.confidence === 'medium' ? 'medium' : 'low' } : null;
    const week = weekCap > 0 ? { pct: row.tokens / weekCap * 100, confidence: g.week.capacity.confidence === 'medium' ? 'medium' : 'low' } : null;
    return five || week ? { five, week } : null;
  }

  /** 给用量明细「按额度占用排序」提供当前活跃账号各分组窗口容量提示。 */
  function quotaWindows() {
    if (!visible()) return [];
    const out = [];
    const pushFrom = (accId, ins) => {
      for (const g of ins?.groups || []) {
        const fiveTokens = g.five?.capacity?.fullTokens;
        const weekTokens = g.week?.capacity?.fullTokens;
        if (!(fiveTokens > 0) && !(weekTokens > 0)) continue;
        const models = [...new Set([...(g.models || []), ...(g.items || []).map(m => m.model).filter(Boolean)])];
        out.push({
          account: accId || 'antigravity',
          models,
          startAt: 0,
          endAt: Number.MAX_SAFE_INTEGER,
          ...(fiveTokens > 0 ? { fiveTokens } : {}),
          ...(weekTokens > 0 ? { weekTokens } : {}),
        });
      }
    };
    const active = curAcc();
    if (active) pushFrom(active.id, active.insight);
    else pushFrom('antigravity', insight());
    return out;
  }

  /* ---------------- 额度详情顶上的标签（单账号当前运行模式） ---------------- */

  function tabs() {
    if (!visible()) return [];
    const acc = curAcc();
    if (!acc) {
      return [{ key: KEY, kind: KEY, who: planText(null), title: planText(null) || 'Google Antigravity' }];
    }
    const dn = displayNameOf(acc);
    const plan = planText(acc);
    const who = [dn, plan].filter(Boolean).join(' · ') || plan;
    return [{
      key: KEY,
      kind: KEY,
      who,
      familyShared: Boolean(acc.familyShared),
      title: [acc.accountHint || dn, plan, acc.familyShared ? '家庭组共享额度' : ''].filter(Boolean).join(' · ') || 'Google Antigravity',
    }];
  }
  function tabButton(tab) {
    return el('button', { type: 'button', 'data-account': tab.key || KEY, 'data-kind': KEY, 'data-antigravity': '', title: tab.title }, [
      el('span', { class: 'brand-glyph' }, [brandSvg('antigravity')]), 'Antigravity',
      tab.who ? el('small', { class: 'tab-who', text: tab.who, translate: 'no' }) : null,
    ]);
  }
  const owns = key => Boolean(visible() && typeof key === 'string' && (key === KEY || key.startsWith('antigravity:')));

  /* ---------------- 额度详情：各板块 ---------------- */

  function groupInsightOf(group) {
    const list = insight()?.groups || [];
    return list.find(item => item.key === group.key)
      || list.find(item => poolIdOf(item.models || item.key, item.title) === poolIdOf(group.models || group.key, group.title))
      || null;
  }

  /** 家庭组 / 其他设备共享额度归因条：直观区分「本机消耗」与「家庭成员/他端消耗」，说明防偏移校准。 */
  function sharedAttributionBox(shared) {
    if (!shared || shared.mode === 'solo' || (!shared.familyShared && !(shared.externalUsedPct >= 0.5))) return null;
    const localW = Math.max(0, Math.min(100, shared.localUsedPct || 0));
    const extW = Math.max(0, Math.min(100 - localW, shared.externalUsedPct || 0));
    const subText = shared.coUsedPoints >= 0.5 && shared.offPoints >= 0.5
      ? `空闲时段外部 +${shared.offPoints.toFixed(1)}% · 同期多人共用 +${shared.coUsedPoints.toFixed(1)}%，均已从整窗容量折算中剔除`
      : shared.coUsedPoints >= 0.5
        ? `检测到同期多人共用约 +${shared.coUsedPoints.toFixed(1)}%，已按独享基准从容量折算中剔除`
        : shared.offPoints >= 0.5
          ? `本机空闲时段外部消耗 +${shared.offPoints.toFixed(1)}%，已从整窗容量折算中剔除`
          : '当前窗口涨幅均与本机请求吻合，未检测到家庭成员额外占用';
    const localSeg = paint(el('i', { class: 'agy-shared-fill local' }), { width: `${localW.toFixed(1)}%` });
    const extSeg = paint(el('i', { class: 'agy-shared-fill external' }), { width: `${extW.toFixed(1)}%` });
    return el('div', { class: 'agy-shared-box' }, [
      el('div', { class: 'agy-shared-head' }, [
        el('div', { class: 'agy-shared-title' }, [
          el('b', { text: shared.familyShared ? '家庭组共享归因' : '多端共享归因' }),
          el('span', { class: 'ms-badge good', text: '已防偏移校准' }),
        ]),
        el('span', { class: 'num agy-shared-nums', text: `本机约 ${percent(shared.localUsedPct)} · 家庭组/他端约 ${percent(shared.externalUsedPct)}` }),
      ]),
      el('div', {
        class: 'agy-shared-track',
        role: 'img',
        'aria-label': `本机约 ${percent(shared.localUsedPct)}，家庭组或其他设备约 ${percent(shared.externalUsedPct)}`,
      }, [localSeg, extSeg]),
      el('p', { class: 'agy-shared-sub', text: subText }),
    ]);
  }

  function groupPanel(group, index) {
    const gInsight = groupInsightOf(group);
    const fiveShared = gInsight?.five?.shared || null;
    const weekShared = gInsight?.week?.shared || null;
    const staleHint = '数据不是最新的，打开 Antigravity 后再判断';
    const panel = paint(el('article', { class: 'panel window-panel agy-group', 'data-group': group.key }, [
      el('div', { class: 'panel-heading' }, [
        el('h2', {}, [el('i', { class: 'agy-dot', 'aria-hidden': 'true' }), groupName(group)]),
        el('span', { class: 'section-tag', text: '共用一份额度' }),
      ]),
    ]), { '--agy-color': COLORS[index % COLORS.length] });
    const done = ended(group);
    panel.append(el('div', { class: 'window-number' }, [
      el('strong', { text: done ? '—' : percent(Math.max(0, 100 - group.used)) }),
      el('span', { text: stale() ? '上次查到的剩余' : '剩余额度' }),
      el('small', { class: 'agy-win-pill', text: '5 小时窗口' }),
    ]));
    const fiveProj = agyProjSpec(group, 'five');
    const bar = done ? el('div', { class: 'track' }) : track(group.used, group.used >= 75, '已用额度', '', fiveProj);
    bar.classList.add('window-track');
    panel.append(bar);
    const fiveSwatchTone = group.used >= 90 ? ' critical' : fiveProj?.warn ? ' warning' : '';
    panel.append(el('div', { class: 'window-meta' }, [
      done ? el('span', { text: '等待查询确认' }) : el('span', { class: 'window-meta-used' }, [
        el('span', { text: `已用 ${percent(group.used)}` }),
        fiveProj ? el('span', { class: 'proj-meta' + (fiveProj.warn ? ' warn' : '') }, [
          el('i', { class: 'proj-swatch' + fiveSwatchTone, 'aria-hidden': 'true' }),
          el('span', { text: `重置时预计使用 ${percent(fiveProj.projected)}` }),
        ]) : null,
      ]),
      el('span', { text: resetText(group) }),
    ]));
    const f = forecast(group, 'five');
    const caution = Boolean(f?.etaAt) || stale() || (!done && group.used >= 75);
    panel.append(el('div', { class: 'prediction-line' + (caution ? ' caution' : '') }, [
      icon(caution ? 'alert' : 'trend'),
      stale() ? staleHint : forecastText(group, 'five'),
    ]));
    if (gInsight?.five?.startedByReset && !done) {
      panel.append(el('p', { class: 'reset-card-note' }, [
        icon('refresh'),
        `${RESET_NOTE[gInsight.five.startedByReset] || RESET_NOTE.moved} · 从 ${date(gInsight.five.startAt)} 起算`,
      ]));
    }
    if (!done) {
      const sharedBox = sharedAttributionBox(fiveShared);
      if (sharedBox) panel.append(sharedBox);
    }

    // 周额度窗口（RetrieveUserQuotaSummary 返回的二级窗口）
    const week = group.week || gInsight?.week || null;
    if (week) {
      const weekDone = ended(week);
      const wf = forecast(group, 'week');
      const weekCaution = Boolean(wf?.etaAt) || (!weekDone && week.used >= 75);
      const weekProj = agyProjSpec(group, 'week');
      const weekBar = weekDone ? el('div', { class: 'track' }) : track(week.used, week.used >= 75, '周已用额度', '', weekProj);
      weekBar.classList.add('window-track', 'agy-week-track');
      const weekSwatchTone = week.used >= 90 ? ' critical' : weekProj?.warn ? ' warning' : '';
      const showWeekShared = !weekDone && weekShared && weekShared.mode !== 'solo' && weekShared.externalUsedPct >= 0.5;
      panel.append(el('div', { class: 'agy-week-box' }, [
        el('div', { class: 'agy-week-head' }, [
          el('div', { class: 'agy-week-title' }, [
            el('b', { text: '周额度窗口' }),
            el('span', { class: 'section-tag', text: '7 天周期' }),
          ]),
          el('div', { class: 'agy-week-remaining' }, [
            el('strong', { class: 'num', text: weekDone ? '—' : percent(Math.max(0, 100 - week.used)) }),
            el('span', { text: '周剩余额度' }),
          ]),
        ]),
        weekBar,
        el('div', { class: 'window-meta agy-week-meta' }, [
          weekDone ? el('span', { text: '等待查询确认' }) : el('span', { class: 'window-meta-used' }, [
            el('span', { text: `周已用 ${percent(week.used)}` }),
            weekProj ? el('span', { class: 'proj-meta' + (weekProj.warn ? ' warn' : '') }, [
              el('i', { class: 'proj-swatch' + weekSwatchTone, 'aria-hidden': 'true' }),
              el('span', { text: `重置时预计使用 ${percent(weekProj.projected)}` }),
            ]) : null,
          ]),
          el('span', { text: resetText(week) }),
        ]),
        showWeekShared
          ? el('div', { class: 'agy-week-shared num', text: `周归因：本机约 ${percent(weekShared.localUsedPct)} · 家庭组/他端约 ${percent(weekShared.externalUsedPct)}（已防偏移校准）` })
          : null,
        el('div', { class: 'prediction-line agy-week-pred' + (weekCaution ? ' caution' : '') }, [
          icon(weekCaution ? 'alert' : 'trend'),
          stale() ? staleHint : forecastText(group, 'week'),
        ]),
        gInsight?.week?.startedByReset && !weekDone
          ? el('p', { class: 'reset-card-note' }, [
              icon('refresh'),
              `${RESET_NOTE[gInsight.week.startedByReset] || RESET_NOTE.moved} · 从 ${date(gInsight.week.startAt)} 起算`,
            ])
          : null,
      ]));
    } else {
      panel.append(el('div', { class: 'agy-week-box is-empty' }, [
        el('div', { class: 'agy-week-head' }, [
          el('div', { class: 'agy-week-title' }, [
            el('b', { text: '周额度窗口' }),
            el('span', { class: 'section-tag', text: '7 天周期' }),
          ]),
          el('span', { class: 'muted', text: '打开 Antigravity 刷新后显示周额度' }),
        ]),
      ]));
    }

    // Token 与费用（当前 5h 窗口、当前周窗口、整窗容量折算）
    const fiveLocal = gInsight?.five?.local;
    const weekLocal = gInsight?.week?.local;
    const fiveCap = gInsight?.five?.capacity;
    const weekCap = gInsight?.week?.capacity;
    panel.append(metricGroup('Token 与费用', 'tokens', [
      metric('5 小时本机已用', fiveLocal ? amount(fiveLocal.tokens) : '0', {
        unit: 'Tokens',
        sub: `${money(fiveLocal?.costUsd || 0)} · ${number(fiveLocal?.requests || 0)} 次请求`,
      }),
      metric('周窗口本机已用', weekLocal ? amount(weekLocal.tokens) : '0', {
        unit: 'Tokens',
        sub: `${money(weekLocal?.costUsd || 0)} · ${number(weekLocal?.requests || 0)} 次请求`,
      }),
      metric('5 小时整窗折算', fiveCap?.fullTokens ? amount(fiveCap.fullTokens) : '—', {
        unit: fiveCap?.fullTokens ? 'Tokens' : '',
        sub: fiveCap?.fullCostUsd != null
          ? `${money(fiveCap.fullCostUsd)} · 约剩 ${tokens(fiveCap.remainingTokens || 0)}${fiveCap.basisModel ? ` · 按 ${fiveCap.basisModel} 折算` : ''}`
          : !done && group.used > 0 && group.used < 2
            ? '已用不到 2%，暂不折算整窗容量'
            : fiveShared && fiveShared.externalUsedPct >= 0.5 && !(fiveLocal?.tokens > 0)
              ? '当前涨幅来自家庭组/他端，等待本机使用后再折算'
              : '需窗口内已用 ≥ 2% 且有本机用量',
        chip: fiveCap?.fullTokens ? { tone: fiveCap.confidence === 'medium' ? 'medium' : 'low', text: CONFIDENCE_TEXT[fiveCap.confidence] || '估算' } : null,
      }),
      metric('周额度整窗折算', weekCap?.fullTokens ? amount(weekCap.fullTokens) : '—', {
        unit: weekCap?.fullTokens ? 'Tokens' : '',
        sub: weekCap?.fullCostUsd != null
          ? `${money(weekCap.fullCostUsd)} · 约剩 ${tokens(weekCap.remainingTokens || 0)}${weekCap.basisModel ? ` · 按 ${weekCap.basisModel} 折算` : ''}`
          : week && !ended(week) && week.used > 0 && week.used < 2
            ? '已用不到 2%，暂不折算整窗容量'
            : weekShared && weekShared.externalUsedPct >= 0.5 && !(weekLocal?.tokens > 0)
              ? '当前涨幅来自家庭组/他端，等待本机使用后再折算'
              : '需窗口内已用 ≥ 2% 且有本机用量',
        chip: weekCap?.fullTokens ? { tone: weekCap.confidence === 'medium' ? 'medium' : 'low', text: CONFIDENCE_TEXT[weekCap.confidence] || '估算' } : null,
      }),
    ], 'two'));

    // 速度与时间
    const dualPaceSub = f && !stale() && fiveShared && fiveShared.mode !== 'solo' && (fiveShared.externalUsedPct >= 0.5 || fiveShared.familyShared) && (fiveShared.localRatePerHour != null || fiveShared.externalRatePerHour != null)
      ? `本机 ${(fiveShared.localRatePerHour || 0).toFixed(2)} · 他端 ${(fiveShared.externalRatePerHour || 0).toFixed(2)} 点/时`
      : '这个窗口里的采样';
    panel.append(metricGroup('速度与时间', 'clock', [
      metric('最近速度', f && !stale() ? f.ratePerH.toFixed(2) : '—', { unit: f && !stale() ? '点 / 时' : '', sub: dualPaceSub }),
      metric('重置时预计使用', f && !stale() ? percent(Math.min(100, f.projected)) : '—', { sub: f ? '按最近的速度' : '采样还不够' }),
      metric('重置时间', group.resetAt ? date(Date.parse(group.resetAt)) : '未知', { sub: group.resetAt && !done ? `${duration(Date.parse(group.resetAt) - Date.now())}后` : '' }),
      metric(week?.resetAt ? '周额度重置时间' : '这一组的型号', week?.resetAt ? date(Date.parse(week.resetAt)) : String(group.models.length), {
        sub: week?.resetAt ? `${!ended(week) ? `${duration(Date.parse(week.resetAt) - Date.now())}后 · ` : ''}共 ${group.models.length} 个型号` : '用哪一个都扣这一份',
      }),
    ], 'two'));

    // 组内各模型档位明细（按型号家族聚合各思考档位，超出时默认折叠以保持卡片紧凑）
    const items = gInsight?.items || [];
    if (items.length) {
      const famMap = new Map();
      for (const item of items) {
        const rawLabel = item.label || item.family || item.model || '';
        const baseName = rawLabel.replace(/\s*\([^)]*\)\s*$/, '').trim() || item.family || item.model;
        const parenMatch = rawLabel.match(/\(([^)]+)\)\s*$/);
        const subTag = item.effort
          ? (EFFORT_LABEL[item.effort] || item.effort)
          : (parenMatch ? parenMatch[1].trim() : '');
        const entry = famMap.get(baseName) || { name: baseName, tiers: [], d7Tokens: 0, d7Requests: 0 };
        entry.tiers.push({
          effort: item.effort || '',
          tag: subTag,
          order: item.effort && item.effort in EFFORT_ORDER ? EFFORT_ORDER[item.effort] : 99,
          d7Tokens: item.d7?.tokens || 0,
          d7Requests: item.d7?.requests || 0,
        });
        entry.d7Tokens += item.d7?.tokens || 0;
        entry.d7Requests += item.d7?.requests || 0;
        famMap.set(baseName, entry);
      }
      const families = [...famMap.values()].map(f => ({
        ...f,
        tiers: f.tiers.sort((a, b) => a.order - b.order),
      }));

      const MAX_COMPACT = 4;
      const expandKey = `${activeId}|${poolIdOf(group.models || group.key, group.title)}`;
      const tierBox = el('div', { class: 'agy-tier-list' });
      const drawTiers = () => {
        const isExpanded = Boolean(tierExpanded.get(expandKey));
        let shown = families;
        if (!isExpanded && families.length > MAX_COMPACT) {
          const picked = new Set();
          for (const f of families) {
            if (f.d7Requests > 0 && picked.size < MAX_COMPACT) picked.add(f);
          }
          for (const f of families) {
            if (picked.size >= MAX_COMPACT) break;
            picked.add(f);
          }
          shown = families.filter(f => picked.has(f));
        }
        const rowsEl = el('div', { class: 'agy-tier-rows' + (isExpanded ? ' is-expanded' : '') }, shown.map(fam => {
          const pills = fam.tiers.filter(t => t.tag).map(t => {
            const used = t.d7Requests > 0;
            const title = used
              ? `${fam.name} (${t.tag})：${tokens(t.d7Tokens)} Tokens · ${number(t.d7Requests)} 次`
              : `${fam.name} (${t.tag})：7 天未调用`;
            return el('span', {
              class: 'agy-tier-pill' + (used ? ' used' : '') + (t.effort === 'medium' ? ' plain' : ''),
              text: t.tag,
              title,
              translate: t.effort ? undefined : 'no',
            });
          });
          return el('div', { class: 'agy-tier-row' + (fam.d7Requests > 0 ? ' has-usage' : '') }, [
            el('div', { class: 'agy-tier-name' }, [
              el('span', { class: 'agy-tier-family', translate: 'no', text: fam.name, title: fam.name }),
              pills.length ? el('span', { class: 'agy-tier-pills' }, pills) : null,
            ]),
            el('span', {
              class: 'num agy-tier-usage' + (fam.d7Requests > 0 ? ' has-usage' : ''),
              text: fam.d7Requests > 0 ? `${tokens(fam.d7Tokens)} · ${number(fam.d7Requests)} 次` : '未调用',
              title: fam.d7Requests > 0 ? `最近 7 天：${tokens(fam.d7Tokens)} Tokens · ${number(fam.d7Requests)} 次` : '最近 7 天未调用',
            }),
          ]);
        }));

        const toggleBtn = families.length > MAX_COMPACT
          ? el('button', {
              type: 'button',
              class: 'agy-tier-toggle',
              'aria-expanded': String(isExpanded),
              text: isExpanded ? '收起档位列表' : `展开全部 ${families.length} 个型号（共 ${items.length} 个档位）`,
            })
          : null;
        if (toggleBtn) {
          toggleBtn.addEventListener('click', () => {
            tierExpanded.set(expandKey, !isExpanded);
            drawTiers();
          });
        }

        tierBox.replaceChildren(...[
          el('div', { class: 'agy-tier-head' }, [
            el('b', { text: '组内模型档位' }),
            el('small', { text: `${families.length} 个型号 · 7 天使用` }),
          ]),
          rowsEl,
          toggleBtn,
        ].filter(Boolean));
      };
      drawTiers();
      panel.append(tierBox);
    }
    return panel;
  }

  /** 额度容量趋势：按额度池分别绘制 5 小时窗口 / 周额度窗口的历史折算容量曲线与校准中位线。 */
  function agyCapacityPanel() {
    const gList = insight()?.groups || [];
    const body = el('div', { class: 'agy-cap-body' });
    const note = el('p', { class: 'sample-caption' });
    const winSeg = el('div', { class: 'seg compact', 'aria-label': '额度窗口' }, [
      el('span', { class: 'seg-thumb', 'aria-hidden': 'true' }),
      ...[['five', '5 小时'], ['week', '周额度']].map(([id, label]) => el('button', { type: 'button', 'data-agy-cap-win': id, class: capWindow === id ? 'on' : null, text: label })),
    ]);
    const metricSeg = el('div', { class: 'seg compact', 'aria-label': '单位' }, [
      el('span', { class: 'seg-thumb', 'aria-hidden': 'true' }),
      ...[['tokens', 'Tokens'], ['costUsd', '费用']].map(([id, label]) => el('button', { type: 'button', 'data-agy-cap-metric': id, class: capMetric === id ? 'on' : null, text: label })),
    ]);
    const hideTip = () => { const t = document.getElementById('tip'); if (t) t.hidden = true; };

    function renderPoolCapChart(chartHost, pts, fullVal, w, color, fmt) {
      const W = Math.max(320, Math.round(chartHost.clientWidth || 430));
      const H = Math.max(150, Math.round(chartHost.clientHeight || 168));
      const left = 52, right = 20, top = 24, bottom = 24;
      const plotW = W - left - right, plotH = H - top - bottom;
      const valOfPt = p => capMetric === 'costUsd' ? (p.fullCostUsd || 0) : (p.fullTokens || 0);
      const rawVals = pts.map(valOfPt).filter(v => v > 0).sort((a, b) => a - b);
      const rawMax = Math.max(fullVal || 0, ...rawVals, 1);
      // 防止个别纯 Flash 窗口（同样 1% 多出十余倍 Token）把其余常规窗口压扁到底线
      const p75 = rawVals.length >= 4 ? rawVals[Math.min(rawVals.length - 1, Math.floor(rawVals.length * 0.75))] : rawMax;
      const yMax = (p75 > 0 && rawMax > p75 * 4.5 ? Math.max(p75 * 3.5, fullVal * 1.6) : rawMax * 1.16) || 1;
      const from = pts[0].startAt, span = Math.max(1, pts[pts.length - 1].startAt - from);
      const x = (p, i) => pts.length === 1
        ? left + plotW / 2
        : span > 60000
          ? left + 12 + ((p.startAt - from) / span) * (plotW - 24)
          : left + 12 + (i / (pts.length - 1)) * (plotW - 24);
      const y = v => top + (1 - Math.min(yMax, Math.max(0, v)) / yMax) * plotH;

      const node = paint(svg('svg', {
        class: 'agy-cap-svg',
        viewBox: `0 0 ${W} ${H}`,
        role: 'img',
        'aria-label': capWindow === 'week' ? '历史周额度容量折线' : '历史 5 小时额度容量折线',
      }), { '--agy-color': color });

      for (const f of [0, 0.5, 1]) {
        const yy = y(yMax * f);
        node.append(svg('line', { class: 'agy-grid', x1: left, x2: W - right, y1: yy, y2: yy }));
        const lbl = svg('text', { class: 'agy-axis', x: left - 7, y: yy + 3.5, 'text-anchor': 'end' });
        lbl.textContent = f ? fmt(yMax * f) : '0';
        node.append(lbl);
      }

      if (fullVal > 0) {
        const my = y(fullVal);
        node.append(svg('line', { class: 'agy-cap-median', x1: left, x2: W - right, y1: my, y2: my }));
      }

      const coords = pts.map((p, i) => [x(p, i), y(valOfPt(p))]);
      if (coords.length >= 2) {
        const dLine = coords.map(([cx, cy], i) => `${i ? 'L' : 'M'}${cx.toFixed(1)},${cy.toFixed(1)}`).join(' ');
        const baseY = y(0).toFixed(1);
        const dArea = `${dLine} L${coords[coords.length - 1][0].toFixed(1)},${baseY} L${coords[0][0].toFixed(1)},${baseY} Z`;
        node.append(paint(svg('path', { class: 'agy-cap-area', d: dArea }), { fill: color }));
        node.append(paint(svg('path', { class: 'agy-cap-line', d: dLine }), { stroke: color }));
      }

      const activeResetMs = w && !w.ended && w.resetAt ? Date.parse(w.resetAt) || 0 : 0;
      const dayLabel = at => span < 36 * 3600000 && pts.length > 1
        ? new Date(at).toLocaleString(dateLocale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
        : new Date(at).toLocaleDateString(dateLocale(), { month: 'numeric', day: 'numeric' });
      pts.forEach((p, i) => {
        const [cx, cy] = coords[i];
        const rawV = valOfPt(p);
        const isCurrent = Boolean(p.current || (i === pts.length - 1 && activeResetMs > 0 && !p.endedByReset && Math.abs((p.resetAt || 0) - activeResetMs) < 15 * 60000));
        const isLow = (p.usedPct || 0) < 5;
        const clamped = rawV > yMax;
        const deltaLine = p.excludedPct >= 0.5
          ? `净计本机额度 +${Number(p.usedPct || 0).toFixed(1)}%（总涨 +${Number(p.rawUsedPct ?? ((p.usedPct || 0) + p.excludedPct)).toFixed(1)}%，已剔除家庭组/他端 +${Number(p.excludedPct).toFixed(1)}%）`
          : `区间额度变化 +${Number(p.usedPct || 0).toFixed(1)}%`;
        const tipLines = [
          `${date(p.startAt)} → ${date(p.endAt || p.resetAt)}${isCurrent ? '（进行中）' : ''}`,
          ...(p.startedByReset ? [RESET_NOTE[p.startedByReset] || RESET_NOTE.moved] : []),
          deltaLine,
          `同期本机 ${tokens(p.tokens || 0)} Tokens · ${money(p.costUsd || 0)}`,
          `折算整窗约 ${tokens(p.fullTokens || 0)} Tokens · ${money(p.fullCostUsd || 0)}`,
        ];
        const tipText = tipLines.join('\n');
        const dot = paint(svg('circle', {
          class: `agy-cap-dot ${isLow ? 'low' : 'solid'}${isCurrent ? ' current' : ''}${clamped ? ' clamped' : ''}`,
          cx: cx.toFixed(1),
          cy: cy.toFixed(1),
          r: isCurrent ? 5.2 : 4,
          tabindex: '0',
          'aria-label': tipText,
        }), { stroke: color, ...(isLow || isCurrent ? {} : { fill: color }) });
        dot.addEventListener('pointermove', ev => { if (typeof tipAt === 'function') tipAt(tipText, ev.clientX, ev.clientY); });
        dot.addEventListener('pointerleave', hideTip);
        dot.addEventListener('focus', () => { if (typeof tipAt === 'function') { const box = dot.getBoundingClientRect(); tipAt(tipText, box.x, box.y); } });
        dot.addEventListener('blur', hideTip);
        node.append(dot);

        if (isCurrent) {
          const tag = svg('text', { class: 'agy-axis agy-cap-current-label', x: cx.toFixed(1), y: Math.max(11, cy - 9).toFixed(1), 'text-anchor': 'middle' });
          tag.textContent = '进行中';
          node.append(tag);
        }
        if (i === 0 || i === pts.length - 1 || (pts.length >= 5 && i === Math.floor(pts.length / 2))) {
          const anchor = pts.length === 1 ? 'middle' : i === 0 ? 'start' : i === pts.length - 1 ? 'end' : 'middle';
          const tick = svg('text', { class: 'agy-axis', x: cx.toFixed(1), y: H - 6, 'text-anchor': anchor });
          tick.textContent = dayLabel(p.startAt);
          node.append(tick);
        }
      });

      chartHost.replaceChildren(node);
    }

    let capChartSlots = [];
    const draw = () => {
      capChartSlots = [];
      const pointsByGroup = gList.map((g, idx) => {
        const w = capWindow === 'week' ? g.week : g.five;
        const cap = w?.capacity;
        const rawHist = g.capacityHistory?.[capWindow] || [];
        const fullVal = capMetric === 'costUsd' ? (cap?.fullCostUsd || 0) : (cap?.fullTokens || 0);
        const pts = rawHist.length
          ? rawHist
          : fullVal > 0 && w
            ? [{ startAt: w.startAt, endAt: w.endAt, resetAt: w.endAt, usedPct: w.used || 0, tokens: w.local?.tokens || 0, costUsd: w.local?.costUsd || 0, fullTokens: cap?.fullTokens || 0, fullCostUsd: cap?.fullCostUsd || 0, current: !w.ended }]
            : [];
        return { g, idx, w, cap, pts, fullVal };
      });
      const anyCap = pointsByGroup.some(item => item.fullVal > 0 || item.pts.length > 0);
      if (!anyCap) {
        body.replaceChildren(empty('还没有足够折算整窗容量的样本：需要窗口内额度已用百分比上涨，并且同期本机有 Antigravity 对话记录。'));
        note.textContent = '整窗容量按「本机窗口内用量 ÷ 官方已用百分比变化」倒推，用来观察每组 100% 额度大约相当于多少 Tokens 或参考 API 费用。';
        return;
      }
      const fmt = capMetric === 'costUsd' ? money : tokens;
      const cards = pointsByGroup.map(({ g, idx, w, cap, pts, fullVal }) => {
        const color = COLORS[idx % COLORS.length];
        const remVal = capMetric === 'costUsd' ? cap?.remainingCostUsd : cap?.remainingTokens;
        const conf = cap?.confidence || 'insufficient';
        const badgeTone = conf === 'medium' ? 'good' : fullVal > 0 ? 'warn' : '';
        const badgeText = CONFIDENCE_TEXT[conf] || '样本不足';
        let chartArea;
        if (pts.length) {
          chartArea = el('div', { class: 'agy-cap-chart' });
          capChartSlots.push({ chartHost: chartArea, pts, fullVal, w, color, fmt });
        } else {
          chartArea = el('div', { class: 'agy-cap-empty' }, [
            el('strong', { text: '等待额度变化以校准容量' }),
            el('span', { text: '需要这一组额度已用百分比上涨，且同期本机有对话记录' }),
          ]);
        }
        const obsPct = cap?.points || Math.round(pts.reduce((s, p) => s + (p.usedPct || 0), 0) * 10) / 10;
        return paint(el('div', { class: 'agy-cap-row agy-cap-card', 'data-group': g.key }, [
          el('div', { class: 'agy-cap-head' }, [
            el('div', { class: 'agy-cap-title-wrap' }, [
              el('span', { class: 'agy-cap-title' }, [el('i', { class: 'agy-dot', 'aria-hidden': 'true' }), groupName(g)]),
              el('span', { class: 'ms-badge' + (badgeTone ? ' ' + badgeTone : ''), text: badgeText }),
            ]),
            el('span', { class: 'num agy-cap-val' }, [
              el('strong', { text: fullVal > 0 ? fmt(fullVal) : '—' }),
              fullVal > 0 ? el('small', { text: capWindow === 'week' ? ' / 整周' : ' / 5 小时' }) : null,
            ]),
          ]),
          chartArea,
          el('div', { class: 'agy-cap-sub' }, [
            el('span', { text: remVal != null && fullVal > 0 ? `当前窗口约剩 ${fmt(remVal)}` : '等待额度变化以校准容量' }),
            el('span', { text: pts.length ? `已累计 ${number(pts.length)} 个周期样本 · 观测 ${obsPct}% 额度变化` : w ? `当前已用 ${percent(w.used)}` : '' }),
          ]),
        ]), { '--agy-color': color });
      });
      body.replaceChildren(el('div', { class: 'agy-cap-list' }, cards));
      for (const slot of capChartSlots) renderPoolCapChart(slot.chartHost, slot.pts, slot.fullVal, slot.w, slot.color, slot.fmt);
      note.textContent = '实心点可信，空心点已用不到 5%、偏差较大；虚线为近期窗口稳健加权估算。按本机用量倒推，只统计这台电脑上的 Antigravity 对话。';
    };

    const panel = el('article', { class: 'panel capacity-panel agy-capacity' }, [
      el('div', { class: 'panel-heading' }, [
        el('div', {}, [
          el('h2', { text: '额度容量趋势' }),
          el('p', { text: '按本机用量与额度消耗比例折算每组 100% 额度大约能用多少 Tokens 与参考费用' }),
        ]),
        el('div', { class: 'capacity-controls' }, [winSeg, metricSeg]),
      ]),
      body,
      note,
    ]);
    panel.drawChart = () => {
      for (const slot of capChartSlots) renderPoolCapChart(slot.chartHost, slot.pts, slot.fullVal, slot.w, slot.color, slot.fmt);
    };
    panel.addEventListener('click', event => {
      const btn = event.target.closest('[data-agy-cap-win], [data-agy-cap-metric]');
      if (!btn) return;
      if (btn.dataset.agyCapWin) capWindow = btn.dataset.agyCapWin;
      else capMetric = btn.dataset.agyCapMetric;
      for (const item of panel.querySelectorAll('[data-agy-cap-win]')) item.classList.toggle('on', item.dataset.agyCapWin === capWindow);
      for (const item of panel.querySelectorAll('[data-agy-cap-metric]')) item.classList.toggle('on', item.dataset.agyCapMetric === capMetric);
      if (typeof syncSeg === 'function') { syncSeg(winSeg); syncSeg(metricSeg); }
      draw();
    });
    draw();
    return panel;
  }

  /** 最近 7 天每组的已用百分比（独立整行卡片，含 5 小时实线与周额度虚线，自动串联模型增减前后的同池采样）。 */
  function historyPanel() {
    const panel = el('article', { class: 'panel agy-history' }, [
      el('div', { class: 'panel-heading' }, [
        el('h2', { text: '最近 7 天的额度' }),
        el('span', { class: 'section-tag', text: '5 小时与周额度已用百分比' }),
      ]),
    ]);
    const list = groups();
    const samples = historyOf();
    if (samples.length < 2) {
      panel.append(empty('采样还不够。Antigravity 开着的时候每次查询都会记一条，过一阵就能看到走势。'));
      return panel;
    }
    const now = Math.max(Date.now(), last()?.at || 0, samples[samples.length - 1]?.at || 0);
    const minFrom = now - 7 * 86400000;
    const GAP_MS = 6 * 3600000;
    const plotSamples = samples.filter(s => Number.isFinite(s?.at) && s.at >= minFrom - 60000 && s.at <= now + 60000).slice().sort((a, b) => a.at - b.at);
    if (last()?.ok && last()?.at >= minFrom && (!plotSamples.length || last().at > plotSamples[plotSamples.length - 1].at + 1000)) {
      plotSamples.push({
        at: last().at,
        groups: list.map(g => ({
          key: g.key,
          used: g.used,
          resetAt: g.resetAt,
          ...(g.week ? { weekUsed: g.week.used, weekResetAt: g.week.resetAt } : {}),
        })),
      });
    }
    if (plotSamples.length < 2) {
      panel.append(empty('采样还不够。Antigravity 开着的时候每次查询都会记一条，过一阵就能看到走势。'));
      return panel;
    }
    const rawSpan = Math.max(3600000, now - plotSamples[0].at);
    const from = rawSpan >= 6.5 * 86400000
      ? minFrom
      : Math.max(minFrom, plotSamples[0].at - Math.min(1800000, rawSpan * 0.04));
    const spanMs = Math.max(3600000, now - from);

    const buildSegmentedPath = pts => {
      const cmds = [];
      const isolated = [];
      let segLen = 0;
      for (let i = 0; i < pts.length; i++) {
        const cur = pts[i], prev = pts[i - 1];
        const startNew = i === 0 || cur.at - prev.at > GAP_MS;
        if (startNew) {
          if (i > 0 && segLen === 1) isolated.push(pts[i - 1]);
          cmds.push(`M${cur.cx.toFixed(1)},${cur.cy.toFixed(1)}`);
          segLen = 1;
        } else {
          cmds.push(`L${cur.cx.toFixed(1)},${cur.cy.toFixed(1)}`);
          segLen += 1;
        }
      }
      if (pts.length > 0 && segLen === 1) isolated.push(pts[pts.length - 1]);
      return { d: cmds.join(' '), isolated };
    };

    const hasWeekLine = list.some(group => {
      let n = 0;
      for (const sample of plotSamples) {
        const item = pickPoolItem(sample.groups, group);
        if (item?.weekUsed != null && Number.isFinite(item.weekUsed) && ++n >= 2) return true;
      }
      return false;
    });

    const chartHost = el('div', { class: 'agy-chart-host' });
    panel.append(chartHost);
    panel.append(el('div', { class: 'agy-legend' }, [
      ...list.map((group, index) => paint(el('span', { class: 'agy-legend-item' }, [
        el('i', { class: 'agy-dot', 'aria-hidden': 'true' }),
        groupName(group),
      ]), { '--agy-color': COLORS[index % COLORS.length] })),
      hasWeekLine ? el('span', { class: 'agy-legend-note', text: '实线：5 小时已用 · 虚线：周额度已用' }) : null,
    ]));

    panel.drawChart = () => {
      const W = Math.max(460, Math.round(chartHost.clientWidth || 860));
      const H = Math.max(180, Math.round(chartHost.clientHeight || 224));
      const pad = { l: 42, r: 16, t: 12, b: 26 };
      const x = at => pad.l + Math.max(0, Math.min(1, (at - from) / spanMs)) * (W - pad.l - pad.r);
      const y = used => pad.t + (1 - Math.min(100, Math.max(0, used)) / 100) * (H - pad.t - pad.b);
      const chartSvg = svg('svg', { class: 'agy-chart', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': '最近 7 天各组额度的已用百分比' });
      for (const v of [0, 25, 50, 75, 100]) {
        const major = v === 0 || v === 50 || v === 100;
        chartSvg.append(svg('line', { class: major ? 'agy-grid' : 'agy-grid faint', x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v) }));
        if (major) {
          const label = svg('text', { class: 'agy-axis', x: pad.l - 7, y: y(v) + 4, 'text-anchor': 'end' });
          label.textContent = v + '%';
          chartSvg.append(label);
        }
      }
      const tickCount = spanMs >= 2 * 86400000 ? Math.min(7, Math.max(3, Math.round(spanMs / 86400000))) : W >= 720 ? 6 : 4;
      for (let d = 0; d <= tickCount; d += 1) {
        const at = from + (d / tickCount) * spanMs;
        const label = svg('text', { class: 'agy-axis', x: x(at), y: H - 6, 'text-anchor': d === 0 ? 'start' : d === tickCount ? 'end' : 'middle' });
        label.textContent = spanMs >= 2 * 86400000
          ? new Date(at).toLocaleDateString(dateLocale(), { month: 'numeric', day: 'numeric' })
          : new Date(at).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit', hour12: false });
        chartSvg.append(label);
      }

      list.forEach((group, index) => {
        const color = COLORS[index % COLORS.length];
        const series = paint(svg('g', { class: 'agy-series' }), { '--agy-color': color });
        const fivePts = [];
        const weekPts = [];
        for (const sample of plotSamples) {
          const item = pickPoolItem(sample.groups, group);
          if (!item) continue;
          if (Number.isFinite(item.used)) fivePts.push({ at: sample.at, used: item.used, cx: x(sample.at), cy: y(item.used) });
          if (item.weekUsed != null && Number.isFinite(item.weekUsed)) weekPts.push({ at: sample.at, used: item.weekUsed, cx: x(sample.at), cy: y(item.weekUsed) });
        }
        if (fivePts.length) {
          const { d, isolated } = buildSegmentedPath(fivePts);
          series.append(paint(svg('path', { class: 'agy-line', d }), { stroke: color }));
          const latest = fivePts[fivePts.length - 1];
          const dotPts = isolated.includes(latest) ? isolated : [...isolated, latest];
          for (const dp of dotPts) {
            series.append(paint(svg('circle', {
              class: 'agy-chart-dot' + (dp === latest ? ' is-latest' : ''),
              cx: dp.cx.toFixed(1),
              cy: dp.cy.toFixed(1),
              r: dp === latest ? 3.4 : 2.5,
            }), { fill: color }));
          }
        }
        if (weekPts.length >= 2) {
          const { d } = buildSegmentedPath(weekPts);
          series.append(paint(svg('path', { class: 'agy-line-week', d }), { stroke: color }));
        }
        chartSvg.append(series);
      });

      const hoverLine = svg('line', { class: 'agy-hover-line', x1: pad.l, x2: pad.l, y1: pad.t, y2: H - pad.b, hidden: 'hidden' });
      chartSvg.append(hoverLine);
      const hideTip = () => {
        hoverLine.setAttribute('hidden', 'hidden');
        const t = document.getElementById('tip');
        if (t) t.hidden = true;
      };
      chartSvg.addEventListener('pointermove', ev => {
        const box = chartSvg.getBoundingClientRect();
        if (!box.width) return;
        const svgX = ((ev.clientX - box.left) / box.width) * W;
        const targetAt = from + Math.max(0, Math.min(1, (svgX - pad.l) / (W - pad.l - pad.r))) * spanMs;
        let nearest = null, bestDiff = Infinity;
        for (const s of plotSamples) {
          const diff = Math.abs(s.at - targetAt);
          if (diff < bestDiff) { bestDiff = diff; nearest = s; }
        }
        if (!nearest) return;
        const hx = x(nearest.at).toFixed(1);
        hoverLine.setAttribute('x1', hx);
        hoverLine.setAttribute('x2', hx);
        hoverLine.removeAttribute('hidden');
        const lines = [date(nearest.at)];
        for (const group of list) {
          const item = pickPoolItem(nearest.groups, group);
          if (!item) continue;
          const shortName = groupTitleOf(group);
          lines.push(`${shortName}：5 小时已用 ${percent(item.used)}${item.weekUsed != null ? ` · 周已用 ${percent(item.weekUsed)}` : ''}`);
        }
        if (typeof tipAt === 'function') tipAt(lines.join('\n'), ev.clientX, ev.clientY);
      });
      chartSvg.addEventListener('pointerleave', hideTip);
      chartHost.replaceChildren(chartSvg);
    };

    panel.drawChart();
    return panel;
  }

  function usagePanel() {
    const local = localUsage();
    const panel = el('article', { class: 'panel agy-local' }, [
      el('div', { class: 'panel-heading' }, [
        el('h2', { text: '最近 24 小时 · 本机用量' }),
        el('span', { class: 'section-tag', text: 'Antigravity 的对话记录' }),
      ]),
    ]);
    if (!local?.any) {
      panel.append(empty('还没有扫到 Antigravity 的对话。用 Antigravity 聊几句，下一次扫描之后这里就有数了。'));
      return panel;
    }
    panel.append(el('div', { class: 'agy-local-figures' }, [
      metric('今天', tokens(local.today.tokens), { unit: 'Tokens', sub: `${number(local.today.requests)} 次请求 · ${money(local.today.costUsd || 0)}` }),
      metric('最近 7 天', tokens(local.week.tokens), { unit: 'Tokens', sub: `${number(local.week.requests)} 次请求 · ${money(local.week.costUsd || 0)}` }),
      metric('最近 30 天', tokens((local.d30 || local.week).tokens), { unit: 'Tokens', sub: `${number((local.d30 || local.week).requests)} 次请求 · ${money((local.d30 || local.week).costUsd || 0)}` }),
    ]));
    let hourlyHost = null;
    if (local.hourly?.length && typeof chart === 'function') {
      hourlyHost = el('div', { class: 'chart agy-hourly-chart' });
      panel.append(hourlyHost);
    }
    panel.drawChart = (animate = false) => {
      if (hourlyHost && local.hourly?.length && typeof chart === 'function') {
        chart(hourlyHost, local.hourly, 'tokens', true, animate);
      }
    };
    if (local.models.length) {
      panel.append(el('div', { class: 'agy-models' }, local.models.map(row => el('div', { class: 'agy-model-row' }, [
        el('div', { class: 'agy-model-main' }, [
          el('span', { class: 'agy-model', translate: 'no', text: row.model }),
          row.effort ? el('span', { class: 'ms-level' + (row.effort === 'medium' ? ' plain' : ''), text: EFFORT_LABEL[row.effort] || row.effort }) : null,
        ]),
        el('span', { class: 'num', text: `${tokens(row.tokens)} Tokens · ${number(row.requests)} 次${row.avgSpeed ? ` · ${row.avgSpeed} Token/秒` : ''}` }),
      ]))));
    }
    const go = el('button', { type: 'button', class: 'text-btn', 'data-action': 'agy-usage' }, [
      el('span', { text: '在用量明细里看每一次请求' }),
      icon('arrow'),
    ]);
    go.addEventListener('click', () => {
      const select = document.getElementById('source-filter');
      if (select && [...select.options].some(option => option.value === 'Antigravity')) select.value = 'Antigravity';
      state.source = 'Antigravity';
      const accId = curAcc()?.id || activeId;
      state.reqAccount = typeof accId === 'string' && accId.startsWith('antigravity:') ? accId : '';
      state.reqStatus = 'all'; state.tablePage = 0; state.reqPage = 0;
      const statusSel = document.getElementById('request-status');
      if (statusSel) statusSel.value = 'all';
      if (typeof showUsageView === 'function') showUsageView('requests');
      navigate('usage');
    });
    panel.append(el('div', { class: 'agy-local-foot' }, [go]));
    return panel;
  }

  /** 换一种模型，整窗能用多少（支持 5 小时窗口与周额度窗口切换）。 */
  function modelsPanel() {
    const ins = insight();
    const rows = ins?.modelCapacities || [];
    const gList = ins?.groups || [];
    if (!rows.length && !gList.length) return null;

    const panel = el('article', { class: 'panel model-study agy-model-study' });
    const winSeg = el('div', { class: 'seg compact', 'aria-label': '换算窗口' }, [
      el('span', { class: 'seg-thumb', 'aria-hidden': 'true' }),
      ...[['five', '5 小时窗口'], ['week', '周额度窗口']].map(([id, label]) => el('button', { type: 'button', 'data-agy-study-win': id, class: studyWindow === id ? 'on' : null, text: label })),
    ]);
    const heading = el('div', { class: 'panel-heading ms-head' }, [
      el('div', { class: 'ms-title' }, [
        avatar('antigravity', 'ms-brand'),
        el('div', {}, [
          el('h2', {}, [
            '换一种模型，整窗能用多少',
            el('span', { class: 'section-tag', text: '按分组额度与 Token 结构推算' }),
          ]),
          el('p', { text: '如果把某一组的整窗 100% 额度全部用来跑同一种模型与思考等级，大约能用多少 Tokens、调用多少次。' }),
        ]),
      ]),
      winSeg,
    ]);
    const body = el('div', { class: 'agy-study-body' });
    panel.append(heading, body);

    const draw = () => {
      const isWeek = studyWindow === 'week';
      const budgets = el('div', { class: 'ms-budgets' }, gList.map((g, idx) => {
        const w = isWeek ? g.week : g.five;
        const cap = w?.capacity;
        const badgeTone = cap?.confidence === 'medium' ? 'good' : cap?.fullTokens ? 'warn' : 'warn';
        const badgeText = CONFIDENCE_TEXT[cap?.confidence || 'insufficient'] || '样本不足';
        return paint(el('div', { class: 'ms-budget' }, [
          el('div', { class: 'ms-budget-top' }, [
            el('i', { class: 'agy-dot', 'aria-hidden': 'true' }),
            groupName(g),
            el('span', { class: `ms-badge ${badgeTone}`, text: badgeText }),
          ]),
          el('strong', { class: 'ms-budget-value' }, [
            el('span', { class: 'num', text: cap?.fullTokens ? `${tokens(cap.fullTokens)} Tokens` : '等待额度变化' }),
            el('small', { text: isWeek ? '周额度整窗容量' : '5 小时整窗容量' }),
          ]),
          el('p', {}, cap?.fullCostUsd != null
            ? [
                el('span', { text: '按 API 公开标价折合参考预算约' }),
                el('span', { class: 'num', text: ` ${money(cap.fullCostUsd)}` }),
                cap.remainingTokens != null ? el('span', { text: ' · 当前窗口约剩' }) : null,
                cap.remainingTokens != null ? el('span', { class: 'num', text: ` ${tokens(cap.remainingTokens)} Tokens` }) : null,
                cap.basisModel ? el('span', { text: ` · 以 ${cap.basisModel} 折算` }) : null,
              ]
            : [el('span', { text: '当前还没有足够的额度变化与本机请求对照，先显示各模型按标价的相对比例。' })]),
        ]), { '--agy-color': COLORS[idx % COLORS.length] });
      }));

      const tokenField = isWeek ? 'weekTokens' : 'fiveTokens';
      const callField = isWeek ? 'weekCalls' : 'fiveCalls';
      const remField = isWeek ? 'weekRemainingTokens' : 'fiveRemainingTokens';
      const price = value => '$' + (value >= 10 ? value.toFixed(1) : value >= 1 ? value.toFixed(2) : value.toFixed(3).replace(/0$/, ''));
      const catalogRows = rows.filter(r => r.inCatalog !== false);
      const displayPoolRows = catalogRows.length ? catalogRows : rows;
      const MAX_STUDY_ROWS = 6;

      const buildPoolSection = (g, gIdx) => {
        const poolRows = displayPoolRows.filter(r => r.groupKey === g.key || poolIdOf(r.groupKey, r.groupTitle) === poolIdOf(g.key, g.title));
        if (!poolRows.length) return null;
        const poolColor = COLORS[gIdx % COLORS.length];
        const sorted = [...poolRows].sort((a, b) => (b[tokenField] ?? -1) - (a[tokenField] ?? -1) || (b.relative ?? -1) - (a.relative ?? -1) || a.family.localeCompare(b.family));
        const maxTokens = Math.max(1, ...sorted.map(r => r[tokenField] || 0));
        const maxRel = Math.max(1, ...sorted.map(r => r.relative || 0));
        const expandKey = `${activeId}|${studyWindow}|${poolIdOf(g.key, g.title)}`;
        const isExpanded = Boolean(studyExpanded.get(expandKey));

        let shown = sorted;
        if (!isExpanded && sorted.length > MAX_STUDY_ROWS) {
          const picked = new Set();
          const byRecent = [...sorted].filter(r => r.recentTokens > 0).sort((a, b) => b.recentTokens - a.recentTokens);
          for (const r of byRecent.slice(0, 4)) picked.add(r);
          for (const r of sorted) {
            if (picked.size >= MAX_STUDY_ROWS) break;
            picked.add(r);
          }
          shown = sorted.filter(r => picked.has(r));
        }

        const winClass = isWeek ? 'week' : 'five';
        const rankList = el('div', { class: `ms-rank agy-study-rank ${winClass}`, role: 'list' }, shown.map((row, i) => {
          const capTokens = row[tokenField];
          const capCalls = row[callField];
          const remTokens = row[remField];
          const cell = el('div', { class: `ms-cap ${winClass}` });
          if (capTokens != null) {
            const fullPct = Math.max(3, Math.min(100, capTokens / maxTokens * 100));
            const leftPct = remTokens != null && remTokens > 0 ? Math.max(2, Math.min(fullPct, remTokens / maxTokens * 100)) : 0;
            const fillFull = el('i', { class: 'full' });
            paint(fillFull, { width: fullPct.toFixed(1) + '%' });
            const meterBars = [fillFull];
            if (leftPct > 0) {
              const fillLeft = el('i', { class: 'left' });
              paint(fillLeft, { width: leftPct.toFixed(1) + '%' });
              meterBars.push(fillLeft);
            }
            cell.append(
              el('div', { class: 'ms-cap-num' }, [
                el('b', { text: tokens(capTokens) }),
                el('small', { text: 'Tokens' }),
              ]),
              el('div', { class: 'ms-meter' }, meterBars),
            );
            const subs = [];
            if (capCalls) subs.push(`≈ ${number(capCalls)} 次调用`);
            if (remTokens != null) subs.push(`当前剩 ${tokens(remTokens)}`);
            if (subs.length) cell.append(el('small', { class: 'ms-cap-sub', text: subs.join(' · ') }));
          } else if (row.relative != null) {
            const relPct = Math.max(4, Math.min(100, row.relative / maxRel * 100));
            const fillRel = el('i', { class: 'full relative' });
            paint(fillRel, { width: relPct.toFixed(1) + '%' });
            cell.append(
              el('div', { class: 'ms-cap-num' }, [
                el('b', { text: `×${row.relative.toFixed(2)}` }),
                el('small', { text: 'API 价格参考比' }),
              ]),
              el('div', { class: 'ms-meter' }, [fillRel]),
            );
          } else {
            cell.append(el('div', { class: 'ms-cap-num' }, [el('b', { class: 'muted', text: '—' }), el('small', { text: '暂无标价' })]));
          }

          const lp = row.listPrice;
          return stagger(el('div', { class: 'ms-row ds-row' + (i < 3 ? ' top' : ''), role: 'listitem', 'data-model': row.model, 'data-effort': row.effort }, [
            el('span', { class: 'ms-no', text: String(i + 1).padStart(2, '0') }),
            el('div', { class: 'ms-name' }, [
              avatar('antigravity', 'ms-row-logo'),
              el('div', { class: 'ms-name-text' }, [
                el('div', { class: 'ms-name-top' }, [
                  el('b', { text: row.family, title: row.model, translate: 'no' }),
                  row.effort ? el('span', { class: 'ms-level' + (row.effort === 'medium' ? ' plain' : ''), text: EFFORT_LABEL[row.effort] || row.effort }) : null,
                  row.recentTokens > 0 ? el('span', { class: 'ms-basis measured', text: '近期常用' }) : null,
                ]),
                el('small', {}, [
                  lp ? el('span', { class: 'num', text: `输入 ${price(lp.input)} · 输出 ${price(lp.output)} · 缓存读 ${price(lp.cacheRead)} / 百万` }) : el('span', { text: '没有标价' }),
                  row.recentTokens > 0 ? el('span', { class: 'num', text: ` · 30 天用了 ${tokens(row.recentTokens)}（${number(row.recentCalls)} 次）` }) : null,
                ]),
              ]),
            ]),
            cell,
            el('div', { class: 'ms-cap ds-unit' }, row.usdPerMTokens == null ? [el('div', { class: 'ms-cap-num' }, [el('b', { class: 'muted', text: '—' })])] : [
              el('div', { class: 'ms-cap-num' }, [el('b', { text: price(row.usdPerMTokens) }), el('small', { text: '/ 百万 Tokens' })]),
              row.tokensPerCall ? el('small', { class: 'ms-cap-sub', text: `平均每次 ${tokens(row.tokensPerCall)} Tokens` }) : null,
            ]),
          ]), i);
        }));

        const poolToggle = sorted.length > MAX_STUDY_ROWS
          ? el('button', {
              type: 'button',
              class: 'agy-tier-toggle agy-study-toggle',
              'aria-expanded': String(isExpanded),
              text: isExpanded ? '收起部分档位' : `展开全部 ${sorted.length} 个模型档位`,
            })
          : null;
        if (poolToggle) {
          poolToggle.addEventListener('click', () => {
            studyExpanded.set(expandKey, !isExpanded);
            draw();
          });
        }

        const w = isWeek ? g.week : g.five;
        const poolCap = w?.capacity;
        const sectionHead = gList.length > 1
          ? el('div', { class: 'agy-study-pool-head' }, [
              el('span', { class: 'agy-study-pool-title' }, [el('i', { class: 'agy-dot', 'aria-hidden': 'true' }), groupName(g)]),
              el('span', {
                class: 'agy-study-pool-meta num',
                text: poolCap?.fullTokens
                  ? `${isWeek ? '整周' : '5 小时'}整窗约 ${tokens(poolCap.fullTokens)} Tokens${poolCap.fullCostUsd != null ? `（${money(poolCap.fullCostUsd)}）` : ''}`
                  : '等待池内额度变化 · 暂按 API 标价相对比',
              }),
            ])
          : null;

        return paint(el('div', { class: 'agy-study-pool' }, [
          sectionHead,
          el('div', { class: 'ms-rank-head ds-rank-head', 'aria-hidden': 'true' }, [
            el('span'),
            el('span', { text: '模型 · 思考等级' }),
            el('span', { text: isWeek ? '整周 100% 额度能用' : '5 小时 100% 额度能用' }),
            el('span', { text: '综合单价' }),
          ]),
          rankList,
          poolToggle,
        ]), { '--agy-color': poolColor });
      };

      const poolSections = gList.map((g, idx) => buildPoolSection(g, idx)).filter(Boolean);
      body.replaceChildren(
        budgets,
        ...poolSections,
        el('p', { class: 'ms-note', text: '综合单价 = 按模型公开标价和该额度池近期的 Token 结构（新输入、缓存读取、输出比例）估算的每百万 Tokens 参考费用；进度条浅色为整窗 100% 容量，实色为当前剩余可用。各额度池分开归一化对比。' }),
      );
    };

    panel.addEventListener('click', event => {
      const btn = event.target.closest('[data-agy-study-win]');
      if (!btn) return;
      studyWindow = btn.dataset.agyStudyWin;
      for (const item of winSeg.querySelectorAll('button')) item.classList.toggle('on', item.dataset.agyStudyWin === studyWindow);
      if (typeof syncSeg === 'function') syncSeg(winSeg);
      draw();
    });
    draw();
    return panel;
  }

  /** 这个账号的请求：显示本机 Antigravity 的核验汇总与最近请求列表（含首字延迟与流式速度）。 */
  function requestsPanel() {
    const ins = insight()?.localUsage;
    if (!ins) return null;
    const panel = el('article', { class: 'panel account-requests agy-requests' });
    const openAll = el('button', { type: 'button', class: 'text-btn', 'data-action': 'agy-requests-all' }, [
      el('span', { text: '在请求记录里查看全部' }),
      icon('arrow'),
    ]);
    openAll.addEventListener('click', () => {
      const select = document.getElementById('source-filter');
      if (select && [...select.options].some(option => option.value === 'Antigravity')) select.value = 'Antigravity';
      state.source = 'Antigravity';
      const accId = curAcc()?.id || activeId;
      state.reqAccount = typeof accId === 'string' && accId.startsWith('antigravity:') ? accId : '';
      state.reqStatus = 'all'; state.reqPage = 0;
      const statusSel = document.getElementById('request-status');
      if (statusSel) statusSel.value = 'all';
      if (typeof showUsageView === 'function') showUsageView('requests');
      navigate('usage');
    });

    const heading = el('div', { class: 'panel-heading' }, [
      el('div', {}, [
        el('h2', {}, ['这个账号的请求 ', el('span', { class: 'section-tag', text: 'Google Antigravity' })]),
        el('p', { text: '从本机 Antigravity 对话数据库读取的每次模型调用，包含内部返回型号、首字延迟和流式速度。' }),
      ]),
      openAll,
    ]);
    const body = el('div', { class: 'account-requests-body' });
    const v = ins.verifySummary || { match: 0, mismatch: 0, suspect: 0, unverified: 0, total: 0 };
    body.append(metricGroup('请求与核验汇总', 'requests', [
      metric('今天请求', amount(ins.today.tokens), { unit: 'Tokens', sub: `${number(ins.today.requests)} 次请求 · ${money(ins.today.costUsd)}` }),
      metric('最近 7 天请求', amount(ins.d7.tokens), { unit: 'Tokens', sub: `${number(ins.d7.requests)} 次请求 · ${money(ins.d7.costUsd)}` }),
      metric('型号核验', number(v.mismatch + v.suspect), {
        unit: '次异常',
        tone: v.mismatch + v.suspect ? 'warn' : '',
        sub: `${number(v.match)} 次一致 · ${number(v.unverified)} 次无法核验`,
      }),
    ]));

    const rows = ins.recentRequests || [];
    if (rows.length) {
      const toneMap = { match: 'good', mismatch: 'critical', suspect: 'warning', unverified: 'neutral' };
      const fmtSec = ms => ms >= 59500 ? `${Math.floor(Math.round(ms / 1000) / 60)}m ${Math.round(ms / 1000) % 60}s` : `${(ms / 1000).toFixed(2)}s`;
      body.append(el('div', { class: 'table-scroll compact-table', tabindex: '0', role: 'region', 'aria-label': 'Antigravity 最近请求记录' }, [
        el('table', {}, [
          el('thead', {}, [
            el('tr', {}, ['时间', '项目', '型号', '首字 / 速度', 'Tokens', '参考费用', '核验'].map((text, i) => el('th', { class: i === 4 || i === 5 ? 'n' : '', text }))),
          ]),
          el('tbody', {}, rows.map(row => {
            const d = new Date(row.at), pad = n => String(n).padStart(2, '0');
            const dayStr = `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
            const proj = row.cwd ? row.cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || row.cwd : '—';
            const speedText = row.timing?.tokensPerSec != null
              ? `${row.timing.firstTokenMs != null ? `首字 ${fmtSec(row.timing.firstTokenMs)} · ` : ''}${row.timing.tokensPerSec} Token/秒`
              : row.timing?.avgTokensPerSec != null
                ? `${row.timing.firstTokenMs != null ? `首字 ${fmtSec(row.timing.firstTokenMs)} · ` : ''}≈ ${row.timing.avgTokensPerSec} Token/秒`
                : row.timing?.firstTokenMs != null
                  ? `首字 ${fmtSec(row.timing.firstTokenMs)}`
                  : row.timing?.ms != null
                    ? `耗时 ${fmtSec(row.timing.ms)}`
                    : '—';
            const speedTitle = row.timing?.tokensPerSec == null && row.timing?.avgTokensPerSec != null
              ? '速度 ≈ 按总耗时估算，不计入速度走势'
              : row.timing?.thinkingMs > 0
                ? `思考 ${fmtSec(row.timing.thinkingMs)} · 首字含模型思考与首包等待`
                : '';
            const mainModel = row.returned || row.requested || row.model;
            const diffSub = row.requested && row.returned && row.requested !== row.returned ? `请求 ${row.requested}` : null;
            return el('tr', { class: `request-row ${row.verify.status}` }, [
              el('td', { class: 'request-time' }, [el('b', { translate: 'no', text: dayStr })]),
              el('td', { class: 'project-cell', translate: 'no', text: proj, title: row.cwd || '' }),
              el('td', { class: 'request-model' }, [
                el('b', { translate: 'no', text: mainModel, title: mainModel }),
                diffSub ? el('small', { text: diffSub }) : null,
                row.effort ? el('div', { class: 'request-tags' }, [el('span', { class: 'request-tag', translate: 'no', text: row.effort })]) : null,
              ]),
              el('td', { class: 'agy-req-speed', text: speedText, ...(speedTitle ? { title: speedTitle } : {}) }),
              el('td', { class: 'n token-strong', title: number(row.tokens), text: tokens(row.tokens) }),
              el('td', { class: 'n', text: row.priced ? money(row.costUsd) : '未定价' }),
              el('td', {}, [el('span', { class: 'badge ' + (toneMap[row.verify.status] || 'neutral'), text: row.verify.label, title: row.verify.reasons?.[0] || '' })]),
            ]);
          })),
        ]),
      ]));
    } else {
      body.append(el('p', { class: 'muted account-empty', text: '还没有扫到本机 Antigravity 的请求记录。' }));
    }
    panel.append(heading, body);
    return panel;
  }

  function leadAccount() {
    return curAcc();
  }

  /** 额度详情页顶部快捷「切换账号」下拉菜单（使用原生 Popover + Command Invoker + CSS Anchor Positioning 与 focusgroup 渐进增强）。 */
  function quickSwitchControl() {
    const list = switchAccountsList();
    const triggerId = 'agy-quick-switch-trigger';
    const menuId = 'agy-quick-switch-menu';
    const supportsInvoker = typeof HTMLButtonElement !== 'undefined' && 'commandForElement' in HTMLButtonElement.prototype;
    const supportsPopover = typeof HTMLElement !== 'undefined' && Object.hasOwn(HTMLElement.prototype, 'popover');
    const supportsFocusgroup = typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype;
    const supportsAnchor = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('position-area: block-end');

    const triggerAttrs = {
      id: triggerId,
      type: 'button',
      class: 'btn agy-quick-switch-btn',
      'data-action': 'agy-quick-switch',
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
    };
    if (supportsPopover) {
      if (supportsInvoker) {
        triggerAttrs.commandfor = menuId;
        triggerAttrs.command = 'toggle-popover';
      } else {
        triggerAttrs.popovertarget = menuId;
      }
    }
    const trigger = el('button', triggerAttrs, [
      icon('refresh'),
      el('span', { text: '切换账号' }),
      icon('chevron', 'icon agy-switch-chevron'),
    ]);

    const enterOnOpen = new WeakSet();
    let pointerTrigger = null;
    const hideMenu = (restoreFocus = false) => {
      if (supportsPopover && popover.matches(':popover-open')) popover.hidePopover();
      else popover.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
    };

    const showAccountRows = list.length > 1;
    const menuItems = showAccountRows ? list.map(item => {
      const name = item.displayName || item.email || '未命名账号';
      const subEmail = item.email && item.email !== name ? item.email : '';
      const statusLabel = item.inLocal ? '当前登录' : item.canSwitch ? '可切换' : item.needsLogin ? '需重登' : '需先授权';
      const btnAttrs = {
        type: 'button',
        class: 'agy-switch-item' + (item.inLocal ? ' is-active' : '') + (!item.inLocal && !item.canSwitch ? ' is-need-auth' : ''),
        'data-agy-switch-id': item.id,
      };
      if (item.inLocal) {
        btnAttrs.role = 'menuitemradio';
        btnAttrs['aria-checked'] = 'true';
      }
      const btn = el('button', btnAttrs, [
        el('span', { class: 'agy-switch-item-main' }, [
          el('strong', { class: 'agy-switch-item-name', text: name, translate: 'no' }),
          subEmail ? el('small', { class: 'agy-switch-item-email', text: subEmail, translate: 'no' }) : null,
        ]),
        el('span', { class: 'agy-switch-item-tag' + (item.inLocal ? ' local' : !item.canSwitch ? ' warn' : ''), text: statusLabel }),
      ]);
      btn.addEventListener('click', () => {
        hideMenu(false);
        if (item.inLocal) {
          if (typeof showStatus === 'function') showStatus(`Antigravity 当前登录的就是 ${name}。`);
          return;
        }
        if (!item.canSwitch) {
          if (typeof openSettings === 'function') openSettings('accounts');
          return;
        }
        if (typeof window.openAgySwitchConfirm === 'function') {
          window.openAgySwitchConfirm({
            id: item.id,
            name,
            email: item.email || '',
            running: Boolean(quota?.running),
            button: trigger,
          });
        } else if (typeof openSettings === 'function') {
          openSettings('accounts');
        }
      });
      return btn;
    }) : [];

    const manageItem = el('button', {
      type: 'button',
      class: 'agy-switch-item agy-switch-manage',
      'data-action': 'agy-switch-manage',
    }, [
      el('span', { class: 'agy-switch-item-main' }, [
        el('strong', { class: 'agy-switch-item-name', text: '管理账号 / 添加新账号' }),
      ]),
      icon('arrow', 'icon agy-switch-arrow'),
    ]);
    manageItem.addEventListener('click', () => {
      hideMenu(false);
      if (typeof openSettings === 'function') openSettings('accounts');
    });

    const menuBody = el('div', {
      class: 'agy-switch-menu',
      focusgroup: 'menu nomemory',
      'aria-labelledby': triggerId,
    }, [
      el('div', { class: 'agy-switch-menu-head' }, [
        el('span', { text: showAccountRows ? '一键切换本机 Antigravity 登录' : '尚未保存可切换的账号' }),
      ]),
      ...(menuItems.length
        ? menuItems
        : [el('p', { class: 'agy-switch-empty muted', text: '在账号设置里添加多个授权账号后，即可在这里一键切换登录。' })]),
      el('hr', { class: 'agy-switch-sep' }),
      manageItem,
    ]);

    const popover = el('div', {
      id: menuId,
      class: 'agy-switch-popover',
      ...(supportsPopover ? { popover: 'auto' } : { hidden: '' }),
    }, [menuBody]);

    const enabledItems = () =>
      [...menuBody.querySelectorAll('button')].filter(item => !item.disabled && item.getAttribute('aria-disabled') !== 'true');

    if (!supportsFocusgroup) {
      menuBody.setAttribute('role', 'menu');
      menuBody.querySelectorAll('button:not([role])').forEach(item => item.setAttribute('role', 'menuitem'));
      menuBody.addEventListener('keydown', event => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        const items = enabledItems();
        const cur = items.indexOf(document.activeElement);
        if (cur < 0 && !items.length) return;
        const next = event.key === 'Home' ? 0
          : event.key === 'End' ? items.length - 1
          : cur < 0 ? 0 : (cur + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
        event.preventDefault();
        event.stopImmediatePropagation();
        items[next]?.focus({ preventScroll: true });
      }, true);
    } else {
      menuBody.addEventListener('keydown', event => {
        if (event.key !== 'Home' && event.key !== 'End') return;
        const items = enabledItems();
        if (!items.length) return;
        event.preventDefault();
        (event.key === 'Home' ? items[0] : items[items.length - 1]).focus({ preventScroll: true });
      });
    }

    const placeFallback = () => {
      if (supportsAnchor) return;
      const r = trigger.getBoundingClientRect();
      const w = popover.offsetWidth || 280;
      const h = popover.offsetHeight || 180;
      const left = Math.max(12, Math.min(r.right - w, window.innerWidth - w - 12));
      const below = r.bottom + 6 + h <= window.innerHeight - 12;
      const top = below ? r.bottom + 6 : Math.max(12, r.top - 6 - h);
      paint(popover, { left: `${Math.round(left)}px`, top: `${Math.round(top)}px` });
    };

    const isOpen = () => (supportsPopover ? popover.matches(':popover-open') : !popover.hidden);

    trigger.addEventListener('pointerdown', () => { pointerTrigger = trigger; });
    trigger.addEventListener('keydown', event => {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (!isOpen()) {
          enterOnOpen.add(popover);
          trigger.click();
        } else {
          enabledItems()[0]?.focus({ preventScroll: true });
        }
      } else if ((event.key === 'Enter' || event.key === ' ') && !isOpen()) {
        enterOnOpen.add(popover);
      }
    });

    if (!supportsPopover) {
      trigger.addEventListener('click', () => {
        const nextOpen = popover.hidden;
        popover.hidden = !nextOpen;
        trigger.setAttribute('aria-expanded', String(nextOpen));
        if (nextOpen) {
          placeFallback();
          if (enterOnOpen.has(popover)) {
            enterOnOpen.delete(popover);
            enabledItems()[0]?.focus({ preventScroll: true });
          }
        }
        pointerTrigger = null;
      });
    } else {
      popover.addEventListener('toggle', event => {
        const opened = event.newState === 'open';
        trigger.setAttribute('aria-expanded', String(opened));
        if (opened) {
          placeFallback();
          if (enterOnOpen.has(popover) && pointerTrigger !== trigger) {
            enterOnOpen.delete(popover);
            enabledItems()[0]?.focus({ preventScroll: true });
          } else {
            enterOnOpen.delete(popover);
            if (pointerTrigger === trigger) trigger.focus({ preventScroll: true });
          }
        }
        pointerTrigger = null;
      });
    }

    menuBody.addEventListener('pointermove', event => {
      const item = event.target?.closest?.('button.agy-switch-item');
      if (!item || item.disabled || document.activeElement === item) return;
      const hit = document.elementFromPoint(event.clientX, event.clientY);
      if (hit && item.contains(hit)) item.focus({ preventScroll: true });
    });

    menuBody.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        hideMenu(true);
      } else if (event.key === 'Tab') {
        hideMenu(false);
      }
    });

    const onOutsideFocus = event => {
      if (!isOpen()) return;
      if (!popover.contains(event.target) && event.target !== trigger) hideMenu(false);
    };
    const onOutsidePointer = event => {
      if (supportsPopover || !isOpen()) return;
      if (!popover.contains(event.target) && !trigger.contains(event.target)) hideMenu(false);
    };
    document.addEventListener('focusin', onOutsideFocus);
    document.addEventListener('pointerdown', onOutsidePointer, true);
    cleanupQuickSwitch = () => {
      document.removeEventListener('focusin', onOutsideFocus);
      document.removeEventListener('pointerdown', onOutsidePointer, true);
      if (supportsPopover && popover.isConnected && popover.matches(':popover-open')) {
        try { popover.hidePopover(); } catch {}
      }
    };

    return [trigger, popover];
  }

  function shareModeBar(acc) {
    if (!acc) {
      const addBtn = el('button', { type: 'button', class: 'text-btn agy-manage-btn', 'data-action': 'agy-open-accounts' }, [
        icon('plus'),
        el('span', { text: '添加更多 Antigravity 账号' }),
      ]);
      addBtn.addEventListener('click', () => { if (typeof openSettings === 'function') openSettings('accounts'); });
      return el('div', { class: 'agy-share-bar is-lite' }, [addBtn]);
    }
    const modeGroup = el('div', { class: 'seg compact agy-share-seg', role: 'group', 'aria-label': '额度共享校准模式' }, [
      el('span', { class: 'seg-thumb', 'aria-hidden': 'true' }),
      ...SHARE_MODES.map(([mode, label, hint]) => {
        const on = (acc.shareMode || 'auto') === mode;
        const b = el('button', {
          type: 'button',
          'data-agy-share': mode,
          class: on ? 'on' : null,
          'aria-pressed': String(on),
          title: hint,
          text: label,
        });
        b.addEventListener('click', async () => {
          if ((acc.shareMode || 'auto') === mode || b.disabled) return;
          for (const item of modeGroup.querySelectorAll('button')) item.disabled = true;
          try {
            await api.manage('share-mode', acc.id, mode);
            const fresh = await api.state();
            apply(fresh);
            if (typeof showStatus === 'function') showStatus(`已切换为「${label}」`);
          } catch (err) {
            if (typeof toast === 'function') toast(err?.message || '设置保存失败', { kind: 'error' });
          } finally {
            for (const item of modeGroup.querySelectorAll('button')) if (item.isConnected) item.disabled = false;
          }
        });
        return b;
      }),
    ]);

    const familyBadge = acc.familyShared
      ? el('span', {
          class: 'agy-family-pill',
          title: '检测到该账号处于 Google One 家庭组共享池：本机空闲与多人并发消耗会自动从容量折算中剥离，防止容量算小',
        }, [
          el('span', { text: '家庭组共享池' }),
          acc.familyPeers?.length ? el('small', { text: ` · 与 ${acc.familyPeers.join(' / ')} 共用` }) : null,
        ])
      : null;

    const manageBtn = el('button', { type: 'button', class: 'text-btn agy-manage-btn', 'data-action': 'agy-open-accounts' }, [
      el('span', { text: '账号设置' }),
      icon('arrow'),
    ]);
    manageBtn.addEventListener('click', () => { if (typeof openSettings === 'function') openSettings('accounts'); });

    return el('div', { class: 'agy-share-bar' }, [
      familyBadge,
      el('span', { class: 'agy-share-label muted', text: '容量校准：' }),
      modeGroup,
      manageBtn,
    ]);
  }

  function renderQuota(host, keyOrTimeline, maybeTimeline) {
    if (detailResizeObs) { detailResizeObs.disconnect(); detailResizeObs = null; }
    if (cleanupQuickSwitch) { cleanupQuickSwitch(); cleanupQuickSwitch = null; }
    const isLegacyCall = keyOrTimeline && typeof keyOrTimeline === 'object' && keyOrTimeline.nodeType === 1;
    const timelineNode = isLegacyCall ? keyOrTimeline : maybeTimeline;

    const acc = resolveAccount();
    activeId = acc ? acc.id : KEY;
    const selectedAccId = activeId;

    const ins = insight(acc);
    const credits = last(acc)?.credits;
    const creditParts = [];
    if (credits?.availablePromptCredits != null && credits?.monthlyPromptCredits != null) {
      creditParts.push(`Prompt 积分 ${number(credits.availablePromptCredits)} / ${number(credits.monthlyPromptCredits)}`);
    }
    if (credits?.availableFlowCredits != null && credits?.monthlyFlowCredits != null) {
      creditParts.push(`Flow 积分 ${number(credits.availableFlowCredits)} / ${number(credits.monthlyFlowCredits)}`);
    }
    const convCount = ins?.conversations ?? quota?.conversations ?? 0;
    const sampleCount = ins?.sampleCount ?? historyOf(acc).length;
    const whoParts = [acc ? displayNameOf(acc) : '', planText(acc)].filter(Boolean).join(' · ');
    const descText = '额度按型号分组：一组里的型号共用一份，包含 5 小时窗口与周额度窗口。仅读取本机运行中的 Antigravity 当前登录账号；切换账号后保留各自历史记录。';

    host.append(el('div', { class: 'quota-context agy-context' }, [
      avatar('antigravity'),
      el('div', { class: 'agy-context-body' }, [
        el('h2', {}, ['Google Antigravity', whoParts ? el('span', { class: 'context-who', text: whoParts, translate: 'no' }) : null]),
        el('p', { class: 'muted', text: descText }),
        el('p', { class: 'muted agy-context-sub', text: [`${number(convCount)} 个本机对话`, `${number(sampleCount)} 个额度采样`, ...creditParts].join(' · ') }),
        shareModeBar(acc),
      ]),
      el('div', { class: 'context-meta agy-context-meta' }, [
        el('span', { text: updatedText(acc) }),
        el('div', { class: 'agy-context-actions' }, [
          ...quickSwitchControl(),
          refreshButton('btn', acc?.id),
        ]),
      ]),
    ]));

    // 一条说明可以是几句：分开放，翻译按句对得上
    for (const note of notes(acc)) host.append(el('p', { class: 'stale-note agy-note' }, [icon('alert'), ...[].concat(note).map(text => el('span', { text: text + ' ' }))]));
    const list = groups(acc);
    let capPanel = null;
    let histPanel = null;
    if (!list.length) {
      host.append(el('article', { class: 'panel empty large' }, [
        el('h3', { text: isBusy(acc) ? '正在查询额度…' : '还没有查到额度' }),
        el('p', { text: '打开 Antigravity，等它登录好之后点「刷新」即可读取当前登录账号的额度。' }),
      ]));
    } else {
      host.append(markLayout(el('div', { class: 'quota-window-grid agy-groups' }, list.map((group, index) => groupPanel(group, index))), 'quota:agy-groups'));
      capPanel = agyCapacityPanel();
      host.append(markLayout(capPanel, 'quota:agy-capacity'));
      histPanel = historyPanel();
      host.append(markLayout(histPanel, 'quota:agy-history'));
    }
    const locPanel = usagePanel();
    host.append(markLayout(locPanel, 'quota:agy-local'));
    if (timelineNode) {
      delete timelineNode.dataset.layoutNatural;
      host.append(timelineNode);
      window.PulseModelStudy?.timeline(typeof current !== 'undefined' ? current : null, selectedAccId, { kind: KEY, accountId: selectedAccId, lastCheckedAt: last(acc)?.at || 0 });
    }
    if (typeof speedPanel === 'function') {
      const speed = speedPanel({ accountId: selectedAccId, accountLabel: acc ? `Antigravity · ${displayNameOf(acc) || '账号'}` : 'Antigravity' }, KEY, {
        tag: 'Antigravity 本地记录',
        hint: '每个模型每秒输出多少 Token、首字延迟多少秒，直接从本机 Antigravity 对话数据库（gen_metadata）读取。',
        load: days => api.speed(days, acc?.id),
        empty: () => el('div', { class: 'empty speed-empty' }, [
          el('p', { text: '这段时间还没有带流式耗时的 Antigravity 回复记录。用 Antigravity 生成几条回复后，这里就会显示各模型的出字速度和首字延迟。' }),
        ]),
      });
      if (speed) host.append(markLayout(speed, 'quota:speed'));
    }
    const study = modelsPanel();
    if (study) host.append(markLayout(study, 'quota:agy-models'));
    const reqs = requestsPanel();
    if (reqs) host.append(markLayout(reqs, 'quota:agy-requests'));

    const animate = typeof entering === 'function' ? entering() : false;
    capPanel?.drawChart?.();
    histPanel?.drawChart?.();
    locPanel?.drawChart?.(animate);
    let lastHostWidth = Math.round(host.clientWidth || 0);
    if (typeof ResizeObserver === 'function') {
      detailResizeObs = new ResizeObserver(() => {
        if (!host.isConnected || !host.querySelector(':scope > .agy-context')) {
          detailResizeObs?.disconnect();
          detailResizeObs = null;
          return;
        }
        const nextWidth = Math.round(host.clientWidth || 0);
        if (!nextWidth || Math.abs(nextWidth - lastHostWidth) < 4) return;
        lastHostWidth = nextWidth;
        capPanel?.drawChart?.();
        histPanel?.drawChart?.();
        locPanel?.drawChart?.(false);
      });
      detailResizeObs.observe(host);
    }
    return KEY;
  }

  /* ---------------- 总览里的卡片 ---------------- */

  function card() {
    const lead = leadAccount();
    const list = groups(lead);
    const live = list.filter(group => !ended(group) || (group.week && !ended(group.week)));
    const worst = live.slice().sort((a, b) => effectiveUsed(b) - effectiveUsed(a))[0];
    const worstUsed = worst ? effectiveUsed(worst) : 0;
    const isStaleLead = stale(lead);
    const leadLast = last(lead);
    const canQuery = Boolean(quota?.running);
    const level = !leadLast ? '' : isStaleLead ? '' : worst ? levelOf(worst) : '';
    const badge = !leadLast?.at ? [isBusy(lead) ? '正在查询…' : canQuery ? '还没查询过' : '没有开着', '']
      : !canQuery ? ['没有开着', ''] : !leadLast.ok ? ['查询失败', 'critical'] : isStaleLead ? ['采样已过期', '']
      : worstUsed >= 100 ? ['有一组用完了', 'critical'] : worstUsed >= 90 ? ['快用完了', 'critical'] : worstUsed >= 75 ? ['用量偏高', 'warning'] : ['节奏正常', 'good'];
    const whoText = lead ? ([displayNameOf(lead), planText(lead)].filter(Boolean).join(' · ') || 'Google') : (planText(null) || 'Google');
    const body = [el('div', { class: 'account-head' }, [
      avatar('antigravity'),
      el('div', { class: 'account-title' }, [
        el('span', { class: 'account-name', text: 'Antigravity' }),
        el('span', { class: 'plan who', translate: 'no', text: whoText }),
      ]),
      el('span', { class: 'badge ' + badge[1], text: badge[0] }),
    ])];
    const left = live.length ? Math.min(...live.map(group => Math.max(0, 100 - effectiveUsed(group)))) : null;
    const heroTone = !isStaleLead && worst ? (worstUsed >= 90 ? ' critical' : worstUsed >= 75 ? ' warning' : '') : '';
    const valueNode = el('div', { class: 'quota-remaining' + (left == null ? ' empty-number' : heroTone), text: left == null ? '—' : left.toFixed(1) }, left == null ? [] : [el('small', { text: '%' })]);
    const worstWeek = worst?.week && !ended(worst.week);
    const worstReset = !worst ? null : (ended(worst) || (worstWeek && (worst.week.used || 0) > (worst.used || 0))) ? worst.week.resetAt : worst.resetAt;
    const worstResetMs = worstReset ? Date.parse(worstReset) : NaN;
    const subFallback = '额度仅读取本机运行中的 Antigravity';
    const resetSub = Number.isFinite(worstResetMs) ? `${date(worstResetMs)} · ${lead?.familyShared ? '家庭组共享额度' : '本地时间'}` : subFallback;
    body.push(el('div', { class: 'quota-hero' }, [
      el('div', { class: 'quota-hero-main' }, [
        valueNode,
        el('span', { class: 'quota-hero-reset', text: Number.isFinite(worstResetMs) ? (worstResetMs <= Date.now() ? '已经重置，等待下一次查询' : `${duration(worstResetMs - Date.now())}后重置`) : list.length ? '重置时间未知' : '尚未取得额度' }),
      ]),
      el('div', { class: 'quota-hero-sub', text: `${isStaleLead ? '上次' : ''}${live.length > 1 ? '较低一组' : '额度'}剩余 · ${resetSub}` }),
    ]));
    const trackNodes = list.map((group, index) => {
      const done = ended(group);
      const rows = [
        el('div', { class: 'quota-mini-head' }, [
          el('span', { class: 'mini-label' }, [el('i', { class: 'agy-dot', 'aria-hidden': 'true' }), groupName(group)]),
          el('span', { class: 'mini-used' }, [el('span', { class: 'num', text: done ? '等待确认' : `已用 ${percent(group.used)}` })]),
        ]),
        done ? el('div', { class: 'track' }) : track(group.used, group.used >= 75, '已用额度', '', agyProjSpec(group, 'five', lead)),
        el('div', { class: 'mini-reset' }, [icon('clock'), el('span', { text: resetText(group) })]),
      ];
      if (group.week) {
        const weekDone = ended(group.week);
        const weekTrack = weekDone ? el('div', { class: 'track agy-week-track' }) : track(group.week.used, group.week.used >= 75, '周已用额度', '', agyProjSpec(group, 'week', lead));
        weekTrack.classList.add('agy-week-track');
        rows.push(el('div', { class: 'agy-mini-week' }, [
          el('div', { class: 'agy-mini-week-head' }, [
            el('span', { class: 'agy-mini-week-label', text: '周额度' }),
            el('span', { class: 'num', text: weekDone ? '等待确认' : `周已用 ${percent(group.week.used)} · 剩 ${percent(Math.max(0, 100 - group.week.used))}` }),
          ]),
          weekTrack,
          el('div', { class: 'mini-reset agy-mini-week-reset' }, [icon('clock'), el('span', { text: resetText(group.week) })]),
        ]));
      }
      return paint(el('div', { class: 'quota-mini agy-mini', 'data-group': group.key }, rows), { '--agy-color': COLORS[index % COLORS.length] });
    });
    if (trackNodes.length) body.push(el('div', { class: 'quota-tracks' }, trackNodes));
    if (!list.length) body.push(el('div', { class: 'quota-missing' }, [el('p', { text: [].concat(notes(lead)[0] || '打开 Antigravity 后会自动查询。')[0] })]));
    const link = el('button', { type: 'button', class: 'text-btn', 'data-go': 'quota', 'aria-label': 'Antigravity 额度详情' }, ['详情', icon('arrow')]);
    link.hidden = typeof navHidden === 'function' && navHidden('quota');
    link.addEventListener('click', () => { activeId = KEY; state.account = KEY; navigate('quota'); });
    body.push(el('div', { class: 'quota-card-foot' }, [el('span', { text: updatedText(lead) }), el('span', { class: 'agy-card-actions' }, [refreshButton('text-btn'), link])]));
    return el('article', { class: 'quota-card antigravity ' + level, 'data-antigravity': '' }, body);
  }
  const marked = () => { const node = card(); return window.markLayout ? window.markLayout(node, 'overview:quota:antigravity') : node; };
  function cards() { return visible() ? [marked()] : []; }
  /** 刚查到：只换总览里这一张卡片。 */
  function renderCard() {
    const host = document.getElementById('quota-cards');
    if (!host || !quota) return;
    const old = host.querySelector('[data-layout="overview:quota:antigravity"]') || host.querySelector('[data-antigravity]');
    if (!visible()) { old?.remove(); return; }
    const next = marked();
    next.style.setProperty('--i', String(old ? [...host.children].indexOf(old) : host.children.length));
    if (old) old.replaceWith(next); else if (host.children.length) host.append(next);
  }
  function syncWithScan() {
    if (demo() || typeof current === 'undefined' || !current?.scannedAt || current.scannedAt === lastSyncedScanAt) return;
    lastSyncedScanAt = current.scannedAt;
    api.state().then(next => { if (next && typeof next === 'object') apply(next); }).catch(() => {});
  }
  function render() {
    syncWithScan();
    renderCard();
    if (typeof current !== 'undefined' && current && !document.getElementById('page-quota').hidden) keepScroll(() => window.renderQuota());
  }
  function apply(next) {
    if (!next || typeof next !== 'object') return;
    if (typeof current !== 'undefined' && current?.scannedAt) lastSyncedScanAt = current.scannedAt;
    quota = next;
    render();
  }

  function accountLabel(id) {
    if (typeof id !== 'string' || !id) return '';
    const mapLabel = quota?.accountLabels?.[id];
    if (mapLabel) return mapLabel;
    const sw = switchAccountsList().find(a => a.id === id);
    if (sw) return sw.alias || sw.email || sw.displayName || '';
    const acc = accountsList().find(a => a.id === id);
    return acc ? (acc.accountHint || displayNameOf(acc) || id) : '';
  }

  window.AntigravityQuota = { render, cards, tabs, tabButton, owns, renderQuota, quotaShare, quotaWindows, accountLabel, apply, state: () => quota };
  api.onState(apply);
  api.state().then(apply).catch(() => {});
})();
