import { describe, expect, it } from 'vitest';
import { parseSignalRequest } from './intelligence.js';

const article = (url = 'https://example.com/a') => ({
  url,
  title: 'Title',
  summary: 'Summary',
  content: 'Body text',
});

describe('parseSignalRequest', () => {
  it('accepts the five registered lookup providers', () => {
    const parsed = parseSignalRequest({ version: 2, sources: ['gdelt', 'github', 'hackerNews', 'lobsters', 'wikipedia'], articles: [article()] });
    expect('error' in parsed).toBe(false);
    if (!('error' in parsed)) expect(parsed.sources.sort()).toEqual(['gdelt', 'github', 'hackerNews', 'lobsters', 'wikipedia']);
  });

  it('tolerates client-registered sources the server does not look up (consensus)', () => {
    // Consensus arrives through /coverage; sending it to /external-signals
    // must be filtered, not a 400 that would unsettle the client's channel.
    const parsed = parseSignalRequest({ version: 2, sources: ['consensus', 'gdelt', 'github'], articles: [article()] });
    expect('error' in parsed).toBe(false);
    if (!('error' in parsed)) expect(parsed.sources.sort()).toEqual(['gdelt', 'github']);
  });

  it('rejects requests with no usable source at all', () => {
    expect(parseSignalRequest({ version: 2, sources: ['consensus', 'nope'], articles: [article()] }))
      .toEqual({ error: 'invalid' });
    expect(parseSignalRequest({ version: 2, sources: [], articles: [article()] }))
      .toEqual({ error: 'invalid' });
  });

  it('still rejects malformed articles and oversize v1 batches', () => {
    expect(parseSignalRequest({ version: 2, sources: ['gdelt'], articles: [{ url: 'ftp://x', title: '', summary: '', content: '' }] }))
      .toEqual({ error: 'invalid' });
    expect(parseSignalRequest({ sources: ['gdelt'], articles: Array.from({ length: 81 }, (_, i) => article(`https://example.com/${i}`)) }))
      .toEqual({ error: 'invalid' });
  });
});
