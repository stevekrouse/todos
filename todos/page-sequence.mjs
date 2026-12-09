import { diffChars } from 'diff';

// Each UTF-16 character has a stable identity. Contiguous character IDs are
// stored as runs to keep unchanged paragraphs compact.
export function pack(ids) {
  const runs = [];
  for (const key of ids) {
    const [rev, pos] = key.split(':').map(Number);
    const last = runs.at(-1);
    if (last && last[0] === rev && last[1] + last[2] === pos) last[2]++;
    else runs.push([rev, pos, 1]);
  }
  return JSON.stringify(runs);
}
export function unpack(value) {
  return JSON.parse(value).flatMap(([rev, pos, n]) =>
    Array.from({ length: n }, (_, i) => rev + ':' + (pos + i)),
  );
}
function changes(before, after) {
  const diff = diffChars(before, after, { timeout: 40 });
  if (diff) return diff;
  let start = 0,
    tail = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  while (
    tail < before.length - start &&
    tail < after.length - start &&
    before[before.length - tail - 1] === after[after.length - tail - 1]
  )
    tail++;
  return [
    { value: before.slice(0, start) },
    { removed: true, value: before.slice(start, before.length - tail) },
    { added: true, value: after.slice(start, after.length - tail) },
    { value: before.slice(before.length - tail) },
  ];
}
export function editIdentity(base, text, rev) {
  const ids = [];
  let offset = 0,
    allocated = 0;
  for (const part of changes(base.text, text)) {
    if (part.added) {
      for (let i = 0; i < part.value.length; i++) ids.push(rev + ':' + allocated++);
    } else {
      if (!part.removed) ids.push(...base.ids.slice(offset, offset + part.value.length));
      offset += part.value.length;
    }
  }
  return { text, ids };
}
// Insert before the next surviving base character. Concurrent insertions at a
// boundary are ordered by server commit; deleting a range only deletes base IDs.
export function reconcile(base, head, desired) {
  const old = new Set(base.ids),
    keep = new Set(desired.ids);
  const position = new Map(head.ids.map((id, i) => [id, i]));
  const next = new Map();
  let at = head.ids.length;
  for (let i = base.ids.length - 1; i >= 0; i--) {
    const id = base.ids[i];
    at = position.get(id) ?? at;
    next.set(id, at);
  }
  const inserts = new Map();
  let boundary = head.ids.length;
  for (let i = desired.ids.length - 1; i >= 0; i--) {
    const id = desired.ids[i];
    if (old.has(id)) boundary = next.get(id);
    else if (!position.has(id)) {
      if (!inserts.has(boundary)) inserts.set(boundary, []);
      inserts.get(boundary).push([id, desired.text[i]]);
    }
  }
  const ids = [],
    chars = [];
  for (let i = 0; i <= head.ids.length; i++) {
    for (const [id, char] of (inserts.get(i) || []).reverse()) {
      ids.push(id);
      chars.push(char);
    }
    const id = head.ids[i];
    if (id !== undefined && (!old.has(id) || keep.has(id))) {
      ids.push(id);
      chars.push(head.text[i]);
    }
  }
  return { ids, text: chars.join('') };
}
