const $ = (s) => document.querySelector(s);
const bubble = $('#bubble');
const panel = $('#panel');
const header = $('#header');
const list = $('#list');
const search = $('#search');
const btnKeepOpen = $('#btnKeepOpen');
const btnQuit = $('#btnQuit');

const ICONS = {
  text: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M5 6h14M5 12h14M5 18h9"/></svg>',
  image: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 17l-5-5-9 8"/></svg>',
  star: (filled) => `<svg width="11" height="11" viewBox="0 0 24 24" fill="${filled ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"><path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/></svg>`,
  pinmark: '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/></svg>',
  close: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
};

// ---------- State ----------
let items = [];
let selectedId = null;
let copiedId = null;
let copiedTimer = null;

let isOpen = false;
let keepOpen = false;   // pin button in the header
let held = false;       // opened via hotkey: stays until the mouse enters and leaves
let dragging = false;
let dragFromBubble = false;
let openTimer = null;
let closeTimer = null;
let collapseTimer = null;

// ---------- Helpers ----------
function timeAgo(ts) {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 172800) return 'yesterday';
  return new Date(ts).toLocaleDateString('en-US');
}
const looksLikeCode = (t) => /[{};=]|=>|^\s{2,}\S/m.test(t) && t.includes('\n');
const el = (tag, cls, html) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html !== undefined) e.innerHTML = html;
  return e;
};

// ---------- Rendering ----------
function filtered() {
  const q = search.value.trim().toLowerCase();
  return q ? items.filter((i) => i.type === 'text' && i.text.toLowerCase().includes(q)) : items;
}

function renderList() {
  const shown = filtered();
  if (!shown.some((i) => i.id === selectedId)) selectedId = shown.length ? shown[0].id : null;

  list.textContent = '';
  if (!shown.length) {
    list.appendChild(el('div', 'empty')).textContent = search.value ? 'No matches' : 'Copy something and it shows up here';
  }
  for (const it of shown) {
    const row = el('div', 'row' + (it.id === selectedId ? ' sel' : ''));

    const main = el('button', 'row-main');
    main.appendChild(el('span', `chip ${it.type}`, ICONS[it.type]));
    const txt = el('span', 'row-text');
    const title = el('span', 'row-title');
    title.textContent = it.type === 'text' ? it.text.split('\n').find((l) => l.trim()) || it.text : `Image ${it.size}`;
    const time = el('span', 'row-time' + (it.id === copiedId ? ' copied' : ''));
    time.textContent = it.id === copiedId ? 'Copied ✓' : timeAgo(it.ts);
    txt.append(title, time);
    main.appendChild(txt);
    main.addEventListener('click', () => onPick(it));
    row.appendChild(main);

    if (it.pinned) row.appendChild(el('span', 'pinmark', ICONS.pinmark));

    const acts = el('div', 'acts');
    const pin = el('button', 'act' + (it.pinned ? ' pinned' : ''), ICONS.star(it.pinned));
    pin.setAttribute('aria-label', it.pinned ? 'Unpin' : 'Pin');
    pin.addEventListener('click', (e) => { e.stopPropagation(); window.api.togglePin(it.id); });
    const del = el('button', 'act', ICONS.close);
    del.setAttribute('aria-label', 'Remove');
    del.addEventListener('click', (e) => { e.stopPropagation(); window.api.removeItem(it.id); });
    acts.append(pin, del);
    row.appendChild(acts);

    list.appendChild(row);
  }
  renderDetail();
}

function renderDetail() {
  const it = items.find((i) => i.id === selectedId);
  const tag = $('#tag');
  const meta = $('#meta');
  const content = $('#content');
  content.textContent = '';
  if (!it) { tag.textContent = ''; meta.textContent = ''; return; }

  tag.className = `tag ${it.type}`;
  tag.textContent = it.type.toUpperCase();
  if (it.type === 'text') {
    meta.textContent = `${it.text.length.toLocaleString('en-US')} chars · ${timeAgo(it.ts)}`;
    const t = el('div', 'text' + (looksLikeCode(it.text) ? ' mono' : ''));
    t.textContent = it.text;
    content.appendChild(t);
  } else {
    meta.textContent = `${it.size} · ${timeAgo(it.ts)}`;
    const img = document.createElement('img');
    img.src = it.url;
    img.alt = 'Copied image';
    content.appendChild(img);
  }
}

