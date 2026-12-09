import {conversionTypes} from './block-conversion.mjs';
import { columns } from './model.mjs';
import { importNotes } from './page-migration.mjs';
import { pack, unpack } from './page-sequence.mjs';

export const boardOwner = Object.freeze({ id: 'owner', name: 'You', image: null, owner: true });
export const types = new Set(conversionTypes);
export const uuid = (s) =>
  typeof s === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(s);
export const fail = (status, error, extra = {}) => {
  throw Object.assign(new Error(error), { status, extra });
};
export const need = (ok, message = 'Invalid request', status = 400) => {
  if (!ok) fail(status, message);
};
const orderBy = (a, b) => a.ord - b.ord || a.id.localeCompare(b.id);

export function schema(sql) {
  const statements = [
    'CREATE TABLE IF NOT EXISTS page_counter (name TEXT PRIMARY KEY,n INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS page_blocks (id TEXT PRIMARY KEY,parent TEXT,type TEXT NOT NULL,ord INTEGER NOT NULL,checked INTEGER NOT NULL DEFAULT 0,version INTEGER NOT NULL,column_name TEXT,photo TEXT,deleted INTEGER NOT NULL DEFAULT 0)',
    'CREATE TABLE IF NOT EXISTS page_photo_crops (block TEXT PRIMARY KEY, rect TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS page_collapsed_defaults (block TEXT PRIMARY KEY)',
    'CREATE INDEX IF NOT EXISTS page_children ON page_blocks(parent,ord)',
    'CREATE TABLE IF NOT EXISTS page_texts (version INTEGER PRIMARY KEY,block TEXT NOT NULL,text TEXT NOT NULL,atoms TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS page_legacy (id TEXT PRIMARY KEY,notes TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS page_joins (source TEXT PRIMARY KEY,target TEXT NOT NULL,cut INTEGER NOT NULL,merged INTEGER NOT NULL,ord INTEGER NOT NULL)',
    'CREATE INDEX IF NOT EXISTS page_joins_target ON page_joins(target)',
    'CREATE TABLE IF NOT EXISTS page_unjoins (source TEXT NOT NULL,target TEXT NOT NULL,first INTEGER NOT NULL,last INTEGER NOT NULL,ord INTEGER NOT NULL,PRIMARY KEY(source,target,first))',
    'CREATE TABLE IF NOT EXISTS page_splits (source TEXT,target TEXT UNIQUE,cut INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS page_threads (id TEXT PRIMARY KEY,block TEXT NOT NULL,page TEXT NOT NULL,anchor TEXT,quote TEXT NOT NULL,resolved INTEGER NOT NULL,creator TEXT NOT NULL)',
    'CREATE INDEX IF NOT EXISTS page_threads_by_block ON page_threads(block)',
    'CREATE INDEX IF NOT EXISTS page_threads_by_page ON page_threads(page)',
    'CREATE TABLE IF NOT EXISTS page_comments (id TEXT PRIMARY KEY,thread TEXT NOT NULL,parent TEXT,text TEXT NOT NULL,actor TEXT NOT NULL,createdAt TEXT NOT NULL,updatedAt TEXT NOT NULL,deleted INTEGER NOT NULL DEFAULT 0)',
    'CREATE INDEX IF NOT EXISTS page_comment_order ON page_comments(thread,createdAt)',
    'CREATE TABLE IF NOT EXISTS page_logs (seq INTEGER PRIMARY KEY,opid TEXT UNIQUE NOT NULL,actor TEXT NOT NULL,page TEXT NOT NULL,block TEXT,kind TEXT NOT NULL,detail TEXT NOT NULL,inverse TEXT,undone INTEGER NOT NULL DEFAULT 0,date TEXT NOT NULL)',
    'CREATE INDEX IF NOT EXISTS page_log_history ON page_logs(page,seq)',
    'CREATE TABLE IF NOT EXISTS page_epochs (page TEXT PRIMARY KEY,revision INTEGER NOT NULL)',
  ];
  for (const stmt of statements) sql.exec(stmt);
}

