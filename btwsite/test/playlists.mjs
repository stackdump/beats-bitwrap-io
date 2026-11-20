// The browser's playlists: the local store, the item-level merge and the sync with the account.
//   node --test btwsite/test/playlists.mjs
// The server here is a fake with btwserve's rules (If-Match on a version, 409 with the server's copy, one account);
// the real one is tested in djrust-vevr-se crates/btwserve/tests/playlists.rs.

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const P = await import(pathToFileURL(path.join(here, '..', 'web', 'js', 'playlists-store.js')).href);
const { ApiError } = await import(pathToFileURL(path.join(here, '..', 'web', 'js', 'errors.js')).href);
const { apiErrorFrom } = await import(pathToFileURL(path.join(here, '..', 'web', 'js', 'errors.js')).href);

const C1 = 'z4EBG9j2Jd8NiGWk1tAmfMtgBnovr1cZU95BGGSMtDGQzhvUjnr';
const C2 = 'z4EBG9j9RzFGWj5WxHbDN8BWr3wBCJpbHqRY1XWpYKgC1aUgVwU';
const C3 = 'z4EBG9jAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const UID = 'ed25519:' + 'a'.repeat(64);

function memStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
}

/** A fake /api/playlists with btwserve's concurrency rules. */
function fakeServer() {
  const lists = new Map();
  let n = 0;
  const ver = () => `v${++n}`;
  const copy = (p) => JSON.parse(JSON.stringify(p));
  const fail = (status, body) => { throw apiErrorFrom(status, body, null); };
  const withIds = (items) => items.map((it) => ({ id: it.id || `it_srv${++n}xxxx`, cid: it.cid, added_at: it.added_at || '2026-11-19T00:00:00Z', ...(it.title ? { title: it.title } : {}), ...(it.note ? { note: it.note } : {}) }));
  const api = {
    calls: [],
    down: false,
    async playlists() { api.calls.push('list'); if (api.down) throw new ApiError({ code: 'network', message: 'offline' }); return { playlists: [...lists.values()].map(copy) }; },
    async createPlaylist(body) { api.calls.push('create'); const p = { id: `pl_${String(++n).padStart(16, 'x')}`, name: body.name, items: withIds(body.items || []), version: ver(), visibility: 'private' }; lists.set(p.id, p); return copy(p); },
    async putPlaylist(id, body, version) {
      api.calls.push('put');
      const p = lists.get(id);
      if (!p) fail(404, { error: { code: 'not_found' } });
      if (version && version !== p.version) fail(409, { error: { code: 'conflict', message: 'changed' }, playlist: copy(p) });
      p.name = body.name; p.items = withIds(body.items); p.version = ver();
      return copy(p);
    },
    async deletePlaylist(id) { api.calls.push('delete'); if (!lists.delete(id)) fail(404, { error: { code: 'not_found' } }); return { deleted: id }; },
    // "another device": edits that bump the version
    edit(id, f) { const p = lists.get(id); f(p); p.items = withIds(p.items); p.version = ver(); },
    lists,
  };
  return api;
}

// ---------------------------------------------------------------------------------------------------------------
// the store
// ---------------------------------------------------------------------------------------------------------------

test('store: round trip through storage; a throwing storage keeps the lists in memory', () => {
  const s = memStorage();
  const a = P.makeLocalStore({ storage: s });
  const st = a.load();
  const l = P.createList(st, '  road trip  ');
  P.addItem(l, { cid: C1, title: 'one' });
  assert.equal(a.save(), true);
  const b = P.makeLocalStore({ storage: s }).load();
  assert.equal(b.lists[0].name, 'road trip');
  assert.equal(b.lists[0].items[0].cid, C1);

  const boom = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('quota'); } };
  const c = P.makeLocalStore({ storage: boom });
  const st2 = c.load();
  P.createList(st2, 'still here');
  assert.equal(c.save(), false);
  assert.equal(c.load().lists.length, 1, 'kept in memory for this page');
  const none = P.makeLocalStore({ storage: null });
  assert.deepEqual(none.load().lists, []);
  assert.equal(none.save(), false);
});

test('store: garbage in storage is ignored, and an item with a bad CID never loads', () => {
  const s = memStorage();
  s.setItem(P.LS_KEY, '{nope');
  assert.deepEqual(P.makeLocalStore({ storage: s }).load().lists, []);
  s.setItem(P.LS_KEY, JSON.stringify({ v: 1, lists: [{ lid: 'l_1', name: 'x', items: [{ id: 'i', cid: 'javascript:alert(1)' }] }, { lid: 'l_2', name: 'ok', items: [] }] }));
  assert.deepEqual(P.makeLocalStore({ storage: s }).load().lists.map((l) => l.lid), ['l_2']);
});

