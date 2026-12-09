import { rebaseDraft } from './page-text.mjs';

// A local preview changes only fields touched by this gesture. Server history
// remains authoritative and reconciles text identities with other editors.
const fields = ['text', 'type', 'parent', 'order', 'checked', 'startCollapsed', 'crop', 'hasPhoto'];
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export function historyPatch(before, after) {
  const changes = [];
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(id), b = after.get(id);
    if (!a || !b) changes.push({id, before:a, after:b});
    else {
      const keys = fields.filter(k => !equal(a[k], b[k]));
      if (keys.length) changes.push({id, fields:keys,
        before:Object.fromEntries(keys.map(k => [k,a[k]])),
        after:Object.fromEntries(keys.map(k => [k,b[k]]))});
    }
  }
  return changes;
}
export function applyHistoryPatch(blocks, changes) {
  for (const change of changes) {
    const current = blocks.get(change.id);
    if (!change.fields) {
      if (!change.before) blocks.delete(change.id);
      else if (!current) blocks.set(change.id, {...change.before});
      continue;
    }
    if (!current) continue;
    for (const key of change.fields) {
      if (key === 'text') current.text = rebaseDraft(change.after.text, change.before.text, current.text);
      else if (equal(current[key], change.after[key])) current[key] = change.before[key];
    }
  }
}
