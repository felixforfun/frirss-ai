import { describe, it, expect } from 'vitest';
import {
  loadRankedOrderSnapshot, saveRankedOrderSnapshot,
  RANKED_ORDER_STORAGE_KEY, RANKED_ORDER_REPLAY_TTL_MS,
} from './rankedOrderSnapshot';

const memStore = () => {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
  };
};

const snapshot = (over: Record<string, unknown> = {}) => ({
  version: 2,
  algorithm: 'custom',
  weightsKey: '{"w":1}',
  savedAt: 1_000_000,
  keys: ['a', 'b'],
  ...over,
});

describe('loadRankedOrderSnapshot', () => {
  it('returns a fresh v2 snapshot', () => {
    const store = memStore();
    store.setItem(RANKED_ORDER_STORAGE_KEY, JSON.stringify(snapshot()));
    const loaded = loadRankedOrderSnapshot(store, 1_000_000 + 60_000);
    expect(loaded?.keys).toEqual(['a', 'b']);
  });

  it('ignores a snapshot older than the replay window', () => {
    const store = memStore();
    store.setItem(RANKED_ORDER_STORAGE_KEY, JSON.stringify(snapshot()));
    expect(loadRankedOrderSnapshot(store, 1_000_000 + RANKED_ORDER_REPLAY_TTL_MS)).toBeNull();
  });

  it('ignores the legacy v1 snapshot (no version, no savedAt)', () => {
    const store = memStore();
    store.setItem(RANKED_ORDER_STORAGE_KEY, JSON.stringify({ algorithm: 'custom', weightsKey: 'x', keys: ['a'] }));
    expect(loadRankedOrderSnapshot(store, 1_000_000)).toBeNull();
  });

  it('distrusts a timestamp far in the future (clock change)', () => {
    const store = memStore();
    store.setItem(RANKED_ORDER_STORAGE_KEY, JSON.stringify(snapshot({ savedAt: 2_000_000 })));
    expect(loadRankedOrderSnapshot(store, 1_000_000)).toBeNull();
  });

  it('ignores malformed payloads and missing storage', () => {
    const store = memStore();
    store.setItem(RANKED_ORDER_STORAGE_KEY, '{not json');
    expect(loadRankedOrderSnapshot(store, 1_000_000)).toBeNull();
    expect(loadRankedOrderSnapshot(undefined, 1_000_000)).toBeNull();
  });
});

describe('saveRankedOrderSnapshot', () => {
  it('writes version and savedAt with the order', () => {
    const store = memStore();
    saveRankedOrderSnapshot({ algorithm: 'custom', weightsKey: '{"w":1}', keys: ['b', 'a'] }, store, 1_234);
    const raw = JSON.parse(store.getItem(RANKED_ORDER_STORAGE_KEY)!);
    expect(raw).toMatchObject({ version: 2, savedAt: 1_234, algorithm: 'custom', weightsKey: '{"w":1}', keys: ['b', 'a'] });
  });

  it('never throws on a failing storage (quota / privacy mode)', () => {
    const failing = { setItem: () => { throw new Error('QuotaExceededError'); } };
    expect(() => saveRankedOrderSnapshot({ algorithm: 'custom', weightsKey: '', keys: [] }, failing as never)).not.toThrow();
  });
});
