// Playlists on the page: save the current track to one, play one through (next / prev, on to the next track when a
// song ends), and share one as a read-only link. The data and the sync are playlists-store.js; this is the glue to
// the app and the drawer panel (opened by the "lists" button, drawn by Panels like the other panels).
//
// Signed out, playlists are kept in this browser only. Signed in, they sync with the account (btwserve's
// /api/playlists) on sign-in, when the tab comes back, and shortly after each change. A server that has no
// /api/playlists (404) or cannot be reached leaves them local and says so.
//
// A share link is https://<site>/#playlist=<token>: the token is in the fragment, so opening the link does not send
// it in the page request; the page reads it and asks GET /api/playlists/p/<token> for the CIDs and titles.

import { h, shortCid, debounce } from './util.js';
import { describeError } from './errors.js';
import * as S from './playlists-store.js';

export const SHARE_HASH_RE = /^#playlist=([A-Za-z0-9_-]{22})$/;

export class PlaylistController {
  constructor(app, { storage } = {}) {
    this.app = app;
    this.store = S.makeLocalStore({ storage });
    this.st = this.store.load();
    this.queue = null; // {name, items, index, lid?}
    this.shared = null; // {token, name, items} a link that was opened
    this.state = 'local'; // local | syncing | synced | unavailable | offline | error
    this.stateNote = '';
    this.syncing = null;
    this.open = null; // the lid whose items the panel shows
    this.syncSoon = debounce(() => this.sync(), 800);
    app.on((type) => { if (type === 'user') this.sync(); });
    try {
      globalThis.addEventListener('focus', () => { if (Date.now() - (this.lastSync || 0) > 30000) this.sync(); });
    } catch { /* not a browser */ }
  }

  owner() {
    return this.app.user ? this.app.user.id : null;
  }

  lists() {
    return S.visibleLists(this.st, this.owner());
  }

  changed({ sync = true } = {}) {
    this.store.save(this.st);
    this.app.emit('playlists');
    if (sync && this.owner()) this.syncSoon();
  }

  async sync() {
    const uid = this.owner();
    if (!uid) { this.state = 'local'; this.app.emit('playlists'); return; }
    if (this.state === 'unavailable') return; // this server has no /api/playlists: asked once per page load
    if (this.syncing) return this.syncing;
    this.state = 'syncing';
    this.app.emit('playlists');
    this.syncing = (async () => {
      try {
        const r = await S.syncAll(this.st, this.app.api, uid);
        this.lastSync = Date.now();
        if (r.offline) {
          this.state = r.status === 404 ? 'unavailable' : r.status === 401 ? 'error' : 'offline';
          this.stateNote = r.status === 404 ? '' : describeError(r.error).title;
        } else if (!r.ok) {
          this.state = 'error';
          this.stateNote = describeError(r.errors[0]).title;
        } else {
          this.state = 'synced';
          this.stateNote = r.conflicts ? `merged changes from another device (${r.conflicts})` : '';
        }
      } catch (e) {
        this.state = 'error';
        this.stateNote = describeError(e).title;
      } finally {
        this.syncing = null;
        this.changed({ sync: false });
      }
    })();
    return this.syncing;
  }

  // ---- the current track -----------------------------------------------------------------------------------------

  /** {cid, title} of what is in the editor, or a reason it cannot go in a playlist. */
  current() {
    const app = this.app;
    const rep = app.report;
    if (!rep || !rep.ok || !rep.cid) return { why: 'The program in the editor does not check, so it has no CID yet.' };
    if (app.isPrivate(app.editor.text, rep)) return { why: 'This program is private (restricted sounds, assets or #! visibility: private): it stays in this page, so it cannot be opened from a playlist on another device.' };
    return { cid: rep.cid, title: app.progName || '', report: rep };
  }

