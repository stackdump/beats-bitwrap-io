# beatscript.app in Rust: survey and migration plan

Direction (Matt, 2026-11-19): everything moves to Rust. The Go server behind beatscript.app
(`cmd/btwsite` + `internal/btwsite/…`, about 15 500 lines without tests) is replaced by a Rust server, route by route,
with the Go and Rust servers running side by side behind nginx until the last route has moved. The render path
should be as efficient as possible.

Status: **phase 1 has a working prototype** (the render route), measured against the live Go route. It is not
deployed. The prototype is `crates/btwserve` on branch `plan/rust-render-server` of the private engine repo
`stackdump/djrust-vevr-se` (it links private crates, so it cannot live in this public repo; see Licensing).
btwserve also carries the first route that is new rather than ported, **playlists** (§10). That route is live
only once nginx sends `/api/playlists/` to it.

## 1. What renders today

`GET /api/render/<cid>[.<packed>]?format=opus|wav&sr=44100|48000` (`internal/btwsite/server/render.go`):

1. `<cid>.<packed>`: `fromLink` runs **`btwd open`** (subprocess) on the link, refuses a CID mismatch (422
   `cid_mismatch`) and stores the canonical text like an anonymous `PUT /api/programs/<cid>` (that runs
   **`btwd check`**, another subprocess).
2. `renderable`: the program from the store (examples first; the text is re-hashed to its CID in Go,
   `btw.ProgramCID`), its CheckReport (`btwd check`, memoised), refusals for errors, restricted/asset programs,
   more than `-render-max-bars` / `-render-max-seconds`.
3. A cache hit (`<data>/render/<cid>.<sr>.<fmt>`) is served by `http.ServeContent`. Otherwise a job is
   started or joined (singleflight on a growing `.part` file, followers read it from byte 0).
