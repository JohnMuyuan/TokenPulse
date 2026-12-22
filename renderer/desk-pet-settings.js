/*
 * 「桌宠」页（0.3.61）：打开 / 关闭桌宠、选宠物（三只内置 + 导入的自定义宠物）、大小透明度这些外观、额度跟哪个账号。
 * 设置照常存进 prefs.json（api.writePrefs），主进程的 applyPrefs 落实到宠物窗口（src/main/desk-pet.ts）。
 * 预览用的是和桌宠窗口同一份像素画（pet-engine.js），状态取桌宠现在的（剩余额度、在不在干活）。
 * 用到 app.js 里的公共函数（el / icon / $ / api / toast / optionSelect），所以要在它后面加载。
 */
(function () {
  const Pet = window.PulsePet;
  const Desk = window.PulsePetDesk;
  const pet = api.deskPet;
  // 带数字、名字的句子按语言直接拼好（节点标 translate=no）；固定的文字交给 i18n.js 的词典
  const isEn = () => window.PulseI18n?.lang?.() === 'en';
  const L = (zh, en) => isEn() ? en : zh;
  const T = text => (isEn() && window.PulseI18n?.t ? window.PulseI18n.t(text) : text);
  const currentTheme = () => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
  const BUILT_IN = [
    { id: 'squirrel', name: '松鼠 · 栗栗', line: '额度是身边的橡果堆，干活时侧过身来回搬橡果。' },
    { id: 'hamster', name: '仓鼠 · 豆豆', line: '腮帮子越鼓额度越多，干活时在跑轮里冲刺。' },
    { id: 'octopus', name: '章鱼 · 墨墨', line: '身体颜色表示额度，每条举起的触手抱着一个任务。' },
  ];
  const S = { prefs: null, packs: [], deskPacks: [], deskPackData: {}, outfits: {}, outfitsEnabled: false, accounts: [], view: null, visible: false, images: {}, sounds: {}, live2dCore: { installed: false } };
  const N = {};
  const SCALE_MIN = 1, SCALE_MAX = 8, SCALE_STEP = 0.25;
  let built = false, frameTimer = 0, statusTimer = 0, loadSeq = 0, saving = 0, lastDeskTheme = '';
  let previews = [], deskPreviews = [];
  let scaleTimer = 0, pendingScale = null, scaleWriting = false;

  function build() {
    if (built) return;
    built = true;
    N.hero = el('div', { class: 'panel dps-hero' });
    N.choices = el('div', { class: 'dps-choices', role: 'group', 'aria-label': '选一只宠物' });
    N.outfits = el('div', { class: 'dps-outfits-wrap', hidden: '' });
    N.options = el('div', { class: 'dps-options' });
    N.about = el('div', { class: 'panel dps-about' });
    $('page-pet').replaceChildren(
      N.hero,
      el('section', { class: 'panel dps-section' }, [el('h2', { class: 'dps-title', text: '选一只' }), N.choices, N.outfits]),
      el('section', { class: 'panel dps-section' }, [el('h2', { class: 'dps-title', text: '外观和行为' }), N.options]),
      N.about,
    );
    about();
  }

  function ctx() {
    const v = S.view;
    return { state: v?.mode || 'idle', quota: v?.quota ?? 72, mood: v?.mood || 'ok', tasks: v?.tasks || 0, subagents: v?.subagents || 0, fidget: S.prefs?.deskPetFidget !== false };
  }

  /** 一块会动的预览。内置宠物画在 canvas 上；自定义宠物显示它的 idle 图，无预览图的纯 Live2D 包显示简洁徽标。 */
  function preview(kind, scale) {
    if (!BUILT_IN.some(item => item.id === kind)) {
      const packMeta = S.packs.find(p => p.id === kind);
      const wrap = el('div', { class: 'dps-custom-wrap' });
      const w = Pet.W * scale + 'px', h = Pet.H * scale + 'px';
      const image = el('img', { class: 'dps-custom-img', alt: '' });
      image.style.width = w; image.style.height = h;
      const show = images => {
        if (images?.idle) {
          image.src = images.idle;
          wrap.replaceChildren(image);
        } else if (packMeta?.kind === 'live2d' || packMeta?.live2d) {
          const tag = el('span', { class: 'dps-live2d-placeholder', translate: 'no', text: 'Live2D' });
          tag.style.width = w; tag.style.height = h;
          wrap.replaceChildren(tag);
        } else {
          wrap.replaceChildren(image);
        }
      };
      if (Object.prototype.hasOwnProperty.call(S.images, kind)) show(S.images[kind]);
      else {
        show(null);
        pet.packImages(kind).then(data => {
          S.images[kind] = data?.images || null;
          if (wrap.isConnected) show(S.images[kind]);
          if (S.prefs?.deskPetKind === kind && N.outfits && !N.outfits.hidden) outfitPicker();
        }).catch(() => undefined);
      }
      return wrap;
    }
    const canvas = el('canvas', { class: 'dps-canvas', 'aria-hidden': 'true' });
    const pixel = Math.max(1, Math.round(scale * (window.devicePixelRatio || 1)));
    canvas.width = Pet.W * pixel; canvas.height = Pet.H * pixel;
    canvas.style.width = Pet.W * scale + 'px'; canvas.style.height = Pet.H * scale + 'px';
    const item = { canvas, pixel, ctl: new Pet.Controller(kind) };
    previews.push(item);
    Pet.paint(canvas, item.ctl.frame(ctx()), pixel);
    return canvas;
  }

  function statusText() {
    if (!S.prefs.deskPet) return L('桌宠没有打开。打开后它会出现在屏幕右下角，可以拖到任何地方。', 'The desk pet is off. Turn it on and it appears in the bottom-right corner; drag it anywhere.');
    const v = S.view;
    if (!v) return L('桌宠已打开。', 'The desk pet is on.');
    const sub = v.subagents || 0;
    const doing = v.mode === 'work'
      ? L(`${v.tasks} 个任务进行中`, `${v.tasks} task${v.tasks === 1 ? '' : 's'} running`) + (sub ? L(`（含 ${sub} 个子代理）`, ` (+${sub} subagent${sub === 1 ? '' : 's'})`) : '')
      : v.mode === 'sleep' ? L('在睡觉', 'Sleeping') : L('没有任务在跑', 'No tasks running');
    const pools = Array.isArray(v.pools) && v.pools.length > 1 ? v.pools : null;
    const quota = pools
      ? `${v.account ? v.account + ' ' : ''}${pools.map(p => `${p.label} ${p.quota}%`).join(' · ')}`
      : v.quota == null ? L('还没有额度数据', 'No quota data yet') : `${v.account ? v.account + ' ' : ''}${L(`剩余 ${v.quota}%`, `${v.quota}% left`)}`;
    return `${doing} · ${quota}`;
  }

  function hero() {
    const on = !!S.prefs.deskPet;
    const toggle = el('button', { type: 'button', id: 'dps-toggle', class: 'dps-switch' + (on ? ' on' : ''), role: 'switch', 'aria-checked': String(on), 'aria-label': '在桌面上显示桌宠' }, [el('span', { class: 'dps-knob' })]);
    toggle.addEventListener('click', () => save({ deskPet: !on }));
    const reset = el('button', { type: 'button', class: 'btn', id: 'dps-reset', disabled: on ? null : '' }, [icon('refresh'), el('span', { text: '放回屏幕右下角' })]);
    reset.addEventListener('click', async () => {
      try { await pet.resetPosition(); toast('已把桌宠放回屏幕右下角'); }
      catch { toast(api.isDemo?.() ? '演示模式下不能更改' : '保存失败，请检查数据目录权限', { kind: 'warning' }); }
    });
    N.status = el('p', { class: 'dps-status', id: 'dps-status', translate: 'no', text: statusText() });
    N.hero.replaceChildren(
      el('div', { class: 'dps-stage' }, [preview(S.prefs.deskPetKind, 3)]),
      el('div', { class: 'dps-hero-text' }, [
        el('div', { class: 'dps-toggle-row' }, [
          el('div', { class: 'panel-title-with-tip' }, [
            el('b', { text: '在桌面上显示桌宠' }),
            typeof infoTip === 'function' ? infoTip('点击宠物弹出额度气泡，拖动可移动位置，右键查看任务和更多选项；透明区域不挡鼠标点击。', '桌宠交互说明', '', 'help') : null,
          ].filter(Boolean)),
          toggle,
        ]),
        N.status,
        el('div', { class: 'dps-actions' }, [reset]),
      ]),
    );
  }

  function choiceCard(id, name, line, on, extra = []) {
    const card = el('div', { class: 'dps-choice' + (on ? ' on' : ''), 'data-kind': id });
    const pick = el('button', { type: 'button', class: 'dps-pick', 'aria-pressed': String(on), 'aria-label': L(`选择${name}`, `Choose ${T(name)}`), translate: 'no' });
    pick.addEventListener('click', () => { if (!on) save({ deskPetKind: id }); });
    // append() 会把 null 写成文字「null」，先滤掉
    card.append(...[
      el('div', { class: 'dps-choice-stage' }, [preview(id, 2)]),
      el('div', { class: 'dps-choice-text' }, [
        el('b', { text: name, translate: BUILT_IN.some(item => item.id === id) ? null : 'no' }),
        el('small', { text: line, translate: BUILT_IN.some(item => item.id === id) ? null : 'no' }),
      ]),
      on ? el('span', { class: 'dps-chip', text: '正在用' }) : null,
      ...extra,
      pick,
    ].filter(Boolean));
    return card;
  }

  function choices() {
    const current = S.prefs.deskPetKind;
    const custom = S.packs.map(pack => {
      const remove = el('button', { type: 'button', class: 'text-btn dps-remove', 'data-remove': pack.id, text: '删除' });
      remove.addEventListener('click', event => {
        event.stopPropagation();
        // 点两下才删：第一下变成「再点一次删除」，3 秒没点就复原
        if (!remove.classList.contains('armed')) {
          remove.classList.add('armed'); remove.textContent = '再点一次删除';
          setTimeout(() => { if (remove.isConnected) { remove.classList.remove('armed'); remove.textContent = '删除'; } }, 3000);
          return;
        }
        pet.removePack(pack.id).then(packs => { S.packs = packs; delete S.images[pack.id]; delete S.outfits[pack.id]; return load(); }).catch(() => toast(api.isDemo?.() ? '演示模式下不能更改' : '删除失败，请检查数据目录权限', { kind: 'warning' }));
      });
      const by = pack.author
        ? L(`作者：${pack.author}`, `By ${pack.author}`)
        : pack.kind === 'theme'
          ? L('导入的主题包', 'Imported theme')
          : pack.kind === 'live2d'
            ? L('Live2D 模型', 'Live2D model')
            : pack.live2d
              ? L('图片 + Live2D 模型', 'Image + Live2D model')
              : L('自己导入的宠物', 'Your imported pet');
      return choiceCard(pack.id, pack.name, by, current === pack.id, [remove]);
    });
    const add = el('button', { type: 'button', class: 'dps-choice dps-add', id: 'dps-import' }, [
      icon('plus'), el('b', { text: '导入自己的宠物' }), el('small', { text: '选一个含 pet.json、theme.json 或 Live2D .model3.json 的文件夹' }),
    ]);
    add.addEventListener('click', importPack);
    N.choices.replaceChildren(...BUILT_IN.map(item => choiceCard(item.id, item.name, item.line, current === item.id)), ...custom, add);
  }

  function outfitThumb(src, label) {
    if (src) return el('img', { class: 'dps-outfit-img', src, alt: '' });
    return el('span', { class: 'dps-live2d-placeholder dps-outfit-placeholder', translate: 'no', text: label || 'Live2D' });
  }

  function selectOutfit(petId, outfitId) {
    if (!S.outfitsEnabled) return Promise.resolve(false);
    const next = { ...(S.prefs?.deskPetOutfits || {}) };
    if (outfitId) next[petId] = outfitId;
    else delete next[petId];
    return save({ deskPetOutfits: next });
  }

  async function importOutfit(petId) {
    if (!S.outfitsEnabled || !pet.importOutfit) return;
    let result;
    try { result = await pet.importOutfit(petId); } catch { toast(api.isDemo?.() ? '演示模式下不能导入' : '导入失败', { kind: 'warning' }); return; }
    if (!result || result.canceled) return;
    if (!result.ok) { toast(result.error || '导入失败', { kind: 'warning' }); return; }
    S.outfits[petId] = result.outfits || [];
    toast(L(`已导入服装「${result.outfit.name}」`, `Imported outfit “${result.outfit.name}”`) + (result.outfit.warning ? `（${result.outfit.warning}）` : ''), result.outfit.warning ? { kind: 'warning' } : undefined);
    await selectOutfit(petId, result.outfit.id);
  }

  function outfitPicker() {
    if (!N.outfits || !S.prefs) return;
    const petId = S.prefs.deskPetKind;
    const packMeta = S.packs.find(p => p.id === petId);
    if (!S.outfitsEnabled || !packMeta || (packMeta.kind !== 'live2d' && !packMeta.live2d) || !pet.outfits) {
      N.outfits.hidden = true;
      N.outfits.replaceChildren();
      return;
    }
    N.outfits.hidden = false;
    if (!Object.prototype.hasOwnProperty.call(S.outfits, petId)) {
      S.outfits[petId] = Array.isArray(packMeta.outfits) ? packMeta.outfits : [];
      pet.outfits(petId).then(list => {
        S.outfits[petId] = Array.isArray(list) ? list : [];
        if (S.prefs?.deskPetKind === petId && N.outfits.isConnected) outfitPicker();
      }).catch(() => undefined);
    }
    const items = Array.isArray(S.outfits[petId]) ? S.outfits[petId] : [];
    const active = S.prefs.deskPetOutfits?.[petId] || '';
    const typeLabel = t => (t === 'toggle' ? L('部件切换', 'Part toggle') : t === 'textures' ? L('贴图替换', 'Texture swap') : L('独立模型', 'Full model'));
    const makeCard = (id, name, line, on, thumbSrc, builtIn, extra = []) => {
      const card = el('div', { class: 'dps-outfit-card' + (on ? ' on' : ''), 'data-outfit': id });
      const pick = el('button', { type: 'button', class: 'dps-pick', 'aria-pressed': String(on), 'aria-label': L(`选择服装 ${name}`, `Choose outfit ${T(name)}`), translate: 'no' });
      pick.addEventListener('click', () => { if (!on) selectOutfit(petId, id); });
      card.append(...[
        el('div', { class: 'dps-outfit-stage' }, [outfitThumb(thumbSrc)]),
        el('div', { class: 'dps-choice-text' }, [
          el('b', { text: name, translate: builtIn ? null : 'no' }),
          el('small', { text: line, translate: builtIn ? null : 'no' }),
        ]),
        on ? el('span', { class: 'dps-chip', text: '正在用' }) : null,
        ...extra,
        pick,
      ].filter(Boolean));
      return card;
    };
    const defaultCard = makeCard('', '默认', '默认外观', !active, S.images[petId]?.idle || '', true);
    const cards = items.map(item => {
      const remove = el('button', { type: 'button', class: 'text-btn dps-remove', 'data-remove-outfit': item.id, text: '删除' });
      remove.addEventListener('click', event => {
        event.stopPropagation();
        if (!remove.classList.contains('armed')) {
          remove.classList.add('armed'); remove.textContent = '再点一次删除';
          setTimeout(() => { if (remove.isConnected) { remove.classList.remove('armed'); remove.textContent = '删除'; } }, 3000);
          return;
        }
        pet.removeOutfit(petId, item.id).then(res => {
          S.outfits[petId] = Array.isArray(res?.outfits) ? res.outfits : [];
          toast('已删除服装');
          return load();
        }).catch(() => toast(api.isDemo?.() ? '演示模式下不能更改' : '删除失败，请检查数据目录权限', { kind: 'warning' }));
      });
      const sub = item.author ? L(`作者：${item.author}`, `By ${item.author}`) : typeLabel(item.type);
      return makeCard(item.id, item.name, sub, active === item.id, item.previewDataUrl || '', false, [remove]);
    });
    const add = el('button', { type: 'button', class: 'dps-outfit-card dps-outfit-add', id: 'dps-import-outfit' }, [
      icon('plus'),
      el('b', { text: '导入服装' }),
      el('small', { text: '选含 outfit.json 的文件夹' }),
    ]);
    add.addEventListener('click', () => importOutfit(petId));
    N.outfits.replaceChildren(
      el('div', { class: 'dps-outfit-head' }, [
        el('div', { class: 'setting-title setting-title-row' }, [
          el('span', { text: '服装' }),
          typeof infoTip === 'function' ? infoTip('支持为 Live2D 桌宠增量导入独立模型、部件切换或贴图替换服装；切换时无闪烁热更新，右键桌宠也可快速换装。', '服装说明', '', 'help') : null,
        ].filter(Boolean)),
        el('p', { class: 'setting-hint', text: '为当前 Live2D 桌宠切换或导入服装，右键点击桌宠也可快速切换' }),
      ]),
      el('div', { class: 'dps-outfit-grid', role: 'group', 'aria-label': '选择服装' }, [defaultCard, ...cards, add]),
    );
  }

  function row(id, title, hint, value, options, onChange, tip = '') {
    return el('div', { class: 'setting-block setting-flex-row' }, [
      el('div', { class: 'setting-label-col' }, [
        el('div', { class: 'setting-title setting-title-row' }, [
          el('span', { text: title }),
          tip && typeof infoTip === 'function' ? infoTip(tip, `${title}说明`, '', 'help') : null,
        ].filter(Boolean)),
        hint ? el('p', { class: 'setting-hint', text: hint }) : null,
      ].filter(Boolean)),
      el('div', { class: 'setting-control' }, [optionSelect({ id, label: title, value, options, onChange })]),
    ]);
  }

  function clampScale(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return 2;
    const clamped = Math.max(SCALE_MIN, Math.min(SCALE_MAX, num));
    return Math.round(clamped / SCALE_STEP) * SCALE_STEP;
  }

  function formatScale(value) {
    const label = Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
    return `${label}× · ${Math.round(Pet.W * value)} × ${Math.round(Pet.H * value)}`;
  }

  async function flushScale(revert) {
    clearTimeout(scaleTimer);
    scaleTimer = 0;
    if (scaleWriting || pendingScale == null) return;
    scaleWriting = true;
    saving++;
    try {
      while (pendingScale != null) {
        const next = pendingScale;
        pendingScale = null;
        if (S.prefs?.deskPetScale === next) continue;
        const seq = ++loadSeq;
        const nextPrefs = await api.writePrefs({ deskPetScale: next });
        if (seq === loadSeq) S.prefs = nextPrefs;
      }
    } catch {
      pendingScale = null;
      toast(api.isDemo?.() ? '演示模式下不能更改' : '保存失败，请检查数据目录权限', { kind: 'warning' });
      revert?.();
    } finally {
      saving--;
      scaleWriting = false;
    }
  }

  function scaleRow(current) {
    const initial = clampScale(current);
    const ticksId = 'dps-scale-ticks';
    const ticks = el('datalist', { id: ticksId }, Array.from({ length: SCALE_MAX - SCALE_MIN + 1 }, (_, i) => el('option', { value: String(SCALE_MIN + i) })));
    const slider = el('input', {
      type: 'range',
      id: 'dps-scale',
      class: 'dps-scale-slider',
      min: String(SCALE_MIN),
      max: String(SCALE_MAX),
      step: String(SCALE_STEP),
      value: String(initial),
      list: ticksId,
      'aria-label': L('大小', 'Size'),
    });
    const readout = el('output', { class: 'dps-scale-value num', id: 'dps-scale-value', for: 'dps-scale', translate: 'no' });
    const paint = value => {
      const text = formatScale(value);
      readout.textContent = text;
      slider.setAttribute('aria-valuetext', text);
    };
    const revert = () => {
      const saved = clampScale(S.prefs?.deskPetScale ?? initial);
      slider.value = String(saved);
      paint(saved);
    };
    slider.addEventListener('input', () => {
      const next = clampScale(slider.value);
      paint(next);
      pendingScale = next;
      if (!scaleTimer) scaleTimer = setTimeout(() => flushScale(revert), 60);
    });
    slider.addEventListener('change', () => {
      const next = clampScale(slider.value);
      paint(next);
      pendingScale = next;
      flushScale(revert);
    });
    paint(initial);
    return el('div', { class: 'setting-block setting-flex-row' }, [
      el('div', { class: 'setting-label-col' }, [
        el('div', { class: 'setting-title setting-title-row' }, [el('span', { text: '大小' })]),
        el('p', { class: 'setting-hint', text: '拖动滑块自由调节显示尺寸（1× – 8×，默认 2×）' }),
      ]),
      el('div', { class: 'setting-control' }, [
        el('div', { class: 'dps-scale-row' }, [
          el('span', { class: 'dps-scale-bound', translate: 'no', text: `${SCALE_MIN}×` }),
          slider,
          el('span', { class: 'dps-scale-bound', translate: 'no', text: `${SCALE_MAX}×` }),
          readout,
          ticks,
        ]),
      ]),
    ]);
  }

  const ADMIN_INPUT_HINT = {
    off: '玩原神等以管理员身份运行的游戏时，桌宠也能跟着键鼠动',
    starting: '正在等待系统授权…',
    on: '已生效',
    denied: '没有获得管理员授权，已关闭。可以重新开启再试',
    failed: '管理员监听没有运行，现在按普通权限监听。可以关闭后重新开启',
  };

  function options() {
    const p = S.prefs;
    const accounts = [{ value: '', label: '跟着正在用的账号', hint: '默认。有任务在跑的工具当前登录的账号；没有任务时用最近用过的' }, ...S.accounts.map(item => ({ value: item.id, label: item.name }))];
    if (p.deskPetAccount && !S.accounts.some(item => item.id === p.deskPetAccount)) accounts.push({ value: p.deskPetAccount, label: '已选的账号（现在没有额度数据）' });
    N.options.replaceChildren(...[
      scaleRow(p.deskPetScale),
      row('dps-opacity', '不透明度', '降低存在感，气泡和提示不受影响', p.deskPetOpacity, [
        { value: 100, label: '不透明', hint: '默认' }, { value: 85, label: '85%' }, { value: 70, label: '70%' }, { value: 50, label: '50%' }], value => save({ deskPetOpacity: value })),
      row('dps-ontop', '窗口层级', '控制是否始终置顶显示', p.deskPetOnTop, [
        { value: true, label: '总在最前', hint: '默认' }, { value: false, label: '和普通窗口一样', hint: '会被别的窗口挡住' }], value => save({ deskPetOnTop: value })),
      row('dps-account', '额度跟哪个账号', '桌宠和气泡展示的额度来源', p.deskPetAccount, accounts, value => save({ deskPetAccount: value }), '取该账号 5 小时和周窗口中已用比例更高的那一个。'),
      row('dps-fidget', '空闲时动作', '无任务时是否偶尔做小动作', p.deskPetFidget, [
        { value: true, label: '偶尔做小动作', hint: '默认' }, { value: false, label: '安静待着' }], value => save({ deskPetFidget: value })),
      row('dps-desk', '键鼠互动桌面', '宠物面前摆极简键鼠，打字跟拍飘字母、鼠标同向移动，输密码自动捂眼', p.deskPetDesk !== false, [
        { value: true, label: '开启', hint: '默认，带极简键鼠与自动捂眼' }, { value: false, label: '关闭', hint: '保持原样，不启动后台键鼠监听' }], value => save({ deskPetDesk: value }), '仅在内存里瞬间触发键盘动画与飘字，绝不记录、不落盘、不上传；关闭后立刻停止后台监听。AI 干活时打字会自动融合展示工作状态。'),
      p.deskPetDesk !== false ? deskStylePicker() : null,
      p.deskPetDesk !== false ? row('dps-privacy', '隐私捂眼', '输入密码时自动捂住眼睛并停止飘字，也可手动始终捂眼', p.deskPetPrivacy === true, [
        { value: false, label: '自动检测密码框', hint: '默认，进入密码框自动捂眼' }, { value: true, label: '始终捂眼', hint: '终端等场景手动兜底，不飘字母' }], value => save({ deskPetPrivacy: value }), '系统自动识别浏览器、Electron 及原生密码框；终端 sudo/SSH 等未标为密码框的场景，可在此或右键菜单随时切换「隐私捂眼」。') : null,
      p.deskPetDesk !== false && S.adminInput ? row('dps-admin-input', '管理员程序里也响应键鼠', ADMIN_INPUT_HINT[S.adminInput], p.deskPetAdminInput === true, [
        { value: false, label: '关闭', hint: '默认' }, { value: true, label: '开启', hint: '需要管理员授权' }], value => save({ deskPetAdminInput: value }), '原神等游戏以管理员身份运行，Windows 不会把这时的键鼠交给普通程序。开启后只有监听键鼠的小程序以管理员身份运行，TokenPulse 本身不变；每次启动桌宠时系统可能弹出授权窗口。小程序装在 Program Files\\TokenPulse Input，只读取系统键鼠，不接触游戏进程，按键同样不记录、不上传。游戏的反作弊规则由游戏方决定，请自行判断是否使用。') : null,
      row('dps-fps', '动画帧率', '主题宠物动画的最高帧率', p.deskPetFps ?? 30, [
        { value: 30, label: '30 帧', hint: '默认，省电，像素风看不出区别' }, { value: 60, label: '60 帧', hint: '更顺' }, { value: 120, label: '120 帧', hint: '最顺，开销约为 30 帧的 3 倍' }], value => save({ deskPetFps: value }), '帧率越高越流畅但也越耗 CPU/GPU；高刷屏过高帧率可能导致轻微卡顿。'),
      row('dps-ask', '问题卡片', 'AI 等待选择或确认时在右下角弹窗提醒', p.deskPetAsk, [
        { value: true, label: '弹出卡片', hint: '默认' }, { value: false, label: '不弹' }], value => save({ deskPetAsk: value }), 'Claude Code 提出选择题/等待计划批准，或 Codex 等待输入时弹出提醒卡片（回答仍在终端完成）。'),
      row('dps-sound', '提示音', '任务完成、提问、出错或额度用完时响一声', p.deskPetSound, [
        { value: true, label: '开', hint: '默认' }, { value: false, label: '关' }], value => { if (value) play('done'); save({ deskPetSound: value }); }),
      p.deskPetSound ? row('dps-volume', '音量', '所有提示音的播放音量', p.deskPetVolume, [
        { value: 100, label: '100%' }, { value: 70, label: '70%', hint: '默认' }, { value: 50, label: '50%' }, { value: 30, label: '30%' }], value => { play('done', value); save({ deskPetVolume: value }); }) : null,
      p.deskPetSound ? soundList() : null,
      row('dps-badge', '自定义宠物的额度标签', '在自定义宠物头顶上方显示剩余额度与任务数。Live2D 宠物放得够大时，5 小时和周额度分开显示', p.deskPetBadge, [
        { value: true, label: '显示', hint: '默认' }, { value: false, label: '不显示' }], value => save({ deskPetBadge: value })),
      live2dCoreRow(),
    ].filter(Boolean));
  }

  function live2dCoreRow() {
    if (!pet.importLive2dCore) return null;
    const st = S.live2dCore || { installed: false };
    const kb = st.size ? Math.max(1, Math.round(st.size / 1024)) : 0;
    const hashShort = st.sha256 ? st.sha256.slice(0, 10) : '';
    const hintText = st.installed
      ? L(
          `已导入：${st.name || 'live2dcubismcore.min.js'}（${kb} KB${hashShort ? `，SHA-256 ${hashShort}…` : ''}）`,
          `Imported: ${st.name || 'live2dcubismcore.min.js'} (${kb} KB${hashShort ? `, SHA-256 ${hashShort}…` : ''})`,
        )
      : L(
          '未导入 live2dcubismcore.min.js（导入官方 SDK 核心后即可离线渲染 .model3.json 模型）',
          'live2dcubismcore.min.js not imported (import the official SDK core once to render .model3.json models offline)',
        );
    const pick = el('button', { type: 'button', class: 'btn', id: 'dps-import-live2d-core' }, [
      icon('folder'),
      el('span', { text: st.installed ? '更换核心文件' : '导入核心文件' }),
    ]);
    pick.addEventListener('click', async () => {
      let result;
      try { result = await pet.importLive2dCore(); }
      catch { toast(api.isDemo?.() ? '演示模式下不能导入' : '导入失败', { kind: 'warning' }); return; }
      if (!result || result.canceled) return;
      if (!result.ok) { toast(result.error || '导入失败', { kind: 'warning' }); return; }
      S.live2dCore = result.status || { installed: true };
      toast('已导入 Live2D 核心文件');
      render();
    });
    const remove = st.installed ? el('button', { type: 'button', class: 'text-btn', id: 'dps-remove-live2d-core', text: '移除' }) : null;
    remove?.addEventListener('click', async () => {
      try {
        S.live2dCore = (await pet.removeLive2dCore()) || { installed: false };
        toast('已移除 Live2D 核心文件');
        render();
      } catch {
        toast(api.isDemo?.() ? '演示模式下不能更改' : '删除失败，请检查数据目录权限', { kind: 'warning' });
      }
    });
    return el('div', { class: 'setting-block setting-flex-row', id: 'dps-live2d-core' }, [
      el('div', { class: 'setting-label-col' }, [
        el('div', { class: 'setting-title setting-title-row' }, [
          el('span', { text: 'Live2D 核心运行时' }),
          typeof infoTip === 'function'
            ? infoTip('因 Live2D 官方许可限制，TokenPulse 不内置闭源核心文件。请从 Live2D 官网下载 Cubism SDK for Web，取出其中的 live2dcubismcore.min.js 在此导入一次（本地离线缓存，所有 Live2D 模型共用）；也可直接放入模型文件夹。', 'Live2D 核心运行时说明', '', 'help')
            : null,
        ].filter(Boolean)),
        el('p', { class: 'setting-hint', id: 'dps-live2d-core-status', translate: 'no', text: hintText }),
      ]),
      el('div', { class: 'setting-control dps-live2d-actions' }, [remove, pick].filter(Boolean)),
    ]);
  }

  /* ---------- 键鼠样式选择与导入 ---------- */

  function deskPackForPreview(pack) {
    if (!pack?.id) return null;
    if (S.deskPackData[pack.id]) return S.deskPackData[pack.id];
    if (pack.images && Object.keys(pack.images).length) return { ...pack, images: null };
    return pack;
  }

  function deskPreview(styleId, pack) {
    const canvas = el('canvas', { class: 'dps-desk-canvas', 'aria-hidden': 'true' });
    const dpr = Math.max(2, window.devicePixelRatio || 1);
    const cssW = 204, cssH = 58;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    canvas.style.width = cssW + 'px';
    canvas.style.height = cssH + 'px';
    const item = { canvas, styleId, pack: pack || null, animated: false };
    const paintNow = () => {
      if (!Desk?.paintDeskPreview) return;
      const data = deskPackForPreview(item.pack);
      item.animated = Boolean(Desk.isAnimatedStyle?.(styleId, data));
      Desk.paintDeskPreview(canvas, styleId, data, {
        theme: currentTheme(),
        now: Date.now(),
        reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
        onImageLoad: paintNow,
      });
    };
    if (pack?.id && pack.images && Object.keys(pack.images).length && !S.deskPackData[pack.id] && pet.deskPackData) {
      pet.deskPackData(pack.id).then(data => {
        if (data) { S.deskPackData[pack.id] = data; if (canvas.isConnected) paintNow(); }
      }).catch(() => undefined);
    }
    paintNow();
    deskPreviews.push(item);
    return canvas;
  }

  function deskStyleCard(id, name, line, on, builtIn, pack = null, extra = []) {
    const card = el('div', { class: 'dps-desk-card' + (on ? ' on' : ''), 'data-desk-style': id });
    const pick = el('button', { type: 'button', class: 'dps-pick', 'aria-pressed': String(on), 'aria-label': L(`选择${name}键鼠样式`, `Choose ${T(name)} keyboard style`), translate: 'no' });
    pick.addEventListener('click', () => { if (!on) save({ deskPetDeskStyle: id }); });
    card.append(...[
      el('div', { class: 'dps-desk-stage' }, [deskPreview(id, pack)]),
      el('div', { class: 'dps-choice-text' }, [
        el('b', { text: name, translate: builtIn ? null : 'no' }),
        el('small', { text: line, translate: builtIn ? null : 'no' }),
      ]),
      on ? el('span', { class: 'dps-chip', text: '正在用' }) : null,
      ...extra,
      pick,
    ].filter(Boolean));
    return card;
  }

  function deskStylePicker() {
    const current = S.prefs?.deskPetDeskStyle || 'white';
    const builtIns = Desk?.DESK_STYLES || [
      { id: 'white', name: '极简纯白', line: '纯白 60% 键盘与圆润小鼠标，清爽百搭' },
      { id: 'obsidian', name: '曜石黑', line: '哑光黑铝底座配冰蓝按压高亮，沉稳耐看' },
      { id: 'esports', name: '电竞 RGB', line: '流光霓虹灯带与彩光键帽，电竞氛围拉满' },
      { id: 'apple', name: '苹果银白', line: '纤薄阳极银铝机身、孤岛平键与无缝触控鼠标' },
      { id: 'cyber', name: '未来悬浮', line: '全息透明玻璃、能量光影底座与悬浮科技感' },
    ];
    const customCards = (S.deskPacks || []).map(pack => {
      const remove = el('button', { type: 'button', class: 'text-btn dps-remove', 'data-remove-desk': pack.id, text: '删除' });
      remove.addEventListener('click', event => {
        event.stopPropagation();
        if (!remove.classList.contains('armed')) {
          remove.classList.add('armed'); remove.textContent = '再点一次删除';
          setTimeout(() => { if (remove.isConnected) { remove.classList.remove('armed'); remove.textContent = '删除'; } }, 3000);
          return;
        }
        pet.removeDeskPack(pack.id).then(packs => {
          S.deskPacks = packs || [];
          delete S.deskPackData[pack.id];
          return load();
        }).catch(() => toast(api.isDemo?.() ? '演示模式下不能更改' : '删除失败，请检查数据目录权限', { kind: 'warning' }));
      });
      const baseMeta = builtIns.find(b => b.id === pack.base);
      const by = pack.author
        ? L(`作者：${pack.author}`, `By ${pack.author}`)
        : L(`基于「${baseMeta ? baseMeta.name : pack.base}」自定义`, `Custom based on ${T(baseMeta ? baseMeta.name : pack.base)}`);
      return deskStyleCard(pack.id, pack.name, by, current === pack.id, false, pack, [remove]);
    });
    const add = el('button', { type: 'button', class: 'dps-desk-card dps-desk-add', id: 'dps-import-desk' }, [
      icon('plus'),
      el('b', { text: '导入键盘样式' }),
      el('small', { text: '选含 desk.json 的文件夹（支持配色、特效与贴图）' }),
    ]);
    add.addEventListener('click', importDeskStyle);
    return el('div', { class: 'setting-block' }, [
      el('div', { class: 'setting-title setting-title-row' }, [
        el('span', { text: '键鼠样式' }),
        typeof infoTip === 'function' ? infoTip('内置 5 款原创键鼠风格，也可导入自己制作的 desk.json 样式文件夹；页面最下方有完整制作指南和模板。', '键鼠样式说明', '', 'help') : null,
      ].filter(Boolean)),
      el('p', { class: 'setting-hint', text: '选一款喜欢的键盘与鼠标风格，切换后立刻生效；右键点击桌宠也可快速切换' }),
      el('div', { class: 'dps-desk-grid', role: 'group', 'aria-label': '选择键鼠样式' }, [
        ...builtIns.map(item => deskStyleCard(item.id, item.name, item.line, current === item.id, true)),
        ...customCards,
        add,
      ]),
    ]);
  }

  async function importDeskStyle() {
    let result;
    try { result = await pet.importDeskPack(); } catch { toast(api.isDemo?.() ? '演示模式下不能导入' : '导入失败', { kind: 'warning' }); return; }
    if (!result || result.canceled) return;
    if (!result.ok) { toast(result.error || '导入失败', { kind: 'warning' }); return; }
    S.deskPacks = result.packs || [];
    delete S.deskPackData[result.pack.id];
    toast(L(`已导入键盘样式「${result.pack.name}」`, `Imported keyboard style “${result.pack.name}”`));
    await save({ deskPetDeskStyle: result.pack.id });
  }

  /* ---------- 提示音 ---------- */

  const SOUNDS = [
    { kind: 'done', name: '任务做完', line: '往上走的三个音，像小铃铛' },
    { kind: 'ask', name: '在问你', line: '一低一高，像「嗯？」' },
    { kind: 'waiting', name: '可能在等你', line: '同一个音轻轻两下' },
    { kind: 'error', name: '出错停下', line: '往下走的两个音' },
    { kind: 'empty', name: '额度用完', line: '往下走的三个音' },
  ];
  /** 试听：按现在的音量放；换过音频的放自己的（这个页面也加载了 pet-sound.js，自己的音频在 loadSounds 里交给它）。 */
  function play(kind, volume = S.prefs?.deskPetVolume ?? 70) { window.PulsePetSound?.play(kind, volume / 100); }
  let loadedSounds = {};
  function loadSounds() {
    const Sound = window.PulsePetSound;
    if (!Sound) return;
    for (const { kind } of SOUNDS) {
      const at = S.sounds[kind]?.at;
      if (at === loadedSounds[kind]) continue;
      if (!at) Sound.setCustom(kind, null);
      else pet.soundData(kind).then(data => { if (S.sounds[kind]?.at === at) return Sound.setCustom(kind, data?.data || null); }).catch(() => undefined);
    }
    loadedSounds = Object.fromEntries(SOUNDS.map(({ kind }) => [kind, S.sounds[kind]?.at]));
  }

  function soundList() {
    const mute = S.prefs.deskPetMute || [];
    const rows = SOUNDS.map(({ kind, name, line }) => {
      const mine = S.sounds[kind], muted = mute.includes(kind);
      const test = el('button', { type: 'button', class: 'btn', 'data-play': kind, disabled: muted ? '' : null, text: '试听' });
      test.addEventListener('click', () => play(kind));
      const pick = el('button', { type: 'button', class: 'btn', 'data-pick': kind }, [icon('folder'), el('span', { text: mine ? '换一个' : '换成自己的' })]);
      pick.addEventListener('click', () => importSound(kind));
      const reset = mine ? el('button', { type: 'button', class: 'text-btn', 'data-reset': kind, text: '恢复默认' }) : null;
      reset?.addEventListener('click', async () => {
        try { S.sounds = await pet.removeSound(kind) || {}; loadSounds(); render(); }
        catch { toast(api.isDemo?.() ? '演示模式下不能更改' : '恢复默认失败，请检查数据目录权限', { kind: 'warning' }); }
      });
      const toggle = el('button', { type: 'button', class: 'dps-switch small' + (muted ? '' : ' on'), role: 'switch', 'aria-checked': String(!muted), 'aria-label': L(`${name}时响`, `Play for “${T(name)}”`), 'data-mute': kind, translate: 'no' }, [el('span', { class: 'dps-knob' })]);
      toggle.addEventListener('click', () => save({ deskPetMute: muted ? mute.filter(item => item !== kind) : [...mute, kind] }));
      return el('div', { class: 'dps-sound' + (muted ? ' muted' : ''), 'data-kind': kind }, [
        el('div', { class: 'dps-sound-text' }, [
          el('b', { text: name }),
          mine ? el('small', { class: 'mine', translate: 'no', title: mine.name, text: L(`自己的音频：${mine.name}`, `Your audio: ${mine.name}`) }) : el('small', { text: line }),
        ]),
        el('div', { class: 'dps-sound-actions' }, [reset, test, pick, toggle].filter(Boolean)),
      ]);
    });
    return el('div', { class: 'setting-block' }, [
      el('div', { class: 'setting-title setting-title-row' }, [
        el('span', { text: '每种提示音' }),
        typeof infoTip === 'function' ? infoTip('支持 WAV、MP3、OGG、FLAC、M4A，单个不超过 2 MB、最长 5 秒；会复制到数据目录，原文件删改不影响。', '自定义提示音说明', '', 'help') : null,
      ].filter(Boolean)),
      el('p', { class: 'setting-hint', text: '右侧开关可单独关闭某一种，也可替换为自定义音频' }),
      el('div', { class: 'dps-sounds' }, rows),
    ]);
  }

  async function importSound(kind) {
    let result;
    try { result = await pet.importSound(kind); } catch { toast(api.isDemo?.() ? '演示模式下不能更改' : '导入失败', { kind: 'warning' }); return; }
    if (!result || result.canceled) return;
    if (!result.ok) { toast(result.error || '导入失败', { kind: 'warning' }); return; }
    S.sounds = result.sounds || {};
    render();
    // 解码好了试听一下；解不出来（文件头对但内容坏了）提醒换一个，播放时照样用默认的
    const Sound = window.PulsePetSound;
    if (!Sound) return;
    const at = S.sounds[kind]?.at;
    loadedSounds[kind] = at;
    const data = await pet.soundData(kind).catch(() => null);
    if (S.sounds[kind]?.at !== at) return;
    if (await Sound.setCustom(kind, data?.data || null) && Sound.hasCustom(kind)) play(kind);
    else toast('这个音频放不出来，换一个试试', { kind: 'warning' });
  }

  function about() {
    const example = '{\n  "name": "我的猫",\n  "author": "可选",\n  "states": {\n    "idle": "idle.gif",\n    "work": "work.gif",\n    "sleep": "sleep.png",\n    "celebrate": "happy.gif"\n  }\n}';
    N.about.replaceChildren(
      el('h2', { class: 'dps-title', text: '它会怎么表现' }),
      el('ul', { class: 'dps-list' }, [
        el('li', { text: '剩余额度：松鼠看身边的橡果堆，仓鼠看腮帮子，章鱼看身体颜色。额度紧张时皱着眉，隔一阵冒一下汗；用完会发呆；额度重置时补满一下。' }),
        el('li', { text: '任务：本机的 Claude Code、Codex、Grok Build、DeepSeek Harness、pi 或 Antigravity 有任务在跑时，宠物开始干活；任务做完会庆祝一下。只读会话文件，不改任何工具的配置。' }),
        el('li', { text: '工具调用 90 秒还没有结果时，任务上写「可能在等你」：可能是在等你确认，也可能只是工具跑得久。' }),
        el('li', { text: '电脑 1 分钟没人用、也没有任务在跑时，它会打哈欠、打盹，再过半分钟倒头睡着；你一回来它就醒，睡熟了会先吓一跳。' }),
        el('li', { text: '点一下冒出额度气泡；双击戳它一下，连点四下它会东张西望。拖着用力一甩，它会滑出去、碰到屏幕边弹回来。鼠标绕着它转两圈，它会转晕一会儿。' }),
        el('li', { text: '任务在等模型回复时，宠物头上冒一个想法泡泡；在跑工具时专心干活。' }),
        el('li', { text: '极简模式：把它拖（或甩）到屏幕左边、右边、上边，或者往下拖进屏幕底边一截，也可以在右键菜单里选，它会躲到屏幕边后面，只探出个脑袋看着你；贴在上边时倒挂着荡来荡去。鼠标移上去它探出身子打招呼，从边上拖出来就恢复。' }),
        el('li', { text: '问题卡片：Claude Code 用选择题问你、计划写好等你批准，或者 Codex 向你要信息时，屏幕右下角弹出卡片，写着问题和选项，宠物挥手叫你。在终端里回答后卡片自己收起，也可以点「知道了」先收起来。' }),
        el('li', { text: '提示音：任务做完、在问你、出错停下、可能在等你确认、额度用完时响一声，各有各的调子；每种都可以单独关掉，或者换成你自己的音频。' }),
      ]),
      el('details', { class: 'dps-format' }, [
        el('summary', { text: '自定义宠物的格式' }),
        el('p', { class: 'setting-hint', text: '准备一个文件夹，放一个 pet.json 和各个状态的图片。只有 idle（空闲）是必须的，缺的状态用 idle 代替。可用的状态：idle 空闲、work 干活、think 在想（缺了用 work）、sleep 睡觉、celebrate 庆祝、tight 额度紧张、empty 额度用完、drag 被拖着、startle 受惊、poke 被戳（缺了用 startle）、doze 打盹（缺了用 sleep）、look 东张西望、wave 打招呼、peek 极简模式贴边时、dizzy 转晕了（有这张才会晕）。图片支持 PNG、GIF、WebP、JPEG，单张不超过 5 MB、整套不超过 20 MB。导入时复制一份到数据目录，原文件夹之后删改都不影响。' }),
        el('pre', { class: 'dps-code', translate: 'no', text: example }),
        el('p', { class: 'setting-hint', text: '适配键鼠互动桌面时，可在 pet.json 中可选添加 desk 字段：在 images 里提供同画布比例（基准 288×224，也支持 2× 高清）的透明分层图 body（桌后本体）、leftIdle / leftTap、rightIdle / rightTap、rightMouse / rightClick 与 privacy（捂眼整图），并可用 offsetY、scale、track、hands（auto / custom / paw / none）、pawColor、eyeBox 微调对齐；未提供手图时默认不再叠加假爪。' }),
      ]),
      el('details', { class: 'dps-format' }, [
        el('summary', { text: 'Clawd on Desk 格式的主题包' }),
        el('p', { class: 'setting-hint', text: '也可以导入 Clawd on Desk 格式的主题包：选放着 theme.json 的那个文件夹（动画放在文件夹里、assets 或 assets/svg 里都行）。会用到它的待机、思考、干活（按任务数换姿势）、在问你、庆祝、出错、打哈欠、打盹、睡觉、醒来、转晕，以及拖动、点左右、双击、连点的反应；待机时眼睛跟着鼠标转。SVG 会先去掉脚本、外部链接这类内容再保存，最多 150 个动画、整套不超过 20 MB。TokenPulse 不带任何主题素材，导入之前请确认这个主题包的许可允许你这样用。' }),
      ]),
      live2dGuide(),
      deskGuide(),
    );
  }

  function live2dGuide() {
    const l2dExample = JSON.stringify({
      name: '我的 Live2D 桌宠',
      author: '可选',
      states: {
        idle: 'idle.webp',
        work: 'work.webp',
        sleep: 'sleep.webp',
      },
      live2d: {
        model: 'live2d/character.model3.json',
        mode: 'desk',
        hideDesk: 'auto',
        scale: 1,
        offsetX: 0,
        offsetY: 0,
        frontParts: ['PartArmL*', 'PartArmR*'],
        paramMap: {
          leftHandDown: 'CatParamLeftHandDown',
          rightHandDown: 'CatParamRightHandDown',
          mouseX: 'ParamMouseX',
          mouseY: 'ParamMouseY',
          mouseLeft: 'ParamMouseLeftDown',
          mouseRight: 'ParamMouseRightDown',
        },
        expressions: {
          privacy: 'privacy',
          work: 'focus',
          sleep: 'sleep',
          celebrate: 'happy',
        },
        motions: {
          idle: 'Idle',
          celebrate: 'TapBody',
          wave: 'Wave',
        },
      },
    }, null, 2);
    const copyBtn = el('button', { type: 'button', class: 'btn', id: 'dps-copy-live2d-template', text: '复制 Live2D 模板' });
    copyBtn.addEventListener('click', async () => {
      try {
        await api.copyText(l2dExample);
        toast('已复制 Live2D 模板');
      } catch {
        toast('复制失败', { kind: 'warning' });
      }
    });
    return el('details', { class: 'dps-format', id: 'dps-live2d-guide' }, [
      el('summary', { text: 'Live2D 模型（.model3.json）' }),
      el('p', { class: 'setting-hint', text: '支持两种方式导入 Live2D Cubism 4/5 模型（单文件不超过 40 MB、整包不超过 250 MB）：① 直接选择含 .model3.json 的文件夹（全状态 Live2D）；② 在 pet.json 中添加 live2d 字段，mode 设为 desk 时仅在键鼠互动时切换 Live2D、其余状态保留全身图片动画，设为 full 时全状态启用 Live2D。首次使用需在上方「Live2D 核心运行时」导入官方 live2dcubismcore.min.js（或随模型放入同一目录）。' }),
      el('p', { class: 'setting-hint', text: '默认兼容标准头眼呼吸（ParamAngleX/Y/Z、ParamEyeBallX/Y、ParamEyeLOpen/ROpen、ParamBodyAngleX/Y/Z、ParamBreath）与 BongoCat 键鼠参数（CatParamLeftHandDown/RightHandDown、ParamMouseX/Y、ParamMouseLeftDown/RightDown），另支持扩展参数（ParamLeftHandX/Y、ParamRightHandX/Y、ParamMouseActive、ParamPrivacy）、.physics3.json 物理、.exp3.json 表情、.motion3.json 动作与 .pose3.json 互斥。自带键鼠的模型可设 hideDesk: true；想让双臂叠在 TokenPulse 内置键鼠前方可填 frontParts。' }),
      el('div', { class: 'dps-code-head' }, [
        el('span', { class: 'setting-hint', text: '混合模式 pet.json 示例（若省略 states 则为纯 Live2D 全态配置）：' }),
        copyBtn,
      ]),
      el('pre', { class: 'dps-code', translate: 'no', text: l2dExample }),
    ]);
  }

  function deskGuide() {
    const deskExample = JSON.stringify({
      name: '霓虹樱花',
      author: '你的名字（可选）',
      base: 'cyber',
      colors: {
        kbBodyTop: '#2a1636',
        kbBodyBot: '#160b20',
        kbStroke: '#ff6ec7',
        kbWell: '#12081b',
        keyTop: '#3c1f4d',
        keySide: '#1c0d26',
        keyStroke: 'rgba(255, 110, 199, 0.55)',
        keyActive: '#ff6ec7',
        keyActiveSide: '#c02688',
        mouseTop: '#2a1636',
        mouseBot: '#160b20',
        mouseStroke: '#ff6ec7',
        mouseLeft: '#ff6ec7',
        mouseRight: '#38bdf8',
        floatTop: '#241132',
        floatStroke: '#ff6ec7',
        floatText: '#ffe4f6',
        glow: '#ff6ec7',
      },
      effects: {
        rgbBorder: false,
        hoverFloat: true,
        holoGrid: true,
        magicMouse: false,
        slimKeys: false,
        glow: 0.85,
      },
    }, null, 2);
    const copyBtn = el('button', { type: 'button', class: 'btn', id: 'dps-copy-desk-template', text: '复制模板 JSON' });
    copyBtn.addEventListener('click', async () => {
      try {
        await api.copyText(deskExample);
        toast('已复制 desk.json 模板');
      } catch {
        toast('复制失败', { kind: 'warning' });
      }
    });
    return el('details', { class: 'dps-format', id: 'dps-desk-guide', open: '' }, [
      el('summary', { text: '如何制作自定义键盘样式' }),
      el('ol', { class: 'dps-list dps-guide-steps' }, [
        el('li', { text: '新建一个文件夹，在里面放一个 desk.json 文件（纯调色和特效只需这一个文件即可）。' }),
        el('li', { text: '在 desk.json 中设置 name（必填，最多 40 字）、author（可选）和 base（基准款式：white 极简纯白 / obsidian 曜石黑 / esports 电竞 RGB / apple 苹果银白 / cyber 未来悬浮）。' }),
        el('li', { text: '按需在 colors 里覆盖任意部位颜色（支持 #RGB / #RRGGBB / rgba(...)，例如 kbBodyTop、kbBodyBot、kbStroke、kbWell、keyTop、keySide、keyActive、mouseTop、mouseLeft、mouseRight、floatTop、floatText、glow），在 effects 里开关 rgbBorder（流光 RGB 边框）、hoverFloat（悬浮光影底座）、holoGrid（全息扫描线）、magicMouse（无缝触控鼠标）、slimKeys（超薄孤岛平键）和 glow（0~1 发光强度）。' }),
        el('li', { text: '如果想用自己画的键鼠贴图，把 PNG / GIF / WebP / JPEG 放在同一个文件夹里，并在 desk.json 加上 "images": { "keyboard": "keyboard.png", "mouse": "mouse.png" }（单张不超过 2 MB、整包不超过 5 MB；按键按下和鼠标点击时仍会自动叠加发光反馈）。' }),
        el('li', { text: '回到上方「键鼠样式」点「导入键盘样式」选中这个文件夹即可立刻切换。导入时会复制到数据目录，原文件夹之后删改不影响。' }),
      ]),
      el('div', { class: 'dps-code-head' }, [
        el('span', { class: 'setting-hint', text: 'desk.json 模板示例（可直接保存为 desk.json 导入试用）：' }),
        copyBtn,
      ]),
      el('pre', { class: 'dps-code', translate: 'no', text: deskExample }),
    ]);
  }

  function render() {
    if (!S.prefs) return;
    previews = [];
    deskPreviews = [];
    hero(); choices(); outfitPicker(); options();
  }

  async function save(patch) {
    saving++;
    const seq = ++loadSeq;
    try {
      const nextPrefs = await api.writePrefs(patch);
      const nextStatus = await pet.status();
      if (seq === loadSeq) {
        S.prefs = nextPrefs;
        S.view = nextStatus?.view || S.view;
        S.adminInput = nextStatus?.adminInput || null;
        if (nextStatus && ('outfitsEnabled' in nextStatus || nextStatus.view)) {
          S.outfitsEnabled = Boolean(nextStatus.outfitsEnabled ?? nextStatus.view?.outfitsEnabled);
        }
        render();
      }
      return true;
    } catch { toast('保存失败，请检查数据目录权限', { kind: 'warning' }); return false; }
    finally { saving--; }
  }

  async function importPack() {
    let result;
    try { result = await pet.importPack(); } catch { toast(api.isDemo?.() ? '演示模式下不能导入' : '导入失败', { kind: 'warning' }); return; }
    if (!result || result.canceled) return;
    if (!result.ok) { toast(result.error || '导入失败', { kind: 'warning' }); return; }
    S.packs = result.packs;
    toast(L(`已导入「${result.pack.name}」`, `Imported “${result.pack.name}”`) + (result.pack.warning ? L(`。${result.pack.warning}`, '. Some animations are missing or use a newer format; those parts fall back to other animations.') : ''), result.pack.warning ? { kind: 'warning' } : undefined);
    await save({ deskPetKind: result.pack.id });
  }

  async function load() {
    const seq = ++loadSeq;
    const [prefs, packs, deskPacks, accounts, status, sounds, live2dCore] = await Promise.all([
      api.readPrefs(),
      pet.packs(),
      pet.deskPacks ? pet.deskPacks() : Promise.resolve([]),
      pet.accounts(),
      pet.status(),
      pet.sounds(),
      pet.live2dCoreStatus ? pet.live2dCoreStatus() : Promise.resolve({ installed: false }),
    ]);
    if (seq !== loadSeq) return;
    S.prefs = prefs; S.packs = packs || []; S.deskPacks = deskPacks || []; S.outfits = {}; S.outfitsEnabled = Boolean(status?.outfitsEnabled ?? status?.view?.outfitsEnabled); S.accounts = accounts || []; S.view = status?.view || null; S.adminInput = status?.adminInput || null; S.sounds = sounds || {}; S.live2dCore = live2dCore || { installed: false };
    lastDeskTheme = currentTheme();
    loadSounds();
    render();
  }

  function tick() {
    if (!S.visible || document.hidden) return;
    const context = ctx();
    for (const item of previews) {
      if (!item.canvas.isConnected) continue;
      item.ctl.tick(context);
      Pet.paint(item.canvas, item.ctl.frame(context), item.pixel);
    }
    if (Desk?.paintDeskPreview && deskPreviews.length) {
      const now = Date.now();
      const theme = currentTheme();
      const themeChanged = theme !== lastDeskTheme;
      if (themeChanged) lastDeskTheme = theme;
      const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
      for (const item of deskPreviews) {
        if (!item.canvas.isConnected) continue;
        if (!themeChanged && (!item.animated || reduced)) continue;
        const data = deskPackForPreview(item.pack);
        Desk.paintDeskPreview(item.canvas, item.styleId, data, { theme, now, reducedMotion: reduced });
      }
    }
  }

  function show() {
    build();
    S.visible = true;
    load().catch(() => toast('桌宠设置读取失败', { kind: 'warning' }));
    clearInterval(frameTimer); clearInterval(statusTimer);
    frameTimer = setInterval(tick, 100);
    // 宠物现在的样子（剩余额度、在不在干活）每 4 秒跟一次，只改状态那一行
    statusTimer = setInterval(async () => {
      if (!S.visible || document.hidden || !S.prefs) return;
      try { S.view = (await pet.status())?.view || S.view; if (N.status) N.status.textContent = statusText(); } catch { /* 下一次再试 */ }
    }, 4000);
  }

  function hide() {
    S.visible = false;
    flushScale();
    clearInterval(frameTimer); clearInterval(statusTimer);
    frameTimer = statusTimer = 0;
  }

  // 在宠物的右键菜单里点了「隐藏桌宠」这类：页面开着就重新读一遍
  pet.onChanged(() => { if (S.visible && !saving) load().catch(() => undefined); });
  window.PulseDeskPet = { show, hide };
})();
