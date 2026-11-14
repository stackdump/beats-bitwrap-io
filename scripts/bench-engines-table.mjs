#!/usr/bin/env node
// Summarise a bench-engines.mjs --json file as markdown tables (median over reps).
//   node scripts/bench-engines-table.mjs bench.json
import { readFileSync } from 'node:fs';

const r = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const med = (xs) => { const v = xs.filter(x => typeof x === 'number' && isFinite(x)).sort((a, b) => a - b); return v.length ? v[Math.floor((v.length - 1) / 2)] : null; };
const f = (x, d = 1) => x == null ? '—' : Number(x).toFixed(d);
const CFG = ['tone', 'tone-bypass', 'tone-dry', 'djrust'];
const genres = [...new Set(r.live.map(x => x.genre))];

const cols = [
    ['main busy %', x => x.mainBusyPct],
    ['audio thread %', x => x.rendererAudioPct],
    ['renderer total %', x => x.rendererTotalPct],
    ['all Chrome %', x => x.chromeTotalPct],
    ['underrun %', x => x.playout?.underrunPct, 2],
    ['underrun events', x => x.playout?.underrunEvents, 0],
    ['heap MB', x => x.heapMB],
    ['renderer PSS MB', x => x.pssMB, 0],
    ['play→sound ms', x => x.firstSoundMs, 0],
];

console.log(`Live, ${r.seconds}s steady-state window, median of reps; CPU as % of one core.\n`);
for (const g of genres) {
    console.log(`**${g}**\n`);
    console.log('| config | ' + cols.map(c => c[0]).join(' | ') + ' |');
    console.log('|---|' + cols.map(() => '---:').join('|') + '|');
    for (const c of CFG) {
        const rows = r.live.filter(x => x.genre === g && x.cfg === c && !x.error);
        if (!rows.length) continue;
        console.log(`| ${c} | ` + cols.map(([, get, d]) => f(med(rows.map(get)), d ?? 1)).join(' | ') + ' |');
    }
    console.log();
}
console.log('**All genres (median across every run)**\n');
console.log('| config | ' + cols.map(c => c[0]).join(' | ') + ' |');
console.log('|---|' + cols.map(() => '---:').join('|') + '|');
for (const c of CFG) {
    const rows = r.live.filter(x => x.cfg === c && !x.error);
    if (rows.length) console.log(`| ${c} | ` + cols.map(([, get, d]) => f(med(rows.map(get)), d ?? 1)).join(' | ') + ' |');
}
const errs = r.live.filter(x => x.error || x.err);
if (errs.length) console.log('\nerrors: ' + errs.map(x => `${x.cfg}/${x.genre}: ${x.error || x.err}`).join('; '));

if (r.offline?.length) {
    console.log(`\nOffline render, ${r.offline[0].seconds}s of audio at 48 kHz, × realtime (higher is better):\n`);
    console.log('| genre | notes/s | tone full | tone dry | djrust worklet | djrust DSP only | JS wave DSP only |');
    console.log('|---|---:|---:|---:|---:|---:|---:|');
    for (const o of r.offline) {
        const x = (k) => o[k]?.error ? 'err' : f(o[k]?.x);
        console.log(`| ${o.genre} | ${f(o.notesPerSec)} | ${x('toneFull')} | ${x('toneDry')} | ${x('djrust')} | ${x('djrustDsp')} | ${x('waveDsp')} |`);
    }
}
