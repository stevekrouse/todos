import {bindImage} from './image-viewer.mjs';
import {installBoardImagePaste} from './board-image-paste.mjs';
import { urlRanges } from './editor-links.mjs';
import { attachTitleDates, renderTitleDates } from './title-dates.mjs';
import {boardImageBatches, forgetBoardImageBatch, readOps, forgetOp, readPagePhoto, cachePage, saveCoverOperation, savePageImages, readEdits, readPage, readReplicaValue} from './page-cache.mjs';
import {syncReplica} from './replica.mjs';
import {blockAt, createBlockModal} from './block-modal.mjs';
import {draggable, dropTargetForElements, monitorForElements} from '@atlaskit/pragmatic-drag-and-drop/element/adapter';
import {diffLines, diffWordsWithSpace} from 'diff';
import {validImageURL, apply, bucketNewestFirst, columns, isBucket, onBoard, valid} from './model.mjs';
import {openLocal, transact} from './local.mjs';
import {syncRequest} from './sync-request.mjs';
import {takePhoto} from './camera.mjs';
import {preparePhoto, uploadPhoto, photoImage, forgetPhotos, sizeBoardPhoto, revealRestoredBoard} from './photos.mjs';
import {createNotesEditor} from './rich-notes.mjs';
import {indexCard, searchCards} from './search.mjs';

const $ = id => document.getElementById(id);
const labels = ['Now', 'Today', 'This Week', 'Triage', 'Icebox', 'Done'];
const activeColumns = ['backlog', 'week', 'today', 'now'];
const label = column => labels[columns.indexOf(column)];
const api = '/todos/api/';
const captureOnly = location.pathname === '/todos/capture';
document.body.classList.toggle('capture-only', captureOnly);
let db;
let boardOpening;
let positioned = false;
const buckets = ['icebox', 'done'];
let openBucket;
let highlightedTarget;
let gapTarget;
let pendingGap;
let gapTimer;
let dropGap;
const closingGaps = new Set();
let desktopDrag;
const dropTravel = 16;
let pickupAnimations = [];
const pendingNesting = new Map();
const nestingRequests = new Set();
let touchDrag;
let renderedBoard;
const newCards = new Map();
let boardTasks = [];
let renderedState;
let visible = [];
let editing;
let editorSaveTimer;
let editorSave = Promise.resolve(true);
let editorClosing = false;
let dragActive = false;
let deferredRender;
const cardViews = new Map();
const columnViews = new Map();
monitorForElements({
  canMonitor: ({source}) => typeof source.data.task === 'string',
  onDragStart: ({source, location}) => {
    dragActive = true;
    const rect = source.element.getBoundingClientRect();
    const {clientX, clientY} = location.initial.input;
    desktopDrag = {card: source.element, width: rect.width, height: rect.height, startX: clientX, startY: clientY,
      offsetX: clientX - rect.left, offsetY: clientY - rect.top, task: source.data.task};
    liftCard(desktopDrag.card);
  },
  onDrag: showDesktopDrop,
  onDropTargetChange: showDesktopDrop,
  onDrop: ({source, location}) => {
    const {clientX, clientY} = location.current.input;
    const moved = Math.hypot(clientX - desktopDrag.startX, clientY - desktopDrag.startY) >= dropTravel;
    const target = location.current.dropTargets.length
      ? boardDropTarget(clientX, clientY, source.data.task) : null;
    const drag = desktopDrag;
    cancelAnimationFrame(drag.frame);
    desktopDrag = null;
    void finishBoardDrag(source.data.task, drag, moved || target?.inside ? target : null, clientX, clientY);
  }
});
let syncing = false;
let refreshRequested = false;
let syncError;
let replicaError;
let localError = '';
let historyTask;
let historyBefore;
let hasOlder = false;
let historyDay;
let historyList;
let historyRequest;
let versionRequest;
const historyDate = new Intl.DateTimeFormat(undefined, {dateStyle: 'full'});
const historyTime = new Intl.DateTimeFormat(undefined, {timeStyle: 'medium'});
let channel;
try { channel = new BroadcastChannel('todos-board'); } catch {}


function button(text, run) {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = text;
  element.onclick = run;
  return element;
}

function iconButton(label, icon, run) {
  const element = button('', run);
  element.dataset.icon = icon;
  element.setAttribute('aria-label', label);
  element.title = label;
  return element;
}

function showStatus() {
  const status = $('status');
  if (!status) return;
  const recovering = Math.max(renderedState?.recovering || 0, renderedState?.conflicts?.length || 0);
  const message = localError || syncError?.message || replicaError || (recovering ? 'Recovering ' + recovering + ' offline edit' + (recovering === 1 ? '' : 's') + '…' : '');
  const detail = localError || syncError?.detail || '';
  if (status.dataset.message === message && status.dataset.detail === detail) return;
  status.dataset.message = message;
  status.dataset.detail = detail;
  status.replaceChildren();
  if (!message) return;
  if (localError && message.endsWith('Reload to retry.')) {
    const reload = document.createElement('a');
    reload.href = refreshURL();
    reload.textContent = 'Reload to retry';
    status.append(message.replace(/ Reload to retry\.$/, '') + ' ', reload, '.');
  } else {
    status.append(message);
  }
  const copy = iconButton('Copy error message', 'copy', async () => {
    try {
      await navigator.clipboard.writeText(status.textContent.trim() +
        (detail && detail !== message ? '\n' + detail : ''));
      copy.dataset.icon = 'save';
      copy.setAttribute('aria-label', 'Error message copied');
      copy.title = 'Error message copied';
    } catch {
      copy.title = 'Clipboard unavailable';
    }
  });
  status.append(' ', copy);
}

function boardDropTarget(x, y, source, hit = document.elementFromPoint(x, y), allowNesting = true) {
  const target = hit?.closest('[data-drop-column]');
  if (!target || !$('board').contains(target)) return null;
  const column = target.dataset.dropColumn;
  if (target.classList.contains('bucket-heading')) return {target, column, bucket: true, beforeTask: null};
  if (gapTarget?.column === column) {
    const gap = dropGap.getBoundingClientRect();
    if (x >= gap.left && x < gap.right && y >= gap.top && y < gap.bottom) return gapTarget;
  }
  const cards = [...target.querySelectorAll('[data-task]')].filter(card => card.dataset.task !== source);
  const hovered = hit.closest('[data-task]');
  if (allowNesting && hovered && cards.includes(hovered)) {
    const rect = hovered.getBoundingClientRect();
    const zone = (y - rect.top) / rect.height;
    if (zone > .28 && zone < .72)
      return {target: hovered, column, inside: hovered.dataset.task};
  }
  const next = cards.find(card => {
    const rect = card.getBoundingClientRect();
    return y < rect.top + rect.height / 2;
  });
  return {target, column, beforeTask: next?.dataset.task ?? null, next};
}

function showDesktopDrop({location}) {
  const drag = desktopDrag;
  if (!drag) return;
  if (!location.current.dropTargets.length) {
    cancelAnimationFrame(drag.frame);
    drag.frame = null;
    showDrop(null);
    return;
  }
  drag.x = location.current.input.clientX;
  drag.y = location.current.input.clientY;
  if (drag.frame == null) drag.frame = requestAnimationFrame(drawDesktopDrag);
}

function drawDesktopDrag(now) {
  const drag = desktopDrag;
  if (!drag) return;
  updateDragTarget(drag, now);
  drag.frame = requestAnimationFrame(drawDesktopDrag);
}

// A modal makes the board inert for hit testing. Pointer capture keeps the
// gesture in the iframe, so use the visible board geometry outside the dialog.
function pageBoardDrop(x, y, task) {
  const board = $('board');
  const contains = element => {
    const r = element.getBoundingClientRect();
    return x >= r.left && x < r.right && y >= r.top && y < r.bottom;
  };
  if (!db || !contains(board)) return null;
  if (gapTarget && contains(dropGap)) return gapTarget;
  const lane = [...board.querySelectorAll('[data-drop-column]')].find(contains);
  return lane ? boardDropTarget(x, y, task, lane, false) : null;
}

const gapAnimation = {duration: 300, easing: 'cubic-bezier(.22, .61, .36, 1)'};

function closeDropGap() {
  const gap = dropGap;
  dropGap = null;
  gapTarget = null;
  if (!gap?.isConnected) return;
  const {height, marginBottom} = getComputedStyle(gap);
  for (const animation of gap.getAnimations()) animation.cancel();
  gap.classList.add('is-closing');
  gap.style.height = '0px';
  gap.style.marginBottom = '0px';
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return gap.remove();
  closingGaps.add(gap);
  const animation = gap.animate([{height, marginBottom}, {height: '0px', marginBottom: '0px'}], gapAnimation);
  const clear = () => {
    closingGaps.delete(gap);
    gap.remove();
  };
  animation.onfinish = clear;
  animation.oncancel = clear;
}

function dragBounds(drag, x, y) {
  return {left: x - drag.offsetX, top: y - drag.offsetY, width: drag.width, height: drag.height};
}

function sizeDropGap(gap, drop, preview) {
  const fullHeight = preview?.height ?? 40;
  let height = fullHeight;
  if (drop.next && preview) {
    const slot = gap.getBoundingClientRect();
    const overlap = (a, length, b, size) =>
      Math.max(0, Math.min(a + length, b + size) - Math.max(a, b));
    const width = overlap(slot.left, slot.width, preview.left, preview.width);
    const vertical = overlap(slot.top, fullHeight, preview.top, fullHeight);
    height = vertical * width / preview.width;
  }
  height = Math.round(height * 2) / 2;
  const marginBottom = (.35 * height / fullHeight) + 'rem';
  const nextHeight = height + 'px';
  if (gap.style.height === nextHeight) return;
  const from = getComputedStyle(gap);
  const previous = {height: from.height, marginBottom: from.marginBottom};
  for (const animation of gap.getAnimations()) animation.cancel();
  gap.style.height = nextHeight;
  gap.style.marginBottom = marginBottom;
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches)
    gap.animate([previous, {height: nextHeight, marginBottom}], gapAnimation);
}

