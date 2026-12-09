// Remember a logical slot. Sync replaces the board DOM and can move or remove
// its cards while a task is open or while clipboard images are being decoded.
export function pasteTarget(lastClick, cards) {
  if (!lastClick) return {column:'backlog', prepend:true};
  const {column, afterTask, beforeTask, prepend} = lastClick;
  if (!afterTask && !beforeTask) return {column, prepend};
  const lane = cards.filter(card => card.column === column);
  const index = lane.findIndex(card => card.id === afterTask);
  if (index !== -1) return {column, beforeTask:lane[index + 1]?.id ?? null};
  if (lane.some(card => card.id === beforeTask)) return {column, beforeTask};
  return {column, prepend:true};
}

export function installBoardImagePaste(board, {enabled, cards, insert}) {
  let lastClick;
  board.addEventListener('click', event => {
    const lane = event.target.closest('[data-drop-column]');
    if (!lane || !enabled()) return;
    const column = lane.dataset.dropColumn;
    const rows = [...lane.querySelectorAll('[data-task]')];
    const card = event.target.closest('[data-task]');
    if (card) {
      lastClick = {column, afterTask:card.dataset.task,
        beforeTask:rows[rows.indexOf(card) + 1]?.dataset.task};
      return;
    }
    const position = event.target.closest('[data-position]')?.dataset.position;
    if (position || event.target.closest('.column-heading,.bucket-heading')) {
      lastClick = {column, prepend:position !== 'bottom'};
      return;
    }
    const next = rows.find(row => event.clientY < row.getBoundingClientRect().top + row.offsetHeight / 2);
    lastClick = next ? {column, beforeTask:next.dataset.task} : {column, prepend:false};
  }, true);

  const editing = el => el?.isContentEditable || el?.closest?.('input,textarea,select,[role="textbox"]');
  document.addEventListener('paste', event => {
    if (event.defaultPrevented || !enabled() || document.querySelector('dialog[open]') ||
        editing(event.target) || editing(document.activeElement)) return;
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    let files = [...clipboard.files].filter(file => file.type.startsWith('image/'));
    if (!files.length) {
      files = [...clipboard.items].filter(item => item.kind === 'file' && item.type.startsWith('image/'))
        .map(item => item.getAsFile()).filter(Boolean);
    }
    if (!files.length) return;
    const target = pasteTarget(lastClick, cards());
    event.preventDefault();
    void insert(files, target);
  });
}