4. The job spawns **`btwd render --sr <sr> --format s16le --chunk-ms 250 --max-bars 256`**: the Rust binary from
   `djrust-vevr-se/crates/btwd` (`btwd 0.1.0` on pflow.dev, scp'd to `btwsite/bin/btwd`, not in git). It checks
   the program again, runs the djrust offline engine (`djhost::deck::offline`, 128-frame blocks, the first
   section's decks first and later sections loaded lazily), and writes raw interleaved s16le PCM to stdout (the
   first chunk after 60 ms of audio, then every 250 ms), with JSON events (`start`, `progress`, `end`, `error`) on
   stderr.
5. **WAV**: a streaming RIFF header (sizes `0xFFFFFFFF`, patched to the real ones in the cached copy), then the PCM.
   **Opus**: the PCM is piped through a second child,
   `ffmpeg -f s16le -ar <sr> -ac 2 -i - -c:a libopus -b:a 96k -application audio -page_duration 200000 -flush_packets 1 -f ogg -`
   (ffmpeg 6.1.1 + the system libopus 1.4 on pflow.dev). libopus has no 44.1 kHz mode, so ffmpeg **resamples
   44.1 → 48 kHz** (swresample) before encoding.
6. Both children are reniced to 10. A render dies when its last follower leaves, after 10 minutes, or at
   shutdown. A failure mid-stream aborts the connection.

So a cold Opus render today is three processes (Go, `btwd`, `ffmpeg`) and two pipes, and the program is compiled
twice (once by `btwd check` and once inside `btwd render`).

## 2. Everything else the Go server does

| area | routes | Go package | state it holds | Go deps worth noting |
|---|---|---|---|---|
| render | `GET/HEAD /api/render/<cid>[.<packed>]`, `/api/render/<cid>/status` | server/render.go | job table (memory), render cache (disk) | btwd + ffmpeg children |
| programs | `PUT/GET /api/programs/<cid>[.btw]`, examples, `/examples/<name>.btw`, `/api/examples` | server/store.go, examples.go | `data/programs/*.json` | – |
| checker | `POST /api/check`, `/api/fmt`, `/api/share`, `/api/open`, `GET /api/instruments` | server/handlers.go, btwd/ | per-address checker budget (memory) | btwd children, 10 s timeout, stdout caps |
| short links | `PUT /api/shares/<cid>` (cookie, bearer or `BtwDevice`), `GET /p/<cid>` | server/shares.go, card | store | – |
| cards | `GET /c/<cid>[.<packed>]`, `/card/<cid>.png`, `.square.png`, `/card/default.png`, `/card/go.js` | card/ (2 300 lines) | PNG disk cache (LRU 256 MiB) | fogleman/gg, gomono font, btwd highlight |
| QR | `POST /api/qr` | server/qr.go | – | skip2/go-qrcode |
| auth | `GET /api/auth/challenge`, `POST /api/auth/login`, `/logout`, `GET /api/auth/me`, `POST/DELETE /api/auth/token` | auth/ | nonces (memory, 5 min), `session.secret`, `tokens.json` (hashed) | secp256k1 (EIP-191), ed25519 |
| pairing, devices | `GET /pair`, `POST /api/pair`, `GET /api/pair/<id>`, `POST /api/pair/claim`, `GET/DELETE /api/devices[/<id>]`, `POST /api/devices/<id>/push`, `GET/DELETE /api/device`, `GET /api/device/events` (SSE), `POST /api/device/report`, `/reply`, `/compose` | server/pair.go (960 lines), PAIRING.md | `devices.json`, live device streams (memory) | ed25519 `btw-pair/1`/`/2` signatures |
| sessions | `POST /api/session`, `GET /api/session/<id>/events` (SSE), `POST …/report`, `…/reply` | server/sessions.go | the hub: sessions, streams, reports (memory, 128 MiB budget) | – |
| compose | `POST /api/compose` (signed in) | compose/ (1 900 lines), limits/ | spend `data/spend/*.json`, kill switch file, JSONL log | Gemini HTTP |
| MCP | `POST /mcp` (+ landing `GET`) | mcpsrv/ (1 800 lines) | two limiters (memory) | mark3labs/mcp-go |
| docs | `/llms.txt`, `/llms-full.txt`, `/docs/BTW.md`, `/docs/cheatsheet.md`, `/docs/api.md`, `/context/v1.jsonld`, `/context.jsonld` | docs/, ld/ | – | – |
| site | `GET /healthz`, `/api/info`, `/.well-known/btw-site`, `/.well-known/assetlinks.json`, the static page (`-web`, `no-cache` + ETag, generic card meta injected), `/privacy`, `/delete-account` | server/site.go, handlers.go | `site.json` (site id) | – |
| admin | `POST /api/admin/compose`, `GET /api/admin/stats` | compose | – | – |
| cross-cutting | client IP (`X-Real-IP` behind loopback), security headers + CSP, license headers, CORS for public reads, JSONL access log (HMAC'd IPs, 30 days), `-public-url` / `-legacy-hosts` / `-alt-origins` / `-moved-to` | api/, server/ | `ip-salt`, logs | – |

Deploy today: `btwsite/deploy/deploy.sh` from a laptop (not the push webhook), service `btw-bitwrap` in
`~/services` on `127.0.0.1:18097`, checkout `~/Workspace/btw-bitwrap-io` (main), env in
`~/.env-services/btw-bitwrap`, nginx vhost `btwsite/deploy/nginx/beatscript.app.conf` (it already has its own
`location /api/render/`, `location /mcp`, `location /api/compose`, `location ~ /api/session/…/events`,
`location /api/admin/`, `location /api/` and `location /` blocks), `btw.bitwrap.io` a 301 to beatscript.app except
`/api/`, `/mcp`, `/context/`.

## 3. How the two servers run side by side

- **One data directory, two processes.** The Rust server reads and writes the Go server's files in the Go
  server's formats (`programs/<cid>.json`, `render/<cid>.<sr>.<fmt>` + `.meta`, later `tokens.json`,
  `devices.json`, `session.secret`, `site.json`, spend files), written atomically with `link(2)` or rename, as
  Go does. Neither needs a migration step, and rollback is just moving traffic back.
- **nginx picks the process per location.** The Rust server listens on `127.0.0.1:18098` (service `btw-rust`).
  A route moves when its `location` block's `proxy_pass` changes from `:18097` to `:18098`. Rollback is the same
  one-line change back. A route group that shares in-memory state moves as one block (see the order).
- **The Rust server answers only what has moved** (and what is new: `/api/playlists/`, §10), and a JSON 404 for
  the rest, so a mis-routed request fails loudly instead of being half-served.
- **Parity is a diff, not a reading.** `crates/btwserve/bench/compare.sh` sends the same requests to both
  servers and compares status, headers (minus `Date`) and the body hash. Each phase adds its cases. A route moves
  when the diff is clean, or when every remaining difference is written down here.
- **Limits double while a route group is split** (two processes, two in-memory limiters). That is acceptable
  for a route that moves in one step. It is also why routes that share a limiter move together.

## 4. Order of the moves (render route first)

### P1: `/api/render/` (prototype done)

`crates/btwserve`: axum + hyper on tokio. `btwd`'s own `render_to` is linked in (included by path, as btwd's
in-process test does), so the engine runs on a thread of the server and its PCM goes straight into the WAV file,
or, over a bounded channel, into an Ogg Opus encoder on a second thread. There are no subprocesses. As built:

- Same store, cache files, CID check (`djlive::compile::program_cid`, `btwapi::open_json`), refusals, limits
  (`-render-concurrency`, `-render-ip-hour`, `-render-cache-mb` LRU, 10 min wall), singleflight join, kill on the last
  follower, status JSON, and **every response header** (sorted and title-cased like Go). The compare run: 23 of 24
  cases identical in status, headers and body. The 24th is the Opus audio itself.