function showDrop(drop, preview) {
  const highlight = drop?.inside || drop?.bucket ? drop.target : null;
  if (highlightedTarget !== highlight) {
    highlightedTarget?.classList.remove('drop-inside');
    highlight?.classList.add('drop-inside');
    highlightedTarget = highlight;
  }
  if (!drop || highlight) {
    clearTimeout(gapTimer);
    pendingGap = null;
    closeDropGap();
    return;
  }
  if (pendingGap?.drop.target === drop.target && pendingGap.drop.beforeTask === drop.beforeTask) {
    pendingGap.preview = preview;
    return;
  }
  clearTimeout(gapTimer);
  pendingGap = null;
  if (gapTarget?.target === drop.target && gapTarget.beforeTask === drop.beforeTask &&
      dropGap.isConnected) {
    sizeDropGap(dropGap, drop, preview);
    return;
  }

  // Briefly wait on a slot so sweeping across a card’s edge can still reach its center.
  pendingGap = {drop, preview};
  gapTimer = setTimeout(() => {
    const currentPreview = pendingGap.preview;
    pendingGap = null;
    if (!drop.target.isConnected) return;
    closeDropGap();
    dropGap = document.createElement('div');
    dropGap.className = 'card-drop-gap';
    dropGap.setAttribute('aria-hidden', 'true');
    const cards = drop.target.querySelector('[data-cards-for]');
    const before = drop.next || cards?.querySelector('.new-card[data-position="bottom"]');
    dropGap.style.height = '0px';
    dropGap.style.marginBottom = '0px';
    if (cards) cards.insertBefore(dropGap, before || null);
    else drop.target.after(dropGap);
    gapTarget = drop;
    sizeDropGap(dropGap, drop, currentPreview);
  }, 110);
}

function edgeSpeed(point, start, end) {
  const zone = Math.min(80, (end - start) / 4);
  if (zone <= 0) return 0;
  const nearStart = Math.max(0, Math.min(1, (start + zone - point) / zone));
  const nearEnd = Math.max(0, Math.min(1, (point - end + zone) / zone));
  return 1050 * (nearEnd * nearEnd - nearStart * nearStart);
}

function updateDragTarget(drag, now) {
  const elapsed = Math.min(32, Math.max(0, now - (drag.previousFrame ?? now))) / 1000;
  drag.previousFrame = now;
  if (Math.hypot(drag.x - drag.startX, drag.y - drag.startY) < dropTravel) {
    showDrop(null);
    return;
  }
  const board = $('board');
  const bounds = board.getBoundingClientRect();
  if (drag.y >= bounds.top && drag.y <= bounds.bottom) {
    board.scrollLeft += edgeSpeed(drag.x, Math.max(0, bounds.left), Math.min(innerWidth, bounds.right)) * elapsed;
  }
  if (drag.x >= bounds.left && drag.x <= bounds.right) {
    window.scrollBy(0, edgeSpeed(drag.y, 0, innerHeight) * elapsed);
  }
  showDrop(boardDropTarget(drag.x, drag.y, drag.task), dragBounds(drag, drag.x, drag.y));
}

function drawTouchDrag(now) {
  const drag = touchDrag;
  updateDragTarget(drag, now);
  drag.preview.style.transform = 'translate(' + (drag.x - drag.offsetX) + 'px,' + (drag.y - drag.offsetY) + 'px)';
  drag.frame = requestAnimationFrame(drawTouchDrag);
}

function liftCard(card) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    card.classList.add('touch-source');
    return;
  }
  const below = [];
  for (let sibling = card.nextElementSibling; sibling; sibling = sibling.nextElementSibling)
    below.push(sibling);
  const footer = card.parentElement.nextElementSibling;
  if (footer) below.push(footer);
  const originalTops = below.map(element => element.getBoundingClientRect().top);
  card.classList.add('touch-source');
  const visibleShifts = below.flatMap((element, index) => {
    const {top, height} = element.getBoundingClientRect();
    const originalTop = originalTops[index];
    return top < innerHeight && originalTop + height > 0 && top !== originalTop
      ? [{element, distance: originalTop - top}]
      : [];
  });
  pickupAnimations = visibleShifts.map(({element, distance}) => element.animate(
    [{transform: 'translateY(' + distance + 'px)'}, {transform: 'translateY(0)'}],
    {duration: 300, easing: 'cubic-bezier(.22, .61, .36, 1)'}
  ));
}

function restoreDragSource(card) {
  for (const animation of pickupAnimations) animation.cancel();
  pickupAnimations = [];
  card?.classList.remove('touch-source');
}

function createDragPreview(card, task, {width, height}) {
  const preview = card.cloneNode(true);
  const thumbnail = preview.querySelector('.card-photo');
  if (thumbnail && task?.photo && !thumbnail.getAttribute('src'))
    thumbnail.replaceWith(photoImage(db, task.photo, 'card-photo'));
  preview.classList.remove('touch-source');
  preview.classList.add('touch-preview');
  preview.removeAttribute('data-task');
  preview.inert = true;
  preview.style.width = width + 'px';
  preview.style.height = height + 'px';
  preview.setAttribute('aria-hidden', 'true');
  document.body.append(preview);
  return preview;
}

function startTouch(event, card, task) {
  if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
  if (touchDrag || dragActive) return;
  event.preventDefault();
  event.currentTarget?.setPointerCapture(event.pointerId);
  const rect = card.getBoundingClientRect();
  const preview = createDragPreview(card, task, rect);
  liftCard(card);
  touchDrag = {id: event.pointerId, task: task.id, card, preview, width: rect.width, height: rect.height, offsetX: event.clientX - rect.left, offsetY: event.clientY - rect.top, x: event.clientX, y: event.clientY, startX: event.clientX, startY: event.clientY};
  dragActive = true;
  touchDrag.frame = requestAnimationFrame(drawTouchDrag);
}

function finishTouch(event, commit) {
  const drag = touchDrag;
  if (!drag || event.pointerId !== drag.id) return;
  const moved = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) >= dropTravel;
  const target = commit && moved ? boardDropTarget(event.clientX, event.clientY, drag.task) : null;
  cancelAnimationFrame(drag.frame);
  touchDrag = null;
  void finishBoardDrag(drag.task, drag, target, event.clientX, event.clientY);
}

