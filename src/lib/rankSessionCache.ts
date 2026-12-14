/**
 * Session cache of the last *published* ranking inputs — article evidence,
 * semantic scores, discovery coverage and story rows.
 *
 * Why: every one of these lives in ArticleList component state, and the
 * Interesting list is remounted whenever the reader pane replaces it
 * (2-pane / grid reading layouts) or the app is opened fresh in the same
 * tab. A remount resets the state, so the epoch's publish has to wait for
 * the acquisitions to refetch everything — several seconds during which the
 * reader sees the provisional base order, then a re-sort. With the cache,
 * a remount on the same server and within the TTL publishes the previous
 * sorted state on its first commit; the acquisitions still refresh in the
 * background and their data applies at the next epoch boundary, as usual.
 *
 * Scope: page lifetime (module memory), never localStorage — the payload is
 * too large for storage, and a fresh page load is a new session by design.
 * Keyed by FreshRSS server id so an account switch never reuses inputs; TTL
 * keeps a long-idle tab from publishing an old order as if it were current.
 */

import type { SemanticScoresByUrl } from './intelligenceRanking';
import type { TimedEvidenceByUrl } from './discoveryEvidence';
import type { CoverageEntry, StoryGroupsResponse } from '../api/intelligence';

export const RANK_INPUTS_CACHE_TTL_MS = 30 * 60 * 1000;

export interface SessionRankInputs {
  serverId: string;
  savedAt: number;
  /** The channel set the publish ran with — a changed set needs a fresh fill. */
  semantic: boolean;
  sourcesKey: string;
  stories: boolean;
  evidence: TimedEvidenceByUrl;
  scores: SemanticScoresByUrl;
  coverage: Record<string, CoverageEntry>;
  storiesData: StoryGroupsResponse | null;
}

export interface EpochChannels {
  semantic: boolean;
  sourcesKey: string;
  stories: boolean;
}

let cache: SessionRankInputs | null = null;

export function writeSessionRankInputs(
  inputs: Omit<SessionRankInputs, 'savedAt'>,
  now: number = Date.now(),
): void {
  cache = { ...inputs, savedAt: now };
}

export function readSessionRankInputs(
  serverId: string,
  now: number = Date.now(),
): SessionRankInputs | null {
  if (!cache) return null;
  if (cache.serverId !== serverId) return null;
  if (!(now - cache.savedAt < RANK_INPUTS_CACHE_TTL_MS)) return null;
  return cache;
}

/**
 * Whether the cached inputs can stand in for a full fill of the given
 * channels: same enabled set (a slider or a source toggle must refetch),
 * and every enabled channel actually has published data.
 */
export function coversEpoch(inputs: SessionRankInputs, channels: EpochChannels): boolean {
  if (inputs.semantic !== channels.semantic) return false;
  if (inputs.sourcesKey !== channels.sourcesKey) return false;
  if (inputs.stories !== channels.stories) return false;
  if (channels.semantic && Object.keys(inputs.scores).length === 0) return false;
  if (channels.sourcesKey && Object.keys(inputs.evidence).length === 0) return false;
  if (channels.stories && inputs.storiesData === null) return false;
  return true;
}

/** Tests only: vitest reuses the module across cases. */
export function resetSessionRankCache(): void {
  cache = null;
}
