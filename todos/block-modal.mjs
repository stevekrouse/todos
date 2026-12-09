// History belongs to the board. A new frame has its own editor state, but shares
// the dialog and the board underneath with the previous card or subpage.
const blockPath =
  /^\/todos\/b\/([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})\/?$/i;

export function blockAt(url = location) {
  return blockPath.exec(url.pathname)?.[1];
}

export function createBlockModal({
  dialog,
  openLegacy,
  closeLegacy,
  showBoard,
  pageBoardDrop,
  showDrop,
  syncBoard,
  showSearch,
}) {
  let active;
  let opener;
  let navigation = 0;
  let closingLegacy = false;
  let restoringEntry;
  let preparedForBack;

  function restoreFocus() {
    const id = opener?.id;
    const el = opener?.element?.isConnected
      ? opener.element
      : id &&
        document.querySelector('[data-task="' + CSS.escape(id) + '"] button');
    el?.focus({ preventScroll: true });
    opener = undefined;
  }

  async function readyToLeave() {
    if (active?.legacy) {
      closingLegacy = true;
      try {
        return await closeLegacy();
      } finally {
        closingLegacy = false;
      }
    }
    return (await active?.frame?.prepareToLeave?.()) !== false;
  }

  function endTransition() {
    dialog.removeAttribute('data-transitioning');
    dialog.style.removeProperty('--transition-height');
    dialog.querySelector('.todo-card-transition')?.remove();
  }

  function display(url, state) {
    const id = blockAt(url);
    const keepShell = id && dialog.open && !dialog.hasAttribute('data-preparing') &&
      active?.frame && !state?.todoModal?.legacy &&
      (state?.todoModal?.mention || active.state?.todoModal?.mention);
    // Do not expose the board for a frame just because a different editor is
    // loading. Retain only the modal shell, not an extra live editor.
    const height = keepShell && dialog.getBoundingClientRect().height;
    endTransition();
    dialog.removeAttribute('data-board-drop');
    dialog.removeAttribute('data-keyboard-editing');
    showDrop(null);
    active?.unsubscribe?.();
    active?.frame?.releaseOutlineViewport?.();
    active?.frame?.remove();
    if (!id) {
      active = undefined;
      if (dialog.open) dialog.close();
      showBoard();
      restoreFocus();
      return;
    }
    const entry = { id, url: url.href, state, legacy: false };
    active = entry;
    if (state?.todoModal?.legacy && openLegacy(id)) {
      entry.legacy = true;
      if (dialog.open) dialog.close();
      return;
    }
    const frame = document.createElement('iframe');
    frame.title = 'Edit task';
    entry.frame = frame;
    function remember(patch, next = new URL(location.href)) {
      if (active !== entry || location.href !== entry.url) return;
      const value = {
        ...history.state,
        todoModal: { ...history.state?.todoModal, ...patch },
      };
      history.replaceState(value, '', next);
      entry.url = next.href;
      entry.state = value;
    }
    frame.todosModal = {
      boardDrop(id, x, y) {
        if (active !== entry) return null;
        const bounds = frame.getBoundingClientRect();
        const outside = x < 0 || y < 0 || x >= bounds.width || y >= bounds.height;
        const target = outside ? pageBoardDrop(bounds.left + x, bounds.top + y, id) : null;
        dialog.toggleAttribute('data-board-drop', outside);
        showDrop(target);
        return target;
      },
      boardMoved() {
        if (active === entry) void syncBoard();
      },
      clearBoardDrop() {
        if (active !== entry) return;
        dialog.removeAttribute('data-board-drop');
        showDrop(null);
      },
      reveal() {
        if (active !== entry) return;
        endTransition();
        dialog.removeAttribute('data-preparing');
      },
      onDownload(listener) {
        const receive = event => { if (active === entry) listener(event.detail); };
        window.addEventListener('todos-page-downloaded', receive);
        entry.unsubscribe = () => window.removeEventListener('todos-page-downloaded', receive);
      },
      get loadMentionOnCacheMiss() {
        return !!keepShell;
      },
      get pageOnly() {
        return entry.state?.todoModal?.page === id;
      },
      get fromBoard() {
        return !!entry.state?.todoModal?.fromBoard;
      },
      select(block, { clearComment = false } = {}) {
        if (
          active !== entry ||
          !blockAt(new URL('/todos/b/' + block, location.origin))
        )
          return;
        const next = new URL(location.href);
        next.pathname = '/todos/b/' + block;
        if (clearComment) {
          next.searchParams.delete('comment');
          next.hash = '';
        }
        if (next.href !== entry.url) remember({}, next);
      },
      navigate(href, options) {
        if (active === entry) return open(href, options);
      },
      get canSearch() {
        return active === entry;
      },
      search() {
        if (this.canSearch) void showSearch();
      },
      close() {
        if (active === entry) return dismiss();
      },
      fitKeyboard(geometry) {
        if (active !== entry) return;
        dialog.toggleAttribute('data-keyboard-editing', !!geometry);
        if (geometry) {
          dialog.style.setProperty('--keyboard-height', geometry.height + 'px');
          dialog.style.setProperty('--keyboard-inset', geometry.inset + 'px');
          dialog.style.setProperty('--keyboard-left', geometry.left + 'px');
          dialog.style.setProperty('--keyboard-right', geometry.right + 'px');
          dialog.style.setProperty('--keyboard-width', geometry.width + 'px');
        }
      },
      resize(height) {
        if (active === entry && Number.isFinite(height))
          frame.style.height = Math.max(100, Math.ceil(height)) + 'px';
      },
      scroll(y) {
        if (
          active === entry &&
          Number.isFinite(y) &&
          y !== (entry.state?.todoModal?.scrollTop ?? 0)
        )
          remember({ scrollTop: y });
      },
      get scrollTop() {
        return entry.state?.todoModal?.scrollTop || 0;
      },
      async leave(href) {
        const to = new URL(href, location.href);
        if (
          active === entry &&
          (to.protocol === 'https:' || to.protocol === 'http:') &&
          (await readyToLeave())
        )
          location.assign(to.href);
      },
    };
    const src = new URL('/todos/page-shell', location.origin);
    src.searchParams.set('block', id);
    const comment =
      url.searchParams.get('comment') || url.hash.match(/^#comment-(.+)$/)?.[1];
    if (comment) src.searchParams.set('comment', comment);
    frame.src = src.href;
    if (keepShell) {
      dialog.setAttribute('data-transitioning', '');
      dialog.style.setProperty('--transition-height', height + 'px');
      const status = document.createElement('div');
      status.className = 'todo-card-transition';
      status.setAttribute('role', 'status');
      status.textContent = 'Opening task…';
      dialog.replaceChildren(frame, status);
    } else {
      dialog.setAttribute('data-preparing', '');
      dialog.replaceChildren(frame);
    }
    if (!dialog.open) dialog.showModal();
    dialog.focus({ preventScroll: true });
  }

  function reusableMentionEditor(url, state) {
    const id = blockAt(url);
    return id && active?.frame && !state?.todoModal?.legacy && !url.search && !url.hash &&
      active.frame.canShowMentionBlock?.(id);
  }

  function reuseMentionEditor(url, state) {
    const id = blockAt(url);
    if (!active.frame.showMentionBlock(id)) return false;
    active.id = id;
    active.url = url.href;
    active.state = state;
    return true;
  }

  async function open(href, { legacy = false, trigger, mention = false, page = false } = {}) {
    const url = new URL(href, location.origin);
    if (url.origin !== location.origin || !blockAt(url)) return false;
    // history.go is asynchronous. Finish returning to the board before pushing another card.
    if (preparedForBack) await new Promise(resolve => window.addEventListener('popstate', resolve, {once:true}));
    const target = blockAt(url);
    const parent = active?.frame?.currentPage?.();
    if (url.href === active?.url && (!page || parent === target)) return true;
    const attempt = ++navigation;
    const reuse = mention && reusableMentionEditor(url);
    // In-page jumps leave queued edits and the live editor in place.
    if ((!reuse && !(await readyToLeave())) || attempt !== navigation) return false;
    // A paragraph and the page created from it share an address. Preserve the
    // containing document for Back when following that same-address link.
    if (page && parent && parent !== target && active?.url === url.href)
      active.frame.todosModal.select(parent, {clearComment:true});
    const prev = history.state?.todoModal;
    if (!active)
      opener = { element: trigger || document.activeElement, id: blockAt(url) };
    const modal = {
      fromBoard: active ? !!prev?.fromBoard : true,
      depth: (active ? prev?.depth || 0 : 0) + 1,
      legacy,
      ...(mention ? {mention:true} : {}),
      ...(page ? {page:target} : {}),
    };
    const state = { todoModal: modal };
    history.pushState(state, '', url);
    if (!reuse || !reuseMentionEditor(url, state)) display(url, state);
    return true;
  }

  async function dismiss() {
    if (!active) return false;
    const attempt = ++navigation;
    if (!(await readyToLeave()) || attempt !== navigation) return false;
    const modal = active.state?.todoModal;
    if (modal?.fromBoard && modal.depth > 0) {
      preparedForBack = active;
      history.go(-modal.depth);
    } else {
      // A pasted link has no board entry to go back to.
      history.replaceState(null, '', '/todos/');
      display(new URL(location.href), null);
    }
    return true;
  }

  window.addEventListener('popstate', async () => {
    const attempt = ++navigation;
    const target = new URL(location.href),
      state = history.state;
    const prior = active;
    if (restoringEntry && target.href === restoringEntry.url) {
      restoringEntry = undefined;
      return;
    }
    const mention = state?.todoModal?.mention || prior?.state?.todoModal?.mention;
    const reuse = mention && reusableMentionEditor(target, state);
    if (!reuse && prior && preparedForBack !== prior && !(await readyToLeave())) {
      if (attempt === navigation) {
        // Return to the original entry. Pushing here would discard Forward and
        // add a duplicate card every time a draft prevents Back navigation.
        const steps =
          (prior.state?.todoModal?.depth || 0) - (state?.todoModal?.depth || 0);
        if (steps) {
          restoringEntry = prior;
          history.go(steps);
        } else history.replaceState(prior.state, '', prior.url);
      }
      return;
    }
    preparedForBack = undefined;
    if (attempt === navigation && (!reuse || !reuseMentionEditor(target, state)))
      display(target, state);
  });
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    void dismiss();
  });
  // Browsers route keyboard events to the dialog itself before the user focuses
  // the framed editor. Native cancel handles Escape in that state.
  const outside = (e) => {
    if (e.target !== dialog) return false;
    const r = dialog.getBoundingClientRect();
    return (
      e.clientX < r.left ||
      e.clientX >= r.right ||
      e.clientY < r.top ||
      e.clientY >= r.bottom
    );
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (e) => {
    pressedOutside = outside(e);
  });
  dialog.addEventListener('click', (e) => {
    if (pressedOutside && outside(e)) void dismiss();
    pressedOutside = false;
  });
  return {
    open,
    restore() {
      const url = new URL(location.href);
      if (!history.state?.todoModal)
        history.replaceState(
          { ...history.state, todoModal: { fromBoard: false, depth: 0 } },
          '',
          url,
        );
      display(url, history.state);
    },
    legacyClosed() {
      if (active?.legacy && !closingLegacy && active.url === location.href) {
        active.legacy = false;
        void dismiss();
      }
    },
  };
}
