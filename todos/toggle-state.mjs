export function toggleState(storage) {
  // Keep explicit folds from sessions started before per-toggle defaults existed.
  const closedKey = 'todos-closed-toggles';
  const openKey = 'todos-open-toggles';
  const closed = new Set(JSON.parse(storage.getItem(closedKey) || '[]'));
  const open = new Set(JSON.parse(storage.getItem(openKey) || '[]'));
  function set(block, collapsed) {
    closed.delete(block);
    open.delete(block);
    if (collapsed === true) closed.add(block);
    if (collapsed === false) open.add(block);
    storage.setItem(closedKey, JSON.stringify([...closed]));
    storage.setItem(openKey, JSON.stringify([...open]));
  }
  function isCollapsed(block) {
    return !!block?.type?.startsWith('toggle') &&
      (closed.has(block.id) || (!open.has(block.id) && !!block.startCollapsed));
  }
  function reveal(block) {
    if (isCollapsed(block)) set(block.id, false);
  }
  return { isCollapsed, set, reveal };
}

export function unfoldedRows(rows, foldedIds = []) {
  if (!foldedIds.length) return rows;
  const folded = new Set(foldedIds);
  const hidden = new Set();
  return rows.filter(node => {
    if (hidden.has(node.parent)) {
      hidden.add(node.id);
      return false;
    }
    if (folded.has(node.id) && node.type.startsWith('toggle')) hidden.add(node.id);
    return true;
  });
}

// Only actual list items repeat their marker on a new line. Toggle content is ordinary text.
export function continuationType(type) {
  return ['todo', 'bullet', 'number'].includes(type) ? type : 'paragraph';
}

// A folded label is the entire visible subtree only when the native selection
// starts and ends on that label and covers every displayed character.
export function coversFoldedLabel(row, selection, length) {
  return !!row?.type.startsWith('toggle') && !row.open && length > 0 &&
    selection.start.id === selection.end.id && selection.start.at === 0 && selection.end.at === length;
}
