import {fullCrop as full, validCrop, sameCrop} from './model.mjs';

const bindings = new WeakMap();
const migrating = new Set();

function legacyCrop(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return validCrop(value) ? value : null;
  } catch { return null; }
}

function frame(img, [left, top, right, bottom]) {
  img.style.objectViewBox = 'inset(' + [top, 1-right, 1-bottom, left].map(v => v*100+'%').join(' ') + ')';
}

export function bindImage(img, {id, crop, save, migrate = false, openTask, allowClick = () => true}) {
  const key = 'todos-image-crop:' + id;
  const previous = migrate && !crop ? legacyCrop(key) : null;
  const old = bindings.get(img);
  const binding = {crop: crop || previous || full, before:crop ?? null, save, openTask, allowClick,
    onChange:old?.onChange};
  frame(img, binding.crop);
  bindings.set(img, binding);
  if (!sameCrop(old?.crop, binding.crop)) binding.onChange?.(binding);
  // Keep the legacy value as a recovery copy: enqueue can resolve before its
  // IndexedDB transaction commits. A saved crop (including reset) always wins.
  if (previous && save && !migrating.has(key)) {
    migrating.add(key);
    queueMicrotask(async () => {
      try {
        await save(previous, null, true);
      } catch {
        // Retain the old key if durable storage was unavailable. Retry on the next bind.
      } finally { migrating.delete(key); }
    });
  }
  img.style.cursor = 'zoom-in';
  if (img.dataset.viewerBound) return;
  img.dataset.viewerBound = '1';
  function open(e) {
    const binding = bindings.get(img);
    if (!binding.allowClick() || !img.naturalWidth) return;
    e.preventDefault();
    e.stopPropagation();
    show(img, binding);
  }
  img.addEventListener('click', open);
  if (!openTask) {
    img.tabIndex = 0;
    img.setAttribute('role', 'button');
    img.setAttribute('aria-label', 'Enlarge image');
    img.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') open(e);
    });
  }
}

