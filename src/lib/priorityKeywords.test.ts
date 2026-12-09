import { describe, it, expect } from 'vitest';
import {
  applyPriorityKeywords, matchPriorityKeyword, normalizePriorityKeywords, MAX_PRIORITY_KEYWORDS,
} from './priorityKeywords';

describe('normalizePriorityKeywords', () => {
  it('trims, lowercases and collapses whitespace', () => {
    expect(normalizePriorityKeywords(['  Rust   compiler ', 'HOMELAB'])).toEqual(['rust compiler', 'homelab']);
  });

  it('drops empties, near-empties and duplicates, keeping the first spelling', () => {
    expect(normalizePriorityKeywords(['', '   ', 'x', 'rust', 'Rust', ' rust '])).toEqual(['rust']);
  });

  it('caps at MAX_PRIORITY_KEYWORDS entries', () => {
    const many = Array.from({ length: 30 }, (_, i) => `kw${i}`);
    expect(normalizePriorityKeywords(many)).toHaveLength(MAX_PRIORITY_KEYWORDS);
    expect(normalizePriorityKeywords(many)[0]).toBe('kw0');
  });

  it('tolerates non-array and non-string input', () => {
    expect(normalizePriorityKeywords(null)).toEqual([]);
    expect(normalizePriorityKeywords('rust')).toEqual([]);
    expect(normalizePriorityKeywords([42, 'rust'])).toEqual(['rust']);
  });
});

describe('matchPriorityKeyword', () => {
  const keywords = ['rust', 'freshrss', 'lg energy solution'];

  it('matches whole words, case-insensitively', () => {
    expect(matchPriorityKeyword('Fresh Rust compiler release', keywords)).toBe('rust');
    expect(matchPriorityKeyword('FRESHRSS sync broken', keywords)).toBe('freshrss');
  });

  it('does not match inside longer words', () => {
    expect(matchPriorityKeyword('Industry distrust grows', keywords)).toBeNull();
    expect(matchPriorityKeyword('Robust benchmarks', keywords)).toBeNull();
  });

  it('treats punctuation, digits and hyphens as boundaries', () => {
    expect(matchPriorityKeyword('Rust-1.80 ships', keywords)).toBe('rust');
    expect(matchPriorityKeyword('«rust», the language', keywords)).toBe('rust');
  });

  it('respects non-ASCII letter boundaries', () => {
    expect(matchPriorityKeyword('Trübsal bläst', keywords)).toBeNull();
    expect(matchPriorityKeyword('Bundeswehr stellt auf', keywords)).toBeNull();
    expect(matchPriorityKeyword('Bundeswehr', ['bundeswehr'])).toBe('bundeswehr');
  });

  it('matches multi-word keywords with collapsed spacing', () => {
    expect(matchPriorityKeyword('LG Energy Solution cyberattack', keywords)).toBe('lg energy solution');
    expect(matchPriorityKeyword('LG  Energy   Solution', keywords)).toBe('lg energy solution');
    expect(matchPriorityKeyword('LG Energy\nSolution cyberattack', keywords)).toBe('lg energy solution');
  });

  it('returns the earliest keyword in preference order when several match', () => {
    expect(matchPriorityKeyword('FreshRSS and Rust', keywords)).toBe('rust');
    expect(matchPriorityKeyword('FreshRSS and Rust', ['freshrss', 'rust'])).toBe('freshrss');
  });

  it('returns null without keywords or an empty title', () => {
    expect(matchPriorityKeyword('Anything', [])).toBeNull();
    expect(matchPriorityKeyword('', ['rust'])).toBeNull();
  });
});

describe('applyPriorityKeywords', () => {
  const a = { title: 'A plain article' };
  const b = { title: 'Fresh Rust compiler release' };
  const c = { title: 'Another plain one' };
  const d = { title: 'Robust vs trust: Rust again' };

  it('moves matches to the top, keeping both groups in their relative order', () => {
    const pinned = applyPriorityKeywords([a, b, c, d], ['rust']);
    expect(pinned).toEqual([b, d, a, c]);
  });

  it('keeps the ranking untouched without keywords', () => {
    const ranked = [a, b, c, d];
    expect(applyPriorityKeywords(ranked, [])).toEqual(ranked);
    expect(applyPriorityKeywords(ranked, [])).not.toBe(ranked);
  });

  it('never drops or duplicates articles', () => {
    const ranked = [a, b, c, d];
    const byTitle = (x: { title: string }, y: { title: string }) => x.title.localeCompare(y.title);
    const sorted = (list: Array<{ title: string }>) => [...list].sort(byTitle);
    expect(sorted(applyPriorityKeywords(ranked, ['rust']))).toEqual(sorted(ranked));
  });
});
