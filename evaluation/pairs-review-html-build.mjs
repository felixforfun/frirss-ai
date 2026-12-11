// Build the full-text pair-review HTML: template + new ROWS + updated meta.
import { readFileSync, writeFileSync } from 'node:fs';
const tpl = readFileSync('/tmp/pairs-review-template.html', 'utf8');
const rows = JSON.parse(readFileSync('/tmp/pairs-fulltext.json', 'utf8'));

let html = tpl;
// 1. Swap the embedded ROWS array (single very long line in the template).
html = html.replace(/^const ROWS = .*$/m, 'const ROWS = ' + JSON.stringify(rows) + ';');
// 2. Distinct localStorage key so the November labels stay untouched.
html = html.replace("const LS_KEY = 'frirss-consensus-pairs-v1'", "const LS_KEY = 'frirss-consensus-pairs-fulltext-v1'");
// 3. Header copy.
html = html.replace('<h1>Consensus calibration — 48 h cohort pair review</h1>',
  '<h1>Full-text recalibration — 48 h cohort pair review (2026-12-11)</h1>');
html = html.replace(
  /<div class="meta">[\s\S]*?<\/div>/,
  `<div class="meta">
293 articles (freshrss felix_entry, published last 48 h), full-text embeddings
(bge-m3, compat title + cleaned full content capped at 5,000 chars — the planned
grouping prep, NOT the 200-char ranking path). ${rows.length} pairs stratified
across similarity bins; the decision band 0.60–0.79 matters most. Cross-language
pairs (DE↔EN), same-host pairs and wire-flagged pairs are deliberately
over-sampled; Techmeme permalink pages are expected to label <b>different</b>
(boilerplate — they will be excluded from clustering by rule).
</div>`);
// 4. Show language on each side, and a cross-language badge in the label column.
html = html.replace(
  "return '<div class=\"t\">' + esc(s.title) + '</div><div class=\"m\">' + esc(s.feed) + ' · ' + esc(s.host) + ' · ' + fmtDate(s.date) +",
  "return '<div class=\"t\">' + esc(s.title) + '</div><div class=\"m\">[' + esc(s.lang || '') + '] ' + esc(s.feed) + ' · ' + esc(s.host) + ' · ' + fmtDate(s.date) +");
html = html.replace(
  "'</td><td data-label-cell=\"' + r.id + '\">' + (r.sameHost ? '<span class=\"samehost\">same host</span> ' : '') +",
  "'</td><td data-label-cell=\"' + r.id + '\">' + (r.sameHost ? '<span class=\"samehost\">same host</span> ' : '') + (r.langPair && r.langPair.includes('-') ? '<span class=\"samehost\">' + esc(r.langPair) + '</span> ' : '') +");
// 5. Footer note about the round.
html = html.replace(
  'Labels persist in this browser (localStorage). JSON export: pairs.decisions = { id: label }.',
  'Labels persist in this browser (localStorage, fulltext round). JSON export: pairs.decisions = { id: label }. When done, download/copy the JSON back to the agent.');

writeFileSync('/tmp/pairs-review-fulltext.html', html);
console.error('written: /tmp/pairs-review-fulltext.html, rows=' + rows.length);
const sims = rows.map((r) => r.sim);
const bands = {};
for (const s of sims) {
  const band = s >= 0.95 ? '0.95+' : s >= 0.88 ? '0.88-0.95' : s >= 0.80 ? '0.80-0.88' : s >= 0.76 ? '0.76-0.80' : s >= 0.72 ? '0.72-0.76' : s >= 0.68 ? '0.68-0.72' : s >= 0.64 ? '0.64-0.68' : s >= 0.60 ? '0.60-0.64' : s >= 0.50 ? '0.50-0.60' : '0.40-0.50';
  bands[band] = (bands[band] || 0) + 1;
}
console.error('bin mix: ' + JSON.stringify(bands));
