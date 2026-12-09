import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mentionReferenceId,mentionLabel} from '../todos/mention-reference.mjs';
const base='https://mentions.example/todos/';
const id='d18fde45-c669-4d60-ac76-556f8bf42361';
const relative='/todos/b/'+id;
test('select only the existing canonical @reference convention',()=>{
  assert.equal(mentionReferenceId(relative,'@Old label',base),id);
  assert.equal(mentionReferenceId('https://mentions.example'+relative,'@Old label',base),id);
  for (const [href,label] of [
    [relative,'Authored label'], [relative+'?view=other','@Other'], [relative+'#part','@Other'],
    ['https://other.example'+relative,'@External'], ['mailto:other@example.test','@Contact'],
    ['/todos/b/anything','@Other'], [relative+'/','@Other'], [relative,'tomorrow'],
  ]) assert.equal(mentionReferenceId(href,label,base),undefined);
});
test('old label remains available when target has no replacement',()=>{
  assert.equal(mentionLabel('\n\n  Renamed target \nBody'),'@Renamed target');
  assert.equal(mentionLabel('x'.repeat(300)).length,97);
  assert.equal(mentionLabel(' \n \t '),undefined);
});
