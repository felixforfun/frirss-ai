// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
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
  getStoryGroups: vi.fn(() => Promise.resolve({ status: 'ok', groups: [], missing: [], provider: null })),
}));
vi.mock('../../lib/intelligenceRanking', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../lib/intelligenceRanking')>();
  return { ...real, rankInterestingArticles: vi.fn(real.rankInterestingArticles) };
});

import ArticleList from './ArticleList';
import { useFeedStore } from '../../stores/feedStore';
import { useUiStore } from '../../stores/uiStore';
import { rankInterestingArticles, type SavedArticleSignal } from '../../lib/intelligenceRanking';
import { INTERESTING_ALGORITHM_STORAGE_KEY } from '../../hooks/useInterestingAlgorithm';
import { useRankEpochStore } from '../../stores/rankEpochStore';
import { INTERESTING_POOL_FEED_CAP } from '../../lib/interestingPool';
import { getArticleFeedback, getStoryGroups, type ArticleFeedback } from '../../api/intelligence';

import { RANK_INPUTS_TTL_MS } from '../../lib/rankInputsCache';

const article = (id: string, title: string, sourceId = 'feed/a'): Article => ({
  id, title, summary: title, content: `<p>${title}</p>`, author: '', url: `https://example.com/${id}`,
  source: sourceId, sourceId, published: Date.now(), read: false, starred: false, labels: [], tags: [],
});
const feeds = [
  { id: 'feed/a', title: 'Alpha', url: 'https://alpha.example/feed.xml', htmlUrl: 'https://alpha.example/' },
  { id: 'feed/b', title: 'Beta' },
] as Subscription[];
const ranker = vi.mocked(rankInterestingArticles);
const initial = { feed: useFeedStore.getState(), ui: useUiStore.getState() };
const signal = (id: string): SavedArticleSignal => ({ id, title: `Saved ${id}`, summary: '', content: '', sourceId: 'feed/a', starred: true, readLater: false });
const contextOfCall = (call: number) => ranker.mock.calls.at(call)![4]!;
// Lets the article pool settle (ARTICLE_SETTLE_MS elapses, then the flush
// act lets the settle-triggered publish fire before the assertions).
const settleEpoch = async () => {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 900)); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
};

function show(filter: 'interesting' | 'all', layoutMode: 'desktop' | 'mobile', savedArticleSignals: SavedArticleSignal[] | null = []) {
  useUiStore.setState({ layoutMode });
  useFeedStore.setState({
    filter,
    loading: false,
    articles: [article('1', 'Rust compiler'), article('2', 'Garden tips', 'feed/b')],
    subscriptions: feeds,
    savedArticleSignals,
    selectedFeed: null,
    searchQuery: '',
  });
  return render(<ArticleList />);
}

beforeEach(() => {
  ranker.mockClear();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  useFeedStore.setState(initial.feed, true);
  useUiStore.setState(initial.ui, true);
  localStorage.clear();
});

