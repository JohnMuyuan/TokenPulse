'use strict';
/*
 * 问题卡片：Agent 在问你。数据由主进程送来（src/main/desk-pet.ts 的 DeskPetAskData），最新的提问在前面；
 * 这里把最新的摆在最下面、挨着屏幕右下角，并且完整展开；更早的收成一行，点一下换它展开。
 * 每张写着哪个工具、哪个会话、问题和选项（选择题），或者计划的开头（计划等你批准）。
 * 总高度不超过主进程给的 maxHeight：放不下时只有中间的内容滚动，标题和「知道了」一直看得见。
 * 只是给你看：回答还是回到终端里。「知道了」收起这一张，回答了主进程会自己收起。窗口不抢焦点。
 */
(() => {
  const api = window.tokenpulse.deskPet;
  const box = document.getElementById('ak');
  const EN = window.PulseI18n?.lang?.() === 'en';
  const L = (zh, en) => EN ? en : zh;
  const EDGE = 6;
  box.setAttribute('aria-label', L('Agent 在问你', 'An agent is asking you'));
  const el = (tag, attrs = {}, children = []) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) { if (value == null) continue; if (key === 'text') node.textContent = value; else node.setAttribute(key, value); }
    node.append(...children.filter(Boolean));
    return node;
  };
  const KIND = { claude: 'claude', codex: 'chatgpt', grok: 'grok', deepseek: 'deepseek', pi: 'pi', antigravity: 'antigravity' };
  /** 弹过的提问：只有新来的才播弹出来的动画。 */
  const seen = new Set();
  let last = null, openId = '';
  const idOf = item => `${item.key}|${item.ask.id}`;
  const isPlan = item => item.ask.tool === 'ExitPlanMode';

  /** 去掉行内的 Markdown 记号（粗体、行内代码），只留文字。 */
  const plain = text => String(text || '').replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1').replace(/`([^`]+)`/g, '$1');

  function ago(at) {
    const minutes = Math.floor((Date.now() - at) / 60000);
    if (!(at > 0) || minutes < 0) return '';
    if (minutes < 1) return L('刚刚', 'just now');
    if (minutes < 60) return L(`${minutes} 分钟前`, `${minutes} min ago`);
    return L(`${Math.floor(minutes / 60)} 小时前`, `${Math.floor(minutes / 60)} h ago`);
  }

  /** 计划是 Markdown：标题加粗、列表留点号，记号本身不显示。 */
  function planBlock(text) {
    const rows = [];
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || /^(```|~~~|---+$|\*\*\*+$)/.test(line)) continue;
      const head = /^#{1,6}\s+(.*)$/.exec(line), item = /^[-*+]\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(line);
      rows.push(el('p', { class: head ? 'h' : item ? 'li' : null, text: head ? plain(head[1]) : item ? `• ${plain(item[1])}` : plain(line) }));
    }
    return el('div', { class: 'ak-plan' }, rows);
  }

  function questionBlock(q) {
    return el('div', { class: 'ak-q' }, [
      q.header ? el('i', { class: 'bb-chip', text: q.header, title: q.header }) : null,
      el('p', { class: 'ak-question', text: plain(q.question) }),
      q.options.length ? el('ol', { class: 'ak-opts' }, q.options.map((option, i) => el('li', {}, [
        el('i', { text: String(i + 1) }),
        el('div', {}, [el('b', { text: plain(option.label) }), option.description ? el('small', { text: plain(option.description), title: plain(option.description) }) : null]),
      ]))) : null,
      q.multi ? el('p', { class: 'ak-multi', text: L('可以多选', 'Pick any number') }) : null,
    ]);
  }

  function closeButton(id) {
    const close = el('button', { type: 'button', class: 'ak-x', title: L('知道了', 'Got it'), 'aria-label': L('知道了', 'Got it'), text: '×' });
    close.addEventListener('click', event => { event.stopPropagation(); api.askAction('dismiss', id); });
    return close;
  }

  /** 更早的提问：一行，点一下展开。 */
  function foldedCard(item) {
    const id = idOf(item);
    const text = isPlan(item) ? L('计划等你批准', 'Plan waiting for approval') : plain(item.ask.questions[0]?.question);
    const open = el('button', { type: 'button', class: 'ak-open', title: text }, [
      el('i', { class: 'bb-kind ' + (KIND[item.kind] || '') }), el('b', { text: item.agent }), el('span', { text }),
    ]);
    open.addEventListener('click', () => { openId = id; draw(last); });
    return el('section', { class: 'ak-card folded', 'data-key': id, 'data-tool': item.ask.tool }, [open, closeButton(id)]);
  }

  function card(item, fresh) {
    const ask = item.ask, id = idOf(item), plan = isPlan(item);
    const ok = el('button', { type: 'button', class: 'ak-btn', text: L('知道了', 'Got it') });
    ok.addEventListener('click', () => api.askAction('dismiss', id));
    const say = plan ? L('计划写好了，等你批准', 'A plan is waiting for your approval')
      : ask.questions.length > 1 ? L(`有 ${ask.questions.length} 个问题想问你`, `${ask.questions.length} questions for you`)
      : L('有个问题想问你', 'A question for you');
    const where = [item.project, item.title].filter(Boolean).join(' · ');
    const body = el('div', { class: 'ak-content' }, plan ? [ask.plan ? planBlock(ask.plan) : null] : ask.questions.map(questionBlock));
    body.addEventListener('scroll', () => markMore(body), { passive: true });
    return el('section', { class: 'ak-card' + (fresh ? ' pop' : '') + (ask.questions.length > 1 ? ' many' : ''), 'data-key': id, 'data-tool': ask.tool }, [
      el('div', { class: 'ak-head' }, [
        el('i', { class: 'bb-kind ' + (KIND[item.kind] || '') }),
        el('b', { text: item.agent }),
        ask.from ? el('i', { class: 'bb-sub-tag' + (ask.swarm ? ' swarm' : ''), text: ask.swarm ? `Swarm · ${ask.from}` : L(`子代理 · ${ask.from}`, `Subagent · ${ask.from}`) }) : null,
        el('time', { text: ago(ask.at) }),
        closeButton(id),
      ]),
      where ? el('p', { class: 'ak-where', text: where, title: where }) : null,
      el('p', { class: 'ak-say', text: say }),
      body,
      el('div', { class: 'ak-foot' }, [
        el('small', { text: plan ? L('回到终端里批准或修改', 'Approve or edit it in the terminal') : L('回到终端里回答', 'Answer it in the terminal') }),
        ok,
      ]),
    ]);
  }

  /** 下面还有内容没露出来：底边淡出，提示可以往下滚。 */
  function markMore(body) { body.classList.toggle('more', body.scrollHeight - body.clientHeight - body.scrollTop > 2); }

  function report() { api.askSize(box.offsetWidth + EDGE * 2, box.offsetHeight + EDGE * 2); }
  function draw(data) {
    if (!data) return;
    last = data;
    document.documentElement.dataset.theme = data.theme === 'dark' ? 'dark' : 'light';
    box.style.maxHeight = (data.maxHeight > 0 ? data.maxHeight : 640) - EDGE * 2 + 'px';
    const items = [...data.cards].reverse(), ids = new Set(items.map(idOf));
    const newest = items[items.length - 1];
    // 新来的提问、或者展开着的那张没了：展开最新的
    if (newest && (!ids.has(openId) || !seen.has(idOf(newest)))) openId = idOf(newest);
    const old = box.querySelector('.ak-content'), oldKey = old?.closest('.ak-card')?.dataset.key, scroll = old?.scrollTop || 0;
    const cards = items.map(item => {
      const id = idOf(item), fresh = !seen.has(id);
      seen.add(id);
      return id === openId ? card(item, fresh) : foldedCard(item);
    });
    for (const id of seen) if (!ids.has(id)) seen.delete(id);
    let more = null;
    if (data.more > 0 || data.cards.length > 1) {
      const all = el('button', { type: 'button', class: 'ak-btn', text: L('全部收起', 'Dismiss all') });
      all.addEventListener('click', () => api.askAction('dismiss-all'));
      const total = data.cards.length + Math.max(0, data.more || 0);
      more = el('div', { class: 'ak-more' }, [el('span', { text: L(`${total} 个提问在等你`, `${total} questions waiting`) }), all]);
    }
    box.replaceChildren(...[more, ...cards].filter(Boolean));
    const body = box.querySelector('.ak-content');
    if (body) { if (oldKey === openId) body.scrollTop = scroll; markMore(body); }
    report();
  }

  new ResizeObserver(() => { if (last) { report(); const body = box.querySelector('.ak-content'); if (body) markMore(body); } }).observe(box);
  api.onAsk(draw);
  api.askData().then(draw).catch(() => undefined);
  // 「几分钟前」会过时：只改这一处，不重画卡片
  setInterval(() => {
    const item = last?.cards.find(entry => idOf(entry) === openId), time = box.querySelector('.ak-head time');
    if (item && time) time.textContent = ago(item.ask.at);
  }, 30000);
})();
