// Keep an attached image as its own block; only these target types make a
// meaningful editable parent for it. Divider, code and photo are not wrappers.
export const photoWrapTargets = new Set([
  'paragraph', 'heading1', 'heading2', 'heading3', 'bullet', 'number',
  'todo', 'quote', 'toggle', 'toggleHeading1', 'toggleHeading2',
  'toggleHeading3', 'page',
]);
