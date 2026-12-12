# Story grouping — validated design and implementation spec

**Date:** 2026-12-11 · **Status:** validated on production data, **not implemented** ·
**Rollout target:** `frirss-testing` first, production only after validation.

Companion documents: `evaluation/consensus-calibration-report.md` (tau derivation,
2026-11-02, N=51 owner-labeled pairs, 200-char text path) and
`agents/troubleshooting/openrouter-embeddings-429-request-token-limit.md`
(homelab repo; the embeddings 429 root cause).

## Goal

Group the articles in the Interesting view that cover the same story into one
representative row (with a publisher-origin count and expandable members), and
pick a sensible canonical article per story. The clustering itself already
ships as a ranking signal: `server/consensus.ts` clusters by average linkage at
`TAU_STORY = 0.79`, computes origins, and stores `clusterId` per article — the
client consumes only origins/boost today; grouping is a **display** layer on
top, not a new algorithm.

## What production data says (293 most recent articles, 2026-12-11)

Two passes over the live cohort, identical articles:

- **Pass A — the production text path** (compat title + tag-stripped 200-char
  client summary, `prep_version = 1`): 4 clusters, **1** with origins ≥ 2
  (Israel Machtwechsel: moderndiplomacy + NZZ). Also one WELT video-page
  boilerplate mega-cluster merging 6 unrelated WELT articles.
- **Pass B — full article text capped at 5,000 chars** (new prep): 15 clusters,
  **7** with origins ≥ 2, **zero false cross-publisher merges**:

| Story | Origins | Members | Canonical (demo rule) |
|---|---|---|---|
| Nvidia "retain ownership" anti-smuggling pledge | **4** | The Register, Slashdot, The Verge, **NZZ (German)** | NZZ |
| Israel Machtwechsel (Eisenkot) | **3** | FAZ liveblog, moderndiplomacy, NZZ | FAZ liveblog ⚠ liveblog |
| GitHub Sponsors fee bug | **2** | blog post (via pinboard), Slashdot | the blog |
| Rushdie attacker sentenced | **2** | FAZ, WELT | WELT |
| NIH "Havana syndrome" research manipulated | **2** | Slashdot, Ars Technica | Slashdot ⚠ copy beat original |
| Don McLean died | **2** | WELT ×2, FAZ | WELT |
| Eisenkot/Gaza analysis | **2** | The Conversation, Foreign Policy | Foreign Policy |

Owner spot-checks (stories seen multiple times in the reader): Cloudflare
1.1.1.1 Belgium groups cleanly at full text (Register/TorrentFreak/Reclaim/
Cloudflare blog all ≥ 0.91; the related-but-different October France story
correctly stays out). Claude Duet (heise DE ↔ Techmeme permalink) does **not**
merge even at full text (0.70) — but the Techmeme side of that pair is
permalink boilerplate, so the language question needs recalibration labels,
not a verdict. Eisenkot/Netanyahu coverage splits into **three** partial
groups at 0.79 plus scattered singles.

## Design decisions

1. **Full-text prep for grouping, `prep_version = 2`.** Server-side text:
   `compat title + full content capped at 5,000 chars` (the server has the
   content; no client round-trip needed). The 200-char path stays untouched
   for ranking. Cache keys include `prep_version`, so nothing collides.
2. **Token-capped embedding batches (hard rule, see troubleshooting doc).**
   OpenRouter's embeddings route rejects requests over ~6–7k tokens with a
   misleading 429 "engine overloaded". Cap at ≤ ~4,500 estimated tokens:
   e.g. max 4 texts × 5,000 chars (~3,600 tokens). Do not use
   `provider.order` routing — it is ignored on `/embeddings`.
3. **`TAU_STORY = 0.79` is validated for display on full text** — 7 correct
   cross-publisher stories, no false cross-publisher merges, the WELT
   boilerplate mega-cluster disappears, and the related-but-different France
   Cloudflare story stays out. Recalibrate before shipping anyway (below).
4. **Over-splitting is the new failure mode.** The day's biggest story forms
   3 groups plus singles at 0.79. Options: (a) ship v1 accepting over-split
   (visible, benign); (b) second-level story-merge pass at ~0.72–0.75.
   **Open decision** — needs labels from the recalibration round.
