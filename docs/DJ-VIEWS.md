# DJ views (branch: val/run-1f3f5897)

One page, three views, selected by `public/lib/views/router.js`:

| view | what | default when |
|---|---|---|
| `tracks` | the existing studio (`<petri-note>`), untouched | desktop; any `?cid=` link |
| `dj` | desktop DJ mix view: decks A/B + mixer | never default; `?view=dj` or the switcher |
| `handheld` | the Android handheld view (Deck A · Mix · Deck B tabs, swipe) | phone-sized coarse-pointer screens |

Order: `?view=` > saved choice (`localStorage pn-view`) > responsive default.

## Private bundle
The engine (djrust compiled to wasm, run in an AudioWorklet) and the DJ views live in a **private** repo,
`djweb-vevr-se`. They are **not** in this repo: `public/dj/` is gitignored and filled by
`scripts/install-dj-bundle.sh [path]` (default `../djweb-vevr-se`, builds it if `dist/` is missing).
Without the bundle the router is a no-op (it HEADs `/dj/dj-app.js`), so the site is the old studio.
Router contract: `import('/dj/dj-app.js').mount({root, view}) -> {unmount}`; stylesheet `/dj/dj.css`.
`make build` embeds `public/` — run the install script first if a DJ-enabled binary is wanted, and never
deploy such a binary to the public host.

## Test
`cd public && python3 -m http.server 18123`, then `/dj/smoke.html` (console `RESULT {...,"ok":true}`) or
`/?view=handheld&autostart&demo`. (`go` is not installed on gir, so the Go server was not used.)

## Open problems
1. **Compose blocks the audio.** Inline compose takes ~2.3 s (techno:42:standard) in the worklet, so the
   audio glitches/stalls during it. Fix: compose in a Web Worker (second wasm instance) and ship the
   prepared track across (needs a serializable `PreparedTrack`), or make compose incremental.
2. **Threads / COOP-COEP:** avoided by design (single-thread worklet). A threaded build
   (wasm-bindgen-rayon, SharedArrayBuffer) would need `Cross-Origin-Opener-Policy`/`Embedder-Policy`
   headers on every page, which breaks Beats' CDN/unpkg Tone.js and the share/QR flows unless reworked.
3. **MIDI:** `djhost` `midi` (midir) is not built. Use Web MIDI on the main thread, forward bytes to the
   worklet and into `Rig::route` (not exposed yet). Beats already has Web MIDI code in `lib/backend`.
4. **File access:** SoundFonts (`sf2`, rustysynth builds for wasm) and sample decks (`decode`) are off;
   only synth voices play. Needs File System Access / `<input type=file>` + IndexedDB, then bytes into
   the worklet. Mobile Safari has no File System Access API.
5. **Not ported UI:** vocoder, HEOS, TD-3, tricks/macros, auto-next, palettes, stage feed, auto-level;
   the facade exposes compose/play/param/crossfader/role only. The engine supports all of it; it is facade
   + UI work (djmobile `lib.rs` is the map).
6. Handheld view is a reimplementation in DOM of the Compose screens, not pixel parity; the desktop view
   is a layout of the same panels, not a port of the egui `djapp`.
7. Tracks and DJ audio are separate AudioContexts; switching view hides but doesn't stop the other.
8. Phone default only verified via emulation; `(pointer: coarse)` was not exercised on a real device.
   The switcher bar overlaps the studio header on small screens.
