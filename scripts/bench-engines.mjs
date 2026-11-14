#!/usr/bin/env node
//
// CPU-efficiency benchmark: Tone.js (default engine) vs djrust WASM (?engine=djrust).
// Headless Chrome over raw CDP (no npm), same approach as test-djrust-browser.mjs.
//
//   make djrust-wasm            # or copy a built public/djrust/djwasm.wasm in
//   ./beats-bitwrap-io -addr :18097 -public public -data /tmp/bench-data &
//   node scripts/bench-engines.mjs [http://localhost:18097] [--seconds 20] [--genres techno,dnb]
//                                  [--reps 1] [--offline-seconds 20] [--json out.json]
//
// Live configs (each a fresh page load, same genre/seed):
//   tone         default engine, full master FX chain
//   tone-bypass  default engine with the studio's FX "Bypass" button pressed (wet sends to 0;
//                the master chain still runs — this is what a user gets)
//   tone-dry     bypass + Tone's master chain unhooked (instruments → master volume → out);
//                the fair DSP-vs-DSP comparison, since djrust has no FX chain or macros yet
//   djrust       ?engine=djrust (worklet is clock + sound; Tone master unhooked by wave.js)
//
// Per live run it measures, over a `--seconds` window of steady playback:
//   - main-thread busy time: CDP Performance.getMetrics TaskDuration delta (renderer main thread)
//   - per-thread CPU from /proc/<pid>/task/*/stat of the renderer(s): main, workers, audio thread
//   - audio glitches: AudioContext.playbackStats underrun duration/events (native context),
//     plus the audio clock's drift against wall time
//   - memory: JS heap (main isolate) and renderer RSS / PSS
//   - startup: page load → project ready, and play → first non-silent sample at the destination
//
// Offline (in-page, OfflineAudioContext, as fast as the CPU goes) for each genre:
//   tone-full / tone-dry (instruments driven by the same executor's note events) vs djrust worklet,
//   plus the engines' DSP alone on the main thread (djrust wasm process loop; JS wave runner).
//
// /proc reads mean this is Linux-only.

import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const HOST = args.find(a => /^https?:/.test(a)) || 'http://localhost:18097';
const SECONDS = Number(opt('seconds', 20));
const OFFLINE_SECONDS = Number(opt('offline-seconds', 20));
const REPS = Number(opt('reps', 1));
const SEED = Number(opt('seed', 42));
const GENRES = opt('genres', 'techno,ambient,dnb,speedcore,jazz').split(',');
const CONFIGS = opt('configs', 'tone,tone-bypass,tone-dry,djrust').split(',');
const JSON_OUT = opt('json', null);
const SKIP_OFFLINE = args.includes('--no-offline');
const SKIP_LIVE = args.includes('--no-live');
const PORT = 9351;
const CHROME = process.env.CHROME || 'google-chrome';
const here = dirname(fileURLToPath(import.meta.url));
if (!existsSync(join(here, '..', 'public', 'djrust', 'djwasm.wasm'))) {
    console.error('no public/djrust/djwasm.wasm: make djrust-wasm'); process.exit(2);
}
const CLK = 100; // USER_HZ for /proc/*/stat utime+stime
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const chrome = spawn(CHROME, [
    '--headless=new', `--remote-debugging-port=${PORT}`, '--no-first-run', '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required', '--mute-audio',
    '--user-data-dir=/tmp/bench-engines-profile', 'about:blank',
], { stdio: 'ignore' });

// ---- CDP -----------------------------------------------------------------------------------
async function cdpTarget() {
    for (let i = 0; i < 50; i++) {
        try {
            const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
            const page = list.find(t => t.type === 'page');
            if (page) return page.webSocketDebuggerUrl;
        } catch {}
        await sleep(200);
    }
    throw new Error('chrome did not come up');
}

function connect(url) {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    const logs = [];
    ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
        else if (m.method === 'Runtime.consoleAPICalled' && /warn|error/.test(m.params.type)) logs.push(m.params.args.map(a => a.value ?? a.description).join(' '));
        else if (m.method === 'Runtime.exceptionThrown') logs.push('EXC ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
    };
    const send = (method, params = {}) => new Promise((res) => {
        const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params }));
    });
    const evaluate = async (expr) => {
        const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
        if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text || 'eval failed');
        return r.result?.result?.value;
    };
    return new Promise(res => { ws.onopen = () => res({ send, evaluate, logs, close: () => ws.close() }); });
}

