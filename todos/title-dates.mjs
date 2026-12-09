import {urlRanges} from './editor-links.mjs';
import { blockCommands } from '../fabric/shell/block-commands.mjs';
import { inlineDateRanges, dateMention, titleDateOptions, triggerAt } from './page-typeahead.mjs';

export function renderTitleDates(element, text) {
  const fragment = document.createDocumentFragment();
  function appendText(value) {
    let at = 0;
    for (const {from,to,href} of urlRanges(value)) {
      fragment.append(value.slice(at,from));
      const nested = element.closest('button,a') || element.matches('button,a');
      const link = document.createElement(nested ? 'span' : 'a');
      link.className = 'title-url';
      link.textContent = value.slice(from,to);
      link.title = href;
      if (nested) link.onclick = e => {
        if (!e.metaKey && !e.ctrlKey) return;
        e.preventDefault(); e.stopPropagation(); window.open(href,'_blank','noopener,noreferrer');
      };
      else {link.href = href; link.target = '_blank'; link.rel = 'noopener noreferrer';}
      fragment.append(link); at = to;
    }
    fragment.append(value.slice(at));
  }
  let offset = 0;
  for (const {from, to, label} of inlineDateRanges(text)) {
    appendText(text.slice(offset, from));
    const chip = document.createElement('span');
    chip.className = 'inline-date';
    chip.title = label;
    chip.textContent = text.slice(from, to);
    fragment.append(chip);
    offset = to;
  }
  appendText(text.slice(offset));
  element.replaceChildren(fragment);
}

// Plain board title fields keep native selection; the page title uses ProseMirror.
export function attachTitleDates(field) {
  const textarea = field instanceof HTMLTextAreaElement;
  const menu = blockCommands((tag, cls) => Object.assign(document.createElement(tag), {className: cls === 'block-menu' ? 'block-menu title-date-menu' : cls || ''}),
    (text, onclick) => Object.assign(document.createElement('button'), {textContent:text, type:'button', tabIndex:-1, onclick}));
  function selection() {
    if (textarea) return field.selectionStart === field.selectionEnd && {text:field.value, end:field.selectionEnd};
    const s = getSelection();
    if (!s?.rangeCount || !s.isCollapsed || !field.contains(s.anchorNode)) return;
    const range = s.getRangeAt(0).cloneRange();
    range.selectNodeContents(field);
    range.setEnd(s.anchorNode, s.anchorOffset);
    return {text:field.textContent, end:range.toString().length};
  }
  let active;
  function close() {
    menu.close();
    active = undefined;
    field.removeAttribute('aria-controls');
  }
  function show() {
    close();
    if (field.readOnly || document.activeElement !== field) return;
    const s = selection();
    const token = s && triggerAt(s.text, s.end);
    if (token?.kind !== '@') return;
    const choices = titleDateOptions(s.text, token);
    if (!choices.length) return;
    active = s;
    menu.commands(field, choices, ([, date]) => {
      const current = selection();
      close();
      if (current?.end !== token.end || current.text !== s.text) return;
      const suffix = s.text.slice(token.end);
      const insert = dateMention(date, suffix);
      if (textarea) field.setRangeText(insert, token.at, token.end, 'end');
      else {
        const range = document.createRange();
        const walker = document.createTreeWalker(field, NodeFilter.SHOW_TEXT);
        let pos = 0;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const end = pos + node.length;
          if (token.at >= pos && token.at < end) range.setStart(node, token.at - pos);
          if (token.end > pos && token.end <= end) { range.setEnd(node, token.end-pos); break; }
          pos = end;
        }
        range.deleteContents();
        const typed = document.createTextNode(insert);
        range.insertNode(typed);
        range.setStartAfter(typed);
        range.collapse(true);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      }
      field.dispatchEvent(new Event('input', {bubbles:true}));
      close();
    });
    const list = menu.element;
    list.setAttribute('aria-label', 'Mention a date');
    list.id = 'title-dates-' + crypto.randomUUID();
    field.setAttribute('aria-controls', list.id);
    list.onpointerdown = e => e.preventDefault();
    const dialog = field.closest('dialog');
    if (dialog) dialog.append(list);
  }
  field.addEventListener('input', e => { if (!e.isComposing) show(); });
  field.addEventListener('compositionstart', close);
  field.addEventListener('compositionend', show);
  field.addEventListener('blur', close);
  const key = e => {
    if (e.isComposing || !menu.element) return;
    const current = selection();
    if (!current || active?.end !== current.end || active.text !== current.text) return close();
    if (menu.key(e)) {
      e.stopImmediatePropagation();
      if (!menu.element) close();
    } else if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Tab'].includes(e.key)) close();
  };
  field.addEventListener('keydown', key, true);
  field.addEventListener('beforeinput', e => {
    if (!e.isComposing && ['insertParagraph','insertLineBreak'].includes(e.inputType) && menu.element)
      key({ key:'Enter', preventDefault:() => e.preventDefault(), stopImmediatePropagation:() => e.stopImmediatePropagation() });
  }, true);
  field.addEventListener('pointerdown', close);
  return close;
}
