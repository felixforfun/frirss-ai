/**
 * googleTrends keyword backtest (Dec 2026): the "quick keyword version" of
 * Trends Phase 1, graded on the same chronological ref/eval split and labels
 * as the Dec 7/8 rounds BEFORE any UI work — does a working search-trends
 * signal move the Interesting ranking at all?
 *
 * Signal construction (what a keyword matcher would compute in production):
 * - Parse every snapshot: trends-<GEO>-<epoch>.xml → trending terms +
 *   ht:approx_traffic (Google's own buzz scale).
 * - For each article, look at snapshots within a window after publication
 *   (at ranking time the app compares *current* trends against *recent*
 *   articles; a term trending within ±window of publish is the retrospective
 *   equivalent). Primary window: [pub, pub + 48 h]; sensitivity: [pub − 24 h,
 *   pub + 48 h].
 * - Keyword match: normalised phrase in title (quality 1.0) or summary
 *   (0.6), mirroring the wikipedia matcher's quality semantics; value =
 *   quality × trafficScale (log10-scaled approx_traffic, clamped 0.3–1).
 *
 * Grading: the signal rides the SHIPPED mechanism — signal methods blend an
 * intelligence-next base with rank-normalised evidence, so we rank
 * 'gdelt' (the mechanism, empty otherwise) with the trends evidence in its
 * slot, and 'custom' (reader's saved weights, where googleTrends would land
 * at weight 25/externalInfluence 40) with the evidence in the slot Custom
 * actually reads. Deltas vs the same rankings without the evidence isolate
 * the pure trends effect. No network, no DB — pure offline replay.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { rankInterestingArticles } from '../src/lib/intelligenceRanking';
import type { Article, ArticleFeedback, ExternalEvidenceByUrl } from '../src/lib/intelligenceRanking';
import type { CustomInterestingWeights } from '../src/lib/intelligenceRanking';

const DIR = process.env.BAKEOFF_DIR ?? '/b';
const TRENDS_DIR = process.env.TRENDS_DIR ?? '/trends';
const CUTOFF = '2026-11-20';

interface RawEntry {
  id: string; freshrssId: number; title: string; url: string;
  published: number; lastUserModified: number; read: boolean; starred: boolean;
  sourceId: string; source: string; content: string;
}
interface RawVote {
  articleId: string; url: string; title: string; summary: string; content: string;
  sourceId: string; vote: 1 | -1; createdAt: string; updatedAt: string;
}
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

const rawEntries: RawEntry[] = (JSON.parse(fs.readFileSync(`${DIR}/articles.json`, 'utf8')) as RawEntry[])
  .sort((a, b) => b.published - a.published)
  .slice(0, Number(process.env.BAKEOFF_POOL ?? 3000));
const rawVotes: RawVote[] = JSON.parse(fs.readFileSync(`${DIR}/votes.json`, 'utf8'));
const opens: Record<string, string> = JSON.parse(fs.readFileSync(`${DIR}/opens.json`, 'utf8'));

const customWeights: CustomInterestingWeights = {
  externalInfluence: 40, semanticInfluence: 0, v: 2,
  sources: { consensus: 40, googleTrends: 25, wikipedia: 35, github: 20, hackerNews: 45, lobsters: 15, gdelt: 50 },
};

const articles: Article[] = rawEntries.map((entry) => ({
  id: entry.id,
  title: entry.title,
  summary: cut(entry.content, 20000),
  content: entry.content,
  author: '',
  url: entry.url,
  source: entry.source,
  sourceId: entry.sourceId,
  published: entry.published,
  read: entry.read,
  starred: entry.starred,
  labels: [],
  tags: [],
}));
const articleById = new Map(articles.map((a) => [a.id, a]));
console.log(`pool: ${articles.length} articles`);

const CUTOFF_MS = Date.parse(`${CUTOFF}T00:00:00Z`);
const created = (v: RawVote) => Date.parse(`${v.createdAt.replace(' ', 'T')}Z`);
const refs = rawVotes.filter((v) => created(v) < CUTOFF_MS);
const evalVotes = rawVotes.filter((v) => created(v) >= CUTOFF_MS);
const feedback: ArticleFeedback[] = refs.map((v) => ({
  articleId: v.articleId, url: v.url, title: v.title, summary: v.summary,
  content: v.content, sourceId: v.sourceId, vote: v.vote,
}));

// ---- labels (identical to the Dec 7/8 rounds) ----
interface Label { url: string; gain: number; positive: boolean }
const votedIds = new Set(rawVotes.map((v) => v.articleId));
const labels: Label[] = [];
for (const articleId of Object.keys(opens)) {
  const a = articleById.get(articleId);
  if (!a || votedIds.has(articleId)) continue;
  labels.push({ url: a.url, gain: 1, positive: true });
}
for (const v of evalVotes) {
  const a = articleById.get(v.articleId);
  if (!a) continue;
  labels.push({ url: a.url, gain: v.vote === 1 ? 3 : 0, positive: v.vote === 1 });
}
const byUrl = new Map(labels.map((l) => [l.url, l] as const));
for (const l of labels) {
  const prev = byUrl.get(l.url);
  if (prev && l.gain > prev.gain) byUrl.set(l.url, l);
}
const uniqueLabels = [...byUrl.values()];
console.log(`labels: ${uniqueLabels.length} positive`);

// ---- trends archive ----
const norm = (s: string) => s
  .toLowerCase()
  .normalize('NFD')
  .replace(/\p{M}/gu, '')
  .replace(/\s+/g, ' ')
  .trim();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
interface TrendEntry { geo: string; epoch: number; term: string; norm: string; traffic: number }
const trendFiles = fs.readdirSync(TRENDS_DIR).filter((f) => /^trends-(DE|US)-\d+\.xml$/.test(f));
const trends: TrendEntry[] = [];
for (const file of trendFiles) {
  const m = file.match(/^trends-(DE|US)-(\d+)\.xml$/)!;
  const geo = m[1], epoch = Number(m[2]) * 1000;
  const xml = fs.readFileSync(path.join(TRENDS_DIR, file), 'utf8');
  for (const chunk of xml.split('<item>').slice(1)) {
    const title = (chunk.match(/<title>(.*?)<\/title>/) ?? [])[1];
    if (!title) continue;
    const raw = (chunk.match(/approx_traffic>([^<]*)</) ?? [])[1]?.trim() ?? '';
    const traffic = Math.max(1000, Number(raw.replace(/[+,]/g, '')) || 1000);
    const term = title.trim();
    const n = norm(term);
    if (n.length < 3) continue;
    trends.push({ geo, epoch, term, norm: n, traffic });
  }
}
console.log(`trends: ${trendFiles.length} snapshots, ${trends.length} term-entries`);
// sort by epoch so window scans can early-exit
trends.sort((a, b) => a.epoch - b.epoch);
const epochs = trends.map((t) => t.epoch);
// binary search: first index with epoch >= t
function lowerBound(t: number): number {
  let lo = 0, hi = epochs.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (epochs[mid] < t) lo = mid + 1; else hi = mid; }
  return lo;
}
function phraseIn(text: string, phrase: string): boolean {
  const t = ` ${text} `;
  const p = ` ${phrase} `;
  if (t.includes(p)) return true;
  // boundary-tolerant: allow the phrase to sit at natural separators
  return new RegExp(`(^|[^\\p{L}])${escapeRe(phrase)}([^\\p{L}]|$)`, 'u').test(text);
}
/** All window terms that match this article, best value per term. */
function matchArticleAll(titleN: string, summaryN: string, sinceMs: number, untilMs: number) {
  const perTerm = new Map<string, { value: number; geo: string; term: string }>();
  for (let i = lowerBound(sinceMs); i < trends.length && trends[i].epoch <= untilMs; i++) {
    const tr = trends[i];
    if (perTerm.has(tr.norm)) continue;
    const scale = Math.max(0.3, Math.min(1, Math.log10(tr.traffic) / 6));
    let quality = 0;
    if (phraseIn(titleN, tr.norm)) quality = 1;
    else if (phraseIn(summaryN, tr.norm)) quality = 0.6;
    if (!quality) continue;
    perTerm.set(tr.norm, { value: quality * scale, geo: tr.geo, term: tr.term });
  }
  return perTerm;
}

