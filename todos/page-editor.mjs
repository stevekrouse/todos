import {editorLinks} from './editor-links.mjs';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { inlineDateRanges } from './page-typeahead.mjs';
import { renderTitleDates } from './title-dates.mjs';
import { Editor, Extension } from '@tiptap/core';
import { Marked } from 'marked';
import { Markdown, MarkdownManager } from '@tiptap/markdown';
import { DOMParser as DocumentParser, DOMSerializer } from '@tiptap/pm/model';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import { mapOffset } from './page-text.mjs';

// Block type and ancestry are server-managed. Tiptap preserves inline formatting inside each block.
const isRawWebLink = text => /^(?:https?:\/\/|www\.)/i.test(text);
const editorLink = Link.extend({
  addOptions() {
    const defaults = this.parent();
    return {
      ...defaults,
      shouldAutoLink: url => !isRawWebLink(url) && defaults.shouldAutoLink(url),
    };
  },
  parseMarkdown(token, helpers) {
    // Leave bare web links as text so paste, reread and the board all use the
    // same URL ranges. Explicit Markdown links keep their authored destination.
    if (isRawWebLink(token.raw)) return helpers.parseInline(token.tokens || []);
    return this.parent(token, helpers);
  },
}).configure({ openOnClick: false });

const extensions = () => [
  StarterKit.configure({
    blockquote: false,
    bulletList: false,
    orderedList: false,
    listItem: false,
    listKeymap: false,
    heading: false,
    codeBlock: false,
    horizontalRule: false,
    trailingNode: false,
    undoRedo: false,
    underline: false,
    link: false,
  }),
  editorLink,
  Markdown,
];
const parser = new Editor({ extensions: extensions(), element: null });
// Each persisted body row already has a separate structural type. A literal
// prefix such as "1) " must not turn into a discarded block token on reload.
// Keep the existing decoder for ordinary inline/legacy paragraph Markdown.
const inlineRowToken = Extension.create({
  name: 'inlineRowToken',
  markdownTokenizer: {
    name: 'inlineRowToken',
    level: 'block',
    start: () => 0,
    tokenize(src) {
      if (!src) return;
      // Resolve references using the same configured lexer as normal Markdown.
      // Definitions are metadata when a row also contains text; re-lexing
      // their raw source as inline text would display URLs and detach links.
      const marked = parser.markdown.instance;
      const lexer = new marked.Lexer(marked.defaults);
      const blocks = lexer.lex(src);
      const visible = blocks.filter(t => t.type !== 'def');
      const hasVisible = visible.some(t => t.type !== 'space');
      let content = src;
      if (hasVisible) {
        content = visible.map((t, i) => {
          // A plain blank between legacy paragraphs means one visible break.
          // Blank separators before a trailing definition are not visible.
          // Keep explicit two-space hard breaks in the payload itself.
          if (t.type === 'space' && /^\n{2,}$/.test(t.raw))
            return i > 0 && i < visible.length - 1 ? '  \n' : '';
          return t.raw;
        }).join('');
      } else {
        // An isolated definition is otherwise an invisible row: show its raw
        // text, but don't resolve its own label as a shortcut reference.
        lexer.tokens.links = Object.create(null);
      }
      // A fenced-code block is literal inside a row. Prevent the matching
      // fences from becoming one giant inline-code mark spanning the row.
      content = content.replace(/(^|\n)( {0,3})(`{3,})(?=[^`\n]*(?:\n|$))/g,
        (_, line, pad, fence) => line + pad + fence.replaceAll('`', '\\`'));
      const tokens = lexer.inlineTokens(content);
      // Marked does not recognize trailing hard breaks without following text,
      // but those are valid nodes the body editor emits and saves.
      const last = tokens.at(-1);
      const trailing = last?.type === 'text' && last.raw.match(/(?: {2,}\n)+$/)?.[0];
      if (trailing && last.text.endsWith(trailing)) {
        last.raw = last.raw.slice(0, -trailing.length);
        last.text = last.text.slice(0, -trailing.length);
        if (!last.raw) tokens.pop();
        for (const raw of trailing.match(/ {2,}\n/g)) tokens.push({type:'br', raw});
      }
      return { type: 'paragraph', raw: src, text: content, tokens };
    },
  },
});
const inlineRowParser = new MarkdownManager({
  marked: new Marked(),
  extensions: [inlineRowToken, ...extensions()],
});
const paragraphTokens = new Set(['paragraph', 'space', 'text', 'html', 'def']);
function bodyDocFor(text, plain) {
  // Most rows are one ordinary sentence. A single line starting with a
  // letter cannot be a Markdown block opener; don't lex it twice.
  if (!text || plain || (/^[A-Za-z]/.test(text) && !/[\r\n]/.test(text)))
    return docFor(text, plain);
  const tokens = parser.markdown.instance.lexer(text);
  // An isolated link definition emits *no visible* block. Keep a complete
  // legacy reference link on the normal parser; rescue the otherwise-hidden
  // literal definition only when it is the row's entire payload.
  return (Object.keys(tokens.links || {}).length > 0 && tokens.every(t => ['def', 'space'].includes(t.type))) ||
      tokens.some(token => !paragraphTokens.has(token.type)) ||
      /^(?: {2,}\n)|(?: {2,}\n){2}| {2,}\n$/.test(text)
    ? inlineRowParser.parse(text)
    : docFor(text, plain);
}

