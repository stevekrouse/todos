import assert from 'node:assert/strict';
import {test} from 'node:test';
import {apply, inverse, valid} from '../todos/model.mjs';

const operation = (kind, task, fields) => ({id: crypto.randomUUID(), kind, task, ...fields});
const create = (title, column = 'backlog') =>
  operation('create', crypto.randomUUID(), {title, notes: '', column});

test('moves preserve card identity and restore its former position', () => {
  const first = create('First', 'today');
  const middle = create('Middle', 'today');
  const last = create('Last', 'today');
  const board = [first, middle, last].reduce(apply, []);
  const move = operation('move', middle.task, {column: 'now', beforeTask: null});
  const undo = inverse(board, move);
  const moved = apply(board, move);
  assert.equal(moved.at(-1).column, 'now');
  assert.deepEqual(apply(moved, undo), board);
});

test('disjoint offline changes merge and competing text edits are preserved as conflicts', () => {
  const initial = create('Original');
  const board = apply([], initial);
  const rename = operation('edit', initial.task, {before: {title: 'Original'}, fields: {title: 'Laptop'}});
  const notes = operation('edit', initial.task, {before: {notes: ''}, fields: {notes: 'Phone'}});
  const collision = operation('edit', initial.task, {before: {title: 'Original'}, fields: {title: 'Other'}});
  const merged = [rename, notes].reduce(apply, board);
  assert.deepEqual(merged[0], {...board[0], title: 'Laptop', notes: 'Phone'});
  assert.throws(() => apply(merged, collision), /Another device edited title/);
  assert.equal(apply(merged, inverse(board, rename))[0].notes, 'Phone');
});

test('undoing capture archives the card and can itself be reversed', () => {
  const captured = create('Captured');
  const board = apply([], captured);
  const archive = inverse([], captured);
  assert.equal(apply(board, archive)[0].archived, true);
  assert.equal(apply(apply(board, archive), inverse(board, archive))[0].archived, false);
});

test('malformed IDs, columns, and field mutations are rejected', () => {
  const captured = create('Valid');
  assert.equal(valid(captured), true);
  for (const invalid of [
    {...captured, task: '-'.repeat(36)},
    {...captured, column: 'missing'},
    {...captured, photo: 'invalid'},
    operation('edit', captured.task, {before: {column: 'backlog'}, fields: {column: 'now'}}),
    operation('move', captured.task, {column: 'now', beforeTask: captured.task}),
  ]) assert.equal(valid(invalid), false);
});

test('board undo survives reopening the object and preserves version replay', async () => {
  const {DatabaseSync} = await import('node:sqlite');
  const {TodosBoard} = await import('../todos/object.mjs');
  const database = new DatabaseSync(':memory:');
  const context = {storage: {
    sql: {exec(query, ...args) {
      const statement = database.prepare(query);
      if (statement.columns().length) {
        const rows = statement.all(...args);
        return {toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows.values()};
      }
      statement.run(...args);
    }},
    transactionSync(run) {
      database.exec('BEGIN');
      try {
        const result = run();
        database.exec('COMMIT');
        return result;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    }
  }};
  try {
    const first = create('First');
    const second = {...create('Second'), photo: crypto.randomUUID()};
    assert.ok(valid(second));
    const undo = () => ({kind: 'undo', id: crypto.randomUUID()});
    const emptyUndo = undo();
    const firstUndo = undo();
    const secondUndo = undo();
    let object = new TodosBoard(context);
    assert.equal(object.sync(-1, [emptyUndo]).seq, 0);
    assert.equal(object.sync(0, [first, second, emptyUndo]).seq, 2);
    object = new TodosBoard(context);
    const photoURL = 'https://todos.test/photos/' + second.photo;
    const upload = (data, type) => object.fetch(new Request(photoURL, {
      method: 'PUT', body: new Uint8Array(data), headers: {'Content-Type': type}
    }));
    assert.equal((await object.fetch(new Request(photoURL))).status, 404);
    assert.equal((await upload([0], 'text/plain')).status, 415);
    assert.equal((await upload([0], 'image/jpeg')).status, 415);
    const jpeg = [255, 216, 255, 217];
    assert.equal((await upload(jpeg, 'image/jpeg')).status, 204);
    assert.equal((await upload(jpeg, 'image/jpeg')).status, 204);
    const downloaded = await object.fetch(new Request(photoURL));
    assert.equal(downloaded.headers.get('Content-Type'), 'image/jpeg');
    assert.deepEqual([...new Uint8Array(await downloaded.arrayBuffer())], jpeg);
    const result = object.sync(2, [firstUndo]);
    assert.equal(result.board.find(task => task.id === second.task).photo, second.photo);
    assert.equal(result.seq, 3);
    assert.deepEqual(result.board.filter(task => !task.archived).map(task => task.title), ['First']);
    object = new TodosBoard(context);
    assert.deepEqual(object.sync(3, [firstUndo]), {seq: 3, board: null, rejected: []});
    assert.deepEqual(object.sync(3, [secondUndo]).board.filter(task => !task.archived), []);
    const original = await object.fetch(new Request('https://todos.test/version?seq=2'));
    assert.equal((await original.json()).board.length, 2);
    const latest = await object.fetch(new Request('https://todos.test/version?seq=4'));
    assert.ok((await latest.json()).board.every(task => task.archived));
    const redo = () => ({kind: 'redo', id: crypto.randomUUID()});
    const visible = (...operations) => object.sync(-1, operations).board
      .filter(task => !task.archived).map(task => task.title);
    const firstRedo = redo();
    assert.ok(valid(firstRedo));
    assert.deepEqual(visible(firstRedo), ['First']);
    assert.deepEqual(visible(firstRedo), ['First']);
    assert.deepEqual(visible(redo()), ['First', 'Second']);
    assert.deepEqual(visible(undo()), ['First']);
    assert.deepEqual(visible(redo()), ['First', 'Second']);
    assert.deepEqual(visible(undo(), create('Third'), redo()), ['First', 'Third']);
    const oldEdit = operation('edit', first.task, {
      before: {title: 'An older title'}, fields: {title: 'My offline title'},
    });
    const recovered = await object.reconcile(-1, [oldEdit]);
    assert.equal(recovered.recovering, 0);
    assert.deepEqual(recovered.rejected, []);
    assert.equal(recovered.board.find(card => card.id === first.task).title, 'First');
    const recorded = database.prepare('SELECT op FROM edits WHERE op_id=?').get(oldEdit.id);
    assert.deepEqual(JSON.parse(recorded.op).recovery.original, oldEdit);
    assert.equal((await object.reconcile(-1, [oldEdit])).seq, recovered.seq);
  } finally {
    database.close();
  }
});

test('anchored photo creations retain input order and identity through history replay', () => {
  const a = create('Top', 'today'), b = create('Bottom', 'today');
  const images = [0, 1].map(() => ({...create('', 'today'), photo: crypto.randomUUID(), beforeTask:b.task}));
  const ops = [a, b, ...images];
  assert.ok(ops.every(valid));
  const board = ops.reduce(apply, []);
  assert.deepEqual(board.map(row => row.id), [a.task, ...images.map(image => image.task), b.task]);
  const undone = apply(board, inverse(board, images[1]));
  assert.deepEqual(undone.filter(row=>!row.archived).map(row=>row.id), [a.task, images[0].task, b.task]);
  assert.deepEqual(apply([], {...images[0],beforeTask:crypto.randomUUID()}).map(row=>row.id),[images[0].task]);
  assert.ok(!valid({...images[0], beforeTask:'missing-id'}));
});
