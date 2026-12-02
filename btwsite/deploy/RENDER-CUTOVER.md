# Moving `/api/render/` from the Go server to btwserve

Prepared, not done. Every step on pflow.dev below needs Matt's go-ahead: nothing here has been started, and nginx
has not been touched. The server is `crates/btwserve` in the private `stackdump/djrust-vevr-se` (branch
`val/render-cutover-877941d9`). The plan it belongs to is `docs/RUST-SERVER.md` (phase 1). The benchmark is
`docs/RENDER-BENCH.md` in djrust-vevr-se.

Files in this directory:

| file | what it is |
|---|---|
| `console-app-btw-rust.yaml` | draft console manifest + the two `~/services` lines for service `btw-rust` on 127.0.0.1:18098 |
| `btw-rust.service` | the same process as a systemd unit, with a kernel memory and CPU ceiling (`MemoryMax`, `CPUWeight`) |
| `nginx/btw-render-upstream.conf` | `/etc/nginx/conf.d/`: the two upstreams and the one-line switch `$btw_render` |
| `nginx/beatscript.app.conf`, `nginx/btw.bitwrap.io.redirect.conf` | their `location /api/render/` now say `proxy_pass http://$btw_render;` (nothing else changed) |

## What is the same and what is not

The parity diff (`crates/btwserve/bench/parity.py run` in djrust-vevr-se) sends every request to both servers and
compares status, every header as written (order and case; `Date` aside) and the body. Corpus: every program in the
live store (33, copied read-only from pflow.dev on 2026-11-19), three refusal fixtures (too long, restricted), the
site's 8 examples, the route's own errors, CORS and share links. **WAV is byte-identical** (streamed and cached), and so
are all the other answers (status JSON, HEAD, Range, If-None-Match / If-Match / If-Range, 416s, multipart ranges, the
404/400/422/429 bodies). The results are in RENDER-BENCH.md.

Differences that are on purpose:

- **Opus bytes.** btwserve renders at 48 kHz and encodes in-process (libopus 1.3.1, no ffmpeg); Go resamples 44.1 →
  48 kHz in ffmpeg and encodes with the system libopus. The bytes and sizes differ, the headers do not (Content-Length
  aside). btwserve's Opus is reproducible: the streamed copy, the cached copy and a second render are the same bytes.
  Decoded, each is compared with the 48 kHz WAV of the same program (SNR in RENDER-BENCH.md).
