import { coversFoldedLabel } from './toggle-state.mjs';
import { inlineDateRanges } from './page-typeahead.mjs';
// A single editing host lets the browser place a caret on wrapped lines, select
// through adjacent blocks, and use the system text services throughout the body.
import { Fragment, Schema, Slice } from '@tiptap/pm/model';
import {
  EditorState,
  TextSelection,
  AllSelection,
  Selection,
} from '@tiptap/pm/state';
import { Decoration, DecorationSet, EditorView } from '@tiptap/pm/view';
import { keymap } from '@tiptap/pm/keymap';
import { toggleMark } from '@tiptap/pm/commands';
import {
  inlineContent,
  inlineMarkdown,
  inlineSchema,
  clipboardParagraphs,
} from './page-editor.mjs';
import { mapOffset } from './page-text.mjs';
import { editorLinks } from './editor-links.mjs';

const attrs = Object.fromEntries(
  [
    'id',
    'kind',
    'depth',
    'belowMarker',
    'number',
    'checked',
    'open',
    'editable',
    'parent',
    'label',
    'crop',
    'trailing',
  ].map((k) => [k, { default: null }]),
);
const schema = new Schema({
  nodes: {
    doc: { content: '(row | pageAtom)*' },
    row: { content: 'inline*', attrs, toDOM: () => ['p', 0] },
    pageAtom: {
      atom: true,
      attrs,
      toDOM: (node) => ['p', node.attrs.label || ''],
    },
    text: inlineSchema.spec.nodes.get('text'),
    hardBreak: inlineSchema.spec.nodes.get('hardBreak'),
  },
  marks: inlineSchema.spec.marks,
});
const atomKind = (k) => ['page', 'divider', 'photo'].includes(k);
const textOf = (n) =>
  n?.isTextblock ? n.textBetween(0, n.content.size, '\n', '\n') : '';

