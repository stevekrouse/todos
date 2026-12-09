// A null response leaves the outgoing batch in IndexedDB for the next attempt.
export async function syncRequest(url, options) {
  let response;
  try {
    response = await fetch(url, {...options, redirect: 'manual', signal: AbortSignal.timeout(30_000)});
  } catch {
    return null;
  }
  if (response.type === 'opaqueredirect' || [401, 403].includes(response.status))
    throw new Error('This browser could not open its workspace. Reload to reconnect.');
  if (response.status >= 500 || [408, 425, 429].includes(response.status)) return null;
  if (!response.ok) throw new Error('The server returned HTTP ' + response.status + '.');
  return response;
}

