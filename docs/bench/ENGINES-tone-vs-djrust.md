# Engine CPU benchmark: Tone.js vs djrust WASM (2026-11-14)

**Question:** which audio engine costs less CPU for the same track: the default Tone.js engine or the djrust WASM worklet (`?engine=djrust`)?

**Setup:** valoper (i7-4790, 4C/8T, 3.6 GHz). Load average was about 2 during the run, with an ffmpeg capture using about 90% of one core. Headless Chrome 157 with `--mute-audio`; the audio output still runs at real time. The djrust build is phase 1 (`djrust-default` @ 1a494b0, djwasm `0f8f11d80298`). Seed 42, loop project (no `structure`). Each config gets a fresh page load and 3 s of warm-up, then a 20 s measurement window. Every config was run twice per genre; tables show the median. Raw data is in `engines-2026-11-14.json`.

Reproduce:

```bash
./beats-bitwrap-io -addr :18097 -public public -data /tmp/bench-data &
node scripts/bench-engines.mjs http://localhost:18097 --reps 2 --json out.json
node scripts/bench-engines-table.mjs out.json
```

Configs:

- **tone**: the default engine with the full master FX chain.
- **tone-bypass**: the studio's *Bypass* button pressed. This sets the wet sends to 0, but the master chain still runs.
- **tone-dry**: bypass, plus Tone's master chain unhooked (instruments → master volume → out). This is the fair DSP-vs-DSP comparison, because djrust has no FX chain and no macros yet.
- **djrust**: `?engine=djrust`. The worklet is both the clock and the sound source; `wave.js` unhooks Tone's master chain.

Metrics:

- **CPU**: per-thread `/proc` ticks for every Chrome process, as % of one core.
  - "audio thread" is the renderer's `Realtime AudioWorklet` thread. Tone also renders there, because Tone registers worklets, which moves the whole graph onto that thread.
  - "main busy" is CDP `TaskDuration` for the renderer main thread.
- **Underruns**: the native `AudioContext.playbackStats` counters (`underrunDuration` / `underrunEvents`), i.e. output frames the device had to fill because the audio thread missed its deadline.
- **play→sound**: time from `_togglePlay()` to the first non-silent sample. It is measured by an AnalyserNode tapped onto every connect into the destination.

## Results

Live, 20s steady-state window, median of reps; CPU as % of one core.

**techno**

| config | main busy % | audio thread % | renderer total % | all Chrome % | underrun % | underrun events | heap MB | renderer PSS MB | play→sound ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| tone | 12.7 | 86.9 | 104.2 | 106.9 | 16.13 | 361 | 16.6 | 316 | 321 |
| tone-bypass | 13.6 | 93.8 | 112.5 | 117.3 | 33.36 | 867 | 28.0 | 286 | 321 |
| tone-dry | 8.3 | 72.0 | 84.4 | 87.2 | 0.48 | 9 | 14.1 | 380 | 301 |
| djrust | 11.1 | 12.7 | 31.3 | 37.9 | 0.00 | 0 | 9.4 | 373 | 74 |

**ambient**

| config | main busy % | audio thread % | renderer total % | all Chrome % | underrun % | underrun events | heap MB | renderer PSS MB | play→sound ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| tone | 16.4 | 88.5 | 110.9 | 113.9 | 31.66 | 759 | 16.5 | 364 | 319 |
| tone-bypass | 14.5 | 94.4 | 116.8 | 119.7 | 45.79 | 1541 | 16.4 | 372 | 329 |
| tone-dry | 8.4 | 73.6 | 87.0 | 89.6 | 4.67 | 92 | 15.2 | 384 | 299 |
| djrust | 10.2 | 10.8 | 27.3 | 33.0 | 0.00 | 0 | 9.5 | 357 | 84 |

**dnb**

| config | main busy % | audio thread % | renderer total % | all Chrome % | underrun % | underrun events | heap MB | renderer PSS MB | play→sound ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| tone | 13.8 | 85.5 | 105.1 | 107.8 | 11.27 | 238 | 22.8 | 376 | 319 |
| tone-bypass | 13.6 | 95.5 | 113.8 | 116.5 | 24.47 | 606 | 34.4 | 380 | 329 |
| tone-dry | 8.2 | 79.7 | 92.3 | 95.1 | 6.24 | 125 | 39.1 | 379 | 299 |
| djrust | 9.6 | 9.9 | 25.0 | 29.8 | 0.00 | 0 | 11.3 | 360 | 71 |

**speedcore**

| config | main busy % | audio thread % | renderer total % | all Chrome % | underrun % | underrun events | heap MB | renderer PSS MB | play→sound ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| tone | 14.1 | 94.4 | 113.1 | 116.0 | 28.20 | 735 | 19.3 | 323 | 324 |
| tone-bypass | 14.5 | 94.8 | 114.3 | 117.2 | 37.18 | 1095 | 23.2 | 346 | 321 |
| tone-dry | 8.7 | 78.8 | 91.9 | 94.7 | 9.64 | 196 | 30.9 | 378 | 301 |
| djrust | 10.7 | 11.8 | 29.4 | 35.7 | 0.00 | 0 | 7.9 | 340 | 139 |

