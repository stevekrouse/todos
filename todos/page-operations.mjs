import {blockConversion} from './block-conversion.mjs';
import {validCrop, sameCrop} from './model.mjs';
import { joinRows, unjoinRows, joinedTarget, followingJoinAtom } from './page-joins.mjs';
import { continuationType } from './toggle-state.mjs';
import { editIdentity, reconcile } from './page-sequence.mjs';
import { need, fail, types, uuid } from './page-store.mjs';
import { visibleRows, commentOperation } from './page-discussions.mjs';

const commentKinds = new Set(['thread', 'reply', 'editComment', 'deleteComment', 'resolve']);
function textSize(type, text) {
  need(typeof text === 'string' && text.length <= (type === 'page' ? 500 : 32000), 'Text is too long');
}
function blockAfter(store, node) {
  return { parent: node.parent, column: node.column_name, before: store.nextSibling(node) };
}

function bulkDelete(store, page, op, restoring) {
  need(Array.isArray(op.roots) && op.roots.length && op.roots[0] === op.block &&
    op.roots.every(uuid) && new Set(op.roots).size === op.roots.length, 'Invalid selected blocks');
  const roots = new Set(op.roots);
  for (const id of roots) {
    const node = store.nodes.get(id);
    need(node?.parent && !!node.deleted === restoring &&
      store.pageOf(node.parent)?.id === page &&
      !store.chain(node.parent).some(parent => roots.has(parent.id)), 'A selected block moved or was removed', 409);
    store.require(node.parent);
  }
  store.run('UPDATE page_blocks SET deleted=? WHERE id IN (SELECT value FROM json_each(?))',
    +!restoring, JSON.stringify(op.roots));
  store.next('structure');
  return {kind:restoring ? 'deleteBlocks' : 'restoreBlocks', block:op.block, roots:op.roots};
}
function move(store, node, op) {
  const parent = op.parent;
  need(parent === null || uuid(parent));
  if (parent === null)
    need(node.type === 'page', 'Only pages can be placed on the board');
  else {
    store.require(parent);
    store.materialize(parent);
    need(!['divider', 'photo'].includes(store.nodes.get(parent).type), 'This block cannot contain children');
    need(!store.chain(parent).some((x) => x.id === node.id), 'A block cannot contain itself', 409);
  }
  if (op.fromParent !== undefined)
    need(op.fromParent === node.parent, 'The block has already moved', 409);
  if (op.fromBefore !== undefined)
    need((store.nextSibling(node) ?? null) === op.fromBefore, 'The block order has changed', 409);
  const old = blockAfter(store, node);
  const oldPage = store.pageOf(node.parent)?.id;
  store.position(node.id, parent, op.before, op.column || null);
  store.tree();
  store.next('structure');
  store.touch(oldPage);
  store.touch(store.pageOf(parent)?.id);
  return { kind: 'move', block: node.id, ...old, fromParent: parent,
    ...(op.mobileHistory ? {fromBefore:store.nextSibling(store.nodes.get(node.id)) ?? null} : {}) };
}