describe('ArticleList — Interesting algorithm choice', () => {
  it('desktop: the toolbar offers Intelligence Next and remembers the choice', () => {
    show('interesting', 'desktop');
    const select = screen.getByRole('combobox', { name: 'articleList.rankingAlgorithmLabel' }) as HTMLSelectElement;
    expect(select.value).toBe('custom');
    expect([...select.options].map((o) => o.value)).toContain('intelligence-next');
    fireEvent.change(select, { target: { value: 'intelligence-next' } });
    expect(localStorage.getItem(INTERESTING_ALGORITHM_STORAGE_KEY)).toBe('intelligence-next');
    expect(ranker).toHaveBeenLastCalledWith(
      expect.any(Array), expect.any(Array), expect.any(Number), 'intelligence-next',
      expect.objectContaining({
        subscriptions: [
          // The URLs let it group feeds by publisher.
          { id: 'feed/a', title: 'Alpha', categories: [], url: 'https://alpha.example/feed.xml', htmlUrl: 'https://alpha.example/' },
          { id: 'feed/b', title: 'Beta', categories: [] },
        ],
        savedArticles: [],
      }),
      expect.anything(), // external signals map
      expect.anything(), // custom ranking weights
      expect.anything(), // semantic scores map
    );
  });

  it('mobile: the View options sheet offers the same choice', () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'personal-news');
    show('interesting', 'mobile');
    expect(screen.queryByRole('combobox', { name: 'articleList.rankingAlgorithmLabel' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'articleList.viewOptions' }));
    const select = screen.getByRole('combobox', { name: 'articleList.rankingAlgorithmLabel' }) as HTMLSelectElement;
    expect(select.value).toBe('personal-news');
    expect([...select.options].map((o) => o.textContent)).toContain('Intelligence Next');
  });

  it('Current and the other non-context algorithms get no context, so polls and feed edits do not re-rank them', () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'current');
    show('interesting', 'desktop');
    expect(ranker).toHaveBeenCalledTimes(1);
    expect(ranker.mock.calls[0][4]).toEqual({});
    act(() => {
      useFeedStore.setState({
        subscriptions: [...feeds, { id: 'feed/c', title: 'Gamma' } as Subscription],
        savedArticleSignals: [{ id: 'x', title: 'Saved', summary: '', content: '', sourceId: 'feed/a', starred: true, readLater: false }],
      });
    });
    expect(ranker).toHaveBeenCalledTimes(1);
  });

  it('Intelligence Next adopts background context changes at the next re-rank, not mid-read', async () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'intelligence-next');
    show('interesting', 'desktop', null);
    expect(ranker).toHaveBeenCalledTimes(1);
    expect(contextOfCall(0).savedArticles).toEqual([]);
    // A refresh that only rebuilds the subscription objects changes nothing.
    act(() => { useFeedStore.setState({ subscriptions: feeds.map((feed) => ({ ...feed })) }); });
    expect(ranker).toHaveBeenCalledTimes(1);
    // A new subscription waits: the list on screen keeps its order.
    const gamma = { id: 'feed/c', title: 'Gamma' } as Subscription;
    act(() => { useFeedStore.setState({ subscriptions: [...feeds, gamma] }); });
    expect(ranker).toHaveBeenCalledTimes(1);
    // The first favourites snapshot to load is used right away, with the latest subscriptions.
    act(() => { useFeedStore.setState({ savedArticleSignals: [signal('x')] }); });
    expect(ranker).toHaveBeenCalledTimes(2);
    expect(contextOfCall(1).savedArticles).toEqual([signal('x')]);
    expect(contextOfCall(1).subscriptions?.map((feed) => feed.id)).toEqual(['feed/a', 'feed/b', 'feed/c']);
    // A later poll that changes the favourites waits as well…
    act(() => { useFeedStore.setState({ savedArticleSignals: [signal('x'), signal('y')] }); });
    // …and so does a new article: nothing re-ranks mid-epoch.
    act(() => { useFeedStore.setState({ articles: [...useFeedStore.getState().articles, article('3', 'Telescope news', 'feed/c')] }); });
    expect(ranker).toHaveBeenCalledTimes(2);
    // The epoch's publish (once the article pool settles) ranks the full
    // pool with everything current.
    await settleEpoch();
    expect(ranker).toHaveBeenCalledTimes(3);
    expect(contextOfCall(2).savedArticles?.map((saved) => saved.id)).toEqual(['x', 'y']);
  });

  it('a background reload that only renews an undated article\'s placeholder time does not re-rank', async () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'intelligence-next');
    useUiStore.setState({ layoutMode: 'desktop' });
    const undated = (published: number): Article => ({ ...article('u', 'Undated note', 'feed/b'), published, publishedMissing: true });
    useFeedStore.setState({
      filter: 'interesting', loading: false, selectedFeed: null, searchQuery: '', savedArticleSignals: [], subscriptions: feeds,
      articles: [article('1', 'Rust compiler'), undated(1_000)],
    });
    render(<ArticleList />);
    expect(ranker).toHaveBeenCalledTimes(1);
    // silentRefresh re-normalises the page: new objects, and \`published\` = load time again.
    act(() => { useFeedStore.setState({ articles: [{ ...useFeedStore.getState().articles[0] }, undated(2_000)] }); });
    expect(ranker).toHaveBeenCalledTimes(1);
    // A dated article whose date changes is held like every article change:
    // nothing re-ranks mid-epoch; the epoch's publish ranks the refreshed pool.
    act(() => { useFeedStore.setState({ articles: [{ ...useFeedStore.getState().articles[0], published: 3_000 }, undated(3_000)] }); });
    expect(ranker).toHaveBeenCalledTimes(1);
    await settleEpoch();
    expect(ranker).toHaveBeenCalledTimes(2);
  });

  it('Intelligence Next applies a first star at the next vote, not as soon as it is polled', async () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'intelligence-next');
    show('interesting', 'desktop', []); // loaded: the reader has no favourites yet
    await act(async () => {}); // let the initial feedback request settle
    // The first epoch's fill publishes once the article pool has settled.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1000)); });
    const calls = ranker.mock.calls.length;
    act(() => { useFeedStore.setState({ savedArticleSignals: [signal('x')] }); });
    expect(ranker).toHaveBeenCalledTimes(calls);
    const upvote: ArticleFeedback = { articleId: '1', url: '', title: 'Rust compiler', summary: '', content: '', sourceId: 'feed/a', vote: 1 };
    vi.mocked(getArticleFeedback).mockResolvedValueOnce([upvote]);
    // Votes no longer re-sort live: they apply at the next rank epoch's publish.
    await act(async () => {
      useRankEpochStore.getState().bump();
      await new Promise((resolve) => setTimeout(resolve, 100)); // let the epoch's publish fire
    });
    expect(ranker).toHaveBeenCalledTimes(calls + 1);
    expect(ranker.mock.calls.at(-1)![1]).toEqual([upvote]);
    expect(contextOfCall(-1).savedArticles?.map((saved) => saved.id)).toEqual(['x']);
  });

  it('Intelligence Next uses subscriptions as soon as they first arrive', () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'intelligence-next');
    useUiStore.setState({ layoutMode: 'desktop' });
    useFeedStore.setState({
      filter: 'interesting', loading: false, selectedFeed: null, searchQuery: '', savedArticleSignals: [],
      articles: [article('1', 'Rust compiler'), article('2', 'Garden tips', 'feed/b')],
      subscriptions: [],
    });
    render(<ArticleList />);
    expect(ranker).toHaveBeenCalledTimes(1);
    expect(ranker.mock.calls[0][4]?.subscriptions).toEqual([]);
    act(() => { useFeedStore.setState({ subscriptions: feeds }); });
    expect(ranker).toHaveBeenCalledTimes(2);
    expect(ranker.mock.calls[1][4]?.subscriptions?.map((feed) => feed.id)).toEqual(['feed/a', 'feed/b']);
  });

  it('other views neither rank nor show the selector', () => {
    show('all', 'desktop');
    expect(ranker).not.toHaveBeenCalled();
    expect(screen.queryByRole('combobox', { name: 'articleList.rankingAlgorithmLabel' })).toBeNull();
  });
});