  async addCurrent(lid) {
    const c = this.current();
    if (!c.cid) { this.app.toast(c.why, 'warn'); return false; }
    const l = this.st.lists.find((x) => x.lid === lid);
    if (!l) return false;
    if (l.items.length >= 500) { this.app.toast('A playlist holds at most 500 tracks.', 'warn'); return false; }
    try {
      await this.app.ensureStored(c.report); // a playlist names the program by CID; the server must have it to open it elsewhere
    } catch (e) {
      this.app.toast(`Added here, but the server did not take the program (${describeError(e).title}): another device may not open it.`, 'warn');
    }
    S.addItem(l, { cid: c.cid, title: c.title });
    this.changed();
    this.app.toast(`Added to ${l.name}.`, 'ok');
    return true;
  }

  // ---- playing a list through -------------------------------------------------------------------------------------

  play(name, items, index = 0, lid = null) {
    if (!items.length) return;
    this.queue = { name, items: items.map((x) => ({ cid: x.cid, title: x.title || '' })), index: 0, lid };
    return this.playIndex(index);
  }

  async playIndex(i) {
    const q = this.queue;
    if (!q || i < 0 || i >= q.items.length) return;
    q.index = i;
    this.app.emit('playlists');
    this.app.ensureAudio();
    try {
      await this.app.loadByCid(q.items[i].cid, { play: true });
      if (q.items[i].title) { this.app.name = q.items[i].title; this.app.updateName(); }
    } catch (e) {
      if (e && e.message !== 'cid mismatch') this.app.showError(e);
    }
  }

  next() { if (this.queue) return this.playIndex(this.queue.index + 1); }
  prev() { if (this.queue) return this.playIndex(this.queue.index - 1); }
  stopQueue() { this.queue = null; this.app.emit('playlists'); }

  /** A song ended: true when the list goes on to its next track (the app then does not stop by itself). */
  onSongEnded() {
    const q = this.queue;
    if (!q) return false;
    if (q.index + 1 >= q.items.length) {
      this.app.toast(`End of ${q.name}.`, 'info');
      this.queue = null;
      this.app.emit('playlists');
      return false;
    }
    this.app.stop();
    this.next();
    return true;
  }

  // ---- shared links -----------------------------------------------------------------------------------------------

  async openShared(token) {
    try {
      const r = await this.app.api.sharedPlaylist(token);
      this.shared = { token, name: r.name, items: (r.items || []).filter((x) => x && S.isCid(x.cid)) };
      if (!this.app.panels || this.app.panels.current !== 'lists') await this.app.panel('lists'); // open (not toggle) the panel
      this.app.emit('playlists');
    } catch (e) {
      this.app.banner({ kind: 'error', text: `That playlist link did not open: ${describeError(e).title}` });
    }
  }

  saveShared() {
    const s = this.shared;
    if (!s) return;
    const l = S.createList(this.st, s.name, this.owner());
    for (const it of s.items.slice(0, 500)) S.addItem(l, { cid: it.cid, title: it.title });
    this.open = l.lid;
    this.changed();
    this.app.toast(`Saved a copy: ${l.name}.`, 'ok');
  }

  async share(lid, { rotate = false } = {}) {
    const l = this.st.lists.find((x) => x.lid === lid);
    if (!l || !this.owner()) return;
    await this.sync();
    if (!l.sid) { this.app.toast('The playlist is not on your account yet, so it cannot be shared. Try again when the sync works.', 'warn'); return; }
    try {
      const p = await this.app.api.sharePlaylist(l.sid, rotate);
      S.adopt(l, p);
      this.changed({ sync: false });
    } catch (e) {
      this.app.showError(e);
    }
  }

  async unshare(lid) {
    const l = this.st.lists.find((x) => x.lid === lid);
    if (!l || !l.sid) return;
    try {
      S.adopt(l, await this.app.api.unsharePlaylist(l.sid));
      this.changed({ sync: false });
    } catch (e) {
      this.app.showError(e);
    }
  }

  // ---- the panel --------------------------------------------------------------------------------------------------

