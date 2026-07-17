// LocalTex server — Fastify app shell (M0).
//
// M0 scope: serve the built SPA (web/dist) with SPA fallback, expose
// GET /api/health, and register a stub WebSocket route at /ws.
// Routes under routes/ and the compile engine under engine/ are wired
// up starting M1/M2 — see the stub files in those directories.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import fastifyMultipart from '@fastify/multipart';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HOST = '127.0.0.1';
const PORT = 3000;

const webDistDir = path.resolve(__dirname, '../../web/dist');

const app = Fastify({
  logger: true,
});

await app.register(fastifyMultipart);
await app.register(fastifyWebsocket);

// Static SPA assets. wildcard: false because we add our own SPA-fallback
// route below (so client-side routes don't 404 on refresh).
await app.register(fastifyStatic, {
  root: webDistDir,
  wildcard: false,
});

// --- API routes ---------------------------------------------------------

app.get('/api/health', async () => {
  return { ok: true };
});

// --- WebSocket (stub) ----------------------------------------------------
// M0: accepts connections and echoes a hello message. Compile lifecycle
// events (compile:start/pass/done/error) are wired up in M2/M3.
app.register(async (fastifyInstance) => {
  fastifyInstance.get('/ws', { websocket: true }, (socket) => {
    socket.send(JSON.stringify({ type: 'hello', ok: true }));

    socket.on('message', (message) => {
      // Stub: no-op echo for now.
      socket.send(JSON.stringify({ type: 'echo', data: message.toString() }));
    });
  });
});

// --- SPA fallback ---------------------------------------------------------
// Any non-API, non-asset GET request falls back to index.html so the
// client-side router can handle it.
app.setNotFoundHandler((request, reply) => {
  if (request.raw.method !== 'GET' || request.url.startsWith('/api')) {
    reply.code(404).send({ ok: false, error: 'not_found' });
    return;
  }
  reply.sendFile('index.html');
});

try {
  await app.listen({ host: HOST, port: PORT });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