function show(img, {crop:initialCrop, before, openTask, save}) {
  let doc = document;
  try { if (window.parent.location.origin === location.origin) doc = window.parent.document; } catch {}
  const dialog = doc.createElement('dialog');
  dialog.className = 'todo-image-viewer';
  dialog.setAttribute('aria-label', 'Image viewer');
  dialog.innerHTML = '<div class="iv-stage"><div class="iv-picture"><canvas></canvas><div class="iv-selection" hidden></div></div></div><div class="iv-tools" role="group" aria-label="Image controls"></div>';
  doc.body.append(dialog);
  const stage = dialog.querySelector('.iv-stage'), picture = dialog.querySelector('.iv-picture');
  const canvas = dialog.querySelector('canvas'), selection = dialog.querySelector('.iv-selection');
  const toolbar = dialog.querySelector('.iv-tools');
  let crop = initialCrop, draft = crop, editing = false, zoom = 1, start;
  for (const [ix,iy] of [[0,1],[2,1],[0,3],[2,3]]) {
    const handle = doc.createElement('span');
    handle.className = 'iv-handle';
    handle.dataset.corner = [ix,iy].join(',');
    handle.style[ix === 0 ? 'left' : 'right'] = '0';
    handle.style[iy === 1 ? 'top' : 'bottom'] = '0';
    selection.append(handle);
  }
  function render() {
    const [l,t,r,b] = editing ? full : crop;
    const w = img.naturalWidth * (r-l), h = img.naturalHeight * (b-t);
    const scale = Math.min((stage.clientWidth-24)/w,(stage.clientHeight-24)/h) * zoom;
    const width = Math.max(1,Math.round(w*scale)), height = Math.max(1,Math.round(h*scale));
    picture.style.width = width+'px';
    picture.style.height = height+'px';
    const density = Math.min(devicePixelRatio, w/width, h/height, 4096/Math.max(width,height));
    canvas.width = Math.max(1, Math.round(width*density));
    canvas.height = Math.max(1, Math.round(height*density));
    canvas.getContext('2d').drawImage(img, l*img.naturalWidth,t*img.naturalHeight,w,h,0,0,canvas.width,canvas.height);
    selection.hidden = !editing;
    picture.style.touchAction = editing ? 'none' : 'auto';
    position();
  }
  function position() {
    selection.style.inset = [draft[1],1-draft[2],1-draft[3],draft[0]].map(v=>v*100+'%').join(' ');
  }
  function button(icon, label, action) {
    const el = doc.createElement('button');
    el.type = 'button';
    el.dataset.icon = icon;
    el.title = label;
    el.setAttribute('aria-label', label);
    el.onclick = action;
    toolbar.append(el);
  }
  function tools() {
    toolbar.replaceChildren();
    if (editing) {
      button('refresh', 'Reset to original image', () => { draft = full; position(); });
      button('close', 'Cancel crop', () => mode(false));
      button('save', 'Apply crop', async event => {
        event.currentTarget.disabled = true;
        try {
          if (!await save(draft, before)) throw new Error();
          const binding = bindings.get(img);
          if (binding && sameCrop(binding.before, before)) {
            binding.before = binding.crop = draft;
          }
          before = crop = draft;
          frame(img, crop);
          mode(false);
        } catch {
          const apply = toolbar.querySelector('[data-icon="save"]');
          if (apply) apply.disabled = false;
          toolbar.append('Could not save this crop. Try again.');
        }
      });
    } else {
      button('minus', 'Zoom out', () => changeZoom(zoom/1.5));
      button('fit', 'Fit to screen', () => changeZoom(1));
      button('plus', 'Zoom in', () => changeZoom(zoom*1.5));
      if (save) button('crop', 'Crop', () => mode(true));
      if (openTask) button('open-task', 'Open task', () => {dialog.close();openTask();});
    }
  }
  function changeZoom(value) {zoom = Math.min(6,Math.max(0.5,value));render();}
  function mode(value) {
    editing = value;
    draft = crop;
    start = null;
    changeZoom(1);
    tools();
    toolbar.querySelector(editing ? '[data-icon="save"]' : '[data-icon="crop"]').focus({preventScroll:true});
  }
  function point(e) {
    const box = picture.getBoundingClientRect();
    return [[e.clientX-box.left,box.width],[e.clientY-box.top,box.height]].map(([v,n])=>Math.min(1,Math.max(0,v/n)));
  }
  picture.onpointerdown = e => {
    if (!editing || !e.isPrimary || e.button !== 0) return;
    const corner = e.target.dataset.corner;
    if (corner) {
      const [ix,iy] = corner.split(',').map(Number);
      start = [draft[2-ix],draft[4-iy]];
    } else start = point(e);
    picture.setPointerCapture(e.pointerId);
  };
  picture.onpointermove = e => {
    if (!start || !e.isPrimary) return;
    const [x,y] = point(e), [a,b] = start;
    if (Math.abs(x-a)*picture.clientWidth < 4 || Math.abs(y-b)*picture.clientHeight < 4) return;
    draft = [Math.min(a,x),Math.min(b,y),Math.max(a,x),Math.max(b,y)]; position();
  };
  picture.onpointerup = picture.onpointercancel = () => {start = null;};
  dialog.onkeydown = e => {
    e.stopPropagation();
    if (!editing && ['+','=','-','0'].includes(e.key)) changeZoom(e.key === '-' ? zoom/1.5 : e.key === '0' ? 1 : zoom*1.5);
  };
  // A drag starting on the image can finish on the backdrop while zooming or cropping.
  const isOutside = target => !picture.contains(target) && !target.closest('button');
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', e => { pressedOutside = e.isPrimary && e.button === 0 && isOutside(e.target); });
  dialog.addEventListener('click', e => {
    if (pressedOutside && isOutside(e.target)) dialog.close();
  });
  const observer = new ResizeObserver(render);
  const onChange = binding => {
    if (editing) return;
    before = binding.before;
    draft = crop = binding.crop;
    render();
  };
  bindings.get(img).onChange = onChange;
  const cleanup = () => {
    const binding = bindings.get(img);
    if (binding?.onChange === onChange) delete binding.onChange;
    observer.disconnect();
    dialog.remove();
    window.removeEventListener('pagehide', cleanup);
  };
  dialog.onclose = cleanup;
  window.addEventListener('pagehide', cleanup, {once:true});
  tools(); dialog.showModal(); render(); observer.observe(stage);
}
