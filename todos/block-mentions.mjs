import {indexCard, searchCards} from './search.mjs';

const blockId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const hour = 3_600_000;

// The first nonempty line represents a text block; the enclosing page and
// remaining lines also match, so a block can be found by context.
export function indexMention(block, parentTitle = '') {
  if (!blockId.test(block?.id) || ['photo', 'divider'].includes(block.type)) return;
  const lines = (block.text || '').slice(0, 1500).split('\n').map(line => line.trim()).filter(Boolean);
  if (!lines.length) return;
  const title = lines.shift().slice(0, 96);
  return indexCard({
    id: block.id,
    title,
    notes: [parentTitle.slice(0, 96), ...lines].join('\n'),
    context: parentTitle.slice(0, 96),
    revision: Number.isSafeInteger(block.version) ? block.version : 0,
  });
}

export function mentionResults(index, query, exclude, max = 8) {
  const candidates = index.filter(card => card.id !== exclude);
  if (!query.trim()) {
    return candidates.sort((a, b) => b.revision - a.revision ||
      a.title.localeCompare(b.title)).slice(0, max);
  }
  // Existing search keeps stronger title matches above fuzzy and body matches.
  // A board-wide revision works as a lightweight relative recency signal.
  const newest = candidates.reduce((n, card) => Math.max(n, card.revision), 0);
  const anchor = 10_000_000 * hour;
  const edits = new Map(candidates.map(card =>
    [card.id, anchor - (newest - card.revision) * hour]));
  return searchCards(candidates, query, edits, {preferTitlePhrase:true}).slice(0, max).map(({card}) => card);
}
