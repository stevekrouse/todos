import { workspaceMarker } from '../demo/client-session.mjs';

export async function openLocal() {
  const marker = await workspaceMarker();
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('todos-' + marker, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('state');
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onblocked = () => reject(new Error('Local storage is blocked'));
    request.onerror = () => reject(request.error);
  });
}

export async function transact(db, update, photo) {
  // WebKit can reject Blob writes in private storage. Convert before opening
  // the transaction so the task and its JPEG still commit together.
  const photos = !photo ? [] : Array.isArray(photo) ? photo : [photo];
  const entries = await Promise.all(photos.map(async image => [image.id, await image.blob.arrayBuffer()]));
  return new Promise((resolve, reject) => {
    const tx = db.transaction('state', update ? 'readwrite' : 'readonly');
    const store = tx.objectStore('state');
    const request = store.get('board');
    let state;
    let failure;
    request.onsuccess = () => {
      state = request.result || {seq: -1, board: [], pending: [], conflicts: []};
      if (update) {
        try {
          state = update(state);
          store.put(state, 'board');
          for (const [id, bytes] of entries) store.put(bytes, 'photo:' + id);
        } catch (error) {
          failure = error;
          tx.abort();
        }
      }
    };
    tx.oncomplete = () => resolve(state);
    tx.onabort = () => reject(failure || tx.error || new Error('Local save failed'));
  });
}

export function readPhoto(db, id) {
  return new Promise((resolve, reject) => {
    const request = db.transaction('state').objectStore('state').get('photo:' + id);
    request.onsuccess = () => {
      const image = request.result;
      // Older installations already have cached JPEG Blobs under these keys.
      resolve(!image || image instanceof Blob ? image : new Blob([image], {type: 'image/jpeg'}));
    };
    request.onerror = () => reject(request.error);
  });
}

export async function cachePhoto(db, id, blob) {
  const bytes = await blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('state', 'readwrite');
    tx.objectStore('state').put(bytes, 'photo:' + id);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error);
  });
}
