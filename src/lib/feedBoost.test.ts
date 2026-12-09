import { describe, it, expect } from 'vitest';
import { normalizeBoostedFeeds, partitionByBoostedFeeds, MAX_BOOSTED_FEEDS } from './feedBoost';

type Row = { id: string; sourceId: string };
const row = (id: string, sourceId: string): Row => ({ id, sourceId });

describe('normalizeBoostedFeeds', () => {
  it('keeps non-empty feed ids and drops the rest', () => {
    expect(normalizeBoostedFeeds(['feed/1', '', '  ', 42, null, 'feed/2'])).toEqual(['feed/1', 'feed/2']);
  });

  it('dedupes while keeping the first occurrence order', () => {
    expect(normalizeBoostedFeeds(['feed/b', 'feed/a', 'feed/b'])).toEqual(['feed/b', 'feed/a']);
  });

  it('rejects non-array input', () => {
    expect(normalizeBoostedFeeds('feed/1')).toEqual([]);
    expect(normalizeBoostedFeeds(null)).toEqual([]);
    expect(normalizeBoostedFeeds({ 0: 'feed/1' })).toEqual([]);
  });

  it('caps at the sanity limit', () => {
    const many = Array.from({ length: MAX_BOOSTED_FEEDS + 10 }, (_, i) => `feed/${i}`);
    expect(normalizeBoostedFeeds(many)).toHaveLength(MAX_BOOSTED_FEEDS);
  });

  it('does not lowercase ids (they are opaque, not keywords)', () => {
    expect(normalizeBoostedFeeds(['feed/AbC'])).toEqual(['feed/AbC']);
  });
});

describe('partitionByBoostedFeeds', () => {
  it('moves boosted-feed articles ahead, both groups in input order', () => {
    const articles = [
      row('1', 'feed/a'),
      row('2', 'feed/b'),
      row('3', 'feed/c'),
      row('4', 'feed/b'),
      row('5', 'feed/a'),
    ];
    const { boosted, rest } = partitionByBoostedFeeds(articles, new Set(['feed/b']));
    expect(boosted.map((r) => r.id)).toEqual(['2', '4']);
    expect(rest.map((r) => r.id)).toEqual(['1', '3', '5']);
  });

  it('an empty boost set leaves everything in place', () => {
    const articles = [row('1', 'feed/a'), row('2', 'feed/b')];
    const { boosted, rest } = partitionByBoostedFeeds(articles, new Set());
    expect(boosted).toEqual([]);
    expect(rest.map((r) => r.id)).toEqual(['1', '2']);
  });

  it('does not mutate the input list', () => {
    const articles = [row('1', 'feed/a'), row('2', 'feed/b')];
    partitionByBoostedFeeds(articles, new Set(['feed/a']));
    expect(articles.map((r) => r.id)).toEqual(['1', '2']);
  });
});
