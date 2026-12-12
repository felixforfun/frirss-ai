import db from './db.js';
import { decrypt } from './crypto.js';
import { fetchUpstream } from './routes/proxy.js';
import { resolveEmbeddingProvider } from './semanticEmbeddings.js';
import { semanticEmbeddingsFor } from './semanticEmbeddingService.js';
import { embeddingCacheKey, embeddingText, SEMANTIC_PREP_VERSION } from './semanticScoring.js';
import { STORY_PREP_VERSION } from './storyGroups.js';

// ── Ranking pre-warm ────────────────────────────────────────────────────
// The Interesting view embeds its candidates on first open (ranking texts,
// prep v1) and clusters full texts for story rows (prep v2). Without a
// pre-warm the reader watches that fill happen: the head of the list is
// scored while the tail still shows the fallback order.
//
// This worker runs right after each background stream sync (worker.ts) and
// makes sure every vector the next open will need already exists in the
// embedding cache. The client endpoints are unchanged: with warm vectors
// they answer from cache in well under a second, so the list arrives
// ranked. Cost is delta-only — vectors persist a year, so a cycle embeds
// just the articles that arrived since the last one (pennies per month).

const ENABLED = process.env.RANK_PREWARM !== '0';
/** Reader-active window, e.g. "06:00-23:30" in RANK_PREWARM_TZ; empty = always. */
const WINDOW = (process.env.RANK_PREWARM_WINDOW || '').trim();
const TIMEZONE = (process.env.RANK_PREWARM_TZ || 'UTC').trim();
/** How many unread candidates to keep warm (mirrors INTERESTING_PRELOAD_TARGET). */
const CANDIDATES = Math.max(1, parseInt(process.env.RANK_PREWARM_CANDIDATES || '300', 10));
/** Per-feed cap for the warm pool (mirrors INTERESTING_POOL_FEED_CAP). */
const FEED_CAP = 10;
/** Provider-call sizes: ranking texts are short, story texts up to 5000 chars. */
const RANK_BATCH = Math.max(1, parseInt(process.env.RANK_PREWARM_RANK_BATCH || '64', 10));
const STORY_BATCH = Math.max(1, parseInt(process.env.RANK_PREWARM_STORY_BATCH || '8', 10));
/** Pause between provider calls so the worker never competes with a reader for rate limit. */
const BATCH_DELAY_MS = Math.max(0, parseInt(process.env.RANK_PREWARM_BATCH_DELAY_MS || '1000', 10));
const MAX_BATCHES_PER_CYCLE = Math.max(1, parseInt(process.env.RANK_PREWARM_MAX_BATCHES || '80', 10));

const BASE = '/api/greader.php/reader/api/0';
const XT_READ = 'user%2F-%2Fstate%2Fcom.google%2Fread'; // URLSearchParams-encoded

function minutesInWindow(): number {
  // "HH:MM" in the configured timezone; overnight windows (23:00-06:00) wrap.
  const parts = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit', minute: '2-digit', hour12: false, timeZone: TIMEZONE,
  }).format(new Date()).split(':').map(Number);
  return (parts[0] % 24) * 60 + parts[1];
}

function activeWindowOpen(): boolean {
  if (!WINDOW) return true;
  const [from, to] = WINDOW.split('-').map((edge) => edge.trim());
  const parse = (edge: string): number | null => {
    const match = /^(\d{1,2}):(\d{2})$/.exec(edge);
    return match ? Number(match[1]) * 60 + Number(match[2]) : null;
  };
  const start = parse(from);
  const end = parse(to);
  if (start === null || end === null) return true; // malformed: never freeze the reader out
  const now = minutesInWindow();
  return start <= end ? now >= start && now < end : now >= start || now < end;
}

interface PrewarmRow {
  user_id: number;
  url: string;
  freshrss_token: string;
}

/** The article text the client would send, mirrored from feedStore.normalizeArticle. */
interface WarmArticle {
  url: string;
  title: string;
  summary: string;
  content: string;
  sourceId: string;
}