async function finishBoardDrag(task, drag, target, x, y) {
  const insertion = target && !target.inside;
  const startX = x - drag.offsetX, startY = y - drag.offsetY;
  let preview = drag.preview;
  if (insertion) {
    preview ??= createDragPreview(drag.card, visible.find(card => card.id === task), drag);
    preview.style.transform = 'translate(' + startX + 'px,' + startY + 'px)';
  }
  // Keep the source lifted and the gap open until IndexedDB has the move.
  const moved = insertion && await move(task, target.column, target.beforeTask);

  showDrop(null);
  if (moved) for (const gap of closingGaps) gap.remove();
  restoreDragSource(drag.card);
  if (preview) {
    forgetPhotos(preview);
    preview.remove();
  }
  dragActive = false;
  const state = deferredRender ?? renderedState;
  deferredRender = undefined;
  if (target?.inside) {
    renderedState = state;
    void finishDrop(task, target);
  } else render(state);

  if (!moved || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const card = $('board').querySelector('[data-task="' + task + '"]');
  if (!card) return;
  const rect = card.getBoundingClientRect();
  card.animate([
    {transform: 'translate(' + (startX - rect.left) + 'px,' + (startY - rect.top) + 'px)', zIndex: 2},
    {transform: 'translate(0, 0)', zIndex: 2}
  ], {duration: 300, easing: 'cubic-bezier(.22, .61, .36, 1)'});
}

function enableTouchHold(title, card, task) {
  let pending;
  const clear = () => {
    clearTimeout(pending?.timer);
    pending = null;
  };
  const gesture = touch => ({pointerId: touch.identifier, pointerType: 'touch',
    clientX: touch.clientX, clientY: touch.clientY, preventDefault() {}});
  title.addEventListener('touchstart', event => {
    clear();
    if (event.touches.length !== 1 || dragActive || event.target.closest('a')) return;
    const start = event.changedTouches[0];
    pending = {start, timer: setTimeout(() => { if (card.isConnected) startTouch(gesture(start), card, task); }, 240)};
  }, {passive: true});
  title.addEventListener('touchmove', event => {
    if (!pending) return;
    const touch = [...event.changedTouches].find(item => item.identifier === pending.start.identifier);
    if (!touch) return;
    if (touchDrag?.card === card) {
      event.preventDefault();
      touchDrag.x = touch.clientX;
      touchDrag.y = touch.clientY;
    } else if (Math.hypot(touch.clientX - pending.start.clientX, touch.clientY - pending.start.clientY) > 8) {
      clear();
    }
  }, {passive: false});
  const end = event => {
    if (!pending) return;
    const touch = [...event.changedTouches].find(item => item.identifier === pending.start.identifier);
    if (!touch) return;
    clear();
    if (touchDrag?.card === card) {
      if (event.cancelable) event.preventDefault();
      finishTouch(gesture(touch), event.type === 'touchend');
    }
  };
  title.addEventListener('touchend', end, {passive: false});
  title.addEventListener('touchcancel', end);
  title.addEventListener('contextmenu', event => {
    if (pending) event.preventDefault();
  });
}

function registerDropTarget(element) {
  dropTargetForElements({
    element,
    canDrop: ({source}) => typeof source.data.task === 'string'
  });
}

function bindBoardPhoto(image, task, openTask) {
  bindImage(image, {id:task.id, crop:task.crop, openTask, migrate:true,
    save:(crop, before, onlyIfUnset) => queue([{kind:'crop', task:task.id, crop, before, onlyIfUnset}])});
}

function makeCard(task) {
  const card = document.createElement('article');
  card.className = 'card';
  card.dataset.task = task.id;
  const title = button(task.title, () => openCardPage(task, title));
  title.className = 'card-title';
  const hasImage = task.photo || validImageURL(task.imageURL);
  const surface = document.createElement('div');
  surface.className = 'card-surface';
  surface.append(title);
  const linkedCaption = document.createElement('span');
  linkedCaption.className = 'linked-caption';
  linkedCaption.onclick = event => {
    if (!event.target.closest('a')) title.click();
  };
  const caption = hasImage ? document.createElement('span') : title;
  if (hasImage) {
    card.classList.add('photo-card');
    title.replaceChildren();
    caption.className = 'photo-caption';
  }
  const dispose = draggable({
    element: card,
    dragHandle: surface,
    getInitialData: () => ({task: task.id})
  });
  const actions = button('•••', () => openCardMenu(task, actions));
  actions.className = 'dots-trigger card-actions';
  actions.setAttribute('aria-label', 'Card options');
  actions.setAttribute('aria-haspopup', 'dialog');
  actions.setAttribute('aria-expanded', 'false');
  if (task.photo) {
    const image = photoImage(db, task.photo, 'card-photo');
    sizeBoardPhoto(image, task.photo);
    title.append(image);
  }
  enableTouchHold(surface, card, task);
  if (validImageURL(task.imageURL)) {
    const original = document.createElement('a');
    original.href = task.imageURL;
    original.textContent = 'Open original image';
    original.target = '_blank';
    original.rel = 'noopener noreferrer';
    const image = document.createElement('img');
    image.className = 'card-photo';
    image.alt = '';
    image.draggable = false;
    image.loading = 'lazy';
    image.referrerPolicy = 'no-referrer';
    image.onerror = () => { image.hidden = true; };
    sizeBoardPhoto(image, task.id);
    image.src = task.imageURL;
    title.append(image);
    const body = document.createElement('div');
    body.className = 'linked-image-card';
    body.append(surface, original);
    card.append(body, actions);
  } else card.append(surface, actions);
  return {
    element: card, photo: task.photo, imageURL: task.imageURL, dispose,
    setCrop(current) {
      const image = title.querySelector('.card-photo');
      if (image) bindBoardPhoto(image, current, () => openCardPage(current, title));
    },
    setTitle(text) {
      if (this.title === text) return;
      this.title = text;
      if (hasImage) {
        card.classList.toggle('photo-only', !text);
        if (!text) caption.remove();
        else if (caption.parentNode !== title) title.prepend(caption);
      }
      // Card and destination are separate native controls. Clicking the surrounding
      // words or focusing the open-card button still opens a URL-only card.
      if (text && !urlRanges(text).next().done) {
        if (hasImage) caption.remove();
        else title.replaceChildren();
        title.setAttribute('aria-label', text);
        renderTitleDates(linkedCaption, text);
        if (!linkedCaption.isConnected) surface.prepend(linkedCaption);
      } else {
        linkedCaption.remove();
        title.removeAttribute('aria-label');
        renderTitleDates(caption, text || '');
      }
    }
  };
}

function openTaskDraft(column, position) {
  if (!db) return;
  if (buckets.includes(column) && openBucket !== column) {
    openBucket = column;
    render(renderedState);
  }
  const cards = document.querySelector('[data-cards-for="' + column + '"]');
  if (!cards) return;
  const existing = newCards.get(column);
  if (existing) {
    existing.querySelector('textarea').focus();
    return;
  }
  const card = document.createElement('article');
  card.className = 'card new-card';
  card.dataset.position = position;
  const input = document.createElement('textarea');
  input.rows = 1;
  input.maxLength = 500;
  input.placeholder = 'Task title';
  input.setAttribute('aria-label', 'New task title in ' + label(column));
  const task = crypto.randomUUID();
  let saving = false;
  const closeDates = attachTitleDates(input);
  const dismiss = restoreFocus => {
    closeDates();
    newCards.delete(column);
    card.remove();
    if (restoreFocus) document.querySelector('[data-position="' + position + '"] [data-add-to="' + column + '"]')?.focus();
  };
  const save = async () => {
    if (saving || newCards.get(column) !== card) return;
    const title = input.value.trim();
    if (!title) {
      dismiss(document.activeElement === input);
      return;
    }
    saving = true;
    input.readOnly = true;
    if (await queue([{kind: 'create', task, title, notes: '', column, prepend: position === 'top'}])) {
      dismiss(document.activeElement === input);
    } else {
      saving = false;
      input.readOnly = false;
    }
  };
  input.addEventListener('keydown', event => {
    if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return;
    event.preventDefault();
    if (saving) return;
    if (event.key === 'Escape') dismiss(true);
    else save();
  });
  input.addEventListener('blur', () => queueMicrotask(() => {
    // Board refreshes reattach the same draft and restore its focus.
    if (document.activeElement !== input) save();
  }));
  card.append(input);
  newCards.set(column, card);
  if (position === 'top') cards.prepend(card);
  else cards.append(card);
  input.focus();
}

function columnActions(column, position) {
  const actions = document.createElement('div');
  actions.className = 'column-actions';
  actions.dataset.position = position;
  const name = label(column);
  const add = iconButton('Add task to ' + name, 'plus', () => openTaskDraft(column, position));
  add.dataset.addTo = column;
  actions.append(add,
    iconButton('Take photo for ' + name, 'camera', () => capturePhoto(column, position)),
    iconButton('Choose photo for ' + name, 'image', () => choosePhoto(column, position)));
  return actions;
}

function createBoardColumns(board) {
  board.replaceChildren();
  const shelf = document.createElement('aside');
  shelf.className = 'buckets';
  for (const column of [...activeColumns, ...buckets]) {
    const section = document.createElement('section');
    section.dataset.dropColumn = column;
    const header = document.createElement('div');
    let toggle;
    if (buckets.includes(column)) {
      toggle = iconButton(label(column), column === 'icebox' ? 'archive' : 'done', () => {
        if (dragActive) return;
        openBucket = openBucket === column ? undefined : column;
        render(renderedState);
      });
      toggle.className = 'bucket';
      toggle.textContent = label(column);
      header.className = 'bucket-heading';
      header.dataset.dropColumn = column;
      header.append(toggle, columnActions(column, 'top'));
      registerDropTarget(header);
      section.className = 'bucket-contents';
      section.setAttribute('aria-label', label(column) + ' cards');
      shelf.append(header, section);
    } else {
      section.className = 'lane';
      section.dataset.column = column;
      const heading = document.createElement('h2');
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = label(column);
      heading.append(badge);
      header.className = 'column-heading';
      header.append(heading, columnActions(column, 'top'));
      section.append(header);
      board.append(section);
    }
    registerDropTarget(section);
    const cards = document.createElement('div');
    cards.dataset.cardsFor = column;
    section.append(cards);
    columnViews.set(column, {cards, section, toggle, footer:columnActions(column, 'bottom')});
  }
  board.append(shelf);
}

function updateBoardCards() {
  const displayed = new Map(visible.filter(task => !buckets.includes(task.column) || task.column === openBucket)
    .map(task => [task.id, task]));
  for (const [id, view] of cardViews) {
    const task = displayed.get(id);
    if (task && task.photo === view.photo && task.imageURL === view.imageURL) continue;
    view.dispose();
    forgetPhotos(view.element);
    view.element.remove();
    cardViews.delete(id);
  }
  for (const [column, {cards, section, toggle, footer}] of columnViews) {
    if (toggle) {
      section.hidden = column !== openBucket;
      toggle.setAttribute('aria-expanded', String(!section.hidden));
    }
    const tasks = section.hidden ? [] : visible.filter(task => task.column === column);
    if (isBucket(column)) tasks.sort(bucketNewestFirst);
    const draft = newCards.get(column);
    const ordered = tasks.map(task => {
      let view = cardViews.get(task.id);
      if (!view) {
        view = makeCard(task);
        cardViews.set(task.id, view);
      }
      view.setTitle(task.title);
      view.setCrop(task);
      return view.element;
    });
    if (draft && !section.hidden) {
      if (draft.dataset.position === 'top') ordered.unshift(draft);
      else ordered.push(draft);
    }
    // Leave existing cards attached on sync, including their images, focus and drag handles.
    let next = cards.firstElementChild;
    for (const element of ordered) {
      if (element !== next) {
        if (cards.moveBefore && element.isConnected) cards.moveBefore(element, next);
        else cards.insertBefore(element, next);
      }
      next = element.nextElementSibling;
    }
    if (tasks.length && !footer.isConnected) section.append(footer);
    else if (!tasks.length) footer.remove();
  }
}

function render(state) {
  if (!db) return;
  if (dragActive) {
    deferredRender = state;
    return;
  }
  renderedState = state;
  boardTasks = state.pending.reduce((board, op) => {
    if (['undo', 'redo'].includes(op.kind)) return board;
    try { return apply(board, op); } catch { return board; }
  }, state.board);
  // Keep the slot collapsed until this board snapshot includes the committed move.
  for (const [task, seq] of pendingNesting)
    if (state.seq >= seq) pendingNesting.delete(task);
  visible = boardTasks.filter(task => onBoard(task) && !pendingNesting.has(task.id));
  showStatus();
  if (captureOnly) return;
  const boardKey = JSON.stringify([openBucket, visible]);
  if (renderedBoard !== boardKey) {
    const board = $('board');
    const scrollLeft = board.scrollLeft;
    const focusedDraft = document.activeElement.matches('.new-card textarea') ? document.activeElement : null;
    if (!columnViews.size) createBoardColumns(board);
    updateBoardCards();
    renderedBoard = boardKey;
    board.scrollLeft = scrollLeft;
    if (focusedDraft?.isConnected) focusedDraft.focus({preventScroll: true});
    if (!positioned && state.seq >= 0) {
      const firstPopulated = activeColumns.find(column => visible.some(task => task.column === column));
      positioned = !!firstPopulated;
      if (!scrollLeft && firstPopulated && globalThis.matchMedia?.('(max-width: 700px)')?.matches) {
        const lane = board.querySelector('[data-column=' + firstPopulated + ']');
        const inset = parseFloat(getComputedStyle(board).paddingLeft);
        board.scrollLeft = lane.getBoundingClientRect().left - board.getBoundingClientRect().left - inset;
      }
    }
  }
}

let localWrites = 0;
async function queue(operations, photo) {
  if (!db) return false;
  localWrites++;
  try {
    const pending = operations.map(op => ({...op, id: crypto.randomUUID()}));
    if (!pending.every(valid)) throw new Error('Invalid task edit');
    const next = await transact(db, state => ({
      ...state, pending: [...state.pending, ...pending]
    }), photo);
    localError = '';
    render(next);
    channel?.postMessage('change');
    sync();
    return true;
  } catch {
    localError = 'Could not save on this device. Reload and try again.';
    showStatus();
    return false;
  } finally {
    localWrites--;
  }
}

// A newly created or offline card may open its legacy editor. Deliver dropped
// page images from the board too, even if the full editor never opens.
async function deliverPageImageBatch({page, ids}, stillOpen) {
  const pending = new Map((await readOps(page)).map(op => [op.id, op]));
  for (const id of ids) {
    const op = pending.get(id);
    if (!op) continue; // The page editor may already have delivered it.
    if (!stillOpen()) return false;
    const blob = op.kind === 'attachPhoto' ? await readPagePhoto(op.block) : null;
    if (!stillOpen()) return false;
    if (op.kind === 'attachPhoto' && !blob) throw new Error('The pending page photo is missing.');
    const response = blob
      ? await syncRequest(api + 'pages/' + op.block + '/photo?snapshot=1', {method:'PUT', body:blob})
      : await syncRequest(api + 'pages/' + page + '/ops', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(op)});
    if (!response || !stillOpen()) return false;
    const snapshot = await response.json();
    if (!stillOpen()) return false;
    await cachePage(snapshot);
    await forgetOp(page, op.id);
    refreshRequested = true;
  }
  if (!stillOpen()) return false;
  await forgetBoardImageBatch(ids);
  return true;
}

