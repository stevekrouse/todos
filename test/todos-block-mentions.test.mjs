import assert from 'node:assert/strict';
import test from 'node:test';
import {indexMention, mentionResults} from '../todos/block-mentions.mjs';
import {triggerAt} from '../todos/page-typeahead.mjs';
const uid = n => '00000000-0000-0000-0000-' + String(n).padStart(12, '0');
const mention = (n,text,version=n,context='') => indexMention({id:uid(n),type:'bullet',text,version},context);

test('recent results retain distinct block IDs and omit the current row', () => {
  const index = [mention(1,'Trip'), mention(2,'Trip'), mention(3,'Current')];
  assert.deepEqual(mentionResults(index,'',uid(3)).map(x=>x.id), [uid(2),uid(1)]);
});

test('query prefers title, handles typos, and matches body terms', () => {
  const index = [mention(1,'Airport shuttle',1,'Transport'), mention(2,'Hotel\nCall airport shuttle',2)];
  assert.deepEqual(mentionResults(index,'airprot',null).map(x=>x.id), [uid(1),uid(2)]);
  assert.deepEqual(mentionResults(index,'transport',null).map(x=>x.id), [uid(1)]);
  assert.deepEqual(mentionResults(index,'not a match',null), []);
});

test('mention tokens support accented letters and do not catch email or URLs', () => {
  assert.equal(triggerAt('See @café',9)?.query,'café');
  for (const line of ['a+c@mycompany','https://example.test/@people'])
    assert.equal(triggerAt(line,line.length),undefined);
});

test('leading title matches survive every typed prefix and beat newer notes and later occurrences', () => {
  const target = mention(1,'Transit ideas',1);
  const decoyTitles = ['Notes about Transit ideas', 'Transit idea bank', 'Transit ideas archive',
    'New transit ideas', 'Transit: platform routes', 'Ideas for the new park'];
  const decoys = Array.from({length:24}, (_,i) =>
    mention(i+2,decoyTitles[i % decoyTitles.length]+' '+i+'\nTransit ideas '+i, 5000+i));
  const longer = mention(90,'Transit ideas archive',1);
  const index = [...decoys, target, longer, mention(91,'Current',9999), mention(92,'Hotel\nTransit ideas',9999)];
  for (let end = 1; end <= 'Transit ideas'.length; end++) {
    const prefix = 'Transit ideas'.slice(0,end);
    const results = mentionResults(index,prefix,uid(91));
    assert.equal(results[0]?.id,target.id,JSON.stringify(prefix));
  }
  assert.equal(mentionResults(index,'Transit ideas',uid(91))[0].id,target.id);
  assert.ok(mentionResults([target], 'transit idesa', null).some(x=>x.id===target.id));
});
