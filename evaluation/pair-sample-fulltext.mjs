// Stratified pair sample for the full-text recalibration round.
// Uses the already-computed full-text (vecB) vectors for all 293 cohort
// articles — no provider calls. Output: ROWS array for the pair-review tool.
import { readFileSync } from 'node:fs';
import { inflateSync, inflateRawSync, gunzipSync } from 'node:zlib';
import { createRequire } from 'node:module';
const Database = createRequire('/app/package.json')('better-sqlite3');
import { embeddingText, embeddingCacheKey } from '/app/server-dist/semanticScoring.js';

// Mirror the pass-B key derivation exactly: compat title + raw content
// (cleaning and the 5,000-char cap happen inside embeddingText).
function htmlspecialcharsDecodeEntQuotes(text) {
  return text
    .replace(/&#x([0-9a-fA-F]+);?/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#([0-9]+);?/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}
const compatTitle = (t) => htmlspecialcharsDecodeEntQuotes(t).replace(/&/g, '\uFF06').replace(/</g, '\uFF1C').replace(/>/g, '\uFF1E').trim();

const unescapeBatch = (s) => s.replace(/\\(.)/gs, (_, c) => ({ n: '\n', t: '\t', r: '\r', '0': '\0', b: '\b', Z: '\x1a', '\\': '\\', '"': '"', "'": "'" }[c] ?? ('\\' + c)));
function decompressContent(buf) {
  if (!buf || !buf.length) return '';
  for (const fn of [inflateSync, inflateRawSync, gunzipSync]) {
    try { return fn(buf.subarray(4)).toString('utf8'); } catch { }
  }
  return buf.subarray(4).toString('utf8');
}
const hostFromUrl = (raw) => { try { return new URL(raw).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
const WIRE = /\b(dpa|DPAny|Reuters|AFP|AP\b|APA\b|SDA\b|Keystone)/;
const DE = /[\u00e4\u00f6\u00fc\u00c4\u00d6\u00dc\u00df]| der | die | das | und | ist | nicht | f\u00fcr | von | mit | dem /i;

const rows = [];
const seen = new Set();
for (const line of readFileSync('/tmp/cohort.tsv', 'utf8').split('\n')) {
  if (!line || line === 'row') continue;
  const p = line.split('\x1f');
  if (p.length < 7) continue;
  if (seen.has(p[2])) continue;
  seen.add(p[2]);
  rows.push({
    date: Number(p[1]), link: p[2], title: unescapeBatch(p[3]),
    content: decompressContent(Buffer.from(p[4], 'hex')),
    publisher: hostFromUrl(p[5] || p[6] || p[2]), linkHost: hostFromUrl(p[2]),
  });
}

const vectors = JSON.parse(readFileSync('/tmp/story-vectors.json', 'utf8'));
for (const r of rows) {
  r.full = (r.content || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').slice(0, 5000);
  r.clientSum = (r.content || '').replace(/<[^>]*>/g, '').slice(0, 200) || '';
  r.lang = DE.test((r.title + ' ' + r.full.slice(0, 800))) ? 'DE' : 'EN';
  r.wire = WIRE.test(((r.title || '') + ' ' + (r.clientSum || '')).replace(/<[^>]+>/gs, ' ').slice(0, 500));
  r.text = embeddingText(compatTitle(r.title), r.content);
  r.key = embeddingCacheKey('baai/bge-m3', r.text);
  r.vec = vectors[r.key] ?? null;
}
const usable = rows.filter((r) => Array.isArray(r.vec));
console.error(`usable rows: ${usable.length} of ${rows.length}`);

function dot(a, b) { let s = 0; for (let k = 0; k < a.length; k++) s += a[k] * b[k]; return s; }
const pairs = [];
for (let i = 0; i < usable.length; i++) {
  for (let j = i + 1; j < usable.length; j++) {
    const s = dot(usable[i].vec, usable[j].vec);
    if (s >= 0.40) pairs.push({ i, j, sim: s });
  }
}
console.error(`pairs >= 0.40: ${pairs.length}`);

const BINS = [
  { lo: 0.95, hi: 1.01, n: 3 }, { lo: 0.88, hi: 0.95, n: 4 }, { lo: 0.80, hi: 0.88, n: 6 },
  { lo: 0.76, hi: 0.80, n: 10 }, { lo: 0.72, hi: 0.76, n: 8 }, { lo: 0.68, hi: 0.72, n: 6 },
  { lo: 0.64, hi: 0.68, n: 4 }, { lo: 0.60, hi: 0.64, n: 4 },
  { lo: 0.50, hi: 0.60, n: 3 }, { lo: 0.40, hi: 0.50, n: 2 },
];
// Deterministic shuffle
let seed = 20261211;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };

function mk(pair) {
  const A = usable[pair.i], B = usable[pair.j];
  return {
    sim: Number(pair.sim.toFixed(4)),
    a: { title: A.title.slice(0, 140), feed: A.publisher || A.linkHost, host: A.linkHost,
      snippet: (A.title + ' ' + A.full.slice(0, 240)).slice(0, 300), date: A.date, wire: A.wire, lang: A.lang, url: A.link },
    b: { title: B.title.slice(0, 140), feed: B.publisher || B.linkHost, host: B.linkHost,
      snippet: (B.title + ' ' + B.full.slice(0, 240)).slice(0, 300), date: B.date, wire: B.wire, lang: B.lang, url: B.link },
    sameHost: (A.publisher || A.linkHost) === (B.publisher || B.linkHost),
    hourDiff: Number((Math.abs(A.date - B.date) / 3600).toFixed(1)),
    langPair: A.lang === B.lang ? A.lang : A.lang + '-' + B.lang,
  };
}

const chosen = [];
const used = new Set();
for (const bin of BINS) {
  const inBin = pairs.filter((p) => p.sim >= bin.lo && p.sim < bin.hi && !used.has(p.i + ':' + p.j));
  const scored = inBin.map((p) => {
    const m = mk(p);
    // preference score: cover same-host, cross-language, wire, and mixed-publisher variety
    let score = rnd();
    if (m.sameHost) score += 1.5;
    if (m.langPair.includes('-')) score += 1.2;
    if (m.a.wire || m.b.wire) score += 0.8;
    if (m.a.host !== m.b.host && !m.sameHost) score += 0.5;
    return { p, m, score };
  }).sort((x, y) => y.score - x.score);
  const picked = [];
  const wantMix = ['sameHost', 'crossLang', 'wire'];
  for (const want of wantMix) {
    const hit = scored.find((s) => {
      if (picked.includes(s)) return false;
      if (want === 'sameHost') return s.m.sameHost;
      if (want === 'crossLang') return s.m.langPair.includes('-');
      return s.m.a.wire || s.m.b.wire;
    });
    if (hit && picked.length < bin.n) { picked.push(hit); used.add(hit.p.i + ':' + hit.p.j); }
  }
  for (const s of scored) {
    if (picked.length >= bin.n) break;
    if (!picked.includes(s)) { picked.push(s); used.add(s.p.i + ':' + s.p.j); }
  }
  for (const p of picked) chosen.push(p.m);
}
chosen.sort((a, b) => b.sim - a.sim);
chosen.forEach((p, idx) => { p.id = idx + 1; });
// Reorder keys to match tool expectations
const ROWS = chosen.map((p) => ({ id: p.id, sim: p.sim, label: '', note: '', a: p.a, b: p.b, sameHost: p.sameHost, hourDiff: p.hourDiff, langPair: p.langPair }));
console.error(`sampled pairs: ${ROWS.length}`);
const byLang = {};
for (const r of ROWS) byLang[r.langPair] = (byLang[r.langPair] || 0) + 1;
console.error('langPair mix: ' + JSON.stringify(byLang));
console.error('sameHost: ' + ROWS.filter((r) => r.sameHost).length + ', wire-involved: ' + ROWS.filter((r) => r.a.wire || r.b.wire).length);
readFileSync; // keep import used
console.log(JSON.stringify(ROWS));
