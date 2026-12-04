// Renderer script for toolbar.html. Buttons send an action name to main.js;
// main.js pushes the page's navigation state back so the bar stays in sync.
(function () {
  const api = window.helixBar; // not window.toolbar: that is a built-in (BarProp)
  const root = document.documentElement;
  const $ = (id) => document.getElementById(id);

  // main.js passes the platform in the query string (process.platform is not
  // available to a sandboxed preload).
  const platform = new URLSearchParams(location.search).get('platform');
  if (platform === 'darwin') root.classList.add('mac');

  // A mouse click must not leave a focus ring on the button (focus would
  // stay on it while the page has the keyboard). Keyboard focus still shows.
  document.addEventListener('mousedown', (e) => {
    if (e.target instanceof Element && e.target.closest('button')) e.preventDefault();
  });

  ['back', 'forward', 'reload', 'copy', 'feedback'].forEach((action) => {
    $(action).addEventListener('click', () => api.send(action));
  });
  $('newtab').addEventListener('click', () => api.tabs.create());
  $('newtab').title = platform === 'darwin' ? 'New tab (⌘T)' : 'New tab (Ctrl+T)';

  // "(3) Tasks · Helix" -> "Tasks". The bare product name adds nothing, and
  // the app's default title ("Helix | Neon Apps") just repeats the brand.
  function cleanTitle(title) {
    const t = String(title || '').replace(/^\(\d+\)\s*/, '').replace(/\s*·\s*Helix$/, '').trim();
    return /^Helix\b/.test(t) ? '' : t;
  }

  // A tab whose page has no title of its own is named after its address:
  // /sales/lead-gen/campaigns -> "Campaigns", / -> "Overview".
  function labelFromUrl(url) {
    let u;
    try { u = new URL(url); } catch { return ''; }
    if (!/^https?:$/.test(u.protocol)) return '';
    const parts = u.pathname.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
    const words = parts.filter((p) => !/^[0-9a-f-]{8,}$/i.test(p) && !/\d{3,}/.test(p) && !/^p-/.test(p));
    const last = words[words.length - 1];
    if (!last) return parts.length ? 'Helix' : 'Overview';
    const text = last.replace(/[-_]+/g, ' ');
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  function tabLabel(t) {
    if (t.title === 'Offline') return 'Offline';
    return cleanTitle(t.title) || labelFromUrl(t.url) || (t.loading ? 'Loading…' : 'New Tab');
  }

  // ---- Tab strip ----
  const strip = $('tabs');
  const tabEls = new Map(); // tab id -> element
  let tabState = [];
  let drag = null;

  const SPIN = '<span class="ind spin"></span>';
  const SOUND = '<span class="ind sound"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4.7a.7.7 0 0 0-1.2-.5L6.4 7.6A1.4 1.4 0 0 1 5.4 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.4a1.4 1.4 0 0 1 1 .4l3.4 3.4a.7.7 0 0 0 1.2-.5z"/><path d="M16 9a5 5 0 0 1 0 6"/><path d="M19.4 18.4a9 9 0 0 0 0-12.8"/></svg></span>';
  const CLOSE = '<button class="close" tabindex="-1" aria-label="Close tab"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>';

  function makeTabEl(id) {
    const el = document.createElement('div');
    el.className = 'tab';
    el.dataset.id = String(id);
    el.setAttribute('role', 'tab');
    el.innerHTML = `${SPIN}${SOUND}<span class="label"></span>${CLOSE}`;
    el.querySelector('.close').addEventListener('click', (e) => {
      e.stopPropagation();
      api.tabs.close(id);
    });
    el.addEventListener('pointerdown', (e) => onTabPointerDown(e, el, id));
    // Middle click closes, as in a browser.
    el.addEventListener('auxclick', (e) => {
      if (e.button === 1) { e.preventDefault(); api.tabs.close(id); }
    });
    el.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      api.tabs.menu(id);
    });
    return el;
  }

  function renderTabs(list) {
    tabState = list;
    root.classList.toggle('has-tabs', list.length > 1);
    if (drag) return; // the strip settles when the drag ends
    const seen = new Set();
    list.forEach((t, i) => {
      seen.add(t.id);
      let el = tabEls.get(t.id);
      if (!el) {
        el = makeTabEl(t.id);
        tabEls.set(t.id, el);
      }
      const label = tabLabel(t);
      const labelEl = el.querySelector('.label');
      if (labelEl.textContent !== label) labelEl.textContent = label;
      el.title = cleanTitle(t.title) || label;
      el.classList.toggle('active', !!t.active);
      el.classList.toggle('loading', !!t.loading);
      el.classList.toggle('audible', !!t.audible);
      el.setAttribute('aria-selected', t.active ? 'true' : 'false');
      if (strip.children[i] !== el) strip.insertBefore(el, strip.children[i] || null);
    });
    for (const [id, el] of tabEls) {
      if (!seen.has(id)) {
        el.remove();
        tabEls.delete(id);
      }
    }
    const active = list.find((t) => t.active);
    const activeEl = active && tabEls.get(active.id);
    if (activeEl && list.length > 1) activeEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  // A vertical mouse wheel scrolls an overflowing strip sideways.
  strip.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      strip.scrollLeft += e.deltaY;
      e.preventDefault();
    }
  }, { passive: false });

  // Double-clicking the empty part of the strip opens a new tab (Windows; on a
  // Mac that double-click zooms the window, as in any title bar).
  strip.addEventListener('dblclick', (e) => {
    if (platform !== 'darwin' && e.target === strip) api.tabs.create();
  });

  // ---- Drag to reorder ----
  // Pressing a tab selects it at once; moving the pointer more than a few
  // pixels picks it up, and its neighbours slide aside to show where it lands.
  function onTabPointerDown(e, el, id) {
    if (e.button !== 0 || e.target.closest('.close')) return;
    api.tabs.activate(id);
    drag = { id, el, pointerId: e.pointerId, startX: e.clientX, moved: false };
    el.setPointerCapture(e.pointerId);
  }

  function startDrag() {
    const els = Array.from(strip.querySelectorAll('.tab'));
    drag.items = els.map((el) => {
      const r = el.getBoundingClientRect();
      return { el, id: Number(el.dataset.id), left: r.left, width: r.width, center: r.left + r.width / 2 };
    });
    drag.from = drag.items.findIndex((it) => it.el === drag.el);
    drag.to = drag.from;
    const next = drag.items[drag.from + 1] || drag.items[drag.from - 1];
    const me = drag.items[drag.from];
    drag.gap = next ? Math.abs(next.left - me.left) - (next.left > me.left ? me.width : next.width) : 3;
    strip.classList.add('dragging');
    drag.el.classList.add('dragged');
  }

  function moveDrag(clientX) {
    const items = drag.items;
    const me = items[drag.from];
    const first = items[0];
    const last = items[items.length - 1];
    const dx = Math.max(first.left - me.left, Math.min(last.left + last.width - (me.left + me.width), clientX - drag.startX));
    me.el.style.transform = `translateX(${dx}px)`;
    const center = me.center + dx;
    let to = drag.from;
    // >= / <=: at either end the tab can only line up with the last centre.
    for (let i = drag.from + 1; i < items.length; i++) if (center >= items[i].center) to = i;
    for (let i = drag.from - 1; i >= 0; i--) if (center <= items[i].center) to = i;
    drag.to = to;
    const shift = me.width + drag.gap;
    items.forEach((it, i) => {
      if (i === drag.from) return;
      let t = 0;
      if (drag.from < to && i > drag.from && i <= to) t = -shift;
      if (drag.from > to && i < drag.from && i >= to) t = shift;
      it.el.style.transform = t ? `translateX(${t}px)` : '';
    });
  }

  function endDrag() {
    const d = drag;
    drag = null;
    if (!d || !d.moved) return;
    // Put the elements in their new order before dropping the transforms, so
    // nothing jumps back while main.js confirms the move.
    strip.classList.add('settling');
    const order = d.items.map((it) => it.el);
    const [moved] = order.splice(d.from, 1);
    order.splice(d.to, 0, moved);
    order.forEach((el) => { el.style.transform = ''; strip.appendChild(el); });
    d.el.classList.remove('dragged');
    strip.classList.remove('dragging');
    void strip.offsetWidth;
    strip.classList.remove('settling');
    if (d.to !== d.from) api.tabs.move(d.id, d.to);
    renderTabs(tabState);
  }

  strip.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (!drag.moved) {
      if (Math.abs(e.clientX - drag.startX) < 5) return;
      drag.moved = true;
      startDrag();
    }
    moveDrag(e.clientX);
  });
  strip.addEventListener('pointerup', (e) => { if (drag && e.pointerId === drag.pointerId) endDrag(); });
  strip.addEventListener('pointercancel', (e) => { if (drag && e.pointerId === drag.pointerId) endDrag(); });

  // Parse "rgb(r, g, b)" / "rgba(...)" into a relative luminance (0..1).
  function luminance(color) {
    const m = /rgba?\(([^)]+)\)/.exec(color || '');
    if (!m) return null;
    const [r, g, b, a] = m[1].split(',').map((v) => parseFloat(v));
    if (a === 0) return null;
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }

  let copiedTimer = null;

  // ---- Find in page (Cmd/Ctrl+F) ----
  const input = $('find-input');
  const count = $('find-count');

  // Electron's findNext is inverted from what the name suggests: true starts a
  // new search session, false steps to the next/previous match in it.
  function openFind() {
    root.classList.add('finding');
    input.focus();
    input.select();
    if (input.value) api.find({ text: input.value, forward: true, findNext: true });
  }
  function closeFind(fromMain) {
    root.classList.remove('finding');
    count.textContent = '';
    count.classList.remove('none');
    if (!fromMain) api.findClose();
  }
  function step(forward) {
    if (input.value) api.find({ text: input.value, forward, findNext: false });
  }

  input.addEventListener('input', () => {
    if (!input.value) count.textContent = '';
    api.find({ text: input.value, forward: true, findNext: true });
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); step(!e.shiftKey); }
    if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
  });
  $('find-next').addEventListener('click', () => step(true));
  $('find-prev').addEventListener('click', () => step(false));
  $('find-close').addEventListener('click', () => closeFind());

  api.onState((s) => {
    $('back').disabled = !s.canGoBack;
    $('forward').disabled = !s.canGoForward;
    root.classList.toggle('loading', !!s.loading);
    root.classList.toggle('fullscreen', !!s.fullscreen);

    if (typeof s.title === 'string') $('title').textContent = cleanTitle(s.title);
    if (Array.isArray(s.tabs)) renderTabs(s.tabs);

    // Match the page's own background so the bar reads as part of the app in
    // both the dark and light Helix themes.
    if (s.background) {
      const lum = luminance(s.background);
      if (lum !== null) {
        root.style.setProperty('--bg', s.background);
        root.classList.toggle('light', lum > 0.6);
      }
    }

    if (s.findClosed) closeFind(true);
    if (s.findOpen) openFind();
    if (s.findResult && root.classList.contains('finding')) {
      const { active, matches } = s.findResult;
      count.textContent = input.value ? (matches ? `${active}/${matches}` : 'No results') : '';
      count.classList.toggle('none', !!input.value && !matches);
    }

    if (s.copied) {
      $('copy-icon').classList.add('off');
      $('copied-icon').classList.remove('off');
      $('copy').classList.add('ok');
      $('copy').title = 'Link copied';
      clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => {
        $('copy-icon').classList.remove('off');
        $('copied-icon').classList.add('off');
        $('copy').classList.remove('ok');
        $('copy').title = 'Copy page link';
      }, 1500);
    }
  });
})();
