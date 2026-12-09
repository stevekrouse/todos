const markerName = '__Host-todos-workspace';
const rememberedKey = 'todos-demo-workspace';
const isMarker = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
let active;

function markerCookie() {
  return document.cookie.split(/;\s*/).find(item => item.startsWith(markerName + '='))?.slice(markerName.length + 1);
}

async function findWorkspace() {
  let marker = markerCookie();
  if (!isMarker(marker)) {
    const remembered = localStorage.getItem(rememberedKey);
    try {
      const res = await globalThis.fetch('/todos/demo-session', {
        cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error('Could not open your workspace.');
      marker = (await res.json()).workspace;
    } catch (error) {
      if (!isMarker(remembered)) throw error;
      marker = remembered;
    }
  }
  if (!isMarker(marker)) throw new Error('Could not identify this browser’s workspace.');
  localStorage.setItem(rememberedKey, marker);
  return marker;
}

export function workspaceMarker() {
  return active ??= findWorkspace().catch(error => { active = undefined; throw error; });
}

// The public build uses this for fetch calls from both editors. Other origins
// never receive the local workspace marker.
export async function demoFetch(input, init) {
  const url = new URL(input instanceof Request ? input.url : input, location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith('/todos/api/')) {
    return globalThis.fetch(input, init);
  }
  const marker = await workspaceMarker();
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  headers.set('X-Todos-Workspace', marker);
  const res = await globalThis.fetch(input, { ...init, headers });
  const current = res.headers.get('X-Todos-Workspace');
  if (res.status === 409 && isMarker(current) && current !== marker) {
    if (markerCookie() !== current) throw new Error('Enable cookies to open your workspace.');
    // Keep unsynced work under its original ID. The refreshed editor opens a
    // separate IndexedDB and can never submit those edits to the new board.
    localStorage.setItem(rememberedKey, current);
    window.top.location.reload();
    throw new Error('The active workspace changed.');
  }
  return res;
}
