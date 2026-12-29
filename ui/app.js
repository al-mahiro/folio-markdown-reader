'use strict';
const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) k in e ? (e[k] = v) : e.setAttribute(k, v);
  e.append(...kids.filter(k => k != null));
  return e;
};
const icon = n => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.appendChild(document.createElementNS(s.namespaceURI, 'use')).setAttribute('href', '#i-' + n);
  return s;
};
async function api(cmd, args = {}) {
  const r = await fetch('/api/' + cmd, { method: 'POST', body: JSON.stringify(args) });
  const v = await r.json();
  if (!r.ok) throw Object.assign(new Error(v.error), { code: v.code });
  return v;
}
const scripts = {};
const script = src => scripts[src] ??= new Promise((ok, no) =>
  document.head.append(el('script', { src, onload: ok, onerror: no })));
const debounce = (f, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(f, ms, ...a); }; };

let S;                       // settings from the Rust side
let ui = { theme: 'light', font: 'book', size: 17, width: 'normal', side: true, toc: true, pins: [], pos: {}, letter: false, tabs: [], tab: 0, day: 'light', dark: false };
let files = [], version = -1, tree = null;
const open_ = new Set();     // expanded folders
let doc = null;              // { path, text, html, stamp, readonly }
let tabs = [], tab = null;    // each tab keeps its own back/forward list: { hist, at }
const shut = [];             // files of closed tabs, for Ctrl+Shift+T
let editing = false, dirty = false, inline = null;