// ---- hydrate evidence over the top 300 (production's ACQUISITION_CAP) ----
const candidates = articles.slice(0, 300);
type Signal = { state: string; value?: number };
type MatchMap = Record<string, Record<string, { value: number; geo: string; term: string }>>;
const CACHE = path.join(DIR, 'gt-matchcache.json');
function loadCache(): Record<string, MatchMap> | null {
  try { return JSON.parse(fs.readFileSync(CACHE, 'utf8')); } catch { return null; }
}
function buildMatches(winBeforeMs: number, winAfterMs: number, key: string): MatchMap {
  const cached = loadCache();
  if (cached?.[key]) { console.log(`matches ${key}: loaded ${Object.keys(cached[key]).length} from cache`); return cached[key]; }
  const out: MatchMap = {};
  for (const c of candidates) {
    if (!(c.published > 0)) continue;
    const per = matchArticleAll(norm(c.title), norm(c.summary), c.published - winBeforeMs, c.published + winAfterMs);
    const obj: Record<string, { value: number; geo: string; term: string }> = {};
    for (const [n, e] of per) obj[n] = e;
    out[c.url] = obj;
  }
  try {
    fs.writeFileSync(CACHE, JSON.stringify({ ...(cached ?? {}), [key]: out }));
  } catch { /* cache is an optimisation only */ }
  console.log(`matches ${key}: computed for ${Object.keys(out).length} articles`);
  return out;
}
/** Evidence from a match map, optionally filtering terms by cohort document frequency. */
function buildEvidence(mm: MatchMap, dfMax: number) {
  // document frequency per normalised term across the cohort
  const df: Record<string, number> = {};
  for (const per of Object.values(mm)) for (const n of Object.keys(per)) df[n] = (df[n] ?? 0) + 1;
  const evidence: ExternalEvidenceByUrl = {};
  const matches: Array<{ title: string; term: string; geo: string; value: number }> = [];
  const dropped = new Set<string>();
  for (const c of candidates) {
    evidence[c.url] = { googleTrends: { state: 'none' } } as never;
    const per = mm[c.url] ?? {};
    let best: { value: number; geo: string; term: string } | null = null;
    for (const [n, e] of Object.entries(per)) {
      if (df[n] > dfMax) { dropped.add(e.term); continue; }
      if (!best || e.value > best.value) best = e;
    }
    if (best) {
      evidence[c.url] = { googleTrends: { state: 'measured', value: best.value } } as never;
      matches.push({ title: c.title, term: best.term, geo: best.geo, value: best.value });
    }
  }
  return { evidence, matches, dropped: [...dropped].sort(), dfMax };
}
const primaryRaw = buildMatches(0, 48 * 3600_000, 'primary [pub,pub+48h]');
const sensitiveRaw = buildMatches(24 * 3600_000, 48 * 3600_000, 'sensitivity [pub-24h,pub+48h]');
const DF_MAX = Number(process.env.GT_DF_MAX ?? 10);
const primary = buildEvidence(primaryRaw, DF_MAX);
const sensitive = buildEvidence(sensitiveRaw, DF_MAX);

