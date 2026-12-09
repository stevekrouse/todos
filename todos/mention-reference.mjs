const pathPattern = /^\/todos\/b\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

// These are the same stored links that the app already opens as block mentions.
// Bare internal links, custom text without @, and other origins stay ordinary links.
export function mentionReferenceId(href, label, base) {
  if (typeof href !== 'string' || !href || typeof label !== 'string' || !label.startsWith('@')) return;
  try {
    const own = new URL(base);
    const link = new URL(href, own);
    if (link.origin !== own.origin || link.username || link.password || link.search || link.hash) return;
    return link.pathname.match(pathPattern)?.[1].toLowerCase();
  } catch {}
}

export function mentionLabel(text) {
  if (typeof text !== 'string') return;
  const title = text.slice(0, 1500).split('\n').map(line => line.trim()).find(Boolean);
  return title ? '@' + [...title].slice(0, 96).join('') : undefined;
}
