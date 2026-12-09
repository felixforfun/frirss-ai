/**
 * Evidence-hydrated bake-off (Dec 2026): re-grade the six signal-based
 * registry methods WITH their evidence layer, using the app's own lookup
 * stack, after the cold-cache round showed them identical to their
 * intelligence-next base.
 *
 * Production-faithful details:
 * - Evidence cohort: top 300 most recent candidates (the GUI's
 *   `ACQUISITION_CAP`); the rest of the 3,000-pool keeps its personal score
 *   (evidence absence is neutral by design).
 * - Wikipedia via `wikipediaMatcher` over production's own `wiki_top_daily`
 *   rows (copied into the scratch DB; latest day 2026-11-03 — production has
 *   no WIKIMEDIA_CONTACT, so the ingest stopped a month ago and this stale
 *   data IS what production wikipedia evidence serves today);
 * - HN/GitHub/GDELT as direct per-article lookups with the app's breakers;
 * - GITHUB_TOKEN from the live container env, exactly like production.
 * Deviations (documented): GDELT paced at 2 concurrent / ~1.5 s instead of the
 *   6 s scheduler spacing, so the bake-off fits one poll window.
 * `consensus` is excluded: the coverage fetch is never wired into ranking
 *   evidence (ArticleList stores it for a UI counter only) — hydrating it
 *   could not change any ranking.
 */
import * as fs from 'node:fs';
import { rankInterestingArticles } from '../src/lib/intelligenceRanking';
import { INTERESTING_ALGORITHMS } from '../src/lib/intelligenceRanking';
import type { Article, ArticleFeedback, ExternalEvidenceByUrl } from '../src/lib/intelligenceRanking';
import type { CustomInterestingWeights } from '../src/lib/intelligenceRanking';
import {
  gdeltLookup, githubLookup, hackerNewsLookup, lobstersLookup,
  refreshLobstersSnapshot, schedulers, cacheKey, writeSignalCache, readSignalCache,
} from '../server/externalSignals';
import { buildCohortContext, wikipediaMatcher } from '../server/wikiPageviews';

const DIR = process.env.BAKEOFF_DIR ?? '/b';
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

// ---- labels (identical to the cold-cache round) ----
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

// ---- evidence hydration over the top 300 ----
const candidates = articles.slice(0, 300);
const toInput = (a: Article) => ({
  url: a.url, title: a.title, summary: a.summary, content: a.content,
  published: a.published || undefined,
});
const cohort = candidates.map(toInput);
const cohortContext = buildCohortContext(cohort);

type Signal = { state: string; value?: number; retryAfterMs?: number };
const evidence: ExternalEvidenceByUrl = {};
for (const c of candidates) evidence[c.url] = {};

async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

// Wikipedia + Lobsters are snapshot-backed synchronous matchers.
console.log('refreshing lobsters snapshot…');
try { await refreshLobstersSnapshot(schedulers.lobsters.breaker); } catch (e) { console.log('lobsters refresh failed:', String(e).slice(0, 120)); }
// Wikipedia: production rows are already in the scratch DB; an ingest pass
// without WIKIMEDIA_CONTACT is a no-op, so skip it.

for (const c of candidates) {
  const wiki = wikipediaMatcher(toInput(c), cohortContext);
  if (wiki) (evidence[c.url] as Record<string, Signal>).wikipedia = wiki;
  const lob = lobstersLookup(toInput(c));
  if (lob) (evidence[c.url] as Record<string, Signal>).lobsters = lob;
}