describe('ArticleList — priority keywords', () => {
  const titles = () => [...document.querySelectorAll('.article-card__title, .article-title')].map((node) => node.textContent);

  it('pins keyword matches above the ranked order and badges them in the Interesting view', () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'current');
    useUiStore.setState({ interestingPriorityKeywords: ['garden'] });
    // Whatever the method ranked: the keyword match jumps ahead of it.
    ranker.mockReturnValueOnce([article('1', 'Rust compiler'), article('2', 'Garden tips', 'feed/b')]);
    show('interesting', 'desktop');
    expect(titles()).toEqual(['Garden tips', 'Rust compiler']);
    const pinned = document.querySelector('.article-card__pin');
    expect(pinned?.textContent).toBe('garden');
    // Only the matching card carries the badge.
    expect(document.querySelectorAll('.article-card__pin')).toHaveLength(1);
  });

  it('leaves every other view untouched, badge included', () => {
    useUiStore.setState({ interestingPriorityKeywords: ['garden', 'rust'] });
    show('all', 'desktop');
    expect(titles()).toEqual(['Rust compiler', 'Garden tips']);
    expect(document.querySelectorAll('.article-card__pin')).toHaveLength(0);
  });

  it('re-ranks when the keyword list changes, without touching the ranker inputs', () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'current');
    useUiStore.setState({ interestingPriorityKeywords: [] });
    ranker.mockReturnValueOnce([article('2', 'Garden tips', 'feed/b'), article('1', 'Rust compiler')]);
    show('interesting', 'desktop');
    expect(titles()).toEqual(['Garden tips', 'Rust compiler']);
    act(() => { useUiStore.setState({ interestingPriorityKeywords: ['rust'] }); });
    expect(titles()).toEqual(['Rust compiler', 'Garden tips']);
    expect(document.querySelector('.article-card__pin')?.textContent).toBe('rust');
    // The reorder happens after ranking: the ranker itself is not re-consulted.
    expect(ranker).toHaveBeenCalledTimes(1);
  });
});