  stateLine() {
    if (!this.owner()) return 'Signed out: playlists are kept in this browser. Sign in to keep them on your account and open them on the phone.';
    return {
      local: 'Kept in this browser.',
      syncing: 'Syncing with your account…',
      synced: `Synced with your account${this.stateNote ? `: ${this.stateNote}` : '.'}`,
      unavailable: 'This server does not keep playlists yet: they stay in this browser until it does.',
      offline: `Not synced (${this.stateNote || 'the server is not reachable'}): kept in this browser, sent when it can be.`,
      error: `Not synced: ${this.stateNote}`,
    }[this.state];
  }

  body(panels) {
    const out = [];
    const q = this.queue;
    if (q) {
      const cur = q.items[q.index] || {};
      out.push(h('div', { class: 'okbox pl-now' },
        h('div', {}, h('b', {}, `Playing ${q.index + 1}/${q.items.length}`), ` of ${q.name}: `, cur.title || shortCid(cur.cid)),
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'tb tb-sm', disabled: q.index === 0, onclick: () => this.prev(), 'aria-label': 'Previous track' }, '◀ prev'),
          h('button', { type: 'button', class: 'tb tb-sm', disabled: q.index + 1 >= q.items.length, onclick: () => this.next(), 'aria-label': 'Next track' }, 'next ▶'),
          h('button', { type: 'button', class: 'tb tb-sm', onclick: () => this.stopQueue() }, 'leave the list'))));
    }
    if (this.shared) out.push(this.sharedBox());
    const lists = this.lists();
    // save the current track
    const c = this.current();
    if (lists.length) {
      const sel = h('select', { 'aria-label': 'Playlist to add to' }, ...lists.map((l) => h('option', { value: l.lid, selected: l.lid === this.open }, l.name)));
      out.push(h('div', { class: 'row pl-add' }, h('label', {}, 'Add the current track to', sel),
        h('button', { type: 'button', class: 'tb primary', disabled: !c.cid, title: c.why || '', onclick: () => this.addCurrent(sel.value) }, '+ add')));
      if (!c.cid) out.push(h('p', { class: 'note' }, c.why));
    }
    // a sync that finishes while a name is being typed redraws the panel: the draft is kept across it
    const name = h('input', { type: 'text', maxlength: String(S.MAX_NAME), placeholder: 'new playlist name', 'aria-label': 'New playlist name', value: this.draft || '', oninput: (e) => { this.draft = e.target.value; } });
    const make = () => {
      this.draft = '';
      const l = S.createList(this.st, name.value || 'Playlist', this.owner());
      this.open = l.lid;
      this.changed();
    };
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') make(); });
    out.push(h('div', { class: 'row' }, name, h('button', { type: 'button', class: 'tb', onclick: make }, 'new playlist')));
    if (!lists.length) out.push(h('p', { class: 'note' }, 'No playlists yet. Make one, then add tracks to it while they play.'));
    for (const l of lists) out.push(this.listBox(l, panels));
    out.push(h('p', { class: 'note', role: 'status' }, this.stateLine()));
    if (!this.owner()) out.push(h('button', { type: 'button', class: 'tb tb-sm', onclick: () => this.app.panel('user') }, 'Sign in'));
    return out;
  }

  sharedBox() {
    const s = this.shared;
    return h('div', { class: 'pl-list pl-shared' },
      h('div', { class: 'row' }, h('b', {}, `Shared playlist: ${s.name}`), h('span', { class: 'note' }, ` ${s.items.length} track${s.items.length === 1 ? '' : 's'}, read-only`)),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'tb tb-sm primary', disabled: !s.items.length, onclick: () => this.play(s.name, s.items) }, '▶ play all'),
        h('button', { type: 'button', class: 'tb tb-sm', onclick: () => this.saveShared() }, 'save a copy'),
        h('button', { type: 'button', class: 'tb tb-sm', onclick: () => { this.shared = null; history.replaceState(null, '', location.pathname + location.search); this.app.emit('playlists'); } }, 'close')),
      this.itemsView(s.items, (i) => this.play(s.name, s.items, i), null));
  }

  listBox(l, panels) {
    const open = this.open === l.lid;
    const box = h('div', { class: 'pl-list' });
    const head = h('div', { class: 'row' },
      h('button', { type: 'button', class: 'tb tb-sm pl-name', 'aria-expanded': String(open), onclick: () => { this.open = open ? null : l.lid; this.app.emit('playlists'); } }, `${open ? '▾' : '▸'} ${l.name}`),
      h('span', { class: 'note' }, `${l.items.length} track${l.items.length === 1 ? '' : 's'}${l.share_url ? ' · shared' : ''}`),
      h('button', { type: 'button', class: 'tb tb-sm', disabled: !l.items.length, onclick: () => this.play(l.name, l.items, 0, l.lid) }, '▶ play'));
    box.append(head);
    if (!open) return box;
    box.append(this.itemsView(l.items, (i) => this.play(l.name, l.items, i, l.lid), l));
    const rename = h('input', { type: 'text', value: l.name, maxlength: String(S.MAX_NAME), 'aria-label': 'Playlist name' });
    const actions = h('div', { class: 'row' }, rename,
      h('button', { type: 'button', class: 'tb tb-sm', onclick: () => { S.renameList(l, rename.value); this.changed(); } }, 'rename'),
      h('button', { type: 'button', class: 'tb tb-sm', onclick: () => {
        if (!globalThis.confirm || globalThis.confirm(`Delete the playlist "${l.name}"? The tracks themselves stay.`)) { S.deleteList(this.st, l.lid); this.changed(); }
      } }, 'delete'));
    box.append(actions);
    if (this.owner()) {
      if (l.share_url) {
        box.append(h('div', { class: 'linkrow' }, h('input', { type: 'text', readonly: true, value: l.share_url, 'aria-label': 'Share link', onfocus: (e) => e.target.select() }),
          h('button', { type: 'button', class: 'tb tb-sm', onclick: () => panels.copy(l.share_url) }, 'copy')),
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'tb tb-sm', onclick: () => this.share(l.lid, { rotate: true }) }, 'new link'),
          h('button', { type: 'button', class: 'tb tb-sm', onclick: () => this.unshare(l.lid) }, 'stop sharing')),
        h('p', { class: 'note' }, 'Anyone with the link sees this list\'s name and its tracks (CIDs and titles), nothing else of yours. "New link" ends the old one.'));
      } else {
        box.append(h('button', { type: 'button', class: 'tb tb-sm', onclick: () => this.share(l.lid) }, 'share by link'));
      }
    }
    return box;
  }

  /** The items, numbered; `l` (a local list) adds move and remove. */
  itemsView(items, playAt, l) {
    if (!items.length) return h('p', { class: 'note' }, 'Empty.');
    const q = this.queue;
    return h('ol', { class: 'pl-items' }, ...items.map((it, i) => {
      const playing = q && q.items[q.index] && q.items[q.index].cid === it.cid && (!l || q.lid === l.lid) && q.index === i;
      const kids = [
        h('button', { type: 'button', class: 'tb tb-sm', onclick: () => playAt(i), 'aria-label': `Play ${it.title || it.cid}` }, playing ? '♪' : '▶'),
        h('span', { class: 'grow' }, it.title || 'untitled', ' ', h('code', {}, shortCid(it.cid))),
      ];
      if (l) {
        kids.push(
          h('button', { type: 'button', class: 'tb tb-sm', disabled: i === 0, 'aria-label': 'Move up', onclick: () => { S.moveItem(l, it.id, i - 1); this.changed(); } }, '↑'),
          h('button', { type: 'button', class: 'tb tb-sm', disabled: i + 1 >= items.length, 'aria-label': 'Move down', onclick: () => { S.moveItem(l, it.id, i + 1); this.changed(); } }, '↓'),
          h('button', { type: 'button', class: 'tb tb-sm', 'aria-label': 'Remove from the playlist', onclick: () => { S.removeItem(l, it.id); this.changed(); } }, '✕'));
      }
      return h('li', { class: playing ? 'on' : '' }, ...kids);
    }));
  }
}