// ---- /proc ---------------------------------------------------------------------------------
function chromePids() {
    // Every descendant of the chrome we spawned.
    const kids = new Map();
    for (const d of readdirSync('/proc')) {
        if (!/^\d+$/.test(d)) continue;
        try {
            const st = readFileSync(`/proc/${d}/stat`, 'utf8');
            const ppid = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
            if (!kids.has(ppid)) kids.set(ppid, []);
            kids.get(ppid).push(Number(d));
        } catch {}
    }
    const out = [], stack = [chrome.pid];
    while (stack.length) { const p = stack.pop(); out.push(p); stack.push(...(kids.get(p) || [])); }
    return out;
}
function procType(pid) {
    try {
        // Chrome rewrites its argv (setproctitle), so args may be space- rather than NUL-separated.
        const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split(/[\0 ]/);
        const t = cmd.find(a => a.startsWith('--type='));
        const sub = cmd.find(a => a.startsWith('--utility-sub-type='));
        return t ? t.slice(7) + (sub ? ':' + sub.split('=')[1].split('.').pop() : '') : 'browser';
    } catch { return '?'; }
}
// {`${type}/${threadName}`: ticks} summed over all chrome processes' threads.
function threadTicks() {
    const acc = {};
    for (const pid of chromePids()) {
        const type = procType(pid);
        let tids = [];
        try { tids = readdirSync(`/proc/${pid}/task`); } catch { continue; }
        for (const tid of tids) {
            try {
                const st = readFileSync(`/proc/${pid}/task/${tid}/stat`, 'utf8');
                const name = st.slice(st.indexOf('(') + 1, st.lastIndexOf(')')).replace(/\d+$/, '#');
                const f = st.slice(st.lastIndexOf(')') + 2).split(' ');
                const ticks = Number(f[11]) + Number(f[12]);
                const k = `${type}/${name}`;
                acc[k] = (acc[k] || 0) + ticks;
            } catch {}
        }
    }
    return acc;
}
function rendererMem() {
    let rss = 0, pss = 0;
    for (const pid of chromePids()) {
        if (procType(pid) !== 'renderer') continue;
        try {
            const r = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
            rss += Number(/^Rss:\s+(\d+)/m.exec(r)?.[1] || 0);
            pss += Number(/^Pss:\s+(\d+)/m.exec(r)?.[1] || 0);
        } catch {}
    }
    return { rssMB: +(rss / 1024).toFixed(1), pssMB: +(pss / 1024).toFixed(1) };
}
const diffTicks = (a, b) => {
    const out = {};
    for (const k of Object.keys(b)) { const d = b[k] - (a[k] || 0); if (d > 0) out[k] = d; }
    return out;
};

// ---- page instrumentation -----------------------------------------------------------------
// Installed before any page script: every native connect() into an AudioDestinationNode also
// feeds a per-context AnalyserNode, so "first sound" is measured at the real output whatever
// path the engine takes (Tone's destination, the djrust master gain, …).
const TAP = `(() => {
  const orig = AudioNode.prototype.connect;
  const taps = new WeakMap();
  window.__tap = (ctx) => {
    let a = taps.get(ctx);
    if (!a) { a = new AnalyserNode(ctx, { fftSize: 2048 }); taps.set(ctx, a); window.__tapNode = a; }
    return a;
  };
  AudioNode.prototype.connect = function (dest, ...rest) {
    const r = orig.call(this, dest, ...rest);
    try { if (dest instanceof AudioDestinationNode && !(this instanceof AnalyserNode)) { window.__nativeCtx = dest.context; orig.call(this, window.__tap(dest.context)); } } catch {}
    return r;
  };
  window.__firstSound = null;
  window.__watchSound = (t0) => {
    window.__playT0 = t0; window.__firstSound = null;
    const buf = new Float32Array(2048);
    const iv = setInterval(() => {
      const a = window.__tapNode; if (!a) return;
      a.getFloatTimeDomainData(buf);
      for (let i = 0; i < buf.length; i++) if (Math.abs(buf[i]) > 1e-3) {
        // the buffer holds the most recent 2048 frames; sample i was (2048 - i) frames ago
        const ago = (buf.length - i) / a.context.sampleRate * 1000;
        window.__firstSound = performance.now() - ago - t0; clearInterval(iv); return;
      }
    }, 5);
    setTimeout(() => clearInterval(iv), 20000);
  };
})();`;