export function createPageBody(element, options) {
  let records = new Map(),
    sources = new Map(),
    live = false,
    syncing = false;
  const maxShortcutLength = Math.max(0, ...Object.keys(options.shortcuts || {}).map(marker => marker.length));
  let typedPrefix;
  function prefixAfter(previous, tr) {
    const from = previous.selection.$from, to = tr.selection.$from;
    const id = to.parent.attrs.id, at = to.parentOffset;
    if (!live || !tr.selection.empty || to.parent.type !== schema.nodes.row ||
        !at || at > maxShortcutLength || view.composing || tr.getMeta('composition')) return;
    const prefix = to.parent.content.cut(0, at);
    const suffix = to.parent.content.cut(at);
    if (!tr.docChanged || syncing) {
      if (typedPrefix?.id === id && typedPrefix.prefix.eq(prefix) && typedPrefix.suffix.eq(suffix))
        return typedPrefix;
      return;
    }
    // At offset zero, normal text insertion may inherit the first mark of the
    // existing suffix. Recognize it as typed only if the whole previous row is
    // unchanged outside the newly inserted characters. Stored markup and
    // pasted content aren't evidence that the user just typed a prefix.
    if (!previous.selection.empty || from.parent.attrs.id !== id ||
        tr.getMeta('uiEvent') || previous.storedMarks?.length ||
        at <= from.parentOffset || (from.parentOffset &&
          !(typedPrefix?.id === id && typedPrefix.prefix.eq(from.parent.content.cut(0, from.parentOffset))))) return;
    const inserted = to.parent.content.cut(from.parentOffset, at);
    if (!suffix.size || !from.parent.content.eq(prefix.cut(0, from.parentOffset).append(suffix))) return;
    let inherited = true;
    inserted.forEach(n => {
      if (!n.isText || !n.sameMarkup(suffix.firstChild)) inherited = false;
    });
    if (inherited) return {id, prefix, suffix};
  }
  function info(doc, id) {
    let result;
    doc.forEach((node, pos) => {
      if (node.attrs.id === id) result = { node, pos };
    });
    return result;
  }
  function endpoint(doc, pos, bias = 1) {
    const at = doc.resolve(pos);
    if (at.depth > 0) return { id: at.parent.attrs.id, at: at.parentOffset };
    const node =
      bias > 0 ? at.nodeAfter || at.nodeBefore : at.nodeBefore || at.nodeAfter;
    return node && { id: node.attrs.id, at: bias > 0 ? 0 : node.content.size };
  }
  function point(doc, e) {
    const row = e && info(doc, e.id);
    return row
      ? row.pos +
          (row.node.isTextblock
            ? 1 + Math.min(row.node.content.size, Math.max(0, e.at))
            : 0)
      : undefined;
  }
  const commandKeys = {};
  for (const [key, name] of [
    ['Mod-b', 'bold'],
    ['Mod-i', 'italic'],
    ['Mod-Shift-s', 'strike'],
    ['Mod-e', 'code'],
  ]) {
    if (schema.marks[name]) commandKeys[key] = toggleMark(schema.marks[name]);
  }
  commandKeys['Mod-a'] = (state, dispatch) => {
    if (dispatch) dispatch(state.tr.setSelection(new AllSelection(state.doc)));
    return true;
  };
  const dateDecorations = new WeakMap();
  const view = new EditorView(element, {
    state: EditorState.create({ schema, plugins: [keymap(commandKeys), editorLinks(options.openMention, options.loadMentionTitles)] }),
    editable: () => live,
    attributes: {
      class: 'todo-prose',
      role: 'textbox',
      'aria-label': 'Task body',
      'aria-multiline': 'true',
      spellcheck: 'true',
    },
    decorations(state) {
      const cached = dateDecorations.get(state.doc);
      if (cached) return cached;
      const dates = [];
      state.doc.forEach((row, pos) => {
        if (!row.isTextblock || row.attrs.kind === 'code') return;
        for (const {from, to, label} of inlineDateRanges(textOf(row))) {
          dates.push(Decoration.inline(pos + 1 + from, pos + 1 + to, {
            class: 'inline-date', title: label,
          }));
        }
      });
      const result = DecorationSet.create(state.doc, dates);
      dateDecorations.set(state.doc, result);
      return result;
    },
    nodeViews: { row: nodeView, pageAtom: nodeView },
    handleClick(v, pos, event) {
      if (!live || event.shiftKey || event.metaKey || event.ctrlKey ||
          event.target.closest('button,input,a')) return false;
      const id = event.target.closest('.block-row')?.dataset.blockId;
      const row = id && info(v.state.doc, id);
      if (!row?.node.isTextblock) return false;
      // A flex row's empty space can hit the boundary between two ProseMirror
      // nodes. The DOM row is unambiguous, including below an empty bullet.
      // Folding can remove the old DOM selection. Synchronize the new caret now,
      // instead of waiting for ProseMirror's delayed focus reconciliation.
      if (row.node.content.size && v.state.doc.resolve(pos).parent === row.node) return focus(id, pos - row.pos - 1);
      return focus(id, pos <= row.pos ? 0 : row.node.content.size);
    },
    handleKeyDown(view, event) {
      if (event.isComposing || !live) return false;
      const s = view.state.selection,
        coords = extent(s),
        f = coords && field(coords.start.id);
      if (!coords) return false;
      if (['Backspace', 'Delete'].includes(event.key) && deleteFoldedLabel(coords)) {
        event.preventDefault();
        return true;
      }
      if (
        coords.multiple &&
        ['Backspace', 'Delete', 'Enter'].includes(event.key)
      ) {
        event.preventDefault();
        replaceRange(coords, '', event.key === 'Enter');
        return true;
      }
      if (!f) return false;
      if (event.key === 'Escape') return options.key(coords.start.id, event, f);
      if (
        !s.empty &&
        !coords.multiple &&
        event.key === 'Enter' &&
        !event.shiftKey
      ) {
        view.dispatch(view.state.tr.deleteSelection());
        return options.key(coords.start.id, event, field(coords.start.id));
      }
      if (
        s.empty &&
        ((event.key === 'Backspace' && f.cursor === 0) ||
          (event.key === 'Delete' && f.cursor === f.visible.length))
      ) {
        if (deleteBoundary(coords.start.id, event.key === 'Backspace')) {
          event.preventDefault();
          return true;
        }
      }
      if (
        (event.key === 'Enter' && event.shiftKey) ||
        (event.key === 'Enter' && records.get(coords.start.id)?.type === 'code')
      ) {
        event.preventDefault();
        view.dispatch(
          view.state.tr
            .replaceSelectionWith(schema.nodes.hardBreak.create())
            .scrollIntoView(),
        );
        return true;
      }
      if (options.key(coords.start.id, event, f)) return true;
      // A non-editable list marker can trap native left-arrow navigation at
      // the row boundary. Keep native cursor movement within each text row.
      if (event.key === 'ArrowLeft' && s instanceof TextSelection && s.empty &&
          records.get(coords.start.id)?.type === 'bullet' &&
          !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey &&
          s.$head.parentOffset === 0 && view.endOfTextblock('left')) {
        const boundary = view.state.doc.resolve(s.$head.before());
        if (boundary.nodeBefore?.isTextblock) {
          const selection = TextSelection.create(view.state.doc, boundary.pos - 1);
          view.dispatch(view.state.tr.setSelection(selection).scrollIntoView());
          return true;
        }
      }
      return false;
    },
    handleTextInput(v, from, to, text) {
      const s = extent({ from, to, empty: from === to });
      if (!s?.multiple) return false;
      replaceRange(s, text);
      return true;
    },
    handlePaste(v, e) {
      if (!live) return false;
      const s = extent(v.state.selection),
        clip = e.clipboardData;
      if (!s || !clip) return false;
      const raw = clip.getData('text/plain').replace(/\r\n?/g, '\n');
      const html = clip.getData('text/html');
      if (!html && records.get(s.start.id)?.type !== 'code' &&
          options.pasteMarkdown?.(s, raw)) return true;
      const keepPlain = !html || records.get(s.start.id)?.type === 'code';
      const marks = v.state.storedMarks || v.state.selection.$from.marks();
      let fragments = keepPlain
        ? []
        : clipboardParagraphs(html).map((line) =>
            Fragment.fromArray(line.map((n) => schema.nodeFromJSON(n))),
          );
      if (!fragments.length)
        fragments = raw
          .split('\n')
          .map((line) =>
            line ? Fragment.fromArray(inlineContent(line, records.get(s.start.id)?.type === 'code')
              .map(n => schema.nodeFromJSON(n.type === 'text' && !n.marks?.length
                ? {...n, marks:marks.map(mark => mark.toJSON())} : n))) : Fragment.empty,
          );
      if (records.get(s.start.id)?.type === 'code' && !s.multiple) {
        let joined = Fragment.empty;
        fragments.forEach((part, i) => {
          if (i)
            joined = joined.append(
              Fragment.from(schema.nodes.hardBreak.create()),
            );
          joined = joined.append(part);
        });
        fragments = [joined];
      }
      if (fragments.length === 1 && !s.multiple) {
        v.dispatch(v.state.tr.replaceSelection(new Slice(fragments[0], 0, 0))
          .setMeta('uiEvent', 'paste').scrollIntoView());
        return true;
      }
      options.paste(s, fragments);
      return true;
    },
    handleDOMEvents: {
      click(v, e) {
        // Chromium can deliver the touch click to an empty row but keep the
        // previous caret, so the next keyboard/IME input edits the wrong row.
        // A completed tap (not a drag or scroll) on an empty text row has one
        // unambiguous caret. Keep nonempty text and controls native.
        if (!live || v.composing || (e.pointerType !== 'touch' && !e.sourceCapabilities?.firesTouchEvents) ||
            e.button !== 0 || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey ||
            e.target.closest('button,input,a,[contenteditable="false"]')) return false;
        const target = e.target.closest('.block-row');
        const row = target && info(v.state.doc, target.dataset.blockId);
        if (!row?.node.isTextblock || row.node.content.size) return false;
        if (focus(target.dataset.blockId, 0)) {
          e.preventDefault();
          return true;
        }
        return false;
      },
      blur() {
        typedPrefix = undefined;
        return false;
      },
      compositionstart(v) {
        typedPrefix = undefined;
        const range = extent(v.state.selection);
        if (live && range?.multiple) options.replace(range, '');
        return false;
      },
      beforeinput(v, e) {
        if (!live || e.isComposing) return false;
        let s = extent(v.state.selection);
        if (!s) return false;
        // Some system text services insert a multi-paragraph utterance in one
        // native text event. Route it through our normal structural insertion
        // before the browser adds unmanaged contenteditable rows.
        const nativeText = e.data ?? e.dataTransfer?.getData('text/plain');
        if (e.cancelable && /^(insertText|insertReplacementText)$/.test(e.inputType) &&
            typeof nativeText === 'string' && /[\r\n]/.test(nativeText) &&
            records.get(s.start.id)?.type !== 'code') {
          const ranges = e.inputType === 'insertReplacementText' ? e.getTargetRanges?.() : [];
          if (ranges?.length) {
            const range = ranges[0];
            if (ranges.length !== 1 || !v.dom.contains(range.startContainer) ||
                !v.dom.contains(range.endContainer)) return false;
            try {
              const from = v.posAtDOM(range.startContainer, range.startOffset);
              const to = v.posAtDOM(range.endContainer, range.endOffset);
              s = extent({from, to, empty:from === to});
            } catch { return false; }
            if (!s || records.get(s.start.id)?.type === 'code') return false;
          }
          const marks = v.state.storedMarks || v.state.doc.resolve(
            info(v.state.doc, s.start.id).pos + 1 + s.start.at
          ).marks();
          const fragments = nativeText.replace(/\r\n?/g, '\n').split('\n').map(line =>
            line ? Fragment.from(schema.text(line, marks)) : Fragment.empty);
          e.preventDefault();
          options.paste(s, fragments);
          return true;
        }
        if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
          return options.key(s.start.id, { key:'z', ctrlKey:true, shiftKey:e.inputType === 'historyRedo',
            preventDefault:() => e.preventDefault() }, field(s.start.id));
        }
        if (/^delete(Content|Word|SoftLine|HardLine)(Backward|Forward)$/.test(e.inputType) &&
            deleteFoldedLabel(s)) {
          e.preventDefault();
          return true;
        }
        if (e.cancelable && e.inputType === 'insertText' && e.data === ' ') {
          // Native caret/selection can move just before beforeinput, with no
          // keydown to flush ProseMirror. Do not convert from a stale caret.
          const selection = v.dom.ownerDocument.getSelection();
          const ranges = e.getTargetRanges?.() ?? [];
          if (selection?.isCollapsed && selection.anchorNode &&
              v.dom.contains(selection.anchorNode) &&
              (!ranges.length || (ranges.length === 1 && ranges[0].collapsed))) {
            let caret;
            try {
              const pos = v.posAtDOM(selection.anchorNode, selection.anchorOffset);
              caret = v.state.doc.resolve(pos);
            } catch { /* Leave an unmappable browser position to native input. */ }
            if (caret?.parent.type === schema.nodes.row &&
                caret.parentOffset > 0 && caret.parentOffset <= maxShortcutLength) {
              if (!v.state.selection.empty || v.state.selection.from !== caret.pos)
                v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, caret.pos)));
              s = extent(v.state.selection);
              const id = caret.parent.attrs.id;
              if (options.key(id, {key:' ', preventDefault:() => e.preventDefault()}, field(id))) return true;
            }
          }
        }
        if (
          s.multiple &&
          /^(delete|insertText|insertReplacementText|insertParagraph)/.test(
            e.inputType,
          )
        ) {
          e.preventDefault();
          replaceRange(s, e.data || '', e.inputType === 'insertParagraph');
          return true;
        }
        if (!s.multiple && e.inputType === 'insertParagraph') {
          const handled = options.key(
            s.start.id,
            { key: 'Enter', preventDefault: () => e.preventDefault() },
            field(s.start.id),
          );
          return !!handled;
        }
        if (
          s.empty &&
          /^(deleteContentBackward|deleteContentForward)$/.test(e.inputType)
        ) {
          const backward = e.inputType === 'deleteContentBackward',
            f = field(s.start.id);
          if (f && s.start.at === (backward ? 0 : f.visible.length)) {
            if (deleteBoundary(s.start.id, backward)) {
              e.preventDefault();
              return true;
            }
          }
        }
        return false;
      },
      cut(v, e) {
        const s = extent(v.state.selection);
        if (!live || !s?.multiple || !e.clipboardData) return false;
        e.clipboardData.setData(
          'text/plain',
          v.state.doc.textBetween(
            v.state.selection.from,
            v.state.selection.to,
            '\n',
          ),
        );
        e.preventDefault();
        replaceRange(s, '');
        return true;
      },
    },
    dispatchTransaction(tr) {
      const previous = view.state;
      // Recognize typed delimiters in native and composition transactions alike.
      if (live && !syncing && tr.docChanged && tr.selection.empty && !view.composing) {
        const pos = tr.selection.$from;
        if (pos.parent.type === schema.nodes.row && pos.parent.attrs.kind !== 'code' &&
            !tr.storedMarks?.some(m => m.type === schema.marks.code) && tr.getMeta('uiEvent') !== 'paste') {
          const text = textOf(pos.parent);
          if (previous.selection.empty && tr.doc.content.size - previous.doc.content.size === 1) {
            const typed = pos.parentOffset - 1;
            const rules = [
              ['bold', /(\*\*|__)([^\n]+?)\1/g],
              ['italic', /(\*|_)([^*_\n]+?)\1/g],
              ['strike', /(~{1,2})([^~\n]+?)\1/g],
              ['code', /(`)([^`\n]+?)\1/g],
            ];
            outer: for (const [name, pattern] of rules) {
              const mark = schema.marks[name];
              if (!mark) continue;
              for (const match of text.matchAll(pattern)) {
                const left = match.index, delimiter = match[1], n = delimiter.length;
                const right = left + match[0].length;
                if (typed !== right - 1 || !match[2].trim() ||
                    /\s/.test(match[2][0]) || /\s/.test(match[2].at(-1)) ||
                    text[left-1] === delimiter[0] || text[right] === delimiter[0] ||
                    (delimiter[0] === '_' && /[\p{L}\p{N}]/u.test(text[left-1] || ''))) continue;
                const a = pos.start() + left, b = pos.start() + right;
                if (schema.marks.code && tr.doc.rangeHasMark(a, b, schema.marks.code)) continue;
                tr.delete(b-n, b).delete(a, a+n).addMark(a, b-2*n, mark.create()).removeStoredMark(mark);
                break outer;
              }
            }
          }
        }
      }
      typedPrefix = prefixAfter(previous, tr);
      const state = previous.apply(tr);
      view.updateState(state);
      if (syncing) return;
      const active = extent(state.selection);
      if (tr.docChanged && live) {
        const old = new Map();
        previous.doc.forEach((n) => old.set(n.attrs.id, n));
        const changed = [];
        state.doc.forEach((n) => {
          if (
            n.isTextblock &&
            !n.content.eq(old.get(n.attrs.id)?.content || Fragment.empty)
          )
            changed.push(n);
        });
        // Keys, paste and cross-block IME go through explicit structural operations.
        // A native composition may still replace multiple rows in a single DOM edit.
        if (previous.doc.childCount !== state.doc.childCount) {
          const oldRange = extent(previous.selection, previous.doc);
          if (oldRange?.multiple) {
            const row = info(state.doc, oldRange.start.id)?.node;
            const prefix = oldRange.start.at,
              tail =
                textOf(info(previous.doc, oldRange.end.id)?.node).length -
                oldRange.end.at;
            const value = textOf(row);
            replaceRange(
              oldRange,
              value.slice(prefix, Math.max(prefix, value.length - tail)),
            );
            return;
          }
          options.restore();
          return;
        }
        for (const n of changed) {
          const markdown = inlineMarkdown(n);
          sources.set(n.attrs.id, {
            text: markdown,
            content: n.content,
            plain: n.attrs.kind === 'code',
          });
          options.input(n.attrs.id, markdown, field(n.attrs.id), tr.getMeta('uiEvent') === 'paste');
        }
      }
      if (active && (tr.selectionSet || tr.docChanged))
        options.select(active.head.id, field(active.head.id));
    },
  });
  function extent(s, doc = view.state.doc) {
    if (!doc.childCount) return null;
    const start = endpoint(doc, s.from, 1),
      end = endpoint(doc, s.to, -1),
      head = endpoint(doc, s.head ?? s.to, s.head === s.from ? 1 : -1);
    if (!start || !end || !head) return null;
    return { start, end, head, multiple: start.id !== end.id, empty: s.empty };
  }
  function deleteFoldedLabel(selection) {
    if (selection.empty) return false;
    const item = records.get(selection.start.id);
    const length = view.state.selection.$from.parent.content.size;
    if (!coversFoldedLabel(item, selection, length)) return false;
    options.deleteBlocks([item.id]);
    return true;
  }
  function replaceRange(s, text, enter = false) {
    options.replace(s, text, enter);
  }
  function nodeView(node) {
    let item = records.get(node.attrs.id);
    const row = options.row(item, true);
    const dom = row.element,
      contentDOM = node.isTextblock ? row.host : undefined;
    return {
      dom,
      contentDOM,
      update(next) {
        if (next.type !== node.type || next.attrs.id !== node.attrs.id)
          return false;
        node = next;
        item = records.get(next.attrs.id);
        options.row(item, false);
        return true;
      },
      stopEvent: (e) => !!e.target.closest('button,input,a,.pd-block-note'),
      ignoreMutation: (mutation) =>
        mutation.type !== 'selection' &&
        (!contentDOM ||
          !contentDOM.contains(mutation.target) ||
          (mutation.type === 'attributes' && mutation.target === contentDOM)),
      destroy: () => options.remove(node.attrs.id, dom),
    };
  }
  function deleteBoundary(id, backward) {
    if (backward && options.clearMarker(id)) return true;
    const ids = Array.from(records.keys());
    const other = ids[ids.indexOf(id) + (backward ? -1 : 1)];
    return other && options.join(backward ? other : id, backward ? id : other);
  }
  function markdown(fragment, kind = 'paragraph') {
    return inlineMarkdown(schema.nodes.row.create({ kind }, fragment));
  }
  function replaceInline(id, from, to, content) {
    const r = info(view.state.doc, id);
    if (!r?.node.isTextblock) return;
    view.dispatch(
      view.state.tr
        .replaceWith(r.pos + 1 + from, r.pos + 1 + to, content)
        .scrollIntoView(),
    );
  }
  function merged(start, end, insert) {
    const a = info(view.state.doc, start.id)?.node,
      b = info(view.state.doc, end.id)?.node;
    if (!a?.isTextblock || !b?.isTextblock) return;
    const prefix = a.content.cut(0, start.at),
      suffix = b.content.cut(end.at);
    const marks = view.state.doc.resolve(point(view.state.doc, start)).marks();
    const middle =
      typeof insert === 'string'
        ? insert
          ? Fragment.from(schema.text(insert, marks))
          : Fragment.empty
        : insert;
    return markdown(prefix.append(middle).append(suffix), a.attrs.kind);
  }
  function wrappers(id, offset, raw, at) {
    const row = info(view.state.doc, id)?.node;
    if (!row?.isTextblock) return {};
    const left = markdown(row.content.cut(0, offset), row.attrs.kind),
      right = markdown(row.content.cut(offset), row.attrs.kind);
    // At a mark boundary visible offsets alone cannot distinguish the closing
    // delimiter of the previous run from the opening delimiter of the next.
    let prefix = 0,
      suffix = 0;
    while (
      prefix < raw.length &&
      prefix < left.length &&
      raw[prefix] === left[prefix]
    )
      prefix++;
    while (
      suffix < raw.length &&
      suffix < right.length &&
      raw[raw.length - 1 - suffix] === right[right.length - 1 - suffix]
    )
      suffix++;
    if (raw.length - suffix > prefix) return { at };
    at = Math.max(raw.length - suffix, Math.min(prefix, at));
    const originalLeft = raw.slice(0, at),
      originalRight = raw.slice(at);
    const leftSuffix = left.slice(originalLeft.length),
      rightPrefix = right.slice(0, right.length - originalRight.length);
    return {
      at,
      ...(leftSuffix ? { leftSuffix } : {}),
      ...(rightPrefix ? { rightPrefix } : {}),
    };
  }
  function field(id) {
    const found = info(view.state.doc, id);
    if (!found || !found.node.isTextblock) return null;
    const { node, pos } = found;
    const cursor = () =>
      Math.max(
        0,
        Math.min(node.content.size, view.state.selection.from - pos - 1),
      );
    return {
      get visible() {
        return textOf(node);
      },
      blockShortcutPrefix() {
        const selection = view.state.selection;
        if (!selection.empty || selection.$from.parent !== node || view.state.storedMarks?.length) return;
        const at = selection.$from.parentOffset;
        if (!at || at > maxShortcutLength) return;
        const prefix = node.content.cut(0, at);
        let plain = true;
        prefix.forEach(child => { if (!child.isText || child.marks.length) plain = false; });
        if (plain || (typedPrefix?.id === id && typedPrefix.prefix.eq(prefix)))
          return prefix.textBetween(0, prefix.size, '\n', '\n');
      },
      markdownAfter(offset) {
        return markdown(node.content.cut(offset), node.attrs.kind);
      },
      get cursor() {
        return cursor();
      },
      get end() {
        return Math.max(
          0,
          Math.min(node.content.size, view.state.selection.to - pos - 1),
        );
      },
      caretRect() { return view.coordsAtPos(pos + 1 + cursor()); },
      get dom() {
        return view.nodeDOM(pos)?.querySelector('[data-block-text]') || element;
      },
      focus(offset = 0) {
        focus(id, offset);
      },
    };
  }
  function focus(id, offset = 0) {
    const r = info(view.state.doc, id);
    if (!r?.node.isTextblock) return false;
    const p = r.pos + 1 + Math.max(0, Math.min(offset, r.node.content.size));
    view.dispatch(
      view.state.tr
        .setSelection(TextSelection.create(view.state.doc, p))
        .scrollIntoView(),
    );
    view.focus();
    return true;
  }
  function sync(items, editable) {
    const changedRole = editable !== live;
    live = editable;
    records = new Map(items.map((i) => [i.id, i]));
    const oldSources = sources;
    sources = new Map();
    const nodes = items.map((b, i) => {
      const a = {
        id: b.id,
        kind: b.type,
        depth: b.depth,
        belowMarker: !!b.belowMarker,
        number: b.number,
        checked: !!b.checked,
        open: b.open,
        editable: live,
        parent: b.parent,
        crop: b.crop ?? null,
        label: b.hasPhoto ? 'Photo' : atomKind(b.type) ? b.text : null,
        trailing:
          live && i === items.length - 1 && b.type === 'paragraph' && !b.text,
      };
      if (atomKind(b.type)) return schema.nodes.pageAtom.create(a);
      const cache = oldSources.get(b.id);
      const content =
        cache?.text === b.text && cache.plain === (b.type === 'code')
          ? cache.content
          : Fragment.fromArray(
              inlineContent(b.text || '', b.type === 'code').map((json) =>
                schema.nodeFromJSON(json),
              ),
            );
      sources.set(b.id, { text: b.text, content, plain: b.type === 'code' });
      return schema.nodes.row.create(a, content);
    });
    const next = schema.nodes.doc.create(null, nodes),
      state = view.state;
    if (changedRole) view.setProps({ editable: () => live });
    if (next.eq(state.doc)) return;
    const start = state.doc.content.findDiffStart(next.content);
    const end = state.doc.content.findDiffEnd(next.content);
    const s = state.selection,
      from = endpoint(state.doc, s.anchor, 1),
      to = endpoint(state.doc, s.head, -1);
    function mapped(e) {
      if (!e) return undefined;
      const old = info(state.doc, e.id),
        now = info(next, e.id);
      return (
        now &&
        point(next, {
          id: e.id,
          at: mapOffset(textOf(old?.node), textOf(now.node), e.at),
        })
      );
    }
    const anchored = mapped(from),
      head = mapped(to);
    // A replacement may share a prefix and suffix (e.g. repeated text) that overlap.
    let oldEnd = end.a,
      newEnd = end.b;
    const overlap = start - Math.min(oldEnd, newEnd);
    if (overlap > 0) {
      oldEnd += overlap;
      newEnd += overlap;
    }
    const tr = state.tr.replace(start, oldEnd, next.slice(start, newEnd));
    if (!state.doc.childCount) tr.setSelection(Selection.atStart(tr.doc));
    else if (s instanceof AllSelection)
      tr.setSelection(new AllSelection(tr.doc));
    else if (anchored !== undefined && head !== undefined) {
      tr.setSelection(
        TextSelection.between(tr.doc.resolve(anchored), tr.doc.resolve(head)),
      );
    }
    syncing = true;
    try {
      view.dispatch(tr);
    } finally {
      syncing = false;
    }
  }
  return {
    sync,
    field,
    focus,
    merged,
    wrappers,
    markdown,
    replaceInline,
    replaceToken(id, from, to, text) {
      const row = info(view.state.doc, id);
      if (!row?.node.isTextblock) return;
      view.dispatch(view.state.tr.insertText(text, row.pos + 1 + from, row.pos + 1 + to));
    },
    replaceMention(id, from, to, label, href, space) {
      const mark = schema.marks.link.create({href});
      replaceInline(id, from, to, [
        schema.text(label, [mark]),
        ...(space ? [schema.text(' ')] : []),
      ]);
      view.dispatch(view.state.tr.removeStoredMark(mark));
    },
    selectedIds() {
      const {from, to, empty} = view.state.selection;
      const selected = [];
      if (!empty) view.state.doc.nodesBetween(from, to, (node, pos) => {
        if (node.attrs.id && pos < to && pos + node.nodeSize > from) selected.push(node.attrs.id);
        return false;
      });
      return selected;
    },
    hasFocus: () => view.hasFocus(),
    destroy: () => view.destroy(),
  };
}

