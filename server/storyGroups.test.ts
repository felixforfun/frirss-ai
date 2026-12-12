import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';

// Mocks must be declared before importing storyGroups.js.
vi.mock('./semanticEmbeddings.js', () => ({
  resolveEmbeddingProvider: vi.fn(),
}));

vi.mock('./semanticEmbeddingService.js', () => ({
  semanticEmbeddingsFor: vi.fn(),
}));

import {
  computeStoryGroups,
  resetStoryGroupsCache,
  STORY_PREP_VERSION,
  type StoryArticle,
} from './storyGroups.js';
import { resolveEmbeddingProvider } from './semanticEmbeddings.js';
import { semanticEmbeddingsFor } from './semanticEmbeddingService.js';
import { embeddingCacheKey, embeddingText } from './semanticScoring.js';

// ── test doubles for the embedding pipeline ─────────────────────────────

const model = 'bge-m3';

function provider(id: 'openrouter' | 'ollama' = 'openrouter') {
  return {
    id,
    model,
    // The tests mock semanticEmbeddingsFor, so embed() is never reached —
    // the stub just satisfies the EmbeddingProvider contract.
    embed: async (): Promise<number[][]> => {
      throw new Error('provider.embed should not be called in story-groups tests');
    },
  };
}

type MockEmbedJob = { text: string; key: string };

/** Mock semanticEmbeddingsFor: return a UNIT-normalised vector per key,
 *  mirroring the real service (which normalises before caching), so the
 *  similarity matrix holds cosines like production. */
function stubEmbeddings(vectorsByKey: Record<string, number[]>) {
  vi.mocked(semanticEmbeddingsFor).mockImplementation(async (_provider, jobs: MockEmbedJob[]) => ({
    vectors: jobs
      .filter((job) => vectorsByKey[job.key] !== undefined)
      .map((job) => {
        const raw = vectorsByKey[job.key];
        const norm = Math.sqrt(raw.reduce((sum, value) => sum + value * value, 0));
        return { key: job.key, vector: raw.map((value) => value / norm) };
      }),
    notAttempted: new Set<string>(),
    failures: 0,
  }));
}

// Same-story pair at cos ≈ 0.965: above TAU_STORY (0.79), below TAU_DUP
// (0.98) — cross-publisher duplicates must NOT collapse the origin count.
const SAME_STORY_A = [1, 0.5, 0];
const SAME_STORY_B = [1, 0.2, 0];
const UNRELATED = [0, 1, 0];

function article(overrides: Partial<StoryArticle> = {}): StoryArticle {
  const now = Date.now();
  return {
    url: 'https://a.com/story',
    title: 'A story',
    content: 'A body.',
    publisher: 'host:a.com',
    published: now - 3600_000, // 1 h old
    ...overrides,
  };
}

function vectorFor(title: string, content: string, vector: number[]): void {
  const key = embeddingCacheKey(model, embeddingText(title, content));
  vectorsByKey[key] = vector;
}

let vectorsByKey: Record<string, number[]>;

