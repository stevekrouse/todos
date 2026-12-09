import { need, boardOwner, uuid } from './page-store.mjs';

export function visibleRows(store, page) {
  return [store.nodes.get(page), ...store.descend(page, true)];
}
const content = (text) => typeof text === 'string' && text.trim() && text.length <= 12000;
const now = () => new Date().toISOString();

function selection(store, page, anchor, block) {
  if (!anchor) return null;
  const rows = visibleRows(store, page);
  const start = rows.findIndex((x) => x.id === anchor.start?.block);
  const end = rows.findIndex((x) => x.id === anchor.end?.block);
  need(start !== -1 && end >= start && block === anchor.start.block, 'Select text on this page');
  const segments = rows.slice(start, end + 1).map((node) => {
    const a = node.id === anchor.start.block ? anchor.start : null;
    const b = node.id === anchor.end.block ? anchor.end : null;
    const version = a?.version ?? b?.version ?? node.version;
    need(!a || !b || a.version === b.version);
    const value = store.textAt(node.id, version);
    const from = a?.at ?? 0,
      to = b?.at ?? value.text.length;
    need(
      Number.isInteger(from) &&
        Number.isInteger(to) &&
        from >= 0 &&
        to >= from &&
        to <= value.text.length,
      'Selection moved; select it again',
      409,
    );
    return { block: node.id, version, from, to, quote: value.text.slice(from, to) };
  });
  need(
    segments.some((x) => x.to > x.from),
    'Select some text',
  );
  return segments;
}

function addComment(store, id, thread, parent, actor, text) {
  need(uuid(id) && content(text), 'Write a comment');
  need(!store.one('SELECT id FROM page_comments WHERE id=?', id), 'Comment already exists', 409);
  const at = now();
  store.run(
    'INSERT INTO page_comments(id,thread,parent,text,actor,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?)',
    id,
    thread,
    parent,
    text.trim(),
    actor.id,
    at,
    at,
  );
}

function splitFamily(store, id) {
  const queue = [id],
    list = [],
    seen = new Set();
  for (let index = 0; index < queue.length; index++) {
    const block = queue[index];
    if (seen.has(block)) continue;
    seen.add(block);
    list.push(block);
    queue.push(
      ...store
        .rows('SELECT target FROM page_splits WHERE source=? ORDER BY cut', block)
        .map((x) => x.target),
      ...store
        .rows(
          'SELECT target FROM page_joins WHERE source=? UNION SELECT target FROM page_unjoins WHERE source=?',
          block,
          block,
        )
        .map((x) => x.target),
    );
  }
  return list;
}

function joinDestination(store, id) {
  const seen = new Set();
  while (store.nodes.get(id)?.deleted && !seen.has(id)) {
    seen.add(id);
    const link = store.one('SELECT target FROM page_joins WHERE source=?', id);
    if (!link) return;
    id = link.target;
  }
  return id;
}

function locate(store, thread, page, rows) {
  const specs = thread.anchor ? JSON.parse(thread.anchor) : null;
  const visible = new Set(rows.map((x) => x.id));
  if (!specs) {
    if (visible.has(thread.block)) return { block: thread.block, detached: false };
    const joined = joinDestination(store, thread.block);
    if (joined && visible.has(joined)) return { block: joined, detached: false };
    return thread.page === page && !store.chain(thread.block).length
      ? { block: thread.block, detached: true }
      : null;
  }
  let first,
    last,
    remaining = 0,
    originalCount = 0,
    survivingCount = 0;
  const segments = [];
  let splitScope = false;
  for (const spec of specs) {
    const base = store.textAt(spec.block, spec.version);
    const original = new Set(base.ids.slice(spec.from, spec.to));
    originalCount += original.size;
    const results = [];
    let missing = true;
    for (const id of splitFamily(store, spec.block)) {
      const node = store.nodes.get(id);
      if (!node || node.deleted) continue;
      const head = store.textAt(id, node.version).ids;
      let from = -1,
        to = -1,
        found = 0;
      for (let i = 0; i < head.length; i++)
        if (original.has(head[i])) {
          found++;
          if (from === -1) from = i;
          to = i + 1;
        }
      if (from < 0) continue;
      missing = false;
      if (!visible.has(id)) {
        splitScope = true;
        continue;
      }
      survivingCount += found;
      results.push({ block: id, version: node.version, from, to });
    }
    // If all selected words disappeared, the original block still controls
    // who may read the stored quote. Never route recovery by quote matching.
    if (missing && !visible.has(joinDestination(store, spec.block))) splitScope = true;
    results.sort(
      (a, b) => rows.findIndex((x) => x.id === a.block) - rows.findIndex((x) => x.id === b.block),
    );
    for (const r of results) {
      first ??= { block: r.block, at: r.from, version: r.version };
      last = { block: r.block, at: r.to, version: r.version };
      segments.push(r);
      remaining++;
    }
  }
  if (splitScope) {
    if (thread.page !== page) return null;
    return { block: thread.block, detached: true };
  }
  const fallback = joinDestination(store, thread.block) || thread.block;
  if (!remaining && !visible.has(fallback)) return null;
  // A wholesale replacement can retain an incidental letter from a diff. Do
  // not highlight unrelated words as though the original passage survived.
  if (survivingCount * 2 < originalCount) return { block: first?.block || fallback, detached: true };
  return {
    block: first?.block || fallback,
    detached: !remaining,
    anchor: remaining ? { start: first, end: last } : null,
    segments,
  };
}

