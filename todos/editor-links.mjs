import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { DOMSerializer } from '@tiptap/pm/model';
import { urlRanges } from './url-ranges.mjs';
import { mentionReferenceId } from './mention-reference.mjs';

export { urlRanges };

function webURL(value) {
  try {
    const url = new URL(value, document.baseURI);
    if (url.protocol === 'http:' || url.protocol === 'https:') return url;
  } catch {}
}

const mentionTitleKey = new PluginKey('freshMentionTitles');
const maxMentions = 32;
function references(doc) {
  const ids = new Set();
  doc.descendants(node => {
    if (!node.isText || ids.size >= maxMentions) return;
    const href = node.marks.find(mark => mark.type.name === 'link')?.attrs.href;
    const id = mentionReferenceId(href, node.text, document.baseURI);
    if (id) ids.add(id);
  });
  return [...ids];
}

function linkDecorations(doc, titles) {
  const links = [];
  doc.descendants((node, pos) => {
    if (!node.isText) return;
    const mark = node.marks.find(mark => mark.type.name === 'link');
    if (mark) {
      // A decoration wraps a mark. Put the hint on a span so marked URLs keep
      // their single native anchor and their original destination.
      const id = mentionReferenceId(mark.attrs.href, node.text, document.baseURI);
      const fresh = id && titles.get(id);
      // Keep the Markdown and editor positions untouched. Only a single plain
      // link run can safely carry a temporary replacement display.
      const display = fresh && fresh !== node.text && node.marks.length === 1;
      links.push(Decoration.inline(pos, pos + node.nodeSize, {
        title:(fresh ? fresh + '\n' : '') + mark.attrs.href + '\nAlt/Option-click to edit',
        ...(display ? {nodeName:'span',class:'fresh-mention-label','data-mention-title':fresh,
          style:'--mention-display-width:' + Math.min(29,Math.max(7,Array.from(fresh).length)) + 'ch;'} : {}),
      }));
      return;
    }
    for (const {from,to,href} of urlRanges(node.text)) {
      links.push(Decoration.inline(pos+from, pos+to, {nodeName:'a', href, title:href + '\nAlt/Option-click to edit', target:'_blank', rel:'noopener noreferrer'}));
    }
  });
  return DecorationSet.create(doc, links);
}

function openEditorLink(view, event, openMention) {
  if (event.button !== 0 || event.shiftKey) return;
  const link = event.target.closest('a[href]:not(.page-link)');
  const href = link && webURL(link.href);
  if (!href) return;
  // Let pointer-down place the caret, so a drag starting on a link selects text.
  // Option-click leaves that caret in place for editing the URL.
  event.preventDefault();
  event.stopPropagation();
  if (event.altKey) {
    const at = view.editable && view.posAtCoords({left:event.clientX, top:event.clientY});
    if (at) {
      view.focus();
      view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(at.pos))));
    }
    return;
  }
  if (event.detail && !link.ownerDocument.getSelection()?.isCollapsed) return;
  if (!event.ctrlKey && !event.metaKey && link.textContent.startsWith('@') &&
      openMention?.(href)) return;
  window.open(href.href, '_blank', 'noopener,noreferrer');
}

// Decorate raw URLs without changing the stored text or adding link marks.
export function editorLinks(openMention, loadMentionTitles) {
  const describe = (doc, titles) => ({titles, decorations:linkDecorations(doc, titles)});
  return new Plugin({
    key:mentionTitleKey,
    state: {
      init: (_, state) => describe(state.doc, new Map()),
      apply: (transaction, previous) => {
        const titles = transaction.getMeta(mentionTitleKey);
        return titles || transaction.docChanged
          ? describe(transaction.doc, titles || previous.titles) : previous;
      },
    },
    props: {
      ...(loadMentionTitles ? {markViews:{
        link(mark) {
          const rendered = DOMSerializer.renderSpec(document, mark.type.spec.toDOM(mark));
          return {...rendered, ignoreMutation(mutation) {
            return mutation.type === 'attributes' && mutation.target === rendered.dom &&
              mutation.attributeName === 'aria-label';
          }};
        },
      }} : {}),
      decorations(state) { return this.getState(state).decorations; },
    },
    view(view) {
      const click = event => openEditorLink(view, event, openMention);
      const down = event => {
        // ProseMirror interprets a modified mouse-down as a node-selection
        // gesture. Leave that gesture to the link when it starts on a URL.
        if (event.button === 0 && (event.ctrlKey || event.metaKey) &&
            event.target.closest('a[href]:not(.page-link)')) {
          event.preventDefault();
          event.stopPropagation();
        }
      };
      let generation = 0, timer, signature, active = true;
      const relabeled = new Map();
      function syncAccessibleNames() {
        const current = new Map();
        for (const label of view.dom.querySelectorAll('.fresh-mention-label')) {
          const link = label.closest('a');
          if (link)
            current.set(link, label.dataset.mentionTitle);
        }
        for (const [link, original] of relabeled) {
          if (current.has(link)) continue;
          if (original === null) link.removeAttribute('aria-label');
          else link.setAttribute('aria-label', original);
          relabeled.delete(link);
        }
        for (const [link, label] of current) {
          if (!relabeled.has(link)) relabeled.set(link, link.getAttribute('aria-label'));
          if (link.getAttribute('aria-label') !== label) link.setAttribute('aria-label', label);
        }
      }
      const apply = titles => {
        const old = mentionTitleKey.getState(view.state).titles;
        if (old.size === titles.size && [...titles].every(([id, title]) => old.get(id) === title)) return;
        view.dispatch(view.state.tr.setMeta(mentionTitleKey,titles));
      };
      function refresh(force = false) {
        if (!loadMentionTitles || !active || document.visibilityState === 'hidden') return;
        const ids = references(view.state.doc), next = ids.join(',');
        if (!force && next === signature) return;
        signature = next;
        const current = ++generation;
        clearTimeout(timer);
        if (!ids.length || !navigator.onLine) return apply(new Map());
        timer = setTimeout(async () => {
          if (view.hasFocus()) return;
          let titles;
          try { titles = await loadMentionTitles(ids); } catch { titles = new Map(); }
          if (!active || current !== generation || !navigator.onLine || view.hasFocus()) return;
          apply(titles);
        },80);
      }
      const awaken = () => refresh(true);
      const offline = () => { generation++; clearTimeout(timer); apply(new Map()); };
      const interval = loadMentionTitles ? setInterval(awaken, 30000) : 0;
      if (loadMentionTitles) {
        view.dom.addEventListener('focusout', awaken);
        document.addEventListener('visibilitychange', awaken);
        window.addEventListener('online', awaken);
        window.addEventListener('offline', offline);
        refresh();
      }
      view.dom.addEventListener('mousedown', down, true);
      view.dom.addEventListener('click', click, true);
      return {
        update(current, previous) {
          if (!loadMentionTitles) return;
          if (current.state.doc !== previous.doc) refresh();
          if (current.state.doc !== previous.doc || mentionTitleKey.getState(previous) !== mentionTitleKey.getState(current.state))
            syncAccessibleNames();
        },
        destroy() {
          active = false;
          clearInterval(interval);
          clearTimeout(timer);
          view.dom.removeEventListener('focusout', awaken);
          relabeled.clear();
          document.removeEventListener('visibilitychange', awaken);
          window.removeEventListener('online', awaken);
          window.removeEventListener('offline', offline);
          view.dom.removeEventListener('mousedown', down, true);
          view.dom.removeEventListener('click', click, true);
        },
      };
    },
  });
}
