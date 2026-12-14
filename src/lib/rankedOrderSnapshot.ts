/**
 * The last published ranked order — persisted so a remount (the reader pane
 * replacing the list in the 2-pane / grid layouts, a view switch, a fresh
 * tab) can first-paint the order the reader was last looking at instead of
 * an un-personalized base order that the epoch's publish then re-sorts.
 *
 * v2 (Dec 2026) adds `savedAt` and a replay TTL. Before it, the snapshot was
 * replayed whenever algorithm and weights matched, however old it was: a
 * snapshot from yesterday, hydrated against today's unread set (yesterday's
 * high-rankers kept, today's arrivals trailing), is exactly the "unsorted"
 * first paint the reader reported on 2026-12-14. The order is now an
 * *ordering hint for this visit*, not a permanent state: replay it only
 * within a short window — long enough to cover back-from-article and view
 * switches, short enough that a new visit ranks the live pool instead.
 *
 * Written at every epoch publish; read once per mount.
 */

export const RANKED_ORDER_STORAGE_KEY = 'frirss_lastRankedOrder';

/** localStorage holds strings; ~600 identities keep the payload well under the quota. */
export const RANKED_ORDER_MAX_KEYS = 600;

/**
 * Replay window. Back-from-article and view switches happen within seconds;
 * an app re-opened after this long gets a fresh rank of the pool it actually
 * has, then the epoch's publish applies the evidence.
 */
export const RANKED_ORDER_REPLAY_TTL_MS = 15 * 60 * 1000;

export interface PersistedRankedOrder {
  version: 2;
  algorithm: string;
  /** JSON of the ranking weights at publish time; a changed shape invalidates the order. */
  weightsKey: string;
  /** Epoch publish time (ms since epoch). */
  savedAt: number;
  keys: string[];
}

type StorageLike = Pick<Storage, 'getItem'>;

/**
 * Returns the snapshot only when it is still a valid hint for right now:
 * version 2, replay window respected, clock sane, shape valid. Everything
 * else (legacy v1 entries, stale snapshots, quota errors) yields null and
 * the list ranks the live pool.
 */
export function loadRankedOrderSnapshot(
  storage: StorageLike | undefined = typeof localStorage === 'undefined' ? undefined : localStorage,
  now: number = Date.now(),
): PersistedRankedOrder | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(RANKED_ORDER_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedRankedOrder> | null;
    if (!parsed
      || parsed.version !== 2
      || typeof parsed.algorithm !== 'string'
      || typeof parsed.weightsKey !== 'string'
      || typeof parsed.savedAt !== 'number'
      || !Array.isArray(parsed.keys)) {
      return null;
    }
    // A timestamp far in the future means a clock change: distrust it
    // rather than replaying an order indefinitely.
    if (parsed.savedAt > now + 60_000) return null;
    if (now - parsed.savedAt >= RANKED_ORDER_REPLAY_TTL_MS) return null;
    return parsed as PersistedRankedOrder;
  } catch {
    return null;
  }
}

/** Persists the order together with the moment it was published. Never throws. */
export function saveRankedOrderSnapshot(
  snapshot: Pick<PersistedRankedOrder, 'algorithm' | 'weightsKey' | 'keys'>,
  storage: Pick<Storage, 'setItem'> | undefined = typeof localStorage === 'undefined' ? undefined : localStorage,
  now: number = Date.now(),
): void {
  if (!storage) return;
  const payload: PersistedRankedOrder = { version: 2, savedAt: now, ...snapshot };
  try {
    storage.setItem(RANKED_ORDER_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Quota or privacy mode: the freeze-frame is simply unavailable next mount.
  }
}
