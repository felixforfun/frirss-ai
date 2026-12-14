import { describe, it, expect, beforeEach } from 'vitest';
import {
  coversEpoch, readSessionRankInputs, writeSessionRankInputs, resetSessionRankCache,
  RANK_INPUTS_CACHE_TTL_MS,
} from './rankSessionCache';

const inputs = (over: Record<string, unknown> = {}) => ({
  serverId: 'srv1',
  savedAt: 0,
  semantic: false,
  sourcesKey: 'consensus+github',
  stories: true,
  evidence: { 'https://a': {} } as never,
  scores: {} as never,
  coverage: {} as never,
  storiesData: { status: 'ok', groups: [], missing: [], provider: null } as never,
  ...over,
});

beforeEach(() => resetSessionRankCache());

describe('session rank cache', () => {
  it('returns what was written for the same server within the TTL', () => {
    writeSessionRankInputs(inputs(), 1_000);
    expect(readSessionRankInputs('srv1', 1_000 + 60_000)).not.toBeNull();
  });

  it('expires after the TTL', () => {
    writeSessionRankInputs(inputs(), 1_000);
    expect(readSessionRankInputs('srv1', 1_000 + RANK_INPUTS_CACHE_TTL_MS)).toBeNull();
  });

  it('is scoped to the server: an account switch never reuses inputs', () => {
    writeSessionRankInputs(inputs(), 1_000);
    expect(readSessionRankInputs('srv2', 1_001)).toBeNull();
  });

  it('returns null on a fresh session', () => {
    expect(readSessionRankInputs('srv1')).toBeNull();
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

  it('does not cover an enabled channel with no published data', () => {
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