- **The access log** (`data-rust/log/access-YYYYMMDD.jsonl`, Go's line format) leaves the packed program text out of
  `/api/render/<cid>.<packed>` paths (Go logs its first 200 bytes) and hashes the client address (Go hashes the TCP
  peer, which behind nginx is always 127.0.0.1).
- **Opus is always available.** Go probes ffmpeg once per process and, if that probe ever fails (a slow box, a
  missing ffmpeg), answers 503 `not_configured` for Opus until it restarts. btwserve has no ffmpeg to lose.
- **CPU scheduling.** Many renders at once share the cores earliest-deadline-first: the stream closest to running dry
  computes next, and a new render gets its first audio out at once even when all cores are busy. Go's renders are
  separate processes the kernel shares out evenly.

## 0. Build and copy the binary (valoper, then pflow.dev)

```bash
# valoper, in the djrust-vevr-se checkout at the branch to ship
BTWD_PKG=btwserve scripts/build-btwd-linux.sh            # Ubuntu 24.04 container: dist/btwserve-linux-x86_64 + .sha256
scp dist/btwserve-linux-x86_64 pflow.dev:Workspace/btw-bitwrap-io/btwsite/bin/btwserve
ssh pflow.dev 'cd ~/Workspace/btw-bitwrap-io && sha256sum btwsite/bin/btwserve'   # compare with dist/*.sha256
```

## 1. Shadow: start btwserve beside Go (nothing routes to it)

```bash
ssh pflow.dev
cd ~/Workspace/btw-bitwrap-io
umask 077; grep '^BTW_SESSION_SECRET=' ~/.env-services/btw-bitwrap > ~/.env-services/btw-rust   # the log key, nothing else
mkdir -p data-rust
cp ~/services ~/services.bak-$(date +%Y%m%d-%H%M)          # then add the two btw-rust lines from console-app-btw-rust.yaml
~/services restart btw-rust                                 # (or: sudo systemctl start btw-rust, with btw-rust.service)
curl -s http://127.0.0.1:18098/healthz                       # {"name":"btw","ok":true,"version":"dev"}
```

It reads `data/programs` (read-only: `-programs-readonly`), renders into `data-rust/render`, logs into `data-rust/log`.

## 2. Verify against live traffic before any listener reaches it

Two checks, both from pflow.dev, neither touching nginx:

1. **Replay what listeners asked for.** Every render in Go's cache is a program somebody played. `parity.py shadow`
   asks btwserve for each one (btwserve renders it, one at a time, reniced; the Go server only answers cache hits),
   checks the WAV bytes against Go's file, and diffs the cached answers (headers, HEAD, Range):

   ```bash
   # copy crates/btwserve/bench/parity.py to the host first (scp), then:
   python3 parity.py shadow --go 127.0.0.1:18097 --rs 127.0.0.1:18098 \
       --render-dir ~/Workspace/btw-bitwrap-io/data/render --sleep 5 --out ~/shadow-$(date +%Y%m%d).json
   ```

   Pass: every WAV identical, every cached answer identical (Opus: Content-Length aside). btwserve's per-address
   limit applies to the replay (it comes from 127.0.0.1): restart it with `-render-ip-hour 100000` for the replay
   and back to 30 after.
2. **Watch it run.** `ps -o rss,pcpu -C btwserve`, `curl -s 127.0.0.1:18098/api/render/<cid>/status`, and
   `data-rust/log/access-*.jsonl` (no addresses, no program text in it). A replay of the whole cache is the load test
   of the box itself: if RSS stays under the unit's `MemoryHigh` and the Go server's own latency does not move, the
   sizing holds.

Why not nginx `mirror`: a mirrored `/api/render/` request is a second full render (the 2 vCPUs would do every render
twice), and nginx holds the client connection until the mirror subrequest finishes. The replay gives the same
evidence at btwserve's cost alone. A **canary** is the live step instead (3a).

## 3. The flip (one line), and the rollback (one line)

Once, before the flip (no behaviour change: both point at Go):

```bash
sudo cp btwsite/deploy/nginx/btw-render-upstream.conf /etc/nginx/conf.d/      # map default = btw_render_go
# in /etc/nginx/sites-available/{beatscript.app,btw.bitwrap.io.redirect}: location /api/render/ ->
#     proxy_pass http://$btw_render;          (the repo's copies of both vhosts already say this)
sudo nginx -t && sudo systemctl reload nginx
cd /etc/nginx/sites-available && sudo git commit -am "render route via \$btw_render (still Go)"
```

3a. Canary (optional): in `/etc/nginx/conf.d/btw-render-upstream.conf`, swap the `map` for the commented
`split_clients` block (5% of addresses to Rust), `nginx -t`, reload. Watch a day: `X-Btw-Cache` mix, 5xx in the
access logs, the status route.

3b. **Flip**: `default btw_render_go;` → `default btw_render_rust;`, then `sudo nginx -t && sudo systemctl reload nginx`.
At the same time, restart btw-rust without `-programs-readonly` (it now stores `<cid>.<packed>` programs as Go did) and
with `-render-concurrency` raised to the ceiling measured for the box (RENDER-BENCH.md; on pflow.dev memory, not CPU,
sets it). Optional warm cache: `cp -al data/render/*.{wav,opus,meta} data-rust/render/` (hard links: no copy; Go
never truncates a finished file) before the flip.

**Rollback**: `default btw_render_rust;` → `default btw_render_go;`, `sudo nginx -t && sudo systemctl reload nginx`.
Streams already playing finish where they started; new ones go to Go. Go kept running the whole time and still has its
own cache. Nothing on disk needs undoing: the programs btwserve stored after the flip are in Go's format.

## 4. After a quiet week

Lower Go's `-render-concurrency` to 1 (it serves nothing on this route), keep it for rollback a while longer, then
drop the route from Go in phase 8 of RUST-SERVER.md. btwd and ffmpeg leave the render path for good.