const save = (...keys) => api('ui', Object.fromEntries(keys.map(k => [k, ui[k]])));
const base = p => p.slice(p.lastIndexOf('\\') + 1);
const dir = p => p.slice(0, p.lastIndexOf('\\'));
const stem = p => base(p).replace(/\.(md|markdown|mdown|mkd|mdx)$/i, '');
const nice = p => S.home && p.toLowerCase().startsWith(S.home.toLowerCase() + '\\') ? p.slice(S.home.length + 1) : p;
/** The last two folders of a path: enough to tell files apart in a narrow list. */
const short = p => { const a = nice(p).split('\\'); return a.length > 3 ? '… \\ ' + a.slice(-2).join(' \\ ') : a.join(' \\ '); };
const ago = t => {
  const d = (Date.now() / 1000 - t) / 86400;
  return d < 1 / 24 ? 'just now' : d < 1 ? Math.floor(d * 24) + ' h ago' : d < 2 ? 'yesterday' : d < 30 ? Math.floor(d) + ' days ago'
    : new Date(t * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
};

/* ---------- messages ---------- */
let toastTimer;
function toast(msg, label, act) {
  $('toast').replaceChildren(el('span', {}, msg));
  if (label) $('toast').append(el('button', { onclick() { $('toast').hidden = true; act(); } }, label));
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').hidden = true, label ? 8000 : 3500);
}
const attempt = f => async (...a) => { try { return await f(...a); } catch (e) { toast(e.message); } };

/** Shows a question; resolves to the chosen button's value, or null if dismissed. */
function ask(title, text, buttons) {
  return new Promise(done => {
    const d = $('dlg');
    const pick = v => { d.onclose = null; d.close(); done(v); };
    d.replaceChildren(el('form', { onsubmit: e => e.preventDefault() }, el('h1', {}, title), el('p', {}, text),
      el('div', { className: 'end' }, ...buttons.map(([label, v, main]) =>
        el('button', { type: 'button', className: main ? 'primary' : '', autofocus: !!main, onclick: () => pick(v) }, label)))));
    d.onclose = () => done(null);
    d.showModal();
  });
}

/* ---------- look ---------- */
function applyLook() {
  const r = document.documentElement;
  const theme = ui.theme === 'auto' ? (night.matches ? 'dark' : ui.day) : ui.theme;
  Object.assign(r.dataset, { theme, font: ui.font, width: ui.width });
  const dark = theme === 'dark';
  $('b-night').firstChild.firstChild.setAttribute('href', dark ? '#i-sun' : '#i-moon');
  $('b-night').title = (dark ? 'Day mode' : 'Night mode') + ' (Ctrl+Shift+L)'; $('b-night').ariaLabel = dark ? 'Day mode' : 'Night mode';
  if (!dark) ui.day = theme;
  if (ui.dark !== dark) { ui.dark = dark; save('dark', 'day'); }
  r.style.setProperty('--size', ui.size + 'px');
  document.body.classList.toggle('side', ui.side);
  document.body.classList.toggle('toc', ui.toc);
  // Windows draws the window's outer edge itself, so it needs the colour as plain numbers.
  const c = new OffscreenCanvas(1, 1).getContext('2d');
  c.fillStyle = getComputedStyle($('top')).backgroundColor; c.fillRect(0, 0, 1, 1);
  api('edge', { dark, rgb: [...c.getImageData(0, 0, 1, 1).data].slice(0, 3) });
  requestAnimationFrame(fit);
}
const night = matchMedia('(prefers-color-scheme: dark)');
night.onchange = () => ui.theme === 'auto' && applyLook();
function toggleNight() { ui.theme = ui.dark ? ui.day : 'dark'; applyLook(); save('theme'); }
function setSize(n) { ui.size = Math.min(28, Math.max(12, n)); applyLook(); save('size'); }
function seg(label, key, opts) {
  const box = el('div', { className: 'seg', role: 'radiogroup', ariaLabel: label });
  for (const [v, name] of opts) box.append(el('button', {
    role: 'radio', ariaChecked: String(ui[key] === v),
    onclick() { ui[key] = v; for (const b of box.children) b.ariaChecked = String(b === this); applyLook(); save(key); },
  }, name));
  return el('div', { className: 'opt' }, el('span', {}, label), box);
}
function showLook() {
  const n = el('button', { disabled: true, style: 'opacity:1' }, String(ui.size));
  const step = d => () => { setSize(ui.size + d); n.textContent = ui.size; };
  $('look').replaceChildren(
    seg('Colours', 'theme', [['light', 'Light'], ['sepia', 'Sepia'], ['dark', 'Night'], ['auto', 'Auto']]),
    seg('Font', 'font', [['book', 'Book'], ['modern', 'Modern']]),
    el('div', { className: 'opt' }, el('span', {}, 'Text size'), el('div', { className: 'seg' },
      el('button', { onclick: step(-1), ariaLabel: 'Smaller' }, '−'), n, el('button', { onclick: step(1), ariaLabel: 'Larger' }, '+'))),
    seg('Page width', 'width', [['narrow', 'Narrow'], ['normal', 'Normal'], ['wide', 'Wide']]));
  popup($('look'), $('b-look'));
}
let popFrom = null;
function popup(p, anchor, x, y) {
  const again = !p.hidden && popFrom === anchor && anchor;
  closePops();
  if (again) return;
  popFrom = anchor;
  p.hidden = false;
  const a = anchor?.getBoundingClientRect(), w = p.offsetWidth, h = p.offsetHeight;
  p.style.left = Math.max(8, Math.min(a ? a.left + a.width / 2 - w / 2 : x, innerWidth - w - 8)) + 'px';
  p.style.top = Math.max(8, Math.min(a ? (a.top > innerHeight / 2 ? a.top - h - 10 : a.bottom + 8) : y, innerHeight - h - 8)) + 'px';
}
function closePops() { popFrom = null; $('menu').hidden = $('look').hidden = true; }
function menu(items, anchor, x, y) {
  $('menu').replaceChildren(...items.filter(Boolean).map(i => i === '-' ? el('hr')
    : el('button', { role: 'menuitem', onclick() { closePops(); i[1](); } }, i[0], i[2] ? el('kbd', {}, i[2]) : null)));
  popup($('menu'), anchor, x, y);
}

/* ---------- permission ---------- */
function accessDialog(first) {
  return new Promise(done => {
    let mode = S.mode || 'all', folders = [...S.folders];
    const list = el('ul', { className: 'folders' });
    const own = !/^.:\\$/.test(S.places[0] || ''); // no drive besides Windows' own
    const where = own ? 'your user folder' : S.places.map(d => d.slice(0, 2)).join(' and ').replace(/ and (?=.* and )/g, ', ');
    const go = el('button', { type: 'submit', className: 'primary' });
    const add = attempt(async () => {
      const p = await api('pick_folder');
      if (p && !folders.includes(p)) folders.push(p);
      paint();
    });
    const paint = () => {
      list.replaceChildren(...folders.map(f => el('li', {}, el('span', { title: f }, f),
        el('button', { type: 'button', title: 'Remove', onclick() { folders = folders.filter(x => x !== f); paint(); } }, icon('x')))),
        el('button', { type: 'button', className: 'plain', onclick: add }, folders.length ? 'Add another folder' : 'Choose a folder'));
      list.hidden = mode !== 'folders';
      hid.parentElement.hidden = mode === 'none';
      sys.parentElement.hidden = mode !== 'all';
      go.disabled = mode === 'folders' && !folders.length;
      go.textContent = mode === 'none' ? 'Continue' : 'Allow';
    };
    const sys = el('input', { type: 'checkbox', checked: S.system });
    const hid = el('input', { type: 'checkbox', checked: S.hidden });
    const choice = (v, title, text) => el('label', { className: 'choice' },
      el('input', { type: 'radio', name: 'mode', value: v, checked: mode === v, onchange() { mode = v; paint(); } }),
      el('b', {}, title), el('small', {}, text));
    const d = $('dlg');
    d.replaceChildren(el('form', {
      async onsubmit(e) {
        e.preventDefault();
        Object.assign(S, { mode, folders, hidden: hid.checked, system: sys.checked });
        d.onclose = d.oncancel = null; d.close();
        await api('grant', { mode, folders, hidden: hid.checked, system: sys.checked });
        rescan(); done(true);
      },
    },
      el('div', {}, el('h1', {}, first ? 'Which files may Folio read?' : 'What Folio may read'),
        el('p', { style: 'margin-top:6px' }, 'Folio lists only Markdown files. Your files stay on this PC, and you can change this later in Settings.')),
      el('div', {},
        choice('all', own ? 'My files' : 'My drives', `Finds every Markdown file ${own ? 'in' : 'on'} ${where}.`),
        choice('folders', 'Only folders I choose', 'Folio can’t look anywhere else.'),
        choice('none', 'Nothing automatically', 'You open each file yourself.'), list),
      el('div', { className: 'checks' }, el('label', {}, sys, ` Also look on ${S.sys}, where Windows and programs are`),
        el('label', {}, hid, ' Include hidden folders (names starting with a dot)')),
      el('div', { className: 'end' }, first ? null : el('button', { type: 'button', onclick: () => d.close() }, 'Cancel'), go)));
    d.oncancel = e => first && e.preventDefault();
    d.onclose = () => { d.oncancel = null; done(false); };
    paint();
    d.showModal();
  });
}
function settings() {
  const d = $('dlg');
  const what = { all: S.system ? `Your drives, including ${S.sys}` : `Your drives, except ${S.sys}`, folders: S.folders.length + (S.folders.length === 1 ? ' folder' : ' folders'), none: 'Only files you open yourself' }[S.mode];
  const keys = [['New tab', 'Ctrl+T'], ['Close tab', 'Ctrl+W'], ['Next tab', 'Ctrl+Tab'], ['Bring back a closed tab', 'Ctrl+Shift+T'], ['Night mode', 'Ctrl+Shift+L'],
    ['Search files and text', 'Ctrl+P'], ['Find on this page', 'Ctrl+F'], ['Edit, or finish editing', 'Ctrl+E'], ['Save', 'Ctrl+S'],
    ['Save as PDF', 'Ctrl+Shift+S'], ['Text size', 'Ctrl + / Ctrl −'], ['Files panel', 'Ctrl+B'], ['Contents panel', 'Ctrl+Shift+B'], ['Back and forward', 'Alt+← / Alt+→']];
  d.replaceChildren(el('form', { onsubmit: e => e.preventDefault() }, el('h1', {}, 'Settings'),
    el('div', {}, el('h2', {}, 'What Folio may read'), el('p', { style: 'margin-bottom:9px' }, what),
      el('button', { type: 'button', className: 'plain', onclick() { d.close(); accessDialog(false); } }, 'Change')),
    el('div', {}, el('h2', {}, 'Open .md files with a double-click'),
      el('p', { style: 'margin-bottom:9px' }, 'Adds Folio to Windows’ list of apps, then opens Windows Settings so you can choose it for .md files.'),
      el('button', { type: 'button', className: 'plain', onclick: attempt(async () => { await api('register'); toast('In Windows Settings, choose Folio for .md files.'); }) }, 'Set up')),
    el('div', {}, el('h2', {}, 'PDF page size'), (() => { const s = seg('PDF page size', 'letter', [[false, 'A4'], [true, 'Letter']]); s.firstChild.remove(); s.style.maxWidth = '220px'; for (const b of s.querySelectorAll('button')) b.type = 'button'; return s; })()),
    el('div', {}, el('h2', {}, 'Shortcuts'), el('div', { className: 'keys' }, ...keys.flatMap(([a, b]) => [el('span', {}, a), el('kbd', {}, b)]))),
    el('div', { className: 'end' }, el('button', { type: 'button', className: 'primary', onclick: () => d.close() }, 'Close'))));
  d.onclose = null;
  d.showModal();
}

/* ---------- library ---------- */
async function refreshIndex() {
  const r = await api('index');
  if (r.version === version) return;
  version = r.version; files = r.files; tree = null;
  drawLib(); if (!doc) home();
}
let polling = false;
async function rescan() {
  api('scan');
  if (polling) return;
  polling = true;
  $('b-scan').classList.add('spin');
  let st;
  do {
    await new Promise(r => setTimeout(r, 250));
    st = await api('status');
    $('b-scan').title = st.scanning ? `Looking… ${st.found.toLocaleString()} found` : 'Look for new files';
    if (st.scanning && !files.length && !$('q').value) {
      const n = $('lib').querySelector('.none');
      if (n) n.textContent = `Looking for Markdown files… ${st.found.toLocaleString()} found`;
    }
  } while (st.scanning);
  polling = false;
  $('b-scan').classList.remove('spin');
  refreshIndex();
}
function buildTree() {
  const root = { dirs: new Map(), files: [], path: '', n: 0 };
  for (const f of files) {
    let node = root; node.n++;
    const parts = f.p.split('\\'); parts.pop();
    for (const part of parts) {
      let k = node.dirs.get(part);
      if (!k) node.dirs.set(part, k = { dirs: new Map(), files: [], path: node.path ? node.path + '\\' + part : part, n: 0 });
      node = k; node.n++;
    }
    node.files.push(f);
  }
  return root;
}
const order = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;
function fileRow(p, sub, extra) {
  return el('button', { className: 'row' + (doc?.path === p ? ' on' : ''), title: p, onclick: () => openDoc(p), 'data-p': p },
    el('span', {}, stem(p), sub ? el('small', {}, sub) : null, ...(extra || [])));
}
/** In "folders" mode the list starts at the chosen folders, not at the drive. */
function treeTop() {
  if (S.mode !== 'folders') return tree;
  const top = { dirs: new Map(), files: [] };
  for (const f of S.folders) {
    let n = tree;
    for (const part of f.split('\\').filter(Boolean)) n = n && [...n.dirs].find(([k]) => k.toLowerCase() === part.toLowerCase())?.[1];
    if (n) top.dirs.set([...top.dirs.keys()].includes(base(f)) ? nice(f) : base(f) || f, n);
  }
  if (top.dirs.size === 1 && !open_.size) open_.add([...top.dirs.values()][0].path);
  return top;
}
function branch(node, top) {
  const out = [];
  for (let [name, d] of [...node.dirs].sort((a, b) => order(a[0], b[0]))) {
    if (!(top && S.mode === 'folders')) while (d.dirs.size === 1 && !d.files.length) { const [n, k] = [...d.dirs][0]; name += '\\' + n; d = k; } // skip empty levels
    const kids = el('div', { className: 'kids', hidden: true });
    const b = el('button', {
      className: 'row dir', title: d.path, ariaExpanded: 'false',
      onclick() {
        const show = kids.hidden;
        if (show && !kids.firstChild) kids.append(...branch(d));
        kids.hidden = !show; this.ariaExpanded = String(show);
        show ? open_.add(d.path) : open_.delete(d.path);
      },
    }, icon('chev'), el('span', {}, top && S.mode === 'all' ? nice(d.path) : name), el('em', {}, d.n.toLocaleString()));
    out.push(b, kids);
    if (open_.has(d.path)) { kids.append(...branch(d)); kids.hidden = false; b.ariaExpanded = 'true'; }
  }
  return out.concat(node.files.sort((a, b) => order(base(a.p), base(b.p))).map(f => fileRow(f.p)));
}
function drawLib() {
  if ($('q').value.trim()) return search();
  const lib = $('lib'), top = lib.scrollTop, out = [];
  if (ui.pins.length) out.push(el('h2', {}, 'Pinned'), ...ui.pins.map(p => fileRow(p, short(dir(p)))));
  if (S.recent.length) out.push(el('h2', {}, 'Recent'), ...S.recent.slice(0, 5).map(p => fileRow(p, short(dir(p)))));
  out.push(el('h2', {}, 'All files'));
  if (files.length) {
    tree ??= buildTree();
    out.push(...branch(treeTop(), true));
  } else if (!S.mode) out.push(el('p', { className: 'none' }, 'Folio can list your Markdown files here once you allow it.'),
    el('button', { className: 'plain', style: 'margin-left:8px', onclick: () => accessDialog(false) }, 'Choose what to allow'));
  else out.push(el('p', { className: 'none' }, S.mode === 'none' ? 'Folio isn’t looking for files. Use Open, or change this in Settings.'
    : polling ? 'Looking for Markdown files…' : 'No Markdown files found here yet.'));
  lib.replaceChildren(...out);
  lib.scrollTop = top;
}
function lit(text, q) {
  const i = text.toLowerCase().indexOf(q);
  return i < 0 ? [text] : [text.slice(0, i), el('mark', {}, text.slice(i, i + q.length)), text.slice(i + q.length)];
}
let searchId = 0;
const deep = debounce(async (q, id) => {
  const hits = await api('search', { q });
  if (id !== searchId) return;
  $('lib').querySelector('.wait')?.remove();
  $('lib').append(...(hits.length ? hits.map(h => {
    const r = fileRow(h.p, `${short(dir(h.p))} · ${h.n} ${h.n === 1 ? 'match' : 'matches'}`, h.lines.map(l => el('small', { className: 'snip' }, ...lit(l, q))));
    r.onclick = async () => { await openDoc(h.p); showFind(q); };
    return r;
  }) : [el('p', { className: 'none' }, 'No text matches.')]));
}, 220);
function search() {
  const q = $('q').value.trim().toLowerCase(), id = ++searchId;
  if (!q) return drawLib();
  const words = q.split(/\s+/), hits = [];
  for (const f of files) {
    const low = f.p.toLowerCase(), name = low.slice(low.lastIndexOf('\\') + 1);
    if (!words.every(w => low.includes(w))) continue;
    hits.push([name.startsWith(q) ? 0 : name.includes(q) ? 1 : words.some(w => name.includes(w)) ? 2 : 3, -f.t, f.p]);
  }
  hits.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  $('lib').replaceChildren(el('h2', {}, 'File names'),
    ...(hits.length ? hits.slice(0, 30).map(h => fileRow(h[2], short(dir(h[2])))) : [el('p', { className: 'none' }, 'No file names match.')]),
    el('h2', {}, 'Inside files'), el('p', { className: 'none wait' }, 'Searching…'));
  $('lib').scrollTop = 0;
  deep(q, id);
}
function home() {
  if (doc) return;
  const list = [...files].sort((a, b) => b.t - a.t).slice(0, 9).map(f => {
    const r = fileRow(f.p); r.classList.add('entry');
    r.replaceChildren(el('b', {}, stem(f.p)), el('i'), el('time', {}, ago(f.t)), el('small', {}, short(dir(f.p))));
    return r;
  });
  $('home').replaceChildren(
    el('h1', {}, list.length ? 'Recently changed' : 'Open a Markdown file'),
    ...(list.length ? [el('div', { className: 'list' }, ...list)] : [el('p', {}, 'Choose a file, or drop one anywhere in this window.')]),
    el('div', { className: 'acts' }, el('button', { className: 'primary', onclick: pickFile }, 'Open a file'), el('button', { className: 'plain', onclick: newFile }, 'New note')));
  $('home').hidden = false; $('sheet').hidden = true; $('toc').hidden = true;
}

/* ---------- opening ---------- */
const pickFile = attempt(async () => { for (const p of await api('pick_file')) await openDoc(p); });
const newFile = attempt(async () => {
  if (!await leaveEdit()) return;
  const p = await api('new_file', { path: doc?.path || '' });
  if (p) { await openDoc(p); if (doc?.path === p) startEdit(); rescan(); }
});
const keepPos = debounce(() => {
  if (!doc || editing) return;
  delete ui.pos[doc.path];
  if ($('desk').scrollTop > 40) ui.pos[doc.path] = Math.round($('desk').scrollTop);
  const k = Object.keys(ui.pos); if (k.length > 200) delete ui.pos[k[0]];
  save('pos');
}, 500);

let opening = 0, touched = false;
for (const t of ['wheel', 'keydown', 'mousedown']) addEventListener(t, () => touched = true, { capture: true, passive: true });
async function openDoc(path, opt = {}) {
  if (!await leaveEdit()) return false;
  const id = ++opening;
  let d;
  try { d = await api('open', { path, link: opt.link }); } catch (e) {
    if (id !== opening) return false;
    if (e.code === 'missing') {
      S.recent = S.recent.filter(p => p !== path); ui.pins = ui.pins.filter(p => p !== path);
      if (!opt.link) { api('forget', { path }); save('pins'); drawLib(); }
      toast(e.message);
    } else if (e.code === 'denied') toast(e.message, 'Open a file', pickFile);
    else toast(e.message);
    return false;
  }
  if (id !== opening) return false;
  const twin = !opt.step && (!opt.link || opt.background) && tabs.find(t => t !== tab && t !== opt.tab && pathOf(t) === d.path);
  if (opt.background) {
    if (!twin && pathOf(tab) !== d.path) { tabs.splice(tabs.indexOf(tab) + 1, 0, { hist: [{ path: d.path }], at: 0 }); keepTabs(); }
    return true;
  }
  remember();
  if (opt.tab) tab = opt.tab;
  else if (twin) { tab = twin; opt = { hash: opt.hash, top: here().top, step: true }; }
  else if (!opt.step && !opt.link && doc && doc.path !== d.path) tabs.splice(tabs.indexOf(tab) + 1, 0, tab = { hist: [], at: -1 });
  if (!opt.step && pathOf(tab) !== d.path) { tab.hist.length = tab.at + 1; tab.hist.push({ path: d.path }); tab.at++; }
  if (opt.to != null) tab.at = opt.to;
  doc = d;
  S.recent = [d.path, ...S.recent.filter(p => p !== d.path)].slice(0, 30);
  $('home').hidden = true; $('sheet').hidden = false;
  closeFind(); wake();
  const top = opt.top ?? ui.pos[d.path] ?? 0;
  touched = false;
  // Diagrams and equations change the page's height as they appear, so settle on the place again after.
  show(d.html).then(() => { if (doc === d && !touched && !opt.hash) $('desk').scrollTop = top; });
  $('desk').scrollTop = top;
  if (opt.hash) jump(opt.hash);
  header(); keepTabs(); drawLib(); spy();
  if (innerWidth <= 760) document.body.classList.remove('side');
  $('desk').focus({ preventScroll: true });
  return true;
}
function header() {
  const n = tab.hist.length;
  $('b-back').hidden = $('b-fwd').hidden = n < 2;
  $('b-back').disabled = tab.at <= 0; $('b-fwd').disabled = tab.at >= n - 1;
  const pinned = !!doc && ui.pins.includes(doc.path);
  $('b-pin').ariaPressed = String(pinned); $('b-pin').title = pinned ? 'Unpin this file' : 'Pin this file';
  $('dock').hidden = !doc; $('docbar').hidden = editing; $('editbar').hidden = !editing;
  $('dirty').textContent = dirty ? 'Not saved yet' : 'Saved'; $('b-save').disabled = !dirty;
  api('title', { title: doc ? `${stem(doc.path)} – Folio` : 'Folio' });
  drawTabs();
}
async function step(n) {
  const h = tab.hist[tab.at + n];
  if (h) await openDoc(h.path, { step: true, same: true, top: h.top, to: tab.at + n });
}

/* ---------- tabs ---------- */
const here = () => tab?.hist[tab.at] || {};
const pathOf = t => t?.hist[t.at]?.path;
/** Notes how far down the current page we are, before leaving it. */
function remember() { if (doc && !editing && here().path === doc.path) here().top = $('desk').scrollTop; }
function keepTabs() {
  ui.tabs = tabs.map(pathOf).filter(Boolean); ui.tab = Math.max(0, ui.tabs.indexOf(pathOf(tab)));
  save('tabs', 'tab'); drawTabs();
}
const tabName = t => {
  const p = pathOf(t);
  if (!p) return 'New tab';
  return tabs.some(o => o !== t && pathOf(o) && stem(pathOf(o)) === stem(p)) ? `${stem(p)} (${base(dir(p))})` : stem(p);
};
/** Tabs narrow as they multiply; any that still don't fit move into the "all tabs" menu. */
function drawTabs() {
  const box = $('tabs'), room = Math.max(1, Math.floor((innerWidth - 300) / 104)), i = tabs.indexOf(tab);
  const from = Math.max(0, Math.min(i - (room >> 1), tabs.length - room));
  $('b-alltabs').hidden = tabs.length <= room;
  box.replaceChildren(...tabs.slice(from, from + room).map(t => {
    const name = tabName(t), on = t === tab;
    const e = el('div', { className: 'tab' + (on ? ' on' : ''), title: pathOf(t) || '' },
      el('button', { className: 'name', role: 'tab', ariaSelected: String(on), onclick: () => activate(t) }, name),
      on && dirty ? el('span', { className: 'state' }, 'Not saved') : null,
      el('button', { className: 'shut', title: 'Close tab (Ctrl+W)', ariaLabel: `Close ${name}`, onclick: () => closeTab(t) }, icon('x')));
    e.tab = t;
    e.onauxclick = ev => { if (ev.button === 1) { ev.preventDefault(); closeTab(t); } };
    e.onpointerdown = ev => ev.button === 0 && !ev.target.closest('.shut') && dragTab(t, ev);
    return e;
  }));
}
function dragTab(t, down) {
  let moved = false;
  const move = ev => {
    if (!moved && Math.abs(ev.clientX - down.clientX) < 8) return;
    moved = true;
    const over = [...$('tabs').children].find(e => { const r = e.getBoundingClientRect(); return ev.clientX > r.left && ev.clientX < r.right; })?.tab;
    if (!over || over === t) return;
    const b = tabs.indexOf(over);
    tabs.splice(tabs.indexOf(t), 1); tabs.splice(b, 0, t); drawTabs();
  };
  const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); if (moved) { keepTabs(); activate(t); } };
  addEventListener('pointermove', move); addEventListener('pointerup', up);
}
/** Shows a tab. A tab whose file has gone is closed. */
async function activate(t) {
  if (t === tab) return true;
  if (!await leaveEdit()) return false;
  if (!pathOf(t)) {
    remember(); opening++; tab = t; doc = null;
    closeFind(); header(); keepTabs(); home(); drawLib(); return true;
  }
  if (await openDoc(pathOf(t), { tab: t, step: true, top: t.hist[t.at].top })) return true;
  tabs = tabs.filter(x => x !== t); keepTabs();
  return false;
}
async function newTab() {
  const blank = tabs.find(t => !pathOf(t));
  if (blank) return activate(blank);
  if (!await leaveEdit()) return;
  tabs.push({ hist: [], at: -1 });
  await activate(tabs.at(-1));
}
async function closeTab(t) {
  if (t === tab && !await leaveEdit()) return;
  const i = tabs.indexOf(t);
  if (i < 0) return;
  if (pathOf(t)) shut.push(pathOf(t));
  if (tabs.length === 1) tabs.push({ hist: [], at: -1 });
  if (t === tab) {
    for (const n of [tabs[i + 1], ...tabs.slice(0, i).reverse()].filter(Boolean)) if (await activate(n)) break;
    if (t === tab) { tabs.push({ hist: [], at: -1 }); await activate(tabs.at(-1)); }
  }
  tabs = tabs.filter(x => x !== t);
  keepTabs();
}
const nextTab = d => tabs.length > 1 && activate(tabs[(tabs.indexOf(tab) + d + tabs.length) % tabs.length]);

