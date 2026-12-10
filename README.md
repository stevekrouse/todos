# Todos

My daily todo list grew into a little Notion-style block editor. Drag cards between columns, open one and type `/` to add a checklist, toggle, image or nested page. Select some text to leave a comment. Undo and history work across edits.

**[Try it](https://todos.stevekrouse.com/)**. You get your own editable board with a few example cards. Come back in the same browser to keep working. The app saves edits locally and syncs them to your board when you’re online. Clearing site data loses access to that board. A link to a card opens it only in the browser that owns it.

[Read the prompts behind Todos](PROMPTS.txt), from the first Kanban sketch through the bug reports, screen recordings and requests to try again.

![A Shopping list subpage with four checklist items, opened over the sample board.](docs/shopping-list.png)

Changing the editor? Start with the [behavior contracts](contracts/editor/README.md) for saved notes.

## Run your own

Use Node 24 or later.

```sh
npm ci
npm run dev
```

Open the local address Wrangler prints. This starts the app with a local SQLite Durable Object. To publish a separate installation to your own Cloudflare account, run `npx wrangler login` and `npm run deploy`. You can change the Worker name in `wrangler.jsonc`.

## Inside the repo

- `todos/` contains the board, block editor, offline replica, undo history and SQLite storage.
- `demo/` creates an isolated board per browser and supplies the starter cards.
- `fabric/shell/block-commands.mjs` defines the editor’s slash commands.
- `build.mjs` builds the board, page editor and PWA shell.

`npm test` checks the data model, conversions, sync, history and visitor isolation. With the dev server running, use `npx playwright install chromium` followed by `npm run test:browser -- http://localhost:8787` for the browser checks.