5. **Techmeme items are excluded from text clustering.** Four unrelated
   Techmeme permalinks merged at 0.80–0.81 (identical 6,638-char page
   chrome). Techmeme items join a story only via the existing
   permalink→canonical-URL resolution (target article's identity), and are
   **never the canonical article** (owner rule).
6. **Canonical selection:** highest rank score, then wire dispatch preferred
   (`detectWireMarker`), aggregator/Techmeme demoted, **liveblogs demoted**
   (they win "longest text" otherwise), prefer the original over an
   aggregator's copy (Slashdot beat Ars Technica on length today).
7. **Dedupe by URL before clustering** (the cohort contained 6 duplicate
   NZZ rows; identical-URL rows merge at sim 1.0).
8. **Link-feed publisher attribution must be fixed first** — HN/pinboard
   feeds attribute their own host as publisher (the Cloudflare blog post
   showed as `news.ycombinator.com`), which corrupts origins counts and
   canonical choice.
9. **UI:** one representative row per story cluster, origins count badge,
   expandable member list. Grouping operates on the reader's actual pool
   (unread + per-feed cap), not raw recency — chatty feeds crowd real
   stories out of any "most recent N" window.

## Recalibration before shipping (owner question #4)

The 0.79 threshold was derived on the 200-char path (N=51 pairs). Full-text
similarities shift upward for true stories, so re-derive before the UI ships:

1. **Census:** run the full-text clustering over the current pool; collect
   pairwise similarities within candidate clusters.
2. **Stratified sampling** across similarity bins — the 0.60–0.79 band is the
   decision region — with explicit oversampling of: cross-language pairs
   (DE↔EN), same-publisher boilerplate pairs (WELT video pages), wire-copy
   pairs, and Techmeme permalink pairs (expected label: *different*, feeds
   rule 5).
3. **Label** in `evaluation/consensus-pairs-review.html` (localStorage tool;
   labels: same-story / related / different, plus duplicate/wire notes).
4. **Derive the trade-off table** for two different uses:
   - *origins boost* (ranking): publisher-collapsed errors are invisible, so
     same-publisher merges don't matter — the current tau logic stands.
   - *display grouping*: every merge error hides an article, so the
     operating point should be chosen on cross-publisher precision/recall
     with recall weighted higher, since over-split rows are merely
     duplicated-looking while false merges silently hide coverage.
5. **Repeat whenever prep changes** (boilerplate stripping, text-cap changes,
   model change — a model change invalidates the entire calibration).

## Recalibration result (2026-12-11 round, labels by owner)

Done per the procedure above. Sample: 47 full-text pairs from the 293-article
cohort (`consensus-pairs-review-fulltext-2026-12-11.html`, data in
`pairs-fulltext-2026-12-11.json`, sampling script `pair-sample-fulltext.mjs`,
labels in `pairs-fulltext-labels-2026-12-11.json`); 46 labeled, oversampling
cross-language (18), same-host (31), wire-flagged (11) pairs.

**Verdict: `TAU_STORY = 0.79` is confirmed for full-text display grouping.**
Non-Techmeme pairs above 0.79: 9 same-story, 1 related (0.792 — two opinion
pieces on the same NSA/PQC news event). Same-story minimum above 0.79:
0.7965 (moderndiplomacy ↔ FAZ Nahost liveblog, DE↔EN). tau = 0.795 would
remove the single false positive, but that overfits one pair — average-linkage
gates merges on the group sim, which softens single-pair noise. Keep 0.79.

Further findings:

- **Techmeme exclusion rule validated hard:** all 13 Techmeme-involved pairs
  labeled *different* (max 0.8068 — two unrelated Techmeme permalink pages
  score above the current tau on boilerplate alone).
- **Second-level merge pass (over-split fix): REJECTED.** In the 0.70–0.79
  band the owner labeled 11 *related* vs 0 *same-story* (non-Techmeme). A
  merge pass at 0.72–0.75 would only create false merges: the band is where
  news vs analysis vs liveblog angle differences live, and the owner wants
  those kept apart. The Eisenkot "over-split" from the December run is the
  intended taxonomy, not a bug. Ship v1 without a second pass.
- **Same-publisher attachment pass (approved 2026-12-12):** after a story is
  already DISPLAYED (cross-publisher, origins ≥ 2, merged at tau), an
  undisplayed article whose publisher is already represented in that story
  and whose full text averages ≥ 0.70 against the story's members joins the
  member list — fold-out only. It never changes origins, publishers,
  canonical, or the wire flag, so the calibrated cross-publisher decision
  region (0.70–0.79 stays *different* across publishers) is untouched.
  Motivated by the live Belgrad case: a second WELT dispatch measured
  0.749/0.755 against the NZZ/FAZ trio and appeared as a near-duplicate row.
- **Mutual-best-match merge (approved 2026-12-12):** two SINGLETON articles
  that are each other's most-similar editorial neighbour merge at ≥ 0.70
  even below tau. The 0.70–0.79 rejection stands for raw similarity merges;
  mutual tops are a stricter signal because a related-but-different
  article's nearest neighbour is normally its own story's member. Recovered
  live miss: TechXplore / Foreign Policy on the passport-database hack
  (0.753, mutual tops, originally two separate rows).
- **Liveblog caution (owner, 2026-12-11):** liveblogs cover a story as it
  develops — they merge into the story (FAZ Nahost liveblog: same-story at
  0.8832 and 0.7965) but their text updates continuously, so their embedding
  drifts; they must never win canonical selection (demotion rule stands).
- Same-host politics pairs (WELT 0.7709/0.7592, heise 0.6927) label
  *different* — same-publisher ≠ same story; the 0.60–0.79 band remains a
  true decision region.
- Genre note: the one low-sim same-story label (0.6046) is a roundup piece
  ("Torfestival in der Europa League") vs the specific match report —
  roundups can legitimately sit far from their member stories.

## Rollout

1. Ship `frirss-testing` first: prep v2 service + grouping endpoint + UI
   behind the testing container; the committed embedding-cache retention
   change (365 days, hourly purge, prep-version purge — commit `91857ba`)
   rides along.
2. Validate on the testing container for several days (origins sanity,
   canonical sanity, no provider storms — batches are small).
3. Recalibration labels → **done 2026-12-11, tau 0.79 confirmed, no
   second-level merge** (result above) → production.
4. Cost estimate: full-text embedding of a 300-article cohort ≈ 1.3M tokens
   ≈ **$0.013** per cohort pass (cached thereafter).

## Implementation deviations from this spec (2026-12-11, testing build)

- **"The server has the content" is wrong.** The server keeps no article
  store (frirss.db holds only users/sessions/servers/preferences plus
  signal caches; FreshRSS content lives behind the greader API). The
  pragmatic v1: the **client sends** `content` (as delivered by FreshRSS,
  truncated to 12,000 chars) alongside title/publisher/published — the same
  content it already sends to `/external-signals`. Everything else stays
  server-side: prep v2 (clean + 5,000-char cap), embedding, caching under
  `prep_version = 2`, clustering, Techmeme resolution, canonical rules.
  Caveat: greader content equals the true full text (`felix_entry.content`)
  except for feeds FreshRSS truncates; the app displays exactly this text,
  so clustering sees what the reader reads.
- **The demo's fullwidth-escaping compat title is dropped.** `embeddingText`
  already entity-decodes; the extra `&<>` fullwidth mapping added nothing to
  embedding quality. Prep v2 = `clean(title) + "\n" + clean(content)`,
  capped at 5,000 chars. Minor similarity deltas vs the December run are
  possible but bounded (3 characters of input).
- **Ranking-path isolation.** `SEMANTIC_PREP_VERSION` (200-char ranking
  prep) stays 1; story vectors live under the independent
  `STORY_PREP_VERSION = 2` cache generation. The retention purge only
  removes `prep_version < SEMANTIC_PREP_VERSION`, so prep-2 story rows are
  never garbage-collected by a ranking-side bump and vice versa.
- **Display contract (server-enforced):** only clusters with ≥ 2 editorial
  origins (distinct publishers; wire = +1, Techmeme = +0) are returned as
  groups. Same-publisher clusters stay separate rows, matching the
  owner-labeled operating point. Liveblogs: −500 canonical penalty; wire
  dispatch +400; length (chars/50, max +400) breaks ties; Techmeme excluded
  from canonical selection entirely.
- **Batching:** the embedding service now takes a per-call `prepVersion`
  and the story path loops provider calls at ≤ 4 texts per call
  (≈ 3,600 tokens — OpenRouter's `/embeddings` instantly fake-429s above
  ~6–7k tokens). Up to 12 waves per request; the client polls while
  `missing` is non-empty (10-minute budget). Cold-pool fill ≈ 300 texts ≈
  75 waves ≈ a few minutes, then cached for a year.
- **UI:** grouping applies to every list view (Interesting ranking and the
  plain lists, compact + standard list modes and the mobile swipe list);
  grid shows the canonical article without a story chip (v1). The story
  acquisition is its own effect, keyed on the displayed pool's cohort and
  independent of the external-signal stack — v1 initially wired it into
  the signals acquisition, which never fired for algorithms without
  signal sources, so no story rows appeared at all. Non-canonical members
  are collapsed into the story row; the ×N chip folds out member rows
  rendered as siblings outside the mobile swipe wrapper (member rows are
  tap-only, no swipe).
