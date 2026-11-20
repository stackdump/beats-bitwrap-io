// Playlists in this browser, and their sync with the account (btwserve's /api/playlists; the contract is
// docs/RUST-SERVER.md "Playlists"). No DOM here: btwsite/test/playlists.mjs tests all of it under node.
//
// Offline first. Every playlist lives in localStorage (`btw-playlists-v1`), so they work signed out, with no server,
// and in a server that has no /api/playlists yet. Storage that throws (a private window, a full quota) leaves them
// in memory for this page.
//
// A local list: {lid, owner, sid, base, name, items, updated, deleted?, share_url?}
//   owner  null (made signed out) or the account uid it belongs to
//   sid    the server's playlist id once it is there
//   base   the server copy this list was last in step with: {version, name, items}; null before the first sync
//   items  [{id, cid, title?, note?, added_at}]; `id` is made here, so the same CID may be there twice and an item
//          keeps its identity across devices (the merge matches on it)
//
// Sync (`syncAll`), run on sign-in, on focus and after each local change:
//   1. lists made signed out (owner null) are adopted by the account that signs in: the first sign-in merges them in
//   2. GET /api/playlists; any failure (no server, offline, 404 from a server without the route) changes nothing
//   3. per local list: deleted -> DELETE; never synced -> POST (with its items); changed since base -> three-way merge
//      with the server copy and PUT with If-Match base.version (a 409 gives the newer copy: merge again, up to 3
//      times); unchanged -> take the server copy. A list deleted on the server is dropped here, unless it has
//      changes here, in which case it is created again (a change is never lost silently).
//   4. server lists this browser does not have are added.
//
// The merge (`mergeItems`) is by item id against the common base: an item removed on either side is removed; one
// added on either side is kept (one added here after the item before it here; one added on the server before the item
// after it there); a title or note changed here wins
// over the server's only if it changed here; the order is the server's unless only this side reordered.

import { CID_RE } from './util.js';

export const LS_KEY = 'btw-playlists-v1';
export const MAX_NAME = 80;
export const MAX_TITLE = 120;
export const isCid = (s) => CID_RE.test(String(s || ''));

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** `n` random base64url characters. */
export function randId(n = 12, rand = defaultRand) {
  let s = '';
  for (let i = 0; i < n; i++) s += B64[rand() & 63];
  return s;
}

function defaultRand() {
  try {
    const b = new Uint8Array(1);
    globalThis.crypto.getRandomValues(b);
    return b[0];
  } catch {
    return Math.floor(Math.random() * 256);
  }
}

const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

/** One line of text, trimmed, at most n characters, no control characters (what the server accepts). */
export function cleanLine(s, n) {
  const t = String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return [...t].slice(0, n).join('');
}

// ---- the store ---------------------------------------------------------------------------------------------------

/** The local store over `storage` (localStorage by default). Every access is wrapped: a throwing storage is memory. */
export function makeLocalStore({ storage } = {}) {
  let st = null;
  const ls = () => {
    if (storage !== undefined) return storage;
    try { return globalThis.localStorage || null; } catch { return null; }
  };
  return {
    load() {
      if (st) return st;
      let parsed = null;
      try { parsed = JSON.parse(ls().getItem(LS_KEY) || 'null'); } catch { parsed = null; }
      st = parsed && parsed.v === 1 && Array.isArray(parsed.lists) ? { v: 1, lists: parsed.lists.filter(validList) } : { v: 1, lists: [] };
      return st;
    },
    save(next) {
      st = next || st;
      try { ls().setItem(LS_KEY, JSON.stringify(st)); return true; } catch { return false; }
    },
  };
}

function validItem(it) {
  return !!(it && typeof it.id === 'string' && typeof it.cid === 'string' && CID_RE.test(it.cid));
}

function validList(l) {
  return !!(l && typeof l.lid === 'string' && typeof l.name === 'string' && Array.isArray(l.items) && l.items.every(validItem));
}

// ---- local edits (pure: they change the list or state given, and return it) ---------------------------------------

export function visibleLists(st, owner) {
  return st.lists.filter((l) => !l.deleted && (l.owner || null) === (owner || null));
}

