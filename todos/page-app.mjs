import { mentionLabel } from './mention-reference.mjs';
import {blockConversion} from './block-conversion.mjs';
import {bindImage} from './image-viewer.mjs';
import { historyPatch, applyHistoryPatch } from './page-history-preview.mjs';
import { importNotes } from './page-migration.mjs';
import { toggleState, unfoldedRows, continuationType } from './toggle-state.mjs';
import { renderTitleDates } from './title-dates.mjs';
import { blockOptions, dateMention, dateOptions, titleDateOptions, triggerAt } from './page-typeahead.mjs';
import { indexMention, mentionResults } from './block-mentions.mjs';
import { blockAt } from './block-modal.mjs';
import { blockCommands } from '../fabric/shell/block-commands.mjs';
import { diffWordsWithSpace } from 'diff';
import { textField } from './page-editor.mjs';
import { createPageBody } from './page-body.mjs';
import { mapOffset, rebaseDraft } from './page-text.mjs';
import {
  cachePage,
  readPage,
  readOps,
  saveOp,
  forgetOp,
  readReplicaValue,
  readPagePhoto,
  cachePagePhoto,
  closePageCache,
} from './page-cache.mjs';
import { mountPageDiscussion } from './page-discussion.mjs';

const $ = (id) => document.getElementById(id);
const pageURL = new URL(location.href);
const shellRoute = pageURL.pathname === '/todos/page-shell';
const targetId = shellRoute
  ? pageURL.searchParams.get('block')
  : decodeURIComponent(pageURL.pathname.split('/').filter(Boolean).pop());
