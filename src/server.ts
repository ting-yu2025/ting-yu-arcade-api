import { serve } from '@hono/node-server';
import type { Server } from 'node:http';
import { Hono } from 'hono';
import { getDb } from './db.js';
import { auth } from './auth.js';
import { games } from './games.js';
import { diceRoutes, attachDiceSockets } from './dice-service.js';
import { chatRoutes, attachChatSockets } from './chat-service.js';

export const app = new Hono();

app.route('/api/auth', auth);
app.route('/api/games', games);
app.route('/api/dice', diceRoutes);
app.route('/api/chat', chatRoutes);

app.onError((error, c) => {
  console.error(error);
  return c.json({ error: 'Internal server error' }, 500);
});

app.notFound((c) => c.json({ error: 'Not found' }, 404));

app.get('/health', async (c) => {
  try {
    await (await getDb()).command({ ping: 1 });
    return c.json({ status: 'ok', database: 'connected' }, 200);
  } catch {
    return c.json({ status: 'unavailable', database: 'disconnected' }, 503);
  }
});

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const port = Number(process.env.PORT || 3000);
  const hostname = process.env.HOST || '0.0.0.0';
  const server = serve({ fetch: app.fetch, port, hostname });
  attachDiceSockets(server as Server);
  attachChatSockets(server as Server);
  server.on('upgrade', (request, socket) => {
    if (request.url !== '/ws/dice' && request.url !== '/ws/chat') socket.destroy();
  });
  console.log(`API listening on ${hostname}:${port}`);
}
