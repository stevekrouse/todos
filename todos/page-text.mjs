// Map a visible UTF-16 boundary through a text edit, preserving the selected side of insertions.
import { diffChars } from 'diff';

export function mapOffset(before, after, position, assoc = 1) {
  position = Math.min(Math.max(0, position), before.length);
  let old = 0,
    next = 0;
  for (const part of diffChars(before, after)) {
    const len = part.value.length;
    if (part.added) {
      if (position === old && assoc < 0) return next;
      next += len;
    } else {
      if (position < old + len)
        return next + (part.removed ? 0 : position - old);
      old += len;
      if (!part.removed) next += len;
    }
  }
  return next;
}

// Reapply keystrokes made while an earlier local save was in flight to its merged acknowledgement.
export function rebaseDraft(sent, local, merged) {
  if (sent === merged || local === merged) return local;
  const splices = [];
  let old = 0;
  for (const part of diffChars(sent, local)) {
    if (part.added) splices.push([mapOffset(sent, merged, old), 0, part.value]);
    else if (part.removed) {
      const start = mapOffset(sent, merged, old, 1);
      old += part.value.length;
      splices.push([
        start,
        Math.max(0, mapOffset(sent, merged, old, -1) - start),
        '',
      ]);
    } else old += part.value.length;
  }
  for (const [start, count, value] of splices.reverse())
    merged = merged.slice(0, start) + value + merged.slice(start + count);
  return merged;
}
