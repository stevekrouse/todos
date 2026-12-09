const day = 86_400_000;
const words = text => text.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').match(/[\p{L}\p{N}]+/gu) || [];

function distance(a, b) {
  const rows = [Array.from({length: b.length + 1}, (_, i) => i)];
  for (let i = 1; i <= a.length; i++) {
    const row = [i], previous = rows[i - 1];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(previous[j] + 1, row[j - 1] + 1,
        previous[j - 1] + Number(a[i - 1] !== b[j - 1]));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        row[j] = Math.min(row[j], rows[i - 2][j - 2] + 1);
    }
    rows.push(row);
  }
  return rows[a.length][b.length];
}

function quality(term, token) {
  if (token === term) return 3;
  if (token.startsWith(term) || (term.length > 2 && token.includes(term))) return 2;
  const limit = term.length >= 8 ? 2 : term.length >= 4 ? 1 : 0;
  return limit && Math.abs(token.length - term.length) <= limit && distance(term, token) <= limit ? 1 : 0;
}

function fieldMatch(matchers, tokens) {
  return matchers.map(match => {
    let best = 0, frequency = 0;
    for (const token of tokens) {
      const score = match(token);
      best = Math.max(best, score);
      if (score) frequency += score === 1 ? .25 : 1;
    }
    return {best, frequency};
  });
}

export function indexCard(card) {
  const title = !card.title && card.photo ? 'Untitled photo' : card.title;
  return {...card, title, titleWords: words(title), bodyWords: words(card.notes || '')};
}

// Mentions are used incrementally in a limited popup. A newer title containing
// the phrase later (or a frequently repeated term) must not bury its leading title.
function titlePriority(title, phrase) {
  const last = phrase.length - 1;
  let partial = false;
  const complete = phrase.slice(0, last);
  for (let offset = 0; offset + last < title.length; offset++) {
    if (!title[offset + last].startsWith(phrase[last])) continue;
    if (complete.some((term, i) => title[offset + i] !== term)) continue;
    const exactWord = title[offset + last] === phrase[last];
    if (offset === 0) return exactWord && title.length === phrase.length ? 4 : 3;
    // A whole-word phrase after the beginning outranks a later partial phrase.
    if (exactWord) return 2;
    partial = true;
  }
  return Number(partial);
}

export function searchCards(cards, query, edited, {preferTitlePhrase = false} = {}) {
  const phrase = words(query);
  const terms = [...new Set(phrase)].slice(0, 12);
  const matchers = terms.map(term => {
    const cache = new Map();
    return token => {
      if (!cache.has(token)) cache.set(token, quality(term, token));
      return cache.get(token);
    };
  });
  const newest = cards.reduce((time, card) => Math.max(time, edited.get(card.id) || 0), 0);
  return cards.flatMap(card => {
    const age = newest - (edited.get(card.id) || 0);
    const recency = edited.has(card.id) ? 32 / (1 + age / (7 * day)) : 0;
    if (!terms.length) return [{card, rank: 0, score: recency}];
    const title = fieldMatch(matchers, card.titleWords);
    const body = fieldMatch(matchers, card.bodyWords);
    const combined = title.map(({best}, i) => Math.max(best, body[i].best));
    if (combined.includes(0)) return [];
    const titleMatch = title.every(match => match.best);
    const rank = titleMatch ? (title.some(match => match.best === 1) ? 3 : 4)
      : (combined.includes(1) ? 1 : 2);
    const hits = title.reduce((sum, match, i) => sum + match.frequency + body[i].frequency, 0);
    const score = recency + Math.min(8, 3 * Math.log2(1 + hits)) +
      combined.reduce((sum, match) => sum + match, 0) / terms.length;
    const priority = preferTitlePhrase ? titlePriority(card.titleWords, phrase) : 0;
    // Among equally strong title matches, prefer the title with fewer
    // words/letters left to type. Recency still breaks equally close matches.
    const titleFit = !priority ? {} : {priority, wordsLeft:card.titleWords.length - phrase.length,
      lettersLeft:card.titleWords.reduce((sum, word) => sum + word.length, 0)};
    return [{card, rank, score, excerpt: titleMatch ? '' : excerpt(card.notes, terms), ...titleFit}];
  }).sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) ||
    (a.wordsLeft ?? 0) - (b.wordsLeft ?? 0) || (a.lettersLeft ?? 0) - (b.lettersLeft ?? 0) ||
    b.rank - a.rank || b.score - a.score ||
    a.card.title.localeCompare(b.card.title)).slice(0, 20);
}

function excerpt(notes = '', terms) {
  const text = notes.replace(/\s+/g, ' ').trim();
  const position = terms.reduce((first, term) => {
    const at = text.toLowerCase().indexOf(term);
    return at < 0 ? first : Math.min(first, at);
  }, Infinity);
  const start = Number.isFinite(position) ? Math.max(0, position - 35) : 0;
  return (start ? '…' : '') + text.slice(start, start + 115) + (text.length > start + 115 ? '…' : '');
}
