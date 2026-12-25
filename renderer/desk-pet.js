'use strict';
/*
 * 桌宠窗口（0.3.61）。状态由主进程送来（src/main/desk-pet.ts 的 deskPetView）：宠物、大小、剩余额度和心情、
 * 现在是空闲 / 干活 / 睡觉、几个任务在跑。这里负责画、悬停提示、判断鼠标在不在宠物身上（不在时点击穿透到后面的窗口）、
 * 拖动和点击。动作节奏在 pet-engine.js 的 Controller 里。
 *
 * 互动：点一下（等 300 毫秒确认不是双击）打开对话气泡；双击戳一下；连点四下东张西望。
 * 拖着甩出去会滑一段、碰边弹回来（主进程算，停下来时发 landed）。极简模式（view.mini）：宠物贴在窗口右边、
 * 身子有一截在屏幕外，鼠标移上来探出来打招呼，移开缩回去。鼠标绕着宠物转两圈它会晕（Pet.Spin）。
 *
 * 自定义宠物有两种：图片宠物（pet.json，按状态换一张 <img>）和主题包宠物（Clawd on Desk 格式，pet-theme.js 画，
 * SVG 放在 #dp-svg 的 Shadow DOM 里，眼睛跟着鼠标）。
 */
(() => {
  const api = window.tokenpulse.deskPet;
  const Pet = window.PulsePet, Theme = window.PulsePetTheme, Puppet = window.PulsePetPuppet, Live2d = window.PulsePetLive2d, Desk = window.PulsePetDesk;
  const $ = id => document.getElementById(id);
  const canvas = $('dp-canvas'), deskCanvas = $('dp-desk'), live2dCanvas = $('dp-live2d'), img = $('dp-img'), hint = $('dp-hint'), badge = $('dp-badge'), stage = $('dp-stage'), svgHost = $('dp-svg');
  const animCanvas = $('dp-anim'), Frames = window.PulsePetFrames;
  const isEn = () => window.PulseI18n?.lang?.() === 'en';
  const L = (zh, en) => isEn() ? en : zh;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const BUILT_IN = ['squirrel', 'hamster', 'octopus'];
  const LIVE2D_FIDGET_CLIPS = ['warmup', 'armsCrossedPeek', 'sneakPhone', 'flexBicep'];
  const WORK_FIDGET_CLIPS = ['sneakPhone', 'armsCrossedPeek', 'warmup', 'flexBicep'];
  const WORK_FIDGET_BASE_CLIPS = new Set(['work1', 'work2', 'think']);
  const WORK_FIDGET_MIN_MS = 45000;
  const WORK_FIDGET_MAX_MS = 90000;
  const BOTTOM_INTERACT_CLIPS = new Set([
    'chestGuard', 'chestGuardToEndure', 'chestEndure',
    'shoulderL', 'shoulderR',
    'zipperResist', 'zipperResistToReveal', 'zipperReveal',
    'headPat',
    'workIn', 'workOut', 'workToThink', 'thinkToWork', 'thinkOut',
    'workError', 'workWait',
  ]);
  const WORK_POS_CLIPS = new Set(['work1', 'work2', 'think', 'workIn', 'workOut', 'workToThink', 'thinkToWork', 'thinkOut', 'workError', 'workWait']);
  const CHEST_YIELD_MS = 15000;
  const ZIPPER_YIELD_MS = 12000;
  const KNEE_QTE_MS = 2200;

  let view = null, pack = null, deskPack = null, ctl = null, grid = null, scale = 2, pixel = 2, lastDpr = window.devicePixelRatio || 1, hovering = false, shownKey = '', loadedOutfitId = '';
  /** xf：极简模式下舞台的变换（轴 o、变换的逆矩阵），判断鼠标位置时用；平时是 null。 */
  let press = null, dragging = false, idleSec = 0, landTimer = 0, tuckTimer = 0, tapTimer = 0, peeking = false, peekUntil = 0, xf = null, customBox = null, customProfile = null, miniPetRect = null, bottomWorkBadgeLeft = false, sideWorkLayoutActive = false;
  let customColor = '', crabHint = false, deskTimer = 0, lastDeskPaintAt = 0, lastDeskSig = '', lastBadgeSig = '', badgeTooWide = '', badgeRow = false, lastHead = '', themeMetrics = null, lastCursorIn = null, lastCursorRel = null;
  const desk = Desk ? new Desk.DeskState() : null;
  const puppet = Puppet ? new Puppet.PuppetState() : null;
  const live2dView = Live2d && live2dCanvas ? new Live2d.Live2dView(live2dCanvas) : null;
  const clicks = new Pet.Clicks(300);
  const themeView = new Theme.ThemeView(svgHost);
  let spin = new Pet.Spin(), pressX = 0, pressY = 0, chestYieldUntil = 0, zipperYieldUntil = 0;
  /** 双膝跪地最高优先级锁定（仅点跪姿低位头顶原谅可解除）与单膝双击 2 秒追击窗口。 */
  let kneelLocked = false, kneeDropSide = '', kneeDropUntil = 0;
  /** 贴边时舞台换位置有 .28 秒的滑动（desk-pet.css）：滑动期间按设置的帧率推进，待机的低帧率只有四五步，看着就是跳。 */
  const GLIDE_MS = 340;
  let stagePlace = '', glideUntil = 0;
  /** 主题包：进入干活时抽一次，一个档位有好几个动画时挑哪个（同一段干活里不换）；极简模式探出来的时间（mini-peek 放够了换 mini-peek-hold）。 */
  let workSeed = 0, peekAt = 0, workFidgetNextAt = 0, workFidgetIdx = 0;

  function activeOutfitMeta(p = pack, v = view) {
    if (v && v.outfitsEnabled === false) return null;
    const oid = v?.outfit || loadedOutfitId || '';
    if (!oid || !Array.isArray(p?.outfits)) return null;
    return p.outfits.find(o => o && o.id === oid) || null;
  }
  function effectiveDesk(p = pack, v = view) {
    if (!p) return null;
    const o = activeOutfitMeta(p, v);
    if (!o?.desk) return p.desk || null;
    return { ...(p.desk || {}), ...o.desk };
  }
  function effectiveLive2d(p = pack, v = view) {
    if (!p?.live2d) return null;
    if (live2dView?.ready && live2dView.config && live2dView.packId === live2dPackId(p)) return live2dView.config;
    const o = activeOutfitMeta(p, v);
    return o?.live2dOverrides ? { ...p.live2d, ...o.live2dOverrides } : p.live2d;
  }

  function ctx(now = Date.now()) {
    // 主题包与 Live2D 的随机待机：鼠标/键盘都静止、没悬停没拖着、且当前未在键鼠互动或密码捂眼时才允许触发
    const holdMs = effectiveLive2d()?.idleDeskMs || 0;
    const deskBusy = !!desk && view?.desk === true && !view.mini && (desk.isUserActive(now, holdMs) || desk.covering);
    const theme = themed() ? themeView.theme : null;
    const fullL2d = Boolean(pack?.live2d && (pack.kind === 'live2d' || pack.live2d.mode === 'full'));
    const clipFidgets = Boolean(live2dView?.ready && LIVE2D_FIDGET_CLIPS.some(k => live2dView.hasActionClip?.(k)));
    const l2dFidgets = Boolean(pack?.live2d && (clipFidgets || pack.live2d.motions?.lookaround || pack.live2d.motions?.wave || (fullL2d && (pack?.images?.look || pack?.images?.wave))));
    const idleAnims = (!!theme?.idleAnimations.length || l2dFidgets) && !hovering && !dragging && !press && !kneelLocked;
    return { state: view.mode, phase: view.phase || null, quota: view.quota ?? 100, mood: view.mood, tasks: view.tasks, subagents: view.subagents || 0, mini: !!view.mini, fidget: !kneelLocked && !deskBusy && view.fidget && !reduced.matches && (BUILT_IN.includes(view.pet) || idleAnims), fidgetAfter: theme ? theme.timings.mouseIdleTimeout : (l2dFidgets ? 8000 : 0) };
  }

  function syncCanvasBuffers() {
    if (!view) return;
    if (custom()) {
      if (canvas.width !== 0 || canvas.height !== 0) { canvas.width = 0; canvas.height = 0; }
    } else {
      const w = Pet.W * pixel, h = Pet.H * pixel;
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    }
    if (live2dCanvas) {
      const needL2d = Boolean(live2dView && pack?.live2d);
      if (!needL2d) {
        if (live2dCanvas.width !== 0 || live2dCanvas.height !== 0) { live2dCanvas.width = 0; live2dCanvas.height = 0; }
      } else {
        const l2dPx = Math.min(20, Math.max(2, Math.round(scale * Math.max(2, window.devicePixelRatio || 1))));
        const lw = Pet.W * l2dPx, lh = Pet.H * l2dPx;
        if (live2dCanvas.width !== lw || live2dCanvas.height !== lh) { live2dCanvas.width = lw; live2dCanvas.height = lh; }
        live2dCanvas.style.width = Math.round(Pet.W * scale) + 'px';
        live2dCanvas.style.height = Math.round(Pet.H * scale) + 'px';
      }
    }
    if (deskCanvas) {
      const needNotice = Boolean(live2dNoticeText());
      const needDesk = (view.desk === true && !view.mini) || needNotice;
      if (!needDesk) {
        if (deskCanvas.width !== 0 || deskCanvas.height !== 0) { deskCanvas.width = 0; deskCanvas.height = 0; }
      } else {
        const deskPx = Math.min(20, Math.max(2, Math.round(scale * Math.max(2, window.devicePixelRatio || 1))));
        const dw = Pet.W * deskPx, dh = Pet.H * deskPx;
        if (deskCanvas.width !== dw || deskCanvas.height !== dh) { deskCanvas.width = dw; deskCanvas.height = dh; }
        deskCanvas.style.width = Math.round(Pet.W * scale) + 'px';
        deskCanvas.style.height = Math.round(Pet.H * scale) + 'px';
      }
    }
    // 动作图画布：用到时再按需分配（ensureLayerBuffer），不是自定义图片宠物时清掉
    if (!custom() || !pack) {
      for (const c of [animCanvas]) if (c && (c.width !== 0 || c.height !== 0)) { c.width = 0; c.height = 0; }
    }
  }

  /** 让动作图画布的像素尺寸跟 Live2D、键鼠桌面画布一致（舞台 Pet.W × Pet.H 格 × 设备像素倍数）。 */
  function ensureLayerBuffer(c) {
    if (!c) return false;
    const px = Math.min(20, Math.max(2, Math.round(scale * Math.max(2, window.devicePixelRatio || 1))));
    const w = Pet.W * px, h = Pet.H * px;
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; return 'resized'; }
    return true;
  }

  /*
   * 动作图逐帧播放（pet-frames.js）：按 src 缓存解出的帧，最多留 FRAME_CACHE_MAX 段（不含正在放的），换宠物时全部释放。
   * 第一次放某段动作时先用 <img> 顶上，后台解码（一段约 60–200ms）；解好就换成画布。两边的时间轴都从这段动作开始放的那一刻算，中途换过去也对得上。
   */
  const FRAME_CACHE_MAX = 4;
  const frameCache = new Map();
  let animSet = null, animKey = '', animAt = 0, imgKey = '', animTimer = 0, animSig = '';
  function framesFor(src) {
    if (!Frames || reduced.matches || !src) return null;
    const hit = frameCache.get(src);
    if (hit) { frameCache.delete(src); frameCache.set(src, hit); return hit.set; }
    const entry = { set: null };
    frameCache.set(src, entry);
    const owner = pack;
    Frames.decode(src).then(set => {
      if (frameCache.get(src) !== entry || pack !== owner) { set?.close(); return; }
      entry.set = set;
      trimFrameCache();
      if (set && view && ctl) draw(false);
    }).catch(() => undefined);
    return null;
  }
  function trimFrameCache() {
    let count = 0;
    for (const e of frameCache.values()) if (e.set) count++;
    for (const [src, e] of frameCache) {
      if (count <= FRAME_CACHE_MAX) break;
      if (!e.set || e.set === animSet) continue;
      e.set.close();
      frameCache.delete(src);
      count--;
    }
  }
  function clearFrameCache() {
    for (const e of frameCache.values()) e.set?.close();
    frameCache.clear();
    animSet = null; animKey = ''; imgKey = '';
    hideAnimCanvas();
  }
  function hideAnimCanvas() {
    animKey = ''; animSig = '';
    if (animCanvas && !animCanvas.hidden) animCanvas.hidden = true;
  }
  function paintAnim(now) {
    if (!animSet || !animCanvas || animCanvas.hidden || !animSet.frames.length) return;
    const resized = ensureLayerBuffer(animCanvas) === 'resized';
    const sample = Frames.sampleTrack(animSet.track, now - animAt, !reduced.matches);
    // 画面没变（同一帧、不在淡化）就不重画
    const sig = `${animKey}|${sample.i}|${sample.j}|${sample.mix.toFixed(3)}`;
    if (!resized && sig === animSig) return;
    animSig = sig;
    const g = animCanvas.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, animCanvas.width, animCanvas.height);
    Frames.drawSample(g, animSet, sample, { x: 0, y: 0, w: animCanvas.width, h: animCanvas.height });
  }
  /** 动作图画布的刷新循环：按当前帧率上限（wantFps）推进，不在放就停。 */
  function kickAnim() {
    if (animTimer || document.visibilityState === 'hidden') return;
    const fps = Math.max(10, Math.min(60, wantFps(Date.now())));
    animTimer = setTimeout(animTick, Math.max(8, Math.round(1000 / fps)));
  }
  function animTick() {
    animTimer = 0;
    if (document.visibilityState === 'hidden') return;
    const now = Date.now();
    let more = false;
    if (animSet && animCanvas && !animCanvas.hidden) { paintAnim(now); more = true; }
    if (more) kickAnim();
  }
  function size() {
    scale = view.scale;
    lastDpr = window.devicePixelRatio || 1;
    pixel = Math.min(20, Math.max(1, Math.round(scale * lastDpr)));
    const sw = Math.round(Pet.W * scale), sh = Math.round(Pet.H * scale);
    stage.style.minWidth = sw + 'px';
    stage.style.minHeight = sh + 'px';
    syncCanvasBuffers();
    for (const node of [canvas, img, animCanvas]) if (node) { node.style.width = sw + 'px'; node.style.height = sh + 'px'; }
    if (live2dCanvas) { live2dCanvas.style.width = sw + 'px'; live2dCanvas.style.height = sh + 'px'; }
    themeView.layout(sw, sh, scale);
    themeMetrics = null;
    lastDeskSig = '';
    hint.style.bottom = sh + (scale <= 1.25 ? 3 : 2) + 'px';
    // 离身体太近角度乱跳、太远就不算绕着它转了：按放大倍数算
    spin = new Pet.Spin({ minR: 12 * scale, maxR: 160 * scale });
  }

  /** 宠物身体占的格子 [左, 上, 右, 下]：内置的写在 pet-engine.js；主题包按 layout.contentBox；图片/Live2D 宠物按 idle/preview 不透明范围量（Live2D 无预览图时按全身高兜底）。 */
  function bodyBox() {
    if (themed()) return themeView.bodyCells();
    if (custom()) return customBox || (pack?.live2d ? [18, 4, 53, 55] : [18, 20, 53, 55]);
    return Pet.BODY[view.pet];
  }
  /** Live2D 模型是否原生支持左右贴边探头（不走 CSS scaleX(-1) 镜像左贴边，避免不对称衣装反色与头眼朝向打架）。 */
  function usesNativeLive2dPeek() {
    if (!view || !custom() || themed() || !pack?.live2d || !live2dView?.ready) return false;
    return Boolean(live2dView.supportsNativePeek?.());
  }
  /** Live2D 模型是否为专属贴边活头探头（0° 垂直贴齐屏幕边缘，禁用 CSS rotate(±10°/±18°)）。 */
  function usesBespokeLive2dEdgePeek() {
    if (!view || !custom() || themed() || !pack?.live2d || !live2dView?.ready) return false;
    return Boolean(live2dView.supportsBespokeEdgePeek?.());
  }
  /** 从主题包（如 Clawd 珊瑚橙小螃蟹）或自定义图片里提取主色，让前景小爪/小钳子自然融入。 */
  function samplePackColor() {
    customColor = '';
    crabHint = /clawd|crab|螃蟹/i.test(pack?.name || pack?.theme?.name || '');
    if (!pack) return;
    if (pack.kind === 'theme' && pack.files) {
      const idleFile = pack.theme?.states?.idle?.[0];
      const svg = (idleFile && pack.files[idleFile]?.svg) || Object.values(pack.files).find(f => f?.svg)?.svg || '';
      if (svg) {
        // 挑出现最多的非黑白灰填充色（小螃蟹 #D97757 / #DE7356 等会自然胜出）
        const counts = new Map();
        const re = /fill\s*[:=]\s*["']?(#[0-9a-f]{3,6}|rgb\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*\))/gi;
        let m;
        while ((m = re.exec(svg))) {
          const col = m[1].toLowerCase();
          const rgb = col.startsWith('#')
            ? (col.length === 4 ? [parseInt(col[1] + col[1], 16), parseInt(col[2] + col[2], 16), parseInt(col[3] + col[3], 16)] : [parseInt(col.slice(1, 3), 16), parseInt(col.slice(3, 5), 16), parseInt(col.slice(5, 7), 16)])
            : col.match(/\d+/g).map(Number);
          if (!rgb || rgb.length < 3) continue;
          const max = Math.max(rgb[0], rgb[1], rgb[2]), min = Math.min(rgb[0], rgb[1], rgb[2]);
          if (max < 45 || (min > 215 && max - min < 20) || (max - min < 14 && max < 90)) continue;
          counts.set(col, (counts.get(col) || 0) + 1);
        }
        let best = '', bestN = 0;
        for (const [col, n] of counts) if (n > bestN) { best = col; bestN = n; }
        if (best) customColor = best;
      }
      return;
    }
  }

  function live2dPackId(p = pack) {
    return p?.id || (view && !BUILT_IN.includes(view.pet) ? view.pet : '');
  }

  function loadLive2dForPack(targetPack, opts = {}) {
    if (!live2dView) return;
    if (!targetPack?.live2d) {
      loadedOutfitId = '';
      live2dView.unload();
      return;
    }
    const id = live2dPackId(targetPack);
    if (!id || !api.live2dData) return;
    const outfitId = typeof opts.outfitId === 'string'
      ? opts.outfitId
      : (typeof targetPack.activeOutfit === 'string' ? targetPack.activeOutfit : (view?.outfit || ''));
    const hotSwap = Boolean(opts.hotSwap);
    loadedOutfitId = outfitId;
    if (view) syncCanvasBuffers();
    live2dView.load(id, targetPack.live2d, {
      outfitId,
      hotSwap,
      fetchCore: (pid) => api.live2dCoreScript?.(pid),
      fetchBundle: (pid, oid, fetchOpts) => api.live2dData(pid, oid || undefined, fetchOpts),
      fetchClip: (pid, relPath, oid) => api.live2dClip?.(pid, relPath, oid || undefined),
      onClipFrame: () => {
        if (pack !== targetPack || !view || !ctl) return;
        tune();
        if ((edgeOf() === 'bottom' && view.mode === 'work') || wantsSideWorkLayout() !== sideWorkLayoutActive) layout();
        draw(false);
      },
      onStatus: () => {
        if (pack !== targetPack) return;
        lastDeskSig = '';
        if (ctl?.action && live2dView.ready && live2dView.disabledActions?.has(ctl.action)) {
          ctl.action = null; ctl.at = 0;
        }
        if (kneelLocked && live2dView.ready && !live2dView.hasActionClip?.('kneelApologize')) {
          kneelLocked = false; kneeDropSide = ''; kneeDropUntil = 0;
          if (ctl?.action === 'kneelApologize') { ctl.action = null; ctl.at = 0; }
        }
        tune();
        if (view) syncCanvasBuffers();
        if (view && ctl) {
          // 首次就绪切入原生左贴边/专属 0° 贴边探头时，避免从加载占位态的 scaleX(-1) 或 rotate() 经由 CSS transition 压扁翻转
          const skipFlipAnim = Boolean(view.mini && (
            (edgeOf() === 'left' && usesNativeLive2dPeek() && stage.style.transform.includes('scaleX(-1)'))
            || ((edgeOf() === 'left' || edgeOf() === 'right') && usesBespokeLive2dEdgePeek() && stage.style.transform.includes('rotate('))
          ));
          if (skipFlipAnim) stage.style.transition = 'none';
          layout();
          if (skipFlipAnim) { void stage.offsetWidth; stage.style.transition = ''; }
          draw(true);
          if (live2dView.ready && !reduced.matches) wakeDeskAnim();
        }
      },
    }).then((ok) => {
      // 选中的服装已被删除或损坏时，静默回退到该宠物默认外观
      if (!ok && outfitId && pack === targetPack && loadedOutfitId === outfitId) {
        loadLive2dForPack(targetPack, { outfitId: '', hotSwap: Boolean(live2dView.ready) });
      }
    }).catch(() => undefined);
  }

  /** 换了自定义宠物：主题包交给 pet-theme.js，Live2D 交给 pet-live2d.js（按需异步加载 .moc3 与贴图）。 */
  function setPack(next, initialOutfit) {
    const prevId = live2dPackId(pack);
    const nextId = live2dPackId(next);
    const sameLive2dMetaRefresh = Boolean(pack?.live2d && next?.live2d && prevId && prevId === nextId);
    pack = next; shownKey = ''; themeMetrics = null; lastDeskSig = ''; chestYieldUntil = 0; zipperYieldUntil = 0;
    const outfitId = typeof initialOutfit === 'string'
      ? initialOutfit
      : (typeof next?.activeOutfit === 'string' ? next.activeOutfit : (sameLive2dMetaRefresh ? loadedOutfitId : ''));
    if (sameLive2dMetaRefresh && outfitId === loadedOutfitId && live2dView?.ready) {
      tune();
      layout();
      return;
    }
    kneelLocked = false; kneeDropSide = ''; kneeDropUntil = 0; workFidgetNextAt = 0;
    clearFrameCache();
    puppet?.reset();
    restoreThemeHands();
    themeView.load(pack);
    loadLive2dForPack(pack, { outfitId, hotSwap: sameLive2dMetaRefresh });
    samplePackColor();
    tune();
    measurePack();
    if (view) syncCanvasBuffers();
    layout();
  }
  /** 主题包宠物：动作时长按主题写的，随机小动作换成主题的随机待机（轮着放，两次之间隔 10～30 秒）。 */
  function tune() {
    if (!ctl) return;
    const theme = view && custom() && themeView.ready ? themeView.theme : null;
    const l2dMotions = !theme && view && custom() ? pack?.live2d?.motions : null;
    const fullL2d = Boolean(!theme && view && custom() && pack?.live2d && (pack.kind === 'live2d' || pack.live2d.mode === 'full'));
    const l2dNative = Boolean(!theme && view && custom() && live2dView?.ready && live2dView.hasNativeActions?.());
    const l2dClipFidgets = !theme && view && custom() && live2dView?.ready
      ? LIVE2D_FIDGET_CLIPS.filter(k => live2dView.hasActionClip?.(k))
      : [];
    const l2dBaseFidgets = (l2dMotions || fullL2d)
      ? ['lookaround', 'wave'].filter(k => Boolean(l2dNative || l2dMotions?.[k] || (fullL2d && pack?.images?.[k === 'lookaround' ? 'look' : k])))
      : [];
    const l2dFidgetList = [...l2dClipFidgets, ...l2dBaseFidgets];
    const clipDurs = {};
    if (!theme && live2dView?.ready && typeof live2dView.actionClipDurations === 'function') {
      const edge = view ? edgeOf() : '';
      for (const [k, ms] of Object.entries(live2dView.actionClipDurations())) {
        // 贴边时有些动作不放片段、走模型原生动作：按原生时长算，用片段时长会在半路切断
        if (edge && Pet.durOf('squirrel', k) && !live2dView.playsActionClip(k, edge, view.mode === 'work')) continue;
        if (Number.isFinite(ms) && ms > 0) clipDurs[k] = Math.max(6, Math.ceil(ms / 100) + 1);
      }
      if (live2dView.hasActionClip?.('kneelApologize')) clipDurs.kneelApologize = Infinity;
    }
    ctl.dur = theme ? Theme.durations(theme) : clipDurs;
    ctl.fidgets = theme ? theme.idleAnimations.map((_, i) => 'idle:' + i) : (l2dFidgetList.length ? l2dFidgetList : null);
    ctl.fidgetGap = theme ? [100, 300] : (l2dFidgetList.length ? [160, 360] : [200, 600]);
  }
  function measurePack() {
    customBox = null;
    customProfile = null;
    const src = pack?.images?.idle;
    if (!src || pack.kind === 'theme') return;
    const probe = new Image();
    probe.onload = () => {
      if (pack?.images?.idle !== src || !probe.naturalWidth) return;
      const c = document.createElement('canvas');
      c.width = probe.naturalWidth; c.height = probe.naturalHeight;
      const g = c.getContext('2d');
      g.drawImage(probe, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height).data;
      let x0 = c.width, y0 = c.height, x1 = -1, y1 = -1;
      const rowMin = new Int32Array(c.height).fill(c.width);
      const rowMax = new Int32Array(c.height).fill(-1);
      for (let i = 3; i < d.length; i += 4) if (d[i] > 16) {
        const p = (i - 3) / 4, x = p % c.width, y = Math.floor(p / c.width);
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (x < rowMin[y]) rowMin[y] = x;
        if (x > rowMax[y]) rowMax[y] = x;
      }
      if (x1 < 0) return;
      // 图片按 object-fit: contain 贴底居中放进 Pet.W × Pet.H 格的框里
      const k = Math.min(Pet.W / c.width, Pet.H / c.height), ox = (Pet.W - c.width * k) / 2, oy = Pet.H - c.height * k;
      customBox = [ox + x0 * k, oy + y0 * k, ox + (x1 + 1) * k - 1, oy + (y1 + 1) * k - 1];
      // 记录最多 24 条垂直切层的真实左右轮廓，供贴边探头按真实头肩轮廓算探出深度（不被头顶空白角吃掉）
      const spanY = Math.max(1, y1 - y0 + 1), bands = Math.min(24, spanY), profile = [];
      for (let b = 0; b < bands; b++) {
        const sy = y0 + Math.floor(b * spanY / bands), ey = Math.max(sy, y0 + Math.floor((b + 1) * spanY / bands) - 1);
        let bMin = c.width, bMax = -1;
        for (let y = sy; y <= ey; y++) {
          if (rowMin[y] < bMin) bMin = rowMin[y];
          if (rowMax[y] > bMax) bMax = rowMax[y];
        }
        if (bMax >= 0) profile.push({ y: oy + sy * k, y2: oy + (ey + 1) * k, x0: ox + bMin * k, x1: ox + (bMax + 1) * k });
      }
      customProfile = profile.length ? profile : null;
      // 顺手提取自定义图片的平均主色给小爪配色
      let sr = 0, sg = 0, sb = 0, sn = 0;
      for (let i = 0; i < d.length; i += 16) {
        if (d[i + 3] < 120) continue;
        const max = Math.max(d[i], d[i + 1], d[i + 2]), min = Math.min(d[i], d[i + 1], d[i + 2]);
        if (max < 40 || (min > 220 && max - min < 20)) continue;
        sr += d[i]; sg += d[i + 1]; sb += d[i + 2]; sn++;
      }
      if (sn > 0) customColor = `rgb(${Math.round(sr / sn)},${Math.round(sg / sn)},${Math.round(sb / sn)})`;
      layout();
      if (view && ctl) draw(true);
    };
    probe.src = src;
  }

  /** 贴底边（任务栏）当前是否应锁定在悬空电脑工作高度（含工作循环、底边互动、收放笔电桥梁及出错/等待举牌）。 */
  function wantsBottomWorkLayout() {
    if (edgeOf() !== 'bottom' || !live2dView?.ready) return false;
    const curAct = ctl?.action || '';
    const liveAct = live2dView.activeClipInfo?.()?.action || '';
    return Boolean(
      (view.mode === 'work' && live2dView.hasWorkStateClip?.() && (!curAct || live2dView.allowsBottomActionClip?.(curAct)))
      || (WORK_POS_CLIPS.has(curAct) && live2dView.hasActionClip?.(curAct))
      || (WORK_POS_CLIPS.has(liveAct) && live2dView.hasActionClip?.(liveAct))
      || live2dView.isWorkLaptopActive?.()
    );
  }
  /** 贴左右屏边时当前是否应展开完整工作态（完整展示人物、悬空笔记本与红叉/黄问号等状态信号，零裁边、不镜像、不自动藏回门框）。 */
  function wantsSideWorkLayout() {
    const edge = edgeOf();
    if ((edge !== 'left' && edge !== 'right') || !live2dView?.ready) return false;
    const curAct = ctl?.action || '';
    const liveAct = live2dView.activeClipInfo?.()?.action || '';
    return Boolean(
      (view.mode === 'work' && live2dView.hasWorkStateClip?.())
      || (WORK_POS_CLIPS.has(curAct) && live2dView.hasActionClip?.(curAct))
      || (WORK_POS_CLIPS.has(liveAct) && live2dView.hasActionClip?.(liveAct))
      || live2dView.isWorkLaptopActive?.()
    );
  }
  /** 筛选当前工作态下具备 keepsWorkLaptop=true 直达过渡的摸鱼彩蛋候选动作。 */
  function workFidgetCandidates(fromWorkClip) {
    if (!fromWorkClip || !WORK_FIDGET_BASE_CLIPS.has(fromWorkClip) || !live2dView?.ready) return [];
    const out = [];
    for (const k of WORK_FIDGET_CLIPS) {
      if (!live2dView.hasActionClip?.(k)) continue;
      const tr = live2dView.resolveDirectTransition?.(fromWorkClip, k);
      if (tr && tr.keepsWorkLaptop) out.push(k);
    }
    return out;
  }
  /** 持续工作态低频摸鱼彩蛋（45~90 秒一次）：仅在存在 keepsWorkLaptop=true 直达过渡时触发，全程保留悬空笔电并无缝回到工作循环。 */
  function stepWorkFidget(now, deskUserActive) {
    const edge = edgeOf();
    const allowLayout = !view?.mini || wantsSideWorkLayout();
    const eligible = Boolean(
      view && ctl && custom() && !themed() && live2dView?.ready
      && view.mode === 'work' && !view.asking
      && view.fidget && !reduced.matches
      && !kneelLocked && !hovering && !dragging && !press && !deskUserActive
      && allowLayout && edge !== 'bottom' && edge !== 'top'
      && !ctl.action && !ctl.queue.length
      && !live2dView.isClipPending?.(),
    );
    if (!eligible) {
      workFidgetNextAt = 0;
      return '';
    }
    const ci = live2dView.activeClipInfo?.();
    const fromWork = (ci && !ci.bridge && !ci.windDown && WORK_FIDGET_BASE_CLIPS.has(ci.action)) ? ci.action : '';
    const candidates = workFidgetCandidates(fromWork);
    if (!candidates.length) {
      workFidgetNextAt = 0;
      return '';
    }
    if (!workFidgetNextAt) {
      workFidgetNextAt = now + WORK_FIDGET_MIN_MS + Math.floor(Math.random() * (WORK_FIDGET_MAX_MS - WORK_FIDGET_MIN_MS + 1));
      return '';
    }
    if (now < workFidgetNextAt) return '';
    const pick = candidates[workFidgetIdx++ % candidates.length];
    workFidgetNextAt = 0;
    ctl.trigger(pick);
    return pick;
  }
  /** 挂载 sleepOut 时把从深睡惊醒的 startle+wake 转为无缝 sleepOut（揉眼起身）队列，避免双重揉眼或跳回站姿。 */
  function runWithSleepOutWake(fn) {
    const wasAsleep = Boolean(ctl && ctl.drowse === 'asleep');
    const canSleepOut = Boolean(wasAsleep && !view?.mini && live2dView?.ready && live2dView.hasActionClip?.('sleepOut') && live2dView._poseAnchor === '18');
    fn();
    if (canSleepOut && ctl && ctl.drowse === 'awake' && ctl.action === 'startle' && ctl.queue[0] === 'wake') {
      ctl.queue = [];
      ctl.trigger('wake');
    }
  }
  /** 极简模式贴哪条边（不在极简模式返回 ''）。 */
  function edgeOf() { return view?.mini ? view.mini.edge || 'right' : ''; }
  /** 宠物包可以把鼠标放到画面左侧（desk.mouseSide）；每帧推进桌面状态前同步一次。 */
  function syncMouseSide() {
    if (!desk || !view) return;
    const side = custom() && !themed() ? effectiveDesk()?.mouseSide : '';
    desk.mouseSide = Desk.normMouseSide ? Desk.normMouseSide(side) : 'right';
  }

  /** 沿给定倾角算真实轮廓离轴 o 最远能探出多少（像素）：有 customProfile 时按真实头肩轮廓算，没有则回落到外接矩形顶角。 */
  function silhouetteReach(side, o, width, height, rad) {
    const cos = Math.cos(rad), sin = Math.sin(rad);
    if (custom() && !themed() && customProfile?.length) {
      let best = 0;
      for (const seg of customProfile) {
        const dy = Math.max(0, o.y - seg.y * scale);
        const dx = side === 'left' ? Math.max(0, seg.x1 * scale - o.x) : Math.max(0, o.x - seg.x0 * scale);
        const r = dx * cos + dy * sin;
        if (r > best) best = r;
      }
      if (best > 0) return best;
    }
    return width / 2 * cos + height * sin;
  }

  /** 贴边标签的两种样子：竖排放在宠物旁边，或横成一行放在头外侧的空地。 */
  function setBadgeRow(on) {
    badgeRow = on;
    document.body.dataset.badge = on ? 'row' : '';
    renderBadge();
  }
  /**
   * 贴边时把标签摆在宠物旁边（水平、不出窗口）。旁边放不下，或贴左右边展开工作时，横成一行放到头顶（贴上边倒挂着，头在下面，就放头的下面）。
   * 每次都先按竖排量，内容变短了会自己回到旁边。
   */
  function positionMiniBadge() {
    if (!badge || !view?.mini || badge.hidden) return;
    const edge = edgeOf();
    const W = window.innerWidth, H = window.innerHeight;
    const padX = 4, padY = 2, gap = scale <= 1.25 ? 6 : 8;
    const pr = miniPetRect || { x0: W / 2 - 20, y0: 0, x1: W / 2 + 20, y1: H };
    const onLeft = edge === 'right' || (edge === 'bottom' && bottomWorkBadgeLeft);
    const room = (onLeft ? pr.x0 : W - pr.x1) - gap - padX;
    setBadgeRow(sideWorkLayoutActive);
    if (!badgeRow && badge.offsetWidth > room) setBadgeRow(true);
    const bw = badge.offsetWidth || 68, bh = badge.offsetHeight || 20;
    let bx, by;
    if (badgeRow) {
      const sw = Pet.W * scale;
      const middle = sideWorkLayoutActive ? (edge === 'left' ? 0 : Math.max(0, W - sw)) + sw / 2 : (pr.x0 + pr.x1) / 2;
      bx = middle - bw / 2;
      by = edge === 'top' ? pr.y1 + 4 : (edge === 'bottom' ? pr.y0 : H - Pet.H * scale) - bh - 4;
    } else {
      bx = onLeft ? pr.x0 - gap - bw : pr.x1 + gap;
      by = edge === 'top' ? 4 : H - bh - (scale <= 1.25 ? 4 : 6);
    }
    bx = Math.round(Math.max(padX, Math.min(W - bw - padX, bx)));
    by = Math.round(Math.max(padY, Math.min(H - bh - padY, by)));
    badge.style.left = bx + 'px';
    badge.style.top = by + 'px';
    badge.style.right = 'auto';
    badge.style.bottom = 'auto';
  }

  /** 告诉主进程头顶在窗口里的哪儿（往上多让一格，头发会轻轻晃）：气泡的尾巴停在它上面。贴上边倒挂着，没有头顶。 */
  function reportHead() {
    if (!view) return;
    const edge = edgeOf(), pr = view?.mini ? miniPetRect : null;
    const x = pr ? (pr.x0 + pr.x1) / 2 : window.innerWidth / 2;
    const y = edge === 'bottom' && pr ? pr.y0 - scale : window.innerHeight - (Pet.H - bodyBox()[1] + 1) * scale;
    const head = edge === 'top' ? [null, null] : [Math.round(x), Math.round(y)];
    if (head.join() === lastHead) return;
    lastHead = head.join();
    api.head?.(...head);
  }

  /**
   * 摆宠物：平时在窗口底边中间。极简模式像躲在屏幕边后面探头，窗口外的部分本来就看不见；鼠标移上来换成 peek 的姿势，探得更出来。
   * - 右边：以身体的脚底中点为轴往左歪 tilt 度，头先探出来，探出屏幕的宽度是身宽的 show 倍（矮胖的、高瘦的都探出差不多的比例）。
   *   主题包写了极简动画的不歪：动画自己画好了探头的样子，按主题写的比例藏进屏幕、探出来（ThemeView.miniLeft）。
   * - 左边：原生支持左右探头的 Live2D 直接正向轻倾（+tilt）探出不镜像；其余宠物把右边的样子整个左右翻过来（以窗口中线为镜子）。
   * - 下边：脚底沉到窗口底边下面，只冒出身高的 show 倍。
   * - 上边：倒挂金钩——绕脚底中点转 180 度，脚勾在窗口顶边上面，头朝下露出身高的 show 倍；样式表让它绕脚荡来荡去。
   * 算好的变换记在 xf 里，判断鼠标在不在宠物身上时反着变回去。
   */
  function layout() {
    const mini = view?.mini, edge = edgeOf();
    const nativePeek = (edge === 'left' || edge === 'right') && usesNativeLive2dPeek();
    const bespokeEdgePeek = (edge === 'left' || edge === 'right') && usesBespokeLive2dEdgePeek()
      ? (live2dView.edgePeekLayout?.() || null)
      : null;
    const compact = scale <= 1.25;
    themeMetrics = null;
    lastDeskSig = '';
    document.body.classList.toggle('mini', !!mini);
    document.body.dataset.edge = edge;
    document.body.dataset.compact = compact ? '1' : '0';
    stage.dataset.mini = mini ? (peeking ? 'peek' : 'tuck') : '';
    hint.style.bottom = Math.round(Pet.H * scale) + (compact ? 3 : 2) + 'px';
    if (!mini) {
      xf = null;
      stagePlace = '';
      miniPetRect = null;
      bottomWorkBadgeLeft = false;
      sideWorkLayoutActive = false;
      badgeRow = false;
      document.body.dataset.badge = '';
      stage.dataset.sideWork = '';
      if (badge && badge.parentElement !== stage) stage.appendChild(badge);
      if (badge) { badge.style.left = ''; badge.style.right = ''; badge.style.top = ''; badge.style.bottom = ''; }
      stage.style.left = ''; stage.style.top = ''; stage.style.bottom = ''; stage.style.transform = ''; stage.style.transformOrigin = '';
      reportHead();
      return;
    }
    const W = window.innerWidth, H = window.innerHeight, pose = peeking ? mini.peek : mini.tuck;
    let left, top = null, transform = '', o, petRect = null;
    bottomWorkBadgeLeft = false;
    sideWorkLayoutActive = false;
    const own = (edge === 'left' || edge === 'right') && themed() ? themeView.miniLeft(W, peeking) : null;
    if (own != null) {
      left = own;
      o = { x: Pet.W * scale / 2, y: Pet.H * scale };
      if (edge === 'left') { left = W - left - 2 * o.x; transform = 'scaleX(-1)'; }
      const [tx0, ty0, tx1] = themeView.bodyCells();
      const visW = Math.max(16, (tx1 - tx0 + 1) * scale * (peeking ? 0.85 : 0.6));
      petRect = edge === 'left'
        ? { x0: 0, y0: H - (Pet.H - ty0) * scale, x1: Math.min(W, visW), y1: H }
        : { x0: Math.max(0, W - visW), y0: H - (Pet.H - ty0) * scale, x1: W, y1: H };
    } else {
      const [x0, y0, x1, y1] = bodyBox();
      const width = (x1 - x0 + 1) * scale, height = (y1 - y0 + 1) * scale, a = pose.tilt * Math.PI / 180;
      o = { x: (x0 + x1 + 1) / 2 * scale, y: (y1 + 1) * scale };
      if (edge === 'top' || edge === 'bottom') {
        left = W / 2 - o.x;
        // 贴底边（任务栏）进入带悬空电脑的工作态（含期间触发的底边互动、收放笔电桥梁及出错/等待举牌）时：保持笔电高度稳锁齐平任务栏上沿，零垂直跳动
        const curAct = ctl?.action || '';
        const liveAct = live2dView?.activeClipInfo?.()?.action || '';
        const keepBottomWork = wantsBottomWorkLayout();
        const workBottomShow = (keepBottomWork && typeof live2dView.workClipBottomShow === 'function')
          ? live2dView.workClipBottomShow({ action: curAct || liveAct, phase: view.phase || '', tasks: view.tasks || 0, subagents: view.subagents || 0 })
          : 0;
        const effShow = workBottomShow > 0 ? workBottomShow : pose.show;
        if (workBottomShow > 0) bottomWorkBadgeLeft = true;
        // 脚底（轴）在窗口里的高度：下边沉到窗口底下 (1 - show) 个身高；上边吊在窗口顶上面这么多，身子倒过来往下垂
        const hidden = height * (1 - effShow);
        top = (edge === 'bottom' ? H + hidden : -hidden) - o.y;
        if (edge === 'top') transform = 'rotate(180deg)';
        // 提示条：下边的紧挨着冒出来的头顶（悬停不蹦所以直接按 effShow 定位），上边的放到窗口最下面（倒挂着的头下面）
        hint.style.bottom = (edge === 'bottom' ? Math.round(height * effShow) + 6 : 2) + 'px';
        let upperHalf = width / 2;
        if (custom() && !themed() && customProfile?.length) {
          const visBottomCell = y0 + (y1 - y0 + 1) * Math.min(1, effShow + 0.05);
          let uMax = 0;
          for (const seg of customProfile) {
            if (seg.y <= visBottomCell) uMax = Math.max(uMax, Math.abs(seg.x1 * scale - o.x), Math.abs(o.x - seg.x0 * scale));
          }
          if (uMax > 0) upperHalf = uMax;
        }
        const visH = Math.min(H, height * effShow);
        petRect = edge === 'top'
          ? { x0: W / 2 - upperHalf, y0: 0, x1: W / 2 + upperHalf, y1: visH }
          : { x0: W / 2 - upperHalf, y0: Math.max(0, H - visH), x1: W / 2 + upperHalf, y1: H };
      } else if (wantsSideWorkLayout()) {
        // 贴左右屏边进入工作态：整块 72×56 舞台零旋转、零镜像完整停靠在窗口安全区内，保证人物与右侧悬空电脑/红叉/黄问号 100% 完整可见、零裁边
        sideWorkLayoutActive = true;
        const sw = Pet.W * scale;
        const workMaxX = Math.max(x1 + 1, 61.5) * scale;
        left = edge === 'left' ? 0 : Math.max(0, W - sw);
        transform = '';
        petRect = {
          x0: Math.max(0, left + x0 * scale),
          y0: Math.max(0, H - height),
          x1: Math.min(W, left + workMaxX),
          y1: H,
        };
      } else if (bespokeEdgePeek) {
        // Live2D 专属活头贴边探头：0° 垂直贴齐屏幕左/右边（禁用 rotate(±10°/±18°)），精准将抓边接触线锁在屏幕边界
        const sw = Pet.W * scale;
        const tuckFrac = (edge === 'left' ? bespokeEdgePeek.tuckFracLeft : bespokeEdgePeek.tuckFracRight) ?? bespokeEdgePeek.tuckFrac;
        const shift = peeking ? 0 : tuckFrac * sw;
        const visW = Math.max(16, bespokeEdgePeek.bodySpanFrac * sw - shift);
        if (edge === 'left') {
          left = -(bespokeEdgePeek.leftContactFrac * sw + shift);
          transform = '';
          petRect = { x0: 0, y0: Math.max(0, H - height), x1: Math.min(W, visW), y1: H };
        } else {
          left = W - bespokeEdgePeek.rightContactFrac * sw + shift;
          transform = '';
          petRect = { x0: Math.max(0, W - visW), y0: Math.max(0, H - height), x1: W, y1: H };
        }
      } else if (edge === 'left' && nativePeek) {
        // Live2D 原生左贴边探头：不镜像画布，正向顺时针轻倾 (+tilt) 从左侧探入
        const reach = silhouetteReach('left', o, width, height, a);
        const protrude = width * pose.show;
        left = -reach + protrude - o.x;
        transform = `rotate(${pose.tilt}deg)`;
        petRect = { x0: 0, y0: Math.max(0, H - height), x1: Math.min(W, protrude), y1: H };
      } else {
        // 右边（或无原生探头的左贴边先按右边算再镜像）：以脚底中点为轴往屏幕内轻倾
        const reach = silhouetteReach('right', o, width, height, a);
        const protrude = width * pose.show;
        left = W + reach - protrude - o.x;
        transform = `rotate(${-pose.tilt}deg)`;
        if (edge === 'left') {
          left = W - left - 2 * o.x;
          transform = ('scaleX(-1) ' + transform).trim();
          petRect = { x0: 0, y0: Math.max(0, H - height), x1: Math.min(W, protrude), y1: H };
        } else {
          petRect = { x0: Math.max(0, W - protrude), y0: Math.max(0, H - height), x1: W, y1: H };
        }
      }
    }
    xf = { o, inverse: (transform ? new DOMMatrix(transform) : new DOMMatrix()).inverse() };
    miniPetRect = petRect;
    const place = `${Math.round(left)}|${top == null ? '' : Math.round(top)}|${transform}`;
    if (place !== stagePlace) { stagePlace = place; glideUntil = Date.now() + GLIDE_MS; }
    stage.style.transformOrigin = `${o.x}px ${o.y}px`;
    stage.style.left = Math.round(left) + 'px';
    stage.style.top = top == null ? '' : Math.round(top) + 'px';
    stage.style.bottom = top == null ? '' : 'auto';
    // transform 要写 none：样式表里平时是 translateX(-50%) 居中
    stage.style.transform = transform || 'none';
    stage.dataset.sideWork = sideWorkLayoutActive ? '1' : '';
    if (badge && badge.parentElement !== document.body) document.body.appendChild(badge);
    positionMiniBadge();
    reportHead();
    ensureFrameCap();
    retuneFrameCap();
  }
  /** 极简模式下探出来；ms 毫秒后自己缩回去（气泡开着，或非底边时鼠标还在上面就不缩）。不给 ms 等鼠标移开或气泡关闭。 */
  function peek(on, ms = 0) {
    clearTimeout(tuckTimer); tuckTimer = 0;
    peekUntil = on && ms ? Date.now() + ms : 0;
    if (on && ms) tuckTimer = setTimeout(() => peek((edgeOf() !== 'bottom' && hovering) || document.body.classList.contains('talking')), ms);
    if (peeking === on) return;
    peeking = on; peekAt = on ? Date.now() : 0;
    // 主题包的极简动画、带原生左右探头的 Live2D、以及贴底边正在用悬空电脑工作的 Live2D 自己保持当前状态，不再触发站姿 wave 防止切回站立手臂或收走电脑
    const edge = edgeOf();
    const nativeEdgePeek = (edge === 'left' || edge === 'right') && usesNativeLive2dPeek();
    const edgeWorkClip = (edge === 'bottom' || edge === 'left' || edge === 'right')
      && (view?.mode === 'work' || wantsSideWorkLayout() || wantsBottomWorkLayout())
      && live2dView?.ready && Boolean(live2dView.hasWorkStateClip?.());
    if (on && view?.mini && ctl && !ctl.action && !themeMini() && !nativeEdgePeek && !edgeWorkClip) ctl.trigger('wave');
    layout();
    draw();
  }
  /** 主题包自己的极简动画是照「从左右边探头」画的：只有贴左右边时用，贴上下边照平时的动画、和内置宠物一样摆。 */
  function themeMini() { const edge = edgeOf(); return (edge === 'left' || edge === 'right') && themed() && !!themeView.theme.miniMode; }

  function custom() { return !BUILT_IN.includes(view.pet); }
  function themed() { return custom() && themeView.ready; }
  /** 自定义宠物：按动作和状态挑一张图，没有的用 idle。 */
  function imageKey() {
    const has = key => !!pack?.images?.[key];
    const pick = (...keys) => keys.find(has) || 'idle';
    const action = ctl.action, state = ctl.stateOf(ctx());
    if (action === 'drag') return pick('drag', 'startle');
    if (action === 'startle') return pick('startle');
    if (action === 'dizzy') return pick('dizzy', 'startle');
    if (action === 'poke') return pick('poke', 'startle');
    if (action === 'celebrate' || action === 'restock') return pick('celebrate');
    if (action === 'wave') return pick('wave');
    if (action === 'lookaround') return pick('look');
    if (state === 'sleep' || action === 'flop') return pick('sleep');
    if (state === 'doze' || action === 'yawn') return pick('doze', 'sleep');
    if ((edgeOf() === 'left' || edgeOf() === 'right') && has('peek')) return 'peek';
    if (view.mood === 'empty') return pick('empty', 'tight');
    if (view.mode === 'work') return view.phase === 'thinking' ? pick('think', 'work') : pick('work');
    // 额度紧张：和内置宠物一样，平时照常待着，隔一阵紧张一下（ctl.nervous，两三秒）才换成 tight 图，不一直冒汗
    if (view.mood === 'tight' && ctl.nervous) return pick('tight');
    return 'idle';
  }

  /** 方案 A 融合：计算当前帧键鼠桌面是否显示、是否切到清爽站姿，以及前景是否接管双手（非站姿/随机待机时保留键鼠并自动隐藏接管手，杜绝悬空手）。 */
  function deskMode(now = Date.now()) {
    if (!Desk || !desk || !deskCanvas || !view || view.desk !== true || view.mini || dragging) {
      return { show: false, poseIdle: false, hands: false, aiBadge: false, state: 'hidden' };
    }
    const baseState = ctl ? ctl.stateOf(ctx(now)) : view.mode;
    const action = ctl?.action || null;
    const idleHoldMs = effectiveLive2d()?.idleDeskMs || 0;
    // 睡着、打盹或正在做强覆盖动作（拖拽/庆祝/出错/挥手/转晕等）时暂不遮挡；双姿态 Live2D 在点击触发戳/张望/挥手/落地时同样切回全身展示
    const fullL2dActions = Boolean(pack?.live2d && (pack.kind === 'live2d' || pack.live2d.mode === 'full') && live2dView?.ready && live2dView.hasNativeActions?.());
    const hasActionClip = Boolean(action && live2dView?.ready && live2dView.hasActionClip?.(action));
    const fullReaction = (idleHoldMs > 0 || fullL2dActions) && (action === 'poke' || action === 'lookaround' || action === 'wave' || action === 'land' || action === 'chestGuard' || action === 'chestGuardToEndure' || action === 'chestEndure' || action === 'shoulderL' || action === 'shoulderR' || action === 'groinGuard' || action === 'kneeDropL' || action === 'kneeDropR' || action === 'kneeDropLToApologize' || action === 'kneeDropRToApologize' || action === 'kneelApologize' || action === 'kneelForgive' || action === 'zipperResist' || action === 'zipperResistToReveal' || action === 'zipperReveal' || action === 'headPat' || action === 'flexBicep' || action === 'workError' || action === 'workWait' || action === 'sleepIn' || action === 'sleepOut');
    const hangLand = action === 'land' && Boolean(live2dView?.ready && live2dView.ctrl?._hangs?.());
    const blocked = kneelLocked || baseState === 'sleep' || baseState === 'doze' || action === 'drag' || hangLand || hasActionClip || action === 'celebrate' || action === 'error' || action === 'startle' || action === 'dizzy' || action === 'flop' || action === 'yawn' || action === 'restock' || fullReaction;
    if (blocked) return { show: false, poseIdle: false, hands: false, aiBadge: false, state: 'hidden' };
    if (desk.covering) {
      return { show: true, poseIdle: true, hands: true, aiBadge: view.mode === 'work', state: 'privacy' };
    }
    const active = desk.isUserActive(now, idleHoldMs);
    const inFidget = Boolean(action && ctl?.isFidgetAction?.(action));
    if (view.mode === 'work') {
      // 方案 A：AI 干活时，只有用户在打字/用鼠标且没有待确认提问时才弹出键鼠桌面 + 右上角 AI 忙碌微标；
      // 若期间触发了非待机交互动作（poke/lookaround/wave/wake/land 等），放行原动作并隐藏前景接管手，避免反应被吃掉。
      if (active && !view.asking) {
        const hands = !action || inFidget;
        return { show: true, poseIdle: hands, hands, aiBadge: true, state: now - desk.lastKeyAt < 500 ? 'typing' : 'mouse' };
      }
      return { show: false, poseIdle: false, hands: false, aiBadge: false, state: 'hidden' };
    }
    // 开启 idleDeskMs 的全身双姿态 Live2D：停手超时后自动收起键鼠切回常态全身站姿；一碰键鼠立即浮现
    if (idleHoldMs > 0 && !active) {
      return { show: false, poseIdle: false, hands: false, aiBadge: false, state: 'hidden' };
    }
    // 空闲时键鼠常驻；正在播放随机待机动画或点击反应（poke/lookaround/wave/tapLeft/tapRight/wake/land 等）时，
    // 按方案 A 保留桌前键鼠、隐去前景接管手并还原桌宠原画自己的双手，彻底消除悬空手与四只手！
    if (active && inFidget) {
      return { show: true, poseIdle: true, hands: true, aiBadge: false, state: now - desk.lastKeyAt < 500 ? 'typing' : 'mouse' };
    }
    const hands = !action;
    return { show: true, poseIdle: false, hands, aiBadge: false, state: now - desk.lastKeyAt < 500 ? 'typing' : active ? 'mouse' : 'idle' };
  }

  /**
   * 对当前 SVG 主题节点只测量一次眼睛与原生左右小手基准坐标（按 node + scale 缓存），
   * 避免每帧反复调用 getBoundingClientRect / querySelectorAll / getComputedStyle 触发布局抖动。
   */
  function getThemeMetrics() {
    if (!themed() || !themeView.node) return null;
    if (themeMetrics && themeMetrics.node === themeView.node && themeMetrics.scale === scale) return themeMetrics;
    const prevTf = svgHost.style.transform;
    if (prevTf) svgHost.style.transform = '';
    let result = null;
    try {
      const sr = stage.getBoundingClientRect();
      if (sr.width <= 0 || sr.height <= 0) return null;
      const eyeId = themeView.theme?.eyeTracking?.ids?.eyes || 'eyes-js';
      const bodyId = themeView.theme?.eyeTracking?.ids?.body || 'body-js';
      const eyeEl = themeView.node.querySelector?.('#' + CSS.escape(eyeId));
      let eyeBox = null;
      if (eyeEl) {
        const er = eyeEl.getBoundingClientRect();
        if (er.width > 0 && er.height > 0) {
          eyeBox = {
            cx: ((er.left + er.right) / 2 - sr.left) / scale,
            cy: ((er.top + er.bottom) / 2 - sr.top) / scale,
            halfSpan: Math.max(4, Math.min(11, er.width / (2 * scale) * 0.85)),
          };
        }
      }
      if (!eyeBox) {
        const [x0, y0, x1, y1] = themeView.bodyCells();
        eyeBox = { cx: (x0 + x1) / 2, cy: y0 + (y1 - y0) * 0.44, halfSpan: Math.max(4, Math.min(8, (x1 - x0) * 0.16)) };
      }

      let hands = null;
      const bodyEl = themeView.node.querySelector?.('#' + CSS.escape(bodyId));
      if (bodyEl) {
        const rects = [...bodyEl.querySelectorAll('rect')].filter(el => !eyeEl || !eyeEl.contains(el));
        if (rects.length >= 3) {
          const items = rects.map(el => {
            const r = el.getBoundingClientRect();
            return { el, r, area: r.width * r.height, cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2 };
          }).filter(it => it.r.width > 0 && it.r.height > 0);
          const torso = items.find(it => it.el.id === 'torso') || items.reduce((a, b) => (b.area > a.area ? b : a), items[0]);
          if (torso && torso.area > 0) {
            const sideCandidates = items.filter(it =>
              it !== torso &&
              it.area < torso.area * 0.35 &&
              it.cy >= torso.r.top - torso.r.height * 0.15 &&
              it.cy <= torso.r.bottom + torso.r.height * 0.15
            );
            const leftHand = sideCandidates
              .filter(it => it.cx < torso.r.left + torso.r.width * 0.12)
              .sort((a, b) => a.cx - b.cx)[0];
            const rightHand = sideCandidates
              .filter(it => it.cx > torso.r.right - torso.r.width * 0.12)
              .sort((a, b) => b.cx - a.cx)[0];
            if (leftHand && rightHand) {
              const toLogical = it => ({
                cx: ((it.cx - sr.left) / scale) * 4,
                cy: ((it.cy - sr.top) / scale) * 4,
                w: (it.r.width / scale) * 4,
                h: (it.r.height / scale) * 4,
              });
              const fill = leftHand.el.getAttribute('fill') || getComputedStyle(leftHand.el).fill || customColor || '';
              hands = { leftEl: leftHand.el, rightEl: rightHand.el, left: toLogical(leftHand), right: toLogical(rightHand), fill };
            }
          }
        }
      }
      result = { node: themeView.node, scale, eyeBox, hands };
      themeMetrics = result;
    } finally {
      if (prevTf) svgHost.style.transform = prevTf;
    }
    return result;
  }

  /** 按缓存的主题基准坐标或自定义图片框推算捂眼对齐位置（零每帧 DOM 测量）。 */
  function measureEyeBox(bt) {
    if (!Desk) return null;
    if (themed() && themeView.node) {
      const m = getThemeMetrics();
      if (m?.eyeBox) {
        const dx = bt ? bt.x / scale : 0;
        const dy = bt ? bt.y / scale : 0;
        return dx || dy ? { cx: m.eyeBox.cx + dx, cy: m.eyeBox.cy + dy, halfSpan: m.eyeBox.halfSpan } : m.eyeBox;
      }
      const [x0, y0, x1, y1] = themeView.bodyCells();
      return { cx: (x0 + x1) / 2, cy: y0 + (y1 - y0) * 0.44, halfSpan: Math.max(4, Math.min(8, (x1 - x0) * 0.16)) };
    }
    if (custom() && pack?.desk?.eyeBox) {
      const eb = pack.desk.eyeBox;
      const dx = bt ? bt.x / scale : 0;
      const dy = bt ? bt.y / scale : 0;
      return { cx: eb.cx / 4 + dx, cy: eb.cy / 4 + dy, halfSpan: eb.halfSpan / 4 };
    }
    if (custom() && customBox) {
      const [x0, y0, x1, y1] = customBox;
      return { cx: (x0 + x1) / 2, cy: y0 + (y1 - y0) * 0.38, halfSpan: Math.max(4, Math.min(7, (x1 - x0) * 0.16)) };
    }
    return Desk.DEFAULT_EYES[view?.pet] || Desk.DEFAULT_EYES.custom;
  }

  function applyBodyMotion(show, now) {
    const nodes = [svgHost, canvas, img, animCanvas].filter(Boolean);
    if (!show || !desk) {
      for (const el of nodes) if (el.style.transform) el.style.transform = '';
      return { x: 0, y: 0, deg: 0, sx: 1, sy: 1 };
    }
    const bt = desk.bodyTransform(scale, now, reduced.matches);
    const active = bt.x !== 0 || bt.y !== 0 || bt.deg !== 0 || bt.sx !== 1 || bt.sy !== 1;
    const tf = active ? `translate(${bt.x}px, ${bt.y}px) rotate(${bt.deg}deg) scale(${bt.sx.toFixed(4)}, ${bt.sy.toFixed(4)})` : '';
    const target = themed() ? svgHost : (custom() ? (animCanvas && !animCanvas.hidden ? animCanvas : img) : canvas);
    for (const el of nodes) {
      const want = el === target ? tf : '';
      if (el.style.transform !== want) el.style.transform = want;
    }
    return bt;
  }

  let hiddenThemeHands = [];

  /** 还原上次为了互动桌面临时隐藏的主题包原生小手元素。 */
  function restoreThemeHands() {
    if (!hiddenThemeHands.length) return;
    for (const el of hiddenThemeHands) {
      try { el.style.visibility = ''; } catch { /* ignore */ }
    }
    hiddenThemeHands = [];
  }

  /**
   * 复用缓存的主题原生小手引用：互动桌面显示期间临时隐藏静态小手，
   * 按 bodyTransform 数学推算最新坐标（零 DOM 读、零布局重排），离开桌面立刻无损还原。
   */
  function syncThemeHands(active, bt) {
    if (!active || !themed() || !themeView.node) {
      restoreThemeHands();
      return null;
    }
    const m = getThemeMetrics();
    const h = m?.hands;
    if (!h) {
      restoreThemeHands();
      return null;
    }
    if (hiddenThemeHands[0] !== h.leftEl || hiddenThemeHands[1] !== h.rightEl) {
      restoreThemeHands();
      h.leftEl.style.visibility = 'hidden';
      h.rightEl.style.visibility = 'hidden';
      hiddenThemeHands = [h.leftEl, h.rightEl];
    }
    const dx = bt ? (bt.x / scale) * 4 : 0;
    const dy = bt ? (bt.y / scale) * 4 : 0;
    if (!dx && !dy) return { left: h.left, right: h.right, fill: h.fill };
    return {
      left: { cx: h.left.cx + dx, cy: h.left.cy + dy, w: h.left.w, h: h.left.h },
      right: { cx: h.right.cx + dx, cy: h.right.cy + dy, w: h.right.w, h: h.right.h },
      fill: h.fill,
    };
  }

  /** 计算当前帧是否绘制前景手以及是否使用自定义图片宠物的分层手图（避免未提供手图的位图宠物出现四只手）。 */
  function wantsDeskHands(dm, nativeHands) {
    if (!dm.show || dm.hands === false) return { showHands: false, customHands: false };
    if (themed()) return { showHands: Boolean(nativeHands) || Boolean(desk?.covering), customHands: false };
    if (custom()) {
      if (isLive2dActive(dm)) {
        const mode = effectiveDesk()?.hands || 'auto';
        return { showHands: mode === 'paw', customHands: false };
      }
      const cfg = pack?.desk || null;
      const mode = cfg?.hands || 'auto';
      if (desk?.covering) {
        if (cfg?.images?.privacy) return { showHands: false, customHands: false };
        return { showHands: mode === 'paw', customHands: false };
      }
      if (mode === 'none') return { showHands: false, customHands: false };
      if (mode === 'paw') return { showHands: true, customHands: false };
      const hasImgs = Boolean(Desk?.hasCustomHandImages?.(cfg));
      return { showHands: hasImgs, customHands: hasImgs };
    }
    return { showHands: true, customHands: false };
  }

  /** 全态 Live2D 包的可选按状态图片/动图覆盖（仅在显式提供该状态图片时返回键名，绝不回落到 idle）。 */
  function overrideImageKey() {
    const has = key => !!pack?.images?.[key];
    const action = ctl?.action, state = ctl ? ctl.stateOf(ctx()) : view?.mode;
    const edge = edgeOf();
    if (kneelLocked) return '';
    if (action && live2dView?.ready && (!edge || (edge === 'bottom' && BOTTOM_INTERACT_CLIPS.has(action))) && live2dView.hasActionClip?.(action)) return '';
    if (!action && live2dView?.ready && (!edge || edge === 'bottom') && live2dView.hasStateClipFor?.({ state, mood: view.mood, nervous: ctl?.nervous, phase: view.phase, tasks: view.tasks, subagents: view.subagents })) return '';
    if (!action && view.mode === 'work' && live2dView?.ready && live2dView.hasWorkStateClip?.() && (!edge || edge === 'bottom')) return '';
    if (action === 'drag') return has('drag') ? 'drag' : (has('startle') ? 'startle' : '');
    if (action === 'startle') return has('startle') ? 'startle' : '';
    if (action === 'dizzy') return has('dizzy') ? 'dizzy' : (has('startle') ? 'startle' : '');
    if (action === 'poke') return has('poke') ? 'poke' : (has('startle') ? 'startle' : '');
    if (action === 'celebrate' || action === 'restock') return has('celebrate') ? 'celebrate' : '';
    if (action === 'wave') return has('wave') ? 'wave' : '';
    if (action === 'lookaround') return has('look') ? 'look' : '';
    if (state === 'sleep' || action === 'flop') return has('sleep') ? 'sleep' : '';
    if (state === 'doze' || action === 'yawn') return has('doze') ? 'doze' : '';
    if ((edgeOf() === 'left' || edgeOf() === 'right') && has('peek')) return 'peek';
    if (view.mood === 'empty') return has('empty') ? 'empty' : (has('tight') ? 'tight' : '');
    if (view.mode === 'work') return view.phase === 'thinking' ? (has('think') ? 'think' : '') : (has('work') ? 'work' : '');
    if (view.mood === 'tight' && ctl?.nervous) return has('tight') ? 'tight' : '';
    return '';
  }

  /** 当前帧是否由 Live2D WebGL 引擎渲染（支持 full 全态、按状态图片覆盖与 desk 混合态）。 */
  function isLive2dActive(dm) {
    if (!live2dView || !live2dView.ready || !view || !custom() || themed() || !pack?.live2d) return false;
    if (pack.kind === 'live2d' || pack.live2d.mode === 'full') {
      if (!dm?.show && overrideImageKey()) {
        // 键鼠机位还放大着（deskScale）时先留在 Live2D 把镜头拉回全身（最多 520ms），再交给全身动作图；
        // 否则一拖动 / 一庆祝，人物会从放大的半身一下缩成全身
        return !reduced.matches && Number(live2dView.ctrl?.deskBlend) > 0.03;
      }
      return true;
    }
    // mode === 'desk'：仅键鼠互动桌面展示且未播放全身反应时启用 Live2D，其余状态切回原 15 套图片动画
    if (!dm?.show || dm.hands === false) return false;
    if (desk?.covering && pack?.desk?.images?.privacy) return false;
    return true;
  }

  /**
   * 全身双姿态 Live2D 刚收起键鼠的过渡期：舞台已记为 hidden，但仍按机位进度合成键盘下滑淡出与双臂淡出，
   * 直到 deskBlend 回落到 0.02 以下（不再“键盘瞬间消失 + 身体瞬切”）。
   */
  function isLive2dDeskFading(dm) {
    if (dm?.show || !view || view.desk !== true || view.mini || dragging || !deskCanvas) return false;
    if (!isLive2dActive(dm) || !live2dView?.ctrl) return false;
    if (!live2dView.hasFrontSplit() || live2dView.hidesDesk(effectiveDesk())) return false;
    return Math.max(Number(live2dView.ctrl.deskBlend) || 0, Number(live2dView.ctrl.deskPose) || 0) > 0.02;
  }

  function isLive2dSplit(dm) {
    return Boolean(isLive2dActive(dm) && (dm?.show || isLive2dDeskFading(dm)) && live2dView.hasFrontSplit() && !live2dView.hidesDesk(effectiveDesk()));
  }

  function live2dNoticeText() {
    if (!live2dView || !pack?.live2d || pack.kind !== 'live2d') return '';
    if (live2dView.status === 'missing-core') return L('请在设置页导入 Live2D 核心', 'Import Live2D core in Settings');
    if (live2dView.status === 'error') return L('Live2D 加载失败', 'Live2D failed to load');
    return '';
  }

  /** 是否由 pet-puppet.js 在 #dp-desk 同帧绘制完整分层人偶（躯干/头/耳/眼/发/上臂）。 */
  function isPuppetBodyActive(dm) {
    if (isLive2dActive(dm)) return false;
    if (!Puppet || !puppet || !view || !custom() || themed() || !dm.show || dm.hands === false) return false;
    if (desk?.covering && pack?.desk?.images?.privacy) return false;
    return Puppet.hasPuppetBody(pack?.desk);
  }

  function paintDeskLayer(dm, now = Date.now(), force = true) {
    if (!deskCanvas || !Desk || !desk) return;
    if (stage.dataset.desk !== dm.state) stage.dataset.desk = dm.state;
    const nextPriv = desk.covering ? '1' : '0';
    if (stage.dataset.privacy !== nextPriv) stage.dataset.privacy = nextPriv;
    const live2dOn = isLive2dActive(dm);
    let deskFading = isLive2dDeskFading(dm);
    let live2dSplit = isLive2dSplit(dm);
    const hideDesk = live2dOn && live2dView.hidesDesk(effectiveDesk());
    const hideBubbles = live2dOn && live2dView.hasKeyOverlays();
    const notice = live2dNoticeText();
    const l2dStatus = pack?.live2d && live2dView ? live2dView.status : '';
    if (stage.dataset.live2d !== l2dStatus) stage.dataset.live2d = l2dStatus;
    const wantHands = dm.show && dm.hands !== false;
    const puppetBody = isPuppetBodyActive(dm);
    const bt = applyBodyMotion(wantHands && !puppetBody && !live2dOn, now);
    const nativeHands = syncThemeHands(wantHands, bt);
    const { showHands, customHands } = wantsDeskHands(dm, nativeHands);
    const handsVal = showHands ? '1' : '0';
    if (stage.dataset.deskHands !== handsVal) stage.dataset.deskHands = handsVal;
    const customHandsVal = customHands ? '1' : '0';
    if (stage.dataset.deskCustomHands !== customHandsVal) stage.dataset.deskCustomHands = customHandsVal;
    const puppetVal = puppetBody ? '1' : '0';
    if (stage.dataset.deskPuppet !== puppetVal) stage.dataset.deskPuppet = puppetVal;

    if (live2dOn) {
      if (live2dCanvas && (live2dCanvas.width === 0 || live2dCanvas.height === 0)) syncCanvasBuffers();
      const curState = ctl ? ctl.stateOf(ctx(now)) : view.mode;
      try {
        live2dView.step(now, {
          desk: dm.show ? desk : null,
          petDesk: custom() && !themed() ? effectiveDesk() : null,
          eyeBox: measureEyeBox(bt),
          look: ctl?.look || null,
          state: curState,
          action: ctl?.action || '',
          mood: view.mood,
          phase: view.phase || '',
          tasks: view.tasks || 0,
          subagents: view.subagents || 0,
          nervous: Boolean(ctl?.nervous),
          actionSerial: ctl?.serial || 0,
          miniEdge: edgeOf(),
          peeking: Boolean(view?.mini && peeking),
          reducedMotion: reduced.matches,
          // 拎着悬空晃：窗口在屏幕上的位置换成舞台单位（舞台 288 宽），身体按它的移动甩
          dragAt: ctl?.action === 'drag' && live2dCanvas?.clientWidth
            ? { x: window.screenX * (288 / live2dCanvas.clientWidth), y: window.screenY * (288 / live2dCanvas.clientWidth) }
            : null,
        });
        // step() 切入全身动作/工作/贴边时会立刻把 deskBlend 归零：同步重算 fading 与双通道拆分，避免首帧白白把 live2dCanvas 藏在离屏
        if (edgeOf() === 'bottom' && wantsBottomWorkLayout() !== bottomWorkBadgeLeft) layout();
        else if ((edgeOf() === 'left' || edgeOf() === 'right') && wantsSideWorkLayout() !== sideWorkLayoutActive) layout();
        deskFading = isLive2dDeskFading(dm);
        live2dSplit = isLive2dSplit(dm);
        if (live2dCanvas) live2dCanvas.classList.toggle('is-offscreen', live2dSplit);
        if (!live2dSplit) live2dView.render('all');
      } catch (err) {
        live2dView.status = 'error';
        live2dView.error = err?.message || 'Live2D 渲染失败';
        console.warn('[TokenPulse Live2D render]', err);
      }
    }

    // 桌面已彻底收起（非显示也非淡出期）：清空残留的按键/鼠标飘字，防止停留在空中或下次进桌面闪回
    if (!dm.show && !deskFading) {
      if (desk.floats.length) desk.floats.length = 0;
      if (desk.mouseBadges.length) desk.mouseBadges.length = 0;
    }
    if (!dm.show && !notice && !deskFading) {
      if (!deskCanvas.hidden) deskCanvas.hidden = true;
      if ((!view || view.desk !== true || view.mini) && (deskCanvas.width !== 0 || deskCanvas.height !== 0)) {
        deskCanvas.width = 0; deskCanvas.height = 0;
      }
      lastDeskSig = '';
      lastDeskPaintAt = now;
      if (live2dOn && !reduced.matches) wakeDeskAnim();
      return;
    }
    if (deskCanvas.width === 0 || deskCanvas.height === 0) syncCanvasBuffers();
    const deskStyle = view.deskStyle || 'white';
    const petDesk = custom() && !themed() ? effectiveDesk() : null;
    const effHideDesk = (!dm.show && !deskFading) || hideDesk;
    const effHideBubbles = hideBubbles || (!dm.show && !deskFading);
    // BongoCat 等自带桌面模型（dm.show && hideDesk）不做键盘滑入，飘字保持 1；其余 Live2D 跟随 ctrl.deskBlend 同步进出（>=300ms 缓动）
    const deskSlideVal = (!dm.show && !deskFading) ? 0 : (hideDesk && dm.show ? 1 : (live2dOn && live2dView?.ctrl ? live2dView.ctrl.deskBlend : 1));
    const animatedStyle = !reduced.matches && (Desk.isAnimatedStyle?.(deskStyle, deskPack) || puppetBody || live2dSplit);
    const sig = `${dm.state}|${handsVal}|${customHandsVal}|${puppetVal}|${live2dOn ? 1 : 0}|${live2dSplit ? 1 : 0}|${effHideDesk ? 1 : 0}|${effHideBubbles ? 1 : 0}|${Math.round(deskSlideVal * 100)}|${notice}|${dm.aiBadge ? 1 : 0}|${view.theme}|${deskStyle}|${deskPack?.id || ''}|${view.pet}|${view.outfit || ''}|${view.mood}|${customColor}|${petDesk?.hands || ''}|${petDesk?.offsetX || 0}|${petDesk?.offsetY || 0}|${petDesk?.scale || 1}|${petDesk?.mouseSide || ''}|${dm.aiBadge ? view.phase || '' : ''}|${dm.aiBadge ? view.subagents || 0 : 0}|${nextPriv}|${scale}|${bt.x}|${bt.y}|${nativeHands ? `${Math.round(nativeHands.left.cx)},${Math.round(nativeHands.right.cx)}` : ''}`;
    if (!force && sig === lastDeskSig && !dm.aiBadge && !desk.covering && !animatedStyle) return;
    lastDeskSig = sig;
    lastDeskPaintAt = now;
    if (deskCanvas.hidden) deskCanvas.hidden = false;
    Desk.paintDesk(deskCanvas, desk, {
      theme: view.theme,
      style: deskStyle,
      deskPack,
      petDesk,
      puppet,
      puppetBody,
      live2dView: live2dSplit ? live2dView : null,
      live2dSplit,
      live2dNotice: notice,
      hideDesk: effHideDesk,
      hideBubbles: effHideBubbles,
      deskSlide: deskSlideVal,
      look: ctl?.look || null,
      pet: view.pet,
      mood: view.mood,
      customColor,
      crabHint,
      eyeBox: measureEyeBox(bt),
      nativeHands,
      showHands,
      aiWorking: dm.aiBadge,
      aiPhase: view.phase || 'tool',
      subagents: view.subagents || 0,
      now,
      reducedMotion: reduced.matches,
      en: isEn(),
      onImageLoad: () => { lastDeskSig = ''; draw(true); },
    });
    if ((puppetBody || live2dOn) && !reduced.matches) wakeDeskAnim();
  }

  /** 按 petFps / 空闲降帧上限（默认 30 FPS，空闲人偶/Live2D 呼吸降为 15 FPS）按需驱动键鼠/飘字/人偶与 Live2D；静止或隐藏时自动停止。 */
  function wakeDeskAnim() {
    if (deskTimer || !Desk || !desk || screenPaused || document.visibilityState === 'hidden') return;
    const now0 = Date.now();
    const dm0 = view && ctl ? deskMode(now0) : { show: false, hands: false };
    const continuous = isPuppetBodyActive(dm0) || isLive2dActive(dm0);
    const targetFps = continuous ? Math.max(10, wantFps(now0)) : Math.max(15, petFps);
    const minGap = reduced.matches ? 100 : Math.max(8, Math.round(1000 / targetFps));
    const wait = Math.max(0, minGap - (now0 - lastDeskPaintAt));
    const step = () => {
      deskTimer = 0;
      if (!view || !ctl || screenPaused || document.visibilityState === 'hidden') return;
      const now = Date.now();
      syncMouseSide();
      const busy = desk.step(now, reduced.matches);
      const dm = deskMode(now);
      const petDesk = custom() && !themed() ? effectiveDesk() : null;
      const l2dOn = isLive2dActive(dm);
      if (dm.show || !deskCanvas?.hidden || l2dOn) {
        const prevDeskState = stage.dataset.desk || '';
        const prevHands = stage.dataset.deskHands === '1';
        const prevCustomHands = stage.dataset.deskCustomHands === '1';
        const prevPuppet = stage.dataset.deskPuppet === '1';
        const prevImg = stage.dataset.image || '';
        const nextHands = wantsDeskHands(dm, themed() ? getThemeMetrics()?.hands : null);
        const nextPuppet = isPuppetBodyActive(dm);
        const splitFlip = Boolean(l2dOn && live2dCanvas && live2dCanvas.classList.contains('is-offscreen') !== isLive2dSplit(dm));
        if ((prevDeskState === 'hidden') !== (!dm.show) || (prevDeskState === 'privacy') !== (dm.state === 'privacy') || prevHands !== nextHands.showHands || prevCustomHands !== nextHands.customHands || prevPuppet !== nextPuppet || (prevImg === 'live2d') !== l2dOn || splitFlip) draw(true);
        else paintDeskLayer(dm, now, true);
      }
      const puppetBusy = Boolean(dm.show && dm.hands !== false && puppet && petDesk && puppet.isBusy(petDesk, reduced.matches) && !(desk.covering && petDesk.images?.privacy));
      const l2dBusy = Boolean(l2dOn && !reduced.matches);
      if (busy || puppetBusy || l2dBusy) wakeDeskAnim();
    };
    deskTimer = setTimeout(step, wait);
  }

  function draw(deskDirty = true) {
    if (!view || !ctl) return;
    const now = Date.now();
    const dm = deskMode(now);
    const curState = ctl.stateOf(ctx(now));
    // 现在画的是哪只、在做什么：仅在变化时写属性，减少静止期 DOM 变更
    if (stage.dataset.pet !== view.pet) stage.dataset.pet = view.pet;
    if (stage.dataset.mode !== view.mode) stage.dataset.mode = view.mode;
    const phaseVal = view.phase || '';
    if (stage.dataset.phase !== phaseVal) stage.dataset.phase = phaseVal;
    const actVal = ctl.action || '';
    if (stage.dataset.action !== actVal) stage.dataset.action = actVal;
    const wantBottomWork = wantsBottomWorkLayout();
    const wantSideWork = wantsSideWorkLayout();
    if (wantBottomWork !== bottomWorkBadgeLeft || wantSideWork !== sideWorkLayoutActive) layout();
    if (stage.dataset.state !== curState) stage.dataset.state = curState;
    const subVal = String(view.subagents || 0);
    if (stage.dataset.subagents !== subVal) stage.dataset.subagents = subVal;
    // 打盹、睡着是宠物自己走到的，不一定有新的状态送来：提示跟着画面变
    const text = hintText();
    if (hint.textContent !== text) hint.textContent = text;
    if (custom()) {
      if (!canvas.hidden) canvas.hidden = true;
      if (themed()) {
        if (!img.hidden) img.hidden = true;
        hideAnimCanvas();
        if (live2dCanvas && !live2dCanvas.hidden) live2dCanvas.hidden = true;
        if (svgHost.hidden) svgHost.hidden = false;
        const theme = themeView.theme, right = window.screenX + window.innerWidth / 2 > (screen.availLeft || 0) + screen.availWidth / 2;
        const pick = Theme.visualOf(theme, {
          action: dm.poseIdle ? null : ctl.action, serial: ctl.serial,
          state: dm.poseIdle ? 'idle' : curState,
          mode: dm.poseIdle ? 'idle' : view.mode,
          phase: dm.poseIdle ? null : view.phase,
          asking: dm.poseIdle ? 0 : view.asking,
          tasks: dm.poseIdle ? 0 : view.tasks,
          subagents: dm.poseIdle ? 0 : (view.subagents || 0),
          seed: workSeed, right, mini: themeMini(), peek: peeking, peekHold: peeking && now - peekAt >= Theme.peekHoldMs(theme),
        });
        const shownImg = themeView.show(pick.file, pick.once ? `${pick.file}#${ctl.serial}` : pick.key || pick.file, !!pick.mirror);
        if (stage.dataset.image !== shownImg) { stage.dataset.image = shownImg; ensureFrameCap(); }
        // 眼睛跟着鼠标：捂眼时先看正前方，平时跟鼠标
        if (desk?.covering) themeView.look(0, 0);
        else themeView.look(ctl.look.x / 2, ctl.look.y / 1.5);
      } else {
        if (!svgHost.hidden) svgHost.hidden = true;
        const live2dOn = isLive2dActive(dm);
        const live2dSplit = isLive2dSplit(dm);
        const puppetBody = isPuppetBodyActive(dm);
        const deskImgs = pack?.desk?.images;
        // 这一帧要放哪张动作图（键鼠隐私图 / 身体图优先）
        let key = '', src = '', renderKey = '';
        if (!live2dOn && !puppetBody) {
          key = dm.poseIdle ? 'idle' : imageKey();
          src = pack?.images?.[key] || pack?.images?.idle || '';
          if (desk?.covering && dm.show && deskImgs?.privacy) {
            key = 'desk:privacy';
            src = deskImgs.privacy;
          } else if (dm.show && dm.hands && deskImgs?.body) {
            key = 'desk:body';
            src = deskImgs.body;
          }
          renderKey = ctl?.action ? `${key}#${ctl.serial}` : key;
        }
        if (live2dOn) {
          if (!img.hidden) img.hidden = true;
          hideAnimCanvas();
          if (live2dCanvas) {
            if (live2dCanvas.hidden) live2dCanvas.hidden = false;
            live2dCanvas.classList.toggle('is-offscreen', live2dSplit);
          }
          if (stage.dataset.image !== 'live2d') stage.dataset.image = 'live2d';
          shownKey = ''; imgKey = '';
        } else if (puppetBody) {
          if (!img.hidden) img.hidden = true;
          hideAnimCanvas();
          if (live2dCanvas && !live2dCanvas.hidden) live2dCanvas.hidden = true;
          if (stage.dataset.image !== 'desk:puppet') stage.dataset.image = 'desk:puppet';
        } else {
          if (live2dCanvas && !live2dCanvas.hidden) live2dCanvas.hidden = true;
          const wantImg = Boolean(pack && src);
          if (stage.dataset.image !== key) stage.dataset.image = key;
          if (renderKey !== shownKey) { shownKey = renderKey; animAt = now; }
          // 动图能解码就用补帧画布放（pet-frames.js）；静态图、还没解好、减弱动效时照旧用 <img>
          const set = wantImg ? framesFor(src) : null;
          if (set) {
            animKey = renderKey;
            animSet = set;
            if (!img.hidden) img.hidden = true;
            if (animCanvas.hidden) animCanvas.hidden = false;
            paintAnim(now);
            kickAnim();
          } else {
            hideAnimCanvas();
            if (img.hidden !== !wantImg) img.hidden = !wantImg;
            if (wantImg && imgKey !== renderKey) {
              imgKey = renderKey;
              if (img.getAttribute('src') === src) img.removeAttribute('src');
              img.src = src;
            }
          }
        }
      }
      const wasHidden = badge.hidden;
      if (badge.hidden !== !view.badge) badge.hidden = !view.badge;
      if (view.badge) {
        const prevSig = lastBadgeSig;
        renderBadge();
        if (view.mini && (wasHidden || lastBadgeSig !== prevSig)) positionMiniBadge();
      }
      paintDeskLayer(dm, now, deskDirty);
      return;
    }
    if (canvas.hidden) canvas.hidden = false;
    if (!img.hidden) img.hidden = true;
    hideAnimCanvas();
    if (!svgHost.hidden) svgHost.hidden = true;
    if (live2dCanvas && !live2dCanvas.hidden) live2dCanvas.hidden = true;
    if (!badge.hidden) badge.hidden = true;
    const baseCtx = { ...ctx(now), deskPaws: dm.show && dm.hands ? 'hide' : null };
    grid = dm.poseIdle
      ? Pet.drawPet(view.pet, { ...baseCtx, state: 'idle', phase: null, tasks: 0, subagents: 0, t: ctl.t, action: null, at: 0, look: desk?.covering ? { x: 0, y: 0 } : ctl.look, from: ctl.from, nervous: false })
      : ctl.frame(baseCtx);
    Pet.paint(canvas, grid, pixel);
    if (lastCursorIn && !dragging && !press) setHover(hitAt(lastCursorIn.x, lastCursorIn.y));
    paintDeskLayer(dm, now, deskDirty);
  }

  function shortPoolBadgeLabel(pool) {
    if (pool.id === 'pool:gemini') return 'Gemini';
    if (pool.id === 'pool:3p') {
      if (/claude/i.test(pool.label)) return 'Claude';
      if (/gpt/i.test(pool.label)) return 'GPT';
      return 'Claude';
    }
    return pool.label || pool.id;
  }

  const windowLabel = id => id === 'five' ? L('5 小时', '5h') : L('周', 'Week');
  const span = (className, text) => { const node = document.createElement('span'); node.className = className; if (text != null) node.textContent = text; return node; };

  /** Live2D 宠物放得够大：标签上 5 小时和周额度分开写。 */
  function wantsWindowBadge() {
    return !!pack?.live2d && !!live2dView?.ready && Pet.W * scale >= 180;
  }

  /** 5 小时、周各写一格；多个额度池（Antigravity）每池一组。返回 false = 没有数据或放不下，用原来的简写。 */
  function renderWindowBadge(pools, sub) {
    const groups = pools ? pools.map(p => ({ id: p.id, name: shortPoolBadgeLabel(p), windows: p.windows || [] })) : [{ id: '', name: '', windows: view.windows || [] }];
    if (!groups.some(group => group.windows.length)) return false;
    const sig = `windows|${scale}|${view.mini ? (badgeRow ? 'row' : 'side') : ''}|${JSON.stringify(groups)}|${view.tasks || 0}+${sub}`;
    if (sig === lastBadgeSig) return true;
    if (sig === badgeTooWide) return false;
    const list = span('dp-pool-list');
    for (const group of groups) {
      const box = span('dp-win-group');
      if (group.id) box.dataset.pool = group.id;
      if (group.name) box.append(span('dp-pool-name', group.name));
      for (const item of group.windows) {
        const row = span('dp-win ' + (item.mood === 'empty' || item.mood === 'tight' ? item.mood : 'ok'));
        row.dataset.window = item.id;
        row.append(span('dp-win-name', windowLabel(item.id)));
        if (!pools) {
          const bar = document.createElement('progress');
          bar.className = 'dp-bar'; bar.max = 100; bar.value = item.left;
          bar.setAttribute('aria-label', `${windowLabel(item.id)} ${item.left}%`);
          row.append(bar);
        }
        row.append(span('dp-pool-pct', `${item.left}%`));
        box.append(row);
      }
      list.append(box);
    }
    badge.className = 'dp-badge multi windows' + (pools ? ' pools' : '') + (view.tasks ? ' has-tasks' : '');
    badge.replaceChildren(list, ...(view.tasks ? [span('dp-pool-tasks', `${view.tasks}${sub ? `+${sub}` : ''}`)] : []));
    if (badge.scrollWidth > badge.clientWidth + 1) { badgeTooWide = sig; lastBadgeSig = ''; return false; }
    lastBadgeSig = sig;
    return true;
  }

  function renderBadge() {
    const sub = view.subagents || 0;
    const pools = Array.isArray(view.pools) && view.pools.length > 1 ? view.pools : null;
    if (wantsWindowBadge() && renderWindowBadge(pools, sub)) return;
    if (pools) {
      const sig = 'multi|' + pools.map(p => `${p.id}:${p.label}:${p.quota}:${p.mood}`).join(',') + '|' + (view.tasks || 0) + '+' + sub;
      if (sig === lastBadgeSig) return;
      lastBadgeSig = sig;
      badge.className = 'dp-badge multi' + (view.tasks ? ' has-tasks' : '');
      const list = document.createElement('span');
      list.className = 'dp-pool-list';
      for (const pool of pools) {
        const mood = pool.mood === 'empty' || pool.mood === 'tight' ? pool.mood : 'ok';
        const pct = Math.max(0, Math.min(100, Math.round(Number(pool.quota) || 0)));
        const row = document.createElement('span');
        row.className = 'dp-pool-row ' + mood;
        row.dataset.pool = pool.id;
        const name = document.createElement('span');
        name.className = 'dp-pool-name';
        name.textContent = shortPoolBadgeLabel(pool);
        const bar = document.createElement('progress');
        bar.className = 'dp-bar';
        bar.max = 100;
        bar.value = pct;
        bar.setAttribute('aria-label', `${pool.label} ${pct}%`);
        const val = document.createElement('span');
        val.className = 'dp-pool-pct';
        val.textContent = `${pct}%`;
        row.append(name, bar, val);
        list.append(row);
      }
      if (view.tasks) {
        const tasksEl = document.createElement('span');
        tasksEl.className = 'dp-pool-tasks';
        tasksEl.textContent = `${view.tasks}${sub ? `+${sub}` : ''}`;
        badge.replaceChildren(list, tasksEl);
      } else {
        badge.replaceChildren(list);
      }
      return;
    }
    const badgeText = (view.quota == null ? '—' : `${view.quota}%`) + (view.tasks ? ` · ${view.tasks}${sub ? `+${sub}` : ''}` : '');
    const badgeClass = 'dp-badge' + (view.mood === 'ok' ? '' : ' ' + view.mood);
    const sig = 'single|' + badgeClass + '|' + badgeText;
    if (sig === lastBadgeSig) return;
    lastBadgeSig = sig;
    badge.className = badgeClass;
    badge.textContent = badgeText;
  }

  function hintText() {
    if (pack?.live2d && live2dView?.status === 'error' && live2dView.error) {
      return `Live2D: ${live2dView.error.slice(0, 80)}`;
    }
    const pools = Array.isArray(view.pools) && view.pools.length > 1 ? view.pools : null;
    const left = pools
      ? pools.map(p => `${p.label} ${p.quota}%`).join(' · ')
      : view.windows?.length > 1 ? view.windows.map(w => `${windowLabel(w.id)} ${w.left}%`).join(' · ')
      : view.quota == null ? L('还没有额度数据', 'No quota data yet') : L(`剩余 ${view.quota}%`, `${view.quota}% left`);
    // 两个窗口都有时先写额度：账号名长，放前面会把数字挤掉
    const quota = !pools && view.windows?.length > 1 ? left + (view.account ? ' · ' + view.account : '') : (view.account ? view.account + ' ' : '') + left;
    if (view.mode === 'work') {
      const sub = view.subagents || 0;
      const asking = view.asking || 0, waiting = Math.max(0, (view.waiting || 0) - asking);
      const notes = [
        sub ? L(`含 ${sub} 个子代理`, `+${sub} subagent${sub === 1 ? '' : 's'}`) : '',
        asking ? L(`${asking} 个在问你`, `${asking} asking you`) : '',
        waiting ? L(`${waiting} 个可能在等你`, `${waiting} may need you`) : '',
      ].filter(Boolean);
      return L(`${view.tasks} 个任务进行中`, `${view.tasks} task${view.tasks === 1 ? '' : 's'} running`) + (notes.length ? L(`（${notes.join('，')}）`, ` (${notes.join(', ')})`) : '') + ' · ' + quota;
    }
    if (view.mood === 'empty') return L('额度用完了', 'Quota used up') + (view.account ? ' · ' + view.account : '');
    const state = ctl ? ctl.stateOf(ctx()) : view.mode;
    if (state === 'sleep') return L('在睡觉', 'Sleeping') + ' · ' + quota;
    if (state === 'doze') return L('在打盹', 'Dozing') + ' · ' + quota;
    return L('没有任务在跑', 'No tasks running') + ' · ' + quota;
  }

  function apply(next) {
    if (!next) return;
    const nextOutfit = next.outfitsEnabled ? (next.outfit || '') : '';
    const changedPet = !view || view.pet !== next.pet, changedScale = !view || view.scale !== next.scale, changedOutfit = !changedPet && (nextOutfit !== loadedOutfitId), wasEdge = edgeOf(), wasWork = view?.mode === 'work';
    view = next;
    if (changedOutfit && pack?.live2d && live2dView) {
      lastDeskSig = '';
      loadLive2dForPack(pack, { outfitId: nextOutfit, hotSwap: true });
    }
    if (next.desk !== true || next.mini) desk?.resetInput(Date.now());
    desk?.setManualPrivacy(next.privacy === true, Date.now());
    setFrameCap(view.fps);
    document.documentElement.dataset.theme = view.theme === 'dark' ? 'dark' : 'light';
    if (changedPet || !ctl) {
      ctl = new Pet.Controller(BUILT_IN.includes(view.pet) ? view.pet : 'squirrel'); ctl.idleSec = idleSec; shownKey = '';
      tune();
    }
    if (wasEdge !== edgeOf() || (view.mini && wasWork !== (view.mode === 'work'))) tune();
    if (changedScale) size();
    else syncCanvasBuffers();
    if (view.mode === 'work' && !wasWork) workSeed = Math.floor(Math.random() * 1000);
    // 状态切换的过渡（睡前打哈欠，醒来揉眼睛）在 Controller 里；双膝跪地最高优先级锁定期间绝不切去工作/睡眠/唤醒动画
    if (kneelLocked) {
      ctl.mode = view.mode;
      if (view.mini) {
        kneelLocked = false; kneeDropSide = ''; kneeDropUntil = 0;
        if (ctl.action === 'kneelApologize') { ctl.action = null; ctl.at = 0; }
      } else if (!dragging && ctl.action !== 'kneelApologize' && ctl.action !== 'kneeDropLToApologize' && ctl.action !== 'kneeDropRToApologize') {
        ctl.action = 'kneelApologize'; ctl.at = 0;
      }
    } else {
      runWithSleepOutWake(() => ctl.setMode(view.mode));
    }
    if (wasEdge !== edgeOf()) {
      peeking = false; peekUntil = 0; peekAt = 0; clearTimeout(tuckTimer);
      ctl?.aim(0, 0);
      // 停靠进极简贴边时，直接收掉飞行/拖拽/地面落地动作，避免在墙边重播水平坠落或站姿落地再切探头
      if (view.mini && ctl && (ctl.action === 'drag' || ctl.action === 'land')) {
        clearTimeout(landTimer); landTimer = 0;
        ctl.action = null; ctl.at = 0;
      }
      // 主题包有极简动画：钻进屏幕边时放 mini-enter
      if (view.mini && !changedPet && themeMini()) ctl.trigger('miniEnter');
    }
    syncSounds();
    layout();
    draw();
  }

  /* 鼠标在不在宠物身上：画出来的像素（周围放宽一格）才算；自定义宠物按图片的范围算 */
  function hitAt(x, y) {
    if (!view) return false;
    const width = Pet.W * scale, height = Pet.H * scale;
    let lx, ly;
    if (xf) {
      // 极简模式歪着 / 翻着 / 倒挂着：把鼠标位置绕轴变回去，再按没变的样子判断
      const p = xf.inverse.transformPoint({ x: x - (stage.offsetLeft + xf.o.x), y: y - (stage.offsetTop + xf.o.y) });
      lx = p.x + xf.o.x; ly = p.y + xf.o.y;
    } else { const box = stage.getBoundingClientRect(); lx = x - box.left; ly = y - box.top; }
    if (themed()) {
      if (themeView.hit(lx, ly)) return true;
    } else if (lx >= 0 && ly >= 0 && lx < width && ly < height) {
      if (custom()) {
        const gx = lx / scale, gy = ly / scale;
        if (kneelLocked) {
          if (gx >= 19.5 && gx <= 52.5 && gy >= 5.5 && gy <= 55.5) return true;
        } else if (customProfile?.length) {
          const pad = 1.5;
          const liveActHit = live2dView?.ready ? (live2dView.activeClipInfo?.()?.action || '') : '';
          const lapRight = Boolean(live2dView?.ready && (
            (view.mode === 'work' && !ctl?.action && live2dView.hasWorkStateClip?.())
            || WORK_POS_CLIPS.has(ctl?.action || '')
            || WORK_POS_CLIPS.has(liveActHit)
            || live2dView.isWorkLaptopActive?.()
          ));
          for (const seg of customProfile) {
            if (gy >= seg.y - pad && gy <= seg.y2 + pad) {
              const maxX = lapRight && gy >= 20 && gy <= 36 ? Math.max(seg.x1 + pad, 60.5) : seg.x1 + pad;
              if (gx >= seg.x0 - pad && gx <= maxX) return true;
            }
          }
        } else {
          const [bx0, by0, bx1, by1] = bodyBox();
          if (gx >= bx0 - 1 && gx <= bx1 + 1 && gy >= by0 - 1 && gy <= by1 + 1) return true;
        }
      } else if (grid) {
        const gx = Math.floor(lx / scale), gy = Math.floor(ly / scale);
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const cx = gx + dx, cy = gy + dy;
          if (cx >= 0 && cy >= 0 && cx < Pet.W && cy < Pet.H && grid.c[cy * Pet.W + cx]) return true;
        }
      }
    }
    // 键鼠互动桌面开着时，点在像素桌面上也算命中宠物（方便拖走/点开气泡）
    if (Desk && deskCanvas && !deskCanvas.hidden) {
      const gx = lx / scale, gy = ly / scale;
      const config = custom() && !themed() ? effectiveDesk() : null;
      const layout = live2dView?.usesArticulatedDesk?.() ? Desk.fitArticulatedDesk(config) : config;
      const [dx0, dy0, dx1, dy1] = Desk.deskHitBox ? Desk.deskHitBox(layout) : Desk.DESK_HIT_BOX;
      if (gx >= dx0 && gx <= dx1 + 1 && gy >= dy0 && gy <= dy1 + 1) return true;
    }
    return false;
  }
  function setHover(on) {
    if (on === hovering) return;
    hovering = on;
    document.body.classList.toggle('hover', on);
    api.hit(on);
    // 极简模式：贴左/右/顶边鼠标移上来探出来，移开过一会儿缩回去；
    // 贴底边（任务栏）平时稳稳坐着，鼠标路过/悬停绝不乱蹦不挥手（点击开气泡或庆祝/提醒事件仍正常探头）
    if (view?.mini) {
      if (on) {
        if (edgeOf() !== 'bottom') peek(true);
      } else if (!document.body.classList.contains('talking') && Date.now() >= peekUntil) {
        clearTimeout(tuckTimer);
        tuckTimer = setTimeout(() => { if (!hovering) peek(false); }, 700);
      }
    }
  }

  document.addEventListener('mousemove', event => {
    lastCursorIn = { x: event.clientX, y: event.clientY };
    if (press && !(event.buttons & 1)) release(false);
    if (!dragging && !press) setHover(hitAt(event.clientX, event.clientY));
  });
  document.addEventListener('mouseleave', () => { lastCursorIn = null; if (!dragging && !press) setHover(false); });
  stage.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !hitAt(event.clientX, event.clientY)) return;
    press = { x: event.screenX, y: event.screenY, at: Date.now(), rx: lastCursorRel?.x ?? null, ry: lastCursorRel?.y ?? null, upTimer: 0 };
    pressX = event.clientX;
    pressY = event.clientY;
    try { stage.setPointerCapture(event.pointerId); } catch { /* 指针已经不在了：照样按普通点击处理 */ }
  });
  stage.addEventListener('pointermove', event => {
    if (!press) return;
    // 松手那一下没收到（比如在别的窗口上松开）：再动的时候已经没按着键了，按松手处理
    if (!(event.buttons & 1)) { release(false); return; }
    if (dragging) return;
    if (Math.hypot(event.screenX - press.x, event.screenY - press.y) < 5) return;
    dragging = true;
    clearTimeout(tapTimer); tapTimer = 0;
    document.body.classList.add('dragging');
    if (ctl) ctl.queue = [];
    ctl?.trigger('drag');
    draw(true);
    // Live2D 模型能被拎着后领悬空：让主进程把捏住的帽兜挪到鼠标下面
    const grip = live2dView && live2dCanvas && !live2dCanvas.hidden ? live2dView.dragGrip() : null;
    api.drag('start', grip);
  });
  function release(clicked) {
    if (!press) return;
    clearTimeout(press.upTimer);
    press = null;
    if (dragging) {
      dragging = false;
      document.body.classList.remove('dragging');
      // 落地动作等主进程说停下来了（甩出去要滑一段）；万一没收到，3 秒后自己落地
      clearTimeout(landTimer);
      landTimer = setTimeout(() => { if (ctl?.action === 'drag') ctl.trigger(kneelLocked ? 'kneelApologize' : 'land'); }, 3000);
      api.drag('end');
    } else if (clicked) tap();
  }
  /** 提示音（设置里能关）。几件事前后脚一起来只响一声。 */
  let soundAt = 0;
  function chime(kind) {
    if (!view?.sound || view.mute?.includes(kind)) return;
    const now = Date.now();
    if (now - soundAt < 1500) return;
    soundAt = now;
    stage.dataset.sound = kind;
    window.PulsePetSound?.play(kind, (view.volume ?? 70) / 100);
  }
  /** 换成自己音频的提示音：导入时间变了（或恢复默认了）就重新要一次数据交给 pet-sound.js 解码。 */
  let loadedSounds = {};
  function syncSounds() {
    const want = view?.sounds || {}, Sound = window.PulsePetSound;
    if (!Sound) return;
    for (const kind of Sound.KINDS) {
      if (want[kind] === loadedSounds[kind]) continue;
      if (!want[kind]) Sound.setCustom(kind, null);
      else api.soundData(kind).then(data => { if (view?.sounds?.[kind] === want[kind]) return Sound.setCustom(kind, data?.data || null); }).catch(() => undefined);
    }
    loadedSounds = { ...want };
  }
  /** 把窗口内鼠标像素坐标换算到 72×56 舞台逻辑格（同时兼容桌面居中与极简贴边变换）。 */
  function stageCellAt(x, y) {
    if (!view || !scale) return null;
    let lx, ly;
    if (xf) {
      const p = xf.inverse.transformPoint({ x: x - (stage.offsetLeft + xf.o.x), y: y - (stage.offsetTop + xf.o.y) });
      lx = p.x + xf.o.x; ly = p.y + xf.o.y;
    } else {
      const box = stage.getBoundingClientRect();
      if (!box.width || !box.height) return null;
      lx = x - box.left; ly = y - box.top;
    }
    return { gx: lx / scale, gy: ly / scale };
  }
  function isLive2dInteractiveReady() {
    return Boolean(view && ctl && !dragging && !press && custom() && !themed() && live2dView?.ready);
  }
  /** 双膝跪地认错时的低位头顶原谅热区（实测 kneelApologize 头顶 gY=6.3..9.2，覆盖头顶、耳朵与额头）。 */
  function inKneelHeadZone(x, y) {
    if (!kneelLocked || !view || view.mini) return false;
    const c = stageCellAt(x, y);
    if (!c) return false;
    return c.gx >= 21 && c.gx <= 51 && c.gy >= 5.5 && c.gy <= 26.5;
  }
  /** 头顶与大圆熊猫耳摸摸头热区（桌面全身 + 任务栏底边均可用；严格位于眼眉上方，不抢占脸部单击开气泡）。 */
  function inHeadPatZone(x, y) {
    if (!isLive2dInteractiveReady() || kneelLocked || deskMode().show) return false;
    if (view.mini && edgeOf() !== 'bottom' && !wantsSideWorkLayout()) return false;
    if (!live2dView.hasActionClip?.('headPat')) return false;
    const c = stageCellAt(x, y);
    if (!c) return false;
    return c.gx >= 24.5 && c.gx <= 47.5 && c.gy >= 2.5 && c.gy <= 13.2;
  }
  /** 左/右肩推背感热区（桌面全身 + 任务栏贴底边/左右边工作态均可用；左右严格分离，优先于胸口外缘）。 */
  function inShoulderZone(x, y) {
    if (!isLive2dInteractiveReady() || kneelLocked || deskMode().show) return '';
    if (view.mini && edgeOf() !== 'bottom' && !wantsSideWorkLayout()) return '';
    const c = stageCellAt(x, y);
    if (!c || c.gy < 18.5 || c.gy > 28.5) return '';
    if (c.gx >= 18.5 && c.gx <= 29.0 && live2dView.hasActionClip?.('shoulderL')) return 'left';
    if (c.gx >= 42.5 && c.gx <= 53.5 && live2dView.hasActionClip?.('shoulderR')) return 'right';
    return '';
  }
  /** 胸口正中拉链中线热区（桌面全身 + 任务栏底边/左右边工作态均可用；实测拉链中轴 cx=35.85，与左右胸侧摸胸互不冲突）。 */
  function canZipperTouch() {
    if (!isLive2dInteractiveReady() || kneelLocked || deskMode().show) return false;
    if (view.mini && edgeOf() !== 'bottom' && !wantsSideWorkLayout()) return false;
    return Boolean(live2dView.hasActionClip?.('zipperResist') || live2dView.hasActionClip?.('zipperReveal'));
  }
  function inZipperZone(x, y) {
    if (!canZipperTouch()) return false;
    const c = stageCellAt(x, y);
    if (!c) return false;
    return c.gx >= 34.2 && c.gx <= 37.6 && c.gy >= 23.0 && c.gy <= 36.8;
  }
  /** 胸口交互判定（72×56 舞台逻辑格；支持桌面站姿/桌前态以及任务栏贴底边/左右边工作态；挂载拉链片段时自动避让中线拉链条）。 */
  function inChestZone(x, y) {
    if (!view || !scale || (view.mini && edgeOf() !== 'bottom' && !wantsSideWorkLayout()) || kneelLocked) return false;
    const c = stageCellAt(x, y);
    if (!c) return false;
    if (deskMode().show) return c.gx >= 22 && c.gx <= 50 && c.gy >= 20 && c.gy <= 36;
    const hasShoulders = Boolean(live2dView?.ready && (live2dView.hasActionClip?.('shoulderL') || live2dView.hasActionClip?.('shoulderR')));
    const inChestRect = hasShoulders
      ? (c.gx >= 29 && c.gx <= 42.5 && c.gy >= 22 && c.gy <= 37)
      : (c.gx >= 25 && c.gx <= 47 && c.gy >= 23 && c.gy <= 37);
    if (!inChestRect) return false;
    if (canZipperTouch() && c.gx >= 34.2 && c.gx <= 37.6 && c.gy >= 23.0 && c.gy <= 36.8) return false;
    return true;
  }
  function canChestTouch() {
    if (!isLive2dInteractiveReady() || kneelLocked) return false;
    if (view.mini && edgeOf() !== 'bottom' && !wantsSideWorkLayout()) return false;
    return Boolean(live2dView.hasActionClip?.('chestGuard'));
  }
  /** 裆部护裆拒绝热区（仅桌面全身态，避开胸口与左右膝盖）。 */
  function inGroinZone(x, y) {
    if (!isLive2dInteractiveReady() || view.mini || kneelLocked || deskMode().show) return false;
    if (!live2dView.hasActionClip?.('groinGuard')) return false;
    const c = stageCellAt(x, y);
    if (!c) return false;
    return c.gx >= 29.5 && c.gx <= 42.5 && c.gy >= 37.2 && c.gy <= 43.2;
  }
  /** 左/右膝盖双击热区（仅桌面全身态，左右严格分离；单膝跪地 2 秒追击窗口内放宽另一侧低位膝盖垂直范围）。 */
  function inKneeZone(x, y, now = Date.now()) {
    if (!isLive2dInteractiveReady() || view.mini || kneelLocked || deskMode().show) return '';
    const c = stageCellAt(x, y);
    if (!c) return '';
    const qteActive = Boolean(kneeDropSide && now <= kneeDropUntil && live2dView.hasActionClip?.('kneelApologize'));
    const yMin = qteActive ? 35.5 : 43.3;
    const yMax = qteActive ? 53.5 : 52.8;
    if (c.gy < yMin || c.gy > yMax) return '';
    if (c.gx >= 23.0 && c.gx <= 35.8) {
      if (live2dView.hasActionClip?.('kneeDropL') || (qteActive && kneeDropSide === 'right')) return 'left';
    }
    if (c.gx >= 36.0 && c.gx <= 49.0) {
      if (live2dView.hasActionClip?.('kneeDropR') || (qteActive && kneeDropSide === 'left')) return 'right';
    }
    return '';
  }
  /** 进入最高优先级双膝跪地认错循环：优先经由单膝→双膝专用过渡桥梁平滑接入，屏蔽 Agent 工作/待机/提醒/其他戳击直到点低位头顶原谅。 */
  function enterKneelApologize(fromSide = '') {
    if (!ctl || !live2dView?.hasActionClip?.('kneelApologize')) return false;
    kneelLocked = true;
    kneeDropSide = '';
    kneeDropUntil = 0;
    if (ctl.drowse !== 'awake') ctl.drowse = 'awake';
    ctl.dur.kneelApologize = Infinity;
    const bridge = fromSide === 'left' ? 'kneeDropLToApologize' : (fromSide === 'right' ? 'kneeDropRToApologize' : '');
    const fromDropAct = fromSide === 'left' ? 'kneeDropL' : (fromSide === 'right' ? 'kneeDropR' : '');
    if (bridge && fromDropAct && ctl.action === fromDropAct && live2dView.hasActionClip?.(bridge)) {
      // 由 Live2dView 以 60fps 零停顿直连 11/12 -> kneeDrop*ToApologize -> kneelApologize，避免 10Hz Controller 拍尾 100ms 停顿
      ctl.queue = [];
      ctl.trigger('kneelApologize');
    } else {
      ctl.queue = [];
      ctl.trigger('kneelApologize');
    }
    return true;
  }
  /** 点低位头顶原谅：解除最高优先级锁并播放松气爬起动画（若已挂载 kneelForgive），随后恢复常态。 */
  function forgiveKneel() {
    if (!kneelLocked || !ctl) return false;
    kneelLocked = false;
    kneeDropSide = '';
    kneeDropUntil = 0;
    ctl.queue = [];
    if (live2dView?.ready && live2dView.hasActionClip?.('kneelForgive')) {
      ctl.trigger('kneelForgive');
    } else if (ctl.action === 'kneelApologize' || ctl.action === 'kneeDropLToApologize' || ctl.action === 'kneeDropRToApologize') {
      ctl.action = null;
      ctl.at = 0;
    }
    return true;
  }
  /** 双击左/右膝盖：单膝立刻跪下开启 2.2 秒挣扎追击窗口；窗口内双击另一膝盖直接锁进双膝跪地认错。 */
  function triggerKneeDoubleClick(side, now = Date.now()) {
    if (!isLive2dInteractiveReady() || view.mini || kneelLocked) return false;
    if (ctl.drowse !== 'awake') ctl.drowse = 'awake';
    if (kneeDropSide && kneeDropSide !== side && now <= kneeDropUntil && live2dView.hasActionClip?.('kneelApologize')) {
      return enterKneelApologize(kneeDropSide);
    }
    const act = side === 'left' ? 'kneeDropL' : 'kneeDropR';
    if (!live2dView.hasActionClip?.(act)) return false;
    kneeDropSide = side;
    kneeDropUntil = now + KNEE_QTE_MS;
    ctl.queue = [];
    ctl.trigger(act);
    return true;
  }
  /** 两段式拉链中线单击：首击 zipperResist（01→13→01）拉一半立刻护回；播中再点若挂载 zipperResistToReveal 则从抵抗峰值直切 13→14→01 过渡桥梁，否则或窗口内延迟再点播独立 zipperReveal（01→14→01）。 */
  function triggerZipperTouch(now = Date.now()) {
    if (!canZipperTouch()) return false;
    const hasResist = Boolean(live2dView.hasActionClip?.('zipperResist'));
    const hasBridge = Boolean(live2dView.hasActionClip?.('zipperResistToReveal'));
    const hasReveal = Boolean(live2dView.hasActionClip?.('zipperReveal'));
    const resistMs = live2dView.actionClipDurationMs?.('zipperResist') || 3200;
    const revealMs = live2dView.actionClipDurationMs?.('zipperReveal') || 3600;
    if (ctl.drowse !== 'awake') ctl.drowse = 'awake';
    const cur = ctl.action;
    if (cur === 'zipperResist') {
      const info = live2dView.activeClipInfo?.();
      const playingResist = Boolean(info && info.action === 'zipperResist' && !info.bridge && !info.windDown);
      const dur = (playingResist && info.durationMs) || resistMs;
      const el = playingResist ? (info.elapsedMs || 0) : 0;
      if (playingResist && hasBridge && dur > 0 && el <= dur * 0.72) {
        const bMs = live2dView.actionClipDurationMs?.('zipperResistToReveal') || revealMs;
        zipperYieldUntil = Math.max(zipperYieldUntil, now + bMs + ZIPPER_YIELD_MS);
        ctl.queue = [];
        ctl.trigger('zipperResistToReveal');
        return true;
      }
      if (hasReveal) {
        const remMs = playingResist ? Math.max(0, dur - el) : resistMs;
        zipperYieldUntil = Math.max(zipperYieldUntil, now + remMs + revealMs + ZIPPER_YIELD_MS);
        if (!ctl.queue.includes('zipperReveal')) ctl.queue.push('zipperReveal');
      }
      return true;
    }
    if (cur === 'zipperResistToReveal' || cur === 'zipperReveal') {
      const info = live2dView.activeClipInfo?.();
      const remMs = (info && info.action === cur && info.durationMs > 0)
        ? Math.max(0, info.durationMs - (info.elapsedMs || 0))
        : 0;
      zipperYieldUntil = Math.max(zipperYieldUntil, now + remMs + revealMs + ZIPPER_YIELD_MS);
      if (hasReveal && !ctl.queue.includes('zipperReveal')) ctl.queue.push('zipperReveal');
      return true;
    }
    const yielding = hasReveal && now < zipperYieldUntil;
    const nextAction = (yielding || !hasResist) ? 'zipperReveal' : 'zipperResist';
    const nextMs = nextAction === 'zipperReveal' ? revealMs : resistMs;
    zipperYieldUntil = now + nextMs + ZIPPER_YIELD_MS;
    ctl.queue = [];
    ctl.trigger(nextAction);
    return true;
  }
  /** 两段式点胸：初次触发护胸→折服（chestGuard），播中再点若挂载 chestGuardToEndure 则从抱胸峰值直切隐忍桥梁，否则队列续排 chestEndure。 */
  function triggerChestTouch(now = Date.now()) {
    if (!canChestTouch()) return false;
    const hasEndure = Boolean(live2dView.hasActionClip?.('chestEndure'));
    const hasBridge = Boolean(live2dView.hasActionClip?.('chestGuardToEndure'));
    const guardMs = live2dView.actionClipDurationMs?.('chestGuard') || 3500;
    const endureMs = live2dView.actionClipDurationMs?.('chestEndure') || 3300;
    if (ctl.drowse !== 'awake') ctl.drowse = 'awake';
    const cur = ctl.action;
    if (cur === 'chestGuard') {
      const info = live2dView.activeClipInfo?.();
      const playingGuard = Boolean(info && info.action === 'chestGuard' && !info.bridge && !info.windDown);
      const dur = (playingGuard && info.durationMs) || guardMs;
      const el = playingGuard ? (info.elapsedMs || 0) : 0;
      if (playingGuard && hasBridge && dur > 0 && el <= dur * 0.72) {
        const bMs = live2dView.actionClipDurationMs?.('chestGuardToEndure') || endureMs;
        chestYieldUntil = Math.max(chestYieldUntil, now + bMs + CHEST_YIELD_MS);
        ctl.queue = [];
        ctl.trigger('chestGuardToEndure');
        return true;
      }
      const nextAction = hasEndure ? 'chestEndure' : 'chestGuard';
      const nextMs = nextAction === 'chestEndure' ? endureMs : guardMs;
      const remMs = playingGuard ? Math.max(0, dur - el) : guardMs;
      chestYieldUntil = Math.max(chestYieldUntil, now + remMs + nextMs + CHEST_YIELD_MS);
      if (!ctl.queue.includes(nextAction)) ctl.queue.push(nextAction);
      return true;
    }
    if (cur === 'chestEndure' || cur === 'chestGuardToEndure') {
      const nextAction = hasEndure ? 'chestEndure' : 'chestGuard';
      const nextMs = nextAction === 'chestEndure' ? endureMs : guardMs;
      const info = live2dView.activeClipInfo?.();
      const remMs = (info && info.action === cur && info.durationMs > 0)
        ? Math.max(0, info.durationMs - (info.elapsedMs || 0))
        : 0;
      chestYieldUntil = Math.max(chestYieldUntil, now + remMs + nextMs + CHEST_YIELD_MS);
      if (!ctl.queue.includes(nextAction)) ctl.queue.push(nextAction);
      return true;
    }
    const yielding = hasEndure && now < chestYieldUntil;
    const nextAction = yielding ? 'chestEndure' : 'chestGuard';
    const nextMs = nextAction === 'chestEndure' ? endureMs : guardMs;
    chestYieldUntil = now + nextMs + CHEST_YIELD_MS;
    ctl.queue = [];
    ctl.trigger(nextAction);
    return true;
  }
  /** 点了一下：最高优先级跪地态点低位头顶原谅；摸头/双肩/护裆/拉链中线即时反应；双膝 QTE；胸口两段式（含底边）；其余保持单击气泡/双击戳/四连张望。 */
  function tap() {
    const now = Date.now();
    const x = pressX, y = pressY;
    if (kneelLocked) {
      clearTimeout(tapTimer); tapTimer = 0;
      clicks.n = 0;
      if (inKneelHeadZone(x, y)) {
        forgiveKneel();
        draw(true);
      }
      return;
    }
    if (inHeadPatZone(x, y)) {
      clearTimeout(tapTimer); tapTimer = 0;
      clicks.n = 0;
      if (ctl.drowse !== 'awake') ctl.drowse = 'awake';
      ctl.queue = [];
      ctl.trigger('headPat');
      draw(true);
      return;
    }
    if (inZipperZone(x, y)) {
      clearTimeout(tapTimer); tapTimer = 0;
      clicks.n = 0;
      if (triggerZipperTouch(now)) {
        draw(true);
        return;
      }
    }
    const shoulderSide = inShoulderZone(x, y);
    const hitGroin = !shoulderSide && inGroinZone(x, y);
    if (shoulderSide || hitGroin) {
      clearTimeout(tapTimer); tapTimer = 0;
      clicks.n = 0;
      if (ctl.drowse !== 'awake') ctl.drowse = 'awake';
      const act = shoulderSide ? (shoulderSide === 'left' ? 'shoulderL' : 'shoulderR') : 'groinGuard';
      ctl.queue = [];
      ctl.trigger(act);
      draw(true);
      return;
    }
    const n = clicks.press(now);
    const kneeSide = inKneeZone(x, y, now);
    const hitChest = !kneeSide && inChestZone(x, y) && canChestTouch();
    if (kneeSide && n >= 2) {
      clearTimeout(tapTimer); tapTimer = 0;
      clicks.n = 0;
      if (triggerKneeDoubleClick(kneeSide, now)) {
        draw(true);
        return;
      }
    }
    if (n === 4 && !hitChest && !kneeSide) ctl?.trigger('lookaround');
    else if (n >= 2) {
      if (!hitChest || !triggerChestTouch(now)) ctl?.trigger('poke');
    }
    draw();
    clearTimeout(tapTimer);
    tapTimer = setTimeout(() => {
      tapTimer = 0;
      if (dragging || press || kneelLocked || clicks.settle(Date.now()) !== 1) return;
      api.click();
      // 点到支持胸口交互的 Live2D 宠物胸口（桌面与贴底边均支持）：气泡照开，同时触发两段式护胸/折服隐忍反应
      if (hitChest && canChestTouch() && ctl) {
        triggerChestTouch(Date.now());
        draw();
        return;
      }
      // 主题包写了点左边 / 右边的反应：气泡照开，宠物顺便往被点的那边缩一下
      const side = x < stage.getBoundingClientRect().left + stage.offsetWidth / 2 ? 'clickLeft' : 'clickRight';
      if (themed() && !view.mini && ctl && !ctl.action && themeView.theme.reactions[side]) { ctl.trigger(side === 'clickLeft' ? 'tapLeft' : 'tapRight'); draw(); }
    }, clicks.gap + 20);
  }
  /** 能不能转晕：平时空闲、没在做动作、没被拖着、不在极简模式、不在双膝跪地锁定态；内置宠物都能，主题包和图片宠物要有晕的动画。 */
  function canDizzy() {
    if (!view || !ctl || view.mini || dragging || press || kneelLocked || ctl.action || ctl.stateOf(ctx()) !== 'idle') return false;
    if (!custom()) return true;
    if (themed()) return !!themeView.theme.states.dizzy;
    if (pack?.live2d && (pack.live2d.motions?.dizzy || pack.live2d.expressions?.dizzy || live2dView?.hasNativeActions?.() || live2dView?.hasActionClip?.('dizzy'))) return true;
    return !!pack?.images?.dizzy;
  }
  stage.addEventListener('pointerup', () => release(true));
  stage.addEventListener('lostpointercapture', () => release(false));
  stage.addEventListener('pointercancel', () => release(false));
  window.addEventListener('pointerup', () => { if (press) release(false); });
  window.addEventListener('pointercancel', () => { if (press) release(false); });
  window.addEventListener('blur', () => { if (press) release(false); });
  // 兜底：窗口里任何东西都不走浏览器自带的拖放
  document.addEventListener('dragstart', event => event.preventDefault());
  document.addEventListener('contextmenu', event => { event.preventDefault(); if (hitAt(event.clientX, event.clientY)) api.menu(); });

  api.onState(apply);
  api.onPack(next => { setPack(next); draw(); });
  api.onDeskPack?.(next => { deskPack = next || null; lastDeskSig = ''; draw(true); });
  api.onLive2dCore?.(status => {
    if (!pack?.live2d || !live2dView) return;
    if (status?.installed === false && !pack.live2d.hasLocalCore) {
      live2dView.unload();
      live2dView.status = 'missing-core';
      live2dView.error = '未导入 live2dcubismcore.min.js';
      lastDeskSig = '';
      if (view) syncCanvasBuffers();
      draw(true);
      return;
    }
    loadLive2dForPack(pack);
  });
  window.addEventListener('beforeunload', () => { clearTimeout(press?.upTimer); live2dView?.dispose(); });
  api.onCursor(rel => {
    // 鼠标在动：眼睛要跟着转，空闲降下来的帧率马上回到设置值
    cursorAt = Date.now();
    if (capTimer && capFps < petFps) retuneFrameCap();
    // 点击穿透时收不到 mousemove（主进程不再用 forward 的全局鼠标钩子）：用主进程轮询到的窗口内坐标判断鼠标在不在宠物身上。
    // 光标已经出了窗口范围（cx 为空）而还挂着 hover：漏掉的 mouseleave，补上；
    // Raw Input 相对位移事件（raw: true）不含窗口内坐标，绝不能拿来清除 hover / 切回点击穿透！
    if (rel.raw !== true) {
      lastCursorRel = { x: rel.x, y: rel.y };
      if (rel.cx != null) lastCursorIn = { x: rel.cx, y: rel.cy };
      else lastCursorIn = null;
      // 按下后如果松手/失捕事件被全屏窗口或系统吞掉，窗口会卡在点击穿透态；
      // 未进入拖拽却已远离按下点（超过 5px 拖拽门槛两倍以上）或移出窗口后超时未拖起，立即释放残留 press 恢复悬停。
      if (press && !dragging) {
        const movedFar = rel.cx != null
          ? Math.hypot(rel.cx - pressX, rel.cy - pressY) >= 12
          : (press.rx != null ? Math.hypot(rel.x - press.rx, rel.y - press.ry) >= 12 : Date.now() - press.at >= 200);
        if (movedFar) release(false);
      }
      if (!dragging && !press) {
        if (rel.cx != null) setHover(hitAt(rel.cx, rel.cy));
        else if (hovering) setHover(false);
      }
    }
    if (!ctl) return;
    // 鼠标位置是按屏幕算的：宠物贴左边且走 CSS 镜像时左右翻着、倒挂时上下左右都反着，眼睛要反过来看；原生左探头不镜像，横向不取反
    const edge = edgeOf();
    const prevLookX = ctl.look.x, prevLookY = ctl.look.y;
    const flipX = edge === 'top' || (edge === 'left' && !usesNativeLive2dPeek());
    ctl.aim(flipX ? -rel.x : rel.x, edge === 'top' ? -rel.y : rel.y);
    let interruptedFidget = false;
    if (!kneelLocked && desk && view?.desk === true && !view.mini && rel.mx != null && rel.my != null) {
      const now = Date.now();
      if (desk.onMouseMove(rel.mx, rel.my, now)) {
        if (desk.isUserActive(now)) {
          if (ctl.isFidgetAction()) interruptedFidget = true;
          ctl.noteInput(now);
        }
        wakeDeskAnim();
      }
    }
    let dizzy = false;
    if (!canDizzy()) spin.reset();
    else if (spin.add(rel.x, rel.y)) { ctl.trigger('dizzy'); dizzy = true; }
    if (dizzy || interruptedFidget) {
      draw(true);
      return;
    }
    // 高频光标事件不再每帧同步重绘整张 #dp-desk 画布（由按 petFps 限帧的 wakeDeskAnim 驱动），
    // 仅即时更新眼睛朝向，大幅降低 300Hz 透明置顶窗的 GPU/DWM 合成开销。
    if (themed()) {
      if (desk?.covering) themeView.look(0, 0);
      else themeView.look(ctl.look.x / 2, ctl.look.y / 1.5);
    } else if (custom() && (ctl.look.x !== prevLookX || ctl.look.y !== prevLookY) && (isPuppetBodyActive(deskMode()) || isLive2dActive(deskMode()))) {
      wakeDeskAnim();
    } else if (!custom() && (ctl.look.x !== prevLookX || ctl.look.y !== prevLookY)) {
      const now = Date.now();
      const dm = deskMode(now);
      const baseCtx = { ...ctx(now), deskPaws: dm.show && dm.hands ? 'hide' : null };
      grid = dm.poseIdle
        ? Pet.drawPet(view.pet, { ...baseCtx, state: 'idle', phase: null, tasks: 0, subagents: 0, t: ctl.t, action: null, at: 0, look: desk?.covering ? { x: 0, y: 0 } : ctl.look, from: ctl.from, nervous: false })
        : ctl.frame(baseCtx);
      Pet.paint(canvas, grid, pixel);
    }
  });
  api.onInput?.(event => {
    if (!event || !desk) return;
    if (view && (view.desk !== true || view.mini) && !(event.type === 'password' && !event.active)) return;
    const now = Date.now();
    let dirty = false;
    if (event.type === 'password') dirty = desk.setPassword(event.active, now);
    else if (event.type === 'key') dirty = desk.onKey(event, now);
    else if (event.type === 'keyup') dirty = desk.onKeyUp(event, now);
    else if (event.type === 'mouse') {
      // 硬件左键已松开却迟迟未收到窗口 pointerup（如松手落在全屏游戏上）：延迟兜底释放，避免抢跑正常单击
      if (press) {
        if (!event.left) {
          const stale = press;
          clearTimeout(stale.upTimer);
          stale.upTimer = setTimeout(() => { if (press === stale) release(false); }, 120);
        } else if (press.upTimer) {
          clearTimeout(press.upTimer);
          press.upTimer = 0;
        }
      }
      dirty = desk.onMouseButton(event.left, event.right, now);
    }
    if (view && ctl) {
      // 任何真实键盘/鼠标点击（包括密码框期间的打字与进入密码框）都刷新活跃计时、延后并立刻打断随机待机动画
      if (!kneelLocked && (event.type === 'key' || (event.type === 'mouse' && (event.left || event.right)) || (event.type === 'password' && event.active))) {
        ctl.noteInput(now);
        if (event.type !== 'password') runWithSleepOutWake(() => ctl.rouse());
      }
      if (dirty) {
        draw(true);
        wakeDeskAnim();
      }
    }
  });
  window.addEventListener('resize', () => {
    if (view && (window.devicePixelRatio || 1) !== lastDpr) { size(); draw(true); }
    layout();
  });
  api.onIdle(seconds => { idleSec = seconds; if (!kneelLocked && ctl) runWithSleepOutWake(() => ctl.idle(seconds)); });
  api.onEvent(event => {
    if (!event) return;
    // 对话气泡开着：悬停提示别再叠在气泡上；极简模式下探出来对着气泡
    if (event.type === 'bubble') {
      document.body.classList.toggle('talking', event.open === true);
      if (view?.mini) { if (event.open === true) peek(true); else if (edgeOf() === 'bottom' || !hovering) peek(false); }
      return;
    }
    if (!ctl) return;
    if (kneelLocked) {
      if (event.type === 'fly') { ctl.trigger('drag'); draw(); }
      else if (event.type === 'landed') { clearTimeout(landTimer); ctl.trigger('kneelApologize'); draw(); }
      return;
    }
    if (event.type === 'celebrate') { ctl.trigger('celebrate'); chime('done'); if (view?.mini) peek(true, 4000); }
    else if (event.type === 'alert') {
      // 出错停下优先切工作位红叉牌（workError）或回落受惊；问你/等你确认优先切黄问号牌（workWait）或回落挥手；额度用完只响一声
      const edge = edgeOf();
      const canWorkAlert = Boolean(live2dView?.ready && (!view?.mini || edge === 'bottom' || edge === 'left' || edge === 'right'));
      let edgeWorkSign = false;
      if (event.kind === 'error') {
        if (canWorkAlert && live2dView.hasActionClip?.('workError')) {
          ctl.trigger('workError');
          edgeWorkSign = edge === 'bottom' || edge === 'left' || edge === 'right';
        } else {
          ctl.trigger(themed() ? 'error' : 'startle');
        }
      } else if (event.kind === 'waiting' || event.kind === 'ask') {
        if (canWorkAlert && live2dView.hasActionClip?.('workWait')) {
          ctl.trigger('workWait');
          edgeWorkSign = edge === 'bottom' || edge === 'left' || edge === 'right';
        } else {
          ctl.trigger('wave');
        }
      }
      chime(event.kind);
      if (edgeWorkSign) layout();
      else if (view?.mini) peek(true, 4000);
    }
    else if (event.type === 'restock') ctl.trigger('restock', event.from);
    else if (event.type === 'fly') ctl.trigger('drag');
    else if (event.type === 'landed') {
      clearTimeout(landTimer);
      if (view?.mini) {
        if (ctl.action === 'drag') { ctl.action = null; ctl.at = 0; }
      } else {
        ctl.trigger('land');
      }
    }
    draw();
  });
  api.ready().then(data => { deskPack = data?.deskPack || null; setPack(data?.pack || null, data?.view?.outfitsEnabled ? (data?.view?.outfit || '') : ''); apply(data?.view); }).catch(() => undefined);

  /*
   * CSS 动画限帧：主题包宠物的 SVG 自带无限循环的 CSS 动画（呼吸、眨眼、蹦跳），极简模式倒挂时舞台在摆，眼睛跟鼠标用很短的 transition。
   * 浏览器按显示器刷新率画这些动画：用户的屏幕是 300 Hz，这个透明、置顶的窗口就每秒重画 300 次，Windows 也要跟着每秒重新合成 300 次
   * （实测 GPU 进程常驻约 30% 单核、宠物窗口约 35%），鼠标跟着一顿一顿（2026-11-09 用户反馈，关掉桌宠就好）。
   * 这里把窗口里所有动画（含主题 SVG 所在的 Shadow DOM）接过来：一出现就暂停，再按每秒 petFps 帧手动推进时间。
   * 动画本身的节奏不变，只是每秒画的次数封顶；像素画 30 帧看不出区别。窗口藏起来时不推进。
   * 帧率在桌宠设置里选（30 / 60 / 120，默认 30），随状态一起送来（view.fps）。
   */
  const FPS_CHOICES = [30, 60, 120];
  /*
   * 空闲降帧（0.4.7）：没任务、没在做动作、鼠标 1.5 秒内没动、也没在键鼠互动时，主题动画（呼吸、眨眼）每秒 15 帧就够了，
   * 打盹、睡着时每秒 10 帧。界面是 CPU 光栅化（主进程 disable-gpu-rasterization），这个透明置顶窗口每一帧都要软件重画，
   * 用户反馈只挂着桌宠，宠物窗口 + GPU 进程也常驻 20%～40% 单核（2026-11-28）。干活、做动作、拖动、鼠标在动时回到设置的帧率。
   */
  const REST_FPS = 15, SLEEP_FPS = 10, MINI_WORK_FPS = 24, WORK_PASSIVE_FPS = 30, CURSOR_ACTIVE_MS = 1500;
  let petFps = 30, capTimer = null, capFps = 0, cursorAt = 0, screenPaused = false;
  const adopted = new WeakMap();
  const timelineNow = () => document.timeline.currentTime ?? performance.now();
  function adopt(animation) {
    if (adopted.has(animation)) return;
    // 记下它在文档时间线上「从哪一刻开始」：之后 currentTime = 现在 - 起点，节奏和自己播放时一样
    adopted.set(animation, timelineNow() - (animation.currentTime ?? 0));
    try { animation.pause(); } catch { /* 已经被取消了 */ }
  }
  function petAnimations() {
    const list = document.getAnimations();
    const inner = svgHost.shadowRoot?.getAnimations?.() || [];
    for (const animation of inner) if (!list.includes(animation)) list.push(animation);
    return list;
  }
  function stepAnimations() {
    if (document.visibilityState === 'hidden') { stopFrameCap(); return; }
    const animations = petAnimations();
    if (!animations.length) { stopFrameCap(); return; }
    const now = timelineNow();
    let hasActive = false;
    for (const animation of animations) {
      adopt(animation);
      const at = now - adopted.get(animation);
      // 放完了的一次性动画停在最后一格，不再每格去碰它
      const end = animation.effect?.getComputedTiming?.().endTime;
      if (Number.isFinite(end) && at >= end && (animation.currentTime ?? 0) >= end) continue;
      hasActive = true;
      if (animation.currentTime !== at) try { animation.currentTime = Number.isFinite(end) ? Math.min(at, end) : at; } catch { /* 已经被取消了 */ }
    }
    if (!hasActive) stopFrameCap();
  }
  function stopFrameCap() {
    if (capTimer) { clearInterval(capTimer); capTimer = null; }
  }
  /** 现在该按每秒几帧推进：交互/键鼠打字时按设置满帧；空闲/打盹/贴边被动工作自动降帧省 CPU/GPU。 */
  function wantFps(now = Date.now()) {
    if (!view || !ctl || dragging || press || ctl.action || hovering || peeking || now < glideUntil || live2dView?.isBlending?.() || now - cursorAt < CURSOR_ACTIVE_MS) return petFps;
    if (desk && view.desk === true && !view.mini && (desk.isUserActive(now) || desk.covering)) return petFps;
    const state = ctl.stateOf(ctx(now));
    if (state === 'sleep' || state === 'doze') return Math.min(petFps, SLEEP_FPS);
    if (state === 'idle') return Math.min(petFps, REST_FPS);
    if (view.mini) return Math.min(petFps, MINI_WORK_FPS);
    return Math.min(petFps, WORK_PASSIVE_FPS);
  }
  function ensureFrameCap() {
    if (reduced.matches || screenPaused) { stopFrameCap(); return; }
    if (capTimer || document.visibilityState === 'hidden') return;
    if (!petAnimations().length) return;
    capFps = wantFps();
    capTimer = setInterval(stepAnimations, Math.round(1000 / capFps));
  }
  /** 状态变了（醒了、开始干活、鼠标动了）：帧率不一样就换一个定时器，下一格就按新帧率走。 */
  function retuneFrameCap() {
    if (!capTimer) return;
    if (wantFps() === capFps) return;
    stopFrameCap();
    ensureFrameCap();
  }
  // 新动画一出现就接过来（鼠标在动时眼睛的 transition 一直在换新的），不让它先按 300 Hz 跑到下一格
  const onAnimationStart = event => {
    if (reduced.matches) return;
    for (const animation of event.target.getAnimations?.() || []) adopt(animation);
    ensureFrameCap();
  };
  for (const target of [document, svgHost.shadowRoot].filter(Boolean)) {
    target.addEventListener('animationstart', onAnimationStart, true);
    target.addEventListener('transitionrun', onAnimationStart, true);
  }
  const syncHiddenOrPaused = () => {
    const paused = screenPaused || document.visibilityState === 'hidden';
    live2dView?.setPageHidden?.(paused);
    if (paused) {
      stopFrameCap();
      if (deskTimer) { clearTimeout(deskTimer); deskTimer = 0; }
      if (animTimer) { clearTimeout(animTimer); animTimer = 0; }
    } else {
      ensureFrameCap();
      if (view && ctl && live2dView?.ready && !reduced.matches) wakeDeskAnim();
    }
  };
  document.addEventListener('visibilitychange', syncHiddenOrPaused);
  api.onPaused?.((paused) => {
    if (screenPaused === Boolean(paused)) return;
    screenPaused = Boolean(paused);
    // 锁屏时正抓着：松手那一下收不到，先放下
    if (screenPaused) release(false);
    syncHiddenOrPaused();
  });
  // 系统「减弱动态效果」实时切换时，立即定格或恢复静态关键姿态与限帧循环
  reduced.addEventListener?.('change', () => {
    if (reduced.matches) {
      stopFrameCap();
      if (animTimer) { clearTimeout(animTimer); animTimer = 0; }
      if (deskTimer) { clearTimeout(deskTimer); deskTimer = 0; }
      animSet = null;
      hideAnimCanvas();
    }
    if (view && ctl) {
      layout();
      draw(true);
      if (!reduced.matches) ensureFrameCap();
    }
  });
  function setFrameCap(fps) {
    const next = FPS_CHOICES.includes(Number(fps)) ? Number(fps) : 30;
    const changed = next !== petFps;
    petFps = next;
    if (changed && capTimer) { stopFrameCap(); }
    ensureFrameCap();
  }
  setFrameCap(30);
  // 测试用：看现在接管了几个动画、帧率上限多少
  window.__petFrameCap = { get fps() { return petFps; }, get running() { return capTimer ? capFps : 0; }, want: () => wantFps(), adopted: () => petAnimations().filter(animation => adopted.has(animation) && animation.playState === 'paused').length, total: () => petAnimations().length };

  // 每秒 10 帧；系统开了「减少动画」时每秒 2 帧、不做随机小动作。窗口被藏起来的时候不画；静止时跳过桌面重绘保持零空转
  let last = 0;
  setInterval(() => {
    if (!view || !ctl || screenPaused || document.visibilityState === 'hidden') return;
    const now = Date.now();
    if (reduced.matches && now - last < 500) return;
    last = now;
    const holdClipRetract = Boolean(ctl.action && live2dView?.ready && live2dView.isClipPending?.());
    if (kneelLocked) {
      if (!dragging && ctl.action !== 'kneelApologize' && ctl.action !== 'kneeDropLToApologize' && ctl.action !== 'kneeDropRToApologize') ctl.trigger('kneelApologize');
    } else if (kneeDropSide && now > kneeDropUntil && ctl.action !== 'kneeDropL' && ctl.action !== 'kneeDropR') {
      kneeDropSide = '';
      kneeDropUntil = 0;
    }
    ctl.tick(ctx(), now);
    if (holdClipRetract && ctl.action) ctl.at = 0;
    // 经由 A→B 直达过渡接入目标片段峰值收尾时，目标片段播完退场后立刻交还常态，避免残留半程空等
    if (!holdClipRetract && ctl.action && !kneelLocked && live2dView?.ready) {
      const ci = live2dView.activeClipInfo?.();
      if (ci && ci.action === ctl.action && ci.seekStartMs > 0 && ci.exited) {
        ctl.action = null;
        ctl.at = 0;
      }
    }
    retuneFrameCap();
    syncMouseSide();
    const deskBusy = desk ? desk.step(now, reduced.matches) : false;
    const deskUserActive = Boolean(desk && view?.desk === true && !view.mini && (desk.isUserActive(now, effectiveLive2d()?.idleDeskMs || 0) || desk.covering));
    const triggeredWorkFidget = Boolean(stepWorkFidget(now, deskUserActive));
    draw(deskBusy || triggeredWorkFidget);
  }, 100);
  // 调试/测试用：暴露当前桌宠键鼠桌面状态快照（不含任何隐私历史，仅瞬时在屏渲染态）
  window.__petDesk = {
    state: () => ({
      visible: !!deskCanvas && !deskCanvas.hidden,
      desk: stage.dataset.desk || '',
      style: view?.deskStyle || 'white',
      outfit: view?.outfit || '',
      deskPackId: deskPack?.id || '',
      hands: stage.dataset.deskHands === '1',
      customHands: stage.dataset.deskCustomHands === '1',
      puppet: stage.dataset.deskPuppet === '1',
      riggedArms: Boolean(Puppet && custom() && !themed() && Puppet.hasRiggedArms(pack?.desk)),
      live2d: pack?.live2d && live2dView ? {
        status: live2dView.status,
        outfitId: live2dView.outfitId || '',
        clipPolicy: live2dView.clipPolicy || 'inherit',
        active: isLive2dActive(deskMode()),
        mode: pack.live2d.mode || 'full',
        split: isLive2dSplit(deskMode()),
        hideDesk: live2dView.ready ? live2dView.hidesDesk(effectiveDesk()) : false,
        nativePeek: live2dView.ready ? Boolean(live2dView.supportsNativePeek?.()) : false,
        bespokeEdgePeek: live2dView.ready ? Boolean(live2dView.supportsBespokeEdgePeek?.()) : false,
        hideGroundParts: live2dView.ready ? Boolean(live2dView.shouldHideGroundParts?.()) : false,
        peekVariant: live2dView.ready ? (live2dView.ctrl?.peekVariantActive || '') : '',
        hasBackground: live2dView.ready ? live2dView.hasBackground() : false,
        keyOverlays: live2dView.ready ? live2dView.hasKeyOverlays() : false,
        activeKeys: live2dView.ready ? { left: live2dView.ctrl?.activeLeftKey || null, right: live2dView.ctrl?.activeRightKey || null } : null,
        coreSource: live2dView.coreSource || '',
        actionClips: live2dView.ready && live2dView.actionClipDurations ? Object.keys(live2dView.actionClipDurations()) : [],
        actionTransitions: live2dView.ready && live2dView.actionTransitionKeys ? live2dView.actionTransitionKeys() : [],
        activeClip: live2dView.ready ? (live2dView.activeClipInfo?.() || null) : null,
        hasWorkStateClip: live2dView.ready ? Boolean(live2dView.hasWorkStateClip?.()) : false,
        bottomWorkBadgeLeft,
        sideWorkLayoutActive,
        workLaptopActive: live2dView.ready ? Boolean(live2dView.isWorkLaptopActive?.()) : false,
        chestYielding: Date.now() < chestYieldUntil,
        zipperYielding: Date.now() < zipperYieldUntil,
        poseAnchor: live2dView.ready ? (live2dView._poseAnchor || '01') : '',
        kneelLocked,
        kneeDropSide,
        kneeQteActive: Boolean(kneeDropSide && Date.now() <= kneeDropUntil),
        fidgets: ctl?.fidgets ? [...ctl.fidgets] : [],
        workFidgetNextAt,
        error: live2dView.error || '',
      } : null,
      image: stage.dataset.image || '',
      hiddenThemeHands: hiddenThemeHands.length,
      covering: !!desk?.covering,
      passwordActive: !!desk?.passwordActive,
      manualPrivacy: !!desk?.manualPrivacy,
      floats: (desk?.floats || []).map(f => f.key),
      heldKeys: desk ? desk.heldKeys.size : 0,
      mouse: desk ? desk.mousePos() : null,
      mouseLeft: !!desk?.mouseLeft,
      mouseRight: !!desk?.mouseRight,
      customColor,
      crabHint,
    }),
  };
})();
