import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useUiStore } from '../../stores/uiStore';
import { useDiscoveryCoverageStore } from '../../stores/discoveryCoverageStore';
import { useFeedStore } from '../../stores/feedStore';
import { MAX_PRIORITY_KEYWORDS } from '../../lib/priorityKeywords';
import {
  DEFAULT_CUSTOM_INTERESTING_WEIGHTS, EXTERNAL_SOURCE_ORDER, REGISTERED_EXTERNAL_SOURCES,
  type ExternalSignalSource,
} from '../../lib/intelligenceRanking';

const SOURCE_LABELS: Record<ExternalSignalSource, string> = {
  consensus: 'Publisher consensus',
  googleTrends: 'Google Trends',
  wikipedia: 'Wikipedia',
  github: 'GitHub',
  hackerNews: 'Hacker News',
  lobsters: 'Lobsters',
  gdelt: 'GDELT',
};

export default function RankingWeightsTab() {
  const { t } = useTranslation();
  const weights = useUiStore((s) => s.interestingRankingWeights);
  const setWeights = useUiStore((s) => s.setInterestingRankingWeights);
  const priorityKeywords = useUiStore((s) => s.interestingPriorityKeywords);
  const setPriorityKeywords = useUiStore((s) => s.setInterestingPriorityKeywords);
  const [keywordDraft, setKeywordDraft] = useState('');
  const boostedFeeds = useUiStore((s) => s.boostedFeeds);
  const setBoostedFeeds = useUiStore((s) => s.setBoostedFeeds);
  const subscriptions = useFeedStore((s) => s.subscriptions);
  const coverage = useDiscoveryCoverageStore(useShallow((s) => ({ measured: s.measured, candidates: s.candidates })));
  const fieldClass = 'w-20 rounded-lg px-2 py-1.5 text-sm text-right outline-none';
  const fieldStyle = { background: 'var(--panel-header-bg)', color: 'var(--list-title)', border: '1px solid var(--panel-border)' };

  function updateSource(source: ExternalSignalSource, value: number) {
    setWeights({ ...weights, sources: { ...weights.sources, [source]: Math.max(0, Math.min(100, Math.round(value))) } });
  }

  function addKeyword() {
    const next = [...priorityKeywords, keywordDraft];
    setPriorityKeywords(next);
    // Clear the input even when the entry was a duplicate or hit the cap:
    // a stuck draft reads like a bug; a swallowed duplicate is obvious.
    setKeywordDraft('');
  }

  function removeKeyword(keyword: string) {
    setPriorityKeywords(priorityKeywords.filter((entry) => entry !== keyword));
  }

  return (
    <div className="p-4 sm:p-5 space-y-6">
      <div>
        <h3 className="text-base font-semibold mb-1" style={{ color: 'var(--list-title)' }}>
          {t('preferences.rankingWeights.title', 'Interesting ranking weights')}
        </h3>
        <p className="text-sm leading-relaxed" style={{ color: 'var(--list-summary)' }}>
          {t('preferences.rankingWeights.intro', 'Tune how much external attention influences the Interesting view. These settings apply when the Custom algorithm is selected. Existing ranking presets are unchanged.')}
        </p>
      </div>

      <section className="rounded-xl p-4 space-y-3" style={{ border: '1px solid var(--panel-border)' }}>
        <div className="flex items-center justify-between gap-3">
          <div>
            <label htmlFor="ranking-external-influence" className="text-sm font-medium" style={{ color: 'var(--list-title)' }}>
              {t('preferences.rankingWeights.discoveryInfluence', 'Discovery influence')}
            </label>
            <p className="text-xs mt-1" style={{ color: 'var(--list-summary)' }}>
              {t('preferences.rankingWeights.discoveryInfluenceHelp', 'The share of the final ranking score driven by discovery evidence. Absent evidence is neutral: an article never drops because a provider was unreachable.')}
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <input id="ranking-external-influence-number" type="number" min={0} max={100} step={5} value={weights.externalInfluence}
              onChange={(e) => setWeights({ ...weights, externalInfluence: Number(e.target.value) })}
              aria-label={t('preferences.rankingWeights.discoveryInfluence', 'Discovery influence')}
              className={fieldClass} style={fieldStyle} />
            <span className="text-sm" style={{ color: 'var(--list-summary)' }}>%</span>
          </div>
        </div>
        <input id="ranking-external-influence" type="range" min={0} max={100} step={5} value={weights.externalInfluence}
          onChange={(e) => setWeights({ ...weights, externalInfluence: Number(e.target.value) })}
          aria-label={t('preferences.rankingWeights.discoveryInfluence', 'Discovery influence')}
          className="w-full accent-[var(--accent)]" />
        <div className="flex justify-between text-xs" style={{ color: 'var(--list-summary)' }}>
          <span>{t('preferences.rankingWeights.discoveryZero', '0% · Personal relevance only')}</span>
          <span>{t('preferences.rankingWeights.discoveryFull', '100% · Discovery only')}</span>
        </div>
      </section>

      <section className="rounded-xl p-4 space-y-3" style={{ border: '1px solid var(--panel-border)' }}>
        <div className="flex items-center justify-between gap-3">
          <div>
            <label htmlFor="ranking-semantic-influence" className="text-sm font-medium" style={{ color: 'var(--list-title)' }}>
              {t('preferences.rankingWeights.semanticInfluence', 'Semantic influence')}
            </label>
            <p className="text-xs mt-1" style={{ color: 'var(--list-summary)' }}>
              {t('preferences.rankingWeights.semanticInfluenceHelp', 'The share of the final ranking score driven by semantic similarity to your votes. 0% keeps the ranking exactly as it is.')}
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <input id="ranking-semantic-influence-number" type="number" min={0} max={100} step={5} value={weights.semanticInfluence}
              onChange={(e) => setWeights({ ...weights, semanticInfluence: Number(e.target.value) })}
              aria-label={t('preferences.rankingWeights.semanticInfluence', 'Semantic influence')}
              className={fieldClass} style={fieldStyle} />
            <span className="text-sm" style={{ color: 'var(--list-summary)' }}>%</span>
          </div>
        </div>
        <input id="ranking-semantic-influence" type="range" min={0} max={100} step={5} value={weights.semanticInfluence}
          onChange={(e) => setWeights({ ...weights, semanticInfluence: Number(e.target.value) })}
          aria-label={t('preferences.rankingWeights.semanticInfluence', 'Semantic influence')}
          className="w-full accent-[var(--accent)]" />
        <div className="flex justify-between text-xs" style={{ color: 'var(--list-summary)' }}>
          <span>{t('preferences.rankingWeights.semanticZero', '0% · No semantic influence')}</span>
          <span>{t('preferences.rankingWeights.semanticFull', '100% · Semantic scores only')}</span>
        </div>
      </section>

      <section className="space-y-4">
        <div>
          <h4 className="text-sm font-semibold" style={{ color: 'var(--list-title)' }}>
            {t('preferences.rankingWeights.sourcesTitle', 'Discovery source weights')}
          </h4>
          <p className="text-xs mt-1 leading-relaxed" style={{ color: 'var(--list-summary)' }}>
            {t('preferences.rankingWeights.sourcesHelp', 'These weights set the relative mix between sources. They are normalized automatically, so they do not need to add up to 100%. Set a source to 0% to exclude it.')}
          </p>
        </div>
        {EXTERNAL_SOURCE_ORDER.map((source) => {
          const registered = REGISTERED_EXTERNAL_SOURCES.has(source);
          const measuredCount = coverage.measured[source] ?? 0;
          return (
            <div key={source} className="space-y-2">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <label htmlFor={`ranking-source-${source}`} className="text-sm font-medium" style={{ color: 'var(--list-title)' }}>
                    {t(`preferences.rankingWeights.source.${source}`, SOURCE_LABELS[source])}
                  </label>
                  <p className="text-xs mt-0.5" style={{ color: 'var(--list-summary)' }}>
                    {t(`preferences.rankingWeights.sourceHelp.${source}`, '')}
                  </p>
                  {!registered && (
                    <p className="text-xs mt-0.5 italic" style={{ color: 'var(--list-summary)' }}>
                      {t('preferences.rankingWeights.sourceNotConnected', 'Not connected yet — ignored until it ships.')}
                    </p>
                  )}
                  {registered && coverage.candidates > 0 && (
                    <p className="text-xs mt-0.5" style={{ color: 'var(--list-summary)', ...(measuredCount === 0 ? { opacity: 0.7 } : {}) }}>
                      {measuredCount === 0
                        ? t('preferences.rankingWeights.coverageNone', 'No measured evidence in the current cohort yet.')
                        : t('preferences.rankingWeights.coverage', '{{measured}} of {{candidates}} candidates measured', { measured: measuredCount, candidates: coverage.candidates })}
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <input type="number" min={0} max={100} step={5} value={weights.sources[source]}
                    onChange={(e) => updateSource(source, Number(e.target.value))}
                    aria-label={`${SOURCE_LABELS[source]} weight`} className={fieldClass} style={fieldStyle} />
                  <span className="text-sm" style={{ color: 'var(--list-summary)' }}>%</span>
                </div>
              </div>
              <input id={`ranking-source-${source}`} type="range" min={0} max={100} step={5} value={weights.sources[source]}
                onChange={(e) => updateSource(source, Number(e.target.value))}
                aria-label={`${SOURCE_LABELS[source]} weight`} className="w-full accent-[var(--accent)]" />
            </div>
          );
        })}
      </section>

      {/* Priority keywords live after every slider on purpose: the sliders only
          shape the Custom method, while the keywords reorder the Interesting
          list under any method. Applies-always block closes the tab. */}
      <section className="rounded-xl p-4 space-y-3" style={{ border: '1px solid var(--panel-border)' }}>
        <div>
          <h4 className="text-sm font-semibold" style={{ color: 'var(--list-title)' }}>
            {t('preferences.rankingWeights.priorityKeywordsTitle', 'Priority keywords')}
          </h4>
          <p className="text-xs mt-1 leading-relaxed" style={{ color: 'var(--list-summary)' }}>
            {t('preferences.rankingWeights.priorityKeywordsHelp', 'Articles whose title contains one of these words move to the top of the Interesting list. Applies regardless of the selected ranking method.')}
          </p>
        </div>
        {priorityKeywords.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {priorityKeywords.map((keyword) => (
              <span key={keyword} className="inline-flex items-center gap-1 rounded-full pl-2.5 pr-1 py-0.5 text-xs font-medium"
                style={{ background: 'var(--badge-bg)', color: 'var(--accent)' }}>
                {keyword}
                <button type="button" onClick={() => removeKeyword(keyword)}
                  aria-label={t('preferences.rankingWeights.priorityKeywordsRemove', 'Remove keyword {{keyword}}', { keyword })}
                  className="rounded-full px-1 text-xs leading-none opacity-70 hover:opacity-100"
                  style={{ color: 'var(--accent)' }}>×</button>
              </span>
            ))}
          </div>
        )}
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={keywordDraft}
            onChange={(e) => setKeywordDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && keywordDraft.trim()) { e.preventDefault(); addKeyword(); } }}
            placeholder={t('preferences.rankingWeights.priorityKeywordsPlaceholder', 'Add keyword…')}
            disabled={priorityKeywords.length >= MAX_PRIORITY_KEYWORDS}
            className="flex-1 rounded-lg px-3 py-1.5 text-sm outline-none disabled:opacity-50"
            style={{ background: 'var(--panel-header-bg)', color: 'var(--list-title)', border: '1px solid var(--panel-border)' }}
            aria-label={t('preferences.rankingWeights.priorityKeywordsPlaceholder', 'Add keyword…')}
          />
          <button
            type="button"
            onClick={addKeyword}
            disabled={!keywordDraft.trim() || priorityKeywords.length >= MAX_PRIORITY_KEYWORDS}
            className="rounded-lg px-3 py-1.5 text-xs font-medium shrink-0 disabled:opacity-50"
            style={{ color: 'var(--list-title)', border: '1px solid var(--panel-border)' }}>
            {t('preferences.rankingWeights.priorityKeywordsAdd', 'Add')}
          </button>
        </div>
        <p className="text-xs leading-relaxed" style={{ color: 'var(--list-summary)' }}>
          {t('preferences.rankingWeights.priorityKeywordsFinePrint', 'Matches whole words in the title, case-insensitive. Up to {{max}} keywords. Saves automatically to your account.', { max: MAX_PRIORITY_KEYWORDS })}
        </p>
      </section>

      {/* Boosted feeds — the second curation group of the Interesting list,
          below the keywords. Remove-only here: boosting a feed lives in the
          sidebar's right-click menu, where the feed is in hand. */}
      <section className="rounded-xl p-4 space-y-3" style={{ border: '1px solid var(--panel-border)' }}>
        <div>
          <h4 className="text-sm font-semibold" style={{ color: 'var(--list-title)' }}>
            {t('preferences.rankingWeights.boostedFeedsTitle', 'Boosted feeds')}
          </h4>
          <p className="text-xs mt-1 leading-relaxed" style={{ color: 'var(--list-summary)' }}>
            {t('preferences.rankingWeights.boostedFeedsHelp', 'The newest unread articles of these feeds move to the top of the Interesting list, below your priority keywords. Applies regardless of the selected ranking method.')}
          </p>
        </div>
        {boostedFeeds.length === 0 ? (
          <p className="text-xs leading-relaxed" style={{ color: 'var(--list-summary)' }}>
            {t('preferences.rankingWeights.boostedFeedsEmpty', 'No boosted feeds yet. Right-click a feed in the sidebar and choose “Boost this feed”.')}
          </p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {boostedFeeds.map((feedId) => {
              const feed = subscriptions.find((s) => s.id === feedId);
              return (
                <span key={feedId} className="inline-flex items-center gap-1 rounded-full pl-2.5 pr-1 py-0.5 text-xs font-medium"
                  style={{ background: 'var(--badge-bg)', color: 'var(--accent)' }}>
                  {feed?.title || feedId}
                  <button type="button" onClick={() => setBoostedFeeds(boostedFeeds.filter((id) => id !== feedId))}
                    aria-label={t('preferences.rankingWeights.boostedFeedsRemove', 'Remove boost from {{feed}}', { feed: feed?.title || feedId })}
                    className="rounded-full px-1 text-xs leading-none opacity-70 hover:opacity-100"
                    style={{ color: 'var(--accent)' }}>×</button>
                </span>
              );
            })}
          </div>
        )}
      </section>

      <div className="flex items-center justify-between gap-3 pt-3" style={{ borderTop: '1px solid var(--panel-border)' }}>
        <p className="text-xs leading-relaxed" style={{ color: 'var(--list-summary)' }}>
          {t('preferences.rankingWeights.savedAutomatically', 'Changes save automatically to your account. Select Custom in the Interesting view to use them.')}
        </p>
        <button type="button" onClick={() => setWeights(DEFAULT_CUSTOM_INTERESTING_WEIGHTS)}
          className="rounded-lg px-3 py-2 text-xs font-medium shrink-0"
          style={{ color: 'var(--list-title)', border: '1px solid var(--panel-border)' }}>
          {t('preferences.rankingWeights.reset', 'Reset')}
        </button>
      </div>
    </div>
  );
}