export function createList(st, name, owner = null) {
  const l = { lid: `l_${randId(12)}`, owner: owner || null, sid: null, base: null, name: cleanLine(name, MAX_NAME) || 'Playlist', items: [], updated: nowIso() };
  st.lists.push(l);
  return l;
}

export function makeItem({ cid, title, note } = {}) {
  if (!CID_RE.test(String(cid || ''))) throw new Error('not a CID');
  const it = { id: `it_${randId(12)}`, cid, added_at: nowIso() };
  const t = cleanLine(title, MAX_TITLE);
  if (t) it.title = t;
  const n = cleanLine(note, 500);
  if (n) it.note = n;
  return it;
}

const touch = (l) => { l.updated = nowIso(); return l; };

export function addItem(l, fields, at = l.items.length) {
  const it = makeItem(fields);
  l.items.splice(Math.max(0, Math.min(at, l.items.length)), 0, it);
  touch(l);
  return it;
}

export function removeItem(l, id) {
  const i = l.items.findIndex((x) => x.id === id);
  if (i >= 0) { l.items.splice(i, 1); touch(l); }
  return l;
}

export function moveItem(l, id, to) {
  const i = l.items.findIndex((x) => x.id === id);
  if (i < 0) return l;
  const [it] = l.items.splice(i, 1);
  l.items.splice(Math.max(0, Math.min(to, l.items.length)), 0, it);
  return touch(l);
}

export function renameList(l, name) {
  const n = cleanLine(name, MAX_NAME);
  if (n) { l.name = n; touch(l); }
  return l;
}

/** A synced list is kept as a tombstone until the server has deleted it too; an unsynced one just goes. */
export function deleteList(st, lid) {
  const l = st.lists.find((x) => x.lid === lid);
  if (!l) return st;
  if (l.sid) { l.deleted = true; touch(l); } else st.lists = st.lists.filter((x) => x !== l);
  return st;
}

// ---- merge ----------------------------------------------------------------------------------------------------------

const itemKey = (it) => JSON.stringify([it.id, it.cid, it.title || '', it.note || '']);
const content = (x) => JSON.stringify({ name: x.name, items: (x.items || []).map(itemKey) });
const pick = (it) => {
  const o = { id: it.id, cid: it.cid, added_at: it.added_at };
  if (it.title) o.title = it.title;
  if (it.note) o.note = it.note;
  return o;
};

/** Has this list changed since it was last in step with the server? */
export function dirty(l) {
  return !l.base || content(l) !== content(l.base);
}

/**
 * Three-way merge of item lists by item id. base may be null (never synced): then it is the union, the server's
 * items first. Returns a new array.
 */
export function mergeItems(base, local, server) {
  const B = new Map((base || []).map((x) => [x.id, x]));
  const L = new Map(local.map((x) => [x.id, x]));
  const S = new Map(server.map((x) => [x.id, x]));
  const removed = new Set();
  for (const id of B.keys()) if (!L.has(id) || !S.has(id)) removed.add(id);
  // the order of the items both sides still have: the server's, unless only this side reordered them
  const common = (arr) => arr.filter((x) => B.has(x.id) && !removed.has(x.id)).map((x) => x.id);
  const sOrder = common(server);
  const lOrder = common(local);
  const bOrder = common(base || []);
  const takeLocalOrder = base && sOrder.join() === bOrder.join() && lOrder.join() !== bOrder.join();
  let out;
  if (takeLocalOrder) {
    // this side's order for the shared items, with the server's additions where the server put them
    const sAdds = server.filter((x) => !B.has(x.id));
    out = lOrder.map((id) => L.get(id));
    // a server addition goes before the item that follows it on the server (so one appended there stays last)
    for (const a of sAdds) {
      const i = server.indexOf(a);
      const next = server.slice(i + 1).find((x) => out.some((o) => o.id === x.id));
      out.splice(next ? out.findIndex((o) => o.id === next.id) : out.length, 0, a);
    }
  } else {
    out = server.filter((x) => !removed.has(x.id));
  }
  // fields: this side's change wins only when this side changed it
  out = out.map((x) => {
    const b = B.get(x.id);
    const l = L.get(x.id);
    if (b && l && itemKey(l) !== itemKey(b)) return pick(l);
    return pick(x);
  });
  // this side's additions, after their nearest predecessor here
  local.forEach((x, i) => {
    if (B.has(x.id) || S.has(x.id)) return;
    const prev = local.slice(0, i).reverse().find((p) => out.some((o) => o.id === p.id));
    out.splice(prev ? out.findIndex((o) => o.id === prev.id) + 1 : out.length, 0, pick(x));
  });
  return out;
}