// HN + GitHub: direct lookups, moderately concurrent, breaker-aware.
console.log('hydrating Hacker News…');
await pool(candidates, 6, async (c) => {
  if (schedulers.hackerNews.breaker.isOpen()) return;
  try {
    const cached = readSignalCache('hackerNews' as never, cacheKey('hackerNews', c.url));
    if (cached.hit && cached.signal) {
      (evidence[c.url] as Record<string, Signal>).hackerNews = cached.signal as Signal;
      return;
    }
    const s = await hackerNewsLookup(toInput(c), schedulers.hackerNews.breaker);
    if (s) (evidence[c.url] as Record<string, Signal>).hackerNews = s;
    writeSignalCache(cacheKey('hackerNews', c.url), s as never);
  } catch { /* breaker or network: absence is neutral */ }
});
console.log('hydrating GitHub (tokened, like production)…');
await pool(candidates, 4, async (c) => {
  if (schedulers.github.breaker.isOpen()) return;
  try {
    const cached = readSignalCache('github' as never, cacheKey('github', c.url));
    if (cached.hit && cached.signal) {
      (evidence[c.url] as Record<string, Signal>).github = cached.signal as Signal;
      return;
    }
    const s = await githubLookup(toInput(c), schedulers.github.breaker);
    if (s) (evidence[c.url] as Record<string, Signal>).github = s;
    writeSignalCache(cacheKey('github', c.url), s as never);
  } catch { /* rate limits trip the breaker: absence is neutral */ }
});
console.log('hydrating GDELT (2 concurrent, ~1.5 s spacing)…');
await pool(candidates, 2, async (c) => {
  if (schedulers.gdelt.breaker.isOpen()) return;
  try {
    const cached = readSignalCache('gdelt' as never, cacheKey('gdelt', c.url));
    if (cached.hit && cached.signal) {
      (evidence[c.url] as Record<string, Signal>).gdelt = cached.signal as Signal;
      return;
    }
    const s = await gdeltLookup(toInput(c), schedulers.gdelt.breaker);
    if (s) (evidence[c.url] as Record<string, Signal>).gdelt = s;
    writeSignalCache(cacheKey('gdelt', c.url), s as never);
  } catch { /* breaker: absence is neutral */ }
  await new Promise((r) => setTimeout(r, 1500));
});

const counts: Record<string, number> = {};
for (const slots of Object.values(evidence) as Record<string, Signal>[]) {
  for (const [source, s] of Object.entries(slots)) {
    if (s?.state === 'measured') counts[source] = (counts[source] ?? 0) + 1;
  }
}
console.log('measured evidence per source:', JSON.stringify(counts), 'of', candidates.length);

// ---- re-rank with hydrated evidence ----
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
function mulberry32(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function ci(xs: number[]): [number, number] {
  const s = [...xs].sort((a, b) => a - b);
  return [s[Math.floor(0.025 * s.length)], s[Math.floor(0.975 * s.length)]];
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

const rankedByMethod = new Map<string, Article[]>();
const methods = ['current', 'intelligence-next', 'gdelt', 'gdelt-github', 'gdelt-hn', 'hn-lob', 'all-four', 'custom'];
for (const algorithm of methods) {
  const t0 = Date.now();
  const ranked = rankInterestingArticles(
    articles, feedback, Date.parse('2026-12-08T12:00:00Z'),
    algorithm as never, { savedArticles: [] }, evidence, customWeights, {},
  );
  rankedByMethod.set(algorithm, ranked);
  const m = evaluate(ranked, uniqueLabels);
  console.log(`${algorithm.padEnd(20)} P@30 ${(m.p30 * 100).toFixed(1)}%  nDCG ${m.ndcg.toFixed(3)}  meanPosRank ${(m.meanRankFrac * 100).toFixed(1)}%  (${Date.now() - t0} ms)`);
}

console.log('\nDelta vs intelligence-next (the shared base; the pure evidence effect):');
for (const [m, d] of Object.entries(bootstrapDelta(rankedByMethod, uniqueLabels, 'intelligence-next'))) {
  const [plo, phi] = ci(d.p30);
  const [mlo, mhi] = ci(d.mrr);
  const wins = d.p30.filter((x) => x > 0).length;
  console.log(`${m.padEnd(20)} dP@30 [${(plo * 100).toFixed(1)}, ${(phi * 100).toFixed(1)}]%  dMRR [${mlo.toFixed(4)}, ${mhi.toFixed(4)}]  win ${wins}%`);
}
console.log('\nDelta vs current (for comparability with the cold round):');
for (const [m, d] of Object.entries(bootstrapDelta(rankedByMethod, uniqueLabels, 'current'))) {
  const [plo, phi] = ci(d.p30);
  const [mlo, mhi] = ci(d.mrr);
  const wins = d.p30.filter((x) => x > 0).length;
  console.log(`${m.padEnd(20)} dP@30 [${(plo * 100).toFixed(1)}, ${(phi * 100).toFixed(1)}]%  dMRR [${mlo.toFixed(4)}, ${mhi.toFixed(4)}]  win ${wins}%`);
}
