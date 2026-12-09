import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import app, { TodosBoard } from '../demo/worker.mjs';

function storage(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return {
    sql: {
      exec(sql, ...args) {
        const statement = db.prepare(sql);
        let rows = [];
        if (statement.columns().length) rows = statement.all(...args);
        else statement.run(...args);
        return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows.values() };
      },
    },
    transactionSync(fn) {
      db.exec('SAVEPOINT txn');
      try {
        const result = fn();
        db.exec('RELEASE txn');
        return result;
      } catch (err) {
        db.exec('ROLLBACK TO txn');
        db.exec('RELEASE txn');
        throw err;
      }
    },
  };
}

function fixture(t, newBoardLimit = Infinity) {
  const ids = new Set();
  const stores = new Map();
  const instances = new Map();
  const env = {
    NEW_BOARDS: {
      async limit() { return { success: ids.size < newBoardLimit }; },
    },
    TODOS_BOARD: {
      newUniqueId() {
        const id = randomBytes(32).toString('hex');
        ids.add(id);
        return id;
      },
      idFromString(id) {
        if (!ids.has(id)) throw Error('Invalid namespace id');
        return id;
      },
      get(id) {
        if (!stores.has(id)) stores.set(id, storage(t));
        if (!instances.has(id)) {
          const ctx = { storage: stores.get(id), getWebSockets: () => [] };
          instances.set(id, new TodosBoard(ctx, env));
        }
        return instances.get(id);
      },
    },
    ASSETS: { async fetch() { return new Response('<html lang="en"></html>'); } },
  };
  const origin = 'https://demo.example';
  function request(path, cookie, body) {
    return app.fetch(new Request(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: { Cookie: cookie || '', Origin: origin, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    }), env);
  }
  async function visit() {
    const response = await request('/todos/');
    assert.equal(response.status, 200);
    const header = response.headers.get('set-cookie');
    for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax']) assert.ok(header.includes(flag));
    return header.split(';')[0];
  }
  async function json(path, cookie, body) {
    const response = await request(path, cookie, body);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  return { visit, request, json, restart: () => instances.clear() };
}

test('an existing board stays usable when new workspace creation is rate limited', async t => {
  const { visit, request, json } = fixture(t, 1);
  const cookie = await visit();
  const limited = await request('/todos/');
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
  assert.equal((await request('/todos/', cookie)).status, 200);
  const saved = await json('/todos/api/sync', cookie, { cursor: -1, pending: [] });
  assert.ok(saved.board.length);
});

test('two visitors can edit their own seeded board and page across worker restarts', async t => {
  const { visit, request, json, restart } = fixture(t);
  const a = await visit();
  const b = await visit();
  assert.notEqual(a, b);
  const sync = (cookie, pending = []) => json('/todos/api/sync', cookie, { cursor: -1, pending });
  const seed = (await sync(a)).board;
  assert.ok(seed.length > 0, 'first visit has a starter board');
  const task = randomUUID();
  const op = { id: randomUUID(), kind: 'create', task, column: 'today', title: 'Plan dinner', notes: '' };
  const saved = await sync(a, [op]);
  assert.deepEqual(saved.rejected, []);
  assert.equal(saved.board.find(card => card.id === task).title, op.title);
  const page = '/todos/api/pages/' + task;
  const block = randomUUID();
  await json(page + '/ops', a, { id: randomUUID(), kind: 'create', parent: task, block, type: 'paragraph', text: 'Buy bread' });
  assert.ok((await json(page, a)).blocks.some(item => item.text === 'Buy bread'));
  const thread = randomUUID();
  await json(page + '/ops', a, { id: randomUUID(), kind: 'thread', thread, block, text: 'Two loaves' });
  assert.ok(!(await sync(b)).board.some(card => card.id === task));
  assert.equal((await request(page, b)).status, 404);
  const beforeRestart = await sync(a);
  restart();
  assert.deepEqual((await sync(a, [op])).board, beforeRestart.board);
  const restored = await json(page, a);
  assert.ok(restored.blocks.some(item => item.id === block));
  const comment = restored.threads.find(item => item.id === thread).comments[0];
  assert.equal(comment.text, 'Two loaves');
  assert.equal(comment.actor.name, 'You');
  const history = await json(page + '/history', a);
  assert.ok(history.events.some(item => item.kind === 'thread' && item.actor.name === 'You'));
});

test('mobile history replays text and indentation and drops redo after a new edit', async t => {
  const { visit, json, request } = fixture(t);
  const cookie = await visit();
  const { board } = await json('/todos/api/sync', cookie, {cursor:-1, pending:[]});
  const page = board[0].id;
  const path = '/todos/api/pages/' + page;
  const read = async block => (await json(path, cookie)).blocks.find(row => row.id === block);
  const edit = data => json(path + '/ops', cookie, {id:randomUUID(), ...data});
  const history = kind => edit({kind, textHistory:true});
  const parent = randomUUID(), line = randomUUID();
  await edit({kind:'create', block:parent, parent:page, type:'bullet', text:'Groceries'});
  await edit({kind:'create', block:line, parent:page, type:'bullet', text:'Bread'});
  const setText = async text => edit({kind:'text', block:line, base:(await read(line)).version, text});

  await setText('Bread and milk');
  await history('undo');
  assert.equal((await read(line)).text, 'Bread');
  assert.equal((await request(path + '/ops', cookie, {id:randomUUID(), kind:'redo'})).status, 409);
  await history('redo');
  assert.equal((await read(line)).text, 'Bread and milk');

  await edit({kind:'move', block:line, fromParent:page, parent});
  await history('undo');
  assert.equal((await read(line)).parent, page);
  await history('redo');
  assert.equal((await read(line)).parent, parent);
  await history('undo');
  await setText('Bread and apples');
  const stale = await request(path + '/ops', cookie, {id:randomUUID(), kind:'redo', textHistory:true});
  assert.equal(stale.status, 409);
  assert.equal((await read(line)).text, 'Bread and apples');
});