test('local edits: the same CID twice, move, remove by item id, rename, delete', () => {
  const st = { v: 1, lists: [] };
  const l = P.createList(st, 'set');
  const a = P.addItem(l, { cid: C1, title: 'a' });
  P.addItem(l, { cid: C2, title: 'b' });
  const a2 = P.addItem(l, { cid: C1, title: 'a again' });
  assert.deepEqual(l.items.map((x) => x.cid), [C1, C2, C1]);
  assert.notEqual(a.id, a2.id);
  P.moveItem(l, a2.id, 0);
  assert.deepEqual(l.items.map((x) => x.title), ['a again', 'a', 'b']);
  P.removeItem(l, a.id);
  assert.deepEqual(l.items.map((x) => x.title), ['a again', 'b']);
  P.renameList(l, 'x\u0007y');
  assert.equal(l.name, 'x y');
  assert.throws(() => P.addItem(l, { cid: 'not a cid' }));
  P.deleteList(st, l.lid);
  assert.equal(st.lists.length, 0, 'never synced: gone at once');
  const s2 = P.createList(st, 'synced');
  s2.sid = 'pl_xxxxxxxxxxxxxxxx';
  P.deleteList(st, s2.lid);
  assert.equal(st.lists[0].deleted, true, 'synced: a tombstone until the server deletes it');
  assert.deepEqual(P.visibleLists(st, null), []);
});

// ---------------------------------------------------------------------------------------------------------------
// the merge
// ---------------------------------------------------------------------------------------------------------------

const it = (id, cid = C1, title) => ({ id, cid, added_at: '2026-11-19T00:00:00Z', ...(title ? { title } : {}) });
const ids = (xs) => xs.map((x) => x.id);

test('merge: additions on both sides are kept, each where it was added', () => {
  const base = [it('a'), it('b')];
  const local = [it('a'), it('L1'), it('b')];
  const server = [it('a'), it('b'), it('S1')];
  assert.deepEqual(ids(P.mergeItems(base, local, server)), ['a', 'L1', 'b', 'S1']);
});

test('merge: a removal on either side wins over the other side keeping it', () => {
  const base = [it('a'), it('b'), it('c')];
  assert.deepEqual(ids(P.mergeItems(base, [it('a'), it('c')], base)), ['a', 'c']);
  assert.deepEqual(ids(P.mergeItems(base, base, [it('b'), it('c')])), ['b', 'c']);
  assert.deepEqual(ids(P.mergeItems(base, [it('a')], [it('c')])), [], 'each side removed something');
});

test('merge: the order is the server\'s unless only this side reordered', () => {
  const base = [it('a'), it('b'), it('c')];
  assert.deepEqual(ids(P.mergeItems(base, [it('c'), it('a'), it('b')], [it('a'), it('b'), it('c'), it('S')])), ['c', 'a', 'b', 'S'], 'only here: ours');
  assert.deepEqual(ids(P.mergeItems(base, [it('c'), it('a'), it('b')], [it('b'), it('a'), it('c')])), ['b', 'a', 'c'], 'both: the server\'s');
});

test('merge: a title changed here wins only if it changed here; the same CID twice stays twice', () => {
  const base = [it('a', C1, 'old'), it('b', C1, 'dup')];
  const local = [it('a', C1, 'mine'), it('b', C1, 'dup')];
  const server = [it('a', C1, 'old'), it('b', C1, 'theirs')];
  const m = P.mergeItems(base, local, server);
  assert.deepEqual(m.map((x) => x.title), ['mine', 'theirs']);
  assert.deepEqual(m.map((x) => x.cid), [C1, C1]);
});

test('merge: never synced (no base) is the union, the server\'s first', () => {
  assert.deepEqual(ids(P.mergeItems(null, [it('L'), it('x')], [it('x'), it('S')])), ['x', 'S', 'L']);
});

test('merge: the name changed here wins only if it changed here', () => {
  const l = { name: 'mine', items: [], base: { version: 'v1', name: 'orig', items: [] } };
  assert.equal(P.mergeList(l, { name: 'theirs', items: [] }).name, 'mine');
  l.name = 'orig';
  assert.equal(P.mergeList(l, { name: 'theirs', items: [] }).name, 'theirs');
});

// ---------------------------------------------------------------------------------------------------------------
// sync
// ---------------------------------------------------------------------------------------------------------------