for (const [name, r] of [['primary [pub, pub+48h]', primary], ['sensitivity [pub−24h, pub+48h]', sensitive]] as const) {
  console.log(`\nwindow ${name}: measured ${r.matches.length} / ${candidates.length} (df ≤ ${r.dfMax})`);
  const byGeo: Record<string, number> = {};
  for (const mt of r.matches) byGeo[mt.geo] = (byGeo[mt.geo] ?? 0) + 1;
  console.log('  per-geo:', JSON.stringify(byGeo));
  console.log(`  dropped generic terms (df > ${r.dfMax}): ${r.dropped.slice(0, 25).join(', ')}${r.dropped.length > 25 ? ' …' : ''} (${r.dropped.length} total)`);
  for (const mt of r.matches.slice(0, 12)) {
    console.log(`  · "${mt.term}" (${mt.geo}, v=${mt.value.toFixed(2)}) ← ${mt.title.slice(0, 90)}`);
  }
}

// ---- rank + evaluate ----
const NOW = Date.parse('2026-12-08T12:00:00Z');
function evaluate(ranked: Article[], labelList: Label[]) {
  const relevant = new Set(labelList.filter((l) => l.positive).map((l) => l.url));
  let p30 = 0;
  for (let i = 0; i < Math.min(30, ranked.length); i++) if (relevant.has(ranked[i].url)) p30++;
  p30 /= 30;
  const urlGain = new Map<string, number>();
  for (const l of labelList) urlGain.set(l.url, Math.max(urlGain.get(l.url) ?? 0, l.gain));
  let dcg = 0;
  for (let i = 0; i < Math.min(30, ranked.length); i++) dcg += (urlGain.get(ranked[i].url) ?? 0) / Math.log2(i + 2);
  const ideal = [...urlGain.values()].sort((a, b) => b - a).slice(0, 30)
    .reduce((s, g, i) => s + g / Math.log2(i + 2), 0);
  const ndcg = ideal ? dcg / ideal : 0;
  const rankOf = new Map<Article, number>();
  ranked.forEach((a, i) => rankOf.set(a, i));
  const byUrlArticle = new Map(articles.map((a) => [a.url, a] as const));
  let rankSum = 0, seen = 0;
  for (const l of labelList.filter((l) => l.positive)) {
    const r = rankOf.get(byUrlArticle.get(l.url)!);
    if (r === undefined) continue;
    rankSum += r / ranked.length;
    seen++;
  }
  return { p30, ndcg, meanRankFrac: seen ? rankSum / seen : 1 };
}
function mulberry32(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 14)) >>> 0) / 4294967296;
    return t;
  };
}
function ci(xs: number[]): [number, number] {
  const s = [...xs].sort((a, b) => a - b);
  return [s[Math.floor(0.025 * s.length)], s[Math.floor(0.975 * s.length)]];
}
function meanP30(ranks: number[], idx: number[]): number {
  let hit = 0;
  for (const i of idx) if (ranks[i] >= 0 && ranks[i] < 30) hit++;
  return hit / idx.length;
}
function meanMrr(ranks: number[], idx: number[]): number {
  let s = 0;
  for (const i of idx) s += ranks[i] >= 0 ? 1 / (ranks[i] + 1) : 0;
  return s / idx.length;
}
function bootstrapDelta(ranks: Map<string, Article[]>, labelList: Label[], baseline: string) {
  const positives = labelList.filter((l) => l.positive).map((l) => l.url);
  const perMethod = new Map<string, number[]>();
  for (const [m, ranked] of ranks) {
    perMethod.set(m, positives.map((u) => ranked.findIndex((a) => a.url === u)));
  }
  const base = perMethod.get(baseline)!;
  const B = 1000;
  const out: Record<string, { p30: number[]; mrr: number[] }> = {};
  for (const m of ranks.keys()) if (m !== baseline) out[m] = { p30: [], mrr: [] };
  const rng = mulberry32(42);
  for (let b = 0; b < B; b++) {
    const idx: number[] = [];
    for (let i = 0; i < positives.length; i++) idx.push(Math.floor(rng() * positives.length));
    const baseP = meanP30(base, idx), baseM = meanMrr(base, idx);
    for (const [m, rel] of perMethod) {
      if (m === baseline) continue;
      out[m].p30.push(meanP30(rel, idx) - baseP);
      out[m].mrr.push(meanMrr(rel, idx) - baseM);
    }
  }
  return out;
}

