import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { devices, expect } from 'playwright/test';
import { markers } from './markdown-shortcuts.browser.mjs';

const rowStates = [
  {name:'new draft'}, {name:'saved paragraph'}, {name:'nested saved paragraph', nested:true},
  {name:'saved plain suffix', source:'Keep these words', visible:'Keep these words'},
  {name:'saved marked suffix', nested:true,
    source:'**Bold** *italic* `code` [link](https://example.test)',
    visible:'Bold italic code link'},
  {name:'saved prefix boundaries', boundary:true},
];
const boundaryRows = [
  ['paragraph','**\\*Keep this**'],
  ['paragraph','`*literal` remainder'],
  ['code','Keep this'],
  ['paragraph','Keep this'],
  ['paragraph','\\*Xright'],
  ['bullet','Keep this'],
  ['bullet',''],
  ['paragraph','\\*Saved suffix'],
  ['paragraph','Keep **this**'],
];
export async function checkMarkdownContexts(browser, url) {
  const started = Date.now();
  const origin = new URL(url).origin;
  await mkdir('test-results', {recursive:true});
  const checks = await Promise.allSettled([false, true].flatMap(touch => [false, true].map(standalone =>
    exercise(touch, standalone))));
  const errors = checks.filter(check => check.status === 'rejected').map(check => check.reason);
  if (errors.length) {
    for (const error of errors) console.error(error);
    throw new Error('Markdown editor scenario failures in ' + errors.length + ' of four contexts');
  }
  const count = checks.reduce((total, check) => total + check.value, 0);
  assert.equal(count, 256, 'All listed editor contexts must actually run');
  console.log('Passed ' + count + ' Markdown editor scenarios in ' +
    ((Date.now() - started) / 1000).toFixed(1) + ' s (browser keyboard and touch/text-input emulation).');

  async function exercise(touch, standalone) {
    const context = await browser.newContext(touch ? devices['Pixel 7'] : {});
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      const name = (touch ? 'touch' : 'desktop') + ' ' + (standalone ? 'standalone' : 'card dialog');
      const failures = [];
      let passed = 0;
      for (const {name:state, nested, boundary, source = '', visible = ''} of rowStates) {
        console.log('Markdown scenario context:', name, state);
        const title = 'Markdown context: ' + state;
        await page.goto(origin + '/todos/');
        await page.getByRole('button', {name:'Add task to Today', exact:true}).first().click();
        const titleField = page.getByRole('textbox', {name:'New task title in Today'});
        await titleField.fill(title);
        await titleField.press('Enter');
        let card;
        await expect.poll(async () => {
          const response = await page.request.post(origin+'/todos/api/sync', {
            headers:{Origin:origin}, data:{cursor:-1,pending:[]},
          });
          assert.equal(response.status(),200);
          card = (await response.json()).board.find(entry=>entry.title===title)?.id;
          return Boolean(card);
        }).toBe(true);

        const api = origin + '/todos/api/pages/' + card;
        const ids = [];
        let parent = card;
        async function create(type, text) {
          const block = crypto.randomUUID();
          const response = await page.request.post(api+'/ops',{
            headers:{Origin:origin},
            data:{id:crypto.randomUUID(),kind:'create',block,parent,type,text,open:true},
          });
          assert.equal(response.status(),200,await response.text());
          return block;
        }
        if (nested) parent = await create('toggle','Practice these shortcuts');
        if (boundary) {
          for (const [kind,text] of boundaryRows) ids.push(await create(kind,text));
        } else if (state !== 'new draft') {
          for (const _ of markers) ids.push(await create('paragraph',source));
        }
        const directUrl = origin+'/todos/page-shell?block='+card;
        if (standalone) await page.goto(directUrl);
        else {
          const button = page.getByRole('button', {name:title, exact:true});
          if (touch) await button.tap(); else await button.click();
        }
        const editor = standalone ? page : page.frameLocator('#block-editor iframe');
        await expect(editor.getByRole('textbox',{name:'Page title'})).toHaveText(title);
        const rows = editor.locator('#page-blocks');
        const row = id => rows.locator('[data-block-id="'+id+'"]');
        async function revealNestedRows() {
          if (!nested) return;
          const disclosure = row(parent).locator('.block-prefix button');
          await disclosure.waitFor();
          if ((await disclosure.getAttribute('aria-expanded')) === 'false') {
            if (touch) await disclosure.tap(); else await disclosure.click();
          }
          await expect(row(ids[0])).toBeVisible();
        }
        await revealNestedRows();
        const typed = async text => {
          if (touch) for (const char of text) await page.keyboard.insertText(char);
          else await page.keyboard.type(text);
        };
        const space = () => touch ? page.keyboard.insertText(' ') : page.keyboard.press('Space');
        if (boundary) {
          const fields = ids.map(id => row(id).locator('[data-block-text]'));
          async function at(index, directions = []) {
            const field = fields[index];
            // Use whitespace to the right of a short row so a real link is not clicked.
            const box = await field.boundingBox();
            const position = {x:Math.min(100,box.width - 3),y:5};
            if (touch) await field.tap({position}); else await field.click({position});
            await page.keyboard.press('Home');
            for (const key of directions) await page.keyboard.press(key);
            return field;
          }
          async function assertField(index, kind, expected) {
            await expect(row(ids[index])).toHaveAttribute('data-type',kind);
            await expect(fields[index]).toHaveText(expected);
          }
          await at(0,['ArrowRight']); await space();
          await assertField(0,'paragraph','* Keep this');
          await expect(fields[0].locator('strong')).toHaveText('* Keep this');
          await at(1,['ArrowRight']); await space();
          await assertField(1,'paragraph','* literal remainder');
          await expect(fields[1].locator('code')).toHaveText('* literal');
          await at(2); await typed('*'); await space();
          await assertField(2,'code','* Keep this');
          await at(3,['ArrowRight','ArrowRight']); await typed('*'); await space();
          await assertField(3,'paragraph','Ke* ep this');
          await at(4,['ArrowRight','Shift+ArrowRight']); await space();
          await assertField(4,'paragraph','* right');
          await at(5); await typed('*'); await space();
          await assertField(5,'bullet','Keep this');
          await at(6); await typed('*'); await space(); await typed('Literal');
          await assertField(6,'bullet','* Literal');
          await at(7,['ArrowRight']); await space();
          await assertField(7,'bullet','Saved suffix');
          await at(8); await typed('*'); await space();
          await assertField(8,'bullet','Keep this');
          await page.keyboard.press('Control+z');
          await assertField(8,'paragraph','Keep this');
          await expect(fields[8].locator('strong')).toHaveText('this');
          await expect.poll(async () => {
            const response=await page.request.get(api);
            if (!response.ok()) return false;
            const blocks=(await response.json()).blocks;
            return blocks.some(b=>b.id===ids[7]&&b.type==='bullet'&&b.text==='Saved suffix') &&
              blocks.some(b=>b.id===ids[8]&&b.type==='paragraph'&&b.text==='Keep **this**');
          }).toBe(true);
          if (standalone) await page.goto(directUrl); else await page.reload();
          await assertField(7,'bullet','Saved suffix');
          await assertField(8,'paragraph','Keep this');
          await expect(fields[8].locator('strong')).toHaveText('this');
          passed += fields.length;
          continue;
        }
        const witnessed = [];
        for (const [i,[marker,kind]] of markers.entries()) {
          const target = ids[i] ? row(ids[i]) : rows.locator('[data-trailing]').last();
          const id = await target.getAttribute('data-block-id');
          const field = row(id).locator('[data-block-text]');
          if (touch) await field.tap({position:{x:3,y:5}}); else await field.click();
          if (source) await page.keyboard.press('Home');
          const before = source ? await field.innerHTML() : '';
          const caret = await field.evaluate(el => el.closest('[data-block-id]').contains(el.ownerDocument.getSelection().anchorNode));
          if (!caret) throw new Error(name + ' ' + state + ' ' + JSON.stringify(marker) + ': target did not acquire caret');
          await typed(marker);
          if ((await field.textContent()).trim() !== marker+visible) {
            failures.push([state,marker,'typed in a different row']);
            continue;
          }
          await space();
          if (!(await row(id).count())) {
            const current = await rows.locator('[data-current]').getAttribute('data-block-id').catch(()=>null);
            throw new Error(name + ' ' + state + ' ' + JSON.stringify(marker) + ': row disappeared after Space; current ' + current);
          }
          const actual = await row(id).getAttribute('data-type');
          const retained = kind === 'code' ? source : visible;
          if (actual !== kind || (await field.textContent()).trim() !== retained) {
            failures.push([state,marker,actual,'expected '+kind+' retaining suffix']);
            continue;
          }
          if (source) {
            if (kind !== 'code') assert.equal(await field.innerHTML(),before,'Preserve exact suffix marks and link');
            assert.ok(await field.evaluate(el=>{
              const selection=el.ownerDocument.getSelection();
              const range=selection.getRangeAt(0).cloneRange();
              range.selectNodeContents(el);
              range.setEnd(selection.anchorNode,selection.anchorOffset);
              return selection.isCollapsed && range.toString()==='';
            }),'Caret should stay at the start of the retained suffix');
            witnessed.push({ id, kind, label:retained, stored:source, html:kind==='code'?null:before });
            if (state === 'saved marked suffix' && marker === '*') {
              const scope = (touch ? 'touch' : 'desktop') + '-' + (standalone ? 'standalone' : 'dialog');
              await row(id).screenshot({path:'test-results/markdown-prepend-'+scope+'.png'});
            }
          } else {
            const label = 'Keep typing ' + (i+1);
            await typed(label);
            await expect(field).toHaveText(label);
            witnessed.push({ id, kind, label, stored:label, html:null });
          }
        }
        // Keep the identical durability requirement, but show what was actually saved
        // if it fails. A single true/false used to hide the row, field and editor path.
        await expect.poll(async () => {
          const response=await page.request.get(api);
          if (!response.ok()) return [{status:response.status()}];
          const blocks=(await response.json()).blocks;
          return witnessed.flatMap(({id,kind,stored})=>{
            const b=blocks.find(block=>block.id===id);
            return b&&b.type===kind&&b.text===stored&&b.parent===parent?[]:
              [{row:id,expected:{kind,text:stored,parent},actual:b?{kind:b.type,text:b.text,parent:b.parent}:null}];
          });
        }, {message:name+' / '+state+': changed rows must persist before reopen'}).toEqual([]);
        if (standalone) await page.goto(directUrl); else await page.reload();
        await revealNestedRows();
        for (const {id,kind,label,html} of witnessed) {
          await expect(row(id)).toHaveAttribute('data-type',kind);
          const field = row(id).locator('[data-block-text]');
          await expect(field).toHaveText(label);
          if (html) assert.equal(await field.innerHTML(),html,'Preserve exact suffix marks and link on reopen');
        }
        passed += witnessed.length;
      }
      assert.deepEqual(failures,[], name + ' Markdown regressions');
      return passed;
    } finally {
      await context.close();
    }
  }
}
