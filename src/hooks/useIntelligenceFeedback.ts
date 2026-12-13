import { useEffect, useState } from 'react';
import { getArticleFeedback, getArticleOpens, type ArticleFeedback, type ArticleOpen } from '../api/intelligence';
import { useRankEpochStore } from '../stores/rankEpochStore';

/** Dispatched by the vote buttons after a vote is saved or removed. */
export const INTELLIGENCE_FEEDBACK_CHANGED = 'frirss-intelligence-feedback-changed';

/**
 * The reader's explicit votes, adopted once per rank epoch.
 *
 * A vote is saved to the backend immediately (the vote buttons keep their
 * instant local feedback), but the ranking does NOT re-sort mid-view: the
 * refresh happens at epoch boundaries — when the app is left or
 * backgrounded, or after a manual refresh — and the response is applied in
 * that epoch's single publish (ArticleList latches this value on the
 * publish generation), so the list never rearranges while the reader is
 * looking at it.
 *
 * Quick successive changes (vote, then undo) start overlapping requests
 * whose responses can arrive out of order. Only the most recent request may
 * update state; otherwise an older snapshot could overwrite a newer one and
 * the ranking would keep a vote the reader had already removed.
 */
export function useIntelligenceFeedback(): ArticleFeedback[] {
  const [feedback, setFeedback] = useState<ArticleFeedback[]>([]);
  const epoch = useRankEpochStore((state) => state.epoch);
  useEffect(() => {
    let active = true;
    let latestRequest = 0;
    const refresh = () => {
      const request = ++latestRequest;
      getArticleFeedback()
        .then((rows) => { if (active && request === latestRequest) setFeedback(rows); })
        .catch(() => { /* feedback must never block reading */ });
    };
    refresh();
    return () => {
      active = false;
    };
  }, [epoch]);
  return feedback;
}

/**
 * The reader's opened articles, adopted once per rank epoch — the same
 * contract as the votes: recorded immediately when the reader pane opens,
 * but only fetched (and published) at epoch boundaries, so the list never
 * re-sorts mid-view because of the reader's own activity.
 */
export function useArticleOpens(): ArticleOpen[] {
  const [opens, setOpens] = useState<ArticleOpen[]>([]);
  const epoch = useRankEpochStore((state) => state.epoch);
  useEffect(() => {
    let active = true;
    let latestRequest = 0;
    const refresh = () => {
      const request = ++latestRequest;
      getArticleOpens()
        .then((rows) => { if (active && request === latestRequest) setOpens(rows); })
        .catch(() => { /* opens must never block reading */ });
    };
    refresh();
    return () => {
      active = false;
    };
  }, [epoch]);
  return opens;
}