beforeEach(() => {
  resetStoryGroupsCache();
  vectorsByKey = {};
  stubEmbeddings(vectorsByKey);
  vi.mocked(resolveEmbeddingProvider).mockReturnValue(provider());
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── grouping ────────────────────────────────────────────────────────────

describe('computeStoryGroups', () => {
  it('groups a cross-publisher pair and leaves the unrelated article out', async () => {
    const a = article({ url: 'https://a.com/story', publisher: 'host:a.com' });
    const b = article({ url: 'https://b.com/story', title: 'A story', content: 'A body, with slightly different wording.', publisher: 'host:b.com' });
    const c = article({ url: 'https://c.com/other', title: 'Different topic', content: 'Something else.', publisher: 'host:c.com' });
    vectorFor(a.title, a.content, SAME_STORY_A);
    vectorFor(b.title, b.content, SAME_STORY_B);
    vectorFor(c.title, c.content, UNRELATED);

    const result = await computeStoryGroups([a, b, c]);
    expect(result.status).toBe('ok');
    expect(result.groups).toHaveLength(1);
    const group = result.groups[0];
    expect(group.origins).toBe(2);
    expect(group.members.sort()).toEqual([a.url, b.url].sort());
    expect(group.publishers.sort()).toEqual(['host:a.com', 'host:b.com'].sort());
  });

  it('does not display same-publisher clusters (display contract: origins ≥ 2)', async () => {
    const a = article({ url: 'https://a.com/video', publisher: 'host:welt.de' });
    const b = article({ url: 'https://a.com/video-2', title: 'A story', content: 'A body.', publisher: 'host:welt.de' });
    vectorFor(a.title, a.content, SAME_STORY_A);
    vectorFor(b.title, b.content, SAME_STORY_B);

    const result = await computeStoryGroups([a, b]);
    expect(result.groups).toHaveLength(0);
  });

  it('attaches a resolved Techmeme item without counting it as an origin and never as canonical', async () => {
    const a = article({ url: 'https://a.com/story', publisher: 'host:a.com' });
    const b = article({ url: 'https://b.com/story', title: 'A story', content: 'A body, with slightly different wording.', publisher: 'host:b.com' });
    const t = article({
      url: 'https://www.techmeme.com/perma/abc',
      canonicalUrl: 'https://a.com/story',
      title: 'Techmeme roundup',
      content: 'Headlines: A story …',
      publisher: 'host:techmeme.com',
    });
    vectorFor(a.title, a.content, SAME_STORY_A);
    vectorFor(b.title, b.content, SAME_STORY_B);
    vectorFor(t.title, t.content, UNRELATED);

    const result = await computeStoryGroups([a, b, t]);
    expect(result.groups).toHaveLength(1);
    const group = result.groups[0];
    expect(group.origins).toBe(2);
    expect(group.members).toContain(t.url);
    expect(group.canonical).not.toBe(t.url);
  });

  it('leaves an unresolvable Techmeme item alone (no group, no crash)', async () => {
    const a = article({ url: 'https://a.com/story', publisher: 'host:a.com' });
    const t = article({
      url: 'https://www.techmeme.com/perma/xyz',
      title: 'Techmeme roundup',
      content: 'Headlines …',
      publisher: 'host:techmeme.com',
    });
    vectorFor(a.title, a.content, SAME_STORY_A);
    vectorFor(t.title, t.content, UNRELATED);

    const result = await computeStoryGroups([a, t]);
    expect(result.groups).toHaveLength(0);
    expect(result.status).toBe('ok');
  });

  it('re-derives the publisher of link-feed items from the article URL', async () => {
    const a = article({ url: 'https://real-site.com/article', publisher: 'host:pinboard.in' });
    const b = article({ url: 'https://other.org/same-story', title: 'A story', content: 'A body, with slightly different wording.', publisher: 'host:other.org' });
    vectorFor(a.title, a.content, SAME_STORY_A);
    vectorFor(b.title, b.content, SAME_STORY_B);

    const result = await computeStoryGroups([a, b]);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].publishers.sort()).toEqual(['host:other.org', 'host:real-site.com'].sort());
  });

  it('prefers the wire dispatch over a longer non-wire article', async () => {
    const wire = article({
      url: 'https://wire.example/dispatch',
      title: 'Company says deal is off',
      content: 'AP reports that the company says the deal is off. ' + 'x'.repeat(50),
      publisher: 'host:wire.example',
    });
    const long = article({
      url: 'https://long.example/analysis',
      title: 'A story',
      content: 'A body. ' + 'y'.repeat(4000),
      publisher: 'host:long.example',
    });
    vectorFor(wire.title, wire.content, SAME_STORY_A);
    vectorFor(long.title, long.content, SAME_STORY_B);

    const result = await computeStoryGroups([wire, long]);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].canonical).toBe(wire.url);
    expect(result.groups[0].wire).toBe(true);
  });

  it('never picks a liveblog as the canonical article', async () => {
    const liveblog = article({
      url: 'https://news.example/liveblog',
      title: 'Liveblog: the election night',
      content: 'A body. ' + 'z'.repeat(4000),
      publisher: 'host:news.example',
    });
    const brief = article({
      url: 'https://brief.example/story',
      title: 'A story',
      content: 'A body, brief.',
      publisher: 'host:brief.example',
    });
    vectorFor(liveblog.title, liveblog.content, SAME_STORY_A);
    vectorFor(brief.title, brief.content, SAME_STORY_B);

    const result = await computeStoryGroups([liveblog, brief]);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].canonical).toBe(brief.url);
  });

  it('attaches a same-publisher follow-up dispatch (sim in 0.70-0.79 band) to a displayed story', async () => {
    const now = Date.now();
    const a = article({ url: 'https://welt.de/a', publisher: 'host:welt.de', published: now - 3600_000 });
    const b = article({ url: 'https://nzz.ch/b', title: 'A story', content: 'A body, other outlet.', publisher: 'host:nzz.ch', published: now - 1800_000 });
    // Second dispatch by welt.de: related to the story (avg ≈ 0.71) but
    // below TAU_STORY against each member, so clustering keeps it a
    // singleton and the display contract alone would leave it as a row.
    const c = article({ url: 'https://welt.de/a-2', title: 'A story, update', content: 'A body, update dispatch.', publisher: 'host:welt.de', published: now });
    vectorFor(a.title, a.content, SAME_STORY_A);
    vectorFor(b.title, b.content, SAME_STORY_B);
    vectorFor(c.title, c.content, [0.65, 0.325, 0.69]);

    const result = await computeStoryGroups([a, b, c]);
    expect(result.status).toBe('ok');
    expect(result.groups).toHaveLength(1);
    const group = result.groups[0];
    expect(group.members.sort()).toEqual([a.url, b.url, c.url].sort());
    // Attachment must not change the story decision.
    expect(group.origins).toBe(2);
    expect(group.publishers.sort()).toEqual(['host:nzz.ch', 'host:welt.de'].sort());
    expect(group.canonical).toBe(b.url); // longer text wins; attachment never re-picks
  });

  it('does not attach a same-publisher article below the attach threshold', async () => {
    const a = article({ url: 'https://welt.de/a', publisher: 'host:welt.de' });
    const b = article({ url: 'https://nzz.ch/b', title: 'A story', content: 'A body, other outlet.', publisher: 'host:nzz.ch' });
    const c = article({ url: 'https://welt.de/a-2', title: 'A story, update', content: 'A body, update dispatch.', publisher: 'host:welt.de' });
    vectorFor(a.title, a.content, SAME_STORY_A);
    vectorFor(b.title, b.content, SAME_STORY_B);
    // Barely related: average similarity under 0.70 stays a separate row.
    vectorFor(c.title, c.content, [0.3, 0.15, 0.94]);

    const result = await computeStoryGroups([a, b, c]);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].members.sort()).toEqual([a.url, b.url].sort());
  });

  it('never attaches a different-publisher article from the 0.70-0.79 band', async () => {
    const a = article({ url: 'https://welt.de/a', publisher: 'host:welt.de' });
    const b = article({ url: 'https://nzz.ch/b', title: 'A story', content: 'A body, other outlet.', publisher: 'host:nzz.ch' });
    const c = article({ url: 'https://faz.net/c', title: 'A story, analysis', content: 'A body, analysis by a third outlet.', publisher: 'host:faz.net' });
    vectorFor(a.title, a.content, SAME_STORY_A);
    vectorFor(b.title, b.content, SAME_STORY_B);
    // Same band as the attachment cases, but the publisher is new: folding
    // it in would be a cross-publisher merge decision, which stays at
    // TAU_STORY per the calibration.
    vectorFor(c.title, c.content, [0.65, 0.325, 0.69]);

    const result = await computeStoryGroups([a, b, c]);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].members.sort()).toEqual([a.url, b.url].sort());
    expect(result.groups[0].origins).toBe(2);
  });

  it('merges two singletons that are mutual best matches in the 0.70-0.79 band', async () => {
    const a = article({ url: 'https://techxplore.com/passport', publisher: 'host:techxplore.com' });
    const b = article({ url: 'https://foreignpolicy.com/passport', title: 'A story', content: 'A body, other outlet.', publisher: 'host:foreignpolicy.com' });
    const c = article({ url: 'https://c.com/other', title: 'Different topic', content: 'Something else.', publisher: 'host:c.com' });
    vectorFor(a.title, a.content, [1, 0, 0]);
    vectorFor(b.title, b.content, [0.75, 0.6614, 0]); // cos(a, b) = 0.75, mutual tops
    vectorFor(c.title, c.content, [0, 1, 0]); // cos < 0.70 to both

    const result = await computeStoryGroups([a, b, c]);
    expect(result.groups).toHaveLength(1);
    const group = result.groups[0];
    expect(group.members.sort()).toEqual([a.url, b.url].sort());
    expect(group.origins).toBe(2);
  });

  it('does not merge a band pair that is not a mutual best match', async () => {
    const a = article({ url: 'https://a.com/one', publisher: 'host:a.com' });
    const b = article({ url: 'https://b.com/two', title: 'A story', content: 'A body, other outlet.', publisher: 'host:b.com' });
    const c = article({ url: 'https://c.com/three', title: 'A story again', content: 'A body, third outlet.', publisher: 'host:c.com' });
    vectorFor(a.title, a.content, [1, 0, 0]);
    vectorFor(b.title, b.content, [0.75, 0.6614, 0]); // cos(a, b) = 0.75 — in the band
    vectorFor(c.title, c.content, [0.2889, 0.9575, 0]); // cos(b, c) = 0.85: b's top is c, not a

    const result = await computeStoryGroups([a, b, c]);
    expect(result.groups).toHaveLength(1);
    // b and c merge through the ordinary tau path; the non-mutual a stays out.
    expect(result.groups[0].members.sort()).toEqual([b.url, c.url].sort());
  });

  it('does not merge a mutual pair below the mutual-best-match floor', async () => {
    const a = article({ url: 'https://a.com/one', publisher: 'host:a.com' });
    const b = article({ url: 'https://b.com/two', title: 'A story', content: 'A body, other outlet.', publisher: 'host:b.com' });
    const c = article({ url: 'https://c.com/other', title: 'Different topic', content: 'Something else.', publisher: 'host:c.com' });
    vectorFor(a.title, a.content, [1, 0, 0]);
    vectorFor(b.title, b.content, [0.65, 0.76, 0]); // mutual tops at 0.65, below the floor
    vectorFor(c.title, c.content, [0, 0, 1]);

    const result = await computeStoryGroups([a, b, c]);
    expect(result.groups).toHaveLength(0);
  });

  it('reports missing vectors as partial and still groups the embedded subset', async () => {
    const a = article({ url: 'https://a.com/story', publisher: 'host:a.com' });
    const b = article({ url: 'https://b.com/story', title: 'A story', content: 'A body, with slightly different wording.', publisher: 'host:b.com' });
    vectorFor(a.title, a.content, SAME_STORY_A);
    // b has NO vector: it must show up as missing, and no group may form
    // from a gapped cohort.
    const result = await computeStoryGroups([a, b]);
    expect(result.status).toBe('partial');
    expect(result.missing).toEqual([b.url]);
    expect(result.groups).toHaveLength(0);
  });

  it('returns provider-unavailable when no provider is configured', async () => {
    vi.mocked(resolveEmbeddingProvider).mockReturnValue(null);
    const a = article();
    const result = await computeStoryGroups([a]);
    expect(result.status).toBe('provider-unavailable');
    expect(result.groups).toHaveLength(0);
    expect(result.missing).toEqual([a.url]);
  });

  it('caches complete results for the same cohort', async () => {
    const a = article({ url: 'https://a.com/story', publisher: 'host:a.com' });
    const b = article({ url: 'https://b.com/story', title: 'A story', content: 'A body, with slightly different wording.', publisher: 'host:b.com' });
    vectorFor(a.title, a.content, SAME_STORY_A);
    vectorFor(b.title, b.content, SAME_STORY_B);

    const first = await computeStoryGroups([a, b]);
    expect(first.groups).toHaveLength(1);
    const calls = vi.mocked(semanticEmbeddingsFor).mock.calls.length;
    expect(calls).toBeGreaterThan(0);

    const second = await computeStoryGroups([a, b]);
    expect(second).toEqual(first);
    expect(vi.mocked(semanticEmbeddingsFor).mock.calls.length).toBe(calls);
  });

  it('embeds under the story prep version, not the ranking prep version', async () => {
    const a = article();
    vectorFor(a.title, a.content, SAME_STORY_A);
    await computeStoryGroups([a]);
    const calls = vi.mocked(semanticEmbeddingsFor).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    // Full-text jobs are token-capped: at most 4 texts per provider call.
    for (const call of calls) {
      expect(call[2]).toBeLessThanOrEqual(4);
      expect(call[3]).toBe(STORY_PREP_VERSION);
    }
  });
});
