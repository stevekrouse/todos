import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {registry,additions,requireCount} from './check-editor-contracts.mjs';

const digest=s=>createHash('sha256').update(s).digest('hex');
const file='test/fixtures/sample-v1.mjs';
const e={id:'editor.stored-row-roundtrip.v1',law:'editor.sample.v1',entry:file,export:'checkRows',sha256:digest('public sample'),
  intent:'Reopen a saved row without changing its meaning.',exception:'A document import can create multiple rows.',
  sources:['todos/example.mjs'],historicalProjections:3};
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'public-contract-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const put=(p,s)=>{mkdirSync(dirname(join(root,p)),{recursive:true});writeFileSync(join(root,p),s);};
  const index=entries=>put('contracts/editor/index.json',JSON.stringify({format:1,contracts:entries}));
  put(file,'public sample');put('todos/example.mjs','// public fixture');index([e]);return {root,put,index};
}
test('validate actual bytes and real source routes, not the claimed hash alone',t=>{
  const {root,put,index}=fixture(t);assert.equal(registry(root).entries.length,1);
  put(file,'silently changed');assert.throws(()=>registry(root),/Canonical bytes changed/);
  put(file,'public sample');index([{...e,sources:['todos/missing.mjs']}]);assert.throws(()=>registry(root));
  index([e,e]);assert.throws(()=>registry(root),/duplicate/);
});
test('accepted entries survive admission; absence, weaker expectations and zero observations fail',t=>{
  const {root,put,index}=fixture(t),base=registry(root);
  assert.throws(()=>additions(base,{entries:[]}),/removed/);
  assert.throws(()=>additions(base,{entries:[{...e,historicalProjections:1}]}),/changed/);
  const v2={...e,id:'editor.stored-row-roundtrip.v2',entry:'test/fixtures/sample-v2.mjs',sha256:digest('new test')};
  put(v2.entry,'new test');index([e,v2]);assert.deepEqual(additions(base,registry(root)),[v2]);
  assert.throws(()=>requireCount(e,0),/Incomplete/);requireCount(e,3);
});
test('an arbitrary registry-free checkout cannot present itself as the original authority',t=>{
  const {root}=fixture(t);rmSync(join(root,'contracts/editor/index.json'));
  assert.throws(()=>registry(root,{bootstrap:true,authoritySha:'0'.repeat(40)}),/Unrecognized authority/);
});
