import { need } from './page-store.mjs';
import { reconcile } from './page-sequence.mjs';
import { visibleRows } from './page-discussions.mjs';
import { unfoldedRows } from './toggle-state.mjs';

const combine = (values) => ({
  text: values.map((v) => v.text).join(''),
  ids: values.flatMap((v) => v.ids),
});
const slice = (v, from, to) => ({
  text: v.text.slice(from, to),
  ids: v.ids.slice(from, to),
});
const editable = (node) => !['page', 'divider', 'photo'].includes(node.type);
const moved = () => need(false, 'The passage no longer matches this edit.', 409);

export function joinedTarget(store, source) {
  const seen = new Set();
  while (source?.deleted && !seen.has(source.id)) {
    seen.add(source.id);
    const link = store.one('SELECT target FROM page_joins WHERE source=?', source.id);
    if (!link) return;
    source = store.nodes.get(link.target);
  }
  if (source && !source.deleted) return source;
}

// Text edits prepared before a join still stop at their original block's end.
// A surviving character from a later block can act as the right-hand boundary.
export function followingJoinAtom(store, source, version, head) {
  const live = new Set(head.ids);
  let id = source;
  for (;;) {
    const group = store.one(
      'SELECT * FROM page_joins WHERE merged>? AND (source=? OR target=?) ORDER BY merged,ord LIMIT 1',
      version,
      id,
      id,
    );
    if (!group) return;
    const after = group.source === id ? group.ord : 0;
    const parts = store.rows(
      'SELECT source,cut FROM page_joins WHERE target=? AND merged=? AND ord>? ORDER BY ord',
      group.target,
      group.merged,
      after,
    );
    for (const part of parts) {
      const fence = store.textAt(part.source, part.cut).ids.find((atom) => live.has(atom));
      if (fence) return fence;
    }
    id = group.target;
    version = group.merged;
  }
}

export function joinRows(store, page, actor, left, op) {
  // Toggles are folded per device. Verify the same visible order the editor selected.
  need(op.folded === undefined || Array.isArray(op.folded));
  const folded = new Set(op.folded);
  const rows = unfoldedRows(visibleRows(store, page), op.folded);
  const start = rows.findIndex((n) => n.id === left.id);
  const end = rows.findIndex((n) => n.id === op.right);
  need(start > 0 && end > start, 'Select adjacent text on this page', 409);
  const nodes = rows.slice(start, end + 1);
  const replacing = op.kind === 'replaceRange';
  if (
    nodes.some((n) => !editable(n)) ||
    (!replacing && nodes.length !== 2) ||
    (replacing && (!Array.isArray(op.range) || nodes.length !== op.range.length))
  )
    moved();
  const prior = [],
    values = [];
  const rev = store.next('text');
  const replacement = replacing ? op.text : '';
  need(typeof replacement === 'string' && replacement.length <= 32000);
  const inserted = {
    text: replacement,
    ids: Array.from({ length: replacement.length }, (_, i) => rev + ':' + i),
  };
  const inherited = [],
    absorbed = new Set(nodes.slice(1).map((n) => n.id));
  let order = (store.children.get(left.id) || []).reduce((max, n) => Math.max(max, n.ord), -1);
  for (const [i, node] of nodes.entries()) {
    store.require(node.id);
    const head = store.textAt(node.id, node.version);
    prior.push({
      id: node.id,
      parent: node.parent,
      version: node.version,
      ord: node.ord,
    });
    if (replacing) {
      const segment = op.range[i];
      if (segment?.block !== node.id || !Number.isInteger(segment.version)) moved();
      const base = store.clientText(actor, node.id, segment.version);
      const { from, to } = segment;
      if (
        !Number.isInteger(from) ||
        !Number.isInteger(to) ||
        from < 0 ||
        to < from ||
        to > base.text.length ||
        (i > 0 && from !== 0) ||
        (i < nodes.length - 1 && to !== base.text.length)
      )
        moved();
      // Another user's insertion survives even when it lies inside the selected range.
      const wanted = combine([
        slice(base, 0, from),
        i === 0 ? inserted : { text: '', ids: [] },
        slice(base, to),
      ]);
      values.push(reconcile(base, head, wanted));
      // A concurrent split may have carried selected characters into a new row.
      // Never silently consume a boundary created in another session.
      if (
        segment.version !== node.version && store.one(
          'SELECT 1 FROM page_splits WHERE source=? AND cut>=? LIMIT 1',
          node.id,
          segment.version,
        )
      )
        moved();
    } else values.push(head);
    if (i === 0) continue;
    const discardChildren = replacing && folded.has(node.id) && node.type.startsWith('toggle') &&
      op.range[i].to === store.clientText(actor, node.id, op.range[i].version).text.length;
    for (const child of store.children.get(node.id) || []) {
      if (!discardChildren && !child.deleted && !absorbed.has(child.id)) {
        inherited.push({ id: child.id, parent: node.id, ord: child.ord });
        store.run('UPDATE page_blocks SET parent=?,ord=? WHERE id=?', left.id, ++order, child.id);
      }
    }
    store.run('INSERT INTO page_joins VALUES(?,?,?,?,?)', node.id, left.id, node.version, rev, i);
    store.run('UPDATE page_blocks SET deleted=1 WHERE id=?', node.id);
  }
  const value = combine(values);
  need(value.text.length <= 32000, 'The joined block is too long');
  store.putText(left.id, value, rev);
  store.next('structure');
  return { kind: 'unjoin', block: left.id, base: rev, prior, inherited };
}

