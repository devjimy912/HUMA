import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { persona } from './Character/persona_v1.mjs';
import { createHuma } from './src/huma.mjs';
import { createProviders, UpstreamError } from './src/providers.mjs';
import { openStore } from './src/store.mjs';

const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/voice.js', ['voice.js', 'text/javascript; charset=utf-8']],
]);

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readJson(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new RequestError(415, 'JSON 요청을 보내 주세요.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= 32_000) chunks.push(chunk);
  }
  if (size > 32_000) throw new RequestError(413, '메시지가 너무 길어요.');
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid object');
    return data;
  } catch {
    throw new RequestError(400, '요청을 읽을 수 없어요.');
  }
}

function json(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

export async function startServer({
  dbPath = process.env.HUMA_DB || resolve(import.meta.dirname, 'data', 'huma.sqlite'),
  port = Number(process.env.HUMA_PORT || 8765),
  providers = createProviders(),
} = {}) {
  const store = openStore(dbPath);
  const huma = createHuma(store, providers);

  async function route(request, response) {
    const host = request.headers.host;
    const { port } = server.address();
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (![ `127.0.0.1:${port}`, `localhost:${port}` ].includes(host) ||
        (request.headers.origin && request.headers.origin !== `http://${host}`)) {
      throw new RequestError(403, '휴마는 이 컴퓨터에서만 접속할 수 있어요.');
    }

    const url = new URL(request.url, `http://${host}`);
    const path = url.pathname;
    if (request.method === 'GET' && staticFiles.has(path)) {
      const [file, contentType] = staticFiles.get(path);
      response.writeHead(200, {
        'Content-Type': contentType,
        'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
        'Referrer-Policy': 'no-referrer',
      });
      response.end(readFileSync(new URL(`./public/${file}`, import.meta.url)));
      return;
    }
    if (request.method === 'GET' && path === '/api/state') {
      return json(response, 200, {
        name: persona.name, welcome: persona.welcome, conversations: store.conversations(),
        profile: store.profile().map(({ label, value }) => ({ label, value })),
      });
    }
    if (request.method === 'POST' && path === '/api/conversations') {
      await readJson(request);
      return json(response, 201, { conversation: store.newConversation() });
    }

    const match = /^\/api\/conversations\/(\d+)(\/turns)?$/.exec(path);
    if (!match) throw new RequestError(404, '요청하신 페이지를 찾을 수 없어요.');
    const conversationId = Number(match[1]);
    const conversation = Number.isSafeInteger(conversationId) && store.conversation(conversationId);
    if (!conversation) throw new RequestError(404, '이 대화를 찾을 수 없어요.');

    if (request.method === 'GET' && !match[2]) {
      const before = Number(url.searchParams.get('before') ?? Number.MAX_SAFE_INTEGER);
      if (!Number.isSafeInteger(before) || before < 1) throw new RequestError(400, '이전 메시지 범위를 확인해 주세요.');
      const turns = store.history(conversationId, before, 41);
      const hasMore = turns.length > 40;
      if (hasMore) turns.shift();
      return json(response, 200, { conversation, turns, hasMore });
    }
    if (request.method === 'POST' && match[2]) {
      const { text, mode, requestId, web } = await readJson(request);
      if (typeof text !== 'string' || !text.trim() || text.trim().length > 6_000) {
        throw new RequestError(400, '메시지를 1자 이상, 6,000자 이하로 입력해 주세요.');
      }
      if (!['text', 'voice'].includes(mode) || typeof requestId !== 'string' || !/^[\w-]{1,80}$/.test(requestId)) {
        throw new RequestError(400, '메시지를 보낸 방식을 확인할 수 없어요.');
      }
      const turn = await huma.respond({ conversationId, requestId, mode, userText: text.trim(), forceWeb: web === true });
      return json(response, 200, {
        turn, conversation: store.conversation(conversationId),
        profile: store.profile().map(({ label, value }) => ({ label, value })),
      });
    }
    throw new RequestError(405, '이 요청 방식을 사용할 수 없어요.');
  }

  const server = createServer((request, response) => {
    route(request, response).catch(error => {
      if (response.headersSent) return response.destroy();
      if (error instanceof RequestError) return json(response, error.status, { error: error.message });
      if (error instanceof UpstreamError) return json(response, 502, { error: error.message });
      console.error('HUMA request failed:', error.name, error.code ?? '');
      return json(response, 500, { error: '대화를 처리하는 중 문제가 생겼어요. 다시 시도해 주세요.' });
    });
  });
  server.on('close', () => store.close());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  }).catch(error => {
    store.close();
    throw error;
  });
  return server;
}

if (import.meta.main) {
  const server = await startServer();
  console.log(`HUMA http://127.0.0.1:${server.address().port}`);
}