async function syncDroppedPageImages(stillOpen) {
  let error;
  for (const batch of await boardImageBatches()) {
    try {
      if (!await deliverPageImageBatch(batch, stillOpen)) break;
    } catch (cause) {
      // A deleted parent or conflicting photo must not strand later batches.
      error = cause;
    }
  }
  return error;
}

async function sync() {
  if (!db) return;
  const connection = db;
  const stillOpen = () => db === connection;
  if (syncing) {
    refreshRequested = true;
    return;
  }
  syncing = true;
  try {
    do {
      refreshRequested = false;
      const state = await transact(db);
      if (!stillOpen()) return;
      const pending = [];
      let size = 0;
      const retries = (state.conflicts || []).map(item => item.op).filter(valid);
      const outstanding = [...new Map([...state.pending, ...retries].map(op => [op.id,op])).values()];
      for (const operation of outstanding.slice(0, 25)) {
        size += JSON.stringify(operation).length + 1;
        if (size > 400_000) break;
        pending.push(operation);
      }
      for (const op of pending) {
        if (op.kind === 'create' && op.photo && !await uploadPhoto(db, op.photo)) return;
      }
      const response = await syncRequest(api + 'sync', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        // A pre-upgrade cache can have the latest sequence but no shelf metadata.
        body: JSON.stringify({cursor: state.board.some(task =>
          onBoard(task) && isBucket(task.column) && !Number.isSafeInteger(task.bucketEntry)) ? -1 : state.seq, pending})
      });
      if (!response?.headers.get('content-type')?.includes('application/json')) return;
      const result = await response.json().catch(() => null);
      if (!result || !stillOpen()) return;
      const sent = new Map(pending.map(op => [op.id, op]));
      const next = await transact(db, latest => {
        if (!stillOpen()) return latest;
        const conflicts = result.rejected.filter(item => sent.has(item.id))
          .map(item => ({reason: item.reason, op: sent.get(item.id)}));
        return {
          seq: Math.max(result.seq, latest.seq),
          recovering: result.recovering || 0,
          board: result.seq >= latest.seq && result.board ? result.board : latest.board,
          pending: latest.pending.filter(op => !sent.has(op.id)),
          conflicts: [...(latest.conflicts || []).filter(item => !sent.has(item.op.id)), ...conflicts]
        };
      });
      const imageError = !next.pending.length && await syncDroppedPageImages(stillOpen);
      void syncReplica(stillOpen, db, next).then(() => {
        if (stillOpen() && replicaError) {
          replicaError = undefined;
          showStatus();
        }
      }).catch(error => {
        if (stillOpen()) {
          replicaError = 'Background download incomplete. ' + error.message;
          showStatus();
        }
      });
      syncError = imageError ? {message:'A nested image remains saved on this device. ' + imageError.message} : undefined;
      if (next.seq !== state.seq || pending.length) render(next);
      else showStatus();
      if (next.seq !== state.seq || pending.length) channel?.postMessage('change');
      if (next.pending.length) refreshRequested = true;
    } while (refreshRequested);
  } catch (error) {
    syncError = {message: 'This device needs attention. ' + error.message, detail: String(error)};
    showStatus();
  } finally {
    syncing = false;
    // An online event or new edit can arrive while a failing request is unwinding.
    if (refreshRequested && stillOpen()) queueMicrotask(sync);
  }
}

function dismissKeyboard() {
  if (document.activeElement?.matches('textarea, input, [contenteditable]')) document.activeElement.blur();
}

let panStart;
$('board').addEventListener('touchstart', event => {
  panStart = event.touches.length === 1 && !event.target.closest('textarea') ? event.touches[0] : null;
}, {passive: true});
$('board').addEventListener('touchmove', event => {
  if (!panStart || !event.touches.length) return;
  const dx = Math.abs(event.touches[0].clientX - panStart.clientX);
  const dy = Math.abs(event.touches[0].clientY - panStart.clientY);
  if (dx > 12 && dx > dy) {
    dismissKeyboard();
    panStart = null;
  }
}, {passive: true});

function move(task, column, beforeTask = null) {
  dismissKeyboard();
  return queue([{kind: 'move', task, column, beforeTask}]);
}

async function finishDrop(task, target) {
  pendingNesting.set(task, Infinity);
  render(renderedState);
  const request = submitPageOperation(task, {kind:'move', block:task, parent:target.inside,
    before:null, fromParent:null}, ({boardSeq}) => {
    if (pendingNesting.has(task)) pendingNesting.set(task, boardSeq);
  });
  nestingRequests.add(request);
  try {
    if (!await request) pendingNesting.delete(task);
  } catch(error) {
    pendingNesting.delete(task);
    localError = navigator.onLine ? error.message : 'Reconnect to move a card inside another page.';
  } finally {
    nestingRequests.delete(request);
    render(deferredRender ?? renderedState);
  }
}