function textGroup(store, node, base) {
  const group = [];
  const stack = [{ node, base }];
  const seen = new Set();
  while (stack.length) {
    const { node: next, base: cut } = stack.pop();
    if (seen.has(next.id)) continue;
    seen.add(next.id);
    need(
      store.chain(next.id).length,
      'A split section has moved. Keep this draft and reopen its page.',
      409,
    );
    need(
      store.pageOf(next.id)?.id === store.pageOf(node.id)?.id,
      'A split section has moved to another page. Keep this draft.',
      409,
    );
    group.push({ node: next, ...store.textAt(next.id, next.version) });
    const children = store.rows(
      'SELECT target,cut FROM page_splits WHERE source=? AND cut>=? ORDER BY cut ASC',
      next.id,
      cut,
    );
    const restored = store.rows(
      'SELECT target,first as cut FROM page_unjoins WHERE source=? AND first<=? AND last>=? ORDER BY ord DESC',
      next.id,
      cut,
      cut,
    );
    for (const c of [...children, ...restored]) {
      const target = joinedTarget(store, store.nodes.get(c.target));
      need(
        target && store.chain(target.id).length,
        'A split section was removed. Keep this draft.',
        409,
      );
      stack.push({ node: target, base: c.cut });
    }
  }
  return group;
}
function textEdit(store, node, actor, op, inverse = false, source = node) {
  need(Number.isSafeInteger(op.base));
  const base = inverse ? store.textAt(source.id, op.base) : store.clientText(actor, source.id, op.base);
  const group = textGroup(store, node, op.base);
  const head = { ids: group.flatMap((g) => g.ids), text: group.map((g) => g.text).join('') };
  const rev = store.next('text');
  let desired;
  if (inverse) desired = store.textAt(node.id, op.restore);
  else {
    textSize(node.type, op.text);
    desired = editIdentity(base, op.text, rev);
  }
  const fence = followingJoinAtom(store, source.id, op.base, head);
  if (fence && !base.ids.includes(fence)) {
    const char = head.text[head.ids.indexOf(fence)];
    base.ids.push(fence);
    base.text += char;
    desired.ids.push(fence);
    desired.text += char;
  }
  const merged = reconcile(base, head, desired);
  const owners = new Map(group.flatMap((g, i) => g.ids.map((id) => [id, i])));
  const chunks = group.map(() => ({ ids: [], chars: [] }));
  let slot = group.length - 1;
  for (let i = merged.ids.length - 1; i >= 0; i--) {
    const id = merged.ids[i];
    slot = owners.get(id) ?? slot;
    chunks[slot].ids.push(id);
    chunks[slot].chars.push(merged.text[i]);
  }
  const inverses = [];
  for (let i = 0; i < chunks.length; i++) {
    const id = group[i].node.id,
      old = group[i].node.version;
    const value = { ids: chunks[i].ids.reverse(), text: chunks[i].chars.reverse().join('') };
    textSize(group[i].node.type, value.text);
    if (value.text === group[i].text && value.ids.every((v, j) => v === group[i].ids[j])) continue;
    const version = i === 0 ? rev : store.next('text');
    store.putText(id, value, version);
    inverses.push({ kind: 'revertText', block: id, base: version, restore: old });
    if (group[i].node.type === 'page') store.touch(store.nearestParentPage(id)?.id);
  }
  return inverses.length ? { kind: 'restoreTextGroup', items: inverses } : null;
}

function split(store, node, op, actor) {
  need(
    node.type !== 'page' &&
      !['divider', 'photo'].includes(node.type) &&
      uuid(op.newBlock) &&
      !store.nodes.has(op.newBlock),
    'Cannot split this block',
  );
  const base = store.clientText(actor, node.id, op.base);
  need(Number.isInteger(op.at) && op.at >= 0 && op.at <= base.ids.length);
  const head = store.textAt(node.id, node.version);
  const live = new Map(head.ids.map((id, i) => [id, i]));
  const at = base.ids.slice(op.at).reduce((p, id) => p ?? live.get(id), undefined) ?? head.ids.length;
  const parent = op.asFirstChild ? node.id : node.parent;
  const before = op.asFirstChild
    ? (store.children.get(node.id) || []).find(child => !child.deleted)?.id
    : store.nextSibling(node);
  const splitVersion = store.next('text');
  const suffix = op.leftSuffix ?? '',
    prefix = op.rightPrefix ?? '';
  need(typeof suffix === 'string' && typeof prefix === 'string', 'Invalid split formatting');
  const markers = suffix + prefix;
  // Each inserted Markdown delimiter receives its own character identity. Undo
  // can remove just these delimiters after a collaborator edits either side.
  const inserted = Array.from({ length: markers.length }, (_, i) => splitVersion + ':' + i);
  const left = {
    text: head.text.slice(0, at) + suffix,
    ids: [...head.ids.slice(0, at), ...inserted.slice(0, suffix.length)],
  };
  const right = {
    text: prefix + head.text.slice(at),
    ids: [...inserted.slice(suffix.length), ...head.ids.slice(at)],
  };
  textSize(node.type, left.text);
  textSize(node.type, right.text);
  store.putText(node.id, left, splitVersion);
  store.addNode({ id: op.newBlock, parent, type: continuationType(node.type) }, right);
  store.run('INSERT INTO page_splits VALUES(?,?,?)', node.id, op.newBlock, node.version);
  store.tree();
  store.position(op.newBlock, parent, before);
  store.next('structure');
  return {
    kind: 'unsplit',
    block: node.id,
    other: op.newBlock,
    ...(op.asFirstChild && {asFirstChild: true}),
    ...(markers ? { markerVersion: splitVersion } : {}),
  };
}

