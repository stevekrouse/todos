// openLocal selects this browser’s current workspace.
import { openLocal } from './local.mjs';
let database,
  paused = false,
  generation = 0;
export function closePageCache() {
  paused = true;
  generation++;
  const connection = database;
  database = undefined;
  connection?.then(
    (db) => db.close(),
    () => {},
  );
}
function db() {
  if (paused) throw new Error('The page cache is closed');
  return (database ||= openLocal().then((connection) => {
    connection.onversionchange = () => {
      connection.close();
      database = undefined;
    };
    return connection;
  }));
}
async function state(mode, run) {
  const epoch = generation,
    conn = await db();
  if (epoch !== generation || paused)
    throw new Error('The page cache is closed');
  return new Promise((resolve, reject) => {
    const tx = conn.transaction('state', mode);
    const result = run(tx.objectStore('state'));
    tx.oncomplete = () => resolve(result?.result);
    tx.onabort = tx.onerror = () =>
      reject(tx.error || new Error('Device storage unavailable'));
  });
}
const key = (page) => 'owner-page:' + page;
export async function readPage(id, { pageOnly = false } = {}) {
  const cached = await state('readonly', store => store.get(key(id)));
  if (cached?.page?.id === id) return cached;
  if (pageOnly) return;
  const parent = cached?.pageId || await state('readonly', store => store.get('owner-draft-parent:' + id));
  if (!parent) return;
  const snapshot = await state('readonly', store => store.get(key(parent)));
  if (!snapshot?.blocks) return;
  const block = snapshot.blocks.find(block => block.id === id);
  // A converted paragraph now opens a separate document. A draft may still
  // exist only in its parent's pending operation queue.
  if (block ? block.type !== 'page' : !cached) return snapshot;
}
export function cachePage(snapshot) {
  return state('readwrite', store => {
    const pageId = snapshot.page.id;
    const previous = store.get(key(pageId));
    previous.onsuccess = () => {
      if (previous.result?.page?.id === pageId && previous.result.revision > snapshot.revision) return;
      store.put(snapshot, key(pageId));
      store.delete('owner-draft-parent:' + pageId);
      for (const block of snapshot.blocks) {
        store.delete('owner-draft-parent:' + block.id);
        if (block.type !== 'page') {
          store.put({pageId, revision:snapshot.revision}, key(block.id));
          continue;
        }
        // Remove the previous block address, keeping a cached child document.
        const child = store.get(key(block.id));
        child.onsuccess = () => {
          if (child.result?.pageId) store.delete(key(block.id));
        };
      }
    };
  });
}
const prefix = (page) => 'owner-page-op:' + page + ':';
export const saveOp = (page, item) =>
  state('readwrite', store => {
    if (['create','split','demoteCover'].includes(item.kind))
      store.put(page, 'owner-draft-parent:' + (item.newBlock || item.block));
    store.put(item, prefix(page) + item.id);
  });
// A drop into a card uses the editor's normal offline queue. Commit the blocks,
// image bytes and upload operations together before opening their destination.
export async function savePageImages(page, images) {
  const bytes = await Promise.all(images.map(image => image.blob?.arrayBuffer()));
  await state('readwrite', store => {
    let created = Date.now();
    const ids = [];
    for (const [index, image] of images.entries()) {
      const block = image.id;
      const operations = image.linkText
        ? [{kind:'create', block, parent:page, type:'paragraph', text:image.linkText}]
        : [{kind:'create', block, parent:page, type:'photo', text:''}, {kind:'attachPhoto', block}];
      for (const data of operations) {
        const op = {...data, id:crypto.randomUUID(), created:created++};
        store.put(op, prefix(page) + op.id);
        ids.push(op.id);
      }
      store.put(page, 'owner-draft-parent:' + block);
      if (bytes[index]) store.put(bytes[index], 'owner-page-photo:' + block);
    }
    store.put({page, ids, created:created - ids.length}, 'board-image-batch:' + ids[0]);
  });
}
// Keep the move and its undo in one ordered delivery batch across reloads.
export const saveCoverOperation = (page, op, firstId = op.id, created = op.created) => state('readwrite', store => {
  store.put(op, prefix(page) + op.id);
  if (op.kind === 'demoteCover') store.put(page, 'owner-draft-parent:' + op.block);
  const ids = firstId === op.id ? [op.id] : [firstId, op.id];
  store.put({page, ids, created}, 'board-image-batch:' + firstId);
});
export const boardImageBatches = () => state('readonly', store =>
  store.getAll(IDBKeyRange.bound('board-image-batch:', 'board-image-batch:\uffff')))
  .then(batches => batches.sort((a, b) => (a.created || 0) - (b.created || 0)));
export const forgetBoardImageBatch = ids => state('readwrite', store => {
  const key = 'board-image-batch:' + ids[0];
  const existing = store.get(key);
  existing.onsuccess = () => {
    if (existing.result?.ids.length === ids.length) store.delete(key);
  };
});
export const forgetOp = (page, id) =>
  state('readwrite', (s) => s.delete(prefix(page) + id));
export const readOps = (page) =>
  state('readonly', (s) =>
    s.getAll(IDBKeyRange.bound(prefix(page), prefix(page) + '\uffff')),
  );

export const readReplicaValue = key => state('readonly', store => store.get('replica:' + key));
export const writeReplicaValue = (key, value) => state('readwrite', store => store.put(value, 'replica:' + key));
export const readPagePhoto = (id) =>
  state('readonly', (store) => store.get('owner-page-photo:' + id)).then(value => value instanceof ArrayBuffer ? new Blob([value], {type: 'image/jpeg'}) : value);
export const cachePagePhoto = async (id, blob) => {
  const bytes = await blob.arrayBuffer();
  return state('readwrite', (store) => store.put(bytes, 'owner-page-photo:' + id));
};

const editKey = seq => 'replica-edit:' + String(seq).padStart(16, '0');
export const storeEdits = edits => state('readwrite', store => {
  for (const edit of edits) store.put(edit, editKey(edit.seq));
});
export const readEdits = (through = Number.MAX_SAFE_INTEGER) => state('readonly', store =>
  store.getAll(IDBKeyRange.bound(editKey(0), editKey(through))));
export const forgetPage = id => state('readwrite', store => store.delete(key(id)));
