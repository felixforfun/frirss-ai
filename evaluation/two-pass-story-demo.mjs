// FriRSS story-grouping demo v4 — two passes over the same 300-article cohort:
//   pass A "client-path": exact production text (compat title + 200-char tag-stripped summary)
//   pass B "full-text":   compat title + full cleaned content (5000-char cap)
// Vectors: production cache first; misses embedded live via OpenRouter (in memory only).
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { inflateSync, inflateRawSync, gunzipSync } from 'node:zlib';
import { createRequire } from 'node:module';
const Database = createRequire('/app/package.json')('better-sqlite3');
import { embeddingText, embeddingCacheKey } from '/app/server-dist/semanticScoring.js';

const TAU_STORY = 0.79;
const TAU_DUP = 0.98;
const WIRE_MARKERS = /\b(dpa|DPAny|Reuters|AFP|AP\b|APA\b|SDA\b|Keystone)/;

function detectWireMarker(title, summary) {
  const lead = ((title || '') + ' ' + (summary || '')).replace(/<[^>]+>/gs, ' ').slice(0, 500);
  return WIRE_MARKERS.test(lead);
}
function hostFromUrl(raw) {
  try { return new URL(raw).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}

function clusterByAverageLinkage(similarity, tau) {
  const n = similarity.length;
  if (n === 0) return [];
  if (n === 1) return [0];
  let clusters = Array.from({ length: n }, (_, i) => ({ id: i, members: [i] }));
  let nextId = n;
  const sums = new Map();
  const key = (a, b) => (a < b ? a + ':' + b : b + ':' + a);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) sums.set(key(i, j), similarity[i][j]);
  }
  while (clusters.length > 1) {
    let bestA = null, bestB = null, bestAvg = tau;
    for (let a = 0; a < clusters.length; a++) {
      for (let b = a + 1; b < clusters.length; b++) {
        const avg = (sums.get(key(clusters[a].id, clusters[b].id)) ?? 0)
          / (clusters[a].members.length * clusters[b].members.length);
        if (avg > bestAvg) { bestAvg = avg; bestA = clusters[a]; bestB = clusters[b]; }
      }
    }
    if (!bestA || !bestB) break;
    const merged = { id: nextId++, members: [...bestA.members, ...bestB.members] };
    clusters = clusters.filter((c) => c !== bestA && c !== bestB);
    for (const cluster of clusters) {
      const sumAC = sums.get(key(bestA.id, cluster.id)) ?? 0;
      const sumBC = sums.get(key(bestB.id, cluster.id)) ?? 0;
      sums.delete(key(bestA.id, cluster.id));
      sums.delete(key(bestB.id, cluster.id));
      sums.set(key(merged.id, cluster.id), sumAC + sumBC);
    }
    sums.delete(key(bestA.id, bestB.id));
    clusters.push(merged);
  }
  const result = new Array(n).fill(0);
  clusters.forEach((cluster, clusterIndex) => {
    for (const member of cluster.members) result[member] = clusterIndex;
  });
  return result;
}