- **WAV is byte-identical** to the Go route's, streamed and cached, locally and on pflow.dev.
- **Opus**: encoded in-process, 96 kb/s VBR, 20 ms frames, a 200 ms page cadence. The header pages are sent
  before any audio and the first audio page after 60 ms. The engine renders **at 48 kHz** (Opus's own rate)
  instead of being resampled from 44.1 kHz, and `sr` still names the cache file. The output is deterministic.

Left before the cutover:

1. **Untrusted checks in-process.** Go ran `btwd open`/`check` on a link's text in a killable child with a 10 s
   timeout and a per-address CPU budget (SEC-2: a hostile 128 KB `evolve` takes 10 s / 220 MB to check). In-process,
   a thread cannot be killed. The prototype caps checker work at 4 blocking threads. To ship: port the per-address
   budget (`checkerOwner`), and either add a step/time budget to `djlive::compile::check_with` (best: it bounds
   evolve generations × sections up front) or keep `<cid>.<packed>` checks in a `btwd` child until it has one.
   A render's own text is already stored and ≤ 16 KiB.
2. **Memory ceiling.** One process now holds every render (about 95–130 MB each). Run it under a systemd
   `MemoryMax` / `CPUWeight`, or keep `-render-concurrency 2`.
3. **Build and ship the binary** the way `btwd` ships: `scripts/build-btwd-linux.sh` in djrust-vevr-se (docker on
   valoper, Ubuntu 24.04 / glibc 2.39) gets a `-p btwserve` twin, and the binary is copied to
   `~/Workspace/btw-bitwrap-io/btwsite/bin/btwserve`. The current build needs glibc ≥ 2.34 and runs on pflow.dev
   as it is.
4. **Service + nginx**: a `btw-rust` entry in `~/services` (same env file, `-data ./data`, `-examples`,
   `-public-url https://beatscript.app`), then `location /api/render/ { proxy_pass http://127.0.0.1:18098; … }`
   (the block keeps its streaming settings). Rollback: `:18097`. Watch for a day: the access log, the status route,
   and the `X-Btw-Cache` mix.
5. The Go server's start-up deletes every `*.part` in `render/`. The Rust parts are `*.rs.part`, but a Go restart
   in the middle of a Rust render still removes the part. Harmless (the render fails and is retried), and gone
   once Go no longer renders.

### P2: read-only public routes

`/healthz`, `/api/info`, `/api/examples`, `/examples/<name>.btw`, `/api/instruments`, `GET /api/programs/<cid>[.btw]`,
`/llms.txt`, `/llms-full.txt`, `/docs/*`, `/context/v1.jsonld`, `/context.jsonld`, `/.well-known/btw-site`,
`/.well-known/assetlinks.json`. They are stateless and in-process (`btwapi::instruments_json`, `btwapi::cheatsheet`),
with CORS `*` as today. Each one goes into `compare.sh`. These are cheap, and they prove the shared-header layer.

### P3: the checker and the write side of the store

`POST /api/check`, `/api/fmt`, `/api/share`, `/api/open`, `/api/qr`, `PUT /api/programs/<cid>`. All are in-process
(`btwapi::{check_json, fmt_json, share_json, open_json}`), which removes a fork+exec per request, the biggest
latency cost of these routes today. P1 item 1 (the check budget) must be done first. QR uses `qrcode` with an SVG
writer, at level L like go-qrcode. Byte equality of the SVG is a goal, not a promise: the module matrix must match.

### P4: auth

`/api/auth/*`. Cookie `btw_session` = HMAC-SHA256 over `{uid,exp}` with the same `session.secret`, and
`tokens.json` the same SHA-256 hashes, so a cookie or token minted by either server is good on both. That is what
makes a split possible. **Challenge and login move together** (the nonce store is in memory). Eth: EIP-191 with
`k256` (recover) + `sha3` (keccak). ed25519: `ed25519-dalek`, keeping the small-order-key refusal list (SEC-1).
The SEC-1 regression tests port first (cross-site refusal, nonce burn, token rotation).

### P5: short links and cards

`PUT /api/shares/<cid>` (needs P4, plus `BtwDevice` signature verification, which the pairing code defines),
`GET /p/<cid>`, `/c/<cid>[.<packed>]`, `/card/*`. Cards are the biggest piece of Go to port that is not
plumbing (gg drawing, a mono font, highlighted code). Use `tiny-skia` + `ab_glyph` (or `fontdue`) with Go Mono
embedded, and `btwapi::highlight_json` in-process. Parity is checked against `btwsite/testdata/cards/golden.json`
by a perceptual diff, not bytes (two rasterisers will not agree to the byte). The disk cache and the per-address
work limit move with it.

### P6: sessions, pairing, devices (one block)

`/api/session*`, `/pair`, `/api/pair*`, `/api/devices*`, `/api/device*` (including `/api/device/compose`). They
share the in-memory hub (sessions, SSE streams, device streams, claims), so they move in one step. Before the
move, the hub is the only owner of a session. axum's `Sse` with a keep-alive, and per-address stream caps (40)
and the 128 MiB report budget, ported as they are. `devices.json` and `site.json` are shared files, with the same
`btw-pair/1`/`/2` message formats (`btwsite/testdata/pair/vectors*.json` are the parity tests).

### P7: MCP and compose (one block with P6's hub)

`/mcp` drives sessions and devices through the hub, so it must be in the process that owns the hub: P7 moves
with or after P6. MCP: `rmcp` (the official Rust MCP SDK, streamable HTTP, stateless). The `tools/list` answer is
pinned by `btwsite/testdata/mcp/tools-list.json`, and the Rust one must equal it byte for byte. Compose: Gemini over
`reqwest` (rustls), the repair loop, the spend hold/settle, the kill switch file, the JSONL log, and the recorded
fixtures (`btwsite/testdata/compose/*.json`) as the fake model. `/api/admin/*` moves with compose.

### P8: the page, then Go is retired

`location /` and the static assets (`no-cache` + content-hash ETag, the generic card meta injected into
`index.html`, `/privacy`, `/delete-account`), the access log, the `-legacy-hosts` / `-alt-origins` / `-moved-to`
handling. Then `btw-bitwrap` stops, the Go packages under `internal/btwsite` and `cmd/btwsite` are deleted, and
`btwd` is no longer deployed (its library code lives on in the server).

## 5. Crates

| need | crate | note |
|---|---|---|
| HTTP | `axum` 0.8, `hyper` 1 (`http1`, `title_case_headers`), `hyper-util`, `tower`, `tokio` | the prototype's stack. Title case keeps headers as Go writes them |
| static, compression | `tower-http` (`ServeDir` is not used for renders: they need Go's exact `ServeContent` headers) | P2/P8 |
| JSON | `serde`, `serde_json` with `preserve_order` (field order = Go's struct order) | Go escapes `<>&` in JSON: one helper does too |
| Opus | **`unsafe-libopus`** (libopus 1.3.1 transpiled to Rust, BSD-3-Clause, no C toolchain), or the `opus` crate over the system `libopus0` behind a feature for SIMD | no ffmpeg either way |
| Ogg | `ogg` 0.9 (pure Rust, BSD-3-Clause) | |
| engine | `btwapi`, `djlive`, `djhost`, `djengine` (path deps), btwd's `render.rs` | see §6 |
| auth | `k256`, `sha3`, `ed25519-dalek`, `hmac`, `sha2`, `base64`, `rand` | P4 |
| QR | `qrcode` | P3 |
| cards | `tiny-skia`, `ab_glyph`, `png` | P5 |
| MCP | `rmcp` | P7 |
| Gemini | `reqwest` (rustls, json) | P7 |
| SSE | `axum::response::sse` | P6 |
| system | `libc` (renice the render threads), `tracing` (logs) | |

## 6. How the djrust engine links in-process

`crates/btwserve` is a workspace member of `djrust-vevr-se` and depends on `btwapi`, `djlive`, `djhost` and
`djengine` by path (the same crates `btwd` uses). The renderer is `btwd`'s `render.rs`, included by path
(`#[path = "../../btwd/src/render.rs"] mod render;`), so the server and the CLI cannot drift apart. `render_to(text,
&Options, &mut dyn Write, &mut Events, t0)` already writes to any `Write`. The server hands it a sink that publishes
each write to the job's followers. For WAV the sink is the file. For Opus it is a channel to the encoder thread,
which writes Ogg pages to the file. Before shipping, make `btwd` a lib + bin (`btwd::render`) instead of the path
include: a one-line `[lib]` and `mod render` → `pub mod render`.

The check is `btwapi::check_json` / `open_json`, the same JSON `btwd check` / `btwd open` print. The CID is
`djlive::compile::program_cid`.

## 7. Licensing and dependency issues

- **The server must live in a private repo.** It links `btwapi`, `djlive`, `djhost` and `djengine`, which are in
  `stackdump/djrust-vevr-se` (private, `UNLICENSED`). This repo is public (MIT), and DESIGN.md already forbids
  committing anything built from or copied out of the private one. So the Go server's replacement does not live
  here. The prototype is `djrust-vevr-se/crates/btwserve`. A separate private `beatscript-server` repo depending on
  `djrust-vevr-se` by git is the cleaner home once it grows past the render route. The static page (`btwsite/web`),
  examples, testdata and deploy files can stay public here.
- **Three checkouts to build.** `djrust-vevr-se` depends on `../djrust` (the public MIT engine,
  `stackdump/djrust`) and `djhost` has an optional path dependency on `../../../windwheel` (private
  `stackdump/windwheel-vevr-se`). cargo wants its manifest even with the feature off. The build host needs all
  three side by side (valoper has them). Making `windwheel` a git dependency, or patching it out of the server's
  build, would remove the third.
- **No push-to-main deploy.** Like `btwd` today, the binary is built off-host and copied in. pflow.dev has a Rust
  toolchain (`~/.cargo/bin`) but no checkout of the private repos. Shipping a private binary to the public host is
  what already happens with `btwd`. Keep that, or give the private repo its own deploy step in the console's
  lifecycle (`app_deploy` has no notion of a second repo today).
- **New third-party licenses**: MIT / Apache-2.0 (axum, hyper, tokio, serde, libc) and BSD-3-Clause
  (`unsafe-libopus`, which carries libopus's Xiph notice, and `ogg`). Keep the BSD notices in the binary's
  third-party notices. No GPL. ffmpeg leaves the render path.
- `djrust-vevr-se` pins no revision of `../djrust`. The prototype built against `djrust` main (0.3.0, b264aaa). A
  render server that must reproduce cached audio byte for byte wants that pin (a `rev` in a git dependency).
- Pre-existing, not from this work: `btwd`'s `tests/render_cli.rs::errors_are_one_event_line_and_exit_1` is flaky (it
  unwraps a stdin write after `btwd` has already exited on the usage error: EPIPE). It fails about 2 runs in 3 on
  valoper.

## 8. Benchmark (render route, cold, one request at a time)

Full tables and method: `crates/btwserve/README.md` in djrust-vevr-se. In short, Opus (the default format):

| where | program | TTFB Go → Rust | total Go → Rust | CPU Go → Rust | peak RSS Go → Rust |
|---|---|---|---|---|---|
| valoper, i7-4790 (median of 3) | dubstep 116.6 s | 486 → **219 ms** | 8.20 → 8.96 s | 9.9 → 10.6 s | 168 → **111 MB** |
| | trance 111.3 s | 696 → **457 ms** | 12.04 → 11.58 s | 13.1 → 13.2 s | 196 → **148 MB** |
| pflow.dev, live Go route (n = 1 each, ±20% box noise) | trance ×2 | 841/850 → 781/782 ms | 17.5/16.5 → 18.3/19.4 s | 20.6/19.3 → 21.4/22.8 s | 191 → **137 MB** |
| | dubstep ×2 | 507/482 → 351/412 ms | 12.6/12.6 → 14.6/16.8 s | 15.5/15.9 → 17.5/18.5 s | 165 → **100 MB** |

WAV is a wash on time and CPU: the bytes are the same, and the engine is the cost. In-process Opus brings the
first byte 7–55% sooner and uses 25–40% less memory, with no children. On the 2-vCPU host it costs ~4–16% more
CPU and up to ~30% more wall time. The first prototype encoded on the engine thread and was ~20% slower in total.
Moving the encoder to its own thread brought it level on the 8-thread box.

## 9. Efficiency: what is left on the table

Measured on the CPU side: the engine is ~85% of a cold render. Opus encoding is ~10–15%, and the 48 kHz engine rate
adds ~9% engine work over 44.1 kHz.

1. **System libopus behind a feature** (`opus` crate over `libopus0`, SSE/AVX): the transpiled one has no SIMD.
   This is the cheapest win on the Xeon; measure it before choosing a default.
2. **Engine at 44.1 kHz plus a resampler** (`rubato`) versus the engine at 48 kHz: measure both. A good resampler is
   cheaper than 9% of the engine.
3. **One render, both formats**: a WAV request for a program whose Opus is rendering (or the other way round)
   renders the engine again. A job could tee its PCM to both files.
4. **Pre-render on store**: a stored program is rendered once at low priority, so the first listener gets a
   cache hit (the Go server never did this).
5. **Range on a growing file**, so an `<audio>` element can seek in a stream that is still rendering (today only a
   complete file takes `Range`).
6. **The engine itself** (djrust): the 128-frame block and the lazy section loading are already there. Profile
   `djhost::deck::offline` on the corpus before guessing.

## 10. Playlists (`/api/playlists/*`): a new route that starts in Rust

Playlists are a new feature, not a port: the Go server has no such route, so it is built in btwserve first
(`crates/btwserve/src/playlists/`, branch `feat/btwserve-playlists` of djrust-vevr-se) and the Go server is not
changed. A user composes a run of tracks on the phone and opens them on the desktop or the web, or the other way
round. **These routes are live only once nginx sends `/api/playlists/` to btwserve** (the block is below). Until then
the Go server answers 404 there, and the page keeps every playlist in the browser and says so.

### Data model

```text
Playlist { id: "pl_<16 base64url>", owner: <account uid>, name: 1..80 chars, items: [Item], created, updated (RFC 3339 UTC),
           visibility: private | link | public, share_token?: 22 base64url (128 bits), version: 32 hex }
Item     { id: 8..40 base64url, cid: <program CID>, title?: ≤120, added_at, note?: ≤500 }
```

- An item names a program by **CID** and never copies its text. The program is the public CC0
  `<data>/programs/<cid>.json` the Go server stores; a client opens it with `GET /api/programs/<cid>`. A client puts a
  program in the store before adding it to a list (the page does `PUT /api/programs/<cid>`). A private program
  (`#! visibility: private`, restricted sounds, assets) is never sent, so it cannot go into a list.
- **Order matters, and the same CID may appear more than once**, so each item has its own `id`. Move and remove name
  the item, and the merge matches on it. A client may choose the ids, so a list made offline keeps its item ids on the
  server.
- `version` = the first 128 bits of sha256 over the canonical JSON of `{id, name, visibility, share, items}`: the
  content, not the timestamps. Two copies with the same version are the same list. It is the `ETag`.
- `visibility`: `private` (the default; no link works), `link` (the share token opens it read-only), `public` (the
  same as `link` today; reserved for a listing that does not exist).

### Auth: the Go server's account, verified in Rust

No second account system. btwserve checks the same three credentials the Go server accepts, **against the Go
server's own files** in the shared `-data` directory. btwserve issues nothing:

| credential | issued by Go | btwserve reads | check |
|---|---|---|---|
| cookie `btw_session` | `POST /api/auth/login` (a signed challenge) | `BTW_SESSION_SECRET` (env, as Go), else `<data>/session.secret` (hex, 0600) | `b64url(payload).b64url(HMAC-SHA256(key, "btw-session-v1\n" ‖ payload))`, payload `{"u","e"}`, `e` not passed, `u` a valid uid |
| `Authorization: Bearer btw_…` | `POST /api/auth/token` | `<data>/tokens.json` | `hex(sha256(token))` is a record's `hash` |
| `Authorization: BtwDevice <device>.<ts>.<sig>` | `POST /api/pair/claim` (the phone's QR pairing) | `<data>/devices.json` (public keys), `<data>/site.json` | Ed25519 over the `btw-pair/2 request` text (site id), else `btw-pair/1` under each accepted host; ts within ±2 min; each signature used once |

What is shared, and how:

- **The cookie key is a shared secret, read-only for btwserve.** The Go server makes `session.secret` on its first
  start. btwserve never makes one. Without it (and without `BTW_SESSION_SECRET`) every playlist route answers
  `503 unavailable`, so a misconfigured btwserve cannot sign everybody out by making a key of its own. Both
  processes run with the same `-data` directory and the same env file (`~/.env-services/btw-bitwrap`), so a
  `BTW_SESSION_SECRET` set there reaches both. Rotating the key signs everybody out of both at once.
- **tokens.json and devices.json are shared state, read-only for btwserve.** They are re-read when their size or
  mtime changes (Go replaces them by rename), so a token revoked on Go, or a phone unpaired, is refused by btwserve
  on its next request. A cookie cannot be revoked in Go either: it is good until its `e` (7 days).
- **Nothing secret is logged.** btwserve logs no request headers, cookies, tokens or bodies. Account files are named
  by a hash of the uid. The share-link lookup's path holds the token, so its nginx block turns the access log off.
- Accepted hosts (Go's `acceptedHosts()`): the `-public-url` host, `-alt-origins`, `-legacy-hosts` (default
  `btw.bitwrap.io`). btwserve takes the same flags, so a phone paired under v1 (host-bound) keeps working.
- Ed25519 is checked with `verify_strict` (it refuses small-order keys and non-canonical signatures). Go's
  `ed25519.Verify` is more lenient. An honest phone's signature passes both.
- Parity with Go is pinned by tests, not by reading: a cookie minted by Go's `makeCookieValue` checks in Rust byte for
  byte, `btwsite/testdata/pair/vectors{,-v2}.json` verify in Rust, and `crates/btwserve/bench/playlists_go_session.py`
  runs both servers on one data dir. It signs in on Go, then uses the cookie and a minted token on btwserve, revokes
  the token on Go, and expects 401 from btwserve. It passed on 2026-11-19.

### Same-origin and CSRF (as Go's `crossSite`, the 2026-10-09 audit conventions)

- Every route except the share link refuses a request a browser started from another site: an `Origin` that is not
  the request's own host or one of the accepted hosts (`null` included), or, with no Origin,
  `Sec-Fetch-Site: cross-site|same-site` → `403 cross_site`. curl, the phone and the desktop app send neither and pass.
- A write with a body must be `Content-Type: application/json` (415 otherwise). A cross-site form cannot send that
  without a CORS preflight, and btwserve answers no preflight for these routes.
- No CORS on account routes. The share link answers `Access-Control-Allow-Origin: *` without credentials (the cookie is
  never read there) and `Referrer-Policy: no-referrer`.
- Every answer is `Cache-Control: no-store`, `Vary: Cookie, Authorization`, with the site's security headers (CSP,
  nosniff, `X-Frame-Options: DENY`, HSTS) from btwserve's shared header layer.
- btwserve binds `127.0.0.1:18098`. It needs no ufw rule (pflow.dev host ops, 2026-10-09: app ports are loopback-only,
  behind nginx).

### Endpoints (JSON; errors are Go's `{"error":{"code","message","retry_after"?}}`)

| method and path | body | answer |
|---|---|---|
| `GET /api/playlists` | | `{account, playlists:[Playlist + count, share_url?], limits}` |
| `POST /api/playlists` | `{name, items?, visibility?}` | 201, the playlist, `Location`, `ETag` |
| `GET /api/playlists/{id}` | | the playlist; `If-None-Match` → 304 |
| `PUT /api/playlists/{id}` | `{name, items, visibility?}` (the whole list: what sync sends) | the playlist |
| `PATCH /api/playlists/{id}` | `{name?, visibility?}` | the playlist |
| `DELETE /api/playlists/{id}` | | `{deleted: id}` |
| `POST /api/playlists/{id}/items` | `{cid, title?, note?, id?, position?}` | the playlist |
| `DELETE /api/playlists/{id}/items/{item}` | | the playlist |
| `POST /api/playlists/{id}/items/{item}/move` | `{to: index}` | the playlist |
| `POST /api/playlists/{id}/share` | `{rotate?: true}` | the playlist, `visibility: link`, `share_token`, `share_url` |
| `DELETE /api/playlists/{id}/share` | | the playlist, `visibility: private`, no token |
| `GET /api/playlists/p/{token}` | | `{name, count, items:[{cid, title?}]}`: read-only, anonymous |

- **Optimistic concurrency.** Every write takes `If-Match: "<version>"` (or `*`). It is optional, and the web page
  and the apps always send it. A stale one is `409 conflict`, with the server's copy as `playlist` and its `ETag`.
- **Ownership.** One account's playlists are one file, and every lookup is inside the caller's file. Another
  account's id is `404 not_found`, the same answer as an id that never existed.
- **The share link** shows the list's name and its items' CIDs and titles. It never shows the owner, the account's
  other lists, notes, item ids or the playlist id. A token is 128 random bits. "New link" (`rotate`) ends the old one,
  and "stop sharing" ends it. The page's link is `https://beatscript.app/#playlist=<token>`: the token is in the
  fragment, so it is not sent with the page request.
- **Limits** (flags, per account unless said): 100 playlists (`-playlists-max`), 500 items each
  (`-playlists-max-items`), 512 KiB account file (`-playlists-account-kb`; 413 `too_large`), 256 MiB over every
  account (`-playlists-total-mb`; 507 `storage_full`), 60 writes/min (`-playlists-writes-min`), 300 requests/min
  (`-playlists-requests-min`, and twice that per address), 120 link lookups/min per address
  (`-playlists-resolve-min`). Over a rate is 429 with `Retry-After`. Request bodies are capped at the account-file size.

### Storage: one JSON file per account

`<data>/playlists/<hex(sha256("btw-playlists-v1\n" ‖ uid))[:32]>.json` (0600), written to a temp file, fsynced, renamed,
directory fsynced. Why not SQLite:

- Every operation is "read or replace one account's playlists", which is one small file (≤ 512 KiB).
- The Go server keeps its state the same way (`tokens.json`, `devices.json`, `programs/*.json`), so both servers'
  data is backed up, inspected and restored alike.
- Deleting an account's playlists (`/delete-account`) is deleting one file.
- No C dependency: rusqlite bundles SQLite's C, and btwserve builds without a C toolchain.

What a database would add is concurrency across processes and queries across accounts, and neither is needed. Only
btwserve writes these files. Writes for one account are serialised by a per-account lock. The one cross-account
lookup (share token → playlist) is an in-memory index rebuilt from the files at start. A file that does not parse
is reported and left alone, never overwritten.

Back up `<data>/playlists/` with the rest of `-data`. The privacy page and `/delete-account` will need a line about
playlists (today they cover programs, tokens and devices).

### The client contract (web, Android, desktop)

The web page implements it in `btwsite/web/js/playlists-store.js` (the store and the sync) and `playlists.js` (the
panel), on branch `feat/playlists`. The Android app (beatscript-app, `se.vevr.djandroid`) and the desktop app follow
the same rules:

1. **Offline first.** Keep the lists locally. Every edit is local first and sent later. A list made signed out has no
   owner. The first account that signs in on that device adopts it and sends it (`POST` with its items and the item
   ids made locally).
2. **Sync** on sign-in, when the app comes to the foreground, and about a second after a local edit:
   `GET /api/playlists`. Then, per local list:
   - deleted here → `DELETE`;
   - never sent → `POST`;
   - changed since its base (the server copy it last matched) → three-way merge with the server's copy, then
     `PUT … If-Match: "<server version>"`. On 409, merge again with the copy in the answer (up to 3 times);
   - unchanged → take the server's copy.
   A list the server no longer has is dropped, unless it changed locally (then it is sent again as a new list). Server
   lists the device does not have are added. Any network or 5xx failure changes nothing locally. A 404 on
   `GET /api/playlists` means "this server has no playlists": stay local and do not ask again until restart.
3. **The merge is by item id**, against the base. A removal on either side wins. An addition on either side is kept:
   one added locally goes after the item before it locally, and one added on the server goes before the item after it
   there (so one appended there stays last). A title or note changed locally wins only if it changed locally, and the
   name likewise. The order is the server's, unless only the local side reordered. Reference implementation and
   cases: `mergeItems` in `playlists-store.js` and `btwsite/test/playlists.mjs`.
4. **Playing** a list means fetching each `GET /api/programs/<cid>` and recomputing the CID from the text before
   playing (as for short links). When a track ends, go to the next one.
5. **Auth on the phone is the pairing.** Sign every request as for `PUT /api/shares`: `Authorization: BtwDevice
   <device>.<ts>.<sig>` over the `btw-pair/2 request` text, with the body's SHA-256 (PAIRING.md "What is signed"). The
   list belongs to the account that paired the phone. Nothing new is stored on the phone. A `410 unpaired` means
   forget the pairing, as today. The desktop app uses a bearer token from the page's "MCP token" button, or the
   phone's pairing, until it has a sign-in of its own.
6. A shared link is `https://<site>/#playlist=<token>`. Any client reads it with `GET /api/playlists/p/<token>` (no
   credentials) and may offer "save a copy" (a new local list).

Where it hooks into beatscript-app (on gir, `~/Workspace/beatscript-app`, d00c7df): the signed transport is
`app/src/network/java/se/vevr/djandroid/btw/BtwPairingImpl.kt`, `signed(method, o, h, d, s, path, body)`
and `http(...)`, which `shareShort()` (`PUT /api/shares`) and `composeProgram()` already use. A `BtwPlaylists`
interface in `app/src/main/.../btw/` gets a network-flavour implementation over those two functions and an
offline-flavour stub, in the same way as `BtwPairing`. Local programs are `ProgramStore.kt`, and local lists would
be a sibling store. The phone's origin can still be `https://btw.bitwrap.io` (phones paired before the move), so the
nginx block goes on that vhost too.

### nginx (pflow.dev; not applied)

Add to the `beatscript.app` server block (`btwsite/deploy/nginx/beatscript.app.conf`) **and** to the `btw.bitwrap.io`
one that still proxies `/api/` (`btw.bitwrap.io.redirect.conf`), beside `location /api/render/`. Prefix matching
picks the longest prefix, so they win over `location /api/` wherever they are placed:

```nginx
    # Playlists: btwserve (Rust) on :18098. Rollback: delete these two blocks (the Go server answers 404,
    # and the page keeps playlists in the browser).
    location /api/playlists/p/ {
        access_log off;                       # the path is a share token
        limit_req zone=api burst=30 nodelay;
        proxy_pass http://127.0.0.1:18098;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 30s;
    }
    location /api/playlists {
        limit_req zone=api burst=30 nodelay;
        client_max_body_size 512k;            # a whole list on PUT (the server caps it at the account-file size)
        proxy_pass http://127.0.0.1:18098;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 30s;
    }
```

`location /api/playlists` (no trailing slash) also matches the bare `/api/playlists` list route. Check with
`sudo nginx -t`, then `sudo systemctl reload nginx`. The sites-available tree is a private git repo: commit it there.

### Deploy steps (recommended order; none done)

1. Land `feat/btwserve-playlists` (djrust-vevr-se) onto `plan/rust-render-server`, and `docs/rust-server-playlists`
   onto `plan/rust-server`. Land `feat/playlists` (beats-bitwrap-io) into `fix/compose-current`, or main, after the
   page review. The page change is safe to ship first: without the nginx block it stays local and asks the server
   once per page load.
2. Build btwserve as P1 item 3 says (the `btwd` docker build's `-p btwserve` twin) and copy it to pflow.dev.
3. Run it as service `btw-rust` (P1 item 4): the same env file as `btw-bitwrap` (so `BTW_SESSION_SECRET`, if set, is
   the same), `-data ./data` (the Go server's), `-public-url https://beatscript.app`, `-legacy-hosts btw.bitwrap.io`.
   Check: `curl -s 127.0.0.1:18098/api/playlists` is a 401 JSON (not 503: 503 means it cannot see the session key).
4. Add the two nginx blocks to both vhosts, `nginx -t`, reload.
5. Smoke on the live site: sign in, make a list, add a track, reload (it syncs back), share, open the link in a
   private window, then `curl -H 'Origin: https://evil.example' -X POST https://beatscript.app/api/playlists` → 403.
6. Then the phone and desktop clients, against the contract above.