const READY = `(() => { const el = document.querySelector('petri-note'); return !!(el && el._project && Object.keys(el._project.nets||{}).length); })()`;

function query(cfg, genre) {
    return `${cfg === 'djrust' ? 'engine=djrust&' : ''}genre=${genre}&seed=${SEED}`;
}

async function metrics(cdp) {
    const r = await cdp.send('Performance.getMetrics');
    return Object.fromEntries((r.result?.metrics || []).map(m => [m.name, m.value]));
}

async function liveRun(cdp, cfg, genre) {
    cdp.logs.length = 0;
    const tNav = Date.now();
    await cdp.send('Page.navigate', { url: `${HOST}/?${query(cfg, genre)}` });
    let ready = false;
    for (let i = 0; i < 150 && !ready; i++) { await sleep(100); ready = await cdp.evaluate(READY).catch(() => false); }
    const loadToReadyMs = Date.now() - tNav;
    if (!ready) return { cfg, genre, error: 'project never loaded' };
    await sleep(1500); // let the boot path settle

    const setup = await cdp.evaluate(`(async () => {
        const el = document.querySelector('petri-note');
        const { toneEngine } = await import('/audio/tone-engine.js');
        window.__toneNotes = 0;
        const orig = toneEngine.playNote.bind(toneEngine);
        toneEngine.playNote = (...a) => { window.__toneNotes++; return orig(...a); };
        await el._ensureToneStarted();
        const cfg = ${JSON.stringify(cfg)};
        if (cfg === 'tone-bypass' || cfg === 'tone-dry') {
            const b = el.querySelector('.pn-fx-bypass');
            if (b && !el._fxBypassed) b.click();
        }
        if (cfg === 'tone-dry') {
            // instruments → master volume → out; the master chain (hp/lp, phaser, crusher, pitch
            // shift, compressor) is no longer pulled by the audio thread.
            try { toneEngine._masterVolume.disconnect(); } catch {}
            toneEngine._masterVolume.toDestination();
            try { toneEngine._masterComp.disconnect(); } catch {}
        }
        const t0 = performance.now();
        window.__watchSound(t0);
        if (!el._playing) el._togglePlay();
        return { bypassed: !!el._fxBypassed, nets: Object.keys(el._project.nets).length };
    })()`);

    // Warm up: let the engine reach steady state (djrust compiles + adds the worklet on first play).
    await sleep(3000);
    const before = await cdp.evaluate(`(() => {
        const ctx = window.__nativeCtx || window.Tone.getContext().rawContext;
        const n = window.__nativeCtx, st = n && n.playbackStats;
        const ps = st ? { ud: st.underrunDuration, ue: st.underrunEvents, td: st.totalDuration, lat: st.averageLatency } : null;
        return { audioT: ctx.currentTime, wall: performance.now(), ps, tick: document.querySelector('petri-note')._tick, notes: window.__toneNotes };
    })()`);
    const m0 = await metrics(cdp);
    const t0 = threadTicks();
    const w0 = Date.now();
    await sleep(SECONDS * 1000);
    const t1 = threadTicks();
    const wallS = (Date.now() - w0) / 1000;
    const m1 = await metrics(cdp);
    const mem = rendererMem();
    const after = await cdp.evaluate(`(() => {
        const el = document.querySelector('petri-note');
        const ctx = window.__nativeCtx || window.Tone.getContext().rawContext;
        const n = window.__nativeCtx, st = n && n.playbackStats;
        const ps = st ? { ud: st.underrunDuration, ue: st.underrunEvents, td: st.totalDuration, lat: st.averageLatency } : null;
        return { audioT: ctx.currentTime, wall: performance.now(), ps, tick: el._tick, notes: window.__toneNotes,
          engine: el._engineName || 'tone', err: el._djrustError || null, firstSound: window.__firstSound,
          baseLatency: ctx.baseLatency, outputLatency: ctx.outputLatency, sampleRate: ctx.sampleRate };
    })()`);
    await cdp.evaluate(`(() => { const el = document.querySelector('petri-note'); if (el._playing) el._togglePlay(); })()`).catch(() => {});

    const d = diffTicks(t0, t1);
    const pct = (pred) => +(Object.entries(d).filter(([k]) => pred(k)).reduce((s, [, v]) => s + v, 0) / CLK / wallS * 100).toFixed(1);
    const isR = (k) => k.startsWith('renderer/');
    const threads = Object.fromEntries(Object.entries(d).sort((a, b) => b[1] - a[1]).slice(0, 8)
        .map(([k, v]) => [k, +(v / CLK / wallS * 100).toFixed(1)]));
    const audioWall = after.audioT - before.audioT;
    // AudioContext.playbackStats: underruns = output frames the device had to fill because the
    // audio thread missed its deadline (audible glitches). Durations are in seconds.
    const ps = after.ps && before.ps ? {
        underrunMs: +((after.ps.ud - before.ps.ud) * 1000).toFixed(1),
        underrunEvents: after.ps.ue - before.ps.ue,
        underrunPct: +((after.ps.ud - before.ps.ud) / Math.max(1e-9, after.ps.td - before.ps.td) * 100).toFixed(2),
        avgLatencyMs: +(after.ps.lat * 1000).toFixed(1),
    } : null;
    return {
        cfg, genre, engine: after.engine, err: after.err, bypassed: setup.bypassed,
        loadToReadyMs, firstSoundMs: after.firstSound == null ? null : Math.round(after.firstSound),
        // main thread: Chrome's own accounting of renderer-main task time
        mainBusyPct: +((m1.TaskDuration - m0.TaskDuration) / wallS * 100).toFixed(1),
        mainScriptPct: +((m1.ScriptDuration - m0.ScriptDuration) / wallS * 100).toFixed(1),
        // OS view, % of one core
        rendererMainPct: pct(k => k === 'renderer/chrome'), // the renderer main thread keeps the process name
        rendererWorkerPct: pct(k => isR(k) && /DedicatedWorker/.test(k)),
        rendererAudioPct: pct(k => isR(k) && /Audio|Worklet|RealtimeAudio/i.test(k)),
        rendererTotalPct: pct(isR),
        gpuPct: pct(k => k.startsWith('gpu-process/')),
        audioSvcPct: pct(k => /audio/i.test(k.split('/')[0])),
        chromeTotalPct: pct(() => true),
        threads,
        audioClockLagMs: Math.round((wallS - audioWall) * 1000), // >0: audio clock fell behind wall time
        playout: ps,
        heapMB: +(m1.JSHeapUsedSize / 1048576).toFixed(1),
        ...mem,
        ticks: after.tick - before.tick,
        toneNotesPerSec: +((after.notes - before.notes) / wallS).toFixed(1),
        errors: cdp.logs.filter(l => /EXC|error|exceeded|underrun/i.test(l)).slice(0, 3),
    };
}

