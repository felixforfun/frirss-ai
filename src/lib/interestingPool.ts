/**
 * The Interesting view ranks a candidate pool assembled from the loaded unread
 * stream. Two sizing rules keep that pool honest (diagnosis of 2026-12-09:
 * with a one-page pool, the head of the list was "what got published since the
 * last sync", not what matches the reader — the newest 50 unread were all
 * under two hours old, and one feed alone filled 63 of the newest 100).
 *
 * - `INTERESTING_PRELOAD_TARGET`: the view follows the continuation chain up
 *   to this many unread articles before settling, so the ranker can see past
 *   the last hour of publishing.
 * - `INTERESTING_POOL_FEED_CAP`: a chatty feed (aggregator, popular-bookmarks
 *   firehose) can fill the loaded window on its own. The cap keeps only the
 *   newest articles per feed for ranking; the surplus is never ranked and is
 *   folded behind a bottom toggle in the Interesting view (in load order,
 *   newest first) instead of forming a second wall of the same feed. Other
 *   views keep every article.
 */

/** Unread articles pulled before the Interesting view stops preloading. */
export const INTERESTING_PRELOAD_TARGET = 300;
/** Newest unread articles kept per feed in the ranking pool. */
export const INTERESTING_POOL_FEED_CAP = 10;

export interface FeedCapped<T> {
  /** Newest articles per feed, up to the cap — what gets ranked. */
  pool: T[];
  /** Overflow per feed, outside the ranking — folded in the Interesting view. */
  rest: T[];
}

/**
 * Partition a newest-first article list into a ranking pool and the surplus.
 * The first `cap` occurrences of each `sourceId` go to the pool; everything
 * after, per feed, goes to `rest` in load order.
 */
export function capPerFeed<T extends { sourceId: string }>(articles: readonly T[], cap: number): FeedCapped<T> {
  if (cap <= 0) return { pool: [...articles], rest: [] };
  const used = new Map<string, number>();
  const pool: T[] = [];
  const rest: T[] = [];
  for (const article of articles) {
    const count = used.get(article.sourceId) ?? 0;
    if (count < cap) {
      used.set(article.sourceId, count + 1);
      pool.push(article);
    } else {
      rest.push(article);
    }
  }
  return { pool, rest };
}
