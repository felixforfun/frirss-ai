import { createHash } from 'node:crypto';
import {
  TAU_STORY,
  TAU_DUP,
  clusterByAverageLinkage,
  detectWireMarker,
} from './consensus.js';
import { embeddingCacheKey, embeddingText } from './semanticScoring.js';
import { resolveEmbeddingProvider } from './semanticEmbeddings.js';
import { semanticEmbeddingsFor } from './semanticEmbeddingService.js';

// ═══════════════════════════════════════════════════════════════════════
// Story grouping (evaluation/story-grouping-spec.md).
//
// Clusters articles that cover the same story using FULL-TEXT embeddings
// (prep v2: clean(title) + "\n" + clean(content) capped at 5000 chars) at
// TAU_STORY = 0.79, calibrated on 47 owner-labeled full-text pairs
// (evaluation recalibration, commit e3e1f14). Unlike the 200-char coverage
// signal, the display contract is cross-publisher: a cluster is shown as
// one story row only when it spans at least two independent editorial
// origins — same-publisher pairs (video pages, updates) stay separate rows.
//
// Rules that came out of the December 2026 validation:
//  - Techmeme items never enter text clustering (their boilerplate alone
//    exceeds tau). They join a story only through the resolved canonical
//    target URL and are never selected as the canonical article.
//  - Link feeds (Hacker News, Pinboard) attribute their own host as
//    publisher; the publisher is re-derived from the article's target URL.
//  - Liveblogs are clustered with their story but never win canonical
//    selection (their text keeps growing, which would drift the cached
//    embedding and trigger re-embeds).
//  - The second merge pass (0.70–0.79 band) was REJECTED: owner labels
//    showed 11 related vs 0 same-story pairs there. News, analysis and
//    liveblogs of one story stay deliberately separate.
//
// The ranking-side 200-char path (prep v1, SEMANTIC_PREP_VERSION) is
// untouched; story vectors live under their own prep_version so neither
// generation can reuse the other's vectors.
// ═══════════════════════════════════════════════════════════════════════

/**
 * Preprocessing generation for story-grouping texts. Independent of the
 * ranking-side SEMANTIC_PREP_VERSION: the two preps produce different texts
 * (200-char summaries vs 5000-char full content), so their vectors must
 * never share cache rows. Bump ONLY when this module's text prep changes.
 */
export const STORY_PREP_VERSION = 2;

/** Complete cohort results are reused for five minutes, like coverage. */
const STORY_CACHE_TTL_MS = 5 * 60_000;

/**
 * Full-text vectors are ~25× larger than the 200-char ranking texts.
 * OpenRouter's /embeddings endpoint rejects requests above roughly 6–7k
 * tokens with an immediate (fake) 429 "engine overloaded", and provider
 * ordering is ignored on that endpoint — so the request must stay small.
 * The validated ceiling is 4 texts × 5000 chars ≈ 3,600 tokens per call
 * (bge-m3 averages ≈0.18 tokens/char on DE/EN news). The caller loops.
 */
const STORY_MAX_EMBEDS_PER_REQUEST = 4;

/** Embedding waves per request; the client polls while `missing` is non-empty.
 *  Six waves ≈ 24 full texts ≈ 10–20 s of provider calls — comfortably inside
 *  the client's 60 s request timeout even on a slow provider. */
const STORY_MAX_WAVES_PER_REQUEST = 6;

/** Abort the wave loop when the provider looks unhealthy (nothing lands). */
const STORY_MAX_CONSECUTIVE_FAILURES = 8;

/**
 * Same-publisher attachment: an article whose full text averages ≥ 0.70
 * against an ALREADY-DISPLAYED cross-publisher story, and whose publisher is
 * already represented in that story, joins its member list (fold-out only).
 *
 * The December 2026 calibration rejected a merge pass in the 0.70–0.79 band
 * for DISPLAY decisions: owner-labeled pairs there were 11 related vs 0
 * same-story, so merging across publishers would fabricate story rows. This
 * pass deliberately does NOT make that decision — the cross-publisher
 * grouping already happened at TAU_STORY, and a same-publisher member adds
 * no origin and can never win canonical selection. It only keeps an outlet's
 * obvious follow-up dispatch (measured: 0.749/0.755 against the Belgrad
 * explosion trio) out of the list as a near-duplicate row.
 */
const STORY_ATTACH_TAU = 0.70;

