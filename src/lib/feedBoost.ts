/**
 * Feed boosts (Dec 2026): feeds the reader pins to the top of the Interesting
 * view via the sidebar's right-click menu — "Boost this feed". Same
 * architecture as priorityKeywords (see that file's header): a post-step on
 * the ranked list, not a ranker change, so toggling a boost reorders
 * instantly without re-consulting the ranker, under any selected method.
 *
 * Semantics:
 * - the Interesting list splits into three groups, each keeping its internal
 *   ranked order: keyword-pinned articles → boosted-feed articles → the rest;
 * - keyword pins stay above boosts — a keyword is more specific intent than
 *   a feed, and a keyword-matched article from a boosted feed stays in the
 *   keyword group;
 * - the per-feed cap of `interestingPool` stays in force, so a boosted feed
 *   pins its newest capped unread articles and its surplus stays outside the
 *   ranking (folded behind the Interesting view's bottom toggle). Boost
 *   decides what is shown first, the cap decides what is ranked — that keeps
 *   this a pure reorder and keeps one boosted feed from flooding the head.
 */

/** Generous sanity cap; boosts are few by nature (a handful of feeds). */
export const MAX_BOOSTED_FEEDS = 50;

/** Trim, drop empties/dupes, cap. Feed IDs are opaque strings (`feed/<id>`). */
export function normalizeBoostedFeeds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!id) continue;
    if (seen.size >= MAX_BOOSTED_FEEDS) break;
    seen.add(id);
  }
  return [...seen];
}

export interface BoostPartitioned<T> {
  /** Articles from boosted feeds, in input order. */
  boosted: T[];
  /** Everything else, in input order. */
  rest: T[];
}

/** Stable partition by `sourceId` membership in the boosted set. */
export function partitionByBoostedFeeds<T extends { sourceId: string }>(
  articles: readonly T[],
  boosted: ReadonlySet<string>,
): BoostPartitioned<T> {
  const boostedGroup: T[] = [];
  const rest: T[] = [];
  for (const article of articles) {
    if (boosted.size > 0 && boosted.has(article.sourceId)) boostedGroup.push(article);
    else rest.push(article);
  }
  return { boosted: boostedGroup, rest };
}
