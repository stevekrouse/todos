import { marked } from 'marked';

// Keep unknown Markdown constructs and original links verbatim. The original
// Markdown also remains in the board history and in page_legacy.
export function importNotes(notes, root, add) {
  function visit(tokens, parent) {
    for (const item of tokens) {
      if (item.type === 'space') continue;
      if (item.type === 'list') {
        for (const entry of item.items) {
          const contents = [...entry.tokens];
          const first = contents[0];
          const label = first && ['text', 'paragraph'].includes(first.type) ? contents.shift().text : '';
          const child = add(
            parent,
            entry.task ? 'todo' : item.ordered ? 'number' : 'bullet',
            label,
            !!entry.checked,
          );
          visit(contents, child);
        }
      } else if (item.type === 'blockquote') {
        const contents = [...item.tokens];
        const label = contents[0]?.type === 'paragraph' ? contents.shift().text : '';
        visit(contents, add(parent, 'quote', label));
      } else if (item.type === 'code') add(parent, 'code', item.text);
      else if (item.type === 'hr') add(parent, 'divider', '');
      else if (item.type === 'heading' && item.depth <= 3)
        add(parent, 'heading' + item.depth, item.text);
      else
        add(
          parent,
          'paragraph',
          (['paragraph', 'text'].includes(item.type) ? item.text : item.raw).replace(/\n+$/, ''),
        );
    }
  }
  let tokens;
  try {
    tokens = marked.lexer(notes);
  } catch {
    add(root, 'paragraph', notes);
    return;
  }
  visit(tokens, root);
}

// Existing owner devices and the card history can still read a Markdown
// projection. A subpage is represented by a link; its body belongs to itself.
export function pageMarkdown(store, page) {
  const lines = [];
  const stack = [...(store.children.get(page) || [])].reverse().map((node) => ({ node, depth: 0 }));
  while (stack.length) {
    const { node, depth } = stack.pop();
    if (node.deleted) continue;
    const text = store.label(node.id);
    const indent = '  '.repeat(Math.min(depth, 40));
    const heading = node.type.match(/^(?:heading|toggleHeading)([1-3])$/);
    let value = text;
    if (node.type === 'page')
      value = '[' + (text || 'Untitled').replace(/\]/g, '\\]') + '](/todos/b/' + node.id + ')';
    else if (heading) value = '#'.repeat(Number(heading[1])) + ' ' + text;
    else if (node.type === 'todo') value = (node.checked ? '- [x] ' : '- [ ] ') + text;
    else if (node.type === 'bullet') value = '- ' + text;
    else if (node.type === 'number') value = '1. ' + text;
    else if (node.type === 'quote')
      value = text
        .split('\n')
        .map((x) => '> ' + x)
        .join('\n');
    else if (node.type === 'code') value = '\x60\x60\x60\n' + text + '\n\x60\x60\x60';
    else if (node.type === 'divider') value = '---';
    else if (node.type === 'toggle') value = '▸ ' + text;
    lines.push(
      value
        .split('\n')
        .map((x) => indent + x)
        .join('\n'),
    );
    if (node.type !== 'page') {
      for (const child of [...(store.children.get(node.id) || [])].reverse())
        stack.push({ node: child, depth: depth + 1 });
    }
  }
  return lines.join('\n\n');
}
