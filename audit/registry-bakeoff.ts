/**
 * Registry bake-off (Dec 2026): run the app's actual 15 ranking methods over
 * the production candidate pool and score them against behavioral labels that
 * no method consumes as input.
 *
 * Data (staged on Tower in /tmp/bakeoff/):
 *   articles.json  — 13,022 FreshRSS entries published since 2026-11-01
 *                    (all read states; at ranking time they were candidates)
 *   votes.json     — all 576 intelligence_feedback rows
 *   opens.json     — article_id → first opened_at
 *
 * Eval design:
 *   Refs (consumed by methods): votes ≤ 2026-11-20 (chronological guard so
 *   vote-consuming methods are not graded on their own homework).
 *   Eval labels (never consumed): open events on unvoted articles (weight 1),
 *   post-cutoff upvotes (weight 2) and downvotes (explicit negatives).
 *   In-pool starred entries keep their production `starred` flag and are
 *   consumed as saved-article context, so they are NOT eval labels.
 *
 * OpenRouter embeddings power soft-balanced-margin and Custom's semantic
 * share, via the app's own softBalancedMarginScore.
 */
import * as fs from 'node:fs';
import { rankInterestingArticles } from '../src/lib/intelligenceRanking';
import { INTERESTING_ALGORITHMS } from '../src/lib/intelligenceRanking';
import type { Article, ArticleFeedback } from '../src/lib/intelligenceRanking';
import { embeddingText, softBalancedMarginScore } from '../server/semanticScoring';
import type { CustomInterestingWeights } from '../src/lib/intelligenceRanking';

const DIR = process.env.BAKEOFF_DIR ?? '/b';
const CUTOFF = '2026-11-20';
const MODEL = 'baai/bge-m3';

interface RawEntry {
  id: string; freshrssId: number; title: string; url: string;
  published: number; lastUserModified: number; read: boolean; starred: boolean;
  sourceId: string; source: string; content: string;
}
interface RawVote {
  articleId: string; url: string; title: string; summary: string; content: string;
  sourceId: string; vote: 1 | -1; createdAt: string; updatedAt: string;
}

// Production-like cohort: the Interesting view ranks the currently loaded,
// recent slice of the pool, not the full 18k unread backlog.
const POOL_SIZE = Number(process.env.BAKEOFF_POOL ?? 3000);
const rawEntries: RawEntry[] = (JSON.parse(fs.readFileSync(`${DIR}/articles.json`, 'utf8')) as RawEntry[])
  .sort((a, b) => b.published - a.published)
  .slice(0, POOL_SIZE);
const rawVotes: RawVote[] = JSON.parse(fs.readFileSync(`${DIR}/votes.json`, 'utf8'));
const opens: Record<string, string> = JSON.parse(fs.readFileSync(`${DIR}/opens.json`, 'utf8'));

// Saved Custom weights from the live preferences table (externalInfluence 40,
// semanticInfluence 0 — semantic share off for Custom by the reader's choice).
const customWeights: CustomInterestingWeights = {
  externalInfluence: 40,
  semanticInfluence: 0,
  v: 2,
  sources: { consensus: 40, googleTrends: 25, wikipedia: 35, github: 20, hackerNews: 45, lobsters: 15, gdelt: 50 },
};

