import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, devices, expect } from 'playwright/test';
import { checkMarkdownContexts } from './markdown-contexts.browser.mjs';
import { checkMarkdownShortcuts } from './markdown-shortcuts.browser.mjs';
import { checkNestedPages } from './nested-pages.browser.mjs';
import { checkPublicRowRoundtrip } from './row-roundtrip.browser.mjs';

// Run against your own local or public demo. All writes use fresh anonymous browsers.
const url = process.argv[2];
if (!url) throw new Error('Usage: node test/demo.browser.mjs https://your-demo.example');
const browser = await chromium.launch();
const desktop = await browser.newContext();
const mobile = await browser.newContext({ ...devices['Pixel 7'] });
const first = await desktop.newPage();
const second = await mobile.newPage();
const errors = [];
for (const page of [first, second]) {
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => errors.push(error.message));
}

async function addCard(page, title) {
  await page.getByRole('button', { name: 'Add task to Today', exact: true }).first().click();
  const input = page.getByRole('textbox', { name: 'New task title in Today' });
  await input.fill(title);
  await input.press('Enter');
  await page.getByRole('button', { name: title, exact: true }).waitFor();
}

async function snapshot(page) {
  const result = await page.request.post(new URL('/todos/api/sync', url).href, {
    headers: { Origin: new URL(page.url()).origin },
    data: { cursor: -1, pending: [] },
  });
  assert.equal(result.status(), 200);
  return (await result.json()).board;
}

async function waitForSync(page, title) {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    if ((await snapshot(page)).some(card => card.title === title)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail('The server did not persist the card titled ' + title);
}

try {
  // CI replays this same journey using the target branch's independent oracle.
  if (!process.argv.includes('--separate-retained-replay')) await checkPublicRowRoundtrip(browser, url);
  await mkdir('test-results', { recursive: true });
  await Promise.all([first.goto(url), second.goto(url)]);
  await Promise.all([first, second].map(page =>
    page.locator('article[data-task]').first().waitFor()));
  await Promise.all([first.screenshot({ path: 'test-results/desktop.png' }),
    second.screenshot({ path: 'test-results/mobile.png' })]);
  await Promise.all([checkNestedPages(first, 'desktop'), checkNestedPages(second, 'mobile')]);
  await Promise.all([checkMarkdownShortcuts(first, 'desktop'), checkMarkdownShortcuts(second, 'mobile')]);
  await checkMarkdownShortcuts(second, 'mobile', { repeatTap:true });
  const firstTitle = 'Desktop ' + crypto.randomUUID();
  const secondTitle = 'Mobile ' + crypto.randomUUID();
  await Promise.all([addCard(first, firstTitle), addCard(second, secondTitle)]);
  await Promise.all([waitForSync(first, firstTitle), waitForSync(second, secondTitle)]);
  assert.ok(!(await snapshot(first)).some(card => card.title === secondTitle));
  assert.ok(!(await snapshot(second)).some(card => card.title === firstTitle));

  await first.reload();
  await first.getByRole('button', { name: firstTitle, exact: true }).click();
  const editor = first.frameLocator('#block-editor iframe');
  const pageTitle = editor.getByRole('textbox', { name: 'Page title' });
  await pageTitle.waitFor();
  assert.equal((await pageTitle.innerText()).trim(), firstTitle);
  await pageTitle.click();
  await first.keyboard.press('Control+End');
  await first.keyboard.insertText(' edited');
  const editedTitle = firstTitle + ' edited';
  assert.equal((await pageTitle.innerText()).trim(), editedTitle);
  await waitForSync(first, editedTitle);
  await first.screenshot({ path: 'test-results/editor.png' });
  const deepLink = first.url();
  await first.reload();
  await pageTitle.waitFor();
  assert.equal(first.url(), deepLink);
  assert.equal((await pageTitle.innerText()).trim(), editedTitle);

  const mobileCard = (await snapshot(second)).find(card => card.title === secondTitle);
  const block = crypto.randomUUID();
  const initialText = 'Borrow a chair';
  const created = await second.request.post(new URL('/todos/api/pages/' + mobileCard.id + '/ops', url).href, {
    headers: { Origin: new URL(second.url()).origin },
    data: { id:crypto.randomUUID(), kind:'create', parent:mobileCard.id, block, type:'bullet', text:initialText },
  });
  assert.equal(created.status(), 200, await created.text());
  await second.getByRole('button', {name:secondTitle, exact:true}).click();
  const mobileEditor = second.frameLocator('#block-editor iframe');
  const field = mobileEditor.locator('[data-block-id="' + block + '"] [data-block-text]');
  await field.tap();
  const toolbar = mobileEditor.getByRole('toolbar', {name:'Editing tools'});
  await toolbar.waitFor();
  assert.ok(await toolbar.getByRole('button', {name:'Redo'}).isDisabled());
  await second.keyboard.press('End');
  await second.keyboard.insertText(' edited');
  const editedText = initialText + ' edited';
  await expect(field).toHaveText(editedText);
  await toolbar.getByRole('button', {name:'Undo'}).tap();
  await expect(field).toHaveText(initialText);
  await toolbar.getByRole('button', {name:'Redo'}).tap();
  await expect(field).toHaveText(editedText);
  assert.ok(!(await editor.getByRole('toolbar', {name:'Editing tools'}).isVisible()));
  await second.goto(url);

  // The original owner should keep editing after the app shell has been cached.
  await second.waitForFunction(() => !!navigator.serviceWorker.controller);
  await mobile.setOffline(true);
  await second.reload();
  const offlineTitle = 'Offline ' + crypto.randomUUID();
  await addCard(second, offlineTitle);
  await mobile.setOffline(false);
  await waitForSync(second, offlineTitle);
  assert.ok(!(await snapshot(first)).some(card => card.title === offlineTitle));
  // Clearing cookies leaves IndexedDB in place. A newly assigned board must
  // still start with its own cards and a fresh offline replica.
  await mobile.clearCookies();
  await second.reload();
  await second.locator('article[data-task]').first().waitFor();
  const freshTitle = 'Fresh ' + crypto.randomUUID();
  await addCard(second, freshTitle);
  await waitForSync(second, freshTitle);
  assert.equal(await second.getByRole('button', { name: offlineTitle, exact: true }).count(), 0);
  assert.ok(!(await snapshot(second)).some(card => card.title === offlineTitle));
  await checkMarkdownContexts(browser, url);
  assert.deepEqual(errors, []);
  console.log('Passed desktop, mobile, isolated workspaces, reload, deep links, and offline sync.');
} catch (err) {
  await Promise.allSettled([first.screenshot({ path: 'test-results/failure-desktop.png' }),
    second.screenshot({ path: 'test-results/failure-mobile.png' })]);
  throw err;
} finally {
  await browser.close();
}
