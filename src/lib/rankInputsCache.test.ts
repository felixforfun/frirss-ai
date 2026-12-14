import { describe, it, expect } from 'vitest';
import {
  coversEpoch, loadRankInputs, saveRankInputs,
  RANK_INPUTS_STORAGE_KEY, RANK_INPUTS_TTL_MS, type RankInputs,
} from './rankInputsCache';

const memStore = () => {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  };
};

const inputs = (over: Partial<RankInputs> = {}): RankInputs => ({
  serverId: 'srv1',
  semantic: false,
  sourcesKey: 'consensus+github',
  stories: true,
  evidence: { 'https://a': { consensus: { state: 'measured', value: 0.5, source: 'consensus', fetchedAt: 1 } } },
  scores: {},
  coverage: {},
  storiesData: { status: 'ok', groups: [], missing: [], provider: null },
  ...over,
});

describe('saveRankInputs / loadRankInputs', () => {
  it('round-trips the published inputs for the same server', () => {
    const store = memStore();
    saveRankInputs(inputs(), store, 1_000);
    const loaded = loadRankInputs('srv1', 2_000, store);
    expect(loaded?.evidence['https://a']?.consensus?.value).toBe(0.5);
    expect(loaded?.storiesData).not.toBeNull();
  });

  it('expires past the TTL, and distrusts a timestamp from the future (clock change)', () => {
    const store = memStore();
    saveRankInputs(inputs(), store, 1_000);
    expect(loadRankInputs('srv1', 1_000 + RANK_INPUTS_TTL_MS, store)).toBeNull();
    saveRankInputs(inputs(), store, 10_000_000);
    expect(loadRankInputs('srv1', 1_000_000, store)).toBeNull();
  });

  it('never returns another server\'s inputs', () => {
    const store = memStore();
    saveRankInputs(inputs(), store, 1_000);
    expect(loadRankInputs('srv2', 1_001, store)).toBeNull();
  });

  it('returns null for malformed payloads, wrong versions and a missing storage', () => {
    const store = memStore();
    store.setItem(RANK_INPUTS_STORAGE_KEY, '{not json');
    expect(loadRankInputs('srv1', 1_000, store)).toBeNull();
    store.setItem(RANK_INPUTS_STORAGE_KEY, JSON.stringify({ version: 2, savedAt: 1_000, serverId: 'srv1' }));
    expect(loadRankInputs('srv1', 1_000, store)).toBeNull();
    expect(loadRankInputs('srv1', 1_000, undefined)).toBeNull();
  });

  it('removes the legacy order snapshot on write and never throws on a failing storage', () => {
    const store = memStore();
    store.setItem('frirss_lastRankedOrder', '{"version":2}');
    saveRankInputs(inputs(), store, 1_000);
    expect(store.getItem('frirss_lastRankedOrder')).toBeNull();
    const failing = { setItem: () => { throw new Error('QuotaExceededError'); } };
    expect(() => saveRankInputs(inputs(), failing as never, 1_000)).not.toThrow();
  });
});

describe('coversEpoch', () => {
  it('covers when the enabled channel set matches and every channel has data', () => {
    expect(coversEpoch(inputs(), { semantic: false, sourcesKey: 'consensus+github', stories: true })).toBe(true);
  });

  it('does not cover a changed channel set (slider / source toggle must refetch)', () => {
    expect(coversEpoch(inputs(), { semantic: false, sourcesKey: 'consensus', stories: true })).toBe(false);
    expect(coversEpoch(inputs(), { semantic: true, sourcesKey: 'consensus+github', stories: true })).toBe(false);
    expect(coversEpoch(inputs(), { semantic: false, sourcesKey: 'consensus+github', stories: false })).toBe(false);
  });

  it('does not cover an enabled channel with no data', () => {
    expect(coversEpoch(inputs({ scores: {} }), { semantic: true, sourcesKey: 'consensus+github', stories: true })).toBe(false);
    expect(coversEpoch(inputs({ evidence: {} }), { semantic: false, sourcesKey: 'consensus+github', stories: true })).toBe(false);
    expect(coversEpoch(inputs({ storiesData: null }), { semantic: false, sourcesKey: 'consensus+github', stories: true })).toBe(false);
  });

  it('disabled channels never block', () => {
    expect(coversEpoch(
      inputs({ sourcesKey: '', semantic: false, stories: false, scores: {}, evidence: {}, storiesData: null }),
      { semantic: false, sourcesKey: '', stories: false },
    )).toBe(true);
  });
});
