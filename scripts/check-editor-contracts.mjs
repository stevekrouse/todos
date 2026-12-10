import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync,lstatSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const here=fileURLToPath(import.meta.url), catalog='contracts/editor/index.json';
const seed={id:'editor.stored-row-roundtrip.v1',law:'editor.classified-row-retains-meaning.v1',
  entry:'test/fixtures/row-roundtrip-contract.mjs',export:'checkRowRoundtrip',historicalProjections:118,
  sha256:'6b49cfa3816aa282c087a354d85f9af7f2808a3014741c7e4b6a4f50d4708299'};
// Already-public precursor; only the installation PR may obtain v1 from a registry-free base.
const precursor='a9c75072c55e7da4b1d57f2150139ca77d4393be';
const sha=b=>createHash('sha256').update(b).digest('hex');
const read=(root,p)=>readFileSync(join(root,p));
const rev=root=>execFileSync('git',['-C',root,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
function regular(root,p) {
  assert(!p.includes('..')&&!p.includes('\\')&&!p.startsWith('/'),'Use a repository-relative file');
  const absolute=resolve(root,p); assert(lstatSync(absolute).isFile()&&realpathSync(absolute)===absolute,'Expected a regular non-symlink file: '+p);
}
function core(root,entry) {
  regular(root,entry.entry);assert.equal(sha(read(root,entry.entry)),entry.sha256,'Canonical bytes changed: '+entry.id);
}
export function registry(root,{bootstrap=false,authoritySha}={}) {
  if(bootstrap&&!existsSync(join(root,catalog))){
    assert.equal(authoritySha,precursor,'Unrecognized authority without a registry');
    core(root,seed);return {entries:[seed],bootstrap:true};
  }
  regular(root,catalog);const doc=JSON.parse(read(root,catalog));
  assert.equal(doc.format,1);assert(Array.isArray(doc.contracts)&&doc.contracts.length,'Empty contracts');
  const seen=new Set(),paths=new Set(),entries=doc.contracts;
  for(const e of entries){
    assert(/^[a-z][a-z0-9.-]*\.v[1-9][0-9]*$/.test(e.id)&&!seen.has(e.id),'Invalid or duplicate contract ID');seen.add(e.id);
    assert(typeof e.law==='string'&&e.law.length>5&&e.intent?.length>10&&e.exception?.length>10,'Explain the law and exception');
    assert(/^test\/fixtures\/[a-z0-9-]+\.mjs$/.test(e.entry)&&!paths.has(e.entry),'Use a distinct self-contained public fixture module');paths.add(e.entry);
    assert(/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(e.export)&&/^[a-f0-9]{64}$/.test(e.sha256),'Missing export or digest');
    assert(Number.isSafeInteger(e.historicalProjections)&&e.historicalProjections>0,'Declare a nonzero expected projection count');
    assert(Array.isArray(e.sources)&&e.sources.length>0,'Missing implementation routes');
    for(const p of e.sources){assert(/^todos\/[a-z0-9-]+\.mjs$/.test(p));regular(root,p);}
    core(root,e);
  }
  assert(seen.has(seed.id),'Missing initial retained contract');return {entries,bootstrap:false};
}
export function additions(previous,next){
  const candidates=new Map(next.entries.map(e=>[e.id,e]));
  for(const old of previous.entries){
    const incoming=candidates.get(old.id);assert(incoming,'Established contract removed: '+old.id);
    if(previous.bootstrap) for(const [k,v] of Object.entries(seed))assert.deepEqual(incoming[k],v,'Bootstrap anchor mismatch: '+k);
    else assert.deepEqual(incoming,old,'Published contract or intent changed: '+old.id+'; add a new version');
    candidates.delete(old.id);
  }
  return [...candidates.values()];
}
const workerStamp=s=>s.match(/data-todos-release="([a-f0-9]{16})"/)?.[1];
async function verifyBuild(root,url){
  const expected=[];
  for(const [asset,path] of [['shell','/todos/'],['page-shell','/todos/page-shell']]){
    const bytes=read(root,'generated/images/todos/'+asset+'.txt'),stamp=workerStamp(bytes.toString());
    assert(stamp,'Missing '+asset+' release stamp');
    const response=await fetch(new URL(path,url),{redirect:'error'});assert.equal(response.status,200);
    assert.equal(workerStamp(await response.text()),stamp,'Local Worker is not serving the built candidate '+asset);
    expected.push({asset,stamp,sha256:sha(bytes)});
  }
  assert.equal(expected[0].stamp,expected[1].stamp,'Mixed board and editor builds');return expected;
}
export function requireCount(entry,actual){
  assert.equal(actual,entry.historicalProjections,'Incomplete projection count: '+entry.id);
}
async function main(candidate,authority,origin,file) {
  const c=realpathSync(candidate),a=realpathSync(authority),url=new URL(origin);
  assert(url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname),'Replay writes only to a disposable local Worker');
  const authoritySha=rev(a),candidateSha=rev(c);
  for(const [fromCI,built] of [[process.env.AUTHORITY_SHA,authoritySha],[process.env.CANDIDATE_SHA,candidateSha]])if(fromCI)assert.equal(built,fromCI,'Wrong git checkout');
  const previous=registry(a,{bootstrap:true,authoritySha}),next=registry(c),added=additions(previous,next);
  const {chromium}=await import('playwright');const browser=await chromium.launch();const results=[];
  const report={authoritySha,candidateSha,bootstrap:previous.bootstrap,browser:'Chromium desktop and touch-emulated; fresh browser, same local Worker',results};
  try{
    report.served=await verifyBuild(c,url);
    const run=async(group,root,adapterRoot,e)=>{
      const module=await import(pathToFileURL(join(root,e.entry)));
      const {withPublicRowWorkspace}=await import(pathToFileURL(join(adapterRoot,'test/row-roundtrip.browser.mjs')));
      assert.equal(typeof module[e.export],'function');assert.equal(typeof withPublicRowWorkspace,'function');
      const result={id:e.id,group,law:e.law,digest:e.sha256,oracleSha:rev(root),adapterSha:rev(adapterRoot),ok:false};
      results.push(result);
      const count=await withPublicRowWorkspace(browser,url.origin,module[e.export]);
      requireCount(e,count);Object.assign(result,{ok:true,historicalProjections:count});
      console.log(group+': '+e.id+' '+count+' historical projections and composite journey; '+e.sha256);
    };
    for(const e of previous.entries)await run('retained',a,previous.bootstrap?c:a,e);
    // Candidate-owned expectations may be tried but never substitute for accepted expectations.
    for(const e of added)await run('proposed',c,c,e);
    assert.equal(results.length,previous.entries.length+added.length);
    if(!previous.bootstrap&&sha(read(a,'test/row-roundtrip.browser.mjs'))!==sha(read(c,'test/row-roundtrip.browser.mjs')))
      for(const e of previous.entries)await run('proposed-adapter',a,c,e);
  }finally{await browser.close();writeFileSync(resolve(file),JSON.stringify(report,null,2)+'\n');}
}
if(process.argv[1]&&resolve(process.argv[1])===here){
  const args=process.argv.slice(2);assert.equal(args.length,4,'candidate checkout, authority checkout, local Worker origin, receipt path');
  await main(...args);
}
