import { describe, it, expect } from 'vitest';
import { capPerFeed, INTERESTING_POOL_FEED_CAP, INTERESTING_PRELOAD_TARGET } from './interestingPool';

type Row = { id: string; sourceId: string };
const row = (id: string, sourceId: string): Row => ({ id, sourceId });

describe('capPerFeed', () => {
  it('keeps the newest articles per feed and sends the surplus to rest', () => {
    const articles = [
      row('a1', 'feed/A'),
      row('a2', 'feed/A'),
      row('b1', 'feed/B'),
      row('a3', 'feed/A'),
    ];
    const { pool, rest } = capPerFeed(articles, 2);
    expect(pool.map((r) => r.id)).toEqual(['a1', 'a2', 'b1']);
    expect(rest.map((r) => r.id)).toEqual(['a3']);
  });

  it('counts feeds independently', () => {
    const articles = [
      row('a1', 'feed/A'), row('a2', 'feed/A'), row('a3', 'feed/A'),
      row('b1', 'feed/B'), row('b2', 'feed/B'),
    ];
    const { pool, rest } = capPerFeed(articles, 2);
    expect(pool.map((r) => r.id)).toEqual(['a1', 'a2', 'b1', 'b2']);
    expect(rest.map((r) => r.id)).toEqual(['a3']);
  });

  it('keeps everything when no feed reaches the cap', () => {
    const articles = [row('a1', 'feed/A'), row('b1', 'feed/B')];
    const { pool, rest } = capPerFeed(articles, 10);
    expect(pool).toHaveLength(2);
    expect(rest).toEqual([]);
  });

  it('a cap of 0 or a negative cap disables capping', () => {
    const articles = [row('a1', 'feed/A'), row('a2', 'feed/A')];
    expect(capPerFeed(articles, 0).pool).toHaveLength(2);
    expect(capPerFeed(articles, -1).rest).toEqual([]);
  });

  it('does not mutate the input list', () => {
    const articles = [row('a1', 'feed/A'), row('a2', 'feed/A'), row('a3', 'feed/A')];
    capPerFeed(articles, 1);
    expect(articles.map((r) => r.id)).toEqual(['a1', 'a2', 'a3']);
  });

  it('shipped defaults stay in sync with the diagnosis ranges', () => {
    // 300 unread ≈ six pages of 50 — deep enough to see past a sync burst.
    expect(INTERESTING_PRELOAD_TARGET).toBe(300);
    // 10 per feed keeps a firehose feed from flooding the pool without
    // starving genuinely prolific sources the reader follows.
    expect(INTERESTING_POOL_FEED_CAP).toBe(10);
  });
});
