import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type MouseEvent as ReactMouseEvent, type DragEvent as ReactDragEvent } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useFeedStore, READ_LATER_LABEL, isCategoryStreamId } from '../../stores/feedStore';
import { useUiStore } from '../../stores/uiStore';
import { useBreakpoint } from '../../hooks/useBreakpoint';
import { useLatchedValue } from '../../hooks/useLatchedValue';
import { groupByDate } from '../../utils/dates';
import { markAllReadAction, canMarkAllRead, canMarkAllReadIn, UNDO_CAP } from '../../lib/markAllRead';
import { effectiveLayout } from '../../lib/effectiveLayout';
import { shouldLoadMore, listBodyState, canLoadMore, searchAwareHasContinuation } from '../../lib/listPagination';
import { listOverflows, publishListCanScroll, resetListCanScroll } from '../../lib/listOverflow';
import { extractImageFromContent } from '../../lib/articleThumbnail';
import { openArticleAtSource } from '../../lib/openArticleAtSource';
import { isTechmemePermalinkUrl } from '../../lib/canonicalArticle';
import type { RowActionSettings } from '../../lib/rowActions';
import { timeAgo } from '../../lib/timeAgo';
import ViewModeSwitcher from './ViewModeSwitcher';
import SwipeableArticleRow from './SwipeableArticleRow';
import { ArticleRowActions } from './ArticleActions';
import ArticleCard from './ArticleCard';
import { PublisherSourceButton } from '../PublisherPreview/PublisherSourceButton';
import IntelligenceFeedback from './IntelligenceFeedback';
import FeedFavicon from '../FeedFavicon';
import BottomSheet from '../BottomSheet';
import ArticleContextMenu from './ArticleContextMenu';
import NewArticlesBanner from './NewArticlesBanner';
import SearchScanBar from './SearchScanBar';
import SearchBar from './SearchBar';
import ConfirmDialog from '../ConfirmDialog';
import Highlighted from './Highlighted';
import { resultSummary } from '../../lib/searchHighlight';
import { articleHaystack, matchesTerms, normalizeForSearch, parseQuery, stripHtml } from '../../lib/searchMatch';
import { useArticleMenuGestures } from '../../hooks/useArticleMenuGestures';
import { copyLink } from '../../lib/copyLink';
import { useAuthStore } from '../../stores/authStore';
import { loadSearchHistory, rememberSearch, forgetSearch } from '../../lib/searchHistory';
import { scrolledPastTop, shouldMark, shouldProcessReadObserver, MARK_READ_DELAY_MS } from '../../lib/markReadOnScroll';
import { useDocScrollMode } from '../../hooks/useDocScrollMode';
import { chromeTopHeight, isMobileStackReading, scrollToScroller } from '../../lib/docScrollMode';
import { canMorph, withMorph } from '../../lib/viewTransition';
import { noFocusOnPointer } from '../../lib/pointerFocus';
import { prefersReducedMotion } from '../../lib/reducedMotion';
import { staggerIndexes, rememberStagger } from '../../lib/rowStagger';
import type { Article, Filter } from '../../types';
import { useIntelligenceFeedback, useArticleOpens } from '../../hooks/useIntelligenceFeedback';
import { useRankEpochStore } from '../../stores/rankEpochStore';
import { applyPriorityKeywords, matchPriorityKeyword } from '../../lib/priorityKeywords';
import { capPerFeed, INTERESTING_POOL_FEED_CAP } from '../../lib/interestingPool';
import { partitionByBoostedFeeds } from '../../lib/feedBoost';
import { loadRankedOrderSnapshot, saveRankedOrderSnapshot, RANKED_ORDER_MAX_KEYS, type PersistedRankedOrder } from '../../lib/rankedOrderSnapshot';
import { coversEpoch, readSessionRankInputs, writeSessionRankInputs } from '../../lib/rankSessionCache';
import {
  externalSourcesForAlgorithm, legacySignalsToEvidence, needsSemanticScores, rankInterestingArticles,
  type ExternalEvidence, type ExternalEvidenceByUrl, type ExternalSignalsByUrl, type IntelligenceContext, type SemanticScoresByUrl,
} from '../../lib/intelligenceRanking';
import { recordArticleOpen, getCoverage, getExternalSignals, getSemanticScores, getStoryGroups, type CoverageEntry, type ExternalSignalArticle, type ExternalSignalsV2, type StoryGroup, type StoryGroupsResponse } from '../../api/intelligence';
import {
  acquisitionKey, cohortKey as evidenceCohortKey, coverageCounts, mergeEvidence, missingPairs, timedEvidenceFromStates,
  type TimedEvidenceByUrl,
} from '../../lib/discoveryEvidence';
import { feedPublisher } from '../../lib/intelligenceNext';
import { useDiscoveryCoverageStore } from '../../stores/discoveryCoverageStore';
import { useInterestingAlgorithm } from '../../hooks/useInterestingAlgorithm';
import InterestingAlgorithmSelect from './InterestingAlgorithmSelect';

/** Algorithms other than Intelligence Next take no context; one shared object keeps their ranking memo stable. */
const NO_INTELLIGENCE_CONTEXT: IntelligenceContext = {};
interface IntelligenceContextInputs {
  /** JSON of `[id, title, folder labels, feed URL, site URL]` per subscription; `'[]'` when none (or unused). */
  subscriptionsKey: string;
  /** `null` until the starred / read-later lists have loaded once. */
  savedArticles: NonNullable<IntelligenceContext['savedArticles']> | null;
  /** `null` until the opened-articles snapshot has loaded once. */
  openedArticles: NonNullable<IntelligenceContext['openedArticles']> | null;
}
/**
 * A context signal that was missing has arrived: use it now rather than at the
 * next re-rank. A loaded but empty favourites snapshot is not missing, so the
 * reader's first star waits like any other.
 */
const contextSignalArrived = (adopted: IntelligenceContextInputs, latest: IntelligenceContextInputs) =>
  (adopted.subscriptionsKey === '[]' && latest.subscriptionsKey !== '[]')
  || (adopted.savedArticles === null && latest.savedArticles !== null)
  || (adopted.openedArticles === null && latest.openedArticles !== null);
const NO_RANKED_KEYS: string[] = [];
/** Persisted freeze-frame lives in lib/rankedOrderSnapshot (v2: replay TTL). */

/** Bounded resumable polling for pending semantic embedding batches. */
const SEMANTIC_POLL_LIMIT = 12;
const SEMANTIC_POLL_DELAY_MS = 2000;
/** Reference-embedding outages are retryable with backoff, but capped. */
const SEMANTIC_REFERENCE_RETRY_LIMIT = 5;

/**
 * Contract v2 polling: 3 s, then 10 s, then 30 s, while the view stays open;
 * an acquisition gives up after 10 minutes (the server caches for next time).
 */
const EXTERNAL_POLL_DELAYS_MS = [3000, 10000, 30000];
const EXTERNAL_POLL_TOTAL_MS = 10 * 60 * 1000;
/** Story-grouping poll cadence and budget (independent of the signal stack). */
const STORY_POLL_DELAY_MS = 8000;
const STORY_POLL_TOTAL_MS = 10 * 60 * 1000;
/** The acquisition layer asks for at most 300 candidates per cycle (rework §5 Phase 1.2). */
const ACQUISITION_CAP = 300;
/**
 * The article pool "settles" once the loaded cohort has gone this long
 * without changing — the signal that the opening page chain has arrived.
 * Acquisitions wait for it, so each epoch fetches and ranks the full pool
 * exactly once instead of re-sorting per arriving page.
 */
const ARTICLE_SETTLE_MS = 800;
/**
 * Hard cap on how long an epoch may fill before it publishes whatever is
 * buffered. With pre-warmed data the fill settles in a couple of seconds;
 * the cap only fires on slow nightly fills or stalled providers, where a
 * partially ranked list beats a fallback-ordered one. The remainder stays
 * buffered and applies at the next boundary.
 */
const RANK_FILL_PUBLISH_CAP_MS = 12000;

// Per-view scroll position, kept across remounts (e.g. returning from an
// article in 2-panel desktop, or any re-mount of the list).
const listScrollMem = new Map<string, number>();

interface PullState {
  startY?: number;
  atTop?: boolean;
  pulling?: boolean;
  dist?: number;
}