test('sync: the first sign-in adopts the lists made signed out and sends them, items and all', async () => {
  const srv = fakeServer();
  const st = { v: 1, lists: [] };
  const l = P.createList(st, 'made offline');
  P.addItem(l, { cid: C1, title: 'one' });
  P.addItem(l, { cid: C1, title: 'one twice' });
  const r = await P.syncAll(st, srv, UID);
  assert.equal(r.ok, true);
  assert.equal(st.lists[0].owner, UID);
  assert.ok(st.lists[0].sid);
  assert.equal(P.dirty(st.lists[0]), false);
  const sp = srv.lists.get(st.lists[0].sid);
  assert.deepEqual(sp.items.map((x) => x.title), ['one', 'one twice']);
  assert.deepEqual(sp.items.map((x) => x.id), l.items.map((x) => x.id), 'the item ids made here are the server\'s');
  // nothing to do the second time
  srv.calls.length = 0;
  await P.syncAll(st, srv, UID);
  assert.deepEqual(srv.calls, ['list']);
});

test('sync: two devices edit the same list; the 409 is merged item by item and nothing is lost', async () => {
  const srv = fakeServer();
  const phone = { v: 1, lists: [] };
  const web = { v: 1, lists: [] };
  const l = P.createList(web, 'shared');
  P.addItem(l, { cid: C1, title: 'base' });
  await P.syncAll(web, srv, UID);
  await P.syncAll(phone, srv, UID);
  assert.equal(phone.lists[0].items[0].title, 'base');
  // the phone adds C2 and syncs; the web adds C3 without having seen it
  P.addItem(phone.lists[0], { cid: C2, title: 'from the phone' });
  await P.syncAll(phone, srv, UID);
  P.addItem(web.lists[0], { cid: C3, title: 'from the web' });
  // the web's list call happens before the phone's next change: simulate the race with a second phone edit in between
  const origList = srv.playlists;
  srv.playlists = async () => { const r = await origList(); srv.edit(phone.lists[0].sid, (p) => { p.name = 'renamed on the phone'; }); srv.playlists = origList; return r; };
  const r = await P.syncAll(web, srv, UID);
  assert.equal(r.ok, true, String(r.errors));
  assert.ok(r.conflicts >= 1, 'a 409 happened and was merged');
  const final = srv.lists.get(web.lists[0].sid);
  assert.deepEqual(final.items.map((x) => x.title).sort(), ['base', 'from the phone', 'from the web']);
  assert.equal(final.name, 'renamed on the phone');
  assert.equal(web.lists[0].base.version, final.version);
  await P.syncAll(phone, srv, UID);
  assert.deepEqual(phone.lists[0].items.map((x) => x.title), web.lists[0].items.map((x) => x.title), 'both devices end the same');
});

test('sync: a list deleted on another device goes, unless it changed here (then it is kept as a new list)', async () => {
  const srv = fakeServer();
  const st = { v: 1, lists: [] };
  P.createList(st, 'keep me');
  P.createList(st, 'drop me');
  await P.syncAll(st, srv, UID);
  const [keep, drop] = st.lists;
  srv.lists.delete(keep.sid);
  srv.lists.delete(drop.sid);
  P.addItem(keep, { cid: C1 });
  await P.syncAll(st, srv, UID);
  assert.deepEqual(st.lists.map((l) => l.name), ['keep me']);
  assert.ok(srv.lists.has(st.lists[0].sid), 'created again on the server');
  // a delete here reaches the server
  P.deleteList(st, st.lists[0].lid);
  await P.syncAll(st, srv, UID);
  assert.equal(srv.lists.size, 0);
  assert.equal(st.lists.length, 0);
});

test('sync: lists from another device arrive; offline changes nothing; another account\'s lists are not touched', async () => {
  const srv = fakeServer();
  await srv.createPlaylist({ name: 'from the phone', items: [{ cid: C2 }] });
  const st = { v: 1, lists: [] };
  const other = P.createList(st, 'someone else\'s', 'ed25519:' + 'b'.repeat(64));
  await P.syncAll(st, srv, UID);
  assert.deepEqual(P.visibleLists(st, UID).map((l) => l.name), ['from the phone']);
  assert.equal(other.sid, null, 'not sent under this account');
  srv.down = true;
  P.addItem(P.visibleLists(st, UID)[0], { cid: C1 });
  const before = JSON.stringify(st);
  const r = await P.syncAll(st, srv, UID);
  assert.equal(r.offline, true);
  assert.equal(JSON.stringify(st), before);
  assert.equal((await P.syncAll(st, srv, null)).ok, false, 'signed out: no sync');
});
