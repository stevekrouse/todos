const dateKey = date => [
  String(date.getFullYear()).padStart(4, '0'),
  String(date.getMonth() + 1).padStart(2, '0'),
  String(date.getDate()).padStart(2, '0'),
].join('-');

export function calendarDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
  const date = new Date(value + 'T12:00:00');
  if (!Number.isNaN(+date) && dateKey(date) === value) return date;
}

export function dateOptions(query, now = new Date()) {
  const q = query.toLowerCase().trim();
  const explicit = calendarDate(q);
  const format = date => date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  if (explicit) return [[format(explicit), dateKey(explicit)]];
  const choices = [['Today', 0], ['Tomorrow', 1], ['Yesterday', -1], ['Next week', 7]];
  for (const [weekday, name] of ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'].entries()) {
    choices.push([name, (weekday - now.getDay() + 7) % 7 || 7]);
  }
  return choices.filter(([name]) => name.toLowerCase().startsWith(q)).map(([name, days]) => {
    const date = new Date(now);
    date.setDate(date.getDate() + days);
    return [name + ' · ' + format(date), dateKey(date)];
  });
}

export function triggerAt(text, cursor) {
  if (!Number.isInteger(cursor)) return;
  const prefix = text.slice(0, cursor);
  const match = prefix.match(/([/@])([\p{L}\p{N}\p{M}_ -]{0,32})$/u);
  if (!match || /\s$/.test(match[2])) return;
  const at = match.index;
  const preceding = prefix.slice(0, at);
  // Ordinary URLs, paths with an earlier slash, and email addresses stay literal.
  if ((match[1] === '@' && (/[\p{L}\p{N}._+-]$/u.test(preceding) || /\S*:\/\/\S*$/.test(preceding))) ||
      (match[1] === '/' && /(?:\S*\/\S*|:)$/.test(preceding))) return;
  return { at, end: cursor, kind: match[1], query: match[2] };
}

export function dateMention(value, suffix) {
  return '@' + value + (/^[\p{L}\p{N}_-]/u.test(suffix) ? ' ' : '');
}

// A title has the same 500 UTF-16 character limit in capture, on the board, and in pages.
export function titleDateOptions(text, {at, end, query}, now) {
  const [first, ...rest] = dateOptions(query, now);
  if (!first) return [];
  const replacement = dateMention(first[1], text.slice(end));
  return text.length - (end - at) + replacement.length <= 500 ? [first, ...rest] : [];
}

export function blockOptions(matches, hasText, hasChildren) {
  return matches.flatMap(([name, type]) => {
    const insert = ['Insert ' + name + ' below', type, null, 'insert'];
    const leaf = ['photo', 'divider'].includes(type);
    if (leaf && (hasText || hasChildren)) return [insert];
    if (!hasText) return [[name, type, null, 'convert']];
    return [['Turn into ' + name, type, null, 'convert'], insert];
  });
}

export function* inlineDateRanges(text) {
  for (const match of text.matchAll(/(?<![\p{L}\d._+@-])@(\d{4}-\d{2}-\d{2})(?![\w-])/gu)) {
    const date = calendarDate(match[1]);
    if (date) yield {from: match.index, to: match.index + match[0].length, label: date.toLocaleDateString(undefined, {dateStyle:'full'})};
  }
}
