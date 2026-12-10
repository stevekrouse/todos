import assert from 'node:assert/strict';
import { devices, expect } from 'playwright/test';
import { markers } from './markdown-shortcuts.browser.mjs';

const rowStates = ['new draft', 'saved paragraph', 'nested saved paragraph'];
export async function checkMarkdownContexts(browser, url) {
  const started = Date.now();
  const origin = new URL(url).origin;
  const checks = await Promise.allSettled([false, true].flatMap(touch => [false, true].map(standalone =>
    exercise(touch, standalone))));
  const errors = checks.filter(check => check.status === 'rejected').map(check => check.reason);
  if (errors.length) {
    for (const error of errors) console.error(error);
    throw new Error('Markdown editor scenario failures in ' + errors.length + ' of four contexts');
  }
  const count = checks.reduce((total, check) => total + check.value, 0);
  assert.equal(count, 132, 'All listed editor contexts must actually run');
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
      for (const state of rowStates) {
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
        if (state === 'nested saved paragraph') parent = await create('toggle','Practice these shortcuts');
        if (state !== 'new draft') {
          for (const _ of markers) ids.push(await create('paragraph',''));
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
          if (state !== 'nested saved paragraph') return;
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
        const witnessed = [];
        for (const [i,[marker,kind]] of markers.entries()) {
          const target = ids[i] ? row(ids[i]) : rows.locator('[data-trailing]').last();
          const id = await target.getAttribute('data-block-id');
          const field = row(id).locator('[data-block-text]');
          if (touch) await field.tap({position:{x:3,y:5}}); else await field.click();
          const caret = await field.evaluate(el => el.closest('[data-block-id]').contains(el.ownerDocument.getSelection().anchorNode));
          if (!caret) throw new Error(name + ' ' + state + ' ' + JSON.stringify(marker) + ': target did not acquire caret');
          await typed(marker);
          if ((await field.textContent()).trim() !== marker) {
            failures.push([state,marker,'typed in a different row']);
            continue;
          }
          if (touch) await page.keyboard.insertText(' '); else await page.keyboard.press('Space');
          if (!(await row(id).count())) {
            const current = await rows.locator('[data-current]').getAttribute('data-block-id').catch(()=>null);
            throw new Error(name + ' ' + state + ' ' + JSON.stringify(marker) + ': row disappeared after Space; current ' + current);
          }
          const actual = await row(id).getAttribute('data-type');
          if (actual !== kind || (await field.textContent()).trim() !== '') {
            failures.push([state,marker,actual,'expected '+kind]);
            continue;
          }
          const label = 'Keep typing ' + (i+1);
          await typed(label);
          await expect(field).toHaveText(label);
          witnessed.push({ id, kind, label });
        }
        await expect.poll(async () => {
          const response=await page.request.get(api);
          if (!response.ok()) return false;
          const blocks=(await response.json()).blocks;
          return witnessed.every(({id,kind,label})=>blocks.some(b=>b.id===id&&b.type===kind&&b.text===label&&b.parent===parent));
        }).toBe(true);
        if (standalone) await page.goto(directUrl); else await page.reload();
        await revealNestedRows();
        for (const {id,kind,label} of witnessed) {
          await expect(row(id)).toHaveAttribute('data-type',kind);
          await expect(row(id).locator('[data-block-text]')).toHaveText(label);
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
