import assert from 'node:assert/strict';
import {devices} from 'playwright/test';

export async function withPublicRowWorkspace(browser, url, observe) {
  const origin = new URL(url).origin;
  // All writes are confined to this test's freshly allocated anonymous demo.
  const seed = await browser.newContext({serviceWorkers:'block'});
  const req = seed.request;
  try {
    const post = async (path, data) => {
      const res = await req.post(origin+'/todos/api/'+path,{headers:{Origin:origin},data});
      assert.equal(res.status(),200,await res.text());
      return res.json();
    };
    const create = async title => {
      const id = crypto.randomUUID();
      const result = await post('sync',{cursor:-1,pending:[
        {id:crypto.randomUUID(),kind:'create',task:id,column:'today',title,notes:''},
      ]});
      assert.deepEqual(result.rejected,[]);
      return id;
    };
    const block = async (card,parent,type,text) => {
      const id=crypto.randomUUID();
      await post('pages/'+card+'/ops',{id:crypto.randomUUID(),kind:'create',block:id,parent,type,text});
      return id;
    };
    const snapshot = async card => {
      const res=await req.get(origin+'/todos/api/pages/'+card);
      assert.equal(res.status(),200,await res.text());
      return (await res.json()).blocks;
    };
    const open = async (card, touch=false) => {
      const ctx=await browser.newContext(touch ? {...devices['Pixel 7'],serviceWorkers:'block'} :
        {viewport:{width:1100,height:800},serviceWorkers:'block'});
      // Same authorized anonymous workspace, no IndexedDB, service worker or prior DOM.
      await ctx.addCookies(await seed.cookies());
      const page=await ctx.newPage();
      await page.goto(origin+'/todos/page-shell?block='+card);
      return [ctx,page];
    };
    return await observe({create,block,snapshot,open,reopenStore:async()=>{}});
  } finally { await seed.close(); }
}

export async function checkPublicRowRoundtrip(browser, url) {
  const {checkRowRoundtrip}=await import('./fixtures/row-roundtrip-contract.mjs');
  const count=await withPublicRowWorkspace(browser, url, checkRowRoundtrip);
  console.log(`Passed ${count} historical projections on the public Worker, typed save and cold browser reopen.`);
  return count;
}
