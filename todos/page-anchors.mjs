const selector = '[data-block-text]';

function textElement(node) {
  const element = node?.nodeType === 1 ? node : node?.parentElement;
  return element?.closest(selector);
}

function blockId(node) {
  return node?.closest('[data-block-id]')?.dataset.blockId;
}

function textOffset(node, target, offset) {
  const range = document.createRange();
  range.selectNodeContents(node);
  range.setEnd(target, offset);
  return range.toString().length;
}

export function readSelection(body) {
  const selection = getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const from = textElement(range.startContainer);
  const to = textElement(range.endContainer);
  if (!from || !to || !body.contains(from) || !body.contains(to)) return null;
  const pieces = [];
  for (const block of body.querySelectorAll(selector)) {
    if (!range.intersectsNode(block)) continue;
    const part = document.createRange();
    part.selectNodeContents(block);
    if (block === from) part.setStart(range.startContainer, range.startOffset);
    if (block === to) part.setEnd(range.endContainer, range.endOffset);
    const text = part.toString();
    if (text) pieces.push(text);
  }
  const quote = pieces.join('\n');
  const start = {
    block: blockId(from),
    at: textOffset(from, range.startContainer, range.startOffset),
  };
  const end = {
    block: blockId(to),
    at: textOffset(to, range.endContainer, range.endOffset),
  };
  if (!start.block || !end.block || !quote.trim()) return null;
  return { quote, start, end, rect: range.getBoundingClientRect() };
}

function domPoint(block, offset) {
  if (!Number.isInteger(offset) || offset < 0) return null;
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  let rest = offset;
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (rest <= text.length) return { node: text, offset: rest };
    rest -= text.length;
  }
  return rest === 0 ? { node: block, offset: block.childNodes.length } : null;
}

export function resolveThreadRanges(thread, nodes, absolutePosition) {
  if (thread.detached || !thread.anchor) return [];
  if (Array.isArray(thread.segments) && thread.segments.length) {
    return thread.segments.flatMap(({ block, version, from, to }) => {
      const anchor = {
        start: { block, version, at: from },
        end: { block, version, at: to },
      };
      return resolveThreadRanges({ anchor }, nodes, absolutePosition);
    });
  }
  const { start, end } = thread.anchor;
  const a = nodes.findIndex((node) => blockId(node) === start.block);
  const b = nodes.findIndex((node) => blockId(node) === end.block);
  if (a < 0 || b < a) return [];
  const beginning = domPoint(nodes[a], absolutePosition(start.block, start));
  const finish = domPoint(nodes[b], absolutePosition(end.block, end));
  if (!beginning || !finish) return [];
  const result = [];
  for (let i = a; i <= b; i++) {
    const range = document.createRange();
    range.selectNodeContents(nodes[i]);
    if (i === a) range.setStart(beginning.node, beginning.offset);
    if (i === b) range.setEnd(finish.node, finish.offset);
    if (!range.collapsed) result.push(range);
  }
  return result;
}

export function textNodes(body) {
  return Array.from(body.querySelectorAll(selector));
}