// A separately opened shell, including a copied link, needs no access to a board document.
const modal = shellRoute ? window.frameElement?.todosModal : undefined;
if (modal) document.body.classList.add('embedded-page');
const photoLoads = new WeakMap();
let prepareReveal;
let pinnedComment =
  pageURL.searchParams.get('comment') ||
  pageURL.hash.match(/^#comment-(.+)$/)?.[1];
let addressId = targetId;
function publicPath(id = addressId || targetId) {
  const u = new URL(urlFor(id), location.origin);
  if (pinnedComment) u.searchParams.set('comment', pinnedComment);
  return u.pathname + u.search;
}
const uid = () => crypto.randomUUID();
const urlFor = (id) => '/todos/b/' + encodeURIComponent(id);
import { preparePhoto } from './photos.mjs';
const apiFor = (id) => '/todos/api/pages/' + encodeURIComponent(id);
const slot = $('page-blocks');
const rows = new Map();
let bodyEditor,
  draftId = uid(),
  bodyOrder = [];
const toggles = toggleState(sessionStorage);
let snapshot,
  pageId,
  blocks = new Map(),
  children = new Map(),
  queue = [],
  actor,
  canEdit = false,
  owner = false;
let timer,
  inFlight,
  ws,
  reconnect,
  refreshJob,
  refreshAgain = false,
  retry,
  stopped = false;
let discussion,
  photoSource,
  photoURL,
  titleField,
  selectionId;
let epoch = 0,
  requestController = new AbortController();
const pendingDeviceWrites = new Set();
const newPageFocusKey = 'todos-focus-new-page';
let openingPage;
let cacheWrites = 0,
  cacheFailed = false;
const draftKey = 'todos-page-draft:' + uid();
let cachedReady = false,
  entered = false,
  readOnlyError = false;
const make = (tag, cls) => {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  return el;
};
const button = (caption, fn, label) => {
  const b = make('button');
  b.type = 'button';
  b.textContent = caption;
  if (label) {
    b.title = label;
    b.setAttribute('aria-label', label);
  }
  b.onclick = fn;
  return b;
};
const blockMenu = blockCommands(make, button);
const { types, commands } = blockMenu;
let inlineMenu, mentionCaretId;
function closeMenu() {
  inlineMenu = undefined;
  blockMenu.close();
}
const isToggle = (type) => type?.startsWith('toggle');
const hasMarker = (type) => isToggle(type) || ['bullet', 'number', 'todo'].includes(type);
const siblings = (parent) => children.get(parent) || [];
const nextSibling = (block) => {
  const list = siblings(block.parent);
  return list[list.findIndex((b) => b.id === block.id) + 1]?.id;
};
const ancestor = (id, parent) => {
  const seen = new Set();
  while (parent && !seen.has(parent)) {
    if (id === parent) return true;
    seen.add(parent);
    parent = blocks.get(parent)?.parent;
  }
  return false;
};
const fieldFor = (id) => (id === pageId ? titleField : bodyEditor?.field(id));
const writable = () =>
  canEdit && !stopped && !readOnlyError;
function notice(text) {
  $('page-status').textContent = text || '';
}
function retryLater() {
  clearTimeout(retry);
  if (!stopped)
    retry = setTimeout(() => {
      refresh().then(pump);
    }, 4000);
}
async function request(url, opts = {}) {
  if (stopped)
    throw new Error('Page closed');
  const sentEpoch = epoch;
  const res = await fetch(url, {
    signal: requestController.signal,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    ...opts,
    headers: {
      Accept: 'application/json',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...opts.headers,
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const data = await res
    .json()
    .catch(() => ({ error: 'Could not load this page.' }));
  if (sentEpoch !== epoch || stopped)
    throw new Error('Page closed');
  if (!res.ok)
    throw Object.assign(new Error(data.error || 'Request failed'), {
      status: res.status,
      data,
    });
  return data;
}
function stopPage(message) {
  $('page-timeline')?.close();
  $('page-events')?.replaceChildren();
  stopped = true;
  epoch++;
  requestController.abort();
  closePageCache();
  canEdit = false;
  clearTimeout(reconnect);
  clearTimeout(timer);
  clearTimeout(retry);
  ws?.close();
  closeMenu();
  discussion?.destroy();
  discussion = undefined;
  queue = [];
  snapshot = undefined;
  blocks.clear();
  children.clear();
  bodyEditor?.destroy();
  bodyEditor = undefined;
  rows.clear();
  titleField?.destroy();
  titleField = undefined;
  $('discussion-tools').replaceChildren();
  slot.replaceChildren();
  $('page-title').replaceChildren();
  $('page-photo').replaceChildren();
  $('page-crumbs').replaceChildren();
  $('page-content').hidden = true;
  $('page-header').hidden = true;
  $('page-loading').hidden = true;
  if (photoURL) {
    URL.revokeObjectURL(photoURL);
    photoURL = undefined;
  }
  document.title = 'Todos';
  notice(message);
  prepareReveal?.();
}
// Immediate Undo restores an optimistic structural delete or cover move while offline.
function visibleOps() {
  const result = [], undone = [];
  for (const op of queue) {
    const previous = result.at(-1);
    if (op.kind === 'undo' && !op.historyPreview && ['demoteCover','deleteBlocks'].includes(previous?.kind) && (!op.moveId || op.moveId === previous.id)) {
      undone.push(result.pop());
    } else if (op.kind === 'redo' && undone.at(-1)?.kind === 'deleteBlocks') {
      result.push(undone.pop());
    } else {
      undone.length = 0;
      result.push(op);
    }
  }
  return result;
}
function baseBlocks() {
  const list = [snapshot.page, ...snapshot.blocks].map((b, i) => ({
    ...b,
    order: Number.isFinite(b.order) ? b.order : i,
  }));
  const m = new Map(list.map((b) => [b.id, b]));
  function insert(b, parent, before) {
    const peers = [...m.values()]
      .filter((x) => x.parent === parent && x.id !== b.id)
      .sort((a, c) => a.order - c.order);
    const at = peers.findIndex((x) => x.id === before);
    peers.splice(at < 0 ? peers.length : at, 0, b);
    peers.forEach((x, i) => (x.order = i));
    b.parent = parent;
    m.set(b.id, b);
  }
  for (const op of visibleOps().flatMap(op => ['editBlocks','pasteBlocks'].includes(op.kind) ? op.steps : [op])) {
    if (op.historyPreview) { applyHistoryPatch(m, op.historyPreview); continue; }
    let b = m.get(op.block);
    if (op.kind === 'deleteBlocks') {
      const removed = new Set(op.roots);
      // Traverse once, including folded descendants and queued creations.
      const descendants = new Map();
      for (const child of m.values()) {
        if (!descendants.has(child.parent)) descendants.set(child.parent, []);
        descendants.get(child.parent).push(child.id);
      }
      for (const id of removed) {
        m.delete(id);
        for (const child of descendants.get(id) || []) removed.add(child);
      }
    } else if (op.kind === 'demoteCover' && !b) {
      const before = op.beforeIndex == null ? op.before : [...m.values()]
        .filter(child => child.parent === op.parent).sort((a,b) => a.order-b.order)[op.beforeIndex]?.id;
      insert({id:op.block, type:'photo', text:'', checked:false, version:0, hasPhoto:true,
        coverSource:pageId, crop:m.get(pageId)?.crop}, op.parent, before);
    } else if (op.kind === 'create' && !b)
      insert(
        {
          id: op.block,
          type: op.type,
          text: op.text || '',
          checked: op.checked === true,
          version: 0,
        },
        op.parent,
        op.before,
      );
    else if (b) {
      if (op.kind === 'text') b.text = op.text;
      if (op.kind === 'join' || op.kind === 'replaceRange') {
        const right = m.get(op.right);
        if (right) {
          const ids = op.range?.map((r) => r.block) || [b.id, right.id];
          const start = op.range?.[0],
            end = op.range?.at(-1);
          b.text = start
            ? b.text.slice(0, start.from) + op.text + right.text.slice(end.to)
            : b.text + right.text;
          const removed = new Set(ids.slice(1));
          for (const id of removed) m.delete(id);
          for (const v of m.values())
            if (removed.has(v.parent) && !op.discardFolded?.includes(v.parent)) v.parent = b.id;
        }
      }
      if (op.kind === 'convert' && op.wrap && b.type === 'photo' && b.hasPhoto) {
        insert({id:op.wrap,type:op.type,text:'',checked:false,version:0}, b.parent, b.id);
        insert(b, op.wrap);
      } else if (op.kind === 'convert') b.type = op.type;
      if (op.kind === 'attachPhoto') b.hasPhoto = true;
      if (op.kind === 'crop' && !(op.onlyIfUnset && b.crop)) b.crop = op.crop;
      if (op.kind === 'check') b.checked = op.checked;
      if (op.kind === 'setToggleDefault') b.startCollapsed = op.collapsed;
      if (op.kind === 'move') {
        insert(b, op.parent, op.before);
        if (op.column) b.column = op.column;
      }
      if (op.kind === 'split' && !m.has(op.newBlock)) {
        const parent = op.asFirstChild ? b.id : b.parent;
        const next = [...m.values()]
          .filter((x) => x.parent === parent && (op.asFirstChild || x.order > b.order))
          .sort((x, y) => x.order - y.order)[0];
        const tail = (op.rightPrefix || '') + b.text.slice(op.at);
        b.text = b.text.slice(0, op.at) + (op.leftSuffix || '');
        insert(
          {
            id: op.newBlock,
            type: continuationType(b.type),
            text: tail,
            version: 0,
            checked: false,
          },
          parent,
          next?.id,
        );
      }
      if (op.kind === 'delete') {
        const ids = [b.id];
        for (const id of ids) {
          m.delete(id);
          for (const x of m.values()) if (x.parent === id) ids.push(x.id);
        }
      }
    }
  }
  return m;
}
function originalBlock(id, s = snapshot) {
  return s?.page.id === id ? s.page : s?.blocks.find((b) => b.id === id);
}
function store(op) {
  if (!owner || stopped) return;
  cacheWrites++;
  localStorage.setItem(draftKey, String(Date.now()));
  const write = saveOp(pageId, op)
    .catch(() => {
      cacheFailed = true;
      localStorage.setItem(draftKey, String(Date.now()));
      if (!stopped)
        notice('This device could not save the pending edit.');
    })
    .finally(() => {
      pendingDeviceWrites.delete(write);
      cacheWrites--;
      if (!cacheWrites && !cacheFailed) localStorage.removeItem(draftKey);
    });
  pendingDeviceWrites.add(write);
}
let typingOperation;
let batching = false;
const localHistory = [];
const localRedo = [];
const previewKinds = new Set(['text','create','split','join','replaceRange','convert','move','editBlocks','pasteBlocks','check','delete','deleteBlocks','setToggleDefault']);
const historyAtoms = new Set(['page','photo','divider']);
function canRedoOnMobile(op, before) {
  if (['text','check','setToggleDefault'].includes(op.kind)) return true;
  if (op.kind === 'move') return before.get(op.block)?.parent &&
    op.parent && (op.parent === pageId || before.has(op.parent)) &&
    !historyAtoms.has(before.get(op.block)?.type);
  if (op.kind === 'convert') return !historyAtoms.has(before.get(op.block)?.type) &&
    !historyAtoms.has(op.type);
  return op.kind === 'editBlocks' && op.steps.length > 0 &&
    op.steps.every(step => step.kind !== 'editBlocks' && canRedoOnMobile(step,before));
}
function historyTextPreview(data) {
  const change = data.historyPreview.find(change => change.fields?.includes('text'));
  const row = change && baseBlocks().get(change.id);
  if (!row) return data;
  return {...data, block:change.id, predicted:rebaseDraft(change.after.text, change.before.text, row.text)};
}
function enqueue(data, { defer = false } = {}) {
  if (!writable()) return;
  const before = !batching && previewKinds.has(data.kind) ? baseBlocks() : null;
  let redone;
  if (data.kind === 'undo' && !data.moveId) {
    const entry = localHistory.pop();
    if (entry) {
      data = {...data, targetId:entry.id, historyPreview:entry.patch};
      if (data.textHistory === true && entry.kind === 'text') data = historyTextPreview(data);
      if (entry.kind === 'deleteBlocks' || (data.textHistory === true && entry.mobileRedo)) localRedo.push(entry);
      else localRedo.length = 0;
    } else localRedo.length = 0;
  } else if (data.kind === 'redo') {
    if (localRedo.at(-1)?.mobileRedo && localRedo.at(-1)?.kind !== 'deleteBlocks' && data.textHistory !== true) return;
    redone = localRedo.pop();
    if (redone) {
      data = {...data, historyPreview:redone.patch.map(change =>
        ({...change, before:change.after, after:change.before}))};
      if (data.textHistory === true && redone.kind === 'text') data = historyTextPreview(data);
    }
    else localHistory.length = 0;
  } else if (before) {
    localRedo.length = 0;
  } else if (!batching) {
    // Cover moves, crops and restored queues have their own history semantics.
    // Never let a stale local entry skip over an operation we cannot preview.
    localHistory.length = 0;
    localRedo.length = 0;
  }
  let op = queue.at(-1);
  if (
    data.kind === 'text' &&
    !batching && defer && op?.kind === 'text' && op.id === typingOperation &&
    op.block === data.block &&
    !op.frozen
  )
    op.text = data.text;
  else {
    op = { ...data, id: uid(), created: Math.max(Date.now(), (op?.created || 0) + 1) };
    if (data.kind === 'text') {
      op.base = originalBlock(data.block)?.version ?? 0;
      op.original = originalBlock(data.block)?.text || '';
    }
    queue.push(op);
  }
  typingOperation = defer && data.kind === 'text' ? op.id : undefined;
  if (before) {
    const previous = localHistory.at(-1);
    const initial = previous?.id === op.id ? previous.before : before;
    const patch = historyPatch(initial, baseBlocks());
    if (previous?.id === op.id) localHistory.pop();
    if (patch.length) localHistory.push({id:op.id, kind:op.kind, before:initial, patch, mobileRedo:canRedoOnMobile(op,initial)});
    if (localHistory.length > 100) localHistory.shift();
  }
  if (redone) localHistory.push({...redone, id:op.id});
  if (!batching) store(op);
  const undoingCover = op.kind === 'undo' && queue.at(-2)?.kind === 'demoteCover';
  render();
  if (batching) return op;
  if (undoingCover) select(pageId);
  clearTimeout(timer);
  if (defer) timer = setTimeout(pump, 230);
  else void pump();
  return op;
}
function wire(op) {
  const { created, frozen, original, predicted, rangeRefreshed, discardFolded, historyPreview, ...data } = op;
  if (data.range)
    data.range = data.range.map(({ original, ...range }) => range);
  return data;
}
function batchPaste(run) {
  const start = queue.length;
  batching = true;
  let result;
  try { result = run(); }
  catch (error) { queue.splice(start); render(); throw error; }
  finally { batching = false; }
  const steps = queue.splice(start).map(wire);
  if (steps.length) enqueue({kind:'pasteBlocks', block:pageId, steps});
  return result;
}
async function pump() {
  if (inFlight) return inFlight;
  if (!queue.length || !writable()) return;
  clearTimeout(timer);
  inFlight = (async () => {
    while (queue.length && writable()) {
      const op = queue[0];
      if (!op.frozen) {
        op.frozen = true;
        store(op);
      }
      try {
        const data = op.kind === 'attachPhoto' ? await uploadLocalPhoto(op.block) : await request(apiFor(pageId) + '/ops', {
          method: 'POST',
          body: wire(op),
        });
        if (stopped) return;
        if (data.gone) {
          queue.shift();
          if (owner) void forgetOp(pageId, op.id);
          if (owner && op.kind === 'archive') {
            if (modal) void modal.close();
            else location.assign('/todos/');
            return;
          }
          stopPage('This page is no longer available.');
          return;
        }
        const accepted = originalBlock(op.block, data);
        queue.shift();
        if (owner) void forgetOp(pageId, op.id).catch(() => {});
        if ((op.kind === 'text' || op.predicted !== undefined) && accepted) {
          const projected = op.predicted ?? op.text;
          const next = queue.find(
            (q) =>
              q.block === op.block &&
              (['split', 'text', 'join', 'replaceRange'].includes(q.kind) ||
                q.textHistory === true && ['undo','redo'].includes(q.kind)),
          );
          if (next?.kind === 'split' && !next.frozen) {
            const split = next;
            split.at = mapOffset(
              split.original ?? projected,
              accepted.text,
              split.at,
            );
            split.base = accepted.version;
            split.original = accepted.text;
            store(split);
          }
          if (next?.kind === 'text' && !next.frozen) {
            next.text = rebaseDraft(projected, next.text, accepted.text);
            next.original = accepted.text;
            next.base = accepted.version;
            store(next);
          }
        }
        for (const q of queue) {
          if (!q.range) continue;
          for (const r of q.range) {
            if (r.block !== op.block && r.block !== op.newBlock && !op.steps?.some(step => step.block === r.block)) continue;
            const block = originalBlock(r.block, data);
            if (!block) continue;
            r.from = mapOffset(r.original, block.text, r.from, 1);
            r.to = mapOffset(r.original, block.text, r.to, -1);
            r.version = block.version;
            r.original = block.text;
            store(q);
          }
        }
        // A create or split has no server text version until it is acknowledged.
        if (op.kind === 'create' || op.kind === 'split') {
          const child = op.kind === 'split' ? op.newBlock : op.block,
            b = originalBlock(child, data);
          const draft = queue.find(
            (q) => ['text', 'split'].includes(q.kind) && q.block === child && !q.frozen,
          );
          if (draft && b) {
            if (draft.kind === 'split') draft.at = mapOffset(draft.original, b.text, draft.at);
            draft.base = b.version;
            draft.original = b.text;
            store(draft);
          }
        }
        await accept(data);
        if (op.kind === 'move' && op.parent === null) modal?.boardMoved();
        notice('');
        const opened = openingPage === op.id && (op.wrap ? originalBlock(op.wrap, data) : accepted);
        if (opened?.type === 'page') {
          openingPage = undefined;
          // While typing /page the current address was the paragraph UUID.
          // Keep a real parent-page history entry before opening that same UUID as a document.
          sessionStorage.setItem(newPageFocusKey, opened.id);
          if (modal) {
            modal.select(pageId, { clearComment: true });
            void modal.navigate(urlFor(opened.id), {page:true});
          } else {
            history.replaceState(
              { ...history.state, pageId, block: pageId },
              '',
              urlFor(pageId),
            );
            location.assign(urlFor(opened.id));
          }
        }
      } catch (error) {
        if (stopped) return;
        if (openingPage === op.id && error.status >= 400 && error.status < 500 && error.status !== 401)
          openingPage = undefined;
        if (error.status >= 400 && error.status < 500) {
          localHistory.length = 0;
          localRedo.length = 0;
        }
        if (error.status === 409 && op.kind === 'replaceRange' && !op.rangeRefreshed) {
          // An earlier queued split or indent can change revisions before the drag selection is sent.
          // Retry only when the exact passage, including every intervening block, is still present.
          const current = await request(apiFor(pageId)).catch(() => null);
          const visible = unfoldedRows(current?.blocks || [], op.folded);
          const index = visible.findIndex(b => b.id === op.block);
          const passage = index < 0 ? [] : visible.slice(index, index + op.range.length);
          if (passage.length === op.range.length && passage.every((b,i) =>
              b.id === op.range[i].block && b.text === op.range[i].original) &&
              passage.some((b,i) => b.version !== op.range[i].version)) {
            for (const [i,b] of passage.entries()) op.range[i].version = b.version;
            op.rangeRefreshed = true;
            store(op);
            continue;
          }
          if (current) await accept(current);
        }
        if (
          error.status === 401 ||
          error.status === 403 ||
          error.status === 404
        ) {
          // A specific rejected action doesn't imply the underlying page is inaccessible.
          if (error.status === 403) {
            try {
              const current = await request(apiFor(pageId));
              queue.shift();
              if (owner) void forgetOp(pageId, op.id).catch(() => {});
              await accept(current);
              notice(error.message);
              continue;
            } catch {}
          }
          stopPage('This page is unavailable in this browser.');
          break;
        }
        if (error.status >= 400 && error.status < 500) {
          if (op.kind !== 'text' && op.kind !== 'split') {
            queue.shift();
            if (owner) void forgetOp(pageId, op.id);
            render();
            notice(error.message);
            continue;
          }
          readOnlyError = true;
          render();
          notice(
            error.message + ' Your unsaved changes are visible for copying.',
          );
          break;
        }
        if (!owner) notice('Reconnecting…');
        retryLater();
        break;
      }
    }
  })().finally(() => {
    inFlight = undefined;
  });
  return inFlight;
}
async function flush() {
  clearTimeout(timer);
  await pump();
  if (queue.length)
    throw new Error('Wait for your changes to sync and try again.');
}
// Called by the board before replacing the iframe, including browser Back.
async function prepareToLeave() {
  if (discussion?.hasUnsubmittedChanges()) {
    notice('Post or clear your comment before leaving this page.');
    return false;
  }
  if (stopped) return true;
  const active = document.activeElement;
  if (active?.isContentEditable) active.blur();
  // ProseMirror commits a pending DOM/composition change on blur.
  await new Promise((resolve) => setTimeout(resolve, 0));
  clearTimeout(timer);
  await Promise.all([...pendingDeviceWrites]);
  if (!queue.length) return true;
  let timeout;
  try {
    if (navigator.onLine)
      await Promise.race([
        pump(),
        new Promise((resolve) => {
          timeout = setTimeout(resolve, 3500);
        }),
      ]);
  } finally {
    clearTimeout(timeout);
  }
  if (!queue.length) return true;
  await Promise.all([...pendingDeviceWrites]);
  if (owner && !cacheFailed && !readOnlyError) return true;
  notice('Keep this page open until your changes finish syncing.');
  return false;
}
if (modal) window.frameElement.prepareToLeave = prepareToLeave;
document.addEventListener('pointerdown', (e) => {
  if (blockMenu.element && !blockMenu.element.contains(e.target)) closeMenu();
  if (!e.target.closest('.page-options'))
    document.querySelector('.page-options').open = false;
});
function select(id, { address = true } = {}) {
  if (selectionId !== id) {
    rows.get(selectionId)?.element.removeAttribute('data-current');
    rows.get(id)?.element.toggleAttribute('data-current', true);
  }
  selectionId = id;
  updateOutline(id);
  if (id === draftId) return;
  if (blocks.get(id)?.type === 'page' && id !== pageId) return;
  if (
    !address ||
    stopped ||
    (addressId === id && (modal || location.pathname === urlFor(id)))
  )
    return;
  addressId = id;
  if (modal) modal.select(id);
  else
    history.replaceState(
      { ...history.state, pageId, block: id, scrollY },
      '',
      publicPath(id),
    );
}
function canShowMentionBlock(id) {
  return entered && !stopped && !pinnedComment &&
    blocks.has(id) && (id === pageId || blocks.get(id).type !== 'page');
}
function showMentionBlock(id) {
  if (!canShowMentionBlock(id)) return false;
  let unfolded = false;
  const seen = new Set();
  for (let parent = blocks.get(id)?.parent; parent && parent !== pageId && !seen.has(parent); parent = blocks.get(parent)?.parent) {
    seen.add(parent);
    const ancestor = blocks.get(parent);
    if (!toggles.isCollapsed(ancestor)) continue;
    toggles.reveal(ancestor);
    unfolded = true;
  }
  closeMenu();
  if (unfolded) render();
  const destination = id === pageId ? $('page-title') : rows.get(id)?.element;
  if (!destination) return false;
  // A tap on the source may have selected its row in ProseMirror. Blur
  // before changing address so a delayed selectionchange cannot re-anchor it.
  if (document.activeElement?.isContentEditable) document.activeElement.blur();
  addressId = id;
  select(id, {address:false});
  destination.tabIndex = -1;
  destination.focus({preventScroll:true});
  destination.scrollIntoView({block:'center'});
  document.querySelector('[data-link-target]')?.removeAttribute('data-link-target');
  destination.setAttribute('data-link-target', '');
  clearTimeout(mentionHighlight);
  mentionHighlight = setTimeout(() => destination.removeAttribute('data-link-target'), 2400);
  return true;
}
let mentionHighlight;
if (modal) Object.assign(window.frameElement, {canShowMentionBlock, showMentionBlock, currentPage:() => pageId});
else window.addEventListener('popstate', () => {
  const id = blockAt();
  // Browser scroll restoration runs after popstate on the top-level editor.
  if (history.state?.todoMention) requestAnimationFrame(() => {
    if (blockAt() === id) showMentionBlock(id);
  });
});
function openMention(url) {
  const id = url.origin === location.origin && blockAt(url);
  if (!id || url.search || url.hash) return false;
  if (modal) {
    void modal.navigate(url.pathname, {mention:true});
    return true;
  }
  // An explicitly opened internal editor shell has no board history controller.
  // It can still jump within its own loaded page without leaving this document.
  const source = addressId;
  if (!canShowMentionBlock(id)) return false;
  if (source !== id) {
    history.replaceState({...history.state, todoMention:true}, '', urlFor(source));
    history.pushState({todoMention:true}, '', url.pathname);
  }
  return showMentionBlock(id);
}
function focusId(id, at = 0) {
  const row = rows.get(id);
  if (id === pageId) titleField?.focus(at);
  else if (!bodyEditor?.focus(id, at))
    (row?.element.querySelector('.page-link') || row?.handle)?.focus();
  select(id);
}
function add(parent, before, type = 'paragraph', text = '') {
  const id = uid();
  toggles.reveal(blocks.get(parent));
  const created = enqueue({
    kind: 'create',
    block: id,
    parent,
    before,
    type,
    text,
  });
  if (type === 'page' && created) openingPage = created.id;
  else focusId(id);
  return id;
}
function choosePhoto(id) {
  const picker = make('input');
  picker.type = 'file';
  picker.accept = 'image/*';
  picker.onchange = () => {
    if (picker.files[0]) void saveImage(id, picker.files[0]);
  };
  picker.click();
}
async function uploadLocalPhoto(id) {
  const image = await readPagePhoto(id);
  if (!image) throw new Error('The pending image is missing on this device.');
  const result = await fetch(apiFor(id) + '/photo?snapshot=1', {
    method: 'PUT', body: image, signal: requestController.signal,
  });
  if (!result.ok) throw Object.assign(new Error('Image upload failed.'), {status: result.status});
  return result.json();
}
function saveImage(id, file) {
  const write = prepareAndSaveImage(id, file);
  pendingDeviceWrites.add(write);
  return write.finally(() => pendingDeviceWrites.delete(write));
}
async function prepareAndSaveImage(id, file) {
  try {
    const image = await preparePhoto(file);
    if (!writable()) return;
    if (owner) {
      await cachePagePhoto(id, image);
      enqueue({kind: 'attachPhoto', block: id});
      return;
    }
    await flush();
    const result = await fetch(apiFor(id) + '/photo', {
      method: 'PUT', body: image, signal: requestController.signal,
    });
    if (!result.ok) throw new Error('Could not save the photo. Please try again.');
    await refresh();
  } catch (error) {
    notice(error.message);
  }
}
function insertImages(event) {
  if (!writable() || !event.target.closest('#page-content')) return;
  const transfer = event.clipboardData || event.dataTransfer;
  const files = Array.from(transfer?.files || []).filter(file => file.type.startsWith('image/'));
  if (!files.length) return;
  event.preventDefault();
  event.stopPropagation();
  const id = event.target.closest('[data-block-id]')?.dataset.blockId ||
    (event.type === 'paste' && selectionId);
  const anchor = blocks.get(id);
  const parent = anchor?.parent || pageId;
  const before = anchor?.parent ? nextSibling(anchor) : undefined;
  for (const file of files) {
    const block = add(parent, before, 'photo');
    void saveImage(block, file);
  }
}
document.addEventListener('paste', insertImages, true);
document.addEventListener('drop', insertImages, true);
document.addEventListener('dragover', event => {
  if (writable() && event.target.closest('#page-content') &&
      Array.from(event.dataTransfer.items).some(item => item.kind === 'file' && (!item.type || item.type.startsWith('image/'))))
    event.preventDefault();
}, true);
function conversionFor(b, type, {clear = false, group = false} = {}) {
  return blockConversion(b.type, type, {
    text:clear ? '' : b.text || '', hasChildren:siblings(b.id).length > 0,
    hasStoredMedia:!!(b.hasPhoto || b.hasStoredMedia || b.crop), group,
  });
}
function convert(id, type, clear) {
  const b = blocks.get(id);
  if (!b) return;
  closeMenu();
  const policy = conversionFor(b, type, {clear});
  if (!policy.allowed) { notice(policy.reason); return; }
  if (policy.reason === 'same') return;
  if (policy.reason === 'image-wrap') {
    const wrap = uid();
    const converted = enqueue({kind:'convert',block:id,type,wrap,fromParent:b.parent,expectedType:b.type});
    if (converted && type === 'page') openingPage = converted.id;
    else if (converted) focusId(wrap);
    return;
  }
  if (clear && b.text) enqueue({ kind: 'text', block: id, text: '' });
  const converted = enqueue({ kind: 'convert', block: id, type, expectedType:b.type });
  // Empty Photos render their existing Choose photo control. The format change
  // does not open an automatic file picker or promise an upload.
  if (type === 'page' && converted) openingPage = converted.id;
  else focusId(id);
  return converted;
}
// Prefetch snapshots from the current workspace to resolve mentions offline.
let mentionIndex = new Map(), mentionLoad;
function warmMentions() {
  if (!owner || mentionLoad || stopped) return;
  const principal = actor?.id;
  mentionLoad = (async () => {
    const manifest = await readReplicaValue('pages');
    const ids = Object.keys(manifest || {});
    const index = new Map();
    for (let i = 0; i < ids.length; i += 12) {
      const pages = await Promise.all(ids.slice(i, i + 12).map(id => readPage(id).catch(() => null)));
      for (const cached of pages) {
        if (cached?.role !== 'owner' || cached.actor?.id !== principal || cached.page.id === pageId) continue;
        for (const item of [cached.page, ...cached.blocks]) {
          const candidate = indexMention(item, item.id === cached.page.id ? '' : cached.page.text || '');
          if (candidate && (!index.has(item.id) || candidate.revision >= index.get(item.id).revision))
            index.set(item.id, candidate);
        }
      }
    }
    if (stopped || !owner || actor?.id !== principal) return;
    mentionIndex = index;
    const active = inlineMenu;
    if (active?.kind === '@') {
      const current = fieldFor(active.id);
      if (current?.cursor === active.cursor && current.end === active.cursor)
        showInlineMenu(active.id, current);
    }
  })().catch(() => {});
}
function blockMentionOptions(id, query) {
  const candidates = new Map(owner ? mentionIndex : []);
  const title = blocks.get(pageId)?.text || '';
  for (const block of blocks.values()) {
    const candidate = indexMention(block, block.id === pageId ? '' : title);
    if (candidate) candidates.set(block.id, candidate);
    else candidates.delete(block.id);
  }
  return mentionResults([...candidates.values()], query, id).map(candidate => [
    [candidate.title, candidate.context && candidate.context !== candidate.title ? candidate.context : '']
      .filter(Boolean).join(' · '),
    candidate, null, 'mention',
  ]);
}
// A card editor's caret is frame-relative; the keyboard clips the outer viewport.
function fitMentionGeometry() {
  const popup = inlineMenu?.kind === '@' ? blockMenu.element : null;
  const id = popup ? inlineMenu.id : mentionCaretId;
  const reveal = mentionCaretId;
  mentionCaretId = undefined;
  if (!coarsePointer.matches || !id || !document.activeElement?.isContentEditable) return;
  const field = fieldFor(id);
  let caret = field?.caretRect();
  if (!caret) return;
  const frame = modal ? window.frameElement.getBoundingClientRect() : null;
  const vp = editingViewport;
  const height = vp?.height ?? outerWindow.innerHeight;
  const width = vp?.width ?? outerWindow.innerWidth;
  const y = (vp?.offsetTop ?? 0) - (frame?.top ?? 0);
  const x = (vp?.offsetLeft ?? 0) - (frame?.left ?? 0);
  const inset = 6;
  const top = Math.max(0, y) + inset;
  const left = Math.max(0, x) + inset;
  const right = Math.min(innerWidth, x + width) - inset;
  let bottom = Math.min(innerHeight, y + height) - inset;
  if (!structureBar.hidden && !structureBar.hasAttribute('data-floating'))
    bottom = Math.min(bottom, structureBar.getBoundingClientRect().top - inset);
  // Follow editing/keyboard changes, but never pull someone back if they scroll
  // the document manually. Re-read the caret after scrolling before placing the menu.
  const keyboardOpen = !vp || (Math.abs(vp.scale - 1) < .01 &&
    (outerWindow.innerHeight - (vp.offsetTop + height) > 90 || restingHeight - height > 90));
  if (id === reveal && keyboardOpen && bottom > top && (caret.bottom > bottom || caret.top < top)) {
    window.scrollBy(0, caret.bottom > bottom ? caret.bottom - bottom : caret.top - top);
    caret = field.caretRect();
  }
  if (!popup) return;
  if (bottom - top < 32 || right <= left) {
    popup.style.visibility = 'hidden';
    return;
  }
  popup.style.visibility = '';
  popup.style.boxSizing = 'border-box';
  popup.style.maxWidth = right - left + 'px';
  const belowTop = Math.min(bottom, Math.max(top, caret.bottom + 4));
  const aboveBottom = Math.min(bottom, Math.max(top, caret.top - 4));
  const below = bottom - belowTop;
  const above = aboveBottom - top;
  const placeBelow = below >= 132 || below >= above;
  const useFullHeight = Math.max(above, below) < 54;
  popup.style.maxHeight = Math.min(320, useFullHeight ? bottom - top : placeBelow ? below : above) + 'px';
  popup.style.left = Math.min(Math.max(left, caret.left), Math.max(left, right - popup.offsetWidth)) + 'px';
  popup.style.top = (useFullHeight ? bottom - popup.offsetHeight : placeBelow ? belowTop : aboveBottom - popup.offsetHeight) + 'px';
}
function revealMention(id) {
  mentionCaretId = id;
  scheduleOutlinePosition();
}
function showInlineMenu(id, f) {
  const block = blocks.get(id);
  const token = block && block.type !== 'code' && f?.cursor === f?.end
    && triggerAt(f.visible, f.cursor);
  if (!token || (id === pageId && token.kind !== '@')) return closeMenu();
  const { at, end, kind, query } = token;
  const context = f.visible.slice(0, at) + f.visible.slice(end);
  const entries = id === pageId ? titleDateOptions(f.visible, token)
    : kind === '@' ? [...dateOptions(query).slice(0, query ? 8 : 3), ...blockMentionOptions(id, query)]
    : blockOptions(blockMenu.matching(query.trim()), context.trim() !== '', siblings(id).length > 0);
  if (kind === '@' && id !== pageId && !entries.length) {
    closeMenu();
    inlineMenu = {id, cursor:end, kind, empty:true};
    return;
  }
  commands({ getBoundingClientRect: () => f.caretRect() }, entries, ([, value,, action]) => {
    const current = fieldFor(id);
    if (!current || current.cursor !== end || current.end !== end || current.visible !== f.visible) return;
    if (action === 'mention') {
      const label = '@' + value.title;
      const space = !current.visible.slice(end) || /^[\p{L}\p{N}_@-]/u.test(current.visible.slice(end));
      closeMenu();
      bodyEditor.replaceMention(id, at, end, label, urlFor(value.id), space);
      closeMenu();
      focusId(id, at + label.length + Number(space));
      return revealMention(id);
    }
    const replacement = kind === '@' ? dateMention(value, current.visible.slice(end)) : '';
    if (id === pageId) titleField.replaceToken(at, end, replacement);
    else bodyEditor.replaceToken(id, at, end, replacement);
    if (kind === '@') {
      closeMenu();
      focusId(id, at + replacement.length);
      return revealMention(id);
    }
    if (action === 'insert') {
      const inserted = add(block.parent, nextSibling(block), value);
      if (value === 'photo') choosePhoto(inserted);
    } else {
      convert(id, value, false);
      if (!['photo', 'divider', 'page'].includes(value)) focusId(id, at);
    }
  });
  if (blockMenu.element) {
    blockMenu.element.onpointerdown = e => e.preventDefault();
    blockMenu.element.querySelectorAll('button').forEach(b => b.tabIndex = -1);
    blockMenu.element.setAttribute('aria-label', kind === '@' ? (id === pageId ? 'Mention a date' : 'Mention a block or date') : 'Block commands');
    inlineMenu = { id, cursor: end, kind };
    if (kind === '@') revealMention(id);
  }
}
function input(id, text, f, pasted = false) {
  if (id === draftId) {
    draftId = uid();
    enqueue({
      kind: 'create',
      block: id,
      parent: pageId,
      type: 'paragraph',
      text,
    });
    select(id);
  } else enqueue({ kind: 'text', block: id, text }, { defer: !pasted });
  showInlineMenu(id, f);
}
const structureBar = $('outline-tools');
let outlineId;
function previousContainer(b) {
  if (!b) return;
  const peers = siblings(b.parent);
  const previous = b.id === draftId ? peers.at(-1) : peers[peers.findIndex(x => x.id === b.id) - 1];
  if (previous && !['divider', 'photo', 'page'].includes(previous.type)) return previous;
}
function outlineBlock(id) {
  return id === draftId ? {id, parent:pageId, type:'paragraph'} : blocks.get(id);
}
function updateOutline(id = outlineId) {
  outlineId = id;
  const b = outlineBlock(id);
  structureBar.hidden = !b || b.id === pageId || !writable() ||
    !slot.contains(document.activeElement) && !structureBar.contains(document.activeElement);
  $('outline-undo').disabled = !localHistory.length;
  $('outline-redo').disabled = !localRedo.length;
  $('outline-in').disabled = !previousContainer(b);
  $('outline-out').disabled = !b || b.parent === pageId;
  scheduleOutlinePosition();
}
const outerWindow = window.frameElement ? window.parent : window;
const editingViewport = outerWindow.visualViewport;
const coarsePointer = matchMedia('(pointer: coarse)');
let outlineFrame = 0, keepOutlineCaret = false;
let restingHeight = outerWindow.innerHeight;
let restingWidth = outerWindow.innerWidth;
let floatingToolsRow;
const outlineSize = new ResizeObserver(scheduleOutlinePosition);

function setFloatingToolsRow(row) {
  if (floatingToolsRow === row) return;
  if (floatingToolsRow) {
    outlineSize.unobserve(floatingToolsRow);
    delete floatingToolsRow.dataset.outlineTools;
    floatingToolsRow.style.removeProperty('--outline-tools-space');
  }
  floatingToolsRow = row;
  if (row) outlineSize.observe(row);
}

function positionOutline() {
  outlineFrame = 0;
  const keepCaret = keepOutlineCaret;
  keepOutlineCaret = false;
  // A same-width window resize between editing sessions establishes a new baseline.
  if (structureBar.hidden || restingWidth !== outerWindow.innerWidth) {
    restingHeight = outerWindow.innerHeight;
    restingWidth = outerWindow.innerWidth;
  }
  if (!coarsePointer.matches || structureBar.hidden) {
    setFloatingToolsRow(null);
    modal?.fitKeyboard?.(null);
    structureBar.removeAttribute('data-floating');
    structureBar.style.bottom = '';
    document.body.style.removeProperty('--editor-keyboard-inset');
    return;
  }
  const height = editingViewport?.height ?? outerWindow.innerHeight;
  const offset = editingViewport?.offsetTop ?? 0;
  const inset = Math.max(0, outerWindow.innerHeight - offset - height);
  const keyboardOpen = !editingViewport || (Math.abs(editingViewport.scale - 1) < .01 &&
    (inset > 90 || restingHeight - height > 90));
  const left = editingViewport?.offsetLeft ?? 0;
  const width = editingViewport?.width ?? outerWindow.innerWidth;
  const right = Math.max(0, outerWindow.innerWidth - left - width);
  modal?.fitKeyboard?.(keyboardOpen ? {height, inset, left, right, width} : null);
  structureBar.toggleAttribute('data-floating', !keyboardOpen);
  structureBar.style.bottom = keyboardOpen ? (modal ? 0 : inset) + 'px' : '';
  if (!modal) document.body.style.setProperty('--editor-keyboard-inset', (keyboardOpen ? inset : 0) + 'px');
  const row = rows.get(outlineId)?.element;
  const selection = window.getSelection();
  let range, caret;
  if (selection?.rangeCount && slot.contains(selection.focusNode)) {
    range = selection.getRangeAt(0).cloneRange();
    range.collapse(selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset);
    caret = range.getBoundingClientRect();
  }
  setFloatingToolsRow(keyboardOpen ? null : row);
  if (!caret?.height) caret = row?.getBoundingClientRect();
  if (!caret) return;
  if (floatingToolsRow) {
    const bar = structureBar.getBoundingClientRect();
    // Give the controls their own space so a tap anywhere in another row reaches it.
    // For a paragraph taller than the viewport, keep them beside its editing line.
    const beside = row.offsetHeight + bar.height + 8 > innerHeight;
    const placement = beside ? 'beside' : 'below';
    if (row.dataset.outlineTools !== placement) row.dataset.outlineTools = placement;
    const space = (beside ? bar.width : bar.height) + 8 + 'px';
    if (row.style.getPropertyValue('--outline-tools-space') !== space)
      row.style.setProperty('--outline-tools-space', space);
    // Reserving a side column can rewrap hundreds of lines above a visible caret.
    // Keep that line in view, without pulling readers back when they scroll away.
    if (range && selection.isCollapsed && caret.bottom > 0 && caret.top < innerHeight) {
      const moved = range.getBoundingClientRect();
      if (moved.height && (moved.top >= innerHeight || moved.bottom <= 0))
        window.scrollBy(0, moved.top - caret.top);
    }
    if (range) caret = range.getBoundingClientRect();
    const box = row.getBoundingClientRect();
    let x = Math.max(4, Math.min(innerWidth - bar.width - 4, caret.left));
    let y = box.bottom + 4;
    if (beside) {
      x = box.right - bar.width;
      const top = Math.max(4, box.top), bottom = Math.min(innerHeight - 4, box.bottom);
      y = bottom - top >= bar.height
        ? Math.max(top, Math.min(bottom - bar.height, caret.top))
        : Math.max(box.top, Math.min(box.bottom - bar.height, caret.top));
    }
    structureBar.style.setProperty('--tools-x', scrollX + x + 'px');
    structureBar.style.setProperty('--tools-y', scrollY + y + 'px');
    return;
  }
  if (keepCaret && selection?.rangeCount && selection.isCollapsed && caret.height) {
    const overlap = caret.bottom - structureBar.getBoundingClientRect().top + 8;
    if (overlap > 0) window.scrollBy(0, overlap);
  }
}
function scheduleOutlinePosition() {
  if (!outlineFrame) outlineFrame = requestAnimationFrame(() => {
    positionOutline();
    fitMentionGeometry();
  });
}
function scheduleOutlineReveal() {
  keepOutlineCaret = true;
  scheduleOutlinePosition();
}
function scheduleViewportReveal() {
  if (inlineMenu?.kind === '@' && blockMenu.element) mentionCaretId = inlineMenu.id;
  scheduleOutlineReveal();
}
function watchOutlineViewport() {
  outlineSize.observe(structureBar);
  editingViewport?.addEventListener('resize', scheduleViewportReveal);
  editingViewport?.addEventListener('scroll', scheduleOutlinePosition);
  coarsePointer.addEventListener('change', scheduleOutlinePosition);
  document.addEventListener('selectionchange', scheduleOutlineReveal);
  outerWindow.addEventListener('resize', scheduleViewportReveal);
  window.addEventListener('resize', scheduleViewportReveal);
  window.addEventListener('scroll', scheduleOutlinePosition);
  scheduleOutlinePosition();
}
function releaseOutlineViewport() {
  setFloatingToolsRow(null);
  outlineSize.disconnect();
  editingViewport?.removeEventListener('resize', scheduleViewportReveal);
  editingViewport?.removeEventListener('scroll', scheduleOutlinePosition);
  coarsePointer.removeEventListener('change', scheduleOutlinePosition);
  document.removeEventListener('selectionchange', scheduleOutlineReveal);
  outerWindow.removeEventListener('resize', scheduleViewportReveal);
  window.removeEventListener('resize', scheduleViewportReveal);
  window.removeEventListener('scroll', scheduleOutlinePosition);
  cancelAnimationFrame(outlineFrame);
  outlineFrame = 0;
  modal?.fitKeyboard?.(null);
}
watchOutlineViewport();
if (modal) window.frameElement.releaseOutlineViewport = releaseOutlineViewport;
window.addEventListener('pagehide', releaseOutlineViewport);
window.addEventListener('pageshow', watchOutlineViewport);
structureBar.addEventListener('pointerdown', e => e.preventDefault());
function runEditorHistory(kind) {
  if (!coarsePointer.matches) return enqueue({kind});
  // Match the mobile toolbar's disabled Redo state when an operation has no
  // safe forward inverse, including when the request comes from beforeinput.
  if (kind === 'redo' && !localRedo.length) return;
  return enqueue({kind, textHistory:true});
}
$('outline-undo').onclick = () => runEditorHistory('undo');
$('outline-redo').onclick = () => runEditorHistory('redo');
$('outline-in').onclick = () => changeDepth(outlineId, false);
$('outline-out').onclick = () => changeDepth(outlineId, true);
document.addEventListener('focusin', e => {
  updateOutline(e.target.closest('[data-block-id]')?.dataset.blockId || outlineId);
});
document.addEventListener('focusout', () => queueMicrotask(() => updateOutline()));
function changeDepth(id, lift, roots = [id]) {
  const b = outlineBlock(id);
  if (!writable() || !b?.parent) return false;
  const at = bodyEditor.field(id)?.cursor || 0;
  const moveRoots = (parent, before) => roots.map(block =>
    ({kind:'move', block, fromParent:b.parent, parent, before}));
  let steps;
  if (lift) {
    const parent = blocks.get(b.parent);
    if (!parent || parent.id === pageId) return false;
    const before = nextSibling(parent);
    const peers = siblings(b.parent);
    const last = outlineBlock(roots.at(-1));
    const following = peers.slice(peers.findIndex(x => x.id === last.id) + 1);
    const leaf = ['divider', 'photo', 'page'].includes(last.type);
    steps = [
      ...moveRoots(parent.parent, before),
      ...roots.filter(block => ['paragraph','bullet','number'].includes(blocks.get(block)?.type) && !blocks.get(block).text && parent.type === 'number')
        .map(block => ({kind:'convert', block, type:'number'})),
      ...following.map(x => ({kind:'move', block:x.id, fromParent:b.parent,
        parent:leaf ? parent.parent : last.id, before:leaf ? before : undefined})),
    ];
    if (!leaf) toggles.reveal(last);
  } else {
    const dest = previousContainer(b);
    if (!dest) return false;
    toggles.reveal(dest);
    if (id === draftId) {
      draftId = uid();
      steps = [{kind:'create', block:id, parent:dest.id, type:'paragraph', text:''}];
    } else steps = moveRoots(dest.id);
  }
  enqueue(steps.length === 1 ? steps[0] : {kind:'editBlocks', block:id, steps});
  focusId(id, at);
  updateOutline(id);
  return true;
}
function key(id, e, f) {
  if (e.isComposing || !writable()) return false;
  if (blockMenu.key(e)) return true;
  if (e.key === 'Escape' && inlineMenu?.empty && inlineMenu.id === id && inlineMenu.cursor === f.cursor) {
    e.preventDefault();
    closeMenu();
    return true;
  }
  if (e.key === 'Escape' && modal && !timeline.open) {
    e.preventDefault();
    const options = document.querySelector('.page-options');
    if (options.open) options.open = false;
    else void modal.close();
    return true;
  }
  if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    runEditorHistory(e.shiftKey ? 'redo' : 'undo');
    return true;
  }
  if (id === draftId && e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    const saved = draftId;
    draftId = uid();
    enqueue({
      kind: 'create',
      block: saved,
      parent: pageId,
      type: 'paragraph',
      text: '',
    });
    add(pageId);
    return true;
  }
  if (id === draftId && e.key === 'Tab' && !e.shiftKey) {
    e.preventDefault();
    return changeDepth(id, false);
  }
  const b = blocks.get(id);
  if (!b) return false;
  if (id === pageId) {
    if (!b.text && e.key === 'Tab' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && visibleCover()) {
      e.preventDefault();
      demoteCover(pageId, siblings(pageId)[0]?.id);
      return true;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const child = siblings(id)[0];
      if (child) focusId(child.id);
      else add(id);
      return true;
    }
    return false;
  }
  if (e.key === ' ' && !e.altKey && !e.ctrlKey && !e.metaKey &&
      f.isPlainText && f.cursor === f.end && f.end === f.visible.length &&
      !['code','page','divider','photo'].includes(b.type)) {
    // Persisted Markdown escapes literal markers (for example * becomes \*).
    // Match the unmarked editor row, not its serialized storage representation.
    const marker = f.visible;
    const type = Object.hasOwn(blockMenu.shortcuts, marker) && blockMenu.shortcuts[marker];
    if (type && type !== b.type && conversionFor(b, type, {clear:true}).allowed) {
      e.preventDefault();
      bodyEditor.replaceInline(id, 0, f.cursor, []);
      convert(id, type, false);
      return true;
    }
  }
  if (e.key === 'Enter' && !e.shiftKey && b.type !== 'code') {
    e.preventDefault();
    if (!f.visible && ['number','bullet','todo'].includes(b.type) && !siblings(id).length) {
      if (b.parent !== pageId) changeDepth(id, true);
      else convert(id, 'paragraph', false);
      return true;
    }
    if (b.type === 'paragraph' && b.text === '---' && conversionFor(b,'divider',{clear:true}).allowed) {
      convert(id, 'divider', true);
      add(b.parent, nextSibling(b));
      return true;
    }
    const enterChildren = !toggles.isCollapsed(b) && (isToggle(b.type) || siblings(id).length > 0);
    if (f.cursor >= f.visible.length) {
      add(enterChildren ? id : b.parent, enterChildren ? siblings(id)[0]?.id : nextSibling(b), continuationType(b.type));
      return true;
    }
    if (f.cursor === 0) {
      add(b.parent, id);
      focusId(id, 0);
      return true;
    }
    focusId(splitAt(b, f.cursor, enterChildren));
    return true;
  }
  if (e.key === 'Tab') {
    e.preventDefault();
    changeDepth(id, e.shiftKey);
    return true;
  }
  if (e.key === 'Backspace' && !b.text && !siblings(id).length) {
    const peers = siblings(b.parent),
      index = peers.findIndex((x) => x.id === id);
    e.preventDefault();
    enqueue({ kind: 'delete', block: id });
    const target = peers[index - 1] || blocks.get(b.parent);
    if (target) focusId(target.id, fieldFor(target.id)?.visible.length || 0);
    return true;
  }
  return false;
}
function splitAt(block, offset, asFirstChild = false) {
  const rawAt = mapOffset(fieldFor(block.id).visible, block.text, offset);
  const id = uid();
  const wrappers = bodyEditor.wrappers(block.id, offset, block.text, rawAt);
  enqueue({
    kind: 'split',
    block: block.id,
    base: block.version,
    at: rawAt,
    newBlock: id,
    ...(asFirstChild && {asFirstChild: true}),
    original: block.text,
    predicted:
      block.text.slice(0, wrappers.at ?? rawAt) + (wrappers.leftSuffix || ''),
    ...wrappers,
  });
  return id;
}
function joinBlocks(left, right) {
  if (left === draftId || right === draftId) {
    if (left !== draftId) focusId(left, fieldFor(left)?.visible.length || 0);
    return true;
  }
  const a = blocks.get(left),
    b = blocks.get(right);
  if (!a || !b || [a.type, b.type].some((t) => ['page', 'divider', 'photo'].includes(t)))
    return false;
  const at = fieldFor(left)?.visible.length || 0;
  const start = { id: left, at },
    end = { id: right, at: 0 };
  const combined = bodyEditor.merged(start, end, '');
  if (combined !== a.text + b.text) replaceBodyRange({ start, end }, '');
  else {
    enqueue({ kind: 'join', block: left, right, folded: collapsedIds([left]), predicted: combined });
    focusId(left, at);
  }
  return true;
}
function collapsedIds(ids) {
  return ids.filter(id => isToggle(blocks.get(id)?.type) && toggles.isCollapsed(blocks.get(id)));
}
function selectedRoots(ids) {
  const selected = new Set(ids);
  return ids.filter(id => {
    for (let parent = blocks.get(id)?.parent; parent; parent = blocks.get(parent)?.parent) {
      if (selected.has(parent)) return false;
    }
    return true;
  });
}
function deleteBlocks(ids) {
  const roots = selectedRoots(ids);
  if (!roots.length) return;
  const next = bodyOrder.indexOf(ids[0]);
  enqueue({kind:'deleteBlocks', block:roots[0], roots});
  const focus = bodyOrder[Math.min(next, bodyOrder.length - 1)] || pageId;
  if (focus === draftId) select(pageId);
  focusId(focus);
}
function replaceBodyRange(s, text, enter = false) {
  const first = bodyOrder.indexOf(s.start.id),
    last = bodyOrder.indexOf(s.end.id);
  if (first < 0 || last < first) return;
  const ids = bodyOrder.slice(first, last + 1).filter((id) => id !== draftId);
  if (!ids.length) {
    if (text) input(draftId, text, { visible: text });
    return;
  }
  // Fully selected rows form a structural deletion. The server tombstones the
  // roots in one transaction, leaving all child IDs, marks, and metadata intact for Undo.
  const after = blocks.get(bodyOrder[last + 1]);
  const selected = new Set(ids);
  let touchesUnselectedChildren = false;
  for (let parent = after?.parent; parent; parent = blocks.get(parent)?.parent) {
    if (selected.has(parent)) { touchesUnselectedChildren = true; break; }
  }
  if (!enter && text === '' && s.multiple && s.start.at === 0 &&
      s.end.at === (fieldFor(s.end.id)?.visible.length ?? 0) && !touchesUnselectedChildren) {
    deleteBlocks(ids);
    return;
  }
  if (ids.some((id) => ['page', 'divider', 'photo'].includes(blocks.get(id)?.type))) {
    notice('Select text within the same section to replace it.');
    render();
    return;
  }
  const ranges = ids.map((id, i) => {
    const b = blocks.get(id),
      vis = fieldFor(id)?.visible ?? b.text;
    return {
      block: id,
      version: b.version,
      from: i === 0 ? mapOffset(vis, b.text, s.start.at, 1) : 0,
      to:
        id === s.end.id ? mapOffset(vis, b.text, s.end.at, -1) : b.text.length,
      original: b.text,
    };
  });
  const left = blocks.get(ids[0]),
    right = blocks.get(ids.at(-1)),
    start = ranges[0],
    end = ranges.at(-1);
  const logicalEnd = {
    id: right.id,
    at: right.id === s.end.id ? s.end.at : fieldFor(right.id).visible.length,
  };
  const predicted = bodyEditor.merged(s.start, logicalEnd, text);
  if (ids.length === 1) {
    enqueue({ kind: 'text', block: left.id, text: predicted });
  } else {
    // Keep original character IDs on unchanged text, including surviving markup.
    // Adjacent bold or link spans can serialize with different delimiters at the seam.
    let prefix = 0,
      suffix = 0;
    while (
      prefix < start.from &&
      prefix < predicted.length &&
      left.text[prefix] === predicted[prefix]
    )
      prefix++;
    while (
      suffix < right.text.length - end.to &&
      suffix < predicted.length - prefix &&
      right.text[right.text.length - 1 - suffix] ===
        predicted[predicted.length - 1 - suffix]
    )
      suffix++;
    start.from = prefix;
    end.to = right.text.length - suffix;
    const folded = collapsedIds(ids);
    enqueue({
      kind: 'replaceRange',
      folded,
      discardFolded: folded.filter(id => id !== left.id && (id !== right.id || end.to === right.text.length)),
      block: left.id,
      right: right.id,
      range: ranges,
      text: predicted.slice(prefix, predicted.length - suffix),
      predicted,
    });
  }
  const offset =
    s.start.at + (typeof text === 'string' ? text.length : text.size);
  focusId(left.id, offset);
  if (enter) {
    const f = fieldFor(left.id);
    if (f) key(left.id, { key: 'Enter', preventDefault() {} }, f);
  }
  return { id: left.id, at: offset };
}
function pasteLines(s, fragments) {
  if (fragments.length === 1) {
    replaceBodyRange(s, fragments[0]);
    return;
  }
  const first = fragments[0],
    last = fragments.at(-1);
  if (s.start.id === draftId) {
    const id = draftId;
    input(id, bodyEditor.markdown(first), {
      visible: first.textBetween(0, first.size),
    });
    let tail = id;
    for (const part of fragments.slice(1))
      tail = add(pageId, undefined, 'paragraph', bodyEditor.markdown(part));
    focusId(tail, last.size);
    return;
  }
  if (s.multiple) {
    const point = replaceBodyRange(s, '');
    if (!point) return;
    s = { start: point, end: point };
  }
  const b = blocks.get(s.start.id);
  if (!b) return;
  const tail = splitAt(b, s.end.at);
  bodyEditor.replaceInline(b.id, s.start.at, s.end.at, first);
  for (const part of fragments.slice(1, -1))
    add(b.parent, tail, 'paragraph', bodyEditor.markdown(part));
  bodyEditor.replaceInline(tail, 0, 0, last);
  focusId(tail, last.size);
}
function pasteMarkdown(s, text) {
  if (!/^(?: {0,3}(?:#{1,3} |[-*+] |\d+\. |>|```|---\s*$))/m.test(text)) return false;
  const root = uid(), imported = [];
  importNotes(text, root, (parent, type, text, checked) => {
    const id = uid();
    imported.push({id, parent, type, text, checked});
    return id;
  });
  if (!imported.length || imported.every(b => b.type === 'paragraph')) return false;
  return batchPaste(() => {
  if (s.multiple) {
    const point = replaceBodyRange(s, '');
    if (!point) return false;
    s = {start:point, end:point};
  }
  let id = s.start.id;
  if (id === draftId) {
    draftId = uid();
    enqueue({kind:'create', block:id, parent:pageId, type:'paragraph', text:''});
  }
  const b = blocks.get(id), f = fieldFor(id);
  if (!b || !f) return false;
  const tail = s.end.at < f.visible.length ? splitAt(b, s.end.at) : nextSibling(b);
  bodyEditor.replaceInline(id, s.start.at, Math.min(s.end.at, fieldFor(id).visible.length), []);
  const first = imported[0];
  const useFirst = s.start.at === 0 && !['photo','divider'].includes(first.type);
  const ids = new Map([[root, b.parent]]);
  if (useFirst) {
    ids.set(first.id, id);
    enqueue({kind:'text', block:id, text:first.text});
    enqueue({kind:'convert', block:id, type:first.type});
    if (first.type === 'todo') enqueue({kind:'check', block:id, checked:!!first.checked});
  }
  let last = id;
  for (const item of imported.slice(useFirst ? 1 : 0)) {
    ids.set(item.id, item.id);
    enqueue({kind:'create', block:item.id, parent:ids.get(item.parent),
      before:item.parent === root ? tail : undefined, type:item.type, text:item.text, checked:item.checked});
    last = item.id;
  }
  focusId(last, fieldFor(last)?.visible.length || 0);
  closeMenu();
  return true;
  });
}
function rowFor(id, fresh = false) {
  let row = rows.get(id);
  if (row && !fresh) return row;
  const element = make('div', 'block-row');
  element.dataset.blockId = id;
  const handle = button(
    '',
    () => {
      if (!suppressHandle) rowMenu(id, handle);
    },
    'Block options or drag to move',
  );
  handle.className = 'block-handle';
  handle.addEventListener('pointerdown', (e) => {
    row.menuSelection = bodyEditor.selectedIds();
    startDrag(e, id, handle);
  });
  element.addEventListener('keydown', e => {
    if (e.key === 'Tab' && blocks.get(id)?.type === 'photo' && writable() &&
        changeDepth(id, e.shiftKey)) e.preventDefault();
  });
  element.addEventListener('click', e => {
    if (e.target.matches('img.inline-photo')) focusId(id);
    else if (coarsePointer.matches && e.detail === 1 && getSelection()?.isCollapsed) {
      // A tap at the existing caret does not dispatch a selection change.
      // Read-only rows can also be selected to open their block options.
      select(id);
    }
  });
  const prefix = make('span', 'block-prefix'),
    host = make('div', 'block-text');
  handle.contentEditable = 'false';
  prefix.contentEditable = 'false';
  element.append(handle, prefix, host);
  element.addEventListener('focusin', () => select(id));
  row = { element, handle, prefix, host };
  rows.set(id, row);
  return row;
}
function rowMenu(id, anchor) {
  const b = blocks.get(id);
  if (!b) return;
  const selection = rows.get(id)?.menuSelection || bodyEditor.selectedIds();
  if (rows.has(id)) rows.get(id).menuSelection = null;
  const ids = selection.includes(id) ? selection.filter(x => blocks.has(x)) : [id];
  const options = [];
  if (writable() && ids.every(x => blocks.get(x).type !== 'page')) {
    const choices = types.filter(([,type]) => ids.every(x => {
      const source = blocks.get(x), result = conversionFor(source,type,{group:ids.length > 1});
      return result.allowed && result.reason !== 'same';
    }));
    options.push([
      ids.length > 1 ? 'Turn ' + ids.length + ' blocks into' : 'Turn into',
      () => commands(anchor, choices, ([,type]) => {
        if (ids.length === 1) return convert(id, type, false);
        enqueue({kind:'editBlocks', block:id, steps:ids.map(block => ({kind:'convert', block, type, expectedType:blocks.get(block).type}))});
        focusId(id);
      }, true),
      'turn-into',
    ]);
  }
  if (writable() && ids.length === 1 && isToggle(b.type)) {
    options.push([b.startCollapsed ? 'Start expanded' : 'Start collapsed', () => {
      toggles.set(id, undefined);
      enqueue({kind: 'setToggleDefault', block: id, collapsed: !b.startCollapsed});
    }]);
  }
  const roots = selectedRoots(ids);
  const first = blocks.get(roots[0]);
  if (writable() && roots.every(root => blocks.get(root).parent === first.parent)) {
    if (previousContainer(first)) options.push(['Indent', () => changeDepth(first.id, false, roots)]);
    if (first.parent !== pageId) options.push(['Outdent', () => changeDepth(first.id, true, roots)]);
  }
  options.push([ids.length > 1 ? 'Copy links' : 'Copy link', () => copy(ids), 'link']);
  if (writable()) options.push(['Delete', () => deleteBlocks(ids), 'trash']);
  commands(anchor, options, ([, fn]) => fn(), true);
}
function remove(id) {
  const b = blocks.get(id);
  if (!b) return;
  enqueue({ kind: 'delete', block: id });
}
// Decode first, then let the image affect layout in one synchronous change.
let lastPagePhotoPan = -Infinity;
for (const event of ['wheel', 'touchmove'])
  window.addEventListener(event, () => { lastPagePhotoPan = performance.now(); }, {passive:true});
function whileKeepingPagePhotoAnchor(img, update) {
  const row = img.closest('.block-row, #page-photo');
  const viewport = editingViewport;
  const frameTop = modal ? window.frameElement.getBoundingClientRect().top : 0;
  const viewY = (viewport?.offsetTop ?? 0) - frameTop;
  const visibleTop = Math.max(0, viewY);
  let visibleBottom = Math.min(innerHeight, viewY + (viewport?.height ?? outerWindow.innerHeight));
  if (!structureBar.hidden && !structureBar.hasAttribute('data-floating')) {
    const tools = structureBar.getBoundingClientRect();
    if (tools.height) visibleBottom = Math.min(visibleBottom, tools.top);
  }
  const before = row?.getBoundingClientRect().bottom;
  const selection = document.getSelection();
  const caret = selection?.isCollapsed && selection.rangeCount && document.activeElement?.isContentEditable &&
    slot.contains(selection.focusNode) ? selection.getRangeAt(0).getBoundingClientRect() : null;
  const editingBelow = caret?.height && caret.top >= visibleTop && caret.bottom <= visibleBottom + 1 && before <= caret.top;
  // Preserve the visible text reader's position (or a visible editing line).
  // Let a reader who is panning or looking at the picture itself keep control.
  const preserve = performance.now() - lastPagePhotoPan > 300 &&
    (((scrollY > 0 || visibleTop > 0) && before <= visibleTop) || editingBelow);
  update();
  if (preserve) {
    const delta = row.getBoundingClientRect().bottom - before;
    if (Math.abs(delta) > .5) window.scrollBy({top:delta, behavior:'instant'});
  }
}
function pagePhotoSizeKey(img) {
  return JSON.stringify([innerWidth, innerHeight, img.parentElement?.clientWidth, img.className, img.style.objectViewBox]);
}
function reservePagePhoto(img, id) {
  img.dataset.pendingPhotoSize = '';
  requestAnimationFrame(() => {
    if (!img.isConnected || !img.hasAttribute('data-pending-photo-size')) return;
    try {
      const [key, width, height] = JSON.parse(sessionStorage.getItem('todos-page-photo-size:' + id)) || [];
      if (key === pagePhotoSizeKey(img) && width > 0 && height > 0)
        whileKeepingPagePhotoAnchor(img, () => {
          img.style.setProperty('--reserved-photo-width', width + 'px');
          img.style.setProperty('--reserved-photo-height', height + 'px');
        });
    } catch {}
  });
}
function settlePagePhoto(img, id) {
  if (!img.isConnected || !img.hasAttribute('data-pending-photo-size')) return;
  whileKeepingPagePhotoAnchor(img, () => {
    delete img.dataset.pendingPhotoSize;
    img.style.removeProperty('--reserved-photo-width');
    img.style.removeProperty('--reserved-photo-height');
  });
  if (img.naturalWidth) {
    const {width, height} = img.getBoundingClientRect();
    try {
      sessionStorage.setItem('todos-page-photo-size:' + id, JSON.stringify([pagePhotoSizeKey(img), width, height]));
    } catch {}
  }
}
async function displayPagePhoto(img, id, src) {
  img.src = src;
  try { await img.decode(); }
  catch {}
  settlePagePhoto(img, id);
}
function bindPagePhoto(image, block) {
  bindImage(image, {id:block.coverSource || block.id, crop:block.crop, migrate:owner && writable(),
    allowClick:() => !suppressHandle,
    save:writable() ? (crop, before, onlyIfUnset) => enqueue({kind:'crop', block:block.id, crop, before, onlyIfUnset}) : null});
}
function renderRow(b, depth, number, fresh = false) {
  const row = rowFor(b.id, fresh);
  row.element.dataset.type = b.type;
  row.element.dataset.checked = !!b.checked;
  row.element.style.setProperty('--depth', depth);
  row.element.toggleAttribute('data-below-marker', !!b.belowMarker);
  row.element.toggleAttribute('data-current', b.id === selectionId);
  row.element.toggleAttribute(
    'data-trailing',
    b.id === draftId ||
      (b.id === bodyOrder.at(-1) && b.type === 'paragraph' && !b.text),
  );
  row.handle.hidden = b.id === draftId;
  row.element.hidden = false;
  const collapsed = toggles.isCollapsed(b);
  const variant =
    b.type +
    '|' +
    String(!!b.checked) +
    '|' +
    String(collapsed) +
    '|' +
    number +
    '|' +
    writable();
  if (row.variant !== variant) {
    row.prefix.replaceChildren();
    row.prefix.hidden = false;
    if (isToggle(b.type)) {
      const toggle = button(
        '',
        () => {
          toggles.set(b.id, !toggles.isCollapsed(blocks.get(b.id)));
          render();
        },
        collapsed ? 'Expand toggle' : 'Collapse toggle',
      );
      toggle.className = 'block-toggle';
      toggle.setAttribute('aria-expanded', String(!collapsed));
      row.prefix.append(toggle);
    } else if (b.type === 'todo') {
      const checkbox = make('input');
      checkbox.type = 'checkbox';
      checkbox.checked = !!b.checked;
      checkbox.disabled = !writable();
      checkbox.setAttribute('aria-label', 'Complete to-do');
      checkbox.onchange = () =>
        enqueue({ kind: 'check', block: b.id, checked: checkbox.checked });
      row.prefix.append(checkbox);
    } else if (b.type === 'number') row.prefix.textContent = number + '.';
    else row.prefix.hidden = b.type !== 'bullet';
    row.variant = variant;
  }
  if (['page', 'divider', 'photo'].includes(b.type)) {
    if (row.field) {
      row.field.destroy();
      row.field = undefined;
      row.host.replaceChildren();
    }
    if (b.type === 'page') {
      let link = row.host.querySelector('a');
      if (!link) {
        link = make('a', 'page-link');
        link.dataset.blockText = '';
        row.host.replaceChildren(link);
      }
      link.href = urlFor(b.id);
      if (link.textContent !== (b.text || 'Untitled'))
        renderTitleDates(link, b.text || 'Untitled');
    } else if (b.type === 'photo') {
      if (b.hasPhoto) {
        if (!row.host.querySelector('img')) {
          const img = make('img', 'inline-photo');
          img.alt = 'Photo';
          const photoId = b.coverSource || b.id;
          reservePagePhoto(img, photoId);
          row.host.replaceChildren(img);
          photoLoads.set(img, owner ? ownerPhoto(img, b.id, b.coverSource) :
            displayPagePhoto(img, photoId, apiFor(photoId) + '/photo'));
        }
        bindPagePhoto(row.host.querySelector('img'), b);
      } else if (writable()) {
        row.host.replaceChildren(button('Choose photo', () => choosePhoto(b.id)));
      } else row.host.textContent = 'Photo';
    } else row.host.replaceChildren();
  } else {
    row.host.dataset.blockText = '';
    row.host.setAttribute('aria-label', 'Block text');
  }
  return row;
}
function render() {
  if (!snapshot || stopped) return;
  blocks = baseBlocks();
  children = new Map();
  for (const b of blocks.values()) {
    if (b.id === pageId) continue;
    if (!children.has(b.parent)) children.set(b.parent, []);
    children.get(b.parent).push(b);
  }
  for (const peers of children.values())
    peers.sort((a, b) => a.order - b.order);
  const page = blocks.get(pageId);
  if (!page) return;
  $('page-loading').hidden = true;
  $('page-header').hidden = false;
  $('page-content').hidden = false;

  const title = $('page-title');
  title.dataset.blockId = pageId;
  title.dataset.empty = String(!page.text);
  if (!titleField) {
    titleField = textField(title, page, {
      title: true,
      editable: writable(),
      input: (txt, f) => input(pageId, txt, f),
      key: (e, f) => key(pageId, e, f),
      select: (f) => {
        if (inlineMenu && (inlineMenu.id !== pageId || f.cursor !== inlineMenu.cursor || f.end !== inlineMenu.cursor)) closeMenu();
      },
    });
    title.addEventListener('focusin', () => select(pageId));
    title.addEventListener('focusout', () => { if (inlineMenu?.id === pageId) closeMenu(); });
  } else titleField.set(page.text || '', 'page', writable());
  document.title = (page.text || 'Untitled') + ' · Todos';
  const crumbs = $('page-crumbs');
  const trail = JSON.stringify([owner, snapshot.breadcrumbs || [], page.text]);
  if (crumbs.dataset.trail !== trail) {
    crumbs.dataset.trail = trail;
    crumbs.replaceChildren();
    const append = (id, name, path) => {
      const a = make('a');
      a.href = path || urlFor(id);
      a.textContent = name || 'Untitled';
      if (crumbs.childNodes.length) crumbs.append(' / ');
      crumbs.append(a);
    };
    if (owner && !modal) append(null, 'Todos', '/todos/');
    for (const b of snapshot.breadcrumbs || [])
      if (b.id !== pageId) append(b.id, b.text || b.title);
    if (!modal) {
      if (crumbs.childNodes.length) crumbs.append(' / ');
      const current = make('span');
      current.textContent = page.text || 'Untitled';
      crumbs.append(current);
    }
  }
  const known = new Set(),
    items = [];
  function walk(parent, depth, belowMarker = false) {
    let number = 0;
    for (const b of siblings(parent)) {
      if (known.has(b.id)) continue;
      known.add(b.id);
      number = b.type === 'number' ? number + 1 : 0;
      items.push({ ...b, depth, number, belowMarker, open: !toggles.isCollapsed(b) });
      if (b.type !== 'page' && (!isToggle(b.type) || !toggles.isCollapsed(b)))
        walk(b.id, depth + 1, belowMarker || hasMarker(b.type));
    }
  }
  walk(pageId, 0);
  if (writable()) {
    const last = items.at(-1);
    if (
      !last ||
      last.parent !== pageId ||
      last.type !== 'paragraph' ||
      last.text !== ''
    )
      items.push({
        id: draftId,
        parent: pageId,
        type: 'paragraph',
        text: '',
        depth: 0,
        number: 0,
        open: true,
      });
  }
  bodyOrder = items.map((b) => b.id);
  if (!bodyEditor)
    bodyEditor = createPageBody(slot, {
      input,
      key,
      openMention,
      async loadMentionTitles(ids) {
        const currentEpoch = epoch;
        const data = await request(apiFor('mention-titles') + '?ids=' + ids.join(','));
        if (currentEpoch !== epoch || stopped) return new Map();
        return new Map((data.titles || []).filter(item => ids.includes(item.id) &&
          typeof item.title === 'string' && item.title).map(item => [item.id, mentionLabel(item.title)]));
      },
      join: joinBlocks,
      clearMarker(id) {
        const type = blocks.get(id)?.type;
        if (!hasMarker(type)) return false;
        convert(id, 'paragraph', false);
        return true;
      },
      deleteBlocks,
      replace: replaceBodyRange,
      paste: pasteLines,
      pasteMarkdown,
      restore: render,
      select(id, f) {
        if (inlineMenu && (inlineMenu.id !== id || f?.cursor !== inlineMenu.cursor || f?.end !== inlineMenu.cursor)) closeMenu();
        select(id);
        updateOutline(id);
      },
      row(b, fresh) {
        return renderRow(b, b.depth, b.number, fresh);
      },
      remove(id, element) {
        if (rows.get(id)?.element === element) rows.delete(id);
      },
    });
  bodyEditor.sync(items, writable());
  updateOutline();
  $('page-undo').hidden = !writable();
  const rootColumn = $('column');
  rootColumn.hidden = !(modal && owner && page.type === 'page');
  if (!rootColumn.hidden) {
    rootColumn.value = page.parent ? '' : page.column;
    rootColumn.setAttribute('aria-label', page.parent ? 'Move to board' : 'Column');
  }
  $('page-delete').hidden = !writable() || (!owner && !page.parent);
  const photo = visibleCover();
  if (photo !== photoSource) {
    photoSource = photo;
    $('page-photo').replaceChildren();
    if (photoURL) {
      URL.revokeObjectURL(photoURL);
      photoURL = undefined;
    }
    if (photo) {
      const img = make('img');
      img.alt = 'Task photo';
      img.draggable = false;
      reservePagePhoto(img, pageId);
      $('page-photo').append(img);
      photoLoads.set(img, owner ? ownerPhoto(img) : displayPagePhoto(img, pageId, apiFor(pageId) + '/photo'));
    }
  }
  const cover = $('page-photo').firstElementChild;
  if (cover) {
    bindPagePhoto(cover, page);
    cover.tabIndex = writable() ? 0 : -1;
    cover.title = writable() ? 'Drag into the page body or press Tab to move the photo' : '';
  }
}
function visibleCover() {
  return !visibleOps().some(op => op.kind === 'demoteCover') && !!(snapshot?.photo ?? snapshot?.page?.photo);
}
function demoteCover(parent, before) {
  if (!writable() || !visibleCover()) return;
  const id = uid();
  toggles.reveal(blocks.get(parent));
  if (enqueue({kind:'demoteCover', block:id, parent, before:before || null})) focusId(id);
}
$('page-photo').addEventListener('keydown', e => {
  if (!writable() || e.key !== 'Tab' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
  e.preventDefault();
  demoteCover(pageId, siblings(pageId)[0]?.id);
});
document.addEventListener('keydown', e => {
  if (e.defaultPrevented || !writable() || !(e.ctrlKey || e.metaKey) ||
      (e.shiftKey && !coarsePointer.matches) || e.altKey ||
      e.key.toLowerCase() !== 'z' || !e.target.closest('.block-row[data-type="photo"], #page-photo')) return;
  e.preventDefault();
  runEditorHistory(e.shiftKey ? 'redo' : 'undo');
});
$('page-photo').addEventListener('pointerdown', e => {
  if (e.target.matches('img')) startDrag(e, 'cover', e.target);
});
async function ownerPhoto(img, id = pageId, coverSource) {
  const generation = epoch;
  try {
    let blob = await readPagePhoto(id);
    if (!blob && coverSource) blob = await readPagePhoto(coverSource);
    if (!blob && generation === epoch && !stopped) {
      const res = await fetch(apiFor(coverSource || id) + '/photo', {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: requestController.signal,
      });
      if (!res.ok || !res.headers.get('content-type')?.startsWith('image/'))
        return;
      blob = await res.blob();
      if (generation === epoch && !stopped)
        void cachePagePhoto(id, blob).catch(() => {});
    } else if (blob && coverSource && generation === epoch && !stopped) {
      void cachePagePhoto(id, blob).catch(() => {});
    }
    if (
      blob &&
      generation === epoch &&
      !stopped &&
      img.isConnected
    ) {
      const url = URL.createObjectURL(blob);
      if (id === pageId) photoURL = url;
      try { await displayPagePhoto(img, coverSource || id, url); }
      finally { if (id !== pageId) URL.revokeObjectURL(url); }
    }
  } catch {}
  finally { settlePagePhoto(img, coverSource || id); }
}
function relativePosition(id, offset, assoc = 1) {
  const b = blocks.get(id),
    f = fieldFor(id);
  if (!b) return null;
  return {
    block: id,
    version: b.version,
    at: mapOffset(f?.visible ?? b.text, b.text, offset, assoc),
    assoc,
  };
}
function absolutePosition(id, pos) {
  const b = blocks.get(id),
    f = fieldFor(id);
  return b
    ? mapOffset(
        b.text,
        f?.visible ?? b.text,
        pos.at ?? pos.offset ?? 0,
        pos.assoc ?? 1,
      )
    : null;
}
async function accept(data, offline = false) {
  if (stopped || !data.page || (modal?.pageOnly && data.page.id !== targetId)) return;
  if (snapshot && data.revision < snapshot.revision) {
    // A newer replica can arrive before the POST response. Once the POST is
    // acknowledged its optimistic edit no longer masks the newer saved text.
    render();
    return;
  }
  const prevEditable = canEdit;
  const restoredCover = data.photo && addressId !== data.page.id && blocks.get(addressId)?.type === 'photo'
    && !data.blocks.some(b => b.id === addressId);
  snapshot = data;
  pageId = data.page.id;
  actor = data.actor;
  owner = data.role === 'owner';
  canEdit = owner || data.role === 'editor';
  if (!offline) {
    if (owner) cachePage(data).catch(() => {});
  }
  if (!cachedReady) {
    cachedReady = true;
    if (owner) {
      try {
        queue.push(
          ...(await readOps(pageId)).sort(
            (a, b) => a.created - b.created || a.id.localeCompare(b.id),
          ),
        );
      } catch {}
    }
    if (stopped) return;
  }
  if (!entered) {
    // Locate the requested block before initial paint, including through any folded toggle.
    let p = data.blocks.find((b) => b.id === targetId)?.parent;
    const seen = new Set();
    while (p && !seen.has(p)) {
      seen.add(p);
      const ancestor = data.blocks.find((b) => b.id === p);
      toggles.reveal(ancestor);
      p = ancestor?.parent;
    }
  }
  if (prevEditable && !canEdit) closeMenu();
  render();
  warmMentions();
  if (restoredCover) select(pageId);
  if (!discussion)
    discussion = mountPageDiscussion({
      header: $('discussion-tools'),
      body: $('page-content'),
      selectionToolbar: structureBar,
      pageId,
      role: data.role,
      actor,
      relativePosition,
      absolutePosition,
      flush,
      refresh,
      urlForPage: urlFor,
      onDismissPinned: modal
        ? () => {
            pinnedComment = undefined;
            modal.select(addressId || targetId, { clearComment: true });
          }
        : () => {
            pinnedComment = undefined;
            history.replaceState(history.state, '', publicPath());
          },
    });
  discussion.update(data);
  if (!entered) {
    entered = true;
    prepareReveal?.();
    if (sessionStorage.getItem(newPageFocusKey) === pageId && writable()) {
      sessionStorage.removeItem(newPageFocusKey);
      requestAnimationFrame(() => titleField?.focus(0));
    } else if (modal?.scrollTop > 0)
      requestAnimationFrame(() => window.scrollTo(0, modal.scrollTop));
    else if (targetId !== pageId)
      requestAnimationFrame(() => {
        const target = rows.get(targetId)?.element;
        if (!target) return;
        target.scrollIntoView({block:'center'});
        target.setAttribute('data-link-target', '');
        setTimeout(() => target.removeAttribute('data-link-target'), 2400);
      });
    else if (history.state?.scrollY)
      requestAnimationFrame(() => window.scrollTo(0, history.state.scrollY));
  }
}
let scrollTimer;
window.addEventListener(
  'scroll',
  () => {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      if (!stopped) {
        if (modal) modal.scroll?.(scrollY);
        else history.replaceState({ ...history.state, scrollY }, '');
      }
    }, 100);
  },
  { passive: true },
);
async function refresh() {
  if (stopped) return;
  if (refreshJob) {
    refreshAgain = true;
    return refreshJob;
  }
  refreshJob = (async () => {
    do {
      refreshAgain = false;
      try {
        const data = await request(apiFor(pageId || targetId));
        readOnlyError = false;
        await accept(data);
        if (stopped) return;
        if (!ws || ws.readyState === WebSocket.CLOSED) connect();
      } catch (e) {
        if (stopped) return;
        if ([401, 403, 404].includes(e.status)) {
          stopPage('This page is unavailable.');
          return;
        }
        if (!entered) {
          try {
            const cached = await readPage(targetId, {pageOnly:modal?.pageOnly});
            if (cached?.role === 'owner') await accept(cached, true);
          } catch {}
        }
        if (!entered) {
          $('page-loading').textContent = 'Waiting for a connection…';
          prepareReveal?.();
        }
        retryLater();
        return;
      }
    } while (refreshAgain && !stopped);
  })().finally(() => {
    refreshJob = undefined;
  });
  return refreshJob;
}
function connect() {
  if (
    stopped ||
    !pageId ||
    (ws && [0, 1].includes(ws.readyState))
  )
    return;
  clearTimeout(reconnect);
  const url = new URL(apiFor(pageId) + '/live', location.href);
  if (owner && modal?.fromBoard && snapshot) url.searchParams.set('revision', snapshot.revision);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(url);
  ws.addEventListener('message', (e) => {
    try {
      const msg = JSON.parse(e.data);
      if (msg.type === 'refresh') void refresh();
    } catch {}
  });
  ws.addEventListener('open', () => {
    if (!url.searchParams.has('revision')) void refresh();
    void pump();
  });
  ws.addEventListener('close', () => {
    if (!stopped) reconnect = setTimeout(() => refresh(), 1800);
  });
  ws.addEventListener('error', () => {});
}
async function copy(ids) {
  const links = ids.map(id => new URL(urlFor(id), location.origin).href).join('\n');
  const message = ids.length === 1 ? 'Link copied' : 'Links copied';
  try {
    await navigator.clipboard.writeText(links);
    notice(message);
    setTimeout(() => {
      if ($('page-status').textContent === message) notice('');
    }, 1600);
  } catch {
    notice(links);
  }
}
$('page-undo').onclick = () => {
  document.querySelector('.page-options').open = false;
  runEditorHistory('undo');
};

for (const name of ['online', 'focus', 'pageshow'])
  window.addEventListener(name, () => {
    if (entered && !stopped) {
      if (owner && modal?.fromBoard) {
        connect();
        void pump();
      } else void refresh().then(pump);
    }
  });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && entered)
    void refresh().then(pump);
  else if (queue.length) void pump();
});
window.addEventListener('pagehide', () => {
  clearTimeout(reconnect);
  ws?.close();
});
window.addEventListener('beforeunload', (e) => {
  if (!owner && queue.length) {
    e.preventDefault();
    e.returnValue = '';
  }
});
const columnChoices = [
  ['Now', 'now'],
  ['Today', 'today'],
  ['This Week', 'week'],
  ['Triage', 'backlog'],
  ['Icebox', 'icebox'],
  ['Done', 'done'],
];
const moveToBoard = new Option('Move to board…', '');
moveToBoard.disabled = true;
moveToBoard.hidden = true;
$('column').add(moveToBoard);
for (const [name, column] of columnChoices)
  $('column').add(new Option(name, column));
$('column').onchange = () =>
  enqueue({
    kind: 'move',
    block: pageId,
    parent: null,
    column: $('column').value,
    fromParent: blocks.get(pageId)?.parent,
  });
$('page-delete').onclick = () => {
  document.querySelector('.page-options').open = false;
  const b = blocks.get(pageId);
  if (!b) return;
  if (b.parent) remove(pageId);
  else enqueue({ kind: 'archive', block: pageId });
};
const timeline = $('page-timeline');
timeline.addEventListener('close', () => {
  if (!stopped)
    document
      .querySelector('.page-options summary')
      ?.focus({ preventScroll: true });
});
timeline.addEventListener('click', (e) => {
  if (e.target === timeline) {
    const r = timeline.getBoundingClientRect();
    if (
      e.clientX < r.left ||
      e.clientX > r.right ||
      e.clientY < r.top ||
      e.clientY > r.bottom
    )
      timeline.close();
  }
});
$('scoped-history').onclick = async () => {
  document.querySelector('.page-options').open = false;
  const events = $('page-events');
  events.textContent = 'Loading history…';
  timeline.showModal();
  $('page-timeline-title').focus({ preventScroll: true });
  try {
    const cached = owner && await readReplicaValue('history:' + pageId);
    const data = cached && (cached.revision === snapshot.revision || !navigator.onLine) ? cached : await request(apiFor(pageId) + '/history');
    if (stopped || !timeline.open) return;
    events.replaceChildren();
    for (const change of data.events || []) {
      const item = make('div', 'page-event'),
        heading = make('div'),
        time = make('time');
      time.dateTime = change.date;
      time.textContent = new Date(change.date).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      });
      const actions = {
        text: 'Edited text',
        move: 'Moved a block',
        demoteCover: 'Moved the cover photo into the page',
        create: 'Added a block',
        split: 'Split a block',
        convert: 'Changed block type',
        editBlocks: 'Edited blocks',
        check: 'Updated a to-do',
        delete: 'Deleted a block',
        deleteBlocks: 'Deleted blocks',
        undo: 'Undid a change',
        redo: 'Redid a change',
        redoMove: 'Redid a move',
        thread: 'Commented',
        reply: 'Replied',
        editComment: 'Edited a comment',
        deleteComment: 'Deleted a comment',
        resolve: 'Updated a discussion',
        archive: 'Deleted the card',
        edit: 'Edited the card',
        restore: 'Restored the card',
        merge: 'Merged blocks',
        recovery: 'Recovered offline edit',
        pasteBlocks: 'Pasted blocks',
      };
      const boardAction =
        change.source === 'board' &&
        {
          create: 'Created the card',
          edit: 'Edited the card',
          move: 'Moved the card',
          archive: 'Deleted the card',
        }[change.kind];
      heading.textContent =
        (boardAction || actions[change.kind] || 'Edited page') +
        ' · ' +
        (change.actor?.name || 'Participant');
      heading.append(' · ', time);
      item.append(heading);
      for (const delta of change.changes || []) {
        const line = make('div', 'page-event-diff');
        if (delta.label) {
          const label = make('strong', 'page-event-field');
          label.textContent = delta.label;
          item.append(label);
        }
        const display = (value) =>
          delta.label === 'Status'
            ? columnChoices.find(([, column]) => column === value)?.[0] ||
              value ||
              ''
            : value || '';
        for (const part of diffWordsWithSpace(
          display(delta.before),
          display(delta.after),
        )) {
          if (part.added || part.removed) {
            const mark = make(part.added ? 'ins' : 'del');
            mark.textContent = part.value;
            line.append(mark);
          } else line.append(part.value);
        }
        item.append(line);
      }
      events.append(item);
    }
    if (!events.childNodes.length) events.textContent = 'No edits to show.';
  } catch (e) {
    if (timeline.open) events.textContent = e.message;
  }
};

