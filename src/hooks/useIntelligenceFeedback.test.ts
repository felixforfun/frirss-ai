// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { ArticleFeedback } from '../api/intelligence';

const getArticleFeedback = vi.fn<() => Promise<ArticleFeedback[]>>();
vi.mock('../api/intelligence', () => ({ getArticleFeedback: () => getArticleFeedback() }));

import { useIntelligenceFeedback } from './useIntelligenceFeedback';
import { useRankEpochStore } from '../stores/rankEpochStore';

function deferred() {
  let resolve!: (rows: ArticleFeedback[]) => void;
  const promise = new Promise<ArticleFeedback[]>((done) => { resolve = done; });
  return { promise, resolve };
}

const vote = (articleId: string, value: 1 | -1): ArticleFeedback => ({
  articleId, url: '', title: articleId, summary: '', content: '', sourceId: 'feed/1', vote: value,
});

// A vote no longer refetches by event: the hook refreshes at rank-epoch
// boundaries (the epoch is what votes wait for). Bumping the store stands in
// for "the reader left the app and came back".
const bump = () => act(() => { useRankEpochStore.getState().bump(); });

afterEach(() => { getArticleFeedback.mockReset(); });

describe('useIntelligenceFeedback', () => {
  it('loads votes on mount and refetches at the next rank epoch', async () => {
    getArticleFeedback.mockResolvedValueOnce([vote('a', 1)]).mockResolvedValueOnce([vote('a', -1)]);
    const { result, unmount } = renderHook(() => useIntelligenceFeedback());
    await act(async () => {});
    expect(result.current).toEqual([vote('a', 1)]);

    await bump();
    expect(result.current).toEqual([vote('a', -1)]);
    unmount();
  });

  it('ignores an older response that arrives after a newer one', async () => {
    const initial = deferred();
    const afterVote = deferred();
    const afterUndo = deferred();
    getArticleFeedback
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(afterVote.promise)
      .mockReturnValueOnce(afterUndo.promise);
    const { result, unmount } = renderHook(() => useIntelligenceFeedback());
    await bump(); // vote saved
    await bump(); // vote undone

    await act(async () => { afterUndo.resolve([]); });
    await act(async () => { afterVote.resolve([vote('a', 1)]); });
    await act(async () => { initial.resolve([vote('stale', -1)]); });

    expect(result.current).toEqual([]);
    unmount();
  });

  it('keeps the last good snapshot when a refetch fails', async () => {
    getArticleFeedback.mockResolvedValueOnce([vote('a', 1)]).mockRejectedValueOnce(new Error('offline'));
    const { result, unmount } = renderHook(() => useIntelligenceFeedback());
    await act(async () => {});
    await bump();
    expect(result.current).toEqual([vote('a', 1)]);
    unmount();
  });
});