/** {name, items} to send: the merge of this list with the server copy against the base. */
export function mergeList(l, server) {
  const base = l.base;
  const name = base && l.name !== base.name ? l.name : server.name;
  return { name, items: mergeItems(base ? base.items : null, l.items, server.items || []) };
}

/** Make the local list the server's copy (and its base). */
export function adopt(l, p) {
  l.sid = p.id;
  l.base = { version: p.version, name: p.name, items: (p.items || []).map(pick) };
  l.name = p.name;
  l.items = (p.items || []).map(pick);
  l.share_url = p.share_url || null;
  l.visibility = p.visibility || 'private';
  l.updated = p.updated || nowIso();
  delete l.deleted;
  return l;
}

// ---- sync -----------------------------------------------------------------------------------------------------------

const status = (e) => (e && typeof e.status === 'number' ? e.status : 0);
const bodyOf = (l) => ({ name: l.name, items: l.items.map(pick) });

/**
 * Bring the account's lists and this browser's into step. `api` is makeApi()'s playlist calls. Returns
 * {ok, offline?, error?, conflicts}: on any failure to reach the list, nothing local is lost or changed.
 */
export async function syncAll(st, api, uid) {
  if (!uid) return { ok: false, error: 'signed out' };
  for (const l of st.lists) if (!l.owner) l.owner = uid; // first sign-in: what was made signed out joins the account
  let server;
  try {
    const r = await api.playlists();
    server = (r && r.playlists) || [];
  } catch (e) {
    return { ok: false, offline: true, error: e, status: status(e) };
  }
  const byId = new Map(server.map((p) => [p.id, p]));
  let conflicts = 0;
  const errors = [];
  for (const l of [...st.lists]) {
    if (l.owner !== uid) continue;
    try {
      if (l.deleted) {
        if (l.sid && byId.has(l.sid)) {
          try { await api.deletePlaylist(l.sid); } catch (e) { if (status(e) !== 404) throw e; }
        }
        st.lists = st.lists.filter((x) => x !== l);
        byId.delete(l.sid);
        continue;
      }
      if (!l.sid || !byId.has(l.sid)) {
        if (l.sid && !dirty(l)) { st.lists = st.lists.filter((x) => x !== l); continue; } // deleted elsewhere
        if (l.sid) l.base = null; // deleted elsewhere but changed here: keep it as a new list
        const p = await api.createPlaylist(bodyOf(l));
        adopt(l, p);
        continue;
      }
      let sp = byId.get(l.sid);
      byId.delete(l.sid);
      if (!dirty(l)) { adopt(l, sp); continue; }
      // base stays the common ancestor: each 409 brings a newer server copy, merged again against the same base
      let done = false;
      for (let attempt = 0; attempt < 3 && !done; attempt++) {
        const body = l.base && l.base.version === sp.version ? bodyOf(l) : mergeList(l, sp);
        try {
          adopt(l, await api.putPlaylist(l.sid, body, sp.version));
          done = true;
        } catch (e) {
          if (status(e) !== 409 || !e.details || !e.details.playlist) throw e;
          conflicts++;
          sp = e.details.playlist;
        }
      }
      if (!done) errors.push(new Error('the playlist kept changing on the server; try again'));
    } catch (e) {
      errors.push(e);
    }
  }
  for (const p of byId.values()) {
    const l = { lid: `l_${randId(12)}`, owner: uid };
    st.lists.push(adopt(l, p));
  }
  return { ok: errors.length === 0, conflicts, errors };
}