export default function ArticleList() {
  const { t } = useTranslation();

  const intelligenceFeedback = useIntelligenceFeedback();
  const articleOpens = useArticleOpens();
  /** Opens as ranking context, most recent first (the server's order); one entry per article. */
  const openedArticleSignals = useMemo<NonNullable<IntelligenceContext['openedArticles']>>(
    () => articleOpens.map((open) => ({
      id: open.articleId,
      title: open.title,
      summary: open.summary,
      content: open.content,
      sourceId: open.sourceId,
      openedAt: open.lastOpenedAt ? Date.parse(open.lastOpenedAt) || undefined : undefined,
    })),
    [articleOpens],
  );
  const [interestingAlgorithm, setInterestingAlgorithm] = useInterestingAlgorithm();
  const interestingRankingWeights = useUiStore((s) => s.interestingRankingWeights);
  const priorityKeywords = useUiStore((s) => s.interestingPriorityKeywords);
  const boostedFeeds = useUiStore((s) => s.boostedFeeds);
  // Server identity for the session cache (same value the search history
  // below reads live); captured once per mount — a server switch replaces
  // the article pool anyway, and a cache written under the old id is then
  // simply never read back.
  const cacheServerId = useRef(String(useAuthStore.getState().activeServerId ?? '')).current;
  // This session's last published ranking inputs (evidence, semantic scores,
  // coverage, story rows), if a publish already happened on this server and
  // the cache is still within its TTL. Seeded into the state below so a
  // remount — the reader pane replacing the list, a view switch in the
  // reading layouts, a tab return — can publish the sorted order on its
  // first commit instead of refetching for seconds. Null on a fresh page
  // load, which is a new session by design.
  const restoredRankInputs = useMemo(() => readSessionRankInputs(cacheServerId), [cacheServerId]);
  // One fast publish per mount: later epochs (visibility, view switches) go
  // through the normal fill so fresh data is never held back indefinitely.
  const cacheFastPublishedRef = useRef(false);
  const [externalEvidence, setExternalEvidence] = useState<TimedEvidenceByUrl>(() => restoredRankInputs?.evidence ?? {});
  const [articleCoverage, setArticleCoverage] = useState<Record<string, CoverageEntry>>(() => restoredRankInputs?.coverage ?? {});
  // Story grouping (full-text server clustering): one row per story in the
  // Interesting view. `expandedStories` is keyed by content-hashed cluster
  // ids, which are stable across refetches with the same members.
  const [storyGroups, setStoryGroups] = useState<StoryGroupsResponse | null>(() => restoredRankInputs?.storiesData ?? null);
  const [expandedStories, setExpandedStories] = useState<Set<string>>(() => new Set());
  const [semanticScores, setSemanticScores] = useState<SemanticScoresByUrl>(() => restoredRankInputs?.scores ?? {});

  const {
    articles,
    loading,
    loadingMore,
    revalidating,
    selectedArticle,
    selectedFeed,
    filter,
    searchQuery,
    searchResults,
    searchVisible,
    searchScan,
    stopSearch,
    retrySearch,
    selectArticle,
    toggleStar,
    toggleRead,
    loadMore,
    continuation,
    search,
    clearSearch,
    markAllAsRead,
    markReadRelative,
    toggleReadLater,
    silentRefresh,
  } = useFeedStore();
  const viewMode = useUiStore((s) => s.viewMode);
  const panelLayout = useUiStore((s) => s.panelLayout);
  const deviceDisplaySettings = useUiStore((s) => s.deviceDisplaySettings);
  const setDeviceDisplaySetting = useUiStore((s) => s.setDeviceDisplaySetting);
  const setFeedLayout = useUiStore((s) => s.setFeedLayout);
  const setDeviceRowAction = useUiStore((s) => s.setDeviceRowAction);
  const [settingsProfile, setSettingsProfile] = useState<'mobile' | 'desktop'>('mobile');
  const sidebarVisible = useUiStore((s) => s.sidebarVisible);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);

  const subscriptions = useFeedStore((s) => s.subscriptions);
  const unreadCounts = useFeedStore((s) => s.unreadCounts);
  const pushToast = useUiStore((s) => s.pushToast);
  const showNewArticlesPill = useUiStore((s) => s.showNewArticlesPill);
  const newInView = useFeedStore((s) => s.newInView);
  const loadNewArticles = useFeedStore((s) => s.loadNewArticles);
  const dismissNewArticles = useFeedStore((s) => s.dismissNewArticles);
  const markReadOnScroll = useUiStore((s) => s.markReadOnScroll);
  const feedSettings = useUiStore((s) => s.feedSettings);
  const confirmMarkAllRead = useUiStore((s) => s.confirmMarkAllRead);
  const breakpoint = useBreakpoint();
  const isDesktop = breakpoint === 'desktop';
  const isMobile = breakpoint === 'mobile';
  // Document scrolling (mobile Safari browser tab): the list itself stops
  // scrolling; the document does. Container mode (PWA, tablet, desktop) keeps
  // every behaviour below on `listRef` unchanged (§4.H of the brief).
  const docScroll = useDocScrollMode();
  // A feed can override the global layout (set from its sidebar context menu).
  const activeDisplaySettings = deviceDisplaySettings[isMobile ? 'mobile' : 'desktop'];
  // Story grouping (server full-text clustering) can be switched off in
  // Settings → Layout; off means no story rows AND no background fetches.
  const storyGroupsEnabled = activeDisplaySettings.storyGroups !== false;
  const editableDisplaySettings = deviceDisplaySettings[settingsProfile];
  const rowActions = activeDisplaySettings.rowActions;
  const showListFavicons = !!activeDisplaySettings.feedIcons;
  const toggleShowListFavicons = () => setDeviceDisplaySetting(isMobile ? 'mobile' : 'desktop', 'feedIcons', !activeDisplaySettings.feedIcons);
  const topbarVisible = !!activeDisplaySettings.serverBar;
  const toggleTopbar = () => setDeviceDisplaySetting(isMobile ? 'mobile' : 'desktop', 'serverBar', !activeDisplaySettings.serverBar);
  const layout = effectiveLayout(activeDisplaySettings.layout || panelLayout, feedSettings, selectedFeed?.id);
  const feedLayoutOverride = !!(selectedFeed && feedSettings[selectedFeed.id]?.layout);
  // A toolbar layout choice should always affect the layout currently shown.
  // Feed overrides take precedence over the device default, so clear the active
  // feed's override when the user explicitly chooses a layout here.
  const changeLayout = (mode: '2' | '3' | 'grid') => {
    if (selectedFeed && feedSettings[selectedFeed.id]?.layout) {
      setFeedLayout(selectedFeed.id, '');
    }
    setDeviceDisplaySetting(isMobile ? 'mobile' : 'desktop', 'layout', mode);
  };
  // Grid is a full-width layout: like 2-panel, the list body spans the whole
  // width and the reading pane replaces it on selection.
  const gridLayout = layout === 'grid';
  const is2Panel = layout === '2' || gridLayout || !isDesktop;
  // La liste cède-t-elle la place au volet ? (2 panneaux et grille, desktop)
  const panelLayoutReplacesList = layout === '2' || gridLayout;
  // Date grouping: the grid has its own (off-by-default) toggle; the list views
  // use the shared one.
  const dateSepActive = !!activeDisplaySettings.dateSeparators;
  const toggleDateSep = () => setDeviceDisplaySetting(isMobile ? 'mobile' : 'desktop', 'dateSeparators', !activeDisplaySettings.dateSeparators);

  // Determine if source name should be shown. A category view aggregates many
  // feeds, so it behaves like the multi-source "all feeds" view, not a single
  // feed (where the source would be redundant).
  const isInFeed = !!selectedFeed && !isCategoryStreamId(selectedFeed.id);
  const showSource = !!activeDisplaySettings.feedName;

  // Les mots de la recherche en cours, pour que chaque ligne puisse montrer
  // POURQUOI elle est un résultat. Découpés ici, une fois par requête, plutôt
  // que dans chaque ligne : la liste monte à plusieurs centaines d'entrées.
  const searchTerms = useMemo(
    () => (searchQuery ? parseQuery(searchQuery) : undefined),
    [searchQuery],
  );

  const renderCard = (article: Article) => (
    <ArticleCard
      key={article.id}
      article={article}
      showSource={showSource}
      rowActions={rowActions}
      searchTerms={searchTerms}
      active={selectedArticle?.id === article.id}
      pinnedKeyword={isInterestingView ? pinnedKeywordById.get(article.id) : undefined}
      onSelect={() => openArticle(article)}
      onToggleStar={(e) => { e.stopPropagation(); toggleStar(article); }}
      onToggleRead={(e) => { e.stopPropagation(); toggleRead(article); }}
      onToggleReadLater={(e) => { e.stopPropagation(); toggleReadLater(article); }}
      onOpenSource={(e) => {
        e.stopPropagation();
        // `stopPropagation` puis sélection explicite : la carte arrête déjà la
        // propagation sur son conteneur d'actions, laisser le clic remonter ne
        // sélectionnerait donc rien ici et sélectionnerait ailleurs.
        openArticleAtSource(article, selectArticleAtSource);
      }}
      onOpenMenu={(point) => setArticleMenu({ articleId: article.id, view: currentView, ...point })}
    />
  );

  // Icône par flux, pour la ligne d'article. La source y était un mot en
  // majuscules de 10 px : dans une vue Tous les flux, repérer un flux
  // demandait de lire au lieu de reconnaître. Une carte plutôt qu'un
  // `find()` par ligne — la liste va jusqu'à plusieurs centaines d'entrées.
  const iconByFeedId = useMemo(() => {
    const map = new Map<string, string | undefined>();
    for (const sub of subscriptions) map.set(sub.id, sub.iconUrl);
    return map;
  }, [subscriptions]);

  // Non-lus de la vue courante, affichés à côté du titre. En scroll infini,
  // rien ne disait s'il restait dix articles ou deux cents. Seulement pour un
  // flux et pour la vue « tous les flux » : les sélections transversales
  // (favoris, à lire plus tard, étiquettes) ne sont pas des flux qu'on vide,
  // et un compte y voudrait dire autre chose.
  const infrequentFeedIds = useFeedStore((s) => s.infrequentFeedIds);
  const headerUnread = useMemo(() => {
    if (filter === 'starred' || filter === 'readlater') return null;
    // La vue « Sites peu fréquents » est calculée : le compte à côté du titre
    // additionne les flux retenus par le classifieur, jamais la liste de
    // lecture entière. Le total global (15 988 chez un utilisateur) n'avait
    // rien à voir avec la liste affichée ; tant que la classification n'est
    // pas connue (`null`), le compte se cache plutôt que d'afficher un faux
    // total. Il grandit avec la liste pendant le balayage : même collection.
    if (filter === 'infrequent' && !selectedFeed) {
      if (infrequentFeedIds === null) return null;
      return infrequentFeedIds.reduce((sum, id) => sum + (unreadCounts[id] || 0), 0);
    }
    if (selectedFeed) {
      if (isCategoryStreamId(selectedFeed.id)) return null;
      return unreadCounts[selectedFeed.id] || 0;
    }
    return subscriptions.reduce((sum, sub) => sum + (unreadCounts[sub.id] || 0), 0);
  }, [filter, selectedFeed, subscriptions, unreadCounts, infrequentFeedIds]);

  const listRef = useRef<HTMLDivElement>(null);
  // Articles already recorded as opened in this session: the server upserts
  // one row per article (re-opens only bump its count), so the client skips
  // repeats within a session.
  const openedOnceRef = useRef<Set<string>>(new Set());

  // ── Ouverture d'un article, avec morphing du titre ────────────────
  // Le titre de la ligne et celui du volet portent le même
  // `view-transition-name` le temps de la transition : le navigateur anime le
  // passage de l'un à l'autre.
  //
  // Seulement là où la liste est REMPLACÉE par le volet — 2 panneaux et grille
  // sur desktop. En 3 panneaux les deux titres coexistent et se disputeraient
  // le nom ; sur mobile, `MobileStack` garde la liste montée derrière ET anime
  // déjà la navigation. Sans support navigateur, il ne se passe rien.
  const openArticle = useCallback((article: Article) => {
    // Record the open for the opened-articles ranking signal, once per
    // article per session; fire and forget — the signal must never delay
    // opening the reader pane or surface an error.
    if (article?.id && !openedOnceRef.current.has(article.id)) {
      openedOnceRef.current.add(article.id);
      recordArticleOpen({
        articleId: article.id,
        url: article.canonicalUrl || article.url || '',
        title: article.title || '',
        summary: article.summary || '',
        content: article.content || '',
        sourceId: article.sourceId || '',
      }).catch(() => { /* best effort */ });
    }
    const enabled = canMorph({
      listIsReplaced: isDesktop && (panelLayoutReplacesList),
      reducedMotion: prefersReducedMotion(),
    });
    let titleEl: HTMLElement | null = null;
    if (enabled && listRef.current) {
      const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(article.id) : article.id;
      titleEl = listRef.current.querySelector<HTMLElement>(`[data-article-id="${escaped}"] .article-title`);
      if (titleEl) titleEl.style.viewTransitionName = 'frirss-article-title';
    }
    // `flushSync` : le navigateur doit voir le nouveau DOM dans le même tour,
    // sinon il photographie deux fois l'ancien état.
    withMorph(() => flushSync(() => selectArticle(article)), enabled);
    // La ligne est démontée avec la liste dans ce mode ; le nettoyage ne sert
    // que si le rendu la garde pour une raison quelconque.
    if (titleEl) titleEl.style.viewTransitionName = '';
  }, [isDesktop, panelLayoutReplacesList, selectArticle]);

  // La sélection déclenchée par « ouvrir à la source » (`openArticleAtSource`,
  // `src/lib/openArticleAtSource.ts`) passe par `openArticle` plutôt que par
  // `selectArticle` directement, pour la même raison qu'un clic sur la ligne :
  // sans le morph, le passage liste → volet en 2 panneaux et en grille se
  // ferait d'un coup, alors que toute autre sélection l'anime.
  const selectArticleAtSource = useCallback((article: Article | null) => {
    if (article) openArticle(article);
  }, [openArticle]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchValue, setSearchValue] = useState('');
  // Recherches récentes du serveur actif. Rechargées à chaque ouverture du
  // champ plutôt que gardées en état : elles changent à la soumission.
  const activeServerId = useAuthStore((s) => s.activeServerId);
  const [history, setHistory] = useState<string[]>([]);
  // La question posée, s'il y en a une : le vidage complet de la vue, ou un
  // marquage de plage venu du menu d'article. Les deux passent par la MÊME
  // boîte (demande du propriétaire, 2026-09-30) — le menu ne confirme plus
  // sur place, où un double-clic validait tout seul.
  const [ask, setAsk] = useState<
    | { kind: 'all' }
    | { kind: 'above' | 'below'; article: Article }
    | null
  >(null);
  const [optionsOpen, setOptionsOpen] = useState(false); // mobile view-options sheet
  useEffect(() => { if (optionsOpen) setSettingsProfile(isMobile ? 'mobile' : 'desktop'); }, [optionsOpen, isMobile]);
  // Menu contextuel d'un article (clic droit, touche Menu, appui long) — voir
  // `ArticleContextMenu`. On garde l'id et la vue, pas l'objet : le menu relit
  // l'article courant, et disparaît si l'article quitte la liste ou si la vue
  // change.
  const [articleMenu, setArticleMenu] = useState<{ articleId: string; view: string; x: number; y: number } | null>(null);
  const closeArticleMenu = useCallback(() => setArticleMenu(null), []);
  const currentView = `${selectedFeed?.id ?? ''}:${filter}`;
  const menuArticle = articleMenu && articleMenu.view === currentView
    ? articles.find((a) => a.id === articleMenu.articleId) ?? null
    : null;
  // Le menu ne doit pas juste rester masqué : s'il perd son article (marqué lu
  // et retiré de « Non lus », par exemple) ou sa vue, il se ferme pour de bon.
  useEffect(() => {
    if (articleMenu && !menuArticle) setArticleMenu(null);
  }, [articleMenu, menuArticle]);
  const copyArticleLink = useCallback(async (url: string) => {
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard ?? null : null;
    if (await copyLink(url, clipboard) === 'copied') pushToast(t('toast.linkCopied'));
    else pushToast(t('toast.copyFailed'), { tone: 'error' });
  }, [pushToast, t]);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Suggestions are intentionally drawn from articles already loaded for this
  // view. They are a fast preview, not a claim that the full FreshRSS archive
  // has been searched; submitting still runs the existing complete view scan.
  const autocompleteSuggestions = useMemo(() => {
    const terms = parseQuery(searchValue);
    if (searchValue.trim().length < 2 || terms.length === 0) return [];
    return articles
      .filter((article) => matchesTerms(articleHaystack(article), terms))
      .sort((a, b) => {
        const aTitle = normalizeForSearch(stripHtml(a.title));
        const bTitle = normalizeForSearch(stripHtml(b.title));
        const aTitleMatch = matchesTerms(aTitle, terms) ? 1 : 0;
        const bTitleMatch = matchesTerms(bTitle, terms) ? 1 : 0;
        return bTitleMatch - aTitleMatch;
      })
      .slice(0, 6);
  }, [articles, searchValue]);

  // Pull-to-refresh (touch)
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const pullRef = useRef<PullState>({});
  const refreshingRef = useRef(false);
  const PULL_TRIGGER = 56;

  // Scroll memory — key the saved position by the current view
  const scrollKey = `${selectedFeed?.id || ''}:${filter}:${searchQuery || ''}`;
  const scrollKeyRef = useRef(scrollKey);
  scrollKeyRef.current = scrollKey;
  const didRestoreRef = useRef(false);

  // `search()` remet `continuation` (celle du flux nu) à `null` et rien ne la
  // fait jamais redevenir non nulle pendant qu'on cherche : la lire brute
  // pendant une recherche couperait le scroll infini, le bouton « charger la
  // suite » et l'état vide dès la 51ᵉ correspondance. Pendant une recherche,
  // c'est la pagination locale (`searchVisible` face à `searchResults`) qui
  // porte la réponse — voir `searchAwareHasContinuation`.
  const hasContinuation = searchAwareHasContinuation({
    searching: !!searchQuery,
    continuation,
    searchVisible,
    searchResultsCount: searchResults.length,
  });

  // ── Apparition échelonnée ────────────────────────────────────────
  // Le décalage d'entrée se décidait sur la seule position : la ligne
  // remontée d'un cran par un retrait franchissait le seuil et rejouait
  // l'animation, en clignotant. `staggerIndexes` ne le donne qu'aux lignes
  // JAMAIS RENDUES dans la vue courante (`src/lib/rowStagger.ts`).
  //
  // Le suivi vit dans une ref, mise à jour dans un effet et jamais pendant le
  // rendu : un double rendu (StrictMode) verrait sinon toutes les lignes déjà
  // vues dès la première peinture, et plus rien ne s'animerait. La clé de vue
  // le remet à zéro — entrer dans un flux ou changer de filtre anime bien ses
  // lignes, y compris celles déjà croisées ailleurs.
  const articleIds = useMemo(() => articles.map((a) => a.id), [articles]);
  // Résolution vers l'article éditeur pour les items Techmeme du tableau
  // courant. Fire-and-forget par item (`primeCanonicalArticle`) : une fois
  // résolu, le store écrit `canonicalUrl` et la liste re-rend — les actions
  // utilisateur (ouvrir à la source, copier, menu) portent alors l'URL
  // canonique sans avoir attendu quoi que ce soit au clic.
  const techmemeUrls = useMemo(
    () => articles.filter((a) => isTechmemePermalinkUrl(a.url) && !a.canonicalUrl).map((a) => `${a.id}::${a.url}`).join('\u0000'),
    [articles],
  );
  useEffect(() => {
    for (const article of articles) {
      if (isTechmemePermalinkUrl(article.url) && !article.canonicalUrl) {
        useFeedStore.getState().primeCanonicalArticle(article);
      }
    }
  }, [techmemeUrls, articles]);
  const seenRowsRef = useRef<{ key: string; memo: Map<string, number | null> }>({
    key: scrollKey,
    memo: new Map(),
  });
  const staggerById = useMemo(() => {
    const mem = seenRowsRef.current;
    return staggerIndexes(articleIds, mem.key === scrollKey ? mem.memo : new Map());
  }, [articleIds, scrollKey]);
  useEffect(() => {
    const mem = seenRowsRef.current;
    if (mem.key !== scrollKey) seenRowsRef.current = { key: scrollKey, memo: new Map() };
    rememberStagger(seenRowsRef.current.memo, articleIds, staggerById);
  }, [articleIds, scrollKey, staggerById]);

  // ── Mesure du débordement ────────────────────────────────────────
  // Le store décide s'il faut une page de rattrapage après un ✓, mais il n'a
  // pas de DOM : seule la liste sait si elle a encore quelque chose à faire
  // défiler. Elle publie donc ce fait dans un canal hors React
  // (`src/lib/listOverflow.ts`), que `toggleRead` LIT au moment du retrait.
  //
  // Publier n'est pas décider : rien ici n'appelle `loadMore`, ne pose d'état
  // React ni ne re-rend quoi que ce soit. C'est ce qui interdit la boucle du
  // `useAutoLoadMore` retiré le 2026-09-01 — la mesure ne se rappelle jamais
  // elle-même.
  const measureOverflow = useCallback(() => {
    // While the reader owns the document, the (hidden) list has no metrics of
    // its own and the document's metrics belong to the reader — publishing
    // either would corrupt the catch-up decision. Keep the last known state.
    if (docScroll && isMobileStackReading()) return;
    // Document mode measures the viewport scroll metrics; container mode
    // measures the list's own overflow channel as before.
    if (docScroll) {
      const scroller = document.scrollingElement ?? document.documentElement;
      publishListCanScroll(
        listOverflows({ scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight })
      );
      return;
    }
    const el = listRef.current;
    if (!el) return;
    publishListCanScroll(
      listOverflows({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight })
    );
  }, [docScroll]);

  // Après CHAQUE rendu : c'est le rendu qui retire la ligne, donc le seul
  // moment où la liste vient peut-être de cesser de déborder.
  useEffect(() => {
    measureOverflow();
  });

  // Le conteneur peut changer de taille sans qu'aucune ligne ne bouge —
  // fenêtre agrandie, barre latérale repliée, clavier virtuel — et une liste
  // qui débordait cesse alors de déborder. `ResizeObserver` couvre les trois ;
  // le repli sur `resize` sert les environnements qui ne l'ont pas.
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measureOverflow);
      ro.observe(el);
    } else {
      window.addEventListener('resize', measureOverflow);
    }
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', measureOverflow);
      // Plus aucune liste à l'écran (onglet mobile, volet de lecture plein
      // écran) : la dernière mesure serait figée et un ✓ depuis le volet de
      // lecture demanderait une page par geste, sans que personne ne la voie.
      resetListCanScroll();
    };
  }, [measureOverflow]);

  // Automatic read status must be driven by genuine user scrolling, not by
  // IntersectionObserver notifications caused by a sort/re-render.
  const userScrollIntentRef = useRef(false);
  const userScrollIntentTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastScrollTopRef = useRef<number | null>(null);
  const userScrollEpochRef = useRef(0);
  const processedScrollEpochRef = useRef(0);
  const userScrollDirectionRef = useRef<'up' | 'down' | null>(null);

  const noteUserScrollIntent = useCallback(() => {
    userScrollIntentRef.current = true;
    if (userScrollIntentTimerRef.current) clearTimeout(userScrollIntentTimerRef.current);
    userScrollIntentTimerRef.current = setTimeout(() => {
      userScrollIntentRef.current = false;
      userScrollIntentTimerRef.current = null;
    }, 250);
  }, []);

  const handleScroll = useCallback(() => {
    // Document mode: while the reader owns the document, a window scroll
    // event is the READER scrolling — never record it as list scrolling
    // (it would corrupt the list's saved position).
    if (docScroll && isMobileStackReading()) return;
    // The scroller that owns the event: document in doc mode, the list
    // element in container mode.
    const scroller = docScroll
      ? (document.scrollingElement ?? document.documentElement)
      : listRef.current;
    if (!scroller) return;
    const { scrollTop: top, scrollHeight: height, clientHeight: client } = scroller;
    const previousTop = lastScrollTopRef.current;
    if (previousTop !== null && top !== previousTop && userScrollIntentRef.current) {
      userScrollDirectionRef.current = top > previousTop ? 'down' : 'up';
      userScrollEpochRef.current += 1;
      userScrollIntentRef.current = false;
      if (userScrollIntentTimerRef.current) clearTimeout(userScrollIntentTimerRef.current);
      userScrollIntentTimerRef.current = null;
    }
    lastScrollTopRef.current = top;
    listScrollMem.set(scrollKeyRef.current, top);
    // Les images qui finissent de charger changent `scrollHeight` sans aucun
    // rendu React : le défilement est la meilleure occasion de se remettre à
    // jour, et les hauteurs sont déjà lues juste en dessous.
    publishListCanScroll(listOverflows({ scrollHeight: height, clientHeight: client }));
    if (
      shouldLoadMore({
        hasContinuation,
        loading,
        loadingMore,
        scrollTop: top,
        scrollHeight: height,
        clientHeight: client,
      })
    ) {
      loadMore();
    }
  }, [hasContinuation, loading, loadingMore, loadMore, docScroll]);

  // Restore the saved scroll position once, after the list has content
  // (covers remounts; on mobile the list stays mounted so position persists).
  useLayoutEffect(() => {
    if (didRestoreRef.current) return;
    const el = listRef.current;
    if (!el || loading || articles.length === 0) return;
    const saved = listScrollMem.get(scrollKey);
    if (saved) el.scrollTop = saved;
    didRestoreRef.current = true;
  }, [loading, articles.length, scrollKey]);

  // Document mode: the saved coordinates are DOCUMENT offsets (identical to
  // the old container scrollTop — the pinned chrome holds the same flow space
  // and sticks, so content offset S sits at scrollY S). Restore tracks every
  // view switch: when the view changes without a stack push, this brings the
  // new view back where it was.
  useLayoutEffect(() => {
    if (!docScroll || loading || articles.length === 0) return;
    const saved = listScrollMem.get(scrollKey);
    // Same guard as container mode: only restore a position that was
    // actually remembered for this view.
    if (saved) window.scrollTo(0, saved);
  }, [docScroll, loading, articles.length, scrollKey]);

  // Pull-to-refresh — custom gesture (mobile/tablet). Native touchmove with
  // passive:false so we can preventDefault while pulling at the top.
  // Document mode: "at the top" is the document being at scroll 0.
  const atScrollTop = useCallback(
    () => (docScroll ? window.scrollY <= 0 && !isMobileStackReading() : (listRef.current?.scrollTop ?? 0) <= 0),
    [docScroll],
  );
  useEffect(() => {
    if (isDesktop) return;
    const el = listRef.current;
    if (!el) return;
    const st = pullRef.current;

    function onStart(e: TouchEvent) {
      st.startY = e.touches[0].clientY;
      st.atTop = atScrollTop();
      st.pulling = false;
      st.dist = 0;
    }
    function onMove(e: TouchEvent) {
      if (refreshingRef.current) return;
      const y = e.touches[0].clientY;
      if (!st.atTop) {
        if (atScrollTop()) { st.atTop = true; st.startY = y; } else return;
      }
      const dy = y - (st.startY ?? 0);
      if (dy <= 0) {
        if (st.pulling) { st.pulling = false; st.dist = 0; setPull(0); }
        return;
      }
      st.pulling = true;
      e.preventDefault();
      st.dist = Math.min(90, dy * 0.5);
      setPull(st.dist);
    }
    function onEnd() {
      if (!st.pulling) return;
      st.pulling = false;
      if ((st.dist ?? 0) >= PULL_TRIGGER) {
        refreshingRef.current = true;
        setRefreshing(true);
        setPull(PULL_TRIGGER);
        Promise.resolve(silentRefresh()).finally(() => {
          refreshingRef.current = false;
          setRefreshing(false);
          setPull(0);
        });
      } else {
        setPull(0);
      }
      st.dist = 0;
    }

    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', onEnd, { passive: true });
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
    };
  }, [isDesktop, silentRefresh, atScrollTop]);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    // Seed the baseline after scroll restoration, so mounting a list at a saved
    // position is not mistaken for user scrolling.
    lastScrollTopRef.current = docScroll
      ? document.scrollingElement?.scrollTop ?? 0
      : el.scrollTop;
    const onKeyDown = (event: KeyboardEvent) => {
      if (['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' '].includes(event.key)) {
        noteUserScrollIntent();
      }
    };
    // Document mode: the scroll event never fires on an inner element — it is
    // a window event. Intent listeners stay on the list element (they bubble,
    // and they must not fire from the reader — see the reader guard above).
    const scrollTarget: EventTarget = docScroll ? window : el;
    scrollTarget.addEventListener('scroll', handleScroll);
    el.addEventListener('wheel', noteUserScrollIntent, { passive: true });
    el.addEventListener('touchmove', noteUserScrollIntent, { passive: true });
    el.addEventListener('pointerdown', noteUserScrollIntent, { passive: true });
    el.addEventListener('keydown', onKeyDown);
    return () => {
      scrollTarget.removeEventListener('scroll', handleScroll);
      el.removeEventListener('wheel', noteUserScrollIntent);
      el.removeEventListener('touchmove', noteUserScrollIntent);
      el.removeEventListener('pointerdown', noteUserScrollIntent);
      el.removeEventListener('keydown', onKeyDown);
      if (userScrollIntentTimerRef.current) clearTimeout(userScrollIntentTimerRef.current);
      userScrollIntentTimerRef.current = null;
      userScrollIntentRef.current = false;
    };
  }, [handleScroll, noteUserScrollIntent, docScroll]);

  // ── Marquer lu au défilement (optionnel) ──────────────────────────
  // Éteint par défaut. Jamais pendant une recherche : on parcourt alors des
  // résultats, on ne dépile pas une file.
  //
  // `seenRef` retient les lignes qui ont été visibles au moins une fois. Sans
  // lui, le premier appel de l'observateur — qui rapporte l'état de TOUTES les
  // lignes observées — marquerait lu tout ce qui se trouve au-dessus d'une
  // position de défilement restaurée.
  //
  // L'écriture passe par `toggleRead`, l'un des cinq sites d'écriture
  // existants : ce n'est pas un sixième, et le repli en cas d'échec ainsi que
  // `persistCurrentView()` s'appliquent donc déjà.
  const observerRef = useRef<IntersectionObserver | null>(null);
  const seenRef = useRef<Set<string>>(new Set());
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    // Document mode: the viewport is the intersection root; the pinned app
    // chrome overlaying the top is excluded with a matching top rootMargin
    // so "scrolled past the top" stays exactly where it was in container
    // mode (rows vanishing behind the pinned header).
    const docMode = docScroll && typeof document !== 'undefined'
      ? document.documentElement.dataset.scroll === 'doc'
      : false;
    const chromeH = docMode ? chromeTopHeight() : 0;
    const root = docMode ? null : listRef.current;
    const timers = timersRef.current;
    const seen = seenRef.current;
    const active = markReadOnScroll && !searchQuery;
    const canObserve = docMode ? root === null : !!root;
    if (!active || !canObserve || typeof IntersectionObserver === 'undefined') {
      observerRef.current?.disconnect();
      observerRef.current = null;
      timers.forEach(clearTimeout);
      timers.clear();
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        const scrollEpoch = userScrollEpochRef.current;
        // The observer's initial callback is also how we learn which rows have
        // actually been visible. Always record entries entering the viewport,
        // even when no scroll happened; otherwise the initial callback is
        // discarded and no article ever qualifies as "seen".
        const canMarkFromThisCallback = shouldProcessReadObserver(
          scrollEpoch,
          processedScrollEpochRef.current,
          userScrollDirectionRef.current,
        );
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.articleId;
          if (!id) continue;

          if (entry.isIntersecting) {
            seen.add(id);
            // Revenue à l'écran : on annule, l'utilisateur est remonté.
            const pending = timers.get(id);
            if (pending) { clearTimeout(pending); timers.delete(id); }
            continue;
          }

          // Sorting/re-rendering can also generate exit notifications. They
          // must never mark articles read unless a fresh downward user scroll
          // authorized this callback.
          if (!canMarkFromThisCallback) continue;

          const pastTop = scrolledPastTop(entry.boundingClientRect, entry.rootBounds);
          const article = useFeedStore.getState().articles.find((a) => a.id === id);
          if (!article || !shouldMark(article, pastTop, seen)) continue;
          if (timers.has(id)) continue;

          timers.set(id, setTimeout(() => {
            timers.delete(id);
            // Relire l'article : il a pu être ouvert — donc marqué lu — entre
            // la programmation et l'échéance.
            const fresh = useFeedStore.getState().articles.find((a) => a.id === id);
            // Implicite : c'est le défilement qui décide, pas l'utilisateur.
            // Sans ce drapeau, la liste s'effondrerait sous lui pendant qu'il
            // fait défiler.
            if (fresh && !fresh.read) useFeedStore.getState().toggleRead(fresh, { implicit: true });
          }, MARK_READ_DELAY_MS));
        }
        if (scrollEpoch > processedScrollEpochRef.current) {
          processedScrollEpochRef.current = scrollEpoch;
        }
      },
      {
        root,
        threshold: 0,
        ...(chromeH > 0 ? { rootMargin: `${-chromeH}px 0px 0px 0px` } : {}),
      }
    );
    observerRef.current = observer;

    const rowsRoot: ParentNode = root ?? document;
    rowsRoot.querySelectorAll('[data-article-id]').forEach((node) => observer.observe(node));

    return () => {
      observer.disconnect();
      observerRef.current = null;
      timers.forEach(clearTimeout);
      timers.clear();
    };
  }, [markReadOnScroll, searchQuery, articles.length, docScroll]);

  // Changer de vue repart d'une page blanche : les lignes de la vue
  // précédente ne doivent pas compter comme « déjà vues ».
  useEffect(() => {
    seenRef.current.clear();
  }, [scrollKey]);

  // Focus search input when opened
  useEffect(() => {
    if (searchOpen && searchInputRef.current) {
      searchInputRef.current.focus();
    }
    if (searchOpen) setHistory(loadSearchHistory(activeServerId));
  }, [searchOpen, activeServerId]);

  // Le store referme la recherche dès que la vue change (`closeSearch`) : la
  // boîte doit suivre, sinon elle reste remplie au-dessus d'une liste qui
  // n'est plus filtrée — vu sur l'instance de dev, la requête « debian »
  // flottait au-dessus de « Tous les flux » entier. Clé sur la vue, pas sur
  // `searchQuery` : celui-ci est vide aussi pendant qu'on tape, et effacer
  // alors reviendrait à manger la frappe.
  const viewSignature = `${selectedFeed?.id ?? ''}:${filter}`;
  const lastViewSignature = useRef(viewSignature);
  useEffect(() => {
    if (lastViewSignature.current === viewSignature) return;
    lastViewSignature.current = viewSignature;
    setSearchValue('');
    setSearchOpen(false);
  }, [viewSignature]);

  // Keyboard shortcut asks for the search: open it — the effect above then
  // focuses the input once it exists.
  useEffect(() => {
    const open = () => setSearchOpen(true);
    window.addEventListener('frirss:open-search', open);
    return () => window.removeEventListener('frirss:open-search', open);
  }, []);

  function runSearch(query: string) {
    const value = query.trim();
    if (!value) return;
    search(value);
    rememberSearch(activeServerId, value);
    setHistory(loadSearchHistory(activeServerId));
  }

  function handleClearSearch() {
    setSearchValue('');
    setSearchOpen(false);
    clearSearch();
  }

  /**
   * Le clic ouvre une BOÎTE quand la confirmation est demandée (réglage
   * `confirmMarkAllRead`), au lieu de poser un « Confirmer ? » à la place du
   * bouton — issue #17 : ce second état tombait sous le curseur, donc le
   * second clic d'un double-clic le validait. Une boîte a son bouton
   * ailleurs, et elle annonce ce qui va être marqué.
   *
   * Le compte vient du compteur de non-lus de la vue, pas des articles
   * chargés : le serveur vide TOUT le flux, pas seulement la page affichée.
   * Le retour en arrière, lui, vit dans le store (`markAllAsRead` relève les
   * non-lus avant d'appeler) et s'offre par un bandeau.
   */
  function handleMarkAllRead() {
    if (markAllReadAction(confirmMarkAllRead, false) === 'ask') {
      // Le relevé des non-lus part MAINTENANT, pendant que la question est
      // lue : il coûte une requête par millier d'articles, et ce temps ne doit
      // pas s'ajouter après la validation. Annuler l'abandonne, il n'a rien
      // écrit.
      useFeedStore.getState().prepareMarkAllUndo();
      setAsk({ kind: 'all' });
      return;
    }
    markAllAsRead();
  }

  const feedName = selectedFeed ? selectedFeed.title : t('articleList.allFeeds');
  // The view a search is scoped to — shown in the search placeholder.
  const searchScope = selectedFeed
    ? selectedFeed.title
    : filter === 'readlater'
      ? t('sidebar.readLater')
      : filter === 'starred'
        ? t('sidebar.starred')
        : filter === 'unread'
          ? t('sidebar.unread')
          : t('articleList.allFeeds');
  // For global views, show the active view name rather than the generic
  // "All feeds" title. When a specific feed is selected, keep that feed's name.
  const title = selectedFeed
    ? selectedFeed.title
    : filter === 'interesting'
      ? t('sidebar.interesting', { defaultValue: 'Interesting' })
      : filter === 'unread'
        ? t('sidebar.unread', { defaultValue: 'Unread' })
        : filter === 'starred'
          ? t('sidebar.starred', { defaultValue: 'Favorites' })
          : filter === 'infrequent'
            ? t('sidebar.infrequent', { defaultValue: 'Infrequent sites' })
            : filter === 'recentlyread'
              ? t('sidebar.recentlyRead', { defaultValue: 'Recently Read' })
              : filter === 'readlater'
                ? t('articleList.readLaterSuffix', { defaultValue: 'Read later' })
                : feedName;

  // Mark-as-read changes only `article.read`, but it replaces the articles
  // array in the store. Ranking every article again on each such update makes
  // the Interesting list stutter while scrolling. Rank by the fields that
  // actually influence relevance, then hydrate the ranked IDs from the live
  // store objects so read/star state stays current without rerunning the model.
  // Only the Interesting view is ranked; other views skip the work entirely.
  const isInterestingView = filter === 'interesting';
  // Plafond par flux pour le pool classé (voir `interestingPool.ts`) : un
  // flux bavard (agrégateur, bookmarks populaires) peut remplir la fenêtre
  // chargée à lui seul, et le haut de la liste devient « ce que CE flux a
  // publié », pas « ce qui vous intéresse ». Le plafond retient les plus
  // récents par flux pour le classement ; le surplus reste affiché après le
  // pool classé (voir `rankedArticles`).
  const interestingPool = useMemo(
    () => (isInterestingView
      ? capPerFeed(articles, INTERESTING_POOL_FEED_CAP)
      : { pool: articles, rest: [] as Article[] }),
    [articles, isInterestingView],
  );
  // Pool du rendu courant, lisible par le memo du classement sans en être
  // une dépendance (voir `rankedArticleKeys`).
  const rankingPoolRef = useRef(interestingPool);
  rankingPoolRef.current = interestingPool;
  const interestingRankingKey = useMemo(
    () => (isInterestingView ? articles.map((article) => [
      article.id,
      article.url,
      article.title,
      article.summary,
      article.content,
      // An undated article's \`published\` is the time it was loaded, which a
      // background reload renews; it must not count as a change of the list.
      article.publishedMissing ? '' : article.published,
    ].join('\\u001f')).join('\\u001e') : ''),
    [articles, isInterestingView],
  );
  // ── Rank epochs: the sort is computed exactly once per epoch ──────────
  // One epoch = one publish of the ranked list. Everything a sort needs —
  // semantic scores, external evidence, story rows — is BUFFERED while the
  // epoch is open and applied in a single batch when the fill completes:
  // every enabled channel settled, or the hard cap below expiring. The
  // reader therefore sees at most ONE transition per epoch, right after
  // opening the app, and never a re-sort while reading — including the
  // initial fill, which used to apply live. Data that misses the publish
  // (slow nightly embedding waves, evidence polls that outlive the cap)
  // stays buffered and applies at the next boundary: the reader returning
  // to the app, or a manual refresh.
  const rankEpoch = useRankEpochStore((state) => state.epoch);
  const fillGateRef = useRef({ scores: false, evidence: false, stories: false });
  // One publish per epoch: fillPublishedRef flips on the first publish;
  // later arrivals accumulate in the buffers below for the next boundary.
  const fillPublishedRef = useRef(false);
  const pendingScoresRef = useRef<SemanticScoresByUrl>({});
  const heldCoverageRef = useRef<Record<string, CoverageEntry> | null>(null);
  const heldStoryGroupsRef = useRef<StoryGroupsResponse | null>(null);
  // Bumped on every publish: re-runs the ranked-order memo against the pool
  // as it stands at publish time, even for algorithms whose state inputs
  // did not change (Intelligence Next reads no scores or evidence).
  const [fillGeneration, setFillGeneration] = useState(0);
  // The epoch's own content key: article changes (new arrivals, background
  // content refreshes) are held for the whole epoch — new articles join at
  // the bottom in the meantime, and the publish ranks the full pool once.
  // The latch initializes empty when the store has not loaded yet, so the
  // FIRST real key of a session is adopted immediately (also for the cohort
  // keys below); everything after that holds until the next boundary.
  const adoptFirstContent = (adopted: string, latest: string) =>
    !fillPublishedRef.current && !adopted && !!latest;
  const frozenRankingKey = useLatchedValue(
    interestingRankingKey,
    [rankEpoch, isInterestingView],
    adoptFirstContent,
  );
  const semanticNeeded = useMemo(
    () => needsSemanticScores(interestingAlgorithm, interestingRankingWeights),
    [interestingAlgorithm, interestingRankingWeights],
  );
  // Identity of the weight settings: the persisted order (see `restoredRankedOrderRef`)
  // is only restored while these are unchanged — a slider move must re-rank
  // immediately, not replay the previous order.
  const rankingWeightsKey = useMemo(
    () => JSON.stringify(interestingRankingWeights),
    [interestingRankingWeights],
  );
  // Leaving or backgrounding the app ends the epoch: pending votes flush
  // (useIntelligenceFeedback) and buffered data applies, so the next open is
  // fully sorted. Returning starts the next epoch the same way.
  useEffect(() => {
    const onVisibility = (): void => {
      useRankEpochStore.getState().bump();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  // Coming back to the Interesting view from another list is a boundary
  // too: votes cast on plain lists flush before the ranking is seen again.
  const wasInterestingRef = useRef(isInterestingView);
  useEffect(() => {
    if (isInterestingView && !wasInterestingRef.current) useRankEpochStore.getState().bump();
    wasInterestingRef.current = isInterestingView;
  }, [isInterestingView]);
  // ── Layer A: discovery evidence acquisition ──────────────────────────
  // Independent of ranking and slider state. One acquisition per (algorithm,
  // cohort, active-source set); only pairs lacking fresh evidence are
  // requested; previous evidence is kept until replaced, never cleared on
  // refetch. Weight moves that do not cross zero never hit the network.
  const externalSignalSources = useMemo(() => externalSourcesForAlgorithm(interestingAlgorithm, interestingRankingWeights), [interestingAlgorithm, interestingRankingWeights]);
  const externalSignalSourcesKey = useMemo(() => [...externalSignalSources].sort().join('+'), [externalSignalSources]);
  // Gate reset: disabled channels count as settled (they can never fill);
  // enabled channels re-open at every epoch boundary and on settings
  // changes — the reader asked for a different sort there anyway. Defined
  // before the acquisition effects so it runs first on each commit; placed
  // after `publishFill` below because a warm session cache publishes here.
  // Cohort identity is URL-based: a background content refresh must not
  // trigger provider requests, only a genuinely different candidate set.
  const interestingCohortKey = useMemo(
    () => (isInterestingView ? evidenceCohortKey(interestingPool.pool.slice(0, ACQUISITION_CAP)) : ''),
    [interestingPool, isInterestingView],
  );
  // The displayed cohort, for story grouping in every view.
  const storiesCohortKey = useMemo(
    () => evidenceCohortKey((isInterestingView ? interestingPool.pool : articles).slice(0, ACQUISITION_CAP)),
    [articles, interestingPool, isInterestingView],
  );
  // The article pool settles when its cohort has gone ARTICLE_SETTLE_MS
  // without changing — the opening page chain (up to 300 articles) has
  // arrived. Acquisitions wait for this and then run once against the full
  // pool. At an epoch boundary with an unchanged cohort it is already true,
  // so returning to the app pays no extra wait.
  const [articlesSettled, setArticlesSettled] = useState(false);
  useEffect(() => {
    if (!storiesCohortKey) {
      setArticlesSettled(false);
      return;
    }
    const timer = window.setTimeout(() => setArticlesSettled(true), ARTICLE_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [storiesCohortKey]);
  // The acquisition's cohort key, frozen at epoch boundaries: mid-epoch
  // arrivals do not restart the evidence acquisition or clear what is on
  // screen; the (possibly changed) cohort is adopted at the next epoch.
  const frozenCohortKey = useLatchedValue(
    interestingCohortKey,
    [rankEpoch, isInterestingView],
    adoptFirstContent,
  );
  const acquisition = useMemo(
    () => (isInterestingView && externalSignalSources.length ? acquisitionKey(interestingAlgorithm, frozenCohortKey, externalSignalSources) : ''),
    [isInterestingView, interestingAlgorithm, frozenCohortKey, externalSignalSources.length], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const evidenceRunRef = useRef(0);
  const acquisitionControllerRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<number | undefined>(undefined);
  const lastCohortRef = useRef('');
  // Mirrors for the async request loop: always the latest values, readable
  // without re-subscribing the effect to every render.
  const latestArticlesRef = useRef(articles);
  const evidenceRef = useRef<TimedEvidenceByUrl>(restoredRankInputs?.evidence ?? {});
  // Evidence never touches state directly: it accumulates in the ref and
  // reaches the ranker only through the epoch's single publish.
  const applyEvidence = useRef((updater: (prev: TimedEvidenceByUrl) => TimedEvidenceByUrl) => {
    evidenceRef.current = updater(evidenceRef.current);
  });
  // The single publish of an epoch: applies every buffered channel in one
  // commit, so the ranker recomputes exactly one new order.
  const publishFill = useCallback(() => {
    if (fillPublishedRef.current) return;
    fillPublishedRef.current = true;
    if (Object.keys(pendingScoresRef.current).length) {
      const pending = pendingScoresRef.current;
      pendingScoresRef.current = {};
      setSemanticScores((current) => ({ ...current, ...pending }));
    }
    setExternalEvidence(evidenceRef.current);
    if (heldCoverageRef.current) {
      const coverage = heldCoverageRef.current;
      heldCoverageRef.current = null;
      setArticleCoverage(coverage);
    }
    if (heldStoryGroupsRef.current) {
      const story = heldStoryGroupsRef.current;
      heldStoryGroupsRef.current = null;
      setStoryGroups(story);
    }
    setFillGeneration((generation) => generation + 1);
  }, []);
  // Publish as soon as every enabled channel has settled; the hard cap
  // below covers channels stuck in long polls (nightly embedding waves,
  // stalled providers).
  const maybePublishFill = useCallback(() => {
    const gates = fillGateRef.current;
    if (gates.scores && gates.evidence && gates.stories) publishFill();
  }, [publishFill]);
  // Gate reset: disabled channels count as settled (they can never fill);
  // enabled channels re-open at every epoch boundary and on settings
  // changes — the reader asked for a different sort there anyway.
  //
  // A remount that finds this session's last published inputs (same server,
  // same enabled channels, within the cache TTL) publishes the sorted order
  // right here, on the first commit, instead of leaving the reader on the
  // provisional order while the acquisitions refetch everything. It is a
  // one-shot: later epochs fill normally, so fresh data is never held back.
  useEffect(() => {
    fillGateRef.current = {
      scores: !semanticNeeded,
      evidence: externalSignalSources.length === 0,
      stories: !storyGroupsEnabled,
    };
    fillPublishedRef.current = false;
    if (!isInterestingView || cacheFastPublishedRef.current) return;
    const cached = readSessionRankInputs(cacheServerId);
    if (!cached || !coversEpoch(cached, {
      semantic: semanticNeeded,
      sourcesKey: externalSignalSourcesKey,
      stories: storyGroupsEnabled,
    })) return;
    cacheFastPublishedRef.current = true;
    evidenceRef.current = cached.evidence;
    fillGateRef.current = { scores: true, evidence: true, stories: true };
    publishFill();
  }, [rankEpoch, semanticNeeded, externalSignalSources.length, externalSignalSourcesKey, storyGroupsEnabled, isInterestingView, cacheServerId, publishFill]);
  // Persist the published inputs for this session — the next remount reads
  // them (see the cache-publish above). Runs once per publish, after the
  // publish's state updates have committed, so the snapshot is exactly what
  // the reader is looking at.
  useEffect(() => {
    if (!fillPublishedRef.current) return;
    writeSessionRankInputs({
      serverId: cacheServerId,
      semantic: semanticNeeded,
      sourcesKey: externalSignalSourcesKey,
      stories: storyGroupsEnabled,
      evidence: externalEvidence,
      scores: semanticScores,
      coverage: articleCoverage,
      storiesData: storyGroups,
    });
  // One write per publish; the other values are read from the commit the
  // publish produced, not subscribed to (a mid-epoch change cannot happen —
  // these states only move at a publish).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fillGeneration]);
  useEffect(() => {
    const timer = window.setTimeout(publishFill, RANK_FILL_PUBLISH_CAP_MS);
    return () => window.clearTimeout(timer);
  // The cap restarts with the epoch and on settings changes (which reopen
  // the gates mid-epoch); publishFill is stable.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rankEpoch, semanticNeeded, externalSignalSources.length, storyGroupsEnabled]);
  const publishedByUrlRef = useRef(new Map<string, number>());
  useEffect(() => {
    // Le pool plafonné (et non la liste brute) porte les cohortes de
    // preuves : les articles excédentaires d'un flux bavard ne sont pas
    // classés, les demander aux fournisseurs de signaux ne sert à rien.
    latestArticlesRef.current = isInterestingView ? interestingPool.pool : articles;
    publishedByUrlRef.current = new Map(articles.map((article) => [article.url, article.publishedMissing ? article.published : article.published]));
  }, [articles, interestingPool, isInterestingView]);
  // Publisher identity for the consensus source: the same normalization
  // Intelligence Next uses (site-URL host, feeds of one host count once).
  const publisherByFeedRef = useRef(new Map<string, string>());
  useEffect(() => {
    const map = new Map<string, string>();
    for (const subscription of subscriptions) {
      if (!subscription?.id || map.has(subscription.id)) continue;
      try { map.set(subscription.id, feedPublisher(subscription)); } catch { /* no usable URL: falls back inside feedPublisher */ }
    }
    publisherByFeedRef.current = map;
  }, [subscriptions]);

  useEffect(() => {
    if (!isInterestingView || !externalSignalSourcesKey) {
      // Algorithm without external signals (or left the view): drop evidence,
      // it will be refetched when a signal-carrying algorithm returns. The
      // channel also settles here — off the Interesting view it never fills,
      // and the story rows must still be able to publish on plain lists.
      fillGateRef.current.evidence = true;
      maybePublishFill();
      if (evidenceRef.current && Object.keys(evidenceRef.current).length) {
        applyEvidence.current(() => ({}));
        setArticleCoverage((current) => Object.keys(current).length ? {} : current);
        setStoryGroups(null);
        useDiscoveryCoverageStore.getState().clear();
      }
      lastCohortRef.current = '';
      return;
    }
    // A wholly replaced cohort invalidates every per-article slot.
    if (lastCohortRef.current && lastCohortRef.current !== frozenCohortKey) {
      applyEvidence.current(() => ({}));
      setArticleCoverage({});
      setStoryGroups(null);
    }
    lastCohortRef.current = frozenCohortKey;

    // Wait for the article pool to settle before the first acquisition, so
    // the epoch fetches the full cohort once. Re-running on articlesSettled
    // takes the effect from waiting to acquiring.
    if (!articlesSettled) return;

    const run = ++evidenceRunRef.current;
    const controller = new AbortController();
    // Supersede the previous acquisition and its pending polls.
    acquisitionControllerRef.current?.abort();
    acquisitionControllerRef.current = controller;
    window.clearTimeout(pollTimerRef.current);

    // `consensus` is a signal in the blend but never a /external-signals
    // source: the server serves it from the /coverage endpoint below, and its
    // whitelist rejects it (400) — which would leave this channel unsettled
    // for the whole epoch and push every publish onto the hard cap.
    const wireSources = externalSignalSources.filter((source) => source !== 'consensus');
    const request = async (attempt: number, startedAt: number): Promise<void> => {
      if (controller.signal.aborted || evidenceRunRef.current !== run) return;
      const candidates = missingPairs(latestArticlesRef.current.slice(0, ACQUISITION_CAP), wireSources, evidenceRef.current, Date.now());
      const consensusWanted = externalSignalSources.includes('consensus');
      if (!candidates.length && attempt > 0) return;
      const byUrl = new Map(latestArticlesRef.current.map((article) => [article.url, article]));
      const toSignalRequest = ({ url, title, summary, content, published }: Article): ExternalSignalArticle => ({
        url, title, summary, content, published: published || undefined,
      });
      const toCoverageRequest = ({ url, title, summary }: Article) => ({
        url, title, summary,
        publisher: publisherByFeedRef.current.get(byUrl.get(url)?.sourceId ?? '') ?? '',
        published: byUrl.get(url)?.published ?? 0,
      });
      try {
        const [signals, coverage] = await Promise.all([
          candidates.length
            ? getExternalSignals(candidates.map(toSignalRequest), wireSources, controller.signal)
            : Promise.resolve(null),
          consensusWanted
            ? getCoverage(candidates.map(toCoverageRequest), controller.signal).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (controller.signal.aborted || evidenceRunRef.current !== run) return;
        const fetchedAt = Date.now();
        if (signals) {
          // The server may still be a v1 image (rolling swap): convert legacy
          // slots; otherwise contract v2 states arrive directly.
          const incoming = signals.version === 2
            ? timedEvidenceFromStates(signals.signals as ExternalSignalsV2, fetchedAt)
            : timedEvidenceFromStates(legacySignalsToEvidence(signals.signals as ExternalSignalsByUrl), fetchedAt);
          // An outage must not erase a fresh measurement.
          applyEvidence.current((previous) => mergeEvidence(previous, incoming, fetchedAt, publishedByUrlRef.current));
        }
        if (coverage) {
          heldCoverageRef.current = coverage.coverage;
          // Publisher consensus is a signal source, not just a UI counter:
          // the coverage response carries the measured boost per article, so
          // it must land in the evidence map or the consensus slider (Custom)
          // does nothing while every cohort still pays for the embeddings.
          // A cluster with origins has a measured boost; zero origins is an
          // informative "looked, nothing found"; entries outside the 48 h
          // window are neutral on the wire.
          const consensus: TimedEvidenceByUrl = {};
          for (const [url, entry] of Object.entries(coverage.coverage)) {
            const state: ExternalEvidence['state'] = entry.excluded
              ? 'not-applicable'
              : entry.origins > 0 ? 'measured' : 'none';
            consensus[url] = {
              consensus: { state, value: state === 'measured' ? entry.boost : undefined, source: 'consensus', fetchedAt },
            };
          }
          applyEvidence.current((previous) => mergeEvidence(previous, consensus, fetchedAt, publishedByUrlRef.current));
          const counts = coverageCounts(latestArticlesRef.current.slice(0, ACQUISITION_CAP), externalSignalSources, evidenceRef.current);
          useDiscoveryCoverageStore.getState().set(counts.measured, counts.candidates);
        }
        const pending = signals?.pending ?? [];
        if (!pending.length) {
          fillGateRef.current.evidence = true;
          maybePublishFill();
        } else if (Date.now() - startedAt >= EXTERNAL_POLL_TOTAL_MS) {
          // Poll budget spent with lookups still pending: settle anyway so
          // the fill can publish; the stragglers apply at the next boundary.
          fillGateRef.current.evidence = true;
          maybePublishFill();
        } else {
          const delay = EXTERNAL_POLL_DELAYS_MS[Math.min(attempt, EXTERNAL_POLL_DELAYS_MS.length - 1)];
          pollTimerRef.current = window.setTimeout(() => { void request(attempt + 1, startedAt); }, delay);
        }
      } catch (error) {
        // Aborted or network failure: the current evidence stands. A
        // definitive client error (4xx) will not heal by retrying — settle
        // the channel so the epoch publishes normally instead of riding the
        // hard cap; the missing source stays neutral. Other failures settle
        // once the poll budget is spent.
        if (controller.signal.aborted) return;
        const status = (error as { response?: { status?: number } } | undefined)?.response?.status;
        if ((typeof status === 'number' && status >= 400 && status < 500)
          || Date.now() - startedAt >= EXTERNAL_POLL_TOTAL_MS) {
          fillGateRef.current.evidence = true;
          maybePublishFill();
        }
      }
    };
    void request(0, Date.now());
    return () => {
      controller.abort();
      window.clearTimeout(pollTimerRef.current);
    };
  // The acquisition key (algorithm + frozen cohort + active sources) is the
  // only trigger; slider moves and content refreshes never reach the network
  // here, and epoch boundaries re-run it. articlesSettled lets the first run
  // of an epoch wait for the article pool before fetching.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isInterestingView, acquisition, externalSignalSourcesKey, frozenCohortKey, rankEpoch, articlesSettled]);
  // Story cohort, frozen like the evidence cohort: mid-epoch arrivals do
  // not restart the grouping; the epoch boundary adopts the new cohort.
  const frozenStoriesCohortKey = useLatchedValue(
    storiesCohortKey,
    [rankEpoch, isInterestingView],
    adoptFirstContent,
  );
  // Mobile browsers suspend JS timers while the tab is backgrounded; a poll
  // chain frozen mid-fill can then be torn down on resume (cohort drift) and
  // never restart. Bumping this tick on every return-to-foreground restarts
  // the story acquisition: complete cohorts answer from the server's cohort
  // cache in well under a second, so the cost of a redundant restart is tiny.
  const [storyResumeTick, setStoryResumeTick] = useState(0);
  useEffect(() => {
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') setStoryResumeTick((tick) => tick + 1);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);
  // ── Story grouping acquisition ────────────────────────────────────────
  // A display feature of its own, deliberately NOT part of the external-
  // signal acquisition: it must run for EVERY algorithm (and in the plain
  // lists too), otherwise the feed shows no story rows whenever no signal
  // experiment is enabled — the exact failure shipped in v1. Keyed on the
  // displayed pool's FROZEN cohort (epoch boundaries adopt a changed
  // cohort); polls while the server reports missing full-text vectors
  // (token-capped embedding waves fill the server cache over the first
  // minutes; vectors persist for a year, so later cohorts are near-free).
  // Responses never apply live: they buffer and reach the screen through
  // the epoch's single publish, so story rows never reshuffle rows the
  // reader is looking at.
  const lastStoryCohortRef = useRef('');
  useEffect(() => {
    if (!frozenStoriesCohortKey) return;
    if (!storyGroupsEnabled) {
      heldStoryGroupsRef.current = null;
      setStoryGroups(null);
      fillGateRef.current.stories = true;
      maybePublishFill();
      return;
    }
    const cohortChanged = lastStoryCohortRef.current !== frozenStoriesCohortKey;
    lastStoryCohortRef.current = frozenStoriesCohortKey;
    if (cohortChanged) {
      heldStoryGroupsRef.current = null;
      setStoryGroups(null);
    }
    // Wait for the article pool to settle, like the evidence acquisition:
    // group the full cohort once instead of re-collapsing per page.
    if (!articlesSettled) return;
    const controller = new AbortController();
    const startedAt = Date.now();
    let timer: number | undefined;
    const request = (attempt: number): void => {
      timer = window.setTimeout(() => {
        if (controller.signal.aborted) return;
        const pool = latestArticlesRef.current.slice(0, ACQUISITION_CAP);
        if (!pool.length) return;
        const toStoryRequest = (article: Article) => ({
          url: article.url,
          canonicalUrl: article.canonicalUrl || undefined,
          title: article.title,
          content: article.content,
          publisher: publisherByFeedRef.current.get(article.sourceId) ?? '',
          published: article.published,
        });
        void getStoryGroups(pool.map(toStoryRequest), controller.signal).then((story) => {
          if (controller.signal.aborted) return;
          heldStoryGroupsRef.current = story;
          if (!story.missing.length) {
            fillGateRef.current.stories = true;
            maybePublishFill();
            return;
          }
          if (!fillPublishedRef.current && Date.now() - startedAt < STORY_POLL_TOTAL_MS) {
            request(attempt + 1);
            return;
          }
          // Poll budget spent, or the publish already happened: settle so
          // the fill can complete; the remaining vectors arrive with a
          // later cohort and apply at the next boundary.
          fillGateRef.current.stories = true;
          maybePublishFill();
        }).catch(() => {
          // Timeout or network failure: the server cache keeps every wave's
          // vectors, so the fill is resumable — retry within the budget.
          if (!controller.signal.aborted && !fillPublishedRef.current && Date.now() - startedAt < STORY_POLL_TOTAL_MS) {
            request(attempt + 1);
            return;
          }
          fillGateRef.current.stories = true;
          maybePublishFill();
        });
      }, attempt === 0 ? 0 : STORY_POLL_DELAY_MS);
    };
    request(0);
    return () => {
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  // Cohort-keyed like the other acquisitions; latestArticlesRef supplies
  // fresh articles at each poll (new items, resolved Techmeme canonicals).
  // The enabled switch, the foreground-resume tick, the rank epoch and the
  // article-pool settle signal are dependencies: turning grouping off stops
  // the polls and drops the rows immediately, turning it on — the app coming
  // back from mobile suspension, an epoch boundary, or the pool finishing
  // its opening page chain — restarts them.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frozenStoriesCohortKey, storyGroupsEnabled, storyResumeTick, rankEpoch, articlesSettled]);

  // ── Semantic scores (soft balanced margin) ───────────────────────────
  // Fetched when the selected ranking uses them, at rank-epoch boundaries
  // (rankEpoch, feedback flushes) and once the article pool has settled.
  // Scores are kept when the influence slider goes back to 0 (raising it
  // again is instant), never cleared on refetch. The server embeds bounded
  // batches per request and reports the remainder as `missing`; polling
  // continues while the epoch is still open. Nothing applies live: scores
  // accumulate in the buffer and reach the ranker through the epoch's
  // single publish, so the list sorts exactly once per epoch; votes reach
  // the scores the same way, through the next boundary's feedback flush.
  useEffect(() => {
    if (!isInterestingView || !semanticNeeded) {
      fillGateRef.current.scores = true;
      maybePublishFill();
      return;
    }
    // Wait for the article pool to settle, like the other channels: score
    // the full cohort once instead of a new sort per arriving page.
    if (!articlesSettled) return;
    let cancelled = false;
    let pollTimer: number | undefined;
    const request = (attempt: number, delay: number): void => {
      pollTimer = window.setTimeout(() => {
        if (cancelled) return;
        const candidates = latestArticlesRef.current.slice(0, 300).map(({ url, title, summary }) => ({ url, title, summary }));
        void getSemanticScores(candidates).then((response) => {
          if (cancelled) return;
          // Reference embeddings failed on the server (provider outage):
          // retryable with backoff, capped — the fallback ordering stands.
          if (response.status === 'reference-unavailable') {
            if (attempt < SEMANTIC_REFERENCE_RETRY_LIMIT) {
              request(attempt + 1, Math.min(SEMANTIC_POLL_DELAY_MS * 2 ** attempt, 30000));
            } else {
              // Never block the publish on an unreachable provider.
              fillGateRef.current.scores = true;
              maybePublishFill();
            }
            return;
          }
          // No usable scores yet: the fallback ordering stands, keep polling
          // in case feedback or the provider becomes available.
          if (response.status === 'insufficient-feedback' || response.status === 'provider-unavailable') {
            if (attempt < SEMANTIC_POLL_LIMIT) request(attempt + 1, SEMANTIC_POLL_DELAY_MS);
            else {
              fillGateRef.current.scores = true;
              maybePublishFill();
            }
            return;
          }
          // Buffer: scores already known stay known; new ones join the
          // epoch's single publish.
          pendingScoresRef.current = { ...pendingScoresRef.current, ...response.scores };
          if (!response.missing.length) {
            fillGateRef.current.scores = true;
            maybePublishFill();
            return;
          }
          if (!fillPublishedRef.current && attempt < SEMANTIC_POLL_LIMIT) {
            request(attempt + 1, SEMANTIC_POLL_DELAY_MS);
            return;
          }
          // Poll limit reached, or the publish already happened: settle so
          // the fill can complete; the tail applies at the next boundary.
          fillGateRef.current.scores = true;
          maybePublishFill();
        }).catch(() => { /* network or server failure: the fallback ordering stands */ });
      }, delay);
    };
    request(0, 0);
    return () => {
      cancelled = true;
      if (pollTimer !== undefined) window.clearTimeout(pollTimer);
    };
  // Triggered by epoch boundaries (rankEpoch), the feedback flush at those
  // boundaries (intelligenceFeedback identity), the first article load and
  // the pool settling — NOT by every content change: mid-epoch arrivals
  // have no scores yet and join the ranking at the next boundary.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isInterestingView, semanticNeeded, intelligenceFeedback, rankEpoch, articles.length > 0, articlesSettled]);
  // Votes reach the ranked memo only through the publish too: the feedback
  // hook refetches at the boundary and its response lands a moment later —
  // without this latch that arrival would be a second, separate re-sort
  // ahead of the publish. Latching on fillGeneration applies the flushed
  // votes in the publish's own commit.
  const latchedFeedback = useLatchedValue(
    intelligenceFeedback,
    [fillGeneration],
    () => false,
  );
  // Intelligence Next — and Custom, whose base IS Intelligence Next — also
  // read the subscriptions (id, title, folder labels, feed and site URL), the
  // starred / read-later snapshot and the opened-articles snapshot. A refresh
  // rebuilds the subscription array even when nothing changed, so the context
  // is keyed by those fields only. Changes to either are not a reason to
  // reshuffle the list the reader is looking at (the favourites are re-fetched
  // on every poll), so they are adopted at the next re-rank that happens
  // anyway — new or changed articles, a vote, another algorithm or view — or
  // as soon as a signal first becomes available (e.g. subscriptions arriving
  // after the articles).
  const usesIntelligenceContext = isInterestingView
    && (interestingAlgorithm === 'intelligence-next' || interestingAlgorithm === 'custom');
  const rankingSubscriptionsKey = useMemo(
    () => (usesIntelligenceContext
      ? JSON.stringify(subscriptions.map((feed) => [
        feed.id, feed.title, (feed.categories ?? []).map((category) => category?.label ?? ''), feed.url ?? '', feed.htmlUrl ?? '',
      ]))
      : '[]'),
    [subscriptions, usesIntelligenceContext],
  );
  const savedArticleSignals = useFeedStore((s) => s.savedArticleSignals);
  const latestContextInputs = useMemo<IntelligenceContextInputs>(
    () => ({ subscriptionsKey: rankingSubscriptionsKey, savedArticles: savedArticleSignals, openedArticles: openedArticleSignals }),
    [rankingSubscriptionsKey, savedArticleSignals, openedArticleSignals],
  );
  const contextInputs = useLatchedValue(
    latestContextInputs,
    [frozenRankingKey, fillGeneration, interestingAlgorithm, isInterestingView],
    contextSignalArrived,
  );
  const intelligenceContext = useMemo<IntelligenceContext>(() => {
    if (!usesIntelligenceContext) return NO_INTELLIGENCE_CONTEXT;
    const feeds = JSON.parse(contextInputs.subscriptionsKey) as Array<[string, string, string[], string, string]>;
    return {
      // The URLs tell Intelligence Next which feeds share a publisher (host).
      subscriptions: feeds.map(([id, feedTitle, labels, url, htmlUrl]) => ({
        id, title: feedTitle, categories: labels.map((label) => ({ id: label, label })),
        ...(url ? { url } : {}), ...(htmlUrl ? { htmlUrl } : {}),
      })),
      savedArticles: contextInputs.savedArticles ?? [],
      openedArticles: contextInputs.openedArticles ?? [],
    };
  }, [usesIntelligenceContext, contextInputs]);
  const rankingIdentity = useCallback(
    (article: Article) => `${article.id}\\u001f${article.url}\\u001f${article.title}`,
    [],
  );
  // The last published order, read once per mount. A remount (the reader pane
  // replacing the list in the 2-pane / grid layouts) starts from empty
  // ranking state and would first-paint an un-personalized base order that the
  // epoch's publish then re-sorts under the reader; replaying the persisted
  // order makes that first paint the order they were last looking at.
  // The last published order, read once per mount. A remount (the reader pane
  // replacing the list in the 2-pane / grid layouts) starts from empty
  // ranking state and would first-paint an un-personalized base order that the
  // epoch's publish then re-sorts under the reader; replaying a recent
  // persisted order makes that first paint the order they were last looking
  // at. The snapshot carries its publish time: past the replay TTL it no
  // longer describes the reader's pool (a new day brought new articles, the
  // old ones have been read), and ranking the live pool is the honest first
  // paint.
  const restoredRankedOrderRef = useRef<PersistedRankedOrder | null | undefined>(undefined);
  if (restoredRankedOrderRef.current === undefined) restoredRankedOrderRef.current = loadRankedOrderSnapshot();
  // La clé gelée (`frozenRankingKey`) est le signal d'invalidation, pas une
  // valeur lue : le rule ne peut pas la voir quand le pool passe par une
  // ref. Suppression voulue. Le classement ne se relance qu'aux frontières
  // d'époque et à la publication de l'époque (`fillGeneration`) — plus
  // jamais sous les yeux du lecteur.
  const rankedArticleKeys = useMemo(
    () => {
      if (!isInterestingView) return NO_RANKED_KEYS;
      // Freeze-frame until the epoch's first publish: replay the persisted
      // published order (remounts, boundary renders) instead of ranking the
      // pool from empty state. Only while algorithm and weights are unchanged
      // — those changes must re-rank immediately. Stale keys are harmless:
      // `rankedArticles` hydrates by identity and appends unknown articles.
      const restored = restoredRankedOrderRef.current;
      if (!fillPublishedRef.current && restored
        && restored.algorithm === interestingAlgorithm
        && restored.weightsKey === rankingWeightsKey) {
        return restored.keys;
      }
      return rankInterestingArticles(rankingPoolRef.current.pool, latchedFeedback, Date.now(), interestingAlgorithm, intelligenceContext, externalEvidence, interestingRankingWeights, semanticScores)
        .map(rankingIdentity);
    },
    // `rankingPoolRef` lit le pool du rendu courant sans en être une
    // dépendance : le classement ne se relance que si ses ENTRÉES changent
    // (votes, scores, preuves, publication) ou à une frontière d'époque —
    // pas quand le store remplace les objets (lu/non lu, étoile) — le
    // classement s'hydrate ensuite par clé depuis le store vivant.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [frozenRankingKey, fillGeneration, latchedFeedback, interestingAlgorithm, intelligenceContext, externalEvidence, interestingRankingWeights, rankingWeightsKey, semanticScores, rankingIdentity, isInterestingView],
  );
  // Persist the published order for the next mount's freeze-frame. The guard
  // keeps pre-publish renders (which replay the persisted order) from writing
  // it back; publishes and explicit re-ranks (weights, algorithm) land here
  // after their own publish. The snapshot carries its publish time — see the
  // replay TTL in rankedOrderSnapshot.
  useEffect(() => {
    if (!isInterestingView || !fillPublishedRef.current || rankedArticleKeys.length === 0) return;
    saveRankedOrderSnapshot({
      algorithm: interestingAlgorithm,
      weightsKey: rankingWeightsKey,
      keys: rankedArticleKeys.slice(0, RANKED_ORDER_MAX_KEYS),
    });
  }, [rankedArticleKeys, isInterestingView, interestingAlgorithm, rankingWeightsKey]);
  const rankedArticles = useMemo(() => {
    if (!isInterestingView) return articles;
    const currentByKey = new Map(interestingPool.pool.map((article) => [rankingIdentity(article), article]));
    const ranked = rankedArticleKeys.map((key) => currentByKey.get(key)).filter((article): article is Article => !!article);
    // Articles that arrived after this epoch's sort (or were loaded while it
    // was frozen) join at the BOTTOM in load order instead of vanishing from
    // the view; they take their ranked place at the next epoch boundary.
    const rankedKeySet = new Set(rankedArticleKeys);
    const latecomers = interestingPool.pool.filter((article) => !rankedKeySet.has(rankingIdentity(article)));
    // Le surplus plafonné reste visible : après le pool classé, dans
    // l'ordre de chargement (plus récents d'abord). Rien ne disparaît de la
    // vue — le plafond décide de ce qui est classé, pas de ce qui est montré.
    const combined = interestingPool.rest.length ? [...ranked, ...latecomers, ...interestingPool.rest] : [...ranked, ...latecomers];
    // Priority keywords reorder after every method, evidence included — and
    // after the expensive ranking: editing the keyword list reorders here
    // without re-consulting the ranker. They are the reader's own curation,
    // so they outrank everything — including the capped-out surplus and the
    // feed boosts below.
    let ordered = priorityKeywords.length ? applyPriorityKeywords(combined, priorityKeywords) : combined;
    // Feed boosts (sidebar right-click) form the second curation group:
    // boosted-feed articles move right below the keyword pins, everything
    // keeping its internal ranked order. A keyword-matched article from a
    // boosted feed stays in the keyword group. The pool's per-feed cap stays
    // in force, so this stays a pure reorder — toggling a boost never
    // re-consults the ranker.
    if (boostedFeeds.length) {
      const boostedSet = new Set(boostedFeeds);
      const keywordIds = priorityKeywords.length
        ? new Set(ordered.filter((article) => matchPriorityKeyword(article.title, priorityKeywords)).map((article) => article.id))
        : null;
      const groupable = keywordIds ? ordered.filter((article) => !keywordIds.has(article.id)) : ordered;
      const { boosted, rest } = partitionByBoostedFeeds(groupable, boostedSet);
      ordered = keywordIds
        ? [...ordered.filter((article) => keywordIds.has(article.id)), ...boosted, ...rest]
        : [...boosted, ...rest];
    }
    // Grid mode shows plain cards: no story chip exists there, so members
    // would be collapsed into an indistinguishable card — grouping applies
    // to the list modes only.
    return collapseIntoStories(ordered, !gridLayout && storyGroupsEnabled ? storyGroups : null);
  }, [articles, interestingPool, rankedArticleKeys, rankingIdentity, isInterestingView, priorityKeywords, boostedFeeds, storyGroups, storyGroupsEnabled, gridLayout]);
  // Keyword → article id, for the badge on pinned rows. Every matched article
  // sits in the pinned group by construction, so the map only needs the ranked order.
  const pinnedKeywordById = useMemo(() => {
    const map = new Map<string, string>();
    if (!isInterestingView || priorityKeywords.length === 0) return map;
    for (const article of rankedArticles) {
      const keyword = matchPriorityKeyword(article.title, priorityKeywords);
      if (keyword) map.set(article.id, keyword);
    }
    return map;
  }, [rankedArticles, priorityKeywords, isInterestingView]);
  // Plain lists (all/unread/starred/feed/category) get the same story
  // collapse as the Interesting ranking; the fetched cohort is the newest
  // ACQUISITION_CAP items, older pages stay ungrouped.
  const collapsedArticles = useMemo(
    () => (filter === 'interesting' ? articles : collapseIntoStories(articles, !gridLayout && storyGroupsEnabled ? storyGroups : null)),
    [articles, filter, storyGroups, storyGroupsEnabled, gridLayout],
  );
  const groups = groupByDate(filter === 'interesting' ? rankedArticles : collapsedArticles);

  // Une liste vide ne veut dire « il n'y a plus rien » que si le flux est
  // épuisé. Vidée alors que `continuation` promet une page suivante, elle
  // affichait « tout est lu » — en vert, en grand, comme une réussite —
  // au-dessus d'articles qui attendaient encore sur le serveur.
  //
  // ⚠️ La première correction rendait le squelette dans ce cas : un squelette
  // que RIEN ne pouvait terminer (voir `listBodyState`). L'état neutre
  // `empty-more` le remplace : il ne prétend rien et propose la page suivante.
  const bodyState = listBodyState({
    loading,
    articleCount: articles.length,
    hasContinuation,
    searching: !!searchQuery,
    scanning: searchScan.running,
  });
  // Le bouton « charger la suite » de l'état vide neutre reste inactif tant
  // qu'un clic ne peut pas agir sans risque — page déjà en vol, ou vue encore
  // en cours de revalidation depuis un hit du cache mémoire (voir
  // `canLoadMore` : cliquer dans cette fenêtre perdrait la course contre
  // `loadArticles` et jetterait le travail du clic).
  const loadMoreBusy = !canLoadMore({ hasContinuation, loadingMore, revalidating });

  return (
    <div
      className="article-list flex flex-col overflow-x-hidden"
      style={{
        background: 'var(--panel-bg)',
        // Document mode: the list is in flow — grow with content but keep
        // the shell painted down to the viewport bottom.
        ...(docScroll
          ? { minHeight: 'calc(100svh - var(--frirss-chrome-top-h, 0px))' }
          : { height: '100%' }),
      }}
    >
      {menuArticle && articleMenu && (
        <ArticleContextMenu
          article={menuArticle}
          isReadLater={!!menuArticle.labels?.includes(READ_LATER_LABEL)}
          canMarkRange={canMarkAllRead(filter)}
          x={articleMenu.x}
          y={articleMenu.y}
          sheet={isMobile}
          onClose={closeArticleMenu}
          onOpenSource={() => openArticleAtSource(menuArticle, selectArticleAtSource)}
          onToggleRead={() => { void toggleRead(menuArticle); }}
          onMarkRange={(direction) => {
            // Le menu se ferme derrière ce clic : l'article est capturé ici,
            // il ne sera plus atteignable par `menuArticle` ensuite.
            if (markAllReadAction(confirmMarkAllRead, false) === 'ask') {
              setAsk({ kind: direction, article: menuArticle });
              return;
            }
            void markReadRelative(menuArticle, direction);
          }}
          onToggleStar={() => { void toggleStar(menuArticle); }}
          onToggleReadLater={() => { void toggleReadLater(menuArticle); }}
          onCopyLink={() => { void copyArticleLink(menuArticle.canonicalUrl || menuArticle.url); }}
        />
      )}
      {/* Header */}
      <div
        className={`article-list-header flex-shrink-0${docScroll ? ' sticky z-30' : ''}`}
        style={{
          background: 'var(--panel-header-bg)',
          borderBottom: '1px solid var(--panel-border)',
          // Document mode: sticks just below the pinned app chrome.
          ...(docScroll ? { top: 'var(--frirss-chrome-top-h, 0px)' } : {}),
        }}
      >
        {isMobile ? (
          /* ── Mobile: single row — title + icons spread across free space ── */
          <div className="relative px-2 py-1.5 flex items-center gap-1">
            {!sidebarVisible && (
              <button
                onClick={toggleSidebar}
                className="p-1.5 -ml-1 rounded transition-colors hover:bg-black/5 flex-shrink-0"
                style={{ color: 'var(--list-summary)' }}
                title={t('sidebar.showSidebar')}
                aria-label={t('sidebar.showSidebar')}
              >
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 6.75h16.5M3.75 12h16.5M3.75 17.25h16.5" />
                </svg>
              </button>
            )}
            <h2 className="text-[15px] font-bold truncate min-w-0" style={{ color: 'var(--list-title)' }}>
              {searchQuery ? `${t('articleList.search')} : ${searchQuery}` : title}
            </h2>
            <HeaderUnread count={headerUnread} />
            <div className="flex-1 flex items-center">
              <ToolbarBtn flex1 iconOnly icon={<SearchIcon />} label={t('articleList.search')} onClick={() => setSearchOpen(true)} />
              <ToolbarBtn flex1 iconOnly icon={<MarkUnreadIcon />} label={t('articleList.unread')} active={filter === 'unread'}
                onClick={() => useFeedStore.getState().setUnreadFilter(filter !== 'unread')} />
              <ToolbarBtn flex1 iconOnly icon={<StarIcon filled={filter === 'starred'} />} label={t('articleList.starred')} active={filter === 'starred'}
                onClick={() => useFeedStore.getState().setFilter(filter === 'starred' ? 'all' : 'starred')} />
              {canMarkAllReadIn(filter) && (
                <ToolbarBtn flex1 iconOnly icon={<MarkAllReadIcon />} label={t('articleList.markAllRead')} onClick={handleMarkAllRead} />
              )}
              <ToolbarBtn flex1 iconOnly icon={<OptionsIcon />} label={t('articleList.viewOptions')} active={optionsOpen}
                onClick={() => setOptionsOpen((o) => !o)} />
            </div>

            {/* Feuille du bas plutôt que menu ancré : ancré, il s'ouvrait en
                haut de l'écran, hors de portée du pouce. */}
            <BottomSheet
              open={optionsOpen}
              onClose={() => setOptionsOpen(false)}
              title={t('articleList.viewOptions')}
            >
              <div className="sticky top-0 z-10 px-4 py-2 flex items-center justify-between" style={{ background: 'var(--panel-bg)', borderBottom: '1px solid var(--panel-border)' }}>
                <span className="text-sm font-semibold" style={{ color: 'var(--list-title)' }}>{t('articleList.viewOptions')}</span>
                <button onClick={() => setOptionsOpen(false)} className="px-3 py-1.5 rounded-lg text-sm font-medium" style={{ color: 'var(--accent)', background: 'var(--accent-glow)' }}>Back to feed</button>
              </div>
              {/* Same choice as the desktop toolbar; not per mobile/desktop profile, hence above that toggle. */}
              {filter === 'interesting' && (
                <>
                  <InterestingAlgorithmSelect variant="sheet" value={interestingAlgorithm} onChange={setInterestingAlgorithm} />
                  <SheetDivider />
                </>
              )}
              <div className="px-4 py-3">
                <div className="text-[11px] font-semibold mb-2" style={{ color: 'var(--list-summary)' }}>{t('articleList.settingsFor')}</div>
                <div className="flex gap-2">
                  {(['mobile', 'desktop'] as const).map((profile) => (
                    <button key={profile} onClick={() => setSettingsProfile(profile)}
                      className="flex-1 rounded-lg px-3 py-2 text-sm"
                      style={{ border: '1px solid var(--panel-border)', background: settingsProfile === profile ? 'var(--accent-glow)' : 'transparent', color: settingsProfile === profile ? 'var(--accent)' : 'var(--list-title)' }}>
                      {t(profile === 'mobile' ? 'articleList.mobileSettings' : 'articleList.desktopSettings')}
                    </button>
                  ))}
                </div>
              </div>
              <SheetRow icon={<SourceGlyph />} label={t('articleList.feedSource')} active={!!editableDisplaySettings.feedName}
                onClick={() => setDeviceDisplaySetting(settingsProfile, 'feedName', !editableDisplaySettings.feedName)} />
              <SheetRow icon={<FaviconGlyph />} label={t('articleList.listFavicons')} active={!!editableDisplaySettings.feedIcons}
                onClick={() => setDeviceDisplaySetting(settingsProfile, 'feedIcons', !editableDisplaySettings.feedIcons)} />
              <SheetRow icon={<span aria-hidden="true">↑↓</span>} label="Upvote / Downvote" active={editableDisplaySettings.showArticleVoting}
                onClick={() => setDeviceDisplaySetting(settingsProfile, 'showArticleVoting', !editableDisplaySettings.showArticleVoting)} />
              <SheetRow icon={<span aria-hidden="true">↵</span>} label={t('articleList.wrapTitles')} active={editableDisplaySettings.wrapTitles}
                onClick={() => setDeviceDisplaySetting(settingsProfile, 'wrapTitles', !editableDisplaySettings.wrapTitles)} />
              <SheetRow icon={<DateGlyph />} label={t('articleList.dateSeparators')} active={!!editableDisplaySettings.dateSeparators}
                onClick={() => setDeviceDisplaySetting(settingsProfile, 'dateSeparators', !editableDisplaySettings.dateSeparators)} />
              <SheetRow icon={<TopbarGlyph on={topbarVisible} />} label={t('articleList.serverBar')} active={!!editableDisplaySettings.serverBar}
                onClick={() => setDeviceDisplaySetting(settingsProfile, 'serverBar', !editableDisplaySettings.serverBar)} />
              <div className="px-4 pt-4 pb-2">
                <div className="text-[15px] font-medium" style={{ color: 'var(--list-title)' }}>{t('preferences.layout.title')}</div>
                <p className="text-[11px] mt-1" style={{ color: 'var(--list-summary)' }}>{t('preferences.layout.hint')}</p>
              </div>
              <SheetRow icon={<span aria-hidden="true">★</span>} label={t('preferences.layout.star')} active={editableDisplaySettings.rowActions.star}
                onClick={() => setDeviceRowAction(settingsProfile, 'star', !editableDisplaySettings.rowActions.star)} />
              <SheetRow icon={<span aria-hidden="true">◷</span>} label={t('preferences.layout.readLater')} active={editableDisplaySettings.rowActions.readLater}
                onClick={() => setDeviceRowAction(settingsProfile, 'readLater', !editableDisplaySettings.rowActions.readLater)} />
              <SheetRow icon={<span aria-hidden="true">↗</span>} label={t('preferences.layout.openSource')} active={editableDisplaySettings.rowActions.openSource}
                onClick={() => setDeviceRowAction(settingsProfile, 'openSource', !editableDisplaySettings.rowActions.openSource)} />
              <SheetRow icon={<span aria-hidden="true">✓</span>} label={t('preferences.layout.markRead')} active={editableDisplaySettings.rowActions.markRead}
                onClick={() => setDeviceRowAction(settingsProfile, 'markRead', !editableDisplaySettings.rowActions.markRead)} />

              {!gridLayout && (
                <>
                  <SheetDivider />
                  <div className="px-4 py-3 flex items-center justify-between gap-2">
                    <span className="text-[15px] font-medium" style={{ color: 'var(--list-title)' }}>{t('articleList.displayMode')}</span>
                    <ViewModeSwitcher />
                  </div>
                </>
              )}
              <SheetDivider />
              <div className="px-4 py-3">
                <div className="text-[15px] font-medium mb-3" style={{ color: 'var(--list-title)' }}>{t('articleList.displayMode')}</div>
                <div className="flex gap-2">
                  {(['grid', '2', '3'] as const).map((mode) => (
                    <button key={mode} onClick={() => setDeviceDisplaySetting(settingsProfile, 'layout', mode)}
                      className="flex-1 rounded-lg px-3 py-2 text-sm"
                      style={{ border: '1px solid var(--panel-border)', background: editableDisplaySettings.layout === mode ? 'var(--accent-glow)' : 'transparent', color: editableDisplaySettings.layout === mode ? 'var(--accent)' : 'var(--list-title)' }}>
                      {t(mode === 'grid' ? 'articleList.gridLayout' : mode === '2' ? 'articleList.twoPanelLayout' : 'articleList.threePanelLayout')}
                    </button>
                  ))}
                </div>
              </div>
            </BottomSheet>
          </div>
        ) : is2Panel ? (
          /* ── 2-panel: single unified toolbar ── */
          <div className="px-3 py-2 flex items-center gap-2 min-h-[48px]">
            {!sidebarVisible && (
              <button
                onClick={toggleSidebar}
                className="p-1.5 rounded transition-colors hover:bg-black/5 flex-shrink-0"
                style={{ color: 'var(--list-summary)' }}
                title={t('sidebar.showSidebar')}
                aria-label={t('sidebar.showSidebar')}
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 6.75h16.5M3.75 12h16.5M3.75 17.25h16.5" />
                </svg>
              </button>
            )}

            <h2 className="text-[16px] font-bold truncate min-w-0" style={{ color: 'var(--list-title)' }}>
              {searchQuery ? `${t('articleList.search')} : ${searchQuery}` : title}
            </h2>
            <HeaderUnread count={headerUnread} />

            <div className="w-px h-4 mx-1 flex-shrink-0" style={{ background: 'var(--panel-border)' }} />

            {/* Inline toolbar actions */}
            <div className="flex items-center gap-0.5 flex-shrink-0">
              <ToolbarBtn icon={<SearchIcon />} label={t('articleList.search')} shortcut="F" onClick={() => setSearchOpen(true)} />
              <ToolbarBtn icon={<MarkUnreadIcon />} label={t('articleList.unread')} active={filter === 'unread'}
                onClick={() => useFeedStore.getState().setUnreadFilter(filter !== 'unread')} />
              <ToolbarBtn icon={<StarIcon filled={filter === 'starred'} />} label={t('articleList.starred')} active={filter === 'starred'}
                onClick={() => useFeedStore.getState().setFilter(filter === 'starred' ? 'all' : 'starred')} />
              {canMarkAllReadIn(filter) && (
                <>
                  <ToolbarSep />
                  <ToolbarBtn icon={<MarkAllReadIcon />} label={t('articleList.markAllRead')} onClick={handleMarkAllRead} />
                </>
              )}
              {filter === 'interesting' && (
                <>
                  <ToolbarSep />
                  <InterestingAlgorithmSelect value={interestingAlgorithm} onChange={setInterestingAlgorithm} />
                </>
              )}
            </div>

            <div className="flex-1" />

            <div className="flex items-center gap-1.5 flex-shrink-0">
              {/* Les quatre bascules d'affichage forment un groupe, comme la
                  densité et la disposition en ont déjà un. */}
              <div className="option-track">
                <SourceToggle
                  active={showSource}
                  onClick={() => setDeviceDisplaySetting(isMobile ? 'mobile' : 'desktop', 'feedName', !activeDisplaySettings.feedName)}
                  tooltip={isInFeed ? t('articleList.sourceToggleFeed') : t('articleList.sourceToggleAll')}
                />
                <FaviconToggle active={showListFavicons} onClick={toggleShowListFavicons} />
                <DateSepToggle active={dateSepActive} onClick={toggleDateSep} />
                <TopbarToggle />
              </div>
              {!gridLayout && <ViewModeSwitcher />}
              {isDesktop && <LayoutToggle
                  layout={layout}
                  overridden={feedLayoutOverride}
                  onChange={changeLayout}
                />}
            </div>
          </div>
        ) : (
          /* ── 3-panel: compact two-row layout (title row + actions row) ── */
          <>
            <div className="px-3 py-2 flex items-center gap-2">
              {!sidebarVisible && (
                <button
                  onClick={toggleSidebar}
                  className="p-1.5 rounded transition-colors hover:bg-black/5 flex-shrink-0"
                  style={{ color: 'var(--list-summary)' }}
                  title={t('sidebar.showSidebar')}
                  aria-label={t('sidebar.showSidebar')}
                >
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 6.75h16.5M3.75 12h16.5M3.75 17.25h16.5" />
                  </svg>
                </button>
              )}

              <div className="min-w-0 flex-1 flex items-center gap-2">
                <h2 className="text-[16px] font-bold truncate" style={{ color: 'var(--list-title)' }}>
                  {searchQuery ? `${t('articleList.search')} : ${searchQuery}` : title}
                </h2>
                <HeaderUnread count={headerUnread} />
              </div>

              <div className="flex items-center gap-1.5 flex-shrink-0">
                <div className="option-track">
                  <SourceToggle
                    active={showSource}
                    onClick={() => setDeviceDisplaySetting(isMobile ? 'mobile' : 'desktop', 'feedName', !activeDisplaySettings.feedName)}
                    tooltip={isInFeed ? t('articleList.sourceToggleFeed') : t('articleList.sourceToggleAll')}
                  />
                  <FaviconToggle active={showListFavicons} onClick={toggleShowListFavicons} />
                  <DateSepToggle active={dateSepActive} onClick={toggleDateSep} />
                  <TopbarToggle />
                </div>
                <ViewModeSwitcher />
                <LayoutToggle
                  layout={layout}
                  overridden={feedLayoutOverride}
                  onChange={changeLayout}
                />
              </div>
            </div>

            <div className="px-2 py-1 flex items-center gap-0.5" style={{ borderTop: '1px solid var(--panel-border)' }}>
              <ToolbarBtn icon={<SearchIcon />} label={t('articleList.search')} shortcut="F" onClick={() => setSearchOpen(true)} />
              <ToolbarSep />
              <ToolbarBtn icon={<MarkUnreadIcon />} label={t('articleList.unread')} active={filter === 'unread'}
                onClick={() => useFeedStore.getState().setUnreadFilter(filter !== 'unread')} />
              <ToolbarBtn icon={<StarIcon filled={filter === 'starred'} />} label={t('articleList.starred')} active={filter === 'starred'}
                onClick={() => useFeedStore.getState().setFilter(filter === 'starred' ? 'all' : 'starred')} />
              {canMarkAllReadIn(filter) && (
                <>
                  <ToolbarSep />
                  <ToolbarBtn icon={<MarkAllReadIcon />} label={t('articleList.markAllRead')} onClick={handleMarkAllRead} />
                </>
              )}
              {filter === 'interesting' && (
                <>
                  <ToolbarSep />
                  <InterestingAlgorithmSelect value={interestingAlgorithm} onChange={setInterestingAlgorithm} />
                </>
              )}
            </div>
          </>
        )}

        {/* Search bar (expandable) */}
        {searchOpen && (
          <SearchBar
            ref={searchInputRef}
            value={searchValue}
            scope={searchScope}
            mobile={isMobile}
            onChange={setSearchValue}
            onSubmit={() => runSearch(searchValue)}
            onClose={handleClearSearch}
            suggestions={autocompleteSuggestions}
            onSelectSuggestion={(article) => {
              setSearchValue(article.title);
              setSearchOpen(false);
              clearSearch();
              openArticle(article);
            }}
          />
        )}

        {/* Recherches récentes — seulement quand le champ est vide, sinon elles
            recouvriraient ce que l'utilisateur est en train de taper. */}
        {searchOpen && !searchValue.trim() && history.length > 0 && (
          <div
            className="px-3 pb-2 pt-2 flex flex-wrap items-center gap-1.5"
            style={{ borderTop: '1px solid var(--panel-border)' }}
          >
            <span
              className="text-[10px] font-semibold uppercase tracking-wider mr-0.5"
              style={{ color: 'var(--list-time)' }}
            >
              {t('articleList.recentSearches')}
            </span>
            {history.map((q) => (
              <span
                key={q}
                className="inline-flex items-center rounded-full text-[11px]"
                style={{ background: 'var(--list-active)', color: 'var(--list-title)' }}
              >
                <button
                  type="button"
                  onClick={() => { setSearchValue(q); runSearch(q); }}
                  className="pl-2.5 pr-1 py-1 rounded-l-full"
                >
                  {q}
                </button>
                <button
                  type="button"
                  onClick={() => { forgetSearch(activeServerId, q); setHistory(loadSearchHistory(activeServerId)); }}
                  className="pr-2 pl-0.5 py-1 rounded-r-full opacity-50 hover:opacity-100 transition-opacity"
                  aria-label={`${t('articleList.forgetSearch')} : ${q}`}
                  title={t('articleList.forgetSearch')}
                >
                  <svg className="w-2.5 h-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </span>
            ))}
          </div>
        )}

        {/* Search indicator */}
        {searchQuery && !searchOpen && (
          <div
            className="px-3 py-1 flex items-center gap-2"
            style={{ borderTop: '1px solid var(--panel-border)', background: 'var(--accent-glow)' }}
          >
            <svg className="w-3 h-3 flex-shrink-0" style={{ color: 'var(--accent)' }} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z" />
            </svg>
            <span className="text-[11px] flex-1 truncate" style={{ color: 'var(--accent)' }}>
              {searchQuery}
            </span>
            <button
              onClick={handleClearSearch}
              className="p-0.5 rounded transition-colors hover:bg-black/5"
              style={{ color: 'var(--accent)' }}
            >
              <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        )}
      </div>

      {/* La question, quand le réglage la demande. Le titre porte le COMPTE et
          le périmètre : c'est ce qui distingue une action d'un filtre au
          moment précis où la confusion se produit (issue #17). */}
      <ConfirmDialog
        open={!!ask}
        title={
          ask?.kind === 'above' ? t('dialog.markAboveTitle')
            : ask?.kind === 'below' ? t('dialog.markBelowTitle')
              : headerUnread ? t('dialog.markAllTitle', { count: headerUnread })
                : t('dialog.markAllTitleAll')
        }
        message={title}
        // L'avertissement ne vaut que pour le vidage complet : une plage est
        // annulable par `markReadRelative`, qui connaît ses identifiants.
        warning={ask?.kind === 'all' && (headerUnread ?? 0) >= UNDO_CAP
          ? t('dialog.markAllNoUndo', { count: UNDO_CAP })
          : undefined}
        confirmLabel={t('dialog.markAllConfirm')}
        // La boîte reste tant que l'action tourne — elle montre alors qu'elle
        // travaille — et se ferme quand c'est fait.
        onConfirm={async () => {
          if (ask?.kind === 'above' || ask?.kind === 'below') {
            await markReadRelative(ask.article, ask.kind);
          } else {
            await markAllAsRead();
          }
          setAsk(null);
        }}
        onCancel={() => setAsk(null)}
      />

      <SearchScanBar
        scan={searchScan}
        results={searchResults.length}
        includesRead={filter === 'unread'}
        onStop={stopSearch}
        onRetry={retrySearch}
      />

      {/* List */}
      <div
        ref={listRef}
        tabIndex={-1}
        className={
          docScroll
            // Document mode: this div is no longer a scroller — the document
            // grows with it. Keep `relative` for the pull-to-refresh spinner.
            ? 'relative outline-none'
            : 'flex-1 overflow-y-auto overflow-x-hidden nice-scroll relative outline-none'
        }
        style={docScroll ? { touchAction: 'pan-y' } : undefined}
      >
        <NewArticlesBanner
          enabled={showNewArticlesPill}
          // Une recherche est en cours : le bandeau de la vue qu'elle
          // recouvre ne doit pas rester visible au-dessus des résultats (Fix
          // 1, revue finale) — `search()` a déjà remis `newInView` à zéro,
          // mais rien ne la remet tant qu'on reste DANS la recherche.
          count={searchQuery ? 0 : newInView}
          onClick={() => {
            void loadNewArticles();
            // Le bouton disparaît avec le clic : sans ce focus, le clavier
            // retombe sur `<body>` (M1, revue finale). `preventScroll` — le
            // `scrollTo` juste après fait déjà remonter la liste.
            listRef.current?.focus({ preventScroll: true });
            scrollToScroller(listRef.current, docScroll, 0, prefersReducedMotion() ? 'auto' : 'smooth');
          }}
          onDismiss={dismissNewArticles}
        />
        {/* Pull-to-refresh spinner */}
        {(pull > 0 || refreshing) && (
          <div className="absolute left-0 right-0 top-0 z-20 flex justify-center pointer-events-none">
            <div
              className="mt-1.5 w-7 h-7 rounded-full flex items-center justify-center"
              style={{
                transform: `translateY(${Math.max(0, pull - 30)}px)`,
                opacity: refreshing ? 1 : Math.min(1, pull / PULL_TRIGGER),
                transition: (pull > 0 && !refreshing) ? 'none' : 'all 0.25s ease',
              }}
            >
              <svg
                className={`w-5 h-5 ${refreshing ? 'animate-spin' : ''}`}
                style={{ color: 'var(--accent)', transform: refreshing ? undefined : `rotate(${pull * 4}deg)` }}
                fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
            </div>
          </div>
        )}
        <div style={{ transform: pull ? `translateY(${pull}px)` : undefined, transition: (pull > 0 && !refreshing) ? 'none' : 'transform 0.25s ease' }}>
        {bodyState === 'skeleton' ? (
          <div className="py-2">
            {[...Array(8)].map((_, i) => (
              <div key={i} className="flex gap-3 px-4 py-3" style={{ borderBottom: '1px solid var(--panel-border)' }}>
                <div className="skeleton w-20 h-16 rounded flex-shrink-0" />
                <div className="flex-1 space-y-2 py-1">
                  <div className="skeleton h-3 w-24" />
                  <div className="skeleton h-4 w-full" />
                  <div className="skeleton h-3 w-3/4" />
                </div>
              </div>
            ))}
          </div>
        ) : bodyState === 'empty' || bodyState === 'empty-more' ? (
          <EmptyState
            filter={filter}
            searchQuery={searchQuery}
            awaitingPage={bodyState === 'empty-more'}
            loadMoreBusy={loadMoreBusy}
            onLoadMore={loadMore}
          />
        ) : gridLayout && !dateSepActive ? (
          /* Grid, default: one continuous gallery, no date bands. */
          <div className="article-grid">
            {(filter === 'interesting' ? rankedArticles : articles).map(renderCard)}
          </div>
        ) : (
          /* La clé vient du groupe, jamais de sa position : `${label}-${index}`
             changeait la clé de toutes les bandes suivantes dès qu'une bande se
             vidait, et React remontait leurs sous-arbres entiers — les lignes
             remontées rejouant leur animation d'entrée (voir `DateGroup.key`). */
          groups.map((group) => (
            <div key={group.key}>
              {dateSepActive && (
                /* Ces bandeaux sont les seuls repères de progression d'un
                   scroll infini. Ils étaient à 10 px dans le gris le plus
                   clair de la palette : plus décoratifs qu'utiles. Le compte
                   du jour en fait un vrai repère. */
                <div
                  className="px-4 py-1.5 text-[11px] font-semibold uppercase tracking-widest sticky top-0 z-10 flex items-center gap-2"
                  style={{
                    color: 'var(--list-summary)',
                    background: 'var(--panel-header-bg)',
                    borderBottom: '1px solid var(--panel-border)',
                  }}
                >
                  <span className="truncate">{group.label}</span>
                  <span
                    className="tabular-nums font-normal"
                    style={{ color: 'var(--list-time)' }}
                  >
                    {group.articles.length}
                  </span>
                </div>
              )}
              {gridLayout ? (
                <div className="article-grid">
                  {group.articles.map(renderCard)}
                </div>
              ) : (
                group.articles.map((article) => {
                  const row = (
                    <ArticleRow
                      article={article}
                      viewMode={viewMode}
                      showSource={showSource}
                      rowActions={rowActions}
                      showVoting={!!activeDisplaySettings.showArticleVoting}
                      wrapTitles={activeDisplaySettings.wrapTitles}
                      favicon={showListFavicons ? iconByFeedId.get(article.sourceId) ?? null : undefined}
                      staggerIndex={staggerById.get(article.id)}
                      active={selectedArticle?.id === article.id}
                      searchTerms={searchTerms}
                      pinnedKeyword={isInterestingView ? pinnedKeywordById.get(article.id) : undefined}
                      onSelect={() => openArticle(article)}
                      onToggleStar={(e) => {
                        e.stopPropagation();
                        toggleStar(article);
                      }}
                      onToggleRead={(e) => {
                        e.stopPropagation();
                        toggleRead(article);
                      }}
                      onToggleReadLater={(e) => {
                        e.stopPropagation();
                        toggleReadLater(article);
                      }}
                      onOpenSource={(e) => {
                        e.stopPropagation();
                        // Sélection explicite, pas un clic qu'on laisse
                        // remonter jusqu'à la ligne : voir `renderCard`.
                        openArticleAtSource(article, selectArticleAtSource);
                      }}
                      onOpenMenu={(point) => setArticleMenu({ articleId: article.id, view: currentView, ...point })}
                      storyExpanded={expandedStories.has(article.story?.clusterId ?? '')}
                      onToggleStory={(clusterId) => setExpandedStories((current) => {
                        const next = new Set(current);
                        if (next.has(clusterId)) next.delete(clusterId); else next.add(clusterId);
                        return next;
                      })}
                      onOpenMember={(member) => openArticle(member)}
                    />
                  );
                  // The fold-out is a SIBLING of the swipe wrapper: a
                  // horizontal drag on a member row must not slide the
                  // canonical row's gestures.
                  const storyMembers = article.story && expandedStories.has(article.story.clusterId)
                    ? (
                      <StoryMemberList
                        story={article.story}
                        canonicalId={article.id}
                        onOpenMember={openArticle}
                      />
                    )
                    : null;

                  if (!isDesktop) {
                    const isReadLater = article.labels?.includes(READ_LATER_LABEL);
                    return (
                      <Fragment key={article.id}>
                        <SwipeableArticleRow
                          onSwipeLeft={() => toggleRead(article)}
                          onSwipeRight={() => toggleReadLater(article)}
                          swipeLeftLabel={article.read ? t('swipe.unread') : t('swipe.read')}
                          swipeLeftColor={article.read ? '#3b82f6' : '#10b981'}
                          swipeRightLabel={isReadLater ? t('swipe.removeReadLater') : t('swipe.readLater')}
                          swipeRightColor="var(--readlater-color)"
                        >
                          {row}
                        </SwipeableArticleRow>
                        {storyMembers}
                      </Fragment>
                    );
                  }

                  return <Fragment key={article.id}><div>{row}</div>{storyMembers}</Fragment>;
                })
              )}
            </div>
          ))
        )}
        {loadingMore && (
          <div className="p-3 text-center text-xs" style={{ color: 'var(--list-summary)' }}>
            {t('articleList.loading')}
          </div>
        )}
        </div>
      </div>
    </div>
  );
}

/* ── Toolbar components ─────────────────────────────────────────── */

/**
 * Compte de non-lus de la vue, à côté du titre. `null` = vue sans compte qui
 * ait un sens ; `0` = vue à jour, on n'affiche rien plutôt qu'un zéro.
 */
function HeaderUnread({ count }: { count: number | null }) {
  const { t } = useTranslation();
  if (!count) return null;
  return (
    <span
      className="unread-badge flex-shrink-0 px-1.5 py-0.5 rounded-full text-[10px] font-bold tabular-nums"
      style={{ color: 'var(--accent)', background: 'var(--badge-bg)' }}
      title={t('articleList.unread')}
    >
      {count}
    </span>
  );
}

function ToolbarSep() {
  return <div className="w-px h-4 mx-0.5" style={{ background: 'var(--panel-border)' }} />;
}

interface ToolbarBtnProps {
  icon: ReactNode;
  label: string;
  shortcut?: string;
  onClick?: () => void;
  active?: boolean;
  iconOnly?: boolean;
  flex1?: boolean;
}

function ToolbarBtn({ icon, label, shortcut, onClick, active, iconOnly, flex1 }: ToolbarBtnProps) {
  return (
    <button
      onClick={onClick}
      className={`flex items-center justify-center gap-1 ${flex1 ? 'flex-1 py-2 [&_svg]:w-[19px] [&_svg]:h-[19px]' : iconOnly ? 'p-1.5' : 'px-2 py-1'} rounded-md text-[11px] transition-colors whitespace-nowrap ${
        active
          ? ''
          : 'hover:bg-black/5'
      }`}
      style={{
        color: active ? 'var(--on-accent)' : 'var(--list-summary)',
        background: active ? 'var(--accent)' : undefined,
      }}
      title={shortcut ? `${label} (${shortcut})` : label}
      // The label is hidden by `iconOnly`, and by CSS on mobile — without this
      // the button has no accessible name at all in those cases.
      aria-label={label}
    >
      {icon}
      {!iconOnly && <span>{label}</span>}
    </button>
  );
}

function SearchIcon() {
  return (
    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z" />
    </svg>
  );
}

function MarkUnreadIcon() {
  return (
    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M21.75 6.75v10.5a2.25 2.25 0 01-2.25 2.25h-15a2.25 2.25 0 01-2.25-2.25V6.75m19.5 0A2.25 2.25 0 0019.5 4.5h-15a2.25 2.25 0 00-2.25 2.25m19.5 0v.243a2.25 2.25 0 01-1.07 1.916l-7.5 4.615a2.25 2.25 0 01-2.36 0L3.32 8.91a2.25 2.25 0 01-1.07-1.916V6.75" />
    </svg>
  );
}

function MarkAllReadIcon() {
  return (
    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
    </svg>
  );
}

function StarIcon({ filled }: { filled?: boolean }) {
  return (
    <svg
      className="w-3.5 h-3.5"
      fill={filled ? 'currentColor' : 'none'}
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z"
      />
    </svg>
  );
}

/* ── Mobile view-options sheet (icons + rows) ───────────────────── */

function OptionsIcon() {
  // Sliders / adjustments — clearer "display options" affordance.
  return (
    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 7h11M18 7h3M3 17h3M10 17h11" />
      <circle cx="16" cy="7" r="2.2" />
      <circle cx="8" cy="17" r="2.2" />
    </svg>
  );
}

function SourceGlyph() {
  return (
    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M9.568 3H5.25A2.25 2.25 0 003 5.25v4.318c0 .597.237 1.17.659 1.591l9.581 9.581c.699.699 1.78.872 2.607.33a18.095 18.095 0 005.223-5.223c.542-.827.369-1.908-.33-2.607L11.16 3.66A2.25 2.25 0 009.568 3z" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M6 6h.008v.008H6V6z" />
    </svg>
  );
}

function FaviconGlyph() {
  return (
    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6}>
      <rect x="3.5" y="3.5" width="17" height="17" rx="4.5" />
      <circle cx="12" cy="12" r="3.2" />
    </svg>
  );
}

function DateGlyph() {
  return (
    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 012.25-2.25h13.5A2.25 2.25 0 0121 7.5v11.25m-18 0A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75m-18 0v-7.5A2.25 2.25 0 015.25 9h13.5A2.25 2.25 0 0121 11.25v7.5" />
    </svg>
  );
}

function TopbarGlyph({ on }: { on?: boolean }) {
  return (
    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinejoin="round">
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      {on && <path d="M5 4h14a2 2 0 0 1 2 2v2.5H3V6a2 2 0 0 1 2-2z" fill="currentColor" stroke="none" />}
      <path d="M3 8.5h18" />
    </svg>
  );
}

function SheetDivider() {
  return <div className="my-1 h-px mx-2" style={{ background: 'var(--panel-border)' }} />;
}

interface SheetRowProps {
  icon: ReactNode;
  label: string;
  active?: boolean;
  onClick?: () => void;
}

function SheetRow({ icon, label, active, onClick }: SheetRowProps) {
  return (
    <button
      onClick={onClick}
      className="sheet-row w-full flex items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-black/5"
      style={{ color: active ? 'var(--accent)' : 'var(--list-title)' }}
    >
      <span className="flex-shrink-0">{icon}</span>
      <span className="flex-1 font-medium">{label}</span>
      {active && (
        <svg className="w-4 h-4 flex-shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
        </svg>
      )}
    </button>
  );
}

/* ── Empty state ────────────────────────────────────────────────── */

interface EmptyStateProps {
  filter: Filter;
  searchQuery: string;
  /** Liste vide alors qu'une page reste promise — voir `listBodyState`. */
  awaitingPage: boolean;
  /** Le bouton « charger la suite » doit-il s'afficher occupé/inactif ?
   *  Vrai pendant le chargement ET pendant la revalidation d'arrière-plan
   *  d'une vue déjà peinte par le cache — voir `canLoadMore`. */
  loadMoreBusy: boolean;
  onLoadMore: () => void;
}

function EmptyState({ filter, searchQuery, awaitingPage, loadMoreBusy, onLoadMore }: EmptyStateProps) {
  const { t } = useTranslation();
  const pendingFeedId = useFeedStore((s) => s.pendingFirstArticlesFeedId);
  const selectedFeedId = useFeedStore((s) => s.selectedFeed?.id);
  let icon: ReactNode;
  let title: string;
  let subtitle: string;

  if (awaitingPage) {
    // État neutre : la liste n'a plus de ligne à montrer mais le flux n'est
    // pas épuisé. Il n'affirme donc RIEN — ni « tout est lu », ni « aucun
    // favori » — et donne la seule action qui avance : charger la suite.
    // C'est ce qui remplace le squelette sans fin de la première correction.
    icon = (
      <svg className="w-8 h-8" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 5.25l-7.5 7.5-7.5-7.5m15 6l-7.5 7.5-7.5-7.5" />
      </svg>
    );
    title = t('emptyState.morePages');
    subtitle = t('emptyState.morePagesHint');
  } else if (searchQuery) {
    icon = (
      <svg className="w-8 h-8" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z" />
      </svg>
    );
    title = t('emptyState.noResults');
    subtitle = t('emptyState.noResultsHint');
  } else if (filter === 'unread') {
    icon = (
      <svg className="w-8 h-8" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
      </svg>
    );
    title = t('emptyState.allRead');
    subtitle = t('emptyState.allReadHint');
  } else if (filter === 'starred') {
    icon = (
      <svg className="w-8 h-8" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M11.48 3.499a.562.562 0 011.04 0l2.125 5.111a.563.563 0 00.475.345l5.518.442c.499.04.701.663.321.988l-4.204 3.602a.563.563 0 00-.182.557l1.285 5.385a.562.562 0 01-.84.61l-4.725-2.885a.563.563 0 00-.586 0L6.982 20.54a.562.562 0 01-.84-.61l1.285-5.386a.562.562 0 00-.182-.557l-4.204-3.602a.563.563 0 01.321-.988l5.518-.442a.563.563 0 00.475-.345L11.48 3.5z" />
      </svg>
    );
    title = t('emptyState.noStarred');
    subtitle = t('emptyState.noStarredHint');
  } else if (filter === 'readlater') {
    icon = (
      <svg className="w-8 h-8" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z" />
      </svg>
    );
    title = t('emptyState.noReadLater');
    subtitle = t('emptyState.noReadLaterHint');
  } else {
    icon = (
      <svg className="w-8 h-8" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 7.5h1.5m-1.5 3h1.5m-7.5 3h7.5m-7.5 3h7.5m3-9h3.375c.621 0 1.125.504 1.125 1.125V18a2.25 2.25 0 01-2.25 2.25M16.5 7.5V18a2.25 2.25 0 002.25 2.25M16.5 7.5V4.875c0-.621-.504-1.125-1.125-1.125H4.125C3.504 3.75 3 4.254 3 4.875V18a2.25 2.25 0 002.25 2.25h13.5M6 7.5h3v3H6v-3z" />
      </svg>
    );
    const awaitingFirstArticles = pendingFeedId != null && pendingFeedId === selectedFeedId;
    if (awaitingFirstArticles) {
      // Brand-new subscription: FreshRSS has not brought back the first
      // scan yet. Say "waiting", not "failure".
      title = t('preview.waitingForFirst');
      subtitle = t('preview.waitingForFirstHint');
    } else {
      title = t('emptyState.noArticles');
      subtitle = t('emptyState.noArticlesHint');
    }
  }

  const isSuccess = filter === 'unread' && !searchQuery && !awaitingPage;

  // Six états vides partagent un gabarit alors qu'ils ne disent pas la même
  // chose. « Tout est lu » est une réussite — le moment où l'application a fini
  // son travail — et « aucun résultat » est une impasse, qui doit proposer la
  // sortie. Un écran vide est une invitation à agir, pas un constat : celui-là
  // ne doit JAMAIS être une impasse (c'est ce qu'était le squelette sans fin).
  let action: { label: string; run: () => void; busy?: boolean } | null = null;
  if (awaitingPage) {
    action = {
      label: loadMoreBusy ? t('articleList.loading') : t('emptyState.morePagesAction'),
      run: onLoadMore,
      busy: loadMoreBusy,
    };
  } else if (searchQuery) {
    action = {
      label: t('emptyState.noResultsAction'),
      run: () => {
        const store = useFeedStore.getState();
        store.selectView(null, 'all');
        store.search(searchQuery);
      },
    };
  } else if (isSuccess) {
    action = {
      label: t('emptyState.allReadAction'),
      run: () => useFeedStore.getState().setUnreadFilter(false),
    };
  }

  return (
    <div className="px-8 py-12 text-center flex flex-col items-center gap-3">
      <div
        className="rounded-full flex items-center justify-center"
        style={{
          width: isSuccess ? 72 : 56,
          height: isSuccess ? 72 : 56,
          background: isSuccess ? 'var(--accent-glow)' : 'color-mix(in srgb, var(--panel-border) 40%, transparent)',
          color: isSuccess ? 'var(--accent)' : 'var(--list-summary)',
          boxShadow: isSuccess ? '0 0 0 8px color-mix(in srgb, var(--accent) 7%, transparent)' : undefined,
        }}
      >
        {icon}
      </div>
      <p
        className="font-semibold"
        style={{
          color: isSuccess ? 'var(--accent)' : 'var(--list-title)',
          fontSize: isSuccess ? '17px' : '14px',
        }}
      >
        {title}
      </p>
      <p className="text-xs max-w-[36ch]" style={{ color: 'var(--list-summary)' }}>{subtitle}</p>
      {action && (
        <button
          onClick={action.run}
          disabled={action.busy}
          className="mt-1 px-3.5 py-2 rounded-full text-xs font-semibold transition-colors"
          style={{
            color: 'var(--accent)',
            background: 'var(--accent-glow)',
            border: '1.5px solid color-mix(in srgb, var(--accent) 30%, transparent)',
            opacity: action.busy ? 0.6 : undefined,
            cursor: action.busy ? 'default' : undefined,
          }}
        >
          {action.label}
        </button>
      )}
    </div>
  );
}

/* ── Article row ─────────────────────────────────────────────────── */

interface ArticleRowProps {
  article: Article;
  viewMode: string;
  showSource: boolean;
  rowActions: RowActionSettings;
  showVoting?: boolean;
  wrapTitles?: boolean;
  /** URL de l'icône du flux ; `null` = pas d'icône connue mais on affiche le
   *  repli (pastille-lettre) ; `undefined` = favicons désactivés. */
  favicon?: string | null;
  /** Retard d'apparition, ou `undefined` pour ne pas animer. Décidé par
   *  `staggerIndexes` : seule une PREMIÈRE apparition dans la vue s'anime. */
  staggerIndex?: number;
  active: boolean;
  /** Les termes de la recherche en cours, à marquer dans le titre et le résumé. */
  searchTerms?: readonly string[];
  /** Mot-clé prioritaire (préférences) qui a épinglé cet article en tête de la vue Intéressant. */
  pinnedKeyword?: string;
  onSelect: () => void;
  /** Story grouping: toggle the fold-out with the story's other coverage. */
  storyExpanded?: boolean;
  onToggleStory?: (clusterId: string) => void;
  /** Open one of the story's member articles (fold-out rows, chips). */
  onOpenMember?: (member: Article) => void;
  onToggleStar: (e: ReactMouseEvent) => void;
  onToggleRead: (e: ReactMouseEvent) => void;
  onToggleReadLater: (e: ReactMouseEvent) => void;
  onOpenSource: (e: ReactMouseEvent) => void;
  /** Clic droit, touche Menu ou appui long : ouvre le menu de l'article. Absent, le navigateur garde son menu. */
  onOpenMenu?: (point: { x: number; y: number }) => void;
}

/**
 * Exporté pour les tests (`ArticleRow.compact.test.tsx`) : la ligne compacte
 * est le mode le plus retouché des trois et n'était couverte par rien : l'ordre
 * des icônes, l'emplacement réservé et « le clic n'ouvre pas l'article » ne
 * tenaient qu'à travers la carte de la vue grille. `ArticleList` reste
 * l'unique consommateur applicatif.
 */
export function ArticleRow({ article, viewMode, showSource, rowActions, showVoting = true, wrapTitles, favicon, staggerIndex, active, searchTerms, pinnedKeyword, onSelect, storyExpanded, onToggleStory, onOpenMember, onToggleStar, onToggleRead, onToggleReadLater, onOpenSource, onOpenMenu }: ArticleRowProps) {
  const { t } = useTranslation();
  const gestures = useArticleMenuGestures(onOpenMenu, onOpenSource);
  const isReadLater = article.labels?.includes(READ_LATER_LABEL);
  const thumbnail = viewMode === 'preview' ? extractImageFromContent(article.content) : null;
  // Décalage d'apparition. Le seuil et le droit d'animer sont décidés en
  // amont (`staggerIndexes`) : une ligne déjà rendue n'en reçoit pas, sans
  // quoi elle rejouerait l'animation d'entrée en clignotant dès qu'un retrait
  // la fait remonter.
  const stagger = staggerIndex !== undefined
    ? { 'data-stagger': '', style: { animationDelay: `${staggerIndex * 25}ms` } }
    : null;

  function handleDragStart(e: ReactDragEvent<HTMLDivElement>) {
    e.dataTransfer.setData('application/frirss-article', article.id);
    e.dataTransfer.effectAllowed = 'link';
    e.dataTransfer.setData('application/frirss-article-json', JSON.stringify(article));

    // Custom lightweight drag image
    const ghost = document.createElement('div');
    ghost.textContent = article.title;
    Object.assign(ghost.style, {
      position: 'fixed', left: '-9999px', top: '0',
      maxWidth: '220px', padding: '6px 12px',
      borderRadius: '8px', fontSize: '11px', fontWeight: '600',
      background: 'var(--accent)', color: '#fff',
      whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
      boxShadow: '0 2px 8px rgba(0,0,0,0.2)',
    });
    document.body.appendChild(ghost);
    e.dataTransfer.setDragImage(ghost, 110, 16);
    requestAnimationFrame(() => ghost.remove());
  }

  if (viewMode === 'compact') {
    const story = article.story;
    return (
      <div
          role="button"
          tabIndex={0}
          draggable
          onDragStart={handleDragStart}
          {...gestures}
          onClick={onSelect}
          onKeyDown={(e) => e.key === 'Enter' && onSelect()}
          className={`article-row w-full text-left flex items-center gap-3 px-4 py-2 cursor-pointer ${
            active ? 'article-row-active bg-[var(--list-selected)]' : 'hover:bg-[var(--list-hover)]'
          }`}
          {...(stagger ? { 'data-stagger': '' } : {})}
          data-article-id={article.id}
          style={{ borderBottom: '1px solid var(--panel-border)', ...(stagger?.style ?? {}) }}
        >
        {/* Always reserve space for the unread dot to avoid alignment shift */}
        <div
          className="w-1.5 h-1.5 rounded-full flex-shrink-0"
          style={{ background: article.read ? 'transparent' : 'var(--list-unread-bar)' }}
        />
        {favicon !== undefined && (
          <FeedFavicon iconUrl={favicon ?? undefined} title={article.source} size={14} />
        )}
        {showSource && (
          <PublisherSourceButton
            article={article}
            className="font-medium uppercase flex-shrink-0"
            style={{ color: 'var(--list-source)', minWidth: '80px', fontSize: 'var(--fs-list-source)' }}
          >
            {article.source}
          </PublisherSourceButton>
        )}
        <span
          dir="auto"
          className={`article-title ${wrapTitles ? 'line-clamp-2 whitespace-normal break-words' : 'truncate'} flex-1 ${article.read ? 'font-normal' : 'font-medium'}`}
          data-theme={article.read ? 'list-title-read' : 'list-title'}
          style={{ color: article.read ? 'var(--list-title-read)' : 'var(--list-title)', fontSize: 'var(--fs-list-title)' }}
        >
          <Highlighted text={article.title} terms={searchTerms} />
        </span>
        {pinnedKeyword && (
          <span
            className="article-card__pin"
            aria-label={t('articleList.pinnedByKeyword', 'Pinned: matches your priority keyword {{keyword}}', { keyword: pinnedKeyword })}
            title={t('articleList.pinnedByKeyword', 'Pinned: matches your priority keyword {{keyword}}', { keyword: pinnedKeyword })}
          >
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 8l-4.5 4.5h3V20h3v-7.5h3z" /><path d="M5 4h14v2H5z" /></svg>
            {pinnedKeyword}
          </span>
        )}
        {story && (
          <button
            type="button"
            className="story-chip flex-shrink-0"
            aria-expanded={!!storyExpanded}
            aria-label={t('articleList.storyToggle', 'Same story: {{count}} sources, toggle the list', { count: story.members.length })}
            title={t('articleList.storyToggle', 'Same story: {{count}} sources, toggle the list', { count: story.members.length })}
            onClick={(e) => {
              e.stopPropagation();
              onToggleStory?.(story.clusterId);
            }}
          >
            ×{story.members.length}
          </button>
        )}
        <span className="text-[10px] flex-shrink-0" data-theme="list-time" style={{ color: 'var(--list-time)' }}>
          {timeAgo(article.published, t)}
        </span>
        {showVoting && <IntelligenceFeedback article={article} compact />}
        {/* `gap-2` (8 px), pas `gap-1` : quatre cibles de 22 px côte à côte —
            `.article-row button` est exempté du `min-height: 40px` tactile,
            juste en dessous du minimum WCAG 2.5.8 — et un doigt qui visait le
            ✓ tombait sur « ouvrir à la source », qui ouvre un onglet, marque
            lu ET sélectionne l'article. Huit pixels de largeur de ligne contre
            une méprise coûteuse. */}
        <ArticleRowActions
          article={article}
          isReadLater={isReadLater}
          settings={rowActions}
          className="flex items-center gap-2 flex-shrink-0"
          onToggleStar={onToggleStar}
          onToggleReadLater={onToggleReadLater}
          onOpenSource={onOpenSource}
          onToggleRead={onToggleRead}
        />
      </div>
    );
  }

  const story = article.story;
  return (
    <div
      role="button"
      tabIndex={0}
      draggable
      onDragStart={handleDragStart}
      {...gestures}
      onClick={onSelect}
      onKeyDown={(e) => e.key === 'Enter' && onSelect()}
      /* Unread marker. The compact row has a dot; these rows had nothing but a
         bolder title in a darker grey — invisible on a matt screen, at an
         angle, or to an eye that separates greys poorly. The bar is drawn in
         CSS off this attribute, reusing the `inset 3px` idiom that already
         marks the selected row. */
      data-unread={article.read ? undefined : ''}
      className={`article-row w-full text-left flex gap-3 px-4 py-3 cursor-pointer ${
        active ? 'article-row-active bg-[var(--list-selected)]' : 'hover:bg-[var(--list-hover)]'
      }`}
      {...(stagger ? { 'data-stagger': '' } : {})}
      data-article-id={article.id}
      style={{ borderBottom: '1px solid var(--panel-border)', ...(stagger?.style ?? {}) }}
    >
      {thumbnail && viewMode === 'preview' && (
        <div className="w-20 h-16 rounded overflow-hidden flex-shrink-0 bg-gray-100">
          <img
            src={thumbnail}
            alt=""
            className="w-full h-full object-cover"
            onError={(e) => { const p = e.currentTarget.parentElement; if (p) p.style.display = 'none'; }}
          />
        </div>
      )}

      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 mb-0.5">
          {favicon !== undefined && (
            <FeedFavicon iconUrl={favicon ?? undefined} title={article.source} size={16} />
          )}
          {showSource && (
            <PublisherSourceButton
              article={article}
              className="font-semibold uppercase tracking-wide flex-shrink-0 min-w-0"
              style={{ color: 'var(--list-source)', fontSize: 'var(--fs-list-source)' }}
            >
              <span className="truncate max-w-[40vw]">{article.source}</span>
            </PublisherSourceButton>
          )}
          <span className="text-[10px]" data-theme="list-time" style={{ color: 'var(--list-time)' }}>
            {timeAgo(article.published, t)}
          </span>
          {pinnedKeyword && (
            <span
              className="article-card__pin"
              aria-label={t('articleList.pinnedByKeyword', 'Pinned: matches your priority keyword {{keyword}}', { keyword: pinnedKeyword })}
              title={t('articleList.pinnedByKeyword', 'Pinned: matches your priority keyword {{keyword}}', { keyword: pinnedKeyword })}
            >
              <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 8l-4.5 4.5h3V20h3v-7.5h3z" /><path d="M5 4h14v2H5z" /></svg>
              {pinnedKeyword}
            </span>
          )}
          {story && (
            <button
              type="button"
              className="story-chip flex-shrink-0"
              aria-expanded={!!storyExpanded}
              aria-label={t('articleList.storyToggle', 'Same story: {{count}} sources, toggle the list', { count: story.members.length })}
              title={t('articleList.storyToggle', 'Same story: {{count}} sources, toggle the list', { count: story.members.length })}
              onClick={(e) => {
                e.stopPropagation();
                onToggleStory?.(story.clusterId);
              }}
            >
              ×{story.members.length}
            </button>
          )}
        </div>

        <h3
          dir="auto"
          className={`article-title leading-snug mb-1 ${article.read ? 'font-normal' : 'font-semibold'}`}
          data-theme={article.read ? 'list-title-read' : 'list-title'}
          style={{ color: article.read ? 'var(--list-title-read)' : 'var(--list-title)', fontSize: 'var(--fs-list-title)' }}
        >
          <Highlighted text={article.title} terms={searchTerms} />
        </h3>

        {viewMode !== 'compact' && (
          <p dir="auto" className="line-clamp-2 leading-relaxed" data-theme="list-summary" style={{ color: 'var(--list-summary)', fontSize: 'var(--fs-list-summary)' }}>
            <Highlighted text={resultSummary(article, searchTerms ?? [])} terms={searchTerms} />
          </p>
        )}
        {story && story.members.length > 1 && (
          <div className="flex flex-wrap gap-1 mb-1">
            {story.members.filter((member) => member.id !== article.id).map((member) => (
              <button
                key={member.id}
                type="button"
                className="story-chip story-chip--member"
                title={member.source}
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenMember?.(member);
                }}
              >
                {member.source}
              </button>
            ))}
          </div>
        )}
        {showVoting && <IntelligenceFeedback article={article} />}
      </div>

      {/* Une COLONNE, et elle coûte de la hauteur — c'est assumé. Quatre
          boutons empilés mesurent 102 px, alors que le bloc de texte voisin
          (source + titre + résumé sur deux lignes) en fait 79,25 : la colonne
          devient donc ce qui dicte la hauteur de la ligne, qui passe de
          104,25 px à 127 px, soit +22,75 px (mesuré au navigateur sur ce
          balisage et la feuille de styles construite, panneau de 420 px).
          Une grille 2 × 2 rendait ces 22,75 px, et elle a été refusée : les
          quatre icônes doivent rester alignées comme les trois d'avant.
          Rétrécir les boutons n'est PAS l'échappatoire : ils font déjà
          22 × 22 px, sous le minimum de 24 px de WCAG 2.5.8, parce que
          `.article-row button` est exempté du `min-height: 40px` tactile.
          Les deux autres modes gardent leur disposition en ligne. */}
      <ArticleRowActions
        article={article}
        isReadLater={isReadLater}
        settings={rowActions}
        className="flex flex-col items-center gap-1 flex-shrink-0 pt-0.5"
        onToggleStar={onToggleStar}
        onToggleReadLater={onToggleReadLater}
        onOpenSource={onOpenSource}
        onToggleRead={onToggleRead}
      />
    </div>
  );
}

/**
 * Collapse the non-canonical members of every returned story into ONE row,
 * placed at the position of the story's best-ranked member. The row shows
 * the server-picked canonical article (wire preferred, liveblogs and
 * Techmeme demoted, fullest text wins); the ×N chip folds out the other
 * coverage. Same-publisher clusters never reach the client (display
 * contract: ≥ 2 editorial origins), so a WELT video-page pair stays two
 * rows. Used by the Interesting ranking AND the plain lists; groups whose
 * members are not in the current list (stale cohort, other stream) simply
 * don't match and leave the list untouched.
 */
function collapseIntoStories(ordered: Article[], storyGroups: StoryGroupsResponse | null): Article[] {
  if (!storyGroups?.groups.length) return ordered;
  const groupByMemberUrl = new Map<string, StoryGroup>();
  for (const group of storyGroups.groups) {
    for (const url of group.members) groupByMemberUrl.set(url, group);
  }
  if (!groupByMemberUrl.size) return ordered;
  const articleByUrl = new Map(ordered.map((article) => [article.url, article]));
  const emitted = new Set<string>();
  const collapsed: Article[] = [];
  for (const article of ordered) {
    const group = groupByMemberUrl.get(article.url);
    if (!group) { collapsed.push(article); continue; }
    if (emitted.has(group.clusterId)) continue;
    emitted.add(group.clusterId);
    const canonical = articleByUrl.get(group.canonical) ?? article;
    const members = group.members
      .map((url) => articleByUrl.get(url))
      .filter((member): member is Article => !!member);
    collapsed.push({
      ...canonical,
      story: {
        clusterId: group.clusterId,
        members,
        origins: group.origins,
        publishers: group.publishers,
        wire: group.wire,
      },
    });
  }
  return collapsed;
}

/**
 * The story's other coverage, rendered as indented rows directly under the
 * canonical row (fold-out of the ×N chip). Members keep their own read
 * state; tapping opens the article. Deliberately NOT swipeable and kept
 * OUTSIDE the parent's swipe wrapper by the list map: a horizontal drag on
 * a member row must not slide the canonical row.
 */
function StoryMemberList({ story, canonicalId, onOpenMember }: {
  story: NonNullable<Article['story']>;
  canonicalId: string;
  onOpenMember?: (member: Article) => void;
}) {
  const { t } = useTranslation();
  const others = story.members.filter((member) => member.id !== canonicalId);
  if (!others.length) return null;
  return (
    <div
      className="story-members"
      style={{ borderBottom: '1px solid var(--panel-border)', background: 'var(--panel-header-bg)' }}
    >
      <div className="px-4 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-widest" style={{ color: 'var(--list-summary)' }}>
        {t('articleList.storyCoverage', 'More on this story')}
      </div>
      {others.map((member) => (
        <button
          key={member.id}
          type="button"
          className="w-full text-left flex items-center gap-2 px-4 py-1.5 pl-7 hover:bg-[var(--list-hover)] cursor-pointer"
          onClick={(e) => {
            e.stopPropagation();
            onOpenMember?.(member);
          }}
        >
          <span
            className="w-1.5 h-1.5 rounded-full flex-shrink-0"
            style={{ background: member.read ? 'transparent' : 'var(--list-unread-bar)' }}
          />
          <span
            className="font-medium uppercase flex-shrink-0 truncate max-w-[30%]"
            style={{ color: 'var(--list-source)', fontSize: 'var(--fs-list-source)' }}
          >
            {member.source}
          </span>
          <span
            dir="auto"
            className="truncate flex-1 min-w-0"
            style={{ color: member.read ? 'var(--list-title-read)' : 'var(--list-title)', fontSize: 'var(--fs-list-title)' }}
          >
            {member.title}
          </span>
          <span className="text-[10px] flex-shrink-0" style={{ color: 'var(--list-time)' }}>
            {timeAgo(member.published, t)}
          </span>
        </button>
      ))}
    </div>
  );
}

interface ToggleProps {
  active: boolean;
  onClick: () => void;
}

function DateSepToggle({ active, onClick }: ToggleProps) {
  const { t } = useTranslation();
  return (
    <button
      onClick={onClick}
      title={active ? t('articleList.hideDateSep') : t('articleList.showDateSep')}
      aria-label={active ? t('articleList.hideDateSep') : t('articleList.showDateSep')}
      aria-pressed={active}
      {...noFocusOnPointer}
      className={`option-toggle ${active ? 'option-toggle--on' : ''}`}
    >
      <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 012.25-2.25h13.5A2.25 2.25 0 0121 7.5v11.25m-18 0A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75m-18 0v-7.5A2.25 2.25 0 015.25 9h13.5A2.25 2.25 0 0121 11.25v7.5" />
      </svg>
    </button>
  );
}

function TopbarToggle() {
  const { t } = useTranslation();
  const topbarVisible = useUiStore((s) => s.topbarVisible);
  const toggleTopbar = useUiStore((s) => s.toggleTopbar);
  return (
    <button
      onClick={toggleTopbar}
      title={topbarVisible ? t('articleList.hideTopbar') : t('articleList.showTopbar')}
      aria-pressed={topbarVisible}
      {...noFocusOnPointer}
      className={`option-toggle ${topbarVisible ? 'option-toggle--on' : ''}`}
    >
      {/* Top-panel icon — window with a solid top bar (filled when shown) */}
      <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinejoin="round">
        <rect x="3" y="4" width="18" height="16" rx="2.5" />
        {topbarVisible && (
          <path d="M5 4h14a2 2 0 0 1 2 2v2.5H3V6a2 2 0 0 1 2-2z" fill="currentColor" stroke="none" />
        )}
        <path d="M3 8.5h18" />
      </svg>
    </button>
  );
}

/** Favicons dans la liste — même groupe que « nom du flux » et « dates ». */
function FaviconToggle({ active, onClick }: { active: boolean; onClick: () => void }) {
  const { t } = useTranslation();
  const on = active;
  const label = on ? t('articleList.hideListFavicons') : t('articleList.showListFavicons');
  return (
    <button
      onClick={onClick}
      title={label}
      aria-label={label}
      aria-pressed={on}
      {...noFocusOnPointer}
      className={`option-toggle ${on ? 'option-toggle--on' : ''}`}
    >
      {/* Carré arrondi + pastille : une icône de site, pas une image. */}
      <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6}>
        <rect x="3.5" y="3.5" width="17" height="17" rx="4.5" />
        <circle cx="12" cy="12" r="3.2" fill={on ? 'currentColor' : 'none'} />
      </svg>
    </button>
  );
}

interface SourceToggleProps {
  active: boolean;
  onClick: () => void;
  tooltip: string;
}

function SourceToggle({ active, onClick, tooltip }: SourceToggleProps) {
  return (
    <button
      onClick={onClick}
      title={tooltip}
      aria-label={tooltip}
      aria-pressed={active}
      {...noFocusOnPointer}
      className={`option-toggle ${active ? 'option-toggle--on' : ''}`}
    >
      {/* Source/feed name icon — tag with "Aa" */}
      <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M9.568 3H5.25A2.25 2.25 0 003 5.25v4.318c0 .597.237 1.17.659 1.591l9.581 9.581c.699.699 1.78.872 2.607.33a18.095 18.095 0 005.223-5.223c.542-.827.369-1.908-.33-2.607L11.16 3.66A2.25 2.25 0 009.568 3z" />
        <path strokeLinecap="round" strokeLinejoin="round" d="M6 6h.008v.008H6V6z" />
      </svg>
    </button>
  );
}

function LayoutToggle({
  layout,
  overridden,
  onChange,
}: {
  layout: string;
  overridden?: boolean;
  onChange: (layout: '2' | '3' | 'grid') => void;
}) {
  const { t } = useTranslation();

  // The toolbar edits the active device's default layout. A feed override still
  // wins for that feed, so explain why the visible layout may not follow a click.
  const tip = (name: string) =>
    `${name} — ${t('articleList.layoutScopeAll')}` +
    (overridden ? ` · ${t('articleList.layoutOverridden')}` : '');

  return (
    <div
      data-theme="list-active"
      className="relative flex items-center gap-0.5 rounded-md p-0.5"
      style={{ background: 'var(--list-active)' }}
    >
      {/* This feed overrides the global layout — the buttons below still set
          the global default, so flag the discrepancy. */}
      {overridden && (
        <span
          className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full pointer-events-none"
          style={{ background: 'var(--accent)' }}
        />
      )}
      <button
        onClick={() => onChange('2')}
        title={tip(t('articleList.listOnly'))}
        {...noFocusOnPointer}
        className={`p-1 rounded transition-all ${
          layout === '2'
            ? 'bg-[var(--panel-bg)] shadow-sm text-[var(--accent)]'
            : 'text-[var(--list-summary)] hover:text-[var(--list-title)]'
        }`}
      >
        {/* Single column icon — list only */}
        <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
          <rect x="3" y="4.5" width="18" height="15" rx="1.5" />
          <path strokeLinecap="round" d="M7 9h10M7 12h10M7 15h6" />
        </svg>
      </button>
      <button
        onClick={() => onChange('3')}
        title={tip(t('articleList.listAndReading'))}
        {...noFocusOnPointer}
        className={`p-1 rounded transition-all ${
          layout === '3'
            ? 'bg-[var(--panel-bg)] shadow-sm text-[var(--accent)]'
            : 'text-[var(--list-summary)] hover:text-[var(--list-title)]'
        }`}
      >
        {/* Two columns icon — list + reading pane */}
        <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
          <rect x="3" y="4.5" width="18" height="15" rx="1.5" />
          <line x1="11" y1="4.5" x2="11" y2="19.5" />
          <path strokeLinecap="round" d="M6 9h3M6 12h3M14 9h4M14 11.5h4M14 14h2.5" />
        </svg>
      </button>
      <button
        onClick={() => onChange('grid')}
        title={tip(t('articleList.gridLayout'))}
        {...noFocusOnPointer}
        className={`p-1 rounded transition-all ${
          layout === 'grid'
            ? 'bg-[var(--panel-bg)] shadow-sm text-[var(--accent)]'
            : 'text-[var(--list-summary)] hover:text-[var(--list-title)]'
        }`}
      >
        {/* Grid icon — full-width card gallery */}
        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 3.75h6.5v6.5h-6.5v-6.5zm10 0h6.5v6.5h-6.5v-6.5zm-10 10h6.5v6.5h-6.5v-6.5zm10 0h6.5v6.5h-6.5v-6.5z" />
        </svg>
      </button>
    </div>
  );
}
