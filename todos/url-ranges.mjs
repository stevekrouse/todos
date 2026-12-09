const wrappers = new Map([['(', ')'], ['[', ']'], ['{', '}'], ['“', '”'], ['‘', '’']]);

// A matched prose wrapper gives an exact end, including for URLs that contain
// their own parentheses or IPv6 brackets. Leave sentence punctuation outside.
function linkText(raw, opener, following) {
  if ((opener === '"' || opener === "'") && following === opener) return raw;
  const closer = wrappers.get(opener);
  if (closer) {
    let depth = 0;
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === opener) depth++;
      if (raw[i] !== closer) continue;
      if (depth) { depth--; continue; }
      if (closer === '’' && /[\p{L}\p{N}]/u.test(raw[i-1]) && /[\p{L}\p{N}]/u.test(raw[i+1] || '')) continue;
      return raw.slice(0, i);
    }
  }
  let text = raw.replace(/[.,;:!?]+$/, '');
  let excess = (text.match(/\)/g)?.length || 0) - (text.match(/\(/g)?.length || 0);
  while (text.endsWith(')') && excess-- > 0) text = text.slice(0, -1);
  return text;
}

export function* urlRanges(value) {
  const pattern = /(?:https?:\/\/|\bwww\.)[^\s<>"']+/gi;
  let match;
  while ((match = pattern.exec(value))) {
    const from = match.index;
    const text = linkText(match[0], value[from-1], value[pattern.lastIndex]);
    const to = from + text.length;
    // Resume after a closing wrapper so adjacent links can each be discovered.
    pattern.lastIndex = to;
    let url;
    try { url = new URL(/^www\./i.test(text) ? 'https://' + text : text); }
    catch { continue; }
    yield {from, to, href:url.href};
  }
}