let drag,
  drop,
  suppressHandle = false;
function markDrop(target) {
  if (drop) drop.row.element.removeAttribute('data-drop');
  drop = target;
  if (drop) drop.row.element.dataset.drop = drop.zone;
}
function candidate(x, y, id) {
  const el = document.elementFromPoint(x, y)?.closest('.block-row'),
    b = blocks.get(el?.dataset.blockId);
  if (id === 'cover' && el?.dataset.blockId === draftId)
    return {row:rows.get(draftId), zone:'above', parent:pageId};
  if (!b || b.id === id || ancestor(id, b.id)) return;
  const row = rows.get(b.id);
  if (!row) return;
  const r = el.getBoundingClientRect(),
    yFrac = (y - r.top) / Math.max(1, r.height);
  const allowInside = !['photo','divider'].includes(b.type) && !(id === 'cover' && b.type === 'page');
  const zone = blockMenu.dropZone(yFrac, allowInside);
  return {
    row,
    zone,
    parent: zone === 'inside' ? b.id : b.parent,
    before:
      zone === 'inside' ? undefined : zone === 'above' ? b.id : nextSibling(b),
  };
}
function cancelDrag() {
  if (!drag) return;
  clearTimeout(drag.hold);
  cancelAnimationFrame(drag.raf);
  drag.handle.removeEventListener('pointermove', moveDrag);
  drag.handle.removeEventListener('pointerup', endDrag);
  drag.handle.removeEventListener('pointercancel', abortDrag);
  drag.handle.removeEventListener('lostpointercapture', abortDrag);
  drag.row.element.classList.remove('drag-source');
  markDrop(null);
  modal?.clearBoardDrop();
  if (drag.handle.hasPointerCapture(drag.pointer))
    drag.handle.releasePointerCapture(drag.pointer);
  drag = undefined;
}
function abortDrag() {
  cancelDrag();
}
function startDrag(e, id, handle) {
  if (!writable() || e.button !== 0 || drag) return;
  const row = id === 'cover' ? {element:handle} : rows.get(id);
  drag = {
    id,
    fromParent: blocks.get(id)?.parent,
    canDropOnBoard: !!(modal && owner && blocks.get(id)?.type === 'page'),
    handle,
    row,
    pointer: e.pointerId,
    x: e.clientX,
    y: e.clientY,
    initialX: e.clientX,
    initialY: e.clientY,
    started: false,
    touch: e.pointerType === 'touch',
  };
  handle.setPointerCapture(e.pointerId);
  if (drag.touch) drag.hold = setTimeout(() => activateDrag(), 190);
  handle.addEventListener('pointermove', moveDrag);
  handle.addEventListener('pointerup', endDrag);
  handle.addEventListener('pointercancel', abortDrag);
  handle.addEventListener('lostpointercapture', abortDrag);
}
function activateDrag() {
  if (!drag || drag.started) return;
  closeMenu();
  drag.started = true;
  suppressHandle = true;
  drag.row.element.classList.add('drag-source');
  function tick() {
    if (!drag?.started) return;
    const v = blockMenu.edgeScroll(drag.y,innerHeight);
    if (drag.canDropOnBoard) modal.boardDrop(drag.id, drag.x, drag.y);
    if (v && drag.y >= 0 && drag.y < innerHeight) window.scrollBy(0, v);
    markDrop(candidate(drag.x, drag.y, drag.id));
    drag.raf = requestAnimationFrame(tick);
  }
  tick();
}
function moveDrag(e) {
  if (!drag || drag.pointer !== e.pointerId) return;
  drag.x = e.clientX;
  drag.y = e.clientY;
  if (
    !drag.started &&
    Math.hypot(drag.x - drag.initialX, drag.y - drag.initialY) > 5
  )
    activateDrag();
  if (drag.started) e.preventDefault();
}
function endDrag(e) {
  if (!drag || e.pointerId !== drag.pointer) return;
  const started = drag.started,
    id = drag.id,
    fromParent = drag.fromParent,
    boardTarget = started && drag.canDropOnBoard
      ? modal.boardDrop(id, e.clientX, e.clientY) : null,
    dest = started ? candidate(e.clientX, e.clientY, id) : undefined;
  cancelDrag();
  if (started) {
    suppressHandle = true;
    setTimeout(() => (suppressHandle = false), 80);
  }
  if (id === 'cover') {
    if (dest) demoteCover(dest.parent, dest.before);
  } else if (boardTarget) {
    enqueue({
      kind: 'move',
      block: id,
      parent: null,
      before: boardTarget.beforeTask,
      column: boardTarget.column,
      fromParent,
    });
  } else if (dest && dest.before !== id) {
    if (dest.zone === 'inside') toggles.reveal(blocks.get(dest.parent));
    enqueue({
      kind: 'move',
      block: id,
      parent: dest.parent,
      before: dest.before,
    });
  }
}
document.addEventListener('keydown', e => {
  if (!e.defaultPrevented && !e.isComposing && e.metaKey && !e.ctrlKey && !e.shiftKey &&
      !e.altKey && e.key.toLowerCase() === 'k' && modal?.canSearch) {
    e.preventDefault();
    if (!e.repeat) modal.search();
  }
}, {capture:true});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
  if (drag) {
    e.preventDefault();
    cancelDrag();
    suppressHandle = false;
    return;
  }
  if (!modal || timeline.open) return;
  e.preventDefault();
  if (blockMenu.element) {
    closeMenu();
    return;
  }
  const options = document.querySelector('.page-options');
  if (options.open) {
    options.open = false;
    return;
  }
  void modal.close();
});
document.addEventListener('click', async (e) => {
  const link = e.target.closest('a[href]');
  if (
    !link ||
    e.defaultPrevented ||
    e.button !== 0 ||
    e.metaKey ||
    e.ctrlKey ||
    e.shiftKey ||
    e.altKey
  )
    return;
  const dest = new URL(link.href);
  if (dest.origin !== location.origin && ['http:', 'https:'].includes(dest.protocol)) {
    if (link.isContentEditable && !getSelection()?.isCollapsed) return;
    e.preventDefault();
    window.open(dest.href, '_blank', 'noopener,noreferrer');
    return;
  }
  if (link.target === '_blank') return;
  if (modal) {
    e.preventDefault();
    if (dest.origin === location.origin) {
      if (dest.pathname === '/todos/') {
        void modal.close();
        return;
      }
      if (/^\/todos\/b\/[\da-f-]{36}\/?$/i.test(dest.pathname)) {
        const pageLink = link.matches('.page-link');
        if (pageLink) {
          const child = blockAt(dest);
          const pending = queue.find(op => (op.kind === 'create' || op.kind === 'convert') &&
            op.type === 'page' && (op.wrap || op.block) === child);
          if (pending) {
            // The addresses of a paragraph and its converted page are identical.
            // Keep its queued creation mounted until the server acknowledges it.
            openingPage = pending.id;
            if (!navigator.onLine) notice('This page will open when you reconnect.');
            else void pump();
            return;
          }
        }
        void modal.navigate(dest.pathname + dest.search + dest.hash, {
          page:pageLink || !!link.closest('#page-crumbs'),
        });
        return;
      }
    }
    void modal.leave(dest.href);
    return;
  }
  if (!queue.length) return;
  e.preventDefault();
  if (await prepareToLeave()) location.assign(link.href);
});
if (modal) {
  let frame, previousHeight, readyToReveal = false, revealed = false;
  let readyGeneration = 0;
  prepareReveal = async () => {
    if (revealed) return;
    const generation = ++readyGeneration;
    readyToReveal = false;
    const photos = document.querySelectorAll('#page-photo img, img.inline-photo');
    await Promise.all(Array.from(photos, async img => {
      await photoLoads.get(img);
      if (img.src) await img.decode().catch(() => {});
    }));
    if (generation !== readyGeneration) return;
    previousHeight = undefined;
    readyToReveal = true;
    resize();
  };
  function resize() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      const visiblePanels = document.querySelectorAll(
        '.pd-panel:not([hidden]),.page-options[open] .page-option-panel,dialog[open]',
      );
      const needed = Math.max(
        100,
        Math.ceil(document.body.getBoundingClientRect().height),
        ...[...visiblePanels].map((el) => Math.min(850, 84 + el.scrollHeight)),
      );
      if (needed !== previousHeight) {
        previousHeight = needed;
        modal.resize(needed);
        if (readyToReveal && !revealed) resize();
      } else if (readyToReveal && !revealed) {
        revealed = true;
        modal.reveal();
      }
    });
  }
  new ResizeObserver(resize).observe(document.body);
  new MutationObserver(resize).observe(document.body, {
    childList: true,
    attributes: true,
    attributeFilter: ['hidden', 'open'],
    subtree: true,
  });
  resize();
}
{
  let opening;
  const openLocalPage = async data => {
    if (data?.role !== 'owner' || (modal?.pageOnly && data.page.id !== targetId)) return;
    if (opening) {
      await opening;
      // Another tab or the board replica may already have a newer copy than
      // the one used for the initial paint, even while the socket reconnects.
      if (snapshot?.page.id === data.page.id && data.revision > snapshot.revision)
        await accept(data, true);
      return;
    }
    opening = accept(data, true).then(() => {
      connect();
      void pump();
    });
    return opening;
  };
  modal?.onDownload(data => {
    if (data.page.id === pageId || data.page.id === targetId || data.blocks.some(block => block.type !== 'page' && block.id === targetId))
      void openLocalPage(data);
  });
  const cached = await readPage(targetId, {pageOnly:modal?.pageOnly}).catch(() => null);
  if (cached?.role === 'owner') {
    await openLocalPage(cached);
  } else if (!opening) {
    // A cross-card mention should not wait for the whole board replica. The
    // page fetch also distinguishes a removed target.
    void refresh().then(pump);
  }
}