describe('ArticleList — per-feed cap on the Interesting ranking pool', () => {
  const titles = () => [...document.querySelectorAll('.article-card__title, .article-title')].map((node) => node.textContent);

  it('ranks the capped pool and folds the surplus behind a toggle', () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'current');
    const flood = Array.from({ length: INTERESTING_POOL_FEED_CAP + 5 }, (_, i) => article(`f${i}`, `Flood ${i}`, 'feed/a'));
    const beta = article('b1', 'Beta match', 'feed/b');
    useUiStore.setState({ layoutMode: 'desktop' });
    useFeedStore.setState({
      filter: 'interesting',
      loading: false,
      articles: [...flood, beta],
      subscriptions: feeds,
      savedArticleSignals: [],
      selectedFeed: null,
      searchQuery: '',
    });
    // Deterministic ranker: it reverses whatever pool it receives.
    ranker.mockImplementationOnce((pool) => [...pool].reverse());
    render(<ArticleList />);

    // The ranker saw only the capped pool: the newest 10 of feed/a + the beta article.
    const poolArg = ranker.mock.calls.at(-1)![0] as Article[];
    expect(poolArg.map((a) => a.id)).toEqual(
      [...Array.from({ length: INTERESTING_POOL_FEED_CAP }, (_, i) => `f${i}`), 'b1'],
    );
    const all = titles();
    // By default the Interesting view shows only the ranked pool: the surplus
    // no longer lands as a raw wall after older ranked articles.
    expect(all).toHaveLength(INTERESTING_POOL_FEED_CAP + 1);
    // Reversed pool head: beta first, then Flood 9…Flood 0.
    expect(all[0]).toBe('Beta match');
    expect(all[1]).toBe('Flood 9');
    expect(all[INTERESTING_POOL_FEED_CAP]).toBe('Flood 0');
    expect(all).not.toContain('Flood 10');
    // The toggle reveals the five capped-out articles in load order after the
    // ranked pool — the same order as before, on demand.
    fireEvent.click(screen.getByRole('button', { name: 'articleList.showSurplus' }));
    const expanded = titles();
    expect(expanded).toHaveLength(INTERESTING_POOL_FEED_CAP + 6);
    expect(expanded.slice(0, INTERESTING_POOL_FEED_CAP + 1)).toEqual(all);
    expect(expanded.slice(INTERESTING_POOL_FEED_CAP + 1)).toEqual(
      Array.from({ length: 5 }, (_, i) => `Flood ${INTERESTING_POOL_FEED_CAP + i}`),
    );
    // And folds back.
    fireEvent.click(screen.getByRole('button', { name: 'articleList.hideSurplus' }));
    expect(titles()).toHaveLength(INTERESTING_POOL_FEED_CAP + 1);
  });

  it('does not cap other views', () => {
    const flood = Array.from({ length: INTERESTING_POOL_FEED_CAP + 5 }, (_, i) => article(`f${i}`, `Flood ${i}`, 'feed/a'));
    useUiStore.setState({ layoutMode: 'desktop' });
    useFeedStore.setState({
      filter: 'all',
      loading: false,
      articles: flood,
      subscriptions: feeds,
      savedArticleSignals: [],
      selectedFeed: null,
      searchQuery: '',
    });
    render(<ArticleList />);
    expect(titles()).toEqual(Array.from({ length: INTERESTING_POOL_FEED_CAP + 5 }, (_, i) => `Flood ${i}`));
    // The ranker is never consulted outside Interesting.
    expect(ranker).not.toHaveBeenCalled();
  });
});