async function submitPageOperation(page, operation, onCommitted) {
  const op = {...operation, id:crypto.randomUUID()};

  const response = await fetch(api + 'pages/' + page + '/ops', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(op),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Could not move this page.');
  onCommitted?.(result);
  await sync();
  return true;
}

async function openCardPage(task, trigger) {
  let legacy = renderedState.pending.some(op => op.kind === 'create' && op.task === task.id);
  if (!legacy && !navigator.onLine) {
    const cached = await new Promise((resolve, reject) => {
      const request = db.transaction('state').objectStore('state').get('owner-page:' + task.id);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    legacy = !cached;
  }
  if (!db) return;
  return blockModal.open('/todos/b/' + task.id, {legacy, trigger});
}

function showEditorStatus(message = '') {
  const status = $('editor-status');
  status.textContent = message;
  status.hidden = !message;
}

const coverDragType = 'application/x-todos-page-cover';
let coverSession;
let notesEditor;

function showLegacyPhoto(session, move) {
  if (session !== coverSession) return;
  const cover = $('editor-photo');
  // Keep the decoded image and its object URL when moving or undoing offline.
  const image = session.image ||= photoImage(db, session.photo, '', {eager:true});
  const task = boardTasks.find(task => task.id === editing.id) || editing;
  if (move) {
    bindImage(image, {id:task.id, crop:session.bodyCrop || task.crop, migrate:true,
      save:async (crop, before, onlyIfUnset) => {
        // Deliver after the pending demotion, even if the legacy editor closes offline.
        const op = {id:crypto.randomUUID(), kind:'crop', block:move.block, crop, before, onlyIfUnset,
          created:Math.max(Date.now(), (session.lastCropTime || move.created) + 1)};
        await saveCoverOperation(task.id, op);
        session.bodyCrop = crop;
        session.lastCropTime = op.created;
        void sync();
        return true;
      }});
  } else bindBoardPhoto(image, task);
  image.remove();
  notesEditor.showCover(null, 0);
  cover.replaceChildren();
  session.move = move;
  cover.hidden = !!move;
  if (!move) {
    cover.append(image);
    return;
  }
  const node = document.createElement('figure');
  node.className = 'legacy-body-photo';
  node.tabIndex = -1;
  node.contentEditable = 'false';
  const undo = document.createElement('button');
  undo.type = 'button';
  undo.textContent = 'Undo photo move';
  undo.onclick = () => changeCover(session, null);
  node.append(image, undo);
  notesEditor.showCover(node, move.beforeIndex);
}

async function changeCover(session, beforeIndex) {
  if (!session || !await session.ready || session !== coverSession || session.busy) return;
  if ((beforeIndex === null) !== Boolean(session.move)) return;
  session.busy = true;
  try {
    if (!await saveEditor() || session !== coverSession) return;
    const previous = session.move;
    const op = beforeIndex === null
      ? {kind:'undo', moveId:previous.id}
      : {kind:'demoteCover', parent:editing.id, block:crypto.randomUUID(), beforeIndex};
    Object.assign(op, {id:crypto.randomUUID(), created:Math.max(Date.now(), (previous?.created || 0) + 1)});
    await saveCoverOperation(editing.id, op, previous?.id, previous?.created);
    showLegacyPhoto(session, beforeIndex === null ? null : op);
    if (session === coverSession && $('editor').open) {
      const target = beforeIndex === null ? $('editor-photo') : $('notes').querySelector('.legacy-body-photo');
      target?.focus({preventScroll:true});
    }
    void sync();
  } catch {
    if (session === coverSession) showEditorStatus('Could not save the photo move. Try again.');
  } finally {
    session.busy = false;
  }
}

const legacyCover = $('editor-photo');
legacyCover.tabIndex = 0;
legacyCover.draggable = true;
legacyCover.setAttribute('aria-label', 'Cover photo. Press Tab or drag into the notes to move it.');
legacyCover.ondragstart = event => {
  if (!coverSession || coverSession.move) return;
  event.dataTransfer.setData(coverDragType, editing.id);
  event.dataTransfer.effectAllowed = 'move';
};
function clearCoverDrop() {
  $('notes').querySelector('[data-cover-before]')?.removeAttribute('data-cover-before');
  $('notes').removeAttribute('data-cover-end');
}
legacyCover.ondragend = clearCoverDrop;
$('notes').addEventListener('dragleave', event => {
  if (!$('notes').contains(event.relatedTarget)) clearCoverDrop();
});
for (const type of ['dragover','drop']) $('notes').addEventListener(type, event => {
  if (!coverSession || coverSession.move || !event.dataTransfer.types.includes(coverDragType)) return;
  event.preventDefault();
  event.stopPropagation();
  clearCoverDrop();
  const slot = notesEditor.coverSlot(event.clientY);
  if (type === 'drop') {
    if (event.dataTransfer.getData(coverDragType) === editing.id) void changeCover(coverSession, slot.index);
  } else {
    event.dataTransfer.dropEffect = 'move';
    if (slot.item) slot.item.setAttribute('data-cover-before', '');
    else $('notes').setAttribute('data-cover-end', '');
  }
}, true);
$('editor').addEventListener('keydown', event => {
  if (coverSession?.move && !event.isComposing && !event.shiftKey && !event.altKey &&
      (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z' &&
      event.target.closest('.legacy-body-photo')) {
    event.preventDefault();
    void changeCover(coverSession, null);
    return;
  }
  if (!coverSession || coverSession.move || event.isComposing || event.shiftKey || event.ctrlKey || event.metaKey ||
      event.altKey || event.key !== 'Tab' || event.defaultPrevented) return;
  if (event.target !== legacyCover && (event.target !== $('edit-title') || $('edit-title').textContent.trim())) return;
  event.preventDefault();
  void changeCover(coverSession, 0);
});

function openTask(task) {
  forgetPhotos($('notes'));
  notesEditor?.destroy();
  notesEditor = createNotesEditor($('notes'), $('editor'), scheduleEditorSave);
  editing = {...task};
  $('edit-title').textContent = task.title;
  $('edit-title').setAttribute('aria-required', String(!task.photo));
  notesEditor.load(task.notes);
  const photo = $('editor-photo');
  forgetPhotos(photo);
  photo.replaceChildren();
  photo.hidden = !task.photo;
  coverSession = null;
  if (task.photo) {
    const session = coverSession = {photo:task.photo, busy:false, move:null};
    showLegacyPhoto(session, null);
    session.ready = readOps(task.id).then(ops => {
      if (session !== coverSession) return false;
      const last = ops.filter(op => op.kind === 'demoteCover' || (op.kind === 'undo' && op.moveId))
        .sort((a, b) => a.created - b.created).at(-1);
      if (last?.kind === 'demoteCover') {
        const latest = ops.filter(op => op.kind === 'crop' && op.block === last.block)
          .sort((a, b) => b.created - a.created)[0];
        session.bodyCrop = latest?.crop;
        session.lastCropTime = latest?.created;
        showLegacyPhoto(session, last);
      }
      return true;
    }).catch(() => {
      if (session === coverSession) showEditorStatus('Could not read pending photo moves.');
      return false;
    });
  }
  $('column').value = task.column;
  $('task-actions').open = false;
  showEditorStatus();
  $('editor').showModal();
  $('editor').focus({preventScroll: true});
  $('editor').scrollTop = 0;
}

// Android can refocus the contenteditable and scroll its dialog during app resume.
const taskDialog = $('editor');
let suspendedPosition;
let restoringPosition;
let restoreTimer;
function stopRestoringPosition() {
  clearTimeout(restoreTimer);
  restoringPosition = undefined;
}
function rememberEditorPosition() {
  if (!taskDialog.open || suspendedPosition) return;
  suspendedPosition = restoringPosition || {task: editing.id, top: taskDialog.scrollTop};
  stopRestoringPosition();
  try { history.replaceState({...history.state, todoEditor: suspendedPosition}, ''); } catch {}
}
function applyEditorPosition() {
  if (taskDialog.open && restoringPosition?.task === editing.id)
    taskDialog.scrollTop = restoringPosition.top;
}
function resumeEditorPosition() {
  if (document.hidden || !suspendedPosition) return;
  restoringPosition = suspendedPosition;
  suspendedPosition = undefined;
  applyEditorPosition();
  requestAnimationFrame(() => requestAnimationFrame(applyEditorPosition));
  restoreTimer = setTimeout(stopRestoringPosition, 700);
}
for (const event of ['pointerdown', 'touchstart', 'wheel', 'keydown'])
  taskDialog.addEventListener(event, stopRestoringPosition, {passive: true});
window.visualViewport?.addEventListener('resize', () => {
  if (restoringPosition) requestAnimationFrame(applyEditorPosition);
});
window.addEventListener('blur', rememberEditorPosition);
window.addEventListener('pagehide', rememberEditorPosition);
window.addEventListener('focus', resumeEditorPosition);
window.addEventListener('pageshow', resumeEditorPosition);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    rememberEditorPosition();
    if (taskDialog.open && editorDirty()) saveEditor();
  } else resumeEditorPosition();
});
taskDialog.addEventListener('close', () => {
  stopRestoringPosition();
  suspendedPosition = undefined;
  if (history.state?.todoEditor) {
    const state = {...history.state};
    delete state.todoEditor;
    history.replaceState(state, '');
  }
});

function editorValues() {
  return {
    title: $('edit-title').innerText.replace(/\s*\n\s*/g, ' ').trim(),
    notes: notesEditor.value(),
    column: $('column').value
  };
}

function saveEditor() {
  clearTimeout(editorSaveTimer);
  editorSave = editorSave.then(async () => {
    const {title, notes, column} = editorValues();
    if ((!title && !editing.photo) || title.length > 500 || notes.length > 8000) {
      showEditorStatus(!title && !editing.photo ? 'Enter a title.' : title.length > 500
        ? 'Keep the title to 500 characters.' : 'Keep the body to 8,000 characters.');
      return false;
    }
    const input = {title, notes};
    const keys = Object.keys(input).filter(key => input[key] !== editing[key]);
    const operations = [];
    if (keys.length) operations.push({
      kind: 'edit', task: editing.id,
      fields: Object.fromEntries(keys.map(key => [key, input[key]])),
      before: Object.fromEntries(keys.map(key => [key, editing[key]]))
    });
    if (column !== editing.column) operations.push({kind: 'move', task: editing.id, column, beforeTask: null});
    if (operations.length && !await queue(operations)) {
      showEditorStatus('Could not save. Try again before closing.');
      return false;
    }
    Object.assign(editing, input, {column});
    showEditorStatus();
    return true;
  });
  return editorSave;
}

function editorDirty() {
  return Object.entries(editorValues()).some(([key, value]) => value !== editing[key]);
}

async function closeEditor({deleteTask = false} = {}) {
  if (!taskDialog.open) return true;
  if (editorClosing) return false;
  editorClosing = true;
  try {
    do {
      if (!await saveEditor()) return;
    } while (editorDirty());
    clearTimeout(editorSaveTimer);
    if (deleteTask && !await queue([{kind: 'archive', task: editing.id, archived: true, before: false}])) {
      showEditorStatus('Could not delete. Try again.');
      return;
    }
    $('editor').close();
    // A native close event may arrive after the shared dialog has reopened for a different card.
    blockModal.legacyClosed();
    return true;
  } finally {
    editorClosing = false;
  }
}

function showHistoryStatus(message = '') {
  $('history-status').textContent = message;
  $('history-status').hidden = !message;
}

function historyTitle(title) {
  const result = document.createElement('div');
  result.className = 'history-title';
  for (const part of title.split(/(https?:\/\/[^\s<>]+)/g)) {
    if (!/^https?:/.test(part)) {
      result.append(part);
      continue;
    }
    try {
      const url = new URL(part);
      const link = document.createElement('a');
      link.className = 'history-url';
      link.href = url.href;
      link.textContent = url.hostname;
      link.title = part;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      result.append(link);
    } catch { result.append(part); }
  }
  return result;
}

async function loadHistory() {
  const older = $('older');
  if (historyRequest) return;
  const request = new AbortController();
  historyRequest = request;
  const initial = !historyBefore;
  const feed = $('history-feed');
  older.disabled = true;
  feed.setAttribute('aria-busy', 'true');
  $('history-loading').hidden = !initial;
  showHistoryStatus(initial ? 'Loading history…' : '');
  $('history-status').classList.toggle('history-loading-status', initial);
  try {
    const params = new URLSearchParams();
    if (historyTask) params.set('task', historyTask);
    if (historyBefore) params.set('before', historyBefore);
    let edits, more;
    const through = await readReplicaValue('history-through');
    if (through != null) {
      const records = await readEdits(Math.min(through, historyBefore ? historyBefore - 1 : through));
      edits = records.reverse().filter(({op, undo}) => !historyTask || (op.task === historyTask &&
        (op.kind !== 'move' || op.column !== undo?.column)));
      more = edits.length > 50;
      edits = edits.slice(0, 50);
    } else {
      const response = await fetch(api + 'history?' + params, {signal: request.signal});
      if (!response.ok) throw new Error('History unavailable');
      ({edits, more} = await response.json());
    }
    if (request.signal.aborted) return;
    showHistoryStatus();
    if (!edits.length && !historyBefore) showHistoryStatus('No synced edits yet.');
    const titles = new Map(boardTasks.map(task => [task.id, task.title]));
    for (const item of edits) {
      const date = new Date(item.date);
      const day = historyDate.format(date);
      if (day !== historyDay) {
        historyDay = day;
        const heading = document.createElement('h3');
        heading.textContent = day;
        historyList = document.createElement('ul');
        historyList.className = 'history-list';
        $('history-feed').append(heading, historyList);
      }
      const row = document.createElement('li');
      const title = item.op.title || item.op.fields?.title || titles.get(item.op.task) || 'Task';
      const editedFields = historyTask && item.op.kind === 'edit'
        ? Object.keys(item.op.fields).map(field => field === 'notes' ? 'body' : field).join(' and ')
        : '';
      const nested = item.op.kind === 'reparent' || (item.op.kind === 'archive' && item.op.pageProjection);
      const action = item.op.kind === 'recovery' ? 'Recovered offline edit' : {reparent: item.op.parent ? 'Moved into a card' : 'Moved to the board', move: 'Moved to ' + label(item.op.column), create: 'Added',
        edit: editedFields ? 'Edited ' + editedFields : 'Edited',
        archive: item.op.pageProjection
          ? (item.op.archived ? 'Moved into a card' : 'Moved to the board')
          : (item.op.archived ? 'Deleted' : 'Restored')}[item.op.kind];
      const glyph = document.createElement('span');
      glyph.className = 'history-glyph';
      glyph.dataset.kind = item.op.kind;
      glyph.setAttribute('aria-hidden', 'true');
      glyph.textContent = {reparent: '↗', move: '↗', create: '+', edit: '✎', archive: '−'}[item.op.kind];
      const details = document.createElement('div');
      const meta = document.createElement('div');
      meta.className = 'history-meta';
      const time = document.createElement('time');
      time.dateTime = date.toISOString();
      time.textContent = historyTime.format(date);
      meta.append(action + ' ·', time);
      if (historyTask) {
        details.className = 'history-title';
        details.textContent = action;
        meta.replaceChildren(time);
      } else {
        details.append(historyTitle(title));
      }
      details.append(meta);
      if (item.op.recovery) {
        const audit = document.createElement('details');
        const summary = document.createElement('summary'); summary.textContent = 'Offline edit details';
        const explanation = document.createElement('p'); explanation.textContent = item.op.recovery.summary;
        const source = document.createElement('pre'); source.style.whiteSpace='pre-wrap';
        source.textContent = JSON.stringify(item.op.recovery, null, 2);
        audit.append(summary, explanation, source); details.append(audit);
      }
      const actions = document.createElement('div');
      actions.className = 'history-actions';
      if (!historyTask && item.undo && !item.op.pageProjection) actions.append(iconButton('Undo this change', 'undo', async () => {
        if (await queue([item.undo])) $('timeline').close();
      }));
      if (!historyTask && item.op.moveId) actions.append(iconButton('Undo this move', 'undo', async () => {
        try {
          if (await submitPageOperation(item.op.page, {kind: 'undo', moveId: item.op.moveId})) $('timeline').close();
        } catch (error) {
          showHistoryStatus(error.message);
        }
      }));
      if (historyTask) actions.append(iconButton('View diff', 'diff', () => showVersion(item.seq, true)));
      if (historyTask) actions.append(iconButton('View version', 'eye', () => showVersion(item.seq)));
      else if (!nested && item.op.kind !== 'archive')
        actions.append(iconButton('View diff', 'diff', () => showVersion(item.seq, true, item.op.task)));
      else if (nested)
        actions.append(iconButton('Open card', 'eye', () => {
          $('timeline').close();
          void blockModal.open('/todos/b/' + item.op.task);
        }));
      row.append(glyph, details, actions);
      historyList.append(row);
    }
    historyBefore = edits.at(-1)?.seq ?? historyBefore;
    hasOlder = more;
    older.hidden = !more || !$('version').hidden;
  } catch {
    if (!request.signal.aborted) showHistoryStatus('History is unavailable. Reconnect and try again.');
  } finally {
    if (historyRequest === request) {
      historyRequest = undefined;
      older.disabled = false;
      feed.removeAttribute('aria-busy');
      $('history-loading').hidden = true;
      $('history-status').classList.remove('history-loading-status');
    }
  }
}

function taskStatus(task) {
  return task && !onBoard(task) ? 'Off board' : label(task?.column);
}

function appendDiffText(element, parts, side) {
  const before = side === 'Before';
  for (const part of parts) {
    if (before ? part.added : part.removed) continue;
    if (part.added || part.removed) {
      const highlight = document.createElement(before ? 'del' : 'ins');
      highlight.textContent = part.value;
      element.append(highlight);
    } else {
      element.append(part.value);
    }
  }
}

function showTaskDiff(preview, before, after) {
  const fields = [
    ['Title', before?.title, after.title],
    ['Body', before?.notes ?? '', after.notes ?? ''],
    ['Status', taskStatus(before), taskStatus(after)]
  ];
  for (const [label, previous, current] of fields) {
    if (previous === current) continue;
    const heading = document.createElement('h3');
    heading.textContent = label;
    const change = document.createElement('dl');
    change.className = 'history-diff';
    const oldText = previous ?? '';
    const newText = current ?? '';
    const parts = diffWordsWithSpace(oldText, newText, {maxEditLength: 1000})
      ?? diffLines(oldText, newText, {maxEditLength: 1000})
      ?? [{removed: true, value: oldText}, {added: true, value: newText}];
    for (const [name, value] of [['Before', previous], ['After', current]]) {
      const term = document.createElement('dt');
      term.textContent = name;
      const text = document.createElement('dd');
      if (value) appendDiffText(text, parts, name);
      else text.textContent = label === 'Body' ? 'No body text' : '—';
      change.append(term, text);
    }
    preview.append(heading, change);
  }
  if (fields.every(([, previous, current]) => previous === current)) {
    const message = document.createElement('p');
    message.textContent = 'No changes to title, body, or status.';
    preview.append(message);
  }
}

async function showVersion(seq, diff = false, taskId = historyTask) {
  const preview = $('version');
  versionRequest?.abort();
  const request = new AbortController();
  versionRequest = request;
  const trigger = document.activeElement;
  const loadVersion = async version => {
    if ((await readReplicaValue('history-through') ?? -1) >= version) {
      return (await readEdits(version)).reduce((board, {op}) =>
        !taskId || op.task === taskId ? apply(board, op) : board, []);
    }
    const params = new URLSearchParams({seq: version});
    if (taskId) params.set('task', taskId);
    const response = await fetch(api + 'version?' + params, {signal: request.signal});
    if (!response.ok) throw new Error('Version unavailable');
    const {board} = await response.json();
    return board;
  };
  showHistoryStatus();
  try {
    const [board, previous] = await Promise.all([
      loadVersion(seq),
      diff ? loadVersion(seq - 1) : []
    ]);
    if (request.signal.aborted) return;
    const back = iconButton('Back to history', 'back', () => {
      preview.hidden = true;
      $('history-feed').hidden = false;
      $('older').hidden = !hasOlder;
      trigger?.focus();
    });
    preview.replaceChildren(back);
    if (taskId && !board[0]) throw new Error('Version unavailable');
    if (diff) {
      showTaskDiff(preview, previous[0], board[0]);
    } else if (taskId) {
      const task = board[0];
      const title = document.createElement('h3');
      title.textContent = task.title;
      const status = document.createElement('p');
      status.textContent = taskStatus(task);
      const body = document.createElement('div');
      body.className = 'history-task-body';
      body.textContent = task.notes || 'No body text';
      preview.append(title, status, body);
    }
    $('history-feed').hidden = true;
    $('older').hidden = true;
    preview.hidden = false;
    back.focus();
  } catch {
    if (!request.signal.aborted) showHistoryStatus(diff ? 'Diff unavailable.' : 'Version unavailable.');
  }
}
for (const column of [...activeColumns, ...buckets]) $('column').add(new Option(label(column), column));
const photoPicker = $('photo-picker');
const cameraDialog = $('camera-dialog');
let libraryTarget;
let photoSaving = false;
function choosePhoto(column, position) {
  if (!db || photoSaving) return;
  libraryTarget = {column, position, connection: db};
  photoPicker.click();
}
async function capturePhoto(column, position) {
  if (!db || photoSaving || cameraDialog.open) return;
  const target = {column, position, connection: db};
  const file = await takePhoto(cameraDialog);
  if (file) await savePhoto(file, target);
}
$('photo-action').onclick = () => choosePhoto('backlog', 'top');
$('camera-action').onclick = () => capturePhoto('backlog', 'top');
photoPicker.oncancel = () => { libraryTarget = undefined; };
photoPicker.onchange = () => {
  const file = photoPicker.files[0];
  const target = libraryTarget;
  libraryTarget = undefined;
  photoPicker.value = '';
  if (file && target) void savePhoto(file, target);
};
// File drops and clipboard images share the board's placement and durable queue.
async function insertBoardImages(files, {column, beforeTask = null, inside = null, prepend = false}) {
  const connection = db;
  if (!db || captureOnly || !files.length) return false;
  localWrites++;
  try {
    const images = [];
    for (const file of files) images.push({id:crypto.randomUUID(), blob:await preparePhoto(file)});
    if (db !== connection) return false;
    if (inside) {
      const parent = visible.find(task => task.id === inside);
      if (!parent) throw new Error('The destination card moved. Drop the image again.');
      await savePageImages(inside, images);
      void sync();
      await openCardPage(parent);
      return true;
    }
    const ops = images.map(image => ({kind:'create', task:crypto.randomUUID(), title:'', notes:'',
      photo:image.id, column, beforeTask, prepend}));
    if (prepend && !beforeTask) ops.reverse();
    return await queue(ops, images);
  } catch (error) {
    localError = 'Could not add the image. ' + error.message;
    showStatus();
    return false;
  } finally {
    localWrites--;
  }
}

const boardElement = $('board');
let externalDrag = null;
// Web browsers may drag an image as HTML/URL without providing its bytes.
// Protected dragover data reveals formats only. Inspect the payload on drop.
function externalImageURL(transfer) {
  const html = transfer.getData('text/html');
  const uri = transfer.getData('text/uri-list').split(/\r?\n/).find(line => line && !line.startsWith('#'));
  // Parse into an inert template so unrelated markup never loads resources.
  const template = document.createElement('template');
  template.innerHTML = html;
  const source = template.content.querySelector('img[src]')?.getAttribute('src');
  const value = source || (/\.(?:png|jpe?g|gif|webp|avif|bmp|svg)(?:$|[?#])/i.test(uri || '') && uri);
  if (!value) return;
  try {
    const url = new URL(value, uri || undefined);
    if (['http:', 'https:'].includes(url.protocol) || /^data:image\//i.test(value)) return url.href;
  } catch {}
}
async function insertLinkedImage(url, target) {
  const connection = db;
  try {
    const res = await fetch(url, {credentials:'omit', referrerPolicy:'no-referrer', signal:AbortSignal.timeout(15000)});
    if (!res.ok || !res.headers.get('Content-Type')?.toLowerCase().startsWith('image/')) throw Error();
    const image = await res.blob();
    if (db === connection && connection) await insertBoardImages([image], target);
  } catch {
    if (db !== connection || !connection) return;
    if (!validImageURL(url)) {
      localError = 'Could not read the image. Drop its file or paste the image itself.';
      showStatus();
      return;
    }
    // Keep shared pages link-only: opening them should never contact the image host.
    const title = 'Linked image from ' + new URL(url).hostname;
    const text = 'Original image (online): ' + url;
    const {inside, column, beforeTask, prepend} = target;
    if (!inside) {
      await queue([{kind:'create', task:crypto.randomUUID(), title, notes:text, imageURL:url,
        column, beforeTask, prepend}]);
      return;
    }
    try {
      const parent = visible.find(task => task.id === inside);
      if (!parent) throw new Error('The destination card moved.');
      await savePageImages(inside, [{id:crypto.randomUUID(), linkText:text}]);
      void sync();
      await openCardPage(parent);
    } catch (error) {
      localError = 'Could not save the image link. ' + error.message;
      showStatus();
    }
  }
}
function imageTransfer(transfer) {
  if (!transfer) return false;
  // Protected file drags may expose only the Files format until drop.
  if (!transfer.items.length && [...transfer.types].includes('Files')) return true;
  return [...transfer.items].some(item => item.kind === 'file'
    ? !item.type || item.type.startsWith('image/')
    : item.type === 'text/html' || item.type === 'text/uri-list');
}
function clearFileDrop() {
  if (!externalDrag) return;
  cancelAnimationFrame(externalDrag.frame);
  externalDrag = null;
  showDrop(null);
}
function drawFileDrop(now) {
  const drag = externalDrag;
  if (!drag) return;
  const rect = boardElement.getBoundingClientRect();
  const elapsed = Math.min(32, now - drag.previous) / 1000;
  drag.previous = now;
  boardElement.scrollLeft += edgeSpeed(drag.x, Math.max(0,rect.left), Math.min(innerWidth,rect.right)) * elapsed;
  window.scrollBy(0, edgeSpeed(drag.y, 0, innerHeight) * elapsed);
  showDrop(boardDropTarget(drag.x, drag.y, null));
  drag.frame = requestAnimationFrame(drawFileDrop);
}
boardElement.addEventListener('dragenter', event => {
  if (!desktopDrag && !touchDrag && db && imageTransfer(event.dataTransfer))
    event.preventDefault();
});
boardElement.addEventListener('dragover', event => {
  if (desktopDrag || touchDrag || !imageTransfer(event.dataTransfer) || !db) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  if (!externalDrag) {
    externalDrag = {previous:performance.now()};
    externalDrag.frame = requestAnimationFrame(drawFileDrop);
  }
  externalDrag.x = event.clientX;
  externalDrag.y = event.clientY;
  showDrop(boardDropTarget(event.clientX, event.clientY, null));
});
boardElement.addEventListener('dragleave', event => {
  if (!boardElement.contains(event.relatedTarget)) clearFileDrop();
});
boardElement.addEventListener('drop', event => {
  if (desktopDrag || touchDrag) return;
  const files = [...event.dataTransfer.files].filter(file => file.type.startsWith('image/') ||
    (!file.type && /\.(png|jpe?g|gif|webp|avif|bmp|svg|ico)$/i.test(file.name)));
  const target = boardDropTarget(event.clientX, event.clientY, null);
  clearFileDrop();
  if (files.length) {
    event.preventDefault();
    if (target) void insertBoardImages(files, target);
    return;
  }
  const url = externalImageURL(event.dataTransfer);
  if (!url) return;
  event.preventDefault();
  if (target) void insertLinkedImage(url, target);
});
window.addEventListener('dragend', clearFileDrop);

async function savePhoto(file, {column, position, connection}) {
  if (photoSaving || db !== connection) return;
  photoSaving = true;
  const draftTitle = captureOnly ? $('title').value : '';
  try {
    const photo = {id: crypto.randomUUID(), blob: await preparePhoto(file)};
    if (db !== connection) return;
    const op = {kind: 'create', task: crypto.randomUUID(), title: draftTitle.trim(),
      notes: captureOnly ? sharedNotes : '', column, prepend: position === 'top', photo: photo.id};
    if (await queue([op], photo) && captureOnly && $('title').value === draftTitle) {
      $('title').value = '';
      captureTextChanged = false;
      sharedNotes = '';
      await clearShared();
    }
  } catch {
    localError = 'Could not save that photo. Try again.';
    showStatus();
  } finally {
    photoSaving = false;
  }
}
attachTitleDates($('title'));
attachTitleDates($('edit-title'));
installBoardImagePaste($('board'), {
  enabled: () => db && !captureOnly,
  cards: () => visible,
  insert: (files, target) => insertBoardImages(files, target),
});

let captureTextChanged = false;
$('title').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $('capture').requestSubmit();
  }
});
$('title').addEventListener('input', () => { captureTextChanged = true; });
$('capture').onsubmit = async event => {
  event.preventDefault();
  const title = $('title').value.trim();
  if (!title || !db) return;
  const submit = event.currentTarget.querySelector('button');
  submit.disabled = true;
  try {
    const task = crypto.randomUUID();
    if (await queue([{kind: 'create', task, title, notes: sharedNotes, column: 'backlog', prepend: true}])) {
      $('title').value = '';
      captureTextChanged = false;
      sharedNotes = '';
      await clearShared();
    }
  } finally { submit.disabled = false; }
};
$('edit-title').addEventListener('beforeinput', event => {
  if (['insertParagraph', 'insertLineBreak'].includes(event.inputType)) event.preventDefault();
});
function scheduleEditorSave() {
  clearTimeout(editorSaveTimer);
  editorSaveTimer = setTimeout(saveEditor, 700);
}
$('edit-title').addEventListener('input', event => {
  if (!event.isComposing) scheduleEditorSave();
});
$('edit-title').addEventListener('compositionend', scheduleEditorSave);
$('column').addEventListener('change', () => {
  $('editor').focus({preventScroll: true});
  scheduleEditorSave();
});
const taskActions = $('task-actions');
$('task-history').onclick = () => {
  taskActions.open = false;
  taskActions.querySelector('summary').focus();
  openHistory(editing);
};
$('delete-task').onclick = () => {
  taskActions.open = false;
  taskActions.querySelector('summary').focus();
  closeEditor({deleteTask: true});
};
$('editor').addEventListener('pointerdown', event => {
  if (!taskActions.contains(event.target)) taskActions.open = false;
});
function dismissEditor(event) {
  event.preventDefault();
  if (taskActions.open) {
    taskActions.open = false;
    taskActions.querySelector('summary').focus();
    return;
  }
  closeEditor();
}
$('editor').addEventListener('cancel', dismissEditor);
$('editor').addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && !notesEditor.isSuggesting()) {
    dismissEditor(event);
  }
}, {capture: true});
window.addEventListener('beforeunload', event => {
  if (!hasUnsavedForm()) return;
  event.preventDefault();
  event.returnValue = '';
});
function refreshURL() {
  const url = new URL(location.href);
  url.searchParams.set('refresh', Date.now());
  return url.href;
}