export class PageStore {
  constructor(sql) {
    this.sql = sql;
  }
  rows(q, ...args) {
    return this.sql.exec(q, ...args).toArray();
  }
  one(q, ...args) {
    return this.rows(q, ...args)[0];
  }
  run(q, ...args) {
    return this.sql.exec(q, ...args);
  }
  next(key) {
    return this.one(
      'INSERT INTO page_counter VALUES (?,1) ON CONFLICT(name) DO UPDATE SET n=n+1 RETURNING n',
      key,
    ).n;
  }
  tree() {
    const all = this.rows(`SELECT b.*, d.block IS NOT NULL AS start_collapsed, c.rect AS crop_rect
      FROM page_blocks b LEFT JOIN page_collapsed_defaults d ON d.block=b.id
      LEFT JOIN page_photo_crops c ON c.block=b.id`);
    this.nodes = new Map(all.map((x) => [x.id, x]));
    this.children = new Map();
    for (const node of all) {
      if (!this.children.has(node.parent)) this.children.set(node.parent, []);
      this.children.get(node.parent).push(node);
    }
    for (const list of this.children.values()) list.sort(orderBy);
  }
  chain(id, includeDeleted = false) {
    const chain = [];
    const seen = new Set();
    while (id) {
      const node = this.nodes.get(id);
      if (!node || (!includeDeleted && node.deleted) || seen.has(id)) return [];
      seen.add(id);
      chain.push(node);
      id = node.parent;
    }
    return chain;
  }
  pageOf(id) {
    return this.chain(id).find((x) => x.type === 'page');
  }
  nearestParentPage(id) {
    return this.pageOf(this.nodes.get(id)?.parent);
  }
  descend(id, stopAtPages = false) {
    const result = [];
    const stack = [...(this.children.get(id) || [])].reverse();
    while (stack.length) {
      const node = stack.pop();
      if (node.deleted) continue;
      result.push(node);
      if (!stopAtPages || node.type !== 'page') {
        for (const child of [...(this.children.get(node.id) || [])].reverse()) stack.push(child);
      }
    }
    return result;
  }
  require(id) {
    need(this.chain(id).length, 'Page not found', 404);
  }
  clientText(_actor, block, version) {
    return this.textAt(block, version);
  }
  textAt(block, version) {
    const row = this.one('SELECT * FROM page_texts WHERE block=? AND version=?', block, version);
    need(row, 'This text version is unavailable. Your draft was kept.', 409);
    return { text: row.text, ids: unpack(row.atoms) };
  }
  putText(id, value, version) {
    this.run('INSERT INTO page_texts VALUES (?,?,?,?)', version, id, value.text, pack(value.ids));
    this.run('UPDATE page_blocks SET version=? WHERE id=?', version, id);
    return version;
  }
  addNode(
    {
      id = crypto.randomUUID(),
      parent = null,
      type,
      text = '',
      checked = false,
      order = 0,
      column = null,
      photo = null,
      deleted = false,
    },
    existingText,
  ) {
    const version = this.next('text');
    this.run(
      'INSERT INTO page_blocks VALUES (?,?,?,?,?,?,?,?,?)',
      id,
      parent,
      type,
      order,
      +checked,
      version,
      column,
      photo,
      +deleted,
    );
    this.putText(
      id,
      existingText || { text, ids: Array.from({ length: text.length }, (_, i) => version + ':' + i) },
      version,
    );
    return id;
  }
  initialize() {
    if (this.one("SELECT n FROM page_counter WHERE name='imported'")) return;
    // Register just the card identities/ordering in one SQL statement. A full
    // personal board can contain 1.5 MB of Markdown; parse only an opened card.
    this.run(`INSERT OR IGNORE INTO page_blocks
      SELECT json_extract(t.value,'$.id'),NULL,'page',CAST(t.key AS INTEGER),0,0,
        json_extract(t.value,'$.column'),json_extract(t.value,'$.photo'),COALESCE(json_extract(t.value,'$.archived'),0)
      FROM board b, json_each(b.state) t WHERE b.id=1`);
    this.run(`INSERT OR IGNORE INTO page_photo_crops
      SELECT json_extract(t.value,'$.id'),json_extract(t.value,'$.crop') FROM board b,json_each(b.state) t
      WHERE b.id=1 AND json_type(t.value,'$.crop')='array'`);
    this.next('imported');
  }
  importTask(task, order) {
    this.run(
      "INSERT OR IGNORE INTO page_blocks VALUES (?,NULL,'page',?,0,0,?,?,?)",
      task.id,
      order,
      task.column,
      task.photo || null,
      +!!task.archived,
    );
  }
  materialize(id) {
    const node = this.nodes.get(id);
    if (!node || node.version) return;
    const task = this.one(
      `SELECT t.value FROM board b,json_each(b.state) t
      WHERE b.id=1 AND json_extract(t.value,'$.id')=?`,
      id,
    );
    need(task, 'Missing original card', 409);
    const data = JSON.parse(task.value),
      title = data.title,
      version = this.next('text');
    this.putText(
      id,
      { text: title, ids: Array.from({ length: title.length }, (_, i) => version + ':' + i) },
      version,
    );
    this.run('INSERT OR IGNORE INTO page_legacy VALUES (?,?)', id, data.notes || '');
    const counters = new Map();
    const add = (parent, type, text, checked = false) => {
      const order = counters.get(parent) || 0;
      counters.set(parent, order + 1);
      return this.addNode({ parent, type, text, checked, order });
    };
    if (data.notes) importNotes(data.notes, id, add);
    if (!counters.has(id)) add(id, 'paragraph', '');
    this.tree();
  }
  position(id, parent, before, column = null) {
    if (parent === null) need(columns.includes(column), 'Choose a board column');
    else need(this.chain(parent).length, 'Destination no longer exists', 409);
    need(before == null || uuid(before));
    const list = (this.children.get(parent) || []).filter(
      (x) => !x.deleted && x.id !== id && (parent !== null || x.column_name === column),
    );
    const index = before == null ? list.length : list.findIndex((x) => x.id === before);
    need(index >= 0, 'Destination has moved. Choose a new position.', 409);
    list.splice(index, 0, { id });
    for (let i = 0; i < list.length; i++) {
      if (list[i].id === id)
        this.run(
          'UPDATE page_blocks SET parent=?,ord=?,column_name=? WHERE id=?',
          parent,
          i,
          column,
          id,
        );
      else if (list[i].ord !== i) this.run('UPDATE page_blocks SET ord=? WHERE id=?', i, list[i].id);
    }
  }
  nextSibling(node) {
    const siblings = (this.children.get(node.parent) || []).filter(
      (x) => !x.deleted && (node.parent !== null || x.column_name === node.column_name),
    );
    return siblings[siblings.findIndex((x) => x.id === node.id) + 1]?.id || null;
  }
  setCrop(id, crop) {
    if (crop == null) this.run('DELETE FROM page_photo_crops WHERE block=?', id);
    else this.run('INSERT OR REPLACE INTO page_photo_crops VALUES (?,?)', id, JSON.stringify(crop));
  }
  view(node) {
    const text = this.label(node.id);
    return {
      id: node.id,
      parent: node.parent,
      type: node.type,
      order: node.ord,
      text,
      checked: !!node.checked,
      ...(node.type.startsWith('toggle') && node.start_collapsed ? { startCollapsed: true } : {}),
      ...(node.crop_rect ? {crop: JSON.parse(node.crop_rect)} : {}),
      ...(node.type === 'photo' && node.photo ? { hasPhoto: true } : {}),
      ...(node.type !== 'photo' && node.photo ? { hasStoredMedia: true } : {}),
      version: node.version,
    };
  }
  touch(id) {
    if (id)
      this.run(
        'INSERT INTO page_epochs VALUES (?,1) ON CONFLICT(page) DO UPDATE SET revision=revision+1',
        id,
      );
  }
  label(id) {
    const row = this.one(
      'SELECT t.text FROM page_blocks b JOIN page_texts t ON t.version=b.version WHERE b.id=?',
      id,
    );
    if (row) return row.text;
    return (
      this.one(
        "SELECT json_extract(t.value,'$.title') AS title FROM board b,json_each(b.state) t WHERE b.id=1 AND json_extract(t.value,'$.id')=?",
        id,
      )?.title || 'Untitled'
    );
  }
}