// ---- offline -------------------------------------------------------------------------------
const OFFLINE = (genre, seconds) => `(async () => {
    const { composeProject } = await import('/wave-engine/offline.js');
    const { compileProject, tick } = await import('/wave-engine/net.js');
    const { WaveRunner } = await import('/wave-engine/runner.js');
    const { ToneEngine } = await import('/audio/tone-engine.js');
    const { createDjrustEngine } = await import('/djrust/node.js');
    const { instantiate } = await import('/djrust/loader.js');
    const seconds = ${seconds}, sr = 48000;
    const project = composeProject(${JSON.stringify(genre)}, ${SEED}, 'loop');

    // note events exactly as the wave executor fires them (bench-core.js noteEvents)
    const g = compileProject(project);
    const tickSec = 60 / (g.tempo * 4);
    const events = [];
    for (let k = 0; k < Math.floor(seconds / tickSec) && !g.stopRequested; k++) {
        tick(g, (net, t) => {
            const ch = net.bundle.bindings[net.transIds[t]].channel || net.bundle.track.channel;
            const steps = net.durSteps[t];
            events.push({ time: k * tickSec, channel: ch, note: net.note[t], velocity: net.vel[t],
                duration: steps > 0 ? steps * tickSec * 1000 : net.durMs[t] });
        });
    }
    const instruments = new Map();
    for (const net of g.nets) { if (net.bundle.role === 'control') continue; const tr = net.bundle.track;
        if (!instruments.has(tr.channel)) instruments.set(tr.channel, tr.instrument || 'piano'); }

    const peakOf = (buf) => { let p = 0; for (let c = 0; c < buf.numberOfChannels; c++) { const d = buf.getChannelData(c); for (let i = 0; i < d.length; i++) { const a = Math.abs(d[i]); if (a > p) p = a; } } return +p.toFixed(3); };
    const off = () => new OfflineAudioContext({ numberOfChannels: 2, length: Math.ceil(seconds * sr), sampleRate: sr });
    const T = window.Tone;
    const toneCase = async (dry) => {
        const raw = off(); const prev = T.getContext(); const ctx = new T.OfflineContext(raw); T.setContext(ctx);
        try {
            const t0 = performance.now();
            const eng = new ToneEngine(); eng._offline = true; await eng.init();
            if (dry) { try { eng._masterVolume.disconnect(); } catch {} eng._masterVolume.toDestination(); try { eng._masterComp.disconnect(); } catch {}
                eng.setReverbWet?.(0); eng.setDelayWet?.(0); }
            await Promise.all([...instruments].map(([ch, inst]) => eng.loadInstrument(ch, inst)));
            for (const ev of events) eng.playNote(ev, ev.time + 0.05);
            const buf = await ctx.render();
            return { ms: performance.now() - t0, peak: peakOf(buf) };
        } finally { T.setContext(prev); }
    };
    const out = { genre: ${JSON.stringify(genre)}, seconds, notesPerSec: +(events.length / seconds).toFixed(1),
        nets: g.nets.length, channels: instruments.size };
    const row = (r) => r && { ms: Math.round(r.ms), x: +(seconds * 1000 / r.ms).toFixed(1), peak: r.peak };
    const tryit = async (f) => { try { return row(await f()); } catch (e) { return { error: String(e && e.message || e) }; } };

    out.toneFull = await tryit(() => toneCase(false));
    out.toneDry = await tryit(() => toneCase(true));
    out.djrust = await tryit(async () => {
        const ctx = off(); const t0 = performance.now();
        await createDjrustEngine(ctx, null, { processorOptions: { project, play: true, quiet: true } });
        const buf = await ctx.startRendering();
        return { ms: performance.now() - t0, peak: peakOf(buf) };
    });
    // engine DSP alone on the main thread (no audio graph)
    out.djrustDsp = await tryit(async () => {
        const bytes = await (await fetch('/djrust/djwasm.wasm')).arrayBuffer();
        const dj = await instantiate(bytes); dj.init(sr); dj.load(JSON.stringify(project)); dj.play();
        const n = Math.ceil(seconds * sr / 128); const t0 = performance.now();
        for (let i = 0; i < n; i++) dj.process(128);
        return { ms: performance.now() - t0, peak: null };
    });
    out.waveDsp = await tryit(async () => {
        const r = new WaveRunner(sr); r.load(project); r.play();
        const L = new Float32Array(128), R = new Float32Array(128); const n = Math.ceil(seconds * sr / 128);
        const t0 = performance.now(); for (let i = 0; i < n; i++) r.process(L, R, 128);
        return { ms: performance.now() - t0, peak: null };
    });
    return out;
})()`;