const searchDialog = $('card-search');
const searchInput = $('card-search-input');
const searchResults = $('card-search-results');
let restoreSearchEditor;
let searchIndex = [], editedAt = new Map(), selectedSearch = 0, searchGeneration = 0;

function renderSearch() {
  const results = searchCards(searchIndex, searchInput.value, editedAt);
  selectedSearch = Math.min(selectedSearch, Math.max(0, results.length - 1));
  searchResults.replaceChildren(...results.map(({card, excerpt}, index) => {
    const result = button(card.title, async () => {
      const viewer = document.querySelector('.todo-image-viewer[open]');
      searchDialog.close();
      const trigger = document.querySelector('[data-task="' + CSS.escape(card.id) + '"] .card-title');
      if (await openCardPage(card, trigger)) viewer?.close();
    });
    renderTitleDates(result, card.title);
    result.setAttribute('aria-current', String(index === selectedSearch));
    const detail = document.createElement('small');
    detail.textContent = excerpt || (card.parent ? 'Subpage' : label(card.column) || '');
    if (detail.textContent) result.append(detail);
    return result;
  }));
  if (!results.length) {
    const empty = document.createElement('p');
    empty.textContent = 'No matching cards';
    searchResults.append(empty);
  }
}

// Native dialogs remember the top-level iframe, but browsers vary in whether they
// restore the focused control and selection inside it.
function captureSearchEditor() {
  const frame = document.activeElement;
  if (frame?.tagName !== 'IFRAME') return;
  const doc = frame.contentDocument, field = doc?.activeElement;
  if (!field) return;
  const selection = doc.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
  const backwards = range && (selection.anchorNode !== range.startContainer ||
    selection.anchorOffset !== range.startOffset);
  return () => {
    if (!frame.isConnected || frame.contentDocument !== doc || !field.isConnected) return;
    field.focus({preventScroll:true});
    if (!range || !field.contains(range.commonAncestorContainer)) return;
    if (backwards) selection.setBaseAndExtent(range.endContainer, range.endOffset, range.startContainer, range.startOffset);
    else selection.setBaseAndExtent(range.startContainer, range.startOffset, range.endContainer, range.endOffset);
  };
}

