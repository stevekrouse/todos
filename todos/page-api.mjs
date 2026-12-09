import { hydrateBucketEntries } from './bucket-history.mjs';
import { PageStore, schema, uuid, need, fail, boardOwner } from './page-store.mjs';
import { discussions, visibleRows } from './page-discussions.mjs';
import { operate } from './page-operations.mjs';
import { pageMarkdown } from './page-migration.mjs';
import { apply, inverse, onBoard, sameCrop } from './model.mjs';

const response = (data, status = 200) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
async function body(request) {
  const raw = await request.text();
  need(raw.length <= 180000, 'Request is too large', 413);
  try {
    const data = JSON.parse(raw);
    need(data && typeof data === 'object' && !Array.isArray(data));
    return data;
  } catch {
    fail(400, 'Invalid JSON');
  }
}
export class Pages extends PageStore {
  constructor(ctx) {
    super(ctx.storage.sql);
    this.ctx = ctx;
    schema(this.sql);
  }
  board() {
    return JSON.parse(this.one('SELECT state FROM board WHERE id=1')?.state || '[]');
  }
  ready() {
    this.initialize();
    this.tree();
  }
  mentionTitles(url) {
    const query = url.searchParams.getAll('ids');
    need(url.search.length <= 1300 && query.length === 1, 'Invalid mention title batch');
    const ids = query[0].split(',');
    need(ids.length <= 32 && ids.every(uuid), 'Invalid mention title batch');
    return this.ctx.storage.transactionSync(() => {
      const titles = [];
      for (const id of new Set(ids.map(id => id.toLowerCase()))) {
        // UNION terminates cycles. Discard disconnected or deleted branches.
        const chain = this.rows(`WITH RECURSIVE parents(id,parent,type,version) AS (
          SELECT id,parent,type,version FROM page_blocks WHERE id=? AND NOT deleted
          UNION
          SELECT b.id,b.parent,b.type,b.version FROM page_blocks b
          JOIN parents p ON p.parent=b.id WHERE NOT b.deleted
        ) SELECT * FROM parents`, id);
        if (!chain.some(n => n.parent === null) || !chain.some(n => n.type === 'page')) continue;
        const target = chain.find(n => n.id === id);
        if (!target || target.type === 'photo' || target.type === 'divider') continue;
        const title = (this.label(id).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
          .split(/\r\n?|\n/).map(line => line.trim()).find(Boolean) || '')
          .replace(/\s+/g, ' ');
        if (!title) continue;
        titles.push({ id, title: Array.from(title).slice(0, 96).join(''),
          ...(target.version ? { revision: target.version } : {}) });
      }
      return { titles };
    });
  }
  snapshot(id) {
    this.require(id);
    const page = this.pageOf(id);
    const node = this.view(page);
    if (!page.parent) node.column = page.column_name;
    const breadcrumbs = this.chain(page.parent).reverse().filter(n => n.type === 'page')
      .map(n => ({ id: n.id, text: this.label(n.id) }));
    return {
      page: node,
      blocks: this.descend(page.id, true).map((n) => this.view(n)),
      role: 'owner',
      actor: boardOwner,
      threads: discussions(this, page.id),
      breadcrumbs,
      photo: page.photo ? true : null,
      revision: this.one('SELECT revision FROM page_epochs WHERE page=?', page.id)?.revision || 0,
    };
  }
  boardHistory(page) {
    const rows = this.rows(
      `SELECT seq,recorded_at,op,inverse FROM edits
       WHERE json_extract(op,'$.task')=?
       AND coalesce(json_extract(op,'$.pageProjection'),0)=0
       AND coalesce(json_extract(op,'$.pageEvent'),0)=0
       AND NOT (json_extract(op,'$.kind')='archive' AND json_extract(op,'$.archived')=1
         AND EXISTS (SELECT 1 FROM page_logs l WHERE l.page=json_extract(edits.op,'$.task')
           AND l.block=l.page AND l.kind='archive' AND l.date=edits.recorded_at))
       AND (json_extract(op,'$.kind')!='move' OR json_extract(op,'$.column')!=json_extract(inverse,'$.column'))
       ORDER BY seq DESC LIMIT 150`,
      page,
    );
    const labels = {
      title: 'Title',
      notes: 'Notes',
      column: 'Status',
      archived: 'Deleted',
    };
    return rows.map((row) => {
      const op = JSON.parse(row.op),
        inverse = JSON.parse(row.inverse || 'null');
      const changes = [];
      const add = (field, before, after) => {
        if (before !== after) changes.push({ block: page, label: labels[field], before, after });
      };
      if (op.kind === 'recovery') {
        changes.push({block:page,label:'Offline edit',before:JSON.stringify(op.recovery.original),after:op.recovery.summary});
      } else if (op.kind === 'edit') {
        for (const [key, value] of Object.entries(op.fields))
          add(key, inverse?.fields?.[key] ?? op.before[key], value);
      } else if (op.kind === 'create') {
        for (const key of ['title', 'notes', 'column']) if (op[key]) add(key, '', op[key]);
      } else if (op.kind === 'move') add('column', inverse?.column || '', op.column);
      else if (op.kind === 'archive')
        add('archived', op.before ? 'Yes' : 'No', op.archived ? 'Yes' : 'No');
      return {
        seq: row.seq,
        date: row.recorded_at,
        actor: boardOwner,
        kind: op.kind,
        block: page,
        source: 'board',
        changes,
      };
    });
  }
  history(page) {
    this.require(page);
    const visible = new Set(visibleRows(this, page).map(n => n.id));
    const rows = this.rows(
      'SELECT seq,date,kind,block,detail FROM page_logs WHERE page=? ORDER BY seq DESC LIMIT 150', page,
    );
    const result = rows
      .map((x) => ({ ...x, detail: JSON.parse(x.detail || '[]') }))
      .filter(
        (x) => !x.detail.some((c) => c.field === 'column' && c.before === c.after),
      )
      .map((x) => ({
        seq: x.seq,
        source: 'page',
        date: x.date,
        actor: boardOwner,
        kind: x.kind,
        block: visible.has(x.block) ? x.block : null,
        changes: x.detail
          .map((c) =>
            c.field === 'column'
              ? { block: c.block, label: 'Status', before: c.before, after: c.after }
              : {
                  ...c,
                  label: c.fromType === 'page' ? 'Title' : 'Block',
                  before: this.textAt(c.block, c.fromVersion).text,
                  after: this.textAt(c.block, c.toVersion).text,
                },
          ),
      }));
    if (!this.nodes.get(page).parent) {
      result.push(...this.boardHistory(page));
      result.sort((a, b) => b.date.localeCompare(a.date) || b.seq - a.seq);
    }
    return { events: result, history: result };
  }
  mirrorBoard(ids, bodyPages, previous, operation, page) {
    if (!ids.size) return;
    let board = hydrateBucketEntries(this.sql, this.board()),
      wrote = false;
    const changed = (op) => {
      const prev = board;
      // A page's own personal undo handles its mirrored body/title/move. The
      // board's global undo should keep selecting actual board operations.
      const node = this.nodes.get(op.task);
      if (!(op.kind === 'archive' && !node?.parent && node?.deleted)) op.pageProjection = true;
      op.pageEvent = true;
      board = apply(board, op);
      this.run(
        'INSERT INTO edits(op_id,op,inverse,recorded_at) VALUES(?,?,?,?)',
        op.id,
        JSON.stringify(op),
        JSON.stringify(inverse(prev, op)),
        new Date().toISOString(),
      );
      wrote = true;
    };
    for (const id of ids) {
      const n = this.nodes.get(id);
      if (!n || n.type !== 'page') continue;
      let row = board.find((x) => x.id === id);
      if (!row && (n.parent || n.deleted)) continue;
      const title = this.label(n.id).trim() || (n.photo ? '' : 'Untitled');
      const hidden = !!(n.parent || n.deleted);
      if (!row) {
        changed({
          id: crypto.randomUUID(),
          kind: 'create',
          task: n.id,
          title,
          notes: '',
          column: n.column_name,
          ...(n.photo ? { photo: n.photo } : {}),
        });
        row = board.find((x) => x.id === id);
        this.run('INSERT OR IGNORE INTO page_legacy VALUES (?,?)', n.id, '');
      }
      const old = previous.get(id);
      if (!n.deleted && old && old.parent !== n.parent && (!old.parent || !n.parent)) {
        changed({
          id: crypto.randomUUID(),
          kind: 'reparent',
          task: id,
          parent: n.parent,
          fromParent: old.parent,
          ...(operation.kind === 'move' && operation.block === id
            ? {moveId: operation.id, page} : {}),
          ...(operation.kind === 'redoMove' ? {moveId: operation.id, page, replayedMove: true} : {}),
          ...(operation.kind === 'undo' && operation.moveId ? {redoMoveId: operation.id, page} : {}),
        });
      } else if (hidden !== !onBoard(row))
        changed({
          id: crypto.randomUUID(),
          kind: 'archive',
          task: id,
          before: !!row.archived,
          archived: hidden,
        });
      if (hidden) continue;
      const before = {},
        fields = {};
      if ((row.photo || null) !== n.photo) {
        before.photo = row.photo ?? null;
        fields.photo = n.photo;
      }
      const crop = n.crop_rect ? JSON.parse(n.crop_rect) : null;
      if (!sameCrop(row.crop, crop)) {
        before.crop = row.crop ?? null;
        fields.crop = crop;
      }
      if (row.title !== title) {
        before.title = row.title;
        fields.title = title;
      }
      if (n.version && bodyPages.has(id)) {
        let notes = pageMarkdown(this, id);
        // Legacy snapshots have an 8K field and 1.5MB workspace ceiling. Leave
        // an explicit page link in the legacy projection when it no longer fits.
        if (notes.length > 8000) notes = '[Open full page](/todos/b/' + id + ')';
        if (notes !== row.notes) {
          const candidate = board.map((r) => (r.id === id ? { ...r, notes } : r));
          if (new TextEncoder().encode(JSON.stringify(candidate)).length > 1500000)
            notes = '[Open full page](/todos/b/' + id + ')';
          before.notes = row.notes;
          fields.notes = notes;
        }
      }
      if (Object.keys(fields).length)
        changed({ id: crypto.randomUUID(), kind: 'edit', task: id, before, fields });
      const anchor = this.nextSibling(n);
      const index = board.findIndex((x) => x.id === id),
        current = board[index];
      const next =
        board.slice(index + 1).find((x) => onBoard(x) && x.column === n.column_name)?.id || null;
      if (current.column !== n.column_name || next !== anchor)
        changed({
          id: crypto.randomUUID(),
          kind: 'move',
          task: id,
          column: n.column_name,
          beforeTask: anchor,
        });
    }
    if (wrote) this.run('UPDATE board SET state=? WHERE id=1', JSON.stringify(board));
  }
  legacyApply(op, nextBoard) {
    if (!this.one("SELECT n FROM page_counter WHERE name='imported'")) return;
    const node = this.one('SELECT * FROM page_blocks WHERE id=?', op.task);
    if (op.kind === 'create') {
      this.importTask(
        nextBoard.find((t) => t.id === op.task),
        0,
      );
    } else if (node) {
      need(!node.parent, 'This card is now a subpage. Your offline change was kept.', 409);
      if (op.kind === 'edit') {
        need(
          !node.version || !Object.hasOwn(op.fields, 'notes'),
          'The body now uses blocks. Copy your offline draft into the page.',
          409,
        );
        if (node.version && Object.hasOwn(op.fields, 'title')) {
          const version = this.next('text'),
            text = op.fields.title;
          this.putText(
            node.id,
            { text, ids: Array.from({ length: text.length }, (_, i) => version + ':' + i) },
            version,
          );
        }
      }
      if (op.kind === 'crop') this.setCrop(node.id, nextBoard.find(task => task.id === node.id).crop);
      if (op.kind === 'archive')
        this.run('UPDATE page_blocks SET deleted=? WHERE id=?', +op.archived, node.id);
    }
    if (['move', 'create', 'archive'].includes(op.kind)) {
      this.next('structure');
      const roots = new Map(
        this.rows('SELECT id,ord,column_name FROM page_blocks WHERE parent IS NULL').map((n) => [
          n.id,
          n,
        ]),
      );
      const counts = new Map();
      for (const task of nextBoard) {
        const root = roots.get(task.id);
        if (!root) continue;
        const ord = counts.get(task.column) || 0;
        counts.set(task.column, ord + 1);
        if (root.ord !== ord || root.column_name !== task.column)
          this.run('UPDATE page_blocks SET ord=?,column_name=? WHERE id=?', ord, task.column, task.id);
      }
    }
    this.touch(op.task);
  }
  async fetch(request) {
    try {
      const url = new URL(request.url);
      if (url.pathname === '/pages/mention-titles') {
        need(request.method === 'GET', 'Method not allowed', 405);
        return response(this.mentionTitles(url));
      }
      const route = url.pathname.match(
        /^\/pages\/([a-f\d-]{36})(?:\/(ops|photo|history|live))?$/i,
      );
      const replica = url.pathname === '/pages/replica';
      if (!replica && !route) return response({ error: 'Not found' }, 404);
      const data = request.method === 'POST' ? await body(request) : null;
      let image;
      if (route?.[2] === 'photo' && request.method === 'PUT') {
        need(request.headers.get('Content-Type') === 'image/jpeg', 'Choose a JPEG image', 415);
        const reader = request.body?.getReader();
        need(reader, 'Choose an image');
        const chunks = [];
        let length = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.length;
          if (length > 900000) {
            await reader.cancel();
            fail(413, 'Image is too large');
          }
          chunks.push(value);
        }
        image = new Uint8Array(await new Blob(chunks).arrayBuffer());
        need(image[0] === 255 && image[1] === 216 && image[2] === 255, 'Invalid JPEG', 415);
      }
      let changed = false,
        live = false;
      const result = this.ctx.storage.transactionSync(() => {
        this.ready();
        if (replica) {
          if (request.method === 'GET') {
            const revisions = new Map(this.rows('SELECT * FROM page_epochs').map(row => [row.page, row.revision]));
            return [...this.nodes.values()].filter(n => n.type === 'page' && this.chain(n.id).length)
              .map(n => {
                const ancestors = this.chain(n.parent).filter(parent => parent.type === 'page');
                return [n.id, [revisions.get(n.id) || 0, ...ancestors.map(parent => parent.id + '/' + parent.version)].join(':')];
              });
          }
          need(request.method === 'POST' && Array.isArray(data.ids) && data.ids.length <= 8
            && data.ids.every(uuid), 'Invalid replica batch');
          return data.ids.filter(id => this.nodes.get(id)?.type === 'page' && this.chain(id).length).map(id => {
            this.materialize(id);
            return {snapshot: this.snapshot(id), events: this.history(id).events};
          });
        }
        const [, id, action] = route;
        this.require(id);
        const page = this.pageOf(id).id;
        this.materialize(page);
        if (!action && request.method === 'GET') return this.snapshot(id);
        if (action === 'ops' && request.method === 'POST') {
          const structureBefore = this.nodes;
          const originalParent = this.pageOf(this.nodes.get(data.block)?.parent)?.id;
          const committed = operate(this, page, boardOwner, data);
          changed = changed || committed;
          if (
            committed &&
            [
              'move',
              'delete',
              'deleteBlocks',
              'archive',
              'undo',
              'redo',
              'redoMove',
              'text',
              'convert',
              'editBlocks',
              'demoteCover',
              'crop',
              'create',
              'split',
              'join',
              'replaceRange',
              'check',
            ].includes(data.kind)
          ) {
            const rootIds = new Set(),
              bodyPages = new Set();
            const track = (id) => {
              if (id && !this.nodes.get(id)?.parent) rootIds.add(id);
            };
            track(page);
            track(originalParent);
            if (
              data.block &&
              (this.nodes.get(data.block)?.type === 'page' ||
                structureBefore.get(data.block)?.type === 'page')
            )
              rootIds.add(data.block);
            const newParent = this.pageOf(this.nodes.get(data.block)?.parent)?.id;
            track(newParent);
            if (['undo', 'redo', 'redoMove', 'editBlocks', 'deleteBlocks'].includes(data.kind)) {
              for (const node of this.nodes.values()) {
                const old = structureBefore.get(node.id);
                if (
                  old &&
                  (old.version !== node.version ||
                    old.parent !== node.parent ||
                    old.deleted !== node.deleted ||
                    old.column_name !== node.column_name)
                ) {
                  if (node.type === 'page') rootIds.add(node.id);
                  track(this.pageOf(node.parent)?.id);
                  track(this.pageOf(old.parent)?.id);
                }
              }
            }
            if (data.kind !== 'archive') {
              if (data.block !== page || ['undo', 'redo', 'redoMove'].includes(data.kind)) bodyPages.add(page);
              if (originalParent) bodyPages.add(originalParent);
              if (newParent) bodyPages.add(newParent);
            }
            this.mirrorBoard(rootIds, bodyPages, structureBefore, data, page);
          }
          const result = this.chain(page).length ? this.snapshot(page) : { gone: true };
          if (data.kind === 'move')
            result.boardSeq = this.one('SELECT COALESCE(MAX(seq), 0) AS seq FROM edits').seq;
          return result;
        }
        if (action === 'photo' && image) {
          const node = this.nodes.get(id);
          need(node.type === 'photo', 'Choose a photo block', 409);
          if (node.photo && url.searchParams.has('snapshot')) {
            need(this.one('SELECT 1 FROM photos WHERE id=? AND jpeg=?', node.photo, image),
              'Another image was saved to this block', 409);
            return this.snapshot(page);
          }
          need(!node.photo, 'Choose an empty photo block', 409);
          const key = crypto.randomUUID();
          this.run('INSERT INTO photos VALUES (?, ?)', key, image);
          this.run('UPDATE page_blocks SET photo=? WHERE id=?', key, id);
          node.photo = key;
          this.touch(page);
          changed = true;
          return url.searchParams.has('snapshot') ? this.snapshot(page) : { saved: true };
        }
        if (action === 'photo' && request.method === 'GET') {
          const node = this.nodes.get(id);
          const photo = ['photo', 'page'].includes(node.type) && node.photo;
          const jpeg = photo && this.one('SELECT jpeg FROM photos WHERE id=?', photo);
          need(jpeg, 'No photo', 404);
          return new Response(jpeg.jpeg, {
            headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-store' },
          });
        }
        if (action === 'history' && request.method === 'GET') return this.history(page);
        if (action === 'live' && request.method === 'GET') {
          live = true;
          return page;
        }
        fail(405, 'Method not allowed');
      });
      if (live) return this.openSocket(request, result);
      if (changed) this.notify();
      return result instanceof Response ? result : response(result);
    } catch (e) {
      if (!e.status) console.error('Todos page operation failed', e.name, e.message);
      return response(
        { error: e.status ? e.message : 'Could not complete the page operation', ...(e.extra || {}) },
        e.status || 500,
      );
    }
  }
  socketKey(page) {
    // Only push notifications when this particular authorized view changed.
    const s = this.snapshot(page);
    const str = JSON.stringify(s);
    let hash = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) hash = Math.imul(hash ^ str.charCodeAt(i), 0x01000193);
    return hash >>> 0;
  }
  openSocket(request, page) {
    need(request.headers.get('Upgrade')?.toLowerCase() === 'websocket', 'WebSocket required', 426);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ page, key: this.socketKey(page) });
    if (new URL(request.url).searchParams.has('revision')) {
      const revision = this.one('SELECT revision FROM page_epochs WHERE page=?', page)?.revision || 0;
      if (new URL(request.url).searchParams.get('revision') !== String(revision))
        server.send(JSON.stringify({ type: 'refresh' }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }
  current(socket) {
    const state = socket.deserializeAttachment();
    if (state && this.chain(state.page).length) return state;
    try {
      socket.send(JSON.stringify({ type: 'revoked' }));
      socket.close(1000, 'Page removed');
    } catch {}
    return null;
  }
  notify() {
    if (!this.ctx.getWebSockets) return;
    this.tree();
    for (const socket of this.ctx.getWebSockets()) {
      try {
        const state = this.current(socket);
        if (!state) continue;
        const key = this.socketKey(state.page);
        if (key !== state.key) {
          socket.serializeAttachment({ ...state, key });
          socket.send(JSON.stringify({ type: 'refresh' }));
        }
      } catch {
        try {
          socket.close(1011, 'Reconnect');
        } catch {}
      }
    }
  }
  webSocketMessage(socket, message) {
    this.tree();
    const s = this.current(socket);
    if (!s || typeof message !== 'string' || message.length > 1200) return;
    let data;
    try {
      data = JSON.parse(message);
    } catch {
      return;
    }
    if (data?.type !== 'presence') return;
    if (!visibleRows(this, s.page).some((n) => n.id === data.block)) return;
    if (![data.from, data.to].every((v) => Number.isSafeInteger(v) && v >= 0 && v <= 32000)) return;
    const update = JSON.stringify({
      type: 'presence',
      actor: boardOwner,
      block: data.block,
      from: data.from,
      to: data.to,
    });
    for (const peer of this.ctx.getWebSockets()) {
      if (peer === socket) continue;
      const state = this.current(peer);
      if (state?.page === s.page) peer.send(update);
    }
  }
}