const historyAtoms = new Set(['page','photo','divider']);
function safeMobileReplay(store, page, action) {
  if (!action) return false;
  if (['restoreTextGroup','check','setToggleDefault'].includes(action.kind)) return true;
  if (action.kind === 'convert') return !!action.expectedType &&
    !historyAtoms.has(action.expectedType) && !historyAtoms.has(action.type);
  if (action.kind === 'move') return action.fromBefore !== undefined &&
    action.fromParent && action.parent &&
    store.pageOf(action.parent)?.id === page && store.pageOf(action.fromParent)?.id === page;
  if (action.kind === 'editBlocks') return action.steps.length > 0 &&
    action.steps.every(step => step?.kind !== 'editBlocks' && safeMobileReplay(store,page,step));
  return false;
}

function dispatch(store, page, actor, op, internal = false) {
  if (commentKinds.has(op.kind)) {
    commentOperation(store, page, actor, op);
    return null;
  }
  store.require(page);
  if (op.kind === 'pasteBlocks' || (internal && op.kind === 'restorePaste')) {
    need(Array.isArray(op.steps) && op.steps.length && op.steps.length <= 2000, 'Invalid pasted blocks');
    const inverse = [], touched = new Set();
    for (const original of op.steps) {
      need(original && (internal || ['create','text','convert','check','split','replaceRange','deleteBlocks'].includes(original.kind)),
        'Invalid paste edit');
      const step = {...original};
      if (!internal && touched.has(step.block) && ['text','split'].includes(step.kind))
        step.base = store.nodes.get(step.block)?.version;
      const undo = dispatch(store, page, actor, step, internal);
      if (undo) inverse.unshift(undo);
      store.tree();
      if (['create','text','split'].includes(step.kind)) touched.add(step.block);
      if (step.newBlock) touched.add(step.newBlock);
    }
    return inverse.length ? {kind:'restorePaste', steps:inverse} : null;
  }
  if (op.kind === 'deleteBlocks' || (internal && op.kind === 'restoreBlocks'))
    return bulkDelete(store, page, op, internal && op.kind === 'restoreBlocks');
  if (op.kind === 'editBlocks') {
    need(Array.isArray(op.steps) && op.steps.length && op.steps.length <= 2000, 'Invalid group of blocks');
    need(op.steps.some(step => step?.block === op.block) && visibleRows(store, page).some(node => node.id === op.block),
      'Selected blocks must belong to this page', 409);
    const inverse = [];
    for (const step of op.steps) {
      need(step && ['move','convert'].includes(step.kind), 'Invalid block edit');
      if (step.kind === 'move') {
        need(step.parent && (step.parent === page || store.pageOf(step.parent)?.id === page),
          'Move blocks within the current page', 409);
      } else if (!internal) {
        const policy = blockConversion(store.nodes.get(step.block)?.type, step.type, {group:true});
        need(policy.allowed, policy.reason);
      }
      const action = dispatch(store, page, actor, {...step, mobileHistory: op.mobileHistory}, internal);
      if (action) inverse.push(action);
      store.tree();
    }
    return inverse.length ? {kind:'editBlocks', block:op.block, steps:inverse.reverse()} : null;
  }
  if (op.kind === 'undo') {
    const base = "SELECT seq,inverse FROM page_logs WHERE actor=? AND page=? AND inverse IS NOT NULL AND undone=0 AND kind<>'undo'";
    if (op.moveId !== undefined) need(uuid(op.moveId), 'Invalid move to undo');
    if (op.targetId !== undefined) need(uuid(op.targetId), 'Invalid edit to undo');
    const entry = op.moveId
      ? store.one(base + " AND kind IN ('move', 'redoMove', 'demoteCover') AND opid=?", actor.id, page, op.moveId)
      : op.targetId
        ? store.one(base + ' AND opid=?', actor.id, page, op.targetId)
        : store.one(base + ' ORDER BY seq DESC LIMIT 1', actor.id, page);
    need(entry, 'Nothing to undo on this page', 409);
    const action = {...JSON.parse(entry.inverse), mobileHistory: op.textHistory === true};
    const redo = dispatch(store, page, actor, action, true);
    store.run('UPDATE page_logs SET undone=1 WHERE seq=?', entry.seq);
    return op.moveId || redo?.kind === 'deleteBlocks' ||
      (op.textHistory === true && safeMobileReplay(store, page, redo)) ? redo : null;
  }
  if (op.kind === 'redo') {
    // A new edit starts a new redo branch. Never skip an unsupported undo to
    // replay an older, unrelated change, and never replay another actor's undo.
    const entry = store.one(`
      SELECT seq,inverse FROM page_logs WHERE actor=? AND page=? AND kind='undo' AND undone=0
      AND seq > (SELECT COALESCE(MAX(seq),0) FROM page_logs WHERE actor=? AND page=?
        AND kind NOT IN ('undo','redo') AND inverse IS NOT NULL)
      ORDER BY seq DESC LIMIT 1`, actor.id, page, actor.id, page);
    const action = entry?.inverse && JSON.parse(entry.inverse);
    need(action?.kind === 'deleteBlocks' ||
      (op.textHistory === true && safeMobileReplay(store,page,action)),
      'Nothing to redo on this page', 409);
    const inverse = dispatch(store, page, actor, op.textHistory === true
      ? {...action, mobileHistory:true} : action, true);
    store.run('UPDATE page_logs SET undone=1 WHERE seq=?', entry.seq);
    return inverse;
  }
  if (op.kind === 'redoMove') {
    need(uuid(op.moveId), 'Invalid move to redo');
    const entry = store.one(
      "SELECT seq,inverse FROM page_logs WHERE actor=? AND page=? AND opid=? AND kind='undo' AND undone=0",
      actor.id, page, op.moveId,
    );
    const action = entry?.inverse && JSON.parse(entry.inverse);
    need(action?.kind === 'move', 'Nothing to redo on this page', 409);
    const inverse = dispatch(store, page, actor, action, true);
    store.run('UPDATE page_logs SET undone=1 WHERE seq=?', entry.seq);
    return inverse;
  }
  if (internal && op.kind === 'restoreTextGroup') {
    const items = [];
    for (const item of op.items) {
      const inverse = dispatch(store, page, actor, item, true);
      if (inverse?.kind === 'restoreTextGroup') items.unshift(...inverse.items);
      store.tree();
    }
    return items.length ? { kind: 'restoreTextGroup', items } : null;
  }
  if (op.kind === 'demoteCover') {
    const cover = store.nodes.get(page).photo;
    need(cover, 'The cover photo has already moved', 409);
    need(uuid(op.block) && !store.nodes.has(op.block), 'Choose a new photo block', 409);
    const parent = store.nodes.get(op.parent);
    need(parent && store.pageOf(parent.id)?.id === page &&
      !['divider', 'photo'].includes(parent.type), 'Choose a position inside this page', 409);
    store.require(parent.id);
    let before = op.before;
    // An unmaterialized offline card knows its Markdown block order but has no server block IDs yet.
    if (op.beforeIndex !== undefined) {
      need(before == null && Number.isSafeInteger(op.beforeIndex) && op.beforeIndex >= 0,
        'Invalid photo position');
      before = (store.children.get(parent.id) || []).filter(child => !child.deleted)[op.beforeIndex]?.id;
    }
    store.addNode({id:op.block, parent:parent.id, type:'photo', photo:cover});
    store.position(op.block, parent.id, before);
    store.run('UPDATE page_photo_crops SET block=? WHERE block=?', op.block, page);
    store.run('UPDATE page_blocks SET photo=NULL WHERE id=?', page);
    store.next('structure');
    return {kind:'restoreCover', block:op.block, photo:cover};
  }
  if (op.kind === 'create') {
    const parent = store.nodes.get(op.parent);
    need(parent && visibleRows(store, page).some((b) => b.id === parent.id), 'Parent not found', 404);
    store.require(parent.id);
    need(
      !['divider', 'photo'].includes(parent.type) && types.has(op.type) && uuid(op.block) && !store.nodes.has(op.block),
      'Invalid new block',
    );
    textSize(op.type, op.text ?? '');
    store.addNode({
      id: op.block,
      parent: parent.id,
      type: op.type,
      text: op.text || '',
      checked: op.checked === true,
    });
    store.position(op.block, parent.id, op.before);
    store.touch(store.pageOf(parent.id)?.id);
    store.next('structure');
    return { kind: 'delete', block: op.block, created: true };
  }
  let node = store.nodes.get(op.block);
  if (node?.deleted && op.kind === 'text') {
    const source = node;
    node = joinedTarget(store, source);
    need(node && store.pageOf(node.id)?.id === page, 'Block not found', 404);
    store.require(node.id);
    return textEdit(store, node, actor, op, false, source);
  }
  need(node, 'Block not found', 404);
  if (internal && op.kind === 'restore') {
    need(node.deleted && node.parent, 'This block can no longer be restored here', 409);
    store.require(node.parent);
    need(store.pageOf(node.parent)?.id === page, 'This block moved to another page', 409);
    store.run('UPDATE page_blocks SET deleted=0 WHERE id=?', node.id);
    store.tree();
    store.next('structure');
    return null;
  }
  store.require(node.id);
  need(
    visibleRows(store, page).some((x) => x.id === node.id) || (internal && op.kind === 'move'),
    'Block is outside this page',
    404,
  );
  if (internal && op.kind === 'restoreCover') {
    need(!store.nodes.get(page).photo && node.type === 'photo' && node.photo === op.photo &&
      store.pageOf(node.id)?.id === page, 'The photo changed or moved to another page', 409);
    store.run('UPDATE page_blocks SET deleted=1, photo=NULL WHERE id=?', node.id);
    store.run('UPDATE page_photo_crops SET block=? WHERE block=?', page, node.id);
    store.run('UPDATE page_blocks SET photo=? WHERE id=?', op.photo, page);
    store.next('structure');
    return null;
  }
  if (op.kind === 'crop') {
    need(node.photo && (node.id === page || node.type === 'photo'), 'The photo moved or was removed', 409);
    need((validCrop(op.crop) || (internal && op.crop === null)) &&
      (op.before === null || validCrop(op.before)), 'Invalid photo crop');
    const before = node.crop_rect ? JSON.parse(node.crop_rect) : null;
    if ((op.onlyIfUnset && before) || sameCrop(before, op.crop)) return null;
    need(sameCrop(before, op.before), 'Another device edited the crop', 409);
    store.setCrop(node.id, op.crop);
    return op.onlyIfUnset ? null : {kind:'crop', block:node.id, crop:before, before:op.crop};
  }
  if (op.kind === 'text' || (internal && op.kind === 'revertText'))
    return textEdit(store, node, actor, op, internal);
  if (op.kind === 'join' || op.kind === 'replaceRange') return joinRows(store, page, actor, node, op);
  if (internal && op.kind === 'unjoin') return unjoinRows(store, page, node, op);
  if (op.kind === 'split') return split(store, node, op, actor);
  if (internal && op.kind === 'unsplit') {
    const other = store.nodes.get(op.other);
    need(
      other &&
        !other.deleted &&
        (op.asFirstChild
          ? other.parent === node.id && store.children.get(node.id)?.find(child => !child.deleted)?.id === other.id
          : other.parent === node.parent && store.nextSibling(node) === other.id) &&
        !store.descend(other.id).length,
      'The split block has moved or acquired children',
      409,
    );
    store.require(other.id);
    const left = store.textAt(node.id, node.version),
      right = store.textAt(other.id, other.version);
    const value = { ids: [], text: '' };
    for (const side of [left, right]) {
      for (const [i, id] of side.ids.entries()) {
        if (op.markerVersion && id.startsWith(op.markerVersion + ':')) continue;
        value.ids.push(id);
        value.text += side.text[i];
      }
    }
    textSize(node.type, value.text);
    const revision = store.next('text');
    store.putText(node.id, value, revision);
    store.run('INSERT INTO page_joins VALUES(?,?,?,?,?)', other.id, node.id, other.version, revision, 1);
    store.run('UPDATE page_blocks SET deleted=1 WHERE id=?', other.id);
    store.run('DELETE FROM page_splits WHERE target=?', other.id);
    store.next('structure');
    return null;
  }
  if (op.kind === 'move') return move(store, node, op);
  if (op.kind === 'convert') {
    if (op.expectedType) need(node.type === op.expectedType, 'The block type has changed', 409);
    const inverseOfPageConversion = internal && op.expectedType === 'page' && node.type === 'page' &&
      !!node.parent &&
      !store.one('SELECT 1 FROM page_threads WHERE page=? LIMIT 1', node.id) &&
      !store.one('SELECT 1 FROM page_logs WHERE page=? LIMIT 1', node.id);
    const policy = blockConversion(node.type, op.type, {
      text:store.label(node.id), hasChildren:store.descend(node.id).length > 0,
      hasStoredMedia:!!node.photo, hasDiscussion:!!store.one('SELECT 1 FROM page_threads WHERE block=? LIMIT 1', node.id),
      safePageInverse:inverseOfPageConversion,
    });
    need(policy.allowed, policy.reason, node.type === 'photo' && node.photo ? 409 : 400);
    if (policy.reason === 'same') return null;
    if (policy.reason === 'image-wrap') {
      need(uuid(op.wrap) && !store.nodes.has(op.wrap),
        'Choose a block type that can contain the photo', 409);
      if (op.fromParent !== undefined) need(node.parent === op.fromParent, 'The photo has already moved', 409);
      const created = dispatch(store, page, actor, {
        kind: 'create', block: op.wrap, parent: node.parent, before: node.id, type: op.type, text: '',
      });
      store.tree();
      const moved = dispatch(store, page, actor, {
        kind: 'move', block: node.id, parent: op.wrap, fromParent: node.parent,
      });
      return { kind: 'restorePaste', steps: [moved, created] };
    }
    if (op.type === 'page') textSize('page', store.label(node.id));
    store.run('UPDATE page_blocks SET type=? WHERE id=?', op.type, node.id);
    return { kind: 'convert', block: node.id, type: node.type, expectedType: op.type };
  }
  if (op.kind === 'setToggleDefault') {
    need(node.type.startsWith('toggle') && typeof op.collapsed === 'boolean', 'Select a toggle block');
    const previous = !!node.start_collapsed;
    if (op.expected !== undefined) need(op.expected === previous, 'The toggle default has changed', 409);
    if (op.collapsed) store.run('INSERT OR IGNORE INTO page_collapsed_defaults VALUES (?)', node.id);
    else store.run('DELETE FROM page_collapsed_defaults WHERE block=?', node.id);
    return previous === op.collapsed ? null :
      { kind: 'setToggleDefault', block: node.id, collapsed: previous, expected: op.collapsed };
  }
  if (op.kind === 'check') {
    need(node.type === 'todo' && typeof op.checked === 'boolean');
    if (op.expectedChecked !== undefined)
      need(!!node.checked === op.expectedChecked, 'The checkbox has changed', 409);
    store.run('UPDATE page_blocks SET checked=? WHERE id=?', +op.checked, node.id);
    return { kind: 'check', block: node.id, checked: !!node.checked, expectedChecked: op.checked };
  }
  if (op.kind === 'archive') {
    need(node.type === 'page' && !node.parent, 'Only board cards can be archived');
    store.run('UPDATE page_blocks SET deleted=1 WHERE id=?', node.id);
    store.next('structure');
    return null;
  }
  if (op.kind === 'delete') {
    need(node.parent, 'Archive top-level cards from the board');
    need(!op.created || internal);
    if (internal && op.created) {
      need(!store.descend(node.id).length, 'This block has acquired children', 409);
    }
    store.run('UPDATE page_blocks SET deleted=1 WHERE id=?', node.id);
    store.next('structure');
    return { kind: 'restore', block: node.id };
  }
  fail(400, 'Unknown page action');
}

