import { create } from 'zustand';

// ── Rank epochs ────────────────────────────────────────────────────────
// The ranked list is computed once per epoch and stays frozen while the
// reader is looking at it. Every action taken during an epoch (votes, plus
// score/evidence/story data arriving from the background polls) is
// collected and applied at the NEXT epoch boundary, so the list never
// rearranges under the reader's thumb.
//
// Epoch boundaries:
// - the app is left or backgrounded (visibilitychange), and the moment it
//   comes back — pending votes flush, the next sort reflects them;
// - a manual refresh (sidebar button) — the reader explicitly asked for a
//   new sort;
// - entering the Interesting view / changing the algorithm or weights —
//   those flows re-rank through their own dependencies anyway.
//
// While an epoch's initial fill is still running (scores, evidence, story
// rows arriving for the first time), data applies immediately as today:
// freezing a half-built list would strand the reader mid-fill. Once the
// fill settles, everything defers to the next boundary.

interface RankEpochState {
  epoch: number;
  bump: () => void;
}

export const useRankEpochStore = create<RankEpochState>((set) => ({
  epoch: 0,
  bump: () => set((state) => ({ epoch: state.epoch + 1 })),
}));
