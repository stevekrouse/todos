import assert from 'node:assert/strict';
import { expect } from 'playwright/test';

const shortcutExamples = [
  ['*', 'bullet', 'Star item'],
  ['-', 'bullet', 'Dash item'],
  ['1.', 'number', 'Numbered item'],
  ['[]', 'todo', 'Task item'],
  ['[ ]', 'todo', 'Spaced task'],
  ['#', 'heading1', 'Heading one'],
  ['##', 'heading2', 'Heading two'],
  ['###', 'heading3', 'Heading three'],
  ['"', 'quote', 'Quoted text'],
  ['>', 'toggle', 'Disclosure'],
  ['```', 'code', '* and **bold** are literal'],
];
export const markers = shortcutExamples.map(([marker, kind]) => [marker, kind]);

export async function checkMarkdownShortcuts(page, input, { repeatTap = false } = {}) {
  const useTextEvents = input === 'mobile';
  const board = new URL('/todos/', page.url()).href;
  const title = repeatTap ? 'Repeated blank row taps' : 'Markdown shortcuts ' + input;
  await page.getByRole('button', { name: 'Add task to Today', exact: true }).first().click();
  const draft = page.getByRole('textbox', { name:'New task title in Today' });
  await draft.fill(title);
  await draft.press('Enter');
  // The board is optimistic; wait until the card has a durable page before opening it.
  let card;
  await expect.poll(async () => {
    const response = await page.request.post(new URL('api/sync', board).href, {
      headers: { Origin: new URL(board).origin },
      data: { cursor:-1, pending:[] },
    });
    assert.equal(response.status(), 200);
    card = (await response.json()).board.find(item => item.title === title)?.id;
    return Boolean(card);
  }).toBe(true);
  const edit = page.getByRole('button', { name:title, exact:true });
  if (useTextEvents) await edit.tap();
  else await edit.click();
  const editor = page.frameLocator('#block-editor iframe');
  const body = editor.locator('#page-blocks');
  const trailing = body.locator('[data-trailing] [data-block-text]');
  const apiBase = new URL('/todos/api/pages/', board);
  const snapshot = async () => {
    const response = await page.request.get(new URL(card, apiBase).href);
    if (response.status() === 404) return [];
    assert.equal(response.status(), 200);
    return (await response.json()).blocks;
  };

  async function type(text) {
    for (const char of text) {
      if (useTextEvents) await page.keyboard.insertText(char);
      else await page.keyboard.type(char);
    }
  }

  // Tap the actual editing host on phones. insertText drives Chromium's trusted
  // beforeinput path without emitting a keydown; it does not emulate an OS IME.
  async function focusRow(field) {
    if (useTextEvents) await field.tap({position:{x:3,y:5}});
    else await field.click();
  }

  await expect(editor.getByRole('textbox', {name:'Page title'})).toHaveText(title);
  const shortcuts = shortcutExamples;
  const expected = repeatTap ? [
    ['-', 'bullet', 'First item'],
    ['-', 'bullet', 'Second item'],
    ['1.', 'number', 'Third row'],
  ] : useTextEvents ? shortcuts.slice(0, 1) : shortcuts;
  for (const [marker, kind, text] of expected) {
    const id = await trailing.evaluate(field => field.closest('[data-block-id]').dataset.blockId);
    await focusRow(trailing);
    assert.ok(await body.locator('[data-block-id="' + id + '"]').evaluate(row =>
      row.contains(row.ownerDocument.getSelection().anchorNode)), 'The caret must belong to the tapped blank row');
    await type(marker);
    const exact = body.locator('[data-block-id="' + id + '"]');
    const field = exact.locator('[data-block-text]');
    await expect(field).toHaveText(marker);
    await type(' ');
    await expect(exact, 'Typing ' + JSON.stringify(marker + ' ') + ' via ' + input).toHaveAttribute('data-type', kind);
    await expect(field).toHaveText('');
    await type(text);
    await expect(field).toHaveText(text);
  }

  if (!useTextEvents) {
    await focusRow(trailing);
    await type('Keep * literal');
    await expect(body.locator('[data-type="paragraph"] [data-block-text]', {hasText:'Keep * literal'})).toHaveCount(1);
    await focusRow(trailing);
    await type('Keep **bold** and *italic*');
    await expect(body.locator('strong', {hasText:'bold'})).toHaveCount(1);
    await expect(body.locator('em', {hasText:'italic'})).toHaveCount(1);
    await expect(body.locator('[data-block-text]', {hasText:'Keep bold and italic'})).toHaveCount(1);
  }
  await expect.poll(async () => {
    const saved = await snapshot();
    return expected.every(([, kind, text]) => saved.some(block => block.type === kind && block.text === text))
      && (useTextEvents || saved.some(block => block.text.includes('**bold**') && block.text.includes('*italic*') && block.text.startsWith('Keep')));
  }).toBe(true);
  await page.reload();
  for (const [, kind, text] of expected) {
    await expect(body.locator('[data-type="' + kind + '"] [data-block-text]', {hasText:text})).toHaveCount(1);
  }
  if (!useTextEvents) {
    await expect(body.locator('strong', {hasText:'bold'})).toHaveCount(1);
    await expect(body.locator('em', {hasText:'italic'})).toHaveCount(1);
    await expect(body.locator('[data-type="paragraph"] [data-block-text]', {hasText:'Keep * literal'})).toHaveCount(1);
  }
  await page.goto(board);
}
