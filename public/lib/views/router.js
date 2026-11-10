// View router: one page, three views.
//   tracks   — the Beats studio (<petri-note>), unchanged
//   dj       — the desktop DJ mix view (two decks + mixer), engine = djrust as WASM
//   handheld — the Android handheld DJ view, same engine
//
// The DJ views come from a PRIVATE bundle (djweb-vevr-se) installed at /dj/ (gitignored here:
// see scripts/install-dj-bundle.sh). When /dj/dj-app.js is absent this router does nothing, so
// the public site is byte-for-byte the old studio. Selection order: ?view= > saved choice >
// responsive default (phone-sized coarse-pointer screen -> handheld, unless a ?cid= share link
// is being opened; otherwise tracks).
export const VIEWS = ['tracks', 'dj', 'handheld'];
const LABEL = { tracks: 'Tracks', dj: 'DJ', handheld: 'Handheld' };
const BUNDLE = '/dj/dj-app.js';

export function responsiveDefault(win = window) {
  const params = new URLSearchParams(win.location.search);
  if (params.has('cid')) return 'tracks';
  const phone = win.matchMedia('(max-width: 720px) and (pointer: coarse)').matches;
  return phone ? 'handheld' : 'tracks';
}

export function pickView(win = window) {
  const q = new URLSearchParams(win.location.search).get('view');
  if (VIEWS.includes(q)) return q;
  try {
    const saved = win.localStorage.getItem('pn-view');
    if (VIEWS.includes(saved)) return saved;
  } catch {}
  return responsiveDefault(win);
}

async function bundlePresent() {
  try {
    const r = await fetch(BUNDLE, { method: 'HEAD' });
    const ct = r.headers.get('content-type') || '';
    return r.ok && /javascript/.test(ct);   // an SPA fallback would answer text/html
  } catch { return false; }
}

export async function initViewRouter({ app = document.getElementById('app') } = {}) {
  if (!(await bundlePresent())) return null;
  const root = document.createElement('div');
  root.id = 'dj-root';
  root.hidden = true;
  document.body.append(root);
  const bar = document.createElement('div');
  bar.className = 'beats-viewbar';
  const buttons = {};
  let current = null, mounted = null;

  async function show(view, { save = true } = {}) {
    if (view === current) return;
    if (mounted) { mounted.unmount(); mounted = null; }
    current = view;
    const isDj = view !== 'tracks';
    app.style.display = isDj ? 'none' : '';
    const fab = document.getElementById('pn-fab');
    if (fab) fab.style.display = isDj ? 'none' : '';
    root.hidden = !isDj;
    document.body.classList.toggle('beats-dj-view', isDj);
    for (const [v, b] of Object.entries(buttons)) b.setAttribute('aria-pressed', v === view);
    const url = new URL(location.href);
    url.searchParams.set('view', view);
    history.replaceState(null, '', url);
    if (save) { try { localStorage.setItem('pn-view', view); } catch {} }
    if (isDj) {
      const mod = await import(BUNDLE);
      if (current === view) mounted = await mod.mount({ root, view });
    }
  }

  const css = document.createElement('link');
  css.rel = 'stylesheet'; css.href = '/dj/dj.css';
  document.head.append(css);
  const st = document.createElement('style');
  // studio overlays (welcome card, help) belong to the tracks view only
  st.textContent = 'body.beats-dj-view .pn-help-overlay{display:none!important}body.beats-dj-view .dj-root{padding-top:44px}';
  document.head.append(st);
  for (const v of VIEWS) {
    const b = document.createElement('button');
    b.textContent = LABEL[v]; b.type = 'button';
    b.addEventListener('click', () => show(v));
    buttons[v] = b; bar.append(b);
  }
  document.body.append(bar);
  await show(pickView(), { save: false });
  return { show, get view() { return current; } };
}
