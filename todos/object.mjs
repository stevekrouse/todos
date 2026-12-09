import {Pages} from './page-api.mjs';
import { apply, inverse, valid } from './model.mjs';
import { hydrateBucketEntries } from './bucket-history.mjs';

export class TodosBoard {
  constructor(ctx) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS board (id INTEGER PRIMARY KEY, state TEXT NOT NULL)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS edits (
      seq INTEGER PRIMARY KEY, op_id TEXT NOT NULL UNIQUE, op TEXT NOT NULL,
      inverse TEXT, recorded_at TEXT NOT NULL
    )`);
    this.sql.exec('CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, jpeg BLOB NOT NULL)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS undos (
      op_id TEXT PRIMARY KEY, target_seq INTEGER UNIQUE
    )`);
    this.sql.exec('CREATE TABLE IF NOT EXISTS redos (op_id TEXT PRIMARY KEY, undo_id TEXT UNIQUE)');
    this.pages = new Pages(ctx);
  }

  webSocketMessage(socket, message) { return this.pages.webSocketMessage(socket, message); }
  webSocketClose(socket, code) { try { socket.close(code); } catch {} }
  webSocketError(socket) { try { socket.close(1011, 'Reconnect'); } catch {} }

  undoCandidate() {
    return this.sql.exec(`
      SELECT seq, op, inverse FROM edits
      WHERE inverse IS NOT NULL AND NOT EXISTS (SELECT 1 FROM undos WHERE target_seq = edits.seq OR op_id = edits.op_id)
        AND NOT (json_extract(op,'$.kind')='crop' AND COALESCE(json_extract(op,'$.onlyIfUnset'),0)=1)
        AND (
          COALESCE(json_extract(op, '$.pageProjection'), 0) = 0
          OR EXISTS (
            SELECT 1 FROM page_logs
            WHERE opid = json_extract(edits.op, '$.moveId') AND undone = 0
          )
        )
      ORDER BY seq DESC LIMIT 1
    `).toArray()[0];
  }

  redoCandidate() {
    return this.sql.exec(`
      SELECT edits.op_id, edits.op, edits.inverse FROM edits
      WHERE (
        (EXISTS (SELECT 1 FROM undos WHERE op_id = edits.op_id)
          AND NOT EXISTS (SELECT 1 FROM redos WHERE undo_id = edits.op_id))
        OR EXISTS (
          SELECT 1 FROM page_logs WHERE opid=json_extract(edits.op, '$.redoMoveId') AND undone=0
        )
      ) AND edits.seq > COALESCE((
        SELECT MAX(seq) FROM edits AS change
        WHERE (COALESCE(json_extract(change.op, '$.pageProjection'), 0) = 0
            OR (json_extract(change.op, '$.moveId') IS NOT NULL
                AND COALESCE(json_extract(change.op, '$.replayedMove'), 0) = 0))
          AND NOT (json_extract(change.op,'$.kind')='crop' AND COALESCE(json_extract(change.op,'$.onlyIfUnset'),0)=1)
          AND NOT EXISTS (SELECT 1 FROM undos WHERE op_id = change.op_id)
          AND NOT EXISTS (SELECT 1 FROM redos WHERE op_id = change.op_id)
      ), 0)
      ORDER BY edits.seq DESC LIMIT 1
    `).toArray()[0];
  }

  sync(cursor, pending, keepConflicts = false) {
    return this.ctx.storage.transactionSync(() => {
      const row = this.sql.exec('SELECT state FROM board WHERE id = 1').toArray()[0];
      let board = row ? JSON.parse(row.state) : [];
      const ranked = hydrateBucketEntries(this.sql, board);
      const backfilled = ranked !== board;
      board = ranked;
      const rejected = [];
      for (const request of pending) {
        if (this.sql.exec('SELECT seq FROM edits WHERE op_id = ?', request.id).toArray().length) continue;
        let op = request;
        let target;
        let redo;
        if (request.kind === 'undo') {
          if (this.sql.exec('SELECT 1 FROM undos WHERE op_id = ?', request.id).toArray().length) continue;
          target = this.undoCandidate();
          if (target && JSON.parse(target.op).kind === 'reparent') {
            rejected.push({id: request.id, reason: 'Reconnect and undo the nesting move from the board.'});
            continue;
          }
          if (!target) {
            this.sql.exec('INSERT INTO undos (op_id) VALUES (?)', request.id);
            continue;
          }
          op = {...JSON.parse(target.inverse), id: request.id};
        }
        if (request.kind === 'redo') {
          if (this.sql.exec('SELECT 1 FROM redos WHERE op_id = ?', request.id).toArray().length) continue;
          redo = this.redoCandidate();
          if (redo && JSON.parse(redo.op).redoMoveId) {
            rejected.push({id: request.id, reason: 'Reconnect and redo the nesting move from the board.'});
            continue;
          }
          if (!redo) {
            this.sql.exec('INSERT INTO redos (op_id) VALUES (?)', request.id);
            continue;
          }
          op = {...JSON.parse(redo.inverse), id: request.id};
        }
        let next;
        try {
          next = apply(board, op);
        } catch (error) {
          rejected.push({id: op.id, reason: error.message});
          continue;
        }
        if (new TextEncoder().encode(JSON.stringify(next)).length > 1_500_000) {
          rejected.push({id: op.id, reason: 'Board storage limit reached'});
          continue;
        }
        try {
          this.pages.legacyApply(op, next);
        } catch (error) {
          if (!error.status) throw error;
          rejected.push({id: op.id, reason: error.message});
          continue;
        }
        this.sql.exec('INSERT INTO edits (op_id, op, inverse, recorded_at) VALUES (?, ?, ?, ?)',
          op.id, JSON.stringify(op), JSON.stringify(inverse(board, op)), new Date().toISOString());
        if (target) this.sql.exec('INSERT INTO undos (op_id, target_seq) VALUES (?, ?)', request.id, target.seq);
        if (redo) this.sql.exec('INSERT INTO redos VALUES (?, ?)', request.id, redo.op_id);
        board = next;
      }
      if (pending.length || backfilled) this.sql.exec(
        'INSERT INTO board VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state',
        JSON.stringify(board));
      if (keepConflicts && rejected.length) {
        // Keep the latest board state and retain the entire offline change in
        // History. The operation ID makes retrying the original request safe.
        const operations = new Map(pending.map(op => [op.id, op]));
        for (const rejection of rejected) {
          const original = operations.get(rejection.id);
          const recovery = {
            original,
            summary: 'Saved the offline change in History. ' + rejection.reason,
          };
          const record = { id: original.id, kind: 'recovery', task: original.task, recovery };
          this.sql.exec('INSERT OR IGNORE INTO edits(op_id,op,inverse,recorded_at) VALUES(?,?,NULL,?)',
            original.id, JSON.stringify(record), new Date().toISOString());
        }
      }
      const {seq} = this.sql.exec('SELECT COALESCE(MAX(seq), 0) AS seq FROM edits').one();
      return {seq, board: seq === cursor ? null : board, rejected: keepConflicts ? [] : rejected};
    });
  }

  reconcile(cursor, pending) {
    return { ...this.sync(cursor, pending, true), recovering: 0 };
  }

  async fetch(request) {
    const {pathname: path, searchParams} = new URL(request.url);
    if (path.startsWith('/pages/'))
      return this.pages.fetch(request);
    const task = searchParams.get('task');
    const photo = path.match(/^\/photos\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/);
    if (photo && request.method === 'PUT') {
      if (request.headers.get('Content-Type') !== 'image/jpeg') return new Response(null, {status: 415});
      if (Number(request.headers.get('Content-Length')) > 900_000) return new Response(null, {status: 413});
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.length > 900_000) return new Response(null, {status: 413});
      if (bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255) return new Response(null, {status: 415});
      this.sql.exec('INSERT OR IGNORE INTO photos VALUES (?, ?)', photo[1], bytes);
      return new Response(null, {status: 204});
    }
    if (photo && request.method === 'GET') {
      const row = this.sql.exec('SELECT jpeg FROM photos WHERE id = ?', photo[1]).toArray()[0];
      return row ? new Response(row.jpeg, {headers: {'Content-Type': 'image/jpeg'}}) : new Response(null, {status: 404});
    }
    if (path === '/sync' && request.method === 'POST') {
      const raw = await request.text();
      if (raw.length > 500_000) return new Response('Payload too large', {status: 413});
      let body;
      try { body = JSON.parse(raw); } catch { return new Response('Invalid JSON', {status: 400}); }
      if (!body || !Number.isSafeInteger(body.cursor) || body.cursor < -1 ||
          !Array.isArray(body.pending) || body.pending.length > 25 || !body.pending.every(valid))
        return new Response('Invalid operations', {status: 400});
      const result = await this.reconcile(body.cursor, body.pending);
      if (body.pending.length || result.seq !== body.cursor) this.pages.notify();
      return Response.json(result);
    }
    if (path === '/version' && request.method === 'GET') {
      const version = Number(searchParams.get('seq'));
      if (!Number.isSafeInteger(version) || version < 0)
        return new Response('Invalid version', {status: 400});
      let board = [];
      const rows = task === null
        ? this.sql.exec('SELECT op FROM edits WHERE seq <= ? ORDER BY seq', version)
        : this.sql.exec("SELECT op FROM edits WHERE seq <= ? AND json_extract(op, '$.task') = ? ORDER BY seq",
          version, task);
      for (const row of rows) board = apply(board, JSON.parse(row.op));
      return Response.json({board});
    }
    if (path === '/history' && request.method === 'GET') {
      if (searchParams.get('lastEdited') === '1') {
        const edits = this.sql.exec(`
          SELECT json_extract(op, '$.task') AS task, MAX(recorded_at) AS date
          FROM edits WHERE json_extract(op, '$.kind') IN ('create', 'edit')
          GROUP BY task
        `).toArray();
        return Response.json(edits, {headers: {'Cache-Control': 'private, no-store'}});
      }
      if (searchParams.get('redoCandidate') === '1') {
        const candidate = this.redoCandidate();
        const op = candidate && JSON.parse(candidate.op);
        return Response.json({move: op?.redoMoveId ? {page: op.page, id: op.redoMoveId} : null},
          {headers: {'Cache-Control': 'private, no-store'}});
      }
      if (searchParams.get('undoCandidate') === '1') {
        const candidate = this.undoCandidate();
        const op = candidate && JSON.parse(candidate.op);
        return Response.json({move: op?.kind === 'reparent' ? {page: op.page, id: op.moveId} : null},
          {headers: {'Cache-Control': 'private, no-store'}});
      }
      const before = Number(searchParams.get('before') || Number.MAX_SAFE_INTEGER);
      if (!Number.isSafeInteger(before) || before < 1) return new Response('Invalid cursor', {status: 400});
      const timeline = searchParams.get('fabricTimeline') === '1';
      const action = timeline ? `, CASE
        WHEN EXISTS(SELECT 1 FROM undos u WHERE u.op_id=edits.op_id) THEN 'undo'
        WHEN EXISTS(SELECT 1 FROM redos r WHERE r.op_id=edits.op_id) THEN 'redo'
        END AS history_action` : '';
      const select = 'SELECT seq, op, inverse, recorded_at' + action + ' FROM edits WHERE seq < ?';
      const page = ' ORDER BY seq DESC LIMIT 51';
      const rows = (task === null
        ? this.sql.exec(select + page, before)
        : this.sql.exec(select + ` AND json_extract(op, '$.task') = ?
          AND (json_extract(op, '$.kind') <> 'move'
            OR json_extract(op, '$.column') <> json_extract(inverse, '$.column'))` + page, before, task)
      ).toArray();
      return Response.json({edits: rows.slice(0, 50).map(row => ({
        seq: row.seq, date: row.recorded_at, op: JSON.parse(row.op), undo: JSON.parse(row.inverse),
        ...(row.history_action ? {action:row.history_action} : {})
      })), more: rows.length > 50});
    }
    return new Response('Not found', {status: 404});
  }
}