function extractArticles(item: Record<string, unknown>): WarmArticle | null {
  const canonical = item.canonical as Array<{ href?: string }> | undefined;
  const alternate = item.alternate as Array<{ href?: string }> | undefined;
  const url = canonical?.[0]?.href || alternate?.[0]?.href || '';
  if (!/^https?:\/\//i.test(url)) return null;
  const summaryHtml = (item.summary as { content?: string } | undefined)?.content || '';
  const contentHtml = (item.content as { content?: string } | undefined)?.content || summaryHtml;
  const origin = item.origin as { streamId?: string } | undefined;
  return {
    url,
    title: typeof item.title === 'string' ? item.title : '',
    // Exactly the client's summary: tag-stripped, 200 chars.
    summary: summaryHtml.replace(/<[^>]*>/g, '').slice(0, 200),
    content: contentHtml,
    sourceId: origin?.streamId || '',
  };
}

/** Embed the missing jobs in bounded provider calls; returns how many keys ended up covered. */
async function embedMissing(
  jobs: Array<{ key: string; text: string }>,
  maxEmbeds: number,
  prepVersion: number,
): Promise<number> {
  const provider = resolveEmbeddingProvider();
  if (!provider) return 0;
  let covered = 0;
  let pending = jobs;
  for (let batch = 0; batch < MAX_BATCHES_PER_CYCLE && pending.length; batch++) {
    // semanticEmbeddingsFor reads the cache first, so each call only pays
    // for what is actually missing.
    const result = await semanticEmbeddingsFor(provider, pending, maxEmbeds, prepVersion);
    covered += pending.length - result.notAttempted.size - result.failures;
    if (!result.notAttempted.size && !result.failures) break;
    pending = pending.filter((job) => result.notAttempted.has(job.key));
    if (!pending.length || result.failures) break; // a failed wave retries next cycle
    await new Promise((resolve) => setTimeout(resolve, BATCH_DELAY_MS));
  }
  return covered;
}

async function prewarmUser(row: PrewarmRow): Promise<void> {
  const provider = resolveEmbeddingProvider();
  if (!provider) return;
  // The stored token is encrypted (worker.ts decrypts the same way); an
  // undecrypted token would fetch a 401 and silently warm nothing.
  const token = decrypt(row.freshrss_token);
  if (!token) return;
  const serverUrl = row.url.replace(/\/+$/, '');

  // The Interesting view ranks the loaded unread stream (preloaded to
  // CANDIDATES, capped per feed). One upstream fetch covers its whole pool.
  const target = `${serverUrl}${BASE}/stream/contents/user/-/state/com.google/reading-list?output=json&n=${CANDIDATES}&xt=${XT_READ}`;
  const resp = await fetchUpstream(target, {
    headers: { Authorization: `GoogleLogin auth=${token}`, Accept: 'application/json' },
  });
  if (!resp.ok) return;
  const payload = JSON.parse(await resp.text()) as { items?: Array<Record<string, unknown>> };
  const used = new Map<string, number>();
  const pool: WarmArticle[] = [];
  const seenUrls = new Set<string>();
  for (const item of payload.items ?? []) {
    const article = extractArticles(item);
    if (!article || seenUrls.has(article.url)) continue;
    seenUrls.add(article.url);
    const count = used.get(article.sourceId) ?? 0;
    if (count >= FEED_CAP) continue;
    used.set(article.sourceId, count + 1);
    pool.push(article);
  }
  if (!pool.length) return;

  // Ranking texts (prep v1): clean(title) + "\n" + clean(200-char summary).
  const rankJobs = pool.map((article) => {
    const text = embeddingText(article.title, article.summary);
    return { key: embeddingCacheKey(provider.model, text), text };
  });
  // Story texts (prep v2): clean(title) + "\n" + clean(full content), the
  // client sends raw HTML sliced at 12000 and the server cleans it.
  const storyJobs = pool
    .filter((article) => article.content.trim())
    .map((article) => {
      const text = embeddingText(article.title, article.content.slice(0, 12000));
      return { key: embeddingCacheKey(provider.model, text), text };
    });

  // Reference (vote) embeddings: one-time costs, then cached; warming them
  // means even a brand-new voter's first open is fully scored.
  const votes = db.prepare(
    'SELECT title, summary, content FROM intelligence_feedback WHERE user_id = ? AND vote IN (-1, 1)',
  ).all(row.user_id) as Array<{ title: string; summary: string; content: string }>;
  const refJobs = votes.map((vote) => {
    const text = embeddingText(vote.title, vote.summary || vote.content || '');
    return { key: embeddingCacheKey(provider.model, text), text };
  });

  const started = Date.now();
  const refs = await embedMissing(refJobs, RANK_BATCH, SEMANTIC_PREP_VERSION);
  const ranks = await embedMissing(rankJobs, RANK_BATCH, SEMANTIC_PREP_VERSION);
  const stories = await embedMissing(storyJobs, STORY_BATCH, STORY_PREP_VERSION);
  if (refs + ranks + stories) {
    console.log(`[prewarm] user ${row.user_id}: ${ranks} ranking, ${stories} story, ${refs} reference vectors covered in ${Date.now() - started}ms`);
  }
}

let prewarming = false;

/**
 * Called from the stream-sync cycle (worker.ts): warms the ranking and
 * story vectors of every active user inside the configured window.
 * Failures leave nothing cached; the next cycle retries.
 */
export async function prewarmRankings(users: PrewarmRow[]): Promise<void> {
  if (!ENABLED || !activeWindowOpen()) return;
  if (!prewarming) {
    prewarming = true;
    try {
      for (const user of users) {
        try {
          await prewarmUser(user);
        } catch (error) {
          console.error('[prewarm] user error:', (error as Error).message);
        }
      }
    } finally {
      prewarming = false;
    }
  }
}