const articles: Article[] = rawEntries.map((entry) => ({
  id: entry.id,
  title: entry.title,
  summary: entry.content.length > 20000 ? entry.content.slice(0, 20000) : entry.content,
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
const articleIds = new Set(articleById.keys());
console.log(`pool: ${articles.length} articles, starred: ${articles.filter((a) => a.starred).length}`);

const CUTOFF_MS = Date.parse(`${CUTOFF}T00:00:00Z`);
const refs = rawVotes.filter((v) => Date.parse(`${v.createdAt.replace(' ', 'T')}Z`) < CUTOFF_MS);
const evalVotes = rawVotes.filter((v) => Date.parse(`${v.createdAt.replace(' ', 'T')}Z`) >= CUTOFF_MS);
console.log(`refs: ${refs.length} votes | eval votes: ${evalVotes.length}`);

const feedback: ArticleFeedback[] = refs.map((v) => ({
  articleId: v.articleId, url: v.url, title: v.title, summary: v.summary,
  content: v.content, sourceId: v.sourceId, vote: v.vote,
}));

// ---- semantic scores (soft balanced margin over OpenRouter vectors) ----
type Vec = number[];
async function openrouterEmbed(texts: string[], key: string): Promise<Vec[]> {
  for (let attempt = 1; attempt <= 6; attempt++) {
    const res = await fetch('https://openrouter.ai/api/v1/embeddings', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODEL, input: texts }),
    });
    if (res.ok) {
      const json = (await res.json()) as { data: Array<{ embedding: number[] }> };
      return json.data.map((d) => d.embedding);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 6) {
      const wait = attempt * 4000 + Math.floor(Math.random() * 2000);
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    throw new Error(`openrouter ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  throw new Error('openrouter retries exhausted');
}

function unit(v: Vec): Vec {
  let s = 0;
  for (const x of v) s += x * x;
  const n = Math.sqrt(s);
  return n ? v.map((x) => x / n) : v;
}
function cosine(a: Vec, b: Vec): number {
  let dot = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) dot += a[i] * b[i];
  return dot;
}

const vecCache = new Map<string, Vec>();
async function ensureVectors(jobs: Array<{ key: string; text: string }>, apiKey: string): Promise<void> {
  const cachePath = `${DIR}/harness-vectors.json`;
  if (fs.existsSync(cachePath)) {
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Record<string, Vec>;
    for (const [k, v] of Object.entries(raw)) vecCache.set(k, v);
  }
  const missing = jobs.filter((j) => j.text && !vecCache.has(j.key));
  console.log(`vectors: ${jobs.length} jobs, ${missing.length} to embed`);
  if (!missing.length) return;
  const BATCH = 64, CONCURRENCY = 4;
  let done = 0;
  for (let start = 0; start < missing.length; start += BATCH * CONCURRENCY) {
    const slice = missing.slice(start, start + BATCH * CONCURRENCY);
    const results = await Promise.all(Array.from(
      { length: Math.ceil(slice.length / BATCH) },
      (_, i) => openrouterEmbed(slice.slice(i * BATCH, (i + 1) * BATCH).map((j) => j.text), apiKey)
        .then((vecs) => ({ vecs })),
    ));
    results.forEach((r, i) => {
      r.vecs.forEach((vec, k) => {
        const job = slice[i * BATCH + k];
        vecCache.set(job.key, unit(vec));
      });
    });
    done += slice.length;
    if (done % 1280 < BATCH * CONCURRENCY) console.log(`  embedded ${done}/${missing.length}`);
    fs.writeFileSync(cachePath, JSON.stringify(Object.fromEntries(vecCache)));
  }
}

const { createHash } = await import('node:crypto');
const cacheKey = (text: string) =>
  createHash('sha256').update(MODEL + '\0summary\0' + text.slice(0, 5000)).digest('hex');

async function computeSemanticScores(apiKey: string): Promise<Record<string, number>> {
  const refJobs = refs.map((v) => {
    const text = embeddingText(v.title, v.summary || v.content);
    return { key: cacheKey(text), text, vote: v.vote };
  });
  const candJobs = articles.map((a) => {
    const text = embeddingText(a.title, a.summary);
    return { key: cacheKey(text), text };
  });
  await ensureVectors([...refJobs, ...candJobs], apiKey);

  const positives: Vec[] = [], negatives: Vec[] = [];
  for (const job of refJobs) {
    const vec = vecCache.get(job.key);
    if (!vec || !job.text) continue;
    (job.vote === 1 ? positives : negatives).push(vec);
  }
  console.log(`semantic refs: ${positives.length} pos / ${negatives.length} neg`);
  const scores: Record<string, number> = {};
  for (let i = 0; i < candJobs.length; i++) {
    const vec = vecCache.get(candJobs[i].key);
    if (!vec) continue;
    const posSims = positives.map((p) => cosine(vec, p));
    const negSims = negatives.map((n) => cosine(vec, n));
    const score = softBalancedMarginScore(posSims, negSims);
    if (score !== null) scores[articles[i].url] = score;
  }
  return scores;
}

// ---- labels ----
interface Label { url: string; gain: number; positive: boolean }
const votedIds = new Set(rawVotes.map((v) => v.articleId));
const labels: Label[] = [];
for (const [articleId, openedAt] of Object.entries(opens)) {
  const a = articleById.get(articleId);
  if (!a || votedIds.has(articleId)) continue;
  labels.push({ url: a.url, gain: 1, positive: true });
}
for (const v of evalVotes) {
  const a = articleById.get(v.articleId);
  if (!a) continue;
  if (v.vote === 1) labels.push({ url: a.url, gain: 3, positive: true });
  else labels.push({ url: a.url, gain: 0, positive: false });
}
// Dedupe by url (an article can be both opened and voted): keep the strongest gain.
const byUrl = new Map<string, Label>();
for (const l of labels) {
  const prev = byUrl.get(l.url);
  if (!prev || l.gain > prev.gain) byUrl.set(l.url, l);
}
labels.length = 0;
labels.push(...byUrl.values());
console.log(`eval labels: ${labels.length} (${labels.filter((l) => l.positive).length} positive)`);

// ---- metrics ----
function evaluate(ranked: Article[], labels: Label[], poolSize: number) {
  const rankOf = new Map<Article, number>();
  ranked.forEach((a, i) => rankOf.set(a, i));
  const labelPos = labels.filter((l) => l.positive);
  const relevant = new Set(labelPos.map((l) => l.url));

  // P@30: conservative — labeled positives in top 30 / 30.
  let p30 = 0;
  for (let i = 0; i < Math.min(30, ranked.length); i++) {
    if (relevant.has(ranked[i].url)) p30++;
  }
  p30 /= 30;

  // nDCG@30 over all labels (negatives contribute gain 0).
  const urlGain = new Map<string, number>();
  for (const l of labels) urlGain.set(l.url, Math.max(urlGain.get(l.url) ?? 0, l.gain));
  let dcg = 0;
  for (let i = 0; i < Math.min(30, ranked.length); i++) {
    const g = urlGain.get(ranked[i].url) ?? 0;
    dcg += g / Math.log2(i + 2);
  }
  const ideal = [...urlGain.values()].sort((a, b) => b - a).slice(0, 30)
    .reduce((s, g, i) => s + g / Math.log2(i + 2), 0);
  const ndcg = ideal ? dcg / ideal : 0;

  // Mean positive rank as a fraction of the pool (lower is better).
  let rankSum = 0, seen = 0;
  for (const l of labelPos) {
    const r = rankOf.get(articles.find((a) => a.url === l.url)!);
    if (r === undefined) continue;
    rankSum += r / ranked.length;
    seen++;
  }
  const meanRankFrac = seen ? rankSum / seen : 1;
  return { p30, ndcg, meanRankFrac, positivesSeen: seen };
}

// ---- bootstrap vs current ----
function bootstrap(ranks: Map<string, Article[]>, labels: Label[]) {
  const methods = [...ranks.keys()];
  const current = ranks.get('current')!;
  const currentRelevant = labels.filter((l) => l.positive).map((l) => l.url);
  const currentRanks = currentRelevant.map((u) => current.findIndex((a) => a.url === u));

  const B = 1000;
  const deltas: Record<string, { p30: number[]; mrr: number[] }> = {};
  for (const m of methods) {
    if (m === 'current') continue;
    deltas[m] = { p30: [], mrr: [] };
  }
  const ranked = new Map(methods.map((m) => {
    const rel = labels.filter((l) => l.positive).map((l) => (ranks.get(m) as Article[]).findIndex((a) => a.url === l.url));
    return [m, rel];
  }));
  const curRel = ranked.get('current')!;
  const rng = mulberry32(42);
  for (let b = 0; b < B; b++) {
    const idx: number[] = [];
    for (let i = 0; i < currentRelevant.length; i++) idx.push(Math.floor(rng() * currentRelevant.length));
    const curP = meanP30(curRel, idx);
    const curM = meanMrr(curRel, idx);
    for (const m of methods) {
      if (m === 'current') continue;
      const rel = ranked.get(m)!;
      deltas[m].p30.push(meanP30(rel, idx) - curP);
      deltas[m].mrr.push(meanMrr(rel, idx) - curM);
    }
  }
  return deltas;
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

// ---- main ----
const apiKey = process.env.OPENROUTER_API_KEY ?? '';
const semanticScores = apiKey ? await computeSemanticScores(apiKey) : {};
console.log(`semantic scores: ${Object.keys(semanticScores).length}`);

// In-pool starred entries as saved-article context (production-faithful; they
// are consumed as examples by Intelligence Next, so not eval labels).
const savedArticles = rawEntries
  .filter((e) => e.starred)
  .map((e) => ({
    id: e.id, title: e.title, summary: e.content.slice(0, 20000), content: e.content,
    sourceId: e.sourceId, starred: true, readLater: false,
  }));
console.log(`saved context: ${savedArticles.length}`);

const rankedByMethod = new Map<string, Article[]>();
for (const { value: algorithm } of INTERESTING_ALGORITHMS) {
  const t0 = Date.now();
  const ranked = rankInterestingArticles(
    articles, feedback, Date.parse('2026-12-07T12:00:00Z'),
    algorithm, { savedArticles }, {}, customWeights, semanticScores,
  );
  rankedByMethod.set(algorithm, ranked);
  const m = evaluate(ranked, labels, articles.length);
  console.log(`${algorithm.padEnd(20)} P@30 ${(m.p30 * 100).toFixed(1)}%  nDCG ${m.ndcg.toFixed(3)}  meanPosRank ${(m.meanRankFrac * 100).toFixed(1)}%  (${Date.now() - t0} ms)`);
}

const deltas = bootstrap(rankedByMethod, labels);
console.log('\nDelta vs current (95% bootstrap CI over positive labels):');
for (const [m, d] of Object.entries(deltas)) {
  const [plo, phi] = ci(d.p30);
  const [mlo, mhi] = ci(d.mrr);
  const wins = d.p30.filter((x) => x > 0).length;
  console.log(`${m.padEnd(20)} dP@30 [${(plo * 100).toFixed(1)}, ${(phi * 100).toFixed(1)}]%  dMRR [${mlo.toFixed(4)}, ${mhi.toFixed(4)}]  win ${wins}%`);
}