for (const [label, ev] of [['primary', primary.evidence], ['sensitivity', sensitive.evidence]] as const) {
  console.log(`\n===== window variant: ${label} =====`);
  const rankedByMethod = new Map<string, Article[]>();
  const t0 = Date.now();
  // evidence remapped into the slot the mechanism actually reads
  const evSlot: ExternalEvidenceByUrl = {};
  for (const [url, slots] of Object.entries(ev as never)) {
    const s = slots as Record<string, Signal>;
    evSlot[url] = (s.googleTrends?.state === 'measured'
      ? { gdelt: { state: 'measured', value: s.googleTrends.value } }
      : { gdelt: { state: 'none' } }) as never;
  }
  // A: the shared base, no evidence
  rankedByMethod.set('intelligence-next (base)', rankInterestingArticles(
    articles, feedback, NOW, 'intelligence-next', { savedArticles: [] }, {}, customWeights, {},
  ));
  // B: the signal-method mechanism with trends evidence in its slot
  rankedByMethod.set('signal mechanism + trends', rankInterestingArticles(
    articles, feedback, NOW, 'gdelt', { savedArticles: [] }, evSlot, customWeights, {},
  ));
  // C: Custom (saved weights) without trends evidence
  rankedByMethod.set('custom (saved weights)', rankInterestingArticles(
    articles, feedback, NOW, 'custom', { savedArticles: [] }, {}, customWeights, {},
  ));
  // D: Custom WITH trends evidence (same slot Custom reads)
  rankedByMethod.set('custom + trends', rankInterestingArticles(
    articles, feedback, NOW, 'custom', { savedArticles: [] }, evSlot, customWeights, {},
  ));
  console.log(`(ranking pass ${Date.now() - t0} ms)`);
  for (const [m, ranked] of rankedByMethod) {
    const e = evaluate(ranked, uniqueLabels);
    console.log(`${m.padEnd(26)} P@30 ${(e.p30 * 100).toFixed(1)}%  nDCG ${e.ndcg.toFixed(3)}  meanPosRank ${(e.meanRankFrac * 100).toFixed(1)}%`);
  }
  console.log('Δ vs intelligence-next (base):');
  for (const [m, d] of Object.entries(bootstrapDelta(rankedByMethod, uniqueLabels, 'intelligence-next (base)'))) {
    const [plo, phi] = ci(d.p30);
    const [mlo, mhi] = ci(d.mrr);
    const wins = Math.round(d.p30.filter((x) => x > 0).length / d.p30.length * 100);
    console.log(`${m.padEnd(26)} dP@30 [${(plo * 100).toFixed(1)}, ${(phi * 100).toFixed(1)}]%  dMRR [${mlo.toFixed(4)}, ${mhi.toFixed(4)}]  win ${wins}%`);
  }
  console.log('Δ custom+trends vs custom:');
  for (const [m, d] of Object.entries(bootstrapDelta(rankedByMethod, uniqueLabels, 'custom (saved weights)'))) {
    if (m !== 'custom + trends') continue;
    const [plo, phi] = ci(d.p30);
    const [mlo, mhi] = ci(d.mrr);
    const wins = Math.round(d.p30.filter((x) => x > 0).length / d.p30.length * 100);
    console.log(`${m.padEnd(26)} dP@30 [${(plo * 100).toFixed(1)}, ${(phi * 100).toFixed(1)}]%  dMRR [${mlo.toFixed(4)}, ${mhi.toFixed(4)}]  win ${wins}%`);
  }
}
console.log('\ndone');