// Single click = copy to clipboard. The item keeps its place in the list.
function onPick(it) {
  selectedId = it.id;
  copiedId = it.id;
  window.api.copyItem(it.id);
  clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => { copiedId = null; renderList(); }, 1200);
  renderList();
}

// ---------- Open / close ----------
async function openPanel() {
  clearTimeout(closeTimer);
  clearTimeout(collapseTimer);
  if (isOpen) return;
  isOpen = true;
  document.body.classList.add('busy');           // hide bubble instantly
  const origin = await window.api.expand();      // window grows to panel size
  if (!isOpen) return;
  if (origin) panel.style.transformOrigin = `${origin.x}px ${origin.y}px`;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (isOpen) document.body.classList.add('open');
  }));
}

function closePanel() {
  if (!isOpen) return;
  isOpen = false;
  held = false;
  document.body.classList.remove('open');
  if (document.activeElement === search) search.blur();
  clearTimeout(collapseTimer);
  collapseTimer = setTimeout(async () => {
    if (isOpen) return;
    await window.api.collapse();                 // window shrinks back to the bubble
    if (!isOpen) document.body.classList.remove('busy');
  }, 220);
}

function closeSoon() {
  clearTimeout(closeTimer);
  if (keepOpen || held || dragging) return;
  closeTimer = setTimeout(closePanel, 300);
}

document.documentElement.addEventListener('mouseenter', () => { clearTimeout(closeTimer); held = false; });
document.documentElement.addEventListener('mouseleave', () => { if (isOpen) closeSoon(); });

bubble.addEventListener('pointerenter', () => {
  if (dragging) return;
  clearTimeout(openTimer);
  openTimer = setTimeout(openPanel, 180);
});
bubble.addEventListener('pointerleave', () => clearTimeout(openTimer));

// ---------- Dragging (bubble or panel header) ----------
function beginDrag(e, fromBubble) {
  if (e.button !== 0) return;
  clearTimeout(openTimer);
  dragging = true;
  dragFromBubble = fromBubble;
  e.currentTarget.setPointerCapture(e.pointerId);
  window.api.dragStart();
}
bubble.addEventListener('pointerdown', (e) => beginDrag(e, true));
header.addEventListener('pointerdown', (e) => { if (!e.target.closest('button')) beginDrag(e, false); });
window.addEventListener('pointerup', async () => {
  if (!dragging) return;
  dragging = false;
  const { moved, origin } = await window.api.dragEnd();
  if (origin) panel.style.transformOrigin = `${origin.x}px ${origin.y}px`;
  if (dragFromBubble && !moved) openPanel(); // a plain click on the bubble opens it
});

// ---------- Header & search ----------
btnKeepOpen.addEventListener('click', () => {
  keepOpen = !keepOpen;
  btnKeepOpen.classList.toggle('on', keepOpen);
});

btnQuit.addEventListener('click', () => window.api.quitApp());

// The window is not focusable by default (so it never steals focus);
// it becomes focusable only while you type in the search box.
search.addEventListener('pointerdown', async (e) => {
  e.preventDefault();
  await window.api.requestFocus(true);
  search.focus();
});
search.addEventListener('blur', () => window.api.requestFocus(false));
search.addEventListener('input', renderList);
search.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { search.value = ''; search.blur(); renderList(); }
});

// ---------- From main process ----------
window.api.onHistory((data) => { items = data; renderList(); });
window.api.onOrigin((o) => { panel.style.transformOrigin = `${o.x}px ${o.y}px`; });
window.api.onToggle(() => {
  if (isOpen) { keepOpen = false; btnKeepOpen.classList.remove('on'); closePanel(); }
  else { held = true; openPanel(); }
});

setInterval(() => { if (isOpen) renderList(); }, 60000); // refresh "x min ago"
renderList();