function docFor(text, plain) {
  if (plain)
    return {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          ...(text ? { content: [{ type: 'text', text }] } : {}),
        },
      ],
    };
  return text
    ? parser.markdown.parse(text)
    : { type: 'doc', content: [{ type: 'paragraph' }] };
}
function visibleText(dom) {
  return dom.textContent || '';
}
export function textField(host, initial, options) {
  let markdown = initial.text || '';
  let plain = options.title || initial.type === 'code';
  let editable = options.editable;
  let editor, original, initialRendered;
  const display = document.createElement('div');
  display.dataset.blockText = '';
  display.setAttribute('role', 'textbox');
  display.setAttribute(
    'aria-label',
    options.title ? 'Page title' : 'Block text',
  );
  host.append(display);
  function renderStatic() {
    const doc = parser.schema.nodeFromJSON(docFor(markdown, plain));
    display.replaceChildren(
      DOMSerializer.fromSchema(parser.schema).serializeFragment(doc.content),
    );
    if (options.title) renderTitleDates(display.querySelector('p') || display, markdown);
    display.tabIndex = editable ? 0 : -1;
    display.setAttribute('contenteditable', editable ? 'true' : 'false');
    display.setAttribute('aria-readonly', String(!editable));
  }
  function writeSelection(from, to = from) {
    if (!editor) return;
    const end = Math.max(1, editor.state.doc.content.size - 1);
    editor.commands.setTextSelection({
      from: Math.min(end, 1 + from),
      to: Math.min(end, 1 + to),
    });
  }
  function start(offset, focus = true) {
    if (!editable || editor) return;
    display.remove();
    editor = new Editor({
      element: host,
      extensions: extensions(),
      content: docFor(markdown, plain),
      editorProps: {
        attributes: {
          'data-block-text': '',
          'aria-label': options.title ? 'Page title' : 'Block text',
          role: 'textbox',
          'aria-multiline': String(!options.title),
        },
        decorations: options.title ? state => DecorationSet.create(state.doc,
          Array.from(inlineDateRanges(state.doc.textContent), ({from, to, label}) =>
            Decoration.inline(1+from, 1+to, {class:'inline-date', title:label}))) : undefined,
        handleDOMEvents: {
          beforeinput: (_view, event) => options.title && !event.isComposing &&
            ['insertParagraph','insertLineBreak'].includes(event.inputType) &&
            options.key({key:'Enter', preventDefault:() => event.preventDefault()}, api),
        },
        handleKeyDown: (_view, event) => options.key(event, api),
        handlePaste: (_view, e) => {
          if (
            options.title &&
            /[\r\n]/.test(e.clipboardData?.getData('text/plain') || '')
          ) {
            editor.commands.insertContent({
              type: 'text',
              text: e.clipboardData
                .getData('text/plain')
                .replace(/\s*\r?\n\s*/g, ' '),
            });
            return true;
          }
          return false;
        },
      },
      onUpdate: () => {
        const parsed = plain
          ? editor.getText({ blockSeparator: '\n' })
          : editor.getMarkdown();
        markdown = parsed === initialRendered ? original : parsed;
        options.input(markdown, api);
      },
      onSelectionUpdate: () => options.select?.(api),
    });
    editor.registerPlugin(editorLinks());
    original = markdown;
    initialRendered = plain
      ? editor.getText({ blockSeparator: '\n' })
      : editor.getMarkdown();
    if (focus) {
      editor.view.focus();
      writeSelection(offset || 0);
    }
  }
  function offsetOf(node, offset) {
    if (!node || !display.contains(node)) return 0;
    const range = document.createRange();
    range.selectNodeContents(display);
    range.setEnd(node, offset);
    return range.toString().length;
  }
  display.addEventListener('pointerdown', (e) => {
    if (!editable || e.button !== 0 || e.target.closest('a')) return;
    // A range begun while reading must remain selectable. Mount the editing view before default mouse selection.
    const selection = document.caretPositionFromPoint?.(e.clientX, e.clientY);
    const fallback =
      !selection && document.caretRangeFromPoint?.(e.clientX, e.clientY);
    start(
      offsetOf(
        selection?.offsetNode || fallback?.startContainer,
        selection?.offset ?? fallback?.startOffset ?? 0,
      ),
    );
  });
  display.addEventListener('focus', () => start());
  const api = {
    get text() {
      return markdown;
    },
    get dom() {
      return editor?.view.dom || display;
    },
    get visible() {
      return editor
        ? editor.getText({ blockSeparator: '\n' })
        : visibleText(display);
    },
    get cursor() {
      return Math.max(0, (editor?.state.selection.from ?? 1) - 1);
    },
    get end() {
      return Math.max(0, (editor?.state.selection.to ?? 1) - 1);
    },
    caretRect() { return editor?.view.coordsAtPos(editor.state.selection.from) || display.getBoundingClientRect(); },
    replaceToken(from, to, value) {
      if (editable && editor) editor.view.dispatch(editor.state.tr.insertText(value, 1 + from, 1 + to));
    },
    focus(at = 0) {
      start(at);
      if (editor) {
        editor.view.focus();
        writeSelection(at);
      }
    },
    set(text, nextType, canEdit) {
      const nextPlain = options.title || nextType === 'code';
      if (editable !== canEdit) {
        editable = canEdit;
        if (editor) editor.setEditable(editable, false);
        else if (options.title && editable) start(0, false);
        else renderStatic();
      }
      if (text === markdown && nextPlain === plain) return;
      const before = api.visible,
        from = api.cursor,
        to = api.end;
      const focused = editor?.isFocused;
      markdown = text;
      plain = nextPlain;
      if (!editor) {
        renderStatic();
        return;
      }
      editor.commands.setContent(docFor(markdown, plain), {
        emitUpdate: false,
      });
      original = markdown;
      initialRendered = plain
        ? editor.getText({ blockSeparator: '\n' })
        : editor.getMarkdown();
      if (focused)
        writeSelection(
          mapOffset(before, api.visible, from),
          mapOffset(before, api.visible, to),
        );
    },
    destroy() {
      editor?.destroy();
      display.remove();
    },
  };
  if (options.title && editable) start(0, false);
  else renderStatic();
  return api;
}

export function inlineContent(text, plain) {
  const doc = bodyDocFor(text, plain);
  const inline = [];
  for (const block of doc.content || []) {
    if (inline.length) inline.push({ type: 'hardBreak' });
    inline.push(...(block.content || []));
  }
  return inline;
}
export function inlineMarkdown(node) {
  if (node.attrs.kind === 'code')
    return node.textBetween(0, node.content.size, '\n', '\n');
  return parser.markdown.serialize({
    type: 'doc',
    content: [{ type: 'paragraph', content: node.content.toJSON() || [] }],
  });
}
export const inlineSchema = parser.schema;

// Use the same whitelist of text marks as typed content. Page IDs, controls,
// scripts and arbitrary clipboard attributes never become editor content.
export function clipboardParagraphs(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const parsed = DocumentParser.fromSchema(parser.schema).parse(doc.body);
  const paragraphs = [];
  parsed.forEach((block) => {
    if (block.isTextblock) paragraphs.push(block.content.toJSON() || []);
  });
  return paragraphs;
}
