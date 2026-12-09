import { isBucket } from './model.mjs';

// Upgrade older snapshots from recorded board operations. A same-column
// reorder/edit is not an entry, and the log sequence resolves ties reliably.
export function hydrateBucketEntries(sql, board) {
  const missing = board.filter(card => isBucket(card.column) && !Number.isSafeInteger(card.bucketEntry));
  if (!missing.length) return board;
  const rows = sql.exec(`
    SELECT seq, json_extract(op, '$.task') AS id, json_extract(op, '$.column') AS column
    FROM edits
    WHERE json_extract(op, '$.task') IN (SELECT value FROM json_each(?))
      AND (
        json_extract(op, '$.kind') = 'create'
        OR (json_extract(op, '$.kind') = 'move'
          AND json_extract(inverse, '$.column') IS NOT json_extract(op, '$.column'))
        OR (json_extract(op, '$.kind') = 'reparent'
          AND json_extract(op, '$.fromParent') IS NOT NULL
          AND json_extract(op, '$.parent') IS NULL)
      )
    ORDER BY seq`, JSON.stringify(missing.map(card => card.id)));
  const current = new Map(missing.map(card => [card.id, card.column]));
  const rank = new Map(missing.map(card => [card.id, 0]));
  for (const {id, seq, column} of rows) {
    if (!column || current.get(id) === column) rank.set(id, seq);
  }
  return board.map(card => rank.has(card.id) ? {...card, bucketEntry:rank.get(card.id)} : card);
}
