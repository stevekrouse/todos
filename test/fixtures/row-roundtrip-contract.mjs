import assert from 'node:assert/strict';
import { expect } from 'playwright/test';

// Product contract shared by the public and private Todos builds. The adapter
// supplies disposable persistent storage and fresh, cache-free browsers.
export async function checkRowRoundtrip({create, block, snapshot, reopenStore, open}) {
  const fails = [];

  const rows = [
    ...['1. ', '1) ', '- ', '+ ', '* ', '> ', '>>> ', '# ', '### ', '    '].map(prefix =>
      ({name:'prefix '+JSON.stringify(prefix), raw:prefix+'Map of the lake', text:prefix+'Map of the lake'})),
    ...['---','===','***','___','*** ***','```\nMap of the lake\n```','~~~\nMap of the lake\n~~~'].map(raw =>
      ({name:'line '+JSON.stringify(raw), raw, text:raw})),
    {name:'setext dash',raw:'Map of the lake\n---',text:'Map of the lake\n---'},
    {name:'setext equals',raw:'Map of the lake\n===',text:'Map of the lake\n==='},
    {name:'table',raw:'One | Two\n--- | ---\nHere | there',text:'One | Two\n--- | ---\nHere | there'},
    ...['paragraph','bullet','number','todo','toggle','quote','heading1','heading2','heading3'].map(type =>
      ({name:'same payload in '+type, type, raw:'1. Keep **me**', text:'1. Keep me',marks:[['STRONG','me',null]]})),
    {name:'isolated reference definition',raw:'[draft]: https://example.test/draft',text:'[draft]: https://example.test/draft', marks:[['A','https://example.test/draft','https://example.test/draft']]},
    {name:'old-style reference link',raw:'Visit [here][draft]\n\n[draft]: https://example.test/draft',
      text:'Visit here',marks:[['A','here','https://example.test/draft']]},
    ...['', '1) ', '> '].flatMap(prefix => {
      const u='https://example.test/draft', label='document';
      const linked='['+label+'][draft]', title='[draft]: '+u;
      const marks=[['A',label,u]];
      return [
        {name:'trailing definition whitespace '+prefix,raw:prefix+'Visit '+linked+'\n\n'+title+'  \n',
          text:prefix+'Visit '+label,marks},
        {name:'leading manual break and definition '+prefix,raw:'  \n'+prefix+'Visit '+linked+'\n\n'+title,
          text:'\n'+prefix+'Visit '+label,breaks:1,marks},
        {name:'two manual breaks before more content and definition '+prefix,
          raw:prefix+linked+'  \n  \nEnd\n\n'+title,text:prefix+label+'\n\nEnd',breaks:2,marks},
        {name:'definition first, inferred label plus title '+prefix,
          raw:'[document]: '+u+' "Draft"\n\n'+prefix+'Visit [document]  \n',
          text:prefix+'Visit '+label+'\n',breaks:1,marks,titles:['Draft']},
        {name:'legacy paragraph after definition '+prefix,
          raw:prefix+'Visit '+linked+'\n\n'+title+'\n\nNext  \n',
          text:prefix+'Visit '+label+'\nNext\n',breaks:2,marks},
      ];
    }),
    {name:'escaped characters',raw:'\\* escaped \\# and &amp; &lt; &gt;',text:'* escaped # and & < >'},
    {name:'raw soft break',raw:'A\nB',text:'A\nB'},
    {name:'legacy empty paragraph boundary',raw:'A\n\nB',text:'A\nB',breaks:1},
    {name:'two canonical hard breaks',raw:'One  \n  \nTwo',text:'One\n\nTwo',breaks:2},
    {name:'canonical hard break at row start',raw:'  \nOne',text:'\nOne',breaks:1},
    {name:'canonical hard break at row end',raw:'One  \n',text:'One\n',breaks:1},
    {name:'two canonical hard breaks at end',raw:'One  \n  \n',text:'One\n\n',breaks:2},
    {name:'actual nonbreaking space',raw:'Map\u00a0north', text:'Map\u00a0north'},
    {name:'legacy named entities',raw:'&nbsp;A&nbsp; &amp; B',text:'&nbsp;A&nbsp; & B'},
    {name:'links and marks next to structural lookalike',raw:'1) **Map** _north_ `key` [Trail](https://example.test/map)  \nStill here',
      text:'1) Map north key Trail\nStill here',breaks:1,
      marks:[['STRONG','Map',null],['EM','north',null],['CODE','key',null],['A','Trail','https://example.test/map']]},
    {name:'regular inline formatting',raw:'Map **north** _south_ `key` [Trail](https://example.test/map)',
      text:'Map north south key Trail',marks:[['STRONG','north',null],['EM','south',null],['CODE','key',null],['A','Trail','https://example.test/map']]},
    {name:'raw unescaped HTML mark remains compatible',raw:'<strong>Old note</strong>',text:'Old note',marks:[['STRONG','Old note',null]]},
    {name:'code row stays literal',type:'code',raw:'1. **Keep this literal**',text:'1. **Keep this literal**'},
  ];
  function capture(field) {
    return field.evaluate(el => {
      const read = node => node.nodeType === 3 ? node.nodeValue :
        node.nodeName === 'BR' ? (node.classList.contains('ProseMirror-trailingBreak') ? '' : '\n') :
        [...node.childNodes].map(read).join('');
      const marks = Array.from(el.querySelectorAll('strong,em,code,s,a'), n => [n.tagName,n.textContent,n.getAttribute('href')]);
      return {text:read(el), breaks:el.querySelectorAll('br:not(.ProseMirror-trailingBreak)').length, marks};
    });
  }
  async function expectProjection(row, field, values, description) {
    const { type = 'bullet', text, breaks = 0, marks = [] } = values;
    try {
      const actual = await capture(field);
      assert.equal(await row.getAttribute('data-type'),type);
      assert.deepEqual(actual,{text,breaks,marks});
      if (values.titles) assert.deepEqual(await field.locator('a').evaluateAll(links => links.map(a => a.title)), values.titles);
    } catch {
      fails.push({description,actual:{type:await row.getAttribute('data-type'),...await capture(field)}, expected:{type,text,breaks,marks}});
    }
  }
  function located(p,id) {
    const row=p.locator('[data-block-id="'+id+'"]');
    return [row,row.locator('[data-block-text]')];
  }
  const historical = await create('Persisted literal cases');
  const legacyIds = await Promise.all(rows.map(o=>block(historical,historical,o.type || 'bullet',o.raw)));
  // Open fresh contexts on the same persistent rows. The private adapter also
  // restarts its Durable Object over the same SQLite database. Reading these
  // historical payloads must not rewrite text, revision, ordering or ancestry.
  const preRead = await snapshot(historical);
  await reopenStore();
  for (const [i,touch] of [false,true].entries()) {
    const [ctx,p]=await open(historical,touch);
    await p.locator('.todo-prose').waitFor();
    await located(p,legacyIds[0])[0].waitFor();
    for(const [j,o] of rows.entries()) await expectProjection(...located(p,legacyIds[j]),o,'cold historical '+i+': '+o.name);
    await ctx.close();
  }
  assert.deepEqual(await snapshot(historical),preRead,'reading old rows must not modify the database');
  const live = await create('Round trip from visible typing');
  const id = await block(live,live,'bullet','Map of the lake');
  const multi = await block(live,live,'paragraph','Two manual breaks');
  const neighbor = await block(live,live,'paragraph','Next row unchanged');
  const [warm,p]=await open(live);
  let pair=located(p,id);
  await pair[1].click();
  await p.keyboard.press('Home');
  for (const k of ['1',')',' ']) await p.keyboard.insertText(k);
  await expectProjection(...pair,{text:'1) Map of the lake'},'before saving');
  await expect.poll(async()=> (await snapshot(live)).find(b=>b.id===id)?.text).toBe('1) Map of the lake');
  await expectProjection(...pair,{text:'1) Map of the lake'},'after ACK');
  let multiPair = located(p,multi);
  await multiPair[1].click();
  await p.keyboard.press('End');
  await p.keyboard.press('Shift+Enter');
  await p.keyboard.press('Shift+Enter');
  await p.keyboard.type('1) A literal after both breaks');
  const multiExpected = {type:'paragraph',text:'Two manual breaks\n\n1) A literal after both breaks',breaks:2};
  await expectProjection(...multiPair,multiExpected,'two typed breaks, before ACK');
  await expect.poll(async()=> (await snapshot(live)).find(b=>b.id===multi)?.text)
    .toBe('Two manual breaks  \n  \n1) A literal after both breaks');
  await expectProjection(...multiPair,multiExpected,'two typed breaks, after ACK');
  await warm.close();
  await reopenStore();
  const [cold,next]=await open(live);
  pair=located(next,id);
  await pair[0].waitFor();
  await expectProjection(...pair,{text:'1) Map of the lake'},'fresh context after save');
  multiPair = located(next,multi);
  await expectProjection(...multiPair,multiExpected,'two typed breaks in fresh context');
  await expect(located(next,neighbor)[1]).toHaveText('Next row unchanged');
  // Structural Markdown paste must still create separate typed rows.
  const draft=next.locator('[data-trailing] [data-block-text]').last();
  await draft.click();
  await draft.evaluate(el=>{
    const transfer=new DataTransfer();
    transfer.setData('text/plain','# Groceries\n- apples\n- **milk**');
    el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:transfer,bubbles:true,cancelable:true}));
  });
  await expect(next.locator('[data-type=heading1] [data-block-text]')).toHaveText('Groceries');
  await expect(next.locator('[data-type=bullet] [data-block-text]').filter({hasText:'apples'})).toHaveText('apples');
  await expect(next.locator('[data-type=bullet] [data-block-text] strong').filter({hasText:'milk'})).toHaveText('milk');
  await cold.close();
  if(fails.length) throw new Error(JSON.stringify({failures:fails.length,examples:fails},null,2));
  return rows.length * 2;
}
