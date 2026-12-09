// Shared by the Todos page editor and the Fabric document canvas.
export function blockCommands(make, button) {
  let menu, menuActive;
  const types = [
    ['Text', 'paragraph'],
    ['To-do', 'todo'],
    ['Toggle', 'toggle'],
    ['Page', 'page'],
    ['Quote', 'quote'],
    ['Heading 1', 'heading1'],
    ['Heading 2', 'heading2'],
    ['Heading 3', 'heading3'],
    ['Toggle heading 1', 'toggleHeading1'],
    ['Toggle heading 2', 'toggleHeading2'],
    ['Toggle heading 3', 'toggleHeading3'],
    ['Bullet list', 'bullet'],
    ['Numbered list', 'number'],
    ['Code block', 'code'],
    ['Divider', 'divider'],
    ['Photo', 'photo'],
  ];
  const shortcuts = {
        '>': 'toggle',
        '"': 'quote',
        '[]': 'todo',
        '[ ]': 'todo',
        '#': 'heading1',
        '##': 'heading2',
        '###': 'heading3',
        '-': 'bullet',
        '*': 'bullet',
        '1.': 'number',
        '```': 'code',
      };
  function closeMenu() {
    menu?.remove();
    menu = undefined;
    menuActive = undefined;
  }
  const typeGlyphs = {
    paragraph: '¶',
    todo: '☑',
    toggle: '▸',
    page: '▤',
    quote: '❝',
    heading1: 'H₁',
    heading2: 'H₂',
    heading3: 'H₃',
    toggleHeading1: '▸H₁',
    toggleHeading2: '▸H₂',
    toggleHeading3: '▸H₃',
    bullet: '•≡',
    number: '1.',
    code: '‹›',
    divider: '―',
    photo: '▧',
  };
  function commands(anchor, items, choose, focusMenu = false) {
    closeMenu();
    if (!items.length) return;
    menu = make('div', 'block-menu');
    menu.setAttribute('role', 'listbox');
    let active = 0;
    function highlight() {
      [...menu.children].forEach((c, i) =>
        c.setAttribute('aria-selected', String(i === active)),
      );
    }
    const run = (i) => {
      closeMenu();
      choose(items[i]);
    };
    for (const [i, [name, value, icon]] of items.entries()) {
      const b = button(name, () => run(i));
      if (icon) b.dataset.icon = icon;
      else if (typeGlyphs[value]) {
        const glyph = make('span', 'type-glyph');
        glyph.textContent = typeGlyphs[value];
        glyph.setAttribute('aria-hidden', 'true');
        b.prepend(glyph);
      }
      b.setAttribute('role', 'option');
      b.onmousedown = (e) => e.preventDefault();
      menu.append(b);
    }
    document.body.append(menu);
    const r = anchor.getBoundingClientRect();
    const below = innerHeight - r.bottom - 6, above = r.top - 6;
    const placeBelow = below >= 64 || below >= above;
    menu.style.maxHeight = Math.max(40, Math.min(320, placeBelow ? below : above)) + 'px';
    const h = menu.getBoundingClientRect().height;
    menu.style.left =
      Math.max(5, Math.min(innerWidth - menu.offsetWidth - 5, r.left)) + 'px';
    menu.style.top =
      (placeBelow ? r.bottom + 2 : Math.max(5, r.top - h - 2)) +
      'px';
    menuActive = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMenu();
        if (focusMenu) anchor.focus({ preventScroll: true });
        return true;
      }
      if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
        e.preventDefault();
        active =
          (active + (e.key === 'ArrowDown' ? 1 : -1) + items.length) %
          items.length;
        highlight();
        if (focusMenu) menu.children[active].focus({ preventScroll: true });
        const item = menu.children[active];
        if (item.offsetTop < menu.scrollTop) menu.scrollTop = item.offsetTop;
        else if (item.offsetTop + item.offsetHeight > menu.scrollTop + menu.clientHeight)
          menu.scrollTop = item.offsetTop + item.offsetHeight - menu.clientHeight;
        return true;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        run(active);
        return true;
      }
      return false;
    };
    if (focusMenu) {
      menu.onkeydown = (e) => {
        if (menuActive?.(e)) e.stopPropagation();
      };
      menu.firstElementChild.focus({ preventScroll: true });
    }
    highlight();
  }
  function matching(query) {
    const search = query.toLowerCase();
    return types.filter(([name,type]) => (type === 'photo' && 'image'.includes(search)) ||
      name.toLowerCase().includes(search) || type.toLowerCase().includes(search));
  }
  function dropZone(fraction, nestable) {
    if (fraction < 0.26) return 'above';
    if (fraction > 0.74) return 'below';
    return nestable ? 'inside' : fraction < 0.5 ? 'above' : 'below';
  }
  function edgeScroll(y, height) {
    const edge = 60;
    if (y < 0 || y >= height) return 0;
    if (y < edge) return -Math.ceil((edge-y)*0.18);
    if (y > height-edge) return Math.ceil((y-height+edge)*0.18);
    return 0;
  }
  return { types, matching, shortcuts, dropZone, edgeScroll, commands, close:closeMenu, key:event => menuActive?.(event),
    get element() { return menu; } };
}