/**
 * Mutual-best-match floor for the same closed band: two singleton articles
 * that are EACH OTHER's most-similar editorial neighbour merge at ≥ 0.70
 * even below TAU_STORY. The December 2026 labels rejected raw merges in the
 * 0.70–0.79 band (11 related vs 0 same-story across publishers), but those
 * pairs were similarity matches, not mutual tops — a related article's
 * closest neighbour is usually its true story's member, not the other
 * related piece. Measured live miss this recovers: TechXplore /
 * Foreign Policy on the passport-database hack at 0.753, mutual tops.
 */
const STORY_MBM_TAU = 0.70;

/** Aggressive aggregator demotion is intentionally NOT applied (Slashdot
 *  legitimately beat Ars Technica on completeness in validation); length
 *  and wire rules carry the choice instead. */
const CANONICAL_WIRE_BONUS = 400;
const CANONICAL_LIVEBLOG_PENALTY = 500;
const CANONICAL_LENGTH_DIVISOR = 50;

export interface StoryArticle {
  url: string;
  /** Resolved Techmeme target (publisher URL) when known; empty otherwise. */
  canonicalUrl?: string;
  title: string;
  /** Full text as delivered by FreshRSS; the server cleans and caps it. */
  content: string;
  /** Client-computed feed publisher (`host:domain` or `feed:<id>`). */
  publisher: string;
  published: number;
}

export interface StoryGroup {
  clusterId: string;
  /** URL of the canonical article (never Techmeme, never a liveblog). */
  canonical: string;
  /** All member URLs including the canonical, in no guaranteed order. */
  members: string[];
  origins: number;
  publishers: string[];
  wire: boolean;
}

export interface StoryGroupsResult {
  status: 'ok' | 'partial' | 'provider-unavailable';
  /** Displayable groups only: clusters spanning ≥ 2 editorial origins. */
  groups: StoryGroup[];
  missing: string[];
  provider: 'openrouter' | 'ollama' | null;
}

interface MemberMeta {
  url: string;
  identity: string;
  publisher: string;
  wire: boolean;
  techmeme: boolean;
  liveblog: boolean;
  contentChars: number;
  published: number;
}

/** Hosts whose feed items link elsewhere: the feed host is NOT the publisher. */
const LINK_FEED_HOSTS = new Set([
  'news.ycombinator.com',
  'hnrss.org',
  'pinboard.in',
  'www.pinboard.in',
  'feed.pinboard.in',
  'techmeme.com',
  'www.techmeme.com',
]);

