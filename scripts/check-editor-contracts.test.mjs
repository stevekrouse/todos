import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {registry,additions,requireCount,observed,continuity,certifySeed} from './check-editor-contracts.mjs';

const digest=s=>createHash('sha256').update(s).digest('hex');
const file='test/fixtures/sample-v1.mjs';
const e={id:'editor.stored-row-roundtrip.v1',law:'editor.sample.v1',entry:file,export:'checkRows',sha256:digest('public sample'),
  intent:'Reopen a saved row without changing its meaning.',exception:'A document import can create multiple rows.',
  sources:['todos/example.mjs'],historicalProjections:3};
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'public-contract-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const put=(p,s)=>{mkdirSync(dirname(join(root,p)),{recursive:true});writeFileSync(join(root,p),s);};
  const index=entries=>put('contracts/editor/index.json',JSON.stringify({format:1,contracts:entries}));
  put(file,'public sample');put('todos/example.mjs','// public fixture');put('README.md','[Rules](contracts/editor/README.md)');put('contracts/editor/README.md','[Index](index.json)');
  put('scripts/check-editor-contracts.mjs','judge');put('test/row-roundtrip.browser.mjs','adapter');
  put('.github/workflows/test.yml','      - name: Check out the target contract authority separately\n        run: held\n      - uses: actions/upload-artifact@v4\n');index([e]);return {root,put,index};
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

test('new authority cannot silently graduate a short-circuiting adapter, weakened judge, or altered launcher',async t=>{
  const a=fixture(t),c=fixture(t);continuity(a.root,c.root);
  c.put('test/row-roundtrip.browser.mjs','return 3;');assert.throws(()=>continuity(a.root,c.root),/judge change/);
  c.put('test/row-roundtrip.browser.mjs','adapter');c.put('scripts/check-editor-contracts.mjs','unchecked judge');assert.throws(()=>continuity(a.root,c.root),/judge change/);
  c.put('scripts/check-editor-contracts.mjs','judge');c.put('.github/workflows/test.yml','no authority');assert.throws(()=>continuity(a.root,c.root),/launcher/);
  await assert.rejects(observed(async()=>3,null,'local',async()=>3,e),/No completed independent/);
  await assert.rejects(observed(async(_b,_o,run)=>{await run({});return 3;},null,'local',async()=>2,e),/projection count/);
  assert.equal(await observed((_b,_o,run)=>run({}),null,'local',async()=>3,e),3);
});
test('an apparently equivalent writer normalization cannot certify an unexercised legacy reading case',()=>{
  const created=new Map([['row',['parent','bullet','1. **Map**']]]);
  const actual={id:'row',parent:'parent',type:'bullet',text:'1. **Map**'};
  certifySeed(created,[actual]);for(const change of [{text:'1. __Map__'},{parent:'elsewhere'},{type:'paragraph'}])
    assert.throws(()=>certifySeed(created,[{...actual,...change}]),/Invalid synthetic seed/);
  assert.throws(()=>certifySeed(created,[]),/missing authored row/);
});