export function unjoinRows(store, page, left, op) {
  const prior = op.prior;
  if (store.one('SELECT 1 FROM page_splits WHERE source=? AND cut>=? LIMIT 1', left.id, op.base))
    moved();
  const originals = prior.map((n) => store.textAt(n.id, n.version));
  const base = store.textAt(left.id, op.base),
    head = store.textAt(left.id, left.version);
  const restored = reconcile(base, head, combine(originals));
  const owners = new Map(originals.flatMap((v, i) => v.ids.map((id) => [id, i])));
  // Attribute concurrently inserted characters to their adjacent original block.
  const chunks = prior.map(() => ({ ids: [], chars: [] }));
  let current = 0,
    next = prior.length - 1;
  const following = new Array(restored.ids.length);
  for (let i = restored.ids.length - 1; i >= 0; i--) {
    next = owners.get(restored.ids[i]) ?? next;
    following[i] = next;
  }
  for (const [i, id] of restored.ids.entries()) {
    current = owners.get(id) ?? (i === 0 ? following[i] : current);
    chunks[current].ids.push(id);
    chunks[current].chars.push(restored.text[i]);
  }
  for (const [i, record] of prior.entries()) {
    const node = store.nodes.get(record.id);
    if (i > 0) {
      const link = store.one('SELECT target FROM page_joins WHERE source=?', record.id);
      if (!node?.deleted || link?.target !== left.id || node.parent !== record.parent) moved();
      store.run('UPDATE page_blocks SET deleted=0 WHERE id=?', record.id);
      store.run('DELETE FROM page_joins WHERE source=?', record.id);
      store.run(
        'INSERT INTO page_unjoins VALUES(?,?,?,?,?)',
        left.id,
        record.id,
        op.base,
        left.version,
        i,
      );
    }
    if (!node || node.parent !== record.parent) moved();
    const value = { ids: chunks[i].ids, text: chunks[i].chars.join('') };
    need(value.text.length <= 32000, 'The restored block is too long', 409);
    store.putText(record.id, value, store.next('text'));
  }
  store.tree();
  for (const record of prior) {
    store.require(record.id);
    if (store.pageOf(record.id)?.id !== page) moved();
  }
  for (const child of op.inherited) {
    const node = store.nodes.get(child.id);
    if (node && !node.deleted && node.parent === left.id)
      store.run('UPDATE page_blocks SET parent=?,ord=? WHERE id=?', child.parent, child.ord, child.id);
  }
  store.next('structure');
  return null;
}
