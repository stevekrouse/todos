// Only a brand-new Durable Object gets examples. An empty board can also be a
// user's deliberate choice, so check for the board row rather than its length.
export function initializeDemoBoard(board) {
  if (board.sql.exec('SELECT 1 FROM board WHERE id=1').toArray().length) return;
  board.ctx.storage.transactionSync(() => {
    const examples = [
      ['now', 'Have friends over for tacos', '- [x] Pick a night\n- [ ] Ask about food allergies\n- [ ] Borrow a folding chair'],
      ['today', 'Return the library books', 'Check the tote bag by the door.'],
      ['week', 'Plan a Saturday bike ride', '## Route ideas\n\n- Ride to the beach\n- Take the ferry back'],
      ['backlog', 'Start a list of rainy-day movies', 'Which movie do you always recommend but never get around to watching?'],
    ];
    const cards = examples.map(([column, title, notes]) => ({
      id: crypto.randomUUID(), kind: 'create', task: crypto.randomUUID(), column, title, notes,
    }));
    const result = board.sync(-1, cards);
    if (result.rejected.length) throw new Error('Could not create the starter board');

    const dinner = cards[0].task;
    const pages = board.pages;
    pages.initialize();
    pages.tree();
    pages.materialize(dinner);
    const shopping = pages.addNode({
      parent: dinner, type: 'page', text: 'Shopping list', order: pages.children.get(dinner).length,
    });
    for (const [order, text] of ['Corn tortillas', 'Black beans', 'Limes', 'Cilantro'].entries()) {
      pages.addNode({parent: shopping, type: 'todo', text, checked: order === 1, order});
    }
    pages.tree();
    pages.next('structure');
    pages.touch(shopping);
    pages.touch(dinner);
    const roots = new Set([dinner]);
    pages.mirrorBoard(roots, roots, new Map(), {}, dinner);
  });
}
