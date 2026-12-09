import {Editor, Extension} from '@tiptap/core';
import {TaskItem, TaskList} from '@tiptap/extension-list';
import {Markdown} from '@tiptap/markdown';
import {Decoration, DecorationSet} from '@tiptap/pm/view';
import {Plugin, PluginKey} from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import Suggestion from '@tiptap/suggestion';
import {editorLinks} from './editor-links.mjs';

const slashKey = new PluginKey('todosSlashCommands');

const commands = [
  ['Text', chain => chain.setParagraph()],
  ['Heading 1', chain => chain.setHeading({level: 1})],
  ['Heading 2', chain => chain.setHeading({level: 2})],
  ['Heading 3', chain => chain.setHeading({level: 3})],
  ['Bullet list', chain => chain.toggleBulletList()],
  ['Numbered list', chain => chain.toggleOrderedList()],
  ['To-do list', chain => chain.toggleTaskList()],
  ['Quote', chain => chain.toggleBlockquote()],
  ['Code block', chain => chain.toggleCodeBlock()],
  ['Divider', chain => chain.setHorizontalRule()]
];

function slashCommands(container) {
  return Extension.create({
    name: 'slashCommands',
    addProseMirrorPlugins() {
      return [Suggestion({
        editor: this.editor,
        pluginKey: slashKey,
        char: '/',
        allowSpaces: true,
        startOfLine: true,
        container,
        floatingUi: {strategy: 'fixed'},
        allow: ({state, range}) => {
          const block = state.doc.resolve(range.from).parent;
          return block.type.name === 'paragraph';
        },
        items: ({query}) => commands.filter(([title]) => title.toLowerCase().includes(query.toLowerCase())),
        command: ({editor, range, props: [, command]}) => {
          command(editor.chain().focus().deleteRange(range)).run();
        },
        render: () => {
          const menu = document.createElement('div');
          menu.className = 'slash-menu';
          menu.setAttribute('role', 'menu');
          menu.setAttribute('aria-label', 'Formatting commands');
          let unmount;
          let active = 0;
          let props;
          const highlight = () => {
            for (const [i, button] of Array.from(menu.children).entries())
              button.classList.toggle('selected', i === active);
          };
          const render = next => {
            props = next;
            active = 0;
            menu.hidden = !props.items.length;
            menu.replaceChildren(...props.items.map(item => {
              const button = document.createElement('button');
              button.type = 'button';
              button.tabIndex = -1;
              button.setAttribute('role', 'menuitem');
              button.textContent = item[0];
              button.onmousedown = event => event.preventDefault();
              button.onclick = () => props.command(item);
              return button;
            }));
            highlight();
          };
          return {
            onStart(next) {
              render(next);
              unmount = next.mount(menu);
            },
            onUpdate: render,
            onKeyDown({event}) {
              if (!props?.items.length || event.isComposing) return false;
              if (event.key === 'Enter') {
                props.command(props.items[active]);
                return true;
              }
              if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return false;
              const step = event.key === 'ArrowDown' ? 1 : -1;
              active = (active + step + props.items.length) % props.items.length;
              highlight();
              menu.children[active].scrollIntoView({block: 'nearest'});
              return true;
            },
            onExit() { unmount?.(); }
          };
        }
      })];
    }
  });
}

// The Markdown draft contains text only. Paint the queued photo at its actual
// block boundary without serializing it into the draft as an image URL.
const coverPreview = new PluginKey('queuedCoverPhoto');
const coverExtension = Extension.create({
  name: 'queuedCoverPhoto',
  addProseMirrorPlugins() {
    return [new Plugin({
      key: coverPreview,
      state: {
        init: () => DecorationSet.empty,
        apply(tr, value) {
          const data = tr.getMeta(coverPreview);
          if (data === null) return DecorationSet.empty;
          if (!data) return value.map(tr.mapping, tr.doc);
          return DecorationSet.create(tr.doc, [Decoration.widget(data.at, data.element, {side:-1})]);
        }
      },
      props: {decorations: state => coverPreview.getState(state)}
    })];
  }
});

export function createNotesEditor(element, container, onUpdate) {
  const editor = new Editor({
    element,
    extensions: [
      StarterKit.configure({
        heading: {levels: [1, 2, 3]},
        underline: false
      }),
      TaskList,
      TaskItem.configure({nested: true}),
      Markdown,
      coverExtension,
      Extension.create({name: 'todosEditorLinks', addProseMirrorPlugins: () => [editorLinks()]}),
      slashCommands(container)
    ],
    editorProps: {
      attributes: {'aria-label': 'Task body', 'aria-multiline': 'true', role: 'textbox'}
    },
    onUpdate
  });
  let original;
  let initialMarkdown;
  return {
    load(notes) {
      editor.commands.setContent(notes, {contentType: 'markdown', emitUpdate: false});
      original = notes;
      initialMarkdown = editor.getMarkdown();
    },
    coverSlot(y) {
      let count = 0;
      for (const child of editor.view.dom.children) {
        if (child.classList.contains('ProseMirror-widget')) continue;
        const items = child.matches('ul,ol') ? Array.from(child.children) : [child];
        for (const item of items) {
          const bounds = item.getBoundingClientRect();
          if (y < bounds.top + bounds.height / 2) return {index:count, item};
          count++;
        }
      }
      return {index:count};
    },
    showCover(element, index) {
      let at = 0, remaining = index;
      for (let i = 0; remaining > 0 && i < editor.state.doc.childCount; i++) {
        const node = editor.state.doc.child(i);
        const list = ['bulletList','orderedList','taskList'].includes(node.type.name);
        if (list && remaining < node.childCount) {
          at++;
          for (let j = 0; j < remaining; j++) at += node.child(j).nodeSize;
          break;
        }
        remaining -= list ? node.childCount : 1;
        at += node.nodeSize;
      }
      editor.view.dispatch(editor.state.tr.setMeta(coverPreview, element ? {at,element} : null));
    },
    destroy() {
      editor.destroy();
    },
    isSuggesting() {
      return slashKey.getState(editor.state).active;
    },
    value() {
      const markdown = editor.getMarkdown();
      return markdown === initialMarkdown ? original : markdown;
    }
  };
}
