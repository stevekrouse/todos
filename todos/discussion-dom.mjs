export function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function button(label, onClick, className) {
  const node = element('button', className, label);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

export function displayName(person) {
  const name = String(person?.name || '').trim();
  return name && !name.includes('@') ? name : 'Guest';
}

export function avatar(person) {
  const name = displayName(person);
  const badge = element('span', 'pd-avatar');
  badge.setAttribute('aria-hidden', 'true');
  badge.textContent = Array.from(name)[0]?.toLocaleUpperCase() || '?';
  if (person?.image && /^https:\/\//i.test(person.image)) {
    const photo = element('img');
    photo.alt = '';
    photo.referrerPolicy = 'no-referrer';
    photo.addEventListener('error', () => photo.remove(), { once: true });
    photo.src = person.image;
    badge.append(photo);
  }
  return badge;
}

export function statusLine() {
  const status = element('div', 'pd-status');
  status.setAttribute('role', 'status');
  return status;
}

export async function requestJSON(url, { method = 'GET', body, signal } = {}) {
  const response = await fetch(url, {
    method,
    signal,
    credentials: 'same-origin',
    cache: 'no-store',
    ...(body === undefined
      ? {}
      : {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
  });
  const value = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(
      typeof value.error === 'string'
        ? value.error
        : 'This action could not be completed.',
    );
  return value;
}

// Render outside the scrolling editor, but inside a modal if the page owns one.
export function floatingPanel(host, className, label) {
  const node = element('section', 'pd-panel ' + className);
  node.setAttribute('role', 'dialog');
  node.setAttribute('aria-label', label);
  node.hidden = true;
  host.append(node);
  let anchor;
  function place() {
    if (node.hidden || !anchor) return;
    const rect =
      typeof anchor === 'function' ? anchor() : anchor.getBoundingClientRect();
    if (!rect) return;
    const bounds = node.getBoundingClientRect();
    const width = document.documentElement.clientWidth;
    const height = window.visualViewport?.height ?? window.innerHeight;
    const overhang =
      rect.bottom + bounds.height + 6 > height &&
      rect.top > height - rect.bottom;
    node.style.left =
      Math.max(
        6,
        Math.min(width - bounds.width - 6, rect.right - bounds.width),
      ) + 'px';
    node.style.top =
      Math.max(
        6,
        Math.min(
          height - bounds.height - 6,
          overhang ? rect.top - bounds.height - 6 : rect.bottom + 6,
        ),
      ) + 'px';
  }
  const observer = new ResizeObserver(place);
  observer.observe(node);
  return {
    node,
    place,
    open(at) {
      anchor = at;
      node.hidden = false;
      place();
    },
    close() {
      node.hidden = true;
    },
    destroy() {
      observer.disconnect();
      node.remove();
    },
  };
}
