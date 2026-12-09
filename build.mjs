import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';

const source = new URL('./todos/', import.meta.url);
const output = new URL('./generated/images/todos/', import.meta.url);
const read = (name) => readFile(new URL(name, source), 'utf8');
const write = (name, content) => writeFile(new URL(name, output), content);
const assetNames = ['board.css', 'manifest.webmanifest', 'icon.svg', 'favicon.svg',
  'icon-maskable-192-v3.png', 'icon-maskable-512-v3.png'];
await mkdir(output, { recursive: true });
await Promise.all(assetNames.map(name => copyFile(new URL(name, source), new URL(name, output))));

async function bundle(name) {
  const result = await build({
    entryPoints: [new URL(name, source).pathname],
    inject: [new URL('./demo/client-session.mjs', import.meta.url).pathname],
    define: { fetch: 'demoFetch' },
    bundle: true, write: false, minify: true, format: 'esm',
  });
  return result.outputFiles[0].text;
}

const [boardScript, pageScript, boardTemplate, pageTemplate, sw] = await Promise.all([
  bundle('app.mjs'), bundle('page-app.mjs'), read('index.html'), read('page.html'), read('sw.js'),
]);
const styles = new Map(await Promise.all(
  ['board.css', 'page.css', 'page-discussion.css'].map(async name => [name, await read(name)]),
));

// Each shell is self-contained, including on the first open of an offline card.
function inline(template, script) {
  return template.replace(/<link rel="stylesheet" href="\/todos\/([\w.-]+)"\s*\/?>/g, (_, name) => {
    if (!styles.has(name)) throw new Error('Unknown stylesheet: ' + name);
    return '<style>' + styles.get(name) + '</style>';
  }).replace(/<script type="module" src="\/todos\/(?:app|page)\.js"><\/script>/, () =>
    '<script type="module">' + script.replace(/<\/script/gi, '<\\/script') + '</script>');
}
const board = inline(boardTemplate, boardScript);
const page = inline(pageTemplate, pageScript);
const hash = createHash('sha256').update(board).update(page).update(sw);
for (const name of assetNames) hash.update(await readFile(new URL(name, source)));
const release = hash.digest('hex').slice(0, 16);
const stamp = html => html.replace('<html lang="en">', '<html lang="en" data-todos-release="' + release + '">');
await Promise.all([
  write('shell.txt', stamp(board)), write('page-shell.txt', stamp(page)), write('app.js', boardScript),
  write('sw.js', sw.replace(/todos-shell-v\d+/, 'todos-shell-' + release).replace('__TODOS_RELEASE__', release)),
]);
