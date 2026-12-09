import { TodosBoard as Board } from '../todos/object.mjs';
import { initializeDemoBoard } from './seed.mjs';

export class TodosBoard extends Board {
  constructor(ctx, env) {
    super(ctx, env);
    initializeDemoBoard(this);
  }
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket' && this.ctx.getWebSockets().length >= 16) {
      return Response.json({ error: 'Close another open card to reconnect.' }, { status: 429 });
    }
    // A demo board keeps a full edit history and original JPEGs. Keep the board
    // readable at its quota, including sync polls and replica downloads.
    if (this.sql.databaseSize >= 64 * 1024 * 1024 && !['GET', 'HEAD'].includes(request.method) &&
        path !== '/pages/replica') {
      const poll = path === '/sync' && (await request.clone().json().catch(() => null))?.pending?.length === 0;
      if (!poll) return Response.json({ error: 'This demo board has reached its storage limit.' }, { status: 507 });
    }
    return super.fetch(request);
  }
}

const cookieName = '__Host-todos-demo';
const workspaceName = '__Host-todos-workspace';
const cookiePattern = /(?:^|;\s*)__Host-todos-demo=([0-9a-f]{64})(?:;|$)/;
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const cardPath = new RegExp('^/todos/b/' + uuid + '/?$', 'i');
const boardApi = new RegExp(
  '^/(?:sync|history|version|photos/' + uuid + '|pages/(?:replica|mention-titles|' +
    uuid + '(?:/(?:ops|history|photo|live))?))$', 'i',
);
const assets = /^\/todos\/(?:board\.css|app\.js|manifest\.webmanifest|icon\.svg|favicon\.svg|icon-maskable-(?:192|512)-v[0-9]+\.png|sw\.js)$/;
const privateHeaders = {
  'Cache-Control': 'private, no-store',
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};

async function session(request, env, create) {
  const namespace = env.TODOS_BOARD;
  const token = cookiePattern.exec(request.headers.get('Cookie') || '')?.[1];
  let id;
  if (token) {
    try { id = namespace.idFromString(token); } catch {}
  }
  if (!id && !create) return {};
  const isNew = !id;
  if (isNew) {
    const key = request.headers.get('CF-Connecting-IP') || 'local';
    const { success } = await env.NEW_BOARDS.limit({ key });
    if (!success) return { limited: new Response('Too many new boards. Try again in a minute.', {
      status: 429, headers: { ...privateHeaders, 'Retry-After': '60' },
    }) };
    id = namespace.newUniqueId();
  }
  // The namespace validates the secret cookie. JavaScript can see only a hash,
  // which identifies its local cache and cannot be used to open the server board.
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id.toString())));
  const marker = Array.from(digest.subarray(0, 16), byte => byte.toString(16).padStart(2, '0')).join('');
  const attrs = '; Path=/; Max-Age=34560000; Secure; SameSite=Lax';
  const cookies = [];
  if (isNew) cookies.push(cookieName + '=' + id.toString() + '; HttpOnly' + attrs);
  const markerCookie = workspaceName + '=' + marker;
  if (isNew || !(request.headers.get('Cookie') || '').split(/;\s*/).includes(markerCookie)) {
    cookies.push(markerCookie + attrs);
  }
  return { id, marker, cookies };
}

function respond(response, cookies = [], extra = {}) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries({ ...privateHeaders, ...extra })) headers.set(key, value);
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(response.body, { status: response.status, headers });
}

// Check chunked bodies too. The inherited API parses JSON or JPEGs in memory.
async function boundedBody(request, limit) {
  if (!request.body) return null;
  if (Number(request.headers.get('Content-Length')) > limit) return false;
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Blob(chunks);
    size += value.byteLength;
    if (size > limit) {
      void reader.cancel().catch(() => {});
      return false;
    }
    chunks.push(value);
  }
}

async function api(request, url, env) {
  const path = url.pathname.slice('/todos/api'.length);
  if (!boardApi.test(path)) return new Response('Not found', { status: 404, headers: privateHeaders });
  const origin = request.headers.get('Origin');
  const socket = request.headers.get('Upgrade')?.toLowerCase() === 'websocket';
  if ((origin && origin !== url.origin) || request.headers.get('Sec-Fetch-Site') === 'cross-site' ||
      ((socket || request.method !== 'GET') && origin !== url.origin)) {
    return Response.json({ error: 'Open your board to continue.' }, { status: 403, headers: privateHeaders });
  }
  const expected = request.headers.get('X-Todos-Workspace');
  const { id, marker, cookies, limited } = await session(request, env, !!expected || (path === '/sync' && request.method === 'POST'));
  if (limited) return limited;
  if (!id) return Response.json({ error: 'Open the board first.' }, { status: 401, headers: privateHeaders });
  if (expected && expected !== marker) {
    return respond(Response.json({ error: 'Your workspace changed. Reopen your board.' }, { status: 409 }),
      cookies, { 'X-Todos-Workspace': marker });
  }
  const limit = request.method === 'PUT' ? 900_000 : path === '/sync' ? 2_000_000 : 720_000;
  const body = await boundedBody(request, limit);
  if (body === false) return respond(new Response('Payload too large', { status: 413 }), cookies);
  const headers = new Headers();
  for (const key of ['Content-Type', 'Upgrade', 'Sec-WebSocket-Protocol']) {
    if (request.headers.has(key)) headers.set(key, request.headers.get(key));
  }
  const target = new URL(path + url.search, 'https://board.invalid');
  const response = await env.TODOS_BOARD.get(id).fetch(new Request(target, {
    method: request.method, headers, body,
  }));
  if (response.webSocket) return response;
  return respond(response, cookies, { 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox" });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path.startsWith('/todos/api/')) return api(request, url, env);
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      if (path === '/todos/share' && request.method === 'POST') {
        return new Response('Open Todos once in this browser to enable sharing.', { status: 409 });
      }
      return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    if (path === '/' || path === '/todos') {
      return new Response(null, { status: 302, headers: { ...privateHeaders, Location: '/todos/' } });
    }
    if (path === '/todos/demo-session') {
      const { marker, cookies, limited } = await session(request, env, true);
      if (limited) return limited;
      return respond(Response.json({ workspace: marker }), cookies);
    }
    const board = path === '/todos/' || path === '/todos/capture' || cardPath.test(path);
    const editor = path === '/todos/page-shell';
    if (!board && !editor && !assets.test(path)) return new Response('Not found', { status: 404 });
    url.search = '';
    if (board || editor) url.pathname = editor ? '/todos/page-shell.txt' : '/todos/shell.txt';
    const response = await env.ASSETS.fetch(new Request(url, { method: request.method }));
    if (board || editor) {
      if (!response.ok) return response;
      const { cookies, limited } = await session(request, env, board && request.method === 'GET');
      if (limited) return limited;
      return respond(response, cookies, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "frame-ancestors 'self'; base-uri 'none'; object-src 'none'; form-action 'self'; script-src-attr 'none'",
      });
    }
    if (path === '/todos/sw.js') {
      return respond(response, [], { 'Service-Worker-Allowed': '/todos' });
    }
    return response;
  },
};