**jazz**

| config | main busy % | audio thread % | renderer total % | all Chrome % | underrun % | underrun events | heap MB | renderer PSS MB | play→sound ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| tone | 15.8 | 93.2 | 114.6 | 117.3 | 20.19 | 474 | 15.3 | 375 | 319 |
| tone-bypass | 14.7 | 92.0 | 113.9 | 116.8 | 36.55 | 1044 | 23.4 | 285 | 324 |
| tone-dry | 8.5 | 78.3 | 91.1 | 93.6 | 7.65 | 156 | 32.5 | 349 | 299 |
| djrust | 10.5 | 11.8 | 29.1 | 35.1 | 0.00 | 0 | 12.5 | 332 | 109 |

**All genres (median across every run)**

| config | main busy % | audio thread % | renderer total % | all Chrome % | underrun % | underrun events | heap MB | renderer PSS MB | play→sound ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| tone | 15.0 | 93.4 | 113.1 | 116.0 | 31.66 | 759 | 22.8 | 375 | 324 |
| tone-bypass | 14.5 | 95.5 | 114.9 | 117.6 | 38.10 | 1095 | 27.1 | 380 | 324 |
| tone-dry | 8.5 | 79.7 | 92.3 | 95.1 | 9.64 | 196 | 31.8 | 384 | 301 |
| djrust | 10.7 | 11.9 | 30.1 | 36.3 | 0.00 | 0 | 11.3 | 373 | 118 |

Offline render, 20s of audio at 48 kHz, × realtime (higher is better):

| genre | notes/s | tone full | tone dry | djrust worklet | djrust DSP only | JS wave DSP only |
|---|---:|---:|---:|---:|---:|---:|
| techno | 17.1 | 1.5 | 1.9 | 38.4 | 52.2 | 49.1 |
| ambient | 5.5 | 1.9 | 2.9 | 36.7 | 45.4 | 44.2 |
| dnb | 26.4 | 1.2 | 1.8 | 43.8 | 58.3 | 48.1 |
| speedcore | 39.5 | 1.2 | 1.6 | 41.3 | 55.6 | 52.2 |
| jazz | 15.8 | 1.3 | 2.0 | 45.1 | 56.3 | 51.9 |

## Read

- **djrust uses far less CPU.** Its audio thread runs at about 12% of a core, against 80–95% for Tone in every config. It plays with **zero underruns** in every genre. Tone saturates the audio thread on this box: underruns are 11–32% of output time with full FX, and still 0.5–10% with the master chain removed. Across all Chrome processes, djrust uses about 36% of a core; Tone uses 95–118%.
- **The FX chain does not explain the gap.** The dry Tone path is still about 6.5× djrust's audio-thread cost. It is still 1.6–2.9× realtime offline, against djrust's 37–45×. Tone's per-note synth graph (PolySynth voices, envelopes, per-channel nodes) is the cost; the master chain adds about 15 points on top.
- **The Bypass button does not save CPU.** It was slightly worse than not pressing it in every genre. It zeroes the wet levels, but the convolver, delay and master chain all keep running. The extra cost is consistent across genres; the cause has not been investigated.
- **Main thread:** djrust is about 10–11% versus 13–16% for Tone with FX. The dry Tone path is lowest at about 8.5%, because no FX UI or meter work runs. The main-thread differences are small next to the audio-thread differences.
- **Memory:** the main-isolate JS heap is about half with djrust (≈11 MB vs 17–32 MB). Renderer PSS is the same for both engines within run-to-run noise (≈330–380 MB). The djrust wasm memory lives in the worklet isolate, so the main-heap figure does not include it.
- **Startup:** play→first sound is about 75–140 ms for djrust and about 300–330 ms for Tone. This holds even though djrust fetches, compiles and adds its worklet on the first play. The HTTP cache was warm, so these figures exclude download time.
- **Offline:** the djrust worklet renders 37–45× realtime, and its DSP alone (main-thread wasm loop) 45–58×. That is about the same as the JS wave engine's DSP (44–52×), so the WASM port has neither a speed win nor a speed loss there. Tone renders 1.2–1.9× with full FX and 1.6–2.9× dry.

**Caveats:**

- These are headless numbers on a 2014 desktop CPU with other load on the box. On a fast laptop Tone will not underrun. The ratios are the takeaway, not the absolute numbers.
- djrust plays a different, simpler sound. It has no FX chain, no macros, and its own synth voices instead of Tone's instruments, so this comparison measures cost, not like-for-like output.
- Offline Tone peaks are above 1.0 (≈4). That is the existing bench-core case-A setup, not a measurement error introduced here.