describe('ArticleList — feed boosts', () => {
  const titles = () => [...document.querySelectorAll('.article-card__title, .article-title')].map((node) => node.textContent);
  const setup = () => {
    const articles = [
      article('1', 'Rust compiler', 'feed/a'),
      article('2', 'Garden tips', 'feed/b'),
      article('3', 'Politics', 'feed/a'),
      article('4', 'Rust digest', 'feed/b'),
    ];
    useUiStore.setState({ layoutMode: 'desktop' });
    useFeedStore.setState({
      filter: 'interesting',
      loading: false,
      articles,
      subscriptions: feeds,
      savedArticleSignals: [],
      selectedFeed: null,
      searchQuery: '',
    });
    // Deterministic ranker: it reverses whatever pool it receives.
    ranker.mockImplementationOnce((pool) => [...pool].reverse());
    render(<ArticleList />);
  };

  it('groups boosted-feed articles below the keyword pins, above the ranked rest', () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'current');
    useUiStore.setState({ interestingPriorityKeywords: ['rust'], boostedFeeds: ['feed/b'] });
    setup();
    // Ranked (reversed pool): 4,3,2,1. Keyword group keeps its ranked order
    // (4 matches 'rust', 1 too); among the rest, feed/b (2) beats feed/a (3).
    expect(titles()).toEqual(['Rust digest', 'Rust compiler', 'Garden tips', 'Politics']);
  });

  it('without keywords, boosted-feed articles lead the list', () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'current');
    useUiStore.setState({ interestingPriorityKeywords: [], boostedFeeds: ['feed/b'] });
    setup();
    expect(titles()).toEqual(['Rust digest', 'Garden tips', 'Politics', 'Rust compiler']);
  });

  it('toggling the boost reorders without re-consulting the ranker', () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'current');
    useUiStore.setState({ interestingPriorityKeywords: [], boostedFeeds: ['feed/b'] });
    setup();
    expect(ranker).toHaveBeenCalledTimes(1);
    act(() => { useUiStore.setState({ boostedFeeds: [] }); });
    expect(titles()).toEqual(['Rust digest', 'Politics', 'Garden tips', 'Rust compiler']);
    expect(ranker).toHaveBeenCalledTimes(1);
  });
});