export function operate(store, page, actor, op) {
  need(uuid(op.id) && typeof op.kind === 'string', 'Invalid operation');
  const prev = store.one('SELECT actor,page FROM page_logs WHERE opid=?', op.id);
  if (prev) {
    need(prev.actor === actor.id && prev.page === page, 'Conflicting operation ID', 409);
    return false;
  }
  const candidate = store.nodes.get(op.block);
  const before = op.kind === 'text' ? joinedTarget(store, candidate) : candidate;
  const old = before && {
    id: before.id,
    version: before.version,
    checked: before.checked,
    type: before.type,
  };
  const inverse = dispatch(store, page, actor, op);
  if (!inverse && (op.kind === 'convert' ||
      (op.kind === 'editBlocks' && op.steps.every(step => step.kind === 'convert')))) return false;
  const after =
    op.block &&
    store.one('SELECT version,checked,type FROM page_blocks WHERE id=?', before?.id || op.block);
  const changes = [];
  if (op.kind === 'move' && before?.parent === null && op.parent === null)
    changes.push({ block: before.id, field: 'column', before: before.column_name, after: op.column });
  if (
    old &&
    after &&
    (old.version !== after.version || old.checked !== after.checked || old.type !== after.type)
  ) {
    changes.push({
      block: old.id,
      fromVersion: old.version,
      toVersion: after.version,
      fromType: old.type,
      toType: after.type,
      fromChecked: !!old.checked,
      toChecked: !!after.checked,
    });
  }

  store.run(
    'INSERT INTO page_logs(opid,actor,page,block,kind,detail,inverse,date) VALUES (?,?,?,?,?,?,?,?)',
    op.id,
    actor.id,
    page,
    before?.id || op.block || page,
    op.kind,
    JSON.stringify(changes),
    inverse ? JSON.stringify(inverse) : null,
    new Date().toISOString(),
  );
  store.touch(page);
  store.tree();
  const newPage = store.pageOf(op.block)?.id;
  if (newPage && newPage !== page) store.touch(newPage);
  return true;
}

