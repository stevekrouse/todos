import assert from 'node:assert/strict';
import { expect } from 'playwright/test';

export async function checkNestedPages(page, viewport) {
  const boardUrl = new URL('/todos/', page.url()).href;
  const dialog = page.locator('#block-editor');
  const editor = page.frameLocator('#block-editor iframe');
  const title = editor.getByRole('textbox', {name:'Page title'});
  const body = editor.locator('#page-blocks');
  const trailing = body.locator('[data-trailing] [data-block-text]');
  const root = 'Have friends over for tacos';
  const list = 'Shopping list';
  const project = 'Dinner prep ' + viewport;
  const notes = 'Remember the serving spoons';
  const detail = 'Timing ' + viewport;

  async function savedPage(id) {
    const response = await page.request.get(new URL('/todos/api/pages/' + id, boardUrl).href);
    if (response.status() === 404) return {page:{}, blocks:[]};
    if (!response.ok()) throw new Error('Page read returned ' + response.status());
    return response.json();
  }

  // Wait until the slash paragraph is stored and can be opened as a block
  // address. Its old containing-page index must not survive the conversion.
  async function createChild(name, {offline = false} = {}) {
    await trailing.click();
    await page.keyboard.type('/page');
    await expect(body.locator('[data-block-text]').filter({hasText:'/page'})).toHaveCount(1);
    const id = await body.locator('[data-block-id]').filter({hasText:'/page'}).last().getAttribute('data-block-id');
    await expect.poll(async () => (await savedPage(id)).blocks.some(block =>
      block.id === id && block.type === 'paragraph'), {timeout:10000}).toBe(true);
    if (offline) await page.context().setOffline(true);
    await page.keyboard.press('Enter');
    if (offline) {
      const link = body.getByRole('link', {name:'Untitled', exact:true});
      await expect(page).toHaveURL(new RegExp('/b/' + id + '$'));
      await link.click();
      await expect(editor.getByText('This page will open when you reconnect.')).toBeVisible();
      await page.context().setOffline(false);
    }
    await expect(title).toHaveText('');
    await expect(title).toBeFocused();
    await expect(page).toHaveURL(new RegExp('/b/' + id + '$'));
    await page.keyboard.insertText(name);
    await expect(title).toHaveText(name);
    await expect.poll(async () => (await savedPage(id)).page.text).toBe(name);
    return id;
  }

  await page.getByRole('button', {name:root, exact:true}).click();
  await expect(title).toHaveText(root);
  const rootUrl = page.url();
  await body.getByRole('link', {name:list, exact:true}).click();
  await expect(title).toHaveText(list);
  const listUrl = page.url();
  const rows = body.locator('[data-type="todo"]');
  await expect(rows.locator('[data-block-text]')).toHaveText(['Corn tortillas', 'Black beans', 'Limes', 'Cilantro']);
  await expect(rows.nth(1).getByRole('checkbox')).toBeChecked();
  await expect(dialog).not.toHaveAttribute('data-preparing', '');
  await expect(dialog).toHaveCSS('opacity', '1');
  await page.screenshot({path:'test-results/nested-' + viewport + '.png', animations:'disabled'});

  // Editing a cached subpage also works while disconnected.
  await page.context().setOffline(true);
  await rows.nth(0).getByRole('checkbox').check();
  await expect(rows.nth(0).getByRole('checkbox')).toBeChecked();
  await page.context().setOffline(false);
  const listId = new URL(listUrl).pathname.split('/').pop();
  await expect.poll(async () => (await savedPage(listId)).blocks.find(block => block.text === 'Corn tortillas')?.checked,
    {timeout:12000}).toBe(true);

  const projectId = await createChild(project);
  const projectUrl = page.url();
  await trailing.click();
  await page.keyboard.insertText(notes);
  await expect(body.locator('[data-block-text]', {hasText:notes})).toHaveCount(1);
  await expect.poll(async () => (await savedPage(projectId)).blocks.some(block => block.text === notes)).toBe(true);
  await title.click();
  await page.reload();
  await expect(page).toHaveURL(projectUrl);
  await expect(title).toHaveText(project);
  await expect(body.locator('[data-block-text]', {hasText:notes})).toHaveCount(1);

  await createChild(detail, {offline:true});
  await page.goBack();
  await expect(title).toHaveText(project);
  await expect(body.getByRole('link', {name:detail, exact:true})).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(listUrl);
  await expect(title).toHaveText(list);
  await expect(rows.nth(0).getByRole('checkbox')).toBeChecked();
  await body.getByRole('link', {name:project, exact:true}).click();
  await expect(title).toHaveText(project);
  await body.getByRole('link', {name:detail, exact:true}).click();
  await expect(title).toHaveText(detail);

  // Open the deep link with the same workspace cookie and an empty device cache.
  const cold = await page.context().browser().newContext({viewport:page.viewportSize()});
  try {
    await cold.addCookies(await page.context().cookies());
    const deep = await cold.newPage();
    await deep.goto(projectUrl);
    const coldEditor = deep.frameLocator('#block-editor iframe');
    await expect(coldEditor.getByRole('textbox', {name:'Page title'})).toHaveText(project);
    await expect(coldEditor.locator('[data-block-text]', {hasText:notes})).toHaveCount(1);
    await coldEditor.getByRole('link', {name:detail, exact:true}).click();
    await expect(coldEditor.getByRole('textbox', {name:'Page title'})).toHaveText(detail);
    await coldEditor.locator('#page-crumbs').getByRole('link', {name:root}).click();
    await expect(coldEditor.getByRole('textbox', {name:'Page title'})).toHaveText(root);
    assert.equal(deep.url(), rootUrl);
  } finally {
    await cold.close();
  }
  await page.goto(boardUrl);
}
