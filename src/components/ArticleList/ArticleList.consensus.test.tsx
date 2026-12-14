// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import type { Article, Subscription } from '../../types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api/intelligence', () => ({
  getArticleFeedback: vi.fn(() => Promise.resolve([])),
  setArticleFeedback: vi.fn(() => Promise.resolve()),
  removeArticleFeedback: vi.fn(() => Promise.resolve()),
  getArticleOpens: vi.fn(() => Promise.resolve([])),
  recordArticleOpen: vi.fn(() => Promise.resolve()),
  getExternalSignals: vi.fn(() => Promise.resolve({ version: 2, signals: {}, pending: [] })),
  getCoverage: vi.fn(() => Promise.resolve({
    status: 'ok',
    coverage: {
      'https://example.com/1': { origins: 2, publishers: ['Alpha', 'Beta'], clusterId: 'c1', boost: 0.4, excluded: false },
      'https://example.com/2': { origins: 0, publishers: [], clusterId: '', boost: 0, excluded: false },
      'https://example.com/stale': { origins: 0, publishers: [], clusterId: '', boost: 0, excluded: true },
    },
    missing: [],
    provider: null,
  })),
  getSemanticScores: vi.fn(() => Promise.resolve({ status: 'ok', scores: {}, missing: [] })),
  getStoryGroups: vi.fn(() => Promise.resolve({ status: 'ok', groups: [], missing: [], provider: null })),
}));

vi.mock('../../lib/intelligenceRanking', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../lib/intelligenceRanking')>();
  return { ...real, rankInterestingArticles: vi.fn(real.rankInterestingArticles) };
});

import ArticleList from './ArticleList';
import { useFeedStore } from '../../stores/feedStore';
import { useUiStore } from '../../stores/uiStore';
import { rankInterestingArticles } from '../../lib/intelligenceRanking';
import { INTERESTING_ALGORITHM_STORAGE_KEY } from '../../hooks/useInterestingAlgorithm';
import { resetSessionRankCache } from '../../lib/rankSessionCache';

const article = (id: string, title: string, sourceId = 'feed/a'): Article => ({
  id, title, summary: title, content: `<p>${title}</p>`, author: '', url: `https://example.com/${id}`,
  source: sourceId, sourceId, published: Date.now(), read: false, starred: false, labels: [], tags: [],
});
const feeds = [
  { id: 'feed/a', title: 'Alpha', url: 'https://alpha.example/feed.xml', htmlUrl: 'https://alpha.example/' },
  { id: 'feed/b', title: 'Beta' },
] as Subscription[];
const ranker = vi.mocked(rankInterestingArticles);

// Custom weights default to consensus 40 (registered), so selecting Custom
// makes the acquisition fetch /coverage alongside the external signals.
function show() {
  useUiStore.setState({ layoutMode: 'desktop' });
  useFeedStore.setState({
    filter: 'interesting',
    loading: false,
    articles: [article('1', 'Rust compiler'), article('2', 'Garden tips', 'feed/b')],
    subscriptions: feeds,
    savedArticleSignals: [],
    selectedFeed: null,
    searchQuery: '',
  });
  return render(<ArticleList />);
}

beforeEach(() => {
  ranker.mockClear();
  localStorage.clear();
  resetSessionRankCache();
  localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'custom');
});
afterEach(cleanup);

describe('consensus evidence from /coverage', () => {
  it('feeds the coverage boost into the consensus evidence slot instead of only the counter', async () => {
    show();
    await vi.waitFor(() => {
      const withConsensus = ranker.mock.calls.some((call) =>
        call[5] && Object.values(call[5]).some((slots) => slots.consensus?.state === 'measured'));
      expect(withConsensus).toBe(true);
    });
    // The ranked evidence must carry the measured boost for the clustered
    // article and the informative zero for the uncovered one.
    const call = ranker.mock.calls.find((entry) =>
      entry[5] && Object.values(entry[5]).some((slots) => slots.consensus?.state === 'measured'))!;
    const evidence = call[5]!;
    expect(evidence['https://example.com/1']?.consensus).toMatchObject({ state: 'measured', value: 0.4 });
    expect(evidence['https://example.com/2']?.consensus).toMatchObject({ state: 'none' });
  });

  it('treats out-of-window coverage entries as neutral, not as a zero', async () => {
    show();
    await vi.waitFor(() => {
      expect(ranker.mock.calls.some((call) =>
        call[5] && Object.values(call[5]).some((slots) => slots.consensus?.state === 'measured'))).toBe(true);
    });
    const call = ranker.mock.calls.find((entry) =>
      entry[5] && Object.values(entry[5]).some((slots) => slots.consensus?.state === 'measured'))!;
    expect(call[5]!['https://example.com/stale']?.consensus).toMatchObject({ state: 'not-applicable' });
  });
});
