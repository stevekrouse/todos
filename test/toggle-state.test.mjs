import assert from 'node:assert/strict';
import test from 'node:test';
import {coversFoldedLabel, toggleState} from '../todos/toggle-state.mjs';
function session() {
  const values = new Map();
  return { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
}
test('toggle defaults respect this session, legacy folds and deep-link reveals', () => {
  const storage = session();
  storage.setItem('todos-closed-toggles', '["old"]');
  const toggle = {type: 'toggleHeading2', id: 'shared', startCollapsed: true};
  const old = {type:'toggle', id:'old'};
  const state = toggleState(storage);
  assert.ok(state.isCollapsed(old));
  assert.ok(state.isCollapsed(toggle));
  state.reveal(toggle);
  assert.equal(toggleState(storage).isCollapsed(toggle), false);
  assert.equal(toggleState(session()).isCollapsed(toggle), true);
  assert.equal(state.isCollapsed({...toggle, type:'paragraph'}), false);
  state.set(toggle.id, undefined);
  assert.ok(state.isCollapsed(toggle));
  assert.ok(state.isCollapsed(old));
  assert.equal(state.isCollapsed({type:'toggle',id:'new'}), false);
});

test('only a selection of the entire folded label deletes its subtree', () => {
  const labels = ['', 'A', 'AB', 'A😀Z', 'Heading'];
  const kinds = ['toggle', 'toggleHeading1', 'toggleHeading2', 'toggleHeading3', 'bullet', 'paragraph'];
  for (const label of labels) for (const type of kinds) for (const open of [false, true]) {
    for (let from = 0; from <= label.length; from++) for (let to = from; to <= label.length; to++) {
      for (const endId of ['parent', 'sibling']) {
        const selection = {start:{id:'parent', at:from}, end:{id:endId, at:to}};
        const fullLabel = label !== '' && label.slice(from, to) === label;
        const expected = type.startsWith('toggle') && !open && endId === 'parent' && fullLabel;
        assert.equal(coversFoldedLabel({type, open}, selection, label.length), expected,
          JSON.stringify({type, open, label, from, to, endId}));
      }
    }
  }
});
