export const columns = ['now', 'today', 'week', 'backlog', 'icebox', 'done'];
export const isBucket = column => column === 'done' || column === 'icebox';
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);

export const fullCrop = [0, 0, 1, 1];
export const validCrop = r => Array.isArray(r) && r.length === 4 && r.every(Number.isFinite) &&
  r[0] >= 0 && r[1] >= 0 && r[2] > r[0] && r[3] > r[1] && r[2] <= 1 && r[3] <= 1;
export const sameCrop = (a, b) => a == null || b == null ? a == b : a.every((value, i) => value === b[i]);

export const onBoard = task => !!task && !task.parent && !task.archived;

// Keep the board array in manual order; only the two shelf views use recency.
export function bucketNewestFirst(a, b) {
  return (b.bucketEntry ?? 0) - (a.bucketEntry ?? 0);
}

function enterBucket(board, task) {
  if (!isBucket(task.column)) return task;
  const latest = board.reduce((n, card) => Math.max(n, card.bucketEntry ?? 0), 0);
  return { ...task, bucketEntry: latest + 1 };
}

export function apply(board, op) {
  if (op.kind === 'recovery') return board;
  const current = board.find(task => task.id === op.task);
  if (op.kind === 'create') {
    if (current) throw new Error('Task already exists');
    const task = enterBucket(board, {id: op.task, title: op.title, notes: op.notes || '', column: op.column});
    if (op.photo) task.photo = op.photo;
    if (op.imageURL) task.imageURL = op.imageURL;
    const position = op.beforeTask && board.findIndex(item =>
      item.id === op.beforeTask && onBoard(item) && item.column === op.column);
    if (typeof position === 'number' && position >= 0)
      return [...board.slice(0, position), task, ...board.slice(position)];
    return op.prepend ? [task, ...board] : [...board, task];
  }
  if (!current) throw new Error('Task no longer exists');
  if (op.kind === 'reparent') {
    const {archived, ...task} = current;
    const moved = {...task, parent: op.parent};
    return board.map(item => item.id === op.task
      ? (current.parent && !op.parent ? enterBucket(board, moved) : moved) : item);
  }
  if (current.parent) throw new Error('Task is inside another card');
  if (op.kind === 'archive') {
    if (!!current.archived !== op.before && !!current.archived !== op.archived)
      throw new Error('Task deletion status changed');
    return board.map(task => task.id === op.task ? {...task, archived: op.archived} : task);
  }
  if (current.archived) throw new Error('Task is deleted');
  if (op.kind === 'crop') {
    if (!(current.photo || current.imageURL)) throw new Error('The photo moved or was removed');
    if (op.onlyIfUnset && current.crop) return board;
    if (!sameCrop(current.crop, op.before) && !sameCrop(current.crop, op.crop))
      throw new Error('Another device edited the crop');
    return board.map(task => task.id === current.id ? {...task, crop:op.crop} : task);
  }
  if (op.kind === 'edit') {
    if (op.fields.title === '' && !(op.fields.photo ?? current.photo)) throw new Error('Enter a title');
    for (const [key, value] of Object.entries(op.before)) {
      if (key === 'crop') {
        if (!sameCrop(current.crop, value) && !sameCrop(current.crop, op.fields.crop))
          throw new Error('Another device edited the crop');
        continue;
      }
      const previous = key === 'photo' ? current.photo ?? null : current[key];
      if (previous !== value && previous !== op.fields[key])
        throw new Error('Another device edited ' + key);
    }
    return board.map(task => task.id === op.task ? {...task, ...op.fields} : task);
  }
  if (op.kind === 'move') {
    const next = board.filter(task => task.id !== op.task);
    const index = next.findIndex(task => task.id === op.beforeTask && task.column === op.column);
    const moved = {...current, column: op.column};
    if (current.column !== op.column) delete moved.bucketEntry;
    next.splice(index < 0 ? next.length : index, 0,
      current.column !== op.column ? enterBucket(board, moved) : moved);
    return next;
  }
  throw new Error('Unsupported operation');
}

export function validImageURL(value) {
  if (typeof value !== 'string' || value.length > 7600) return false;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}

export function valid(op) {
  if (!op || !uuid(op.id)) return false;
  if (['undo', 'redo'].includes(op.kind)) return true;
  if (!uuid(op.task)) return false;
  const title = value => typeof value === 'string' && !!value.trim() && value.length <= 500;
  const notes = value => typeof value === 'string' && value.length <= 8000;
  if (op.kind === 'create') return (op.photo === undefined || uuid(op.photo)) && (op.imageURL === undefined || (!op.photo && validImageURL(op.imageURL))) && (title(op.title) || (uuid(op.photo) && op.title === '')) && notes(op.notes) && columns.includes(op.column) && (op.prepend === undefined || typeof op.prepend === 'boolean') &&
    (op.beforeTask == null || (uuid(op.beforeTask) && op.beforeTask !== op.task));
  if (op.kind === 'crop') return validCrop(op.crop) && (op.before === null || validCrop(op.before)) &&
    (op.onlyIfUnset === undefined || (op.onlyIfUnset === true && op.before === null));
  if (op.kind === 'move') return columns.includes(op.column) &&
    (op.beforeTask === null || (uuid(op.beforeTask) && op.beforeTask !== op.task));
  if (op.kind === 'archive') return typeof op.archived === 'boolean' && typeof op.before === 'boolean';
  if (op.kind !== 'edit' || !op.fields || !op.before) return false;
  const keys = Object.keys(op.fields);
  return !!keys.length && Object.keys(op.before).length === keys.length && keys.every(key =>
    (key === 'title' ? (op.fields.title === '' || title(op.fields.title)) : key === 'notes' && notes(op.fields.notes)) &&
    typeof op.before[key] === 'string');
}

export function inverse(board, op) {
  const task = board.find(task => task.id === op.task);
  if (op.kind === 'create') return {kind: 'archive', task: op.task, archived: true, before: false};
  if (!task) return null;
  if (op.kind === 'crop') return {kind:'crop', task:op.task, crop:task.crop ?? null, before:op.onlyIfUnset && task.crop ? task.crop : op.crop};
  if (op.kind === 'archive') return {kind: 'archive', task: op.task, archived: !!task.archived, before: op.archived};
  if (op.kind === 'edit') {
    const fields = Object.fromEntries(Object.keys(op.fields).map(key => [key, task[key]]));
    return {kind: 'edit', task: op.task, fields, before: op.fields};
  }
  if (op.kind === 'move') {
    const index = board.indexOf(task);
    return {kind: 'move', task: op.task, column: task.column,
      beforeTask: board.slice(index + 1).find(item => item.column === task.column)?.id ?? null};
  }
  return null;
}

