import {syncRequest} from './sync-request.mjs';
import {cachePhoto, readPhoto} from './local.mjs';

const photoURL = id => '/todos/api/photos/' + id;

export async function preparePhoto(file) {
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    let scale = Math.min(1, 1800 / Math.max(bitmap.width, bitmap.height));
    for (;;) {
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext('2d');
      context.fillStyle = 'white';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .85));
      if (!blob) throw new Error('Could not read this image.');
      if (blob.size <= 900_000) return blob;
      scale *= .75;
    }
  } finally { bitmap.close(); }
}

export async function uploadPhoto(db, id) {
  const blob = await readPhoto(db, id);
  if (!blob) throw new Error('The pending photo is missing on this device.');
  return syncRequest(photoURL(id), {method: 'PUT', body: blob});
}

// A touch preview clones the card's img and needs the URL until the card is removed.
const imageURLs = new WeakMap();
function displayBlob(image, blob) {
  const url = URL.createObjectURL(blob);
  imageURLs.set(image, url);
  image.src = url;
}

const loading = new WeakMap();
export function photoImage(db, id, className = '', {eager = false} = {}) {
  const image = document.createElement('img');
  image.alt = 'Task photo';
  image.draggable = false;
  image.className = className;
  loading.set(image, async () => {
    let blob = await readPhoto(db, id);
    if (!blob) {
      const response = await fetch(photoURL(id), {redirect: 'error', signal: AbortSignal.timeout(30_000)});
      if (!response.ok || !response.headers.get('Content-Type')?.startsWith('image/jpeg'))
        throw new Error('Photo unavailable');
      blob = await response.blob();
      await cachePhoto(db, id, blob).catch(() => {});
    }
    if (image.isConnected) displayBlob(image, blob);
  });
  if (eager) loadPhoto(image);
  else observer.observe(image);
  return image;
}

export function forgetPhotos(root) {
  for (const image of root.querySelectorAll('img')) {
    observer.unobserve(image);
    const url = imageURLs.get(image);
    if (url) URL.revokeObjectURL(url);
    imageURLs.delete(image);
  }
}

function loadPhoto(image) {
  loading.get(image)().catch(() => {
    image.alt = 'Photo unavailable';
    image.dataset.retryPhoto = '';
  });
}

const observer = new IntersectionObserver(entries => {
  for (const {target, isIntersecting} of entries) {
    if (!isIntersecting) continue;
    observer.unobserve(target);
    loadPhoto(target);
  }
});
window.addEventListener('online', () => {
  for (const image of document.querySelectorAll('[data-retry-photo]')) {
    delete image.dataset.retryPhoto;
    image.alt = 'Task photo';
    observer.observe(image);
  }
});

export function sizeBoardPhoto(image, id) {
  if (image.dataset.boardSizeKey === id) return;
  image.dataset.boardSizeKey = id;
  const key = 'todos-photo-size:' + id;
  try {
    const [width,height] = JSON.parse(sessionStorage.getItem(key)) || [];
    if (width > 0 && height > 0) {
      image.width = width;
      image.height = height;
    }
  } catch {}
  const remember = () => {
    if (!image.naturalWidth) return;
    image.width = image.naturalWidth;
    image.height = image.naturalHeight;
    try { sessionStorage.setItem(key, JSON.stringify([image.width,image.height])); } catch {}
  };
  if (image.complete && image.naturalWidth) remember();
  else image.addEventListener('load', remember, {once:true});
}

// Paint the restored board with its nearby photos already decoded on a warm reload.
// A slow external image must never hold up the board.
export function revealRestoredBoard(board) {
  if (performance.getEntriesByType('navigation')[0]?.type !== 'reload') return;
  const nearby = [...board.querySelectorAll('.card-photo')].filter(img => {
    const r = img.getBoundingClientRect();
    return r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
  });
  if (!nearby.length) return;
  board.classList.add('restoring-photos');
  const controller = new AbortController();
  const ready = nearby.map(img => img.getAttribute('src') ? img.decode().catch(() => {}) :
    new Promise(resolve => {
      img.addEventListener('load', () => img.decode().catch(() => {}).then(resolve), {once:true,signal:controller.signal});
      img.addEventListener('error', resolve, {once:true,signal:controller.signal});
    }));
  const reveal = () => {controller.abort(); board.classList.remove('restoring-photos');};
  const deadline = setTimeout(reveal, 160);
  Promise.all(ready).then(() => {clearTimeout(deadline); reveal();});
}