/* ---------- page tools ---------- */
/** The tools slide away while you read down the page, and come back when you scroll up or reach for them. */
let lastTop = 0;
const wake = () => { $('dock').classList.remove('away'); lastTop = $('desk').scrollTop; };
function rest() {
  const d = $('desk'), y = d.scrollTop, end = y + d.clientHeight > d.scrollHeight - 60;
  if (y < 60 || end || y < lastTop - 24 || editing) return wake();
  if (y > lastTop + 24) { lastTop = y; if (!$('dock').matches(':hover,:focus-within') && !popFrom) $('dock').classList.add('away'); }
}

/* ---------- drawing a document ---------- */
function clean(html) {
  return DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true, ALLOW_UNKNOWN_PROTOCOLS: false,
    FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select', 'option', 'audio', 'video', 'source', 'link', 'dialog'],
    FORBID_ATTR: ['style', 'srcset', 'popover', 'popovertarget', 'autofocus', 'tabindex', 'contenteditable'],
  });
}
const slug = t => t.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
let drawId = 0;
/** Turns Rust's HTML into the page. The document's own ids get a "d-" prefix so they can't clash with the app's. */
function show(html, text = doc.text) {
  const f = clean(html), id = ++drawId;
  for (const e of f.querySelectorAll('[id]')) e.id = 'd-' + e.id;
  const used = new Map();
  for (const h of f.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
    const s = slug(h.textContent), n = used.get(s) ?? 0;
    used.set(s, n + 1);
    h.id = 'd-' + (n ? `${s}-${n}` : s);
  }
  for (const img of f.querySelectorAll('img')) {
    const src = img.getAttribute('src') || '';
    if (!/^(https?|data):/i.test(src)) {
      let s = src.replace(/[?#].*$/, ''); try { s = decodeURIComponent(s); } catch {}
      img.src = `/img?base=${encodeURIComponent(doc.path)}&src=${encodeURIComponent(s)}`;
    }
    img.referrerPolicy = 'no-referrer';
    if (!img.closest('a')) img.classList.add('zoomable');
    img.onerror = () => { const g = el('span', {}, `Picture not found: ${img.alt || src}`); const x = el('img'); g.className = 'gone'; img.replaceWith(g); x.remove(); };
  }
  for (const t of f.querySelectorAll('table')) {
    const w = el('div', { className: 'tbl' });
    if (t.dataset.sourcepos) w.dataset.sourcepos = t.dataset.sourcepos;
    t.replaceWith(w); w.append(t);
  }
  const lines = text.split('\n');
  for (const b of f.querySelectorAll('input')) {
    const line = +b.closest('li')?.dataset.sourcepos?.split(':')[0];
    if (b.type !== 'checkbox') { b.remove(); continue; }
    b.disabled = !(line && TASK.test(lines[line - 1])) || doc.readonly;
    b.dataset.line = line;
  }
  for (const p of f.querySelectorAll('pre')) {
    const c = p.querySelector('code');
    if (!c || c.dataset.mathStyle) continue;
    if (c.classList.contains('language-mermaid')) {
      const d = el('div', { className: 'diagram' }, c.textContent);
      if (p.dataset.sourcepos) d.dataset.sourcepos = p.dataset.sourcepos;
      p.replaceWith(d);
    } else p.append(el('button', { className: 'copy' }, 'Copy'));
  }
  const fm = /^---\n([\s\S]*?)\n---(\n|$)/.exec(text);
  if (fm) {
    const dl = el('dl');
    for (const l of fm[1].split('\n')) { const m = /^([\w -]+):\s*(.*)$/.exec(l); if (m) dl.append(el('dt', {}, m[1]), el('dd', {}, m[2].replace(/^(["'])(.*)\1$/, '$2') || '–')); }
    if (dl.firstChild) f.prepend(el('details', { className: 'front' }, el('summary', {}, 'File details'), dl));
  }
  // Opening quote marks hang in the margin, so the words line up.
  for (const p of f.querySelectorAll('p,h1,h2,h3,h4')) {
    const t = p.firstChild;
    if (t?.nodeType === 3 && /^["“‘]/.test(t.data)) { const q = t.data[0]; t.data = t.data.slice(1); p.prepend(el('span', { className: 'hang' }, q)); }
  }
  $('doc').replaceChildren(f);
  fit();
  contents(text);
  requestAnimationFrame(spy);
  return enrich(id);
}
/** Shrinks wide tables and long equations to the page, so nothing needs sideways scrolling. */
function fit() {
  for (const e of $('doc').querySelectorAll('.tbl,.katex-display')) {
    e.style.fontSize = '';
    const k = e.clientWidth / e.scrollWidth;
    if (k < 0.999) e.style.fontSize = Math.max(0.6, k * 0.98) + 'em';
  }
}
const TASK = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+)\[([ xX])\]/;

/** Colours code, draws maths and diagrams. Each library loads only when a document needs it. */
async function enrich(id) {
  const root = $('doc'), stale = () => id !== drawId;
  const math = root.querySelectorAll('[data-math-style]'), dia = [...root.querySelectorAll('.diagram')];
  const code = [...root.querySelectorAll('pre>code[class*=language-]')].filter(c => !c.dataset.mathStyle && c.textContent.length < 6e4);
  if (math.length) {
    await script('/vendor/katex/katex.min.js');
    for (const m of math) {
      if (stale()) return;
      const out = el(m.tagName === 'CODE' && m.dataset.mathStyle === 'display' ? 'div' : 'span');
      katex.render(m.textContent, out, { displayMode: m.dataset.mathStyle === 'display', throwOnError: false });
      const pre = m.closest('pre');
      if (pre?.dataset.sourcepos) out.dataset.sourcepos = pre.dataset.sourcepos;
      (pre || m).replaceWith(out);
    }
    fit();
  }
  if (code.length) {
    await script('/vendor/highlight.min.js');
    let t = performance.now();
    for (const c of code) {
      if (stale()) return;
      const lang = /language-([\w+#-]+)/.exec(c.className)?.[1];
      if (hljs.getLanguage(lang)) c.innerHTML = hljs.highlight(c.textContent, { language: lang, ignoreIllegals: true }).value;
      if (performance.now() - t > 12) { await new Promise(r => setTimeout(r)); t = performance.now(); }
    }
  }
  if (dia.length) {
    await script('/vendor/mermaid.min.js');
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'neutral', fontFamily: 'Segoe UI' });
    for (const [i, d] of dia.entries()) {
      if (stale()) return;
      const srcText = d.textContent;
      try { d.innerHTML = (await mermaid.render(`mm-${id}-${i}`, srcText)).svg; }
      catch { document.getElementById(`dmm-${id}-${i}`)?.remove(); d.replaceChildren(el('pre', {}, el('code', {}, srcText)), el('small', {}, 'This diagram has a mistake in it, so it’s shown as text.')); }
    }
  }
}

/* ---------- contents panel ---------- */
let heads = [];
function contents(text) {
  heads = [...$('doc').querySelectorAll('h1,h2,h3,h4')].filter(h => h.textContent.trim());
  const min = Math.min(...heads.map(h => +h.tagName[1]));
  $('toclist').replaceChildren(...heads.map(h => {
    const b = el('button', { onclick() { h.scrollIntoView(); } }, h.textContent);
    b.style.setProperty('--d', h.tagName[1] - min);
    return b;
  }));
  $('toc').hidden = heads.length < 2;
  const n = (text.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}'’-]*/gu) || []).length;
  $('stats').title = doc.path;
  $('stats').textContent = `${n.toLocaleString()} ${n === 1 ? 'word' : 'words'} · ${Math.max(1, Math.round(n / 220))} min read`;
}
function spy() {
  if ($('toc').hidden || !heads.length) return;
  const d = $('desk'), y = d.getBoundingClientRect().top + 90;
  let i = Math.max(0, heads.findLastIndex(h => h.getBoundingClientRect().top <= y));
  if (d.scrollTop > 0 && d.scrollTop + d.clientHeight >= d.scrollHeight - 4) i = heads.length - 1;
  [...$('toclist').children].forEach((b, j) => {
    b.classList.toggle('past', j < i);
    if (b.classList.toggle('on', j === i) && !b.matches(':hover')) b.scrollIntoView({ block: 'nearest' });
  });
}
let spying;
$('desk').onscroll = () => { spying ??= requestAnimationFrame(() => { spying = null; spy(); }); keepPos(); hidePen(); closePops(); rest(); };
$('view').onmousemove = e => { if (e.clientY > innerHeight - 110) wake(); };
$('dock').onfocusin = wake;
function jump(hash) {
  let h = hash; try { h = decodeURIComponent(hash); } catch {}
  const t = document.getElementById('d-' + h) || document.getElementById('d-' + h.toLowerCase()) || $('doc').querySelector(`[name="${CSS.escape(h)}"]`);
  if (t) t.scrollIntoView(); else toast('That part of the document doesn’t exist.');
}

/* ---------- find ---------- */
let found = [], cur = -1;
function showFind(q) {
  if (!doc) return;
  $('findbar').hidden = false;
  if (q != null) $('find').value = q;
  $('find').focus(); $('find').select();
  runFind();
}
function closeFind() {
  $('findbar').hidden = true; found = [];
  CSS.highlights.delete('find'); CSS.highlights.delete('findnow');
}
function runFind() {
  const q = $('find').value.toLowerCase();
  found = []; cur = -1;
  if (q) {
    const w = document.createTreeWalker($('doc'), NodeFilter.SHOW_TEXT, n => n.parentElement.closest('.copy,.katex-mathml,style,#pen,.inline') ? 2 : 1);
    const nodes = [], starts = []; let all = '';
    while (w.nextNode()) { nodes.push(w.currentNode); starts.push(all.length); const t = w.currentNode.data, l = t.toLowerCase(); all += l.length === t.length ? l : t; }
    const place = p => { let a = 0, b = starts.length - 1; while (a < b) { const m = (a + b + 1) >> 1; starts[m] <= p ? a = m : b = m - 1; } return [nodes[a], p - starts[a]]; };
    for (let i = all.indexOf(q); i >= 0 && found.length < 5000; i = all.indexOf(q, i + q.length)) {
      const r = new Range(), e = place(i + q.length - 1);
      r.setStart(...place(i)); r.setEnd(e[0], e[1] + 1);
      found.push(r);
    }
    const top = $('desk').getBoundingClientRect().top;
    cur = Math.max(0, found.findIndex(r => r.getBoundingClientRect().top >= top));
  }
  CSS.highlights.set('find', new Highlight(...found));
  goFind(0);
}
function goFind(n) {
  if (!found.length) { $('findn').textContent = $('find').value ? 'No matches' : ''; CSS.highlights.delete('findnow'); return; }
  cur = (cur + n + found.length) % found.length;
  const r = found[cur], hl = new Highlight(r); hl.priority = 1;
  CSS.highlights.set('findnow', hl);
  $('findn').textContent = `${cur + 1} of ${found.length}`;
  for (let d = r.startContainer.parentElement.closest('details'); d; d = d.parentElement.closest('details')) d.open = true;
  const b = r.getBoundingClientRect(), k = $('desk').getBoundingClientRect();
  if (b.top < k.top + 70 || b.bottom > k.bottom - 40) $('desk').scrollTop += b.top - k.top - k.height / 3;
}

/* ---------- saving ---------- */
/** Writes new text. Returns false if the user backed out. */
async function write(text, force) {
  try {
    const d = await api('save', { path: doc.path, text, stamp: doc.stamp, force });
    doc = d;
    return true;
  } catch (e) {
    if (e.code !== 'conflict') { toast(e.message); return false; }
    const a = await ask('This file changed somewhere else', 'Another program saved a different version while you were editing. Which one do you want to keep?',
      [['Decide later', null], ['Use the other version', 'theirs'], ['Keep mine', 'mine', true]]);
    if (a === 'mine') return write(text, true);
    if (a === 'theirs') { dirty = false; const top = $('desk').scrollTop; doc = await api('open', { path: doc.path }); if (editing) $('src').value = doc.text; show(doc.html); $('desk').scrollTop = top; header(); }
    return false;
  }
}
/** Small edits save at once and can be undone. */
async function quick(text, msg) {
  const path = doc.path, before = doc.text, top = $('desk').scrollTop;
  const ok = await write(text);
  if (doc.path !== path) return ok;
  show(doc.html); $('desk').scrollTop = top; spy();
  if (ok) toast(msg, 'Undo', async () => {
    if (doc?.path !== path || editing) return toast('Go back to that file’s page to undo.');
    if (await write(before)) { const t = $('desk').scrollTop; show(doc.html); $('desk').scrollTop = t; }
  });
  return ok;
}

/* ---------- editing one part ---------- */
const pen = el('button', { id: 'pen', title: 'Edit this part', onclick: () => editPart(penAt) }, icon('edit'));
let penAt = null;
function hidePen() { pen.remove(); penAt = null; }
const part = t => { let e = t instanceof Element ? t : t?.parentElement; while (e && e.parentElement !== $('doc')) e = e.parentElement; return e?.dataset.sourcepos ? e : null; };
$('sheet').onmousemove = e => {
  if (editing || inline || !doc || doc.readonly || e.target.closest('#pen') || e.buttons) return;
  let p = part(e.target);
  if (!p) { // over the margin: use the block level with the pointer
    p = part(document.elementFromPoint($('doc').getBoundingClientRect().left + 4, e.clientY));
  }
  if (p === penAt) return;
  hidePen();
  if (p) { penAt = p; pen.style.top = p.getBoundingClientRect().top - $('sheet').getBoundingClientRect().top - 1 + 'px'; $('sheet').append(pen); }
};
$('sheet').onmouseleave = hidePen;
function editPart(p) {
  if (!p || inline) return;
  const [a, b] = p.dataset.sourcepos.split('-').map(x => parseInt(x));
  const lines = doc.text.split('\n'); let end = b;
  while (end > a && !lines[end - 1].trim()) end--;
  const ta = el('textarea', { value: lines.slice(a - 1, end).join('\n'), spellcheck: true, ariaLabel: 'Edit this part' });
  const orig = ta.value;
  const finish = async keep => {
    if (keep && ta.value !== orig) {
      const mid = ta.value.trim() ? ta.value.replace(/\s+$/, '').split('\n') : [];
      inline = null;
      if (!await quick([...lines.slice(0, a - 1), ...mid, ...lines.slice(end)].join('\n'), mid.length ? 'Saved' : 'Part removed')) return;
    } else { inline = null; box.replaceWith(p); }
    $('desk').focus({ preventScroll: true });
  };
  const box = el('div', { className: 'inline' }, tools(ta), ta, el('div', { className: 'end' }, el('span', {}, 'Ctrl+Enter saves, Esc cancels'), el('span', { className: 'grow' }),
    el('button', { className: 'text', onclick: () => finish(false) }, 'Cancel'), el('button', { className: 'text primary', onclick: () => finish(true) }, 'Save')));
  const fit = () => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 2 + 'px'; };
  ta.oninput = fit;
  ta.onkeydown = e => {
    if (e.key === 'Escape') { e.stopPropagation(); finish(false); }
    else if (e.ctrlKey && (e.key === 'Enter' || e.key === 's')) { e.preventDefault(); e.stopPropagation(); finish(true); }
    else keysIn(e, ta);
  };
  hidePen(); closeFind();
  inline = { finish, changed: () => ta.value !== orig };
  p.replaceWith(box); fit(); ta.focus({ preventScroll: true }); box.scrollIntoView({ block: 'nearest' });
}

/* ---------- editing the whole file ---------- */
// execCommand keeps the text box's own Ctrl+Z history working.
const put = (ta, a, b, s) => { ta.focus(); ta.setSelectionRange(a, b); document.execCommand(s ? 'insertText' : 'delete', false, s); };
function wrap(ta, m, sample) {
  const { selectionStart: a, selectionEnd: b, value: v } = ta, s = v.slice(a, b);
  if (s && v.slice(a - m.length, a) === m && v.slice(b, b + m.length) === m) { put(ta, a - m.length, b + m.length, s); ta.setSelectionRange(a - m.length, b - m.length); return; }
  put(ta, a, b, m + (s || sample) + m);
  ta.setSelectionRange(a + m.length, a + m.length + (s || sample).length);
}
function prefix(ta, f, strip) {
  const v = ta.value, a = v.lastIndexOf('\n', ta.selectionStart - 1) + 1;
  let b = v.indexOf('\n', ta.selectionEnd); if (b < 0) b = v.length;
  const ls = v.slice(a, b).split('\n'), on = ls.every((l, i) => l.startsWith(f(i)));
  const out = ls.map((l, i) => on ? l.slice(f(i).length) : f(i) + l.replace(strip, '')).join('\n');
  put(ta, a, b, out); ta.setSelectionRange(ls.length > 1 ? a : a + out.length, a + out.length);
}
const LIST = /^(?:[-*+] (?:\[[ xX]\] )?|\d+[.)] )/;
function addLink(ta) {
  const { selectionStart: a, selectionEnd: b, value: v } = ta, s = v.slice(a, b) || 'link text';
  put(ta, a, b, `[${s}](https://)`);
  ta.setSelectionRange(a + s.length + 3, a + s.length + 11);
}
function tools(ta) {
  const b = (label, title, act) => el('button', { type: 'button', title, onmousedown: e => e.preventDefault(), onclick: act }, label);
  return el('div', { className: 'fmt' },
    b('H1', 'Large heading', () => prefix(ta, () => '# ', /^#{1,6} /)), b('H2', 'Heading', () => prefix(ta, () => '## ', /^#{1,6} /)), b('H3', 'Small heading', () => prefix(ta, () => '### ', /^#{1,6} /)),
    b(el('b', {}, 'B'), 'Bold (Ctrl+B)', () => wrap(ta, '**', 'bold')), b(el('i', {}, 'I'), 'Italic (Ctrl+I)', () => wrap(ta, '*', 'italic')),
    b(icon('link'), 'Link (Ctrl+K)', () => addLink(ta)), b(icon('list'), 'Bullet list', () => prefix(ta, () => '- ', LIST)),
    b('1.', 'Numbered list', () => prefix(ta, i => `${i + 1}. `, LIST)), b(icon('task'), 'Checklist', () => prefix(ta, () => '- [ ] ', LIST)),
    b('❝', 'Quote', () => prefix(ta, () => '> ', /^> /)), b('</>', 'Code', () => ta.value.slice(ta.selectionStart, ta.selectionEnd).includes('\n') ? wrap(ta, '\n```\n', 'code') : wrap(ta, '`', 'code')));
}
function keysIn(e, ta) {
  const k = e.key.toLowerCase();
  if (e.ctrlKey && !e.shiftKey && !e.altKey && 'bik'.includes(k)) {
    e.preventDefault(); e.stopPropagation();
    k === 'b' ? wrap(ta, '**', 'bold') : k === 'i' ? wrap(ta, '*', 'italic') : addLink(ta);
  } else if (e.key === 'Enter' && !e.ctrlKey && !e.shiftKey && ta.selectionStart === ta.selectionEnd && !e.isComposing) {
    // Continue the list; Enter on an empty item ends it.
    const p = ta.selectionStart, a = ta.value.lastIndexOf('\n', p - 1) + 1, line = ta.value.slice(a, p);
    const m = /^(\s*)([-*+]|(\d+)([.)]))( \[[ xX]\])? /.exec(line);
    if (!m) return;
    e.preventDefault();
    if (line.length === m[0].length) put(ta, a, p, '');
    else put(ta, p, p, `\n${m[1]}${m[3] ? +m[3] + 1 + m[4] : m[2]}${m[5] ? ' [ ]' : ''} `);
  }
}
const blocks = () => [...$('doc').children].filter(e => e.dataset.sourcepos);
function lineAtTop() {
  const y = $('desk').getBoundingClientRect().top + 60;
  const b = blocks().find(e => e.getBoundingClientRect().bottom > y);
  return b ? parseInt(b.dataset.sourcepos) : 1;
}
function startEdit() {
  if (!doc || editing) return;
  if (doc.readonly) return toast('This file is marked read-only in Windows, so it can’t be edited.');
  if (inline) return toast('Finish the part you’re editing first.');
  const line = lineAtTop(), ta = $('src');
  hidePen(); closeFind(); closePops(); $('toast').hidden = true;
  editing = true; dirty = false;
  document.body.classList.add('editing');
  $('editor').hidden = false; $('fmt').replaceChildren(tools(ta));
  ta.value = doc.text;
  const pos = doc.text.split('\n').slice(0, line - 1).join('\n').length + (line > 1);
  ta.focus({ preventScroll: true }); ta.setSelectionRange(pos, pos);
  ta.scrollTop = line > 1 ? (line - 1) / doc.text.split('\n').length * (ta.scrollHeight - innerHeight * .4) : 0;
  header(); requestAnimationFrame(follow);
}
async function saveEdit() {
  if (!editing || !dirty) return true;
  const text = $('src').value;
  if (!await write(text)) return false;
  dirty = $('src').value !== text;
  header(); return true;
}
/** Leaves edit mode, checking about unsaved text. Resolves false if the user wants to stay. */
async function leaveEdit() {
  if (inline) {
    if (inline.changed()) {
      const a = await ask('Save your change?', 'You’re still editing part of this page.', [['Keep editing', null], ['Discard', 'no'], ['Save', 'yes', true]]);
      if (!a) return false;
      await inline.finish(a === 'yes');
    } else await inline.finish(false);
  }
  if (!editing) return true;
  if (dirty) {
    const a = await ask('Save your changes?', `You’ve edited “${stem(doc.path)}” but haven’t saved it.`, [['Keep editing', null], ['Discard', 'no'], ['Save', 'yes', true]]);
    if (!a || (a === 'yes' && !await saveEdit())) return false;
  }
  const line = lineAtTop();
  editing = dirty = false;
  document.body.classList.remove('editing'); $('editor').hidden = true;
  show(doc.html); header();
  blocks().findLast(e => parseInt(e.dataset.sourcepos) <= line && line > 1)?.scrollIntoView();
  spy(); $('desk').focus({ preventScroll: true });
  return true;
}
let previewId = 0;
const preview = debounce(async () => {
  if (!editing) return;
  const text = $('src').value, id = ++previewId, html = await api('render', { text });
  if (!editing || id !== previewId) return;
  const top = $('desk').scrollTop; show(html, text); $('desk').scrollTop = top; follow();
}, 120);
/** Keeps the preview level with the text being edited. */
function follow() {
  const ta = $('src'), n = ta.value.split('\n').length;
  const f = ta.scrollTop / Math.max(1, ta.scrollHeight - innerHeight * .4), line = f * n + 1;
  if (ta.scrollTop < 4) { $('desk').scrollTop = 0; return; }
  const b = blocks().findLast(e => parseInt(e.dataset.sourcepos) <= line);
  if (!b) return;
  const [a, z] = b.dataset.sourcepos.split('-').map(x => parseInt(x));
  const r = b.getBoundingClientRect();
  $('desk').scrollTop += r.top - $('desk').getBoundingClientRect().top - 20 + r.height * Math.min(1, (line - a) / (z - a + 1));
}
$('src').oninput = () => { const d = $('src').value !== doc.text; if (d !== dirty) { dirty = d; header(); } preview(); };
$('src').onscroll = () => follow();
$('src').onkeydown = e => keysIn(e, $('src'));

/* ---------- PDF ---------- */
const savePdf = attempt(async () => {
  if (!doc || !await leaveEdit()) return;
  closePops();
  const p = await api('pdf', { path: doc.path, letter: ui.letter });
  if (p) toast(`Saved ${base(p)}`, 'Open', () => api('show_pdf', { path: p }));
});

/* ---------- clicks ---------- */
$('doc').onclick = $('doc').onauxclick = async e => {
  if (e.button === 2 || (e.button === 1 && !e.target.closest('a'))) return;
  const a = e.target.closest('a'), c = e.target.closest('.copy');
  if (c) { await navigator.clipboard.writeText(c.parentElement.querySelector('code').textContent.replace(/\n$/, '')); c.textContent = 'Copied'; setTimeout(() => c.textContent = 'Copy', 1400); return; }
  if (e.target.matches('input[type=checkbox]') && !editing) {
    e.preventDefault();
    if (inline) return toast('Finish the part you’re editing first.');
    const ls = doc.text.split('\n'), i = e.target.dataset.line - 1;
    ls[i] = ls[i].replace(TASK, (_, p, x) => `${p}[${x === ' ' ? 'x' : ' '}]`);
    return quick(ls.join('\n'), ls[i].match(TASK)[2] === 'x' ? 'Ticked' : 'Unticked');
  }
  if (e.target.matches('input')) return e.preventDefault();
  if (a) {
    e.preventDefault();
    const h = a.getAttribute('href') || a.getAttribute('xlink:href') || '';
    if (/^(https?:|mailto:)/i.test(h)) return api('link', { url: h });
    if (h.startsWith('#')) return h.length > 1 && jump(h.slice(1));
    if (!h) return;
    let [p, hash] = h.split('#'); p = p.replace(/\?.*$/, ''); try { p = decodeURIComponent(p); } catch {}
    if (!/\.(md|markdown|mdown|mkd|mdx|txt)$/i.test(p)) return toast('That link goes to a file Folio can’t show.');
    return openDoc(doc.path, { link: p.replaceAll('/', '\\'), hash, background: e.ctrlKey || e.button === 1 });
  }
  if (e.target.matches('img.zoomable')) { $('zoom').firstChild.src = e.target.src; $('zoom').firstChild.alt = e.target.alt; $('zoom').showModal(); }
};
$('zoom').onclick = () => $('zoom').close();
document.addEventListener('contextmenu', e => {
  if (e.target.matches('textarea,input')) return; // keep Windows' own cut/copy/paste menu
  e.preventDefault();
  const row = e.target.closest('.row[data-p]'), sel = String(getSelection());
  if (row) {
    const p = row.dataset.p, pinned = ui.pins.includes(p);
    return menu([['Open', () => openDoc(p)], ['Open in a background tab', () => openDoc(p, { background: true })], [pinned ? 'Unpin' : 'Pin', () => pin(p)], ['Show in File Explorer', attempt(() => api('reveal', { path: p }))], ['Copy file path', () => navigator.clipboard.writeText(p)]], null, e.clientX, e.clientY);
  }
  if (!e.target.closest('#sheet') || editing) return;
  const p = part(e.target);
  menu([sel && ['Copy', () => navigator.clipboard.writeText(sel), 'Ctrl+C'], p && !doc.readonly && !inline && ['Edit this part', () => editPart(p)],
    ['Edit whole file', startEdit, 'Ctrl+E'], '-', ['Find on this page', () => showFind(sel && !sel.includes('\n') ? sel : null), 'Ctrl+F'], ['Save as PDF', savePdf, 'Ctrl+Shift+S']], null, e.clientX, e.clientY);
});
document.addEventListener('mousedown', e => {
  if (!e.target.closest('.pop') && !popFrom?.contains(e.target)) closePops();
  if (e.button === 3 || e.button === 4) { e.preventDefault(); step(e.button === 3 ? -1 : 1); }
});
function pin(p) {
  ui.pins = ui.pins.includes(p) ? ui.pins.filter(x => x !== p) : [...ui.pins, p];
  save('pins'); header(); drawLib();
}
const toggle = k => { ui[k] = !document.body.classList.contains(k); applyLook(); save(k); if (k === 'toc') spy(); };
const on = (id, f) => $(id).onclick = f;
on('b-open', pickFile); on('b-new', newFile); on('b-scan', rescan); on('b-settings', settings);
on('b-plus', newTab); on('b-night', toggleNight);
on('b-alltabs', () => menu(tabs.map(t => [tabName(t), () => activate(t)]), $('b-alltabs')));
const win = d => api('window', { do: d });
on('w-min', () => win('min')); on('w-max', () => win('max')); on('w-x', () => Folio.closing());
$('top').onmousedown = e => {
  if (e.button || e.target.closest('button,.tab')) return;
  const go = m => { if (Math.hypot(m.clientX - e.clientX, m.clientY - e.clientY) > 3) { stop(); win('move'); } };
  const stop = () => { removeEventListener('mousemove', go); removeEventListener('mouseup', stop); };
  addEventListener('mousemove', go); addEventListener('mouseup', stop);
};
$('top').ondblclick = e => { if (!e.target.closest('button,.tab')) win('max'); };
$('edges').onmousedown = e => { if (e.target.dataset.d && !e.button) win(e.target.dataset.d); };
addEventListener('resize', debounce(() => { fit(); spy(); drawTabs(); }, 60));
on('b-side', () => toggle('side')); on('b-toc', () => toggle('toc'));
on('b-back', () => step(-1)); on('b-fwd', () => step(1));
on('b-find', () => showFind()); on('b-look', showLook); on('b-pin', () => pin(doc.path)); on('b-pdf', savePdf); on('b-edit', startEdit);
on('b-save', attempt(saveEdit)); on('b-done', leaveEdit);
on('b-more', () => menu([['Print…', () => api('print')], ['Copy all text', async () => { await navigator.clipboard.writeText(doc.text); toast('Copied'); }],
  ['Show in File Explorer', attempt(() => api('reveal', { path: doc.path }))], ['Copy file path', async () => { await navigator.clipboard.writeText(doc.path); toast('Copied'); }]], $('b-more')));
on('f-prev', () => goFind(-1)); on('f-next', () => goFind(1)); on('f-x', closeFind);
$('find').oninput = runFind;
$('find').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); goFind(e.shiftKey ? -1 : 1); } };
$('q').oninput = search;

document.addEventListener('keydown', e => {
  const k = e.key.toLowerCase(), c = e.ctrlKey && !e.altKey;
  if ($('dlg').open || $('zoom').open) return;
  const go = f => { e.preventDefault(); f(); };
  if (c && (k === 'p' || k === 'k')) return go(() => { if (!document.body.classList.contains('side')) toggle('side'); $('q').focus(); $('q').select(); });
  if (c && k === 't') return go(async () => { if (!e.shiftKey) return newTab(); const p = shut.pop(); if (p) openDoc(p); });
  if (c && k === 'w') return go(() => closeTab(tab));
  if (c && k === 'tab') return go(() => nextTab(e.shiftKey ? -1 : 1));
  if (c && /^[1-9]$/.test(k)) return go(() => { const t = k === '9' ? tabs.at(-1) : tabs[k - 1]; if (t) activate(t); });
  if (c && e.shiftKey && k === 'l') return go(toggleNight);
  if (c && k === 'o') return go(pickFile);
  if (c && k === 'n') return go(newFile);
  if (c && k === 'b') return go(() => toggle(e.shiftKey ? 'toc' : 'side'));
  if (c && (k === '=' || k === '+')) return go(() => setSize(ui.size + 1));
  if (c && k === '-') return go(() => setSize(ui.size - 1));
  if (c && k === '0') return go(() => setSize(17));
  if (c && k === 's') return go(e.shiftKey ? savePdf : attempt(saveEdit));
  if (c && k === 'e') return go(editing ? leaveEdit : startEdit);
  if (c && k === 'f' && !editing) return go(() => showFind(String(getSelection()).trim().split('\n')[0] || null));
  if (e.altKey && k === 'arrowleft') return go(() => step(-1));
  if (e.altKey && k === 'arrowright') return go(() => step(1));
  if (k === 'f5') return go(rescan);
  if (k === 'escape') {
    if (!$('menu').hidden || !$('look').hidden) return closePops();
    if (document.activeElement === $('q')) { $('q').value = ''; drawLib(); return $('desk').focus(); }
    if (!$('findbar').hidden) return closeFind();
    if (editing) return leaveEdit();
  }
  if ((k === 'arrowdown' || k === 'arrowup') && $('side').contains(e.target)) return go(() => {
    const rows = [...$('lib').querySelectorAll('.row')].filter(r => r.offsetParent), i = rows.indexOf(e.target) + (k === 'arrowdown' ? 1 : -1);
    i < 0 ? $('q').focus() : rows[i]?.focus();
  });
  if (k === 'enter' && e.target === $('q')) return go(() => $('lib').querySelector('.row[data-p]')?.click());
  if (!e.ctrlKey && !e.altKey && ['pagedown', 'pageup', 'home', 'end', 'arrowdown', 'arrowup', ' '].includes(k) && e.target === document.body) $('desk').focus({ preventScroll: true });
});
document.addEventListener('wheel', e => { if (e.ctrlKey) { e.preventDefault(); setSize(ui.size + (e.deltaY < 0 ? 1 : -1)); } }, { passive: false });

/* ---------- called from Rust ---------- */
window.Folio = {
  async open(ps) { for (const p of [ps].flat()) await openDoc(p); },
  maximized(m) { document.body.classList.toggle('max', m); $('w-max').firstChild.firstChild.setAttribute('href', m ? '#i-unmax' : '#i-max'); $('w-max').title = m ? 'Restore' : 'Maximise'; },
  toast,
  dragging: v => $('drop').hidden = !v,
  async closing() {
    if ($('dlg').open && (editing || inline)) return;
    if (await leaveEdit()) api('quit');
  },
};

/* ---------- another program changed the open file ---------- */
setInterval(async () => {
  if (!doc || editing || inline || document.hidden) return;
  const d = doc;
  try {
    if (await api('stamp', { path: d.path }) === d.stamp || doc !== d) return;
    const n = await api('open', { path: d.path });
    if (doc !== d || editing || inline) return;
    const top = $('desk').scrollTop; doc = n; closeFind(); show(n.html); $('desk').scrollTop = top; spy();
  } catch {}
}, 1500);

(async () => {
  S = await api('boot');
  Object.assign(ui, S.ui);
  tabs = ui.tabs.map(path => ({ hist: [{ path, top: ui.pos[path] }], at: 0 }));
  const last = tabs[ui.tab];
  tabs.push(tab = { hist: [], at: -1 });
  applyLook(); header();
  if (S.first) await openDoc(S.first); else if (last) await activate(last);
  if (doc) { tabs = tabs.filter(pathOf); keepTabs(); }
  else home();
  drawLib();
  api('ready');
  if (!S.mode && !S.first) await accessDialog(true);
  else { await refreshIndex(); if (S.mode && S.mode !== 'none') rescan(); }
})();