// ---- main ----------------------------------------------------------------------------------
const results = { host: HOST, seconds: SECONDS, seed: SEED, at: new Date().toISOString(), live: [], offline: [] };
try {
    const cdp = await connect(await cdpTarget());
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Performance.enable', { timeDomain: 'threadTicks' });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: TAP });
    results.chrome = (await cdp.evaluate('navigator.userAgent')) || '';

    if (!SKIP_LIVE) {
        // warm the HTTP cache (Tone.js from the CDN, modules, wasm) so startup numbers compare
        await cdp.send('Page.navigate', { url: `${HOST}/?engine=djrust&genre=techno&seed=1` });
        for (let i = 0; i < 300 && !(await cdp.evaluate(READY).catch(() => false)); i++) await sleep(100);
        await cdp.evaluate(`fetch('/djrust/djwasm.wasm').then(r => r.arrayBuffer()).then(b => b.byteLength)`).catch(() => 0);
        for (let rep = 0; rep < REPS; rep++) for (const genre of GENRES) for (const cfg of CONFIGS) {
            const r = await liveRun(cdp, cfg, genre).catch(e => ({ cfg, genre, error: String(e.message || e) }));
            r.rep = rep;
            results.live.push(r);
            console.log('live', JSON.stringify(r));
        }
    }
    if (!SKIP_OFFLINE) {
        await cdp.send('Page.navigate', { url: `${HOST}/wave-engine/bench.html` });
        await sleep(3000);
        for (const genre of GENRES) {
            const r = await cdp.evaluate(OFFLINE(genre, OFFLINE_SECONDS)).catch(e => ({ genre, error: String(e.message || e) }));
            results.offline.push(r);
            console.log('offline', JSON.stringify(r));
        }
    }
    cdp.close();
} catch (err) {
    console.error(err);
    process.exitCode = 1;
} finally {
    chrome.kill();
}
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(results, null, 2));