function computeOrigins(members, similarity, memberIndices) {
  const wireMembers = memberIndices.filter((i) => members[i].wire);
  const nonWire = memberIndices.filter((i) => !members[i].wire);
  const parent = new Map();
  const find = (p) => { let r = p; while (parent.get(r) !== r) r = parent.get(r) ?? r; return r; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  for (const i of nonWire) { const p = members[i].publisher; if (!parent.has(p)) parent.set(p, p); }
  for (let x = 0; x < nonWire.length; x++) {
    for (let y = x + 1; y < nonWire.length; y++) {
      const ix = nonWire[x], iy = nonWire[y];
      if (members[ix].publisher !== members[iy].publisher && (similarity[ix][iy] ?? 0) >= TAU_DUP) {
        union(members[ix].publisher, members[iy].publisher);
      }
    }
  }
  const distinct = new Set(nonWire.map((i) => find(members[i].publisher)));
  const origins = distinct.size + (wireMembers.length ? 1 : 0);
  const publishers = [...new Set(memberIndices.map((i) => members[i].publisher))].sort();
  return { origins, publishers };
}

function unescapeBatch(s) {
  return s.replace(/\\(.)/gs, (_, c) => (
    { n: '\n', t: '\t', r: '\r', '0': '\0', b: '\b', Z: '\x1a', '\\': '\\', '"': '"', "'": "'" }[c] ?? ('\\' + c)
  ));
}
function decompressContent(buf) {
  if (!buf || !buf.length) return '';
  for (const fn of [inflateSync, inflateRawSync, gunzipSync]) {
    try { return fn(buf.subarray(4)).toString('utf8'); } catch { /* try next */ }
  }
  return buf.subarray(4).toString('utf8');
}

function htmlspecialcharsDecodeEntQuotes(text) {
  return text
    .replace(/&#x([0-9a-fA-F]+);?/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#([0-9]+);?/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}
function escapeToUnicodeAlternativeCompat(text) {
  return htmlspecialcharsDecodeEntQuotes(text)
    .replace(/&/g, '\uFF06').replace(/</g, '\uFF1C').replace(/>/g, '\uFF1E')
    .trim();
}
function clientSummary(compatSummaryHtml) {
  return (compatSummaryHtml || '').replace(/<[^>]*>/g, '').slice(0, 200) || '';
}

// ── Load cohort ──
const tsv = readFileSync('/tmp/cohort.tsv', 'utf8');
const seenUrls = new Set();
const rows = [];
for (const line of tsv.split('\n')) {
  if (!line || line === 'row') continue;
  const parts = line.split('\x1f');
  if (parts.length < 7) continue;
  const [id, date, link, title, hexContent, website, feedUrl] = parts;
  if (seenUrls.has(link)) continue; // dedupe identical article rows by URL
  seenUrls.add(link);
  rows.push({
    id, date: Number(date), link,
    title: unescapeBatch(title),
    content: decompressContent(Buffer.from(hexContent, 'hex')),
    publisher: hostFromUrl(website || feedUrl || link),
    linkHost: hostFromUrl(link),
  });
}

const db = new Database('/app/data/frirss.db', { readonly: true });
const vectors = new Map();
for (const row of db.prepare(
  "SELECT cache_key, vector_json FROM semantic_embedding_cache WHERE provider='openrouter' AND model='baai/bge-m3' AND prep_version=1"
).all()) {
  try { vectors.set(row.cache_key, JSON.parse(row.vector_json)); } catch { /* skip */ }
}

const now = Date.now();
for (const r of rows) {
  r.publishedMs = r.date * 1000;
  r.compatTitle = escapeToUnicodeAlternativeCompat(r.title);
  r.clientSum = clientSummary(r.content);
  r.fullSum = r.content; // cleaned inside embeddingText, capped at 5000 chars
  r.excludedWindow = !(r.publishedMs > 0 && now - r.publishedMs >= 0 && now - r.publishedMs <= 48 * 3600_000);
}

const VECFILE = '/tmp/story-vectors.json';
let extraVectors = new Map();
try { for (const [k, v] of Object.entries(JSON.parse(readFileSync(VECFILE, 'utf8')))) extraVectors.set(k, v); } catch { /* none yet */ }
function saveVectors() {
  try {
    const obj = {};
    for (const [k, v] of extraVectors) obj[k] = v;
    writeFileSync(VECFILE, JSON.stringify(obj));
  } catch { /* best effort */ }
}

const apiKey = process.env.OPENROUTER_API_KEY;
const baseUrl = (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
const embedModel = process.env.OPENROUTER_EMBED_MODEL || 'baai/bge-m3';
async function embedAll(jobs, slot) {
  const todo = [];
  for (const j of jobs) {
    j.key = embeddingCacheKey('baai/bge-m3', j.text);
    const v = vectors.get(j.key) ?? extraVectors.get(j.key);
    if (Array.isArray(v)) { j.r[slot] = v; } else { todo.push(j); }
  }
  let fresh = 0, err = null;
  const batchLen = slot === 'vecB' ? 4 : 32;
  for (let i = 0; i < todo.length && !err; i += batchLen) {
    const batch = todo.slice(i, i + batchLen);
    for (let attempt = 0; attempt < 10 && !err; attempt++) {
      try {
        const res = await fetch(baseUrl + '/embeddings', {
          method: 'POST',
          headers: { 'Authorization': 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
          // Route to DeepInfra: Parasail (OpenRouter's default upstream for
          // this model) was returning sustained 429s on 2026-12-11, while
          // DeepInfra served 100% uptime for the same baai/bge-m3-20251117.
          body: JSON.stringify({ model: embedModel, input: batch.map((b) => b.text), provider: { order: ['deepinfra'] } }),
        });
        if (res.status === 429) {
          // OpenRouter "engine overloaded" — upstream capacity, transient.
          await new Promise((r) => setTimeout(r, 300000 + Math.floor(Math.random() * 120000)));
          if (attempt === 9) err = '429 persisted';
          continue;
        }
        if (!res.ok) { err = 'HTTP ' + res.status; break; }
        const data = (await res.json())?.data;
        if (!Array.isArray(data) || data.length !== batch.length) { err = 'incomplete batch'; break; }
        batch.forEach((b, k) => {
          const vec = data[k]?.embedding;
          if (!Array.isArray(vec)) { err = 'malformed vector'; return; }
          let sum = 0; for (const v of vec) sum += v * v;
          const norm = Math.sqrt(sum) || 1;
          b.r[slot] = vec.map((v) => v / norm);
          extraVectors.set(b.key, b.r[slot]);
          fresh++;
        });
        break;
      } catch (e) { err = String(e && e.message); }
    }
    if (i + batchLen < todo.length) await new Promise((r) => setTimeout(r, 20000));
    saveVectors();
  }
  saveVectors();
  console.error('embed ' + slot + ': fresh=' + fresh + ' cached=' + (jobs.length - todo.length) + ' todo=' + todo.length + (err ? ' ERR=' + err : ' ok'));
}

function similarityOf(items, slot) {
  const sim = items.map(() => new Array(items.length).fill(0));
  for (let i = 0; i < items.length; i++) {
    const vi = items[i][slot];
    for (let j = i + 1; j < items.length; j++) {
      const vj = items[j][slot];
      let dot = 0;
      for (let k = 0; k < Math.min(vi.length, vj.length); k++) dot += vi[k] * vj[k];
      sim[i][j] = dot; sim[j][i] = dot;
    }
  }
  return sim;
}

const included = rows.filter((r) => !r.excludedWindow);
function runPass(items, summarize, slot, label) {
  const usable = items.filter((r) => Array.isArray(r[slot]));
  const skipped = items.length - usable.length;
  if (skipped) console.error(label + ': skipped ' + skipped + ' rows without ' + slot + ' vectors');
  items = usable;
  const meta = items.map((r) => ({ publisher: r.publisher || r.linkHost, wire: detectWireMarker(r.compatTitle, summarize(r)) }));
  const sim = similarityOf(items, slot);
  const idx = clusterByAverageLinkage(sim, TAU_STORY);
  const groups = new Map();
  items.forEach((_, i) => {
    const m = groups.get(idx[i]) ?? [];
    m.push(i); groups.set(idx[i], m);
  });
  const out = [];
  for (const [, members] of groups) {
    if (members.length < 2) continue;
    const o = computeOrigins(meta, sim, members);
    const boost = o.origins <= 1 ? 0 : Math.max(0, Math.min(1, Math.log(o.origins) / Math.log(6)));
    // canonical demo rule: never techmeme; prefer longest substantive text; tie → earliest
    const candidates = members
      .filter((i) => items[i].linkHost !== 'techmeme.com')
      .sort((a, b) => summarize(items[b]).length - summarize(items[a]).length || items[a].date - items[b].date);
    const earliest = members.slice().sort((a, b) => items[a].date - items[b].date)[0];
    out.push({
      origins: o.origins, publishers: o.publishers, boost: Number(boost.toFixed(3)),
      sims: members.slice(0, 4).map((i) => Number(sim[members[0]][i]?.toFixed(3))),
      members: members.map((i) => ({
        title: items[i].compatTitle.slice(0, 110), url: items[i].link, publisher: meta[i].publisher,
        wire: meta[i].wire, published: new Date(items[i].publishedMs).toISOString(),
        textLen: summarize(items[i]).length,
      })),
      canonicalDemo: candidates.length ? {
        url: items[candidates[0]].link, title: items[candidates[0]].compatTitle.slice(0, 110),
        why: 'longest substantive text, techmeme excluded',
      } : null,
      canonicalEarliest: earliest != null ? items[earliest].link : null,
    });
  }
  out.sort((a, b) => b.origins - a.origins || b.members.length - a.members.length);
  return out;
}

// Pass A: exact production text
const jobsA = included.map((r) => ({ r, text: embeddingText(r.compatTitle, r.clientSum) }));
await embedAll(jobsA, 'vecA');
const passA = runPass(included, (r) => r.clientSum, 'vecA', 'passA');

// Pass B: full text
const jobsB = included.map((r) => ({ r, text: embeddingText(r.compatTitle, r.fullSum) }));
await embedAll(jobsB, 'vecB');
const passB = runPass(included, (r) => r.fullSum, 'vecB', 'passB');

console.log(JSON.stringify({
  cohort: { unique: rows.length, within48h: included.length },
  passA_clientPath: passA,
  passB_fullText: passB,
}, null, 1));
