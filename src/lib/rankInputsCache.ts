/**
 * The last *published ranking inputs* of this device — article evidence,
 * semantic scores, discovery coverage, story rows — persisted so a cold load
 * can rank the live pool for real on its first render.
 *
 * Why not just persist the resulting order: a replayed order belongs to the
 * pool it was computed on. Applied to a larger pool it interleaves nothing
 * (new articles trail) and applied to a changed pool it lies. Ranking with
 * the last inputs instead produces the order the reader would have got had
 * the compute happened now — new arrivals take their place, vanished ones
 * disappear — and the epoch's publish then only re-sorts what the refreshed
 * inputs actually changed.
 *
 * v3 (Dec 2026) removes the order replay of the #96/#98 builds. That replay
 * was replayed-when-fresh, but a full page load within the window still
 * showed the old order and then re-sorted at the publish; past the window it
 * ranked with empty inputs, which is the same provisional paint by another
 * route. Persisting the inputs removes the intermediate state entirely.
 *
 * Scope: one payload per device, never per server (the FreshRSS server id is
 * stored inside and checked on read). A page load, a remount and a view
 * switch all read it; a payload older than the TTL is ignored and the pool is
 * ranked from what the acquisitions fetch, as before.
 */

import type { SemanticScoresByUrl } from './intelligenceRanking';
import type { TimedEvidenceByUrl } from './discoveryEvidence';
import type { CoverageEntry, StoryGroupsResponse } from '../api/intelligence';

export const RANK_INPUTS_STORAGE_KEY = 'frirss_rankInputs';

/**
 * How old a persisted payload may be and still seed the first paint. The
 * ranking is about this week's articles, and the acquisitions replace the
 * inputs within seconds anyway; half a day is long enough that a morning open
 * starts from last night's ranking instead of an unsorted base order, and
 * short enough that yesterday's story clusters never shape today's list.
 */
export const RANK_INPUTS_TTL_MS = 12 * 60 * 60 * 1000;

/** The legacy order-replay key, removed on the next write. */
const LEGACY_ORDER_KEY = 'frirss_lastRankedOrder';

/** localStorage quota is ~5 MB; a payload this large means something is wrong. */
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;

const VERSION = 3;

export interface RankInputs {
  serverId: string;
  /** Channel set the publish ran with — a changed set needs a fresh fill. */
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

interface StoredRankInputs extends RankInputs {
  version: number;
  savedAt: number;
}

/** What `loadRankInputs` returns: the inputs plus the moment they were published. */
export interface LoadedRankInputs extends RankInputs {
  savedAt: number;
}

/**
 * Only a payload this recent may skip the epoch's fill: it is this session's
 * own last publish (a remount, a tab return), so publishing it immediately
 * cannot hide new data. An older payload seeds the first paint but still lets
 * the epoch's fill apply the refreshed inputs — the reader sees a correct
 * order from the first frame and, if anything moved, one adjustment when the
 * fill lands.
 */
export const RANK_INPUTS_FAST_PUBLISH_MS = 10 * 60 * 1000;

type ReadStorage = Pick<Storage, 'getItem'>;
type WriteStorage = Pick<Storage, 'setItem'> & Partial<Pick<Storage, 'removeItem'>>;

const defaultRead = (): ReadStorage | undefined =>
  typeof localStorage === 'undefined' ? undefined : localStorage;
const defaultWrite = (): WriteStorage | undefined =>
  typeof localStorage === 'undefined' ? undefined : localStorage;

/**
 * The persisted inputs, or null when they are missing, from another server,
 * older than the TTL, from a future clock, or malformed. Never throws.
 */
export function loadRankInputs(
  serverId: string,
  now: number = Date.now(),
  storage: ReadStorage | undefined = defaultRead(),
): LoadedRankInputs | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(RANK_INPUTS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredRankInputs> | null;
    if (!parsed
      || parsed.version !== VERSION
      || typeof parsed.serverId !== 'string'
      || typeof parsed.savedAt !== 'number'
      || typeof parsed.semantic !== 'boolean'
      || typeof parsed.sourcesKey !== 'string'
      || typeof parsed.stories !== 'boolean'
      || typeof parsed.evidence !== 'object' || parsed.evidence === null
      || typeof parsed.scores !== 'object' || parsed.scores === null
      || typeof parsed.coverage !== 'object' || parsed.coverage === null) {
      return null;
    }
    if (parsed.serverId !== serverId) return null;
    // A timestamp far in the future means a clock change: distrust it rather
    // than seeding from a payload that never ages.
    if (parsed.savedAt > now + 60_000) return null;
    if (now - parsed.savedAt >= RANK_INPUTS_TTL_MS) return null;
    return {
      serverId: parsed.serverId,
      semantic: parsed.semantic,
      sourcesKey: parsed.sourcesKey,
      stories: parsed.stories,
      evidence: parsed.evidence as TimedEvidenceByUrl,
      scores: parsed.scores as SemanticScoresByUrl,
      coverage: parsed.coverage as Record<string, CoverageEntry>,
      storiesData: (parsed.storiesData ?? null) as StoryGroupsResponse | null,
      savedAt: parsed.savedAt,
    };
  } catch {
    return null;
  }
}

/** Persists the published inputs. Never throws (quota, privacy mode). */
export function saveRankInputs(
  inputs: RankInputs,
  storage: WriteStorage | undefined = defaultWrite(),
  now: number = Date.now(),
): void {
  if (!storage) return;
  try {
    const payload: StoredRankInputs = { version: VERSION, savedAt: now, ...inputs };
    const serialized = JSON.stringify(payload);
    if (serialized.length > MAX_PAYLOAD_BYTES) return;
    storage.setItem(RANK_INPUTS_STORAGE_KEY, serialized);
    // The order replay is gone; drop the old payload so it never leaks back.
    storage.removeItem?.(LEGACY_ORDER_KEY);
  } catch {
    // Quota or privacy mode: the next load simply ranks from fresh inputs.
  }
}

/**
 * Whether the persisted inputs can stand in for a full fill of the given
 * channels: same enabled set (a slider or a source toggle must refetch), and
 * every enabled channel actually has data.
 */
export function coversEpoch(inputs: RankInputs, channels: EpochChannels): boolean {
  if (inputs.semantic !== channels.semantic) return false;
  if (inputs.sourcesKey !== channels.sourcesKey) return false;
  if (inputs.stories !== channels.stories) return false;
  if (channels.semantic && Object.keys(inputs.scores).length === 0) return false;
  if (channels.sourcesKey && Object.keys(inputs.evidence).length === 0) return false;
  if (channels.stories && inputs.storiesData === null) return false;
  return true;
}