describe('ArticleList — persisted ranking inputs', () => {
  const titles = () => [...document.querySelectorAll('.article-card__title, .article-title')].map((node) => node.textContent);
  const consensusFor = () => ({
    state: 'measured' as const,
    value: 0.9,
    source: 'consensus' as const,
    fetchedAt: Date.now(),
  });
  const storedInputs = (over: Record<string, unknown> = {}) => ({
    version: 3,
    savedAt: Date.now(),
    serverId: '',
    semantic: false,
    sourcesKey: '',
    stories: true,
    evidence: { 'https://example.com/1': { consensus: consensusFor() } },
    scores: {},
    coverage: {},
    storiesData: { status: 'ok', groups: [], missing: [], provider: null },
    ...over,
  });
  const store = (payload: unknown) => localStorage.setItem('frirss_rankInputs', JSON.stringify(payload));

  it('ranks the live pool with the persisted inputs on the first render of a cold load', () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'intelligence-next');
    store(storedInputs());
    show('interesting', 'desktop', []);
    // No provisional paint: the very first rank already has the evidence.
    expect(ranker).toHaveBeenCalled();
    expect(ranker.mock.calls[0][5]).toMatchObject({
      'https://example.com/1': { consensus: { state: 'measured', value: 0.9 } },
    });
  });

  it('ignores inputs older than the TTL: the live pool is ranked from what the acquisitions fetch', () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'intelligence-next');
    store(storedInputs({ savedAt: Date.now() - RANK_INPUTS_TTL_MS - 60_000 }));
    show('interesting', 'desktop', []);
    expect(ranker.mock.calls[0][5]).toEqual({});
  });

  it('never reuses another server\'s inputs', () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'intelligence-next');
    store(storedInputs({ serverId: 'another-server' }));
    show('interesting', 'desktop', []);
    expect(ranker.mock.calls[0][5]).toEqual({});
  });

  it('ignores a payload from a future clock and malformed payloads', () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'intelligence-next');
    store(storedInputs({ savedAt: Date.now() + 3_600_000 }));
    show('interesting', 'desktop', []);
    expect(ranker.mock.calls[0][5]).toEqual({});
    cleanup();
    ranker.mockClear();
    localStorage.setItem('frirss_rankInputs', '{not json');
    show('interesting', 'desktop', []);
    expect(ranker.mock.calls[0][5]).toEqual({});
  });

  it('a remount ranks with the persisted inputs immediately, before any refetch', () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'custom');
    useUiStore.setState({
      interestingRankingWeights: { ...useUiStore.getState().interestingRankingWeights, semanticInfluence: 0.4 },
    });
    store(storedInputs({ semantic: true, scores: { 'https://example.com/1': 0.9 } }));
    show('interesting', 'desktop', []);
    // The mount's own rank already has the scores — no empty-state paint.
    expect(ranker.mock.calls[0][7]).toMatchObject({ 'https://example.com/1': 0.9 });
    cleanup();
    ranker.mockClear();
    // Remount (reader pane back to the list), still without waiting a tick:
    // the persisted inputs are read during the first render.
    show('interesting', 'desktop', []);
    expect(ranker.mock.calls[0][7]).toMatchObject({ 'https://example.com/1': 0.9 });
  });

  it('publishes freshly fetched story rows even when recent persisted inputs seeded the first paint', async () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'current');
    // A payload this recent used to be fast-published and block the epoch's
    // fill, dropping the new story rows for the whole epoch.
    store(storedInputs({
      savedAt: Date.now(),
      storiesData: { status: 'ok', groups: [], missing: [], provider: null },
    }));
    vi.mocked(getStoryGroups).mockResolvedValueOnce({
      status: 'ok',
      missing: [],
      provider: 'openrouter',
      groups: [{
        clusterId: 'story-skydive',
        canonical: 'https://example.com/1',
        members: ['https://example.com/1', 'https://example.com/2'],
        origins: 2,
        publishers: ['host:alpha.example', 'host:beta.example'],
        wire: false,
      }],
    });
    show('interesting', 'desktop', []);
    expect(document.querySelector('.story-chip')).toBeNull();
    await settleEpoch();
    expect(document.querySelector('.story-chip')?.textContent).toBe('×2');
    expect(titles()).toEqual(['Rust compiler']);
  });

  it('writes the published inputs at every publish and drops the legacy order snapshot', async () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'intelligence-next');
    localStorage.setItem('frirss_lastRankedOrder', JSON.stringify({ version: 2, algorithm: 'intelligence-next', weightsKey: '{}', savedAt: Date.now(), keys: [] }));
    show('interesting', 'desktop', []);
    await settleEpoch();
    const stored = JSON.parse(localStorage.getItem('frirss_rankInputs')!);
    expect(stored).toMatchObject({ version: 3, serverId: '', semantic: false, sourcesKey: '', stories: true });
    expect(stored.savedAt).toBeTypeOf('number');
    expect(localStorage.getItem('frirss_lastRankedOrder')).toBeNull();
  });

  it('an epoch boundary with arrivals re-ranks once: at the publish, never before it', async () => {
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'intelligence-next');
    show('interesting', 'desktop', []);
    await settleEpoch();
    const baseline = ranker.mock.calls.length;
    // Articles arrived while the reader was elsewhere: held, appended below.
    act(() => {
      useFeedStore.setState({
        articles: [article('3', 'Brand new', 'feed/b'), ...useFeedStore.getState().articles],
      });
    });
    expect(ranker).toHaveBeenCalledTimes(baseline);
    act(() => { useRankEpochStore.getState().bump(); });
    // The boundary alone must not re-rank (it used to, with the previous
    // epoch's inputs); the epoch's publish does it once.
    await act(async () => {});
    expect(ranker).toHaveBeenCalledTimes(baseline + 1);
    expect(titles()).toContain('Brand new');
  });
});

describe('ArticleList — epoch boundaries', () => {
  const setVisibility = (state: 'visible' | 'hidden') => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  };

  it('a quick tab switch returns to the same list; a long absence starts a new epoch', () => {
    const real = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(real);
    localStorage.setItem(INTERESTING_ALGORITHM_STORAGE_KEY, 'intelligence-next');
    try {
      show('interesting', 'desktop', []);
      const epoch = () => useRankEpochStore.getState().epoch;
      const baseline = epoch();
      // A glance at another tab: no new epoch, so no refetch and no re-sort.
      setVisibility('hidden');
      now.mockReturnValue(real + 30_000);
      setVisibility('visible');
      expect(epoch()).toBe(baseline);
      // A real absence: new epoch, the next publish applies fresh inputs.
      setVisibility('hidden');
      now.mockReturnValue(real + 30_000 + 3 * 60_000);
      setVisibility('visible');
      expect(epoch()).toBe(baseline + 1);
    } finally {
      now.mockRestore();
    }
  });
});
