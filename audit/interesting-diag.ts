/**
 * Live diagnosis: is the head of the Interesting (intelligence-next) ranking
 * dominated by recency? Runs the REAL ranker on the real unread pool exported
 * from production (400 newest unread + full vote history) and decomposes the
 * head's scores into personal evidence vs freshness. A counterfactual run with
 * freshness switched off shows what the head would look like without it.
 */
import * as fs from 'node:fs';
import { explainIntelligenceNext } from '../src/lib/intelligenceNext';
import type { Article, ArticleFeedback } from '../src/lib/intelligenceRanking';

const diag = JSON.parse(fs.readFileSync('/b/diag.json', 'utf8'));
const NOW = Date.now();
const hour = 3_600_000;

const articles: Article[] = diag.entries.map((e: never | Record<string, unknown>, i: number) => {
  const r = e as Record<string, unknown>;
  return {
    id: String(r.id), title: r.title, summary: String(r.content ?? '').slice(0, 2000),
    content: r.content, author: '', url: r.website || r.feedUrl,
    source: r.source, sourceId: String(r.id) + ':' + String(r.sourceId ?? r.feedUrl),
    published: r.published, read: false, starred: !!r.starred, labels: [], tags: [],
  } as unknown as Article;
});
// group id: articles share the feed; the app passes article.sourceId — group by feed name here
articles.forEach((a) => { (a as unknown as Record<string, unknown>).sourceId = (a as unknown as Record<string, unknown>).source; });

const feedback: ArticleFeedback[] = diag.votes.map((v: Record<string, unknown>) => ({
  articleId: v.articleId, url: v.url, title: v.title, summary: v.summary ?? '',
  content: v.content ?? '', sourceId: v.sourceId, vote: v.vote,
}));

const feeds = [...new Set(articles.map((a) => a.source))];
const context = {
  subscriptions: feeds.map((name) => ({
    id: name, title: name, categories: [],
    url: '', htmlUrl: '',
  })),
  savedArticles: [],
};

function head(rows: ReturnType<typeof explainIntelligenceNext>, n = 30) {
  return rows.slice(0, n);
}

function describe(label: string, rows: ReturnType<typeof explainIntelligenceNext>, pool: Article[]) {
  const top = head(rows);
  const ages = top.map((r) => (NOW - (r.article.published || NOW)) / hour);
  const sources = top.map((r) => r.article.source);
  const distinct = new Set(sources);
  const within = (h: number) => ages.filter((a) => a <= h).length;
  console.log(`\n===== ${label} (pool ${pool.length}) =====`);
  console.log(`top-30 age: min ${ages[0].toFixed(1)}h, median ${[...ages].sort((a, b) => a - b)[15].toFixed(1)}h, max ${ages[ages.length - 1].toFixed(1)}h`);
  console.log(`top-30: ≤1h ${within(1)}/30, ≤2h ${within(2)}/30, ≤6h ${within(6)}/30, distinct sources ${distinct.size}`);
  const bySource: Record<string, number> = {};
  for (const s of sources) bySource[s] = (bySource[s] ?? 0) + 1;
  console.log('top-30 sources:', JSON.stringify(bySource));
  console.log('rank | age | source | score | components (up/sav/sub/own | fresh | conf)');
  for (const [i, r] of top.entries()) {
    const e = r.evidence;
    const age = ((NOW - (r.article.published || NOW)) / hour).toFixed(1);
    console.log(
      `${String(i + 1).padStart(2)} | ${age.padStart(6)}h | ${String(r.article.source).slice(0, 24).padEnd(24)} | ${r.score.toFixed(3).padStart(6)} | up ${e.upvote.toFixed(2)} sav ${e.saved.toFixed(2)} sub ${e.subscription.toFixed(2)} own ${e.ownFeed.toFixed(2)} | fr ${e.freshness.toFixed(2)} | conf ${e.confidence.toFixed(2)} | ${r.article.title.slice(0, 44)}`,
    );
  }
}

// What does the whole pool look like? (age + how much evidence exists at all)
const poolAges = articles.map((a) => (NOW - (a.published || NOW)) / hour).sort((a, b) => a - b);
console.log(`pool age: p10 ${poolAges[39].toFixed(1)}h, median ${poolAges[199].toFixed(1)}h, p90 ${poolAges[359].toFixed(1)}h`);
const withEvidence = articles.filter((a) => {
  // proxy: title tokens of votes overlap is the ranker's job; here just report vote count
  return false;
});

const base = explainIntelligenceNext(articles, feedback, NOW, context);
describe('as shipped (freshnessShare 0.3, tieBreak 0.02)', base, articles);

// Counterfactual: no freshness influence at all
const noFresh = explainIntelligenceNext(articles, feedback, NOW, context, { freshnessShare: 0, freshnessTieBreak: 0 });
describe('counterfactual: freshnessShare 0, tieBreak 0', noFresh, articles);

// How much does the head change?
const keyOf = (r: { article: Article }) => r.article.id;
const baseHead = head(base).map(keyOf);
const noFreshHead = head(noFresh).map(keyOf);
const overlap = baseHead.filter((id) => noFreshHead.includes(id)).length;
console.log(`\nhead overlap as-shipped vs no-freshness: ${overlap}/30`);

// Evidence mass in the pool: how many candidates have ANY personal support?
const scored = base.map((r) => r.evidence);
const anyPersonal = scored.filter((e) => e.upvote > 0.01 || e.saved > 0.01 || e.subscription > 0.01).length;
const strongPersonal = scored.filter((e) => (e.upvote + e.saved + e.subscription) > 0.3).length;
console.log(`pool: ${anyPersonal}/${articles.length} with any personal support, ${strongPersonal}/${articles.length} with support > 0.3`);

// ---- App-faithful pools: the Interesting view ranks only the pages actually loaded ----
for (const size of [50, 100]) {
  const slice = articles.slice(0, size);
  const ages = slice.map((a) => (NOW - (a.published || NOW)) / hour);
  const src: Record<string, number> = {};
  for (const a of slice) src[a.source] = (src[a.source] ?? 0) + 1;
  const recent = Object.entries(src).filter(([, n]) => {
    const first = slice.find((a) => a.source === a.source);
    return true;
  });
  console.log(`\n##### pool = newest ${size} unread: ≤1h ${ages.filter((a) => a <= 1).length}, ≤2h ${ages.filter((a) => a <= 2).length}, ≤3h ${ages.filter((a) => a <= 3).length}`);
  const bySrc: Record<string, number> = {};
  for (const a of slice) bySrc[a.source] = (bySrc[a.source] ?? 0) + 1;
  console.log('sources:', JSON.stringify(bySrc));
  const ranked = explainIntelligenceNext(slice, feedback, NOW, context);
  const top = ranked.slice(0, 12);
  console.log(`top-12 of ${size}-pool: ages ${top.map((r) => ((NOW - (r.article.published || NOW)) / hour).toFixed(1)).join(', ')}h`);
  for (const r of top) {
    console.log(`  ${(((NOW - (r.article.published || NOW)) / hour)).toFixed(1).padStart(5)}h ${String(r.article.source).slice(0, 22).padEnd(22)} up ${r.evidence.upvote.toFixed(2)} sub ${r.evidence.subscription.toFixed(2)} | ${r.article.title.slice(0, 50)}`);
  }
}
