/**
 * Priority keywords (Dec 2026): user-curated keywords that pin matching
 * articles to the top of the Interesting view, ahead of whatever the selected
 * ranking method produced. Deliberately independent of the evidence pipeline:
 * the Google Trends backtest (audit/google-trends-backtest.ts) showed that
 * machine-chosen trending terms carry no useful signal for this reader, but a
 * keyword the reader picked themselves is curation, not prediction — it needs
 * no bake-off, only a stable, explainable reorder.
 *
 * Semantics kept deliberately small for v1:
 * - match the TITLE only, case-insensitive, on whole words (Unicode letter
 *   boundaries, so "rust" matches "Rust compiler" but not "trust");
 * - pinned articles keep their relative order, and so does everything else;
 * - if several keywords match a title, the earliest one in the list wins
 *   (that is also the keyword the badge shows).
 */

/** Upper bound shared by the store normaliser and the settings UI. */
export const MAX_PRIORITY_KEYWORDS = 20;

/** Keywords are matched as whole words; shorter entries are almost always typos. */
const MIN_KEYWORD_LENGTH = 2;

/** Trim, lowercase, collapse inner whitespace, drop empties/near-empties, dedupe, cap. */
export function normalizePriorityKeywords(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    const keyword = raw.trim().toLowerCase().replace(/\s+/g, ' ');
    if (keyword.length < MIN_KEYWORD_LENGTH) continue;
    seen.add(keyword);
    if (seen.size >= MAX_PRIORITY_KEYWORDS) break;
  }
  return [...seen];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The first keyword (in preference order) that appears in `title` as a whole
 * word, or null. Word boundaries are Unicode letter boundaries: a digit or a
 * hyphen next to the keyword still counts as a boundary, an umlaut does not.
 */
export function matchPriorityKeyword(title: string, keywords: readonly string[]): string | null {
  if (!title || keywords.length === 0) return null;
  for (const keyword of keywords) {
    // `u` + explicit letter classes instead of \b: \b is ASCII-only and
    // mis-splits around «ä», «é» & co. The lookahead keeps the boundary from
    // consuming the character after the keyword, so overlapping matches in a
    // loop stay correct. Spaces inside the keyword stand for any whitespace
    // run in the title («lg energy solution» ↔ «LG  Energy\nSolution»).
    const pattern = escapeRegExp(keyword).replace(/ /g, '\\s+');
    if (new RegExp(`(^|[^\\p{L}])${pattern}(?=$|[^\\p{L}])`, 'iu').test(title)) {
      return keyword;
    }
  }
  return null;
}

/** Stable partition: keyword matches keep their order at the top, the rest keeps theirs. */
export function applyPriorityKeywords<T extends { title?: string }>(
  ranked: readonly T[],
  keywords: readonly string[],
): T[] {
  if (keywords.length === 0) return [...ranked];
  const pinned: T[] = [];
  const rest: T[] = [];
  for (const article of ranked) {
    (matchPriorityKeyword(article.title ?? '', keywords) ? pinned : rest).push(article);
  }
  return [...pinned, ...rest];
}
