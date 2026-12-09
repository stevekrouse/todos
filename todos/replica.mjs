import {cachePage, cachePagePhoto, forgetPage, readPagePhoto, readReplicaValue, storeEdits, writeReplicaValue} from './page-cache.mjs';
import {cachePhoto, readPhoto} from './local.mjs';

const api = '/todos/api/';
async function download(path, options) {
  const res = await fetch(api + path, {redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(45000), ...options});
  if (!res.ok) throw new Error('Download returned HTTP ' + res.status);
  return res;
}

let running;
export function syncReplica(sameAccount, db, board) {
  if (!running) running = replicate(sameAccount, db, board).finally(() => { running = undefined; });
  return running;
}

async function replicate(sameAccount, db, board) {
  const check = () => { if (!sameAccount()) throw new Error('Account changed'); };
  const manifest = await (await download('pages/replica')).json();
  check();
  const known = await readReplicaValue('pages') || {};
  const current = new Set(manifest.map(([id]) => id));
  let removed = false;
  for (const id of Object.keys(known)) {
    if (!current.has(id)) {
      await forgetPage(id);
      delete known[id];
      removed = true;
    }
  }
  const changed = manifest.filter(([id, revision]) => known[id] !== revision);
  const changedById = new Map(changed);
  for (let start = 0; start < changed.length; start += 8) {
    check();
    const ids = changed.slice(start, start + 8).map(([id]) => id);
    const pages = await (await download('pages/replica', {method: 'POST',
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ids})})).json();
    for (const {snapshot, events} of pages) {
      check();
      await cachePage(snapshot);
      window.dispatchEvent(new CustomEvent('todos-page-downloaded', {detail: snapshot}));
      await writeReplicaValue('history:' + snapshot.page.id, {revision: snapshot.revision, events});
      const photos = snapshot.blocks.filter(block => block.hasPhoto);
      if (snapshot.photo) photos.push(snapshot.page);
      for (const {id} of photos) {
        if (await readPagePhoto(id)) continue;
        const blob = await (await download('pages/' + id + '/photo')).blob();
        check();
        await cachePagePhoto(id, blob);
      }
      known[snapshot.page.id] = changedById.get(snapshot.page.id);
    }
    await writeReplicaValue('pages', known);
  }
  if (!changed.length && removed)
    await writeReplicaValue('pages', known);
  const last = await readReplicaValue('history-through') ?? -1;
  if (last >= board.seq) return;
  let before = board.seq + 1;
  const photos = new Set(board.board.map(task => task.photo).filter(Boolean));
  while (before > last + 1) {
    check();
    const {edits, more} = await (await download('history?before=' + before)).json();
    check();
    await storeEdits(edits);
    for (const edit of edits) if (edit.op.photo) photos.add(edit.op.photo);
    if (!more || !edits.length) break;
    before = edits.at(-1).seq;
  }
  for (const id of photos) {
    if (await readPhoto(db, id)) continue;
    const blob = await (await download('photos/' + id)).blob();
    check();
    await cachePhoto(db, id, blob);
  }
  check();
  await writeReplicaValue('history-through', board.seq);
}