export function discussions(store, page) {
  const rows = visibleRows(store, page);
  const result = [];
  // A shared page can acquire an anchored discussion when its block is moved.
  const candidates = store.rows(
    `WITH RECURSIVE
      visible(id,type) AS (
        SELECT id,type FROM page_blocks WHERE id=?
        UNION ALL SELECT c.id,c.type FROM page_blocks c JOIN visible p ON c.parent=p.id
          WHERE c.deleted=0 AND (p.type!='page' OR p.id=?)
      ), original(id) AS (
        SELECT id FROM visible UNION SELECT s.source FROM page_splits s JOIN original o ON o.id=s.target
        UNION SELECT j.source FROM page_joins j JOIN original o ON o.id=j.target
        UNION SELECT u.source FROM page_unjoins u JOIN original o ON o.id=u.target
      )
      SELECT * FROM page_threads WHERE block IN (SELECT id FROM original) OR page=? ORDER BY rowid`,
    page,
    page,
    page,
  );
  for (const t of candidates) {
    const location = locate(store, t, page, rows);
    if (!location) continue;
    const comments = store
      .rows(
        'SELECT * FROM page_comments WHERE thread=? ORDER BY rowid',
        t.id,
      )
      .map((x) => ({
        id: x.id,
        parent: x.parent,
        text: x.deleted ? '' : x.text,
        deleted: !!x.deleted,
        actor: boardOwner,
        createdAt: x.createdAt,
        updatedAt: x.updatedAt,
      }));
    result.push({
      id: t.id,
      quote: t.quote,
      resolved: !!t.resolved,
      creator: t.creator,
      comments,
      ...location,
    });
  }
  return result;
}

export function commentOperation(store, page, actor, op) {
  store.require(page);
  if (op.kind === 'thread') {
    need(
      uuid(op.thread) && uuid(op.block) && visibleRows(store, page).some((n) => n.id === op.block),
      'Select a block on this page',
    );
    need(!store.one('SELECT id FROM page_threads WHERE id=?', op.thread), 'Thread already exists', 409);
    const segments = selection(store, page, op.anchor, op.block);
    const quote = segments?.map((s) => s.quote).join('\n') || '';
    need(quote.length <= 16000, 'Selection is too long');
    store.run(
      'INSERT INTO page_threads VALUES (?,?,?,?,?,0,?)',
      op.thread,
      op.block,
      page,
      segments ? JSON.stringify(segments) : null,
      quote,
      actor.id,
    );
    addComment(store, op.id, op.thread, null, actor, op.text);
    return;
  }
  const thread = discussions(store, page).find((x) => x.id === op.thread);
  need(thread, 'Thread not found', 404);
  if (op.kind === 'reply') {
    need(
      thread.comments.some((x) => x.id === op.parent),
      'Reply target not found',
      404,
    );
    addComment(store, op.comment, op.thread, op.parent, actor, op.text);
  } else if (op.kind === 'resolve') {
    need(typeof op.resolved === 'boolean');
    store.run('UPDATE page_threads SET resolved=? WHERE id=?', +op.resolved, op.thread);
  } else {
    const target = thread.comments.find((x) => x.id === op.comment);
    need(target && !target.deleted, 'Comment not found', 404);
    if (op.kind === 'deleteComment')
      store.run("UPDATE page_comments SET text='',deleted=1,updatedAt=? WHERE id=?", now(), target.id);
    else {
      need(content(op.text), 'Write a comment');
      store.run(
        'UPDATE page_comments SET text=?,updatedAt=? WHERE id=?',
        op.text.trim(),
        now(),
        target.id,
      );
    }
  }
}