async function openSearch() {
  if (!db || captureOnly || searchDialog.open) return;
  const generation = ++searchGeneration;
  const current = () => searchDialog.open && generation === searchGeneration;
  searchIndex = boardTasks.filter(card => onBoard(card) || card.parent).map(indexCard);
  editedAt = new Map();
  selectedSearch = 0;
  searchInput.value = '';
  restoreSearchEditor = captureSearchEditor();
  searchDialog.showModal();
  searchInput.focus();
  renderSearch();

  const cachedDates = async () => (await readEdits()).filter(({op}) =>
    op.kind === 'create' || op.kind === 'edit').map(({op, date}) => ({task: op.task, date}));
  const loadDates = async () => {
    try {
      const response = await fetch(api + 'history?lastEdited=1', {cache:'no-store', signal: AbortSignal.timeout(5000)});
      if (response.ok) return await response.json();
    } catch {}
    return cachedDates();
  };
  void loadDates().then(rows => {
    if (!current()) return;
    for (const {task, date} of rows) {
      const time = Date.parse(date);
      if (Number.isFinite(time) && time > (editedAt.get(task) || 0)) editedAt.set(task, time);
    }
    renderSearch();
  }).catch(() => {});
  const manifest = await readReplicaValue('pages').catch(() => null);
  if (!current() || !manifest) return;
  const known = new Set(searchIndex.map(card => card.id));
  const cached = await Promise.all(Object.keys(manifest).map(async id => {
    const page = await readPage(id);
    if (page?.role !== 'owner' || !page.page.parent) return;
    const history = await readReplicaValue('history:' + id);
    return {page, history};
  })).catch(() => []);
  if (!current()) return;
  for (const item of cached) {
    if (!item) continue;
    const {page, history} = item;
    const {id, text, parent} = page.page;
    const notes = page.blocks.filter(block => block.type !== 'page').map(block => block.text).join('\n');
    const card = indexCard({id, title:text || (page.photo ? 'Untitled photo' : 'Untitled'), parent, notes});
    if (known.has(id)) searchIndex = searchIndex.map(previous => previous.id === id ? card : previous);
    else searchIndex.push(card);
    for (const event of history?.events || []) {
      if (!['create', 'edit', 'text', 'split', 'join', 'delete', 'convert', 'check'].includes(event.kind)) continue;
      const time = Date.parse(event.date);
      if (Number.isFinite(time) && time > (editedAt.get(id) || 0)) editedAt.set(id, time);
    }
  }
  renderSearch();
}

$('search-action').onclick = () => {
  $('board-menu').close();
  void openSearch();
};
searchInput.oninput = () => {
  selectedSearch = 0;
  renderSearch();
};
searchInput.onkeydown = event => {
  if (event.isComposing) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    searchDialog.close();
    return;
  }
  const buttons = searchResults.querySelectorAll('button');
  if (!buttons.length) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    buttons[selectedSearch].click();
  } else if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
    event.preventDefault();
    selectedSearch = (selectedSearch + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
    buttons.forEach((button, index) => button.setAttribute('aria-current', String(index === selectedSearch)));
    buttons[selectedSearch].scrollIntoView({block:'nearest'});
  }
};
searchDialog.addEventListener('close', () => {
  if (searchDialog.open) return;
  restoreSearchEditor?.();
  restoreSearchEditor = undefined;
  searchIndex = [];
  editedAt.clear();
  searchResults.replaceChildren();
});

