import {
  avatar,
  button,
  displayName,
  element,
  floatingPanel,
  requestJSON,
  statusLine,
} from './discussion-dom.mjs';
import {
  readSelection,
  resolveThreadRanges,
  textNodes,
} from './page-anchors.mjs';

const pageLink = (id) => '/todos/b/' + encodeURIComponent(id);
const uuid = () => crypto.randomUUID();

export function mountPageDiscussion({
  header,
  body,
  selectionToolbar,
  pageId,
  request = requestJSON,
  refresh,
  flush = async () => {},
  relativePosition,
  absolutePosition = (_, position) => position.at,
  urlForPage = pageLink,
  onDismissPinned,
}) {
  const api = '/todos/api/pages/' + encodeURIComponent(pageId);
  const controller = new AbortController();
  const { signal } = controller;
  const host = body.closest('dialog') || document.body;
  const panel = floatingPanel(host, 'pd-discussion', 'Discussion');
  const selectionButton = button(
    '',
    () => openSelection(),
    'pd-selection',
  );
  selectionButton.title = 'Comment';
  selectionButton.setAttribute('aria-label', 'Comment');
  selectionButton.innerHTML = '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-8l-6 4v-4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z"/></svg>';
  const touchPointer = matchMedia('(pointer: coarse)');
  selectionButton.hidden = true;
  selectionButton.onpointerdown = (event) => event.preventDefault();
  host.append(selectionButton);
  const extras = element('span', 'pd-extras');
  const notes = element('div', 'pd-recovered');
  body.after(notes);
  header.append(extras);
  const drafts = new Map();
  const blockMarkers = new Map();
  const highlightName = 'todo-threads';
  let snapshot = { threads: [] };
  let current = null;
  let selection = null;
  let ranges = new Map();
  let frame = 0;
  let busy = false;
  let opening = false;
  let disposed = false;
  let suspended = false;
  const markerKey = 'todos-comment-draft:' + uuid();
  let pinned =
    new URL(location.href).searchParams.get('comment') ||
    location.hash.match(/^#comment-(.+)$/)?.[1];
  let renderedThread = '';
  let activeDraftKey;
  let fallback = null;

  function threadById(id) {
    return (snapshot.threads || []).find((thread) => thread.id === id);
  }
  function firstComment(thread) {
    return (
      thread.comments?.find((comment) => !comment.parent) ||
      thread.comments?.[0]
    );
  }
  function blockElement(id) {
    return textNodes(body).find(
      (node) => node.closest('[data-block-id]')?.dataset.blockId === id,
    );
  }
  function pointFor(thread) {
    return () => {
      const range = ranges.get(thread.id)?.[0];
      return (
        range?.getClientRects()[0] ||
        blockElement(thread.block)?.getBoundingClientRect() ||
        extras.getBoundingClientRect()
      );
    };
  }
  function dismiss() {
    current = null;
    activeDraftKey = null;
    renderedThread = '';
    panel.close();
    panel.node.replaceChildren();
    selectionButton.hidden = true;
    if (pinned) {
      if (onDismissPinned) onDismissPinned();
      else {
        const url = new URL(location.href);
        url.searchParams.delete('comment');
        if (url.hash.startsWith('#comment-')) url.hash = '';
        history.replaceState(history.state, '', url);
      }
      pinned = undefined;
    }
  }
  function show(at) {
    selectionButton.hidden = true;
    panel.open(at);
  }
  function schedule() {
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = 0;
        paint();
      });
  }
  function paint() {
    if (disposed || suspended) return;
    const nodes = textNodes(body);
    ranges = new Map();
    const removed = [];
    const resolved = [];
    const all = [];
    const markers = new Map();
    for (const thread of snapshot.threads || []) {
      if (thread.resolved) {
        resolved.push(thread);
        continue;
      }
      const selected = resolveThreadRanges(thread, nodes, absolutePosition);
      if (selected.length) {
        ranges.set(thread.id, selected);
        all.push(...selected);
      } else if (thread.detached || !blockElement(thread.block)) {
        removed.push(thread);
      } else if (!thread.anchor) {
        const ids = markers.get(thread.block) || [];
        ids.push(thread.id);
        markers.set(thread.block, ids);
      } else if (thread.anchor) {
        // A folded or locally pending block may have no visible endpoints.
        removed.push(thread);
      }
    }
    if (globalThis.CSS?.highlights && globalThis.Highlight) {
      CSS.highlights.set(highlightName, new Highlight(...all));
    } else {
      if (!fallback) {
        fallback = element('div', 'pd-highlights');
        host.append(fallback);
      }
      const highlights = [];
      for (const range of all)
        for (const r of range.getClientRects()) {
          const mark = element('i');
          Object.assign(mark.style, {
            left: r.x + 'px',
            top: r.y + 'px',
            width: r.width + 'px',
            height: r.height + 'px',
          });
          highlights.push(mark);
        }
      fallback.replaceChildren(...highlights);
    }
    for (const [block, marker] of blockMarkers) {
      if (!markers.has(block) || !marker.isConnected) {
        marker.remove();
        blockMarkers.delete(block);
      }
    }
    for (const [block, ids] of markers) {
      if (blockMarkers.has(block)) continue;
      const row = blockElement(block)?.closest('[data-block-id]');
      if (!row) continue;
      const marker = button(
        '◌',
        () =>
          choose(
            (snapshot.threads || []).filter(
              (t) => t.block === block && !t.anchor && !t.resolved,
            ),
            marker,
          ),
        'pd-block-note',
      );
      marker.setAttribute('aria-label', 'Open block discussion');
      row.append(marker);
      blockMarkers.set(block, marker);
    }
    notes.replaceChildren();
    if (removed.length)
      notes.append(
        button(
          'Comments on removed or unavailable text (' + removed.length + ')',
          (event) => choose(removed, event.currentTarget),
          'pd-subtle',
        ),
      );
    if (resolved.length)
      notes.append(
        button(
          'Resolved discussions (' + resolved.length + ')',
          (event) => choose(resolved, event.currentTarget),
          'pd-subtle',
        ),
      );
    panel.place();
  }

  function choose(threads, at) {
    if (busy) return;
    if (threads.length === 1) return openThread(threads[0].id, at);
    current = { kind: 'list' };
    panel.node.replaceChildren(
      ...threads.map((t) =>
        button(
          t.quote || firstComment(t)?.text || 'Discussion',
          () => openThread(t.id, at),
          'pd-choice',
        ),
      ),
    );
    show(at);
  }
  function updateDraftMarker() {
    try {
      if ([...drafts.values()].some((draft) => draft.text.trim()))
        localStorage.setItem(markerKey, String(Date.now()));
      else localStorage.removeItem(markerKey);
    } catch {}
  }
  const draftHeartbeat = setInterval(updateDraftMarker, 10000);
  function updateExtras() {
    updateDraftMarker();
    extras.replaceChildren();
    if (suspended) return;
    for (const [key, draft] of drafts) {
      if (!draft.text.trim() || !draft.meta || key === activeDraftKey) continue;
      extras.append(
        button(
          'Resume draft',
          () => {
            if (draft.meta.kind === 'new') composeNew(draft.meta, extras);
            else openThread(draft.meta.thread, extras, draft.meta);
          },
          'pd-subtle',
        ),
      );
      break;
    }
  }
  function toAnchor(selection) {
    const convert = (p, assoc) => {
      const mapped = relativePosition?.(p.block, p.at, assoc);
      const version =
        mapped?.version ??
        (snapshot.blocks || []).find((b) => b.id === p.block)?.version;
      const at = mapped?.at ?? mapped?.offset ?? p.at;
      if (!Number.isInteger(version) || !Number.isInteger(at))
        throw new Error('The passage changed. Select it again.');
      return { block: p.block, at, version };
    };
    return {
      start: convert(selection.start, 1),
      end: convert(selection.end, -1),
    };
  }
  async function openSelection() {
    if (suspended || !selection || opening || busy) return;
    const selected = selection;
    opening = true;
    try {
      await flush();
      if (disposed || suspended) return;
      const nodes = textNodes(body);
      const visible = resolveThreadRanges(
        { anchor: selected },
        nodes,
        (_, p) => p.at,
      )
        .map((part) => part.toString())
        .join('\n');
      if (visible !== selected.quote)
        throw new Error('The passage changed. Select it again.');
      const anchor = toAnchor(selected);
      const meta = {
        kind: 'new',
        block: anchor.start.block,
        anchor,
        quote: selected.quote,
        key: 'new:' + uuid(),
      };
      composeNew(meta, () => selected.rect);
      getSelection()?.removeAllRanges();
    } catch (error) {
      if (disposed) return;
      current = { kind: 'error' };
      panel.node.replaceChildren(element('p', '', error.message));
      show(() => selected.rect);
    } finally {
      opening = false;
    }
  }
  function newBlockThread(id, trigger) {
    if (suspended || !blockElement(id) || busy) return;
    composeNew(
      { kind: 'new', block: id, quote: '', anchor: null, key: 'new:' + uuid() },
      trigger || blockElement(id),
    );
  }
  function submitter(label) {
    const control = element('button', 'pd-primary', label);
    control.type = 'submit';
    return control;
  }
  async function operation(data, status) {
    if (busy || suspended) return false;
    busy = true;
    if (status) status.textContent = '';
    try {
      const next = await request(api + '/ops', {
        method: 'POST',
        body: data,
        signal,
      });
      if (disposed) return false;
      if (next?.page) update(next);
      else if (refresh) await refresh();
      return true;
    } catch (error) {
      if (!disposed && status) status.textContent = error.message;
      return false;
    } finally {
      busy = false;
    }
  }
  function form(meta, initial, label, onSave) {
    const wrapper = element('form', 'pd-compose');
    const text = element('textarea');
    text.placeholder = label;
    text.setAttribute('aria-label', label);
    text.rows = 2;
    text.required = true;
    const draft = drafts.get(meta.key) || { text: initial || '', meta };
    text.value = draft.text;
    activeDraftKey = meta.key;
    text.oninput = () => {
      draft.text = text.value;
      draft.attempt = undefined;
      if (text.value.trim()) drafts.set(meta.key, draft);
      else drafts.delete(meta.key);
      updateExtras();
    };
    const status = statusLine();
    const send = submitter(
      meta.kind === 'edit' ? 'Save' : meta.kind === 'new' ? 'Post' : 'Reply',
    );
    wrapper.append(text, send, status);
    wrapper.onsubmit = async (event) => {
      event.preventDefault();
      const value = text.value.trim();
      if (busy || !value) return;
      send.disabled = true;
      text.readOnly = true;
      draft.attempt ||= uuid();
      drafts.set(meta.key, draft);
      const ok = await onSave(value, draft.attempt, status);
      if (ok) {
        drafts.delete(meta.key);
        updateExtras();
      }
      send.disabled = false;
      text.readOnly = false;
    };
    text.onkeydown = (event) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        wrapper.requestSubmit();
      }
    };
    return wrapper;
  }
  function composeNew(meta, at) {
    current = meta;
    panel.node.replaceChildren();
    if (meta.quote)
      panel.node.append(element('blockquote', 'pd-quote', meta.quote));
    const editor = form(
      meta,
      '',
      'Write a comment…',
      async (value, id, status) => {
        const newId = id;
        const ok = await operation(
          {
            id,
            kind: 'thread',
            thread: newId,
            block: meta.block,
            quote: meta.quote,
            ...(meta.anchor ? { anchor: meta.anchor } : {}),
            text: value,
          },
          status,
        );
        if (ok && !disposed && current === meta) openThread(newId);
        return ok;
      },
    );
    panel.node.append(editor);
    show(at);
    editor.querySelector('textarea').focus();
    updateExtras();
  }

  function commentMenu(thread, comment, status, isRoot) {
    const details = element('details', 'pd-actions');
    const summary = element('summary', '', '⋯');
    summary.setAttribute(
      'aria-label',
      'Actions for comment by ' + displayName(comment.actor),
    );
    const menu = element('div', 'pd-action-menu');
    const add = (label, icon, action) => {
      const control = button(label, () => {
        details.open = false;
        action();
      });
      control.dataset.icon = icon;
      menu.append(control);
    };
    if (!thread.resolved)
      add('Reply', 'reply', () =>
        openThread(thread.id, null, replyMeta(thread, comment.id)),
      );
    add('Copy link', 'link', async () => {
      const url = new URL(urlForPage(pageId), location.href);
      url.searchParams.set('comment', comment.id);
      try {
        await navigator.clipboard.writeText(url.href);
        status.textContent = 'Link copied.';
      } catch {
        status.textContent = 'Could not copy the link.';
      }
    });
    if (!comment.deleted && comment.text) {
      add('Edit', 'edit', () =>
        openThread(thread.id, null, {
          kind: 'edit',
          thread: thread.id,
          comment: comment.id,
          key: 'edit:' + comment.id,
        }),
      );
      add('Delete', 'trash', () => confirmDelete(thread, comment, status));
    }
    if (isRoot)
      add(
        thread.resolved ? 'Reopen' : 'Resolve',
        thread.resolved ? 'undo' : 'done',
        async () => {
          if (
            await operation(
              {
                kind: 'resolve',
                id: uuid(),
                thread: thread.id,
                resolved: !thread.resolved,
              },
              status,
            )
          ) {
            dismiss();
            updateExtras();
          }
        },
      );
    details.append(summary, menu);
    return details;
  }
  function confirmDelete(thread, comment, status) {
    const box = element('div', 'pd-confirm');
    box.append(
      element('span', '', 'Delete this comment?'),
      button('Delete', async () => {
        if (
          await operation(
            {
              kind: 'deleteComment',
              id: uuid(),
              thread: thread.id,
              comment: comment.id,
            },
            status,
          )
        )
          openThread(thread.id);
      }),
      button('Cancel', () => box.remove(), 'pd-subtle'),
    );
    status.replaceChildren(box);
  }
  function replyMeta(thread, parent) {
    return {
      kind: 'reply',
      thread: thread.id,
      parent,
      key: 'reply:' + thread.id + ':' + parent,
    };
  }
  function openThread(id, anchor, meta) {
    const thread = threadById(id);
    if (!thread || disposed) return;
    const root = firstComment(thread);
    if (!root) return;
    current = { kind: 'thread', id, meta: meta || null };
    renderedThread = JSON.stringify(thread);
    panel.node.replaceChildren();
    const status = statusLine();
    if (thread.quote)
      panel.node.append(element('blockquote', 'pd-quote', thread.quote));
    if (thread.detached)
      panel.node.append(
        element('small', 'pd-muted', 'Quoted text was removed.'),
      );
    if (thread.resolved)
      panel.node.append(element('small', 'pd-muted', 'Resolved'));
    const comments = thread.comments || [];
    const children = new Map(),
      byId = new Map(comments.map((c) => [c.id, c]));
    for (const c of comments) {
      const parent = c.parent && byId.has(c.parent) ? c.parent : null;
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(c);
    }
    const pending = (children.get(null) || [])
      .slice()
      .reverse()
      .map((c) => ({ c, depth: 0 }));
    const visited = new Set();
    while (pending.length) {
      const { c, depth } = pending.pop();
      if (visited.has(c.id)) continue;
      visited.add(c.id);
      const row = element('article', 'pd-comment');
      row.dataset.commentId = c.id;
      row.style.setProperty('--depth', Math.min(depth, 3));
      const author = element('div', 'pd-author');
      author.append(
        avatar(c.actor),
        element('strong', '', displayName(c.actor)),
        commentMenu(thread, c, status, c.id === root.id),
      );
      row.append(author);
      if (depth > 1)
        row.append(
          element(
            'small',
            'pd-muted',
            'Reply to ' + displayName(byId.get(c.parent)?.actor),
          ),
        );
      row.append(
        element('p', '', c.deleted || !c.text ? 'Deleted comment' : c.text),
      );
      panel.node.append(row);
      const replies = children.get(c.id) || [];
      for (let i = replies.length - 1; i >= 0; i--)
        pending.push({ c: replies[i], depth: depth + 1 });
    }
    panel.node.append(status);
    activeDraftKey = null;
    if (!thread.resolved || meta?.kind === 'edit') {
      const draftMeta = meta || replyMeta(thread, root.id);
      const target = byId.get(draftMeta.comment || draftMeta.parent);
      if (target) {
        const label =
          draftMeta.kind === 'edit'
            ? 'Edit comment'
            : draftMeta.parent === root.id
              ? 'Reply…'
              : 'Reply to ' + displayName(target.actor);
        const composer = form(
          draftMeta,
          draftMeta.kind === 'edit' ? target.text : '',
          label,
          async (value, opId, message) => {
            const payload =
              draftMeta.kind === 'edit'
                ? { kind: 'editComment', comment: target.id }
                : { kind: 'reply', comment: opId, parent: target.id };
            const ok = await operation(
              { ...payload, id: opId, thread: id, text: value },
              message,
            );
            if (ok && current?.id === id) {
              drafts.delete(draftMeta.key);
              openThread(id);
            }
            return ok;
          },
        );
        panel.node.append(composer);
      }
    }
    show(anchor || pointFor(thread));
    if (meta) panel.node.querySelector('textarea')?.focus();
    updateExtras();
  }

  function update(next) {
    if (disposed || suspended || !next) return;
    if (
      Number.isFinite(next.revision) &&
      Number.isFinite(snapshot.revision) &&
      next.revision < snapshot.revision
    )
      return;
    snapshot = next;
    if (current?.kind === 'thread') {
      const changed = threadById(current.id);
      if (!changed) dismiss();
      else if (!busy && JSON.stringify(changed) !== renderedThread) {
        const active = panel.node.querySelector('textarea');
        const editing = active && document.activeElement === active;
        const start = active?.selectionStart,
          end = active?.selectionEnd;
        openThread(current.id, null, current.meta);
        const nextInput = panel.node.querySelector('textarea');
        if (editing && nextInput) {
          nextInput.focus();
          nextInput.setSelectionRange(start, end);
        }
      }
    }
    updateExtras();
    schedule();
    if (pinned && !current) {
      const linked = (next.threads || []).find(
        (t) => t.id === pinned || t.comments.some((c) => c.id === pinned),
      );
      if (linked) {
        const id = pinned;
        requestAnimationFrame(() => {
          if (disposed || current || pinned !== id) return;
          blockElement(linked.block)?.scrollIntoView({ block: 'nearest' });
          openThread(linked.id);
          const item = [
            ...panel.node.querySelectorAll('[data-comment-id]'),
          ].find((n) => n.dataset.commentId === id);
          item?.scrollIntoView({ block: 'nearest' });
        });
      }
    }
  }
  function selectionChange() {
    if (
      suspended ||
      opening ||
      panel.node.contains(document.activeElement)
    ) {
      selectionButton.hidden = true;
      return;
    }
    const next = readSelection(body);
    if (next) selection = next;
    selectionButton.hidden = !next;
    if (next) {
      const container = touchPointer.matches && selectionToolbar && !selectionToolbar.hidden
        ? selectionToolbar : host;
      if (selectionButton.parentElement !== container) container.append(selectionButton);
      const rect = next.rect;
      const offscreen = rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth;
      // Keep the selection so scrolling it back into view also brings back its action.
      selectionButton.style.visibility = container === host && offscreen ? 'hidden' : '';
      if (container === host) {
        const {width, height} = selectionButton.getBoundingClientRect();
        selectionButton.style.left = Math.max(4, Math.min(innerWidth - width - 4, next.rect.right - width)) + 'px';
        const below = next.rect.bottom + 4;
        selectionButton.style.top = Math.max(4, below + height <= innerHeight ? below : next.rect.top - height - 4) + 'px';
      }
    }
  }
  document.addEventListener('selectionchange', selectionChange, { signal });
  touchPointer.addEventListener('change', selectionChange, { signal });
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (
        panel.node.contains(event.target) ||
        extras.contains(event.target) ||
        notes.contains(event.target) ||
        selectionButton.contains(event.target)
      )
        return;
      if (!panel.node.hidden) {
        dismiss();
        updateExtras();
      }
    },
    { signal },
  );
  document.addEventListener(
    'keydown',
    (event) => {
      if (
        event.key === 'Escape' &&
        (!panel.node.hidden || !selectionButton.hidden)
      ) {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
        updateExtras();
      } else if (
        (event.metaKey || event.ctrlKey) &&
        event.altKey &&
        event.key.toLowerCase() === 'm' &&
        !suspended
      ) {
        selection = readSelection(body);
        if (selection) {
          event.preventDefault();
          void openSelection();
        }
      }
    },
    { signal, capture: true },
  );
  body.addEventListener(
    'click',
    (event) => {
      if (getSelection()?.toString() || busy) return;
      const hits = [];
      for (const [id, parts] of ranges) {
        if (
          parts.some((range) =>
            [...range.getClientRects()].some(
              (r) =>
                event.clientX >= r.left &&
                event.clientX <= r.right &&
                event.clientY >= r.top &&
                event.clientY <= r.bottom,
            ),
          )
        )
          hits.push(threadById(id));
      }
      if (hits.length) choose(hits, pointFor(hits[0]));
    },
    { signal },
  );
  const mutations = new MutationObserver((records) => {
    if (records.some((record) => !record.target.closest?.('.pd-block-note')))
      schedule();
  });
  mutations.observe(body, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  window.addEventListener(
    'scroll',
    () => {
      if (!selectionButton.hidden) selectionChange();
      schedule();
    },
    { capture: true, signal },
  );
  window.addEventListener('resize', schedule, { signal });
  return {
    update,
    newBlockThread,
    hasUnsubmittedChanges: () =>
      busy || [...drafts.values()].some((draft) => draft.text.trim()),
    suspend() {
      suspended = true;
      dismiss();
      updateExtras();
      selection = null;
      extras.hidden = true;
      notes.hidden = true;
      fallback?.replaceChildren();
      globalThis.CSS?.highlights?.delete(highlightName);
    },
    resume() {
      if (disposed) return;
      suspended = false;
      extras.hidden = false;
      notes.hidden = false;
      updateExtras();
      schedule();
    },
    destroy() {
      disposed = true;
      controller.abort();
      mutations.disconnect();
      if (frame) cancelAnimationFrame(frame);
      globalThis.CSS?.highlights?.delete(highlightName);
      for (const marker of blockMarkers.values()) marker.remove();
      clearInterval(draftHeartbeat);
      try {
        localStorage.removeItem(markerKey);
      } catch {}
      fallback?.remove();
      notes.remove();
      panel.destroy();
      selectionButton.remove();
      extras.remove();
      drafts.clear();
    },
  };
}
