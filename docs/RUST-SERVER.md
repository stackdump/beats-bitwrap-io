# beatscript.app in Rust: survey and migration plan

Direction (Matt, 2026-11-19): everything moves to Rust. The Go server behind beatscript.app
(`cmd/btwsite` + `internal/btwsite/…`, about 15 500 lines without tests) is replaced by a Rust server, route by route,
with the Go and Rust servers running side by side behind nginx until the last route has moved. The render path
should be as efficient as possible.

Status: **phase 1 has a working prototype** (the render route), measured against the live Go route. It is not
deployed. The prototype is `crates/btwserve` on branch `plan/rust-render-server` of the private engine repo
`stackdump/djrust-vevr-se` (it links private crates, so it cannot live in this public repo; see Licensing).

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
- **The Rust server answers only what has moved**, and a JSON 404 for the rest, so a mis-routed request fails
  loudly instead of being half-served.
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