function positionMenu(menu, trigger) {
  const rect = trigger.getBoundingClientRect();
  const width = document.documentElement.clientWidth;
  menu.style.setProperty('--menu-top', rect.bottom + 'px');
  menu.style.setProperty('--menu-right', Math.max(8, width - rect.right) + 'px');
  menu.showModal();
  if (menu === $('card-menu')) {
    const bounds = menu.getBoundingClientRect();
    if (bounds.left < 8) menu.style.setProperty('--menu-right', (width - bounds.width - 8) + 'px');
    if (bounds.bottom > innerHeight)
      menu.style.setProperty('--menu-top', Math.max(0, rect.top - bounds.height - 8) + 'px');
  }
}

$('board-actions').onclick = event => positionMenu($('board-menu'), event.currentTarget);

function openCardMenu(task, trigger) {
  const menu = $('card-menu');
  trigger.setAttribute('aria-expanded', 'true');
  menu.addEventListener('close', () => trigger.setAttribute('aria-expanded', 'false'), {once:true});
  $('card-delete').onclick = async () => {
    menu.close();
    if (!navigator.onLine || renderedState.pending.some(op => op.kind === 'create' && op.task === task.id))
      return queue([{kind: 'archive', task: task.id, archived: true, before: false}]);
    try {
      localError = '';
      await submitPageOperation(task.id, {kind: 'archive', block: task.id});
    } catch (error) {
      localError = error.message;
    }
    showStatus();
  };
  positionMenu(menu, trigger);
}

$('refresh').onclick = () => location.replace(refreshURL());
function openHistory(task) {
  historyRequest?.abort();
  versionRequest?.abort();
  historyTask = task?.id;
  $('history-heading').textContent = task ? 'Card history' : 'Board activity';
  historyRequest = undefined;
  historyBefore = undefined;
  historyDay = undefined;
  hasOlder = false;
  $('version').hidden = true;
  $('history-feed').hidden = false;
  $('history-feed').replaceChildren();
  $('older').hidden = true;
  loadHistory();
  $('timeline').showModal();
  $('history-heading').tabIndex = -1;
  $('history-heading').focus({preventScroll:true});
  $('timeline').scrollTop = 0;
}
let undoingBoard = false;
async function changeBoardHistory(redo = false) {
  if (!db || undoingBoard) return;
  undoingBoard = true;
  const kind = redo ? 'redo' : 'undo';
  try {
    await Promise.all(nestingRequests);
    if (!navigator.onLine || renderedState.pending.length) {
      await queue([{kind}]);
      return;
    }
    const response = await syncRequest(api + 'history?' + kind + 'Candidate=1', {cache: 'no-store'});
    if (!response?.ok) throw new Error('Could not ' + kind + '. Try again.');
    const {move} = await response.json();
    if (move) {
      if (await submitPageOperation(move.page, {kind: redo ? 'redoMove' : 'undo', moveId:move.id})) {
        localError = '';
        showStatus();
      }
    } else await queue([{kind}]);
  } catch (error) {
    localError = error.message;
    showStatus();
  } finally {
    undoingBoard = false;
  }
}
$('board-undo').onclick = () => {
  $('board-menu').close();
  void changeBoardHistory();
};
$('board-redo').onclick = () => {
  $('board-menu').close();
  void changeBoardHistory(true);
};
$('history').onclick = () => {
  $('board-menu').close();
  openHistory();
};
$('timeline').addEventListener('close', () => versionRequest?.abort());
$('older').onclick = loadHistory;
$('close-history').onclick = () => $('timeline').close();
for (const dialog of [$('editor'), $('timeline'), $('board-menu'), $('card-menu'), searchDialog]) {
  const isBackdrop = event => {
    if (event.target !== dialog) return false;
    const {left, right, top, bottom} = dialog.getBoundingClientRect();
    return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom;
  };
  let startedOutside = false;
  dialog.addEventListener('pointerdown', event => { startedOutside = isBackdrop(event); });
  dialog.addEventListener('click', event => {
    if (startedOutside && isBackdrop(event)) {
      if (dialog.id === 'editor') closeEditor();
      else dialog.close();
    }
    startedOutside = false;
  });
}
document.addEventListener('keydown', event => {
  if (!event.defaultPrevented && !event.isComposing && event.metaKey && !event.ctrlKey && !event.shiftKey &&
      !event.altKey && event.key.toLowerCase() === 'k' && db && !captureOnly) {
    event.preventDefault();
    if (!event.repeat) void openSearch();
  }
}, {capture:true});
document.addEventListener('keydown', event => {
  const editingText = event.target.closest('input,textarea,select,[contenteditable]') &&
    (event.target !== $('title') || $('title').value !== '' || captureTextChanged);
  if (event.defaultPrevented || event.isComposing || editingText || document.querySelector('dialog[open]')) return;
  if (event.key.toLowerCase() === 'z' && (event.metaKey || event.ctrlKey) && !event.altKey && db) {
    event.preventDefault();
    if (!event.repeat) void changeBoardHistory(event.shiftKey);
  }
  if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey &&
      !event.target.closest('input,textarea,select,[contenteditable]')) {
    event.preventDefault();
    if (captureOnly) $('title').focus();
    else document.querySelector('[data-add-to="backlog"]')?.click();
  }
});
window.addEventListener('online', sync);
window.addEventListener('focus', sync);
document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
setInterval(() => { if (!document.hidden && navigator.onLine) sync(); }, 15000);
if (channel) channel.onmessage = async () => { if (db) render(await transact(db)); };

function hasUnsavedForm() {
  return !!(photoSaving || localWrites || $('title')?.value.trim() ||
    [...newCards.values()].some(card => card.querySelector('textarea')?.value.trim()) ||
    ($('editor')?.open && editorDirty()));
}
let sharedNotes = '';
const sharedKey = new URLSearchParams(location.search).get('share');
async function clearShared() {
  if (!sharedKey) return;
  const cache = await caches.open('todos-share-v1');
  await cache.delete('/todos/share-draft/' + encodeURIComponent(sharedKey));
  history.replaceState(null, '', '/todos/capture');
}
async function loadBoard() {
  if (boardOpening) return boardOpening;
  boardOpening = (async () => {
    db = await openLocal();
    const state = await transact(db);
    $('workspace').hidden = false;
    render(state);
    revealRestoredBoard($('board'));
    const url = new URL(location.href);
    const cardHistory = url.searchParams.get('card');
    if (url.searchParams.get('history') === '1' && /^[a-f0-9-]{36}$/i.test(cardHistory || '')) openHistory({id:cardHistory});
    const savedPosition = history.state?.todoEditor;
    if (!blockAt(url) && !captureOnly && Number.isFinite(savedPosition?.top)) {
      const task = visible.find(item => item.id === savedPosition.task);
      if (task) {
        openTask(task);
        suspendedPosition = savedPosition;
        resumeEditorPosition();
      }
    }
    $('capture').querySelector('button').disabled = false;
    if (captureOnly) {
      if (sharedKey) {
        const cache = await caches.open('todos-share-v1');
        const draft = await cache.match('/todos/share-draft/' + encodeURIComponent(sharedKey));
        if (draft) {
          const {title, text, url} = await draft.json();
          $('title').value = (title || text || url).slice(0, 500);
          sharedNotes = [text, url].filter(Boolean).join('\n').slice(0, 8000);
        }
      }
    }
    $('photo-action').disabled = false;
    $('camera-action').disabled = false;
    sync();
  })().catch(() => {
    boardOpening = undefined;
    $('workspace').hidden = false;
    localError = 'Local storage unavailable. Reload to retry.';
    showStatus();
  });
  return boardOpening;
}

const blockModal = createBlockModal({
  dialog: $('block-editor'),
  pageBoardDrop,
  showDrop,
  syncBoard: sync,
  showSearch: openSearch,
  showBoard() { void sync(); },
  openLegacy(id) {
    const task = visible.find(item => item.id === id);
    if (!task || !db) return false;
    openTask(task);
    return true;
  },
  closeLegacy: closeEditor
});

void watchForUpdates().catch(() => {});

const initialURL = new URL(location.href);
if (initialURL.searchParams.has('refresh')) {
  initialURL.searchParams.delete('refresh');
  history.replaceState(history.state, '', initialURL);
}
await loadBoard();
if (blockAt(initialURL)) blockModal.restore();

async function watchForUpdates() {
  if (!('serviceWorker' in navigator)) return;
  const service = navigator.serviceWorker;
  const requestRelease = () => service.controller?.postMessage('todos:check-release');
  let lastActivity = Date.now();
  const noteActivity = () => { lastActivity = Date.now(); };
  for (const type of ['keydown', 'pointerdown', 'wheel', 'input'])
    document.addEventListener(type, noteActivity, {capture: true, passive: true});
  let updatePending = false;
  function applyWhenIdle() {
    if (Date.now() - lastActivity < 5000 || document.hidden || libraryTarget || photoSaving || $('title')?.value || sharedNotes || hasUnsavedForm() || localWrites || editorClosing ||
        dragActive || touchDrag || document.querySelector('dialog[open]')) {
      setTimeout(applyWhenIdle, 1500);
      return;
    }
    location.reload();
  }
  service.addEventListener('message', event => {
    if (event.source !== service.controller || event.data?.type !== 'todos:release' ||
        event.data.release === document.documentElement.dataset.todosRelease || updatePending) return;
    updatePending = true;
    applyWhenIdle();
  });
  service.addEventListener('controllerchange', requestRelease);
  requestRelease();
  const registration = await navigator.serviceWorker.register('/todos/sw.js', {scope: '/todos', updateViaCache: 'none'});
  // The old, narrower scope takes precedence on /todos/. Retire it only after
  // the replacement can serve both spellings of the board URL offline.
  const worker = registration.installing || registration.waiting || registration.active;
  const retireOldScope = async () => {
    if (worker?.state !== 'activated') return;
    worker.removeEventListener('statechange', retireOldScope);
    const old = await navigator.serviceWorker.getRegistration('/todos/');
    if (old?.scope === new URL('/todos/', location.origin).href) await old.unregister();
  };
  worker?.addEventListener('statechange', retireOldScope);
  await retireOldScope();
  const check = () => {
    requestRelease();
    if (!document.hidden && navigator.onLine) registration.update().catch(() => {});
  };
  check();
  document.addEventListener('visibilitychange', check);
  window.addEventListener('online', check);
  setInterval(check, 60_000);
}

