import assert from 'node:assert/strict';
import test from 'node:test';
import {indexCard, searchCards} from '../todos/search.mjs';

test('search prioritizes titles, then favors recent edits and boosts repeat matches', () => {
  const cards = [
    {id:'repeated', title:'Mindstorms Mindstorms', notes:''},
    {id:'recent', title:'Mindstorms review', notes:''},
    {id:'body', title:'Reading list', notes:'Mindstorms '.repeat(15)},
    {id:'other', title:'Lunch', notes:''},
  ].map(indexCard);
  const edited = new Map([['repeated', Date.parse('2026-10-01')], ['recent', Date.parse('2026-11-24')],
    ['body', Date.parse('2026-11-25')]]);
  const ids = (query, dates) => searchCards(cards, query, dates).map(({card}) => card.id);
  assert.deepEqual(ids('mindstoms', edited), ['recent', 'repeated', 'body']);
  assert.deepEqual(ids('mindstorms', new Map()), ['repeated', 'recent', 'body']);
  assert.deepEqual(ids('mindtsorms', edited), ['recent', 'repeated', 'body']);
});