function hostFromUrl(raw: string): string {
  try { return new URL(raw).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}

function isTechmemeUrl(raw: string): boolean {
  return /(^|\.)techmeme\.com$/.test(hostFromUrl(raw));
}

const LIVEBLOG_PATTERN = /live[\s-]?(blog|blogg|ticker)|liveblog/i;

/**
 * Publisher identity for grouping. Link feeds claim their own host; the
 * publisher is re-derived from the article's target URL instead. Format
 * matches the client: `host:<domain>` or `feed:<id>`.
 */
function effectivePublisher(publisher: string, identityUrl: string): string {
  const pubHost = publisher.startsWith('host:') ? publisher.slice(5) : '';
  if (!pubHost || LINK_FEED_HOSTS.has(pubHost)) {
    const target = hostFromUrl(identityUrl);
    if (target) return 'host:' + target;
  }
  return publisher || (identityUrl ? 'host:' + hostFromUrl(identityUrl) : 'feed:unknown');
}

function cohortHash(articles: StoryArticle[]): string {
  const canonical = [...articles]
    .map((article) => article.url + '\u001f' + String(article.published))
    .sort()
    .join('\u001e');
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Editorial origins for one cluster, with the story-grouping delta over
 * computeOrigins: Techmeme members are aggregators, not editorial
 * decisions, so they add zero origins (wire still adds one).
 *
 * `memberIndices` index into `members` (the full clustered list);
 * `similarityOf(a, b)` translates two such positions into the embedded
 * similarity matrix (Techmeme members have no vector → 0).
 */
function storyOrigins(
  members: MemberMeta[],
  memberIndices: number[],
  similarityOf: (a: number, b: number) => number,
): { origins: number; publishers: string[] } {
  const editorial = memberIndices.filter((index) => !members[index].wire && !members[index].techmeme);
  const wireMembers = memberIndices.filter((index) => members[index].wire && !members[index].techmeme);

  const parent = new Map<string, string>();
  const find = (publisher: string): string => {
    let root = publisher;
    while (parent.get(root) !== root) root = parent.get(root) ?? root;
    return root;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (const index of editorial) {
    const publisher = members[index].publisher;
    if (!parent.has(publisher)) parent.set(publisher, publisher);
  }
  // Collapse cross-publisher duplicate copies (tau_dup pairs).
  for (let x = 0; x < editorial.length; x++) {
    for (let y = x + 1; y < editorial.length; y++) {
      const ix = editorial[x];
      const iy = editorial[y];
      const publisherX = members[ix].publisher;
      const publisherY = members[iy].publisher;
      if (publisherX !== publisherY && similarityOf(ix, iy) >= TAU_DUP) union(publisherX, publisherY);
    }
  }
  const distinctPublishers = new Set(editorial.map((index) => find(members[index].publisher)));
  const origins = distinctPublishers.size + (wireMembers.length ? 1 : 0);
  const publishers = [...new Set(memberIndices.map((index) => members[index].publisher))].sort();
  return { origins, publishers };
}

/**
 * Canonical pick per cluster. Techmeme is excluded by rule; liveblogs are
 * demoted; a wire dispatch is preferred; fuller text wins over stubs (the
 * Slashdot-vs-Ars validation case); ties break toward the earlier
 * publication (the original before its copies).
 */
function pickCanonical(
  members: MemberMeta[],
  memberIndices: number[],
): number {
  let best = -1;
  let bestScore = -Infinity;
  let bestPublished = Infinity;
  for (const index of memberIndices) {
    const meta = members[index];
    if (meta.techmeme) continue;
    let score = 0;
    if (meta.wire) score += CANONICAL_WIRE_BONUS;
    if (meta.liveblog) score -= CANONICAL_LIVEBLOG_PENALTY;
    score += Math.min(meta.contentChars, 20_000) / CANONICAL_LENGTH_DIVISOR;
    if (score > bestScore
      || (score === bestScore && meta.published < bestPublished)) {
      best = index;
      bestScore = score;
      bestPublished = meta.published;
    }
  }
  // Degenerate all-Techmeme cluster: no canonical article exists; callers
  // must not render it as a story row (this is filtered out below).
  return best;
}

const storyCache = new Map<string, { expiresAt: number; result: StoryGroupsResult }>();

/**
 * Story groups for one request cohort. Embeddings run in token-capped
 * waves (≤ 4 full texts per provider call); `missing` lists the articles
 * whose vectors are still pending so the client polls. Complete results
 * are cached for five minutes keyed by the cohort (sorted urls + times).
 */
export async function computeStoryGroups(articles: StoryArticle[]): Promise<StoryGroupsResult> {
  const now = Date.now();
  const hash = cohortHash(articles);
  const cached = storyCache.get(hash);
  if (cached && cached.expiresAt > now) return cached.result;

  const provider = resolveEmbeddingProvider();
  if (!provider) {
    return { status: 'provider-unavailable', groups: [], missing: articles.map((article) => article.url), provider: null };
  }

  // Resolve identities and member metadata once. Techmeme items without a
  // resolved target cannot be attached to any story and stay singletons.
  const metas: MemberMeta[] = [];
  const techmemeByIdentity = new Map<string, MemberMeta[]>();
  for (const article of articles) {
    const techmeme = isTechmemeUrl(article.url) || isTechmemeUrl(article.canonicalUrl ?? '');
    const resolvedTarget = article.canonicalUrl && !isTechmemeUrl(article.canonicalUrl) ? article.canonicalUrl : '';
    // An unresolvable Techmeme permalink keeps its own identity (it can
    // never match an editorial article) but is excluded from clustering.
    const identity = techmeme && resolvedTarget ? resolvedTarget : article.url;
    const meta: MemberMeta = {
      url: article.url,
      identity,
      publisher: effectivePublisher(article.publisher, identity),
      wire: detectWireMarker(article.title, article.content),
      techmeme,
      liveblog: LIVEBLOG_PATTERN.test(article.title),
      contentChars: article.content.length,
      published: article.published,
    };
    metas.push(meta);
    if (techmeme) {
      const bucket = techmemeByIdentity.get(identity) ?? [];
      bucket.push(meta);
      techmemeByIdentity.set(identity, bucket);
    }
  }

  // Cluster the editorial pool: everything except Techmeme items, deduped
  // by identity URL (a resolved Techmeme target and the publisher's own
  // article are one member; the Techmeme item attaches separately).
  const clustered: MemberMeta[] = [];
  const seenIdentity = new Set<string>();
  for (const meta of metas) {
    if (meta.techmeme) continue;
    if (seenIdentity.has(meta.identity)) continue;
    seenIdentity.add(meta.identity);
    clustered.push(meta);
  }

  // Prep v2: clean(title) + "\n" + clean(full content), capped at 5000
  // chars — exactly the validated December cohort pipeline.
  const jobs = clustered.map((meta) => {
    const article = articles.find((candidate) => candidate.url === meta.url)!;
    const text = embeddingText(article.title, article.content);
    return { meta, text, key: embeddingCacheKey(provider.model, text) };
  });

  const vectorByKey = new Map<string, number[]>();
  let pendingJobs = [...jobs];
  let consecutiveFailures = 0;
  for (let wave = 0; wave < STORY_MAX_WAVES_PER_REQUEST && pendingJobs.length; wave++) {
    const result = await semanticEmbeddingsFor(provider, pendingJobs, STORY_MAX_EMBEDS_PER_REQUEST, STORY_PREP_VERSION);
    for (const entry of result.vectors) vectorByKey.set(entry.key, entry.vector);
    consecutiveFailures = result.vectors.length ? 0 : consecutiveFailures + result.failures;
    if (consecutiveFailures >= STORY_MAX_CONSECUTIVE_FAILURES) break;
    pendingJobs = pendingJobs.filter((job) => !vectorByKey.has(job.key));
  }
  const missing = pendingJobs.map((job) => job.meta.url);

  // Cluster only fully-embedded subsets — same contract as coverage: a
  // cohort with gaps must not split one story across a partial matrix.
  const embedded = jobs.filter((job) => vectorByKey.has(job.key));
  const similarity: number[][] = embedded.map(() => new Array<number>(embedded.length).fill(0));
  for (let i = 0; i < embedded.length; i++) {
    const vi = vectorByKey.get(embedded[i].key)!;
    for (let j = i + 1; j < embedded.length; j++) {
      const vj = vectorByKey.get(embedded[j].key)!;
      let dot = 0;
      for (let k = 0; k < Math.min(vi.length, vj.length); k++) dot += vi[k] * vj[k];
      similarity[i][j] = dot;
      similarity[j][i] = dot;
    }
  }
  const clusterIndex = clusterByAverageLinkage(similarity, TAU_STORY);

  // Mutual-best-match merge for the closed band (see STORY_MBM_TAU): two
  // SINGLETON articles that are each other's most-similar neighbour merge
  // even below TAU_STORY. Mutual best-match is a much stricter signal than
  // raw similarity — related-but-different articles usually both have their
  // true story cluster scoring higher — so the 0.70–0.79 band stays closed
  // for raw merges while genuine two-outlet pairs (the December calibration's
  // known miss class, e.g. TechXplore/Foreign Policy at 0.753) come through.
  // Mutual pairs are disjoint by construction (each member has one top),
  // so the merges are independent; the singleton requirement keeps a pair
  // from bridging two clusters the average linkage already grouped.
  const topMatch = new Array<number>(embedded.length).fill(-1);
  for (let i = 0; i < embedded.length; i++) {
    let best = -1;
    let bestSim = 0;
    for (let j = 0; j < embedded.length; j++) {
      if (j !== i && similarity[i][j] > bestSim) { bestSim = similarity[i][j]; best = j; }
    }
    topMatch[i] = best;
  }
  const clusterSizes = new Map<number, number>();
  clusterIndex.forEach((cluster) => clusterSizes.set(cluster, (clusterSizes.get(cluster) ?? 0) + 1));
  for (let i = 0; i < embedded.length; i++) {
    const j = topMatch[i];
    if (j < 0 || topMatch[j] !== i || similarity[i][j] < STORY_MBM_TAU) continue;
    if (clusterIndex[i] === clusterIndex[j]) continue;
    if ((clusterSizes.get(clusterIndex[i]) ?? 1) > 1 || (clusterSizes.get(clusterIndex[j]) ?? 1) > 1) continue;
    clusterIndex[j] = clusterIndex[i];
  }

  const clusterMembers = new Map<number, number[]>();
  embedded.forEach((_, index) => {
    const members = clusterMembers.get(clusterIndex[index]) ?? [];
    members.push(index);
    clusterMembers.set(clusterIndex[index], members);
  });

  // Translate cluster indices (embedded space) back to clustered positions.
  const embeddedIndexByPosition = new Map<number, number>();
  embedded.forEach((job, index) => {
    const position = clustered.indexOf(job.meta);
    if (position >= 0) embeddedIndexByPosition.set(position, index);
  });
  const similarityOf = (positionA: number, positionB: number): number => {
    const indexA = embeddedIndexByPosition.get(positionA);
    const indexB = embeddedIndexByPosition.get(positionB);
    if (indexA === undefined || indexB === undefined) return 0;
    return similarity[indexA][indexB] ?? 0;
  };

  const groups: StoryGroup[] = [];
  const displayedClusters: Array<{ metaIndices: number[]; group: StoryGroup }> = [];
  const displayedPositions = new Set<number>();
  for (const [, indices] of clusterMembers) {
    // Cluster indices are embedded-space; convert to clustered positions.
    const metaIndices = indices
      .map((embeddedIndex) => embeddedIndexByPosition.get(embeddedIndex) ?? -1)
      .filter((position) => position >= 0);

    // Attach Techmeme items whose resolved target sits in this cluster.
    const attachedTechmeme: MemberMeta[] = [];
    for (const position of metaIndices) {
      const identity = clustered[position].identity;
      for (const item of techmemeByIdentity.get(identity) ?? []) {
        if (!attachedTechmeme.includes(item)) attachedTechmeme.push(item);
      }
    }

    const { origins } = storyOrigins(clustered, metaIndices, similarityOf);

    // Display contract: only cross-publisher stories collapse into one row.
    if (origins < 2) continue;

    const canonicalPosition = pickCanonical(clustered, metaIndices);
    if (canonicalPosition < 0) continue; // all-Techmeme: never a story row

    const clusterMeta = metaIndices.map((position) => clustered[position]);
    const members = clusterMeta.map((meta) => meta.url);
    for (const item of attachedTechmeme) members.push(item.url);
    const publishers = [...new Set([...clusterMeta, ...attachedTechmeme].map((meta) => meta.publisher))].sort();

    const clusterId = 'story-' + createHash('sha256')
      .update(members.map((url) => url).sort().join('\u001e'))
      .digest('hex').slice(0, 12);
    const group: StoryGroup = {
      clusterId,
      canonical: clustered[canonicalPosition].url,
      members,
      origins,
      publishers,
      wire: clusterMeta.some((meta) => meta.wire),
    };
    groups.push(group);
    displayedClusters.push({ metaIndices, group });
    for (const position of metaIndices) displayedPositions.add(position);
  }

  // Same-publisher attachment pass: an undisplayed article (its own cluster
  // fell below TAU_STORY or lacked origins) whose publisher is already part
  // of a displayed story and whose text averages ≥ STORY_ATTACH_TAU against
  // that story's members joins the fold-out. It never changes origins, the
  // publisher set, the canonical pick, or the wire flag — the row's story
  // decision stands; the article just stops appearing as a near-duplicate.
  // Candidates need a vector (an unembedded similarity reads as 0). When a
  // candidate matches several stories, the strongest average wins.
  for (const [position, meta] of clustered.entries()) {
    if (displayedPositions.has(position)) continue;
    let best: { avg: number; cluster: (typeof displayedClusters)[number] } | null = null;
    for (const cluster of displayedClusters) {
      if (!cluster.metaIndices.some((member) => clustered[member].publisher === meta.publisher)) continue;
      const avg = cluster.metaIndices.reduce((sum, member) => sum + similarityOf(position, member), 0)
        / cluster.metaIndices.length;
      if (avg >= STORY_ATTACH_TAU && (!best || avg > best.avg)) best = { avg, cluster };
    }
    if (best) {
      best.cluster.group.members.push(meta.url);
      displayedPositions.add(position);
    }
  }

  const result: StoryGroupsResult = {
    status: missing.length ? 'partial' : 'ok',
    groups,
    missing,
    provider: provider.id,
  };
  if (!missing.length) {
    storyCache.set(hash, { expiresAt: now + STORY_CACHE_TTL_MS, result });
    // Keep the cache bounded: at most 8 cohorts.
    while (storyCache.size > 8) {
      const oldest = [...storyCache.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt)[0];
      if (!oldest) break;
      storyCache.delete(oldest[0]);
    }
  }
  return result;
}

/** Test hook: clear the five-minute cohort cache. */
export function resetStoryGroupsCache(): void {
  storyCache.clear();
}
