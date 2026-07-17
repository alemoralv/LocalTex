// LocalTex server — Fastify app shell.
//
// M0 scope: serve the built SPA (web/dist) with SPA fallback, expose
// GET /api/health, and register a stub WebSocket route at /ws.
// M1 adds the workspace model (first-run thesis seed) and the file APIs
// (GET /api/projects, GET /api/tree, GET/PUT /api/file). The compile
// engine under engine/ is wired up starting M2 — see its stub files.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import fastifyMultipart from '@fastify/multipart';
import { ensureWorkspaceSeeded } from './lib/workspace.js';
import { registerClient } from './lib/wsHub.js';
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_FILES } from './lib/uploadLimits.js';
import { reconcileAutoRecompile } from './lib/autoRecompile.js';
import projectsRoutes from './routes/projects.js';
import filesRoutes from './routes/files.js';
import uploadRoutes from './routes/upload.js';
import compileRoutes from './routes/compile.js';
import chaptersRoutes from './routes/chapters.js';
import synctexRoutes from './routes/synctex.js';
import configRoutes, { readConfig } from './routes/config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HOST = '127.0.0.1';
const PORT = 3000;

const webDistDir = path.resolve(__dirname, '../../web/dist');

// First-run seed: copy localtex/thesis -> server/workspace/thesis if the
// latter doesn't exist yet. Must happen before /api/projects can list it.
await ensureWorkspaceSeeded();

const app = Fastify({
  logger: true,
});

await app.register(fastifyMultipart, {
  limits: {
    fileSize: MAX_UPLOAD_BYTES, // per multipart part (plan section 12: 200MB total cap)
    files: MAX_UPLOAD_FILES,
  },
});
await app.register(fastifyWebsocket);
await app.register(projectsRoutes);
await app.register(filesRoutes);
await app.register(uploadRoutes);
await app.register(compileRoutes);
await app.register(chaptersRoutes);
await app.register(synctexRoutes);
await app.register(configRoutes);

// M6: start watching every project whose autoRecompile toggle is already
// persisted as `true` (e.g. across a server restart) so the setting doesn't
// silently go inert until the next PUT /api/config. Never fatal — a watcher
// failing to start shouldn't stop the app from serving.
try {
  const initialConfig = await readConfig();
  await reconcileAutoRecompile(initialConfig.autoRecompile);
} catch (err) {
  app.log.error(err);
}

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

// --- WebSocket -------------------------------------------------------------
// M2: registers every connection with the shared wsHub so
// routes/compile.js can broadcast compile:start / compile:done /
// compile:error to all connected clients. Still echoes any client message
// back (unused by the M2 acceptance flow, harmless placeholder for M3).
app.register(async (fastifyInstance) => {
  fastifyInstance.get('/ws', { websocket: true }, (socket) => {
    registerClient(socket);
    socket.send(JSON.stringify({ type: 'hello', ok: true }));

    socket.on('message', (message) => {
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
